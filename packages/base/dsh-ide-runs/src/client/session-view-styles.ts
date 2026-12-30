/**
 * **会话视图**的 CSS（pass3 票 01）：页签条 / 工具栏 / 视图页签 / 内容 / 空态。
 *
 * 为什么不全内联：`:hover` / `.is-active` / `:focus-visible` 是交互手感的一部分，
 * 内联 style 写不了伪类。注入方式和 `services-styles.ts` 一样：按 id 幂等插一个
 * `<style>`，卸载时移除。
 *
 * ★ 类名全部留在 `dsh-runs-` 命名空间（跨包不会撞车，见根级
 * `test/css-namespace.test.mjs`）；颜色/边框只走 `--dsw-*` 令牌。
 *
 * ★ 密度（spec pass3 §E）：页签条 22px + 工具栏 22px + 视图页签 22px = 3 行，
 *   200–300px 高的窗口里内容区仍然拿得到足够高度；**不允许**再出现第四行标题。
 */

/** 样式元素 id（幂等用）。 */
const STYLE_ID = 'dsh-devtools-runs-session-view'

/** 全部 CSS。 */
const CSS = `
/* ── 骨架：纵向三段（页签 / 工具栏 + 视图页签 / 内容） ── */
.dsh-runs-session-view {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
}

/* ── 第 1 行：会话页签条（横向滚动，长列表不撑破窗口） ── */
.dsh-runs-session-tabs {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 22px;
  min-width: 0;
  padding: 0 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.dsh-runs-session-tabs::-webkit-scrollbar { display: none; }

/* 页签 = 主体按钮 + 一颗 ×（和工作台页签同一结构，关的时候不会误触切换）。 */
.dsh-runs-session-tab {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh-runs-session-tab:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-runs-session-tab.is-active {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l3);
}
.dsh-runs-session-tab-main {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 100%;
  max-width: 220px;
  padding: 0 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-runs-session-tab-main:focus-visible,
.dsh-runs-session-view-tab:focus-visible,
.dsh-runs-session-tab-close:focus-visible {
  outline: 1px solid var(--dsw-alias-brand-primary);
  outline-offset: -1px;
}
.dsh-runs-session-tab-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* preparing 尝试的页签提示（「正在启动…」，比状态点更明确；窄宽度下截断）。 */
.dsh-runs-session-tab-preparing {
  flex: none;
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

/* 会话页签上的状态点（失败 > 运行中 > 已停止；颜色只来自令牌）。 */
.dsh-runs-session-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-label-dimmed);
}
.dsh-runs-session-dot.is-running { background: var(--dsw-alias-state-success-primary); }
.dsh-runs-session-dot.is-failed { background: var(--dsw-alias-state-error-primary); }
.dsh-runs-session-dot.is-stopped { background: var(--dsw-alias-label-dimmed); }
.dsh-runs-session-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  margin-right: 3px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.dsh-runs-session-tab-close:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

/* ── 会话页签的面板 ── */
.dsh-runs-session-panel {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

/* ── 第 2 行：工具栏（动作由 SlotToolbar 提供，本零件只给位置） ── */
.dsh-runs-session-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 22px;
  min-width: 0;
  padding: 0 2px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}

/* ── 第 3 行：视图页签（只有 ≥2 个视图时渲染） ── */
.dsh-runs-session-views {
  flex: none;
  display: flex;
  align-items: stretch;
  gap: 2px;
  height: 22px;
  min-width: 0;
  padding: 0 4px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.dsh-runs-session-views::-webkit-scrollbar { display: none; }
.dsh-runs-session-view-tab {
  flex: none;
  padding: 0 10px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-runs-session-view-tab:hover { color: var(--dsw-alias-label-primary); }
/* 活动视图：加粗 + 主色 + 品牌色内阴影下划线（不会被父边框裁掉）。 */
.dsh-runs-session-view-tab.is-active {
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  box-shadow: inset 0 -2px 0 0 var(--dsw-alias-brand-primary);
}

/* ── 内容：当前会话 × 当前视图（撑满剩余高度） ── */
.dsh-runs-session-body {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* ── 空态：没有会话时说明下一步做什么（不是白屏） ── */
.dsh-runs-session-empty {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 12px;
  text-align: center;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-runs-session-empty-title { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-runs-session-empty-hint { font-size: 11px; }
`

/**
 * 装上会话视图样式（重复调用无副作用）。
 *
 * @returns 卸载函数（SSR / 没有 document 时是 no-op）。
 */
export function installSessionStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  if (document.getElementById(STYLE_ID) !== null) return () => undefined
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}
