/**
 * **Language Platform v2 真实 Node CDP 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerTypeScriptV2({ debugRuntime })`
 * （真实 `createNodeDebugRuntime`，缺省连接即 `CdpBackend.connect`）→
 * `selectDebugAdapter('javascript' | 'typescript', 'process')` → `resolveDebugExecution`
 * → 真实 `CdpBackend` → 真实 `node --inspect-brk=127.0.0.1:<port>` 目标 →
 * 断点暂停 / 线程 / 调用栈 / 变量 / 求值 / 恢复 / 退出。
 *
 * 覆盖分层：
 * 1. 解析：manifest 对账通过；JavaScript 与 TypeScript 两种语言都选中
 *    `typescript#node-debugger`；`resolveDebugExecution` 返回 `{ ok: true, kind: 'backend' }`；
 * 2. 进程启动：测试真实 spawn `node --inspect-brk`（Node inspector 由运行时自带，
 *    适配器只连接不启动，与 v1 语义一致）；
 * 3. 后端连接：真实 HTTP `/json/list` + WebSocket CDP 握手（Runtime/Debugger enable）；
 * 4. 完整会话动作：断点命中 / threads / frames / variables / evaluate / resume / exit。
 *
 * 目标脚本以 `--inspect-brk` 停住，并在入口后轮询等待 `go` 文件：测试从解析后的
 * ready 状态装断点、再创建 `go` 文件，避免与目标执行 / 入口放行（500ms）赛跑。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_NODE_DEBUG=1`（必需）：未设置时整个测试 skip；
 * - `DSH_REAL_NODE_DEBUG_NODE`（可选）：跑目标的 Node 可执行文件，默认 `process.execPath`
 *   （即运行测试的这个 node 24）；
 * - `DSH_REAL_NODE_DEBUG_TIMEOUT_MS`（可选）：测试超时，默认 90000。
 *
 * 跑法（仓库根目录，需先构建相关 `lib/`）：
 *
 * ```bash
 * DSH_REAL_NODE_DEBUG=1 node --test packages/languages/dsh-ide-lang-typescript/test/real-v2-node-debug.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_NODE_DEBUG === '1'
const NODE = process.env.DSH_REAL_NODE_DEBUG_NODE ?? process.execPath
const TIMEOUT_MS = Number(process.env.DSH_REAL_NODE_DEBUG_TIMEOUT_MS ?? 90_000)

const APP_JS = `const fs = require('node:fs')
const path = require('node:path')
const go = path.join(__dirname, 'go')
const sleeper = new Int32Array(new SharedArrayBuffer(4))
while (!fs.existsSync(go)) {
  Atomics.wait(sleeper, 0, 0, 20)
}
function add(a, b) {
  const total = a + b
  return total
}
const result = add(2, 3)
console.log('node debug smoke', result)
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

/** 等子进程真正退出（exit，拿到 exit code / signal）。 */
function childExited(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode })
      return
    }
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
}

/** 找一个空闲回环端口（关闭后交给 node --inspect-brk）。 */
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
  '★ 真实 Node CDP v2 冒烟：registerTypeScriptV2 真实 runtime；resolveDebugExecution 返回真实 CdpBackend；真 node --inspect-brk 断点/栈/变量/求值/恢复/退出',
  {
    skip: ENABLED ? false : 'set DSH_REAL_NODE_DEBUG=1 to run the real Node CDP v2 smoke',
    timeout: TIMEOUT_MS + 30_000,
  },
  async (t) => {
    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { resolveDebugExecution } = await import(
      '../../../base/dsh-ide-languages/lib/host/debug-backend.js'
    )
    const { registerTypeScriptV2 } = await import('../lib/v2/register.js')
    const { createNodeDebugRuntime } = await import(
      '../../../runtimes/dsh-ide-runtime-node/lib/index.js'
    )

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-node-debug-'))
    let platform
    let registration
    let target
    let targetExited
    let targetError
    let backend
    let offEvents
    let stdout = ''
    let stderr = ''
    let currentStage = 'setup'
    try {
      await writeFile(join(root, 'app.js'), APP_JS)
      const port = await freePort()

      platform = new LanguagePlatform()
      registration = registerTypeScriptV2(platform, {
        debugRuntime: createNodeDebugRuntime(),
      })

      currentStage = 'manifest reconcile / adapter selection'
      const reconcile = platform.reconcile('typescript')
      assert.equal(reconcile.ok, true, JSON.stringify(reconcile.issues))
      for (const languageId of ['javascript', 'typescript']) {
        const selected = platform.selectDebugAdapter(languageId, 'process')
        assert.equal(selected.kind, 'selected', languageId)
        assert.equal(selected.provider.id, 'typescript#node-debugger')
      }

      currentStage = 'spawn real node --inspect-brk target'
      target = spawn(NODE, [`--inspect-brk=127.0.0.1:${port}`, 'app.js'], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      targetError = undefined
      target.on('error', (error) => {
        targetError = error
      })
      target.stdout.setEncoding('utf8')
      target.stderr.setEncoding('utf8')
      target.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      target.stderr.on('data', (chunk) => {
        stderr += chunk
      })
      targetExited = childExited(target)
      assert.equal(targetError, undefined, `node target failed to spawn: ${String(targetError)}`)

      const listening = await waitFor(
        () => {
          if (stderr.includes('Debugger listening on')) return 'listening'
          if (target.exitCode !== null || targetError !== undefined) return 'exited'
          return false
        },
        15_000,
        'node inspector to listen',
      )
      assert.equal(listening, 'listening', `node exited before listening:\n${stderr}\n${stdout}`)

      const scenario = {
        id: 'node-smoke',
        label: 'Node CDP smoke',
        languageId: 'javascript',
        targetKind: 'process',
        request: {
          kind: 'attach',
          args: [`--inspect-brk=127.0.0.1:${port}`],
          cwd: root,
        },
        target: { kind: 'process', cwd: root },
      }

      currentStage = 'resolveDebugExecution'
      const resolved = await resolveDebugExecution(platform, { root, scenario })
      assert.equal(resolved.ok, true, resolved.ok ? '' : JSON.stringify(resolved.failure))
      assert.equal(resolved.providerId, 'typescript#node-debugger')
      assert.equal(resolved.kind, 'backend')
      backend = resolved.backend
      assert.equal(
        backend.constructor?.name,
        'CdpBackend',
        'resolveDebugExecution must hand back the real CdpBackend, not a fake handle',
      )
      for (const method of [
        'onEvent',
        'setBreakpoint',
        'clearBreakpoint',
        'resume',
        'threads',
        'frames',
        'variables',
        'evaluate',
        'dispose',
      ]) {
        assert.equal(typeof backend[method], 'function', `backend.${method}`)
      }

      const events = []
      offEvents = backend.onEvent((event) => events.push(event))
      t.diagnostic(`cdp backend connected: pid=${String(target.pid)} port=${port}`)

      currentStage = 'set breakpoint on real inspector target'
      const breakpoint = await backend.setBreakpoint({ path: 'app.js', line: 9 })
      assert.equal(breakpoint.ok, true, breakpoint.error)
      await writeFile(join(root, 'go'), 'go')

      currentStage = 'wait for paused'
      const paused = await waitFor(
        () => events.find((event) => event.kind === 'paused'),
        15_000,
        'Node breakpoint pause',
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
      assert.equal(frames.frames[0]?.path, 'app.js')
      assert.equal(frames.frames[0]?.line, 9)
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
        'Node target exit event',
      )
      assert.match(exited.reason, /exited|exit|disconnect/iu)

      // 目标跑完后会停在 “Waiting for the debugger to disconnect...” 等调试器断开。
      try {
        backend.dispose()
      } finally {
        backend = undefined
      }
      offEvents?.()
      offEvents = undefined
      const closed = await withTimeout(targetExited, 10_000, 'node target did not exit after dispose')
      assert.equal(closed.code, 0, `node target stderr:\n${stderr}`)
      assert.match(stdout, /node debug smoke 5/u)

      t.diagnostic(
        `provider=${resolved.providerId} kind=${resolved.kind}; paused app.js:9 method=add;` +
          ' variables a=2 b=3; evaluate a+b=5; stdout="node debug smoke 5"',
      )
    } catch (error) {
      const detail =
        `stage: ${currentStage}\n` +
        (target === undefined
          ? ''
          : `target pid=${String(target.pid)} exit=${String(target.exitCode)} signal=${String(target.signalCode)}\n`) +
        `--- target stdout ---\n${stdout}\n--- target stderr ---\n${stderr}\n`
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
        await withTimeout(targetExited ?? Promise.resolve(), 3_000, 'target cleanup wait').catch(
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
