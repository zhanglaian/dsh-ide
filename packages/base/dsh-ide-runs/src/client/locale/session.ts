/**
 * **会话视图**的文案（pass3 票 01）：会话页签 / 视图页签 / 状态点 / 空态。
 *
 * 键前缀 `session.`；本文件由 `locale/index.ts` 摊平进命名空间 `devtools-runs`。
 *
 * ⚠️ 加键后要同步 ja/es/fr/de/ru/pt 六份字典（根级 `test/locale.test.mjs` 卡键集，
 *    漏一条就是切语言时冒出中文/空白）。
 */

/** 中文文案。 */
export const zh = {
  /** 会话页签条的无障碍名字（`role=tablist` 的 aria-label）。 */
  'session.tabs': '会话页签',
  /** 关闭一个会话页签（只移除视图，不停止进程）。 */
  'session.close': '关闭会话页签',
  /** 视图页签条的无障碍名字（只有 ≥2 个视图时才渲染）。 */
  'session.views': '视图页签',
  /** 窗口里一个会话都没有时的空态标题。 */
  'session.empty.title': '这个窗口还没有会话',
  /** 空态：说明下一步做什么（不是白屏）。 */
  'session.empty.hint': '在「运行」页启动一个运行配置后，这里会出现它的页签',
  /** 会话页签状态点：运行中。 */
  'session.state.running': '运行中',
  /** 会话页签状态点：失败。 */
  'session.state.failed': '已失败',
  /** 会话页签状态点：已停止。 */
  'session.state.stopped': '已停止',
} as const

/** 英文文案；键位与 {@link zh} 一一对应。 */
export const en: Record<keyof typeof zh, string> = {
  'session.tabs': 'Session tabs',
  'session.close': 'Close session tab',
  'session.views': 'View tabs',
  'session.empty.title': 'No sessions in this window yet',
  'session.empty.hint': 'Start a run configuration from the Run page and its tab will show up here',
  'session.state.running': 'Running',
  'session.state.failed': 'Failed',
  'session.state.stopped': 'Stopped',
}
