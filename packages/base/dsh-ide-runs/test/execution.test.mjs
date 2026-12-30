/**
 * Language Platform v2 —— 执行底座端口测试（W4）。
 *
 * 依赖编译后的 `../lib/execution/port.js` 与 `../lib/execution/plugin.js`。
 * 覆盖：exec（stdin/env/cwd/非零退出/stderr/超时/取消/截断/spawn 失败）、
 * start（流式 stdout/stderr、write/close、cancel、超时 SIGKILL、spawn 失败不 hang）、
 * 并发多个、Cordis 插件 provide mock 与 runs 入口挂载守卫。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createExecutionPort } from '../lib/execution/port.js'
import { ExecutionPlugin } from '../lib/execution/plugin.js'

const NODE = process.execPath
const PROVIDER = 'test-pack#exec'

/** 简单等待。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 给 promise 加超时，避免测试挂死。 */
function withDeadline(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** 进程是否仍存活（EPERM 也视为存活）。 */
function processAlive(pid) {
  if (pid === undefined || pid === null) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** 等进程退出（最多 ms）。 */
async function waitForExit(pid, ms = 3000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await sleep(20)
  }
  return !processAlive(pid)
}

/** 唯一标记文件路径。 */
function markerPath() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-exec-marker-'))
  return { path: join(dir, 'ran'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

// ───────────────────────────── exec ─────────────────────────────

test('exec: stdout / env / cwd / stdin', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const dir = mkdtempSync(join(tmpdir(), 'dsh-exec-cwd-'))
  try {
    const echo = await port.exec({
      providerId: PROVIDER,
      command: NODE,
      args: ['-e', 'process.stdout.write(process.argv[1] ?? "")', 'hello-argv'],
    })
    assert.equal(echo.exitCode, 0)
    assert.equal(echo.stdout, 'hello-argv')
    assert.equal(echo.stderr, '')
    assert.ok(echo.durationMs >= 0)
    assert.equal(echo.timedOut, undefined)
    assert.equal(echo.cancelled, undefined)
    assert.equal(echo.truncated, undefined)

    // env 覆盖宿主环境（不污染 process.env）
    const env = await port.exec({
      providerId: PROVIDER,
      command: NODE,
      args: ['-e', 'process.stdout.write(`${process.env.DSH_EXEC_TEST ?? ""}|${process.env.DSH_EXEC_EXTRA ?? ""}`)'],
      env: { DSH_EXEC_TEST: 'value-from-request' },
    })
    assert.equal(env.exitCode, 0)
    assert.equal(env.stdout, 'value-from-request|')
    assert.equal(process.env.DSH_EXEC_TEST, undefined)

    // cwd
    const cwd = await port.exec({
      providerId: PROVIDER,
      command: NODE,
      args: ['-e', 'process.stdout.write(process.cwd())'],
      cwd: dir,
    })
    assert.equal(cwd.exitCode, 0)
    assert.equal(cwd.stdout, realpathSync(dir))

    // stdin 写入后自动关闭
    const stdin = await port.exec({
      providerId: PROVIDER,
      command: NODE,
      args: [
        '-e',
        'let data=""; process.stdin.on("data", (c) => { data += c }); process.stdin.on("end", () => { process.stdout.write(`got:${data}`) })',
      ],
      stdin: 'line1\nline2\n',
    })
    assert.equal(stdin.exitCode, 0)
    assert.equal(stdin.stdout, 'got:line1\nline2\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exec: non-zero exit resolves normally and stderr is collected', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const result = await port.exec({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'process.stdout.write("out"); process.stderr.write("err-boom"); process.exit(3)'],
  })
  assert.equal(result.exitCode, 3)
  assert.equal(result.stdout, 'out')
  assert.equal(result.stderr, 'err-boom')
  assert.equal(result.timedOut, undefined)
  assert.equal(result.cancelled, undefined)
})

test('exec: timeout resolves timedOut and kills the process group', { timeout: 10_000 }, async () => {
  const port = createExecutionPort({ graceMs: 150 })
  const started = Date.now()
  const result = await withDeadline(
    port.exec({
      providerId: PROVIDER,
      command: NODE,
      args: ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
      timeoutMs: 150,
    }),
    5000,
    'exec timeout',
  )
  const elapsed = Date.now() - started
  assert.equal(result.timedOut, true)
  assert.equal(result.cancelled, undefined)
  assert.equal(result.exitCode, null)
  assert.equal(result.stdout, 'ready\n')
  assert.ok(typeof result.signal === 'string' && result.signal.length > 0, 'timed-out process should report a signal')
  assert.ok(elapsed < 4000, `timeout should settle promptly (took ${elapsed}ms)`)
})

test('exec: request timeoutMs 0 overrides defaultTimeoutMs; default applies when request omits it', { timeout: 10_000 }, async () => {
  const port = createExecutionPort({ defaultTimeoutMs: 120, graceMs: 100 })
  // request 显式 0 = 不超时：睡 350ms 应正常完成
  const completed = await port.exec({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'setTimeout(() => process.stdout.write("done"), 350)'],
    timeoutMs: 0,
  })
  assert.equal(completed.exitCode, 0)
  assert.equal(completed.stdout, 'done')
  assert.equal(completed.timedOut, undefined)

  // request 省略 = 用 defaultTimeoutMs
  const timedOut = await port.exec({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'setInterval(() => {}, 1000)'],
  })
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.exitCode, null)
})

test('exec: abort signal → cancelled and kills the process', { timeout: 10_000 }, async () => {
  const port = createExecutionPort({ graceMs: 150 })
  const controller = new AbortController()
  const started = Date.now()
  const pending = port.exec({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'process.stdout.write("started\\n"); setInterval(() => {}, 1000)'],
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 150)
  const result = await withDeadline(pending, 5000, 'exec abort')
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, undefined)
  assert.equal(result.exitCode, null)
  assert.equal(result.stdout, 'started\n')
  assert.ok(Date.now() - started < 4000)
})

test('exec: pre-aborted signal resolves cancelled without spawning', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const marker = markerPath()
  try {
    const controller = new AbortController()
    controller.abort()
    const result = await port.exec({
      providerId: PROVIDER,
      command: NODE,
      args: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(marker.path)}, "ran")`],
      signal: controller.signal,
    })
    assert.equal(result.cancelled, true)
    assert.equal(result.exitCode, null)
    assert.equal(result.stdout, '')
    await sleep(150)
    assert.equal(existsSync(marker.path), false, 'pre-aborted command must not run')
  } finally {
    marker.cleanup()
  }
})

test('exec: output is truncated per stream and marks truncated', { timeout: 10_000 }, async () => {
  const port = createExecutionPort({ maxOutputBytes: 8 })
  const result = await port.exec({
    providerId: PROVIDER,
    command: NODE,
    args: [
      '-e',
      'process.stdout.write("0123456789ABCDEF"); process.stderr.write("abcdefghijklmnop")',
    ],
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, '01234567')
  assert.equal(result.stderr, 'abcdefgh')
  assert.equal(result.truncated, true)

  // 未超限不置 truncated
  const small = await port.exec({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'process.stdout.write("12345678"); process.stderr.write("abcdefgh")'],
  })
  assert.equal(small.stdout, '12345678')
  assert.equal(small.stderr, 'abcdefgh')
  assert.equal(small.truncated, undefined)
})

test('exec: missing command and missing cwd resolve as failure results instead of rejecting', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const missingCommand = await withDeadline(
    port.exec({ providerId: PROVIDER, command: 'dsh-definitely-not-a-command-xyz', args: [] }),
    5000,
    'missing command',
  )
  assert.equal(missingCommand.exitCode, null)
  assert.equal(missingCommand.stdout, '')
  assert.match(missingCommand.stderr, /ENOENT|not found/i)
  assert.ok(missingCommand.durationMs >= 0)
  assert.equal(missingCommand.signal, undefined)

  const missingCwd = await withDeadline(
    port.exec({ providerId: PROVIDER, command: NODE, args: ['-e', '0'], cwd: '/dsh/definitely/not/a/real/dir' }),
    5000,
    'missing cwd',
  )
  assert.equal(missingCwd.exitCode, null)
  assert.equal(missingCwd.stdout, '')
  assert.match(missingCwd.stderr, /ENOENT|no such file/i)
})

test('exec: concurrent executions do not cross streams', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      port.exec({
        providerId: PROVIDER,
        command: NODE,
        args: ['-e', 'setTimeout(() => { process.stdout.write(process.argv[1]); process.stderr.write(`e${process.argv[1]}`) }, Number(process.argv[2]))', `job-${index}`, String((5 - index) * 10)],
      }),
    ),
  )
  results.forEach((result, index) => {
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, `job-${index}`)
    assert.equal(result.stderr, `ejob-${index}`)
  })
})

// ───────────────────────────── start ─────────────────────────────

test('start: streaming stdout/stderr, write, close, unsubscribe and result', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const script = [
    'let buffer = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => {',
    '  buffer += chunk;',
    '  const lines = buffer.split("\\n");',
    '  buffer = lines.pop() ?? "";',
    '  for (const line of lines) {',
    '    process.stdout.write(`echo:${line}\\n`);',
    '    process.stderr.write(`err:${line}\\n`);',
    '  }',
    '});',
    'process.stdin.on("end", () => { process.stdout.write("bye\\n") });',
  ].join('')
  const handle = await port.start({ providerId: PROVIDER, command: NODE, args: ['-e', script] })
  assert.equal(typeof handle.pid, 'number')
  assert.equal(typeof handle.write, 'function')
  assert.equal(typeof handle.close, 'function')
  assert.equal(typeof handle.cancel, 'function')

  let stdout = ''
  let stderr = ''
  let ignored = ''
  const off = handle.onStdout((chunk) => {
    stdout += chunk
  })
  handle.onStdout((chunk) => {
    ignored += chunk
  })
  handle.onStderr((chunk) => {
    stderr += chunk
  })
  const offIgnored = handle.onStdout(() => {})
  offIgnored()

  await handle.write('one\n')
  await handle.write('two\n')
  await handle.close()
  const result = await withDeadline(handle.result, 5000, 'start result')

  assert.equal(result.exitCode, 0)
  assert.match(stdout, /echo:one\n/)
  assert.match(stdout, /echo:two\n/)
  assert.match(stdout, /bye\n/)
  assert.equal(stdout, result.stdout)
  assert.equal(stderr, result.stderr)
  assert.match(stderr, /err:one\n/)
  assert.match(stderr, /err:two\n/)
  assert.equal(ignored, stdout)

  // 退订后不再收到数据
  const before = stdout.length
  off()
  await assert.rejects(handle.write('late\n'), /stdin is not writable|stdin.*closed/i)
  assert.equal(stdout.length, before)
})

test('start: cancel kills the process and resolves cancelled', { timeout: 10_000 }, async () => {
  const port = createExecutionPort({ graceMs: 150 })
  const handle = await port.start({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'console.log("up"); setInterval(() => {}, 1000)'],
  })
  assert.equal(typeof handle.pid, 'number')
  const lines = []
  handle.onStdout((chunk) => lines.push(chunk))
  const deadline = Date.now() + 3000
  while (!lines.join('').includes('up') && Date.now() < deadline) await sleep(20)
  assert.match(lines.join(''), /up/)

  handle.cancel()
  handle.cancel() // 幂等
  const result = await withDeadline(handle.result, 5000, 'start cancel')
  assert.equal(result.cancelled, true)
  assert.equal(result.exitCode, null)
  assert.ok(await waitForExit(handle.pid, 3000), 'cancelled process should terminate')
  // 已结束的句柄再写应 reject
  await assert.rejects(handle.write('x'), /stdin is not writable|stdin.*closed/i)
})

test('start: timeout escalates SIGTERM to SIGKILL for a process that ignores SIGTERM', { timeout: 10_000, skip: process.platform === 'win32' }, async () => {
  const port = createExecutionPort({ graceMs: 150 })
  const handle = await port.start({
    providerId: PROVIDER,
    command: NODE,
    args: [
      '-e',
      'process.on("SIGTERM", () => { console.log("ignoring-term") }); console.log("ready"); setInterval(() => {}, 1000)',
    ],
    timeoutMs: 200,
  })
  const result = await withDeadline(handle.result, 5000, 'start timeout')
  assert.equal(result.timedOut, true)
  assert.equal(result.exitCode, null)
  assert.equal(result.signal, 'SIGKILL')
  assert.ok(await waitForExit(handle.pid, 3000), 'timed-out process should be dead')
})

test('start: spawn failure resolves the result instead of hanging', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const handle = await port.start({
    providerId: PROVIDER,
    command: 'dsh-definitely-not-a-command-xyz',
    args: [],
  })
  assert.equal(handle.pid, undefined)
  const result = await withDeadline(handle.result, 5000, 'start spawn failure')
  assert.equal(result.exitCode, null)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /ENOENT|not found/i)
  await assert.rejects(handle.write('x'), /stdin is not writable|stdin.*closed/i)
  await handle.close()
  handle.cancel()
})

test('start: pre-aborted signal returns an inert handle with cancelled result', { timeout: 10_000 }, async () => {
  const port = createExecutionPort()
  const controller = new AbortController()
  controller.abort()
  const handle = await port.start({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    signal: controller.signal,
  })
  assert.equal(handle.pid, undefined)
  const result = await withDeadline(handle.result, 5000, 'start pre-aborted')
  assert.equal(result.cancelled, true)
  await assert.rejects(handle.write('x'), /stdin is not writable|not started/i)
})

test('start: stream listeners receive all chunks while the result buffers obey maxOutputBytes', { timeout: 10_000 }, async () => {
  const port = createExecutionPort({ maxOutputBytes: 8 })
  const handle = await port.start({
    providerId: PROVIDER,
    command: NODE,
    args: [
      '-e',
      'process.stdout.write("a".repeat(64)); process.stderr.write("b".repeat(64))',
    ],
  })
  let stdout = ''
  let stderr = ''
  handle.onStdout((chunk) => {
    stdout += chunk
  })
  handle.onStderr((chunk) => {
    stderr += chunk
  })
  const result = await withDeadline(handle.result, 5000, 'start truncated result')
  assert.equal(result.exitCode, 0)
  assert.equal(result.truncated, true)
  assert.equal(result.stdout, 'a'.repeat(8), 'result.stdout is capped')
  assert.equal(result.stderr, 'b'.repeat(8), 'result.stderr is capped')
  assert.equal(stdout, 'a'.repeat(64), 'streaming listeners must not be truncated')
  assert.equal(stderr, 'b'.repeat(64), 'streaming listeners must not be truncated')
})

// ───────────────────────────── 插件 ─────────────────────────────

test('ExecutionPlugin provides devtoolsExecution via ctx.effect / ctx.provide (mock ctx)', { timeout: 10_000 }, async () => {
  assert.equal(ExecutionPlugin.name, 'dsh-ide-runs/execution')
  const provided = new Map()
  const labels = []
  const ctx = {
    effect(fn, label) {
      labels.push(label)
      return fn()
    },
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
  }
  ExecutionPlugin.apply(ctx, { enabled: true })
  assert.deepEqual(labels, ['dsh-ide-runs: execution port'])
  const port = provided.get('devtoolsExecution')
  assert.ok(port, 'devtoolsExecution should be provided')
  assert.equal(typeof port.exec, 'function')
  assert.equal(typeof port.start, 'function')

  const result = await port.exec({
    providerId: PROVIDER,
    command: NODE,
    args: ['-e', 'process.stdout.write("from-plugin")'],
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'from-plugin')

  // effect 返回的 disposer 会删除服务
  const off = ctx.effect(() => ctx.provide('devtoolsExecution', port), 'again')
  off()
  assert.equal(provided.has('devtoolsExecution'), false)
})

test('runs entry mounts ExecutionPlugin inside the config.enabled guard', () => {
  const entry = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8')
  const code = entry.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.match(code, /import \{ ExecutionPlugin \} from '\.\/execution\/plugin\.js'/)
  const guardIndex = code.indexOf('if (config.enabled) {')
  const pluginIndex = code.indexOf('ctx.plugin(ExecutionPlugin, config)')
  const toolsIndex = code.indexOf('if (config.tools) {')
  assert.ok(guardIndex !== -1, 'missing config.enabled guard')
  assert.ok(pluginIndex > guardIndex, 'ExecutionPlugin must be mounted inside config.enabled')
  assert.ok(toolsIndex === -1 || pluginIndex < toolsIndex, 'ExecutionPlugin should mount before tools registration')
  // 不能出现未包在 enabled 守卫内的顶层 ctx.plugin（component-parity 守卫同款断言）
  assert.doesNotMatch(code, /^\s{2}ctx\.plugin\(/m)
})
