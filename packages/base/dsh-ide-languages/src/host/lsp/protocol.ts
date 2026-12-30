/**
 * LSP base protocol：`Content-Length` 分帧 + JSON-RPC 2.0 双向通道。
 *
 * 关键约束（经验来自 v1 `dsh-ide-runs/src/lsp/jsonrpc.ts`）：
 * 1. `Content-Length` 是 UTF-8 **字节数**，不是字符数；
 * 2. 头字段名大小写不敏感，头/体可能被拆进任意多个 chunk，一个 chunk 也可能含多条消息；
 * 3. 坏帧/超限帧只丢弃自己并继续对齐下一帧（不抛、不拖垮会话）；
 * 4. 取消/超时/关闭都必须摘掉 abort 监听、清掉定时器、从 pending 表删除（不泄漏、不晚发 cancel）。
 *
 * 传输（写 stdin / 读 stdout）由调用方注入；本文件不碰进程、文件或全局状态。
 */

/** JSON-RPC 消息（宽松视图；服务端返回的是不可信输入）。 */
export interface JsonRpcMessage {
  readonly jsonrpc?: string
  readonly id?: JsonRpcId | null
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: JsonRpcError
}

/** JSON-RPC id。 */
export type JsonRpcId = number | string

/** JSON-RPC 错误对象。 */
export interface JsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

/** 服务端 → 客户端的一条请求（已确认有 method 与 id）。 */
export interface JsonRpcRequest {
  readonly id: JsonRpcId
  readonly method: string
  readonly params: unknown
}

/** 服务端请求的应答：result 或 error 二选一。 */
export type JsonRpcRequestReply = { readonly result: unknown } | { readonly error: JsonRpcError }

/** 服务端 → 客户端请求处理器（可异步：`workspace/configuration` 要读设置）。 */
export type JsonRpcRequestHandler = (request: JsonRpcRequest) => Promise<JsonRpcRequestReply> | JsonRpcRequestReply

/** 通知处理器（不期望应答）。 */
export type JsonRpcNotificationHandler = (method: string, params: unknown) => void

/** 解析器的坏帧分类。 */
export type LspFrameErrorKind = 'bad-header' | 'bad-length' | 'bad-json' | 'oversized'

/** 一帧错误（不抛：记录后继续解析后续帧）。 */
export interface LspFrameError {
  readonly kind: LspFrameErrorKind
  readonly detail: string
}

/** 一次 feed 的结果。 */
export interface LspFrameParseResult {
  readonly messages: readonly JsonRpcMessage[]
  readonly errors: readonly LspFrameError[]
}

/** 分帧解析选项。 */
export interface LspFrameParserOptions {
  /** 单条消息体字节上限（默认 16 MiB）；超限整条按字节跳过。 */
  readonly maxMessageBytes?: number
  /** 头部最大字节数（默认 8 KiB）；超过且无头部结束标记视为坏帧并丢弃缓冲。 */
  readonly maxHeaderBytes?: number
}

const HEADER_END = '\r\n\r\n'
const HEADER_END_LF = '\n\n'

/**
 * 把一条 JSON-RPC 消息编码为 LSP 帧。
 *
 * `Content-Length` 用 `Buffer.byteLength`（UTF-8 字节数），中文/emoji 不会算少。
 */
export function encodeLspFrame(message: JsonRpcMessage): string {
  const body = JSON.stringify(message)
  return `Content-Length: ${String(Buffer.byteLength(body, 'utf8'))}\r\n\r\n${body}`
}

function findHeaderEnd(buffer: Buffer): { readonly index: number; readonly length: number } | undefined {
  const crlf = buffer.indexOf(HEADER_END)
  const lf = buffer.indexOf(HEADER_END_LF)
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return { index: crlf, length: 4 }
  if (lf >= 0) return { index: lf, length: 2 }
  return undefined
}

function readContentLength(header: string): number | undefined | null {
  for (const line of header.split(/\r?\n/u)) {
    const cut = line.indexOf(':')
    if (cut < 0) continue
    if (line.slice(0, cut).trim().toLowerCase() !== 'content-length') continue
    const raw = line.slice(cut + 1).trim()
    if (raw === '') return null
    const value = Number(raw)
    return Number.isInteger(value) && value >= 0 ? value : null
  }
  return undefined
}

/**
 * LSP 增量帧解析器。
 *
 * 用法：每次读到字节就 `feed(chunk)`，把返回的 messages 交给连接派发；半个头/半个体
 * 留在内部缓冲等下一次。原始流请传 `Uint8Array`（或由上层用 `StringDecoder` 保证
 * 字符串不切断多字节字符）。
 */
export class LspFrameParser {
  private buffer: Buffer = Buffer.alloc(0)
  private skipRemaining = 0
  private readonly maxMessageBytes: number
  private readonly maxHeaderBytes: number

  constructor(options: LspFrameParserOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? 16 * 1024 * 1024
    this.maxHeaderBytes = options.maxHeaderBytes ?? 8 * 1024
  }

  /** 尚未解析的字节数（排查“卡住”用）。 */
  get pending(): number {
    return this.buffer.length + this.skipRemaining
  }

  feed(chunk: string | Uint8Array): LspFrameParseResult {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes])
    const messages: JsonRpcMessage[] = []
    const errors: LspFrameError[] = []

    for (;;) {
      if (this.skipRemaining > 0) {
        const take = Math.min(this.skipRemaining, this.buffer.length)
        this.buffer = this.buffer.subarray(take)
        this.skipRemaining -= take
        if (this.skipRemaining > 0) break
        continue
      }

      const end = findHeaderEnd(this.buffer)
      if (end === undefined) {
        if (this.buffer.length > this.maxHeaderBytes) {
          errors.push({ kind: 'bad-header', detail: `no header terminator within ${String(this.maxHeaderBytes)} bytes` })
          this.buffer = Buffer.alloc(0)
        }
        break
      }

      const header = this.buffer.subarray(0, end.index).toString('ascii')
      const length = readContentLength(header)
      if (length === undefined || length === null) {
        errors.push({
          kind: 'bad-length',
          detail:
            length === undefined
              ? `missing Content-Length in header: ${header.slice(0, 120)}`
              : `Content-Length is not a non-negative integer: ${header.slice(0, 120)}`,
        })
        // 丢掉坏头，并向后重新对齐到下一个看起来像头开始的 `Content-Length:`（前面的垃圾字节跳过）。
        this.buffer = this.buffer.subarray(end.index + end.length)
        this.resyncToHeader()
        continue
      }

      const bodyStart = end.index + end.length
      if (length > this.maxMessageBytes) {
        errors.push({
          kind: 'oversized',
          detail: `Content-Length ${String(length)} exceeds the ${String(this.maxMessageBytes)} byte limit`,
        })
        this.buffer = this.buffer.subarray(bodyStart)
        this.skipRemaining = length
        continue
      }

      const bodyEnd = bodyStart + length
      if (this.buffer.length < bodyEnd) break
      const body = this.buffer.subarray(bodyStart, bodyEnd).toString('utf8')
      this.buffer = this.buffer.subarray(bodyEnd)
      try {
        const parsed: unknown = JSON.parse(body)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          messages.push(parsed as JsonRpcMessage)
        } else {
          errors.push({ kind: 'bad-json', detail: 'the message body is not a JSON object' })
        }
      } catch (cause) {
        errors.push({ kind: 'bad-json', detail: `${String(cause)}: ${body.slice(0, 120)}` })
      }
    }

    return { messages, errors }
  }

  /** 坏头之后：丢掉下一个 `Content-Length:` 之前的垃圾字节（大小写不敏感；找不到就清空）。 */
  private resyncToHeader(): void {
    const text = this.buffer.toString('latin1').toLowerCase()
    const at = text.indexOf('content-length')
    if (at < 0) {
      this.buffer = Buffer.alloc(0)
      return
    }
    this.buffer = this.buffer.subarray(at)
  }
}

/** 一次请求的结局。 */
export type JsonRpcOutcome =
  | { readonly ok: true; readonly result: unknown }
  | {
      readonly ok: false
      readonly kind: 'cancelled' | 'timeout' | 'exited' | 'server-error'
      readonly error: JsonRpcError
    }

/** 请求选项。 */
export interface JsonRpcRequestOptions {
  /** 调用方取消信号（触发时发 `$/cancelRequest` 并以 kind='cancelled' 结算）。 */
  readonly signal?: AbortSignal | undefined
  /** 引擎兜底超时（>0 才启用；触发时发 `$/cancelRequest` 并以 kind='timeout' 结算）。 */
  readonly timeoutMs?: number | undefined
}

/** 连接选项。 */
export interface JsonRpcConnectionOptions {
  /** 写一帧（异步失败会关闭连接并结算全部 pending）。 */
  readonly send: (frame: string) => void | Promise<void>
  /** 服务端 → 客户端请求。处理器应总是返回 reply（未知方法回 -32601）。 */
  readonly onRequest: JsonRpcRequestHandler
  /** 服务端 → 客户端通知。 */
  readonly onNotification: JsonRpcNotificationHandler
}

interface PendingRequest {
  readonly settle: (outcome: JsonRpcOutcome) => void
}

/**
 * JSON-RPC 2.0 通道：客户端请求/通知、服务端请求/通知、取消与超时。
 *
 * - 请求 id 单调递增（number）；
 * - 外部 signal 中止 → 发 `$/cancelRequest` → `{ok:false, kind:'cancelled'}`；
 * - 超时 → 发 `$/cancelRequest` → `{ok:false, kind:'timeout'}`；
 * - 通道关闭 / 写失败 → 所有 pending 以 `kind:'exited'` 结算；
 * - 服务端错误响应 → `kind:'server-error'`（-32601 等由上层映射成稳定 code）。
 */
export class JsonRpcConnection {
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private closed = false
  private closeMessage = 'the language server is not running'
  private writeChain: Promise<void> = Promise.resolve()

  constructor(private readonly options: JsonRpcConnectionOptions) {}

  /** 通道是否已关闭。 */
  get isClosed(): boolean {
    return this.closed
  }

  /** 还在等响应的请求数（测试/排障观测：取消、超时、关闭后应为 0）。 */
  pendingCount(): number {
    return this.pending.size
  }

  /**
   * 发请求并等待结果（不抛：所有失败都折算成 {@link JsonRpcOutcome}）。
   *
   * 已关闭或 signal 已中止时直接结算，不占 id、不写帧、不挂监听/定时器。
   */
  request(method: string, params: unknown, options: JsonRpcRequestOptions = {}): Promise<JsonRpcOutcome> {
    if (this.closed) {
      return Promise.resolve({
        ok: false,
        kind: 'exited',
        error: { code: -32000, message: this.closeMessage },
      })
    }
    const signal = options.signal
    if (signal?.aborted === true) {
      return Promise.resolve({
        ok: false,
        kind: 'cancelled',
        error: { code: -32800, message: `request "${method}" was cancelled before it was sent` },
      })
    }
    const id = this.nextId
    this.nextId += 1
    const timeoutMs = options.timeoutMs

    return new Promise<JsonRpcOutcome>((resolve) => {
      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }

      const settle = (outcome: JsonRpcOutcome): void => {
        if (done) return
        done = true
        cleanup()
        this.pending.delete(id)
        resolve(outcome)
      }

      const cancel = (kind: 'cancelled' | 'timeout'): void => {
        if (done) return
        done = true
        cleanup()
        this.pending.delete(id)
        // 明确告诉服务端别再算了；此时该 id 已从 pending 摘除，迟到的响应会被忽略。
        this.writeMessage({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })
        resolve({
          ok: false,
          kind,
          error: {
            code: -32800,
            message:
              kind === 'timeout'
                ? `request "${method}" timed out${timeoutMs === undefined ? '' : ` after ${String(timeoutMs)}ms`}`
                : `request "${method}" was cancelled`,
          },
        })
      }

      this.pending.set(id, { settle })
      if (signal !== undefined) {
        onAbort = () => cancel('cancelled')
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = undefined
          cancel('timeout')
        }, timeoutMs)
      }
      this.writeMessage({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** 发通知（不等响应；通道关闭后静默丢弃）。 */
  notify(method: string, params?: unknown): void {
    this.writeMessage({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  /** 派发一条入站消息（响应 / 服务端请求 / 通知）。 */
  dispatch(message: JsonRpcMessage): void {
    // 响应：有 id、没有 method
    if (message.method === undefined && message.id !== undefined && message.id !== null) {
      const id = typeof message.id === 'number' ? message.id : Number(message.id)
      if (!Number.isInteger(id)) return
      const pending = this.pending.get(id)
      if (pending === undefined) return
      if (message.error !== undefined) {
        const error = message.error
        pending.settle({
          ok: false,
          kind: 'server-error',
          error: {
            code: typeof error.code === 'number' ? error.code : -32603,
            message: typeof error.message === 'string' ? error.message : 'language server error',
            ...(error.data === undefined ? {} : { data: error.data }),
          },
        })
      } else {
        pending.settle({ ok: true, result: message.result })
      }
      return
    }

    // 服务端 → 客户端请求：必须有应答，否则服务端会一直等
    if (typeof message.method === 'string' && message.id !== undefined && message.id !== null) {
      void this.handleServerRequest({ id: message.id, method: message.method, params: message.params })
      return
    }

    if (typeof message.method === 'string') {
      this.options.onNotification(message.method, message.params)
    }
  }

  /**
   * 关闭通道：所有 pending 以 `kind:'exited'` 结算，之后的写入被丢弃。
   *
   * @param message - 写入 exited 错误的可读原因。
   */
  close(message = 'the language server exited'): void {
    if (this.closed) return
    this.closed = true
    this.closeMessage = message
    for (const [id, pending] of [...this.pending]) {
      this.pending.delete(id)
      pending.settle({ ok: false, kind: 'exited', error: { code: -32000, message } })
    }
  }

  private async handleServerRequest(request: JsonRpcRequest): Promise<void> {
    let reply: JsonRpcRequestReply
    try {
      reply = await this.options.onRequest(request)
    } catch (error) {
      reply = {
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      }
    }
    if (this.closed) return
    if ('error' in reply) {
      this.writeMessage({ jsonrpc: '2.0', id: request.id, error: reply.error })
    } else {
      this.writeMessage({ jsonrpc: '2.0', id: request.id, result: reply.result ?? null })
    }
  }

  private writeMessage(message: JsonRpcMessage): void {
    if (this.closed) return
    const frame = encodeLspFrame(message)
    this.writeChain = this.writeChain
      .then(() => {
        // close() 之后，之前排队的帧也不再写出（避免向已关闭的通道补发请求/通知）。
        if (this.closed) return
        return this.options.send(frame)
      })
      .catch(() => {
        // 写失败 = 进程/管道没了：结算全部 pending；真正的退出清理由会话的 handle.result 兜底。
        this.close('failed to write to the language server')
      })
  }
}
