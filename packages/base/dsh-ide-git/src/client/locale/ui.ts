/**
 * 「ui」区域的文案。
 *
 * 键前缀 `ui.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-git`。
 *
 * ⚠️ 这些文案原先硬编码在组件里；键名按英文文案派生。改中文原文时**同时**改键位，
 *    否则源码里的 `t('…')` 会查不到。
 */

/** 中文文案。 */
export const zh = {
  'ui.close': '关闭',
  'ui.typeFilter': '输入以筛选',
  'ui.matches': '没有匹配项',
  'ui.close2': '关闭',
  'ui.cancel': '取消',
  'ui.close3': '关闭',
  'ui.cancel2': '取消',
  'ui.cancel3': '取消',
  'ui.close4': '关闭',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'ui.close': 'Close',
  'ui.typeFilter': 'Type to filter',
  'ui.matches': 'No matches',
  'ui.close2': 'Close',
  'ui.cancel': 'Cancel',
  'ui.close3': 'Close',
  'ui.cancel2': 'Cancel',
  'ui.cancel3': 'Cancel',
  'ui.close4': 'Close',
}
