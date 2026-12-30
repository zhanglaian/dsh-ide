/**
 * Language Platform v2 —— Agent 语言工具（Batch 1 B1/B2）。
 *
 * 把 Host 侧的 `devtoolsLanguageAgent` 服务注册成 DSH Agent 工具：
 * `ide_diagnostics`、`ide_definition`、`ide_references`、`ide_document_symbols`、
 * `ide_code_actions`、`ide_language_services`、`ide_language_service_action`。
 *
 * 设计约束：
 * - 工具只做参数校验、会话作用域解析、请求转发与有界结果整形；语言能力全部复用宿主
 *   服务（进而复用 `LanguageFeatureEndpoint` / `ServerStatusEndpoint` / LSP 引擎），
 *   不另写一套语言逻辑，也不走 HTTP loopback；
 * - 路径一律是**工作区相对路径**：先经 `validateWorkspaceRelativePath` 拒绝绝对路径、
 *   `..` 越界与根外路径，再由服务端的根白名单二次校验；
 * - 只读工具（诊断 / 定义 / 引用 / 符号 / 代码动作 / 服务列表）`isConcurrencySafe` 返回
 *   true；`ide_language_service_action` 是变更类，不设置并行安全标记；
 * - 位置一律沿用平台约定：0-based 行 / 列；
 * - 输出有界：位置 50 条、文档符号 200 节点、代码动作 50 条、服务日志默认 40 行 / 上限 200 行；
 * - 工具英文描述 / 渲染，描述里给出下一步指引（例如先 `ide_diagnostics` 再定位）。
 */
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import { agentScope, textBlock } from '@zhangzhian/dsh-ide-shared/tool-scope'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import {
  DEFAULT_DIAGNOSTICS_LIMIT,
  MAX_DIAGNOSTICS_LIMIT,
  validateWorkspaceRelativePath,
  type LanguageAgentApi,
  type LanguageDiagnosticsResult,
} from './language-agent-api.js'
import type { EndpointFeatureResult } from './remote.js'

/** 单次定义 / 引用请求最多返回的位置数。 */
export const MAX_LOCATIONS = 50

/** 文档符号最多返回的节点数（含子节点）。 */
export const MAX_DOCUMENT_SYMBOLS = 200

/** 代码动作最多返回的摘要数。 */
export const MAX_CODE_ACTIONS = 50

/** 服务日志默认行数。 */
export const DEFAULT_SERVICE_LOG_LINES = 40

/** 服务日志最多行数（与 ServerStatusEndpoint 的日志环上限对齐）。 */
export const MAX_SERVICE_LOG_LINES = 200

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

interface ToolRegistrar {
  register(tool: ToolDefinition): unknown
}

function isToolRegistrar(value: unknown): value is ToolRegistrar {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { register?: unknown }).register === 'function'
  )
}

/** 解析工具注册面：优先 `ctx.get('tools')`，兼容只有 `ctx.tools` 的 mock / 旧宿主。 */
function resolveTools(ctx: Context): ToolRegistrar | undefined {
  const reader = ctx as unknown as { get?: (name: string) => unknown; tools?: unknown }
  if (typeof reader.get === 'function') {
    let viaGet: unknown
    try {
      viaGet = reader.get('tools')
    } catch {
      viaGet = undefined
    }
    if (isToolRegistrar(viaGet)) return viaGet
  }
  let direct: unknown
  try {
    direct = reader.tools
  } catch {
    direct = undefined
  }
  return isToolRegistrar(direct) ? direct : undefined
}

/** `agentScope` 只通过 `get` 读取可选的 `workingDirectory` 服务；没有 `get` 的 mock 传 undefined。 */
function serviceReaderOf(ctx: Context): { get(name: string): unknown } | undefined {
  const candidate = ctx as unknown as { get?: unknown }
  return typeof candidate.get === 'function'
    ? (ctx as unknown as { get(name: string): unknown })
    : undefined
}

interface AgentContext {
  readonly root: string
  readonly sessionId?: string
}

/** 当前会话的工作区根与 sessionId（与其它 IDE 工具同一套 `agentScope` 解析）。 */
async function agentContextOf(exec: ToolRunContext, ctx: Context): Promise<AgentContext> {
  const scope = await agentScope(exec, serviceReaderOf(ctx))
  const root = workspaceRootOf(scope)
  const sessionId =
    typeof scope.sessionId === 'string' && scope.sessionId !== '' ? scope.sessionId : undefined
  return sessionId === undefined ? { root } : { root, sessionId }
}

interface ToolFailure {
  readonly code: string
  readonly message: string
  readonly providerId?: string
}

type PathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly failure: ToolFailure }

/** 工具路径必须是根内的文件：拒绝绝对路径、`..`、根自身与空串。 */
function requireFilePath(root: string, raw: unknown): PathResult {
  const checked = validateWorkspaceRelativePath(root, raw)
  if (!checked.ok) return { ok: false, failure: { code: 'invalid-path', message: checked.message } }
  if (checked.path === '') {
    return {
      ok: false,
      failure: { code: 'invalid-path', message: `path "${String(raw)}" must point to a file inside the workspace root` },
    }
  }
  return { ok: true, path: checked.path }
}

function positionProblem(line: unknown, character: unknown): string | undefined {
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 0) {
    return 'line must be a non-negative integer (0-based line number)'
  }
  if (typeof character !== 'number' || !Number.isInteger(character) || character < 0) {
    return 'character must be a non-negative integer (0-based character column)'
  }
  return undefined
}

type LanguageResolution =
  | { readonly ok: true; readonly languageId: string }
  | { readonly ok: false; readonly failure: ToolFailure }

function resolveLanguage(
  api: LanguageAgentApi,
  path: string,
  explicit: string | undefined,
): LanguageResolution {
  const requested = typeof explicit === 'string' ? explicit.trim() : ''
  if (requested !== '') return { ok: true, languageId: requested }
  let detected: string | undefined
  try {
    detected = api.languageOf(path)
  } catch {
    detected = undefined
  }
  if (typeof detected === 'string' && detected !== '') return { ok: true, languageId: detected }
  return {
    ok: false,
    failure: {
      code: 'unsupported-language',
      message: `no language is registered for "${path}"; pass languageId explicitly or register a language provider`,
    },
  }
}

function endpointFailure(result: Extract<EndpointFeatureResult, { readonly ok: false }>): ToolFailure {
  const failure: { code: string; message: string; providerId?: string } = {
    code: result.failure.code,
    message: result.failure.message,
  }
  if (typeof result.failure.providerId === 'string') failure.providerId = result.failure.providerId
  return failure
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

type PositionValue = { line: number; character: number }
type RangeValue = { start: PositionValue; end: PositionValue }
type LocationValue = { uri: string; range: RangeValue }

function readPosition(value: unknown): PositionValue | undefined {
  if (!isRecord(value)) return undefined
  const line = value['line']
  const character = value['character']
  if (!isFiniteNumber(line) || !isFiniteNumber(character)) return undefined
  return { line, character }
}

function readRange(value: unknown): RangeValue | undefined {
  if (!isRecord(value)) return undefined
  const start = readPosition(value['start'])
  const end = readPosition(value['end'])
  if (start === undefined || end === undefined) return undefined
  return { start, end }
}

function normalizeLocations(value: unknown): LocationValue[] {
  if (!Array.isArray(value)) return []
  const out: LocationValue[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item['uri'] !== 'string') continue
    const range = readRange(item['range'])
    if (range === undefined) continue
    out.push({ uri: item['uri'], range })
  }
  return out
}

type SymbolValue = {
  name: string
  kind: string
  range: RangeValue
  selectionRange: RangeValue
  detail?: string
  children?: SymbolValue[]
}

function sanitizeSymbol(value: unknown): SymbolValue | undefined {
  if (!isRecord(value) || typeof value['name'] !== 'string' || typeof value['kind'] !== 'string') {
    return undefined
  }
  const range = readRange(value['range'])
  const selectionRange = readRange(value['selectionRange'])
  if (range === undefined || selectionRange === undefined) return undefined
  const node: SymbolValue = { name: value['name'], kind: value['kind'], range, selectionRange }
  if (typeof value['detail'] === 'string') node.detail = value['detail']
  if (Array.isArray(value['children'])) {
    const children: SymbolValue[] = []
    for (const child of value['children']) {
      const sanitized = sanitizeSymbol(child)
      if (sanitized !== undefined) children.push(sanitized)
    }
    if (children.length > 0) node.children = children
  }
  return node
}

function sanitizeSymbolList(value: unknown): SymbolValue[] {
  if (!Array.isArray(value)) return []
  const out: SymbolValue[] = []
  for (const item of value) {
    const sanitized = sanitizeSymbol(item)
    if (sanitized !== undefined) out.push(sanitized)
  }
  return out
}

function countSymbolNodes(nodes: readonly SymbolValue[]): number {
  let total = 0
  for (const node of nodes) {
    total += 1
    if (node.children !== undefined) total += countSymbolNodes(node.children)
  }
  return total
}

function takeSymbolNodes(nodes: readonly SymbolValue[], budget: { left: number }): SymbolValue[] {
  const out: SymbolValue[] = []
  for (const node of nodes) {
    if (budget.left <= 0) break
    budget.left -= 1
    const copy: SymbolValue = {
      name: node.name,
      kind: node.kind,
      range: node.range,
      selectionRange: node.selectionRange,
    }
    if (node.detail !== undefined) copy.detail = node.detail
    if (node.children !== undefined && budget.left > 0) {
      const children = takeSymbolNodes(node.children, budget)
      if (children.length > 0) copy.children = children
    }
    out.push(copy)
  }
  return out
}

/** 把文档符号树裁到最多 `limit` 个节点，并报告截断前的总节点数。 */
export function boundDocumentSymbols(
  value: unknown,
  limit: number = MAX_DOCUMENT_SYMBOLS,
): { symbols: SymbolValue[]; total: number; truncated: boolean } {
  const all = sanitizeSymbolList(value)
  const total = countSymbolNodes(all)
  const symbols = takeSymbolNodes(all, { left: Math.max(0, limit) })
  return { symbols, total, truncated: total > countSymbolNodes(symbols) }
}

type ActionSummary = {
  title: string
  kind?: string
  isPreferred: boolean
  hasEdit: boolean
  hasCommand: boolean
  providerId?: string
}

/** 只保留代码动作摘要；绝不回传完整 edit / data / command 内容。 */
export function summarizeCodeActions(value: unknown): ActionSummary[] {
  if (!Array.isArray(value)) return []
  const out: ActionSummary[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item['title'] !== 'string') continue
    const summary: ActionSummary = {
      title: item['title'],
      isPreferred: item['isPreferred'] === true,
      hasEdit: isRecord(item['edit']),
      hasCommand: isRecord(item['command']),
    }
    if (typeof item['kind'] === 'string') summary.kind = item['kind']
    if (typeof item['providerId'] === 'string') summary.providerId = item['providerId']
    out.push(summary)
  }
  return out
}

function normalizeLogLines(value: unknown): number {
  if (!isFiniteNumber(value)) return DEFAULT_SERVICE_LOG_LINES
  return Math.max(1, Math.min(MAX_SERVICE_LOG_LINES, Math.floor(value)))
}

// ───────────────────────────── 渲染（英文、有界） ─────────────────────────────

interface DiagnosticsRenderValue {
  readonly ok: boolean
  readonly root?: string
  readonly scope?: string
  readonly filesScanned?: number
  readonly filesWithDiagnostics?: number
  readonly counts?: unknown
  readonly diagnostics?: readonly unknown[]
  readonly truncated?: boolean
  readonly skipped?: readonly string[]
  readonly failure?: { readonly code?: string; readonly message?: string }
}

function renderDiagnostics(value: DiagnosticsRenderValue): string {
  if (!value.ok) {
    const failure = value.failure
    const code = typeof failure?.code === 'string' ? ` (${failure.code})` : ''
    return `Diagnostics failed: ${failure?.message ?? 'unknown error'}${code}`
  }
  const counts = isRecord(value.counts) ? value.counts : {}
  const count = (key: string): number => (isFiniteNumber(counts[key]) ? (counts[key] as number) : 0)
  const diagnostics = Array.isArray(value.diagnostics) ? value.diagnostics : []
  const skipped = Array.isArray(value.skipped) ? value.skipped : []
  const root = typeof value.root === 'string' && value.root !== '' ? ` in ${value.root}` : ''
  const scope = typeof value.scope === 'string' ? value.scope : 'workspace'
  const lines: string[] = [
    `Diagnostics (${scope}${root}): ${count('error')} error(s), ${count('warning')} warning(s), ` +
      `${count('information')} information, ${count('hint')} hint(s); ` +
      `${String(value.filesScanned ?? 0)} file(s) scanned, ${String(value.filesWithDiagnostics ?? 0)} with diagnostics; ` +
      `truncated: ${value.truncated === true ? 'yes' : 'no'}`,
  ]
  if (diagnostics.length === 0) {
    lines.push('No diagnostics found.')
  } else {
    lines.push('Positions are 0-based line:character.')
    for (const raw of diagnostics) {
      const item = isRecord(raw) ? raw : {}
      const range = isRecord(item['range']) ? item['range'] : {}
      const start = isRecord(range['start']) ? range['start'] : {}
      const line = isFiniteNumber(start['line']) ? start['line'] : 0
      const character = isFiniteNumber(start['character']) ? start['character'] : 0
      const severity = typeof item['severity'] === 'string' ? item['severity'] : 'error'
      const message = typeof item['message'] === 'string' ? item['message'].replace(/\s+/gu, ' ').trim() : ''
      const source = typeof item['source'] === 'string' && item['source'] !== '' ? item['source'] : undefined
      const code =
        typeof item['code'] === 'string' || typeof item['code'] === 'number'
          ? String(item['code'])
          : undefined
      const suffixParts = [source, code].filter((part): part is string => part !== undefined)
      const suffix = suffixParts.length > 0 ? ` [${suffixParts.join(':')}]` : ''
      const uri = typeof item['uri'] === 'string' ? item['uri'] : '?'
      lines.push(`${uri}:${String(line)}:${String(character)} ${severity}: ${message}${suffix}`)
    }
  }
  if (skipped.length > 0) {
    lines.push(`Skipped (${String(skipped.length)}):`)
    for (const entry of skipped) lines.push(`  - ${String(entry)}`)
  }
  return lines.join('\n')
}

interface LocationsRenderValue {
  readonly ok: boolean
  readonly path?: string
  readonly languageId?: string
  readonly providers?: readonly string[]
  readonly locations?: readonly unknown[]
  readonly total?: number
  readonly truncated?: boolean
  readonly failure?: { readonly code?: string; readonly message?: string; readonly providerId?: string }
}

function renderLocations(
  args: { readonly path: string; readonly line: number; readonly character: number },
  value: LocationsRenderValue,
  label: string,
): string {
  if (!value.ok) {
    const failure = value.failure
    const code = typeof failure?.code === 'string' ? ` (${failure.code})` : ''
    const provider =
      typeof failure?.providerId === 'string' && failure.providerId !== ''
        ? ` [provider ${failure.providerId}]`
        : ''
    return `${label} failed for ${args.path}:${String(args.line)}:${String(args.character)}: ` +
      `${failure?.message ?? 'unknown error'}${code}${provider}`
  }
  const locations = Array.isArray(value.locations) ? value.locations : []
  const providers =
    Array.isArray(value.providers) && value.providers.length > 0
      ? ` via ${value.providers.map((id) => String(id)).join(', ')}`
      : ''
  const language = typeof value.languageId === 'string' ? ` (${value.languageId})` : ''
  const total = typeof value.total === 'number' ? value.total : locations.length
  const truncation =
    value.truncated === true ? ` — showing first ${String(locations.length)} of ${String(total)}` : ''
  const lines: string[] = [
    `${label} for ${args.path}:${String(args.line)}:${String(args.character)}${language}${providers}: ` +
      `${String(locations.length)} location(s)${truncation}`,
  ]
  if (locations.length === 0) {
    lines.push(`No ${label.toLowerCase()} found at that position. Positions are 0-based line:character.`)
    return lines.join('\n')
  }
  for (const raw of locations) {
    const item = isRecord(raw) ? raw : {}
    const range = isRecord(item['range']) ? item['range'] : {}
    const start = isRecord(range['start']) ? range['start'] : {}
    const line = isFiniteNumber(start['line']) ? start['line'] : 0
    const character = isFiniteNumber(start['character']) ? start['character'] : 0
    const uri = typeof item['uri'] === 'string' ? item['uri'] : '?'
    lines.push(`${uri}:${String(line)}:${String(character)}`)
  }
  if (value.truncated === true) {
    lines.push(`Truncated: narrow the query or inspect the top ${String(MAX_LOCATIONS)} results above.`)
  }
  return lines.join('\n')
}

interface SymbolsRenderValue {
  readonly ok: boolean
  readonly path?: string
  readonly languageId?: string
  readonly providers?: readonly string[]
  readonly symbols?: readonly unknown[]
  readonly total?: number
  readonly truncated?: boolean
  readonly failure?: { readonly code?: string; readonly message?: string; readonly providerId?: string }
}

function countSymbolTree(nodes: readonly unknown[]): number {
  let total = 0
  for (const raw of nodes) {
    total += 1
    if (isRecord(raw) && Array.isArray(raw['children'])) total += countSymbolTree(raw['children'])
  }
  return total
}

function renderSymbols(args: { readonly path: string }, value: SymbolsRenderValue): string {
  if (!value.ok) {
    const failure = value.failure
    const code = typeof failure?.code === 'string' ? ` (${failure.code})` : ''
    return `Document symbols failed for ${args.path}: ${failure?.message ?? 'unknown error'}${code}`
  }
  const symbols = Array.isArray(value.symbols) ? value.symbols : []
  const shown = countSymbolTree(symbols)
  const language = typeof value.languageId === 'string' ? ` (${value.languageId})` : ''
  const providers =
    Array.isArray(value.providers) && value.providers.length > 0
      ? ` via ${value.providers.map((id) => String(id)).join(', ')}`
      : ''
  const total = typeof value.total === 'number' ? value.total : symbols.length
  const truncation =
    value.truncated === true ? ` — showing ${String(shown)} of ${String(total)} nodes` : ''
  const lines: string[] = [
    `Document symbols for ${args.path}${language}${providers}: ${String(shown)} node(s)${truncation}`,
  ]
  if (symbols.length === 0) {
    lines.push('No document symbols found in this file.')
    return lines.join('\n')
  }
  const walk = (nodes: readonly unknown[], depth: number): void => {
    for (const raw of nodes) {
      const node = isRecord(raw) ? raw : {}
      const kind = typeof node['kind'] === 'string' ? node['kind'] : 'symbol'
      const name = typeof node['name'] === 'string' ? node['name'] : '?'
      const detail = typeof node['detail'] === 'string' && node['detail'] !== '' ? ` — ${node['detail']}` : ''
      const range = isRecord(node['range']) ? node['range'] : {}
      const start = isRecord(range['start']) ? range['start'] : {}
      const line = isFiniteNumber(start['line']) ? start['line'] : 0
      const character = isFiniteNumber(start['character']) ? start['character'] : 0
      lines.push(`${'  '.repeat(depth)}${kind} ${name}${detail} @ ${String(line)}:${String(character)}`)
      if (Array.isArray(node['children'])) walk(node['children'], depth + 1)
    }
  }
  walk(symbols, 0)
  if (value.truncated === true) {
    lines.push(`Truncated: showing the first ${String(MAX_DOCUMENT_SYMBOLS)} nodes; narrow to a smaller file for the full outline.`)
  }
  return lines.join('\n')
}

interface ActionsRenderArgs {
  readonly path: string
  readonly line: number
  readonly character: number
  readonly endLine?: number
  readonly endCharacter?: number
}

interface ActionsRenderValue {
  readonly ok: boolean
  readonly path?: string
  readonly languageId?: string
  readonly providers?: readonly string[]
  readonly actions?: readonly unknown[]
  readonly total?: number
  readonly truncated?: boolean
  readonly failure?: { readonly code?: string; readonly message?: string; readonly providerId?: string }
}

function renderCodeActions(args: ActionsRenderArgs, value: ActionsRenderValue): string {
  if (!value.ok) {
    const failure = value.failure
    const code = typeof failure?.code === 'string' ? ` (${failure.code})` : ''
    return (
      `Code actions failed for ${args.path}:${String(args.line)}:${String(args.character)}: ` +
      `${failure?.message ?? 'unknown error'}${code}`
    )
  }
  const actions = Array.isArray(value.actions) ? value.actions : []
  const language = typeof value.languageId === 'string' ? ` (${value.languageId})` : ''
  const providers =
    Array.isArray(value.providers) && value.providers.length > 0
      ? ` via ${value.providers.map((id) => String(id)).join(', ')}`
      : ''
  const endLine = args.endLine ?? args.line
  const endCharacter = args.endCharacter ?? args.character
  const total = typeof value.total === 'number' ? value.total : actions.length
  const truncation =
    value.truncated === true ? ` — showing first ${String(actions.length)} of ${String(total)}` : ''
  const lines: string[] = [
    `Code actions for ${args.path}:${String(args.line)}:${String(args.character)}-${String(endLine)}:${String(endCharacter)}` +
      `${language}${providers}: ${String(actions.length)} action(s)${truncation}`,
  ]
  if (actions.length === 0) {
    lines.push('No code actions available at this range. Try ide_diagnostics to find reported problems first.')
    return lines.join('\n')
  }
  for (const raw of actions) {
    const action = isRecord(raw) ? raw : {}
    const title = typeof action['title'] === 'string' ? action['title'] : '(untitled)'
    const kind = typeof action['kind'] === 'string' && action['kind'] !== '' ? ` [${action['kind']}]` : ''
    const flags: string[] = []
    if (action['isPreferred'] === true) flags.push('preferred')
    if (action['hasEdit'] === true) flags.push('has edit')
    if (action['hasCommand'] === true) flags.push('has command')
    const provider =
      typeof action['providerId'] === 'string' && action['providerId'] !== ''
        ? ` provider=${action['providerId']}`
        : ''
    lines.push(`- ${title}${kind}${flags.length > 0 ? ` (${flags.join('; ')})` : ''}${provider}`)
  }
  lines.push('Summaries only: applying code actions is not supported by this tool yet.')
  if (value.truncated === true) {
    lines.push(`Truncated: showing the first ${String(MAX_CODE_ACTIONS)} actions.`)
  }
  return lines.join('\n')
}

interface ServicesRenderValue {
  readonly ok: boolean
  readonly servers: readonly unknown[]
  readonly logs?: readonly unknown[]
  readonly message?: string
}

function renderLanguageServices(
  args: { readonly includeLogs?: boolean; readonly logsLines?: number },
  value: ServicesRenderValue,
): string {
  if (!value.ok) return `Cannot list language services: ${value.message ?? 'unknown error'}`
  const servers = Array.isArray(value.servers) ? value.servers : []
  const lines: string[] = [`Language services: ${String(servers.length)} row(s)`]
  if (servers.length === 0) {
    lines.push('No language-server providers are registered or running for this workspace.')
  }
  for (const raw of servers) {
    const server = isRecord(raw) ? raw : {}
    const bits: string[] = [
      String(server['providerId'] ?? '?'),
      String(server['state'] ?? 'unknown'),
      server['healthy'] === true ? 'healthy' : 'unhealthy',
    ]
    if (typeof server['root'] === 'string' && server['root'] !== '') bits.push(`root=${server['root']}`)
    if (typeof server['languageId'] === 'string') bits.push(`language=${server['languageId']}`)
    if (isFiniteNumber(server['pid'])) bits.push(`pid=${String(server['pid'])}`)
    if (typeof server['code'] === 'string') bits.push(`code=${server['code']}`)
    if (server['projectDisabled'] === true) bits.push('project-disabled')
    if (typeof server['message'] === 'string' && server['message'] !== '') {
      bits.push(`message=${server['message'].replace(/\s+/gu, ' ').trim()}`)
    }
    lines.push(bits.join('  '))
  }
  if (args.includeLogs === true) {
    const logs = Array.isArray(value.logs) ? value.logs : []
    if (logs.length === 0) lines.push('No logs available (no servers matched or logs were not requested).')
    for (const raw of logs) {
      const entry = isRecord(raw) ? raw : {}
      const providerId = String(entry['providerId'] ?? '?')
      const root = typeof entry['root'] === 'string' ? ` (root ${entry['root']})` : ''
      if (entry['ok'] !== true) {
        lines.push(`Logs for ${providerId}${root}: unavailable — ${String(entry['message'] ?? 'unknown error')}`)
        continue
      }
      const logLines = Array.isArray(entry['lines']) ? entry['lines'] : []
      lines.push(`Logs for ${providerId}${root}: ${String(logLines.length)} line(s), oldest to newest`)
      for (const line of logLines) lines.push(`  ${String(line)}`)
    }
  }
  return lines.join('\n')
}

const ACTION_SUCCESS_TEXT: Record<string, string> = {
  start: 'Started',
  restart: 'Restarted',
  stop: 'Stopped',
  'disable-project': 'Disabled for this workspace project',
  'enable-project': 'Enabled for this workspace project',
}

function renderServiceAction(value: {
  readonly ok: boolean
  readonly action: string
  readonly providerId: string
  readonly message?: string
}): string {
  if (!value.ok) {
    return `Could not ${value.action} language service "${value.providerId}": ${value.message ?? 'unknown error'}`
  }
  const text = ACTION_SUCCESS_TEXT[value.action] ?? `Applied ${value.action} to`
  return `${text} language service "${value.providerId}". Use ide_language_services (includeLogs: true) to verify state and logs.`
}

// ───────────────────────────── 工具注册 ─────────────────────────────

interface DiagnosticsToolValue {
  readonly ok: boolean
  readonly failure?: { readonly code: string; readonly message: string }
  [key: string]: unknown
}

function diagnosticsToolValue(result: LanguageDiagnosticsResult): DiagnosticsToolValue {
  if (!result.ok) {
    return { ok: false, failure: { code: result.failure.code, message: result.failure.message } }
  }
  const counts = result.counts
  return {
    ok: true,
    root: result.root,
    scope: result.scope,
    filesScanned: result.filesScanned,
    filesWithDiagnostics: result.filesWithDiagnostics,
    counts: {
      error: counts.error,
      warning: counts.warning,
      information: counts.information,
      hint: counts.hint,
      total: counts.total,
    } as unknown as Json,
    diagnostics: result.diagnostics as unknown as Json[],
    truncated: result.truncated,
    skipped: [...result.skipped],
  }
}

/**
 * 注册全部 7 个语言 Agent 工具。
 *
 * @param ctx - 插件上下文（`ctx.inject(['tools'], scope => registerLanguageTools(scope, api))` 的 scope）。
 * @param api - `devtoolsLanguageAgent` 服务实现。
 *
 * 工具面只在调用时解析：拿不到 `tools` 服务时安静降级（不注册、不抛错），不影响语言
 * 平台与 `devtoolsLanguageAgent` 服务本身。注册返回的 disposer 交给 `ctx.effect` 随插件
 * 卸载回收（mock ctx 没有 `effect` 时忽略）。
 */
export function registerLanguageTools(ctx: Context, api: LanguageAgentApi): void {
  const tools = resolveTools(ctx)
  if (tools === undefined) return
  const disposers: Array<() => void> = []
  const register = (tool: ToolDefinition): void => {
    const dispose = tools.register(tool)
    if (typeof dispose === 'function') disposers.push(dispose as () => void)
  }

  register(
    defineTool({
      name: 'ide_diagnostics',
      description:
        'Get diagnostics (errors, warnings, information, hints) for the current workspace from the same Language Platform ' +
        'providers (language servers / linters) the editor uses. Omit path to scan the whole workspace, or pass a ' +
        'workspace-relative file or directory to narrow the scan. Scans are bounded (default 100 files, max 1000; common ' +
        'large directories such as node_modules, .git, dist, build, target and symbolic links are skipped; diagnostics ' +
        'default 100, max 500). Positions are 0-based line/character. Start here to find problems, then use ide_definition, ' +
        'ide_references, ide_document_symbols and ide_code_actions to investigate. Unsupported or failing providers are ' +
        'reported in skipped or as a readable failure — results are never fabricated. Read-only: does not edit files.',
      parameters: {
        path: {
          type: 'string',
          description:
            'Workspace-relative file or directory path to diagnose (no absolute paths or ".."). Omit to scan the whole workspace.',
        },
        languageId: {
          type: 'string',
          description: 'Optional language id override; auto-detected from the file path when omitted.',
        },
        limit: {
          type: 'integer',
          description: `Maximum number of diagnostics to return (default ${String(DEFAULT_DIAGNOSTICS_LIMIT)}, max ${String(MAX_DIAGNOSTICS_LIMIT)}).`,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            root: { type: 'string' },
            scope: { type: 'string', enum: ['file', 'directory', 'workspace'] },
            filesScanned: { type: 'integer' },
            filesWithDiagnostics: { type: 'integer' },
            counts: { type: 'json' },
            diagnostics: { type: 'array', items: { type: 'json' } },
            truncated: { type: 'boolean' },
            skipped: { type: 'array', items: { type: 'string' } },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
              },
            },
          },
        },
        render: (_args, value) => textBlock(renderDiagnostics(value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const agent = await agentContextOf(exec, ctx)
        let relPath: string | undefined
        if (args.path !== undefined) {
          const checked = validateWorkspaceRelativePath(agent.root, args.path)
          if (!checked.ok) {
            return { ok: false, failure: { code: 'invalid-path', message: checked.message } }
          }
          relPath = checked.path === '' ? '.' : checked.path
        }
        const result = await api.diagnostics({
          root: agent.root,
          ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
          ...(relPath === undefined ? {} : { path: relPath }),
          ...(args.languageId === undefined ? {} : { languageId: args.languageId }),
          ...(args.limit === undefined ? {} : { limit: args.limit }),
        })
        return diagnosticsToolValue(result)
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_definition',
      description:
        'Find definition locations for the symbol at a 0-based line/character in a workspace-relative file, using the same ' +
        'Language Platform / LSP providers as the editor. Run ide_diagnostics first to locate problems, then use this to ' +
        'jump to the declaration. languageId is optional (auto-detected from the path). Returns at most 50 locations with ' +
        'truncated/total flags; an empty list means no definition was found. Read-only: does not edit files.',
      parameters: {
        path: { type: 'string', required: true, description: 'Workspace-relative file path (no absolute paths or "..").' },
        line: { type: 'integer', required: true, description: '0-based line in the file.' },
        character: { type: 'integer', required: true, description: '0-based character column in the line.' },
        languageId: {
          type: 'string',
          description: 'Optional language id; auto-detected from the path when omitted.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            path: { type: 'string' },
            languageId: { type: 'string' },
            feature: { type: 'string' },
            providers: { type: 'array', items: { type: 'string' } },
            locations: { type: 'array', items: { type: 'json' } },
            total: { type: 'integer' },
            truncated: { type: 'boolean' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                providerId: { type: 'string' },
              },
            },
          },
        },
        render: (args, value) => textBlock(renderLocations(args, value, 'Definition')),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const agent = await agentContextOf(exec, ctx)
        const pathCheck = requireFilePath(agent.root, args.path)
        if (!pathCheck.ok) return { ok: false, failure: pathCheck.failure }
        const path = pathCheck.path
        const problem = positionProblem(args.line, args.character)
        if (problem !== undefined) {
          return { ok: false, path, failure: { code: 'invalid-request', message: problem } }
        }
        const language = resolveLanguage(api, path, args.languageId)
        if (!language.ok) return { ok: false, path, failure: language.failure }
        const result = await api.requestFeature({
          root: agent.root,
          ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
          feature: 'definition',
          languageId: language.languageId,
          request: { uri: path, position: { line: args.line, character: args.character } },
        })
        if (!result.ok) {
          return {
            ok: false,
            path,
            languageId: language.languageId,
            failure: endpointFailure(result),
          }
        }
        const locations = normalizeLocations(result.value)
        const limited = locations.slice(0, MAX_LOCATIONS)
        return {
          ok: true,
          path,
          languageId: language.languageId,
          feature: 'definition',
          providers: result.providers.map((id) => String(id)),
          locations: limited as unknown as Json[],
          total: locations.length,
          truncated: locations.length > limited.length,
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_references',
      description:
        'Find reference locations for the symbol at a 0-based line/character in a workspace-relative file, using the same ' +
        'Language Platform / LSP providers as the editor. includeDeclaration controls whether the declaration itself is ' +
        'included (default true). Use after ide_definition to see where a symbol is used before editing. languageId is ' +
        'optional (auto-detected). Returns at most 50 locations with truncated/total flags. Read-only: does not edit files.',
      parameters: {
        path: { type: 'string', required: true, description: 'Workspace-relative file path (no absolute paths or "..").' },
        line: { type: 'integer', required: true, description: '0-based line in the file.' },
        character: { type: 'integer', required: true, description: '0-based character column in the line.' },
        includeDeclaration: {
          type: 'boolean',
          description: 'Include the declaration itself in the results (default true).',
        },
        languageId: {
          type: 'string',
          description: 'Optional language id; auto-detected from the path when omitted.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            path: { type: 'string' },
            languageId: { type: 'string' },
            feature: { type: 'string' },
            providers: { type: 'array', items: { type: 'string' } },
            locations: { type: 'array', items: { type: 'json' } },
            total: { type: 'integer' },
            truncated: { type: 'boolean' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                providerId: { type: 'string' },
              },
            },
          },
        },
        render: (args, value) => textBlock(renderLocations(args, value, 'References')),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const agent = await agentContextOf(exec, ctx)
        const pathCheck = requireFilePath(agent.root, args.path)
        if (!pathCheck.ok) return { ok: false, failure: pathCheck.failure }
        const path = pathCheck.path
        const problem = positionProblem(args.line, args.character)
        if (problem !== undefined) {
          return { ok: false, path, failure: { code: 'invalid-request', message: problem } }
        }
        const language = resolveLanguage(api, path, args.languageId)
        if (!language.ok) return { ok: false, path, failure: language.failure }
        const includeDeclaration = args.includeDeclaration ?? true
        const result = await api.requestFeature({
          root: agent.root,
          ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
          feature: 'references',
          languageId: language.languageId,
          request: {
            uri: path,
            position: { line: args.line, character: args.character },
            context: { includeDeclaration },
          },
        })
        if (!result.ok) {
          return {
            ok: false,
            path,
            languageId: language.languageId,
            failure: endpointFailure(result),
          }
        }
        const locations = normalizeLocations(result.value)
        const limited = locations.slice(0, MAX_LOCATIONS)
        return {
          ok: true,
          path,
          languageId: language.languageId,
          feature: 'references',
          providers: result.providers.map((id) => String(id)),
          locations: limited as unknown as Json[],
          total: locations.length,
          truncated: locations.length > limited.length,
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_document_symbols',
      description:
        'List the document symbols (hierarchical outline of classes, functions, members) of a workspace-relative file ' +
        'from the Language Platform. Useful to understand a file before reading or editing it. languageId is optional ' +
        '(auto-detected from the path). Returns at most 200 symbol nodes with truncated/total flags. Read-only: does not ' +
        'edit files.',
      parameters: {
        path: { type: 'string', required: true, description: 'Workspace-relative file path (no absolute paths or "..").' },
        languageId: {
          type: 'string',
          description: 'Optional language id; auto-detected from the path when omitted.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            path: { type: 'string' },
            languageId: { type: 'string' },
            feature: { type: 'string' },
            providers: { type: 'array', items: { type: 'string' } },
            symbols: { type: 'array', items: { type: 'json' } },
            total: { type: 'integer' },
            truncated: { type: 'boolean' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                providerId: { type: 'string' },
              },
            },
          },
        },
        render: (args, value) => textBlock(renderSymbols(args, value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const agent = await agentContextOf(exec, ctx)
        const pathCheck = requireFilePath(agent.root, args.path)
        if (!pathCheck.ok) return { ok: false, failure: pathCheck.failure }
        const path = pathCheck.path
        const language = resolveLanguage(api, path, args.languageId)
        if (!language.ok) return { ok: false, path, failure: language.failure }
        const result = await api.requestFeature({
          root: agent.root,
          ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
          feature: 'documentSymbols',
          languageId: language.languageId,
          request: { uri: path },
        })
        if (!result.ok) {
          return {
            ok: false,
            path,
            languageId: language.languageId,
            failure: endpointFailure(result),
          }
        }
        const bounded = boundDocumentSymbols(result.value)
        return {
          ok: true,
          path,
          languageId: language.languageId,
          feature: 'documentSymbols',
          providers: result.providers.map((id) => String(id)),
          symbols: bounded.symbols as unknown as Json[],
          total: bounded.total,
          truncated: bounded.truncated,
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_code_actions',
      description:
        'List available code actions (quick fixes / refactors) for a range in a workspace-relative file, using the same ' +
        'Language Platform providers as the editor. line/character are 0-based (required); endLine/endCharacter default to ' +
        'the start position for a single-point range. Use ide_diagnostics first to choose where to act. Returns only ' +
        'summaries (title, kind, isPreferred, hasEdit, hasCommand, providerId) — it does not apply edits or run commands. At ' +
        'most 50 actions; read-only.',
      parameters: {
        path: { type: 'string', required: true, description: 'Workspace-relative file path (no absolute paths or "..").' },
        line: { type: 'integer', required: true, description: '0-based start line of the range.' },
        character: { type: 'integer', required: true, description: '0-based start character column of the range.' },
        endLine: { type: 'integer', description: '0-based end line (defaults to line).' },
        endCharacter: { type: 'integer', description: '0-based end character column (defaults to character).' },
        languageId: {
          type: 'string',
          description: 'Optional language id; auto-detected from the path when omitted.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            path: { type: 'string' },
            languageId: { type: 'string' },
            feature: { type: 'string' },
            providers: { type: 'array', items: { type: 'string' } },
            actions: { type: 'array', items: { type: 'json' } },
            total: { type: 'integer' },
            truncated: { type: 'boolean' },
            failure: {
              type: 'object',
              additionalProperties: false,
              properties: {
                code: { type: 'string', required: true },
                message: { type: 'string', required: true },
                providerId: { type: 'string' },
              },
            },
          },
        },
        render: (args, value) => textBlock(renderCodeActions(args, value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const agent = await agentContextOf(exec, ctx)
        const pathCheck = requireFilePath(agent.root, args.path)
        if (!pathCheck.ok) return { ok: false, failure: pathCheck.failure }
        const path = pathCheck.path
        const startProblem = positionProblem(args.line, args.character)
        if (startProblem !== undefined) {
          return { ok: false, path, failure: { code: 'invalid-request', message: startProblem } }
        }
        const endLine = args.endLine ?? args.line
        const endCharacter = args.endCharacter ?? args.character
        const endProblem = positionProblem(endLine, endCharacter)
        if (endProblem !== undefined) {
          return {
            ok: false,
            path,
            failure: { code: 'invalid-request', message: endProblem.replace('line', 'endLine').replace('character', 'endCharacter') },
          }
        }
        if (endLine < args.line || (endLine === args.line && endCharacter < args.character)) {
          return {
            ok: false,
            path,
            failure: { code: 'invalid-request', message: 'end position must not precede the start position' },
          }
        }
        const language = resolveLanguage(api, path, args.languageId)
        if (!language.ok) return { ok: false, path, failure: language.failure }
        const result = await api.requestFeature({
          root: agent.root,
          ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
          feature: 'codeActions',
          languageId: language.languageId,
          request: {
            uri: path,
            range: {
              start: { line: args.line, character: args.character },
              end: { line: endLine, character: endCharacter },
            },
            context: { diagnostics: [] },
          },
        })
        if (!result.ok) {
          return {
            ok: false,
            path,
            languageId: language.languageId,
            failure: endpointFailure(result),
          }
        }
        const actions = summarizeCodeActions(result.value)
        const limited = actions.slice(0, MAX_CODE_ACTIONS)
        return {
          ok: true,
          path,
          languageId: language.languageId,
          feature: 'codeActions',
          providers: result.providers.map((id) => String(id)),
          actions: limited as unknown as Json[],
          total: actions.length,
          truncated: actions.length > limited.length,
        }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_language_services',
      description:
        'List language-server providers and their status for the current session workspace: providerId, root, state ' +
        '(ready/starting/failed/stopped/disabled/installing), health, failure message/code and pid. Set includeLogs to ' +
        'append recent log tails (logsLines default 40, max 200) for each server. Use this before and after ' +
        'ide_language_service_action to verify state and read failures. Read-only.',
      parameters: {
        includeLogs: {
          type: 'boolean',
          description: 'Append recent log lines for each language server (default false).',
        },
        logsLines: {
          type: 'integer',
          description: `Number of trailing log lines per server (default ${String(DEFAULT_SERVICE_LOG_LINES)}, max ${String(MAX_SERVICE_LOG_LINES)}).`,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            servers: { type: 'array', required: true, items: { type: 'json' } },
            logs: { type: 'array', items: { type: 'json' } },
            message: { type: 'string' },
          },
        },
        render: (args, value) => textBlock(renderLanguageServices(args, value)),
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const agent = await agentContextOf(exec, ctx)
        const listed = api.listServers({
          root: agent.root,
          ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
        })
        if (!listed.ok) {
          return { ok: false, servers: [] as Json[], message: listed.message }
        }
        const servers = listed.servers as unknown as Json[]
        if (args.includeLogs !== true) return { ok: true, servers }
        const linesLimit = normalizeLogLines(args.logsLines)
        const logs: Json[] = []
        const seen = new Set<string>()
        for (const raw of listed.servers) {
          const server = raw as unknown as { providerId?: unknown; root?: unknown }
          const providerId = typeof server.providerId === 'string' ? server.providerId : undefined
          if (providerId === undefined) continue
          const root = typeof server.root === 'string' && server.root !== '' ? server.root : agent.root
          const key = `${providerId}\u0000${root}`
          if (seen.has(key)) continue
          seen.add(key)
          const logResult = api.serverLogs({
            providerId,
            root,
            ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
          })
          if (logResult.ok) {
            logs.push({
              providerId,
              root,
              ok: true,
              lines: [...logResult.lines].slice(-linesLimit),
            } as unknown as Json)
          } else {
            logs.push({
              providerId,
              root,
              ok: false,
              lines: [],
              message: logResult.message,
            } as unknown as Json)
          }
        }
        return { ok: true, servers, logs }
      },
    }),
  )

  register(
    defineTool({
      name: 'ide_language_service_action',
      description:
        'Start, restart, stop, or project-level disable/enable a language-server provider for the current session ' +
        'workspace root. action must be start, restart, stop, disable-project or enable-project; providerId is the ' +
        'canonical id reported by ide_language_services (for example pack#server). start launches immediately and clears ' +
        'a user stop; restart rebuilds the session immediately; stop keeps the session stopped until an explicit start ' +
        'or restart (language requests do not auto-start it). This changes language-service state and is subject to the ' +
        'host approval policy — inspect ide_language_services (and its logs) first.',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['start', 'restart', 'stop', 'disable-project', 'enable-project'],
          description: 'Action to apply to the language service.',
        },
        providerId: {
          type: 'string',
          required: true,
          description: 'Canonical language-server provider id (from ide_language_services).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: {
              type: 'string',
              required: true,
              enum: ['start', 'restart', 'stop', 'disable-project', 'enable-project'],
            },
            providerId: { type: 'string', required: true },
            message: { type: 'string' },
          },
        },
        render: (_args, value) => textBlock(renderServiceAction(value)),
      },
      async execute(args, exec) {
        const agent = await agentContextOf(exec, ctx)
        const providerId = args.providerId.trim()
        if (providerId === '') {
          return { ok: false, action: args.action, providerId: args.providerId, message: 'providerId must be a non-empty string' }
        }
        const result = await api.serverAction({
          action: args.action,
          providerId,
          root: agent.root,
          ...(agent.sessionId === undefined ? {} : { sessionId: agent.sessionId }),
        })
        if (!result.ok) {
          return { ok: false, action: args.action, providerId, message: result.message }
        }
        return { ok: true, action: args.action, providerId }
      },
    }),
  )

  if (disposers.length > 0) {
    const effect = (ctx as unknown as { effect?: (fn: () => () => void, label?: string) => unknown }).effect
    if (typeof effect === 'function') {
      try {
        effect.call(ctx, () => () => {
          for (const dispose of disposers.splice(0)) {
            try {
              dispose()
            } catch {
              // 卸载清理不应影响其它插件。
            }
          }
        }, 'dsh-ide-languages: language agent tools')
      } catch {
        // 特殊 mock 宿主没有正常 effect 语义时忽略；工具仍已注册。
      }
    }
  }
}
