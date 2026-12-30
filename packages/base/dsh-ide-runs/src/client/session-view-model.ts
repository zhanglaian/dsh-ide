/**
 * **会话视图的纯模型**（pass3 票 01；run-failure-and-diagnostics 票 01 加窗口会话）。
 *
 * ## 为什么单独一层
 *
 * 「窗口里显示哪些会话页签、选哪个、每个页签亮什么状态点」全是**纯决策**，
 * 不该散在组件树里（spec pass3「Testing Decisions」的纯函数 seam）。组件只负责
 * 画；单测（`test/client/session-view.test.mjs` / `window-sessions.test.mjs`）与
 * SSR 跑的是同一份代码。
 *
 * ## 两层模型
 *
 * - **槽位分组**（`routing.ts` 的 `slotGroupsOf`，不动）：一条运行实例按槽位分组，
 *   是服务窗左树 / 成员判断 / 既有纯函数测试的基础；
 * - **窗口会话**（本文件的 `windowSessionsOf`）：在槽位分组**之上**叠加「启动尝试」
 *   （`launch-attempts.ts`）。一个会话 = 一个运行配置的页签，可以有实例、也可以
 *   只有一次失败 / 进行中的启动尝试（spec run-failure-and-diagnostics §4.5）。
 *
 * ## 术语
 *
 * - **会话页签**：一个运行配置（槽位）在窗口里的一个标签。同一个配置再启动
 *   复用同一个页签（槽位键不变），所以页签不会随运行次数增长。
 * - **视图页签**：同一个会话的不同展示（控制台 / 线程与变量）；只有窗口提供
 *   ≥2 个视图时才画那一行（单视图窗口不画，避免空 tablist 造噪）。
 *
 * ⚠️ 本文件现在从 `launch-attempts.ts` 取两个**纯决策**（尝试身份 / 尝试路由），
 * 那个模块同时带 React store（`useSyncExternalStore`）；运行时 react 是平台种子
 * 模块，Node 测试也直接可用，不需要额外装配。
 */
import type { RunRecord } from '../contract.js'
import { slotGroupsOf, type MembershipConfig, type SlotGroup, type ToolWindowId } from '../routing.js'
import {
  attemptIdentityOf,
  windowOfLaunchAttempt,
  type LaunchAttempt,
} from './launch-attempts.js'

/**
 * 会话页签上的**状态点**（spec pass3 §D）。
 *
 * 只有三种语义：运行中 / 失败 / 已停止。`starting` / `stopping` / `queued`
 * 都属于「还活着」（进程在、用户需要知道），统一映射成 `running`。
 */
export type SessionDot = 'running' | 'failed' | 'stopped'

/** 一个会话页签（一个运行配置 / 一个槽位一个）。 */
export interface SessionTab {
  /** 槽位键（`routing.ts` 的 `slotKeyOf`）—— 页签身份与槽位记忆共用它。 */
  readonly slotKey: string
  /** 页签标题：该槽位最新一次活动的名字（实例 label / 配置名）。 */
  readonly title: string
  /** 状态点（失败 > 运行中 > 已停止，见 {@link sessionDotOf}）。 */
  readonly dot: SessionDot
  /** 该槽位最新一条 run 的 id（只有实例才有）。 */
  readonly latestRunId?: string | undefined
  /**
   * 页签的**关闭记忆身份**：有实例 = 最新 run id；只有尝试 = 尝试身份
   * （`attempt:<slotKey>:<startedAt>`，见 {@link sessionIdentityOf}）。
   *
   * ⚠️ 名字刻意不叫 `sessionId`：全仓的 `sessionId` 是**对话会话**（DSH session），
   * 这里只是「页签关闭记忆的键」。混用会让读者以为要拿它去调会话作用域端点。
   */
  readonly identity: string
  /** 该会话是否还活着（活动页签回落时优先选存活的；preparing 尝试算活）。 */
  readonly live: boolean
  /** 启动尝试正在 preparing（页签上显示「正在启动…」）。 */
  readonly preparing?: boolean | undefined
}

/** 还算「活着」的 run 状态（与 `view.ts` 的 `isLiveRun` 同口径，这里不 import）。 */
const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'running',
  'stopping',
])

/**
 * 一条 run 是否还活着。
 *
 * @param run - run 记录（或其片段）。
 * @returns 排队 / 启动 / 运行 / 停止中为 true。
 */
export function isSessionLive(run: Pick<RunRecord, 'status'>): boolean {
  return LIVE_STATUSES.has(run.status)
}

/**
 * 一条 run 的状态 → 页签状态点。
 *
 * @param run - run 记录。
 * @returns `failed` / `running` / `stopped`。
 */
export function dotOfRun(run: Pick<RunRecord, 'status'>): SessionDot {
  if (run.status === 'failed') return 'failed'
  if (isSessionLive(run)) return 'running'
  return 'stopped'
}

/**
 * 多个候选状态点按**失败优先**合并（失败 > 运行中 > 已停止）。
 *
 * 一个槽位理论上同时只有一条活实例，但「重跑先停」之间可能重叠一帧（旧实例
 * 还在停、新实例已经失败），这时失败必须先报出来 —— 用户要能一眼看到坏的那个。
 *
 * @param candidates - 候选点（可为空）。
 * @returns 合并后的点；空列表按「已停止」处理。
 */
export function sessionDotPriority(candidates: readonly SessionDot[]): SessionDot {
  if (candidates.includes('failed')) return 'failed'
  if (candidates.includes('running')) return 'running'
  return 'stopped'
}

/**
 * 一个槽位的状态点：以**最新实例**为准，叠加「同槽位还有别的活实例」这一事实。
 *
 * ★ 历史失败**不参与**：同一配置失败后再跑成功，页签必须回到运行中/已停止，
 * 不能永远红着。只有最新实例失败、或最新实例之外还有活实例时，失败优先规则
 * 才生效（见 {@link sessionDotPriority}）。
 *
 * @param group - 槽位分组。
 * @returns 状态点。
 */
export function sessionDotOf(group: SlotGroup): SessionDot {
  const candidates: SessionDot[] = [dotOfRun(group.latest)]
  for (const run of group.runs) {
    if (run === group.latest || !isSessionLive(run)) continue
    candidates.push('running')
  }
  return sessionDotPriority(candidates)
}

/**
 * **窗口会话**（spec run-failure-and-diagnostics §4.5）：一个有实例或有启动尝试的
 * 运行配置在窗口里的一个页签。四个窗口共用。
 *
 * 尝试与实例可以同时存在（同一配置历史上跑过、这一次启动失败）：仍然只有**一个**
 * 会话，`attempt` 覆盖状态点与标题 —— 页签不能因为一次失败多出一行。
 */
export interface WindowSession {
  /** 槽位键（`routing.ts` 的 `slotKeyOf` 规则：有配置 `config:<id>`）。 */
  readonly slotKey: string
  /** 页签标题：配置名（拿不到配置时用实例 label / 槽位键兜底）。 */
  readonly title: string
  /** 状态点：尝试（preparing = running / failed = failed）优先于实例状态。 */
  readonly dot: SessionDot
  /** 该槽位最新一条运行实例（历史实例也算；没有实例时 undefined）。 */
  readonly latest?: RunRecord | undefined
  /** 进行中 / 刚失败的启动尝试（没有尝试时 undefined）。 */
  readonly attempt?: LaunchAttempt | undefined
}

/**
 * `windowSessionsOf` 需要的配置形状：成员身份（`routing.ts` 的 `MembershipConfig`）
 * + 显示名。`LaunchConfig` 结构上满足它，服务窗的测试夹具也满足。
 */
export interface WindowSessionConfig extends MembershipConfig {
  /** 配置显示名（尝试页签在还没实例时用它当标题）。 */
  readonly name?: string | undefined
}

/**
 * 一个窗口会话的**身份**（关闭记忆 / 「是否还是同一次活动」比较用）。
 *
 * - 有尝试 → 尝试身份（`attempt:<slotKey>:<startedAt>`）：同一槽位**重试**是新的
 *   尝试，用户关掉的页签要回来（与既有「重跑拿到新 run id 页签自动回来」同构）；
 * - 只有实例 → 最新 run id（pass3 的既有语义）。
 *
 * @param session - 窗口会话。
 * @returns 身份串。
 */
export function sessionIdentityOf(session: WindowSession): string {
  if (session.attempt !== undefined) return attemptIdentityOf(session.attempt)
  return session.latest?.id ?? session.slotKey
}

/**
 * 一个窗口会话是否还活着（活动页签回落优先选存活的）。
 *
 * preparing 尝试算活着（用户刚点下去，界面上就是「启动中」）；失败尝试不算。
 *
 * @param session - 窗口会话。
 * @returns 活着时为 true。
 */
export function isWindowSessionLive(session: WindowSession): boolean {
  if (session.attempt !== undefined) return session.attempt.state === 'preparing'
  return session.latest !== undefined && isSessionLive(session.latest)
}

/**
 * 一次尝试对应的状态点（preparing → 运行中；failed → 失败）。
 * @param attempt - 启动尝试。
 * @returns 状态点。
 */
function dotOfAttempt(attempt: LaunchAttempt): SessionDot {
  return attempt.state === 'failed' ? 'failed' : 'running'
}

/**
 * 尝试会话的标题：配置名优先，其次该槽位历史实例的 label，最后槽位键兜底。
 * @param attempt - 启动尝试。
 * @param configs - 运行配置（可能还没加载）。
 * @param latest - 该槽位最新实例（可能没有）。
 * @returns 标题。
 */
function titleOfAttempt(
  attempt: LaunchAttempt,
  configs: readonly WindowSessionConfig[],
  latest: RunRecord | undefined,
): string {
  const config =
    attempt.configId === undefined
      ? undefined
      : configs.find((candidate) => candidate.id === attempt.configId)
  if (config?.name !== undefined && config.name !== '') return config.name
  return latest?.label ?? attempt.slotKey
}

/**
 * 一个窗口里最近一次活动的时间（尝试优先于历史实例 —— 尝试是更新的那次启动）。
 * @param session - 窗口会话。
 * @returns 时间戳。
 */
function activityAtOf(session: WindowSession): number {
  return Math.max(session.latest?.startedAt ?? 0, session.attempt?.startedAt ?? 0)
}

/**
 * **窗口会话列表**：`slotGroupsOf()` ∪ 该窗口的启动尝试（spec §4.5）。
 *
 * 规则：
 * - 有实例的槽位沿用分组（标题 / 状态点 / 排序规则不变）；
 * - 有尝试的槽位叠加尝试：preparing 页签（窗口已打开时）立即出现并显示运行中点，
 *   failed 变失败点；标题用配置名（拿不到用实例 label / 槽位键兜底）；
 * - 尝试与实例同槽位时只占**一个**会话；
 * - 排序仍按「最近活动」一条规则（实例 `startedAt` / 尝试 `startedAt` 取大者），
 *   不按窗口重排。
 *
 * @param runs - 运行实例（当前窗口的候选，函数内部按路由表再筛一次）。
 * @param configs - 运行配置（成员身份 + 显示名）。
 * @param windowId - 目标窗口。
 * @param attempts - 启动尝试（同会话；函数内部按路由表再筛）。
 * @returns 该窗口的窗口会话（新→旧）。
 */
export function windowSessionsOf(
  runs: readonly RunRecord[],
  configs: readonly WindowSessionConfig[],
  windowId: ToolWindowId,
  attempts: readonly LaunchAttempt[],
): readonly WindowSession[] {
  const sessions = new Map<string, WindowSession>()
  for (const group of slotGroupsOf(runs, configs, windowId)) {
    sessions.set(group.slotKey, {
      slotKey: group.slotKey,
      title: group.latest.label,
      dot: sessionDotOf(group),
      latest: group.latest,
    })
  }
  for (const attempt of attempts) {
    // 尝试的窗口归属和运行实例走同一张路由表（服务成员 / debug / 构建来源）。
    if (windowOfLaunchAttempt(attempt, configs) !== windowId) continue
    const existing = sessions.get(attempt.slotKey)
    sessions.set(attempt.slotKey, {
      slotKey: attempt.slotKey,
      title: titleOfAttempt(attempt, configs, existing?.latest),
      dot: dotOfAttempt(attempt),
      ...(existing?.latest === undefined ? {} : { latest: existing.latest }),
      attempt,
    })
  }
  return [...sessions.values()].sort(
    (left, right) =>
      activityAtOf(right) - activityAtOf(left) || left.slotKey.localeCompare(right.slotKey),
  )
}

/**
 * 窗口会话 → 会话页签（关闭记忆的过滤也在这里，四个窗口共用一份）。
 *
 * @param sessions - 窗口会话（新→旧）。
 * @param closeKeys - 被用户关掉的页签：槽位键 → 关闭时的会话身份（`closeKey`，
 *   见 {@link sessionIdentityOf}）。名字不叫 `closedRuns`：值不是 run，是身份串。
 * @returns 可见的会话页签（顺序沿用窗口会话）。
 */
export function sessionTabsOfSessions(
  sessions: readonly WindowSession[],
  closeKeys: ReadonlyMap<string, string> = new Map(),
): readonly SessionTab[] {
  const tabs: SessionTab[] = []
  for (const session of sessions) {
    const identity = sessionIdentityOf(session)
    // 关闭只移除视图：同一会话身份不回来；重试 / 重跑换了身份 → 自动回来。
    if (closeKeys.get(session.slotKey) === identity) continue
    tabs.push({
      slotKey: session.slotKey,
      title: session.title,
      dot: session.dot,
      identity,
      ...(session.latest === undefined ? {} : { latestRunId: session.latest.id }),
      live: isWindowSessionLive(session),
      ...(session.attempt?.state === 'preparing' ? { preparing: true } : {}),
    })
  }
  return tabs
}

/**
 * 槽位分组 → 会话页签（**一个配置一个页签**，顺序沿用分组的「最近启动」倒序）。
 *
 * 关闭页签的规则放在模型里而不是组件状态里：`closeKeys` 记「关掉时的会话身份」
 * ——同一配置**重跑**得到新的 run id / 重试得到新的尝试身份，页签自动回来；
 * 后台刷新不会。
 *
 * 票 01 起这是 `windowSessionsOf` 的**无尝试子集**：保留给服务窗左树的旧用例 /
 * 不需要尝试语义的纯函数测试；四个窗口的正式渲染走
 * {@link windowSessionsOf} + {@link sessionTabsOfSessions}。
 *
 * @param groups - 窗口里的槽位分组（新→旧）。
 * @param closeKeys - 被用户关掉的页签：槽位键 → 关闭时的会话身份。
 * @returns 可见的会话页签（按最近活动排序）。
 */
export function sessionTabsOf(
  groups: readonly SlotGroup[],
  closeKeys: ReadonlyMap<string, string> = new Map(),
): readonly SessionTab[] {
  return sessionTabsOfSessions(
    groups.map((group) => ({
      slotKey: group.slotKey,
      title: group.latest.label,
      dot: sessionDotOf(group),
      latest: group.latest,
    })),
    closeKeys,
  )
}

/**
 * 记「用户关掉了这个会话页签」（**只移除视图，不停止进程 / 不动成员身份**）。
 *
 * 关闭标记的形状是「槽位键 → 关闭那一刻的会话身份（`closeKey`，有实例 = 最新
 * run id、只有尝试 = 尝试身份）」：同一配置**重跑 / 重试**会拿到新身份，
 * {@link sessionTabsOf} 比对不上 → 页签自动回来；后台刷新（同一身份）则不会把
 * 它顶回来。
 *
 * 纯函数：四个窗口的关闭逻辑（`session-tabs.ts` 的共享 hook）都调它，关闭语义
 * 只有一处实现。
 *
 * @param closeKeys - 现有的关闭标记。
 * @param slotKey - 被关掉的槽位键。
 * @param closeKey - 关闭那一刻该槽位的会话身份（{@link sessionIdentityOf}）。
 * @returns 新的关闭标记（没变化时返回原引用，避免无谓重渲染）。
 */
export function markSessionClosed(
  closeKeys: ReadonlyMap<string, string>,
  slotKey: string,
  closeKey: string,
): ReadonlyMap<string, string> {
  if (closeKeys.get(slotKey) === closeKey) return closeKeys
  const next = new Map(closeKeys)
  next.set(slotKey, closeKey)
  return next
}

/**
 * 清除一个会话页签的关闭标记（让页签重新出现）。
 *
 * 用在「用户又从服务树里点了这个会话」与「外部 reveal 指向它」：关闭只是把视图
 * 收起来，用户明确要再看它时得能回来（spec §D：仍在跑的会话可重新选中）。
 *
 * @param closeKeys - 现有的关闭标记。
 * @param slotKey - 槽位键。
 * @returns 新的关闭标记（本来就没关时返回原引用）。
 */
export function markSessionOpen(
  closeKeys: ReadonlyMap<string, string>,
  slotKey: string,
): ReadonlyMap<string, string> {
  if (!closeKeys.has(slotKey)) return closeKeys
  const next = new Map(closeKeys)
  next.delete(slotKey)
  return next
}

/**
 * 当前该选中哪个会话页签（**只读**，兜底不落盘）。
 *
 * 规则（spec pass3 §D）：
 * 1. 记忆命中 → 用它（用户手选的页签不被后台刷新抢走）；
 * 2. 记忆失效（页签被关 / 实例没了）→ 回落到**最新的存活会话**；
 * 3. 没有存活会话 → 回落到最新页签；
 * 4. 一个都没有 → `undefined`（窗口画可读空态）。
 *
 * ★ 兜底值只用于渲染，**绝不回写**槽位记忆（写入口只有用户点选与用户动作
 *   启动）——否则后台刷新一次就会把窗口卡在旧页签上。
 *
 * @param tabs - 可见的会话页签（新→旧）。
 * @param stored - 记忆里的槽位键。
 * @returns 活动页签的槽位键；没有页签时 undefined。
 */
export function activeSessionKeyOf(
  tabs: readonly SessionTab[],
  stored: string | undefined,
): string | undefined {
  if (stored !== undefined && tabs.some((tab) => tab.slotKey === stored)) return stored
  return tabs.find((tab) => tab.live)?.slotKey ?? tabs[0]?.slotKey
}

/**
 * 采用会话视图的四个窗口（运行 / 调试 / 构建 / 服务）。
 *
 * 票 03 起服务窗的右侧也换成同一份 `SessionView`（左侧服务树保留），所以它也进了
 * 这张表：视图列表、视图页签文案、class 前缀、`data-runs-session-*` 探针与调试窗
 * 完全同一份实现。
 */
export type SessionWindowId = 'run' | 'debug' | 'build' | 'services'

/**
 * 视图 id。
 *
 * - `threads` = 「线程与变量」（票 02 给调试窗加的第二个视图，IDEA 里默认那一个）；
 * - `console` = 控制台（运行 / 构建窗唯一的视图，也是调试窗的第二个视图）。
 */
export type SessionViewId = 'threads' | 'console'

/**
 * 一个字符串是不是合法的视图 id（受控视图回调把 `string` 收窄成 {@link SessionViewId}）。
 *
 * `SessionView` 的 `onViewSelect` 传的是当前视图列表里的 id；调用方（服务窗）把它
 * 写回自己的 store 时用这个守卫收窄，不写 `as` 断言。
 *
 * @param value - 任意字符串。
 * @returns 是 `threads` / `console` 时为 true。
 */
export function isSessionViewId(value: string): value is SessionViewId {
  return value === 'threads' || value === 'console'
}

/**
 * 每个窗口提供哪些视图（spec pass3 §B 的表）。
 *
 * - 调试窗 = `线程与变量 / 控制台`（票 02；顺序即视图页签顺序，**第一个默认选中**，
 *   所以默认视图天然是「线程与变量」）；
 * - 服务窗 = 与调试窗**同一组视图**（票 03；左侧服务树保留，右侧是同一份
 *   `SessionView`），默认也开「线程与变量」；
 * - 运行 / 构建窗 = 只有控制台 → 单视图 → 会话视图**不画**视图页签条（spec §D）。
 *
 * @param windowId - 窗口 id。
 * @returns 视图 id 列表（顺序 = 视图页签顺序；第一个默认选中）。
 */
export function windowViewsOf(windowId: SessionWindowId): readonly SessionViewId[] {
  switch (windowId) {
    case 'debug':
    case 'services':
      return ['threads', 'console']
    case 'run':
    case 'build':
      return ['console']
  }
}
