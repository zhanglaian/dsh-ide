/**
 * 宿主 RunsService 的断点增强：
 * - `debugUpdateBreakpoint` 端点原地更新注册表 + 让活会话按新字段重装；
 * - 静音期间只记录，取消静音时带着 condition / logMessage 装回去；
 * - 重连（openDebugSession 按注册表重新 apply）时字段不丢；
 * - 后端拒绝 → applied:false + error，但断点记录与字段保留；
 * - 断点不存在时 no-op（旧调用方 / 旧客户端兼容）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { RunsService } = await import('../lib/service.js')
const { DebugSession } = await import('../lib/debug/session.js')

function fakeBackend() {
  const listeners = new Set()
  const calls = { setBreakpoint: [], clearBreakpoint: [], clearAll: 0, disposed: 0 }
  let nextResult
  const backend = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async setBreakpoint(at) {
      calls.setBreakpoint.push(at)
      return nextResult ?? { ok: true, location: `target:${at.path}:${String(at.line)}` }
    },
    async clearBreakpoint(at) {
      calls.clearBreakpoint.push(at)
    },
    async clearAllBreakpoints() {
      calls.clearAll += 1
    },
    async resume() {
      return { ok: true }
    },
    async pause() {
      return { ok: true }
    },
    async step() {
      return { ok: true }
    },
    async threads() {
      return { ok: true, threads: [] }
    },
    async frames() {
      return { ok: true, frames: [] }
    },
    async variables() {
      return { ok: true, variables: [] }
    },
    async evaluate() {
      return { ok: true, evaluation: { type: 'int', value: '1' } }
    },
    async selectThread() {},
    dispose() {
      calls.disposed += 1
    },
  }
  return {
    backend,
    calls,
    emit(event) {
      for (const listener of [...listeners]) listener(event)
    },
    reply(result) {
      nextResult = result
    },
    reset() {
      nextResult = undefined
    },
  }
}

const log = { info() {}, warn() {}, debug() {} }

/** 只用真实 service 原型方法 + 假会话的后端编排壳。 */
function lightweightService(fake, { muted = false } = {}) {
  const map = new Map([
    ['src/Main.java:12', { path: 'src/Main.java', line: 12, applied: true }],
  ])
  const session = new DebugSession(fake.backend)
  const service = {
    debugBreakpoints: new Map([['/w', map]]),
    debugMuted: new Map([['/w', muted]]),
    debugSessions: new Map([['/w', session]]),
    debugAttaching: new Set(),
    log,
    debugStateFor: RunsService.prototype.debugStateFor,
    liveDebugSession: RunsService.prototype.liveDebugSession,
    breakpointsOf: RunsService.prototype.breakpointsOf,
  }
  return { service, session, map }
}

test('debugUpdateBreakpoint：原地更新后端载荷；只改一个字段 / 清空一个字段；记录不删', async () => {
  const fake = fakeBackend()
  const { service, session, map } = lightweightService(fake)
  try {
    const updated = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src\\Main.java',
      12,
      { condition: 'count > 2', hitCondition: '>= 3', logMessage: 'i={i}' },
    )
    assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
      path: 'src/Main.java',
      line: 12,
      condition: 'count > 2',
      hitCondition: '>= 3',
      logMessage: 'i={i}',
    })
    assert.equal(updated.breakpoints.length, 1)
    assert.deepEqual(
      {
        path: updated.breakpoints[0].path,
        line: updated.breakpoints[0].line,
        condition: updated.breakpoints[0].condition,
        hitCondition: updated.breakpoints[0].hitCondition,
        logMessage: updated.breakpoints[0].logMessage,
        applied: updated.breakpoints[0].applied,
      },
      {
        path: 'src/Main.java',
        line: 12,
        condition: 'count > 2',
        hitCondition: '>= 3',
        logMessage: 'i={i}',
        applied: true,
      },
    )

    // 只清日志：条件 / 命中次数保留。
    const afterLogClear = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src/Main.java',
      12,
      { logMessage: null },
    )
    assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
      path: 'src/Main.java',
      line: 12,
      condition: 'count > 2',
      hitCondition: '>= 3',
    })
    assert.equal(afterLogClear.breakpoints[0].condition, 'count > 2')
    assert.equal(afterLogClear.breakpoints[0].hitCondition, '>= 3')
    assert.equal(afterLogClear.breakpoints[0].logMessage, undefined)
    assert.equal(afterLogClear.breakpoints[0].applied, true)

    // 只清条件：命中次数保留。
    const plain = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src/Main.java',
      12,
      { condition: null },
    )
    assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
      path: 'src/Main.java',
      line: 12,
      hitCondition: '>= 3',
    })
    assert.equal(plain.breakpoints[0].condition, undefined)
    assert.equal(plain.breakpoints[0].hitCondition, '>= 3')
    assert.equal(plain.breakpoints[0].logMessage, undefined)

    // 再清命中次数：回到普通断点，载荷只剩 path / line。
    const clearedHit = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src/Main.java',
      12,
      { hitCondition: null },
    )
    assert.deepEqual(fake.calls.setBreakpoint.at(-1), { path: 'src/Main.java', line: 12 })
    assert.equal(clearedHit.breakpoints[0].condition, undefined)
    assert.equal(clearedHit.breakpoints[0].hitCondition, undefined)
    assert.equal(clearedHit.breakpoints[0].logMessage, undefined)
    assert.equal(map.size, 1, '更新不能删记录')
    assert.equal(session.snapshot().breakpoints.length, 1)
    assert.equal(fake.calls.clearAll, 0)

    // 不存在的断点：no-op（不改记录、不发后端命令）。
    const before = fake.calls.setBreakpoint.length
    const noop = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src/Missing.java',
      9,
      { condition: 'x > 1' },
    )
    assert.equal(fake.calls.setBreakpoint.length, before)
    assert.equal(noop.breakpoints.length, 1)
  } finally {
    session.dispose()
  }
})

test('后端拒绝更新：状态 applied:false + 可读 error，字段保留；改回有效条件恢复 applied:true', async () => {
  const fake = fakeBackend()
  const { service, session } = lightweightService(fake)
  try {
    fake.reply({ ok: false, location: 'demo.Main', error: 'conditional breakpoints are not supported' })
    const rejected = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src/Main.java',
      12,
      { condition: 'unsupported', logMessage: 'x={x}' },
    )
    assert.equal(rejected.breakpoints[0].applied, false)
    assert.equal(rejected.breakpoints[0].error, 'conditional breakpoints are not supported')
    assert.equal(rejected.breakpoints[0].condition, 'unsupported')
    assert.equal(rejected.breakpoints[0].logMessage, 'x={x}')
    assert.equal(service.debugBreakpoints.get('/w').get('src/Main.java:12').applied, false)

    fake.reset()
    const recovered = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src/Main.java',
      12,
      { condition: 'count > 2' },
    )
    assert.equal(recovered.breakpoints[0].applied, true)
    assert.equal(recovered.breakpoints[0].error, undefined)
    assert.equal(recovered.breakpoints[0].condition, 'count > 2')
    assert.equal(recovered.breakpoints[0].logMessage, 'x={x}')
  } finally {
    session.dispose()
  }
})

test('静音期间更新只记录；取消静音时按注册表（带字段）重装', async () => {
  const fake = fakeBackend()
  const { service, session } = lightweightService(fake, { muted: true })
  try {
    const mutedState = await RunsService.prototype.debugUpdateBreakpoint.call(
      service,
      { workspaceRoot: '/w' },
      'src/Main.java',
      12,
      { condition: 'count > 2', logMessage: 'count={count}' },
    )
    assert.equal(fake.calls.setBreakpoint.length, 0, '静音期间不往目标装')
    assert.equal(mutedState.muted, true)
    assert.equal(mutedState.breakpoints[0].condition, 'count > 2')
    assert.equal(mutedState.breakpoints[0].logMessage, 'count={count}')
    assert.equal(mutedState.breakpoints[0].applied, undefined, '静音期间不标已生效')

    const unmuted = await RunsService.prototype.debugMuteBreakpoints.call(
      service,
      { workspaceRoot: '/w' },
      false,
    )
    assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
      path: 'src/Main.java',
      line: 12,
      condition: 'count > 2',
      logMessage: 'count={count}',
    })
    assert.equal(unmuted.muted, false)
    assert.equal(unmuted.breakpoints[0].applied, true)
    assert.equal(unmuted.breakpoints[0].condition, 'count > 2')
    assert.equal(unmuted.breakpoints[0].logMessage, 'count={count}')
  } finally {
    session.dispose()
  }
})

test('debugEvents：后续事件帧也携带 muted（不能把“忽略断点”的选中态抹掉）', async () => {
  const fake = fakeBackend()
  const { service, session } = lightweightService(fake, { muted: true })
  service.ensureDebugSession = async () => session
  const controller = new AbortController()
  const stream = RunsService.prototype.debugEvents
    .call(service, { workspaceRoot: '/w' }, controller.signal)
    [Symbol.asyncIterator]()
  try {
    const first = await stream.next()
    assert.equal(first.done, false)
    assert.equal(first.value.muted, true, '初始帧带静音态')
    assert.equal(first.value.breakpoints.length, 1, '初始帧带宿主断点注册表')

    fake.emit({ kind: 'paused', reason: 'breakpoint' })
    const second = await stream.next()
    assert.equal(second.done, false)
    assert.equal(second.value.phase, 'paused')
    assert.equal(second.value.muted, true, '会话事件帧也必须带 muted，否则界面选中态被下一帧抹掉')
    assert.equal(second.value.breakpoints.length, 1)

    service.debugMuted.set('/w', false)
    fake.emit({ kind: 'resumed' })
    const third = await stream.next()
    assert.equal(third.done, false)
    assert.equal(third.value.muted, false, '静音态变化后下一帧立刻反映新值')
  } finally {
    controller.abort()
    await stream.next().catch(() => undefined)
    session.dispose()
  }
})

test('重连 / attach：openDebugSession 按注册表把 condition / logMessage 一起装进新会话', async () => {
  const map = new Map([
    [
      'src/Main.java:12',
      { path: 'src/Main.java', line: 12, condition: 'count > 2', logMessage: 'count={count}' },
    ],
    ['src/Main.java:20', { path: 'src/Main.java', line: 20 }],
  ])
  const backends = [fakeBackend(), fakeBackend()]
  let index = 0
  const service = {
    debugSessions: new Map(),
    debugBreakpoints: new Map([['/w', map]]),
    debugMuted: new Map(),
    log,
    debugTargetOf: async () => ({
      kind: 'spawn',
      endpoint: { host: '127.0.0.1', port: 5005 },
      modules: ['.'],
      languageId: 'java',
    }),
    createDebugBackend: async () => backends[index++].backend,
    ensureDebugSession: RunsService.prototype.ensureDebugSession,
    openDebugSession: RunsService.prototype.openDebugSession,
    liveDebugSession: RunsService.prototype.liveDebugSession,
    debugStateFor: RunsService.prototype.debugStateFor,
  }
  let first
  let second
  try {
    first = await RunsService.prototype.openDebugSession.call(service, '/w')
    assert.deepEqual(backends[0].calls.setBreakpoint, [
      { path: 'src/Main.java', line: 12, condition: 'count > 2', logMessage: 'count={count}' },
      { path: 'src/Main.java', line: 20 },
    ])
    assert.equal(map.get('src/Main.java:12').applied, true)
    assert.equal(map.get('src/Main.java:12').condition, 'count > 2')
    assert.equal(first.snapshot().breakpoints.find((bp) => bp.line === 12).condition, 'count > 2')
    assert.equal(first.snapshot().breakpoints.find((bp) => bp.line === 12).logMessage, 'count={count}')

    // 模拟旧会话断开后再次 connect / attach：注册表里的字段必须原样带走。
    first.dispose()
    service.debugSessions.delete('/w')
    second = await RunsService.prototype.openDebugSession.call(service, '/w')
    assert.deepEqual(backends[1].calls.setBreakpoint, [
      { path: 'src/Main.java', line: 12, condition: 'count > 2', logMessage: 'count={count}' },
      { path: 'src/Main.java', line: 20 },
    ])
    assert.equal(second.snapshot().breakpoints.find((bp) => bp.line === 12).applied, true)
    assert.equal(second.snapshot().breakpoints.find((bp) => bp.line === 12).logMessage, 'count={count}')
  } finally {
    first?.dispose()
    second?.dispose()
  }
})
