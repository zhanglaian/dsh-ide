// v2 诊断写入 store 的语义（`editor/diagnostics-store.ts` + `editor/v2-diagnostics.ts`）。
//
// W7 后 store 只有 v2 分区（v1 `devtoolsEditor.diagnostics()` 轮询已删除）：
// 1. 成功快照按文件替换 / 空数组清空；响应里其它文件也写入；
// 2. 失败 / 超时 / 无桥 / 非法上下文保留旧快照（不清空）；
// 3. providerId / code / tags 归一保留并参与内容比较；
// 4. 无订阅者时也保存，之后订阅可读到。
import assert from 'node:assert/strict'
import test, { afterEach, beforeEach } from 'node:test'
import { installDom } from './dom.mjs'
import { fakeBridge, range } from './v2-test-helpers.mjs'

installDom()

const store = await import('../../.scratch/client/client/editor/diagnostics-store.js')
const d = await import('../../.scratch/client/client/editor/v2-diagnostics.js')

const R = range
const SESSION = 's-v2-diag'
const BASE = {
  bridge: undefined,
  root: '/w',
  languageId: 'probe',
  fileName: 'A.probe',
  uri: 'src/A.probe',
  sessionId: SESSION,
}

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

beforeEach(() => {
  store.resetDiagnosticsStore()
})

afterEach(() => {
  store.resetDiagnosticsStore()
})

test('★ syncV2Diagnostics 成功：写入目标文件与响应内其它文件，保留 providerId / code / tags', async () => {
  const rawA1 = rawDiagnostic({ providerId: 'pack#lint', code: 'E1', tags: ['unnecessary'] })
  const rawA2 = rawDiagnostic({
    providerId: 'pack#type',
    range: R(1, 0, 1, 1),
    severity: 'information',
    message: 'typed',
  })
  const rawB = rawDiagnostic({ uri: 'src/B.probe', providerId: 'pack#lint', severity: 'warning', message: 'bee' })
  const { bridge, calls } = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawA1, rawA2, rawB],
  }))
  const result = await d.syncV2Diagnostics({ ...BASE, bridge })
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
  assert.deepEqual(calls[0].request, { uri: 'src/A.probe' })
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe').length, 2)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/B.probe').length, 1)
  assert.equal(store.getSessionDiagnostics(SESSION).length, 3)
  assert.equal(store.getDiagnosticsSummary(SESSION).loaded, true)
  assert.deepEqual(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].tags, ['unnecessary'])

  // 成功空数组清空目标文件、保留其它文件。
  const empty = fakeBridge(async () => ({ ok: true, feature: 'diagnostics', value: [] }))
  await d.syncV2Diagnostics({ ...BASE, bridge: empty.bridge })
  assert.deepEqual(store.getFileDiagnostics(SESSION, 'src/A.probe'), [])
  assert.equal(store.getV2Diagnostics(SESSION, 'src/B.probe').length, 1)
})

test('★ syncV2Diagnostics 失败 / 无桥 / 超时保留旧快照，不误清空', async () => {
  store.setV2Diagnostics(SESSION, 'src/A.probe', [
    {
      path: 'src/A.probe',
      line: 0,
      character: 0,
      endLine: 0,
      endCharacter: 2,
      severity: 'error',
      message: 'keep me',
    },
  ])
  const failed = fakeBridge(async () => ({ ok: false, failure: { code: 'provider-failed', message: 'crash' } }))
  assert.equal(await d.syncV2Diagnostics({ ...BASE, bridge: failed.bridge }), undefined)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].message, 'keep me')

  const throwing = fakeBridge(async () => {
    throw new Error('offline')
  })
  assert.equal(await d.syncV2Diagnostics({ ...BASE, bridge: throwing.bridge }), undefined)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].message, 'keep me')

  assert.equal(await d.syncV2Diagnostics({ ...BASE, bridge: undefined }), undefined)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].message, 'keep me')

  // 无上下文 / 不安全 URI 直接返回 undefined。
  assert.equal(await d.syncV2Diagnostics({ ...BASE, bridge: failed.bridge, root: '' }), undefined)
  assert.equal(await d.syncV2Diagnostics({ ...BASE, bridge: failed.bridge, uri: '../outside' }), undefined)
})

test('★ 归一：非法 URI / 非法 tags / 非对象项丢弃；写入后内容相同不通知、字段变化才通知', async () => {
  let notified = 0
  const unsubscribe = store.subscribeSessionDiagnostics(SESSION, () => {
    notified += 1
  })
  const { bridge } = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [
      rawDiagnostic({ uri: '../outside', message: 'bad uri' }),
      rawDiagnostic({ uri: 'src/A.probe', tags: ['unnecessary', 'bogus', 7], message: 'ok' }),
      null,
    ],
  }))
  await d.syncV2Diagnostics({ ...BASE, bridge })
  assert.equal(notified, 1)
  assert.deepEqual(
    store.getV2Diagnostics(SESSION, 'src/A.probe').map((item) => [item.message, item.tags]),
    [['ok', ['unnecessary']]],
  )

  // 同一内容再次写入不通知。
  await d.syncV2Diagnostics({ ...BASE, bridge })
  assert.equal(notified, 1)

  // 字段变化（code/tags）通知。
  const changed = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ uri: 'src/A.probe', tags: ['deprecated'], code: 'E9', message: 'ok' })],
  }))
  await d.syncV2Diagnostics({ ...BASE, bridge: changed.bridge })
  assert.equal(notified, 2)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe')[0].code, 'E9')
  unsubscribe()
})

test('★ 无订阅者时同步也保存快照；clearV2Diagnostics 清理分区', async () => {
  const { bridge } = fakeBridge(async () => ({
    ok: true,
    feature: 'diagnostics',
    value: [rawDiagnostic({ uri: 'src/A.probe' })],
  }))
  await d.syncV2Diagnostics({ ...BASE, bridge })
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe').length, 1)
  store.clearV2Diagnostics(SESSION)
  assert.deepEqual(store.getV2Diagnostics(SESSION), [])
  assert.equal(store.getDiagnosticsSummary(SESSION).loaded, true)
})
