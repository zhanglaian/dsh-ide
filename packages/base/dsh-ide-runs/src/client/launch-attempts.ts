/**
 * **启动尝试（Launch Attempt）**：一次「用户点了启动」的客户端瞬态对象
 * （spec run-failure-and-diagnostics §3 D1、§4.4）。
 *
 * ## 为什么需要它
 *
 * 启动是异步的，而**失败时可能根本没有运行实例**（编译失败 / 工具链缺失 /
 * 网关拒绝）。宿主返回的那一句 `reason` 之前只能记进 `launch-outcome.ts` 被服务窗
 * 兜底渲染 —— 于是「点运行失败」出现在服务窗里（票 01 之前的真机问题）。
 *
 * 本模块把「这次启动正在进行 / 失败了」变成**一等对象**：发出请求的同步时刻就写入
 * `preparing`（窗口已打开时页签立即出现）；失败后置 `failed`（同一槽位保留到下一次启动或
 * 用户关掉页签）；成功后**静默移除**（随后 `runs/live` 交付真实实例，同一个槽位）。
 *
 * ## 不落盘、不造伪 RunRecord（D1）
 *
 * 只存在于客户端内存：不写 `runs` 历史、不违反 ADR-0010 的「实例 = 进程组」。
 * 所有 UI 发起路径都经过 `launchConfiguredRun()`，所以天然覆盖全部语言。
 *
 * ## 形状 = 未来宿主契约的形状
 *
 * T1 只有 `reason` / `issue` 字符串接缝（旧宿主）；T2 会给它加结构化的
 * `failure`（`RunFailure`）——本模块的字段名与 spec §4.4 的 DTO 同形，届时只增不改。
 *
 * ## 纯函数边界
 *
 * `beginAttempt()` / `failAttempt()` / `succeedAttempt()` 等是**纯决策**（输入旧列表、
 * 输出新列表），`beginLaunchAttempt()` 等是写模块级 store + 通知订阅者的副作用入口。
 * 单测（`test/client/launch-attempts.test.mjs`）直接打这两层；组件用
 * `useLaunchAttempts()` 订阅。
 */
import type { LaunchRequestMode, RunOrigin } from '../contract.js'
import type { ToolchainIssue } from '@zhangzhian/dsh-ide-shared/toolchain'
import { normalizeRunFailure, type RunFailure } from '@zhangzhian/dsh-ide-shared/run-failure'
import {
  inferRunMode,
  routeRunWindow,
  type MembershipConfig,
  type ToolWindowId,
} from '../routing.js'
import { useSyncExternalStore } from 'react'

/** 一次尝试的状态：进行中 / 已失败（成功不是状态 —— 成功后对象直接消失）。 */
export type LaunchAttemptState = 'preparing' | 'failed'

/** 一次「用户点了启动」的瞬态记录（spec §4.4 的 DTO）。 */
export interface LaunchAttempt {
  /** 发起启动的会话。 */
  readonly sessionId: string
  /** 控制台槽位键（复用 `slotKeyOf` 规则：有配置 `config:<id>`）。 */
  readonly slotKey: string
  /** 启动的运行配置 id。 */
  readonly configId?: string | undefined
  /** 请求侧模式（run / debug / dev）；路由前先用 `inferRunMode()` 归一。 */
  readonly mode: LaunchRequestMode
  /** 启动入口（ADR-0006）。 */
  readonly origin: RunOrigin
  /** 开始时间（毫秒；也是「尝试身份」的一部分 —— 关闭记忆 / 排序用）。 */
  readonly startedAt: number
  /** 当前状态。 */
  readonly state: LaunchAttemptState
  /** 失败原因（宿主 `StartRunResult.reason`）；`failure` 给结构化细节，这里是旧字符串兜底。 */
  readonly reason?: string | undefined
  /** 旧字段：工具链缺口（宿主 `StartRunResult.issue`）；新代码优先读 `failure.issue`。 */
  readonly issue?: ToolchainIssue | undefined
  /**
   * 结构化失败事实（run-failure-and-diagnostics 票 02；spec §4.4）。
   *
   * T1 只有 `reason` / `issue`；T2 起宿主会带 `phase / code / command / logTail /
   * diagnostics / issue`，控制台正文消费它。旧宿主没有该字段时由
   * {@link attemptFailureOf} 兜底归一。
   */
  readonly failure?: RunFailure | undefined
}

/** 开始一次尝试的输入。 */
export interface BeginLaunchAttemptInput {
  /** 会话 id。 */
  readonly sessionId: string
  /** 运行配置 id（启动链路一定有配置）。 */
  readonly configId: string
  /** 请求侧模式。 */
  readonly mode: LaunchRequestMode
  /** 启动入口。 */
  readonly origin: RunOrigin
  /** 开始时间（省略 = 现在；测试可注入）。 */
  readonly startedAt?: number | undefined
}

/** 一次失败的附加信息。 */
export interface LaunchAttemptFailure {
  /** 可读失败原因（宿主给的那一句）。 */
  readonly reason?: string | undefined
  /** 工具链缺口（界面据此给「打开环境设置」；新代码优先读 `failure.issue`）。 */
  readonly issue?: ToolchainIssue | undefined
  /** 结构化失败事实（宿主 `StartRunResult.failure` / 旧数据归一的结果）。 */
  readonly failure?: RunFailure | undefined
}

/** 一个会话内最多保留的尝试数（稳态开销纪律，与 `console/buffer.ts` 的槽位上限一致）。 */
export const MAX_ATTEMPTS_PER_SESSION = 24

/** 模块级最多跟踪的会话数（切换过很多会话时淘汰最久没写的）。 */
const MAX_SESSIONS = 32

/**
 * 配置 id → 槽位键（与 `routing.ts` 的 `slotKeyOf()` 同一条规则：有配置 =
 * `config:<id>`）。单独抽出来是因为启动尝试只有配置 id，没有 `kind/module`。
 *
 * @param configId - 运行配置 id。
 * @returns 槽位键。
 */
export function attemptSlotKeyOf(configId: string): string {
  return `config:${configId}`
}

/**
 * 这条尝试该落在哪个底部工具窗（**与运行实例同一张路由表**，spec §3 D5 / ADR-0011）。
 *
 * ★ 编译阶段失败的例外：`phase === 'prepare'` 是启动前任务（构建工具 / 编译器输出）
 *   没通过，不是进程失败。IDEA 把它放进 **Build Output**，不是 Run 控制台；所以
 *   这里把「本来会去运行 / 调试窗」的 prepare 失败改投构建窗。
 *   服务成员（它的家在服务窗）与构建工具来源（本来就在构建窗）不覆盖 —— 与
 *   `routeRunWindow()` 的既有优先级一致。
 *
 * @param attempt - 尝试。
 * @param configs - 当前运行配置（算服务成员身份用；未加载时为空）。
 * @returns 窗口 id。
 */
export function windowOfLaunchAttempt(
  attempt: LaunchAttempt,
  configs: readonly MembershipConfig[],
): ToolWindowId {
  const config =
    attempt.configId === undefined
      ? undefined
      : configs.find((candidate) => candidate.id === attempt.configId)
  // 尝试不是终端命令，路由表不会返回 undefined；`?? 'run'` 只为类型收窄。
  const window =
    routeRunWindow({
      mode: inferRunMode({ mode: attempt.mode }),
      origin: attempt.origin,
      ...(attempt.configId === undefined ? {} : { configId: attempt.configId }),
      serviceMember: config?.serviceMember === true,
    }) ?? 'run'
  if (window !== 'run' && window !== 'debug') return window
  if (attempt.state !== 'failed' || attempt.failure?.phase !== 'prepare') return window
  return 'build'
}

/**
 * 一次尝试在列表里的身份（关闭记忆 / 「是否还是同一次启动」比较用）。
 *
 * `startedAt` 参与身份：同一槽位**重试**是新的尝试 —— 用户关掉的页签要回来
 * （`markSessionClosed` 的既有语义：重跑拿到新 id 自动出现）。
 *
 * @param attempt - 尝试。
 * @returns 稳定身份串。
 */
export function attemptIdentityOf(attempt: LaunchAttempt): string {
  return `attempt:${attempt.slotKey}:${String(attempt.startedAt)}`
}

/**
 * 按「最近开始」倒序比较两条尝试（`startedAt` 相同用槽位键兜底，保证稳定）。
 * @param left - 左。
 * @param right - 右。
 * @returns 排序值。
 */
function byRecent(left: LaunchAttempt, right: LaunchAttempt): number {
  return right.startedAt - left.startedAt || left.slotKey.localeCompare(right.slotKey)
}

/**
 * **纯决策**：把一次新尝试并进列表（同 `sessionId + slotKey` 只保留最新一条）。
 *
 * @param attempts - 旧列表。
 * @param input - 新尝试的输入。
 * @returns 新列表（新→旧）。
 */
export function beginAttempt(
  attempts: readonly LaunchAttempt[],
  input: BeginLaunchAttemptInput,
): readonly LaunchAttempt[] {
  const slotKey = attemptSlotKeyOf(input.configId)
  const attempt: LaunchAttempt = {
    sessionId: input.sessionId,
    slotKey,
    configId: input.configId,
    mode: input.mode,
    origin: input.origin,
    startedAt: input.startedAt ?? Date.now(),
    state: 'preparing',
  }
  const others = attempts.filter(
    (candidate) => !(candidate.sessionId === input.sessionId && candidate.slotKey === slotKey),
  )
  return [attempt, ...others].sort(byRecent)
}

/**
 * **纯决策**：把某条尝试置为 failed（只改状态与原因，不换 `startedAt`）。
 *
 * 没找到对应尝试时**原样返回**（引用稳定，避免无谓重渲染）。
 *
 * @param attempts - 旧列表。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param failure - 失败原因 / 工具链缺口。
 * @returns 新列表（可能原样）。
 */
export function failAttempt(
  attempts: readonly LaunchAttempt[],
  sessionId: string,
  slotKey: string,
  failure: LaunchAttemptFailure,
): readonly LaunchAttempt[] {
  const index = attempts.findIndex(
    (candidate) => candidate.sessionId === sessionId && candidate.slotKey === slotKey,
  )
  if (index < 0) return attempts
  const previous = attempts[index]
  const failed: LaunchAttempt = {
    sessionId: previous.sessionId,
    slotKey: previous.slotKey,
    mode: previous.mode,
    origin: previous.origin,
    startedAt: previous.startedAt,
    state: 'failed',
    ...(previous.configId === undefined ? {} : { configId: previous.configId }),
    ...(failure.reason === undefined ? {} : { reason: failure.reason }),
    ...(failure.issue === undefined ? {} : { issue: failure.issue }),
    ...(failure.failure === undefined ? {} : { failure: failure.failure }),
  }
  const next = [...attempts]
  next[index] = failed
  return next
}

/**
 * **纯决策**：成功启动后移除该槽位的尝试（不落痕迹）。
 *
 * @param attempts - 旧列表。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @returns 新列表（没找到时原样返回）。
 */
export function succeedAttempt(
  attempts: readonly LaunchAttempt[],
  sessionId: string,
  slotKey: string,
): readonly LaunchAttempt[] {
  const next = attempts.filter(
    (candidate) => !(candidate.sessionId === sessionId && candidate.slotKey === slotKey),
  )
  return next.length === attempts.length ? attempts : next
}

/**
 * **纯决策**：某个会话的全部尝试（新→旧）。
 * @param attempts - 列表。
 * @param sessionId - 会话 id。
 * @returns 过滤结果。
 */
export function attemptsOfSession(
  attempts: readonly LaunchAttempt[],
  sessionId: string,
): readonly LaunchAttempt[] {
  return attempts.filter((attempt) => attempt.sessionId === sessionId)
}

/**
 * **纯决策**：某个会话某个槽位的尝试。
 * @param attempts - 列表。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @returns 尝试；没有时 undefined。
 */
export function attemptOfSlot(
  attempts: readonly LaunchAttempt[],
  sessionId: string,
  slotKey: string,
): LaunchAttempt | undefined {
  return attempts.find(
    (attempt) => attempt.sessionId === sessionId && attempt.slotKey === slotKey,
  )
}

/**
 * 一条宿主启动结果 → 结构化失败事实（**客户端兜底**，spec §4.4 / §4.3）。
 *
 * 新宿主（同一版本）一定带 `failure`；这里仍做兜底归一，覆盖两种防御场景：
 * - 旧宿主 / 旧网关只回 `reason`：按 `configuration` 接缝补 phase/code
 *   （不能出现「空 phase」——UI 的标题映射会拿到 undefined）；
 * - 旧宿主带 `issue`：按 `toolchain` 接缝补，缺口进 `failure.issue`
 *   （「打开环境设置」按钮的数据源）。
 *
 * @param result - 宿主 `StartRunResult` 的失败片段。
 * @returns 保证 phase / code / message 非空的失败事实。
 */
export function attemptFailureOf(result: {
  readonly reason?: string | undefined
  readonly issue?: ToolchainIssue | undefined
  readonly failure?: RunFailure | undefined
}): RunFailure {
  const issue = result.issue
  return normalizeRunFailure(
    {
      ...(result.failure === undefined ? {} : { failure: result.failure }),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      ...(issue === undefined ? {} : { issue }),
    },
    issue === undefined
      ? { phase: 'configuration', code: 'configuration-invalid' }
      : { phase: 'toolchain', code: 'toolchain-missing' },
  )
}

// ─────────────────────────── 模块级 store ───────────────────────────

/**
 * 键 = `<sessionId>\u0000<槽位键>`（`Map` 插入顺序 = 最近写入顺序，封顶淘汰用）。
 *
 * 同一槽位只保留一条：`beginLaunchAttempt` 直接覆盖同一个键。
 */
const store = new Map<string, LaunchAttempt>()

/** 全局快照缓存（`useSyncExternalStore` 要求引用稳定）。 */
let snapshot: readonly LaunchAttempt[] = Object.freeze([])

/** 会话快照缓存：来源快照引用 + 过滤结果。 */
const sessionSnapshots = new Map<string, { readonly source: readonly LaunchAttempt[]; readonly value: readonly LaunchAttempt[] }>()

const listeners = new Set<() => void>()

/** 一个键的两段（`sessionId` / `slotKey` 都不含 NUL）。 */
function keyOf(sessionId: string, slotKey: string): string {
  return `${sessionId}\u0000${slotKey}`
}

/** 拆一个键。 */
function partsOfKey(key: string): { readonly sessionId: string; readonly slotKey: string } {
  const at = key.indexOf('\u0000')
  return { sessionId: key.slice(0, at), slotKey: key.slice(at + 1) }
}

/**
 * 写 store：重建快照 + 通知订阅者。
 *
 * @param next - 新的键表（调用方已处理好封顶 / 覆盖）。
 */
function commit(next: Map<string, LaunchAttempt>): void {
  store.clear()
  for (const [key, attempt] of next) store.set(key, attempt)
  snapshot = Object.freeze([...next.values()].sort(byRecent))
  sessionSnapshots.clear()
  for (const listener of [...listeners]) listener()
}

/**
 * 一个会话的尝试数超过上限时，淘汰最旧的（按写入顺序）。
 *
 * @param next - 待提交的键表（原地删）。
 * @param sessionId - 刚写入的会话。
 */
function capSession(next: Map<string, LaunchAttempt>, sessionId: string): void {
  const keys: string[] = []
  for (const key of next.keys()) {
    if (partsOfKey(key).sessionId === sessionId) keys.push(key)
  }
  while (keys.length > MAX_ATTEMPTS_PER_SESSION) {
    const oldest = keys.shift()
    if (oldest === undefined) break
    next.delete(oldest)
  }
}

/**
 * 会话数超过上限时，淘汰最久没写的会话（键表尾部 = 最近写入）。
 *
 * @param next - 待提交的键表（原地删）。
 */
function capSessions(next: Map<string, LaunchAttempt>): void {
  /** 会话 → 它第一次出现的键（插入顺序 = 最久没写）。 */
  const order: string[] = []
  const seen = new Set<string>()
  for (const key of next.keys()) {
    const { sessionId } = partsOfKey(key)
    if (seen.has(sessionId)) continue
    seen.add(sessionId)
    order.push(sessionId)
  }
  while (order.length > MAX_SESSIONS) {
    const oldest = order.shift()
    if (oldest === undefined) break
    for (const key of [...next.keys()]) {
      if (partsOfKey(key).sessionId === oldest) next.delete(key)
    }
  }
}

/** 把 store 复制成可修改的键表（写入前统一走这一步，保持「要么全写要么不写」）。 */
function draftOf(): Map<string, LaunchAttempt> {
  return new Map(store)
}

/**
 * 全局快照（新→旧；引用稳定）。
 * @returns 尝试列表只读快照。
 */
export function launchAttemptsSnapshot(): readonly LaunchAttempt[] {
  return snapshot
}

/**
 * 订阅**任意**尝试变化（工作台页签状态点 / 路由驱动用）。
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeLaunchAttempts(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 某个会话的尝试列表（非 React；引用按快照缓存，可安全放进 selector）。
 *
 * @param sessionId - 会话 id。
 * @param source - 全局快照（省略 = 当前；测试可注入）。
 * @returns 该会话的尝试（新→旧）。
 */
export function launchAttemptsOf(
  sessionId: string,
  source: readonly LaunchAttempt[] = snapshot,
): readonly LaunchAttempt[] {
  if (source === snapshot) {
    const cached = sessionSnapshots.get(sessionId)
    if (cached !== undefined && cached.source === source) return cached.value
    const value = attemptsOfSession(source, sessionId)
    sessionSnapshots.set(sessionId, { source, value })
    return value
  }
  return attemptsOfSession(source, sessionId)
}

/**
 * 某个会话某个槽位的尝试（非 React）。
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param source - 全局快照（省略 = 当前）。
 * @returns 尝试；没有时 undefined。
 */
export function launchAttemptOfSlot(
  sessionId: string,
  slotKey: string,
  source: readonly LaunchAttempt[] = snapshot,
): LaunchAttempt | undefined {
  return attemptOfSlot(source, sessionId, slotKey)
}

/**
 * 发出启动请求的**同步时刻**写入一条 `preparing` 尝试（spec §4.4 创建规则）。
 *
 * @param input - 会话 / 配置 / 模式 / 来源。
 * @returns 刚写入的尝试（等同 `launchAttemptOfSlot` 的结果）。
 */
export function beginLaunchAttempt(input: BeginLaunchAttemptInput): LaunchAttempt {
  const next = draftOf()
  const slotKey = attemptSlotKeyOf(input.configId)
  const attempt: LaunchAttempt = {
    sessionId: input.sessionId,
    slotKey,
    configId: input.configId,
    mode: input.mode,
    origin: input.origin,
    startedAt: input.startedAt ?? Date.now(),
    state: 'preparing',
  }
  next.delete(keyOf(input.sessionId, slotKey))
  next.set(keyOf(input.sessionId, slotKey), attempt)
  capSession(next, input.sessionId)
  capSessions(next)
  commit(next)
  return attempt
}

/**
 * 把某条尝试置为失败（spec §4.4：同一槽位保留到下一次启动或用户关闭页签）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param failure - 失败原因 / 工具链缺口。
 */
export function failLaunchAttempt(
  sessionId: string,
  slotKey: string,
  failure: LaunchAttemptFailure,
): void {
  const key = keyOf(sessionId, slotKey)
  const previous = store.get(key)
  if (previous === undefined || previous.state === 'failed') return
  const next = draftOf()
  // 用纯函数算同一条转换，store 与单测跑同一份决策。
  const updated = failAttempt([previous], sessionId, slotKey, failure)[0]
  if (updated === undefined) return
  next.set(key, updated)
  commit(next)
}

/**
 * 成功启动后移除该槽位尝试（不落痕迹；随后 `runs/live` 交付真实实例）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @returns 真的移除了时为 true（调用方据此决定要不要清控制台残留行）。
 */
export function succeedLaunchAttempt(sessionId: string, slotKey: string): boolean {
  const key = keyOf(sessionId, slotKey)
  if (!store.has(key)) return false
  const next = draftOf()
  next.delete(key)
  commit(next)
  return true
}

/**
 * 清掉**一个槽位**的尝试（停止实例 / 删除运行配置时用）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @returns 真的移除了时为 true。
 */
export function clearLaunchAttempt(sessionId: string, slotKey: string): boolean {
  const key = keyOf(sessionId, slotKey)
  if (!store.has(key)) return false
  const next = draftOf()
  next.delete(key)
  commit(next)
  return true
}

/**
 * 清理尝试（会话切换 / 停止 / 配置删除时用；`stop` / 关闭页签语义见 spec §4.4）。
 *
 * @param sessionId - 只清这个会话的；省略 = 全清。
 */
export function clearLaunchAttempts(sessionId?: string): void {
  if (sessionId === undefined) {
    if (store.size === 0) return
    commit(new Map())
    return
  }
  const prefix = `${sessionId}\u0000`
  const keys = [...store.keys()].filter((key) => key.startsWith(prefix))
  if (keys.length === 0) return
  const next = draftOf()
  for (const key of keys) next.delete(key)
  commit(next)
}

/**
 * React 绑定：某个会话的启动尝试（新→旧）。
 * @param sessionId - 会话 id。
 * @returns 尝试列表快照。
 */
export function useLaunchAttempts(sessionId: string): readonly LaunchAttempt[] {
  return useSyncExternalStore(
    subscribeLaunchAttempts,
    () => launchAttemptsOf(sessionId),
    () => launchAttemptsOf(sessionId),
  )
}

// ─────────────────────────── 测试用 ───────────────────────────

/** 只有测试用：清空 store、订阅者与快照缓存。 */
export function resetLaunchAttemptsForTest(): void {
  store.clear()
  snapshot = Object.freeze([])
  sessionSnapshots.clear()
  listeners.clear()
}

/**
 * **测试用**：直接写入一个会话的尝试列表（SSR 没有点击与异步响应）。
 *
 * 与 `live-store.ts` 的 `setLiveRunsForTest` 同一套路 —— 只是测试注入点，运行时
 * 装配（`beginLaunchAttempt` / `failLaunchAttempt`）不受影响。
 *
 * @param sessionId - 会话 id。
 * @param next - 该会话的尝试（`sessionId` 会被强制写成参数值）。
 */
export function setLaunchAttemptsForTest(
  sessionId: string,
  next: readonly LaunchAttempt[],
): void {
  const draft = draftOf()
  const prefix = `${sessionId}\u0000`
  for (const key of [...draft.keys()]) {
    if (key.startsWith(prefix)) draft.delete(key)
  }
  for (const attempt of next) {
    const slotKey = attempt.slotKey
    draft.set(keyOf(sessionId, slotKey), { ...attempt, sessionId })
  }
  capSessions(draft)
  commit(draft)
}
