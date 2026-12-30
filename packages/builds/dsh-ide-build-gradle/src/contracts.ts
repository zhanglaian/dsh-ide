/**
 * Gradle 包内部的本地契约（v2-only，W7）。
 *
 * v1 `@zhangzhian/dsh-ide-shared/{language,language-service,registries,toolchain,
 * build-tool,launch,detect}` 已删除；本包的业务实现（build/toolchain/run）仍需要
 * 这些形状，复制为包内契约。v2 provider 只依赖 `@zhangzhian/dsh-ide-shared/
 * language-v2` 的冻结 DTO。
 */
import { commandLabelOf } from '@zhangzhian/dsh-ide-shared/command-line'

// ─────────────────────────── 基础 ───────────────────────────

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

/** 失败那次执行的命令。 */
export interface RunFailureCommand {
  readonly label: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly exitCode?: number | null
}

// ─────────────────────────── 工具链 ───────────────────────────

/** 工具链窄端口（构建工具调用上下文里的解析入口）。 */
export interface ToolchainPort {
  resolve(kind: string): Promise<{ readonly path: string; readonly version?: string } | undefined>
}

/** 解析结果来自显式三层里的哪一层。 */
export type ToolchainResolvedSource = 'project' | 'global'

/** 解析出来的工具链路径。 */
export interface ToolchainResolvedPath {
  readonly path: string
  readonly version?: string
  readonly source?: ToolchainResolvedSource
  readonly wrapper?: boolean
}

/** 全局设置的字段类型。 */
export type ToolchainSettingType = 'path' | 'string' | 'enum' | 'boolean'

/** 枚举字段的一个选项。 */
export interface ToolchainSettingOption {
  readonly value: string
  readonly label: string
}

/** 工具链规格声明的全局设置字段。 */
export interface ToolchainSettingField {
  readonly key: string
  readonly label: string
  readonly type: ToolchainSettingType
  readonly default?: string
  readonly options?: readonly ToolchainSettingOption[]
  readonly placeholder?: string
  readonly secret?: boolean
}

/** IDE 配置域声明（最小形状）。 */
export interface IdeConfigDomainDeclaration {
  readonly id: string
  readonly order: number
  readonly label: string
  readonly description?: string
}

/** 安装选项。 */
export interface ToolchainInstallOptions {
  readonly version?: string
  readonly vendor?: string
  readonly force?: boolean
}

/** 解析的上下文。 */
export interface ToolchainResolveContext {
  readonly root: string
  readonly platform: string
  readonly projectToolchain: Readonly<Record<string, string>>
  readonly settings?: Readonly<Record<string, string>>
}

/** 安装动作的上下文。 */
export interface ToolchainInstallContext extends ToolchainResolveContext {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly toolchainRoot: string
}

/** 安装结果。 */
export type ToolchainInstallResult =
  | {
      readonly ok: true
      readonly message?: string
      readonly value?: string
      readonly version?: string
      readonly details?: Readonly<Record<string, unknown>>
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly hint?: string
      readonly stage?: string
      readonly cancelled?: boolean
      readonly details?: Readonly<Record<string, unknown>>
    }

/** 一种工具链种类的声明（本包内形状；v2 toolchain provider 读它）。 */
export interface ToolchainSpec {
  readonly kind: string
  readonly label: string
  readonly settings?: readonly ToolchainSettingField[]
  readonly legacySettings?: () => Readonly<Record<string, string>>
  readonly domain?: IdeConfigDomainDeclaration
  readonly sectionOrder?: number
  readonly owner?: string
  readonly normalizePath: (raw: string, platform: string) => string
  readonly probeVersion: (path: string) => Promise<string | undefined>
  readonly resolve: (ctx: ToolchainResolveContext) => Promise<ToolchainResolvedPath | undefined>
  readonly install?: (
    options: ToolchainInstallOptions,
    ctx: ToolchainInstallContext,
    signal?: AbortSignal,
  ) => Promise<ToolchainInstallResult>
  readonly envOf: (
    resolved: ToolchainResolvedPath,
    base: Readonly<Record<string, string>>,
    platform: string,
  ) => Record<string, string>
}

// ─────────────────────────── 构建 ───────────────────────────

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

/** 构建工具适配器（本包内形状；v2 build provider 直接读它）。 */
export interface BuildToolAdapter {
  readonly id: string
  readonly label: string
  readonly buildFiles: readonly string[]
  readonly detect: (ctx: BuildToolContext) => Promise<boolean>
  readonly projectModel: (ctx: BuildToolContext) => Promise<ProjectModel>
  readonly unitForFile: (ctx: BuildToolContext, file: string) => Promise<BuildUnit | undefined>
  readonly classpath: (ctx: BuildToolContext, unit: BuildUnit) => Promise<Classpath>
  readonly compile: (ctx: BuildToolContext, unit: BuildUnit) => Promise<CompileResult>
  readonly lspSettings?: (ctx: BuildToolContext) => Promise<Record<string, unknown> | undefined>
}

// ─────────────────────────── 编译日志块 ───────────────────────────

/** 可识别前缀。 */
export const COMPILE_LOG_PREFIX = 'Before launch: '

/** 输出尾部最多保留的行数。 */
export const COMPILE_LOG_TAIL_LINES = 40

/** 输出尾部的字符上限。 */
export const COMPILE_LOG_TAIL_CHARS = 4096

/** 编译输出尾部（纯函数）：先按行截、再按字符截。 */
export function compileOutputTail(text: string): string {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  const kept = lines.length > COMPILE_LOG_TAIL_LINES ? lines.slice(lines.length - COMPILE_LOG_TAIL_LINES) : lines
  const joined = kept.join('\n').trim()
  if (joined.length <= COMPILE_LOG_TAIL_CHARS) return joined
  return joined.slice(joined.length - COMPILE_LOG_TAIL_CHARS)
}

/** 可复制的命令行展示。 */
export function compileCommandLabel(argv: readonly string[]): string {
  return commandLabelOf(argv)
}

/** `compileLogBlock` 的输入。 */
export interface CompileLogInput {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly details?: readonly string[]
  readonly output?: string
}

/** 成功编译时的初始日志块。 */
export function compileLogBlock(input: CompileLogInput): string {
  const details = [...(input.details ?? []), `cwd=${input.cwd}`]
  const lines = [
    `${COMPILE_LOG_PREFIX}${compileCommandLabel(input.argv)}`,
    `  (${details.join(', ')})`,
  ]
  const tail = compileOutputTail(input.output ?? '')
  if (tail !== '') lines.push(tail)
  return `${lines.join('\n')}\n`
}

/** 编译失败时的日志块。 */
export function compileFailureLog(reason: string): string {
  return `${reason.trim()}\n`
}

// ─────────────────────────── dev / 运行 ───────────────────────────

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

/** dev loop 需要 core 提供的通用能力面（本包只用到 runCommand）。 */
export interface DevRuntimeHost {
  runCommand(argv: readonly string[], options: DevCommandOptions): Promise<DevCommandResult>
  log(level: 'info' | 'warn', message: string): void
}

/** runs 配置里 dev* 字段的快照（本包只读构建相关字段）。 */
export interface DevSettings {
  readonly devMavenCommand?: string
  readonly devCompileTimeoutMs: number
  readonly devAllowOnline: boolean
  readonly devExtraClasspath: readonly string[]
  readonly devJavaPath: string
  readonly devJdwpPort: number
  readonly devJvmArgs: readonly string[]
  readonly devDebounceMs: number
  readonly devJrebelJar: string
  readonly devUseJbr: boolean
  readonly devEnabled: boolean
}

/** 按工作区解析出的工具链路径与环境。 */
export interface DevToolchain {
  readonly runtime?: string
  readonly compiler?: string
  readonly buildTool?: string
  readonly buildToolId?: string
  readonly env?: Readonly<Record<string, string>>
}

/** 一条可读告警。 */
export interface DevWarning {
  readonly code: string
  readonly message: string
}

/** 开发模式启动请求（本文件只做类型投影的最小字段）。 */
export interface DevStartRequest {
  readonly label: string
  readonly module: string
  readonly entryPoint: string
  readonly cwd: string
  readonly debug?: boolean
  readonly jvmArgs?: readonly string[]
  readonly programArgs?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

/** 插件提供的界面文本。 */
export type RunConfigEditorText = string | { readonly en: string; readonly [locale: string]: string }

/** 模板表单声明（最小形状）。 */
export interface RunConfigEditorDeclaration {
  readonly version: 1
  readonly fields?: readonly {
    readonly id: string
    readonly section?: 'basic' | 'advanced'
    readonly order?: number
    readonly label?: RunConfigEditorText
    readonly hint?: RunConfigEditorText
    readonly placeholder?: RunConfigEditorText
  }[]
}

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
  readonly id: string
  readonly label: string
  readonly via: string
  readonly toolchainKind?: string
  readonly configEditor?: RunConfigEditorDeclaration
  readonly recordKind?: string
  readonly fallback?: {
    readonly via: string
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
  readonly argvAtLaunch?: boolean
  readonly debugTarget?: 'process' | 'browser'
}

/** 一种执行策略。 */
export interface LaunchViaRegistration {
  readonly id: string
  readonly label: string
  readonly mode: 'spawn' | 'dev'
  readonly fallbackArguments?: (input: RunFallbackArgumentsInput) => Promise<{
    readonly argv: readonly string[]
    readonly goals?: readonly string[]
    readonly display: string
  }>
  readonly argvAtLaunch?: boolean
}

/** 运行贡献（模板 / via；Maven 没有 devLoop / preparations）。 */
export interface RunContributor {
  readonly id: string
  readonly runTypes?: readonly RunTypeRegistration[]
  readonly vias?: readonly LaunchViaRegistration[]
}
