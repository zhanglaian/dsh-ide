/**
 * **旧右栏页签 → 开发面板**的迁移（票 04 / 06，lead 裁决 D-B2-1）。
 *
 * ## 为什么是「打开清单 → 动作计划」而不是重写持久化布局
 *
 * B1 曾经实现过一个 plan 函数：输入是 `localStorage['dsh.sidebar-right.v1.*']`
 * 里的 saved layout、输出是改好的 saved layout。那个方案**不能用于执行** ——
 * 平台没有公开的"写回持久化布局"seam，直写私键被 D2 明确禁止。
 *
 * D-B2-1 把它换成：输入 = 当前会话**运行时**的 `ctx.sidebarRight.openTabs`
 * 只读清单（`{ tabId, kind }`）+ `availablePanes`；输出 = 对当前挂载会话的
 * **公开导航动作**（`close(tabId)` / `openTab(panelKind)` / `focus(tabId)`）。
 *
 * 平台的 `close` / `openTab` 都是 recorded 导航，布局由平台自己写回 —— 我们
 * 既不需要也不允许碰任何平台私键。
 *
 * ## `availablePanes` 门控
 *
 * 迁移是分批的：04 加 `git`；06 才退役/迁移 `devtools-dev`。目标页还没可用的旧页签
 * **必须原样保留**（它的 kind 还在注册，吞掉就是删掉用户的入口）。
 *
 * ★ 平台内置的 `files` 页签**不是**迁移对象：它是 DSH 自带的「文件」面板，我们
 *   不再接管那个 kind，所以它必须原样留着。
 *
 * ## 幂等
 *
 * 执行后 `openTabs` 变化会再跑一次计划：那时旧页签已经没了，计划为空、什么都不做
 * （测试钉住）。所以订阅 inventory 不会自己打转。
 *
 * ## 兼容别名（不是迁移）
 *
 * 删除 `devtools-git` 的独立页签类型后，老会话在**迁移跑之前**可能先恢复出一个
 * 旧 kind 的页签。为了不闪「这类内容还没有可用的查看方式」，workbench 注册一个
 * **无 guide 的 compat alias body**（kind 仍是 `devtools-git`，正文渲染开发面板
 * 固定到 Git 页）。它只是过渡壳，等迁移窗口结束（票 20）再删；planner 不负责它。
 */
import { PANEL_TAB_KIND, type PanelPaneId } from './contract.js'

/**
 * 打开中的一条页签（`openTabs` 快照的结构化子集）。
 *
 * ★ 必须带 `sessionId`：`openTabs` 是**跨会话**清单（平台维护所有已保存/已挂载
 * 会话的页签），而迁移只能操作**当前挂载会话**（`close` / `focus` 都是
 * on-screen API；别的会话的 tabId 传进去是 no-op）。少了这一维就会出现：
 * 别的会话有面板页签 → 当前会话不 openPanel；activePane 被别的会话的旧 Git
 * 页签带偏（每次 openTabs 变化都把用户面板强制切回 Git）。
 */
export interface OpenTabLike {
  readonly tabId: string
  readonly kind: string
  readonly sessionId: string
  readonly contentId?: string
}

/**
 * 旧页签 kind → 新面板页。
 *
 * ★ 不包含 `files`：那个 kind 现在是平台内置「文件」页签，不再由开发面板接管；
 *   把它算进来会让迁移关掉用户的文件入口。
 */
const OLD_KIND_TO_PANE: Readonly<Record<string, PanelPaneId>> = {
  'devtools-git': 'git',
  'devtools-dev': 'run',
}

/**
 * 已退役的开发工具 kind 前缀（只认**我们自己的**命名空间）。
 *
 * 判定顺序很重要：`devtools-git` / `devtools-dev` 也在前缀里，但它们旧类型仍在
 * 注册（04 有 compat alias、06 之前 runs 还在注册 devtools-dev），必须由
 * `OLD_KIND_TO_PANE` + `availablePanes` 决定去留，不能当"退役"直接关掉。
 */
const RETIRED_DEVTOOLS_KIND = /^(?:dsh-)?devtools(?:-|$)/u

/** 迁移选项。 */
export interface MigrateOptions {
  /** 开发面板**当前已可用**的页 id 集合（04 = `{files, git}`；06 加 `run`）。 */
  readonly availablePanes: ReadonlySet<PanelPaneId>
  /** 目标页签 kind；默认 {@link PANEL_TAB_KIND}（测试可覆盖）。 */
  readonly panelKind?: string
}

/** 迁移要执行的公开动作（纯数据，不含任何 DOM/localStorage）。 */
export interface MigrateResult {
  /** 要关闭的旧页签 id（`close(tabId)`；都属于当前挂载会话）。 */
  readonly closeTabIds: readonly string[]
  /** 面板页签还不存在：需要 `openTab(panelKind)` 建出来。 */
  readonly openPanelTab: boolean
  /** 面板应切到的页（写我们自己的 active-pane store）。 */
  readonly activePane?: PanelPaneId
  /** 面板页签已经存在：迁移后把它顶到前台（`focus(tabId)`）。 */
  readonly focusTabId?: string
}

/** 无动作时的稳定空计划（引用稳定，调用方可据此早退）。 */
const EMPTY_RESULT: MigrateResult = { closeTabIds: [], openPanelTab: false }

/** 迁移后默认激活页的优先级（旧「开发/运行」> 旧 Git）。 */
const PANE_PRIORITY: readonly PanelPaneId[] = ['run', 'git']

/**
 * 从当前打开中的页签算出迁移动作（**纯函数**）。
 *
 * 只考虑 `sessionId` 属于**当前挂载会话**的记录：`openTabs` 是跨会话清单，
 * `close` / `focus` 只对 on-screen 会话有效，别的会话的页签既不能关也不该影响
 * 本会话的 openPanelTab / activePane 决策。
 *
 * - 可迁移且目标页可用 → 收集要关的旧页签、推导 active pane；
 * - 目标页还不可用 → **原样保留**（不吞记录、不把 activePane 指向未贡献的页）；
 * - 已退役的 `devtools-*` kind（旧扫描器那一代）→ 关闭（否则是孤儿页签）；
 * - `files` / `terminal` / `guide` / `browser` 等平台页签 → 原样保留。
 *
 * @param sessionId - 当前挂载会话 id（迁移只作用于它）。
 * @param tabs - `openTabs` 快照（跨会话；内部按 sessionId 过滤）。
 * @param options - 可用页集合与面板 kind。
 * @returns 动作计划。
 */
export function planTabMigration(
  sessionId: string,
  tabs: readonly OpenTabLike[],
  options: MigrateOptions,
): MigrateResult {
  if (sessionId === '') return EMPTY_RESULT
  if (!Array.isArray(tabs)) return EMPTY_RESULT
  const mine = tabs.filter((tab) => tab !== null && typeof tab === 'object' && tab.sessionId === sessionId)
  const panelKind = options.panelKind ?? PANEL_TAB_KIND
  const panelTab = mine.find((tab) => tab.kind === panelKind)

  const closeTabIds: string[] = []
  const migratedPanes: PanelPaneId[] = []
  for (const tab of mine) {
    if (tab.kind === panelKind) continue
    const mapped = OLD_KIND_TO_PANE[tab.kind]
    if (mapped !== undefined) {
      // 目标页还没贡献：保留旧页签（kind 还在注册，用户还得能用）。
      if (!options.availablePanes.has(mapped)) continue
      closeTabIds.push(tab.tabId)
      migratedPanes.push(mapped)
      continue
    }
    // 已退役的开发工具 kind（devtools-scan / devtools-runs …）：没有类型了，关掉。
    if (RETIRED_DEVTOOLS_KIND.test(tab.kind)) closeTabIds.push(tab.tabId)
  }

  if (closeTabIds.length === 0) return EMPTY_RESULT

  // 确定性映射（不保真"当时激活的是哪条"—— 票面没有这条要求）。
  const activePane = PANE_PRIORITY.find((pane) => migratedPanes.includes(pane))
  return {
    closeTabIds,
    openPanelTab: panelTab === undefined,
    ...(activePane === undefined ? {} : { activePane }),
    ...(panelTab === undefined ? {} : { focusTabId: panelTab.tabId }),
  }
}

/**
 * 执行迁移计划需要的**公开导航面**（`ctx.sidebarRight` 满足它）。
 *
 * ★ 只声明公开能力：`openTab` / `close` / `focus`。不碰 Controller 的私有方法
 *   （`tabsIn` / `closeIn` 不在 `ISidebarRight` 上），也不写任何 localStorage 私键。
 */
export interface SidebarNavigationLike {
  openTab(kind: string): void
  close(tabId: string): void
  focus(tabId: string): void
}

/** 执行选项。 */
export interface ApplyMigrationOptions {
  /** 目标页签 kind；默认 {@link PANEL_TAB_KIND}。 */
  readonly panelKind?: string
  /** 面板切页通道（workbench 写自己的 active-pane store；测试注入假函数）。 */
  readonly onActivePane?: (paneId: PanelPaneId) => void
}

/**
 * 把动作计划落到**当前挂载会话**上（全部走平台公开导航）。
 *
 * 顺序：先请求面板切页（面板已挂载时立刻生效）→ 关旧页签 → 开面板页签 / 顶到前台。
 * @param sidebar - 公开导航面。
 * @param plan - `planTabMigration` 的结果。
 * @param options - panel kind + 切页回调。
 */
export function applyPanelMigration(
  sidebar: SidebarNavigationLike,
  plan: MigrateResult,
  options: ApplyMigrationOptions = {},
): void {
  if (plan.closeTabIds.length === 0 && !plan.openPanelTab) return
  if (plan.activePane !== undefined) options.onActivePane?.(plan.activePane)
  for (const tabId of plan.closeTabIds) sidebar.close(tabId)
  if (plan.openPanelTab) {
    sidebar.openTab(options.panelKind ?? PANEL_TAB_KIND)
    return
  }
  if (plan.focusTabId !== undefined) sidebar.focus(plan.focusTabId)
}
