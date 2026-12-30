/**
 * **真实 Java JDI 调试只读链路（env-gated）**：`ide_debug_state` → 真实
 * `RunsService.debugState` → 真实 `DebugSession` → 真实 `JdiBackend`
 * （`JdiSession` / `JdiDebugTool`）→ 真实 JDK 21 `java -agentlib:jdwp=...suspend=y`
 * 目标。
 *
 * 覆盖：
 * - 无调试会话：真实 `RunsService.debugState` 返回 detached，`ide_debug_state`
 *   输出 `ok:true, phase:'detached'` 而不是错误；
 * - 真实断点（经 `RunsService.debugToggleBreakpoint` 安装）→ `debugContinue` 放行 →
 *   目标命中 `Hello.java:12`：`ide_debug_state` 返回 `paused`、applied 断点、
 *   `main` 线程、栈帧（Hello.main @ 12）、局部变量 `x=1`、暂停位置；
 * - 恢复后目标退出并打印 `hello 3`：`ide_debug_state` 返回 `exited` 空栈/空变量，
 *   断点记录保留。
 *
 * 只使用只读工具 `ide_debug_state`；不注册 D3 调试控制工具。断点安装/恢复只是
 * 测试宿主侧（已有 `RunsService` UI 方法）用于把真实 JVM 停在断点上，不经 Agent 工具。
 *
 * ## 环境变量
 * - `DSH_REAL_JDI=1` 必需（否则 skip，不假报通过）；
 * - `DSH_REAL_JAVA_HOME` 可选：JDK home；未设置时依次尝试
 *   `$HOME/.dsh/dshIDE/runtimes/jdk/21.0.13.1+2/Contents/Home`、
 *   `$HOME/.dsh/toolchains/jdk-21/Contents/Home`、`$HOME/.dsh/toolchains/jdk-21`、`JAVA_HOME`；
 * - `DSH_REAL_JDI_TIMEOUT_MS` 可选：测试超时，默认 120000。
 *
 * 跑法（仓库根目录，先编译 runs host：`cd packages/base/dsh-ide-runs && npx tsc -p tsconfig.json`）：
 * ```bash
 * DSH_REAL_JDI=1 \
 * DSH_REAL_JAVA_HOME="$HOME/.dsh/dshIDE/runtimes/jdk/21.0.13.1+2/Contents/Home" \
 * node --test packages/base/dsh-ide-runs/test/real-java-debug-state.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_JDI === '1'
const TIMEOUT_MS = Number(process.env.DSH_REAL_JDI_TIMEOUT_MS ?? 120_000)

const HELLO_JAVA = `import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

public class Hello {
    public static void main(String[] args) throws Exception {
        Path go = Paths.get("go");
        while (!Files.exists(go)) {
            Thread.sleep(20);
        }
        int x = 1;
        int y = x + 2;
        System.out.println("hello " + y);
    }
}
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  for (;;) {
    const value = await predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await sleep(25)
  }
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

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** 找一个同时带 java / javac 的 JDK home（配置候选 → 受管布局 → JAVA_HOME）。 */
async function findJdk() {
  const candidates = []
  const explicit = process.env.DSH_REAL_JAVA_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  if (home !== '') {
    candidates.push(join(home, '.dsh', 'dshIDE', 'runtimes', 'jdk', '21.0.13.1+2', 'Contents', 'Home'))
    candidates.push(join(home, '.dsh', 'toolchains', 'jdk-21', 'Contents', 'Home'))
    candidates.push(join(home, '.dsh', 'toolchains', 'jdk-21'))
  }
  const envHome = process.env.JAVA_HOME
  if (typeof envHome === 'string' && envHome.trim() !== '') candidates.push(envHome)
  const exe = process.platform === 'win32' ? '.exe' : ''
  for (const candidate of candidates) {
    const java = join(candidate, 'bin', `java${exe}`)
    const javac = join(candidate, 'bin', `javac${exe}`)
    if ((await exists(java)) && (await exists(javac))) return { home: candidate, java, javac }
  }
  return undefined
}

/**
 * 测试用的真 spawn `ctx.subprocess`（与 `real-v2-jdi.test.mjs` 同形；生产代码不经过
 * 这里，只是没有 Cordis 宿主时给 `JdiSession` 的最小契约适配）。
 */
function realSubprocess() {
  const subprocess = {
    spawn(options) {
      const { argv } = options
      const child = spawn(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString()
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
      })
      const done = new Promise((resolve) => {
        child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))
      })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        done,
        terminate() {
          child.kill('SIGTERM')
        },
        async waitForExit() {
          await done
          return true
        },
        collected: {
          stdout: {
            readFrom(offset) {
              const text = stdout.slice(offset)
              return { text, nextOffset: stdout.length, lossy: false }
            },
          },
          stderr: {
            readFrom(offset) {
              const text = stderr.slice(offset)
              return { text, nextOffset: stderr.length, lossy: false }
            },
          },
        },
      }
    },
  }
  return { subprocess }
}

function captureTools() {
  const tools = new Map()
  const cleanups = []
  const ctx = {
    get() {
      return undefined
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
  }
  return {
    ctx,
    tool(name) {
      const tool = tools.get(name)
      assert.ok(tool, `missing tool ${name}`)
      return tool
    },
    cleanup() {
      for (const dispose of cleanups.splice(0)) dispose()
    },
  }
}

function fakeExec(sessionId, cwd) {
  return {
    callId: 'call-real-jdi',
    name: 'test',
    arguments: {},
    agent: { session: { header: { id: sessionId, cwd } } },
    signal: new AbortController().signal,
    deferContext() {},
    concludeTurn() {},
  }
}

test(
  '★ 真实 Java JDI 只读调试：ide_debug_state → 真实 RunsService.debugState / DebugSession / JdiBackend → 真 JDK21 JDWP 断点暂停（线程/栈帧/变量/x=1）→ 退出',
  {
    skip: ENABLED ? false : 'set DSH_REAL_JDI=1 to run the real Java JDI read-only debug-state acceptance',
    timeout: TIMEOUT_MS + 30_000,
  },
  async (t) => {
    const jdk = await findJdk()
    if (jdk === undefined) {
      t.skip('no JDK with bin/java + bin/javac found (set DSH_REAL_JAVA_HOME to a JDK 17+ home)')
      return
    }
    t.diagnostic(`jdk=${jdk.home}`)

    const { RunsService } = await import('../lib/service.js')
    const { DebugSession } = await import('../lib/debug/session.js')
    const { JdiBackend } = await import('../lib/debug/jdi-backend.js')
    const { registerDebugTools } = await import('../lib/tools/debug.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-runs-real-jdi-state-'))
    const logs = []
    let captured
    let handle
    let backend
    let session
    let target
    let targetExited
    let targetError
    let jvmOutput = ''
    let currentStage = 'setup'
    try {
      await writeFile(join(root, 'Hello.java'), HELLO_JAVA)

      currentStage = 'javac -g Hello.java'
      const compiled = spawnSync(jdk.javac, ['-g', '-d', root, join(root, 'Hello.java')], {
        cwd: root,
        encoding: 'utf8',
      })
      assert.equal(
        compiled.status,
        0,
        `javac failed: ${String(compiled.error ?? '')}\n${compiled.stdout ?? ''}\n${compiled.stderr ?? ''}`,
      )

      // 最小宿主状态：只用真实 RunsService 原型方法 + 真实 DebugSession。
      // debugSessions 先为空 → 可验证真实 detached 快照。
      const host = {
        debugBreakpoints: new Map(),
        debugMuted: new Map([[root, false]]),
        debugSessions: new Map(),
        debugAttaching: new Map(),
        log: {
          info(message) {
            logs.push(message)
          },
          warn(message) {
            logs.push(message)
          },
          debug(message) {
            logs.push(message)
          },
        },
        debugStateFor: RunsService.prototype.debugStateFor,
        liveDebugSession: RunsService.prototype.liveDebugSession,
        breakpointsOf: RunsService.prototype.breakpointsOf,
        debugToggleBreakpoint: RunsService.prototype.debugToggleBreakpoint,
        debugContinue: RunsService.prototype.debugContinue,
        ensureDebugSession: RunsService.prototype.ensureDebugSession,
      }
      const scope = { sessionId: 'real-jdi-session', workspaceRoot: root }
      captured = captureTools()
      handle = registerDebugTools(captured.ctx, {
        debugState: (workspaceScope) => RunsService.prototype.debugState.call(host, workspaceScope),
      })
      const exec = fakeExec('real-jdi-session', root)
      const tool = captured.tool('ide_debug_state')

      currentStage = 'detached snapshot before any debug session'
      const detached = await tool.execute({}, exec)
      assert.equal(detached.ok, true, JSON.stringify(detached))
      assert.equal(detached.phase, 'detached')
      assert.deepEqual(detached.breakpoints, [])
      assert.deepEqual(detached.threads, [])
      assert.deepEqual(detached.frames, [])
      assert.deepEqual(detached.variables, [])
      assert.equal(detached.truncated, false)
      assert.match(tool.output.render({}, detached)[0].text, /Debug state: detached/u)

      const port = await freePort()
      currentStage = 'spawn real JDK21 JVM with JDWP suspend=y'
      target = spawn(
        jdk.java,
        [
          `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`,
          '-cp',
          root,
          'Hello',
        ],
        { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      targetError = undefined
      target.on('error', (error) => {
        targetError = error
      })
      target.stdout.setEncoding('utf8')
      target.stderr.setEncoding('utf8')
      target.stdout.on('data', (chunk) => {
        jvmOutput += chunk
      })
      target.stderr.on('data', (chunk) => {
        jvmOutput += chunk
      })
      targetExited = childExited(target)
      assert.equal(targetError, undefined, `java target failed to spawn: ${String(targetError)}`)
      const listening = await waitFor(
        () => {
          if (jvmOutput.includes('Listening for transport dt_socket')) return 'listening'
          if (target.exitCode !== null || targetError !== undefined) return 'exited'
          return false
        },
        20_000,
        'JVM JDWP listener',
      )
      assert.equal(listening, 'listening', `JVM exited before listening:\n${jvmOutput}`)

      currentStage = 'JdiBackend.connect (real JDI bridge + real JVM)'
      backend = await JdiBackend.connect({
        ctx: { subprocess: realSubprocess().subprocess },
        root,
        port,
        java: jdk.java,
        modules: [],
      })
      assert.equal(backend.constructor?.name, 'JdiBackend')
      session = new DebugSession(backend, (message) => logs.push(message))
      host.debugSessions.set(root, session)

      currentStage = 'install breakpoint through existing RunsService.debugToggleBreakpoint'
      const withBreakpoint = await RunsService.prototype.debugToggleBreakpoint.call(
        host,
        scope,
        'Hello.java',
        12,
      )
      const breakpoint = withBreakpoint.breakpoints.find((entry) => entry.path === 'Hello.java')
      assert.ok(breakpoint, JSON.stringify(withBreakpoint.breakpoints))
      assert.equal(breakpoint.line, 12)
      assert.equal(breakpoint.applied, true, JSON.stringify(breakpoint))

      currentStage = 'resume and release go latch'
      await RunsService.prototype.debugContinue.call(host, scope)
      await writeFile(join(root, 'go'), 'go')

      currentStage = 'wait for real JDI breakpoint pause via ide_debug_state'
      const paused = await waitFor(
        async () => {
          const value = await tool.execute({}, exec)
          assert.equal(value.ok, true, JSON.stringify(value))
          return value.phase === 'paused' ? value : undefined
        },
        20_000,
        'paused snapshot from ide_debug_state',
      )
      assert.equal(paused.phase, 'paused')
      assert.equal(paused.truncated, false)
      assert.equal(paused.muted, false)
      assert.equal(paused.frameIndex, 0)
      assert.deepEqual(paused.breakpoints, [{ path: 'Hello.java', line: 12, applied: true }])
      assert.deepEqual(paused.pause, { reason: 'breakpoint', path: 'Hello.java', line: 12 })
      assert.ok(
        paused.threads.some((thread) => thread.name === 'main'),
        JSON.stringify(paused.threads),
      )
      const top = paused.frames[0]
      assert.ok(top, 'paused snapshot must include a top frame')
      assert.equal(top.index, 0)
      assert.equal(top.path, 'Hello.java')
      assert.equal(top.line, 12)
      assert.equal(top.method, 'main')
      assert.equal(top.className, 'Hello')
      const x = paused.variables.find((variable) => variable.name === 'x')
      assert.ok(x, `missing local variable x: ${JSON.stringify(paused.variables)}`)
      assert.equal(x.value, '1')
      assert.equal(x.type, 'int')
      assert.ok(Array.isArray(paused.output))
      const pausedText = tool.output.render({}, paused)[0].text
      assert.match(pausedText, /Debug state: paused/u)
      assert.match(pausedText, /Pause: Hello\.java:12/u)
      assert.match(pausedText, /x: int = 1/u)
      t.diagnostic(
        `paused via ide_debug_state: phase=${paused.phase} frames=${String(paused.frames.length)} ` +
          `threads=${String(paused.threads.length)} variables=${paused.variables.map((v) => `${v.name}=${v.value}`).join(',')}`,
      )

      currentStage = 'resume to exit'
      await RunsService.prototype.debugContinue.call(host, scope)
      const exited = await waitFor(
        () => {
          const snapshot = session.snapshot()
          return snapshot.phase === 'exited' ? snapshot : undefined
        },
        15_000,
        'DebugSession exited event',
      )
      assert.match(exited.message ?? '', /exited|exit|terminated/iu)
      const closed = await withTimeout(targetExited, 15_000, 'JVM did not exit after resume')
      assert.equal(closed.code, 0, `JVM output:\n${jvmOutput}`)
      assert.match(jvmOutput, /hello 3/u)

      currentStage = 'exited snapshot via ide_debug_state'
      const afterExit = await tool.execute({}, exec)
      assert.equal(afterExit.ok, true, JSON.stringify(afterExit))
      assert.equal(afterExit.phase, 'exited')
      assert.deepEqual(afterExit.threads, [])
      assert.deepEqual(afterExit.frames, [])
      assert.deepEqual(afterExit.variables, [])
      assert.deepEqual(afterExit.breakpoints, [{ path: 'Hello.java', line: 12, applied: true }])
      t.diagnostic(
        `exited: phase=${afterExit.phase}; JVM printed "hello 3"; breakpoint record kept=${String(afterExit.breakpoints.length)}`,
      )
    } catch (error) {
      const detail =
        `stage: ${currentStage}\n` +
        (target === undefined
          ? ''
          : `target pid=${String(target.pid)} exit=${String(target.exitCode)} signal=${String(target.signalCode)}\n`) +
        `--- JVM output ---\n${jvmOutput}\n--- host logs (tail) ---\n${logs.slice(-20).join('\n')}\n`
      throw new Error(`${detail}${error?.message ?? String(error)}`, { cause: error })
    } finally {
      try {
        handle?.dispose()
      } catch {
        // 清理尽力而为，不掩盖测试失败。
      }
      try {
        captured?.cleanup()
      } catch {
        // 清理尽力而为。
      }
      try {
        session?.dispose()
      } catch {
        // 清理尽力而为。
      }
      try {
        backend?.dispose()
      } catch {
        // 清理尽力而为。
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
      await rm(root, { recursive: true, force: true })
    }
  },
)
