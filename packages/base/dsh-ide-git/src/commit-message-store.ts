/**
 * 「AI 写提交信息」的**用户设置**持久化。
 *
 * ## 为什么用 storageDomain 而不是 loader 配置
 *
 * 模型和提示词是**用户随时想改**的东西。loader 配置（`cordis.patch.yml` 里的
 * `config:` 段）改完要重启 dsh web 才生效，把"换个模型"变成"重启一次"是不能接受的。
 * `storageDomain` 是本仓库已有的落盘通道（`dsh-ide-runs` 的历史记录、
 * 端口快照都走它），同步读、异步写、跨重启保留，正好。
 *
 * 两层的关系：
 *
 * - **loader 配置**（`GitConfig.commitMessage*`）= 部署默认值（可以给团队烤一份默认提示词）
 * - **这里存的值** = 用户在设置页改过的值，**整份覆盖** loader 默认
 * - 点「恢复默认」= 删掉这条记录，回到 loader 默认
 *
 * ⚠️ 存储是**可选**的：打不开就纯内存跑（设置改完重启就没了），
 * 不能因为存储挂了整个插件不能用 —— 和 `dsh-ide-runs` 的 `openRunStore`
 * 同一条纪律。
 */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Context } from '@deepseek-ai/cordis'

/** 域名（落盘文件名 = `<name>.json`，住在 profile 的 storages 目录里）。 */
export const COMMIT_MESSAGE_DOMAIN = 'devtools_git_commit_message'

/**
 * 存下来的用户设置。
 *
 * **稀疏**：只有用户真正覆盖过的键才在记录里；缺键 = 这一项跟着 loader 默认走。
 * 这样单行「恢复默认」可以只删一个键，而不是写回部署默认（以后部署默认变了，
 * 没覆盖过的项要能跟着走）。
 */
export interface StoredCommitMessageSettings {
  readonly enabled?: boolean | undefined
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
  readonly prompt?: string | undefined
}

/**
 * 记录 schema。
 *
 * 字段都是**可选**：一份记录就是用户层补丁。老版本存的是完整快照（五个键都有），
 * 这种记录仍然通过校验 —— 每个键都算一次用户覆盖，和当时的整包 `customized`
 * 语义一致。`reasoningEffort` 还是后加的，缺了就是"不给等级"，不是坏记录。
 */
const settingsSchema = z.object({
  enabled: z.boolean().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  prompt: z.string().optional(),
})

/**
 * 域声明。
 *
 * `single`：只有一条设置，整份存一个文档。坏记录**不能** `backup-and-skip`
 * （文档说得很清楚：`single` 布局没有单条文档可挪，会退回"整个域打不开"）——
 * 所以这里靠"读不出来就用 loader 默认"来兜底，不靠域自己修。
 */
export const commitMessageDomain = defineDomain({
  name: COMMIT_MESSAGE_DOMAIN,
  version: 1,
  layout: 'single',
  tables: {
    settings: domainTable<string, StoredCommitMessageSettings>(settingsSchema),
  },
})

/** 表里那条设置的 key。 */
const SETTINGS_KEY = 'settings'

/** 打开后的句柄。 */
export interface CommitMessageStore {
  /**
   * 读用户设置（同步，内存里的权威值）。
   * @returns 用户保存过的设置；没保存过时 undefined（用 loader 默认）。
   */
  read(): StoredCommitMessageSettings | undefined
  /**
   * 写入用户层补丁（稀疏）。
   * @param next - 只有用户覆盖过的键。
   */
  write(next: StoredCommitMessageSettings): Promise<void>
  /**
   * 删除记录，回到 loader 默认。
   * @returns 之前是否存在。
   */
  reset(): Promise<boolean>
  /** 关掉域（插件卸载时调）。 */
  close(): Promise<void>
}

/**
 * 打开设置存储。
 *
 * @param ctx - 上下文；`storageDomain` 不在 inject 列表里，所以用 `get` 可选读。
 * @returns 存储句柄；存储不可用时 undefined（调用方退回纯内存）。
 */
export async function openCommitMessageStore(ctx: Context): Promise<CommitMessageStore | undefined> {
  const facility = ctx.get('storageDomain')
  if (facility === undefined) return undefined

  let domain
  try {
    domain = await facility.open(commitMessageDomain)
  } catch (cause) {
    ctx.logger.warn(
      `devtools-git: opening ${COMMIT_MESSAGE_DOMAIN} failed; AI commit settings stay in memory only: ${String(cause)}`,
    )
    return undefined
  }
  const table = domain.table('settings')
  return {
    read: () => table.get(SETTINGS_KEY),
    write: async (next) => {
      await table.put(SETTINGS_KEY, next)
    },
    reset: () => table.delete(SETTINGS_KEY),
    close: () => domain.close(),
  }
}

/**
 * 二次校验一条读出来的记录。
 *
 * 域 schema 已经在落盘边界校验过，但内存模式（没有域）下调用方可能塞进
 * 任意形状 —— 这里统一过一遍，坏值一律当成"没设置过"。记录是稀疏的：
 * 认得的键里只要有一个类型不对，整条都不要（半份设置比没有更危险）。
 *
 * @param value - 待校验的值。
 * @returns 可用的用户层补丁；没有可用的键时 undefined。
 */
export function reviveCommitMessageSettings(value: unknown): StoredCommitMessageSettings | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = value as Record<string, unknown>
  const next: {
    enabled?: boolean | undefined
    provider?: string | undefined
    model?: string | undefined
    reasoningEffort?: string | undefined
    prompt?: string | undefined
  } = {}
  if ('enabled' in raw) {
    if (typeof raw.enabled !== 'boolean') return undefined
    next.enabled = raw.enabled
  }
  for (const key of ['provider', 'model', 'reasoningEffort', 'prompt'] as const) {
    if (!(key in raw)) continue
    if (typeof raw[key] !== 'string') return undefined
    next[key] = raw[key]
  }
  return Object.keys(next).length === 0 ? undefined : next
}
