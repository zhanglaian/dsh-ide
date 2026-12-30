/**
 * `DebugBackend` 的 DAP 实现（ADR-0033 第 2 条）。
 *
 * 这一层只做「端口 ↔ 协议」的翻译，不认识任何语言：
 * - 生命周期：`initialize` → `launch` / `attach` → `initialized` →
 *   （按能力位）`setExceptionBreakpoints` → `configurationDone`；
 * - 断点：端口是「单条增删」，DAP 是「按文件整组替换」——这里为每个文件维护
 *   行号集合，每次变更重发整组，把响应的 `verified` / `message` 回填成
 *   `ok` / `error`；
 * - 路径：断点进来是工作区相对路径，DAP 用绝对路径；出站拼绝对、入站把
 *   `source.path` 映射回相对（映射不到时保留原值）；
 * - 事件：`stopped` / `continued` / `exited` / `terminated` → 端口的三件套；
 * - 失败：每个方法都返回结果，不把适配器的错误抛到会话外；错误文本带 stderr
 *   尾巴（适配器崩了的时候那是唯一线索）。
 *
 * 会话状态机、断点注册表、静音、快照都不在这里（`session.ts` 的职责）。
 */
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DebugEvaluation, DebugFrame, DebugThread, DebugVariable } from '../../contract.js'
import type {
  DebugBackend,
  DebugBackendEvent,
  DebugBreakpointResult,
  DebugCommandResult,
  DebugEvaluationResult,
  DebugFramesResult,
  DebugSourcePosition,
  DebugThreadsResult,
  DebugVariablesResult,
} from '@zhangzhian/dsh-ide-shared/debug'
import { DapConnection } from './connection.js'
import type { DapEvent } from './messages.js'
import { openDapTransport, type DapTransport, type DapTransportSpec } from './transport.js'

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
const MAX_STACK_FRAMES = 20
/** 还没有订阅者时的事件缓冲上限（attach 到已经暂停的目标时，首帧 paused 会早到）。 */
const MAX_QUEUED_EVENTS = 64

/** `launch` 启动语义（适配器负责起目标）。 */
export interface DapLaunchStartup {
  readonly kind: 'launch'
  readonly arguments?: Readonly<Record<string, unknown>> | undefined
}

/** `attach` 启动语义（目标已经在跑 / 由别处挂起）。 */
export interface DapAttachStartup {
  readonly kind: 'attach'
  readonly arguments?: Readonly<Record<string, unknown>> | undefined
}

/** 启动语义：二选一。 */
export type DapStartup = DapLaunchStartup | DapAttachStartup

/** 打开一个 DAP 后端所需的参数（全部语言无关）。 */
export interface DebugProtocolBackendOptions {
  /** 工作区根（绝对路径）；断点路径与栈帧路径都相对它翻译。 */
  readonly root: string
  /** 连接参数：stdio 由这里 spawn 适配器，tcp 连回环端点。 */
  readonly transport: DapTransportSpec
  /** 启动语义与参数。 */
  readonly startup: DapStartup
  /** `initialize` 里报给适配器的标识（默认 `dsh` / `dsh-ide`）。 */
  readonly adapterId?: string | undefined
  readonly clientId?: string | undefined
  readonly clientName?: string | undefined
  /** 每个请求的超时（默认 10s）。 */
  readonly requestTimeoutMs?: number | undefined
  /** 等 `initialized` 事件的超时（默认 10s）。 */
  readonly startupTimeoutMs?: number | undefined
  /** TCP 连接超时（默认 5s）。 */
  readonly connectTimeoutMs?: number | undefined
  /** 保留的适配器 stderr 行数（默认 40）。 */
  readonly stderrLines?: number | undefined
  /**
   * 异常断点过滤器。
   *
   * 省略 = **不发** `setExceptionBreakpoints`；调用方只在适配器声明了
   * `exceptionBreakpoints` 能力位时才传（ADR-0033 第 4 条：未声明 = 入口不出现）。
   */
  readonly exceptionBreakpoints?: readonly string[] | undefined
  readonly log?: ((message: string) => void) | undefined
}

/** 一条断点在目标里的落地结果（按请求行号索引）。 */
interface BreakpointEntry {
  readonly verified: boolean
  readonly location: string
  readonly message?: string
}

/** 一个期望断点的配置（DAP 的 condition / hitCondition / logMessage；省略 = 普通断点）。 */
interface DapBreakpointSpec {
  readonly condition?: string
  readonly hitCondition?: string
  readonly logMessage?: string
}

/** 一次 `setBreakpoints` 的整组结果。 */
interface BreakpointGroupResult {
  readonly entries: ReadonlyMap<number, BreakpointEntry>
  readonly error?: string
}

/** 一帧的私有 id（DAP 的 `frameId`，不是数组下标）。 */
type FrameId = number | undefined

/** 一个工作区的 DAP 调试后端。 */
export class DebugProtocolBackend implements DebugBackend {
  private readonly root: string
  /** 根的真实路径（macOS 的 `/tmp` → `/private/tmp`、符号链接工作区）。 */
  private readonly realRoot: string
  private readonly connection: DapConnection
  private readonly transport: DapTransport
  private readonly startup: DapStartup
  private readonly options: DebugProtocolBackendOptions
  private readonly log: ((message: string) => void) | undefined
  private readonly listeners = new Set<(event: DebugBackendEvent) => void>()
  private readonly queuedEvents: DebugBackendEvent[] = []
  private readonly initializedWaiters = new Set<(error?: Error) => void>()
  /**
   * 每个文件的期望断点（DAP 按文件整组替换，这里保留完整意图）。
   *
   * 键是行号 → 配置：同一行再次 `setBreakpoint` 就是**原地替换** condition /
   * hitCondition / logMessage，整组重发时不会留下旧配置。
   */
  private readonly breakpoints = new Map<string, Map<number, DapBreakpointSpec>>()
  private readonly offEvent: () => void
  private readonly offClose: () => void
  private breakpointQueue: Promise<unknown> = Promise.resolve()
  private adapterCapabilities: Record<string, unknown> = {}
  private frameIds: FrameId[] = []
  private selectedThreadId: string | undefined
  private initializedSeen = false
  private exitEmitted = false
  private ready = false
  private disposed = false

  private constructor(connection: DapConnection, transport: DapTransport, options: DebugProtocolBackendOptions) {
    this.connection = connection
    this.transport = transport
    this.options = options
    this.root = path.resolve(options.root)
    this.realRoot = realPathOf(this.root)
    this.startup = options.startup
    this.log = options.log
    this.offEvent = connection.onEvent((event) => this.handleEvent(event))
    this.offClose = connection.onClose((reason) => this.handleConnectionClosed(reason))
  }

  /**
   * 连接适配器并完成握手。
   *
   * 握手失败会收掉已经起的适配器进程，再抛出带原因的 `Error`（调用方是
   * 「打开会话」那一层，失败要能显示给用户）。
   *
   * @param options - 连接 / 启动 / 超时参数。
   * @returns 已就绪的后端。
   */
  static async connect(options: DebugProtocolBackendOptions): Promise<DebugProtocolBackend> {
    const transport = await openDapTransport(options.transport, {
      ...(options.stderrLines === undefined ? {} : { stderrLines: options.stderrLines }),
      ...(options.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: options.connectTimeoutMs }),
      ...(options.log === undefined ? {} : { log: options.log }),
    })
    const connection = new DapConnection(
      transport,
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      options.log,
    )
    const backend = new DebugProtocolBackend(connection, transport, options)
    try {
      await backend.start()
    } catch (cause) {
      backend.dispose()
      throw cause
    }
    return backend
  }

  onEvent(listener: (event: DebugBackendEvent) => void): () => void {
    this.listeners.add(listener)
    // 首帧 paused 可能在 connect 返回前就到（attach 已暂停的目标）：补发，别吞掉。
    const queued = this.queuedEvents.splice(0)
    for (const event of queued) {
      try {
        listener(event)
      } catch (cause) {
        this.log?.(`dap event listener failed: ${messageOf(cause)}`)
      }
    }
    return () => {
      this.listeners.delete(listener)
    }
  }

  async setBreakpoint(at: DebugSourcePosition): Promise<DebugBreakpointResult> {
    const invalid = validatePosition(at)
    if (invalid !== undefined) return { ok: false, error: invalid }
    if (!this.usable) return { ok: false, error: this.notReadyError() }
    try {
      return await this.enqueue(async () => {
        const file = normalizeRelativePath(at.path)
        const specs = this.breakpoints.get(file) ?? new Map<number, DapBreakpointSpec>()
        specs.set(at.line, dapSpecOf(at))
        this.breakpoints.set(file, specs)
        const group = await this.sendBreakpoints(file)
        const entry = group.entries.get(at.line)
        const location = entry?.location ?? absolutePathOf(this.root, file)
        if (entry?.verified === true) return { ok: true, location }
        return {
          ok: false,
          location,
          error: entry?.message ?? group.error ?? 'the debug adapter did not verify this breakpoint',
        }
      })
    } catch (cause) {
      return { ok: false, error: messageOf(cause) }
    }
  }

  async clearBreakpoint(at: DebugSourcePosition & { readonly location?: string | undefined }): Promise<void> {
    if (!this.usable) return
    try {
      await this.enqueue(async () => {
        const file = normalizeRelativePath(at.path)
        const specs = this.breakpoints.get(file)
        if (specs === undefined) return
        specs.delete(at.line)
        if (specs.size === 0) this.breakpoints.delete(file)
        await this.sendBreakpoints(file)
      })
    } catch (cause) {
      this.log?.(`dap clearBreakpoint failed: ${messageOf(cause)}`)
    }
  }

  async clearAllBreakpoints(): Promise<void> {
    if (!this.usable) return
    try {
      await this.enqueue(async () => {
        const files = [...this.breakpoints.keys()]
        this.breakpoints.clear()
        for (const file of files) await this.sendBreakpoints(file)
      })
    } catch (cause) {
      this.log?.(`dap clearAllBreakpoints failed: ${messageOf(cause)}`)
    }
  }

  async resume(): Promise<DebugCommandResult> {
    return await this.runThreadCommand('continue')
  }

  async pause(): Promise<DebugCommandResult> {
    return await this.runThreadCommand('pause')
  }

  async step(mode: 'over' | 'into' | 'out'): Promise<DebugCommandResult> {
    const command = mode === 'over' ? 'next' : mode === 'into' ? 'stepIn' : 'stepOut'
    return await this.runThreadCommand(command)
  }

  async threads(): Promise<DebugThreadsResult> {
    if (!this.usable) return { ok: false, threads: [], error: this.notReadyError() }
    const outcome = await this.connection.request('threads')
    if (!outcome.ok) return { ok: false, threads: [], error: outcome.error }
    const body = asRecord(outcome.body)
    const raw = body !== undefined && Array.isArray(body.threads) ? body.threads : []
    const threads: DebugThread[] = []
    for (const value of raw) {
      const record = asRecord(value)
      const id = typeof record?.id === 'number' || typeof record?.id === 'string' ? String(record.id) : ''
      if (id === '') continue
      threads.push({
        id,
        name: typeof record?.name === 'string' ? record.name : '',
        current: false,
      })
    }
    const known = threads.some((thread) => thread.id === this.selectedThreadId)
    this.selectedThreadId = known ? this.selectedThreadId : threads[0]?.id
    return {
      ok: true,
      threads: threads.map((thread) => ({ ...thread, current: thread.id === this.selectedThreadId })),
    }
  }

  async frames(): Promise<DebugFramesResult> {
    if (!this.usable) return { ok: false, frames: [], error: this.notReadyError() }
    const threadId = await this.ensureThreadId()
    if (threadId === undefined) return { ok: false, frames: [], error: 'the debug adapter reported no threads' }
    const outcome = await this.connection.request('stackTrace', {
      threadId: dapThreadId(threadId),
      startFrame: 0,
      levels: MAX_STACK_FRAMES,
    })
    if (!outcome.ok) {
      this.frameIds = []
      return { ok: false, frames: [], error: outcome.error }
    }
    const body = asRecord(outcome.body)
    const raw = body !== undefined && Array.isArray(body.stackFrames) ? body.stackFrames : []
    this.frameIds = []
    const frames: DebugFrame[] = []
    for (const [index, value] of raw.entries()) {
      const record = asRecord(value)
      const source = asRecord(record?.source)
      const absolute = typeof source?.path === 'string' ? source.path : undefined
      const mapped = relativePathOf(this.realRoot, absolute) ?? relativePathOf(this.root, absolute)
      const sourceName = typeof source?.name === 'string' && source.name !== '' ? source.name : undefined
      const id = record?.id
      if (typeof id === 'number') this.frameIds[index] = id
      frames.push({
        index,
        className: sourceName ?? mapped?.split('/').pop() ?? '',
        method: typeof record?.name === 'string' ? record.name : '',
        line: typeof record?.line === 'number' ? record.line : 0,
        ...(mapped === undefined ? {} : { path: mapped }),
      })
    }
    return { ok: true, frames }
  }

  async variables(frameIndex: number): Promise<DebugVariablesResult> {
    if (!this.usable) return { ok: false, variables: [], error: this.notReadyError() }
    const frameId = this.frameIds[frameIndex]
    if (frameId === undefined) {
      return { ok: false, variables: [], error: 'no stack frame is available; read the call stack first' }
    }
    const scopes = await this.connection.request('scopes', { frameId })
    if (!scopes.ok) return { ok: false, variables: [], error: scopes.error }
    const scopeBody = asRecord(scopes.body)
    const scopeList = scopeBody !== undefined && Array.isArray(scopeBody.scopes) ? scopeBody.scopes : []
    const firstScope = asRecord(scopeList[0])
    const reference = firstScope?.variablesReference
    if (typeof reference !== 'number') return { ok: true, variables: [] }

    const outcome = await this.connection.request('variables', { variablesReference: reference })
    if (!outcome.ok) return { ok: false, variables: [], error: outcome.error }
    const body = asRecord(outcome.body)
    const raw = body !== undefined && Array.isArray(body.variables) ? body.variables : []
    const variables: DebugVariable[] = raw.map((value) => {
      const record = asRecord(value)
      return {
        name: typeof record?.name === 'string' ? record.name : '',
        type: typeof record?.type === 'string' ? record.type : '',
        value: typeof record?.value === 'string' ? record.value : String(record?.value ?? ''),
      }
    })
    return { ok: true, variables }
  }

  async evaluate(frameIndex: number, expression: string): Promise<DebugEvaluationResult> {
    if (!this.usable) return { ok: false, error: this.notReadyError() }
    const frameId = this.frameIds[frameIndex]
    if (frameId === undefined) {
      return { ok: false, error: 'no stack frame is available; read the call stack first' }
    }
    const outcome = await this.connection.request('evaluate', { frameId, expression, context: 'repl' })
    if (!outcome.ok) return { ok: false, error: outcome.error }
    const body = asRecord(outcome.body)
    const value = body?.result
    return {
      ok: true,
      evaluation: {
        type: typeof body?.type === 'string' ? body.type : '',
        value: typeof value === 'string' ? value : String(value ?? ''),
      },
    }
  }

  async selectThread(threadId: string): Promise<void> {
    this.selectedThreadId = threadId
    this.frameIds = []
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.ready = false
    this.offEvent()
    this.offClose()
    this.connection.close('debug session disposed')
    this.transport.close()
    this.breakpoints.clear()
    this.listeners.clear()
    this.queuedEvents.length = 0
    this.initializedWaiters.clear()
  }

  /** 握手：initialize → launch/attach → initialized → 断点 → configurationDone。 */
  private async start(): Promise<void> {
    const initialized = await this.connection.request('initialize', {
      clientID: this.options.clientId ?? 'dsh-ide',
      clientName: this.options.clientName ?? 'DSH DevTools',
      adapterID: this.options.adapterId ?? 'dsh',
      pathFormat: 'path',
      linesStartAt1: true,
      columnsStartAt1: true,
      supportsVariableType: true,
      supportsRunInTerminalRequest: false,
    })
    if (!initialized.ok) {
      throw new Error(`the debug adapter rejected initialize: ${initialized.error}`)
    }
    this.adapterCapabilities = asRecord(initialized.body) ?? {}

    /*
     * ★ `launch` / `attach` 的响应**不能先 await**。
     *
     * DAP 的启动序列是：适配器收到 launch 后发 `initialized` 事件，客户端装断点
     * 再发 `configurationDone`，**之后**适配器才回 launch 的响应。先等响应会和
     * 适配器互相等死（真机上表现为打开调试要卡满一个超时）。所以这里只观察
     * 失败（失败会立刻结束 initialized 等待），成功留到 configurationDone 之后。
     */
    const initializedEvent = this.waitForInitialized()
    /*
     * ★ 启动请求的 `arguments` **不能是空对象**。
     *
     * 适配器可能把 arguments 原样转发给自己的调试服务端；空对象在某些实现里会被
     * 序列化成"没有 arguments 字段"，对端按 schema 构造请求时直接 TypeError
     * （真机实测：debugpy 1.8.21 回 `__init__() missing 1 required positional
     * argument: 'arguments'`，整次调试在 attach 阶段就失败）。
     *
     * `noDebug: false` 是 DAP 的标准字段，语义中性，且让对象非空 —— 调用方没给
     * 参数时用它兜底；真要定制，适配器自己在 startup.arguments 里给。
     */
    const startupArguments = nonEmptyArguments(this.startup.arguments)
    const startup = this.connection.request(this.startup.kind, startupArguments)
    void startup.then((outcome) => {
      if (!outcome.ok) {
        this.failInitialized(`the debug adapter rejected ${this.startup.kind}: ${outcome.error}`)
      }
    })
    await initializedEvent

    // 正常情况下这里还没有断点；保留这段是为了让「握手期间就调 setBreakpoint」也正确。
    for (const file of [...this.breakpoints.keys()]) await this.sendBreakpoints(file)

    if (this.options.exceptionBreakpoints !== undefined) {
      const result = await this.connection.request('setExceptionBreakpoints', {
        filters: [...this.options.exceptionBreakpoints],
      })
      if (!result.ok) {
        throw new Error(`the debug adapter rejected setExceptionBreakpoints: ${result.error}`)
      }
    }

    /*
     * DAP 规定：适配器没声明 `supportsConfigurationDoneRequest` 时不要发。
     * 声明的适配器必须收到这一条才会真正放行目标。
     */
    if (this.adapterCapabilities.supportsConfigurationDoneRequest === true) {
      const result = await this.connection.request('configurationDone', {})
      if (!result.ok) {
        throw new Error(`the debug adapter rejected configurationDone: ${result.error}`)
      }
    }
    const startupResult = await startup
    if (!startupResult.ok) {
      throw new Error(`the debug adapter rejected ${this.startup.kind}: ${startupResult.error}`)
    }
    this.ready = true
    this.log?.('dap backend ready')
  }

  private waitForInitialized(): Promise<void> {
    if (this.initializedSeen) return Promise.resolve()
    const timeoutMs =
      this.options.startupTimeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (error?: Error): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.initializedWaiters.delete(settle)
        if (error === undefined) resolve()
        else reject(error)
      }
      const timer = setTimeout(() => {
        settle(
          new Error(
            `the debug adapter did not send the initialized event within ${String(timeoutMs)} ms`,
          ),
        )
      }, timeoutMs)
      this.initializedWaiters.add(settle)
    })
  }

  private resolveInitialized(): void {
    this.initializedSeen = true
    for (const settle of [...this.initializedWaiters]) settle()
  }

  private failInitialized(reason: string): void {
    for (const settle of [...this.initializedWaiters]) settle(new Error(reason))
  }

  private handleEvent(event: DapEvent): void {
    if (this.disposed) return
    if (event.event === 'initialized') {
      this.resolveInitialized()
      return
    }
    if (event.event === 'stopped') {
      const body = asRecord(event.body)
      const raw = typeof body?.reason === 'string' ? body.reason : ''
      // 端口只有三种停止原因；无法归类的停止按「断点」处理，至少不会丢暂停。
      const reason: 'breakpoint' | 'step' | 'pause' = raw === 'step' ? 'step' : raw === 'pause' ? 'pause' : 'breakpoint'
      if (typeof body?.threadId === 'number') this.selectedThreadId = String(body.threadId)
      this.frameIds = []
      this.emit({ kind: 'paused', reason })
      return
    }
    if (event.event === 'continued') {
      this.frameIds = []
      this.emit({ kind: 'resumed' })
      return
    }
    if (event.event === 'output') {
      const body = asRecord(event.body)
      const output = body?.output
      if (typeof output === 'string' && output !== '') {
        this.emit({
          kind: 'output',
          text: output,
          category: body?.category === 'stderr' ? 'error' : 'log',
        })
      }
      return
    }
    if (event.event === 'exited') {
      const body = asRecord(event.body)
      const code = typeof body?.exitCode === 'number' ? body.exitCode : undefined
      this.emitExit(code === undefined ? 'target exited' : `target exited (code ${String(code)})`)
      return
    }
    if (event.event === 'terminated') {
      this.emitExit('target terminated')
    }
  }

  private handleConnectionClosed(reason: string): void {
    if (this.disposed) return
    this.ready = false
    this.failInitialized(`the debug adapter connection closed: ${reason}`)
    this.emitExit(reason)
  }

  private emitExit(reason: string): void {
    if (this.exitEmitted) return
    this.exitEmitted = true
    this.ready = false
    this.frameIds = []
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
        this.log?.(`dap event listener failed: ${messageOf(cause)}`)
      }
    }
  }

  private async runThreadCommand(command: string): Promise<DebugCommandResult> {
    if (!this.usable) return { ok: false, error: this.notReadyError() }
    const threadId = await this.ensureThreadId()
    if (threadId === undefined) return { ok: false, error: 'the debug adapter reported no threads' }
    const outcome = await this.connection.request(command, { threadId: dapThreadId(threadId) })
    return outcome.ok ? { ok: true } : { ok: false, error: outcome.error }
  }

  private async ensureThreadId(): Promise<string | undefined> {
    if (this.selectedThreadId !== undefined) return this.selectedThreadId
    await this.threads()
    return this.selectedThreadId
  }

  /**
   * 把某个文件的期望断点整组发给适配器。
   *
   * DAP 的响应按请求顺序一行一个；用 `line` 兜底匹配（个别适配器会回重算后的
   * 行号）。
   */
  private async sendBreakpoints(file: string): Promise<BreakpointGroupResult> {
    const specs = [...(this.breakpoints.get(file) ?? new Map<number, DapBreakpointSpec>()).entries()].sort(
      ([left], [right]) => left - right,
    )
    const lines = specs.map(([line]) => line)
    const absolute = absolutePathOf(this.root, file)
    const outcome = await this.connection.request('setBreakpoints', {
      source: { path: absolute },
      // DAP 规范：condition / hitCondition / logMessage 与 line 同属一个
      // SourceBreakpoint 项；省略字段表示普通断点（不发 undefined 键）。
      breakpoints: specs.map(([line, spec]) => ({
        line,
        ...(spec.condition === undefined ? {} : { condition: spec.condition }),
        ...(spec.hitCondition === undefined ? {} : { hitCondition: dapHitConditionOf(spec.hitCondition) }),
        ...(spec.logMessage === undefined ? {} : { logMessage: spec.logMessage }),
      })),
      sourceModified: false,
    })
    if (!outcome.ok) {
      this.log?.(`dap setBreakpoints failed for ${file}: ${outcome.error}`)
      return { entries: new Map(), error: outcome.error }
    }
    const body = asRecord(outcome.body)
    const raw = body !== undefined && Array.isArray(body.breakpoints) ? body.breakpoints : []
    const entries = new Map<number, BreakpointEntry>()
    for (const [index, line] of lines.entries()) {
      const record = asRecord(raw[index])
      const source = asRecord(record?.source)
      const sourcePath = typeof source?.path === 'string' && source.path !== '' ? source.path : absolute
      const mapped = relativePathOf(this.realRoot, sourcePath) ?? relativePathOf(this.root, sourcePath) ?? sourcePath
      const message = typeof record?.message === 'string' && record.message !== '' ? record.message : undefined
      entries.set(line, {
        verified: record?.verified === true,
        location: mapped,
        ...(message === undefined ? {} : { message }),
      })
    }
    return { entries }
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const run = this.breakpointQueue.then(action, action)
    this.breakpointQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private get usable(): boolean {
    return this.ready && !this.disposed && !this.connection.isClosed
  }

  private notReadyError(): string {
    if (this.disposed) return 'debug session disposed'
    if (this.connection.isClosed) return 'the debugger connection is closed'
    return 'debugger is not attached'
  }
}

function validatePosition(at: DebugSourcePosition): string | undefined {
  if (typeof at.path !== 'string' || at.path.trim() === '') return 'breakpoint path is empty'
  if (!Number.isInteger(at.line) || at.line < 1) return 'breakpoint line must be a positive integer'
  return undefined
}

/** 断点位置上的可选配置 → DAP 的 SourceBreakpoint 字段（空白视为未设置）。 */
function dapSpecOf(at: DebugSourcePosition): DapBreakpointSpec {
  const condition = typeof at.condition === 'string' ? at.condition.trim() : ''
  const hitCondition = typeof at.hitCondition === 'string' ? at.hitCondition.trim() : ''
  const logMessage = typeof at.logMessage === 'string' && at.logMessage.trim() !== '' ? at.logMessage : undefined
  return {
    ...(condition === '' ? {} : { condition }),
    ...(hitCondition === '' ? {} : { hitCondition }),
    ...(logMessage === undefined ? {} : { logMessage }),
  }
}

/**
 * 把共享契约的 `hitCondition` 写法规范成 DAP 适配器可执行的形式（只在出站
 * `setBreakpoints` 的 wire 上改；会话快照 / 本地断点表保留用户原文）。
 *
 * - 裸整数 `N` → `>= N`：契约 / JDI / CDP 的公开语义是「第 N 次及以后」，而
 *   debugpy 1.8.21 对裸 `N` 按 `== N` 处理；显式写成 `>= N` 同时被 debugpy
 *   与其它按 DAP 基础文档实现的适配器接受。
 * - `= N` → `== N`：JDI 同款别名；DAP 适配器（debugpy）不接受 `= N`。
 * - `!= N` → `@HIT@ != N`：pydevd 的命中计数占位符是 `@HIT@`
 *   （`handle_hit_condition` 把 `@HIT@` 替换成命中次数后 `eval`）；`!=` 不在
 *   debugpy 自动补 `@HIT@` 的前缀列表里，不写占位符会变成 `eval("!= N")`
 *   而永不命中。当前仓库唯一真实 DAP 适配器是 debugpy（ADR-0033），所以
 *   `!=` 按 pydevd 语法发。
 *
 * 其余写法（`>= N` / `> N` / `== N` / `<= N` / `< N` / `% N`）原样送。
 *
 * **已知限制（不在此处修复）**：debugpy 1.8.21 同时收到 `condition` 与
 * `hitCondition` 时，pydevd 先计命中，命中条件成立就直接跳过 `condition`
 * 求值；命中条件不成立才求 `condition` 并以其结果决定暂停（近似 OR，且条件
 * 失败也计数）。这是上游语义，不属于本规范化的覆盖范围；需要可靠的「条件
 * 先通过再计数」组合语义时请只用其一，或等 debugpy 修复。
 */
function dapHitConditionOf(raw: string): string {
  const text = raw.trim()
  if (/^\d+$/u.test(text)) return `>= ${text}`
  if (/^=\s*\d+$/u.test(text)) return `== ${text.slice(1).trim()}`
  if (/^!=\s*\d+$/u.test(text)) return `@HIT@ != ${text.slice(2).trim()}`
  return text
}

/** DAP 的 threadId 是数字；非数字原样送（适配器自会报错）。 */
function dapThreadId(threadId: string): number | string {
  const numeric = Number(threadId)
  return Number.isInteger(numeric) ? numeric : threadId
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function normalizeRelativePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\/+/u, '')
}

/** 工作区相对路径 → 绝对路径（已经是绝对路径时原样返回）。 */
function absolutePathOf(root: string, value: string): string {
  const normalized = normalizeRelativePath(value)
  return path.isAbsolute(normalized) ? normalized : path.resolve(root, normalized)
}

/**
 * 入站路径 → 工作区相对路径；根外返回 undefined。
 *
 * ⚠️ macOS 的 `/tmp` 是 `/private/tmp` 的符号链接，`--listen` 起来的目标会把
 * `source.path` 报成真实路径。所以调用方要先用根的 realpath 试一次、再用原根
 * 试一次 —— 否则栈帧会被当成"工作区外的文件"，永远映射不到、暂停后也打不开源码。
 * 根外返回 undefined 而不是原值：界面拿绝对路径去开工作区文件只会失败，
 * 不如让这一帧只显示方法名与行号。
 */
function relativePathOf(root: string, value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  const normalized = stripFileUri(value).replaceAll('\\', '/')
  const normalizedRoot = root.replaceAll('\\', '/').replace(/\/+$/u, '')
  if (normalized === normalizedRoot) return ''
  if (normalized.startsWith(`${normalizedRoot}/`)) return normalized.slice(normalizedRoot.length + 1)
  return undefined
}

/** 真实路径（解析失败时退回原值）。 */
function realPathOf(value: string): string {
  try {
    return realpathSync.native(value)
  } catch {
    return value
  }
}

function stripFileUri(value: string): string {
  if (!value.startsWith('file://')) return value
  try {
    return fileURLToPath(value)
  } catch {
    return value
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 启动请求的 arguments 兜底：空对象会被某些适配器当成"没有字段"。 */
function nonEmptyArguments(value: Readonly<Record<string, unknown>> | undefined): Readonly<Record<string, unknown>> {
  return value === undefined || Object.keys(value).length === 0 ? { noDebug: false } : value
}
