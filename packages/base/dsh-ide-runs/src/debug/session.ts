/**
 * 一个工作区的调试会话（ADR-0033）。
 *
 * 负责三件事：
 * 1. 维护状态机与快照（断点 / 栈 / 变量 / 线程 / 暂停位置）；
 * 2. 维护**断点注册表**（先记录、attach 后统一装、静音、未生效回报）；
 * 3. 把后端事件翻译成客户端能直接渲染的状态。
 *
 * 它**不认识任何调试器**：JDWP、JDI、类名都在 `jdi-backend.ts` 那一侧，DAP
 * 以后是第二个实现。断点位置是「路径 + 行号」，类名之类只是后端回报的不透明
 * `location`。
 *
 * 和 dev 模式的关系：dev 进程已经带 JDWP（5005），这里只是 attach，不启动应用。
 */
import type {
  DebugBreakpoint,
  DebugBreakpointOptions,
  DebugEvaluation,
  DebugFrame,
  DebugOutput,
  DebugState,
  DebugThread,
  DebugVariable,
} from '../contract.js'
import type {
  DebugBackend,
  DebugBackendEvent,
  DebugClassDefinition,
  DebugCommandResult,
  DebugRedefineResult,
  DebugSourcePosition,
} from '@zhangzhian/dsh-ide-shared/debug'

/** 宿主快照里保留的调试输出条数上限（整帧替换，不能无限长）。 */
const MAX_DEBUG_OUTPUT = 200
/** 单条调试输出的字符上限（过长日志截断并带省略号）。 */
const MAX_DEBUG_OUTPUT_CHARS = 4000

/** 一个工作区的调试会话。 */
export class DebugSession {
  private backend: DebugBackend | undefined
  private readonly breakpoints = new Map<string, DebugBreakpoint>()
  private state: DebugState = {
    phase: 'running',
    breakpoints: [],
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
  }
  private readonly listeners = new Set<(state: DebugState) => void>()
  private readonly log: ((message: string) => void) | undefined
  private disposed = false
  private readonly offBackend: () => void

  /**
   * @param backend - 已连接的后端（JDI / 未来的 DAP）。工作区路径翻译在适配器里。
   * @param log - 宿主日志（暂停 / 继续 / 退出、命令失败）。
   */
  constructor(backend: DebugBackend, log?: ((message: string) => void) | undefined) {
    this.backend = backend
    this.log = log
    this.offBackend = backend.onEvent((event) => {
      void this.handleEvent(event)
    })
  }

  /** 当前快照。 */
  snapshot(): DebugState {
    return this.snapshotOf(this.state)
  }

  /** 订阅变化。 */
  subscribe(listener: (state: DebugState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 等一小段时间，看是不是**已经停在断点上了**。
   *
   * 挂起启动（`suspend=y`）的调试里，"装好断点 → 放行"之间只隔几毫秒；启动类
   * （`main` / 静态初始化）上的断点经常就在这一瞬间命中。此时再发一次
   * `resume` 会把刚停住的断点放跑 —— 用户看到"停了一下又跑了"。
   * 所以放行前先观察一个很短的窗口。
   *
   * @param ms - 最长观察时间。
   * @returns 窗口内进入 `paused` 为 `true`。
   */
  async waitForPause(ms: number): Promise<boolean> {
    if (this.state.phase === 'paused') return true
    if (this.backend === undefined) return false
    return await new Promise<boolean>((resolve) => {
      let done = false
      let off: () => void = () => undefined
      const finish = (value: boolean): void => {
        if (done) return
        done = true
        off()
        clearTimeout(timer)
        resolve(value)
      }
      off = this.subscribe((state) => {
        if (state.phase === 'paused') finish(true)
      })
      const timer = setTimeout(() => finish(false), ms)
    })
  }

  /** 设置 / 取消一个断点（同一路径行号已存在就删除）。 */
  async toggleBreakpoint(relativePath: string, line: number): Promise<DebugState> {
    const normalized = relativePath.replaceAll('\\', '/')
    const existing = [...this.breakpoints.values()].find(
      (entry) => entry.path === normalized && entry.line === line,
    )
    if (existing !== undefined) {
      await this.removeBreakpoint(normalized, line)
      return this.snapshot()
    }
    await this.addBreakpoint(normalized, line)
    return this.snapshot()
  }

  /** 删除一个断点。 */
  async removeBreakpoint(relativePath: string, line: number): Promise<void> {
    const normalized = relativePath.replaceAll('\\', '/')
    const key = `${normalized}:${String(line)}`
    const existing = this.breakpoints.get(key)
    if (existing === undefined) return
    // 连接已经断了（应用退出）时**不要**再往后端发命令：那个目标已经不在了，
    // 发出去只会抛，把"取消断点"整个操作带失败。
    if (this.backend !== undefined) {
      try {
        await this.backend.clearBreakpoint({ path: normalized, line, location: existing.target })
      } catch {
        // 连接已经断了：本地记录照删。
      }
    }
    this.breakpoints.delete(key)
    this.state = { ...this.state, breakpoints: [...this.breakpoints.values()] }
    this.emit()
  }

  /** 清空断点。 */
  async clearAll(): Promise<DebugState> {
    if (this.backend !== undefined) {
      try {
        await this.backend.clearAllBreakpoints()
      } catch {
        // 同上：连接断了，只清本地。
      }
    }
    this.breakpoints.clear()
    this.state = { ...this.state, breakpoints: [] }
    this.emit()
    return this.snapshot()
  }

  /** 继续。 */
  async resume(): Promise<DebugState> {
    const before = this.state.phase
    this.log?.(`debug resume from=${before}`)
    this.reportCommand('resume', await this.backend?.resume())
    /*
     * attach 时目标可能是挂起启动的，`resume()` 之后应用才真正开跑 —— 如果这时
     * 启动代码上的断点命中了（事件比这里先到），**不能**把它盖回 `running`：
     * 用户会看到"启动了调试但没停在断点"（其实停了，只是 UI 状态被冲掉）。
     *
     * `before === 'paused'` 是用户点「继续」：那本来就该变成 running，即使
     * 下一秒又命中另一个断点（那个事件随后会再推一帧 paused）。
     */
    if (before !== 'paused' && this.state.phase === 'paused') return this.snapshot()
    const { pause: _pause, ...rest } = this.state
    this.state = {
      ...rest,
      phase: 'running',
      frames: [],
      variables: [],
    }
    this.emit()
    return this.snapshot()
  }

  /** 暂停。 */
  async pause(): Promise<DebugState> {
    this.log?.(`debug pause from=${this.state.phase}`)
    this.reportCommand('pause', await this.backend?.pause())
    return this.snapshot()
  }

  /** 单步。 */
  async step(mode: 'over' | 'into' | 'out'): Promise<DebugState> {
    this.log?.(`debug step ${mode} from=${this.state.phase} line=${String(this.state.pause?.line ?? '-')}`)
    this.reportCommand(`step ${mode}`, await this.backend?.step(mode))
    return this.snapshot()
  }

  /**
   * 把一条控制命令的失败**说出来**。
   *
   * 命令通道断掉之后（宿主重启 / 管道被关），后端会直接回 `ok:false`：以前这里
   * 把结果丢掉，界面看起来"点了没反应"，日志里一个字都没有。现在至少进宿主
   * 日志 + 调试面板的 message（面板空闲时会显示它）。
   *
   * @param what - 动作名（只用于文案）。
   * @param result - 命令结果；`undefined`（没有连接）不算失败。
   */
  private reportCommand(what: string, result: DebugCommandResult | undefined): void {
    if (result === undefined || result.ok) return
    const message = `${what} failed: ${result.error ?? 'unknown error'}`
    this.log?.(`debug ${message}`)
    this.state = { ...this.state, message }
    this.emit()
  }

  /** 切换栈帧。 */
  async selectFrame(index: number): Promise<DebugState> {
    if (this.backend === undefined || this.state.phase !== 'paused') return this.snapshot()
    const variables = await this.readVariables(index)
    this.state = { ...this.state, frameIndex: index, variables }
    this.emit()
    return this.snapshot()
  }

  /** 选择线程。 */
  async selectThread(threadId: string): Promise<DebugState> {
    await this.backend?.selectThread(threadId)
    if (this.state.phase === 'paused') await this.refreshPaused('pause')
    return this.snapshot()
  }

  /** 表达式求值（变量名 / 字段链 / 数组下标）。 */
  async evaluate(expression: string): Promise<DebugEvaluation> {
    if (this.backend === undefined) throw new Error('debugger is not attached')
    if (this.state.phase !== 'paused') throw new Error('debugger is not paused')
    const result = await this.backend.evaluate(this.state.frameIndex, expression)
    if (!result.ok || result.evaluation === undefined) {
      throw new Error(result.error ?? 'evaluation failed')
    }
    return { type: result.evaluation.type, value: result.evaluation.value }
  }

  /**
   * 共享连接现在可用吗（ADR-0033 第 9 条）。
   *
   * 调试会话存活、后端还在 → `true`。热更新执行端口据此决定「复用调试连接」
   * 还是「spawn 独立工具」。
   * @returns 可用时为 true。
   */
  redefineAvailable(): boolean {
    if (this.backend === undefined || this.disposed) return false
    const hotSwap = this.backend.hotSwap
    if (hotSwap === undefined || !hotSwap.available()) return false
    return !isDeadDebugPhase(this.state)
  }

  /**
   * 复用已持有的调试连接做类热替换（JVM 的 `redefineClasses`）。
   *
   * 方法不抛「连接没了」—— 用 `disconnected: true` 表达，让调用方回落独立
   * 连接；目标拒绝这次重定义则 `ok: false` + error。
   *
   * @param definitions - 类名 + 新字节码。
   * @returns 结果。
   */
  async redefineClasses(definitions: readonly DebugClassDefinition[]): Promise<DebugRedefineResult> {
    const backend = this.backend
    const hotSwap = backend?.hotSwap
    if (backend === undefined || hotSwap === undefined || this.disposed) {
      return lostRedefine('debugger is not attached')
    }
    if (isDeadDebugPhase(this.state)) return lostRedefine('debugger is not attached')
    if (definitions.length === 0) return { ok: true, count: 0, skipped: [] }
    const result = await hotSwap.redefine(definitions)
    if (result.disconnected === true) {
      /*
       * 共享连接已经断了：立刻丢掉后端。
       *
       * `redefineAvailable()` 马上变 false，下一次保存会回落独立工具；同时把
       * 会话标成 exited，UI 不会停在一个假的 running。断连事件稍后可能还会到，
       * handleEvent 看到已 exited 也无副作用。
       */
      this.backend = undefined
      try {
        this.offBackend()
        backend.dispose()
      } catch {
        // 桥已经没了：状态照落定。
      }
      if (!isDeadDebugPhase(this.state)) {
        const { pause: _pause, ...rest } = this.state
        this.state = {
          ...rest,
          phase: 'exited',
          message: result.error ?? 'The debugger connection was lost.',
          frames: [],
          variables: [],
        }
        this.emit()
      }
    }
    return result
  }

  /** 关闭连接。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.log?.(`debug session dispose phase=${this.state.phase}`)
    this.offBackend()
    this.backend?.dispose()
    this.backend = undefined
    /*
     * ★ 必须把 `pause` 一起摘掉：编辑器只看 `api.paused()` 画不画暂停行。
     *   `detached` 如果还带着上一条暂停位置，界面上就是"调试按钮全灰、状态说
     *   未连接，但编辑器里那一行黄色暂停背景一直留着"。
     */
    const { pause: _pause, ...rest } = this.state
    this.state = { ...rest, phase: 'detached', frames: [], variables: [] }
    this.emit()
    this.listeners.clear()
  }

  /** 调试器 attach 后，把面板/编辑器里已记录的断点应用到目标。 */
  async applyBreakpoint(
    relativePath: string,
    line: number,
    options: DebugBreakpointOptions = {},
  ): Promise<void> {
    await this.addBreakpoint(relativePath, line, options)
  }

  /**
   * 修改一条已存在断点的条件 / 日志消息（原地更新，不取消重建）。
   *
   * 省略的字段保留原值；`null` / 空串清空。断点不存在时是 no-op。应用失败时
   * 记录仍保留（`applied:false` + 可读 `error`），与新增断点一致。
   *
   * @param relativePath - 工作区相对路径。
   * @param line - 1-based 行号。
   * @param options - 条件 / 日志消息的补丁。
   * @returns 最新快照。
   */
  async updateBreakpoint(
    relativePath: string,
    line: number,
    options: DebugBreakpointOptions,
  ): Promise<DebugState> {
    const normalized = relativePath.replaceAll('\\', '/')
    const existing = this.breakpoints.get(`${normalized}:${String(line)}`)
    if (existing === undefined) return this.snapshot()
    const condition =
      options.condition === undefined ? existing.condition : normalizedCondition(options.condition)
    const hitCondition =
      options.hitCondition === undefined
        ? existing.hitCondition
        : normalizedHitCondition(options.hitCondition)
    const logMessage =
      options.logMessage === undefined ? existing.logMessage : normalizedLogMessage(options.logMessage)
    await this.addBreakpoint(normalized, line, {
      ...(condition === undefined ? {} : { condition }),
      ...(hitCondition === undefined ? {} : { hitCondition }),
      ...(logMessage === undefined ? {} : { logMessage }),
    })
    return this.snapshot()
  }

  /** 把某个断点在目标里的安装结果回报给宿主（UI 要据此标"未生效"）。 */
  private report(
    location: string | undefined,
    relativePath: string,
    line: number,
    error: string | undefined,
    fields: { readonly condition?: string; readonly hitCondition?: string; readonly logMessage?: string } = {},
  ): void {
    const key = `${relativePath}:${String(line)}`
    const existing = this.breakpoints.get(key)
    /*
     * `target` 是**目标侧**的位置标识（JDI = 类名，DAP = source reference）：
     * 核心只把它当不透明句柄原样交还后端取消断点，不再知道它长什么样。
     */
    const target = location === undefined ? {} : { target: location }
    const next: DebugBreakpoint =
      error === undefined
        ? { path: relativePath, line, ...fields, ...target, applied: true }
        : { path: relativePath, line, ...fields, ...target, applied: false, error }
    if (
      existing === undefined ||
      existing.applied !== next.applied ||
      existing.error !== next.error ||
      existing.condition !== next.condition ||
      existing.hitCondition !== next.hitCondition ||
      existing.logMessage !== next.logMessage
    ) {
      this.breakpoints.set(key, next)
      this.state = { ...this.state, breakpoints: [...this.breakpoints.values()] }
      this.emit()
    }
  }

  private async addBreakpoint(
    relativePath: string,
    line: number,
    options: DebugBreakpointOptions = {},
  ): Promise<void> {
    const backend = this.backend
    if (backend === undefined) throw new Error('debugger is not attached')
    const condition = normalizedCondition(options.condition)
    const hitCondition = normalizedHitCondition(options.hitCondition)
    const logMessage = normalizedLogMessage(options.logMessage)
    const fields = {
      ...(condition === undefined ? {} : { condition }),
      ...(hitCondition === undefined ? {} : { hitCondition }),
      ...(logMessage === undefined ? {} : { logMessage }),
    }
    const at: DebugSourcePosition = { path: relativePath, line, ...fields }
    const result = await backend.setBreakpoint(at)
    this.log?.(
      `debug breakpoint ${result.ok ? 'recorded' : 'rejected'} ${relativePath}:${String(line)}` +
        `${condition === undefined ? '' : ` condition=${JSON.stringify(condition)}`}` +
        `${hitCondition === undefined ? '' : ` hitCondition=${JSON.stringify(hitCondition)}`}` +
        `${logMessage === undefined ? '' : ` logMessage=${JSON.stringify(logMessage)}`}` +
        `${result.error === undefined ? '' : `: ${result.error}`}`,
    )
    if (!result.ok) {
      this.report(result.location, relativePath, line, result.error, fields)
      throw new Error(result.error ?? `could not set breakpoint at ${relativePath}:${String(line)}`)
    }
    const key = `${relativePath}:${String(line)}`
    this.breakpoints.set(key, {
      path: relativePath,
      line,
      ...fields,
      ...(result.location === undefined ? {} : { target: result.location }),
      applied: true,
    })
    this.state = { ...this.state, breakpoints: [...this.breakpoints.values()] }
    this.emit()
  }

  private async handleEvent(event: DebugBackendEvent): Promise<void> {
    if (this.disposed) return
    if (event.kind === 'output') {
      const text =
        event.text.length > MAX_DEBUG_OUTPUT_CHARS
          ? `${event.text.slice(0, MAX_DEBUG_OUTPUT_CHARS)}…`
          : event.text
      const entry: DebugOutput = { text, category: event.category }
      const output = [...(this.state.output ?? []), entry].slice(-MAX_DEBUG_OUTPUT)
      this.log?.(`debug output [${event.category}] ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`)
      this.state = { ...this.state, output }
      this.emit()
      return
    }
    if (event.kind === 'paused') {
      await this.refreshPaused(event.reason)
      this.log?.(`debug event paused reason=${event.reason} line=${String(this.state.pause?.line ?? '-')}`)
      return
    }
    if (event.kind === 'resumed') {
      this.log?.('debug event resumed')
      const { pause: _pause, ...rest } = this.state
      this.state = { ...rest, phase: 'running', frames: [], variables: [] }
      this.emit()
      return
    }
    /*
     * 目标没了（应用退出 / 被 stop）：**立刻丢掉后端**。
     *
     * 再往后端写命令只会得到「连接已关闭」。留着它的话，用户下一次点行号
     * 下断点就会失败 —— 而且 Host 侧以前会把已记录的断点也删掉，表现就是
     * "断点自己消失了"。
     *
     * ★ 还要把适配器进程本身收掉：JDI 桥**不会**随目标 VM 退出（主线程还在
     *   读 stdin）。不收的话，每调试一次就多一个常驻 `JdiDebugTool`（实测一次
     *   真机调试留下三个，每个 ~60MB）。
     */
    const backend = this.backend
    this.backend = undefined
    /*
     * ★ 收尸也要兜住：`dispose()` 是"关适配器进程"的动作，它自己抛一下就会把
     *   下面的状态落定和日志全跳过 —— 会话永远停在 `paused`，界面看起来像
     *   "调试器还在断点上"，而目标其实已经跑完退出了（真机事故）。
     */
    try {
      this.offBackend()
      backend?.dispose()
    } catch {
      // 后端已经没了：继续落定状态。
    }
    this.log?.(`debug event exit: ${event.reason}`)
    const { pause: _pause, ...rest } = this.state
    this.state = {
      ...rest,
      phase: 'exited',
      message: event.reason,
      frames: [],
      variables: [],
    }
    this.emit()
  }

  private async refreshPaused(reason: 'breakpoint' | 'step' | 'pause'): Promise<void> {
    const backend = this.backend
    if (backend === undefined) return
    /*
     * ★ 这里每一步都可能因为"目标刚好又被 resume 了"而抛（框架里很常见：
     *   断点命中 → 用户立刻点「继续」）。**绝不能**让异常冒出去：那样
     *   `handleEvent` 的 promise 会 reject，而它是 `void session.handleEvent(...)`
     *   调用的 —— 异常被吞掉，状态永远停在 `running`，用户看到的就是
     *   "调试器明明停了，面板却说 running、也不会打开源码"。
     *
     *   所以每一步各自兜底，最后无论如何都发一帧 `paused`。
     */
    const framesError: string[] = []
    const startedAt = Date.now()
    const frames = await backend
      .frames()
      .then((result) => {
        /*
         * 命令通道断掉时后端回的是 `ok:false`（不是抛）：这里也要说，
         * 否则界面是"paused 但没有调用栈"——和"没停住"分不出来。
         */
        if (!result.ok) framesError.push(result.error ?? 'debug bridge returned no frames')
        return result.frames
      })
      .catch((cause: unknown) => {
        framesError.push(cause instanceof Error ? cause.message : String(cause))
        return [] as readonly DebugFrame[]
      })
    const afterFrames = Date.now()
    const variables = await this.readVariables(0).catch(() => [] as readonly DebugVariable[])
    const afterVariables = Date.now()
    const threads = await backend
      .threads()
      .then((result) => result.threads)
      .catch(() => [] as readonly DebugThread[])
    /*
     * 一行时间账：`单步感觉卡` 要么是目标程序自己在跑（宿主日志里 step 与 paused
     * 的时间差），要么是这里读取调用栈 / 变量 / 线程慢。没有这行就分不清是哪一种。
     */
    this.log?.(
      `debug pause refresh reason=${reason} frames=${String(afterFrames - startedAt)}ms ` +
        `variables=${String(afterVariables - afterFrames)}ms threads=${String(Date.now() - afterVariables)}ms ` +
        `frameCount=${String(frames.length)} variableCount=${String(variables.length)}`,
    )
    const top = frames[0]
    this.state = {
      ...this.state,
      phase: 'paused',
      frames,
      variables,
      frameIndex: 0,
      threads,
      // 停了但读不到调用栈：必须说出来，否则界面只有一句 "paused"，
      // 既不高亮行、也不打开源码，看起来就像"没停住"。
      ...(framesError.length === 0 ? {} : { message: `调试器已暂停，但读取调用栈失败：${framesError.join('; ')}` }),
      ...(top?.path === undefined
        ? {}
        : { pause: { reason, path: top.path, ...(top.line > 0 ? { line: top.line } : {}) } }),
      ...(top?.path === undefined && top !== undefined
        ? { pause: { reason, ...(top.line > 0 ? { line: top.line } : {}) } }
        : {}),
    }
    this.emit()
  }

  private async readVariables(frameIndex: number): Promise<readonly DebugVariable[]> {
    const backend = this.backend
    if (backend === undefined) return []
    const result = await backend.variables(frameIndex)
    return result.variables
  }

  private emit(): void {
    const snapshot = this.snapshot()
    for (const listener of [...this.listeners]) listener(snapshot)
  }

  private snapshotOf(state: DebugState): DebugState {
    return {
      ...state,
      breakpoints: [...state.breakpoints],
      frames: [...state.frames],
      variables: [...state.variables],
      threads: [...state.threads],
      ...(state.output === undefined ? {} : { output: [...state.output] }),
    }
  }
}

/** 条件：去首尾空白；空 / null 视为未设置。 */
function normalizedCondition(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 命中次数条件：去首尾空白；空 / null 视为未设置。 */
function normalizedHitCondition(value: string | null | undefined): string | undefined {
  return normalizedCondition(value)
}

/** 日志消息：仅空白视为未设置；有效消息保留原样（缩进 / 空格有意义）。 */
function normalizedLogMessage(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value
}

/** 共享连接不可用时的统一结果。 */
function lostRedefine(error: string): DebugRedefineResult {
  return { ok: false, count: 0, skipped: [], disconnected: true, error }
}

/** 会话已经不在「活」的阶段（共享通道失效的判断依据之一）。 */
function isDeadDebugPhase(state: DebugState): boolean {
  return state.phase === 'exited' || state.phase === 'detached'
}
