/**
 * P2：终端上下文侦测 + 端口归属（`terminal-probe`）。
 *
 * ## 这条链路负责什么
 *
 * 1. 拿到终端 `{pid, cwd}`：官方 `terminalController` 如果给带 pid 的列表就用它，
 *    否则在 `ctx.effect` 里包一层 `ctx.subprocess.spawnTerminal`；
 * 2. 用 `handle.inspectForeground()` 侦测"终端里起了新命令"（前台进程组变化），
 *    变化后用终端的 **cwd** 触发 `config-detect`（`application.yml` / `.env` /
 *    `package.json` scripts），候选仍要过 TCP 验证才入表；
 * 3. 把终端 pid / 前台进程组交给平台采集器（POSIX `lsof`、Windows
 *    `netstat` + CIM），把归属到终端的监听端口以 `terminal-probe` 入表。
 *
 * 文本来源（`terminal-output` / 客户端上报的 `command-line`）始终保留为兜底：
 * 拿不到 pid、采集失败、平台没有可用命令时，上一份快照原样保留，终端本身与
 * 文本扫描都不受影响（D3/D15）。
 *
 * ## 采集器按平台选
 *
 * 这里**不能**直接 `createPosixPortCollector`：Windows 没有 lsof，必须交给
 * `createPortCollector(ctx, options, platform)`（`platform.ts`）。平台可注入，
 * 单测才能证明 Windows 上不会 spawn lsof。
 *
 * ## 包裹的第一原则是"不影响终端本身"
 *
 * 记录失败、读配置失败、`inspectForeground` 抛错全部吞掉，handle 原样返回；
 * 卸载时还原原方法（幂等，防重复包裹）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { PortsRegistry } from './registry.js'
import type { ReasonCode } from './types.js'
import type { KnownRoot } from './attribution.js'
import { createPortCollector } from './platform.js'
import type { PortCollector, PortCollectionResult } from './collector.js'
import { detectCwdPorts, tailLabel, type ConfigPortHint } from './config-detect.js'

/** 前台进程组轮询间隔（契约：250–500ms）。 */
export const FOREGROUND_POLL_MS = 500

/** terminal-probe 的快轮询间隔（终端刚 spawn / 前台进程组刚变化）。 */
export const PROBE_FAST_MS = 500

/** terminal-probe 的稳态轮询间隔（D6：启动窗口过后降到 2–3 秒）。 */
export const PROBE_SLOW_MS = 2500

/**
 * 这一轮该用的轮询间隔。
 *
 * 终端刚活动过（spawn / 前台组变化）用快档；窗口过后用慢档，且**不慢于采集器
 * 自己建议的间隔**：Windows 的 CIM 单次 100–300ms，500ms 一轮会拖垮宿主（D11）。
 *
 * @param active - 是否还在终端活动窗口内。
 * @param fastMs - 快档间隔。
 * @param slowMs - 配置的慢档间隔。
 * @param collectorMs - 采集器的 `pollIntervalMs`（测试假实现可能没有）。
 * @returns 本轮允许的最小间隔（毫秒）。
 */
export function probeIntervalMs(
  active: boolean,
  fastMs: number,
  slowMs: number,
  collectorMs: number | undefined,
): number {
  if (active) return fastMs
  const floor = collectorMs !== undefined && Number.isFinite(collectorMs) && collectorMs > 0 ? collectorMs : 0
  return Math.max(slowMs, floor)
}

/** 一次终端活动后保持快轮询的窗口（与配置重读窗口同量级）。 */
export const PROBE_ACTIVE_WINDOW_MS = 60_000

/** 连续几轮采集失败才把归属判据标成降级（D12：一次超时/权限抖动不算）。 */
const PROBE_FAILURE_STREAK = 3

/** 同一个终端两次"读配置"的最小间隔（去抖：连续敲命令不重复读文件）。 */
export const CONFIG_MIN_INTERVAL_MS = 1000

/** 官方源轮询间隔。 */
export const OFFICIAL_POLL_MS = 1000

/**
 * 一次命令触发后继续重读配置的窗口。
 *
 * 服务从"命令敲下"到"端口真的监听"可能有十几秒（Spring Boot 启动），
 * 窗口内每秒重读一次配置；端口一通就会被 TCP 验证放进来。窗口结束后完全停手。
 */
export const CONFIG_RETRY_WINDOW_MS = 20_000

/** 官方源重读配置的最小间隔（没有前台组信号，只能轮询，慢一点）。 */
export const OFFICIAL_CONFIG_INTERVAL_MS = 5000

/** 终端 spawn 参数里我们用到的字段（`SubprocessTerminalSpawnSpec` 的结构化子集）。 */
export interface TerminalSpawnSpecLike {
  readonly argv: readonly string[]
  readonly cwd: string
}

/** 前台进程组事实（`SubprocessTerminalForeground` 的结构化子集）。 */
export interface TerminalForegroundLike {
  readonly processGroupId: number
}

/** 终端 handle（`SubprocessTerminalHandle` 的结构化子集）。 */
export interface TerminalHandleLike {
  readonly pid: number
  readonly done: Promise<unknown>
  inspectForeground?(): Promise<TerminalForegroundLike | undefined>
}

/** 子进程运行时的最小结构（测试可以喂假的）。 */
export interface TerminalRuntimeLike {
  spawnTerminal(spec: TerminalSpawnSpecLike): Promise<TerminalHandleLike>
}

/** 官方 `terminalController` 的一条终端（带 pid / cwd 时才有用）。 */
export interface OfficialTerminalEntry {
  readonly id?: string
  readonly pid?: number
  readonly cwd?: string
  readonly title?: string
}

/** 官方源：每次调用返回当前全部终端。 */
export type OfficialTerminalLister = () => Promise<readonly OfficialTerminalEntry[]>

/** 终端侦测句柄。 */
export interface TerminalDetectionHandle {
  /** 停止轮询并还原包裹。 */
  stop(): void
}

/** 终端侦测选项（测试注入用）。 */
export interface TerminalDetectionOptions {
  readonly registry: PortsRegistry
  readonly log: { debug(message: string): void }
  readonly now?: () => number
  readonly pollMs?: number
  /** 配置端口读取实现（默认 {@link detectCwdPorts}）。 */
  readonly configPorts?: (cwd: string) => Promise<ConfigPortHint[]>
  /** 端口采集器（默认按 {@link TerminalDetectionOptions.platform} 走 `platform.ts`；测试注入假实现）。 */
  readonly collector?: PortCollector
  /** 采集器平台（默认 `process.platform`；测试注入，保证 Windows 上不会 spawn lsof）。 */
  readonly platform?: NodeJS.Platform
  /** terminal-probe 快轮询间隔（默认 {@link PROBE_FAST_MS}）。 */
  readonly probeMs?: number
  /** terminal-probe 稳态轮询间隔（默认 {@link PROBE_SLOW_MS}）。 */
  readonly probeSlowMs?: number
  /** 终端活动后保持快轮询的窗口（默认 {@link PROBE_ACTIVE_WINDOW_MS}）。 */
  readonly probeWindowMs?: number
  /** 官方终端列表轮询间隔（默认 {@link OFFICIAL_POLL_MS}）。 */
  readonly officialPollMs?: number
}

/**
 * 终端标签（契约 §3 的 `label` 示例：`web-shop · 终端`）。
 *
 * @param cwd - 终端初始工作目录（可能为空）。
 * @param title - 终端标题（cwd 为空时兜底）。
 * @returns `尾名 · 终端` / 标题 / `终端`。
 */
export function terminalLabel(cwd: string | undefined, title?: string | undefined): string {
  const tail = cwd === undefined ? '' : tailLabel(cwd)
  if (tail !== '') return `${tail} · 终端`
  if (title !== undefined && title !== '') return title
  return '终端'
}

/** 官方源探测的候选方法名（按可能性排序）。 */
const OFFICIAL_METHODS = ['listAll', 'listTerminals', 'list', 'terminals'] as const

/** 每个控制器对象只保留一个探测结果（推平代码路径，避免重复调用）。 */
const cached = new WeakMap<object, OfficialTerminalLister>()

/**
 * 把官方返回值转成带 pid 的条目（数组 / Map / 迭代器都认）。
 *
 * @param value - 官方返回值。
 * @returns 条目列表（不带 pid 的普通对象跳过）。
 */
function toOfficialEntries(value: unknown): OfficialTerminalEntry[] {
  const items: unknown[] =
    Array.isArray(value)
      ? value
      : value instanceof Map
        ? [...value.values()]
        : value !== null && typeof value === 'object' && Symbol.iterator in value
          ? [...(value as Iterable<unknown>)]
          : []
  const entries: OfficialTerminalEntry[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const pid = typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : undefined
    if (pid === undefined) continue
    entries.push({
      pid,
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
      ...(typeof record.cwd === 'string' ? { cwd: record.cwd } : {}),
      ...(typeof record.title === 'string' ? { title: record.title } : {}),
    })
  }
  return entries
}

/**
 * 探测官方 `terminalController` 能不能给出带 pid 的终端列表。
 *
 * 形状探测而不是版本比较：同一版本的不同安装可能开着/关着这个能力。
 * 只有**真的看到至少一条带 pid 的记录**才认，避免把"返回空数组的 list()"
 * 误判成可用（那样会错过 wrapped 这条真正能拿 pid 的路）。
 *
 * @param controller - `ctx.get('terminalController')`。
 * @returns lister，或 undefined。
 */
export function probeOfficialLister(controller: unknown): OfficialTerminalLister | undefined {
  if (controller === null || typeof controller !== 'object') return undefined
  const record = controller as Record<string, unknown>
  for (const name of OFFICIAL_METHODS) {
    const value = record[name]
    if (typeof value !== 'function') continue
    const call = async (): Promise<readonly OfficialTerminalEntry[]> => {
      const result: unknown = await (value as (...args: unknown[]) => unknown).call(controller)
      return toOfficialEntries(result)
    }
    // 探测这次调用是否成功、且样本里真有 pid。
    void call().then(
      (entries) => {
        if (entries.length > 0) cached.set(controller, call)
      },
      () => undefined,
    )
    // `listAll` / `terminals` 语义上就是"全部终端"，允许空结果（启动时可能没有终端）。
    if (name === 'listAll' || name === 'terminals') {
      cached.set(controller, call)
      return call
    }
  }
  return cached.get(controller)
}

/** 包裹结果。 */
export interface WrapTerminalResult {
  readonly ok: boolean
  readonly reason?: ReasonCode
  readonly dispose: () => void
}

/**
 * Cordis 4 的 `ctx.<service>` 是 **traceable Proxy**：`Symbol.for('cordis.original')`
 * 指回真实实例（`@deepseek-ai/cordis` 的 `symbols.original`）。
 *
 * **为什么必须解包**：代理的 `get` 对函数返回一个"shadow method"代理（每次调用都是
 * 新函数），`set` 却把值转发到真实实例。于是"写进去一个值、马上读回来比较"永远
 * 不相等 —— 用这种办法做可写性探测**必然误判**，而且误判时写进去的探测值还留在
 * 真实实例上（终端随后调用它就会抛错）。所有赋值 / 读回 / 还原都必须在真实实例上做。
 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/** 旧版探测函数（`() => { throw new Error('marker') }`）的特征，只用来认领遗留脏值。 */
const LEGACY_PROBE_MARKER_SOURCE = "throw new Error('marker')"

/** 已经包过的真实运行时（幂等：同一实例不会包两层）。 */
const wrapped = new WeakSet<object>()

/**
 * 沿 traceable 代理链解到真实服务实例（不是代理时原样返回）。
 *
 * @param service - `ctx.subprocess`（可能是代理）。
 * @returns 真实实例。
 */
export function unwrapService<T extends object>(service: T): T {
  let current: object = service
  // 理论上只有一层；留个上限，避免异常对象上的环导致死循环。
  for (let depth = 0; depth < 4; depth += 1) {
    const next = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL]
    if (next === undefined || next === current) break
    current = next as object
  }
  return current as T
}

/**
 * 判断是不是旧版插件留在运行时上的探测 marker。
 *
 * 只认"名字是 `marker` 且函数体就是 `throw new Error('marker')`"这一个特征，
 * 不会误删真实实现；真实现都在原型上，删掉自有属性后自会回落。
 *
 * @param value - 候选值。
 * @returns 是旧版探测 marker 时为 true。
 */
function isLegacyProbeMarker(value: unknown): boolean {
  if (typeof value !== 'function') return false
  if (value.name !== 'marker') return false
  try {
    return Function.prototype.toString.call(value).includes(LEGACY_PROBE_MARKER_SOURCE)
  } catch {
    return false
  }
}

/**
 * 还原 `spawnTerminal`：原来没有自有属性就删掉，原来有就按原描述符写回。
 *
 * @param target - 真实运行时实例。
 * @param descriptor - 包裹前 `spawnTerminal` 的自有属性描述符。
 */
function restoreSpawnTerminal(target: TerminalRuntimeLike, descriptor: PropertyDescriptor | undefined): void {
  try {
    if (descriptor === undefined) {
      delete (target as { spawnTerminal?: TerminalRuntimeLike['spawnTerminal'] }).spawnTerminal
      return
    }
    Object.defineProperty(target, 'spawnTerminal', descriptor)
  } catch {
    // 还原失败不该影响插件卸载。
  }
}

/**
 * 包一层 `spawnTerminal`（纯逻辑，单测直接喂假运行时）。
 *
 * 能力探测顺序与契约 §6 对应：
 * 1. 方法不存在 → `terminal-pid-unavailable`；
 * 2. 真实实例不可写（被冻结 / 只读 getter / 赋值不生效）→ `terminal-pid-not-writable`。
 *
 * 探测方式**不是**"写一个假函数再读回来比对象"—— 见 {@link CORDIS_ORIGINAL}：
 * 在 traceable 服务代理上那样做必然误判，还会把假函数留在真实实例上。
 * 现在只做两件事：在真实实例上赋值，再在真实实例上确认赋值生效。
 *
 * @param runtime - `ctx.subprocess`（可能是 traceable 代理）。
 * @param onSpawn - 拿到 handle 后的记录回调（**抛错会被吞掉**）。
 * @returns 结果与还原函数。
 */
export function wrapTerminalSpawn(
  runtime: TerminalRuntimeLike,
  onSpawn: (handle: TerminalHandleLike, spec: TerminalSpawnSpecLike) => void,
): WrapTerminalResult {
  const target = unwrapService(runtime)
  if (typeof target.spawnTerminal !== 'function') {
    return { ok: false, reason: 'terminal-pid-unavailable', dispose: () => undefined }
  }
  if (wrapped.has(target)) return { ok: true, dispose: () => undefined }

  // 先认领旧版探测留下的脏值：它让终端每次 spawn 都抛 `Error('marker')`。
  // 删掉后方法回落到原型上的真实现；删不掉就别再包（否则会把 marker 当成原方法）。
  const legacy = Object.getOwnPropertyDescriptor(target, 'spawnTerminal')
  if (legacy !== undefined && 'value' in legacy && isLegacyProbeMarker(legacy.value)) {
    try {
      delete (target as { spawnTerminal?: TerminalRuntimeLike['spawnTerminal'] }).spawnTerminal
    } catch {
      return { ok: false, reason: 'terminal-pid-not-writable', dispose: () => undefined }
    }
    if (Object.hasOwn(target, 'spawnTerminal')) {
      return { ok: false, reason: 'terminal-pid-not-writable', dispose: () => undefined }
    }
  }

  const before = Object.getOwnPropertyDescriptor(target, 'spawnTerminal')
  const original = target.spawnTerminal.bind(target)
  const implementation = async (spec: TerminalSpawnSpecLike): Promise<TerminalHandleLike> => {
    // 失败原样抛，不改变行为。
    const handle = await original(spec)
    try {
      onSpawn(handle, spec)
    } catch (cause) {
      // 记录/扫描异常不能影响终端本身。
      void cause
    }
    return handle
  }
  try {
    target.spawnTerminal = implementation as unknown as TerminalRuntimeLike['spawnTerminal']
  } catch {
    return { ok: false, reason: 'terminal-pid-not-writable', dispose: () => undefined }
  }
  if (target.spawnTerminal !== implementation) {
    // 赋值被吞掉（例如只读属性 / setter 不存值）：一点痕迹都不留。
    restoreSpawnTerminal(target, before)
    return { ok: false, reason: 'terminal-pid-not-writable', dispose: () => undefined }
  }
  wrapped.add(target)
  return {
    ok: true,
    dispose: () => {
      try {
        if (target.spawnTerminal === (implementation as unknown as TerminalRuntimeLike['spawnTerminal'])) {
          restoreSpawnTerminal(target, before)
        }
      } catch {
        // 卸载失败不该影响插件卸载。
      }
      wrapped.delete(target)
    },
  }
}

/** 一次被跟踪的终端。 */
interface TrackedTerminal {
  readonly terminalId: string
  readonly pid: number
  readonly cwd: string
  readonly title: string
  readonly handle: TerminalHandleLike
  lastForeground?: number
  lastConfigAt: number
  /**
   * 配置重读窗口的截止时间（epoch ms）。
   *
   * 服务不是"命令一敲就监听"：Spring Boot 要 10~20s。所以一次命令触发后，
   * 在窗口内每秒重读一次配置（候选仍要过 TCP 验证，端口通了才真正入表），
   * 窗口结束就停 —— 空闲时零文件 I/O。
   */
  configUntil: number
  readonly timer: ReturnType<typeof setInterval>
}

/** 交给采集器的一个终端根（标签只用于入表）。 */
interface ProbeTarget {
  readonly root: KnownRoot
  readonly label: string
}

/** 采集器只认正整数 pid / pgid（远程 `-1` 之类的值直接跳过）。 */
function usablePid(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value > 0
}

/**
 * 起一个终端上下文侦测器。
 *
 * 官方源可用就用官方源；否则等 `subprocess` 服务可用时包一层。
 *
 * @param ctx - 宿主上下文。
 * @param options - 注册表与可注入的配置读取实现。
 * @returns 停止句柄。
 */
export function startTerminalPidDetection(ctx: Context, options: TerminalDetectionOptions): TerminalDetectionHandle {
  const pollMs = options.pollMs ?? FOREGROUND_POLL_MS
  const now = options.now ?? Date.now
  const registry = options.registry
  const configPorts = options.configPorts ?? detectCwdPorts
  const ownsCollector = options.collector === undefined
  const collector = options.collector ?? createPortCollector(ctx, { log: options.log }, options.platform)
  const probeMs = options.probeMs ?? PROBE_FAST_MS
  const probeSlowMs = options.probeSlowMs ?? PROBE_SLOW_MS
  const probeWindowMs = options.probeWindowMs ?? PROBE_ACTIVE_WINDOW_MS
  const officialPollMs = options.officialPollMs ?? OFFICIAL_POLL_MS

  let stopped = false
  const tracked = new Map<string, TrackedTerminal>()
  const officialTimers: ReturnType<typeof setInterval>[] = []
  const disposers: (() => void)[] = []
  const officialCheckedAt = new Map<string, number>()
  /** 官方源当前的终端（pid 根；官方 handle 没有 inspectForeground）。 */
  const officialRoots = new Map<string, { readonly pid: number; readonly cwd: string; readonly title: string }>()
  /** 终端最近一次活动时间（spawn / 前台组变化 / 官方源首次见到），决定快/慢轮询。 */
  const probeActivity = new Map<string, number>()
  let probeTimer: ReturnType<typeof setInterval> | undefined
  let lastProbeAt: number | undefined
  let probing = false
  /** 采集连续失败轮数；成功一轮归零。 */
  let probeFailures = 0

  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (probeTimer !== undefined) clearInterval(probeTimer)
    for (const timer of officialTimers) clearInterval(timer)
    for (const timer of tracked.values()) clearInterval(timer.timer)
    tracked.clear()
    officialRoots.clear()
    probeActivity.clear()
    if (ownsCollector) {
      try {
        collector.stop()
      } catch {
        // 采集器停不下来也不能影响插件卸载。
      }
    }
    for (const dispose of disposers) dispose()
  }

  /**
   * 用终端 cwd 读一次配置端口并入表（候选仍要过 TCP 验证）。
   *
   * @param terminalId - 终端 id。
   * @param cwd - 终端初始工作目录。
   * @param title - 终端标题。
   * @param lastConfigAt - 上次读取时间（去抖用；0 = 立即读）。
   * @param minIntervalMs - 两次读取的最小间隔（默认 1s；官方源轮询用更长的间隔）。
   * @returns 本次读取后应记录的时间。
   */
  const detectConfig = async (
    terminalId: string,
    cwd: string,
    title: string,
    lastConfigAt: number,
    minIntervalMs = CONFIG_MIN_INTERVAL_MS,
  ): Promise<number> => {
    if (stopped || cwd === '') return lastConfigAt
    const time = now()
    if (time - lastConfigAt < minIntervalMs) return lastConfigAt
    let hints: readonly ConfigPortHint[] = []
    try {
      hints = await configPorts(cwd)
    } catch {
      hints = []
    }
    const label = terminalLabel(cwd, title)
    for (const hint of hints) {
      await registry.assert(hint.port, {
        owner: 'terminal',
        label,
        source: 'project-config',
        terminalId,
      })
      if (stopped) break
    }
    return time
  }

  /**
   * 这一轮交给采集器的根：当前每个终端（pid + 已知前台进程组）。
   *
   * 官方源的 handle 没有 `inspectForeground`，只能给 pid（采集器会走全量
   * 监听表 + 进程树）；wrapped 路径有前台组，`lsof -g` 直接命中。
   */
  const probeTargets = (): ProbeTarget[] => {
    const targets: ProbeTarget[] = []
    for (const entry of tracked.values()) {
      if (!usablePid(entry.pid) && !usablePid(entry.lastForeground)) continue
      targets.push({
        root: {
          owner: 'terminal',
          id: entry.terminalId,
          ...(usablePid(entry.pid) ? { pid: entry.pid } : {}),
          ...(usablePid(entry.lastForeground) ? { pgid: entry.lastForeground } : {}),
        },
        label: terminalLabel(entry.cwd, entry.title),
      })
    }
    for (const [id, entry] of officialRoots) {
      if (!usablePid(entry.pid)) continue
      targets.push({ root: { owner: 'terminal', id, pid: entry.pid }, label: terminalLabel(entry.cwd, entry.title) })
    }
    return targets
  }

  /**
   * 记一轮采集失败；连到阈值才把归属判据标成降级（D12）。
   *
   * 只写能力位，不改快照顶层 `state`/`reason` —— 正常平台的偶发失败不弹黄条。
   */
  const noteProbeFailure = (): void => {
    probeFailures += 1
    if (probeFailures < PROBE_FAILURE_STREAK) return
    registry.setProcessAttribution('degraded', 'collector-failed')
  }

  /**
   * terminal-probe 一轮：终端 pid / 前台进程组 → 采集器 → 注册表。
   *
   * **只增不删**：没有可用 pid、采集器抛错、`ok:false` 都直接返回，表里上一份
   * 原样保留（D3/D15），端口真消失由 2s 存活复验收掉。文本来源
   * （`terminal-output`）与 probe 互不阻塞 —— probe 不可用时终端照旧靠输出扫描。
   */
  const probe = async (): Promise<void> => {
    if (stopped || probing) return
    const time = now()
    const active = [...probeActivity.values()].some((at) => time - at < probeWindowMs)
    const interval = probeIntervalMs(active, probeMs, probeSlowMs, collector.pollIntervalMs)
    if (lastProbeAt !== undefined && time - lastProbeAt < interval) return
    const targets = probeTargets()
    if (targets.length === 0) {
      // 有终端在跟、却一个可用 pid 都没有（远程 / E2B 的 -1）：归属判据关闭。
      if (tracked.size > 0 || officialRoots.size > 0) registry.setProcessAttribution('degraded', 'no-pid')
      return
    }
    lastProbeAt = time
    probing = true
    let result: PortCollectionResult
    try {
      result = await collector.collect(targets.map((target) => target.root))
    } catch (cause) {
      options.log.debug(`ports: terminal-probe failed: ${String(cause)}`)
      noteProbeFailure()
      return
    } finally {
      probing = false
    }
    if (stopped) return
    if (!result.ok) {
      // 采集失败不是空集：保留上一份，等存活复验决定去留。
      options.log.debug('ports: terminal-probe unavailable, keeping previous snapshot')
      noteProbeFailure()
      return
    }
    probeFailures = 0
    registry.setProcessAttribution('available')
    const labels = new Map(targets.map((target) => [target.root.id, target.label]))
    for (const port of result.ports) {
      if (port.owner !== 'terminal') continue
      const label = labels.get(port.rootId)
      if (label === undefined) continue
      try {
        await registry.assert(port.port, {
          owner: 'terminal',
          label,
          source: 'terminal-probe',
          terminalId: port.rootId,
        })
      } catch (cause) {
        options.log.debug(`ports: terminal-probe assert failed: ${String(cause)}`)
      }
      if (stopped) break
    }
  }

  probeTimer = setInterval(() => {
    void probe()
  }, probeMs)
  probeTimer.unref?.()

  /** 跟踪一个终端：每 500ms 看前台进程组变化，变化时开一个配置重读窗口。 */
  const track = (handle: TerminalHandleLike, spec: TerminalSpawnSpecLike): void => {
    const terminalId = `pty-${String(handle.pid)}`
    if (tracked.has(terminalId)) return
    const entry: TrackedTerminal = {
      terminalId,
      pid: handle.pid,
      cwd: spec.cwd,
      title: '',
      handle,
      lastConfigAt: 0,
      // 挂上就先开一个短窗口：用户往往马上敲第一条命令（`java -jar` 就在里面）。
      configUntil: now() + CONFIG_RETRY_WINDOW_MS,
      timer: setInterval(() => {
        void poll()
      }, pollMs),
    }
    entry.timer.unref?.()
    tracked.set(terminalId, entry)
    probeActivity.set(terminalId, now())

    // 挂上先读一次（配置里可能早就写着端口，进程也可能起得很快）。
    void (async () => {
      entry.lastConfigAt = await detectConfig(entry.terminalId, entry.cwd, entry.title, entry.lastConfigAt, 0)
    })()

    const poll = async (): Promise<void> => {
      if (stopped) return
      if (typeof entry.handle.inspectForeground === 'function') {
        let pgid: number | undefined
        try {
          pgid = (await entry.handle.inspectForeground())?.processGroupId
        } catch {
          pgid = undefined
        }
        if (pgid !== undefined && pgid !== entry.lastForeground) {
          // 前台组变了 = 用户敲了一条新命令（或命令结束回到 shell）：重开配置窗口并回到快轮询。
          entry.lastForeground = pgid
          entry.configUntil = now() + CONFIG_RETRY_WINDOW_MS
          probeActivity.set(entry.terminalId, now())
        }
      }
      if (now() < entry.configUntil) {
        entry.lastConfigAt = await detectConfig(entry.terminalId, entry.cwd, entry.title, entry.lastConfigAt)
      }
    }

    // handle 结束（终端退出）：停止轮询；端口交给存活复验收掉。
    void handle.done.then(
      () => {
        clearInterval(entry.timer)
        tracked.delete(terminalId)
        probeActivity.delete(terminalId)
      },
      () => {
        clearInterval(entry.timer)
        tracked.delete(terminalId)
        probeActivity.delete(terminalId)
      },
    )
  }

  // ① 官方源：轮询终端列表，cwd 可用时读配置。
  const official = probeOfficialLister(ctx.get('terminalController'))
  if (official !== undefined) {
    registry.setTerminalPid('official')
    const timer = setInterval(() => {
      void (async () => {
        if (stopped) return
        let entries: readonly OfficialTerminalEntry[] = []
        try {
          entries = await official()
        } catch {
          entries = []
        }
        const time = now()
        const seen = new Set<string>()
        for (const entry of entries) {
          const pid = entry.pid
          if (pid === undefined) continue
          const terminalId = entry.id ?? `pty-${String(pid)}`
          seen.add(terminalId)
          // 首次见到的终端算一次活动：先快轮询一阵，再降到稳态频率。
          if (!officialRoots.has(terminalId)) probeActivity.set(terminalId, time)
          officialRoots.set(terminalId, {
            pid,
            cwd: entry.cwd ?? '',
            title: entry.title ?? '',
          })
          const last = officialCheckedAt.get(terminalId) ?? 0
          if (time - last < OFFICIAL_CONFIG_INTERVAL_MS) continue
          officialCheckedAt.set(terminalId, time)
          await detectConfig(terminalId, entry.cwd ?? '', entry.title ?? '', 0, 0)
        }
        // 终端关了：移出 probe 根；表里的端口交给存活复验。
        for (const terminalId of [...officialRoots.keys()]) {
          if (seen.has(terminalId)) continue
          officialRoots.delete(terminalId)
          officialCheckedAt.delete(terminalId)
          probeActivity.delete(terminalId)
        }
      })()
    }, officialPollMs)
    timer.unref?.()
    officialTimers.push(timer)
    return { stop }
  }

  // ② wrapped：等 subprocess 服务可用。
  ctx.inject(['subprocess'], (scope) => {
    if (stopped) return () => undefined
    const runtime = scope.subprocess as unknown as TerminalRuntimeLike
    const result = wrapTerminalSpawn(runtime, (handle, spec) => {
      track(handle, spec)
    })
    if (result.ok) registry.setTerminalPid('wrapped')
    else registry.setTerminalPid(false, result.reason ?? 'terminal-pid-unavailable')
    disposers.push(result.dispose)
    return () => {
      result.dispose()
    }
  })
  // 服务缺席时 inject 回调永远不跑 → 停留在默认的 `terminal-pid-unavailable`。
  return { stop }
}
