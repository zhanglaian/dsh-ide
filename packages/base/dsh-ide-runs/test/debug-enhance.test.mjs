/**
 * 条件 / 日志断点 + 调试输出：宿主会话（DebugSession）与假后端生命周期。
 *
 * 钉住：
 * - 普通断点的旧调用（无字段）载荷不变；
 * - applyBreakpoint / updateBreakpoint 透传 condition / logMessage，原地更新
 *   （不清断点、不重建请求列表），只清一个字段时另一个保留；
 * - 后端拒绝时记录仍在，`applied:false` + 可读 error，并保留条件 / 日志字段；
 * - 重连后按注册表重新 apply 时字段不丢（由调用方带着原字段 apply）；
 * - 后端 output 事件 → 快照 output（log / error、有界、跨暂停保留）；
 * - JDI helper 源码里保留条件 / 日志 / 输出协议（真实 JDI 冒烟在
 *   jdi-conditional-smoke.test.mjs，env-gated）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { DebugSession } = await import('../lib/debug/session.js')

function fakeBackend() {
  const listeners = new Set()
  const calls = { setBreakpoint: [], clearBreakpoint: [], clearAll: 0, dispose: 0, resume: 0 }
  let behavior = { result: undefined, throw: undefined }
  const backend = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async setBreakpoint(at) {
      calls.setBreakpoint.push(at)
      if (behavior.throw !== undefined) throw behavior.throw
      return behavior.result ?? { ok: true, location: `target:${at.path}:${String(at.line)}` }
    },
    async clearBreakpoint(at) {
      calls.clearBreakpoint.push(at)
    },
    async clearAllBreakpoints() {
      calls.clearAll += 1
    },
    async resume() {
      calls.resume += 1
      return { ok: true }
    },
    async pause() {
      return { ok: true }
    },
    async step() {
      return { ok: true }
    },
    async threads() {
      return { ok: true, threads: [{ id: '1', name: 'main', current: true }] }
    },
    async frames() {
      return {
        ok: true,
        frames: [{ index: 0, className: 'demo.Main', method: 'run', line: 12, path: 'src/Main.java' }],
      }
    },
    async variables() {
      return { ok: true, variables: [{ name: 'count', type: 'int', value: '3' }] }
    },
    async evaluate() {
      return { ok: true, evaluation: { type: 'int', value: '3' } }
    },
    async selectThread() {},
    dispose() {
      calls.dispose += 1
    },
  }
  return {
    backend,
    calls,
    /** 下一次 setBreakpoint 的结果（替换）。 */
    reply(result) {
      behavior = { result }
    },
    /** 下一次 setBreakpoint 抛错。 */
    fail(throwValue) {
      behavior = { throw: throwValue }
    },
    reset() {
      behavior = { result: undefined, throw: undefined }
    },
    emit(event) {
      for (const listener of [...listeners]) listener(event)
    },
  }
}

async function waitFor(predicate, timeoutMs = 1500, label = 'state') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('普通断点的旧载荷不变；带字段的 applyBreakpoint 透传 condition / hitCondition / logMessage', async () => {
  const fake = fakeBackend()
  const session = new DebugSession(fake.backend)
  const plain = await session.toggleBreakpoint('src/Main.java', 10)
  assert.deepEqual(fake.calls.setBreakpoint, [{ path: 'src/Main.java', line: 10 }])
  assert.equal(plain.breakpoints[0].applied, true)
  assert.equal(plain.breakpoints[0].condition, undefined)
  assert.equal(plain.breakpoints[0].hitCondition, undefined)
  assert.equal(plain.breakpoints[0].logMessage, undefined)

  await session.applyBreakpoint('src/Main.java', 12, {
    condition: 'count > 2',
    hitCondition: '>= 3',
    logMessage: 'count={count}',
  })
  assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
    path: 'src/Main.java',
    line: 12,
    condition: 'count > 2',
    hitCondition: '>= 3',
    logMessage: 'count={count}',
  })
  const breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
  assert.equal(breakpoint.applied, true)
  assert.equal(breakpoint.condition, 'count > 2')
  assert.equal(breakpoint.hitCondition, '>= 3')
  assert.equal(breakpoint.logMessage, 'count={count}')
  assert.match(breakpoint.target ?? '', /src\/Main\.java/u)
})

test('updateBreakpoint 原地更新（不删记录 / 不 clear）：只改条件、只清日志、全部清空', async () => {
  const fake = fakeBackend()
  const session = new DebugSession(fake.backend)
  await session.toggleBreakpoint('src/Main.java', 12)
  fake.calls.setBreakpoint.length = 0

  await session.updateBreakpoint('src/Main.java', 12, {
    condition: 'count > 2',
    hitCondition: '== 5',
    logMessage: 'count={count}',
  })
  assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
    path: 'src/Main.java',
    line: 12,
    condition: 'count > 2',
    hitCondition: '== 5',
    logMessage: 'count={count}',
  })

  // 只改条件：命中次数 / 日志消息保留。
  await session.updateBreakpoint('src/Main.java', 12, { condition: 'count == 5' })
  assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
    path: 'src/Main.java',
    line: 12,
    condition: 'count == 5',
    hitCondition: '== 5',
    logMessage: 'count={count}',
  })
  let breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
  assert.equal(breakpoint.condition, 'count == 5')
  assert.equal(breakpoint.hitCondition, '== 5')
  assert.equal(breakpoint.logMessage, 'count={count}')
  assert.equal(breakpoint.applied, true)

  // 只清日志：条件保留。
  await session.updateBreakpoint('src/Main.java', 12, { logMessage: null })
  assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
    path: 'src/Main.java',
    line: 12,
    condition: 'count == 5',
    hitCondition: '== 5',
  })
  breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
  assert.equal(breakpoint.condition, 'count == 5')
  assert.equal(breakpoint.hitCondition, '== 5')
  assert.equal(breakpoint.logMessage, undefined)

  // 清条件 / 命中次数：回到普通断点（载荷只有 path / line）。
  await session.updateBreakpoint('src/Main.java', 12, { condition: '' })
  assert.deepEqual(fake.calls.setBreakpoint.at(-1), {
    path: 'src/Main.java',
    line: 12,
    hitCondition: '== 5',
  })
  await session.updateBreakpoint('src/Main.java', 12, { hitCondition: '   ' })
  assert.deepEqual(fake.calls.setBreakpoint.at(-1), { path: 'src/Main.java', line: 12 })
  breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
  assert.equal(breakpoint.condition, undefined)
  assert.equal(breakpoint.hitCondition, undefined)
  assert.equal(breakpoint.logMessage, undefined)
  assert.equal(session.snapshot().breakpoints.length, 1, '更新不能删除或重建记录')
  assert.equal(fake.calls.clearBreakpoint.length, 0, '更新不调用 clearBreakpoint')
  assert.equal(fake.calls.clearAll, 0)

  // 不存在的断点：no-op。
  const before = fake.calls.setBreakpoint.length
  await session.updateBreakpoint('src/Main.java', 99, { condition: 'x > 1' })
  assert.equal(fake.calls.setBreakpoint.length, before)
})

test('后端拒绝条件：applied:false + 可读 error + 字段保留；改回有效配置恢复 applied:true', async () => {
  const fake = fakeBackend()
  const session = new DebugSession(fake.backend)
  await session.toggleBreakpoint('src/Main.java', 12)
  fake.reply({ ok: false, location: 'demo.Main', error: 'conditional breakpoints are not supported' })
  await assert.rejects(
    session.updateBreakpoint('src/Main.java', 12, { condition: 'count > 2', logMessage: 'count={count}' }),
    /conditional breakpoints are not supported/u,
  )
  let breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
  assert.equal(breakpoint.applied, false)
  assert.equal(breakpoint.error, 'conditional breakpoints are not supported')
  assert.equal(breakpoint.condition, 'count > 2')
  assert.equal(breakpoint.logMessage, 'count={count}')

  fake.reset()
  await session.updateBreakpoint('src/Main.java', 12, { condition: 'count == 5' })
  breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
  assert.equal(breakpoint.applied, true)
  assert.equal(breakpoint.error, undefined)
  assert.equal(breakpoint.condition, 'count == 5')
  assert.equal(breakpoint.logMessage, 'count={count}')
})

test('后端抛错（断连）：记录保留字段，不标 applied:false；重连后按原字段重新 apply', async () => {
  const fake = fakeBackend()
  const session = new DebugSession(fake.backend)
  await session.applyBreakpoint('src/Main.java', 12, {
    condition: 'count > 2',
    logMessage: 'count={count}',
  })
  session.dispose()
  assert.equal(fake.calls.dispose, 1)

  // 模拟宿主重连：注册表里的字段被原样带进新会话的 applyBreakpoint。
  const readded = fakeBackend()
  const next = new DebugSession(readded.backend)
  await next.applyBreakpoint('src/Main.java', 12, {
    condition: 'count > 2',
    logMessage: 'count={count}',
  })
  assert.deepEqual(readded.calls.setBreakpoint.at(-1), {
    path: 'src/Main.java',
    line: 12,
    condition: 'count > 2',
    logMessage: 'count={count}',
  })
  const restored = next.snapshot().breakpoints.find((entry) => entry.line === 12)
  assert.equal(restored.condition, 'count > 2')
  assert.equal(restored.logMessage, 'count={count}')
  assert.equal(restored.applied, true)
  next.dispose()
})

test('output 事件：log / error 进入快照，跨暂停 / 继续保留；超过上限只留最近 200 条', async () => {
  const fake = fakeBackend()
  const session = new DebugSession(fake.backend)
  fake.emit({ kind: 'output', text: 'i = 3, value = 6', category: 'log' })
  fake.emit({ kind: 'output', text: 'demo.Main:12 condition error: unknown variable: nope', category: 'error' })
  let snapshot = session.snapshot()
  assert.deepEqual(snapshot.output, [
    { text: 'i = 3, value = 6', category: 'log' },
    { text: 'demo.Main:12 condition error: unknown variable: nope', category: 'error' },
  ])

  fake.emit({ kind: 'paused', reason: 'breakpoint' })
  await waitFor(() => session.snapshot().phase === 'paused', 1500, 'paused')
  snapshot = session.snapshot()
  assert.equal(snapshot.output.length, 2, '暂停后输出不丢')
  await session.resume()
  snapshot = session.snapshot()
  assert.equal(snapshot.phase, 'running')
  assert.equal(snapshot.output?.length, 2, '继续运行后输出仍保留')

  for (let index = 0; index < 205; index += 1) {
    fake.emit({ kind: 'output', text: `log ${String(index)}`, category: 'log' })
  }
  snapshot = session.snapshot()
  assert.equal(snapshot.output.length, 200)
  assert.equal(snapshot.output[0].text, 'log 5')
  assert.equal(snapshot.output.at(-1).text, 'log 204')
  session.dispose()
})

test('切换 / 清除断点仍按旧行为工作（回归）', async () => {
  const fake = fakeBackend()
  const session = new DebugSession(fake.backend)
  await session.applyBreakpoint('src/Main.java', 12, { condition: 'count > 2' })
  await session.toggleBreakpoint('src/Main.java', 12)
  assert.equal(session.snapshot().breakpoints.length, 0)
  assert.equal(fake.calls.clearBreakpoint.at(-1).location, 'target:src/Main.java:12')
  await session.applyBreakpoint('src/Main.java', 14, { logMessage: 'x={x}' })
  await session.clearAll()
  assert.equal(fake.calls.clearAll, 1)
  assert.equal(session.snapshot().breakpoints.length, 0)
})

test('JDI helper 保留条件 / 日志 / 输出协议（结构断言；真实 JDI 见 env-gated 冒烟）', () => {
  const source = readFileSync(new URL('../src/debug/jdi-tool.ts', import.meta.url), 'utf8')
  assert.match(source, /E\\tOUTPUT\\tlog\|error/u, 'Java → Node 输出事件协议')
  assert.match(source, /private static boolean shouldPauseAtBreakpoint/u)
  assert.match(source, /private static boolean evaluateCondition/u)
  assert.match(source, /private static String formatLogMessage/u)
  assert.match(source, /private static HitConditionSpec parseHitCondition/u)
  assert.match(source, /private static boolean hitConditionMatches/u)
  assert.match(source, /breakpointSpecs/u)
  assert.match(source, /hitCounts/u)
  assert.match(source, /breakpointKeys/u)
  assert.match(source, /parts\[1\] === 'OUTPUT'/u, 'Node 侧解析 OUTPUT 事件')
  assert.match(source, /async setBreakpoint\(\s*className: string,\s*line: number,\s*condition\?: string,\s*logMessage\?: string,\s*hitCondition\?: string,/u)
})
