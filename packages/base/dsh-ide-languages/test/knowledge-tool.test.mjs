/**
 * Agent 知识工具（W6）测试。
 *
 * 覆盖：defineTool 注册元数据 / 参数与输出 schema / isConcurrencySafe、纯函数
 * `runKnowledgeTool` 的 docs/context 映射与纯 JSON 输出、真实 `KnowledgeService` +
 * `LanguagePlatform` 的 execute 端到端（agentScope 取会话 cwd）、参数校验与安静降级。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { LanguagePlatform } = await import('../lib/host/kernel.js')
const { KnowledgeService } = await import('../lib/host/knowledge.js')
const { registerKnowledgeTools, runKnowledgeTool } = await import('../lib/host/knowledge-tool.js')

const NOW = 1_700_000_000_000
const ISO = new Date(NOW).toISOString()

function registerProvider(platform, id, options = {}) {
  const scope = options.scope ?? 'language'
  const descriptor = {
    id,
    role: 'knowledge',
    name: `Knowledge ${id}`,
    scope,
    ...(scope === 'language' ? { languages: options.languages ?? ['alpha'] } : {}),
    capabilities: options.capabilities ?? ['docs', 'context'],
    ...(options.priority === undefined ? {} : { priority: options.priority }),
  }
  const implementation = { ...descriptor }
  if (options.docs !== undefined) implementation.docs = options.docs
  if (options.context !== undefined) implementation.context = options.context
  platform.registerProvider({ descriptor, implementation })
  return descriptor
}

test('registerKnowledgeTools registers one read-only tool with typed schema', () => {
  const captured = []
  const ctx = {
    tools: {
      register(tool) {
        captured.push(tool)
        return () => {}
      },
    },
  }
  const service = {
    docs: async () => {
      throw new Error('not called')
    },
    context: async () => {
      throw new Error('not called')
    },
  }
  registerKnowledgeTools(ctx, service)
  assert.equal(captured.length, 1)
  const tool = captured[0]
  assert.equal(tool.name, 'language_knowledge_query')
  assert.match(tool.description, /knowledge/i)
  assert.match(tool.description, /source/i)
  assert.match(tool.description, /reference data/i)
  assert.match(tool.description, /read-only/i)
  assert.match(tool.description, /does not execute/i)

  assert.equal(tool.parameters.type, 'object')
  const properties = tool.parameters.properties
  assert.deepEqual(Object.keys(properties).sort(), [
    'character',
    'kind',
    'languageId',
    'line',
    'query',
    'uri',
  ])
  assert.equal(properties.query.type, 'string')
  assert.equal(properties.languageId.type, 'string')
  assert.equal(properties.uri.type, 'string')
  assert.equal(properties.line.type, 'number')
  assert.equal(properties.character.type, 'number')
  assert.equal(properties.kind.type, 'string')
  assert.deepEqual(properties.kind.enum, ['docs', 'context'])
  assert.equal('required' in tool.parameters, false)

  assert.equal(tool.output.schema.type, 'object')
  assert.equal(tool.output.schema.additionalProperties, false)
  assert.deepEqual(Object.keys(tool.output.schema.properties).sort(), [
    'entries',
    'issues',
    'ok',
    'providers',
  ])
  assert.deepEqual([...tool.output.schema.required].sort(), [
    'entries',
    'issues',
    'ok',
    'providers',
  ])
  assert.equal(tool.output.schema.properties.ok.type, 'boolean')
  assert.equal(tool.output.schema.properties.entries.type, 'array')
  assert.equal(tool.output.schema.properties.providers.type, 'array')
  assert.equal(tool.output.schema.properties.issues.type, 'array')
  assert.equal(tool.isConcurrencySafe({}), true)
  assert.equal(tool.isConcurrencySafe({ kind: 'context', line: 1, character: 2 }), true)
  assert.equal(typeof tool.execute, 'function')
  assert.equal(typeof tool.output.render, 'function')
})

test('runKnowledgeTool maps args to docs/context requests and returns pure JSON', async () => {
  const calls = []
  const docsEntry = {
    providerId: 'pack#know',
    source: { kind: 'external', url: 'https://example.test/docs' },
    languageId: 'alpha',
    scope: 'alpha',
    title: 'Alpha guide',
    content: 'Guide body',
    kind: 'doc',
    timestamp: '2024-01-01T00:00:00.000Z',
  }
  const contextEntry = {
    providerId: 'pack#know',
    source: { kind: 'file', uri: 'src/a.alpha' },
    languageId: 'alpha',
    scope: 'alpha',
    title: 'def run',
    content: 'def run():',
    kind: 'context',
    uri: 'src/a.alpha',
    range: { start: { line: 2, character: 0 }, end: { line: 4, character: 12 } },
    timestamp: '2024-01-01T00:00:00.000Z',
  }
  const service = {
    async docs(request) {
      calls.push({ method: 'docs', request })
      return { ok: true, entries: [docsEntry], issues: [], providers: ['pack#know'] }
    },
    async context(request) {
      calls.push({ method: 'context', request })
      return {
        ok: false,
        entries: [contextEntry],
        issues: [{ providerId: 'pack#know', code: 'invalid-entry', message: 'entry 1: bad' }],
        providers: ['pack#know'],
      }
    },
  }

  const docsValue = await runKnowledgeTool(service, { query: 'guide', languageId: 'alpha' }, '/workspace')
  assert.deepEqual(calls[0], {
    method: 'docs',
    request: { root: '/workspace', languageId: 'alpha', query: 'guide' },
  })
  assert.deepEqual(docsValue, {
    ok: true,
    entries: [docsEntry],
    providers: ['pack#know'],
    issues: [],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(docsValue)), docsValue)

  const contextValue = await runKnowledgeTool(
    service,
    {
      kind: 'context',
      languageId: 'alpha',
      uri: 'src/a.alpha',
      line: 3,
      character: 4,
      query: 'run',
    },
    '/workspace',
  )
  assert.deepEqual(calls[1], {
    method: 'context',
    request: {
      root: '/workspace',
      languageId: 'alpha',
      uri: 'src/a.alpha',
      position: { line: 3, character: 4 },
      query: 'run',
    },
  })
  assert.equal(contextValue.ok, false)
  assert.deepEqual(contextValue.entries, [contextEntry])
  assert.deepEqual(contextValue.issues, [
    { providerId: 'pack#know', code: 'invalid-entry', message: 'entry 1: bad' },
  ])
  assert.deepEqual(contextValue.providers, ['pack#know'])
  assert.deepEqual(JSON.parse(JSON.stringify(contextValue)), contextValue)
  // 不拼接自然语言 prompt：返回值只有约定的四个键
  assert.deepEqual(Object.keys(docsValue).sort(), ['entries', 'issues', 'ok', 'providers'])
  assert.deepEqual(Object.keys(contextValue).sort(), ['entries', 'issues', 'ok', 'providers'])
})

test('runKnowledgeTool only sends position when line and character are both supplied', async () => {
  const requests = []
  const service = {
    async docs() {
      return { ok: true, entries: [], issues: [], providers: [] }
    },
    async context(request) {
      requests.push(request)
      return { ok: true, entries: [], issues: [], providers: [] }
    },
  }
  await runKnowledgeTool(service, { kind: 'context', uri: 'src/a.alpha', line: 3 }, '/w')
  await runKnowledgeTool(service, { kind: 'context', uri: 'src/a.alpha', character: 3 }, '/w')
  await runKnowledgeTool(service, { kind: 'context', uri: 'src/a.alpha', line: 0, character: 0 }, '/w')
  await runKnowledgeTool(service, { kind: 'context', uri: 'src/a.alpha' }, '/w')
  assert.equal('position' in requests[0], false)
  assert.equal('position' in requests[1], false)
  assert.deepEqual(requests[2].position, { line: 0, character: 0 })
  assert.equal('position' in requests[3], false)
  // 未提供的参数不写成显式 undefined 键
  assert.deepEqual(Object.keys(requests[3]).sort(), ['root', 'uri'])
  assert.deepEqual(Object.keys(requests[2]).sort(), ['position', 'root', 'uri'])
})

test('runKnowledgeTool sanitizes metadata into pure JSON (non-JSON values are dropped)', async () => {
  const service = {
    async docs() {
      return {
        ok: true,
        entries: [
          {
            providerId: 'pack#know',
            source: { kind: 'workspace', uri: 'docs/a.md' },
            title: 'With function metadata',
            metadata: { keep: 1, drop: () => {} },
          },
          {
            providerId: 'pack#know',
            source: { kind: 'workspace', uri: 'docs/b.md' },
            title: 'With unserializable metadata',
            metadata: { big: 10n },
          },
        ],
        issues: [],
        providers: ['pack#know'],
      }
    },
    async context() {
      return { ok: true, entries: [], issues: [], providers: [] }
    },
  }
  const value = await runKnowledgeTool(service, {}, '/w')
  assert.deepEqual(value.entries[0].metadata, { keep: 1 })
  assert.equal('metadata' in value.entries[1], false)
  assert.equal(value.entries[0].providerId, 'pack#know')
  assert.equal(value.entries[0].scope, 'global')
  assert.equal(typeof value.entries[0].timestamp, 'string')
  assert.doesNotThrow(() => JSON.stringify(value))
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
})

test('registered tool executes against a real KnowledgeService using the agent session cwd', async () => {
  const platform = new LanguagePlatform()
  const calls = []
  registerProvider(platform, 'pack#know', {
    async docs(request, ctx) {
      calls.push({ method: 'docs', request, ctx })
      return [
        {
          providerId: 'forged#id',
          source: { kind: 'external', url: 'https://example.test/alpha' },
          title: 'Alpha docs',
          content: 'Alpha body',
          kind: 'doc',
        },
      ]
    },
    async context(request, ctx) {
      calls.push({ method: 'context', request, ctx })
      return [
        {
          source: { kind: 'file', uri: 'src/a.alpha' },
          title: 'def run',
          content: 'def run():',
          uri: 'src/a.alpha',
          range: { start: { line: 2, character: 0 }, end: { line: 4, character: 10 } },
          kind: 'context',
          metadata: { nested: { ok: true } },
        },
      ]
    },
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  const captured = []
  const tools = {
    register(tool) {
      captured.push(tool)
      return () => {}
    },
  }
  // 宿主 Cordis 上下文的最小形状：get('tools') 提供注册面，get('workingDirectory') 缺席
  const ctx = {
    get(name) {
      return name === 'tools' ? tools : undefined
    },
  }
  registerKnowledgeTools(ctx, service)
  assert.equal(captured.length, 1)
  const tool = captured[0]
  // agentScope 的最小 exec：只走到 session.header.cwd 回退路径
  const makeExec = (cwd) => ({
    agent: { session: { header: { id: 'session-1', cwd } } },
    signal: new AbortController().signal,
  })

  const docsValue = await tool.execute({ query: 'alpha', languageId: 'alpha' }, makeExec('/workspace/project'))
  assert.deepEqual(Object.keys(docsValue).sort(), ['entries', 'issues', 'ok', 'providers'])
  assert.equal(docsValue.ok, true)
  assert.equal(docsValue.providers[0], 'pack#know')
  assert.deepEqual(docsValue.issues, [])
  assert.equal(calls[0].method, 'docs')
  assert.equal(calls[0].request.root, '/workspace/project')
  assert.equal(calls[0].request.query, 'alpha')
  assert.equal(calls[0].request.languageId, 'alpha')
  assert.equal(calls[0].ctx.providerId, 'pack#know')
  assert.equal(calls[0].ctx.root, '/workspace/project')
  const entry = docsValue.entries[0]
  assert.deepEqual(entry, {
    providerId: 'pack#know',
    source: { kind: 'external', url: 'https://example.test/alpha' },
    title: 'Alpha docs',
    timestamp: ISO,
    scope: 'alpha',
    content: 'Alpha body',
    kind: 'doc',
  })
  assert.deepEqual(JSON.parse(JSON.stringify(docsValue)), docsValue)
  const block = tool.output.render({ query: 'alpha' }, docsValue)
  assert.equal(block.length, 1)
  assert.equal(block[0].type, 'text')
  assert.deepEqual(JSON.parse(block[0].text), docsValue)

  const contextValue = await tool.execute(
    { kind: 'context', languageId: 'alpha', uri: 'src/a.alpha', line: 3, character: 2, query: 'run' },
    makeExec('/another/root'),
  )
  assert.equal(contextValue.ok, true)
  assert.equal(calls[1].method, 'context')
  assert.equal(calls[1].request.root, '/another/root')
  assert.equal(calls[1].ctx.root, '/another/root')
  assert.deepEqual(calls[1].request.position, { line: 3, character: 2 })
  assert.equal(calls[1].request.uri, 'src/a.alpha')
  assert.equal(calls[1].request.query, 'run')
  assert.equal(contextValue.entries[0].title, 'def run')
  assert.equal(contextValue.entries[0].providerId, 'pack#know')
  assert.equal(contextValue.entries[0].scope, 'alpha')
  assert.deepEqual(contextValue.entries[0].range, {
    start: { line: 2, character: 0 },
    end: { line: 4, character: 10 },
  })
  assert.deepEqual(contextValue.entries[0].metadata, { nested: { ok: true } })
  assert.equal(contextValue.entries[0].timestamp, ISO)
  assert.equal(contextValue.providers[0], 'pack#know')
  assert.deepEqual(JSON.parse(JSON.stringify(contextValue)), contextValue)

  // defineTool 在进入 execute 之前校验参数（真实工具形状，不是绕过）
  await assert.rejects(() => tool.execute({ line: 'not-a-number' }, makeExec('/w')), /line/)
  await assert.rejects(() => tool.execute({ kind: 'bogus' }, makeExec('/w')), /kind/)
  await assert.rejects(() => tool.execute({ character: 'x' }, makeExec('/w')), /character/)
  // 非 Agent 会话调用由 agentScope 拒绝
  await assert.rejects(
    () => tool.execute({}, { signal: new AbortController().signal }),
    /session/,
  )
})

test('registerKnowledgeTools resolves tools lazily and degrades when the tools service is absent', () => {
  const service = {
    docs: async () => ({ ok: true, entries: [], issues: [], providers: [] }),
    context: async () => ({ ok: true, entries: [], issues: [], providers: [] }),
  }
  // 只有 ctx.tools 的 mock（无 get）
  const capturedDirect = []
  registerKnowledgeTools(
    {
      tools: {
        register(tool) {
          capturedDirect.push(tool)
        },
      },
    },
    service,
  )
  assert.equal(capturedDirect.length, 1)
  assert.equal(capturedDirect[0].name, 'language_knowledge_query')

  // 只有 ctx.get('tools') 的宿主（无 ctx.tools 属性）
  const capturedViaGet = []
  registerKnowledgeTools(
    {
      get(name) {
        return name === 'tools'
          ? {
              register(tool) {
                capturedViaGet.push(tool)
              },
            }
          : undefined
      },
    },
    service,
  )
  assert.equal(capturedViaGet.length, 1)
  assert.equal(capturedViaGet[0].name, 'language_knowledge_query')

  // 工具服务缺席 / get 抛错 / tools 不是注册面：安静降级，不抛
  assert.doesNotThrow(() => registerKnowledgeTools({}, service))
  assert.doesNotThrow(() => registerKnowledgeTools({ get: () => undefined }, service))
  assert.doesNotThrow(() =>
    registerKnowledgeTools(
      {
        get() {
          throw new Error('service missing')
        },
      },
      service,
    ),
  )
  assert.doesNotThrow(() => registerKnowledgeTools({ tools: {} }, service))
  assert.doesNotThrow(() => registerKnowledgeTools({ tools: { register: 42 } }, service))
})

test('tool captured from a bare mock ctx still executes via the session cwd fallback', async () => {
  const platform = new LanguagePlatform()
  registerProvider(platform, 'pack#plain', {
    async docs() {
      return [
        {
          source: { kind: 'workspace', uri: 'docs/plain.md' },
          title: 'Plain doc',
          content: 'Plain body',
        },
      ]
    },
  })
  const service = new KnowledgeService(platform, { now: () => NOW })
  // 题目约定的最小 mock ctx：只有 tools.register，没有 get
  const captured = []
  registerKnowledgeTools(
    {
      tools: {
        register(tool) {
          captured.push(tool)
        },
      },
    },
    service,
  )
  assert.equal(captured.length, 1)
  const value = await captured[0].execute(
    { languageId: 'alpha' },
    {
      agent: { session: { header: { id: 'session-2', cwd: '/bare/root' } } },
      signal: new AbortController().signal,
    },
  )
  assert.equal(value.ok, true)
  assert.equal(value.entries[0].title, 'Plain doc')
  assert.equal(value.entries[0].providerId, 'pack#plain')
  assert.equal(value.entries[0].scope, 'alpha')
  assert.equal(value.entries[0].timestamp, ISO)
  assert.deepEqual(value.issues, [])
  assert.deepEqual(value.providers, ['pack#plain'])
})
