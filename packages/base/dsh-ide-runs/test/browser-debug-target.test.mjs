/**
 * 浏览器/进程调试目标的 v2 适配（W7）：调试适配器由 `LanguagePlatform` 的
 * `debug-adapter` provider 提供；runs 只编排会话 / 断点 / 回收。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { selectDebugAdapter } from '@zhangzhian/dsh-ide-shared/language-v2'

const lib = '../lib/'
const { RunsService } = await import(`${lib}service.js`)
const { browserDebugTargetOf } = await import(`${lib}launch/browser-target.js`)
const { RunDomainRegistry } = await import(`${lib}domain/run-domain.js`)
const { RunDomainHost } = await import(`${lib}domain/run-host.js`)
const { RunAnchorRegistry } = await import('@zhangzhian/dsh-ide-shared/run-anchor')

/** 假调试后端（记录断点 / dispose）。 */
function fakeBackend() {
  const calls = { breakpoints: [], disposed: 0 }
  const listeners = new Set()
  return {
    calls,
    backend: {
      onEvent(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      async setBreakpoint(at) {
        calls.breakpoints.push(at)
        return { ok: true, location: `breakpoint:${at.path}:${String(at.line)}` }
      },
      async clearBreakpoint() {},
      async clearAllBreakpoints() {},
      async resume() {
        return { ok: true }
      },
      async pause() {
        return { ok: true }
      },
      async step() {
        return { ok: true }
      },
      async threads() {
        return { ok: true, threads: [] }
      },
      async frames() {
        return { ok: true, frames: [] }
      },
      async variables() {
        return { ok: true, variables: [] }
      },
      async evaluate() {
        return { ok: true, evaluation: { type: 'string', value: 'ok' } }
      },
      async selectThread() {},
      dispose() {
        calls.disposed += 1
      },
    },
  }
}

/** 造一个 v2 debug-adapter provider 条目。 */
function adapterProvider({ id = 'vue#vue-debugger', languages = ['vue'], targetKinds = ['browser'], implementation }) {
  return {
    packId: id.split('#')[0],
    descriptor: {
      id,
      role: 'debug-adapter',
      name: id,
      scope: 'language',
      languages,
      capabilities: ['attach'],
      targetKinds,
    },
    implementation: { role: 'debug-adapter', targetKinds, ...implementation },
  }
}

/** 带断点注册表 + v2 假平台的打开会话服务。 */
function openSessionService({ target, providers = [], breakpoints = [] }) {
  const map = new Map()
  for (const breakpoint of breakpoints) map.set(`${breakpoint.path}:${String(breakpoint.line)}`, breakpoint)
  const platform = {
    languageOf: () => undefined,
    providers: () => providers,
    provider: (id) => providers.find((entry) => entry.descriptor.id === id),
    providerStatus: () => ({ state: 'registered', healthy: true, effectiveCapabilities: ['attach'] }),
    selectDebugAdapter: (languageId, targetKind, explicit) =>
      selectDebugAdapter(
        providers.map((entry) => ({ ...entry.descriptor, ...entry.implementation, targetKinds: entry.implementation.targetKinds ?? entry.descriptor.targetKinds })),
        { languageId, targetKind, ...(explicit === undefined ? {} : { explicitAdapter: explicit }) },
      ),
  }
  const domain = new RunDomainHost({
    domain: new RunDomainRegistry(),
    anchors: new RunAnchorRegistry(),
    platform: () => platform,
  })
  return {
    debugSessions: new Map(),
    debugBreakpoints: new Map([['/w', map]]),
    debugMuted: new Map(),
    debugTargetOf: async () => target,
    ctx: { get: (name) => (name === 'devtoolsLanguagePlatform' ? platform : undefined) },
    domain,
    log: { info() {}, warn() {}, debug() {} },
    createDebugBackend: RunsService.prototype.createDebugBackend,
    uniqueBrowserDebugLanguage: RunsService.prototype.uniqueBrowserDebugLanguage,
    openDebugSession: RunsService.prototype.openDebugSession,
  }
}

const browserTarget = (overrides = {}) => ({
  kind: 'browser',
  url: 'http://localhost:5173',
  cwd: 'vue',
  languageId: 'vue',
  ...overrides,
})

test('★ 浏览器目标：适配器拿到 v2 DebugScenario（url/cwd，没有 endpoint），断点经后端装进页面', async () => {
  const fake = fakeBackend()
  const contexts = []
  const provider = adapterProvider({
    implementation: {
      createBackend: async (scenario, ctx) => {
        contexts.push({ scenario, ctx })
        return fake.backend
      },
    },
  })
  const service = openSessionService({
    target: browserTarget(),
    providers: [provider],
    breakpoints: [{ path: 'src/App.vue', line: 5 }],
  })
  const session = await RunsService.prototype.openDebugSession.call(service, '/w')
  try {
    assert.equal(service.debugSessions.get('/w'), session)
    assert.equal(contexts.length, 1)
    const [{ scenario, ctx }] = contexts
    assert.equal(scenario.languageId, 'vue')
    assert.equal(scenario.targetKind, 'browser')
    assert.deepEqual(scenario.target, { kind: 'browser', url: 'http://localhost:5173', cwd: 'vue' })
    assert.equal(scenario.request.kind, 'attach')
    assert.equal(ctx.root, '/w')
    assert.equal(ctx.providerId, 'vue#vue-debugger')
    assert.deepEqual(fake.calls.breakpoints, [{ path: 'src/App.vue', line: 5 }])
    assert.deepEqual(service.debugBreakpoints.get('/w')?.get('src/App.vue:5'), {
      path: 'src/App.vue',
      line: 5,
      applied: true,
    })
  } finally {
    session.dispose()
  }
  assert.equal(fake.calls.disposed, 1)
})

test('★ 目标没有语言：唯一浏览器适配器补上（不误报「不知道语言」）', async () => {
  const fake = fakeBackend()
  const contexts = []
  const provider = adapterProvider({
    implementation: {
      createBackend: async (scenario, ctx) => {
        contexts.push({ scenario, ctx })
        return fake.backend
      },
    },
  })
  const service = openSessionService({ target: browserTarget({ languageId: undefined }), providers: [provider] })
  const session = await RunsService.prototype.openDebugSession.call(service, '/w')
  session.dispose()
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0].ctx.root, '/w')
})

test('★ 失败文案区分：没有目标 / 不知道语言 / 没有适配器', async () => {
  await assert.rejects(
    () => RunsService.prototype.openDebugSession.call(openSessionService({ target: undefined }), '/w'),
    /no debug target is running/u,
  )
  await assert.rejects(
    () => RunsService.prototype.openDebugSession.call(openSessionService({ target: browserTarget({ languageId: undefined }) }), '/w'),
    /cannot tell which language this browser debug target is in/u,
  )
  await assert.rejects(
    () => RunsService.prototype.openDebugSession.call(openSessionService({ target: browserTarget() }), '/w'),
    /no browser debug adapter is registered for language "vue"/u,
  )
  // 进程适配器不匹配浏览器目标：候选为空 → 可读拒绝（不静默选错适配器）。
  const processProvider = adapterProvider({
    id: 'demo#process',
    languages: ['vue'],
    targetKinds: ['process'],
    implementation: { createBackend: async () => fakeBackend().backend },
  })
  await assert.rejects(
    () => RunsService.prototype.openDebugSession.call(openSessionService({ target: browserTarget(), providers: [processProvider] }), '/w'),
    /no browser debug adapter is registered for language "vue"/u,
  )
})

test('★ 浏览器适配器只声明 resolveAdapter：给可读的「需要后端工厂」错误', async () => {
  const provider = adapterProvider({
    implementation: {
      resolveAdapter: async () => ({ transport: 'tcp', port: 1 }),
    },
  })
  await assert.rejects(
    () => RunsService.prototype.openDebugSession.call(openSessionService({ target: browserTarget(), providers: [provider] }), '/w'),
    /browser targets need a backend factory/u,
  )
})

test('★ 登记浏览器目标：debugTargetOf 回答 kind/url/language，run 结束即清掉', async () => {
  let stopped
  const service = {
    spawnDebugTargets: new Map(),
    debugSessions: new Map(),
    registry: {
      get: () => ({
        record: { status: 'running' },
        onStopped: (listener) => {
          stopped = listener
          return () => undefined
        },
      }),
    },
    domain: { devLoop: () => undefined, languageForRunType: () => undefined, languageOf: (file) => (file.endsWith('.vue') ? 'vue' : undefined), debugAdapters: () => [] },
    log: { info() {}, warn() {}, debug() {} },
    registerBrowserDebugTarget: RunsService.prototype.registerBrowserDebugTarget,
    uniqueBrowserDebugLanguage: RunsService.prototype.uniqueBrowserDebugLanguage,
    watchDebugRunStop: RunsService.prototype.watchDebugRunStop,
    debugTargetOf: RunsService.prototype.debugTargetOf,
    devLoopFor: async () => undefined,
  }
  RunsService.prototype.registerBrowserDebugTarget.call(
    service,
    '/w',
    'http://localhost:5173',
    { anchor: { file: 'src/App.vue' } },
    { ok: true, run: { id: 'run_vue' } },
  )
  assert.deepEqual(await RunsService.prototype.debugTargetOf.call(service, '/w'), {
    kind: 'browser',
    url: 'http://localhost:5173',
    cwd: '',
    languageId: 'vue',
  })
  assert.equal(typeof stopped, 'function', '要订阅 run 结束')
  stopped()
  assert.equal(service.spawnDebugTargets.size, 0, 'run 结束要清掉目标')
})

test('★ 没有锚点文件：唯一浏览器适配器回答语言；多个时不猜', async () => {
  const makeService = (adapters) => ({
    spawnDebugTargets: new Map(),
    debugSessions: new Map(),
    registry: { get: () => ({ record: { status: 'running' }, onStopped: () => () => undefined }) },
    domain: {
      devLoop: () => undefined,
      languageForRunType: () => undefined,
      languageOf: () => undefined,
      debugAdapters: () => adapters,
    },
    log: { info() {}, warn() {}, debug() {} },
    registerBrowserDebugTarget: RunsService.prototype.registerBrowserDebugTarget,
    uniqueBrowserDebugLanguage: RunsService.prototype.uniqueBrowserDebugLanguage,
    watchDebugRunStop: RunsService.prototype.watchDebugRunStop,
    debugTargetOf: RunsService.prototype.debugTargetOf,
    devLoopFor: async () => undefined,
  })
  const unique = makeService([{ id: 'vue-browser', languages: ['vue'], targetKinds: ['browser'] }])
  RunsService.prototype.registerBrowserDebugTarget.call(unique, '/w', 'http://localhost:5173', {}, { ok: true, run: { id: 'run_vue' } })
  assert.equal((await RunsService.prototype.debugTargetOf.call(unique, '/w'))?.languageId, 'vue')

  const ambiguous = makeService([
    { id: 'vue-browser', languages: ['vue'], targetKinds: ['browser'] },
    { id: 'svelte-browser', languages: ['svelte'], targetKinds: ['browser'] },
  ])
  RunsService.prototype.registerBrowserDebugTarget.call(ambiguous, '/w', 'http://localhost:5173', {}, { ok: true, run: { id: 'run_vue' } })
  assert.equal((await RunsService.prototype.debugTargetOf.call(ambiguous, '/w'))?.languageId, undefined)
})

test('★ 没有 expected port：启动前拒绝，文案说清要配什么', () => {
  assert.deepEqual(browserDebugTargetOf({ port: { mode: 'auto', expected: 5173 } }), {
    ok: true,
    url: 'http://localhost:5173',
  })
  const missing = browserDebugTargetOf({})
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /no expected port/u)
  assert.match(missing.reason, /localhost:<port>/u)
  assert.equal(browserDebugTargetOf({ port: { mode: 'auto', expected: 0 } }).ok, false)
})
