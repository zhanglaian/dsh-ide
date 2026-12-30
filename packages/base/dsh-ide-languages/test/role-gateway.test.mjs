/**
 * Language Platform v2 —— RoleGateway 测试（W4）。
 *
 * 依赖编译后的 `../lib/host/kernel.js`、`../lib/host/role-gateway.js` 与
 * `../lib/testing/index.js`。用 Fake Provider Harness 的真实注册链路覆盖：
 * 各角色方法成功路径、显式 provider 校验（未知/角色不符/缺能力/缺方法/禁用/不健康，
 * 不静默换源）、权限拒绝、超时/取消与 ctx.signal、ProviderCallContext 构造、
 * locate 合并去重、discover 部分失败、runTemplates 带 providerId、build detect 顺序与跳过失败。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ProviderError } from '@zhangzhian/dsh-ide-shared/language-v2'
import { LanguagePlatform } from '../lib/host/kernel.js'
import { RoleGateway } from '../lib/host/role-gateway.js'
import {
  createFakeLanguage,
  createFakeManifest,
  createFakeProviders,
  installFakePack,
} from '../lib/testing/index.js'

const ROOT = '/workspace/fake'
const FAKE_LANGUAGE = 'fake'
const EXECUTION = {
  async exec() {
    return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 }
  },
  async start() {
    throw new Error('execution.start must not be called directly by RoleGateway')
  },
}

function createPlatform(ports = { execution: EXECUTION }) {
  return new LanguagePlatform({ ports })
}

function setupFake(options = {}) {
  const platform = createPlatform()
  const fake = installFakePack(platform)
  const gateway = new RoleGateway(platform, options)
  const idByRole = Object.fromEntries(
    fake.providers.map((entry) => [entry.descriptor.role, entry.descriptor.id]),
  )
  return { platform, fake, gateway, idByRole }
}

function roleDescriptor({ id, role, capabilities, languages, priority, targetKinds }) {
  return {
    id,
    role,
    name: id,
    scope: languages === undefined ? 'workspace' : 'language',
    ...(languages === undefined ? {} : { languages }),
    ...(priority === undefined ? {} : { priority }),
    capabilities,
    ...(targetKinds === undefined ? {} : { targetKinds }),
  }
}

function register(platform, descriptor, methods = {}) {
  // kernel 要求角色 provider 实现必填方法（test：discover+run；build：detect+projectModel）；
  // 这里给最小桩，显式 methods 会覆盖它们。
  const stubs =
    descriptor.role === 'test'
      ? { run: async () => ({ status: 'skipped', results: [] }) }
      : descriptor.role === 'build'
        ? { projectModel: async () => ({ units: [], warnings: [] }) }
        : {}
  platform.registerProvider({
    descriptor,
    implementation: { ...stubs, ...descriptor, ...methods },
  })
  return descriptor.id
}

async function expectFailure(promise, expected) {
  let caught
  try {
    await promise
  } catch (error) {
    caught = error
  }
  assert.ok(caught !== undefined, 'expected the call to reject')
  assert.ok(
    caught instanceof ProviderError || caught?.name === 'ProviderError',
    `expected ProviderError, got ${caught?.stack ?? String(caught)}`,
  )
  assert.equal(caught.name, 'ProviderError')
  assert.ok(caught.failure, 'ProviderError should expose failure')
  if (expected.domain !== undefined) assert.equal(caught.failure.domain, expected.domain)
  if (expected.code !== undefined) assert.equal(caught.failure.code, expected.code)
  if (expected.providerId !== undefined) assert.equal(caught.failure.providerId, expected.providerId)
  if (expected.message !== undefined) assert.match(caught.failure.message, expected.message)
  return caught
}

function fakeUnit() {
  return {
    id: 'fake-unit',
    dir: '.',
    name: 'Fake unit',
    kind: 'project',
    sourceRoots: ['.'],
    outputDirs: [],
    resourceDirs: [],
  }
}

// ───────────────────────────── 成功路径 ─────────────────────────────

test('RoleGateway: fake pack success paths for run / build / toolchain / test / debug roles', async () => {
  const { gateway, idByRole, fake } = setupFake()
  const {
    run: runId,
    build: buildId,
    toolchain: toolchainId,
    test: testId,
    'debug-adapter': adapterId,
  } = idByRole
  const unit = fakeUnit()
  const detectRequest = { root: ROOT, platform: 'linux', env: {} }

  // run
  const templates = await gateway.runTemplates({ root: ROOT, languageId: FAKE_LANGUAGE })
  assert.deepEqual(templates.issues, [])
  assert.deepEqual(templates.templates, [
    { providerId: runId, template: { id: 'fake-run', label: 'Fake run' } },
  ])
  assert.deepEqual(
    await gateway.runPrepare(runId, { root: ROOT, templateId: 'fake-run', config: {}, env: {} }),
    { ok: true },
  )
  assert.deepEqual(
    await gateway.runResolveArgv(runId, {
      root: ROOT,
      templateId: 'fake-run',
      config: {},
      platform: 'linux',
    }),
    { ok: true, argv: ['fake'], display: 'fake' },
  )

  // build
  assert.deepEqual(await gateway.buildDetect(detectRequest), {
    providerId: buildId,
    detected: true,
    issues: [],
  })
  const model = await gateway.buildProjectModel(buildId, detectRequest)
  assert.equal(model.warnings.length, 0)
  assert.deepEqual(model.units, [unit])
  assert.deepEqual(
    await gateway.buildClasspath(buildId, { ...detectRequest, unit }),
    { entries: [], warnings: [] },
  )
  assert.deepEqual(await gateway.buildCompile(buildId, { ...detectRequest, unit }), { ok: true, ms: 1 })

  // toolchain
  assert.deepEqual(
    await gateway.toolchainResolve(toolchainId, { root: ROOT, platform: 'linux', env: {} }),
    { kind: 'fake', path: '/fake/tool' },
  )
  assert.deepEqual(
    await gateway.toolchainInspect(toolchainId, { root: ROOT, platform: 'linux', env: {} }),
    { available: true },
  )
  assert.deepEqual(
    await gateway.toolchainInstall(toolchainId, { root: ROOT, platform: 'linux' }),
    { ok: true, path: '/fake/tool' },
  )

  // test
  const discovered = await gateway.testDiscover({ root: ROOT, languageId: FAKE_LANGUAGE })
  assert.deepEqual(discovered.issues, [])
  assert.equal(discovered.items.length, 1)
  assert.equal(discovered.items[0].providerId, testId)
  assert.equal(discovered.items[0].items[0].id, 'fake-test')
  const testRun = await gateway.testRun(testId, { root: ROOT, items: ['fake-test'] })
  assert.equal(testRun.providerId, testId)
  assert.equal(testRun.result.status, 'passed')
  assert.deepEqual(testRun.result.results, [{ id: 'fake-test', status: 'passed', durationMs: 1 }])
  assert.ok(fake.calls.some((call) => call.provider === testId && call.method === 'test.run'))

  // debug locator + adapter
  const located = await gateway.locateDebugScenarios({
    source: { kind: 'run-config', id: 'run-one', languageId: FAKE_LANGUAGE, targetKind: 'process' },
  })
  assert.deepEqual(located.issues, [])
  assert.equal(located.scenarios.length, 1)
  assert.equal(located.scenarios[0].id, 'run-one')
  assert.equal(located.scenarios[0].languageId, FAKE_LANGUAGE)

  const selected = gateway.selectDebugAdapter(FAKE_LANGUAGE, 'process')
  assert.equal(selected.kind, 'selected')
  assert.equal(selected.provider.id, adapterId)
  assert.equal(selected.reason, 'only')
  const explicit = gateway.selectDebugAdapter(FAKE_LANGUAGE, 'process', adapterId)
  assert.equal(explicit.kind, 'selected')
  assert.equal(explicit.reason, 'explicit')
  assert.equal(gateway.selectDebugAdapter(FAKE_LANGUAGE, 'process', 'ghost#adapter').kind, 'error')

  const scenario = {
    id: 'run-one',
    label: 'Run one',
    languageId: FAKE_LANGUAGE,
    targetKind: 'process',
    request: { kind: 'launch' },
    target: { kind: 'process' },
  }
  assert.deepEqual(await gateway.resolveDebugAdapter(adapterId, scenario), {
    transport: 'stdio',
    command: 'fake-dap',
    args: [],
  })
  assert.deepEqual(await gateway.resolveDebugAdapter(adapterId, { ...scenario, adapter: adapterId }), {
    transport: 'stdio',
    command: 'fake-dap',
    args: [],
  })
  assert.ok(fake.calls.some((call) => call.method === 'debug-adapter.resolveAdapter'))

  // fake build 没有实现可选的 unitForFile → unsupported（不静默返回 undefined）
  await expectFailure(
    gateway.buildUnitForFile(buildId, { ...detectRequest, file: 'a.fake' }),
    { domain: 'resolution', code: 'unsupported', providerId: buildId, message: /unitForFile/ },
  )
})

test('RoleGateway: buildUnitForFile succeeds when the provider implements the optional method', async () => {
  const { platform, gateway } = setupFake()
  const unit = fakeUnit()
  const id = 'custom#build-ext'
  let seen
  register(
    platform,
    roleDescriptor({
      id,
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 5,
    }),
    {
      detect: async () => false,
      projectModel: async () => ({ units: [], warnings: [] }),
      unitForFile: async (request, ctx) => {
        seen = { request, ctx }
        return unit
      },
    },
  )
  const request = { root: ROOT, platform: 'linux', env: {}, file: 'src/a.fake' }
  assert.deepEqual(await gateway.buildUnitForFile(id, request), unit)
  assert.equal(seen.request, request)
  assert.equal(seen.ctx.root, ROOT)
  assert.equal(seen.ctx.providerId, id)
  assert.equal('languageId' in seen.ctx, false, 'build requests carry no languageId')
  assert.equal(typeof seen.ctx.log, 'function')
  assert.ok(seen.ctx.signal instanceof AbortSignal)

  // 方法缺失：即使角色/启用状态正常也报 unsupported
  const missingId = 'custom#build-min'
  register(
    platform,
    roleDescriptor({
      id: missingId,
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 4,
    }),
    {
      detect: async () => false,
      projectModel: async () => ({ units: [], warnings: [] }),
    },
  )
  await expectFailure(gateway.buildUnitForFile(missingId, request), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: missingId,
    message: /unitForFile/,
  })
})

// ───────────────────────────── 权限 ─────────────────────────────

test('RoleGateway: testRun rejects with permission-denied when the provider lacks process.exec', async () => {
  const platform = createPlatform()
  const packId = 'fake-pack'
  const permissions = ['project.read']
  const calls = []
  // 用只含 project.read 的 manifest 注册整套 fake provider
  platform.registerManifest(createFakeManifest({ permissions }))
  platform.registerLanguage(createFakeLanguage(), { packId })
  const providers = createFakeProviders({ calls })
  for (const entry of providers) {
    platform.registerProvider({
      descriptor: entry.descriptor,
      implementation: entry.implementation,
      packId,
      permissions,
    })
  }
  const testEntry = providers.find((entry) => entry.descriptor.role === 'test')
  const gateway = new RoleGateway(platform)

  const ports = platform.portsFor(testEntry.descriptor.id)
  assert.equal(ports.execution, undefined, 'execution port must be pruned without process.exec')

  await expectFailure(
    gateway.testRun(testEntry.descriptor.id, { root: ROOT, items: ['fake-test'] }),
    {
      domain: 'permission',
      code: 'permission-denied',
      providerId: testEntry.descriptor.id,
      message: /process\.exec/,
    },
  )
  assert.equal(calls.some((call) => call.method === 'test.run'), false, 'provider.run must not run')

  // 有 process.exec 权限但宿主未注入执行端口 → 同样 permission-denied
  const platformNoPorts = new LanguagePlatform()
  installFakePack(platformNoPorts)
  const gatewayNoPorts = new RoleGateway(platformNoPorts)
  await expectFailure(
    gatewayNoPorts.testRun('fake-pack#test', { root: ROOT, items: ['fake-test'] }),
    {
      domain: 'permission',
      code: 'permission-denied',
      providerId: 'fake-pack#test',
      message: /execution port/,
    },
  )
})

// ───────────────────────────── 显式 provider 校验 ─────────────────────────────

test('RoleGateway: explicit provider methods validate and never silently fall back', async () => {
  const { platform, gateway, idByRole, fake } = setupFake()
  const runId = idByRole.run
  const buildId = idByRole.build
  const prepareRequest = { root: ROOT, templateId: 'fake-run', config: {}, env: {} }

  // 未知 provider
  await expectFailure(gateway.runPrepare('ghost#run', prepareRequest), {
    domain: 'resolution',
    code: 'not-found',
    providerId: 'ghost#run',
  })
  // 角色不匹配
  await expectFailure(gateway.runPrepare(buildId, prepareRequest), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: buildId,
    message: /role/,
  })
  // 未声明能力（即使实现了方法）
  const noCapabilityId = 'custom#run-nocap'
  register(
    platform,
    roleDescriptor({ id: noCapabilityId, role: 'run', capabilities: ['templates'], priority: 1 }),
    {
      templates: async () => [],
      prepare: async () => ({ ok: true }),
    },
  )
  await expectFailure(gateway.runPrepare(noCapabilityId, prepareRequest), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: noCapabilityId,
    message: /capability "prepare"/,
  })
  // 声明了能力但缺方法
  const noMethodId = 'custom#run-nomethod'
  register(
    platform,
    roleDescriptor({
      id: noMethodId,
      role: 'run',
      capabilities: ['prepare', 'templates'],
      priority: 1,
    }),
    {
      templates: async () => [],
    },
  )
  await expectFailure(gateway.runPrepare(noMethodId, prepareRequest), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: noMethodId,
    message: /prepare/,
  })

  // 禁用 → unsupported；重新启用后可用
  platform.setProviderEnabled(runId, false)
  await expectFailure(gateway.runPrepare(runId, prepareRequest), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: runId,
    message: /disabled/,
  })
  platform.setProviderEnabled(runId, true)
  assert.deepEqual(await gateway.runPrepare(runId, prepareRequest), { ok: true })

  // 不健康 → unsupported（带 lastError 原因）；恢复健康后可用
  platform.reportProviderHealth(runId, {
    healthy: false,
    failure: {
      providerId: runId,
      domain: 'execution',
      code: 'broken',
      message: 'unhealthy-now',
    },
  })
  await expectFailure(gateway.runPrepare(runId, prepareRequest), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: runId,
    message: /unhealthy-now/,
  })
  platform.reportProviderHealth(runId, { healthy: true })
  assert.deepEqual(await gateway.runPrepare(runId, prepareRequest), { ok: true })

  // 显式 provider 调用失败：错误归到该 provider，绝不调用 fake build 兜底
  const brokenBuildId = 'custom#build-broken'
  register(
    platform,
    roleDescriptor({
      id: brokenBuildId,
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 100,
    }),
    {
      detect: async () => false,
      projectModel: async () => {
        throw new Error('model-boom')
      },
    },
  )
  const before = fake.calls.length
  await expectFailure(
    gateway.buildProjectModel(brokenBuildId, { root: ROOT, platform: 'linux', env: {} }),
    {
      domain: 'execution',
      code: 'provider-failed',
      providerId: brokenBuildId,
      message: /model-boom/,
    },
  )
  assert.equal(fake.calls.length, before, 'explicit failure must not switch to another provider')

  // provider 自己抛的 ProviderError 保留 domain/code，只补缺失字段
  const customErrorId = 'custom#run-custom-error'
  register(
    platform,
    roleDescriptor({ id: customErrorId, role: 'run', capabilities: ['prepare'], priority: 1 }),
    {
      prepare: async () => {
        throw new ProviderError({
          providerId: customErrorId,
          domain: 'custom-domain',
          code: 'custom-code',
          message: 'custom message',
        })
      },
    },
  )
  await expectFailure(gateway.runPrepare(customErrorId, prepareRequest), {
    domain: 'custom-domain',
    code: 'custom-code',
    providerId: customErrorId,
    message: /custom message/,
  })

  // toolchain 可选方法缺失 → unsupported；resolve 返回 undefined 透传
  const tcId = 'custom#toolchain-min'
  register(
    platform,
    roleDescriptor({ id: tcId, role: 'toolchain', capabilities: ['resolve'], priority: 5 }),
    {
      resolve: async () => undefined,
    },
  )
  assert.equal(
    await gateway.toolchainResolve(tcId, { root: ROOT, platform: 'linux', env: {} }),
    undefined,
  )
  await expectFailure(
    gateway.toolchainInspect(tcId, { root: ROOT, platform: 'linux', env: {} }),
    { domain: 'resolution', code: 'unsupported', providerId: tcId, message: /inspect/ },
  )
})

// ───────────────────────────── 超时 / 取消 ─────────────────────────────

test('RoleGateway: timeout and cancellation abort ctx.signal and normalize errors', async () => {
  const { platform, gateway } = setupFake()
  let observed
  let calls = 0
  const slowId = 'slow#run'
  register(
    platform,
    roleDescriptor({ id: slowId, role: 'run', capabilities: ['prepare'], priority: 50 }),
    {
      prepare: async (_request, ctx) => {
        calls += 1
        observed = ctx.signal
        return await new Promise(() => {})
      },
    },
  )
  const request = { root: ROOT, templateId: 'slow', config: {}, env: {} }

  // 超时：真正 abort ctx.signal，并归一为 timeout
  const started = Date.now()
  await expectFailure(gateway.runPrepare(slowId, request, { timeoutMs: 30 }), {
    domain: 'execution',
    code: 'timeout',
    providerId: slowId,
    message: /timed out after 30ms/,
  })
  assert.ok(Date.now() - started < 2000)
  assert.equal(observed.aborted, true, 'ctx.signal must be aborted on timeout')

  // provider 忽略 signal、超时后才 resolve：调用仍及时以 timeout 拒绝，不等待 provider
  const lateId = 'late#run'
  register(
    platform,
    roleDescriptor({ id: lateId, role: 'run', capabilities: ['prepare'], priority: 50 }),
    {
      prepare: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        return { ok: true }
      },
    },
  )
  const lateStarted = Date.now()
  await expectFailure(gateway.runPrepare(lateId, request, { timeoutMs: 20 }), {
    domain: 'execution',
    code: 'timeout',
    providerId: lateId,
  })
  assert.ok(Date.now() - lateStarted < 150, 'must not wait for a provider that ignores the abort signal')
  await new Promise((resolve) => setTimeout(resolve, 230))

  // 外部取消：abort 后归一为 cancelled，并 abort ctx.signal
  observed = undefined
  const controller = new AbortController()
  const pending = gateway.runPrepare(slowId, request, {
    signal: controller.signal,
    timeoutMs: 5000,
  })
  setTimeout(() => controller.abort(), 25)
  await expectFailure(pending, {
    domain: 'execution',
    code: 'cancelled',
    providerId: slowId,
    message: /cancelled/,
  })
  assert.equal(observed.aborted, true, 'ctx.signal must be aborted on cancel')

  // 已中止的 signal：不调用 provider
  const before = calls
  const aborted = new AbortController()
  aborted.abort()
  await expectFailure(gateway.runPrepare(slowId, request, { signal: aborted.signal }), {
    domain: 'execution',
    code: 'cancelled',
    providerId: slowId,
  })
  assert.equal(calls, before, 'pre-aborted calls must not invoke the provider')
})

// ───────────────────────────── ProviderCallContext / 日志 ─────────────────────────────

test('RoleGateway: builds ProviderCallContext per role and forwards ctx.log to options.log', async () => {
  const logs = []
  const { platform, gateway } = setupFake({
    log: (providerId, level, message) => logs.push([providerId, level, message]),
    defaultRoot: '/default/root',
  })

  const seenRun = []
  const runId = 'ctx#run'
  register(
    platform,
    roleDescriptor({ id: runId, role: 'run', capabilities: ['prepare'], priority: 5 }),
    {
      prepare: async (_request, ctx) => {
        seenRun.push({
          root: ctx.root,
          providerId: ctx.providerId,
          hasLanguage: 'languageId' in ctx,
          signal: ctx.signal instanceof AbortSignal,
        })
        ctx.log('warn', 'hello-log')
        return { ok: true }
      },
    },
  )
  await gateway.runPrepare(runId, { root: ROOT, templateId: 't', config: {}, env: {} })
  assert.deepEqual(seenRun, [
    { root: ROOT, providerId: runId, hasLanguage: false, signal: true },
  ])
  assert.deepEqual(logs, [[runId, 'warn', 'hello-log']])

  // testDiscover：ctx.root 取请求 root，ctx.languageId 取请求 language
  const seenDiscover = []
  const discoverId = 'ctx#test'
  register(
    platform,
    roleDescriptor({
      id: discoverId,
      role: 'test',
      capabilities: ['discover'],
      languages: [FAKE_LANGUAGE],
      priority: 50,
    }),
    {
      discover: async (_request, ctx) => {
        seenDiscover.push({ root: ctx.root, languageId: ctx.languageId, providerId: ctx.providerId })
        return []
      },
    },
  )
  await gateway.testDiscover({ root: ROOT, languageId: FAKE_LANGUAGE })
  assert.deepEqual(seenDiscover, [
    { root: ROOT, languageId: FAKE_LANGUAGE, providerId: discoverId },
  ])

  // locate：请求 DTO 没有 root → 用 options.defaultRoot；languageId 取自 source
  const seenLocate = []
  const locatorId = 'ctx#locator'
  register(
    platform,
    roleDescriptor({
      id: locatorId,
      role: 'debug-locator',
      capabilities: ['locate'],
      languages: [FAKE_LANGUAGE],
      priority: 50,
    }),
    {
      locate: async (_request, ctx) => {
        seenLocate.push({ root: ctx.root, languageId: ctx.languageId, providerId: ctx.providerId })
        return []
      },
    },
  )
  await gateway.locateDebugScenarios({
    source: { kind: 'test-item', id: 't1', languageId: FAKE_LANGUAGE },
  })
  assert.deepEqual(seenLocate, [
    { root: '/default/root', languageId: FAKE_LANGUAGE, providerId: locatorId },
  ])

  // resolveDebugAdapter：ctx.root 优先用场景里的 cwd
  const seenAdapter = []
  const adapterId = 'ctx#adapter'
  register(
    platform,
    roleDescriptor({
      id: adapterId,
      role: 'debug-adapter',
      capabilities: [],
      languages: [FAKE_LANGUAGE],
      targetKinds: ['process'],
      priority: 5,
    }),
    {
      resolveAdapter: async (_scenario, ctx) => {
        seenAdapter.push({ root: ctx.root, languageId: ctx.languageId, providerId: ctx.providerId })
        return { transport: 'stdio', command: 'ctx-dap' }
      },
    },
  )
  await gateway.resolveDebugAdapter(adapterId, {
    id: 's',
    label: 'S',
    languageId: FAKE_LANGUAGE,
    targetKind: 'process',
    request: { kind: 'launch', cwd: '/req/cwd' },
    target: { kind: 'process', cwd: '/target/cwd' },
  })
  assert.deepEqual(seenAdapter, [
    { root: '/target/cwd', languageId: FAKE_LANGUAGE, providerId: adapterId },
  ])
})

// ───────────────────────────── 多 provider 聚合 ─────────────────────────────

test('RoleGateway: runTemplates merges in resolved order, tags providerId and reports issues', async () => {
  const { platform, gateway, idByRole } = setupFake()
  const brokenId = 'alt#run-broken'
  register(
    platform,
    roleDescriptor({ id: brokenId, role: 'run', capabilities: ['templates'], priority: 20 }),
    {
      templates: async () => {
        throw new Error('templates-boom')
      },
    },
  )
  const secondId = 'alt#run-second'
  register(
    platform,
    roleDescriptor({ id: secondId, role: 'run', capabilities: ['templates'], priority: 5 }),
    {
      templates: async () => [{ id: 'second-run', label: 'Second run' }],
    },
  )
  const result = await gateway.runTemplates({ root: ROOT })
  assert.deepEqual(result.issues, [
    { providerId: brokenId, code: 'provider-failed', message: 'templates-boom' },
  ])
  assert.deepEqual(result.templates, [
    { providerId: idByRole.run, template: { id: 'fake-run', label: 'Fake run' } },
    { providerId: secondId, template: { id: 'second-run', label: 'Second run' } },
  ])
})

test('RoleGateway: testDiscover keeps successful providers and reports issues when one fails', async () => {
  const { platform, gateway, idByRole } = setupFake()
  const brokenId = 'alt#test-broken'
  register(
    platform,
    roleDescriptor({
      id: brokenId,
      role: 'test',
      capabilities: ['discover'],
      languages: [FAKE_LANGUAGE],
      priority: 20,
    }),
    {
      discover: async () => {
        throw new Error('discover-boom')
      },
    },
  )
  const secondId = 'alt#test-second'
  register(
    platform,
    roleDescriptor({
      id: secondId,
      role: 'test',
      capabilities: ['discover'],
      languages: [FAKE_LANGUAGE],
      priority: 5,
    }),
    {
      discover: async () => [{ id: 'second-test', label: 'Second', kind: 'test' }],
    },
  )
  // 其它语言的 provider 不参与 fake 语言解析
  let otherCalled = false
  register(
    platform,
    roleDescriptor({
      id: 'alt#test-other',
      role: 'test',
      capabilities: ['discover'],
      languages: ['other-language'],
      priority: 99,
    }),
    {
      discover: async () => {
        otherCalled = true
        return []
      },
    },
  )

  const result = await gateway.testDiscover({ root: ROOT, languageId: FAKE_LANGUAGE })
  assert.equal(otherCalled, false, 'providers for other languages must not be called')
  assert.deepEqual(result.issues, [
    { providerId: brokenId, code: 'provider-failed', message: 'discover-boom' },
  ])
  assert.deepEqual(result.items.map((entry) => entry.providerId), [idByRole.test, secondId])
  assert.equal(result.items[0].items[0].id, 'fake-test')
  assert.equal(result.items[1].items[0].id, 'second-test')

  // 未给 languageId：test provider 都是 language scope，shared resolver 无候选
  const withoutLanguage = await gateway.testDiscover({ root: ROOT })
  assert.deepEqual(withoutLanguage, { items: [], issues: [] })
})

test('RoleGateway: locateDebugScenarios merges/dedupes by id and continues past failures', async () => {
  const { platform, gateway } = setupFake()
  const brokenId = 'alt#locator-broken'
  register(
    platform,
    roleDescriptor({
      id: brokenId,
      role: 'debug-locator',
      capabilities: ['locate'],
      languages: [FAKE_LANGUAGE],
      priority: 30,
    }),
    {
      locate: async () => {
        throw new Error('locate-boom')
      },
    },
  )
  const customScenario = (id, label) => ({
    id,
    label,
    languageId: FAKE_LANGUAGE,
    targetKind: 'process',
    request: { kind: 'launch' },
    target: { kind: 'process' },
  })
  const customId = 'alt#locator-custom'
  register(
    platform,
    roleDescriptor({
      id: customId,
      role: 'debug-locator',
      capabilities: ['locate'],
      languages: [FAKE_LANGUAGE],
      priority: 20,
    }),
    {
      locate: async () => [customScenario('shared', 'first'), customScenario('only-custom', 'custom')],
    },
  )

  // fake locator（priority 10）也会为 source.id "shared" 返回同 id 场景 → 应被去重丢弃
  const result = await gateway.locateDebugScenarios({
    source: { kind: 'run-config', id: 'shared', languageId: FAKE_LANGUAGE, targetKind: 'process' },
  })
  assert.deepEqual(result.issues, [
    { providerId: brokenId, code: 'provider-failed', message: 'locate-boom' },
  ])
  assert.deepEqual(result.scenarios.map((scenario) => scenario.id), ['shared', 'only-custom'])
  assert.equal(result.scenarios[0].label, 'first', 'first occurrence (higher priority) wins on duplicate id')
  assert.equal(result.scenarios[1].label, 'custom')

  // 没有 languageId：language scope locator 无候选
  const withoutLanguage = await gateway.locateDebugScenarios({
    source: { kind: 'run-config', id: 'x' },
  })
  assert.deepEqual(withoutLanguage, { scenarios: [], issues: [] })
})

test('RoleGateway: buildDetect tries providers in order, records issues and stops at first true', async () => {
  const platform = createPlatform()
  const gateway = new RoleGateway(platform)
  const order = []
  register(
    platform,
    roleDescriptor({ id: 'alt#build-broken', role: 'build', capabilities: ['detect'], priority: 30 }),
    {
      detect: async () => {
        order.push('broken')
        throw new Error('detect-boom')
      },
    },
  )
  register(
    platform,
    roleDescriptor({ id: 'alt#build-false', role: 'build', capabilities: ['detect'], priority: 20 }),
    {
      detect: async () => {
        order.push('false')
        return false
      },
    },
  )
  register(
    platform,
    roleDescriptor({ id: 'alt#build-true', role: 'build', capabilities: ['detect'], priority: 10 }),
    {
      detect: async () => {
        order.push('true')
        return true
      },
    },
  )
  register(
    platform,
    roleDescriptor({ id: 'alt#build-after', role: 'build', capabilities: ['detect'], priority: 1 }),
    {
      detect: async () => {
        order.push('after')
        return true
      },
    },
  )

  const result = await gateway.buildDetect({ root: ROOT, platform: 'linux', env: {} })
  assert.deepEqual(result, {
    providerId: 'alt#build-true',
    detected: true,
    issues: [{ providerId: 'alt#build-broken', code: 'provider-failed', message: 'detect-boom' }],
  })
  assert.deepEqual(order, ['broken', 'false', 'true'], 'first true wins and later providers are not called')

  // 全部失败/未命中：detected false，仍返回全部 issue
  const platform2 = createPlatform()
  const gateway2 = new RoleGateway(platform2)
  register(
    platform2,
    roleDescriptor({ id: 'alt2#build-broken', role: 'build', capabilities: ['detect'], priority: 20 }),
    {
      detect: async () => {
        throw new Error('one-boom')
      },
    },
  )
  register(
    platform2,
    roleDescriptor({ id: 'alt2#build-false', role: 'build', capabilities: ['detect'], priority: 10 }),
    {
      detect: async () => false,
    },
  )
  assert.deepEqual(await gateway2.buildDetect({ root: ROOT, platform: 'linux', env: {} }), {
    detected: false,
    issues: [{ providerId: 'alt2#build-broken', code: 'provider-failed', message: 'one-boom' }],
  })

  // 没有候选
  assert.deepEqual(
    await new RoleGateway(createPlatform()).buildDetect({ root: ROOT, platform: 'linux', env: {} }),
    { detected: false, issues: [] },
  )
})

// ───────────────────────────── debug adapter 校验 ─────────────────────────────

test('RoleGateway: resolveDebugAdapter validates scenario adapter, language and target kind', async () => {
  const { gateway, idByRole } = setupFake()
  const adapterId = idByRole['debug-adapter']
  const base = {
    id: 's1',
    label: 'S1',
    languageId: FAKE_LANGUAGE,
    targetKind: 'process',
    request: { kind: 'launch' },
    target: { kind: 'process' },
  }

  await expectFailure(gateway.resolveDebugAdapter(adapterId, { ...base, adapter: 'other#adapter' }), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: adapterId,
    message: /other#adapter/,
  })
  await expectFailure(gateway.resolveDebugAdapter(adapterId, { ...base, languageId: 'other' }), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: adapterId,
    message: /language "other"/,
  })
  await expectFailure(gateway.resolveDebugAdapter(adapterId, { ...base, targetKind: 'weird' }), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: adapterId,
    message: /target kind "weird"/,
  })
  await expectFailure(gateway.resolveDebugAdapter('ghost#adapter', base), {
    domain: 'resolution',
    code: 'not-found',
    providerId: 'ghost#adapter',
  })
  await expectFailure(gateway.resolveDebugAdapter(idByRole.run, base), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: idByRole.run,
  })
})

// ───────────────────── runPrepare 构建端口注入（W4） ─────────────────────

test('RoleGateway: runPrepare selects and binds the first detected build provider as a RunPrepareBuildPort', async () => {
  const platform = createPlatform()
  const logs = []
  const gateway = new RoleGateway(platform, {
    log: (providerId, level, message) => logs.push([providerId, level, message]),
  })
  const detected = []
  let noDetectCalled = false
  let afterCalled = false

  register(
    platform,
    roleDescriptor({
      id: 'prep#build-broken',
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 40,
    }),
    {
      detect: async () => {
        throw new Error('detect-boom')
      },
    },
  )
  register(
    platform,
    roleDescriptor({
      id: 'prep#build-nodetect',
      role: 'build',
      capabilities: ['projectModel'],
      priority: 35,
    }),
    {
      detect: async () => {
        noDetectCalled = true
        return true
      },
    },
  )
  register(
    platform,
    roleDescriptor({
      id: 'prep#build-false',
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 30,
    }),
    {
      detect: async (request) => {
        detected.push({ id: 'prep#build-false', request })
        return false
      },
    },
  )
  const unit = {
    id: 'app',
    dir: 'app',
    name: 'app',
    kind: 'module',
    sourceRoots: ['app/src/main/java'],
    outputDirs: ['app/target/classes'],
    resourceDirs: [],
  }
  const calls = []
  const winnerId = register(
    platform,
    roleDescriptor({
      id: 'prep#build-true',
      role: 'build',
      capabilities: ['detect', 'projectModel', 'classpath', 'compile'],
      priority: 20,
    }),
    {
      detect: async (request) => {
        detected.push({ id: 'prep#build-true', request })
        return true
      },
      projectModel: async (request, ctx) => {
        calls.push(['projectModel', request, ctx.providerId, ctx.root])
        return { units: [unit], warnings: [] }
      },
      unitForFile: async (request) => {
        calls.push(['unitForFile', request])
        return unit
      },
      classpath: async (request) => {
        calls.push(['classpath', request])
        return { entries: ['lib/a.jar'], warnings: [] }
      },
      compile: async (request) => {
        calls.push(['compile', request])
        return { ok: true, ms: 5, initialLog: 'compiled' }
      },
    },
  )
  register(
    platform,
    roleDescriptor({
      id: 'prep#build-after',
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 10,
    }),
    {
      detect: async () => {
        afterCalled = true
        return true
      },
    },
  )

  const runId = 'prep#run'
  const env = { JAVA_HOME: '/fake/jdk' }
  let seenBuild
  register(platform, roleDescriptor({ id: runId, role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      seenBuild = request.build
      assert.ok(seenBuild !== undefined, 'run provider receives the bound build port')
      assert.equal(seenBuild.providerId, winnerId)
      const base = { root: ROOT, platform: 'linux', env: request.env }
      assert.equal(await seenBuild.detect(base), true)
      assert.deepEqual(await seenBuild.projectModel(base), { units: [unit], warnings: [] })
      assert.equal(await seenBuild.unitForFile({ ...base, file: 'app/src/main/java/App.java' }), unit)
      assert.deepEqual(await seenBuild.classpath({ ...base, unit }), {
        entries: ['lib/a.jar'],
        warnings: [],
      })
      assert.deepEqual(await seenBuild.compile({ ...base, unit }), {
        ok: true,
        ms: 5,
        initialLog: 'compiled',
      })
      return { ok: true }
    },
  })

  assert.deepEqual(
    await gateway.runPrepare(runId, { root: ROOT, templateId: 'prep-run', config: {}, env }, { platform: 'linux' }),
    { ok: true },
  )
  // 选择阶段只调 detect：broken 记日志并跳过、缺 detect 能力者跳过、false 继续、true 胜出；
  // 第三条是 run provider 经注入端口自己调 build.detect（路由到胜出者）。
  assert.deepEqual(
    detected.map((entry) => entry.id),
    ['prep#build-false', 'prep#build-true', 'prep#build-true'],
  )
  assert.deepEqual(detected[0].request, { root: ROOT, platform: 'linux', env })
  assert.deepEqual(detected[2].request, { root: ROOT, platform: 'linux', env })
  assert.equal(noDetectCalled, false, 'candidate without declared detect capability is never called')
  assert.equal(afterCalled, false, 'later providers are not probed after first true')
  const brokenLog = logs.find(([providerId]) => providerId === 'prep#build-broken')
  assert.equal(brokenLog?.[1], 'warn')
  assert.match(brokenLog?.[2] ?? '', /detect-boom/)
  const noDetectLog = logs.find(([providerId]) => providerId === 'prep#build-nodetect')
  assert.equal(noDetectLog?.[1], 'warn')
  assert.match(noDetectLog?.[2] ?? '', /capability "detect"/)
  // 端口方法路由到被选中的 provider；请求原样转发，context 的 providerId/root 正确
  assert.deepEqual(
    calls.map(([method]) => method),
    ['projectModel', 'unitForFile', 'classpath', 'compile'],
  )
  const base = { root: ROOT, platform: 'linux', env }
  assert.deepEqual(calls[0][1], base)
  assert.equal(calls[0][2], winnerId)
  assert.equal(calls[0][3], ROOT)
  assert.equal(calls[1][1].file, 'app/src/main/java/App.java')
  assert.equal(calls[2][1].unit, unit)
  assert.equal(calls[3][1].unit, unit)
})

test('RoleGateway: runPrepare preserves an explicit request.build and injects nothing without a detected build tool', async () => {
  // 调用方自带端口：原样保留，不探测 build provider
  const platform = createPlatform()
  const gateway = new RoleGateway(platform)
  let buildDetectCalls = 0
  register(
    platform,
    roleDescriptor({
      id: 'explicit#build',
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 10,
    }),
    {
      detect: async () => {
        buildDetectCalls += 1
        return true
      },
    },
  )
  const prepared = []
  register(platform, roleDescriptor({ id: 'explicit#run', role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      prepared.push(request)
      return { ok: true }
    },
  })
  const explicitPort = {
    providerId: 'custom#port',
    detect: async () => false,
    projectModel: async () => ({ units: [], warnings: [] }),
  }
  assert.deepEqual(
    await gateway.runPrepare('explicit#run', {
      root: ROOT,
      templateId: 't',
      config: {},
      env: {},
      build: explicitPort,
    }),
    { ok: true },
  )
  assert.equal(buildDetectCalls, 0, 'explicit request.build bypasses build detection')
  assert.equal(prepared[0].build, explicitPort, 'explicit build port is not replaced')

  // 全部未命中 / detect 失败：不注入 build，仍正常调用 run provider
  const platform2 = createPlatform()
  const gateway2 = new RoleGateway(platform2)
  const detectRequests = []
  register(
    platform2,
    roleDescriptor({
      id: 'none#build-false',
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 20,
    }),
    {
      detect: async (request) => {
        detectRequests.push(request)
        return false
      },
    },
  )
  register(
    platform2,
    roleDescriptor({
      id: 'none#build-broken',
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 10,
    }),
    {
      detect: async () => {
        throw new Error('detect-failure')
      },
    },
  )
  const seen = []
  register(platform2, roleDescriptor({ id: 'none#run', role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      seen.push(request)
      return { ok: true }
    },
  })
  const env = { PATH: '/bin' }
  assert.deepEqual(
    await gateway2.runPrepare('none#run', { root: ROOT, templateId: 't', config: {}, env }),
    { ok: true },
  )
  assert.equal(seen.length, 1)
  assert.equal('build' in seen[0], false, 'no build port injected when no build tool detects')
  assert.deepEqual(detectRequests, [{ root: ROOT, platform: process.platform, env }])

  // 没有任何 build provider 候选
  const platform3 = createPlatform()
  const gateway3 = new RoleGateway(platform3)
  let noCandidateRequest
  register(platform3, roleDescriptor({ id: 'none#run2', role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      noCandidateRequest = request
      return { ok: true }
    },
  })
  assert.deepEqual(
    await gateway3.runPrepare('none#run2', { root: ROOT, templateId: 't', config: {}, env }),
    { ok: true },
  )
  assert.equal('build' in noCandidateRequest, false)
})

test('RoleGateway: injected build port revalidates the provider per call and keeps ProviderError attribution', async () => {
  const platform = createPlatform()
  const gateway = new RoleGateway(platform)
  const unit = fakeUnit()
  const base = { root: ROOT, platform: 'linux', env: {} }
  const minimalId = 'port#build-min'
  register(
    platform,
    roleDescriptor({
      id: minimalId,
      role: 'build',
      capabilities: ['detect', 'projectModel'],
      priority: 20,
    }),
    {
      detect: async () => true,
      projectModel: async () => ({ units: [unit], warnings: [] }),
      // 故意实现但未声明能力（且不实现 compile）：端口调用必须按能力/方法校验拒绝
      classpath: async () => ({ entries: [], warnings: [] }),
    },
  )
  let port
  register(platform, roleDescriptor({ id: 'port#capture', role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      port = request.build
      return { ok: true }
    },
  })
  assert.deepEqual(
    await gateway.runPrepare('port#capture', { root: ROOT, templateId: 't', config: {}, env: {} }),
    { ok: true },
  )
  assert.ok(port !== undefined)
  assert.equal(port.providerId, minimalId)
  assert.deepEqual(await port.projectModel(base), { units: [unit], warnings: [] })
  await expectFailure(port.classpath({ ...base, unit }), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: minimalId,
    message: /capability "classpath"/,
  })
  await expectFailure(port.compile({ ...base, unit }), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: minimalId,
    message: /capability "compile"/,
  })

  // 声明了能力但没实现方法
  const noMethodId = 'port#build-nomethod'
  register(
    platform,
    roleDescriptor({
      id: noMethodId,
      role: 'build',
      capabilities: ['detect', 'projectModel', 'compile'],
      priority: 30,
    }),
    {
      detect: async () => true,
      projectModel: async () => ({ units: [], warnings: [] }),
    },
  )
  let port2
  register(platform, roleDescriptor({ id: 'port#capture2', role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      port2 = request.build
      return { ok: true }
    },
  })
  await gateway.runPrepare('port#capture2', { root: ROOT, templateId: 't', config: {}, env: {} })
  assert.equal(port2.providerId, noMethodId, 'higher-priority detected provider wins')
  await expectFailure(port2.compile({ ...base, unit }), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: noMethodId,
    message: /does not implement build\.compile\(\)/,
  })
  // 运行中禁用：下一次端口调用失败，不静默换源
  platform.setProviderEnabled(noMethodId, false)
  await expectFailure(port2.projectModel(base), {
    domain: 'resolution',
    code: 'unsupported',
    providerId: noMethodId,
    message: /disabled/,
  })
  platform.setProviderEnabled(noMethodId, true)
  assert.deepEqual(await port2.projectModel(base), { units: [], warnings: [] })

  // provider 运行期抛错：noMethod provider 没有 compile，换一个真的抛错的
  const brokenId = 'port#build-broken'
  register(
    platform,
    roleDescriptor({
      id: brokenId,
      role: 'build',
      capabilities: ['detect', 'projectModel', 'compile'],
      priority: 40,
    }),
    {
      detect: async () => true,
      projectModel: async () => ({ units: [], warnings: [] }),
      compile: async () => {
        throw new Error('compile-boom')
      },
    },
  )
  let port3
  register(platform, roleDescriptor({ id: 'port#capture3', role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      port3 = request.build
      return { ok: true }
    },
  })
  await gateway.runPrepare('port#capture3', { root: ROOT, templateId: 't', config: {}, env: {} })
  assert.equal(port3.providerId, brokenId)
  await expectFailure(port3.compile({ ...base, unit }), {
    domain: 'execution',
    code: 'provider-failed',
    providerId: brokenId,
    message: /compile-boom/,
  })
})

test('RoleGateway: outer runPrepare cancellation aborts nested build port calls', async () => {
  const platform = createPlatform()
  const gateway = new RoleGateway(platform)
  let buildAborted = false
  let signalStarted
  const started = new Promise((resolve) => {
    signalStarted = resolve
  })
  register(
    platform,
    roleDescriptor({
      id: 'cancel#build',
      role: 'build',
      capabilities: ['detect', 'projectModel', 'compile'],
      priority: 10,
    }),
    {
      detect: async () => true,
      projectModel: async () => ({ units: [], warnings: [] }),
      compile: async (_request, ctx) => {
        ctx.signal.addEventListener(
          'abort',
          () => {
            buildAborted = true
          },
          { once: true },
        )
        signalStarted()
        return await new Promise(() => {})
      },
    },
  )
  register(platform, roleDescriptor({ id: 'cancel#run', role: 'run', capabilities: ['prepare'], priority: 1 }), {
    prepare: async (request) => {
      assert.ok(request.build !== undefined)
      return await request.build.compile({
        root: request.root,
        platform: 'linux',
        env: request.env,
        unit: fakeUnit(),
      })
    },
  })
  const controller = new AbortController()
  const pending = gateway.runPrepare(
    'cancel#run',
    { root: ROOT, templateId: 't', config: {}, env: {} },
    { signal: controller.signal, platform: 'linux' },
  )
  await started
  controller.abort()
  await expectFailure(pending, {
    domain: 'execution',
    code: 'cancelled',
    providerId: 'cancel#run',
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(buildAborted, true, 'nested build call observes the outer cancel signal')
})
