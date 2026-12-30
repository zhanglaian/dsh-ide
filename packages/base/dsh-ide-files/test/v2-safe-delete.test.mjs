/**
 * 安全删除：光标声明定位、引用核对、整行清理与本地保存。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const clientBase = (() => {
  const raw = process.env.DSH_IDE_FILES_CLIENT_LIB
  if (raw === undefined || raw === '') return new URL('../.scratch/client/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return new URL(raw.endsWith('/') ? raw : `${raw}/`, `file://${process.cwd()}/`).href
})()

const safeDelete = await import(`${clientBase}client/editor/v2-safe-delete.js`)
const keymap = await import(`${clientBase}client/keymap/index.js`)

const RANGE = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })

function installNoticeDom() {
  const previousWindow = globalThis.window
  const created = []
  globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms) }
  globalThis.document = {
    createElement() {
      const node = {
        className: '',
        textContent: '',
        remove() {},
        setAttribute() {},
      }
      created.push(node)
      return node
    },
  }
  return {
    created,
    restore() {
      globalThis.window = previousWindow
    },
  }
}

function fakeView(initial) {
  let text = initial
  const notices = []
  const view = {
    state: {
      doc: {
        toString: () => text,
        get length() {
          return text.length
        },
      },
      selection: { main: { from: 0, to: 0 } },
    },
    dom: {
      isConnected: true,
      querySelector: () => null,
      append(node) {
        notices.push(node)
      },
    },
    dispatch(spec) {
      const changes = Array.isArray(spec.changes) ? spec.changes : [spec.changes]
      for (const change of [...changes].sort((left, right) => (right.from ?? 0) - (left.from ?? 0))) {
        text = text.slice(0, change.from ?? 0) + (change.insert ?? '') + text.slice(change.to ?? change.from ?? 0)
      }
    },
    focus() {},
  }
  return { view, notices, text: () => text }
}

const CONTEXT = {
  root: '/w',
  fileName: 'Demo.java',
  languageId: 'java',
  uri: 'src/Demo.java',
  sessionId: 's1',
}

test('deletionRangeOf：独占整行连同缩进换行删除；行内其它语句不误删', () => {
  const text = 'class Demo {\n  void unused() {\n    work();\n  }\n}\n'
  const range = RANGE(1, 2, 3, 3)
  assert.deepEqual(safeDelete.deletionRangeOf(text, range), RANGE(1, 0, 4, 0))

  const inline = 'const a = 1; const b = 2;\n'
  const rangeB = RANGE(0, 15, 0, 23)
  assert.deepEqual(safeDelete.deletionRangeOf(inline, rangeB), rangeB)
  assert.equal(safeDelete.deletionRangeOf('abc', RANGE(0, 0, 9, 9)), undefined)
})

test('usageLocationsOf：只在同文件声明位置（selectionRange / 精确 symbol range）不算引用', () => {
  const symbol = { range: RANGE(1, 2, 3, 3), selectionRange: RANGE(1, 7, 1, 13) }
  const locations = [
    { uri: 'src/Demo.java', range: RANGE(1, 7, 1, 13) },
    { uri: 'src/Demo.java', range: RANGE(1, 2, 3, 3) },
    { uri: 'src/Demo.java', range: RANGE(2, 4, 2, 8) },
    { uri: 'src/Other.java', range: RANGE(0, 0, 0, 4) },
  ]
  assert.deepEqual(safeDelete.usageLocationsOf('src/Demo.java', symbol, locations), [
    { uri: 'src/Demo.java', range: RANGE(2, 4, 2, 8) },
    { uri: 'src/Other.java', range: RANGE(0, 0, 0, 4) },
  ])
  assert.equal(safeDelete.deletableSymbolAt([{ name: 'Demo', kind: 'class', selectionRange: RANGE(0, 6, 0, 10), range: RANGE(0, 0, 4, 1), children: [] }], { line: 0, character: 7 }).name, 'Demo')
  assert.equal(safeDelete.deletableSymbolAt([{ name: 'Demo', kind: 'class', selectionRange: RANGE(0, 6, 0, 10), range: RANGE(0, 0, 4, 1), children: [] }], { line: 2, character: 1 }), undefined)
})

function symbolsAndReferences({ references }) {
  const calls = []
  const bridge = {
    async requestFeature(input) {
      calls.push(input)
      if (input.feature === 'documentSymbols') {
        return {
          ok: true,
          feature: 'documentSymbols',
          value: [
            { name: 'Demo', kind: 'class', range: RANGE(0, 0, 4, 1), selectionRange: RANGE(0, 6, 0, 10), children: [] },
            { name: 'unused', kind: 'method', range: RANGE(1, 2, 3, 3), selectionRange: RANGE(1, 7, 1, 13), children: [] },
          ],
        }
      }
      if (input.feature === 'references') return { ok: true, feature: 'references', value: references }
      return { ok: false, feature: input.feature, failure: { code: 'unsupported', message: 'unsupported' } }
    },
  }
  return { bridge, calls }
}

test('performSafeDelete：无引用 → 本地 dispatch 整行删除并触发保存；有引用 / 查询失败 → 不删', async () => {
  const dom = installNoticeDom()
  const source = 'class Demo {\n  void unused() {\n    work();\n  }\n}\n'
  try {
    const { bridge, calls } = symbolsAndReferences({
      references: [{ uri: 'src/Demo.java', range: RANGE(1, 7, 1, 13) }],
    })
    const fake = fakeView(source)
    let saves = 0
    const unbind = keymap.bindEditorKeymapContext(fake.view, () => ({ onSave: () => { saves += 1 } }))
    try {
      await safeDelete.performSafeDelete(fake.view, { ...CONTEXT, bridge }, { line: 1, character: 8 })
    } finally {
      unbind()
    }
    assert.equal(fake.text(), 'class Demo {\n}\n')
    assert.equal(saves, 1)
    assert.ok(calls.some((call) => call.feature === 'documentSymbols'))
    assert.deepEqual(calls.find((call) => call.feature === 'references').request, {
      uri: 'src/Demo.java',
      position: { line: 1, character: 7 },
      context: { includeDeclaration: true },
    })
    assert.ok(fake.notices.some((notice) => /已安全删除|Safely deleted/u.test(notice.textContent)))

    const used = symbolsAndReferences({
      references: [
        { uri: 'src/Demo.java', range: RANGE(1, 7, 1, 13) },
        { uri: 'src/Demo.java', range: RANGE(2, 4, 2, 8) },
      ],
    })
    const unchanged = fakeView(source)
    await safeDelete.performSafeDelete(unchanged.view, { ...CONTEXT, bridge: used.bridge }, { line: 1, character: 8 })
    assert.equal(unchanged.text(), source)
    assert.ok(unchanged.notices.some((notice) => /仍有|reference/u.test(notice.textContent)))

    const broken = {
      async requestFeature(input) {
        if (input.feature === 'documentSymbols') {
          return {
            ok: true,
            value: [
              { name: 'unused', kind: 'method', range: RANGE(1, 2, 3, 3), selectionRange: RANGE(1, 7, 1, 13) },
            ],
          }
        }
        return { ok: false, feature: input.feature, failure: { code: 'timeout', message: 'references timed out' } }
      },
    }
    const timedOut = fakeView(source)
    await safeDelete.performSafeDelete(timedOut.view, { ...CONTEXT, bridge: broken }, { line: 1, character: 8 })
    assert.equal(timedOut.text(), source, 'reference check failure must never delete')
    assert.ok(timedOut.notices.some((notice) => /核对引用|reference/u.test(notice.textContent)))
  } finally {
    dom.restore()
  }
})
