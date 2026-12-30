/**
 * 浏览器页面调试后端（票 14 / ADR-0033）：托管 Chrome + 页面 CDP 会话。
 *
 * ## 这个模块解决什么
 *
 * Node 调试的目标是「我们自己起的进程」；浏览器调试的目标是**已经在跑的
 * dev server 打开的页面**。所以这里不做运行编排（那是票 15 的 `browser`
 * 调试目标），只提供一条通用能力：启动一个隔离 profile 的 Chrome、发现页面
 * target、attach、按「origin + 工作区根」映射 URL、把 `.vue` / `.ts` 的断点
 * 经 sourcemap 落到 Vite 编译后的脚本上。
 *
 * ## 为什么不碰用户浏览器
 *
 * Chrome 136+ 拒绝在默认 user-data-dir 上开远程调试。这里永远使用
 * `~/.dsh/dshIDE/chrome-profile`（DSH 托管），既避开用户配置，也避开
 * 「连到用户已开的 Chrome」这种不可控状态。进程是后端收养的：`dispose` 只杀
 * 我们 spawn 出来的那个（记了 pid），幂等。
 *
 * ## sourcemap（spike 结论）
 *
 * 票 14 先用真 Chrome（headless）验证：对 sourcemap 的**原始源码 URL** 调
 * `Debugger.setBreakpointByUrl`，Chrome 会回 breakpointId 但**永远不解析、
 * 不命中**；对生成脚本的 `scriptId` 调 `Debugger.setBreakpoint` 会命中。
 * 因此这里自己解 map：`Debugger.scriptParsed` 按 `sourceMapURL`（data: URI 或
 * 同源 http URL）取 map，把工作区文件的行列映射成生成位置，再按脚本 id 下
 * 断点；导航 / HMR 产生新 `scriptId` 时重放（重放幂等）。
 *
 * ## URL 映射
 *
 * `origin`（如 `http://localhost:5173`）+ `root`：`url.pathname` 去掉
 * `?t=` / `?vue&type=` 等查询后映射到 `root` 下；根外忽略。页面选择也按
 * origin 过滤，多页面时路径精确匹配优先。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { ideHomeDirOf } from '@zhangzhian/dsh-ide-shared/ide-home'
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
import {
  CdpSession,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RETRY_DELAY_MS,
  asRecord,
  defaultCreateWebSocket,
  defaultFetch,
  discoverCdpTarget,
  loopbackWebSocketUrl,
  messageOf,
  normalizeRelativePath,
  openCdpWebSocket,
  stringOf,
  validatePosition,
  type CdpFetch,
  type CdpTarget,
  type CdpWebSocket,
  type CdpWebSocketFactory,
  type CdpCallFrame,
} from './cdp-session.js'
import {
  generatedPositionFor,
  originalPositionFor,
  parseSourceMap,
  type SourceMap,
  type SourceMapPosition,
} from './sourcemap.js'
import {
  compileBreakpointCondition,
  createDebugBindingName,
  normalizeBreakpointSpec,
} from './cdp-breakpoints.js'

/** 托管 profile 目录名（相对 home；实际落盘经 `ideHomeDirOf`，支持 `DSH_IDE_HOME`）。 */
export const CHROME_PROFILE_DIR = '.dsh/dshIDE/chrome-profile'

/** 连浏览器执行文件查找 / 启动所需的参数。 */
export interface BrowserExecutableOptions {
  /** 显式浏览器路径（优先于 `VUE_BROWSER_PATH`）。 */
  readonly browserPath?: string | undefined
  /** 环境变量（测试注入；默认 `process.env`）。 */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** 平台（默认 `process.platform`）。 */
  readonly platform?: NodeJS.Platform | undefined
  /** 可执行文件存在性（测试注入；默认 `node:fs` 的 `existsSync`）。 */
  readonly exists?: ((target: string) => boolean) | undefined
}

/** 我们收养的浏览器进程（测试注入一个只记 kill 的假实现）。 */
export interface BrowserProcess {
  readonly pid?: number | undefined
  kill(signal?: NodeJS.Signals | number): boolean
  once?(event: string, listener: (...args: unknown[]) => void): unknown
}

/** 启动 Chrome 的参数。 */
export interface BrowserLaunchArgsOptions {
  readonly port: number
  readonly userDataDir: string
  readonly url: string
  readonly headless?: boolean | undefined
}

/** 打开一个浏览器调试后端的参数。 */
export interface ConnectBrowserOptions {
  /** 工作区根（绝对路径）；断点与栈帧路径都相对它翻译。 */
  readonly root: string
  /** dev server 的 origin（`http://localhost:5173`，不带路径）。 */
  readonly origin: string
  /** 要打开的页面 URL（缺省 = origin 根）；必须与 origin 同源。 */
  readonly url?: string | undefined
  /**
   * dev server 的项目根（工作区相对；'' = 工作区根）。
   *
   * Vite 的 URL 路径是相对项目根的：项目在 `<工作区>/vue/` 时，页面里的
   * `/src/App.vue` 对应工作区文件 `vue/src/App.vue`。缺省 '' 只适用于项目就在
   * 工作区根的情况。
   */
  readonly basePath?: string | undefined
  /** Chrome 的远程调试端口（由宿主用 `findFreePort` 选）。 */
  readonly port: number
  /** 无头模式（默认有头；自动化验证可用）。 */
  readonly headless?: boolean | undefined
  /** 浏览器可执行文件（缺省按 `VUE_BROWSER_PATH` / macOS / PATH 查找）。 */
  readonly browserPath?: string | undefined
  /** 等页面出现 + WebSocket 打开的总超时（默认 5s）。 */
  readonly timeoutMs?: number | undefined
  /** 每条 CDP 命令的超时（默认 10s；0 = 不超时）。 */
  readonly requestTimeoutMs?: number | undefined
  /** `/json/list` 失败后的重试间隔（默认 250ms）。 */
  readonly retryDelayMs?: number | undefined
  /** 托管 profile 所在的 home（默认 `os.homedir()`；测试注入）。 */
  readonly homeDir?: string | undefined
  /** 环境变量（测试注入；默认 `process.env`）。 */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** 平台（默认 `process.platform`）。 */
  readonly platform?: NodeJS.Platform | undefined
  /** 可执行文件存在性（测试注入）。 */
  readonly exists?: ((target: string) => boolean) | undefined
  /** spawn（测试注入；默认 `node:child_process`）。 */
  readonly spawn?: ((command: string, args: readonly string[]) => BrowserProcess) | undefined
  /** `/json/list` 与 sourcemap 的取数（测试注入；默认全局 `fetch`）。 */
  readonly fetch?: CdpFetch | undefined
  /** WebSocket 工厂（测试注入；默认全局 `WebSocket`）。 */
  readonly createWebSocket?: CdpWebSocketFactory | undefined
  /** 宿主日志（Chrome stderr / 页面选择 / sourcemap 失败）。 */
  readonly log?: ((message: string) => void) | undefined
}

/** 已跟踪的一条工作区断点。 */
interface TrackedBrowserBreakpoint {
  readonly key: string
  readonly path: string
  readonly line: number
  /** 命中次数计数器键（无 hitCondition 时为 undefined）；清除 / 替换时删掉目标上的全局键。 */
  readonly counterKey: string | undefined
  /** 编译好的 CDP condition（普通断点为 undefined）；同一版本在所有脚本上共用。 */
  readonly condition: string | undefined
  /** 已经在这几个 `scriptId` 上装过（防重放重复下发）。 */
  readonly installedScripts: Set<string>
  /** 目标返回的 CDP breakpointId（clear 时用）。 */
  readonly cdpIds: Set<string>
}

/** 一个已解析的脚本（sourcemap 可能还在加载）。 */
interface BrowserScript {
  readonly scriptId: string
  readonly url: string
  readonly sourceMapUrl?: string | undefined
  map?: SourceMap | undefined
  /** source 相对路径的解析基（内联 map = 脚本 URL；外部 map = map URL）。 */
  sourceMapBase?: string | undefined
}

/** 源 map 的取数结果。 */
interface LoadedSourceMap {
  readonly map: SourceMap
  readonly baseUrl: string
}

const SOURCE_MAP_TIMEOUT_MS = 5_000
const BROWSER_KILL_GRACE_MS = 2_000

/** 浏览器页面调试后端。 */
export class BrowserCdpBackend implements DebugBackend {
  private readonly root: string
  private readonly origin: URL
  /** dev server 的项目根（工作区相对；'' = 工作区根）。 */
  private readonly basePath: string
  private readonly session: CdpSession
  private readonly fetch: CdpFetch
  private readonly log: ((message: string) => void) | undefined
  private readonly stopBrowser: () => void
  /** 我们 spawn 的浏览器 pid（仅用于日志 / 诊断；stopBrowser 只存在于这个实例）。 */
  readonly browserPid: number | undefined
  private readonly breakpoints = new Map<string, TrackedBrowserBreakpoint>()
  /** 日志点回传输出的 `Runtime.addBinding` 回调名（每个后端实例唯一）。 */
  private readonly bindingName: string
  private bindingAttempt: Promise<boolean> | undefined
  private bindingAvailable = false
  private bindingError: string | undefined
  private counterSeq = 0
  private readonly scripts = new Map<string, BrowserScript>()
  private readonly mapLoads = new Set<Promise<void>>()
  private readonly mapCache = new Map<string, LoadedSourceMap | undefined>()
  private mainFrameId: string | undefined
  private mainFrameLoaderId: string | undefined
  private replayPromise: Promise<void> | undefined
  private disposed = false

  private constructor(socket: CdpWebSocket, init: BrowserBackendInit) {
    this.root = init.root
    this.origin = init.origin
    this.basePath = init.basePath ?? ''
    this.fetch = init.fetch
    this.log = init.log
    this.stopBrowser = init.stopBrowser
    this.browserPid = init.browserPid
    this.bindingName = createDebugBindingName()
    this.session = new CdpSession(socket, {
      ...(init.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: init.requestTimeoutMs }),
      ...(init.log === undefined ? {} : { log: init.log }),
      outputBinding: this.bindingName,
      onScriptParsed: (scriptId, url, params) => this.recordScript(scriptId, url, params),
      onEvent: (method, params) => this.handleTargetEvent(method, params),
    })
  }

  /**
   * attach 一个已打开的页面 WebSocket 并完成 `Runtime` / `Debugger` / `Page`
   * 的握手。失败时回收浏览器进程（它是我们刚 spawn 的）。
   */
  static async attach(socket: CdpWebSocket, init: BrowserBackendInit): Promise<BrowserCdpBackend> {
    const backend = new BrowserCdpBackend(socket, init)
    try {
      await backend.session.start(['Runtime.enable', 'Debugger.enable', 'Page.enable'])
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
    const absolute = path.resolve(this.root, normalizeRelativePath(at.path))
    if (!insideWorkspace(this.root, absolute) || path.relative(this.root, absolute) === '') {
      return { ok: false, error: 'breakpoint path is outside the workspace' }
    }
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
          error: `logpoints need Runtime.addBinding, but the browser target rejected it: ${
            this.bindingError ?? 'unknown error'
          }`,
        }
      }
    }
    const relativePath = normalizeRelativePath(path.relative(this.root, absolute))
    const key = `browser:${relativePath}:${String(at.line)}`
    /*
     * 同一位置再次调用 = 原地替换：先把旧条目从活动表摘掉、撤掉旧的 CDP 断点，
     * 再按新配置重放安装。这样旧条件 / 日志 / 命中计数不会与新配置并存重复触发；
     * 新配置的计数器键也是新的（计数从 1 重来）。
     */
    const previous = this.breakpoints.get(key)
    if (previous !== undefined) {
      this.breakpoints.delete(key)
      for (const breakpointId of previous.cdpIds) {
        const outcome = await this.session.send('Debugger.removeBreakpoint', { breakpointId })
        if (!outcome.ok) this.log?.(`browser removeBreakpoint (replace) failed: ${outcome.error}`)
      }
      this.releaseCounter(previous.counterKey)
    }
    const location = `${relativePath}:${String(at.line)}`
    const counterKey =
      spec.hitCondition === undefined ? undefined : `${this.bindingName}_c${String(++this.counterSeq)}`
    const condition = compileBreakpointCondition(spec, {
      bindingName: this.bindingName,
      ...(counterKey === undefined ? {} : { counterKey }),
      location,
    })
    const tracked: TrackedBrowserBreakpoint = {
      key,
      path: relativePath,
      line: at.line,
      counterKey,
      condition,
      installedScripts: new Set(),
      cdpIds: new Set(),
    }
    this.breakpoints.set(key, tracked)
    /*
     * 脚本可能还没加载 / sourcemap 还在路上：先收下（与 Node 版「接受未解析
     * 断点」同语义），等 `scriptParsed` 或 map 到达后重放。已经解析的脚本在
     * 这里也顺手装一遍，让常规路径（页面已加载完再打断点）立即生效。
     */
    await this.flushReplays()
    return { ok: true, location: key }
  }

  async clearBreakpoint(
    at: DebugSourcePosition & { readonly location?: string | undefined },
  ): Promise<void> {
    if (!this.session.isUsable) return
    let tracked = at.location === undefined ? undefined : this.breakpoints.get(at.location)
    if (tracked === undefined) {
      // 显式 location 已过期：幂等空操作（位置键在原地替换时不变，避免误删新配置）。
      if (at.location !== undefined) return
      const key = this.findBreakpointKey(at.path, at.line)
      tracked = key === undefined ? undefined : this.breakpoints.get(key)
    }
    if (tracked === undefined) return
    this.breakpoints.delete(tracked.key)
    for (const breakpointId of tracked.cdpIds) {
      const outcome = await this.session.send('Debugger.removeBreakpoint', { breakpointId })
      if (!outcome.ok) this.log?.(`browser removeBreakpoint failed: ${outcome.error}`)
    }
    this.releaseCounter(tracked.counterKey)
  }

  async clearAllBreakpoints(): Promise<void> {
    if (!this.session.isUsable) return
    const tracked = [...this.breakpoints.values()]
    this.breakpoints.clear()
    for (const breakpoint of tracked) {
      for (const breakpointId of breakpoint.cdpIds) {
        const outcome = await this.session.send('Debugger.removeBreakpoint', { breakpointId })
        if (!outcome.ok) this.log?.(`browser removeBreakpoint failed: ${outcome.error}`)
      }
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
    if (!this.session.isUsable) return this.session.frames()
    // 暂停常常紧跟着 scriptParsed 发生；先把在飞的 map 收完再映射。
    await this.settleMaps()
    return this.session.frames((frame) => this.mapFrame(frame))
  }

  async variables(frameIndex: number): Promise<DebugVariablesResult> {
    return this.session.variables(frameIndex)
  }

  async evaluate(frameIndex: number, expression: string): Promise<DebugEvaluationResult> {
    return this.session.evaluate(frameIndex, expression)
  }

  async selectThread(threadId: string): Promise<void> {
    return this.session.selectThread(threadId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.session.dispose()
    this.breakpoints.clear()
    this.scripts.clear()
    this.mapLoads.clear()
    this.stopBrowser()
  }

  // ─────────────────────────── sourcemap / 断点 ───────────────────────────

  /** `Debugger.scriptParsed`：登记脚本，异步取 map，到达后重放断点。 */
  private recordScript(scriptId: string, url: string | undefined, params: Record<string, unknown>): void {
    const scriptUrl = url ?? this.session.scriptUrlOf(scriptId) ?? ''
    const sourceMapUrl = stringOf(params.sourceMapURL)
    const script: BrowserScript = {
      scriptId,
      url: scriptUrl,
      ...(sourceMapUrl === undefined ? {} : { sourceMapUrl }),
    }
    this.scripts.set(scriptId, script)
    if (sourceMapUrl === undefined) {
      void this.replay()
      return
    }
    const load = this.loadSourceMap(scriptUrl, sourceMapUrl)
      .then((loaded) => {
        // 脚本可能在 map 到达前就被导航清掉了。
        if (loaded === undefined || this.scripts.get(scriptId) !== script) return
        script.map = loaded.map
        script.sourceMapBase = loaded.baseUrl
      })
      .catch((cause) => {
        this.log?.(`browser could not load the source map for ${scriptUrl}: ${messageOf(cause)}`)
      })
      .finally(() => {
        this.mapLoads.delete(load)
      })
    this.mapLoads.add(load)
    void load.then(() => this.replay())
  }

  /** 等所有在飞的 sourcemap 取数（frames() / setBreakpoint() 用）。 */
  private async settleMaps(): Promise<void> {
    while (this.mapLoads.size > 0) {
      await Promise.allSettled([...this.mapLoads])
    }
  }

  /** 串行重放，避免两次 `scriptParsed` 抢着装同一条断点。 */
  private replay(): Promise<void> {
    const previous = this.replayPromise ?? Promise.resolve()
    const next = previous
      .then(() => this.replayOnce())
      .catch((cause) => {
        this.log?.(`browser breakpoint replay failed: ${messageOf(cause)}`)
      })
    this.replayPromise = next
    return next
  }

  private async flushReplays(): Promise<void> {
    await this.settleMaps()
    await this.replay()
  }

  private async replayOnce(): Promise<void> {
    if (!this.session.isUsable) return
    const breakpoints = [...this.breakpoints.values()]
    if (breakpoints.length === 0) return

    for (const breakpoint of breakpoints) {
      if (this.breakpoints.get(breakpoint.key) !== breakpoint) continue
      for (const script of [...this.scripts.values()]) {
        if (breakpoint.installedScripts.has(script.scriptId)) continue
        const location = this.generatedLocationFor(script, breakpoint)
        if (location === undefined) continue
        const params: Record<string, unknown> = {
          location: {
            scriptId: script.scriptId,
            lineNumber: location.line,
            columnNumber: location.column,
          },
        }
        if (breakpoint.condition !== undefined) params.condition = breakpoint.condition
        const outcome = await this.session.send('Debugger.setBreakpoint', params)
        if (this.breakpoints.get(breakpoint.key) !== breakpoint) {
          // 安装在飞时配置被替换 / 清除：撤掉刚装上的过期 CDP 断点，别让它留下重复触发。
          if (outcome.ok) {
            const staleId = stringOf(outcome.result.breakpointId)
            if (staleId !== undefined) {
              const removed = await this.session.send('Debugger.removeBreakpoint', { breakpointId: staleId })
              if (!removed.ok) this.log?.(`browser remove stale breakpoint failed: ${removed.error}`)
            }
          }
          continue
        }
        if (!outcome.ok) {
          this.log?.(`browser setBreakpoint failed for ${breakpoint.path}: ${outcome.error}`)
          continue
        }
        breakpoint.installedScripts.add(script.scriptId)
        this.log?.(
          `browser breakpoint installed ${breakpoint.path}:${String(breakpoint.line)} on script ${script.scriptId} (${script.url})`,
        )
        const breakpointId = stringOf(outcome.result.breakpointId)
        if (breakpointId !== undefined) breakpoint.cdpIds.add(breakpointId)
      }
      if (breakpoint.installedScripts.size === 0) {
        this.log?.(
          `browser breakpoint waiting ${breakpoint.path}:${String(breakpoint.line)} (scripts=${String(this.scripts.size)}, no matching source yet)`,
        )
      }
    }
  }

  /** 工作区断点 → 某个脚本里的生成位置（sourcemap / 同路径脚本两种路径）。 */
  private generatedLocationFor(
    script: BrowserScript,
    breakpoint: TrackedBrowserBreakpoint,
  ): SourceMapPosition | undefined {
    if (script.sourceMapUrl !== undefined) {
      // 有 map 但还没取到 / 取失败：不能退回「脚本 URL 的生成行号」——那会把
      // 用户点的 `.vue` 行装到编译后脚本的同一行上，停的位置是错的。
      if (script.map === undefined) return undefined
      const sourceIndex = this.sourceIndexOf(script, breakpoint.path)
      if (sourceIndex === undefined) return undefined
      return generatedPositionFor(script.map, sourceIndex, {
        line: breakpoint.line - 1,
        column: 0,
      })
    }
    // 没有 sourcemap 的普通脚本（如直接由 dev server 提供的 .js）。
    if (this.workspacePathOfUrl(script.url) !== breakpoint.path) return undefined
    return { line: breakpoint.line - 1, column: 0 }
  }

  /** 在 map 的 sources 里找与工作区路径匹配的下标。 */
  private sourceIndexOf(script: BrowserScript, workspacePath: string): number | undefined {
    const map = script.map
    if (map === undefined) return undefined
    for (let index = 0; index < map.sources.length; index += 1) {
      const source = map.sources[index]
      if (source === undefined) continue
      const url = resolveSourceUrl(source, map.sourceRoot, script.sourceMapBase ?? script.url)
      if (url === undefined) continue
      if (this.workspacePathOfUrl(url) === workspacePath) return index
    }
    return undefined
  }

  /** 暂停帧 → 原始源码位置（sourcemap 优先，其次同源脚本路径）。 */
  private mapFrame(frame: CdpCallFrame): { readonly path?: string; readonly line: number } {
    const script = frame.scriptId === undefined ? undefined : this.scripts.get(frame.scriptId)
    if (script?.map !== undefined) {
      const original = originalPositionFor(script.map, {
        line: frame.lineNumber ?? 0,
        column: frame.columnNumber ?? 0,
      })
      if (original !== undefined) {
        const url = resolveSourceUrl(
          original.source,
          script.map.sourceRoot,
          script.sourceMapBase ?? script.url,
        )
        const mapped = url === undefined ? undefined : this.workspacePathOfUrl(url)
        if (mapped !== undefined) return { path: mapped, line: original.line + 1 }
      }
      // map 在、但这一位置映射不到工作区：显示生成行号，别假装是源码行。
      return { line: (frame.lineNumber ?? 0) + 1 }
    }
    if (script !== undefined && script.sourceMapUrl !== undefined) {
      return { line: (frame.lineNumber ?? 0) + 1 }
    }
    const mapped = this.workspacePathOfUrl(frame.url)
    return {
      ...(mapped === undefined ? {} : { path: mapped }),
      line: (frame.lineNumber ?? 0) + 1,
    }
  }

  /**
   * 取 sourceMapURL 指向的 map。
   *
   * 只接受 `data:` 与**与脚本同源**的 http(s) URL：sourceMapURL 是页面给的
   * 内容，不去替它访问任意主机。外部 map 的 `sources` 相对 map URL 解析，
   * 内联 map 相对生成脚本 URL 解析。
   */
  private async loadSourceMap(
    scriptUrl: string,
    sourceMapUrl: string,
  ): Promise<LoadedSourceMap | undefined> {
    let absolute: string
    let baseUrl: string
    if (sourceMapUrl.startsWith('data:')) {
      absolute = sourceMapUrl
      baseUrl = scriptUrl
    } else {
      try {
        absolute = new URL(sourceMapUrl, scriptUrl).href
      } catch {
        return undefined
      }
      const script = safeUrl(scriptUrl)
      const mapUrl = safeUrl(absolute)
      if (script === undefined || mapUrl === undefined) return undefined
      if (mapUrl.protocol !== 'http:' && mapUrl.protocol !== 'https:') return undefined
      if (script.protocol !== mapUrl.protocol || script.host !== mapUrl.host) {
        this.log?.(`browser ignored a cross-origin source map: ${absolute}`)
        return undefined
      }
      baseUrl = mapUrl.href
    }
    const cacheKey = `${scriptUrl}\n${absolute}`
    if (this.mapCache.has(cacheKey)) return this.mapCache.get(cacheKey)
    let loaded: LoadedSourceMap | undefined
    if (absolute.startsWith('data:')) {
      const text = decodeDataUri(absolute)
      if (text !== undefined) {
        const parsed = parseSourceMap(parseJson(text))
        if (parsed !== undefined) loaded = { map: parsed, baseUrl }
      }
    } else {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), SOURCE_MAP_TIMEOUT_MS)
      try {
        const response = await this.fetch(absolute, { signal: controller.signal })
        if (response.ok) {
          const parsed = parseSourceMap(await response.json())
          if (parsed !== undefined) loaded = { map: parsed, baseUrl }
        } else {
          this.log?.(`browser source map request failed with HTTP ${String(response.status)}`)
        }
      } catch (cause) {
        this.log?.(`browser source map request failed: ${messageOf(cause)}`)
      } finally {
        clearTimeout(timer)
      }
    }
    if (loaded === undefined) this.log?.(`browser could not parse the source map for ${scriptUrl}`)
    this.mapCache.set(cacheKey, loaded)
    return loaded
  }

  // ─────────────────────────── 页面生命周期 ───────────────────────────

  private handleTargetEvent(method: string, params: Record<string, unknown>): void {
    if (method === 'Runtime.executionContextsCleared') {
      // 导航 / reload：scriptId 全部作废，脚本级断点要装到新脚本上。
      this.resetScripts()
      return
    }
    if (method === 'Page.frameNavigated') {
      const frame = asRecord(params.frame)
      const frameId = stringOf(frame?.id)
      const parentId = stringOf(frame?.parentId)
      const loaderId = stringOf(frame?.loaderId)
      if (parentId !== undefined || frameId === undefined) return
      this.mainFrameId = frameId
      if (loaderId !== undefined && loaderId !== this.mainFrameLoaderId) {
        this.mainFrameLoaderId = loaderId
        // 新文档的脚本随后会以新 scriptId 到达；这里先重放一次（幂等），
        // 让仍在同一上下文里的脚本也重新确认。
        void this.replay()
      }
      return
    }
    if (method === 'Page.frameDetached') {
      const frameId = stringOf(params.frameId)
      const reason = stringOf(params.reason)
      // `swap` 是 iframe / 预渲染的换帧，不是页面关闭。
      if (frameId !== undefined && frameId === this.mainFrameId && reason !== 'swap') {
        this.session.emitExit('the browser page closed')
      }
      return
    }
    if (method === 'Inspector.detached') {
      const reason = stringOf(params.reason) ?? 'unknown reason'
      this.session.emitExit(`the browser target detached (${reason})`)
    }
  }

  private resetScripts(): void {
    this.scripts.clear()
    // dev server 可能在同一 URL 上换了 map；导航后重新取，别用旧映射。
    this.mapCache.clear()
    for (const breakpoint of this.breakpoints.values()) {
      breakpoint.installedScripts.clear()
      breakpoint.cdpIds.clear()
    }
  }

  // ─────────────────────────── URL ───────────────────────────

  /** 同源 http(s) URL → 工作区相对路径（根外 / 跨源 / 非 http 返回 undefined）。 */
  private workspacePathOfUrl(urlText: string | undefined): string | undefined {
    if (urlText === undefined || urlText === '') return undefined
    const parsed = safeUrl(urlText)
    if (parsed === undefined) return undefined
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.origin !== this.origin.origin) return undefined
    return this.workspacePathOfPathname(parsed.pathname)
  }

  private workspacePathOfPathname(pathname: string): string | undefined {
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      decoded = pathname
    }
    const relative = decoded.replace(/^\/+/u, '')
    if (relative === '') return undefined
    // dev server 的项目根可能不在工作区根（`<工作区>/vue`）：URL 路径相对它。
    const absolute = path.resolve(this.root, this.basePath, relative)
    if (!insideWorkspace(this.root, absolute)) return undefined
    const normalized = normalizeRelativePath(path.relative(this.root, absolute))
    return normalized === '' ? undefined : normalized
  }

  private findBreakpointKey(relativePath: string, line: number): string | undefined {
    const normalized = normalizeRelativePath(relativePath)
    for (const [key, tracked] of this.breakpoints) {
      if (tracked.path === normalized && tracked.line === line) return key
    }
    return undefined
  }

  /**
   * 懒注册 `Runtime.addBinding`（只在第一次安装带 condition / hitCondition /
   * logMessage 的断点时发；普通断点不增加握手命令）。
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
          this.log?.(`browser Runtime.addBinding failed: ${outcome.error}`)
          return false
        })
    }
    return this.bindingAttempt
  }

  /** 尽力删掉目标 `globalThis` 上的命中计数器键（清除 / 替换断点后不再残留状态）。 */
  private releaseCounter(counterKey: string | undefined): void {
    if (counterKey === undefined || !this.session.isUsable) return
    const expression = `try{delete globalThis[${JSON.stringify(counterKey)}];}catch(_){}`
    void this.session.send('Runtime.evaluate', { expression, silent: true }).then((outcome) => {
      if (!outcome.ok) this.log?.(`browser hit counter cleanup failed: ${outcome.error}`)
    })
  }
}

/** `BrowserCdpBackend` 的构造参数（`connectBrowser` / 测试用）。 */
export interface BrowserBackendInit {
  readonly root: string
  readonly origin: URL
  /** dev server 的项目根（工作区相对；'' = 工作区根）。 */
  readonly basePath?: string | undefined
  readonly fetch: CdpFetch
  readonly stopBrowser: () => void
  readonly browserPid?: number | undefined
  readonly requestTimeoutMs?: number | undefined
  readonly log?: ((message: string) => void) | undefined
}

// ─────────────────────────── Chrome 启动 / attach ───────────────────────────

/**
 * 按固定顺序找浏览器可执行文件：
 * `VUE_BROWSER_PATH` → macOS 的 Chrome.app → PATH 上的
 * `google-chrome` / `chromium` / `chrome`。
 *
 * 找不到时抛可读错误（调用方把它显示给用户；票 15 会补 `vue.browserPath`）。
 */
export function findBrowserExecutable(options: BrowserExecutableOptions = {}): string {
  const exists = options.exists ?? existsSync
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const explicit = options.browserPath?.trim() || env.VUE_BROWSER_PATH?.trim() || ''
  if (explicit !== '') {
    if (exists(explicit)) return explicit
    throw new Error(`the browser executable "${explicit}" does not exist`)
  }
  if (platform === 'darwin') {
    const macPath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    if (exists(macPath)) return macPath
  }
  const names =
    platform === 'win32'
      ? ['chrome.exe', 'chromium.exe', 'google-chrome.exe']
      : ['google-chrome', 'chromium', 'chrome']
  const pathValue = env.PATH ?? ''
  for (const directory of pathValue.split(path.delimiter)) {
    if (directory.trim() === '') continue
    for (const name of names) {
      const candidate = path.join(directory, name)
      if (exists(candidate)) return candidate
    }
  }
  throw new Error(
    'no Chrome/Chromium executable was found; set VUE_BROWSER_PATH (or the vue.browserPath setting) to the browser binary',
  )
}

/** Chrome 命令行（顺序固定，测试钉形状）。 */
export function browserLaunchArgs(options: BrowserLaunchArgsOptions): string[] {
  const args = [
    `--remote-debugging-port=${String(options.port)}`,
    `--user-data-dir=${options.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
  ]
  if (options.headless === true) args.push('--headless=new')
  args.push(options.url)
  return args
}

/**
 * 启动托管的 Chrome、发现匹配 origin 的页面、attach 成调试后端。
 *
 * 进程由返回的后端收养：`dispose()` 会关连接并杀掉我们 spawn 的浏览器。
 *
 * @param options - 工作区根 / origin / 端口 / Chrome 启动与测试注入点。
 * @returns 已握手（`Runtime` / `Debugger` / `Page`）的页面调试后端。
 */
export async function connectBrowser(options: ConnectBrowserOptions): Promise<BrowserCdpBackend> {
  const root = path.resolve(options.root)
  const origin = normalizeOrigin(options.origin)
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error(`the browser debugging port is invalid: ${String(options.port)}`)
  }
  const pageUrl = normalizePageUrl(options.url, origin)
  const executable = findBrowserExecutable({
    ...(options.browserPath === undefined ? {} : { browserPath: options.browserPath }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.exists === undefined ? {} : { exists: options.exists }),
  })
  const homeDir = options.homeDir ?? homedir()
  const profileDir = path.join(ideHomeDirOf(homeDir), 'chrome-profile')
  mkdirSync(profileDir, { recursive: true })
  const spawnProcess =
    options.spawn ??
    ((command: string, args: readonly string[]): BrowserProcess => {
      const child = spawn(command, [...args], { stdio: ['ignore', 'ignore', 'pipe'] })
      child.stderr?.on('data', (chunk: Buffer) => {
        options.log?.(`chrome: ${chunk.toString().trimEnd()}`)
      })
      return child
    })
  const log = options.log
  let browser: BrowserProcess
  try {
    browser = spawnProcess(executable, browserLaunchArgs({
      port: options.port,
      userDataDir: profileDir,
      url: pageUrl,
      ...(options.headless === undefined ? {} : { headless: options.headless }),
    }))
  } catch (cause) {
    throw new Error(`could not launch the browser "${executable}": ${messageOf(cause)}`)
  }
  log?.(
    `browser launched "${executable}" (pid ${String(browser.pid ?? 'unknown')}) with profile ${profileDir}`,
  )
  let browserError: Error | undefined
  browser.once?.('error', (cause) => {
    browserError = cause instanceof Error ? cause : new Error(String(cause))
    log?.(`browser process error: ${browserError.message}`)
  })
  let stopped = false
  let exited = false
  browser.once?.('exit', () => {
    exited = true
  })
  const stopBrowser = (): void => {
    if (stopped) return
    stopped = true
    try {
      browser.kill('SIGTERM')
    } catch {
      // 已经退出的进程：dispose 必须幂等。
    }
    const timer = setTimeout(() => {
      if (exited) return
      try {
        browser.kill('SIGKILL')
      } catch {
        // 忽略：进程可能在这两秒内自己退了。
      }
    }, BROWSER_KILL_GRACE_MS)
    timer.unref?.()
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const fetchImpl = options.fetch ?? defaultFetch
  try {
    const target = await discoverCdpTarget({
      url: `http://127.0.0.1:${String(options.port)}/json/list`,
      connectTimeoutMs: timeoutMs,
      retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      fetch: fetchImpl,
      description: "the browser's DevTools endpoint",
      select: (targets) => selectPageTarget(targets, origin, pageUrl),
      ...(log === undefined ? {} : { log }),
    })
    const socketUrl = loopbackWebSocketUrl(target.webSocketDebuggerUrl)
    if (socketUrl === undefined) {
      throw new Error(
        `the browser reported a non-loopback WebSocket URL: ${target.webSocketDebuggerUrl}`,
      )
    }
    const socket = await openCdpWebSocket(
      options.createWebSocket ?? defaultCreateWebSocket,
      socketUrl,
      timeoutMs,
      'the browser page',
    )
    return await BrowserCdpBackend.attach(socket, {
      root,
      origin,
      basePath: options.basePath ?? '',
      fetch: fetchImpl,
      stopBrowser,
      ...(browser.pid === undefined ? {} : { browserPid: browser.pid }),
      ...(options.requestTimeoutMs === undefined
        ? {}
        : { requestTimeoutMs: options.requestTimeoutMs }),
      ...(log === undefined ? {} : { log }),
    })
  } catch (cause) {
    stopBrowser()
    const detail = browserError === undefined ? '' : ` (browser error: ${browserError.message})`
    throw new Error(`could not attach to the browser page ${pageUrl}: ${messageOf(cause)}${detail}`)
  }
}

/** origin 归一：只接受不带路径的 http(s) origin。 */
function normalizeOrigin(value: string): URL {
  let parsed: URL
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new Error(`the browser origin is not a valid URL: "${value}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`the browser origin must be http(s): "${value}"`)
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`the browser origin must not include a path or query: "${value}"`)
  }
  return parsed
}

/** 页面 URL 归一：缺省 = origin 根；必须与 origin 同源。 */
function normalizePageUrl(value: string | undefined, origin: URL): string {
  const text = value?.trim() ?? ''
  if (text === '') return `${origin.origin}/`
  let parsed: URL
  try {
    parsed = new URL(text, origin)
  } catch {
    throw new Error(`the browser page URL is not a valid URL: "${text}"`)
  }
  if (parsed.origin !== origin.origin) {
    throw new Error(
      `the browser page URL "${text}" is not under the configured origin ${origin.origin}`,
    )
  }
  return parsed.href
}

/** `/json/list` 里挑页面：type = page、同 origin；路径精确匹配优先。 */
function selectPageTarget(
  targets: readonly CdpTarget[],
  origin: URL,
  pageUrl: string,
): CdpTarget | undefined {
  const pages = targets.filter((target) => target.type === 'page' && target.url !== undefined)
  const sameOrigin = pages.filter((target) => {
    const parsed = target.url === undefined ? undefined : safeUrl(target.url)
    return parsed !== undefined && parsed.origin === origin.origin
  })
  const wantedPath = new URL(pageUrl).pathname
  const exact = sameOrigin.find((target) => {
    const parsed = target.url === undefined ? undefined : safeUrl(target.url)
    return parsed !== undefined && parsed.pathname === wantedPath
  })
  return exact ?? sameOrigin[0]
}

/** 内联 map：data URI → 文本。 */
function decodeDataUri(uri: string): string | undefined {
  const comma = uri.indexOf(',')
  if (comma < 0) return undefined
  const metadata = uri.slice(0, comma)
  const payload = uri.slice(comma + 1)
  if (/;base64/iu.test(metadata)) {
    try {
      return Buffer.from(payload, 'base64').toString('utf8')
    } catch {
      return undefined
    }
  }
  try {
    return decodeURIComponent(payload)
  } catch {
    return payload
  }
}

/** JSON 文本 → 未知值（坏 JSON 返回 undefined）。 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** source 字符串 + sourceRoot → 可解析的 URL（相对生成脚本 / map 的 URL）。 */
function resolveSourceUrl(
  source: string,
  sourceRoot: string | undefined,
  baseUrl: string,
): string | undefined {
  let combined = source
  if (sourceRoot !== undefined && sourceRoot !== '') {
    combined = sourceRoot.endsWith('/') ? `${sourceRoot}${source}` : `${sourceRoot}/${source}`
  }
  try {
    return new URL(combined, baseUrl).href
  } catch {
    return undefined
  }
}

/** 解析 URL（失败 undefined）。 */
function safeUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/** 路径是否在工作区内（防 `../` 逃逸）。 */
function insideWorkspace(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}
