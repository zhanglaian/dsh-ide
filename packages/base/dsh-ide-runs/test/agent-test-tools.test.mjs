/**
 * Batch 2 D：测试 / 调试 Agent 工具回归。
 *
 * 覆盖：
 * - 注册：真实 `defineTool`（经 `lib/tools/tests.js` / `lib/tools/debug.js`）注册 5 个固定名称，
 *   schema 合法、只读工具并发安全、不注册任何 D3 调试控制工具；缺 tools 服务安静降级；
 * - `ide_tests_list`：工作区相对路径校验（绝对 / `..` / 越界）、发现请求、树 / issues 有界裁剪、
 *   未知 / provider 失败 / 无 provider；
 * - `ide_test_run`：异步立即返回 runId、requestId 唯一、items 原样、同步抛错可读、异步 reject 记录失败；
 * - `ide_test_result`：running / done / failed / cancelled、失败项前 N 条、outputTail 裁剪、truncated、
 *   未知 / 跨会话句柄可读失败；
 * - `ide_test_cancel`：未知 / 跨会话不抛、调用 service.testCancel、结果 cancelled；
 * - 有界记录：单会话上限淘汰与全运行中拒绝、按会话隔离；
 * - 卸载清理：取消进行中的运行并清空记录；
 * - 真实 `RunsService.prototype.testDiscover/testRun/testCancel` + `TestRunCoordinator` 组合；
 * - `ide_debug_state`：真实 detached 快照、paused 快照裁剪、detached 空状态、服务异常可读失败。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  registerTestTools,
  MAX_TEST_RECORDS_PER_SESSION,
  MAX_TEST_FAILURES,
  MAX_TEST_FAILURE_OUTPUT_CHARS,
  MAX_TEST_OUTPUT_TAIL_CHARS,
  MAX_TEST_RENDER_CHARS,
  MAX_DISCOVERY_PROVIDERS,
  MAX_DISCOVERY_NODES_PER_PROVIDER,
  MAX_DISCOVERY_ISSUES,
} = await import('../lib/tools/tests.js')
const {
  registerDebugTools,
  MAX_DEBUG_BREAKPOINTS,
  MAX_DEBUG_THREADS,
  MAX_DEBUG_FRAMES,
  MAX_DEBUG_VARIABLES,
  MAX_DEBUG_OUTPUT,
  MAX_DEBUG_TEXT_CHARS,
  MAX_DEBUG_RENDER_CHARS,
} = await import('../lib/tools/debug.js')
const { RunsService } = await import('../lib/service.js')
const { TestRunCoordinator } = await import('../lib/tests/runner.js')

// ───────────────────────────── 测试辅助 ─────────────────────────────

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
    tools,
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

/** 最小 ToolRunContext：agentScope 只读 agent.session.header 与 signal。 */
function fakeExec(sessionId = 'sess-1', cwd = '/workspace/a') {
  return {
    callId: 'call-1',
    name: 'test',
    arguments: {},
    agent: { session: { header: { id: sessionId, cwd } } },
    signal: new AbortController().signal,
    deferContext() {},
    concludeTurn() {},
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function tick() {
  await new Promise((resolve) => setImmediate(resolve))
}

function fakeTestService(handlers = {}) {
  const calls = { discover: [], run: [], cancel: [] }
  return {
    calls,
    service: {
      async testDiscover(scope, request) {
        calls.discover.push({ scope, request })
        if (handlers.discover !== undefined) return await handlers.discover(scope, request)
        return { providers: [], issues: [] }
      },
      testRun(scope, request) {
        calls.run.push({ scope, request })
        if (handlers.run !== undefined) return handlers.run(scope, request)
        return Promise.resolve({ providerId: request.providerId, result: { status: 'passed', results: [] } })
      },
      async testCancel(scope, requestId) {
        calls.cancel.push({ scope, requestId })
        if (handlers.cancel !== undefined) return await handlers.cancel(scope, requestId)
        return { cancelled: false }
      },
    },
  }
}

function setupTestTools(handlers = {}) {
  const captured = captureTools()
  const fake = fakeTestService(handlers)
  const handle = registerTestTools(captured.ctx, fake.service)
  return {
    ...captured,
    ...fake,
    handle,
    list: captured.tool('ide_tests_list'),
    run: captured.tool('ide_test_run'),
    result: captured.tool('ide_test_result'),
    cancel: captured.tool('ide_test_cancel'),
  }
}

// ───────────────────────────── 注册守卫 ─────────────────────────────

test('真实 defineTool 注册 5 个固定工具；只读工具并发安全；不注册 D3 控制工具', () => {
  const captured = captureTools()
  const testHandle = registerTestTools(captured.ctx, {})
  const debugHandle = registerDebugTools(captured.ctx, {})
  assert.deepEqual(
    [...captured.tools.keys()].sort(),
    ['ide_debug_state', 'ide_test_cancel', 'ide_test_result', 'ide_test_run', 'ide_tests_list'].sort(),
  )
  assert.equal(captured.tools.size, 5)
  for (const tool of captured.tools.values()) {
    assert.equal(typeof tool.name, 'string')
    assert.notEqual(tool.name, '')
    assert.equal(typeof tool.description, 'string')
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(typeof tool.output.schema, 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(tool.output.schema.additionalProperties, false)
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }
  // 只读工具声明并发安全（经 defineTool 包装后先校验参数）。
  assert.equal(captured.tool('ide_tests_list').isConcurrencySafe({}), true)
  assert.equal(captured.tool('ide_test_result').isConcurrencySafe({ runId: 'x' }), true)
  assert.equal(captured.tool('ide_debug_state').isConcurrencySafe({}), true)
  // 执行 / 变更类工具不声明并发安全。
  assert.equal(captured.tool('ide_test_run').isConcurrencySafe, undefined)
  assert.equal(captured.tool('ide_test_cancel').isConcurrencySafe, undefined)
  // D3（attach / step / evaluate / 断点编辑）本批没有注册任何控制工具。
  for (const name of captured.tools.keys()) {
    assert.doesNotMatch(name, /attach|step|evaluate|breakpoint|continue|pause/iu)
  }
  testHandle.dispose()
  debugHandle.dispose()
  assert.equal(captured.tools.size, 0)
})

test('缺少 tools 服务时安静降级（不抛错、不产生工具）', () => {
  const testHandle = registerTestTools({}, {})
  const debugHandle = registerDebugTools({}, {})
  assert.equal(typeof testHandle.dispose, 'function')
  assert.equal(typeof debugHandle.dispose, 'function')
  assert.doesNotThrow(() => testHandle.dispose())
  assert.doesNotThrow(() => debugHandle.dispose())
  // 只有 ctx.get('tools') 的宿主同样可用。
  const registered = []
  const getOnly = {
    get(name) {
      if (name === 'tools') {
        return {
          register(tool) {
            registered.push(tool.name)
            return () => {}
          },
        }
      }
      return undefined
    },
  }
  registerTestTools(getOnly, {})
  registerDebugTools(getOnly, {})
  assert.deepEqual(registered.sort(), [
    'ide_debug_state',
    'ide_test_cancel',
    'ide_test_result',
    'ide_test_run',
    'ide_tests_list',
  ].sort())
})

// ───────────────────────────── ide_tests_list ─────────────────────────────

test('ide_tests_list：校验工作区相对路径、转发发现请求、返回树与 issues', async () => {
  const t = setupTestTools({
    discover: async () => ({
      providers: [
        {
          providerId: 'python#test',
          label: 'Python tests',
          items: [
            {
              providerId: 'python#test',
              id: 'tests/test_a.py',
              label: 'test_a.py',
              kind: 'suite',
              uri: 'tests/test_a.py',
              children: [
                {
                  providerId: 'python#test',
                  id: 'tests/test_a.py::test_ok',
                  label: 'test_ok',
                  kind: 'test',
                  uri: 'tests/test_a.py',
                },
              ],
            },
          ],
        },
      ],
      issues: [{ providerId: 'ts#test', code: 'discovery-failed', message: 'no runner' }],
    }),
  })
  try {
    const exec = fakeExec('sess-1', '/workspace/a')
    const value = await t.list.execute({ path: 'tests', languageId: ' python ' }, exec)
    assert.equal(value.ok, true)
    assert.equal(value.truncated, false)
    assert.deepEqual(value.providers, [
      {
        providerId: 'python#test',
        label: 'Python tests',
        items: [
          {
            providerId: 'python#test',
            id: 'tests/test_a.py',
            label: 'test_a.py',
            kind: 'suite',
            uri: 'tests/test_a.py',
            children: [
              {
                providerId: 'python#test',
                id: 'tests/test_a.py::test_ok',
                label: 'test_ok',
                kind: 'test',
                uri: 'tests/test_a.py',
              },
            ],
          },
        ],
      },
    ])
    assert.deepEqual(value.issues, [{ providerId: 'ts#test', code: 'discovery-failed', message: 'no runner' }])
    assert.equal(t.calls.discover.length, 1)
    assert.equal(t.calls.discover[0].scope.sessionId, 'sess-1')
    assert.equal(t.calls.discover[0].scope.workspaceRoot, '/workspace/a')
    assert.deepEqual(t.calls.discover[0].request, { uri: 'tests', languageId: 'python' })

    const rendered = t.list.output.render({ path: 'tests' }, value)[0].text
    assert.match(rendered, /python#test/)
    assert.match(rendered, /tests\/test_a\.py::test_ok/)
    assert.match(rendered, /no runner/)

    // 省略 path/languageId 时请求是空对象；只有 languageId 时不带 uri。
    await t.list.execute({}, exec)
    assert.deepEqual(t.calls.discover.at(-1).request, {})
    await t.list.execute({ languageId: 'python' }, exec)
    assert.deepEqual(t.calls.discover.at(-1).request, { languageId: 'python' })
  } finally {
    t.handle.dispose()
  }
})

test('ide_tests_list：拒绝绝对路径、.. 与越界，不调用服务', async () => {
  const t = setupTestTools()
  try {
    const exec = fakeExec('sess-1', '/workspace/a')
    for (const path of ['/etc/passwd', '../outside', 'tests/../../outside', 'C:/Windows', '..\\outside', '']) {
      const value = await t.list.execute({ path }, exec)
      assert.equal(value.ok, false, `path ${JSON.stringify(path)} should be rejected`)
      assert.equal(value.failure.code, 'invalid-path')
      assert.equal(typeof value.failure.message, 'string')
      assert.notEqual(value.failure.message, '')
      assert.deepEqual(value.providers, [])
      assert.deepEqual(value.issues, [])
    }
    assert.equal(t.calls.discover.length, 0)
    // 合法相对路径会被规范化（测试路径路由给的是工作区相对路径）。
    await t.list.execute({ path: 'tests/./a.py' }, exec)
    assert.deepEqual(t.calls.discover[0].request, { uri: 'tests/a.py' })
  } finally {
    t.handle.dispose()
  }
})

test('ide_tests_list：无 provider 安静返回空；服务异常返回可读 failure；树与 issues 有界裁剪', async () => {
  const t = setupTestTools({
    discover: async () => ({ providers: [], issues: [] }),
  })
  try {
    const exec = fakeExec()
    const empty = await t.list.execute({}, exec)
    assert.deepEqual(empty, { ok: true, providers: [], issues: [], truncated: false })
    assert.match(t.list.output.render({}, empty)[0].text, /No test providers/i)
  } finally {
    t.handle.dispose()
  }

  const failing = setupTestTools({
    discover: async () => {
      throw new Error('gateway unavailable')
    },
  })
  try {
    const value = await failing.list.execute({}, fakeExec())
    assert.equal(value.ok, false)
    assert.equal(value.failure.code, 'discover-failed')
    assert.match(value.failure.message, /gateway unavailable/)
    assert.equal(value.truncated, false)
  } finally {
    failing.handle.dispose()
  }

  // 25 个 provider → 截到 20；25 条 issue → 截到 20；长 label 被裁剪。
  const providers = Array.from({ length: MAX_DISCOVERY_PROVIDERS + 5 }, (_, i) => ({
    providerId: `p${i}`,
    label: `P${i}`,
    items: [{ providerId: `p${i}`, id: `t${i}`, label: i === 0 ? 'L'.repeat(1000) : `t${i}`, kind: 'test' }],
  }))
  const issues = Array.from({ length: MAX_DISCOVERY_ISSUES + 5 }, (_, i) => ({
    code: 'issue',
    message: `issue ${i}`,
  }))
  const big = setupTestTools({ discover: async () => ({ providers, issues }) })
  try {
    const value = await big.list.execute({}, fakeExec())
    assert.equal(value.ok, true)
    assert.equal(value.truncated, true)
    assert.equal(value.providers.length, MAX_DISCOVERY_PROVIDERS)
    assert.equal(value.issues.length, MAX_DISCOVERY_ISSUES)
    assert.ok(value.providers[0].items[0].label.length <= 201)
  } finally {
    big.handle.dispose()
  }

  // 单个 provider 的树节点上限（200）；循环引用不会无限递归。
  const cyclic = { providerId: 'cycle', id: 'root', label: 'root', kind: 'suite' }
  cyclic.children = [cyclic, ...Array.from({ length: MAX_DISCOVERY_NODES_PER_PROVIDER + 20 }, (_, i) => ({
    providerId: 'cycle',
    id: `node-${i}`,
    label: `node-${i}`,
    kind: 'test',
  }))]
  const capped = setupTestTools({
    discover: async () => ({ providers: [{ providerId: 'cycle', label: 'cycle', items: [cyclic] }], issues: [] }),
  })
  try {
    const value = await capped.list.execute({}, fakeExec())
    assert.equal(value.ok, true)
    assert.equal(value.truncated, true)
    const countNodes = (items) => items.reduce((sum, item) => sum + 1 + countNodes(item.children ?? []), 0)
    assert.ok(countNodes(value.providers[0].items) <= MAX_DISCOVERY_NODES_PER_PROVIDER)
    assert.equal(value.providers[0].items[0].id, 'root')
  } finally {
    capped.handle.dispose()
  }
})

// ───────────────────────────── ide_test_run / result ─────────────────────────────

test('ide_test_run：立即返回 runId（不等待）；重复启动 runId 唯一；items 原样传给请求', async () => {
  const pending = []
  const t = setupTestTools({
    run: () => {
      const d = deferred()
      pending.push(d)
      return d.promise
    },
  })
  try {
    const exec = fakeExec('sess-1', '/workspace/a')
    const first = await t.run.execute({ providerId: ' python#test ', items: ['a', 'b'] }, exec)
    assert.equal(first.ok, true)
    assert.equal(first.status, 'running')
    assert.equal(first.providerId, 'python#test')
    assert.match(first.runId, /^test-/)
    assert.equal(t.calls.run.length, 1)
    assert.equal(t.calls.run[0].scope.sessionId, 'sess-1')
    assert.equal(t.calls.run[0].scope.workspaceRoot, '/workspace/a')
    assert.deepEqual(t.calls.run[0].request, {
      providerId: 'python#test',
      items: ['a', 'b'],
      requestId: first.runId,
    })
    const second = await t.run.execute({ providerId: 'python#test' }, exec)
    assert.equal(second.ok, true)
    assert.notEqual(second.runId, first.runId)
    assert.deepEqual(t.calls.run[1].request.items, [])

    // 未完成时查询：running + providerId（不会阻塞等待）。
    const running = await t.result.execute({ runId: second.runId }, exec)
    assert.deepEqual(running, {
      ok: true,
      runId: second.runId,
      providerId: 'python#test',
      status: 'running',
    })
    assert.match(t.run.output.render({ providerId: 'python#test' }, second)[0].text, /ide_test_result/)
    assert.match(t.result.output.render({ runId: second.runId }, running)[0].text, /still running/i)

    // 默认返回值（passed）→ done。
    pending[0].resolve({
      providerId: 'python#test',
      requestId: first.runId,
      result: {
        status: 'passed',
        results: [
          { id: 'a', status: 'passed', durationMs: 12 },
          { id: 'b', status: 'skipped' },
        ],
        durationMs: 20,
      },
    })
    await tick()
    const done = await t.result.execute({ runId: first.runId }, exec)
    assert.equal(done.ok, true)
    assert.equal(done.status, 'done')
    assert.deepEqual(done.counts, { passed: 1, failed: 0, skipped: 1, cancelled: 0, total: 2 })
    assert.equal(done.failures.length, 0)
    assert.equal(done.truncated, false)
    assert.equal(done.durationMs, 20)
    assert.match(t.result.output.render({ runId: first.runId }, done)[0].text, /done/)

    pending[1].resolve({
      providerId: 'python#test',
      requestId: second.runId,
      result: { status: 'passed', results: [] },
    })
    await tick()
  } finally {
    t.handle.dispose()
  }
})

test('ide_test_run：空 providerId / 同步抛错返回可读 failure；异步 reject 记录为 failed', async () => {
  const t = setupTestTools({
    run: () => {
      throw new Error('runner refused to start')
    },
  })
  try {
    const exec = fakeExec()
    const empty = await t.run.execute({ providerId: '   ' }, exec)
    assert.equal(empty.ok, false)
    assert.equal(empty.failure.code, 'invalid-request')
    assert.equal(t.calls.run.length, 0)
    assert.match(t.run.output.render({ providerId: '' }, empty)[0].text, /Could not start tests/)

    const syncFail = await t.run.execute({ providerId: 'python#test' }, exec)
    assert.equal(syncFail.ok, false)
    assert.equal(syncFail.runId, undefined)
    assert.equal(syncFail.failure.code, 'start-failed')
    assert.match(syncFail.failure.message, /runner refused to start/)
  } finally {
    t.handle.dispose()
  }

  const rejecting = setupTestTools({
    run: () => Promise.reject(new Error('execution permission denied')),
  })
  try {
    const exec = fakeExec()
    const started = await rejecting.run.execute({ providerId: 'python#test' }, exec)
    assert.equal(started.ok, true)
    await tick()
    const result = await rejecting.result.execute({ runId: started.runId }, exec)
    assert.equal(result.ok, true)
    assert.equal(result.status, 'failed')
    assert.equal(result.failure.code, 'run-failed')
    assert.match(result.failure.message, /permission denied/)
    assert.deepEqual(result.counts, { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 })
    assert.equal(result.truncated, false)
  } finally {
    rejecting.handle.dispose()
  }
})

test('ide_test_result：失败摘要前 N 条、outputTail / 字段裁剪、truncated；cancelled 状态映射', async () => {
  const pending = []
  const t = setupTestTools({
    run: () => {
      const d = deferred()
      pending.push(d)
      return d.promise
    },
  })
  try {
    const exec = fakeExec()
    const started = await t.run.execute({ providerId: 'python#test' }, exec)
    const failures = Array.from({ length: MAX_TEST_FAILURES + 3 }, (_, i) => ({
      id: `tests/big.py::test_fail_${i}`,
      status: 'failed',
      message: `assertion ${i} failed`,
      failure: { code: 'AssertionError', message: `detail ${i}` },
      outputTail: 'X'.repeat(MAX_TEST_FAILURE_OUTPUT_CHARS + 200),
    }))
    pending[0].resolve({
      providerId: 'python#test',
      requestId: started.runId,
      result: {
        status: 'failed',
        results: [
          { id: 'tests/a.py::test_ok', status: 'passed', durationMs: 5 },
          { id: 'tests/a.py::test_skip', status: 'skipped' },
          ...failures,
          { id: 'tests/a.py::test_cancel', status: 'cancelled' },
        ],
        durationMs: 123.5,
        outputTail: 'L'.repeat(MAX_TEST_OUTPUT_TAIL_CHARS + 500),
        failure: { code: 'tests-failed', message: 'eight tests failed' },
      },
    })
    await tick()
    const value = await t.result.execute({ runId: started.runId }, exec)
    assert.equal(value.ok, true)
    assert.equal(value.status, 'failed')
    assert.equal(value.providerId, 'python#test')
    assert.deepEqual(value.counts, {
      passed: 1,
      failed: MAX_TEST_FAILURES + 3,
      skipped: 1,
      cancelled: 1,
      total: 2 + MAX_TEST_FAILURES + 3 + 1,
    })
    assert.equal(value.failures.length, MAX_TEST_FAILURES)
    assert.equal(value.failuresTruncated, true)
    assert.equal(value.truncated, true)
    assert.equal(value.failures[0].id, 'tests/big.py::test_fail_0')
    assert.equal(value.failures[0].message, 'assertion 0 failed')
    assert.deepEqual(value.failures[0].failure, { code: 'AssertionError', message: 'detail 0' })
    assert.ok(value.failures[0].outputTail.length <= MAX_TEST_FAILURE_OUTPUT_CHARS + 1)
    assert.ok(value.outputTail.length <= MAX_TEST_OUTPUT_TAIL_CHARS + 1)
    assert.equal(value.outputTailTruncated, true)
    assert.equal(value.durationMs, 123.5)
    assert.deepEqual(value.failure, { code: 'tests-failed', message: 'eight tests failed' })
    const rendered = t.result.output.render({ runId: started.runId }, value)[0].text
    assert.match(rendered, /tests\/big\.py::test_fail_0/)
    assert.match(rendered, /passed 1, failed 8, skipped 1, cancelled 1, total 11/)
    assert.match(rendered, /Output was truncated/)
    assert.ok(rendered.length <= MAX_TEST_RENDER_CHARS + 200)

    // cancelled：result.cancelled 或 status 'cancelled' 都映射成 cancelled。
    const second = await t.run.execute({ providerId: 'python#test' }, exec)
    pending.at(-1).resolve({
      providerId: 'python#test',
      requestId: second.runId,
      result: { status: 'cancelled', cancelled: true, results: [], failure: { code: 'cancelled', message: 'aborted' } },
    })
    await tick()
    const cancelled = await t.result.execute({ runId: second.runId }, exec)
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.status, 'cancelled')
    assert.deepEqual(cancelled.counts, { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 })
    assert.equal(cancelled.failure.code, 'cancelled')
  } finally {
    t.handle.dispose()
  }
})

test('ide_test_result：未知 / 跨会话 runId 返回可读 failure，不泄漏存在性', async () => {
  const pending = []
  const t = setupTestTools({
    run: () => {
      const d = deferred()
      pending.push(d)
      return d.promise
    },
  })
  try {
    const owner = fakeExec('sess-owner')
    const other = fakeExec('sess-other')
    const started = await t.run.execute({ providerId: 'python#test' }, owner)

    const unknown = await t.result.execute({ runId: 'test-does-not-exist' }, owner)
    assert.equal(unknown.ok, false)
    assert.equal(unknown.runId, 'test-does-not-exist')
    assert.equal(unknown.failure.code, 'unknown-run')
    assert.match(unknown.failure.message, /does not exist|No test run/)
    assert.equal(unknown.counts, undefined)

    const cross = await t.result.execute({ runId: started.runId }, other)
    assert.equal(cross.ok, false)
    assert.equal(cross.failure.code, 'unknown-run')
    assert.match(cross.failure.message, /No test run/)
    assert.equal(t.result.output.render({ runId: started.runId }, cross)[0].text.includes('Could not read test run'), true)

    // 原会话仍可读。
    const own = await t.result.execute({ runId: started.runId }, owner)
    assert.equal(own.ok, true)
    assert.equal(own.status, 'running')
    pending[0].resolve({ providerId: 'python#test', result: { status: 'passed', results: [] } })
    await tick()
  } finally {
    t.handle.dispose()
  }
})

// ───────────────────────────── ide_test_cancel ─────────────────────────────

test('ide_test_cancel：未知 / 跨会话不抛且不调服务；本会话调 service.testCancel 并映射 cancelled', async () => {
  const pending = []
  let cancelResult = { cancelled: true }
  const t = setupTestTools({
    run: () => {
      const d = deferred()
      pending.push(d)
      return d.promise
    },
    cancel: async () => cancelResult,
  })
  try {
    const owner = fakeExec('sess-owner')
    const other = fakeExec('sess-other')
    const started = await t.run.execute({ providerId: 'python#test' }, owner)

    const unknown = await t.cancel.execute({ runId: 'test-nope' }, owner)
    assert.deepEqual(unknown, { ok: true, cancelled: false })
    assert.equal(t.calls.cancel.length, 0)

    const cross = await t.cancel.execute({ runId: started.runId }, other)
    assert.deepEqual(cross, { ok: true, cancelled: false })
    assert.equal(t.calls.cancel.length, 0)

    const cancelled = await t.cancel.execute({ runId: started.runId }, owner)
    assert.deepEqual(cancelled, { ok: true, cancelled: true })
    assert.equal(t.calls.cancel.length, 1)
    assert.equal(t.calls.cancel[0].scope.sessionId, 'sess-owner')
    assert.equal(t.calls.cancel[0].requestId, started.runId)
    assert.match(t.cancel.output.render({ runId: started.runId }, cancelled)[0].text, /Cancelled test run/)

    pending[0].resolve({
      providerId: 'python#test',
      result: { status: 'cancelled', cancelled: true, results: [] },
    })
    await tick()
    const after = await t.result.execute({ runId: started.runId }, owner)
    assert.equal(after.status, 'cancelled')

    // 已完成的运行：仍调一次 service.testCancel（由协调器如实返回 false）。
    cancelResult = { cancelled: false }
    const finished = await t.cancel.execute({ runId: started.runId }, owner)
    assert.deepEqual(finished, { ok: true, cancelled: false })
    assert.equal(t.calls.cancel.length, 2)
    assert.match(t.cancel.output.render({ runId: started.runId }, finished)[0].text, /already finished|No active/)

    // 空 runId：可读 failure。
    const empty = await t.cancel.execute({ runId: '   ' }, owner)
    assert.equal(empty.ok, false)
    assert.equal(empty.cancelled, false)
    assert.equal(empty.failure.code, 'invalid-request')

    // service 抛错：可读 failure，不向外抛。
    const failing = setupTestTools({
      run: () => Promise.resolve({ providerId: 'p', result: { status: 'passed', results: [] } }),
      cancel: async () => {
        throw new Error('cancel channel closed')
      },
    })
    try {
      const started2 = await failing.run.execute({ providerId: 'p' }, fakeExec('sess-1'))
      await tick()
      const value = await failing.cancel.execute({ runId: started2.runId }, fakeExec('sess-1'))
      assert.equal(value.ok, false)
      assert.equal(value.cancelled, false)
      assert.equal(value.failure.code, 'cancel-failed')
      assert.match(value.failure.message, /cancel channel closed/)
    } finally {
      failing.handle.dispose()
    }
  } finally {
    t.handle.dispose()
  }
})

// ───────────────────────────── 有界记录 & 清理 ─────────────────────────────

test('记录按会话隔离、单会话有界（先淘汰最早完成；全运行中拒绝新启动）', async () => {
  const pending = []
  let serial = 0
  const t = setupTestTools({
    run: () => {
      const d = deferred()
      pending.push(d)
      serial += 1
      return d.promise
    },
  })
  try {
    const sessionA = fakeExec('sess-A')
    const sessionB = fakeExec('sess-B')
    const runIds = []
    for (let i = 0; i < MAX_TEST_RECORDS_PER_SESSION; i += 1) {
      const value = await t.run.execute({ providerId: 'p' }, sessionA)
      assert.equal(value.ok, true, `run ${i} should start`)
      runIds.push(value.runId)
    }
    assert.equal(new Set(runIds).size, MAX_TEST_RECORDS_PER_SESSION)

    // A 已满且全部在运行：拒绝新启动，可读 failure。
    const rejected = await t.run.execute({ providerId: 'p' }, sessionA)
    assert.equal(rejected.ok, false)
    assert.equal(rejected.failure.code, 'too-many-runs')
    assert.match(rejected.failure.message, /unfinished test runs/)

    // 会话隔离：B 仍可启动，且 B 的记录数独立计算。
    const bStarted = await t.run.execute({ providerId: 'p' }, sessionB)
    assert.equal(bStarted.ok, true)

    // A 最早的一条完成后，新启动会淘汰它（保留最近 50 条）。
    pending[0].resolve({ providerId: 'p', result: { status: 'passed', results: [] } })
    await tick()
    const replacement = await t.run.execute({ providerId: 'p' }, sessionA)
    assert.equal(replacement.ok, true)
    assert.match(replacement.runId, /^test-/)
    const evicted = await t.result.execute({ runId: runIds[0] }, sessionA)
    assert.equal(evicted.ok, false)
    assert.equal(evicted.failure.code, 'unknown-run')
    // 记录数仍然满载（49 个运行中 + 1 个新运行中）：再启动被拒绝。
    const rejectedAgain = await t.run.execute({ providerId: 'p' }, sessionA)
    assert.equal(rejectedAgain.ok, false)
    assert.equal(rejectedAgain.failure.code, 'too-many-runs')
    // B 的记录不受 A 影响。
    const bResult = await t.result.execute({ runId: bStarted.runId }, sessionB)
    assert.equal(bResult.ok, true)
    assert.equal(bResult.status, 'running')
    // 不算成功也清掉 pending，避免悬挂断言。
    assert.ok(serial >= MAX_TEST_RECORDS_PER_SESSION + 2)
  } finally {
    t.handle.dispose()
  }
})

test('插件卸载 / cleanup：取消进行中的运行、清空记录、晚到的 rejection 不成为 unhandled', async () => {
  const pending = []
  const t = setupTestTools({
    run: () => {
      const d = deferred()
      pending.push(d)
      return d.promise
    },
    cancel: async () => ({ cancelled: true }),
  })
  const exec = fakeExec('sess-clean')
  const started = await t.run.execute({ providerId: 'python#test' }, exec)
  assert.equal(started.ok, true)
  assert.equal(t.calls.cancel.length, 0)
  // 触发 effect 注册的 cleanup：取消进行中的 run 并清空记录。
  t.cleanup()
  assert.equal(t.calls.cancel.length, 1)
  assert.equal(t.calls.cancel[0].scope.sessionId, 'sess-clean')
  assert.equal(t.calls.cancel[0].requestId, started.runId)
  const afterCleanup = await t.result.execute({ runId: started.runId }, exec)
  assert.equal(afterCleanup.ok, false)
  assert.equal(afterCleanup.failure.code, 'unknown-run')
  // 清理后才 reject 的 Promise 仍被 store 的 rejection 分支接住。
  pending[0].reject(new Error('late failure after unload'))
  await tick()
  // 重复清理幂等。
  assert.doesNotThrow(() => t.handle.dispose())
})

// ───────────────────────────── 真实 RunsService 组合 ─────────────────────────────

test('真实 RunsService 无网关 / 无 test provider：发现为空、运行失败结果可读且不抛', async () => {
  const base = {
    ctx: { get() { return undefined } },
    testRuns: new TestRunCoordinator(),
    log: { info() {}, warn() {}, debug() {} },
  }
  const service = {
    testDiscover: (scope, request) => RunsService.prototype.testDiscover.call(base, scope, request),
    testRun: (scope, request) => RunsService.prototype.testRun.call(base, scope, request),
    testCancel: (scope, requestId) => RunsService.prototype.testCancel.call(base, scope, requestId),
  }
  const captured = captureTools()
  const handle = registerTestTools(captured.ctx, service)
  try {
    const exec = fakeExec('sess-no-gateway', '/workspace/a')
    const listed = await captured.tool('ide_tests_list').execute({}, exec)
    assert.deepEqual(listed, { ok: true, providers: [], issues: [], truncated: false })

    const started = await captured.tool('ide_test_run').execute({ providerId: 'python#test' }, exec)
    assert.equal(started.ok, true)
    assert.equal(started.status, 'running')
    await tick()
    const result = await captured.tool('ide_test_result').execute({ runId: started.runId }, exec)
    assert.equal(result.ok, true)
    assert.equal(result.providerId, 'python#test')
    assert.equal(result.status, 'failed')
    assert.equal(result.failure.code, 'provider-failed')
    assert.match(result.failure.message, /No language platform is available/)
    assert.deepEqual(result.counts, { passed: 0, failed: 0, skipped: 0, cancelled: 0, total: 0 })
    assert.equal(result.truncated, false)
    const rendered = captured.tool('ide_test_result').output.render({ runId: started.runId }, result)[0].text
    assert.match(rendered, /No language platform is available/)
  } finally {
    handle.dispose()
  }
})

test('真实 RunsService.testDiscover/testRun/testCancel + TestRunCoordinator：工具链走通发现、异步运行、取消', async () => {
  const calls = { discover: [], run: [] }
  let optionsSeen
  let markStarted
  const startedSignal = new Promise((resolve) => {
    markStarted = resolve
  })
  const gateway = {
    async testDiscover(request) {
      calls.discover.push(request)
      return {
        items: [
          {
            providerId: 'python#test',
            items: [
              { id: 'tests/a.py', label: 'test_a.py', kind: 'suite' },
              { id: 'tests/a.py::test_ok', label: 'test_ok', kind: 'test' },
            ],
          },
        ],
        issues: [],
      }
    },
    testRun(providerId, request, options) {
      calls.run.push({ providerId, request })
      optionsSeen = options
      markStarted()
      return new Promise((resolve) => {
        options.signal.addEventListener(
          'abort',
          () => {
            resolve({
              providerId,
              result: {
                status: 'cancelled',
                cancelled: true,
                results: [],
                failure: { domain: 'execution', code: 'cancelled', message: 'cancelled by test' },
              },
            })
          },
          { once: true },
        )
      })
    },
  }
  const base = {
    ctx: {
      get(name) {
        if (name === 'devtoolsRoleGateway') return gateway
        return undefined
      },
    },
    testRuns: new TestRunCoordinator(),
    log: { info() {}, warn() {}, debug() {} },
  }
  // 只包真实原型方法：应用层看到的 service 形状与 RunsService 相同。
  const service = {
    testDiscover: (scope, request) => RunsService.prototype.testDiscover.call(base, scope, request),
    testRun: (scope, request) => RunsService.prototype.testRun.call(base, scope, request),
    testCancel: (scope, requestId) => RunsService.prototype.testCancel.call(base, scope, requestId),
  }
  const captured = captureTools()
  const handle = registerTestTools(captured.ctx, service)
  try {
    const exec = fakeExec('sess-real', '/workspace/a')
    const listed = await captured.tool('ide_tests_list').execute({}, exec)
    assert.equal(listed.ok, true)
    assert.equal(listed.providers[0].providerId, 'python#test')
    assert.equal(listed.providers[0].items[1].id, 'tests/a.py::test_ok')
    assert.deepEqual(calls.discover[0], { root: '/workspace/a' })

    const started = await captured.tool('ide_test_run').execute(
      { providerId: 'python#test', items: ['tests/a.py::test_ok'] },
      exec,
    )
    assert.equal(started.ok, true)
    assert.equal(started.status, 'running')
    await startedSignal
    assert.equal(calls.run[0].providerId, 'python#test')
    assert.equal(calls.run[0].request.root, '/workspace/a')
    assert.deepEqual(calls.run[0].request.items, ['tests/a.py::test_ok'])
    assert.ok(optionsSeen.signal instanceof AbortSignal)
    assert.equal(optionsSeen.signal.aborted, false)

    const running = await captured.tool('ide_test_result').execute({ runId: started.runId }, exec)
    assert.equal(running.ok, true)
    assert.equal(running.status, 'running')

    const cancelled = await captured.tool('ide_test_cancel').execute({ runId: started.runId }, exec)
    assert.deepEqual(cancelled, { ok: true, cancelled: true })
    assert.equal(optionsSeen.signal.aborted, true)
    await tick()
    const done = await captured.tool('ide_test_result').execute({ runId: started.runId }, exec)
    assert.equal(done.ok, true)
    assert.equal(done.status, 'cancelled')
    assert.equal(done.counts.total, 0)

    // 取消后句柄仍可二次取消（协调器返回 false），不报错。
    const again = await captured.tool('ide_test_cancel').execute({ runId: started.runId }, exec)
    assert.deepEqual(again, { ok: true, cancelled: false })
  } finally {
    handle.dispose()
  }
})

// ───────────────────────────── ide_debug_state ─────────────────────────────

test('ide_debug_state：真实 RunsService.debugState 无会话 → ok:true detached + 已记录断点', async () => {
  const breakpoints = new Map([['src/Main.java:12', { path: 'src/Main.java', line: 12, applied: true }]])
  const base = {
    debugBreakpoints: new Map([['/workspace/a', breakpoints]]),
    debugMuted: new Map([['/workspace/a', false]]),
    debugSessions: new Map(),
    debugAttaching: new Set(),
    log: { info() {}, warn() {}, debug() {} },
    debugStateFor: RunsService.prototype.debugStateFor,
  }
  const service = {
    debugState: (scope) => RunsService.prototype.debugState.call(base, scope),
  }
  const captured = captureTools()
  const handle = registerDebugTools(captured.ctx, service)
  try {
    const value = await captured.tool('ide_debug_state').execute({}, fakeExec('sess-debug', '/workspace/a'))
    assert.equal(value.ok, true)
    assert.equal(value.phase, 'detached')
    assert.equal(value.frameIndex, 0)
    assert.equal(value.muted, false)
    assert.equal(value.truncated, false)
    assert.deepEqual(value.breakpoints, [{ path: 'src/Main.java', line: 12, applied: true }])
    assert.deepEqual(value.threads, [])
    assert.deepEqual(value.frames, [])
    assert.deepEqual(value.variables, [])
    assert.deepEqual(value.output, [])
    assert.equal(value.failure, undefined)
    const rendered = captured.tool('ide_debug_state').output.render({}, value)[0].text
    assert.match(rendered, /Debug state: detached/)
    assert.match(rendered, /src\/Main\.java:12/)
  } finally {
    handle.dispose()
  }
})

test('ide_debug_state：paused 快照裁剪（断点 100 / 线程 50 / 栈帧 50 / 变量 100 / 输出 20）并标记 truncated', async () => {
  const state = {
    phase: 'paused',
    breakpoints: Array.from({ length: MAX_DEBUG_BREAKPOINTS + 5 }, (_, i) => ({
      path: `src/F${i}.java`,
      line: i + 1,
      ...(i === 0 ? { condition: 'c'.repeat(2000) } : {}),
      ...(i === 1 ? { error: 'bad'.repeat(600) } : {}),
      applied: i % 2 === 0,
    })),
    threads: Array.from({ length: MAX_DEBUG_THREADS + 5 }, (_, i) => ({
      id: `t${i}`,
      name: `thread-${i}`,
      current: i === 0,
    })),
    frames: Array.from({ length: MAX_DEBUG_FRAMES + 5 }, (_, i) => ({
      index: i,
      className: `demo.C${i}`,
      method: `m${i}`,
      line: i + 1,
      path: `src/F${i}.java`,
    })),
    variables: Array.from({ length: MAX_DEBUG_VARIABLES + 5 }, (_, i) => ({
      name: `v${i}`,
      type: 'String',
      value: i === 0 ? 'v'.repeat(2000) : `val-${i}`,
    })),
    frameIndex: 3,
    output: Array.from({ length: MAX_DEBUG_OUTPUT + 5 }, (_, i) => ({
      text: `out-${i}`,
      category: i % 2 === 0 ? 'log' : 'error',
    })),
    pause: { reason: 'breakpoint', path: 'src/Main.java', line: 42 },
    message: 'paused at breakpoint',
    muted: true,
  }
  const captured = captureTools()
  const handle = registerDebugTools(captured.ctx, {
    debugState: async () => state,
  })
  try {
    const tool = captured.tool('ide_debug_state')
    const value = await tool.execute({}, fakeExec('sess-debug', '/workspace/a'))
    assert.equal(value.ok, true)
    assert.equal(value.phase, 'paused')
    assert.equal(value.frameIndex, 3)
    assert.equal(value.muted, true)
    assert.equal(value.message, 'paused at breakpoint')
    assert.deepEqual(value.pause, { reason: 'breakpoint', path: 'src/Main.java', line: 42 })
    assert.equal(value.truncated, true)
    assert.equal(value.breakpoints.length, MAX_DEBUG_BREAKPOINTS)
    assert.equal(value.threads.length, MAX_DEBUG_THREADS)
    assert.equal(value.frames.length, MAX_DEBUG_FRAMES)
    assert.equal(value.variables.length, MAX_DEBUG_VARIABLES)
    assert.equal(value.output.length, MAX_DEBUG_OUTPUT)
    assert.ok(value.breakpoints[0].condition.length <= MAX_DEBUG_TEXT_CHARS + 1)
    assert.ok(value.breakpoints[1].error.length <= MAX_DEBUG_TEXT_CHARS + 1)
    assert.ok(value.variables[0].value.length <= MAX_DEBUG_TEXT_CHARS + 1)
    assert.equal(value.threads[0].current, true)
    assert.equal(value.breakpoints[0].applied, true)
    assert.equal(value.output[1].category, 'error')
    assert.equal(value.output.at(-1).text, 'out-19')
    const rendered = tool.output.render({}, value)[0].text
    assert.match(rendered, /Debug state: paused/)
    assert.match(rendered, /Pause: src\/Main\.java:42/)
    assert.match(rendered, /Snapshot was truncated/)
    assert.ok(rendered.length <= MAX_DEBUG_RENDER_CHARS + 200)
  } finally {
    handle.dispose()
  }
})

test('ide_debug_state：无 debugState 服务时返回 detached ok:true；服务异常返回可读失败', async () => {
  const captured = captureTools()
  const handle = registerDebugTools(captured.ctx, {})
  try {
    const tool = captured.tool('ide_debug_state')
    const value = await tool.execute({}, fakeExec())
    assert.equal(value.ok, true)
    assert.equal(value.phase, 'detached')
    assert.deepEqual(value.breakpoints, [])
    assert.equal(value.truncated, false)
    assert.match(tool.output.render({}, value)[0].text, /Debug state: detached/)
  } finally {
    handle.dispose()
  }

  const failing = captureTools()
  const failHandle = registerDebugTools(failing.ctx, {
    debugState: async () => {
      throw new Error('debug backend exploded')
    },
  })
  try {
    const tool = failing.tool('ide_debug_state')
    const value = await tool.execute({}, fakeExec())
    assert.equal(value.ok, false)
    assert.equal(value.phase, 'detached')
    assert.equal(value.failure.code, 'debug-state-unavailable')
    assert.match(value.failure.message, /debug backend exploded/)
    assert.deepEqual(value.breakpoints, [])
    assert.equal(value.truncated, false)
    assert.match(tool.output.render({}, value)[0].text, /Could not read debug state/)
  } finally {
    failHandle.dispose()
  }
})
