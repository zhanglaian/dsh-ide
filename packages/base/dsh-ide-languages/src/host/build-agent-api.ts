/**
 * Language Platform v2 —— Host 侧的构建事实与编译 Agent 服务面（Batch 2 C）。
 *
 * `devtoolsBuildAgent` 把「构建事实（模块 / 项目模型 / classpath）+ 异步编译句柄」收敛成
 * 一个窄的 Host 公共服务，供 5 个 `ide_build_*` Agent 工具与 `/ide build` 命令共用：
 *
 * - 所有构建能力都经 `devtoolsRoleGateway`（`buildDetect` / `buildProjectModel` /
 *   `buildUnitForFile` / `buildClasspath` / `buildCompile`）调用，不 import 具体语言 /
 *   构建包、不写死构建工具；provider 解析、启用/健康校验、取消与错误归因全部复用网关；
 * - 环境变量优先取 `runs.workspaceEnvironment(scope)`（与运行 / 构建共用工具链环境），
 *   runs 服务缺席或不可用时退回 `process.env` 的纯字符串副本；调用方（index.ts）注入
 *   这个读取器，本模块不 import runs 包；
 * - 编译异步：`compile()` 只等 detect / 项目模型 / 单元解析，`buildCompile` 放到后台
 *   Promise 里执行并立即返回 `buildId` 与 `status:'running'`；`compileStatus` /
 *   `compileCancel` 通过有界 job 表查询 / 取消。
 *   **务实替代说明**：构建 provider 的 compile 端口目前是同步 Promise，且语言包不能
 *   引用具体运行 / 构建服务，所以这里用现有构建适配器在后台执行（不新建子进程执行器
 *   或队列）。等通用入队端口（运行队列）存在后，可把后台 Promise 换成入队并保留同
 *   一份 handle 契约。取消通过 `AbortController` 交给 `buildCompile` 的 `signal`；适配器
 *   若忽略 signal，job 会如实以最终完成/失败收尾，不会被伪造成 `cancelled`；
 * - 句柄作用域：job 键按 `sessionId + root + buildId` 隔离，status / cancel 传入不同
 *   sessionId 或 root 的 buildId 一律按未知处理（不泄露存在性）；
 * - 输出有界：units / warnings / classpath entries / 编译输出 / initialLog / 诊断 /
 *   命令参数都裁剪，并在结果里用 `truncated`（以及 `truncatedFields`）标注；
 * - 所有公开方法都不抛：非法输入、无构建 provider、多单元未指定、未知 / 跨作用域句柄、
 *   路径越界、provider 失败都返回可读的 failure。
 */
import { randomUUID } from 'node:crypto'
import type {
  BuildDetectRequest,
  BuildFileRequest,
  BuildUnit,
  BuildUnitRequest,
  BuildWarning,
  Classpath,
  CompileResult,
  ProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { validateWorkspaceRelativePath } from './language-agent-api.js'
import type { LanguageDiagnosticEntry } from './language-agent-api.js'
import type { RoleGateway } from './role-gateway.js'

/** 单次 `modules()` 最多返回的构建单元数。 */
export const MAX_BUILD_UNITS = 200

/** 单次 `modules()` / `classpath()` 最多返回的 warning 数。 */
export const MAX_BUILD_WARNINGS = 50

/** warning 单条 message 的最大字符数。 */
export const MAX_BUILD_WARNING_MESSAGE_CHARS = 500

/** 单个 warning code / 字符串标识的最大字符数。 */
export const MAX_BUILD_WARNING_CODE_CHARS = 100

/** 单个构建单元每类目录列表（sourceRoots / outputDirs / resourceDirs）最多返回的条目数。 */
export const MAX_BUILD_UNIT_PATHS = 100

/** 构建单元单条目录 / 路径的最大字符数。 */
export const MAX_BUILD_UNIT_PATH_CHARS = 500

/** 构建单元 `metadata` 序列化后允许的最大字符数（超过则省略）。 */
export const MAX_BUILD_UNIT_METADATA_CHARS = 2000

/** `classpath()` 最多返回的 entries 数。 */
export const MAX_CLASSPATH_ENTRIES = 200

/** `classpath()` 最多返回的 systemEntries 数。 */
export const MAX_CLASSPATH_SYSTEM_ENTRIES = 100

/** 单条 classpath entry 的最大字符数。 */
export const MAX_CLASSPATH_ENTRY_CHARS = 1000

/** 编译结果 `output`（取尾部）的最大字符数。 */
export const MAX_COMPILE_OUTPUT_CHARS = 4000

/** 编译结果 `initialLog`（取尾部）的最大字符数。 */
export const MAX_COMPILE_INITIAL_LOG_CHARS = 4000

/** 编译结果 `reason`（取头部）的最大字符数。 */
export const MAX_COMPILE_REASON_CHARS = 1000

/** 编译结果 `diagnostics` 最多返回的条数。 */
export const MAX_COMPILE_DIAGNOSTICS = 50

/** 编译诊断单条 message 的最大字符数。 */
export const MAX_COMPILE_DIAGNOSTIC_MESSAGE_CHARS = 500

/** 编译命令 `argv` 最多返回的参数个数。 */
export const MAX_COMPILE_COMMAND_ARGS = 40

/** 编译命令单个参数 / label 的最大字符数。 */
export const MAX_COMPILE_COMMAND_ARG_CHARS = 500

/** failure / 通用 message 的最大字符数。 */
export const MAX_BUILD_MESSAGE_CHARS = 1000

/** 每个 `sessionId + root` 作用域默认保留的编译 job 数（含已完成结果）。 */
export const DEFAULT_MAX_BUILD_JOBS = 50

/** `maxJobs` 选项的硬上限。 */
export const MAX_BUILD_JOBS_LIMIT = 200

/** 构建失败的可读形状（不含堆栈）。 */
export interface BuildAgentFailure {
  readonly code: string
  readonly message: string
}

/** 工具 / 命令输入里的工作区根 + 会话。`root` 由调用方从当前会话作用域取得。 */
export interface BuildAgentScopeInput {
  readonly root: string
  readonly sessionId?: string
}

/** `modules()` 的输入。`path` 是工作区相对文件路径，用来标出所属单元。 */
export interface BuildModulesInput extends BuildAgentScopeInput {
  readonly path?: string
}

/** `classpath()` 的输入。`path` 优先于 `unit`（两者都给时按文件定位单元）。 */
export interface BuildClasspathInput extends BuildAgentScopeInput {
  readonly unit?: string
  readonly path?: string
}

/** `compile()` 的输入。`path` 优先于 `unit`（两者都给时按文件定位单元）。 */
export interface BuildCompileInput extends BuildAgentScopeInput {
  readonly unit?: string
  readonly path?: string
}

/** `compileStatus()` / `compileCancel()` 的句柄输入。 */
export interface BuildCompileHandleInput {
  readonly sessionId: string
  readonly root: string
  readonly buildId: string
}

/** 返回给调用方的最小构建单元标识。 */
export interface BuildAgentUnitRef {
  readonly id: string
  readonly name: string
  readonly dir: string
}

/** `modules()` 结果：带 provider、units、可选匹配单元与 warnings。 */
export type BuildModulesResult =
  | {
      readonly ok: true
      readonly providerId: string
      readonly units: readonly BuildUnit[]
      readonly matchedUnitId?: string
      readonly warnings: readonly BuildWarning[]
      readonly truncated: boolean
      readonly total: number
    }
  | { readonly ok: false; readonly failure: BuildAgentFailure }

/** `classpath()` 结果：单元、有界 entries / systemEntries 与 warnings。 */
export type BuildClasspathResult =
  | {
      readonly ok: true
      readonly providerId: string
      readonly unit: BuildAgentUnitRef
      readonly entries: readonly string[]
      readonly systemEntries?: readonly string[]
      readonly warnings: readonly BuildWarning[]
      readonly truncated: boolean
      readonly total: number
      readonly systemTotal?: number
    }
  | { readonly ok: false; readonly failure: BuildAgentFailure }

/** `compile()` 启动结果：立即返回 buildId 与 `status:'running'`。 */
export type BuildCompileStartResult =
  | {
      readonly ok: true
      readonly buildId: string
      readonly providerId: string
      readonly unit: BuildAgentUnitRef
      readonly status: 'running'
    }
  | { readonly ok: false; readonly failure: BuildAgentFailure }

/** 编译命令事实（有界）。 */
export interface BuildCompileCommand {
  readonly label: string
  readonly argv: readonly string[]
  readonly exitCode?: number
}

/** 编译结果视图（有界、无裸堆栈）。 */
export interface BuildCompileResultView {
  readonly ok: boolean
  readonly ms: number
  readonly output?: string
  readonly reason?: string
  readonly initialLog?: string
  readonly diagnostics?: readonly LanguageDiagnosticEntry[]
  readonly command?: BuildCompileCommand
  readonly truncated: boolean
  readonly truncatedFields?: readonly string[]
}

/** 编译句柄状态。 */
export type BuildCompileStatus = 'running' | 'done' | 'failed' | 'cancelled'

/** `compileStatus()` 结果。 */
export type BuildCompileStatusResult =
  | {
      readonly ok: true
      readonly buildId: string
      readonly providerId: string
      readonly unit: BuildAgentUnitRef
      readonly status: BuildCompileStatus
      readonly result?: BuildCompileResultView
    }
  | { readonly ok: false; readonly failure: BuildAgentFailure }

/** `compileCancel()` 结果。`cancelled:true` 表示已向运行中的 job 发出 abort 信号。 */
export type BuildCompileCancelResult =
  | { readonly ok: true; readonly cancelled: boolean }
  | { readonly ok: false; readonly failure: BuildAgentFailure }

/**
 * `devtoolsBuildAgent` 公共服务的公开契约。
 *
 * 工具、`/ide build` 命令与其它插件都通过它访问同一份构建能力；不暴露 HTTP 细节。
 */
export interface BuildAgentApi {
  /** 检测构建系统并列出构建单元；`path` 存在时标出所属单元（不裁剪 units 列表）。 */
  modules(input: BuildModulesInput): Promise<BuildModulesResult>
  /** 返回一个构建单元的 classpath（有界）；`path` 优先于 `unit`。 */
  classpath(input: BuildClasspathInput): Promise<BuildClasspathResult>
  /** 启动异步编译并立即返回 buildId；不等待 `buildCompile` 完成。 */
  compile(input: BuildCompileInput): Promise<BuildCompileStartResult>
  /** 查询编译句柄状态与有界结果；按 sessionId + root + buildId 隔离。 */
  compileStatus(input: BuildCompileHandleInput): BuildCompileStatusResult
  /** 尝试取消运行中的编译；不伪造成功，最终状态以 compileStatus 为准。 */
  compileCancel(input: BuildCompileHandleInput): BuildCompileCancelResult
}

/** `createBuildAgentApi` 返回的服务实例（多一个插件卸载用的 `dispose`）。 */
export type BuildAgentService = BuildAgentApi & {
  /** 中止全部运行中的编译并清空 job 表；插件卸载时调用。 */
  dispose(): void
}

/** 构建网关的结构子集：真实宿主传 `RoleGateway`，测试可传替身。 */
export type BuildAgentGateway = Pick<
  RoleGateway,
  'buildDetect' | 'buildProjectModel' | 'buildUnitForFile' | 'buildClasspath' | 'buildCompile'
>

/** 工具链环境读取器：由宿主注入（优先 `runs.workspaceEnvironment`）。 */
export type BuildAgentEnvironmentReader = (
  input: BuildAgentScopeInput,
) => Promise<Readonly<Record<string, string>> | undefined> | Readonly<Record<string, string>> | undefined

/** `createBuildAgentApi` 的依赖。 */
export interface BuildAgentApiOptions {
  /** 读取当前角色网关；每次调用时解析（null / undefined 表示网关不可用）。 */
  readonly gateway: () => BuildAgentGateway | undefined
  /** 环境变量读取器；缺席、抛错或返回非对象时退回 `process.env` 的字符串副本。 */
  readonly env?: BuildAgentEnvironmentReader
  /** 时钟（毫秒）；默认 `Date.now`，测试可注入。 */
  readonly now?: () => number
  /** 每个 `sessionId + root` 作用域保留的 job 上限；默认 50，上限 200。 */
  readonly maxJobs?: number
}

interface NormalizedOmit {
  readonly ok: false
  readonly failure: BuildAgentFailure
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failure(code: string, message: string): NormalizedOmit {
  return { ok: false, failure: { code, message: clipHead(message, MAX_BUILD_MESSAGE_CHARS).text } }
}

function clipHead(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  return { text: text.slice(0, max), truncated: true }
}

function clipTail(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  return { text: text.slice(text.length - max), truncated: true }
}

function clampJobLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_BUILD_JOBS
  return Math.max(1, Math.min(MAX_BUILD_JOBS_LIMIT, Math.floor(value)))
}

interface ErrorInfo {
  readonly code: string
  readonly message: string
  readonly providerId?: string
  readonly logTail?: string
}

/** 从网关抛出的结构化 `ProviderError` / 普通 Error 提取可读 code + message（不含堆栈）。 */
function errorInfoOf(error: unknown, fallbackCode: string): ErrorInfo {
  if (isRecord(error)) {
    const nested = error['failure']
    if (isRecord(nested) && typeof nested['code'] === 'string' && typeof nested['message'] === 'string') {
      const providerId = nested['providerId']
      const logTail = nested['logTail']
      return {
        code: nested['code'],
        message: clipHead(nested['message'], MAX_BUILD_MESSAGE_CHARS).text,
        ...(typeof providerId === 'string' ? { providerId } : {}),
        ...(typeof logTail === 'string' ? { logTail } : {}),
      }
    }
    const code = error['code']
    if (error instanceof Error && typeof code === 'string' && code !== '') {
      return { code, message: clipHead(messageOf(error), MAX_BUILD_MESSAGE_CHARS).text }
    }
  }
  return { code: fallbackCode, message: clipHead(messageOf(error), MAX_BUILD_MESSAGE_CHARS).text }
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR'
}

function baseInputOf(input: JsonRecord): { readonly ok: true; readonly root: string; readonly sessionId: string } | NormalizedOmit {
  const root = input['root']
  if (typeof root !== 'string' || root.trim() === '') {
    return failure('invalid-root', 'root must be a non-empty absolute workspace path')
  }
  const rawSession = input['sessionId']
  if (rawSession !== undefined && typeof rawSession !== 'string') {
    return failure('invalid-request', 'sessionId must be a string')
  }
  return { ok: true, root, sessionId: rawSession ?? '' }
}

interface HandleInput {
  readonly sessionId: string
  readonly root: string
  readonly buildId: string
}

function handleInputOf(input: unknown): { readonly ok: true; readonly value: HandleInput } | NormalizedOmit {
  if (!isRecord(input)) return failure('invalid-request', 'input must be an object')
  const sessionId = input['sessionId']
  const root = input['root']
  const buildId = input['buildId']
  if (typeof sessionId !== 'string') return failure('invalid-request', 'sessionId must be a string')
  if (typeof root !== 'string' || root.trim() === '') {
    return failure('invalid-request', 'root must be a non-empty absolute workspace path')
  }
  if (typeof buildId !== 'string' || buildId.trim() === '') {
    return failure('invalid-request', 'buildId must be a non-empty string')
  }
  return { ok: true, value: { sessionId, root, buildId: buildId.trim() } }
}

function scopeKeyOf(sessionId: string, root: string): string {
  return `${sessionId}\u0000${root}`
}

/** 规范化工作区相对目录选择器（保留根目录 `''`）。 */
function normalizeDirSelector(raw: string): string {
  let text = raw.replaceAll('\\', '/').trim()
  text = text.replace(/^\.\/+/u, '')
  if (text === '.') text = ''
  return text.replace(/\/+$/u, '')
}

// ───────────────────────────── 单元 / warning 规范化 ─────────────────────────────

interface UnitNormalization {
  readonly unit: BuildUnit
  readonly truncated: boolean
}

function normalizeStringList(value: unknown): { list: string[]; truncated: boolean } {
  if (!Array.isArray(value)) return { list: [], truncated: false }
  const list: string[] = []
  let truncated = false
  for (const item of value) {
    if (typeof item !== 'string') {
      truncated = true
      continue
    }
    if (list.length >= MAX_BUILD_UNIT_PATHS) {
      truncated = true
      break
    }
    const clipped = clipHead(item, MAX_BUILD_UNIT_PATH_CHARS)
    if (clipped.truncated) truncated = true
    list.push(clipped.text)
  }
  return { list, truncated }
}

function normalizeUnit(value: unknown): UnitNormalization | undefined {
  if (!isRecord(value)) return undefined
  const id = value['id']
  const name = value['name']
  const dir = value['dir']
  if (typeof id !== 'string' || id === '' || typeof name !== 'string' || typeof dir !== 'string') {
    return undefined
  }
  const kind = value['kind'] === 'project' ? 'project' : 'module'
  const sourceRoots = normalizeStringList(value['sourceRoots'])
  const outputDirs = normalizeStringList(value['outputDirs'])
  const resourceDirs = normalizeStringList(value['resourceDirs'])
  let truncated = sourceRoots.truncated || outputDirs.truncated || resourceDirs.truncated
  const pathClip = clipHead(dir, MAX_BUILD_UNIT_PATH_CHARS)
  if (pathClip.truncated) truncated = true
  const nameClip = clipHead(name, MAX_BUILD_UNIT_PATH_CHARS)
  if (nameClip.truncated) truncated = true
  const unit: {
    id: string
    name: string
    dir: string
    kind: 'project' | 'module'
    sourceRoots: readonly string[]
    outputDirs: readonly string[]
    resourceDirs: readonly string[]
    metadata?: Readonly<Record<string, unknown>>
  } = {
    id,
    name: nameClip.text,
    dir: pathClip.text,
    kind,
    sourceRoots: sourceRoots.list,
    outputDirs: outputDirs.list,
    resourceDirs: resourceDirs.list,
  }
  const metadata = value['metadata']
  if (isRecord(metadata)) {
    try {
      const serialized = JSON.stringify(metadata)
      if (typeof serialized === 'string' && serialized.length <= MAX_BUILD_UNIT_METADATA_CHARS) {
        unit.metadata = metadata
      } else {
        truncated = true
      }
    } catch {
      truncated = true
    }
  }
  return { unit, truncated }
}

interface UnitsNormalization {
  readonly units: BuildUnit[]
  readonly total: number
  readonly truncated: boolean
}

function normalizeUnits(value: unknown, max: number): UnitsNormalization {
  const raw = Array.isArray(value) ? value : []
  const normalized: BuildUnit[] = []
  let truncated = raw.length > max
  for (const item of raw) {
    if (normalized.length >= max) break
    const parsed = normalizeUnit(item)
    if (parsed === undefined) {
      truncated = true
      continue
    }
    if (parsed.truncated) truncated = true
    normalized.push(parsed.unit)
  }
  return { units: normalized, total: raw.length, truncated }
}

interface WarningsNormalization {
  readonly warnings: BuildWarning[]
  readonly total: number
  readonly truncated: boolean
}

function normalizeWarnings(value: unknown, max: number): WarningsNormalization {
  const raw = Array.isArray(value) ? value : []
  const warnings: BuildWarning[] = []
  let truncated = raw.length > max
  for (const item of raw) {
    if (warnings.length >= max) break
    if (!isRecord(item)) {
      truncated = true
      continue
    }
    const code = item['code']
    const message = item['message']
    if (typeof code !== 'string' || typeof message !== 'string') {
      truncated = true
      continue
    }
    const codeClip = clipHead(code, MAX_BUILD_WARNING_CODE_CHARS)
    const messageClip = clipHead(message, MAX_BUILD_WARNING_MESSAGE_CHARS)
    if (codeClip.truncated || messageClip.truncated) truncated = true
    const unit = item['unit']
    warnings.push({
      code: codeClip.text,
      message: messageClip.text,
      ...(typeof unit === 'string' ? { unit: clipHead(unit, MAX_BUILD_UNIT_PATH_CHARS).text } : {}),
    })
  }
  if (warnings.length < raw.length) truncated = true
  return { warnings, total: raw.length, truncated }
}

function unitRefOf(unit: BuildUnit): BuildAgentUnitRef {
  return { id: unit.id, name: unit.name, dir: unit.dir }
}

// ───────────────────────────── classpath / compile 结果规范化 ─────────────────────────────

interface ClasspathNormalization {
  readonly entries: string[]
  readonly systemEntries?: string[]
  readonly warnings: BuildWarning[]
  readonly truncated: boolean
  readonly total: number
  readonly systemTotal?: number
}

function normalizeClasspath(value: unknown): ClasspathNormalization {
  const record = isRecord(value) ? value : {}
  const rawEntries = Array.isArray(record['entries']) ? record['entries'] : []
  const entries: string[] = []
  let truncated = false
  for (const item of rawEntries) {
    if (typeof item !== 'string') {
      truncated = true
      continue
    }
    if (entries.length >= MAX_CLASSPATH_ENTRIES) {
      truncated = true
      break
    }
    const clipped = clipHead(item, MAX_CLASSPATH_ENTRY_CHARS)
    if (clipped.truncated) truncated = true
    entries.push(clipped.text)
  }
  if (entries.length < rawEntries.length) truncated = true
  const warningNorm = normalizeWarnings(record['warnings'], MAX_BUILD_WARNINGS)
  if (warningNorm.truncated) truncated = true

  let systemEntries: string[] | undefined
  let systemTotal: number | undefined
  if (Array.isArray(record['systemEntries'])) {
    const rawSystem = record['systemEntries'] as unknown[]
    systemEntries = []
    for (const item of rawSystem) {
      if (typeof item !== 'string') {
        truncated = true
        continue
      }
      if (systemEntries.length >= MAX_CLASSPATH_SYSTEM_ENTRIES) {
        truncated = true
        break
      }
      const clipped = clipHead(item, MAX_CLASSPATH_ENTRY_CHARS)
      if (clipped.truncated) truncated = true
      systemEntries.push(clipped.text)
    }
    systemTotal = rawSystem.length
    if (systemEntries.length < rawSystem.length) truncated = true
  }

  return {
    entries,
    ...(systemEntries === undefined ? {} : { systemEntries }),
    warnings: warningNorm.warnings,
    truncated,
    total: rawEntries.length,
    ...(systemTotal === undefined ? {} : { systemTotal }),
  }
}

function normalizeCompileDiagnostics(
  value: unknown,
  max: number,
): { diagnostics: LanguageDiagnosticEntry[]; truncated: boolean } {
  if (!Array.isArray(value)) return { diagnostics: [], truncated: false }
  const diagnostics: LanguageDiagnosticEntry[] = []
  let truncated = value.length > max
  for (const item of value) {
    if (diagnostics.length >= max) break
    if (!isRecord(item)) {
      truncated = true
      continue
    }
    const uri = item['uri']
    const message = item['message']
    const severity = item['severity']
    const range = item['range']
    if (typeof uri !== 'string' || typeof message !== 'string') {
      truncated = true
      continue
    }
    if (severity !== 'error' && severity !== 'warning' && severity !== 'information' && severity !== 'hint') {
      truncated = true
      continue
    }
    if (!isRecord(range) || !isRecord(range['start']) || !isRecord(range['end'])) {
      truncated = true
      continue
    }
    const startLine = range['start']['line']
    const startChar = range['start']['character']
    const endLine = range['end']['line']
    const endChar = range['end']['character']
    if (
      typeof startLine !== 'number' ||
      typeof startChar !== 'number' ||
      typeof endLine !== 'number' ||
      typeof endChar !== 'number'
    ) {
      truncated = true
      continue
    }
    const messageClip = clipHead(message, MAX_COMPILE_DIAGNOSTIC_MESSAGE_CHARS)
    if (messageClip.truncated) truncated = true
    const entry: {
      uri: string
      severity: 'error' | 'warning' | 'information' | 'hint'
      message: string
      range: { start: { line: number; character: number }; end: { line: number; character: number } }
      code?: string | number
      source?: string
      providerId?: string
    } = {
      uri,
      severity,
      message: messageClip.text,
      range: {
        start: { line: startLine, character: startChar },
        end: { line: endLine, character: endChar },
      },
    }
    const code = item['code']
    if (typeof code === 'string' || (typeof code === 'number' && Number.isFinite(code))) entry.code = code
    if (typeof item['source'] === 'string') entry.source = item['source']
    if (typeof item['providerId'] === 'string') entry.providerId = item['providerId']
    diagnostics.push(entry)
  }
  if (diagnostics.length < value.length) truncated = true
  return { diagnostics, truncated }
}

function normalizeCompileCommand(
  value: unknown,
): { command: BuildCompileCommand; truncated: boolean } | undefined {
  if (!isRecord(value)) return undefined
  const label = value['label']
  const argv = value['argv']
  if (typeof label !== 'string' || !Array.isArray(argv)) return undefined
  let truncated = false
  const labelClip = clipHead(label, MAX_COMPILE_COMMAND_ARG_CHARS)
  if (labelClip.truncated) truncated = true
  const args: string[] = []
  for (const arg of argv) {
    if (typeof arg !== 'string') {
      truncated = true
      continue
    }
    if (args.length >= MAX_COMPILE_COMMAND_ARGS) {
      truncated = true
      break
    }
    const clip = clipHead(arg, MAX_COMPILE_COMMAND_ARG_CHARS)
    if (clip.truncated) truncated = true
    args.push(clip.text)
  }
  if (args.length < argv.length) truncated = true
  const exitCode = value['exitCode']
  const command: {
    label: string
    argv: readonly string[]
    exitCode?: number
  } = { label: labelClip.text, argv: args }
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) command.exitCode = exitCode
  return { command, truncated }
}

/** 把 provider 返回的 `CompileResult` 裁成有界视图（不抛）。 */
function sanitizeCompileResult(raw: unknown, fallbackMs: number): BuildCompileResultView {
  if (!isRecord(raw)) {
    return {
      ok: false,
      ms: fallbackMs,
      reason: 'the build provider returned an invalid compile result',
      truncated: false,
    }
  }
  const truncatedFields: string[] = []
  const mark = (field: string): void => {
    if (!truncatedFields.includes(field)) truncatedFields.push(field)
  }
  const msValue = raw['ms']
  const ms =
    typeof msValue === 'number' && Number.isFinite(msValue) && msValue >= 0 ? msValue : fallbackMs
  const view: {
    ok: boolean
    ms: number
    output?: string
    reason?: string
    initialLog?: string
    diagnostics?: readonly LanguageDiagnosticEntry[]
    command?: BuildCompileCommand
    truncated: boolean
    truncatedFields?: readonly string[]
  } = { ok: raw['ok'] === true, ms, truncated: false }

  const output = raw['output']
  if (typeof output === 'string') {
    const clipped = clipTail(output, MAX_COMPILE_OUTPUT_CHARS)
    if (clipped.truncated) mark('output')
    view.output = clipped.text
  }
  const initialLog = raw['initialLog']
  if (typeof initialLog === 'string') {
    const clipped = clipTail(initialLog, MAX_COMPILE_INITIAL_LOG_CHARS)
    if (clipped.truncated) mark('initialLog')
    view.initialLog = clipped.text
  }
  const reason = raw['reason']
  if (typeof reason === 'string') {
    const clipped = clipHead(reason, MAX_COMPILE_REASON_CHARS)
    if (clipped.truncated) mark('reason')
    view.reason = clipped.text
  }
  if (raw['diagnostics'] !== undefined) {
    const normalized = normalizeCompileDiagnostics(raw['diagnostics'], MAX_COMPILE_DIAGNOSTICS)
    if (normalized.truncated) mark('diagnostics')
    view.diagnostics = normalized.diagnostics
  }
  if (raw['command'] !== undefined) {
    const normalized = normalizeCompileCommand(raw['command'])
    if (normalized !== undefined) {
      if (normalized.truncated) mark('command')
      view.command = normalized.command
    } else {
      mark('command')
    }
  }
  if (truncatedFields.length > 0) {
    view.truncated = true
    view.truncatedFields = truncatedFields
  }
  return view
}

function compileFailureView(info: ErrorInfo, ms: number): BuildCompileResultView {
  const truncatedFields: string[] = []
  const reasonClip = clipHead(info.message, MAX_COMPILE_REASON_CHARS)
  if (reasonClip.truncated) truncatedFields.push('reason')
  const view: {
    ok: boolean
    ms: number
    reason: string
    initialLog?: string
    truncated: boolean
    truncatedFields?: readonly string[]
  } = { ok: false, ms, reason: reasonClip.text, truncated: false }
  if (info.logTail !== undefined) {
    const logClip = clipTail(info.logTail, MAX_COMPILE_INITIAL_LOG_CHARS)
    if (logClip.truncated) truncatedFields.push('initialLog')
    view.initialLog = logClip.text
  }
  if (truncatedFields.length > 0) {
    view.truncated = true
    view.truncatedFields = truncatedFields
  }
  return view
}

// ───────────────────────────── 服务实现 ─────────────────────────────

interface BuildJob {
  readonly key: string
  readonly buildId: string
  readonly scopeKey: string
  readonly providerId: ProviderId
  readonly unit: BuildAgentUnitRef
  readonly controller: AbortController
  readonly startedAt: number
  status: BuildCompileStatus
  result?: BuildCompileResultView
  cancelRequested: boolean
}

interface RequestBase {
  readonly root: string
  readonly platform: string
  readonly env: Readonly<Record<string, string>>
}

interface SelectorInput {
  readonly path?: unknown
  readonly unit?: unknown
}

type TargetResolution =
  | { readonly ok: true; readonly unit: BuildUnit }
  | { readonly ok: false; readonly failure: BuildAgentFailure }

/**
 * 创建 `devtoolsBuildAgent` 服务实现。
 *
 * @param options - 角色网关读取器、可选环境读取器、时钟与 job 上限。
 * @returns 契约里的 `BuildAgentApi` + `dispose`；所有方法不抛（失败返回可读形状）。
 */
export function createBuildAgentApi(options: BuildAgentApiOptions): BuildAgentService {
  const now = options.now ?? (() => Date.now())
  const maxJobs = clampJobLimit(options.maxJobs)
  const jobs = new Map<string, BuildJob>()
  const scopeBuckets = new Map<string, string[]>()

  const gatewayOf = (): BuildAgentGateway | undefined => {
    try {
      return options.gateway()
    } catch {
      return undefined
    }
  }

  const environmentOf = async (root: string, sessionId: string): Promise<Record<string, string>> => {
    if (options.env !== undefined) {
      try {
        const provided = await options.env(sessionId === '' ? { root } : { root, sessionId })
        if (isRecord(provided)) {
          const env: Record<string, string> = {}
          for (const [key, value] of Object.entries(provided)) {
            if (typeof value === 'string') env[key] = value
          }
          return env
        }
      } catch {
        // runs.workspaceEnvironment 不可用 / 抛错：退回宿主环境。
      }
    }
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === 'string') env[key] = value
    }
    return env
  }

  const requestBaseOf = async (root: string, sessionId: string): Promise<RequestBase> => ({
    root,
    platform: process.platform,
    env: await environmentOf(root, sessionId),
  })

  const detectBuild = async (
    gateway: BuildAgentGateway,
    base: RequestBase,
  ): Promise<{ readonly ok: true; readonly providerId: ProviderId } | NormalizedOmit> => {
    const rawDetected: unknown = await gateway.buildDetect({
      root: base.root,
      platform: base.platform,
      env: base.env,
    } satisfies BuildDetectRequest)
    const detected = isRecord(rawDetected) ? rawDetected : undefined
    const providerId = detected === undefined ? undefined : detected['providerId']
    if (detected !== undefined && detected['detected'] === true && typeof providerId === 'string' && providerId !== '') {
      return { ok: true, providerId: providerId as ProviderId }
    }
    const issues = detected !== undefined && Array.isArray(detected['issues']) ? detected['issues'] : []
    const details: string[] = []
    for (const issue of issues.slice(0, 3)) {
      if (!isRecord(issue)) continue
      const message = issue['message']
      if (typeof message === 'string' && message !== '') details.push(clipHead(message, 200).text)
    }
    const suffix = details.length === 0 ? '' : ` (${details.join('; ')})`
    return failure(
      'no-build-provider',
      `no build provider is available for this workspace${suffix}. Install or enable a build provider for this project type.`,
    )
  }

  /** 校验选择器语法（路径 / unit），在调用网关前快速失败。 */
  const checkSelector = (root: string, selector: SelectorInput): NormalizedOmit | undefined => {
    if (selector.path !== undefined) {
      const checked = validateWorkspaceRelativePath(root, selector.path)
      if (!checked.ok) return failure('invalid-path', checked.message)
      if (checked.path === '') {
        return failure('invalid-path', 'path must point to a file inside the workspace root, not the root itself')
      }
      return undefined
    }
    if (selector.unit !== undefined) {
      if (typeof selector.unit !== 'string' || selector.unit.trim() === '') {
        return failure('invalid-request', 'unit must be a non-empty string')
      }
    }
    return undefined
  }

  const resolveUnitFromModel = (units: readonly BuildUnit[], selector: string): TargetResolution => {
    const byId = units.find((unit) => unit.id === selector)
    if (byId !== undefined) return { ok: true, unit: byId }
    const normalized = normalizeDirSelector(selector)
    const matches = units.filter(
      (unit) => unit.name === selector || normalizeDirSelector(unit.dir) === normalized,
    )
    if (matches.length === 1) {
      const only = matches[0]
      if (only !== undefined) return { ok: true, unit: only }
    }
    if (matches.length > 1) {
      const ids = matches
        .slice(0, 10)
        .map((unit) => unit.id)
        .join(', ')
      return {
        ok: false,
        failure: {
          code: 'ambiguous-unit',
          message: `build unit "${selector}" matches multiple units (${ids}); pass a unit id from ide_build_modules`,
        },
      }
    }
    return {
      ok: false,
      failure: {
        code: 'unit-not-found',
        message: `no build unit matches "${selector}"${availableUnitsSuffix(units)}`,
      },
    }
  }

  const resolveTargetUnit = async (
    gateway: BuildAgentGateway,
    providerId: ProviderId,
    base: RequestBase,
    units: readonly BuildUnit[],
    selector: SelectorInput,
  ): Promise<TargetResolution> => {
    if (selector.path !== undefined) {
      const checked = validateWorkspaceRelativePath(base.root, selector.path)
      if (!checked.ok) return { ok: false, failure: { code: 'invalid-path', message: checked.message } }
      if (checked.path === '') {
        return {
          ok: false,
          failure: {
            code: 'invalid-path',
            message: 'path must point to a file inside the workspace root, not the root itself',
          },
        }
      }
      let rawUnit: BuildUnit | undefined
      if (typeof gateway.buildUnitForFile !== 'function') {
        return {
          ok: false,
          failure: { code: 'unsupported', message: 'the build role gateway does not support resolving a unit from a file' },
        }
      }
      try {
        rawUnit = await gateway.buildUnitForFile(providerId, {
          root: base.root,
          platform: base.platform,
          env: base.env,
          file: checked.path,
        } satisfies BuildFileRequest)
      } catch (error) {
        const info = errorInfoOf(error, 'provider-failed')
        return { ok: false, failure: { code: info.code, message: info.message } }
      }
      const matched = normalizeUnit(rawUnit)
      if (matched === undefined) {
        return {
          ok: false,
          failure: {
            code: 'unit-not-found',
            message: `no build unit matches file "${checked.path}"; pass unit explicitly or run ide_build_modules to list units`,
          },
        }
      }
      return { ok: true, unit: matched.unit }
    }
    if (selector.unit !== undefined) {
      if (typeof selector.unit !== 'string' || selector.unit.trim() === '') {
        return { ok: false, failure: { code: 'invalid-request', message: 'unit must be a non-empty string' } }
      }
      return resolveUnitFromModel(units, selector.unit.trim())
    }
    if (units.length === 0) {
      return {
        ok: false,
        failure: {
          code: 'no-build-units',
          message: 'the build provider reported no build units for this workspace',
        },
      }
    }
    if (units.length === 1) {
      const only = units[0]
      if (only !== undefined) return { ok: true, unit: only }
    }
    return {
      ok: false,
      failure: {
        code: 'unit-required',
        message: `this workspace has ${units.length} build units (${units
          .slice(0, 10)
          .map((unit) => unit.id)
          .join(', ')}${units.length > 10 ? ', …' : ''}); pass unit or path (use ide_build_modules to list units)`,
      },
    }
  }

  const loadModel = async (
    gateway: BuildAgentGateway,
    providerId: ProviderId,
    base: RequestBase,
  ): Promise<{ model: JsonRecord; error?: undefined } | { model?: undefined; error: NormalizedOmit }> => {
    try {
      const raw = await gateway.buildProjectModel(providerId, {
        root: base.root,
        platform: base.platform,
        env: base.env,
      })
      return { model: isRecord(raw) ? raw : {} }
    } catch (error) {
      const info = errorInfoOf(error, 'provider-failed')
      return { error: { ok: false, failure: { code: info.code, message: info.message } } }
    }
  }

  // ───────────────────────────── modules ─────────────────────────────

  const modules: BuildAgentApi['modules'] = async (input) => {
    try {
      if (!isRecord(input)) return failure('invalid-request', 'modules input must be an object')
      const baseCheck = baseInputOf(input)
      if (!baseCheck.ok) return baseCheck
      const { root, sessionId } = baseCheck
      const selector: SelectorInput = input['path'] === undefined ? {} : { path: input['path'] }
      const selectorProblem = checkSelector(root, selector)
      if (selectorProblem !== undefined) return selectorProblem
      const gateway = gatewayOf()
      if (gateway === undefined) {
        return failure('unsupported', 'the build role gateway is not available in this host')
      }
      const base = await requestBaseOf(root, sessionId)
      const detected = await detectBuild(gateway, base)
      if (!detected.ok) return detected
      const loaded = await loadModel(gateway, detected.providerId, base)
      if (loaded.error !== undefined) return loaded.error
      const model = loaded.model
      const unitNorm = normalizeUnits(model['units'], MAX_BUILD_UNITS)
      const warningNorm = normalizeWarnings(model['warnings'], MAX_BUILD_WARNINGS)
      const units = [...unitNorm.units]
      const warnings = [...warningNorm.warnings]
      let truncated = unitNorm.truncated || warningNorm.truncated
      let matchedUnitId: string | undefined

      if (selector.path !== undefined) {
        const checked = validateWorkspaceRelativePath(root, selector.path)
        // checkSelector 已保证路径合法且非根；这里再做一次以获得规范化的相对路径。
        if (!checked.ok) return failure('invalid-path', checked.message)
        if (typeof gateway.buildUnitForFile !== 'function') {
          if (warnings.length >= MAX_BUILD_WARNINGS) {
            truncated = true
          } else {
            warnings.push({
              code: 'unit-lookup-unsupported',
              message: 'the build provider does not support resolving a build unit from a file path',
            })
          }
        } else
        try {
          const matchedRaw = await gateway.buildUnitForFile(detected.providerId, {
            root: base.root,
            platform: base.platform,
            env: base.env,
            file: checked.path,
          } satisfies BuildFileRequest)
          const matched = normalizeUnit(matchedRaw)
          if (matched !== undefined) {
            matchedUnitId = matched.unit.id
            if (matched.truncated) truncated = true
            if (!units.some((unit) => unit.id === matched.unit.id)) {
              if (units.length >= MAX_BUILD_UNITS) {
                units.pop()
                truncated = true
              }
              units.push(matched.unit)
            }
          }
        } catch (error) {
          const info = errorInfoOf(error, 'provider-failed')
          if (info.code !== 'unsupported') {
            return failure(info.code, info.message)
          }
          // provider 未实现可选的 unitForFile：保留 modules 结果，用 warning 如实说明。
          if (warnings.length >= MAX_BUILD_WARNINGS) {
            truncated = true
          } else {
            warnings.push({
              code: 'unit-lookup-unsupported',
              message: 'the build provider does not support resolving a build unit from a file path',
            })
          }
        }
      }

      return {
        ok: true,
        providerId: detected.providerId,
        units,
        ...(matchedUnitId === undefined ? {} : { matchedUnitId }),
        warnings,
        truncated,
        total: unitNorm.total,
      }
    } catch (error) {
      const info = errorInfoOf(error, 'provider-failed')
      return failure(info.code, info.message)
    }
  }

  // ───────────────────────────── classpath ─────────────────────────────

  const classpath: BuildAgentApi['classpath'] = async (input) => {
    try {
      if (!isRecord(input)) return failure('invalid-request', 'classpath input must be an object')
      const baseCheck = baseInputOf(input)
      if (!baseCheck.ok) return baseCheck
      const { root, sessionId } = baseCheck
      const selector: SelectorInput = {
        ...(input['path'] === undefined ? {} : { path: input['path'] }),
        ...(input['path'] === undefined && input['unit'] !== undefined ? { unit: input['unit'] } : {}),
      }
      const selectorProblem = checkSelector(root, selector)
      if (selectorProblem !== undefined) return selectorProblem
      const gateway = gatewayOf()
      if (gateway === undefined) {
        return failure('unsupported', 'the build role gateway is not available in this host')
      }
      if (typeof gateway.buildClasspath !== 'function') {
        return failure('unsupported', 'the build role gateway does not support classpath queries')
      }
      const base = await requestBaseOf(root, sessionId)
      const detected = await detectBuild(gateway, base)
      if (!detected.ok) return detected
      let units: readonly BuildUnit[] = []
      if (selector.path === undefined) {
        const loaded = await loadModel(gateway, detected.providerId, base)
        if (loaded.error !== undefined) return loaded.error
        units = normalizeUnits(loaded.model['units'], MAX_BUILD_UNITS).units
      }
      const resolved = await resolveTargetUnit(gateway, detected.providerId, base, units, selector)
      if (!resolved.ok) return { ok: false, failure: resolved.failure }
      let raw: Classpath
      try {
        raw = await gateway.buildClasspath(detected.providerId, {
          root: base.root,
          platform: base.platform,
          env: base.env,
          unit: resolved.unit,
        } satisfies BuildUnitRequest)
      } catch (error) {
        const info = errorInfoOf(error, 'provider-failed')
        return failure(info.code, info.message)
      }
      const normalized = normalizeClasspath(raw)
      return {
        ok: true,
        providerId: detected.providerId,
        unit: unitRefOf(resolved.unit),
        entries: normalized.entries,
        ...(normalized.systemEntries === undefined ? {} : { systemEntries: normalized.systemEntries }),
        warnings: normalized.warnings,
        truncated: normalized.truncated,
        total: normalized.total,
        ...(normalized.systemTotal === undefined ? {} : { systemTotal: normalized.systemTotal }),
      }
    } catch (error) {
      const info = errorInfoOf(error, 'provider-failed')
      return failure(info.code, info.message)
    }
  }

  // ───────────────────────────── compile / status / cancel ─────────────────────────────

  const addJob = (job: BuildJob): boolean => {
    let bucket = scopeBuckets.get(job.scopeKey)
    if (bucket === undefined) {
      bucket = []
      scopeBuckets.set(job.scopeKey, bucket)
    }
    while (bucket.length >= maxJobs) {
      const index = bucket.findIndex((key) => {
        const existing = jobs.get(key)
        return existing !== undefined && existing.status !== 'running'
      })
      if (index === -1) return false
      const removed = bucket.splice(index, 1)[0]
      if (removed !== undefined) jobs.delete(removed)
    }
    bucket.push(job.key)
    jobs.set(job.key, job)
    return true
  }

  const compile: BuildAgentApi['compile'] = async (input) => {
    try {
      if (!isRecord(input)) return failure('invalid-request', 'compile input must be an object')
      const baseCheck = baseInputOf(input)
      if (!baseCheck.ok) return baseCheck
      const { root, sessionId } = baseCheck
      const selector: SelectorInput = {
        ...(input['path'] === undefined ? {} : { path: input['path'] }),
        ...(input['path'] === undefined && input['unit'] !== undefined ? { unit: input['unit'] } : {}),
      }
      const selectorProblem = checkSelector(root, selector)
      if (selectorProblem !== undefined) return selectorProblem
      const gateway = gatewayOf()
      if (gateway === undefined) {
        return failure('unsupported', 'the build role gateway is not available in this host')
      }
      if (typeof gateway.buildCompile !== 'function') {
        return failure('unsupported', 'the build role gateway does not support compile')
      }
      const base = await requestBaseOf(root, sessionId)
      const detected = await detectBuild(gateway, base)
      if (!detected.ok) return detected
      let units: readonly BuildUnit[] = []
      if (selector.path === undefined) {
        const loaded = await loadModel(gateway, detected.providerId, base)
        if (loaded.error !== undefined) return loaded.error
        units = normalizeUnits(loaded.model['units'], MAX_BUILD_UNITS).units
      }
      const resolved = await resolveTargetUnit(gateway, detected.providerId, base, units, selector)
      if (!resolved.ok) return { ok: false, failure: resolved.failure }

      const scopeKey = scopeKeyOf(sessionId, root)
      const buildId = `build-${randomUUID()}`
      const job: BuildJob = {
        key: `${scopeKey}\u0000${buildId}`,
        buildId,
        scopeKey,
        providerId: detected.providerId,
        unit: unitRefOf(resolved.unit),
        controller: new AbortController(),
        startedAt: now(),
        status: 'running',
        cancelRequested: false,
      }
      if (!addJob(job)) {
        return failure(
          'busy',
          `too many running builds in this session workspace (limit ${maxJobs}); wait for one to finish or cancel one with ide_build_cancel`,
        )
      }

      const settleResult = (rawResult: unknown): void => {
        if (job.status !== 'running') return
        const elapsed = Math.max(0, now() - job.startedAt)
        const view = sanitizeCompileResult(rawResult, elapsed)
        job.result = view
        job.status = view.ok ? 'done' : 'failed'
      }
      const settleError = (error: unknown): void => {
        if (job.status !== 'running') return
        const elapsed = Math.max(0, now() - job.startedAt)
        const info = errorInfoOf(error, 'provider-failed')
        job.result = compileFailureView(info, elapsed)
        job.status = info.code === 'cancelled' || isAbortError(error) ? 'cancelled' : 'failed'
      }
      let running: Promise<CompileResult>
      try {
        running = Promise.resolve(
          gateway.buildCompile(
            detected.providerId,
            {
              root: base.root,
              platform: base.platform,
              env: base.env,
              unit: resolved.unit,
            } satisfies BuildUnitRequest,
            { signal: job.controller.signal },
          ),
        )
      } catch (error) {
        running = Promise.reject(error)
      }
      // 后台执行：不 await，立即把 buildId 返回给工具 / 命令；结果留在 job 表供 status 查询。
      void running.then(settleResult, settleError)

      return {
        ok: true,
        buildId,
        providerId: detected.providerId,
        unit: job.unit,
        status: 'running',
      }
    } catch (error) {
      const info = errorInfoOf(error, 'provider-failed')
      return failure(info.code, info.message)
    }
  }

  const jobOf = (input: unknown): { readonly ok: true; readonly job: BuildJob } | NormalizedOmit => {
    const checked = handleInputOf(input)
    if (!checked.ok) return checked
    const { sessionId, root, buildId } = checked.value
    const job = jobs.get(`${scopeKeyOf(sessionId, root)}\u0000${buildId}`)
    if (job === undefined) {
      return failure(
        'not-found',
        `no build with buildId "${buildId}" exists for this session and workspace root; it may be unknown, belong to another session or root, or have been evicted after completion`,
      )
    }
    return { ok: true, job }
  }

  const compileStatus: BuildAgentApi['compileStatus'] = (input) => {
    try {
      const found = jobOf(input)
      if (!found.ok) return { ok: false, failure: found.failure }
      const { job } = found
      return {
        ok: true,
        buildId: job.buildId,
        providerId: job.providerId,
        unit: job.unit,
        status: job.status,
        ...(job.result === undefined ? {} : { result: job.result }),
      }
    } catch (error) {
      const info = errorInfoOf(error, 'provider-failed')
      return { ok: false, failure: { code: info.code, message: info.message } }
    }
  }

  const compileCancel: BuildAgentApi['compileCancel'] = (input) => {
    try {
      const found = jobOf(input)
      if (!found.ok) return { ok: false, failure: found.failure }
      const { job } = found
      if (job.status !== 'running') return { ok: true, cancelled: false }
      job.cancelRequested = true
      try {
        job.controller.abort()
      } catch {
        // abort 事件里的监听器抛错不应让 cancel 工具本身失败；最终状态以 job 为准。
      }
      // 注意：这里只表示已向运行中的 job 发出 abort 信号；如果适配器忽略 signal，
      // job 最终仍会以 done / failed 收尾，compileStatus 会如实返回实际状态。
      return { ok: true, cancelled: true }
    } catch (error) {
      const info = errorInfoOf(error, 'provider-failed')
      return { ok: false, failure: { code: info.code, message: info.message } }
    }
  }

  const dispose = (): void => {
    for (const job of jobs.values()) {
      if (job.status !== 'running') continue
      job.cancelRequested = true
      try {
        job.controller.abort()
      } catch {
        // 卸载清理不抛。
      }
    }
    jobs.clear()
    scopeBuckets.clear()
  }

  return {
    modules,
    classpath,
    compile,
    compileStatus,
    compileCancel,
    dispose,
  }
}

function availableUnitsSuffix(units: readonly BuildUnit[]): string {
  if (units.length === 0) return '; no build units were reported for this workspace'
  const ids = units
    .slice(0, 10)
    .map((unit) => unit.id)
    .join(', ')
  return `; available units: ${ids}${units.length > 10 ? ', …' : ''}`
}
