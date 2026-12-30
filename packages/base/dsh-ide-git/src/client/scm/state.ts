/**
 * 客户端跨区域共享状态。
 *
 * ## 为什么需要它
 *
 * diff 展示在**会话内容区**的页签里（`conversation.view` 槽）。右侧的 Git 面板
 * 是 session 作用域的，它有 `sessionId`；页签组件同样拿得到（槽就是 session
 * 作用域的），所以「谁在看哪个文件的 diff」放在一个模块级的极简 store 里，
 * 两边共读。
 *
 * ## 页签的生命周期（对齐 VSCode 的"预览编辑器"）
 *
 * VSCode 里点一个文件：内容区出现一个**以文件名命名**的页签（预览态），
 * 再点另一个文件，**同一个页签换内容**，不会越开越多；关掉之后再点才重新开。
 * 这里就是照这个语义做的：
 *
 * - `openDiffTarget` → 记下目标 + `openDiffTab(文件名)`（注册/改名，不新增）
 * - 关闭（diff 视图里的 ×）→ `closeDiffTab()`（注销页签）
 *
 * ⚠️ 为什么要"注销再注册"：平台的 `ViewTab.label` 是**字符串**，投影自注册
 * 选项里的 `label`（`contract/views.d.ts`）。改名字只能重新注册一次。
 * id 保持不变，所以"当前选中的 view"不会丢。
 *
 * 订阅用 `useSyncExternalStore`（React 18 内建），所以不需要引入状态库。
 */
import { useSyncExternalStore } from 'react'
import { t } from '../locale/index.js'

/** 内容区 diff 页签要展示的目标。 */
export interface DiffTarget {
  /** 来源 session：diff 数据要按它去解析 workspace root。 */
  readonly sessionId: string
  /** 仓库相对工作区根的路径（空串 = 工作区根）。 */
  readonly repo: string
  /** 仓库显示名，标题栏用。 */
  readonly repoName: string
  /** 仓库相对路径。 */
  readonly path: string
  /** `true` = 看暂存侧（`git diff --cached`）。 */
  readonly staged: boolean
  /**
   * 有值时看的是**这条提交里的版本**（`git show <sha> -- <path>`），`staged` 忽略。
   *
   * 提交图里展开一条提交、点里面的文件走的就是这条路：同一个 diff 页签，
   * 换的只是数据来源（历史版本 vs 工作区）。
   */
  readonly commit?: string
  /** 提交模式下标题栏显示的短 sha。 */
  readonly commitShort?: string
  /**
   * 每次"重新打开同一个文件"也自增。
   *
   * 没有它的话，点两次同一个文件时 `target` 引用变了但字段没变，
   * 面板里的 `useEffect` 依赖数组不会重跑 —— 用户会以为"刷新按钮坏了"。
   */
  readonly seq: number
}

/** 共享状态。 */
export interface ScmState {
  /** 最近一次渲染的 Git 面板所属 session（diff 页签用它兜底取数据）。 */
  readonly sessionId?: string
  /** diff 页签当前的目标。 */
  readonly target?: DiffTarget
}

let state: ScmState = {}
const listeners = new Set<() => void>()

/**
 * 改共享状态。
 *
 * @param patch - 要合并进去的字段。
 */
export function setScmState(patch: Partial<ScmState>): void {
  const next: ScmState = { ...state, ...patch }
  // 字段没变就不通知：`useSyncExternalStore` 每次通知都会重渲染整个面板。
  if (next.sessionId === state.sessionId && next.target === state.target) {
    return
  }
  state = next
  for (const listener of listeners) listener()
}

/** 读共享状态（非 React 环境用）。 */
export function scmState(): ScmState {
  return state
}

/** 在 React 组件里读共享状态。 */
export function useScmState(): ScmState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => state,
    () => state,
  )
}

// ─────────────────────────── 会话内容区的 diff 页签 ───────────────────────────

/** 页签注册用的选项（只列我们真正传的字段，避免依赖平台的完整类型）。 */
export interface DiffTabOptions {
  readonly name: 'conversation.view'
  readonly id: string
  readonly order: number
  readonly label: () => string
}

/**
 * 平台给的注册函数，由 `client/index.tsx` 在 apply() 里塞进来。
 *
 * 组件（`ConversationDiffView`）由 `index.tsx` 闭包带上 —— 放在这里的话
 * `state.ts` 就要 import 组件文件，而组件文件又 import 本文件，成环。
 */
type DiffTabRegister = (options: DiffTabOptions) => () => void

let diffTabRegister: DiffTabRegister | undefined
let diffTabDisposer: (() => void) | undefined
/* ⚠️ 存**原始值**（文件名，空串 = 还没打开过文件），不存翻好的词 ——
   存翻好的词等于在模块求值时把语言定死，切语言之后页签还是旧词。
   占位文案在 `diffTabName()` 里现取。 */
let diffTabLabel = ''

/**
 * 拿到注册函数（apply() 调用一次）。
 *
 * 注意这里**不立刻注册**：VSCode 里没点文件时内容区不该有 diff 页签。
 * @param register - 平台的 `ctx.slots.register`。
 */
export function mountDiffTab(register: DiffTabRegister): void {
  diffTabRegister = register
}

/** 撤销注册能力（插件卸载时）。 */
export function unmountDiffTab(): void {
  diffTabRegister = undefined
}

/** diff 页签当前开着吗。 */
export function diffTabOpen(): boolean {
  return diffTabDisposer !== undefined
}

/** 页签当前的名字：还没打开过文件时给占位文案（现取词，跟着语言走）。 */
export function diffTabName(): string {
  return diffTabLabel === '' ? t('state.changes') : diffTabLabel
}

/**
 * 打开/改名 diff 页签。
 *
 * 已经开着就**换名字换内容**（注销再注册，因为 `ViewTab.label` 是字符串），
 * 没开就注册一个新的。id 固定，所以"当前选中的 view"不会因为重注册而丢。
 *
 * @param name - 页签标题（文件名）。
 */
export function openDiffTab(name: string): void {
  diffTabLabel = name
  if (diffTabRegister === undefined) return
  diffTabDisposer?.()
  diffTabDisposer = diffTabRegister({
    name: 'conversation.view',
    id: DIFF_VIEW_ID,
    order: 20,
    label: () => diffTabLabel,
  })
}

/**
 * 关掉 diff 页签。
 *
 * 注销之后平台的 `resolveActiveView` 找不到这个 id，会自动落回 `chat` ——
 * 也就是说用户点 × 之后看到的就是对话，不需要我们再去切。
 */
export function closeDiffTab(): void {
  diffTabDisposer?.()
  diffTabDisposer = undefined
}

/** diff 页签的 view id（也是 `main` 面板曾经的 id，保持稳定便于识别）。 */
export const DIFF_VIEW_ID = 'devtools-diff'

/**
 * 打开一个文件到会话内容区。
 *
 * @param target - 去掉 `seq` 的目标（`seq` 由这里自增）。
 */
export function openDiffTarget(target: Omit<DiffTarget, 'seq'>): void {
  setScmState({ target: { ...target, seq: (state.target?.seq ?? 0) + 1 } })
  openDiffTab(baseName(target.path))
}

/** 关掉 diff（清目标 + 注销页签）。 */
export function closeDiffTarget(): void {
  closeDiffTab()
  setScmState({ target: undefined })
}

/**
 * 取路径里的文件名（页签标题用）。
 * @param path - 仓库相对路径。
 * @returns 最后一段。
 */
export function baseName(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return cut === -1 ? path : path.slice(cut + 1)
}

/**
 * 激活 diff 页签（把会话内容区切到它）。
 *
 * ⚠️ 平台**没有**公开 API 能让插件切换 `conversation.view`：那个选中项在
 * `conversationStore.view` 里，只有 `conversation.view` 槽自己的 owner props
 * （`openView`）能写，而那个 props 只在**该视图已经渲染出来**时才拿得到 ——
 * 鸡生蛋。所以这里用页签按钮自己的 onClick（`selectView`）：
 * 找到页签条里属于我们的那个按钮点一下，和用户手点完全等价。
 *
 * 只有在"当前选中的不是我们"时才点（`aria-selected`），所以正常换文件时
 * 不会有任何多余动作。
 *
 * @returns 页签条存在（能激活）时为 `true`；空白会话没有页签条，返回 `false`。
 */
export function activateDiffTab(): boolean {
  if (typeof document === 'undefined') return false
  const strip = document.querySelector('[data-conversation-tabs]')
  if (strip === null) return false
  const tabs = Array.from(strip.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  if (tabs.length === 0) return false
  const mine =
    tabs.find((tab) => (tab.textContent ?? '').trim() === diffTabName()) ?? tabs[tabs.length - 1]
  if (mine === undefined) return false
  if (mine.getAttribute('aria-selected') !== 'true') mine.click()
  return true
}
