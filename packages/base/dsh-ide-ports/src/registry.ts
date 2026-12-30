/**
 * 端口注册表：**进程内唯一真相**（契约 §3 / §5）。
 *
 * ## 三条不能破的规矩
 *
 * 1. **注册 ≠ 事实**：任何来源给的都只是候选，必须 `node:net` 实测连得上才入表；
 * 2. **只写 `listening`**：绝不写入"预计"的端口（那会给还不存在的服务建转发规则）；
 * 3. **`revision` 只增**：客户端靠它判重 / 跳号重拉全量。
 *
 * ## verifiedAt 与 revision 的区别（这是个坑）
 *
 * 存活复验每 2 秒跑一次，每次成功都会刷新 `verifiedAt`。如果把它也算"变更"，
 * revision 就会每 2 秒 +1，客户端一直以为数据在变 —— 所以 revision 只在
 * **端口集合或可见字段**变化时递增，`verifiedAt` 只更新不提版本。
 *
 * ## 为什么失败 2 次才移除
 *
 * 服务重启的窗口里 socket 会短暂消失（`Ctrl+C` 后 `pnpm dev` 重跑），
 * 一次没连上就删会让客户端把规则收掉再建一遍。连续 2 次（约 2s）才认定停了。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import type {
  PortMeta,
  PortsCapabilities,
  PortsEvent,
  PortsSnapshot,
  PortSource,
  ProcessAttributionCapability,
  ProcessAttributionReason,
  ReasonCode,
  RegistryPort,
  TerminalPidCapability,
} from './types.js'
import { parseCommandLinePorts } from './config-detect.js'
import {
  LIVENESS_INTERVAL_MS,
  LIVENESS_MAX_FAILURES,
  PORT_LIMIT,
  PORTS_SCHEMA_VERSION,
  VERIFY_TIMEOUT_MS,
} from './types.js'

/** 一次 TCP 验证的结果：连得上时返回实际连通的地址。 */
export type PortVerifier = (port: number) => Promise<string | undefined>

/** 判定"同一份元信息"（相同就不用重写条目，避免无意义的 revision 抖动）。 */
function sameMeta(a: RegistryPort, b: PortMeta): boolean {
  return (
    a.owner === b.owner &&
    a.label === b.label &&
    a.source === b.source &&
    a.runId === b.runId &&
    a.terminalId === b.terminalId &&
    a.pid === b.pid
  )
}

/**
 * 同一端口的来源可信度（契约 §4）：归属事实 > 运行面板 > 日志 > 终端输出 > 命令行 > 配置。
 *
 * 只允许**升级**：已经入表的端口，低或同优先级来源不能改写它的元信息，
 * 否则多个来源会每轮互相覆盖，客户端看到的 `revision` 一直抖。
 */
const SOURCE_PRIORITY: Readonly<Record<PortSource, number>> = {
  'run-probe': 6,
  'terminal-probe': 6,
  'run-port': 5,
  'run-log': 4,
  'terminal-output': 3,
  'command-line': 2,
  'project-config': 1,
}

/**
 * 新来源是否比当前来源更可信。
 *
 * @param current - 表里已有的来源。
 * @param incoming - 这次要写入的来源。
 * @returns 严格更高时为 true（同级不算升级）。
 */
function isUpgrade(current: PortSource, incoming: PortSource): boolean {
  return SOURCE_PRIORITY[incoming] > SOURCE_PRIORITY[current]
}

/** 往一轮同步的期望表里放候选：同端口只留最可信的，同级先入为主。 */
function offerDesired(desired: Map<number, PortMeta>, port: number, meta: PortMeta): void {
  const current = desired.get(port)
  if (current !== undefined && !isUpgrade(current.source, meta.source)) return
  desired.set(port, meta)
}

/**
 * 往一个地址上连一下（纯连接，不发数据）。
 *
 * @param host - `127.0.0.1` 或 `::1`。
 * @param port - 端口。
 * @param timeoutMs - 超时。
 * @returns 连上了为 true。
 */
function tryConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    const socket = connect({ host, port })
    socket.setTimeout(timeoutMs, () => {
      finish(false)
    })
    socket.once('connect', () => {
      finish(true)
    })
    socket.once('error', () => {
      finish(false)
    })
  })
}

/**
 * 实测一个端口有没有人监听（契约：先试 `127.0.0.1`、再试 `::1`，各 300ms）。
 *
 * 返回**实际连通的地址** —— 客户端转发规则要连的就是它。两个都不通时 undefined。
 *
 * @param port - 端口。
 * @param timeoutMs - 单次连接超时。
 * @returns `'127.0.0.1'` / `'::1'` / `undefined`。
 */
export async function verifyListeningPort(port: number, timeoutMs = VERIFY_TIMEOUT_MS): Promise<string | undefined> {
  if (await tryConnect('127.0.0.1', port, timeoutMs)) return '127.0.0.1'
  if (await tryConnect('::1', port, timeoutMs)) return '::1'
  return undefined
}

/**
 * 读本插件自己的版本号（快照里给客户端做兼容判断）。
 *
 * 本文件编译到 `lib/registry.js`，所以往上**一级**（`../`）就是包根。
 * 打包布局变了也只是降级成 `0.0.0`，不影响功能。
 * @returns 版本号。
 */
export function readPluginVersion(): string {
  try {
    const text = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const manifest = JSON.parse(text) as { version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** 注册表构造选项（测试全部可注入）。 */
export interface PortsRegistryOptions {
  /** 时间源；默认 `Date.now`。 */
  readonly now?: () => number
  /** TCP 验证实现；默认 {@link verifyListeningPort}。 */
  readonly verify?: PortVerifier
  readonly instanceId?: string
  readonly pid?: number
  readonly pluginVersion?: string
  /** 存活复验间隔。 */
  readonly livenessMs?: number
  readonly log?: { debug(message: string): void }
}

/** run 面板送进来的最小记录形状（结构化，避免和 contract.ts 绑死）。 */
export interface RunLike {
  readonly id: string
  readonly label: string
  readonly expectedPort?: number
  /** 启动 argv（原样，不含 pid 壳）；用来认 `--port` / `-Dserver.port` 这类显式端口。 */
  readonly argv?: readonly string[]
  readonly ports?: readonly { readonly port: number; readonly source: string }[]
}

/** 端口注册表。 */
export class PortsRegistry {
  readonly instanceId: string
  readonly pid: number
  readonly startedAt: string
  readonly pluginVersion: string

  private readonly options: Required<Pick<PortsRegistryOptions, 'now' | 'verify' | 'livenessMs'>> & PortsRegistryOptions
  private readonly ports = new Map<number, RegistryPort>()
  /** 连续验证失败次数（键 = 端口）。 */
  private readonly failures = new Map<number, number>()
  private readonly listeners = new Set<(event: PortsEvent) => void>()
  private revisionValue = 0
  private updatedAtValue: number
  private terminalPid: TerminalPidCapability = false
  private terminalPidReason: ReasonCode | null = null
  private processAttribution: ProcessAttributionCapability = 'unknown'
  private processAttributionReason: ProcessAttributionReason | null = null
  private webServerAvailable = false
  private livenessTimer: ReturnType<typeof setInterval> | undefined
  /** run 桥接的合并状态（见 syncRuns）。 */
  private pendingRuns: readonly RunLike[] | undefined
  private syncingRuns = false

  /**
   * @param options - 可注入的时间/验证/日志。
   */
  constructor(options: PortsRegistryOptions = {}) {
    this.options = {
      now: options.now ?? Date.now,
      verify: options.verify ?? verifyListeningPort,
      livenessMs: options.livenessMs ?? LIVENESS_INTERVAL_MS,
      ...options,
    }
    this.instanceId = options.instanceId ?? randomUUID()
    this.pid = options.pid ?? process.pid
    this.startedAt = new Date(this.options.now()).toISOString()
    this.pluginVersion = options.pluginVersion ?? readPluginVersion()
    this.updatedAtValue = this.options.now()
  }

  /** 当前 revision。 */
  get revision(): number {
    return this.revisionValue
  }

  /** 当前表里的端口数（测试用）。 */
  get size(): number {
    return this.ports.size
  }

  /** 当前能力位（只读快照用）。 */
  get capabilities(): PortsCapabilities {
    return {
      terminalPid: this.terminalPid,
      terminalPidReason: this.terminalPidReason,
      outputScan: this.webServerAvailable,
      projectConfig: true,
      processAttribution: this.processAttribution,
      processAttributionReason: this.processAttributionReason,
    }
  }

  /** 机器可读的降级原因（契约 §6 的优先级）。 */
  get reason(): ReasonCode | null {
    if (this.terminalPidReason !== null) return this.terminalPidReason
    if (!this.webServerAvailable) return 'web-server-unavailable'
    return null
  }

  /** 完整快照（契约 §3）。 */
  snapshot(): PortsSnapshot {
    const ports = [...this.ports.values()].sort((a, b) => a.port - b.port)
    return {
      schemaVersion: PORTS_SCHEMA_VERSION,
      instanceId: this.instanceId,
      pid: this.pid,
      startedAt: this.startedAt,
      pluginVersion: this.pluginVersion,
      revision: this.revisionValue,
      updatedAt: this.updatedAtValue,
      state: this.reason === null ? 'ready' : 'degraded',
      reason: this.reason,
      capabilities: this.capabilities,
      ports,
    }
  }

  /** 订阅变更（SSE 与测试共用）。 */
  subscribe(listener: (event: PortsEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 开始存活复验（幂等）。 */
  start(): void {
    if (this.livenessTimer !== undefined) return
    this.livenessTimer = setInterval(() => {
      void this.tick()
    }, this.options.livenessMs)
    // 定时器不该把进程钉住（宿主退出时自己会清；插件卸载也走 stop）。
    this.livenessTimer.unref?.()
  }

  /** 停掉存活复验。 */
  stop(): void {
    if (this.livenessTimer === undefined) return
    clearInterval(this.livenessTimer)
    this.livenessTimer = undefined
  }

  /**
   * 跑一轮存活复验（`start()` 里每 2s 调一次；测试直接调）。
   *
   * @returns 这一轮移除的端口。
   */
  async tick(): Promise<number[]> {
    const removed: number[] = []
    for (const port of [...this.ports.keys()]) {
      const host = await this.options.verify(port)
      if (host === undefined) {
        const failures = (this.failures.get(port) ?? 0) + 1
        this.failures.set(port, failures)
        if (failures >= LIVENESS_MAX_FAILURES) removed.push(port)
        continue
      }
      this.failures.delete(port)
      const existing = this.ports.get(port)
      if (existing === undefined) continue
      // 只刷新验证时间（不算可见变更，不提 revision）；地址变了才算变化。
      const now = this.options.now()
      const next: RegistryPort = { ...existing, host, verifiedAt: now }
      this.ports.set(port, next)
      if (existing.host !== host) {
        this.revisionValue += 1
        this.updatedAtValue = now
        this.emit({ type: 'upsert', revision: this.revisionValue, port: next })
      }
    }
    for (const port of removed) this.remove(port)
    return removed
  }

  /**
   * 登记一个候选端口：**先实测再入表**。
   *
   * @param port - 端口（1..65535）。
   * @param meta - 归属与来源。
   * @returns 真的入表/已确认时为 true；不合法、连不上、超上限时为 false。
   */
  async assert(port: number, meta: PortMeta): Promise<boolean> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
    // 手动/静态规则属于客户端，注册表只收自动发现（D10）；类型之外再拦一道运行时。
    const owner = meta.owner as string
    if (owner !== 'run' && owner !== 'terminal') {
      this.options.log?.debug(`ports: ignoring ${String(port)}, owner "${owner}" is not a registry owner`)
      return false
    }
    const initial = this.ports.get(port)

    // 只允许升级：低/同优先级来源不能改写已入表的条目，也不触发验证与 revision。
    if (initial !== undefined && !isUpgrade(initial.source, meta.source)) return true
    if (initial === undefined && this.ports.size >= PORT_LIMIT) {
      this.options.log?.debug(`ports: ignoring ${String(port)}, registry is full (${String(PORT_LIMIT)})`)
      return false
    }

    const host = await this.options.verify(port)
    if (host === undefined) return false

    // 验证是异步的，期间可能已有更高优先级先写进表；以写回时的表为准再判一次。
    const existing = this.ports.get(port)
    if (existing !== undefined && !isUpgrade(existing.source, meta.source)) return true
    if (existing === undefined && this.ports.size >= PORT_LIMIT) {
      this.options.log?.debug(`ports: ignoring ${String(port)}, registry is full (${String(PORT_LIMIT)})`)
      return false
    }
    const now = this.options.now()

    const next: RegistryPort = {
      port,
      host,
      owner: meta.owner,
      label: meta.label,
      state: 'listening',
      source: meta.source,
      verifiedAt: now,
      ...(meta.runId === undefined ? {} : { runId: meta.runId }),
      ...(meta.terminalId === undefined ? {} : { terminalId: meta.terminalId }),
      ...(meta.pid === undefined ? {} : { pid: meta.pid }),
    }
    const changed = existing === undefined || !sameMeta(existing, next) || existing.host !== host
    this.ports.set(port, next)
    this.failures.delete(port)
    if (changed) {
      this.revisionValue += 1
      this.updatedAtValue = now
      this.emit({ type: 'upsert', revision: this.revisionValue, port: next })
    }
    return true
  }

  /**
   * 移除一个端口。
   *
   * @param port - 端口。
   * @returns 真的移除过。
   */
  remove(port: number): boolean {
    const existing = this.ports.get(port)
    if (existing === undefined) return false
    this.ports.delete(port)
    this.failures.delete(port)
    this.revisionValue += 1
    this.updatedAtValue = this.options.now()
    this.emit({ type: 'remove', revision: this.revisionValue, port })
    return true
  }

  /**
   * 设置终端 pid 能力（P2 探测结果）。
   *
   * @param capability - official / wrapped / false。
   * @param reason - 不可用时的原因码。
   */
  setTerminalPid(capability: TerminalPidCapability, reason: ReasonCode | null = null): void {
    if (this.terminalPid === capability && this.terminalPidReason === reason) return
    this.terminalPid = capability
    this.terminalPidReason = capability === false ? (reason ?? 'terminal-pid-unavailable') : null
    this.bumpSnapshot()
  }

  /**
   * 设置归属判据的可用性（D12：只增量的能力位 + 稳定原因码）。
   *
   * 刻意**不写**快照顶层的 `state` / `reason`：客户端用它们决定是否显示黄色
   * 降级条，正常平台上采集偶发失败（权限、瞬时超时）不该打扰用户。归属真的
   * 不可用时，这个能力位供后续客户端做更细的提示；旧客户端忽略新字段即可。
   *
   * @param capability - `available` / `degraded` / `unknown`。
   * @param reason - 降级原因（仅 `degraded` 时保留）。
   */
  setProcessAttribution(
    capability: ProcessAttributionCapability,
    reason: ProcessAttributionReason | null = null,
  ): void {
    const nextReason = capability === 'degraded' ? (reason ?? 'collector-failed') : null
    if (this.processAttribution === capability && this.processAttributionReason === nextReason) return
    this.processAttribution = capability
    this.processAttributionReason = nextReason
    this.bumpSnapshot()
  }

  /**
   * 设置 `report` 路由是否可用（= 宿主给了 `ctx.webServer`）。
   *
   * @param available - 路由挂上了为 true。
   */
  setWebServerAvailable(available: boolean): void {
    if (this.webServerAvailable === available) return
    this.webServerAvailable = available
    this.bumpSnapshot()
  }

  /**
   * run 面板桥接：把「活着的 run + 它们已确认的端口」同步进注册表。
   *
   * - 候选 = `expectedPort`（`run-port`）+ `ports` 里日志认到的（`run-log`）、
   *   进程组反查到的（`probe` → `run-probe`）与 compose 兜底的（`expected` →
   *   `run-port`，配置期望不能冒充归属事实）+ `argv` 里**显式写出**的端口
   *   （`command-line`）；同一端口按来源优先级合并；
   * - 不再 desired 的 run 端口会被移除（run 停了客户端该收规则）；
   * - 多次调用合并成一轮，避免 onChange 密集时重复验证。
   *
   * @param records - 当前活着的 run 记录。
   */
  async syncRuns(records: readonly RunLike[]): Promise<void> {
    this.pendingRuns = records
    if (this.syncingRuns) return
    this.syncingRuns = true
    try {
      while (this.pendingRuns !== undefined) {
        const batch = this.pendingRuns
        this.pendingRuns = undefined
        await this.applyRuns(batch)
      }
    } finally {
      this.syncingRuns = false
    }
  }

  /**
   * 真正执行一轮 run 同步。
   *
   * @param records - 当前活着的 run 记录。
   */
  private async applyRuns(records: readonly RunLike[]): Promise<void> {
    const desired = new Map<number, PortMeta>()
    for (const record of records) {
      // 同一端口按契约优先级合并：run-probe > run-port > run-log > command-line。
      for (const port of parseCommandLinePorts(record.argv ?? [])) {
        offerDesired(desired, port, { owner: 'run', label: record.label, source: 'command-line', runId: record.id })
      }
      if (record.expectedPort !== undefined) {
        offerDesired(desired, record.expectedPort, {
          owner: 'run',
          label: record.label,
          source: 'run-port',
          runId: record.id,
        })
      }
      for (const port of record.ports ?? []) {
        // compose 兜底（`expected`）只是配置期望：按 `run-port` 收，**绝不**
        // 按 `run-probe` 收 —— 监听者并不在受管进程里（D1/D5）。
        const source =
          port.source === 'probe'
            ? 'run-probe'
            : port.source === 'log'
              ? 'run-log'
              : port.source === 'expected'
                ? 'run-port'
                : undefined
        if (source === undefined) continue
        offerDesired(desired, port.port, { owner: 'run', label: record.label, source, runId: record.id })
      }
    }

    // 先只移除"确实不再该存在"的 run 端口；terminal 归属的一律不碰。
    for (const [port, existing] of [...this.ports]) {
      if (existing.owner !== 'run') continue
      if (!desired.has(port)) this.remove(port)
    }
    for (const [port, meta] of desired) {
      await this.assert(port, meta)
    }
  }

  /** 能力/状态变化：revision +1 并发一帧全量快照（客户端按全量处理）。 */
  private bumpSnapshot(): void {
    this.revisionValue += 1
    this.updatedAtValue = this.options.now()
    this.emit({ type: 'snapshot', revision: this.revisionValue, snapshot: this.snapshot() })
  }

  /** 广播一个事件；监听器抛错不能影响注册表本身。 */
  private emit(event: PortsEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (cause) {
        this.options.log?.debug(`ports: listener threw: ${String(cause)}`)
      }
    }
  }
}
