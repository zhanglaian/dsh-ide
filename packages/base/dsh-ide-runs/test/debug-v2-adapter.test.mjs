/**
 * W7：调试适配器 v2 接线（不再有 v1 DebugAdapterDefinition / LanguageRegistry）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { selectDebugAdapter } from '@zhangzhian/dsh-ide-shared/language-v2'

const { RunsService } = await import('../lib/service.js')
const { createJavaDebugBackendFactory } = await import('../lib/debug/java-backend.js')
const { RunDomainRegistry } = await import('../lib/domain/run-domain.js')
const { RunDomainHost } = await import('../lib/domain/run-host.js')
const { RunAnchorRegistry } = await import('@zhangzhian/dsh-ide-shared/run-anchor')

test('★ 内置 Java JDI 工厂：缺端点给可读错误；TCP 端点映射到 JdiBackend.connect', async () => {
  const calls = []
  const factory = createJavaDebugBackendFactory({
    async runtimeFor() {
      return '/opt/jdk/bin/java'
    },
    async connect(options) {
      calls.push(options)
      return { dispose() {} }
    },
  })
  await assert.rejects(
    () => factory({ root: '/w', platform: 'linux', mode: 'attach', log: () => undefined }),
    /needs a TCP debug endpoint/u,
  )
  const backend = await factory({
    root: '/w',
    platform: 'linux',
    mode: 'attach',
    endpoint: { transport: 'tcp', port: 5005 },
    modules: ['src'],
    log: () => undefined,
  })
  assert.equal(typeof backend.dispose, 'function')
  assert.deepEqual(calls, [{ root: '/w', port: 5005, java: '/opt/jdk/bin/java', modules: ['src'] }])
})

test('★ createDebugBackend：v2 debug-adapter provider 优先 createBackend；process 端点编码进 args', async () => {
  const seen = []
  const provider = {
    packId: 'java',
    descriptor: {
      id: 'java#jdi',
      role: 'debug-adapter',
      name: 'Java JDI',
      scope: 'language',
      languages: ['java'],
      capabilities: ['attach', 'evaluate', 'hotSwap'],
      targetKinds: ['process'],
    },
    implementation: {
      role: 'debug-adapter',
      targetKinds: ['process'],
      async createBackend(scenario, ctx) {
        seen.push({ scenario, ctx })
        return { dispose() {} }
      },
    },
  }
  const platform = {
    languageOf: () => 'java',
    providers: () => [provider],
    provider: (id) => (id === 'java#jdi' ? provider : undefined),
    providerStatus: () => ({ state: 'registered', healthy: true, effectiveCapabilities: ['attach', 'evaluate', 'hotSwap'] }),
    selectDebugAdapter: (languageId, targetKind, explicit) =>
      selectDebugAdapter(
        [{ ...provider.descriptor, ...provider.implementation, targetKinds: provider.implementation.targetKinds }],
        { languageId, targetKind, ...(explicit === undefined ? {} : { explicitAdapter: explicit }) },
      ),
  }
  const domain = new RunDomainHost({
    domain: new RunDomainRegistry(),
    anchors: new RunAnchorRegistry(),
    platform: () => platform,
  })
  const service = {
    ctx: {
      get(name) {
        return name === 'devtoolsLanguagePlatform' ? platform : undefined
      },
    },
    domain,
    log: { info() {}, warn() {}, debug() {} },
    createDebugBackend: RunsService.prototype.createDebugBackend,
  }
  const backend = await RunsService.prototype.createDebugBackend.call(service, '/w', {
    kind: 'spawn',
    endpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    modules: ['src'],
    languageId: 'java',
  })
  assert.equal(typeof backend.dispose, 'function')
  assert.equal(seen.length, 1)
  const [{ scenario, ctx }] = seen
  assert.equal(scenario.languageId, 'java')
  assert.equal(scenario.targetKind, 'process')
  assert.equal(scenario.request.kind, 'attach')
  assert.deepEqual(scenario.request.args, ['--jdwp-port=5005', '--inspect=127.0.0.1:5005', '--listen=127.0.0.1:5005'])
  assert.deepEqual(scenario.request.env, { DEBUGPY_HOST: '127.0.0.1', DEBUGPY_PORT: '5005' })
  assert.equal(ctx.root, '/w')
  assert.equal(ctx.providerId, 'java#jdi')
  assert.equal(ctx.languageId, 'java')
})

test('★ createDebugBackend：没有 v2 适配器时给出可读错误（不猜、不静默换源）', async () => {
  const platform = {
    languageOf: () => 'java',
    providers: () => [],
    provider: () => undefined,
    providerStatus: () => undefined,
    selectDebugAdapter: () => ({ kind: 'none' }),
  }
  const service = {
    ctx: { get: (name) => (name === 'devtoolsLanguagePlatform' ? platform : undefined) },
    domain: new RunDomainHost({ domain: new RunDomainRegistry(), anchors: new RunAnchorRegistry(), platform: () => platform }),
    log: { info() {}, warn() {}, debug() {} },
    createDebugBackend: RunsService.prototype.createDebugBackend,
  }
  await assert.rejects(
    () =>
      RunsService.prototype.createDebugBackend.call(service, '/w', {
        kind: 'spawn',
        endpoint: { transport: 'tcp', port: 5005 },
        modules: [],
        languageId: 'java',
      }),
    /no debug adapter is registered for language "java"/u,
  )
})
