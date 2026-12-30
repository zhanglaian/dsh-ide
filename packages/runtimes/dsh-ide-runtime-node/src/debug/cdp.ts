/**
 * Node / JavaScript 调试后端：CDP（Chrome DevTools Protocol）客户端，零依赖。
 *
 * ## 为什么自己实现
 *
 * Node 自带 inspector 说的就是 CDP：`GET /json/list` 拿 target 的
 * `webSocketDebuggerUrl`，再用 Node 24 的全局 `WebSocket` 连上去。微软的 js-debug
 * 没有独立发布（npm 上 404），只能 vendor 几十 MB 的 VS Code 扩展产物；而
 * inspector 的协议面很小，与 Java 的 JDI 同一思路 —— 端口是我们的，后端自己实现
 * （ADR-0033 第 2 条）。
 *
 * ## 路径与行号
 *
 * CDP 的断点按 **script URL** 匹配：Node 的 `scriptParsed.url` 是 `file://`
 * 绝对 URL。所以工作区相对路径先拼绝对路径、再 `realpath`（macOS 的 `/tmp`
 * 是符号链接，不归一会拼出与 V8 不同的字符串）、再转 `file://`。行号在 CDP 里
 * 是 0-based，端口契约是 1-based —— 只在边界转换。
 *
 * ## 协议面在 cdp-session.ts
 *
 * 票 14 把 WebSocket 命令/超时、事件翻译、栈帧/变量/求值抽到 `CdpSession`，
 * 浏览器页面后端（`browser.ts`）共用同一份。本模块只剩 Node 专属的三件事：
 * `file://` ↔ 工作区路径、入口门闩（`--inspect-brk`）、断点追踪。
 *
 * ## 启动门闩（`--inspect-brk`）
 *
 * `--inspect-brk` 会让目标停在入口。入口暂停**不是**断点命中：如果原样推给
 * 会话，每次调试都会停在第一行。所以连接后先**不**发
 * `Runtime.runIfWaitingForDebugger`；等第一次 `setBreakpoint`（那时断点已经装好）
 * 或 `entryReleaseDelayMs`（默认 500ms）超时再放行。放行前到达的 `Debugger.paused`
 * 整帧吞掉（连它对应的 `Debugger.resumed` 也不往上推），放行后才开始翻译事件。
 *
 * ★ **真机事实**（Node 24）：`Break on start` 的暂停不是「放行前已经在等」，
 *   而是 `runIfWaitingForDebugger` 之后才到。所以放行后第一次看到
 *   `reason === 'Break on start'` 也要吞掉，并**主动 `Debugger.resume`** ——
 *   只吞不放，目标会永远停在入口。吞掉与对应 resumed 的抑制由 `CdpSession`
 *   统一记账。
 *
 * 断点命中在 CDP 里不走 `reason === 'breakpoint'`：Node 24 用
 * `reason: 'other'` + 非空 `hitBreakpoints` 表示，所以原因由两者一起判断。
 *
 * ## 栈帧
 *
 * `Debugger.paused` 的 `callFrames[].url` 在真机上恒为空串；源码位置在
 * `location.scriptId`，URL 要自己从 `Debugger.scriptParsed` 建索引。行号在
 * `location.lineNumber`（0-based），不在帧顶层。
 *
 * ## 失败
 *
 * 连接失败（`/json/list` 拉不到 / WebSocket 连不上）抛带原因的 `Error`，由
 * 「打开会话」那一层显示；连上之后的每条命令都带超时，失败以
 * `{ ok: false, error }` 返回，不抛到会话外。
 */
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  DebugBackend,
  DebugBackendEvent,
  DebugBreakpointResult,
  DebugFramesResult,
  DebugSourcePosition,
  DebugThreadsResult,
  DebugVariablesResult,
  DebugEvaluationResult,
  DebugCommandResult,
} from '@zhangzhian/dsh-ide-shared/debug'
import {
  CdpSession,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RETRY_DELAY_MS,
  defaultCreateWebSocket,
  defaultFetch,
  discoverCdpTarget,
  loopbackWebSocketUrl,
  normalizeRelativePath,
  openCdpWebSocket,
  validatePosition,
  type CdpFetch,
  type CdpSessionOptions,
  type CdpWebSocket,
  type CdpWebSocketFactory,
} from './cdp-session.js'
import {
  compileBreakpointCondition,
  createDebugBindingName,
  normalizeBreakpointSpec,
} from './cdp-breakpoints.js'

const DEFAULT_ENTRY_RELEASE_DELAY_MS = 500

/** 打开一个 Node CDP 后端所需的参数。 */
export interface CdpBackendOptions {
  /** 工作区根（绝对路径）；断点与栈帧路径都相对它翻译。 */
  readonly root: string
  /** inspector 端口（`--inspect-brk=127.0.0.1:<port>`）。 */
  readonly port: number
  /** inspector 主机；只接受回环地址（默认 `127.0.0.1`）。 */
  readonly host?: string | undefined
  /** 等 inspector 起来的总超时（默认 5s）。 */
  readonly connectTimeoutMs?: number | undefined
  /** 每条 CDP 命令的超时（默认 10s；0 = 不超时）。 */
  readonly requestTimeoutMs?: number | undefined
  /** `/json/list` 失败后的重试间隔（默认 250ms）。 */
  readonly retryDelayMs?: number | undefined
  /** 入口暂停最长挂多久（默认 500ms；第一次 `setBreakpoint` 会提前放行）。 */
  readonly entryReleaseDelayMs?: number | undefined
  /** `/json/list` 取数（测试注入；默认全局 `fetch`）。 */
  readonly fetch?: CdpFetch | undefined
  /** WebSocket 工厂（测试注入；默认全局 `WebSocket`）。 */
  readonly createWebSocket?: CdpWebSocketFactory | undefined
  /** 宿主日志（连接重试 / 入口暂停 / 命令失败）。 */
  readonly log?: ((message: string) => void) | undefined
}

/** 已装到目标里的断点。 */
interface TrackedBreakpoint {
  /** 位置身份：`<工作区相对路径>:<1-based 行号>`（原地替换用）。 */
  readonly locationKey: string
  readonly breakpointId: string
  readonly path: string
  readonly line: number
  /** 命中次数计数器键（无 hitCondition 时为 undefined）；清除 / 替换时删掉目标上的全局键。 */
  readonly counterKey: string | undefined
  /** 收到 `Debugger.breakpointResolved` 之后才算解析到具体脚本位置。 */
  verified: boolean
}

/** 一个工作区的 Node CDP 调试后端。 */
export class CdpBackend implements DebugBackend {
  private readonly root: string
  private readonly realRoot: string
  private readonly session: CdpSession
  private readonly log: ((message: string) => void) | undefined
  private readonly entryReleaseDelayMs: number
  /** 日志点回传输出的 `Runtime.addBinding` 回调名（每个后端实例唯一）。 */
  private readonly bindingName: string
  /** 每个位置最多一条活动断点（位置键 → 断点）；替换会先撤掉旧 CDP 断点。 */
  private readonly breakpoints = new Map<string, TrackedBreakpoint>()
  /** CDP breakpointId → 位置键（`breakpointResolved` / `clearBreakpoint` 反查）。 */
  private readonly breakpointIds = new Map<string, string>()
  private bindingAttempt: Promise<boolean> | undefined
  private bindingAvailable = false
  private bindingError: string | undefined
  private counterSeq = 0
  private entryReleased = false
  private releaseTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  private constructor(socket: CdpWebSocket, options: CdpBackendOptions) {
    this.root = path.resolve(options.root)
    this.realRoot = realPathOf(this.root)
    this.log = options.log
    this.entryReleaseDelayMs = options.entryReleaseDelayMs ?? DEFAULT_ENTRY_RELEASE_DELAY_MS
    this.bindingName = createDebugBindingName()
    const sessionOptions: CdpSessionOptions = {
      ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
      ...(options.log === undefined ? {} : { log: options.log }),
      outputBinding: this.bindingName,
      onPause: (info) => this.pauseDecision(info.reason, info.hitBreakpoints),
      onBreakpointResolved: (breakpointId) => {
        const key = this.breakpointIds.get(breakpointId)
        const tracked = key === undefined ? undefined : this.breakpoints.get(key)
        if (tracked !== undefined) tracked.verified = true
      },
      onEvent: (method) => {
        if (method === 'Runtime.executionContextDestroyed') {
          this.session.emitExit('target exited (the inspector execution context was destroyed)')
        }
      },
    }
    this.session = new CdpSession(socket, sessionOptions)
  }

  /**
   * 连接一个 Node inspector。
   *
   * @param options - 端口 / 工作区根 / 超时 / 注入点。
   * @returns 已完成 `Runtime.enable` + `Debugger.enable`、但还挂着入口门闩的后端。
   */
  static async connect(options: CdpBackendOptions): Promise<CdpBackend> {
    const host = options.host ?? '127.0.0.1'
    if (!isLoopbackHost(host)) {
      throw new Error(`the Node inspector endpoint must be a loopback address (got "${host}")`)
    }
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
      throw new Error(`the Node inspector port is invalid: ${String(options.port)}`)
    }
    const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    const target = await discoverCdpTarget({
      url: `http://${hostForUrl(host)}:${String(options.port)}/json/list`,
      connectTimeoutMs,
      retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      fetch: options.fetch ?? defaultFetch,
      description: 'the Node inspector',
      select: (targets) => targets[0],
      ...(options.log === undefined ? {} : { log: options.log }),
    })
    const socketUrl = loopbackWebSocketUrl(target.webSocketDebuggerUrl)
    if (socketUrl === undefined) {
      throw new Error(
        `the Node inspector reported a non-loopback WebSocket URL: ${target.webSocketDebuggerUrl}`,
      )
    }
    const socket = await openCdpWebSocket(
      options.createWebSocket ?? defaultCreateWebSocket,
      socketUrl,
      connectTimeoutMs,
      'Node inspector',
    )
    const backend = new CdpBackend(socket, options)
    try {
      await backend.start()
    } catch (cause) {
      backend.dispose()
      throw cause
    }
    return backend
  }

  onEvent(listener: (event: DebugBackendEvent) => void): () => void {
    return this.session.onEvent(listener)
  }

  async setBreakpoint(at: DebugSourcePosition): Promise<DebugBreakpointResult> {
    const invalid = validatePosition(at)
    if (invalid !== undefined) return { ok: false, error: invalid }
    if (!this.session.isUsable) return { ok: false, error: this.session.notReadyError() }
    const absolute = this.absolutePathOf(at.path)
    if (absolute === undefined) return { ok: false, error: 'breakpoint path is outside the workspace' }
    const normalized = normalizeBreakpointSpec(at)
    if (!normalized.ok) return { ok: false, error: normalized.error }
    const spec = normalized.spec
    const enhanced =
      spec.condition !== undefined || spec.hitCondition !== undefined || spec.logMessage !== undefined
    if (enhanced) {
      await this.ensureOutputBinding()
      if (!this.session.isUsable) return { ok: false, error: this.session.notReadyError() }
      if (spec.logMessage !== undefined && !this.bindingAvailable) {
        return {
          ok: false,
          error: `logpoints need Runtime.addBinding, but the debug target rejected it: ${
            this.bindingError ?? 'unknown error'
          }`,
        }
      }
    }
    const relativePath = normalizeRelativePath(at.path)
    const locationKey = `${relativePath}:${String(at.line)}`
    /*
     * 同一位置再次调用 = 原地替换：先撤掉旧 CDP 断点，避免旧条件 / 日志 / 计数
     * 与新的并存重复触发；命中计数器用新的键，计数从 1 重来。
     */
    const previous = this.breakpoints.get(locationKey)
    if (previous !== undefined) {
      const removed = await this.session.send('Debugger.removeBreakpoint', {
        breakpointId: previous.breakpointId,
      })
      if (!removed.ok) this.log?.(`cdp removeBreakpoint (replace) failed: ${removed.error}`)
      this.forgetBreakpoint(previous)
    }
    /*
     * `setBreakpointByUrl` 的 `url` 必须与 V8 的 `scriptParsed.url` 逐字一致：
     * 同一个文件经符号链接 / `/tmp` 进来时，`path.resolve` 拼出的字符串可能不是
     * V8 看到的那个，所以先 `realpath`。
     */
    const counterKey =
      spec.hitCondition === undefined ? undefined : `${this.bindingName}_c${String(++this.counterSeq)}`
    const condition = compileBreakpointCondition(spec, {
      bindingName: this.bindingName,
      ...(counterKey === undefined ? {} : { counterKey }),
      location: locationKey,
    })
    const params: Record<string, unknown> = {
      url: pathToFileURL(absolute).href,
      lineNumber: at.line - 1,
      columnNumber: 0,
    }
    if (condition !== undefined) params.condition = condition
    const outcome = await this.session.send('Debugger.setBreakpointByUrl', params)
    // 第一次 setBreakpoint 之后放行入口：断点已经装好，目标可以开跑了。
    this.releaseEntry()
    if (!outcome.ok) return { ok: false, error: outcome.error }
    const breakpointId = stringOf(outcome.result.breakpointId)
    if (breakpointId === undefined) {
      return { ok: false, error: 'the Node inspector did not return a breakpointId' }
    }
    /*
     * ★ CDP 对「脚本还没解析」的断点也会回一个 breakpointId：这只是被接受了，
     *   位置要等 `Debugger.breakpointResolved` 才解析出来。端口只有一次回报
     *   机会，所以 `ok` 表示「目标接受了这条断点」（否则用户给还没加载的模块
     *   下断点会直接报错）；解析状态留在本地 `verified` 里，事件到达时更新。
     */
    const locations = Array.isArray(outcome.result.locations) ? outcome.result.locations : []
    const tracked: TrackedBreakpoint = {
      locationKey,
      breakpointId,
      path: relativePath,
      line: at.line,
      counterKey,
      verified: locations.length > 0,
    }
    this.breakpoints.set(locationKey, tracked)
    this.breakpointIds.set(breakpointId, locationKey)
    return { ok: true, location: breakpointId }
  }

  async clearBreakpoint(
    at: DebugSourcePosition & { readonly location?: string | undefined },
  ): Promise<void> {
    if (!this.session.isUsable) return
    let tracked: TrackedBreakpoint | undefined
    if (at.location !== undefined) {
      const key = this.breakpointIds.get(at.location)
      tracked = key === undefined ? undefined : this.breakpoints.get(key)
      // 显式 location 已过期（旧断点早被替换 / 清除）：幂等空操作，不能误删同位置的新断点。
      if (tracked === undefined) return
    } else {
      tracked = this.breakpoints.get(`${normalizeRelativePath(at.path)}:${String(at.line)}`)
    }
    if (tracked === undefined) return
    const outcome = await this.session.send('Debugger.removeBreakpoint', {
      breakpointId: tracked.breakpointId,
    })
    if (!outcome.ok) this.log?.(`cdp removeBreakpoint failed: ${outcome.error}`)
    this.forgetBreakpoint(tracked)
  }

  async clearAllBreakpoints(): Promise<void> {
    if (!this.session.isUsable) return
    const tracked = [...this.breakpoints.values()]
    this.breakpoints.clear()
    this.breakpointIds.clear()
    for (const breakpoint of tracked) {
      const outcome = await this.session.send('Debugger.removeBreakpoint', {
        breakpointId: breakpoint.breakpointId,
      })
      if (!outcome.ok) this.log?.(`cdp removeBreakpoint failed: ${outcome.error}`)
      this.releaseCounter(breakpoint.counterKey)
    }
  }

  async resume(): Promise<DebugCommandResult> {
    return this.session.resume()
  }

  async pause(): Promise<DebugCommandResult> {
    return this.session.pause()
  }

  async step(mode: 'over' | 'into' | 'out'): Promise<DebugCommandResult> {
    return this.session.step(mode)
  }

  async threads(): Promise<DebugThreadsResult> {
    return this.session.threads()
  }

  async frames(): Promise<DebugFramesResult> {
    return this.session.frames((frame) => {
      const mapped = this.relativePathOfUrl(frame.url)
      return {
        ...(mapped === undefined ? {} : { path: mapped }),
        line: (frame.lineNumber ?? 0) + 1,
      }
    })
  }

  async variables(frameIndex: number): Promise<DebugVariablesResult> {
    return this.session.variables(frameIndex)
  }

  async evaluate(frameIndex: number, expression: string): Promise<DebugEvaluationResult> {
    return this.session.evaluate(frameIndex, expression)
  }

  async selectThread(_threadId: string): Promise<void> {
    return this.session.selectThread(_threadId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.releaseTimer !== undefined) {
      clearTimeout(this.releaseTimer)
      this.releaseTimer = undefined
    }
    this.session.dispose()
    this.breakpoints.clear()
    this.breakpointIds.clear()
  }

  /** 订阅后立刻生效的握手（`connect()` 里调用；失败抛给打开会话的人）。 */
  private async start(): Promise<void> {
    await this.session.start(['Runtime.enable', 'Debugger.enable'])
    this.scheduleEntryRelease()
  }

  /**
   * 入口门闩的裁决（`CdpSession` 负责吞事件与 resumed 配对）。
   *
   * 两种入口暂停都要吞：放行前到达的；放行后、没有命中用户断点的
   * `Break on start`（Node 24 的真机顺序，还要主动 resume）。
   */
  private pauseDecision(
    reason: string,
    hitBreakpoints: readonly string[],
  ): { readonly accept: true } | { readonly accept: false; readonly resume?: boolean } {
    if (!this.entryReleased || (reason === 'Break on start' && hitBreakpoints.length === 0)) {
      const afterRelease = this.entryReleased
      this.log?.(
        `cdp swallowed the entry pause (${afterRelease ? 'Break on start after release' : 'before release'})`,
      )
      return afterRelease ? { accept: false, resume: true } : { accept: false }
    }
    return { accept: true }
  }

  /** 启动门闩：连接后先挂着，等第一次 setBreakpoint 或超时再放行。 */
  private scheduleEntryRelease(): void {
    if (this.entryReleaseDelayMs <= 0) {
      this.releaseEntry()
      return
    }
    this.releaseTimer = setTimeout(() => this.releaseEntry(), this.entryReleaseDelayMs)
    this.releaseTimer.unref?.()
  }

  private releaseEntry(): void {
    if (this.entryReleased || this.disposed) return
    this.entryReleased = true
    if (this.releaseTimer !== undefined) {
      clearTimeout(this.releaseTimer)
      this.releaseTimer = undefined
    }
    void this.session.send('Runtime.runIfWaitingForDebugger', {}).then((outcome) => {
      if (!outcome.ok) this.log?.(`cdp runIfWaitingForDebugger failed: ${outcome.error}`)
    })
  }

  /** 工作区相对路径 → 真实绝对路径（`realpath`；逃出工作区返回 undefined）。 */
  private absolutePathOf(relativePath: string): string | undefined {
    const resolved = path.resolve(this.root, normalizeRelativePath(relativePath))
    if (!insideWorkspace(this.root, resolved)) return undefined
    return realPathOf(resolved)
  }

  /** `file://` URL → 工作区相对路径（根外 / 非 file 协议返回 undefined）。 */
  private relativePathOfUrl(urlText: string | undefined): string | undefined {
    if (urlText === undefined) return undefined
    let filePath: string
    try {
      if (!urlText.startsWith('file:')) return undefined
      filePath = fileURLToPath(urlText)
    } catch {
      return undefined
    }
    const relative = relativeWithin(this.realRoot, realPathOf(filePath))
    if (relative !== undefined) return relative
    return relativeWithin(this.root, filePath)
  }

  /** 从活动表里摘掉一条断点（CDP 侧由调用方发 removeBreakpoint）。 */
  private forgetBreakpoint(tracked: TrackedBreakpoint): void {
    if (this.breakpoints.get(tracked.locationKey) === tracked) {
      this.breakpoints.delete(tracked.locationKey)
    }
    if (this.breakpointIds.get(tracked.breakpointId) === tracked.locationKey) {
      this.breakpointIds.delete(tracked.breakpointId)
    }
    this.releaseCounter(tracked.counterKey)
  }

  /** 尽力删掉目标 `globalThis` 上的命中计数器键（清除 / 替换断点后不再残留状态）。 */
  private releaseCounter(counterKey: string | undefined): void {
    if (counterKey === undefined || !this.session.isUsable) return
    const expression = `try{delete globalThis[${JSON.stringify(counterKey)}];}catch(_){}`
    void this.session.send('Runtime.evaluate', { expression, silent: true }).then((outcome) => {
      if (!outcome.ok) this.log?.(`cdp hit counter cleanup failed: ${outcome.error}`)
    })
  }

  /**
   * 懒注册 `Runtime.addBinding`（只在第一次安装带 condition / hitCondition /
   * logMessage 的断点时发；普通断点不增加握手命令）。
   *
   * 失败只记日志 / 缓存原因：纯条件与命中次数不需要回传通道，仍可工作；
   * 日志点会在 `setBreakpoint` 里给可读失败。
   */
  private ensureOutputBinding(): Promise<boolean> {
    if (this.bindingAttempt === undefined) {
      this.bindingAttempt = this.session
        .send('Runtime.addBinding', { name: this.bindingName })
        .then((outcome) => {
          if (outcome.ok) {
            this.bindingAvailable = true
            return true
          }
          this.bindingError = outcome.error
          this.log?.(`cdp Runtime.addBinding failed: ${outcome.error}`)
          return false
        })
    }
    return this.bindingAttempt
  }
}

// ─────────────────────────── 小工具 ───────────────────────────

/** 绝对路径的真实路径（不存在时原样返回；只用于路径比对）。 */
function realPathOf(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return target
  }
}

/** 相对工作区根的路径；根外 / 自身返回 undefined。 */
function relativeWithin(root: string, candidate: string): string | undefined {
  const relative = path.relative(root, candidate)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return undefined
  return normalizeRelativePath(relative)
}

/** 路径是否在工作区内（防 `../` 逃逸）。 */
function insideWorkspace(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** 回环地址判定（IPv4 127/8、IPv6 ::1、localhost）。 */
function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '')
  if (normalized === 'localhost' || normalized === '::1') return true
  return /^127(?:\.\d{1,3}){3}$/u.test(normalized)
}

/** URL 里的主机（IPv6 要加方括号）。 */
function hostForUrl(host: string): string {
  const normalized = host.trim().replace(/^\[/u, '').replace(/\]$/u, '')
  return normalized.includes(':') ? `[${normalized}]` : normalized
}

/** 未知值 → 非空字符串（否则 undefined）。 */
function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}
