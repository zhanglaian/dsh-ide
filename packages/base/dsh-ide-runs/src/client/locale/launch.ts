/**
 * **启动尝试 / 启动失败**的客户端文案（run-failure-and-diagnostics 票 01）。
 *
 * 键前缀 `launch.`：
 * - `launch.phase.*`：失败阶段标题（T2 的 `RunFailure.phase` 用；T1 只有宿主的
 *   `reason` 字符串，先定义好键，T2 接上 phase 后 UI 不再加键）；
 * - `launch.failed.*`：失败控制台正文的标题 / 命令块标签；
 * - `launch.preparing`：preparing 尝试的「正在启动…」。
 *
 * 插件自定义失败码（如 `compile-failed`）**不加键**：UI 一律显示宿主给的
 * `message`（spec §4.2 的核心闭集 vs 插件自定义码）。核心闭集的码文案是
 * `launch.code.*`（票 02 补齐）。
 *
 * ⚠️ 加键之后要同步 `ja/es/fr/de/ru/pt` 六份字典（`locale/index.ts` 那条
 *    「键集必须完全相等」的断言是编译期强制的）。
 */

/** 中文文案。 */
export const zh = {
  /** preparing 尝试（页签 / 控制台启动行）。 */
  'launch.preparing': '正在启动…',
  /** 失败控制台标题（T1 是通用句；T2 按 phase 换成更具体的标题）。 */
  'launch.failed.title': '启动失败',
  /** 失败阶段标题（T2 的 RunFailurePhase 闭集）。 */
  'launch.phase.configuration': '配置无效',
  'launch.phase.toolchain': '工具链不可用',
  'launch.phase.prepare': '启动前任务失败',
  'launch.phase.spawn': '进程启动失败',
  'launch.phase.attach': '调试附加失败',
  'launch.phase.runtime': '进程异常退出',
  /** 核心失败码短句（T2；只有核心闭集有 8 语文案，插件自定义码用 message）。 */
  'launch.code.configuration-invalid': '运行配置无效',
  'launch.code.toolchain-missing': '缺少可用的工具链',
  'launch.code.prepare-failed': '启动前任务未完成',
  'launch.code.spawn-failed': '进程无法启动',
  'launch.code.attach-failed': '无法附加调试器',
  'launch.code.runtime-exited': '进程异常退出',
  /** 失败内容的标签（结构化失败的正文 / 命令块）。 */
  'launch.failed.commandLabel': '命令',
  'launch.failed.cwd': '工作目录',
  'launch.failed.exitCode': '退出码',
} as const

/** 英文文案；键集必须与 {@link zh} 完全相等。 */
export const en: Record<keyof typeof zh, string> = {
  'launch.preparing': 'Starting…',
  'launch.failed.title': 'Launch failed',
  'launch.phase.configuration': 'Invalid configuration',
  'launch.phase.toolchain': 'Toolchain unavailable',
  'launch.phase.prepare': 'Before-launch task failed',
  'launch.phase.spawn': 'Process failed to start',
  'launch.phase.attach': 'Debugger attach failed',
  'launch.phase.runtime': 'Process exited abnormally',
  'launch.code.configuration-invalid': 'Invalid run configuration',
  'launch.code.toolchain-missing': 'A required toolchain is missing',
  'launch.code.prepare-failed': 'A before-launch task failed',
  'launch.code.spawn-failed': 'The process could not be started',
  'launch.code.attach-failed': 'The debugger could not attach',
  'launch.code.runtime-exited': 'The process exited with an error',
  'launch.failed.commandLabel': 'Command',
  'launch.failed.cwd': 'Working directory',
  'launch.failed.exitCode': 'Exit code',
}
