/**
 * 一个会话**一条** `runs/console` 流，喂所有槽位缓冲（票 06）。
 *
 * ## 为什么不是每个控制台正文各订一条
 *
 * 宿主 `runs/console` 是**按订阅者**维护游标的流（每个订阅者从 0 重放全量日志），
 * 每个窗口各订一条的话：同一段日志会被重复下载 N 份、同一槽位在多个窗口里可能
 * 处于不同进度。这里按**会话**共享一条流，把帧交给 `buffer.ts` 的
 * `applyConsoleFrame()` 按槽位分发 —— 所有消费者读同一份缓冲。
 *
 * ## 为什么还要「重新挂流」
 *
 * 流只在**有人消费某个槽位**时才需要挂上（没有控制台可见时不该持续推日志）。
 * 但宿主只在**订阅那一刻**从 cursor 0 重放历史：晚挂上来的槽位拿不到之前已经
 * 收到的增量。所以：
 *
 * 1. 本会话第一次有槽位被消费 → 挂流；
 * 2. 流已挂上、又出现一个**从没被跟踪过**的槽位 → 重新挂一次，靠重放补齐它
 *    的历史（`buffer.ts` 的游标表会丢弃已经消费过的增量，不会重复追加）；
 * 3. 最后一个消费者卸载 → **拆流**，但缓冲保留（清空日志的结果在会话内不丢）。
 *
 * ## 槽位引用计数
 *
 * 同一槽位可能同时被运行窗和右栏运行页渲染。按「槽位 → 消费者数」计数，
 * 计数归零才从跟踪集合里移除；会话消费者总数归零才拆流。
 */
import { runsClient } from '../remote.js'
import { applyConsoleFrame } from './buffer.js'

/** 一个会话的共享流状态。 */
interface SessionStream {
  /** 槽位键 → 消费者数。 */
  readonly slots: Map<string, number>
  /** 消费者总数（所有槽位的计数之和）。 */
  refs: number
  /** 流挂着吗。 */
  attached: boolean
  /** 拆流函数（`attached` 时一定有）。 */
  dispose?: (() => void) | undefined
  /** 重挂代次：旧循环看到代次变了就退出，不再往缓冲里写。 */
  token: number
}

/** 会话 → 流状态（拆流后**保留**，缓冲与槽位消费史都在里面）。 */
const sessions = new Map<string, SessionStream>()

/**
 * 跟踪一个槽位（控制台正文挂载时调用一次，返回卸载函数）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @returns 卸载函数（正好调用一次）。
 */
export function trackConsoleSlot(sessionId: string, slotKey: string): () => void {
  const entry = sessions.get(sessionId) ?? { slots: new Map(), refs: 0, attached: false, token: 0 }
  sessions.set(sessionId, entry)
  const firstSlot = !entry.slots.has(slotKey)
  entry.slots.set(slotKey, (entry.slots.get(slotKey) ?? 0) + 1)
  entry.refs += 1
  if (!entry.attached) attach(sessionId, entry)
  else if (firstSlot) reattach(sessionId, entry)

  let released = false
  return () => {
    // 防御重复调用：React 严格模式下 effect 会 mount→unmount→mount。
    if (released) return
    released = true
    const count = entry.slots.get(slotKey) ?? 0
    if (count <= 1) entry.slots.delete(slotKey)
    else entry.slots.set(slotKey, count - 1)
    entry.refs = Math.max(0, entry.refs - 1)
    if (entry.refs > 0) return
    detach(entry)
  }
}

/**
 * 挂上共享流。
 *
 * @param sessionId - 会话 id。
 * @param entry - 会话流状态。
 */
function attach(sessionId: string, entry: SessionStream): void {
  const face = runsClient()
  if (face === undefined) {
    // 客户端还没连上宿主：不标记 attached，下一次有新的槽位跟踪时再试。
    return
  }
  entry.attached = true
  entry.token += 1
  const token = entry.token
  const stream = face.runs.console(sessionId)
  entry.dispose = () => {
    stream.dispose()
  }
  void (async () => {
    try {
      for await (const frame of stream) {
        // 被重挂/拆流了：旧循环不再写（否则两代流会交叉追加）。
        if (entry.token !== token) break
        applyConsoleFrame(sessionId, frame, new Set(entry.slots.keys()))
      }
    } catch {
      // 流断了：保留已有输出；下次挂载会重新挂流并重放。
    }
  })()
}

/**
 * 重新挂流（新槽位需要回填历史）。
 *
 * @param sessionId - 会话 id。
 * @param entry - 会话流状态。
 */
function reattach(sessionId: string, entry: SessionStream): void {
  detach(entry)
  attach(sessionId, entry)
}

/**
 * 拆流（消费者归零 / 重挂前）。
 * @param entry - 会话流状态。
 */
function detach(entry: SessionStream): void {
  entry.token += 1
  entry.attached = false
  const dispose = entry.dispose
  entry.dispose = undefined
  try {
    dispose?.()
  } catch {
    // 拆流失败不影响缓冲：下一帧本来就没人订阅了。
  }
}

// ─────────────────────────── 测试用 ───────────────────────────

/** 清空全部会话流状态（单测之间隔离用）。 */
export function resetConsoleStreamsForTest(): void {
  for (const entry of sessions.values()) detach(entry)
  sessions.clear()
}

/**
 * 某个会话的共享流挂着吗（单测断言用）。
 * @param sessionId - 会话 id。
 * @returns 挂着时为 true。
 */
export function consoleStreamAttached(sessionId: string): boolean {
  return sessions.get(sessionId)?.attached === true
}
