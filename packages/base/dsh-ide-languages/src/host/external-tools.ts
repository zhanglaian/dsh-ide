/**
 * Language Platform v2 —— 通用外部工具 provider 构造辅助（W4，ADR-0035 §3.3 / §4.3）。
 *
 * 把「经 `ExecutionPort` 运行外部 formatter / linter 命令」的公共流程收在一处：
 *
 * 1. 读取注入的 `WorkspaceReadPort`（formatter 总是读；linter 优先用 `request.text`）；
 * 2. 按设置 / 选项解析命令、参数（`{file}` → `request.uri`）、stdin 与超时；
 * 3. 通过 `ProviderPorts.execution.exec` 执行，cwd 固定为 `ctx.root`，传递
 *    `signal` / `timeoutMs` / `stdin`；
 * 4. 归一失败（`ProviderError`，带 `providerId` 与稳定 code），或把 stdout 交给
 *    调用方给的解析器产出 `TextEdit[]` / `ProviderDiagnostic[]`。
 *
 * 规则与取舍：
 *
 * - **纯宿主辅助**：本文件不 import `node:child_process`、不 `fs` 读盘、不访问
 *   `process.cwd()`；一切文件读取与执行只经注入端口。端口来自宿主
 *   `platform.portsFor(providerId)`（按 manifest 权限裁剪）。
 * - **不硬编码语言/工具名**：命令、参数、解析器、设置都来自调用方选项。默认
 *   formatter 解析把整段 stdout 当作格式化后的全文（相同 → `[]`）。
 * - **权限缺失**：`execution` 端口缺失 → `ProviderError { domain:'permission',
 *   code:'permission-denied' }`（process.exec 未授予）；`workspace` 端口缺失且
 *   需要读文档时同理（project.read）。端口存在但 `readFile` 返回 `undefined` →
 *   `domain:'execution', code:'document-not-found'`（不静默返回空结果）。
 * - **取消 / 超时**：`ctx.signal.aborted` → `code:'cancelled'`；执行结果
 *   `timedOut:true` → `code:'timeout'`（带实际超时毫秒与 stderr 尾）；
 *   `cancelled:true` → `code:'cancelled'`。执行器抛错且 signal 已中止按取消处理。
 * - **退出码**：formatter 只接受 `0`；linter 默认只接受 `0`，可用
 *   `acceptExitCodes` 放宽（如 ruff 有诊断时退出 1）。不被接受的退出码一律
 *   `code:'execution-failed'`，带 stderr 尾与最后一行原因，不伪造空结果。
 * - **解析错误**：parser 抛错或返回值不是合法 `TextEdit[]` / `ProviderDiagnostic[]`
 *   → `code:'invalid-response'`（`providerId` 已在错误上）。诊断的
 *   `providerId` 缺失时补为当前 provider；内核聚合时仍会强制盖章。
 * - **设置**：`settings` 可为对象或 getter；`enabled === false` 时 formatter/linter
 *   都直接返回 `[]`（不读文档、不执行）。`settings.command`（非空字符串）与
 *   `settings.args`（字符串数组）覆盖选项默认值；`timeoutMs` 必须是正有限数，
 *   否则忽略并回退到选项 / 15s 默认（非法的 command/args 同样忽略，由设置
 *   Schema 的校验 issues 暴露问题）。解析后参数里的 `{file}` 替换为
 *   `request.uri`（工作区相对路径，配合 `cwd: ctx.root`）。
 * - **rangeFormat / codeActions** 默认不实现（manifest 不应声明对应 feature）。
 * - `onError` 是观察钩子（拿到归一后的 `ProviderFailure` 与上下文）；钩子自身
 *   抛错不会掩盖工具错误。
 */
import type {
  CodeActionRequest,
  ExecutionRequest,
  ExecutionResult,
  FeatureProviderDescriptor,
  FormatRequest,
  FormatterProvider,
  LinterProvider,
  LintRequest,
  Position,
  ProviderCallContext,
  ProviderDiagnostic,
  ProviderFailure,
  ProviderId,
  ProviderPorts,
  Range,
  SettingsSchema,
  TextEdit,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  ProviderError,
  isProviderDiagnostic,
  isTextEdit,
  validateSettingsSchema,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** 外部工具默认超时（毫秒）。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 15_000

/**
 * 通用外部工具设置 Schema（通过 shared `validateSettingsSchema`）。
 *
 * `command` / `args` 故意不给默认值：工具名与参数是每个 provider 自己的事实
 * （由选项给出），通用辅助不硬编码任何具体命令。`enabled` 默认 true、
 * `timeoutMs` 默认 15s。`additionalProperties:false` 会让拼错的设置键在校验
 * issues 中可见。
 */
const TOOL_SETTINGS_SCHEMA: SettingsSchema = {
  type: 'object',
  title: 'External tool',
  description: 'Settings for an external formatter or linter command.',
  i18n: {
    zh: {
      title: '外部工具',
      description: '配置外部格式化器或检查器命令。',
      properties: {
        enabled: {
          title: '启用此工具',
          description: '关闭后不会读取文档或运行命令，相关功能返回空结果。',
        },
        command: {
          title: '命令',
          description: '要运行的可执行文件；非空时覆盖此工具的内置默认命令。',
        },
        args: {
          title: '参数',
          description: '传给命令的参数列表，覆盖内置默认参数；"{file}" 会替换为当前工作区相对路径。',
        },
        timeoutMs: {
          title: '超时（毫秒）',
          description: '单次命令执行的超时时间（毫秒）；非正数或非法值在运行时忽略。',
        },
      },
    },
  },
  properties: {
    enabled: {
      type: 'boolean',
      default: true,
      description:
        'When false, the provider returns an empty result without reading the document or running the command.',
    },
    command: {
      type: 'string',
      description: 'Executable to run; overrides the provider default command when non-empty.',
    },
    args: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Argument list; overrides the provider default arguments. "{file}" is replaced with the requested workspace-relative URI.',
    },
    timeoutMs: {
      type: 'number',
      default: DEFAULT_TOOL_TIMEOUT_MS,
      description:
        'Execution timeout in milliseconds. Non-positive, non-finite or non-numeric values are ignored at runtime.',
    },
  },
  additionalProperties: false,
}

export const DEFAULT_TOOL_SETTINGS_SCHEMA: SettingsSchema = Object.freeze(TOOL_SETTINGS_SCHEMA)

/** 设置来源：对象或 getter（每次调用重新读取，便于宿主设置实时生效）。 */
export type ToolSettingsSource =
  | Readonly<Record<string, unknown>>
  | (() => Readonly<Record<string, unknown>>)

/** 端口来源：对象或 getter（注册完成后按 provider 权限懒取）。 */
export type ToolPortsSource = ProviderPorts | (() => ProviderPorts)

/** 解析后的命令描述；`stdin` 省略时使用文档文本。 */
export interface ToolCommand {
  readonly command: string
  readonly args: readonly string[]
  readonly stdin?: string
}

/** 动态命令解析器（拿到请求、文档文本与当前设置）。 */
export type ToolCommandResolver<Request> = (
  request: Request,
  text: string,
  settings: Readonly<Record<string, unknown>>,
) => ToolCommand

/** 动态参数解析器（与静态数组二选一）。 */
export type ToolArgsResolver<Request> = (
  request: Request,
  text: string,
  settings: Readonly<Record<string, unknown>>,
) => readonly string[]

/** `onError` 观察钩子拿到的调用上下文。 */
export interface ToolErrorContext<Request> {
  readonly providerId: ProviderId
  readonly request: Request
  readonly command?: string
  readonly args?: readonly string[]
  readonly result?: ExecutionResult
}

/** 错误观察钩子。 */
export type ToolErrorHandler<Request> = (
  failure: ProviderFailure,
  context: ToolErrorContext<Request>,
) => void

/** formatter descriptor（不含方法）。 */
export type FormatterDescriptor = Omit<FormatterProvider, 'format' | 'rangeFormat'>

/** linter descriptor（不含方法）。 */
export type LinterDescriptor = Omit<LinterProvider, 'lint' | 'codeActions'>

/** formatter / linter 共用的命令工具选项。 */
export interface CommandToolOptions<Request, Descriptor> {
  /** provider 描述符（id/role/name/scope/languages/features/availability/...）。 */
  readonly descriptor: Descriptor
  /** 宿主端口（按权限裁剪）；getter 在每次调用时求值。 */
  readonly ports: ToolPortsSource
  /**
   * 默认命令（字符串）或完整命令解析器。
   *
   * 解析器返回 `{ command, args, stdin? }`，可完全控制本次调用的命令、参数与
   * stdin；`stdin` 省略时为文档文本。`settings.command` / `settings.args` 仍会
   * 覆盖解析器给出的命令/参数。
   */
  readonly command?: string | ToolCommandResolver<Request>
  /** 默认参数（静态数组或 `(request, text, settings) => string[]`）。 */
  readonly args?: readonly string[] | ToolArgsResolver<Request>
  /** 设置来源；省略 = `{}`。 */
  readonly settings?: ToolSettingsSource
  /** 选项级超时（毫秒）；设置 `timeoutMs` 优先，非法值回退到它 / 15s。 */
  readonly timeoutMs?: number
  /** 错误观察钩子（不改变抛出的错误）。 */
  readonly onError?: ToolErrorHandler<Request>
}

/** 一次工具执行的解析上下文（传给 parser）。 */
export interface ToolRunContext<Request> {
  readonly providerId: ProviderId
  readonly request: Request
  readonly text: string
  readonly settings: Readonly<Record<string, unknown>>
  readonly command: string
  readonly args: readonly string[]
  readonly timeoutMs: number
}

/** formatter 输出解析器：执行结果 → TextEdit[]；抛错或非法形状 → invalid-response。 */
export type FormatterParse = (
  result: ExecutionResult,
  context: ToolRunContext<FormatRequest>,
) => readonly TextEdit[] | Promise<readonly TextEdit[]>

/** linter 输出解析器：执行结果 → ProviderDiagnostic[]。 */
export type LinterParse = (
  result: ExecutionResult,
  context: ToolRunContext<LintRequest>,
) => readonly ProviderDiagnostic[] | Promise<readonly ProviderDiagnostic[]>

/** `createCommandFormatter` / `formatViaExecution` 的选项。 */
export interface CommandFormatterOptions extends CommandToolOptions<FormatRequest, FormatterDescriptor> {
  /** 解析器；省略 = 整段 stdout 替换全文（相同 → `[]`）。 */
  readonly parse?: FormatterParse
}

/** `createCommandLinter` / `lintViaExecution` 的选项。 */
export interface CommandLinterOptions extends CommandToolOptions<LintRequest, LinterDescriptor> {
  /** 解析器（必填；例如 ruff JSON → ProviderDiagnostic[]）。 */
  readonly parse: LinterParse
  /** 接受的退出码；省略 = `[0]`（ruff 可传 `[0, 1]`）。 */
  readonly acceptExitCodes?: readonly number[]
  /** 默认不实现 codeActions（manifest 不声明该 feature）。 */
  readonly codeActions?: undefined
}

// ─────────────────────────── 文档范围工具 ───────────────────────────

/**
 * 全文替换范围（0-based，含末行）。
 *
 * 行数按 `text.split('\n')` 计算：以 `\n` 结尾的文本，末位置在最后空行的 0 列
 * （例如 `"a\n"` → end `{ line: 1, character: 0 }`）；空文本 → `{0,0}–{0,0}`。
 * 这里不对 `\r` 做归一化：字符数按原文该行长度计算。
 */
export function fullDocumentRange(text: string): Range {
  const lines = text.split('\n')
  const lastIndex = lines.length - 1
  const lastLine = lines[lastIndex] ?? ''
  return {
    start: { line: 0, character: 0 },
    end: { line: lastIndex, character: lastLine.length },
  }
}

/**
 * 默认 formatter 解析：stdout 与原文相同 → `[]`；否则一个替换全文的 TextEdit。
 */
export function wholeDocumentEdits(text: string, formatted: string): readonly TextEdit[] {
  if (formatted === text) return []
  return [{ range: fullDocumentRange(text), newText: formatted }]
}

// ─────────────────────────── 公共构造器 ───────────────────────────

/** 由选项构造一个完整 `FormatterProvider`（descriptor + `format`）。 */
export function createCommandFormatter(options: CommandFormatterOptions): FormatterProvider {
  return {
    ...options.descriptor,
    role: 'formatter',
    format: (request, ctx) => formatViaExecution(options, request, ctx),
  }
}

/** 由选项构造一个完整 `LinterProvider`（descriptor + `lint`；不实现 codeActions）。 */
export function createCommandLinter(options: CommandLinterOptions): LinterProvider {
  return {
    ...options.descriptor,
    role: 'linter',
    lint: (request, ctx) => lintViaExecution(options, request, ctx),
  }
}

// ─────────────────────────── formatter / linter 低层入口 ───────────────────────────

/**
 * 经 ExecutionPort 运行外部 formatter：
 * 读文档 → exec → parser（默认全文替换）→ 校验后的 `TextEdit[]`。
 */
export async function formatViaExecution(
  options: CommandFormatterOptions,
  request: FormatRequest,
  ctx: ProviderCallContext,
): Promise<readonly TextEdit[]> {
  const invocation: ToolInvocation<FormatRequest> = { request }
  return await withErrorReporting(options, invocation, async () => {
    const prepared = await runTool(options, 'formatter', request, ctx, invocation)
    if (prepared === undefined) return []
    if (prepared.result.exitCode !== 0) {
      throw exitCodeFailure(options.descriptor.id, prepared, prepared.result)
    }
    let parsed: unknown
    try {
      const parse: FormatterParse = options.parse ?? defaultFormatterParse
      parsed = await parse(prepared.result, prepared.run)
    } catch (error) {
      throw invalidResponseError(options.descriptor.id, error, 'formatter', prepared.result)
    }
    return validateFormatterResponse(options.descriptor.id, parsed, prepared.result)
  })
}

/**
 * 经 ExecutionPort 运行外部 linter：
 * 取文档文本（优先 `request.text`）→ exec → parser → 校验后的 `ProviderDiagnostic[]`。
 */
export async function lintViaExecution(
  options: CommandLinterOptions,
  request: LintRequest,
  ctx: ProviderCallContext,
): Promise<readonly ProviderDiagnostic[]> {
  const invocation: ToolInvocation<LintRequest> = { request }
  return await withErrorReporting(options, invocation, async () => {
    const prepared = await runTool(options, 'linter', request, ctx, invocation)
    if (prepared === undefined) return []
    const accepted = options.acceptExitCodes ?? [0]
    if (prepared.result.exitCode === null || !accepted.includes(prepared.result.exitCode)) {
      throw exitCodeFailure(options.descriptor.id, prepared, prepared.result)
    }
    let parsed: unknown
    try {
      parsed = await options.parse(prepared.result, prepared.run)
    } catch (error) {
      throw invalidResponseError(options.descriptor.id, error, 'diagnostics', prepared.result)
    }
    return validateDiagnosticsResponse(options.descriptor.id, parsed, prepared.result, request.uri)
  })
}

// ─────────────────────────── 内部实现 ───────────────────────────

interface ToolInvocation<Request> {
  readonly request: Request
  command?: string
  args?: readonly string[]
  result?: ExecutionResult
}

interface ResolvedCommand {
  readonly command: string
  readonly args: readonly string[]
  readonly stdin: string
}

interface PreparedTool<Request> {
  readonly result: ExecutionResult
  readonly run: ToolRunContext<Request>
}

/** 默认 formatter parser：stdout 即格式化后的全文。 */
const defaultFormatterParse: FormatterParse = (result, context) =>
  wholeDocumentEdits(context.text, result.stdout)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function stringArrayOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.every((item): item is string => typeof item === 'string') ? [...value] : undefined
}

function positiveTimeoutMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const truncated = Math.trunc(value)
  return truncated > 0 ? truncated : undefined
}

function resolveTimeoutMs(settings: Readonly<Record<string, unknown>>, optionTimeout: unknown): number {
  return positiveTimeoutMs(settings['timeoutMs']) ?? positiveTimeoutMs(optionTimeout) ?? DEFAULT_TOOL_TIMEOUT_MS
}

function resolveSettings(source: ToolSettingsSource | undefined): Readonly<Record<string, unknown>> {
  const raw: unknown = typeof source === 'function' ? source() : source
  return isRecord(raw) ? raw : {}
}

/** 取文本尾部作为 `logTail`（去掉尾部空白；空输出返回 undefined）。 */
function tailText(value: string, maxChars = 4000): string | undefined {
  const trimmed = value.replace(/\s+$/u, '')
  if (trimmed === '') return undefined
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(-maxChars)
}

function lastNonEmptyLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const lines = text.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim()
    if (line !== undefined && line !== '') return line
  }
  return undefined
}

function commandLabel(command: string, args: readonly string[]): string {
  const label = [command, ...args].join(' ')
  return label.length <= 240 ? label : `${label.slice(0, 237)}...`
}

function requireProviderId(error: ProviderError, providerId: ProviderId): ProviderError {
  if (error.failure.providerId !== undefined) return error
  return new ProviderError({ ...error.failure, providerId })
}

/**
 * 归一错误并通知 `onError`：`ProviderError` 补 providerId；其它异常包成
 * `execution-failed`。钩子自身抛错被吞掉，不掩盖工具错误。
 */
async function withErrorReporting<Request, Result>(
  options: CommandToolOptions<Request, { readonly id: ProviderId }>,
  invocation: ToolInvocation<Request>,
  body: () => Promise<Result>,
): Promise<Result> {
  try {
    return await body()
  } catch (error) {
    const providerId = options.descriptor.id
    const providerError =
      error instanceof ProviderError
        ? requireProviderId(error, providerId)
        : new ProviderError({
            providerId,
            domain: 'execution',
            code: 'execution-failed',
            message: `provider "${providerId}" failed: ${errorMessage(error)}`,
            ...(error instanceof Error ? { cause: error } : {}),
          })
    try {
      options.onError?.(providerError.failure, {
        providerId,
        request: invocation.request,
        ...(invocation.command === undefined ? {} : { command: invocation.command }),
        ...(invocation.args === undefined ? {} : { args: invocation.args }),
        ...(invocation.result === undefined ? {} : { result: invocation.result }),
      })
    } catch {
      // 观察钩子失败不能改变工具错误本身。
    }
    throw providerError
  }
}

function resolveCommand<Request extends { readonly uri: string }>(
  options: CommandToolOptions<Request, { readonly id: ProviderId }>,
  request: Request,
  text: string,
  settings: Readonly<Record<string, unknown>>,
  raise: (failure: Omit<ProviderFailure, 'providerId'>) => never,
): ResolvedCommand {
  let commandInput: string | undefined
  let argsInput: readonly string[] = []
  let stdin = text
  const commandOption = options.command
  if (typeof commandOption === 'function') {
    let resolved: unknown
    try {
      resolved = commandOption(request, text, settings)
    } catch (error) {
      raise({
        domain: 'execution',
        code: 'invalid-request',
        message: `provider "${options.descriptor.id}" command resolver failed: ${errorMessage(error)}`,
        ...(error instanceof Error ? { cause: error } : {}),
      })
    }
    if (
      !isRecord(resolved) ||
      typeof resolved['command'] !== 'string' ||
      !Array.isArray(resolved['args']) ||
      resolved['args'].some((item) => typeof item !== 'string')
    ) {
      raise({
        domain: 'execution',
        code: 'invalid-request',
        message: `provider "${options.descriptor.id}" command resolver must return { command: string, args: string[], stdin?: string }`,
      })
    }
    commandInput = resolved['command'] as string
    argsInput = resolved['args'] as string[]
    if (resolved['stdin'] !== undefined) {
      if (typeof resolved['stdin'] !== 'string') {
        raise({
          domain: 'execution',
          code: 'invalid-request',
          message: `provider "${options.descriptor.id}" command resolver returned a non-string stdin`,
        })
      }
      stdin = resolved['stdin'] as string
    }
  } else {
    commandInput = commandOption
    if (typeof options.args === 'function') {
      let resolvedArgs: unknown
      try {
        resolvedArgs = options.args(request, text, settings)
      } catch (error) {
        raise({
          domain: 'execution',
          code: 'invalid-request',
          message: `provider "${options.descriptor.id}" argument resolver failed: ${errorMessage(error)}`,
          ...(error instanceof Error ? { cause: error } : {}),
        })
      }
      if (!Array.isArray(resolvedArgs) || resolvedArgs.some((item) => typeof item !== 'string')) {
        raise({
          domain: 'execution',
          code: 'invalid-request',
          message: `provider "${options.descriptor.id}" argument resolver must return a string array`,
        })
      }
      argsInput = resolvedArgs as string[]
    } else if (options.args !== undefined) {
      argsInput = options.args
    }
  }

  // 设置覆盖：非空 command 字符串 / 字符串数组 args；非法运行时值忽略并回退默认
  // （设置 Schema 的 issues 会单独暴露类型问题）。
  const settingsCommand = nonEmptyString(settings['command'])
  const settingsArgs = stringArrayOf(settings['args'])
  const command = settingsCommand ?? commandInput ?? ''
  const rawArgs = settingsArgs ?? argsInput
  if (command.trim() === '') {
    raise({
      domain: 'execution',
      code: 'invalid-request',
      message: `provider "${options.descriptor.id}" has no executable configured (set settings.command or the command option)`,
    })
  }
  if (!Array.isArray(rawArgs) || rawArgs.some((item) => typeof item !== 'string')) {
    raise({
      domain: 'execution',
      code: 'invalid-request',
      message: `provider "${options.descriptor.id}" arguments must be an array of strings`,
    })
  }
  const args = (rawArgs as readonly string[]).map((arg) => arg.split('{file}').join(request.uri))
  return { command: command.trim(), args, stdin }
}

function exitCodeFailure<Request extends { readonly uri: string }>(
  providerId: ProviderId,
  prepared: Pick<PreparedTool<Request>, 'run'>,
  result: ExecutionResult,
): ProviderError {
  const tail = tailText(result.stderr)
  const lastLine = lastNonEmptyLine(tail)
  const outcome =
    result.exitCode === null
      ? `was terminated${result.signal === undefined ? '' : ` by signal ${result.signal}`}`
      : `exited with code ${result.exitCode}`
  return new ProviderError({
    providerId,
    domain: 'execution',
    code: 'execution-failed',
    message: `provider "${providerId}" command "${commandLabel(prepared.run.command, prepared.run.args)}" ${outcome}${
      lastLine === undefined ? '' : `: ${lastLine}`
    }`,
    ...(tail === undefined ? {} : { logTail: tail }),
  })
}

function invalidResponseError(
  providerId: ProviderId,
  error: unknown,
  label: 'formatter' | 'diagnostics',
  result?: ExecutionResult,
): ProviderError {
  const detail = error instanceof ProviderError ? error.failure.message : errorMessage(error)
  const tailSource = result === undefined ? '' : result.stderr === '' ? result.stdout : result.stderr
  const tail = tailText(tailSource)
  return new ProviderError({
    providerId,
    domain: 'execution',
    code: 'invalid-response',
    message: `provider "${providerId}" returned an invalid ${label} response: ${detail}`,
    ...(tail === undefined ? {} : { logTail: tail }),
    ...(error instanceof Error ? { cause: error } : {}),
  })
}

function validateFormatterResponse(
  providerId: ProviderId,
  value: unknown,
  result: ExecutionResult,
): readonly TextEdit[] {
  if (!Array.isArray(value)) {
    throw invalidResponseError(providerId, new Error('formatter parser must return an array of TextEdit'), 'formatter', result)
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!isTextEdit(value[index])) {
      throw invalidResponseError(
        providerId,
        new Error(`formatter result[${String(index)}] is not a valid TextEdit`),
        'formatter',
        result,
      )
    }
  }
  return value as readonly TextEdit[]
}

function validateDiagnosticsResponse(
  providerId: ProviderId,
  value: unknown,
  result: ExecutionResult,
  fallbackUri: string,
): readonly ProviderDiagnostic[] {
  if (!Array.isArray(value)) {
    throw invalidResponseError(providerId, new Error('linter parser must return an array of ProviderDiagnostic'), 'diagnostics', result)
  }
  const out: ProviderDiagnostic[] = []
  for (let index = 0; index < value.length; index += 1) {
    const item: unknown = value[index]
    if (!isProviderDiagnostic(item)) {
      throw invalidResponseError(
        providerId,
        new Error(`linter result[${String(index)}] is not a valid ProviderDiagnostic`),
        'diagnostics',
        result,
      )
    }
    // 诊断的 uri 不能为空；缺失/空白时归到本次请求的文档。
    const uri = item.uri.trim() === '' ? fallbackUri : item.uri
    out.push({ ...item, uri, providerId: item.providerId ?? providerId })
  }
  return out
}

/**
 * 公共执行流程：校验权限端口 → 取文本 → 解析命令 → exec → 归一超时/取消/截断。
 *
 * @returns `undefined` 表示 `settings.enabled === false`（调用方返回 `[]`）。
 */
async function runTool<Request extends { readonly uri: string }>(
  options: CommandToolOptions<Request, { readonly id: ProviderId }>,
  kind: 'formatter' | 'linter',
  request: Request,
  ctx: ProviderCallContext,
  invocation: ToolInvocation<Request>,
): Promise<PreparedTool<Request> | undefined> {
  const providerId = options.descriptor.id
  const raise: (failure: Omit<ProviderFailure, 'providerId'>) => never = (failure) => {
    throw new ProviderError({ providerId, ...failure })
  }
  const cancelled: (detail: string, cause?: unknown) => never = (detail, cause) =>
    raise({
      domain: 'execution',
      code: 'cancelled',
      message: `provider "${providerId}" ${detail} was cancelled`,
      ...(cause instanceof Error ? { cause } : {}),
    })

  if (ctx.signal.aborted) cancelled(`call for "${request.uri}"`)

  let settings: Readonly<Record<string, unknown>>
  try {
    settings = resolveSettings(options.settings)
  } catch (error) {
    raise({
      domain: 'settings',
      code: 'invalid-settings',
      message: `provider "${providerId}" could not read its settings: ${errorMessage(error)}`,
      ...(error instanceof Error ? { cause: error } : {}),
    })
  }
  if (settings['enabled'] === false) return undefined

  let ports: ProviderPorts
  try {
    const resolved: unknown = typeof options.ports === 'function' ? options.ports() : options.ports
    ports = isRecord(resolved) ? (resolved as ProviderPorts) : {}
  } catch (error) {
    raise({
      domain: 'permission',
      code: 'permission-denied',
      message: `provider "${providerId}" could not resolve its host ports: ${errorMessage(error)}`,
      ...(error instanceof Error ? { cause: error } : {}),
    })
  }
  if (ports.execution === undefined) {
    raise({
      domain: 'permission',
      code: 'permission-denied',
      message: `provider "${providerId}" cannot execute the ${kind}: the execution port is unavailable (process.exec is not granted to this provider)`,
    })
  }
  const execution = ports.execution

  let text: string | undefined
  const providedText: unknown = (request as { readonly text?: unknown }).text
  if (typeof providedText === 'string') {
    text = providedText
  } else {
    const workspace = ports.workspace
    if (workspace === undefined) {
      raise({
        domain: 'permission',
        code: 'permission-denied',
        message: `provider "${providerId}" cannot read "${request.uri}": the workspace read port is unavailable (project.read is not granted to this provider)`,
      })
    }
    if (ctx.signal.aborted) cancelled(`call for "${request.uri}"`)
    try {
      // 多根工作区：按本次 provider 调用上下文的工作区根读取（省略 root 的旧端口实现仍兼容）。
      text = await workspace.readFile(request.uri, ctx.root)
    } catch (error) {
      if (error instanceof ProviderError) throw requireProviderId(error, providerId)
      raise({
        domain: 'execution',
        code: 'execution-failed',
        message: `provider "${providerId}" could not read "${request.uri}": ${errorMessage(error)}`,
        ...(error instanceof Error ? { cause: error } : {}),
      })
    }
    if (text === undefined) {
      raise({
        domain: 'execution',
        code: 'document-not-found',
        message: `provider "${providerId}" could not read "${request.uri}": the document was not found in the workspace`,
      })
    }
  }
  if (ctx.signal.aborted) cancelled(`call for "${request.uri}"`)

  const resolved = resolveCommand(options, request, text, settings, raise)
  invocation.command = resolved.command
  invocation.args = resolved.args
  const timeoutMs = resolveTimeoutMs(settings, options.timeoutMs)
  const executionRequest: ExecutionRequest = {
    providerId,
    command: resolved.command,
    args: resolved.args,
    cwd: ctx.root,
    stdin: resolved.stdin,
    signal: ctx.signal,
    timeoutMs,
  }

  let result: ExecutionResult
  try {
    result = await execution.exec(executionRequest)
  } catch (error) {
    if (ctx.signal.aborted) cancelled(`command "${resolved.command}"`, error)
    if (error instanceof ProviderError) throw requireProviderId(error, providerId)
    raise({
      domain: 'execution',
      code: 'execution-failed',
      message: `provider "${providerId}" failed to execute "${resolved.command}": ${errorMessage(error)}`,
      ...(error instanceof Error ? { cause: error } : {}),
    })
  }
  invocation.result = result
  if (result.timedOut === true) {
    const tail = tailText(result.stderr)
    raise({
      domain: 'execution',
      code: 'timeout',
      message: `provider "${providerId}" command "${resolved.command}" timed out after ${timeoutMs}ms`,
      ...(tail === undefined ? {} : { logTail: tail }),
    })
  }
  if (result.cancelled === true || ctx.signal.aborted) {
    cancelled(`command "${resolved.command}"`)
  }
  if (result.truncated === true) {
    const tail = tailText(result.stdout) ?? tailText(result.stderr)
    raise({
      domain: 'execution',
      code: 'invalid-response',
      message: `provider "${providerId}" command "${resolved.command}" produced truncated output`,
      ...(tail === undefined ? {} : { logTail: tail }),
    })
  }

  const run: ToolRunContext<Request> = {
    providerId,
    request,
    text,
    settings,
    command: resolved.command,
    args: resolved.args,
    timeoutMs,
  }
  return { result, run }
}

// 编译期确认 Schema 在 shared 支持的子集内（失败会让构建直接报错，而不是运行时）。
const schemaIssues = validateSettingsSchema(DEFAULT_TOOL_SETTINGS_SCHEMA)
if (schemaIssues.length > 0) {
  throw new Error(
    `DEFAULT_TOOL_SETTINGS_SCHEMA is invalid: ${schemaIssues
      .map((issue) => `${issue.path}: ${issue.message}`)
      .join('; ')}`,
  )
}
