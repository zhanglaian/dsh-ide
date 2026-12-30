/**
 * 构建工具契约：一个构建工具插件向核心声明「这个工作区怎么建模、一个文件属于
 * 哪个构建单元、classpath 与编译怎么取」，以及消费方（JVM 侧）专用的窄端口。
 *
 * 决策见 `docs/adr/0018-language-build-tool-separation.md`：
 * - 契约只描述构建：运行贡献、工具链各有独立注册面，不塞回这里；
 * - `JvmBuildPort` 是 {@link BuildToolContribution} 的**结构子集**：插件只实现
 *   一份贡献，核心解析工作区后把窄端口直接交给消费方，不写适配器；
 * - 派生量（构建单元列表、输出目录、资源目录）由本模块的纯函数算出，不进端口；
 * - 「要不要编译」由消费方按输出目录与文件时间判定，也不进端口。
 *
 * 本模块零 IO、零 cordis、零 Node 内置模块、零 React：只有类型与纯函数。
 */

import type { EditorDiagnostic } from './diagnostics.js'
import type { RunFailureCommand } from './run-failure.js'
import type { ToolchainPort } from './toolchain.js'
import { commandLabelOf } from './command-line.js'

/** 构建工具调用时的上下文：工作区根、平台、环境变量、取消信号与日志。 */
export interface BuildToolContext {
  /** 工作区根目录的绝对路径。 */
  readonly root: string
  /** 显式传入的平台标识（如 `win32`）；契约不读进程平台。 */
  readonly platform: string
  /** 调用时的环境变量快照。 */
  readonly env: Readonly<Record<string, string | undefined>>
  /**
   * 工具链解析窄面（核心注入；实现来自工具链注册面）。
   *
   * 构建工具插件解析自己的可执行文件（构建工具命令、编译器……）只经这个端口：
   * 插件不读核心配置、也不自己扫 `PATH` / 安装目录。返回 `undefined` 时由插件
   * 退回自己的兜底（例如交给 `PATH` 解析的命令名）。
   */
  readonly toolchain: ToolchainPort
  readonly signal: AbortSignal
  readonly log: (level: 'info' | 'warn', message: string) => void
}

/** 构建单元的种类：整个工作区一个单元，还是工作区里的一个模块。 */
export type BuildUnitKind = 'project' | 'module'

/** 一个构建单元：文件所属的可构建目录，以及它的源根、资源目录与输出目录。 */
export interface BuildUnit {
  /** 稳定标识；同一份项目模型内唯一。 */
  readonly id: string
  /** 工作区相对路径；根模块为空串。 */
  readonly dir: string
  /** 显示名。 */
  readonly name: string
  readonly kind: BuildUnitKind
  /** 源根（工作区相对）。 */
  readonly sourceRoots: readonly string[]
  /** 输出目录（工作区相对）。 */
  readonly outputDirs: readonly string[]
  /** 资源目录（工作区相对）。 */
  readonly resourceDirs: readonly string[]
  /** 构建工具自己的补充信息；核心不解释。 */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** 一条可读告警：模型不完整时也要尽量给出可用部分。 */
export interface BuildWarning {
  readonly code: string
  readonly message: string
  /** 相关构建单元的 `id`。 */
  readonly unit?: string
}

/** 构建工具对工作区的理解：一组构建单元，加上读取时的告警。 */
export interface ProjectModel {
  readonly units: readonly BuildUnit[]
  readonly warnings: readonly BuildWarning[]
}

/** 构建单元的运行时 classpath。 */
export interface Classpath {
  readonly entries: readonly string[]
  /** 系统（非项目）条目；来源可区分时给出。 */
  readonly systemEntries?: readonly string[]
  readonly warnings: readonly BuildWarning[]
}

/** 一次编译的结果；失败给可读原因，不给栈。 */
export interface CompileResult {
  readonly ok: boolean
  /** 耗时（毫秒）。 */
  readonly ms: number
  /** 构建工具的输出（可截断）。 */
  readonly output?: string
  /** 失败的可读原因。 */
  readonly reason?: string
  /** 首次编译的初始日志；后续增量编译不重复给。 */
  readonly initialLog?: string
  /**
   * 编译输出里可结构化解析的诊断（run-failure-and-diagnostics 票 03）。
   *
   * 形状与 LSP / 外部检查同一个 DTO：语言插件解析自己的编译器输出后原样放进
   * `RunFailure.diagnostics`，核心据此进 Problems 与编辑器。构建工具**不**解析
   * 语言专属的输出（那是语言插件的事）；这里保留字段是为了让「编译一次就带上
   * 诊断」经同一个结果对象走完 dev / plain 两条启动路径。
   *
   * 0-based 行/列、`EditorDiagnostic` 的路径为工作区相对（工作区外保留绝对）。
   */
  readonly diagnostics?: readonly EditorDiagnostic[]
  /**
   * 这次编译实际执行的命令（失败时语言插件原样填进 `RunFailure.command`）。
   *
   * 语言插件不知道构建工具怎么拼命令，所以由构建工具把事实交上来：
   * `label` 必须是**可复制**的展示形式（`./gradlew :classes`，不是 wrapper
   * 缓存的绝对路径），`argv` 是真实 argv，`exitCode` 是进程退出码。
   */
  readonly command?: RunFailureCommand
}

/** 一个构建工具插件向核心注册的完整能力。 */
export interface BuildToolContribution {
  /** 构建工具标识；核心按它解析当前工作区用哪一个。 */
  readonly id: string
  readonly label: string
  /** 标志文件（工作区相对）：出现即说明工作区可能归本构建工具管。 */
  readonly buildFiles: readonly string[]

  /** 这个工作区是不是本构建工具管。 */
  readonly detect: (ctx: BuildToolContext) => Promise<boolean>

  /** 导入项目模型（构建单元、源根、输出目录）。 */
  readonly projectModel: (ctx: BuildToolContext) => Promise<ProjectModel>

  /** 一个文件属于哪个构建单元；不属于任何单元是合法状态。 */
  readonly unitForFile: (ctx: BuildToolContext, file: string) => Promise<BuildUnit | undefined>

  /** 构建单元的运行时 classpath。 */
  readonly classpath: (ctx: BuildToolContext, unit: BuildUnit) => Promise<Classpath>

  /** 编译一个构建单元。 */
  readonly compile: (ctx: BuildToolContext, unit: BuildUnit) => Promise<CompileResult>

  /** 交给语言服务的构建配置；没有可给的就是 undefined。 */
  readonly lspSettings?: (ctx: BuildToolContext) => Promise<Record<string, unknown> | undefined>
}

/**
 * 消费方专用的窄端口：只取完整契约里「项目模型 / 文件→单元 / classpath / 编译」
 * 四个成员。
 *
 * 用 `Pick` 定义而不是手写第二份接口：同一个贡献值既是完整契约也是窄端口，核心
 * 不需要写适配器，两份成员集合也不会悄悄漂移。成员签名沿用完整契约（上下文作为
 * 显式入参），核心把上下文与端口一起交给消费方。
 */
export type JvmBuildPort = Pick<
  BuildToolContribution,
  'projectModel' | 'unitForFile' | 'classpath' | 'compile'
>

/**
 * 项目模型里的构建单元，按 `id` 去重、保留首次出现、保持原顺序。
 *
 * 同一 `id` 出现多次说明构建工具重复导出了同一单元；保留第一份足以让消费方稳定
 * 工作，又不改变其它单元的相对顺序。
 */
export function unitsOf(model: ProjectModel): readonly BuildUnit[] {
  const byId = new Map<string, BuildUnit>()
  for (const unit of model.units) {
    if (!byId.has(unit.id)) byId.set(unit.id, unit)
  }
  return [...byId.values()]
}

/** 字符串列表去重、保留首次出现、保持原顺序；不做路径归一化。 */
function uniqueStrings(values: readonly string[]): readonly string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    unique.push(value)
  }
  return unique
}

/** 构建单元的输出目录：去重、保序，空串与相对路径照原样保留。 */
export function outputDirsOf(unit: BuildUnit): readonly string[] {
  return uniqueStrings(unit.outputDirs)
}

/** 构建单元的资源目录：去重、保序，空串与相对路径照原样保留。 */
export function resourceDirsOf(unit: BuildUnit): readonly string[] {
  return uniqueStrings(unit.resourceDirs)
}

// ─────────────────── 通用编译日志块（各构建工具同一份形状） ───────────────────

/**
 * **启动前编译的初始日志块**（run-failure-and-diagnostics 票 03：从某个构建
 * 适配器上移到契约层）。
 *
 * ## 为什么是「一段文本」而不是一次运行实例
 *
 * 启动前编译走的是裸子进程，不是运行实例 —— 它的输出本来**谁都看不到**：点启动
 * 之后那几秒是无解释的黑箱。把它改造成一次运行实例的代价是**每次启动多一条列表
 * 记录**（spec 明确不做），所以这里只产出一段文本，由宿主在造实例时种进日志环形
 * 缓冲的开头（`RunRecord.initialLog`）。
 *
 * ## 格式（客户端不拼，全部在这里定）
 *
 * ```
 * Before launch: <实际命令行>
 *   (<复现条件>, cwd=<绝对目录>)
 * <编译输出尾部>
 * ```
 *
 * 第一行是可识别前缀：用户一眼看出「这几秒在编译」、以及**实际发的是什么命令**
 * （不是客户端猜的）。第二行补齐复现编译所需的其余事实（模块选择方式、cwd 等，
 * 由各构建工具通过 {@link CompileLogInput.details} 给）；用缩进续行保持「一块」
 * 的观感。之后是编译输出的尾部。没有编译步骤时整个块**不出现**（调用方不调用）。
 *
 * ## 界
 *
 * 编译日志可能上万行，而这段文本会**随记录落盘**：无界就等于每次启动往存储里
 * 灌一份构建日志。所以硬性截尾：最多 {@link COMPILE_LOG_TAIL_LINES} 行，且最多
 * {@link COMPILE_LOG_TAIL_CHARS} 个字符（先按行截，再按字符截，两界同时生效）。
 *
 * ## 失败时与失败原因同源
 *
 * 编译失败时**没有**运行实例可种（编译在 spawn 之前就失败了），失败文本走既有的
 * 失败通道。它必须和「日志块里那段错误文本」是**同一份字符串**：两边都只认
 * `CompileResult.reason`（{@link compileFailureLog}），不许再算一份「差不多的」
 * 尾巴 —— 否则用户会在两处看到两种措辞。
 */

/** 可识别前缀。客户端不解析它，人一眼认出这块是「启动前编译」。 */
export const COMPILE_LOG_PREFIX = 'Before launch: '

/** 输出尾部最多保留的行数。 */
export const COMPILE_LOG_TAIL_LINES = 40

/** 输出尾部的字符上限（与行数界同时生效）。 */
export const COMPILE_LOG_TAIL_CHARS = 4096

/**
 * 编译输出尾部（**纯函数**）：先按行截、再按字符截。
 *
 * 只留尾部是刻意的：编译失败的原因在最后几十行，前面是扫描项目 / 下载依赖这类
 * 没有信息量的开场。
 * @param text - 编译输出（stdout / stderr 已合并）。
 * @returns 有界的尾部文本；没有输出时是空串。
 */
export function compileOutputTail(text: string): string {
  // 统一换行：Windows 上子进程的 stdout 可能是 CRLF，不归一的话行数界会被 `\r` 干扰。
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  const kept = lines.length > COMPILE_LOG_TAIL_LINES ? lines.slice(lines.length - COMPILE_LOG_TAIL_LINES) : lines
  const joined = kept.join('\n').trim()
  if (joined.length <= COMPILE_LOG_TAIL_CHARS) return joined
  return joined.slice(joined.length - COMPILE_LOG_TAIL_CHARS)
}

/**
 * 可复制的命令行展示（**纯函数**）：空白 / 引号的参数加引号，超长截中间留两头。
 *
 * 日志块第一行与 `RunFailure.command.label` 共用它：用户在控制台看到、点「复制
 * 命令」拿到的必须是**同一个**可复制形式，而不是两份各写各的。实现只有一处
 * （shared 的 {@link commandLabelOf}），这里保留旧名字给构建工具适配器。
 * @param argv - 命令与参数（展示形态，调用方可先把不可复制的绝对路径归一）。
 * @returns 可复制到终端里自查的一行。
 */
export function compileCommandLabel(argv: readonly string[]): string {
  return commandLabelOf(argv)
}

/** {@link compileLogBlock} 的输入。 */
export interface CompileLogInput {
  /** 实际发出的编译命令（展示形态）。 */
  readonly argv: readonly string[]
  /** 实际的工作目录。 */
  readonly cwd: string
  /**
   * 复现条件（如模块选择方式、离线开关）；按顺序拼进续行，省略时只写 cwd。
   *
   * 由各构建工具给：契约层不认识具体工具的语义，只负责排版。
   */
  readonly details?: readonly string[]
  /** 编译输出（stdout + stderr 合并）；没有输出时省略。 */
  readonly output?: string
}

/**
 * 成功编译时的初始日志块（**纯函数**）。
 *
 * ★ 只有**真的编译过**才调用它。没有编译步骤的启动必须完全没有这块 ——
 * 空标题、空行都算 bug（干净日志要保持干净）。
 * @param input - 命令行 / cwd / 复现条件 / 输出。
 * @returns 以换行结尾的块（后面紧跟应用自己的日志）。
 */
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

/**
 * 编译失败时的日志块（**纯函数**）：**就是失败原因本身**，逐字一致。
 *
 * 失败时没有运行实例可种（编译在 spawn 之前），这段文本只经既有失败通道显示；
 * 做成函数是为了把「日志块里的错误文本」与「失败原因」钉成同一份字符串 ——
 * 调用方把 `CompileResult.reason` 同时交给两边，不许再拼第二份尾巴。
 * @param reason - `CompileResult.reason`。
 * @returns 以换行结尾的块。
 */
export function compileFailureLog(reason: string): string {
  return `${reason.trim()}\n`
}
