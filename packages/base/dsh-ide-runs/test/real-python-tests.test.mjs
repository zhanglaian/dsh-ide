/**
 * **Tests 工具窗后端的真实 Python pytest 验证（env-gated）**。
 *
 * 真实链路：`RunsService.testDiscover / testRun / testCancel` → 假 `this`（真
 * `devtoolsRoleGateway` / `devtoolsLanguagePlatform`）→ 真实 `RoleGateway` → 真实
 * `LanguagePlatform` + `registerPythonV2` → `python#test` provider → 真实
 * `python -m pytest`（子进程由测试用的最小 ExecutionPort 起）。
 *
 * 覆盖：
 * - discover：真实 `pytest --collect-only -q` → providers / suite / test 树，每级
 *   providerId、label、kind、uri、children；
 * - run all：`items: []` → passed / skipped / failed 逐项状态、失败 message、
 *   durationMs、outputTail；逐项失败不填工具级 failure；
 * - rerun failed：只把最近失败的 node id 原样作为 items 再跑；
 * - suite（file id）/ 单项（node id）运行；
 * - 取消：慢测试进行中 `testCancel` → cancelled 结果（真实子进程被杀）。
 *
 * `.fixtures/python-real` 只有 FastAPI 应用、没有测试文件，所以这里在临时目录写
 * pytest fixture（test_pass.py / test_fail.py / test_slow.py）。
 *
 * ## 环境变量
 * - `DSH_REAL_PYTEST=1` 必需（否则 skip，不假报通过）；
 * - `DSH_REAL_PYTEST_PYTHON` 可选，默认 `/usr/bin/python3`（需 `-m pytest` 可用）。
 *
 * 跑法（仓库根目录，先编译 runs host：`cd packages/base/dsh-ide-runs && npx tsc -p tsconfig.json`）：
 * ```bash
 * DSH_REAL_PYTEST=1 node --test packages/base/dsh-ide-runs/test/real-python-tests.test.mjs
 * ```
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const ENABLED = process.env.DSH_REAL_PYTEST === '1'
const PYTHON = process.env.DSH_REAL_PYTEST_PYTHON ?? '/usr/bin/python3'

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

const TEST_SLOW = `import time


def test_slow():
    time.sleep(30)
`

/**
 * 最小的真实 ExecutionPort（仅测试使用 node:child_process；生产代码不 spawn）。
 * @returns `{ port, execs, closeAll }`。
 */
function createExecutionPort() {
  const execs = []
  const children = new Set()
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
          children.add(child)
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
            typeof request.timeoutMs === 'number' &&
            Number.isFinite(request.timeoutMs) &&
            request.timeoutMs > 0
              ? setTimeout(() => {
                  timedOut = true
                  child.kill('SIGKILL')
                }, request.timeoutMs)
              : undefined
          let settled = false
          const finish = (exitCode, exitSignal, extraError) => {
            if (settled) return
            settled = true
            children.delete(child)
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
    closeAll() {
      for (const child of children) child.kill('SIGKILL')
      children.clear()
    },
  }
}

/**
 * 跑一个一次性子进程并收 stdout（环境探测用）。
 * @param argv - 命令与参数。
 * @returns code 与文本。
 */
function probe(argv) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
    const out = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.on('error', () => resolve({ code: null, text: '' }))
    child.on('close', (code) => resolve({ code, text: Buffer.concat(out).toString('utf8') }))
  })
}

test(
  '★ 真实 pytest 经 RunsService.testDiscover / testRun / testCancel：发现 → 全量运行 → 重跑失败 → suite/单项 → 取消',
  { skip: ENABLED ? false : 'set DSH_REAL_PYTEST=1 to run the real Python pytest acceptance' },
  async (t) => {
    try {
      await access(PYTHON)
    } catch {
      t.skip(`no python interpreter at ${PYTHON} (set DSH_REAL_PYTEST_PYTHON)`)
      return
    }
    const version = await probe([PYTHON, '-m', 'pytest', '--version'])
    if (version.code !== 0) {
      t.skip(`pytest is not importable by ${PYTHON} -m pytest`)
      return
    }

    const { LanguagePlatform } = await import('../../dsh-ide-languages/lib/host/kernel.js')
    const { RoleGateway } = await import('../../dsh-ide-languages/lib/host/role-gateway.js')
    const { registerPythonV2 } = await import('../../../languages/dsh-ide-lang-python/lib/v2/register.js')
    const { RunsService } = await import('../lib/service.js')
    const { TestRunCoordinator } = await import('../lib/tests/runner.js')

    const root = await mkdtemp(join(tmpdir(), 'dsh-runs-real-pytest-'))
    await writeFile(join(root, 'test_pass.py'), TEST_PASS)
    await writeFile(join(root, 'test_fail.py'), TEST_FAIL)

    const execution = createExecutionPort()
    const platform = new LanguagePlatform({ ports: { execution: execution.port } })
    const registration = registerPythonV2(platform)
    t.after(async () => {
      execution.closeAll()
      registration.dispose()
      platform.dispose()
      await rm(root, { recursive: true, force: true })
    })
    assert.equal(platform.reconcile('python').ok, true)
    assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'python', capability: 'discover' }), [
      'python#test',
    ])
    platform.setSettings('python#test', 'global', { command: PYTHON, timeoutMs: 90_000 })
    const gateway = new RoleGateway(platform, { defaultRoot: root })

    // 以 service.ts 的远端方法期待的最小 `this` 调用（真网关 + 真平台）。
    const logs = []
    const service = {
      ctx: {
        get(name) {
          if (name === 'devtoolsRoleGateway') return gateway
          if (name === 'devtoolsLanguagePlatform') return platform
          return undefined
        },
      },
      testRuns: new TestRunCoordinator(),
      log: {
        debug(message) {
          logs.push(message)
        },
        info(message) {
          logs.push(message)
        },
        warn(message) {
          logs.push(message)
        },
      },
    }
    const scope = { sessionId: 'real-pytest-session', workspaceRoot: root }

    // ── 1) 真实发现 ──
    const discovered = await RunsService.prototype.testDiscover.call(service, scope, {})
    assert.deepEqual(discovered.issues, [])
    const python = discovered.providers.find((provider) => provider.providerId === 'python#test')
    assert.ok(python, '发现结果里必须有 python#test')
    assert.equal(typeof python.label, 'string')
    assert.ok(python.label.length > 0, 'provider 展示名来自平台 descriptor.name')
    assert.equal(python.items.length, 2, JSON.stringify(python.items))
    const suites = new Map(python.items.map((item) => [item.id, item]))
    for (const suiteId of ['test_pass.py', 'test_fail.py']) {
      const suite = suites.get(suiteId)
      assert.ok(suite, `缺少 suite ${suiteId}`)
      assert.equal(suite.providerId, 'python#test')
      assert.equal(suite.kind, 'suite')
      assert.equal(suite.label, suiteId)
      assert.equal(suite.uri, suiteId)
      assert.ok(suite.children.length > 0)
      assert.ok(suite.children.every((child) => child.providerId === 'python#test'))
    }
    assert.deepEqual(
      suites.get('test_pass.py').children.map((item) => item.id),
      ['test_pass.py::test_ok', 'test_pass.py::test_skip'],
    )
    assert.deepEqual(
      suites.get('test_fail.py').children.map((item) => item.id),
      ['test_fail.py::test_bad'],
    )
    assert.equal(execution.execs.at(-1).cwd, root)
    assert.deepEqual(execution.execs.at(-1).args, ['-m', 'pytest', '--collect-only', '-q'])
    t.diagnostic(`discovered: ${[...suites.keys()].join(', ')}`)

    // ── 2) 运行全部：真实 pytest -v --tb=short ──
    const all = await RunsService.prototype.testRun.call(service, scope, {
      providerId: 'python#test',
      items: [],
      requestId: 'real-all',
    })
    assert.equal(all.providerId, 'python#test')
    assert.equal(all.requestId, 'real-all')
    assert.equal(all.result.status, 'failed')
    assert.equal(all.result.failure, undefined, '逐项失败不填工具级 failure')
    assert.equal(typeof all.result.durationMs, 'number')
    assert.ok((all.result.outputTail ?? '').length > 0)
    assert.match(all.result.outputTail, /test_bad|FAILED|failed/u)
    const byId = new Map(all.result.results.map((item) => [item.id, item]))
    assert.equal(byId.get('test_pass.py::test_ok')?.status, 'passed')
    assert.equal(byId.get('test_pass.py::test_skip')?.status, 'skipped')
    assert.equal(byId.get('test_fail.py::test_bad')?.status, 'failed')
    assert.match(byId.get('test_fail.py::test_bad')?.message ?? '', /one is not two/u)
    const allExec = execution.execs.at(-1)
    assert.equal(allExec.cwd, root)
    assert.deepEqual(allExec.args, ['-m', 'pytest', '-v', '--tb=short'])
    t.diagnostic(
      `all: ${all.result.results.map((item) => `${item.id}=${item.status}`).join(', ')}`,
    )

    // ── 3) 重跑失败：只把失败 node id 作为 items ──
    const failedIds = all.result.results
      .filter((item) => item.status === 'failed')
      .map((item) => item.id)
    assert.deepEqual(failedIds, ['test_fail.py::test_bad'])
    const rerun = await RunsService.prototype.testRun.call(service, scope, {
      providerId: 'python#test',
      items: failedIds,
      requestId: 'real-rerun',
    })
    assert.equal(rerun.requestId, 'real-rerun')
    assert.equal(rerun.result.status, 'failed')
    assert.deepEqual(rerun.result.results.map((item) => item.id), ['test_fail.py::test_bad'])
    assert.equal(rerun.result.results[0].status, 'failed')
    assert.ok((rerun.result.outputTail ?? '').length > 0)
    assert.deepEqual(execution.execs.at(-1).args, [
      '-m',
      'pytest',
      '-v',
      '--tb=short',
      'test_fail.py::test_bad',
    ])
    t.diagnostic(`rerun failed: ${failedIds.join(', ')}`)

    // ── 4) suite（文件 id）与单项（node id）──
    const passSuite = await RunsService.prototype.testRun.call(service, scope, {
      providerId: 'python#test',
      items: ['test_pass.py'],
    })
    assert.equal('requestId' in passSuite, false)
    assert.equal(passSuite.result.status, 'passed')
    assert.deepEqual(
      passSuite.result.results.map((item) => [item.id, item.status]),
      [
        ['test_pass.py::test_ok', 'passed'],
        ['test_pass.py::test_skip', 'skipped'],
      ],
    )
    assert.deepEqual(execution.execs.at(-1).args, ['-m', 'pytest', '-v', '--tb=short', 'test_pass.py'])

    const passOne = await RunsService.prototype.testRun.call(service, scope, {
      providerId: 'python#test',
      items: ['test_pass.py::test_ok'],
    })
    assert.equal(passOne.result.status, 'passed')
    assert.deepEqual(passOne.result.results.map((item) => item.id), ['test_pass.py::test_ok'])
    assert.ok((passOne.result.outputTail ?? '').includes('1 passed'))
    assert.deepEqual(execution.execs.at(-1).args, [
      '-m',
      'pytest',
      '-v',
      '--tb=short',
      'test_pass.py::test_ok',
    ])

    // ── 5) 真实取消：慢测试运行中 testCancel → cancelled ──
    // （慢测试文件在取消前才写入，避免「运行全部」步骤等它 30 秒。）
    await writeFile(join(root, 'test_slow.py'), TEST_SLOW)
    const slow = RunsService.prototype.testRun.call(service, scope, {
      providerId: 'python#test',
      items: ['test_slow.py::test_slow'],
      requestId: 'real-cancel',
    })
    // 等 pytest 子进程真的起来（exec 记录出现）再取消。
    const deadline = Date.now() + 5_000
    while (
      !execution.execs.some((entry) => (entry.args ?? []).includes('test_slow.py::test_slow')) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(
      execution.execs.some((entry) => (entry.args ?? []).includes('test_slow.py::test_slow')),
      '慢测试的 pytest 子进程没有起来',
    )
    // 别的会话取消不到
    const otherScope = { sessionId: 'another-session', workspaceRoot: root }
    assert.deepEqual(await RunsService.prototype.testCancel.call(service, otherScope, 'real-cancel'), {
      cancelled: false,
    })
    assert.deepEqual(await RunsService.prototype.testCancel.call(service, scope, 'real-cancel'), {
      cancelled: true,
    })
    const cancelled = await slow
    assert.equal(cancelled.result.status, 'cancelled')
    assert.equal(cancelled.result.cancelled, true)
    assert.equal(cancelled.requestId, 'real-cancel')
    assert.deepEqual(await RunsService.prototype.testCancel.call(service, scope, 'real-cancel'), {
      cancelled: false,
    })
    t.diagnostic(`cancel: status=${cancelled.result.status} failure=${cancelled.result.failure?.code ?? '-'}`)

    // 取消之后同一 provider 仍能正常跑（不残留坏状态）
    const after = await RunsService.prototype.testRun.call(service, scope, {
      providerId: 'python#test',
      items: ['test_pass.py::test_ok'],
    })
    assert.equal(after.result.status, 'passed')
    assert.ok(logs.some((line) => line.includes('tests: discover')))
    assert.ok(logs.some((line) => line.includes('tests: run provider=python#test')))

    // ── 6) 权限：没有 execution 端口（process.exec 未授权）→ 发现记 issue、运行返回可读失败，不启动任何进程 ──
    const noExecPlatform = new LanguagePlatform({})
    const noExecRegistration = registerPythonV2(noExecPlatform)
    try {
      assert.equal(noExecPlatform.reconcile('python').ok, true)
      noExecPlatform.setSettings('python#test', 'global', { command: PYTHON, timeoutMs: 1_000 })
      const noExecGateway = new RoleGateway(noExecPlatform, { defaultRoot: root })
      const noExecService = {
        ctx: {
          get(name) {
            if (name === 'devtoolsRoleGateway') return noExecGateway
            if (name === 'devtoolsLanguagePlatform') return noExecPlatform
            return undefined
          },
        },
        testRuns: new TestRunCoordinator(),
        log: { debug() {}, info() {}, warn() {} },
      }
      const execCountBefore = execution.execs.length
      const deniedDiscover = await RunsService.prototype.testDiscover.call(noExecService, scope, {})
      assert.deepEqual(deniedDiscover.providers, [])
      assert.equal(deniedDiscover.issues.length, 1)
      assert.equal(deniedDiscover.issues[0].providerId, 'python#test')
      assert.equal(deniedDiscover.issues[0].code, 'permission-denied')
      assert.match(deniedDiscover.issues[0].message, /execution port|process\.exec/u)
      const deniedRun = await RunsService.prototype.testRun.call(noExecService, scope, {
        providerId: 'python#test',
        items: [],
        requestId: 'denied',
      })
      assert.equal(deniedRun.result.status, 'failed')
      assert.deepEqual(deniedRun.result.results, [])
      assert.equal(deniedRun.result.failure.domain, 'permission')
      assert.equal(deniedRun.result.failure.code, 'permission-denied')
      assert.equal(deniedRun.result.failure.providerId, 'python#test')
      assert.match(deniedRun.result.failure.message, /process\.exec|execution port/u)
      assert.equal(execution.execs.length, execCountBefore, '无 execution 权限时不能起任何执行进程')
      t.diagnostic(`permission: discover issue=${deniedDiscover.issues[0].code} run failure=${deniedRun.result.failure.code}`)
    } finally {
      noExecRegistration.dispose()
      noExecPlatform.dispose()
    }
  },
)
