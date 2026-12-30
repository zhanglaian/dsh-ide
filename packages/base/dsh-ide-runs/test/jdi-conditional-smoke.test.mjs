/**
 * **真实 JDI 条件 / 日志断点冒烟（env-gated）**。
 *
 * 真实链路：`JdiBackend.connect` → 真实 `JdiDebugTool`（内嵌 Java helper，JDK jdk.jdi）
 * → 真实 JDK 21 `java -agentlib:jdwp=...suspend=y` 目标。
 *
 * 覆盖：
 * 1. 条件断点：`i == 2` 只在 i=2 暂停，帧 / 变量 / 扩展求值器（比较运算）都走通；
 * 2. 原地更新为带条件的日志点（`i >= 3`，`i={i}, value={value}`）：命中输出 5 条、
 *    自动继续、不再暂停，最后目标退出；
 * 3. 条件求值异常：非 boolean 条件 → 可读 error 输出 + **暂停**（不静默误过）；
 *    未知变量 → 可读 error 输出 + 再次暂停；
 * 4. 日志模板求值异常：输出可读 error、日志点仍自动继续（不暂停）。
 *
 * 环境变量：
 * - `DSH_REAL_JDI=1`（必需）：未设置时整个测试 skip；
 * - `DSH_REAL_JAVA_HOME`（可选）：JDK home；未设置时依次尝试
 *   `$HOME/.dsh/toolchains/jdk-21/Contents/Home`、`$HOME/.dsh/toolchains/jdk-21`、`JAVA_HOME`；
 * - `DSH_REAL_JDI_TIMEOUT_MS`（可选）：测试超时，默认 120000。
 *
 * 跑法（仓库根目录，需先构建相关 `lib/`）：
 * ```bash
 * DSH_REAL_JDI=1 node --test packages/base/dsh-ide-runs/test/jdi-conditional-smoke.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_JDI === '1'
const TIMEOUT_MS = Number(process.env.DSH_REAL_JDI_TIMEOUT_MS ?? 120_000)

const DEMO_JAVA = `import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

public class CondDemo {
    public static void main(String[] args) throws Exception {
        Path go = Paths.get("go");
        while (!Files.exists(go)) {
            Thread.sleep(20);
        }
        for (int i = 0; i < 8; i++) {
            int value = i * 2;
            System.out.println("iter " + i + " value " + value);
        }
        System.out.println("done");
    }
}
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = predicate()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await sleep(20)
  }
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
  assert.ok(port > 0)
  return port
}

async function jdkOf() {
  const candidates = []
  const explicit = process.env.DSH_REAL_JAVA_HOME
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  if (home !== '') {
    candidates.push(path.join(home, '.dsh', 'toolchains', 'jdk-21', 'Contents', 'Home'))
    candidates.push(path.join(home, '.dsh', 'toolchains', 'jdk-21'))
  }
  const envHome = process.env.JAVA_HOME
  if (typeof envHome === 'string' && envHome.trim() !== '') candidates.push(envHome)
  const exe = process.platform === 'win32' ? '.exe' : ''
  for (const candidate of candidates) {
    const java = path.join(candidate, 'bin', `java${exe}`)
    const javac = path.join(candidate, 'bin', `javac${exe}`)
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

/** 最小可用的真实 subprocess 适配（同 lang-java 的真实 JDI 冒烟）。 */
function realSubprocess() {
  return {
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
}

/** 起一套真实目标 + 后端（go 文件由调用方在装好断点后创建）。 */
async function scenario(jdk) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-jdi-cond-'))
  const sourceFile = path.join(root, 'CondDemo.java')
  await writeFile(sourceFile, DEMO_JAVA)
  const compiled = spawnSync(jdk.javac, ['-g', '-d', root, sourceFile], { cwd: root, encoding: 'utf8' })
  assert.equal(compiled.status, 0, `javac failed: ${String(compiled.stdout ?? '')} ${String(compiled.stderr ?? '')}`)
  const lines = DEMO_JAVA.split('\n')
  const breakLine = lines.findIndex((line) => line.includes('System.out.println("iter ')) + 1
  assert.ok(breakLine > 0)

  const port = await freePort()
  let targetOutput = ''
  const target = spawn(
    jdk.java,
    [
      `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`,
      '-cp',
      root,
      'CondDemo',
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const exited = new Promise((resolve) => target.once('exit', (code, signal) => resolve({ code, signal })))
  target.stdout.setEncoding('utf8')
  target.stderr.setEncoding('utf8')
  target.stdout.on('data', (chunk) => {
    targetOutput += chunk
  })
  target.stderr.on('data', (chunk) => {
    targetOutput += chunk
  })
  await waitFor(
    () => targetOutput.includes('Listening for transport dt_socket') || target.exitCode !== null,
    20_000,
    'JVM JDWP listener',
  )
  assert.equal(target.exitCode, null, `JVM exited before listening:\n${targetOutput}`)

  const { JdiBackend } = await import('../lib/debug/jdi-backend.js')
  let backend
  try {
    backend = await JdiBackend.connect({
      ctx: { subprocess: realSubprocess() },
      root,
      port,
      java: jdk.java,
      modules: ['.'],
      log: (message) => {
        if (process.env.DSH_REAL_JDI_TRACE === '1') process.stdout.write(`[jdi] ${message}\n`)
      },
    })
  } catch (cause) {
    // 连接失败也要收掉目标 JVM，否则子进程句柄会让 node --test 一直不退出。
    target.kill('SIGKILL')
    await exited.catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    throw cause
  }
  const events = []
  backend.onEvent((event) => events.push(event))
  const cleanup = async () => {
    try {
      backend.dispose()
    } catch {
      // ignore
    }
    target.kill('SIGKILL')
    await exited.catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
  return { root, breakLine, backend, events, exited, cleanup }
}

test(
  '★ 真实 JDI：条件断点 / 日志点原生输出 / 条件与模板求值错误（真实 JDK + JDWP + JDI helper）',
  { skip: ENABLED ? false : 'set DSH_REAL_JDI=1 to run the real JDI conditional/logpoint smoke', timeout: TIMEOUT_MS + 30_000 },
  async (t) => {
    const jdk = await jdkOf()
    if (jdk === undefined) {
      t.skip('no JDK with bin/java + bin/javac found (set DSH_REAL_JAVA_HOME to a JDK 17+ home)')
      return
    }
    t.diagnostic(`jdk=${jdk.home}`)
    const source = { path: 'CondDemo.java' }

    try {
      // ── 场景 1：条件断点 → 原地更新为带条件的日志点 → 自动继续并退出 ──
      const first = await scenario(jdk)
      try {
        const malformed = await first.backend.setBreakpoint({
          ...source,
          line: first.breakLine,
          logMessage: 'broken {',
        })
        assert.equal(malformed.ok, false, '未闭合的日志模板要在安装时被拒绝')
        assert.match(malformed.error ?? '', /unclosed '\{' in log message/u)

        const installed = await first.backend.setBreakpoint({ ...source, line: first.breakLine, condition: 'i == 2' })
        assert.equal(installed.ok, true, `setBreakpoint failed: ${installed.error ?? ''}`)
        // suspend=y 的启动挂起由 JDI 桥保留到调试器明确 resume；先放行目标，再让它越过 go 门闩。
        const released = await first.backend.resume()
        assert.equal(released.ok, true, released.error)
        await writeFile(path.join(first.root, 'go'), 'go')
        await waitFor(
          () => first.events.find((event) => event.kind === 'paused'),
          20_000,
          'conditional breakpoint pause',
        )
        const frames = await first.backend.frames()
        assert.equal(frames.ok, true, frames.error)
        assert.equal(frames.frames[0].line, first.breakLine)
        assert.equal(frames.frames[0].path, 'CondDemo.java')
        const variables = await first.backend.variables(0)
        const byName = new Map(variables.variables.map((variable) => [variable.name, variable.value]))
        assert.equal(byName.get('i'), '2', '条件 i == 2 必须只在 i=2 命中')
        assert.equal(byName.get('value'), '4')
        const evaluated = await first.backend.evaluate(0, 'i == 2 && value > 3')
        assert.equal(evaluated.ok, true, evaluated.error)
        assert.deepEqual(evaluated.evaluation, { type: 'boolean', value: 'true' })

        // 暂停中原地更新为「i >= 3 时打印 i={i}, value={value}」的日志点。
        const updated = await first.backend.setBreakpoint({
          ...source,
          line: first.breakLine,
          condition: 'i >= 3',
          logMessage: 'i={i}, value={value}',
        })
        assert.equal(updated.ok, true, `update failed: ${updated.error ?? ''}`)
        first.events.length = 0
        const resumed = await first.backend.resume()
        assert.equal(resumed.ok, true, resumed.error)
        await waitFor(
          () => first.events.find((event) => event.kind === 'exit'),
          25_000,
          'target exit after logpoints',
        )
        assert.equal(
          first.events.filter((event) => event.kind === 'paused').length,
          0,
          '日志点不能暂停',
        )
        const outputs = first.events.filter((event) => event.kind === 'output')
        assert.deepEqual(
          outputs.map((event) => event.text),
          ['i=3, value=6', 'i=4, value=8', 'i=5, value=10', 'i=6, value=12', 'i=7, value=14'],
        )
        assert.ok(outputs.every((event) => event.category === 'log'))
      } finally {
        await first.cleanup()
      }

      // ── 场景 2：条件求值异常 → 可读 error + 暂停；日志模板异常 → 可读 error + 继续 ──
      const second = await scenario(jdk)
      try {
        const installed = await second.backend.setBreakpoint({
          ...source,
          line: second.breakLine,
          condition: 'i',
        })
        assert.equal(installed.ok, true, `setBreakpoint failed: ${installed.error ?? ''}`)
        const released = await second.backend.resume()
        assert.equal(released.ok, true, released.error)
        await writeFile(path.join(second.root, 'go'), 'go')
        await waitFor(
          () => second.events.find((event) => event.kind === 'paused'),
          20_000,
          'pause on non-boolean condition error',
        )
        const nonBoolean = second.events.find(
          (event) => event.kind === 'output' && event.category === 'error',
        )
        assert.ok(nonBoolean, '条件异常必须写可读 error 输出')
        assert.match(nonBoolean.text, /condition must evaluate to boolean, got int 0/u)
        assert.equal(second.events[second.events.length - 1].kind, 'paused', '条件异常时必须暂停（不静默误过）')

        // 改成未知变量条件：下一次命中同样要「输出 error + 暂停」。
        const unknown = await second.backend.setBreakpoint({
          ...source,
          line: second.breakLine,
          condition: 'missing > 0',
        })
        assert.equal(unknown.ok, true, unknown.error)
        second.events.length = 0
        assert.equal((await second.backend.resume()).ok, true)
        await waitFor(
          () => second.events.find((event) => event.kind === 'paused'),
          20_000,
          'pause on unknown-variable condition error',
        )
        const unknownError = second.events.find(
          (event) => event.kind === 'output' && event.category === 'error',
        )
        assert.ok(unknownError, '未知变量条件必须写可读 error 输出')
        assert.match(unknownError.text, /condition error: unknown variable: missing/u)
        assert.equal(second.events[second.events.length - 1].kind, 'paused')

        // 改成坏模板的日志点：输出 error，但自动继续、不再暂停，直至退出。
        const badLog = await second.backend.setBreakpoint({
          ...source,
          line: second.breakLine,
          logMessage: 'missing={nope}',
        })
        assert.equal(badLog.ok, true, badLog.error)
        second.events.length = 0
        assert.equal((await second.backend.resume()).ok, true)
        await waitFor(
          () => second.events.find((event) => event.kind === 'exit'),
          25_000,
          'target exit after bad log templates',
        )
        assert.equal(second.events.filter((event) => event.kind === 'paused').length, 0, '日志点不暂停')
        const templateErrors = second.events.filter(
          (event) => event.kind === 'output' && event.category === 'error',
        )
        // 当前停着的是 i=1（命中点已越过），继续后还剩 i=2..7 六次命中。
        assert.ok(templateErrors.length >= 6, `应给每次命中写一条 error（实际 ${String(templateErrors.length)} 条）`)
        assert.ok(templateErrors.every((event) => /log message error: unknown variable: nope/u.test(event.text)))
      } finally {
        await second.cleanup()
      }

      // ── 场景 3：命中次数断点（第 2 次暂停 → 原地更新为每 3 次命中的日志点） ──
      const third = await scenario(jdk)
      try {
        for (const bad of ['0', '-1', 'abc', '% 0', '>= 1.5', '>= nope']) {
          const rejected = await third.backend.setBreakpoint({
            ...source,
            line: third.breakLine,
            hitCondition: bad,
          })
          assert.equal(rejected.ok, false, `非法命中次数必须被拒绝: ${bad}`)
          assert.match(rejected.error ?? '', /invalid hit condition/u)
        }

        const installed = await third.backend.setBreakpoint({
          ...source,
          line: third.breakLine,
          hitCondition: '== 2',
        })
        assert.equal(installed.ok, true, `set hitCondition failed: ${installed.error ?? ''}`)
        const released = await third.backend.resume()
        assert.equal(released.ok, true, released.error)
        await writeFile(path.join(third.root, 'go'), 'go')
        await waitFor(
          () => third.events.find((event) => event.kind === 'paused'),
          20_000,
          'hit condition pause on second hit',
        )
        const frames = await third.backend.frames()
        assert.equal(frames.ok, true, frames.error)
        const variables = await third.backend.variables(0)
        const i = variables.variables.find((variable) => variable.name === 'i')?.value
        assert.equal(i, '1', '== 2 必须在第 2 次命中（i=1）暂停')

        // 暂停中替换为「每 3 次命中打印日志并继续」：计数必须从 1 重来。
        const updated = await third.backend.setBreakpoint({
          ...source,
          line: third.breakLine,
          hitCondition: '% 3',
          logMessage: 'hit i={i}',
        })
        assert.equal(updated.ok, true, `update hitCondition failed: ${updated.error ?? ''}`)
        third.events.length = 0
        assert.equal((await third.backend.resume()).ok, true)
        await waitFor(
          () => third.events.find((event) => event.kind === 'exit'),
          25_000,
          'target exit after hit-count logpoints',
        )
        assert.equal(third.events.filter((event) => event.kind === 'paused').length, 0, '命中次数日志点不能暂停')
        const outputs = third.events.filter((event) => event.kind === 'output')
        assert.deepEqual(
          outputs.map((event) => event.text),
          ['hit i=4', 'hit i=7'],
          '剩余 i=2..7 中第 3 / 6 次命中才输出日志',
        )
        assert.ok(outputs.every((event) => event.category === 'log'))
      } finally {
        await third.cleanup()
      }
    } catch (cause) {
      t.diagnostic(String(cause instanceof Error ? cause.stack ?? cause.message : cause))
      throw cause
    }
  },
)

test(
  '★ 真实 JDI：suspend=y 的启动挂起保持到调试器放行，attach 后再装断点仍命中 main',
  { skip: ENABLED ? false : 'set DSH_REAL_JDI=1 to run the real JDI startup-suspend smoke', timeout: TIMEOUT_MS + 30_000 },
  async (t) => {
    const jdk = await jdkOf()
    if (jdk === undefined) {
      t.skip('no JDK with bin/java + bin/javac found (set DSH_REAL_JAVA_HOME to a JDK 17+ home)')
      return
    }
    const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-jdi-startup-suspend-'))
    const source = [
      'public class MainBreak {',
      '    public static void main(String[] args) {',
      '        int x = 1;',
      '        System.out.println("value " + x);',
      '    }',
      '}',
      '',
    ].join('\n')
    const sourceFile = path.join(root, 'MainBreak.java')
    await writeFile(sourceFile, source)
    const compiled = spawnSync(jdk.javac, ['-g', '-d', root, sourceFile], { cwd: root, encoding: 'utf8' })
    assert.equal(compiled.status, 0, `javac failed: ${String(compiled.stdout ?? '')} ${String(compiled.stderr ?? '')}`)
    const breakLine = 4

    const port = await freePort()
    let output = ''
    const target = spawn(
      jdk.java,
      [
        `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`,
        '-cp',
        root,
        'MainBreak',
      ],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const exited = new Promise((resolve) => target.once('exit', (code, signal) => resolve({ code, signal })))
    target.stdout.setEncoding('utf8')
    target.stderr.setEncoding('utf8')
    target.stdout.on('data', (chunk) => {
      output += chunk
    })
    target.stderr.on('data', (chunk) => {
      output += chunk
    })

    let backend
    try {
      await waitFor(
        () => output.includes('Listening for transport dt_socket') || target.exitCode !== null,
        20_000,
        'JVM JDWP listener',
      )
      assert.equal(target.exitCode, null, `JVM exited before attach:\n${output}`)

      const { JdiBackend } = await import('../lib/debug/jdi-backend.js')
      backend = await JdiBackend.connect({
        ctx: { subprocess: realSubprocess() },
        root,
        port,
        java: jdk.java,
        modules: ['.'],
      })
      const events = []
      backend.onEvent((event) => events.push(event))

      // 给桥的事件线程足够时间处理 attach 产生的启动事件。suspend=y 的目标必须仍然停着，
      // 等宿主装好断点后由 resume/CONT 明确放行；不能由 VMStart 事件自动 resume。
      await sleep(400)
      assert.equal(
        target.exitCode,
        null,
        'JVM 必须在调试器明确放行前保持启动挂起（attach 后 400ms 不应已执行完 main）',
      )

      const installed = await backend.setBreakpoint({ path: 'MainBreak.java', line: breakLine })
      assert.equal(installed.ok, true, installed.error)
      const resumed = await backend.resume()
      assert.equal(resumed.ok, true, resumed.error)
      await waitFor(
        () => events.find((event) => event.kind === 'paused') ?? events.find((event) => event.kind === 'exit'),
        15_000,
        'breakpoint pause or target exit',
      )
      const paused = events.find((event) => event.kind === 'paused')
      assert.ok(paused, '放行后必须命中 main 中的断点，不能直接跑完退出')
      assert.equal(paused.reason, 'breakpoint')
      const frames = await backend.frames()
      assert.equal(frames.ok, true, frames.error)
      assert.equal(frames.frames[0].line, breakLine)
      assert.equal(frames.frames[0].method, 'main')
      assert.equal((await backend.resume()).ok, true)
      await waitFor(() => events.find((event) => event.kind === 'exit'), 15_000, 'target exit after resume')
      assert.match(output, /value 1/u)
    } finally {
      try {
        backend?.dispose()
      } catch {
        // ignore
      }
      target.kill('SIGKILL')
      await exited.catch(() => undefined)
      await rm(root, { recursive: true, force: true })
    }
  },
)
