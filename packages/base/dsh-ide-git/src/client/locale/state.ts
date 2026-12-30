/**
 * 「state」区域的文案。
 *
 * 键前缀 `state.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-git`。
 *
 * ⚠️ 这些文案原先硬编码在组件里；键名按英文文案派生。改中文原文时**同时**改键位，
 *    否则源码里的 `t('…')` 会查不到。
 */

/** 中文文案。 */
export const zh = {
  'state.changes': '变更',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'state.changes': 'Changes',
}
