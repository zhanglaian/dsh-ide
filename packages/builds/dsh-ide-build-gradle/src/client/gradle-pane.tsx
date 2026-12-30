/**
 * 「Gradle」工具窗（重做为 IDEA 的形状）。
 *
 * ## 信息结构（与 IDEA 的 Gradle 工具窗一致）
 *
 * **一棵树**：工程节点下面并排 `Tasks` 与 `Dependencies` 两个子节点 —— 工程名是树
 * 的第一行（不再有标题栏），`Tasks` 下面是 IDEA 分组顺序的任务，`Dependencies`
 * 下面是四个 classpath configuration（展开才按需解析）。没有区块标题、没有计数，
 * 也没有「版本 · 命令来源」那种统计条：版本与命令只在刷新按钮的 tooltip 里。
 *
 * 面板里没有 Options 段：IDEA 的 Gradle 工具窗里没有它（它的等价物在 Settings →
 * Build Tools → Gradle 与运行配置里），本产品也不提供。
 *
 * ## 交互
 *
 * - 单击工程 / Tasks / Dependencies / 分组 / configuration 行折叠展开；单击任务行
 *   选中（写进工具动作的选择 store），双击 / Enter / 行内 play 执行
 *   （走 `executeGradleSelection`，成功后落「构建」窗；这里只把启动失败显示成一行提示）；
 * - 右键（或键盘 ContextMenu / Shift+F10）出菜单：Run Task / Copy Task Path /
 *   Copy as CLI / Reveal in build.gradle / Refresh；
 * - 折叠状态按 sessionId 存在 `gradle-view.ts` 的模块级 Map：关掉页签再打开还在，
 *   切会话不串味；Reload 保留折叠、清依赖缓存并带 `refresh=true` 重拉模型。
 *
 * ## 状态
 *
 * loading 骨架 / empty（未配置 Gradle：下载 8.9、选择路径、打开设置）/ error（原因 +
 * 重试 + 查看输出）/ ready。empty 的判据是 `gradleDetect` 的 `source === 'none'`
 * （命令没解析出来），**不是** `gradle === false`（那表示不是 Gradle 工程，这种
 * 会话根本没有这一页）；error 的判定看模型 warnings 的稳定 code
 * （`gradle.not-configured`），不解析文案。
 *
 * ## 与工具动作的关系
 *
 * 选中的任务会写进 `gradle-action.ts` 的选择 store：双击执行走
 * **同一条**启动链路（`executeGradleSelection`），成功后由它把用户带到「构建」窗；
 * 从「服务」面板重跑时工具动作读这个 store 或 run 记录。依赖查询按**行自己所属的
 * 工程**解析（`Tasks` / `Dependencies` 都挂在工程节点下）。
 *
 * ## 键盘可达（APG tree pattern）
 *
 * 树容器 `role="tree"`、行元素本身 `role="treeitem"`（不是行内按钮）+
 * `aria-level` / `aria-expanded` / `aria-selected`；整棵树同一时刻只有一行
 * `tabIndex=0`（行内按钮全部 `tabIndex=-1`）；↑/↓/Home/End 移焦点、→/← 展开折叠、
 * Enter/Space 激活。焦点 ring 画在行内容上（treeitem 包着子树时不能框整棵子树）。
 *
 * 视觉口径见 `styles.ts`：24px 行高、16px 缩进、16px 的 IDEA 官方图标
 * （`icons.tsx`）、无卡片无阴影、只用 `--dsw-*` 令牌（图标自身的 IDEA 调色板除外）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  OPEN_DEVTOOLS_SETTINGS_TAB_EVENT,
  type OpenDevtoolsSettingsTabDetail,
} from '@zhangzhian/dsh-ide-shared/settings-tab'
import {
  IconChevronRightOutlineRegular,
  IconCloseOutlineMedium,
  IconEllipsisOutlineMedium,
  IconPlayOutlineRegular,
  IconRefreshOutlineMedium,
  IconSettingsOutlineMedium,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  GradleDependency,
  GradleModel,
  GradleTask,
} from '../contract.js'
import {
  IconGradleCollapseAll,
  IconGradleExpandAll,
  IconGradleLibrary,
  IconGradleLibraryFolder,
  IconGradleOffline,
  IconGradleProject,
  IconGradleTask,
  IconGradleTaskGroup,
} from './icons.js'
import {
  TREE_ROW_HEIGHT,
  TREE_VIRTUALIZE_THRESHOLD,
  branchTarget,
  collapseAllState,
  expandAllState,
  buildFileOf,
  configurationRowKey,
  copyAsCli,
  dependenciesNodeRowKey,
  dependencyConfigurationsOf,
  dependencyStateKey,
  hasCollapseState,
  initialCollapseState,
  isRowExpanded,
  rovingRowKey,
  saveCollapseState,
  collapseStateOf,
  stepRowKey,
  taskRowKey,
  toggleCollapse,
  treeRows,
  visibleRowWindow,
  type GradleCollapseState,
  type GradleDependencyState,
  type GradleRow,
  type GradleRowKind,
  type RowWindow,
} from './gradle-view.js'
import { backgroundTasks } from './background.js'
import { gradleClient } from './remote.js'
import {
  executeGradleSelection,
  gradleSelectionSnapshot,
  setGradleSelection,
} from './gradle-action.js'
import { t, tShared } from './locale/index.js'
import { installGradlePaneStyles } from './styles.js'

// ── 兄弟 bundle 的可选能力（结构类型；缺席时入口禁用，绝不抛） ──────────────

/** 「跳到文件某一行」的能力（文件插件提供，Maven 页同一套）。 */
export interface FilesNavFace {
  readonly openAt: (sessionId: string, path: string, line: number) => void
}

/** 文件导航查找器（`index.tsx` 装 getter：files 的 provide 可能晚于本插件 apply）。 */
let filesNavLookup: (() => FilesNavFace | undefined) | undefined

/**
 * 安装/卸载文件导航能力。
 * @param next - getter；undefined = 卸载。
 */
export function installFilesNav(next: typeof filesNavLookup): void {
  filesNavLookup = next
}

/** 「打开项目配置」的能力（工作台提供）。 */
export interface ProjectConfigOpenFace {
  readonly open: (
    sessionId: string,
    group?: 'toolchain' | 'env' | 'run' | 'language',
  ) => string | undefined
}

/** 项目配置打开入口的查找器。 */
let projectConfigLookup: (() => ProjectConfigOpenFace | undefined) | undefined

/**
 * 安装/卸载项目配置打开入口。
 * @param next - getter；undefined = 卸载。
 */
export function installProjectConfigOpen(next: typeof projectConfigLookup): void {
  projectConfigLookup = next
}

/** 环境与工具链设置页的页签 id（工作台在 `devtools.settings.tab` 注册的值）。 */
const ENVIRONMENT_SETTINGS_TAB = 'devtools.environment'

/**
 * 打开「环境与工具链」设置页并定位到 Gradle（全局设置 `toolchain.gradle.command`）。
 *
 * 用共享的 CustomEvent 字符串契约：设置外壳在 `dsh-devtools-settings` bundle 里，
 * 跨 bundle 不能 import。
 */
export function openGradleSettings(): void {
  if (typeof window === 'undefined') return
  try {
    const detail: OpenDevtoolsSettingsTabDetail = {
      tabId: ENVIRONMENT_SETTINGS_TAB,
      targetId: 'gradle',
    }
    window.dispatchEvent(
      new CustomEvent<OpenDevtoolsSettingsTabDetail>(OPEN_DEVTOOLS_SETTINGS_TAB_EVENT, { detail }),
    )
  } catch {
    // 事件面不可用（SSR / 测试桩）不能把「点一下」变成异常。
  }
}

/**
 * 把未知错误收敛成一行可读文本。
 * @param cause - 抛出值。
 * @returns 文本。
 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 树行缩进：12px 起步、19px/级（按 IDEA 的树量出来的：一级行离面板边 ~12px，
 * 每深一层多 ~19px；level 是 1-based 的树层级）。
 * @param level - 树层级。
 * @returns 左内边距（px）。
 */
function rowIndent(level: number): number {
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

/** 图标动作按钮（24×24；icon-only 必须有 aria-label/title）。 */
function IconAction({
  icon,
  label,
  onClick,
  disabled = false,
  pressed,
  tabIndex,
}: {
  readonly icon: ReactNode
  readonly label: string
  readonly onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void
  readonly disabled?: boolean
  /** 开关型按钮（离线模式）：`aria-pressed` + 按下态底色。 */
  readonly pressed?: boolean
  /**
   * Tab 序列里的位置。树行内的动作按钮一律 -1：整棵树的 Tab 入口只有 roving 行；
   * 工具栏这种独立按钮不传（保持浏览器默认）。
   */
  readonly tabIndex?: number
}): ReactNode {
  return (
    <button
      type="button"
      className={`dsh-gradle-icon-btn${pressed === true ? ' is-active' : ''}`}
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

/**
 * 树行左侧的 IDEA 官方字形（16px）。
 * @param kind - 行种类。
 * @returns 字形；状态行没有图标。
 */
function rowIcon(kind: GradleRowKind): ReactNode {
  const className = 'dsh-gradle-glyph'
  switch (kind) {
    case 'project':
      return <IconGradleProject className={className} />
    case 'tasks':
    case 'group':
      return <IconGradleTaskGroup className={className} />
    case 'task':
      return <IconGradleTask className={className} />
    case 'dependencies':
    case 'configuration':
      return <IconGradleLibraryFolder className={className} />
    case 'dependency':
      return <IconGradleLibrary className={className} />
    case 'note':
      return null
  }
}

// ── 树（APG tree 实现） ───────────────────────────────────────────────────

/** 树组件的渲染输入。 */
interface GradleTreeProps {
  readonly rows: readonly GradleRow[]
  readonly selectedKey?: string | undefined
  /** 超过阈值只渲染视口 ± 缓冲（行高固定，统一树）。 */
  readonly virtual?: boolean
  readonly onToggle: (row: GradleRow) => void
  /** 单击任务行（选中；工具动作没有 runId 时读它）。 */
  readonly onSelectTask?: (task: GradleTask) => void
  /** 双击 / Enter / 行内 play。 */
  readonly onRunTask?: (task: GradleTask) => void
  /** 右键菜单（任务行 / 依赖行）。 */
  readonly onMenu?: (row: GradleRow, x: number, y: number, anchor: HTMLElement | undefined) => void
  /** 状态行上的「重试」（只对失败的 configuration 有意义）。 */
  readonly onRetryNote?: (row: GradleRow) => void
}

/**
 * 有右键菜单的行：任务行（执行/复制/定位/刷新）与依赖行（定位声明）。
 * @param row - 树行。
 * @returns 该行支持右键菜单时为 true。
 */
function isMenuRow(row: GradleRow): boolean {
  return row.kind === 'task' || row.kind === 'dependency'
}

/**
 * 状态行的文案（状态种类 → 当前语言）。
 * @param row - 状态行。
 * @returns 文案。
 */
function noteText(row: GradleRow): string {
  const note = row.note
  if (note === undefined) return row.label
  const configuration = row.configuration?.name ?? ''
  switch (note.kind) {
    case 'loading':
      return t('gradle.deps.loading')
    case 'empty':
      return t('gradle.deps.empty', { p1: configuration })
    case 'truncated':
      return t('gradle.deps.truncated')
    case 'notResolvable':
      return t('gradle.deps.notResolvable', { p1: configuration })
    case 'error':
      return t('gradle.deps.failed', { p1: note.message ?? '' })
    case 'warning':
      return note.message ?? ''
  }
}

/**
 * 一行的显示文本：`Tasks` / `Dependencies` 两个固定节点跟着语言走（IDEA 里它们是
 * 节点名，不是用户数据），其余行就是行自己的标签。
 * @param row - 树行。
 * @returns 文案。
 */
function rowText(row: GradleRow): string {
  switch (row.kind) {
    case 'tasks':
      return t('gradle.tasks')
    case 'dependencies':
      return t('gradle.dependencies')
    case 'note':
      return noteText(row)
    default:
      return row.label
  }
}

/**
 * APG tree（roving tabindex + 方向键；行元素本身是 treeitem）。
 *
 * 键盘导航在**当前渲染出来的行**上算（虚拟化只渲染窗口内的行）：焦点永远落在一个
 * 真实存在的 DOM 行上，不会指向被藏掉的节点。
 */
function GradleTree(props: GradleTreeProps): ReactNode {
  const treeRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  /** roving tabindex 的当前行；undefined = 还没进过树，用第一行兜底。 */
  const [activeKey, setActiveKey] = useState<string | undefined>(undefined)
  const [range, setRange] = useState<RowWindow>({ start: 0, end: props.rows.length })

  const virtualized = props.virtual === true && props.rows.length > TREE_VIRTUALIZE_THRESHOLD
  const visibleRows = virtualized
    ? props.rows.slice(Math.min(range.start, props.rows.length), Math.min(range.end, props.rows.length))
    : props.rows
  const effectiveKey = rovingRowKey(visibleRows, activeKey)

  /**
   * 量一次可见窗口（固定行高，只需要知道已经滚过多少像素 + 视口高度）。
   */
  const measure = useCallback((): void => {
    if (!virtualized) {
      setRange((previous) =>
        previous.start === 0 && previous.end === props.rows.length
          ? previous
          : { start: 0, end: props.rows.length },
      )
      return
    }
    const list = listRef.current
    if (list === null) return
    const scroller = list.closest('.dsh-gradle-scroll')
    const scrollerElement = scroller instanceof HTMLElement ? scroller : null
    if (scrollerElement === null) return
    const listRect = list.getBoundingClientRect()
    const scrollRect = scrollerElement.getBoundingClientRect()
    const scrollTop = Math.max(0, scrollRect.top - listRect.top)
    const viewportTop = Math.max(listRect.top, scrollRect.top)
    const viewportBottom = Math.min(listRect.bottom, scrollRect.bottom)
    const next = visibleRowWindow({
      total: props.rows.length,
      scrollTop,
      viewportHeight: Math.max(0, viewportBottom - viewportTop),
    })
    setRange((previous) =>
      previous.start === next.start && previous.end === next.end ? previous : next,
    )
  }, [props.rows.length, virtualized])

  useLayoutEffect(() => {
    measure()
    const list = listRef.current
    const scroller = list?.closest('.dsh-gradle-scroll')
    const scrollerElement = scroller instanceof HTMLElement ? scroller : null
    scrollerElement?.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    return () => {
      scrollerElement?.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
    }
  }, [measure])

  /**
   * 把焦点放到某一行（行元素才是 treeitem；行内按钮 tabIndex=-1 不抢焦点）。
   * @param key - 行 key。
   */
  const focusRow = (key: string): void => {
    const root = treeRef.current
    if (root === null) return
    const target = Array.from(root.querySelectorAll<HTMLElement>('[data-gradle-key]')).find(
      (element) => element.dataset.gradleKey === key,
    )
    if (target === undefined) return
    setActiveKey(key)
    target.focus()
  }

  /**
   * 焦点落进树：点行内按钮（tabIndex=-1 仍可鼠标聚焦）也归到它所属的 treeitem。
   * @param event - React focus（focusin）事件。
   */
  const handleFocus = (event: ReactFocusEvent<HTMLDivElement>): void => {
    const target =
      event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-gradle-key]') : null
    const key = target?.dataset.gradleKey
    if (key !== undefined && key !== activeKey) setActiveKey(key)
  }

  /**
   * 树级键盘处理（只处理方向键；Enter/Space/ContextMenu 由行自己处理并标记
   * `defaultPrevented`）。
   * @param event - React 键盘事件。
   */
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    const root = treeRef.current
    if (root === null) return
    const target =
      event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-gradle-key]') : null
    if (target === null || !root.contains(target)) return
    const key = target.dataset.gradleKey
    if (key === undefined) return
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
      const next = stepRowKey(visibleRows, key, step)
      if (next === undefined) return
      event.preventDefault()
      focusRow(next)
      return
    }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    const branch = branchTarget(visibleRows, key, event.key === 'ArrowRight' ? 'right' : 'left')
    if (branch === undefined) return
    event.preventDefault()
    if (branch.action === 'focus') {
      focusRow(branch.key)
      return
    }
    const row = props.rows.find((candidate) => candidate.key === key)
    if (row !== undefined) props.onToggle(row)
  }

  /**
   * 一行的激活语义（Enter/Space）：任务执行；可展开行折叠/展开；叶子不动。
   * @param row - 行。
   */
  const activate = (row: GradleRow): void => {
    if (row.kind === 'task' && row.task !== undefined && props.onRunTask !== undefined) {
      props.onRunTask(row.task)
      return
    }
    if (row.hasChildren) props.onToggle(row)
  }

  /**
   * 单击行内容。
   * @param row - 行。
   */
  const clickRow = (row: GradleRow): void => {
    setActiveKey(row.key)
    if (row.kind === 'task' && row.task !== undefined) {
      props.onSelectTask?.(row.task)
      return
    }
    if (row.hasChildren) props.onToggle(row)
  }

  return (
    <div
      className="dsh-gradle-tree"
      role="tree"
      aria-label={t('gradle.title')}
      aria-multiselectable={false}
      ref={(element) => {
        treeRef.current = element
        listRef.current = element
      }}
      onFocus={handleFocus}
      onKeyDown={handleKeyDown}
      style={
        virtualized
          ? { position: 'relative', height: `${String(props.rows.length * TREE_ROW_HEIGHT)}px` }
          : undefined
      }
    >
      {visibleRows.map((row, offset) => {
        const index = virtualized ? Math.min(range.start, props.rows.length) + offset : offset
        const selected = props.selectedKey === row.key
        const expandable = row.hasChildren
        const note = row.note
        return (
          <div
            key={row.key}
            className="dsh-gradle-tree-node"
            role="treeitem"
            aria-level={row.level}
            aria-expanded={expandable ? row.expanded : undefined}
            aria-selected={row.kind === 'note' ? undefined : selected}
            aria-disabled={row.kind === 'note' ? true : undefined}
            aria-label={rowText(row)}
            data-gradle-key={row.key}
            tabIndex={rovingTabIndex(row.key, effectiveKey)}
            style={
              virtualized
                ? {
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    top: `${String(index * TREE_ROW_HEIGHT)}px`,
                    height: `${String(TREE_ROW_HEIGHT)}px`,
                  }
                : undefined
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                setActiveKey(row.key)
                activate(row)
                return
              }
              if (props.onMenu === undefined || !isMenuRow(row)) return
              if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
              event.preventDefault()
              const rect = event.currentTarget.getBoundingClientRect()
              props.onMenu(row, rect.left, rect.bottom + 2, event.currentTarget)
            }}
          >
            <div
              className={`dsh-gradle-row dsh-gradle-row--${row.kind}${selected ? ' is-selected' : ''}${
                note === undefined ? '' : ` is-${note.kind}`
              }${row.dependency?.unresolved === true ? ' is-unresolved' : ''}`}
              style={{ paddingLeft: `${String(rowIndent(row.level))}px` }}
              onContextMenu={(event) => {
                if (props.onMenu === undefined || !isMenuRow(row)) return
                event.preventDefault()
                event.stopPropagation()
                props.onMenu(row, event.clientX, event.clientY, event.currentTarget)
              }}
              onClick={() => clickRow(row)}
              onDoubleClick={() => {
                if (row.kind === 'task' && row.task !== undefined) props.onRunTask?.(row.task)
              }}
            >
              {expandable ? (
                <button
                  type="button"
                  tabIndex={-1}
                  className={`dsh-gradle-chevron${row.expanded ? ' is-open' : ''}`}
                  aria-label={`${row.expanded ? tShared('collapse') : tShared('expand')} ${row.label}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    props.onToggle(row)
                  }}
                >
                  <IconChevronRightOutlineRegular size={12} />
                </button>
              ) : (
                <span className="dsh-gradle-chevron-spacer" aria-hidden="true" />
              )}
              {note === undefined ? (
                <>
                  <span className="dsh-gradle-row-icon" aria-hidden="true">
                    {rowIcon(row.kind)}
                  </span>
                  <span className="dsh-gradle-row-label" title={row.title}>
                    {rowText(row)}
                  </span>
                </>
              ) : (
                <>
                  <span className="dsh-gradle-row-icon" aria-hidden="true" />
                  <span className="dsh-gradle-row-label" title={row.label}>
                    {noteText(row)}
                  </span>
                  {note.retry ? (
                    <button
                      type="button"
                      tabIndex={-1}
                      className="dsh-gradle-link dsh-gradle-row-retry"
                      onClick={(event) => {
                        event.stopPropagation()
                        props.onRetryNote?.(row)
                      }}
                    >
                      {t('gradle.error.retry')}
                    </button>
                  ) : null}
                </>
              )}
              {row.kind === 'task' && row.task !== undefined && props.onRunTask !== undefined ? (
                <span className="dsh-gradle-row-actions">
                  <IconAction
                    icon={<IconPlayOutlineRegular size={14} />}
                    label={`${t('gradle.run')} ${row.label}`}
                    tabIndex={-1}
                    onClick={() => {
                      if (row.task !== undefined) props.onRunTask?.(row.task)
                    }}
                  />
                </span>
              ) : null}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** 树视图的渲染输入（SSR 结构测试直接渲染它）。 */
export interface GradleTreeViewProps {
  readonly rows: readonly GradleRow[]
  readonly selectedKey: string | undefined
  readonly onToggle: (row: GradleRow) => void
  readonly onSelectTask?: (task: GradleTask) => void
  readonly onRunTask?: (task: GradleTask) => void
  readonly onMenu?: (row: GradleRow, x: number, y: number, anchor: HTMLElement | undefined) => void
  readonly onRetryNote?: (row: GradleRow) => void
}

/**
 * Gradle 工具窗的整棵树（工程 → Tasks / Dependencies → …）。
 * @param props - 见 {@link GradleTreeViewProps}。
 * @returns 树。
 */
export function GradleTreeView(props: GradleTreeViewProps): ReactNode {
  return (
    <GradleTree
      rows={props.rows}
      selectedKey={props.selectedKey}
      virtual
      onToggle={props.onToggle}
      {...(props.onSelectTask === undefined ? {} : { onSelectTask: props.onSelectTask })}
      {...(props.onRunTask === undefined ? {} : { onRunTask: props.onRunTask })}
      {...(props.onMenu === undefined ? {} : { onMenu: props.onMenu })}
      {...(props.onRetryNote === undefined ? {} : { onRetryNote: props.onRetryNote })}
    />
  )
}

// ── 右键菜单（portal 到 body；不受面板滚动容器裁切） ──────────────────────

/** 菜单项（面板内自绘；不引入新的客户端种子模块依赖）。 */
interface GradleMenuItem {
  readonly id: string
  readonly label: string
  readonly hint?: string
  /** 能力缺席（没装文件插件）时保留条目但禁用 —— 用户知道「有这件事」。 */
  readonly disabled?: boolean
  readonly onSelect: () => void
}

/** 菜单锚点（视口坐标）。 */
interface MenuAnchor {
  readonly x: number
  readonly y: number
}

/**
 * 任务右键菜单。
 * @param props - 锚点 / 菜单项 / 关闭回调。
 * @returns 菜单（SSR 时 null）。
 */
function GradleContextMenu({
  anchor,
  items,
  onClose,
}: {
  readonly anchor: MenuAnchor
  readonly items: readonly GradleMenuItem[]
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

  // 打开后焦点进第一项；点菜单外 / Esc 关闭。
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
      className="dsh-gradle-menu"
      role="menu"
      aria-label={t('gradle.title')}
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
          // 菜单打开时 Tab 不该跑出菜单：关掉并把焦点还给行。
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
          className="dsh-gradle-menu-item"
          title={item.hint}
          disabled={item.disabled === true}
          aria-disabled={item.disabled === true}
          onFocus={() => setActiveIndex(index)}
          onClick={() => {
            if (item.disabled === true) return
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

// ── 守护进程弹层（`gradle --status` / `--stop`） ─────────────────────────

/** 守护进程弹层的渲染输入。 */
interface GradleDaemonPanelProps {
  readonly anchor: MenuAnchor
  readonly text: string
  readonly busy: boolean
  readonly error: string | undefined
  readonly onStop: () => void
  readonly onClose: () => void
}

/**
 * 守护进程弹层：显示 `gradle --status` 的原文，并提供「停止守护进程」。
 *
 * 与右键菜单同一套定位/关闭语义（portal 到 body、贴边翻转、点外 / Esc 关闭）——
 * 面板在窄栏里，弹层不能被滚动容器裁掉。
 * @param props - 见 {@link GradleDaemonPanelProps}。
 * @returns 弹层（SSR 时 null）。
 */
function GradleDaemonPanel(props: GradleDaemonPanelProps): ReactNode {
  const panelRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<MenuAnchor | undefined>(undefined)

  useLayoutEffect(() => {
    const element = panelRef.current
    if (element === null) return
    const rect = element.getBoundingClientRect()
    const margin = 6
    const left = Math.max(margin, Math.min(props.anchor.x, window.innerWidth - rect.width - margin))
    const top = Math.max(margin, Math.min(props.anchor.y, window.innerHeight - rect.height - margin))
    setPosition({ x: left, y: top })
  }, [props.anchor.x, props.anchor.y])

  useEffect(() => {
    /**
     * 点外部关闭。
     * @param event - pointerdown。
     */
    const onPointerDown = (event: PointerEvent): void => {
      if (panelRef.current?.contains(event.target as Node) === true) return
      props.onClose()
    }
    /**
     * Esc 关闭。
     * @param event - keydown。
     */
    const onDocumentKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      props.onClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onDocumentKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onDocumentKeyDown)
    }
  }, [props])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={panelRef}
      className="dsh-gradle-popover"
      role="dialog"
      aria-label={t('gradle.daemons.title')}
      style={{
        left: `${String(position?.x ?? props.anchor.x)}px`,
        top: `${String(position?.y ?? props.anchor.y)}px`,
        visibility: position === undefined ? 'hidden' : 'visible',
      }}
    >
      <div className="dsh-gradle-popover-head">
        <span className="dsh-gradle-popover-title">{t('gradle.daemons.title')}</span>
        <IconAction
          icon={<IconCloseOutlineMedium size={12} />}
          label={t('gradle.daemons.close')}
          onClick={props.onClose}
        />
      </div>
      <pre className="dsh-gradle-popover-body">
        {props.error !== undefined
          ? props.error
          : props.busy
            ? t('gradle.daemons.loading')
            : props.text === ''
              ? t('gradle.daemons.empty')
              : props.text}
      </pre>
      <div className="dsh-gradle-popover-actions">
        <button type="button" className="dsh-gradle-button" disabled={props.busy} onClick={props.onStop}>
          {t('gradle.daemons.stop')}
        </button>
      </div>
    </div>,
    document.body,
  )
}

// ── 面板 ──────────────────────────────────────────────────────────────────

/** 面板 props（开发面板会话级子槽注入 `sessionId`）。 */
export interface GradlePaneProps {
  /** 目标会话（Remote 调用拿它换工作区作用域）。 */
  readonly sessionId: string
}

/** 面板的四个状态。 */
type PanePhase = 'loading' | 'empty' | 'error' | 'ready'

/**
 * 「Gradle」工具窗。
 * @param props - 见 {@link GradlePaneProps}。
 * @returns 面板。
 */
export function GradlePane({ sessionId }: GradlePaneProps): ReactNode {
  installGradlePaneStyles()
  const [phase, setPhase] = useState<PanePhase>('loading')
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const [model, setModel] = useState<GradleModel | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  /** 失败时的可展开输出（模型 warnings 的 message；「查看输出」的内容）。 */
  const [output, setOutput] = useState<string | undefined>(undefined)
  const [showOutput, setShowOutput] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [installing, setInstalling] = useState(false)
  /** 工作区级离线开关（工具栏按钮；存 `.dshremote/gradle/settings.json`）。 */
  const [offline, setOffline] = useState(false)
  const offlineRef = useRef(offline)
  offlineRef.current = offline
  /** 守护进程弹层（`--status` / `--stop` 的原始输出）。 */
  const [daemon, setDaemon] = useState<
    | { readonly anchor: MenuAnchor; readonly text: string; readonly busy: boolean; readonly error?: string }
    | undefined
  >(undefined)
  /** 工具栏「更多」菜单的锚点。 */
  const [toolsMenu, setToolsMenu] = useState<MenuAnchor | undefined>(undefined)
  const toolsAnchorRef = useRef<MenuAnchor | undefined>(undefined)
  const [collapse, setCollapse] = useState<GradleCollapseState>(() => collapseStateOf(sessionId))
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined)
  const [menu, setMenu] = useState<
    | { readonly row: GradleRow; readonly x: number; readonly y: number }
    | undefined
  >(undefined)
  const menuAnchorRef = useRef<HTMLElement | undefined>(undefined)
  const [depStates, setDepStates] = useState<Readonly<Record<string, GradleDependencyState>>>({})
  const depStatesRef = useRef(depStates)
  depStatesRef.current = depStates
  const collapseRef = useRef(collapse)
  collapseRef.current = collapse
  /** 模型加载的代际：Reload / 切会话后旧响应直接丢弃。 */
  const generation = useRef(0)
  /** 在飞的依赖请求（Reload / 卸载要真的取消）。 */
  const depControllers = useRef(new Map<string, AbortController>())

  /** 当前刷新任务的 id（底部后台任务条用；undefined = 没有在刷新）。 */
  const reloadTaskRef = useRef<string | undefined>(undefined)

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
      backgroundTasks()?.finish(id, state, detail)
    },
    [],
  )

  /**
   * 把已加载的依赖结果标成 stale：界面**继续显示旧树**，后台重取回来再替换
   * （刷新时不闪、不塌）。
   */
  const markDependenciesStale = useCallback((): void => {
    setDepStates((previous) => {
      let changed = false
      const next: Record<string, GradleDependencyState> = {}
      for (const [key, state] of Object.entries(previous)) {
        if (state.kind === 'ready') {
          next[key] = { ...state, stale: true }
          changed = true
        } else {
          next[key] = state
        }
      }
      return changed ? next : previous
    })
  }, [])

  /** 取消所有在飞的依赖请求（abort → 宿主 terminate）。 */
  const abortDependencies = useCallback((): void => {
    for (const controller of depControllers.current.values()) controller.abort()
    depControllers.current.clear()
  }, [])

  useEffect(() => () => abortDependencies(), [abortDependencies])

  /**
   * 丢一次依赖结果（只接受当前代际、未被取消的响应）。
   * @param key - 状态键（项目 + configuration）。
   * @param state - 新状态。
   */
  const settleDependencies = useCallback((key: string, state: GradleDependencyState): void => {
    setDepStates((previous) => ({ ...previous, [key]: state }))
  }, [])

  /**
   * 读模型（`refresh` 跳过宿主缓存；Reload 用）。
   * @param refresh - 是否强制刷新。
   */
  const load = useCallback(
    (refresh: boolean, quiet = false): void => {
      const client = gradleClient()
      if (client === undefined) {
        setPhase('error')
        setError(t('gradle.error.clientHost'))
        return
      }
      const current = generation.current + 1
      generation.current = current
      // 静默刷新：已经有模型时**不切成骨架**（整页闪一下正是刷新时最刺眼的东西）。
      if (!quiet || phaseRef.current !== 'ready') setPhase('loading')
      setError(undefined)
      setOutput(undefined)
      setShowOutput(false)
      /**
       * 只接受当前代际的响应。
       * @returns 是否仍是最新请求。
       */
      const alive = (): boolean => generation.current === current
      void client.devtoolsGradle.gradleDetect(sessionId).then(
        (probe) => {
          if (!alive()) return
          if (!probe.ok) {
            if (quiet) {
              finishReloadTask('failed', probe.error.message)
              return
            }
            setPhase('error')
            setError(probe.error.message)
            return
          }
          if (probe.value.source === 'none') {
            // 没有可用的 Gradle 命令：空态给下载 / 选路径 / 打开设置三个动作。
            // 判据是**命令来源**，不是 `gradle`（后者只表示「这是不是 Gradle 工程」）。
            setModel(undefined)
            setPhase('empty')
            return
          }
          void client.devtoolsGradle.gradleModel(sessionId, refresh).then(
            (result) => {
              if (!alive()) return
              if (!result.ok) {
                if (quiet) {
                  finishReloadTask('failed', result.error.message)
                  return
                }
                setPhase('error')
                setError(result.error.message)
                return
              }
              const next = result.value
              setModel(next)
              if (next.projects.length === 0) {
                const notConfigured = next.warnings.some(
                  (warning) => warning.code === 'gradle.not-configured',
                )
                if (notConfigured) {
                  setPhase('empty')
                  return
                }
                setPhase('error')
                setError(next.warnings[0]?.message ?? t('gradle.error.unknown'))
                setOutput(next.warnings.map((warning) => warning.message).join('\n'))
                return
              }
              setPhase('ready')
              setOutput(
                next.warnings.length === 0
                  ? undefined
                  : next.warnings.map((warning) => warning.message).join('\n'),
              )
              // 首次打开：分组与依赖 configuration 收起；关掉页签再打开沿用保存的折叠位。
              if (!hasCollapseState(sessionId)) setCollapse(initialCollapseState(next))
            },
            (cause: unknown) => {
              if (!alive()) return
              if (quiet) {
                finishReloadTask('failed', messageOf(cause))
                return
              }
              setPhase('error')
              setError(messageOf(cause))
            },
          )
        },
        (cause: unknown) => {
          if (!alive()) return
          if (quiet) {
            finishReloadTask('failed', messageOf(cause))
            return
          }
          setPhase('error')
          setError(messageOf(cause))
        },
      )
    },
    [sessionId],
  )

  useEffect(() => {
    load(false)
  }, [load])

  // 离线开关是工作区级设置：面板打开时读一次（读失败按「在线」处理）。
  useEffect(() => {
    const client = gradleClient()
    if (client === undefined) return
    void client.devtoolsGradle.gradleOffline(sessionId).then(
      (result) => {
        if (!result.ok) return
        setOffline(result.value.offline)
        offlineRef.current = result.value.offline
      },
      () => undefined,
    )
  }, [sessionId])

  // 折叠状态放模块级 Map（键 sessionId）：关页签再打开还在，跨会话不串味。
  useEffect(() => {
    if (model === undefined) return
    saveCollapseState(sessionId, collapse)
  }, [collapse, model, sessionId])

  /**
   * 复制一段文本（失败给可读提示）。
   * @param text - 文本。
   */
  const copyText = useCallback((text: string): void => {
    void writeClipboard(text).then(
      (ok) => setNotice(ok ? tShared('copied') : t('gradle.copy.failed', { p1: 'clipboard unavailable' })),
      (cause: unknown) => setNotice(t('gradle.copy.failed', { p1: messageOf(cause) })),
    )
  }, [])

  /**
   * 执行一个任务（走工具动作同一条链路：成功后由它打开「构建」窗）。
   * @param task - 任务。
   */
  const runTask = useCallback(
    (task: GradleTask): void => {
      setSelectedKey(taskRowKey(task))
      const input = { projectPath: task.projectPath, tasks: [task.name] }
      setGradleSelection(input)
      void executeGradleSelection(sessionId, input).then((outcome) => {
        if (!outcome.ok) {
          setNotice(t('gradle.run.failed', { p1: outcome.reason ?? '?' }))
          return
        }
        setNotice(t('gradle.run.started', { p1: task.path }))
      })
    },
    [sessionId],
  )

  /**
   * 在项目**实际**构建文件里定位任务（宿主模型给了 `buildFile`；Kotlin DSL 工程
   * 不再打开一个根本不存在的 build.gradle）。任务没有声明行信息，打开第 1 行。
   * @param task - 任务。
   */
  const revealTask = useCallback(
    (task: GradleTask): void => {
      const nav = filesNavLookup?.()
      if (nav === undefined) return
      const target = buildFileOf(model, task.projectPath)
      if (target === undefined) return
      nav.openAt(sessionId, target, 1)
    },
    [model, sessionId],
  )

  /**
   * 在构建文件里定位一个依赖行（host 扫 `group:name` 字面量给行号，best-effort）。
   * @param projectPath - 依赖所属工程。
   * @param dependency - 依赖行。
   */
  const revealDependency = useCallback(
    (projectPath: string, dependency: GradleDependency): void => {
      const nav = filesNavLookup?.()
      if (nav === undefined) return
      const client = gradleClient()
      if (client === undefined) return
      const project = model?.projects.find((candidate) => candidate.path === projectPath)
      const coordinates =
        dependency.version === undefined || dependency.version === ''
          ? `${dependency.group}:${dependency.name}`
          : `${dependency.group}:${dependency.name}:${dependency.version}`
      void client.devtoolsGradle.gradleReveal(sessionId, project?.dir ?? '', coordinates).then(
        (result) => {
          if (!result.ok || result.value === undefined) {
            setNotice(t('gradle.context.revealMissing'))
            return
          }
          nav.openAt(sessionId, result.value.path, result.value.line)
        },
        () => setNotice(t('gradle.context.revealMissing')),
      )
    },
    [model, sessionId],
  )

  /**
   * 折叠/展开一行（依赖 configuration 展开时由下面的 effect 触发加载）。
   * @param row - 行。
   */
  const toggleRow = useCallback((row: GradleRow): void => {
    // 依赖节点默认收起（逐层展开，IDEA 的形状）；其余行默认展开。
    setCollapse((previous) => toggleCollapse(previous, row.key, row.kind !== 'dependency'))
  }, [])

  /**
   * 选中一个任务：写进执行选择 store（工具动作无 runId 时读它）。
   * @param task - 任务。
   */
  const selectTask = useCallback((task: GradleTask): void => {
    setSelectedKey(taskRowKey(task))
    setGradleSelection({ projectPath: task.projectPath, tasks: [task.name] })
  }, [])

  /**
   * 打开一行的右键菜单（任务行 / 依赖行）。
   * @param row - 树行。
   * @param x - 视口 x。
   * @param y - 视口 y。
   * @param anchor - 关闭后回焦的元素。
   */
  const openRowMenu = useCallback(
    (row: GradleRow, x: number, y: number, anchor: HTMLElement | undefined): void => {
      if (row.task !== undefined) setSelectedKey(taskRowKey(row.task))
      menuAnchorRef.current = anchor
      setMenu({ row, x, y })
    },
    [],
  )

  /** 关闭右键菜单并把焦点还给任务行。 */
  const closeRowMenu = useCallback((): void => {
    setMenu(undefined)
    const anchor = menuAnchorRef.current
    menuAnchorRef.current = undefined
    anchor?.focus()
  }, [])

  const configurations = useMemo(() => dependencyConfigurationsOf(model), [model])
  const rowList = useMemo(
    () => treeRows({ model, collapse, dependencyStates: depStates }),
    [model, collapse, depStates],
  )

  // 展开的 configuration → 按需拉一次依赖（解析**该行所属工程**的 configuration）。
  // Reload 清空状态后会在这里自动重拉；非 resolvable 的 configuration 不发请求
  // （宿主只会回一条告警）。
  useEffect(() => {
    if (phase !== 'ready' || model === undefined) return
    const client = gradleClient()
    if (client === undefined) return
    for (const project of model.projects) {
      if (!isRowExpanded(collapse, dependenciesNodeRowKey(project.path))) continue
      for (const configuration of configurations) {
        if (!isRowExpanded(collapse, configurationRowKey(project.path, configuration.name))) continue
        if (!configuration.resolvable) continue
        const key = dependencyStateKey(project.path, configuration.name)
        const existing = depStatesRef.current[key]
        const stale = existing?.kind === 'ready' && existing.stale === true
        if (existing !== undefined && !stale) continue
        const controller = new AbortController()
        depControllers.current.set(key, controller)
        // 刷新后的 stale 结果：**保留旧树**在屏幕上，请求回来再替换（不闪）。
        if (!stale) settleDependencies(key, { kind: 'loading' })
        void client.devtoolsGradle
          .gradleDependencies(sessionId, project.path, configuration.name, controller.signal)
          .then(
            (result) => {
              depControllers.current.delete(key)
              if (controller.signal.aborted) return
              settleDependencies(
                key,
                result.ok
                  ? { kind: 'ready', view: result.value }
                  : { kind: 'error', message: result.error.message },
              )
            },
            (cause: unknown) => {
              depControllers.current.delete(key)
              if (controller.signal.aborted) return
              settleDependencies(key, { kind: 'error', message: messageOf(cause) })
            },
          )
      }
    }
  }, [collapse, configurations, depStates, model, phase, sessionId, settleDependencies])

  /**
   * 重试一个 configuration 的依赖加载（清掉错误状态 → effect 自动重发）。
   * @param row - 状态行（带项目与 configuration）。
   */
  const retryDependencies = useCallback((row: GradleRow): void => {
    const name = row.configuration?.name
    if (row.projectPath === undefined || name === undefined) return
    const key = dependencyStateKey(row.projectPath, name)
    setDepStates((previous) => {
      if (previous[key] === undefined) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
  }, [])

  /**
   * Reload：取消在飞的依赖请求、清依赖缓存、带 refresh 重拉模型；折叠状态保留。
   */
  const reload = useCallback((): void => {
    abortDependencies()
    const client = gradleClient()
    const taskId = `gradle:reload:${sessionId}`
    reloadTaskRef.current = taskId
    // 刷新是**后台任务**：进度进底部任务条，面板不切骨架、不弹提示条（不闪、不抖）。
    backgroundTasks()?.begin({
      id: taskId,
      sessionId,
      title: t('gradle.reloadTask'),
      detail: t('gradle.resolving'),
    })
    load(true, true)
    if (client === undefined) {
      finishReloadTask('failed', t('gradle.error.clientHost'))
      return
    }
    // Reload = 重读构建文件 + **解析并下载依赖**（IDEA 的 Reload All）。
    // 模型查询不解析依赖（ADR-0039），所以单独跑一次解析；失败的 configuration
    // 逐条给原因（进任务条，不打断面板）。
    void client.devtoolsGradle.gradleResolve(sessionId).then(
      (result) => {
        markDependenciesStale()
        if (!result.ok) {
          finishReloadTask('failed', result.error.message)
          return
        }
        const warnings = result.value.warnings
        if (!result.value.ok || warnings.length > 0) {
          finishReloadTask('failed', warnings[0]?.message ?? 'gradle')
          return
        }
        finishReloadTask('succeeded')
      },
      (cause: unknown) => {
        markDependenciesStale()
        finishReloadTask('failed', messageOf(cause))
      },
    )
  }, [abortDependencies, finishReloadTask, load, markDependenciesStale, sessionId])

  /**
   * 切换离线模式：乐观更新 + 落盘；成功后重读模型并重新解析（新的 `--offline`
   * 会立刻作用到模型 / 依赖 / 执行三条链路）。
   */
  const toggleOffline = useCallback((): void => {
    const client = gradleClient()
    if (client === undefined) return
    const next = !offlineRef.current
    setOffline(next)
    offlineRef.current = next
    void client.devtoolsGradle.gradleOfflineSet(sessionId, next).then(
      (result) => {
        if (!result.ok) {
          setOffline(!next)
          offlineRef.current = !next
          setNotice(t('gradle.offline.failed', { p1: result.error.message }))
          return
        }
        setOffline(result.value.offline)
        offlineRef.current = result.value.offline
        reload()
      },
      (cause: unknown) => {
        setOffline(!next)
        offlineRef.current = !next
        setNotice(t('gradle.offline.failed', { p1: messageOf(cause) }))
      },
    )
  }, [reload, sessionId])

  /** 展开全部（依赖树也全部展开；只作用于已经加载出来的 configuration）。 */
  const expandAllRows = useCallback((): void => {
    setCollapse(
      expandAllState({
        model,
        collapse: collapseRef.current,
        dependencyStates: depStatesRef.current,
      }),
    )
  }, [model])

  /** 收起全部（工程 / Tasks / Dependencies / 分组 / configuration 一起收起）。 */
  const collapseAllRows = useCallback((): void => {
    setCollapse(collapseAllState(model))
  }, [model])

  /**
   * 打开工具栏「更多」菜单。
   * @param event - 点击事件（用按钮位置做锚点）。
   */
  const openToolsMenu = useCallback((event: ReactMouseEvent<HTMLButtonElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    const anchor = { x: rect.left, y: rect.bottom + 2 }
    toolsAnchorRef.current = anchor
    setToolsMenu(anchor)
  }, [])

  /**
   * 打开守护进程弹层并执行一次 `--status` / `--stop`。
   * @param action - status / stop。
   */
  const runDaemons = useCallback(
    (action: 'status' | 'stop'): void => {
      const anchor = toolsAnchorRef.current ?? { x: 24, y: 48 }
      setDaemon({ anchor, text: '', busy: true })
      const client = gradleClient()
      if (client === undefined) {
        setDaemon({ anchor, text: '', busy: false, error: t('gradle.error.clientHost') })
        return
      }
      void client.devtoolsGradle.gradleDaemon(sessionId, action).then(
        (result) => {
          if (!result.ok) {
            setDaemon({ anchor, text: '', busy: false, error: result.error.message })
            return
          }
          setDaemon({
            anchor,
            text: result.value.output,
            busy: false,
            ...(result.value.ok ? {} : { error: result.value.reason ?? '' }),
          })
        },
        (cause: unknown) => {
          setDaemon({ anchor, text: '', busy: false, error: messageOf(cause) })
        },
      )
    },
    [sessionId],
  )

  /**
   * 下载并安装默认版本的 Gradle（空态动作）。
   */
  const downloadGradle = useCallback((): void => {
    const client = gradleClient()
    if (client === undefined) {
      setNotice(t('gradle.error.clientHost'))
      return
    }
    setInstalling(true)
    setNotice(t('gradle.empty.downloading'))
    void client.devtoolsGradle.gradleInstall(sessionId).then(
      (result) => {
        setInstalling(false)
        if (!result.ok) {
          setNotice(t('gradle.empty.downloadFailed', { p1: result.error.message }))
          return
        }
        if (!result.value.ok) {
          setNotice(
            t('gradle.empty.downloadFailed', {
              p1: result.value.reason ?? result.value.stage ?? result.value.hint ?? '?',
            }),
          )
          return
        }
        setNotice(t('gradle.empty.downloaded'))
        load(true)
      },
      (cause: unknown) => {
        setInstalling(false)
        setNotice(t('gradle.empty.downloadFailed', { p1: messageOf(cause) }))
      },
    )
  }, [load, sessionId])

  /** 打开项目配置的工具链分组（选择 Gradle 路径）。 */
  const chooseGradlePath = useCallback((): void => {
    const face = projectConfigLookup?.()
    if (face === undefined) {
      setNotice(t('gradle.empty.noProjectConfig'))
      return
    }
    const reason = face.open(sessionId, 'toolchain')
    if (reason !== undefined) setNotice(reason)
  }, [sessionId])

  // 命令标签只认宿主给的（没有就不显示、也不让复制）—— 客户端不猜 `./gradlew`。
  const menuTask = menu?.row.task
  const cliText =
    model?.commandLabel === undefined || model.commandLabel === ''
      ? undefined
      : copyAsCli({
          command: model.commandLabel,
          tasks: menuTask === undefined ? [] : [menuTask.path],
        })

  // 右键菜单项按行种类拼：任务行给执行/复制/刷新，依赖行只给「在构建文件中定位」。
  const menuItems: GradleMenuItem[] = []
  if (menu !== undefined) {
    const navReady = filesNavLookup?.() !== undefined
    if (menuTask !== undefined) {
      const taskBuildFile = buildFileOf(model, menuTask.projectPath)
      menuItems.push(
        {
          id: 'run',
          label: `${t('gradle.context.run')} ${menuTask.name}`,
          hint: menuTask.path,
          onSelect: () => runTask(menuTask),
        },
        {
          id: 'copy-path',
          label: t('gradle.context.copyPath'),
          hint: menuTask.path,
          onSelect: () => copyText(menuTask.path),
        },
        {
          id: 'copy-cli',
          label: t('gradle.context.copyCli'),
          hint: cliText,
          disabled: cliText === undefined,
          onSelect: () => {
            if (cliText !== undefined) copyText(cliText)
          },
        },
        {
          id: 'reveal',
          label: t('gradle.context.reveal'),
          hint: navReady ? (taskBuildFile ?? '—') : t('gradle.context.revealUnavailable'),
          disabled: !navReady || taskBuildFile === undefined,
          onSelect: () => revealTask(menuTask),
        },
        {
          id: 'refresh',
          label: t('gradle.context.refresh'),
          onSelect: reload,
        },
      )
    } else if (menu.row.dependency !== undefined && menu.row.projectPath !== undefined) {
      const projectPath = menu.row.projectPath
      const dependency = menu.row.dependency
      const dependencyBuildFile = buildFileOf(model, projectPath)
      menuItems.push({
        id: 'reveal',
        label: t('gradle.context.reveal'),
        hint: navReady ? (dependencyBuildFile ?? '—') : t('gradle.context.revealUnavailable'),
        disabled: !navReady || dependencyBuildFile === undefined,
        onSelect: () => revealDependency(projectPath, dependency),
      })
    }
  }

  const warnings = model?.warnings ?? []
  const metaText = [
    model?.gradleVersion === undefined ? '' : t('gradle.version', { p1: model.gradleVersion }),
    model?.commandSource ?? '',
  ]
    .filter((part) => part !== '')
    .join(' · ')

  return (
    <div className="dsh-gradle" data-devtools-gradle="">
      <header className="dsh-gradle-header">
        <span className="dsh-gradle-title">{t('gradle.title')}</span>
        <span className="dsh-gradle-actions" role="toolbar" aria-label={t('gradle.title')}>
          <IconAction
            icon={<IconRefreshOutlineMedium size={16} />}
            label={metaText === '' ? t('gradle.reload') : `${t('gradle.reload')} — ${metaText}`}
            onClick={reload}
          />
          <IconAction
            icon={<IconGradleExpandAll size={16} />}
            label={t('gradle.expandAll')}
            disabled={phase !== 'ready'}
            onClick={expandAllRows}
          />
          <IconAction
            icon={<IconGradleCollapseAll size={16} />}
            label={t('gradle.collapseAll')}
            disabled={phase !== 'ready'}
            onClick={collapseAllRows}
          />
          <IconAction
            icon={<IconGradleOffline size={16} />}
            label={t('gradle.offline')}
            pressed={offline}
            onClick={toggleOffline}
          />
          <IconAction
            icon={<IconSettingsOutlineMedium size={16} />}
            label={t('gradle.settings')}
            onClick={openGradleSettings}
          />
          <IconAction
            icon={<IconEllipsisOutlineMedium size={16} />}
            label={t('gradle.more')}
            onClick={openToolsMenu}
          />
        </span>
      </header>

      {notice === undefined ? null : (
        <p className="dsh-gradle-notice" role="status" aria-live="polite">
          {notice}
        </p>
      )}

      {phase === 'loading' ? (
        <div className="dsh-gradle-skeleton" aria-busy="true" aria-label={t('gradle.loading')}>
          {[92, 68, 82, 54, 74, 48].map((width, index) => (
            <div className="dsh-gradle-skeleton-row" style={{ width: `${String(width)}%` }} key={index} />
          ))}
        </div>
      ) : null}

      {phase === 'empty' ? (
        <div className="dsh-gradle-empty">
          <p>{t('gradle.empty.notConfigured')}</p>
          <div className="dsh-gradle-empty-actions">
            <button
              type="button"
              className="dsh-gradle-button"
              disabled={installing}
              onClick={downloadGradle}
            >
              {installing ? t('gradle.empty.downloading') : t('gradle.empty.download')}
            </button>
            <button type="button" className="dsh-gradle-button" onClick={chooseGradlePath}>
              {t('gradle.empty.choosePath')}
            </button>
            <button type="button" className="dsh-gradle-link" onClick={openGradleSettings}>
              {t('gradle.empty.openSettings')}
            </button>
          </div>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div className="dsh-gradle-empty">
          <p className="dsh-gradle-note is-error" role="alert">
            {error ?? t('gradle.error.unknown')}
          </p>
          <div className="dsh-gradle-empty-actions">
            <button type="button" className="dsh-gradle-button" onClick={() => load(true)}>
              {t('gradle.error.retry')}
            </button>
            {output === undefined ? null : (
              <button
                type="button"
                className="dsh-gradle-link"
                aria-expanded={showOutput}
                onClick={() => setShowOutput((previous) => !previous)}
              >
                {t('gradle.error.viewOutput')}
              </button>
            )}
          </div>
          {showOutput && output !== undefined ? (
            <pre className="dsh-gradle-output">{output}</pre>
          ) : null}
        </div>
      ) : null}

      {phase === 'ready' ? (
        <>
          {warnings.length === 0 ? null : (
            <div className="dsh-gradle-warnings">
              {warnings.map((warning, index) => (
                <p className="dsh-gradle-note is-warning" key={`${warning.code}:${String(index)}`}>
                  {warning.message}
                </p>
              ))}
            </div>
          )}
          <div className="dsh-gradle-scroll">
            <GradleTreeView
              rows={rowList}
              selectedKey={selectedKey}
              onToggle={toggleRow}
              onSelectTask={selectTask}
              onRunTask={runTask}
              onMenu={openRowMenu}
              onRetryNote={retryDependencies}
            />
          </div>
        </>
      ) : null}

      {menu === undefined ? null : (
        <GradleContextMenu
          key={`${menu.row.key}:${String(menu.x)}:${String(menu.y)}`}
          anchor={{ x: menu.x, y: menu.y }}
          items={menuItems}
          onClose={closeRowMenu}
        />
      )}

      {toolsMenu === undefined ? null : (
        <GradleContextMenu
          anchor={toolsMenu}
          items={[
            {
              id: 'daemons-status',
              label: t('gradle.daemons.status'),
              onSelect: () => runDaemons('status'),
            },
            {
              id: 'daemons-stop',
              label: t('gradle.daemons.stop'),
              onSelect: () => runDaemons('stop'),
            },
          ]}
          onClose={() => setToolsMenu(undefined)}
        />
      )}

      {daemon === undefined ? null : (
        <GradleDaemonPanel
          anchor={daemon.anchor}
          text={daemon.text}
          busy={daemon.busy}
          error={daemon.error}
          onStop={() => runDaemons('stop')}
          onClose={() => setDaemon(undefined)}
        />
      )}
    </div>
  )
}
