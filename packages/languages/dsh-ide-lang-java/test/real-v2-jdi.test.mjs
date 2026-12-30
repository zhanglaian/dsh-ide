/**
 * **Language Platform v2 真实 Java JDI 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerJavaV2({ debugBackend })` →
 * `java#jdi` → `resolveDebugExecution` → 真实 `JdiBackend`（runs 的
 * `JdiBackend.connect`，经真实 `java --add-modules jdk.jdi` 桥进程）→ 真实 JDK 21
 * `java -agentlib:jdwp=...suspend=y...` 目标 → 断点暂停 / 线程 / 调用栈 / 变量 /
 * 求值 / 恢复 / 退出。
 *
 * ## debugBackend 注入来自哪里
 *
 * 生产接线：`runs/src/service.ts` 以 Cordis 服务 `devtoolsJvmDebugBackend` 提供
 * `createJavaDebugBackendFactory(javaDebugDeps)`（`javaDebugDeps.connect =
 * JdiBackend.connect`，`runtimeFor` 走工作区工具链）；`lang-java` 入口从 scope 取到
 * 后传给 `registerJavaV2({ debugBackend })`。runs 的 `index.js` 不导出 debug 工厂，
 * 因此本测试直接从已构建的 `runs/lib/debug/java-backend.js` / `jdi-backend.js` 取出
 * **同一份** `createJavaDebugBackendFactory` + `JdiBackend.connect` 组合成工厂，只把
 * `runtimeFor` 换成测试发现的 JDK（不经工作区工具链设置）；`ctx.subprocess` 是测试
 * 本地的真 spawn 适配（与 runs 的 `runDevCommand` / `JdiSession` 消费的最小契约同形）。
 * 没有把 `JdiBackend` 或 `createJavaDebugBackendFactory` 换成假实现。
 *
 * ## 时序（真实 JDI 行为与测试门闩）
 *
 * JDI 桥现在会保留 `suspend=y` 的 VMStart 启动挂起，直到调试器明确 `resume`；
 * 因此测试可以在目标跑起 main 之前从容安装断点，再 `resume` 并创建 `go` 文件。
 * `Hello.main` 仍保留 go 文件门闩，确保断点行之前有稳定可命中的窗口。
 *
 * 覆盖分层：
 * 1. 解析：manifest 对账通过；`java + process` 选中 `java#jdi`；
 *    `resolveDebugExecution` 返回 `{ ok: true, kind: 'backend' }`；
 * 2. 进程启动：真实 JDK `javac -g` 编译 + `java` 带 JDWP `suspend=y` 启动；JDI 桥
 *    由真实 `JdiSession.connect` 编译/启动并 attach；
 * 3. 后端连接：真实 `JdiBackend`（`threads()` 拿到 main）；
 * 4. 完整会话动作：断点命中 / frames / variables / evaluate / resume / exit。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_JDI=1`（必需）：未设置时整个测试 skip；
 * - `DSH_REAL_JAVA_HOME`（可选）：JDK home；未设置时依次尝试
 *   `$HOME/.dsh/toolchains/jdk-21/Contents/Home`、`$HOME/.dsh/toolchains/jdk-21`、
 *   `JAVA_HOME`；候选需同时有 `bin/java` 与 `bin/javac`；
 * - `DSH_REAL_JDI_TIMEOUT_MS`（可选）：测试超时，默认 120000。
 *
 * 跑法（仓库根目录，需先构建相关 `lib/`）：
 *
 * ```bash
 * DSH_REAL_JDI=1 node --test packages/languages/dsh-ide-lang-java/test/real-v2-jdi.test.mjs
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

/** 找一个空闲回环端口（关闭后交给 JDWP 监听）。 */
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

/** 找一个同时带 java / javac 的 JDK home（配置候选 → 本机工具链布局 → JAVA_HOME）。 */
async function jdkOf() {
  const candidates = []
  const explicit = process.env.DSH_REAL_JAVA_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  if (home !== '') {
    candidates.push(join(home, '.dsh', 'toolchains', 'jdk-21', 'Contents', 'Home'))
    candidates.push(join(home, '.dsh', 'toolchains', 'jdk-21'))
  }
  const envHome = process.env.JAVA_HOME
  if (typeof envHome === 'string' && envHome.trim() !== '') candidates.push(envHome)
  const exe = process.platform === 'win32' ? '.exe' : ''
  for (const candidate of candidates) {
    const java = join(candidate, 'bin', `java${exe}`)
    const javac = join(candidate, 'bin', `javac${exe}`)
    try {
      await access(java)
      await access(javac)
      return { home: candidate, java, javac }
    } catch {
      // 试下一个候选。
    }
  }
  return undefined
}

/**
 * 测试用的真 spawn `ctx.subprocess`（与 runs 测试里的最小契约适配同形；生产代码
 * 不经过这里 —— 它只是测试没有 Cordis/Dsh 宿主时给 `runDevCommand` / `JdiSession`
 * 的 `ctx.subprocess.spawn` 形状）。
 */
function realSubprocess() {
  const spawns = []
  const subprocess = {
    spawn(options) {
      const { argv } = options
      spawns.push([...argv])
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
  return { subprocess, spawns }
}

test(
  '★ 真实 Java JDI v2 冒烟：registerJavaV2 注入真实 JDI 工厂；resolveDebugExecution 返回真实 JdiBackend；真 JDK21 JDWP suspend=y 断点/栈/变量/求值/恢复/退出',
  {
    skip: ENABLED ? false : 'set DSH_REAL_JDI=1 to run the real Java JDI v2 smoke',
    timeout: TIMEOUT_MS + 30_000,
  },
  async (t) => {
    const jdk = await jdkOf()
    if (jdk === undefined) {
      t.skip(
        'no JDK with bin/java + bin/javac found (set DSH_REAL_JAVA_HOME to a JDK 17+ home)',
      )
      return
    }
    t.diagnostic(`jdk=${jdk.home}`)

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { resolveDebugExecution } = await import(
      '../../../base/dsh-ide-languages/lib/host/debug-backend.js'
    )
    const { registerJavaV2 } = await import('../lib/v2/register.js')
    const { JdiBackend } = await import('../../../base/dsh-ide-runs/lib/debug/jdi-backend.js')
    const { createJavaDebugBackendFactory } = await import(
      '../../../base/dsh-ide-runs/lib/debug/java-backend.js'
    )

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-jdi-'))
    let platform
    let registration
    let target
    let targetExited
    let targetError
    let backend
    let offEvents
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

      const port = await freePort()

      currentStage = 'real ctx.subprocess / JDI factory (same createJavaDebugBackendFactory + JdiBackend.connect as runs)'
      const jvmContext = { subprocess: realSubprocess().subprocess }
      const debugBackend = createJavaDebugBackendFactory({
        connect: (options) => JdiBackend.connect({ ...options, ctx: jvmContext }),
        runtimeFor: async () => jdk.java,
      })

      platform = new LanguagePlatform()
      registration = registerJavaV2(platform, { debugBackend })

      currentStage = 'manifest reconcile / adapter selection'
      const reconcile = platform.reconcile('java')
      assert.equal(reconcile.ok, true, JSON.stringify(reconcile.issues))
      const selected = platform.selectDebugAdapter('java', 'process')
      assert.equal(selected.kind, 'selected')
      assert.equal(selected.provider.id, 'java#jdi')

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

      const scenario = {
        id: 'java-smoke',
        label: 'Java JDI smoke',
        languageId: 'java',
        targetKind: 'process',
        request: {
          kind: 'attach',
          args: [
            `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`,
          ],
          cwd: root,
        },
        target: { kind: 'process', cwd: root },
      }

      currentStage = 'resolveDebugExecution'
      const resolved = await resolveDebugExecution(platform, { root, scenario })
      assert.equal(resolved.ok, true, resolved.ok ? '' : JSON.stringify(resolved.failure))
      assert.equal(resolved.providerId, 'java#jdi')
      assert.equal(resolved.kind, 'backend')
      backend = resolved.backend
      assert.equal(
        backend.constructor?.name,
        'JdiBackend',
        'resolveDebugExecution must hand back the real JdiBackend, not a fake handle',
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
      t.diagnostic(`JDI backend attached: target pid=${String(target.pid)} jdwp port=${port}`)

      currentStage = 'set breakpoint on real JVM via real JDI bridge'
      // 目标停在 go 文件门闩循环里（文件头「时序」）；先装断点再放行。
      const breakpoint = await backend.setBreakpoint({ path: 'Hello.java', line: 12 })
      assert.equal(breakpoint.ok, true, breakpoint.error)
      const released = await backend.resume()
      assert.equal(released.ok, true, released.error)
      await writeFile(join(root, 'go'), 'go')

      currentStage = 'wait for paused'
      const paused = await waitFor(
        () => events.find((event) => event.kind === 'paused'),
        15_000,
        'JDI breakpoint pause',
      )
      assert.equal(paused.reason, 'breakpoint')

      currentStage = 'inspect paused target'
      const threads = await backend.threads()
      assert.equal(threads.ok, true, threads.error)
      assert.ok(
        threads.threads.some((thread) => thread.name === 'main'),
        JSON.stringify(threads.threads),
      )

      const frames = await backend.frames()
      assert.equal(frames.ok, true, frames.error)
      assert.equal(frames.frames[0]?.path, 'Hello.java')
      assert.equal(frames.frames[0]?.line, 12)
      assert.equal(frames.frames[0]?.method, 'main')

      const variables = await backend.variables(0)
      assert.equal(variables.ok, true, variables.error)
      const byName = new Map(variables.variables.map((variable) => [variable.name, variable]))
      assert.equal(byName.get('x')?.value, '1', JSON.stringify(variables.variables))

      // JDI 桥的求值器只覆盖变量名 / 字段 / 数组下标 / 字面量（不是完整 Java 表达式）。
      const evaluated = await backend.evaluate(0, 'x')
      assert.equal(evaluated.ok, true, evaluated.error)
      assert.equal(evaluated.evaluation?.value, '1')

      currentStage = 'resume and JVM exit'
      const resumed = await backend.resume()
      assert.equal(resumed.ok, true, resumed.error)
      const exited = await waitFor(
        () => events.find((event) => event.kind === 'exit'),
        15_000,
        'JVM exit event',
      )
      assert.match(exited.reason, /exited|exit|terminated/iu)

      const closed = await withTimeout(targetExited, 15_000, 'JVM did not exit after resume')
      assert.equal(closed.code, 0, `JVM output:\n${jvmOutput}`)
      assert.match(jvmOutput, /hello 3/u)

      t.diagnostic(
        `provider=${resolved.providerId} kind=${resolved.kind}; paused Hello.java:12 method=main;` +
          ' variables x=1; evaluate x=1; JVM printed "hello 3"; exit=' +
          exited.reason,
      )
    } catch (error) {
      const detail =
        `stage: ${currentStage}\n` +
        (target === undefined
          ? ''
          : `target pid=${String(target.pid)} exit=${String(target.exitCode)} signal=${String(target.signalCode)}\n`) +
        `--- JVM output ---\n${jvmOutput}\n`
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
        registration?.()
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
