/**
 * 客户端调试增强：Watch 持久化 / 损坏容错 / 暂停自动求值 / 帧切换 / 错误 /
 * 非暂停状态，以及断点条件 / 日志编辑的 debug-store 调用与 editor API 透传。
 *
 * 运行方式：`npm test`（先 tsc 到 `.scratch/client`，再由 node --test 跑本文件）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const watch = await import('../../.scratch/client/client/debug-watch.js')
const store = await import('../../.scratch/client/client/debug-store.js')
const remote = await import('../../.scratch/client/client/remote.js')
const editorApi = await import('../../.scratch/client/client/debug-editor-api.js')

/** 内存版 localStorage（Node 里没有；每次测试前清空）。 */
function memoryStorage() {
  const data = new Map()
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
    removeItem(key) {
      data.delete(key)
    },
    clear() {
      data.clear()
    },
    key(index) {
      return [...data.keys()][index] ?? null
    },
    get length() {
      return data.size
    },
  }
}

const storage = memoryStorage()
Object.defineProperty(globalThis, 'localStorage', {
  value: storage,
  configurable: true,
  writable: true,
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1500, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function pausedState(overrides = {}) {
  return {
    phase: 'paused',
    breakpoints: [],
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
    ...overrides,
  }
}

function runningState() {
  return {
    phase: 'running',
    breakpoints: [],
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
  }
}

test('Watch 持久化：key / JSON 格式、跨刷新恢复、编辑 / 删除同步写回', () => {
  storage.clear()
  watch.resetDebugWatchesForTest()
  const sessionId = 'watch-persist'
  const first = watch.addDebugWatch(sessionId, 'count')
  assert.ok(first)
  assert.equal(first.status, 'inactive')
  const duplicate = watch.addDebugWatch(sessionId, '  count  ')
  assert.equal(duplicate.id, first.id, '重复表达式返回已有条目')
  assert.equal(watch.addDebugWatch(sessionId, '   '), undefined, '空表达式忽略')
  const second = watch.addDebugWatch(sessionId, 'user.name')
  assert.ok(second)

  const key = watch.debugWatchStorageKey(sessionId)
  assert.equal(key, `dsh-ide-runs:debug-watch:v1:${sessionId}`)
  const saved = JSON.parse(storage.getItem(key))
  assert.equal(saved.v, 1)
  assert.deepEqual(
    saved.items.map((item) => item.expression),
    ['count', 'user.name'],
  )
  assert.deepEqual(saved.items.map((item) => item.id), [first.id, second.id])

  // 模拟整页刷新：清内存态，从同一个 localStorage 恢复。
  watch.resetDebugWatchesForTest(sessionId)
  const restored = watch.debugWatchesOf(sessionId)
  assert.deepEqual(
    restored.map((item) => ({ id: item.id, expression: item.expression, status: item.status })),
    [
      { id: first.id, expression: 'count', status: 'inactive' },
      { id: second.id, expression: 'user.name', status: 'inactive' },
    ],
  )

  // 编辑：持久化更新；与已有表达式冲突时不改。
  const edited = watch.updateDebugWatch(sessionId, second.id, 'user.age')
  assert.equal(edited.expression, 'user.age')
  assert.equal(watch.updateDebugWatch(sessionId, second.id, 'count').id, first.id, '冲突时返回已有条目')
  assert.equal(watch.updateDebugWatch(sessionId, second.id, ''), undefined)
  watch.resetDebugWatchesForTest(sessionId)
  assert.deepEqual(
    watch.debugWatchesOf(sessionId).map((item) => item.expression),
    ['count', 'user.age'],
  )

  // 删除：同步写回 localStorage；删光后是合法空列表。
  assert.equal(watch.removeDebugWatch(sessionId, first.id), true)
  assert.equal(watch.removeDebugWatch(sessionId, first.id), false)
  assert.deepEqual(
    JSON.parse(storage.getItem(key)).items.map((item) => item.expression),
    ['user.age'],
  )
  assert.equal(watch.removeDebugWatch(sessionId, second.id), true)
  assert.deepEqual(JSON.parse(storage.getItem(key)).items, [])
  watch.resetDebugWatchesForTest(sessionId)
  assert.deepEqual(watch.debugWatchesOf(sessionId), [])
})

test('Watch 损坏数据容错：非法 JSON / 非法形状 / 空表达式 / 重复项都逐项丢弃', () => {
  storage.clear()
  watch.resetDebugWatchesForTest()
  const corrupt = 'watch-corrupt'
  storage.setItem(watch.debugWatchStorageKey(corrupt), '{not json')
  assert.deepEqual(watch.debugWatchesOf(corrupt), [])

  const shape = 'watch-shape'
  storage.setItem(
    watch.debugWatchStorageKey(shape),
    JSON.stringify({
      v: 1,
      items: [
        { id: 'a', expression: '   ' },
        { expression: 'count' },
        'x = 1',
        42,
        null,
        { id: 'dup', expression: 'count' },
        { id: 'b', expression: 'flag' },
      ],
    }),
  )
  const parsed = watch.debugWatchesOf(shape)
  assert.deepEqual(parsed.map((item) => item.expression), ['count', 'x = 1', 'flag'])
  assert.equal(parsed.every((item) => item.status === 'inactive'), true)
  assert.equal(new Set(parsed.map((item) => item.id)).size, parsed.length, 'id 必须唯一')

  assert.deepEqual(watch.parseStoredDebugWatches('null'), [])
  assert.deepEqual(watch.parseStoredDebugWatches('"text"'), [])
  assert.deepEqual(watch.parseStoredDebugWatches(undefined), [])

  // localStorage 写失败（配额满）不影响内存态。
  const originalSetItem = storage.setItem
  storage.setItem = () => {
    throw new Error('quota exceeded')
  }
  try {
    assert.ok(watch.addDebugWatch('watch-quota', 'count'))
    assert.deepEqual(watch.debugWatchesOf('watch-quota').map((item) => item.expression), ['count'])
  } finally {
    storage.setItem = originalSetItem
  }
})

test('暂停自动按当前帧求值；帧切换重新求值；错误可读；非暂停清空并标 inactive', async () => {
  storage.clear()
  watch.resetDebugWatchesForTest()
  let frame = 0
  const calls = []
  remote.installRunsClient({
    runs: {
      debugEvaluate: async (sessionId, expression) => {
        calls.push(`${sessionId}:${expression}@${String(frame)}`)
        if (expression === 'bad') {
          return { ok: false, error: { code: 'EvalError', message: 'unknown variable: bad' } }
        }
        if (expression === 'boom') throw new Error('transport down')
        if (expression === 'count') {
          return { ok: true, value: { type: 'int', value: frame === 0 ? '3' : '7' } }
        }
        return { ok: true, value: { type: 'java.lang.String', value: '"hi"' } }
      },
    },
  })
  const sessionId = 'watch-eval'
  try {
    watch.addDebugWatch(sessionId, 'count')
    watch.addDebugWatch(sessionId, 'bad')
    watch.addDebugWatch(sessionId, 'boom')
    assert.equal(watch.debugWatchesOf(sessionId).every((item) => item.status === 'inactive'), true)

    // 非暂停：不求值，状态是 inactive。
    store.setDebugStateForTest(sessionId, runningState())
    await sleep(20)
    assert.equal(calls.length, 0)
    assert.equal(watch.debugWatchesOf(sessionId).map((item) => item.status).join(','), 'inactive,inactive,inactive')

    // 暂停：先同步进入 evaluating，再分别落到 ok / error。
    store.setDebugStateForTest(sessionId, pausedState())
    assert.equal(watch.debugWatchesOf(sessionId).every((item) => item.status === 'evaluating'), true)
    await waitFor(
      () => watch.debugWatchesOf(sessionId).find((item) => item.expression === 'count')?.status === 'ok',
      1500,
      'count evaluated',
    )
    let items = watch.debugWatchesOf(sessionId)
    let count = items.find((item) => item.expression === 'count')
    assert.equal(count.value, '3')
    assert.equal(count.type, 'int')
    let bad = items.find((item) => item.expression === 'bad')
    assert.equal(bad.status, 'error')
    assert.equal(bad.error, 'unknown variable: bad')
    let boom = items.find((item) => item.expression === 'boom')
    assert.equal(boom.status, 'error')
    assert.equal(boom.error, 'transport down')
    assert.ok(calls.includes('watch-eval:count@0'))

    // 选帧（frameIndex 变化）：重新按新帧求值。
    frame = 1
    store.setDebugStateForTest(sessionId, pausedState({ frameIndex: 1 }))
    await waitFor(
      () => watch.debugWatchesOf(sessionId).find((item) => item.expression === 'count')?.value === '7',
      1500,
      'count re-evaluated on frame switch',
    )
    count = watch.debugWatchesOf(sessionId).find((item) => item.expression === 'count')
    assert.equal(count.status, 'ok')
    assert.equal(count.value, '7')
    assert.ok(calls.includes('watch-eval:count@1'))

    // 继续运行：值 / 错误清空，状态回到 inactive。
    const beforeRunning = calls.length
    store.setDebugStateForTest(sessionId, runningState())
    await waitFor(
      () => watch.debugWatchesOf(sessionId).every((item) => item.status === 'inactive'),
      1500,
      'watches inactive when running',
    )
    await sleep(20)
    assert.equal(calls.length, beforeRunning, '非暂停不触发求值')
    items = watch.debugWatchesOf(sessionId)
    assert.equal(items.every((item) => item.value === undefined && item.error === undefined), true)

    // 再次暂停：重新求值（旧值不作数）。
    frame = 1
    store.setDebugStateForTest(sessionId, pausedState({ frameIndex: 1 }))
    await waitFor(
      () => watch.debugWatchesOf(sessionId).find((item) => item.expression === 'count')?.status === 'ok',
      1500,
      're-evaluated after pause again',
    )
    count = watch.debugWatchesOf(sessionId).find((item) => item.expression === 'count')
    assert.equal(count.value, '7')

    // 暂停中新增 Watch：立即按当前帧求值，不用等下一次暂停。
    const late = watch.addDebugWatch(sessionId, 'late')
    assert.ok(late)
    await waitFor(
      () => watch.debugWatchesOf(sessionId).find((item) => item.id === late.id)?.status === 'ok',
      1500,
      'new watch evaluated immediately while paused',
    )
    const lateItem = watch.debugWatchesOf(sessionId).find((item) => item.id === late.id)
    assert.equal(lateItem.value, '"hi"')
    assert.equal(lateItem.type, 'java.lang.String')
    assert.ok(calls.includes('watch-eval:late@1'))
  } finally {
    remote.installRunsClient(undefined)
  }
})

test('过期的求值结果被丢弃：先停帧的结果晚回来不能覆盖新帧', async () => {
  storage.clear()
  watch.resetDebugWatchesForTest()
  const pending = []
  remote.installRunsClient({
    runs: {
      debugEvaluate: (_sessionId, expression) =>
        new Promise((resolve) => {
          pending.push({ expression, resolve })
        }),
    },
  })
  const sessionId = 'watch-race'
  try {
    watch.addDebugWatch(sessionId, 'value')
    store.setDebugStateForTest(sessionId, pausedState({ frameIndex: 0 }))
    await waitFor(() => pending.length === 1, 1500, 'first frame evaluation')
    store.setDebugStateForTest(sessionId, pausedState({ frameIndex: 1 }))
    await waitFor(() => pending.length === 2, 1500, 'second frame evaluation')
    pending[1].resolve({ ok: true, value: { type: 'int', value: 'new' } })
    await waitFor(
      () => watch.debugWatchesOf(sessionId)[0]?.value === 'new',
      1500,
      'new frame value',
    )
    pending[0].resolve({ ok: true, value: { type: 'int', value: 'old' } })
    await sleep(20)
    assert.equal(watch.debugWatchesOf(sessionId)[0].value, 'new', '旧结果不能覆盖新帧的值')
    assert.equal(watch.debugWatchesOf(sessionId)[0].status, 'ok')
  } finally {
    remote.installRunsClient(undefined)
  }
})

test('断点编辑透传：updateDebugBreakpoint 调远端、更新 store；editor API 映射 condition / logMessage', async () => {
  const calls = []
  let nextState = {
    phase: 'running',
    breakpoints: [
      { path: 'src/Main.java', line: 12, condition: 'count > 2', logMessage: 'i={i}', applied: true },
    ],
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
  }
  remote.installRunsClient({
    runs: {
      debugUpdateBreakpoint: async (sessionId, relativePath, line, options) => {
        calls.push({ sessionId, relativePath, line, options })
        return { ok: true, value: nextState }
      },
      debugEvaluate: async () => ({ ok: true, value: { type: 'int', value: '3' } }),
    },
  })
  try {
    const state = await store.updateDebugBreakpoint('bp-s1', 'src/Main.java', 12, {
      condition: 'count > 2',
      logMessage: 'i={i}',
    })
    assert.deepEqual(calls, [
      { sessionId: 'bp-s1', relativePath: 'src/Main.java', line: 12, options: { condition: 'count > 2', logMessage: 'i={i}' } },
    ])
    assert.equal(state.breakpoints[0].condition, 'count > 2')
    assert.deepEqual(editorApi.debugEditorApi.breakpoints('bp-s1', 'src/Main.java'), [
      { line: 12, condition: 'count > 2', logMessage: 'i={i}', applied: true },
    ])

    // editor API 的 updateBreakpoint（gutter 右键菜单用）把 null 原样传下去。
    nextState = {
      ...nextState,
      breakpoints: [{ path: 'src/Main.java', line: 12, logMessage: 'i={i}', applied: true }],
    }
    await editorApi.debugEditorApi.updateBreakpoint('bp-s1', 'src/Main.java', 12, {
      condition: null,
      logMessage: 'i={i}',
    })
    assert.deepEqual(calls.at(-1).options, { condition: null, logMessage: 'i={i}' })
    assert.deepEqual(editorApi.debugEditorApi.breakpoints('bp-s1', 'src/Main.java'), [
      { line: 12, logMessage: 'i={i}', applied: true },
    ])
  } finally {
    remote.installRunsClient(undefined)
  }
})
