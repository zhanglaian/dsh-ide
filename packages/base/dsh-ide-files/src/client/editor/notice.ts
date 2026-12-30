/**
 * 编辑器里的一次性提示条。
 *
 * 为什么不用 React：提示发生在 CodeMirror 的事件处理里（移动被拒绝 / 语法会坏 /
 * 找不到符号），那一层没有 React 上下文；为了一个 2.6 秒的提示去搭一套状态管理
 * 不划算。直接往编辑器 DOM 里塞一个节点，样式走 `styles.ts` 注入的 CSS。
 *
 * ⚠️ 节点必须挂在 `view.dom` 里：编辑器被卸载时它跟着消失，不会有「插件关了、
 * 提示条还挂在页面上」的孤儿节点。
 */
import type { EditorView } from '@codemirror/view'

/** 提示条类名（CSS 在 `styles.ts`，跨包唯一性由根测试守）。 */
const NOTICE_CLASS = 'dsh-files-editor-notice'

/** 自动消失时间（毫秒）。够看清一句话，又不至于挡着下一次操作。 */
const NOTICE_MS = 2600

/**
 * 显示一条提示（覆盖上一条，不会叠成一列）。
 *
 * @param view - 编辑器。
 * @param message - 文案（已经过 `t()`）。
 */
export function showEditorNotice(view: EditorView, message: string): void {
  if (!view.dom.isConnected) return
  const existing = view.dom.querySelector(`.${NOTICE_CLASS}`)
  if (existing !== null) existing.remove()
  const node = document.createElement('div')
  node.className = NOTICE_CLASS
  node.textContent = message
  node.setAttribute('role', 'status')
  view.dom.append(node)
  window.setTimeout(() => {
    node.remove()
  }, NOTICE_MS)
}
