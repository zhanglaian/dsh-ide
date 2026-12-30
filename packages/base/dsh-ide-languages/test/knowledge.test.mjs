/**
 * KnowledgeService 单元测试（W6）。
 *
 * 覆盖：角色解析（语言 / workspace / global、capability、disabled、optIn）与调用顺序、
 * ProviderCallContext 形状与日志前缀、边界校验与 providerId 盖章、精确去重、limit 封顶、
 * TTL 缓存 / clearCache / 返回副本隔离、失败隔离与空结果降级。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { LanguagePlatform } = await import('../lib/host/kernel.js')
const { KnowledgeService } = await import('../lib/host/knowledge.js')

const NOW = 1_700_000_000_000
const ISO = new Date(NOW).toISOString()

/** 构造 knowledge 角色 provider 描述符（canonical id 直接传入）。 */
function descriptorOf(
  id,
  { capabilities = ['docs', 'context'], scope = 'language', languages = ['alpha'], priority, availability } = {},
) {
  const local = id.slice(id.indexOf('#') + 1)
  return {
    id,
    role: 'knowledge',
    name: `Knowledge ${local}`,
    scope,
    ...(scope === 'language' ? { languages } : {}),
    capabilities,
    ...(priority === undefined ? {} : { priority }),
    ...(availability === undefined ? {} : { availability }),
  }
}

/** 注册一个可计数、可带 docs/context 的 knowledge provider。 */
function register(platform, id, options = {}) {
  const descriptor = descriptorOf(id, options)
  const calls = []
  const implementation = { ...descriptor }
  if (options.docs !== undefined) {
    implementation.docs = async (request, ctx) => {
      calls.push({ method: 'docs', request, ctx })
      return options.docs(request, ctx)
    }
  }
  if (options.context !== undefined) {
    implementation.context = async (request, ctx) => {
      calls.push({ method: 'context', request, ctx })
      return options.context(request, ctx)
    }
  }
  platform.registerProvider({
    descriptor,
    implementation,
    ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
  })
  return { descriptor, implementation, calls }
}

/** 一条默认合法的原始知识条目（providerId 故意伪造，服务必须改写）。 */
function entry(overrides = {}) {
  return {
    providerId: 'forged#provider',
    source: { kind: 'workspace', uri: 'docs/guide.md' },
    title: 'Guide',
    content: 'Guide body',
    kind: 'doc',
    ...overrides,
  }
}

test('docs resolves language/workspace/global providers in order and normalizes entries', async () => {
  const platform = new LanguagePlatform()
  const logs = []
  const lang = register(platform, 'pack#lang-knowledge', {
    languages: ['alpha'],
    priority: 20,
    docs: async () => [
      entry({ title: 'Alpha guide' }),
      entry({
        title: 'Second',
        source: { kind: 'external', url: 'https://example.test/second' },
        timestamp: '2020-01-01T00:00:00.000Z',
        scope: 'custom',
        kind: 'package',
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 4 } },
        uri: 'src/a.alpha',
        metadata: { note: 'kept' },
      }),
    ],
  })
  register(platform, 'pack#ws-knowledge', {
    scope: 'workspace',
    priority: 10,
    docs: async () => [entry({ title: 'Workspace guide', source: { kind: 'file', uri: 'docs/ws.md' } })],
  })
  register(platform, 'pack#global-knowledge', {
    scope: 'global',
    priority: 0,
    docs: async () => [entry({ title: 'Global guide', source: { kind: 'external', url: 'https://example.test/global' } })],
  })
  register(platform, 'pack#other-language', {
    languages: ['beta'],
    docs: async () => [entry({ title: 'Beta guide' })],
  })

  const service = new KnowledgeService(platform, {
    now: () => NOW,
    log: (level, message) => logs.push({ level, message }),
  })
  const result = await service.docs({ root: '/workspace', languageId: 'alpha', query: 'guide' })

  assert.equal(result.ok, true)
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.providers, ['pack#lang-knowledge', 'pack#ws-knowledge', 'pack#global-knowledge'])
  assert.deepEqual(result.entries.map((item) => item.title), [
    'Alpha guide',
    'Second',
    'Workspace guide',
    'Global guide',
  ])

  // providerId 强制改写成当前 canonical id
  assert.ok(result.entries.every((item) => item.providerId !== 'forged#provider'))
  assert.equal(result.entries[0].providerId, 'pack#lang-knowledge')
  // 缺失的 timestamp / scope 由服务补齐
  assert.equal(result.entries[0].timestamp, ISO)
  assert.equal(result.entries[0].scope, 'alpha')
  // 已给出的字段保留
  const second = result.entries[1]
  assert.equal(second.timestamp, '2020-01-01T00:00:00.000Z')
  assert.equal(second.scope, 'custom')
  assert.equal(second.kind, 'package')
  assert.equal(second.uri, 'src/a.alpha')
  assert.deepEqual(second.range, { start: { line: 0, character: 0 }, end: { line: 1, character: 4 } })
  assert.deepEqual(second.metadata, { note: 'kept' })

  // provider 收到的请求与 ProviderCallContext
  assert.equal(lang.calls.length, 1)
  assert.deepEqual(lang.calls[0].request, { root: '/workspace', languageId: 'alpha', query: 'guide' })
  const ctx = lang.calls[0].ctx
  assert.equal(ctx.root, '/workspace')
  assert.equal(ctx.languageId, 'alpha')
  assert.equal(ctx.providerId, 'pack#lang-knowledge')
  assert.ok(ctx.signal instanceof AbortSignal)
  assert.equal(typeof ctx.log, 'function')
  // 服务不向 provider 透传任何宿主端口
  assert.deepEqual(Object.keys(ctx).sort(), ['languageId', 'log', 'providerId', 'root', 'signal'])

  ctx.log('info', 'hello from provider')
  assert.deepEqual(logs.at(-1), { level: 'info', message: '[pack#lang-knowledge] hello from provider' })

  // 第二次同请求命中缓存，不再调用 provider，并记 debug 日志
  const cached = await service.docs({ root: '/workspace', languageId: 'alpha', query: 'guide' })
  assert.equal(lang.calls.length, 1)
  assert.deepEqual(cached.entries.map((item) => item.title), [
    'Alpha guide',
    'Second',
    'Workspace guide',
    'Global guide',
  ])
  assert.ok(logs.some((line) => line.level === 'debug' && line.message.includes('cache hit')))
})

test('workspace/global providers participate without a languageId; scope defaults to global', async () => {
  const platform = new LanguagePlatform()
  register(platform, 'pack#lang', {
    languages: ['alpha'],
    docs: async () => [entry({ title: 'Alpha only' })],
  })
  const workspaceProvider = register(platform, 'pack#ws', {
    scope: 'workspace',
    docs: async () => [entry({ title: 'Workspace only' })],
  })
  register(platform, 'pack#global', {
    scope: 'global',
    docs: async () => [entry({ title: 'Global only' })],
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const result = await service.docs({ root: '/w' })
  assert.equal(result.ok, true)
  // priority 相同按 canonical id 升序：pack#global < pack#ws
  assert.deepEqual(result.providers, ['pack#global', 'pack#ws'])
  assert.deepEqual(result.entries.map((item) => item.title), ['Global only', 'Workspace only'])
  assert.equal(result.entries[0].scope, 'global')
  assert.equal(workspaceProvider.calls[0].ctx.languageId, undefined)
  assert.equal('languageId' in workspaceProvider.calls[0].ctx, false)
})

test('context dispatches only to context-capable providers and forwards uri/position/query', async () => {
  const platform = new LanguagePlatform()
  const both = register(platform, 'pack#both', {
    context: async () =>
      [
        entry({
          title: 'Context entry',
          kind: 'context',
          source: { kind: 'file', uri: 'src/a.alpha' },
          uri: 'src/a.alpha',
          range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } },
        }),
      ],
    docs: async () => [],
  })
  const docsOnly = register(platform, 'pack#docs-only', {
    capabilities: ['docs'],
    docs: async () => [],
  })
  const contextOnly = register(platform, 'pack#context-only', {
    capabilities: ['context'],
    context: async () => [],
  })
  const service = new KnowledgeService(platform, { now: () => NOW })

  const request = {
    root: '/w',
    languageId: 'alpha',
    uri: 'src/a.alpha',
    position: { line: 1, character: 2 },
    query: 'thing',
    limit: 5,
  }
  const result = await service.context(request)
  assert.equal(result.ok, true)
  assert.deepEqual(result.providers, ['pack#both', 'pack#context-only'])
  assert.deepEqual(both.calls.map((call) => call.method), ['context'])
  assert.equal(docsOnly.calls.length, 0)
  assert.equal(contextOnly.calls.length, 1)
  assert.deepEqual(both.calls[0].request, request)
  assert.deepEqual(contextOnly.calls[0].request, request)
  assert.equal(both.calls[0].ctx.languageId, 'alpha')
  assert.deepEqual(result.entries[0].range, {
    start: { line: 1, character: 0 },
    end: { line: 2, character: 0 },
  })

  const docsResult = await service.docs({ root: '/w', languageId: 'alpha' })
  assert.deepEqual(docsResult.providers, ['pack#both', 'pack#docs-only'])
  assert.equal(contextOnly.calls.length, 1)
  assert.equal(contextOnly.calls.filter((call) => call.method === 'context').length, 1)
})

test('provider failures are isolated and reported as provider-failed issues', async () => {
  const platform = new LanguagePlatform()
  register(platform, 'pack#broken', {
    priority: 30,
    docs: async () => {
      throw new Error('boom')
    },
  })
  register(platform, 'pack#not-array', {
    priority: 20,
    docs: async () => ({ nope: true }),
  })
  register(platform, 'pack#missing-method', {
    priority: 10,
    capabilities: ['docs', 'context'],
  })
  register(platform, 'pack#healthy', {
    priority: 0,
    docs: async () => [entry({ title: 'Healthy' })],
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const result = await service.docs({ root: '/w', languageId: 'alpha' })

  assert.equal(result.ok, false)
  assert.deepEqual(result.providers, ['pack#healthy'])
  assert.deepEqual(result.entries.map((item) => item.title), ['Healthy'])
  assert.deepEqual(
    result.issues.map((issue) => [issue.providerId, issue.code]),
    [
      ['pack#broken', 'provider-failed'],
      ['pack#not-array', 'provider-failed'],
      ['pack#missing-method', 'provider-failed'],
    ],
  )
  assert.match(result.issues[0].message, /boom/)
  assert.match(result.issues[1].message, /array/)
  assert.match(result.issues[2].message, /docs\(\)/)

  register(platform, 'pack#string-throw', {
    priority: 40,
    docs: async () => {
      throw 'plain failure'
    },
  })
  service.clearCache()
  const second = await service.docs({ root: '/w', languageId: 'alpha' })
  assert.ok(
    second.issues.some(
      (issue) => issue.providerId === 'pack#string-throw' && issue.message === 'plain failure',
    ),
  )
  assert.deepEqual(second.entries.map((item) => item.title), ['Healthy'])
  assert.deepEqual(second.providers, ['pack#healthy'])
})

test('missing context() method on a context-capable provider reports provider-failed', async () => {
  const platform = new LanguagePlatform()
  register(platform, 'pack#docs-leak', {
    capabilities: ['context'],
    docs: async () => [entry({ title: 'Should not run' })],
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const result = await service.context({ root: '/w', languageId: 'alpha', uri: 'src/a.alpha' })
  assert.equal(result.ok, false)
  assert.deepEqual(result.entries, [])
  assert.deepEqual(result.providers, [])
  assert.equal(result.issues.length, 1)
  assert.equal(result.issues[0].providerId, 'pack#docs-leak')
  assert.equal(result.issues[0].code, 'provider-failed')
  assert.match(result.issues[0].message, /context\(\)/)
})

test('invalid entries are dropped with invalid-entry issues and valid ones survive', async () => {
  const platform = new LanguagePlatform()
  const baseSource = { kind: 'workspace', uri: 'docs/guide.md' }
  register(platform, 'pack#validator', {
    docs: async () => [
      null,
      'not an object',
      [],
      { source: baseSource },
      { title: '   ', source: baseSource },
      { title: 'bad source kind', source: { kind: 'network', uri: 'x' } },
      { title: 'empty workspace uri', source: { kind: 'workspace', uri: '   ' } },
      { title: 'empty file uri', source: { kind: 'file', uri: '' } },
      { title: 'missing url', source: { kind: 'external' } },
      { title: 'empty url', source: { kind: 'external', url: '  ' } },
      { title: 'bad kind', source: baseSource, kind: 42 },
      { title: 'bad range shape', source: baseSource, range: { start: { line: 0, character: 0 } } },
      {
        title: 'reversed range',
        source: baseSource,
        range: { start: { line: 2, character: 0 }, end: { line: 1, character: 0 } },
      },
      {
        title: 'negative range',
        source: baseSource,
        range: { start: { line: -1, character: 0 }, end: { line: 0, character: 0 } },
      },
      { title: 'bad content', source: baseSource, content: 12 },
      { title: 'bad timestamp', source: baseSource, timestamp: 123 },
      { title: 'bad language', source: baseSource, languageId: 7 },
      { title: 'bad scope', source: baseSource, scope: null },
      { title: 'bad metadata', source: baseSource, metadata: [] },
      { title: 42, source: baseSource },
      entry({
        title: 'Valid',
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        metadata: { nested: [1, 'two'] },
      }),
    ],
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const result = await service.docs({ root: '/w', languageId: 'alpha' })

  assert.equal(result.ok, false)
  assert.deepEqual(result.entries.map((item) => item.title), ['Valid'])
  const valid = result.entries[0]
  assert.equal(valid.providerId, 'pack#validator')
  assert.equal(valid.timestamp, ISO)
  assert.equal(valid.scope, 'alpha')
  assert.deepEqual(valid.metadata, { nested: [1, 'two'] })
  assert.deepEqual(result.providers, ['pack#validator'])
  assert.equal(result.issues.length, 20)
  result.issues.forEach((issue, index) => {
    assert.equal(issue.providerId, 'pack#validator')
    assert.equal(issue.code, 'invalid-entry')
    assert.match(issue.message, new RegExp(`^entry ${String(index)}: `))
  })
  assert.match(result.issues[0].message, /object/)
  assert.match(result.issues[3].message, /title/)
  assert.match(result.issues[5].message, /source kind/)
  assert.match(result.issues[6].message, /non-empty uri/)
  assert.match(result.issues[8].message, /non-empty url/)
  assert.match(result.issues[10].message, /kind/)
  assert.match(result.issues[12].message, /range/)
})

test('dedupes exact duplicates per provider/source/uri/range/title and keeps distinct entries', async () => {
  const platform = new LanguagePlatform()
  const source = { kind: 'workspace', uri: 'docs/a.md' }
  const range = { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }
  register(platform, 'pack#a', {
    docs: async () => [
      entry({ title: 'Dup', content: 'first', source, range, uri: 'u1' }),
      entry({ title: 'Dup', content: 'second', source, range, uri: 'u1' }),
      entry({ title: 'Other title', source, range, uri: 'u1' }),
      entry({ title: 'Dup', source, range, uri: 'u2' }),
      entry({
        title: 'Dup',
        source,
        range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
        uri: 'u1',
      }),
      entry({ title: 'Dup', source: { kind: 'file', uri: 'docs/a.md' }, range, uri: 'u1' }),
      entry({
        title: 'Dup',
        source: { kind: 'external', url: 'https://example.test/a' },
        range,
        uri: 'u1',
      }),
      entry({
        title: 'Dup',
        source: { kind: 'external', url: 'https://example.test/b' },
        range,
        uri: 'u1',
      }),
    ],
  })
  register(platform, 'pack#b', {
    docs: async () => [entry({ title: 'Dup', content: 'from b', source, range, uri: 'u1' })],
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const result = await service.docs({ root: '/w', languageId: 'alpha' })

  assert.equal(result.ok, true)
  assert.equal(result.entries.length, 8)
  assert.equal(result.entries[0].content, 'first')
  assert.equal(result.entries.at(-1).providerId, 'pack#b')
  assert.equal(result.entries.filter((item) => item.providerId === 'pack#a').length, 7)
  assert.equal(result.entries.filter((item) => item.title === 'Dup').length, 7)
  assert.equal(result.entries.filter((item) => item.source.kind === 'external').length, 2)
})

test('limit respects request and maxLimit with a floor of 1', async () => {
  const platform = new LanguagePlatform()
  register(platform, 'pack#many', {
    docs: async () =>
      Array.from({ length: 60 }, (_, index) =>
        entry({
          title: `Entry ${String(index)}`,
          source: { kind: 'workspace', uri: `docs/${String(index)}.md` },
        }),
      ),
  })
  const defaultService = new KnowledgeService(platform, { now: () => NOW })
  assert.equal((await defaultService.docs({ root: '/w', languageId: 'alpha' })).entries.length, 50)
  assert.equal((await defaultService.docs({ root: '/w', languageId: 'alpha', limit: 100 })).entries.length, 50)
  assert.equal((await defaultService.docs({ root: '/w', languageId: 'alpha', limit: 7 })).entries.length, 7)
  assert.equal((await defaultService.docs({ root: '/w', languageId: 'alpha', limit: 0 })).entries.length, 1)
  assert.equal((await defaultService.docs({ root: '/w', languageId: 'alpha', limit: -5 })).entries.length, 1)

  const capped = new KnowledgeService(platform, { now: () => NOW, maxLimit: 3 })
  assert.equal((await capped.docs({ root: '/w', languageId: 'alpha' })).entries.length, 3)
  assert.equal((await capped.docs({ root: '/w', languageId: 'alpha', limit: 99 })).entries.length, 3)
  assert.equal((await capped.docs({ root: '/w', languageId: 'alpha', limit: 2 })).entries.length, 2)
  assert.equal((await capped.docs({ root: '/w', languageId: 'alpha', limit: 0 })).entries.length, 1)
})

test('cache serves identical requests within TTL, expires, clears, and can be disabled', async () => {
  const platform = new LanguagePlatform()
  let calls = 0
  register(platform, 'pack#counter', {
    languages: ['alpha', 'beta'],
    docs: async () => {
      calls += 1
      return [
        entry({
          title: `Call ${String(calls)}`,
          source: { kind: 'workspace', uri: `docs/${String(calls)}.md` },
        }),
      ]
    },
    context: async () => {
      calls += 1
      return [
        entry({
          title: `Context ${String(calls)}`,
          source: { kind: 'workspace', uri: `docs/c${String(calls)}.md` },
        }),
      ]
    },
  })
  let now = 1_000
  const service = new KnowledgeService(platform, { now: () => now, cacheTtlMs: 100 })
  const first = await service.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  assert.equal(calls, 1)
  const second = await service.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  assert.equal(calls, 1)
  assert.deepEqual(second, first)

  // 返回副本：调用方改结果不会污染缓存
  const mutated = await service.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  assert.equal(calls, 1)
  mutated.entries[0].title = 'mutated'
  mutated.entries[0].source.uri = 'mutated'
  mutated.entries.push({ ...mutated.entries[0] })
  mutated.providers.push('fake#id')
  mutated.issues.push({ code: 'x', message: 'y' })
  const intact = await service.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  assert.equal(calls, 1)
  assert.equal(intact.entries.length, 1)
  assert.equal(intact.entries[0].title, 'Call 1')
  assert.equal(intact.entries[0].source.uri, 'docs/1.md')
  assert.deepEqual(intact.providers, ['pack#counter'])
  assert.deepEqual(intact.issues, [])

  // TTL 边界：now 到达 expiresAt 即过期
  now = 1_100
  const third = await service.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  assert.equal(calls, 2)
  assert.equal(third.entries[0].title, 'Call 2')

  // clearCache 强制刷新
  service.clearCache()
  const fourth = await service.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  assert.equal(calls, 3)
  assert.equal(fourth.entries[0].title, 'Call 3')

  // 规范化请求键的每个维度不同都会 miss
  await service.docs({ root: '/w', languageId: 'alpha', query: 'other' })
  assert.equal(calls, 4)
  await service.docs({ root: '/other', languageId: 'alpha', query: 'q' })
  assert.equal(calls, 5)
  await service.docs({ root: '/w', languageId: 'beta', query: 'q' })
  assert.equal(calls, 6)
  await service.docs({ root: '/w', languageId: 'alpha', query: 'q', limit: 1 })
  assert.equal(calls, 7)
  await service.docs({ root: '/w', languageId: 'alpha', query: 'q', limit: 2 })
  assert.equal(calls, 8)

  // context 的 uri / position 也进缓存键
  await service.context({ root: '/w', languageId: 'alpha', uri: 'src/a.alpha' })
  assert.equal(calls, 9)
  await service.context({ root: '/w', languageId: 'alpha', uri: 'src/a.alpha' })
  assert.equal(calls, 9)
  await service.context({ root: '/w', languageId: 'alpha', uri: 'src/b.alpha' })
  assert.equal(calls, 10)
  await service.context({
    root: '/w',
    languageId: 'alpha',
    uri: 'src/a.alpha',
    position: { line: 1, character: 0 },
  })
  assert.equal(calls, 11)
  await service.context({
    root: '/w',
    languageId: 'alpha',
    uri: 'src/a.alpha',
    position: { line: 1, character: 1 },
  })
  assert.equal(calls, 12)
  await service.context({
    root: '/w',
    languageId: 'alpha',
    uri: 'src/a.alpha',
    position: { line: 1, character: 0 },
  })
  assert.equal(calls, 12)

  // cacheTtlMs: 0 不缓存
  const uncached = new KnowledgeService(platform, { now: () => 5_000, cacheTtlMs: 0 })
  const before = calls
  await uncached.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  await uncached.docs({ root: '/w', languageId: 'alpha', query: 'q' })
  assert.equal(calls, before + 2)
})

test('default cache TTL is 30 seconds', async () => {
  const platform = new LanguagePlatform()
  let calls = 0
  register(platform, 'pack#ttl', {
    docs: async () => {
      calls += 1
      return [entry({ title: `Call ${String(calls)}`, source: { kind: 'workspace', uri: `docs/${String(calls)}.md` } })]
    },
  })
  let now = 0
  const service = new KnowledgeService(platform, { now: () => now })
  await service.docs({ root: '/w', languageId: 'alpha' })
  now = 29_999
  await service.docs({ root: '/w', languageId: 'alpha' })
  assert.equal(calls, 1)
  now = 30_000
  await service.docs({ root: '/w', languageId: 'alpha' })
  assert.equal(calls, 2)
})

test('failed results are cached until TTL or clearCache', async () => {
  const platform = new LanguagePlatform()
  let calls = 0
  register(platform, 'pack#failing', {
    docs: async () => {
      calls += 1
      throw new Error('unavailable')
    },
  })
  const service = new KnowledgeService(platform, { now: () => 1_000, cacheTtlMs: 500 })
  const first = await service.docs({ root: '/w', languageId: 'alpha' })
  const second = await service.docs({ root: '/w', languageId: 'alpha' })
  assert.equal(calls, 1)
  assert.equal(first.ok, false)
  assert.equal(second.ok, false)
  assert.equal(second.issues.length, 1)
  assert.equal(second.issues[0].code, 'provider-failed')
  assert.equal(second.issues[0].providerId, 'pack#failing')
  service.clearCache()
  await service.docs({ root: '/w', languageId: 'alpha' })
  assert.equal(calls, 2)
})

test('resolution honors capabilities, disabled providers and optIn providers', async () => {
  const platform = new LanguagePlatform()
  const docsOnly = register(platform, 'pack#docs-only', {
    capabilities: ['docs'],
    docs: async () => [entry({ title: 'Docs only' })],
  })
  const contextOnly = register(platform, 'pack#context-only', {
    capabilities: ['context'],
    context: async () => [entry({ title: 'Context only', kind: 'context' })],
  })
  const optIn = register(platform, 'pack#optin', {
    capabilities: ['docs'],
    availability: 'optIn',
    docs: async () => [entry({ title: 'Opt in' })],
  })
  const disabled = register(platform, 'pack#disabled', {
    capabilities: ['docs'],
    docs: async () => [entry({ title: 'Disabled' })],
  })
  platform.setProviderEnabled('pack#disabled', false)

  const service = new KnowledgeService(platform, { now: () => NOW })
  const docs = await service.docs({ root: '/w', languageId: 'alpha' })
  assert.deepEqual(docs.entries.map((item) => item.title), ['Docs only'])
  assert.equal(optIn.calls.length, 0)
  assert.equal(disabled.calls.length, 0)

  const contexts = await service.context({ root: '/w', languageId: 'alpha' })
  assert.deepEqual(contexts.entries.map((item) => item.title), ['Context only'])
  assert.equal(docsOnly.calls.filter((call) => call.method === 'docs').length, 1)
  assert.equal(docsOnly.calls.filter((call) => call.method === 'context').length, 0)
  assert.equal(contextOnly.calls.filter((call) => call.method === 'context').length, 1)

  platform.setOptInEnabled('pack#optin', true)
  service.clearCache()
  const withOptIn = await service.docs({ root: '/w', languageId: 'alpha' })
  assert.deepEqual(
    withOptIn.entries.map((item) => item.title).sort(),
    ['Docs only', 'Opt in'],
  )
})

test('empty resolution is an ok empty result (quiet degrade)', async () => {
  const platform = new LanguagePlatform()
  const service = new KnowledgeService(platform, { now: () => NOW })
  const result = await service.docs({ root: '/w', languageId: 'missing' })
  assert.deepEqual(result, { ok: true, entries: [], issues: [], providers: [] })
  const context = await service.context({ root: '/w', uri: 'src/a.alpha' })
  assert.deepEqual(context, { ok: true, entries: [], issues: [], providers: [] })
})

test('provider ports come only from platform.portsFor, never from the service', async () => {
  const platform = new LanguagePlatform({
    ports: {
      workspace: {
        list: async () => [],
        readFile: async () => undefined,
        exists: async () => false,
        search: async () => [],
      },
      network: { fetch: async () => ({ status: 200, body: '' }) },
    },
  })
  platform.registerManifest({
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'pack',
    permissions: ['network'],
    providers: [{ id: 'ws', role: 'knowledge', scope: 'workspace', capabilities: ['docs'] }],
  })
  let seenKeys
  register(platform, 'pack#ws', {
    scope: 'workspace',
    capabilities: ['docs'],
    docs: async (_request, ctx) => {
      seenKeys = Object.keys(ctx).sort()
      return [entry({ title: 'Workspace only' })]
    },
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const result = await service.docs({ root: '/w' })
  assert.equal(result.ok, true)
  assert.deepEqual(seenKeys, ['log', 'providerId', 'root', 'signal'])
  // 权限裁剪发生在宿主：manifest 只给了 network，workspace 端口不可见
  const ports = platform.portsFor('pack#ws')
  assert.ok(ports.network)
  assert.equal(ports.workspace, undefined)
})

test('multi-root context: service passes request.root as ctx.root and keeps per-root results/caches isolated', async () => {
  const platform = new LanguagePlatform()
  const reads = []
  const workspaceFiles = {
    '/ws/a': { 'src/x.alpha': 'alpha source' },
    '/ws/b': { 'src/x.alpha': 'beta source' },
  }
  // 按 ctx.root 读取的 provider（多根工作区端口形状：可选 root 尾参）。
  const workspace = {
    async readFile(uri, root) {
      reads.push([uri, root])
      return workspaceFiles[root]?.[uri]
    },
  }
  register(platform, 'pack#ctx', {
    capabilities: ['context'],
    context: async (request, ctx) => {
      const content = await workspace.readFile(request.uri, ctx.root)
      return content === undefined
        ? []
        : [
            entry({
              title: content,
              source: { kind: 'file', uri: request.uri },
              uri: request.uri,
              kind: 'context',
            }),
          ]
    },
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const a = await service.context({ root: '/ws/a', languageId: 'alpha', uri: 'src/x.alpha' })
  const b = await service.context({ root: '/ws/b', languageId: 'alpha', uri: 'src/x.alpha' })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.deepEqual(a.entries.map((item) => item.title), ['alpha source'])
  assert.deepEqual(b.entries.map((item) => item.title), ['beta source'])
  assert.deepEqual(reads, [
    ['src/x.alpha', '/ws/a'],
    ['src/x.alpha', '/ws/b'],
  ])
  // 缓存按 root 隔离：重复查询 A 命中自己的缓存，不再触发读取且不会返回 B 的值。
  const aAgain = await service.context({ root: '/ws/a', languageId: 'alpha', uri: 'src/x.alpha' })
  assert.deepEqual(aAgain.entries.map((item) => item.title), ['alpha source'])
  assert.equal(reads.length, 2)
})
