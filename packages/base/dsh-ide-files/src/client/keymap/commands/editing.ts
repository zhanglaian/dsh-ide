/**
 * 编辑域命令：`Ctrl+D` 复制行或选区、`Ctrl+Y` 删除行。
 *
 * ## 为什么不用 `@codemirror/commands` 里的 `copyLineDown` / `deleteLine`
 *
 * 这两个函数要一个**真实的 EditorView**（`deleteLine` 会读 `lineWrapping`、
 * 调 `moveVertically` 来映射光标），在无 DOM 的 `node --test` 里造不出来。而这两
 * 条命令的行为细节（有选区时复制选区、最后一行没有换行时怎么删）正是本票要钉住
 * 的东西。所以这里拆成**纯函数**：`EditorState` 进，变更集 + 新选区出；处理器只
 * 负责 dispatch。这样行为可以直接断言，不需要浏览器。
 *
 * ## 复制行 / 选区的语义（对齐 IDEA「Duplicate Line or Selection」）
 *
 * - 没有选区：把当前行（含行尾）复制到下一行，光标落到**副本**的同一列 ——
 *   连按多次就得到多份连续副本（和 IDEA 一致）。
 * - 有选区：把选中的文本原样复制到选区紧后面，光标落到副本末尾。
 * - 多光标：每个选区各复制一份；落在同一行的多个空光标只复制一次（否则会产生
 *   互相覆盖的变更）。
 *
 * ## 删除行的语义（对齐 IDEA「Delete Line at Caret」）
 *
 * 删掉光标所在行**连同它的行尾**；最后一行没有行尾时吞掉前面那个换行，避免把
 * 上一行和新末行粘在一起。有选区时删掉选区覆盖的整行。删完光标落到接替位置的
 * 行首（文档删空时是 0）。
 *
 * ## 只读编辑器：拒绝而不是静默改文档
 *
 * `EditorState.readOnly` 只挡**用户输入**，挡不住命令自己 dispatch 的变更（见
 * CodeEditor 的注释）。只读页签（jar / JDK 源码）里按 `Ctrl+D` 必须有意义地
 * 不发生任何事：处理器返回 false（不消费），把键还给 CodeMirror 的默认绑定 ——
 * 这样只读文件里的 `Ctrl+D` 仍是「选中下一个同词」，不会变成静默失败。
 */
import { insertBlankLine } from '@codemirror/commands'
import type { ChangeSpec, EditorState } from '@codemirror/state'
import { EditorSelection } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { moveCurrentMember } from '../../editor/move-commands.js'
import { openInlineAssistForView } from '../../editor/inline-assist.js'
import { editorKeymapContext } from '../editor-context.js'
import { templateBinding } from '../template.js'
import type { KeymapCommand } from '../types.js'

/** 一次文档变更 + 新选区。 */
export interface EditorLineChange {
  /** 要提交的变更（基于**当前**文档坐标）。 */
  readonly changes: readonly ChangeSpec[]
  /** 变更后的选区。 */
  readonly selection: EditorSelection
}

/** 复制的一个插入点。 */
interface DuplicateTarget {
  /** 在原文档里的插入位置。 */
  readonly from: number
  /** 插入的文本（行复制 = 换行 + 本行文本；选区复制 = 选中文本）。 */
  readonly insert: string
  /** 插入完成后光标应落到的位置（尚未计入前面插入造成的偏移）。 */
  readonly caret: number
}

/**
 * 复制当前行或选区。
 *
 * @param state - 编辑器状态（只读它，不改）。
 * @returns 变更集 + 新选区；没有可复制的内容时 undefined。
 */
export function duplicateSelectionOrLine(state: EditorState): EditorLineChange | undefined {
  const doc = state.doc
  const targets: DuplicateTarget[] = []
  /** 已经占用的插入位置：同一位置二次插入会让 ChangeSet 重叠。 */
  const usedFrom = new Set<number>()
  for (const range of state.selection.ranges) {
    if (!range.empty) {
      const insert = doc.sliceString(range.from, range.to)
      if (insert.length === 0 || usedFrom.has(range.to)) continue
      usedFrom.add(range.to)
      targets.push({ from: range.to, insert, caret: range.to + insert.length })
      continue
    }
    const line = doc.lineAt(range.head)
    if (usedFrom.has(line.to)) continue
    usedFrom.add(line.to)
    /*
     * 在当前行之后插入「换行 + 本行文本」。
     *
     * 最后一行没有行尾时这个写法同样成立：`a\nb` 上复制 `b` 得到 `a\nb\nb`。
     * 光标 = 原光标 + 本行长度 + 1：落到副本的同一列（第 0 列时光标在副本行首）。
     */
    targets.push({ from: line.to, insert: state.lineBreak + line.text, caret: range.head + line.text.length + 1 })
  }
  if (targets.length === 0) return undefined
  targets.sort((left, right) => left.from - right.from)
  const changes: ChangeSpec[] = []
  const carets: number[] = []
  /** 前面已插入的总长度（多个插入点时的坐标换算）。 */
  let inserted = 0
  for (const target of targets) {
    changes.push({ from: target.from, insert: target.insert })
    carets.push(target.caret + inserted)
    inserted += target.insert.length
  }
  return {
    changes,
    selection: EditorSelection.create(
      carets.map((position) => EditorSelection.cursor(position)),
      0,
    ),
  }
}

/**
 * 删除光标所在行（有选区时删掉选区覆盖的整行）。
 *
 * @param state - 编辑器状态（只读它，不改）。
 * @returns 变更集 + 新选区；文档为空时 undefined。
 */
export function deleteLines(state: EditorState): EditorLineChange | undefined {
  const doc = state.doc
  if (doc.length === 0) return undefined
  /** 一个待删除的整行块（行首到行尾，不含行尾换行）。 */
  interface LineBlock {
    from: number
    to: number
  }
  const blocks: LineBlock[] = []
  for (const range of state.selection.ranges) {
    const first = doc.lineAt(range.from)
    const last = doc.lineAt(range.to)
    blocks.push({ from: first.from, to: last.to })
  }
  blocks.sort((left, right) => left.from - right.from)
  // 合并相邻/重叠的行块：多个光标落在同一段行上时只删一次，也避免重叠变更。
  const merged: LineBlock[] = []
  for (const block of blocks) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && block.from <= previous.to) {
      if (block.to > previous.to) previous.to = block.to
      continue
    }
    merged.push({ from: block.from, to: block.to })
  }
  const changes: ChangeSpec[] = []
  for (const block of merged) {
    let from = block.from
    let to = block.to
    if (to < doc.length) {
      to += 1
    } else if (from > 0) {
      // 最后一行没有行尾：吞掉前一个换行，否则上一行会和它粘在一起。
      from -= 1
    }
    changes.push({ from, to })
  }
  const changeSet = state.changes(changes)
  /*
   * 光标映射：assoc = -1 让「落在被删区域里」的位置映射到删除起点（接替行的行首），
   * 而不是映射到区域末尾（那会莫名其妙跳到下一行）。
   */
  const positions = new Set<number>()
  for (const range of state.selection.ranges) positions.add(changeSet.mapPos(range.head, -1))
  const carets = [...positions].sort((left, right) => left - right).map((position) => EditorSelection.cursor(position))
  return { changes, selection: EditorSelection.create(carets, 0) }
}

/**
 * `Ctrl+D` 处理器。
 *
 * @param view - 编辑器。
 * @returns 消费了按键时为 true；只读或没有内容时 false（把键还回去）。
 */
function duplicateLine(view: EditorView): boolean {
  if (view.state.readOnly) return false
  const change = duplicateSelectionOrLine(view.state)
  if (change === undefined) return false
  view.dispatch(
    view.state.update({
      changes: change.changes,
      selection: change.selection,
      scrollIntoView: true,
      userEvent: 'input.copyline',
    }),
  )
  return true
}

/**
 * `Ctrl+Y` 处理器。
 *
 * @param view - 编辑器。
 * @returns 消费了按键时为 true；只读或文档为空时 false（把键还回去）。
 */
function deleteLine(view: EditorView): boolean {
  if (view.state.readOnly) return false
  const change = deleteLines(view.state)
  if (change === undefined) return false
  view.dispatch(
    view.state.update({
      changes: change.changes,
      selection: change.selection,
      scrollIntoView: true,
      userEvent: 'delete.line',
    }),
  )
  return true
}

/**
 * `Alt+Shift+↑/↓` 移动成员（票 02 从 `editor/move-commands.ts` 迁入）。
 *
 * 迁移前的绑定是 `preventDefault: true`，所以首尾 / 同一行这类 no-op 也会**吃掉**
 * 按键；这里保持同一语义（上下文可用就 return true，不把键漏给后面的绑定）。
 *
 * @param view - 编辑器。
 * @param direction - `-1` 上移，`1` 下移。
 * @returns 消费了按键时为 true（非 Java / 只读编辑器返回 false，让键原样放行）。
 */
function moveMember(view: EditorView, direction: -1 | 1): boolean {
  const context = editorKeymapContext(view)
  if (context === undefined || !context.moveMember) return false
  moveCurrentMember(view, direction)
  return true
}

/**
 * Inline Assistant：在编辑器选区（或当前行）上打开改写浮层。
 *
 * 没有会话/路径身份或只读时返回 false（让按键照常落回默认行为）；打开后的
 * 无选区 / 无模型等由浮层或提示条给本地化说明。
 *
 * @param view - 编辑器。
 * @returns 消费了按键时为 true。
 */
function inlineAssist(view: EditorView): boolean {
  const context = editorKeymapContext(view)
  if (context === undefined || context.sessionId === undefined || context.path === undefined) return false
  if (view.state.readOnly) return false
  openInlineAssistForView(view, {
    sessionId: context.sessionId,
    path: context.path,
    ...(context.languageId === undefined ? {} : { languageId: context.languageId }),
  })
  return true
}

/**
 * Shift+Enter：对齐 IDEA 的「Start New Line」。
 *
 * 在当前行**下方**新起一行，当前行（含光标后的内容）原样保留；新行按当前缩进
 * 对齐，光标移到新行。它不是「在光标处拆行」——就算光标停在行中间，也不把
 * 后半截搬到新行。进入项目键位表后还可以：
 * - 在补全弹窗打开时绕开「Enter 接受补全」；内置 `completionKeymap` 只绑定
 *   无修饰的 Enter，Shift+Enter 会落入这里，强制新起一行；
 * - 出现在键盘映射设置里，允许用户改键、屏蔽或恢复默认。
 *
 * @param view - 编辑器。
 * @returns 是否消费了按键（只读文档等由命令返回 false 放行）。
 */
function startNewLine(view: EditorView): boolean {
  return insertBlankLine(view)
}

/**
 * 编辑域命令表。
 *
 * 默认键是**平台中立**的 `primary`：macOS 展开成 ⌘，Windows/Linux 展开成 Ctrl。
 * 与仓库既有的 CodeMirror `Mod-D` / `Mod-Y` 语义一致，也满足「一套 IDEA 模板」。
 * 默认键统一在 `template.ts` 里定义一次，这里只做引用。
 */
export const EDITING_COMMANDS: readonly KeymapCommand[] = [
  {
    id: 'editor.duplicateLine',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.duplicateLine',
    aliases: ['duplicate line', 'duplicate selection', 'copy line', '复制行', '复制选区'],
    defaultBinding: templateBinding('editor.duplicateLine'),
    run: duplicateLine,
  },
  {
    id: 'editor.deleteLine',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.deleteLine',
    aliases: ['delete line', 'remove line', '删除行', '删行'],
    defaultBinding: templateBinding('editor.deleteLine'),
    run: deleteLine,
  },
  {
    id: 'editor.startNewLine',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.startNewLine',
    aliases: ['start new line', 'new line below', 'insert line below', '新起一行', '下方新起一行', '换行'],
    defaultBinding: templateBinding('editor.startNewLine'),
    run: startNewLine,
  },
  {
    id: 'editor.moveMemberUp',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.moveMemberUp',
    aliases: ['move member up', 'move statement up', '上移成员', '上移'],
    defaultBinding: templateBinding('editor.moveMemberUp'),
    run: (view) => moveMember(view, -1),
  },
  {
    id: 'editor.moveMemberDown',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.moveMemberDown',
    aliases: ['move member down', 'move statement down', '下移成员', '下移'],
    defaultBinding: templateBinding('editor.moveMemberDown'),
    run: (view) => moveMember(view, 1),
  },
  {
    id: 'editor.inlineAssist',
    group: 'editing',
    owner: 'editor',
    labelKey: 'keymap.editor.inlineAssist',
    aliases: ['inline assistant', 'rewrite selection', 'ai edit', '内联助手', 'AI 改写'],
    // 默认不占键：避免与平台/浏览器快捷键冲突；用户可在键盘映射设置里绑定。
    defaultBinding: null,
    run: inlineAssist,
  },
]
