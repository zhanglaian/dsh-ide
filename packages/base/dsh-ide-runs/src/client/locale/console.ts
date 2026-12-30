/**
 * 控制台槽位的文案（票 06）。
 *
 * 键前缀 `console.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 右键菜单三条（清除日志 / 复制 / 全选）是 spec §F 的新文案；`logs.*` 里
 *    没有可直接复用的键（`rc.copy` 是「复制配置」，语义不同），所以单独一组。
 *    加键后要同步 ja/es/fr/de/ru/pt 六份字典（根级 `test/locale.test.mjs` 卡键集）。
 */

/** 中文文案。 */
export const zh = {
  'console.clearLog': '清除日志',
  'console.copy': '复制',
  'console.selectAll': '全选',
  /** 窗口还没有「当前槽位」时的空态（控制台区域不画输入框，只给一句说明）。 */
  'console.noSlot': '还没有选中控制台槽位',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'console.clearLog': 'Clear log',
  'console.copy': 'Copy',
  'console.selectAll': 'Select all',
  'console.noSlot': 'No console slot selected yet',
}
