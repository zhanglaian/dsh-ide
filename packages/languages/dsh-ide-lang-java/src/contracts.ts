/**
 * Java 包内部的本地契约类型（v2-only）。
 *
 * v1 的 `@zhangzhian/dsh-ide-shared/{language,language-service,registries,toolchain,
 * build-tool,launch,run-failure}` 在 W7 被删除；本包仍需要 dev loop / run provider /
 * 语言服务定义 / 调试后端工厂的业务形状，所以把它们**复制为包内私有契约**：
 * 只保留 Java 实现真正用到的字段，运行期结构仍与 runs 的 v2 provider DTO 对齐。
 *
 * 这里只有类型与少量纯函数（去重、日志尾截断、诊断路径归一、体积格式化），
 * 不依赖 cordis / 进程 / 网络。
 */

// ─────────────────────────── 基础 ───────────────────────────

/** 语言 id。 */
export type LanguageId = string

/** 运行配置模板 id。 */
export type RunTypeId = string

/** 执行策略 id。 */
export type LaunchViaId = string

/** 调试端点（JDWP TCP）。 */
export interface DebugEndpoint {
  readonly transport: 'tcp' | 'stdio'
  readonly host?: string
  readonly port?: number
}

/** 调试目标种类。 */
export type DebugTargetKind = 'process' | 'browser'

// ─────────────────────────── 编辑器诊断（编译错误共用 DTO） ───────────────────────────

/** 一条编译诊断（0-based 行列）。 */
export interface EditorDiagnostic {
  readonly path: string
  readonly line: number
  readonly character: number
  readonly endLine?: number
  readonly endCharacter?: number
  readonly severity: 'error' | 'warning' | 'info' | 'hint'
  readonly message: string
  readonly source?: string
}

/** 归一诊断路径：反斜杠 → `/`，去掉一个 `./` 前缀。 */
export function normalizeDiagnosticPath(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

// ─────────────────────────── 启动失败事实 ───────────────────────────

/** 启动失败阶段。 */
export type RunFailurePhase = 'configuration' | 'toolchain' | 'prepare' | 'spawn' | 'attach' | 'runtime'

/** 失败那次执行的命令。 */
export interface RunFailureCommand {
  readonly label: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly exitCode?: number | null
}

/** 工具链缺口（错误分类的最小字段）。 */
export interface ToolchainIssue {
  readonly kind: string
  readonly code: string
  readonly expected?: string
  readonly found?: string
  readonly fix?: {
    readonly kind: 'open-settings'
    readonly section: string
    readonly target?: string
  }
}

/** 启动失败的结构化事实。 */
export interface RunFailure {
  readonly phase: RunFailurePhase
  readonly code: string
  readonly message: string
  readonly command?: RunFailureCommand
  readonly logTail?: readonly string[]
  readonly diagnostics?: readonly EditorDiagnostic[]
  readonly issue?: ToolchainIssue
}

// ─────────────────────────── 工具链窄端口 ───────────────────────────

/** 工具链窄端口（构建工具调用上下文里的解析入口）。 */
export interface ToolchainPort {
  resolve(kind: string): Promise<{ readonly path: string; readonly version?: string } | undefined>
}

// ─────────────────────────── 构建契约（build provider / dev loop 共用） ───────────────────────────

/** 构建工具调用时的上下文。 */
export interface BuildToolContext {
  readonly root: string
  readonly platform: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly toolchain: ToolchainPort
  readonly signal: AbortSignal
  readonly log: (level: 'info' | 'warn', message: string) => void
}

/** 构建单元种类。 */
export type BuildUnitKind = 'project' | 'module'

/** 一个构建单元。 */
export interface BuildUnit {
  readonly id: string
  readonly dir: string
  readonly name: string
  readonly kind: BuildUnitKind
  readonly sourceRoots: readonly string[]
  readonly outputDirs: readonly string[]
  readonly resourceDirs: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** 一条可读告警。 */
export interface BuildWarning {
  readonly code: string
  readonly message: string
  readonly unit?: string
}

/** 构建工具对工作区的理解。 */
export interface ProjectModel {
  readonly units: readonly BuildUnit[]
  readonly warnings: readonly BuildWarning[]
}

/** 构建单元的运行时 classpath。 */
export interface Classpath {
  readonly entries: readonly string[]
  readonly systemEntries?: readonly string[]
  readonly warnings: readonly BuildWarning[]
}

/** 一次编译的结果。 */
export interface CompileResult {
  readonly ok: boolean
  readonly ms: number
  readonly output?: string
  readonly reason?: string
  readonly initialLog?: string
  readonly diagnostics?: readonly EditorDiagnostic[]
  readonly command?: RunFailureCommand
}

/** 构建工具的窄调用面（projectModel / unitForFile / classpath / compile）。 */
export type JvmBuildPort = Pick<BuildToolContextAwarePort, 'projectModel' | 'unitForFile' | 'classpath' | 'compile'>

/** 供 `JvmBuildPort` 取成员的内部形状。 */
export interface BuildToolContextAwarePort {
  readonly projectModel: (ctx: BuildToolContext) => Promise<ProjectModel>
  readonly unitForFile: (ctx: BuildToolContext, file: string) => Promise<BuildUnit | undefined>
  readonly classpath: (ctx: BuildToolContext, unit: BuildUnit) => Promise<Classpath>
  readonly compile: (ctx: BuildToolContext, unit: BuildUnit) => Promise<CompileResult>
}

/** 项目模型里的构建单元，按 id 去重、保留首次出现、保持原顺序。 */
export function unitsOf(model: ProjectModel): readonly BuildUnit[] {
  const byId = new Map<string, BuildUnit>()
  for (const unit of model.units) {
    if (!byId.has(unit.id)) byId.set(unit.id, unit)
  }
  return [...byId.values()]
}

/** 输出尾部最多保留的行数。 */
export const COMPILE_LOG_TAIL_LINES = 40

/** 输出尾部的字符上限（与行数界同时生效）。 */
export const COMPILE_LOG_TAIL_CHARS = 4096

/** 编译输出尾部（纯函数）：先按行截、再按字符截。 */
export function compileOutputTail(text: string): string {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  const kept = lines.length > COMPILE_LOG_TAIL_LINES ? lines.slice(lines.length - COMPILE_LOG_TAIL_LINES) : lines
  const joined = kept.join('\n').trim()
  if (joined.length <= COMPILE_LOG_TAIL_CHARS) return joined
  return joined.slice(joined.length - COMPILE_LOG_TAIL_CHARS)
}

// ─────────────────────────── 运行配置 / 模板 / via ───────────────────────────

/** 模板 id（= LaunchConfig.kind）。 */
export type LaunchConfigKind = string

/** 运行配置来源。 */
export type LaunchOrigin = 'gutter' | 'dialog' | 'suggestion' | 'agent' | 'migration'

/** 执行策略 id。 */
export type LaunchVia = string

/** 锚点：配置对应的文件位置。 */
export interface LaunchAnchor {
  readonly file: string
  readonly mainClass?: string
  readonly script?: string
  readonly line?: number
}

/** 一步可执行动作。 */
export interface LaunchStep {
  readonly via: LaunchVia
  readonly argv: readonly string[]
  readonly module?: string
  readonly goals?: readonly string[]
  readonly display: string
}

/** 工具链引用。 */
export interface LaunchToolchainRef {
  readonly jdk?: string
  readonly maven?: string
  readonly gradle?: string
  readonly node?: string
  readonly packageManager?: 'npm' | 'pnpm' | 'yarn'
}

/** 端口策略。 */
export interface LaunchPortPolicy {
  readonly mode: 'auto' | 'off'
  readonly expected?: number
}

/** 模板编辑器的界面文本。 */
export type RunConfigEditorText = string | { readonly en: string; readonly [locale: string]: string }

/** 模板编辑器的分区。 */
export type RunConfigFieldSection = 'basic' | 'advanced'

/** 模板专属参数值。 */
export type RunConfigOptionValue = string | number | boolean | readonly string[]

/** 模板表单声明。 */
export interface RunConfigEditorDeclaration {
  readonly version: 1
  readonly fields?: readonly {
    readonly id: string
    readonly section?: RunConfigFieldSection
    readonly order?: number
    readonly label?: RunConfigEditorText
    readonly hint?: RunConfigEditorText
    readonly placeholder?: RunConfigEditorText
    readonly control?: string
    readonly binding?: { readonly source: 'option'; readonly key: string }
    readonly options?: readonly { readonly value: string; readonly label: RunConfigEditorText }[]
    readonly when?: { readonly fallbackSelected?: false }
  }[]
}

/** 一条运行配置。 */
export interface LaunchConfig {
  readonly id: string
  readonly name: string
  readonly kind: LaunchConfigKind
  readonly origin: LaunchOrigin
  readonly anchor?: LaunchAnchor
  readonly cwd: string
  readonly run: LaunchStep
  readonly programArgs: readonly string[]
  readonly vmArgs: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly options?: Readonly<Record<string, RunConfigOptionValue>>
  readonly toolchain?: LaunchToolchainRef
  readonly port?: LaunchPortPolicy
  readonly devStrategy?: 'jbr' | 'jrebel'
  readonly fallback?: boolean
  readonly maxInstances: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** 客户端 → 宿主的锚点请求。 */
export interface LaunchAnchorRequest {
  readonly file: string
  readonly want: string
  readonly mainClass?: string
  readonly script?: string
}

/** 锚点 materialize 的输入（核心读好磁盘文本后交给语言插件）。 */
export interface AnchorMaterializeInput {
  readonly root: string
  readonly file: string
  readonly want: string
  readonly text: string
  readonly platform: string
  readonly mainClass?: string
  readonly script?: string
  readonly now: number
  readonly build?: JvmBuildPort
}

/** 一次锚点 materialize 的结果。 */
export type AnchorMaterializeResult =
  | { readonly ok: true; readonly config: LaunchConfig }
  | { readonly ok: false; readonly reason: string }

/** 兜底 argv 的输入。 */
export interface RunFallbackArgumentsInput {
  readonly root: string
  readonly module: string
  readonly mainClass?: string | undefined
  readonly platform: string
  readonly toolchainCommand?: string | undefined
}

/** 一种运行配置模板。 */
export interface RunTypeRegistration {
  readonly id: RunTypeId
  readonly label: string
  readonly via: LaunchViaId
  readonly toolchainKind?: string
  readonly configEditor?: RunConfigEditorDeclaration
  readonly recordKind?: string
  readonly fallback?: {
    readonly via: LaunchViaId
    readonly arguments?: (input: RunFallbackArgumentsInput) => Promise<{
      readonly argv: readonly string[]
      readonly goals?: readonly string[]
      readonly display: string
    }>
  }
  readonly debuggable?: boolean
  readonly augmentArguments?: (input: {
    readonly argv: readonly string[]
    readonly programArgs: readonly string[]
    readonly vmArgs: readonly string[]
  }) => { readonly argv: readonly string[]; readonly warnings: readonly string[] }
  readonly resolveArgv?: (input: RunArgvInput) => Promise<LaunchArgvResolution>
  readonly argvAtLaunch?: boolean
  readonly debugTarget?: DebugTargetKind
}

/** `RunTypeRegistration.resolveArgv` 的输入。 */
export interface RunArgvInput {
  readonly root: string
  readonly config: LaunchConfig
  readonly toolchain: DevToolchain
  readonly platform: string
  readonly mode?: 'run' | 'debug'
  readonly debugPort?: number
}

/** `resolveArgv` 失败的分型。 */
export type LaunchArgvFailureKind = 'configuration' | 'toolchain'

/** `resolveArgv` 的结果。 */
export type LaunchArgvResolution =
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
      readonly kind?: LaunchArgvFailureKind
    }

/** 一种执行策略。 */
export interface LaunchViaRegistration {
  readonly id: LaunchViaId
  readonly label: string
  readonly mode: 'spawn' | 'dev'
  readonly fallbackArguments?: (input: RunFallbackArgumentsInput) => Promise<{
    readonly argv: readonly string[]
    readonly goals?: readonly string[]
    readonly display: string
  }>
  readonly argvAtLaunch?: boolean
}

/** dev loop 支持的重载策略。 */
export type DevReloadStrategy = 'hotswap' | 'restart'

/** 一套 dev loop 的登记。 */
export interface DevLoopRegistration {
  readonly id: string
  readonly label: string
  readonly runTypes: readonly RunTypeId[]
  readonly strategies: readonly DevReloadStrategy[]
  readonly create?: (context: DevLoopContext) => DevLoop
}

// ─────────────────────────── 启动前准备 ───────────────────────────

/** 准备步骤可用的构建工具调用面。 */
export interface RunPreparationBuildCall {
  readonly port: JvmBuildPort
  readonly context: BuildToolContext
}

/** 启动前准备步骤的输入。 */
export interface RunPreparationInput {
  readonly root: string
  readonly config: {
    readonly kind: RunTypeId
    readonly module: string
    readonly entryPoint?: string | undefined
    readonly env: Readonly<Record<string, string>>
  }
  readonly build?: RunPreparationBuildCall
  readonly log: (level: 'info' | 'warn', message: string) => void
}

/** 一步启动前准备的结果。 */
export type RunPreparationResult =
  | { readonly ok: true; readonly initialLog?: string; readonly ms?: number }
  | {
      readonly ok: false
      readonly reason: string
      readonly initialLog?: string
      readonly failure?: RunFailure
    }

/** 一个启动前准备步骤。 */
export interface RunPreparationRegistration {
  readonly id: string
  readonly label: string
  readonly runTypes: readonly RunTypeId[]
  readonly needed: (input: RunPreparationInput) => Promise<boolean>
  readonly run: (input: RunPreparationInput) => Promise<RunPreparationResult>
}

/** 运行贡献（v2 RunProvider 需要模板/准备；领域注册只用 runTypes/vias/devLoops）。 */
export interface RunContributor {
  readonly id: string
  readonly runTypes?: readonly RunTypeRegistration[]
  readonly vias?: readonly LaunchViaRegistration[]
  readonly devLoops?: readonly DevLoopRegistration[]
  readonly preparations?: readonly RunPreparationRegistration[]
}

// ─────────────────────────── 语言服务（适配器定义） ───────────────────────────

/** LSP 解析上下文。 */
export interface LspResolveContext {
  readonly root: string
  readonly env: Readonly<Record<string, string | undefined>>
}

/** 一条可用的语言服务启动命令 + 初始化事实。 */
export interface LspServerSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly options?: Readonly<Record<string, unknown>>
  readonly initializationOptions?: Readonly<Record<string, unknown>>
  readonly settings?: Readonly<Record<string, unknown>>
  readonly clientCapabilities?: Readonly<Record<string, unknown>>
  readonly languageIdMap?: Readonly<Record<LanguageId, string>>
}

/** 语言服务可用性检测。 */
export interface LspInspection {
  readonly available: boolean
  readonly reason?: string
  readonly hint?: string
}

/** 语言服务能力位。 */
export type LanguageServiceCapability =
  | 'definition'
  | 'declaration'
  | 'typeDefinition'
  | 'references'
  | 'implementation'
  | 'hover'
  | 'completion'
  | 'documentSymbols'
  | 'workspaceSymbols'
  | 'diagnostics'
  | 'rename'

/** 固定失败码。 */
export type LanguageServiceFailureCode =
  | 'spawn-failed'
  | 'initialize-failed'
  | 'server-exited'
  | 'timeout'
  | 'unsupported-method'
  | 'install-failed'
  | 'not-installed'

/** 一次失败的可观测事实。 */
export interface LanguageServiceFailure {
  readonly code: LanguageServiceFailureCode
  readonly message: string
  readonly logTail?: readonly string[]
  readonly artifactId?: string
}

/** 版本选择探测的输入。 */
export interface LanguageServiceInstallProbe {
  readonly root: string
  readonly env: LanguageServiceEnv
  readonly platform: string
  readonly arch: string
}

/** 归档安装的一条候选。 */
export interface ArtifactCandidate {
  readonly version: string
  readonly url: string
  readonly sha256: string
  readonly archive: 'tar.gz' | 'zip' | 'none'
  readonly mirrors?: readonly string[]
  readonly executable?: string
  readonly requires?: string
  readonly sizeBytes?: number
  readonly stripComponents?: number
  readonly license?: string
}

/** 归档安装声明。 */
export interface ArtifactInstallSpec {
  readonly kind: 'artifact'
  readonly verification: 'sha256'
  readonly candidates: (probe: LanguageServiceInstallProbe) => Promise<readonly ArtifactCandidate[]>
}

/** 包管理器安装声明（仅保留形状，Java 不用）。 */
export interface PackageInstallSpec {
  readonly kind: 'package'
  readonly verification: 'root-sha256' | 'manager'
  readonly manager: string
  readonly package: string
  readonly version: string
  readonly bin: string
  readonly sizeBytes?: number
  readonly license?: string
  readonly overrides?: {
    readonly packages: Readonly<Record<string, string>>
    readonly reason: string
  }
  readonly integrity?: { readonly url: string; readonly sha256: string }
  readonly reason?: string
}

/** 安装计划。 */
export type LanguageServiceInstallPlan = ArtifactInstallSpec | PackageInstallSpec

/** 一件产物的状态事实。 */
export interface LanguageServiceArtifactFact {
  readonly available: boolean
  readonly path?: string
  readonly version?: string
  readonly source: 'managed' | 'project' | 'discovered' | 'configured' | 'missing'
  readonly reason?: string
}

/** IDE 配置域声明（最小形状）。 */
export interface IdeConfigDomainDeclaration {
  readonly id: string
  readonly order: number
  readonly label: string
  readonly description?: string
}

/** 一件产物的声明。 */
export interface LanguageServiceArtifact {
  readonly id: string
  readonly role: 'server' | 'runtime'
  readonly label: string
  readonly labelKey: string
  readonly auto:
    | { readonly kind: 'managed'; readonly install: LanguageServiceInstallPlan }
    | { readonly kind: 'discover'; readonly reason: string }
  readonly requiredForStartup?: boolean
  readonly minVersion?: string
  readonly inspect: (context: LspResolveContext) => Promise<LanguageServiceArtifactFact>
}

/** `settingsFor` 的进程环境。 */
export type LanguageServiceEnv = Readonly<Record<string, string | undefined>>

/** `workspace/configuration` 的应答形状。 */
export type LanguageServiceSettings = Readonly<Record<string, unknown>>

/** 启动失败自愈上下文。 */
export interface LanguageServiceStartupRecoveryContext {
  readonly root: string
  readonly env: LanguageServiceEnv
  readonly failure: LanguageServiceFailure
}

/** 可用性/版本/安装提示。 */
export interface LanguageServiceInspection extends LspInspection {
  readonly version?: string
  readonly source?: string
}

/** 可信源码根。 */
export interface LanguageServiceSourceRoot {
  readonly path: string
  readonly kind: 'workspace' | 'server' | 'toolchain' | 'dependency'
  readonly label?: string
}

/** 一种语言服务的适配器定义（本包内部形状；v2 provider 读它的业务事实）。 */
export interface JavaLanguageServiceAdapter {
  readonly id: string
  readonly label: string
  readonly statusLabelKey?: string
  readonly logLabel?: string
  readonly domain?: IdeConfigDomainDeclaration
  readonly sectionOrder?: number
  readonly owner?: string
  readonly languageIds: readonly LanguageId[]
  readonly resolveServer: (context: LspResolveContext) => Promise<LspServerSpec | undefined>
  readonly inspect?: (context: LspResolveContext) => Promise<LanguageServiceInspection>
  readonly settingsFor?: (root: string, env: LanguageServiceEnv) => Promise<LanguageServiceSettings>
  readonly recoverStartupFailure?: (
    context: LanguageServiceStartupRecoveryContext,
  ) => Promise<boolean>
  readonly installPlan?: LanguageServiceInstallPlan
  readonly artifacts?: readonly LanguageServiceArtifact[]
  readonly capabilities?: readonly LanguageServiceCapability[]
  readonly sourceRoots?: (context: LspResolveContext) => Promise<readonly LanguageServiceSourceRoot[]>
}

/** 下载体积的人话（十进制 SI；唯一口径）。 */
export function artifactSizeLabelOf(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`
  return `${String(bytes)} B`
}

// ─────────────────────────── 调试适配器（JDI 工厂） ───────────────────────────

/** 解析调试适配器启动方式时的上下文（JDI 后端工厂的输入形状）。 */
export interface DebugAdapterResolveContext {
  readonly root: string
  readonly cwd?: string
  readonly platform: string
  readonly mode: 'launch' | 'attach'
  readonly endpoint?: DebugEndpoint
  readonly url?: string
  readonly log?: ((message: string) => void) | undefined
  readonly modules?: readonly string[]
}

/** 同进程调试后端的不透明句柄（只声明 dispose）。 */
export interface DebugBackendLike {
  dispose(): void
}

// ─────────────────────────── dev loop 契约 ───────────────────────────

/** 开发模式的状态机。 */
export type DevPhase =
  | 'preparing'
  | 'starting'
  | 'running'
  | 'watching'
  | 'compiling'
  | 'reloading'
  | 'restarting'
  | 'compile-error'
  | 'failed'
  | 'stopped'

/** 热更策略。 */
export type DevStrategy = 'devtools' | 'jdi' | 'jbr' | 'jrebel'

/** 一条 run 的落盘启动模式。 */
export type DevRunMode = 'run' | 'debug'

/** 一次热更的结果分类。 */
export type DevReloadKind = 'hot-reloaded' | 'restarted' | 'failed'

/** 一次模块编译的结果。 */
export interface DevCompileState {
  readonly module: string
  readonly ms: number
  readonly ok: boolean
  readonly error?: string
}

/** 一次热更的结果。 */
export interface DevReloadState {
  readonly at: number
  readonly kind: DevReloadKind
  readonly count?: number
  readonly ms?: number
  readonly reason?: string
  readonly code?: string
}

/** 一条给人看的开发模式警告。 */
export interface DevWarning {
  readonly code: string
  readonly message: string
}

/** 开发模式的运行状态。 */
export interface DevState {
  readonly runId: string
  readonly label: string
  readonly bootModule: string
  readonly mainClass: string
  readonly command?: string
  readonly phase: DevPhase
  readonly strategy: DevStrategy
  readonly debugEndpoint?: DebugEndpoint
  readonly watchedModules: readonly string[]
  readonly warnings: readonly DevWarning[]
  readonly lastCompile?: DevCompileState
  readonly lastReload?: DevReloadState
  readonly message?: string
}

/** 开发模式计划里的一个模块。 */
export interface DevPlanModule {
  readonly dir: string
  readonly artifactId?: string
}

/** 一次「开发模式」的准备结果。 */
export interface DevPlan {
  readonly label: string
  readonly bootModule: string
  readonly mainClass: string
  readonly modules: readonly DevPlanModule[]
  readonly systemJars: readonly string[]
  readonly classpathEntries: readonly string[]
  readonly debugPort: number
  readonly javaPath: string
  readonly devtools: boolean
  readonly strategy: DevStrategy
  readonly warnings: readonly DevWarning[]
}

/** 开始开发模式时，客户端交给宿主的候选身份。 */
export interface DevStartRequest {
  readonly label: string
  readonly kind: string
  readonly buildTool?: string
  readonly module: string
  readonly entryPoint: string
  readonly cwd: string
  readonly expectedPort?: number
  readonly portHint?: {
    readonly raw: string
    readonly kind: string
    readonly port?: number
    readonly source?: string
    readonly envVar?: string
  }
  readonly debug?: boolean
  readonly jvmArgs?: readonly string[]
  readonly programArgs?: readonly string[]
  readonly devStrategy?: 'jbr' | 'jrebel'
  readonly env?: Readonly<Record<string, string>>
}

/** `devReload` 的返回体。 */
export interface DevReloadResult {
  readonly ok: boolean
  readonly reason?: string
  readonly state?: DevState
}

/** `devStop` 的返回体。 */
export interface DevStopResult {
  readonly ok: boolean
  readonly reason?: string
}

/** `devDetach` 的返回体。 */
export interface DevDetachResult {
  readonly ok: boolean
  readonly reason?: string
}

/** attach 时用来接管一条 run 的启动身份证据。 */
export interface DevAdoptEvidence {
  readonly bootModule: string
  readonly mainClass: string
  readonly label: string
  readonly argv: readonly string[]
  readonly debugEndpoint?: DebugEndpoint
}

/** `DevLoop.attach` 的选项。 */
export interface DevAttachOptions {
  readonly configId?: string
  readonly pid?: number
  readonly mode?: DevRunMode
  readonly allowPidLookup?: boolean
  readonly adopt?: DevAdoptEvidence
}

/** `DevLoop.attach` 的结果。 */
export interface DevAttachResult {
  readonly ok: boolean
  readonly reason?: string
  readonly code?: string
  readonly state?: DevState
}

/** runs 配置里 dev* 字段的快照。 */
export interface DevSettings {
  readonly devEnabled: boolean
  readonly devJavaPath: string
  readonly devMavenCommand?: string
  readonly devJdwpPort: number
  readonly devJvmArgs: readonly string[]
  readonly devExtraClasspath: readonly string[]
  readonly devCompileTimeoutMs: number
  readonly devDebounceMs: number
  readonly devJrebelJar: string
  readonly devUseJbr: boolean
  readonly devAllowOnline: boolean
}

/** 按工作区解析出的工具链路径与环境。 */
export interface DevToolchain {
  readonly runtime?: string
  readonly compiler?: string
  readonly buildTool?: string
  readonly buildToolId?: string
  readonly env?: Readonly<Record<string, string>>
}

/** 跑一条通用子进程的结果。 */
export interface DevCommandResult {
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
}

/** 跑一条通用子进程的选项。 */
export interface DevCommandOptions {
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
}

/** 起一条注册进运行实例列表的进程的请求。 */
export interface DevRunRequest {
  readonly label: string
  readonly kind: string
  readonly module: string
  readonly entryPoint?: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly expectedPort?: number
  readonly portHint?: DevStartRequest['portHint']
  readonly configId?: string
  readonly raw?: boolean
  readonly mode?: DevRunMode
  readonly dev?: DevState
}

/** 一条由 dev loop 启动的进程句柄。 */
export interface DevProcessHandle {
  readonly runId: string
  readonly pid?: number | undefined
  readonly live: boolean
  readonly logCursor: number
  status(): { readonly status: string; readonly failure?: string }
  readLogs(offset: number): { readonly text: string; readonly cursor: number; readonly lossy?: boolean }
  patchDev(state: DevState): void
  stop(): Promise<{ readonly ok: boolean; readonly reason?: string }>
  onChange(listener: () => void): () => void
  onExit(listener: () => void): () => void
}

/** `startRun` 的返回体。 */
export interface DevRunStartResult {
  readonly ok: boolean
  readonly reason?: string
  readonly handle?: DevProcessHandle
}

/** 通用 fs watcher 的输入。 */
export interface DevWatchInput {
  readonly paths: readonly string[]
  readonly debounceMs: number
  readonly onChange: (paths: readonly string[]) => void
  readonly onWarning?: (message: string) => void
}

/** 通用 fs watcher 的句柄。 */
export interface DevWatchHandle {
  readonly watchedPaths: readonly string[]
  close(): void
}

/** dev loop 需要 core 提供的通用能力面。 */
export interface DevRuntimeHost {
  settings(): DevSettings
  toolchain(root: string): Promise<DevToolchain>
  runCommand(argv: readonly string[], options: DevCommandOptions): Promise<DevCommandResult>
  startRun(root: string, request: DevRunRequest): Promise<DevRunStartResult>
  watch(input: DevWatchInput): Promise<DevWatchHandle>
  canListen(port: number): Promise<boolean>
  findFreePort(preferred: number): Promise<number>
  log(level: 'info' | 'warn', message: string): void
}

/** 共享重定义通道里的一个类。 */
export interface SharedClassDefinition {
  readonly name: string
  readonly bytes: Uint8Array
}

/** 共享通道一次重定义的语言无关结果。 */
export interface SharedRedefineOutcome {
  readonly ok: boolean
  readonly count: number
  readonly skipped?: readonly string[]
  readonly disconnected?: boolean
  readonly error?: string
}

/** 调试会话共享的 JDWP 连接。 */
export interface SharedRedefineChannel {
  available(): boolean
  redefine(definitions: readonly SharedClassDefinition[]): Promise<SharedRedefineOutcome>
}

/** 核心注入给 dev loop 的额外执行端口。 */
export interface DevLoopReloadPorts {
  readonly sharedRedefine?: SharedRedefineChannel
}

/** dev loop 实例化时的上下文。 */
export interface DevLoopContext {
  readonly root: string
  readonly host: DevRuntimeHost
  readonly reloadPorts?: DevLoopReloadPorts
  readonly build?: JvmBuildPort
}

/** `DevLoop.start` 的选项。 */
export interface DevLoopStartOptions {
  readonly watch?: boolean
  readonly configId?: string
}

/** `DevLoop.start` / `startPlain` 的返回体。 */
export interface DevLoopStartResult {
  readonly ok: boolean
  readonly reason?: string
  readonly failure?: RunFailure
  readonly runId?: string
  readonly state?: DevState
}

/** dev loop 的生命周期钩子。 */
export interface DevLoop {
  prepare(request: DevStartRequest): Promise<DevPlan>
  start(request: DevStartRequest, options?: DevLoopStartOptions): Promise<DevLoopStartResult>
  startPlain(request: DevStartRequest, options: DevLoopStartOptions): Promise<DevLoopStartResult>
  reload(runId?: string): Promise<DevReloadResult>
  stop(): Promise<DevStopResult>
  state(): DevState | null
  attach?(
    runId: string,
    handle: DevProcessHandle,
    plan: DevPlan,
    options?: DevAttachOptions,
  ): Promise<DevAttachResult>
  detach?(runId: string): DevDetachResult
  stateOf?(runId: string): DevState | undefined
  dispose(): void
}
