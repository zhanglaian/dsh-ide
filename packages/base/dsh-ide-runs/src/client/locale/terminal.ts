/**
 * 「terminal」区域的文案。
 *
 * 键前缀 `terminal.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 这些文案原先硬编码在组件里；键名按英文文案派生。改中文原文时**同时**改键位，
 *    否则源码里的 `t('…')` 会查不到。
 */

/** 中文文案。 */
export const zh = {
  'terminal.thereCommandExecute': '没有可执行的命令',
  'terminal.platformTerminalService': '平台终端服务还不可用',
  'terminal.timedOutWaiting': '等终端页签出现超时',
  'terminal.terminalDidBecome': '终端没能进入可写状态（{p1}）',
  'terminal.fallbackTitle': '终端',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'terminal.thereCommandExecute': 'There is no command to execute',
  'terminal.platformTerminalService': 'The platform terminal service is not available yet',
  'terminal.timedOutWaiting': 'Timed out waiting for the terminal tab',
  'terminal.terminalDidBecome': 'The terminal did not become writable ({p1})',
  'terminal.fallbackTitle': 'Terminal',
}
