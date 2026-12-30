/**
 * 右键菜单**根包裹元素**的样式（`pane-menu.tsx`）。
 *
 * ## 只补一件事：层级
 *
 * 菜单列表不再走平台的 portal 列表（见 `pane-menu.tsx` 的文件头），而是就地
 * 绝对定位在 0×0 的 fixed 包裹元素里。平台的 portal 列表自带 `z-index: 1100`，
 * 就地渲染的没有 —— 不补这一条，菜单会被底部工作台（宿主层 `z-index: 25` /
 * 面板 `40`）盖住。菜单必须永远在最上层。
 *
 * ⚠️ 根元素是 0×0 的定位盒子，不能写 `overflow` / `max-height` / 背景：
 *    尺寸与卡片外观全归列表自己（平台 `Menu` 的 `.list`）。
 */
const STYLE_ID = 'dsh-devtools-runs-pane-menu'

const CSS = `
/* 菜单的根包裹元素：0×0、fixed、由平台按 anchorPoint 内联写 left/top。 */
.dsh-runs-pane-menu-root {
  z-index: 1100;
}
`

/**
 * 注入一次样式（幂等；SSR 时什么都不做）。
 */
export function installPaneMenuStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  document.head.append(style)
}
