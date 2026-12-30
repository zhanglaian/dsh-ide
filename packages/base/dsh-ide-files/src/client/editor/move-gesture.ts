/**
 * 移动成员的**鼠标手势**：按住 Ctrl（macOS 上 Cmd 也认）点击目标成员。
 *
 * ## 语义（附 A.2）
 *
 * | 状态 | 手势 | 结果 |
 * | --- | --- | --- |
 * | 有选区，且整个选区落在**同一个成员**内 | Ctrl+点另一成员**上半** | 移到它前面 |
 * | 同上 | Ctrl+点**下半** | 移到它后面 |
 * | 同上 | 点自己 / 不在同一类体 | **不拦截**（返回 false，别的插件/默认行为继续） |
 * | **没有选区** | 任意 | 不拦截 —— 保留 Ctrl+点击跳定义（见 `symbol-nav.ts`） |
 *
 * ## 插入线与 `cursor: grabbing`
 *
 * 「点上半/下半」没有拖拽过程，用户很难知道松手会发生什么：鼠标移动时先把
 * 目标位置画一条 2px 的插入线（`.dsh-files-member-insert`），并把光标换成
 * grabbing。视觉全部走 CSS 类，不碰 CodeMirror 内部结构。
 *
 * ## 拦截与放行的边界
 *
 * `mousedown` 返回 `true` 会**终止** CodeMirror 后续的鼠标处理器（包括符号跳转），
 * 所以只有「确定要移动」时才返回 true；任何不确定的情况都返回 false，让默认的
 * Ctrl+点击跳定义继续工作。
 */
import { StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view'
import { t } from '../locale/index.js'
import type { Tree } from '@lezer/common'
import { bodyAt, treeOf, type JavaBody, type Member } from './java-structure.js'
import { applyMemberMove, memberAt } from './move-commands.js'
import { showEditorNotice } from './notice.js'

/** 插入线效果（`null` = 清除）。 */
const setInsertLine = StateEffect.define<{ readonly from: number; readonly side: 'before' | 'after' } | null>()

/** 插入线的装饰字段。 */
const insertLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = value.map(transaction.changes)
    for (const effect of transaction.effects) {
      if (!effect.is(setInsertLine)) continue
      if (effect.value === null) {
        next = Decoration.none
        continue
      }
      const line = transaction.state.doc.lineAt(effect.value.from)
      const className =
        effect.value.side === 'before' ? 'dsh-files-member-insert is-before' : 'dsh-files-member-insert is-after'
      next = Decoration.set([Decoration.line({ class: className }).range(line.from)])
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field),
})

/** 手势解析结果。 */
type Gesture =
  | {
      readonly kind: 'move'
      readonly body: JavaBody
      readonly fromIndex: number
      readonly toIndex: number
      readonly side: 'before' | 'after'
      readonly insertFrom: number
    }
  | { readonly kind: 'same-line' }

/** 光标下成员（含它所在的类体）。 */
interface LocatedMember {
  readonly body: JavaBody
  readonly member: Member
  readonly index: number
}

/**
 * 解析一次 Ctrl+点击 / Ctrl+移动。
 *
 * @param view - 编辑器。
 * @param event - 鼠标事件（只用坐标与修饰键）。
 * @param requireSelection - 是否必须有非空选区（点击与预览都要）。
 * @returns 手势；不满足拦截条件时 `undefined`。
 */
function resolveGesture(view: EditorView, event: MouseEvent): Gesture | undefined {
  if (!(event.ctrlKey || event.metaKey)) return undefined
  const selection = view.state.selection.main
  // 没有选区就完全不拦截：那是「Ctrl+点击跳定义」的场景（附 A.2）。
  if (selection.empty) return undefined
  const text = view.state.doc.toString()
  const tree = treeOf(view.state)
  const source = locate(tree, text, selection.from)
  if (source === undefined) return undefined
  // 选区必须整个落在同一个成员里，否则跨成员移动没有语义。
  if (selection.to < source.member.range.from || selection.to > source.member.range.to) return undefined
  if (source.body.singleLine) return { kind: 'same-line' }
  const position = view.posAtCoords({ x: event.clientX, y: event.clientY })
  if (position === null) return undefined
  const target = locate(tree, text, position)
  if (target === undefined) return undefined
  if (target.body.range.from !== source.body.range.from || target.body.range.to !== source.body.range.to) {
    return undefined
  }
  if (target.index === source.index) return undefined
  const top = view.coordsAtPos(target.member.range.from)
  const bottomPosition = Math.max(target.member.range.to - 1, target.member.range.from)
  const bottom = view.coordsAtPos(bottomPosition)
  if (top === null || bottom === null) return undefined
  const side: 'before' | 'after' = event.clientY < (top.top + bottom.bottom) / 2 ? 'before' : 'after'
  const insertLine =
    side === 'before'
      ? view.state.doc.lineAt(target.member.range.from).from
      : view.state.doc.lineAt(bottomPosition).from
  return { kind: 'move', body: source.body, fromIndex: source.index, toIndex: target.index, side, insertFrom: insertLine }
}

/** 找光标下的成员与它的类体。 */
function locate(tree: Tree, text: string, position: number): LocatedMember | undefined {
  const body = bodyAt(tree, text, position)
  if (body === undefined) return undefined
  const entry = memberAt(body, position)
  if (entry === undefined) return undefined
  return { body, member: entry.member, index: entry.index }
}

/** 手势插件：维护插入线与 grabbing 光标。 */
class MemberGesturePlugin {
  /** 当前预览的插入线 key（防每次 mousemove 都 dispatch）。 */
  private previewKey = ''
  private readonly view: EditorView
  private readonly onKeyup = (event: KeyboardEvent): void => {
    if (event.key === 'Control' || event.key === 'Meta' || event.key === 'Alt') this.clear()
  }
  private readonly onBlur = (): void => {
    this.clear()
  }

  /**
   * @param view - 编辑器。
   */
  constructor(view: EditorView) {
    this.view = view
    // Ctrl 松开 / 窗口失焦时把插入线收掉；只挂在编辑器自己的窗口上。
    window.addEventListener('keyup', this.onKeyup)
    window.addEventListener('blur', this.onBlur)
  }

  /** 卸载。 */
  destroy(): void {
    window.removeEventListener('keyup', this.onKeyup)
    window.removeEventListener('blur', this.onBlur)
    // destroy 里**不能** dispatch（视图正在销毁）—— 只收拾 DOM class。
    this.previewKey = ''
    this.view.dom.classList.remove('dsh-files-member-drag')
  }

  /**
   * 鼠标移动：预览目标插入线。
   *
   * @param event - 鼠标事件。
   */
  preview(event: MouseEvent): void {
    const gesture = resolveGesture(this.view, event)
    if (gesture === undefined || gesture.kind !== 'move') {
      this.clear()
      return
    }
    const key = `${String(gesture.fromIndex)}:${String(gesture.toIndex)}:${gesture.side}`
    if (key === this.previewKey) return
    this.previewKey = key
    this.view.dom.classList.add('dsh-files-member-drag')
    this.view.dispatch({ effects: setInsertLine.of({ from: gesture.insertFrom, side: gesture.side }) })
  }

  /**
   * 鼠标按下：提交移动。
   *
   * @param event - 鼠标事件。
   * @returns 消费了这次事件时为 `true`。
   */
  commit(event: MouseEvent): boolean {
    const gesture = resolveGesture(this.view, event)
    if (gesture === undefined) return false
    event.preventDefault()
    if (gesture.kind === 'same-line') {
      showEditorNotice(this.view, t('editor.move.sameLine'))
      this.clear()
      return true
    }
    applyMemberMove(this.view, {
      body: gesture.body,
      fromIndex: gesture.fromIndex,
      toIndex: gesture.toIndex,
      side: gesture.side,
      selection: {
        from: this.view.state.selection.main.from,
        to: this.view.state.selection.main.to,
      },
    })
    // 校验失败时 applyMemberMove 已经提示过原因；事件仍然消费掉，
    // 否则这一次 Ctrl+点击会顺手触发「跳定义」。
    this.clear()
    return true
  }

  /** 清掉插入线与 grabbing 光标。 */
  clear(): void {
    if (this.previewKey === '') return
    this.previewKey = ''
    this.view.dom.classList.remove('dsh-files-member-drag')
    if (this.view.dom.isConnected) this.view.dispatch({ effects: setInsertLine.of(null) })
  }
}

/** 手势扩展（插入线字段 + 事件处理器）。 */
const gesturePlugin: ViewPlugin<MemberGesturePlugin> = ViewPlugin.fromClass(MemberGesturePlugin, {
  eventHandlers: {
    mousedown(event, view) {
      if (!(event instanceof MouseEvent)) return false
      // 只认左键；Shift/Alt 组合留给多光标 / 列选择。
      if (event.button !== 0 || event.shiftKey || event.altKey) return false
      return view.plugin(gesturePlugin)?.commit(event) ?? false
    },
    mousemove(event, view) {
      if (!(event instanceof MouseEvent)) return false
      const plugin = view.plugin(gesturePlugin)
      if (plugin === undefined || plugin === null) return false
      if (!(event.ctrlKey || event.metaKey)) {
        plugin.clear()
        return false
      }
      plugin.preview(event)
      return false
    },
    mouseleave(_event, view) {
      view.plugin(gesturePlugin)?.clear()
      return false
    },
  },
})

/**
 * 手势的 CodeMirror 扩展。
 *
 * @returns 扩展数组（只该在 Java 文件上装）。
 */
export function moveGestureExtensions(): Extension[] {
  return [insertLineField, gesturePlugin]
}
