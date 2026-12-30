/**
 * 底部工作台的「服务」（Services）窗口（pass3 票 03：右侧复用共用的会话视图）。
 *
 * ## 结构（IDEA 的 Services）
 *
 * ```
 * ┌ 服务窗口 ────────────────────────────────────────────────────────┐
 * │ ┌ 左：服务树 ───────┐ │ ┌ 右：会话视图（和调试窗同一份）────────┐ │
 * │ │ ▾ 服务        3   │ │ │ Demo2 │ XxxMain │                    │ │ ← 会话页签
 * │ │ ● Demo2           │ │ │ ▶ ■ ↻ ⏹ … │ 线程与变量 │ 控制台 │    │ │ ← 工具栏 + 视图页签
 * │ │ ● XxxMain         │ │ │ 线程 / 调用栈 | 变量 + 求值输入      │ │ ← 当前视图内容
 * │ └───────────────────┘ │ └──────────────────────────────────────┘ │
 * └─────────────────────────────────────────────────────────────────┘
 * ```
 *
 * - **左**：服务成员（`serviceMemberRuns` / `slotGroupsOf` 的 `services` 窗）按
 *   **槽位键**分组 —— 同一个运行配置再启动还是同一行（票 06：不新增行），行上的
 *   数字是「这个槽位有几个历史实例」；
 * - **右**：`SessionView`（与运行 / 调试 / 构建窗**同一个组件**）：会话页签 + 工具栏
 *   + 视图页签（线程与变量 / 控制台）+ 当前视图内容；
 * - **视图内容和文案**来自 `sessionViewsOf(sessionId, 'services', …)` —— 与调试窗
 *   拼的是同一份 `DebugView` / `ConsoleSlot` / `dev-text` 词，不可能分叉；
 * - **工具栏**是同一个 `SlotToolbar`（`variant: 'services'`：生命周期动作 + 调试
 *   控制 + 服务窗的断点两颗；服务成员的调试会话只落在这个窗口）；
 * - **两条可拖动分隔条**：服务树 / 内容（这里）、调用栈 / 变量（`DebugView` 里）。
 *
 * ## 票 03 删掉了什么
 *
 * 票 06 时右侧还是这套面板自己的一版布局：一条「工具条 + 自己的页签条」的头行、
 * 一条「当前服务名 + 状态 + 端口」的详情行、自己的标签 state 与内容切换。票 03
 * 把它**整块删掉**、换成共用的 `SessionView`（spec pass3 §B/§C：窗口内不许再有
 * 第二套工具栏 / 页签 / 内容渲染）。左树保留，只是点击改为「选右侧的活动会话」。
 *
 * ## 单一选中（树 ↔ 会话页签）
 *
 * `services-store` 的 `selected`（槽位键）是**唯一**的选择字段：
 *
 * - 左树高亮 = `activeSessionKeyOf(sessions, selected)`（命中记忆 / 回落到最新存活）；
 * - 右侧 `SessionView` 的 `activeKey` 用同一个值；
 * - 点树行、点会话页签、上下文同步、启动落地**都只走 `selectSession`**（内部是
 *   `services-intent.ts` 的 `selectServiceSession`）——它只写这一个字段 + 共享
 *   开发上下文，**不碰视图页签**。
 *
 * 活动页签的回落（记忆失效 → 最新存活 → 最新）由共享纯函数算，**只渲染不回写**
 * （spec pass3 §D：兜底值绝不落盘）。
 *
 * ## pass3 评审修复（三个发现）
 *
 * 1. **关闭页签**：`SessionView` 现在拿到 `onClose` + 平台关闭图标，语义与其他
 *    三个窗口完全相同（只移除视图，不停进程、不动成员身份；关掉活动页签回落到
 *    最新剩余页签）。关闭状态来自共享 hook `session-tabs.ts`，不另起一套。
 * 2. **单一写入**：旧代码在「上下文变了」和「最近一次启动结果」两段 effect 里
 *    顺手 `setServicesView('console')`，于是点树行 / 页签会被自己写回的上下文
 *    误判成 reveal，视图被抢到控制台；启动 effect 依赖 `groups`，后台 tick 会
 *    重放上一次启动、抢回旧槽位。现在决策收在 `services-intent.ts`（纯函数），
 *    视图只在用户点视图页签、显式 API（`openDevConsole` / `openDebugPane`）与
 *    **真实的新启动事件**时变化。
 * 3. **页签顺序**：不再在 `sessionTabsOf` 之前按「活着的排前面」重排 —— 页签与
 *    其他窗口共用「最近活动」这一条规则；左树的「活应用在上」只在树渲染层排。
 *
 * ## run-failure-and-diagnostics 票 01：启动尝试
 *
 * 服务成员启动失败（尤其编译失败，spawn 之前没有实例）过去是服务窗的**全局红字**
 * （`launchError` / `svc.launchFailed`）。票 01 起：
 *
 * - 树 / 页签吃 `windowSessionsOf()`（槽位分组 ∪ 启动尝试）：没有实例的失败尝试也
 *   有一行 / 一个页签，失败行带 `!`；
 * - 失败内容写进该槽位的控制台缓冲（可滚动 / 复制 / 右键菜单）；工具栏保持常规
 *   槽位工具条（▶ = 重试），不再叠失败条 / 重试按钮；
 * - **不再渲染全局 `launchError`**：错误只在它所属的会话里出现，服务窗只收服务
 *   成员（spec §1.1 / §4.5）。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { RunOrigin, RunRecord } from '../contract.js'
import { isLiveRun, isRecentFailure } from '../view.js'
import { serviceMemberRuns, slotKeyOf } from '../routing.js'
import { devT } from './dev-text.js'
import { BreakpointsPanel } from './debug-view/breakpoints-panel.js'
import { SlotToolbar, ToolbarNotice } from './debug-view/slot-toolbar.js'
import { useSlotControls } from './debug-view/use-slot-controls.js'
import { attachDebug, useDebugState } from './debug-store.js'
import { IconAttach } from './services-icons.js'
import {
  IconChevronDownOutlineMedium,
  IconCloseOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  setServicesView,
  setTreeWidth,
  TREE_WIDTH_MAX,
  TREE_WIDTH_MIN,
  useServices,
} from './services-store.js'
import { installServicesStyles } from './services-styles.js'
import { useLiveRuns } from './live-store.js'
import { useLaunchConfigs } from './launch-store.js'
import { attemptIdentityOf, useLaunchAttempts, type LaunchAttempt } from './launch-attempts.js'
import { originChipOf, originDetailOf } from './origin-label.js'
import { useSharedDevContext } from './workbench-bridge.js'
import { SplitHandle } from './services-splitter.js'
import { SessionView } from './session-view.js'
import { useSessionTabs } from './session-tabs.js'
import { sessionViewsOf } from './session-views.js'
import {
  activeSessionKeyOf,
  isSessionViewId,
  isWindowSessionLive,
  markSessionClosed,
  sessionIdentityOf,
  sessionTabsOfSessions,
  windowSessionsOf,
  type WindowSession,
} from './session-view-model.js'
import {
  attemptIntentOf,
  clearServiceSession,
  contextSelectionOf,
  selectServiceSession,
  treeSessionsOf,
} from './services-intent.js'
import { t } from './locale/index.js'

/** 从服务窗发起的启动/重跑，来源记为 `services`（ADR-0006）。 */
const SERVICES_ORIGIN: RunOrigin = Object.freeze({ source: 'services' })

/** props。 */
export interface ServicesPaneProps {
  readonly sessionId: string
}

/** 一条状态点的 CSS 类。 */
function dotClass(run: RunRecord): string {
  if (run.status === 'running') return 'is-running'
  if (run.status === 'starting' || run.status === 'stopping') return 'is-starting'
  if (run.status === 'queued') return 'is-queued'
  if (run.status === 'failed') return 'is-failed'
  return 'is-stopped'
}

/** 面板。 */
export function ServicesPane({ sessionId }: ServicesPaneProps): React.ReactElement {
  const { view, selected, treeWidth } = useServices()
  const runs = useLiveRuns(sessionId)
  /*
   * 票 01：启动尝试是服务窗的**一等数据源** —— 服务成员启动失败没有实例，
   * 过去只能靠 `launch-outcome.ts` 的全局红字兜底；现在树行 / 页签 / 控制台
   * 都从同一份 attempt store 读（spec §4.4 / §4.5）。
   */
  const attempts = useLaunchAttempts(sessionId)
  /*
   * 票 04：选中实例与「运行」页共享（工作台开发上下文；工作台缺席时退回
   * 本面板原来的模块级 `selected`）。
   */
  const context = useSharedDevContext(sessionId)
  /*
   * 票 02：服务工具条的 运行 / 调试 / 重跑 要拿到"这条实例对应的运行配置"。
   * 配置列表来自 `launch-store`（与运行页共享同一份状态，不会多一次真相）。
   */
  const launch = useLaunchConfigs(sessionId)
  /** 断点列表浮层（IDEA 的 View Breakpoints）。 */
  const [breakpointsOpen, setBreakpointsOpen] = useState(false)
  const debug = useDebugState(sessionId)
  const treeRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => installServicesStyles(), [])

  /**
   * 「服务」= **服务成员**里**活着的**和**刚失败的**实例（票 05 / 06 的可见性语义）。
   *
   * 票 05 之前这里收所有非终端 run；票 06 起按槽位分组：同一配置再启动复用同一
   * 行（票面「不新增列表行」）。终端命令（`terminal: true`）不属于服务看板；
   * 没有配置的实例（Maven 执行 / AI 直跑）不是成员，绝不进服务窗。
   */
  const visibleRuns = useMemo(() => {
    const now = Date.now()
    return serviceMemberRuns(runs, launch.state.configs).filter(
      (run) => isLiveRun(run) || isRecentFailure(run, now),
    )
  }, [launch.state.configs, runs])

  /** 每个槽位的历史实例数（树行 chip：同一配置重跑的复用痕迹）。 */
  const runCountBySlot = useMemo(() => {
    const counts = new Map<string, number>()
    for (const run of visibleRuns) {
      const slotKey = slotKeyOf(run)
      counts.set(slotKey, (counts.get(slotKey) ?? 0) + 1)
    }
    return counts
  }, [visibleRuns])

  /*
   * 票 01（spec §4.5）：服务窗的树与右侧页签都改吃**窗口会话**（槽位分组 ∪ 启动
   * 尝试）—— 失败尝试没有实例，也必须有一行 / 一个页签，失败行带 `!`。
   */
  const windowSessions = useMemo<readonly WindowSession[]>(
    () => windowSessionsOf(visibleRuns, launch.state.configs, 'services', attempts),
    [visibleRuns, launch.state.configs, attempts],
  )

  /*
   * 左树的渲染顺序：活着的槽位在上（IDEA 的 Services 也是活应用在上），同档按最近
   * 活动。**只影响树的显示**——会话页签必须与运行 / 调试 / 构建窗同一条「最近活动」
   * 规则（pass3 §D：一个排序规则，没有按窗口重排）。
   */
  const treeSessions = useMemo<readonly WindowSession[]>(
    () => treeSessionsOf(windowSessions),
    [windowSessions],
  )

  /**
   * 上下文里选中的实例 → 槽位（run id → 槽位键用 `routing.ts` 的同一规则；实例
   * 可能还没出现在列表里 —— 刚启动时 live 流晚一帧，effect 会随列表变化重试）。
   */
  const contextRunId = context.runId
  const contextRun =
    contextRunId === undefined ? undefined : runs.find((run) => run.id === contextRunId)
  const contextSlotKey = contextRun === undefined ? undefined : slotKeyOf(contextRun)

  /*
   * 会话页签（pass3 票 03）：规则与运行 / 调试 / 构建窗**同一份纯函数**。票 01 起
   * 关闭记忆按会话身份记（有实例 = run id；只有尝试 = 尝试身份，重试才回来）。
   */
  const { sessions, closeKeys, closeSession: closeTab, reopenSession } = useSessionTabs(windowSessions)

  /**
   * ★ 单一选中：左树高亮与右侧会话页签都读这个值。
   *
   * `selected` 是记忆值（用户点树 / 点页签时写入）；记忆失效时共享纯函数回落到
   * 最新的存活会话 —— 兜底**只用于渲染、不回写**（spec pass3 §D）。
   * `contextSlotKey` 只作为「刚 reveal、live 流还晚一帧」时的即时兜底。
   */
  const activeKey = activeSessionKeyOf(sessions, selected ?? contextSlotKey)
  /**
   * 活动会话：`activeKey` 只会是**可见页签**里的键，所以这里的 find 一定命中；
   * 不再兜底 `windowSessions[0]` —— 用户可以把页签全关掉，此时右侧是空态，
   * 工具栏 / 控制台不能偷偷指着一个看不见的会话。
   */
  const current = windowSessions.find((session) => session.slotKey === activeKey)
  /** 当前会话有没有活着的实例（工具栏里的「附加」只在有进程时可用）。 */
  const running = current !== undefined && isWindowSessionLive(current)

  /**
   * ★ 选中一个服务会话（**左树与会话页签共用的唯一写入口**）。
   *
   * 只写一个字段（槽位键）+ 共享开发上下文；树行高亮和页签选中都从它渲染，所以
   * 两边不可能不一致。**不**碰视图页签（pass3 §D：单点只切活动会话，视图保持
   * 用户当前页）。
   *
   * 选中的若是用户之前关掉的页签，一并让它回来（服务树行一直在，不能让点击变成
   * 死操作 —— spec §D「仍在跑的会话可重新选中」）。
   *
   * @param slotKey - 槽位键。
   */
  const selectSession = (slotKey: string): void => {
    if (selectServiceSession(sessionId, windowSessions, slotKey)) reopenSession(slotKey)
  }

  /**
   * 关掉一个会话页签：**只从页签条移除视图，不停止进程、不动服务成员身份**
   * （spec pass3 §D、US5/US12：与其他窗口同一套语义）。
   *
   * 关掉的正是活动页签时，回落到剩余页签里最新的那个（与其他窗口同一条
   * `activeSessionKeyOf` 规则）；没有剩余页签 → 清空选择。
   *
   * @param slotKey - 槽位键。
   */
  const closeSession = (slotKey: string): void => {
    const session = windowSessions.find((candidate) => candidate.slotKey === slotKey)
    if (session === undefined) return
    const closingActive = slotKey === activeKey
    closeTab(slotKey)
    if (!closingActive) return
    /*
     * 用「关掉之后」的关闭标记算剩余页签：同一渲染帧里 `closeKeys` 还是旧的，
     * 不能拿它算回落。这是纯函数，不依赖 React state 的提交时机。
     */
    const remaining = sessionTabsOfSessions(
      windowSessions,
      markSessionClosed(closeKeys, slotKey, sessionIdentityOf(session)),
    )
    const fallback = activeSessionKeyOf(remaining, undefined)
    if (fallback === undefined) clearServiceSession(sessionId)
    else selectSession(fallback)
  }

  /**
   * ★ 外部上下文 → 选择（reveal / 运行页 / Maven 工具窗写进来的 `runId`）。
   *
   * 只有「上下文指向的不是当前活动会话」才写选择（`contextSelectionOf` 的纯决策）。
   */
  useEffect(() => {
    const slotKey = contextSelectionOf(windowSessions, activeKey, contextSlotKey)
    if (slotKey === undefined) return
    selectSession(slotKey)
    // 实例可能晚一帧才进列表：`windowSessions` / `contextSlotKey` 变化时重试。
  }, [activeKey, contextSlotKey, windowSessions])

  /*
   * 票 01：**新的一次启动尝试** → 选中它并把视图切到控制台（用户动作）。
   *
   * 依赖刻意只有「最近一次尝试」：尝试状态变化（preparing → failed）身份不变，
   * 不重放选择；后台 live 帧重算会话列表也不会把用户手选的页签抢回来。
   */
  const serviceAttempt = useMemo<LaunchAttempt | undefined>(() => {
    let newest: LaunchAttempt | undefined
    for (const session of windowSessions) {
      const candidate = session.attempt
      if (candidate === undefined) continue
      if (newest === undefined || candidate.startedAt > newest.startedAt) newest = candidate
    }
    return newest
  }, [windowSessions])
  /** 上一次已经处理过的尝试身份（引用判据不靠对象引用：失败转换会换对象）。 */
  const handledAttempt = useRef<string | undefined>(undefined)
  useEffect(() => {
    const intent = attemptIntentOf(serviceAttempt, handledAttempt.current, windowSessions)
    if (intent === undefined) return
    handledAttempt.current = intent.identity
    // 新的一次启动 = 用户动作：把用户带到控制台（唯一的「非点选」视图写入口）。
    if (intent.showConsole) setServicesView('console')
    selectSession(intent.slotKey)
  }, [serviceAttempt])

  /** 当前会话的实例 / 配置 / 启动尝试（attempt 态没有实例）。 */
  const currentRun = current?.latest
  const currentConfigId = currentRun?.configId ?? current?.attempt?.configId
  const currentConfig =
    currentConfigId === undefined
      ? undefined
      : launch.state.configs.find((config) => config.id === currentConfigId)
  /*
   * 票 01（spec §4.5）：attempt 态没有实例 —— 常规工具条的运行 / 调试仍按配置能力
   * 可用（点 ▶ = 重试）；失败原因只在控制台正文里，不再叠失败条 / 重试按钮。
   */
  const attempt = current?.attempt
  /*
   * 票 06：工具条动作收在共享 hook 里（服务窗 / 运行 / 调试 / 构建窗同一套）：
   * 可用性矩阵 + 启动链路 + 重跑先停 + 停止。来源记为 `services`。
   */
  const controls = useSlotControls(sessionId, currentRun, currentConfig, SERVICES_ORIGIN, {
    // 失败且没有实例：▶ / 调试当重试；preparing 期间不重复启动。
    pendingLaunch: attempt?.state === 'failed' && currentRun === undefined,
  })

  /** 双击一个槽位 = 看它的控制台（选中 + 切视图；IDEA 的双击语义）。 */
  const openConsole = (session: WindowSession | undefined): void => {
    if (session === undefined) return
    selectSession(session.slotKey)
    setServicesView('console')
  }

  /*
   * 右侧视图列表（pass3 票 03）：与调试窗**同一个** `sessionViewsOf()` ——
   * 「线程与变量 / 控制台」是同一批组件、同一套文案，服务窗只是把控制台绑到
   * 当前服务槽位。票 01：尝试会话也走同一个控制台（失败行在槽位缓冲里）。
   */
  const views = sessionViewsOf(sessionId, 'services', current?.slotKey)

  /**
   * 树行状态点的 CSS 类（实例按运行状态；只有尝试时按尝试状态）。
   * @param session - 窗口会话。
   * @returns CSS 类。
   */
  const dotClassOf = (session: WindowSession): string => {
    if (session.latest !== undefined && session.attempt === undefined) return dotClass(session.latest)
    return session.attempt?.state === 'preparing' ? 'is-starting' : 'is-failed'
  }

  return (
    <div style={S.root} data-services-pane={debug.phase}>
      {/* ── 左：服务成员列表（槽位一行，宽度可拖；树本身保留） ── */}
      <div ref={treeRef} style={{ ...S.tree, width: `${String(treeWidth)}px` }} data-services-tree>
        <div style={S.treeRoot}>
          <span style={S.twisty} aria-hidden="true">
            <IconChevronDownOutlineMedium size={10} />
          </span>
          <span style={S.treeRootLabel}>{devT('services.title')}</span>
          <span style={S.count}>{windowSessions.length}</span>
          <button
            type="button"
            style={S.treeAction}
            title={devT('services.act.attach')}
            aria-label={devT('services.act.attach')}
            disabled={!running}
            onClick={() => void attachDebug(sessionId)}
          >
            <IconAttach size={12} />
          </button>
        </div>

        {treeSessions.length === 0 ? (
          <div style={S.treeHint} data-services-empty>
            {devT('services.empty')}
          </div>
        ) : (
          <div style={S.rows}>
            {treeSessions.map((session) => {
              const latest = session.latest
              const sessionAttempt = session.attempt
              const isCurrent = session.slotKey === activeKey
              const ports = (latest?.ports ?? []).map((port) => `:${String(port.port)}`).join(' ')
              // 来源（ADR-0006）：尝试与实例都带；旧记录没有 origin → unknown。
              const origin = latest?.origin ?? sessionAttempt?.origin
              /*
               * 失败标记：会话状态点失败（最新实例失败 / 最近一次启动尝试失败）。
               * 票 01 起服务窗不再有全局 `launchError` —— 行内 `!` + 控制台正文是唯一出口。
               */
              const failed = session.dot === 'failed'
              const failureText = latest?.failure ?? sessionAttempt?.reason
              const title = [session.title, failureText, `${t('svc.origin')}: ${originDetailOf(origin)}`]
                .filter((line) => line !== undefined && line !== '')
                .join('\n')
              return (
                <button
                  key={session.slotKey}
                  type="button"
                  style={isCurrent ? { ...S.row, ...S.rowActive } : S.row}
                  title={title}
                  data-services-row={latest?.id ?? (sessionAttempt === undefined ? session.slotKey : attemptIdentityOf(sessionAttempt))}
                  data-services-slot={session.slotKey}
                  /*
                   * ★ pass3 票 03：选中的唯一真相。SSR 没有点击事件，测试靠这个探针
                   * 断言「树选中的行 == 活动会话页签」（`data-runs-session-tab` 上的
                   * `aria-selected`）。
                   */
                  {...(isCurrent ? { 'data-services-row-active': 'true' } : {})}
                  data-services-running={String(isWindowSessionLive(session))}
                  data-services-origin={origin?.source ?? 'unknown'}
                  {...(failed ? { 'data-services-row-error': 'true' } : {})}
                  onClick={() => {
                    // 点树行只切活动会话（视图页签保持用户当前那一页）。
                    selectSession(session.slotKey)
                  }}
                  onDoubleClick={() => openConsole(session)}
                >
                  <span className={`dsh-runs-svc-dot ${dotClassOf(session)}`.trim()} aria-hidden="true" />
                  <span style={S.rowLabel}>{session.title}</span>
                  {/* 同一槽位多个历史实例：显示实例数（票 06 的复用痕迹）。 */}
                  {(runCountBySlot.get(session.slotKey) ?? 0) > 1 ? (
                    <span style={S.chip} data-services-slot-count>
                      {String(runCountBySlot.get(session.slotKey))}
                    </span>
                  ) : null}
                  <span style={S.chip} data-services-origin-chip={origin?.source ?? 'unknown'}>
                    {originChipOf(origin)}
                  </span>
                  {failed ? (
                    <span style={S.errorMark} title={failureText} data-services-row-error-mark>
                      !
                    </span>
                  ) : null}
                  {ports === '' ? null : <span style={S.rowPort}>{ports}</span>}
                </button>
              )
            })}
          </div>
        )}
      </div>

      <SplitHandle
        width={treeWidth}
        min={TREE_WIDTH_MIN}
        max={TREE_WIDTH_MAX}
        label={devT('services.split.tree')}
        apply={(next) => {
          if (treeRef.current !== null) treeRef.current.style.width = `${String(next)}px`
        }}
        commit={setTreeWidth}
      />

      {/* ── 右：与调试窗**同一个**会话视图（会话页签 + 工具栏 + 视图页签 + 内容） ── */}
      <div style={S.main}>
        {/* 断点浮层是服务窗工具条的两颗按钮打开的；和票 06 一样放在内容上方。 */}
        {breakpointsOpen ? (
          <BreakpointsPanel sessionId={sessionId} onClose={() => setBreakpointsOpen(false)} />
        ) : null}

        <SessionView
          windowId="services"
          sessions={sessions}
          activeKey={activeKey}
          onSelect={selectSession}
          /*
           * ★ pass3 评审：与其他三个窗口同一套关闭语义（spec §D）：只从页签条移除
           *   视图，不停止进程、不动服务成员身份；关掉活动页签回落到最新剩余页签。
           */
          onClose={closeSession}
          closeIcon={<IconCloseOutlineMedium size={12} />}
          actions={
            <>
              {/* 票 06 / pass3 票 03：与运行 / 调试 / 构建窗同一个 `SlotToolbar`。 */}
              <SlotToolbar
                sessionId={sessionId}
                actions={controls.actions}
                busy={controls.busy}
                onRun={controls.run}
                onDebug={controls.debug}
                onToggleDev={controls.toggleDev}
                onRerun={controls.rerun}
                onStop={controls.stop}
                variant="services"
                breakpoints={{ open: breakpointsOpen, onToggle: () => setBreakpointsOpen((open) => !open) }}
              />
              <ToolbarNotice text={controls.notice} />
            </>
          }
          /*
           * 视图页签是**受控**的：`openDebugPane` / `openDevConsole` / reveal 都通过
           * `services-store` 切视图（票 03 起页签条归 SessionView，选中态仍在这）。
           */
          activeViewId={view}
          onViewSelect={(viewId) => {
            if (isSessionViewId(viewId)) setServicesView(viewId)
          }}
          views={views}
          /*
           * 空态：左侧服务树有同一句话，右侧也说明下一步做什么（spec pass3 §B：
           * 空窗不能是白屏）。只复用现有文案键，不新增 8 语键。
           */
          empty={
            <>
              <span className="dsh-runs-session-empty-title">{t('session.empty.title')}</span>
              <span className="dsh-runs-session-empty-hint">{devT('services.empty')}</span>
            </>
          }
        />
      </div>
    </div>
  )
}

/** 样式（只走 `--dsw-*` 令牌）。 */
const S = {
  root: { display: 'flex', height: '100%', minHeight: 0, minWidth: 0, color: 'var(--dsw-alias-label-primary)' },
  tree: {
    // 可伸缩：面板窄的时候先收缩到 minWidth，而不是把右边的内容区挤没
    flex: '0 1 auto',
    minWidth: `${String(TREE_WIDTH_MIN)}px`,
    maxWidth: `${String(TREE_WIDTH_MAX)}px`,
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    overflowY: 'auto',
    padding: '2px 4px 6px',
  },
  treeRoot: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    height: '24px',
    padding: '0 4px',
    fontSize: '12px',
    fontWeight: 600,
    color: 'var(--dsw-alias-label-secondary)',
  },
  treeRootLabel: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  count: { flex: '0 0 auto', fontSize: '9px', color: 'var(--dsw-alias-label-tertiary)' },
  treeAction: {
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    cursor: 'pointer',
    fontSize: '12px',
    padding: '0 2px',
    lineHeight: 1,
  },
  twisty: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: 'var(--dsw-alias-label-tertiary)',
    width: '12px',
    flex: 'none',
  },
  treeHint: { fontSize: '11px', padding: '4px 8px', color: 'var(--dsw-alias-label-tertiary)' },
  rows: { display: 'flex', flexDirection: 'column', minHeight: 0 },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    width: '100%',
    height: '22px',
    padding: '0 6px 0 12px',
    border: 'none',
    borderRadius: '4px',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: '12px',
    textAlign: 'left',
    cursor: 'pointer',
  },
  rowActive: { background: 'var(--dsw-alias-bg-multi-select)' },
  rowLabel: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  rowPort: { flex: '0 0 auto', fontSize: '9px', color: 'var(--dsw-alias-state-success-primary)', whiteSpace: 'nowrap' },
  chip: {
    flex: '0 0 auto',
    fontSize: '9px',
    lineHeight: '14px',
    padding: '0 4px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '999px',
    color: 'var(--dsw-alias-label-tertiary)',
  },
  /** 行内失败标记（小圆点 `!`；标题带失败原因）。 */
  errorMark: {
    flex: '0 0 auto',
    width: '12px',
    height: '12px',
    lineHeight: '12px',
    borderRadius: '999px',
    textAlign: 'center',
    fontSize: '9px',
    fontWeight: 700,
    color: 'var(--dsw-alias-label-primary-inverted)',
    background: 'var(--dsw-alias-state-error-primary)',
  },
  /** 错误提示里的行内动作（工具链缺口下面那个「打开环境设置」）。 */
  errorLink: {
    marginLeft: 6,
    padding: 0,
    border: 'none',
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    textDecoration: 'underline',
    cursor: 'pointer',
  },
  /** 右侧内容列：断点浮层（可省略）+ 共用会话视图。 */
  main: { display: 'flex', flexDirection: 'column', flex: '1 1 0', minWidth: 0, minHeight: 0 },
} as const
