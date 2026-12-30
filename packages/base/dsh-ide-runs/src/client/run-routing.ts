/**
 * 运行实例 → 底部工具窗的**接线层**（票 05；二轮票 03 重写触发模型）。
 *
 * ## 两个触发点（spec §D）
 *
 * 1. **用户动作**（{@link routeLaunchedRun}）：本客户端发起的启动（gutter ▶、运行页 /
 *    服务窗 / 运行配置行的启动按钮）拿到新实例后直接路由 —— 用户点了运行，窗口要
 *    **立刻**开并切过去，哪怕他这次会话里关过它。
 * 2. **后台刷新**（{@link syncRouting}）：订阅 `runs/live` 与本会话的运行配置。
 *    后台**永远不开窗、不抢焦点、不写槽位**——它只更新页签状态点（spec §E）。
 *
 * ## 跨 bundle 的用户动作（构建工具工具窗 / `*.execute`）
 *
 * Maven / Gradle 工具窗的「执行」在各自包里直接调宿主端点（`devtoolsMaven.mavenRun` /
 * `devtoolsGradle.gradleRun`），不经本客户端，所以它们**只能从 `runs/live` 发现**。
 * 但它们是**用户动作**（spec §D 明确列出），不能按后台处理 —— 否则「从工具窗执行
 * 目标 → 构建窗」会回归成不开窗。判据用 ADR-0011 的不变量：
 * `origin.source === 'maven' | 'gradle'` **只**由对应工具窗 / `*.execute` 写入
 * （AI 启动是 `unknown`、依赖下载 / 启动前编译不是 run 记录）。所以规则是：
 *
 * - **首次看到的、还活着的**构建工具来源实例 → 按用户动作开窗 + 写槽位
 *   （每个 run id 只认一次，状态刷新不会重复开）；
 * - 其它后台新实例（AI / 未知来源 / 历史 / 已停止）→ 不开窗。
 *
 * 历史 / 已停止的实例（持久化读回的记录）继续参与列表渲染，但**不参与**开窗 /
 * 激活 / 槽位记忆：状态点只看 `isLiveRun`（以及 10 分钟内的失败），槽位只在
 * 用户动作（含上面这个跨 bundle 用户动作）或用户手选时写。
 *
 * 纯决策（哪条 run 进哪个窗口、槽位键）在 `src/routing.ts`，本文件只做副作用。
 */

import type { RunRecord } from '../contract.js'
import {
  ROUTED_WINDOW_IDS,
  isBuildToolOrigin,
  routeOfRun,
  slotKeyOf,
  windowRunsOf,
  type ToolWindowId,
} from '../routing.js'
import { isLiveRun, isRecentFailure } from '../view.js'
import type { LaunchConfig } from '../launch/contract.js'
import {
  clearLaunchAttempts,
  launchAttemptsOf,
  windowOfLaunchAttempt,
  type LaunchAttempt,
} from './launch-attempts.js'
import { ensureLaunchConfigs, launchConfigsOf, subscribeLaunchConfigs } from './launch-store.js'
import { liveRunsOf, watchLiveRuns } from './live-store.js'
import {
  notifyPaneStatusShared,
  requestWindowOpen,
  subscribeWorkbenchBridge,
  workbenchBridge,
} from './workbench-bridge.js'
import { setWindowSlotKey } from './window-slot.js'

/** 一个 run 已经路由到的形状（窗口 + 槽位键）。 */
interface RoutedShape {
  readonly window: ToolWindowId
  readonly slotKey: string
}

/**
 * 页签状态点的取值（跨 bundle 的结构同工作台 `WindowActivity`）。
 *
 * - `running`：这个窗口里还有活着的实例（含排队 / 启动中 / 停止中）；
 * - `failed`：这个窗口里有 10 分钟内失败的实例（`FAILED_WINDOW_MS`）。
 */
export type WindowActivity = 'running' | 'failed'

/** 用户动作的开窗请求要先记住窗口（工作台可能还没加载完），桥一装上就补开。 */
const pendingUserOpens = new Map<string, Set<string>>()

/** 每个会话上次算出的「窗口活动」指纹（只在变化时通知页签条）。 */
const lastActivitySignatures = new Map<string, string>()

/** 每个会话已经见过的 run id（识别跨 bundle 的用户动作，避免状态刷新重复开窗）。 */
const seenRunIds = new Map<string, Set<string>>()

/**
 * 每个会话**第一次**装上路由驱动的时间戳。
 *
 * ★ 跨 bundle 用户动作（构建工具来源的实例）只认「驱动装上之后才开始」的那些：
 *   `installRoutingDriver` 里的基线调用发生在 `watchLiveRuns` 订阅之前，那一刻
 *   live 快照通常是空的（`runs/live` 还没推第一帧），所以光靠「基线一次」挡不住
 *   「刷新页面时本来就在跑的 Maven / Gradle 构建」——它会在第一帧被当成刚发生的用户动作，
 *   把构建窗弹出来（spec §D：打开项目不该自己开窗）。用开始时间兜这道底。
 */
const driverInstalledAt = new Map<string, number>()

/** 取（或建）一个会话的驱动安装时间；已存在时保留最早那个（会话重挂载不刷新基线）。 */
function driverInstalledAtOf(sessionId: string): number {
  const existing = driverInstalledAt.get(sessionId)
  if (existing !== undefined) return existing
  const now = Date.now()
  driverInstalledAt.set(sessionId, now)
  return now
}

/** 「见过的 run id」保留的会话数上限（稳态开销纪律，和其它模块级 Map 一致）。 */
const SEEN_SESSIONS_MAX = 32

/**
 * 取（或建）一个会话的「见过的 run id」集合。
 * @param sessionId - 会话 id。
 * @returns 集合（会被原地写入）。
 */
function seenRunIdsOf(sessionId: string): Set<string> {
  const existing = seenRunIds.get(sessionId)
  if (existing !== undefined) return existing
  const created = new Set<string>()
  seenRunIds.set(sessionId, created)
  while (seenRunIds.size > SEEN_SESSIONS_MAX) {
    const oldest = seenRunIds.keys().next()
    if (oldest.done === true) break
    seenRunIds.delete(oldest.value)
  }
  return created
}

/**
 * 从配置列表里找一条配置。
 * @param configs - 配置列表。
 * @param configId - 配置 id（可能没有）。
 * @returns 配置或 undefined。
 */
function configOf(configs: readonly LaunchConfig[], configId: string | undefined): LaunchConfig | undefined {
  if (configId === undefined || configId === '') return undefined
  return configs.find((config) => config.id === configId)
}

/**
 * 一条 run 现在该去哪（读当前配置缓存算成员身份）。
 *
 * @param sessionId - 会话 id。
 * @param run - run 记录。
 * @returns 窗口 + 槽位键；终端命令返回 `undefined`。
 */
export function routeOfRunNow(
  sessionId: string,
  run: RunRecord,
): RoutedShape | undefined {
  const window = routeOfRun(run, configOf(launchConfigsOf(sessionId), run.configId))
  return window === undefined ? undefined : { window, slotKey: slotKeyOf(run) }
}

/**
 * 一个窗口当前的**后台活动**（页签状态点的数据源）。
 *
 * 只认「活着」的实例（{@link isLiveRun}，含排队）与 10 分钟内的失败；持久化的
 * 历史 / 早已停止的实例不产生状态点 —— 否则刷新页面后每个窗口都亮着一颗点。
 *
 * ★ 票 01：进行中 / 刚失败的启动尝试也算活动（preparing = running、failed =
 *   failed）—— 窗口关着时用户点启动，页签条上也要能看出「那条正在起 / 失败了」。
 *
 * @param sessionId - 会话 id。
 * @param windowId - 窗口 id。
 * @returns `running` / `failed` / `undefined`（无活动）。
 */
export function windowActivityOf(
  sessionId: string,
  windowId: ToolWindowId,
): WindowActivity | undefined {
  const runs = liveRunsOf(sessionId)
  const configs = launchConfigsOf(sessionId)
  const now = Date.now()
  let failed = false
  for (const run of windowRunsOf(runs, configs, windowId)) {
    if (isLiveRun(run)) return 'running'
    if (isRecentFailure(run, now)) failed = true
  }
  for (const attempt of launchAttemptsOf(sessionId)) {
    if (windowOfLaunchAttempt(attempt, configs) !== windowId) continue
    if (attempt.state === 'preparing') return 'running'
    failed = true
  }
  return failed ? 'failed' : undefined
}

/**
 * 算一次本会话四个窗口的活动指纹；变了才通知页签条重算状态点。
 *
 * @param sessionId - 会话 id。
 */
function syncWindowActivity(sessionId: string): void {
  const signature = ROUTED_WINDOW_IDS.map(
    (windowId) => `${windowId}:${windowActivityOf(sessionId, windowId) ?? ''}`,
  ).join('|')
  if (lastActivitySignatures.get(sessionId) === signature) return
  lastActivitySignatures.set(sessionId, signature)
  notifyPaneStatusShared()
}

/**
 * 请求「用户动作」开窗；工作台还没加载时把请求记下来，桥装上再补。
 *
 * 为什么需要补开：启动结果可能在 `devtoolsWorkbench` 服务出现之前就回来（兄弟
 * bundle 的加载顺序不保证）。后台刷新不能替用户开窗，所以这条用户意图只能由
 * 本模块自己记住 —— 它不是"稍后再试"，而是"这次启动的窗口还没打开"。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id。
 */
function requestUserOpen(sessionId: string, paneId: string): void {
  if (requestWindowOpen(sessionId, paneId, 'user')) return
  const pending = pendingUserOpens.get(sessionId) ?? new Set<string>()
  pending.add(paneId)
  pendingUserOpens.set(sessionId, pending)
}

/**
 * 把挂着的「用户动作开窗」补开掉（桥装上 / 工作台替换时）。
 * @param sessionId - 会话 id。
 */
function flushPendingUserOpens(sessionId: string): void {
  const pending = pendingUserOpens.get(sessionId)
  if (pending === undefined) return
  pendingUserOpens.delete(sessionId)
  for (const paneId of pending) requestWindowOpen(sessionId, paneId, 'user')
}

/**
 * 路由一条**刚刚启动**的 run（**用户动作**路径）。
 *
 * - 槽位记忆切到它（同一配置再启动 = 同一个键，不新增行）—— 这是允许写槽位的
 *   两个时机之一（另一个是用户手选）；
 * - 打开并激活它该去的窗口（服务窗也一样：默认不打开，所以用户动作要开）；
 * - 更新页签状态点的活动指纹。
 *
 * @param sessionId - 会话 id。
 * @param run - 新实例（宿主返回的 `StartRunResult.run`）。
 */
export function routeLaunchedRun(sessionId: string, run: RunRecord): void {
  const shape = routeOfRunNow(sessionId, run)
  if (shape === undefined) return
  // 记成「见过」：之后 `runs/live` 里同一条记录不会再被当成跨 bundle 的新用户动作。
  seenRunIdsOf(sessionId).add(run.id)
  setWindowSlotKey(sessionId, shape.window, shape.slotKey)
  requestUserOpen(sessionId, shape.window)
  syncWindowActivity(sessionId)
}

/**
 * 路由一条**刚刚开始 / 失败的启动尝试**（**用户动作**路径；票 01）。
 *
 * 与 {@link routeLaunchedRun} 的区别只是「手里还没有 RunRecord」：启动物理对象是
 * `LaunchAttempt`，但窗口归属 / 槽位记忆 / 开窗触发规则**完全同一份** —— 一般失败
 * 尝试与运行实例落在同一个窗口（spec §3 D5）。唯一例外是编译阶段（`prepare`）
 * 失败：它按 IDEA 的 Build Output 落构建窗（见 `windowOfLaunchAttempt()`）。
 *
 * ★ `open: false` 用于 **preparing**：启动请求刚发出时还没有结果，此时开窗会先弹出
 *   一个「运行」窗，编译失败后再跳到「构建」窗，留下一个空窗（IDEA 在编译期间也不开
 *   Run）。preparing 只写槽位记忆与页签状态点；真正的开窗交给成功后的
 *   `routeLaunchedRun()` 或失败后的本函数（默认 `open: true`）。
 *
 * @param sessionId - 会话 id。
 * @param attempt - 启动尝试。
 * @param options - `open: false` = 只写槽位记忆 / 活动点，不开窗（缺省开窗）。
 * @returns 窗口 id（终端命令以外永远有值）。
 */
export function routeLaunchAttempt(
  sessionId: string,
  attempt: LaunchAttempt,
  options: { readonly open?: boolean } = {},
): ToolWindowId {
  const windowId = windowOfLaunchAttempt(attempt, launchConfigsOf(sessionId))
  setWindowSlotKey(sessionId, windowId, attempt.slotKey)
  if (options.open !== false) requestUserOpen(sessionId, windowId)
  syncWindowActivity(sessionId)
  return windowId
}

/**
 * 把「首次看到的、还活着的、构建工具来源」实例按**用户动作**接住。
 *
 * 见文件头的「跨 bundle 的用户动作」：这些实例在 Maven / Gradle 工具窗里由用户
 * 点「执行」发起，但本客户端只能从流里看到；`origin.source === 'maven' | 'gradle'`
 * 是 ADR-0011 里唯一由对应工具窗 / `*.execute` 写入的来源，所以可以安全地当作 user。
 *
 * 每个 run id 只处理一次（后续状态刷新不会重复开窗）。`baseline` 为真时只登记、
 * 不执行 —— 驱动刚装上时用当前帧做基线（别把上一次会话就在跑的构建当成
 * 刚刚发生的用户动作）。
 *
 * @param sessionId - 会话 id。
 * @param options - `baseline: true` = 只登记当前帧，不触发开窗。
 */
function adoptCrossBundleUserLaunches(sessionId: string, options: { readonly baseline: boolean }): void {
  const runs = liveRunsOf(sessionId)
  const seen = seenRunIdsOf(sessionId)
  /*
   * 只在「真的装过驱动」的会话里按开始时间判新旧。测试与单次同步会直接调本函数、
   * 不经过 `installRoutingDriver`，那时没有安装时间戳 —— 不能凭空造一个基线。
   */
  const installedAt = driverInstalledAt.get(sessionId)
  const fresh: RunRecord[] = []
  for (const run of runs) {
    if (seen.has(run.id)) continue
    seen.add(run.id)
    // 历史 / 已停止 / AI / 未知来源都不算用户动作。
    if (!isLiveRun(run) || !isBuildToolOrigin(run.origin)) continue
    /*
     * 驱动装上之前就已经在跑的不算用户动作（刷新页面 / 切回会话 / 插件重挂载都会
     * 让它们出现在第一帧里）。基线的空快照挡不住这一帧，所以按开始时间再判一次。
     */
    if (installedAt !== undefined && run.startedAt < installedAt) continue
    fresh.push(run)
  }
  if (options.baseline || fresh.length === 0) return
  // 旧的先开、新的后开：最后激活的是最新那次执行。
  fresh.sort((left, right) => left.startedAt - right.startedAt)
  for (const run of fresh) routeLaunchedRun(sessionId, run)
}

/**
 * 按当前 `runs/live` **重算后台活动**（后台刷新路径）。
 *
 * ★ 这个函数**不**开窗、**不**激活、**不**写槽位（二轮票 03，spec §D）。唯一例外
 * 是文件头描述的「跨 bundle 用户动作」（首次看到的构建工具来源实例）——它不是后台
 * 刷新，只是本客户端只能从流里发现。历史 / 已停止实例在 {@link windowActivityOf}
 * 里被 `isLiveRun` / `isRecentFailure` 挡掉，用户手选的槽位也不会被这里覆盖。
 *
 * @param sessionId - 会话 id。
 */
export function syncRouting(sessionId: string): void {
  adoptCrossBundleUserLaunches(sessionId, { baseline: false })
  syncWindowActivity(sessionId)
}

/**
 * 装上一个会话的路由驱动（`apply()` 里装一次，跟随当前挂载会话）。
 *
 * 订阅两件事：
 * - `runs/live`：Maven / Gradle / AI / 服务窗口重跑等**非本客户端发起**的启动；
 * - 运行配置列表：切换「服务成员」后立刻重算（在跑的实例跟着搬窗口，活动点跟着换窗）。
 *
 * @param sessionId - 会话 id。
 * @returns 卸载函数。
 */
export function installRoutingDriver(sessionId: string): () => void {
  const sync = (): void => {
    syncRouting(sessionId)
  }
  // 成员身份在配置里：驱动必须确保配置已经拉过（面板没挂时没人替我们拉）。
  ensureLaunchConfigs(sessionId)
  /*
   * 基线：把「驱动装上那一刻已经存在」的实例登记为见过。之后的 `runs/live` 帧里
   * 再冒出来的构建工具来源实例才算跨 bundle 的用户动作 —— 否则切回一个还在跑
   * Maven / Gradle 构建的会话会无故弹窗（spec §D：打开项目不该自己开窗）。
   * 集合跨重挂保留，避免同一会话重挂载把旧实例当新动作。
   *
   * ★ 先打驱动安装时间戳：基线这次调用通常拿到的还是空快照，真正的第一帧要靠
   *   `startedAt >= 安装时间` 这道判据把「本来就在跑的」挡在外面（见
   *   {@link adoptCrossBundleUserLaunches}）。
   */
  driverInstalledAtOf(sessionId)
  adoptCrossBundleUserLaunches(sessionId, { baseline: true })
  const stopRuns = watchLiveRuns(sessionId, sync)
  const stopConfigs = subscribeLaunchConfigs(sessionId, sync)
  /*
   * 工作台可能比本包晚加载：在那之前用户动作的开窗是空操作，记在
   * `pendingUserOpens` 里。桥装上时补开（这是**用户意图**的补投递，不是后台
   * 自动开窗 —— 后台仍然永远不开），再重算一次活动指纹。
   */
  const stopBridge = subscribeWorkbenchBridge(() => {
    if (workbenchBridge() === undefined) return
    flushPendingUserOpens(sessionId)
    lastActivitySignatures.delete(sessionId)
    sync()
  })
  // 配置可能已经加载好、流也已经有帧：先算一次（幂等，指纹挡重复通知）。
  sync()
  return () => {
    stopRuns()
    stopConfigs()
    stopBridge()
    pendingUserOpens.delete(sessionId)
    lastActivitySignatures.delete(sessionId)
  }
}

/** 会话来源（`sidebarRight.mounted` 的公开面；与工作台 `ObservableLike` 同形）。 */
export interface SessionSourceLike {
  getSnapshot(): string | undefined
  subscribe(listener: () => void): () => void
}

/**
 * 跟随「当前挂载会话」安装 / 卸载路由驱动（`apply()` 里装一次）。
 *
 * 底部开发面板是**会话级**的：切会话时旧驱动必须停掉（否则旧会话的 run 还会
 * 往当前屏幕上开窗），新会话要立刻接管。
 *
 * @param source - 会话来源（`ctx.sidebarRight.mounted`）。
 * @returns 卸载函数。
 */
export function installSessionRoutingDriver(source: SessionSourceLike): () => void {
  let current: string | undefined
  let stop: (() => void) | undefined
  const sync = (): void => {
    const next = source.getSnapshot()
    if (next === current) return
    stop?.()
    stop = undefined
    /*
     * 票 01（spec §4.4 清理规则）：会话切换时清掉旧会话的启动尝试 —— 失败页签是
     * 旧会话的瞬态内存态，不该在新会话的窗口里被重新算出来（也不留内存）。
     */
    if (current !== undefined && current !== '') clearLaunchAttempts(current)
    current = next
    if (next !== undefined && next !== '') stop = installRoutingDriver(next)
  }
  const off = source.subscribe(sync)
  sync()
  return () => {
    off()
    stop?.()
    stop = undefined
    current = undefined
  }
}

/** 只有测试用：清空待补开队列 / 活动指纹 / 已见 run id 基线 / 驱动安装时间。 */
export function resetRunRoutingForTest(): void {
  pendingUserOpens.clear()
  lastActivitySignatures.clear()
  seenRunIds.clear()
  driverInstalledAt.clear()
}
