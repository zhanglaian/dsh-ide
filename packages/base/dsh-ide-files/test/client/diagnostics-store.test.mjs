/**
 * 会话级诊断 store（`editor/diagnostics-store.ts`，W7 纯 v2 实现）。
 *
 * 验收口径：
 * 1. 按文件写入 / 替换（路径归一）；空数组清空文件；
 * 2. 快照索引、严重级摘要与 loaded 语义；
 * 3. 内容没变不通知订阅者；v1 轮询 / 定时器已移除（写 v2 不产生任何定时器）；
 * 4. 没有订阅者时也保存快照；reset 清空全部会话。
 */
import assert from 'node:assert/strict'
import test, { afterEach, beforeEach } from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const store = await import('../../.scratch/client/client/editor/diagnostics-store.js')

const SESSION = 's-store'

function diagnostic(overrides = {}) {
  return {
    path: 'src/A.probe',
    line: 1,
    character: 2,
    endLine: 1,
    endCharacter: 6,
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

test('★ 写入 / 读取：路径归一、按文件替换、大纲索引与摘要一致', () => {
  assert.deepEqual(store.getSessionDiagnostics(SESSION), [])
  assert.deepEqual(store.getFileDiagnostics(SESSION, 'src/A.probe'), [])
  assert.deepEqual(store.getDiagnosticsSummary(SESSION), {
    error: 0,
    warning: 0,
    info: 0,
    hint: 0,
    total: 0,
    loaded: false,
  })

  store.setV2Diagnostics(SESSION, 'src\\A.probe', [
    diagnostic({ providerId: 'pack#lint', source: 'lint', code: 'E1', tags: ['unnecessary'] }),
  ])
  store.setV2Diagnostics(SESSION, './src/B.probe', [
    diagnostic({ path: 'src/B.probe', severity: 'warning', message: 'warn' }),
    diagnostic({ path: 'src/B.probe', severity: 'info', message: 'info' }),
    diagnostic({ path: 'src/B.probe', severity: 'hint', message: 'hint' }),
  ])

  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe').length, 1)
  assert.equal(store.getFileDiagnostics(SESSION, 'src\\A.probe').length, 1, '读也做路径归一')
  assert.deepEqual(store.getDiagnosticsSummary(SESSION), {
    error: 1,
    warning: 1,
    info: 1,
    hint: 1,
    total: 4,
    loaded: true,
  })
  assert.deepEqual(
    store.getSessionDiagnostics(SESSION).map((item) => item.message),
    ['boom', 'warn', 'info', 'hint'],
  )

  // 同一路径整体替换（不是追加）。
  store.setV2Diagnostics(SESSION, 'src/A.probe', [diagnostic({ message: 'replaced' })])
  assert.deepEqual(
    store.getFileDiagnostics(SESSION, 'src/A.probe').map((item) => item.message),
    ['replaced'],
  )
  assert.equal(store.getFileDiagnostics(SESSION, 'src/B.probe').length, 3, '其它文件不受影响')

  // 空数组清空该文件，loaded 仍为 true。
  store.setV2Diagnostics(SESSION, 'src/A.probe', [])
  assert.deepEqual(store.getFileDiagnostics(SESSION, 'src/A.probe'), [])
  assert.equal(store.getDiagnosticsSummary(SESSION).loaded, true)
  assert.equal(store.getDiagnosticsSummary(SESSION).total, 3)
})

test('★ clearV2Diagnostics：按路径 / 整个会话清理；保留 loaded 语义', () => {
  store.setV2Diagnostics(SESSION, 'src/A.probe', [diagnostic()])
  store.setV2Diagnostics(SESSION, 'src/B.probe', [diagnostic({ path: 'src/B.probe' })])
  let notified = 0
  const unsubscribe = store.subscribeSessionDiagnostics(SESSION, () => {
    notified += 1
  })

  store.clearV2Diagnostics(SESSION, 'src/B.probe')
  assert.deepEqual(store.getFileDiagnostics(SESSION, 'src/B.probe'), [])
  assert.equal(store.getFileDiagnostics(SESSION, 'src/A.probe').length, 1)
  assert.equal(notified, 1)

  // 同一路径已不存在 → 无变化不通知。
  store.clearV2Diagnostics(SESSION, 'src/B.probe')
  assert.equal(notified, 1)

  store.clearV2Diagnostics(SESSION)
  assert.deepEqual(store.getSessionDiagnostics(SESSION), [])
  assert.equal(notified, 2)
  unsubscribe()
})

test('★ 去噪：内容完全相同不通知；任何字段变化才通知（providerId/code/tags 参与比较）', () => {
  let notified = 0
  const unsubscribe = store.subscribeSessionDiagnostics(SESSION, () => {
    notified += 1
  })
  const first = diagnostic({ providerId: 'pack#lint', code: 'E1', tags: ['deprecated'] })
  store.setV2Diagnostics(SESSION, 'src/A.probe', [first])
  assert.equal(notified, 1)

  // 内容相同的新对象 / 新数组不通知。
  store.setV2Diagnostics(SESSION, 'src/A.probe', [{ ...first, tags: ['deprecated'] }])
  assert.equal(notified, 1)

  for (const changed of [
    { ...first, providerId: 'pack#other' },
    { ...first, code: 'E2' },
    { ...first, tags: ['unnecessary'] },
    { ...first, endCharacter: 8 },
    { ...first, source: 'other' },
  ]) {
    store.setV2Diagnostics(SESSION, 'src/A.probe', [changed])
  }
  assert.equal(notified, 6)
  unsubscribe()
})

test('★ 没有订阅者时也保存快照；reset 清空所有会话；v2 store 不注册轮询定时器', () => {
  store.setV2Diagnostics(SESSION, 'src/A.probe', [diagnostic()])
  assert.equal(store.getFileDiagnostics(SESSION, 'src/A.probe').length, 1)

  // 订阅 / 退订只增减监听器，没有 setInterval 轮询。
  const originalSetInterval = globalThis.setInterval
  let intervalCalls = 0
  globalThis.setInterval = (...args) => {
    intervalCalls += 1
    return originalSetInterval(...args)
  }
  try {
    const unsubscribe = store.subscribeSessionDiagnostics(SESSION, () => {})
    store.handleDiagnosticsVisibilityChange()
    unsubscribe()
  } finally {
    globalThis.setInterval = originalSetInterval
  }
  assert.equal(intervalCalls, 0, '纯 v2 store 不应该再起任何 v1 轮询定时器')

  store.resetDiagnosticsStore()
  assert.deepEqual(store.getSessionDiagnostics(SESSION), [])
  assert.equal(store.getDiagnosticsSummary(SESSION).loaded, false)
  assert.equal(store.getV2Diagnostics(SESSION, 'src/A.probe').length, 0)
})
