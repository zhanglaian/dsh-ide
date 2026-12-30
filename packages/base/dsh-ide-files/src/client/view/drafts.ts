/**
 * 未保存草稿的**进程内**缓存 —— 按「页签身份」`sessionId + path + seq` 隔离。
 *
 * ## 为什么需要它
 *
 * `useFileDoc` 的文本/保存态原本是组件局部 state。平台的「对话 / 编辑器」是
 * 互斥渲染的内容视图：切到对话时整个 `FileTabView` 卸载，组件里的未保存内容
 * 随之丢失，切回来只能从磁盘重读。这里把「有未保存改动」的文档快照放到组件
 * 之外，卸载时不清、显式关闭/重载/保存成干净稿时才清。
 *
 * ## 键 = 页签身份，不是「会话 + 路径」
 *
 * - `seq` 是 `openFile` 每次打开（含重新打开）生成的新值；同一个文件被关掉后
 *   再打开会换 `seq`，旧草稿绝不能复活到新打开的页签上。
 * - 同一个页签在分栏两栏 / 右栏内嵌预览 + 内容区页签里同时挂载时 `seq` 相同，
 *   因此它们**共享**同一份草稿（单一事实来源，不会互相覆盖）。
 * - 同一路径的固定页签与预览页签是两次打开，`seq` 不同 → 各自隔离，互不覆盖。
 * - `sessionId` 在键里：不同会话的同名相对路径互不相干，不会串会话。
 *
 * ## 只存「脏」稿
 *
 * 不变量：`putDraft` 只接受 `text !== saved`（否则等价于清掉草稿）。
 * 干净文档没有草稿：卸载后重新挂载会从磁盘重读，拿到外部改动后的新内容。
 * 于是 `isPathDirty` 可以只数草稿：草稿在 → 文件仍然 dirty；没有草稿 → 干净。
 *
 * ## 挂载/卸载生命周期
 *
 * - 视图卸载**不**清草稿（切换内容视图、分栏收起、右侧面板切换都算）。
 * - 清理由调用方显式触发：
 *   - `tabs/store.ts`：关页签、关闭其它/右侧/全部、重新打开（换 seq）、
 *     会话被 LRU 淘汰、插件卸载；
 *   - `useFileDoc`：显式「从磁盘重新载入」、保存到干净、撤销回磁盘版本。
 *
 * 本模块不 import React / API，方便直接单测。
 */

/** 识别一个页签的元组。 */
export interface DraftIdentity {
  /** 会话 id。 */
  readonly sessionId: string
  /** 工作区相对路径（文档页签里是 URI，但只读文档不会产生草稿）。 */
  readonly path: string
  /** 这次打开的序号（`FileTarget.seq`）。 */
  readonly seq: number
}

/**
 * 一份未保存草稿的内容快照。
 *
 * 只带恢复编辑器所需的「文档内容层」字段；`saving` / `notice` 是瞬态，不存。
 */
export interface DraftSnapshot {
  /** 当前文本（一律 LF —— 与 `DocState.text` 的不变量一致）。 */
  readonly text: string
  /** 草稿所基于的磁盘文本（LF）。 */
  readonly saved: string
  /** 最近一次已知的文件字节数。 */
  readonly bytes: number | undefined
  /** 磁盘行尾（状态栏显示用）。 */
  readonly eol: 'lf' | 'crlf' | undefined
  /** 最近一次保存成功时刻（可缺省）。 */
  readonly savedAt: number | undefined
  /** 恢复时用哪种渲染：普通文本编辑器还是 HTML 源码。 */
  readonly kind: 'text' | 'html'
}

/** 仓库里的记录：快照 + 身份。 */
interface DraftRecord extends DraftIdentity, DraftSnapshot {}

/** 组装草稿键。分隔符用 NUL（与脏登记、页签身份的约定一致）。 */
export function draftKeyOf(sessionId: string, path: string, seq: number): string {
  return `${sessionId}\u0000${path}\u0000${String(seq)}`
}

/** 组装「文件级」键（一个文件可能有多份不同 seq 的草稿）。 */
function pathKeyOf(sessionId: string, path: string): string {
  return `${sessionId}\u0000${path}`
}

/** 草稿表：`sessionId\0path\0seq` → 记录。 */
const drafts = new Map<string, DraftRecord>()

/** 文件级脏计数：`sessionId\0path` → 草稿份数（>0 即 dirty）。 */
const dirtyPaths = new Map<string, number>()

/** 草稿内容变化订阅者（同页签的其它视图靠它同步）。 */
const draftListeners = new Set<() => void>()

/** 文件 dirty 状态变化订阅者（页签圆点 / beforeunload）。 */
const dirtyListeners = new Set<() => void>()

/** 通知草稿订阅者。 */
function notifyDrafts(): void {
  for (const listener of [...draftListeners]) listener()
}

/** 通知 dirty 订阅者。 */
function notifyDirty(): void {
  for (const listener of [...dirtyListeners]) listener()
}

/**
 * 记一份未保存草稿（覆盖同键的旧草稿）。
 *
 * @param identity - 页签身份。
 * @param snapshot - 草稿内容；`text === saved` 时等价于清掉草稿。
 */
export function putDraft(identity: DraftIdentity, snapshot: DraftSnapshot): void {
  if (snapshot.text === snapshot.saved) {
    clearDraft(identity.sessionId, identity.path, identity.seq)
    return
  }
  const key = draftKeyOf(identity.sessionId, identity.path, identity.seq)
  const existing = drafts.get(key)
  if (
    existing !== undefined &&
    existing.text === snapshot.text &&
    existing.saved === snapshot.saved &&
    existing.bytes === snapshot.bytes &&
    existing.eol === snapshot.eol &&
    existing.savedAt === snapshot.savedAt &&
    existing.kind === snapshot.kind
  ) {
    return
  }
  drafts.set(key, { ...identity, ...snapshot })
  if (existing === undefined) {
    const pathKey = pathKeyOf(identity.sessionId, identity.path)
    const before = dirtyPaths.get(pathKey) ?? 0
    dirtyPaths.set(pathKey, before + 1)
    if (before === 0) notifyDirty()
  }
  notifyDrafts()
}

/**
 * 清掉某个页签身份的草稿。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param seq - 这次打开的序号。
 * @returns 真的清掉了一份草稿时为 `true`。
 */
export function clearDraft(sessionId: string, path: string, seq: number): boolean {
  const key = draftKeyOf(sessionId, path, seq)
  const existing = drafts.get(key)
  if (existing === undefined) return false
  drafts.delete(key)
  const pathKey = pathKeyOf(sessionId, path)
  const before = dirtyPaths.get(pathKey) ?? 0
  const left = before - 1
  if (left <= 0) {
    dirtyPaths.delete(pathKey)
    notifyDirty()
  } else {
    dirtyPaths.set(pathKey, left)
  }
  notifyDrafts()
  return true
}

/**
 * 读某个页签的草稿快照。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param seq - 这次打开的序号。
 * @returns 草稿；没有时 `undefined`。
 */
export function getDraft(sessionId: string, path: string, seq: number): DraftSnapshot | undefined {
  return drafts.get(draftKeyOf(sessionId, path, seq))
}

/**
 * 清掉一个会话的全部草稿（会话被 LRU 淘汰 / 插件卸载时）。
 *
 * @param sessionId - 会话 id。
 * @returns 清掉的草稿份数。
 */
export function clearDraftsForSession(sessionId: string): number {
  const doomed: DraftRecord[] = []
  for (const record of drafts.values()) {
    if (record.sessionId === sessionId) doomed.push(record)
  }
  if (doomed.length === 0) return 0
  const dirtyChanged = new Set<string>()
  for (const record of doomed) {
    drafts.delete(draftKeyOf(record.sessionId, record.path, record.seq))
    const pathKey = pathKeyOf(record.sessionId, record.path)
    const before = dirtyPaths.get(pathKey) ?? 0
    const left = before - 1
    if (left <= 0) {
      dirtyPaths.delete(pathKey)
      dirtyChanged.add(pathKey)
    } else {
      dirtyPaths.set(pathKey, left)
    }
  }
  if (dirtyChanged.size > 0) notifyDirty()
  notifyDrafts()
  return doomed.length
}

/**
 * 清掉所有草稿（插件卸载 / 测试重置）。
 */
export function clearAllDrafts(): void {
  if (drafts.size === 0 && dirtyPaths.size === 0) return
  drafts.clear()
  dirtyPaths.clear()
  notifyDirty()
  notifyDrafts()
}

/**
 * 订阅草稿内容变化（同页签多视图同步用）。
 *
 * @param listener - 变化时调用。
 * @returns 退订函数。
 */
export function subscribeDraftChanges(listener: () => void): () => void {
  draftListeners.add(listener)
  return () => {
    draftListeners.delete(listener)
  }
}

/**
 * 订阅文件 dirty 状态变化（页签圆点 / beforeunload）。
 *
 * 快照是 `isPathDirty(...)` 这个布尔量，稳定可比，适合 `useSyncExternalStore`。
 *
 * @param listener - 变化时调用。
 * @returns 退订函数。
 */
export function subscribeDirty(listener: () => void): () => void {
  dirtyListeners.add(listener)
  return () => {
    dirtyListeners.delete(listener)
  }
}

/**
 * 这个文件现在有未保存的改动吗。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @returns 有则为 `true`（任一 seq 的草稿存在都算）。
 */
export function isPathDirty(sessionId: string, path: string): boolean {
  return (dirtyPaths.get(pathKeyOf(sessionId, path)) ?? 0) > 0
}

/**
 * 一共有几个文件有未保存的改动。
 *
 * @returns 文件数（不同 seq 的同路径草稿算一个文件）。
 */
export function dirtyCount(): number {
  return dirtyPaths.size
}
