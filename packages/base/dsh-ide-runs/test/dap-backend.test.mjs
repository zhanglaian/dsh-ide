/**
 * 票 03：DAP 传输（`DebugProtocolBackend`）。
 *
 * 断言只走 `DebugBackend` 端口与 `DebugSession` 公共行为：握手、断点回填
 * `verified`、暂停事件、单步、变量、求值、超时、`dispose` 收掉子进程。
 * 协议对端是 `fixtures/fake-dap-adapter.mjs`（内存态的小 node 进程），
 * 不 spawn 真实调试器、不需要目标程序。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const lib = '../lib/'
const { DebugProtocolBackend } = await import(`${lib}debug/dap/index.js`)
const { DebugSession } = await import(`${lib}debug/session.js`)

const fixture = fileURLToPath(new URL('./fixtures/fake-dap-adapter.mjs', import.meta.url))
const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-dap-backend-'))
const sourcePath = path.join(root, 'src', 'demo.src')
mkdirSync(path.dirname(sourcePath), { recursive: true })

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown | Promise<unknown>} fn - 断言体。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/**
 * stdio 形态的后端参数（每个用例起一个独立适配器进程）。
 *
 * @param {object} [overrides] - 覆盖字段。
 */
function stdioOptions(overrides = {}) {
  const transport = {
    kind: 'stdio',
    argv: [process.execPath, fixture],
    cwd: root,
    env: { FAKE_DAP_SOURCE: sourcePath },
  }
  return {
    root,
    transport,
    startup: { kind: 'attach', arguments: {} },
    requestTimeoutMs: 2000,
    ...overrides,
    ...(overrides.transport === undefined ? {} : { transport: { ...transport, ...overrides.transport } }),
  }
}

/** 等一个后端事件。 */
function waitForEvent(backend, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error('timed out waiting for a backend event'))
    }, timeoutMs)
    const off = backend.onEvent((event) => {
      if (!predicate(event)) return
      clearTimeout(timer)
      off()
      resolve(event)
    })
  })
}

/** 轮询直到条件成立（用于「子进程有没有真的退出」这类外部事实）。 */
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** 进程还活着吗。 */
function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

await check('★ 握手成功：initialize → attach → initialized → configurationDone 后线程 / 栈 / 变量可读', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  try {
    const threads = await backend.threads()
    assert.equal(threads.ok, true)
    assert.deepEqual(
      threads.threads.map((thread) => [thread.id, thread.name]),
      [
        ['1', 'main'],
        ['2', 'worker'],
      ],
    )
    assert.equal(threads.threads[0].current, true)

    const frames = await backend.frames()
    assert.equal(frames.ok, true)
    assert.equal(frames.frames.length, 2)
    assert.equal(frames.frames[0].line, 12)
    assert.equal(frames.frames[0].path, 'src/demo.src')
    assert.equal(frames.frames[0].method, 'main')
    assert.equal(frames.frames[1].path, 'src/demo.src')

    const variables = await backend.variables(0)
    assert.equal(variables.ok, true)
    assert.deepEqual(variables.variables, [
      { name: 'count', type: 'int', value: '42' },
      { name: 'message', type: 'str', value: '"hello"' },
    ])
  } finally {
    backend.dispose()
  }
})

await check('★ 断点按文件整组重发：撤掉一条后其余仍在，verified / message 回填到端口', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  try {
    assert.equal((await backend.setBreakpoint({ path: 'src/demo.src', line: 7 })).ok, true)
    assert.equal((await backend.setBreakpoint({ path: 'src/demo.src', line: 12 })).ok, true)

    const unverified = await backend.setBreakpoint({ path: 'src/demo.src', line: 99 })
    assert.equal(unverified.ok, false)
    assert.match(unverified.error ?? '', /no executable code/u)

    // 撤掉 7 之后，12 必须还在目标里：假适配器 continue 时停在第一个 verified 断点。
    await backend.clearBreakpoint({ path: 'src/demo.src', line: 7 })
    const paused = waitForEvent(backend, (event) => event.kind === 'paused')
    assert.equal((await backend.resume()).ok, true)
    assert.equal((await paused).reason, 'breakpoint')

    const frames = await backend.frames()
    assert.equal(frames.ok, true)
    assert.equal(frames.frames[0].line, 12)
    assert.equal(frames.frames[0].path, 'src/demo.src')
  } finally {
    backend.dispose()
  }
})

await check('★ DebugSession 看到断点 applied=true；未 verified 的断点带原因且 applied=false', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  const session = new DebugSession(backend)
  try {
    const state = await session.toggleBreakpoint('src/demo.src', 12)
    assert.equal(state.breakpoints.length, 1)
    assert.equal(state.breakpoints[0].applied, true)
    // 票 02：断点身份中立 —— DAP 的 source reference / 位置标识只以不透明 target 出现。
    assert.match(state.breakpoints[0].target ?? '', /demo\.src/u)

    await assert.rejects(session.toggleBreakpoint('src/demo.src', 99), /no executable code/u)
    const after = session.snapshot()
    const rejected = after.breakpoints.find((breakpoint) => breakpoint.line === 99)
    assert.ok(rejected, '未 verified 的断点也要留在注册表里')
    assert.equal(rejected.applied, false)
    assert.match(rejected.error ?? '', /no executable code/u)
  } finally {
    session.dispose()
  }
})

await check('★ 暂停事件 → 会话 paused；单步 / 变量 / 求值走通', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  const session = new DebugSession(backend)
  try {
    const events = []
    const offEvents = backend.onEvent((event) => events.push(event.kind))
    await session.toggleBreakpoint('src/demo.src', 12)
    const paused = session.waitForPause(2000)
    await session.resume()
    assert.equal(await paused, true)
    assert.ok(events.includes('resumed'), `应看到 resumed：${events.join(',')}`)

    const state = session.snapshot()
    assert.equal(state.phase, 'paused')
    assert.equal(state.pause?.path, 'src/demo.src')
    assert.equal(state.pause?.line, 12)
    assert.equal(state.frames[0].line, 12)
    assert.equal(state.variables[0].name, 'count')
    assert.equal(state.threads.length, 2)

    const stepped = new Promise((resolve) => {
      const off = session.subscribe((next) => {
        if (next.phase === 'paused' && next.pause?.reason === 'step') {
          off()
          resolve(next)
        }
      })
    })
    await session.step('over')
    const stepState = await stepped
    assert.equal(stepState.pause?.line, 12)

    assert.deepEqual(await session.evaluate('count + 1'), { type: 'int', value: '42' })
    offEvents()
  } finally {
    session.dispose()
  }
})

await check('★ launch 启动语义：适配器收到的是 launch', async () => {
  const backend = await DebugProtocolBackend.connect(
    stdioOptions({ startup: { kind: 'launch', arguments: { program: 'demo.src' } } }),
  )
  try {
    const threads = await backend.threads()
    assert.equal(threads.ok, true)
    assert.equal(threads.threads[0].name, 'launched-main')
  } finally {
    backend.dispose()
  }
})

await check('★ 请求超时：可读原因、连接仍可用', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions({ requestTimeoutMs: 200 }))
  try {
    assert.equal((await backend.frames()).ok, true)
    const started = Date.now()
    const result = await backend.evaluate(0, 'hang')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /timed out after 200 ms/u)
    assert.ok(Date.now() - started >= 150, `超时返回太快：${String(Date.now() - started)}ms`)
    assert.equal((await backend.threads()).ok, true)
  } finally {
    backend.dispose()
  }
})

await check('★ 适配器崩溃：请求失败带 stderr 尾巴，端口推 exit(reason)', async () => {
  const backend = await DebugProtocolBackend.connect(stdioOptions())
  try {
    assert.equal((await backend.frames()).ok, true)
    const exited = waitForEvent(backend, (event) => event.kind === 'exit', 3000)
    const result = await backend.evaluate(0, '__crash__')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /fake dap adapter crashed on purpose/u)
    const event = await exited
    assert.match(event.reason, /exited|closed/u)
  } finally {
    backend.dispose()
  }
})

await check('★ dispose 幂等，并收掉 stdio 适配器进程', async () => {
  const pidFile = path.join(root, `adapter-${String(Date.now())}.pid`)
  const backend = await DebugProtocolBackend.connect(
    stdioOptions({ transport: { env: { FAKE_DAP_SOURCE: sourcePath, FAKE_DAP_PID_FILE: pidFile } } }),
  )
  try {
    await waitFor(
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '',
      2000,
      'adapter pid file',
    )
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    assert.ok(Number.isInteger(pid) && pid > 0)
    assert.equal(processAlive(pid), true)
    backend.dispose()
    backend.dispose()
    await waitFor(() => !processAlive(pid), 3000, `adapter ${String(pid)} exit`)
  } finally {
    backend.dispose()
    rmSync(pidFile, { force: true })
  }
})

await check('★ TCP 只连回环：握手 / 断点走通，dispose 后假适配器退出', async () => {
  const portFile = path.join(root, 'tcp-port')
  const child = spawn(process.execPath, [fixture, '--tcp', '0'], {
    cwd: root,
    env: { ...process.env, FAKE_DAP_SOURCE: sourcePath, FAKE_DAP_PORT_FILE: portFile },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  try {
    await waitFor(
      () => existsSync(portFile) && readFileSync(portFile, 'utf8').trim() !== '',
      3000,
      'tcp adapter port file',
    )
    const port = Number(readFileSync(portFile, 'utf8').trim())
    assert.ok(Number.isInteger(port) && port > 0)
    const backend = await DebugProtocolBackend.connect({
      root,
      transport: { kind: 'tcp', host: '127.0.0.1', port },
      startup: { kind: 'attach' },
      requestTimeoutMs: 2000,
    })
    try {
      assert.equal((await backend.setBreakpoint({ path: 'src/demo.src', line: 12 })).ok, true)
      const threads = await backend.threads()
      assert.equal(threads.ok, true)
      assert.equal(threads.threads[0].name, 'main')
    } finally {
      backend.dispose()
    }
    await waitFor(
      () => child.exitCode !== null || child.signalCode !== null,
      3000,
      'tcp adapter exit',
    )
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(portFile, { force: true })
  }
})

await check('★ TCP 连接对 ECONNREFUSED 退避重试（适配器冷启动时才 listen）', async () => {
  const port = await new Promise((resolve) => {
    const probe = net.createServer()
    probe.listen(0, '127.0.0.1', () => {
      const actual = probe.address().port
      probe.close(() => resolve(actual))
    })
  })
  const child = spawn(process.execPath, [fixture, '--tcp', String(port)], {
    cwd: root,
    env: { ...process.env, FAKE_DAP_SOURCE: sourcePath, FAKE_DAP_LISTEN_DELAY_MS: '800' },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  try {
    const started = Date.now()
    const backend = await DebugProtocolBackend.connect({
      root,
      transport: { kind: 'tcp', host: '127.0.0.1', port },
      startup: { kind: 'attach' },
      connectTimeoutMs: 5000,
      requestTimeoutMs: 2000,
    })
    try {
      assert.ok(Date.now() - started >= 500, '必须真的等适配器起来，而不是一次失败就放弃')
      const threads = await backend.threads()
      assert.equal(threads.ok, true)
    } finally {
      backend.dispose()
    }
  } finally {
    child.kill('SIGKILL')
  }
})

await check('★ TCP 拒绝非回环地址', async () => {
  await assert.rejects(
    DebugProtocolBackend.connect({
      root,
      transport: { kind: 'tcp', host: '192.0.2.10', port: 1 },
      startup: { kind: 'attach' },
    }),
    /non-loopback/u,
  )
})

process.stdout.write(`\n结果：${String(passed)} passed, ${String(failed)} failed\n`)
rmSync(root, { recursive: true, force: true })
if (failed > 0) process.exitCode = 1
