/**
 * 「停在断点 → 打开源码并滚到那一行」—— IDEA 的行为。
 *
 * 调试面板只负责显示调用栈；用户真正想看的是**源码上下文**。所以 runs 那边的
 * 调试状态流一进入 `paused`（且栈顶能映射到工作区里的某个文件），这里就把那个
 * 文件在内容区打开：
 *
 * - 文件已经开着 → 只**切到那个页签**，不重新打开（重开会换 `seq`，把 CodeMirror
 *   整个重挂 —— 滚动位置 / 光标 / 撤销历史全丢）；
 * - 没开着 → 按**固定页签**打开（不占预览槽，不会被下一次单击替换掉），
 *   `openFile()` 内部会顺手把内容区切到「文件」组。
 *
 * 行高亮和滚动由 `editor/debug.ts` 负责（它订阅同一个调试状态）。
 */
import { workspaceRootOf } from '../api.js'
import { activateTab, fileTabsState, openFile, selectTab } from '../tabs/store.js'
import type { EditorDebugApi } from './debug-api.js'

/**
 * 装上跳转逻辑。
 *
 * @param api - runs 提供的调试面。
 * @returns 卸载函数。
 */
export function installDebugJump(api: EditorDebugApi): () => void {
  return api.onPause((sessionId, pause) => {
    void openPausedSource(sessionId, pause.path)
  })
}

/**
 * 把某个暂停位置的源码打开 / 激活。
 *
 * @param sessionId - 会话 id。
 * @param rawPath - 工作区相对路径（可能带反斜杠）。
 */
async function openPausedSource(sessionId: string, rawPath: string): Promise<void> {
  const path = rawPath.replaceAll('\\', '/')
  const state = fileTabsState()
  /*
   * ★ 只处理"当前会话"的暂停。
   *
   *   调试会话是**按工作区**的：宿主里可能还有别的工作区的调试会话在跑，
   *   那边的断点命中也会推过来。不设这道闸，用户在当前会话里敲字，内容区会
   *   突然打开另一个项目的文件（还会把 store 的当前会话切过去）。
   */
  if (state.sessionId !== undefined && state.sessionId !== sessionId) return
  const open = [...(state.preview === undefined ? [] : [state.preview]), ...state.pinned]
  const existing = open.find((tab) => tab.target.sessionId === sessionId && tab.target.path === path)
  if (existing !== undefined) {
    selectTab(existing.id)
    // 用户可能正停在「对话」上：点一下我们自己的页签，切回编辑器（和用户手点等价）。
    activateTab()
    return
  }
  /*
   * 根只用来拼给人看的绝对路径；拿不到就退回空串（打开本身走宿主按会话解析）。
   * 先看已经开着的同会话页签（它们的 `target.root` 是现成的），没有再问宿主。
   */
  const knownRoot = open.find((tab) => tab.target.sessionId === sessionId)?.target.root
  const root = knownRoot ?? (await workspaceRootOf(sessionId)) ?? ''
  // `openFile` 内部会 `setActiveSession` + 激活「文件」页签。
  openFile({ sessionId, path, root }, 'pin')
}
