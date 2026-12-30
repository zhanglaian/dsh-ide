/**
 * 工具链 Agent 工具（`ide_toolchain_status` / `ide_toolchain_configure`）以及
 * `run_start` 的启动前工具链检查。
 *
 * ## 为什么需要这两个工具
 *
 * 运行/测试工具已经能读工作区工具链（`RunsService.launchToolchains`），项目配置
 * 也能写（`.dshremote/project.json`，`RunsService.projectConfig / projectConfigSave`），
 * 但 AI 工具面以前没有入口：模型只看到运行失败后的 `mvn: not found`，既不知道
 * 工作区解析出了什么，也没有合法途径把自己的发现告诉宿主。结果它要么猜命令，
 * 要么去改用户仓库。这里只做一层很薄的适配：
 * - `ide_toolchain_status`（只读 R0）：把 `launchToolchains` 的视图压成有界、可读
 *   的结果（解析结果 / 候选条目 / 缺什么 / 诊断）；
 * - `ide_toolchain_configure`（变更 R1）：只写**项目级**配置，保留 env/run 与其它
 *   toolchain 字段，不静默改全局设置、不安装工具链、不覆盖读不懂的用户配置。
 *
 * ## R0 / R1
 *
 * 与仓库其它工具一致：只读工具 `isConcurrencySafe: () => true`，变更工具不声明，
 * 审批/权限沿用宿主策略，工具内部不新建一套权限系统。
 *
 * ## 启动前检查
 *
 * `run_start` 对**可安全判定**的 Java/构建工具命令（`mvn` / `gradlew` / `java`
 * 这类 argv 头 + Java 相关 kind）在启动前读取工作区工具链视图；没有有效解析也没有
 * 项目 wrapper 时，不调用 `service.start`，直接返回可读的结构化失败与 next step。
 * 非 Java kind（python / typescript / node / npm-script / vue-dev …）或 argv 头无法
 * 判断的请求一律照常启动（失败时再追加提示），不误拦。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import type { RunsService } from '../service.js'
import type {
  ProjectConfig,
  ProjectConfigView,
  ProjectToolchainConfig,
  WorkspaceToolchainEntry,
  WorkspaceToolchainsView,
} from '../launch/contract.js'
import {
  validateToolchainSelectionFormat,
  type ProjectToolchainValidation,
  type ToolchainValidation,
} from '../launch/toolchain-validate.js'
import { isGradleArgv0, isMavenArgv0 } from '../launch/toolchain-guard.js'
import { clipText, joinCapped, messageOf, resolveTools, serviceReaderOf } from './agent-util.js'

/** 状态/预检里视为"核心工具链"的 kind（顺序固定，便于读）。 */
export const CORE_TOOLCHAIN_KINDS = ['jdk', 'maven', 'gradle', 'node'] as const

/** 一条状态结果里最多返回的候选条目数（其余用 entriesTruncated 标注）。 */
export const MAX_TOOLCHAIN_STATUS_ENTRIES = 30

/** 一条状态结果里最多返回的诊断条数。 */
export const MAX_TOOLCHAIN_STATUS_DIAGNOSTICS = 10

/** 单条路径 / 标签 / 诊断的最大字符数。 */
export const MAX_TOOLCHAIN_TEXT_CHARS = 500

/** 工具 render 的字符预算。 */
export const MAX_TOOLCHAIN_RENDER_CHARS = 6000

/** Java / 构建工具相关的 kind（只有这些 kind 进入启动前检查）。 */
export const JAVA_TOOLCHAIN_KINDS: readonly string[] = Object.freeze([
  'maven',
  'gradle',
  'java',
  'maven-goal',
  'gradle-goal',
  'spring-boot',
  'java-application',
  'jvm',
])

/** 一条工具链条目在工具返回值里的形状。 */
export interface ToolchainEntryValue {
  kind: string
  id?: string
  path?: string
  source?: string
  label?: string
  version?: string
  wrapper?: boolean
}

/** `ide_toolchain_status` 的返回值。 */
export interface ToolchainStatusValue {
  ok: boolean
  workspaceRoot?: string
  line?: string
  resolved?: ToolchainEntryValue[]
  entries?: ToolchainEntryValue[]
  entriesTotal?: number
  entriesTruncated?: boolean
  /** 整体是否发生裁剪（entries 或 diagnostics）；与其它工具的口径一致。 */
  truncated?: boolean
  diagnostics?: string[]
  missing?: string[]
  next?: string[]
  failure?: { code: string; message: string }
}

/** 写入前/后的项目配置摘要。 */
export interface ProjectConfigSummaryValue {
  toolchain: JsonValue
  envKeys: string[]
  runConfigured: boolean
}

/** `ide_toolchain_configure` 的返回值。 */
export interface ToolchainConfigureValue {
  ok: boolean
  kind?: string
  path?: string
  version?: string
  previousPath?: string
  changed?: boolean
  configPath?: string
  before?: ProjectConfigSummaryValue
  after?: ProjectConfigSummaryValue
  preserved?: { env: boolean; run: boolean; otherToolchains: string[] }
  next?: string[]
  failure?: { code: string; message: string }
}

/** 工具层消费的最小 RunsService 面（真实 `RunsService` 结构性满足）。 */
export interface ToolchainToolsService {
  launchToolchains?(scope: WorkspaceFileScope): Promise<WorkspaceToolchainsView>
  launchToolchainsAt?(root: string): Promise<WorkspaceToolchainsView>
  projectConfig?(scope: WorkspaceFileScope): Promise<ProjectConfigView>
  projectConfigSave?(scope: WorkspaceFileScope, config: ProjectConfig): Promise<ProjectConfigView>
  projectToolchainCheck?(scope: WorkspaceFileScope, kind: string, path: string): Promise<ProjectToolchainValidation>
  validateToolchain?(scope: WorkspaceFileScope, kind: string, path: string): Promise<ToolchainValidation>
}

interface FailureValue {
  code: string
  message: string
}

const failureSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string', required: true },
    message: { type: 'string', required: true },
  },
} as const

const entrySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    id: { type: 'string' },
    path: { type: 'string' },
    source: { type: 'string' },
    label: { type: 'string' },
    version: { type: 'string' },
    wrapper: { type: 'boolean' },
  },
} as const

const summarySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    toolchain: { type: 'json', required: true },
    envKeys: { type: 'array', required: true, items: { type: 'string' } },
    runConfigured: { type: 'boolean', required: true },
  },
} as const

const preservedSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    env: { type: 'boolean', required: true },
    run: { type: 'boolean', required: true },
    otherToolchains: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

/** 把项目配置的 toolchain 段归一成纯字符串表（丢掉 undefined）。 */
function toolchainRecordOf(toolchain: ProjectToolchainConfig | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [kind, value] of Object.entries(toolchain ?? {})) {
    if (typeof value === 'string' && value.trim() !== '') out[kind] = value
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 有界文本裁剪。 */
function boundedText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return clipText(value, MAX_TOOLCHAIN_TEXT_CHARS) ?? ''
}

function entryValueOf(entry: WorkspaceToolchainEntry, kindOverride?: string): ToolchainEntryValue {
  const kind = kindOverride ?? String(entry.kind)
  const path = boundedText(entry.path)
  const source = boundedText(entry.source)
  const label = typeof entry.label === 'string' ? clipText(entry.label, 160) : undefined
  const version = typeof entry.version === 'string' ? clipText(entry.version, 80) : undefined
  return {
    kind,
    ...(entry.id === undefined ? {} : { id: entry.id }),
    ...(path === undefined ? {} : { path }),
    ...(source === undefined ? {} : { source }),
    ...(label === undefined ? {} : { label }),
    ...(version === undefined ? {} : { version }),
    ...(entry.wrapper === true ? { wrapper: true } : {}),
  }
}

/**
 * 工具链视图 → 有界可读的状态结果（纯函数）。
 *
 * 输出有界：候选条目最多 {@link MAX_TOOLCHAIN_STATUS_ENTRIES} 条，诊断最多
 * {@link MAX_TOOLCHAIN_STATUS_DIAGNOSTICS} 条，路径/标签/诊断按
 * {@link MAX_TOOLCHAIN_TEXT_CHARS} 裁剪；多出来的条目标注 `entriesTruncated`。
 * @param view - `launchToolchains` 的返回体。
 * @param workspaceRoot - 当前会话工作区根（给人看的上下文）。
 * @returns 状态值。
 */
export function toolchainStatusValueOf(
  view: WorkspaceToolchainsView,
  workspaceRoot: string,
): ToolchainStatusValue {
  const entries = Array.isArray(view.entries) ? view.entries : []
  const byId = new Map<string, WorkspaceToolchainEntry>()
  for (const entry of entries) {
    if (typeof entry.id === 'string') byId.set(entry.id, entry)
  }
  const resolved: ToolchainEntryValue[] = []
  const missing: string[] = []
  for (const kind of CORE_TOOLCHAIN_KINDS) {
    const id = view.resolved?.[kind]
    if (typeof id !== 'string' || id.trim() === '') {
      missing.push(kind)
      continue
    }
    const entry = byId.get(id)
    if (entry !== undefined) {
      resolved.push(entryValueOf(entry, kind))
    } else {
      resolved.push({ kind, id })
    }
  }
  const shownEntries = entries.slice(0, MAX_TOOLCHAIN_STATUS_ENTRIES).map((entry) => entryValueOf(entry))
  const entriesTruncated = entries.length > shownEntries.length
  const allDiagnostics = Array.isArray(view.diagnostics) ? view.diagnostics : []
  const shownDiagnostics = allDiagnostics
    .slice(0, MAX_TOOLCHAIN_STATUS_DIAGNOSTICS)
    .map((item) => boundedText(String(item)) ?? '')
  if (allDiagnostics.length > shownDiagnostics.length) {
    shownDiagnostics.push(`… ${String(allDiagnostics.length - shownDiagnostics.length)} more diagnostic(s) not shown`)
  }
  const diagnosticsTruncated = allDiagnostics.length > MAX_TOOLCHAIN_STATUS_DIAGNOSTICS
  return {
    ok: true,
    workspaceRoot,
    line: typeof view.line === 'string' ? boundedText(view.line) ?? '' : '',
    resolved,
    entries: shownEntries,
    entriesTotal: entries.length,
    entriesTruncated,
    truncated: entriesTruncated || diagnosticsTruncated,
    diagnostics: shownDiagnostics,
    missing,
    ...(missing.length === 0
      ? {}
      : {
          next: [
            'Call ide_toolchain_configure with kind and an absolute path for any missing toolchain that is already installed, ' +
              'or configure it in IDE Settings (Developer tools → Toolchains).',
            'Then call run_start again.',
          ],
        }),
  }
}

/** 给失败/预检结果的一组可操作 next step。 */
export function toolchainNextSteps(missing?: readonly string[]): string[] {
  const which = missing === undefined || missing.length === 0 ? '' : ` (${missing.join(', ')})`
  return [
    'Call ide_toolchain_status to inspect resolved toolchains, candidate entries and diagnostics for this workspace.',
    `If the required toolchain${which} is already installed, call ide_toolchain_configure with its kind and absolute path ` +
      '(project-level only; global settings are not changed), then call run_start again.',
    'If it is not installed, install it and configure it in IDE Settings (Developer tools → Toolchains), or add a project wrapper, then call run_start again.',
  ]
}

/** 一个 `java` / `javac` / `jar` argv 头是不是 JVM 可执行文件。 */
export function isJavaArgv0(argv0: string | undefined, platform: string = process.platform): boolean {
  if (argv0 === undefined) return false
  const command = platform === 'win32' ? argv0.replaceAll('\\', '/') : argv0
  return /(?:^|\/)(?:java|javac|jar)(?:\.exe)?$/iu.test(command)
}

/** 启动前检查的输入。 */
export interface StartPreflightInput {
  readonly kind: string
  readonly argv: readonly string[]
  readonly platform?: string | undefined
}

/** 启动前检查的结论。 */
export type StartPreflightResult =
  | { readonly blocked: false }
  | {
      readonly blocked: true
      readonly required: readonly string[]
      readonly missing: readonly string[]
      readonly reason: string
      readonly next: readonly string[]
    }

/**
 * 这次启动是否在预检范围内：Java/构建工具相关 kind 且 argv 头能识别出主工具链。
 * 调用方据此决定要不要读工作区工具链视图（非 Java kind 不产生多余读取）。
 * @param input - kind 与 argv。
 * @returns 需要预检则 true。
 */
export function startPreflightApplies(input: StartPreflightInput): boolean {
  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : ''
  if (!JAVA_TOOLCHAIN_KINDS.includes(kind)) return false
  const platform = input.platform ?? process.platform
  const argv = Array.isArray(input.argv) ? input.argv : []
  return requiredToolchainsForArgv(argv, platform).length > 0
}

/**
 * 根据 argv 头判断一次 Java/构建工具启动需要哪一样**主工具链**。
 *
 * 只返回 `maven` / `gradle` / `jdk`（按命令本身判断，不依赖 kind 名称）：
 * `mvn…` → maven、`gradle…` → gradle、`java…` → jdk。其它命令（shell 包装、
 * 自定义脚本等）无法安全判断，返回空数组 —— 调用方照常启动。
 * @param argv - 完整 argv。
 * @param platform - 平台（决定路径分隔符归一）。
 * @returns 需要的主工具链 kinds。
 */
export function requiredToolchainsForArgv(
  argv: readonly string[],
  platform: string = process.platform,
): string[] {
  const argv0 = typeof argv[0] === 'string' ? argv[0].trim() : ''
  if (argv0 === '') return []
  if (isMavenArgv0(argv0, platform)) return ['maven']
  if (isGradleArgv0(argv0, platform)) return ['gradle']
  if (isJavaArgv0(argv0, platform)) return ['jdk']
  return []
}

/**
 * 视图里这个工具链是否已有可用答案：有效解析（`resolved` 有 id），或工作区
 * wrapper（`wrapper: true` 的条目）。
 * @param view - 工具链视图。
 * @param kind - 工具链 kind。
 * @returns 可用则 true。
 */
export function hasResolvedToolchain(view: WorkspaceToolchainsView, kind: string): boolean {
  const resolved = view.resolved as Readonly<Record<string, string | undefined>> | undefined
  const id = resolved?.[kind]
  if (typeof id === 'string' && id.trim() !== '') return true
  if (kind === 'maven' || kind === 'gradle') {
    return (view.entries ?? []).some((entry) => String(entry.kind) === kind && entry.wrapper === true)
  }
  return false
}

/**
 * `run_start` 的启动前工具链检查（纯函数）。
 *
 * 只在**可安全判定**时拦：
 * - `kind` 是 Java / 构建工具相关（{@link JAVA_TOOLCHAIN_KINDS}）；
 * - argv 头明确是 `mvn` / `gradle` / `java`（含路径与 wrapper 写法）；
 * - 对应主工具链在视图里既没有有效解析、也没有项目 wrapper；
 * - 视图本身可读（调用方拿不到视图时不传，视为不拦）。
 *
 * 非 Java kind、argv 头不可判定、或工具链已解析/wrapper 存在时都返回
 * `{ blocked: false }`，保持原启动逻辑 —— 不误拦 Python / Node / TypeScript /
 * npm-script / vue-dev 等运行。
 * @param input - kind 与 argv。
 * @param view - 工作区工具链视图；undefined = 无法检查（不拦）。
 * @returns 是否拦截以及可读原因 / next step。
 */
export function startToolchainPreflight(
  input: StartPreflightInput,
  view: WorkspaceToolchainsView | undefined,
): StartPreflightResult {
  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : ''
  if (!JAVA_TOOLCHAIN_KINDS.includes(kind)) return { blocked: false }
  const platform = input.platform ?? process.platform
  const argv = Array.isArray(input.argv) ? input.argv : []
  const required = requiredToolchainsForArgv(argv, platform)
  if (required.length === 0) return { blocked: false }
  if (view === undefined || !isRecord(view.resolved)) return { blocked: false }
  const missing = required.filter((item) => !hasResolvedToolchain(view, item))
  if (missing.length === 0) return { blocked: false }
  const argv0 = typeof argv[0] === 'string' ? argv[0].trim() : ''
  return {
    blocked: true,
    required,
    missing,
    reason:
      `This launch needs the workspace ${missing.join(' / ')} toolchain for "${argv0}" ` +
      `(run kind "${kind}"), but none is resolved by project/global settings and no project wrapper was detected. ` +
      'The process was not started.',
    next: toolchainNextSteps(missing),
  }
}

/** 渲染工具链状态值。 */
function renderStatus(value: ToolchainStatusValue): string {
  if (!value.ok) {
    return `Toolchain status unavailable: ${value.failure?.message ?? 'unknown error'}`
  }
  const lines: string[] = []
  if (value.workspaceRoot !== undefined) lines.push(`Workspace toolchains (${value.workspaceRoot}):`)
  const resolved = value.resolved ?? []
  if (resolved.length === 0) {
    lines.push('Resolved: (none)')
  } else {
    lines.push('Resolved:')
    for (const entry of resolved) {
      const where = entry.path ?? '(entry not listed)'
      const bits = [`- ${entry.kind}: ${where}`]
      if (entry.version !== undefined) bits.push(`v${entry.version}`)
      if (entry.source !== undefined) bits.push(`[${entry.source}]`)
      if (entry.label !== undefined) bits.push(`(${entry.label})`)
      if (entry.wrapper === true) bits.push('wrapper')
      lines.push(bits.join(' '))
    }
  }
  const entries = value.entries ?? []
  const total = value.entriesTotal ?? entries.length
  if (entries.length === 0) {
    lines.push('Candidate entries: (none)')
  } else {
    lines.push(
      `Candidate entries (${entries.length} of ${total}${value.entriesTruncated === true ? ', truncated' : ''}):`,
    )
    for (const entry of entries) {
      const bits = [`- [${entry.kind}] ${entry.path ?? '(no path)'}`]
      if (entry.version !== undefined) bits.push(`v${entry.version}`)
      if (entry.source !== undefined) bits.push(`[${entry.source}]`)
      if (entry.wrapper === true) bits.push('wrapper')
      if (entry.label !== undefined) bits.push(`(${entry.label})`)
      lines.push(bits.join(' '))
    }
    if (value.entriesTruncated === true) {
      lines.push(`… ${String(Math.max(0, total - entries.length))} more entry(ies) not shown (truncated)`)
    }
  }
  const missing = value.missing ?? []
  lines.push(`Missing: ${missing.length === 0 ? 'none' : missing.join(', ')}`)
  const diagnostics = value.diagnostics ?? []
  if (diagnostics.length > 0) {
    lines.push('Diagnostics:')
    for (const item of diagnostics) lines.push(`- ${item}`)
  }
  const next = value.next ?? []
  if (next.length > 0) {
    lines.push('Next:')
    for (const item of next) lines.push(`- ${item}`)
  }
  return joinCapped(lines, MAX_TOOLCHAIN_RENDER_CHARS, '… (toolchain status truncated)')
}

/** 渲染配置工具的值。 */
function renderConfigure(value: ToolchainConfigureValue): string {
  if (!value.ok) {
    const lines = [`did not configure the project toolchain: ${value.failure?.message ?? 'unknown error'}`]
    for (const item of value.next ?? []) lines.push(`- ${item}`)
    return joinCapped(lines, MAX_TOOLCHAIN_RENDER_CHARS, '… (truncated)')
  }
  const lines: string[] = []
  lines.push(
    `Configured project toolchain ${value.kind ?? '?'} → ${value.path ?? '?'}` +
      `${value.version === undefined ? '' : ` (v${value.version})`}`,
  )
  if (value.configPath !== undefined) lines.push(`Written to project config: ${value.configPath}`)
  lines.push(
    value.previousPath === undefined
      ? 'Previous value: (none in project config)'
      : `Previous value: ${value.previousPath}${value.changed === false ? ' (unchanged)' : ''}`,
  )
  if (value.before !== undefined && value.after !== undefined) {
    const beforeKinds = summaryToolchainKeys(value.before).sort()
    const afterKinds = summaryToolchainKeys(value.after).sort()
    lines.push(
      `Project toolchain keys: [${beforeKinds.join(', ')}] → [${afterKinds.join(', ')}]`,
    )
    lines.push(
      `Preserved: env=${String(value.preserved?.env ?? false)} (${value.after.envKeys.length} key(s)), ` +
        `run=${String(value.preserved?.run ?? false)}, ` +
        `otherToolchains=[${(value.preserved?.otherToolchains ?? []).join(', ')}]`,
    )
  }
  const next = value.next ?? []
  if (next.length > 0) {
    lines.push('Next:')
    for (const item of next) lines.push(`- ${item}`)
  }
  return joinCapped(lines, MAX_TOOLCHAIN_RENDER_CHARS, '… (truncated)')
}

/** 配置摘要。 */
function configSummaryOf(config: ProjectConfig): ProjectConfigSummaryValue {
  const toolchain: Record<string, JsonValue> = {}
  for (const [kind, value] of Object.entries(toolchainRecordOf(config.toolchain))) toolchain[kind] = value
  return {
    toolchain,
    envKeys: Object.keys(config.env ?? {}).sort(),
    runConfigured: config.run !== undefined,
  }
}

/** 摘要里的 toolchain 键（有界展示用；非对象按空处理）。 */
function summaryToolchainKeys(summary: ProjectConfigSummaryValue | undefined): string[] {
  if (summary === undefined) return []
  const value = summary.toolchain
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return []
  return Object.keys(value)
}

/** 老宿主只有宽松校验时的回退适配。 */
async function validationViaLegacy(
  service: ToolchainToolsService,
  scope: WorkspaceFileScope,
  kind: string,
  path: string,
): Promise<ProjectToolchainValidation> {
  if (typeof service.validateToolchain !== 'function') {
    return {
      ok: false,
      kind,
      path,
      code: 'invalid-path',
      message: 'the host does not expose project toolchain validation',
    }
  }
  try {
    const checked = await service.validateToolchain(scope, kind, path)
    if (checked.ok) {
      return { ok: true, kind, path, ...(checked.version === undefined ? {} : { version: checked.version }) }
    }
    const code = checked.reason === 'toolchain.notRunnable' ? ('not-runnable' as const) : ('not-found' as const)
    const detail = checked.detail === undefined ? '' : ` (${checked.detail})`
    return {
      ok: false,
      kind,
      path,
      code,
      message:
        code === 'not-runnable'
          ? `${kind} at ${path} was found but could not be run${detail}`
          : `no usable ${kind} executable was found at ${path}`,
    }
  } catch (cause) {
    return { ok: false, kind, path, code: 'not-found', message: messageOf(cause) }
  }
}

/**
 * 注册工具链的两个 Agent 工具。
 * @param ctx - 注入了 `tools` 的作用域。
 * @param service - 运行服务（真实 `RunsService` 或测试替身）。
 */
export function registerToolchainTools(ctx: Context, service: RunsService | ToolchainToolsService): void {
  const tools = resolveTools(ctx)
  if (tools === undefined) return
  const svc = service as unknown as ToolchainToolsService

  tools.register(
    defineTool({
      name: 'ide_toolchain_status',
      description:
        'Read-only: show this workspace\'s resolved toolchains (JDK, Maven, Gradle, Node) with paths, sources and versions, ' +
        'the bounded candidate entries, project-config diagnostics, and which core toolchains are missing. ' +
        'Call this before configuring a toolchain or when run_start reports a toolchain problem. ' +
        'Resolution is explicit only (project config > global settings > project wrapper); PATH/JAVA_HOME are not scanned.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            workspaceRoot: { type: 'string' },
            line: { type: 'string' },
            resolved: { type: 'array', items: entrySchema },
            entries: { type: 'array', items: entrySchema },
            entriesTotal: { type: 'integer' },
            entriesTruncated: { type: 'boolean' },
            truncated: { type: 'boolean' },
            diagnostics: { type: 'array', items: { type: 'string' } },
            missing: { type: 'array', items: { type: 'string' } },
            next: { type: 'array', items: { type: 'string' } },
            failure: failureSchema,
          },
        },
        render: (_args, value) => textBlock(renderStatus(value)),
      },
      // 只读：模型可以并行查询。
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        if (typeof svc.launchToolchains !== 'function' && typeof svc.launchToolchainsAt !== 'function') {
          return {
            ok: false,
            failure: {
              code: 'unavailable',
              message: 'The runs service (launchToolchains) is unavailable in this host; toolchain status cannot be read.',
            },
          }
        }
        let scope: WorkspaceFileScope
        try {
          scope = await agentScope(exec, serviceReaderOf(ctx))
        } catch (cause) {
          return {
            ok: false,
            failure: {
              code: 'no-workspace',
              message: `This tool must be called by an agent inside a session with a workspace: ${messageOf(cause)}`,
            },
          }
        }
        let view: WorkspaceToolchainsView
        try {
          if (typeof svc.launchToolchains === 'function') {
            view = await svc.launchToolchains(scope)
          } else {
            view = await (svc.launchToolchainsAt as (root: string) => Promise<WorkspaceToolchainsView>)(
              workspaceRootOf(scope),
            )
          }
        } catch (cause) {
          return {
            ok: false,
            failure: {
              code: 'read-failed',
              message: `Could not read workspace toolchains: ${messageOf(cause)}`,
            },
          }
        }
        if (typeof view !== 'object' || view === null) {
          return {
            ok: false,
            failure: {
              code: 'read-failed',
              message: 'Could not read workspace toolchains: the runs service returned no toolchain view.',
            },
          }
        }
        let root = ''
        try {
          root = workspaceRootOf(scope)
        } catch {
          root = ''
        }
        return toolchainStatusValueOf(view, root)
      },
    }),
  )

  tools.register(
    defineTool({
      name: 'ide_toolchain_configure',
      description:
        'Change (R1): set one toolchain path in this workspace\'s PROJECT config (.dshremote/project.json, "toolchain" section). ' +
        'Writes project-level only — never global settings, never installs anything, and preserves existing env/run/other toolchain fields. ' +
        'Pass kind (for example "jdk", "maven", "gradle", "node") and path (an absolute path to the installation directory or executable); ' +
        'the path is validated for existence and a runnable entry before writing. ' +
        'Explain to the user and get confirmation first. After success, call run_start again (or ide_toolchain_status to verify).',
      parameters: {
        kind: {
          type: 'string',
          required: true,
          description: 'Toolchain kind, e.g. "jdk", "maven", "gradle", "node" (lowercase project-config kind id).',
        },
        path: {
          type: 'string',
          required: true,
          description: 'Absolute path to the toolchain installation directory or its executable (e.g. /opt/maven or /opt/jdk-21).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            kind: { type: 'string' },
            path: { type: 'string' },
            version: { type: 'string' },
            previousPath: { type: 'string' },
            changed: { type: 'boolean' },
            configPath: { type: 'string' },
            before: summarySchema,
            after: summarySchema,
            preserved: preservedSchema,
            next: { type: 'array', items: { type: 'string' } },
            failure: failureSchema,
          },
        },
        render: (_args, value) => textBlock(renderConfigure(value)),
      },
      // 变更工具：不声明并发安全（沿用宿主 R1 权限/审批策略）。
      async execute(args, exec) {
        const format = validateToolchainSelectionFormat(args.kind, args.path)
        if (!format.ok) {
          return {
            ok: false,
            kind: format.kind,
            path: format.path,
            failure: { code: format.code, message: format.message },
            next: [
              'Call ide_toolchain_status to inspect this workspace\'s toolchains, then retry ide_toolchain_configure ' +
                'with a lowercase kind and an absolute path to an installed toolchain.',
            ],
          }
        }
        const { kind, path } = format
        const failure = (
          code: string,
          message: string,
          next?: string[],
        ): ToolchainConfigureValue => ({
          ok: false,
          kind,
          path,
          failure: { code, message },
          ...(next === undefined || next.length === 0 ? {} : { next }),
        })
        if (
          typeof svc.projectConfig !== 'function' ||
          typeof svc.projectConfigSave !== 'function' ||
          (typeof svc.projectToolchainCheck !== 'function' && typeof svc.validateToolchain !== 'function')
        ) {
          return failure(
            'unavailable',
            'The runs service (projectConfig / projectConfigSave / projectToolchainCheck) is unavailable in this host.',
          )
        }
        let scope: WorkspaceFileScope
        try {
          scope = await agentScope(exec, serviceReaderOf(ctx))
        } catch (cause) {
          return failure(
            'no-workspace',
            `This tool must be called by an agent inside a session with a workspace: ${messageOf(cause)}`,
          )
        }

        let beforeView: ProjectConfigView
        try {
          beforeView = await svc.projectConfig(scope)
        } catch (cause) {
          return failure('read-failed', `Could not read the project config: ${messageOf(cause)}`)
        }
        if (typeof beforeView !== 'object' || beforeView === null) {
          return failure('read-failed', 'Could not read the project config: the runs service returned no config view.')
        }
        const beforePath = typeof beforeView.path === 'string' ? beforeView.path : '.dshremote/project.json'
        const beforeConfig: ProjectConfig =
          typeof beforeView.config === 'object' && beforeView.config !== null ? beforeView.config : {}
        // 读不懂/被清洗过的字段如果继续写回会丢用户已有的配置；先把修复路径交给人。
        const beforeDiagnostics = Array.isArray(beforeView.diagnostics) ? beforeView.diagnostics : []
        const blockingDiagnostics = beforeDiagnostics.filter((item) => item.code !== 'missing-path')
        if (blockingDiagnostics.length > 0) {
          return {
            ok: false,
            kind,
            path,
            configPath: beforePath,
            failure: {
              code: 'config-invalid',
              message:
                `The project config ${beforePath} has problems that would make a merge lossy: ` +
                `${blockingDiagnostics.map((item) => item.message).join('; ')}. Refusing to overwrite it.`,
            },
            next: [
              `Fix ${beforePath} (valid JSON, valid fields) or remove the broken fields, then retry ide_toolchain_configure.`,
            ],
          }
        }

        let validation: ProjectToolchainValidation
        try {
          validation =
            typeof svc.projectToolchainCheck === 'function'
              ? await svc.projectToolchainCheck(scope, kind, path)
              : await validationViaLegacy(svc, scope, kind, path)
        } catch (cause) {
          return failure('validation-failed', `Could not validate the toolchain path: ${messageOf(cause)}`)
        }
        if (!validation.ok) {
          return failure(
            validation.code ?? 'invalid-path',
            validation.message ?? `The ${kind} path "${path}" is not usable.`,
            [
              'Call ide_toolchain_status to see which toolchains are already configured for this workspace.',
              `Pass an absolute path to an installed ${kind} installation directory or executable, then retry ide_toolchain_configure.`,
            ],
          )
        }

        const before = beforeConfig
        const beforeToolchains = toolchainRecordOf(before.toolchain)
        const previousPath = beforeToolchains[validation.kind]
        const mergedToolchain: Record<string, string> = {
          ...beforeToolchains,
          [validation.kind]: validation.path,
        }
        const merged: ProjectConfig = { ...before, toolchain: mergedToolchain }
        let savedView: ProjectConfigView
        try {
          savedView = await svc.projectConfigSave(scope, merged)
        } catch (cause) {
          return failure('write-failed', `Could not write the project config: ${messageOf(cause)}`)
        }
        if (typeof savedView !== 'object' || savedView === null) {
          return failure(
            'write-unverified',
            'The project config save did not return the saved configuration; the on-disk state is unverified.',
            ['Call ide_toolchain_status to re-read the project config before retrying.'],
          )
        }
        if (typeof savedView.config !== 'object' || savedView.config === null) {
          return failure(
            'write-unverified',
            'The project config save did not return the saved configuration; the on-disk state is unverified.',
            ['Call ide_toolchain_status to re-read the project config before retrying.'],
          )
        }
        const savedPath = typeof savedView.path === 'string' ? savedView.path : beforePath
        const after: ProjectConfig = savedView.config
        const afterToolchains = toolchainRecordOf(after.toolchain)
        if (afterToolchains[validation.kind] !== validation.path) {
          return {
            ok: false,
            kind: validation.kind,
            path: validation.path,
            configPath: savedPath,
            failure: {
              code: 'write-unverified',
              message:
                `The project config save returned without persisting toolchain.${validation.kind} = "${validation.path}". ` +
                'The on-disk configuration may be out of date.',
            },
            next: [`Call ide_toolchain_status to re-read ${savedPath} before retrying.`],
          }
        }
        const otherToolchains = Object.keys(afterToolchains)
          .filter((item) => item !== validation.kind)
          .sort()
        return {
          ok: true,
          kind: validation.kind,
          path: validation.path,
          ...(validation.version === undefined ? {} : { version: validation.version }),
          ...(previousPath === undefined ? {} : { previousPath }),
          changed: previousPath !== validation.path,
          configPath: savedPath,
          before: configSummaryOf(before),
          after: configSummaryOf(after),
          preserved: {
            env: JSON.stringify(before.env ?? {}) === JSON.stringify(after.env ?? {}),
            run: JSON.stringify(before.run ?? null) === JSON.stringify(after.run ?? null),
            otherToolchains,
          },
          next: [
            'Call run_start again (with configId from run_config_list) to launch using the updated project toolchain.',
            'Only the project config (.dshremote/project.json) was written; global settings and installed toolchains were not changed.',
          ],
        }
      },
    }),
  )
}
