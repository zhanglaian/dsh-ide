/**
 * 「live」区域的文案。
 *
 * 键前缀 `live.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 这些文案原先硬编码在组件里；键名按英文文案派生。改中文原文时**同时**改键位，
 *    否则源码里的 `t('…')` 会查不到。
 */

/** 中文文案。 */
export const zh = {
  'live.expected': '预计 :{p1}',
  'live.queued': '排队中',
  'live.waiting': '等 {p1}',
  'live.clientConnectedHost': '客户端还没连上宿主',
  'live.stopFailed': '停止失败：{p1}: {p2}',
  'live.stopped': '已停止 {p1}{p2}',
  'live.platformTerminalService': '拿不到平台终端服务，跳不了命令行',
  'live.cannotOpenTerminal': '打不开终端：{p1}',
  'live.cdDTerminal': '已在终端里 cd 到 {p1}，命令打好了 —— 确认后按 Enter 才会执行。',
  'live.running': '运行中（{p1}）',
  'live.justFailed': '刚失败',
  'live.serviceRunningWorkspace': '这个工作区现在没有在跑的服务。点上面的',
  'live.start': '启动',
  'live.aboveLaunchableRow': '，或「可启动」里某一行的 ▶。',
  'live.platformTerminalService2': '拿不到平台终端服务，跳不了命令行',
  'live.cdTerminalType': '在终端里 cd 到 {p1}，并把命令打在提示符上（不回车，避免起第二个实例）',
  'live.stopSigtermGrace': '停止（SIGTERM → 宽限 → SIGKILL，收整个进程组）',
  'live.stop': '停止',
  'live.failedStart': '起不来：',
  'live.processExited': '进程退出了',
  'live.runOnceTerminal': '在终端里跑一次看看报什么（这条只是把命令打进去，不自动执行）',
  'live.dropRowRunning': '从「运行中」里去掉这一行（不动 run 历史）',
  'live.stopFailedReason': '停止失败：{p1}',
  'live.noReason': '宿主没有给出原因',
  'live.issueMissing': '未配置 {p1}',
  'live.issueMissingRequired': '未配置 {p1}，项目要求 {p2}',
  'live.issuePathInvalid': '{p1} 的路径无效：{p2}',
  'live.issueVersionTooLow': '{p1} 版本太低：项目要求 {p2}，当前 {p3}',
  'live.openEnvironmentSettings': '打开环境设置',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'live.expected': 'expected :{p1}',
  'live.queued': 'Queued',
  'live.waiting': 'Waiting for {p1}',
  'live.clientConnectedHost': 'The client is not connected to the host yet',
  'live.stopFailed': 'Stop failed: {p1}: {p2}',
  'live.stopped': 'Stopped {p1}{p2}',
  'live.platformTerminalService': 'The platform terminal service is unavailable; cannot jump to the command line',
  'live.cannotOpenTerminal': 'Cannot open the terminal: {p1}',
  'live.cdDTerminal': 'cd\'d to {p1} in the terminal and typed the command — press Enter to run it.',
  'live.running': 'Running ({p1})',
  'live.justFailed': 'just failed ',
  'live.serviceRunningWorkspace': 'No service is running in this workspace right now. Click ',
  'live.start': 'Start',
  'live.aboveLaunchableRow': ' above, or the ▶ on a launchable row.\n            ',
  'live.platformTerminalService2': 'The platform terminal service is unavailable; cannot jump to the command line',
  'live.cdTerminalType': 'cd to {p1} in the terminal and type the command at the prompt (without pressing Enter, to avoid a second instance)',
  'live.stopSigtermGrace': 'Stop (SIGTERM → grace → SIGKILL, whole process group)',
  'live.stop': 'Stop',
  'live.failedStart': 'Failed to start: ',
  'live.processExited': 'The process exited',
  'live.runOnceTerminal': 'Run it once in the terminal to see the error (this only types the command; it does not execute it)',
  'live.dropRowRunning': 'Drop this row from "Running" (the run history is untouched)',
  'live.stopFailedReason': 'Stop failed: {p1}',
  'live.noReason': 'the host gave no reason',
  'live.issueMissing': 'No {p1} configured',
  'live.issueMissingRequired': 'No {p1} configured; the project requires {p2}',
  'live.issuePathInvalid': 'The {p1} path does not work: {p2}',
  'live.issueVersionTooLow': '{p1} is too old: the project requires {p2}, found {p3}',
  'live.openEnvironmentSettings': 'Open environment settings',
}
