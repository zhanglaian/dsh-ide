/**
 * 编辑器页签条的**自绘**横向滚动条几何。
 *
 * ## 为什么要自绘
 *
 * 页签一多，`tablist` 会横向溢出。原生滚动条在这里做不到用户要的效果：
 * 实测（Chrome 1160x900、6 个页签、`overflow-x: auto`）——
 *
 * | 写法 | 结果 |
 * |---|---|
 * | `scrollbar-width: none` + `::-webkit-scrollbar{display:none}` | 溢出**完全没提示**（用户："超出了没有出现滚动条"） |
 * | `scrollbar-width: thin` + `scrollbar-color` | macOS 走 overlay，厚度 **0px**，平时看不见 |
 * | 只留 `::-webkit-scrollbar{height:5px}` | 厚度 5px ✔ 但**一直**在，太显眼（用户："不要那么明显"） |
 * | 上面再加 `:hover::-webkit-scrollbar-thumb` | ★ **不重绘** —— 悬停/加 class 都不变（像素级验证过） |
 *
 * 原生滚动条是滚动条绘制器画的，**祖先的 hover/class 不会让它重绘**。所以"鼠标放上去
 * 才出现"只能自绘：把原生那条藏掉，画一个普通元素当滑块，它的 `opacity` 交给 CSS
 * 的 `:hover` 管（普通元素当然会重绘）。
 *
 * 这个文件只放**纯几何**（好测），DOM 同步在 `FileTabView.tsx` 的 `GroupScrollbar`。
 */

/** 滑块的最小宽度（px）—— 页签特别多时滑块也不能细成一根线。 */
export const MIN_THUMB = 24

/** 自绘滚动条的输入。 */
export interface ScrollbarInput {
  /** 可视宽度。 */
  clientWidth: number
  /** 内容宽度。 */
  scrollWidth: number
  /** 当前横向滚动量。 */
  scrollLeft: number
  /** 轨道宽度（= 页签条的可视宽度）。 */
  trackWidth: number
}

/** 自绘滚动条的输出：滑块宽度与偏移。 */
export interface ScrollbarMetrics {
  /** 滑块宽度（px）。 */
  width: number
  /** 滑块在轨道里的横向偏移（px）。 */
  x: number
}

/**
 * 算滑块几何。
 *
 * @param input - 尺寸与滚动量。
 * @returns 滑块几何；**没有溢出**（或轨道宽度为 0）时返回 `null` = 不该画。
 */
export function scrollbarMetrics(input: ScrollbarInput): ScrollbarMetrics | null {
  const max = input.scrollWidth - input.clientWidth
  if (max <= 1 || input.trackWidth <= 0) return null
  const width = Math.max(MIN_THUMB, Math.round((input.clientWidth / input.scrollWidth) * input.trackWidth))
  const travel = Math.max(0, input.trackWidth - width)
  const ratio = Math.min(1, Math.max(0, input.scrollLeft / max))
  return { width, x: Math.round(ratio * travel) }
}
