/**
 * **F2 / Shift+F2 诊断导航**（票 05 / spec §5 T5）。
 *
 * ## 为什么不是一个新命令系统
 *
 * 键位已经在 files 的 keymap 注册表里（命令表 + IDEA 模板 + 唯一分派器，见
 * `keymap/` 的文件头）。这里只做两件事：把「诊断列表 + 当前光标」算成下一个
 * 目标（纯函数），以及在处理器里把目标落成「同文件移动光标」或「跨文件打开」。
 *
 * ## 顺序口径（票面）
 *
 * **当前文件优先；其余文件按路径 + 位置排序**。于是：
 *
 * ```
 * [本文件 line 1, 本文件 line 9, a/other.txt:3, b/another.md:2]
 * ```
 *
 * 光标在尾部继续按 F2 → 回卷到第一个（Shift+F2 对称）。回卷让"转一圈"可预期：
 * 用户总能按到每一条，不会在最后一个卡住。
 *
 * ## 位置相同怎么办
 *
 * 排序键是 `path + line + character`，比较用**严格大于 / 小于**：同一位置的多条
 * 诊断（同一次报错的不同消息）不会被反复选中 —— 按一次 F2 就离开这个位置，
 * 与 IDEA 的"上/下一个问题"手感一致。真正想逐条看时 Problems 页仍列出全部。
 *
 * ## 安静
 *
 * 没有会话 / 没有路径 / 没有诊断：**返回 false 放行**（不弹提示、不吞键）。
 * 票面明确"无诊断时安静"。
 */
import type { EditorView } from '@codemirror/view'
import { normalizeDiagnosticPath } from '@zhangzhian/dsh-ide-shared/diagnostics'
import { editorKeymapContext } from '../keymap/editor-context.js'
import { openAt } from '../view/nav.js'
import { getSessionDiagnostics } from './diagnostics-store.js'
import type { EditorLanguageDiagnostic } from './editor-language.js'

/** 导航方向（F2 / Shift+F2）。 */
export type DiagnosticDirection = 'next' | 'previous'

/** 一条诊断的**位置**（0-based；与 `EditorLanguageDiagnostic` 同口径）。 */
export interface DiagnosticAnchor {
  /** 归一后的工作区相对路径（反斜杠 → `/`）。 */
  readonly path: string
  /** 0-based 行号。 */
  readonly line: number
  /** 0-based 列号（UTF-16 码元）。 */
  readonly character: number
}

/** 可导航目标：位置 + 展示需要的严重级 / 消息（跳转本身只用位置）。 */
export interface DiagnosticTarget extends DiagnosticAnchor {
  readonly severity: EditorLanguageDiagnostic['severity']
  readonly message: string
}

/** 处理器外部依赖（测试注入；生产用默认实现）。 */
export interface DiagnosticNavigationDeps {
  /**
   * 诊断读取面。默认读会话级 store（票 04；与 Problems / 编辑器同一份快照）。
   * @param sessionId - 会话 id。
   * @returns 该会话的平铺诊断。
   */
  readonly diagnosticsOf?: ((sessionId: string) => readonly EditorLanguageDiagnostic[]) | undefined
  /**
   * 跨文件打开面。默认走 `openAt`（打开页签 + 登记 1-based 行号，与 Problems
   * 点击 / 断点列表同一条路）。
   * @param sessionId - 会话 id。
   * @param path - 归一后的工作区相对路径。
   * @param line - 1-based 行号。
   */
  readonly openAt?: ((sessionId: string, path: string, line: number) => void) | undefined
}

// 路径归一的唯一实现在 shared（与诊断 store 的索引口径一致）；这里转出给本模块
// 的历史调用方，避免同一规则出现第二份。
export { normalizeDiagnosticPath }

/**
 * 排序键比较：当前文件优先 → 路径 → 行 → 列。
 *
 * @param left - 左目标。
 * @param right - 右目标。
 * @param currentPath - 当前编辑器文件（归一后）。
 * @returns 负数 / 0 / 正数。
 */
function compareTargets(left: DiagnosticAnchor, right: DiagnosticAnchor, currentPath: string): number {
  const leftCurrent = left.path === currentPath ? 0 : 1
  const rightCurrent = right.path === currentPath ? 0 : 1
  if (leftCurrent !== rightCurrent) return leftCurrent - rightCurrent
  if (left.path !== right.path) return left.path < right.path ? -1 : 1
  if (left.line !== right.line) return left.line - right.line
  return left.character - right.character
}

/**
 * 诊断 → **导航顺序**（当前文件优先，其余文件按路径 + 位置）。
 *
 * 返回新数组，不改入参；同一位置的多条诊断保持宿主顺序（排序是稳定的）。
 *
 * @param diagnostics - 会话诊断（任意顺序）。
 * @param currentPath - 当前编辑器文件（任意分隔符；内部归一）。
 * @returns 排序后的目标列表。
 */
export function navigationOrder(
  diagnostics: readonly EditorLanguageDiagnostic[],
  currentPath: string,
): readonly DiagnosticTarget[] {
  const normalizedCurrent = normalizeDiagnosticPath(currentPath)
  const targets = diagnostics.map((item) => ({
    path: normalizeDiagnosticPath(item.path),
    line: item.line,
    character: item.character,
    severity: item.severity,
    message: item.message,
  }))
  return [...targets].sort((left, right) => compareTargets(left, right, normalizedCurrent))
}

/**
 * 当前光标在导航顺序里的位置。
 *
 * @param view - 编辑器。
 * @param path - 当前文件（归一后）。
 * @returns 锚点。
 */
function cursorAnchorOf(view: EditorView, path: string): DiagnosticAnchor {
  const head = view.state.selection.main.head
  const line = view.state.doc.lineAt(head)
  return { path, line: line.number - 1, character: head - line.from }
}

/**
 * 下一个 / 上一个诊断目标（循环）。
 *
 * 比较是**严格**的：与光标位置完全相同的诊断不会被选中（连续按 F2 不会卡在
 * 同一个位置）；没有严格更晚（或更早）的目标时回卷。
 *
 * @param diagnostics - 会话诊断（任意顺序）。
 * @param current - 当前光标位置（路径会被归一）。
 * @param direction - `next` / `previous`。
 * @returns 目标；没有诊断时 `undefined`。
 */
export function nextDiagnosticTarget(
  diagnostics: readonly EditorLanguageDiagnostic[],
  current: DiagnosticAnchor,
  direction: DiagnosticDirection,
): DiagnosticTarget | undefined {
  const currentPath = normalizeDiagnosticPath(current.path)
  const ordered = navigationOrder(diagnostics, currentPath)
  if (ordered.length === 0) return undefined
  if (direction === 'next') {
    for (const target of ordered) {
      if (compareTargets(target, current, currentPath) > 0) return target
    }
    return ordered[0]
  }
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const target = ordered[index]
    if (target !== undefined && compareTargets(target, current, currentPath) < 0) return target
  }
  return ordered[ordered.length - 1]
}

/**
 * F2 / Shift+F2 的处理器（命令表里两条命令共用）。
 *
 * - 目标在**当前文件**：一次编辑器事务（选区 + 滚进视野 + 聚焦），不重挂编辑器；
 * - 目标在**其它文件**：走 `openAt`（打开页签 + 待定位行号），与 Problems 点击同一条路；
 * - 没有诊断 / 没有会话 / 没有路径：返回 false 放行（安静）。
 *
 * @param view - 当前编辑器。
 * @param direction - 导航方向。
 * @param deps - 可注入的读取 / 打开面（测试用）。
 * @returns 是否消费了这次按键。
 */
export function navigateToDiagnostic(
  view: EditorView,
  direction: DiagnosticDirection,
  deps: DiagnosticNavigationDeps = {},
): boolean {
  const context = editorKeymapContext(view)
  if (context === undefined || context.sessionId === undefined || context.path === undefined) return false
  const diagnostics = (deps.diagnosticsOf ?? getSessionDiagnostics)(context.sessionId)
  if (diagnostics.length === 0) return false
  const currentPath = normalizeDiagnosticPath(context.path)
  const target = nextDiagnosticTarget(diagnostics, cursorAnchorOf(view, currentPath), direction)
  if (target === undefined) return false

  if (target.path === currentPath) {
    /*
     * 行号钳制：诊断可能来自旧快照（文件刚被删掉几行），越界不能抛 —— 夹到最后
     * 一行 / 行尾，用户至少能看见那个位置。1-based 换算是 `line + 1`。
     */
    const line = view.state.doc.line(Math.min(Math.max(target.line + 1, 1), view.state.doc.lines))
    const offset = line.from + Math.min(Math.max(target.character, 0), line.length)
    view.dispatch({ selection: { anchor: offset }, scrollIntoView: true })
    view.focus()
    return true
  }

  const open = deps.openAt ?? openAt
  open(context.sessionId, target.path, target.line + 1)
  return true
}
