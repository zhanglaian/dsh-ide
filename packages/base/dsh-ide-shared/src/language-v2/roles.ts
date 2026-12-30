/**
 * Language Platform v2 —— 逐角色契约与 DTO（ADR-0035，W0 冻结）。
 *
 * 共用一套 provider 身份、能力、优先级、设置、健康与执行接口，但每个角色有强类型
 * 小契约；不做一个包打天下的万能接口。只有 Feature 型 provider 走 Feature Resolver；
 * test / debug / knowledge / run / build / toolchain 各有专用解析路径。
 */
import type {
  FeatureProviderDescriptor,
  FeatureId,
  LanguageId,
  ProviderCallContext,
  ProviderId,
  RoleProviderDescriptor,
} from './ids.js'
import type { FeatureRequest, FeatureResponse } from './features.js'
import type {
  CodeAction,
  CodeActionRequest,
  FormatRequest,
  LintRequest,
  Location,
  Position,
  ProviderDiagnostic,
  Range,
  TextEdit,
  WorkspaceEdit,
} from './dto.js'
import type { ExecutionPort } from './ports.js'
import type { ProviderFailure } from './errors.js'
import type { DebugBackendLike } from '../debug.js'

// ─────────────────────────── Feature 型角色 ───────────────────────────

/** 原生语义 provider：不经 LSP，直接返回 feature DTO。 */
export interface NativeSemanticProvider extends FeatureProviderDescriptor {
  readonly role: 'native-semantic'
  handle<K extends FeatureId>(
    feature: K,
    version: number,
    request: FeatureRequest<K>,
    ctx: ProviderCallContext,
  ): Promise<FeatureResponse<K>>
}

/** 独立格式化器（整文件 / 范围 → TextEdit[]）。 */
export interface FormatterProvider extends FeatureProviderDescriptor {
  readonly role: 'formatter'
  format(request: FormatRequest, ctx: ProviderCallContext): Promise<readonly TextEdit[]>
  rangeFormat?(request: FormatRequest & { readonly range: Range }, ctx: ProviderCallContext): Promise<readonly TextEdit[]>
}

/** 独立 linter（文档/工作区快照 → 诊断，可附带 code action）。 */
export interface LinterProvider extends FeatureProviderDescriptor {
  readonly role: 'linter'
  lint(request: LintRequest, ctx: ProviderCallContext): Promise<readonly ProviderDiagnostic[]>
  codeActions?(request: CodeActionRequest, ctx: ProviderCallContext): Promise<readonly CodeAction[]>
}

/** 语言服务定位上下文（核心注入平台、环境与已解析设置）。 */
export interface LanguageServerResolveContext extends ProviderCallContext {
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly settings: Readonly<Record<string, unknown>>
}

/** 产物安装规格（核心独占执行；provider 只声明）。 */
export interface ArtifactInstallSpec {
  readonly kind: string
  readonly label?: string
  readonly version?: string
  readonly url?: string
  readonly sha256?: string
  readonly package?: string
  readonly argv?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** 产物探测事实（纯探测：不写盘、不联网、不起进程）。 */
export interface ArtifactFact {
  readonly present: boolean
  readonly version?: string
  readonly path?: string
  readonly reason?: string
}

/** 语言服务产物声明（server / runtime）。 */
export interface LanguageServerArtifact {
  readonly id: string
  readonly role: 'server' | 'runtime'
  readonly label: string
  readonly auto:
    | { readonly kind: 'managed'; readonly install: ArtifactInstallSpec }
    | { readonly kind: 'discover'; readonly reason: string }
  readonly requiredForStartup?: boolean
  readonly inspect: (context: LanguageServerResolveContext) => Promise<ArtifactFact>
}

/** 语言服务启动规格（命令 / 参数 / env / 初始化选项 / 语言 ID 映射 / 产物）。 */
export interface LanguageServerLaunchSpec {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly initializationOptions?: unknown
  readonly settings?: Readonly<Record<string, unknown>>
  readonly languageIdMap?: Readonly<Record<string, string>>
  readonly artifacts?: readonly LanguageServerArtifact[]
  readonly transport?: 'stdio' | 'tcp'
}

/** 语言服务可用性 / 版本 / 来源 / 下一步提示。 */
export interface LanguageServerInspection {
  readonly available: boolean
  readonly version?: string
  readonly source?: string
  readonly reason?: string
  readonly command?: string
}

/** 启动失败自愈上下文（只读事实，不暴露会话句柄）。 */
export interface LanguageServerRecoveryContext extends ProviderCallContext {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly failure: ProviderFailure
}

/** 可信只读源码根。 */
export interface LanguageServerSourceRoot {
  readonly path: string
  readonly kind: 'workspace' | 'server' | 'toolchain' | 'dependency'
  readonly label?: string
}

/** provider 声明的一步只读文档内容请求（按顺序尝试）。 */
export interface LanguageServerDocumentContentRequest {
  /** LSP 方法名（provider 私有或标准）。 */
  readonly method: string
  /** 给定文档 URI 构造请求参数；省略 = `{ uri }`。 */
  readonly params?: (uri: string) => unknown
  /** 给定握手后的 server capabilities，这一步当前是否可尝试；省略 = 恒可尝试。 */
  readonly when?: (capabilities: Readonly<Record<string, unknown>> | undefined) => boolean
}

/** 只读文档的标题 / 来源元数据（可选）。 */
export interface LanguageServerDocumentMeta {
  readonly label?: string
  readonly detail?: string
  readonly origin?: 'workspace' | 'toolchain' | 'dependency' | 'server'
}

/**
 * provider 声明的虚拟只读文档协议（按 URI scheme 分派）。
 *
 * 核心只按 scheme 通用消费：内容按 `content` 顺序发 provider 声明的 LSP 方法
 * （前一步失败或空结果再尝试下一步，`when` 可用握手后的 capabilities 收窄），
 * 响应经 `textOf`（缺省按 string / string[] 首项 / `{ text }`）转成正文。
 * 声明了协议的 scheme 不需要 didOpen / 磁盘读取，文档内位置请求直接按 URI 发出。
 */
export interface LanguageServerDocumentProtocol {
  /** 适用 URI scheme（小写、不含 `:`）。 */
  readonly scheme: string
  /** 正文请求序列（按顺序尝试）。 */
  readonly content: readonly LanguageServerDocumentContentRequest[]
  /** 响应 → 源码文本；省略时用核心的通用解析。 */
  readonly textOf?: (result: unknown) => string | undefined
  /** URI → 标题 / 来源副标题 / 来源分类（标题默认取 URI 末段）。 */
  readonly metaOf?: (uri: string) => LanguageServerDocumentMeta | undefined
}

/**
 * 需要输入的重构操作（如 jdtls 的 Change Signature）的通用表单字段。
 *
 * provider 决定字段集合与默认值；编辑器只按 kind 画控件，不认具体语言。
 */
export interface LanguageServerFormField {
  readonly id: string
  readonly label: string
  readonly kind: 'text' | 'textarea' | 'select'
  readonly value: string
  readonly placeholder?: string
  /** `kind === 'select'` 时的候选（value 为提交值，label 为显示文案）。 */
  readonly options?: readonly { readonly value: string; readonly label: string }[]
}

/** 一次重构准备操作返回的表单。`state` 是不透明回传数据（apply 时原样送回 provider）。 */
export interface LanguageServerRefactorForm {
  readonly title: string
  readonly description?: string
  readonly fields: readonly LanguageServerFormField[]
  readonly state?: unknown
}

/**
 * 「需要表单输入的重构」扩展操作 id：编辑器先调用 prepare 拿表单，再把用户填写的
 * 值与 prepare 的 `state` 交给 apply 得到 WorkspaceEdit。由语言 provider 声明并
 * 实现（见 {@link LanguageServerOperation}）；编辑器只认这两个 id，不认具体语言。
 */
export const REFACTOR_FORM_PREPARE_OPERATION = 'dsh.refactor.prepareForm'
export const REFACTOR_FORM_APPLY_OPERATION = 'dsh.refactor.applyForm'

/** provider 声明的一次编辑器扩展操作的输入上下文（由核心提供 URI 映射）。 */
export interface LanguageServerOperationContext {
  readonly root: string
  /** 工作区相对 URI → LSP `file://` URI（已经是 URI 的原样返回）。 */
  readonly lspUri: (uri: string) => string
}

/** 扩展操作结果转换上下文：额外提供原始 WorkspaceEdit → v2 WorkspaceEdit 的安全转换。 */
export interface LanguageServerOperationResultContext extends LanguageServerOperationContext {
  readonly workspaceEdit: (raw: unknown) => WorkspaceEdit | null
}

/**
 * provider 声明的编辑器扩展操作（非标准 LSP 方法，按需由编辑器经宿主发起）。
 *
 * 核心只做：白名单（provider 声明）→ `when` 能力判断 → params 转换 → 原始 LSP
 * 请求（带超时/取消）→ result 转换。语言相关协议（如 jdtls 的 change signature
 * 两步请求）留在 provider 里，核心不写具体语言。
 */
export interface LanguageServerOperation {
  readonly id: string
  readonly method: string
  readonly when?: (serverCapabilities: Readonly<Record<string, unknown>> | undefined) => boolean
  readonly params?: (
    input: Readonly<Record<string, unknown>>,
    context: LanguageServerOperationContext,
  ) => unknown
  readonly result?: (
    value: unknown,
    context: LanguageServerOperationResultContext,
  ) => unknown
}

/** 语言服务 provider：只负责定位与声明；LSP 会话由内核引擎管理。 */
export interface LanguageServerProvider extends FeatureProviderDescriptor {
  readonly role: 'language-server'
  resolveServer(context: LanguageServerResolveContext): Promise<LanguageServerLaunchSpec | undefined>
  settingsFor?(context: LanguageServerResolveContext): Promise<Readonly<Record<string, unknown>>>
  inspect?(context: LanguageServerResolveContext): Promise<LanguageServerInspection>
  recoverStartupFailure?(context: LanguageServerRecoveryContext): Promise<boolean>
  sourceRoots?(context: LanguageServerResolveContext): Promise<readonly LanguageServerSourceRoot[]>
  /** 可选的虚拟只读文档协议（provider 自带 scheme 与内容请求；核心不写具体语言）。 */
  readonly documentProtocols?: readonly LanguageServerDocumentProtocol[]
  /** 可选的编辑器扩展操作（如需要表单输入的 provider 私有重构流程）。 */
  readonly operations?: readonly LanguageServerOperation[]
}

// ─────────────────────────── 测试角色 ───────────────────────────

/** 测试项（树形）。 */
export interface TestItem {
  readonly id: string
  readonly label: string
  readonly kind?: 'suite' | 'test' | 'file' | (string & {})
  readonly uri?: string
  readonly range?: Range
  readonly children?: readonly TestItem[]
  readonly debug?: boolean
}

/** 测试发现请求。 */
export interface TestDiscoverRequest {
  readonly root: string
  readonly languageId?: LanguageId
  readonly uri?: string
}

/** 测试运行请求。 */
export interface TestRunRequest {
  readonly root: string
  readonly items: readonly string[]
  readonly debug?: boolean
}

/** 测试运行上下文：提供 ExecutionPort，provider 不得自己 spawn。 */
export interface TestRunContext extends ProviderCallContext {
  readonly execution: ExecutionPort
}

/** 测试状态（覆盖队列 / 运行 / 通过 / 失败 / 跳过 / 取消）。 */
export type TestStatus = 'queued' | 'running' | 'passed' | 'failed' | 'skipped' | 'cancelled'

/** 单个测试结果。 */
export interface TestResult {
  readonly id: string
  readonly status: TestStatus
  readonly durationMs?: number
  readonly location?: Location
  readonly message?: string
  readonly outputTail?: string
  readonly failure?: ProviderFailure
}

/** 一次测试运行结果（位置、耗时、输出尾、取消与失败关联）。 */
export interface TestRunResult {
  readonly status: TestStatus
  readonly results: readonly TestResult[]
  readonly durationMs?: number
  readonly outputTail?: string
  readonly cancelled?: boolean
  readonly failure?: ProviderFailure
}

/** 测试 provider（按语言 + 用户顺序解析）。 */
export interface TestProvider extends RoleProviderDescriptor {
  readonly role: 'test'
  discover(request: TestDiscoverRequest, ctx: ProviderCallContext): Promise<readonly TestItem[]>
  run(request: TestRunRequest, ctx: TestRunContext): Promise<TestRunResult>
}

// ─────────────────────────── 调试角色 ───────────────────────────

/** 调试目标种类（process / browser / 扩展类型）。 */
export type DebugTargetKind = 'process' | 'browser' | (string & {})

/** 调试请求种类。 */
export type DebugRequestKind = 'launch' | 'attach'

/** 调试目标（不含程序特定类型信息）。 */
export interface DebugTarget {
  readonly kind: DebugTargetKind
  readonly file?: string
  readonly line?: number
  readonly url?: string
  readonly processId?: number
  readonly cwd?: string
}

/** 调试请求（launch / attach 及目标参数 / 环境）。 */
export interface DebugRequest {
  readonly kind: DebugRequestKind
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
}

/** 调试前置任务（运行 / 构建 / 测试）。 */
export interface DebugPrelaunch {
  readonly kind: 'run' | 'build' | 'test'
  readonly id: string
  readonly args?: Readonly<Record<string, unknown>>
}

/** 调试场景（W0 冻结；核心对一个场景只选一个适配器）。 */
export interface DebugScenario {
  readonly id: string
  readonly label: string
  readonly languageId: LanguageId
  readonly targetKind: DebugTargetKind
  readonly request: DebugRequest
  readonly adapter?: ProviderId
  readonly prelaunch?: DebugPrelaunch
  readonly target: DebugTarget
}

/** 调试适配器启动规格（stdio 或 tcp）。 */
export interface AdapterLaunchSpec {
  readonly transport: 'stdio' | 'tcp'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly host?: string
  readonly port?: number
  readonly request?: DebugRequestKind
  readonly configuration?: Readonly<Record<string, unknown>>
}

/**
 * 调试适配器 provider（一语言可有多个；按场景/目标类型选择）。
 *
 * 适配器**二选一**（ADR-0035 §4.3 / ADR-0036）：
 * - `resolveAdapter`：外部 DAP 适配器（核心负责拉起进程与传输），返回启动规格；
 * - `createBackend`：同进程调试后端（Node CDP / Vue 浏览器 / Java JDI），核心按
 *   `DebugBackend` 端口收窄后直接交给会话。
 *
 * 两者都实现时核心优先用 `createBackend`；两者都没有时注册/运行时按不可用
 * 处理（不猜、不静默换源）。返回 `undefined` 表示这台机器 / 这个场景不可用。
 * `createBackend` 是**实现属性**，不写进 manifest（manifest 仍只声明角色、语言、
 * 目标类型、能力与配置 Schema）。
 */
export interface DebugAdapterProvider extends RoleProviderDescriptor {
  readonly role: 'debug-adapter'
  readonly targetKinds: readonly DebugTargetKind[]
  readonly configSchema?: string
  /** 外部 DAP 启动规格解析（与 `createBackend` 至少实现一个）。 */
  resolveAdapter?(scenario: DebugScenario, ctx: ProviderCallContext): Promise<AdapterLaunchSpec | undefined>
  /**
   * 创建同进程调试后端（与 `resolveAdapter` 至少实现一个）。
   *
   * 与 v1 `DebugAdapterDefinition.createBackend` 同一语义：返回同进程调试后端
   * 的不透明句柄，核心按 `DebugBackend` 端口收窄；会话状态、断点注册表与回收
   * 由核心负责。返回 `undefined` 表示当前场景不可用（不抛）。
   */
  createBackend?(
    scenario: DebugScenario,
    ctx: ProviderCallContext,
  ): Promise<DebugBackendLike | undefined>
}

/** locator 请求来源（明确区分 run-config / build-task / test-item）。 */
export type DebugLocateSource =
  | {
      readonly kind: 'run-config'
      readonly id: string
      readonly languageId?: LanguageId
      readonly targetKind?: DebugTargetKind
    }
  | { readonly kind: 'build-task'; readonly id: string; readonly languageId?: LanguageId }
  | { readonly kind: 'test-item'; readonly id: string; readonly languageId?: LanguageId }

/** 调试场景定位请求。 */
export interface DebugLocateRequest {
  readonly source: DebugLocateSource
}

/** 调试场景 locator provider。 */
export interface DebugLocatorProvider extends RoleProviderDescriptor {
  readonly role: 'debug-locator'
  locate(request: DebugLocateRequest, ctx: ProviderCallContext): Promise<readonly DebugScenario[]>
}

// ─────────────────────────── 知识角色 ───────────────────────────

/** 知识来源（工作区 / 文件 / 外部 URL）。 */
export type KnowledgeSource =
  | { readonly kind: 'workspace'; readonly uri: string }
  | { readonly kind: 'file'; readonly uri: string }
  | { readonly kind: 'external'; readonly url: string }

/** 一条可引用的知识条目（带 providerId、来源、语言/范围与时间戳）。 */
export interface KnowledgeEntry {
  readonly providerId: ProviderId
  readonly source: KnowledgeSource
  readonly languageId?: LanguageId
  readonly scope?: string
  readonly title: string
  readonly content?: string
  readonly uri?: string
  readonly range?: Range
  readonly timestamp?: string
  readonly kind?: 'doc' | 'package' | 'context' | (string & {})
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** 文档源 / 包索引请求。 */
export interface KnowledgeDocsRequest {
  readonly root: string
  readonly languageId?: LanguageId
  readonly query?: string
  readonly limit?: number
}

/** 结构化上下文请求。 */
export interface KnowledgeContextRequest {
  readonly root: string
  readonly languageId?: LanguageId
  readonly uri?: string
  readonly position?: Position
  readonly query?: string
  readonly limit?: number
}

/** knowledge provider（只提供有来源的数据；不拼 prompt、不注册 Agent 工具）。 */
export interface KnowledgeProvider extends RoleProviderDescriptor {
  readonly role: 'knowledge'
  docs?(request: KnowledgeDocsRequest, ctx: ProviderCallContext): Promise<readonly KnowledgeEntry[]>
  context?(request: KnowledgeContextRequest, ctx: ProviderCallContext): Promise<readonly KnowledgeEntry[]>
}

// ─────────────────────────── 运行角色 ───────────────────────────

/** 运行模板（run type 语义的 v2 形状）。 */
export interface RunTemplate {
  readonly id: string
  readonly label: string
  readonly via?: string
  readonly toolchainKind?: string
  readonly debugTarget?: DebugTargetKind
  readonly debuggable?: boolean
  readonly argvAtLaunch?: boolean
  readonly configSchema?: Readonly<Record<string, unknown>>
}

/** 运行模板请求。 */
export interface RunTemplateRequest {
  readonly root: string
  readonly languageId?: LanguageId
}

/** 启动前准备请求。 */
export interface RunPrepareRequest {
  readonly root: string
  readonly templateId: string
  readonly config: Readonly<Record<string, unknown>>
  readonly env: Readonly<Record<string, string>>
  /**
   * 宿主按工作区解析并绑定的构建端口（可选；没有构建工具时不出现）。
   *
   * 只声明启动前准备需要的最小调用面：`providerId` 用于归因，方法是「请求 DTO →
   * 结果」的只读端口（调用上下文由宿主在端口内部绑定，run provider 不直接拿 build
   * provider）。`unitForFile` / `classpath` / `compile` 是可选的：缺失表示该构建工具
   * 不提供这项能力，调用方应按不可用处理，不静默跳过编译。
   *
   * 约定：请求自带的 `build` 优先于宿主默认解析结果（注入方不改写它）。
   */
  readonly build?: RunPrepareBuildPort
}

/** 启动前准备结果。 */
export interface RunPreparationResult {
  readonly ok: boolean
  readonly initialLog?: string
  readonly ms?: number
  readonly reason?: string
  readonly failure?: ProviderFailure
}

/** argv 解析请求。 */
export interface RunArgvRequest {
  readonly root: string
  readonly templateId: string
  readonly config: Readonly<Record<string, unknown>>
  readonly toolchain?: Readonly<Record<string, unknown>>
  readonly platform: string
  readonly mode?: 'run' | 'debug'
  readonly debugPort?: number
}

/** argv 解析结果。 */
export type RunArgvResolution =
  | {
      readonly ok: true
      readonly argv: readonly string[]
      readonly cwd?: string
      readonly env?: Readonly<Record<string, string>>
      readonly display: string
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly kind?: 'configuration' | 'toolchain'
    }

/** run provider（运行模板 / 准备 / argv；执行由核心编排）。 */
export interface RunProvider extends RoleProviderDescriptor {
  readonly role: 'run'
  templates?(request: RunTemplateRequest, ctx: ProviderCallContext): Promise<readonly RunTemplate[]>
  prepare?(request: RunPrepareRequest, ctx: ProviderCallContext): Promise<RunPreparationResult>
  resolveArgv?(request: RunArgvRequest, ctx: ProviderCallContext): Promise<RunArgvResolution>
}

// ─────────────────────────── 构建角色 ───────────────────────────

/** 构建单元。 */
export interface BuildUnit {
  readonly id: string
  readonly dir: string
  readonly name: string
  readonly kind: 'project' | 'module'
  readonly sourceRoots: readonly string[]
  readonly outputDirs: readonly string[]
  readonly resourceDirs: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** 构建告警。 */
export interface BuildWarning {
  readonly code: string
  readonly message: string
  readonly unit?: string
}

/** 项目模型。 */
export interface ProjectModel {
  readonly units: readonly BuildUnit[]
  readonly warnings: readonly BuildWarning[]
}

/** 构建单元 classpath。 */
export interface Classpath {
  readonly entries: readonly string[]
  readonly systemEntries?: readonly string[]
  readonly warnings: readonly BuildWarning[]
}

/** 编译命令事实。 */
export interface CompileCommand {
  readonly label: string
  readonly argv: readonly string[]
  readonly exitCode?: number
}

/** 一次编译结果。 */
export interface CompileResult {
  readonly ok: boolean
  readonly ms: number
  readonly output?: string
  readonly reason?: string
  readonly initialLog?: string
  readonly diagnostics?: readonly ProviderDiagnostic[]
  readonly command?: CompileCommand
}

/** 构建探测请求。 */
export interface BuildDetectRequest {
  readonly root: string
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** 项目模型请求。 */
export interface BuildProjectRequest extends BuildDetectRequest {}

/** 文件 → 构建单元请求。 */
export interface BuildFileRequest extends BuildDetectRequest {
  readonly file: string
}

/** 构建单元请求（classpath / compile）。 */
export interface BuildUnitRequest extends BuildDetectRequest {
  readonly unit: BuildUnit
}

/** build provider（项目模型 / 构建单元 / classpath / 编译）。 */
export interface BuildProvider extends RoleProviderDescriptor {
  readonly role: 'build'
  detect(request: BuildDetectRequest, ctx: ProviderCallContext): Promise<boolean>
  projectModel(request: BuildProjectRequest, ctx: ProviderCallContext): Promise<ProjectModel>
  unitForFile?(request: BuildFileRequest, ctx: ProviderCallContext): Promise<BuildUnit | undefined>
  classpath?(request: BuildUnitRequest, ctx: ProviderCallContext): Promise<Classpath>
  compile?(request: BuildUnitRequest, ctx: ProviderCallContext): Promise<CompileResult>
  lspSettings?(request: BuildProjectRequest, ctx: ProviderCallContext): Promise<Readonly<Record<string, unknown>> | undefined>
}

/**
 * 启动前准备可用的构建端口（宿主绑定的只读 facade，不是 provider 实现）。
 *
 * 与 {@link BuildProvider} 同名方法但只保留「请求 DTO → 结果」，去掉
 * `ProviderCallContext`：root / platform / env 由请求自带，调用上下文（providerId、
 * 取消信号、日志）由宿主注入方绑定；每次调用都要重新校验角色、启用/健康、能力与
 * 方法，失败抛带 `providerId` 的 `ProviderError`。build provider 不能直接把它当作
 * 自己的实现接口（它不带调用上下文）。
 */
export interface RunPrepareBuildPort {
  readonly providerId: ProviderId
  detect(request: BuildDetectRequest): Promise<boolean>
  projectModel(request: BuildProjectRequest): Promise<ProjectModel>
  unitForFile?(request: BuildFileRequest): Promise<BuildUnit | undefined>
  classpath?(request: BuildUnitRequest): Promise<Classpath>
  compile?(request: BuildUnitRequest): Promise<CompileResult>
}

// ─────────────────────────── 工具链角色 ───────────────────────────

/** 工具链解析请求。 */
export interface ToolchainResolveRequest {
  readonly root: string
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly project?: Readonly<Record<string, unknown>>
  readonly global?: Readonly<Record<string, unknown>>
}

/** 工具链解析结果。 */
export interface ToolchainResolved {
  readonly kind: string
  readonly path: string
  readonly version?: string
  readonly source?: 'project' | 'global' | 'builtin' | 'environment' | (string & {})
  readonly env?: Readonly<Record<string, string>>
}

/** 工具链可用性 / 版本 / 下一步提示。 */
export interface ToolchainInspection {
  readonly available: boolean
  readonly version?: string
  readonly path?: string
  readonly reason?: string
  readonly command?: string
}

/** 工具链安装请求。 */
export interface ToolchainInstallRequest {
  readonly root: string
  readonly platform: string
  readonly version?: string
  readonly path?: string
}

/** 工具链安装结果。 */
export interface ToolchainInstallResult {
  readonly ok: boolean
  readonly path?: string
  readonly version?: string
  readonly reason?: string
  readonly logTail?: string
}

/** toolchain provider（解析 / 探测 / 安装规格；安装由核心执行）。 */
export interface ToolchainProvider extends RoleProviderDescriptor {
  readonly role: 'toolchain'
  resolve(request: ToolchainResolveRequest, ctx: ProviderCallContext): Promise<ToolchainResolved | undefined>
  inspect?(request: ToolchainResolveRequest, ctx: ProviderCallContext): Promise<ToolchainInspection>
  install?(request: ToolchainInstallRequest, ctx: ProviderCallContext): Promise<ToolchainInstallResult>
}

// ─────────────────────────── 联合与守卫 ───────────────────────────

/** 全部角色 provider 实现的联合。 */
export type ProviderImplementation =
  | LanguageServerProvider
  | NativeSemanticProvider
  | FormatterProvider
  | LinterProvider
  | TestProvider
  | DebugAdapterProvider
  | DebugLocatorProvider
  | KnowledgeProvider
  | RunProvider
  | BuildProvider
  | ToolchainProvider

/** 调试适配器九项能力（v1 词表保留，W0 冻结）。 */
export const DEBUG_ADAPTER_CAPABILITIES = Object.freeze([
  'attach',
  'launch',
  'conditionalBreakpoints',
  'hitCondition',
  'logPoints',
  'evaluate',
  'setVariable',
  'exceptionBreakpoints',
  'hotSwap',
] as const)

/** 测试角色能力名。 */
export const TEST_CAPABILITIES = Object.freeze(['discover', 'run', 'rerunFailed'] as const)

/** 知识角色能力名。 */
export const KNOWLEDGE_CAPABILITIES = Object.freeze(['docs', 'context'] as const)

/** 调试 locator 能力名。 */
export const DEBUG_LOCATOR_CAPABILITIES = Object.freeze(['locate'] as const)

/** 运行角色能力名。 */
export const RUN_CAPABILITIES = Object.freeze(['templates', 'prepare', 'resolveArgv'] as const)

/** 构建角色能力名。 */
export const BUILD_CAPABILITIES = Object.freeze(['detect', 'projectModel', 'classpath', 'compile'] as const)

/** 工具链角色能力名。 */
export const TOOLCHAIN_CAPABILITIES = Object.freeze(['resolve', 'inspect', 'install'] as const)

/** 判断实现是否是 Feature 型 provider。 */
export function isFeatureProviderImplementation(
  provider: ProviderImplementation,
): provider is LanguageServerProvider | NativeSemanticProvider | FormatterProvider | LinterProvider {
  return (
    provider.role === 'language-server' ||
    provider.role === 'native-semantic' ||
    provider.role === 'formatter' ||
    provider.role === 'linter'
  )
}

/** 判断实现是否是角色型 provider。 */
export function isRoleProviderImplementation(
  provider: ProviderImplementation,
): provider is TestProvider | DebugAdapterProvider | DebugLocatorProvider | KnowledgeProvider | RunProvider | BuildProvider | ToolchainProvider {
  return !isFeatureProviderImplementation(provider)
}
