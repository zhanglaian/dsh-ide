/**
 * 已挂载文件编辑器缓冲区的最小登记表（重命名跨文件编辑用）。
 *
 * 文件页签只有当前可见的左右两栏真正挂载 `CodeEditor`；未挂载的文件没有本地
 * 草稿，重命名时直接改磁盘。这里按「会话 + 工作区相对路径」记下当前 EditorView，
 * 让重命名把 WorkspaceEdit 应用到可见编辑器（保持撤销栈与未保存标记），而不是
 * 写完磁盘后让打开着的编辑器继续显示旧文本。
 */
import type { EditorView } from '@codemirror/view'

/** 键：`sessionId + NUL + path`。 */
function bufferKeyOf(sessionId: string, path: string): string {
  return `${sessionId}\u0000${path}`
}

const views = new Map<string, Set<EditorView>>()

/**
 * 登记一个已挂载编辑器；返回注销函数（组件卸载 / 换文件时调用）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param view - 该文件的 CodeMirror 视图。
 * @returns 幂等注销函数。
 */
export function registerEditorBuffer(sessionId: string, path: string, view: EditorView): () => void {
  const key = bufferKeyOf(sessionId, path)
  const bucket = views.get(key) ?? new Set<EditorView>()
  bucket.add(view)
  views.set(key, bucket)
  let active = true
  return () => {
    if (!active) return
    active = false
    const current = views.get(key)
    if (current === undefined) return
    current.delete(view)
    if (current.size === 0) views.delete(key)
  }
}

/**
 * 取某个文件当前挂载的编辑器视图（分栏时可能两份；顺序 = 挂载顺序）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns 视图数组（没有时为空）。
 */
export function editorBuffersOf(sessionId: string, path: string): readonly EditorView[] {
  return [...(views.get(bufferKeyOf(sessionId, path)) ?? [])]
}
