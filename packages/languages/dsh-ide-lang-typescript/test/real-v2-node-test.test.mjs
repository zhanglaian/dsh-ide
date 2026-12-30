/**
 * **Language Platform v2 真实 TypeScript / JavaScript 测试验收（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerTypeScriptV2` + `RoleGateway` +
 * 真实 child_process `ExecutionPort` → `typescript#test` → 真实测试运行器：
 *
 * 1. Node 内置 runner（`node --test`，零依赖）：
 *    - 真实发现 `.ts` / `.js` 测试文件（静态扫描，不执行进程）；
 *    - 真实运行：JS + TS（Node 类型擦除）用例的 passed / failed / skipped、
 *      嵌套 suite、失败消息、outputTail、durationMs；
 *    - 失败重跑（失败 id → `--test-name-pattern` + 单文件）、单项通过、套件选择、
 *      未知 id 不启动进程；
 *    - 真实超时（短 timeoutMs + 慢用例）与取消（AbortSignal + 慢用例）。
 * 2. Vitest（`vitest list --json` + `vitest run --reporter=tap`）：
 *    - 需要可用的 Vitest：`DSH_REAL_TS_VITEST_NODE_MODULES` 指向已安装 Vitest 的
 *      `node_modules` 目录（会软链到临时夹具）；或在有网络时设
 *      `DSH_REAL_TS_VITEST_INSTALL=1` 让测试在临时目录 `npm install vitest`；
 *    - 真实发现（含位置换算）、全部运行、失败重跑 / 单项 / 套件、未知 id。
 *
 * 环境变量：
 * - `DSH_REAL_TS_TESTS=1`（必需）：未设置时全部 skip，不假报 PASS；
 * - `DSH_REAL_TS_TESTS_TIMEOUT_MS`（可选）：单次运行超时，默认 120000；
 * - `DSH_REAL_TS_VITEST_NODE_MODULES`（可选）：已有 Vitest 安装的 node_modules 目录；
 * - `DSH_REAL_TS_VITEST_INSTALL=1`（可选）：临时目录 npm install vitest（需要网络）。
 *
 * 跑法（仓库根目录）：
 *
 * DSH_REAL_TS_TESTS=1 \
 * DSH_REAL_TS_VITEST_NODE_MODULES=/path/to/project/node_modules \
 *   node --test packages/languages/dsh-ide-lang-typescript/test/real-v2-node-test.test.mjs
 *
 * 本机实测环境：Node v24.22.0（macOS arm64）、Vitest 5.1.2（临时目录 npm install）。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_TS_TESTS === '1'
const TIMEOUT_MS = Number(process.env.DSH_REAL_TS_TESTS_TIMEOUT_MS ?? 120_000)

/**
 * 测试用真实 `ExecutionPort`（只有测试 import child_process；生产 provider 不 spawn）。
 * 遵守 request.signal / timeoutMs，并记录每次 exec 的请求。
 */
function createRealExecutionPort() {
  const execs = []
  const port = {
    async exec(request) {
      execs.push(request)
      return await new Promise((resolve) => {
        const startedAt = Date.now()
        let timedOut = false
        let child
        try {
          const env = { ...process.env, ...(request.env ?? {}) }
          // 本验收自身运行在 node --test 里；Node 用 NODE_TEST_CONTEXT 让嵌套的
          // `node --test` 子进程跳过执行。生产宿主没有这个变量，测试里移除它以
          // 模拟真实宿主环境（否则子 runner 会输出 "skipping running files"）。
          delete env.NODE_TEST_CONTEXT
          child = spawn(request.command, request.args ?? [], {
            cwd: request.cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        } catch (error) {
          resolve({
            exitCode: null,
            stdout: '',
            stderr: String(error),
            durationMs: Date.now() - startedAt,
          })
          return
        }
        const out = []
        const err = []
        child.stdout.on('data', (chunk) => out.push(chunk))
        child.stderr.on('data', (chunk) => err.push(chunk))
        const signal = request.signal
        const onAbort = () => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }
        if (signal !== undefined) {
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }
        const timer =
          typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
            ? setTimeout(() => {
                timedOut = true
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
              }, request.timeoutMs)
            : undefined
        let settled = false
        const finish = (exitCode, exitSignal, extraError) => {
          if (settled) return
          settled = true
          if (timer !== undefined) clearTimeout(timer)
          if (signal !== undefined) signal.removeEventListener('abort', onAbort)
          resolve({
            exitCode,
            ...(exitSignal === undefined || exitSignal === null ? {} : { signal: String(exitSignal) }),
            stdout: Buffer.concat(out).toString('utf8'),
            stderr: `${Buffer.concat(err).toString('utf8')}${extraError === undefined ? '' : String(extraError)}`,
            durationMs: Date.now() - startedAt,
            ...(timedOut ? { timedOut: true } : {}),
            ...(signal?.aborted ? { cancelled: true } : {}),
          })
        }
        child.on('error', (error) => finish(null, undefined, error))
        child.on('close', (code, exitSignal) => finish(code, exitSignal))
      })
    },
    async start() {
      throw new Error('start() is not used by the TypeScript test provider')
    },
  }
  return { execs, port }
}

const TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts', 'tests/**/*.ts'],
  },
  null,
  2,
)

const SUM_TS = `export function add(a: number, b: number): number {
  return a + b
}
`

const NODE_MATH_TS = `import { describe, it, test } from 'node:test'
import assert from 'node:assert/strict'
import { add } from '../src/sum.ts'

describe('math', () => {
  it('adds numbers', () => {
    const total: number = add(1, 2)
    assert.equal(total, 3)
  })
  it.skip('is skipped', () => {})
  it('fails intentionally', () => {
    assert.equal(add(1, 2), 4)
  })
  describe('inner', () => {
    it('deep test', () => { assert.ok(true) })
  })
})

test('plain passes', () => { assert.ok(true) })
`

const NODE_PLAIN_JS = `import test from 'node:test'
import assert from 'node:assert/strict'

test('js works', () => {
  assert.ok(true)
})
`

const VITEST_MATH_TS = `import { describe, it, expect } from 'vitest'
import { add } from '../src/sum.ts'

describe('math', () => {
  it('adds numbers', () => {
    expect(add(1, 2)).toBe(3)
  })
  it('fails intentionally', () => {
    expect(add(1, 2)).toBe(4)
  })
  it.skip('is skipped', () => {})
  describe('inner', () => {
    it('deep test', () => { expect(1).toBe(1) })
  })
})
`

const VITEST_PLAIN_TS = `import { test, expect } from 'vitest'

test('other passes', () => {
  expect(true).toBe(true)
})
`

let sharedTempDir

async function makeProject(prefix, files) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  for (const [relative, text] of Object.entries(files)) {
    const absolute = join(directory, relative)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, text)
  }
  return directory
}

async function loadPlatform() {
  const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
  const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
  const { createNodePorts } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
  const { registerTypeScriptV2 } = await import(`${process.env.TYPESCRIPT_V2_LIB ?? '../lib'}/v2/register.js`)
  return { LanguagePlatform, RoleGateway, createNodePorts, registerTypeScriptV2 }
}

test(
  '★ 真实 node --test v2：发现 TS/JS 用例、全部运行、失败重跑 / 单项 / 套件、未知 id、超时与取消',
  { skip: ENABLED ? false : 'set DSH_REAL_TS_TESTS=1 to run the real Node test runner acceptance', timeout: 180_000 },
  async (t) => {
    const { LanguagePlatform, RoleGateway, createNodePorts, registerTypeScriptV2 } = await loadPlatform()
    const root = await makeProject('dsh-v2-real-node-test-', {
      'package.json': JSON.stringify({ name: 'node-test-fixture', private: true, type: 'module' }),
      'tsconfig.json': TSCONFIG,
      'src/sum.ts': SUM_TS,
      'tests/math.test.ts': NODE_MATH_TS,
      'tests/plain.test.js': NODE_PLAIN_JS,
    })
    const execution = createRealExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerTypeScriptV2(platform)
    const gateway = new RoleGateway(platform, { defaultRoot: root })
    t.after(async () => {
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    assert.equal(platform.reconcile('typescript').ok, true)
    assert.deepEqual(
      platform.resolveRoleProviders('test', { languageId: 'typescript', capability: 'discover' }),
      ['typescript#test'],
    )
    platform.setSettings('typescript#test', 'global', { timeoutMs: 60_000 })

    // ── 1) 真实发现（静态读源码；不执行进程）──
    const discovered = await gateway.testDiscover({ root, languageId: 'typescript' })
    assert.deepEqual(discovered.issues, [])
    assert.equal(discovered.items.length, 1)
    const group = discovered.items[0]
    assert.equal(group.providerId, 'typescript#test')
    assert.equal(execution.execs.length, 0, 'node-test discovery must not start a process')
    assert.deepEqual(group.items.map((item) => [item.id, item.kind, item.label]), [
      ['tests/math.test.ts', 'file', 'math.test.ts'],
      ['tests/plain.test.js', 'file', 'plain.test.js'],
    ])
    const mathFile = group.items[0]
    const mathSuite = mathFile.children.find((item) => item.id === 'tests/math.test.ts#suite:math')
    assert.ok(mathSuite !== undefined, JSON.stringify(mathFile.children))
    assert.equal(mathSuite.kind, 'suite')
    assert.deepEqual(mathSuite.children.map((item) => item.id), [
      'tests/math.test.ts#test:math > adds numbers',
      'tests/math.test.ts#test:math > is skipped',
      'tests/math.test.ts#test:math > fails intentionally',
      'tests/math.test.ts#suite:math > inner',
    ])
    assert.equal(mathFile.children[0].id, 'tests/math.test.ts#test:plain passes')
    assert.deepEqual(
      mathSuite.children[0].range.start,
      { line: 5, character: 5 },
      'static discovery reports the real title literal position',
    )
    t.diagnostic(`discovered files: ${group.items.map((item) => item.id).join(', ')}`)

    // languageId 不参与过滤：javascript 侧同样看到完整（JS + TS）测试清单。
    const jsDiscovered = await gateway.testDiscover({ root, languageId: 'javascript' })
    assert.deepEqual(jsDiscovered.issues, [])
    assert.deepEqual(jsDiscovered.items[0].items.map((item) => item.id), [
      'tests/math.test.ts',
      'tests/plain.test.js',
    ])

    // ── 2) 全部运行：真实 TS（类型擦除）+ JS；passed / failed / skipped + 嵌套 ──
    const all = await gateway.testRun('typescript#test', { root, items: [] }, { timeoutMs: 60_000 })
    const run = all.result
    assert.equal(
      run.status,
      'failed',
      JSON.stringify({ status: run.status, results: run.results, failure: run.failure, tail: run.outputTail?.slice(0, 400) }),
    )
    assert.equal(run.failure, undefined, 'per-test failure must not populate the tool-level failure')
    assert.equal(typeof run.durationMs, 'number')
    assert.ok((run.outputTail ?? '').length > 0, 'run result must carry outputTail from the real runner')
    const byId = new Map(run.results.map((item) => [item.id, item]))
    assert.equal(byId.get('tests/math.test.ts#test:math > adds numbers')?.status, 'passed')
    assert.equal(byId.get('tests/math.test.ts#test:math > is skipped')?.status, 'skipped')
    const failed = byId.get('tests/math.test.ts#test:math > fails intentionally')
    assert.equal(failed?.status, 'failed')
    assert.match(failed?.message ?? '', /3 !== 4|Expected values to be strictly equal/u)
    assert.equal(byId.get('tests/math.test.ts#test:math > inner > deep test')?.status, 'passed')
    assert.equal(byId.get('tests/math.test.ts#test:plain passes')?.status, 'passed')
    assert.equal(byId.get('tests/plain.test.js#test:js works')?.status, 'passed')
    const execAll = execution.execs.at(-1)
    assert.equal(execAll.command, process.execPath)
    assert.deepEqual(execAll.args.slice(0, 2), ['--test', '--test-reporter=junit'])
    assert.ok(execAll.args.includes('tests/math.test.ts') && execAll.args.includes('tests/plain.test.js'))
    assert.equal(execAll.cwd, root)
    t.diagnostic(`all: ${run.results.map((item) => `${item.id}=${item.status}`).join(', ')}`)

    // ── 3) 失败重跑：只把失败 id 传给 provider，argv 用锚定 --test-name-pattern + 单文件 ──
    const failedIds = run.results.filter((item) => item.status === 'failed').map((item) => item.id)
    assert.deepEqual(failedIds, ['tests/math.test.ts#test:math > fails intentionally'])
    const rerun = await gateway.testRun('typescript#test', { root, items: failedIds }, { timeoutMs: 60_000 })
    assert.equal(rerun.result.status, 'failed')
    assert.equal(rerun.result.failure, undefined)
    assert.deepEqual(rerun.result.results.map((item) => item.id), failedIds)
    assert.equal(rerun.result.results[0].status, 'failed')
    const execRerun = execution.execs.at(-1)
    assert.deepEqual(execRerun.args.slice(-2), [
      '--test-name-pattern=^math fails intentionally$',
      'tests/math.test.ts',
    ])

    // ── 4) 单项通过 / 套件选择 ──
    const single = await gateway.testRun(
      'typescript#test',
      { root, items: ['tests/plain.test.js#test:js works'] },
      { timeoutMs: 60_000 },
    )
    assert.equal(single.result.status, 'passed')
    assert.deepEqual(single.result.results.map((item) => [item.id, item.status]), [
      ['tests/plain.test.js#test:js works', 'passed'],
    ])
    assert.deepEqual(execution.execs.at(-1).args.slice(-2), [
      '--test-name-pattern=^js works$',
      'tests/plain.test.js',
    ])

    const suite = await gateway.testRun(
      'typescript#test',
      { root, items: ['tests/math.test.ts#suite:math'] },
      { timeoutMs: 60_000 },
    )
    assert.equal(suite.result.status, 'failed')
    assert.ok(suite.result.results.length >= 4, JSON.stringify(suite.result.results))
    assert.ok(
      suite.result.results.every((item) => item.id.startsWith('tests/math.test.ts#test:math > ')),
      JSON.stringify(suite.result.results.map((item) => item.id)),
    )
    assert.ok(!suite.result.results.some((item) => item.id.includes('plain passes')))
    assert.equal(execution.execs.at(-1).args.at(-2), '--test-name-pattern=^math$')

    // ── 5) 未知 id：可读 invalid-request，不启动进程 ──
    const beforeUnknown = execution.execs.length
    const unknown = await gateway.testRun(
      'typescript#test',
      { root, items: ['tests/math.test.ts#test:math > does not exist', 'missing.test.ts'] },
      { timeoutMs: 60_000 },
    )
    assert.equal(unknown.result.status, 'failed')
    assert.equal(unknown.result.failure.code, 'invalid-request')
    assert.equal(execution.execs.length, beforeUnknown)

    // ── 6) 真实超时（慢用例 + 短 timeoutMs）：由执行底座杀进程，provider 返回可读 timeout ──
    await writeFile(
      join(root, 'tests', 'slow.test.ts'),
      `import test from 'node:test'\ntest('slow', async () => {\n  await new Promise((resolve) => setTimeout(resolve, 5000))\n})\n`,
    )
    platform.setSettings('typescript#test', 'global', { timeoutMs: 350 })
    const startedTimeout = Date.now()
    const timedOut = await gateway.testRun(
      'typescript#test',
      { root, items: ['tests/slow.test.ts'] },
      { timeoutMs: 20_000 },
    )
    const timeoutElapsed = Date.now() - startedTimeout
    assert.equal(timedOut.result.status, 'failed')
    assert.equal(timedOut.result.failure.code, 'timeout')
    assert.match(timedOut.result.failure.message, /timed out after 350ms/u)
    assert.ok(timeoutElapsed < 4_000, `timeout should interrupt the 5s test quickly (took ${String(timeoutElapsed)}ms)`)

    // ── 7) 真实取消（AbortSignal）：provider 返回 cancelled 结果而不是抛异常 ──
    platform.setSettings('typescript#test', 'global', { timeoutMs: 20_000 })
    const provider = platform.provider('typescript#test').implementation
    const controller = new AbortController()
    const startedCancel = Date.now()
    const runPromise = provider.run(
      { root, items: ['tests/slow.test.ts'] },
      {
        root,
        providerId: 'typescript#test',
        signal: controller.signal,
        log: () => {},
        execution: execution.port,
      },
    )
    setTimeout(() => controller.abort(), 150)
    const cancelled = await runPromise
    const cancelElapsed = Date.now() - startedCancel
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.failure.code, 'cancelled')
    assert.ok(cancelElapsed < 4_000, `abort should stop the 5s test quickly (took ${String(cancelElapsed)}ms)`)
  },
)

test(
  '★ 真实 Vitest v2：自动检测本地 Vitest、list --json 发现、TAP 全部运行、失败重跑 / 单项 / 套件、未知 id',
  {
    skip:
      !ENABLED
        ? 'set DSH_REAL_TS_TESTS=1 to run the real Vitest acceptance'
        : process.env.DSH_REAL_TS_VITEST_NODE_MODULES === undefined &&
            process.env.DSH_REAL_TS_VITEST_INSTALL !== '1'
          ? 'set DSH_REAL_TS_VITEST_NODE_MODULES to an installed vitest node_modules (or DSH_REAL_TS_VITEST_INSTALL=1 with network)'
          : false,
    timeout: 300_000,
  },
  async (t) => {
    const { LanguagePlatform, RoleGateway, createNodePorts, registerTypeScriptV2 } = await loadPlatform()
    const root = await makeProject('dsh-v2-real-vitest-', {
      'package.json': JSON.stringify({
        name: 'vitest-fixture',
        private: true,
        type: 'module',
        devDependencies: { vitest: '*' },
      }),
      'tsconfig.json': TSCONFIG,
      'src/sum.ts': SUM_TS,
      'tests/math.test.ts': VITEST_MATH_TS,
      'tests/plain.test.ts': VITEST_PLAIN_TS,
    })
    const nodeModules = process.env.DSH_REAL_TS_VITEST_NODE_MODULES
    if (nodeModules !== undefined) {
      // 工作区只读端口不跟随目录软链（安全边界），所以真实验收把已安装的
      // node_modules 复制进临时夹具（约 64MB），让项目事实与真实仓库一致。
      await cp(nodeModules, join(root, 'node_modules'), { recursive: true, dereference: true })
    } else {
      // 门控真实测试允许在临时目录安装依赖（不把 node_modules 放进仓库）。
      const exit = await new Promise((resolve) => {
        const child = spawn('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--loglevel=error', 'vitest'], {
          cwd: root,
          stdio: 'ignore',
          env: process.env,
        })
        child.on('error', () => resolve(null))
        child.on('close', (code) => resolve(code))
      })
      if (exit !== 0) {
        await rm(root, { recursive: true, force: true })
        t.skip('npm install vitest in the temporary fixture failed (no network?)')
        return
      }
    }
    sharedTempDir = root
    const execution = createRealExecutionPort()
    const platform = new LanguagePlatform({
      ports: createNodePorts({ execution: execution.port, readRoot: root }),
    })
    const registration = registerTypeScriptV2(platform)
    const gateway = new RoleGateway(platform, { defaultRoot: root })
    t.after(async () => {
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    platform.setSettings('typescript#test', 'global', { timeoutMs: 90_000 })
    // 不设置 runner（默认 auto）：package.json 的 vitest devDependency 驱动检测。
    const discovered = await gateway.testDiscover({ root, languageId: 'typescript' })
    assert.deepEqual(discovered.issues, [])
    assert.equal(discovered.items.length, 1)
    const group = discovered.items[0]
    assert.equal(group.providerId, 'typescript#test')
    assert.deepEqual(group.items.map((item) => [item.id, item.kind, item.label]), [
      ['tests/math.test.ts', 'file', 'math.test.ts'],
      ['tests/plain.test.ts', 'file', 'plain.test.ts'],
    ])
    assert.equal(execution.execs.length, 1, 'vitest discovery runs vitest list once')
    const listRequest = execution.execs[0]
    assert.equal(listRequest.command, process.execPath)
    assert.ok(
      listRequest.args[0].endsWith('/node_modules/vitest/vitest.mjs'),
      `expected auto-detected local Vitest entry, got ${JSON.stringify(listRequest.args)}`,
    )
    assert.deepEqual(listRequest.args.slice(1, 4), ['list', '--json', '--includeTaskLocation'])

    const mathFile = group.items[0]
    assert.deepEqual(mathFile.children.map((item) => [item.id, item.kind, item.label]), [
      ['tests/math.test.ts#suite:math', 'suite', 'math'],
    ])
    const mathSuite = mathFile.children[0]
    assert.deepEqual(mathSuite.children.map((item) => [item.id, item.kind, item.label]), [
      ['tests/math.test.ts#test:math > adds numbers', 'test', 'adds numbers'],
      ['tests/math.test.ts#test:math > fails intentionally', 'test', 'fails intentionally'],
      ['tests/math.test.ts#suite:math > inner', 'suite', 'inner'],
    ])
    assert.deepEqual(mathSuite.children[0].range, {
      start: { line: 4, character: 2 },
      end: { line: 4, character: 2 },
    })
    // it.skip 不在 vitest list 的发现输出里（Vitest 自身行为）；运行结果仍会带出 skipped。
    assert.ok(!mathSuite.children.some((item) => item.label === 'is skipped'))
    t.diagnostic(`vitest discovered: ${mathSuite.children.map((item) => item.id).join(', ')}`)

    // ── 全部运行：真实 Vitest TAP 输出映射 ──
    const all = await gateway.testRun('typescript#test', { root, items: [] }, { timeoutMs: 90_000 })
    const run = all.result
    assert.equal(run.status, 'failed')
    assert.equal(run.failure, undefined)
    assert.equal(typeof run.durationMs, 'number')
    assert.ok((run.outputTail ?? '').length > 0)
    const byId = new Map(run.results.map((item) => [item.id, item]))
    assert.equal(byId.get('tests/math.test.ts#test:math > adds numbers')?.status, 'passed')
    assert.equal(byId.get('tests/math.test.ts#test:math > is skipped')?.status, 'skipped')
    const failedId = 'tests/math.test.ts#test:math > fails intentionally'
    const failed = byId.get(failedId)
    assert.equal(failed?.status, 'failed')
    assert.match(failed?.message ?? '', /expected 3 to be 4/iu)
    assert.equal(byId.get('tests/math.test.ts#test:math > inner > deep test')?.status, 'passed')
    assert.equal(byId.get('tests/plain.test.ts#test:other passes')?.status, 'passed')
    assert.equal(execution.execs.length, 3, 'vitest run: discovery list + run (list + run)')
    const runRequest = execution.execs.at(-1)
    assert.ok(runRequest.args.includes('run') && runRequest.args.includes('--reporter=tap'))
    assert.ok(runRequest.args.includes('tests/math.test.ts') && runRequest.args.includes('tests/plain.test.ts'))
    t.diagnostic(`vitest all: ${run.results.map((item) => `${item.id}=${item.status}`).join(', ')}`)

    // ── 失败重跑 ──
    const expectedList = execution.execs.length
    const rerun = await gateway.testRun('typescript#test', { root, items: [failedId] }, { timeoutMs: 90_000 })
    assert.equal(rerun.result.status, 'failed')
    assert.deepEqual(rerun.result.results.map((item) => [item.id, item.status]), [[failedId, 'failed']])
    assert.equal(execution.execs.length, expectedList + 2, 'rerun: list + run')
    const rerunRequest = execution.execs.at(-1)
    assert.deepEqual(rerunRequest.args.slice(-3), ['tests/math.test.ts', '-t', '^math > fails intentionally$'])

    // ── 单项通过 ──
    const single = await gateway.testRun(
      'typescript#test',
      { root, items: ['tests/plain.test.ts#test:other passes'] },
      { timeoutMs: 90_000 },
    )
    assert.equal(single.result.status, 'passed')
    assert.deepEqual(single.result.results.map((item) => [item.id, item.status]), [
      ['tests/plain.test.ts#test:other passes', 'passed'],
    ])
    assert.deepEqual(execution.execs.at(-1).args.slice(-3), [
      'tests/plain.test.ts',
      '-t',
      '^other passes$',
    ])

    // ── 套件选择 ──
    const suite = await gateway.testRun(
      'typescript#test',
      { root, items: ['tests/math.test.ts#suite:math'] },
      { timeoutMs: 90_000 },
    )
    assert.equal(suite.result.status, 'failed')
    assert.ok(suite.result.results.length >= 4, JSON.stringify(suite.result.results))
    assert.ok(suite.result.results.every((item) => item.id.startsWith('tests/math.test.ts#test:math > ')))
    assert.ok(!suite.result.results.some((item) => item.id.includes('other passes')))
    assert.deepEqual(execution.execs.at(-1).args.slice(-3), [
      'tests/math.test.ts',
      '-t',
      '^math(?: > |$)',
    ])

    // ── 未知 id：不启动进程 ──
    const beforeUnknown = execution.execs.length
    const unknown = await gateway.testRun(
      'typescript#test',
      { root, items: ['missing.test.ts'] },
      { timeoutMs: 90_000 },
    )
    assert.equal(unknown.result.status, 'failed')
    assert.equal(unknown.result.failure.code, 'invalid-request')
    assert.equal(execution.execs.length, beforeUnknown)
  },
)

test.after(async () => {
  if (sharedTempDir !== undefined) {
    await rm(sharedTempDir, { recursive: true, force: true })
    sharedTempDir = undefined
  }
})
