/**
 * 搜索窗的**开关状态**：`{ open, tab, query }`。
 *
 * ## 为什么是模块级 store
 *
 * 窗口挂在 `shell.overlay`（应用根上的列表槽），快捷键 / 双击 Shift / 编辑器内
 * 命令都注册在别的模块里 —— 它们和覆盖层不在同一棵 React 树，中间也没有 props
 * 通道。模块级 store 是这里最短的一条路：入口只负责 `openSearch()`，覆盖层订阅。
 *
 * ## 页签是**字符串 id**，不是枚举
 *
 * 页签由数据源（contributor）注册出来，将来可能多出 `endpoints` 之类 —— 枚举
 * 会让「新增一个页签」变成改核心类型。`All` 是唯一的内置页签，用
 * {@link SEARCH_ALL_TAB} 表示；其余 id 与 contributor 的 `id` 一一对应。
 *
 * ## 焦点：打开时记住，关闭时还回去
 *
 * IDEA 的 Esc 语义是"关掉搜索，光标回到原来那行代码"。这里在打开的那一刻记下
 * `document.activeElement`（通常是 CodeMirror 的 contentDOM），关闭时把焦点还
 * 回去 —— 编辑器的 selection 由它自己保存，焦点回位就够了，所以这里**不碰**
 * 任何编辑器状态。
 *
 * SSR（`renderToString`）里没有 `document`：两条路径都按"没有焦点"降级。
 */
import { useSyncExternalStore } from 'react'

/** 合并视图 `All` 的页签 id（永远存在，不由数据源注册）。 */
export const SEARCH_ALL_TAB = 'all'

/** 搜索窗状态（不可变快照）。 */
export interface SearchState {
  /** 窗口是否打开。 */
  readonly open: boolean
  /** 当前页签 id（`all` 或 contributor id）。 */
  readonly tab: string
  /** 输入框内容（原样保存，空查询由数据源自己解释）。 */
  readonly query: string
}

/** 关闭态。 */
const CLOSED: SearchState = { open: false, tab: SEARCH_ALL_TAB, query: '' }

/** 当前状态。 */
let state: SearchState = CLOSED

/** 订阅者。 */
const listeners = new Set<() => void>()

/** 打开前的焦点元素（关闭时还回去）。 */
let restoreTarget: HTMLElement | undefined

/** 通知订阅者。 */
function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * 记住当前焦点元素。
 *
 * 只记「可以 focus 的 DOM 元素」：`document.activeElement` 可能是 `body`、
 * 也可能在 SSR/无 document 环境里根本取不到。
 *
 * @returns 焦点元素；不可用时 `undefined`。
 */
function rememberActiveElement(): HTMLElement | undefined {
  if (typeof document === 'undefined') return undefined
  const active: unknown = document.activeElement
  if (active === null || typeof active !== 'object') return undefined
  if (typeof (active as { focus?: unknown }).focus !== 'function') return undefined
  return active as HTMLElement
}

/**
 * 把焦点还给打开前的元素。
 *
 * `isConnected` 检查是必须的：打开搜索窗到关闭之间，原元素所在的页签 / 面板
 * 可能已经被卸载 —— 对脱离文档的节点 `focus()` 不会生效，但有些浏览器会抛。
 */
function restoreFocus(): void {
  const target = restoreTarget
  restoreTarget = undefined
  if (target === undefined || !target.isConnected) return
  try {
    target.focus({ preventScroll: true })
  } catch {
    try {
      target.focus()
    } catch {
      // 老浏览器 / 打不开焦点的元素：静默降级，不影响关闭本身。
    }
  }
}

/**
 * 打开搜索窗（或切到指定页签）。
 *
 * - 未打开：记住焦点、清空查询、进入 `tab ?? all`；
 * - 已打开：只切页签，**保留查询**（IDEA 的 Tab 行为），光标留在输入框。
 *
 * @param tab - 目标页签 id；省略 = `All`。
 */
export function openSearch(tab?: string): void {
  const nextTab = tab ?? SEARCH_ALL_TAB
  if (state.open) {
    if (state.tab === nextTab) return
    state = { ...state, tab: nextTab }
    notify()
    return
  }
  restoreTarget = rememberActiveElement()
  state = { open: true, tab: nextTab, query: '' }
  notify()
}

/** 关闭搜索窗（焦点回到打开前的元素）。 */
export function closeSearch(): void {
  if (!state.open) return
  state = { ...state, open: false }
  notify()
  // 同步还焦点：覆盖层在下一帧才卸载，此刻原元素仍在文档里。
  restoreFocus()
}

/**
 * 切页签（保留查询）。
 *
 * @param tab - 页签 id。
 */
export function setSearchTab(tab: string): void {
  if (!state.open || state.tab === tab) return
  state = { ...state, tab }
  notify()
}

/**
 * 写查询。
 *
 * @param query - 输入框内容（原样）。
 */
export function setSearchQuery(query: string): void {
  if (!state.open || state.query === query) return
  state = { ...state, query }
  notify()
}

/**
 * 读当前状态（非 React）。
 *
 * @returns 状态快照。
 */
export function searchState(): SearchState {
  return state
}

/**
 * 订阅状态变化。
 *
 * @param listener - 变化回调。
 * @returns 取消订阅。
 */
export function subscribeSearch(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * React 版本：读当前状态。
 *
 * @returns 状态快照（引用只在变化时变，`useSyncExternalStore` 才稳定）。
 */
export function useSearchState(): SearchState {
  return useSyncExternalStore(subscribeSearch, searchState, searchState)
}
