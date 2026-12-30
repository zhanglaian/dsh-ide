/**
 * 「运行配置」面板的状态（客户端单例，按 session 隔离）。
 *
 * 模块级 Map + `useSyncExternalStore`：面板挂在平台的槽里，拿不到共同的
 * React 祖先，往外壳塞 provider 不是组件包能做的事。
 *
 * ## 这里为什么**不做乐观更新**
 *
 * 建/改/删一条配置都要宿主落盘（storageDomain），失败必须有话说。先改本地再
 * 回滚的实现一旦漏了某条分支，用户看到的就是"保存成功了，重启后又没了" ——
 * 这类 bug 的成本远高于多等 20ms。所以：**请求 → 用宿主返回的文档覆盖本地**。
 *
 * ## 运行实例不在这个 store 里
 *
 * 实例来自 `runs/live` 流（`live-store.ts` 已经在订阅了）。这里只存配置，
 * 面板把两份数据按 `RunRecord.configId` 对上 —— 一份数据只有一个来源。
 */
import { useCallback, useSyncExternalStore } from 'react'
import type { LaunchAnchorRequest, LaunchConfig, LaunchConfigFile } from '../launch/contract.js'
import type { RunRecord, LaunchRequestMode } from '../contract.js'
import { attemptSlotKeyOf, clearLaunchAttempt } from './launch-attempts.js'
import { runsClient } from './remote.js'
import { launchConfiguredRun } from './run-launch.js'
import { t } from './locale/index.js'

/** 面板看到的一帧状态。 */
export interface LaunchStoreState {
  /** 配置列表（宿主是真相，这里只是它的一份快照）。 */
  readonly configs: readonly LaunchConfig[]
  /** 第一次加载完成前是 true。 */
  readonly loading: boolean
  /** 最近一次失败的人话（成功一次就清掉）。 */
  readonly error?: string
  /** 一句"做成了什么"（几秒后自动消失）。 */
  readonly notice?: string
  /** 正在跑的动作（`run:<id>` / `save` / `delete:<id>`），按钮据此禁用。 */
  readonly busy?: string
}

/** 一个 session 的共享状态。 */
interface Entry {
  state: LaunchStoreState
  readonly listeners: Set<() => void>
  /** 第一次挂载拉一次；之后由动作驱动（不轮询 —— 配置不会自己变）。 */
  started: boolean
  /** 提示语的定时器（新提示顶掉旧的）。 */
  noticeTimer: ReturnType<typeof setTimeout> | undefined
}

const entries = new Map<string, Entry>()

/**
 * 取（或建）一个 session 的条目。
 * @param sessionId - 会话 id。
 * @returns 条目。
 */
function entryOf(sessionId: string): Entry {
  const existing = entries.get(sessionId)
  if (existing !== undefined) return existing
  const created: Entry = {
    state: { configs: [], loading: true },
    listeners: new Set(),
    started: false,
    noticeTimer: undefined,
  }
  entries.set(sessionId, created)
  return created
}

/**
 * 改状态并通知。
 * @param entry - 条目。
 * @param patch - 要合并的字段。
 */
function patch(entry: Entry, next: Partial<LaunchStoreState>): void {
  entry.state = { ...entry.state, ...next }
  for (const listener of entry.listeners) listener()
}

/**
 * 把一份宿主文档摊成状态（`notice` / `busy` 由动作自己管，不在这里清）。
 * @param entry - 条目。
 * @param file - 宿主返回的文档。
 */
function applyFile(entry: Entry, file: LaunchConfigFile): void {
  patch(entry, { configs: file.configs, loading: false, error: undefined })
}

/**
 * 出一句提示（几秒后自动收掉）。
 * @param entry - 条目。
 * @param notice - 文案。
 */
function notify(entry: Entry, notice: string): void {
  if (entry.noticeTimer !== undefined) clearTimeout(entry.noticeTimer)
  patch(entry, { notice })
  entry.noticeTimer = setTimeout(() => {
    patch(entry, { notice: undefined })
    entry.noticeTimer = undefined
  }, 3200)
}

/**
 * 一个错误的可读文本。
 * @param cause - 任意抛出物。
 * @returns 人话。
 */
function reasonOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** store 暴露给面板的动作。 */
export interface LaunchActions {
  /** 重新从宿主读（第一次挂载、或用户点重试）。 */
  refresh(): void
  /** 建 / 改一条配置。 */
  save(draft: LaunchConfig): Promise<boolean>
  /** 删一条。 */
  remove(id: string): Promise<void>
  /** 跑 / 调试一条（请求侧模式；`dev` = 双轨期 legacy 热更新启动）。 */
  run(id: string, mode: LaunchRequestMode): Promise<void>
  /** 出一句提示（几秒后自动消失）。 */
  notice(message: string): void
  /** 把"跑失败了"这类外部错误显示出来。 */
  fail(message: string): void
  /** 清掉旧的提示 / 错误（打开或取消编辑时用，避免把上一次失败误显示成表单错误）。 */
  clearError(): void
}

/**
 * 从宿主拉一次配置（hook 的 refresh 与 gutter 的"建完刷新"共用）。
 * @param sessionId - 会话 id。
 * @param entry - 条目。
 */
function load(sessionId: string, entry: Entry): void {
  const client = runsClient()
  if (client === undefined) {
    patch(entry, { loading: false, error: t('panel.clientConnectedHost') })
    return
  }
  patch(entry, { loading: entry.state.configs.length === 0 })
  // 远端调用失败走 rejected promise（下面的 `.catch`）；本仓既有约定不额外包一层
  // 同步 try/catch —— 端点不存在属于版本不匹配，由 `.catch` 同一处收成错误态。
  void client.runs
    .launchList(sessionId)
    .then((result) => {
      if (!result.ok) {
        patch(entry, { loading: false, error: result.error.message })
        return
      }
      applyFile(entry, result.value)
    })
    .catch((cause: unknown) => {
      patch(entry, { loading: false, error: reasonOf(cause) })
    })
}

/**
 * 让这个 session 的面板重新拉一次（gutter 建完配置后用）。
 * @param sessionId - 会话 id。
 */
export function refreshLaunchConfigs(sessionId: string): void {
  const entry = entries.get(sessionId)
  if (entry !== undefined) load(sessionId, entry)
}

/**
 * 把一次**非面板发起**的动作失败显示到运行页（票 09）。
 *
 * `openConfig()`（gutter 菜单的「打开运行配置」）是跨 bundle 的 `void` 方法：
 * 异步建配置失败时没有返回值可给，又不能静默 —— 写进运行配置面板的错误区，
 * 用户打开面板就能看到原因（同时调用方 console.warn 留痕）。
 *
 * @param sessionId - 会话 id。
 * @param message - 给人看的原因。
 */
export function reportLaunchError(sessionId: string, message: string): void {
  patch(entryOf(sessionId), { error: message })
}

/**
 * 保证这个会话的配置**至少拉过一次**（幂等；不轮询 —— 配置不会自己变）。
 *
 * 为什么需要给非 React 调用方：路由驱动要知道「哪条配置是服务成员」，但运行页
 * 不一定挂着（用户可能只开了底部工具窗）。没有配置缓存时成员身份一律按 false，
 * 服务成员的启动会被路由到运行窗 —— 所以驱动装上时先确保加载。
 * @param sessionId - 会话 id。
 */
export function ensureLaunchConfigs(sessionId: string): void {
  const entry = entryOf(sessionId)
  if (entry.started) return
  entry.started = true
  queueMicrotask(() => load(sessionId, entry))
}

/**
 * **测试用**：直接把一帧配置写进 store（SSR 没有 effect、也不走 remote 往返）。
 *
 * 票 03 的服务窗 SSR 要先注入「哪些配置是服务成员」才能算出服务树与服务会话
 * 页签；与 `live-store.ts` 的 `setLiveRunsForTest` 同一套路 —— 只是测试注入点，
 * 运行时装配（第一次挂载 `ensureLaunchConfigs` 拉宿主文档）不受影响。
 *
 * @param sessionId - 会话 id。
 * @param configs - 要写入的配置列表。
 */
export function setLaunchConfigsForTest(sessionId: string, configs: readonly LaunchConfig[]): void {
  patch(entryOf(sessionId), { configs, loading: false })
}

/**
 * 订阅某个 session 的配置变化（gutter 用它重画图标颜色）。
 * @param sessionId - 会话 id。
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribeLaunchConfigs(sessionId: string, listener: () => void): () => void {
  const entry = entryOf(sessionId)
  entry.listeners.add(listener)
  return () => {
    entry.listeners.delete(listener)
  }
}

/**
 * 某个文件里**已经建过配置**的锚点行号（gutter 同步调用）。
 * @param sessionId - 会话 id。
 * @param file - 工作区相对路径。
 * @returns 行号（没有锚点的配置不出现）。
 */
export function configuredLinesOf(sessionId: string, file: string): number[] {
  const normalized = file.replaceAll('\\', '/')
  const configs = entries.get(sessionId)?.state.configs ?? []
  const lines: number[] = []
  for (const config of configs) {
    if (config.anchor?.file.replaceAll('\\', '/') !== normalized) continue
    if (config.anchor.line !== undefined) lines.push(config.anchor.line)
  }
  return lines
}

/**
 * 订阅一个 session 的状态。
 * @param sessionId - 会话 id。
 * @returns 状态 + 动作。
 */
export function useLaunchConfigs(sessionId: string): { state: LaunchStoreState; actions: LaunchActions } {
  const entry = entryOf(sessionId)
  const state = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        entry.listeners.add(listener)
        return () => entry.listeners.delete(listener)
      },
      [entry],
    ),
    () => entry.state,
    () => entry.state,
  )

  const refresh = useCallback((): void => {
    const client = runsClient()
    if (client === undefined) {
      patch(entry, { loading: false, error: t('panel.clientConnectedHost') })
      return
    }
    patch(entry, { loading: entry.state.configs.length === 0 })
    // 与 `load()` 同一约定：远端失败是 rejected promise，由 `.catch` 收成错误态。
    void client.runs
      .launchList(sessionId)
      .then((result) => {
        if (!result.ok) {
          patch(entry, { loading: false, error: result.error.message })
          return
        }
        applyFile(entry, result.value)
      })
      .catch((cause: unknown) => {
        patch(entry, { loading: false, error: reasonOf(cause) })
      })
  }, [entry, sessionId])

  // 第一次挂载自动拉一次；同一 session 的第二个面板不会重复拉。
  ensureLaunchConfigs(sessionId)

  const actions: LaunchActions = {
    refresh,
    async save(draft) {
      const client = runsClient()
      if (client === undefined) {
        patch(entry, { error: t('panel.clientConnectedHost') })
        return false
      }
      patch(entry, { busy: 'save', error: undefined })
      try {
        const result = await client.runs.launchSave(sessionId, draft)
        if (!result.ok) {
          patch(entry, { busy: undefined, error: result.error.message })
          return false
        }
        const saved = result.value
        const next = entry.state.configs.some((item) => item.id === saved.id)
          ? entry.state.configs.map((item) => (item.id === saved.id ? saved : item))
          : [...entry.state.configs, saved]
        patch(entry, { configs: next, busy: undefined })
        notify(entry, t('rc.saved', { p1: saved.name }))
        // 宿主的文档是权威（名字可能被去重改了），拉一次对齐
        refresh()
        return true
      } catch (cause) {
        patch(entry, { busy: undefined, error: reasonOf(cause) })
        return false
      }
    },
    async remove(id) {
      const client = runsClient()
      if (client === undefined) return
      const target = entry.state.configs.find((item) => item.id === id)
      patch(entry, { busy: `delete:${id}` })
      try {
        const result = await client.runs.launchDelete(sessionId, id)
        if (!result.ok) {
          patch(entry, { error: result.error.message })
          return
        }
        // 票 01（spec §4.4 清理规则）：配置删除 = 该槽位不存在了，失败尝试一并清掉。
        clearLaunchAttempt(sessionId, attemptSlotKeyOf(id))
        applyFile(entry, result.value)
        if (target !== undefined) notify(entry, t('rc.deleted', { p1: target.name }))
      } catch (cause) {
        patch(entry, { error: reasonOf(cause) })
      } finally {
        patch(entry, { busy: undefined })
      }
    },
    async run(id, mode) {
      /*
       * ★ 票 04：走 `run-launch.ts` 的**唯一启动链路**（不要再自己调
       *   `client.runs.launchRun`）—— 否则这条入口不会自动 reveal、也不会带
       *   来源，服务窗口就不知道"运行页刚才起的那条"是谁。
       */
      patch(entry, { busy: `run:${id}`, error: undefined })
      try {
        const outcome = await launchConfiguredRun(sessionId, id, mode, { source: 'run-config' })
        if (!outcome.ok) patch(entry, { error: t('rc.failed', { p1: outcome.reason ?? '?' }) })
      } catch (cause) {
        patch(entry, { error: t('rc.failed', { p1: reasonOf(cause) }) })
      } finally {
        patch(entry, { busy: undefined })
      }
    },
    notice(message) {
      notify(entry, message)
    },
    fail(message) {
      patch(entry, { error: message })
    },
    clearError() {
      patch(entry, { error: undefined })
    },
  }

  return { state, actions }
}

/**
 * 「这个文件里已有哪些配置」—— gutter 用。
 *
 * 不走 store：编辑器里的每一次按键都会问一次，走 store 会连带重渲染整个面板。
 * @param sessionId - 会话 id。
 * @param configs - 面板已经拿到的配置（可为空）。
 * @param file - 工作区相对路径。
 * @returns 命中该文件的配置。
 */
export function configsForFile(sessionId: string, configs: readonly LaunchConfig[], file: string): LaunchConfig[] {
  const normalized = file.replaceAll('\\', '/')
  const source = configs.length > 0 ? configs : (entries.get(sessionId)?.state.configs ?? [])
  return source.filter((config) => config.anchor?.file.replaceAll('\\', '/') === normalized)
}

/**
 * gutter 点击时用的锚点请求（把编辑器里算出来的锚点变成宿主能验的形状）。
 * @param file - 工作区相对路径。
 * @param anchor - 编辑器 / detector 给出的锚点。
 * @returns 请求。
 */
export function anchorRequest(file: string, anchor: { readonly kind: string; readonly mainClass?: string; readonly script?: string }): LaunchAnchorRequest {
  return {
    file: file.replaceAll('\\', '/'),
    want: anchor.kind,
    ...(anchor.mainClass === undefined ? {} : { mainClass: anchor.mainClass }),
    ...(anchor.script === undefined ? {} : { script: anchor.script }),
  }
}

/**
 * 读某个会话当前缓存的运行配置（**非 React**；路由 / 菜单这类回调里用）。
 *
 * 走的是同一个模块级 store，不额外发请求：调用方多半已经在 React 里
 * `useLaunchConfigs` 过，或者路由驱动订阅着它。
 * @param sessionId - 会话 id。
 * @returns 配置列表（没加载过时是空数组）。
 */
export function launchConfigsOf(sessionId: string): readonly LaunchConfig[] {
  return entries.get(sessionId)?.state.configs ?? []
}

/**
 * 设置一条运行配置的**服务成员**身份（票 05：添加到服务 / 从服务移除）。
 *
 * 身份跟配置走（跨会话记住），所以走 `launchSave` 落盘而不是只改本地：面板
 * 的列表仍以宿主返回的文档为准（和其它编辑一致，不做乐观更新）。
 *
 * 路由不需要在这里做：写完后配置 store 通知订阅者，路由驱动会按新身份
 * 重新计算窗口（正在跑的实例跟着搬）。
 * @param sessionId - 会话 id。
 * @param configId - 运行配置 id。
 * @param member - `true` = 添加到服务；`false` = 从服务移除。
 * @returns 是否已落盘成功（失败原因进 `state.error`）。
 */
export async function setServiceMember(sessionId: string, configId: string, member: boolean): Promise<boolean> {
  const client = runsClient()
  const entry = entryOf(sessionId)
  if (client === undefined) {
    patch(entry, { error: t('panel.clientConnectedHost') })
    return false
  }
  const current = entry.state.configs.find((config) => config.id === configId)
  if (current === undefined) return false
  patch(entry, { busy: `service:${configId}`, error: undefined })
  try {
    // `false` 不写字段（缺省即普通配置）；`true` 才落盘 —— 和 revive 的收口一致。
    const draft: LaunchConfig = member ? { ...current, serviceMember: true } : { ...current, serviceMember: false }
    const result = await client.runs.launchSave(sessionId, draft)
    if (!result.ok) {
      patch(entry, { busy: undefined, error: result.error.message })
      return false
    }
    const saved = result.value
    patch(entry, {
      configs: entry.state.configs.map((item) => (item.id === saved.id ? saved : item)),
      busy: undefined,
    })
    notify(entry, member ? t('window.addedToServices', { p1: saved.name }) : t('window.removedFromServices', { p1: saved.name }))
    return true
  } catch (cause) {
    patch(entry, { busy: undefined, error: reasonOf(cause) })
    return false
  }
}

/** 供面板判断"这条实例是不是属于某条配置"。 */
export function runsOfConfig(runs: readonly RunRecord[], configId: string): RunRecord[] {
  return runs.filter((run) => run.configId === configId)
}
