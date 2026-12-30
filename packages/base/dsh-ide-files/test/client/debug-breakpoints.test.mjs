/**
 * 条件 / 命中次数 / 日志断点在编辑器 gutter 上的可发现性：
 * - 圆点标记的 tooltip 带上条件 / 命中次数 / 日志 + 右键编辑提示；
 * - 标记按 condition / hitCondition / logMessage 区分（eq 不相等，状态变化会重画）；
 * - `breakpointTooltipOf` 对静音 / 未生效原因保持可读。
 *
 * 右键浮层的 DOM 交互不在 Node 里跑（没有 jsdom）；它调用的 `updateBreakpoint`
 * 转发由 runs 的 `debug-watch.test.mjs` 覆盖。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { EditorState } = await import('@codemirror/state')
const { EditorView, lineNumberMarkers } = await import('@codemirror/view')
const { debugExtensions, breakpointTooltipOf } = await import('../../.scratch/client/client/editor/debug.js')

const FILE = 'src/main/java/com/example/Demo.java'
const DOC = ['class Demo {', '  void run() {', '    int count = 2;', '    int i = 1;', '    use(count, i);', '  }', '}'].join('\n')

const BREAKPOINTS = [
  { line: 3, applied: true, condition: 'count > 2' },
  { line: 4, applied: true, hitCondition: '>= 3', logMessage: 'i={i}' },
  { line: 5, applied: false, error: 'no executable code at this line', condition: 'flag', hitCondition: '% 2', logMessage: 'x={x}' },
  { line: 6, applied: true },
]

function fakeApi() {
  return {
    refresh: async () => undefined,
    toggleBreakpoint: async () => undefined,
    updateBreakpoint: async () => undefined,
    breakpoints: () => BREAKPOINTS,
    muted: () => false,
    debuggable: () => true,
    subscribe: () => () => undefined,
    onPause: () => () => undefined,
    paused: () => undefined,
    hover: async () => undefined,
  }
}

function resolve(provider, state) {
  return typeof provider === 'function' ? provider({ state }) : provider
}

/** 用最小 document 桩调 marker.toDOM()（只读 className / title）。 */
function markerDoms(state) {
  const original = globalThis.document
  globalThis.document = {
    createElement: () => ({ className: '', title: '' }),
  }
  try {
    const rows = []
    for (const provider of state.facet(lineNumberMarkers)) {
      const set = resolve(provider, state)
      if (set === undefined || set === null) continue
      set.between(0, state.doc.length, (from, _to, value) => {
        if (typeof value.toDOM !== 'function') return
        rows.push({ line: state.doc.lineAt(from).number, dom: value.toDOM(), marker: value })
      })
    }
    return rows
  } finally {
    globalThis.document = original
  }
}

test('gutter 圆点：条件 / 命中次数 / 日志写进 tooltip，并带 has-condition / has-hit / has-log 类', () => {
  const state = EditorState.create({ doc: DOC, extensions: debugExtensions(fakeApi(), 's1', FILE) })
  const rows = markerDoms(state)
  assert.deepEqual(rows.map((row) => row.line), [3, 4, 5, 6])

  const conditional = rows.find((row) => row.line === 3)
  assert.match(conditional.dom.className, /dsh-files-breakpoint-dot/u)
  assert.match(conditional.dom.className, /has-condition/u)
  assert.doesNotMatch(conditional.dom.className, /has-log/u)
  assert.doesNotMatch(conditional.dom.className, /has-hit/u)
  assert.match(conditional.dom.title, /条件: count > 2/u)
  assert.match(conditional.dom.title, /右键编辑/u)

  const logpoint = rows.find((row) => row.line === 4)
  assert.match(logpoint.dom.className, /has-log/u)
  assert.match(logpoint.dom.className, /has-hit/u)
  assert.doesNotMatch(logpoint.dom.className, /has-condition/u)
  assert.match(logpoint.dom.title, /命中次数: >= 3/u)
  assert.match(logpoint.dom.title, /日志: i=\{i\}/u)

  const missing = rows.find((row) => row.line === 5)
  assert.match(missing.dom.className, /is-missing/u)
  assert.match(missing.dom.className, /has-condition/u)
  assert.match(missing.dom.className, /has-hit/u)
  assert.match(missing.dom.className, /has-log/u)
  assert.match(missing.dom.title, /断点未生效：no executable code at this line/u)
  assert.match(missing.dom.title, /条件: flag/u)
  assert.match(missing.dom.title, /命中次数: % 2/u)
  assert.match(missing.dom.title, /日志: x=\{x\}/u)

  const plain = rows.find((row) => row.line === 6)
  assert.doesNotMatch(plain.dom.className, /has-condition|has-hit|has-log|is-missing/u)
  assert.match(plain.dom.title, /右键编辑/u)

  // 条件不同的两个断点标记不相等（否则 CodeMirror 不会重画 tooltip）。
  const twoStates = [
    EditorState.create({
      doc: DOC,
      extensions: debugExtensions(
        { ...fakeApi(), breakpoints: () => [{ line: 3, applied: true, condition: 'a' }] },
        's2',
        FILE,
      ),
    }),
    EditorState.create({
      doc: DOC,
      extensions: debugExtensions(
        { ...fakeApi(), breakpoints: () => [{ line: 3, applied: true, condition: 'b' }] },
        's3',
        FILE,
      ),
    }),
  ]
  const [first] = markerDoms(twoStates[0])
  const [second] = markerDoms(twoStates[1])
  assert.equal(first.marker.eq(second.marker), false)

  // 命中次数不同的两个断点同样要重画。
  const hitStates = [
    EditorState.create({
      doc: DOC,
      extensions: debugExtensions(
        { ...fakeApi(), breakpoints: () => [{ line: 3, applied: true, hitCondition: '>= 2' }] },
        's4',
        FILE,
      ),
    }),
    EditorState.create({
      doc: DOC,
      extensions: debugExtensions(
        { ...fakeApi(), breakpoints: () => [{ line: 3, applied: true, hitCondition: '>= 3' }] },
        's5',
        FILE,
      ),
    }),
  ]
  const [firstHit] = markerDoms(hitStates[0])
  const [secondHit] = markerDoms(hitStates[1])
  assert.equal(firstHit.marker.eq(secondHit.marker), false)
})

test('breakpointTooltipOf：静音 / 未生效原因与条件 / 命中次数 / 日志可读', () => {
  const muted = breakpointTooltipOf(
    { line: 3, applied: true, condition: 'count > 2', hitCondition: '>= 3', logMessage: 'count={count}' },
    true,
  )
  assert.match(muted, /断点已静音/u)
  assert.match(muted, /条件: count > 2/u)
  assert.match(muted, /命中次数: >= 3/u)
  assert.match(muted, /日志: count=\{count\}/u)

  const missing = breakpointTooltipOf({ line: 5, applied: false, error: 'bad line' })
  assert.match(missing, /断点未生效：bad line/u)
  assert.match(missing, /右键编辑/u)
})
