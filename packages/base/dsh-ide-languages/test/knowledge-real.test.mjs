/**
 * Agent 知识工具（W6）真实 DSH 运行时冒烟。
 *
 * 与 `knowledge-tool.test.mjs` 的 mock 宿主不同：这里从本机 DSH 安装加载真实的
 * `@deepseek-ai/cordis` `Context` 与 `@deepseek-ai/dsh-tools` `ToolsService`（加真实
 * native root registry），把 `registerKnowledgeTools` 挂成一个真正的 Cordis 插件，
 * 经 `ctx.tools.execute` 走完整参数解析 / 输出校验 / 分发流水线。
 *
 * 知识提供者走真实的 `LanguagePlatform` + `KnowledgeService`（不是 mock 内核内部）；
 * 测试用的 memory provider 仅提供条目数据。覆盖 docs/context 来源与归因、provider
 * 失败隔离前的基础正常路径、参数校验、未知工具拒绝、卸载回收、无 tools 服务安静降级。
 *
 * 缺真实 DSH 运行时模块或包未 build 时 skip 并给出原因；不需要模型凭据/网络。
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const RUNTIME_LIB = new URL('../lib/', import.meta.url)

function findRuntimeModules() {
  const candidates = []
  const add = (dir) => {
    if (typeof dir === 'string' && dir.trim() !== '') candidates.push(resolve(dir.trim()))
  }
  add(process.env.DSH_RUNTIME_MODULES)
  if (process.env.DSH_RUNTIME_ROOT !== undefined) {
    add(process.env.DSH_RUNTIME_ROOT)
    add(join(process.env.DSH_RUNTIME_ROOT, 'node_modules'))
  }
  if (process.env.DSH_INSTALL !== undefined) add(join(process.env.DSH_INSTALL, 'node_modules'))
  const remoteRuntime = join(homedir(), '.dsh-remote', 'runtime')
  if (existsSync(remoteRuntime)) {
    let entries = []
    try {
      entries = readdirSync(remoteRuntime, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse()
    } catch {
      entries = []
    }
    for (const entry of entries) add(join(remoteRuntime, entry, 'node_modules'))
  }
  for (const dir of [...new Set(candidates)]) {
    const ok =
      existsSync(join(dir, '@deepseek-ai', 'cordis', 'lib', 'index.js')) &&
      existsSync(join(dir, '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')) &&
      existsSync(join(dir, '@deepseek-ai', 'dsh-tool-registry-native', 'lib', 'index.js'))
    if (ok) return dir
  }
  return undefined
}

const runtimeModules = findRuntimeModules()
const built = existsSync(new URL('host/knowledge-tool.js', RUNTIME_LIB))
const skip =
  runtimeModules === undefined
    ? '未发现真实 DSH 运行时（@deepseek-ai/cordis + dsh-tools + dsh-tool-registry-native）；设置 DSH_RUNTIME_MODULES 后重跑'
    : !built
      ? '包未 build（缺 lib/host/knowledge-tool.js）；先构建后重跑'
      : false

test('registerKnowledgeTools on real Cordis Context + ToolsService dispatches read-only queries', { skip }, async () => {
  const runtimeModuleUrl = (relative) => pathToFileURL(join(runtimeModules, relative)).href
  const { Context } = await import(runtimeModuleUrl('@deepseek-ai/cordis/lib/index.js'))
  const { ToolsService } = await import(runtimeModuleUrl('@deepseek-ai/dsh-tools/lib/index.js'))
  const nativeRegistry = await import(runtimeModuleUrl('@deepseek-ai/dsh-tool-registry-native/lib/index.js'))
  const { LanguagePlatform } = await import(new URL('host/kernel.js', RUNTIME_LIB).href)
  const { KnowledgeService } = await import(new URL('host/knowledge.js', RUNTIME_LIB).href)
  const { registerKnowledgeTools } = await import(new URL('host/knowledge-tool.js', RUNTIME_LIB).href)

  const platform = new LanguagePlatform()
  const calls = []
  const descriptor = {
    id: 'pack#know',
    role: 'knowledge',
    name: 'Knowledge pack#know',
    scope: 'language',
    languages: ['alpha'],
    capabilities: ['docs', 'context'],
  }
  const implementation = {
    ...descriptor,
    async docs(request, providerCtx) {
      calls.push({ method: 'docs', request, providerCtx })
      return [
        {
          providerId: 'forged#provider',
          source: { kind: 'external', url: 'https://example.test/alpha' },
          title: 'Alpha guide',
          content: 'Guide body',
          kind: 'doc',
        },
      ]
    },
    async context(request, providerCtx) {
      calls.push({ method: 'context', request, providerCtx })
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
  }
  platform.registerProvider({
    descriptor,
    implementation,
    permissions: ['project.read'],
  })
  const service = new KnowledgeService(platform, { now: () => 1_700_000_000_000 })
  const root = '/w6/workspace'
  const iso = new Date(1_700_000_000_000).toISOString()

  const ctx = new Context()
  ctx.provide('systemPrompt', {
    tools() {
      return () => {}
    },
    section() {
      return () => {}
    },
    getSectionOrder() {
      return 0
    },
  })
  await ctx.plugin(ToolsService)
  await ctx.plugin(nativeRegistry)
  const pluginFiber = await ctx.plugin({
    name: 'w6-knowledge-tool-real-test',
    apply(scope) {
      registerKnowledgeTools(scope, service)
    },
  })
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))

  assert.deepEqual(ctx.tools.getAll().map((tool) => tool.name), ['language_knowledge_query'])
  const agent = { id: 'real-agent', session: { header: { id: 'real-session', cwd: root } } }
  const signal = new AbortController().signal
  const execute = async (callId, name, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal,
      agent,
    })
    return batch.results[0].result
  }

  const docsResult = await execute('call-docs', 'language_knowledge_query', {
    kind: 'docs',
    languageId: 'alpha',
    query: 'alpha',
  })
  assert.equal(docsResult.isError, false, JSON.stringify(docsResult.error))
  const docs = docsResult.value
  assert.deepEqual(docs, {
    ok: true,
    entries: [
      {
        providerId: 'pack#know',
        source: { kind: 'external', url: 'https://example.test/alpha' },
        title: 'Alpha guide',
        timestamp: iso,
        scope: 'alpha',
        content: 'Guide body',
        kind: 'doc',
      },
    ],
    providers: ['pack#know'],
    issues: [],
  })
  assert.deepEqual(JSON.parse(docsResult.content[0].text), docs)
  assert.equal(calls[0].method, 'docs')
  assert.equal(calls[0].providerCtx.providerId, 'pack#know')
  assert.equal(calls[0].providerCtx.root, root)
  assert.deepEqual(Object.keys(calls[0].providerCtx).sort(), [
    'languageId',
    'log',
    'providerId',
    'root',
    'signal',
  ])

  const contextResult = await execute('call-context', 'language_knowledge_query', {
    kind: 'context',
    languageId: 'alpha',
    uri: 'src/a.alpha',
    line: 3,
    character: 2,
    query: 'run',
  })
  assert.equal(contextResult.isError, false, JSON.stringify(contextResult.error))
  const contextValue = contextResult.value
  assert.equal(contextValue.ok, true)
  assert.deepEqual(contextValue.providers, ['pack#know'])
  assert.deepEqual(contextValue.entries[0], {
    providerId: 'pack#know',
    source: { kind: 'file', uri: 'src/a.alpha' },
    title: 'def run',
    timestamp: iso,
    scope: 'alpha',
    content: 'def run():',
    uri: 'src/a.alpha',
    range: { start: { line: 2, character: 0 }, end: { line: 4, character: 10 } },
    kind: 'context',
    metadata: { nested: { ok: true } },
  })
  assert.equal(calls[1].method, 'context')
  assert.deepEqual(calls[1].request, {
    root,
    languageId: 'alpha',
    uri: 'src/a.alpha',
    position: { line: 3, character: 2 },
    query: 'run',
  })

  const invalid = await execute('call-invalid', 'language_knowledge_query', { kind: 'bogus' })
  assert.equal(invalid.isError, true)
  assert.equal(invalid.error.info.code, 'INVALID_ARGS')
  assert.match(invalid.error.message, /kind/)
  const unknown = await execute('call-unknown', 'no_such_tool', {})
  assert.equal(unknown.isError, true)
  assert.equal(unknown.error.info.code, 'UNKNOWN_TOOL')

  // 卸载插件 scope 后工具随真实 ToolsService 回收
  await pluginFiber.dispose()
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))
  assert.deepEqual(ctx.tools.getAll().map((tool) => tool.name), [])
  if (typeof ctx.dispose === 'function') await ctx.dispose()

  // 真实 Cordis Context 没有 tools 服务时安静降级（不抛、不注册）
  const bare = new Context()
  assert.equal(bare.get('tools'), undefined)
  assert.doesNotThrow(() => registerKnowledgeTools(bare, service))
  if (typeof bare.dispose === 'function') await bare.dispose()
})
