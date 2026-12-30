/**
 * CDP 会话内核（内部模块）：Node inspector 与浏览器页面共用的协议面。
 *
 * 票 14 把票 12 的 `CdpBackend` 拆成两层：
 *
 * - 本模块负责「跟 CDP 端点说话」——WebSocket 命令/响应匹配、每条命令超时、
 *   事件缓冲、`scriptId → url` 索引、暂停/继续的状态与翻译、栈帧/变量/求值；
 * - 两个后端（`cdp.ts` 的 Node inspector、`browser.ts` 的页面 target）负责
 *   「URL 怎么映射成工作区路径」「断点怎么落到目标」「怎么启动/回收目标」。
 *
 * 这样浏览器版不必再抄一遍帧/变量/求值，Node 版的入口门闩也不会泄漏到页面
 * 版里：暂停策略是构造参数（`onPause`），缺省接受全部暂停。
 *
 * ## 行号
 *
 * CDP 全是 0-based；端口契约是 1-based，只在边界转换。
 *
 * ## 入口暂停
 *
 * 会话记一个「被吞掉的暂停」计数：吞掉一个暂停（无论是否主动 resume）之后，
 * 它对应的下一个 `Debugger.resumed` 也不往上推。Node 的 `--inspect-brk` 门闩
 * 用这个机制保证会话状态机不会凭空从 paused 变成 running；浏览器后端不设
 * `onPause`，所有暂停照常翻译。
 *
 * ## 失败
 *
 * 连接失败（`/json/list` 拉不到 / WebSocket 连不上）在连接函数里抛带原因的
 * `Error`；连上之后的每条命令都带超时，失败以 `{ ok: false, error }` 返回，
 * 不抛到会话外（ADR-0033 第 1 条：失败必须带原因）。
 */
import { fileURLToPath } from 'node:url'
import type {
  DebugBackendEvent,
  DebugCommandResult,
  DebugEvaluation,
  DebugEvaluationResult,
  DebugFrame,
  DebugFramesResult,
  DebugSourcePosition,
  DebugThreadsResult,
  DebugVariable,
  DebugVariablesResult,
} from '@zhangzhian/dsh-ide-shared/debug'

export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
export const DEFAULT_RETRY_DELAY_MS = 250
/** 还没有订阅者时的事件缓冲上限（连接与 `new DebugSession` 之间可能有事件）。 */
const MAX_QUEUED_EVENTS = 64
/** `WebSocket.OPEN`（不依赖具体实现暴露常量）。 */
const WS_OPEN = 1

/** 一个 CDP target（只取我们需要的字段）。 */
export interface CdpTarget {
  readonly id?: string | undefined
  readonly type?: string | undefined
  readonly url?: string | undefined
  readonly webSocketDebuggerUrl: string
}

/** `/json/list` 的 HTTP 响应（测试注入假 fetch 用）。 */
export interface CdpFetchResponse {
  readonly ok: boolean
  readonly status: number
  json(): Promise<unknown>
}

/** `/json/list` 的取数函数（默认 Node 全局 `fetch`；测试注入）。 */
export type CdpFetch = (
  url: string,
  init?: { readonly signal?: AbortSignal },
) => Promise<CdpFetchResponse>

/** WebSocket 事件的最小形状（`message` / `close` / `error`）。 */
export interface CdpWebSocketEvent {
  readonly data?: unknown
  readonly code?: number
  readonly reason?: string
  readonly message?: string
  readonly error?: unknown
}

/** WebSocket 的最小端口（默认全局 `WebSocket`；测试注入假实现）。 */
export interface CdpWebSocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: CdpWebSocketEvent) => void,
  ): void
  removeEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: CdpWebSocketEvent) => void,
  ): void
}

/** 造 WebSocket 的工厂（测试注入假实现；生产用全局 `WebSocket`）。 */
export type CdpWebSocketFactory = (url: string) => CdpWebSocket

/** 一条 CDP 命令的结果。 */
export type CdpOutcome =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | { readonly ok: false; readonly error: string }

/** `Debugger.paused` 里的一帧（只保留端口要用的字段）。 */
export interface CdpCallFrame {
  readonly callFrameId: string
  readonly functionName?: string | undefined
  readonly url?: string | undefined
  readonly scriptId?: string | undefined
  readonly lineNumber?: number | undefined
  readonly columnNumber?: number | undefined
  readonly scopeChain?: readonly { readonly object?: { readonly objectId?: string } }[] | undefined
}

/** 暂停策略看到的原始事实。 */
export interface CdpPauseInfo {
  /** CDP 的原始 reason（`other` / `Break on start` / `step` …）。 */
  readonly reason: string
  readonly hitBreakpoints: readonly string[]
}

/** 暂停策略的裁决。 */
export type CdpPauseDecision =
  | { readonly accept: true }
  /** `resume: true` = 吞掉之后主动 `Debugger.resume`，别把目标留在入口。 */
  | { readonly accept: false; readonly resume?: boolean }

/** 栈帧映射：后端把 URL / sourcemap 翻译成工作区路径与 1-based 行号。 */
export interface CdpFrameMapping {
  readonly path?: string | undefined
  /** 1-based 行号；缺省用 CDP 的生成位置。 */
  readonly line?: number | undefined
}

/** 帧映射函数；返回 undefined 表示照生成位置显示。 */
export type CdpFrameMapper = (frame: CdpCallFrame, index: number) => CdpFrameMapping | undefined

/** 会话钩子（后端专属行为）。 */
export interface CdpSessionOptions {
  /** 每条 CDP 命令的超时（默认 10s；0 = 不超时）。 */
  readonly requestTimeoutMs?: number | undefined
  /** 宿主日志（命令失败 / 被吞的暂停 / 非 JSON 消息）。 */
  readonly log?: ((message: string) => void) | undefined
  /** 暂停策略（缺省接受全部暂停；Node 用它做入口门闩）。 */
  readonly onPause?: ((info: CdpPauseInfo) => CdpPauseDecision) | undefined
  /** `Debugger.scriptParsed` 已记入索引之后调用（浏览器用它解析 sourcemap）。 */
  readonly onScriptParsed?:
    | ((scriptId: string, url: string | undefined, params: Record<string, unknown>) => void)
    | undefined
  /** `Debugger.breakpointResolved` 或 `scriptParsed.resolvedBreakpoints`。 */
  readonly onBreakpointResolved?: ((breakpointId: string) => void) | undefined
  /**
   * `Runtime.addBinding` 注册的回调名（日志点输出用）。
   *
   * 命中断点时条件表达式调用这个绑定，目标回 `Runtime.bindingCalled`；
   * payload 是 JSON `{ category: 'log' | 'error', text }`，这里翻成
   * `{ kind: 'output' }` 事件。其它绑定名（用户自己的）不碰。
   */
  readonly outputBinding?: string | undefined
  /** 其它所有事件（页面导航 / 执行上下文销毁等）。 */
  readonly onEvent?: ((method: string, params: Record<string, unknown>) => void) | undefined
}

/** 在飞命令。 */
interface PendingCommand {
  readonly method: string
  readonly resolve: (outcome: CdpOutcome) => void
  readonly timer: ReturnType<typeof setTimeout> | undefined
}

/** 一个 CDP 连接上的调试会话（Node 与浏览器共用）。 */
export class CdpSession {
  private readonly socket: CdpWebSocket
  private readonly options: CdpSessionOptions
  private readonly requestTimeoutMs: number
  private readonly listeners = new Set<(event: DebugBackendEvent) => void>()
  private readonly queuedEvents: DebugBackendEvent[] = []
  private readonly pending = new Map<number, PendingCommand>()
  /** `scriptId → url`（`callFrame.url` 在真机上可能是空串，只能靠这里还原）。 */
  private readonly scriptUrls = new Map<string, string>()
  private callFrames: readonly CdpCallFrame[] = []
  private nextId = 1
  private paused = false
  /** 被策略吞掉、还没等到对应 `Debugger.resumed` 的暂停数。 */
  private swallowedPauses = 0
  private exitEmitted = false
  private socketClosed = false
  private disposed = false

  constructor(socket: CdpWebSocket, options: CdpSessionOptions = {}) {
    this.socket = socket
    this.options = options
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    socket.addEventListener('message', this.onMessage)
    socket.addEventListener('close', this.onClose)
    socket.addEventListener('error', this.onError)
  }

  onEvent(listener: (event: DebugBackendEvent) => void): () => void {
    this.listeners.add(listener)
    // 连接与「会话订阅」之间到达的事件补发（例如目标在 attach 后立刻退出）。
    const queued = this.queuedEvents.splice(0)
    for (const event of queued) {
      try {
        listener(event)
      } catch (cause) {
        this.log(`cdp event listener failed: ${messageOf(cause)}`)
      }
    }
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 开启协议域（`Runtime.enable` / `Debugger.enable` / `Page.enable`）。
   *
   * 失败抛给打开会话的人：目标拒绝握手等于这次 attach 没发生。
   */
  async start(methods: readonly string[]): Promise<void> {
    for (const method of methods) {
      const outcome = await this.send(method, {})
      if (!outcome.ok) throw new Error(`the debug target rejected ${method}: ${outcome.error}`)
    }
  }

  /** 发一条 CDP 命令（带超时；失败不抛）。 */
  send(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<CdpOutcome> {
    if (this.disposed) return Promise.resolve({ ok: false, error: 'debug session disposed' })
    if (this.socketClosed || this.exitEmitted) {
      return Promise.resolve({ ok: false, error: 'the debugger connection is closed' })
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise<CdpOutcome>((resolve) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              resolve({
                ok: false,
                error: `request "${method}" timed out after ${String(timeoutMs)} ms`,
              })
            }, timeoutMs)
          : undefined
      this.pending.set(id, { method, resolve, timer })
      try {
        this.socket.send(JSON.stringify({ id, method, params }))
      } catch (cause) {
        this.pending.delete(id)
        if (timer !== undefined) clearTimeout(timer)
        resolve({ ok: false, error: `${method} failed: ${messageOf(cause)}` })
      }
    })
  }

  async resume(): Promise<DebugCommandResult> {
    return commandOf(await this.send('Debugger.resume', {}))
  }

  async pause(): Promise<DebugCommandResult> {
    return commandOf(await this.send('Debugger.pause', {}))
  }

  async step(mode: 'over' | 'into' | 'out'): Promise<DebugCommandResult> {
    const method =
      mode === 'over' ? 'Debugger.stepOver' : mode === 'into' ? 'Debugger.stepInto' : 'Debugger.stepOut'
    return commandOf(await this.send(method, {}))
  }

  async threads(): Promise<DebugThreadsResult> {
    if (!this.usable) return { ok: false, threads: [], error: this.notReadyError() }
    // CDP 页面 / Node 主线程固定只有一个；线程切换没有意义。
    return { ok: true, threads: [{ id: '1', name: 'MainThread', current: true }] }
  }

  async frames(map?: CdpFrameMapper | undefined): Promise<DebugFramesResult> {
    if (!this.usable) return { ok: false, frames: [], error: this.notReadyError() }
    if (!this.paused) return { ok: false, frames: [], error: 'the debugger is not paused' }
    const frames: DebugFrame[] = this.callFrames.map((frame, index) => {
      const mapped = map?.(frame, index)
      const path = mapped?.path
      const className = path?.split('/').pop() ?? fileNameOfUrl(frame.url) ?? ''
      return {
        index,
        className,
        method: frame.functionName ?? '',
        // CDP 的 lineNumber 是 0-based；端口契约是 1-based。
        line: mapped?.line ?? (frame.lineNumber ?? 0) + 1,
        ...(path === undefined ? {} : { path }),
      }
    })
    return { ok: true, frames }
  }

  async variables(frameIndex: number): Promise<DebugVariablesResult> {
    if (!this.usable) return { ok: false, variables: [], error: this.notReadyError() }
    const frame = this.callFrames[frameIndex]
    if (frame === undefined) {
      return { ok: false, variables: [], error: 'no stack frame is available; read the call stack first' }
    }
    const objectId = frame.scopeChain?.[0]?.object?.objectId
    if (objectId === undefined) return { ok: true, variables: [] }
    const outcome = await this.send('Runtime.getProperties', {
      objectId,
      ownProperties: true,
      accessorPropertiesOnly: false,
      generatePreview: false,
    })
    if (!outcome.ok) return { ok: false, variables: [], error: outcome.error }
    const raw = Array.isArray(outcome.result.result) ? outcome.result.result : []
    const variables: DebugVariable[] = []
    for (const property of raw) {
      const variable = variableOf(property)
      if (variable !== undefined) variables.push(variable)
    }
    return { ok: true, variables }
  }

  async evaluate(frameIndex: number, expression: string): Promise<DebugEvaluationResult> {
    if (!this.usable) return { ok: false, error: this.notReadyError() }
    const frame = this.callFrames[frameIndex]
    if (frame === undefined) {
      return { ok: false, error: 'no stack frame is available; read the call stack first' }
    }
    const outcome = await this.send('Debugger.evaluateOnCallFrame', {
      callFrameId: frame.callFrameId,
      expression,
      silent: false,
      returnByValue: false,
      generatePreview: false,
    })
    if (!outcome.ok) return { ok: false, error: outcome.error }
    const exception = asRecord(outcome.result.exceptionDetails)
    if (exception !== undefined) {
      const thrown = asRecord(exception.exception)
      const description = stringOf(thrown?.description) ?? stringOf(exception.text)
      return { ok: false, error: description ?? 'evaluation failed' }
    }
    const result = asRecord(outcome.result.result)
    if (result === undefined) return { ok: false, error: 'the debugger returned no evaluation result' }
    const evaluation: DebugEvaluation = {
      type: stringOf(result.subtype) ?? stringOf(result.type) ?? '',
      value: describeRemoteObject(result),
    }
    return { ok: true, evaluation }
  }

  async selectThread(_threadId: string): Promise<void> {
    // CDP 页面 / Node 主线程只有一个：线程 id 恒为 '1'，切换是空操作。
  }

  /** 当前暂停帧（浏览器后端做 sourcemap 映射时读）。 */
  currentCallFrames(): readonly CdpCallFrame[] {
    return this.callFrames
  }

  scriptUrlOf(scriptId: string): string | undefined {
    return this.scriptUrls.get(scriptId)
  }

  get isPaused(): boolean {
    return this.paused
  }

  get isUsable(): boolean {
    return this.usable
  }

  /** 目标端事件翻译成端口的三件套；页面关闭 / target 消失也走这里。 */
  emitExit(reason: string): void {
    this.emitExitOnce(reason)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.socket.removeEventListener('message', this.onMessage)
    this.socket.removeEventListener('close', this.onClose)
    this.socket.removeEventListener('error', this.onError)
    this.failAll('debug session disposed')
    try {
      this.socket.close()
    } catch {
      // 连接已经没了：dispose 必须幂等。
    }
    this.callFrames = []
    this.paused = false
    this.scriptUrls.clear()
    this.listeners.clear()
    this.queuedEvents.length = 0
  }

  /** 端口风格的未就绪原因（Node 的既有错误文案保持不变）。 */
  notReadyError(): string {
    if (this.disposed) return 'debug session disposed'
    if (this.socketClosed || this.exitEmitted) return 'the debugger connection is closed'
    return 'the debugger is not attached'
  }

  private get usable(): boolean {
    return !this.disposed && !this.socketClosed && !this.exitEmitted
  }

  private readonly onMessage = (event: CdpWebSocketEvent): void => {
    if (this.disposed) return
    const text = typeof event.data === 'string' ? event.data : String(event.data ?? '')
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch {
      this.log('cdp ignored a non-JSON WebSocket message')
      return
    }
    const record = asRecord(message)
    if (record === undefined) return
    const id = record.id
    if (typeof id === 'number') {
      this.settle(id, record)
      return
    }
    const method = stringOf(record.method)
    if (method === undefined) return
    this.handleEvent(method, asRecord(record.params) ?? {})
  }

  private settle(id: number, message: Record<string, unknown>): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    const error = asRecord(message.error)
    if (error !== undefined) {
      const detail = stringOf(error.message) ?? 'unknown error'
      const data = stringOf(error.data)
      pending.resolve({
        ok: false,
        error: `${pending.method} failed: ${detail}${data === undefined ? '' : ` (${data})`}`,
      })
      return
    }
    pending.resolve({ ok: true, result: asRecord(message.result) ?? {} })
  }

  private handleEvent(method: string, params: Record<string, unknown>): void {
    if (method === 'Debugger.scriptParsed') {
      this.recordScript(params)
    } else if (method === 'Debugger.paused') {
      this.handlePaused(params)
    } else if (method === 'Debugger.resumed') {
      this.handleResumed()
    } else if (method === 'Debugger.breakpointResolved') {
      const breakpointId = stringOf(params.breakpointId)
      if (breakpointId !== undefined) this.options.onBreakpointResolved?.(breakpointId)
    } else if (method === 'Runtime.bindingCalled') {
      this.handleOutputBinding(params)
    } else if (method === 'Runtime.executionContextsCleared') {
      // 导航 / reload：旧 scriptId 与暂停状态全部作废。
      this.scriptUrls.clear()
      this.callFrames = []
      this.paused = false
    }
    // 页面导航、执行上下文销毁等由后端自己解释。
    this.options.onEvent?.(method, params)
  }

  /** `Runtime.bindingCalled` → 调试输出事件（只认本会话注册的绑定名）。 */
  private handleOutputBinding(params: Record<string, unknown>): void {
    const binding = this.options.outputBinding
    if (binding === undefined || stringOf(params.name) !== binding) return
    const payload = typeof params.payload === 'string' ? params.payload : undefined
    if (payload === undefined) return
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      this.log('cdp ignored a malformed debug output binding payload')
      return
    }
    const record = asRecord(parsed)
    const text = record?.text
    const category = record?.category === 'error' ? 'error' : record?.category === 'log' ? 'log' : undefined
    if (typeof text !== 'string' || category === undefined) {
      this.log('cdp ignored a debug output binding payload without category/text')
      return
    }
    this.emit({ kind: 'output', text, category })
  }

  private handlePaused(params: Record<string, unknown>): void {
    const rawReason = stringOf(params.reason) ?? ''
    const hitBreakpoints = Array.isArray(params.hitBreakpoints)
      ? params.hitBreakpoints.filter((hit): hit is string => typeof hit === 'string')
      : []
    const frames = Array.isArray(params.callFrames)
      ? params.callFrames
          .map((frame) => callFrameOf(frame, this.scriptUrls))
          .filter((frame): frame is CdpCallFrame => frame !== undefined)
      : []
    const decision = this.options.onPause?.({ reason: rawReason, hitBreakpoints }) ?? { accept: true }
    if (!decision.accept) {
      this.swallowedPauses += 1
      this.callFrames = []
      this.paused = false
      if (decision.resume === true) {
        void this.send('Debugger.resume', {}).then((outcome) => {
          if (!outcome.ok) this.log(`cdp entry resume failed: ${outcome.error}`)
        })
      }
      return
    }
    this.paused = true
    this.callFrames = frames
    this.emit({ kind: 'paused', reason: pauseReasonOf(rawReason, hitBreakpoints) })
  }

  private handleResumed(): void {
    this.paused = false
    this.callFrames = []
    // 被吞掉的入口暂停，它对应的 resumed 也不能推给会话（否则状态机凭空 running）。
    if (this.swallowedPauses > 0) {
      this.swallowedPauses -= 1
      return
    }
    this.emit({ kind: 'resumed' })
  }

  /** `Debugger.scriptParsed`：建 `scriptId → url` 索引，并收下随事件带的断点解析。 */
  private recordScript(params: Record<string, unknown>): void {
    const scriptId = stringOf(params.scriptId)
    const url = stringOf(params.url)
    if (scriptId !== undefined && url !== undefined) this.scriptUrls.set(scriptId, url)
    const resolved = Array.isArray(params.resolvedBreakpoints) ? params.resolvedBreakpoints : []
    for (const entry of resolved) {
      const breakpointId = stringOf(asRecord(entry)?.breakpointId)
      if (breakpointId !== undefined) this.options.onBreakpointResolved?.(breakpointId)
    }
    if (scriptId !== undefined) this.options.onScriptParsed?.(scriptId, url, params)
  }

  private readonly onClose = (event: CdpWebSocketEvent): void => {
    if (this.disposed) return
    this.socketClosed = true
    const code = event.code
    const reason = event.reason
    const detail =
      code === undefined && reason === undefined
        ? ''
        : ` (${[code === undefined ? undefined : `code ${String(code)}`, reason].filter(Boolean).join(', ')})`
    this.paused = false
    this.callFrames = []
    this.failAll(`the debugger connection closed${detail}`)
    this.emitExitOnce(`the debugger connection closed${detail}`)
  }

  private readonly onError = (event: CdpWebSocketEvent): void => {
    if (this.disposed) return
    const detail =
      event.message ?? (event.error instanceof Error ? event.error.message : undefined) ?? 'unknown error'
    this.log(`cdp WebSocket error: ${detail}`)
  }

  private emitExitOnce(reason: string): void {
    if (this.exitEmitted) return
    this.exitEmitted = true
    this.emit({ kind: 'exit', reason })
  }

  private emit(event: DebugBackendEvent): void {
    if (this.listeners.size === 0) {
      this.queuedEvents.push(event)
      while (this.queuedEvents.length > MAX_QUEUED_EVENTS) this.queuedEvents.shift()
      return
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (cause) {
        this.log(`cdp event listener failed: ${messageOf(cause)}`)
      }
    }
  }

  private failAll(reason: string): void {
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const command of pending) {
      if (command.timer !== undefined) clearTimeout(command.timer)
      command.resolve({ ok: false, error: reason })
    }
  }

  private log(message: string): void {
    this.options.log?.(message)
  }
}

// ─────────────────────────── 连接 ───────────────────────────

/** 默认 `/json/list` 取数（Node 全局 `fetch`）。 */
export const defaultFetch: CdpFetch = (url, init) => fetch(url, init)

/** 默认 WebSocket 工厂（Node 24 全局 `WebSocket`）。 */
export const defaultCreateWebSocket: CdpWebSocketFactory = (url) => new WebSocket(url)

/** 发现 target 的参数。 */
export interface DiscoverCdpTargetOptions {
  /** `/json/list` 的完整 URL。 */
  readonly url: string
  readonly connectTimeoutMs: number
  readonly retryDelayMs: number
  readonly fetch: CdpFetch
  /** 从响应里选一个 target；返回 undefined 继续轮询。 */
  readonly select: (targets: readonly CdpTarget[]) => CdpTarget | undefined
  /** 错误文案里的目标描述（Node inspector / browser）。 */
  readonly description: string
  readonly log?: ((message: string) => void) | undefined
}

/**
 * 轮询 `/json/list` 直到选出一个 target。
 *
 * 目标可能比连接方晚起来（浏览器导航还没完成 / inspector 端口监听在 spawn
 * 之后），所以按 `retryDelayMs` 退避重试到 `connectTimeoutMs`；最后一次失败
 * 原因带在错误里。
 */
export async function discoverCdpTarget(options: DiscoverCdpTargetOptions): Promise<CdpTarget> {
  const deadline = Date.now() + options.connectTimeoutMs
  let lastError = 'no target was reported'
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(
        `could not reach ${options.description} at ${options.url} within ${String(
          options.connectTimeoutMs,
        )} ms: ${lastError}`,
      )
    }
    const controller = new AbortController()
    const attemptTimeout = setTimeout(() => controller.abort(), Math.min(remaining, 2_000))
    try {
      const response = await options.fetch(options.url, { signal: controller.signal })
      if (response.ok) {
        const body = await response.json()
        const targets = Array.isArray(body)
          ? body
              .map((entry) => targetOf(entry))
              .filter((target): target is CdpTarget => target !== undefined)
          : []
        const target = options.select(targets)
        if (target !== undefined) return target
        lastError = 'the endpoint reported no matching target'
      } else {
        lastError = `the endpoint answered HTTP ${String(response.status)}`
      }
    } catch (cause) {
      lastError = messageOf(cause)
    } finally {
      clearTimeout(attemptTimeout)
    }
    options.log?.(`cdp /json/list not ready yet: ${lastError}`)
    const wait = Math.min(options.retryDelayMs, Math.max(0, deadline - Date.now()))
    if (wait > 0) await delay(wait)
  }
}

/** 连上 WebSocket 并等 `open`（失败 / 超时都带可读原因）。 */
export async function openCdpWebSocket(
  create: CdpWebSocketFactory,
  url: string,
  timeoutMs: number,
  description = 'debugger',
): Promise<CdpWebSocket> {
  let socket: CdpWebSocket
  try {
    socket = create(url)
  } catch (cause) {
    throw new Error(`could not open ${description} WebSocket at ${url}: ${messageOf(cause)}`)
  }
  if (socket.readyState === WS_OPEN) return socket
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('error', onError)
      socket.removeEventListener('close', onClose)
      if (error === undefined) {
        resolve()
        return
      }
      try {
        socket.close()
      } catch {
        // 握手失败：关不掉也不影响报错。
      }
      reject(error)
    }
    const onOpen = (): void => finish()
    const onError = (event: CdpWebSocketEvent): void =>
      finish(
        new Error(
          `could not open the ${description} WebSocket at ${url}: ${event.message ?? 'WebSocket error'}`,
        ),
      )
    const onClose = (event: CdpWebSocketEvent): void => {
      const detail = event.code === undefined ? '' : ` (code ${String(event.code)})`
      finish(new Error(`the ${description} WebSocket closed before it opened${detail}`))
    }
    const timer = setTimeout(() => {
      finish(new Error(`the ${description} WebSocket did not open within ${String(timeoutMs)} ms`))
    }, timeoutMs)
    socket.addEventListener('open', onOpen)
    socket.addEventListener('error', onError)
    socket.addEventListener('close', onClose)
  })
  return socket
}

// ─────────────────────────── 小工具 ───────────────────────────

/** `/json/list` 的一条记录 → target（缺 `webSocketDebuggerUrl` 的忽略）。 */
function targetOf(value: unknown): CdpTarget | undefined {
  const record = asRecord(value)
  const webSocketDebuggerUrl = stringOf(record?.webSocketDebuggerUrl)
  if (webSocketDebuggerUrl === undefined) return undefined
  const id = stringOf(record?.id)
  const type = stringOf(record?.type)
  const url = stringOf(record?.url)
  return {
    webSocketDebuggerUrl,
    ...(id === undefined ? {} : { id }),
    ...(type === undefined ? {} : { type }),
    ...(url === undefined ? {} : { url }),
  }
}

/** 1-based 行号 / 非空路径的前置校验。 */
export function validatePosition(at: DebugSourcePosition): string | undefined {
  if (typeof at.path !== 'string' || at.path.trim() === '') return 'breakpoint path is empty'
  if (!Number.isInteger(at.line) || at.line < 1) {
    return `breakpoint line must be a positive integer (got ${String(at.line)})`
  }
  return undefined
}

/** 一条命令结果 → 端口结果。 */
export function commandOf(outcome: CdpOutcome): DebugCommandResult {
  return outcome.ok ? { ok: true } : { ok: false, error: outcome.error }
}

/** CDP 的暂停原因 + `hitBreakpoints` → 端口的三件套。 */
export function pauseReasonOf(
  reason: string,
  hitBreakpoints: readonly string[],
): 'breakpoint' | 'step' | 'pause' {
  // Node 24 的断点命中是 reason `other` + 非空 hitBreakpoints，不是 reason `breakpoint`。
  if (hitBreakpoints.length > 0) return 'breakpoint'
  if (reason === 'step') return 'step'
  if (reason === 'breakpoint' || reason === 'instrumentation') return 'breakpoint'
  // `pause` / `debugCommand` / `other` / 异常…都按用户暂停处理，至少不丢暂停。
  return 'pause'
}

/**
 * `Debugger.paused` 的一帧 → 内部形状（缺 `callFrameId` 的帧丢弃）。
 *
 * 真机上 `callFrame.url` 可能是空串，源码位置在 `location`；URL 从
 * `Debugger.scriptParsed` 建的索引里取。
 */
function callFrameOf(
  value: unknown,
  scriptUrls: ReadonlyMap<string, string>,
): CdpCallFrame | undefined {
  const record = asRecord(value)
  const callFrameId = stringOf(record?.callFrameId)
  if (callFrameId === undefined) return undefined
  const location = asRecord(record?.location)
  const scriptId = stringOf(location?.scriptId)
  const url = stringOf(record?.url) ?? (scriptId === undefined ? undefined : scriptUrls.get(scriptId))
  const lineNumber = typeof location?.lineNumber === 'number' ? location.lineNumber : undefined
  const columnNumber = typeof location?.columnNumber === 'number' ? location.columnNumber : undefined
  const functionName = stringOf(record?.functionName)
  const scopeChain = Array.isArray(record?.scopeChain)
    ? record.scopeChain.map((scope) => {
        const object = asRecord(asRecord(scope)?.object)
        const objectId = stringOf(object?.objectId)
        return objectId === undefined ? {} : { object: { objectId } }
      })
    : undefined
  return {
    callFrameId,
    ...(functionName === undefined ? {} : { functionName }),
    ...(url === undefined ? {} : { url }),
    ...(scriptId === undefined ? {} : { scriptId }),
    ...(lineNumber === undefined ? {} : { lineNumber }),
    ...(columnNumber === undefined ? {} : { columnNumber }),
    ...(scopeChain === undefined ? {} : { scopeChain }),
  }
}

/** `Runtime.getProperties` 的一条属性 → `DebugVariable`。 */
function variableOf(value: unknown): DebugVariable | undefined {
  const record = asRecord(value)
  const name = stringOf(record?.name)
  if (name === undefined) return undefined
  const remote = asRecord(record?.value)
  return {
    name,
    type: stringOf(remote?.subtype) ?? stringOf(remote?.type) ?? '',
    value: describeRemoteObject(remote),
  }
}

/** CDP RemoteObject 的人话值：优先 `description`，其次原始 `value`。 */
function describeRemoteObject(remote: Record<string, unknown> | undefined): string {
  const description = stringOf(remote?.description)
  if (description !== undefined) return description
  const value = remote?.value
  if (value === undefined) return ''
  return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
}

/** `ws://` / `wss://` 且主机是回环的 URL（否则 undefined）。 */
export function loopbackWebSocketUrl(text: string): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return undefined
  if (!isLoopbackHost(parsed.hostname.replace(/^\[/u, '').replace(/\]$/u, ''))) return undefined
  return parsed.href
}

/** 回环地址判定（IPv4 127/8、IPv6 ::1、localhost）。 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '')
  if (normalized === 'localhost' || normalized === '::1') return true
  return /^127(?:\.\d{1,3}){3}$/u.test(normalized)
}

/** URL 里的主机（IPv6 要加方括号）。 */
export function hostForUrl(host: string): string {
  const normalized = host.trim().replace(/^\[/u, '').replace(/\]$/u, '')
  return normalized.includes(':') ? `[${normalized}]` : normalized
}

/** 工作区相对路径归一（Windows 反斜杠 → `/`）。 */
export function normalizeRelativePath(relativePath: string): string {
  return relativePath.replaceAll('\\', '/')
}

/** `file://` URL 的文件名；其他 URL 取 pathname 最后一段。 */
export function fileNameOfUrl(urlText: string | undefined): string | undefined {
  if (urlText === undefined || urlText === '') return undefined
  try {
    if (urlText.startsWith('file:')) return fileURLToPath(urlText).split(/[/\\]/u).pop()
  } catch {
    // 非法 file URL：走普通 URL 解析。
  }
  try {
    return new URL(urlText).pathname.split('/').filter(Boolean).pop()
  } catch {
    return undefined
  }
}

/** 未知值 → 普通对象（数组 / null 返回 undefined）。 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** 未知值 → 非空字符串（否则 undefined）。 */
export function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 异常 → 可读一句话（Node 的 `fetch failed` 真正原因在 `cause` 里）。 */
export function messageOf(cause: unknown): string {
  if (cause instanceof Error) {
    const nested = cause.cause
    return nested instanceof Error ? `${cause.message}: ${nested.message}` : cause.message
  }
  return String(cause)
}

/** 等一小段。 */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}
