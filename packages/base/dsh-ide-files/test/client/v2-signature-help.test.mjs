// Signature Help（`editor/v2-signature-help.ts`，ADR-0037）：触发判定 / 模型归一 /
// label 分段 / 请求 DTO / 控制器 / StateField / tooltip DOM。
//
// 验收口径：
// 1. 输入 `(` 或 `,` 且不在字符串 / 注释里、最近的未闭合括号是 `(` 时触发；`)` /
//    普通文本 / 数组里的逗号 / 顶层逗号不触发；
// 2. activeSignature / activeParameter 越界或缺失回退 0；offset label 按签名切片；
//    字符串 label 在参数列表内按顺序定位（重复参数各自命中）；签名多时展示选中的；
// 3. 请求 `signatureHelp` 带 `{ uri, position, context }`；失败 / null / 非法响应安静隐藏；
// 4. 继续输入 `)`、光标移动、Esc、失焦、切文件 / 卸载会关闭并作废旧请求；
// 5. 真实 EditorState：文档 / 选区变化自动清空 tooltip 状态，显式 setSignatureHelp 控制显隐。
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState, Text } from '@codemirror/state'
import { installDom } from './dom.mjs'
import { deferred, fakeBridge, flushMicrotasks, sleep } from './v2-test-helpers.mjs'

installDom()

const h = await import('../../.scratch/client/client/editor/v2-signature-help.js')

/** 两个签名：第一个带 offset 参数（第二个用字符串 label）；第二个无参数。 */
const HELP = {
  signatures: [
    {
      label: 'make(a: number, b: string)',
      documentation: { kind: 'markdown', value: 'make doc' },
      parameters: [
        { label: [5, 14], documentation: 'a doc' },
        { label: [16, 25] },
      ],
    },
    { label: 'make()', documentation: 'zero args' },
  ],
  activeSignature: 0,
  activeParameter: 1,
}

const POSITION = { line: 0, character: 9 }

/** 假视图：doc + 主选区 head + dispatch 记录。 */
function fakeView(text, { head = text.length, connected = true } = {}) {
  let doc = Text.of(text.split('\n'))
  let cursor = Math.max(0, Math.min(head, doc.length))
  const dispatches = []
  const view = {
    dom: { isConnected: connected },
    dispatches,
    get state() {
      return { doc, selection: { main: { head: cursor } } }
    },
    setDoc(next, nextHead = next.length) {
      doc = Text.of(next.split('\n'))
      cursor = Math.max(0, Math.min(nextHead, doc.length))
    },
    setHead(next) {
      cursor = Math.max(0, Math.min(next, doc.length))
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

/** 所有 setSignatureHelp 效果的值（按 dispatch 顺序）。 */
function helpValues(view) {
  return view.dispatches
    .filter((spec) => spec?.effects?.is?.(h.setSignatureHelp) === true)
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

// ───────────────────────────── 触发判定 ─────────────────────────────

test('★ shouldTriggerSignatureHelp：`(` / `,` 结尾触发；`)` / 普通文本 / 字符串 / 注释 / 数组不触发', () => {
  for (const text of [
    'foo(',
    'foo(a, ',
    'foo(\n  ',
    'foo(\t',
    'foo("x", ',
    "foo('a', ",
    'foo(`a`, ',
    'foo(a, b, ',
    'foo(/* note */ a,',
    'foo(1, // note\n  (',
    '// note\nfoo(',
  ]) {
    assert.equal(h.shouldTriggerSignatureHelp(text), true, JSON.stringify(text))
  }
  for (const text of [
    '',
    'foo',
    ')',
    'foo)',
    'foo(a)',
    'foo(a, b)',
    'foo([1,',
    'foo({a: 1,',
    'a, ',
    'a,',
    'foo(]',
    'foo("x,',
    "foo('x,",
    'foo(`x,',
    '// foo(',
    '# foo(',
    '/* foo(',
    '/* foo( ,',
    'foo( // comment',
    'foo(a, // comment',
    'foo("""\n(',
    "foo('''\n(",
    'foo("a\\"',
  ]) {
    assert.equal(h.shouldTriggerSignatureHelp(text), false, JSON.stringify(text))
  }
  // 非字符串输入（JS 调用）安全不抛
  assert.equal(h.shouldTriggerSignatureHelp(null), false)
  assert.equal(h.shouldTriggerSignatureHelp(undefined), false)
  // 明确的触发字符
  assert.equal(h.signatureTriggerCharacterOf('foo('), '(')
  assert.equal(h.signatureTriggerCharacterOf('foo(a, '), ',')
  assert.equal(h.signatureTriggerCharacterOf('foo(\n'), '(')
  assert.equal(h.signatureTriggerCharacterOf('foo(a)'), undefined)
  assert.equal(h.signatureTriggerCharacterOf('// foo('), undefined)
  assert.equal(h.signatureTriggerCharacterOf('foo([1,'), undefined)
  // 注释在 trigger 字符之后关闭：注释结束后的 `(` 照常触发（词法状态只到光标）
  assert.equal(h.shouldTriggerSignatureHelp('foo(/* c */'), false)
  assert.equal(h.shouldTriggerSignatureHelp('foo(/* c */, '), true)
})

// ───────────────────────────── 模型归一 ─────────────────────────────

test('★ signatureHelpModelOf：选中签名 / 参数归一、offset label 切片、string label 定位、文档归一', () => {
  const model = h.signatureHelpModelOf(HELP, POSITION)
  assert.equal(model.activeSignature, 0)
  assert.equal(model.activeParameter, 1)
  assert.equal(model.active.label, 'make(a: number, b: string)')
  assert.equal(model.active.documentation, 'make doc')
  assert.deepEqual(model.requestPosition, POSITION)
  assert.deepEqual(
    model.active.parameters.map((parameter) => [parameter.label, parameter.highlight, parameter.documentation]),
    [
      ['a: number', [5, 14], 'a doc'],
      ['b: string', [16, 25], undefined],
    ],
  )
  assert.equal(model.signatures[1].label, 'make()')
  assert.deepEqual(model.signatures[1].parameters, [])

  // 多签名：activeSignature = 1 选中无参数签名；activeParameter 越界回退 0
  const second = h.signatureHelpModelOf({ ...HELP, activeSignature: 1, activeParameter: 9 }, POSITION)
  assert.equal(second.activeSignature, 1)
  assert.equal(second.active.label, 'make()')
  assert.equal(second.activeParameter, 0)
  assert.deepEqual(second.active.parameters, [])

  // 缺失 / 越界 / 非法的 active 索引回退 0
  for (const override of [
    { activeSignature: 99, activeParameter: 1 },
    { activeSignature: -1, activeParameter: 1 },
    { activeSignature: 0.5, activeParameter: 1 },
    { activeSignature: '1', activeParameter: 1 },
    { activeSignature: undefined, activeParameter: 1 },
    { activeSignature: undefined, activeParameter: 99 },
    { activeSignature: undefined, activeParameter: -2 },
    { activeSignature: undefined, activeParameter: 1.5 },
    { activeSignature: undefined, activeParameter: '1' },
    { activeSignature: undefined, activeParameter: undefined },
  ]) {
    const normalized = h.signatureHelpModelOf({ ...HELP, ...override }, POSITION)
    assert.equal(normalized.activeSignature, 0, JSON.stringify(override))
    // 有限数字的 activeParameter 会先截断（1.5 → 1），再按当前签名参数数校验
    assert.equal(
      normalized.activeParameter,
      override.activeParameter === 1 || override.activeParameter === 1.5 ? 1 : 0,
      JSON.stringify(override),
    )
  }

  // 字符串 label：在参数列表内按顺序定位；重复名各落各自位置（不把函数名 make 的 a 当参数）
  const strings = h.signatureHelpModelOf(
    {
      signatures: [
        { label: 'make(a, b, a)', parameters: [{ label: 'a' }, { label: 'b' }, { label: 'a' }] },
      ],
      activeSignature: 0,
      activeParameter: 2,
    },
    POSITION,
  )
  assert.deepEqual(
    strings.active.parameters.map((parameter) => [parameter.label, parameter.highlight]),
    [
      ['a', [5, 6]],
      ['b', [8, 9]],
      ['a', [11, 12]],
    ],
  )
  // duplicate names f(x, x)
  const duplicate = h.signatureHelpModelOf(
    { signatures: [{ label: 'f(x, x)', parameters: [{ label: 'x' }, { label: 'x' }] }] },
    POSITION,
  )
  assert.deepEqual(
    duplicate.active.parameters.map((parameter) => parameter.highlight),
    [
      [2, 3],
      [5, 6],
    ],
  )
  // 签名没有 `(`：从 label 开头定位；找不到的字符串 label 无 highlight 但仍保留参数
  const noParen = h.signatureHelpModelOf(
    { signatures: [{ label: 'a: T', parameters: [{ label: 'a' }, { label: 'missing' }] }] },
    POSITION,
  )
  assert.deepEqual(
    noParen.active.parameters.map((parameter) => [parameter.label, parameter.highlight]),
    [
      ['a', [0, 1]],
      ['missing', undefined],
    ],
  )

  // offset label：反向 / 越界 / 小数 → 空文本且不高亮；合法区间照常切片
  const offsets = h.signatureHelpModelOf(
    {
      signatures: [
        {
          label: 'call(alpha, beta)',
          parameters: [
            { label: [5, 10] },
            { label: [10, 5] },
            { label: [0, 999] },
            { label: [5.5, 10] },
          ],
        },
      ],
    },
    POSITION,
  )
  assert.deepEqual(
    offsets.active.parameters.map((parameter) => [parameter.label, parameter.highlight]),
    [
      ['alpha', [5, 10]],
      ['', undefined],
      ['', undefined],
      ['', undefined],
    ],
  )

  // null / 空签名 / 非法形状 → undefined（安静隐藏）
  for (const bad of [
    null,
    undefined,
    {},
    { signatures: [] },
    { signatures: 'nope' },
    { signatures: [{ label: 3 }] },
    'help',
    42,
  ]) {
    assert.equal(h.signatureHelpModelOf(bad, POSITION), undefined, JSON.stringify(bad))
  }
  // 参数 label 形状非法只丢该参数；签名仍有效；没有 active 时默认 0
  const partial = h.signatureHelpModelOf(
    {
      signatures: [
        {
          label: 'f(a, b)',
          parameters: [{ label: 'a' }, { label: 42 }, null, { label: [2, 3] }],
        },
      ],
    },
    POSITION,
  )
  assert.equal(partial.activeSignature, 0)
  assert.equal(partial.activeParameter, 0)
  assert.deepEqual(
    partial.active.parameters.map((parameter) => [parameter.label, parameter.highlight]),
    [
      ['a', [2, 3]],
      ['a', [2, 3]],
    ],
  )
  // 请求位置非法时退回 {0,0}
  assert.deepEqual(h.signatureHelpModelOf(HELP, { line: -1, character: 0 }).requestPosition, {
    line: 0,
    character: 0,
  })
})

test('★ signatureLabelParts：active 参数在签名 label 内高亮；无区间 / 越界回退整段普通', () => {
  const model = h.signatureHelpModelOf(HELP, POSITION)
  assert.deepEqual(h.signatureLabelParts(model.active, 1), [
    { text: 'make(a: number, ', active: false },
    { text: 'b: string', active: true },
    { text: ')', active: false },
  ])
  assert.deepEqual(h.signatureLabelParts(model.active, 0), [
    { text: 'make(', active: false },
    { text: 'a: number', active: true },
    { text: ', b: string)', active: false },
  ])
  // active 越界 / 没有参数：整段普通
  assert.deepEqual(h.signatureLabelParts(model.active, 5), [
    { text: 'make(a: number, b: string)', active: false },
  ])
  assert.deepEqual(h.signatureLabelParts(model.signatures[1], 0), [
    { text: 'make()', active: false },
  ])
  assert.deepEqual(h.signatureLabelParts({ label: '', parameters: [] }, 0), [])

  // 字符串 label（位于参数列表中后段）
  const strings = h.signatureHelpModelOf(
    { signatures: [{ label: 'f(x, x)', parameters: [{ label: 'x' }, { label: 'x' }] }] },
    POSITION,
  )
  assert.deepEqual(h.signatureLabelParts(strings.active, 1), [
    { text: 'f(x, ', active: false },
    { text: 'x', active: true },
    { text: ')', active: false },
  ])
  assert.deepEqual(h.signatureLabelParts(strings.active, 0), [
    { text: 'f(', active: false },
    { text: 'x', active: true },
    { text: ', x)', active: false },
  ])
  // 参数 label 恰好在开头 / 结尾 / 整个签名
  const edge = h.signatureHelpModelOf(
    { signatures: [{ label: 'xyz', parameters: [{ label: 'x' }, { label: 'z' }] }] },
    POSITION,
  )
  assert.deepEqual(h.signatureLabelParts(edge.active, 0), [
    { text: 'x', active: true },
    { text: 'yz', active: false },
  ])
  assert.deepEqual(h.signatureLabelParts(edge.active, 1), [
    { text: 'xy', active: false },
    { text: 'z', active: true },
  ])
})

// ───────────────────────────── 请求 ─────────────────────────────

test('★ signatureHelpViaV2：请求 DTO（feature / uri / position / context）与模型归一', async () => {
  const { bridge, calls } = fakeBridge(async () => ({ ok: true, feature: 'signatureHelp', value: HELP }))
  const model = await h.signatureHelpViaV2(bridge, {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    uri: 'src/a.probe',
    sessionId: 's-1',
    position: { line: 2, character: 5 },
    triggerKind: 'triggerCharacter',
    triggerCharacter: '(',
  })
  assert.equal(model.active.label, 'make(a: number, b: string)')
  assert.equal(model.activeParameter, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'signatureHelp')
  assert.equal(calls[0].languageId, 'probe')
  assert.equal(calls[0].root, '/w')
  assert.equal(calls[0].sessionId, 's-1')
  assert.deepEqual(calls[0].request, {
    uri: 'src/a.probe',
    position: { line: 2, character: 5 },
    context: { triggerKind: 'triggerCharacter', triggerCharacter: '(' },
  })
  assert.equal(calls[0].timeoutMs, 10_000, '未传 timeoutMs 时用通用默认值')

  // invoked / isRetrigger / 无 context
  const invoked = fakeBridge(async () => ({ ok: true, feature: 'signatureHelp', value: HELP }))
  await h.signatureHelpViaV2(invoked.bridge, {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    position: { line: 0, character: 1 },
    triggerKind: 'invoked',
    isRetrigger: true,
    timeoutMs: 123,
  })
  assert.equal(invoked.calls[0].timeoutMs, 123)
  assert.deepEqual(invoked.calls[0].request, {
    uri: 'a.probe',
    position: { line: 0, character: 1 },
    context: { triggerKind: 'invoked', isRetrigger: true },
  })
  const plain = fakeBridge(async () => ({ ok: true, feature: 'signatureHelp', value: HELP }))
  await h.signatureHelpViaV2(plain.bridge, {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    position: { line: 0, character: 0 },
  })
  assert.deepEqual(plain.calls[0].request, { uri: 'a.probe', position: { line: 0, character: 0 } })
  assert.equal('context' in plain.calls[0].request, false)
})

test('signatureHelpViaV2：null / 非法响应 / 失败 / 超时 → undefined；无桥 / 非法 URI / 非法 position 不发请求', async () => {
  const params = {
    root: '/w',
    fileName: 'a.probe',
    languageId: 'probe',
    position: { line: 0, character: 4 },
    triggerKind: 'triggerCharacter',
    triggerCharacter: '(',
  }
  assert.equal(await h.signatureHelpViaV2(undefined, params), undefined)
  const unused = fakeBridge(async () => ({ ok: true, feature: 'signatureHelp', value: HELP }))
  assert.equal(await h.signatureHelpViaV2(unused.bridge, { ...params, uri: '../escape' }), undefined)
  assert.equal(await h.signatureHelpViaV2(unused.bridge, { ...params, fileName: '/outside/a.probe', uri: undefined }), undefined)
  assert.equal(await h.signatureHelpViaV2(unused.bridge, { ...params, position: { line: -1, character: 0 } }), undefined)
  assert.equal(await h.signatureHelpViaV2(unused.bridge, { ...params, position: { line: 0, character: Number.NaN } }), undefined)
  assert.equal(unused.calls.length, 0)

  for (const response of [
    { ok: true, feature: 'signatureHelp', value: null },
    { ok: true, feature: 'signatureHelp', value: undefined },
    { ok: true, feature: 'signatureHelp', value: {} },
    { ok: true, feature: 'signatureHelp', value: { signatures: [] } },
    { ok: true, feature: 'signatureHelp', value: { signatures: 'bad' } },
    { ok: false, failure: { code: 'unsupported', message: 'none' } },
    undefined,
  ]) {
    const { bridge } = fakeBridge(async () => response)
    assert.equal(await h.signatureHelpViaV2(bridge, params), undefined, JSON.stringify(response))
  }
  const throwing = fakeBridge(async () => {
    throw new Error('closed')
  })
  assert.equal(await h.signatureHelpViaV2(throwing.bridge, params), undefined)
  const hanging = fakeBridge(() => new Promise(() => {}))
  const started = Date.now()
  assert.equal(await h.signatureHelpViaV2(hanging.bridge, { ...params, timeoutMs: 10 }), undefined)
  assert.ok(Date.now() - started < 1000)
})

// ───────────────────────────── 控制器 ─────────────────────────────

test('★ 控制器：输入 `(` / `,` 请求并展示模型；位置按 UTF-16 行列计算；多行也正确', async () => {
  const { bridge, calls } = fakeBridge(async () => ({ ok: true, feature: 'signatureHelp', value: HELP }))
  const view = fakeView('foo(')
  const controller = h.createSignatureHelpController({
    view,
    getContext: () => contextOf(bridge),
    timeoutMs: 500,
  })
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].request, {
    uri: 'a.probe',
    position: { line: 0, character: 4 },
    context: { triggerKind: 'triggerCharacter', triggerCharacter: '(' },
  })
  assert.deepEqual(calls[0].document, { uri: 'a.probe', text: 'foo(' }, '请求带当前编辑器文档 overlay')
  assert.equal(calls[0].timeoutMs, 500)
  assert.equal(controller.isVisible(), true)
  const first = helpValues(view).at(-1)
  assert.equal(first.position, 4)
  assert.equal(first.model.active.label, 'make(a: number, b: string)')
  assert.equal(first.model.activeParameter, 1)

  // 继续输入逗号 → 再次请求（triggerCharacter ','）并刷新位置
  view.setDoc('foo(a, ')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].request, {
    uri: 'a.probe',
    position: { line: 0, character: 7 },
    context: { triggerKind: 'triggerCharacter', triggerCharacter: ',' },
  })
  assert.deepEqual(calls[1].document, { uri: 'a.probe', text: 'foo(a, ' }, 'overlay 随输入更新')
  assert.equal(helpValues(view).at(-1).position, 7)
  assert.equal(controller.isVisible(), true)

  // 多行：位置 line 1 / character 2
  view.setDoc('foo(\n  ')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2].request.position, { line: 1, character: 2 })
  assert.deepEqual(calls[2].document, { uri: 'a.probe', text: 'foo(\n  ' })
  assert.equal(helpValues(view).at(-1).position, 7)

  // 输入 `)`（普通文本）：不再请求，tooltip 标记为不可见（真实 StateField 随 docChanged 清空）
  view.setDoc('foo(a, )')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 3)
  assert.equal(controller.isVisible(), false)
  assert.equal(helpValues(view).length, 3)
  controller.dispose()
})

test('★ 控制器：非触发输入（字符串 / 注释 / 数组 / 普通字符）不请求；关闭态与缺失上下文安静', async () => {
  let enabled = true
  const { bridge, calls } = fakeBridge(async () => ({ ok: true, feature: 'signatureHelp', value: HELP }))
  const view = fakeView('foo(')
  let context = contextOf(bridge)
  const controller = h.createSignatureHelpController({
    view,
    getContext: async () => context,
    timeoutMs: 500,
    isEnabled: () => enabled,
  })
  for (const text of ['foo("', '// foo(', '# foo(', 'foo([1,', 'a, ', 'foo)', 'foo', 'foo(a)']) {
    view.setDoc(text)
    controller.notifyDocChanged()
    await flushMicrotasks()
    assert.equal(calls.length, 0, JSON.stringify(text))
    assert.equal(controller.isVisible(), false)
  }
  // 正常触发
  view.setDoc('foo(')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(controller.isVisible(), true)

  // 请求上下文缺席：不请求、静默
  context = undefined
  view.setDoc('bar(')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(controller.isVisible(), false)

  // getContext 抛错：不抛、不请求
  const throwing = h.createSignatureHelpController({
    view,
    getContext: () => {
      throw new Error('context failed')
    },
  })
  throwing.notifyDocChanged()
  await flushMicrotasks()
  throwing.dispose()

  // 开关关闭：不请求、不展示
  enabled = false
  context = contextOf(bridge)
  view.setDoc('baz(')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(controller.isVisible(), false)
  enabled = true

  // 手动 invoke 走 'invoked' context
  controller.invoke()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].request.context, { triggerKind: 'invoked' })
  assert.equal(controller.isVisible(), true)
  controller.dispose()
})

test('★ 失败 / null / 超时 / 非法响应：隐藏已有 tooltip，不抛', async () => {
  let response = { ok: true, feature: 'signatureHelp', value: HELP }
  let bridgeImpl = { requestFeature: async (params) => (typeof response === 'function' ? response(params) : response) }
  const calls = []
  const bridge = {
    requestFeature(params) {
      calls.push(params)
      return bridgeImpl.requestFeature(params)
    },
  }
  const view = fakeView('foo(')
  const controller = h.createSignatureHelpController({
    view,
    getContext: () => contextOf(bridge),
    timeoutMs: 20,
  })
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), true)
  assert.equal(helpValues(view).at(-1).model.active.label, 'make(a: number, b: string)')

  // 业务失败 → 隐藏已有 tooltip
  response = { ok: false, failure: { code: 'unsupported', message: 'none' } }
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), false)
  assert.equal(helpValues(view).at(-1), null)

  // 重新成功 → null 响应 → 隐藏
  response = { ok: true, feature: 'signatureHelp', value: HELP }
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), true)
  response = { ok: true, feature: 'signatureHelp', value: null }
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), false)
  assert.equal(helpValues(view).at(-1), null)

  // 重新成功 → 空签名 / 非法形状 → 隐藏
  response = { ok: true, feature: 'signatureHelp', value: { signatures: [] } }
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), false)
  response = { ok: true, feature: 'signatureHelp', value: { signatures: 'bad' } }
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), false)

  // 重新成功 → 超时（挂起）→ 隐藏
  response = { ok: true, feature: 'signatureHelp', value: HELP }
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), true)
  bridgeImpl = { requestFeature: () => new Promise(() => {}) }
  controller.invoke()
  await sleep(40)
  assert.equal(controller.isVisible(), false)
  assert.equal(helpValues(view).at(-1), null)

  // 重新成功 → 上下文缺席 / getContext 抛错 → 隐藏
  bridgeImpl = { requestFeature: async () => ({ ok: true, feature: 'signatureHelp', value: HELP }) }
  let context
  const ctxController = h.createSignatureHelpController({
    view: fakeView('foo('),
    getContext: () => context,
  })
  // 先直接给一个成功上下文
  context = contextOf(bridge)
  // 这个控制器使用 fake 视图；直接 invoke 请求会成功
  ctxController.invoke()
  await flushMicrotasks()
  assert.equal(ctxController.isVisible(), true)
  context = undefined
  ctxController.invoke()
  await flushMicrotasks()
  assert.equal(ctxController.isVisible(), false)
  ctxController.dispose()
  controller.dispose()
})

test('★ Esc / 失焦 / 选区移动 / 切文件：关闭 tooltip；Esc 仅在可见时消费', async () => {
  const { bridge, calls } = fakeBridge(async () => ({ ok: true, feature: 'signatureHelp', value: HELP }))
  const view = fakeView('foo(')
  const controller = h.createSignatureHelpController({
    view,
    getContext: () => contextOf(bridge),
    timeoutMs: 500,
  })
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), true)

  // Esc：可见时隐藏并返回 true
  const beforeDismiss = helpValues(view).length
  assert.equal(controller.dismiss(), true)
  assert.equal(controller.isVisible(), false)
  assert.equal(helpValues(view).length, beforeDismiss + 1)
  assert.equal(helpValues(view).at(-1), null)
  // 已隐藏时 Esc 不消费、不 dispatch
  assert.equal(controller.dismiss(), false)
  assert.equal(helpValues(view).length, beforeDismiss + 1)

  // 失焦：隐藏
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), true)
  controller.notifyBlur()
  assert.equal(controller.isVisible(), false)
  assert.equal(helpValues(view).at(-1), null)

  // 选区移动：隐藏、不请求（真实 StateField 随 selection 事务自动清空）
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), true)
  const callsBeforeSelect = calls.length
  const valuesBeforeSelect = helpValues(view).length
  view.setHead(1)
  controller.notifySelectionChanged()
  assert.equal(controller.isVisible(), false)
  assert.equal(calls.length, callsBeforeSelect)
  assert.equal(helpValues(view).length, valuesBeforeSelect, '选区移动不在控制器里 dispatch 隐藏（由字段清空）')

  // 切文件 / reconfigure：隐藏、不自动重发
  controller.invoke()
  await flushMicrotasks()
  assert.equal(controller.isVisible(), true)
  const callsBeforeReconfigure = calls.length
  controller.reconfigure()
  assert.equal(controller.isVisible(), false)
  assert.equal(helpValues(view).at(-1), null)
  assert.equal(calls.length, callsBeforeReconfigure)
  controller.dispose()
})

test('★ 迟到响应作废：连续请求 / 输入关闭 / 切文件 / 卸载后旧结果不展示', async () => {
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
  const view = fakeView('foo(')
  const controller = h.createSignatureHelpController({
    view,
    getContext: () => contextOf(bridge),
    timeoutMs: 1000,
  })
  controller.notifyDocChanged()
  await flushMicrotasks()
  view.setDoc('foo(a, ')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 2)

  // 第一个（迟到的旧位置）响应返回：不得展示
  pending[0].resolve({ ok: true, feature: 'signatureHelp', value: { signatures: [{ label: 'old()' }] } })
  await flushMicrotasks()
  assert.equal(helpValues(view).length, 0)
  assert.equal(controller.isVisible(), false)

  // 第二个响应展示，位置为当前 cursor
  pending[1].resolve({ ok: true, feature: 'signatureHelp', value: { signatures: [{ label: 'new(a)' }] } })
  await flushMicrotasks()
  assert.equal(helpValues(view).length, 1)
  assert.equal(helpValues(view).at(-1).model.active.label, 'new(a)')
  assert.equal(helpValues(view).at(-1).position, 7)

  // 输入 `)`：关闭并把挂起请求作废；之后旧响应到达不展示
  view.setDoc('foo(a, ')
  controller.notifyDocChanged()
  await flushMicrotasks()
  assert.equal(calls.length, 3, '恢复成触发文本会再发一次请求')
  const lastPending = pending.length - 1
  view.setDoc('foo(a, )')
  controller.notifyDocChanged()
  // 关闭后字段自动清空；控制器只标记不可见
  assert.equal(controller.isVisible(), false)
  const shownBefore = helpValues(view).length
  pending[lastPending].resolve({ ok: true, feature: 'signatureHelp', value: HELP })
  await flushMicrotasks()
  assert.equal(helpValues(view).length, shownBefore)

  // 卸载后迟到响应不 dispatch
  const secondView = fakeView('foo(')
  const second = h.createSignatureHelpController({
    view: secondView,
    getContext: () => contextOf(bridge),
    timeoutMs: 1000,
  })
  second.notifyDocChanged()
  await flushMicrotasks()
  const secondPending = pending.length - 1
  second.dispose()
  pending[secondPending].resolve({ ok: true, feature: 'signatureHelp', value: HELP })
  await flushMicrotasks()
  assert.equal(secondView.dispatches.length, 0)

  // 切文件：reconfigure 作废在途请求；旧响应不展示
  const thirdView = fakeView('foo(')
  const third = h.createSignatureHelpController({
    view: thirdView,
    getContext: () => contextOf(bridge),
    timeoutMs: 1000,
  })
  third.notifyDocChanged()
  await flushMicrotasks()
  const thirdPending = pending.length - 1
  third.reconfigure()
  pending[thirdPending].resolve({ ok: true, feature: 'signatureHelp', value: HELP })
  await flushMicrotasks()
  assert.equal(thirdView.dispatches.length, 0)
  third.dispose()

  // Esc 在 tooltip 还没出现（请求在途）时也不消费按键，但会作废在途请求
  const fourthView = fakeView('foo(')
  const fourth = h.createSignatureHelpController({
    view: fourthView,
    getContext: () => contextOf(bridge),
    timeoutMs: 1000,
  })
  fourth.notifyDocChanged()
  await flushMicrotasks()
  const fourthPending = pending.length - 1
  assert.equal(fourth.dismiss(), false, 'tooltip 不可见时 Esc 不消费')
  pending[fourthPending].resolve({ ok: true, feature: 'signatureHelp', value: HELP })
  await flushMicrotasks()
  assert.equal(fourthView.dispatches.length, 0, 'Esc 已作废在途请求，迟到结果不再展示')
  fourth.dispose()
  controller.dispose()

  // 视图已断开时不 dispatch
  const disconnectedView = fakeView('foo(', { connected: false })
  const disconnected = h.createSignatureHelpController({
    view: disconnectedView,
    getContext: () => contextOf(bridge),
    timeoutMs: 1000,
  })
  disconnected.notifyDocChanged()
  await flushMicrotasks()
  const disconnectedPending = pending.length - 1
  pending[disconnectedPending].resolve({ ok: true, feature: 'signatureHelp', value: HELP })
  await flushMicrotasks()
  assert.equal(disconnectedView.dispatches.length, 0)
  disconnected.dispose()
})

// ───────────────────────────── StateField / tooltip ─────────────────────────────

test('★ signatureHelpStateField：effect 设置 / 隐藏；文档或选区变化自动清空', () => {
  const model = h.signatureHelpModelOf(HELP, POSITION)
  let state = EditorState.create({ doc: 'foo(', extensions: [h.signatureHelpStateField] })
  assert.equal(state.field(h.signatureHelpStateField), null)
  state = state.update({ effects: h.setSignatureHelp.of({ model, position: 4 }) }).state
  assert.equal(state.field(h.signatureHelpStateField).model, model)
  assert.equal(state.field(h.signatureHelpStateField).position, 4)

  // 选区变化（无 effect）→ 自动清空
  state = state.update({ selection: { anchor: 1 } }).state
  assert.equal(state.field(h.signatureHelpStateField), null)

  // 重新展示 → 文档变化 → 自动清空
  state = state.update({ effects: h.setSignatureHelp.of({ model, position: 4 }) }).state
  state = state.update({ changes: { from: 0, insert: 'x' } }).state
  assert.equal(state.field(h.signatureHelpStateField), null)

  // 显式隐藏
  state = state.update({ effects: h.setSignatureHelp.of({ model, position: 4 }) }).state
  state = state.update({ effects: h.setSignatureHelp.of(null) }).state
  assert.equal(state.field(h.signatureHelpStateField), null)

  // 不改变选区的无关事务（例如仅设置效果的隐藏）不会误清空
  state = state.update({ effects: h.setSignatureHelp.of({ model, position: 4 }) }).state
  state = state.update({ effects: h.setSignatureHelp.of({ model, position: 3 }) }).state
  assert.equal(state.field(h.signatureHelpStateField).position, 3)

  // 扩展安装：StateField 存在，没有 EditorView 就不实例化插件 / 不发请求
  let contextCalls = 0
  const extension = h.signatureHelpExtension({
    getContext: async () => {
      contextCalls += 1
      return undefined
    },
  })
  const installed = EditorState.create({ doc: 'x', extensions: [extension] })
  assert.equal(installed.field(h.signatureHelpStateField, false), null)
  assert.equal(contextCalls, 0)
})

test('★ signatureHelpTooltip / DOM：仅读 tooltip，active label 片段与 active 参数带 is-active，多签名计数', () => {
  const model = h.signatureHelpModelOf(HELP, POSITION)
  const first = h.signatureHelpTooltip({ model, position: 4 })
  const second = h.signatureHelpTooltip({ model, position: 9 })
  assert.equal(first.pos, 4)
  assert.equal(second.pos, 9)
  assert.equal(first.create, second.create, 'create 复用同一函数引用，tooltip 更新时复用 DOM')
  assert.equal(first.above, false)
  assert.equal(first.arrow, true)

  /** 极简假节点（只实现 buildSignatureHelpDom 用到的字段 / 方法）。 */
  function fakeNode(tag) {
    return {
      tag,
      className: '',
      textContent: '',
      children: [],
      appendChild(child) {
        this.children.push(child)
        return child
      },
    }
  }
  const fakeDocument = { createElement: (tag) => fakeNode(tag) }
  const dom = h.buildSignatureHelpDom(model, fakeDocument)
  assert.equal(dom.className, 'dsh-files-v2-signature-help-content')
  const [label, params, count] = dom.children
  assert.equal(label.className, 'dsh-files-v2-signature-label')
  assert.deepEqual(
    label.children.map((span) => [span.textContent, span.className]),
    [
      ['make(a: number, ', 'dsh-files-v2-signature-label-part'],
      ['b: string', 'dsh-files-v2-signature-label-part is-active'],
      [')', 'dsh-files-v2-signature-label-part'],
    ],
  )
  assert.equal(params.className, 'dsh-files-v2-signature-params')
  assert.deepEqual(
    params.children.map((item) => [item.textContent, item.className]),
    [
      ['a: number', 'dsh-files-v2-signature-param'],
      ['b: string', 'dsh-files-v2-signature-param is-active'],
    ],
  )
  assert.equal(count.className, 'dsh-files-v2-signature-count')
  assert.equal(count.textContent, '1/2')

  // 单签名不显示计数；无参数签名不渲染参数列表
  const single = h.buildSignatureHelpDom(
    h.signatureHelpModelOf({ signatures: [{ label: 'solo()' }] }, POSITION),
    fakeDocument,
  )
  assert.equal(single.children.length, 1)
  assert.equal(single.children[0].children.length, 1)
  assert.equal(single.children[0].children[0].textContent, 'solo()')

  // 空参数标签显示省略号，参数列表仍展示 active 参数
  const emptyLabel = h.buildSignatureHelpDom(
    h.signatureHelpModelOf({ signatures: [{ label: 'f(a)', parameters: [{ label: [0, 0] }] }] }, POSITION),
    fakeDocument,
  )
  assert.equal(emptyLabel.children[1].children[0].textContent, '…')
  assert.equal(emptyLabel.children[1].children[0].className, 'dsh-files-v2-signature-param is-active')

  // renderSignatureHelpDom(null) 清空容器
  const container = {
    textContent: 'old',
    children: [],
    appendChild(child) {
      this.children.push(child)
      return child
    },
  }
  h.renderSignatureHelpDom(container, null)
  assert.equal(container.textContent, '')
  assert.deepEqual(container.children, [])
})
