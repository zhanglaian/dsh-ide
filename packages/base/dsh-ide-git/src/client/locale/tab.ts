/**
 * 「页签 / 注册表条目」的文案（`client/index.tsx` 里那些 thunk）。
 *
 * 键前缀 `tab.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-git`。
 *
 * ⚠️ 这些 thunk 由平台的页签注册表在**渲染时**求值，所以它们跟着语言切换走；
 *    但**别**在这里缓存求值结果（缓存了就等于把语言钉死在注册那一刻）。
 */

/** 中文文案。 */
export const zh = {
  'tab.title': 'Git',
  'tab.guide': '源代码管理：改动、分支、提交与同步',
  // ★ 设置 →「开发工具」里的页签文字。四条页签并排，所以只写短名。
  'tab.settings': 'Git',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'tab.title': 'Git',
  'tab.guide': 'Source control: changes, branches, commits, and sync',
  'tab.settings': 'Git',
}
