/**
 * 端口注册表的**跨端契约类型**（`docs/PORT_REGISTRY_CONTRACT.md` §3–§7）。
 *
 * 这里刻意零运行时依赖：路由 / 注册表 / 测试都只 import 类型，
 * 客户端那边（桌面 / 手机）读的是同一份 JSON 形状，改字段就要同步改契约文档。
 */

/** 端口来源（契约 §4）。前面的是归属事实，后面的是线索，按可信度排序。 */
export type PortSource =
  | 'run-probe'
  | 'terminal-probe'
  | 'run-port'
  | 'run-log'
  | 'terminal-output'
  | 'command-line'
  | 'project-config'

/** 端口归属。 */
export type PortOwner = 'run' | 'terminal'

/** 只写已确认在监听的端口，所以状态只有这一个（契约 §3）。 */
export type PortState = 'listening'

/** 机器可读的降级原因（契约 §6）。 */
export type ReasonCode =
  | 'terminal-pid-unavailable'
  | 'terminal-pid-not-writable'
  | 'terminal-pid-spawn-failed'
  | 'web-server-unavailable'

/** 终端 pid 能力：官方源 / 运行时包裹 / 不可用（契约 §6）。 */
export type TerminalPidCapability = 'official' | 'wrapped' | false

/**
 * 归属判据（进程组/进程树 ∩ 监听表）的可用性（D12）。
 *
 * `unknown` = 还没有足够证据（插件刚起、没有终端活动）。默认就是它 —— 不能把
 * "还没试过"报成降级，否则正常平台也会亮黄条。
 */
export type ProcessAttributionCapability = 'available' | 'degraded' | 'unknown'

/**
 * 归属判据降级的稳定原因码（D12）。
 *
 * - `no-pid`：有终端在跟，但 pid ≤ 0 / 不可见（远程、E2B 沙箱）。
 * - `collector-failed`：采集器不可用或持续失败（缺 `subprocess`、没装 lsof、
 *   命令超时）。平台工厂对非 win32 一律回落到 POSIX 适配，所以"平台没有采集器"
 *   最终也表现为这个码。
 *
 * 只出现在 `capabilities` 里，**不写进**快照顶层的 `reason`：后者会驱动客户端
 * 的黄色降级条，正常平台上的偶发失败不该打扰用户。
 */
export type ProcessAttributionReason = 'no-pid' | 'collector-failed'

/** 能力位（契约 §3）。 */
export interface PortsCapabilities {
  /** 终端 pid 从哪来：`official` = 内核接口直接给；`wrapped` = 运行时包了一层。 */
  readonly terminalPid: TerminalPidCapability
  /** `terminalPid` 不可用时的原因码。 */
  readonly terminalPidReason: ReasonCode | null
  /** 终端客户端半身是否加载（`report` 路由可用）。 */
  readonly outputScan: boolean
  /** 宿主能不能读终端 cwd 下的配置（本实现恒为 true）。 */
  readonly projectConfig: boolean
  /** 归属判据当前可用性（D12）。 */
  readonly processAttribution: ProcessAttributionCapability
  /** `processAttribution === 'degraded'` 时的原因码。 */
  readonly processAttributionReason: ProcessAttributionReason | null
}

/** 注册表里的一条端口（契约 §3 的单条）。 */
export interface RegistryPort {
  readonly port: number
  /** 实测能连通的地址：`127.0.0.1` 或 `::1`。 */
  readonly host: string
  readonly owner: PortOwner
  readonly label: string
  readonly state: PortState
  readonly source: PortSource
  /** 最近一次 TCP 验证通过的时间（epoch ms）。 */
  readonly verifiedAt: number
  readonly runId?: string
  readonly terminalId?: string
  readonly pid?: number
}

/** `GET /__dsh_remote/ports` 的响应体（契约 §3）。 */
export interface PortsSnapshot {
  readonly schemaVersion: 1
  /** 每个 dsh 进程一个随机 UUID，进程内稳定。 */
  readonly instanceId: string
  /** dsh 宿主进程 pid。 */
  readonly pid: number
  readonly startedAt: string
  readonly pluginVersion: string
  /** 单调递增：任何**可见变化** +1。 */
  readonly revision: number
  /** 最近一次变化的时间（epoch ms）。 */
  readonly updatedAt: number
  readonly state: 'ready' | 'degraded'
  readonly reason: ReasonCode | null
  readonly capabilities: PortsCapabilities
  readonly ports: readonly RegistryPort[]
}

/** 入表时要带的元信息（端口本身 + 验证由注册表补）。 */
export interface PortMeta {
  readonly owner: PortOwner
  readonly label: string
  readonly source: PortSource
  readonly runId?: string
  readonly terminalId?: string
  readonly pid?: number
}

/** `POST /__dsh_remote/ports/report` 的请求体（契约 §7）。 */
export interface PortReport {
  readonly terminalId: string
  readonly port: number
  readonly source: 'terminal-output' | 'command-line' | 'project-config'
  readonly evidence?: string
  readonly cwd?: string
}

/** `POST /__dsh_remote/ports/report` 的响应体（契约 §7）。 */
export interface PortReportResult {
  readonly accepted: boolean
  readonly reason?: 'not-listening' | 'invalid' | 'rate-limited'
}

/** 注册表变更事件（SSE 的输入）。 */
export type PortsEvent =
  | { readonly type: 'snapshot'; readonly revision: number; readonly snapshot: PortsSnapshot }
  | { readonly type: 'upsert'; readonly revision: number; readonly port: RegistryPort }
  | { readonly type: 'remove'; readonly revision: number; readonly port: number }

/** 契约版本号（客户端据此判断兼容）。 */
export const PORTS_SCHEMA_VERSION = 1 as const

/** 防御性上限：注册表里最多放多少条端口。 */
export const PORT_LIMIT = 64

/** 入表 / 存活复验的 TCP 连接超时（契约：300ms）。 */
export const VERIFY_TIMEOUT_MS = 300

/** 存活复验间隔（契约：每 2s 复验一次）。 */
export const LIVENESS_INTERVAL_MS = 2000

/** 连续几次复验失败就移除（契约：连续 2 次）。 */
export const LIVENESS_MAX_FAILURES = 2
