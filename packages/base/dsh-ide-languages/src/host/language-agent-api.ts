/**
 * Language Platform v2 —— Host 侧的 Agent 语言服务面（Batch 1 B1/B2）。
 *
 * `devtoolsLanguageAgent` 把「语言智能 + 语言服务运维」收敛成一个窄的 Host 公共服务：
 * - 只读语言能力（诊断 / 定义 / 引用 / 符号 / 代码动作）经现有 `LanguageFeatureEndpoint`
 *   走同一套 v2 Feature Gateway（根白名单、provider 解析、错误归因全部复用，不走 HTTP
 *   loopback，也不修改冻结的 provider 契约）；
 * - 语言服务状态 / 日志 / 动作直接复用 `ServerStatusEndpoint`；
 * - 诊断汇总额外提供按文件 / 目录 / 整个工作区的**有界**扫描，只用现有 `WorkspaceReadPort`
 *   列目录、按语言注册表解析文件，再逐文件走 Feature 诊断请求。跳过常见大目录与符号链接；
 *   provider 不支持或失败时不伪造结果，返回可读 failure 或在 `skipped` 中逐条说明。
 *
 * 所有公开方法都不抛：输入非法、根越界、无 provider、路径不存在/越界都返回可读的
 * failure / message；工具与 `/ide` 命令共用这一份实现。
 */
import type {
  FeatureId,
  LanguageId,
  WorkspaceEntry,
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { workspaceRelativeOf } from '@zhangzhian/dsh-ide-shared/path-link'
import type { LanguagePlatform } from './kernel.js'
import type {
  EndpointFeatureResult,
  LanguageFeatureEndpoint,
  LanguageFeatureRequestInput,
} from './remote.js'
import type { ServerStatusEndpoint, ServerStatusView } from './server-status-endpoint.js'

/** 默认返回的诊断条数上限（工具 / 命令都可传更小的 limit）。 */
export const DEFAULT_DIAGNOSTICS_LIMIT = 100

/** `limit` 的硬上限。 */
export const MAX_DIAGNOSTICS_LIMIT = 500

/** 工作区 / 目录扫描默认最多检查的候选源文件数。 */
export const DEFAULT_DIAGNOSTICS_MAX_FILES = 100

/** `maxFiles` 的硬上限。 */
export const MAX_DIAGNOSTICS_MAX_FILES = 1000

/** `skipped` 明细的最大条数（超出后 `truncated` 为 true）。 */
export const MAX_DIAGNOSTICS_SKIPPED = 100

/**
 * 扫描时跳过的常见大目录（按目录名精确匹配）。
 *
 * 任何以 `.` 开头的目录（VCS / 工具缓存 / IDE 元数据等点目录）在遍历时都统一跳过，
 * 这里只列语言中立的大目录名；核心包不写具体语言 / 构建工具的点目录名。
 */
export const DIAGNOSTICS_SKIPPED_DIRECTORIES: readonly string[] = Object.freeze([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'venv',
  '__pycache__',
])

/** 扫描最多进入的目录数（防御异常大的目录树；超出时 `truncated` 为 true）。 */
export const MAX_DIAGNOSTICS_DIRECTORIES = 2000

/** 诊断严重级别。 */
export type LanguageDiagnosticSeverity = 'error' | 'warning' | 'information' | 'hint'

/** 0-based 行列（与 LSP / 语言平台一致）。 */
export interface LanguageDiagnosticPosition {
  readonly line: number
  readonly character: number
}

/** 0-based 半开区间。 */
export interface LanguageDiagnosticRange {
  readonly start: LanguageDiagnosticPosition
  readonly end: LanguageDiagnosticPosition
}

/** 诊断汇总里单条诊断的规范形状（只含契约字段，不携带 related/tags）。 */
export interface LanguageDiagnosticEntry {
  readonly uri: string
  readonly severity: LanguageDiagnosticSeverity
  readonly message: string
  readonly range: LanguageDiagnosticRange
  readonly code?: string | number
  readonly source?: string
  readonly providerId?: string
}

/** 按严重级别汇总的计数；`total` = `diagnostics.length`。 */
export interface LanguageDiagnosticsCounts {
  readonly error: number
  readonly warning: number
  readonly information: number
  readonly hint: number
  readonly total: number
}

/** 诊断扫描范围。 */
export type LanguageDiagnosticsScope = 'file' | 'directory' | 'workspace'

/** `diagnostics()` 的输入。`path` 必须是工作区相对路径；省略 = 整个工作区。 */
export interface LanguageDiagnosticsInput {
  readonly root: string
  readonly sessionId?: string
  readonly path?: string
  readonly languageId?: string
  readonly limit?: number
  readonly maxFiles?: number
}

/** 诊断汇总结果（工具输出与 `/ide problems` 共用）。 */
export type LanguageDiagnosticsResult =
  | {
      readonly ok: true
      readonly root: string
      readonly scope: LanguageDiagnosticsScope
      readonly filesScanned: number
      readonly filesWithDiagnostics: number
      readonly counts: LanguageDiagnosticsCounts
      readonly diagnostics: readonly LanguageDiagnosticEntry[]
      readonly truncated: boolean
      readonly skipped: readonly string[]
    }
  | { readonly ok: false; readonly failure: { readonly code: string; readonly message: string } }

/** 语言服务列表结果。 */
export type LanguageAgentServerList =
  | { readonly ok: true; readonly servers: readonly ServerStatusView[] }
  | { readonly ok: false; readonly message: string }

/** 语言服务日志结果（`lines` 为旧 → 新）。 */
export type LanguageAgentServerLogs =
  | { readonly ok: true; readonly providerId: string; readonly root?: string; readonly lines: readonly string[] }
  | { readonly ok: false; readonly message: string }

/** 语言服务动作结果。 */
export type LanguageAgentServerActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string }

/** 语言服务动作类型。 */
export type LanguageAgentServerActionName =
  | 'start'
  | 'restart'
  | 'stop'
  | 'disable-project'
  | 'enable-project'

/** `serverAction()` 的输入。`root` 省略时由调用方传入的会话根决定（这里透传）。 */
export interface LanguageAgentServerActionInput {
  readonly action: LanguageAgentServerActionName
  readonly providerId: string
  readonly root?: string
  readonly sessionId?: string
  readonly languageId?: string
}

/**
 * `devtoolsLanguageAgent` 公共服务的公开契约。
 *
 * 工具、`/ide` 命令与其它插件都通过它访问同一份语言能力；不暴露 HTTP 细节。
 */
export interface LanguageAgentApi {
  /** 工作区相对路径（或文件名）→ languageId；未注册返回 undefined。 */
  languageOf(file: string): string | undefined
  /** 通用 v2 feature 请求；内部复用现有 LanguageFeatureEndpoint.requestFeature。 */
  requestFeature(input: LanguageFeatureRequestInput): Promise<EndpointFeatureResult>
  /**
   * 诊断汇总（工具与 /ide problems 共用一份实现）。
   *
   * `path` 为工作区相对文件或目录，省略 = 整个工作区（有界扫描）。
   */
  diagnostics(input: LanguageDiagnosticsInput): Promise<LanguageDiagnosticsResult>
  /** 复用现有 ServerStatusEndpoint.listServers（输入 root/sessionId）。 */
  listServers(input?: { root?: string; sessionId?: string }): LanguageAgentServerList
  /** 复用 ServerStatusEndpoint.serverLogs。 */
  serverLogs(input: { providerId: string; root?: string; sessionId?: string }): LanguageAgentServerLogs
  /** 复用 ServerStatusEndpoint.serverAction；root 可选，省略表示当前会话根由调用方传入。 */
  serverAction(input: LanguageAgentServerActionInput): Promise<LanguageAgentServerActionResult>
}

/** `createLanguageAgentApi` 的依赖（真实宿主传端点与 Node workspace 端口；测试可传替身）。 */
export interface LanguageAgentApiOptions {
  readonly platform: () => LanguagePlatform | undefined
  readonly endpoint: Pick<LanguageFeatureEndpoint, 'requestFeature' | 'validateRoot'>
  readonly serverStatus: Pick<ServerStatusEndpoint, 'listServers' | 'serverLogs' | 'serverAction'>
  readonly workspace?: WorkspaceReadPort | undefined
}

/** 路径校验结果。`path` 是规范化后的工作区相对路径（根自身为 `''`）。 */
export type WorkspacePathCheck =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 校验并规范化 Agent 传入的工作区路径。
 *
 * 规则（与宿主其它入口一致，但更严格）：
 * - 拒绝绝对路径（POSIX `/…`、Windows `C:…`、UNC）与 NUL；
 * - 拒绝任何 `..` 段（不依赖词法规范化把越界路径"拉回来"）；
 * - 相对路径交给 shared 的 `workspaceRelativeOf` 做最终归一与包含判定；
 * - `.` / 根本身返回 `{ ok:true, path:'' }`，由调用方决定是否允许（诊断扫描允许）。
 *
 * @param root - 工作区根（绝对路径；可以是尚未 realpath 的路径）。
 * @param raw - 模型 / 命令给的原始路径。
 * @returns 规范化后的工作区相对路径或可读错误。
 */
export function validateWorkspaceRelativePath(root: string, raw: unknown): WorkspacePathCheck {
  if (typeof raw !== 'string') return { ok: false, message: 'path must be a string' }
  const text = raw.trim()
  if (text === '') return { ok: false, message: 'path must be a non-empty workspace-relative path' }
  if (text.includes('\u0000')) return { ok: false, message: 'path must not contain NUL bytes' }
  const slashed = text.replaceAll('\\', '/')
  if (slashed.startsWith('/') || /^[A-Za-z]:/u.test(slashed)) {
    return {
      ok: false,
      message: `path "${text}" must be relative to the workspace root; absolute paths are not accepted`,
    }
  }
  if (slashed.split('/').includes('..')) {
    return { ok: false, message: `path "${text}" must stay inside the workspace root (no ".." segments)` }
  }
  const relative = workspaceRelativeOf(root, text)
  if (relative === undefined) {
    return { ok: false, message: `path "${text}" is outside the workspace root` }
  }
  return { ok: true, path: relative }
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  if (!isFiniteNumber(value)) return fallback
  return Math.max(1, Math.min(max, Math.floor(value)))
}

function normalizePosition(value: unknown): LanguageDiagnosticPosition | undefined {
  if (!isRecord(value)) return undefined
  const line = value['line']
  const character = value['character']
  if (!isFiniteNumber(line) || !isFiniteNumber(character)) return undefined
  return { line, character }
}

function normalizeRange(value: unknown): LanguageDiagnosticRange | undefined {
  if (!isRecord(value)) return undefined
  const start = normalizePosition(value['start'])
  const end = normalizePosition(value['end'])
  if (start === undefined || end === undefined) return undefined
  return { start, end }
}

function normalizeDiagnostics(value: unknown): LanguageDiagnosticEntry[] {
  if (!Array.isArray(value)) return []
  const out: LanguageDiagnosticEntry[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const uri = item['uri']
    const message = item['message']
    const severity = item['severity']
    const range = normalizeRange(item['range'])
    if (typeof uri !== 'string' || typeof message !== 'string' || range === undefined) continue
    if (severity !== 'error' && severity !== 'warning' && severity !== 'information' && severity !== 'hint') {
      continue
    }
    const code = item['code']
    const source = item['source']
    const providerId = item['providerId']
    const entry: {
      uri: string
      severity: LanguageDiagnosticSeverity
      message: string
      range: LanguageDiagnosticRange
      code?: string | number
      source?: string
      providerId?: string
    } = { uri, severity, message, range }
    if (typeof code === 'string' || isFiniteNumber(code)) entry.code = code
    if (typeof source === 'string') entry.source = source
    if (typeof providerId === 'string') entry.providerId = providerId
    out.push(entry)
  }
  return out
}

function emptyCounts(): LanguageDiagnosticsCounts {
  return { error: 0, warning: 0, information: 0, hint: 0, total: 0 }
}

function countDiagnostics(diagnostics: readonly LanguageDiagnosticEntry[]): LanguageDiagnosticsCounts {
  const counts = { error: 0, warning: 0, information: 0, hint: 0, total: diagnostics.length }
  for (const diagnostic of diagnostics) counts[diagnostic.severity] += 1
  return counts
}

/** 候选文件（扫描阶段已确定语言）。 */
interface ScanCandidate {
  readonly uri: string
  readonly languageId: string
}

/** 用 workspace 端口确认一个相对路径是普通文件、目录、符号链接还是不存在。 */
async function entryKindOf(
  workspace: WorkspaceReadPort,
  root: string,
  relative: string,
): Promise<'file' | 'directory' | 'symlink' | 'other' | 'missing'> {
  const slash = relative.lastIndexOf('/')
  const parent = slash === -1 ? '' : relative.slice(0, slash)
  const name = slash === -1 ? relative : relative.slice(slash + 1)
  let entries: readonly WorkspaceEntry[]
  try {
    entries = await workspace.list(parent, root)
  } catch {
    return 'missing'
  }
  const entry = entries.find((candidate) => candidate.uri === relative || candidate.name === name)
  if (entry === undefined) return 'missing'
  if (entry.kind === 'file') return 'file'
  if (entry.kind === 'directory') return 'directory'
  if (entry.kind === 'symlink') return 'symlink'
  return 'other'
}

/** 平台是否给该语言声明了可用的 diagnostics provider（用于扫描前过滤，避免逐个文件报不支持）。 */
function hasDiagnosticsProvider(
  platform: LanguagePlatform,
  languageId: string,
  root: string,
): boolean {
  try {
    if (typeof platform.resolveFeatureProviders !== 'function') return true
    return platform.resolveFeatureProviders('diagnostics' as FeatureId, 1, languageId as LanguageId, root).length > 0
  } catch {
    return true
  }
}

/**
 * 创建 `devtoolsLanguageAgent` 服务实现。
 *
 * @param options - 平台读取器、Feature 端点、ServerStatus 端点与 workspace 端口。
 * @returns 契约里的 `LanguageAgentApi`；所有方法不抛（失败返回可读形状）。
 */
export function createLanguageAgentApi(options: LanguageAgentApiOptions): LanguageAgentApi {
  const { endpoint, serverStatus } = options

  const platformOf = (): LanguagePlatform | undefined => {
    try {
      return options.platform()
    } catch {
      return undefined
    }
  }

  const languageOf = (file: string): string | undefined => {
    if (typeof file !== 'string' || file.trim() === '') return undefined
    const platform = platformOf()
    if (platform === undefined) return undefined
    try {
      const languageId = platform.languageOf(file)
      return typeof languageId === 'string' && languageId !== '' ? languageId : undefined
    } catch {
      return undefined
    }
  }

  const diagnostics = async (input: LanguageDiagnosticsInput): Promise<LanguageDiagnosticsResult> => {
    const failure = (code: string, message: string): LanguageDiagnosticsResult => ({
      ok: false,
      failure: { code, message },
    })
    try {
      if (!isRecord(input)) return failure('invalid-request', 'diagnostics input must be an object')
      const rawRoot = input.root
      if (typeof rawRoot !== 'string' || rawRoot.trim() === '') {
        return failure('invalid-root', 'root must be a non-empty absolute path')
      }
      const sessionId =
        typeof input.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : undefined
      const rootCheck = await endpoint.validateRoot(rawRoot, sessionId)
      if (!rootCheck.ok) return failure(rootCheck.code, rootCheck.message)
      const root = rootCheck.root
      const workspace = options.workspace
      if (workspace === undefined) {
        return failure('unsupported', 'workspace read port is not available in this host')
      }
      const platform = platformOf()
      if (platform === undefined) {
        return failure('unsupported', 'language platform is not available in this host')
      }
      const limit = clampLimit(input.limit, DEFAULT_DIAGNOSTICS_LIMIT, MAX_DIAGNOSTICS_LIMIT)
      const maxFiles = clampLimit(input.maxFiles, DEFAULT_DIAGNOSTICS_MAX_FILES, MAX_DIAGNOSTICS_MAX_FILES)
      const languageFilter =
        typeof input.languageId === 'string' && input.languageId.trim() !== ''
          ? input.languageId.trim()
          : undefined

      let start: string | undefined
      if (input.path !== undefined) {
        const checked = validateWorkspaceRelativePath(root, input.path)
        if (!checked.ok) return failure('invalid-path', checked.message)
        if (checked.path !== '') start = checked.path
      }

      let scope: LanguageDiagnosticsScope
      if (start === undefined) {
        scope = 'workspace'
      } else {
        const kind = await entryKindOf(workspace, root, start)
        if (kind === 'missing') {
          return failure('not-found', `path "${start}" does not exist in the workspace root or is not accessible`)
        }
        if (kind === 'symlink') {
          return failure(
            'invalid-path',
            `path "${start}" is a symbolic link; pass the real workspace-relative path`,
          )
        }
        if (kind === 'file') scope = 'file'
        else if (kind === 'directory') scope = 'directory'
        else return failure('invalid-path', `path "${start}" is neither a file nor a directory`)
      }
      if (languageFilter !== undefined && !hasDiagnosticsProvider(platform, languageFilter, root)) {
        return failure('unsupported', `no diagnostics provider is available for language "${languageFilter}"`)
      }

      const requestDiagnostics = async (
        languageId: string,
        uri: string,
      ): Promise<
        { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code: string; readonly message: string }
      > => {
        const result = await endpoint.requestFeature({
          root,
          ...(sessionId === undefined ? {} : { sessionId }),
          feature: 'diagnostics',
          languageId,
          request: { uri },
        })
        if (result.ok) return { ok: true, value: result.value }
        return { ok: false, code: result.failure.code, message: result.failure.message }
      }

      if (scope === 'file') {
        const uri = start as string
        const languageId = languageFilter ?? languageOf(uri)
        if (languageId === undefined) {
          return failure(
            'unsupported-language',
            `no language is registered for file "${uri}"; pass languageId or register a language provider`,
          )
        }
        const response = await requestDiagnostics(languageId, uri)
        if (!response.ok) return failure(response.code, response.message)
        const all = normalizeDiagnostics(response.value)
        const diagnostics = all.slice(0, limit)
        return {
          ok: true,
          root,
          scope: 'file',
          filesScanned: 1,
          filesWithDiagnostics: new Set(diagnostics.map((item) => item.uri)).size,
          counts: countDiagnostics(diagnostics),
          diagnostics,
          truncated: all.length > diagnostics.length,
          skipped: [],
        }
      }

      // ── 目录 / 工作区有界扫描 ────────────────────────────────────────────────
      const skipped: string[] = []
      let skippedOverflow = false
      const addSkipped = (text: string): void => {
        if (skipped.length >= MAX_DIAGNOSTICS_SKIPPED) {
          skippedOverflow = true
          return
        }
        skipped.push(text)
      }
      const skippedDirectories = new Set<string>(DIAGNOSTICS_SKIPPED_DIRECTORIES)
      const unsupportedLanguages = new Set<string>()
      const candidates: ScanCandidate[] = []
      const queue: string[] = [start ?? '']
      let directoriesVisited = 0
      let scanTruncated = false
      let stop = false
      while (queue.length > 0 && !stop) {
        if (directoriesVisited >= MAX_DIAGNOSTICS_DIRECTORIES) {
          scanTruncated = true
          break
        }
        const directory = queue.shift() as string
        directoriesVisited += 1
        let entries: readonly WorkspaceEntry[]
        try {
          entries = await workspace.list(directory, root)
        } catch {
          addSkipped(`${directory === '' ? '.' : `${directory}/`} (unreadable directory)`)
          continue
        }
        for (const entry of entries) {
          if (stop) break
          if (entry.kind === 'directory') {
            if (entry.name.startsWith('.') || skippedDirectories.has(entry.name)) {
              addSkipped(`${entry.uri}/ (skipped directory)`)
              continue
            }
            queue.push(entry.uri)
            continue
          }
          if (entry.kind === 'symlink') {
            addSkipped(`${entry.uri} (symbolic link)`)
            continue
          }
          if (entry.kind !== 'file') continue
          const detected = languageOf(entry.uri)
          if (detected === undefined) continue
          if (languageFilter !== undefined && detected !== languageFilter) continue
          if (!hasDiagnosticsProvider(platform, detected, root)) {
            if (!unsupportedLanguages.has(detected)) {
              unsupportedLanguages.add(detected)
              addSkipped(`language "${detected}" has no diagnostics provider`)
            }
            continue
          }
          if (candidates.length >= maxFiles) {
            scanTruncated = true
            stop = true
            break
          }
          candidates.push({ uri: entry.uri, languageId: detected })
        }
      }

      const diagnostics: LanguageDiagnosticEntry[] = []
      let filesScanned = 0
      let succeeded = 0
      let firstFailure: { readonly code: string; readonly message: string } | undefined
      let truncated = scanTruncated || skippedOverflow
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index] as ScanCandidate
        if (diagnostics.length >= limit) {
          truncated = true
          break
        }
        filesScanned += 1
        const response = await requestDiagnostics(candidate.languageId, candidate.uri)
        if (!response.ok) {
          firstFailure ??= { code: response.code, message: response.message }
          addSkipped(`${candidate.uri} (${response.code}: ${response.message})`)
          continue
        }
        succeeded += 1
        const items = normalizeDiagnostics(response.value)
        let cut = false
        for (const item of items) {
          if (diagnostics.length >= limit) {
            cut = true
            break
          }
          diagnostics.push(item)
        }
        if (cut || (diagnostics.length >= limit && index < candidates.length - 1)) {
          // 本文件还有诊断没装下，或已到上限但还有候选文件未请求：结果必然可能不完整。
          truncated = true
        }
      }
      if (skippedOverflow) truncated = true

      if (succeeded === 0) {
        if (firstFailure !== undefined) return failure(firstFailure.code, firstFailure.message)
        if (candidates.length === 0 && unsupportedLanguages.size > 0) {
          return failure(
            'unsupported',
            `no diagnostics provider is available for language(s): ${[...unsupportedLanguages].join(', ')}`,
          )
        }
      }

      const returned = diagnostics.slice(0, limit)
      return {
        ok: true,
        root,
        scope,
        filesScanned,
        filesWithDiagnostics: new Set(returned.map((item) => item.uri)).size,
        counts: countDiagnostics(returned),
        diagnostics: returned,
        truncated,
        skipped,
      }
    } catch (error) {
      return failure('provider-failed', `diagnostics failed: ${messageOf(error)}`)
    }
  }

  const listServers: LanguageAgentApi['listServers'] = (input) => {
    try {
      const result = serverStatus.listServers(
        input === undefined
          ? undefined
          : {
              ...(input.root === undefined ? {} : { root: input.root }),
              ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
            },
      )
      return result.ok ? { ok: true, servers: result.servers } : { ok: false, message: result.message }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  const serverLogs: LanguageAgentApi['serverLogs'] = (input) => {
    try {
      if (!isRecord(input) || typeof input['providerId'] !== 'string') {
        return { ok: false, message: 'providerId must be a non-empty string' }
      }
      const result = serverStatus.serverLogs({
        providerId: input['providerId'],
        ...(input['root'] === undefined ? {} : { root: String(input['root']) }),
        ...(input['sessionId'] === undefined ? {} : { sessionId: String(input['sessionId']) }),
      })
      if (!result.ok) return { ok: false, message: result.message }
      return {
        ok: true,
        providerId: String(result.providerId),
        ...(result.root === undefined ? {} : { root: result.root }),
        lines: [...result.lines],
      }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  const serverAction: LanguageAgentApi['serverAction'] = async (input) => {
    try {
      if (!isRecord(input)) return { ok: false, message: 'request body must be a JSON object' }
      const result = await serverStatus.serverAction({
        action: input['action'],
        providerId: input['providerId'],
        ...(input['root'] === undefined ? {} : { root: input['root'] }),
        ...(input['sessionId'] === undefined ? {} : { sessionId: input['sessionId'] }),
        ...(input['languageId'] === undefined ? {} : { languageId: input['languageId'] }),
      })
      return result.ok ? { ok: true } : { ok: false, message: result.message }
    } catch (error) {
      return { ok: false, message: messageOf(error) }
    }
  }

  return {
    languageOf,
    requestFeature: (input) => endpoint.requestFeature(input),
    diagnostics,
    listServers,
    serverLogs,
    serverAction,
  }
}
