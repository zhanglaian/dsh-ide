/**
 * Language Platform v2 —— 通用 DTO（位置、编辑、诊断、补全、WorkspaceEdit v2 …）。
 *
 * 所有位置都是 0-based 行/列（与 LSP 一致）；URI 一律是工作区相对路径（POSIX 分隔），
 * 资源操作同样如此。纯数据，无运行时依赖。
 */
import type { ProviderId } from './ids.js'

/** 0-based 行/列。 */
export interface Position {
  readonly line: number
  readonly character: number
}

/** 半开区间 [start, end)。 */
export interface Range {
  readonly start: Position
  readonly end: Position
}

/** 工作区相对 URI + 范围。 */
export interface Location {
  readonly uri: string
  readonly range: Range
}

/** 一次文本替换。 */
export interface TextEdit {
  readonly range: Range
  readonly newText: string
}

/** 一个文件上的文本编辑组（可带文档版本，用于冲突检测）。 */
export interface WorkspaceTextEdit {
  readonly uri: string
  readonly version?: number
  readonly edits: readonly TextEdit[]
}

/** 资源操作（创建 / 改名 / 删除 / 移动）。 */
export type ResourceOperation =
  | { readonly kind: 'create'; readonly uri: string; readonly overwrite?: boolean }
  | { readonly kind: 'rename'; readonly oldUri: string; readonly newUri: string; readonly overwrite?: boolean }
  | { readonly kind: 'delete'; readonly uri: string; readonly recursive?: boolean }
  | { readonly kind: 'move'; readonly oldUri: string; readonly newUri: string; readonly overwrite?: boolean }

/** WorkspaceEdit v2：文本编辑 + 资源操作，统一事务模型。 */
export interface WorkspaceEdit {
  readonly changes: readonly WorkspaceTextEdit[]
  readonly resourceOperations?: readonly ResourceOperation[]
}

/** Markdown / 纯文本内容。 */
export interface MarkupContent {
  readonly kind: 'plaintext' | 'markdown'
  readonly value: string
}

/** 可执行命令（客户端命令 id + 参数）。 */
export interface Command {
  readonly title: string
  readonly command: string
  readonly arguments?: readonly unknown[]
}

/** 诊断严重级别。 */
export type DiagnosticSeverity = 'error' | 'warning' | 'information' | 'hint'

/** 诊断标签。 */
export type DiagnosticTag = 'unnecessary' | 'deprecated'

/** 诊断关联信息。 */
export interface DiagnosticRelatedInformation {
  readonly location: Location
  readonly message: string
}

/**
 * provider 返回的诊断。
 *
 * `providerId` 在 provider 侧可省略，由内核在聚合时强制写入；聚合结果
 * （{@link AggregatedDiagnostic}）一定带来源。
 */
export interface ProviderDiagnostic {
  readonly providerId?: ProviderId
  readonly uri: string
  readonly range: Range
  readonly severity: DiagnosticSeverity
  readonly code?: string | number
  readonly source?: string
  readonly message: string
  readonly related?: readonly DiagnosticRelatedInformation[]
  readonly tags?: readonly DiagnosticTag[]
}

/** 聚合后的诊断：来源必填。 */
export interface AggregatedDiagnostic extends ProviderDiagnostic {
  readonly providerId: ProviderId
}

/** 补全项种类（开放字符串，常见值如下）。 */
export type CompletionItemKind =
  | 'text'
  | 'method'
  | 'function'
  | 'constructor'
  | 'field'
  | 'variable'
  | 'class'
  | 'interface'
  | 'module'
  | 'property'
  | 'unit'
  | 'value'
  | 'enum'
  | 'keyword'
  | 'snippet'
  | 'color'
  | 'file'
  | 'reference'
  | 'folder'
  | 'enumMember'
  | 'constant'
  | 'struct'
  | 'event'
  | 'operator'
  | 'typeParameter'
  | (string & {})

/** 补全项。 */
export interface CompletionItem {
  readonly label: string
  readonly kind?: CompletionItemKind
  readonly detail?: string
  readonly documentation?: string | MarkupContent
  readonly insertText?: string
  readonly insertTextFormat?: 'plainText' | 'snippet'
  readonly filterText?: string
  readonly sortText?: string
  readonly textEdit?: TextEdit
  readonly additionalTextEdits?: readonly TextEdit[]
  readonly command?: Command
  readonly data?: unknown
}

/** 补全列表。 */
export interface CompletionList {
  readonly isIncomplete: boolean
  readonly items: readonly CompletionItem[]
}

/** 补全触发上下文。 */
export interface CompletionContext {
  readonly triggerKind?: 'invoked' | 'triggerCharacter' | 'incomplete'
  readonly triggerCharacter?: string
}

/** 悬停内容。 */
export interface Hover {
  readonly contents: MarkupContent
  readonly range?: Range
}

/** 文档符号。 */
export interface DocumentSymbol {
  readonly name: string
  readonly detail?: string
  readonly kind: string
  readonly range: Range
  readonly selectionRange: Range
  readonly children?: readonly DocumentSymbol[]
}

/** 工作区符号。 */
export interface WorkspaceSymbol {
  readonly name: string
  readonly kind: string
  readonly location: Location
  readonly containerName?: string
}

/**
 * 调用层次条目（LSP `CallHierarchyItem` 归一）。
 *
 * `uri` 与其他 DTO 一致是工作区相对路径（root 外 / 非 file URI 原样保留）；`kind`
 * 是由 LSP SymbolKind 数字映射出的可读字符串（与 DocumentSymbol / WorkspaceSymbol 同词表，
 * 未知数字为 `kind-<n>`）；`data` 是服务端不透明数据，回传给 `incomingCalls` /
 * `outgoingCalls` 请求时必须原样带上。
 */
export interface CallHierarchyItem {
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly uri: string
  readonly range: Range
  readonly selectionRange: Range
  readonly data?: unknown
}

/**
 * 类型层次条目（LSP `TypeHierarchyItem` 归一；字段口径同 {@link CallHierarchyItem}）。
 */
export interface TypeHierarchyItem {
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly uri: string
  readonly range: Range
  readonly selectionRange: Range
  readonly data?: unknown
}

/** 一条入向调用：`from` 是发起调用的条目，`fromRanges` 是 `from` 内的调用位置。 */
export interface CallHierarchyIncomingCall {
  readonly from: CallHierarchyItem
  readonly fromRanges: readonly Range[]
}

/** 一条出向调用：`to` 是被调用的条目，`fromRanges` 是当前条目内的调用位置。 */
export interface CallHierarchyOutgoingCall {
  readonly to: CallHierarchyItem
  readonly fromRanges: readonly Range[]
}

/** 签名参数。 */
export interface ParameterInformation {
  readonly label: string | readonly [number, number]
  readonly documentation?: string | MarkupContent
}

/** 一个签名。 */
export interface SignatureInformation {
  readonly label: string
  readonly documentation?: string | MarkupContent
  readonly parameters?: readonly ParameterInformation[]
}

/** 签名帮助。 */
export interface SignatureHelp {
  readonly signatures: readonly SignatureInformation[]
  readonly activeSignature?: number
  readonly activeParameter?: number
}

/** 代码动作上下文。 */
export interface CodeActionContext {
  readonly diagnostics: readonly ProviderDiagnostic[]
  readonly only?: readonly string[]
  readonly triggerKind?: 'invoked' | 'automatic'
}

/** 代码动作（可带 WorkspaceEdit v2）。 */
export interface CodeAction {
  readonly title: string
  readonly kind?: string
  readonly diagnostics?: readonly ProviderDiagnostic[]
  readonly isPreferred?: boolean
  readonly edit?: WorkspaceEdit
  readonly command?: Command
  /**
   * 服务端为 `codeAction/resolve` 保留的不透明数据（例如 jdtls 的 `{ pid, rid }`）。
   * 客户端不得解释它，只应在解析时原样送回宿主；未解析的动作通常只有 `data`。
   */
  readonly data?: unknown
  readonly providerId?: ProviderId
}

/** 文档内高亮。 */
export interface DocumentHighlight {
  readonly range: Range
  readonly kind?: 'text' | 'read' | 'write'
}

/** 折叠范围（0-based 行号）。 */
export interface FoldingRange {
  readonly startLine: number
  readonly endLine: number
  readonly kind?: 'comment' | 'imports' | 'region'
}

/** 扩展选择范围（嵌套）。 */
export interface SelectionRange {
  readonly range: Range
  readonly parent?: SelectionRange
}

/**
 * 语义 token 的 legend（ADR-0037，加法字段）：`tokenTypes` / `tokenModifiers`
 * 的第 i 项就是 `data` 五元组里类型索引 / 修饰符位集第 i 位的名字。
 */
export interface SemanticTokensLegend {
  readonly tokenTypes: readonly string[]
  readonly tokenModifiers: readonly string[]
}

/**
 * 语义 token（LSP 编码：deltaLine/deltaStart/length/tokenType/tokenModifiers 五元组）。
 *
 * `legend` 是可选加法字段（ADR-0037）：由 LSP 引擎从 initialize 的
 * `serverCapabilities.semanticTokensProvider.legend` 取得并随结果附加。缺失时
 * `data` 仍按原五元组编码保留，消费方不得猜测 tokenType 索引，只应放弃语义高亮。
 */
export interface SemanticTokens {
  readonly resultId?: string
  readonly data: readonly number[]
  readonly legend?: SemanticTokensLegend
}

/** 行内提示种类。 */
export type InlayHintKind = 'type' | 'parameter' | 'other'

/** 行内提示标签片段。 */
export interface InlayHintLabelPart {
  readonly value: string
  readonly tooltip?: string | MarkupContent
}

/** 行内提示。 */
export interface InlayHint {
  readonly position: Position
  readonly label: string | readonly InlayHintLabelPart[]
  readonly kind?: InlayHintKind
  readonly tooltip?: string | MarkupContent
  readonly paddingLeft?: boolean
  readonly paddingRight?: boolean
}

/** 格式化选项。 */
export interface FormattingOptions {
  readonly tabSize: number
  readonly insertSpaces: boolean
  readonly trimTrailingWhitespace?: boolean
  readonly insertFinalNewline?: boolean
  readonly trimFinalNewlines?: boolean
}

/** 整文件格式化请求。 */
export interface FormatRequest {
  readonly uri: string
  readonly options: FormattingOptions
}

/** 范围格式化请求。 */
export interface RangeFormatRequest {
  readonly uri: string
  readonly range: Range
  readonly options: FormattingOptions
}

/** linter 请求。 */
export interface LintRequest {
  readonly uri: string
  readonly version?: number
  readonly text?: string
}

/** 代码动作请求。 */
export interface CodeActionRequest {
  readonly uri: string
  readonly range: Range
  readonly context: CodeActionContext
  /**
   * 可选：不列出动作，而是请求解析（`codeAction/resolve`）此前返回的这一条动作。
   * 解析结果仍按 `CodeAction[]` 返回（成功时只有一个元素；服务端没有返回动作时为空数组）。
   */
  readonly resolve?: CodeAction
}

/** 文本位置请求（definition / hover / documentHighlight …）。 */
export interface TextDocumentPositionRequest {
  readonly uri: string
  readonly position: Position
}

/** 引用请求。 */
export interface ReferencesRequest extends TextDocumentPositionRequest {
  readonly context?: { readonly includeDeclaration?: boolean }
}

/** 纯文本文档请求。 */
export interface TextDocumentRequest {
  readonly uri: string
}

/** 工作区符号请求。 */
export interface WorkspaceSymbolsRequest {
  readonly query: string
}

/** 调用层次准备请求（光标位置 → 0..n 个条目）。 */
export interface CallHierarchyPrepareRequest extends TextDocumentPositionRequest {}

/** 入向调用请求（把 prepare 拿到的条目原样回传）。 */
export interface CallHierarchyIncomingCallsRequest {
  readonly item: CallHierarchyItem
}

/** 出向调用请求（把 prepare 拿到的条目原样回传）。 */
export interface CallHierarchyOutgoingCallsRequest {
  readonly item: CallHierarchyItem
}

/** 类型层次准备请求（光标位置 → 0..n 个条目）。 */
export interface TypeHierarchyPrepareRequest extends TextDocumentPositionRequest {}

/** 类型层次超类型请求（把 prepare / supertypes 拿到的条目原样回传）。 */
export interface TypeHierarchySupertypesRequest {
  readonly item: TypeHierarchyItem
}

/** 类型层次子类型请求（把 prepare / supertypes 拿到的条目原样回传）。 */
export interface TypeHierarchySubtypesRequest {
  readonly item: TypeHierarchyItem
}

/** 重命名请求。 */
export interface RenameRequest extends TextDocumentPositionRequest {
  readonly newName: string
}

/** 补全请求。 */
export interface CompletionRequest extends TextDocumentPositionRequest {
  readonly context?: CompletionContext
}

/** 签名帮助请求。 */
export interface SignatureHelpRequest extends TextDocumentPositionRequest {
  readonly context?: {
    readonly triggerKind?: 'invoked' | 'triggerCharacter' | 'contentChange'
    readonly triggerCharacter?: string
    readonly isRetrigger?: boolean
  }
}

/** 扩展选择请求。 */
export interface SelectionRangeRequest {
  readonly uri: string
  readonly positions: readonly Position[]
}

/** 行内提示请求。 */
export interface InlayHintsRequest {
  readonly uri: string
  readonly range: Range
}

/** 诊断请求。 */
export interface DiagnosticsRequest {
  readonly uri: string
  readonly version?: number
}

/** 判断值是否是普通对象（非 null、非数组）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 判断值是否是有限数字。 */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 判断值是否是合法 Position。 */
export function isPosition(value: unknown): value is Position {
  return isRecord(value) && isFiniteNumber(value.line) && isFiniteNumber(value.character) && value.line >= 0 && value.character >= 0
}

/** 判断值是否是合法 Range。 */
export function isRange(value: unknown): value is Range {
  if (!isRecord(value) || !isPosition(value.start) || !isPosition(value.end)) return false
  return (
    value.start.line < value.end.line ||
    (value.start.line === value.end.line && value.start.character <= value.end.character)
  )
}

/** 判断值是否是合法 Location。 */
export function isLocation(value: unknown): value is Location {
  return isRecord(value) && typeof value.uri === 'string' && isRange(value.range)
}

/** 判断值是否是合法 TextEdit。 */
export function isTextEdit(value: unknown): value is TextEdit {
  return isRecord(value) && isRange(value.range) && typeof value.newText === 'string'
}

/** 判断值是否是合法 WorkspaceEdit。 */
export function isWorkspaceEdit(value: unknown): value is WorkspaceEdit {
  if (!isRecord(value) || !Array.isArray(value.changes)) return false
  if (!value.changes.every((change) => isRecord(change) && typeof change.uri === 'string' && Array.isArray(change.edits) && change.edits.every(isTextEdit))) {
    return false
  }
  if (value.resourceOperations === undefined) return true
  if (!Array.isArray(value.resourceOperations)) return false
  return value.resourceOperations.every((operation) => {
    if (!isRecord(operation) || typeof operation.kind !== 'string') return false
    if (operation.kind === 'create' || operation.kind === 'delete') return typeof operation.uri === 'string'
    if (operation.kind === 'rename' || operation.kind === 'move') {
      return typeof operation.oldUri === 'string' && typeof operation.newUri === 'string'
    }
    return false
  })
}

/** 判断值是否是合法 ProviderDiagnostic。 */
export function isProviderDiagnostic(value: unknown): value is ProviderDiagnostic {
  if (!isRecord(value)) return false
  if (typeof value.uri !== 'string' || !isRange(value.range) || typeof value.message !== 'string') return false
  return value.severity === 'error' || value.severity === 'warning' || value.severity === 'information' || value.severity === 'hint'
}

/** 判断值是否是合法 CompletionItem。 */
export function isCompletionItem(value: unknown): value is CompletionItem {
  return isRecord(value) && typeof value.label === 'string'
}

/** 判断值是否是合法 Hover。 */
export function isHover(value: unknown): value is Hover {
  if (!isRecord(value) || !isRecord(value.contents)) return false
  const contents = value.contents
  return (contents.kind === 'plaintext' || contents.kind === 'markdown') && typeof contents.value === 'string'
}

/** 判断值是否是合法 DocumentSymbol。 */
export function isDocumentSymbol(value: unknown): value is DocumentSymbol {
  if (!isRecord(value)) return false
  if (typeof value.name !== 'string' || typeof value.kind !== 'string' || !isRange(value.range) || !isRange(value.selectionRange)) {
    return false
  }
  if (value.children === undefined) return true
  return Array.isArray(value.children) && value.children.every(isDocumentSymbol)
}

/** 判断值是否是合法 WorkspaceSymbol。 */
export function isWorkspaceSymbol(value: unknown): value is WorkspaceSymbol {
  return isRecord(value) && typeof value.name === 'string' && typeof value.kind === 'string' && isLocation(value.location)
}

/**
 * 层级条目的形状问题（第一处，人话）；合法时 undefined。
 *
 * 请求边界与响应守卫共用；`label` 用于拼出 `request.item.name …` 这类可读路径。
 */
export function hierarchyItemProblem(value: unknown, label = 'item'): string | undefined {
  if (!isRecord(value)) return `${label} must be an object`
  if (typeof value.name !== 'string' || value.name.trim() === '') return `${label}.name must be a non-empty string`
  if (typeof value.kind !== 'string' || value.kind.trim() === '') return `${label}.kind must be a non-empty string`
  if (value.detail !== undefined && typeof value.detail !== 'string') return `${label}.detail must be a string`
  if (typeof value.uri !== 'string' || value.uri.trim() === '') return `${label}.uri must be a non-empty string`
  if (!isRange(value.range)) return `${label}.range must be a valid range`
  if (!isRange(value.selectionRange)) return `${label}.selectionRange must be a valid range`
  return undefined
}

/** 判断值是否是合法 CallHierarchyItem。 */
export function isCallHierarchyItem(value: unknown): value is CallHierarchyItem {
  return hierarchyItemProblem(value) === undefined
}

/** 判断值是否是合法 TypeHierarchyItem。 */
export function isTypeHierarchyItem(value: unknown): value is TypeHierarchyItem {
  return hierarchyItemProblem(value) === undefined
}

/** 判断值是否是合法 CallHierarchyIncomingCall。 */
export function isCallHierarchyIncomingCall(value: unknown): value is CallHierarchyIncomingCall {
  return (
    isRecord(value) &&
    isCallHierarchyItem(value.from) &&
    Array.isArray(value.fromRanges) &&
    value.fromRanges.every(isRange)
  )
}

/** 判断值是否是合法 CallHierarchyOutgoingCall。 */
export function isCallHierarchyOutgoingCall(value: unknown): value is CallHierarchyOutgoingCall {
  return (
    isRecord(value) &&
    isCallHierarchyItem(value.to) &&
    Array.isArray(value.fromRanges) &&
    value.fromRanges.every(isRange)
  )
}

/** 判断值是否是合法 SignatureHelp。 */
export function isSignatureHelp(value: unknown): value is SignatureHelp {
  if (!isRecord(value) || !Array.isArray(value.signatures)) return false
  return value.signatures.every((signature) => isRecord(signature) && typeof signature.label === 'string')
}

/** 判断值是否是合法 CodeAction。 */
export function isCodeAction(value: unknown): value is CodeAction {
  if (!isRecord(value) || typeof value.title !== 'string') return false
  if (value.edit !== undefined && !isWorkspaceEdit(value.edit)) return false
  return true
}

/** 判断值是否是合法 DocumentHighlight。 */
export function isDocumentHighlight(value: unknown): value is DocumentHighlight {
  return isRecord(value) && isRange(value.range)
}

/** 判断值是否是合法 FoldingRange。 */
export function isFoldingRange(value: unknown): value is FoldingRange {
  return isRecord(value) && isFiniteNumber(value.startLine) && isFiniteNumber(value.endLine)
}

/** 判断值是否是合法 SelectionRange。 */
export function isSelectionRange(value: unknown): value is SelectionRange {
  if (!isRecord(value) || !isRange(value.range)) return false
  return value.parent === undefined || isSelectionRange(value.parent)
}

/** 判断值是否是合法 SemanticTokensLegend（两个字段都是字符串数组）。 */
export function isSemanticTokensLegend(value: unknown): value is SemanticTokensLegend {
  return (
    isRecord(value) &&
    Array.isArray(value.tokenTypes) &&
    value.tokenTypes.every((item) => typeof item === 'string') &&
    Array.isArray(value.tokenModifiers) &&
    value.tokenModifiers.every((item) => typeof item === 'string')
  )
}

/** 判断值是否是合法 SemanticTokens（可选 legend 出现时必须是合法 legend）。 */
export function isSemanticTokens(value: unknown): value is SemanticTokens {
  return (
    isRecord(value) &&
    Array.isArray(value.data) &&
    value.data.every(isFiniteNumber) &&
    (value.legend === undefined || isSemanticTokensLegend(value.legend))
  )
}

/** 判断值是否是合法 InlayHint。 */
export function isInlayHint(value: unknown): value is InlayHint {
  if (!isRecord(value) || !isPosition(value.position)) return false
  if (typeof value.label === 'string') return true
  return Array.isArray(value.label) && value.label.every((part) => isRecord(part) && typeof part.value === 'string')
}
