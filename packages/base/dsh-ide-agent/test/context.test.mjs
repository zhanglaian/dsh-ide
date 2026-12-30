/**
 * IDE 工作区事实上下文（Batch 3 F1）测试。
 *
 * 覆盖：同步文本只注入少量事实；语言服务/测试 provider 摘要；异步刷新只跑一次并
 * 合并构建/运行配置事实；服务缺失/抛错不影响文本与刷新；注册时 `required:false`
 * 与 `interpolate:false`，上下文为空时不贡献内容。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const contextLib = await import('../lib/context.js')
const {
  IDE_CONTEXT_NAME,
  IDE_CONTEXT_ORDER,
  IDE_CONTEXT_MAX_CHARS,
  IDE_CONTEXT_REFRESH_TTL_MS,
  createIdeContextFacts,
  registerIdeContext,
} = contextLib

const ROOT = '/workspace/demo'

function agentFor(root, id = 'session-1') {
  return { session: { header: { id, cwd: root } } }
}

function makeReader({ root = ROOT, services = {} } = {}) {
  const map = new Map(Object.entries(services))
  if (!map.has('workingDirectory')) {
    map.set('workingDirectory', {
      get: () => root,
      ensure: async () => root,
    })
  }
  return {
    reader: {
      get(name) {
        return map.get(name)
      },
    },
    map,
  }
}

function baseServices() {
  return {
    devtoolsLanguageAgent: {
      listServers: () => ({
        ok: true,
        servers: [
          { providerId: 'a', state: 'ready' },
          { providerId: 'b', state: 'failed' },
          { providerId: 'c', state: 'ready' },
          { providerId: 'd', state: 'disabled' },
        ],
      }),
    },
    devtoolsLanguagePlatform: {
      providers: () => [
        { descriptor: { role: 'test' } },
        { descriptor: { role: 'test' } },
        { descriptor: { role: 'language-server' } },
      ],
    },
    devtoolsBuildAgent: {
      modules: async () => ({
        ok: true,
        providerId: 'build#demo',
        units: [
          { id: 'a', name: 'app' },
          { id: 'b', name: 'lib' },
          { id: 'c', name: 'core' },
        ],
        total: 3,
        truncated: false,
      }),
    },
    runs: {
      launchList: async () => ({ configs: [{}, {}, {}] }),
    },
  }
}

test('IDE context text is bounded and includes workspace/language/test facts synchronously', () => {
  const { reader } = makeReader({ services: baseServices() })
  const facts = createIdeContextFacts(reader, { now: () => 1_000 })
  const text = facts.text(agentFor(ROOT))
  assert.ok(text.includes(IDE_CONTEXT_NAME) || text.includes('IDE workspace facts'))
  assert.ok(text.includes(ROOT))
  assert.match(text, /Language services: 1 disabled, 1 failed, 2 ready \(4 total\)/)
  assert.match(text, /Test providers: 2/)
  assert.ok(!text.includes('Build:'))
  assert.ok(!text.includes('Run configurations:'))
  assert.ok(text.length <= IDE_CONTEXT_MAX_CHARS)
})

test('ensureFresh loads build and run-config facts once and caches them', async () => {
  const services = baseServices()
  let moduleCalls = 0
  services.devtoolsBuildAgent.modules = async () => {
    moduleCalls += 1
    return {
      ok: true,
      providerId: 'build#demo',
      units: [
        { id: 'a', name: 'app' },
        { id: 'b', name: 'lib' },
        { id: 'c', name: 'core' },
      ],
      total: 3,
      truncated: false,
    }
  }
  const { reader } = makeReader({ services })
  const facts = createIdeContextFacts(reader, { now: () => 5_000 })
  const agent = agentFor(ROOT)
  await facts.ensureFresh(agent)
  await facts.ensureFresh(agent)
  assert.equal(moduleCalls, 1)
  const text = facts.text(agent)
  assert.match(text, /Build: build#demo \(3 unit\(s\)\): app, lib, core/)
  assert.match(text, /Run configurations: 3/)
  const second = createIdeContextFacts(reader, {
    now: () => 5_000 + IDE_CONTEXT_REFRESH_TTL_MS + 1,
  })
  await second.ensureFresh(agent)
  assert.equal(moduleCalls, 2)
})

test('missing services, throwing services and missing root degrade without throwing', async () => {
  const { reader } = makeReader({ services: {} })
  const facts = createIdeContextFacts(reader, { now: () => 1_000 })
  assert.ok(facts.text(agentFor(ROOT)).includes(ROOT))
  await assert.doesNotReject(facts.ensureFresh(agentFor(ROOT)))
  assert.ok(!facts.text(agentFor(ROOT)).includes('Build:'))

  const throwing = baseServices()
  throwing.devtoolsBuildAgent.modules = async () => {
    throw new Error('build detection exploded')
  }
  throwing.devtoolsLanguageAgent.listServers = () => {
    throw new Error('status exploded')
  }
  throwing.devtoolsLanguagePlatform.providers = () => {
    throw new Error('providers exploded')
  }
  const { reader: reader2 } = makeReader({ services: throwing })
  const facts2 = createIdeContextFacts(reader2, { now: () => 1_000 })
  await assert.doesNotReject(facts2.ensureFresh(agentFor(ROOT)))
  const text2 = facts2.text(agentFor(ROOT))
  assert.ok(text2.includes(ROOT))
  assert.ok(!text2.includes('Language services:'))
  assert.ok(!text2.includes('Test providers:'))

  const { reader: readerNoRoot } = makeReader({ services: {}, root: '' })
  const facts3 = createIdeContextFacts(readerNoRoot, { now: () => 1_000 })
  const noRootAgent = { session: { header: { id: 's', cwd: '' } } }
  assert.equal(facts3.text(noRootAgent), '')
  await assert.doesNotReject(facts3.ensureFresh(noRootAgent))
})

test('registerIdeContext registers an optional non-interpolated context and refreshes in assembly', async () => {
  const contexts = []
  const listeners = []
  const services = baseServices()
  const scope = {
    systemPrompt: {
      context(config) {
        contexts.push(config)
        return () => {}
      },
    },
    on(event, listener) {
      listeners.push([event, listener])
      return () => {}
    },
    get(name) {
      if (name === 'workingDirectory') {
        return { get: () => ROOT, ensure: async () => ROOT }
      }
      return services[name]
    },
  }
  const facts = registerIdeContext(scope, { now: () => 2_000 })
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0].name, IDE_CONTEXT_NAME)
  assert.equal(contexts[0].order, IDE_CONTEXT_ORDER)
  assert.equal(contexts[0].required, false)
  assert.equal(contexts[0].interpolate, false)
  assert.equal(contexts[0].text({}), '')
  const agent = agentFor(ROOT)
  const text = contexts[0].text({ agent })
  assert.ok(text.includes(ROOT))
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0][0], 'system-prompt/assemble')
  let nextCalled = false
  await listeners[0][1](null, { agent }, () => {
    nextCalled = true
    return Promise.resolve('next-assembly')
  })
  assert.equal(nextCalled, true)
  await facts.ensureFresh(agent)
})
