/**
 * 工作台面板本体。
 *
 * ## 几何：React 只管结构，**不**管每帧的坐标
 *
 * 面板挂在 `body` 层的固定宿主里（见 `host-layer.tsx`），左右边界要跟着中心列
 * 走。这个跟随是 `ResizeObserver` 回调里**直接写 DOM 的 `left`/`right`** ——
 * 不进 React state。理由：右栏开合、窗口缩放都会连续触发观察者，走 state 就是
 * 每个尺寸变化重渲染整棵工作台（里面还有 xterm 容器）。
 *
 * 高度反过来：高度是**用户意图**（拖出来的），落库走 React state；拖动过程中则
 * 直接写面板的 `height` 与中心列的 `margin-bottom` 内联样式（见 geometry.ts 的
 * `setWorkbenchHeight` —— **不能**写 `<html>` 上的 CSS 变量：那会让样式引擎每帧
 * 重算整棵树）—— **只挤高度，绝不写宽度**。
 *
 * ## 降级
 *
 * 找不到中心列时面板**不消失**：改成全宽，并且不挤压会话。少挤一点远好过整块
 * 面板不见（用户会以为插件坏了）。降级会往输出面板记一条 warn。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import { log } from './log.js'
import { t } from './locale/index.js'
import { markWindowClosed, orderedPaneIds } from './windows.js'
import {
  clearWorkbenchHeight,
  findCenterColumn,
  markCenter,
  measureCenter,
  reportDegraded,
  setWorkbenchHeight,
  unmarkCenter,
} from './layout/geometry.js'
import { attachResizer } from './layout/resizer.js'
import {
  flushPanelState,
  panelSnapshot,
  panelStateOf,
  setPanelSession,
  subscribePanel,
  TERM_WIDTH_MIN,
  updatePanelState,
  type PanelState,
} from './layout/state.js'
import { useCurrentSession } from './session.js'
import { terminalContentId } from './terminal/identity.js'
import { TerminalPane } from './terminal/TerminalPane.js'
import { closeTerminal, launchShells, selectShell, subscribeTerminals, terminalsAvailable } from './terminal/service.js'
import {
  IconChevronDownOutline16,
  IconCloseOutline16,
  IconListOutline16,
  IconMaximizeOutline16,
  IconPlusOutline16,
  IconRestoreOutline16,
  IconTerminalOutline16,
} from './icons.js'
import {
  listPanes,
  paneStatusRevisionOf,
  registerBuiltinPanes,
  renderWorkbenchIcon,
  subscribeOpenPane,
  subscribePaneStatus,
  subscribePanes,
  type WorkbenchPane,
} from './panes.js'
import type { WindowActivity } from './windows.js'

/** 终端**视图**的 id（顶部页签里那个"终端"，永远在、关不掉）。 */
const VIEW_TERMINAL = 'terminal'

/** 终端**实例** id 的前缀（`terminal:1`、`terminal:2`…）—— 只出现在右侧终端列表里。 */
const TERMINAL_PREFIX = 'terminal:'

/** 面板视图 id 的前缀（`pane:output`、`pane:git`…）。 */
const PANE_PREFIX = 'pane:'

/**
 * 同一个终端实例自动重建的最大次数（每次重建都换一条内容身份）。
 *
 * 不设上限的话，宿主真的建不出终端（没有 shell / 服务坏了）时会变成
 * 「missingTerminal → 重建 → 又 missingTerminal」的忙循环。超过就停手，
 * 把决定权交给用户（终端正文里给「新建终端」按钮）。
 */
const MAX_AUTO_RECOVERIES = 2

/** 默认高度 / 下限（`apply()` 里用宿主配置覆盖）。 */
let defaults = { height: 260, minHeight: 120, conversationMinHeight: 280 }

/**
 * 用宿主配置覆盖默认值。
 *
 * @param next - 配置。
 */
export function configureWorkbench(next: { height: number; minHeight: number; conversationMinHeight: number }): void {
  defaults = next
}

/**
 * 顶部页签条上的一个**视图**。
 *
 * ## 为什么"终端"是视图，不是"终端 1 / 终端 2"
 *
 * 参考的是 VS Code 面板（`terminal.integrated.tabs.location: "right"`）：
 *
 * - **顶部**是面板的**视图页签**（问题 / 输出 / 调试控制台 / 终端 / 端口）——
 *   每种视图只有一个；
 * - **右侧**才是**终端实例列表**（`esbuild plus-ui`、`pwsh`）—— 可以有很多个。
 *
 * 我们原来把"终端实例"直接摊在顶部（`终端 1`、`终端 2`…），于是"视图"和"实例"
 * 混成一层：多开几个终端，顶部就被终端挤满，而"输出 / Git"这些视图反而被挤到边上。
 */
export interface View {
  /** 视图 id（`terminal` / `pane:git`）。 */
  readonly id: string
  /** 显示名。 */
  readonly label: string
  /** 13px 字形。 */
  readonly icon: ReactNode
  /** 视图类型：终端（永远在）还是注册表里的面板。 */
  readonly kind: 'terminal' | 'pane'
  /** 面板视图的定义（`kind === 'pane'` 时一定有）。 */
  readonly pane?: WorkbenchPane
  /**
   * 页签上的**后台活动**状态点（二轮票 03，spec §E）：`running` / `failed`。
   *
   * 由注册项的 `status` provider 在视图构建时求值；页签条只在**它不是当前页签**
   * 时画这颗点（聚焦即清掉「未聚焦」的强调）。
   */
  readonly status?: WindowActivity | undefined
}

/** 一个可选的 shell。 */
interface ShellChoice {
  /** 可执行文件的绝对路径。 */
  readonly path: string
  /** 显示名。 */
  readonly name: string
}

/** 打开着的菜单（同时只可能有一个）。 */
export type MenuKind = 'none' | 'panes' | 'shells'

/**
 * 求值一个注册项的状态点 provider（跨 bundle 的贡献方可能坏掉，不能让页签条白屏）。
 *
 * @param pane - 注册项。
 * @param sessionId - 会话 id。
 * @returns 活动状态；provider 缺席 / 抛错时 undefined。
 */
function paneStatusOf(pane: WorkbenchPane, sessionId: string): WindowActivity | undefined {
  if (pane.status === undefined) return undefined
  try {
    return pane.status(sessionId)
  } catch (cause) {
    // 跨 bundle 契约：对方实现坏掉只该少一颗点，不该把整个工作台渲染成空白。
    log('workbench', `pane ${pane.id} status provider threw: ${cause instanceof Error ? cause.message : String(cause)}`)
    return undefined
  }
}

/**
 * 组页签条的视图列表（票 04：固定六窗顺序；二轮票 03：页签状态点）。
 *
 * 顺序由 `windows.ts` 的 {@link orderedPaneIds} 定死：终端（内建）→ 输出 →
 * 运行 → 调试 → 构建 → 服务；不认识的贡献页签排在后面。**不按打开先后**——
 * 否则「谁先生效」决定页签位置，用户看到的顺序会随加载顺序漂。
 *
 * `sessionId` 传了才求值注册项的 `status` provider（状态点与具体会话的实例
 * 有关）；不传（传统 SSR / 纯排序场景）时视图没有状态点。
 *
 * 提成纯函数是为了让 SSR 测试能直接拿到「生产用的那份视图列表」，而不是在测试里
 * 另拼一份（那样测的就不是真实顺序了）。
 *
 * @param openPanes - 打开着的 pane id（不含内建终端）。
 * @param paneList - 当前 pane 注册表。
 * @param sessionId - 会话 id（决定状态点；省略时不算状态点）。
 * @returns 视图列表（终端永远第一颗）。
 */
export function buildWorkbenchViews(
  openPanes: readonly string[],
  paneList: readonly WorkbenchPane[],
  sessionId?: string | undefined,
): readonly View[] {
  const list: View[] = [
    { id: VIEW_TERMINAL, label: t('tab.terminal'), icon: <IconTerminalOutline16 size={13} />, kind: 'terminal' as const },
  ]
  for (const paneId of orderedPaneIds(openPanes, paneList)) {
    const pane = paneList.find((entry) => entry.id === paneId)
    // 注册项没了（插件被卸载）：页签也不画，别留一个点开是空白的面板。
    if (pane === undefined) continue
    const status = sessionId === undefined ? undefined : paneStatusOf(pane, sessionId)
    list.push({
      id: `${PANE_PREFIX}${pane.id}`,
      label: pane.title(),
      icon: renderWorkbenchIcon(pane.icon, 13),
      kind: 'pane' as const,
      pane,
      ...(status === undefined ? {} : { status }),
    })
  }
  return list
}


/**
 * 工作台（外层：按会话隔离）。
 *
 * @returns 渲染结果。
 */
export function Workbench(): ReactNode {
  const sessionId = useCurrentSession()
  useEffect(() => {
    setPanelSession(sessionId, defaults)
  }, [sessionId])
  if (sessionId === undefined) return null
  // `key` 让"切会话"重建内层：终端实例列表是**界面状态**，不跨会话复用。
  return <WorkbenchPanel key={sessionId} sessionId={sessionId} />
}

/**
 * 面板（内层：一个会话）。
 *
 * @param props - 会话 id。
 * @returns 渲染结果。
 */
function WorkbenchPanel({ sessionId }: { readonly sessionId: string }): ReactNode {
  const snapshot = useSyncExternalStore(subscribePanel, panelSnapshot, panelSnapshot)
  const panel = snapshot.sessionId === sessionId ? snapshot.panel : panelStateOf(sessionId, defaults)
  const host = useRef<HTMLDivElement | null>(null)
  /** 拖动期间的真实高度（拖动**不**走 React，见拖动条那段注释）。 */
  const heightRef = useRef(0)
  /** 正在拖吗（决定 `height` 变化要不要回写 `heightRef`）。 */
  const dragging = useRef(false)
  /** 拖动期间的终端列表宽度（同理：拖动**不**进 React）。 */
  const termWidthRef = useRef(0)
  /** 正在拖终端列表宽度吗。 */
  const draggingWidth = useRef(false)
  /** 右侧终端列表元素（宽度直接写它）。 */
  const termList = useRef<HTMLDivElement | null>(null)
  const center = useRef<HTMLElement | undefined>(undefined)
  /**
   * 上一次写进面板的 `left`/`right`（连同元素身份）。
   *
   * 拖动高度时中心列的高度每一帧都在变，`ResizeObserver` 也跟着每帧响 ——
   * 但左右边界根本没动。同值重复写 `style.left/right` 同样会让样式失效，所以
   * 先比一遍，没变就直接返回。
   */
  const bounds = useRef<{ readonly element: HTMLElement; readonly left: string; readonly right: string } | undefined>(undefined)

  /**
   * 终端**实例**的序号列表。
   *
   * ★ 初值来自**持久化状态**（`panel.terminals`），不再固定 `[1]`：刷新之后
   *   用户开出来的「终端 2/3」必须还在，否则它们既看不见也切不回去（进程还活着，
   *   只是没人声明持有）。改动都同步写回面板状态（见 `writeLayout`）。
   */
  const [terminals, setTerminals] = useState<readonly number[]>(() => panel.terminals)
  /** 当前显示哪个终端实例。 */
  const [activeTerminal, setActiveTerminal] = useState<number>(() => panel.terminal)
  /**
   * 打开着的**面板**视图（`panes.tsx` 注册表里的 id）。
   *
   * 「输出」是内置注册项，所以它也在列表里 —— 不用特例。同样来自持久化状态。
   */
  const [openPanes, setOpenPanes] = useState<readonly string[]>(() => panel.panes)
  /**
   * 自动重建的尝试次数（**不落盘**：它只防本次页面生命周期里的忙循环）。
   *
   * 连上之后由 `onReady` 清零 —— 同一次页面会话里宿主再重启，还能继续自愈。
   */
  const recoveryAttempts = useRef<Record<number, number>>({})
  /** 当前**视图**。 */
  const [active, setActive] = useState<string>(() => panel.tab)
  /** 打开着的菜单。 */
  const [menu, setMenu] = useState<MenuKind>('none')
  /** 菜单的左偏移（相对面板）—— 见 `openMenu`。 */
  const [menuLeft, setMenuLeft] = useState(8)
  /** 「＋」按钮（面板菜单的锚点）。 */
  const paneAnchor = useRef<HTMLButtonElement | null>(null)
  /** 终端列表表头的「▾」（shell 菜单的锚点）。 */
  const shellAnchor = useRef<HTMLButtonElement | null>(null)
  const [shells, setShells] = useState<readonly ShellChoice[]>([])

  // 兄弟插件（如 devtools-runs 的开发模式）请求打开自己的页签时，展开工作台
  // 并切过去。事件走模块级订阅，避免跨 bundle 的 React context 依赖。
  useEffect(
    () =>
      subscribeOpenPane((paneId) => {
        const viewId = `${PANE_PREFIX}${paneId}`
        const state = panelStateOf(sessionId, defaults)
        const panes = state.panes.includes(paneId) ? state.panes : [...state.panes, paneId]
        setOpenPanes(panes)
        setActive(viewId)
        updatePanelState(sessionId, { open: true, tab: viewId, panes })
        flushPanelState(sessionId)
      }),
    [sessionId],
  )

  const open = panel.open
  const height = panel.height
  const termWidth = panel.termWidth
  const maximized = panel.maximized
  /** 右侧终端实例列表展开着吗（用户要求：**默认收起**，页签条右边那颗图标切换）。 */
  const termListOpen = panel.termList
  const terminalAvailable = useSyncExternalStore(subscribeTerminals, terminalsAvailable, terminalsAvailable)
  /** 注册表里的面板。**订阅**：兄弟插件可能比我们晚加载（坑 B）。 */
  const paneList = useSyncExternalStore(subscribePanes, listPanes, listPanes)
  /**
   * 页签状态点的重算信号（二轮票 03）：内容方观察到后台活动变化时
   * `notifyPaneStatus()` 推一下，页签条重新求值各注册项的 `status` provider。
   */
  const paneStatusRevision = useSyncExternalStore(
    subscribePaneStatus,
    paneStatusRevisionOf,
    paneStatusRevisionOf,
  )

  /**
   * 写一份**布局**改动并立即落盘（低频用户动作，不走拖动那种防抖）。
   *
   * @param patch - 改动字段（页签集合 / 视图集合 / 代次…）。
   */
  const writeLayout = useCallback(
    (patch: Partial<Pick<PanelState, 'panes' | 'terminals' | 'terminalEpochs' | 'terminal' | 'tab' | 'open' | 'termList'>>): void => {
      updatePanelState(sessionId, patch)
      flushPanelState(sessionId)
    },
    [sessionId],
  )

  /**
   * 重建一个终端：换一条内容身份，让平台**新建**一个终端。
   *
   * ## 为什么必须换内容身份（这是 `missingTerminal` 永远好不了的根因）
   *
   * 平台把 `contentId` → 宿主终端 id 记在 `localStorage`（`dsh.terminal.binding.v1.*`）。
   * 刷新时它按这条绑定去恢复，`createWhenMissing = false`；宿主重启/回收之后终端
   * 已经不存在，于是每次都 `missingTerminal` —— 点「重试」还是同一条绑定，永远好不了。
   *
   * 所以重建 = ①`close` 掉旧内容身份（平台会删绑定并试一次远端关闭；终端本来
   * 就没了，这是空操作）②代次 +1 换新内容身份 ③重新挂载 → 平台按新身份创建。
   *
   * @param index - 终端实例序号。
   */
  const rebuildTerminal = useCallback(
    (index: number): void => {
      const state = panelStateOf(sessionId, defaults)
      const id = `${TERMINAL_PREFIX}${String(index)}`
      closeTerminal(sessionId, id, terminalContentId(index, state.terminalEpochs))
      const epoch = (state.terminalEpochs[String(index)] ?? 0) + 1
      writeLayout({ terminalEpochs: { ...state.terminalEpochs, [String(index)]: epoch } })
      log('terminal', `重建终端 ${id}（内容身份 → #${String(epoch)}）`)
    },
    [sessionId, writeLayout],
  )

  /**
   * 终端正文报告「这个终端不存在了」时的自愈入口。
   *
   * @param index - 终端实例序号。
   * @returns 真的开始重建了时为 `true`；超过自动上限时为 `false`（正文改画手动按钮）。
   */
  const recoverTerminal = useCallback(
    (index: number): boolean => {
      const attempts = recoveryAttempts.current[index] ?? 0
      if (attempts >= MAX_AUTO_RECOVERIES) {
        log('terminal', `终端 ${String(index)} 连续重建 ${String(attempts)} 次仍失败，等用户手动重建`, 'warn')
        return false
      }
      recoveryAttempts.current[index] = attempts + 1
      rebuildTerminal(index)
      return true
    },
    [rebuildTerminal],
  )

  /**
   * 用户点「新建终端」时的强制重建（重置自动上限）。
   *
   * @param index - 终端实例序号。
   */
  const restartTerminal = useCallback(
    (index: number): void => {
      recoveryAttempts.current[index] = 0
      rebuildTerminal(index)
    },
    [rebuildTerminal],
  )

  /**
   * 终端连上了：把自动重建计数清零（下次宿主重启还能自愈）。
   *
   * @param index - 终端实例序号。
   */
  const terminalReady = useCallback((index: number): void => {
    recoveryAttempts.current[index] = 0
  }, [])

  // 恢复持久化的视图 + 终端：老版本存的是 `terminal:3`（那时终端实例就是顶部页签），
  // 现在它要拆成"视图 = 终端"+"当前实例 = 3"。
  useEffect(() => {
    const state = panelStateOf(sessionId, defaults)
    const restored = state.tab
    if (restored.startsWith(TERMINAL_PREFIX)) {
      const index = Number(restored.slice(TERMINAL_PREFIX.length))
      if (Number.isInteger(index) && index > 0) {
        setActiveTerminal(index)
        if (!state.terminals.includes(index)) {
          const next = [...state.terminals, index].sort((a, b) => a - b)
          setTerminals(next)
          writeLayout({ terminals: next })
        }
      }
      setActive(VIEW_TERMINAL)
      return
    }
    setActive(restored)
    if (restored.startsWith(PANE_PREFIX)) {
      const paneId = restored.slice(PANE_PREFIX.length)
      if (paneId !== '' && !state.panes.includes(paneId)) {
        const next = [...state.panes, paneId]
        setOpenPanes(next)
        writeLayout({ panes: next })
      }
    }
    // 只在会话切换时恢复一次（`panel.tab` 之后由用户操作驱动）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  /**
   * 写面板左右边界（**直接写 DOM**）。
   */
  const syncBounds = useCallback((): void => {
    const element = host.current
    if (element === null) return
    const target = center.current
    if (target === undefined || !target.isConnected) {
      // 宿主结构变了（重挂载 / 换布局）：重新找一次。
      const found = findCenterColumn()
      center.current = found
      if (found === undefined) {
        const cached = bounds.current
        if (cached?.element === element && cached.left === '0px' && cached.right === '0px') return
        element.style.left = '0px'
        element.style.right = '0px'
        bounds.current = { element, left: '0px', right: '0px' }
        return
      }
      markCenter(found)
      reportDegraded('锚点已失效，重新定位')
    }
    const box = measureCenter(center.current as HTMLElement)
    const left = `${String(Math.round(box.left))}px`
    const right = `${String(Math.round(window.innerWidth - box.right))}px`
    // ★ 拖动高度时 ResizeObserver 每帧都会响，但左右边界没变 —— 同值再写一遍
    //   style 也会触发样式失效（那正是「卡」的一部分）。没变就别碰 DOM。
    const cached = bounds.current
    if (cached !== undefined && cached.element === element && cached.left === left && cached.right === right) return
    bounds.current = { element, left, right }
    element.style.left = left
    element.style.right = right
  }, [])

  // 第一帧就把 ref 对齐（`useEffect` 要等提交后才跑，期间用户可能已经按下拖动条）。
  if (!dragging.current) heightRef.current = height
  if (!draggingWidth.current) termWidthRef.current = termWidth

  /**
   * 全屏高度 = 中心列从上边界到底边。
   *
   * 用**量出来的** `top`，不猜顶栏高度 —— 顶栏可以被隐藏、布局可以换。
   * 量不到中心列（降级）时退回整个视口高度。
   */
  const maximizedHeight = useCallback((): number => {
    const element = center.current
    if (element === undefined || !element.isConnected) return Math.max(defaults.minHeight, window.innerHeight)
    return Math.max(defaults.minHeight, window.innerHeight - measureCenter(element).top)
  }, [defaults.minHeight])

  // 几何：开面板时挂观察者，收起时全部撤掉（不留常驻观察者）。
  useLayoutEffect(() => {
    if (!open) {
      clearWorkbenchHeight(host.current, center.current)
      const stale = center.current
      if (stale !== undefined) unmarkCenter(stale)
      return
    }
    const found = findCenterColumn()
    center.current = found
    if (found === undefined) {
      reportDegraded('找不到 main.conversation / conversation 锚点')
    } else {
      markCenter(found)
    }
    syncBounds()
    // 高度：直接写面板 `height` 与中心列 `margin-bottom` 的内联样式（见
    // geometry.ts 的 setWorkbenchHeight —— 不能写根上的 CSS 变量，那会让
    // 样式引擎每帧重算整棵树）。
    //
    // ★ 全屏时写的是"中心列从上边界到底边"的高度 —— 用**量出来的** top，
    //   不猜顶栏高度。原高度留在 `height` 里，还原时直接用。
    setWorkbenchHeight(maximized ? maximizedHeight() : height, host.current, center.current)

    const observer = new ResizeObserver(() => {
      syncBounds()
    })
    observer.observe(document.documentElement)
    if (found !== undefined) observer.observe(found)
    window.addEventListener('resize', syncBounds)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', syncBounds)
      clearWorkbenchHeight(host.current, center.current)
      const element = center.current
      if (element !== undefined) unmarkCenter(element)
    }
  }, [open, height, maximized, syncBounds])

  // 拖动条。
  //
  // ★★ 这里有两个必须同时成立的约束，缺一个就"拖不动"（用户反馈的正是这个）：
  //
  //   1. **拖动不能进 React。** 原来 `apply` 走 `updatePanelState` → 一次 move 一次
  //      setState → 整棵工作台（含 xterm）重渲染，60fps 下必掉帧；
  //   2. **effect 的依赖里不能有 `height`。** 原来依赖 `[height, sessionId]`，而
  //      `apply` 又改 `height` —— 第一帧之后 effect 就**重挂**，cleanup 调
  //      `attachResizer` 的 `stop()` 把拖动会话丢掉。表现就是"按下去纹丝不动"
  //      （实测拖 160px，面板高度 260 → 260）。
  //
  //   所以：拖动期间只写 DOM + 记 ref，**松手**才 `updatePanelState` 落库。
  //   `heightRef` 只在非拖动时跟随外部 `height`（换会话、恢复持久化）。
  useEffect(() => {
    if (!open || maximized) return undefined
    const element = host.current?.querySelector<HTMLElement>('[data-wb-resizer]')
    if (element === null || element === undefined) return undefined
    return attachResizer({
      handle: element,
      currentHeight: () => heightRef.current,
      minHeight: () => defaults.minHeight,
      maxHeight: () => Math.max(defaults.minHeight, window.innerHeight - defaults.conversationMinHeight),
      apply: (next) => {
        dragging.current = true
        heightRef.current = next
        setWorkbenchHeight(next, host.current, center.current)
      },
      end: () => {
        dragging.current = false
        updatePanelState(sessionId, { height: heightRef.current })
        flushPanelState(sessionId)
      },
    })
  }, [open, maximized, sessionId])

  // 外部改了高度（换会话 / 恢复持久化）→ 让 ref 跟上；拖动期间**不跟**，
  // 否则别处一次无关的重渲染就会把拖到一半的值打回去。
  useEffect(() => {
    if (!dragging.current) heightRef.current = height
  }, [height])

  /** 打开/收起。 */
  const toggle = useCallback(
    (next: boolean) => {
      updatePanelState(sessionId, { open: next })
      flushPanelState(sessionId)
    },
    [sessionId],
  )

  /**
   * 展开 / 收起右侧终端实例列表。
   *
   * 用户要求：**默认收起**（只有一个终端时那块列表只写一行「终端 1」，
   * 白占宽度），页签条右边给一颗图标切换。状态跟着会话持久化。
   */
  const toggleTermList = useCallback(() => {
    updatePanelState(sessionId, { termList: !termListOpen })
    flushPanelState(sessionId)
  }, [sessionId, termListOpen])

  /** 切视图。 */
  const selectView = useCallback(
    (id: string) => {
      setActive(id)
      writeLayout({ tab: id })
    },
    [writeLayout],
  )

  /**
   * 新建终端。
   *
   * 新实例出现在**右侧列表里**（不是顶部）—— 顶部只有一个「终端」视图。
   */
  const newTerminal = useCallback(() => {
    const state = panelStateOf(sessionId, defaults)
    const index = Math.max(0, ...state.terminals) + 1
    const next = [...state.terminals, index]
    setTerminals(next)
    setActiveTerminal(index)
    setActive(VIEW_TERMINAL)
    // ★ 顺手**展开列表**：新终端只在列表里出现，收着的话用户会以为"点了没反应"。
    //   （用户原话："如果打开新[的]就会打开"。）
    writeLayout({ tab: VIEW_TERMINAL, terminal: index, open: true, termList: true, terminals: next })
  }, [sessionId, writeLayout])

  /** 切到某个终端实例（并保证视图停在"终端"上）。 */
  const selectTerminal = useCallback(
    (index: number) => {
      setActiveTerminal(index)
      setActive(VIEW_TERMINAL)
      writeLayout({ tab: VIEW_TERMINAL, terminal: index, open: true })
    },
    [writeLayout],
  )

  /**
   * 视图页签：**「终端」永远第一颗**，然后是按固定顺序排开的面板（票 04）。
   *
   * 二轮票 03：`paneStatusRevision` 进依赖 —— 内容方推一次活动变化就重算一次
   * `status`（provider 是纯读，重算只发生在通知时，不轮询）。
   */
  const views = useMemo(
    () => buildWorkbenchViews(openPanes, paneList, sessionId),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 版本号就是「状态 provider 可能变了」的信号
    [openPanes, paneList, sessionId, paneStatusRevision],
  )

  /**
   * 真正生效的视图。
   *
   * ★ 持久化下来的 `tab` 可能是**已经不存在的 id**：老版本存的是 `'terminal:1'`
   *   （那时终端实例就是顶部页签），或者上次停在 `pane:git` 而这个插件这次没装。
   *   不校验的话 `active` 谁都匹配不上 —— **视图都不显示、面板一片空白**，
   *   而且一个错都不报（`display:none` 是合法样式）。所以这里兜到第一个视图。
   */
  const current = views.some((view) => view.id === active) ? active : (views[0]?.id ?? VIEW_TERMINAL)

  /**
   * 真正生效的终端实例。
   *
   * ★ 和 `current` 同一类坑：`panel.terminal` 是**持久化**下来的，但终端实例列表
   *   是**界面状态**（每次加载从 `[1]` 开始）。刷新页面之后 `panel.terminal` 还是
   *   上次的 `2`，而列表里只有 `1` —— 不校验的话**每个实例都不显示，终端区一片空白**，
   *   而且一个错都不报（`display:none` 是合法样式）。
   */
  const currentTerminal = terminals.includes(activeTerminal) ? activeTerminal : (terminals[0] ?? 1)

  // 横向拖动条：改右侧终端列表的宽度。约束和纵向那条**一模一样**
  // （不进 React、依赖里不放会变的值、松手才落库），所以共用 `attachResizer`，
  // 只把轴换成 x。
  useEffect(() => {
    // 列表收着的时候**没有**拖动条可挂（元素不在 DOM 里）。
    if (!open || current !== VIEW_TERMINAL || !termListOpen) return undefined
    const element = host.current?.querySelector<HTMLElement>('[data-wb-col-resizer]')
    if (element === null || element === undefined) return undefined
    return attachResizer({
      handle: element,
      axis: 'x',
      // 往左拖 = 列表变宽，所以"当前值"就是列表宽度。
      currentHeight: () => termWidthRef.current,
      minHeight: () => TERM_WIDTH_MIN,
      // 保命线：终端那边至少留 260px，否则拖到满屏就没有终端可看了。
      maxHeight: () => Math.max(TERM_WIDTH_MIN, (host.current?.getBoundingClientRect().width ?? 0) - 260),
      apply: (next) => {
        draggingWidth.current = true
        termWidthRef.current = next
        // 直接写 DOM：拖动的每一帧都不能触发 React 重渲染。
        if (termList.current !== null) termList.current.style.width = `${String(next)}px`
      },
      end: () => {
        draggingWidth.current = false
        updatePanelState(sessionId, { termWidth: termWidthRef.current })
        flushPanelState(sessionId)
      },
    })
  }, [open, current, sessionId, termListOpen])

  // 外部改了宽度（换会话 / 恢复持久化）→ 写回 DOM；拖动期间不覆盖。
  useLayoutEffect(() => {
    if (draggingWidth.current || !termListOpen) return
    if (termList.current !== null) termList.current.style.width = `${String(termWidth)}px`
  }, [termWidth, open, current, termListOpen])

  /** 关掉一个终端（用户明确要关：进程也回收）。 */
  const killTerminal = useCallback(
    (index: number) => {
      const state = panelStateOf(sessionId, defaults)
      const id = `${TERMINAL_PREFIX}${String(index)}`
      closeTerminal(sessionId, id, terminalContentId(index, state.terminalEpochs))
      log('terminal', `关闭终端 ${id}`)
      // ⚠️ 先算出结果再 setState：更新函数必须是纯的（StrictMode 会调两遍）。
      const next = state.terminals.filter((value) => value !== index)
      if (next.length === 0) {
        // 最后一个终端：**实例留着**（不然「终端」这个视图会空掉、用户以为功能没了），
        // 但进程已经杀了，所以把代次 +1 让它重挂一次、起一个新 shell（同 `rebuildTerminal`，
        // 只是这里不调 `close` —— 上面已经调过了）。
        const epoch = (state.terminalEpochs[String(index)] ?? 0) + 1
        writeLayout({ terminalEpochs: { ...state.terminalEpochs, [String(index)]: epoch } })
        return
      }
      const terminal = next.includes(state.terminal) ? state.terminal : (next[0] ?? 1)
      setTerminals(next)
      if (currentTerminal === index) setActiveTerminal(terminal)
      writeLayout({ terminals: next, terminal })
    },
    [currentTerminal, sessionId, writeLayout],
  )


  /** 关掉一个**面板**视图（终端视图关不掉：它是底部终端的本体）。 */
  const closePane = useCallback(
    (paneId: string) => {
      // 票 04：用户**手动**关掉的窗口记一个会话级抑制标记 —— 之后再有内容
      // 也不自动弹它（不落盘；刷新页面就重新开始）。
      markWindowClosed(sessionId, paneId)
      const kept = openPanes.filter((id) => id !== paneId)
      setOpenPanes(kept)
      if (current === `${PANE_PREFIX}${paneId}`) {
        setActive(VIEW_TERMINAL)
        writeLayout({ tab: VIEW_TERMINAL, panes: kept })
        return
      }
      writeLayout({ panes: kept })
    },
    [current, openPanes, sessionId, writeLayout],
  )

  /**
   * 打开一个菜单，并把菜单挪到**锚点按钮**下面。
   *
   * 菜单是**面板的子节点**（页签条是 `overflow-x:auto` 的滚动容器，放里面会被裁），
   * 所以它不会自己跟着按钮跑 —— 打开那一刻量一次位置。
   * 量 `getBoundingClientRect` 而不是 `offsetLeft`：页签条本身是滚动容器，
   * `offsetLeft` 是"内容坐标"，滚过之后就不对了。
   *
   * @param kind - 要打开（或关闭）的菜单。
   * @param anchor - 锚点按钮。
   */
  const openMenu = useCallback((kind: MenuKind, anchor: HTMLButtonElement | null): void => {
    if (anchor === null) return
    const box = host.current?.getBoundingClientRect()
    if (box !== undefined) {
      // 菜单宽 190px（见 styles.ts），留 8px 余量；超出右边界就往回收。
      const left = anchor.getBoundingClientRect().left - box.left
      setMenuLeft(Math.max(8, Math.min(left, box.width - 198)))
    }
    setMenu(kind)
  }, [])

  /**
   * 开/关面板菜单（顶部那颗「＋」）。
   *
   * ★ 用户明确要求：「＋」在**页签后面**，用来"把其他菜单加载进来"。
   *   上一轮我把它挪到了右上角、和全屏/关闭并排 —— 那是 VS Code 的**面板动作位**，
   *   但 VS Code 的 `[+ ▾]` 其实是**终端**的"新建终端"，两回事。
   */
  const togglePaneMenu = useCallback((): void => {
    if (menu === 'panes') {
      setMenu('none')
      return
    }
    openMenu('panes', paneAnchor.current)
  }, [menu, openMenu])

  /** 开/关终端列表表头的 shell 菜单，并顺手把 shell 列表拉回来。 */
  const toggleShellMenu = useCallback((): void => {
    if (menu === 'shells') {
      setMenu('none')
      return
    }
    openMenu('shells', shellAnchor.current)
    const controller = new AbortController()
    void launchShells(sessionId, controller.signal).then((result) => {
      setShells(result.shells)
    })
  }, [menu, openMenu, sessionId])

  /** 用指定 shell 新建一个终端（换 shell 只能新建：现有进程已经跑起来了）。 */
  const newTerminalWithShell = useCallback(
    (path: string) => {
      selectShell(path)
      newTerminal()
    },
    [newTerminal],
  )

  /** 打开一个面板视图（已经打开就只切过去 —— 面板是单例）。 */
  const openPane = useCallback(
    (paneId: string) => {
      const id = `${PANE_PREFIX}${paneId}`
      const state = panelStateOf(sessionId, defaults)
      const panes = state.panes.includes(paneId) ? state.panes : [...state.panes, paneId]
      setOpenPanes(panes)
      setActive(id)
      writeLayout({ tab: id, open: true, panes })
    },
    [sessionId, writeLayout],
  )

  /** 全屏 / 还原。 */
  const toggleMaximize = useCallback(() => {
    updatePanelState(sessionId, { maximized: !maximized, open: true })
    flushPanelState(sessionId)
  }, [maximized, sessionId])

  // 点别处 / 按 Esc 关掉菜单。只在真的打开时挂监听 —— 不留常驻监听器。
  useEffect(() => {
    if (menu === 'none') return undefined
    const close = (event: Event): void => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape') return
        setMenu('none')
        return
      }
      const target = event.target
      // 锚点按钮自己不算"别处"：否则 pointerdown 先关、click 再开，菜单永远闪一下。
      if (target instanceof Element && target.closest('.dsh-wb-menu, .dsh-wb-anchor') !== null) return
      setMenu('none')
    }
    document.addEventListener('pointerdown', close, true)
    document.addEventListener('keydown', close, true)
    return () => {
      document.removeEventListener('pointerdown', close, true)
      document.removeEventListener('keydown', close, true)
    }
  }, [menu])

  if (!open) {
    // 收起时**不渲染面板**（连带 xterm 一起卸载；终端进程由 hold 保着）。
    //
    // ★ 这里**不再**放一个浮动的「打开工作台」按钮。
    //
    // 曾经有一个：它挂在 `position: absolute; bottom: 0` 的 body 层上，于是
    // 出现在视口右下角、脱离任何工具栏，看着像个渲染事故；而且它和会话标题栏
    // 上那个开关是**同一个入口的两个副本**。入口只留标题栏那一个。
    return null
  }

  return (
    <div className={maximized ? 'dsh-wb-panel is-maximized' : 'dsh-wb-panel'} ref={host} data-wb-panel="">
      {/* 顶部 8px 拖动条（全屏时由 CSS 藏掉）。 */}
      <div className="dsh-wb-resizer" data-wb-resizer="" role="separator" aria-orientation="horizontal" title={t('panel.resize')} />

      {/*
        顶部 = **视图页签**：「终端」永远在（底部终端的本体，不给 ×），后面是打开的
        窗口（每颗自己带 ×），再后面是「＋」——把其他面板加载进来。
        最右端是面板自己的动作位（VS Code 面板右上角）：全屏 / 关闭。

        票 04：页签条本身抽成 `WorkbenchTabsView`（纯展示）。六个固定窗的顺序由
        `buildWorkbenchViews`（→ `windows.ts`）定死，SSR 测试渲染的就是这个生产组件。
      */}
      <WorkbenchTabsView
        views={views}
        current={current}
        menu={menu}
        paneAnchor={paneAnchor}
        shellAnchor={shellAnchor}
        terminalAvailable={terminalAvailable}
        termListOpen={termListOpen}
        maximized={maximized}
        selectView={selectView}
        closePane={closePane}
        setMenu={setMenu}
        togglePaneMenu={togglePaneMenu}
        toggleShellMenu={toggleShellMenu}
        newTerminal={newTerminal}
        toggleTermList={toggleTermList}
        toggleMaximize={toggleMaximize}
        toggle={toggle}
      />

      {/*
        菜单：**面板的直接子节点**，不是页签条的后代。
        页签条是 `overflow-x: auto` 的滚动容器，按 CSS 规范它的 `overflow-y` 会被
        算成 `auto`，绝对定位的下拉会被直接裁掉（实测就是"DOM 里有、屏幕上没有"）。
      */}
      {menu === 'panes' ? (
        <div className="dsh-wb-menu" role="menu" style={{ left: menuLeft }}>
          <span className="dsh-wb-menu-head">{t('tab.menu.panes')}</span>
          {paneList.map((pane) => (
            <button
              key={pane.id}
              type="button"
              role="menuitem"
              className="dsh-wb-menu-item"
              onClick={() => {
                setMenu('none')
                openPane(pane.id)
              }}
            >
              <span className="dsh-wb-menu-icon">{renderWorkbenchIcon(pane.icon, 14)}</span>
              <span>{pane.title()}</span>
            </button>
          ))}
        </div>
      ) : null}
      {menu === 'shells' ? (
        <div className="dsh-wb-menu is-terminal" role="menu" style={{ left: menuLeft }}>
          <span className="dsh-wb-menu-head">{t('tab.menu.terminal')}</span>
          <button
            type="button"
            role="menuitem"
            className="dsh-wb-menu-item"
            onClick={() => {
              setMenu('none')
              newTerminal()
            }}
          >
            <span className="dsh-wb-menu-icon">
              <IconTerminalOutline16 size={14} />
            </span>
            <span>{t('tab.terminal.new')}</span>
          </button>
          {shells.map((shell) => (
            <button
              key={shell.path}
              type="button"
              role="menuitem"
              className="dsh-wb-menu-item is-sub"
              onClick={() => {
                setMenu('none')
                newTerminalWithShell(shell.path)
              }}
            >
              <span className="dsh-wb-menu-icon">
                <IconTerminalOutline16 size={14} />
              </span>
              <span>{shell.name}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="dsh-wb-body">
        {/*
          终端视图 = **左边屏幕 + 右边终端实例列表**（照 VS Code
          `terminal.integrated.tabs.location: "right"`）。
          所有终端实例都挂着，只有当前那个不 `display:none`（切换是瞬时的，
          而且 xterm 不用重建）。
        */}
        <div className="dsh-wb-view" style={current === VIEW_TERMINAL ? undefined : { display: 'none' }}>
          <div className="dsh-wb-stage">
            {terminals.map((index) => {
              const id = `${TERMINAL_PREFIX}${String(index)}`
              const contentId = terminalContentId(index, panel.terminalEpochs)
              const showing = index === currentTerminal
              return (
                // ★ key 用**内容身份**：重建（代次 +1）时整棵树重挂，平台按新的
                //   contentId 新建终端；没重建时 key 稳定，切页签不会重挂。
                <div key={contentId} className="dsh-wb-pane" style={showing ? undefined : { display: 'none' }}>
                  <TerminalPane
                    sessionId={sessionId}
                    tabId={id}
                    contentId={contentId}
                    active={current === VIEW_TERMINAL && showing}
                    onMissing={() => recoverTerminal(index)}
                    onRestart={() => {
                      restartTerminal(index)
                    }}
                    onReady={() => {
                      terminalReady(index)
                    }}
                  />
                </div>
              )
            })}
          </div>
          {/*
            竖向拖动条 + 右侧终端实例列表 —— **默认收起，整块不渲染**。

            ★ 收起时不渲染（不是 `display:none`）：`display:none` 的元素仍然在
              DOM 里，`termList.current` 会指着一个零尺寸的盒子，拖动条也照样
              挂得上 —— 收起状态下"看不见但能拖"是最难查的一类 bug。
              按需渲染顺带让 `attachResizer` 的 effect 自然不挂。

            宽度是**用户意图**，和面板高度一样持久化；它是 flex 项（不是绝对定位），
            拖它就是在改列表的 `width`。
          */}
          {termListOpen ? (
            <>
              <div
                className="dsh-wb-col-resizer"
                data-wb-col-resizer=""
                role="separator"
                aria-orientation="vertical"
                title={t('terminal.list.resize')}
              />
              <div className="dsh-wb-term-list" data-wb-term-list="" ref={termList}>
              {terminals.map((index) => {
              const id = `${TERMINAL_PREFIX}${String(index)}`
              const label = `${t('tab.terminal')} ${String(index)}`
              return (
                <span key={id} role="presentation" className={index === currentTerminal ? 'dsh-wb-term-item is-active' : 'dsh-wb-term-item'}>
                  <button
                    type="button"
                    className="dsh-wb-term-item-main"
                    title={label}
                    onClick={() => {
                      selectTerminal(index)
                    }}
                  >
                    <span className="dsh-wb-term-item-icon">
                      <IconTerminalOutline16 size={13} />
                    </span>
                    <span className="dsh-wb-term-item-label">{label}</span>
                  </button>
                  {/*
                    ★ **底部终端是必有的**：只剩一个终端时不给 ×（用户明确要求）。
                      多开出来的终端（终端 2、终端 3…）才有关闭按钮 —— 否则它们
                      会只增不减。
                  */}
                  {terminals.length > 1 ? (
                    <button
                      type="button"
                      className="dsh-wb-term-item-close"
                      title={t('tab.close')}
                      aria-label={`${t('tab.close')}：${label}`}
                      onClick={() => {
                        killTerminal(index)
                      }}
                    >
                      <IconCloseOutline16 size={12} />
                    </button>
                  ) : null}
                </span>
              )
            })}
              </div>
            </>
          ) : null}
        </div>

        {openPanes.map((paneId) => {
          const pane = paneList.find((entry) => entry.id === paneId)
          // 注册项没了（插件被卸载）：视图也不画。
          if (pane === undefined) return null
          const id = `${PANE_PREFIX}${pane.id}`
          return (
            <div key={id} className="dsh-wb-pane" style={id === current ? undefined : { display: 'none' }}>
              <pane.Component sessionId={sessionId} />
            </div>
          )
        })}
      </div>
    </div>
  )
}

/**
 * 页签条的**纯展示**输入（票 04 抽出，供 SSR 测试直接渲染生产组件）。
 *
 * 全部是值 / 回调，没有 hook、没有 DOM：`WorkbenchPanel` 传真实状态，测试传
 * 假视图就能断言「六页签名称与顺序 / role=tablist·tab / aria-selected / 终端无 ×」。
 */
export interface WorkbenchTabsViewProps {
  /** 视图列表（终端永远第一颗）。 */
  readonly views: readonly View[]
  /** 当前视图 id。 */
  readonly current: string
  /** 打开着的菜单。 */
  readonly menu: MenuKind
  /** 「＋」按钮（面板菜单锚点）。 */
  readonly paneAnchor: RefObject<HTMLButtonElement>
  /** 「▾」按钮（shell 菜单锚点）。 */
  readonly shellAnchor: RefObject<HTMLButtonElement>
  /** 终端服务可用吗（不可用时页签条右侧给提示）。 */
  readonly terminalAvailable: boolean
  /** 终端实例列表展开着吗。 */
  readonly termListOpen: boolean
  /** 面板是不是全屏。 */
  readonly maximized: boolean
  readonly selectView: (id: string) => void
  readonly closePane: (paneId: string) => void
  readonly setMenu: (kind: MenuKind) => void
  readonly togglePaneMenu: () => void
  readonly toggleShellMenu: () => void
  readonly newTerminal: () => void
  readonly toggleTermList: () => void
  readonly toggleMaximize: () => void
  readonly toggle: (next: boolean) => void
}

/**
 * 页签条（纯展示）。
 *
 * 每个页签 = 「主体按钮（icon + label） + 一颗 ×」；**终端视图没有 ×**（它是底部
 * 终端的本体，关不掉）。「＋」跟在页签后面；最右端是面板动作位（全屏 / 关闭）。
 *
 * @param props - 见 {@link WorkbenchTabsViewProps}。
 * @returns 页签条节点。
 */
export function WorkbenchTabsView({
  views,
  current,
  menu,
  paneAnchor,
  shellAnchor,
  terminalAvailable,
  termListOpen,
  maximized,
  selectView,
  closePane,
  setMenu,
  togglePaneMenu,
  toggleShellMenu,
  newTerminal,
  toggleTermList,
  toggleMaximize,
  toggle,
}: WorkbenchTabsViewProps): ReactNode {
  return (
    <>
      <div className="dsh-wb-tabs" role="tablist" aria-label={t('panel.tabs')}>
        {views.map((view) => (
          // 页签 = 一个"主体按钮 + 一颗 ×"的组合。× 必须在**页签里面**（用户要求：
          // "放到标签右边"）—— 挂在页签条右端的话，用户得先看清当前页签是谁。
          // `role="presentation"` 是因为 tablist 的直接子节点按 ARIA 应该是 tab 本身。
          <span
            key={view.id}
            role="presentation"
            data-wb-tab={view.id}
            className={view.id === current ? 'dsh-wb-tab is-active' : 'dsh-wb-tab'}
          >
            <button
              type="button"
              role="tab"
              aria-selected={view.id === current}
              title={view.label}
              className="dsh-wb-tab-main"
              onClick={() => {
                selectView(view.id)
              }}
            >
              <span className="dsh-wb-tab-icon">{view.icon}</span>
              <span className="dsh-wb-tab-label">{view.label}</span>
              {/*
                二轮票 03：**未聚焦**的窗口有后台活动时给一颗状态点（运行中 / 失败）。
                只有不是当前页签时才画 —— 聚焦即清掉「未聚焦」的强调，不建通知系统。
              */}
              {view.status !== undefined && view.id !== current ? (
                <span
                  className="dsh-wb-tab-status"
                  data-wb-tab-status={view.status}
                  aria-hidden="true"
                />
              ) : null}
            </button>
            {view.kind === 'pane' ? (
              <button
                type="button"
                className="dsh-wb-tab-close"
                title={t('tab.close')}
                aria-label={`${t('tab.close')}：${view.label}`}
                onClick={() => {
                  closePane(view.id.slice(PANE_PREFIX.length))
                }}
              >
                <IconCloseOutline16 size={12} />
              </button>
            ) : null}
          </span>
        ))}
        <button
          ref={paneAnchor}
          type="button"
          className="dsh-wb-tab-add dsh-wb-anchor"
          title={t('tab.new')}
          aria-label={t('tab.new')}
          aria-expanded={menu === 'panes'}
          aria-haspopup="menu"
          onClick={togglePaneMenu}
        >
          <IconPlusOutline16 size={14} />
        </button>
        <span className="dsh-wb-spacer" />
        {terminalAvailable ? null : <span className="dsh-wb-muted">{t('terminal.missing')}</span>}
        {/*
          右侧动作组 —— 顺序和位置照 VS Code 的面板右上角：
          `[＋|▾]`（新建终端）· 全屏 · 关闭。
          ★ `[＋|▾]` 是**终端**的动作，所以只在终端视图里出现（用户明确要求）；
            它不是"新建面板"，那颗在页签后面的 `＋` 里。
        */}
        <span className="dsh-wb-actions">
          {current === VIEW_TERMINAL ? (
            <span className="dsh-wb-split">
              <button
                type="button"
                className="dsh-wb-icon-btn"
                title={t('tab.terminal.new')}
                aria-label={t('tab.terminal.new')}
                onClick={() => {
                  setMenu('none')
                  newTerminal()
                }}
              >
                <IconPlusOutline16 size={14} />
              </button>
              <button
                ref={shellAnchor}
                type="button"
                className="dsh-wb-icon-btn is-caret dsh-wb-anchor"
                title={t('terminal.shell')}
                aria-label={t('terminal.shell')}
                aria-expanded={menu === 'shells'}
                aria-haspopup="menu"
                onClick={toggleShellMenu}
              >
                <IconChevronDownOutline16 size={12} />
              </button>
            </span>
          ) : null}
          {/*
            终端实例列表的开关。★ 只在**终端视图**里出现 —— 那块列表只属于终端
            视图，在「输出」里给一个点不动的开关是骗人。
            默认收起（见 `layout/state.ts` 的 `termList`）。
          */}
          {current === VIEW_TERMINAL ? (
            <button
              type="button"
              className="dsh-wb-icon-btn"
              title={termListOpen ? t('panel.termList.hide') : t('panel.termList.show')}
              aria-label={termListOpen ? t('panel.termList.hide') : t('panel.termList.show')}
              aria-pressed={termListOpen}
              data-wb-term-list-toggle=""
              onClick={toggleTermList}
            >
              <IconListOutline16 size={14} />
            </button>
          ) : null}
          <button
            type="button"
            className="dsh-wb-icon-btn"
            title={maximized ? t('panel.restore') : t('panel.maximize')}
            aria-label={maximized ? t('panel.restore') : t('panel.maximize')}
            aria-pressed={maximized}
            onClick={toggleMaximize}
          >
            {maximized ? <IconRestoreOutline16 size={14} /> : <IconMaximizeOutline16 size={14} />}
          </button>
          <button
            type="button"
            className="dsh-wb-icon-btn"
            title={t('panel.close')}
            aria-label={t('panel.close')}
            onClick={() => {
              toggle(false)
            }}
          >
            <IconCloseOutline16 size={14} />
          </button>
        </span>
      </div>
    </>
  )
}
