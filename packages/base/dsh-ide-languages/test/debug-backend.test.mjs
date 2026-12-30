/**
 * 调试执行解析（`resolveDebugExecution`，W5 / ADR-0036）单测。
 *
 * 用假 debug-adapter provider 通过真实 `LanguagePlatform` 注册，覆盖：默认 / 显式 /
 * 默认适配器 / 多候选 ambiguous / 无候选 none、禁用与不健康、provider 存在/角色校验、
 * createBackend 优先、resolveAdapter 回退、两者都无、undefined（不可用）、抛错、
 * 超时、取消、日志收集与迟到后端回收。不启动任何真实 CDP / JDI / 浏览器进程。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const LIB = '../lib/'
const { LanguagePlatform } = await import(`${LIB}host/kernel.js`)
const { resolveDebugExecution } = await import(`${LIB}host/debug-backend.js`)

const ROOT = '/work/app'

/** debug-adapter 描述符（默认 fake 语言、process 目标、attach 能力）。 */
function descriptor(id, extra = {}) {
  return {
    id,
    role: 'debug-adapter',
    name: id,
    scope: 'language',
    languages: ['fake'],
    capabilities: ['attach'],
    targetKinds: ['process'],
    ...extra,
  }
}

/** 调试场景桩。 */
function scenario(extra = {}) {
  return {
    id: 's1',
    label: 'S1',
    languageId: 'fake',
    targetKind: 'process',
    request: { kind: 'attach', args: [] },
    target: { kind: 'process' },
    ...extra,
  }
}

/** 注册一个 debug-adapter（descriptor + implementation 同对象）；返回 implementation 以便测试改写。 */
function register(platform, id, methods = {}, extra = {}) {
  const desc = descriptor(id, extra)
  const implementation = { ...desc, ...methods }
  platform.registerProvider({ descriptor: desc, implementation })
  return implementation
}

/** 非数组 / 异步延迟。 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('createBackend：唯一候选默认选中，scenario 原样透传，ctx 字段完整，backend 原样返回', async () => {
  const platform = new LanguagePlatform()
  const calls = []
  const backend = {
    disposed: 0,
    dispose() {
      this.disposed += 1
    },
  }
  register(platform, 'fake#node', {
    async createBackend(receivedScenario, ctx) {
      calls.push({ receivedScenario, ctx })
      return backend
    },
  })
  const s = scenario()
  const result = await resolveDebugExecution(platform, { root: ROOT, scenario: s })
  assert.equal(result.ok, true)
  assert.equal(result.kind, 'backend')
  assert.equal(result.providerId, 'fake#node')
  assert.equal(result.backend, backend)
  assert.equal(backend.disposed, 0, '成功返回的后端不能被提前回收')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].receivedScenario, s, 'scenario 必须原样交给 provider')
  const ctx = calls[0].ctx
  assert.equal(ctx.root, ROOT)
  assert.equal(ctx.languageId, 'fake')
  assert.equal(ctx.providerId, 'fake#node')
  assert.ok(ctx.signal instanceof AbortSignal)
  assert.equal(ctx.signal.aborted, false)
  assert.equal(typeof ctx.log, 'function')
  assert.doesNotThrow(() => ctx.log('debug', 'hello'))
})

test('resolveAdapter：只实现外部 DAP 的适配器返回 launch 规格；同时实现两者时 createBackend 优先', async () => {
  const platform = new LanguagePlatform()
  const launchSpec = { transport: 'stdio', command: 'fake-dap', args: ['--stdio'] }
  let dapCtx
  register(platform, 'fake#dap', {
    async resolveAdapter(receivedScenario, ctx) {
      assert.equal(receivedScenario.id, 's1')
      dapCtx = ctx
      return launchSpec
    },
  })
  const s = scenario()
  const dap = await resolveDebugExecution(platform, { root: ROOT, scenario: s })
  assert.equal(dap.ok, true)
  assert.equal(dap.kind, 'dap')
  assert.equal(dap.providerId, 'fake#dap')
  assert.equal(dap.launch, launchSpec)
  assert.equal(dapCtx.root, ROOT)
  assert.equal(dapCtx.languageId, 'fake')
  assert.equal(dapCtx.providerId, 'fake#dap')

  // 同一 provider 同时有 createBackend 与 resolveAdapter：优先 createBackend。
  const bothPlatform = new LanguagePlatform()
  const backend = { dispose() {} }
  let resolveCalls = 0
  register(bothPlatform, 'fake#both', {
    async createBackend() {
      return backend
    },
    async resolveAdapter() {
      resolveCalls += 1
      return launchSpec
    },
  })
  const both = await resolveDebugExecution(bothPlatform, { root: ROOT, scenario: s })
  assert.equal(both.ok, true)
  assert.equal(both.kind, 'backend')
  assert.equal(both.backend, backend)
  assert.equal(resolveCalls, 0, 'createBackend 存在时不得调用 resolveAdapter')
})

test('显式 adapter：优先于场景内 adapter；无效显式不回退到其它适配器', async () => {
  const platform = new LanguagePlatform()
  const called = []
  register(platform, 'fake#cdp', {
    async createBackend() {
      called.push('fake#cdp')
      return { dispose() {} }
    },
  })
  register(platform, 'fake#dap', {
    async resolveAdapter() {
      called.push('fake#dap')
      return { transport: 'tcp', host: '127.0.0.1', port: 5000 }
    },
  })

  // 默认多候选 → ambiguous。
  const ambiguous = await resolveDebugExecution(platform, { root: ROOT, scenario: scenario() })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.failure.domain, 'resolution')
  assert.equal(ambiguous.failure.code, 'ambiguous')
  assert.match(ambiguous.failure.message, /fake#cdp/)
  assert.match(ambiguous.failure.message, /fake#dap/)
  assert.deepEqual(called, [])

  // request.explicitAdapter 选中对应适配器。
  const byRequest = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario(),
    explicitAdapter: 'fake#cdp',
  })
  assert.equal(byRequest.ok, true)
  assert.equal(byRequest.kind, 'backend')
  assert.equal(byRequest.providerId, 'fake#cdp')

  // scenario.adapter 生效。
  const byScenario = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario({ adapter: 'fake#dap' }),
  })
  assert.equal(byScenario.ok, true)
  assert.equal(byScenario.kind, 'dap')
  assert.equal(byScenario.providerId, 'fake#dap')

  // request.explicitAdapter 优先于 scenario.adapter。
  const explicitWins = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario({ adapter: 'fake#dap' }),
    explicitAdapter: 'fake#cdp',
  })
  assert.equal(explicitWins.ok, true)
  assert.equal(explicitWins.kind, 'backend')
  assert.equal(explicitWins.providerId, 'fake#cdp')

  // 显式未知 → not-found，不调用任何候选 / 不回退。
  called.length = 0
  const missing = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario(),
    explicitAdapter: 'fake#nope',
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.domain, 'resolution')
  assert.equal(missing.failure.code, 'not-found')
  assert.equal(missing.failure.providerId, 'fake#nope')
  assert.match(missing.failure.message, /not registered/)
  assert.deepEqual(called, [])

  // 显式目标类型不匹配 → unsupported，不回退。
  const wrongKind = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario({ targetKind: 'browser', target: { kind: 'browser', url: 'http://localhost:5173' } }),
    explicitAdapter: 'fake#cdp',
  })
  assert.equal(wrongKind.ok, false)
  assert.equal(wrongKind.failure.domain, 'resolution')
  assert.equal(wrongKind.failure.code, 'unsupported')
  assert.equal(wrongKind.failure.providerId, 'fake#cdp')
  assert.deepEqual(called, [])
})

test('默认适配器与无候选：setDefaultDebugAdapter 命中；语言 / 目标不匹配给出 not-found', async () => {
  const platform = new LanguagePlatform()
  register(platform, 'fake#a', {
    async createBackend() {
      return { dispose() {} }
    },
  })
  register(platform, 'fake#b', {
    async resolveAdapter() {
      return { transport: 'stdio', command: 'b' }
    },
  })
  platform.setDefaultDebugAdapter('fake', 'process', 'fake#b')
  const selected = await resolveDebugExecution(platform, { root: ROOT, scenario: scenario() })
  assert.equal(selected.ok, true)
  assert.equal(selected.providerId, 'fake#b')
  assert.equal(selected.kind, 'dap')

  // 无候选（其它语言 / 其它目标类型）。
  const noLanguage = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario({ languageId: 'other' }),
  })
  assert.equal(noLanguage.ok, false)
  assert.equal(noLanguage.failure.domain, 'resolution')
  assert.equal(noLanguage.failure.code, 'not-found')

  const noTarget = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario({ targetKind: 'browser', target: { kind: 'browser' } }),
  })
  assert.equal(noTarget.ok, false)
  assert.equal(noTarget.failure.domain, 'resolution')
  assert.equal(noTarget.failure.code, 'not-found')
})

test('禁用 / 不健康：真实内核选择即排除且不调用 provider；绕过选择时二级校验给 unavailable', async () => {
  const platform = new LanguagePlatform()
  let calls = 0
  register(platform, 'fake#node', {
    async createBackend() {
      calls += 1
      return { dispose() {} }
    },
  })

  platform.setProviderEnabled('fake#node', false)
  assert.equal(platform.providerStatus('fake#node').state, 'disabled')
  const disabledDefault = await resolveDebugExecution(platform, { root: ROOT, scenario: scenario() })
  assert.equal(disabledDefault.ok, false)
  assert.equal(disabledDefault.failure.domain, 'resolution')
  assert.equal(disabledDefault.failure.code, 'not-found')
  const disabledExplicit = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario(),
    explicitAdapter: 'fake#node',
  })
  assert.equal(disabledExplicit.ok, false)
  assert.equal(disabledExplicit.failure.domain, 'resolution')
  assert.equal(disabledExplicit.failure.code, 'unsupported')
  assert.equal(calls, 0)

  platform.setProviderEnabled('fake#node', true)
  platform.reportProviderHealth('fake#node', { healthy: false, failure: { domain: 'lifecycle', code: 'provider-failed', message: 'broken' } })
  assert.equal(platform.providerStatus('fake#node').healthy, false)
  const unhealthy = await resolveDebugExecution(platform, { root: ROOT, scenario: scenario() })
  assert.equal(unhealthy.ok, false)
  assert.equal(unhealthy.failure.domain, 'resolution')
  assert.equal(unhealthy.failure.code, 'not-found')
  const unhealthyExplicit = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario(),
    explicitAdapter: 'fake#node',
  })
  assert.equal(unhealthyExplicit.ok, false)
  assert.equal(unhealthyExplicit.failure.code, 'unsupported')
  assert.equal(calls, 0)

  // 绕过内核选择（仍返回 selected）时，resolveDebugExecution 自己校验健康。
  const bypass = {
    selectDebugAdapter: () => ({ kind: 'selected', provider: descriptor('fake#node'), reason: 'only' }),
    provider: (id) => platform.provider(id),
    providerStatus: (id) => platform.providerStatus(id),
  }
  const stale = await resolveDebugExecution(bypass, { root: ROOT, scenario: scenario() })
  assert.equal(stale.ok, false)
  assert.equal(stale.failure.domain, 'resolution')
  assert.equal(stale.failure.code, 'unavailable')
  assert.equal(stale.failure.providerId, 'fake#node')
  assert.match(stale.failure.message, /not enabled and healthy/)
  assert.equal(calls, 0)
})

test('provider 校验：选择后 provider 缺失或角色不是 debug-adapter → resolution 失败', async () => {
  const platform = new LanguagePlatform()
  register(platform, 'fake#node', {
    async createBackend() {
      return { dispose() {} }
    },
  })
  const base = {
    selectDebugAdapter: () => ({ kind: 'selected', provider: descriptor('fake#node'), reason: 'only' }),
    providerStatus: () => ({ providerId: 'fake#node', state: 'registered', healthy: true }),
  }
  const missing = await resolveDebugExecution(
    { ...base, provider: () => undefined },
    { root: ROOT, scenario: scenario() },
  )
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.domain, 'resolution')
  assert.equal(missing.failure.code, 'not-found')
  assert.equal(missing.failure.providerId, 'fake#node')

  const wrongRole = await resolveDebugExecution(
    {
      ...base,
      provider: () => ({
        descriptor: { ...descriptor('fake#node'), role: 'run', capabilities: ['templates'] },
        implementation: {},
        packId: 'fake',
        permissions: [],
      }),
    },
    { root: ROOT, scenario: scenario() },
  )
  assert.equal(wrongRole.ok, false)
  assert.equal(wrongRole.failure.domain, 'resolution')
  assert.equal(wrongRole.failure.code, 'unsupported')
  assert.equal(wrongRole.failure.providerId, 'fake#node')
  assert.match(wrongRole.failure.message, /not a debug-adapter/)
})

test('两者都未实现：注册后被改写为既无 createBackend 也无 resolveAdapter → debug/unsupported', async () => {
  const platform = new LanguagePlatform()
  const impl = register(platform, 'fake#node', {
    async createBackend() {
      return { dispose() {} }
    },
  })
  delete impl.createBackend
  const result = await resolveDebugExecution(platform, { root: ROOT, scenario: scenario() })
  assert.equal(result.ok, false)
  assert.equal(result.failure.domain, 'debug')
  assert.equal(result.failure.code, 'unsupported')
  assert.equal(result.failure.providerId, 'fake#node')
  assert.match(result.failure.message, /neither createBackend nor resolveAdapter/)
})

test('返回 undefined：createBackend / resolveAdapter 都给 debug/unavailable，不回退、带日志尾', async () => {
  const platform = new LanguagePlatform()
  register(platform, 'fake#unavailable', {
    async createBackend(_scenario, ctx) {
      ctx.log('warn', 'no inspector endpoint was declared')
      return undefined
    },
    async resolveAdapter() {
      return undefined
    },
  })
  const backendMissing = await resolveDebugExecution(platform, { root: ROOT, scenario: scenario() })
  assert.equal(backendMissing.ok, false)
  assert.equal(backendMissing.failure.domain, 'debug')
  assert.equal(backendMissing.failure.code, 'unavailable')
  assert.equal(backendMissing.failure.providerId, 'fake#unavailable')
  assert.match(backendMissing.failure.message, /fake#unavailable/)
  assert.match(backendMissing.failure.message, /s1/)
  assert.match(backendMissing.failure.logTail ?? '', /no inspector endpoint was declared/)

  // 只有 resolveAdapter 且返回 undefined。
  const dapPlatform = new LanguagePlatform()
  register(dapPlatform, 'fake#dap-missing', {
    async resolveAdapter() {
      return undefined
    },
  })
  const dapMissing = await resolveDebugExecution(dapPlatform, { root: ROOT, scenario: scenario() })
  assert.equal(dapMissing.ok, false)
  assert.equal(dapMissing.failure.domain, 'debug')
  assert.equal(dapMissing.failure.code, 'unavailable')
  assert.equal(dapMissing.failure.providerId, 'fake#dap-missing')

  // 显式选中的适配器 self-report 不可用时，不静默换到另一个适配器。
  const noFallback = new LanguagePlatform()
  let otherCalls = 0
  register(noFallback, 'fake#first', {
    async createBackend() {
      return undefined
    },
  })
  register(noFallback, 'fake#second', {
    async createBackend() {
      otherCalls += 1
      return { dispose() {} }
    },
  })
  const result = await resolveDebugExecution(noFallback, {
    root: ROOT,
    scenario: scenario(),
    explicitAdapter: 'fake#first',
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'unavailable')
  assert.equal(result.failure.providerId, 'fake#first')
  assert.equal(otherCalls, 0)
})

test('抛错：经 failureOf 归一为 debug/provider-failed，保留 providerId 与 message / cause', async () => {
  const platform = new LanguagePlatform()
  const boom = new Error('boom from adapter')
  register(platform, 'fake#throws', {
    async createBackend(_scenario, ctx) {
      ctx.log('debug', 'starting backend')
      throw boom
    },
  })
  const result = await resolveDebugExecution(platform, { root: ROOT, scenario: scenario() })
  assert.equal(result.ok, false)
  assert.equal(result.failure.domain, 'debug')
  assert.equal(result.failure.code, 'provider-failed')
  assert.equal(result.failure.providerId, 'fake#throws')
  assert.equal(result.failure.message, 'boom from adapter')
  assert.equal(result.failure.cause, boom)
  assert.match(result.failure.logTail ?? '', /starting backend/)

  // 同步抛错（非 async 函数）同样归一。
  const syncPlatform = new LanguagePlatform()
  register(syncPlatform, 'fake#sync-throw', {
    createBackend() {
      throw new Error('sync boom')
    },
  })
  const sync = await resolveDebugExecution(syncPlatform, { root: ROOT, scenario: scenario() })
  assert.equal(sync.ok, false)
  assert.equal(sync.failure.domain, 'debug')
  assert.equal(sync.failure.code, 'provider-failed')
  assert.equal(sync.failure.providerId, 'fake#sync-throw')
  assert.equal(sync.failure.message, 'sync boom')

  // async resolveAdapter 拒绝同样归一。
  const dapPlatform = new LanguagePlatform()
  register(dapPlatform, 'fake#dap-throw', {
    async resolveAdapter() {
      throw new Error('dap boom')
    },
  })
  const dap = await resolveDebugExecution(dapPlatform, { root: ROOT, scenario: scenario() })
  assert.equal(dap.ok, false)
  assert.equal(dap.failure.domain, 'debug')
  assert.equal(dap.failure.code, 'provider-failed')
  assert.equal(dap.failure.providerId, 'fake#dap-throw')
  assert.equal(dap.failure.message, 'dap boom')
})

test('超时：signal 传给 provider 并到点 abort，返回 debug/timeout；迟到后端被 dispose', async () => {
  const platform = new LanguagePlatform()
  let capturedSignal
  const lateBackend = { disposed: 0, dispose() { this.disposed += 1 } }
  register(platform, 'fake#slow', {
    createBackend(_scenario, ctx) {
      capturedSignal = ctx.signal
      return new Promise((resolve) => {
        setTimeout(() => resolve(lateBackend), 30)
      })
    },
  })
  const started = Date.now()
  const result = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario(),
    timeoutMs: 10,
  })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.failure.domain, 'debug')
  assert.equal(result.failure.code, 'timeout')
  assert.equal(result.failure.providerId, 'fake#slow')
  assert.match(result.failure.message, /timed out after 10ms/)
  assert.equal(capturedSignal.aborted, true)
  assert.ok(elapsed < 500, `应在超时后立即返回（实际 ${elapsed}ms）`)

  await delay(80)
  assert.equal(lateBackend.disposed, 1, '超时后迟到的同进程后端必须被回收')

  // 非有限 / 负数 timeoutMs 视为不超时。
  const fastPlatform = new LanguagePlatform()
  const backend = { dispose() {} }
  register(fastPlatform, 'fake#fast', {
    async createBackend() {
      return backend
    },
  })
  const negative = await resolveDebugExecution(fastPlatform, {
    root: ROOT,
    scenario: scenario(),
    timeoutMs: -1,
  })
  assert.equal(negative.ok, true)
  assert.equal(negative.backend, backend)
})

test('取消：外部 signal abort 返回 debug/cancelled；已中止的 signal 不调用 provider', async () => {
  const platform = new LanguagePlatform()
  let capturedSignal
  let started = 0
  register(platform, 'fake#slow', {
    createBackend(_scenario, ctx) {
      started += 1
      capturedSignal = ctx.signal
      return new Promise(() => {
        // 永不 resolve：只有 abort 能结束这次解析。
      })
    },
  })
  const external = new AbortController()
  const pending = resolveDebugExecution(platform, {
    root: ROOT,
    scenario: scenario(),
    signal: external.signal,
    timeoutMs: 5_000,
  })
  await delay(10)
  external.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.failure.domain, 'debug')
  assert.equal(result.failure.code, 'cancelled')
  assert.equal(result.failure.providerId, 'fake#slow')
  assert.match(result.failure.message, /was cancelled/)
  assert.equal(capturedSignal.aborted, true)
  assert.equal(started, 1)

  // 已中止的 signal：立即返回 cancelled，不调用 provider。
  const aborted = new AbortController()
  aborted.abort()
  const prePlatform = new LanguagePlatform()
  let preCalls = 0
  register(prePlatform, 'fake#node', {
    async createBackend() {
      preCalls += 1
      return { dispose() {} }
    },
  })
  const pre = await resolveDebugExecution(prePlatform, {
    root: ROOT,
    scenario: scenario(),
    signal: aborted.signal,
  })
  assert.equal(pre.ok, false)
  assert.equal(pre.failure.domain, 'debug')
  assert.equal(pre.failure.code, 'cancelled')
  assert.equal(pre.failure.providerId, 'fake#node')
  assert.equal(preCalls, 0)
})
