/**
 * **Language Platform v2 真实 debugpy 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerPythonV2`（真实 `PythonDebugRuntime`，
 * 生产 `probeDebugpy` 探测本机解释器）+ `RoleGateway` + `resolveDebugExecution`
 * → `python#debugpy` 返回真实 `AdapterLaunchSpec`（tcp 回环）→ 按 v1 `debugpyArgv`
 * 真正启动 debugpy 目标（`-m debugpy --listen … --wait-for-client`）→ 用 v2 解析出的
 * launch 规格交给真实 `DebugProtocolBackend.connect` 完成 DAP 握手（initialize →
 * attach → initialized → configurationDone）→ 在真实 Python 目标上验证断点暂停、
 * 线程、调用栈、局部变量、求值、恢复与退出。
 *
 * 覆盖分层：
 * 1. 解析：`RoleGateway.resolveDebugAdapter` / `resolveDebugExecution` 都真实探测
 *    本机 debugpy 并给出 `{ transport: 'tcp', host: '127.0.0.1', port }`；
 * 2. 进程启动：测试按 v1 `debugpyArgv` 真实 spawn debugpy 目标（不安装）；
 * 3. 后端连接：真实 TCP + DAP 握手（`DebugProtocolBackend.connect`）；
 * 4. 完整会话动作：断点命中 / frames / variables / evaluate / resume / exit。
 *
 * 目标脚本带一个“等 go 文件”的门闩：DAP 握手完成（configurationDone 放行）后目标
 * 先停在门闩循环里，测试再从 ready 状态装断点、创建 go 文件，避免与目标执行赛跑。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_DEBUGPY=1`（必需；也接受 `DSH_TEST_DEBUGPY=1`）：未设置时整个测试 skip；
 * - `DSH_REAL_DEBUGPY_PYTHON`（可选；也接受 `DSH_TEST_PYTHON`）：跑 debugpy 的
 *   Python 解释器，默认 `/usr/bin/python3`（本机 debugpy 1.8.21 由 `pip --user` 安装）；
 * - `DSH_REAL_DEBUGPY_TIMEOUT_MS`（可选）：测试超时，默认 90000。
 *
 * 跑法（仓库根目录，需先构建相关 `lib/`）：
 *
 * ```bash
 * DSH_REAL_DEBUGPY=1 node --test packages/languages/dsh-ide-lang-python/test/real-v2-debugpy.test.mjs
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
const PYTHON =
  process.env.DSH_REAL_DEBUGPY_PYTHON ?? process.env.DSH_TEST_PYTHON ?? '/usr/bin/python3'
const TIMEOUT_MS = Number(process.env.DSH_REAL_DEBUGPY_TIMEOUT_MS ?? 90_000)

const SMOKE_PY = `import os
import time

def add(a, b):
    total = a + b
    return total

go = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'go')
while not os.path.exists(go):
    time.sleep(0.05)

result = add(2, 3)
print('debugpy smoke', result)
`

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

/** 轮询到条件为真（返回非 undefined / 非 false）；超时抛带标签的错误。 */
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    await sleep(25)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
}

/**
 * 等子进程真正退出（exit，拿到 exit code / signal）。
 *
 * 用 `exit` 而不是 `close`：debugpy 的派生子进程会继承 stderr 管道，launcher 退出后
 * `close` 可能迟迟不来（`exit` 已到）。
 */
function childExited(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode })
      return
    }
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
}

/** 找一个空闲回环端口（关闭后交给 debugpy 监听）。 */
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

test(
  '★ 真实 debugpy v2 冒烟：resolveDebugExecution 给真实 tcp launch；真 debugpy 目标经 DAP 握手后断点/栈/变量/求值/恢复/退出',
  {
    skip: ENABLED
      ? false
      : 'set DSH_REAL_DEBUGPY=1 to run the real debugpy v2 smoke (this test never installs debugpy)',
    timeout: TIMEOUT_MS + 30_000,
  },
  async (t) => {
    const { probeDebugpy, createPythonDebugRuntime, debugpyArgv } = await import(
      '../lib/debugpy.js'
    )
    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
    const { resolveDebugExecution } = await import(
      '../../../base/dsh-ide-languages/lib/host/debug-backend.js'
    )
    const { registerPythonV2 } = await import('../lib/v2/register.js')
    const { DebugProtocolBackend } = await import(
      '../../../base/dsh-ide-runs/lib/debug/dap/backend.js'
    )

    const probe = probeDebugpy(PYTHON)
    if (!probe.available) {
      t.skip(`debugpy is not installed for ${PYTHON}: ${probe.reason ?? 'unknown reason'}`)
      return
    }
    t.diagnostic(`python=${PYTHON} debugpy=${probe.version ?? 'unknown'}`)

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-debugpy-'))
    let platform
    let registration
    let target
    let targetClosed
    let targetError
    let backend
    let offEvents
    let currentStage = 'setup'
    try {
      await writeFile(join(root, 'smoke.py'), SMOKE_PY)
      const port = await freePort()

      const runtime = createPythonDebugRuntime({ fallbackInterpreter: () => PYTHON })
      runtime.rememberInterpreter(root, PYTHON)

      platform = new LanguagePlatform()
      registration = registerPythonV2(platform, { debug: runtime })
      const gateway = new RoleGateway(platform, { defaultRoot: root })

      currentStage = 'manifest reconcile / adapter selection'
      const reconcile = platform.reconcile('python')
      assert.equal(reconcile.ok, true, JSON.stringify(reconcile.issues))
      const selected = platform.selectDebugAdapter('python', 'process')
      assert.equal(selected.kind, 'selected')
      assert.equal(selected.provider.id, 'python#debugpy')

      const scenario = {
        id: 'python-smoke',
        label: 'Python debugpy smoke',
        languageId: 'python',
        targetKind: 'process',
        request: { kind: 'launch', env: { DEBUGPY_PORT: String(port) } },
        target: { kind: 'process', cwd: root },
      }
      const expectedLaunch = { transport: 'tcp', host: '127.0.0.1', port }

      currentStage = 'RoleGateway.resolveDebugAdapter'
      const viaGateway = await gateway.resolveDebugAdapter('python#debugpy', scenario)
      assert.deepEqual(viaGateway, expectedLaunch)

      currentStage = 'resolveDebugExecution'
      const resolved = await resolveDebugExecution(platform, { root, scenario })
      assert.equal(resolved.ok, true, resolved.ok ? '' : JSON.stringify(resolved.failure))
      assert.equal(resolved.providerId, 'python#debugpy')
      assert.equal(resolved.kind, 'dap')
      assert.deepEqual(resolved.launch, expectedLaunch)

      currentStage = 'spawn real debugpy target'
      const argv = debugpyArgv({ port, file: 'smoke.py' })
      target = spawn(PYTHON, [...argv], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] })
      targetError = undefined
      target.on('error', (error) => {
        targetError = error
      })
      let targetStderr = ''
      target.stderr.setEncoding('utf8')
      target.stderr.on('data', (chunk) => {
        targetStderr += chunk
      })
      targetClosed = childExited(target)
      assert.equal(targetError, undefined, `debugpy target failed to spawn: ${String(targetError)}`)

      currentStage = 'DebugProtocolBackend.connect (real DAP handshake)'
      const logs = []
      try {
        backend = await DebugProtocolBackend.connect({
          root,
          transport: resolved.launch,
          startup: { kind: 'attach' },
          connectTimeoutMs: 20_000,
          startupTimeoutMs: 20_000,
          requestTimeoutMs: 15_000,
          log: (message) => logs.push(message),
        })
      } catch (error) {
        throw new Error(
          `real debugpy DAP handshake failed: ${error.message}\n` +
            `--- target stderr ---\n${targetStderr}\n--- backend log ---\n${logs.join('\n')}`,
          { cause: error },
        )
      }

      const events = []
      offEvents = backend.onEvent((event) => events.push(event))
      t.diagnostic(`dap backend ready; target pid=${String(target.pid)} port=${port}`)

      currentStage = 'set breakpoint on real debugpy target'
      const breakpoint = await backend.setBreakpoint({ path: 'smoke.py', line: 5 })
      assert.equal(breakpoint.ok, true, breakpoint.error)
      await writeFile(join(root, 'go'), 'go')

      currentStage = 'wait for paused'
      const paused = await waitFor(
        () => events.find((event) => event.kind === 'paused'),
        15_000,
        'debugpy breakpoint pause',
      )
      assert.equal(paused.reason, 'breakpoint')

      currentStage = 'inspect paused target'
      const threads = await backend.threads()
      assert.equal(threads.ok, true, threads.error)
      assert.ok(
        threads.threads.some((thread) => thread.name === 'MainThread'),
        JSON.stringify(threads.threads),
      )

      const frames = await backend.frames()
      assert.equal(frames.ok, true, frames.error)
      assert.equal(frames.frames[0]?.path, 'smoke.py')
      assert.equal(frames.frames[0]?.line, 5)
      assert.equal(frames.frames[0]?.method, 'add')

      const variables = await backend.variables(0)
      assert.equal(variables.ok, true, variables.error)
      const byName = new Map(variables.variables.map((variable) => [variable.name, variable]))
      assert.equal(byName.get('a')?.value, '2', JSON.stringify(variables.variables))
      assert.equal(byName.get('b')?.value, '3', JSON.stringify(variables.variables))

      const evaluated = await backend.evaluate(0, 'a + b')
      assert.equal(evaluated.ok, true, evaluated.error)
      assert.equal(evaluated.evaluation?.value, '5')

      currentStage = 'resume and target exit'
      const resumed = await backend.resume()
      assert.equal(resumed.ok, true, resumed.error)
      const exited = await waitFor(
        () => events.find((event) => event.kind === 'exit'),
        15_000,
        'debugpy target exit event',
      )
      assert.match(exited.reason, /terminated|exited|exit/iu)

      const closed = await withTimeout(
        targetClosed,
        10_000,
        'debugpy target did not exit after resume',
      )
      assert.equal(closed.code, 0, `debugpy target stderr:\n${targetStderr}`)

      t.diagnostic(
        `launch=${JSON.stringify(resolved.launch)}; paused ${frames.frames[0]?.path}:${String(frames.frames[0]?.line)}` +
          ` method=${frames.frames[0]?.method}; variables a=2 b=3; evaluate a+b=5; exit=${exited.reason}`,
      )
    } catch (error) {
      const detail =
        `stage: ${currentStage}\n` +
        (backend === undefined ? '' : 'DAP backend was created\n') +
        (target === undefined
          ? ''
          : `target pid=${String(target.pid)} exit=${String(target.exitCode)} signal=${String(target.signalCode)}\n`) +
        (targetError === undefined ? '' : `target spawn error: ${targetError.message}\n`)
      throw new Error(`${detail}${error?.message ?? String(error)}`, { cause: error })
    } finally {
      offEvents?.()
      try {
        backend?.dispose()
      } catch {
        // 清理尽力而为，不掩盖测试失败。
      }
      if (target !== undefined) {
        if (target.exitCode === null && target.signalCode === null) {
          try {
            target.kill('SIGKILL')
          } catch {
            // 已经退出。
          }
        }
        await withTimeout(targetClosed ?? Promise.resolve(), 3_000, 'target cleanup wait').catch(
          () => undefined,
        )
      }
      try {
        registration?.dispose()
      } catch {
        // 清理尽力而为。
      }
      try {
        platform?.dispose()
      } catch {
        // 清理尽力而为。
      }
      await rm(root, { recursive: true, force: true })
    }
  },
)
