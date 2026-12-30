/**
 * **包内本地契约类型**（W7：v1 shared 注册面删除后的最小结构化形状）。
 *
 * Language Platform v2 下语言包不再 import shared 的 v1 模块
 * （`language` / `language-service` / `launch` / `toolchain` / `registries`）。
 * 但 Python 的运行 / 工具链 / debugpy / 语言服务定位仍有纯业务逻辑要以这些
 * 形状读写数据（并供 v2 provider 映射到 `language-v2` 角色 DTO）——本文件只把
 * 业务逻辑真正需要的字段本地化声明一份：
 *
 * - 不是 v1 注册 API：不 import cordis、不导出给插件入口作为注册面；
 * - 与 v2 角色 DTO 的结构保持兼容（`RunProvider` / `ToolchainProvider` /
 *   `DebugAdapterProvider` 的映射在后者的测试里逐字断言）；
 * - `run.ts` / `toolchain.ts` / `debugpy.ts` / `language-service/**` 只用这里的
 *   类型与 `@zhangzhian/dsh-ide-shared` 的非 v1 工具模块（`run-anchor` /
 *   `fs-util` / `log` / `subprocess` / `language-v2`）。
 */

// ─────────────────────────── 通用 id ───────────────────────────

export type LanguageId = string
export type RunTypeId = string
export type LaunchViaId = string

// ─────────────────────────── LSP / 语言服务适配器 ───────────────────────────

/** 解析语言服务启动命令时的上下文（v2 `LanguageServerResolveContext` 的子集）。 */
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

/** `settingsFor` 的进程环境（与 `LspResolveContext.env` 同一份合并结果）。 */
export type LanguageServiceEnv = Readonly<Record<string, string | undefined>>

/** `workspace/configuration` 的应答形状。 */
export type LanguageServiceSettings = Readonly<Record<string, unknown>>

/** 可用性 / 版本 / 安装提示（v1 `LspInspection` 的超集）。 */
export interface LanguageServiceInspection {
  readonly available: boolean
  readonly reason?: string
  readonly hint?: string
  readonly version?: string
  readonly source?: string
}

/** 一件产物的状态事实（纯探测结果）。 */
export interface LanguageServiceArtifactFact {
  readonly available: boolean
  readonly path?: string
  readonly version?: string
  readonly source: 'managed' | 'project' | 'discovered' | 'configured' | 'missing'
  readonly reason?: string
}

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
export interface ArtifactInstallPlan {
  readonly kind: 'artifact'
  readonly verification: 'sha256'
  readonly candidates: (probe: LanguageServiceInstallProbe) => Promise<readonly ArtifactCandidate[]>
}

interface PackageInstallPlanCommon {
  readonly kind: 'package'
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
}

/** 包管理器安装声明（两档校验）。 */
export type PackageInstallPlan =
  | (PackageInstallPlanCommon & {
      readonly verification: 'root-sha256'
      readonly integrity: { readonly url: string; readonly sha256: string }
      readonly reason?: never
    })
  | (PackageInstallPlanCommon & {
      readonly verification: 'manager'
      readonly reason: string
      readonly integrity?: never
    })

/** 一条声明式安装计划。 */
export type LanguageServiceInstallPlan = ArtifactInstallPlan | PackageInstallPlan

/** 一件产物的声明（server / runtime）。 */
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
  readonly shared?: {
    readonly domain: { readonly id: string; readonly order: number; readonly label: string; readonly description?: string }
    readonly serviceId: string
  }
  readonly inspect: (context: LspResolveContext) => Promise<LanguageServiceArtifactFact>
}

/** 一个可信源码根。 */
export interface LanguageServiceSourceRoot {
  readonly path: string
  readonly kind: 'workspace' | 'server' | 'toolchain' | 'dependency'
  readonly label?: string
}

/** IDE 域声明的本地形状（保留给设置域的元数据；不参与 v1 注册）。 */
export interface IdeDomainDeclaration {
  readonly id: string
  readonly order: number
  readonly label: string
  readonly description?: string
}

/**
 * Python 语言服务宿主对外暴露的适配器形状（包内本地类型）。
 *
 * 只被本包的 v2 `language-server` provider 消费；不再交给任何 v1 注册表。
 */
export interface PythonLanguageServiceAdapter {
  readonly id: string
  readonly label: string
  readonly statusLabelKey?: string
  readonly logLabel?: string
  readonly domain?: IdeDomainDeclaration
  readonly sectionOrder?: number
  readonly owner?: string
  readonly languageIds: readonly LanguageId[]
  readonly capabilities?: readonly string[]
  readonly resolveServer: (context: LspResolveContext) => Promise<LspServerSpec | undefined>
  readonly inspect?: (context: LspResolveContext) => Promise<LanguageServiceInspection>
  readonly settingsFor?: (root: string, env: LanguageServiceEnv) => Promise<LanguageServiceSettings>
  readonly artifacts?: readonly LanguageServiceArtifact[]
  readonly sourceRoots?: (context: LspResolveContext) => Promise<readonly LanguageServiceSourceRoot[]>
}

// ─────────────────────────── 运行模板 / 策略 ───────────────────────────

/** 兜底模式算 argv 的输入。 */
export interface RunFallbackArgumentsInput {
  readonly root: string
  readonly module: string
  readonly mainClass?: string | undefined
  readonly platform: string
  readonly toolchainCommand?: string | undefined
}

export type RunConfigEditorText = string | { readonly en: string; readonly [locale: string]: string }
export type RunConfigFieldSection = 'basic' | 'advanced'
export type RunConfigFieldControl =
  | 'text'
  | 'textarea'
  | 'tokens'
  | 'keyValue'
  | 'select'
  | 'toggle'
  | 'number'
  | 'portPolicy'
  | 'toolchain'
export interface RunConfigFieldOption {
  readonly value: string
  readonly label: RunConfigEditorText
}
export interface RunConfigFieldCondition {
  readonly fallbackSelected?: false
}
export interface RunConfigEditorFieldDeclaration {
  readonly id: string
  readonly section?: RunConfigFieldSection
  readonly order?: number
  readonly label?: RunConfigEditorText
  readonly hint?: RunConfigEditorText
  readonly placeholder?: RunConfigEditorText
  readonly control?: RunConfigFieldControl
  readonly binding?: { readonly source: 'option'; readonly key: string }
  readonly options?: readonly RunConfigFieldOption[]
  readonly when?: RunConfigFieldCondition
}
export interface RunConfigEditorDeclaration {
  readonly version: 1
  readonly fields?: readonly RunConfigEditorFieldDeclaration[]
}

/** 一种运行配置模板（`LaunchConfig.kind`）。 */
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

/** 一种执行策略（`LaunchConfig.run.via`）。 */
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

/** 一套 dev loop 的登记（本包不注册 dev loop，仅保留契约形状）。 */
export interface DevLoopRegistration {
  readonly id: string
  readonly label: string
  readonly runTypes: readonly RunTypeId[]
  readonly strategies: readonly DevReloadStrategy[]
  readonly create?: (context: unknown) => unknown
}

/** runs 的领域注册项（`ctx.devtoolsRunDomain.register` 的入参）。 */
export interface RunDomainRegistration {
  readonly id: string
  readonly runTypes?: readonly RunTypeRegistration[]
  readonly vias?: readonly LaunchViaRegistration[]
  readonly devLoops?: readonly DevLoopRegistration[]
}

/** runs 提供的领域注册面（`ctx.devtoolsRunDomain`；本地结构类型，不 import runs）。 */
export interface RunDomainRegistry {
  register(registration: RunDomainRegistration): () => void
}

/** 工作区工具链事实（运行 / 调试共享）。 */
export interface DevToolchain {
  readonly runtime?: string
  readonly compiler?: string
  readonly buildTool?: string
  readonly buildToolId?: string
  readonly env?: Readonly<Record<string, string>>
}

/** `resolveArgv` 的输入。 */
export interface RunArgvInput {
  readonly root: string
  readonly config: LaunchConfig
  readonly toolchain: DevToolchain
  readonly platform: string
  readonly mode?: 'run' | 'debug'
  readonly debugPort?: number
}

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

// ─────────────────────────── 运行配置 / 锚点 ───────────────────────────

export type LaunchConfigKind = string
export type LaunchOrigin = 'gutter' | 'dialog' | 'suggestion' | 'agent' | 'migration'
export type LaunchVia = string

export interface LaunchAnchor {
  readonly file: string
  readonly mainClass?: string
  readonly script?: string
  readonly line?: number
}

export interface LaunchStep {
  readonly via: LaunchVia
  readonly argv: readonly string[]
  readonly module?: string
  readonly goals?: readonly string[]
  readonly display: string
}

export interface LaunchPortPolicy {
  readonly mode: 'auto' | 'off'
  readonly expected?: number
}

/** 一条运行配置（v2 里由 `RunArgvRequest.config` 兼容读取）。 */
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
  readonly options?: Readonly<Record<string, string | number | boolean | readonly string[]>>
  readonly port?: LaunchPortPolicy
  readonly maxInstances: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** 锚点 materialize 的输入（宿主读好磁盘文本后交给语言插件）。 */
export interface AnchorMaterializeInput {
  readonly root: string
  readonly file: string
  readonly want: string
  readonly text: string
  readonly mainClass?: string
  readonly script?: string
  readonly platform: string
  readonly now: number
  readonly build?: unknown
}

/** 锚点 materialize 的结果。 */
export type AnchorMaterializeResult =
  | { readonly ok: true; readonly config: LaunchConfig }
  | { readonly ok: false; readonly reason: string }

// ─────────────────────────── 调试适配器（debugpy） ───────────────────────────

export type DebugTargetKind = 'process' | 'browser'

/** 调试目标端点。 */
export interface DebugEndpoint {
  readonly transport: 'tcp' | 'stdio'
  readonly host?: string
  readonly port?: number
}

/** 解析调试适配器启动方式的上下文。 */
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

/** 一个可用的调试适配器启动位置。 */
export interface DebugAdapterLocation {
  readonly transport: 'stdio' | 'tcp'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly host?: string
  readonly port?: number
}

/** 调试适配器可用性检测。 */
export interface DebugAdapterInspection {
  readonly available: boolean
  readonly version?: string
  readonly reason?: string
  readonly command?: string
}

/** 本包 debugpy 适配器的本地声明（只被 v2 `debug-adapter` provider 复用）。 */
export interface DebugAdapterDefinition {
  readonly id: string
  readonly languageIds: readonly LanguageId[]
  readonly target?: DebugTargetKind
  readonly capabilities: Readonly<Record<string, boolean>>
  readonly resolveAdapter?: (context: DebugAdapterResolveContext) => DebugAdapterLocation | undefined
  readonly inspect?: (context: DebugAdapterResolveContext) => DebugAdapterInspection
}

// ─────────────────────────── 工具链 ───────────────────────────

/** 全局设置的字段描述（保留给 IDE 域元数据；不注册 v1 设置面）。 */
export interface ToolchainSettingField {
  readonly key: string
  readonly label: string
  readonly type: 'path' | 'string' | 'enum' | 'boolean'
  readonly default?: string
  readonly options?: readonly { readonly value: string; readonly label: string }[]
  readonly placeholder?: string
  readonly secret?: boolean
}

/** 工具链解析上下文。 */
export interface ToolchainResolveContext {
  readonly root: string
  readonly platform: string
  readonly projectToolchain: Readonly<Record<string, string>>
  readonly settings?: Readonly<Record<string, string>>
}

/** 工具链解析结果。 */
export interface ToolchainResolvedPath {
  readonly path: string
  readonly version?: string
  readonly source?: 'project' | 'global'
  readonly wrapper?: boolean
}

/** Python 工具链模型（v2 `toolchain` provider 复用；包内本地形状）。 */
export interface PythonToolchainSpec {
  readonly kind: string
  readonly label: string
  readonly domain?: IdeDomainDeclaration
  readonly owner?: string
  readonly sectionOrder?: number
  readonly settings?: readonly ToolchainSettingField[]
  readonly normalizePath: (raw: string, platform: string) => string
  readonly probeVersion: (path: string) => Promise<string | undefined>
  readonly resolve: (context: ToolchainResolveContext) => Promise<ToolchainResolvedPath | undefined>
  readonly envOf: (
    resolved: ToolchainResolvedPath,
    base: Readonly<Record<string, string>>,
    platform: string,
  ) => Record<string, string>
}

/** 通用子进程结果（subprocess.ts 的窄端口）。 */
export interface DevCommandResult {
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
}
