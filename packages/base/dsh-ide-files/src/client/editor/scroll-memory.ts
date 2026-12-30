/**
 * 编辑器**滚动位置**的记忆（按会话 + 文件）。
 *
 * ## 为什么需要它
 *
 * 平台的 `conversation.view` 同一时刻只挂一个视图：用户切到「对话」再切回
 * 「编辑器」时，编辑器组件会被**卸载再重建**（文件内容也跟着从宿主重读一遍）。
 * CodeMirror 的滚动位置是视图自己的状态，视图一销毁就没了 —— 用户滚到文件
 * 中间、去对话里问一句、再回来，看到的是文件开头。用户原话："我把一个文件
 * 内容滚动条滚到最下面，切换到对话区再回到编辑器，滚动条有回到最上面开始
 * 位置了。"
 *
 * 这里只记「离开时视口顶部是第几行」，不记像素偏移：文件在别处被改过、
 * 行高变化之后，按行恢复仍然落在同一段内容上；按像素恢复会漂到别的地方。
 *
 * ## 为什么是模块级 Map 而不是 React state
 *
 * 记录发生在滚动事件里（每秒几十次），写 state 会让整棵编辑器树重渲染；
 * 而消费发生在**下一次挂载**，本来就不在同一个 React 生命周期里。模块级
 * Map 加一个上限（{@link SCROLL_MEMORY_MAX}）就够，也不需要持久化到
 * `localStorage`：刷新页面后文件本来就会重新打开，不是"切换视图"这件事。
 */

/** 同时记住多少个文件的滚动位置（超出按最久未用淘汰）。 */
export const SCROLL_MEMORY_MAX = 400

/**
 * 一条滚动记忆。
 *
 * `line` 是 1 起的行号，表示"离开时视口最上面那一行"。恢复到**这一行的行首**
 * 已经在视觉上等价；不需要（也不该）记行内像素偏移。
 */
export interface ScrollMemory {
  /** 视口顶部所在的行（1 起）。 */
  readonly line: number
}

/**
 * 记忆表。`Map` 保序：命中时删了再插到队尾，就是 LRU。
 *
 * key 由 {@link scrollKey} 生成 —— 会话 + 归一后的路径。同一个文件分栏显示
 * 两次时共用一条记忆（最后一次离开的位置生效）：它们看的是同一份文档，位置
 * 本来就该一致，也不存在两份记忆互相覆盖的抖动。
 */
const memory = new Map<string, ScrollMemory>()

/**
 * 组装记忆键。
 *
 * 路径里的反斜杠归一成正斜杠（Windows 上同一文件可能两种写法都出现过），
 * 会话 id 原样保留（不同会话解析出不同的工作区根，同名路径不是同一份文件）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns 记忆键。
 */
export function scrollKey(sessionId: string, path: string): string {
  return `${sessionId}\u0000${path.replaceAll('\\', '/')}`
}

/**
 * 记下某个文件的滚动位置。
 *
 * 行号非法（`NaN` / 小于 1 / 非整数）时**不写**：宁可下次从顶部开始，也不要
 * 因为一条坏记录把用户送到不存在的行。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param memoryValue - 记忆。
 */
export function rememberScroll(sessionId: string, path: string, memoryValue: ScrollMemory): void {
  const line = Math.trunc(memoryValue.line)
  if (!Number.isFinite(line) || line < 1) return
  const key = scrollKey(sessionId, path)
  memory.delete(key)
  memory.set(key, { line })
  while (memory.size > SCROLL_MEMORY_MAX) {
    const oldest = memory.keys().next()
    if (oldest.done === true) break
    memory.delete(oldest.value)
  }
}

/**
 * 读某个文件上次离开时的滚动位置。
 *
 * 读**不清除**：同一个文件可能被重新挂载多次（切来切去），每次都应该回到
 * 同一个位置；直到用户在新的位置滚动，{@link rememberScroll} 才覆盖它。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns 记忆；没记过时 `undefined`。
 */
export function readScroll(sessionId: string, path: string): ScrollMemory | undefined {
  return memory.get(scrollKey(sessionId, path))
}

/**
 * 忘掉某个文件的位置（文件被删除 / 会话切换后按需清理用）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 */
export function forgetScroll(sessionId: string, path: string): void {
  memory.delete(scrollKey(sessionId, path))
}

/** 清空全部（测试用）。 */
export function resetScrollMemory(): void {
  memory.clear()
}
