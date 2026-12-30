/**
 * 页面与配置来源之间的**读写管线**（无 React 状态的纯 store + 一个 hook）。
 *
 * ## 它负责什么
 *
 * 1. 跟着 `IdeConfigRegistry` 的登记变化维护"组 → 状态"表；
 * 2. 每组一个 `IdeConfigSource`：挂载时读、失败可重试、有 `subscribe` 的跟着刷新；
 * 3. 写入策略：`boolean` / `enum` / `number` 立即写 + **乐观更新**，失败回滚并把
 *    可读原因挂到那一行上；`reset` 不做乐观更新 —— 失败就保留现状（票 03）。
 * 4. 同一组内的写与 reset **串行**：后一个动作等前一个来源调用结束，避免并发
 *    覆盖（例如用户快速连点两次开关）。
 *
 * ## 为什么快照是"基础快照 + 待确认补丁"
 *
 * 乐观更新不能只改 UI 的副本：写请求回来时来源会返回**服务器快照**，若直接用它
 * 覆盖，会把同时排队的另一个乐观补丁也抹掉。所以这里保留 `base`（最后一次来源
 * 确认的快照）和 `pending`（还没回来的补丁），界面快照永远是"base 上叠 pending"。
 * 写失败 = 从 pending 里拿掉那一条，界面自然回到 base。
 */
import {
  describeIdeConfigError,
  type IdeConfigGroup,
  type IdeConfigPatch,
  type IdeConfigRegistry,
  type IdeConfigSnapshot,
  type IdeConfigValue,
} from '@zhangzhian/dsh-ide-shared/ide-config'
import { useSyncExternalStore } from 'react'
import { ideConfigRegistry } from './service.js'

/** 页面订阅的存储快照。 */
export interface IdeConfigStoreView {
  /** 登记簿里的组（order 升序、引用稳定）。 */
  readonly groups: readonly IdeConfigGroup[]
  /** 已读到的组快照；没有读过的组不在这里（投影按 loading 处理）。 */
  readonly snapshots: ReadonlyMap<string, IdeConfigSnapshot>
  /** 每个组、每个键最近一次失败的可读原因（行内错误）。 */
  readonly errors: ReadonlyMap<string, ReadonlyMap<string, string>>
}

/** 一组在 store 里的状态。 */
interface GroupEntry {
  readonly group: IdeConfigGroup
  /** 来源确认过的最新快照。 */
  base: IdeConfigSnapshot | undefined
  /** 已发出、还没结束的乐观补丁（按发出顺序）。 */
  readonly pending: IdeConfigPatch[]
  /** 行内错误：键 → 可读原因。 */
  readonly errors: Map<string, string>
  /** 来源变更订阅的退订闭包（没有 subscribe 的来源为 undefined）。 */
  unsubscribe: (() => void) | undefined
  /** 读请求序号：后发起的读覆盖先发起的（丢弃迟到结果）。 */
  readToken: number
  /** 同组写/重置的串行队列。 */
  queue: Promise<void>
}

/** 没有快照时的空快照（只在拼乐观补丁时用到）。 */
function emptySnapshot(): IdeConfigSnapshot {
  return { status: 'loading', values: {}, overrides: new Set() }
}

/**
 * 在基础快照上叠一串补丁。
 *
 * 补丁里 `undefined` = 删除该键（回到默认），其余值 = 用户层覆盖。
 *
 * @param base - 基础快照。
 * @param patches - 按顺序叠加的补丁。
 * @returns 叠好的快照（不改 `base`）。
 */
function applyPatches(base: IdeConfigSnapshot, patches: readonly IdeConfigPatch[]): IdeConfigSnapshot {
  const values: Record<string, IdeConfigValue | undefined> = { ...base.values }
  const overrides = new Set(base.overrides)
  for (const patch of patches) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) {
        delete values[key]
        overrides.delete(key)
      } else {
        values[key] = value
        overrides.add(key)
      }
    }
  }
  return { ...base, values, overrides }
}

/** 读写管线。 */
class IdeConfigStore {
  /** 组 id → 状态。 */
  private readonly entries = new Map<string, GroupEntry>()
  private readonly listeners = new Set<() => void>()
  private revisionCount = 0
  private cached: IdeConfigStoreView | undefined
  private cachedRevision = -1
  /** 页面是否已挂载（决定要不要主动读来源、订阅来源变化）。 */
  private active = false

  /**
   * @param registry - 分组登记簿（运行时的模块级单例）。
   */
  constructor(private readonly registry: IdeConfigRegistry) {
    registry.subscribe(() => {
      this.syncGroups()
      this.touch()
    })
    this.syncGroups()
  }

  /**
   * 订阅 store 快照变化。
   *
   * @param listener - 变化回调。
   * @returns 退订闭包。
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 当前快照（引用只在变化时换）。
   *
   * @returns 页面可直接用的视图。
   */
  view(): IdeConfigStoreView {
    if (this.cached !== undefined && this.cachedRevision === this.revisionCount) return this.cached
    const groups = this.registry.groups()
    const snapshots = new Map<string, IdeConfigSnapshot>()
    const errors = new Map<string, ReadonlyMap<string, string>>()
    for (const [id, entry] of this.entries) {
      const snapshot = this.snapshotOf(entry)
      if (snapshot !== undefined) snapshots.set(id, snapshot)
      if (entry.errors.size > 0) errors.set(id, new Map(entry.errors))
    }
    this.cached = { groups, snapshots, errors }
    this.cachedRevision = this.revisionCount
    return this.cached
  }

  /**
   * 页面挂载：读所有组、订来源变化。
   *
   * @returns 卸载回调（退订所有来源）。
   */
  start(): () => void {
    this.active = true
    this.syncGroups()
    for (const entry of this.entries.values()) {
      this.subscribeSource(entry)
      void this.read(entry)
    }
    return () => {
      this.active = false
      for (const entry of this.entries.values()) {
        entry.unsubscribe?.()
        entry.unsubscribe = undefined
      }
    }
  }

  /**
   * 读所有组并等它们结束（测试预载 + 页面挂载时用；页面不 await）。
   *
   * 读失败在内部转成 `status: 'error'`，不会 reject —— 一组的失败不影响其它组。
   *
   * @returns 全部组读完。
   */
  async loadAll(): Promise<void> {
    this.syncGroups()
    await Promise.all([...this.entries.values()].map((entry) => this.read(entry)))
  }

  /**
   * 写一组（乐观更新 + 失败回滚 + 同组串行）。
   *
   * @param groupId - 组 id。
   * @param patch - 键值补丁（`undefined` = 删除）。
   * @returns 来源调用成功时为 true；失败时已回滚并记下行内错误。
   */
  write(groupId: string, patch: IdeConfigPatch): Promise<boolean> {
    const entry = this.entries.get(groupId)
    if (entry === undefined) return Promise.resolve(false)
    const keys = Object.keys(patch)
    // 先发起、后回来的读是旧状态：写字开始后它不能再覆盖来源返回的新快照。
    entry.readToken += 1
    for (const key of keys) entry.errors.delete(key)
    entry.pending.push(patch)
    this.touch()
    return this.enqueue(entry, async () => {
      try {
        entry.base = await entry.group.source.write(patch)
        this.removePending(entry, patch)
        for (const key of keys) entry.errors.delete(key)
        this.touch()
        return true
      } catch (error) {
        this.removePending(entry, patch)
        for (const key of keys) entry.errors.set(key, describeIdeConfigError(error))
        this.touch()
        return false
      }
    })
  }

  /**
   * 恢复默认（不做乐观更新：失败保留现状）。
   *
   * @param groupId - 组 id。
   * @param keys - 要重置的键。
   * @returns 来源调用成功时为 true。
   */
  reset(groupId: string, keys: readonly string[]): Promise<boolean> {
    const entry = this.entries.get(groupId)
    const unique = [...new Set(keys)]
    if (entry === undefined) return Promise.resolve(false)
    if (unique.length === 0) return Promise.resolve(true)
    // 同 write：重置开始后，之前发起的读结果已经过期。
    entry.readToken += 1
    return this.enqueue(entry, async () => {
      try {
        entry.base = await entry.group.source.reset(unique)
        for (const key of unique) entry.errors.delete(key)
        this.touch()
        return true
      } catch (error) {
        for (const key of unique) entry.errors.set(key, describeIdeConfigError(error))
        this.touch()
        return false
      }
    })
  }

  /**
   * 整组恢复默认：把快照里报告的 overridden 键交给来源。
   *
   * `readonly` 行没有写入口，即使来源把它们列进 overrides 也不重置。
   *
   * @param groupId - 组 id。
   * @returns 来源调用成功时为 true。
   */
  resetGroup(groupId: string): Promise<boolean> {
    const entry = this.entries.get(groupId)
    if (entry === undefined) return Promise.resolve(false)
    const snapshot = this.snapshotOf(entry)
    if (snapshot === undefined) return Promise.resolve(true)
    const keys = entry.group.fields
      .filter((field) => field.type !== 'readonly' && snapshot.overrides.has(field.key))
      .map((field) => field.key)
    return this.reset(groupId, keys)
  }

  /**
   * 重试一组：回到 loading 再读。
   *
   * @param groupId - 组 id。
   * @returns 读完。
   */
  retry(groupId: string): Promise<void> {
    const entry = this.entries.get(groupId)
    if (entry === undefined) return Promise.resolve()
    return this.read(entry, true)
  }

  /** 让"组 → 状态"表与登记簿一致；挂载期间新出现的组立刻读取。 */
  private syncGroups(): void {
    const groups = this.registry.groups()
    const live = new Set(groups.map((group) => group.id))
    for (const [id, entry] of this.entries) {
      if (live.has(id)) continue
      entry.unsubscribe?.()
      this.entries.delete(id)
    }
    for (const group of groups) {
      if (this.entries.has(group.id)) continue
      const entry: GroupEntry = {
        group,
        base: undefined,
        pending: [],
        errors: new Map(),
        unsubscribe: undefined,
        readToken: 0,
        queue: Promise.resolve(),
      }
      this.entries.set(group.id, entry)
      if (this.active) {
        this.subscribeSource(entry)
        void this.read(entry)
      }
    }
  }

  /** 订阅来源变化；没有 `subscribe` 的来源只在挂载/重试时读。 */
  private subscribeSource(entry: GroupEntry): void {
    if (entry.unsubscribe !== undefined) return
    const subscribe = entry.group.source.subscribe
    if (subscribe === undefined) return
    entry.unsubscribe = subscribe.call(entry.group.source, () => {
      void this.read(entry)
    })
  }

  /**
   * 读一组。
   *
   * @param entry - 组状态。
   * @param showLoading - 重试时先把状态换成 loading（首次读本来就是 loading）。
   * @returns 读完（失败已转成 error 快照）。
   */
  private async read(entry: GroupEntry, showLoading = false): Promise<void> {
    const token = ++entry.readToken
    if (showLoading) {
      entry.base = {
        status: 'loading',
        values: entry.base?.values ?? {},
        overrides: entry.base?.overrides ?? new Set(),
      }
      this.touch()
    }
    try {
      const snapshot = await entry.group.source.read()
      if (entry.readToken !== token) return
      entry.base = snapshot
      entry.errors.clear()
      this.touch()
    } catch (error) {
      if (entry.readToken !== token) return
      entry.base = {
        status: 'error',
        values: entry.base?.values ?? {},
        overrides: entry.base?.overrides ?? new Set(),
        error: describeIdeConfigError(error),
      }
      this.touch()
    }
  }

  /** 当前界面快照 = base 上叠还没确认的补丁。 */
  private snapshotOf(entry: GroupEntry): IdeConfigSnapshot | undefined {
    if (entry.base === undefined && entry.pending.length === 0) return undefined
    const base = entry.base ?? emptySnapshot()
    return entry.pending.length === 0 ? base : applyPatches(base, entry.pending)
  }

  /** 从待确认列表里拿掉一条（按引用，不按内容）。 */
  private removePending(entry: GroupEntry, patch: IdeConfigPatch): void {
    const index = entry.pending.indexOf(patch)
    if (index !== -1) entry.pending.splice(index, 1)
  }

  /**
   * 把任务接到同组队列尾部，返回任务自己的结果。
   *
   * 队列本身吞掉 rejection：前一个失败不能卡死后面的动作。
   */
  private enqueue<T>(entry: GroupEntry, task: () => Promise<T>): Promise<T> {
    const run = entry.queue.then(task, task)
    entry.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 换一代快照并通知。 */
  private touch(): void {
    this.revisionCount += 1
    for (const listener of [...this.listeners]) listener()
  }
}

/** 运行时唯一的读写管线（与 `ctx.ideConfig` 共用同一个登记簿）。 */
export const ideConfigStore = new IdeConfigStore(ideConfigRegistry)

/** 订阅 store（`useSyncExternalStore` 用）。 */
function subscribeStore(listener: () => void): () => void {
  return ideConfigStore.subscribe(listener)
}

/** 读 store 快照（客户端与服务端渲染共用）。 */
function storeView(): IdeConfigStoreView {
  return ideConfigStore.view()
}

/**
 * 页面用的存储快照（React 版）。
 *
 * @returns 稳定快照。
 */
export function useIdeConfigStoreView(): IdeConfigStoreView {
  return useSyncExternalStore(subscribeStore, storeView, storeView)
}

/**
 * 读所有组并等待结束。
 *
 * 页面挂载时不 await（走 `startIdeConfig`）；测试预载用这个。
 *
 * @returns 全部组读完。
 */
export function loadIdeConfig(): Promise<void> {
  return ideConfigStore.loadAll()
}

/**
 * 页面挂载：开始读来源并订阅它们。
 *
 * @returns 卸载回调。
 */
export function startIdeConfig(): () => void {
  return ideConfigStore.start()
}

/**
 * 写一组。
 *
 * @param groupId - 组 id。
 * @param patch - 键值补丁。
 * @returns 成功与否。
 */
export function writeIdeConfig(groupId: string, patch: IdeConfigPatch): Promise<boolean> {
  return ideConfigStore.write(groupId, patch)
}

/**
 * 行级恢复默认。
 *
 * @param groupId - 组 id。
 * @param key - 行键。
 * @returns 成功与否。
 */
export function resetIdeConfigRow(groupId: string, key: string): Promise<boolean> {
  return ideConfigStore.reset(groupId, [key])
}

/**
 * 整组恢复默认。
 *
 * @param groupId - 组 id。
 * @returns 成功与否。
 */
export function resetIdeConfigGroup(groupId: string): Promise<boolean> {
  return ideConfigStore.resetGroup(groupId)
}

/**
 * 重试一组。
 *
 * @param groupId - 组 id。
 * @returns 读完。
 */
export function retryIdeConfigGroup(groupId: string): Promise<void> {
  return ideConfigStore.retry(groupId)
}
