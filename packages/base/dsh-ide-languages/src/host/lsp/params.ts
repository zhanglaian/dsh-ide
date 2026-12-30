/**
 * v2 feature 请求 → LSP 请求参数（纯函数）。
 *
 * 入参已由 shared `validateFeatureRequest` 校验；这里只做字段改名/枚举编号映射与
 * URI 换域（已由会话把请求文档转成 LSP URI）。
 */
import type {
  CallHierarchyIncomingCallsRequest,
  CallHierarchyItem,
  CallHierarchyOutgoingCallsRequest,
  CodeActionRequest,
  CompletionRequest,
  DiagnosticsRequest,
  FeatureId,
  FormatRequest,
  FormattingOptions,
  InlayHintsRequest,
  Position,
  ProviderDiagnostic,
  Range,
  RangeFormatRequest,
  ReferencesRequest,
  RenameRequest,
  SelectionRangeRequest,
  SignatureHelpRequest,
  TextDocumentPositionRequest,
  TypeHierarchyItem,
  TypeHierarchySubtypesRequest,
  TypeHierarchySupertypesRequest,
  WorkspaceSymbolsRequest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { symbolKindToLsp } from './convert.js'
import { toLspUri } from './uri.js'

/** shared Position → LSP Position（0-based）。 */
export function positionToLsp(position: Position): { readonly line: number; readonly character: number } {
  return { line: position.line, character: position.character }
}

/** shared Range → LSP Range（0-based，半开区间）。 */
export function rangeToLsp(range: Range): { readonly start: { readonly line: number; readonly character: number }; readonly end: { readonly line: number; readonly character: number } } {
  return { start: positionToLsp(range.start), end: positionToLsp(range.end) }
}

/** shared FormattingOptions → LSP FormattingOptions（保留全部五个字段）。 */
export function formattingOptionsToLsp(options: FormattingOptions): Record<string, unknown> {
  return {
    tabSize: options.tabSize,
    insertSpaces: options.insertSpaces,
    ...(options.trimTrailingWhitespace === undefined ? {} : { trimTrailingWhitespace: options.trimTrailingWhitespace }),
    ...(options.insertFinalNewline === undefined ? {} : { insertFinalNewline: options.insertFinalNewline }),
    ...(options.trimFinalNewlines === undefined ? {} : { trimFinalNewlines: options.trimFinalNewlines }),
  }
}

const SEVERITY_NUMBER: Readonly<Record<ProviderDiagnostic['severity'], number>> = Object.freeze({
  error: 1,
  warning: 2,
  information: 3,
  hint: 4,
})

const TAG_NUMBER: Readonly<Record<string, number>> = Object.freeze({ unnecessary: 1, deprecated: 2 })

/** shared ProviderDiagnostic → LSP Diagnostic（回传给 codeAction 的 context；不含 uri/providerId）。 */
export function providerDiagnosticToLsp(diagnostic: ProviderDiagnostic, root: string): Record<string, unknown> {
  const related = diagnostic.related
    ?.filter((item) => item.location.uri !== '')
    .map((item) => ({
      location: { uri: toLspUri(root, item.location.uri), range: rangeToLsp(item.location.range) },
      message: item.message,
    }))
  const tags = diagnostic.tags?.map((tag) => TAG_NUMBER[tag]).filter((value): value is number => value !== undefined)
  return {
    range: rangeToLsp(diagnostic.range),
    severity: SEVERITY_NUMBER[diagnostic.severity] ?? 1,
    ...(diagnostic.code === undefined ? {} : { code: diagnostic.code }),
    ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
    message: diagnostic.message,
    ...(related === undefined || related.length === 0 ? {} : { relatedInformation: related }),
    ...(tags === undefined || tags.length === 0 ? {} : { tags }),
  }
}

/** 构造 feature 请求参数所需的选项。 */
export interface BuildFeatureParamsOptions {
  /** 请求文档的 LSP URI（有文档的 feature 必填；workspaceSymbols 不需要）。 */
  readonly lspUri?: string | undefined
  /** 工作区根（把 diagnostic.related 的工作区相对 URI 转成 LSP URI）。 */
  readonly root: string
}

/**
 * shared 层级条目 → LSP `CallHierarchyItem` / `TypeHierarchyItem`（回传给 server）。
 *
 * - `uri` 经 `toLspUri` 换回 `file://`（已是带 scheme 的 URI / root 外 URI 原样保留）；
 * - `kind` 字符串经 {@link symbolKindToLsp} 还原数字 SymbolKind；
 * - `data` / `detail` 原样带回（服务端靠 data 解析条目，不能丢）。
 *
 * kind 无法映射（例如服务端返回时缺失被归一为 `unknown` 的条目、或客户端伪造）时抛
 * 可读 Error，由会话归一为 `invalid-request`。
 */
export function hierarchyItemToLsp(item: CallHierarchyItem | TypeHierarchyItem, root: string): Record<string, unknown> {
  const kind = symbolKindToLsp(item.kind)
  if (kind === undefined) {
    throw new Error(`hierarchy item kind "${item.kind}" cannot be mapped to an LSP SymbolKind`)
  }
  return {
    name: item.name,
    kind,
    ...(item.detail === undefined ? {} : { detail: item.detail }),
    uri: toLspUri(root, item.uri),
    range: rangeToLsp(item.range),
    selectionRange: rangeToLsp(item.selectionRange),
    ...(item.data === undefined ? {} : { data: item.data }),
  }
}

/**
 * 按 feature 构造 LSP 请求参数。
 *
 * 各 feature 的方法名见 `FEATURE_LSP_METHODS`；这里只产 params。
 */
export function buildFeatureParams(feature: FeatureId, request: unknown, options: BuildFeatureParamsOptions): unknown {
  const lspUri = options.lspUri
  const document = (): { readonly textDocument: { readonly uri: string } } => {
    if (lspUri === undefined) throw new Error(`feature "${String(feature)}" requires a document URI`)
    return { textDocument: { uri: lspUri } }
  }
  const positionOf = (raw: TextDocumentPositionRequest): { readonly textDocument: { readonly uri: string }; readonly position: { readonly line: number; readonly character: number } } => ({
    ...document(),
    position: positionToLsp(raw.position),
  })

  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'hover':
    case 'documentHighlight':
      return positionOf(request as TextDocumentPositionRequest)
    case 'references': {
      const raw = request as ReferencesRequest
      return {
        ...positionOf(raw),
        // LSP 要求显式 includeDeclaration；shared 请求里可选，默认包含声明。
        context: { includeDeclaration: raw.context?.includeDeclaration ?? true },
      }
    }
    case 'completion': {
      const raw = request as CompletionRequest
      const context = raw.context
      return {
        ...positionOf(raw),
        ...(context === undefined
          ? {}
          : {
              context: {
                triggerKind:
                  context.triggerKind === 'triggerCharacter' ? 2 : context.triggerKind === 'incomplete' ? 3 : 1,
                ...(context.triggerCharacter === undefined ? {} : { triggerCharacter: context.triggerCharacter }),
              },
            }),
      }
    }
    case 'signatureHelp': {
      const raw = request as SignatureHelpRequest
      const context = raw.context
      return {
        ...positionOf(raw),
        ...(context === undefined
          ? {}
          : {
              context: {
                triggerKind:
                  context.triggerKind === 'triggerCharacter' ? 2 : context.triggerKind === 'contentChange' ? 3 : 1,
                ...(context.triggerCharacter === undefined ? {} : { triggerCharacter: context.triggerCharacter }),
                isRetrigger: context.isRetrigger === true,
              },
            }),
      }
    }
    case 'documentSymbols':
    case 'foldingRange':
    case 'semanticTokens':
      return document()
    case 'workspaceSymbols':
      return { query: (request as WorkspaceSymbolsRequest).query }
    case 'rename': {
      const raw = request as RenameRequest
      return { ...positionOf(raw), newName: raw.newName }
    }
    case 'formatting': {
      const raw = request as FormatRequest
      return { ...document(), options: formattingOptionsToLsp(raw.options) }
    }
    case 'rangeFormatting': {
      const raw = request as RangeFormatRequest
      return { ...document(), range: rangeToLsp(raw.range), options: formattingOptionsToLsp(raw.options) }
    }
    case 'codeActions': {
      const raw = request as CodeActionRequest
      return {
        ...document(),
        range: rangeToLsp(raw.range),
        context: {
          diagnostics: raw.context.diagnostics.map((diagnostic) => providerDiagnosticToLsp(diagnostic, options.root)),
          ...(raw.context.only === undefined ? {} : { only: [...raw.context.only] }),
          triggerKind: raw.context.triggerKind === 'automatic' ? 2 : 1,
        },
      }
    }
    case 'diagnostics':
      return document()
    case 'selectionRange': {
      const raw = request as SelectionRangeRequest
      return { ...document(), positions: raw.positions.map((position) => positionToLsp(position)) }
    }
    case 'inlayHints': {
      const raw = request as InlayHintsRequest
      return { ...document(), range: rangeToLsp(raw.range) }
    }
    case 'callHierarchyPrepare':
    case 'typeHierarchyPrepare':
      return positionOf(request as TextDocumentPositionRequest)
    case 'callHierarchyIncomingCalls': {
      const raw = request as CallHierarchyIncomingCallsRequest
      return { item: hierarchyItemToLsp(raw.item, options.root) }
    }
    case 'callHierarchyOutgoingCalls': {
      const raw = request as CallHierarchyOutgoingCallsRequest
      return { item: hierarchyItemToLsp(raw.item, options.root) }
    }
    case 'typeHierarchySupertypes': {
      const raw = request as TypeHierarchySupertypesRequest
      return { item: hierarchyItemToLsp(raw.item, options.root) }
    }
    case 'typeHierarchySubtypes': {
      const raw = request as TypeHierarchySubtypesRequest
      return { item: hierarchyItemToLsp(raw.item, options.root) }
    }
  }
}
