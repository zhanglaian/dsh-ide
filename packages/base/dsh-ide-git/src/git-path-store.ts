/**
 * 「Git 路径」的**用户设置**持久化。
 *
 * 和 AI 提交信息设置一样，它属于“用户随时想改”的东西：放在 loader 配置里改完
 * 要重启 DSH，而手动指定 Git 路径正是为了不重启就恢复。所以走 storageDomain：
 * 同步读、异步写、跨重启保留。
 *
 * 单独一个域（而不是塞进 commit-message 的设置记录）：提交信息那边的
 * `reset: true` 会删掉整条记录，混在一起会顺手把 Git 路径也清掉。
 *
 * ⚠️ 存储是**可选**的：打不开就纯内存跑（改完本次运行有效，重启就没了），
 * 不能因为存储挂了整个 Git 面板不能用。
 */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Context } from '@deepseek-ai/cordis'

/** 域名（落盘文件名 = `<name>.json`，住在 profile 的 storages 目录里）。 */
export const GIT_PATH_DOMAIN = 'devtools_git_path'

/**
 * 存下来的用户设置。
 *
 * 缺 `path` = 没有手动覆盖（自动查找）。
 */
export interface StoredGitPathSettings {
  readonly path?: string | undefined
}

/** 记录 schema。 */
const settingsSchema = z.object({
  path: z.string().optional(),
})

/** 域声明。 */
export const gitPathDomain = defineDomain({
  name: GIT_PATH_DOMAIN,
  version: 1,
  layout: 'single',
  tables: {
    settings: domainTable<string, StoredGitPathSettings>(settingsSchema),
  },
})

/** 表里那条设置的 key。 */
const SETTINGS_KEY = 'settings'

/** 打开后的句柄。 */
export interface GitPathStore {
  /**
   * 读用户设置的路径（同步，内存里的权威值）。
   * @returns 手动路径；没保存过 / 空串时 undefined（自动查找）。
   */
  read(): string | undefined
  /**
   * 写入手动路径。
   * @param path - 规范化后的非空路径。
   */
  write(path: string): Promise<void>
  /**
   * 删除记录，回到自动查找。
   * @returns 之前是否存在。
   */
  reset(): Promise<boolean>
  /** 关掉域（插件卸载时调）。 */
  close(): Promise<void>
}

/**
 * 打开 Git 路径设置存储。
 *
 * @param ctx - 上下文；`storageDomain` 不在 inject 列表里，所以用 `get` 可选读。
 * @returns 存储句柄；存储不可用时 undefined（调用方退回纯内存）。
 */
export async function openGitPathStore(ctx: Context): Promise<GitPathStore | undefined> {
  const facility = ctx.get('storageDomain')
  if (facility === undefined) return undefined

  let domain
  try {
    domain = await facility.open(gitPathDomain)
  } catch (cause) {
    ctx.logger.warn(
      `devtools-git: opening ${GIT_PATH_DOMAIN} failed; Git path stays in memory only: ${String(cause)}`,
    )
    return undefined
  }
  const table = domain.table('settings')
  return {
    read: () => {
      const record = table.get(SETTINGS_KEY)
      if (record === undefined || typeof record.path !== 'string') return undefined
      const path = record.path.trim()
      return path === '' ? undefined : path
    },
    write: async (path) => {
      await table.put(SETTINGS_KEY, { path })
    },
    reset: () => table.delete(SETTINGS_KEY),
    close: () => domain.close(),
  }
}
