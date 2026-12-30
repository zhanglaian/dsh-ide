/**
 * 会话级**开发上下文**（Dev Context）与**工具动作**注册表（Tool Actions）—— 票 03。
 *
 * ## 为什么放在工作台服务上（不新开服务）
 *
 * 运行页、服务窗口、Maven 工具窗、未来的 AI 动作都要共享「我现在在看哪个应用」。
 * 如果每接一个工具就多一套选中态，用户切来切去就会丢上下文（B7 的两套真值就是
 * 这么来的）。但也不值得为它新开一个跨 bundle 的必装服务 —— 工作台本来就是装配期
 * 持有生命周期的那个包，所以直接扩展已有的 `devtoolsWorkbench` 服务
 * （见 ADR-0006）。
 *
 * 这个模块只放**状态与注册表**：
 *
 * 1. 上下文：每个 `sessionId` 一份快照，`snapshot` / `subscribe` / setter；
 * 2. 工具动作：`{ id, paneId?, title, icon, mode, execute }` 的注册表，可注销、可订阅；
 * 3. 页签打开 + 选中实例的 `reveal` 契约在 `panes.tsx`（它才拿得到页签注册表）。
 *
 * ## 会话缺失时的语义
 *
 * `sessionId` 是 `undefined`（工作台还没拿到当前会话、无会话工作区、调用方拿不到
 * 会话）或空串时：
 *
 * - `snapshot()` 返回**空快照**（引用稳定的 `{}`）；
 * - `subscribe()` 返回**空退订函数**（不抛、不挂监听）；
 * - 所有 setter 都是 **no-op**（返回空快照，不创建会话状态）；
 * - `invokeToolAction()` 返回 `false`（没有上下文就没有执行语义，**不**用空上下文
 *   去调 `execute` 骗调用方）。
 *
 * 这条约定很重要：票 04/05 的消费方几乎全在异步回调里工作，拿不到会话时静默降级
 * 比抛错活得久。
 *
 * ## 注册表的归属
 *
 * 和 `panes.tsx` 的页签注册表一样，这里是 **bundle 内模块级单例**：跨 bundle 只能
 * 通过 `devtoolsWorkbench` 服务看到它（每个 bundle 各有自己的模块作用域）。工作台
 * 没装时贡献方的动态 `inject(['devtoolsWorkbench'], …)` 回调永远不会执行 —— 契约
 * 因此天然可选（见 `panes.tsx` 文件头的接入套路）。
 */
import type { WorkbenchIcon } from './panes.js'

/**
 * 会话 id 的形态。
 *
 * 单独起名而不是写 `string | undefined`：这批契约里**每个**方法都要处理"会话还
 * 没确定"，把这条写进类型比在注释里提醒十遍可靠。
 */
export type SessionId = string | undefined

/** 一个会话的开发上下文快照（字段全部可选 —— 会话刚创建时是空的）。 */
export interface DevContextSnapshot {
  /** 当前工作区根（绝对路径）。 */
  readonly workspacePath?: string | undefined
  /** 当前模块（多模块工程里的 module 名 / 相对路径）。 */
  readonly module?: string | undefined
  /** 当前选中的运行配置 id（ADR-0001：运行配置是唯一启动意图）。 */
  readonly runConfigId?: string | undefined
  /** 当前选中的运行实例 id（服务窗口里的那一行）。 */
  readonly runId?: string | undefined
  /** 编辑器里当前聚焦的文件（工作区相对路径）。 */
  readonly activeFile?: string | undefined
}

/** 一次更新里要写的字段（显式 `undefined` 表示**清掉**该字段）。 */
export type DevContextPatch = Partial<DevContextSnapshot>

/**
 * 快照监听器。
 *
 * 收到的是**新快照本体**（不是变更集）—— 消费方不需要自己合并。没有变化时不会
 * 被调用（见 {@link updateDevContext} 的相等判断）。
 */
export type DevContextListener = (snapshot: DevContextSnapshot) => void

/**
 * 上下文里**全部**字段（顺序固定）。
 *
 * 用它做三件事：合并 patch 时只认这些键、判断"有没有真的变"、以及构造稳定快照。
 * `noUncheckedIndexedAccess` 下用元组比 `Object.keys` 好推导。
 */
const DEV_CONTEXT_FIELDS = ['workspacePath', 'module', 'runConfigId', 'runId', 'activeFile'] as const

/** 空快照（**引用稳定**：`useSyncExternalStore` 拿它当"没会话"的哨兵）。 */
export const EMPTY_DEV_CONTEXT: DevContextSnapshot = Object.freeze({})

/** 每个会话的快照。键是原始 sessionId（不做大小写/裁剪归一 —— 会话 id 是不透明串）。 */
const contexts = new Map<string, DevContextSnapshot>()

/** 每个会话的监听器（按会话隔离：s1 的更新不该惊动 s2 的订阅者）。 */
const contextListeners = new Map<string, Set<DevContextListener>>()

/**
 * 把对外的 `SessionId` 归一成注册表键。
 *
 * @param sessionId - 对外形态的会话 id。
 * @returns 可用的键；缺失/空白时为 `undefined`。
 */
function contextKey(sessionId: SessionId): string | undefined {
  if (typeof sessionId !== 'string') return undefined
  return sessionId.trim() === '' ? undefined : sessionId
}

/**
 * 读一个会话的快照。
 *
 * @param sessionId - 会话 id；缺失时返回空快照。
 * @returns 当前快照（引用稳定：没变过就是同一个对象）。
 */
export function devContextSnapshot(sessionId: SessionId): DevContextSnapshot {
  const key = contextKey(sessionId)
  if (key === undefined) return EMPTY_DEV_CONTEXT
  return contexts.get(key) ?? EMPTY_DEV_CONTEXT
}

/**
 * 订阅某个会话的上下文变化。
 *
 * @param sessionId - 会话 id；缺失时**不挂监听**（返回空退订函数）。
 * @param listener - 变化回调，参数是新快照。
 * @returns 退订函数（可重复调用）。
 */
export function subscribeDevContext(sessionId: SessionId, listener: DevContextListener): () => void {
  const key = contextKey(sessionId)
  if (key === undefined) return () => undefined
  let listeners = contextListeners.get(key)
  if (listeners === undefined) {
    listeners = new Set()
    contextListeners.set(key, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = contextListeners.get(key)
    if (current === undefined) return
    current.delete(listener)
    // 没有订阅者了就把桶删掉：长会话里 setter 每次都遍历一个空 Set 是白费。
    if (current.size === 0) contextListeners.delete(key)
  }
}

/**
 * 两个快照的**业务字段**是否一致。
 *
 * 只比 {@link DEV_CONTEXT_FIELDS}：注册表里只会写这些键，多余的键不存在。
 *
 * @param a - 旧快照。
 * @param b - 新快照。
 * @returns 一致时为 `true`。
 */
function sameContext(a: DevContextSnapshot, b: DevContextSnapshot): boolean {
  for (const field of DEV_CONTEXT_FIELDS) {
    if (a[field] !== b[field]) return false
  }
  return true
}

/** 通知一个会话的订阅者。 */
function notifyContext(key: string, snapshot: DevContextSnapshot): void {
  const listeners = contextListeners.get(key)
  if (listeners === undefined) return
  // 拷贝一份：回调里退订/再订阅是合法操作（和 panes.tsx 的 refresh 同一处理）。
  for (const listener of [...listeners]) listener(snapshot)
}

/**
 * 批量更新一个会话的上下文（所有 setter 的底座）。
 *
 * 语义：
 * - `patch` 里出现的字段覆盖旧值；显式 `undefined` **清掉**该字段；
 * - 值没变时不通知订阅者，返回原来的快照对象（引用稳定，省掉 React 重渲染）；
 * - 会话缺失时 no-op，返回空快照。
 *
 * @param sessionId - 会话 id。
 * @param patch - 要写的字段。
 * @returns 更新后的快照。
 */
export function updateDevContext(sessionId: SessionId, patch: DevContextPatch): DevContextSnapshot {
  const key = contextKey(sessionId)
  if (key === undefined) return EMPTY_DEV_CONTEXT

  const current = contexts.get(key) ?? EMPTY_DEV_CONTEXT
  // `-readonly` 映射保留可选修饰符（homomorphic），所以这里能 delete。
  const next: { -readonly [K in keyof DevContextSnapshot]: DevContextSnapshot[K] } = { ...current }
  for (const field of DEV_CONTEXT_FIELDS) {
    // ★ 只有 patch **真的带了这个键**才动它：可选属性的 `patch[field]` 在"没给"和
    //   "显式 undefined"两种情况下都是 undefined，光看值会把没提到的字段也删掉
    //   （实测：一次 `selectRun` 把 workspacePath/module 全清空了）。
    if (!Object.hasOwn(patch, field)) continue
    const value = patch[field]
    if (value === undefined) delete next[field]
    else next[field] = value
  }
  const frozen: DevContextSnapshot = Object.freeze(next)
  if (sameContext(current, frozen)) return current

  contexts.set(key, frozen)
  notifyContext(key, frozen)
  return frozen
}

/**
 * 选中当前工作区。
 *
 * @param sessionId - 会话 id。
 * @param workspacePath - 工作区根；`undefined` 清掉。
 * @returns 更新后的快照。
 */
export function selectWorkspace(sessionId: SessionId, workspacePath: string | undefined): DevContextSnapshot {
  return updateDevContext(sessionId, { workspacePath })
}

/**
 * 选中当前模块。
 *
 * @param sessionId - 会话 id。
 * @param module - 模块名；`undefined` 清掉。
 * @returns 更新后的快照。
 */
export function selectModule(sessionId: SessionId, module: string | undefined): DevContextSnapshot {
  return updateDevContext(sessionId, { module })
}

/**
 * 选中运行配置（启动意图）。
 *
 * @param sessionId - 会话 id。
 * @param runConfigId - 运行配置 id；`undefined` 清掉。
 * @returns 更新后的快照。
 */
export function selectRunConfig(sessionId: SessionId, runConfigId: string | undefined): DevContextSnapshot {
  return updateDevContext(sessionId, { runConfigId })
}

/**
 * 选中运行实例。
 *
 * ★ 只动 `runId`，**不**连带清 `runConfigId`：实例是"正在跑的那个"，配置是"下次
 *   启动用哪个"，两者生命周期不同（实例停了配置还在）。要一起改时用
 *   {@link updateDevContext} 一次写两个字段。
 *
 * @param sessionId - 会话 id。
 * @param runId - 运行实例 id；`undefined` 清掉。
 * @returns 更新后的快照。
 */
export function selectRun(sessionId: SessionId, runId: string | undefined): DevContextSnapshot {
  return updateDevContext(sessionId, { runId })
}

/**
 * 设置当前文件。
 *
 * @param sessionId - 会话 id。
 * @param activeFile - 工作区相对路径；`undefined` 清掉。
 * @returns 更新后的快照。
 */
export function setActiveFile(sessionId: SessionId, activeFile: string | undefined): DevContextSnapshot {
  return updateDevContext(sessionId, { activeFile })
}

/**
 * 清掉选中的运行实例（实例停止/退出后调用）。
 *
 * 只清 `runId`；`runConfigId` 保留，下次「运行」仍然瞄准同一个配置。
 *
 * @param sessionId - 会话 id。
 * @returns 更新后的快照。
 */
export function clearRun(sessionId: SessionId): DevContextSnapshot {
  return updateDevContext(sessionId, { runId: undefined })
}

/** 工作台服务面暴露的上下文读写。 */
export interface DevContextApi {
  /**
   * 读一个会话的快照。
   * @param sessionId - 会话 id。
   * @returns 当前快照（没会话/没写过时是空对象，引用稳定）。
   */
  snapshot(sessionId: SessionId): DevContextSnapshot
  /**
   * 订阅一个会话的上下文变化（React 侧可直接喂给 `useSyncExternalStore`）。
   * @param sessionId - 会话 id。
   * @param listener - 变化回调。
   * @returns 退订。
   */
  subscribe(sessionId: SessionId, listener: DevContextListener): () => void
  /**
   * 批量写字段（一次通知）。
   * @param sessionId - 会话 id。
   * @param patch - 要写的字段。
   * @returns 更新后的快照。
   */
  update(sessionId: SessionId, patch: DevContextPatch): DevContextSnapshot
  /** 选中工作区。 */
  selectWorkspace(sessionId: SessionId, workspacePath: string | undefined): DevContextSnapshot
  /** 选中模块。 */
  selectModule(sessionId: SessionId, module: string | undefined): DevContextSnapshot
  /** 选中运行配置。 */
  selectRunConfig(sessionId: SessionId, runConfigId: string | undefined): DevContextSnapshot
  /** 选中运行实例。 */
  selectRun(sessionId: SessionId, runId: string | undefined): DevContextSnapshot
  /** 设置当前文件。 */
  setActiveFile(sessionId: SessionId, activeFile: string | undefined): DevContextSnapshot
  /** 清掉选中的运行实例（保留运行配置）。 */
  clearRun(sessionId: SessionId): DevContextSnapshot
}

/**
 * 造上下文读写面（`workbenchService()` 拼装用）。
 *
 * @returns 服务上挂的上下文 API。
 */
export function createDevContextApi(): DevContextApi {
  return {
    snapshot: devContextSnapshot,
    subscribe: subscribeDevContext,
    update: updateDevContext,
    selectWorkspace,
    selectModule,
    selectRunConfig,
    selectRun,
    setActiveFile,
    clearRun,
  }
}

/** 只有测试用：清空所有会话的上下文与订阅。 */
export function resetDevContexts(): void {
  contexts.clear()
  contextListeners.clear()
}

/** 工具动作的**模式**（消费方据此分组/配图标；执行语义由 `execute` 自带）。 */
export type ToolActionMode = 'run' | 'debug' | 'reveal' | 'stop'

/** 工具动作执行时拿到的上下文。 */
export interface ToolActionContext {
  /** 发起调用的会话（一定有值：没会话时不会调用 `execute`）。 */
  readonly sessionId: string
  /** 调用那一刻的会话开发上下文快照（干净副本，只读）。 */
  readonly context: DevContextSnapshot
}

/** 动作的执行函数。可以异步；抛错/拒绝由调用方决定怎么处理。 */
export type ToolActionExecute = (context: ToolActionContext) => void | Promise<void>

/**
 * 一个工具动作。
 *
 * 贡献方（Maven 工具窗、未来的 Gradle / npm / Docker / AI 动作）只注册动作，
 * **不**各自造运行列表 —— 列表始终是运行实例那一个（ADR-0006）。
 */
export interface ToolAction {
  /** 稳定 id（也用来去重，见 {@link registerToolAction}）。 */
  readonly id: string
  /** 归属的开发面板页 id（可选：有些动作不属于某一页，例如全局的「停止」）。 */
  readonly paneId?: string | undefined
  /** 标题（每次调用都重新取，跟随语言切换 —— 和 `WorkbenchPane.title` 同约定）。 */
  readonly title: () => string
  /** 图标：票 08 的两种形态（图标组件 / 旧渲染函数）都收。 */
  readonly icon: WorkbenchIcon
  /** 模式：run / debug / reveal / stop。 */
  readonly mode: ToolActionMode
  /** 执行函数；参数是**调用那一刻**的会话上下文。 */
  readonly execute: ToolActionExecute
}

/** 工具动作注册表（bundle 内单例；按 id 去重）。 */
const toolActions = new Map<string, ToolAction>()

/** 动作列表快照（引用稳定：注册表没变就是同一个数组）。 */
let toolActionSnapshot: readonly ToolAction[] = []

/** 动作列表订阅者。 */
const toolActionListeners = new Set<() => void>()

/** 模式排序（列表按它分组，再按 id 排 —— 稳定、可预期）。 */
const MODE_ORDER: Readonly<Record<ToolActionMode, number>> = { run: 0, debug: 1, reveal: 2, stop: 3 }

/** 重算动作列表并通知订阅者。 */
function refreshToolActions(): void {
  toolActionSnapshot = [...toolActions.values()].sort(
    (a, b) => MODE_ORDER[a.mode] - MODE_ORDER[b.mode] || a.id.localeCompare(b.id),
  )
  for (const listener of [...toolActionListeners]) listener()
}

/**
 * 注册一个工具动作。
 *
 * **同 id 后注册的替换先注册的**（和 `panes.tsx` 的 `registerPane`、平台的
 * `sidebarRightTabs` 同一规则）—— 不是拒绝：热更新/重载时贡献方会用同一 id 重新
 * 注册，拒绝会让界面停在旧实现上。旧注册返回的注销函数因此**不会**误删新动作
 * （它只删"自己那一个"，见下面的身份判断）。
 *
 * @param action - 动作定义。
 * @returns 注销函数（可重复调用；被同 id 覆盖后调用是 no-op）。
 */
export function registerToolAction(action: ToolAction): () => void {
  toolActions.set(action.id, action)
  refreshToolActions()
  return () => {
    if (toolActions.get(action.id) !== action) return
    toolActions.delete(action.id)
    refreshToolActions()
  }
}

/**
 * 当前全部工具动作（按模式、id 排序；没变过就返回同一个数组）。
 *
 * @returns 动作列表快照。
 */
export function listToolActions(): readonly ToolAction[] {
  return toolActionSnapshot
}

/**
 * 订阅动作注册表变化（`＋` 菜单/运行页头部这类渲染点用）。
 *
 * @param listener - 变化回调。
 * @returns 退订。
 */
export function subscribeToolActions(listener: () => void): () => void {
  toolActionListeners.add(listener)
  return () => {
    toolActionListeners.delete(listener)
  }
}

/**
 * 用**调用那一刻**的上下文执行一个动作。
 *
 * 为什么不让消费方自己 `action.execute(ctx)`：上下文是活的，渲染时拿到的快照
 * 到点击时可能已经切了会话/换了实例。统一走这里，`execute` 永远收到当前值。
 *
 * 动作不存在或会话缺失时返回 `false`（no-op，不抛）。`execute` 自己抛错/拒绝则
 * 原样传给调用方（静默吞掉会让人以为是"按钮没反应"）。
 *
 * @param actionId - 动作 id。
 * @param sessionId - 会话 id。
 * @returns 真的执行了为 `true`；动作不存在/没有会话为 `false`。
 */
export function invokeToolAction(actionId: string, sessionId: SessionId): Promise<boolean> {
  const action = toolActions.get(actionId)
  const key = contextKey(sessionId)
  if (action === undefined || key === undefined) return Promise.resolve(false)
  const context: ToolActionContext = { sessionId: key, context: devContextSnapshot(key) }
  // 包一层 `Promise.resolve().then(...)`：`execute` 同步抛也变成拒绝，调用方只需
  // 处理 Promise 一种失败形态。
  return Promise.resolve()
    .then(() => action.execute(context))
    .then(() => true)
}

/** 工作台服务面暴露的工具动作读写。 */
export interface ToolActionApi {
  /** 注册动作（同 id 后注册的替换先注册的）。 */
  registerToolAction(action: ToolAction): () => void
  /** 当前动作列表。 */
  listToolActions(): readonly ToolAction[]
  /** 订阅注册表变化。 */
  subscribeToolActions(listener: () => void): () => void
  /** 用当前会话上下文执行动作。 */
  invokeToolAction(actionId: string, sessionId: SessionId): Promise<boolean>
}

/**
 * 造工具动作读写面（`workbenchService()` 拼装用）。
 *
 * @returns 服务上挂的动作 API。
 */
export function createToolActionApi(): ToolActionApi {
  return { registerToolAction, listToolActions, subscribeToolActions, invokeToolAction }
}

/** 只有测试用：清空动作注册表与订阅。 */
export function resetToolActions(): void {
  toolActions.clear()
  refreshToolActions()
}
