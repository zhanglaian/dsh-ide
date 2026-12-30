/**
 * **Language Platform v2 真实 pytest 冒烟（env-gated）**。
 *
 * 真实链路：真实 `LanguagePlatform` + `registerPythonV2` + `RoleGateway` + 真实
 * child_process `ExecutionPort` → `python#test` provider → 真实 `python -m pytest`。
 *
 * 覆盖：
 * - `gateway.testDiscover({ root, languageId: 'python' })` 真实收集 `test_pass.py` /
 *   `test_fail.py`，返回 suite/test 树（node id 与 uri 正确）；
 * - `gateway.testRun('python#test', { root, items: [] })` 真实运行：一条通过、一条
 *   跳过、一条失败；断言 `TestRunResult` 的逐项状态、总状态、失败项 message、
 *   `outputTail`、`durationMs` 与退出码映射（失败项不填工具级 `failure`）；
 * - rerunFailed 语义：把失败项的 node id 作为 `items` 再跑，只执行该项（执行端口记录的
 *   argv 佐证）；只跑通过项则整体 `passed`；
 * - pytest 退出码 5（未收集到测试）→ `{ status: 'passed', results: [] }`；
 * - 设置注入 `command` 为真实 `python3`（默认命令名 `python` 在测试机可能不存在）。
 *
 * ## 环境变量与默认候选路径
 *
 * - `DSH_REAL_PYTEST=1`（必需）：未设置时整个测试 skip，不假报 PASS；
 * - `DSH_REAL_PYTEST_PYTHON`（可选）：运行 pytest 的 Python；默认 `/usr/bin/python3`
 *   （本机 pytest 8.4.2 由 `pip --user` 安装，`python3 -m pytest` 可直接导入）；
 * - `PATH` 若需 pytest 可执行脚本，可前置 `$HOME/Library/Python/3.9/bin`；本测试用
 *   `python3 -m pytest`，不依赖该目录。
 *
 * 跑法（仓库根目录）：
 *
 * ```bash
 * DSH_REAL_PYTEST=1 node --test packages/languages/dsh-ide-lang-python/test/real-v2-pytest.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_PYTEST === '1'
const PYTHON = process.env.DSH_REAL_PYTEST_PYTHON ?? '/usr/bin/python3'

/**
 * 测试用最小 `ExecutionPort`（仅测试使用 node:child_process；生产代码不 spawn）。
 * 记录每次 exec 的请求（用于断言 items 确实只传给 pytest 选定项）。
 */
function createRecordingExecutionPort() {
  const execs = []
  return {
    execs,
    port: {
      async exec(request) {
        execs.push(request)
        return await new Promise((resolve) => {
          const startedAt = Date.now()
          const child = spawn(request.command, request.args ?? [], {
            cwd: request.cwd,
            env: { ...process.env, ...(request.env ?? {}) },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          const out = []
          const err = []
          let timedOut = false
          child.stdout.on('data', (chunk) => out.push(chunk))
          child.stderr.on('data', (chunk) => err.push(chunk))
          const signal = request.signal
          const onAbort = () => child.kill('SIGKILL')
          if (signal !== undefined) {
            if (signal.aborted) child.kill('SIGKILL')
            else signal.addEventListener('abort', onAbort, { once: true })
          }
          const timer =
            typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
              ? setTimeout(() => {
                  timedOut = true
                  child.kill('SIGKILL')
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
              ...(exitSignal ? { signal: exitSignal } : {}),
              stdout: Buffer.concat(out).toString('utf8'),
              stderr: `${Buffer.concat(err).toString('utf8')}${extraError === undefined ? '' : String(extraError)}`,
              durationMs: Date.now() - startedAt,
              ...(timedOut ? { timedOut: true } : {}),
              ...(signal?.aborted ? { cancelled: true } : {}),
            })
          }
          child.on('error', (error) => finish(1, undefined, error))
          child.on('close', (code, exitSignal) => finish(code, exitSignal))
        })
      },
      async start() {
        throw new Error('start() is not used by the pytest provider')
      },
    },
  }
}

const TEST_PASS = `import pytest


def test_ok():
    assert 1 + 1 == 2


@pytest.mark.skip(reason="intentionally skipped")
def test_skip():
    assert False
`

const TEST_FAIL = `def test_bad():
    assert 1 == 2, "one is not two"
`

test(
  '★ 真实 pytest v2 冒烟：testDiscover 收集真实用例，testRun 解析 passed/failed/skipped、输出尾与退出码映射，items 只重跑失败项',
  { skip: ENABLED ? false : 'set DSH_REAL_PYTEST=1 to run the real pytest v2 acceptance' },
  async (t) => {
    try {
      await access(PYTHON)
    } catch {
      t.skip(`no python interpreter at ${PYTHON} (set DSH_REAL_PYTEST_PYTHON)`)
      return
    }
    const probe = await new Promise((resolve) => {
      const child = spawn(PYTHON, ['-m', 'pytest', '--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
      const out = []
      child.stdout.on('data', (chunk) => out.push(chunk))
      child.on('error', () => resolve({ code: null, text: '' }))
      child.on('close', (code) => resolve({ code, text: Buffer.concat(out).toString('utf8') }))
    })
    if (probe.code !== 0) {
      t.skip(`pytest is not importable by ${PYTHON} -m pytest`)
      return
    }

    const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
    const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')
    const { registerPythonV2 } = await import('../lib/v2/register.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-v2-real-pytest-'))
    await writeFile(join(root, 'test_pass.py'), TEST_PASS)
    await writeFile(join(root, 'test_fail.py'), TEST_FAIL)
    await mkdir(join(root, 'empty'))

    const execution = createRecordingExecutionPort()
    const platform = new LanguagePlatform({ ports: { execution: execution.port } })
    const registration = registerPythonV2(platform)
    const gateway = new RoleGateway(platform, { defaultRoot: root })
    t.after(async () => {
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })

    assert.equal(platform.reconcile('python').ok, true)
    assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'python', capability: 'discover' }), [
      'python#test',
    ])
    assert.equal(platform.portsFor('python#test').execution, execution.port)
    platform.setSettings('python#test', 'global', { command: PYTHON, timeoutMs: 90_000 })
    assert.equal(platform.settingsOf('python#test').value.command, PYTHON)

    // ── 1) 真实发现 ──
    const discovered = await gateway.testDiscover({ root, languageId: 'python' })
    assert.deepEqual(discovered.issues, [])
    assert.equal(discovered.items.length, 1)
    const pythonItems = discovered.items[0]
    assert.equal(pythonItems.providerId, 'python#test')
    const suites = new Map(pythonItems.items.map((item) => [item.id, item]))
    assert.equal(pythonItems.items.length, 2, JSON.stringify(pythonItems.items))
    assert.equal(suites.get('test_pass.py')?.kind, 'suite')
    assert.equal(suites.get('test_pass.py')?.uri, 'test_pass.py')
    assert.equal(suites.get('test_pass.py')?.label, 'test_pass.py')
    assert.deepEqual(
      suites.get('test_pass.py').children.map((item) => item.id),
      ['test_pass.py::test_ok', 'test_pass.py::test_skip'],
    )
    assert.equal(suites.get('test_fail.py')?.kind, 'suite')
    assert.deepEqual(
      suites.get('test_fail.py').children.map((item) => item.id),
      ['test_fail.py::test_bad'],
    )
    assert.equal(execution.execs.length, 1)
    assert.deepEqual(execution.execs[0].args, ['-m', 'pytest', '--collect-only', '-q'])
    assert.equal(execution.execs[0].cwd, root)
    t.diagnostic(`discovered: ${[...suites.keys()].join(', ')}`)

    // ── 2) 全部运行：通过 / 跳过 / 失败 + 退出码 1 映射 ──
    const all = await gateway.testRun('python#test', { root, items: [] }, { timeoutMs: 90_000 })
    assert.equal(all.providerId, 'python#test')
    const run = all.result
    assert.equal(run.status, 'failed')
    assert.equal(run.failure, undefined, 'per-test failure must not populate tool-level failure')
    assert.equal(typeof run.durationMs, 'number')
    assert.ok((run.outputTail ?? '').length > 0, 'run result must carry outputTail from real pytest output')
    assert.match(run.outputTail, /test_bad|failed|FAILED/u)
    const byId = new Map(run.results.map((item) => [item.id, item]))
    assert.equal(byId.get('test_pass.py::test_ok')?.status, 'passed')
    assert.equal(byId.get('test_pass.py::test_skip')?.status, 'skipped')
    assert.equal(byId.get('test_fail.py::test_bad')?.status, 'failed')
    assert.match(
      byId.get('test_fail.py::test_bad')?.message ?? '',
      /one is not two/u,
      'failed test should carry the assertion message parsed from pytest output',
    )
    const execAll = execution.execs.at(-1)
    assert.deepEqual(execAll.args, ['-m', 'pytest', '-v', '--tb=short'])
    assert.equal(execAll.cwd, root)
    t.diagnostic(
      `all tests: ${run.results.map((item) => `${item.id}=${item.status}`).join(', ')}`,
    )

    // ── 3) rerunFailed 语义：仅把失败 node id 作为 items 传入，只跑那一项 ──
    const failedIds = run.results.filter((item) => item.status === 'failed').map((item) => item.id)
    assert.deepEqual(failedIds, ['test_fail.py::test_bad'])
    const rerun = await gateway.testRun('python#test', { root, items: failedIds }, { timeoutMs: 90_000 })
    assert.equal(rerun.result.status, 'failed')
    assert.equal(rerun.result.results.length, 1)
    assert.equal(rerun.result.results[0].id, 'test_fail.py::test_bad')
    assert.equal(rerun.result.results[0].status, 'failed')
    assert.ok((rerun.result.outputTail ?? '').length > 0)
    assert.deepEqual(execution.execs.at(-1).args, ['-m', 'pytest', '-v', '--tb=short', 'test_fail.py::test_bad'])

    // 只跑通过项：退出码 0 → 整体 passed，仅一条结果。
    const passOnly = await gateway.testRun(
      'python#test',
      { root, items: ['test_pass.py::test_ok'] },
      { timeoutMs: 90_000 },
    )
    assert.equal(passOnly.result.status, 'passed')
    assert.equal(passOnly.result.results.length, 1)
    assert.equal(passOnly.result.results[0].id, 'test_pass.py::test_ok')
    assert.equal(passOnly.result.results[0].status, 'passed')
    assert.ok((passOnly.result.outputTail ?? '').includes('1 passed'))

    // ── 4) 退出码 5（未收集到测试）→ passed + 空结果，不是失败 ──
    const empty = await gateway.testRun(
      'python#test',
      { root: join(root, 'empty'), items: [] },
      { timeoutMs: 90_000 },
    )
    assert.equal(empty.result.status, 'passed')
    assert.deepEqual(empty.result.results, [])
    assert.ok((empty.result.outputTail ?? '').includes('no tests ran'))
  },
)
