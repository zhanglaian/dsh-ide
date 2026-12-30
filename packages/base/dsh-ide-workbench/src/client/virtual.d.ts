/**
 * 构建期虚拟模块（见 `tsdown.config.ts`）。
 *
 * `virtual:xterm-css` 导出 `@xterm/xterm/css/xterm.css` 的**原文**。xterm 少了
 * 这份样式表就不是"丑一点"，而是直接坏掉：输入用的 textarea 会当普通元素渲染
 * 出来、终端正文被挤下去、滚动视口塌成 0 高。所以它跟着懒加载块一起下发。
 */
declare module 'virtual:xterm-css' {
  /** 样式表原文。 */
  const css: string
  export default css
}
