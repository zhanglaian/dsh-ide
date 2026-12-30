/**
 * DAP 的请求 / 响应关联层。
 *
 * 职责很小但必须精确：
 * - 每个请求分配 `seq`，按响应的 `request_seq` 结算；
 * - 每个请求有超时（默认 10s），超时后不再等迟到的响应；
 * - 事件派发给后端；
 * - 连接关闭时**结算所有在飞请求**（否则调用方会永远等一个不会来的响应）。
 *
 * 错误一律以结果返回，不抛：`DebugBackend` 的每个读取结果都带 `ok`/`error`，
 * 会话要把它写进快照的 `message`。
 */
import type { DapEvent, DapMessage } from './messages.js'
import type { DapTransport } from './transport.js'

/** 一次请求的结果。 */
export type DapOutcome =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly error: string }

/** 一个在飞的请求。 */
interface Pending {
  readonly command: string
  readonly resolve: (outcome: DapOutcome) => void
  readonly timer: ReturnType<typeof setTimeout> | undefined
}

/** 一条 DAP 连接（请求关联 + 事件派发）。 */
export class DapConnection {
  private readonly transport: DapTransport
  private readonly requestTimeoutMs: number
  private readonly log: ((message: string) => void) | undefined
  private readonly pending = new Map<number, Pending>()
  private readonly eventListeners = new Set<(event: DapEvent) => void>()
  private readonly closeListeners = new Set<(reason: string) => void>()
  private nextSeq = 1
  private closedReason: string | undefined

  /**
   * @param transport - 已打开的传输层。
   * @param requestTimeoutMs - 默认请求超时（0 = 不超时）。
   * @param log - 宿主日志。
   */
  constructor(transport: DapTransport, requestTimeoutMs: number, log?: ((message: string) => void) | undefined) {
    this.transport = transport
    this.requestTimeoutMs = requestTimeoutMs
    this.log = log
    transport.onMessage((message) => this.dispatch(message))
    transport.onClose((reason) => this.close(reason))
  }

  /** 连接是否已关闭。 */
  get isClosed(): boolean {
    return this.closedReason !== undefined
  }

  /** 订阅事件；返回退订。 */
  onEvent(listener: (event: DapEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  /** 订阅关闭；返回退订。已经关闭时在微任务里回调。 */
  onClose(listener: (reason: string) => void): () => void {
    this.closeListeners.add(listener)
    if (this.closedReason !== undefined) {
      const reason = this.closedReason
      queueMicrotask(() => {
        if (this.closeListeners.has(listener)) listener(reason)
      })
    }
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  /**
   * 发一个请求并等响应。
   *
   * @param command - DAP 命令（`initialize` / `threads` / …）。
   * @param args - 命令参数。
   * @param timeoutMs - 本条请求的超时（省略用默认）。
   * @returns 结果或可读错误（不抛）。
   */
  request(command: string, args?: unknown, timeoutMs?: number): Promise<DapOutcome> {
    if (this.closedReason !== undefined) {
      return Promise.resolve(this.failure('the debugger connection is closed'))
    }
    const seq = this.nextSeq
    this.nextSeq += 1
    const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs
    return new Promise<DapOutcome>((resolve) => {
      const timer =
        effectiveTimeout > 0
          ? setTimeout(() => {
              this.pending.delete(seq)
              resolve(
                this.failure(`request "${command}" timed out after ${String(effectiveTimeout)} ms`),
              )
            }, effectiveTimeout)
          : undefined
      this.pending.set(seq, { command, resolve, timer })
      this.write({
        seq,
        type: 'request',
        command,
        ...(args === undefined ? {} : { arguments: args }),
      })
    })
  }

  /** 关闭连接：所有在飞请求以可读原因结算。幂等。 */
  close(reason: string): void {
    if (this.closedReason !== undefined) return
    this.closedReason = reason
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.resolve(this.failure(`the debugger connection closed: ${reason}`))
    }
    for (const listener of [...this.closeListeners]) listener(reason)
  }

  private dispatch(message: DapMessage): void {
    if (message.type === 'response' && typeof message.request_seq === 'number') {
      const entry = this.pending.get(message.request_seq)
      if (entry === undefined) return
      this.pending.delete(message.request_seq)
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      if (message.success === true) {
        entry.resolve({ ok: true, body: message.body })
      } else {
        const reason =
          typeof message.message === 'string' && message.message !== ''
            ? message.message
            : `request "${entry.command}" failed`
        entry.resolve({ ok: false, error: reason })
      }
      return
    }

    if (message.type === 'event' && typeof message.event === 'string') {
      const event = message as DapEvent
      for (const listener of [...this.eventListeners]) listener(event)
      return
    }

    // 适配器反向请求（DAP 允许）。我们不支持任何一项，但必须回一个失败，
    // 否则适配器会一直等这个响应。
    if (message.type === 'request' && typeof message.seq === 'number' && typeof message.command === 'string') {
      this.write({
        seq: this.nextSeq,
        type: 'response',
        request_seq: message.seq,
        success: false,
        command: message.command,
        message: `unsupported request from the debug adapter: ${message.command}`,
      })
      this.nextSeq += 1
    }
  }

  private write(message: DapMessage): void {
    if (this.closedReason !== undefined) return
    try {
      this.transport.write(message)
    } catch (cause) {
      this.close(`could not write to the adapter: ${messageOf(cause)}`)
    }
  }

  private failure(error: string): DapOutcome {
    const tail = this.transport.stderrTail
    return { ok: false, error: tail === '' ? error : `${error} (adapter stderr: ${tail})` }
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
