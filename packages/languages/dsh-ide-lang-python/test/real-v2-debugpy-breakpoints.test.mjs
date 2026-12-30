/**
 * **真实 debugpy 断点增强验收（env-gated）**。
 *
 * 真实 `/usr/bin/python3 -m debugpy --listen … --wait-for-client` 目标 +
 * 真实 `DebugProtocolBackend.connect`（DAP 握手 / setBreakpoints / output 事件）：
 * - 直接读 debugpy `initialize` 响应，核对
 *   `supportsConditionalBreakpoints` / `supportsHitConditionalBreakpoints` /
 *   `supportsLogPoints` 确实为 true（不是只信文档 / 版本号）；
 * - 真实条件断点（`i == 3` 只在 i=3 暂停）；
 * - 真实命中次数（`== 2` 在 i=2 暂停；原地更新成 `% 3` + 日志点后恢复，计数从 1
 *   重来，在 i=5 输出日志、不暂停）；
 * - 真实日志点 + 条件（`condition: i >= 3`, `logMessage: log i={i}, total={total}`）：
 *   i=3..6 输出格式化消息、不暂停；
 * - debugpy 1.8.21 的限制实测并编码断言：
 *   a) `condition` 与 `hitCondition` 同时设置时，pydevd 先计命中且命中条件成立就
 *      跳过 `condition` 求值 —— `condition: i >= 4, hitCondition: == 2` 实际在
 *      i=2（条件为假）与 i=4（命中共 3 次）暂停，不满足「条件先通过再计数」；
 *   b) 日志输出末尾 debugpy 自己带 `\n`，模板里的字面 `%` 按 Python `%` 格式化
 *      解释（需要写 `%%`）；冒号插值语法是 `{python_expr}`，不支持 JDI 的 `{{` 转义。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_DEBUGPY=1`（或 `DSH_TEST_DEBUGPY=1`）：未设置时整个测试 skip；
 * - `DSH_REAL_DEBUGPY_PYTHON`（或 `DSH_TEST_PYTHON`）：解释器，默认 `/usr/bin/python3`；
 * - `DSH_REAL_DEBUGPY_TIMEOUT_MS`：等待超时，默认 30000。
 *
 * 跑法（仓库根目录，需先构建 `dsh-ide-lang-python` / `dsh-ide-runs` 的 `lib/`）：
 *
 * ```bash
 * DSH_REAL_DEBUGPY=1 node --test \
 *   packages/languages/dsh-ide-lang-python/test/real-v2-debugpy-breakpoints.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_DEBUGPY === '1' || process.env.DSH_TEST_DEBUGPY === '1'
const PYTHON = process.env.DSH_REAL_DEBUGPY_PYTHON ?? process.env.DSH_TEST_PYTHON ?? '/usr/bin/python3'
const WAIT_MS = Number(process.env.DSH_REAL_DEBUGPY_TIMEOUT_MS ?? 30_000)

const SOURCE = `import os
import time

def run():
    total = 0
    for i in range(1, 7):
        total += i
        if i == 4:
            print('four')
    print('done', total)

go = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'go')
while not os.path.exists(go):
    time.sleep(0.02)
run()
`
const LINE = SOURCE.split('\n').findIndex((line) => line.includes('total += i')) + 1
assert.ok(LINE > 0, 'fixture must contain the breakpoint line')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 给一个 promise 加超时（计时器清掉，不拖住测试进程）。 */
async function withTimeout(promise, timeoutMs, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    await sleep(20)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
}

function childExited(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode })
      return
    }
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  assert.ok(port > 0, 'the OS returned no free loopback port')
  return port
}

/** 连一个 TCP 端口（轮询到 debugpy 监听起来）。 */
async function connectTcp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port })
        socket.once('connect', () => resolve(socket))
        socket.once('error', (error) => {
          socket.destroy()
          reject(error)
        })
      })
    } catch (error) {
      lastError = error
      await sleep(50)
    }
  }
  throw new Error(`could not connect to debugpy at 127.0.0.1:${String(port)}: ${lastError?.message ?? String(lastError)}`)
}

/**
 * 直接向真实 debugpy 发一条 DAP `initialize` 请求，读回它声明的 capabilities。
 * 只用于钉住能力声明（真实断点行为在第二个测试里验证）。
 */
async function initializeCapabilities() {
  const { debugpyArgv } = await import('../lib/debugpy.js')
  const root = await mkdtemp(join(tmpdir(), 'dsh-debugpy-init-'))
  await writeFile(join(root, 'idle.py'), 'import time\ntime.sleep(30)\n')
  const port = await freePort()
  const child = spawn(PYTHON, [...debugpyArgv({ port, file: 'idle.py' })], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exited = childExited(child)
  let socket
  try {
    socket = await connectTcp(port, WAIT_MS)
    const request = {
      seq: 1,
      type: 'request',
      command: 'initialize',
      arguments: {
        adapterID: 'debugpy',
        clientID: 'dsh-ide-test',
        clientName: 'dsh-ide-test',
        locale: 'en-US',
        linesStartAt1: true,
        columnsStartAt1: true,
        pathFormat: 'path',
      },
    }
    const payload = Buffer.from(JSON.stringify(request), 'utf8')
    socket.write(`Content-Length: ${String(payload.length)}\r\n\r\n`)
    socket.write(payload)
    const response = await withTimeout(
      new Promise((resolve, reject) => {
        let buffer = Buffer.alloc(0)
        socket.on('data', (chunk) => {
          buffer = Buffer.concat([buffer, chunk])
          for (;;) {
            const headerEnd = buffer.indexOf('\r\n\r\n')
            if (headerEnd < 0) return
            const header = buffer.subarray(0, headerEnd).toString('utf8')
            const match = /Content-Length:\s*(\d+)/iu.exec(header)
            if (match === null) return
            const length = Number(match[1])
            const total = headerEnd + 4 + length
            if (buffer.length < total) return
            const body = buffer.subarray(headerEnd + 4, total).toString('utf8')
            buffer = buffer.subarray(total)
            let message
            try {
              message = JSON.parse(body)
            } catch {
              continue
            }
            if (message?.type === 'response' && message.command === 'initialize') {
              resolve(message)
              return
            }
          }
        })
        socket.once('error', reject)
      }),
      WAIT_MS,
      'initialize response',
    )
    // debugpy 1.8.21 的 initialize 响应把能力直接放在 body 顶层（老 DAP 形状）；
    // 同时兼容未来把 capabilities 嵌在 body.capabilities 里的形状。
    const body = response.body ?? {}
    const capabilities = body.capabilities ?? body
    return { capabilities, stderr }
  } finally {
    try {
      socket?.destroy()
    } catch {
      // 已关闭。
    }
    try {
      child.kill('SIGKILL')
    } catch {
      // 已退出。
    }
    await withTimeout(exited, 3_000, 'debugpy probe cleanup').catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}

/** 起一个真实 debugpy 目标 + 真实 DAP 后端（门闩等测试写 go 文件后放行）。 */
async function startTarget() {
  const { debugpyArgv } = await import('../lib/debugpy.js')
  const { DebugProtocolBackend } = await import('../../../base/dsh-ide-runs/lib/debug/dap/backend.js')
  const root = await mkdtemp(join(tmpdir(), 'dsh-debugpy-breakpoints-'))
  await writeFile(join(root, 'probe.py'), SOURCE)
  const port = await freePort()
  const child = spawn(PYTHON, [...debugpyArgv({ port, file: 'probe.py' })], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exited = childExited(child)
  const logs = []
  let backend
  try {
    backend = await DebugProtocolBackend.connect({
      root,
      transport: { transport: 'tcp', host: '127.0.0.1', port },
      startup: { kind: 'attach' },
      connectTimeoutMs: Math.min(WAIT_MS, 10_000),
      startupTimeoutMs: WAIT_MS,
      requestTimeoutMs: 10_000,
      log: (message) => logs.push(message),
    })
  } catch (cause) {
    try {
      child.kill('SIGKILL')
    } catch {
      // 已退出。
    }
    await withTimeout(exited, 3_000, 'target cleanup').catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    throw new Error(
      `could not start real debugpy target: ${cause?.message ?? String(cause)}\nstderr:\n${stderr}\nlogs:\n${logs.join('\n')}`,
    )
  }
  const events = []
  const off = backend.onEvent((event) => events.push(event))
  const cleanup = async () => {
    off()
    try {
      backend.dispose()
    } catch {
      // 清理尽力而为。
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已退出。
      }
    }
    await withTimeout(exited, 3_000, 'target cleanup').catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
  const go = () => writeFile(join(root, 'go'), 'go')
  return { root, backend, events, cleanup, go, logs, stderr: () => stderr }
}

const pausedOf = (events) => events.filter((event) => event.kind === 'paused')

/** debugpy 的日志点输出末尾自带 `\n`；过滤启动时的 ptvsd/debugpy 提示。 */
function logOutputsOf(events) {
  return events
    .filter((event) => event.kind === 'output')
    .map((event) => event.text)
    .filter((text) => text !== 'ptvsd' && text !== 'debugpy')
    .map((text) => text.replace(/\r?\n$/u, ''))
}

async function variablesOf(backend) {
  const variables = await backend.variables(0)
  assert.equal(variables.ok, true, variables.error)
  return new Map(variables.variables.map((variable) => [variable.name, variable.value]))
}

async function assertAtBreakpoint(backend) {
  const frames = await backend.frames()
  assert.equal(frames.ok, true, frames.error)
  assert.equal(frames.frames[0]?.path, 'probe.py')
  assert.equal(frames.frames[0]?.line, LINE)
  assert.equal(frames.frames[0]?.method, 'run')
}

test(
  '★ 真实 debugpy initialize：声明 supportsConditionalBreakpoints / supportsHitConditionalBreakpoints / supportsLogPoints = true',
  { skip: ENABLED ? false : 'set DSH_REAL_DEBUGPY=1 to run the real debugpy breakpoint acceptance', timeout: 60_000 },
  async (t) => {
    const { capabilities } = await initializeCapabilities()
    t.diagnostic(
      `debugpy initialize capabilities: conditional=${String(capabilities.supportsConditionalBreakpoints)} ` +
        `hitCondition=${String(capabilities.supportsHitConditionalBreakpoints)} ` +
        `logPoints=${String(capabilities.supportsLogPoints)}`,
    )
    assert.equal(capabilities.supportsConditionalBreakpoints, true)
    assert.equal(capabilities.supportsHitConditionalBreakpoints, true)
    assert.equal(capabilities.supportsLogPoints, true)
  },
)

test(
  '★ 真实 debugpy：条件断点 / 命中次数 / 日志点真实目标验收 + condition+hitCondition 组合限制实测',
  { skip: ENABLED ? false : 'set DSH_REAL_DEBUGPY=1 to run the real debugpy breakpoint acceptance', timeout: 180_000 },
  async (t) => {
    // ── 1. 条件断点：i == 3 只在 i=3 暂停 ──
    {
      const target = await startTarget()
      try {
        const installed = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          condition: 'i == 3',
        })
        assert.equal(installed.ok, true, installed.error)
        await target.go()
        const paused = await waitFor(
          () => pausedOf(target.events)[0],
          WAIT_MS,
          'debugpy conditional breakpoint pause',
        )
        assert.equal(paused.reason, 'breakpoint')
        await assertAtBreakpoint(target.backend)
        const variables = await variablesOf(target.backend)
        assert.equal(variables.get('i'), '3', 'condition i == 3 必须只在 i=3 暂停')
        assert.equal(variables.get('total'), '3')
        assert.equal(pausedOf(target.events).length, 1)
        target.events.length = 0
        assert.equal((await target.backend.resume()).ok, true)
        await waitFor(() => target.events.find((event) => event.kind === 'exit'), WAIT_MS, 'debugpy exit')
        assert.equal(pausedOf(target.events).length, 0, '条件断点恢复后 i=4..6 不能再暂停')
        t.diagnostic('debugpy condition: paused only at i=3; resumed → exit with no further pauses')
      } finally {
        await target.cleanup()
      }
    }

    // ── 2. 命中次数 == 2 暂停；原地更新为 % 3 + 日志点（计数从 1 重来，日志不暂停）──
    {
      const target = await startTarget()
      try {
        const installed = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          hitCondition: '== 2',
        })
        assert.equal(installed.ok, true, installed.error)
        await target.go()
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'debugpy hitCondition == 2 pause')
        await assertAtBreakpoint(target.backend)
        const variables = await variablesOf(target.backend)
        assert.equal(variables.get('i'), '2', '== 2 必须在第二次命中（i=2）暂停')
        assert.equal(variables.get('total'), '1')

        const updated = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          hitCondition: '% 3',
          logMessage: 'hit i={i}',
        })
        assert.equal(updated.ok, true, updated.error)
        target.events.length = 0
        const resumed = await target.backend.resume()
        assert.equal(resumed.ok, true, resumed.error)
        await waitFor(() => target.events.find((event) => event.kind === 'exit'), WAIT_MS, 'debugpy exit after logpoints')
        await waitFor(() => logOutputsOf(target.events).length >= 1, WAIT_MS, 'debugpy hit logpoint output')
        assert.equal(pausedOf(target.events).length, 0, '命中次数 + 日志点不能暂停')
        assert.deepEqual(
          logOutputsOf(target.events),
          ['hit i=5'],
          '更新后从 1 重新计数：恢复后命中 i=3,4,5,6 的第 3 次是 i=5',
        )
        t.diagnostic('debugpy hitCondition: == 2 paused at i=2; updated to % 3 logpoint → logged i=5, no pause')
      } finally {
        await target.cleanup()
      }
    }

    // ── 3. 日志点 + 条件：i >= 3 时输出 {i}/{total}，不暂停 ──
    {
      const target = await startTarget()
      try {
        const installed = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          condition: 'i >= 3',
          logMessage: 'log i={i}, total={total}',
        })
        assert.equal(installed.ok, true, installed.error)
        await target.go()
        await waitFor(() => target.events.find((event) => event.kind === 'exit'), WAIT_MS, 'debugpy exit after conditional logpoint')
        await waitFor(() => logOutputsOf(target.events).length >= 4, WAIT_MS, 'debugpy conditional logpoint outputs')
        assert.equal(pausedOf(target.events).length, 0, '日志点不能暂停')
        assert.deepEqual(logOutputsOf(target.events), [
          'log i=3, total=3',
          'log i=4, total=6',
          'log i=5, total=10',
          'log i=6, total=15',
        ])
        t.diagnostic('debugpy condition+logpoint: logged i=3..6 with formatted {i}/{total}, no pause')
      } finally {
        await target.cleanup()
      }
    }

    // ── 4. debugpy 1.8.21 限制：condition 与 hitCondition 组合不满足「条件先通过再计数」──
    {
      const target = await startTarget()
      try {
        const installed = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          condition: 'i >= 4',
          hitCondition: '== 2',
        })
        assert.equal(installed.ok, true, installed.error)
        await target.go()
        // DAP 规范期望条件先通过才计数：i=4 计 1、i=5 计 2 → 只在 i=5 暂停。
        // 实测 debugpy/pydevd 1.8.21 先计命中且命中成立直接跳过 condition：
        // 第 2 次命中 i=2（条件为假）就暂停。
        // 注意：DAP 出站的 hitCondition 规范化只处理单表达式写法，不修复上游 combo 语义。
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'debugpy condition+hitCondition first pause')
        await assertAtBreakpoint(target.backend)
        const first = await variablesOf(target.backend)
        assert.equal(first.get('i'), '2', 'debugpy 1.8.21 实际行为：命中次数成立时跳过条件，i=2（条件 false）暂停')
        target.events.length = 0
        assert.equal((await target.backend.resume()).ok, true)
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'debugpy condition+hitCondition second pause')
        await assertAtBreakpoint(target.backend)
        const second = await variablesOf(target.backend)
        assert.equal(second.get('i'), '4', 'debugpy 1.8.21 实际行为：条件成立时即使命中次数不满足（第 3 次）也暂停')
        t.diagnostic(
          'debugpy limitation (1.8.21): condition i>=4 + hitCondition ==2 paused at i=2 and i=4; ' +
            'combination does not implement condition-first-then-count',
        )
      } finally {
        await target.cleanup()
      }
    }
  },
)

test(
  '★ 真实 debugpy：DAP hitCondition 规范化（裸 N → >= N、= N → == N、!= N → @HIT@ != N）端到端生效',
  { skip: ENABLED ? false : 'set DSH_REAL_DEBUGPY=1 to run the real debugpy breakpoint acceptance', timeout: 180_000 },
  async (t) => {
    // ── 裸整数 2：规范成 >= 2 → i=2 与 i=3 各暂停一次（旧 debugpy 裸 2 是 == 2，只会停一次）──
    {
      const target = await startTarget()
      try {
        const installed = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          hitCondition: '2',
        })
        assert.equal(installed.ok, true, installed.error)
        await target.go()
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'normalized bare 2 first pause')
        await assertAtBreakpoint(target.backend)
        let variables = await variablesOf(target.backend)
        assert.equal(variables.get('i'), '2', '>= 2 第一次命中 i=2')
        target.events.length = 0
        assert.equal((await target.backend.resume()).ok, true)
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'normalized bare 2 second pause')
        await assertAtBreakpoint(target.backend)
        variables = await variablesOf(target.backend)
        assert.equal(variables.get('i'), '3', '>= 2 第二次命中仍要暂停（证明不是 debugpy 原生的 == 2）')
        await target.backend.clearBreakpoint({ path: 'probe.py', line: LINE })
        target.events.length = 0
        assert.equal((await target.backend.resume()).ok, true)
        await waitFor(() => target.events.find((event) => event.kind === 'exit'), WAIT_MS, 'exit after >= 2')
        assert.equal(pausedOf(target.events).length, 0)
        t.diagnostic('debugpy normalized bare 2 → >= 2: paused at i=2 then i=3')
      } finally {
        await target.cleanup()
      }
    }

    // ── = 2：规范成 == 2 → 只在 i=2 暂停一次（未规范化时 debugpy 永不命中）──
    {
      const target = await startTarget()
      try {
        const installed = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          hitCondition: '= 2',
        })
        assert.equal(installed.ok, true, installed.error)
        await target.go()
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'normalized = 2 pause')
        await assertAtBreakpoint(target.backend)
        const variables = await variablesOf(target.backend)
        assert.equal(variables.get('i'), '2', '= 2 → == 2 在第二次命中暂停')
        await target.backend.clearBreakpoint({ path: 'probe.py', line: LINE })
        target.events.length = 0
        assert.equal((await target.backend.resume()).ok, true)
        await waitFor(() => target.events.find((event) => event.kind === 'exit'), WAIT_MS, 'exit after == 2')
        assert.equal(pausedOf(target.events).length, 0, '== 2 只命中一次')
        t.diagnostic('debugpy normalized = 2 → == 2: paused only at i=2')
      } finally {
        await target.cleanup()
      }
    }

    // ── != 2：规范成 @HIT@ != 2（pydevd 占位符）→ i=1、i=3 暂停，i=2 跳过 ──
    {
      const target = await startTarget()
      try {
        const installed = await target.backend.setBreakpoint({
          path: 'probe.py',
          line: LINE,
          hitCondition: '!= 2',
        })
        assert.equal(installed.ok, true, installed.error)
        await target.go()
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'normalized != 2 first pause')
        await assertAtBreakpoint(target.backend)
        let variables = await variablesOf(target.backend)
        assert.equal(variables.get('i'), '1', '!= 2 第 1 次命中暂停')
        target.events.length = 0
        assert.equal((await target.backend.resume()).ok, true)
        await waitFor(() => pausedOf(target.events)[0], WAIT_MS, 'normalized != 2 second pause')
        await assertAtBreakpoint(target.backend)
        variables = await variablesOf(target.backend)
        assert.equal(variables.get('i'), '3', '第 2 次命中（i=2）跳过，第 3 次命中（i=3）暂停')
        await target.backend.clearBreakpoint({ path: 'probe.py', line: LINE })
        target.events.length = 0
        assert.equal((await target.backend.resume()).ok, true)
        await waitFor(() => target.events.find((event) => event.kind === 'exit'), WAIT_MS, 'exit after != 2')
        assert.equal(pausedOf(target.events).length, 0)
        t.diagnostic('debugpy normalized != 2 → @HIT@ != 2: paused at i=1 then i=3 (i=2 skipped)')
      } finally {
        await target.cleanup()
      }
    }
  },
)
