/**
 * 条件断点 / 日志断点（DAP 侧）：
 * - `setBreakpoints` 每项按 DAP 规范带 `condition` / `logMessage`，普通断点不多发字段；
 * - 原地更新（同一行再次 setBreakpoint）只重发整组，不留下旧配置；
 * - 适配器 `verified:false` + `message` 回填成 `applied:false` + `error`；
 * - 适配器 `output` 事件 → DebugBackendEvent `{kind:'output'}` → DebugSession.output。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const lib = '../lib/'
const { DebugProtocolBackend } = await import(`${lib}debug/dap/index.js`)
const { DebugSession } = await import(`${lib}debug/session.js`)

const fixture = fileURLToPath(new URL('./fixtures/fake-dap-adapter.mjs', import.meta.url))
const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-dap-bp-enhance-'))
const sourcePath = path.join(root, 'src', 'demo.src')
mkdirSync(path.dirname(sourcePath), { recursive: true })
const requestFile = path.join(root, 'requests.jsonl')

function stdioOptions() {
  return {
    root,
    transport: {
      kind: 'stdio',
      argv: [process.execPath, fixture],
      cwd: root,
      env: { FAKE_DAP_SOURCE: sourcePath, FAKE_DAP_REQUESTS_FILE: requestFile },
    },
    startup: { kind: 'attach', arguments: {} },
    requestTimeoutMs: 2000,
  }
}

function setBreakpointRequests() {
  let text = ''
  try {
    text = readFileSync(requestFile, 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.command === 'setBreakpoints')
}

function lastBreakpoints() {
  const list = setBreakpointRequests()
  assert.ok(list.length > 0, 'adapter never received setBreakpoints')
  return list[list.length - 1].arguments.breakpoints
}

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('DAP：condition / hitCondition / logMessage 随行发送；更新只省略未指定的字段；output 事件进入会话', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  const session = new DebugSession(backend)
  const events = []
  backend.onEvent((event) => events.push(event))
  try {
    await session.applyBreakpoint('src/demo.src', 12, {
      condition: 'count > 1',
      hitCondition: '>= 2',
      logMessage: 'count={count}',
    })
    assert.deepEqual(lastBreakpoints(), [
      { line: 12, condition: 'count > 1', hitCondition: '>= 2', logMessage: 'count={count}' },
    ])
    let breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
    assert.ok(breakpoint)
    assert.equal(breakpoint.applied, true)
    assert.equal(breakpoint.condition, 'count > 1')
    assert.equal(breakpoint.hitCondition, '>= 2')
    assert.equal(breakpoint.logMessage, 'count={count}')

    // 适配器对日志点发 output 事件（console → log）。
    await waitFor(
      () => session.snapshot().output?.find((entry) => entry.text === 'logpoint 12: count={count}'),
      2000,
      'logpoint output in session',
    )
    const logEvent = events.find((event) => event.kind === 'output')
    assert.deepEqual(logEvent, { kind: 'output', text: 'logpoint 12: count={count}', category: 'log' })

    // 只清条件：hitCondition / logMessage 必须保留，载荷里不出现 condition 键。
    await session.updateBreakpoint('src/demo.src', 12, { condition: null })
    assert.deepEqual(lastBreakpoints(), [{ line: 12, hitCondition: '>= 2', logMessage: 'count={count}' }])
    breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
    assert.equal(breakpoint.condition, undefined)
    assert.equal(breakpoint.hitCondition, '>= 2')
    assert.equal(breakpoint.logMessage, 'count={count}')
    assert.equal(breakpoint.applied, true)

    // 只清命中次数：logMessage 必须保留。
    await session.updateBreakpoint('src/demo.src', 12, { hitCondition: null })
    assert.deepEqual(lastBreakpoints(), [{ line: 12, logMessage: 'count={count}' }])
    breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
    assert.equal(breakpoint.hitCondition, undefined)
    assert.equal(breakpoint.logMessage, 'count={count}')

    // 再清日志：回到普通断点，载荷只有 line（旧行为不变）。
    await session.updateBreakpoint('src/demo.src', 12, { logMessage: null })
    assert.deepEqual(lastBreakpoints(), [{ line: 12 }])
    breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 12)
    assert.equal(breakpoint.condition, undefined)
    assert.equal(breakpoint.hitCondition, undefined)
    assert.equal(breakpoint.logMessage, undefined)

    // stderr 类输出 → error。
    await session.updateBreakpoint('src/demo.src', 12, { logMessage: 'stderr: boom' })
    await waitFor(
      () => session.snapshot().output?.find((entry) => entry.category === 'error' && entry.text.includes('stderr: boom')),
      2000,
      'stderr output in session',
    )
    assert.ok(events.some((event) => event.kind === 'output' && event.category === 'error'))

    // 不存在的断点：更新是 no-op（不向后端发请求、不凭空多一条记录）。
    const before = setBreakpointRequests().length
    await session.updateBreakpoint('src/demo.src', 30, { condition: 'count > 2' })
    assert.equal(setBreakpointRequests().length, before)
    assert.equal(session.snapshot().breakpoints.some((entry) => entry.line === 30), false)
  } finally {
    session.dispose()
  }
})

test('DAP：hitCondition 出站规范化（裸整数 >= N、= N → == N、!= N → @HIT@ != N），快照保留用户原文', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  const session = new DebugSession(backend)
  try {
    await session.applyBreakpoint('src/demo.src', 13, { hitCondition: '3' })
    assert.deepEqual(lastBreakpoints(), [{ line: 13, hitCondition: '>= 3' }])
    let breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 13)
    assert.ok(breakpoint)
    assert.equal(breakpoint.hitCondition, '3', '会话快照保留用户原文')

    for (const [raw, wire] of [
      ['= 2', '== 2'],
      ['=2', '== 2'],
      ['!= 2', '@HIT@ != 2'],
      ['!=2', '@HIT@ != 2'],
      ['>= 2', '>= 2'],
      ['> 2', '> 2'],
      ['== 2', '== 2'],
      ['<= 2', '<= 2'],
      ['< 2', '< 2'],
      ['% 2', '% 2'],
    ]) {
      await session.updateBreakpoint('src/demo.src', 13, { hitCondition: raw })
      assert.deepEqual(lastBreakpoints(), [{ line: 13, hitCondition: wire }], `hitCondition ${raw}`)
      breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 13)
      assert.equal(breakpoint?.hitCondition, raw.trim(), `快照保留用户原文: ${raw}`)
    }
  } finally {
    session.dispose()
  }
})

test('DAP：适配器拒绝条件断点 → applied:false + 可读 message；改回有效条件恢复 applied:true', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  const session = new DebugSession(backend)
  try {
    await assert.rejects(
      session.applyBreakpoint('src/demo.src', 20, { condition: 'unsupported' }),
      /conditional breakpoints are not supported by this adapter/u,
    )
    let breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 20)
    assert.ok(breakpoint, '被拒绝的断点仍然留在注册表里')
    assert.equal(breakpoint.applied, false)
    assert.equal(breakpoint.condition, 'unsupported')
    assert.match(breakpoint.error ?? '', /conditional breakpoints are not supported/u)

    await session.updateBreakpoint('src/demo.src', 20, { condition: 'count > 1' })
    assert.deepEqual(lastBreakpoints(), [{ line: 20, condition: 'count > 1' }])
    breakpoint = session.snapshot().breakpoints.find((entry) => entry.line === 20)
    assert.equal(breakpoint.applied, true)
    assert.equal(breakpoint.condition, 'count > 1')
    assert.equal(breakpoint.error, undefined)
  } finally {
    session.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
