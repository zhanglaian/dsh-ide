/**
 * 工作台的**输出**缓冲。
 *
 * ## 这是给谁看的
 *
 * 不是会话日志（那是宿主的事），而是**插件自己**的运行轨迹：终端什么时候建的、
 * 连接失败为什么失败、宿主服务在不在、几何测量有没有降级。用户遇到"终端打不开"
 * 时，这个面板就是唯一能看到原因的地方 —— 否则只能去翻浏览器 console。
 *
 * ## 为什么要封顶
 *
 * 终端帧回调、ResizeObserver、重连都会往里写。不封顶的话一个长会话能吃掉几十 MB
 * 内存，而且面板渲染几万行 DOM 会直接卡死。所以：环形缓冲 + 渲染侧再截断。
 */

/** 一条输出。 */
export interface LogEntry {
  /** 单调序号（React key，也用来判断"新不新"）。 */
  readonly seq: number
  /** 级别。 */
  readonly level: 'info' | 'warn' | 'error'
  /** 来源（例如 `terminal` / `geometry`）。 */
  readonly source: string
  /** 正文。 */
  readonly text: string
  /** 发生时间（毫秒）。 */
  readonly at: number
}

/** 环形缓冲上限。 */
const MAX_ENTRIES = 2000

/** 缓冲。 */
let entries: readonly LogEntry[] = []

/** 订阅者。 */
const listeners = new Set<() => void>()

/** 序号。 */
let seq = 0

/**
 * 写一条输出。
 *
 * @param source - 来源。
 * @param text - 正文。
 * @param level - 级别。
 */
export function log(source: string, text: string, level: LogEntry['level'] = 'info'): void {
  seq += 1
  const entry: LogEntry = { seq, level, source, text, at: Date.now() }
  const next = entries.length >= MAX_ENTRIES ? [...entries.slice(entries.length - MAX_ENTRIES + 1), entry] : [...entries, entry]
  entries = next
  notify()
}

/**
 * 读当前输出。
 *
 * @returns 条目（最旧在前）。
 */
export function logEntries(): readonly LogEntry[] {
  return entries
}

/**
 * 清空。
 */
export function clearLog(): void {
  entries = []
  notify()
}

/**
 * 订阅变化。
 *
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribeLog(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 通知订阅者。 */
function notify(): void {
  for (const listener of listeners) listener()
}
