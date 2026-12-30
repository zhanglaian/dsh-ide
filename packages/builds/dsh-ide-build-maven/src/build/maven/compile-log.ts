/**
 * **Maven 的启动前编译初始日志块**（票 04；票 03 起通用排版移到 `shared/build-tool`）。
 *
 * ## 为什么是「一段文本」而不是一次运行实例
 *
 * 启动前编译走的是裸子进程（`DevRuntimeHost.runCommand`），不是运行实例 ——
 * 它的输出本来**谁都看不到**：点 ▶ 之后那几秒是无解释的黑箱。把它改造成一次
 * 运行实例的代价是**每次启动多一条列表记录**（spec 明确不做），所以这里只产出
 * 一段文本，由宿主在造实例时种进日志环形缓冲的开头。
 *
 * ## 格式与界归 shared
 *
 * 票 03 起「`Before launch: <命令>` + 缩进续行 + 输出尾部」的**排版与截断界**
 * 上移到 `shared/build-tool`（`compileLogBlock` / `compileFailureLog` /
 * `compileOutputTail` / `COMPILE_LOG_*`）：每个构建工具都要产**同一种形状**的块，
 * 复制一份就会在某次修界时只改一边。本文件只剩 Maven 专属的一点点：
 *
 * - 续行里的 `selection=-pl| -f`（票 01 的模块选择决策，Maven 自己的概念）；
 * - 测试 / 调用方仍从这里拿常量和函数（旧 import 路径不变）。
 *
 * ## 失败时与失败原因同源
 *
 * 编译失败时**没有**运行实例可种（编译在 spawn 之前就失败了），所以失败文本走
 * 既有的失败通道（运行窗的错误标记 + 提示）。它必须和「日志块里那段错误文本」
 * 是**同一份字符串**：两边都只认 `CompileResult.reason`（{@link compileFailureLog}），
 * 不许再算一份"差不多的"尾巴 —— 否则用户会在两处看到两种措辞。
 */
import {
  COMPILE_LOG_PREFIX,
  COMPILE_LOG_TAIL_CHARS,
  COMPILE_LOG_TAIL_LINES,
  compileFailureLog,
  compileLogBlock as compileLogBlockOf,
  compileOutputTail,
} from '../../contracts.js'
import type { ModuleSelection } from './compiler.js'

export {
  COMPILE_LOG_PREFIX,
  COMPILE_LOG_TAIL_CHARS,
  COMPILE_LOG_TAIL_LINES,
  compileFailureLog,
  compileOutputTail,
}

/** `compileLogBlock` 的输入（Maven 版：多一个模块选择方式）。 */
export interface CompileLogInput {
  /** 实际发出的编译命令（`compileArgv` 的产出）。 */
  readonly argv: readonly string[]
  /** 实际的工作目录（`-pl` 在工作区根；`-f` 在模块目录）。 */
  readonly cwd: string
  /** 实际用的模块选择方式（`-pl` / `-f`，票 01 的决策结果）。 */
  readonly selection: ModuleSelection
  /** 编译输出（stdout + stderr 合并）；没有输出时省略。 */
  readonly output?: string
}

/**
 * 成功编译时的初始日志块（**纯函数**；排版在 shared，这里补 Maven 的复现条件）。
 *
 * ★ 只有**真的编译过**才调用它。没有编译步骤的启动必须完全没有这块 ——
 * 空标题、空行都算 bug（干净日志要保持干净）。
 * @param input - 命令行 / cwd / 选择方式 / 输出。
 * @returns 以换行结尾的块（后面紧跟应用自己的日志）。
 */
export function compileLogBlock(input: CompileLogInput): string {
  return compileLogBlockOf({
    argv: input.argv,
    cwd: input.cwd,
    details: [`selection=${input.selection === 'f' ? '-f' : '-pl'}`],
    ...(input.output === undefined ? {} : { output: input.output }),
  })
}
