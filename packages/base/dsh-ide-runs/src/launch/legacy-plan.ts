/**
 * 旧「启动列表」（plan）的**只读**读取器 —— 只为一个目的存在：
 *
 * > 老用户升级后，`devtools_run_plans*` 里那几项要迁进新的运行配置
 * > （`devtools_launch_configs`），不能让人看到"我原来那几项不见了"。
 *
 * 扫描器退役（ADR-0001）之后，plan 子系统整体删除：没有注册表、没有工具、
 * 没有写入路径。**但迁移的源必须留着** —— 它是只读的，迁完一个字节都不改。
 *
 * ## 为什么两个域都读
 *
 * 历史上建过两个域（v1 `devtools_run_plans`、v2 `devtools_run_plans_v2`），
 * v1 → v2 的搬运以前发生在打开 v2 的时候。现在删掉了写入侧，仍然可以直接
 * 读两个域：**先查 v2、没有这条工作区再查 v1**。迁移只消费 `label / kind /
 * argv / cwd / entryPoint / expectedPort`，v1 和 v2 两套 kind 都能认
 * （见 `migrate.ts` 的 `kindOfEntry`），所以不需要再做一次 v1 → v2 的整形。
 *
 * ## 读不出来不是错误
 *
 * 存储域不存在 / 版本不符 / 记录坏掉都是**正常情况**（没升级过的用户一个
 * 字节都没存）。这里一律当"没有旧列表"，只记一条 debug 日志 —— 迁移绝不能
 * 让插件加载失败。
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { PortHint } from '../detect/types.js'

/** v1 域名（最老的启动列表）。 */
const LEGACY_PLAN_DOMAIN = 'devtools_run_plans'

/** v2 域名（开放 kind + role / targetId / stale）。 */
const LEGACY_PLAN_DOMAIN_V2 = 'devtools_run_plans_v2'

/**
 * 旧启动项的形状（v1 与 v2 的并集）。
 *
 * ⚠️ 字段按**旧 schema 逐字段**保留：storage 的 schema 是过滤式的（zod 会剥掉
 * 未知 key），少一个字段就意味着"磁盘上有、读回来没了"，迁移出来的配置就会
 * 丢信息。
 */
export interface LegacyPlanEntry {
  readonly key: string
  readonly targetId?: string
  readonly label: string
  readonly kind: string
  readonly module: string
  readonly entryPoint?: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly expectedPort?: number
  readonly portHint?: PortHint
  readonly role?: string
  readonly stale?: 'not-found'
  readonly source: 'manual' | 'agent'
  readonly addedAt: number
}

/** 一个工作区的旧启动列表。 */
export interface LegacyPlan {
  /** 工作区根（绝对路径）。存下来是为了防哈希碰撞，也方便排查。 */
  readonly workspaceRoot: string
  readonly entries: readonly LegacyPlanEntry[]
  readonly updatedAt: number
  /** AI 最近一次写入的一句话理由。 */
  readonly note?: string
}

/** 端口提示的 schema（与旧 plan 域逐字段一致）。 */
const portHintSchema = z
  .object({
    kind: z.enum(['literal', 'placeholder', 'random', 'unknown']),
    port: z.number().int().min(1).max(65535).optional(),
    envVar: z.string().optional(),
    source: z.string().optional(),
    raw: z.string(),
  })
  .optional()

/** 启动项的 schema（v1 / v2 的并集，宽松但字段齐全）。 */
const legacyPlanEntrySchema = z.object({
  key: z.string(),
  targetId: z.string().optional(),
  label: z.string(),
  kind: z.string(),
  module: z.string(),
  entryPoint: z.string().optional(),
  argv: z.array(z.string()),
  cwd: z.string(),
  expectedPort: z.number().int().min(1).max(65535).optional(),
  portHint: portHintSchema,
  role: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  stale: z.string().optional(),
  source: z.enum(['manual', 'agent']),
  addedAt: z.number(),
})

/** 一个工作区文档的 schema。 */
const legacyPlanSchema = z.object({
  workspaceRoot: z.string(),
  entries: z.array(legacyPlanEntrySchema),
  updatedAt: z.number(),
  note: z.string().optional(),
})

/** v1 域声明（只为读）。 */
const legacyPlanDomain = defineDomain({
  name: LEGACY_PLAN_DOMAIN,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    plans: domainTable<string, LegacyPlan>(legacyPlanSchema as unknown as z.ZodType<LegacyPlan>),
  },
})

/** v2 域声明（只为读）。 */
const legacyPlanDomainV2 = defineDomain({
  name: LEGACY_PLAN_DOMAIN_V2,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    plans: domainTable<string, LegacyPlan>(legacyPlanSchema as unknown as z.ZodType<LegacyPlan>),
  },
})

/** 打开后的读取器。 */
export interface LegacyPlanReader {
  /**
   * 找一个工作区的旧启动列表。
   * @param root - 工作区根绝对路径。
   * @returns 旧列表；没有时 undefined。
   */
  find(root: string): LegacyPlan | undefined
  /** 关掉两个域句柄（由 `ctx.effect` 调用）。 */
  close(): Promise<void>
}

/**
 * 二次校验一份读出来的列表。
 *
 * `invalidRecords: 'backup-and-skip'` 只保证 open 不炸，不保证语义可用 ——
 * 坏条目丢掉、好的留下（旧列表是用户的配置，丢一整份比丢一条更糟）。
 * @param value - 读出来的值。
 * @returns 可用的列表；不可用时 undefined。
 */
function revivePlan(value: unknown): LegacyPlan | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Partial<LegacyPlan>
  if (typeof raw.workspaceRoot !== 'string' || raw.workspaceRoot === '') return undefined
  if (!Array.isArray(raw.entries)) return undefined
  if (typeof raw.updatedAt !== 'number') return undefined

  const entries: LegacyPlanEntry[] = []
  for (const entry of raw.entries) {
    const revived = reviveEntry(entry)
    if (revived !== undefined) entries.push(revived)
  }
  return {
    workspaceRoot: raw.workspaceRoot,
    entries,
    updatedAt: raw.updatedAt,
    ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
  }
}

/**
 * 二次校验一条启动项。
 * @param value - 读出来的一条。
 * @returns 可用的启动项；不可用时 undefined。
 */
function reviveEntry(value: unknown): LegacyPlanEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Partial<LegacyPlanEntry>
  if (typeof raw.key !== 'string' || raw.key === '') return undefined
  if (typeof raw.label !== 'string') return undefined
  if (typeof raw.kind !== 'string') return undefined
  if (typeof raw.module !== 'string' || typeof raw.cwd !== 'string') return undefined
  // argv 空 = 起不来；这种条目留着只会在迁移后变成一条没有原因的空配置
  if (!Array.isArray(raw.argv) || raw.argv.length === 0) return undefined
  if (typeof raw.addedAt !== 'number') return undefined

  const role = raw.role
  const stale = raw.stale
  return {
    key: raw.key,
    ...(typeof raw.targetId === 'string' ? { targetId: raw.targetId } : {}),
    label: raw.label,
    kind: raw.kind,
    module: raw.module,
    ...(typeof raw.entryPoint === 'string' ? { entryPoint: raw.entryPoint } : {}),
    argv: raw.argv.filter((arg): arg is string => typeof arg === 'string'),
    cwd: raw.cwd,
    ...(typeof raw.expectedPort === 'number' ? { expectedPort: raw.expectedPort } : {}),
    ...(raw.portHint === undefined ? {} : { portHint: raw.portHint }),
    ...(typeof role === 'string' ? { role } : {}),
    ...(stale === 'not-found' ? { stale } : {}),
    source: raw.source === 'agent' ? 'agent' : 'manual',
    addedAt: raw.addedAt,
  }
}

/**
 * 打开旧 plan 域的**只读**句柄。
 *
 * 返回 undefined 表示两个域都打不开（没存过 / 存储设施缺席）—— 调用方照常
 * 工作，只是没有旧列表可迁。
 * @param ctx - 带 storageDomain 的上下文。
 * @returns 读取器，或 undefined。
 */
export async function openLegacyPlanReader(ctx: Context): Promise<LegacyPlanReader | undefined> {
  const facility = ctx.get('storageDomain')
  if (facility === undefined) return undefined

  const byRoot = new Map<string, LegacyPlan>()
  const opened: { close(): Promise<void> }[] = []

  /** 读一个域（失败只 debug 一句）。 */
  const absorb = async (
    domain: typeof legacyPlanDomain | typeof legacyPlanDomainV2,
    label: string,
  ): Promise<void> => {
    let handle
    try {
      handle = await facility.open(domain)
    } catch (cause) {
      ctx.logger.debug(`devtools: no ${label} data to migrate (${String(cause)})`)
      return
    }
    opened.push(handle)
    try {
      for (const [, value] of handle.table('plans').entries()) {
        const plan = revivePlan(value)
        if (plan === undefined) continue
        // v2 先读（调用顺序决定优先级）：同一个工作区以先读到的为准
        if (byRoot.has(plan.workspaceRoot)) continue
        byRoot.set(plan.workspaceRoot, plan)
      }
    } catch (cause) {
      ctx.logger.debug(`devtools: reading ${label} failed; the run configurations are unaffected: ${String(cause)}`)
    }
  }

  await absorb(legacyPlanDomainV2, LEGACY_PLAN_DOMAIN_V2)
  await absorb(legacyPlanDomain, LEGACY_PLAN_DOMAIN)
  if (opened.length === 0) return undefined

  return {
    find: (root) => byRoot.get(root),
    close: async () => {
      for (const handle of opened) await handle.close().catch(() => undefined)
    },
  }
}
