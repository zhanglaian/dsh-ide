/**
 * LSP 的传输层：`Content-Length` 分帧 + JSON-RPC 2.0 请求关联。
 *
 * ## 为什么这一层要单独写、单独测
 *
 * LSP 的线上格式是 **LSP base protocol**（`Content-Length: <字节数>\r\n\r\n<json>`），
 * 不是裸 JSON 行。错一个字节，症状是**偶发**的：某个中文注释一多，`Content-Length`
 * 按字符算就比字节数少，下一次读取从半个 `{` 开始 —— 之后所有请求都错位。
 * 这类 bug 在真机上极难复现，所以判据全部压在单测里（`test/lsp-jsonrpc.test.mjs`）。
 *
 * 三条硬约束：
 * 1. **长度按字节算**（UTF-8），不是 `string.length`；
 * 2. 头字段名大小写不敏感（`content-length` / `Content-Length` 都见过）；
 * 3. 一个 chunk 里可能是**半个头 / 半个体 / 好几个完整消息** —— 解析必须是
 *    增量状态机，不能"读到换行就当一条"。
 *
 * ## 为什么不用第三方库
 *
 * `vscode-jsonrpc` 会引入一套自己的派发模型和 node 依赖；我们只需要这 200 行。
 * 而且这一层是**宿主**代码，要能被打进 lib 里、被单测直接 import。
 */

/** 一条 JSON-RPC 消息里我们能见到的形状。 */
export interface JsonRpcMessage {
  readonly jsonrpc?: '2.0'
  readonly id?: number | string | null
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

/** 一次响应（供 {@link JsonRpcChannel} 结算 pending 用）。 */
export type JsonRpcOutcome =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: { readonly code: number; readonly message: string } }

/**
 * 一条消息编码成 LSP 帧。
 *
 * ⚠️ `Content-Length` 必须用**字节数**：`Buffer.byteLength`，不是 `.length`。
 * @param message - 消息体。
 * @returns 可以原样写进 stdin 的字符串。
 */
export function encodeFrame(message: JsonRpcMessage): string {
  const body = JSON.stringify(message)
  return `Content-Length: ${String(Buffer.byteLength(body, 'utf8'))}\r\n\r\n${body}`
}

/** 解析器的错误分类（坏帧要能被区分出来，不然只是"某次请求超时"）。 */
export type FrameErrorKind = 'bad-header' | 'bad-length' | 'bad-json' | 'oversized'


/** 一次 `feed` 的结果。 */
export interface ParseResult {
  readonly messages: readonly JsonRpcMessage[]
  /** 坏帧（不抛：一条坏消息不该让整个语言服务停摆）。 */
  readonly errors: readonly { readonly kind: FrameErrorKind; readonly detail: string }[]
}

/** 头部结束标记。 */
const HEADER_END = '\r\n\r\n'

/**
 * 解析器的选项（ticket 10：单条消息大小上限）。
 *
 * 默认 `Infinity`（传输层自身不设限）：只有生产会话传入 8MB 标准上限，单测/其它
 * 调用方保持原来的无限行为。上限放在**帧头**判：一旦 `Content-Length` 超限，整个
 * body 按字节跳过（不是停在原地等 8MB 攒满），后续帧继续解析 —— 丢弃是协议对齐的，
 * 不会让流错位。
 */
export interface MessageParserOptions {
  /** 单条消息的 `Content-Length` 上限（字节；默认 Infinity）。 */
  readonly maxMessageBytes?: number
}

/**
 * 增量帧解析器。
 *
 * 用法：`const parser = new MessageParser(); parser.feed(chunk)` —— 每次拿到
 * 完整消息就交给上层派发，半个消息留在自己的缓冲里等下一次。
 */
export class MessageParser {
  /** 还没凑齐的字节（Buffer，不是字符串：中文注释会让字符数 ≠ 字节数）。 */
  private buffer: Buffer = Buffer.alloc(0)
  /** 超限帧还要跳过的 body 字节数（见 {@link MessageParserOptions}）。 */
  private skipRemaining = 0
  /** 单条消息上限（→ header 长度）。 */
  private readonly maxMessageBytes: number

  /**
   * @param options - 解析选项（单条消息大小上限）。
   */
  constructor(options: MessageParserOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? Number.POSITIVE_INFINITY
  }

  /**
   * 喂一段字节。
   *
   * @param chunk - 收到的数据（字符串按 UTF-8 转字节）。
   * @returns 这次凑齐的消息与坏帧。
   */
  feed(chunk: string | Uint8Array): ParseResult {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes])

    const messages: JsonRpcMessage[] = []
    const errors: { kind: FrameErrorKind; detail: string }[] = []

    for (;;) {
      // 先按字节跳过一条超限消息的 body（对齐协议边界，后面的帧还能解）。
      if (this.skipRemaining > 0) {
        const take = Math.min(this.skipRemaining, this.buffer.length)
        this.buffer = this.buffer.subarray(take)
        this.skipRemaining -= take
        if (this.skipRemaining > 0) break
        continue
      }

      const headerEnd = this.buffer.indexOf(HEADER_END)
      if (headerEnd < 0) {
        /*
         * 没有头结束标记：可能是半个头。**但**要防一种坏服务器：只有
         * `Content-Type` 没有 `Content-Length` 时（极老的实现），头会一直涨。
         * 超过 8KB 就判坏帧并丢掉 —— 宁可报错，也不要无限吃内存。
         */
        if (this.buffer.length > 8192) {
          errors.push({ kind: 'bad-header', detail: 'no Content-Length header within 8 KB' })
          this.buffer = Buffer.alloc(0)
        }
        break
      }

      const header = this.buffer.subarray(0, headerEnd).toString('ascii')
      const length = readContentLength(header)
      if (length === undefined) {
        errors.push({ kind: 'bad-length', detail: `missing or invalid Content-Length in: ${header.slice(0, 120)}` })
        // 丢掉这一段头，继续往后找（后面的消息还有救）
        this.buffer = this.buffer.subarray(headerEnd + HEADER_END.length)
        continue
      }
      if (length === null) {
        errors.push({ kind: 'bad-length', detail: `Content-Length is not a number: ${header.slice(0, 120)}` })
        this.buffer = this.buffer.subarray(headerEnd + HEADER_END.length)
        continue
      }

      const bodyStart = headerEnd + HEADER_END.length
      // 单条消息大小上限：超限整条丢弃（按字节跳过 body），连接继续可用。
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
      if (this.buffer.length < bodyEnd) break // 体还没齐

      const body = this.buffer.subarray(bodyStart, bodyEnd).toString('utf8')
      this.buffer = this.buffer.subarray(bodyEnd)

      try {
        const parsed: unknown = JSON.parse(body)
        if (typeof parsed === 'object' && parsed !== null) messages.push(parsed as JsonRpcMessage)
        else errors.push({ kind: 'bad-json', detail: 'the message body is not a JSON object' })
      } catch (cause) {
        errors.push({ kind: 'bad-json', detail: `${String(cause)}: ${body.slice(0, 120)}` })
      }
    }

    return { messages, errors }
  }

  /** 还剩多少字节没解析（排查"卡住"时看这个）。 */
  get pending(): number {
    return this.buffer.length
  }
}

/**
 * 从头里读出 `Content-Length`。
 *
 * @param header - 头部原文（`\r\n` 分隔）。
 * @returns 字节数；没有该字段时 undefined；字段存在但不是数字时 null。
 */
function readContentLength(header: string): number | undefined | null {
  for (const line of header.split('\r\n')) {
    const cut = line.indexOf(':')
    if (cut < 0) continue
    // 头字段名大小写不敏感（LSP 规范要求，实测有些实现会发小写）
    if (line.slice(0, cut).trim().toLowerCase() !== 'content-length') continue
    const raw = line.slice(cut + 1).trim()
    if (raw === '') return null
    const value = Number(raw)
    return Number.isInteger(value) && value >= 0 ? value : null
  }
  return undefined
}

/**
 * 服务端 → 客户端请求的处理结果。
 *
 * 只回"结果"，`id` 由通道补 —— 处理器不该能搞错 id。
 */
export type ServerRequestHandler = (
  message: JsonRpcMessage,
) => { readonly result?: unknown; readonly error?: { readonly code: number; readonly message: string } } | undefined

/** 一个在飞的请求。 */
interface Pending {
  readonly resolve: (outcome: JsonRpcOutcome) => void
  readonly timer: ReturnType<typeof setTimeout> | undefined
  readonly cancel?: () => void
}

/**
 * JSON-RPC 通道：请求 / 通知 / 服务端主动请求三件事，加上取消与超时。
 *
 * 传输由调用方注入（`send` 写 stdin），这样单测可以用一个假传输跑全链路。
 */
export class JsonRpcChannel {
  /** 下一个请求 id。 */
  private nextId = 1
  /** 在飞的请求。 */
  private readonly pending = new Map<number, Pending>()
  /** 服务端发来的通知 / 请求的处理器。 */
  private readonly notificationHandlers = new Set<(message: JsonRpcMessage) => void>()
  private readonly requestHandlers = new Set<ServerRequestHandler>()
  private closed = false

  /**
   * @param send - 把一帧写给对端（宿主里就是 `handle.stdin.write`）。
   * @param defaultTimeoutMs - 没有显式超时的请求用这个。
   */
  constructor(
    private readonly send: (frame: string) => void,
    private readonly defaultTimeoutMs = 3000,
  ) {}

  /**
   * 发一个请求并等响应。
   * @param method - LSP 方法名。
   * @param params - 参数。
   * @param options - 超时与取消信号。
   * @returns 结果或错误（**不抛**：语言服务不可用时调用方要能降级）。
   */
  async request(
    method: string,
    params: unknown,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<JsonRpcOutcome> {
    if (this.closed) return { ok: false, error: { code: -32000, message: 'the language server is not running' } }
    // 已经 abort 的信号：不占 id、不写帧、不挂 timer/监听（复核 minor①）。
    if (options.signal?.aborted === true) {
      return { ok: false, error: { code: -32800, message: 'the request was cancelled before it was sent' } }
    }
    const id = this.nextId
    this.nextId += 1
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs

    return new Promise<JsonRpcOutcome>((resolve) => {
      let onAbort: (() => void) | undefined
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              /*
               * 超时后要摘掉 abort 监听：长生命周期的 AbortSignal（编辑器给每个
               * 请求新建一个的情况少，但设置页的"取消全部"会共享一个）上每超时
               * 一次就留一个监听 = 泄漏；之后再 abort 还会给已结算的请求补发一条
               * `$/cancelRequest`（服务端看到一个不存在的 id）。
               */
              if (onAbort !== undefined) options.signal?.removeEventListener('abort', onAbort)
              // 取消在飞行中的请求：服务端可能已经算了一半，明确告诉它别算了
              this.write({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })
              resolve({ ok: false, error: { code: -32800, message: `request timed out after ${String(timeoutMs)} ms` } })
            }, timeoutMs)
          : undefined

      onAbort = (): void => {
        this.pending.delete(id)
        if (timer !== undefined) clearTimeout(timer)
        this.write({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })
        resolve({ ok: false, error: { code: -32800, message: 'the request was cancelled' } })
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        resolve: (outcome) => {
          if (timer !== undefined) clearTimeout(timer)
          if (onAbort !== undefined) options.signal?.removeEventListener('abort', onAbort)
          resolve(outcome)
        },
        timer,
        ...(options.signal === undefined ? {} : { cancel: onAbort }),
      })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /**
   * 发一个通知（不等响应）。
   * @param method - 方法名。
   * @param params - 参数。
   */
  notify(method: string, params: unknown): void {
    if (this.closed) return
    this.write({ jsonrpc: '2.0', method, params })
  }

  /**
   * 处理一帧入站数据（由传输层在收到字节时调用）。
   * @param message - 解析出来的消息。
   */
  dispatch(message: JsonRpcMessage): void {
    // ① 响应：有 id 且没有 method
    if (message.method === undefined && message.id !== undefined && message.id !== null) {
      const id = typeof message.id === 'number' ? message.id : Number(message.id)
      const pending = this.pending.get(id)
      if (pending === undefined) return
      this.pending.delete(id)
      if (message.error !== undefined) {
        pending.resolve({ ok: false, error: { code: message.error.code, message: message.error.message } })
      } else {
        pending.resolve({ ok: true, result: message.result })
      }
      return
    }

    // ② 服务端 → 客户端的**请求**（要回一个 result，否则服务端会一直等）
    if (message.method !== undefined && message.id !== undefined && message.id !== null) {
      for (const handler of this.requestHandlers) {
        const response = handler(message)
        if (response !== undefined) {
          this.write({
            jsonrpc: '2.0',
            id: message.id,
            ...(response.error === undefined ? { result: response.result ?? null } : { error: response.error }),
          })
          return
        }
      }
      // 没人处理：回 null，别让服务端挂住（`workspace/configuration` 这类）
      this.write({ jsonrpc: '2.0', id: message.id, result: null })
      return
    }

    // ③ 通知（diagnostics / $/progress / window/showMessage …）
    if (message.method !== undefined) {
      for (const handler of this.notificationHandlers) handler(message)
    }
  }

  /**
   * 订阅服务端通知。
   * @param handler - 处理函数。
   * @returns 退订。
   */
  onNotification(handler: (message: JsonRpcMessage) => void): () => void {
    this.notificationHandlers.add(handler)
    return () => {
      this.notificationHandlers.delete(handler)
    }
  }

  /**
   * 订阅服务端请求（要自己给 result）。
   * @param handler - 处理函数；返回 undefined 表示"我不认，回 null"。
   * @returns 退订。
   */
  onRequest(handler: ServerRequestHandler): () => void {
    this.requestHandlers.add(handler)
    return () => {
      this.requestHandlers.delete(handler)
    }
  }

  /** 通道关闭：所有在飞请求立刻结算（否则调用方会一直等一个不会来的响应）。 */
  close(): void {
    this.closed = true
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.resolve({ ok: false, error: { code: -32000, message: 'the language server exited' } })
    }
  }

  /**
   * 当前还在等响应的请求数（**观测用**：证明超时/取消/关闭不泄漏 pending 表）。
   *
   * 不暴露 pending 内容（调用方不该关心 id/method）；测试与排障只需要"有没有漏"。
   *
   * @returns pending 数量（关闭后应为 0）。
   */
  pendingCount(): number {
    return this.pending.size
  }

  /** 通道是否已关闭（session 判"还能不能发"用）。 */
  get isClosed(): boolean {
    return this.closed
  }

  /**
   * 写一帧。
   * @param message - 消息。
   */
  private write(message: JsonRpcMessage): void {
    if (this.closed) return
    try {
      this.send(encodeFrame(message))
    } catch {
      // 写失败 = 进程没了；`close()` 会统一结算
    }
  }
}
