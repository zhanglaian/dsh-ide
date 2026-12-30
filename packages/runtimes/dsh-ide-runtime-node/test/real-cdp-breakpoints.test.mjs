/**
 * **真实 Node CDP 断点增强冒烟（env-gated）**。
 *
 * 真实 `node --inspect-brk=127.0.0.1:<port>` 目标 + 真实 `CdpBackend`：
 * 条件断点 / 命中次数（含 `%` 与组合）/ 日志点（`{expr}` 模板 + `Runtime.addBinding`
 * 回传）/ 原地替换（旧条件不再触发、计数重置）/ 非法输入可读失败 / 运行时
 * 条件与模板错误，全部在真实 V8 inspector 上验证；不依赖 fake WebSocket。
 *
 * ## 环境变量
 *
 * - `DSH_REAL_CDP=1`（必需）：未设置时整个测试 skip；
 * - `DSH_REAL_CDP_NODES`（可选）：逗号分隔的 Node 可执行文件列表，默认
 *   `[process.execPath]`；本次验收用 Node 22 + Node 24 两个目标；
 * - `DSH_REAL_CDP_TIMEOUT_MS`（可选）：单场景等待超时，默认 30000。
 *
 * 跑法（仓库根目录，需先构建 runtime-node 的 `lib/`）：
 *
 * ```bash
 * DSH_REAL_CDP=1 DSH_REAL_CDP_NODES="/path/node22,/path/node24" \
 *   node --test packages/runtimes/dsh-ide-runtime-node/test/real-cdp-breakpoints.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CdpBackend } from '../lib/debug/cdp.js'

const ENABLED = process.env.DSH_REAL_CDP === '1'
const NODE_BINS = (process.env.DSH_REAL_CDP_NODES ?? process.execPath)
  .split(',')
  .map((entry) => entry.trim())
  .filter((entry) => entry !== '')
const WAIT_MS = Number(process.env.DSH_REAL_CDP_TIMEOUT_MS ?? 30_000)
const LINE = 4 // `total += i`（1-based）

const TARGET_SOURCE = `function run() {
  let total = 0
  for (let i = 1; i <= 6; i += 1) {
    total += i
    if (i === 4) console.log('four')
  }
  console.log('done', total)
}
run()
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

/** 起一个真实 Node 目标并连上 CdpBackend（入口由第一次 setBreakpoint 放行）。 */
async function start(nodeBin) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-real-cdp-'))
  await writeFile(join(root, 'target.mjs'), TARGET_SOURCE)
  const port = await freePort()
  const child = spawn(nodeBin, [`--inspect-brk=127.0.0.1:${String(port)}`, 'target.mjs'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exited = childExited(child)
  const logs = []
  let backend
  try {
    backend = await CdpBackend.connect({
      root,
      port,
      connectTimeoutMs: WAIT_MS,
      requestTimeoutMs: 5_000,
      entryReleaseDelayMs: 500,
      log: (message) => logs.push(message),
    })
  } catch (cause) {
    try {
      child.kill('SIGKILL')
    } catch {
      // 已退出。
    }
    await withTimeout(exited, 3_000, 'target cleanup wait').catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    throw new Error(
      `could not connect to real node target (${nodeBin}): ${cause?.message ?? String(cause)}\n` +
        `stderr:\n${stderr}\nlogs:\n${logs.join('\n')}`,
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
        // 已经退出。
      }
    }
    await withTimeout(exited, 3_000, 'target cleanup wait').catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
  return {
    backend,
    events,
    cleanup,
    stdout: () => stdout,
    stderr: () => stderr,
    logs,
  }
}

const pausedOf = (events) => events.filter((event) => event.kind === 'paused')
const outputsOf = (events) => events.filter((event) => event.kind === 'output')
const exitOf = (events) => events.find((event) => event.kind === 'exit')

async function variablesOf(backend) {
  const variables = await backend.variables(0)
  assert.equal(variables.ok, true, variables.error)
  return new Map(variables.variables.map((variable) => [variable.name, variable.value]))
}

async function assertAtLine(backend) {
  const frames = await backend.frames()
  assert.equal(frames.ok, true, frames.error)
  assert.equal(frames.frames[0]?.path, 'target.mjs')
  assert.equal(frames.frames[0]?.line, LINE)
  assert.equal(frames.frames[0]?.method, 'run')
}

const scenarios = {
  /** 条件断点暂停 → 原地替换为日志点（旧条件必须撤掉，日志不暂停）。 */
  async conditionThenLogpoint(target) {
    const { backend, events } = target
    const installed = await backend.setBreakpoint({ path: 'target.mjs', line: LINE, condition: 'i >= 2' })
    assert.equal(installed.ok, true, installed.error)
    const paused = await waitFor(() => pausedOf(events)[0], WAIT_MS, 'conditional breakpoint pause')
    assert.equal(paused.reason, 'breakpoint')
    await assertAtLine(backend)
    const variables = await variablesOf(backend)
    assert.equal(variables.get('i'), '2', 'condition i >= 2 必须在 i=2 首次命中')
    const total = await backend.evaluate(0, 'total')
    assert.equal(total.ok, true, total.error)
    assert.equal(total.evaluation?.value, '1')
    assert.equal(pausedOf(events).length, 1)

    // 暂停中原地替换为日志点（无条件 / 无命中次数）：旧条件必须被撤掉，否则继续后会再暂停。
    const updated = await backend.setBreakpoint({
      path: 'target.mjs',
      line: LINE,
      logMessage: 'hit i={{n}}={i}, total={total}',
    })
    assert.equal(updated.ok, true, updated.error)
    events.length = 0
    const resumed = await backend.resume()
    assert.equal(resumed.ok, true, resumed.error)
    await waitFor(() => exitOf(events), WAIT_MS, 'target exit after logpoints')
    assert.equal(pausedOf(events).length, 0, '日志点与替换后的断点都不能暂停（旧条件不能残留）')
    const outputs = outputsOf(events)
    assert.deepEqual(
      outputs.map((output) => output.text),
      [
        'hit i={n}=3, total=3',
        'hit i={n}=4, total=6',
        'hit i={n}=5, total=10',
        'hit i={n}=6, total=15',
      ],
      '恢复后从当前语句继续执行（i=2 不再重入断点），后续 i=3..6 输出',
    )
    assert.ok(outputs.every((output) => output.category === 'log'))
  },

  /** 命中次数 == 2 暂停；原地替换为 % 3 + 日志点后计数从 1 重来。 */
  async hitConditionThenUpdate(target) {
    const { backend, events } = target
    const installed = await backend.setBreakpoint({
      path: 'target.mjs',
      line: LINE,
      hitCondition: '== 2',
    })
    assert.equal(installed.ok, true, installed.error)
    await waitFor(() => pausedOf(events)[0], WAIT_MS, 'hitCondition == 2 pause')
    await assertAtLine(backend)
    const variables = await variablesOf(backend)
    assert.equal(variables.get('i'), '2', '== 2 必须在第二次命中（i=2）暂停')

    const updated = await backend.setBreakpoint({
      path: 'target.mjs',
      line: LINE,
      hitCondition: '% 3',
      logMessage: 'hit i={i}',
    })
    assert.equal(updated.ok, true, updated.error)
    events.length = 0
    assert.equal((await backend.resume()).ok, true)
    await waitFor(() => exitOf(events), WAIT_MS, 'target exit after % 3 logpoints')
    await waitFor(() => outputsOf(events).length >= 1, WAIT_MS, 'logpoint output')
    assert.equal(pausedOf(events).length, 0, '命中次数日志点不能暂停')
    assert.deepEqual(
      outputsOf(events).map((output) => output.text),
      ['hit i=5'],
      '更新后从 1 重新计数：恢复后剩余命中 i=3..6 的第 3 次是 i=5',
    )
  },

  /** 条件 + 命中次数组合：条件先通过才计数（i=4 计数 1，i=5 计数 2 → 暂停于 i=5）。 */
  async conditionThenHitCondition(target) {
    const { backend, events } = target
    const installed = await backend.setBreakpoint({
      path: 'target.mjs',
      line: LINE,
      condition: 'i >= 4',
      hitCondition: '== 2',
    })
    assert.equal(installed.ok, true, installed.error)
    await waitFor(() => pausedOf(events)[0], WAIT_MS, 'condition + hitCondition pause')
    await assertAtLine(backend)
    const variables = await variablesOf(backend)
    assert.equal(variables.get('i'), '5', '条件先通过再计数：i=4 计 1，i=5 计 2 才暂停')
    const total = await backend.evaluate(0, 'total')
    assert.equal(total.ok, true, total.error)
    assert.equal(total.evaluation?.value, '10')
    assert.equal(pausedOf(events).length, 1)

    events.length = 0
    assert.equal((await backend.resume()).ok, true)
    await waitFor(() => exitOf(events), WAIT_MS, 'target exit after combined breakpoint')
    assert.equal(pausedOf(events).length, 0, 'i=6 条件通过但计数为 3，不应再暂停')
    assert.deepEqual(outputsOf(events), [])
  },

  /** 非法输入可读失败；日志模板求值错误 → error 输出、不暂停（条件过滤生效）。 */
  async logTemplateError(target) {
    const { backend, events } = target
    const badHit = await backend.setBreakpoint({ path: 'target.mjs', line: LINE, hitCondition: '0' })
    assert.equal(badHit.ok, false)
    assert.match(badHit.error ?? '', /invalid hit condition/u)
    const badLog = await backend.setBreakpoint({ path: 'target.mjs', line: LINE, logMessage: 'broken {' })
    assert.equal(badLog.ok, false)
    assert.match(badLog.error ?? '', /unclosed '\{' in log message/u)

    const installed = await backend.setBreakpoint({
      path: 'target.mjs',
      line: LINE,
      condition: 'i >= 5',
      logMessage: 'bad={missing}',
    })
    assert.equal(installed.ok, true, installed.error)
    await waitFor(() => exitOf(events), WAIT_MS, 'target exit after template errors')
    assert.equal(pausedOf(events).length, 0, '日志模板错误不能让目标停在入口或断点')
    const outputs = outputsOf(events)
    assert.equal(outputs.length, 2, '条件 i >= 5 只在 i=5 / i=6 输出')
    for (const output of outputs) {
      assert.equal(output.category, 'error')
      assert.match(output.text, /target\.mjs:4 log message error: missing is not defined/u)
    }
  },

  /** 条件求值错误 → 可读 error 输出 + 暂停；清除断点后恢复运行并正常退出。 */
  async conditionError(target) {
    const { backend, events } = target
    const installed = await backend.setBreakpoint({
      path: 'target.mjs',
      line: LINE,
      condition: 'missing > 0',
    })
    assert.equal(installed.ok, true, installed.error)
    const paused = await waitFor(() => pausedOf(events)[0], WAIT_MS, 'condition error pause')
    assert.equal(paused.reason, 'breakpoint')
    const errorOutput = await waitFor(
      () => outputsOf(events).find((output) => output.category === 'error'),
      WAIT_MS,
      'condition error output',
    )
    assert.match(errorOutput.text, /target\.mjs:4 condition error: missing is not defined/u)
    await assertAtLine(backend)
    const variables = await variablesOf(backend)
    assert.equal(variables.get('i'), '1')

    await backend.clearBreakpoint({ path: 'target.mjs', line: LINE })
    events.length = 0
    assert.equal((await backend.resume()).ok, true)
    await waitFor(() => exitOf(events), WAIT_MS, 'target exit after clearing broken condition')
    assert.equal(pausedOf(events).length, 0, '清除断点后不能再暂停')
    assert.deepEqual(outputsOf(events), [])
  },
}

test(
  '★ 真实 Node CDP 断点增强：Node 22/24 上条件 / 命中次数 / 日志点 / 原地替换 / 错误处理',
  { skip: ENABLED ? false : 'set DSH_REAL_CDP=1 to run the real Node CDP breakpoint smoke', timeout: 300_000 },
  async (t) => {
    assert.ok(NODE_BINS.length > 0, 'DSH_REAL_CDP_NODES must name at least one node binary')
    for (const nodeBin of NODE_BINS) {
      for (const [name, run] of Object.entries(scenarios)) {
        const target = await start(nodeBin)
        try {
          await run(target)
          t.diagnostic(`PASS ${nodeBin} :: ${name}`)
        } catch (cause) {
          let stdout = ''
          let stderr = ''
          try {
            stdout = target.stdout()
            stderr = target.stderr()
          } catch {
            // 忽略诊断读取失败。
          }
          throw new Error(
            `real Node scenario failed (${nodeBin} :: ${name}): ${cause?.message ?? String(cause)}\n` +
              `stdout:\n${stdout}\nstderr:\n${stderr}\nbackend logs:\n${target.logs.join('\n')}`,
            { cause },
          )
        } finally {
          await target.cleanup()
        }
      }
    }
  },
)
