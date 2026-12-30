/**
 * 「服务」（Services）面板的**界面状态**。
 *
 * 为什么单独一个模块而不是组件里的 `useState`：
 *
 * 1. 兄弟模块（`run-pane.tsx` 的「调试」、`debug-store.ts` 的暂停、
 *    `dev-action.ts` 的「控制台」）都要能把面板**切到某个视图页签**，而它们是
 *    普通函数、不是 React 树里的组件；
 * 2. 底部工作台会把面板正文卸载/重挂（切页签、收起），状态放组件里会丢；
 * 3. 两处分栏宽度是**用户意图**，拖动时不该整棵面板重渲染（拖动只写 DOM，
 *    松手才落这里）。
 *
 * ★ pass3 票 03：右侧换成共用 `SessionView` 之后，这里只剩三件事 —— 右侧
 *   **视图页签**、左树选中的**槽位**（同时是活动会话页签的唯一真相）、两条分栏
 *   宽度。旧的服务窗自己的页签条 / 工具栏 / 内容选择全部删掉。
 *
 * 和 `console/buffer.ts` 同一套"模块级单例 + 订阅"的模式，不引入任何状态库。
 */
import { useSyncExternalStore } from 'react'
import type { SessionViewId } from './session-view-model.js'

/**
 * 服务窗右侧的**视图页签**（pass3 票 03：右侧换成共用 `SessionView`，视图页签
 * 与调试窗同一套「线程与变量 / 控制台」）。
 *
 * 类型直接复用会话视图模型的 `SessionViewId`，不再自己声明一份 —— 视图 id 必须
 * 和 `windowViewsOf('services')` 逐字一致。
 */
export type ServicesViewId = SessionViewId

/** 左树宽度下限 / 上限（像素）。 */
export const TREE_WIDTH_MIN = 110
export const TREE_WIDTH_MAX = 460

/** 「线程与变量」里调用栈一栏的宽度下限 / 上限。 */
export const FRAMES_WIDTH_MIN = 110
export const FRAMES_WIDTH_MAX = 560

/** 面板状态。 */
export interface ServicesState {
  /**
   * 右侧当前视图（**受控**传给共用 `SessionView` 的 `activeViewId`）。
   *
   * 放在模块级 store 而不是组件 state：`openDebugPane` / `openDevConsole` 这些
   * 非 React 调用方要能把窗口切到「线程与变量 / 控制台」（票 03 之前是服务窗
   * 自己那条页签条，现在页签条由 `SessionView` 画，选中态仍在这里）。
   */
  readonly view: ServicesViewId
  /**
   * 左树里选中的**槽位**（票 06 起存 `routing.ts` 的槽位键：`config:<id>` /
   * `kind:module:entryPoint`，不再存实例 id —— 同一个配置再启动是同一行）。
   *
   * ★ pass3 票 03 起它同时是右侧**活动会话页签**的记忆值：左树高亮与
   *   会话页签选中都从 `session-view-model.ts` 的 `activeSessionKeyOf()` 算出来
   *   （树 → 页签 / 页签 → 树单向写同一个字段，不存在两份选中）。
   */
  readonly selected?: string
  /** 左树宽度（用户拖出来的）。 */
  readonly treeWidth: number
  /** 调用栈一栏宽度（用户拖出来的）。 */
  readonly framesWidth: number
}

/**
 * 初值：IDEA 的 Services / Debug 都默认开「线程与变量」（spec pass3 §B：服务窗
 * 与调试窗是同一组视图、同一个默认页）。
 */
let state: ServicesState = { view: 'threads', treeWidth: 190, framesWidth: 220 }

const listeners = new Set<() => void>()

/** 读快照（引用稳定）。 */
export function servicesSnapshot(): ServicesState {
  return state
}

/**
 * 订阅状态变化。
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeServices(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** React 绑定。 */
export function useServices(): ServicesState {
  return useSyncExternalStore(subscribeServices, servicesSnapshot, servicesSnapshot)
}

/**
 * 切右侧视图页签（同值时不发通知，避免无意义重渲染）。
 * @param view - 目标视图。
 */
export function setServicesView(view: ServicesViewId): void {
  if (state.view === view) return
  state = { ...state, view }
  notify()
}

/**
 * 选中左树里的一个应用（= 右侧的活动会话页签；**唯一**的选择字段）。
 * @param key - 应用 key；`undefined` = 清空选择。
 */
export function selectService(key: string | undefined): void {
  if (state.selected === key) return
  if (key === undefined) {
    const { selected: _drop, ...rest } = state
    state = rest
  } else {
    state = { ...state, selected: key }
  }
  notify()
}

/**
 * 记左树宽度（拖动松手时调）。
 * @param width - 像素（已夹紧）。
 */
export function setTreeWidth(width: number): void {
  const next = Math.round(Math.min(Math.max(width, TREE_WIDTH_MIN), TREE_WIDTH_MAX))
  if (state.treeWidth === next) return
  state = { ...state, treeWidth: next }
  notify()
}

/**
 * 记调用栈一栏宽度（拖动松手时调）。
 * @param width - 像素（已夹紧）。
 */
export function setFramesWidth(width: number): void {
  const next = Math.round(Math.min(Math.max(width, FRAMES_WIDTH_MIN), FRAMES_WIDTH_MAX))
  if (state.framesWidth === next) return
  state = { ...state, framesWidth: next }
  notify()
}

/** 通知订阅者。 */
function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * **测试用**：直接写「选中的服务槽位 + 右侧视图」，模拟一次用户点选。
 *
 * 为什么需要它：仓库没有 jsdom，SSR 也不跑 `useEffect` / 点击事件。票 03 要断言
 * 「树选中 ↔ 会话页签选中是同一个真相」，只能先把状态设到「用户点了第二个槽位」
 * 再渲染一次，看两处高亮是否一致（与 `live-store.ts` 的 `setLiveRunsForTest`
 * 同一套路：只是给测试的注入点，运行时装配不受影响）。
 *
 * @param selected - 选中的槽位键（省略 = 回到「没有记忆」的兜底状态）。
 * @param view - 右侧视图（缺省「线程与变量」）。
 */
export function setServicesSelectionForTest(
  selected?: string | undefined,
  view: ServicesViewId = 'threads',
): void {
  if (selected === undefined) {
    const { selected: _drop, ...rest } = state
    state = { ...rest, view }
  } else {
    state = { ...state, view, selected }
  }
  notify()
}
