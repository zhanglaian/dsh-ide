/**
 * 服务窗的**选择 / 启动意图**（pass3 评审修复；票 01 接窗口会话模型）。
 *
 * ## 背景：为什么要有这一层
 *
 * 服务窗有两条**外部信号**会把用户带到某个会话：
 *
 * 1. **共享开发上下文**的 `runId`（reveal / 运行页 / Maven 工具窗写入）——面板要
 *    跟着切到那个实例所属的槽位；
 * 2. **启动尝试**（`launch-attempts.ts`，票 01）——服务成员的启动失败没有实例，
 *    过去只能靠 `launch-outcome.ts` 兜底；现在尝试本身就是页签 / 控制台的数据源，
 *    面板只需要在**新的一次尝试**出现时把用户带到它（切控制台 + 选中）。
 *
 * 旧实现把这两件事各写成一段 effect，而且两段都顺手 `setServicesView('console')`：
 *
 * - 点树行 / 点会话页签本身也会把实例写回共享上下文（`selectRunShared`），于是
 *   「上下文变了」的 effect 立刻被自己的写入触发 = 用户只是切会话，视图却被抢到
 *   控制台（票 03 的「视图页签保持用户当前页」被破坏）；
 * - 启动 effect 的依赖里有 `groups`，而 `groups` 每一帧 `runs/live` 都会重算 ——
 *   后台 tick 会把**上一次**启动的结果再放一遍，把活动会话抢回旧槽位。
 *
 * ## 现在的规则
 *
 * 本文件把「该不该写选择 / 切视图」收成**纯决策**，组件只按返回的意图执行：
 *
 * - {@link selectServiceSession} 是**唯一**的选择写入口（树行 / 会话页签都走它），
 *   只写「选中的槽位 + 共享上下文」，**绝不**碰视图页签；尝试会话没有实例时清掉
 *   共享上下文的 runId（否则上下文同步会把选择抢回旧实例）；
 * - {@link contextSelectionOf} 只在「上下文指向的不是当前活动会话」时才返回要写
 *   的槽位 —— 自己写回上下文不会被误判成外部揭示，后台刷新也不会重放选择；
 * - {@link attemptIntentOf} 只认**新的一次尝试**（与上次处理过的身份不同），后台
 *   列表重算不产生任何意图；
 * - {@link treeSessionsOf} 只决定左树的**显示顺序**（活着的在上），不回灌页签模型。
 */
import type { LaunchAttempt } from './launch-attempts.js'
import { attemptIdentityOf } from './launch-attempts.js'
import {
  isWindowSessionLive,
  type WindowSession,
} from './session-view-model.js'
import { selectService } from './services-store.js'
import { clearRunShared, selectRunShared } from './workbench-bridge.js'

/**
 * 左服务树的显示顺序：活着的槽位在上，同档按最近活动（IDEA 的 Services 也把活应用
 * 放上面）。
 *
 * ★ **只用于树**：会话页签直接吃 `windowSessionsOf` 的「最近活动」顺序 —— 那是四个
 *   窗口共用的唯一页签排序规则（pass3 §D），不能因为服务窗有个树就按窗口重排。
 *
 * @param sessions - 窗口会话（最近活动顺序）。
 * @returns 树渲染用的副本（活着的在前）。
 */
export function treeSessionsOf(sessions: readonly WindowSession[]): readonly WindowSession[] {
  /**
   * 最近一次活动时间（尝试优先于历史实例）。
   * @param session - 窗口会话。
   * @returns 时间戳。
   */
  const activityOf = (session: WindowSession): number =>
    Math.max(session.latest?.startedAt ?? 0, session.attempt?.startedAt ?? 0)
  return [...sessions].sort((left, right) => {
    const live = Number(isWindowSessionLive(right)) - Number(isWindowSessionLive(left))
    return live === 0 ? activityOf(right) - activityOf(left) : live
  })
}

/**
 * 选中一个服务会话（**唯一**的选择写入口）。
 *
 * 树行点击、会话页签点击、上下文同步、启动尝试都调它；它只写两个地方：
 * `services-store.selected`（树高亮 / 页签选中的唯一真相）与共享开发上下文里的
 * `runId`（运行页 / reveal 契约跟着走）。**不**写视图页签、不开关窗、不改成员。
 *
 * 尝试会话（还没有实例）没有 runId 可写：清掉共享上下文，避免上下文同步把选择
 * 抢回旧实例（票 01）。
 *
 * @param sessionId - 会话 id。
 * @param sessions - 当前窗口的窗口会话（按槽位键查）。
 * @param slotKey - 要选中的槽位键。
 * @returns 槽位存在并写入时为 true。
 */
export function selectServiceSession(
  sessionId: string,
  sessions: readonly WindowSession[],
  slotKey: string,
): boolean {
  const session = sessions.find((candidate) => candidate.slotKey === slotKey)
  if (session === undefined) return false
  selectService(slotKey)
  if (session.latest === undefined) clearRunShared(sessionId)
  else selectRunShared(sessionId, session.latest.id)
  return true
}

/**
 * 清空服务窗的选择（最后一张会话页签被关掉时用）。
 *
 * 只清选择，不停进程、不动服务成员身份。
 * @param sessionId - 会话 id。
 */
export function clearServiceSession(sessionId: string): void {
  selectService(undefined)
  clearRunShared(sessionId)
}

/**
 * 外部上下文指向的会话槽位（**纯决策，只读**）。
 *
 * 返回 `undefined` = 上下文指向的就是当前活动会话（或已失效）：**不该写选择**。
 * 这条判据同时挡住两件事：
 * - 用户点树行 / 页签时自己写回的上下文（同一次动作，不能再触发一次选择）；
 * - 后台刷新（上下文没变，会话列表重算不该重放选择）。
 *
 * 返回槽位键 = 外部意图（reveal / 运行页 / Maven 工具窗）指向了另一个会话，
 * 组件应通过 {@link selectServiceSession} 切过去（若是被关掉的页签则一并重开）。
 *
 * 入参是**槽位键**而不是 run id：票 01 的窗口会话只带最新实例（`latest`），而
 * reveal 可能指向同槽位的历史实例；run id → 槽位的解析在调用方用 `routing.ts`
 * 的 `slotKeyOf()` 做（同一份规则），纯函数这里只判「在不在本窗口 / 是不是当前」。
 *
 * @param sessions - 当前窗口的窗口会话。
 * @param activeKey - 当前活动会话的槽位键。
 * @param contextSlotKey - 共享上下文里实例所属的槽位键（解析不到时为 undefined）。
 * @returns 要切换到的槽位键；不需要写时为 undefined。
 */
export function contextSelectionOf(
  sessions: readonly WindowSession[],
  activeKey: string | undefined,
  contextSlotKey: string | undefined,
): string | undefined {
  if (contextSlotKey === undefined) return undefined
  if (!sessions.some((candidate) => candidate.slotKey === contextSlotKey)) return undefined
  if (contextSlotKey === activeKey) return undefined
  return contextSlotKey
}

/** 一次启动尝试在服务窗里要执行的动作（纯决策）。 */
export interface AttemptIntent {
  /** 是否把视图页签切到控制台（只有**新的一次尝试**才为 true）。 */
  readonly showConsole: boolean
  /** 尝试所属槽位（直接选中）。 */
  readonly slotKey: string
  /** 已处理的尝试身份（组件存下来，避免后台刷新重放）。 */
  readonly identity: string
}

/**
 * 新一次启动尝试的意图（**纯决策，只读**）。
 *
 * `handled` 是上一次已经处理过的尝试身份（{@link attemptIdentityOf}）：身份相同 =
 * 不是新事件 → 返回 undefined。这样 effect 即使因为会话列表重算被重跑，也**不会**
 * 把上一次启动再放一遍（评审发现的「后台 tick 抢回旧槽位」）。
 *
 * @param attempt - 本窗口里最近的一次尝试（可能 undefined）。
 * @param handled - 已经处理过的尝试身份。
 * @param sessions - 当前窗口的窗口会话（尝试必须真的落在本窗口里）。
 * @returns 要执行的动作；不是新事件 / 不在本窗口时为 undefined。
 */
export function attemptIntentOf(
  attempt: LaunchAttempt | undefined,
  handled: string | undefined,
  sessions: readonly WindowSession[],
): AttemptIntent | undefined {
  if (attempt === undefined) return undefined
  const identity = attemptIdentityOf(attempt)
  if (identity === handled) return undefined
  if (!sessions.some((candidate) => candidate.slotKey === attempt.slotKey)) return undefined
  return { showConsole: true, slotKey: attempt.slotKey, identity }
}
