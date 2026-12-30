/**
 * **会话视图**零件（pass3 票 01）：会话页签 + 工具栏 + 视图页签 + 当前视图内容。
 *
 * ## 结构（照 IDEA 的 Debug / Run 工具窗）
 *
 * ```
 * ┌──────────────────────────────────────────────┐
 * │ Demo2 │ XxxMain │                           │ ← 会话页签（一个运行配置一个）
 * │ ▶ ■ ↻ ⏸ … │ 线程与变量 │ 控制台 │           │ ← 工具栏 + 视图页签（≥2 个视图才有）
 * │ ┌──────────────────────────────────────────┐ │
 * │ │ 当前会话 × 当前视图的内容                  │ │
 * │ └──────────────────────────────────────────┘ │
 * └──────────────────────────────────────────────┘
 * ```
 *
 * ## 职责边界
 *
 * 这是**纯展示**零件：会话列表 / 活动项 / 动作 / 视图列表都由调用方算好传进来
 * （页签模型在 `session-view-model.ts`，动作在 `debug-view/use-slot-controls.ts`）。
 * 它只做三件事：画、把点击回调出去、把键盘焦点在页签之间挪。
 *
 * ## 无障碍（spec pass3 §D）
 *
 * - 会话页签与视图页签都是 `role=tablist` / `role=tab`，带 `aria-selected` /
 *   `aria-controls`，内容区是 `role=tabpanel`；
 * - ←/→/Home/End 移动焦点（不切换），Enter/Space 由 `<button>` 原生触发切换
 *   ——「焦点不因切换而丢」；
 * - 单视图窗口**不画**视图页签条（避免空 tablist 造噪，spec §D）。
 *
 * ## 样式
 *
 * 头部三层各 22px（200–300px 高的窗口里合计 ≤3 行，spec §E）。伪类 / 焦点环
 * 写在 `session-view-styles.ts`（内联 style 写不了 `:hover` / `:focus-visible`）。
 */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { t } from './locale/index.js'
import { installSessionStyles } from './session-view-styles.js'
import type { SessionDot, SessionTab } from './session-view-model.js'

/** 会话视图里的一个视图（内容由调用方按窗口拼装）。 */
export interface SessionViewDefinition {
  /** 稳定 id（`console` / 票 02 的 `threads`）；用来做 DOM id 与选中判断。 */
  readonly id: string
  /** 视图页签上的文字（走 8 语字典）。 */
  readonly label: string
  /** 该视图的正文节点。 */
  readonly content: ReactNode
}

/** 会话视图的 props。 */
export interface SessionViewProps {
  /** 窗口 id（`run` / `debug` / `build`）：只用于稳定的 DOM 标记与 ARIA id 前缀。 */
  readonly windowId: string
  /** 可见的会话页签（新→旧；由 `sessionTabsOf` 算好）。 */
  readonly sessions: readonly SessionTab[]
  /** 当前活动页签的槽位键（由 `activeSessionKeyOf` 算好）。 */
  readonly activeKey: string | undefined
  /** 用户点了一个会话页签（调用方负责写槽位记忆）。 */
  readonly onSelect: (slotKey: string) => void
  /**
   * 用户要关掉一个会话页签。
   *
   * ★ 只移除视图，**不停止进程**（spec pass3 §D）；省略时不画关闭按钮。
   */
  readonly onClose?: ((slotKey: string) => void) | undefined
  /**
   * 关闭图标（由调用方给）。
   *
   * ★ 为什么不在本组件里 import 平台图标：本文件被纯函数测试直接 import，而平台
   *   primitives 只能在 bundle 运行时（种子模块）解析，直接 import 会让 Node 去
   *   加载它的真实实现（缺 `clsx` 直接炸）。图标由已经处在 bundle 图里的调用方
   *   传进来（ADR-0009：图标走平台 primitives）。
   */
  readonly closeIcon?: ReactNode
  /** 右键一个会话页签（服务成员「添加 / 移除」菜单挂在这里，旧的槽位列表行已被它取代）。 */
  readonly onContextMenu?: ((slotKey: string, event: MouseEvent) => void) | undefined
  /** 工具栏节点（`SlotToolbar` + 失败提示；调用方渲染，这里只给位置）。 */
  readonly actions: ReactNode
  /** 视图列表；只有 ≥2 个时才画视图页签条。第一个默认选中。 */
  readonly views: readonly SessionViewDefinition[]
  /** 覆盖默认视图（票 02 的调试窗默认开「线程与变量」）；省略 = 第一个。 */
  readonly defaultViewId?: string | undefined
  /**
   * **受控**的当前视图 id（票 03：服务窗的视图状态在 `services-store` 里，因为
   * `openDebugPane` / `openDevConsole` 这类非 React 调用方要能把窗口切到某个视图）。
   *
   * 省略 = 组件内部自管（运行 / 调试 / 构建窗的用法，票 01/02 行为不变）。
   */
  readonly activeViewId?: string | undefined
  /** 用户点了视图页签（受控时由调用方写状态；未受控时省略）。 */
  readonly onViewSelect?: ((viewId: string) => void) | undefined
  /** 空态内容；省略时画「还没有会话 + 下一步做什么」的默认文案。 */
  readonly empty?: ReactNode | undefined
}

/**
 * 页签条的方向键 / Home / End：**只移动焦点，不切换**。
 *
 * 切换交给 `<button>` 原生的 Enter/Space → click（manual activation 模式），
 * 这样键盘和鼠标走同一条 `onSelect`，不会出现两套切换语义。
 *
 * @param event - 键盘事件。
 * @param refs - 页签按钮引用（按显示顺序）。
 */
function moveTabFocus(
  event: ReactKeyboardEvent<HTMLDivElement>,
  refs: readonly (HTMLButtonElement | null)[],
): void {
  const count = refs.length
  if (count === 0) return
  const current = refs.findIndex((ref) => ref === event.target)
  if (current < 0) return
  let next: number
  switch (event.key) {
    case 'ArrowRight':
      next = (current + 1) % count
      break
    case 'ArrowLeft':
      next = (current - 1 + count) % count
      break
    case 'Home':
      next = 0
      break
    case 'End':
      next = count - 1
      break
    default:
      return
  }
  event.preventDefault()
  refs[next]?.focus()
}

/**
 * 状态点的文字说明（页签 `title` / `aria-label` 用；点本身对读屏是装饰）。
 *
 * @param tab - 会话页签（preparing 尝试要显示「正在启动…」，不是泛泛的「运行中」）。
 * @returns 当前语言下的状态文字。
 */
function stateLabelOf(tab: SessionTab): string {
  if (tab.preparing === true) return t('launch.preparing')
  if (tab.dot === 'running') return t('session.state.running')
  if (tab.dot === 'failed') return t('session.state.failed')
  return t('session.state.stopped')
}

/**
 * 把槽位键变成合法的 DOM id 片段（槽位键里有 `:` / 模块路径分隔符）。
 *
 * @param key - 槽位键。
 * @returns 只含字母数字、下划线、连字符的片段。
 */
function idFragment(key: string): string {
  return key.replace(/[^A-Za-z0-9_-]/gu, '-')
}

/**
 * 渲染一个窗口的会话视图。
 *
 * @param props - 见 {@link SessionViewProps}。
 * @returns 会话视图节点。
 */
export function SessionView({
  windowId,
  sessions,
  activeKey,
  onSelect,
  onClose,
  closeIcon,
  onContextMenu,
  actions,
  views,
  defaultViewId,
  activeViewId,
  onViewSelect,
  empty,
}: SessionViewProps): ReactNode {
  // 样式必须自己保证在：运行 / 调试 / 构建窗可能比服务窗口先生成。
  useEffect(() => installSessionStyles(), [])

  /** 会话页签按钮（方向键移动焦点用）。 */
  const sessionRefs = useRef<(HTMLButtonElement | null)[]>([])
  /** 视图页签按钮（同上）。 */
  const viewRefs = useRef<(HTMLButtonElement | null)[]>([])
  /**
   * 当前视图：受控时取调用方的 `activeViewId`，否则用内部 state（第一次渲染 =
   * 默认视图；视图列表变化时按 id 回退，不额外 effect）。
   */
  const [pickedViewId, setPickedViewId] = useState<string | undefined>(
    defaultViewId ?? views[0]?.id,
  )
  const preferredViewId = activeViewId ?? pickedViewId
  const activeView =
    views.find((view) => view.id === preferredViewId) ??
    views.find((view) => view.id === defaultViewId) ??
    views[0]

  const idBase = `dsh-runs-session-${windowId}`
  const sessionPanelId = `${idBase}-panel`
  const selectedKey = activeKey ?? sessions[0]?.slotKey
  const activeSessionTabId = `${idBase}-tab-${idFragment(selectedKey ?? '')}`
  const hasViewTabs = views.length >= 2
  const viewPanelId = `${idBase}-view-panel`
  const activeViewTabId = activeView === undefined ? undefined : `${idBase}-view-tab-${activeView.id}`

  if (sessions.length === 0) {
    return (
      <div className="dsh-runs-session-view" data-runs-session-view={windowId}>
        <div className="dsh-runs-session-empty" role="status" data-runs-session-empty="">
          {empty ?? (
            <>
              <span className="dsh-runs-session-empty-title">{t('session.empty.title')}</span>
              <span className="dsh-runs-session-empty-hint">{t('session.empty.hint')}</span>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="dsh-runs-session-view" data-runs-session-view={windowId}>
      {/* ── 第 1 行：会话页签（运行窗口真正的「这是哪个应用」） ── */}
      <div
        className="dsh-runs-session-tabs"
        role="tablist"
        aria-label={t('session.tabs')}
        data-runs-session-tabs=""
        onKeyDown={(event) => {
          moveTabFocus(event, sessionRefs.current)
        }}
      >
        {sessions.map((tab, index) => {
          const selected = tab.slotKey === selectedKey
          const tabId = `${idBase}-tab-${idFragment(tab.slotKey)}`
          return (
            <div
              key={tab.slotKey}
              role="presentation"
              className={selected ? 'dsh-runs-session-tab is-active' : 'dsh-runs-session-tab'}
              data-runs-session-tab={tab.slotKey}
            >
              <button
                ref={(element) => {
                  sessionRefs.current[index] = element
                }}
                type="button"
                role="tab"
                id={tabId}
                className="dsh-runs-session-tab-main"
                aria-selected={selected}
                aria-controls={sessionPanelId}
                tabIndex={selected ? 0 : -1}
                title={`${tab.title} · ${stateLabelOf(tab)}`}
                aria-label={`${tab.title} · ${stateLabelOf(tab)}`}
                onClick={() => {
                  onSelect(tab.slotKey)
                }}
                onContextMenu={(event) => {
                  onContextMenu?.(tab.slotKey, event)
                }}
              >
                <span
                  className={`dsh-runs-session-dot is-${tab.dot}`}
                  data-runs-session-dot={tab.dot}
                  aria-hidden="true"
                />
                <span className="dsh-runs-session-tab-label">{tab.title}</span>
                {/*
                  票 01：preparing 尝试的页签立即显示「正在启动…」（点 + 文字），
                  不再用泛泛的「运行中」盖住启动阶段。
                */}
                {tab.preparing === true ? (
                  <span className="dsh-runs-session-tab-preparing" data-runs-session-preparing="">
                    {t('launch.preparing')}
                  </span>
                ) : null}
              </button>
              {onClose === undefined || closeIcon === undefined ? null : (
                <button
                  type="button"
                  className="dsh-runs-session-tab-close"
                  title={t('session.close')}
                  aria-label={`${t('session.close')}: ${tab.title}`}
                  onClick={() => {
                    // 只移除视图：进程、日志缓冲、服务成员身份都不动（spec §D）。
                    onClose(tab.slotKey)
                  }}
                >
                  {/*
                    关闭图标由调用方给（平台的 IconCloseOutline*，ADR-0009）。
                    早先用字面量「×」被 review 抓到：字形不跟平台描边一致，也不在
                    图标闸门的覆盖里。
                  */}
                  {closeIcon}
                </button>
              )}
            </div>
          )
        })}
      </div>

      {/* 会话页签的面板：工具栏 + 视图页签 + 内容（ARIA 上它是一整块）。 */}
      <div
        className="dsh-runs-session-panel"
        role="tabpanel"
        id={sessionPanelId}
        aria-labelledby={activeSessionTabId}
      >
        {/* ── 第 2 行：工具栏（运行 / 调试 / 重跑 / 停止 + 调试控制） ── */}
        <div className="dsh-runs-session-toolbar" data-runs-session-toolbar="">
          {actions}
        </div>

        {/* ── 第 3 行：视图页签（只有 ≥2 个视图才出现；单视图不画） ── */}
        {hasViewTabs ? (
          <div
            className="dsh-runs-session-views"
            role="tablist"
            aria-label={t('session.views')}
            data-runs-session-views=""
            onKeyDown={(event) => {
              moveTabFocus(event, viewRefs.current)
            }}
          >
            {views.map((view, index) => {
              const selected = view.id === activeView?.id
              return (
                <button
                  key={view.id}
                  ref={(element) => {
                    viewRefs.current[index] = element
                  }}
                  type="button"
                  role="tab"
                  id={`${idBase}-view-tab-${view.id}`}
                  className={
                    selected ? 'dsh-runs-session-view-tab is-active' : 'dsh-runs-session-view-tab'
                  }
                  aria-selected={selected}
                  aria-controls={viewPanelId}
                  tabIndex={selected ? 0 : -1}
                  data-runs-session-view-tab={view.id}
                  onClick={() => {
                    if (onViewSelect === undefined) setPickedViewId(view.id)
                    else onViewSelect(view.id)
                  }}
                >
                  {view.label}
                </button>
              )
            })}
          </div>
        ) : null}

        {/* ── 内容：当前会话 × 当前视图 ── */}
        <div
          className="dsh-runs-session-body"
          data-runs-session-body=""
          {...(hasViewTabs
            ? {
                role: 'tabpanel',
                id: viewPanelId,
                ...(activeViewTabId === undefined ? {} : { 'aria-labelledby': activeViewTabId }),
              }
            : {})}
        >
          {activeView?.content ?? null}
        </div>
      </div>
    </div>
  )
}
