/**
 * 任务中心的**模块级 store**。
 *
 * 和 `project-config/toolchain-download.ts` 同一先例：任务可能由工作台里的轮询器写、
 * 由项目配置弹窗写、也可能由将来别的插件写，它们在 React 树上没有共同 Provider。
 * 模块级 store + `useSyncExternalStore` 是仓库既有的跨挂载点共享方式。
 *
 * ## 不变式
 *
 * 1. **同一 id 只有一条记录**；`beginTask` 重复调用是「更新」而不是「再来一条」。
 * 2. 快照数组**只在内容变化时换引用**（`useSyncExternalStore` 要求稳定快照）。
 * 3. 已结束的记录保留，但每个会话最多 12 条 —— 状态条不是日志，滚太远没有意义。
 * 4. store 不认识 React、远端和 locale；动作闭包由生产方给。
 */
import {
  normalizePercent,
  sortTasks,
  type BeginTaskInput,
  type FinishTaskInput,
  type TaskPatch,
  type TaskProgress,
  type TaskRecord,
} from './model.js'

/** 每个会话最多保留多少条已结束记录。 */
const MAX_FINISHED_PER_SESSION = 12

/** id → 记录。 */
const records = new Map<string, TaskRecord>()

/** 当前快照（排序后的数组；只在新记录时换引用）。 */
let snapshot: readonly TaskRecord[] = []

/** 订阅者。 */
const listeners = new Set<() => void>()

/**
 * 收一下进度对象里的百分比；`message` 原样保留。
 *
 * @param progress - 生产方给的进度。
 * @returns 规范化后的进度；输入为空时 `undefined`。
 */
function progressOf(progress: TaskProgress | undefined): TaskProgress | undefined {
  if (progress === undefined) return undefined
  const percent = normalizePercent(progress.percent)
  const bytes =
    progress.bytes === undefined || !Number.isFinite(progress.bytes.done) || progress.bytes.done < 0
      ? undefined
      : {
          done: progress.bytes.done,
          ...(progress.bytes.total === undefined || !Number.isFinite(progress.bytes.total) || progress.bytes.total <= 0
            ? {}
            : { total: progress.bytes.total }),
        }
  return {
    ...(percent === undefined ? {} : { percent }),
    ...(progress.message === undefined ? {} : { message: progress.message }),
    ...(bytes === undefined ? {} : { bytes }),
  }
}

/** 通知订阅者并刷新快照。 */
function emit(): void {
  snapshot = sortTasks([...records.values()])
  for (const listener of [...listeners]) listener()
}

/**
 * 只保留每个会话最近 {@link MAX_FINISHED_PER_SESSION} 条已结束记录。
 *
 * 进行中的任务永远保留；删除时从最老的已结束记录开始。
 */
function trimFinished(): void {
  const bySession = new Map<string, TaskRecord[]>()
  for (const record of records.values()) {
    if (record.state === 'running') continue
    const bucket = bySession.get(record.sessionId) ?? []
    bucket.push(record)
    bySession.set(record.sessionId, bucket)
  }
  for (const bucket of bySession.values()) {
    if (bucket.length <= MAX_FINISHED_PER_SESSION) continue
    bucket.sort((left, right) => (left.endedAt ?? left.startedAt) - (right.endedAt ?? right.startedAt))
    for (const stale of bucket.slice(0, bucket.length - MAX_FINISHED_PER_SESSION)) records.delete(stale.id)
  }
}

/**
 * 开始（或刷新）一条任务。
 *
 * 同 id 的记录已经存在时更新它并保留第一次的 `startedAt`；记录已结束则视为新一
 * 轮，时间戳从头算。**没有传的字段会被清掉**（例如取消后不再带动作按钮），
 * 这样调用方不用记上一次写了什么。
 *
 * @param input - 任务内容。
 * @returns 写入后的记录。
 */
export function beginTask(input: BeginTaskInput): TaskRecord {
  const existing = records.get(input.id)
  const startedAt = existing?.state === 'running' ? existing.startedAt : (input.startedAt ?? Date.now())
  const progress = progressOf(input.progress)
  const next: TaskRecord = {
    id: input.id,
    sessionId: input.sessionId,
    source: input.source,
    title: input.title,
    state: 'running',
    startedAt,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.hint === undefined ? {} : { hint: input.hint }),
    ...(progress === undefined ? {} : { progress }),
    ...(input.actions === undefined ? {} : { actions: input.actions }),
  }
  records.set(input.id, next)
  trimFinished()
  emit()
  return next
}

/**
 * 更新一条**进行中**的任务。已结束的记录不会被更新（防止迟到的轮询把完成态
 * 改回进行中）。
 *
 * @param id - 任务 id。
 * @param patch - 要改的字段。
 * @returns 是否真的更新了。
 */
export function updateTask(id: string, patch: TaskPatch): boolean {
  const existing = records.get(id)
  if (existing === undefined || existing.state !== 'running') return false
  const progress = patch.progress === undefined ? existing.progress : progressOf(patch.progress)
  const next: TaskRecord = {
    ...existing,
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.detail === undefined ? {} : { detail: patch.detail }),
    ...(patch.hint === undefined ? {} : { hint: patch.hint }),
    ...(progress === undefined ? {} : { progress }),
    ...(patch.actions === undefined ? {} : { actions: patch.actions }),
  }
  records.set(id, next)
  emit()
  return true
}

/**
 * 结束一条任务。
 *
 * 记录不存在时静默返回 —— 任务中心不该因为某条后台任务从没被看见就抛错。
 *
 * @param id - 任务 id。
 * @param input - 结束状态与收尾文案。
 * @returns 写入后的记录；原本不存在时 `undefined`。
 */
export function finishTask(id: string, input: FinishTaskInput): TaskRecord | undefined {
  const existing = records.get(id)
  if (existing === undefined) return undefined
  const progress =
    input.progress === undefined ? existing.progress : progressOf(input.progress)
  const next: TaskRecord = {
    id: existing.id,
    sessionId: existing.sessionId,
    source: existing.source,
    title: input.title ?? existing.title,
    state: input.state,
    startedAt: existing.startedAt,
    endedAt: input.endedAt ?? Date.now(),
    ...(input.detail === undefined ? (existing.detail === undefined ? {} : { detail: existing.detail }) : { detail: input.detail }),
    ...(input.hint === undefined ? (existing.hint === undefined ? {} : { hint: existing.hint }) : { hint: input.hint }),
    ...(progress === undefined ? {} : { progress }),
    ...(input.actions === undefined
      ? existing.actions === undefined
        ? {}
        : { actions: existing.actions }
      : { actions: input.actions }),
  }
  records.set(id, next)
  trimFinished()
  emit()
  return next
}

/**
 * 删除一条记录（用户手动清除某条已结束任务）。
 *
 * @param id - 任务 id。
 */
export function removeTask(id: string): void {
  if (!records.delete(id)) return
  emit()
}

/**
 * 清掉一个会话里所有已结束的记录。
 *
 * @param sessionId - 会话 id。
 * @returns 删掉的数量。
 */
export function clearFinished(sessionId: string): number {
  let removed = 0
  for (const [id, record] of [...records]) {
    if (record.sessionId !== sessionId || record.state === 'running') continue
    records.delete(id)
    removed += 1
  }
  if (removed > 0) emit()
  return removed
}

/**
 * 清掉一个会话里所有**进行中**的记录。
 *
 * 状态条关掉时轮询也停了；再打开时上一轮的进行中记录已经没人能收尾，留着就是
 * 永远转圈的幽灵。已完成的保留（用户可能还想看刚才失败在哪）。
 *
 * @param sessionId - 会话 id。
 * @returns 删掉的数量。
 */
export function clearRunningTasks(sessionId: string): number {
  let removed = 0
  for (const [id, record] of [...records]) {
    if (record.sessionId !== sessionId || record.state !== 'running') continue
    records.delete(id)
    removed += 1
  }
  if (removed > 0) emit()
  return removed
}

/**
 * 清掉一个会话的全部记录（切换会话时用；进行中的也不例外）。
 *
 * @param sessionId - 会话 id。
 */
export function clearSessionTasks(sessionId: string): void {
  let removed = 0
  for (const [id, record] of [...records]) {
    if (record.sessionId !== sessionId) continue
    records.delete(id)
    removed += 1
  }
  if (removed > 0) emit()
}

/** 订阅任务变化。 */
export function subscribeTasks(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 只读快照（引用稳定，供 `useSyncExternalStore`）。
 *
 * @returns 排序后的任务数组。
 */
export function tasksSnapshot(): readonly TaskRecord[] {
  return snapshot
}

/** 清空（只有测试用）。 */
export function resetTaskStore(): void {
  records.clear()
  emit()
}
