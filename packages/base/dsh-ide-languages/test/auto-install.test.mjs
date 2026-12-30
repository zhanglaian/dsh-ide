// W10：受管语言服务首用自动安装的宿主侧单元测试。
//
// 真实网络下载不在这里跑（artifact-install 已有自己的测试）；这里验证：
// 自动安装偏好文件默认值 / 持久化 / 坏数据容错；编排器只装缺失受管产物、先 runtime
// 后 server、跳过 discover / 可选 / 自定义路径 / 已禁用；失败不循环；显式 forget
// 可重试；并发单飞与 installing 进度；/servers 状态行合并 installing + progress。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const {
  AutoInstallPreference,
  AutoInstallOrchestrator,
} = await import('../lib/host/auto-install.js')
const { ServerStatusEndpoint } = await import('../lib/host/server-status-endpoint.js')
const { ArtifactEndpoint } = await import('../lib/host/artifact-endpoint.js')
const { LanguagePlatform } = await import('../lib/host/kernel.js')
const { makeFeatureDescriptor, makeImplementation } = await import('./host-helpers.mjs')

const PROVIDER_ID = 'pack#srv'

function artifact(artifactId, role, overrides = {}) {
  return {
    providerId: PROVIDER_ID,
    artifactId,
    role,
    label: artifactId,
    autoKind: 'managed',
    installable: true,
    installed: false,
    state: 'missing',
    requiredForStartup: true,
    ...overrides,
  }
}

function makeFakeArtifacts(initialArtifacts, options = {}) {
  const installs = []
  const lifetime = []
  const jobs = new Map()
  let nextId = 1
  const state = {
    artifacts: initialArtifacts,
    installOutcome: options.installOutcome ?? 'succeeded',
    running: options.running === true,
  }
  const api = {
    async listArtifacts() {
      return { ok: true, artifacts: state.artifacts }
    },
    async installArtifact(input, callOptions) {
      installs.push({ input: { ...input }, options: callOptions })
      const id = `job-${String(nextId++)}`
      const job = {
        id,
        providerId: input.providerId,
        artifactId: input.artifactId,
        root: input.root,
        state: 'running',
        startedAt: 1,
        updatedAt: 1,
        message: 'downloading',
        percent: 10,
      }
      jobs.set(id, job)
      lifetime.push({ id, job })
      return { ok: true, job }
    },
    jobOf(jobId) {
      return jobs.get(jobId)
    },
    cancelArtifact(input) {
      const job = jobs.get(input.jobId)
      if (job === undefined) return { ok: false, message: 'unknown', status: 404 }
      const next = { ...job, state: 'cancelled', message: 'cancelled' }
      jobs.set(input.jobId, next)
      return { ok: true, job: next }
    },
  }
  return {
    api,
    installs,
    jobs,
    state,
    finish(jobId = [...jobs.keys()].at(-1)) {
      const job = jobs.get(jobId)
      const next = {
        ...job,
        state: state.installOutcome,
        percent: 100,
        ...(state.installOutcome === 'failed'
          ? { error: 'download failed', message: 'download failed' }
          : {}),
      }
      jobs.set(jobId, next)
    },
  }
}

function makeOrchestrator(fake, enabled = true) {
  return new AutoInstallOrchestrator({
    artifacts: fake.api,
    enabled: () => enabled,
    pollMs: 1,
  })
}

function makeContext(root = '/ws/a', settings = {}) {
  return {
    root,
    settings,
    languageId: 'demo',
    providerId: PROVIDER_ID,
    signal: new AbortController().signal,
    log: () => undefined,
    platform: 'test',
    env: {},
  }
}

const provider = { id: PROVIDER_ID }

test('AutoInstallPreference：默认开启、持久化、损坏回退、默认关闭', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-install-pref-'))
  t.after(async () => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'language-service-auto-install.json')
  const pref = new AutoInstallPreference({ filePath: file })
  assert.equal(await pref.getEnabled(), true, '缺文件默认开启')
  assert.equal(await pref.setEnabled(false), false)
  assert.equal(await pref.getEnabled(), false)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, enabled: false })
  const second = new AutoInstallPreference({ filePath: file })
  assert.equal(await second.getEnabled(), false, '新实例应从文件恢复')
  await second.setEnabled(true)
  assert.equal(await pref.getEnabled(), false, '旧实例不偷偷刷新已缓存值')
  const third = new AutoInstallPreference({ filePath: file })
  assert.equal(await third.getEnabled(), true)

  await writeFile(file, '{broken', 'utf8')
  const broken = new AutoInstallPreference({ filePath: file, log: () => undefined })
  assert.equal(await broken.getEnabled(), true, '坏文件回退默认值')
  await writeFile(file, JSON.stringify({ enabled: 'yes' }), 'utf8')
  const wrong = new AutoInstallPreference({ filePath: file, defaultEnabled: false })
  assert.equal(await wrong.getEnabled(), false, '非布尔值回退 defaultEnabled')
})

test('自动安装：只装缺失的 managed rquired 产物，先 runtime 后 server，跳过 discover/可选/已装', async () => {
  const fake = makeFakeArtifacts([
    artifact('server', 'server'),
    artifact('typescript', 'runtime'),
    artifact('discover-only', 'runtime', { autoKind: 'discover', installable: false, autoReason: 'project' }),
    artifact('optional-runtime', 'runtime', { requiredForStartup: false }),
    artifact('already', 'runtime', { installed: true, state: 'installed' }),
  ])
  fake.state.installOutcome = 'succeeded'
  const orch = makeOrchestrator(fake)
  const done = await driveInstall(orch, fake)
  assert.equal(done.settled, true)
  assert.equal(await done.promise, true)
  assert.deepEqual(
    fake.installs.map((entry) => entry.input.artifactId),
    ['typescript', 'server'],
    '先 runtime 后 server，且不装 discover/可选/已装',
  )
  assert.deepEqual(
    fake.installs.map((entry) => entry.options.notifyInstalled),
    [false, false],
    '自动安装不让 onInstalled 把正在启动的会话拆掉',
  )
  assert.deepEqual(orch.listActive(), [])
})

async function driveInstall(orch, fake, context = makeContext()) {
  const promise = orch.ensure(provider, context)
  let settled = false
  let result
  promise.then(
    (value) => {
      settled = true
      result = value
    },
    () => {
      settled = true
    },
  )
  for (let round = 0; round < 500 && !settled; round += 1) {
    for (const job of fake.jobs.values()) {
      if (job.state === 'running') fake.finish(job.id)
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return { promise, settled, result }
}

test('自动安装：所有缺件装完后返回 true；下一次缺件已无则 false 且不重复安装', async () => {
  const fake = makeFakeArtifacts([artifact('server', 'server'), artifact('runtime', 'runtime')])
  const orch = makeOrchestrator(fake)
  const done = await driveInstall(orch, fake, makeContext())
  assert.equal(done.settled, true)
  assert.equal(await done.promise, true)
  assert.deepEqual(
    fake.installs.map((entry) => entry.input.artifactId),
    ['runtime', 'server'],
  )
  fake.state.artifacts = fake.state.artifacts.map((item) => ({ ...item, installed: true, state: 'installed' }))
  assert.equal(await orch.ensure(provider, makeContext()), false, '已装齐后不触发自动安装')
})

test('自动安装：关闭开关 / 服务 disabled / 自定义路径都不下载', async () => {
  const fake = makeFakeArtifacts([artifact('server', 'server')])
  const disabledByPref = makeOrchestrator(fake, false)
  assert.equal(await disabledByPref.ensure(provider, makeContext()), false)
  const orch = makeOrchestrator(fake)
  assert.equal(await orch.ensure(provider, makeContext('/ws/a', { enabled: false })), false)
  assert.equal(
    await orch.ensure(provider, makeContext('/ws/a', { binary: { path: '/opt/custom-server' } })),
    false,
  )
  assert.equal(await orch.ensure(provider, makeContext('/ws/a', { jdkPath: '/opt/jdk' })), false)
  assert.equal(fake.installs.length, 0)
})

test('自动安装：显式 installPolicy=manual 时即使未配置自定义路径也不安装', async () => {
  const fake = makeFakeArtifacts([artifact('server', 'server')])
  const orch = makeOrchestrator(fake, true)
  const done = await driveInstall(
    orch,
    fake,
    makeContext('/ws/a', { installPolicy: 'manual' }),
  )
  assert.equal(done.settled, true, 'manual 应直接返回 false，不启动安装任务')
  assert.equal(await done.promise, false)
  assert.equal(fake.installs.length, 0)
  assert.deepEqual(orch.listActive(), [])
})

test('自动安装：显式 installPolicy=auto 忽略残留的自定义路径字段并安装缺失受管产物', async () => {
  const fake = makeFakeArtifacts([artifact('server', 'server'), artifact('runtime', 'runtime')])
  const orch = makeOrchestrator(fake, true)
  const settings = {
    installPolicy: 'auto',
    binary: { path: '/opt/custom-server' },
    jdkPath: '/opt/jdk',
  }
  const done = await driveInstall(orch, fake, makeContext('/ws/a', settings))
  assert.equal(done.settled, true)
  assert.equal(await done.promise, true)
  assert.deepEqual(
    fake.installs.map((entry) => entry.input.artifactId),
    ['runtime', 'server'],
    '显式 auto 不应被残留路径字段拦下',
  )
})

test('自动安装：显式 installPolicy=auto 不受旧全局偏好关闭阻塞，但仍尊重服务 enabled=false', async () => {
  const fake = makeFakeArtifacts([artifact('server', 'server')])
  const orch = makeOrchestrator(fake, false)
  const done = await driveInstall(orch, fake, makeContext('/ws/a', { installPolicy: 'auto' }))
  assert.equal(done.settled, true)
  assert.equal(await done.promise, true, '旧全局偏好开关关闭时显式 auto 仍应安装')
  assert.deepEqual(fake.installs.map((entry) => entry.input.artifactId), ['server'])

  const disabledFake = makeFakeArtifacts([artifact('server', 'server')])
  const disabledOrch = makeOrchestrator(disabledFake, true)
  const disabled = await driveInstall(
    disabledOrch,
    disabledFake,
    makeContext('/ws/a', { installPolicy: 'auto', enabled: false }),
  )
  assert.equal(disabled.settled, true)
  assert.equal(await disabled.promise, false, '服务显式关闭时即使 installPolicy=auto 也不安装')
  assert.equal(disabledFake.installs.length, 0)
})

test('自动安装：失败抛可读 ProviderError，不循环；forget 后才会再次尝试', async () => {
  const fake = makeFakeArtifacts([artifact('server', 'server')])
  fake.state.installOutcome = 'failed'
  const orch = makeOrchestrator(fake)
  const first = await driveInstall(orch, fake)
  assert.equal(first.settled, true)
  await assert.rejects(first.promise, (error) => {
    assert.equal(error.failure?.code, 'install-failed')
    assert.match(error.failure?.message ?? '', /automatic installation of server/)
    return true
  })
  assert.equal(fake.installs.length, 1)
  assert.equal(await orch.ensure(provider, makeContext()), false, '失败后同一进程不自动重复')
  assert.equal(fake.installs.length, 1)
  orch.forget(PROVIDER_ID, '/ws/a')
  fake.state.installOutcome = 'succeeded'
  const second = await driveInstall(orch, fake)
  assert.equal(second.settled, true)
  assert.equal(await second.promise, true)
  assert.equal(fake.installs.length, 2)
})

test('自动安装：并发 ensure 单飞；安装中 listActive 暴露进度，完成后清空', async () => {
  const fake = makeFakeArtifacts([artifact('server', 'server', { label: 'Demo server' })])
  const orch = makeOrchestrator(fake)
  const p1 = orch.ensure(provider, makeContext())
  const p2 = orch.ensure(provider, makeContext())
  for (let index = 0; index < 100 && fake.installs.length === 0; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  assert.equal(fake.installs.length, 1, '并发调用只开始一个安装任务')
  assert.deepEqual(orch.listActive(), [
    { providerId: PROVIDER_ID, root: '/ws/a', progress: { artifactId: 'server', percent: 10, message: 'downloading' } },
  ])
  fake.finish('job-1')
  assert.equal(await p1, true)
  assert.equal(await p2, true)
  assert.equal(fake.installs.length, 1)
  assert.deepEqual(orch.listActive(), [])
})

test('/servers：安装中的 provider/root 合成 installing 行（带 progress），不混入 stopped', () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: PROVIDER_ID, role: 'language-server', features: ['hover'] })
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, { async resolveServer() { return undefined } }),
  })
  const endpoint = new ServerStatusEndpoint({
    platform,
    engine: {
      sessionStatuses: () => [],
      recentFailures: () => [],
      disposeProvider: () => 0,
      clearFailure: () => 0,
    },
    installStates: () => [
      { providerId: PROVIDER_ID, root: '/ws/a', progress: { artifactId: 'server', percent: 42, message: 'downloading' } },
    ],
  })
  const result = endpoint.listServers()
  assert.equal(result.ok, true)
  assert.deepEqual(result.servers, [
    {
      providerId: PROVIDER_ID,
      root: '/ws/a',
      state: 'installing',
      healthy: false,
      progress: { artifactId: 'server', percent: 42, message: 'downloading' },
    },
  ])
})

test('自动安装 × 真实 ArtifactEndpoint / ServerStatusEndpoint：runtime → server、进度透传与落盘状态（注入无网络安装器）', async () => {
  const platform = new LanguagePlatform()
  const installed = new Set()
  const calls = []
  const pending = new Map()
  const fakeInstaller = {
    install(request) {
      const artifactId = request.slot.scope === 'runtime' ? request.slot.artifactId : 'server'
      calls.push({ artifactId, slot: request.slot })
      request.onProgress?.({
        artifactId,
        phase: 'downloading',
        percent: 42,
        message: `downloading ${artifactId}`,
      })
      return new Promise((resolve) => {
        pending.set(artifactId, () => {
          installed.add(artifactId)
          resolve({ ok: true, version: '1.0.0', message: `installed ${artifactId}` })
        })
      })
    },
  }
  const artifactOf = (id, role, label) => ({
    id,
    role,
    label,
    requiredForStartup: true,
    auto: { kind: 'managed', install: { kind: 'artifact' } },
    async inspect() {
      return installed.has(id)
        ? { present: true, version: '1.0.0', path: `/isolated-ide-home/${id}` }
        : { present: false, reason: `${id} is missing` }
    },
  })
  const descriptor = makeFeatureDescriptor({ id: PROVIDER_ID, role: 'language-server', features: ['hover'] })
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async resolveServer() {
        return undefined
      },
      async artifacts() {
        return [artifactOf('runtime', 'runtime', 'Fake runtime'), artifactOf('server', 'server', 'Fake server')]
      },
    }),
  })
  let onInstalledCalls = 0
  const endpoint = new ArtifactEndpoint({
    platform: () => platform,
    installer: fakeInstaller,
    onInstalled: () => {
      onInstalledCalls += 1
    },
  })
  const orchestrator = new AutoInstallOrchestrator({
    artifacts: endpoint,
    enabled: () => true,
    pollMs: 2,
  })
  const serverStatus = new ServerStatusEndpoint({
    platform,
    engine: {
      sessionStatuses: () => [],
      recentFailures: () => [],
      disposeProvider: () => 0,
      clearFailure: () => 0,
    },
    installStates: () => orchestrator.listActive(),
  })
  const waitFor = async (predicate, label) => {
    for (let index = 0; index < 500; index += 1) {
      if (await predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.fail(`timed out waiting for ${label}`)
  }
  const installingRows = () => {
    const listed = serverStatus.listServers('/ws/a')
    assert.equal(listed.ok, true)
    return listed.servers.filter((row) => row.state === 'installing')
  }

  const promise = orchestrator.ensure({ id: PROVIDER_ID }, makeContext())
  await waitFor(() => calls.length === 1, 'first install call')
  assert.deepEqual(calls.map((call) => call.artifactId), ['runtime'])
  assert.deepEqual(calls[0].slot, { scope: 'runtime', artifactId: 'runtime' })

  await waitFor(() => orchestrator.listActive()[0]?.progress?.percent === 42, 'runtime progress')
  assert.deepEqual(orchestrator.listActive(), [
    {
      providerId: PROVIDER_ID,
      root: '/ws/a',
      progress: { artifactId: 'runtime', percent: 42, message: 'downloading runtime' },
    },
  ])
  await waitFor(
    () => installingRows()[0]?.progress?.artifactId === 'runtime',
    '/servers installing row for runtime',
  )
  assert.deepEqual(installingRows(), [
    {
      providerId: PROVIDER_ID,
      root: '/ws/a',
      state: 'installing',
      healthy: false,
      progress: { artifactId: 'runtime', percent: 42, message: 'downloading runtime' },
    },
  ])

  pending.get('runtime')()
  await waitFor(() => calls.length === 2, 'second install call after runtime succeeds')
  assert.deepEqual(calls.map((call) => call.artifactId), ['runtime', 'server'], 'runtime must finish before server starts')
  assert.deepEqual(calls[1].slot, { scope: 'server', serviceId: 'pack' })
  await waitFor(() => {
    const row = installingRows()[0]
    return row?.progress?.artifactId === 'server' && row.progress.percent === 42
  }, '/servers installing row for server at 42%')
  assert.equal(installingRows()[0].progress.percent, 42)

  pending.get('server')()
  assert.equal(await promise, true)
  assert.deepEqual(orchestrator.listActive(), [], 'active progress clears once all installs finish')
  assert.equal(onInstalledCalls, 0, 'auto install passes notifyInstalled=false so onInstalled must not tear down a starting session')

  const listed = await endpoint.listArtifacts({ providerId: PROVIDER_ID, root: '/ws/a' })
  assert.equal(listed.ok, true)
  assert.deepEqual(
    listed.artifacts.map((artifact) => ({ id: artifact.artifactId, state: artifact.state, installed: artifact.installed })),
    [
      { id: 'runtime', state: 'installed', installed: true },
      { id: 'server', state: 'installed', installed: true },
    ],
  )
  assert.equal(await orchestrator.ensure({ id: PROVIDER_ID }, makeContext()), false, 'already installed artifacts must not reinstall')
  assert.equal(calls.length, 2)
})
