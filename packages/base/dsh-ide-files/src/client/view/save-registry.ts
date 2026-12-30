/**
 * **挂载中的文档 → 它的保存函数**登记表。
 *
 * ## 为什么需要它
 *
 * "关页签"这件事发生在 `FileTabView` 里，而"保存"这个动作只有 `useFileDoc`
 * 手边才有（文本草稿、版本令牌、冲突状态都在那个 hook 的 state 里）。两者之间
 * 隔着一整棵 React 树，又不能在关页签时去 DOM 里找保存按钮点一下。
 *
 * 所以文档挂载时把 `save` 登记进来，关页签的对话框按 `sessionId + path` 取出来用。
 *
 * ## 为什么单独一个文件
 *
 * `document.ts` 依赖宿主 API / React，单测里 import 它要拖一大串东西进来。
 * 这里只有一张 `Map` 和三个纯函数，`node --test` 可以直接测（见
 * `test/client/save-registry.test.mjs`）。
 *
 * ## 同一个文件的多个视图
 *
 * 同一个文件可能同时开着两份（右栏内嵌视图 + 内容区页签），各有一份 `save`。
 * 登记采用"**后登记的生效**"：关页签时保存的应当是最新挂上来的那一份。
 * 注销时比对函数身份，避免先挂上的视图卸载时把后来者的入口一起删掉。
 */

/** 登记键：`sessionId\u0000path`（和 `document.ts` 的脏登记同一个约定）。 */
function keyOf(sessionId: string, path: string): string {
  return `${sessionId}\u0000${path}`
}

/** 保存入口表。 */
const savers = new Map<string, () => Promise<boolean>>()

/**
 * 登记一个文件的保存入口。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param save - 保存函数；返回 `true` = 真的写成功了。
 * @returns 注销函数（组件卸载时调用）。
 */
export function registerSaver(sessionId: string, path: string, save: () => Promise<boolean>): () => void {
  const key = keyOf(sessionId, path)
  savers.set(key, save)
  return () => {
    // 比身份：同一文件后挂上的视图已经把自己的入口写进来了，别把它删掉。
    if (savers.get(key) === save) savers.delete(key)
  }
}

/**
 * 这个文件现在有没有可用的保存入口。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns 有则为 `true`。
 */
export function canSavePath(sessionId: string, path: string): boolean {
  return savers.has(keyOf(sessionId, path))
}

/**
 * 保存一个文件（关页签对话框的"保存并关闭"用）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns 保存成功为 `true`；没有入口、或保存失败（冲突 / 宿主报错）为 `false`。
 */
export async function savePath(sessionId: string, path: string): Promise<boolean> {
  const save = savers.get(keyOf(sessionId, path))
  if (save === undefined) return false
  return save()
}
