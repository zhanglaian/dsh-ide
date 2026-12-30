/**
 * 底部工作台的**页签种类注册表**。
 *
 * ## 为什么要有这一层
 *
 * 参考实现（DSH-better-sidebar）的底部工作台不是"只有终端 + 输出"：它的 `+`
 * 菜单列的是**它自己注册的全部页签类型**（编辑器 / 变更 / 子智能体 / 侧聊 /
 * 底部终端 / diff），而那个列表就是它的 `BetterSidebarService` 上的
 * `registerTab()` 注册表 —— 连它自己的内置页签都走同一个注册入口（吃自己的狗粮）。
 *
 * 我们照这个结构做，但必须解决一个它没有的问题：**我们的每个插件是一个独立的
 * bundle**，浏览器里能 `require` 的只有平台那 9 个种子模块，所以工作台**不能**
 * `import` `dsh-ide-git` 里的 `ScmPanel`。跨 bundle 只能走运行时服务：
 *
 * 1. 工作台在 `apply()` 里 `ctx.provide('devtoolsWorkbench', api)`；
 * 2. 兄弟插件用 `ctx.inject(['devtoolsWorkbench'], cb)` 等它出现（**动态** inject，
 *    工作台没装的时候它们照常工作 —— 静态 `inject` 会变成硬依赖，缺一个整个插件
 *    不加载）；
 * 3. 在 `cb` 里 `registerPane({ id, title, icon, Component })`。
 *
 * ## 注册表是**可订阅**的
 *
 * 兄弟插件的加载顺序不保证（见坑 B）。所以 `＋` 菜单订阅注册表，晚到的页签会
 * 自己出现在菜单里，不需要用户刷新。
 */
import { createElement, type ComponentType, type ReactNode } from 'react'
import { beginTask, finishTask, updateTask } from './tasks/store.js'
import {
  createDevContextApi,
  createToolActionApi,
  selectRun,
  type DevContextApi,
  type ToolAction,
  type ToolActionApi,
} from './dev-context.js'
import type { WorkbenchIconProps } from './icons.js'
import {
  IconBuildOutline16,
  IconDebugOutline16,
  IconFolderOutline16,
  IconOutputOutline16,
  IconTerminalOutline16,
} from './icons.js'
import { IconBranchOutlineMedium, IconPlayOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { OutputPane } from './output/OutputPane.js'
import { currentSession } from './session.js'
import { requestActivePane } from './dev-panel/store.js'
import { notifyStatusItems, registerStatusItem, type WorkbenchStatusItem } from './status/items.js'
import { WindowShell } from './window-shell.js'
import type {
  WindowActivity,
  WindowOpenTrigger,
  WindowShellProps,
} from './windows.js'
import { setWindowSlot, windowOpenDecision, windowSlotOf } from './windows.js'

/**
 * 工具窗/页签的图标：**平台图标组件**（唯一形态，票 10 收口）。
 *
 * 约定取自 `@deepseek-ai/dsh-client-ui-primitives`：props 是 `{ size, className }`，
 * 颜色走 `currentColor`；平台图标（`IconXxxRegular` 1px / `Medium` 1.3px）与
 * 自绘字形都必须是**纯组件**。注册方只负责把组件递过来，尺寸由壳决定。
 */
export type WorkbenchIconComponent = ComponentType<WorkbenchIconProps>

/** 图标就是组件（保留别名，旧导入名不用改）。 */
export type WorkbenchIcon = WorkbenchIconComponent

/**
 * 按给定边长渲染一个图标。
 *
 * 页签条（13px）、`＋` 菜单（14px）等渲染点统一走这里：贡献方只给组件，
 * 尺寸由壳决定。
 *
 * @param icon - 图标组件。
 * @param size - 渲染边长（px）。
 * @returns 字形节点。
 */
export function renderWorkbenchIcon(icon: WorkbenchIconComponent, size: number): ReactNode {
  return createElement(icon, { size })
}

/** 一个可以被底部工作台打开的页签。 */
export interface WorkbenchPane {
  /** 稳定 id（也用来去重：同一个 id 只会有一个页签）。 */
  readonly id: string
  /** 页签标题（每次调用都重新取，跟随语言切换）。 */
  readonly title: () => string
  /**
   * 页签字形：平台图标组件（票 10 起唯一形态），渲染点统一走
   * {@link renderWorkbenchIcon} 给尺寸。
   */
  readonly icon: WorkbenchIconComponent
  /** 菜单里的排序（小的在前）。 */
  readonly order: number
  /** 正文组件。`sessionId` 是当前会话。 */
  readonly Component: ComponentType<{ readonly sessionId: string }>
  /**
   * 可选：页签上的**后台活动**状态点（二轮票 03，spec §E）。
   *
   * 返回 `running` / `failed` 表示这个窗口里有后台活动；壳只在它**不是当前
   * 页签**时画一颗点（聚焦即清掉强调）。内容方自己决定什么算活动（例如「这个
   * 窗口还有活着的实例」），工作台不建通知系统、不做已读/未读。
   *
   * 状态可能变化：内容方用 `notifyPaneStatus()` 推一下，页签条就会重算。
   */
  readonly status?: ((sessionId: string) => WindowActivity | undefined) | undefined
}

/**
 * 页签状态点的**重算信号**（二轮票 03）。
 *
 * 内容方（例如 runs 的窗口 provider）在活动状态可能变化时调用
 * {@link notifyPaneStatus}；页签条订阅它、重新求值各注册项的 `status` provider。
 * 这不是通知系统：没有消息、没有已读态，只是让纯视图知道「该重算了」。
 */
let paneStatusRevision = 0

/** 状态点重算的订阅者。 */
const paneStatusListeners = new Set<() => void>()

/**
 * 通知页签条：状态点可能变了（内容方在后台活动变化时调用）。
 */
export function notifyPaneStatus(): void {
  paneStatusRevision += 1
  for (const listener of [...paneStatusListeners]) listener()
}

/**
 * 订阅状态点重算信号。
 *
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribePaneStatus(listener: () => void): () => void {
  paneStatusListeners.add(listener)
  return () => {
    paneStatusListeners.delete(listener)
  }
}

/**
 * 当前重算版本号（`useSyncExternalStore` 的快照：只在通知时变）。
 * @returns 版本号。
 */
export function paneStatusRevisionOf(): number {
  return paneStatusRevision
}

/**
 * 服务顺带暴露的**内置字形**（组件形态）。
 *
 * 为什么不是让每个插件自己画：字形属于工作台的视觉语言，散在几个包里迟早会
 * 画风不一致；而且"Git 变更"这种页签的字形本来就该和工作台自己的图标同源。
 * 跨 bundle 又不能 `import`，所以从服务面递**组件**过去，贡献方直接用。
 */
export interface WorkbenchIcons {
  /** 终端。 */
  readonly terminal: WorkbenchIconComponent
  /** 输出。 */
  readonly output: WorkbenchIconComponent
  /** 源代码管理（平台分支图标）。 */
  readonly git: WorkbenchIconComponent
  /** 启动 / 运行（平台播放图标）。 */
  readonly run: WorkbenchIconComponent
  /** 调试（票 04：底部「调试」窗的页签字形）。 */
  readonly debug: WorkbenchIconComponent
  /** 构建（票 04：底部「构建」窗的页签字形）。 */
  readonly build: WorkbenchIconComponent
  /** 文件夹。 */
  readonly folder: WorkbenchIconComponent
}

/** 暴露给兄弟插件的服务面。 */
/** 后台任务的一条进度（跨 bundle 只暴露这一小撮字段）。 */
export interface WorkbenchTaskProgress {
  /** 0–100；不确定进度时省略。 */
  readonly percent?: number
  /** 进度里的一句话（例如「正在解析依赖…」）。 */
  readonly message?: string
  /**
   * 已传输 / 总字节（文件上传下载这类"按字节推进"的任务）。
   *
   * 传了它，任务中心会画 IDEA 式的 `37.75 MB / 132.52 MB`；只有 `done` 时
   * 说明服务端没给总大小。`percent` 和它不冲突，两个都传就都显示。
   */
  readonly bytes?: { readonly done: number; readonly total?: number }
}

/**
 * 跨 bundle 报送**后台任务**的入口（Maven / Gradle 刷新这种）。
 *
 * 底部状态条与任务中心都读同一个 store；贡献方不需要知道 UI 怎么画。
 * `begin` 对同一 id 是「更新」而不是新开一条（重复刷新不会堆任务）。
 */
export interface WorkbenchTaskApi {
  /**
   * 开始（或更新）一条运行中的任务。
   * @param input - 任务 id / 会话 / 标题 / 详情 / 进度。
   */
  begin(input: {
    readonly id: string
    readonly sessionId: string
    readonly title: string
    readonly detail?: string
    readonly progress?: WorkbenchTaskProgress
  }): void
  /**
   * 更新一条运行中的任务。
   * @param id - `begin` 给的 id。
   * @param patch - 详情 / 进度。
   */
  update(id: string, patch: { readonly detail?: string; readonly progress?: WorkbenchTaskProgress }): void
  /**
   * 结束一条任务（成功 / 失败 / 取消）。
   * @param id - `begin` 给的 id。
   * @param state - 终态。
   * @param detail - 可选的一句话（失败原因）。
   */
  finish(id: string, state: 'succeeded' | 'failed' | 'cancelled', detail?: string): void
}

export interface WorkbenchService extends DevContextApi, ToolActionApi {
  /**
   * 后台任务（底部状态条 / 任务中心）：Maven / Gradle 刷新这类后台活动用它报送。
   */
  readonly tasks: WorkbenchTaskApi
  /**
   * 注册一个页签。
   *
   * @param pane - 页签定义。
   * @returns 注销函数。
   */
  registerPane(pane: WorkbenchPane): () => void
  /**
   * 注册开发面板底部状态条右侧的一格状态项（分支 / 编码 / 语言服务…）。
   *
   * 与页签注册分开：状态项只占一格图标，不打开面板。状态条已经内置了任务进度
   * 与语言服务；其它类型用这个入口追加，不需要改状态条组件。
   *
   * @param item - 状态项定义。
   * @returns 注销函数。
   */
  registerStatusItem(item: WorkbenchStatusItem): () => void
  /**
   * 通知状态条重新求值状态项的动态值（分支名 / 问题数…）。
   */
  notifyStatusItems(): void
  /**
   * 打开一个已注册的页签（并把底部工作台展开）。
   *
   * 用于「启动后自动把开发模式输出切到最前面」这种场景；页签没注册时
   * Workbench 找不到视图会自己兜底，不会白屏。
   * @param paneId - `registerPane` 的 id。
   */
  openPane(paneId: string): void
  /**
   * 让某会话的开发面板正文切到指定内部页（如 `'run'`）。
   *
   * 只负责面板内的选页，不打开右栏页签（进入 IDE 面板仍由调用方经
   * `sidebarRight.openTab('devtools-panel')` 完成）；页面尚未挂载时请求会留到首次
   * 挂载时消费。用于 gutter「打开运行配置」这类跨 bundle 的定向导航。
   * @param sessionId - 会话 id。
   * @param paneId - 开发面板内部页 id（贡献方注册的 `devtools.panel.pane` id）。
   */
  selectDevPanelPane(sessionId: string, paneId: string): void
  /**
   * 当前注册表。
   *
   * @returns 按 `order` 排好的页签。
   */
  listPanes(): readonly WorkbenchPane[]
  /**
   * 把用户带到某个运行实例：**打开服务窗口 + 在会话上下文里选中它**（票 03）。
   *
   * 契约细节见 {@link revealRun}：没有会话或服务窗口没注册时返回 `ok: false`，
   * **不抛**。
   *
   * @param runId - 运行实例 id。
   * @param sessionId - 会话 id；省略时用当前挂载会话。
   */
  reveal(runId: string, sessionId?: string | undefined): RevealResult
  /**
   * 按**触发原因**打开并激活一个底部窗口（二轮票 03，spec §D）。
   *
   * - `trigger === 'user'`（用户动作）：开窗并激活；即使用户之前手动关过这个
   *   窗口也照样打开 —— 用户意图优先于本会话的关闭抑制；
   * - `trigger === 'background'`（`runs/live` / 配置变化等后台刷新）：**永远
   *   返回 `false`**，不开窗、不抢焦点；后台活动只该反映成页签状态点
   *   （{@link WorkbenchPane.status}），不是抢焦点。
   *
   * 旧版本工作台没有这个成员时，调用方退回 `openPane`（只对用户动作生效）。
   *
   * @param sessionId - 会话 id；省略时用当前挂载会话。
   * @param paneId - 窗口 id（`run` / `debug` / `build` / `services`）。
   * @param trigger - 触发原因（调用方的事实）。
   * @returns 是否真的打开了窗口。
   */
  openWindow(sessionId: string | undefined, paneId: string, trigger: WindowOpenTrigger): boolean
  /**
   * 通知页签条：某个窗口的后台活动可能变了（重算 `status` provider）。
   *
   * 内容方在观察到底层状态变化时调用；工作台只负责让页签条重渲染，不存活动状态。
   */
  notifyPaneStatus(): void
  /**
   * 读窗口最后选中的控制台槽位（票 04；会话内记忆，不落盘）。
   *
   * @param sessionId - 会话 id。
   * @param paneId - 窗口 id。
   * @returns 槽位键；没选过时为 `undefined`。
   */
  windowSlot(sessionId: string, paneId: string): string | undefined
  /**
   * 记住窗口最后选中的控制台槽位（票 04；会话内记忆，不落盘）。
   *
   * @param sessionId - 会话 id。
   * @param paneId - 窗口 id。
   * @param slotKey - 槽位键；`undefined` = 清掉记忆。
   */
  selectWindowSlot(sessionId: string, paneId: string, slotKey: string | undefined): void
  /** 共用窗口骨架（票 04）：内容方渲染它，往里塞主体与控制台槽位。 */
  readonly WindowShell: ComponentType<WindowShellProps>
  /** 内置字形。 */
  readonly icons: WorkbenchIcons
}

/**
 * 服务窗口的页签 id（**跨包契约串**，票 03）。
 *
 * 服务窗口由 `dsh-ide-runs` 注册（`registerPane({ id: 'services', … })`），
 * 工作台不知道它的实现，只认这个 id —— 这正是不新开服务、走页签注册表的意义：
 * 工作台缺席时 runs 自己照常；runs 缺席时工作台只是没有可打开的面板。
 */
export const SERVICES_PANE_ID = 'services'

/** `reveal` 失败的原因（消费方可据此决定提示文案/降级动作）。 */
export type RevealFailure =
  /** 调用方没给会话，当前也没有挂载会话 —— 不知道该写谁的上下文。 */
  | 'no-session'
  /** 服务窗口没注册（runs 客户端没装/还没加载完）—— 面板打不开。 */
  | 'services-pane-unavailable'
  /** 打开页签过程中订阅者抛错（契约要求 `reveal` 永不抛，所以收成结果）。 */
  | 'error'

/**
 * `reveal` 的结果（**判别联合**：`ok` 为真时 `paneId`/`sessionId` 一定在）。
 *
 * 为什么返回结果对象而不是 `void`/抛错：调用方多半在异步启动回调里，失败时
 * 要能降级（例如"实例起来了但面板没装，提示去输出里看"），不想被一个可预期的
 * 缺席打断整条启动链路。
 */
export type RevealResult =
  | {
      readonly ok: true
      /** 被定位的实例。 */
      readonly runId: string
      /** 上下文写进了哪个会话。 */
      readonly sessionId: string
      /** 打开了哪个页签（当前恒为 {@link SERVICES_PANE_ID}）。 */
      readonly paneId: string
    }
  | {
      readonly ok: false
      readonly runId: string
      /** 有会话时带上，便于调用方重试/提示。 */
      readonly sessionId?: string | undefined
      readonly reason: RevealFailure
      /** `reason === 'error'` 时的可读原因（不参与逻辑）。 */
      readonly detail?: string | undefined
    }

/** 把未知异常转成可读字符串（结果对象里的 `detail` 用）。 */
function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把用户带到某个运行实例（票 03 的 `reveal` 契约）。
 *
 * 行为（顺序固定）：
 *
 * 1. 解析会话：显式传入优先，否则用工作台的当前挂载会话；
 * 2. 在**会话上下文**里选中该实例（`runId`）；
 * 3. 服务窗口（id = {@link SERVICES_PANE_ID}）已注册时打开它；
 * 4. 返回结果对象。
 *
 * 降级：
 * - 没有会话 → `{ ok: false, reason: 'no-session' }`（什么都不写）；
 * - 面板没注册 → 上下文照写，返回 `{ ok: false, reason: 'services-pane-unavailable' }`
 *   —— 选中状态本身有意义（服务窗口晚到时它读到的已经是这个实例），但用户
 *   确实没被"带到"任何地方，所以不能报成功；
 * - 订阅者抛错 → `{ ok: false, reason: 'error', detail }`，**绝不**把异常抛给调用方。
 *
 * 「切到该实例的控制台标签」是服务窗口自己的职责（票 04）：面板订阅上下文，
 * 看到选中的 `runId` 变化就切自己的标签。工作台跨 bundle import 不到 runs 的
 * `setServicesTab`，也不该知道"控制台/线程"这种页内概念。
 *
 * @param runId - 运行实例 id。
 * @param sessionId - 会话 id；省略时用当前挂载会话。
 * @returns 结果对象（永不抛）。
 */
export function revealRun(runId: string, sessionId?: string | undefined): RevealResult {
  // `sessionId` 显式传空串也按"没给"处理：调用方常用 `sessionId ?? undefined`，
  // 而空串在它们的类型里是合法 string。
  const explicit = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId : undefined
  const session = explicit ?? currentSession()
  if (session === undefined || session.trim() === '') return { ok: false, runId, reason: 'no-session' }

  try {
    selectRun(session, runId)
  } catch (error) {
    return { ok: false, runId, sessionId: session, reason: 'error', detail: errorDetail(error) }
  }
  if (!panes.has(SERVICES_PANE_ID)) {
    return { ok: false, runId, sessionId: session, reason: 'services-pane-unavailable' }
  }
  try {
    openPane(SERVICES_PANE_ID)
  } catch (error) {
    return { ok: false, runId, sessionId: session, reason: 'error', detail: errorDetail(error) }
  }
  return { ok: true, runId, sessionId: session, paneId: SERVICES_PANE_ID }
}

/** 注册表（按 id 去重，后来的覆盖先来的 —— 和平台 `sidebarRightTabs` 同规则）。 */
const panes = new Map<string, WorkbenchPane>()

/** 菜单订阅者。 */
const listeners = new Set<() => void>()

/** 「打开某个页签」的订阅者（Workbench 组件消费）。 */
const openListeners = new Set<(paneId: string) => void>()

/**
 * 打开一个页签（展开工作台并切过去）。
 * @param paneId - 注册 id。
 */
export function openPane(paneId: string): void {
  for (const listener of [...openListeners]) listener(paneId)
}

/**
 * 订阅「打开页签」请求。
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeOpenPane(listener: (paneId: string) => void): () => void {
  openListeners.add(listener)
  return () => {
    openListeners.delete(listener)
  }
}

/** 缓存的排序结果（只有注册表变了才重算）。 */
let snapshot: readonly WorkbenchPane[] = []

/** 重算快照并通知。 */
function refresh(): void {
  snapshot = [...panes.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  for (const listener of [...listeners]) listener()
}

/**
 * 注册一个页签。
 *
 * @param pane - 页签定义。
 * @returns 注销函数。
 */
export function registerPane(pane: WorkbenchPane): () => void {
  panes.set(pane.id, pane)
  refresh()
  return () => {
    if (panes.get(pane.id) !== pane) return
    panes.delete(pane.id)
    refresh()
  }
}

/**
 * 当前注册表（**引用稳定**：没变过就返回同一个数组，`useSyncExternalStore` 需要）。
 *
 * @returns 排好序的页签。
 */
export function listPanes(): readonly WorkbenchPane[] {
  return snapshot
}

/**
 * 订阅注册表变化。
 *
 * @param listener - 变化回调。
 * @returns 退订。
 */
export function subscribePanes(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 注册内置的「输出」页签。
 *
 * 终端不在这里：终端页签带 **shell 选择 + 多实例**，是工作台自己管的一等公民
 * （见 `Workbench.tsx` 的 `＋` 菜单），和"打开某个面板"不是一回事。
 *
 * @param title - 标题取词函数。
 * @returns 注销函数。
 */
export function registerBuiltinPanes(title: () => string): () => void {
  return registerPane({
    id: 'output',
    title,
    // ★ 壳自己先用新形态（图标组件）—— 契约的两种形态都要有真实调用方：
    //   `renderWorkbenchIcon` 在 Workbench 的页签条 / `＋` 菜单里把组件画成 13/14px。
    icon: IconOutputOutline16,
    order: 900,
    Component: () => <OutputPane />,
  })
}

/**
 * 造给兄弟插件用的服务对象。
 *
 * 票 03：除了页签注册表，还拼上**会话级开发上下文**与**工具动作**注册表
 * （实现见 `dev-context.ts`）以及 `reveal`。不新开跨 bundle 服务 —— 这些都挂在
 * 这一个 `devtoolsWorkbench` 上，贡献方只要动态 inject 一次。
 *
 * @returns 服务。
 */
export function workbenchService(): WorkbenchService {
  return {
    ...createDevContextApi(),
    ...createToolActionApi(),
    registerPane,
    registerStatusItem,
    notifyStatusItems,
    tasks: {
      begin: (input) => {
        beginTask({
          id: input.id,
          sessionId: input.sessionId,
          source: 'external',
          title: input.title,
          ...(input.detail === undefined ? {} : { detail: input.detail }),
          ...(input.progress === undefined ? {} : { progress: input.progress }),
        })
      },
      update: (id, patch) => {
        updateTask(id, patch)
      },
      finish: (id, state, detail) => {
        finishTask(id, { state, ...(detail === undefined ? {} : { detail }) })
      },
    },
    openPane,
    selectDevPanelPane: (sessionId, paneId) => {
      requestActivePane(sessionId, paneId)
    },
    listPanes,
    reveal: revealRun,
    /*
     * 二轮票 03：开窗按**触发原因**决策（spec §D）。判定在 `windows.ts` 的
     * `windowOpenDecision` 里 —— 这里只负责「该开就真的开」：`openPane` 会展开
     * 面板并切过去（= 激活）。
     */
    openWindow: (sessionId, paneId, trigger) => {
      const session = sessionId ?? currentSession()
      if (session === undefined || session.trim() === '') return false
      const decision = windowOpenDecision(session, paneId, trigger)
      if (!decision.open) return false
      openPane(paneId)
      return true
    },
    notifyPaneStatus,
    windowSlot: windowSlotOf,
    selectWindowSlot: setWindowSlot,
    WindowShell,
    icons: {
      terminal: IconTerminalOutline16,
      output: IconOutputOutline16,
      git: IconBranchOutlineMedium,
      run: IconPlayOutlineMedium,
      // 票 04：底部「调试 / 构建」窗的页签字形（平台 primitives 没有对应语义，自绘）。
      debug: IconDebugOutline16,
      build: IconBuildOutline16,
      folder: IconFolderOutline16,
    },
  }
}

/** 只有测试用：清空注册表。 */
export function resetPanes(): void {
  panes.clear()
  refresh()
}

/** 只有测试用：清掉状态点信号与订阅者。 */
export function resetPaneStatus(): void {
  paneStatusRevision = 0
  paneStatusListeners.clear()
}
