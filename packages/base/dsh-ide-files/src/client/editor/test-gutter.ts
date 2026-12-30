/**
 * 测试 gutter：测试定义行号旁的运行按钮（Java / Python / TypeScript / Vue 共用）。
 *
 * 与运行 gutter 同一套位置约定：在行号左侧的图标列；没有测试标记的文件这一列
 * 收成 0 宽。点击按钮 → 若文件有未保存改动先保存 → 调 runs 的编辑器测试 API
 * 运行该行对应的测试项。运行中点击 = 取消；结果（通过 / 失败 / 跳过 / 取消）
 * 直接反映在图标和 tooltip 上，失败同时弹编辑器提示条。
 *
 * 标记位置来自宿主按文件发现的结果（磁盘文本）；用户编辑导致行号移动时先由
 * RangeSet.map 跟着文档走，保存后再按新发现结果重画，避免"按钮点下去跑错测试"。
 */
import { RangeSet, StateEffect, StateField, type Extension } from '@codemirror/state'
import { EditorView, GutterMarker, ViewPlugin, gutter, type BlockInfo } from '@codemirror/view'
import type { EditorTestApi, EditorTestMark, EditorTestStatus } from './test-api.js'
import { showEditorNotice } from './notice.js'
import { t, type FilesLocaleKey } from '../locale/index.js'

/** 重算标记（状态 / 发现结果变化）。 */
const refreshMarks = StateEffect.define<null>()

const STATUS_LABEL: Readonly<Record<EditorTestStatus, FilesLocaleKey>> = {
  idle: 'test.run',
  running: 'test.running',
  passed: 'test.passed',
  failed: 'test.failed',
  skipped: 'test.skipped',
  cancelled: 'test.cancelled',
}

/** 把一条测试标记变成 tooltip / aria-label；失败 / 取消带原因。 */
export function testMarkTitle(mark: EditorTestMark): string {
  const status = mark.status
  const prefix = t(STATUS_LABEL[status])
  const base = `${prefix} ${mark.label}`
  if (status === 'running') {
    return mark.cancelling === true ? base : `${base} · ${t('test.cancel')}`
  }
  const parts: string[] = [base]
  if (mark.message !== undefined && mark.message !== '' && status !== 'passed') {
    parts.push(mark.message.length > 1500 ? `${mark.message.slice(0, 1500)}…` : mark.message)
  }
  if (
    (status === 'failed' || status === 'cancelled') &&
    mark.outputTail !== undefined &&
    mark.outputTail.trim() !== ''
  ) {
    const tail = mark.outputTail.trim()
    parts.push(tail.length > 1200 ? `…${tail.slice(-1200)}` : tail)
  }
  if (mark.durationMs !== undefined && Number.isFinite(mark.durationMs)) {
    parts.push(`${Math.round(mark.durationMs)} ms`)
  }
  return parts.join('\n')
}

/**
 * 从失败消息里取一句适合提示条的单行摘要（跳过栈帧 / 分隔线 / 错误对象字段）。
 */
function conciseFailure(message: string): string {
  for (const raw of message.split(/\r?\n/u)) {
    const line = raw.trim()
    if (
      line === '' ||
      /^[=\-]{3,}/u.test(line) ||
      /^at\s/u.test(line) ||
      /^(code|failureType|cause|actual|expected|operator|diff|generatedMessage):/u.test(line)
    ) {
      continue
    }
    const cleaned = line.replace(/^\[?(?:Error\s*)?\[[^\]]+\]:?\s*/u, '').trim() || line
    return cleaned.length > 220 ? `${cleaned.slice(0, 220)}…` : cleaned
  }
  return ''
}

/** 测试标记（GutterMarker 子类）。 */
class TestMark extends GutterMarker {
  constructor(readonly mark: EditorTestMark) {
    super()
  }

  override toDOM(): Node {
    const span = document.createElement('span')
    span.className = 'dsh-files-test-mark'
    span.dataset.testStatus = this.mark.status
    if (this.mark.cancelling === true) span.dataset.testCancelling = 'true'
    span.title = testMarkTitle(this.mark)
    span.setAttribute('role', 'button')
    span.setAttribute('tabindex', '0')
    span.setAttribute('aria-label', span.title)
    const glyph = document.createElement('span')
    glyph.className = 'dsh-files-test-glyph'
    glyph.setAttribute('aria-hidden', 'true')
    span.append(glyph)
    return span
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof TestMark &&
      other.mark.id === this.mark.id &&
      other.mark.status === this.mark.status &&
      other.mark.cancelling === this.mark.cancelling &&
      other.mark.message === this.mark.message &&
      other.mark.label === this.mark.label &&
      other.mark.durationMs === this.mark.durationMs
    )
  }
}

/**
 * 行号（1-based）+ 测试标记 → CodeMirror 标记集合。
 *
 * 越界 / 重复行跳过；`RangeSet` 的零长度 range 放在行首（gutter 按行渲染）。
 */
export function testMarksOf(
  doc: string,
  marks: readonly EditorTestMark[],
): RangeSet<GutterMarker> {
  const lineStarts: number[] = [0]
  for (let index = 0; index < doc.length; index += 1) {
    if (doc[index] === '\n') lineStarts.push(index + 1)
  }
  const seen = new Set<number>()
  const entries: { from: number; to: number; value: GutterMarker }[] = []
  for (const mark of marks) {
    const from = lineStarts[mark.line - 1]
    if (from === undefined || seen.has(from)) continue
    seen.add(from)
    entries.push({ from, to: from, value: new TestMark(mark) })
  }
  return RangeSet.of(entries, true)
}

interface PositionedMark {
  readonly pos: number
  readonly mark: EditorTestMark
}

interface MarkState {
  readonly rangeSet: RangeSet<GutterMarker>
  readonly marks: readonly PositionedMark[]
}

function rangeSetOfPositions(positioned: readonly PositionedMark[]): RangeSet<GutterMarker> {
  const seen = new Set<number>()
  const entries: { from: number; to: number; value: GutterMarker }[] = []
  for (const entry of positioned) {
    if (!Number.isFinite(entry.pos) || seen.has(entry.pos)) continue
    seen.add(entry.pos)
    entries.push({ from: entry.pos, to: entry.pos, value: new TestMark(entry.mark) })
  }
  return RangeSet.of(entries, true)
}

function markStateOf(doc: string, marks: readonly EditorTestMark[]): MarkState {
  const lineStarts: number[] = [0]
  for (let index = 0; index < doc.length; index += 1) {
    if (doc[index] === '\n') lineStarts.push(index + 1)
  }
  const seen = new Set<number>()
  const positioned: PositionedMark[] = []
  for (const mark of marks) {
    const pos = lineStarts[mark.line - 1]
    if (pos === undefined || seen.has(pos)) continue
    seen.add(pos)
    positioned.push({ pos, mark })
  }
  return { rangeSet: rangeSetOfPositions(positioned), marks: positioned }
}

function markAtLine(
  view: EditorView,
  lineFrom: number,
  field: StateField<MarkState>,
): EditorTestMark | undefined {
  const lineNumber = view.state.doc.lineAt(lineFrom).number
  return view.state
    .field(field)
    .marks.find((entry) => view.state.doc.lineAt(entry.pos).number === lineNumber)?.mark
}

/**
 * 生成测试 gutter 扩展。
 * - `save`：运行前把当前编辑器内容落盘（文件干净时 save 本身是 no-op）。
 */
export function testGutterExtensions(
  api: EditorTestApi,
  sessionId: string,
  path: string,
  save?: () => Promise<boolean>,
): Extension[] {
  const readMarks = (): readonly EditorTestMark[] => {
    try {
      return api.marks(sessionId, path)
    } catch {
      return []
    }
  }
  const build = (doc: string): MarkState => markStateOf(doc, readMarks())

  const field = StateField.define<MarkState>({
    create: (state) => build(state.doc.toString()),
    update(value, transaction) {
      if (transaction.docChanged) {
        const positioned = value.marks.map((entry) => ({
          pos: transaction.changes.mapPos(entry.pos, 1),
          mark: entry.mark,
        }))
        return { rangeSet: rangeSetOfPositions(positioned), marks: positioned }
      }
      for (const effect of transaction.effects) {
        if (effect.is(refreshMarks)) return build(transaction.state.doc.toString())
      }
      return value
    },
  })

  const clickedLine = (line: BlockInfo, event: Event): number | undefined => {
    const target = event.target
    const mark = target instanceof Element ? target.closest('.dsh-files-test-mark') : null
    if (mark === null) return undefined
    return line.from
  }

  const runAt = (view: EditorView, pos: number): void => {
    const mark = markAtLine(view, pos, field)
    if (mark === undefined) return
    if (mark.status === 'running') {
      if (mark.cancelling !== true) {
        try {
          api.cancel(sessionId, path, mark.id)
        } catch (cause) {
          showEditorNotice(view, cause instanceof Error ? cause.message : String(cause))
        }
      }
      return
    }
    void (async () => {
      if (save !== undefined) {
        let saved = false
        try {
          saved = await save()
        } catch {
          saved = false
        }
        if (!saved) {
          showEditorNotice(view, t('test.saveFailed'))
          return
        }
      }
      let outcome
      try {
        outcome = await api.run(sessionId, path, mark.id)
      } catch (cause) {
        showEditorNotice(view, cause instanceof Error ? cause.message : String(cause))
        return
      }
      if (outcome.status === 'failed') {
        const message = outcome.message ?? outcome.outputTail ?? ''
        const concise = conciseFailure(message)
        showEditorNotice(
          view,
          `${t('test.failed')} ${mark.label}${concise === '' ? '' : ` — ${concise}`}`,
        )
      } else if (outcome.status === 'cancelled') {
        showEditorNotice(view, `${t('test.cancelled')} ${mark.label}`)
      }
    })()
  }

  const handleGutterEvent = (view: EditorView, line: BlockInfo, event: Event): boolean => {
    switch (event.type) {
      case 'mousedown': {
        const mouse = event as MouseEvent
        if (mouse.button !== 0) return false
        const pos = clickedLine(line, event)
        if (pos === undefined) return false
        mouse.preventDefault()
        runAt(view, pos)
        return true
      }
      case 'keydown': {
        const key = event as KeyboardEvent
        if (key.key !== 'Enter' && key.key !== ' ') return false
        const pos = clickedLine(line, event)
        if (pos === undefined) return false
        key.preventDefault()
        runAt(view, pos)
        return true
      }
      default:
        return false
    }
  }

  const marksGutter = gutter({
    class: 'dsh-files-test-gutter',
    markers: (view) => view.state.field(field).rangeSet,
    domEventHandlers: {
      mousedown: handleGutterEvent,
      keydown: handleGutterEvent,
    },
  })

  const syncPlugin = ViewPlugin.fromClass(
    class {
      private readonly unsubscribe: () => void
      constructor(private readonly view: EditorView) {
        this.unsubscribe = api.subscribe(sessionId, () => {
          this.view.dispatch({ effects: refreshMarks.of(null) })
        })
      }
      destroy(): void {
        this.unsubscribe()
      }
    },
  )

  return [field, marksGutter, syncPlugin]
}
