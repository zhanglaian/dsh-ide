/**
 * DAP 的传输层：Content-Length 分帧 + 两种连接形态（stdio / TCP）。
 *
 * 分帧复用 `lsp/jsonrpc.ts` 的 `MessageParser`：DAP 与 LSP 用的是同一条 base
 * protocol（`Content-Length: <字节数>\r\n\r\n<json>`），而那个解析器已经被
 * 单测钉住（半个头 / 半个体 / 一个 chunk 多条消息 / 超长帧）。DAP 的差别只在
 * 消息体语义（`seq` / `type` / `command`），不重写一份容易错的字节解析。
 *
 * 连接形态：
 * - **stdio**：spawn 适配器进程，适配器死了就 `close`；`close()` 先 SIGTERM，
 *   2 秒后还在就 SIGKILL（ADR-0033 第 11 条：适配器进程必须被回收）；
 * - **TCP**：目标自己监听（例如嵌套调试器的 `--listen`），客户端**只连回环地址**。
 *
 * stderr 不是日志流，是失败时的唯一线索：适配器崩了 / 不响应时，请求的错误
 * 文本会带上这个环形缓冲的尾巴。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createConnection, type Socket } from 'node:net'
import { encodeFrame, MessageParser } from '../../lsp/jsonrpc.js'
import type { DapMessage } from './messages.js'

/** 连接参数（语言无关；适配器命令由调用方解析）。 */
export type DapTransportSpec =
  | {
      readonly kind: 'stdio'
      /** 完整 argv（`argv[0]` 是可执行文件）。 */
      readonly argv: readonly string[]
      readonly cwd?: string | undefined
      readonly env?: Readonly<Record<string, string | undefined>> | undefined
    }
  | {
      readonly kind: 'tcp'
      /** 只接受回环地址；省略时 `127.0.0.1`。 */
      readonly host?: string | undefined
      readonly port: number
    }

/** 传输层选项。 */
export interface DapTransportOptions {
  /** 保留的 stderr 行数（默认 40）。 */
  readonly stderrLines?: number | undefined
  /** 连接超时（TCP），默认 5000ms。 */
  readonly connectTimeoutMs?: number | undefined
  /** 单条消息字节上限（默认 16MB）。 */
  readonly maxMessageBytes?: number | undefined
  readonly log?: ((message: string) => void) | undefined
}

/** 传输层对外形状（`DapConnection` 只认这些）。 */
export interface DapTransport {
  /** 订阅入站消息；返回退订。注册前的消息会先排队，不会丢。 */
  onMessage(listener: (message: DapMessage) => void): () => void
  /** 订阅关闭；返回退订。已经关闭时会在微任务里立刻回调。 */
  onClose(listener: (reason: string) => void): () => void
  write(message: DapMessage): void
  /** 幂等关闭（stdio 形态会杀子进程）。 */
  close(): void
  /** 最近 N 行 stderr（空字符串表示没有）。 */
  readonly stderrTail: string
}

const DEFAULT_STDERR_LINES = 40
const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
const DEFAULT_CONNECT_TIMEOUT_MS = 5000
const STDERR_LINE_MAX_CHARS = 500
const STDERR_TAIL_MAX_CHARS = 1600

/** 分帧 + 监听者管理；具体怎么写字节交给子类。 */
abstract class FramedTransport implements DapTransport {
  private readonly parser: MessageParser
  private readonly messageListeners = new Set<(message: DapMessage) => void>()
  private readonly closeListeners = new Set<(reason: string) => void>()
  private readonly queuedMessages: DapMessage[] = []
  private readonly stderrLines: string[] = []
  private readonly maxStderrLines: number
  private closedReason: string | undefined
  protected readonly log: ((message: string) => void) | undefined

  constructor(options: DapTransportOptions) {
    this.parser = new MessageParser({ maxMessageBytes: options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES })
    this.maxStderrLines = options.stderrLines ?? DEFAULT_STDERR_LINES
    this.log = options.log
  }

  onMessage(listener: (message: DapMessage) => void): () => void {
    this.messageListeners.add(listener)
    this.flushMessages()
    return () => {
      this.messageListeners.delete(listener)
    }
  }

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

  write(message: DapMessage): void {
    if (this.closedReason !== undefined) return
    this.writeFrame(encodeFrame(message))
  }

  abstract close(): void

  get stderrTail(): string {
    const tail = this.stderrLines.join('\n')
    return tail.length > STDERR_TAIL_MAX_CHARS ? tail.slice(tail.length - STDERR_TAIL_MAX_CHARS) : tail
  }

  protected get isClosed(): boolean {
    return this.closedReason !== undefined
  }

  /** 写一帧；IOException 由子类翻译成关闭原因。 */
  protected abstract writeFrame(frame: string): void

  /** 解析一段入站字节。 */
  protected receive(chunk: Uint8Array | string): void {
    const { messages, errors } = this.parser.feed(chunk)
    for (const error of errors) {
      this.log?.(`the debug adapter sent a bad frame (${error.kind}): ${error.detail}`)
    }
    for (const message of messages) this.deliver(message as DapMessage)
  }

  /** 记一行 stderr（空行丢掉，长行截断）。 */
  protected recordStderr(line: string): void {
    const trimmed = line.trim()
    if (trimmed === '') return
    this.stderrLines.push(
      trimmed.length > STDERR_LINE_MAX_CHARS ? `${trimmed.slice(0, STDERR_LINE_MAX_CHARS)}…` : trimmed,
    )
    while (this.stderrLines.length > this.maxStderrLines) this.stderrLines.shift()
  }

  /** 标记关闭（只生效一次）。 */
  protected markClosed(reason: string): void {
    if (this.closedReason !== undefined) return
    this.closedReason = reason
    this.log?.(`dap transport closed: ${reason}`)
    for (const listener of [...this.closeListeners]) listener(reason)
  }

  private deliver(message: DapMessage): void {
    if (this.messageListeners.size === 0) {
      this.queuedMessages.push(message)
      return
    }
    for (const listener of [...this.messageListeners]) listener(message)
  }

  private flushMessages(): void {
    if (this.messageListeners.size === 0) return
    const queued = this.queuedMessages.splice(0)
    for (const message of queued) {
      for (const listener of [...this.messageListeners]) listener(message)
    }
  }
}

/** stdio 形态：一个被收养的适配器进程。 */
class StdioTransport extends FramedTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly stderrRemainder = { value: '' }
  private stopRequested = false
  private killTimer: ReturnType<typeof setTimeout> | undefined

  constructor(child: ChildProcessWithoutNullStreams, options: DapTransportOptions) {
    super(options)
    this.child = child

    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
    child.stdout.on('error', (cause: Error) => this.markClosed(`adapter stdout failed: ${cause.message}`))
    child.stderr.on('data', (chunk: Buffer) => this.recordStderrChunk(chunk))
    child.stderr.on('error', () => undefined)
    child.stdin.on('error', (cause: Error) => this.markClosed(`adapter stdin failed: ${cause.message}`))
    child.on('error', (cause: Error) => this.markClosed(`adapter process failed: ${cause.message}`))
    child.once('close', (code, signal) => {
      this.recordStderr(this.stderrRemainder.value)
      if (this.killTimer !== undefined) clearTimeout(this.killTimer)
      this.markClosed(describeExit(code, signal))
    })

    this.log?.(`dap adapter started pid=${String(child.pid ?? '?')}`)
  }

  protected writeFrame(frame: string): void {
    try {
      this.child.stdin.write(frame)
    } catch (cause) {
      this.markClosed(`could not write to the adapter: ${messageOf(cause)}`)
    }
  }

  close(): void {
    if (this.stopRequested) return
    this.stopRequested = true
    this.markClosed('the adapter process was stopped by the client')
    try {
      this.child.stdin.end()
    } catch {
      // 已经断了：继续杀进程。
    }
    try {
      this.child.kill('SIGTERM')
    } catch {
      // 已经退出。
    }
    /*
     * SIGTERM 被忽略（适配器自己装了 handler / 卡住）时兜底 SIGKILL；`unref`
     * 是为了别让一个已 dispose 的会话把宿主事件循环多拖 2 秒。
     */
    this.killTimer = setTimeout(() => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return
      try {
        this.child.kill('SIGKILL')
      } catch {
        // 已经退出。
      }
    }, 2000)
    this.killTimer.unref?.()
  }

  private recordStderrChunk(chunk: Buffer): void {
    this.stderrRemainder.value += chunk.toString('utf8')
    const parts = this.stderrRemainder.value.split(/\r?\n/u)
    this.stderrRemainder.value = parts.pop() ?? ''
    for (const part of parts) this.recordStderr(part)
  }
}

/** TCP 形态：连一个已经在监听的适配器（只允许回环）。 */
class TcpTransport extends FramedTransport {
  private readonly socket: Socket
  private stopRequested = false

  constructor(socket: Socket, options: DapTransportOptions) {
    super(options)
    this.socket = socket
    socket.setNoDelay(true)
    socket.on('data', (chunk: Buffer) => this.receive(chunk))
    socket.on('error', (cause: Error) => this.markClosed(`the adapter connection failed: ${cause.message}`))
    socket.on('end', () => this.markClosed('the adapter closed the connection'))
    socket.on('close', () => this.markClosed('the adapter connection closed'))
  }

  protected writeFrame(frame: string): void {
    try {
      this.socket.write(frame)
    } catch (cause) {
      this.markClosed(`could not write to the adapter: ${messageOf(cause)}`)
    }
  }

  close(): void {
    if (this.stopRequested) return
    this.stopRequested = true
    this.markClosed('the adapter connection was closed by the client')
    try {
      this.socket.end()
    } catch {
      // 已经断了。
    }
    this.socket.destroy()
  }
}

/**
 * 打开一条 DAP 连接。
 *
 * @param spec - 连接参数。
 * @param options - stderr 行数 / 超时 / 日志。
 * @returns 可读写的传输层（入站消息已开始解析并排队）。
 */
export async function openDapTransport(
  spec: DapTransportSpec,
  options: DapTransportOptions = {},
): Promise<DapTransport> {
  if (spec.kind === 'stdio') return await openStdioTransport(spec, options)
  return await openTcpTransport(spec, options)
}

async function openStdioTransport(
  spec: Extract<DapTransportSpec, { kind: 'stdio' }>,
  options: DapTransportOptions,
): Promise<DapTransport> {
  const [command, ...args] = spec.argv
  if (command === undefined || command === '') throw new Error('the debug adapter command is empty')
  const child = spawn(command, args, {
    cwd: spec.cwd ?? process.cwd(),
    env: { ...process.env, ...spec.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      child.off('spawn', onSpawn)
      child.off('error', onError)
      if (error === undefined) resolve()
      else reject(error)
    }
    const onSpawn = (): void => finish()
    const onError = (cause: Error): void =>
      finish(new Error(`could not start the debug adapter "${command}": ${cause.message}`))
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
  return new StdioTransport(child, options)
}

async function openTcpTransport(
  spec: Extract<DapTransportSpec, { kind: 'tcp' }>,
  options: DapTransportOptions,
): Promise<DapTransport> {
  const host = spec.host ?? '127.0.0.1'
  if (!isLoopbackHost(host)) {
    throw new Error(`refusing to connect to the debug adapter at a non-loopback address: ${host}`)
  }
  if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) {
    throw new Error(`invalid debug adapter port: ${String(spec.port)}`)
  }
  const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  /*
   * ★ 目标自己监听时，端口要过一会儿才开：`python -m debugpy --listen` 的适配器
   *   是异步起的，冷启动实测 1–3 秒。ECONNREFUSED 在这里**不是失败**，是"还没
   *   起来"；一次性连接会在用户第一次点「调试」时直接报"连接被拒绝"（真机实测）。
   *   所以对 ECONNREFUSED 退避重试，直到 connectTimeoutMs；其它错误（权限、
   *   非法地址）立刻失败。
   */
  const deadline = Date.now() + timeoutMs
  let socket: Socket | undefined
  for (;;) {
    try {
      socket = await connectOnce(host, spec.port, Math.max(1, deadline - Date.now()))
      break
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      const refused = message.includes('ECONNREFUSED')
      if (!refused || Date.now() >= deadline) {
        throw new Error(
          `could not connect to the debug adapter at ${host}:${String(spec.port)}: ${message}`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  return new TcpTransport(socket, options)
}

/** 只接受回环地址（`localhost` / `127.0.0.0/8` / `::1`）。 */
function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') return true
  return /^127(?:\.\d{1,3}){3}$/u.test(normalized)
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return `adapter process exited (code ${code === null ? 'null' : String(code)}, signal ${signal ?? 'null'})`
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 一次 TCP 连接尝试（不重试）；成功后把 socket 交回给调用方。 */
async function connectOnce(host: string, port: number, timeoutMs: number): Promise<Socket> {
  const socket = createConnection({ host, port })
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('error', onError)
      if (error === undefined) {
        resolve()
      } else {
        socket.destroy()
        reject(error)
      }
    }
    const onConnect = (): void => finish()
    const onError = (cause: Error): void => finish(new Error(cause.message))
    const timer = setTimeout(() => finish(new Error(`connect within ${String(timeoutMs)} ms timed out`)), timeoutMs)
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
  return socket
}
