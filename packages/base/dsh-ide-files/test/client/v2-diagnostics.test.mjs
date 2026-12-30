// v2 诊断桥（`editor/v2-diagnostics.ts`）：DTO 归一 / 请求 / store 写入 / 控制器。
//
// 验收口径：
// 1. `diagnostics` 请求成功 → 写入 store 的 v2 分区（目标文件替换；空数组清空）；
// 2. 失败 / 超时 / 无 provider / 无桥 / 非法上下文 → 保留旧快照（不误清）；
// 3. 响应里的 providerId / code / tags 归一后保留；非法 URI / 形状 / 标签丢弃；
// 4. 文档打开 / 变更 debounce / 保存后刷新；过期请求不得回写 store；
// 5. 卸载 / 切文件后旧请求结果作废。
import assert from 'node:assert/strict'
import test, { afterEach, beforeEach } from 'node:test'
import { installDom } from './dom.mjs'
import { deferred, fakeBridge, flushMicrotasks, range, sleep } from './v2-test-helpers.mjs'

installDom()

const store = await import('../../.scratch/client/client/editor/diagnostics-store.js')
const d = await import('../../.scratch/client/client/editor/v2-diagnostics.js')

const R = range
const SESSION = 's-v2-diag'

/** 一条合法 v2 诊断（可覆盖字段）。 */
function rawDiagnostic(overrides = {}) {
  return {
    providerId: 'pack#lint',
    uri: 'src/A.probe',
    range: R(0, 0, 0, 2),
    severity: 'error',
    message: 'boom',
    ...overrides,
  }
}

/** 一次完整请求上下文。 */
function contextOf(bridge, overrides = {}) {
  return {
    bridge,
    root: '/w',
    languageId: 'probe',
    fileName: 'A.probe',
    sessionId: SESSION,
    uri: 'src/A.probe',
    ...overrides,
  }
}

beforeEach(() => {
  store.resetDiagnosticsStore()
})

afterEach(() => {
  store.resetDiagnosticsStore()
})

// ───────────────────────────── 归一 ─────────────────────────────

test('★ v2DiagnosticToEditorDiagnostic：range / severity / providerId / code / tags / source 归一', () => {
  const item = rawDiagnostic({
    range: R(1, 2, 1, 5),
    severity: 'information',
    message: 'info msg',
    providerId: '  pack#lint  ',
    code: 'E42',
    source: '  probe  ',
    tags: ['unnecessary', 'bogus', 'deprecated', 7],
  })
  assert.deepEqual(d.v2DiagnosticToEditorDiagnostic(item), {
    path: 'src/A.probe',
    line: 1,
    character: 2,
    endLine: 1,
    endCharacter: 5,
    severity: 'info',
    message: 'info msg',
    source: 'probe',
    providerId: 'pack#lint',
    code: 'E42',
    tags: ['unnecessary', 'deprecated'],
  })
  for (const [from, to] of [
    ['error', 'error'],
    ['warning', 'warning'],
    ['information', 'info'],
    ['hint', 'hint'],
  ]) {
    assert.equal(d.v2DiagnosticToEditorDiagnostic(rawDiagnostic({ severity: from })).severity, to)
  }
  // 可选字段：空白 providerId/source、非法 code/tags 形状一律省略（不伪造来源）
  const bare = d.v2DiagnosticToEditorDiagnostic(
    rawDiagnostic({ providerId: '   ', source: ' ', code: { bad: true }, tags: ['bogus'] }),
  )
  assert.equal('providerId' in bare, false)
  assert.equal('source' in bare, false)
  assert.equal('code' in bare, false)
  assert.equal('tags' in bare, false)
  const numeric = d.v2DiagnosticToEditorDiagnostic(rawDiagnostic({ providerId: undefined, code: 42, tags: [] }))
  assert.equal(numeric.providerId, undefined)
  assert.equal(numeric.code, 42)
  assert.equal(numeric.tags, undefined, '空标签列表按缺省处理')
  assert.equal('tags' in numeric, false)
  assert.equal('providerId' in numeric, false)
  // tags 非数组（不可信 JSON）不能透传
  const badTags = d.v2DiagnosticToEditorDiagnostic(rawDiagnostic({ tags: 'unnecessary' }))
  assert.equal('tags' in badTags, false)
})

test('v2DiagnosticToEditorDiagnostic / convertV2Diagnostics：非法 URI / 形状整条丢弃', () => {
  for (const bad of [
    null,
    'string',
    {},
    rawDiagnostic({ uri: '../escape.probe' }),
    rawDiagnostic({ uri: '/abs/A.probe' }),
    rawDiagnostic({ uri: 'C:/A.probe' }),
    rawDiagnostic({ uri: 'file:///A.probe' }),
    rawDiagnostic({ uri: 'src//A.probe' }),
    rawDiagnostic({ uri: '' }),
    rawDiagnostic({ range: { start: { line: 1, character: 0 }, end: { line: 0, character: 0 } } }),
    rawDiagnostic({ severity: 'fatal' }),
    rawDiagnostic({ message: 7 }),
  ]) {
    assert.equal(d.v2DiagnosticToEditorDiagnostic(bad), undefined, JSON.stringify(bad))
  }
  const valid = rawDiagnostic({ uri: 'src/B.probe' })
  const converted = d.convertV2Diagnostics([
    rawDiagnostic({ message: 'first' }),
    rawDiagnostic({ uri: '../bad' }),
    'nope',
    valid,
  ])
  assert.deepEqual(
    converted.map((item) => [item.path, item.message, item.providerId]),
    [
      ['src/A.probe', 'first', 'pack#lint'],
      ['src/B.probe', 'boom', 'pack#lint'],
    ],
  )
  assert.deepEqual(d.convertV2Diagnostics(null), [])
  assert.deepEqual(d.convertV2Diagnostics('nope'), [])
})

// ───────────────────────────── 请求 / store ─────────────────────────────

test('★ syncV2Diagnostics：成功写入 v2 分区（目标文件 + 响应内其它文件），providerId 保留', async () => {
  const rawA1 = rawDiagnostic({ providerId: 'pack#lint', code: 'E1', tags: ['unnecessary'] })
  const rawA2 = rawDiagnostic({
    providerId: 'pack#type',
    range: R(1, 0, 1, 1),
    severity: 'information',
    message: 'typed',
  })
  const rawB = rawDiagnostic({ uri: 'src/B.probe', providerId: 'pack#lint', severity: 'warning', message: 'bee' })
  const { bridge, calls } = fakeBridge(async () => ({ ok: true, feature: 'diagnostics', value: [rawA1, rawA2, rawB] }))
  const result = await d.syncV2Diagnostics({
    bridge,
    root: '/w',
    fileName: 'A.probe',
    languageId: 'probe',
    uri: 'src/A.probe',
    sessionId: SESSION,
  })
  assert.deepEqual(
    result.diagnostics.map((item) => [item.message, item.severity, item.providerId]),
    [
      ['boom', 'error', 'pack#lint'],
      ['typed', 'info', 'pack#type'],
    ],
  )
  assert.equal(result.path, 'src/A.probe')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'diagnostics')
  assert.equal(calls[0].languageId, 'probe')
  assert.equal(calls[0].sessionId, SESSION)
  assert.equal(calls[0].root, '/w')
  assert.deepEqual(calls[0].request, { uri: 'src/A.probe' })
  assert.equal(calls[0].timeoutMs, 10_000)
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.providerId),
    ['pack#lint', 'pack#type'],
  )
  assert.equal(store.getV2Diagnostics(SESSION, 'src/B.probe').length, 1)
  assert.equal(store.getV2Diagnostics(SESSION).length, 3)
  assert.equal(store.getSessionDiagnostics(SESSION).length, 3, '没有 v1 快照时合并快照就是 v2')
  assert.equal(store.getDiagnosticsSummary(SESSION).loaded, true)
  assert.deepEqual(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].tags, ['unnecessary'])

  // version / timeoutMs 透传；路径反斜杠 / ./ 归一后再写
  const second = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ uri: 'src/C.probe', providerId: 'pack#other', message: 'cee' })],
  }))
  await d.syncV2Diagnostics({
    bridge: second.bridge,
    root: '/w',
    fileName: 'C.probe',
    languageId: 'probe',
    uri: './src/C.probe',
    sessionId: SESSION,
    version: 7,
    timeoutMs: 321,
  })
  assert.deepEqual(second.calls[0].request, { uri: 'src/C.probe', version: 7 })
  assert.equal(second.calls[0].timeoutMs, 321)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/C.probe')[0].message, 'cee')
})

test('★ 按文件替换：新快照替换目标文件；响应未提到的其它文件保留；空数组只清目标', async () => {
  let value = [
    rawDiagnostic({ message: 'A old' }),
    rawDiagnostic({ uri: 'src/B.probe', message: 'B keep' }),
  ]
  const { bridge } = fakeBridge(async () => ({ ok: true, feature: 'diagnostics', value }))
  const params = {
    bridge,
    root: '/w',
    fileName: 'A.probe',
    languageId: 'probe',
    uri: 'src/A.probe',
    sessionId: SESSION,
  }
  await d.syncV2Diagnostics(params)
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['A old'],
  )
  value = [rawDiagnostic({ message: 'A new' })]
  await d.syncV2Diagnostics(params)
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['A new'],
    '目标文件整体替换，不能累积旧条目',
  )
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/B.probe').map((item) => item.message),
    ['B keep'],
    '响应里没有提到的其它文件保持原快照',
  )
  value = []
  const cleared = await d.syncV2Diagnostics(params)
  assert.deepEqual(cleared.diagnostics, [])
  assert.deepEqual(store.getV2Diagnostics(SESSION, 'src/A.probe'), [], '成功空数组清空目标文件')
  assert.equal(store.getFileDiagnostics(SESSION, 'src/A.probe').length, 0)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/B.probe').length, 1, '清空目标不影响其它文件')
})

test('★ 失败 / 超时 / 无桥 / 非法值保留旧快照；非法 URI 不发请求', async () => {
  let value = [rawDiagnostic({ message: 'keep me' })]
  let response = { ok: true, feature: 'diagnostics', value }
  const { bridge, calls } = fakeBridge(async () => response)
  const params = {
    bridge,
    root: '/w',
    fileName: 'A.probe',
    languageId: 'probe',
    uri: 'src/A.probe',
    sessionId: SESSION,
  }
  await d.syncV2Diagnostics(params)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].message, 'keep me')

  for (const failed of [
    { ok: false, failure: { code: 'unsupported', message: 'none' } },
    { ok: true, feature: 'diagnostics', value: { bad: true } },
    undefined,
  ]) {
    response = failed
    const result = await d.syncV2Diagnostics(params)
    assert.equal(result, undefined, JSON.stringify(failed))
    assert.deepEqual(
      store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
      ['keep me'],
      '失败必须保留该文件上一份 v2 诊断',
    )
  }
  const throwing = fakeBridge(async () => {
    throw new Error('socket closed')
  })
  assert.equal(await d.syncV2Diagnostics({ ...params, bridge: throwing.bridge }), undefined)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].message, 'keep me')

  const hanging = fakeBridge(() => new Promise(() => {}))
  const started = Date.now()
  assert.equal(await d.syncV2Diagnostics({ ...params, bridge: hanging.bridge, timeoutMs: 10 }), undefined)
  assert.ok(Date.now() - started < 1000)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].message, 'keep me')

  // 无桥 / 非法 URI：不发请求、不动 store
  const before = calls.length
  assert.equal(await d.syncV2Diagnostics({ ...params, bridge: undefined }), undefined)
  assert.equal(await d.syncV2Diagnostics({ ...params, uri: '../escape' }), undefined)
  assert.equal(await d.syncV2Diagnostics({ ...params, uri: '/abs/A.probe' }), undefined)
  assert.equal(calls.length, before)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].message, 'keep me')

  // 响应里全是非法项 → 成功但空集：按契约清空目标（与失败区分）
  response = { ok: true, feature: 'diagnostics', value: [rawDiagnostic({ uri: '../escape' })] }
  const allInvalid = await d.syncV2Diagnostics(params)
  assert.deepEqual(allInvalid.diagnostics, [])
  assert.deepEqual(store.getV2Diagnostics(SESSION, 'src/A.probe'), [])
  void value
})

test('★ isCurrent=false（过期请求）时不回写 store；返回 undefined', async () => {
  const gate = deferred()
  const { bridge } = fakeBridge(() => gate.promise)
  let current = true
  const params = {
    bridge,
    root: '/w',
    fileName: 'A.probe',
    languageId: 'probe',
    uri: 'src/A.probe',
    sessionId: SESSION,
    isCurrent: () => current,
  }
  const pending = d.syncV2Diagnostics(params)
  await flushMicrotasks()
  current = false
  gate.resolve({ ok: true, feature: 'diagnostics', value: [rawDiagnostic({ message: 'stale' })] })
  assert.equal(await pending, undefined)
  assert.deepEqual(store.getV2Diagnostics(SESSION), [], '过期响应不能写入 store')

  // 回调抛错同样按过期处理
  const throwingCheck = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'must not write' })],
  }))
  const refused = await d.syncV2Diagnostics({
    ...params,
    bridge: throwingCheck.bridge,
    isCurrent: () => {
      throw new Error('boom')
    },
  })
  assert.equal(refused, undefined)
  assert.deepEqual(store.getV2Diagnostics(SESSION), [])

  // 当前回调为 true 时正常写入
  const accepted = await d.syncV2Diagnostics({
    ...params,
    bridge: throwingCheck.bridge,
    isCurrent: () => true,
  })
  assert.equal(accepted.diagnostics[0].message, 'must not write')
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['must not write'],
  )
})

// ───────────────────────────── 保存后刷新入口 ─────────────────────────────

test('★ syncV2DiagnosticsForFile：注入上下文成功写 store；无上下文 / 抛错安静返回', async () => {
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'after save', providerId: 'pack#lint' })],
  }))
  const resolved = []
  const result = await d.syncV2DiagnosticsForFile(SESSION, 'src/A.probe', {
    resolveContext: async (props) => {
      resolved.push(props)
      return contextOf(bridge)
    },
  })
  assert.deepEqual(resolved, [{ sessionId: SESSION, path: 'src/A.probe', fileName: 'A.probe' }])
  assert.equal(result.path, 'src/A.probe')
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['after save'],
  )
  assert.equal(calls[0].request.uri, 'src/A.probe')

  store.resetDiagnosticsStore()
  let contextCalls = 0
  for (const resolveContext of [
    async () => undefined,
    async () => {
      throw new Error('root fail')
    },
    async () => contextOf(undefined),
  ]) {
    contextCalls += 1
    assert.equal(await d.syncV2DiagnosticsForFile(SESSION, 'src/A.probe', { resolveContext }), undefined)
  }
  assert.equal(contextCalls, 3)
  assert.deepEqual(store.getV2Diagnostics(SESSION), [])
})

// ───────────────────────────── 控制器 ─────────────────────────────

test('★ 控制器：refresh 立即请求并写 store；文档变更 debounce 后刷新', async () => {
  let message = 'first'
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message, providerId: 'pack#type' })],
  }))
  const controller = d.createV2DiagnosticsController({
    getContext: () => contextOf(bridge),
    debounceMs: 20,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.uri, 'src/A.probe')
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => [item.message, item.providerId]),
    [['first', 'pack#type']],
  )

  message = 'second'
  controller.notifyDocChanged()
  controller.notifyDocChanged()
  controller.notifyDocChanged()
  await sleep(5)
  assert.equal(calls.length, 1, 'debounce 未到不请求')
  await sleep(35)
  assert.equal(calls.length, 2, '连续变更只刷新一次')
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['second'],
  )
  controller.dispose()
})

test('★ 控制器：readText 把当前编辑器文本作为 document overlay 发送；省略时不带 document', async () => {
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'ok' })],
  }))
  let text = 'unsaved buffer\n'
  const controller = d.createV2DiagnosticsController({
    getContext: () => contextOf(bridge),
    readText: () => text,
    debounceMs: 15,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].document, { uri: 'src/A.probe', text: 'unsaved buffer\n' })
  assert.deepEqual(calls[0].request, { uri: 'src/A.probe' }, 'document 不污染诊断请求 DTO')

  text = 'newer buffer\n'
  controller.notifyDocChanged()
  await sleep(30)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].document, { uri: 'src/A.probe', text: 'newer buffer\n' })
  controller.dispose()

  // 没给 readText 时保持旧行为：不带 document。
  const plain = d.createV2DiagnosticsController({
    getContext: () => contextOf(bridge),
    timeoutMs: 500,
  })
  plain.refresh()
  await flushMicrotasks()
  assert.equal('document' in calls.at(-1), false)
  plain.dispose()
})

test('★ 控制器：失败保留旧快照；成功空数组清空；上下文缺席安静跳过', async () => {
  let response = {
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'keep' })],
  }
  const { bridge, calls } = fakeBridge(async () => response)
  let context = contextOf(bridge)
  const controller = d.createV2DiagnosticsController({
    getContext: () => context,
    timeoutMs: 500,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['keep'],
  )

  response = { ok: false, failure: { code: 'unsupported', message: 'none' } }
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['keep'],
    '失败保留旧快照',
  )

  response = { ok: true, feature: 'diagnostics', value: [] }
  controller.refresh()
  await flushMicrotasks()
  assert.deepEqual(store.getV2Diagnostics(SESSION, 'src/A.probe'), [], '成功空数组清空该文件')

  // 上下文缺席：不请求、不清 store
  response = { ok: true, feature: 'diagnostics', value: [rawDiagnostic({ message: 'again' })] }
  controller.refresh()
  await flushMicrotasks()
  const before = calls.length
  context = undefined
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, before)
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['again'],
  )
  // getContext 抛错也不打断编辑
  const throwing = d.createV2DiagnosticsController({
    getContext: () => {
      throw new Error('context fail')
    },
  })
  throwing.refresh()
  await flushMicrotasks()
  throwing.dispose()
  controller.dispose()
})

test('★ 控制器：refresh / refresh 只允许最后一次请求回写 store', async () => {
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
  const controller = d.createV2DiagnosticsController({
    getContext: () => contextOf(bridge),
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  pending[0].resolve({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'stale' })],
  })
  await flushMicrotasks()
  assert.deepEqual(store.getV2Diagnostics(SESSION), [], '第一次（过期）响应不能写 store')
  pending[1].resolve({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'current' })],
  })
  await flushMicrotasks()
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['current'],
  )
  controller.dispose()
})

test('★ 控制器：dispose 之后迟到响应不回写；取消 debounce 定时器', async () => {
  const gate = deferred()
  const { bridge, calls } = fakeBridge(() => gate.promise)
  const controller = d.createV2DiagnosticsController({
    getContext: () => contextOf(bridge),
    debounceMs: 15,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  assert.equal(calls.length, 1)
  controller.dispose()
  gate.resolve({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'late' })],
  })
  await flushMicrotasks()
  assert.deepEqual(store.getV2Diagnostics(SESSION), [], 'dispose 后迟到结果不能回写')

  const second = d.createV2DiagnosticsController({
    getContext: () => contextOf(bridge),
    debounceMs: 15,
    timeoutMs: 1000,
  })
  second.notifyDocChanged()
  second.dispose()
  await sleep(35)
  assert.equal(calls.length, 1, 'dispose 取消挂起的 debounce')
})

test('控制器：文档变更时旧请求在途 + 新定时器触发后，旧请求仍不能覆盖新结果', async () => {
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
  const controller = d.createV2DiagnosticsController({
    getContext: () => contextOf(bridge),
    debounceMs: 15,
    timeoutMs: 1000,
  })
  controller.refresh()
  await flushMicrotasks()
  controller.notifyDocChanged()
  await sleep(25)
  assert.equal(calls.length, 2)
  // 旧请求先回 / 新请求后回：旧结果必须被 isCurrent 拦在 store 之外
  pending[0].resolve({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'old' })],
  })
  await flushMicrotasks()
  assert.deepEqual(store.getV2Diagnostics(SESSION), [])
  pending[1].resolve({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ message: 'new' })],
  })
  await flushMicrotasks()
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['new'],
  )
  controller.dispose()
})
