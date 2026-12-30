/**
 * run 记录的持久化（§6.4 / §6.9）。
 *
 * 用 `ctx.storageDomain`（`dsh-base` 里默认就挂了，`backend: json`，
 * 根目录 `~/.dsh/storages`）。
 *
 * **两个已知行为，都在这里处理掉：**
 * 1. key 必须匹配 `[a-zA-Z0-9_-]+` —— 所以 id 用 `run_<base36>`，
 *    不要用带点的 UUID。
 * 2. **坏记录读出来是"缺失"，不报错**（`invalidRecords: 'backup-and-skip'`）。
 *    所以读到的每条都要自己再校验一遍关键字段 —— 不能假设"能读到就是好的"。
 *
 * ★ **只写"已确认"的端口**（§6.9）。写"预计"的端口会为不存在的服务
 * 建出转发规则 —— 那比不写更糟。
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { RunRecord, RunStatus } from './contract.js'
import { inferRunMode } from './routing.js'

/** 域名。 */
export const RUNS_DOMAIN = 'devtools_runs'

/**
 * 历史记录最多留多少条。
 *
 * 每起一次服务就落一条记录，开发一天下来能攒几百条 —— 面板上那串
 * "已停止"会淹没真正在跑的那几条。超出的按开始时间从旧到新删。
 */
export const MAX_HISTORY = 20

/** 端口记录的 schema。 */
const portSchema = z.object({
  port: z.number().int().min(1).max(65535),
  url: z.string(),
  source: z.enum(['probe', 'log']),
})

/**
 * 端口提示的 schema。
 *
 * ⚠️ 和 `portSchema` 一样**必须和 `contract.ts` 对齐** —— 见 `runSchema`
 * 上面那段警告。
 */
const portHintSchema = z.object({
  kind: z.enum(['literal', 'placeholder', 'random', 'unknown']),
  port: z.number().int().min(1).max(65535).optional(),
  envVar: z.string().optional(),
  raw: z.string(),
})

/**
 * 开发模式状态的 schema。
 *
 * ⚠️ 和 `portSchema` 一样**必须和 `contract.ts` 对齐** —— 少一个字段，
 * 宿主重启后读回来的 `dev` 就会被 zod 静默剥掉（见 `runSchema` 上面的警告）。
 */
const devCompileSchema = z.object({
  module: z.string(),
  ms: z.number(),
  ok: z.boolean(),
  error: z.string().optional(),
})

const devReloadSchema = z.object({
  at: z.number(),
  kind: z.enum(['hot-reloaded', 'restarted', 'failed']),
  count: z.number().int().optional(),
  ms: z.number().optional(),
  reason: z.string().optional(),
})

const devWarningSchema = z.object({
  code: z.string(),
  message: z.string(),
})

/**
 * 调试端点（ADR-0033 第 7 条）。
 *
 * 落盘形状与 shared 的 `DebugEndpoint` 逐字一致：`transport` 决定后面读哪个字段，
 * 不是 JDWP 专用形状（Python 的 debugpy 也走 TCP 端点）。
 */
const debugEndpointSchema = z.object({
  transport: z.enum(['tcp', 'stdio']),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
})

const devSchema = z.object({
  runId: z.string(),
  label: z.string(),
  bootModule: z.string(),
  mainClass: z.string(),
  command: z.string().optional(),
  phase: z.enum([
    'preparing',
    'starting',
    'running',
    'watching',
    'compiling',
    'reloading',
    'restarting',
    'compile-error',
    'failed',
    'stopped',
  ]),
  strategy: z.enum(['devtools', 'jdi', 'jbr', 'jrebel']),
  debugEndpoint: debugEndpointSchema.optional(),
  watchedModules: z.array(z.string()),
  warnings: z.array(devWarningSchema),
  lastCompile: devCompileSchema.optional(),
  lastReload: devReloadSchema.optional(),
  message: z.string().optional(),
})

/**
 * run 记录的 schema。
 *
 * ## ⚠️⚠️ 它是**过滤式**的：没声明的字段会被**静默丢掉**
 *
 * zod 的 object 默认剥掉未知 key，而 `domainTable` 读出来的是**解析后**的
 * 对象 —— 所以只要这里少写一个字段，它就会：
 *
 * 1. 写盘的时候**在**（`table.put` 收到的是原对象，文件里看得见）
 * 2. 读回来的时候**没了**（解析时被剥掉）
 *
 * 这个不对称极难查：磁盘上明明写着 `"terminal": true`，客户端拿到的却是
 * `undefined`，而两边的代码看起来都对。阶段 8 就在这里栽了一次 ——
 * `terminal` 和 `command` 没声明，于是宿主一重启，"终端里敲的命令"全被
 * 当成普通服务混回右栏看板。
 *
 * 顺着这条线还查出一批**阶段 5 就漏掉的**：`queued` 不在 status 枚举里
 * （排队中的记录重载时直接判为非法、被 `backup-and-skip` 挪走）、
 * `queuePosition` / `waitingFor` / `note` / `portHint` 一个都没声明。
 *
 * **给 `RunRecord` 加字段时，这里必须同步加。**
 */
/**
 * ⚠️ 导出**只是给单测用**（`test/runs.test.mjs` 里那条「schema 不能丢字段」）——
 * 它是唯一能挡住上面那种静默丢字段的东西。
 */
export const runSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(['maven', 'gradle', 'node', 'compose', 'custom']),
  /**
   * 票 05：落盘启动模式。
   *
   * ⚠️ schema 里是 **optional**（旧记录没有这个字段，读回来不能整条判非法），
   * 语义上的“必需”由 `reviveRecord` 的归一一律补齐（{@link inferRunMode}）。
   *
   * ⚠️ 枚举里**保留 `'dev'`**：升级前的盘上真有 `mode:'dev'`（热更新曾经是一种
   * 启动模式）。不认它的话，zod 会把整条记录判非法、`backup-and-skip` 直接挪走
   * —— 模式收敛不能以丢历史记录（和它的热更新状态）为代价。归一由
   * `reviveRecord` 做：读成 `run` + **保留 `dev` 状态**；新写入永远只有
   * `run` / `debug`（{@link RunMode}）。
   */
  mode: z.enum(['run', 'debug', 'dev']).optional(),
  module: z.string(),
  entryPoint: z.string().optional(),
  argv: z.array(z.string()),
  /** 阶段 8：用户在终端里敲的原文。 */
  command: z.string().optional(),
  /** 阶段 8：这条 run 是不是终端命令。 */
  terminal: z.boolean().optional(),
  /** v3：起它的运行配置（漏了会被静默剥掉 —— 「运行」窗的归组就断了）。 */
  configId: z.string().optional(),
  /**
   * ADR-0006：启动来源（gutter/run-config/services/maven/gradle/ai/unknown）。
   *
   * ⚠️ 枚举是**过滤式**的：不在表里的来源会在读回时被静默剥掉（Gradle 记录
   * 重载后就不再进构建窗、也不能精确重跑）。加来源时必须同步这里。
   *
   * 旧记录没有这个字段（升级前落的盘）→ 解析后仍是 undefined，UI 按 unknown
   * 显示。**不做存储迁移**：`reviveRecord` 也不该给它补默认值，否则"旧记录"
   * 与"新记录显式 unknown"就分不出来了（虽然展示上一样）。
   */
  origin: z
    .object({
      source: z.enum(['gutter', 'run-config', 'services', 'maven', 'gradle', 'ai', 'unknown']),
      label: z.string().optional(),
    })
    .optional(),
  cwd: z.string(),
  status: z.enum(['queued', 'starting', 'running', 'stopping', 'stopped', 'failed']),
  pid: z.number().int().positive().optional(),
  expectedPort: z.number().int().min(1).max(65535).optional(),
  portHint: portHintSchema.optional(),
  ports: z.array(portSchema),
  startedAt: z.number(),
  readyAt: z.number().optional(),
  readyVia: z.enum(['port', 'log', 'alive']).optional(),
  endedAt: z.number().optional(),
  exitCode: z.number().nullable().optional(),
  signal: z.string().nullable().optional(),
  failure: z.string().optional(),
  /** 阶段 5：排队位置 / 在等谁 / 一句说明。 */
  queuePosition: z.number().int().optional(),
  waitingFor: z.array(z.string()).optional(),
  note: z.string().optional(),
  /**
   * 票 04：启动前编译块（实例创建时已有的日志文本）。
   *
   * ⚠️ 漏了它「刷新/重开面板后那块还在」就不成立：磁盘上有、读回来没了。
   * 老记录没有这个字段 → 解析后仍是 undefined（不迁移、不补默认值）。
   */
  initialLog: z.string().optional(),
  logBytes: z.number(),
  logLossy: z.boolean(),
  logSpillPath: z.string().optional(),
  /** 开发模式状态（`runSchema` 是过滤式的，漏了就会被静默剥掉）。 */
  dev: devSchema.optional(),
})

/**
 * 域声明。
 *
 * `per-record`：一条 run 一个文档。`single` 的话所有 run 挤在一个文件里，
 * 一条坏记录会让整个域打不开。
 */
export const runsDomain = defineDomain({
  name: RUNS_DOMAIN,
  version: 1,
  layout: 'per-record',
  // 派生数据：坏记录挪走继续，不要让整个域打不开
  invalidRecords: 'backup-and-skip',
  tables: {
    runs: domainTable<string, RunRecord>(runSchema as unknown as z.ZodType<RunRecord>),
  },
})

/** 打开后的句柄。 */
export interface RunStore {
  /** 读出全部记录（已过滤掉不合法的）。 */
  load(): RunRecord[]
  /** 写一条。 */
  save(record: RunRecord): Promise<void>
  /** 删一条。 */
  remove(id: string): Promise<void>
  /** 关掉（由 `ctx.effect` 调用）。 */
  close(): Promise<void>
}

/** 合法的状态集合，用来二次校验。 */
const STATUSES: ReadonlySet<string> = new Set<RunStatus>([
  'starting',
  'running',
  'stopping',
  'stopped',
  'failed',
])

/**
 * 二次校验一条读出来的记录。
 *
 * ⚠️ 不能省：`invalidRecords: 'backup-and-skip'` 只是让 open 不炸，
 * 它**不会**保证读出来的东西语义上可用。比如一条 `status: 'running'`
 * 但 `pid` 丢了的记录 —— 那是上次宿主被杀留下的，必须降级成 `stopped`。
 * @param value - 读出来的值。
 * @returns 可用的记录；不可用时 undefined。
 */
export function reviveRecord(value: unknown): RunRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Partial<RunRecord>
  if (typeof raw.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(raw.id)) return undefined
  if (typeof raw.label !== 'string' || typeof raw.startedAt !== 'number') return undefined
  if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) return undefined
  if (!Array.isArray(raw.argv) || !Array.isArray(raw.ports)) return undefined

  // ★ 上次宿主被杀时留下的 "running" 记录：进程早没了，降级
  const interrupted =
    raw.status === 'starting' || raw.status === 'running' || raw.status === 'stopping'
  /*
   * 票 05：把旧记录的启动模式归一成 `run | debug`（`dev` 不再是一种模式）。
   *
   * 迁移规则 = “旧 `mode:'dev'` 读成 `run` + 保留 dev 状态”：
   * - 归一规则与 `routing.ts` 同一份（{@link inferRunMode}）；
   * - 必须在 join 记录上补，之后所有消费者（路由 / 窗口头 / 工具动作）都能
   *   当它一定存在来用；
   * - `raw.dev` 原样展开保留 —— 热更新历史（phase / 上次编译）不丢，重跑时
   *   客户端仍能据此恢复热更新。
   */
  const mode = inferRunMode(raw)
  return {
    ...(raw as RunRecord),
    mode,
    status: interrupted ? 'stopped' : raw.status,
    ...(interrupted ? { failure: 'The host was shut down while this run was live, so the record can no longer be trusted' } : {}),
  }
}

/**
 * 打开存储域。
 *
 * 返回 undefined 表示存储不可用 —— 调用方要能在**纯内存**模式下工作，
 * 不能因为存储挂了就整个插件不能用。
 * ⚠️ `facility.open()` 是**异步**的（要读盘、校验每条记录）。
 * @param ctx - 带 storageDomain 的上下文。
 * @returns 存储句柄，或 undefined。
 */
export async function openRunStore(ctx: Context): Promise<RunStore | undefined> {
  const facility = ctx.get('storageDomain')
  if (facility === undefined) return undefined

  let domain
  try {
    domain = await facility.open(runsDomain)
  } catch (cause) {
    ctx.logger.warn(`devtools: opening ${RUNS_DOMAIN} failed; run records stay in memory only: ${String(cause)}`)
    return undefined
  }
  const table = domain.table('runs')
  return {
    load: () => {
      const out: RunRecord[] = []
      for (const [, value] of table.entries()) {
        const record = reviveRecord(value)
        if (record !== undefined) out.push(record)
      }
      return out
    },
    save: async (record) => {
      await table.put(record.id, record)
    },
    remove: async (id) => {
      await table.delete(id)
    },
    close: () => domain.close(),
  }
}
