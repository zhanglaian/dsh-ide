/**
 * 编辑器「安全删除」：先查引用，只删除没有使用方的声明。
 *
 * 对 Java / Python / TypeScript / Vue 通用：documentSymbols 找光标处的声明名，
 * references 核对引用；有任何使用方就拒绝删除并给出数量（不做危险的多处删改）。
 * 真正无引用时，仅当声明独占整行才连同缩进 / 换行一起去掉，经本地 CodeMirror
 * dispatch 保留撤销栈并触发保存。语言服务不支持 / 未响应一律不删。
 */
import type { EditorView } from '@codemirror/view'
import { editorKeymapContext } from '../keymap/index.js'
import { t } from '../locale/index.js'
import { editorBuffersOf } from './editor-buffers.js'
import { showEditorNotice } from './notice.js'
import { resolveV2EditorContext } from './v2-context.js'
import {
  applyWorkspaceEditToCodeMirror,
  requestLanguageFeature,
  type LanguageFeatureBridge,
  type V2FeatureDocument,
  type V2Position,
  type V2Range,
  type V2WorkspaceEdit,
} from './v2-features.js'
import { selectionRangeOf } from './v2-refactor.js'

interface DeleteSymbol {
  readonly name: string
  readonly kind: string
  readonly range: V2Range
  readonly selectionRange: V2Range
  readonly children: DeleteSymbol[]
}

interface DeleteLocation {
  readonly uri: string
  readonly range: V2Range
}

export interface SafeDeleteContext {
  readonly bridge: LanguageFeatureBridge
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly uri: string
  readonly sessionId: string
  readonly timeoutMs?: number | undefined
  readonly document?: V2FeatureDocument | undefined
}

export interface SafeDeleteAtOptions {
  readonly sessionId: string
  readonly path: string
  readonly fileName?: string
  readonly timeoutMs?: number
}

const DELETABLE_SYMBOL_KINDS = new Set([
  'class',
  'method',
  'property',
  'field',
  'constructor',
  'enum',
  'interface',
  'function',
  'variable',
  'constant',
  'enumMember',
  'struct',
  'event',
  'operator',
  'typeParameter',
])

function recordOf(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined
}

function isPosition(value: unknown): value is V2Position {
  const record = recordOf(value)
  return (
    record !== undefined &&
    typeof record.line === 'number' &&
    Number.isInteger(record.line) &&
    record.line >= 0 &&
    typeof record.character === 'number' &&
    Number.isInteger(record.character) &&
    record.character >= 0
  )
}

function isRange(value: unknown): value is V2Range {
  const record = recordOf(value)
  return record !== undefined && isPosition(record.start) && isPosition(record.end)
}

function normalizeSymbol(value: unknown): DeleteSymbol | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  if (typeof record.name !== 'string' || record.name === '') return undefined
  if (!isRange(record.range)) return undefined
  const selectionRange = isRange(record.selectionRange) ? record.selectionRange : record.range
  const children: DeleteSymbol[] = []
  if (Array.isArray(record.children)) {
    for (const child of record.children) {
      const normalized = normalizeSymbol(child)
      if (normalized !== undefined) children.push(normalized)
    }
  }
  return {
    name: record.name,
    kind: typeof record.kind === 'string' ? record.kind : 'unknown',
    range: record.range,
    selectionRange,
    children,
  }
}

function positionAtOrAfter(position: V2Position, start: V2Position): boolean {
  return position.line > start.line || (position.line === start.line && position.character >= start.character)
}

function positionAtOrBefore(position: V2Position, end: V2Position): boolean {
  return position.line < end.line || (position.line === end.line && position.character <= end.character)
}

function containsPosition(range: V2Range, position: V2Position): boolean {
  return positionAtOrAfter(position, range.start) && positionAtOrBefore(position, range.end)
}

function spanOf(range: V2Range): number {
  return (range.end.line - range.start.line) * 100_000 + (range.end.character - range.start.character)
}

/** 找光标所在声明名（selectionRange）；只认可安全删除的声明类型。 */
export function deletableSymbolAt(symbols: readonly DeleteSymbol[], position: V2Position): DeleteSymbol | undefined {
  let best: DeleteSymbol | undefined
  const visit = (nodes: readonly DeleteSymbol[]): void => {
    for (const node of nodes) {
      if (containsPosition(node.selectionRange, position)) {
        if (best === undefined || spanOf(node.range) < spanOf(best.range)) best = node
      }
      visit(node.children)
    }
  }
  visit(symbols)
  return best !== undefined && DELETABLE_SYMBOL_KINDS.has(best.kind) ? best : undefined
}

/** 引用里是否包含使用方（排除声明位置本身）。 */
export function usageLocationsOf(
  uri: string,
  symbol: Pick<DeleteSymbol, 'range' | 'selectionRange'>,
  locations: readonly DeleteLocation[],
): DeleteLocation[] {
  return locations.filter((location) => {
    if (location.uri !== uri) return true
    const sameDeclaration =
      rangesOverlap(location.range, symbol.selectionRange) ||
      (location.range.start.line === symbol.range.start.line &&
        location.range.start.character === symbol.range.start.character &&
        location.range.end.line === symbol.range.end.line &&
        location.range.end.character === symbol.range.end.character)
    return !sameDeclaration
  })
}

function rangesOverlap(left: V2Range, right: V2Range): boolean {
  const leftBeforeRight = positionAtOrBefore(left.end, right.start)
  const rightBeforeLeft = positionAtOrBefore(right.end, left.start)
  // 零宽引用正好落在声明起点也算声明。
  if (left.start.line === left.end.line && left.start.character === left.end.character) {
    return containsPosition(right, left.start)
  }
  if (right.start.line === right.end.line && right.start.character === right.end.character) {
    return containsPosition(left, right.start)
  }
  return !leftBeforeRight && !rightBeforeLeft
}

function offsetAt(text: string, position: V2Position): number | undefined {
  let line = 0
  let lineStart = 0
  for (let index = 0; index <= text.length && line < position.line; index += 1) {
    if (index === text.length) return undefined
    if (text[index] === '\n') {
      line += 1
      lineStart = index + 1
    }
  }
  if (line !== position.line) return undefined
  let lineEnd = text.indexOf('\n', lineStart)
  if (lineEnd === -1) lineEnd = text.length
  const offset = lineStart + position.character
  if (offset > lineEnd) return undefined
  return offset
}

/**
 * 计算真正要删除的范围：独占整行时连同缩进与换行一起去掉，否则只删声明本身。
 * 这样不会把同一行的其它语句（如 `const a = 1; const b = 2;`）误删。
 */
export function deletionRangeOf(text: string, symbolRange: V2Range): V2Range | undefined {
  const start = offsetAt(text, symbolRange.start)
  const end = offsetAt(text, symbolRange.end)
  if (start === undefined || end === undefined || end < start) return undefined
  let from = start
  let to = end
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1
  const before = text.slice(lineStart, start)
  if (/^[ \t]*$/u.test(before)) from = lineStart
  const nextNewline = text.indexOf('\n', end)
  const lineEnd = nextNewline === -1 ? text.length : nextNewline
  const after = text.slice(end, lineEnd)
  if (/^[ \t\r]*$/u.test(after)) to = nextNewline === -1 ? text.length : nextNewline + 1
  if (to <= from) return undefined
  const positionAt = (offset: number): V2Position => {
    let line = 0
    let lineStartOffset = 0
    for (let index = 0; index < offset; index += 1) {
      if (text[index] === '\n') {
        line += 1
        lineStartOffset = index + 1
      }
    }
    return { line, character: offset - lineStartOffset }
  }
  return { start: positionAt(from), end: positionAt(to) }
}

function noticeOf(view: EditorView, message: string): void {
  try {
    showEditorNotice(view, message)
  } catch {
    // 非浏览器环境。
  }
}

/**
 * 执行安全删除（已解析上下文）。导出供测试注入桥与文档。
 */
export async function performSafeDelete(
  view: EditorView,
  context: SafeDeleteContext,
  position: V2Position,
): Promise<void> {
  const text = view.state.doc.toString()
  const document = context.document ?? { uri: context.uri, text }
  const symbolsResult = await requestLanguageFeature(context.bridge, {
    root: context.root,
    sessionId: context.sessionId,
    feature: 'documentSymbols',
    languageId: context.languageId,
    request: { uri: context.uri },
    document,
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  })
  if (symbolsResult === undefined || !symbolsResult.ok) {
    const reason = symbolsResult === undefined ? 'language service did not respond' : symbolsResult.failure.message
    noticeOf(view, t('safeDelete.cannotVerify', { reason }))
    return
  }
  if (!Array.isArray(symbolsResult.value)) {
    noticeOf(view, t('safeDelete.cannotVerify', { reason: 'invalid document symbol response' }))
    return
  }
  const symbols: DeleteSymbol[] = []
  for (const raw of symbolsResult.value) {
    const symbol = normalizeSymbol(raw)
    if (symbol !== undefined) symbols.push(symbol)
  }
  const symbol = deletableSymbolAt(symbols, position)
  if (symbol === undefined) {
    // 光标可能在一个暂不支持删除的声明名上：给出具体类型，而不是假装没符号。
    let unsupported: DeleteSymbol | undefined
    const visit = (nodes: readonly DeleteSymbol[]): void => {
      for (const node of nodes) {
        if (containsPosition(node.selectionRange, position)) {
          if (unsupported === undefined || spanOf(node.range) < spanOf(unsupported.range)) unsupported = node
        }
        visit(node.children)
      }
    }
    visit(symbols)
    noticeOf(
      view,
      unsupported === undefined
        ? t('safeDelete.noSymbol')
        : t('safeDelete.unsupportedKind', { kind: unsupported.kind }),
    )
    return
  }

  const referencesResult = await requestLanguageFeature(context.bridge, {
    root: context.root,
    sessionId: context.sessionId,
    feature: 'references',
    languageId: context.languageId,
    request: {
      uri: context.uri,
      position: symbol.selectionRange.start,
      context: { includeDeclaration: true },
    },
    document,
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
  })
  if (referencesResult === undefined || !referencesResult.ok) {
    const reason = referencesResult === undefined ? 'language service did not respond' : referencesResult.failure.message
    noticeOf(view, t('safeDelete.cannotVerify', { reason }))
    return
  }
  if (!Array.isArray(referencesResult.value)) {
    noticeOf(view, t('safeDelete.cannotVerify', { reason: 'invalid references response' }))
    return
  }
  const locations: DeleteLocation[] = []
  for (const raw of referencesResult.value) {
    const record = recordOf(raw)
    if (record === undefined || typeof record.uri !== 'string' || !isRange(record.range)) continue
    locations.push({ uri: record.uri, range: record.range })
  }
  const usages = usageLocationsOf(context.uri, symbol, locations)
  if (usages.length > 0) {
    noticeOf(view, t('safeDelete.hasUsages', { name: symbol.name, count: String(usages.length) }))
    return
  }
  if (view.state.doc.toString() !== text) {
    noticeOf(view, t('safeDelete.changed'))
    return
  }
  const deletion = deletionRangeOf(text, symbol.range)
  if (deletion === undefined) {
    noticeOf(view, t('safeDelete.applyFailed', { reason: 'invalid symbol range' }))
    return
  }
  const edit: V2WorkspaceEdit = {
    changes: [{ uri: context.uri, edits: [{ range: deletion, newText: '' }] }],
  }
  const applied = applyWorkspaceEditToCodeMirror(view, edit, context.uri)
  if (!applied.ok) {
    noticeOf(view, t('safeDelete.applyFailed', { reason: applied.message }))
    return
  }
  /*
   * 本地 dispatch 之后，FileViewer 的 React 状态（以及它保存时读取的
   * latestText/stateRef）要到下一次提交才更新。只等一个 macrotask 在真机上
   * 仍可能抢在提交之前，save 会拿旧文本直接 no-op（磁盘还是删除前的内容）。
   * 留一帧以上的时间，并重新取上下文里的保存回调，确保落盘的是删除后的文本。
   */
  await new Promise((resolve) => setTimeout(resolve, 50))
  const save = editorKeymapContext(view)?.onSave
  if (save !== undefined) {
    try {
      await save()
    } catch (cause) {
      noticeOf(view, t('safeDelete.applyFailed', { reason: cause instanceof Error ? cause.message : String(cause) }))
      return
    }
  }
  noticeOf(view, t('safeDelete.deleted', { name: symbol.name }))
}

/** 工具栏入口：解析 v2 上下文并从编辑器当前选区执行安全删除。 */
export async function safeDeleteAt(view: EditorView, options: SafeDeleteAtOptions): Promise<void> {
  const fileName = options.fileName ?? options.path.split('/').pop() ?? options.path
  const context = await resolveV2EditorContext({ sessionId: options.sessionId, path: options.path, fileName })
  if (context === undefined) {
    noticeOf(view, t('safeDelete.unavailable'))
    return
  }
  const uri = context.uri ?? options.path
  const position = selectionRangeOf(view).start
  const text = view.state.doc.toString()
  await performSafeDelete(
    view,
    {
      bridge: context.bridge,
      root: context.root,
      fileName: context.fileName,
      languageId: context.languageId,
      uri,
      sessionId: context.sessionId,
      document: { uri, text },
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
    position,
  )
}

/** 页签工具栏入口。 */
export function openSafeDeleteForFile(sessionId: string, path: string): boolean {
  const buffers = editorBuffersOf(sessionId, path)
  const view = buffers.find((candidate) => {
    const dom = (candidate as unknown as { readonly dom?: { readonly isConnected?: boolean } }).dom
    return dom === undefined || dom.isConnected !== false
  }) ?? buffers[0]
  if (view === undefined) return false
  void safeDeleteAt(view, { sessionId, path }).catch(() => undefined)
  return true
}
