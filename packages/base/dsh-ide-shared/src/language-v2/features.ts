/**
 * Language Platform v2 —— Feature Catalog v1（ADR-0035）。
 *
 * Feature 是语言能力的唯一名字；每个 feature 绑定请求/响应 DTO、选择策略、允许的
 * provider 角色、消费者、取消规则、稳定错误码与聚合去重键。目录版本由 manifest 的
 * `minPlatformVersion` 校验；破坏性语义变化发布新版本或新 id。
 */
import type { FeatureId, ProviderRole } from './ids.js'
import type {
  CallHierarchyIncomingCall,
  CallHierarchyIncomingCallsRequest,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CallHierarchyOutgoingCallsRequest,
  CallHierarchyPrepareRequest,
  CodeAction,
  CodeActionRequest,
  CompletionItem,
  CompletionList,
  CompletionRequest,
  DiagnosticsRequest,
  DocumentHighlight,
  DocumentSymbol,
  FoldingRange,
  FormatRequest,
  Hover,
  InlayHint,
  InlayHintsRequest,
  Location,
  ProviderDiagnostic,
  RangeFormatRequest,
  ReferencesRequest,
  RenameRequest,
  SelectionRange,
  SelectionRangeRequest,
  SemanticTokens,
  SignatureHelp,
  SignatureHelpRequest,
  TextDocumentPositionRequest,
  TextDocumentRequest,
  TextEdit,
  TypeHierarchyItem,
  TypeHierarchyPrepareRequest,
  TypeHierarchySubtypesRequest,
  TypeHierarchySupertypesRequest,
  WorkspaceEdit,
  WorkspaceSymbol,
  WorkspaceSymbolsRequest,
} from './dto.js'
import {
  hierarchyItemProblem,
  isCallHierarchyIncomingCall,
  isCallHierarchyItem,
  isCallHierarchyOutgoingCall,
  isCodeAction,
  isCompletionItem,
  isDocumentHighlight,
  isDocumentSymbol,
  isFoldingRange,
  isHover,
  isInlayHint,
  isLocation,
  isPosition,
  isProviderDiagnostic,
  isRange,
  isRecord,
  isSelectionRange,
  isSemanticTokens,
  isSignatureHelp,
  isTextEdit,
  isTypeHierarchyItem,
  isWorkspaceEdit,
  isWorkspaceSymbol,
} from './dto.js'

/** 每个 feature 的请求/响应 DTO（编译期绑定）。 */
export interface FeatureMap {
  definition: { readonly request: TextDocumentPositionRequest; readonly response: readonly Location[] }
  declaration: { readonly request: TextDocumentPositionRequest; readonly response: readonly Location[] }
  typeDefinition: { readonly request: TextDocumentPositionRequest; readonly response: readonly Location[] }
  implementation: { readonly request: TextDocumentPositionRequest; readonly response: readonly Location[] }
  references: { readonly request: ReferencesRequest; readonly response: readonly Location[] }
  hover: { readonly request: TextDocumentPositionRequest; readonly response: Hover | null }
  completion: { readonly request: CompletionRequest; readonly response: CompletionList }
  documentSymbols: { readonly request: TextDocumentRequest; readonly response: readonly DocumentSymbol[] }
  workspaceSymbols: { readonly request: WorkspaceSymbolsRequest; readonly response: readonly WorkspaceSymbol[] }
  signatureHelp: { readonly request: SignatureHelpRequest; readonly response: SignatureHelp | null }
  rename: { readonly request: RenameRequest; readonly response: WorkspaceEdit | null }
  formatting: { readonly request: FormatRequest; readonly response: readonly TextEdit[] }
  rangeFormatting: { readonly request: RangeFormatRequest; readonly response: readonly TextEdit[] }
  codeActions: { readonly request: CodeActionRequest; readonly response: readonly CodeAction[] }
  diagnostics: { readonly request: DiagnosticsRequest; readonly response: readonly ProviderDiagnostic[] }
  documentHighlight: { readonly request: TextDocumentPositionRequest; readonly response: readonly DocumentHighlight[] }
  foldingRange: { readonly request: TextDocumentRequest; readonly response: readonly FoldingRange[] }
  selectionRange: { readonly request: SelectionRangeRequest; readonly response: readonly SelectionRange[] }
  semanticTokens: { readonly request: TextDocumentRequest; readonly response: SemanticTokens }
  inlayHints: { readonly request: InlayHintsRequest; readonly response: readonly InlayHint[] }
  callHierarchyPrepare: { readonly request: CallHierarchyPrepareRequest; readonly response: readonly CallHierarchyItem[] }
  callHierarchyIncomingCalls: {
    readonly request: CallHierarchyIncomingCallsRequest
    readonly response: readonly CallHierarchyIncomingCall[]
  }
  callHierarchyOutgoingCalls: {
    readonly request: CallHierarchyOutgoingCallsRequest
    readonly response: readonly CallHierarchyOutgoingCall[]
  }
  typeHierarchyPrepare: { readonly request: TypeHierarchyPrepareRequest; readonly response: readonly TypeHierarchyItem[] }
  typeHierarchySupertypes: {
    readonly request: TypeHierarchySupertypesRequest
    readonly response: readonly TypeHierarchyItem[]
  }
  typeHierarchySubtypes: {
    readonly request: TypeHierarchySubtypesRequest
    readonly response: readonly TypeHierarchyItem[]
  }
}

/** 某个 feature 的请求 DTO。 */
export type FeatureRequest<K extends FeatureId> = FeatureMap[K]['request']

/** 某个 feature 的响应 DTO。 */
export type FeatureResponse<K extends FeatureId> = FeatureMap[K]['response']

/** 选择策略：单一主来源 / 全部候选聚合。 */
export type FeatureStrategy = 'primary' | 'aggregate'

/** feature 的消费者（UI / Agent 面）。 */
export type FeatureConsumer = 'editor' | 'navigation' | 'problems' | 'panel' | 'agent'

/** 一个 feature 的目录定义。 */
export interface FeatureDefinition<Req = unknown, Res = unknown> {
  readonly id: FeatureId
  readonly version: number
  readonly strategy: FeatureStrategy
  readonly providerRoles: readonly ProviderRole[]
  readonly consumers: readonly FeatureConsumer[]
  readonly cancellation: 'required' | 'optional'
  readonly errorCodes: readonly string[]
  readonly dedupe?: (items: Res) => readonly unknown[]
}

/** 目录版本（manifest 的 minPlatformVersion 与 feature 版本协商用）。 */
export const FEATURE_CATALOG_VERSION = 1

/** 全部 feature id（顺序即目录顺序）。 */
export const FEATURE_IDS: readonly FeatureId[] = Object.freeze([
  'definition',
  'declaration',
  'typeDefinition',
  'implementation',
  'references',
  'hover',
  'completion',
  'documentSymbols',
  'workspaceSymbols',
  'signatureHelp',
  'rename',
  'formatting',
  'rangeFormatting',
  'codeActions',
  'diagnostics',
  'documentHighlight',
  'foldingRange',
  'selectionRange',
  'semanticTokens',
  'inlayHints',
  'callHierarchyPrepare',
  'callHierarchyIncomingCalls',
  'callHierarchyOutgoingCalls',
  'typeHierarchyPrepare',
  'typeHierarchySupertypes',
  'typeHierarchySubtypes',
])

/** 所有 feature 共用的稳定错误码（角色可追加自己的 code）。 */
export const FEATURE_ERROR_CODES: readonly string[] = Object.freeze([
  'unsupported',
  'cancelled',
  'timeout',
  'provider-failed',
  'invalid-request',
  'invalid-response',
])

/** 诊断去重键：provider/URI/range/code/message 精确重复才去重，不跨来源误删。 */
export function diagnosticDedupeKey(diagnostic: ProviderDiagnostic): string {
  const { start, end } = diagnostic.range
  return JSON.stringify([
    diagnostic.providerId ?? '',
    diagnostic.uri,
    start.line,
    start.character,
    end.line,
    end.character,
    diagnostic.code ?? '',
    diagnostic.message,
  ])
}

/** 按精确重复键去重诊断（保留首次出现顺序）。 */
export function dedupeDiagnostics(items: readonly ProviderDiagnostic[]): readonly ProviderDiagnostic[] {
  const seen = new Set<string>()
  const out: ProviderDiagnostic[] = []
  for (const item of items) {
    const key = diagnosticDedupeKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** 代码动作去重键：来源 + 标题 + kind + 命令 + 编辑内容。 */
export function codeActionDedupeKey(action: CodeAction): string {
  return JSON.stringify([
    action.providerId ?? '',
    action.title,
    action.kind ?? '',
    action.command?.command ?? '',
    action.edit ?? null,
    action.data ?? null,
  ])
}

/** 按精确重复键去重代码动作（保留首次出现顺序）。 */
export function dedupeCodeActions(items: readonly CodeAction[]): readonly CodeAction[] {
  const seen = new Set<string>()
  const out: CodeAction[] = []
  for (const item of items) {
    const key = codeActionDedupeKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** 目录类型：每个 feature id 绑定自己的 Req/Res。 */
export type FeatureCatalog = {
  readonly [K in FeatureId]: FeatureDefinition<FeatureRequest<K>, FeatureResponse<K>>
}

const NAVIGATION_ROLES: readonly ProviderRole[] = Object.freeze(['language-server', 'native-semantic'])
const FORMAT_ROLES: readonly ProviderRole[] = Object.freeze(['language-server', 'formatter'])
const AGGREGATE_ACTION_ROLES: readonly ProviderRole[] = Object.freeze(['language-server', 'linter', 'native-semantic'])
const DIAGNOSTIC_ROLES: readonly ProviderRole[] = Object.freeze(['language-server', 'linter'])

function primary<K extends FeatureId>(
  id: K,
  providerRoles: readonly ProviderRole[],
  consumers: readonly FeatureConsumer[],
): FeatureDefinition<FeatureRequest<K>, FeatureResponse<K>> {
  return Object.freeze({
    id,
    version: 1,
    strategy: 'primary',
    providerRoles,
    consumers,
    cancellation: 'required',
    errorCodes: FEATURE_ERROR_CODES,
  })
}

/** Feature Catalog v1（26 个 feature，全部 version=1）。 */
export const FEATURE_CATALOG: FeatureCatalog = Object.freeze({
  definition: primary('definition', NAVIGATION_ROLES, ['navigation', 'editor']),
  declaration: primary('declaration', NAVIGATION_ROLES, ['navigation', 'editor']),
  typeDefinition: primary('typeDefinition', NAVIGATION_ROLES, ['navigation', 'editor']),
  implementation: primary('implementation', NAVIGATION_ROLES, ['navigation', 'editor']),
  references: primary('references', NAVIGATION_ROLES, ['navigation', 'editor']),
  hover: primary('hover', NAVIGATION_ROLES, ['editor', 'navigation']),
  completion: primary('completion', NAVIGATION_ROLES, ['editor']),
  documentSymbols: primary('documentSymbols', NAVIGATION_ROLES, ['navigation', 'editor']),
  workspaceSymbols: primary('workspaceSymbols', NAVIGATION_ROLES, ['navigation', 'editor']),
  signatureHelp: primary('signatureHelp', NAVIGATION_ROLES, ['editor']),
  rename: primary('rename', NAVIGATION_ROLES, ['editor']),
  formatting: primary('formatting', FORMAT_ROLES, ['editor']),
  rangeFormatting: primary('rangeFormatting', FORMAT_ROLES, ['editor']),
  codeActions: Object.freeze({
    id: 'codeActions',
    version: 1,
    strategy: 'aggregate',
    providerRoles: AGGREGATE_ACTION_ROLES,
    consumers: Object.freeze(['editor'] as const),
    cancellation: 'required',
    errorCodes: FEATURE_ERROR_CODES,
    dedupe: (items: readonly CodeAction[]) => dedupeCodeActions(items),
  }),
  diagnostics: Object.freeze({
    id: 'diagnostics',
    version: 1,
    strategy: 'aggregate',
    providerRoles: DIAGNOSTIC_ROLES,
    consumers: Object.freeze(['problems', 'editor'] as const),
    cancellation: 'required',
    errorCodes: FEATURE_ERROR_CODES,
    dedupe: (items: readonly ProviderDiagnostic[]) => dedupeDiagnostics(items),
  }),
  documentHighlight: primary('documentHighlight', NAVIGATION_ROLES, ['editor']),
  foldingRange: primary('foldingRange', NAVIGATION_ROLES, ['editor']),
  selectionRange: primary('selectionRange', NAVIGATION_ROLES, ['editor']),
  semanticTokens: primary('semanticTokens', NAVIGATION_ROLES, ['editor']),
  inlayHints: primary('inlayHints', NAVIGATION_ROLES, ['editor']),
  callHierarchyPrepare: primary('callHierarchyPrepare', NAVIGATION_ROLES, ['navigation', 'panel']),
  callHierarchyIncomingCalls: primary('callHierarchyIncomingCalls', NAVIGATION_ROLES, ['navigation', 'panel']),
  callHierarchyOutgoingCalls: primary('callHierarchyOutgoingCalls', NAVIGATION_ROLES, ['navigation', 'panel']),
  typeHierarchyPrepare: primary('typeHierarchyPrepare', NAVIGATION_ROLES, ['navigation', 'panel']),
  typeHierarchySupertypes: primary('typeHierarchySupertypes', NAVIGATION_ROLES, ['navigation', 'panel']),
  typeHierarchySubtypes: primary('typeHierarchySubtypes', NAVIGATION_ROLES, ['navigation', 'panel']),
})

/** 判断值是否是已知 feature id。 */
export function isFeatureId(value: unknown): value is FeatureId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FEATURE_CATALOG, value)
}

/**
 * 取一个 feature 的目录定义。
 *
 * @param id - feature id。
 * @param version - 期望版本；省略 = 当前目录版本。
 * @returns 定义；未知 id 或版本不匹配时 undefined。
 */
export function featureDefinition<K extends FeatureId>(
  id: K,
  version?: number,
): FeatureDefinition<FeatureRequest<K>, FeatureResponse<K>> | undefined
export function featureDefinition(id: string, version?: number): FeatureDefinition<unknown, unknown> | undefined
export function featureDefinition(id: string, version?: number): FeatureDefinition<unknown, unknown> | undefined {
  if (!isFeatureId(id)) return undefined
  const definition = FEATURE_CATALOG[id] as unknown as FeatureDefinition<unknown, unknown>
  if (version !== undefined && definition.version !== version) return undefined
  return definition
}

/** 判断 provider 声明的 feature 引用是否被目录接受（id 已知且版本匹配）。 */
export function featureRefProblem(ref: { readonly id: string; readonly version: number }): string | undefined {
  if (!isFeatureId(ref.id)) return `unknown feature "${ref.id}"`
  const definition = FEATURE_CATALOG[ref.id]
  if (ref.version !== definition.version) {
    return `feature "${ref.id}" version ${String(ref.version)} is not supported (catalog version ${String(definition.version)})`
  }
  return undefined
}

function arrayOf(value: unknown, check: (item: unknown) => boolean, label: string): string | undefined {
  if (!Array.isArray(value)) return `${label} must be an array`
  for (let index = 0; index < value.length; index += 1) {
    if (!check(value[index])) return `${label}[${String(index)}] has an invalid shape`
  }
  return undefined
}

function positionRequest(value: unknown): string | undefined {
  if (!isRecord(value)) return 'request must be an object'
  if (typeof value.uri !== 'string' || value.uri.trim() === '') return 'request.uri must be a non-empty string'
  if (!isPosition(value.position)) return 'request.position must be a valid position'
  return undefined
}

function documentRequest(value: unknown): string | undefined {
  if (!isRecord(value)) return 'request must be an object'
  if (typeof value.uri !== 'string' || value.uri.trim() === '') return 'request.uri must be a non-empty string'
  return undefined
}

function formattingOptionsProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'request.options must be an object'
  if (typeof value.tabSize !== 'number' || !Number.isFinite(value.tabSize) || value.tabSize < 0) {
    return 'request.options.tabSize must be a non-negative number'
  }
  if (typeof value.insertSpaces !== 'boolean') return 'request.options.insertSpaces must be a boolean'
  return undefined
}

function hierarchyItemRequestProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return 'request must be an object'
  return hierarchyItemProblem(value.item, 'request.item')
}

/**
 * 校验 feature 请求的运行时形状（边界校验；与 FeatureMap 配套）。
 *
 * @returns 第一处问题的人话；合法时 undefined。
 */
export function validateFeatureRequest(feature: FeatureId, version: number, value: unknown): string | undefined {
  const definition = featureDefinition(feature, version)
  if (definition === undefined) return `feature "${feature}" version ${String(version)} is not in the catalog`
  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'hover':
    case 'documentHighlight':
      return positionRequest(value)
    case 'references': {
      const problem = positionRequest(value)
      if (problem !== undefined) return problem
      const context = (value as Record<string, unknown>).context
      if (context !== undefined && (!isRecord(context) || (context.includeDeclaration !== undefined && typeof context.includeDeclaration !== 'boolean'))) {
        return 'request.context.includeDeclaration must be a boolean'
      }
      return undefined
    }
    case 'completion': {
      const problem = positionRequest(value)
      if (problem !== undefined) return problem
      const context = (value as Record<string, unknown>).context
      if (context !== undefined && !isRecord(context)) return 'request.context must be an object'
      return undefined
    }
    case 'signatureHelp': {
      const problem = positionRequest(value)
      if (problem !== undefined) return problem
      const context = (value as Record<string, unknown>).context
      if (context !== undefined && !isRecord(context)) return 'request.context must be an object'
      return undefined
    }
    case 'documentSymbols':
    case 'foldingRange':
    case 'semanticTokens':
      return documentRequest(value)
    case 'workspaceSymbols': {
      if (!isRecord(value) || typeof value.query !== 'string') return 'request.query must be a string'
      return undefined
    }
    case 'rename': {
      const problem = positionRequest(value)
      if (problem !== undefined) return problem
      if (typeof (value as Record<string, unknown>).newName !== 'string') return 'request.newName must be a string'
      return undefined
    }
    case 'formatting': {
      const problem = documentRequest(value)
      if (problem !== undefined) return problem
      return formattingOptionsProblem((value as Record<string, unknown>).options)
    }
    case 'rangeFormatting': {
      const problem = documentRequest(value)
      if (problem !== undefined) return problem
      if (!isRange((value as Record<string, unknown>).range)) return 'request.range must be a valid range'
      return formattingOptionsProblem((value as Record<string, unknown>).options)
    }
    case 'codeActions': {
      const problem = documentRequest(value)
      if (problem !== undefined) return problem
      const record = value as Record<string, unknown>
      if (!isRange(record.range)) return 'request.range must be a valid range'
      if (!isRecord(record.context) || !Array.isArray(record.context.diagnostics)) {
        return 'request.context.diagnostics must be an array'
      }
      if (record.resolve !== undefined) {
        if (!isRecord(record.resolve) || typeof record.resolve.title !== 'string' || record.resolve.title === '') {
          return 'request.resolve must be a code action with a title'
        }
      }
      return undefined
    }
    case 'diagnostics': {
      const problem = documentRequest(value)
      if (problem !== undefined) return problem
      const versionValue = (value as Record<string, unknown>).version
      if (versionValue !== undefined && (typeof versionValue !== 'number' || !Number.isFinite(versionValue))) {
        return 'request.version must be a finite number'
      }
      return undefined
    }
    case 'selectionRange': {
      const problem = documentRequest(value)
      if (problem !== undefined) return problem
      const positions = (value as Record<string, unknown>).positions
      return arrayOf(positions, isPosition, 'request.positions')
    }
    case 'inlayHints': {
      const problem = documentRequest(value)
      if (problem !== undefined) return problem
      if (!isRange((value as Record<string, unknown>).range)) return 'request.range must be a valid range'
      return undefined
    }
    case 'callHierarchyPrepare':
    case 'typeHierarchyPrepare':
      return positionRequest(value)
    case 'callHierarchyIncomingCalls':
    case 'callHierarchyOutgoingCalls':
    case 'typeHierarchySupertypes':
    case 'typeHierarchySubtypes':
      return hierarchyItemRequestProblem(value)
  }
}

/**
 * 校验 feature 响应的运行时形状（边界校验；与 FeatureMap 配套）。
 *
 * @returns 第一处问题的人话；合法时 undefined。
 */
export function validateFeatureResponse(feature: FeatureId, version: number, value: unknown): string | undefined {
  const definition = featureDefinition(feature, version)
  if (definition === undefined) return `feature "${feature}" version ${String(version)} is not in the catalog`
  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'references':
      return arrayOf(value, isLocation, 'response')
    case 'hover':
      if (value === null) return undefined
      return isHover(value) ? undefined : 'response must be null or a hover'
    case 'completion': {
      if (!isRecord(value) || typeof value.isIncomplete !== 'boolean') return 'response must be a completion list'
      return arrayOf(value.items, isCompletionItem, 'response.items')
    }
    case 'documentSymbols':
      return arrayOf(value, isDocumentSymbol, 'response')
    case 'workspaceSymbols':
      return arrayOf(value, isWorkspaceSymbol, 'response')
    case 'signatureHelp':
      if (value === null) return undefined
      return isSignatureHelp(value) ? undefined : 'response must be null or signature help'
    case 'rename':
      if (value === null) return undefined
      return isWorkspaceEdit(value) ? undefined : 'response must be null or a workspace edit'
    case 'formatting':
    case 'rangeFormatting':
      return arrayOf(value, isTextEdit, 'response')
    case 'codeActions':
      return arrayOf(value, isCodeAction, 'response')
    case 'diagnostics':
      return arrayOf(value, isProviderDiagnostic, 'response')
    case 'documentHighlight':
      return arrayOf(value, isDocumentHighlight, 'response')
    case 'foldingRange':
      return arrayOf(value, isFoldingRange, 'response')
    case 'selectionRange':
      return arrayOf(value, isSelectionRange, 'response')
    case 'semanticTokens':
      return isSemanticTokens(value) ? undefined : 'response must be semantic tokens'
    case 'inlayHints':
      return arrayOf(value, isInlayHint, 'response')
    case 'callHierarchyPrepare':
      return arrayOf(value, isCallHierarchyItem, 'response')
    case 'callHierarchyIncomingCalls':
      return arrayOf(value, isCallHierarchyIncomingCall, 'response')
    case 'callHierarchyOutgoingCalls':
      return arrayOf(value, isCallHierarchyOutgoingCall, 'response')
    case 'typeHierarchyPrepare':
    case 'typeHierarchySupertypes':
    case 'typeHierarchySubtypes':
      return arrayOf(value, isTypeHierarchyItem, 'response')
  }
}

/** 按目录定义对聚合结果去重（primary 原样返回）。 */
export function dedupeFeatureResponse<K extends FeatureId>(
  feature: K,
  version: number,
  items: FeatureResponse<K>,
): readonly unknown[] {
  const definition = featureDefinition(feature, version)
  if (definition === undefined || definition.dedupe === undefined) {
    return Array.isArray(items) ? (items as readonly unknown[]) : [items]
  }
  return definition.dedupe(items as never)
}

/** 补全项数组的便捷类型守卫（供 provider 实现与测试复用）。 */
export function isCompletionList(value: unknown): value is CompletionList {
  return isRecord(value) && typeof value.isIncomplete === 'boolean' && Array.isArray(value.items) && value.items.every(isCompletionItem)
}
