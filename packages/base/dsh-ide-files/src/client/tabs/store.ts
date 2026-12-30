/**
 * 会话内容区的**文件编辑器组** —— 对齐 VSCode 的 Preview Editor 语义。
 *
 * ## 结构：一个「编辑器」页签 + 里面一排文件页签
 *
 * ```
 * ┌ [对话] [轨迹] [编辑器 ✕] ──────────────────────┐  ← 平台的内容区页签条
 * │ ┌ README.md ✕ │ package.json ✕ │ … ┐        │  ← 本模块自己的编辑器页签条
 * │ │  breadcrumb                 actions │        │
 * │ │  1  # dsh-plugins …                 │        │
 * │ └─────────────────────────────────────┘        │
 * └────────────────────────────────────────────────┘
 * ```
 *
 * 平台的 `conversation.view` 里**只注册一个** `编辑器` 页签（{@link FILES_VIEW_ID}），
 * 它就是一个"编辑器组"；组里开哪些文件是本模块的内部状态，由
 * `tabs/FileTabView.tsx` 自己画页签条。
 *
 * ## 为什么不是"一个文件一个平台页签"（第一版的做法，已被否掉）
 *
 * 用户要的是 VSCode 那种"编辑器组"：组上面**一个** `编辑器` 页签（带关闭图标），
 * 组里面才是文件页签。而且一文件一页签还会踩平台的一个坑 —— 预览升级成固定页签时
 * view id 会变，`conversationStore.view` 里记的旧 id 随即失效，平台兜底回
 * **第一个视图**（对话）：用户双击一个文件，内容区被弹回对话。
 * 现在文件切换全在本模块内部，根本不碰平台的选中态。
 *
 * ## 规则（逐条对齐 VSCode）
 *
 * | 操作 | 行为 |
 * |---|---|
 * | 单击文件 | 进**预览标签**（页签标题斜体）。编辑器组里只保留一个，再单击别的文件就**替换**它 |
 * | 双击文件 | **固定**为新页签（正常字重），预览槽清空 |
 * | 单击一个已固定的文件 | 激活那个页签，**不动**预览槽 |
 * | 双击一个正在预览的文件 | 预览标签**原地升级**为固定页签（不新开） |
 * | 在预览标签里编辑 | **自动固定**（VSCode 同款：一编辑就不再是"临时的"） |
 * | 关掉组里最后一个文件 | `编辑器` 页签**自己消失**（注销），平台落回 `对话` |
 *
 * ## 两个平台约束决定了实现长这样
 *
 * ### ① 组件**拿不到自己的 view id**
 *
 * `conversation.view` 是 `kind: 'list'` 的槽，`PropsRuntime` 只给
 * `OwnerOf<K> & ScopeStandardProps<'session'>`，也就是 `{ sessionId, ... }` ——
 * `KeyPropsOf` 只对 `kind: 'keyed'` 的槽生效。现在只有一个注册，所以这一点
 * 不再重要：组组件不关心"我是谁"，它从本模块的 store 里读当前该显示什么。
 *
 * ### ② 没有公开 API 能切换 `conversation.view`
 *
 * 选中项在 `conversationStore.view` 里，只有 `conversation.view` 槽自己的
 * owner props（`openView`）能写，而那个 props 只在**该视图已经渲染出来**时才拿得到
 * —— 鸡生蛋。所以激活靠点页签条上那个按钮（{@link activateTab}），和用户手点等价。
 *
 * ## `stripAvailable` 只是**诊断**，不再是选路开关（B7 热修）
 *
 * 平台的 `ConversationSessionHeader` 里写着 `showTabs = !hideChrome && tabs.length > 1`，
 * 所以**活跃会话在第一次打开文件之前也没有页签条**；拿它当"空白会话"的替身会把
 * 最普通的场景误判成"内容区不可见"，点文件被送去右栏资源页（B7-01 真机回归）。
 *
 * 选路现在只看 `contentPhase`：`tree/FilesPanel.tsx` 用 `chooseOpenTarget`
 * （见 `tabs/open-target.ts`）—— 空白会话 / 内容区缺失 / 右栏全屏 → 资源页
 * （`tabActions.openResource(<文件地址>)`，见 `tabs/resource.ts`）；其它（含无页签条
 * 的活跃会话）→ `openFile`，它会注册视图并靠 {@link activateTab} 的 12 帧重试收敛。
 *
 * `stripAvailable` 仍然维护，只用于诊断与"注入面也缺失时的内联兜底"判断
 * （`shouldShowInline`），**不作为打开目标的必要条件**。
 */
import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { findTabButton, pickAmbiguousTab, tabButtons, viewIdOfNode } from './buttons.js'
import { baseName } from '../../contract.js'
import { documentLabelOf, documentRefOf, type DocumentRef } from '../documents/registry.js'
import { cachedWorkspaceRoot } from '../api.js'
import { dropTabs, loadTabs, saveTabs, type StoredTarget } from './persist.js'
import { ensureEditorArea } from './activity.js'
import { clearAllDrafts, clearDraft, clearDraftsForSession, getDraft } from '../view/drafts.js'

/** 内容区页签要展示的文件。 */
export interface FileTarget {
  /** 来源会话：文件要按它去解析 workspace root。 */
  readonly sessionId: string
  /**
   * 相对工作区根的路径（空串 = 根，但根永远不会是页签目标）。
   *
   * ★ 文档页签（ADR-0028）里它是**文档 URI**（`jdt://contents/...`）—— 充当页签的
   *   稳定 key；`document` 存在时不要拿它当磁盘路径用（不读盘、不可写）。
   */
  readonly path: string
  /** 工作区根绝对路径，面包屑与"在终端打开"用。文档页签为空串。 */
  readonly root: string
  /**
   * 每次"重新打开同一个文件"也自增。
   *
   * 没有它的话，点两次同一个文件时 `target` 引用变了但字段没变，
   * 视图里的 `useEffect` 依赖数组不会重跑 —— 用户会以为"刷新坏了"。
   */
  readonly seq: number
  /**
   * 提供者认领的文档（ADR-0028：文档身份 = URI）。
   *
   * 存在时正文由注册表按 `provider` 分派的视图画（今天只有 `jdt` 的类源码），
   * **不是**磁盘文件：没有脏状态、不可写、不参与保存/冲突判定。
   */
  readonly document?: DocumentRef
}

/** 页签种类。 */
export type TabKind = 'preview' | 'pinned'

/** 对外可见的页签记录。 */
export interface TabRecord {
  /** 编辑器组**内部**的页签 id（平台那边只有一个 `编辑器`，没有文件级 view id）。 */
  readonly id: string
  readonly kind: TabKind
  readonly target: FileTarget
}

/** 内部记录：`target` 可变（重新打开同一个文件要换 seq）。 */
interface LiveTab {
  readonly id: string
  readonly kind: TabKind
  target: FileTarget
}

/** 一个会话的页签集。 */
interface SessionTabs {
  /**
   * 预览槽：最多一个。
   *
   * 写成 `| undefined` 而不是 `?`：`exactOptionalPropertyTypes` 下
   * `tabs.preview = undefined`（关闭预览页签）需要一个显式的 `undefined` 分支。
   */
  preview: LiveTab | undefined
  /** 固定页签，按打开顺序。 */
  pinned: LiveTab[]
  /**
   * 这个会话**最后一次激活的页签**（切走再切回来要回到它）。
   *
   * ★ 为什么必须按会话存：`state.activeId` 只是**当前挂载会话**的投影。从会话 A
   *   切到会话 B 时，`state.activeId` 还是 A 的页签 id，它在 B 的页签集里找不到
   *   （`publish` 只能把它丢掉）—— 用户从别的工作区切回来就看到"页签都在、
   *   一个都没选中、正文空白"。
   */
  activeId: string | undefined
  /**
   * 右栏（分栏）当前显示的页签 id；`undefined` = 没分栏。
   *
   * 只存 id 不存 `LiveTab`：右栏显示的就是页签列表里的某一个，不复制记录 ——
   * 复制会让"关掉那个页签"变成两处状态要同步。
   */
  secondary: string | undefined
  /** 焦点在哪一栏（`0` 左、`1` 右）。单击文件时新页签进**焦点栏**。 */
  focus: 0 | 1
}

/** 对外状态（`useSyncExternalStore` 的快照）。 */
export interface FileTabsState {
  readonly sessionId?: string
  readonly preview?: TabRecord
  readonly pinned: readonly TabRecord[]
  /** 内容区页签条当前可用吗。 */
  readonly stripAvailable: boolean
  /** 左栏（主栏）当前激活的**内部**页签 id。 */
  readonly activeId?: string
  /** 右栏（分栏）当前显示的页签 id；没有分栏时不存在。 */
  readonly secondaryId?: string
  /** 焦点栏：`0` 左、`1` 右。没分栏时恒为 `0`。 */
  readonly focus: 0 | 1
}

/** 平台给的注册函数（`apply()` 塞进来）。 */
type ViewRegister = (
  options: { name: 'conversation.view'; id: string; order: number; label: () => string },
  component: (props: { sessionId: string }) => ReactNode,
) => () => void

/** 由 `index.tsx` 提供的组视图（避免 store ↔ 组件循环 import）。 */
export interface GroupView {
  /** 平台页签上显示的名字（`编辑器`，走 locale）。 */
  readonly label: string
  /** 组组件本身。 */
  readonly component: (props: { sessionId: string }) => ReactNode
}

/**
 * 内容区里那**一个**「编辑器」页签的 view id。
 *
 * 它是**编辑器组**的 id，不是某个文件的 id —— 组里开哪些文件是本模块的事。
 */
export const FILES_VIEW_ID = 'devtools-files-view'

/** 「编辑器」页签的排序位（排在平台的 chat / trajectory 之后）。 */
const GROUP_ORDER = 20

/** 预览槽的内部页签 id（一个会话只有一个）。 */
const PREVIEW_TAB_ID = 'preview'

/** 页签集缓存上限（按会话）。 */
const SESSIONS_MAX = 8

/** 会话 → 页签集。`Map` 保序，所以删头插尾就是 LRU。 */
const sessions = new Map<string, SessionTabs>()

/**
 * 从 `localStorage` 灌回来的「激活 / 分栏 / 焦点」补丁，等 `setActiveSession` 的
 * `publish` 消费一次。
 *
 * 页签记录本身在 {@link ensureSession} 里就位；激活态要等 `publish` 时和其它状态
 * 一起校验（例如上次激活的页签这次被剔除了，就不能硬塞一个不存在的 id）。
 */
const hydration = new Map<string, PublishPatch>()

/** 当前挂载到平台的会话。 */
let mountedSessionId: string | undefined

/** 当前状态。 */
let state: FileTabsState = { pinned: [], stripAvailable: false, focus: 0 }

/** 订阅者。 */
const listeners = new Set<() => void>()

/** 平台注册函数；`apply()` 里塞进来，卸载时清空。 */
let registerView: ViewRegister | undefined

/** 组视图（label + component）；`apply()` 里塞进来。 */
let groupView: GroupView | undefined

/** 组注册的注销函数；组里没有文件时是 `undefined`（页签不出现）。 */
let groupDisposer: (() => void) | undefined

/** `seq` 计数器：每次打开都换一个新值。 */
let seqCounter = 0

/**
 * 拿到注册函数（`apply()` 调一次）。
 * @param register - 平台的 `ctx.slots.register`。
 */
export function mountFileTabs(register: ViewRegister): void {
  registerView = register
  syncGroup()
}

/**
 * 交出组视图（组件 + 标题）。
 *
 * 拆成两步（先 `mountFileTabs` 再这里）是为了**避免 store ↔ 组件的循环 import**：
 * 组件要 import store 的 `openFile` / `closeTab`，store 不能反过来 import 组件。
 *
 * @param view - 组视图。
 */
export function provideGroupView(view: GroupView): void {
  groupView = view
  syncGroup()
}

/**
 * 撤销注册能力（插件卸载时）。
 *
 * 会把 `编辑器` 页签摘掉、所有会话的页签记录清掉，避免插件停用后平台上还留着孤儿页签。
 */
export function unmountFileTabs(): void {
  groupDisposer?.()
  groupDisposer = undefined
  registerView = undefined
  groupView = undefined
  sessions.clear()
  hydration.clear()
  // 插件卸载：所有会话的未保存草稿一并清掉，重新加载后不会复活旧内容。
  clearAllDrafts()
  mountedSessionId = undefined
  state = { pinned: [], stripAvailable: false, focus: 0 }
  notify()
}

/**
 * 读状态（React）。
 * @returns 当前状态快照。
 */
export function useFileTabs(): FileTabsState {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/**
 * 读状态（非 React）。
 * @returns 当前状态快照。
 */
export function fileTabsState(): FileTabsState {
  return state
}

/**
 * 订阅状态变化（非 React 用）。
 *
 * 给 `marker.ts` 这类"不在 React 树里"的消费者用 —— 它们要的是**事件**，
 * 不是每 200ms 轮询一次快照。
 *
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribeFileTabs(listener: () => void): () => void {
  return subscribe(listener)
}

/**
 * 切到某个会话的页签集。
 *
 * 页签集是**按会话**的，而平台注册只有**一个**（`编辑器` 组）。所以这里只需要：
 * 该会话有没有文件 → 决定 `编辑器` 页签挂不挂；有就把它投影出来。
 *
 * @param sessionId - 会话 id；`undefined` 表示没有会话。
 */
export function setActiveSession(sessionId: string | undefined): void {
  if (mountedSessionId === sessionId) return
  mountedSessionId = sessionId
  const tabs = sessionId === undefined ? undefined : ensureSession(sessionId)
  syncGroup()
  const restored = sessionId === undefined ? undefined : hydration.get(sessionId)
  if (sessionId !== undefined) hydration.delete(sessionId)
  const next = tabs === undefined ? { pinned: [] } : snapshotOf(tabs)
  /*
   * ★ 恢复这个会话**自己的**激活项 / 分栏 / 焦点（不是沿用上一个会话的）。
   *
   *   以前这里直接 `publish(..., restored ?? {})`：`restored` 只在**本页第一次**
   *   切到这个会话时有值（来自 `localStorage`），之后一直为空 —— 于是 `publish`
   *   会拿当前 `state.activeId`（上一个会话的 id）去新会话里找，找不到就丢掉，
   *   界面变成"页签都在、一个都没选中、正文空白"。而且那一帧还会把新会话已落盘
   *   的 `activeId` 一起覆盖掉。现在按会话记在 `SessionTabs.activeId` 上。
   */
  publish(sessionId, next, restorePatchOf(tabs, next, restored))
  // 新会话的页签条可能根本不存在（空白会话），面板要据此决定点文件走哪条路。
  probeStrip()
}

/**
 * 切回一个会话时该恢复的激活项 / 分栏 / 焦点。
 *
 * 优先级：**本页从 `localStorage` 灌回来的（第一次切到该会话）** → 本进程里这个
 * 会话最后一次的激活项 → 兜底选预览页签或第一个固定页签。无论如何都要校验
 * 「这个 id 还在不在这个会话的页签集里」—— 坏数据 / 刚被关掉的页签不能硬激活。
 *
 * @param tabs - 目标会话的页签集（没开过文件时 `undefined`）。
 * @param next - 该会话的对外投影（`preview` / `pinned`）。
 * @param hydrated - 本页从持久化灌回来的补丁（没有就是 `undefined`）。
 * @returns 给 `publish` 的补丁。
 */
function restorePatchOf(
  tabs: SessionTabs | undefined,
  next: Pick<FileTabsState, 'preview' | 'pinned'>,
  hydrated: PublishPatch | undefined,
): PublishPatch {
  if (tabs === undefined) return {}
  const patch: PublishPatch = {}
  /** 这个 id 在当前会话里还开着吗（`null` 是 `secondaryId` 的"关掉分栏"信号）。 */
  const open = (id: string | null | undefined): id is string => typeof id === 'string' && stillOpen(next, id)
  const activeId = [hydrated?.activeId, tabs.activeId, tabs.preview?.id, tabs.pinned[0]?.id].find(open)
  if (activeId !== undefined) patch.activeId = activeId
  // 分栏：没有可用的右栏页签就不写 —— 否则 `publish` 会退回"沿用左栏"的语义。
  const secondaryId = [hydrated?.secondaryId, tabs.secondary].find(open)
  if (secondaryId !== undefined) {
    patch.secondaryId = secondaryId
    patch.focus = hydrated?.focus ?? tabs.focus
  }
  return patch
}

/**
 * 打开一个文件。
 *
 * @param input - 目标（`seq` 由这里补）。
 * @param mode - `'single'` = 单击（进预览槽）；`'pin'` = 双击（固定）。
 */
export function openFile(input: Omit<FileTarget, 'seq'>, mode: 'single' | 'pin'): void {
  const target: FileTarget = { ...input, seq: ++seqCounter }
  setActiveSession(target.sessionId)
  /*
   * ★ 空白会话**长出**内容区（见 `tabs/activity.ts`）。
   *
   *   欢迎页阶段平台不渲染 `conversation.view`，所以下面注册的「编辑器」页签没人画。
   *   这里激活我们注册的 Conversation target，shell 会把 phase 从 `blank` 算成
   *   `active`，标题栏 / 页签条 / composer 一起出现 —— 页签才有地方挂。
   *
   *   放在 `syncGroup()` **之前**也成立：激活是同步 publish，但 React 的提交在本帧
   *   之后，`syncGroup()` 会在同一个 tick 里把视图注册好，所以第一次画出来就带
   *   编辑器页签。拿不到 `uiConversation`（或后台会话）时是空操作，退回原行为。
   */
  ensureEditorArea(target.sessionId)
  const tabs = ensureSession(target.sessionId)

  const pinnedId = tabIdOf(target, 'pinned')
  const existing = tabs.pinned.find((tab) => tab.id === pinnedId)
  if (existing !== undefined) {
    // 已经固定过了：激活那个页签。**不动**预览槽 —— VSCode 就是这样。
    const dirty = getDraft(existing.target.sessionId, existing.target.path, existing.target.seq) !== undefined
    if (dirty) {
      /*
       * ★ 有未保存草稿：**只激活，不换 seq、不重读磁盘**。
       *
       *   用户从文件树再点一次同一个（仍开着的）文件，不是"放弃改动"——
       *   换 seq 会让新挂载的查看器从磁盘重读、把草稿覆盖掉。要丢弃草稿走
       *   显式「从磁盘重新载入」或关闭页签的保存/放弃流程。
       */
      touchSession(target.sessionId, tabs)
      syncGroup()
      publishActivate(target.sessionId, tabs, pinnedId)
      activateTab()
      return
    }
    const previous = existing.target
    existing.target = target
    // 干净文件重新打开会换 seq、从磁盘重读；旧 seq 若残存草稿一并清掉。
    clearDraft(previous.sessionId, previous.path, previous.seq)
    touchSession(target.sessionId, tabs)
    syncGroup()
    publishActivate(target.sessionId, tabs, pinnedId)
    activateTab()
    return
  }

  if (mode === 'pin') {
    if (tabs.preview !== undefined && sameFile(tabs.preview.target, target)) {
      // 双击一个正在预览的文件：原地升级，不新开。
      const previewTarget = tabs.preview.target
      if (getDraft(previewTarget.sessionId, previewTarget.path, previewTarget.seq) !== undefined) {
        // 防御：预览在正常 UI 里首次编辑就会固定；若它仍带草稿，沿用同一 target /
        // seq 原地升级，不重挂重读。
        upgradePreview(tabs, previewTarget)
      } else {
        // 升级同样会换 seq（重新打开），旧预览身份的草稿不跟随。
        clearDraft(previewTarget.sessionId, previewTarget.path, previewTarget.seq)
        upgradePreview(tabs, target)
      }
    } else {
      addPinned(tabs, target)
    }
    touchSession(target.sessionId, tabs)
    syncGroup()
    publishActivate(target.sessionId, tabs, pinnedId)
    activateTab()
    return
  }

  // 预览槽被替换：被替换掉的那个页签（旧 seq）的草稿随之丢弃。
  if (tabs.preview !== undefined) {
    clearDraft(tabs.preview.target.sessionId, tabs.preview.target.path, tabs.preview.target.seq)
  }
  replacePreview(tabs, target)
  touchSession(target.sessionId, tabs)
  syncGroup()
  publishActivate(target.sessionId, tabs, PREVIEW_TAB_ID)
  activateTab()
}

/**
 * 打开一个**提供者认领的只读文档**（今天只有 jar / JDK 类源码，ADR-0028）。
 *
 * 页签 id 由 `sessionId + URI` 算（{@link pinnedTabId}），所以**反复点同一个文档
 * 不会越开越多**，只会激活已经开着的那一个 —— 这就是"稳定 key = URI"。
 *
 * 总是固定页签（不是预览）：这类文档是用户主动"跳进去读"的目标，被下一次单击替换掉
 * 会很意外；而且它不可编辑，永远不会触发"预览自动固定"。
 *
 * 没有提供者认领这个 URI 时**不打开**：没有正文可画，开出来只会是白页签。
 *
 * @param input - 会话 + 文档 URI。
 */
export function openDocument(input: { readonly sessionId: string; readonly uri: string }): void {
  /*
   * 认领要带会话事实：`file:` 提供者只认领**工作区外**的目标。工作区根未知时
   * （持久化恢复 / 根还没解析完）先认领，正文端点仍按会话事实拒绝。
   */
  const workspaceRoot = cachedWorkspaceRoot(input.sessionId)
  const document = documentRefOf(input.uri, workspaceRoot === undefined ? {} : { workspaceRoot })
  if (document === undefined) return
  openFile({ sessionId: input.sessionId, path: input.uri, root: '', document }, 'pin')
}

/**
 * 把一个预览标签**固定**下来（编辑器首次改动时调用）。
 *
 * VSCode 同款：预览标签一旦被编辑就不再是"临时的"，否则"再点一个文件就替换掉"
 * 会把用户正在改的内容无声丢掉。
 *
 * @param sessionId - 会话 id。
 * @param path - 文件相对路径。
 * @returns 真的固定了时为 `true`。
 */
export function pinPreview(sessionId: string, path: string): boolean {
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return false
  const preview = tabs.preview
  if (preview === undefined) return false
  if (preview.target.path !== path) return false
  /*
   * ★ **不动 `seq`** —— 沿用同一个 `target` 对象。
   *
   *   `seq` 的唯一用途是"重新打开同一个文件时让视图重挂"（见 `FileTarget.seq` 的
   *   注释）。而"预览升级为固定"**不是**重新打开，它是同一次打开换了个页签身份。
   *
   *   实测踩过：这里自增 `seq` → `FileViewer` 的 `key` 变了 → React 把 CodeMirror
   *   整个**重挂**。而这一刻正是用户敲下**第一个字符**的时候（`onFirstChange` 触发
   *   固定）—— 于是焦点、光标位置、撤销历史全丢，用户看到的就是"这个编辑器改不动"。
   */
  const target: FileTarget = preview.target
  upgradePreview(tabs, target)
  touchSession(sessionId, tabs)
  syncGroup()
  publishActivate(sessionId, tabs, tabIdOf(target, 'pinned'))
  return true
}

/**
 * 组页签上显示的名字（`编辑器`）。
 *
 * 给 `marker.ts` 用：`findTabButton` 的**文本退路**需要一个同步可读的标题，
 * 而 store 里的 label 藏在闭包里。主路（fiber key）不依赖它。
 *
 * @returns 标题；`index.tsx` 还没交进来时为空串。
 */
export function groupLabel(): string {
  return groupView?.label ?? ''
}

/**
 * 激活编辑器组里的一个页签（组内切换，**不碰**平台的选中态）。
 *
 * 这就是把文件切换做成"组内部状态"换来的好处：VSCode 里点页签只是换编辑器组
 * 里的活动编辑器，平台的 `conversation.view` 一直停在 `文件` 上。
 *
 * @param id - 内部页签 id。
 */
export function selectTab(id: string): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  /*
   * ★ 分栏下的路由（用户："还要支持分栏，可以同时预览2个文件"）。
   *
   *   点一个**已经在某一栏里**的页签 → 把焦点给那一栏，别把它搬走（VSCode 里点
   *   另一组的页签也只是激活那一组）；否则进焦点栏。
   */
  if (state.secondaryId !== undefined && state.secondaryId === id) {
    publish(sessionId, snapshotOf(tabs), { focus: 1 })
    return
  }
  if (state.secondaryId !== undefined && state.activeId === id) {
    publish(sessionId, snapshotOf(tabs), { focus: 0 })
    return
  }
  publishActivate(sessionId, tabs, id)
}

/**
 * 发布"某个页签被激活"，按**焦点栏**决定它进左栏还是右栏。
 *
 * `openFile` 用它：用户是从侧边栏**打开一个文件**，所以永远进焦点栏 ——
 * 和 `selectTab`（点已有的页签）的规则不同，那个是"已经在某栏里就不搬"。
 *
 * @param sessionId - 会话 id。
 * @param tabs - 会话页签集。
 * @param id - 被激活的内部页签 id。
 */
function publishActivate(sessionId: string, tabs: SessionTabs, id: string): void {
  if (state.focus === 1 && state.secondaryId !== undefined) {
    publish(sessionId, snapshotOf(tabs), { secondaryId: id })
    return
  }
  publish(sessionId, snapshotOf(tabs), { activeId: id })
}

/**
 * 关闭编辑器组里的一个页签。
 *
 * @param id - 内部页签 id。
 */
export function closeTab(id: string): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  const closing = tabs.preview?.id === id ? tabs.preview : tabs.pinned.find((tab) => tab.id === id)
  if (closing === undefined) return
  // 关之前先记下"页签条上的顺序"（固定在前、预览在最后），用来挑接替者。
  const before = orderedIds(tabs)
  const wasActive = state.activeId === id
  const wasSecondary = state.secondaryId === id
  if (tabs.preview?.id === id) {
    tabs.preview = undefined
  } else {
    const index = tabs.pinned.findIndex((tab) => tab.id === id)
    if (index !== -1) tabs.pinned.splice(index, 1)
  }
  // 关闭页签（含"保存并关闭""放弃并关闭"两条路）必须清掉它的未保存草稿。
  clearDraft(closing.target.sessionId, closing.target.path, closing.target.seq)
  syncGroup()
  /*
   * ★ 关掉的是**当前激活**的那个时，要有人接替。
   *
   *   不接替的症状是"看着没事但不对"：正文里还画着那个文件（`currentTarget`
   *   会退到预览槽 / 第一个固定页签），可是**没有任何页签是高亮的** ——
   *   用户不知道自己在看哪个文件。VSCode 是激活右边那个，没有就激活左边那个。
   *
   *   分栏时两栏各自接替；一个页签都不剩时右栏**自动收起**（`null`）。
   */
  const after = orderedIds(tabs)
  const patch: PublishPatch = {}
  if (wasActive) {
    const heir = neighbourAfterClose(before, after, id)
    // 没有接替者（最后一个）时不写 —— `publish` 会把失效的 activeId 自己摘掉。
    if (heir !== undefined) patch.activeId = heir
  }
  if (wasSecondary) {
    const heir = neighbourAfterClose(before, after, id)
    patch.secondaryId = heir ?? null
  }
  publish(sessionId, snapshotOf(tabs), patch)
}

/**
 * 页签条上的顺序：固定页签在前、预览页签在最后（和 `FileTabView` 渲染的一致）。
 *
 * @param tabs - 会话页签集。
 * @returns 内部页签 id 列表。
 */
function orderedIds(tabs: SessionTabs): string[] {
  return [previewIdOf(tabs), ...tabs.pinned.map((tab) => tab.id)].filter((id): id is string => id !== undefined)
}

/**
 * 预览页签的 id（没有就 `undefined`）。
 *
 * @param tabs - 会话页签集。
 * @returns 预览页签 id。
 */
function previewIdOf(tabs: SessionTabs): string | undefined {
  return tabs.preview?.id
}

/**
 * 关掉一个页签之后该激活谁。
 *
 * @param before - 关之前的顺序。
 * @param after - 关之后的顺序。
 * @param closed - 被关掉的那个 id。
 * @returns 接替者的 id；一个都不剩时为 `undefined`。
 */
function neighbourAfterClose(before: readonly string[], after: readonly string[], closed: string): string | undefined {
  if (after.length === 0) return undefined
  const index = before.indexOf(closed)
  // 优先右边那个（VSCode 的行为），没有了就左边那个。
  for (let cursor = index; cursor < before.length; cursor += 1) {
    const candidate = before[cursor]
    if (candidate !== undefined && candidate !== closed && after.includes(candidate)) return candidate
  }
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = before[cursor]
    if (candidate !== undefined && after.includes(candidate)) return candidate
  }
  return after[after.length - 1]
}

/**
 * 关掉除这一个之外的**本插件**页签（平台自己的页签不碰）。
 *
 * @param id - 要留下的内部页签 id。
 */
export function closeOthers(id: string): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  const closed: FileTarget[] = []
  if (tabs.preview !== undefined && tabs.preview.id !== id) {
    closed.push(tabs.preview.target)
    tabs.preview = undefined
  }
  for (const tab of tabs.pinned) if (tab.id !== id) closed.push(tab.target)
  tabs.pinned = tabs.pinned.filter((tab) => tab.id === id)
  for (const target of closed) clearDraft(target.sessionId, target.path, target.seq)
  syncGroup()
  publish(sessionId, snapshotOf(tabs), { activeId: id, secondaryId: null })
}

/**
 * 关掉这一个**右边**的所有页签（VSCode 的 Close to the Right）。
 *
 * @param id - 分界线上的页签 id（它自己留下）。
 */
export function closeToRight(id: string): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  const order = orderedIds(tabs)
  const index = order.indexOf(id)
  if (index === -1) return
  const doomed = new Set(order.slice(index + 1))
  if (doomed.size === 0) return
  const closed: FileTarget[] = []
  if (tabs.preview !== undefined && doomed.has(tabs.preview.id)) {
    closed.push(tabs.preview.target)
    tabs.preview = undefined
  }
  for (const tab of tabs.pinned) if (doomed.has(tab.id)) closed.push(tab.target)
  tabs.pinned = tabs.pinned.filter((tab) => !doomed.has(tab.id))
  for (const target of closed) clearDraft(target.sessionId, target.path, target.seq)
  syncGroup()
  publish(sessionId, snapshotOf(tabs), {})
}

/**
 * 把页签条上的顺序改成给定的顺序（拖动排序落点）。
 *
 * ## 预览页签被拖动 = 固定下来
 *
 * VSCode 同款：预览页签是"临时的"，**拖它就是在留它**。所以拖动预览页签时先把它
 * 升级成固定页签（沿用同一个 `target`，不换 `seq` —— 换了会把编辑器整个重挂，
 * 焦点/光标/撤销历史全丢，这个坑在 `pinPreview` 里踩过），再按落点插进固定页签里。
 *
 * @param order - 页签条上的新顺序（内部页签 id）。
 */
export function reorderTabs(order: readonly string[]): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  const before = orderedIds(tabs)
  // 只认当前真实存在的 id，且长度必须一致（少一个就说明调用方拿的是旧快照）。
  if (order.length !== before.length) return
  if (order.some((id) => !before.includes(id))) return

  if (tabs.preview !== undefined && order.includes(tabs.preview.id)) {
    // 预览页签被拖到了别的位置 → 固定（原地升级，不换 target）。
    const previewId = tabs.preview.id
    if (order.indexOf(previewId) !== 0) {
      const target = tabs.preview.target
      tabs.preview = undefined
      tabs.pinned.unshift(makeTab('pinned', target))
    }
  }
  const byId = new Map(tabs.pinned.map((tab) => [tab.id, tab]))
  const next: LiveTab[] = []
  for (const id of order) {
    const hit = byId.get(id)
    if (hit !== undefined) next.push(hit)
  }
  // 兜底：万一有固定页签不在 order 里（理论上不会），按原顺序补在后面，绝不丢页签。
  for (const tab of tabs.pinned) if (!next.includes(tab)) next.push(tab)
  tabs.pinned = next
  touchSession(sessionId, tabs)
  publish(sessionId, snapshotOf(tabs), {})
}

/**
 * 分栏：把某个页签放到右栏；再调一次（同一个页签）就收起右栏。
 *
 * @param id - 要放进右栏的页签 id；不传时用左栏当前那个。
 */
export function toggleSplit(id?: string): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  const target = id ?? state.activeId ?? orderedIds(tabs)[0]
  if (target === undefined) return
  const open = state.secondaryId !== undefined
  if (open && (id === undefined || state.secondaryId === target)) {
    publish(sessionId, snapshotOf(tabs), { secondaryId: null })
    return
  }
  publish(sessionId, snapshotOf(tabs), { secondaryId: target, focus: 1 })
}

/**
 * 把某个页签放到指定栏（拖拽落到某一栏时调用）。
 *
 * 和 `selectTab` 的区别：`selectTab` 是"点页签"，规则是"已经在某栏里就不搬"；
 * 这里是用户**明确**要把它放到那一栏（拖过去的），所以直接写。
 *
 * @param id - 页签 id。
 * @param pane - `0` 左、`1` 右（右栏不存在时顺便建出来）。
 */
export function moveTabToPane(id: string, pane: 0 | 1): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  if (findTab(tabs, id) === undefined) return
  if (pane === 1) {
    publish(sessionId, snapshotOf(tabs), { secondaryId: id, focus: 1 })
    return
  }
  publish(sessionId, snapshotOf(tabs), { activeId: id, focus: 0 })
}

/** 收起右栏（保留左栏）。 */
export function closeSplit(): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  if (state.secondaryId === undefined) return
  publish(sessionId, snapshotOf(tabs), { secondaryId: null })
}

/**
 * 把焦点给某一栏（点哪一栏的正文，就往哪一栏开新文件）。
 *
 * @param pane - `0` 左、`1` 右。
 */
export function focusPane(pane: 0 | 1): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  if (pane === 1 && state.secondaryId === undefined) return
  if (state.focus === pane) return
  publish(sessionId, snapshotOf(tabs), { focus: pane })
}

/**
 * 取某一栏当前该显示的目标。
 *
 * @param pane - `0` 左、`1` 右。
 * @returns 目标；那一栏空着时为 `undefined`。
 */
export function paneTarget(pane: 0 | 1): FileTarget | undefined {
  const tabs = mountedSessionId === undefined ? undefined : sessions.get(mountedSessionId)
  if (tabs === undefined) return undefined
  const id = pane === 1 ? state.secondaryId : state.activeId
  if (id === undefined) return undefined
  return findTab(tabs, id)?.target
}

/**
 * 按内部 id 找页签。
 *
 * @param tabs - 会话页签集。
 * @param id - 内部页签 id。
 * @returns 记录；找不到时为 `undefined`。
 */
function findTab(tabs: SessionTabs, id: string): LiveTab | undefined {
  if (tabs.preview?.id === id) return tabs.preview
  return tabs.pinned.find((tab) => tab.id === id)
}

/** 关掉当前会话的全部文件页签（`编辑器` 组页签随之消失）。 */
export function closeAllTabs(): void {
  const sessionId = mountedSessionId
  if (sessionId === undefined) return
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return
  const closed: FileTarget[] = []
  if (tabs.preview !== undefined) closed.push(tabs.preview.target)
  for (const tab of tabs.pinned) closed.push(tab.target)
  // ⚠️ 必须连**记录**一起清掉。只摘注册的话投影里这些页签还在 ——
  //    面板上它们还在、内容区里它们没了，两边不一致，再点一次"全部关闭"也关不掉。
  tabs.preview = undefined
  tabs.pinned = []
  for (const target of closed) clearDraft(target.sessionId, target.path, target.seq)
  syncGroup()
  publish(sessionId, snapshotOf(tabs))
}

/**
 * 探测内容区页签条在不在，并刷新 `stripAvailable`。
 *
 * 面板挂载 / 会话切换时调一次。空白会话（没有页签条）时点文件改走平台的资源导航
 * （右栏新开页签），而不是内联画在面板里 —— 见 `tree/FilesPanel.tsx`。
 */
export function probeStrip(): void {
  if (typeof document === 'undefined') return
  setStripAvailable(tabStrip() !== null)
}

/**
 * 当前该显示哪个文件（编辑器组正文 + 侧边栏内联视图共用）。
 *
 * 优先"激活的那个"，其次预览槽，最后第一个固定页签。
 *
 * @returns 目标；没有打开任何文件时为 `undefined`。
 */
export function currentTarget(): FileTarget | undefined {
  const tabs = mountedSessionId === undefined ? undefined : sessions.get(mountedSessionId)
  if (tabs === undefined) return undefined
  // 分栏时"当前文件" = **焦点栏**那个（侧边栏内联视图与探针都看这个）。
  if (state.focus === 1) {
    const right = paneTarget(1)
    if (right !== undefined) return right
  }
  const active = state.activeId
  if (active !== undefined) {
    if (tabs.preview?.id === active) return tabs.preview.target
    const hit = tabs.pinned.find((tab) => tab.id === active)
    if (hit !== undefined) return hit.target
  }
  return tabs.preview?.target ?? tabs.pinned[0]?.target
}

/**
 * 某个会话里，某个文件当前是否已经打开（预览或固定页签）。
 *
 * 给「在 IDE 打开 / Follow」的打开路由用：已打开的 dirty 文档只激活、不重开
 * （`openFile` 会换 `seq` 让查看器重挂重读 —— 对 dirty 文档等于丢弃本地编辑）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径（文件页签的 `target.path`）。
 * @returns 打开的页签引用；没打开时 `undefined`。
 */
export function findOpenTab(
  sessionId: string,
  path: string,
): { readonly id: string; readonly kind: TabKind } | undefined {
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return undefined
  if (tabs.preview?.target.path === path) return { id: tabs.preview.id, kind: 'preview' }
  const pinned = tabs.pinned.find((tab) => tab.target.path === path)
  return pinned === undefined ? undefined : { id: pinned.id, kind: 'pinned' }
}

/**
 * 激活某个会话里已打开的一个页签（不重开、不换 `seq`、不重读磁盘）。
 *
 * @param sessionId - 会话 id。
 * @param id - 内部页签 id（来自 {@link findOpenTab}）。
 * @returns 页签存在且已激活时为 `true`。
 */
export function activateOpenTab(sessionId: string, id: string): boolean {
  if (mountedSessionId !== sessionId) setActiveSession(sessionId)
  const tabs = sessions.get(sessionId)
  if (tabs === undefined) return false
  if (findTab(tabs, id) === undefined) return false
  selectTab(id)
  // 激活页签不只是改编辑器组里的 activeId：内容区可能正停在「对话」等其它
  // 平台视图（G1a 右键打开 / Follow 的 dirty 分支都会走这里）。和 openFile
  // 一样把「编辑器」组视图切回前台，否则用户会停在对话页只看到一句通知。
  activateTab()
  return true
}

/**
 * 取某个页签的标题（页签条上显示的名字）。
 *
 * @param target - 目标。
 * @returns 文件名；根目录用会话目录名兜底。
 */
export function labelOf(target: FileTarget): string {
  // 文档页签：标题由提供者从 URI 推出（`String · JDK · java.base`）。用 URI 取
  // baseName 会得到 `String.class`，既没有来源也和真实文件名混淆。
  if (target.document !== undefined) return documentLabelOf(target.document)
  const name = baseName(target.path)
  if (name !== '') return name
  const parts = target.root.split(/[/\\]/).filter((part) => part !== '')
  return parts[parts.length - 1] ?? target.root
}

// ─────────────────────────── 激活（DOM 点击） ───────────────────────────

/**
 * 激活 `编辑器` 页签（把会话内容区切到编辑器组）。
 *
 * ⚠️ 平台**没有**公开 API 能让插件切换 `conversation.view`：选中项在
 * `conversationStore.view` 里，只有 `conversation.view` 槽自己的 owner props
 * （`openView`）能写，而那个 props 只在**该视图已经渲染出来**时才拿得到 ——
 * 鸡生蛋。所以这里点页签条上属于我们的那个按钮，和用户手点完全等价。
 *
 * ## 为什么要"收敛"而不是"点一下就算完"
 *
 * `syncGroup()` 只是把条目交给平台，React 要等下一次提交才把按钮画出来；
 * 而 `openFile()` 是**同步**注册完就调这里 —— 那一刻 DOM 里还没有这个按钮。
 * 第一版就是因此"第一次点文件，页签出现了但内容区没切过去"。
 *
 * 所以这里一直重试到"属于这个 view id 的按钮（按 fiber key 精确命中）处于选中态"
 * 为止，最多 12 帧（≈200ms）。点一下已经选中的页签是空操作，多试几帧无害。
 *
 * @returns 页签条存在（能激活）时为 `true`；空白会话没有页签条，返回 `false`。
 */
export function activateTab(): boolean {
  const clicked = clickTab()
  queueActivation()
  return clicked
}

/**
 * 点 `编辑器` 页签按钮（不做重试）。
 *
 * @returns 找到了目标按钮时为 `true`（**不代表已经切过去**，见 `activateTab`）。
 */
function clickTab(): boolean {
  const strip = tabStrip()
  if (strip === null) {
    setStripAvailable(false)
    return false
  }
  const label = groupView?.label ?? ''
  if (label === '') {
    setStripAvailable(true)
    return false
  }
  const buttons = tabButtons(strip)
  const target = findTabButton(buttons, FILES_VIEW_ID, label) ?? pickAmbiguousTab(buttons, label)
  setStripAvailable(true)
  if (target === undefined) return false
  if (target.getAttribute('aria-selected') !== 'true') target.click()
  return true
}

/**
 * `编辑器` 页签现在是选中态吗。
 *
 * ⚠️ **只认 fiber key 精确命中**。文本退路在这里不能用：注册的那一帧里
 * 按文本匹配可能命中别的同名按钮。
 *
 * @returns 选中时为 `true`；读不到 fiber key 时恒为 `false`（那就靠帧数兜底）。
 */
function selectedTab(): boolean {
  const strip = tabStrip()
  if (strip === null) return false
  for (const button of tabButtons(strip)) {
    if (viewIdOfNode(button) !== FILES_VIEW_ID) continue
    return button.getAttribute('aria-selected') === 'true'
  }
  return false
}

/** 还等着激活吗。 */
let pending = false

/** 重试用的 rAF 句柄。 */
let pendingFrame: number | undefined

/** 还能重试几帧（12 帧 ≈ 200ms，够 React 提交一次）。 */
const ACTIVATE_RETRY_FRAMES = 12

/** 排队把 `编辑器` 页签收敛到选中态。 */
function queueActivation(): void {
  if (typeof requestAnimationFrame !== 'function') return
  pending = true
  if (pendingFrame !== undefined) return
  let left = ACTIVATE_RETRY_FRAMES
  const step = (): void => {
    pendingFrame = undefined
    if (!pending) return
    if (selectedTab()) {
      pending = false
      return
    }
    clickTab()
    left -= 1
    if (left <= 0) {
      pending = false
      return
    }
    pendingFrame = requestAnimationFrame(step)
  }
  pendingFrame = requestAnimationFrame(step)
}

/**
 * 取内容区的页签条元素。
 * @returns 元素；空白会话时为 `null`。
 */
export function tabStrip(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLElement>('[data-conversation-tabs]')
}

// ─────────────────────────────── 内部 ───────────────────────────────

/**
 * 让平台上的 `编辑器` 页签和"当前会话有没有文件"保持一致。
 *
 * 组里一个文件都没有时**注销**它 —— 这就是"关掉最后一个文件，`编辑器` 页签自己
 * 消失"的实现（平台自己会把内容区落回 `对话`）。
 */
function syncGroup(): void {
  const tabs = mountedSessionId === undefined ? undefined : sessions.get(mountedSessionId)
  const wanted = tabs !== undefined && (tabs.preview !== undefined || tabs.pinned.length > 0)
  if (wanted && groupDisposer === undefined) {
    if (registerView === undefined || groupView === undefined) return
    const view = groupView
    groupDisposer = registerView(
      { name: 'conversation.view', id: FILES_VIEW_ID, order: GROUP_ORDER, label: () => view.label },
      view.component,
    )
    return
  }
  if (!wanted && groupDisposer !== undefined) {
    groupDisposer()
    groupDisposer = undefined
  }
}

/**
 * 造一个内部页签记录（**不**碰平台 —— 平台那边只有 `编辑器` 这一个注册）。
 *
 * @param kind - 页签种类。
 * @param target - 目标。
 * @returns 记录。
 */
function makeTab(kind: TabKind, target: FileTarget): LiveTab {
  return { id: tabIdOf(target, kind), kind, target }
}

/**
 * 预览槽换成新目标。
 *
 * @param tabs - 会话页签集。
 * @param target - 新目标。
 */
function replacePreview(tabs: SessionTabs, target: FileTarget): void {
  tabs.preview = makeTab('preview', target)
}

/**
 * 预览标签原地升级为固定页签。
 *
 * @param tabs - 会话页签集。
 * @param target - 目标。
 */
function upgradePreview(tabs: SessionTabs, target: FileTarget): void {
  tabs.preview = undefined
  addPinned(tabs, target)
}

/**
 * 新增一个固定页签。
 *
 * @param tabs - 会话页签集。
 * @param target - 目标。
 */
function addPinned(tabs: SessionTabs, target: FileTarget): void {
  /*
   * ★ **新开的排在最前面**（用户："新打开的文件要放在前面"）。
   *
   *   页签一多，`tablist` 会横向溢出，排在最后的新页签**看不见**（要滚才找得到）。
   *   排到最前面就永远在视野里，和浏览器/编辑器里"刚开的那个在手上"的直觉一致。
   *   同一个文件**重新打开**也提到最前（那同样是一次"新打开"）。
   */
  tabs.pinned.unshift(makeTab('pinned', target))
}

/**
 * 取（或建）一个会话的页签集，并维护 LRU。
 *
 * @param sessionId - 会话 id。
 * @returns 页签集。
 */
function ensureSession(sessionId: string): SessionTabs {
  const hit = sessions.get(sessionId)
  if (hit !== undefined) return hit
  const created: SessionTabs = hydrate(sessionId)
  sessions.set(sessionId, created)
  evictSessions(sessionId)
  return created
}

/**
 * 从 `localStorage` 灌回一个会话的页签集（没有存量就是空集）。
 *
 * 只做**身份**恢复：`path` / `root` / 文档身份（URI + 提供者）。文件内容、光标位置不在这里
 * （内容每次从磁盘/宿主读；未保存改动跨刷新不承诺保留，见 `persist.ts`）。
 *
 * 激活态放进 {@link hydration}，由 `setActiveSession` 的 `publish` 校验后应用：
 * 比如此刻页签集合因为坏数据少了一个，就不能把 `activeId` 硬指过去。
 *
 * @param sessionId - 会话 id。
 * @returns 页签集。
 */
function hydrate(sessionId: string): SessionTabs {
  const stored = loadTabs(sessionId)
  if (stored === undefined) {
    return { preview: undefined, pinned: [], activeId: undefined, secondary: undefined, focus: 0 }
  }
  const preview = stored.preview === undefined ? undefined : makeTab('preview', targetFrom(sessionId, stored.preview))
  const pinned = stored.pinned.map((target) => makeTab('pinned', targetFrom(sessionId, target)))
  const ids = new Set<string>(pinned.map((tab) => tab.id))
  if (preview !== undefined) ids.add(preview.id)
  const activeId =
    stored.activeId !== undefined && ids.has(stored.activeId)
      ? stored.activeId
      : (preview?.id ?? pinned[0]?.id)
  const secondaryId = stored.secondaryId !== undefined && ids.has(stored.secondaryId) ? stored.secondaryId : undefined
  const patch: PublishPatch = {}
  if (activeId !== undefined) patch.activeId = activeId
  if (secondaryId !== undefined) patch.secondaryId = secondaryId
  if (secondaryId !== undefined) patch.focus = stored.focus
  if (Object.keys(patch).length > 0) hydration.set(sessionId, patch)
  return {
    preview,
    pinned,
    // 记忆直接从持久化灌进来：本页第一次切到这个会话时，`restorePatchOf` 的
    // 「本进程最后一次」和「localStorage」是同一份，不会出现空档。
    activeId,
    secondary: secondaryId,
    focus: secondaryId === undefined ? 0 : stored.focus,
  }
}

/**
 * 持久化目标 → 本次会话的 `FileTarget`（补 `seq`）。
 *
 * @param sessionId - 会话 id。
 * @param target - 持久化目标。
 * @returns 文件目标。
 */
function targetFrom(sessionId: string, target: StoredTarget): FileTarget {
  return {
    sessionId,
    path: target.path,
    root: target.root,
    seq: ++seqCounter,
    ...(target.document === undefined ? {} : { document: target.document }),
  }
}

/**
 * `FileTarget` → 持久化目标（去掉 `seq` / `sessionId`：前者是本次会话的，后者在键里）。
 *
 * @param target - 文件目标。
 * @returns 持久化目标。
 */
function storedFrom(target: FileTarget): StoredTarget {
  return {
    path: target.path,
    root: target.root,
    ...(target.document === undefined ? {} : { document: target.document }),
  }
}

/**
 * 把会话挪到 LRU 队尾，并淘汰超出的（正在挂载的那个永不淘汰）。
 *
 * @param sessionId - 会话 id。
 * @param tabs - 页签集。
 */
function touchSession(sessionId: string, tabs: SessionTabs): void {
  sessions.delete(sessionId)
  sessions.set(sessionId, tabs)
  evictSessions(sessionId)
}

/**
 * 淘汰最久未用的会话页签集。
 *
 * ⚠️ 模块级 Map 一律封顶 + 淘汰 —— 稳态开销纪律。
 *
 * @param keep - 不能淘汰的会话 id。
 */
function evictSessions(keep: string): void {
  if (sessions.size <= SESSIONS_MAX) return
  // 快照一份再删：迭代中改 Map 是未定义行为。
  for (const [sessionId] of [...sessions]) {
    if (sessions.size <= SESSIONS_MAX) return
    // 正在用的两个永不淘汰（`keep` 是刚碰过的，`mountedSessionId` 是挂着的）。
    if (sessionId === keep || sessionId === mountedSessionId) continue
    sessions.delete(sessionId)
    // 会话页签集被淘汰 → 它名下的未保存草稿也不会再被任何页签引用，一并清掉。
    clearDraftsForSession(sessionId)
  }
}

/**
 * 两个目标是不是同一个文件（同一个会话里的同一个路径）。
 * @param a - 目标。
 * @param b - 目标。
 * @returns 相同时为 `true`。
 */
function sameFile(a: FileTarget, b: FileTarget): boolean {
  return a.sessionId === b.sessionId && a.path === b.path
}

/**
 * 取一个目标对应的**内部**页签 id。
 *
 * @param target - 目标。
 * @param kind - 页签种类（预览槽的 id 是固定的，固定页签的 id 由路径算）。
 * @returns 内部页签 id。
 */
export function tabIdOf(target: FileTarget, kind: TabKind): string {
  return kind === 'preview' ? PREVIEW_TAB_ID : pinnedTabId(target)
}

/**
 * 固定页签的内部 id。
 *
 * 用 `encodeURIComponent` 而不是自己拼分隔符：它是**单射**的，
 * 所以 `a/b` 和 `a_b` 不会撞 id。
 *
 * @param target - 目标。
 * @returns 稳定的 id。
 */
function pinnedTabId(target: FileTarget): string {
  return `pin:${encodeURIComponent(target.sessionId)}:${encodeURIComponent(target.path)}`
}

/**
 * 投影出对外快照。
 * @param tabs - 会话页签集。
 * @returns 快照。
 */
function snapshotOf(tabs: SessionTabs): Pick<FileTabsState, 'preview' | 'pinned'> {
  return {
    ...(tabs.preview === undefined ? {} : { preview: record(tabs.preview) }),
    pinned: tabs.pinned.map(record),
  }
}

/**
 * 把内部记录投影成对外记录。
 * @param tab - 内部记录。
 * @returns 对外记录。
 */
function record(tab: LiveTab): TabRecord {
  return { id: tab.id, kind: tab.kind, target: tab.target }
}

/**
 * 发布新状态。
 *
 * @param sessionId - 当前会话。
 * @param next - 页签投影。
 * @param activeId - 新的激活页签；不传时沿用上一个（若它还活着）。
 */
function publish(
  sessionId: string | undefined,
  next: Pick<FileTabsState, 'preview' | 'pinned'>,
  patch: PublishPatch = {},
): void {
  const alive =
    patch.activeId !== undefined
      ? patch.activeId
      : state.activeId !== undefined && stillOpen(next, state.activeId)
        ? state.activeId
        : undefined
  /*
   * 右栏：`null` = 显式关掉分栏；`undefined` = 沿用（前提是那个页签还活着）。
   *
   * 用 `null` 而不是 `undefined` 区分"关掉"和"别动" —— `exactOptionalPropertyTypes`
   * 下这两件事在类型上必须分开，否则关不掉分栏（关掉那一刻页签还在，会被"沿用"捡回来）。
   */
  const secondary =
    patch.secondaryId === null
      ? undefined
      : patch.secondaryId !== undefined
        ? patch.secondaryId
        : state.secondaryId !== undefined && stillOpen(next, state.secondaryId)
          ? state.secondaryId
          : undefined
  const focus: 0 | 1 = secondary === undefined ? 0 : (patch.focus ?? state.focus)
  /*
   * 把「激活 / 分栏 / 焦点」记到这个会话自己身上。
   *
   * `state` 只是**当前挂载会话**的投影，会话一换就失效；切回来时靠这里恢复。
   * 必须放在 `state = …` 之前：`notify()` 触发的重渲染会立刻读到新投影，而
   * 持久化的 `saveTabs` 也要用同一份 `alive`。
   */
  const session = sessionId === undefined ? undefined : sessions.get(sessionId)
  if (session !== undefined) {
    session.activeId = alive
    session.secondary = secondary
    session.focus = focus
  }
  state = {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(next.preview === undefined ? {} : { preview: next.preview }),
    pinned: next.pinned,
    stripAvailable: state.stripAvailable,
    ...(alive === undefined ? {} : { activeId: alive }),
    ...(secondary === undefined ? {} : { secondaryId: secondary }),
    focus,
  }
  // 页签布局跟着会话落盘：刷新页面 / 重新打开对话之后原样回来（见 persist.ts）。
  if (sessionId !== undefined) {
    if (next.preview === undefined && next.pinned.length === 0) {
      dropTabs(sessionId)
    } else {
      saveTabs(sessionId, {
        ...(next.preview === undefined ? {} : { preview: storedFrom(next.preview.target) }),
        pinned: next.pinned.map((tab) => storedFrom(tab.target)),
        ...(alive === undefined ? {} : { activeId: alive }),
        ...(secondary === undefined ? {} : { secondaryId: secondary }),
        focus,
      })
    }
  }
  notify()
}

/** `publish` 的增量补丁。 */
interface PublishPatch {
  /** 左栏新的激活页签。 */
  activeId?: string
  /** 右栏新的页签；`null` = 关掉分栏，`undefined` = 沿用。 */
  secondaryId?: string | null
  /** 焦点栏。 */
  focus?: 0 | 1
}

/**
 * 这个内部页签 id 还在新投影里吗。
 * @param next - 新投影。
 * @param id - 内部页签 id。
 * @returns 还在时为 `true`。
 */
function stillOpen(next: Pick<FileTabsState, 'preview' | 'pinned'>, id: string): boolean {
  return next.preview?.id === id || next.pinned.some((tab) => tab.id === id)
}

/**
 * 记下页签条可用性（变了才发通知）。
 * @param available - 可用吗。
 */
function setStripAvailable(available: boolean): void {
  if (state.stripAvailable === available) return
  state = { ...state, stripAvailable: available }
  notify()
}

/**
 * 订阅状态变化。
 * @param listener - 回调。
 * @returns 退订函数。
 */
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 取当前快照（`useSyncExternalStore` 的 getSnapshot）。
 * @returns 状态。
 */
function snapshot(): FileTabsState {
  return state
}

/** 通知所有订阅者。 */
function notify(): void {
  for (const listener of listeners) listener()
}
