/**
 * 移动成员：`Alt+Shift+↑/↓` 命令 + 手势/命令共用的「提交一次移动」。
 *
 * ## 一次 transaction，一次 undo
 *
 * 移动的文本替换范围 = **整个类体内部**（`{` 之后到 `}` 之前），一次
 * `view.dispatch({ changes })` 提交。这样 undo 栈里只有一条记录 —— 用户按一次
 * `Mod-Z` 就回到移动前，不会看到「方法回去了、空行没回去」的中间态（附 A.2）。
 *
 * ## 语法校验：宁可拒绝，不留下坏文件
 *
 * 移动成员是**纯文本重排**，某些写法（比如把 `static {}` 初始化块挪到字段前面
 * 没问题，但把带泛型的成员移到错误位置）可能产生解析错误。提交前用同一份 Lezer
 * 语法把新文本解析一遍，ERROR 节点**变多**就放弃提交并提示。
 *
 * 这里选择「先校验、后提交」而不是「先改、再反向 change」：两者最终效果一样
 * （界面永远不会停在坏语法上），但前者不会产生一次可见的脏帧，也不会在 undo
 * 栈里留下一条「坏改动 + 反向改动」—— 用户按 undo 时会莫名其妙地重放坏状态。
 *
 * ## 首尾 no-op
 *
 * 第一个往上 / 最后一个往下由 {@link moveMemberBy} 返回 `undefined` 表示；
 * 命令直接返回 `false`，**不 dispatch**，于是不产生空 undo 记录。
 */
import type { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { t } from '../locale/index.js'
import { bodyAt, parseJava, syntaxErrorCount, treeOf, type JavaBody, type Member } from './java-structure.js'
import { blocksToText, moveMember, splitBlocks, type Blocks } from './move-members.js'
import { showEditorNotice } from './notice.js'

/** 光标处命中的成员。 */
export interface MemberEntry {
  readonly member: Member
  readonly index: number
}

/** 一次移动请求（命令与手势共用）。 */
export interface MemberMoveRequest {
  readonly body: JavaBody
  readonly fromIndex: number
  readonly toIndex: number
  readonly side: 'before' | 'after'
  /** 移动前的选区（绝对偏移）；移动后按「成员内相对位置」映射过去。 */
  readonly selection: { readonly from: number; readonly to: number }
}

/**
 * 取光标所在成员的直接索引。
 *
 * @param body - 类体视图。
 * @param position - 绝对偏移。
 * @returns 成员与下标；落在成员之间（空白 / 类体头尾）时 `undefined`。
 */
export function memberAt(body: JavaBody, position: number): MemberEntry | undefined {
  for (let index = 0; index < body.members.length; index += 1) {
    const member = body.members[index]
    if (member === undefined) continue
    if (position < member.range.from || position > member.range.to) continue
    return { member, index }
  }
  return undefined
}

/**
 * 提交一次成员移动。
 *
 * @param view - 编辑器。
 * @param request - 移动请求。
 * @returns 真的改动了文档时为 `true`（no-op / 被拒绝时为 `false`）。
 */
export function applyMemberMove(view: EditorView, request: MemberMoveRequest): boolean {
  const text = view.state.doc.toString()
  const member = request.body.members[request.fromIndex]
  if (member === undefined) return false
  const spans = request.body.members.map((entry) => entry.range)
  const blocks = splitBlocks(text, request.body.range, spans)
  if (blocks === undefined) return false
  const next = moveMember(blocks, request.fromIndex, request.toIndex, request.side)
  if (next === blocks) return false
  const moving = blocks.items[request.fromIndex]
  if (moving === undefined) return false
  const nextIndex = next.items.indexOf(moving)
  if (nextIndex === -1) return false
  const insert = blocksToText(next)
  const previous = text.slice(request.body.range.from, request.body.range.to)
  if (insert === previous) return false
  const updated = text.slice(0, request.body.range.from) + insert + text.slice(request.body.range.to)
  // 破坏语法的移动不提交（理由见文件头「语法校验」）。
  if (syntaxErrorCount(parseJava(updated)) > syntaxErrorCount(parseJava(text))) {
    showEditorNotice(view, t('editor.move.rollback'))
    return false
  }
  const start = request.body.range.from + textOffsetOf(next, nextIndex)
  const length = member.range.to - member.range.from
  const map = (position: number): number =>
    start + Math.min(Math.max(position - member.range.from, 0), length)
  const docLength = view.state.doc.length - previous.length + insert.length
  const anchor = Math.min(map(request.selection.from), docLength)
  const head = Math.min(map(request.selection.to), docLength)
  view.dispatch({
    changes: { from: request.body.range.from, to: request.body.range.to, insert },
    selection: { anchor, head },
    effects: EditorView.scrollIntoView(Math.min(start, docLength), { y: 'center' }),
  })
  return true
}

/**
 * `Alt+Shift+↑/↓` 的处理函数。
 *
 * @param view - 编辑器。
 * @param direction - `-1` 上移，`1` 下移。
 * @returns 消费了这次按键时为 `true`。
 */
export function moveCurrentMember(view: EditorView, direction: -1 | 1): boolean {
  const state: EditorState = view.state
  const text = state.doc.toString()
  const body = bodyAt(treeOf(state), text, state.selection.main.head)
  if (body === undefined) return false
  const entry = memberAt(body, state.selection.main.head)
  if (entry === undefined) return false
  if (body.singleLine) {
    showEditorNotice(view, t('editor.move.sameLine'))
    // 消费按键但不改文档：不产生 undo 记录，也不会落到别的绑定上。
    return true
  }
  const target = entry.index + direction
  if (target < 0 || target >= body.members.length) return false
  return applyMemberMove(view, {
    body,
    fromIndex: entry.index,
    toIndex: target,
    side: direction < 0 ? 'before' : 'after',
    selection: { from: state.selection.main.from, to: state.selection.main.to },
  })
}

/** 第 index 个块的**文本**在新文本里的偏移（不含前缀 gap）。 */
function textOffsetOf(blocks: Blocks, index: number): number {
  let offset = blocks.prefix.length
  for (let cursor = 0; cursor < index; cursor += 1) {
    const item = blocks.items[cursor]
    if (item !== undefined) offset += item.gap.length + item.text.length
  }
  const current = blocks.items[index]
  return offset + (current === undefined ? 0 : current.gap.length)
}
