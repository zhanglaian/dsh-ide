/**
 * **开发面板正文**（右栏唯一的开发入口）。
 *
 * IDEA 式两栏：左边内容、右边一列图标。图标列是 `role="tablist"`（竖向），
 * 每颗图标一个 `role="tab"`，`aria-selected` 跟着激活页走；方向键移动焦点、
 * Enter/Space 激活。
 *
 * ## 三条硬约束
 *
 * 1. **keep-alive**：内容页第一次激活后**只隐藏不卸载**（`visibility` 切，
 *    不是 `display:none` —— 后者会让滚动容器丢 `scrollTop`）。文件树的展开状态 /
 *    滚动位置 / 面板内筛选因此都能活过切页。实现拆成两半：容器组件持状态
 *    （`DevPanel`），纯渲染组件（`DevPanelView`）由测试直接驱动 —— 仓库没有
 *    jsdom/react-test-renderer，这是唯一能拿假 pane 证明「切走后仍在树上」的通道。
 * 2. **300px 不横向溢出**：图标列固定 40px；内容列 `min-width: 0` + 显式高度链，
 *    只让内容自己滚。面板里**不**再放第二个 resizer（平台右栏那个是唯一一个）。
 * 3. **空/未装贡献方不白屏**：一页都没有时给一句空状态；旧布局指向还没实现的页
 *    （Git / 运行还没贡献）时退到第一页，而不是造一个孤儿页签。
 *
 * 组件本体只认 props（槽框架注入的会话 / renderSlot / t）+ `dev-panel/runtime.ts`
 * 的页列表；它不知道贡献方是谁，也不 import 任何兄弟包。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import type { SidebarRightTabInfo, UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconBranchOutlineMedium,
  IconChecklistOutlineMedium,
  IconFolderOpenOutlineMedium,
  IconPanelLeftOutlineMedium,
  IconPlayOutlineMedium,
  IconWarningOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { IconGradleRail24, IconMavenRail24 } from '../icons.js'
import type { WorkbenchIconComponent } from '../panes.js'
import { NS } from '../locale/index.js'
import { PANE_BADGE_SLOT, PANE_IDS, PANE_SLOT } from './contract.js'
import { TaskStatusBar } from '../tasks/StatusBar.js'
import { nextPaneIndex, nextVisited, resolveActivePaneId, type PanelPaneEntry } from './rail.js'
import { capturePanelRenderSlot, panelRuntime } from './runtime.js'
import {
  readActivePane,
  subscribeActivePaneRequests,
  takePendingActivePane,
  writeActivePane,
  type ActivePaneRequest,
} from './store.js'

/**
 * 面板正文的 props。
 *
 * - `sessionId` / `useTabInfo`：`sidebar.right.pane.tab` 的会话标准件 + slot 级注入面；
 * - `renderSlot`：`devtools.panel.pane` 子槽的渲染授权（声明在注册的 `children` 里）；
 * - `t`：本包字典（注册时声明 `locale: NS`）。
 */
export type DevPanelProps = PropsRuntime<'sidebar.right.pane.tab'> &
  /*
   * 票 05：正文页（list）+ 页角标（keyed）。两个子槽都由主面板注册声明
   * （`index.tsx` ④.3 的 children 表），这里让 renderSlot 带上角标那一把。
   */
  PropsRenderSlots<typeof PANE_SLOT | typeof PANE_BADGE_SLOT> &
  PropsLocale<typeof NS> & {
    /**
     * 强制激活的页 id（旧 `devtools-git` 页签的 compat alias 用）。
     *
     * 有它时面板不再是"用户上次停留的页"，而是固定展示这一页 —— alias 只是迁移
     * 窗口里的过渡壳（见 `workbench/src/client/index.tsx` 的 ④.1b）。
     */
    readonly forcedPaneId?: string | undefined
  }

/** 图标列一颗图标对应哪个字形（`generic` 给不认识的页 id）。 */
type PaneIconName = 'files' | 'git' | 'maven' | 'gradle' | 'run' | 'tests' | 'problems' | 'generic'

/** 当前所有开发面板页的 id（rail 图标映射用；未知 id 落 generic）。 */
const RAIL_PROBLEMS_PANE_ID = 'problems'
const RAIL_TESTS_PANE_ID = 'tests'

/** 一页正文的渲染函数（`renderSlot(PANE_SLOT, …)` 的绑定）。 */
type RenderPane = (paneId: string) => ReactNode

/**
 * 页 id → 字形名。
 *
 * 图标住在壳的 bundle 里（spec：图标不跨 bundle 传）；贡献方只给 id/label/order。
 *
 * @param id - 贡献方注册的页 id。
 * @returns 字形名。
 */
function paneIconName(id: string): PaneIconName {
  if (id === PANE_IDS.files) return 'files'
  if (id === PANE_IDS.git) return 'git'
  if (id === PANE_IDS.maven) return 'maven'
  if (id === PANE_IDS.gradle) return 'gradle'
  if (id === PANE_IDS.run) return 'run'
  if (id === RAIL_TESTS_PANE_ID) return 'tests'
  if (id === RAIL_PROBLEMS_PANE_ID) return 'problems'
  return 'generic'
}

/**
 * 字形名 → 图标组件。
 *
 * ★ 票 08：官方有对应字形的一律用平台 primitives（Medium 线重，18px 渲染下有效
 *   描边 ≈1.46px）；官方没有的只剩 Maven / Gradle 两个自绘字形（`IconMavenRail24` /
 *   `IconGradleRail24`，24 网格 / stroke 2 / 18px，视觉重量对齐 Medium）。
 *   **不要再往这里加自绘字形。**
 */
const PANE_ICONS: Readonly<Record<PaneIconName, WorkbenchIconComponent>> = {
  files: IconFolderOpenOutlineMedium,
  git: IconBranchOutlineMedium,
  maven: IconMavenRail24,
  gradle: IconGradleRail24,
  run: IconPlayOutlineMedium,
  tests: IconChecklistOutlineMedium,
  problems: IconWarningOutlineMedium,
  generic: IconPanelLeftOutlineMedium,
}

/** 纯渲染组件的 props（容器从状态/运行期算好后传进来）。 */
export interface DevPanelViewProps {
  /** 有序页列表。 */
  readonly panes: readonly PanelPaneEntry[]
  /** 当前激活页。 */
  readonly activeId: string | undefined
  /** 激活过的页（keep-alive 集合）。 */
  readonly visited: ReadonlySet<string>
  /** 键盘焦点下标（roving tabindex）。 */
  readonly focusIndex: number
  /** 渲染一页正文。 */
  readonly renderPane: RenderPane
  /** 图标列文案。 */
  readonly t: (key: 'panel.rail' | 'panel.empty') => string
  /** 切页（点击 / Enter / Space）。 */
  readonly onActivate: (paneId: string) => void
  /** 图标列按键。 */
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void
  /**
   * 可选页角标（票 05）：给某页返回角标内容，没有贡献的页返回空。
   *
   * 省略 = 一个角标都不画 —— 旧调用方（不传）的渲染结果与票前逐字节一致。
   * 容器传的是 `renderSlot(PANE_BADGE_SLOT, …)`；纯渲染组件不直接 import 槽，
   * SSR 测试可以直接摆一个假实现。
   */
  readonly badgeFor?: ((paneId: string) => ReactNode) | undefined
  /**
   * 底部状态条。省略 = 不画（兼容旧调用点 / 测试只关心两栏本体）。
   *
   * 由容器传 `<TaskStatusBar />`；纯渲染组件不直接 import store，SSR 测试可以
   * 完全绕开轮询。
   */
  readonly statusBar?: ReactNode
}

/**
 * 开发面板的**纯渲染**部分。
 *
 * 状态全部由容器传入（SSR 测试可以直接摆出「已访问两页、当前在第二页」的中间态，
 * 断言两页都在 DOM 里、非激活页只 hidden）。
 *
 * @param props - 见 {@link DevPanelViewProps}。
 * @returns 两栏面板。
 */
export function DevPanelView({
  panes,
  activeId,
  visited,
  focusIndex,
  renderPane,
  t,
  onActivate,
  onKeyDown,
  badgeFor,
  statusBar,
}: DevPanelViewProps): ReactNode {
  const focusTarget = Math.min(Math.max(focusIndex, 0), Math.max(panes.length - 1, 0))
  return (
    <div className="dsh-dev-panel">
      <div className="dsh-dev-content">
        {panes.length === 0 ? (
          <div className="dsh-dev-empty" role="status">
            {t('panel.empty')}
          </div>
        ) : (
          <div className="dsh-dev-panes">
            {panes
              .filter((pane) => pane.id === activeId || visited.has(pane.id))
              .map((pane) => {
                const active = pane.id === activeId
                return (
                  <div
                    key={pane.id}
                    id={`dsh-dev-pane-${pane.id}`}
                    role="tabpanel"
                    aria-labelledby={`dsh-dev-tab-${pane.id}`}
                    aria-hidden={active ? undefined : true}
                    className={active ? 'dsh-dev-pane is-active' : 'dsh-dev-pane'}
                  >
                    {renderPane(pane.id)}
                  </div>
                )
              })}
          </div>
        )}
      </div>
      <div className="dsh-dev-rail" role="tablist" aria-orientation="vertical" aria-label={t('panel.rail')}>
        {panes.map((pane, index) => {
          const active = pane.id === activeId
          const iconName = paneIconName(pane.id)
          const Glyph = PANE_ICONS[iconName]
          return (
            <button
              key={pane.id}
              type="button"
              role="tab"
              id={`dsh-dev-tab-${pane.id}`}
              aria-selected={active}
              aria-controls={`dsh-dev-pane-${pane.id}`}
              aria-label={pane.label}
              title={pane.label}
              tabIndex={index === focusTarget ? 0 : -1}
              data-pane-id={pane.id}
              data-pane-icon={iconName}
              className={active ? 'dsh-dev-rail-btn is-active' : 'dsh-dev-rail-btn'}
              onClick={() => onActivate(pane.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
            >
              <span className="dsh-dev-rail-icon" aria-hidden="true">
                <Glyph size={18} />
              </span>
              {/* 票 05：页角标（贡献方注册的 keyed 子槽内容；没注册时为空）。 */}
              {badgeFor === undefined ? null : badgeFor(pane.id)}
            </button>
          )
        })}
      </div>
      {statusBar === undefined ? null : statusBar}
    </div>
  )
}

/**
 * 开发面板容器：状态 + 运行期 + 键盘焦点，渲染 {@link DevPanelView}。
 *
 * @param props - 槽框架绑定的 props（见 {@link DevPanelProps}）。
 * @returns 两栏面板。
 */
export function DevPanel({ sessionId, useTabInfo, renderSlot, t, forcedPaneId }: DevPanelProps): ReactNode {
  const runtime = panelRuntime()
  const panes = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot)

  // 页签实时信息：壳自己取一次，原样交给内容页（`openResource` / `fullscreen` 的入口）。
  const tabInfo = useTabInfo()

  /*
   * compat alias（旧 devtools-git 页签）要复用同一个面板，但子槽只能由本注册声明
   * （平台拒绝重复声明），所以把它这次拿到的 `renderSlot` 借给 alias 正文
   * （见 runtime.ts 的桥）。alias 通常在同一拍就被迁移关掉，这里只是过渡。
   */
  useEffect(() => {
    capturePanelRenderSlot(renderSlot as unknown as Parameters<typeof capturePanelRenderSlot>[0])
    return () => capturePanelRenderSlot(undefined)
  }, [renderSlot])

  // 「上次用到哪一页」：按会话记；平台布局 schema 没有 params，所以自己存（见 store.ts）。
  const [remembered, setRemembered] = useState<string | undefined>(() => readActivePane(sessionId))
  // compat alias：固定展示某一页（页还没贡献时退回正常解析，绝不白屏）。
  const forced =
    forcedPaneId !== undefined && panes.some((pane) => pane.id === forcedPaneId) ? forcedPaneId : undefined
  const activeId = forced ?? resolveActivePaneId(panes, remembered)
  const activeIndex = Math.max(
    0,
    panes.findIndex((pane) => pane.id === activeId),
  )

  // 焦点（roving tabindex）跟激活页走；方向键只移动焦点，Enter/Space 才激活。
  const [focusIndex, setFocusIndex] = useState(activeIndex)
  const buttons = useRef(new Map<string, HTMLButtonElement | null>())
  useEffect(() => {
    setFocusIndex(activeIndex)
  }, [activeIndex])

  /*
   * 迁移通道（票 04）：老会话的 Git/运行页签被收进面板后，迁移执行层会发一条
   * 「切到 git / run」请求。挂载前发的请求在这里消费一次；挂载后发的当场生效。
   * 只对本会话生效 —— 同一个浏览器里别的会话的面板不受影响。
   */
  useEffect(() => {
    const apply = (request: ActivePaneRequest): void => {
      if (request.sessionId === sessionId) setRemembered(request.paneId)
    }
    const pending = takePendingActivePane(sessionId)
    if (pending !== undefined) setRemembered(pending)
    return subscribeActivePaneRequests(apply)
  }, [sessionId])

  // keep-alive：第一次激活过的页才挂载，之后一直留在树上（只隐藏）。
  const [visited, setVisited] = useState<ReadonlySet<string>>(
    () => new Set(activeId === undefined ? [] : [activeId]),
  )
  useEffect(() => {
    setVisited((previous) => nextVisited(previous, activeId))
  }, [activeId])

  /**
   * 切到某一页。
   *
   * @param paneId - 页 id。
   */
  const activate = (paneId: string): void => {
    const index = panes.findIndex((pane) => pane.id === paneId)
    setRemembered(paneId)
    if (index >= 0) setFocusIndex(index)
    writeActivePane(sessionId, paneId)
  }

  /**
   * 图标列上的按键：方向键移动焦点；Enter/Space 激活。
   *
   * @param event - 键盘事件。
   * @param index - 当前按钮下标。
   */
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = nextPaneIndex(event.key, index, panes.length)
    if (next !== undefined) {
      event.preventDefault()
      setFocusIndex(next)
      const target = panes[next]
      if (target !== undefined) buttons.current.get(target.id)?.focus()
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const target = panes[index]
      if (target !== undefined) activate(target.id)
    }
  }

  return (
    <DevPanelView
      panes={panes}
      activeId={activeId}
      visited={visited}
      focusIndex={focusIndex}
      t={t}
      onActivate={activate}
      onKeyDown={onKeyDown}
      renderPane={(paneId) => renderSlot(PANE_SLOT, { useTabInfo, tabInfo }, { only: paneId })}
      // 票 05：rail 逐页问角标子槽（keyed by 页 id）；没注册的页 renderSlot 给 null。
      badgeFor={(paneId) => renderSlot(PANE_BADGE_SLOT, { paneId }, { entryKey: paneId, fallback: null })}
      statusBar={<TaskStatusBar sessionId={sessionId} />}
    />
  )
}
