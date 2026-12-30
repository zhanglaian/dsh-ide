/**
 * 底部工具窗（票 04）的**壳状态**：页签固定顺序、开窗触发决策、槽位记忆。
 *
 * ## 为什么单独一层
 *
 * 这里全是**纯状态 + 纯决策**，不碰 DOM、不碰 React：
 *
 * 1. **页签顺序**：终端（内建）→ 输出 → 运行 → 调试 → 构建 → 服务。顺序由壳
 *    定死，不依赖「谁先注册 / 谁先打开」——注册表的 `order` 是给 `＋` 菜单用的，
 *    页签条不能跟着插件加载顺序漂。
 * 2. **开窗触发**（二轮票 03，spec §D）：只有**用户动作**能开窗并激活；**后台
 *    刷新**永远不开、不激活。关闭抑制标记只拦后台，用户动作会把它清掉。
 * 3. **槽位记忆**：每个窗口记住最后选中的控制台槽位。写入口只有一个
 *    （{@link setWindowSlot}），调用方负责「只由用户动作 / 用户手选写入」——
 *    兜底选中不落盘。
 *
 * 后两条都是**会话级、不落盘**（ADR-0010）：刷新页面就该重新开始。
 */
import type { ReactNode } from 'react'

/**
 * 底部页签的固定顺序。
 *
 * 「终端」是工作台自己管的一等公民（不是注册项），但它也参与页签排序，所以一起
 * 列在这里 —— 壳只需要一张表，视图构建与测试都用它。
 */
export const WINDOW_TAB_IDS = ['terminal', 'output', 'run', 'debug', 'build', 'services'] as const

/** 一个底部页签的稳定 id。 */
export type WindowTabId = (typeof WINDOW_TAB_IDS)[number]

/** id → 固定名次（终端 0、输出 1……服务 5）。 */
const TAB_RANK: ReadonlyMap<string, number> = new Map(WINDOW_TAB_IDS.map((id, index) => [id, index]))

/** 不认识的贡献页签排在六个固定窗之后（用注册 order 再细排）。 */
const UNKNOWN_RANK_BASE = WINDOW_TAB_IDS.length

/**
 * 页签上的**后台活动**状态点（二轮票 03，spec §E）。
 *
 * 只有窗口**不是当前页签**时才渲染（聚焦即清掉「未聚焦」的强调）；内容方通过
 * 页签注册项的 `status` provider 提供这个值，壳不自己猜「算不算活动」。
 */
export type WindowActivity = 'running' | 'failed'

/**
 * 开窗的触发原因（二轮票 03，spec §D）。
 *
 * - `user`：用户动作发起的启动 / 显式打开 → 开窗并激活，且清掉本会话的关闭抑制；
 * - `background`：`runs/live` / 配置变化 / 工作台晚加载等后台刷新 → **永远不开、
 *   不激活**，只允许更新状态（例如页签状态点）。
 *
 * ★ 触发原因是**调用方的事实**，不是壳能猜出来的（`routeLaunchedRun` 知道这是
 * 用户点了 ▶；`syncRouting` 知道这是后台帧）。所以它必须是参数，不能塞进
 * `paneId` 里再在内部 special-case。
 */
export type WindowOpenTrigger = 'user' | 'background'

/** 一次开窗决策：开不开、要不要激活。 */
export interface WindowOpenDecision {
  /** 是否需要把这个窗口加进页签条。 */
  readonly open: boolean
  /** 是否需要切到它（抢焦点）。 */
  readonly activate: boolean
}

/** 后台刷新的固定决策：不开、不激活（引用稳定）。 */
const NO_OPEN: WindowOpenDecision = Object.freeze({ open: false, activate: false })

/** 用户动作的固定决策：开、并激活（引用稳定）。 */
const OPEN_AND_ACTIVATE: WindowOpenDecision = Object.freeze({ open: true, activate: true })

/**
 * 共用窗口面板容器的输入（pass3 票 01 起**只剩容器语义**）。
 *
 * 旧版的 `slotName` / `status` / `empty` / `console` 输入随重复的窗口头、窗口内
 * 槽位列表行、底部分栏一起删除（spec pass3 §C）——「这是哪个会话、什么状态、
 * 当前哪个控制台槽位」现在都由内容方（runs 的会话视图）自己表达。
 */
export interface WindowShellProps {
  /** 窗口 id（`run` / `debug` / `build`），只用于稳定的 DOM 标记。 */
  readonly windowId: string
  /** 窗口内容（内容方渲染的会话视图）。 */
  readonly children?: ReactNode | undefined
}

/** 只读页签排序需要的最小信息（注册表项的投影）。 */
export interface OrderedPaneLike {
  /** 稳定 id。 */
  readonly id: string
  /** 注册 order（不认识固定名次时用它排序）。 */
  readonly order: number
}

/**
 * 算一个页签在页签条里的名次。
 *
 * @param paneId - 页签 id。
 * @param order - 注册表里的 order（只对不认识的页签生效）。
 * @returns 名次（越小越靠前）。
 */
export function tabRankOf(paneId: string, order: number): number {
  const rank = TAB_RANK.get(paneId)
  return rank === undefined ? UNKNOWN_RANK_BASE + order : rank
}

/**
 * 按固定顺序排开着的页签。
 *
 * 规则：六个固定窗按 {@link WINDOW_TAB_IDS}；不认识的贡献页签排在其后，按注册
 * order → id → 打开顺序稳定排序。注册项没了的 id 直接跳过（和视图构建一致：
 * 插件被卸载时不留一个点开是空白的页签）。
 *
 * @param openPanes - 当前打开着的 pane id（不含内建终端）。
 * @param panes - 当前注册表投影。
 * @returns 排好序的 pane id。
 */
export function orderedPaneIds(
  openPanes: readonly string[],
  panes: readonly OrderedPaneLike[],
): readonly string[] {
  const orderById = new Map(panes.map((pane) => [pane.id, pane.order]))
  const entries: { readonly id: string; readonly order: number; readonly rank: number; readonly index: number }[] = []
  for (const [index, paneId] of openPanes.entries()) {
    const order = orderById.get(paneId)
    // 注册项没了：页签也不画（Workbench 的视图构建同一判据）。
    if (order === undefined) continue
    entries.push({ id: paneId, order, rank: tabRankOf(paneId, order), index })
  }
  entries.sort(
    (a, b) => a.rank - b.rank || a.order - b.order || a.id.localeCompare(b.id) || a.index - b.index,
  )
  return entries.map((entry) => entry.id)
}

/**
 * 一个会话的窗口运行期状态。
 *
 * 两个集合都当**不可变**用（改动时换新对象）：同一份状态可能正被多处读到，
 * 原地改会让「变了没有」无从判断。
 */
export interface WindowSessionState {
  /** 用户手动关过的窗口（本会话内后台不再自动开；用户动作会清掉）。 */
  readonly closed: ReadonlySet<string>
  /** 每个窗口最后选中的控制台槽位键（只由用户动作 / 用户手选写入）。 */
  readonly slots: ReadonlyMap<string, string>
}

/** 会话数上限（稳态开销纪律：模块级 Map 一律封顶，和布局状态一致）。 */
const SESSIONS_MAX = 32

/** 空状态（不可变，可安全共享）。 */
const EMPTY: WindowSessionState = Object.freeze({
  closed: new Set<string>(),
  slots: new Map<string, string>(),
})

/** 会话 → 状态（`Map` 保序 → 删头插尾即 LRU）。 */
const states = new Map<string, WindowSessionState>()

/**
 * 读一个会话的窗口状态（没有就按空状态建）。
 *
 * @param sessionId - 会话 id。
 * @returns 状态（不可变快照）。
 */
export function windowStateOf(sessionId: string): WindowSessionState {
  const hit = states.get(sessionId)
  if (hit !== undefined) return hit
  states.set(sessionId, EMPTY)
  evict()
  return EMPTY
}

/**
 * 写一个会话的窗口状态（同时刷新 LRU 位置）。
 *
 * @param sessionId - 会话 id。
 * @param next - 新状态。
 */
function write(sessionId: string, next: WindowSessionState): void {
  states.delete(sessionId)
  states.set(sessionId, next)
  evict()
}

/** 淘汰最久未用的会话。 */
function evict(): void {
  while (states.size > SESSIONS_MAX) {
    const oldest = states.keys().next()
    if (oldest.done === true) break
    states.delete(oldest.value)
  }
}

/**
 * 记「用户手动关掉了这个窗口」。
 *
 * 由 `Workbench` 的 `closePane` 调用；标记只在本会话内存里（不落盘），且只抑制
 * **后台**开窗 —— 下一次用户动作仍会打开它（spec §D）。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 被关掉的页签 id。
 */
export function markWindowClosed(sessionId: string, paneId: string): void {
  const current = windowStateOf(sessionId)
  if (current.closed.has(paneId)) return
  write(sessionId, { ...current, closed: new Set([...current.closed, paneId]) })
}

/**
 * 触发感知的开窗决策（二轮票 03 的核心纯函数）。
 *
 * 矩阵：
 * | 触发 | 用户关过？ | open | activate |
 * | --- | --- | --- | --- |
 * | `user` | 否 | ✓ | ✓ |
 * | `user` | 是 | ✓（并清抑制） | ✓ |
 * | `background` | 否 | ✗ | ✗ |
 * | `background` | 是 | ✗ | ✗ |
 *
 * 后台**永远不开窗**：它的「落点」是页签状态点（内容方的 `status` provider），
 * 不是抢焦点。用户动作会清掉这个会话的关闭抑制 —— 用户的意图优先于上一次关闭。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id（`run` / `debug` / `build` / `services`）。
 * @param trigger - 触发原因（调用方的事实，见 {@link WindowOpenTrigger}）。
 * @returns 决策（`open` / `activate`）。
 */
export function windowOpenDecision(
  sessionId: string,
  paneId: string,
  trigger: WindowOpenTrigger,
): WindowOpenDecision {
  if (trigger === 'background') return NO_OPEN
  const current = windowStateOf(sessionId)
  if (current.closed.has(paneId)) {
    const closed = new Set(current.closed)
    closed.delete(paneId)
    write(sessionId, { ...current, closed })
  }
  return OPEN_AND_ACTIVATE
}

/**
 * 读窗口最后选中的控制台槽位键。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id。
 * @returns 槽位键；没选过时为 `undefined`。
 */
export function windowSlotOf(sessionId: string, paneId: string): string | undefined {
  return windowStateOf(sessionId).slots.get(paneId)
}

/**
 * 记住窗口最后选中的控制台槽位键。
 *
 * ★ 写入口只有一个，调用方必须保证「只由用户动作 / 用户手选写入」：后台刷新
 * 不能写、列表的兜底选中（`groups[0]`）也不能写 —— 否则窗口头会卡在旧构建上
 * （spec §D）。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id。
 * @param slotKey - 槽位键；`undefined` / 空串 = 清掉记忆。
 */
export function setWindowSlot(
  sessionId: string,
  paneId: string,
  slotKey: string | undefined,
): void {
  const current = windowStateOf(sessionId)
  const next = new Map(current.slots)
  if (slotKey === undefined || slotKey === '') next.delete(paneId)
  else next.set(paneId, slotKey)
  if (sameSlots(current.slots, next)) return
  write(sessionId, { ...current, slots: next })
}

/**
 * 两份槽位表内容一样吗（一样就不写，省一次无谓的状态替换）。
 *
 * @param a - 旧表。
 * @param b - 新表。
 * @returns 是否相同。
 */
function sameSlots(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false
  }
  return true
}

/** 只有测试用：清空全部会话状态。 */
export function resetWindowStates(): void {
  states.clear()
}
