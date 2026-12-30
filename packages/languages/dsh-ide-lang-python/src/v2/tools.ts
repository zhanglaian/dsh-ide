/**
 * Python 的 ruff 外部工具 provider（W4）。
 *
 * 经通用的 `createCommandFormatter` / `createCommandLinter`（`dsh-ide-languages`
 * host/external-tools）执行；本文件只提供 Python/ruff 专属的命令、参数、JSON 解析与
 * descriptor。所有文件读取与执行都走宿主注入端口（`platform.portsFor(providerId)` 按
 * manifest 的 `project.read` / `process.exec` 裁剪），不直接 spawn / 读盘。
 *
 * 约定：
 * - **availability = auto**：ruff 是 Python 目前唯一的 formatting / 独立 linter 候选；
 *   未安装 ruff 或执行失败时由该 provider 归因报错（不静默换源，也不预探测/懒启动
 *   进程以外的东西）。设置 `enabled:false` 时 formatter 与 linter 都返回 `[]`
 *   （不读文档、不执行）。
 * - **命令**：默认 `ruff`；formatter `format --stdin-filename <uri> -`，linter
 *   `check --output-format=json --stdin-filename <uri> -`，文档文本经 stdin 传入。
 *   `settings.command` / `settings.args` 可覆盖（`{file}` 替换为 `request.uri`）。
 * - **linter 退出码**：ruff 有诊断时退出 1，因此 `acceptExitCodes: [0, 1]`；退出 0 且
 *   stdout 为空 → `[]`；退出 1 但 stdout 为空按 `invalid-response` 拒绝（不伪造空结果）；
 *   其它退出码 → `execution-failed`（带 stderr 尾）；非法 JSON / 非法形状 →
 *   `invalid-response`。
 * - **严重级别**：ruff JSON 没有 severity 字段，默认 `'warning'`（不猜 E/F 前缀）；
 *   可通过 `severity` 选项按条目映射。
 * - **位置**：ruff 行列 1-based → v2 0-based；浮点值 `Math.trunc` 向 0 取整（简化，
 *   不做 UTF-16 码元校正）；clamp 到 ≥0；`end_location` 缺失时退化为起点，end 早于
 *   start 时收拢成零宽区间。
 * - 不实现 rangeFormatting / codeActions；manifest 也不声明它们（ruff JSON 的 fix
 *   不映射为代码动作）。
 */
import type {
  DiagnosticSeverity,
  FeatureProviderDescriptor,
  FeatureRef,
  FormatRequest,
  FormatterProvider,
  LintRequest,
  LinterProvider,
  ManifestProvider,
  Position,
  ProviderDiagnostic,
  ProviderBase,
  ProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { makeProviderId, manifestProviderDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  DEFAULT_TOOL_SETTINGS_SCHEMA,
  createCommandFormatter,
  createCommandLinter,
  type FormatterDescriptor,
  type LinterDescriptor,
  type LinterParse,
  type ToolPortsSource,
  type ToolSettingsSource,
} from '@zhangzhian/dsh-ide-languages'
import { PYTHON_PACK_ID, PYTHON_V2_MANIFEST } from './manifest.js'

export { DEFAULT_TOOL_SETTINGS_SCHEMA }

/** 默认 ruff 可执行文件名。 */
export const PYTHON_RUFF_COMMAND = 'ruff'

/** ruff JSON 诊断里的 1-based 位置。 */
export interface RuffDiagnosticLocation {
  readonly row: number
  readonly column: number
}

/** ruff `check --output-format=json` 的单条诊断（只列实际消费的字段）。 */
export interface RuffDiagnosticJson {
  readonly filename?: string
  readonly location: RuffDiagnosticLocation
  readonly end_location?: RuffDiagnosticLocation
  readonly code?: string | number | null
  readonly message: string
  readonly url?: string
  readonly fix?: unknown
}

/** 严重级别映射选项（默认 `'warning'`，因为 ruff JSON 不带 severity）。 */
export type RuffSeverityMapper = (diagnostic: RuffDiagnosticJson) => DiagnosticSeverity

const DIAGNOSTIC_SEVERITIES: readonly DiagnosticSeverity[] = ['error', 'warning', 'information', 'hint']

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function ruffLocationOf(value: unknown, label: string): { readonly row: number; readonly column: number } {
  if (!isRecord(value)) throw new Error(`${label} must be an object with row/column`)
  const row = value['row']
  const column = value['column']
  if (typeof row !== 'number' || !Number.isFinite(row)) {
    throw new Error(`${label}.row must be a finite number`)
  }
  if (typeof column !== 'number' || !Number.isFinite(column)) {
    throw new Error(`${label}.column must be a finite number`)
  }
  return { row, column }
}

/**
 * ruff 的 1-based row/column → v2 的 0-based Position。
 *
 * 浮点列/行按 `Math.trunc` 向 0 取整（简化：不做 UTF-16 码元/宽字符校正），并 clamp
 * 到 ≥0。非有限数值或非对象由调用方（`parseRuffDiagnostics`）先校验。
 */
export function ruffPositionOf(location: RuffDiagnosticLocation): Position {
  return {
    line: Math.max(0, Math.trunc(location.row - 1)),
    character: Math.max(0, Math.trunc(location.column - 1)),
  }
}

/**
 * 解析 ruff `check --output-format=json` 的 stdout。
 *
 * - 空 stdout → `[]`（“空输出是否可接受”由调用方按退出码决定）；
 * - 非数组 / 条目缺 location/message、数值非有限 → 抛可读 Error（provider 包装成
 *   `invalid-response`）；
 * - 位置映射见 `ruffPositionOf`；`end_location` 缺失时为起点；end 早于 start 时收拢
 *   为零宽区间；
 * - `code` 为 null/缺失时不填；`source` 固定 `'ruff'`；`url` / `fix` 丢弃（不实现
 *   codeActions）。
 */
export function parseRuffDiagnostics(
  stdout: string,
  uri: string,
  options: { readonly severity?: RuffSeverityMapper } = {},
): readonly ProviderDiagnostic[] {
  if (stdout.trim() === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error) {
    throw new Error(`ruff output is not valid JSON: ${errorMessage(error)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error('ruff output must be a JSON array of diagnostics')
  }
  const severityOf: RuffSeverityMapper = options.severity ?? (() => 'warning')
  const diagnostics: ProviderDiagnostic[] = []
  parsed.forEach((value, index) => {
    const label = `ruff diagnostic[${String(index)}]`
    if (!isRecord(value)) throw new Error(`${label} must be an object`)
    const location = ruffLocationOf(value['location'], `${label}.location`)
    const endLocation = value['end_location'] === undefined
      ? location
      : ruffLocationOf(value['end_location'], `${label}.end_location`)
    if (typeof value['message'] !== 'string') {
      throw new Error(`${label}.message must be a string`)
    }
    const start = ruffPositionOf(location)
    const rawEnd = ruffPositionOf(endLocation)
    const end =
      rawEnd.line < start.line || (rawEnd.line === start.line && rawEnd.character < start.character)
        ? start
        : rawEnd
    const rawCode = value['code']
    const code =
      typeof rawCode === 'string' && rawCode !== ''
        ? rawCode
        : typeof rawCode === 'number' && Number.isFinite(rawCode)
          ? rawCode
          : undefined
    const severity = severityOf(value as unknown as RuffDiagnosticJson)
    if (!DIAGNOSTIC_SEVERITIES.includes(severity)) {
      throw new Error(`${label} severity mapping returned an unsupported severity: ${String(severity)}`)
    }
    diagnostics.push({
      uri,
      range: { start, end },
      severity,
      ...(code === undefined ? {} : { code }),
      source: 'ruff',
      message: value['message'],
    })
  })
  return diagnostics
}

/** ruff provider 工厂选项。 */
export interface PythonRuffToolOptions {
  /** canonical id 前缀；默认 `python`（`python#ruff-format` / `python#ruff-lint`）。 */
  readonly packId?: string | undefined
  /** 宿主端口 getter（`platform.portsFor(providerId)`）；省略 = `{}`（无端口→权限错误）。 */
  readonly ports?: ToolPortsSource | undefined
  /** 设置 getter/对象；省略 = `{}`。注册时传 `platform.settingsOf(id).value` 的 getter。 */
  readonly settings?: ToolSettingsSource | undefined
  /** 默认命令；省略 = `ruff`（`settings.command` 优先）。 */
  readonly command?: string | undefined
  /** 默认参数；省略 = ruff 的 stdin 参数（`settings.args` 优先，支持 `{file}`）。 */
  readonly args?: readonly string[] | undefined
  /** 默认超时（毫秒）；`settings.timeoutMs` 优先。 */
  readonly timeoutMs?: number | undefined
}

/** linter 额外选项。 */
export interface PythonRuffLinterOptions extends PythonRuffToolOptions {
  /** ruff JSON 无 severity；默认全部 `'warning'`，可用此选项按条目映射。 */
  readonly severity?: RuffSeverityMapper | undefined
}

// ─────────────────────────── descriptor（manifest 派生） ───────────────────────────

function manifestEntryOf(localId: 'ruff-format' | 'ruff-lint'): ManifestProvider {
  const declared = PYTHON_V2_MANIFEST.providers?.find((entry) => entry.id === localId)
  if (declared === undefined) {
    throw new Error(`Python v2 manifest is missing provider "${localId}"`)
  }
  return declared
}

function ruffBaseOf(localId: 'ruff-format' | 'ruff-lint'): ProviderBase {
  const provider = manifestProviderDescriptor(PYTHON_V2_MANIFEST, manifestEntryOf(localId))
  const base: ProviderBase = {
    id: provider.id,
    role: provider.role,
    name: provider.name,
    scope: provider.scope,
    ...(provider.languages === undefined ? {} : { languages: [...provider.languages] }),
    ...(provider.availability === undefined ? {} : { availability: provider.availability }),
    ...(provider.priority === undefined ? {} : { priority: provider.priority }),
    ...(provider.settingsSchema === undefined ? {} : { settingsSchema: provider.settingsSchema }),
    ...(provider.activation === undefined ? {} : { activation: provider.activation }),
  }
  return base
}

function ruffFeaturesOf(localId: 'ruff-format' | 'ruff-lint'): readonly FeatureRef[] {
  return (manifestEntryOf(localId).features ?? []).map((ref) => ({ id: ref.id, version: ref.version }))
}

/** descriptor id 覆盖 packId（默认 python）；其余元数据来自 manifest。 */
function ruffProviderId(packId: string, localId: 'ruff-format' | 'ruff-lint'): ProviderId {
  return makeProviderId(packId, localId)
}

function ruffFormatterDescriptor(packId: string): FormatterDescriptor {
  const base = ruffBaseOf('ruff-format')
  return {
    ...base,
    id: ruffProviderId(packId, 'ruff-format'),
    role: 'formatter',
    languages: base.languages ?? ['python'],
    features: ruffFeaturesOf('ruff-format'),
  }
}

function ruffLinterDescriptor(packId: string): LinterDescriptor {
  const base = ruffBaseOf('ruff-lint')
  return {
    ...base,
    id: ruffProviderId(packId, 'ruff-lint'),
    role: 'linter',
    languages: base.languages ?? ['python'],
    features: ruffFeaturesOf('ruff-lint'),
  }
}

// 编译期/加载期断言 manifest 的 ruff 元数据符合本文件假设：避免两份 descriptor 漂移。
function assertRuffManifestShape(descriptor: FeatureProviderDescriptor): void {
  if (descriptor.features.length === 0) {
    throw new Error(`Python ruff provider "${descriptor.id}" has no features in the manifest`)
  }
}

// ─────────────────────────── 默认命令 ───────────────────────────

/** formatter 默认参数：stdin 文本 + `--stdin-filename <uri>` 让 ruff 按文件名解析配置。 */
export function defaultRuffFormatArgs(request: FormatRequest): readonly string[] {
  return ['format', '--stdin-filename', request.uri, '-']
}

/** linter 默认参数：JSON 输出 + stdin 文本 + `--stdin-filename <uri>`。 */
export function defaultRuffCheckArgs(request: LintRequest): readonly string[] {
  return ['check', '--output-format=json', '--stdin-filename', request.uri, '-']
}

// ─────────────────────────── provider 工厂 ───────────────────────────

/**
 * 创建 Python 的 ruff formatter provider（默认 `python#ruff-format`）。
 *
 * 默认解析整段 stdout 替换全文（与原文相同 → `[]`）；失败归因到本 provider。
 */
export function createPythonRuffFormatterProvider(
  options: PythonRuffToolOptions = {},
): FormatterProvider {
  const packId = options.packId ?? PYTHON_PACK_ID
  const descriptor = ruffFormatterDescriptor(packId)
  assertRuffManifestShape(descriptor)
  return createCommandFormatter({
    descriptor,
    ports: options.ports ?? {},
    command: options.command ?? PYTHON_RUFF_COMMAND,
    args: options.args ?? defaultRuffFormatArgs,
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
}

/**
 * 创建 Python 的 ruff linter provider（默认 `python#ruff-lint`）。
 *
 * 退出码 `[0, 1]` 都解析 stdout；`acceptExitCodes` 由通用辅助检查，非接受退出码为
 * `execution-failed`。空 stdout + 退出 0 → `[]`；空 stdout + 退出 1 → `invalid-response`。
 */
export function createPythonRuffLinterProvider(
  options: PythonRuffLinterOptions = {},
): LinterProvider {
  const packId = options.packId ?? PYTHON_PACK_ID
  const descriptor = ruffLinterDescriptor(packId)
  assertRuffManifestShape(descriptor)
  const severity = options.severity
  const parse: LinterParse = (result, context) => {
    if (result.stdout.trim() === '') {
      if (result.exitCode === 0) return []
      throw new Error(
        `ruff exited with code ${String(result.exitCode)} but produced no JSON diagnostics on stdout`,
      )
    }
    return parseRuffDiagnostics(
      result.stdout,
      context.request.uri,
      severity === undefined ? {} : { severity },
    )
  }
  return createCommandLinter({
    descriptor,
    ports: options.ports ?? {},
    command: options.command ?? PYTHON_RUFF_COMMAND,
    args: options.args ?? defaultRuffCheckArgs,
    acceptExitCodes: [0, 1],
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    parse,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
}
