/**
 * Run 注册表：管所有 run 实例，并把状态变化推给客户端。
 *
 * 单例挂在 `RunsService` 上。职责很窄：
 * - 分配 id（`run_<base36>`，满足 storageDomain 的 key 约束）
 * - 起停
 * - 给 `runs/watch` 流提供"有一帧了"的通知
 */
import type { Context } from '@deepseek-ai/cordis'
import type {
  RunLogChunk,
  RunMode,
  RunOrigin,
  RunRecord,
  RunsFrame,
  StartRunRequest,
  StopRunResult,
} from './contract.js'
import { DEFAULT_GRACE_MS, RunInstance, type RunInstanceOptions } from './instance.js'
import { RunQueue, type QueueEntry } from './orchestrator.js'
import { probeTcp } from './probe/tcp.js'
import { slotKeyOf } from './routing.js'
import { MAX_HISTORY, type RunStore } from './store.js'

/**
 * 批量启动的返回体。
 *
 * ⚠️ 它**不再进线上契约**：`runs/startBatch` 端点在扫描器退役时删掉了
 * （批量启动只服务旧的启动列表）。这个形状留给 `RunRegistry.startBatch`
 * 自己的签名与将来的编排入口，别让队列逻辑跟着端点一起消失。
 */
export interface StartBatchResult {
  /** 成功**入队**的条数（不是"已经起来了"的条数）。 */
  readonly queued: number
  /** 入队失败的原因（一行一条，给人看）。 */
  readonly refused: readonly string[]
  /** 入队后的 run 列表（此时多半还是 `queued`）。 */
  readonly runs: readonly RunRecord[]
}

/** 造 id 用的自增序号。 */
let counter = 0

/**
 * 队列非空时的重试间隔。
 *
 * ★ 为什么必须有这个心跳：`pump` 平时是靠**状态变化**驱动的，但有两类
 * "该发车了"是**没有状态变化**的：
 *
 * 1. **依赖等超时** —— 中间件一直不就绪，谁都不会变，没人叫 pump，
 *    应用就永远卡在"排队中"（这是实测踩到的）
 * 2. **中间件端口通了但它的 run 没报 running** —— 比如 compose 的日志
 *    里没有我们认得的就绪行，状态一直是 `starting`，但它监听的端口
 *    确实通了。`satisfiedLabels()` 会直接探端口，可同样没人叫它去探
 *
 * 只在有排队项时跑，队列空了就停。
 */
const PUMP_TICK_MS = 1000

/**
 * 造一个满足 `[a-zA-Z0-9_-]+` 的 id。
 * @param now - 当前时间戳。
 * @returns 形如 `run_m3k9x2_1` 的 id。
 */
export function makeRunId(now: number): string {
  counter += 1
  return `run_${now.toString(36)}_${counter.toString(36)}`
}

/** 启动一个 run 时要用的默认值（来自插件配置）。 */
export interface RunDefaults {
  readonly logMaxBytes: number
  readonly logSpillBytes: number
  readonly graceMs: number
  /** 同时**启动**的 run 上限（≤0 = 不限）。 */
  readonly maxConcurrentRuns: number
  /** 等中间件就绪的上限；超时就先起，挂一句 note。 */
  readonly middlewareReadyMs: number
}

/** 注册表。 */
export class RunRegistry {
  private readonly instances = new Map<string, RunInstance>()
  private readonly listeners = new Set<() => void>()
  /** 已经推送过、不需要再推的日志游标由实例自己维护，这里只管"有新东西"。 */
  private store: RunStore | undefined
  /** 订阅"有变化"。 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) listener()
  }

  /**
   * 当前**活着**的 run 记录。
   *
   * 端口注册表的 run 桥接会在每次变化时取它（见 `ports/registry.ts` 的
   * `syncRuns`）：只给活着的，run 停掉后对应端口会从注册表移除。
   * @returns 活着的记录（顺序 = 内部实例顺序）。
   */
  liveRecords(): RunRecord[] {
    const live: RunRecord[] = []
    for (const instance of this.instances.values()) {
      if (instance.live) live.push(instance.snapshot())
    }
    return live
  }

  /** 接上存储（可能没有）。 */
  attachStore(store: RunStore | undefined): void {
    this.store = store
    if (store === undefined) return
    // 把上次留下的记录读回来（reviveRecord 已经把"宿主被杀"的记录降级了）
    for (const record of store.load()) {
      if (this.instances.has(record.id)) continue
      // 只作为历史展示，不重建实例 —— 进程早就没了
      this.history.set(record.id, record)
    }
    void this.prune()
    this.notify()
  }

  /** 历史记录（上次宿主运行时留下的，进程已经不在了）。 */
  private readonly history = new Map<string, RunRecord>()

  /** 批量启动的调度队列。 */
  private readonly queue = new RunQueue()
  /** 某条 run 从什么时候开始在等依赖（用来判超时）。 */
  private readonly blockedSince = new Map<string, number>()
  /** 依赖等超时、被强制放行的 id → 要挂的说明。 */
  private readonly forced = new Map<string, string>()
  /** 防止 pump 重入（它自己会触发状态变化，状态变化又会叫它）。 */
  private pumping = false
  /**
   * 最近一次调用带进来的上下文与默认值。
   *
   * `onChange` 回调里没有它们，但 pump 需要（要探端口、要知道并发上限）。
   * 起过一次 run 之后就一直有效。
   */
  private lastCtx: Context | undefined
  private defaults: RunDefaults | undefined
  /** 队列非空时的重试心跳（见 {@link PUMP_TICK_MS}）。 */
  private pumpTimer: ReturnType<typeof setInterval> | undefined

  /** 当前全部 run（活的 + 历史的），按开始时间倒序。 */
  list(): RunRecord[] {
    const live = [...this.instances.values()].map((instance) => instance.snapshot())
    const seen = new Set(live.map((record) => record.id))
    const past = [...this.history.values()].filter((record) => !seen.has(record.id))
    return [...live, ...past].sort((a, b) => b.startedAt - a.startedAt)
  }

  /** 取一条。 */
  get(id: string): RunInstance | undefined {
    return this.instances.get(id)
  }

  /**
   * 给一条 run 补上来源（ADR-0006）。
   *
   * 为什么在注册表上而不是只在构造参数里：`via: 'java'` 的启动要经过语言插件的
   * dev loop，实例先被造出来，来源只能事后补。写在实例上会触发它的 onChange →
   * 落盘 + `runs/live` 推一帧（指纹里带了 origin）。
   *
   * @param id - 运行实例 id。
   * @param origin - 来源。
   * @returns 更新后的快照；实例不存在 / 已有来源时为 undefined。
   */
  setOrigin(id: string, origin: RunOrigin): RunRecord | undefined {
    const instance = this.instances.get(id)
    if (instance === undefined) return undefined
    return instance.setOrigin(origin) ? instance.snapshot() : undefined
  }

  /**
   * 给一条 run 补上**落盘启动模式**（票 05：只有 `run` / `debug`）。
   *
   * 与 {@link setOrigin} 同一个理由：dev loop 造实例时还拿不到 `launchRun` 的
   * 请求模式，只能事后补（请求里的 `dev` 不会落成记录模式 —— 热更新由 `dev`
   * 状态表达）。补写会触发 onChange → 落盘 + `runs/live` 推一帧
   * （指纹里带了 mode）。
   *
   * @param id - 运行实例 id。
   * @param mode - 落盘启动模式。
   * @returns 更新后的快照；实例不存在 / 已经是这个模式时为 undefined。
   */
  setMode(id: string, mode: RunMode): RunRecord | undefined {
    const instance = this.instances.get(id)
    if (instance === undefined) return undefined
    return instance.setMode(mode) ? instance.snapshot() : undefined
  }

  /**
   * 摘掉一条 run 上的热更新状态（票 08：`runs/devDetach` 之后清 `RunRecord.dev`）。
   *
   * 和 `setMode` / `setOrigin` 同一套路：改实例会触发 onChange → 落盘 +
   * `runs/live` 推一帧，客户端立刻看到「热更新 OFF」。
   *
   * ★ 票 09 收口：历史记录（宿主重启后读回来的）也要能清。会话重建判定发现
   * 盘上的热更新状态已经对不上活着的进程时，走这里把记录改干净并写回盘 ——
   * 否则下次启动又会拿同一份假状态来判一遍。
   *
   * @param id - 运行实例 id。
   * @returns 更新后的快照；实例不存在 / 记录本来就干净时为 undefined。
   */
  clearDev(id: string): RunRecord | undefined {
    const instance = this.instances.get(id)
    if (instance !== undefined) {
      return instance.clearDev() ? instance.snapshot() : undefined
    }
    const past = this.history.get(id)
    if (past?.dev === undefined) return undefined
    const { dev: _dev, ...rest } = past
    this.history.set(id, rest)
    this.persist(rest)
    this.notify()
    return rest
  }

  /**
   * 把一条**进程仍活着**的历史记录接管成活的 run（宿主重启后的会话重建，票 09）。
   *
   * 为什么必须接管：`RunRecord.dev` 只描述「开过热更新」，而重新 attach 需要一条
   * 活的 run —— `devAttach` 按 runId 找 `RunInstance`，历史记录没有实例、`live`
   * 是 false，状态条连试都试不了。接管后记录状态拉回 `running`（进程确实在跑），
   * 后续停止（按 pid 发信号）/ 补 dev 状态 / 推 `runs/live` 都走既有路径。
   *
   * 只在重启判定（`recovery.ts`）确认进程还活着时调用；不 spawn、不碰进程。
   *
   * @param record - 盘上读回来的记录。
   * @param defaults - 插件配置的默认值（日志窗口 / 宽限）。
   * @param ctx - 上下文（停止接管进程时用）。
   * @returns 接管出来的实例；已经不是历史记录 / 已存在实例时返回已有实例或 undefined。
   */
  revive(record: RunRecord, defaults: RunDefaults, ctx: Context): RunInstance | undefined {
    const existing = this.instances.get(record.id)
    if (existing !== undefined) return existing
    if (!this.history.has(record.id)) return undefined
    this.lastCtx = ctx
    this.defaults = defaults
    const options: RunInstanceOptions = {
      label: record.label,
      kind: record.kind,
      mode: record.mode,
      module: record.module,
      ...(record.entryPoint === undefined ? {} : { entryPoint: record.entryPoint }),
      argv: record.argv,
      ...(record.command === undefined ? {} : { command: record.command }),
      ...(record.terminal === undefined ? {} : { terminal: record.terminal }),
      ...(record.configId === undefined ? {} : { configId: record.configId }),
      ...(record.origin === undefined ? {} : { origin: record.origin }),
      cwd: record.cwd,
      ...(record.expectedPort === undefined ? {} : { expectedPort: record.expectedPort }),
      ...(record.portHint === undefined ? {} : { portHint: record.portHint }),
      ...(record.dev === undefined ? {} : { dev: record.dev }),
      ...(record.initialLog === undefined ? {} : { initialLog: record.initialLog }),
      logMaxBytes: defaults.logMaxBytes,
      logSpillBytes: defaults.logSpillBytes,
      graceMs: defaults.graceMs > 0 ? defaults.graceMs : DEFAULT_GRACE_MS,
      adopted: record,
    }
    const instance = new RunInstance(record.id, options)
    this.instances.set(record.id, instance)
    this.history.delete(record.id)
    instance.onChange(() => {
      this.persist(instance.snapshot())
      this.notify()
    })
    // 接管本身就要落一次盘：盘上记录的 status 从 stopped 变回 running，自洽。
    this.persist(instance.snapshot())
    this.notify()
    return instance
  }

  /**
   * 读一条 run 的日志增量（阶段 6 的 `run_logs` 工具在用）。
   *
   * 和 `frame()` 是同一套游标语义：调用方自己拿着 `cursor`，
   * 所以 Agent 反复读不会把日志"读走"，面板上照样看得见。
   *
   * 已经结束的 run 只在 `history` 里、没有实例了，这里返回空增量 ——
   * 但**游标原样带回**，这样调用方不会以为"游标被重置了"而重头读。
   * @param id - run id。
   * @param cursor - 上次读到的位置；首次传 0。
   * @returns 日志增量；这条 run 不在内存里时是空的。
   */
  readLogs(id: string, cursor: number): RunLogChunk {
    const instance = this.instances.get(id)
    if (instance === undefined) {
      const past = this.history.get(id)
      return {
        id,
        cursor,
        text: '',
        lossy: false,
        ...(past?.logSpillPath === undefined ? {} : { spillPath: past.logSpillPath }),
      }
    }
    return instance.readLogs(cursor)
  }

  /**
   * 这一轮要推给某个订阅者的帧。
   *
   * ★ `cursors` 是**这个订阅者自己**的游标表，会被就地更新。日志因此是
   * "按游标读"而不是"读走就删" —— 两个页签同时看同一条 run 时各自拿全量。
   * @param cursors - 订阅者的 id→游标 表。
   * @returns 一帧。
   */
  frame(cursors: Map<string, number>): RunsFrame {
    const logs: RunLogChunk[] = []
    for (const instance of this.instances.values()) {
      const id = instance.record.id
      const cursor = cursors.get(id) ?? 0
      if (instance.logCursor === cursor) continue
      const chunk = instance.readLogs(cursor)
      cursors.set(id, chunk.cursor)
      logs.push(chunk)
    }
    return { runs: this.list(), logs }
  }

  /**
   * 启动一个 run。
   * @param ctx - 上下文。
   * @param request - 启动参数（来自运行配置 / Maven 工具窗）。
   * @param defaults - 配置里的默认值。
   * @returns 结果。
   */
  start(
    ctx: Context,
    request: StartRunRequest,
    defaults: RunDefaults,
  ): { ok: boolean; reason?: string; run?: RunRecord } {
    const refusal = this.refuse(request)
    if (refusal !== undefined) return refusal
    this.lastCtx = ctx
    this.defaults = defaults
    const instance = this.spawn(request, defaults)
    instance.start(ctx)
    this.persist(instance.snapshot())
    void this.prune()
    this.notify()
    return { ok: true, run: instance.snapshot() }
  }

  /**
   * 启动一个 run（**同槽位先停旧实例**，票 06 的槽位复用）。
   *
   * 和 {@link start} 的唯一区别：启动前先找**同一槽位**还活着的实例（同运行配置
   * `config:<id>`，或同一 `kind:module:entryPoint` 联合键）并停掉它。
   *
   * ## 为什么在宿主侧做
   *
   * 「同一配置再启动 = 还是那个窗，但日志全新」要求旧进程**先退出**：客户端先停
   * 再起也能做到，但启动入口不止一个（运行页 / gutter / 服务窗 / Maven 工具窗 /
   * AI），每个入口各写一遍「先查同槽位、再等它退出」必然漏。宿主是唯一知道全部
   * 活实例的地方，也是 `refuse()` 的所在地，所以复用语义收在这里。
   *
   * 必须是 **async**：`stop()` 要等进程真的退出（宽限期 + kill），否则新旧两个
   * Spring Boot 会抢同一个端口。`start()` 保持同步（终端 `exec` 等路径依赖它）。
   *
   * 停止失败（旧实例其实已经停了）不阻断启动：`stop()` 的失败原因只是"它早就停了"，
   * 继续 spawn 新实例才是用户要的。
   *
   * @param ctx - 上下文。
   * @param request - 启动参数。
   * @param defaults - 配置默认值。
   * @returns 启动结果（新实例；旧实例若曾存在已被停掉）。
   */
  async startReplacing(
    ctx: Context,
    request: StartRunRequest,
    defaults: RunDefaults,
  ): Promise<{ ok: boolean; reason?: string; run?: RunRecord }> {
    this.lastCtx = ctx
    this.defaults = defaults
    const slotKey = slotKeyOf(request)
    const previous = [...this.instances.values()].find(
      (instance) =>
        (instance.live || instance.record.status === 'queued') && slotKeyOf(instance.record) === slotKey,
    )
    if (previous !== undefined) {
      await this.stop(ctx, previous.record.id)
    }
    return this.start(ctx, request, defaults)
  }

  /**
   * 批量启动。
   *
   * 和逐条 `start()` 的区别只有两点：**排队**（并发上限）和**等依赖**。
   * 入队之后立刻返回，真正的启动由 {@link pump} 异步推进 —— 所以返回体里
   * 的 `runs` 多半还是 `queued`，客户端靠 `runs/watch` 流看后续。
   * @param ctx - 上下文。
   * @param requests - 要起的 run（客户端已经把中间件排在前面了）。
   * @param defaults - 配置默认值。
   * @returns 入队结果。
   */
  startBatch(ctx: Context, requests: readonly StartRunRequest[], defaults: RunDefaults): StartBatchResult {
    this.lastCtx = ctx
    this.defaults = defaults
    const runs: RunRecord[] = []
    const refused: string[] = []

    for (const request of requests) {
      const refusal = this.refuse(request)
      if (refusal !== undefined) {
        refused.push(refusal.reason ?? request.label)
        continue
      }
      const instance = this.spawn(request, defaults)
      const dependsOn = request.dependsOn ?? []
      this.queue.enqueue({
        id: instance.record.id,
        label: request.label,
        dependsOn,
        ...(request.expectedPort === undefined ? {} : { expectedPort: request.expectedPort }),
      })
      // ★ 必须显式压成 `queued`：`spawn()` 造出来的实例默认是 `starting`，
      //   不压的话它会**显示成"启动中"**，而进程其实还没 spawn ——
      //   用户看到的是一条假装在启动的卡片，排队信息也无从显示
      instance.markQueued(this.queue.positionOf(instance.record.id) ?? 0, dependsOn)
      runs.push(instance.snapshot())
    }

    this.refreshQueuePositions()
    this.persistAll()
    this.notify()
    void this.pump(ctx)
    return { queued: runs.length, refused, runs }
  }

  /**
   * 能不能起这条。
   * @param request - 启动请求。
   * @returns 不能起时返回原因；能起返回 undefined。
   */
  private refuse(request: StartRunRequest): { ok: false; reason: string; run?: RunRecord } | undefined {
    if (request.argv.length === 0) return { ok: false, reason: 'the command is empty' }
    // 同一个 label 已经在跑/排队就不重复起 —— 两个 Spring Boot 抢同一个端口，
    // 第二个只会以 "Port already in use" 失败
    const duplicate = [...this.instances.values()].find(
      (instance) =>
        (instance.live || instance.record.status === 'queued') &&
        instance.record.module === request.module &&
        instance.record.entryPoint === request.entryPoint &&
        instance.record.label === request.label,
    )
    if (duplicate !== undefined) {
      return { ok: false, reason: `${request.label} is already running (${duplicate.record.id})`, run: duplicate.snapshot() }
    }
    return undefined
  }

  /**
   * 造实例并挂上监听（**不启动**）。
   * @param request - 启动请求。
   * @param defaults - 配置默认值。
   * @returns 新实例。
   */
  private spawn(request: StartRunRequest, defaults: RunDefaults): RunInstance {
    const options: RunInstanceOptions = {
      label: request.label,
      kind: request.kind,
      module: request.module,
      ...(request.entryPoint === undefined ? {} : { entryPoint: request.entryPoint }),
      argv: request.argv,
      ...(request.command === undefined ? {} : { command: request.command }),
      ...(request.terminal === undefined ? {} : { terminal: request.terminal }),
      ...(request.configId === undefined ? {} : { configId: request.configId }),
      ...(request.origin === undefined ? {} : { origin: request.origin }),
      ...(request.mode === undefined ? {} : { mode: request.mode }),
      // cwd 是相对工作区根的，这里换成绝对路径
      cwd: request.cwd,
      ...(request.expectedPort === undefined ? {} : { expectedPort: request.expectedPort }),
      ...(request.portHint === undefined ? {} : { portHint: request.portHint }),
      ...(request.raw === undefined ? {} : { raw: request.raw }),
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.dev === undefined ? {} : { dev: request.dev }),
      // 票 04：启动前编译块（语言插件算好的），实例构造时种进日志开头。
      ...(request.initialLog === undefined ? {} : { initialLog: request.initialLog }),
      logMaxBytes: defaults.logMaxBytes,
      logSpillBytes: defaults.logSpillBytes,
      graceMs: defaults.graceMs > 0 ? defaults.graceMs : DEFAULT_GRACE_MS,
    }
    const instance = new RunInstance(makeRunId(Date.now()), options)
    this.instances.set(instance.record.id, instance)
    instance.onChange(() => {
      this.persist(instance.snapshot())
      this.notify()
      // 状态变了就可能有人能发车了（依赖满足 / 槽位让出）
      void this.pump(this.lastCtx)
    })
    return instance
  }

  /**
   * 推进队列：把能起的都起掉。
   *
   * 可重入安全：它自己会引发状态变化，状态变化又会叫它，所以用 `pumping` 挡住。
   * @param ctx - 上下文。
   * @returns 完成信号。
   */
  private async pump(ctx: Context | undefined): Promise<void> {
    if (ctx === undefined || this.pumping) return
    this.pumping = true
    try {
      const max = this.defaults?.maxConcurrentRuns ?? 0
      // 先把这一轮"哪些中间件已经就绪"算出来（要探端口，所以是异步的）
      const satisfied = await this.satisfiedLabels(ctx)
      this.markBlocked(satisfied)
      this.refreshQueuePositions(satisfied)

      for (;;) {
        const entry = this.queue.takeNext(max, (candidate) => this.dispatchable(candidate, satisfied))
        if (entry === undefined) break
        const instance = this.instances.get(entry.id)
        if (instance === undefined) {
          this.queue.release(entry.id)
          continue
        }
        const note = this.forced.get(entry.id)
        if (note !== undefined) instance.setNote(note)
        this.forced.delete(entry.id)
        this.blockedSince.delete(entry.id)
        // ★ 必须带上 satisfied：不传的话默认是空集合，会把**所有人**都标成
        //   "还在等" —— 于是排队纯粹因为并发上限的 run 也会显示"等 redis 就绪"，
        //   而 redis 明明已经好了（实测踩到）
        this.refreshQueuePositions(satisfied)
        this.notify()
        void this.dispatch(ctx, instance, entry)
      }
      this.refreshQueuePositions(satisfied)
    } finally {
      this.pumping = false
      this.syncPumpTimer()
    }
  }

  /** 队列非空就开着心跳，空了就关掉。 */
  private syncPumpTimer(): void {
    const wanted = this.queue.queuedCount > 0
    if (wanted && this.pumpTimer === undefined) {
      this.pumpTimer = setInterval(() => void this.pump(this.lastCtx), PUMP_TICK_MS)
      return
    }
    if (!wanted && this.pumpTimer !== undefined) {
      clearInterval(this.pumpTimer)
      this.pumpTimer = undefined
    }
  }

  /**
   * 发车一条，等它落定，然后让出槽位。
   * @param ctx - 上下文。
   * @param instance - 实例。
   * @param entry - 队列项（用来释放槽位）。
   * @returns 完成信号。
   */
  private async dispatch(ctx: Context, instance: RunInstance, entry: QueueEntry): Promise<void> {
    const settled = new Promise<void>((resolve) => {
      instance.onSettle(resolve)
    })
    instance.start(ctx)
    this.persist(instance.snapshot())
    await settled
    this.queue.release(entry.id)
    void this.pump(ctx)
  }

  /**
   * 这一轮里哪些 label 算"已就绪"。
   *
   * 两条路：
   * 1. 有一条同名的 run 已经 `running` —— 我们自己在管的中间件
   * 2. 直接探它的端口通不通 —— 覆盖"中间件不是我们起的"（用户自己
   *    `docker compose up` 过、上次忘了关、别人机器上共享的）
   * @param ctx - 上下文。
   * @returns 已就绪的 label 集合。
   */
  private async satisfiedLabels(ctx: Context): Promise<Set<string>> {
    const wanted = new Set<string>()
    for (const entry of this.queue.pendingEntries()) {
      for (const label of entry.dependsOn) wanted.add(label)
    }
    const satisfied = new Set<string>()
    for (const label of wanted) {
      const running = [...this.instances.values()].find(
        (instance) => instance.record.label === label && instance.record.status === 'running',
      )
      if (running !== undefined) {
        satisfied.add(label)
        continue
      }
      const port = this.portOfLabel(label)
      if (port !== undefined && (await probeTcp(ctx, port).catch(() => false))) satisfied.add(label)
    }
    return satisfied
  }

  /**
   * 找一个 label 对应的宿主机端口（队列里问，再问在跑的实例）。
   * @param label - 中间件的 label。
   * @returns 端口；不知道就是 undefined。
   */
  private portOfLabel(label: string): number | undefined {
    for (const entry of this.queue.pendingEntries()) {
      if (entry.label === label && entry.expectedPort !== undefined) return entry.expectedPort
    }
    for (const instance of this.instances.values()) {
      if (instance.record.label !== label) continue
      const confirmed = instance.record.ports[0]?.port
      if (confirmed !== undefined) return confirmed
      if (instance.record.expectedPort !== undefined) return instance.record.expectedPort
    }
    return undefined
  }

  /**
   * 这条现在能发车吗。
   * @param entry - 队列项。
   * @param satisfied - 已就绪的 label 集合。
   * @returns 能发车吗。
   */
  private dispatchable(entry: QueueEntry, satisfied: Set<string>): boolean {
    if (this.forced.has(entry.id)) return true
    return entry.dependsOn.every((label) => satisfied.has(label))
  }

  /**
   * 记录"谁从什么时候开始在等依赖"，并给等太久的放行。
   *
   * **为什么要有超时**：中间件可能因为镜像拉不下来、端口被占、配置写错而
   * 永远不就绪。一直等下去的话，用户看到的是"排队中"卡死，而且**看不出
   * 是在等什么**。超时后照常起，但挂一句 note 说清楚。
   * @param satisfied - 这一轮已就绪的 label 集合。
   */
  private markBlocked(satisfied: Set<string>): void {
    const limit = this.defaults?.middlewareReadyMs ?? 60_000
    const pending = new Set(this.queue.pendingEntries().map((entry) => entry.id))
    for (const id of [...this.blockedSince.keys()]) {
      if (!pending.has(id)) this.blockedSince.delete(id)
    }
    for (const entry of this.queue.pendingEntries()) {
      const missing = entry.dependsOn.filter((label) => !satisfied.has(label))
      if (missing.length === 0) {
        this.blockedSince.delete(entry.id)
        continue
      }
      const since = this.blockedSince.get(entry.id)
      if (since === undefined) {
        this.blockedSince.set(entry.id, Date.now())
        continue
      }
      if (limit > 0 && Date.now() - since >= limit) {
        this.forced.set(entry.id, `timed out waiting ${String(Math.round(limit / 1000))}s for ${missing.join(', ')} to become ready; started anyway`)
      }
    }
  }

  /**
   * 把队列位置与"还在等谁"刷到实例上。
   * @param satisfied - 这一轮已就绪的 label 集合（省略时按"全都还在等"算）。
   */
  private refreshQueuePositions(satisfied: ReadonlySet<string> = new Set()): void {
    for (const entry of this.queue.pendingEntries()) {
      const instance = this.instances.get(entry.id)
      if (instance === undefined) continue
      const position = this.queue.positionOf(entry.id) ?? 0
      instance.updateQueue(position, entry.dependsOn.filter((label) => !satisfied.has(label)))
    }
  }

  /** 把当前所有实例落一次盘（批量入队后用）。 */
  private persistAll(): void {
    for (const instance of this.instances.values()) this.persist(instance.snapshot())
  }

  /**
   * 停止一个 run。
   * @param ctx - 上下文。
   * @param id - run id。
   * @returns 结果。
   */
  async stop(ctx: Context, id: string): Promise<StopRunResult> {
    const instance = this.instances.get(id)
    if (instance === undefined) return { ok: false, reason: `No such run: ${id}` }
    // 还在排队的：进程都没起，摘出队列就行 —— 不能回一句"它已经停了"，
    // 用户明明看到它在列表里排着
    if (instance.record.status === 'queued') {
      this.queue.remove(id)
      this.blockedSince.delete(id)
      this.forced.delete(id)
      instance.cancelQueued()
      this.refreshQueuePositions()
      this.persist(instance.snapshot())
      this.notify()
      return { ok: true, reason: 'It was queued and has been cancelled', run: instance.snapshot() }
    }
    if (!instance.live) return { ok: false, reason: 'It had already stopped', run: instance.snapshot() }
    const clean = await instance.stop(ctx)
    const record = instance.snapshot()
    this.persist(record)
    this.notify()
    return clean ? { ok: true, run: record } : { ok: true, reason: 'The process did not exit within the grace period and was killed', run: record }
  }

  /** 停止所有 run（插件卸载时用）。 */
  async stopAll(ctx: Context): Promise<void> {
    if (this.pumpTimer !== undefined) {
      clearInterval(this.pumpTimer)
      this.pumpTimer = undefined
    }
    // 排队的先摘掉：它们没有进程可停，但状态要落定，否则会留在"排队中"
    for (const entry of this.queue.clear()) {
      this.instances.get(entry.id)?.cancelQueued()
    }
    this.blockedSince.clear()
    this.forced.clear()
    await Promise.all([...this.instances.values()].map((instance) => instance.stop(ctx).catch(() => false)))
  }

  /** 写一条到存储（尽力而为）。 */
  private persist(record: RunRecord): void {
    void this.store?.save(record).catch(() => undefined)
  }

  /**
   * 把历史记录裁到 {@link MAX_HISTORY} 条。
   *
   * 只裁**不在跑**的那些：正在运行的记录无论在列表里排多靠后都不能删。
   * @returns 完成信号。
   */
  private async prune(): Promise<void> {
    const store = this.store
    if (store === undefined) return
    const live = new Set([...this.instances.values()].filter((i) => i.live).map((i) => i.record.id))
    const stale = [...this.history.values()]
      .filter((record) => !live.has(record.id))
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(MAX_HISTORY)
    for (const record of stale) {
      this.history.delete(record.id)
      await store.remove(record.id).catch(() => undefined)
    }
  }
}
