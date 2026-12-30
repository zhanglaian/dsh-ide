/**
 * Inline Assistant 浮层「卸载清理」的叶子端口（参照 location-chooser-port）。
 *
 * CodeEditor 卸载时必须收掉挂在 `view.dom` 上的浮层并 abort 在途请求；但直接
 * import 浮层实现会把 React DOM / API 拖进编辑器的依赖图。这里只留一个无依赖
 * 端口，由 `inline-assist.tsx` 在模块求值时注册真正的清理函数。
 */

type InlineAssistCloser = (view: unknown) => void

/** 真正的清理函数（浮层模块加载后注册）。 */
let closer: InlineAssistCloser | undefined

/**
 * 注册清理函数（由 inline-assist.tsx 调一次）。
 *
 * @param close - 清理函数（幂等）。
 */
export function registerInlineAssistCloser(close: InlineAssistCloser): void {
  closer = close
}

/**
 * 清理某个编辑器视图上的 Inline Assistant 浮层（没打开/模块未加载时 no-op）。
 *
 * @param view - 被销毁的 EditorView。
 */
export function disposeInlineAssistForView(view: unknown): void {
  closer?.(view)
}
