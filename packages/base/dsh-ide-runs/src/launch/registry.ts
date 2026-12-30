/**
 * 运行配置的注册表：**内存是真相，存储是影子**。
 *
 * 写操作是"建 / 改 / 删"，不是"整表替换" —— 两个面板同时开着时不会互相回退。
 *
 * ## 为什么按**工作区根**索引，而不是按存储 key
 *
 * 存储 key 是路径哈希（`workspaceIdOf`），碰撞概率可忽略但代码要正确 ——
 * 读回来以 `workspaceRoot` 为准，撞了就顺延 `_1`、`_2`。
 *
 * ## 旧「启动列表」的迁移
 *
 * 扫描器退役后 plan 子系统已删除，但 `migrateFromPlan()` 还在：它把旧域里
 * 的列表迁成运行配置（**只读旧域**，迁完不改它）。见 `legacy-plan.ts`。
 */
import type { LaunchConfig, LaunchConfigFile } from './contract.js'
import type { DevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import type { LegacyPlan } from './legacy-plan.js'
import { anchorIdentity, makeConfigId, uniqueName } from './materialize.js'
import { configsFromPlan } from './migrate.js'
import { workspaceIdOf, type LaunchStore } from './store.js'

/** 空文档。 */
function emptyFile(root: string): LaunchConfigFile {
  return { workspaceRoot: root, configs: [], updatedAt: 0 }
}

/** 「从锚点建配置」的结果。 */
export interface AdoptResult {
  readonly config: LaunchConfig
  readonly reused: boolean
}

/** 运行配置注册表。 */
export class LaunchConfigRegistry {
  /** 工作区根 → 文档。 */
  private readonly files = new Map<string, LaunchConfigFile>()
  /** 工作区根 → 存储 key。 */
  private readonly keys = new Map<string, string>()
  /** 存储 key → 工作区根（哈希碰撞顺延用）。 */
  private readonly byKey = new Map<string, string>()
  /** 已经尝试过"从旧启动列表迁移"的工作区（避免每次读都重试）。 */
  private readonly migrated = new Set<string>()
  private store: LaunchStore | undefined

  /**
   * @param cap - 一个工作区最多几条配置（防重建/防 AI 写爆）。
   * @param log - 日志面（可空，单测不传）。
   */
  constructor(
    private readonly cap: number,
    private readonly log?: DevtoolsLog,
  ) {}

  /** 全部工作区（排查用）。 */
  all(): LaunchConfigFile[] {
    return [...this.files.values()]
  }

  /**
   * 读一个工作区的文档（**不落盘** —— 读不产生副作用）。
   * @param root - 工作区根绝对路径。
   * @returns 文档。
   */
  get(root: string): LaunchConfigFile {
    return this.files.get(root) ?? emptyFile(root)
  }

  /**
   * 读一条配置。
   * @param root - 工作区根。
   * @param id - 配置 id。
   * @returns 配置或 undefined。
   */
  find(root: string, id: string): LaunchConfig | undefined {
    return this.get(root).configs.find((config) => config.id === id)
  }

  /**
   * 建 / 改一条配置。
   *
   * `id` 为空 = 新建（生成 id、名字去重）；非空 = 覆盖同 id 的那条
   * （**保留 `createdAt` 和 `origin`** —— "什么时候建的""从哪来的"不该被
   * 一次编辑改掉）。
   * @param root - 工作区根。
   * @param draft - 配置（`id` 可为空）。
   * @param now - 时间戳（测试可注入）。
   * @returns 写好的配置。
   */
  async save(root: string, draft: LaunchConfig, now: number = Date.now()): Promise<LaunchConfig> {
    const current = this.get(root)
    const existing = draft.id === '' ? undefined : current.configs.find((config) => config.id === draft.id)

    if (existing !== undefined) {
      const updated: LaunchConfig = {
        ...draft,
        id: existing.id,
        createdAt: existing.createdAt,
        origin: draft.origin === 'dialog' ? existing.origin : draft.origin,
        updatedAt: new Date(now).toISOString(),
      }
      const configs = current.configs.map((config) => (config.id === existing.id ? updated : config))
      await this.write(root, { ...current, configs, updatedAt: now })
      return updated
    }

    if (this.cap > 0 && current.configs.length >= this.cap) {
      this.log?.warn(`runs: the run configuration list is at its limit (${String(this.cap)}); refusing to add another`)
      throw new Error(`the run configuration list is at its limit (${String(this.cap)})`)
    }

    const created: LaunchConfig = {
      ...draft,
      id: draft.id === '' ? makeConfigId(now) : draft.id,
      name: uniqueName(draft.name, current.configs.map((config) => config.name)),
      createdAt: draft.createdAt === '' ? new Date(now).toISOString() : draft.createdAt,
      updatedAt: new Date(now).toISOString(),
    }
    await this.write(root, { ...current, configs: [...current.configs, created], updatedAt: now })
    return created
  }

  /**
   * 删一条配置。不存在是 no-op（面板手里的列表可能已经旧了）。
   * @param root - 工作区根。
   * @param id - 配置 id。
   * @returns 删后的文档。
   */
  async remove(root: string, id: string): Promise<LaunchConfigFile> {
    const current = this.get(root)
    const configs = current.configs.filter((config) => config.id !== id)
    if (configs.length === current.configs.length) return current
    return this.write(root, { ...current, configs, updatedAt: Date.now() })
  }

  /**
   * 「gutter ▶ 点一下」：有同锚点配置就复用，没有就建一条并**落盘**。
   *
   * ★ 这是"首次点击即创建并保存配置"的实现点。同锚点**不重复建**：
   * 用户点两次应该得到同一个配置，而不是 `OrderServiceApplication (2)`。
   * @param root - 工作区根。
   * @param config - 由锚点 materialize 出来的配置（`id` 为空）。
   * @param now - 时间戳。
   * @returns 结果。
   */
  async adopt(root: string, config: LaunchConfig, now: number = Date.now()): Promise<AdoptResult> {
    const identity = anchorIdentity(config)
    if (identity === undefined) {
      const saved = await this.save(root, config, now)
      return { config: saved, reused: false }
    }
    const current = this.get(root)
    const existing = current.configs.find((item) => anchorIdentity(item) === identity)
    if (existing !== undefined) return { config: existing, reused: true }
    const saved = await this.save(root, config, now)
    return { config: saved, reused: false }
  }

  /**
   * 从旧「启动列表」迁移（**只在这个工作区一条配置都没有时**做一次）。
   *
   * 迁移完旧域**一个字节都不改**（它是只读的源），所以迁错了还能人工对照。
   * 在这里打一条 info 日志：用户升级后第一次打开面板就能在宿主日志里看到
   * "迁了 N 条"，而不是凭空多出一堆配置。
   * @param root - 工作区根。
   * @param plan - 旧启动列表（来自 `legacy-plan.ts` 的只读读取器）。
   * @param now - 时间戳。
   * @returns 迁移出来的条数（0 = 没迁）。
   */
  async migrateFromPlan(
    root: string,
    plan: LegacyPlan,
    now: number = Date.now(),
    mappings: readonly import('../domain/contracts.js').LegacyPlanMapping[] = [],
  ): Promise<number> {
    if (this.migrated.has(root)) return 0
    this.migrated.add(root)
    const current = this.get(root)
    if (current.configs.length > 0) return 0
    if (plan.entries.length === 0) return 0

    const configs = configsFromPlan(plan, now, mappings)
    await this.write(root, {
      workspaceRoot: root,
      configs: this.cap > 0 ? configs.slice(0, this.cap) : configs,
      updatedAt: now,
    })
    this.log?.info(
      `runs: migrated ${String(configs.length)} launch-list entr${configs.length === 1 ? 'y' : 'ies'} into run configurations`,
    )
    return configs.length
  }

  /**
   * 接上存储（可能没有；没有就纯内存）。
   * @param store - 存储句柄。
   */
  attachStore(store: LaunchStore | undefined): void {
    this.store = store
    if (store === undefined) return
    for (const { key, file } of store.load()) {
      if (this.keys.has(file.workspaceRoot)) {
        this.log?.warn(
          `runs: duplicate workspace record in the run configurations (${file.workspaceRoot}); keeping the one read first`,
        )
        continue
      }
      this.files.set(file.workspaceRoot, file)
      this.keys.set(file.workspaceRoot, key)
      this.byKey.set(key, file.workspaceRoot)
    }
  }

  /**
   * 算一个工作区该用哪把存储 key（碰撞时顺延）。
   * @param root - 工作区根。
   * @returns 存储 key。
   */
  private keyFor(root: string): string {
    const existing = this.keys.get(root)
    if (existing !== undefined) return existing
    const base = workspaceIdOf(root)
    let candidate = base
    for (let n = 1; n <= 50; n += 1) {
      const occupant = this.byKey.get(candidate)
      if (occupant === undefined || occupant === root) return candidate
      candidate = `${base}_${String(n)}`
    }
    this.log?.warn(`runs: more than 50 workspace hash collisions; ${root} still uses ${candidate}`)
    return candidate
  }

  /**
   * 内存更新 + 落盘（落盘失败只记日志：存储是影子）。
   * @param root - 工作区根。
   * @param file - 新文档。
   * @returns 写好的文档。
   */
  private async write(root: string, file: LaunchConfigFile): Promise<LaunchConfigFile> {
    this.files.set(root, file)
    const key = this.keyFor(root)
    this.keys.set(root, key)
    this.byKey.set(key, root)
    if (this.store !== undefined) {
      try {
        await this.store.save(key, file)
      } catch (cause) {
        this.log?.warn(`runs: failed to persist the run configurations (they are still in memory): ${String(cause)}`)
      }
    }
    return file
  }
}
