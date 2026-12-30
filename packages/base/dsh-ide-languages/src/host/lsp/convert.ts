/**
 * LSP 结果 → v2 shared DTO 的纯转换层（无 IO、无状态，可单测）。
 *
 * 原则：
 * - 顶层形状错误（标量当对象、数组缺失、必填字段类型不对）抛 {@link LspConversionError}
 *   → 会话归一为 `ProviderError { code: 'invalid-response' }`；引擎随后还会跑一次
 *   shared `validateFeatureResponse` 兜底。
 * - 列表里的单个坏条目（缺 name/range 的位置、补全项）按 v1 经验丢弃，不拖垮整条响应；
 *   但格式化 / WorkspaceEdit 这类“写操作”只要有一条非法文本编辑就整体拒绝（绝不半截应用）。
 * - URI 统一经 `fromLspUri` 归一：root 下的 `file://` → 工作区相对路径，其余原样。
 * - 严重级默认 error（服务端没说时宁可显示错误，也不要静默降级成 info）。
 */
import type {
  CallHierarchyIncomingCall,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CodeAction,
  Command,
  CompletionItem,
  CompletionItemKind,
  CompletionList,
  DiagnosticRelatedInformation,
  DiagnosticSeverity,
  DiagnosticTag,
  DocumentHighlight,
  DocumentSymbol,
  FeatureId,
  FeatureResponse,
  FoldingRange,
  Hover,
  InlayHint,
  InlayHintKind,
  InlayHintLabelPart,
  Location,
  MarkupContent,
  ParameterInformation,
  Position,
  ProviderDiagnostic,
  Range,
  ResourceOperation,
  SelectionRange,
  SemanticTokens,
  SemanticTokensLegend,
  SignatureHelp,
  SignatureInformation,
  TextEdit,
  TypeHierarchyItem,
  WorkspaceEdit,
  WorkspaceSymbol,
  WorkspaceTextEdit,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { isPosition, isRange, isRecord, isSemanticTokensLegend } from '@zhangzhian/dsh-ide-shared/language-v2'
import { fromLspUri } from './uri.js'

/** 服务端返回值无法映射为 shared DTO（→ invalid-response）。 */
export class LspConversionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LspConversionError'
  }
}

function fail(message: string): never {
  throw new LspConversionError(message)
}

// ───────────────────────────── 基础形状 ─────────────────────────────

/** LSP Position → shared Position（非负有限数字；不合法返回 undefined）。 */
export function convertPosition(value: unknown): Position | undefined {
  if (!isPosition(value)) return undefined
  return { line: value.line, character: value.character }
}

/** LSP Range → shared Range（start ≤ end；不合法返回 undefined）。 */
export function convertRange(value: unknown): Range | undefined {
  if (!isRange(value)) return undefined
  return {
    start: { line: value.start.line, character: value.start.character },
    end: { line: value.end.line, character: value.end.character },
  }
}

/** LSP TextEdit → shared TextEdit（忽略 annotationId 等额外字段）。 */
export function convertTextEdit(value: unknown): TextEdit | undefined {
  if (!isRecord(value)) return undefined
  const range = convertRange(value.range)
  if (range === undefined || typeof value.newText !== 'string') return undefined
  return { range, newText: value.newText }
}

/** 补全项的 `textEdit`：普通 TextEdit 或 InsertReplaceEdit（优先 replace 区间）。 */
function convertCompletionTextEdit(value: unknown): TextEdit | undefined {
  if (!isRecord(value) || typeof value.newText !== 'string') return undefined
  const range = convertRange(value.range) ?? convertRange(value.replace) ?? convertRange(value.insert)
  return range === undefined ? undefined : { range, newText: value.newText }
}

/** LSP Command / CodeAction.command → shared Command。 */
export function convertCommand(value: unknown): Command | undefined {
  if (!isRecord(value) || typeof value.title !== 'string' || typeof value.command !== 'string') return undefined
  return {
    title: value.title,
    command: value.command,
    ...(Array.isArray(value.arguments) ? { arguments: [...value.arguments] } : {}),
  }
}

/** `string | MarkupContent` 文档字段（补全 / 签名 / 参数共用）。 */
function documentationOf(value: unknown): string | MarkupContent | undefined {
  if (typeof value === 'string') return value
  if (!isRecord(value) || typeof value.value !== 'string') return undefined
  return { kind: value.kind === 'markdown' ? 'markdown' : 'plaintext', value: value.value }
}

// ───────────────────────────── 种类 / 严重级映射 ─────────────────────────────

/** LSP SymbolKind（1..26）→ 可读字符串（DocumentSymbol / WorkspaceSymbol 共用）。 */
export const SYMBOL_KIND_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enumMember',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'typeParameter',
})

/** 数字 SymbolKind → 字符串名；未知数字保留 `kind-<n>`；字符串原样；其它 → undefined。 */
export function mapSymbolKind(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const kind = Math.trunc(value)
    return SYMBOL_KIND_NAMES[kind] ?? `kind-${String(kind)}`
  }
  if (typeof value === 'string' && value !== '') return value
  return undefined
}

const SYMBOL_KIND_VALUES: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(Object.entries(SYMBOL_KIND_NAMES).map(([value, name]) => [name, Number(value)])),
)

/**
 * 可读 SymbolKind 字符串 → LSP 数字（{@link mapSymbolKind} 的逆映射）。
 *
 * - 已知名字（`class` / `method` / …）→ 1..26；
 * - `kind-<n>` → 还原数字；
 * - 其它（含 `unknown`）→ undefined（调用方给出可读 invalid-request，而不是猜一个 kind）。
 */
export function symbolKindToLsp(value: string): number | undefined {
  const known = SYMBOL_KIND_VALUES[value]
  if (known !== undefined) return known
  const match = /^kind-(-?\d+)$/u.exec(value)
  if (match === null) return undefined
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

/** LSP CompletionItemKind（1..25）→ shared CompletionItemKind 字符串。 */
export const COMPLETION_KIND_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'text',
  2: 'method',
  3: 'function',
  4: 'constructor',
  5: 'field',
  6: 'variable',
  7: 'class',
  8: 'interface',
  9: 'module',
  10: 'property',
  11: 'unit',
  12: 'value',
  13: 'enum',
  14: 'keyword',
  15: 'snippet',
  16: 'color',
  17: 'file',
  18: 'reference',
  19: 'folder',
  20: 'enumMember',
  21: 'constant',
  22: 'struct',
  23: 'event',
  24: 'operator',
  25: 'typeParameter',
})

/** 数字补全种类 → 字符串；未知数字 `kind-<n>`；字符串原样；其它 → undefined。 */
export function mapCompletionKind(value: unknown): CompletionItemKind | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const kind = Math.trunc(value)
    return COMPLETION_KIND_NAMES[kind] ?? (`kind-${String(kind)}` as CompletionItemKind)
  }
  if (typeof value === 'string' && value !== '') return value
  return undefined
}

/** LSP DiagnosticSeverity 1..4 → error/warning/information/hint；缺失/越界按 error。 */
export function mapDiagnosticSeverity(value: unknown): DiagnosticSeverity {
  switch (value) {
    case 1:
      return 'error'
    case 2:
      return 'warning'
    case 3:
      return 'information'
    case 4:
      return 'hint'
    default:
      return 'error'
  }
}

function mapDiagnosticTag(value: unknown): DiagnosticTag | undefined {
  if (value === 1) return 'unnecessary'
  if (value === 2) return 'deprecated'
  return undefined
}

// ───────────────────────────── 位置 / hover ─────────────────────────────

/**
 * definition / declaration / typeDefinition / implementation / references 的结果。
 *
 * 接受 `Location | Location[] | LocationLink[]`：
 * - Location → `{ uri, range }`；
 * - LocationLink → `{ uri: targetUri, range: targetSelectionRange }`（缺失时退回 targetRange）。
 */
export function convertLocations(result: unknown, root: string): Location[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result) && !isRecord(result)) fail('location result must be a Location, Location[] or LocationLink[]')
  const items: readonly unknown[] = Array.isArray(result) ? result : [result]
  const out: Location[] = []
  for (const item of items) {
    if (!isRecord(item)) continue
    if (typeof item.uri === 'string') {
      const range = convertRange(item.range)
      if (range === undefined) continue
      out.push({ uri: fromLspUri(root, item.uri), range })
      continue
    }
    if (typeof item.targetUri === 'string') {
      const range = convertRange(item.targetSelectionRange) ?? convertRange(item.targetRange)
      if (range === undefined) continue
      out.push({ uri: fromLspUri(root, item.targetUri), range })
    }
  }
  return out
}

/**
 * LSP hover `contents`（MarkupContent | MarkedString | MarkedString[]）→ MarkupContent。
 *
 * 空内容返回 undefined（调用方折算为 null）；类型非法抛 LspConversionError。
 */
export function convertHoverContents(contents: unknown): MarkupContent | undefined {
  if (contents === null || contents === undefined) return undefined
  if (typeof contents === 'string') return contents === '' ? undefined : { kind: 'plaintext', value: contents }
  if (Array.isArray(contents)) {
    const parts: MarkupContent[] = []
    for (const item of contents) {
      const part = convertHoverContents(item)
      if (part !== undefined) parts.push(part)
    }
    if (parts.length === 0) return undefined
    const kind = parts.every((part) => part.kind === 'markdown') ? 'markdown' : 'plaintext'
    return { kind, value: parts.map((part) => part.value).join('\n\n') }
  }
  if (!isRecord(contents)) fail('hover contents must be a string, MarkupContent or MarkedString array')
  if (typeof contents.value !== 'string') fail('hover contents object must have a string value')
  if (contents.value === '') return undefined
  return { kind: contents.kind === 'markdown' ? 'markdown' : 'plaintext', value: contents.value }
}

/** `textDocument/hover` 结果 → shared Hover | null。 */
export function convertHover(result: unknown): Hover | null {
  if (result === null || result === undefined) return null
  if (!isRecord(result)) fail('hover result must be an object or null')
  const contents = convertHoverContents(result.contents)
  if (contents === undefined) return null
  const range = result.range === undefined || result.range === null ? undefined : convertRange(result.range)
  return { contents, ...(range === undefined ? {} : { range }) }
}

// ───────────────────────────── 补全 ─────────────────────────────

function convertCompletionItem(value: unknown): CompletionItem | undefined {
  if (!isRecord(value) || typeof value.label !== 'string') return undefined
  const kind = mapCompletionKind(value.kind)
  const documentation = documentationOf(value.documentation)
  const textEdit = convertCompletionTextEdit(value.textEdit)
  let additionalTextEdits: TextEdit[] | undefined
  if (Array.isArray(value.additionalTextEdits)) {
    additionalTextEdits = []
    for (const raw of value.additionalTextEdits) {
      const edit = convertTextEdit(raw)
      if (edit !== undefined) additionalTextEdits.push(edit)
    }
  }
  const command = convertCommand(value.command)
  const insertTextFormat =
    value.insertTextFormat === 2 ? ('snippet' as const) : value.insertTextFormat === 1 ? ('plainText' as const) : undefined
  return {
    label: value.label,
    ...(kind === undefined ? {} : { kind }),
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
    ...(documentation === undefined ? {} : { documentation }),
    ...(typeof value.insertText === 'string' ? { insertText: value.insertText } : {}),
    ...(insertTextFormat === undefined ? {} : { insertTextFormat }),
    ...(textEdit === undefined ? {} : { textEdit }),
    ...(additionalTextEdits === undefined ? {} : { additionalTextEdits }),
    ...(command === undefined ? {} : { command }),
    ...(typeof value.filterText === 'string' ? { filterText: value.filterText } : {}),
    ...(typeof value.sortText === 'string' ? { sortText: value.sortText } : {}),
    ...(value.data === undefined ? {} : { data: value.data }),
  }
}

/**
 * `textDocument/completion` 结果 → shared CompletionList。
 *
 * 接受 `CompletionItem[] | CompletionList | null`；保留 label / kind / detail / documentation /
 * insertText / insertTextFormat（2 → snippet）/ textEdit / additionalTextEdits / command /
 * filterText / sortText / data。缺 label 的候选丢弃。
 */
export function convertCompletion(result: unknown): CompletionList {
  if (result === null || result === undefined) return { isIncomplete: false, items: [] }
  let rawItems: readonly unknown[]
  let isIncomplete = false
  if (Array.isArray(result)) {
    rawItems = result
  } else if (isRecord(result) && Array.isArray(result.items)) {
    rawItems = result.items
    isIncomplete = result.isIncomplete === true
  } else {
    return fail('completion result must be a CompletionItem[], a CompletionList or null')
  }
  const items: CompletionItem[] = []
  for (const raw of rawItems) {
    const item = convertCompletionItem(raw)
    if (item !== undefined) items.push(item)
  }
  return { isIncomplete, items }
}

// ───────────────────────────── 符号 ─────────────────────────────

function documentSymbolFrom(value: unknown): DocumentSymbol | undefined {
  if (!isRecord(value) || typeof value.name !== 'string') return undefined
  const range = convertRange(value.range)
  const selectionRange = convertRange(value.selectionRange)
  if (range === undefined || selectionRange === undefined) return undefined
  const kind = mapSymbolKind(value.kind) ?? 'unknown'
  let children: DocumentSymbol[] | undefined
  if (Array.isArray(value.children)) {
    children = []
    for (const raw of value.children) {
      const child = documentSymbolFrom(raw)
      if (child !== undefined) children.push(child)
    }
  }
  return {
    name: value.name,
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
    kind,
    range,
    selectionRange,
    ...(children === undefined ? {} : { children }),
  }
}

function symbolInformationFrom(value: unknown): DocumentSymbol | undefined {
  if (!isRecord(value) || typeof value.name !== 'string') return undefined
  const location = isRecord(value.location) ? value.location : undefined
  const uri = location !== undefined && typeof location.uri === 'string' ? location.uri : undefined
  const range = convertRange(location?.range)
  if (uri === undefined || range === undefined) return undefined
  // SymbolInformation 丢了容器/URI；容器名进 detail，位置用 location.range 同时充当 range/selectionRange。
  return {
    name: value.name,
    ...(typeof value.containerName === 'string' && value.containerName !== '' ? { detail: value.containerName } : {}),
    kind: mapSymbolKind(value.kind) ?? 'unknown',
    range,
    selectionRange: range,
  }
}

/**
 * `textDocument/documentSymbol` 结果 → shared DocumentSymbol[]。
 *
 * 同时接受带 children 的 `DocumentSymbol[]` 与拍平的 `SymbolInformation[]`；
 * 数字 kind 用 {@link SYMBOL_KIND_NAMES} 映射成字符串（未知数字 `kind-<n>`）。
 */
export function convertDocumentSymbols(result: unknown, root: string): DocumentSymbol[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) return fail('documentSymbol result must be an array or null')
  const out: DocumentSymbol[] = []
  for (const raw of result) {
    if (!isRecord(raw)) continue
    const symbol = isRecord(raw.location) ? symbolInformationFrom(raw) : documentSymbolFrom(raw)
    if (symbol !== undefined) out.push(symbol)
  }
  return out
}

/**
 * `workspace/symbol` 结果 → shared WorkspaceSymbol[]。
 *
 * 接受 `WorkspaceSymbol[]` 与 `SymbolInformation[]`（形状一致：name/kind/location/containerName）。
 * 3.17 的无 range 位置（`location: { uri }`）没有可导航区间，跳过。
 */
export function convertWorkspaceSymbols(result: unknown, root: string): WorkspaceSymbol[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) return fail('workspace/symbol result must be an array or null')
  const out: WorkspaceSymbol[] = []
  for (const raw of result) {
    if (!isRecord(raw) || typeof raw.name !== 'string') continue
    const location = isRecord(raw.location) ? raw.location : undefined
    const uri = location !== undefined && typeof location.uri === 'string' ? location.uri : undefined
    const range = convertRange(location?.range)
    if (uri === undefined || range === undefined) continue
    out.push({
      name: raw.name,
      kind: mapSymbolKind(raw.kind) ?? 'unknown',
      location: { uri: fromLspUri(root, uri), range },
      ...(typeof raw.containerName === 'string' && raw.containerName !== '' ? { containerName: raw.containerName } : {}),
    })
  }
  return out
}

// ───────────────────────────── 调用 / 类型层次 ─────────────────────────────

/**
 * LSP 层级条目 → shared item 形状（CallHierarchyItem / TypeHierarchyItem 同形）。
 *
 * - `uri` 经 `fromLspUri` 归一（root 下 file:// → 工作区相对路径，root 外/非 file 原样保留）；
 * - `kind` 数字 → {@link mapSymbolKind} 可读字符串（缺失/非法 → `unknown`）；
 * - `range` 必须合法；`selectionRange` 缺失/非法时退回 `range`（只用于展示/回传，不丢条目）；
 * - `detail`（字符串）与 `data`（任意不透明值）原样保留，回传请求时一并带回服务端。
 */
function hierarchyItemFrom(value: unknown, root: string): CallHierarchyItem | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || value.name.trim() === '') return undefined
  if (typeof value.uri !== 'string' || value.uri.trim() === '') return undefined
  const range = convertRange(value.range)
  if (range === undefined) return undefined
  const selectionRange = convertRange(value.selectionRange) ?? range
  return {
    name: value.name,
    kind: mapSymbolKind(value.kind) ?? 'unknown',
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
    uri: fromLspUri(root, value.uri),
    range,
    selectionRange,
    ...(value.data === undefined ? {} : { data: value.data }),
  }
}

/** 单个 LSP CallHierarchyItem → shared CallHierarchyItem（非法返回 undefined）。 */
export function convertCallHierarchyItem(value: unknown, root: string): CallHierarchyItem | undefined {
  return hierarchyItemFrom(value, root)
}

/** 单个 LSP TypeHierarchyItem → shared TypeHierarchyItem（非法返回 undefined）。 */
export function convertTypeHierarchyItem(value: unknown, root: string): TypeHierarchyItem | undefined {
  return hierarchyItemFrom(value, root)
}

function hierarchyItemListFrom(result: unknown, root: string, label: string): CallHierarchyItem[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail(`${label} result must be an array or null`)
  const out: CallHierarchyItem[] = []
  for (const raw of result) {
    const item = hierarchyItemFrom(raw, root)
    if (item !== undefined) out.push(item)
  }
  return out
}

/**
 * `textDocument/prepareCallHierarchy` 结果 → CallHierarchyItem[]。
 *
 * null / undefined → []；顶层不是数组 → invalid-response；列表里缺 name/kind/uri/range
 * 的坏条目丢弃，不拖垮整条响应。
 */
export function convertCallHierarchyItems(result: unknown, root: string): CallHierarchyItem[] {
  return hierarchyItemListFrom(result, root, 'callHierarchy prepare')
}

/**
 * `textDocument/prepareTypeHierarchy` / `typeHierarchy/supertypes` / `typeHierarchy/subtypes`
 * 结果 → TypeHierarchyItem[]。
 */
export function convertTypeHierarchyItems(
  result: unknown,
  root: string,
  label = 'typeHierarchy prepare',
): TypeHierarchyItem[] {
  return hierarchyItemListFrom(result, root, label)
}

function rangesFrom(value: readonly unknown[]): Range[] {
  const out: Range[] = []
  for (const raw of value) {
    const range = convertRange(raw)
    if (range !== undefined) out.push(range)
  }
  return out
}

/**
 * `callHierarchy/incomingCalls` 结果 → CallHierarchyIncomingCall[]。
 *
 * 每条要求 `from` 是合法条目且 `fromRanges` 是数组（非法 range 逐项丢弃）；
 * 缺 `from` / `fromRanges` 的坏条目整条丢弃。
 */
export function convertCallHierarchyIncomingCalls(result: unknown, root: string): CallHierarchyIncomingCall[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('callHierarchy/incomingCalls result must be an array or null')
  const out: CallHierarchyIncomingCall[] = []
  for (const raw of result) {
    if (!isRecord(raw) || !Array.isArray(raw.fromRanges)) continue
    const from = hierarchyItemFrom(raw.from, root)
    if (from === undefined) continue
    out.push({ from, fromRanges: rangesFrom(raw.fromRanges) })
  }
  return out
}

/**
 * `callHierarchy/outgoingCalls` 结果 → CallHierarchyOutgoingCall[]。
 *
 * 每条要求 `to` 是合法条目且 `fromRanges` 是数组（非法 range 逐项丢弃）。
 */
export function convertCallHierarchyOutgoingCalls(result: unknown, root: string): CallHierarchyOutgoingCall[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('callHierarchy/outgoingCalls result must be an array or null')
  const out: CallHierarchyOutgoingCall[] = []
  for (const raw of result) {
    if (!isRecord(raw) || !Array.isArray(raw.fromRanges)) continue
    const to = hierarchyItemFrom(raw.to, root)
    if (to === undefined) continue
    out.push({ to, fromRanges: rangesFrom(raw.fromRanges) })
  }
  return out
}

// ───────────────────────────── 签名帮助 ─────────────────────────────

/** `textDocument/signatureHelp` 结果 → shared SignatureHelp | null。 */
export function convertSignatureHelp(result: unknown): SignatureHelp | null {
  if (result === null || result === undefined) return null
  if (!isRecord(result) || !Array.isArray(result.signatures)) fail('signature help result must have a signatures array')
  const signatures: SignatureInformation[] = []
  for (const raw of result.signatures) {
    if (!isRecord(raw) || typeof raw.label !== 'string') continue
    const documentation = documentationOf(raw.documentation)
    let parameters: ParameterInformation[] | undefined
    if (Array.isArray(raw.parameters)) {
      parameters = []
      for (const rawParam of raw.parameters) {
        if (!isRecord(rawParam)) continue
        let label: string | readonly [number, number] | undefined
        if (typeof rawParam.label === 'string') label = rawParam.label
        else if (
          Array.isArray(rawParam.label) &&
          rawParam.label.length === 2 &&
          typeof rawParam.label[0] === 'number' &&
          typeof rawParam.label[1] === 'number' &&
          Number.isFinite(rawParam.label[0]) &&
          Number.isFinite(rawParam.label[1])
        ) {
          label = [rawParam.label[0], rawParam.label[1]]
        }
        if (label === undefined) continue
        const paramDocumentation = documentationOf(rawParam.documentation)
        parameters.push({ label, ...(paramDocumentation === undefined ? {} : { documentation: paramDocumentation }) })
      }
    }
    signatures.push({
      label: raw.label,
      ...(documentation === undefined ? {} : { documentation }),
      ...(parameters === undefined ? {} : { parameters }),
    })
  }
  const activeSignature =
    typeof result.activeSignature === 'number' && Number.isFinite(result.activeSignature)
      ? Math.trunc(result.activeSignature)
      : undefined
  const activeParameter =
    typeof result.activeParameter === 'number' && Number.isFinite(result.activeParameter)
      ? Math.trunc(result.activeParameter)
      : undefined
  return {
    signatures,
    ...(activeSignature === undefined ? {} : { activeSignature }),
    ...(activeParameter === undefined ? {} : { activeParameter }),
  }
}

// ───────────────────────────── WorkspaceEdit v2 ─────────────────────────────

/**
 * LSP `WorkspaceEdit` → shared WorkspaceEdit v2（文本编辑 + 资源操作）。
 *
 * - 优先 `documentChanges`（LSP 规定同时给时以它为准）：`TextDocumentEdit` → `changes` 条目，
 *   `CreateFile` / `RenameFile` / `DeleteFile` → `resourceOperations`；非标准的 `MoveFile`
 *   （kind: 'move'）也映射成 `move`；
 * - 否则 `changes` 对象（URI → TextEdit[]）；
 * - URI 归一为工作区相对路径（root 外的 URI 保留原样，交给 WorkspaceEditGateway 校验拒绝）；
 * - 任一条非法文本编辑 / 未知资源操作 → 整条响应 invalid-response（写操作不半截接受）。
 * - 返回 `null` 表示服务端明确没有编辑。
 */
export function convertWorkspaceEdit(result: unknown, root: string): WorkspaceEdit | null {
  if (result === null || result === undefined) return null
  if (!isRecord(result)) fail('workspace edit must be an object or null')
  const pending = new Map<string, { readonly edits: TextEdit[]; version?: number }>()
  const resourceOperations: ResourceOperation[] = []

  const addEdits = (uri: unknown, rawEdits: unknown, version: unknown): void => {
    if (typeof uri !== 'string' || uri === '') fail('workspace edit entry is missing a document URI')
    if (!Array.isArray(rawEdits)) fail(`workspace edit for "${uri}" must have an edits array`)
    const target = fromLspUri(root, uri)
    let entry = pending.get(target)
    if (entry === undefined) {
      entry = { edits: [] }
      pending.set(target, entry)
    }
    if (entry.version === undefined && typeof version === 'number' && Number.isFinite(version)) entry.version = version
    for (const rawEdit of rawEdits) {
      const edit = convertTextEdit(rawEdit)
      if (edit === undefined) fail(`workspace edit for "${uri}" contains an invalid text edit`)
      entry.edits.push(edit)
    }
  }

  const documentChanges = result.documentChanges
  if (Array.isArray(documentChanges) && documentChanges.length > 0) {
    for (const raw of documentChanges) {
      if (!isRecord(raw)) fail('documentChanges entry must be an object')
      const kind = raw.kind
      if (kind === undefined || kind === null) {
        const textDocument = isRecord(raw.textDocument) ? raw.textDocument : undefined
        if (textDocument === undefined) fail('TextDocumentEdit is missing textDocument')
        addEdits(textDocument.uri, raw.edits, textDocument.version)
        continue
      }
      const options = isRecord(raw.options) ? raw.options : undefined
      if (kind === 'create') {
        if (typeof raw.uri !== 'string') fail('CreateFile is missing uri')
        resourceOperations.push({
          kind: 'create',
          uri: fromLspUri(root, raw.uri),
          ...(options?.overwrite === true ? { overwrite: true } : {}),
        })
        continue
      }
      if (kind === 'rename' || kind === 'move') {
        if (typeof raw.oldUri !== 'string' || typeof raw.newUri !== 'string') fail(`${String(kind)} is missing oldUri/newUri`)
        resourceOperations.push({
          kind,
          oldUri: fromLspUri(root, raw.oldUri),
          newUri: fromLspUri(root, raw.newUri),
          ...(options?.overwrite === true ? { overwrite: true } : {}),
        })
        continue
      }
      if (kind === 'delete') {
        if (typeof raw.uri !== 'string') fail('DeleteFile is missing uri')
        resourceOperations.push({
          kind: 'delete',
          uri: fromLspUri(root, raw.uri),
          ...(options?.recursive === true ? { recursive: true } : {}),
        })
        continue
      }
      fail(`documentChanges entry kind "${String(kind)}" is not supported`)
    }
  } else if (result.changes !== undefined && result.changes !== null) {
    if (!isRecord(result.changes)) fail('workspace edit changes must be an object keyed by URI')
    for (const [uri, edits] of Object.entries(result.changes)) addEdits(uri, edits, undefined)
  }

  const changes: WorkspaceTextEdit[] = []
  for (const [uri, entry] of pending) {
    changes.push({
      uri,
      ...(entry.version === undefined ? {} : { version: entry.version }),
      edits: entry.edits,
    })
  }
  return { changes, ...(resourceOperations.length === 0 ? {} : { resourceOperations }) }
}

// ───────────────────────────── 格式化 ─────────────────────────────

/**
 * `textDocument/formatting` / `rangeFormatting` 结果 → TextEdit[]。
 *
 * null → []；顶层不是数组或任一条编辑非法 → invalid-response（格式化写操作不半截接受）。
 */
export function convertTextEdits(result: unknown): TextEdit[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('formatting result must be a TextEdit[] or null')
  const out: TextEdit[] = []
  for (let index = 0; index < result.length; index += 1) {
    const edit = convertTextEdit(result[index])
    if (edit === undefined) fail(`formatting returned an invalid text edit at index ${String(index)}`)
    out.push(edit)
  }
  return out
}

// ───────────────────────────── 代码动作 ─────────────────────────────

/** 代码动作结果转换上下文（诊断条目没有 uri，用请求文档的 uri 补）。 */
export interface CodeActionConversionContext {
  readonly root: string
  /** 请求的文档 URI（工作区相对或 file URI）；缺省时 CodeAction.diagnostics 省略。 */
  readonly uri?: string | undefined
}

/**
 * `textDocument/codeAction` 结果 → shared CodeAction[]。
 *
 * 接受 `Command | CodeAction` 混合数组并归一成 shared `CodeAction`（裸 Command 映射为
 * `{ title, command, arguments? }`）。CodeAction 的 edit 走 {@link convertWorkspaceEdit}
 * （可带资源操作）；diagnostics 用请求文档 uri 转成 ProviderDiagnostic。
 */
export function convertCodeActions(result: unknown, context: CodeActionConversionContext): CodeAction[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('textDocument/codeAction result must be an array or null')
  const docUri = context.uri === undefined ? undefined : fromLspUri(context.root, context.uri)
  const out: CodeAction[] = []
  for (const raw of result) {
    if (!isRecord(raw) || typeof raw.title !== 'string') continue
    // 裸 LSP Command：command 是字符串（CodeAction.command 则是 Command 对象）
    if (typeof raw.command === 'string') {
      out.push({
        title: raw.title,
        command: {
          title: raw.title,
          command: raw.command,
          ...(Array.isArray(raw.arguments) ? { arguments: [...raw.arguments] } : {}),
        },
      })
      continue
    }
    const kind = typeof raw.kind === 'string' ? raw.kind : undefined
    const isPreferred = typeof raw.isPreferred === 'boolean' ? raw.isPreferred : undefined
    let diagnostics: ProviderDiagnostic[] | undefined
    if (docUri !== undefined && Array.isArray(raw.diagnostics)) {
      diagnostics = []
      for (const item of raw.diagnostics) {
        const diagnostic = convertLspDiagnostic(item, docUri, context.root)
        if (diagnostic !== undefined) diagnostics.push(diagnostic)
      }
    }
    const edit = raw.edit === undefined || raw.edit === null ? undefined : convertWorkspaceEdit(raw.edit, context.root)
    const command = isRecord(raw.command) ? convertCommand(raw.command) : undefined
    const data = raw.data === undefined || raw.data === null ? undefined : raw.data
    out.push({
      title: raw.title,
      ...(kind === undefined ? {} : { kind }),
      ...(diagnostics === undefined ? {} : { diagnostics }),
      ...(isPreferred === undefined ? {} : { isPreferred }),
      ...(edit === undefined || edit === null ? {} : { edit }),
      ...(command === undefined ? {} : { command }),
      ...(data === undefined ? {} : { data }),
    })
  }
  return out
}

/**
 * shared CodeAction → `codeAction/resolve` 的 LSP CodeAction 参数。
 *
 * 只送回服务端解析需要的字段：`title` / `kind` / `data` / `isPreferred`
 * （jdtls 只读 `data`；`providerId` 是 DSH 内部盖章，不能泄漏给服务端）。
 * 已有 `edit` / `diagnostics` 的动作本来就不需要再 resolve，调用方不会走这里。
 */
export function codeActionToLsp(action: CodeAction): Record<string, unknown> {
  return {
    title: action.title,
    ...(action.kind === undefined ? {} : { kind: action.kind }),
    ...(action.isPreferred === undefined ? {} : { isPreferred: action.isPreferred }),
    ...(action.data === undefined ? {} : { data: action.data }),
  }
}

// ───────────────────────────── 诊断 ─────────────────────────────

/**
 * 一条 LSP Diagnostic → shared ProviderDiagnostic。
 *
 * severity 1..4 → error/warning/information/hint；code 保留 string|number；
 * relatedInformation → related（uri 归一）；tags 1/2 → unnecessary/deprecated。
 */
export function convertLspDiagnostic(item: unknown, uri: string, root: string): ProviderDiagnostic | undefined {
  if (!isRecord(item)) return undefined
  const range = convertRange(item.range)
  if (range === undefined || typeof item.message !== 'string') return undefined
  const severity = mapDiagnosticSeverity(item.severity)
  const code =
    typeof item.code === 'string' || (typeof item.code === 'number' && Number.isFinite(item.code)) ? item.code : undefined
  const source = typeof item.source === 'string' && item.source !== '' ? item.source : undefined
  const related: DiagnosticRelatedInformation[] = []
  if (Array.isArray(item.relatedInformation)) {
    for (const raw of item.relatedInformation) {
      if (!isRecord(raw) || typeof raw.message !== 'string' || !isRecord(raw.location)) continue
      const locationUri = typeof raw.location.uri === 'string' ? raw.location.uri : undefined
      const locationRange = convertRange(raw.location.range)
      if (locationUri === undefined || locationRange === undefined) continue
      related.push({
        location: { uri: fromLspUri(root, locationUri), range: locationRange },
        message: raw.message,
      })
    }
  }
  const tags: DiagnosticTag[] = []
  if (Array.isArray(item.tags)) {
    for (const raw of item.tags) {
      const tag = mapDiagnosticTag(raw)
      if (tag !== undefined) tags.push(tag)
    }
  }
  return {
    uri,
    range,
    severity,
    ...(code === undefined ? {} : { code }),
    ...(source === undefined ? {} : { source }),
    message: item.message,
    ...(related.length === 0 ? {} : { related }),
    ...(tags.length === 0 ? {} : { tags }),
  }
}

/** LSP Diagnostic[]（已带文档 uri）→ ProviderDiagnostic[]；null → []。 */
export function convertLspDiagnostics(result: unknown, uri: string, root: string): ProviderDiagnostic[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('diagnostics result must be an array or null')
  const out: ProviderDiagnostic[] = []
  for (const raw of result) {
    const diagnostic = convertLspDiagnostic(raw, uri, root)
    if (diagnostic !== undefined) out.push(diagnostic)
  }
  return out
}

/**
 * `textDocument/publishDiagnostics` 通知参数 → `{ uri, diagnostics }`（替换语义由会话落实）。
 *
 * 参数不合法或缺 diagnostics 数组时返回 undefined（保留旧缓存，不清空）；空数组是合法清空。
 */
export function convertPublishDiagnosticsParams(
  params: unknown,
  root: string,
): { readonly uri: string; readonly diagnostics: readonly ProviderDiagnostic[] } | undefined {
  if (!isRecord(params) || typeof params.uri !== 'string' || !Array.isArray(params.diagnostics)) return undefined
  const uri = fromLspUri(root, params.uri)
  return { uri, diagnostics: convertLspDiagnostics(params.diagnostics, uri, root) }
}

/** pull 诊断响应（`textDocument/diagnostic`）。 */
export type PullDiagnosticsReport =
  | { readonly kind: 'full'; readonly items: readonly ProviderDiagnostic[]; readonly resultId?: string }
  | { readonly kind: 'unchanged'; readonly resultId?: string }

/** `textDocument/diagnostic` 结果 → full / unchanged（其它形状 invalid-response）。 */
export function convertPullDiagnosticsResponse(result: unknown, uri: string, root: string): PullDiagnosticsReport {
  if (!isRecord(result)) fail('textDocument/diagnostic result must be an object')
  if (result.kind === 'unchanged') {
    return { kind: 'unchanged', ...(typeof result.resultId === 'string' ? { resultId: result.resultId } : {}) }
  }
  if (result.kind !== 'full') fail('textDocument/diagnostic result kind must be "full" or "unchanged"')
  if (!Array.isArray(result.items)) fail('full diagnostic report must have an items array')
  return {
    kind: 'full',
    items: convertLspDiagnostics(result.items, uri, root),
    ...(typeof result.resultId === 'string' ? { resultId: result.resultId } : {}),
  }
}

// ───────────────────────────── 其它编辑器 feature ─────────────────────────────

/** `textDocument/documentHighlight` 结果 → shared DocumentHighlight[]（kind 1/2/3 → text/read/write）。 */
export function convertDocumentHighlights(result: unknown): DocumentHighlight[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('documentHighlight result must be an array or null')
  const out: DocumentHighlight[] = []
  for (const raw of result) {
    if (!isRecord(raw)) continue
    const range = convertRange(raw.range)
    if (range === undefined) continue
    const kind = raw.kind === 1 ? 'text' : raw.kind === 2 ? 'read' : raw.kind === 3 ? 'write' : undefined
    out.push({ range, ...(kind === undefined ? {} : { kind }) })
  }
  return out
}

/** `textDocument/foldingRange` 结果 → shared FoldingRange[]（行号 0-based；kind 仅保留三值）。 */
export function convertFoldingRanges(result: unknown): FoldingRange[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('foldingRange result must be an array or null')
  const out: FoldingRange[] = []
  for (const raw of result) {
    if (!isRecord(raw)) continue
    if (typeof raw.startLine !== 'number' || typeof raw.endLine !== 'number') continue
    if (!Number.isFinite(raw.startLine) || !Number.isFinite(raw.endLine)) continue
    if (raw.startLine < 0 || raw.endLine < raw.startLine) continue
    const kind = raw.kind === 'comment' || raw.kind === 'imports' || raw.kind === 'region' ? raw.kind : undefined
    out.push({ startLine: raw.startLine, endLine: raw.endLine, ...(kind === undefined ? {} : { kind }) })
  }
  return out
}

const MAX_SELECTION_PARENT_DEPTH = 128

function selectionRangeFrom(value: unknown, depth: number): SelectionRange | undefined {
  if (!isRecord(value)) return undefined
  const range = convertRange(value.range)
  if (range === undefined) return undefined
  if (depth >= MAX_SELECTION_PARENT_DEPTH || value.parent === undefined || value.parent === null) return { range }
  const parent = selectionRangeFrom(value.parent, depth + 1)
  return parent === undefined ? { range } : { range, parent }
}

/** `textDocument/selectionRange` 结果 → 嵌套 shared SelectionRange[]（保留 positions 顺序）。 */
export function convertSelectionRanges(result: unknown): SelectionRange[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('selectionRange result must be an array or null')
  const out: SelectionRange[] = []
  for (const raw of result) {
    const converted = selectionRangeFrom(raw, 0)
    if (converted !== undefined) out.push(converted)
  }
  return out
}

/**
 * `textDocument/semanticTokens/full` 结果 → shared SemanticTokens。
 *
 * - `data` 按 LSP 相对编码原样保留（必须是有限数字数组）；
 * - `legend`（ADR-0037）由调用方从 initialize 的 `semanticTokensProvider.legend`
 *   传入并复制一份；缺失或形状不合法时不输出该字段（消费方据此放弃语义高亮）。
 */
export function convertSemanticTokens(result: unknown, legend?: SemanticTokensLegend): SemanticTokens {
  if (!isRecord(result) || !Array.isArray(result.data)) fail('semantic tokens result must have a data array')
  const data: number[] = []
  for (const value of result.data) {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail('semantic tokens data must contain only finite numbers')
    data.push(value)
  }
  const normalizedLegend = isSemanticTokensLegend(legend)
    ? { tokenTypes: [...legend.tokenTypes], tokenModifiers: [...legend.tokenModifiers] }
    : undefined
  return {
    data,
    ...(typeof result.resultId === 'string' ? { resultId: result.resultId } : {}),
    ...(normalizedLegend === undefined ? {} : { legend: normalizedLegend }),
  }
}

/** `textDocument/inlayHint` 结果 → shared InlayHint[]（label 字符串或 LabelPart[]；kind 1/2 → type/parameter）。 */
export function convertInlayHints(result: unknown): InlayHint[] {
  if (result === null || result === undefined) return []
  if (!Array.isArray(result)) fail('inlayHint result must be an array or null')
  const out: InlayHint[] = []
  for (const raw of result) {
    if (!isRecord(raw)) continue
    const position = convertPosition(raw.position)
    if (position === undefined) continue
    let label: string | InlayHintLabelPart[] | undefined
    if (typeof raw.label === 'string') {
      label = raw.label
    } else if (Array.isArray(raw.label)) {
      const parts: InlayHintLabelPart[] = []
      for (const part of raw.label) {
        if (!isRecord(part) || typeof part.value !== 'string') continue
        const tooltip = documentationOf(part.tooltip)
        parts.push({ value: part.value, ...(tooltip === undefined ? {} : { tooltip }) })
      }
      if (parts.length > 0) label = parts
    }
    if (label === undefined) continue
    const kind: InlayHintKind | undefined = raw.kind === 1 ? 'type' : raw.kind === 2 ? 'parameter' : undefined
    const tooltip = documentationOf(raw.tooltip)
    out.push({
      position,
      label,
      ...(kind === undefined ? {} : { kind }),
      ...(tooltip === undefined ? {} : { tooltip }),
      ...(typeof raw.paddingLeft === 'boolean' ? { paddingLeft: raw.paddingLeft } : {}),
      ...(typeof raw.paddingRight === 'boolean' ? { paddingRight: raw.paddingRight } : {}),
    })
  }
  return out
}

// ───────────────────────────── 统一分派 ─────────────────────────────

/** 转换 feature 结果所需的上下文。 */
export interface FeatureResultContext {
  readonly root: string
  /** 请求的文档 URI（diagnostics / codeActions 用；workspaceSymbols 没有）。 */
  readonly uri?: string | undefined
  /** 语义 token legend（来自 initialize 的 semanticTokensProvider.legend；ADR-0037）。 */
  readonly semanticTokensLegend?: SemanticTokensLegend | undefined
}

/**
 * 把某个 feature 的 LSP 原始 result 转成 shared `FeatureResponse`。
 *
 * 顶层形状错误抛 {@link LspConversionError}；成功返回值由调用方再交
 * shared `validateFeatureResponse` 自检。
 */
export function convertFeatureResult<K extends FeatureId>(
  feature: K,
  result: unknown,
  context: FeatureResultContext,
): FeatureResponse<K> {
  let value: unknown
  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'references':
      value = convertLocations(result, context.root)
      break
    case 'hover':
      value = convertHover(result)
      break
    case 'completion':
      value = convertCompletion(result)
      break
    case 'documentSymbols':
      value = convertDocumentSymbols(result, context.root)
      break
    case 'workspaceSymbols':
      value = convertWorkspaceSymbols(result, context.root)
      break
    case 'signatureHelp':
      value = convertSignatureHelp(result)
      break
    case 'rename':
      value = convertWorkspaceEdit(result, context.root)
      break
    case 'formatting':
    case 'rangeFormatting':
      value = convertTextEdits(result)
      break
    case 'codeActions':
      value = convertCodeActions(result, {
        root: context.root,
        ...(context.uri === undefined ? {} : { uri: context.uri }),
      })
      break
    case 'diagnostics': {
      if (context.uri === undefined) fail('diagnostics result requires a document uri')
      value = convertLspDiagnostics(result, fromLspUri(context.root, context.uri), context.root)
      break
    }
    case 'documentHighlight':
      value = convertDocumentHighlights(result)
      break
    case 'foldingRange':
      value = convertFoldingRanges(result)
      break
    case 'selectionRange':
      value = convertSelectionRanges(result)
      break
    case 'semanticTokens':
      value = convertSemanticTokens(result, context.semanticTokensLegend)
      break
    case 'inlayHints':
      value = convertInlayHints(result)
      break
    case 'callHierarchyPrepare':
      value = convertCallHierarchyItems(result, context.root)
      break
    case 'callHierarchyIncomingCalls':
      value = convertCallHierarchyIncomingCalls(result, context.root)
      break
    case 'callHierarchyOutgoingCalls':
      value = convertCallHierarchyOutgoingCalls(result, context.root)
      break
    case 'typeHierarchyPrepare':
      value = convertTypeHierarchyItems(result, context.root)
      break
    case 'typeHierarchySupertypes':
      value = convertTypeHierarchyItems(result, context.root, 'typeHierarchy/supertypes')
      break
    case 'typeHierarchySubtypes':
      value = convertTypeHierarchyItems(result, context.root, 'typeHierarchy/subtypes')
      break
  }
  return value as FeatureResponse<K>
}
