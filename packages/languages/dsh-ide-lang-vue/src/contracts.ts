/**
 * 包内本地结构契约（W7：v2-only 迁移）。
 *
 * 这些形状原来是 shared 的 v1 language / launch / registries 模块 的 v1
 * 类型。v2-only 化后语言插件不再 import v1 shared 模块；运行模板 / via / 运行配置 /
 * 锚点 / 调试上下文的**结构形状**仍与 runs 的 `devtoolsRunDomain` 契约逐字兼容，
 * 所以在这里本地声明一份（纯类型，零运行时依赖）。
 */

/** 语言 id。 */
export type LanguageId = string

/** 运行配置模板 id（= `LaunchConfig.kind`）。 */
export type RunTypeId = string

/** 执行策略 id（= `LaunchConfig.run.via`）。 */
export type LaunchViaId = string

/** 调试目标种类。 */
export type DebugTargetKind = 'process' | 'browser'

// ─────────────────────────── 调试端口（本地形状） ───────────────────────────

/** 调试目标端点（`stdio` / 回环 `tcp`）。 */
export interface DebugEndpoint {
  readonly transport: 'tcp' | 'stdio'
  readonly host?: string
  readonly port?: number
}

/** 调试适配器解析上下文（v2 provider 映射回本地调试后端的输入）。 */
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

/** 调试适配器可用性事实。 */
export interface DebugAdapterInspection {
  readonly available: boolean
  readonly version?: string
  readonly reason?: string
  readonly command?: string
}

/** 同进程调试后端的不透明句柄（完整端口在运行内核侧收窄）。 */
export interface DebugBackendLike {
  dispose(): void
}

/** 九项调试能力位。 */
export type DebugAdapterCapability =
  | 'attach'
  | 'launch'
  | 'conditionalBreakpoints'
  | 'hitCondition'
  | 'logPoints'
  | 'evaluate'
  | 'setVariable'
  | 'exceptionBreakpoints'
  | 'hotSwap'

/** 固定九项能力位矩阵（全部必填）。 */
export type DebugAdapterCapabilities = Readonly<Record<DebugAdapterCapability, boolean>>

// ─────────────────────────── 运行 / 工具链事实 ───────────────────────────

/** 工作区工具链事实（运行 argv 解析输入的一部分）。 */
export interface DevToolchain {
  readonly runtime?: string
  readonly compiler?: string
  readonly buildTool?: string
  readonly buildToolId?: string
  readonly env?: Readonly<Record<string, string>>
}

/** 一条命令的执行结果（subprocess 窄端口返回）。 */
export interface DevCommandResult {
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
}

// ─────────────────────────── 运行配置编辑器声明 ───────────────────────────

/** 编辑器文本：普通字符串或带英文回退的多语言映射。 */
export type RunConfigEditorText = string | { readonly en: string; readonly [locale: string]: string }

/** 编辑器分区。 */
export type RunConfigFieldSection = 'basic' | 'advanced'

/** 核心已有的可绑定配置字段。 */
export type RunConfigBuiltinField =
  | 'name'
  | 'cwd'
  | 'argv'
  | 'programArgs'
  | 'vmArgs'
  | 'env'
  | 'toolchain'
  | 'port'
  | 'fallback'
  | 'devStrategy'

/** 模板专属参数值。 */
export type RunConfigOptionValue = string | number | boolean | readonly string[]

/** 字段写入目标。 */
export type RunConfigFieldBinding =
  | { readonly source: 'config'; readonly key: RunConfigBuiltinField }
  | { readonly source: 'option'; readonly key: string }

/** 标准控件。 */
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

/** 下拉选项。 */
export interface RunConfigFieldOption {
  readonly value: string
  readonly label: RunConfigEditorText
}

/** 有限显示条件。 */
export interface RunConfigFieldCondition {
  readonly fallbackSelected?: false
}

/** 模板表单声明。 */
export interface RunConfigEditorDeclaration {
  readonly version: 1
  readonly fields?: readonly RunConfigEditorFieldDeclaration[]
}

/** 单个字段声明。 */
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

// ─────────────────────────── 运行配置 ───────────────────────────

/** 运行配置来源。 */
export type LaunchOrigin = 'gutter' | 'dialog' | 'suggestion' | 'agent' | 'migration'

/** 锚点：这条配置对应哪个文件的哪一处。 */
export interface LaunchAnchor {
  readonly file: string
  readonly mainClass?: string
  readonly script?: string
  readonly line?: number
}

/** 一步执行策略。 */
export interface LaunchStep {
  readonly via: LaunchViaId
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

/** 配置能力不可用的稳定 code（与 runs 契约逐字一致）。 */
export type ConfigCapabilityCode =
  | 'invalid-config'
  | 'unknown-run-type'
  | 'unknown-via'
  | 'fallback-unsupported'
  | 'fallback-mismatch'
  | 'empty-command'
  | 'missing-main-class'
  | 'fallback-mode'
  | 'non-dev-strategy'
  | 'no-dev-loop'

/** 一条配置能力结论。 */
export type ConfigCapabilityItem =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ConfigCapabilityCode; readonly reasonKey: string }

/** 运行 / 调试 / dev 三项能力。 */
export interface ConfigCapability {
  readonly run: ConfigCapabilityItem
  readonly debug: ConfigCapabilityItem
  readonly dev: ConfigCapabilityItem
}

/** 一条运行配置。 */
export interface LaunchConfig {
  readonly id: string
  readonly name: string
  readonly kind: string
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
  readonly capability?: ConfigCapability
  readonly maxInstances: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** 运行锚点 materialize 的输入。 */
export interface AnchorMaterializeInput {
  readonly root: string
  readonly file: string
  readonly want: string
  readonly text: string
  readonly mainClass?: string
  readonly script?: string
  readonly platform: string
  readonly now: number
}

/** 运行锚点 materialize 的结果。 */
export type AnchorMaterializeResult =
  | { readonly ok: true; readonly config: LaunchConfig }
  | { readonly ok: false; readonly reason: string }

// ─────────────────────────── runTypes / vias / devLoops ───────────────────────────

/** 「兜底模式」算 argv 的输入。 */
export interface RunFallbackArgumentsInput {
  readonly root: string
  readonly module: string
  readonly mainClass?: string | undefined
  readonly platform: string
  readonly toolchainCommand?: string | undefined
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

/** `resolveArgv` 失败分型。 */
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

/** runs 提供的领域注册面（`ctx.devtoolsRunDomain`）。 */
export interface RunDomainRegistry {
  register(registration: RunDomainRegistration): () => void
}
