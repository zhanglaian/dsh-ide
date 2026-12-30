/**
 * W7：runs 的运行模板 / argv 解析优先消费 v2 RunProvider（RoleGateway）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { javaHost } from './fixtures/java-language.mjs'

const { RunsService } = await import('../lib/service.js')

function v2Env(options = {}) {
  const calls = { resolveArgv: [], templates: [], prepare: [] }
  const runProvider = {
    packId: 'java',
    descriptor: {
      id: 'java#run',
      role: 'run',
      name: 'Java run',
      scope: 'language',
      languages: ['java'],
      capabilities: ['templates', 'prepare', 'resolveArgv'],
    },
    implementation: { role: 'run', capabilities: ['templates', 'prepare', 'resolveArgv'] },
  }
  const templates = options.templates ?? [
    { providerId: 'java#run', template: { id: 'spring-boot', label: 'Spring Boot', via: 'java', toolchainKind: 'jdk' } },
  ]
  const platform = {
    providers: () => [runProvider],
    provider: (id) => (id === 'java#run' ? runProvider : undefined),
    languageOf: () => undefined,
    selectDebugAdapter: () => ({ kind: 'none' }),
  }
  const gateway = {
    async runTemplates(request) {
      calls.templates.push(request)
      return { templates, issues: [] }
    },
    async runResolveArgv(providerId, request) {
      calls.resolveArgv.push({ providerId, request })
      return (
        options.resolveArgv?.(request) ?? {
          ok: true,
          argv: ['java', '-cp', 'cp', 'com.shop.A'],
          display: 'java com.shop.A',
        }
      )
    },
    async runPrepare(providerId, request) {
      calls.prepare.push({ providerId, request })
      return options.prepare?.(request) ?? { ok: true, initialLog: 'compiled' }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'devtoolsLanguagePlatform') return platform
      if (name === 'devtoolsRoleGateway') return gateway
      return undefined
    },
  }
  const host = javaHost()
  host.provider = (id) => (id === 'java#run' ? runProvider : undefined)
  host.setTemplates(templates)
  return { calls, ctx, host, platform, gateway, runProvider }
}

test('★ resolveLaunchCommand：优先调 v2 RunProvider.resolveArgv（不消费领域 legacy 钩子）', async () => {
  const env = v2Env()
  let legacyCalled = 0
  const host = javaHost({
    runTypes: [
      {
        id: 'probe-run',
        label: 'Probe',
        via: 'source',
        debuggable: true,
        resolveArgv: async () => {
          legacyCalled += 1
          return { ok: true, argv: ['legacy'], display: 'legacy' }
        },
      },
    ],
  })
  host.provider = (id) => (id === 'java#run' ? env.runProvider : undefined)
  host.setTemplates([
    {
      providerId: 'java#run',
      template: { id: 'probe-run', label: 'Probe', via: 'source', debuggable: true, argvAtLaunch: true },
    },
  ])
  const fake = {
    ctx: env.ctx,
    domain: host,
    log: { info() {}, warn() {}, debug() {} },
    workspaceDevToolchain: async () => ({ runtime: '/opt/jdk/bin/java' }),
    resolveLaunchCommand: RunsService.prototype.resolveLaunchCommand,
  }
  const config = {
    id: 'cfg_v2',
    name: 'Probe',
    kind: 'probe-run',
    origin: 'dialog',
    cwd: '',
    anchor: { file: 'src/A.java', mainClass: 'com.shop.A' },
    run: { via: 'source', argv: [], display: '' },
    programArgs: [],
    vmArgs: [],
    env: { KEEP: '1' },
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
  }
  const result = await RunsService.prototype.resolveLaunchCommand.call(fake, '/w', config, {
    mode: 'debug',
    debugPort: 5005,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.config.run.argv, ['java', '-cp', 'cp', 'com.shop.A'])
  assert.equal(result.config.run.display, 'java com.shop.A')
  assert.equal(legacyCalled, 0, 'v2 provider 可用时不再走领域 legacy resolveArgv')
  assert.equal(env.calls.resolveArgv.length, 1)
  assert.equal(env.calls.resolveArgv[0].providerId, 'java#run')
  assert.equal(env.calls.resolveArgv[0].request.templateId, 'probe-run')
  assert.equal(env.calls.resolveArgv[0].request.mode, 'debug')
  assert.equal(env.calls.resolveArgv[0].request.debugPort, 5005)
  assert.equal(env.calls.resolveArgv[0].request.root, '/w')
  assert.equal(env.calls.resolveArgv[0].request.toolchain.runtime, '/opt/jdk/bin/java')
  assert.equal(env.calls.resolveArgv[0].request.platform, process.platform)
})

test('★ resolveLaunchCommand：v2 返回 env/cwd 合并进本次启动副本', async () => {
  const env = v2Env({
    resolveArgv: () => ({
      ok: true,
      argv: ['/usr/bin/python3', 'app/main.py'],
      display: 'python app/main.py',
      env: { PYTHONPATH: '/debug' },
      cwd: 'app',
    }),
  })
  const host = javaHost({
    runTypes: [{ id: 'probe-py', label: 'Python', via: 'source', toolchainKind: 'python', argvAtLaunch: true }],
  })
  host.provider = (id) => (id === 'java#run' ? env.runProvider : undefined)
  host.setTemplates([
    {
      providerId: 'java#run',
      template: { id: 'probe-py', label: 'Python', via: 'source', toolchainKind: 'python', argvAtLaunch: true },
    },
  ])
  const fake = {
    ctx: env.ctx,
    domain: host,
    log: { info() {}, warn() {}, debug() {} },
    workspaceDevToolchain: async () => ({ runtime: '/usr/bin/python3' }),
    resolveLaunchCommand: RunsService.prototype.resolveLaunchCommand,
  }
  const config = {
    id: 'cfg_py',
    name: 'Python',
    kind: 'probe-py',
    origin: 'dialog',
    cwd: '',
    run: { via: 'source', argv: [], display: '' },
    programArgs: [],
    vmArgs: [],
    env: { KEEP: '1' },
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
  }
  const result = await RunsService.prototype.resolveLaunchCommand.call(fake, '/w', config, {})
  assert.equal(result.ok, true)
  assert.equal(result.config.cwd, 'app')
  assert.deepEqual(result.config.env, { KEEP: '1', PYTHONPATH: '/debug' })
})

test('★ launchRunTypes：走 RoleGateway.runTemplates + 领域元数据合并', async () => {
  const env = v2Env()
  const fake = {
    ctx: env.ctx,
    domain: env.host,
    log: { info() {}, warn() {}, debug() {} },
    toolchainSpec: () => ({ label: 'JDK' }),
    launchRunTypes: RunsService.prototype.launchRunTypes,
  }
  const views = await RunsService.prototype.launchRunTypes.call(fake)
  const spring = views.find((view) => view.id === 'spring-boot')
  assert.ok(spring !== undefined, 'v2 模板应出现在运行类型列表')
  assert.equal(spring.via, 'java')
  assert.equal(spring.fallbackVia, 'maven', 'v2 模板缺的 fallback 由领域元数据补齐')
  assert.equal(spring.devCapable, true, 'via mode dev / dev loop 由领域元数据推导')
  assert.equal(spring.editor.toolchain.label, 'JDK')
  assert.equal(env.calls.templates.length >= 1, true)
})
