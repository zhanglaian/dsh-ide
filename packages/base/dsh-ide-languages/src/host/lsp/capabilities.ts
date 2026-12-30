/**
 * LSP 能力映射（26 个 v2 feature ↔ 服务端 `initialize.result.capabilities` 字段 / LSP 方法）。
 *
 * 有效能力口径（与 v1 同精神，但覆盖 v2 全部 20 个 feature）：
 * `effective = provider.features ∩ 服务端握手事实`，按 provider 声明顺序保留 `{id, version}`。
 *
 * - 握手字段存在且不是 `undefined` / `null` / `false` 即算支持（boolean 或 options 对象都算）；
 * - `diagnostics` 没有 push 能力位：本引擎始终监听 `textDocument/publishDiagnostics`，
 *   所以「pull 支持（`diagnosticProvider`）或 push 监听」都算支持；只有两者都不存在才算
 *   `unsupported`（见 {@link diagnosticsSupportMode}）；
 * - `declaration` / `implementation` 不做 v1 的 definition 回退：v2 按声明 ∩ 事实严格收窄。
 */
import type { FeatureId, FeatureRef, SemanticTokensLegend } from '@zhangzhian/dsh-ide-shared/language-v2'

/** feature → 服务端 `capabilities` 字段（diagnostics 走 pull/push 二选一，故为 undefined）。 */
export const FEATURE_SERVER_CAPABILITY_KEYS: Readonly<Record<FeatureId, string | undefined>> = Object.freeze({
  definition: 'definitionProvider',
  declaration: 'declarationProvider',
  typeDefinition: 'typeDefinitionProvider',
  implementation: 'implementationProvider',
  references: 'referencesProvider',
  hover: 'hoverProvider',
  completion: 'completionProvider',
  documentSymbols: 'documentSymbolProvider',
  workspaceSymbols: 'workspaceSymbolProvider',
  signatureHelp: 'signatureHelpProvider',
  rename: 'renameProvider',
  formatting: 'documentFormattingProvider',
  rangeFormatting: 'documentRangeFormattingProvider',
  codeActions: 'codeActionProvider',
  diagnostics: undefined,
  documentHighlight: 'documentHighlightProvider',
  foldingRange: 'foldingRangeProvider',
  selectionRange: 'selectionRangeProvider',
  semanticTokens: 'semanticTokensProvider',
  inlayHints: 'inlayHintProvider',
  // 调用/类型层次共用服务端能力位：provider 只声明 prepare 或只声明 incoming 时同样按
  // 该能力位收窄（manifest 声明 ∩ 握手；哪几个 feature 可用仍由 provider 自己声明的
  // features 决定）。
  callHierarchyPrepare: 'callHierarchyProvider',
  callHierarchyIncomingCalls: 'callHierarchyProvider',
  callHierarchyOutgoingCalls: 'callHierarchyProvider',
  typeHierarchyPrepare: 'typeHierarchyProvider',
  typeHierarchySupertypes: 'typeHierarchyProvider',
  typeHierarchySubtypes: 'typeHierarchyProvider',
})

/** feature → LSP 请求方法名（diagnostics 为 pull 方法；push 模式不发请求）。 */
export const FEATURE_LSP_METHODS: Readonly<Record<FeatureId, string>> = Object.freeze({
  definition: 'textDocument/definition',
  declaration: 'textDocument/declaration',
  typeDefinition: 'textDocument/typeDefinition',
  implementation: 'textDocument/implementation',
  references: 'textDocument/references',
  hover: 'textDocument/hover',
  completion: 'textDocument/completion',
  documentSymbols: 'textDocument/documentSymbol',
  workspaceSymbols: 'workspace/symbol',
  signatureHelp: 'textDocument/signatureHelp',
  rename: 'textDocument/rename',
  formatting: 'textDocument/formatting',
  rangeFormatting: 'textDocument/rangeFormatting',
  codeActions: 'textDocument/codeAction',
  diagnostics: 'textDocument/diagnostic',
  documentHighlight: 'textDocument/documentHighlight',
  foldingRange: 'textDocument/foldingRange',
  selectionRange: 'textDocument/selectionRange',
  semanticTokens: 'textDocument/semanticTokens/full',
  inlayHints: 'textDocument/inlayHint',
  callHierarchyPrepare: 'textDocument/prepareCallHierarchy',
  callHierarchyIncomingCalls: 'callHierarchy/incomingCalls',
  callHierarchyOutgoingCalls: 'callHierarchy/outgoingCalls',
  typeHierarchyPrepare: 'textDocument/prepareTypeHierarchy',
  typeHierarchySupertypes: 'typeHierarchy/supertypes',
  typeHierarchySubtypes: 'typeHierarchy/subtypes',
})

/** 服务端 capabilities 对象上某字段是否为「支持」（存在且非 null/false）。 */
export function hasServerCapability(serverCapabilities: unknown, key: string): boolean {
  if (typeof serverCapabilities !== 'object' || serverCapabilities === null || Array.isArray(serverCapabilities)) {
    return false
  }
  const value = (serverCapabilities as Record<string, unknown>)[key]
  return value !== undefined && value !== null && value !== false
}

/**
 * 单个 feature 在服务端握手事实下是否可用。
 *
 * @param feature - v2 feature id。
 * @param serverCapabilities - `initialize.result.capabilities`（不可信）。
 * @param options.publishDiagnostics - 本会话是否监听 `textDocument/publishDiagnostics`
 *   （引擎会话恒为 true；纯函数默认 false 便于单测三态）。
 */
export function serverSupportsFeature(
  feature: FeatureId,
  serverCapabilities: unknown,
  options: { readonly publishDiagnostics?: boolean } = {},
): boolean {
  if (feature === 'diagnostics') {
    return hasServerCapability(serverCapabilities, 'diagnosticProvider') || options.publishDiagnostics === true
  }
  const key = FEATURE_SERVER_CAPABILITY_KEYS[feature]
  if (key === undefined) return false
  return hasServerCapability(serverCapabilities, key)
}

/** diagnostics 的提供方式：pull（`diagnosticProvider`）/ push（publishDiagnostics 监听）/ 都不支持。 */
export function diagnosticsSupportMode(
  serverCapabilities: unknown,
  publishDiagnostics: boolean,
): 'pull' | 'push' | 'unsupported' {
  if (hasServerCapability(serverCapabilities, 'diagnosticProvider')) return 'pull'
  if (publishDiagnostics) return 'push'
  return 'unsupported'
}

/**
 * 服务端是否声明了 `codeAction/resolve`（`codeActionProvider.resolveProvider === true`）。
 *
 * 未声明时不能把未解析动作的 `data` 当作可解析凭证；调用方应返回可读的
 * unsupported 失败，而不是向服务端发一个它不认识的请求。
 */
export function serverSupportsCodeActionResolve(serverCapabilities: unknown): boolean {
  if (typeof serverCapabilities !== 'object' || serverCapabilities === null || Array.isArray(serverCapabilities)) {
    return false
  }
  const provider = (serverCapabilities as Record<string, unknown>).codeActionProvider
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) return false
  return (provider as Record<string, unknown>).resolveProvider === true
}

/**
 * 服务端 `executeCommandProvider.commands` 里声明的命令 id（去重、保序）。
 *
 * 没声明 executeCommandProvider 或形状不对时返回空数组；调用方据此给出可读的
 * 「服务端不支持该命令」而不是盲发 `workspace/executeCommand`。
 */
export function serverExecuteCommands(serverCapabilities: unknown): readonly string[] {
  if (typeof serverCapabilities !== 'object' || serverCapabilities === null || Array.isArray(serverCapabilities)) {
    return []
  }
  const provider = (serverCapabilities as Record<string, unknown>).executeCommandProvider
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) return []
  const commands = (provider as Record<string, unknown>).commands
  if (!Array.isArray(commands)) return []
  const out: string[] = []
  for (const item of commands) {
    if (typeof item === 'string' && item !== '' && !out.includes(item)) out.push(item)
  }
  return out
}

/**
 * 从 initialize 的 `serverCapabilities` 取语义 token legend（ADR-0037）。
 *
 * - 只认 `semanticTokensProvider.legend`；provider 只给 `range`/`full` 布尔或 options
 *   而没有 legend 时返回 `undefined`（data 仍可透传，但消费方不会猜索引）；
 * - `legend` 两个字段必须是数组；非数组字段按缺失退化（过滤掉非字符串项），
 *   与 MCP/LSP 服务端返回的不可信 JSON 保持容错。
 *
 * @param serverCapabilities - `initialize.result.capabilities`（不可信）。
 * @returns 归一 legend 或 `undefined`。
 */
export function semanticTokensLegendFromCapabilities(
  serverCapabilities: unknown,
): SemanticTokensLegend | undefined {
  if (typeof serverCapabilities !== 'object' || serverCapabilities === null || Array.isArray(serverCapabilities)) {
    return undefined
  }
  const provider = (serverCapabilities as Record<string, unknown>).semanticTokensProvider
  if (typeof provider !== 'object' || provider === null || Array.isArray(provider)) return undefined
  const legend = (provider as Record<string, unknown>).legend
  if (typeof legend !== 'object' || legend === null || Array.isArray(legend)) return undefined
  const record = legend as Record<string, unknown>
  if (!Array.isArray(record.tokenTypes) && !Array.isArray(record.tokenModifiers)) return undefined
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  return {
    tokenTypes: strings(record.tokenTypes),
    tokenModifiers: strings(record.tokenModifiers),
  }
}

/**
 * 计算握手后的有效 feature 集合：provider 声明 ∩ 服务端能力。
 *
 * 保持 provider 声明顺序与版本；不伪造服务端没有的能力。
 */
export function effectiveFeaturesFromServer(
  declared: readonly FeatureRef[],
  serverCapabilities: unknown,
  options: { readonly publishDiagnostics?: boolean } = {},
): readonly FeatureRef[] {
  return declared
    .filter((ref) => serverSupportsFeature(ref.id, serverCapabilities, options))
    .map((ref) => ({ id: ref.id, version: ref.version }))
}

const SYMBOL_KIND_VALUE_SET: readonly number[] = Array.from({ length: 26 }, (_, index) => index + 1)

const SEMANTIC_TOKEN_TYPES: readonly string[] = [
  'namespace',
  'type',
  'class',
  'enum',
  'interface',
  'struct',
  'typeParameter',
  'parameter',
  'variable',
  'property',
  'enumMember',
  'event',
  'function',
  'method',
  'macro',
  'keyword',
  'modifier',
  'comment',
  'string',
  'number',
  'regexp',
  'operator',
  'decorator',
]

const SEMANTIC_TOKEN_MODIFIERS: readonly string[] = [
  'declaration',
  'definition',
  'readonly',
  'static',
  'deprecated',
  'abstract',
  'async',
  'modification',
  'documentation',
  'defaultLibrary',
]

/**
 * 客户端能力声明。
 *
 * 每项只声明我们真的消费/转换的能力；`snippetSupport` 只在构造选项显式为 true 时声明
 * （没有 snippet 展开引擎时向服务端谎称支持会收到无法展开的 `${1:...}` 文本）。
 */
export function buildClientCapabilities(snippetSupport: boolean): Record<string, unknown> {
  const documentationFormat = ['markdown', 'plaintext']
  return {
    workspace: {
      configuration: true,
      workspaceFolders: true,
      // 允许服务端经 `workspace/applyEdit` 请求宿主应用 WorkspaceEdit（宿主经
      // WorkspaceEdit 网关做预览/原子应用；失败回 applied:false，不假装成功）。
      applyEdit: true,
      workspaceEdit: {
        documentChanges: true,
        resourceOperations: ['create', 'rename', 'delete'],
        failureHandling: 'abort',
      },
      executeCommand: { dynamicRegistration: false },
      didChangeConfiguration: { dynamicRegistration: false },
    },
    textDocument: {
      synchronization: { dynamicRegistration: false, willSave: false, willSaveWaitUntil: false, didSave: false },
      publishDiagnostics: {
        relatedInformation: true,
        tagSupport: { valueSet: [1, 2] },
        versionSupport: false,
      },
      completion: {
        dynamicRegistration: false,
        contextSupport: true,
        completionItem: {
          snippetSupport,
          documentationFormat,
          insertReplaceSupport: true,
          deprecatedSupport: true,
          preselectSupport: true,
        },
      },
      hover: { contentFormat: documentationFormat },
      signatureHelp: {
        signatureInformation: {
          documentationFormat,
          parameterInformation: { labelOffsetSupport: true },
        },
      },
      declaration: { linkSupport: false },
      definition: { linkSupport: false },
      typeDefinition: { linkSupport: false },
      implementation: { linkSupport: false },
      references: {},
      documentSymbol: {
        hierarchicalDocumentSymbolSupport: true,
        symbolKind: { valueSet: SYMBOL_KIND_VALUE_SET },
      },
      workspaceSymbol: {
        symbolKind: { valueSet: SYMBOL_KIND_VALUE_SET },
      },
      codeAction: {
        dynamicRegistration: false,
        codeActionLiteralSupport: {
          codeActionKind: {
            valueSet: [
              '',
              'quickfix',
              'refactor',
              'refactor.extract',
              'refactor.inline',
              'refactor.rewrite',
              'refactor.change.signature',
              'refactor.extract.function',
              'refactor.extract.variable',
              'source',
              'source.organizeImports',
              'source.fixAll',
            ],
          },
        },
        // 服务端（jdtls 等）先返回带 data 的未解析动作，再经 codeAction/resolve
        // 才给出 WorkspaceEdit；不支持 data/resolve 时它们会退化为立即解析。
        dataSupport: true,
        resolveSupport: { properties: ['edit'] },
        isPreferredSupport: true,
      },
      formatting: { dynamicRegistration: false },
      rangeFormatting: { dynamicRegistration: false },
      rename: { dynamicRegistration: false, prepareSupport: false },
      // 调用/类型层次：客户端只消费 prepare + 逐层展开，不做动态注册。
      callHierarchy: { dynamicRegistration: false },
      typeHierarchy: { dynamicRegistration: false },
      documentHighlight: {},
      foldingRange: {
        lineFoldingOnly: false,
        foldingRangeKind: { valueSet: ['comment', 'imports', 'region'] },
      },
      selectionRange: {},
      semanticTokens: {
        requests: { full: true },
        tokenTypes: SEMANTIC_TOKEN_TYPES,
        tokenModifiers: SEMANTIC_TOKEN_MODIFIERS,
        formats: ['relative'],
        overlappingTokenSupport: false,
        multilineTokenSupport: false,
        augmentsSyntaxTokens: false,
      },
      inlayHint: { dynamicRegistration: false, resolveSupport: { properties: [] } },
    },
    general: { positionEncodings: ['utf-16'] },
  }
}

/** `initialize` 参数。 */
export interface InitializeParamsOptions {
  readonly rootUri: string
  readonly rootPath: string
  readonly workspaceName: string
  readonly snippetSupport?: boolean | undefined
  readonly initializationOptions?: unknown
}

/** 构造 `initialize` 请求参数（根 URI 用 `file://`；position encoding 固定 utf-16）。 */
export function buildInitializeParams(options: InitializeParamsOptions): Record<string, unknown> {
  return {
    processId: null,
    clientInfo: { name: 'dsh-ide-languages', version: '2.0.0' },
    locale: 'en',
    rootPath: options.rootPath,
    rootUri: options.rootUri,
    workspaceFolders: [{ uri: options.rootUri, name: options.workspaceName }],
    capabilities: buildClientCapabilities(options.snippetSupport === true),
    ...(options.initializationOptions === undefined ? {} : { initializationOptions: options.initializationOptions }),
  }
}
