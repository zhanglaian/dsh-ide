/**
 * 编辑器导航历史（IDEA 的 `Ctrl+Alt+←/→`，`Alt+←/→` 作别名）—— **所有编辑器跳转共用**。
 *
 * ## 为什么是「双栈」而不是一个栈
 *
 * 票 11 时代只有后退（单栈）。票 08 按浏览器语义补前进：
 *
 * - `back` 栈：可以**回去**的位置（最近一次在栈顶）；
 * - `forward` 栈：后退过、可以**再前进**回去的位置；
 * - 新的一次导航（`pushPosition` / 换文件 / 同文件重新定位）会**清空 forward** ——
 *   浏览器语义：后退之后走了新路，原来的"前进"就没了。
 *
 * A→B→C 的走向：back=[A,B]、current=C；连退两次 back=[]、forward=[C,B]、current=A；
 * 再前进两次回到 C。两个栈都受 {@link HISTORY_MAX} 限制。
 *
 * ## 纯函数缝
 *
 * 状态迁移全部做成纯函数（{@link pushedNavigationHistory} /
 * {@link enteredNavigationHistory} / {@link steppedNavigationHistory}），模块级
 * 单例只是包一层。这样 A→B→C 往返、清空规则、上限、跨文件/类源码目标都能脱离
 * 浏览器断言（仓库零依赖测试风格）。
 *
 * ## 「当前位置」怎么跟上
 *
 * `CodeEditor` 的光标监听器持续调用 {@link rememberPosition}；后退/前进时把
 * 「离开的地方」压进对面的栈，不靠它自己再记 —— 否则连按两次会在两个位置之间
 * 来回弹。
 *
 * ## 恢复位置
 *
 * - 同一文件：直接滚到历史行并把光标放过去（列也恢复）；
 * - 跨文件：`openAt(sessionId, path, line)`；提供者文档（URI 身份）走
 *   `openDocumentAt`（票 13b）。目标编辑器挂载时消费行号；挂载会用
 *   {@link suppressNextEnterPush} 抑制「进入即入栈」，否则刚返回的目标又被压回栈顶。
 */
import { EditorView } from '@codemirror/view'
import { t } from '../locale/index.js'
import { openAt, openDocumentAt } from '../view/nav.js'
import { isDocumentUri } from '../documents/registry.js'
import { showEditorNotice } from './notice.js'
import { templateKey } from '../keymap/template.js'

/** 一个导航点（编辑器里的一次「在这里」）。 */
export interface NavPoint {
  /** 会话（跨文件返回时用它解析工作区根）。 */
  readonly sessionId: string
  /** 工作区相对路径或提供者文档 URI（反斜杠会在比较时归一）。 */
  readonly path: string
  /** 1-based 行。 */
  readonly line: number
  /** 0-based 列。 */
  readonly character: number
}

/** 历史栈上限（两个栈各自受这个上限约束）。 */
export const HISTORY_MAX = 50

/**
 * 键盘绑定（导出给测试 / 帮助文案）。
 *
 * 票 02 起值从命令表派生（`template.ts` 唯一默认值来源）。
 *
 * - `history`：**旧常量**，值仍是 `Alt-ArrowLeft`（别名的键）—— 既有测试与
 *   用户肌肉记忆都依赖它，不能变；
 * - `back` / `forward`：IDEA 原键 `Ctrl+Alt+←/→`（`primary+alt`）；
 * - `forwardAlias`：`Alt+→` 别名。
 */
export const EDITOR_NAV_KEYS = {
  history: templateKey('editor.navBackAlias'),
  back: templateKey('editor.navBack'),
  forward: templateKey('editor.navForward'),
  forwardAlias: templateKey('editor.navForwardAlias'),
} as const

/** 导航历史的一份不可变快照（纯函数的输入 / 输出）。 */
export interface NavHistorySnapshot {
  /** 可后退的位置（栈顶在末尾）。 */
  readonly back: readonly NavPoint[]
  /** 可前进的位置（栈顶在末尾）。 */
  readonly forward: readonly NavPoint[]
  /** 最近一次已知的当前位置。 */
  readonly current: NavPoint | undefined
}

/** 导航目标（纯分类，便于测试跨文件 / 提供者文档两条路径）。 */
export type NavigationTarget =
  | { readonly kind: 'same-file' }
  | { readonly kind: 'document'; readonly uri: string }
  | { readonly kind: 'file' }

/** 模块级状态（不是每个编辑器一个：跳转经常跨文件，实例随页签重建）。 */
let back: NavPoint[] = []
let forward: NavPoint[] = []
let current: NavPoint | undefined

/** 下一次编辑器挂载是不是「历史返回」造成的（是则不把它自己压回栈、也不清前进栈）。 */
let suppressNextEnterPush = false

/**
 * 路径归一化（Windows 反斜杠 / 大小写差异只用于比较）。
 * @param path - 原始路径。
 * @returns 归一后的路径。
 */
function normalizePath(path: string): string {
  return path.replaceAll('\\', '/')
}

/** 只要「哪个会话的哪个文件」的形状（比较用）。 */
interface FileRef {
  readonly sessionId: string
  readonly path: string
}

/**
 * 两个位置是不是同一个文件。
 * @param a - 位置。
 * @param b - 位置。
 * @returns 同一会话同一文件时为 true。
 */
export function sameFile(a: FileRef, b: FileRef): boolean {
  return a.sessionId === b.sessionId && normalizePath(a.path) === normalizePath(b.path)
}

/**
 * 两个导航点是不是同一个位置。
 * @param a - 点。
 * @param b - 点。
 * @returns 文件、行、列都相同时为 true。
 */
export function samePoint(a: NavPoint, b: NavPoint): boolean {
  return sameFile(a, b) && a.line === b.line && a.character === b.character
}

/**
 * 空导航历史（纯函数测试 / 初始化用）。
 *
 * @returns 空快照。
 */
export function emptyNavigationHistory(): NavHistorySnapshot {
  return { back: [], forward: [], current: undefined }
}

/** 当前状态的快照（深拷贝栈，调用方改不了模块状态）。 */
function snapshot(): NavHistorySnapshot {
  return { back: [...back], forward: [...forward], current }
}

/**
 * 把快照写回模块状态。
 * @param next - 快照。
 */
function restore(next: NavHistorySnapshot): void {
  back = [...next.back]
  forward = [...next.forward]
  current = next.current
}

/** 往栈里放一个点，压到上限就把最老的挤掉。 */
function boundedPush(stack: readonly NavPoint[], point: NavPoint): readonly NavPoint[] {
  const next = [...stack, point]
  return next.length > HISTORY_MAX ? next.slice(next.length - HISTORY_MAX) : next
}

/**
 * 纯函数：记录一次**新导航**（把「离开的地方」压进 back，并清空 forward）。
 *
 * 清空 forward 是浏览器语义：后退之后走了新路，原来的「前进」就没有了。
 * 连续重复的位置只压一次（也不清空 forward —— 没有真正导航）。
 *
 * @param state - 当前快照。
 * @param point - 要记录的离开位置。
 * @returns 新快照。
 */
export function pushedNavigationHistory(state: NavHistorySnapshot, point: NavPoint): NavHistorySnapshot {
  const top = state.back.at(-1)
  if (top !== undefined && samePoint(top, point)) return state
  return { back: boundedPush(state.back, point), forward: [], current: state.current }
}

/**
 * 纯函数：编辑器挂载时把「上一个位置」入栈。
 *
 * @param state - 当前快照。
 * @param point - 新编辑器挂载时的位置。
 * @param options - `located`: 本次挂载是不是带了显式行号（快速打开 / 跳行）。
 * @returns 新快照。
 */
export function enteredNavigationHistory(
  state: NavHistorySnapshot,
  point: NavPoint,
  options: { readonly located?: boolean } = {},
): NavHistorySnapshot {
  const previous = state.current
  if (previous === undefined) return { ...state, current: point }
  // 换文件：上一个文件的最后位置一定值得记住。
  const navigated = !sameFile(previous, point)
  // 同一文件被「重新打开并定位到某一行」也要能返回。
  const relocated = !navigated && options.located === true && previous.line !== point.line
  if (!navigated && !relocated) return { ...state, current: point }
  return { ...pushedNavigationHistory(state, previous), current: point }
}

/**
 * 纯函数：后退 / 前进一步。
 *
 * @param state - 当前快照。
 * @param direction - `back` 或 `forward`。
 * @returns 新快照 + 目标位置 + 离开的位置；对应栈为空时 undefined。
 */
export function steppedNavigationHistory(
  state: NavHistorySnapshot,
  direction: 'back' | 'forward',
): { readonly state: NavHistorySnapshot; readonly entry: NavPoint; readonly from: NavPoint | undefined } | undefined {
  const source = direction === 'back' ? state.back : state.forward
  const entry = source.at(-1)
  if (entry === undefined) return undefined
  const remaining = source.slice(0, -1)
  /*
   * 把「离开的地方」压进对面的栈。当前点未知时（正常不会）不压 —— 宁少一个可回
   * 的位置，也不记一个假位置。
   */
  const opposite =
    state.current === undefined
      ? direction === 'back' ? state.forward : state.back
      : boundedPush(direction === 'back' ? state.forward : state.back, state.current)
  return {
    state:
      direction === 'back'
        ? { back: remaining, forward: opposite, current: entry }
        : { back: opposite, forward: remaining, current: entry },
    entry,
    from: state.current,
  }
}

/**
 * 纯函数：一个导航点该怎么跳。
 *
 * @param entry - 目标位置。
 * @param origin - 当前所在文档（会话 + 路径）。
 * @returns 目标分类（同文件 / 类源码页签 / 普通文件）。
 */
export function navigationTargetOf(
  entry: NavPoint,
  origin: { readonly sessionId: string; readonly path: string },
): NavigationTarget {
  if (sameFile(entry, origin)) return { kind: 'same-file' }
  // 文档身份 = URI（ADR-0028）：判据是"有没有提供者认领这个 scheme"，不是 `jdt://` 前缀。
  if (isDocumentUri(entry.path)) return { kind: 'document', uri: entry.path }
  return { kind: 'file' }
}

/**
 * 记录当前光标位置（不入栈）。
 *
 * `CodeEditor` 的光标监听器在每次光标移动 / 文本变化时调用。
 * @param point - 当前位置。
 */
export function rememberPosition(point: NavPoint): void {
  current = point
}

/**
 * 把一个位置压进历史 back 栈（连续重复的位置只压一次；新导航清空 forward）。
 * @param point - 要记录的位置。
 */
export function pushPosition(point: NavPoint): void {
  const next = pushedNavigationHistory(snapshot(), point)
  restore(next)
}

/**
 * 记录**当前编辑器光标位置**（跳转之前调用）。
 * @param view - 编辑器。
 * @param options - 会话 + 文件。
 */
export function pushEditorPosition(view: EditorView, options: { readonly sessionId: string; readonly path: string }): void {
  const head = view.state.selection.main.head
  const line = view.state.doc.lineAt(head)
  pushPosition({
    sessionId: options.sessionId,
    path: options.path,
    line: line.number,
    character: head - line.from,
  })
}

/**
 * 一个编辑器挂载时调用：把「上一个文件的位置」自动入栈。
 *
 * 这是「快速打开 / 跳行 / 点文件树」这些**不经过导航命令**的跳转也能返回的原因：
 * 它们都表现为编辑器换文件（或同一文件重新定位），不需要各自记得调 `push`。
 *
 * @param point - 新编辑器挂载时的位置。
 * @param options - `located`: 本次挂载是不是带了显式行号（快速打开 / 跳行）。
 */
export function enterEditor(point: NavPoint, options: { readonly located?: boolean } = {}): void {
  if (suppressNextEnterPush) {
    suppressNextEnterPush = false
    current = point
    return
  }
  restore(enteredNavigationHistory(snapshot(), point, options))
}

/** 弹出 back 栈顶（不导航）。测试与 `goBack` 共用。 */
export function popNavigation(): NavPoint | undefined {
  return back.pop()
}

/** 看一眼 back 栈顶（不弹出）。 */
export function peekNavigation(): NavPoint | undefined {
  return back.at(-1)
}

/** 看一眼 forward 栈顶（不弹出）。 */
export function peekForwardNavigation(): NavPoint | undefined {
  return forward.at(-1)
}

/** back 栈深度（测试 / 诊断用）。 */
export function historyDepth(): number {
  return back.length
}

/** forward 栈深度（测试 / 诊断用）。 */
export function forwardHistoryDepth(): number {
  return forward.length
}

/** 清空历史（测试用；同时也把「当前位置」忘掉）。 */
export function resetNavigationHistory(): void {
  back = []
  forward = []
  current = undefined
  suppressNextEnterPush = false
}

/**
 * 把光标放到某一行某一列并滚到视口中间。
 * @param view - 编辑器。
 * @param line - 1-based 行。
 * @param character - 0-based 列（越界会夹到行尾）。
 */
export function focusAt(view: EditorView, line: number, character = 0): void {
  const target = Math.min(Math.max(Math.trunc(line), 1), view.state.doc.lines)
  const info = view.state.doc.line(target)
  const position = Math.min(info.from + Math.max(Math.trunc(character), 0), info.to)
  view.dispatch({
    selection: { anchor: position },
    effects: EditorView.scrollIntoView(position, { y: 'center' }),
  })
  view.focus()
}

/**
 * 跳到历史目标（同文件滚过去 / 类源码页签 / 跨文件打开）。
 *
 * @param view - 当前编辑器。
 * @param entry - 目标位置。
 * @param options - 当前会话 + 文件。
 */
function navigateTo(view: EditorView, entry: NavPoint, options: { readonly sessionId: string; readonly path: string }): void {
  const target = navigationTargetOf(entry, options)
  if (target.kind === 'same-file') {
    current = entry
    focusAt(view, entry.line, entry.character)
    return
  }
  // 跨文件：先抑制新编辑器挂载时的「进入即入栈」（也不能清前进栈），再打开目标。
  suppressNextEnterPush = true
  current = entry
  if (target.kind === 'document') {
    openDocumentAt(entry.sessionId, target.uri, entry.line)
    return
  }
  openAt(entry.sessionId, entry.path, entry.line)
}

/**
 * 后退一步（`Ctrl+Alt+←` / `Alt+←`）。
 *
 * @param view - 当前编辑器。
 * @param options - 当前会话 + 文件。
 * @returns 消费了按键时为 true（栈空也给提示，永远吃键 —— 放行会触发浏览器后退）。
 */
export function goBack(view: EditorView, options: { readonly sessionId: string; readonly path: string }): boolean {
  const step = steppedNavigationHistory(snapshot(), 'back')
  if (step === undefined) {
    showEditorNotice(view, t('symbol.navigationHistoryEmpty'))
    return true
  }
  restore(step.state)
  navigateTo(view, step.entry, options)
  return true
}

/**
 * 前进一步（`Ctrl+Alt+→` / `Alt+→`）。
 *
 * @param view - 当前编辑器。
 * @param options - 当前会话 + 文件。
 * @returns 消费了按键时为 true（栈空也给提示，永远吃键 —— 放行会触发浏览器前进）。
 */
export function goForward(view: EditorView, options: { readonly sessionId: string; readonly path: string }): boolean {
  const step = steppedNavigationHistory(snapshot(), 'forward')
  if (step === undefined) {
    showEditorNotice(view, t('symbol.navigationForwardEmpty'))
    return true
  }
  restore(step.state)
  navigateTo(view, step.entry, options)
  return true
}
