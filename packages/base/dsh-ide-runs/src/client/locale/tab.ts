/**
 * 「页签 / 注册表条目」的文案（`client/index.tsx` 里那些 thunk）。
 *
 * 键前缀 `tab.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 这些 thunk 由平台的页签注册表在**渲染时**求值，所以它们跟着语言切换走；
 *    但**别**在这里缓存求值结果（缓存了就等于把语言钉死在注册那一刻）。
 */

/** 中文文案。 */
export const zh = {
  // T9：外壳里的四个工具名（短标签，横排放得下）
  'shell.run': '运行',
  // ── 票 04：底部工具窗标题（八个语言都要有）──────────────────────
  'window.run': '运行',
  'window.debug': '调试',
  'window.build': '构建',
  'window.services': '服务',
  'window.tests': '测试',
  // ── 票 05：服务成员（运行配置行 / 运行窗槽位菜单的右键项）──────────
  'window.addToServices': '添加到服务',
  'window.removeFromServices': '从服务移除',
  /** 切换成功后的提示条（几秒后消失）。 */
  'window.addedToServices': '「{p1}」已添加到服务',
  'window.removedFromServices': '「{p1}」已从服务移除',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'shell.run': 'Run',
  'window.run': 'Run',
  'window.debug': 'Debug',
  'window.build': 'Build',
  'window.services': 'Services',
  'window.tests': 'Tests',
  'window.addToServices': 'Add to Services',
  'window.removeFromServices': 'Remove from Services',
  'window.addedToServices': '"{p1}" was added to Services',
  'window.removedFromServices': '"{p1}" was removed from Services',
}
