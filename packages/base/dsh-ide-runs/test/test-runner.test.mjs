/**
 * Tests 工具窗的**后端协调器 / 远端方法**测试（不依赖 Cordis / 真实 provider）。
 *
 * 钉住：
 * - 发现映射：跨 provider 合并、每个节点（含嵌套 children）带 providerId、label 回退、
 *   脏数据 / 循环引用被丢弃、issues 可读；
 * - 运行映射：root 只来自会话作用域（请求体塞 root/cwd/command 无效）、items 原样
 *   （去空 / 去重、不 trim 实际 id）、结果 / failure 的 JSON 安全投影；
 * - provider 级错误归一：权限 / 超时 / 取消 / 普通异常 → 带 failure.message 的
 *   TestRunOutcome（不向线缆抛）；请求非法 / 重复 requestId 才抛可读 Error；
 * - 取消：按会话 + requestId 隔离，只中止进行中的那次；重复 / 未知令牌返回 false；
 * - 无网关（没装语言平台 / 旧宿主）时安静降级：发现空、运行返回可读失败结果。
 *
 * 真实 python#test + RoleGateway + pytest 的整链在 `real-python-tests.test.mjs`（env-gated）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { RunsService } = await import('../lib/service.js')
const { TestRunCoordinator, failedTestOutcome } = await import('../lib/tests/runner.js')

const SCOPE = { sessionId: 'sess-1', workspaceRoot: '/workspace/a' }

/**
 * 造一个记录调用的假 RoleGateway。
 * @param handlers - `{ discover?, run? }` 处理函数。
 * @returns `{ gateway, calls }`。
 */
function fakeGateway(handlers = {}) {
  const calls = { discover: [], run: [] }
  return {
    calls,
    gateway: {
      async testDiscover(request) {
        calls.discover.push(request)
        return handlers.discover === undefined
          ? { items: [], issues: [] }
          : await handlers.discover(request)
      },
      async testRun(providerId, request, options) {
        calls.run.push({ providerId, request, options })
        if (handlers.run !== undefined) return await handlers.run(providerId, request, options)
        return { providerId, result: { status: 'passed', results: [] } }
      },
    },
  }
}

/**
 * 假语言平台（只提供 provider descriptor.name）。
 * @param names - providerId → name。
 * @returns 平台面。
 */
function fakePlatform(names = {}) {
  return {
    provider(providerId) {
      const name = names[providerId]
      return name === undefined ? undefined : { descriptor: { id: providerId, name } }
    },
  }
}

/**
 * 以 `service.ts` 的方法期待的最小 `this` 调端点（不构造 Cordis 服务）。
 * @param options - `{ gateway?, platform? }`。
 * @returns 假服务对象。
 */
function fakeService({ gateway, platform } = {}) {
  const logs = []
  return {
    logs,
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
}

// ───────────────────────────── 发现映射 ─────────────────────────────

test('★ testDiscover：跨 provider 合并，每个节点带 providerId，label 取平台 descriptor.name，脏项 / 循环引用被丢弃', async () => {
  const loop = { id: 'loop', label: 'loop', kind: 'suite', children: [] }
  loop.children.push(loop)
  const gateway = fakeGateway({
    discover: async () => ({
      items: [
        {
          providerId: 'python#test',
          items: [
            {
              id: 'tests/test_a.py',
              label: 'test_a.py',
              kind: 'suite',
              uri: 'tests/test_a.py',
              children: [
                { id: 'tests/test_a.py::test_ok', label: 'test_ok', kind: 'test', uri: 'tests/test_a.py' },
                {
                  id: 'tests/test_a.py::test_skip',
                  label: 'test_skip',
                  kind: 'test',
                  uri: 'tests/test_a.py',
                  range: { start: { line: 2, character: 4 }, end: { line: 2, character: 20 } },
                },
                { label: 'missing id' },
                null,
              ],
            },
            { id: 'solo' },
            loop,
          ],
        },
        { providerId: 'java#junit', items: [] },
      ],
      issues: [
        { providerId: 'ts#test', code: 'discovery-failed', message: 'no runner' },
        { code: 42 },
        { message: '   ' },
        null,
      ],
    }),
  })
  const coordinator = new TestRunCoordinator()
  const view = await coordinator.discover(
    gateway.gateway,
    fakePlatform({ 'python#test': 'Python tests' }),
    '/workspace/a',
    { uri: 'tests/test_a.py', languageId: 'python' },
  )
  assert.deepEqual(gateway.calls.discover, [
    { root: '/workspace/a', uri: 'tests/test_a.py', languageId: 'python' },
  ])
  assert.equal(view.providers.length, 2)
  const python = view.providers[0]
  assert.equal(python.providerId, 'python#test')
  assert.equal(python.label, 'Python tests')
  assert.ok(python.label === undefined ? false : 'label' in python)
  // 每个顶层节点都带 providerId
  assert.deepEqual(
    python.items.map((item) => item.id),
    ['tests/test_a.py', 'solo', 'loop'],
    '缺 id / null 的项被丢弃；循环引用的第二次出现被截断',
  )
  assert.ok(python.items.every((item) => item.providerId === 'python#test'))
  const suite = python.items[0]
  assert.equal(suite.label, 'test_a.py')
  assert.equal(suite.kind, 'suite')
  assert.equal(suite.uri, 'tests/test_a.py')
  assert.equal(suite.children.length, 2, '缺 id 的 child 被丢弃')
  assert.ok(suite.children.every((child) => child.providerId === 'python#test'))
  assert.deepEqual(suite.children[1].range, {
    start: { line: 2, character: 4 },
    end: { line: 2, character: 20 },
  })
  assert.deepEqual(python.items[1], { providerId: 'python#test', id: 'solo', label: 'solo' })
  // 循环节点：自身保留，自引用 child 被丢弃（不会无限递归）
  assert.deepEqual(python.items[2], {
    providerId: 'python#test',
    id: 'loop',
    label: 'loop',
    kind: 'suite',
  })
  const java = view.providers[1]
  assert.equal(java.providerId, 'java#junit')
  assert.equal('label' in java, false, '拿不到 descriptor.name 时不填 label（客户端回退 providerId）')
  assert.deepEqual(java.items, [])
  // issues 只保留有可读 message 的项
  assert.deepEqual(view.issues, [
    { providerId: 'ts#test', code: 'discovery-failed', message: 'no runner' },
  ])
})

test('发现：网关缺字段 / 非法输入的可读错误 / 无平台标签', async () => {
  const gateway = fakeGateway({ discover: async () => ({}) })
  const coordinator = new TestRunCoordinator()
  assert.deepEqual(await coordinator.discover(gateway.gateway, undefined, '/w'), {
    providers: [],
    issues: [],
  })
  await assert.rejects(
    () => coordinator.discover(gateway.gateway, undefined, '/w', { uri: 42 }),
    /testDiscover\.uri must be a string/,
  )
  await assert.rejects(
    () => coordinator.discover(gateway.gateway, undefined, '/w', { languageId: 7 }),
    /testDiscover\.languageId must be a string/,
  )
  await assert.rejects(
    () => coordinator.discover(gateway.gateway, undefined, '/w', 42),
    /testDiscover requires a request object/,
  )
  // 空 uri / 空语言不落到请求里
  const callsBefore = gateway.calls.discover.length
  await coordinator.discover(gateway.gateway, undefined, '/w', { uri: '  ', languageId: '' })
  assert.deepEqual(gateway.calls.discover[callsBefore], { root: '/w' })
  // 便捷形态：第二个参数直接是 uri 字符串
  await coordinator.discover(gateway.gateway, undefined, '/w', 'tests/a.py')
  assert.deepEqual(gateway.calls.discover.at(-1), { root: '/w', uri: 'tests/a.py' })
})

test('★ 发现：未传 languageId 时按平台 test provider 语言逐个调用并合并（语言作用域 provider），provider / issue 去重', async () => {
  const calls = []
  const gateway = {
    async testDiscover(request) {
      calls.push(request)
      if (request.languageId === undefined) {
        return {
          items: [{ providerId: 'workspace#test', items: [{ id: 'ws', label: 'ws' }] }],
          issues: [],
        }
      }
      if (request.languageId === 'python') {
        return {
          items: [{ providerId: 'python#test', items: [{ id: 'py', label: 'py' }] }],
          issues: [{ providerId: 'python#test', code: 'warn', message: 'same issue' }],
        }
      }
      if (request.languageId === 'java') {
        return {
          items: [
            { providerId: 'java#junit', items: [{ id: 'ja', label: 'ja' }] },
            // 同一个 provider 在第二个语言里再次出现 → 只保留首次（不重复挂树）
            { providerId: 'python#test', items: [{ id: 'duplicate', label: 'duplicate' }] },
          ],
          issues: [{ providerId: 'python#test', code: 'warn', message: 'same issue' }],
        }
      }
      return { items: [], issues: [] }
    },
  }
  const platform = {
    providers: () => [
      { descriptor: { role: 'test', languages: ['python'] } },
      { descriptor: { role: 'language-server', languages: ['typescript'] } },
      { descriptor: { role: 'test', languages: ['java', 'python'] } },
    ],
    provider(providerId) {
      if (providerId === 'java#junit') return { descriptor: { name: 'JUnit' } }
      return undefined
    },
  }
  const coordinator = new TestRunCoordinator()
  const view = await coordinator.discover(gateway, platform, '/w', { uri: 'tests/a.py' })
  assert.deepEqual(calls, [
    { root: '/w', uri: 'tests/a.py' },
    { root: '/w', uri: 'tests/a.py', languageId: 'python' },
    { root: '/w', uri: 'tests/a.py', languageId: 'java' },
  ])
  assert.deepEqual(
    view.providers.map((provider) => provider.providerId),
    ['workspace#test', 'python#test', 'java#junit'],
  )
  assert.deepEqual(view.providers[1].items, [
    { providerId: 'python#test', id: 'py', label: 'py' },
  ])
  assert.equal(view.providers[2].label, 'JUnit')
  assert.deepEqual(view.issues, [{ providerId: 'python#test', code: 'warn', message: 'same issue' }])
  // 显式 languageId：只查该语言一次（不再做全语言枚举）
  calls.length = 0
  await coordinator.discover(gateway, platform, '/w', { languageId: 'java' })
  assert.deepEqual(calls, [{ root: '/w', languageId: 'java' }])
  // providers() 抛错 / 非数组 → 退回单次不带 languageId 的调用
  calls.length = 0
  await coordinator.discover(
    gateway,
    { providers: () => { throw new Error('platform closing') } },
    '/w',
  )
  assert.deepEqual(calls, [{ root: '/w' }])
  calls.length = 0
  await coordinator.discover(gateway, { providers: () => undefined }, '/w')
  assert.deepEqual(calls, [{ root: '/w' }])
})

// ───────────────────────────── 运行映射 ─────────────────────────────

test('★ testRun：只把会话 root + providerId + items 交给网关；结果 / failure 做 JSON 安全投影', async () => {
  const { gateway, calls } = fakeGateway({
    run: async (providerId) => ({
      providerId,
      result: {
        status: 'failed',
        results: [
          { id: 'a.py::ok', status: 'passed', durationMs: 5 },
          {
            id: 'a.py::bad',
            status: 'failed',
            durationMs: 12,
            message: 'one is not two',
            location: { uri: 'a.py', range: { start: { line: 4, character: 0 }, end: { line: 4, character: 1 } } },
          },
          { id: '', status: 'passed' },
          'bad-entry',
        ],
        durationMs: 42,
        outputTail: 'FAILED a.py::bad\n',
        failure: {
          providerId,
          domain: 'test',
          code: 'failed',
          message: 'tool-level detail',
          logTail: 'tail',
          cause: new Error('must not cross the wire'),
        },
        extraField: 'dropped',
      },
    }),
  })
  const coordinator = new TestRunCoordinator()
  const outcome = await coordinator.run(gateway, 'sess-1', '/workspace/a', {
    providerId: 'python#test',
    items: ['a.py::bad', 'a.py::ok', '', '  ', 'a.py::bad'],
    requestId: 'req-1',
    root: '/evil',
    cwd: '/evil',
    command: 'rm -rf /',
  })
  assert.equal(calls.run.length, 1)
  assert.equal(calls.run[0].providerId, 'python#test')
  assert.deepEqual(calls.run[0].request, { root: '/workspace/a', items: ['a.py::bad', 'a.py::ok'] })
  assert.ok(calls.run[0].options.signal instanceof AbortSignal)
  assert.equal(calls.run[0].options.signal.aborted, false)
  assert.equal(outcome.providerId, 'python#test')
  assert.equal(outcome.requestId, 'req-1')
  assert.equal(outcome.result.status, 'failed')
  assert.equal(outcome.result.durationMs, 42)
  assert.equal(outcome.result.outputTail, 'FAILED a.py::bad\n')
  assert.deepEqual(
    outcome.result.results.map((entry) => entry.id),
    ['a.py::ok', 'a.py::bad'],
  )
  assert.equal(outcome.result.results[1].message, 'one is not two')
  assert.deepEqual(outcome.result.failure, {
    providerId: 'python#test',
    domain: 'test',
    code: 'failed',
    message: 'tool-level detail',
    logTail: 'tail',
  })
  assert.equal('cause' in outcome.result.failure, false)
  assert.equal('extraField' in outcome.result, false)
  // 结果可 JSON 往返
  assert.deepEqual(JSON.parse(JSON.stringify(outcome)), outcome)
})

test('运行请求校验：providerId / items / requestId 非法时抛可读错误（在调网关之前）', async () => {
  const { gateway, calls } = fakeGateway()
  const coordinator = new TestRunCoordinator()
  await assert.rejects(() => coordinator.run(gateway, 's', '/w', null), /requires a request object/)
  await assert.rejects(
    () => coordinator.run(gateway, 's', '/w', { providerId: '  ', items: [] }),
    /non-empty providerId/,
  )
  await assert.rejects(
    () => coordinator.run(gateway, 's', '/w', { providerId: 'python#test' }),
    /items must be an array/,
  )
  await assert.rejects(
    () => coordinator.run(gateway, 's', '/w', { providerId: 'python#test', items: ['ok', 3] }),
    /items must be an array of strings/,
  )
  await assert.rejects(
    () => coordinator.run(gateway, 's', '/w', { providerId: 'python#test', items: [], requestId: 7 }),
    /requestId must be a string/,
  )
  await assert.rejects(
    () => coordinator.run(gateway, 's', '/w', { providerId: 'python#test', items: [], requestId: '   ' }),
    /requestId must not be empty/,
  )
  assert.equal(calls.run.length, 0, '非法请求不会触达 provider')
})

test('provider 级失败归一成可读 TestRunOutcome（权限 / 超时 / 取消 / 普通异常）', async () => {
  const cases = [
    {
      thrown: {
        name: 'ProviderError',
        failure: {
          providerId: 'python#test',
          domain: 'permission',
          code: 'permission-denied',
          message: 'execution port missing',
          logTail: 'detail tail',
        },
      },
      status: 'failed',
      code: 'permission-denied',
      message: 'execution port missing',
      cancelled: false,
    },
    {
      thrown: {
        name: 'ProviderError',
        failure: { providerId: 'python#test', domain: 'execution', code: 'timeout', message: 'timed out' },
      },
      status: 'failed',
      code: 'timeout',
      message: 'timed out',
      cancelled: false,
    },
    {
      thrown: {
        name: 'ProviderError',
        failure: { providerId: 'python#test', domain: 'execution', code: 'cancelled', message: 'was cancelled' },
      },
      status: 'cancelled',
      code: 'cancelled',
      message: 'was cancelled',
      cancelled: true,
    },
    {
      thrown: Object.assign(new Error('plain boom'), { name: 'AbortError' }),
      status: 'cancelled',
      code: 'cancelled',
      message: 'plain boom',
      cancelled: true,
    },
    {
      thrown: new Error('executor exploded'),
      status: 'failed',
      code: 'provider-failed',
      message: 'executor exploded',
      cancelled: false,
    },
  ]
  for (const entry of cases) {
    const { gateway } = fakeGateway({
      run: async () => {
        throw entry.thrown
      },
    })
    const outcome = await new TestRunCoordinator().run(gateway, 's', '/w', {
      providerId: 'python#test',
      items: [],
      requestId: 'r',
    })
    assert.equal(outcome.providerId, 'python#test')
    assert.equal(outcome.requestId, 'r')
    assert.equal(outcome.result.status, entry.status, entry.message)
    assert.deepEqual(outcome.result.results, [])
    assert.equal(outcome.result.failure.code, entry.code)
    assert.equal(outcome.result.failure.message, entry.message)
    assert.equal(outcome.result.failure.providerId, 'python#test')
    assert.equal(outcome.result.cancelled === true, entry.cancelled)
    if (entry.status === 'cancelled') {
      assert.equal(outcome.result.failure.domain, 'execution')
      assert.equal(outcome.result.cancelled, true)
    } else {
      assert.equal('cancelled' in outcome.result, false)
    }
  }
  // failedTestOutcome 也带可读 failure（无网关时 service 用它）
  const noGateway = failedTestOutcome('python#test', 'gateway missing', 'r9')
  assert.equal(noGateway.result.status, 'failed')
  assert.equal(noGateway.result.failure.message, 'gateway missing')
  assert.equal(noGateway.requestId, 'r9')
})

// ───────────────────────────── 取消 / 并发 ─────────────────────────────

/** 一个直到 signal abort 才拒绝为 cancelled ProviderError 的网关。 */
function abortableGateway() {
  const pending = []
  return {
    pending,
    gateway: {
      async testDiscover() {
        return { items: [], issues: [] }
      },
      testRun(providerId, request, options) {
        return new Promise((resolve, reject) => {
          const entry = { providerId, request, signal: options.signal, reject }
          pending.push(entry)
          options.signal.addEventListener(
            'abort',
            () => {
              reject({
                name: 'ProviderError',
                failure: {
                  providerId,
                  domain: 'execution',
                  code: 'cancelled',
                  message: 'request was cancelled',
                },
              })
            },
            { once: true },
          )
        })
      },
    },
  }
}

test('★ 取消按会话 + requestId 隔离；只中止进行中的运行；结束后令牌可复用', async () => {
  const { gateway, pending } = abortableGateway()
  const coordinator = new TestRunCoordinator()
  const running = coordinator.run(gateway, 'sess-1', '/w', {
    providerId: 'python#test',
    items: ['a.py::slow'],
    requestId: 'req-1',
  })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(pending.length, 1)
  assert.deepEqual(pending[0].request.items, ['a.py::slow'])
  // 同会话重复 requestId → 可读错误，不会发起第二次
  await assert.rejects(
    () => coordinator.run(gateway, 'sess-1', '/w', { providerId: 'python#test', items: [], requestId: 'req-1' }),
    /already in progress in this session/,
  )
  // 别的会话 / 别的令牌 / 空令牌都取消不到
  assert.deepEqual(coordinator.cancel('sess-2', 'req-1'), { cancelled: false })
  assert.deepEqual(coordinator.cancel('sess-1', 'req-other'), { cancelled: false })
  assert.deepEqual(coordinator.cancel('sess-1', '   '), { cancelled: false })
  assert.equal(pending[0].signal.aborted, false)
  // 命中：signal 中止，运行结果归一到 cancelled
  assert.deepEqual(coordinator.cancel('sess-1', 'req-1'), { cancelled: true })
  assert.equal(pending[0].signal.aborted, true)
  const outcome = await running
  assert.equal(outcome.result.status, 'cancelled')
  assert.equal(outcome.result.cancelled, true)
  assert.equal(outcome.result.failure.code, 'cancelled')
  assert.equal(outcome.requestId, 'req-1')
  // 已结束 / 已清理 → false；同一令牌可以再次使用
  assert.deepEqual(coordinator.cancel('sess-1', 'req-1'), { cancelled: false })
  const second = coordinator.run(gateway, 'sess-1', '/w', {
    providerId: 'python#test',
    items: [],
    requestId: 'req-1',
  })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(pending.length, 2)
  assert.deepEqual(coordinator.cancel('sess-1', 'req-1'), { cancelled: true })
  assert.equal((await second).result.status, 'cancelled')
})

test('cancelAll 中止全部登记中的运行（宿主卸载清理）；无 requestId 的运行不登记但正常返回', async () => {
  const { gateway, pending } = abortableGateway()
  const coordinator = new TestRunCoordinator()
  const first = coordinator.run(gateway, 'sess-1', '/w', {
    providerId: 'python#test',
    items: [],
    requestId: 'a',
  })
  const second = coordinator.run(gateway, 'sess-2', '/w', {
    providerId: 'java#junit',
    items: [],
    requestId: 'b',
  })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(pending.length, 2)
  coordinator.cancelAll()
  assert.equal((await first).result.status, 'cancelled')
  assert.equal((await second).result.status, 'cancelled')
  // 无 requestId：不能取消，但能正常完成
  const plain = fakeGateway({ run: async (providerId) => ({ providerId, result: { status: 'passed', results: [] } }) })
  const result = await coordinator.run(plain.gateway, 'sess-3', '/w', {
    providerId: 'python#test',
    items: [],
  })
  assert.equal(result.result.status, 'passed')
  assert.equal('requestId' in result, false)
})

// ───────────────────────────── 服务端点（RunsService） ─────────────────────────────

test('★ service.testDiscover / testRun：root 只取 workspaceFileScope.workspaceRoot，实际调网关，返回可读结果', async () => {
  const { gateway, calls } = fakeGateway({
    discover: async () => ({
      items: [{ providerId: 'python#test', items: [{ id: 'tests/a.py', label: 'a.py', kind: 'suite' }] }],
      issues: [],
    }),
    run: async (providerId, request) => ({
      providerId,
      result: {
        status: 'passed',
        results: [{ id: request.items[0] ?? 'all', status: 'passed', durationMs: 3 }],
        durationMs: 7,
        outputTail: '1 passed',
      },
    }),
  })
  const platform = fakePlatform({ 'python#test': 'Python tests' })
  const service = fakeService({ gateway, platform })
  const view = await RunsService.prototype.testDiscover.call(
    service,
    { sessionId: 'sess-1', workspaceRoot: '/workspace/a' },
    { uri: 'tests/a.py' },
  )
  assert.deepEqual(calls.discover, [{ root: '/workspace/a', uri: 'tests/a.py' }])
  assert.equal(view.providers[0].label, 'Python tests')
  assert.equal(view.providers[0].items[0].providerId, 'python#test')
  const outcome = await RunsService.prototype.testRun.call(
    service,
    { sessionId: 'sess-1', workspaceRoot: '/workspace/a' },
    { providerId: 'python#test', items: ['tests/a.py::test_ok'], requestId: 'r1', root: '/evil' },
  )
  assert.equal(calls.run.length, 1)
  assert.deepEqual(calls.run[0].request, { root: '/workspace/a', items: ['tests/a.py::test_ok'] })
  assert.equal(outcome.providerId, 'python#test')
  assert.equal(outcome.requestId, 'r1')
  assert.equal(outcome.result.status, 'passed')
  assert.equal(outcome.result.outputTail, '1 passed')
  assert.equal(calls.run[0].options.signal.aborted, false)
  // 日志可读（不泄漏命令）
  assert.ok(service.logs.some((line) => line.includes('tests: discover')))
  assert.ok(service.logs.some((line) => line.includes('tests: run provider=python#test')))
})

test('★ service.testDiscover / testRun：接受仅含 roots 的 DSH 0.4 作用域', async () => {
  const { gateway, calls } = fakeGateway({
    discover: async () => ({
      items: [{ providerId: 'python#test', items: [{ id: 'tests/a.py', label: 'a.py', kind: 'suite' }] }],
      issues: [],
    }),
    run: async (providerId, request) => ({
      providerId,
      result: { status: 'passed', results: [{ id: request.items[0] ?? 'all', status: 'passed' }] },
    }),
  })
  const platform = fakePlatform({ 'python#test': 'Python tests' })
  const service = fakeService({ gateway, platform })
  const scope = {
    sessionId: 'sess-roots',
    roots: [{ host: { kind: 'local' }, rootDir: '/workspace/roots-only' }],
  }
  const view = await RunsService.prototype.testDiscover.call(service, scope, { uri: 'tests/a.py' })
  assert.equal(view.providers[0].items[0].id, 'tests/a.py')
  assert.deepEqual(calls.discover, [{ root: '/workspace/roots-only', uri: 'tests/a.py' }])

  const outcome = await RunsService.prototype.testRun.call(service, scope, {
    providerId: 'python#test',
    items: ['tests/a.py::test_ok'],
  })
  assert.equal(outcome.result.status, 'passed')
  assert.deepEqual(calls.run[0].request, {
    root: '/workspace/roots-only',
    items: ['tests/a.py::test_ok'],
  })
})

test('service.testCancel：按 scope.sessionId 定位（另一会话取消不到）；未知 / 非法令牌', async () => {
  const { gateway, pending } = abortableGateway()
  const service = fakeService({ gateway })
  const running = RunsService.prototype.testRun.call(service, SCOPE, {
    providerId: 'python#test',
    items: ['a.py::slow'],
    requestId: 'req-x',
  })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(pending.length, 1)
  assert.deepEqual(
    await RunsService.prototype.testCancel.call(
      service,
      { sessionId: 'sess-other', workspaceRoot: '/workspace/a' },
      'req-x',
    ),
    { cancelled: false },
  )
  assert.deepEqual(await RunsService.prototype.testCancel.call(service, SCOPE, 'req-x'), {
    cancelled: true,
  })
  const outcome = await running
  assert.equal(outcome.result.status, 'cancelled')
  assert.deepEqual(await RunsService.prototype.testCancel.call(service, SCOPE, 'req-x'), {
    cancelled: false,
  })
  await assert.rejects(
    () => RunsService.prototype.testCancel.call(service, SCOPE, 42),
    /requires a requestId string/,
  )
})

test('无网关 / 无语言平台：发现安静返回空；运行返回带可读 failure 的 TestRunOutcome（不抛）', async () => {
  const service = fakeService()
  const view = await RunsService.prototype.testDiscover.call(service, SCOPE, {})
  assert.deepEqual(view, { providers: [], issues: [] })
  const outcome = await RunsService.prototype.testRun.call(service, SCOPE, {
    providerId: 'python#test',
    items: ['tests/a.py::test_ok'],
    requestId: 'r-no-gateway',
  })
  assert.equal(outcome.providerId, 'python#test')
  assert.equal(outcome.requestId, 'r-no-gateway')
  assert.equal(outcome.result.status, 'failed')
  assert.deepEqual(outcome.result.results, [])
  assert.match(outcome.result.failure.message, /No language platform is available/u)
  assert.deepEqual(await RunsService.prototype.testCancel.call(service, SCOPE, 'r-no-gateway'), {
    cancelled: false,
  })
  // 没装网关却给了不合法的 request：仍然返回结果（不把 undefined 抛给线缆）
  const vague = await RunsService.prototype.testRun.call(service, SCOPE, {})
  assert.equal(vague.providerId, 'unknown')
  assert.equal(vague.result.status, 'failed')
})
