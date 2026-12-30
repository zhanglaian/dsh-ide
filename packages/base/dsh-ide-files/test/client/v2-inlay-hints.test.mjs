// Inlay Hints（`editor/v2-inlay-hints.ts`）：DTO 归一 / 位置越界 / 装饰 / 控制器。
//
// 验收口径：
// 1. 请求 `inlayHints`，range 是全文范围；label 支持字符串与 part 数组（拼接）；
// 2. 位置越界 / 非整数 / 非法形状的提示整条丢弃，不画装饰；
// 3. 失败 / 超时 / 无 provider / 无上下文：安静清空（不抛、不阻塞），
//    失败不会留下旧提示；
// 4. 开关默认开启（localStorage 键 `dsh-devtools:files:inlay-hints:v1`，'0' 关闭）；
// 5. 文档变更 debounce；旧请求的迟到结果作废；切文件重配、卸载 dispose 清理；
//    文档没有 v2 上下文时不发请求。
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { EditorState, Text } from '@codemirror/state'
import { installDom } from './dom.mjs'
import { deferred, fakeBridge, flushMicrotasks, sleep } from './v2-test-helpers.mjs'

installDom()

const h = await import('../../.scratch/client/client/editor/v2-inlay-hints.js')

const DOC = Text.of(['ab', 'cde', ''])

afterEach(() => {
  h.writeInlayHintsEnabled(true)
})

/** 保存 `setInlayHints` 结果的假视图。 */
function fakeView(text, { connected = true } = {}) {
  let doc = Text.of(text.split('\n'))
  const dispatches = []
  const view = {
    dom: { isConnected: connected },
    dispatches,
    get state() {
      return { doc }
    },
    setDoc(next) {
      doc = Text.of(next.split('\n'))
    },
    setConnected(next) {
      view.dom = { isConnected: next }
    },
    dispatch(spec) {
      dispatches.push(spec)
    },
  }
  return view
}

/** 所有 setInlayHints 效果的值（按 dispatch 顺序）。 */
function hintValues(view) {
  return view.dispatches
    .filter((spec) => spec?.effects?.is?.(h.setInlayHints) === true)
    .map((spec) => spec.effects.value)
}

/** 一次完整请求上下文。 */
function contextOf(bridge, overrides = {}) {
  return {
    bridge,
    root: '/w',
    languageId: 'probe',
    fileName: 'a.probe',
    sessionId: 's-1',
    uri: 'a.probe',
    ...overrides,
  }
}

// ───────────────────────────── 开关 ─────────────────────────────

test('★ 开关默认开启；localStorage 键读写一致；异常按开启 / 不抛处理', () => {
  assert.equal(h.INLAY_HINTS_KEY, 'dsh-devtools:files:inlay-hints:v1')
  assert.equal(h.INLAY_HINTS_DEBOUNCE_MS, 300)
  assert.equal(h.INLAY_HINTS_TIMEOUT_MS, 5000)
  globalThis.localStorage.removeItem(h.INLAY_HINTS_KEY)
  assert.equal(h.readInlayHintsEnabled(), true, '没有键 = 默认开启')
  h.writeInlayHintsEnabled(false)
  assert.equal(globalThis.localStorage.getItem(h.INLAY_HINTS_KEY), '0')
  assert.equal(h.readInlayHintsEnabled(), false)
  h.writeInlayHintsEnabled(true)
  assert.equal(globalThis.localStorage.getItem(h.INLAY_HINTS_KEY), '1')
  assert.equal(h.readInlayHintsEnabled(), true)
  assert.equal(h.readInlayHintsEnabled(null), true)
  assert.equal(
    h.readInlayHintsEnabled({
      getItem() {
        throw new Error('denied')
      },
      setItem() {},
      removeItem() {},
    }),
    true,
  )
  assert.doesNotThrow(() =>
    h.writeInlayHintsEnabled(false, {
      getItem: () => null,
      setItem() {
        throw new Error('quota')
      },
      removeItem() {},
    }),
  )
  assert.equal(
    h.readInlayHintsEnabled({ getItem: (key) => (key === h.INLAY_HINTS_KEY ? '0' : null), setItem() {}, removeItem() {} }),
    false,
  )
  h.writeInlayHintsEnabled(true)
})

// ───────────────────────────── 归一 / 位置 ─────────────────────────────

test('★ normalizeInlayHint：字符串 label、part 数组拼接、tooltip / kind / padding 归一', () => {
  assert.deepEqual(
    h.normalizeInlayHint({
      position: { line: 1, character: 2 },
      label: ': number',
      kind: 'type',
      tooltip: 'the type',
      paddingLeft: true,
    }),
    {
      position: { line: 1, character: 2 },
      label: ': number',
      kind: 'type',
      tooltip: 'the type',
      paddingLeft: true,
      paddingRight: false,
    },
  )
  assert.deepEqual(
    h.normalizeInlayHint({
      position: { line: 0, character: 0 },
      label: [
        { value: 'name', tooltip: 'the name' },
        { value: ': ' },
        { value: 'string' },
      ],
      kind: 'parameter',
      tooltip: { kind: 'markdown', value: '**docs**' },
      paddingRight: true,
    }),
    {
      position: { line: 0, character: 0 },
      label: 'name: string',
      kind: 'parameter',
      tooltip: '**docs**',
      paddingLeft: false,
      paddingRight: true,
    },
  )
  // 未知 kind 忽略；缺省 padding 为 false；tooltip 形状不认识则忽略
  assert.deepEqual(
    h.normalizeInlayHint({
      position: { line: 0, character: 0 },
      label: 'x',
      kind: 'weird',
      tooltip: { kind: 'markdown' },
      paddingLeft: 'yes',
    }),
    { position: { line: 0, character: 0 }, label: 'x', paddingLeft: false, paddingRight: false },
  )
  for (const bad of [
    null,
    undefined,
    'hint',
    [],
    {},
    { position: { line: 0, character: 0 } },
    { position: { line: 0, character: 0 }, label: 42 },
    { position: { line: 0, character: 0 }, label: [42] },
    { position: { line: 0, character: 0 }, label: [{ value: 42 }] },
    { position: { line: -1, character: 0 }, label: 'x' },
    { position: { line: 0, character: -1 }, label: 'x' },
    { position: { line: 0.5, character: 0 }, label: 'x' },
    { position: { line: 0, character: 1.5 }, label: 'x' },
    { label: 'x' },
  ]) {
    assert.equal(h.normalizeInlayHint(bad), undefined, JSON.stringify(bad))
  }
})

test('★ 位置越界 / 非整数整条丢弃；合法位置映射成 UTF-16 偏移', () => {
  // 行起点：0、3、7；行尾：2、6、7
  assert.equal(h.inlayHintOffsetOf(DOC, { line: 0, character: 0 }), 0)
  assert.equal(h.inlayHintOffsetOf(DOC, { line: 0, character: 2 }), 2)
  assert.equal(h.inlayHintOffsetOf(DOC, { line: 1, character: 0 }), 3)
  assert.equal(h.inlayHintOffsetOf(DOC, { line: 1, character: 3 }), 6)
  assert.equal(h.inlayHintOffsetOf(DOC, { line: 2, character: 0 }), 7)
  for (const bad of [
    { line: 3, character: 0 },
    { line: 0, character: 3 },
    { line: 1, character: 4 },
    { line: -1, character: 0 },
    { line: 0, character: -1 },
    { line: 0.5, character: 0 },
    { line: 0, character: 1.5 },
    { line: Number.NaN, character: 0 },
    { line: 0, character: Number.POSITIVE_INFINITY },
  ]) {
    assert.equal(h.inlayHintOffsetOf(DOC, bad), undefined, JSON.stringify(bad))
  }
})

test('★ inlayHintsToSpecs：合法项按偏移稳定排序；越界 / 非法项丢弃', () => {
  const specs = h.inlayHintsToSpecs(DOC, [
    { position: { line: 1, character: 2 }, label: 'second', kind: 'parameter' },
    {
      position: { line: 0, character: 1 },
      label: [{ value: 'a' }, { value: 'b' }],
      paddingLeft: true,
    },
    { position: { line: 1, character: 99 }, label: 'out of range' },
    { position: { line: 9, character: 0 }, label: 'out of lines' },
    { position: { line: 0, character: 0.5 }, label: 'fractional' },
    { position: { line: 0, character: 0 }, label: 7 },
    null,
    'nope',
  ])
  assert.deepEqual(specs, [
    { position: { line: 0, character: 1 }, label: 'ab', paddingLeft: true, paddingRight: false, offset: 1 },
    {
      position: { line: 1, character: 2 },
      label: 'second',
      kind: 'parameter',
      paddingLeft: false,
      paddingRight: false,
      offset: 5,
    },
  ])
  assert.deepEqual(h.inlayHintsToSpecs(DOC, []), [])
  assert.deepEqual(h.inlayHintsToSpecs(DOC, [null, {}]), [])
  // 非数组输入（JS 调用）安静为空
  assert.deepEqual(h.inlayHintsToSpecs(DOC, null), [])
})

test('fullDocumentRangeOf：全文范围从 0:0 到末行行尾（含尾随空行）', () => {
  assert.deepEqual(h.fullDocumentRangeOf(DOC), {
    start: { line: 0, character: 0 },
    end: { line: 2, character: 0 },
  })
  assert.deepEqual(h.fullDocumentRangeOf(Text.of(['one', 'two'])), {
    start: { line: 0, character: 0 },
    end: { line: 1, character: 3 },
  })
})

// ───────────────────────────── 请求 ─────────────────────────────

test('★ inlayHintsViaV2：请求 DTO（feature / 全文 range / uri / session）；过滤非法项', async () => {
  const valid = { position: { line: 0, character: 1 }, label: 'v', kind: 'type' }
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'inlayHints',
    value: [
      valid,
      { position: { line: 0, character: 1 }, label: 'parts', kind: 'parameter' },
      { position: { line: -1, character: 0 }, label: 'bad' },
      { position: { line: 0, character: 0 }, label: 12 },
      'nope',
    ],
  }))
  const range = h.fullDocumentRangeOf(DOC)
  const raw = await h.inlayHintsViaV2(bridge, {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    range,
    uri: 'src/a.probe',
    sessionId: 's-1',
  })
  assert.equal(raw.length, 2)
  assert.equal(raw[0].label, 'v')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'inlayHints')
  assert.equal(calls[0].languageId, 'probe')
  assert.equal(calls[0].root, '/w')
  assert.equal(calls[0].sessionId, 's-1')
  assert.deepEqual(calls[0].request, { uri: 'src/a.probe', range })
  assert.equal(calls[0].timeoutMs, 10_000, '未传 timeoutMs 时用通用默认值')

  const custom = fakeBridge(async () => ({ ok: true, feature: 'inlayHints', value: [] }))
  await h.inlayHintsViaV2(custom.bridge, {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    range,
    timeoutMs: 123,
  })
  assert.equal(custom.calls[0].timeoutMs, 123)
  assert.equal(custom.calls[0].request.uri, 'a.probe')
})

test('inlayHintsViaV2：无桥 / 非法 range / 非法 URI 不发请求；失败 / 超时 / 非法值 → undefined', async () => {
  const range = h.fullDocumentRangeOf(DOC)
  const params = { root: '/w', fileName: 'a.probe', languageId: 'probe', range }
  assert.equal(await h.inlayHintsViaV2(undefined, params), undefined)
  const unused = fakeBridge(async () => ({ ok: true, feature: 'inlayHints', value: [] }))
  assert.equal(
    await h.inlayHintsViaV2(unused.bridge, { ...params, range: { start: { line: 1, character: 0 }, end: { line: 0, character: 0 } } }),
    undefined,
  )
  assert.equal(await h.inlayHintsViaV2(unused.bridge, { ...params, uri: '../escape' }), undefined)
  assert.equal(await h.inlayHintsViaV2(unused.bridge, { ...params, fileName: '/outside/a.probe', uri: undefined }), undefined)
  assert.equal(unused.calls.length, 0)

  for (const response of [
    undefined,
    { ok: false, failure: { code: 'unsupported', message: 'none' } },
    { ok: true, feature: 'inlayHints', value: { not: 'an array' } },
  ]) {
    const { bridge } = fakeBridge(async () => response)
    assert.equal(await h.inlayHintsViaV2(bridge, params), undefined, JSON.stringify(response))
  }
  const throwing = fakeBridge(async () => {
    throw new Error('closed')
  })
  assert.equal(await h.inlayHintsViaV2(throwing.bridge, params), undefined)
  const hanging = fakeBridge(() => new Promise(() => {}))
  const started = Date.now()
  assert.equal(await h.inlayHintsViaV2(hanging.bridge, { ...params, timeoutMs: 10 }), undefined)
  assert.ok(Date.now() - started < 1000)
})

// ───────────────────────────── 装饰 / StateField ─────────────────────────────

test('★ inlayHintDecorations：每个合法提示一个 widget decoration，位置为 UTF-16 偏移', () => {
  const specs = h.inlayHintsToSpecs(DOC, [
    { position: { line: 0, character: 1 }, label: 'n', kind: 'type' },
    { position: { line: 1, character: 2 }, label: ': string', kind: 'parameter', tooltip: 'tip', paddingLeft: true },
  ])
  const set = h.inlayHintDecorations(DOC, specs)
  const seen = []
  set.between(0, DOC.length, (from, to, value) => {
    seen.push({ from, to, widget: value.spec.widget })
  })
  assert.deepEqual(
    seen.map((item) => item.from),
    [1, 5],
  )
  assert.equal(seen.every((item) => item.widget instanceof h.InlayHintWidget), true)
  assert.equal(seen[0].widget.spec.label, 'n')
  assert.equal(seen[0].widget.spec.kind, 'type')
  assert.equal(seen[1].widget.spec.label, ': string')
  assert.equal(seen[1].widget.spec.tooltip, 'tip')
  assert.equal(seen[1].widget.spec.paddingLeft, true)
  // 位置越界的 spec（例如文档变化后）不再产出装饰
  const stale = h.inlayHintDecorations(Text.of(['x']), [
    { position: { line: 5, character: 0 }, label: 'stale', paddingLeft: false, paddingRight: false, offset: 99 },
  ])
  assert.equal(stale.size, 0)
})

test('InlayHintWidget：DOM class / dataset / title / padding 与相等判定', () => {
  const widget = new h.InlayHintWidget({
    position: { line: 0, character: 1 },
    label: 'x: number',
    kind: 'parameter',
    tooltip: 'the type',
    paddingLeft: true,
    paddingRight: true,
  })
  const originalCreate = globalThis.document.createElement
  globalThis.document.createElement = () => ({ style: {}, dataset: {}, className: '', textContent: '', title: '' })
  try {
    const dom = widget.toDOM()
    assert.equal(dom.className, 'dsh-files-v2-inlay-hint is-parameter')
    assert.equal(dom.textContent, 'x: number')
    assert.equal(dom.title, 'the type')
    assert.equal(dom.dataset.v2InlayHint, 'parameter')
    assert.equal(dom.style.marginLeft, '0.15em')
    assert.equal(dom.style.marginRight, '0.25em')
    const plain = new h.InlayHintWidget({
      position: { line: 0, character: 0 },
      label: 'plain',
      paddingLeft: false,
      paddingRight: false,
    })
    const plainDom = plain.toDOM()
    assert.equal(plainDom.className, 'dsh-files-v2-inlay-hint')
    assert.equal(plainDom.dataset.v2InlayHint, 'other')
    assert.equal('title' in plainDom, true)
    assert.equal(widget.ignoreEvent(), true)
  } finally {
    globalThis.document.createElement = originalCreate
  }
  const same = new h.InlayHintWidget(widget.spec)
  const otherLabel = new h.InlayHintWidget({ ...widget.spec, label: 'other' })
  const otherKind = new h.InlayHintWidget({ ...widget.spec, kind: 'type' })
  const otherTooltip = new h.InlayHintWidget({ ...widget.spec, tooltip: 'other' })
  const otherPad = new h.InlayHintWidget({ ...widget.spec, paddingRight: false })
  assert.equal(widget.eq(same), true)
  assert.equal(widget.eq(otherLabel), false)
  assert.equal(widget.eq(otherKind), false)
  assert.equal(widget.eq(otherTooltip), false)
  assert.equal(widget.eq(otherPad), false)
})

test('★ inlayHintsField：setInlayHints 装/清装饰；文档变更清空旧装饰（由控制器 debounce 重请求）', () => {
  const specs = h.inlayHintsToSpecs(DOC, [
    { position: { line: 0, character: 1 }, label: 'first' },
    { position: { line: 1, character: 2 }, label: 'second' },
  ])
  let state = EditorState.create({ doc: DOC, extensions: [h.inlayHintsField] })
  assert.equal(state.field(h.inlayHintsField).size, 0, '初始没有装饰')
  state = state.update({ effects: h.setInlayHints.of(specs) }).state
  const positionsOf = (current) => {
    const rows = []
    current.field(h.inlayHintsField).between(0, current.doc.length, (from, _to, value) => {
      rows.push([from, value.spec.widget.spec.label])
    })
    return rows
  }
  assert.deepEqual(positionsOf(state), [
    [1, 'first'],
    [5, 'second'],
  ])
  // 在文档最前面插入 "XY"：旧提示位置/内容已失效，StateField 直接清空
  // （不能在 ViewPlugin.update 里同步 dispatch 清空 —— CodeMirror 禁止更新期间重入）。
  state = state.update({ changes: { from: 0, insert: 'XY' } }).state
  assert.deepEqual(positionsOf(state), [])
  // 用一个越界 spec 替换：整组重算后丢弃，旧装饰也不能残留
  state = state.update({
    effects: h.setInlayHints.of([
      { position: { line: 99, character: 0 }, label: 'gone', paddingLeft: false, paddingRight: false, offset: 0 },
    ]),
  }).state
  assert.deepEqual(positionsOf(state), [])
  // 空集清空
  state = state.update({ effects: h.setInlayHints.of([]) }).state
  assert.equal(state.field(h.inlayHintsField).size, 0)
})

test('inlayHintsExtension：可装进 EditorState（不抛）并带 StateField；无上下文不请求', () => {
  let contextCalls = 0
  const extension = h.inlayHintsExtension({
    getContext: async () => {
      contextCalls += 1
      return undefined
    },
  })
  const state = EditorState.create({ doc: 'x', extensions: [extension] })
  assert.equal(state.field(h.inlayHintsField).size, 0)
  assert.equal(contextCalls, 0, '没有 EditorView 就不会实例化 ViewPlugin / 发请求')
})

// ───────────────────────────── 控制器 ─────────────────────────────

test('★ 控制器：refresh 请求全文 inlayHints 并应用规格（字符串 / parts / 越界丢弃）', async () => {
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'inlayHints',
    value: [
      {
        position: { line: 0, character: 1 },
        label: [{ value: 'x' }, { value: ': ' }, { value: 'number' }],
        kind: 'type',
        paddingLeft: true,
      },
      { position: { line: 1, character: 2 }, label: 'p', kind: 'parameter', tooltip: 'tip' },
      { position: { line: 1, character: 9 }, label: 'out of range' },
      { position: { line: 9, character: 0 }, label: 'out of lines' },
    ],
  }))
  const view = fakeView('ab\ncde\n')
  const controller = h.createInlayHintsController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'inlayHints')
  assert.deepEqual(calls[0].request.range, { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } })
  assert.equal(calls[0].request.uri, 'a.probe')
  assert.equal(calls[0].timeoutMs, 500)
  assert.equal(calls[0].languageId, 'probe')
  assert.equal(calls[0].root, '/w')
  assert.equal(calls[0].sessionId, 's-1')
  assert.deepEqual(calls[0].document, { uri: 'a.probe', text: 'ab\ncde\n' }, '请求带当前编辑器文档 overlay')
  const values = hintValues(view)
  assert.equal(values.length, 1)
  assert.deepEqual(
    values[0].map((spec) => [spec.offset, spec.label, spec.kind, spec.tooltip, spec.paddingLeft]),
    [
      [1, 'x: number', 'type', undefined, true],
      [5, 'p', 'parameter', 'tip', false],
    ],
  )
  // 文档改动后再次请求：overlay 文本与当前视图一致（不是首次文本）。
  view.setDoc('xy\n')
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].document, { uri: 'a.probe', text: 'xy\n' })
  controller.dispose()
})

test('★ 失败 / 超时 / 上下文缺席 / 异常都安静清空旧提示，不抛', async () => {
  let response = { ok: true, feature: 'inlayHints', value: [{ position: { line: 0, character: 1 }, label: 'old' }] }
  const { bridge, calls } = fakeBridge(async () => response)
  const view = fakeView('ab\n')
  let context = contextOf(bridge)
  const controller = h.createInlayHintsController({
    view,
    getContext: async () => context,
    isEnabled: () => true,
    timeoutMs: 20,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(hintValues(view).at(-1).length, 1, '首次成功画出一条')

  // 业务失败：保留旧装饰是不对的，必须清空
  response = { ok: false, failure: { code: 'unsupported', message: 'none' } }
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(hintValues(view).at(-1), [])
  assert.equal(calls.length, 2)

  // 重新成功 → 然后请求抛错 → 清空
  response = { ok: true, feature: 'inlayHints', value: [{ position: { line: 0, character: 0 }, label: 'again' }] }
  controller.refresh()
  await flushMicrotasks()
  assert.equal(hintValues(view).at(-1).length, 1)
  response = undefined
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(hintValues(view).at(-1), [])

  // 值形状非法 → undefined → 清空
  response = { ok: true, feature: 'inlayHints', value: 'bad' }
  controller.refresh()
  await flushMicrotasks()
  assert.equal(hintValues(view).at(-1).length, 0)

  // 无上下文：不请求、清空
  const before = calls.length
  context = undefined
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, before)
  assert.deepEqual(hintValues(view).at(-1), [])

  // getContext 抛错：不抛、不请求
  const throwing = h.createInlayHintsController({
    view,
    getContext: () => {
      throw new Error('context failed')
    },
    isEnabled: () => true,
  })
  throwing.refresh()
  await flushMicrotasks()
  throwing.dispose()

  // 超时：raw undefined → 清空旧提示
  response = { ok: true, feature: 'inlayHints', value: [{ position: { line: 0, character: 0 }, label: 'slow' }] }
  const hanging = fakeBridge(() => new Promise(() => {}))
  const slowView = fakeView('ab\n')
  const slow = h.createInlayHintsController({
    view: slowView,
    getContext: () => contextOf(hanging.bridge),
    isEnabled: () => true,
    timeoutMs: 10,
  })
  slow.refresh()
  await sleep(40)
  assert.equal(hanging.calls.length, 1)
  slow.dispose()
  controller.dispose()
})

test('★ 控制器：开关关闭不发请求；关闭时清空已有提示；默认读 localStorage', async () => {
  let enabled = false
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 0, character: 0 }, label: 'hint' }],
  }))
  const view = fakeView('ab\n')
  const controller = h.createInlayHintsController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => enabled,
    debounceMs: 10,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 0, '关闭时不发请求')
  assert.equal(view.dispatches.length, 0)

  enabled = true
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(hintValues(view).at(-1).length, 1)

  enabled = false
  controller.notifyDocChanged()
  assert.deepEqual(hintValues(view).at(-1), [], '关闭后立即清空已有提示')
  await sleep(30)
  assert.equal(calls.length, 1, '关闭后 debounce 到期也不再请求')
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  controller.dispose()

  // 默认 isEnabled = localStorage 键
  h.writeInlayHintsEnabled(false)
  const defaultOff = fakeBridge(async () => ({ ok: true, feature: 'inlayHints', value: [] }))
  const defaultView = fakeView('ab\n')
  const defaultController = h.createInlayHintsController({
    view: defaultView,
    getContext: () => contextOf(defaultOff.bridge),
  })
  defaultController.refresh()
  await flushMicrotasks()
  assert.equal(defaultOff.calls.length, 0)
  defaultController.dispose()
  h.writeInlayHintsEnabled(true)
})

test('★ 文档变更 debounce：连续变更只发一次；先清旧提示', async (t) => {
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 0, character: 0 }, label: 'fresh' }],
  }))
  const view = fakeView('abc\n')
  const controller = h.createInlayHintsController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    debounceMs: 20,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(hintValues(view).at(-1).length, 1, '先有一条旧提示')
  view.dispatches.length = 0
  controller.notifyDocChanged()
  controller.notifyDocChanged()
  controller.notifyDocChanged()
  await sleep(5)
  assert.equal(calls.length, 1, 'debounce 未到不发请求')
  assert.deepEqual(hintValues(view).at(-1), [], '文档变更立刻清掉旧提示')
  await sleep(35)
  assert.equal(calls.length, 2, '连续变更只发一次')
  assert.equal(calls[1].request.range.end.line, 1)
  assert.equal(hintValues(view).at(-1).length, 1)
  assert.equal(
    view.dispatches.some((spec) => spec?.effects?.is?.(h.setInlayHints) && spec.effects.value.length === 0),
    true,
    '文档变更时先清旧提示',
  )
  controller.dispose()
})

test('★ 迟到结果作废：refresh / refresh 只应用最后一次', async () => {
  const pending = []
  const calls = []
  const bridge = {
    requestFeature(params) {
      calls.push(params)
      const item = deferred()
      pending.push(item)
      return item.promise
    },
  }
  const view = fakeView('ab\n')
  const controller = h.createInlayHintsController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  pending[0].resolve({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 0, character: 0 }, label: 'stale' }],
  })
  await flushMicrotasks()
  assert.equal(
    hintValues(view).flat().some((spec) => spec.label === 'stale'),
    false,
    '第一次请求的迟到结果必须被丢弃',
  )
  pending[1].resolve({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 0, character: 0 }, label: 'current' }],
  })
  await flushMicrotasks()
  assert.deepEqual(
    hintValues(view).at(-1).map((spec) => spec.label),
    ['current'],
  )
  controller.dispose()
})

test('★ 切文件（reconfigure）：旧请求作废、旧提示清空、按新文档请求', async () => {
  const pending = []
  const calls = []
  const bridge = {
    requestFeature(params) {
      calls.push(params)
      const item = deferred()
      pending.push(item)
      return item.promise
    },
  }
  let current = { fileName: 'a.probe', uri: 'a.probe' }
  const view = fakeView('old file\n')
  const controller = h.createInlayHintsController({
    view,
    getContext: () => contextOf(bridge, current),
    isEnabled: () => true,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.uri, 'a.probe')

  // 切到新文件：文档变短 + 上下文换文件名
  view.setDoc('x\ny\nz\n')
  current = { fileName: 'b.probe', uri: 'b.probe' }
  controller.reconfigure()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].request.uri, 'b.probe')
  assert.deepEqual(calls[1].request.range, { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } })

  // 旧请求此后返回：不得画到新文件上
  pending[0].resolve({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 0, character: 1 }, label: 'OLD' }],
  })
  await flushMicrotasks()
  assert.equal(
    hintValues(view).flat().some((spec) => spec.label === 'OLD'),
    false,
  )
  pending[1].resolve({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 1, character: 0 }, label: 'NEW' }],
  })
  await flushMicrotasks()
  const last = hintValues(view).at(-1)
  assert.deepEqual(
    last.map((spec) => [spec.label, spec.offset]),
    [['NEW', 2]],
  )
  controller.dispose()
})

test('★ 卸载（dispose）：取消 debounce、作废在途请求、之后不再 dispatch', async () => {
  const pending = []
  const calls = []
  const bridge = {
    requestFeature(params) {
      calls.push(params)
      const item = deferred()
      pending.push(item)
      return item.promise
    },
  }
  const view = fakeView('ab\n')
  const controller = h.createInlayHintsController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    debounceMs: 15,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  controller.dispose()
  pending[0].resolve({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 0, character: 0 }, label: 'late' }],
  })
  await flushMicrotasks()
  assert.equal(view.dispatches.length, 0, '卸载后的迟到结果不能 dispatch')

  // 另一个控制器：pending 定时器在 dispose 后取消
  const secondView = fakeView('ab\n')
  const second = h.createInlayHintsController({
    view: secondView,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    debounceMs: 15,
    timeoutMs: 1000,
  })
  second.notifyDocChanged()
  second.dispose()
  await sleep(35)
  assert.equal(calls.length, 1, 'dispose 后挂起的 debounce 不能再发请求')
  assert.equal(secondView.dispatches.length, 0)
})

test('视图已断开（dom.isConnected=false）时不 dispatch', async () => {
  const { bridge } = fakeBridge(async () => ({
    ok: true,
    feature: 'inlayHints',
    value: [{ position: { line: 0, character: 0 }, label: 'x' }],
  }))
  const view = fakeView('ab\n', { connected: false })
  const controller = h.createInlayHintsController({
    view,
    getContext: () => contextOf(bridge),
    isEnabled: () => true,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(view.dispatches.length, 0)
  controller.dispose()
})
