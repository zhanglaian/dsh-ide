/**
 * 停止 / 重启调试实例时，编辑器里的**暂停态**必须立即消失：
 *
 * - `clearDebugSession()` 只清执行态（phase / pause / frames / variables / threads），
 *   断点与静音状态保留；
 * - `stopRunWithDev()` 在发出停止请求前就清，不等待 JVM 退出 / 宿主 `exited` 事件；
 * - 停止失败时重新向宿主对齐状态，把真实的暂停态恢复回来。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const debugStore = await import('../../.scratch/client/client/debug-store.js')
const rerun = await import('../../.scratch/client/client/services-rerun.js')
const remote = await import('../../.scratch/client/client/remote.js')

/** 一帧暂停快照（带断点 / 线程 / 栈帧 / 变量 / 静音）。 */
function pausedState(overrides = {}) {
  return {
    phase: 'paused',
    breakpoints: [{ path: 'src/Main.java', line: 12 }],
    frames: [{ index: 0, name: 'main', path: 'src/Main.java', line: 12 }],
    variables: [{ name: 'args', value: '[]', type: 'String[]' }],
    threads: [{ id: '1', name: 'main' }],
    frameIndex: 0,
    pause: { reason: 'breakpoint', path: 'src/Main.java', line: 12 },
    muted: true,
    ...overrides,
  }
}

/** 一个异步迭代完就结束的假 debugEvents 句柄。 */
function emptyEventStream() {
  return {
    dispose() {},
    async *[Symbol.asyncIterator]() {},
  }
}

/** 一条调试模式的实例。 */
function debugRun(overrides = {}) {
  return { id: 'run_dbg', mode: 'debug', ...overrides }
}

test.beforeEach(() => {
  remote.installRunsClient(undefined)
})

test.afterEach(() => {
  remote.installRunsClient(undefined)
})

test('★★ clearDebugSession：立即清掉暂停态 / 线程 / 变量 / 栈帧，保留断点与静音', () => {
  const sid = 's-clear'
  debugStore.setDebugStateForTest(sid, pausedState())
  let notified = 0
  const off = debugStore.subscribeDebug(sid, () => {
    notified += 1
  })
  try {
    assert.notEqual(debugStore.debugPaused(sid), undefined)
    debugStore.clearDebugSession(sid)
    const next = debugStore.debugStateOf(sid)
    assert.equal(next.phase, 'detached')
    assert.equal(next.pause, undefined, '暂停位置必须清掉（编辑器不再画暂停行）')
    assert.equal(debugStore.debugPaused(sid), undefined)
    assert.deepEqual(next.frames, [])
    assert.deepEqual(next.variables, [])
    assert.deepEqual(next.threads, [])
    assert.deepEqual(next.breakpoints, [{ path: 'src/Main.java', line: 12 }], '断点不能随停止消失')
    assert.equal(next.muted, true, '静音（忽略断点）状态保留')
    assert.equal(notified, 1, '编辑器 / 调试面板必须收到通知并重绘')
  } finally {
    off()
  }
})

test('★★ stopRunWithDev：停止请求还没返回，编辑器的暂停行就已经清掉（不等 exited 事件）', async () => {
  const sid = 's-stop-immediate'
  let releaseStop
  let stopCalls = 0
  let debugStateCalls = 0
  remote.installRunsClient({
    runs: {
      async stop() {
        stopCalls += 1
        return await new Promise((resolve) => {
          releaseStop = resolve
        })
      },
      async debugState() {
        debugStateCalls += 1
        return { ok: true, value: pausedState() }
      },
      debugEvents: emptyEventStream,
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
    },
  })
  debugStore.setDebugStateForTest(sid, pausedState())

  const pending = rerun.stopRunWithDev(sid, debugRun())
  // `stopRunWithDev` 的第一个 await 是 `face.runs.stop`，之前已经清掉暂停态。
  assert.equal(stopCalls, 1)
  assert.equal(debugStore.debugStateOf(sid).phase, 'detached', '停止请求挂起期间就必须是 detached')
  assert.equal(debugStore.debugPaused(sid), undefined, '编辑器不该继续画暂停行')
  assert.equal(debugStore.debugStateOf(sid).breakpoints.length, 1, '停止过程中断点仍在')

  releaseStop({ ok: true, value: { ok: true } })
  assert.deepEqual(await pending, { ok: true })
  assert.equal(debugStore.debugStateOf(sid).phase, 'detached')
  assert.equal(debugStateCalls, 0, '停止成功不需要额外拉 debugState')
})

test('★★ 停止失败：重新向宿主对齐，恢复真实的暂停态（不能把还在暂停的会话画丢）', async () => {
  const sid = 's-stop-fail'
  let debugStateCalls = 0
  remote.installRunsClient({
    runs: {
      async stop() {
        return { ok: true, value: { ok: false, reason: 'process still running' } }
      },
      async debugState() {
        debugStateCalls += 1
        return { ok: true, value: pausedState() }
      },
      debugEvents: emptyEventStream,
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
    },
  })
  debugStore.setDebugStateForTest(sid, pausedState())

  const outcome = await rerun.stopRunWithDev(sid, debugRun())
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /still running/u)
  assert.equal(debugStateCalls, 1, '停止失败后必须从宿主重新对齐')
  assert.equal(debugStore.debugStateOf(sid).phase, 'paused')
  assert.deepEqual(debugStore.debugStateOf(sid).pause, {
    reason: 'breakpoint',
    path: 'src/Main.java',
    line: 12,
  })
})

test('★ 普通实例停止不误清调试态（只有 debug 实例才清）', async () => {
  const sid = 's-stop-run'
  remote.installRunsClient({
    runs: {
      async stop() {
        return { ok: true, value: { ok: true } }
      },
      async debugState() {
        return { ok: true, value: pausedState() }
      },
      debugEvents: emptyEventStream,
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
    },
  })
  debugStore.setDebugStateForTest(sid, pausedState())
  const outcome = await rerun.stopRunWithDev(sid, debugRun({ mode: 'run' }))
  assert.deepEqual(outcome, { ok: true })
  assert.equal(debugStore.debugStateOf(sid).phase, 'paused', '非调试实例的停止不能清掉调试会话')
})
