/**
 * 「Maven」工具窗（票 01/02 模块树 + 票 03 依赖树 + 票 05 工具栏收敛 +
 * 票 04 IDEA 交互 + 票 06 模块右键菜单 + devtools-ux-pass 票 02 收敛）。
 *
 * ## 信息结构
 *
 * Profiles 在顶部（整个工程都没声明 profile 时**整段不渲染**）；主体是**一棵模块树**
 * （项目根 → 模块 → 子模块），每个模块下面固定三个分组
 * Lifecycle → Plugins → Dependencies，组头只显示图标 + 名称（不带计数）。
 *
 * ## 依赖（devtools-ux-pass 票 03：两段式）
 *
 * - 展开 Dependencies：直接依赖来自 `mavenTree` 的本地 pom 解析，毫秒级渲染；
 *   同时**后台预取**该模块的 `dependency:tree`（250ms 防抖、折叠即取消），点行时
 *   通常已经命中缓存。行是 IDEA 口径的 library 图标 + `groupId:artifactId:version`
 *   一串（不做 chip、不做 scope 过滤行、不标 scope 尾巴）；
 * - 点某条直接依赖行的 chevron 才为该模块跑一次 `dependency:tree`（结果按 pom
 *   内容指纹在宿主侧落盘缓存）；多模块展开进**单一 FIFO 队列**，排队/在跑都画在
 *   用户点开的那条依赖的 chevron 位置（spinner），前一个结束自动续跑；
 * - 依赖行虚拟化（固定 22px 行高、只渲染视口 ± 缓冲）+ 模块子树 `memo`。
 *
 * ## 交互（票 04 / 06）
 *
 * - 单击模块行选中该模块；单击 chevron / 分组头折叠展开；折叠状态按 sessionId
 *   存在客户端模块级 Map，关掉页签再打开还在，Reload 也不丢；
 * - 单击 phase / 插件行只选中，双击在该模块上执行；行内 play 只在 hover /
 *   `:focus-within` 出现（键盘 Tab 到行时也可见）；
 * - 树是**单选**：选中 goal 后高亮只在 goal 行（模块行回到普通样式），
 *   不会出现「模块 + goal 两行同时高亮」；
 * - 模块行右键（或键盘 ContextMenu / Shift+F10）出四项菜单：Run Maven Build、
 *   Show Effective POM、Download Sources & Javadoc、Copy Coordinates；菜单 portal 到
 *   body + fixed 定位，不受面板滚动容器裁切，Esc / 点外部关闭、上下键移动；
 *   Show Effective POM 在右栏打开**只读 XML 页签**（`effective-pom-tab.ts`），
 *   面板里不再有 Effective POM 区块；
 * - 依赖行点 chevron 折叠子树，点行进 pom 声明行，行尾 hover 出现源码/文档下载；
 * - 工具栏只剩 Reload / Skip Tests；Skip Tests 是**工作区级持久化**开关（和
 *   profiles 存同一个 host 文件，重新打开面板/切项目都记得）。本窗**不显示任何
 *   执行状态**：Maven 执行落到构建窗（运行实例自带取消），工具窗不再有顶部
 *   提示条、行内下载、底部状态条。
 *
 * ## 键盘可达（B10 非阻塞遗留 #1/#2 收口，APG tree pattern）
 *
 * - **树容器** `role="tree"`；**行元素本身**（不是行内按钮）`role="treeitem"` +
 *   `aria-selected` + `aria-level`，可展开行再加 `aria-expanded`；
 * - **roving tabindex**：整棵树同一时刻只有一行 `tabIndex=0`（Tab 进来一次，
 *   之后用方向键在树内走），行内按钮（chevron / play / 下载）全部 `tabIndex=-1`；
 * - `ArrowUp/Down` 移焦点（**不改选中**）、`ArrowRight` 展开/进子级、
 *   `ArrowLeft` 折叠/回父级、`Home/End` 首尾、`Enter/Space` 激活；
 *   纯逻辑在 `maven-tree-nav.ts`（可脱离浏览器单测）；
 * - 焦点 ring 画在**行内容**上：treeitem 可能包着整棵子树（模块 / 分组），
 *   不能对 treeitem 本身描边，否则 ring 会框住整个子树。
 *
 * 视觉口径沿用 B7-02：22px 行高、14px/级缩进、12/11px 字号、无卡片无阴影、
 * 只用 `--dsw-*` 令牌。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  MavenDependencyNode,
  MavenDirectDependency,
  MavenModuleInfo,
  MavenProfilesView,
  MavenTree,
} from '../contract.js'
import {
  DEPENDENCY_ROW_HEIGHT,
  MAVEN_MODULE_GROUP_IDS,
  clearDependencyExpansion,
  collapseAllModules,
  collapseStateOf,
  dependencyCoordinate,
  dependencyExpansionOf,
  dependencyKey,
  dependencyLoadDecision,
  dependencyQueuePosition,
  dependencyRows,
  dependencyVersionKnown,
  expandDependencyRow,
  downloadStatus,
  expandAllModules,
  expandModule,
  groupExpanded,
  hasCollapseState,
  initialCollapseState,
  mergeDependencyRows,
  moduleCoordinate,
  moduleExpanded,
  moduleGroupKey,
  moduleGroups,
  moduleTree,
  phaseRows,
  pluginRows,
  profileRows,
  repositoryRows,
  profilesSectionVisible,
  saveCollapseState,
  toggleDependencyExpansion,
  toggleGroupCollapse,
  toggleModuleCollapse,
  visibleDependencyWindow,
  type DependencyLoadDecision,
  type DependencyQueue,
  type DependencyWindow,
  type DownloadStatus,
  type MavenCollapseState,
  type MavenModuleGroupId,
  type MavenModuleGroupRow,
  type MavenModuleTreeNode,
} from './maven-view.js'
import {
  treeBranchTarget,
  treeRovingKey,
  treeRowKey,
  treeRowKeyParts,
  treeStepKey,
  type TreeNavItem,
} from './maven-tree-nav.js'
import { executeMavenSelection, setMavenSelection } from './maven-action.js'
import { effectivePomTabAvailable, openEffectivePomTab } from './effective-pom-tab.js'
import { EMPTY_DEPS_ENTRY, createDependencyLoader, type DepsEntry } from './dependency-loader.js'
import { backgroundTasks } from './background.js'
import { mavenClient } from './remote.js'
import { installMavenPaneStyles } from './styles.js'
import { t, tShared, type LangJavaLocaleKey } from './locale/index.js'
import {
  IconCheckOutlineMedium,
  IconChevronRightOutlineRegular,
  IconDownloadOutlineMedium,
  IconLoadingOutlineRegular,
  IconPlayOutlineRegular,
  IconRefreshOutlineMedium,
  IconSettingsOutlineRegular,
  IconWarningOutlineMedium,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { IconCollapseAll, IconDoc, IconExpandAll, IconMaven, IconSkipTests } from './icons.js'
import {
  IconIdeaLibrary,
  IconIdeaLibraryFolder,
  IconIdeaMavenPlugin,
  IconIdeaMavenPluginGoal,
  IconIdeaMavenProfiles,
  IconIdeaTaskGroup,
} from './icons-idea.js'
import { openProjectConfigAt, projectConfigOpenAvailable } from './project-config-open.js'

/**
 * 「点击依赖跳 pom」用的文件导航能力（由 client apply 从 `devtoolsFilesNav` 注入；
 * 票 03 的依赖行接回时消费；没装 files 时为 undefined，按钮降级为提示）。
 */
let filesNavLookup:
  | (() => { readonly openAt: (sessionId: string, path: string, line: number) => void } | undefined)
  | undefined

/**
 * 安装/卸载文件导航能力（index.tsx 调用；传 getter 而不是快照 —— files 插件的
 * `provide` 时机可能晚于本插件 apply）。
 * @param next - getter。
 */
export function installFilesNav(next: typeof filesNavLookup): void {
  filesNavLookup = next
}

/** 面板 props（开发面板会话级子槽注入 `sessionId`）。 */
export interface MavenPaneProps {
  /** 目标会话（Remote 调用拿它换工作区作用域）。 */
  readonly sessionId: string
}

/** 三个分组头的标题 key（固定顺序；不新增 locale key）。 */
const GROUP_TITLE_KEYS: Record<MavenModuleGroupId, LangJavaLocaleKey> = {
  lifecycle: 'maven.section.lifecycle',
  plugins: 'maven.section.plugins',
  repositories: 'maven.section.repositories',
  dependencies: 'maven.section.dependencies',
}

/**
 * 树行缩进：14px/级（level 是 1-based 的树层级）。
 * @param level - 树层级（模块根 = 1）。
 * @returns 左内边距（px）。
 */
function treeIndent(level: number): number {
  return 12 + Math.max(0, level - 1) * 19
}

/**
 * 一行的 roving tabindex：整棵树同一时刻只有焦点行是 0，其余 -1。
 * @param key - 行 key。
 * @param activeKey - 当前 roving 行。
 * @returns tabIndex。
 */
function rovingTabIndex(key: string, activeKey: string | undefined): 0 | -1 {
  return key === activeKey ? 0 : -1
}

/**
 * 把**已经渲染出来的**树读成键盘导航用的扁平行（视觉顺序 = DOM 顺序）。
 *
 * 为什么读 DOM 而不是重新从 state 推：模块 / 分组 / phase·插件 / 依赖四类行、
 * 折叠、依赖虚拟化各有各的可见性规则，重新推一遍等于把渲染逻辑抄一份；DOM 里
 * 「存在的行」天然就是「当前可见的行」（折叠的子树是条件渲染，不渲染）。
 * @param root - 树容器（`role="tree"`）。
 * @returns 行列表。
 */
function treeNavItemsOf(root: HTMLElement): readonly TreeNavItem[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-tree-key]')).map((element) => {
    const expanded = element.getAttribute('aria-expanded')
    return {
      key: element.dataset.treeKey ?? '',
      level: Number(element.getAttribute('aria-level') ?? '1'),
      hasChildren: expanded !== null,
      expanded: expanded === 'true',
    }
  })
}

/**
 * 一个模块的依赖展示决策（**纯函数**：缓存 / 在跑 / 排队 / 只有直接依赖）。
 * @param entry - 该模块的依赖条目（`dependency-loader` 给的快照）。
 * @param queue - 全局 FIFO 队列。
 * @param dir - 模块目录。
 * @returns 决策（渲染路径不会出现 `needs-tree`）。
 */
function dependencyDecisionOf(
  entry: DepsEntry,
  queue: DependencyQueue,
  dir: string,
): DependencyLoadDecision {
  return dependencyLoadDecision({
    treeLoaded: entry.kind === 'ready',
    loading: queue.running === dir,
    queued: queue.pending,
    dir,
    requested: false,
  })
}

/** 一个模块从父链继承到的坐标字段（票 06 Copy Coordinates）。 */
interface InheritedCoordinate {
  readonly groupId?: string
  readonly version?: string
}

/** 模块右键菜单的一项（面板内自绘；不引入新客户端种子模块依赖）。 */
interface ModuleMenuItem {
  readonly id: 'run' | 'effective' | 'download' | 'copy'
  readonly label: string
  /** 悬停提示（Run 显示目标、Copy 显示坐标）。 */
  readonly hint?: string
  readonly onSelect: () => void
}

/** 模块右键菜单的锚点（视口坐标）。 */
interface MenuAnchor {
  readonly x: number
  readonly y: number
}

/**
 * 模块右键菜单（票 06）：portal 到 body + fixed 定位，不受面板滚动容器裁切；
 * 上下键移动、Enter 触发、Esc / 点外部关闭。
 * @param props - 锚点 / 菜单项 / 关闭回调。
 * @returns 菜单（SSR 时 null）。
 */
function ModuleContextMenu({
  anchor,
  items,
  onClose,
}: {
  readonly anchor: MenuAnchor
  readonly items: readonly ModuleMenuItem[]
  readonly onClose: () => void
}): ReactNode {
  const menuRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [position, setPosition] = useState<MenuAnchor | undefined>(undefined)

  // 先量菜单再夹取到视口内：贴右边 / 底部时往左 / 上翻，不会被窗口裁掉。
  useLayoutEffect(() => {
    const element = menuRef.current
    if (element === null) return
    const rect = element.getBoundingClientRect()
    const margin = 4
    const left = Math.max(margin, Math.min(anchor.x, window.innerWidth - rect.width - margin))
    const top = Math.max(margin, Math.min(anchor.y, window.innerHeight - rect.height - margin))
    setPosition({ x: left, y: top })
  }, [anchor.x, anchor.y])

  // 打开后焦点进第一项；点菜单外 / Esc 关闭（监听 document，焦点丢了也能关）。
  useEffect(() => {
    itemRefs.current[0]?.focus()
    /**
     * 点外部关闭。
     * @param event - pointerdown。
     */
    const onPointerDown = (event: PointerEvent): void => {
      if (menuRef.current?.contains(event.target as Node) === true) return
      onClose()
    }
    /**
     * Esc 关闭。
     * @param event - keydown。
     */
    const onDocumentKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onDocumentKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onDocumentKeyDown)
    }
  }, [onClose])

  /**
   * 移动焦点到第 index 项（循环）。
   * @param index - 目标索引。
   */
  const focusItem = (index: number): void => {
    if (items.length === 0) return
    const next = ((index % items.length) + items.length) % items.length
    setActiveIndex(next)
    itemRefs.current[next]?.focus()
  }

  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={menuRef}
      className="dsh-maven-menu"
      role="menu"
      aria-label={t('maven.title')}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          focusItem(activeIndex + 1)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          focusItem(activeIndex - 1)
          return
        }
        if (event.key === 'Home') {
          event.preventDefault()
          focusItem(0)
          return
        }
        if (event.key === 'End') {
          event.preventDefault()
          focusItem(items.length - 1)
          return
        }
        if (event.key === 'Tab') {
          // 菜单打开时 Tab 不该跑出菜单：关掉并把焦点还给模块行。
          event.preventDefault()
          onClose()
        }
      }}
      style={{
        left: `${String(position?.x ?? anchor.x)}px`,
        top: `${String(position?.y ?? anchor.y)}px`,
        visibility: position === undefined ? 'hidden' : 'visible',
      }}
    >
      {items.map((item, index) => (
        <button
          key={item.id}
          ref={(element) => {
            itemRefs.current[index] = element
          }}
          type="button"
          role="menuitem"
          tabIndex={index === activeIndex ? 0 : -1}
          className="dsh-maven-menu-item"
          title={item.hint}
          onFocus={() => setActiveIndex(index)}
          onClick={() => {
            onClose()
            item.onSelect()
          }}
        >
          {item.label}
        </button>
      ))}
    </div>,
    document.body,
  )
}

/**
 * 分组图标（平台 primitives；票 07 的语义化图标口径）。
 * @param group - 分组 id。
 * @returns 图标。
 */
function groupIcon(group: MavenModuleGroupId): ReactNode {
  switch (group) {
    case 'lifecycle':
    case 'plugins':
      return <IconIdeaTaskGroup size={16} />
    case 'repositories':
      return <IconIdeaMavenProfiles size={16} />
    case 'dependencies':
      return <IconIdeaLibraryFolder size={16} />
  }
}

/**
 * 图标动作按钮（24×24；icon-only 必须有 aria-label/title）。
 * @param props - 动作。
 * @returns button。
 */
function IconAction({
  icon,
  label,
  onClick,
  disabled = false,
  pressed,
  danger = false,
  tabIndex,
}: {
  readonly icon: ReactNode
  readonly label: string
  readonly onClick: () => void
  readonly disabled?: boolean
  readonly pressed?: boolean
  readonly danger?: boolean
  /**
   * Tab 序列里的位置。树行内的动作按钮一律传 -1：整棵树的 Tab 入口只有一条
   * （roving tabindex 的行元素），行内动作由行内键盘操作触达；不传 = 保持
   * 浏览器默认（工具栏这种独立按钮仍要能 Tab 到）。
   */
  readonly tabIndex?: number
}): ReactNode {
  return (
    <button
      type="button"
      className={`dsh-maven-icon-btn${pressed === true ? ' is-active' : ''}${danger ? ' is-danger' : ''}`}
      aria-label={label}
      title={label}
      disabled={disabled}
      {...(tabIndex === undefined ? {} : { tabIndex })}
      {...(pressed === undefined ? {} : { 'aria-pressed': pressed })}
      onClick={onClick}
    >
      {icon}
    </button>
  )
}

/** 一段（IDEA 式：chevron + 标题 + 计数，可折叠；Profiles / 执行记录等仍在用）。 */
function Section({
  id,
  title,
  icon,
  count,
  open,
  onToggle,
  children,
}: {
  readonly id: string
  readonly title: string
  /** 标题前的图标（Profiles 用 IDEA 的 mavenProfiles 字形）。 */
  readonly icon?: ReactNode
  readonly count?: number
  readonly open: boolean
  readonly onToggle: (id: string) => void
  readonly children: ReactNode
}): ReactNode {
  return (
    <section className="dsh-maven-section">
      <button
        type="button"
        className="dsh-maven-section-head"
        aria-expanded={open}
        aria-controls={`mvn-${id}`}
        onClick={() => onToggle(id)}
      >
        <span className={`dsh-maven-chevron${open ? ' is-open' : ''}`} aria-hidden="true">
          <IconChevronRightOutlineRegular size={16} />
        </span>
        {icon === undefined ? null : (
          <span className="dsh-maven-section-icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="dsh-maven-section-title">{title}</span>
        {count === undefined || count <= 0 ? null : <span className="dsh-maven-count">{count}</span>}
      </button>
      {open ? (
        <div className="dsh-maven-section-body" id={`mvn-${id}`}>
          {children}
        </div>
      ) : null}
    </section>
  )
}

/** 一个分组的渲染输入。 */
interface ModuleGroupProps {
  readonly module: MavenModuleInfo
  readonly moduleDir: string
  /** 所属模块的树深度（分组在它下面一层）。 */
  readonly depth: number
  /** roving tabindex 的当前行 key（整棵树只有一个 0）。 */
  readonly activeKey: string | undefined
  readonly group: MavenModuleGroupRow
  readonly current: boolean
  readonly selectedGoal: string | undefined
  readonly lifecycle: readonly string[]
  readonly expanded: boolean
  /** Skip Tests：Lifecycle 的 `test` 行弱化（不隐藏）。 */
  readonly skipTests: boolean
  /** 本模块的**直接依赖**（本地 pom 解析；票 03 两段式的第一段）。 */
  readonly direct: readonly MavenDirectDependency[]
  /** 本模块依赖树的已加载状态（两段式的第二段结果）。 */
  readonly depsEntry: DepsEntry
  /** 本模块的依赖展示决策（缓存 / 在跑 / 排队 / 只有直接依赖）。 */
  readonly decision: DependencyLoadDecision
  /** 本模块已展开的依赖行 key（不在集合里 = 折叠）。 */
  readonly expandedDeps: ReadonlySet<string>
  /** 依赖行的源码/文档下载状态（key = g:a:v:kind）。 */
  readonly downloads: Readonly<Record<string, DownloadStatus>>
  readonly onToggle: () => void
  readonly onSelectGoal: (dir: string, goal: string) => void
  readonly onRunGoal: (dir: string, goal: string) => void
  /** 展开某条直接依赖（或重试失败）：给这个模块排队一次 `dependency:tree`。 */
  readonly onRequestTree: () => void
  /** 折叠/展开依赖行；树还没加载时等同「加载传递依赖」（chevron / 方向键同一入口）。 */
  readonly onToggleDep: (key: string) => void
  readonly onJumpDependency: (node: MavenDependencyNode) => void
  readonly onDownloadDependency: (node: MavenDependencyNode, kind: 'sources' | 'javadoc') => void
}

/**
 * 依赖分组体（devtools-ux-pass 票 03）。
 *
 * **两段式**：
 * 1. 直接依赖来自本地 pom（`mavenTree` 就带回来了）—— 展开分组立即渲染；
 *    展开分组还会在后台预取该模块的 `dependency:tree`（250ms 防抖，折叠取消）；
 * 2. 点任意直接依赖行的 chevron → 该模块进 FIFO 队列（若预取已命中就秒开），
 *    传递依赖合并进来（排队 / 在跑的状态画在这一行的 chevron 位置，不插说明行；
 *    前一个结束自动续跑）。
 *
 * 渲染侧还要扛住 400 条依赖：固定行高（{@link DEPENDENCY_ROW_HEIGHT}）+ 只渲染
 * 视口 ± 缓冲（{@link visibleDependencyWindow}）。折叠 / 行内 Sources·Javadoc
 * 状态 / omitted 弱化 / 点行跳 pom 全部保持既有语义；冲突行用警告图标标出。
 * @param props - 见 {@link ModuleGroupProps}。
 * @returns 分组内容。
 */
function DependencyGroupBody(props: ModuleGroupProps): ReactNode {
  const level = props.depth + 3
  const indent = treeIndent(level)
  const treeLoaded = props.depsEntry.kind === 'ready'

  // 合并两段数据：只有直接依赖时是第一批行；树回来后按 Maven 的最终答案标 direct。
  const nodes = mergeDependencyRows({
    direct: props.direct,
    ...(props.depsEntry.kind === 'ready' ? { tree: props.depsEntry.tree } : {}),
  })
  // `dependency:tree` 的第一行是模块自身（depth 0）；工具窗已有模块行，不再重复。
  const filtered = nodes.filter((node) => node.depth > 0)
  const rows = dependencyRows(filtered, props.expandedDeps, { treeLoaded })

  // ── 虚拟化：固定行高，只渲染视口 ± 缓冲 ──
  const listRef = useRef<HTMLDivElement>(null)
  const [range, setRange] = useState<DependencyWindow>({ start: 0, end: rows.length })
  const measure = useCallback((): void => {
    const list = listRef.current
    if (list === null) return
    const scroller = list.closest('.dsh-maven-scroll')
    const scrollerElement = scroller instanceof HTMLElement ? scroller : null
    if (scrollerElement === null) {
      setRange((previous) =>
        previous.start === 0 && previous.end === rows.length ? previous : { start: 0, end: rows.length },
      )
      return
    }
    const listRect = list.getBoundingClientRect()
    const scrollRect = scrollerElement.getBoundingClientRect()
    // 列表被滚动容器裁掉的上沿 = 已经滚过多少像素；视口高度 = 两个矩形的交集。
    const scrollTop = Math.max(0, scrollRect.top - listRect.top)
    const viewportTop = Math.max(listRect.top, scrollRect.top)
    const viewportBottom = Math.min(listRect.bottom, scrollRect.bottom)
    const next = visibleDependencyWindow({
      total: rows.length,
      scrollTop,
      viewportHeight: Math.max(0, viewportBottom - viewportTop),
    })
    setRange((previous) =>
      previous.start === next.start && previous.end === next.end ? previous : next,
    )
  }, [rows.length])
  useLayoutEffect(() => {
    measure()
    const list = listRef.current
    const scroller = list?.closest('.dsh-maven-scroll')
    const scrollerElement = scroller instanceof HTMLElement ? scroller : null
    scrollerElement?.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    return () => {
      scrollerElement?.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
    }
  }, [measure])

  const visibleStart = Math.min(range.start, rows.length)
  const visibleEnd = Math.min(range.end, rows.length)
  const decision = props.decision
  const errorVisible = props.depsEntry.kind === 'error' && decision.kind === 'direct'
  // 加载中/排队中不再往树里插说明行（会挤动下面的依赖行）：状态画在用户点开的那条
  // 依赖的 chevron 位置（spinner），行本身不跳。
  const branchBusy = decision.kind === 'loading' || decision.kind === 'queued'
  const busyLabel =
    decision.kind === 'queued'
      ? t('maven.deps.queued', { p1: decision.position })
      : t('maven.loadingDeps')

  return (
    <>
      {errorVisible ? (
        <>
          <p className="dsh-maven-note is-error" style={{ paddingLeft: `${String(indent)}px` }}>
            {props.depsEntry.kind === 'error' ? props.depsEntry.message : ''}
          </p>
          <button
            type="button"
            className="dsh-maven-link dsh-maven-dep-load"
            style={{ marginLeft: `${String(indent)}px` }}
            onClick={props.onRequestTree}
          >
            {t('maven.loadDeps')}
          </button>
        </>
      ) : null}
      {rows.length === 0 ? (
        <p className="dsh-maven-note" style={{ paddingLeft: `${String(indent)}px` }}>
          {t('maven.noDependencies')}
        </p>
      ) : (
        <div
          className="dsh-maven-dep-list"
          ref={listRef}
          style={{ height: `${String(rows.length * DEPENDENCY_ROW_HEIGHT)}px` }}
        >
          {rows.slice(visibleStart, visibleEnd).map((row, offset) => {
            const index = visibleStart + offset
            const node = row.node
            const key = dependencyKey(node)
            // 未解析的版本（空串 / `${...}`）不能拿来下载，也不显示下载按钮。
            const downloadable = dependencyVersionKnown(node)
            const sourceStatus = downloadable ? props.downloads[`${key}:sources`] : undefined
            const javadocStatus = downloadable ? props.downloads[`${key}:javadoc`] : undefined
            const rowLevel = level + row.depth
            // 树还没加载时，直接依赖行的 chevron 是「第二段加载」的入口，不是折叠。
            const pendingTree = !treeLoaded && node.direct === true
            const open = !row.collapsed
            // 用户点开的这条直接依赖正在等 dependency:tree 回来：chevron 位换成 spinner。
            const loadingRow = pendingTree && branchBusy && props.expandedDeps.has(row.key)
            // 行元素自己就是 treeitem（B10 遗留 #2：不能把 treeitem 挂在行内 button 上）。
            const treeKey = treeRowKey('dep', props.moduleDir, row.key)
            const coordinate = dependencyCoordinate(node)
            // 可读名 / tooltip：坐标 + Maven 的括号注释（scope 不再显示成尾巴）。
            const title = node.note === undefined ? coordinate : `${coordinate} — ${node.note}`
            return (
              <div
                className={`dsh-maven-row dsh-maven-row--dep${node.omitted === true ? ' is-omitted' : ''}`}
                key={row.key}
                role="treeitem"
                aria-level={rowLevel}
                aria-expanded={row.hasChildren ? open : undefined}
                aria-selected={false}
                aria-label={coordinate}
                data-tree-key={treeKey}
                tabIndex={rovingTabIndex(treeKey, props.activeKey)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  props.onJumpDependency(node)
                }}
                style={{
                  top: `${String(index * DEPENDENCY_ROW_HEIGHT)}px`,
                  paddingLeft: `${String(treeIndent(rowLevel))}px`,
                }}
              >
                {loadingRow ? (
                  <span
                    className="dsh-maven-dep-spinner"
                    role="status"
                    aria-label={busyLabel}
                    title={busyLabel}
                  >
                    <IconLoadingOutlineRegular size={12} />
                  </span>
                ) : row.hasChildren ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    className={`dsh-maven-tree-chevron${open ? ' is-open' : ''}`}
                    aria-label={
                      pendingTree
                        ? `${t('maven.loadDeps')}: ${node.artifactId}`
                        : `${row.collapsed ? tShared('expand') : tShared('collapse')} ${node.artifactId}`
                    }
                    onClick={() => props.onToggleDep(row.key)}
                  >
                    <IconChevronRightOutlineRegular size={16} />
                  </button>
                ) : (
                  <span className="dsh-maven-dep-spacer" aria-hidden="true" />
                )}
                {/* IDEA 口径：每条依赖前面一个 library 图标，坐标一整串（不拆 chip / scope 尾巴）。 */}
                <span className="dsh-maven-row-icon dsh-maven-dep-icon" aria-hidden="true">
                  <IconIdeaLibrary size={16} />
                </span>
                <button
                  type="button"
                  tabIndex={-1}
                  className="dsh-maven-row-main"
                  title={title}
                  onClick={() => props.onJumpDependency(node)}
                >
                  <span className="dsh-maven-row-label">{coordinate}</span>
                </button>
                {node.conflict === true ? (
                  <span
                    className="dsh-maven-row-status is-error"
                    title={t('maven.chip.conflict')}
                    aria-label={t('maven.chip.conflict')}
                  >
                    <IconWarningOutlineMedium size={12} />
                  </span>
                ) : null}
                {downloadable ? (
                  <span className="dsh-maven-row-actions">
                    <IconAction
                      icon={<IconDownloadOutlineMedium size={14} />}
                      label={`${t('maven.download.sources')}: ${node.artifactId}`}
                      disabled={sourceStatus?.kind === 'loading'}
                      tabIndex={-1}
                      onClick={() => props.onDownloadDependency(node, 'sources')}
                    />
                    <IconAction
                      icon={<IconDoc size={14} />}
                      label={`${t('maven.download.javadoc')}: ${node.artifactId}`}
                      disabled={javadocStatus?.kind === 'loading'}
                      tabIndex={-1}
                      onClick={() => props.onDownloadDependency(node, 'javadoc')}
                    />
                  </span>
                ) : null}
                {sourceStatus?.kind === 'loading' ? (
                  <span className="dsh-maven-chip is-muted">{t('maven.download.loading')}</span>
                ) : null}
                {sourceStatus?.kind === 'done' ? (
                  <span
                    className="dsh-maven-row-status is-ok"
                    title={t('maven.download.done')}
                    aria-label={t('maven.download.done')}
                  >
                    <IconCheckOutlineMedium size={12} />
                  </span>
                ) : null}
                {sourceStatus?.kind === 'error' ? (
                  <span
                    className="dsh-maven-row-status is-error"
                    title={t('maven.download.failed', { p1: sourceStatus.message })}
                    aria-label={t('maven.download.failed', { p1: sourceStatus.message })}
                  >
                    <IconWarningOutlineMedium size={12} />
                  </span>
                ) : null}
                {javadocStatus?.kind === 'loading' ? (
                  <span className="dsh-maven-chip is-muted">{t('maven.download.loading')}</span>
                ) : null}
                {javadocStatus?.kind === 'done' ? (
                  <span
                    className="dsh-maven-row-status is-ok"
                    title={t('maven.download.done')}
                    aria-label={t('maven.download.done')}
                  >
                    <IconCheckOutlineMedium size={12} />
                  </span>
                ) : null}
                {javadocStatus?.kind === 'error' ? (
                  <span
                    className="dsh-maven-row-status is-error"
                    title={t('maven.download.failed', { p1: javadocStatus.message })}
                    aria-label={t('maven.download.failed', { p1: javadocStatus.message })}
                  >
                    <IconWarningOutlineMedium size={12} />
                  </span>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}

/**
 * 分组体（空分组给提示；Lifecycle / Plugins / Dependencies 三类行）。
 * @param props - 见 {@link ModuleGroupProps}。
 * @returns 分组内容。
 */
function ModuleGroupBody(props: ModuleGroupProps): ReactNode {
  if (props.group.id === 'dependencies') return <DependencyGroupBody {...props} />
  const level = props.depth + 3
  const indent = treeIndent(level)
  // 组头不产出计数（devtools-ux-pass 票 02），空态按数据源判断；空分组仍保留。
  const empty =
    props.group.id === 'lifecycle'
      ? props.lifecycle.length === 0
      : props.group.id === 'repositories'
        ? props.module.repositories.length === 0
        : props.module.plugins.length === 0
  if (empty) {
    return (
      <p className="dsh-maven-tree-empty" style={{ paddingLeft: `${String(indent)}px` }}>
        {tShared('none')}
      </p>
    )
  }
  if (props.group.id === 'lifecycle') {
    return phaseRows(props.lifecycle, props.current ? props.selectedGoal : undefined, {
      skipTests: props.skipTests,
    }).map((row) => {
      const treeKey = treeRowKey('goal', props.moduleDir, row.id)
      return (
        <div
          className={`dsh-maven-row dsh-maven-row--goal${row.selected ? ' is-selected' : ''}${row.muted === true ? ' is-muted' : ''}`}
          key={row.id}
          role="treeitem"
          aria-level={level}
          aria-selected={row.selected}
          aria-label={row.label}
          data-tree-key={treeKey}
          tabIndex={rovingTabIndex(treeKey, props.activeKey)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            props.onSelectGoal(props.moduleDir, row.id)
          }}
          style={{ paddingLeft: `${String(indent)}px` }}
          title={row.muted === true ? t('maven.skipTestsHint') : undefined}
        >
          <span className="dsh-maven-chevron-spacer" aria-hidden="true" />
          <button
            type="button"
            tabIndex={-1}
            className="dsh-maven-row-main"
            onClick={() => props.onSelectGoal(props.moduleDir, row.id)}
            onDoubleClick={() => props.onRunGoal(props.moduleDir, row.id)}
          >
            <span className="dsh-maven-row-icon" aria-hidden="true">
              <IconSettingsOutlineRegular size={16} />
            </span>
            <span className="dsh-maven-row-label">{row.label}</span>
          </button>
          {/* 票 04：play 只在 hover / 行内键盘聚焦时出现（缺省透明，不是常驻按钮墙）。 */}
          <span className="dsh-maven-row-actions">
            <IconAction
              icon={<IconPlayOutlineRegular size={14} />}
              label={`${t('maven.execute')} ${row.label}`}
              tabIndex={-1}
              onClick={() => props.onRunGoal(props.moduleDir, row.id)}
            />
          </span>
        </div>
      )
    })
  }
  if (props.group.id === 'repositories') {
    return repositoryRows(props.module.repositories).map((row, index) => {
      const treeKey = treeRowKey('repository', props.moduleDir, `${row.id}:${String(index)}`)
      return (
        <div
          className="dsh-maven-row dsh-maven-row--goal"
          key={treeKey}
          role="treeitem"
          aria-level={level}
          aria-selected={false}
          aria-label={row.id}
          data-tree-key={treeKey}
          tabIndex={rovingTabIndex(treeKey, props.activeKey)}
          style={{ paddingLeft: `${String(indent)}px` }}
          title={row.url}
        >
          <span className="dsh-maven-chevron-spacer" aria-hidden="true" />
          <span className="dsh-maven-row-main">
            <span className="dsh-maven-row-icon" aria-hidden="true">
              <IconIdeaMavenPluginGoal size={16} />
            </span>
            <span className="dsh-maven-row-label">{row.id}</span>
            {row.url === '' ? null : <span className="dsh-maven-chip is-muted">{row.url}</span>}
          </span>
        </div>
      )
    })
  }
  // 插件行本轮是叶子（宿主没有 goal 列表，不做可展开的假节点）。
  return pluginRows(props.module.plugins, props.current ? props.selectedGoal : undefined).map((row) => {
    const treeKey = treeRowKey('plugin', props.moduleDir, row.id)
    return (
      <div
        className={`dsh-maven-row dsh-maven-row--goal${row.selected ? ' is-selected' : ''}`}
        key={row.id}
        role="treeitem"
        aria-level={level}
        aria-selected={row.selected}
        aria-label={row.label}
        data-tree-key={treeKey}
        tabIndex={rovingTabIndex(treeKey, props.activeKey)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          props.onSelectGoal(props.moduleDir, row.id)
        }}
        style={{ paddingLeft: `${String(indent)}px` }}
      >
        <span className="dsh-maven-chevron-spacer" aria-hidden="true" />
        <button
          type="button"
          tabIndex={-1}
          className="dsh-maven-row-main"
          title={row.id}
          onClick={() => props.onSelectGoal(props.moduleDir, row.id)}
          onDoubleClick={() => props.onRunGoal(props.moduleDir, row.id)}
        >
          <span className="dsh-maven-row-icon" aria-hidden="true">
            <IconIdeaMavenPlugin size={16} />
          </span>
          <span className="dsh-maven-row-label">{row.label}</span>
          {row.meta === undefined ? null : <span className="dsh-maven-chip is-muted">{row.meta}</span>}
        </button>
        <span className="dsh-maven-row-actions">
          <IconAction
            icon={<IconPlayOutlineRegular size={14} />}
            label={`${t('maven.execute')} ${row.label}`}
            tabIndex={-1}
            onClick={() => props.onRunGoal(props.moduleDir, row.id)}
          />
        </span>
      </div>
    )
  })
}

/**
 * 一个分组（分组头 + 可折叠内容）。
 * @param props - 见 {@link ModuleGroupProps}。
 * @returns 分组节点。
 */
function ModuleGroupView(props: ModuleGroupProps): ReactNode {
  const level = props.depth + 2
  const treeKey = treeRowKey('group', props.moduleDir, props.group.id)
  const title = t(GROUP_TITLE_KEYS[props.group.id])
  return (
    <div
      className="dsh-maven-tree-node"
      role="treeitem"
      aria-level={level}
      aria-expanded={props.expanded}
      aria-selected={false}
      aria-label={title}
      data-tree-key={treeKey}
      tabIndex={rovingTabIndex(treeKey, props.activeKey)}
      onKeyDown={(event) => {
        // APG：父行 Enter/Space 展开/折叠（视觉上整行可点，和单击同一个行为）。
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        props.onToggle()
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        className="dsh-maven-group-row"
        style={{ paddingLeft: `${String(treeIndent(level))}px` }}
        onClick={props.onToggle}
      >
        <span className={`dsh-maven-chevron${props.expanded ? ' is-open' : ''}`} aria-hidden="true">
          <IconChevronRightOutlineRegular size={16} />
        </span>
        <span className="dsh-maven-row-icon" aria-hidden="true">
          {groupIcon(props.group.id)}
        </span>
        <span className="dsh-maven-group-title">{t(GROUP_TITLE_KEYS[props.group.id])}</span>
      </button>
      {props.expanded ? (
        <div role="group" className="dsh-maven-tree-children">
          <ModuleGroupBody {...props} />
        </div>
      ) : null}
    </div>
  )
}

/** 一个模块节点的渲染输入。 */
interface ModuleTreeNodeProps {
  readonly node: MavenModuleTreeNode
  readonly selectedDir: string
  readonly selectedGoal: string | undefined
  readonly lifecycle: readonly string[]
  readonly skipTests: boolean
  /** roving tabindex 的当前行 key（整棵树只有一个 0；模块子树共用）。 */
  readonly activeKey: string | undefined
  /** 父链继承到的 groupId / version（票 06 Copy Coordinates 用）。 */
  readonly inherited: InheritedCoordinate
  readonly deps: Readonly<Record<string, DepsEntry>>
  /** 依赖树的全局 FIFO 队列（票 03：每模块一个任务、同一时刻一个在跑）。 */
  readonly depQueue: DependencyQueue
  readonly downloads: Readonly<Record<string, DownloadStatus>>
  readonly collapse: MavenCollapseState
  readonly onSelectModule: (dir: string) => void
  readonly onToggleModule: (dir: string) => void
  readonly onToggleGroup: (dir: string, group: MavenModuleGroupId) => void
  readonly onSelectGoal: (dir: string, goal: string) => void
  readonly onRunGoal: (dir: string, goal: string) => void
  /** 展开直接依赖 / 重试：给该模块排队一次 `dependency:tree`（票 03）。 */
  readonly onRequestTree: (dir: string) => void
  readonly onToggleDep: (dir: string, key: string) => void
  readonly onJumpDependency: (dir: string, node: MavenDependencyNode) => void
  readonly onDownloadDependency: (dir: string, node: MavenDependencyNode, kind: 'sources' | 'javadoc') => void
  readonly onModuleMenu: (
    dir: string,
    coordinate: string,
    x: number,
    y: number,
    anchor: HTMLElement | undefined,
  ) => void
}

/**
 * 模块节点（模块行 → 三个分组 → 子模块，递归）。
 * @param props - 见 {@link ModuleTreeNodeProps}。
 * @returns 树节点。
 */
function ModuleTreeNodeViewImpl(props: ModuleTreeNodeProps): ReactNode {
  const { node } = props
  const level = node.depth + 1
  const expanded = moduleExpanded(props.collapse, node.dir)
  const current = props.selectedDir === node.dir
  /**
   * 树的选中是**单选**（IDEA 口径）：选中某个 goal 后，高亮落在 goal 行上，
   * 模块行退回普通样式 —— 否则模块 + goal 两行同时高亮，看起来像多选。
   */
  const selected = current && props.selectedGoal === undefined
  const depsEntry = props.deps[node.dir] ?? EMPTY_DEPS_ENTRY
  const decision = dependencyDecisionOf(depsEntry, props.depQueue, node.dir)
  const groupId = node.module.groupId ?? props.inherited.groupId
  const version = node.module.version ?? props.inherited.version
  const inherited: InheritedCoordinate = {
    ...(groupId === undefined ? {} : { groupId }),
    ...(version === undefined ? {} : { version }),
  }
  const coordinate = moduleCoordinate(node.module, node.dir, inherited)
  /** 本行的 roving key（`module\u0000<dir>`）；整棵树同一时刻只有一行是 tabIndex 0。 */
  const treeKey = treeRowKey('module', node.dir)
  /**
   * 从一行打开右键菜单（右键 / 键盘 ContextMenu / Shift+F10）。
   * @param x - 视口 x。
   * @param y - 视口 y。
   * @param anchor - 关闭后回焦的元素。
   */
  const openMenu = (x: number, y: number, anchor: HTMLElement | undefined): void => {
    props.onModuleMenu(node.dir, coordinate, x, y, anchor)
  }
  return (
    <div
      className="dsh-maven-tree-node"
      role="treeitem"
      aria-level={level}
      aria-expanded={expanded}
      aria-selected={selected}
      // 行的可读名：treeitem 包着整棵子树，靠内容算出来的名字会把分组/阶段全读一遍。
      aria-label={node.label}
      aria-haspopup="menu"
      data-tree-key={treeKey}
      tabIndex={rovingTabIndex(treeKey, props.activeKey)}
      onKeyDown={(event) => {
        // APG：Enter/Space 激活选中（只改选中，不展开）；右键菜单键仍在本行走。
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          props.onSelectModule(node.dir)
          return
        }
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        openMenu(rect.left, rect.bottom + 2, event.currentTarget)
      }}
    >
      <div
        className={`dsh-maven-row dsh-maven-row--module${selected ? ' is-selected' : ''}`}
        style={{ paddingLeft: `${String(treeIndent(level))}px` }}
        onContextMenu={(event) => {
          // 模块行右键出四项菜单；不让浏览器抢走成原生菜单。
          event.preventDefault()
          event.stopPropagation()
          openMenu(
            event.clientX,
            event.clientY,
            event.currentTarget.querySelector<HTMLElement>('.dsh-maven-row-main') ?? undefined,
          )
        }}
      >
        <button
          type="button"
          tabIndex={-1}
          className={`dsh-maven-tree-chevron${expanded ? ' is-open' : ''}`}
          aria-label={`${expanded ? tShared('collapse') : tShared('expand')} ${node.label}`}
          onClick={() => props.onToggleModule(node.dir)}
        >
          <IconChevronRightOutlineRegular size={16} />
        </button>
        <button
          type="button"
          tabIndex={-1}
          className="dsh-maven-row-main"
          title={node.title}
          onClick={() => props.onSelectModule(node.dir)}
        >
          <span className="dsh-maven-row-icon" aria-hidden="true">
            <IconMaven size={16} />
          </span>
          <span className="dsh-maven-row-label">{node.label}</span>
        </button>
        {/* 模块行不再有 hover 动作：源码下载等入口都在右键菜单（票 06）。 */}
      </div>
      {expanded ? (
        <div role="group" className="dsh-maven-tree-children">
          {moduleGroups().map((group) => (
            <ModuleGroupView
              activeKey={props.activeKey}
              expandedDeps={dependencyExpansionOf(props.collapse, node.dir)}
              current={current}
              decision={decision}
              depth={node.depth}
              depsEntry={depsEntry}
              direct={node.module.dependencies}
              downloads={props.downloads}
              expanded={!props.collapse.groups.has(moduleGroupKey(node.dir, group.id))}
              group={group}
              key={group.id}
              lifecycle={props.lifecycle}
              module={node.module}
              moduleDir={node.dir}
              onDownloadDependency={(dependency, kind) => props.onDownloadDependency(node.dir, dependency, kind)}
              onJumpDependency={(dependency) => props.onJumpDependency(node.dir, dependency)}
              onRequestTree={() => props.onRequestTree(node.dir)}
              onRunGoal={props.onRunGoal}
              onSelectGoal={props.onSelectGoal}
              onToggle={() => props.onToggleGroup(node.dir, group.id)}
              onToggleDep={(key) => props.onToggleDep(node.dir, key)}
              selectedGoal={props.selectedGoal}
              skipTests={props.skipTests}
            />
          ))}
          {node.children.map((child) => (
            <ModuleTreeNodeView key={child.dir} {...props} inherited={inherited} node={child} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 模块子树 memo 的比较器（**票 03：只重渲染受影响的子树**）。
 *
 * 不比较整份 `deps` / `collapse`（那是"别的模块变了"也要重渲染整棵树的原因），
 * 只比较**本模块切片**：自己的依赖条目、是否在跑、排队位次、自己目录的折叠位。
 * 回调由面板用稳定 `useCallback` 提供，所以引用比较不会白判 false。
 * @param previous - 上次 props。
 * @param next - 新 props。
 * @returns 可以复用上次渲染结果时为 true。
 */
function moduleTreeNodeEqual(previous: ModuleTreeNodeProps, next: ModuleTreeNodeProps): boolean {
  const dir = previous.node.dir
  if (dir !== next.node.dir || previous.node !== next.node) return false
  // 选中口径：只有「本节点是否是当前模块」变化才影响本子树；别的模块被选中不打扰。
  const wasCurrent = previous.selectedDir === dir
  const isCurrent = next.selectedDir === dir
  if (wasCurrent !== isCurrent) return false
  if (isCurrent && previous.selectedGoal !== next.selectedGoal) return false
  // 折叠：本模块 + 它自己的三个分组 + 它自己的依赖子树。
  if (moduleExpanded(previous.collapse, dir) !== moduleExpanded(next.collapse, dir)) return false
  for (const group of MAVEN_MODULE_GROUP_IDS) {
    const key = moduleGroupKey(dir, group)
    if (groupExpanded(previous.collapse, key) !== groupExpanded(next.collapse, key)) return false
  }
  if (dependencyExpansionOf(previous.collapse, dir) !== dependencyExpansionOf(next.collapse, dir)) return false
  // 依赖加载：条目 / 是否在跑 / 排队位次（位次要显示「第 N 位」）。
  if ((previous.deps[dir] ?? EMPTY_DEPS_ENTRY) !== (next.deps[dir] ?? EMPTY_DEPS_ENTRY)) return false
  if ((previous.depQueue.running === dir) !== (next.depQueue.running === dir)) return false
  if (dependencyQueuePosition(previous.depQueue, dir) !== dependencyQueuePosition(next.depQueue, dir)) return false
  // 其它输入按引用比；回调稳定，不会阻止 memo 命中。
  if (previous.downloads !== next.downloads) return false
  if (previous.skipTests !== next.skipTests) return false
  if (previous.lifecycle !== next.lifecycle) return false
  // roving tabindex：焦点换行时这一行的 tabIndex 变了，必须重渲染（整棵子树一起切）。
  if (previous.activeKey !== next.activeKey) return false
  if (
    previous.inherited.groupId !== next.inherited.groupId ||
    previous.inherited.version !== next.inherited.version
  ) {
    return false
  }
  return (
    previous.onSelectModule === next.onSelectModule &&
    previous.onToggleModule === next.onToggleModule &&
    previous.onToggleGroup === next.onToggleGroup &&
    previous.onSelectGoal === next.onSelectGoal &&
    previous.onRunGoal === next.onRunGoal &&
    previous.onRequestTree === next.onRequestTree &&
    previous.onToggleDep === next.onToggleDep &&
    previous.onJumpDependency === next.onJumpDependency &&
    previous.onDownloadDependency === next.onDownloadDependency &&
    previous.onModuleMenu === next.onModuleMenu
  )
}

/** 模块节点（memo 化：加载/下载/折叠只重渲染受影响的子树，票 03）。 */
const ModuleTreeNodeView = memo(ModuleTreeNodeViewImpl, moduleTreeNodeEqual)

/** `MavenTreeView` 的渲染输入（MavenPane 的 state + 回调摊平；单独导出给 SSR 结构测试）。 */
export interface MavenTreeViewProps {
  readonly moduleNodes: readonly MavenModuleTreeNode[]
  readonly lifecycle: readonly string[]
  readonly collapse: MavenCollapseState
  readonly deps: Readonly<Record<string, DepsEntry>>
  readonly depQueue: DependencyQueue
  readonly downloads: Readonly<Record<string, DownloadStatus>>
  readonly selectedDir: string
  readonly selectedGoal: string | undefined
  readonly skipTests: boolean
  readonly onSelectModule: (dir: string) => void
  readonly onToggleModule: (dir: string) => void
  readonly onToggleGroup: (dir: string, group: MavenModuleGroupId) => void
  readonly onSelectGoal: (dir: string, goal: string) => void
  readonly onRunGoal: (dir: string, goal: string) => void
  readonly onRequestTree: (dir: string) => void
  readonly onToggleDep: (dir: string, key: string) => void
  readonly onJumpDependency: (dir: string, node: MavenDependencyNode) => void
  readonly onDownloadDependency: (dir: string, node: MavenDependencyNode, kind: 'sources' | 'javadoc') => void
  readonly onModuleMenu: (
    dir: string,
    coordinate: string,
    x: number,
    y: number,
    anchor: HTMLElement | undefined,
  ) => void
}

/**
 * 模块树（APG tree 容器 + roving tabindex + 方向键）。
 *
 * ## 为什么单独成组件
 *
 * 1. **键盘导航需要一个「树」的作用域**：行元素自己只知道自己是 treeitem，
 *    上/下/父/子要在一份「当前可见行」的列表上算（`maven-tree-nav.ts` 的纯函数）；
 * 2. **roving tabindex 需要树级状态**：同一时刻只有一行 `tabIndex=0`，由这里
 *    统一决定（行内按钮全部 `tabIndex=-1`，不再各自进 Tab 序列）；
 * 3. SSR 结构测试可以直接渲染这棵树（不需要跑 `MavenPane` 的 Remote 拉取）。
 *
 * 焦点移动**不改变选中**：↑/↓/Home/End 只移焦点；Enter/Space 才激活（选中 / 展开）。
 * @param props - 见 {@link MavenTreeViewProps}。
 * @returns 树。
 */
export function MavenTreeView(props: MavenTreeViewProps): ReactNode {
  const treeRef = useRef<HTMLDivElement>(null)
  /** roving tabindex 的当前行；undefined = 还没进过树，用第一行兜底。 */
  const [activeKey, setActiveKey] = useState<string | undefined>(undefined)
  const firstKey = props.moduleNodes.length === 0 ? undefined : treeRowKey('module', props.moduleNodes[0]?.dir ?? '')
  const effectiveKey = activeKey ?? firstKey

  /**
   * 把焦点放到某一行（行元素才是 treeitem；行内按钮 tabIndex=-1 不抢焦点）。
   * @param key - 行 key。
   */
  const focusRow = (key: string): void => {
    const root = treeRef.current
    if (root === null) return
    const target = Array.from(root.querySelectorAll<HTMLElement>('[data-tree-key]')).find(
      (element) => element.dataset.treeKey === key,
    )
    if (target === undefined) return
    setActiveKey(key)
    target.focus()
  }

  // 焦点还在被折叠藏掉的行上时，roving tabindex 归位到第一行 —— 否则整棵树
  // 一个 tabIndex=0 都没有，Tab 再也进不来。
  useLayoutEffect(() => {
    const root = treeRef.current
    if (root === null || effectiveKey === undefined) return
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-tree-key]'))
    if (rows.some((element) => element.dataset.treeKey === effectiveKey)) return
    setActiveKey(treeRovingKey(treeNavItemsOf(root), effectiveKey))
  })

  /**
   * 焦点落进树：点行内按钮（tabIndex=-1 仍可鼠标聚焦）也归到它所属的 treeitem，
   * roving tabindex 跟着走。
   * @param event - React focus（focusin）事件。
   */
  const handleFocus = (event: ReactFocusEvent<HTMLDivElement>): void => {
    const target =
      event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-tree-key]') : null
    const key = target?.dataset.treeKey
    if (key !== undefined && key !== activeKey) setActiveKey(key)
  }

  /**
   * 树级键盘处理（APG tree pattern）。
   *
   * Enter/Space/ContextMenu 由**行自己**处理（行知道激活语义与右键菜单锚点），
   * 已经 `preventDefault` 的事件在这里直接跳过；这里只处理方向键。
   * @param event - React 键盘事件。
   */
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    const root = treeRef.current
    if (root === null) return
    const target =
      event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-tree-key]') : null
    if (target === null || !root.contains(target)) return
    const key = target.dataset.treeKey
    if (key === undefined) return
    const items = treeNavItemsOf(root)
    const step =
      event.key === 'ArrowUp'
        ? 'up'
        : event.key === 'ArrowDown'
          ? 'down'
          : event.key === 'Home'
            ? 'home'
            : event.key === 'End'
              ? 'end'
              : undefined
    if (step !== undefined) {
      const next = treeStepKey(items, key, step)
      if (next === undefined) return
      event.preventDefault()
      focusRow(next)
      return
    }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    const branch = treeBranchTarget(items, key, event.key === 'ArrowRight' ? 'right' : 'left')
    if (branch === undefined) return
    event.preventDefault()
    if (branch.action === 'focus') {
      focusRow(branch.key)
      return
    }
    // 展开/折叠和点行内 chevron 走同一套状态更新（模块 / 分组 / 依赖子树各一套）。
    const parts = treeRowKeyParts(key)
    if (parts === undefined) return
    if (parts.kind === 'module') {
      props.onToggleModule(parts.parts[0] ?? '')
      return
    }
    if (parts.kind === 'group') {
      props.onToggleGroup(parts.parts[0] ?? '', (parts.parts[1] ?? 'lifecycle') as MavenModuleGroupId)
      return
    }
    if (parts.kind === 'dep') {
      props.onToggleDep(parts.parts[0] ?? '', parts.parts[1] ?? '')
    }
    // goal / plugin 是叶子（没有子行），Right/Left 不动。
  }

  return (
    <div
      className="dsh-maven-tree"
      role="tree"
      aria-label={t('maven.section.modules')}
      aria-multiselectable={false}
      ref={treeRef}
      onFocus={handleFocus}
      onKeyDown={handleKeyDown}
    >
      {props.moduleNodes.map((node) => (
        <ModuleTreeNodeView
          activeKey={effectiveKey}
          collapse={props.collapse}
          depQueue={props.depQueue}
          deps={props.deps}
          downloads={props.downloads}
          inherited={{}}
          key={node.dir === '' ? '(root)' : node.dir}
          lifecycle={props.lifecycle}
          node={node}
          onDownloadDependency={props.onDownloadDependency}
          onJumpDependency={props.onJumpDependency}
          onModuleMenu={props.onModuleMenu}
          onRequestTree={props.onRequestTree}
          onRunGoal={props.onRunGoal}
          onSelectGoal={props.onSelectGoal}
          onSelectModule={props.onSelectModule}
          onToggleDep={props.onToggleDep}
          onToggleGroup={props.onToggleGroup}
          onToggleModule={props.onToggleModule}
          selectedDir={props.selectedDir}
          selectedGoal={props.selectedGoal}
          skipTests={props.skipTests}
        />
      ))}
    </div>
  )
}


/**
 * 「Maven」工具窗。
 * @param props - 见 {@link MavenPaneProps}。
 * @returns 面板。
 */
export function MavenPane({ sessionId }: MavenPaneProps): ReactNode {
  installMavenPaneStyles()
  const [tree, setTree] = useState<MavenTree | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  /** 当前选中的模块（工作区相对；空串 = 根）。 */
  const [moduleDir, setModuleDir] = useState<string>('')
  /** 勾选的 profile。 */
  const [profiles, setProfiles] = useState<ReadonlySet<string>>(new Set())
  /** 哪几段非树区块是展开的（Profiles / 诊断；执行记录已移出本窗）。 */
  const [openSections, setOpenSections] = useState<ReadonlySet<string>>(new Set(['profiles']))
  /** 当前刷新任务的 id（底部后台任务条用；undefined = 没有在刷新）。 */
  const reloadTaskRef = useRef<string | undefined>(undefined)
  /** 刷新任务是否已经至少排过一次队（用来判断「队列排空」而不是「还没开始」）。 */
  const reloadTaskQueuedRef = useRef(false)

  /**
   * 结束刷新任务（幂等：没有进行中的任务时什么也不做）。
   * @param state - 终态。
   * @param detail - 失败原因 / 结果说明。
   */
  const finishReloadTask = useCallback(
    (state: 'succeeded' | 'failed' | 'cancelled', detail?: string): void => {
      const id = reloadTaskRef.current
      if (id === undefined) return
      reloadTaskRef.current = undefined
      reloadTaskQueuedRef.current = false
      backgroundTasks()?.finish(id, state, detail)
    },
    [],
  )
  /** 模块右键菜单（票 06；undefined = 关闭）。 */
  const [moduleMenu, setModuleMenu] = useState<
    { readonly dir: string; readonly coordinate: string; readonly x: number; readonly y: number } | undefined
  >(undefined)
  /** 菜单关闭后回焦的模块行按钮。 */
  const moduleMenuAnchorRef = useRef<HTMLElement | undefined>(undefined)
  /** 「Skip Tests」开关（工作区级持久化，见 `toggleSkipTests`）。 */
  const [skipTests, setSkipTests] = useState(false)
  /**
   * 用户是否已经动过这个开关。
   *
   * 持久化值要等 `mavenProfiles` 回来才填；如果用户在那之前点了开关，迟到的
   * 读结果不能把刚点的状态覆盖回去（Reload 时同理：点了就以本地为准，反正
   * 这一下已经写盘了）。
   */
  const skipTestsTouched = useRef(false)
  /** 当前选中的 goal（phase / 插件目标）：双击 / 右键菜单 / 工具动作执行它。 */
  const [selectedGoal, setSelectedGoal] = useState<string | undefined>(undefined)
  /** Profiles 状态（持久化 + pom 对账）。 */
  const [profilesView, setProfilesView] = useState<MavenProfilesView | undefined>(undefined)
  /** 单依赖下载状态（key = g:a:v:kind）。 */
  const [downloads, setDownloads] = useState<Readonly<Record<string, DownloadStatus>>>({})
  /**
   * 折叠状态（票 04）：模块 / 分组 / 依赖子树共用一份 `MavenCollapseState`。
   * 初值直接读模块级 Map（键 sessionId）——面板关掉再打开还在，不跨会话串味。
   */
  const [collapse, setCollapse] = useState<MavenCollapseState>(() => collapseStateOf(sessionId))
  /** `toggleGroup` 是稳定回调（模块子树 memo 依赖它），展开/折叠判断读这个镜像。 */
  const collapseRef = useRef(collapse)
  collapseRef.current = collapse
  /** 模块目录 → 已解析的直接依赖数（判断展开 Dependencies 时值不值得预取）。 */
  const moduleDepsCountRef = useRef(new Map<string, number>())
  /** Dependencies 展开后的后台预取计时器（按模块；折叠即取消，避免白起 Maven）。 */
  const prefetchTimers = useRef(new Map<string, number>())
  moduleDepsCountRef.current = new Map(
    (tree?.modules ?? []).map((module) => [module.dir, module.dependencies.length] as const),
  )
  useEffect(
    () => () => {
      for (const timer of prefetchTimers.current.values()) window.clearTimeout(timer)
      prefetchTimers.current.clear()
    },
    [],
  )
  /**
   * 依赖树加载器（票 03：两段式 + FIFO 队列 + 取消）。**不放进 React state**：
   * 队列 / 在飞 / epoch 需要同步判断，放在组件外的状态机里（见 dependency-loader.ts），
   * 它一变就用下面这个版本号触发重渲染。
   */
  const [, setDepsVersion] = useState(0)
  /** 会话 id 的同步镜像（加载器只建一次，fetchTree 每次读最新会话）。 */
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const [dependencyLoader] = useState(() =>
    createDependencyLoader({
      fetchTree: async (dir: string, signal: AbortSignal) => {
        const client = mavenClient()
        if (client === undefined) throw new Error(t('panel.clientConnectedHost'))
        const result = await client.devtoolsMaven.mavenDependencies(sessionIdRef.current, dir, signal)
        if (!result.ok) throw new Error(result.error.message)
        return result.value
      },
      onChange: () => setDepsVersion((previous) => previous + 1),
    }),
  )
  /** 当前选中模块的同步镜像（load 是稳定回调，不因选中变化而重建）。 */
  const moduleDirRef = useRef(moduleDir)
  moduleDirRef.current = moduleDir
  /** 最新 `run` 的 ref（`runGoal` / 下载动作要稳定引用，模块子树才能 memo）。 */
  const runRef = useRef<(goals: readonly string[], targetDir?: string) => void>(() => undefined)

  // 折叠状态放模块级 Map（键 sessionId）：面板关掉再打开还在，跨会话不串味。
  // 树还没加载时不要保存空状态，否则会盖掉「首次打开」的默认展开判断。
  useEffect(() => {
    if (tree === undefined || tree.modules.length === 0) return
    saveCollapseState(sessionId, collapse)
  }, [collapse, sessionId, tree])

  /**
   * 读一次模块 + 生命周期。
   * @param keepModule - 是否保留当前选中的模块（Reload 时用）。
   */
  const load = useCallback(
    (keepModule = false, quiet = false): void => {
      const client = mavenClient()
      if (client === undefined) {
        setError(t('panel.clientConnectedHost'))
        return
      }
      setError(undefined)
      /** 这个会话之前是否已经保存过折叠状态（区分首次打开 / 关掉再打开）。 */
      const hadCollapseState = hasCollapseState(sessionId)
      if (keepModule) {
        // Reload 也取消还没到点的后台预取，避免刚 Reload 又偷偷起一次 Maven。
        for (const timer of prefetchTimers.current.values()) window.clearTimeout(timer)
        prefetchTimers.current.clear()
        if (!quiet) {
          // 用户主动 Reload（非静默）：清内存缓存、清队列、**真的取消**在飞的
          // dependency:tree；选中模块与已展开状态原样保留（票 03 验收）。
          dependencyLoader.reset()
          setDownloads({})
          setCollapse((previous) => clearDependencyExpansion(previous))
        }
      }
      void client.devtoolsMaven.mavenTree(sessionId).then(
        (result) => {
          if (!result.ok) {
            if (quiet) {
              finishReloadTask('failed', result.error.message)
              return
            }
            setError(result.error.message)
            return
          }
          const nodes = moduleTree(result.value.modules)
          const first = result.value.modules.find((module) => module.packaging !== 'pom') ?? result.value.modules[0]
          const selectedDir = keepModule ? moduleDirRef.current : (first?.dir ?? '')
          setTree(result.value)
          if (!keepModule) {
            setModuleDir(selectedDir)
            setSelectedGoal(undefined)
          } else if (quiet) {
            // 静默刷新：**不清空**已加载的依赖树（不清列表、不收起展开项），
            // 只把每个模块排进队列重取；旧树留在屏幕上，新结果回来再替换。
            // 宿主按工作区 pom 指纹缓存，没改过的模块不启 Maven。
            reloadTaskQueuedRef.current = true
            for (const module of result.value.modules) dependencyLoader.refresh(module.dir)
            backgroundTasks()?.update(reloadTaskRef.current ?? '', {
              detail: t('maven.depsChecking', { p1: String(result.value.modules.length) }),
            })
          } else {
            for (const module of result.value.modules) dependencyLoader.request(module.dir)
          }
          // 首次打开：展开「根 → 选中模块」整条链 + 该模块的 Lifecycle；
          // 关掉页签再打开：沿用已保存的折叠状态，不重复展开（票 04）。
          if (!hadCollapseState) setCollapse(initialCollapseState(nodes, selectedDir))
          void client.devtoolsMaven.mavenProfiles(sessionId).then(
            (profilesResult) => {
              if (profilesResult.ok) {
                setProfilesView(profilesResult.value)
                setProfiles(new Set(profilesResult.value.selected))
                // 「跳过测试」是工作区级持久化偏好（与 profiles 同一个 host 文件）。
                if (!skipTestsTouched.current) setSkipTests(profilesResult.value.skipTests)
              }
            },
            () => undefined,
          )
        },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
      )
    },
    [sessionId],
  )

  useEffect(() => {
    load()
  }, [load])

  /**
   * 刷新：重读 pom + 检查依赖，作为**后台任务**跑——不清空已展开的依赖树、不收起
   * 展开项、不弹提示条（不闪、不抖），进度进底部任务条。
   */
  const reload = useCallback((): void => {
    const taskId = `maven:reload:${sessionId}`
    reloadTaskRef.current = taskId
    reloadTaskQueuedRef.current = false
    backgroundTasks()?.begin({
      id: taskId,
      sessionId,
      title: t('maven.reloadTask'),
      detail: t('maven.reload'),
    })
    load(true, true)
  }, [load, sessionId])

  /** profile 并集（各模块的 `<profiles>` 取并，同 id 以第一个为准）。 */
  const allProfiles = useMemo(() => {
    const seen = new Map<string, boolean>()
    for (const module of tree?.modules ?? []) {
      for (const profile of module.profiles) if (!seen.has(profile.id)) seen.set(profile.id, profile.activeByDefault)
    }
    return [...seen.entries()]
  }, [tree])

  // 面板卸载（关页签）→ 取消在飞任务（abort → 宿主 kill 进程），别把 Maven 留在后台。
  useEffect(() => () => dependencyLoader.dispose(), [dependencyLoader])

  /**
   * 点击依赖 → 跳 pom（两级：精确行 / 模块 pom）。
   *
   * 打不开时把原因写进错误行（面板没有独立的提示条了）；「退化成模块 pom」不打断，
   * 文件照样打开。
   * @param dir - 该依赖所属模块。
   * @param node - 依赖节点。
   */
  const jumpToPom = useCallback(
    (dir: string, node: MavenDependencyNode): void => {
      const client = mavenClient()
      if (client === undefined) return
      void client.devtoolsMaven.mavenDependencyPom(sessionId, dir, node.artifactId).then(
        (result) => {
          if (!result.ok || result.value === undefined) {
            setError(t('maven.jumpPomMissing'))
            return
          }
          const location = result.value
          const filesNav = filesNavLookup?.()
          if (filesNav === undefined) {
            setError(t('maven.jumpPomNoEditor', { p1: location.path }))
            return
          }
          filesNav.openAt(sessionId, location.path, location.line ?? 1)
        },
        () => setError(t('maven.jumpPomMissing')),
      )
    },
    [sessionId],
  )

  /**
   * 下载一个依赖的源码/文档（行内 idle → loading → done/error）。
   * @param dir - 该依赖所属模块。
   * @param node - 依赖节点。
   * @param kind - sources / javadoc。
   */
  const download = useCallback(
    (dir: string, node: MavenDependencyNode, kind: 'sources' | 'javadoc'): void => {
      const client = mavenClient()
      if (client === undefined) return
      const key = `${dependencyKey(node)}:${kind}`
      setDownloads((previous) => ({ ...previous, [key]: downloadStatus({ kind: 'idle' }, { type: 'start' }) }))
      void client.devtoolsMaven
        .mavenDownload(sessionId, dir, node.groupId, node.artifactId, node.version, kind)
        .then(
          (result) => {
            if (result.ok && result.value.ok) {
              setDownloads((previous) => ({ ...previous, [key]: downloadStatus({ kind: 'loading' }, { type: 'done' }) }))
              return
            }
            const message = result.ok ? (result.value.reason ?? '?') : result.error.message
            setDownloads((previous) => ({
              ...previous,
              [key]: downloadStatus({ kind: 'loading' }, { type: 'error', message }),
            }))
          },
          (cause: unknown) =>
            setDownloads((previous) => ({
              ...previous,
              [key]: downloadStatus({ kind: 'loading' }, {
                type: 'error',
                message: cause instanceof Error ? cause.message : String(cause),
              }),
            })),
        )
    },
    [sessionId],
  )

  /**
   * 跑一次 Maven（phase / 插件目标）。
   *
   * 走 `maven-action.ts` 的**唯一启动链路**（与工具动作共用）：实例落在构建窗，
   * 执行状态 / 取消都在那边；本窗不再跟踪执行。
   * @param goals - 目标。
   * @param targetDir - 目标模块（默认当前模块；双击别的模块的行时传它自己的目录）。
   */
  const run = useCallback(
    (goals: readonly string[], targetDir: string = moduleDir): void => {
      const effectiveGoals = skipTests ? [...goals, '-DskipTests'] : [...goals]
      const next = { moduleDir: targetDir, goals: effectiveGoals, profiles: [...profiles] }
      // 工具动作在上下文没有 runId 时读这份选择（「执行」的语义）。
      setMavenSelection(next)
      void executeMavenSelection(sessionId, next)
    },
    [moduleDir, profiles, sessionId, skipTests],
  )
  // `run` 依赖选中模块 / profiles / skipTests（会变）；`runGoal` 等要稳定引用，走 ref。
  runRef.current = run

  // 选择变了就同步给工具动作（工作台 `＋` 菜单 / 未来的全局「执行」读它）。
  useEffect(() => {
    setMavenSelection({
      moduleDir,
      goals: selectedGoal === undefined ? [] : [selectedGoal, ...(skipTests ? ['-DskipTests'] : [])],
      profiles: [...profiles],
    })
  }, [moduleDir, profiles, selectedGoal, skipTests])

  /**
   * 打开某个模块的 Effective POM（devtools-ux-pass 票 02）。
   *
   * 面板里不再有 Effective POM 区块：这里只把「模块目录」交给右栏页签，
   * 拉取（`mvn help:effective-pom`）由页签正文自己做（打开动作不等 Maven 启动）。
   * 右栏不可用（没装工作台）时写错误行，不静默失败。
   * @param dir - 目标模块目录。
   */
  const showEffectivePom = useCallback((dir: string): void => {
    if (effectivePomTabAvailable() && openEffectivePomTab(dir)) return
    setError(t('maven.effectivePomNoEditor'))
  }, [])

  /**
   * 下载某个模块的源码 + Javadoc（票 06 菜单；一条 run 实例，两个 goal 串在同一个进程里）。
   *
   * `dependency:sources` 拉源码；`dependency:resolve -Dclassifier=javadoc` 拉文档。
   * @param dir - 目标模块目录。
   */
  const downloadSourcesAndJavadoc = useCallback((dir: string): void => {
    runRef.current(['dependency:sources', 'dependency:resolve', '-DincludeTypes=jar', '-Dclassifier=javadoc'], dir)
  }, [])

  /**
   * 切换一个 profile 并持久化（显式启用/停用；`-P!id` 语义不变）。
   * @param id - profile id。
   * @param defaultActive - 是否 activeByDefault。
   * @param checked - 勾选状态。
   */
  const saveProfile = useCallback(
    (id: string, defaultActive: boolean, checked: boolean): void => {
      const client = mavenClient()
      if (client === undefined) return
      const view = profilesView
      if (view === undefined) return
      const selected = new Set(view.selected)
      const disabled = new Set(view.disabled)
      if (checked) {
        selected.add(id)
        disabled.delete(id)
      } else {
        selected.delete(id)
        if (defaultActive) disabled.add(id)
        else disabled.delete(id)
      }
      setProfiles(selected)
      void client.devtoolsMaven
        .mavenProfilesSave(sessionId, {
          selected: [...selected].sort(),
          disabled: [...disabled].sort(),
          // 同一个请求写回整行，避免把「跳过测试」恢复成旧值。
          skipTests,
        })
        .then(
          (result) => {
            if (result.ok) setProfilesView(result.value)
            else setError(t('maven.failed', { p1: result.error.message }))
          },
          (cause: unknown) => setError(t('maven.failed', { p1: cause instanceof Error ? cause.message : String(cause) })),
        )
    },
    [profilesView, sessionId, skipTests],
  )

  /**
   * 切换「跳过测试」并持久化（工作区级；和 profiles 同一份 host 文件）。
   *
   * 先本地翻转再写盘：开关是执行时读的，不能等往返；写失败只提示错误行，
   * 不把开关弹回去（用户看到的是自己刚点的状态）。
   */
  const toggleSkipTests = useCallback((): void => {
    const next = !skipTests
    skipTestsTouched.current = true
    setSkipTests(next)
    const client = mavenClient()
    if (client === undefined) return
    void client.devtoolsMaven
      .mavenProfilesSave(sessionId, {
        selected: [...profiles].sort(),
        disabled: [...(profilesView?.disabled ?? [])].sort(),
        skipTests: next,
      })
      .then(
        (result) => {
          if (!result.ok) setError(t('maven.failed', { p1: result.error.message }))
        },
        (cause: unknown) =>
          setError(t('maven.failed', { p1: cause instanceof Error ? cause.message : String(cause) })),
      )
  }, [profiles, profilesView, sessionId, skipTests])

  /**
   * 选中一个模块（单击模块行；顺手展开它，票 04）。
   * @param dir - 模块目录。
   */
  const selectModule = useCallback((dir: string): void => {
    setModuleDir(dir)
    setSelectedGoal(undefined)
    setCollapse((previous) => expandModule(previous, dir))
  }, [])

  /**
   * 折叠/展开一个模块（票 04：模块行 chevron）。
   * @param dir - 模块目录。
   */
  const toggleModule = useCallback((dir: string): void => {
    setCollapse((previous) => toggleModuleCollapse(previous, dir))
  }, [])

  /**
   * 折叠/展开一个分组（票 04：分组头单击/chevron 同一行为）。
   *
   * 展开 **Dependencies** 时顺手给这个模块做一次**后台预取**（250ms 防抖，折叠即
   * 取消）：直接依赖仍由本地 pom 立刻渲染，`dependency:tree` 在后台跑；用户真正
   * 点开某一行时通常已经命中内存缓存，不用再等一次 Maven。预取是按模块的 ——
   * Maven 的 `dependency:tree` 最小解析单位就是模块，按分支过滤不会更快。
   * @param dir - 模块目录。
   * @param group - 分组 id。
   */
  const toggleGroup = useCallback(
    (dir: string, group: MavenModuleGroupId): void => {
      const key = moduleGroupKey(dir, group)
      const expanding = !groupExpanded(collapseRef.current, key)
      setCollapse((previous) => toggleGroupCollapse(previous, key))
      if (group !== 'dependencies') return
      const timers = prefetchTimers.current
      const running = timers.get(dir)
      if (!expanding) {
        if (running !== undefined) {
          window.clearTimeout(running)
          timers.delete(dir)
        }
        return
      }
      if (running !== undefined) return
      // 已经加载过 / 空依赖的模块不预取（Maven 只会回一个根节点）。
      if (dependencyLoader.deps[dir]?.kind === 'ready') return
      if ((moduleDepsCountRef.current.get(dir) ?? 0) === 0) return
      const timer = window.setTimeout(() => {
        timers.delete(dir)
        // 防抖窗口内又折叠回去了 → 不跑这次 Maven。
        if (groupExpanded(collapseRef.current, key)) dependencyLoader.request(dir)
      }, 250)
      timers.set(dir, timer)
    },
    [dependencyLoader],
  )

  /**
   * 展开/折叠一个依赖行（只影响它的子树；同层兄弟不受影响）。
   *
   * 树还没加载时，这个动作与点 chevron 同义：**只把这一行记成已展开**，再为
   * 该模块加载依赖树 —— 树回来时只打开用户点的那一层，其余保持折叠。鼠标点
   * chevron 和键盘 Right 都走这里，两条路径不会分叉。
   * @param dir - 模块目录。
   * @param key - 依赖行 key。
   */
  const toggleDependencyRow = useCallback(
    (dir: string, key: string): void => {
      if (dependencyLoader.deps[dir]?.kind !== 'ready') {
        setCollapse((previous) => expandDependencyRow(previous, dir, key))
        dependencyLoader.request(dir)
        return
      }
      setCollapse((previous) => toggleDependencyExpansion(previous, dir, key))
    },
    [dependencyLoader],
  )

  /**
   * 选中一个目标（phase / 插件），并把它的模块设为当前模块。
   * @param dir - 模块目录。
   * @param goal - 目标 id。
   */
  const selectGoal = useCallback((dir: string, goal: string): void => {
    setModuleDir(dir)
    setSelectedGoal(goal)
  }, [])

  /**
   * 双击 / play 执行某个模块上的目标：**先把该行置为选中**，再走既有唯一启动链路（票 04）。
   * @param dir - 模块目录。
   * @param goal - 目标 id。
   */
  const runGoal = useCallback(
    (dir: string, goal: string): void => {
      selectGoal(dir, goal)
      // 走 ref 拿最新的 run（含 skipTests / profiles）：回调引用稳定，模块子树才能 memo。
      runRef.current([goal], dir)
    },
    [selectGoal],
  )

  /**
   * 打开模块右键菜单（票 06；右键、键盘 ContextMenu / Shift+F10 都走这里）。
   * @param dir - 模块目录。
   * @param coordinate - 该模块的 `g:a:v`。
   * @param x - 视口 x。
   * @param y - 视口 y。
   * @param anchor - 关闭后回焦的元素。
   */
  const openModuleMenu = useCallback(
    (dir: string, coordinate: string, x: number, y: number, anchor: HTMLElement | undefined): void => {
      moduleMenuAnchorRef.current = anchor
      setModuleMenu({ dir, coordinate, x, y })
    },
    [],
  )

  /** 关闭模块右键菜单并把焦点还给模块行（票 06）。 */
  const closeModuleMenu = useCallback((): void => {
    setModuleMenu(undefined)
    const anchor = moduleMenuAnchorRef.current
    moduleMenuAnchorRef.current = undefined
    anchor?.focus()
  }, [])

  /**
   * 复制模块坐标（票 06；用平台剪贴板，失败写错误行）。
   * @param coordinate - `g:a:v`。
   */
  const copyCoordinates = useCallback((coordinate: string): void => {
    void writeClipboard(coordinate).then(
      (ok) => {
        if (!ok) setError(t('maven.failed', { p1: 'clipboard unavailable' }))
      },
      (cause: unknown) => setError(t('maven.failed', { p1: cause instanceof Error ? cause.message : String(cause) })),
    )
  }, [])

  /** 展开全部（模块 + 分组；依赖行保持默认收起）。 */
  const expandAllRows = useCallback((): void => {
    setCollapse((previous) => expandAllModules(previous))
  }, [])

  /** 收起全部（所有模块与分组折叠，只剩根模块一行）。 */
  const collapseAllRows = useCallback((): void => {
    setCollapse(collapseAllModules(tree?.modules ?? []))
  }, [tree])

  const toggleSection = (key: string): void => {
    setOpenSections((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const disabledProfiles = useMemo(() => new Set(profilesView?.disabled ?? []), [profilesView])
  const profileRowList = useMemo(
    () => profileRows(allProfiles, profiles, disabledProfiles),
    [allProfiles, disabledProfiles, profiles],
  )
  const moduleNodes = useMemo(() => (tree === undefined ? [] : moduleTree(tree.modules)), [tree])
  /** Reload 之后还在排队的模块数（「检查依赖」的进度提示；0 = 空闲）。 */
  const dependencyQueueSize =
    dependencyLoader.queue.pending.length + (dependencyLoader.queue.running === undefined ? 0 : 1)

  // 刷新任务：队列还在跑就更新剩余数；排空（且确实排过队）才收尾。
  useEffect(() => {
    if (reloadTaskRef.current === undefined) return
    if (dependencyQueueSize > 0) {
      reloadTaskQueuedRef.current = true
      backgroundTasks()?.update(reloadTaskRef.current, {
        detail: t('maven.depsChecking', { p1: String(dependencyQueueSize) }),
      })
      return
    }
    if (!reloadTaskQueuedRef.current) return
    finishReloadTask('succeeded')
  }, [dependencyQueueSize, finishReloadTask])

  return (
    <div className="dsh-maven" data-devtools-maven="">
      <header className="dsh-maven-header">
        <span className="dsh-maven-title">{t('maven.title')}</span>
        <div className="dsh-maven-actions" role="toolbar" aria-label={t('maven.title')}>
          <IconAction icon={<IconRefreshOutlineMedium size={16} />} label={t('maven.reload')} onClick={reload} />
          <IconAction
            icon={<IconExpandAll size={16} />}
            label={t('maven.expandAll')}
            disabled={tree === undefined}
            onClick={expandAllRows}
          />
          <IconAction
            icon={<IconCollapseAll size={16} />}
            label={t('maven.collapseAll')}
            disabled={tree === undefined}
            onClick={collapseAllRows}
          />
          <IconAction
            icon={<IconSkipTests size={16} />}
            label={t('maven.skipTests')}
            pressed={skipTests}
            onClick={toggleSkipTests}
          />
        </div>
      </header>

      {error === undefined ? null : <p className="dsh-maven-note is-error">{error}</p>}
      {tree !== undefined && tree.modules.length === 0 ? (
        <div className="dsh-maven-empty">
          <p>{t('maven.noModules')}</p>
          {projectConfigOpenAvailable() ? (
            <button type="button" className="dsh-maven-link" onClick={() => openProjectConfigAt(sessionId, 'toolchain')}>
              {t('maven.goConfigure')}
            </button>
          ) : null}
        </div>
      ) : null}

      {tree === undefined || tree.modules.length === 0 ? null : (
        <div className="dsh-maven-scroll">
          {/*
            devtools-ux-pass 票 02：整个工程都没声明 profile 时**整段不渲染**
            （标题、折叠头、提示一起消失）。不再用「空态提示」占垂直空间。
          */}
          {profilesSectionVisible(profileRowList.length) ? (
            <Section
            id="profiles"
            title={t('maven.section.profiles')}
            icon={<IconIdeaMavenProfiles size={16} />}
            open={openSections.has('profiles')}
            onToggle={toggleSection}
          >
              {profileRowList.map((row) => (
                <label
                  className="dsh-maven-row dsh-maven-row--profile"
                  key={row.id}
                  title={row.id}
                  style={{ paddingLeft: `${String(treeIndent(2))}px` }}
                >
                  <span className="dsh-maven-chevron-spacer" aria-hidden="true" />
                  <input
                    type="checkbox"
                    className="dsh-maven-check-input"
                    checked={row.checked}
                    onChange={(event) => saveProfile(row.id, row.defaultActive, event.target.checked)}
                  />
                  <span className="dsh-maven-row-label">{row.id}</span>
                  {row.chip === 'default' ? <span className="dsh-maven-chip">{t('maven.chip.default')}</span> : null}
                  {row.chip === 'disabled' ? <span className="dsh-maven-chip is-muted">off</span> : null}
                </label>
              ))}
            </Section>
          ) : null}

          <MavenTreeView
            collapse={collapse}
            depQueue={dependencyLoader.queue}
            deps={dependencyLoader.deps}
            downloads={downloads}
            lifecycle={tree.lifecycle}
            moduleNodes={moduleNodes}
            onDownloadDependency={download}
            onJumpDependency={jumpToPom}
            onModuleMenu={openModuleMenu}
            onRequestTree={dependencyLoader.request}
            onRunGoal={runGoal}
            onSelectGoal={selectGoal}
            onSelectModule={selectModule}
            onToggleDep={toggleDependencyRow}
            onToggleGroup={toggleGroup}
            onToggleModule={toggleModule}
            selectedDir={moduleDir}
            selectedGoal={selectedGoal}
            skipTests={skipTests}
          />

          {(tree.diagnostics ?? []).length === 0 ? null : (
            <Section id="diagnostics" title={t('maven.section.diagnostics')} count={tree.diagnostics.length} open={openSections.has('diagnostics')} onToggle={toggleSection}>
              {tree.diagnostics.map((diagnostic, index) => (
                <p className="dsh-maven-note is-error" key={`${diagnostic.path}:${String(index)}`}>
                  {diagnostic.path}
                  {diagnostic.line === undefined ? '' : `:${String(diagnostic.line)}`} — {diagnostic.message}
                </p>
              ))}
            </Section>
          )}
        </div>
      )}

      {/* 票 06：模块右键菜单（portal 到 body，fixed 定位，不被滚动容器裁切）。 */}
      {moduleMenu === undefined ? null : (
        <ModuleContextMenu
          anchor={{ x: moduleMenu.x, y: moduleMenu.y }}
          key={`${moduleMenu.dir}:${String(moduleMenu.x)}:${String(moduleMenu.y)}`}
          items={[
            {
              id: 'run',
              label: `${t('maven.execute')} ${t('maven.title')}`,
              hint: selectedGoal ?? 'package',
              onSelect: () => {
                const goal = selectedGoal ?? 'package'
                selectGoal(moduleMenu.dir, goal)
                run([goal], moduleMenu.dir)
              },
            },
            {
              id: 'effective',
              label: t('maven.effectivePom'),
              onSelect: () => showEffectivePom(moduleMenu.dir),
            },
            {
              id: 'download',
              label: `${t('maven.downloadSources')} & ${t('maven.download.javadoc')}`,
              onSelect: () => downloadSourcesAndJavadoc(moduleMenu.dir),
            },
            {
              id: 'copy',
              label: tShared('copy'),
              hint: moduleMenu.coordinate,
              onSelect: () => copyCoordinates(moduleMenu.coordinate),
            },
          ]}
          onClose={closeModuleMenu}
        />
      )}
    </div>
  )
}
