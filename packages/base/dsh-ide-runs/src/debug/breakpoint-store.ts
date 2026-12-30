/**
 * 断点注册表的持久化（按工作区一份）。
 *
 * ## 为什么单独一个存储域
 *
 * `debugBreakpoints` 原来只活在 `RunsService` 的内存 Map 里，宿主 / 插件重启就
 * 全没了 —— 用户打了断点，重启 IDE 后 gutter 空空如也。运行配置用
 * `devtools_launch_configs`、运行记录用 `devtools_runs`，断点有自己独立的生命周期
 * （条件 / 命中次数 / 日志消息都跟断点走），所以单独开域、单独升版，不碰既有域。
 *
 * 布局 `per-record`：一个工作区一个文档，坏一条不牵连别的仓库。key 用与运行配置
 * 相同的 `workspaceIdOf(root)`（必须匹配 `[a-zA-Z0-9_-]+`），读回来以文档里的
 * `workspaceRoot` 为准。
 *
 * ## 只落用户资产，不落运行时派生字段
 *
 * `applied` / `error` / `target` 是后端回报的、属于**当前调试会话**的事实：重启后
 * 没有会话，断点就是"尚未尝试应用"（`applied: undefined`），attach 时再按后端结果
 * 回填。把它们写盘会让重启后的 gutter 错误地显示"装不上"，或把上一台 JVM 的类名
 * 当成有效句柄。
 *
 * 用户显式切换的静音断点（Mute Breakpoints / 忽略断点）是用户意图，随工作区
 * 一起保存（`muted`）；旧文档没有这个字段时按未静音处理。
 *
 * schema 是过滤式的（见 `launch/store.ts` 顶部警告）：给持久化断点加字段时，
 * {@link debugBreakpointSchema}、{@link storedBreakpointsOf} 与
 * {@link reviveBreakpointFile} 必须同步改，否则"磁盘上有、读回来没了"。
 */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { DebugBreakpoint } from '../contract.js'
import { workspaceIdOf } from '../launch/store.js'

/** 域名（= 后端单元名）。 */
export const DEBUG_BREAKPOINTS_DOMAIN = 'devtools_debug_breakpoints'

/**
 * 一条断点的持久化形状（用户设置的部分）。
 *
 * 与 `DebugBreakpoint` 的差异是刻意的：没有 `applied` / `error` / `target`。
 */
export interface StoredDebugBreakpoint {
  readonly path: string
  readonly line: number
  readonly condition?: string
  readonly hitCondition?: string
  readonly logMessage?: string
}

/** 一个工作区的断点文档。 */
export interface DebugBreakpointFile {
  readonly workspaceRoot: string
  readonly breakpoints: readonly StoredDebugBreakpoint[]
  /** 断点静音（Mute Breakpoints / 忽略断点）；缺省 = 未静音（兼容旧文档）。 */
  readonly muted?: boolean
  readonly updatedAt: number
}

/** 存储里的一条：key（= 工作区哈希）+ 文档。 */
export interface StoredBreakpointFile {
  readonly key: string
  readonly file: DebugBreakpointFile
}

/** 打开后的句柄（存储不可用时由调用方降级为纯内存）。 */
export interface BreakpointStore {
  /** 读出全部工作区的文档（已过滤掉不合法的）。 */
  load(): StoredBreakpointFile[]
  /** 写一份。 */
  save(key: string, file: DebugBreakpointFile): Promise<void>
  /** 删一份（清空断点时删记录，不留空文档）。 */
  remove(key: string): Promise<void>
  /** 关掉（由 `ctx.effect` 调用）。 */
  close(): Promise<void>
}

/** 一条断点的 schema（逐字段对齐 {@link StoredDebugBreakpoint}）。 */
export const debugBreakpointSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().min(1),
  condition: z.string().optional(),
  hitCondition: z.string().optional(),
  logMessage: z.string().optional(),
})

/** 一个工作区文档的 schema。 */
export const debugBreakpointFileSchema = z.object({
  workspaceRoot: z.string().min(1),
  breakpoints: z.array(debugBreakpointSchema),
  muted: z.boolean().optional(),
  updatedAt: z.number(),
})

/** 域声明。`per-record`：一个工作区一个文档，坏一条不牵连别的仓库。 */
export const debugBreakpointDomain = defineDomain({
  name: DEBUG_BREAKPOINTS_DOMAIN,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    workspaces: domainTable<string, DebugBreakpointFile>(
      debugBreakpointFileSchema as unknown as z.ZodType<DebugBreakpointFile>,
    ),
  },
})

/**
 * 内存断点 → 持久化条目（剥掉 `applied` / `error` / `target` 这些会话派生字段）。
 *
 * @param breakpoints - 当前注册表里的断点。
 * @returns 可直接落盘的条目（保持原顺序；同 path:line 只留最后一条）。
 */
export function storedBreakpointsOf(breakpoints: Iterable<DebugBreakpoint>): StoredDebugBreakpoint[] {
  const unique = new Map<string, StoredDebugBreakpoint>()
  for (const breakpoint of breakpoints) {
    const stored: StoredDebugBreakpoint = {
      path: breakpoint.path,
      line: breakpoint.line,
      ...(breakpoint.condition === undefined ? {} : { condition: breakpoint.condition }),
      ...(breakpoint.hitCondition === undefined ? {} : { hitCondition: breakpoint.hitCondition }),
      ...(breakpoint.logMessage === undefined ? {} : { logMessage: breakpoint.logMessage }),
    }
    unique.set(`${stored.path}:${String(stored.line)}`, stored)
  }
  return [...unique.values()]
}

/**
 * 二次校验一份读出来的文档。
 *
 * 不能只靠 zod：`invalidRecords: 'backup-and-skip'` 只保证 open 不炸；文档里混进
 * 空路径 / 非正行号 / 空条件时，读出端仍要能逐条丢弃坏断点、保留好的断点。
 *
 * @param value - 读出来的值。
 * @returns 可用的文档；不可用时 undefined。
 */
export function reviveBreakpointFile(value: unknown): DebugBreakpointFile | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Partial<DebugBreakpointFile>
  if (typeof raw.workspaceRoot !== 'string' || raw.workspaceRoot === '') return undefined
  if (!Array.isArray(raw.breakpoints) || typeof raw.updatedAt !== 'number') return undefined

  const unique = new Map<string, StoredDebugBreakpoint>()
  for (const entry of raw.breakpoints) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as Partial<StoredDebugBreakpoint>
    if (typeof item.path !== 'string') continue
    const path = item.path.replaceAll('\\', '/')
    if (path === '') continue
    if (typeof item.line !== 'number' || !Number.isInteger(item.line) || item.line < 1) continue
    const condition = normalizedText(item.condition, true)
    const hitCondition = normalizedText(item.hitCondition, true)
    const logMessage = normalizedText(item.logMessage, false)
    const breakpoint: StoredDebugBreakpoint = {
      path,
      line: item.line,
      ...(condition === undefined ? {} : { condition }),
      ...(hitCondition === undefined ? {} : { hitCondition }),
      ...(logMessage === undefined ? {} : { logMessage }),
    }
    // 重复条目后者覆盖前者，但顺序按首次出现的位置，保持用户建立断点的顺序。
    unique.set(`${path}:${String(item.line)}`, breakpoint)
  }
  return {
    workspaceRoot: raw.workspaceRoot,
    breakpoints: [...unique.values()],
    muted: raw.muted === true,
    updatedAt: raw.updatedAt,
  }
}

/**
 * 规范化可选文本：条件 / 命中次数去首尾空白（空串 = 未设置）；日志消息只把全空白
 * 视为未设置，有效消息保留原样。
 */
function normalizedText(value: unknown, trim: boolean): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value.trim() === '') return undefined
  return trim ? value.trim() : value
}

/**
 * 打开存储域。
 *
 * 返回 undefined 表示存储不可用 —— 调用方要能在**纯内存**模式下工作（和运行记录 /
 * 运行配置同一策略：存储挂了不能整个调试不能用）。
 *
 * @param ctx - 带 storageDomain 的上下文。
 * @returns 存储句柄，或 undefined。
 */
export async function openBreakpointStore(ctx: Context): Promise<BreakpointStore | undefined> {
  const facility = ctx.get('storageDomain')
  if (facility === undefined) return undefined

  let domain
  try {
    domain = await facility.open(debugBreakpointDomain)
  } catch (cause) {
    ctx.logger.warn(
      `devtools: opening ${DEBUG_BREAKPOINTS_DOMAIN} failed; breakpoints stay in memory only: ${String(cause)}`,
    )
    return undefined
  }
  const table = domain.table('workspaces')
  return {
    load: () => {
      const out: StoredBreakpointFile[] = []
      for (const [key, value] of table.entries()) {
        const file = reviveBreakpointFile(value)
        if (file === undefined) continue
        out.push({ key, file })
      }
      return out
    },
    save: async (key, file) => {
      await table.put(key, file)
    },
    remove: async (key) => {
      await table.delete(key)
    },
    close: () => domain.close(),
  }
}

/**
 * 工作区根的持久化 key（与运行配置同一个哈希，便于排查）。
 *
 * @param root - 工作区根绝对路径。
 * @returns 形如 `ws_1a2b3c4d5e6f`。
 */
export function breakpointWorkspaceKeyOf(root: string): string {
  return workspaceIdOf(root)
}
