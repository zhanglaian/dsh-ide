/**
 * 「服务」面板的一点点 CSS（伪类 + 分隔条）。
 *
 * 为什么不全走内联样式：`style` 里写不了 `:hover` / `[data-dragging]`。而这些
 * 交互恰恰是 IDEA 那种"图标按钮悬停才亮、分隔条按下变蓝"的手感，缺了会显得
 * 死板。注入方式和 `dsh-ide-files` 的 `installStyles()` 一样：按 id 幂等
 * 插一个 `<style>`。
 */

/** 样式 id（幂等用）。 */
const STYLE_ID = 'dsh-devtools-runs-services'

const CSS = `
.dsh-runs-svc-tool {
  transition: background 120ms ease, color 120ms ease;
}
.dsh-runs-svc-tool:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-runs-svc-tool:active:not(:disabled) {
  background: var(--dsw-alias-bg-multi-select);
}
.dsh-runs-svc-tool:focus-visible {
  outline: 1px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}

/*
 * 实例状态点（「运行中的服务」列表与详情条共用）。
 *
 * 颜色语义和 IDEA 一致：绿=运行中、黄=启动/停止中、蓝=排队、红=失败。
 * 用内联 width/height 会重复写，所以统一放这里。
 */
.dsh-runs-svc-dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-label-dimmed);
}
.dsh-runs-svc-dot.is-running {
  background: var(--dsw-alias-state-success-primary);
}
.dsh-runs-svc-dot.is-starting,
.dsh-runs-svc-dot.is-stopping {
  background: var(--dsw-alias-state-warn-primary);
}
.dsh-runs-svc-dot.is-queued {
  background: var(--dsw-alias-brand-primary);
}
.dsh-runs-svc-dot.is-failed {
  background: var(--dsw-alias-state-error-primary);
}
.dsh-runs-svc-dot.is-stopped {
  background: var(--dsw-alias-label-dimmed);
}

/*
 * 分隔条：视觉上 1px，命中区 7px（鼠标好抓）。
 * hover / 拖动 / 键盘聚焦时变品牌色，明确"这条能拖"。
 */
.dsh-runs-svc-split {
  flex: 0 0 auto;
  width: 7px;
  margin: 0 -3px;
  cursor: col-resize;
  position: relative;
  z-index: 1;
  touch-action: none;
  align-self: stretch;
  background: transparent;
}
.dsh-runs-svc-split::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 1px;
  background: var(--dsw-alias-border-l2);
  transition: background 120ms ease;
}
.dsh-runs-svc-split:hover::after,
.dsh-runs-svc-split[data-dragging='true']::after,
.dsh-runs-svc-split:focus-visible::after {
  background: var(--dsw-alias-brand-primary);
  left: 2px;
  width: 3px;
}
.dsh-runs-svc-split:focus-visible {
  outline: none;
}
`

/**
 * 装上样式（重复调用无副作用）。
 * @returns 卸载函数。
 */
export function installServicesStyles(): () => void {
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
