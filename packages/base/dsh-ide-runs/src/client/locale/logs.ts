/**
 * 「logs」区域的文案。
 *
 * 键前缀 `logs.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 这些文案原先硬编码在组件里；键名按英文文案派生。改中文原文时**同时**改键位，
 *    否则源码里的 `t('…')` 会查不到。
 */

/** 中文文案。 */
export const zh = {
  'logs.memoryWindowAlready': '⚠ 内存窗口已丢过数据',
  'logs.openInEditor': '点击在编辑器中打开',
  'logs.fullLog': ' · 完整日志：{p1}',
  'logs.followingAutomaticallyClick': '正在自动跟随；点一下固定住',
  'logs.pinnedClickFollow': '已固定；点一下恢复跟随',
  'logs.follow': '⇣ 跟随',
  'logs.pin': '⇢ 固定',
  'logs.outputYet': '（还没有输出）',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'logs.memoryWindowAlready': '⚠ the in-memory window already dropped data\n            ',
  'logs.openInEditor': 'Click to open in the editor',
  'logs.fullLog': ' · full log: {p1}',
  'logs.followingAutomaticallyClick': 'Following automatically; click to pin',
  'logs.pinnedClickFollow': 'Pinned; click to follow again',
  'logs.follow': '⇣ Follow',
  'logs.pin': '⇢ Pin',
  'logs.outputYet': '(no output yet)',
}
