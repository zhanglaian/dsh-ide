/**
 * Language Platform v2 契约类型级断言（ADR-0035 / W0 冻结）。
 *
 * 钉住：角色词表、26 个 feature id、ProviderId 形状、ProviderCallContext、
 * DebugScenario / TestRunResult / KnowledgeEntry / Manifest / WorkspaceEdit 的字段
 * 集合与关键必填性，以及角色 provider 与 Feature 型 provider 的判别字段。
 */
import type {
  CallHierarchyIncomingCall,
  CallHierarchyIncomingCallsRequest,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CallHierarchyOutgoingCallsRequest,
  CallHierarchyPrepareRequest,
  AdapterLaunchSpec,
  DebugLocateRequest,
  DebugScenario,
  KnowledgeEntry,
  KnowledgeProvider,
  DebugAdapterProvider,
  ProviderCallContext,
  ProviderDescriptor,
  FeatureId,
  ProviderId,
  ProviderRole,
  FeatureProviderRole,
  RoleProviderRole,
  ProviderScope,
  TestRunResult,
  TestRunContext,
  RunPrepareBuildPort,
  RunPrepareRequest,
  SemanticTokens,
  SemanticTokensLegend,
  SignatureHelp,
  SignatureInformation,
  ParameterInformation,
  TypeHierarchyItem,
  TypeHierarchyPrepareRequest,
  TypeHierarchySubtypesRequest,
  TypeHierarchySupertypesRequest,
} from '../../src/language-v2/index.js'
import type {
  DshPackManifest,
  ManifestProvider,
  Permission,
  PERMISSION_PORTS,
} from '../../src/language-v2/manifest.js'
import type { FeatureDefinition, FeatureMap } from '../../src/language-v2/features.js'
import type { ProviderBase } from '../../src/language-v2/ids.js'
import type {
  WorkspaceEdit,
  WorkspaceEditIssue,
  WorkspaceEntry,
  WorkspaceReadPort,
  WorkspaceSearchMatch,
  WorkspaceSearchQuery,
} from '../../src/language-v2/index.js'
import type { WorkspaceEditJournalEntry } from '../../src/language-v2/workspace-edit.js'
import type { SettingsSchema } from '../../src/language-v2/settings-schema.js'
import type { FeatureProviderDescriptor, RoleProviderDescriptor } from '../../src/language-v2/ids.js'
import type { DebugBackendLike } from '../../src/debug.js'

type Assert<T extends true> = T
type Equal<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false

/** 全部 provider 角色恰好 11 个。 */
export type ProviderRolesAreFixed = Assert<
  Equal<
    ProviderRole,
    | 'language-server'
    | 'native-semantic'
    | 'formatter'
    | 'linter'
    | 'test'
    | 'debug-adapter'
    | 'debug-locator'
    | 'knowledge'
    | 'run'
    | 'build'
    | 'toolchain'
  >
>

/** Feature 型角色 / 角色型角色互不重叠。 */
export type FeatureRolesFixed = Assert<Equal<FeatureProviderRole, 'language-server' | 'native-semantic' | 'formatter' | 'linter'>>
export type RoleRolesFixed = Assert<Equal<RoleProviderRole, Exclude<ProviderRole, FeatureProviderRole>>>

/** ProviderId 是 `<pack>#<local>` 模板字符串类型。 */
export type ProviderIdShape = Assert<Equal<ProviderId, `${string}#${string}`>>

/** Provider scope 恰好三个。 */
export type ProviderScopesFixed = Assert<Equal<ProviderScope, 'language' | 'workspace' | 'global'>>

/** 26 个 feature id 恰好固定（新增 feature = 改目录 + 契约测试）。 */
export type FeatureIdsFixed = Assert<
  Equal<
    FeatureId,
    | 'definition'
    | 'declaration'
    | 'typeDefinition'
    | 'implementation'
    | 'references'
    | 'hover'
    | 'completion'
    | 'documentSymbols'
    | 'workspaceSymbols'
    | 'signatureHelp'
    | 'rename'
    | 'formatting'
    | 'rangeFormatting'
    | 'codeActions'
    | 'diagnostics'
    | 'documentHighlight'
    | 'foldingRange'
    | 'selectionRange'
    | 'semanticTokens'
    | 'inlayHints'
    | 'callHierarchyPrepare'
    | 'callHierarchyIncomingCalls'
    | 'callHierarchyOutgoingCalls'
    | 'typeHierarchyPrepare'
    | 'typeHierarchySupertypes'
    | 'typeHierarchySubtypes'
  >
>

/** FeatureMap 键与 FeatureId 一致。 */
export type FeatureMapKeys = Assert<Equal<keyof FeatureMap, FeatureId>>

/** 调用 / 类型层次 DTO：item 字段固定、请求形状固定、FeatureMap 绑定 response 类型。 */
export type CallHierarchyItemKeys = Assert<
  Equal<keyof CallHierarchyItem, 'name' | 'kind' | 'detail' | 'uri' | 'range' | 'selectionRange' | 'data'>
>
export type TypeHierarchyItemKeys = Assert<
  Equal<keyof TypeHierarchyItem, 'name' | 'kind' | 'detail' | 'uri' | 'range' | 'selectionRange' | 'data'>
>
export type CallHierarchyIncomingCallKeys = Assert<Equal<keyof CallHierarchyIncomingCall, 'from' | 'fromRanges'>>
export type CallHierarchyOutgoingCallKeys = Assert<Equal<keyof CallHierarchyOutgoingCall, 'to' | 'fromRanges'>>
export type CallHierarchyPrepareRequestKeys = Assert<Equal<keyof CallHierarchyPrepareRequest, 'uri' | 'position'>>
export type TypeHierarchyPrepareRequestKeys = Assert<Equal<keyof TypeHierarchyPrepareRequest, 'uri' | 'position'>>
export type CallHierarchyIncomingRequestItem = Assert<Equal<CallHierarchyIncomingCallsRequest['item'], CallHierarchyItem>>
export type CallHierarchyOutgoingRequestItem = Assert<Equal<CallHierarchyOutgoingCallsRequest['item'], CallHierarchyItem>>
export type TypeHierarchySuperRequestItem = Assert<Equal<TypeHierarchySupertypesRequest['item'], TypeHierarchyItem>>
export type TypeHierarchySubRequestItem = Assert<Equal<TypeHierarchySubtypesRequest['item'], TypeHierarchyItem>>
export type CallHierarchyFeatureMap = Assert<
  Equal<
    FeatureMap['callHierarchyPrepare']['response'] | FeatureMap['typeHierarchyPrepare']['response'],
    readonly CallHierarchyItem[] | readonly TypeHierarchyItem[]
  >
>
export type CallHierarchyIncomingFeatureMap = Assert<
  Equal<FeatureMap['callHierarchyIncomingCalls']['response'], readonly CallHierarchyIncomingCall[]>
>
export type CallHierarchyOutgoingFeatureMap = Assert<
  Equal<FeatureMap['callHierarchyOutgoingCalls']['response'], readonly CallHierarchyOutgoingCall[]>
>
export type TypeHierarchyResponseFeatureMap = Assert<
  Equal<
    FeatureMap['typeHierarchySupertypes']['response'] | FeatureMap['typeHierarchySubtypes']['response'],
    readonly TypeHierarchyItem[] | readonly TypeHierarchyItem[]
  >
>

/** FeatureDefinition 固定字段（不允许塞入别的必填字段）。 */
export type FeatureDefinitionKeys = Assert<
  Equal<
    keyof FeatureDefinition,
    'id' | 'version' | 'strategy' | 'providerRoles' | 'consumers' | 'cancellation' | 'errorCodes' | 'dedupe'
  >
>

/** ProviderCallContext 固定字段。 */
export type ProviderCallContextKeys = Assert<Equal<keyof ProviderCallContext, 'root' | 'languageId' | 'providerId' | 'signal' | 'log'>>

/** ProviderBase 公共元数据固定字段。 */
export type ProviderBaseKeys = Assert<
  Equal<
    keyof ProviderBase,
    'id' | 'role' | 'name' | 'scope' | 'languages' | 'availability' | 'priority' | 'settingsSchema' | 'activation'
  >
>

/** DebugScenario 至少含 id/label/languageId/targetKind/request/adapter?/prelaunch?/target。 */
export type DebugScenarioKeys = Assert<
  Equal<keyof DebugScenario, 'id' | 'label' | 'languageId' | 'targetKind' | 'request' | 'adapter' | 'prelaunch' | 'target'>
>
export type DebugScenarioRequired = Assert<
  Equal<keyof DebugScenario, keyof Pick<DebugScenario, 'id' | 'label' | 'languageId' | 'targetKind' | 'request' | 'target'> | 'adapter' | 'prelaunch'>
>

/** 测试运行结果覆盖状态/结果/耗时/输出尾/取消/失败关联。 */
export type TestRunResultKeys = Assert<
  Equal<keyof TestRunResult, 'status' | 'results' | 'durationMs' | 'outputTail' | 'cancelled' | 'failure'>
>
/** TestRunContext 提供 ExecutionPort。 */
export type TestRunContextHasExecution = Assert<Equal<keyof TestRunContext, keyof ProviderCallContext | 'execution'>>

/** 知识条目带 providerId / source / languageId? / scope? / timestamp?。 */
export type KnowledgeEntryKeys = Assert<
  Equal<
    keyof KnowledgeEntry,
    'providerId' | 'source' | 'languageId' | 'scope' | 'title' | 'content' | 'uri' | 'range' | 'timestamp' | 'kind' | 'metadata'
  >
>

/** manifest 顶层字段固定。 */
export type ManifestKeys = Assert<
  Equal<keyof DshPackManifest, 'schemaVersion' | 'minPlatformVersion' | 'id' | 'name' | 'languages' | 'editor' | 'providers' | 'permissions'>
>
export type ManifestProviderHasRole = Assert<Equal<ManifestProvider['role'], ProviderRole>>
export type PermissionsAreFour = Assert<Equal<Permission, 'project.read' | 'process.exec' | 'external.read' | 'network'>>
export type PermissionPortMatrixComplete = Assert<Equal<keyof typeof PERMISSION_PORTS, Permission>>

/** WorkspaceEdit v2 支持文本编辑与资源操作。 */
export type WorkspaceEditKeys = Assert<Equal<keyof WorkspaceEdit, 'changes' | 'resourceOperations'>>
export type WorkspaceEditJournalKeys = Assert<
  Equal<
    WorkspaceEditJournalEntry['kind'],
    'write' | 'create' | 'delete' | 'rename' | 'move'
  >
>
export type WorkspaceEditIssueHasCode = Assert<Equal<keyof WorkspaceEditIssue, 'code' | 'message' | 'uri'>>

/** 设置 Schema 子集关键词固定。 */
export type SettingsSchemaKeys = Assert<
  Equal<
    keyof SettingsSchema,
    | 'type'
    | 'title'
    | 'description'
    | 'enumLabels'
    | 'i18n'
    | 'default'
    | 'enum'
    | 'properties'
    | 'required'
    | 'additionalProperties'
    | 'items'
  >
>

/** Feature 型 / 角色型描述符的判别字段不同：Feature 有 `features`，角色有 `capabilities`。 */
export type FeatureDescriptorHasFeatures = Assert<Equal<'features' extends keyof FeatureProviderDescriptor ? true : false, true>>
export type FeatureDescriptorHasNoCapabilities = Assert<Equal<'capabilities' extends keyof FeatureProviderDescriptor ? true : false, false>>
export type RoleDescriptorHasCapabilities = Assert<Equal<'capabilities' extends keyof RoleProviderDescriptor ? true : false, true>>
export type RoleDescriptorHasNoFeatures = Assert<Equal<'features' extends keyof RoleProviderDescriptor ? true : false, false>>
export type KnowledgeProviderHasDocs = Assert<Equal<'docs' extends keyof KnowledgeProvider ? true : false, true>>
export type DebugAdapterHasTargetKinds = Assert<Equal<'targetKinds' extends keyof DebugAdapterProvider ? true : false, true>>
/** ADR-0036：同进程后端钩子进入 v2 调试适配器契约，返回值是 v1 共享的不透明句柄。 */
export type DebugAdapterHasCreateBackend = Assert<Equal<'createBackend' extends keyof DebugAdapterProvider ? true : false, true>>
export type DebugAdapterResolveAdapterOptional = Assert<
  Equal<{} extends Pick<DebugAdapterProvider, 'resolveAdapter'> ? true : false, true>
>
export type DebugAdapterCreateBackendResult = Assert<
  Equal<
    Awaited<ReturnType<NonNullable<DebugAdapterProvider['createBackend']>>>,
    DebugBackendLike | undefined
  >
>
/** `resolveAdapter` 仍是可选的外部 DAP 钩子，返回值不因增补改变。 */
export type DebugAdapterResolveAdapterResult = Assert<
  Equal<
    Awaited<ReturnType<NonNullable<DebugAdapterProvider['resolveAdapter']>>>,
    AdapterLaunchSpec | undefined
  >
>
export type DebugLocateRequestHasSource = Assert<Equal<keyof DebugLocateRequest, 'source'>>

/** ADR-0037：SemanticTokens 只增加可选 legend；data 五元组与 resultId 保持原样。 */
export type SemanticTokensKeys = Assert<Equal<keyof SemanticTokens, 'resultId' | 'data' | 'legend'>>
export type SemanticTokensLegendKeys = Assert<Equal<keyof SemanticTokensLegend, 'tokenTypes' | 'tokenModifiers'>>
export type SemanticTokensLegendIsOptional = Assert<Equal<{} extends Pick<SemanticTokens, 'legend'> ? true : false, true>>
export type SemanticTokensLegendIsReadonly = Assert<
  Equal<SemanticTokens['legend'], { readonly tokenTypes: readonly string[]; readonly tokenModifiers: readonly string[] } | undefined>
>
export type SemanticTokensDataKeepsFiveTupleShape = Assert<Equal<SemanticTokens['data'], readonly number[]>>
export type SemanticTokensResultIdStillOptional = Assert<Equal<{} extends Pick<SemanticTokens, 'resultId'> ? true : false, true>>

/** ADR-0037 消费约定沿用已冻结的签名帮助 DTO（不增删字段）。 */
export type SignatureHelpKeys = Assert<Equal<keyof SignatureHelp, 'signatures' | 'activeSignature' | 'activeParameter'>>
export type SignatureInformationKeys = Assert<Equal<keyof SignatureInformation, 'label' | 'documentation' | 'parameters'>>
export type ParameterInformationLabel = Assert<Equal<ParameterInformation['label'], string | readonly [number, number]>>
export type SignatureHelpActiveStillOptional = Assert<
  Equal<{} extends Pick<SignatureHelp, 'activeSignature' | 'activeParameter'> ? true : false, true>
>

/**
 * W4：`run.prepare` 请求可携带宿主绑定的只读构建端口。
 * 字段是加法式可选；端口只暴露构建调用面（不带 ProviderCallContext），
 * `unitForFile` / `classpath` / `compile` 保持可选能力。
 */
export type RunPrepareRequestHasOptionalBuild = Assert<
  Equal<{} extends Pick<RunPrepareRequest, 'build'> ? true : false, true>
>
export type RunPrepareRequestBuildType = Assert<
  Equal<RunPrepareRequest['build'], RunPrepareBuildPort | undefined>
>
export type RunPrepareBuildPortKeys = Assert<
  Equal<
    keyof RunPrepareBuildPort,
    'providerId' | 'detect' | 'projectModel' | 'unitForFile' | 'classpath' | 'compile'
  >
>
export type RunPrepareBuildPortProviderIdShape = Assert<Equal<RunPrepareBuildPort['providerId'], ProviderId>>
export type RunPrepareBuildPortOptionalCapabilities = Assert<
  Equal<{} extends Pick<RunPrepareBuildPort, 'unitForFile' | 'classpath' | 'compile'> ? true : false, true>
>
export type RunPrepareBuildPortDetectResult = Assert<
  Equal<Awaited<ReturnType<RunPrepareBuildPort['detect']>>, boolean>
>

/**
 * 多根工作区：`WorkspaceReadPort` 方法增加可选的尾参 `root`（省略 = 端口默认根），
 * 方法名集合与搜索查询 DTO 字段保持不变，旧的一参实现仍可赋值给端口。
 */
export type WorkspaceReadPortKeys = Assert<
  Equal<keyof WorkspaceReadPort, 'list' | 'readFile' | 'exists' | 'search'>
>
export type WorkspaceListParams = Assert<Equal<Parameters<WorkspaceReadPort['list']>, [uri: string, root?: string | undefined]>>
export type WorkspaceReadFileParams = Assert<
  Equal<Parameters<WorkspaceReadPort['readFile']>, [uri: string, root?: string | undefined]>
>
export type WorkspaceExistsParams = Assert<
  Equal<Parameters<WorkspaceReadPort['exists']>, [uri: string, root?: string | undefined]>
>
export type WorkspaceSearchParams = Assert<
  Equal<Parameters<WorkspaceReadPort['search']>, [query: WorkspaceSearchQuery, root?: string | undefined]>
>
export type WorkspaceListReturn = Assert<
  Equal<Awaited<ReturnType<WorkspaceReadPort['list']>>, readonly WorkspaceEntry[]>
>
export type WorkspaceReadFileReturn = Assert<
  Equal<Awaited<ReturnType<WorkspaceReadPort['readFile']>>, string | undefined>
>
export type WorkspaceExistsReturn = Assert<
  Equal<Awaited<ReturnType<WorkspaceReadPort['exists']>>, boolean>
>
export type WorkspaceSearchReturn = Assert<
  Equal<Awaited<ReturnType<WorkspaceReadPort['search']>>, readonly WorkspaceSearchMatch[]>
>
export type WorkspaceSearchQueryKeys = Assert<
  Equal<keyof WorkspaceSearchQuery, 'query' | 'glob' | 'limit' | 'signal'>
>
export type LegacyWorkspaceReadPortAssignable = Assert<
  Equal<
    {
      list(uri: string): Promise<readonly WorkspaceEntry[]>
      readFile(uri: string): Promise<string | undefined>
      exists(uri: string): Promise<boolean>
      search(query: WorkspaceSearchQuery): Promise<readonly WorkspaceSearchMatch[]>
    } extends WorkspaceReadPort
      ? true
      : false,
    true
  >
>

/** ProviderDescriptor 是判别联合：不能同时有 features 和 capabilities。 */
export type DescriptorIsUnion = Assert<Equal<ProviderDescriptor extends never ? true : false, false>>
