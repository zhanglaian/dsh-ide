/**
 * 「当前是哪个会话」——工作台唯一的会话来源。
 *
 * ## 为什么用 `sidebarRight.mounted`
 *
 * 工作台挂在 `body` 层的固定宿主里，**不在任何槽里**，所以拿不到槽注入的
 * `sessionId`。而 `ctx.sidebarRight.mounted` 正是"屏幕上正在显示的那个会话"
 * （`ObservableSnapshot<SessionId | undefined>`）—— 它就是我们要的东西，而且
 * 在空白会话（没有页签条、没有消息）时也有值。
 *
 * ## 为什么要做一层包装
 *
 * 工作台的面板状态、终端、几何全都按会话走。把来源收成一个模块级单例，
 * 其他模块就不需要各自去摸 `ctx`（也就不需要各自的订阅/退订）。
 */
import { useSyncExternalStore } from 'react'

/** 一个只读可订阅的快照。 */
export interface ObservableLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** 当前来源（`apply()` 里装）。 */
let source: ObservableLike<string | undefined> | undefined

/** 当前 UI 选中的会话来源（来自 DSH `uiSession.adapter.current`，在 IDE 配置页也不消失）。 */
let selectedSource: ObservableLike<string | undefined> | undefined

/** 选中会话来源缺席时的兜底快照（测试注入）。 */
let selectedFallback: string | undefined

/** 选中会话的本地订阅者。 */
const selectedListeners = new Set<() => void>()

/** 没有来源时的兜底快照。 */
let fallback: string | undefined

/** 本地订阅者（来源缺席时也要能通知）。 */
const listeners = new Set<() => void>()

/** 来源的退订。 */
let unsubscribe: (() => void) | undefined

/**
 * 装会话来源。
 *
 * @param observable - `ctx.sidebarRight.mounted`。
 * @returns 卸载函数。
 */
export function installSessionSource(observable: ObservableLike<string | undefined>): () => void {
  source = observable
  unsubscribe = observable.subscribe(() => {
    notify()
  })
  // ★ 立刻通知一次：来源是**晚到**的（平台的客户端插件和我们同批加载，
  //   谁先跑完没有保证）。已经在屏幕上的订阅者（标题栏开关、面板）需要因为
  //   "会话终于知道了"而重渲染一次，否则要等到下一次别的状态变化才更新 ——
  //   而开关在会话未知时渲染的是 `null`，那期间用户看不到任何入口。
  notify()
  return () => {
    unsubscribe?.()
    unsubscribe = undefined
    source = undefined
  }
}

/**
 * 读当前会话。
 *
 * @returns 会话 id；没有时为 `undefined`。
 */
export function currentSession(): string | undefined {
  if (source !== undefined) return source.getSnapshot()
  return fallback
}

/**
 * 没有 `sidebarRight` 时的兜底（例如某个宿主只挂了会话服务）。
 *
 * @param sessionId - 会话 id。
 */
export function setFallbackSession(sessionId: string | undefined): void {
  if (source !== undefined || fallback === sessionId) return
  fallback = sessionId
  notify()
}

/**
 * 装「当前 UI 选中的会话」来源（非右栏可见会话）。
 *
 * IDE 配置页打开时右栏可能卸载，`sidebarRight.mounted` 会变 undefined；但
 * `uiSession.adapter.current` 仍保留用户选中的会话，适合设置页解析项目作用域。
 *
 * @param observable - 当前 UI 会话 id 的可订阅快照。
 * @returns 卸载函数。
 */
export function installSelectedSessionSource(
  observable: ObservableLike<string | undefined>,
): () => void {
  selectedSource = observable
  const unsubscribe = observable.subscribe(() => {
    for (const listener of [...selectedListeners]) listener()
  })
  for (const listener of [...selectedListeners]) listener()
  return () => {
    unsubscribe()
    if (selectedSource === observable) selectedSource = undefined
    for (const listener of [...selectedListeners]) listener()
  }
}

/** 当前 UI 选中的会话（设置页等非右栏场景用）。 */
export function selectedSession(): string | undefined {
  if (selectedSource !== undefined) return selectedSource.getSnapshot()
  return selectedFallback
}

/** 注入选中会话兜底快照（测试 / 无来源宿主）。 */
export function setSelectedSessionFallback(sessionId: string | undefined): void {
  if (selectedSource !== undefined || selectedFallback === sessionId) return
  selectedFallback = sessionId
  for (const listener of [...selectedListeners]) listener()
}

/** 订阅当前 UI 选中的会话（React）。 */
export function useSelectedSession(): string | undefined {
  return useSyncExternalStore(selectedSubscribe, selectedSession, selectedSession)
}

function selectedSubscribe(listener: () => void): () => void {
  selectedListeners.add(listener)
  return () => {
    selectedListeners.delete(listener)
  }
}

/**
 * 订阅（React）。
 *
 * @returns 当前会话。
 */
export function useCurrentSession(): string | undefined {
  return useSyncExternalStore(subscribe, currentSession, currentSession)
}

/**
 * 订阅（非 React）。
 *
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 通知订阅者。 */
function notify(): void {
  for (const listener of listeners) listener()
}
