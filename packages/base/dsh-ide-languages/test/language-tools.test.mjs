/**
 * 语言 Agent 工具（7 个 ide_*）单元测试。
 *
 * 覆盖：真实 DSH `defineTool` 注册（名称 / 输入输出 schema / 只读并发标记 / 英文描述）、
 * 每个工具的参数与请求形状、路径/位置校验、空结果与失败的可读返回、有界输出与截断、
 * 语言服务工具对 host 服务的调用（列表 / 日志 / 动作）、安静降级与卸载清理。
 */
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const {
  registerLanguageTools,
  boundDocumentSymbols,
  summarizeCodeActions,
  MAX_LOCATIONS,
  MAX_DOCUMENT_SYMBOLS,
  MAX_CODE_ACTIONS,
  DEFAULT_SERVICE_LOG_LINES,
  MAX_SERVICE_LOG_LINES,
} = await import(`${libBase}host/language-tools.js`)
const plugin = await import(`${libBase}index.js`)

const TOOL_NAMES = [
  'ide_code_actions',
  'ide_definition',
  'ide_diagnostics',
  'ide_document_symbols',
  'ide_language_service_action',
  'ide_language_services',
  'ide_references',
]
const READ_ONLY = TOOL_NAMES.filter((name) => name !== 'ide_language_service_action')

const ROOT = '/workspace/proj'
const SESSION = 'session-1'
const range = (sl, sc, el, ec) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec },
})
const zeroRange = range(0, 0, 0, 1)
const loc = (uri, line, character) => ({
  uri,
  range: { start: { line, character }, end: { line, character: character + 1 } },
})

function makeExec(root = ROOT, sessionId = SESSION) {
  return {
    agent: { session: { header: { id: sessionId, cwd: root } } },
    signal: new AbortController().signal,
  }
}

function captureTools() {
  const registered = new Map()
  const ctx = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool)
        return () => {
          registered.delete(tool.name)
        }
      },
    },
  }
  return { ctx, registered }
}

function fakeApi(overrides = {}) {
  const calls = []
  const api = {
    languageOf(file) {
      calls.push({ method: 'languageOf', file })
      if (overrides.languageOf !== undefined) return overrides.languageOf(file)
      return file.endsWith('.fake') ? 'fake' : undefined
    },
    async requestFeature(input) {
      calls.push({ method: 'requestFeature', input })
      if (overrides.requestFeature !== undefined) return await overrides.requestFeature(input)
      return { ok: true, feature: input.feature, strategy: 'primary', providers: ['pack#lsp'], value: [] }
    },
    async diagnostics(input) {
      calls.push({ method: 'diagnostics', input })
      if (overrides.diagnostics !== undefined) return await overrides.diagnostics(input)
      return {
        ok: true,
        root: input.root,
        scope: 'workspace',
        filesScanned: 0,
        filesWithDiagnostics: 0,
        counts: { error: 0, warning: 0, information: 0, hint: 0, total: 0 },
        diagnostics: [],
        truncated: false,
        skipped: [],
      }
    },
    listServers(input) {
      calls.push({ method: 'listServers', input })
      if (overrides.listServers !== undefined) return overrides.listServers(input)
      return { ok: true, servers: [] }
    },
    serverLogs(input) {
      calls.push({ method: 'serverLogs', input })
      if (overrides.serverLogs !== undefined) return overrides.serverLogs(input)
      return {
        ok: true,
        providerId: input.providerId,
        ...(input.root === undefined ? {} : { root: input.root }),
        lines: [],
      }
    },
    async serverAction(input) {
      calls.push({ method: 'serverAction', input })
      if (overrides.serverAction !== undefined) return await overrides.serverAction(input)
      return { ok: true }
    },
  }
  return { api, calls }
}

function setup(overrides = {}) {
  const { api, calls } = fakeApi(overrides)
  const { ctx, registered } = captureTools()
  registerLanguageTools(ctx, api)
  return { api, calls, tools: registered }
}

// ───────────────────────────── 注册面 ─────────────────────────────

test('registerLanguageTools registers 7 ide_* tools through real defineTool with strict DSL schemas', () => {
  const { api } = fakeApi()
  const { ctx, registered } = captureTools()
  registerLanguageTools(ctx, api)
  assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES)
  for (const name of TOOL_NAMES) {
    const tool = registered.get(name)
    assert.equal(tool.name, name)
    assert.equal(typeof tool.description, 'string')
    assert.match(tool.description, /[A-Za-z]/)
    assert.equal(/[\u4e00-\u9fff]/u.test(tool.description), false, `${name} description must be English`)
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(tool.output.schema.additionalProperties, false, `${name} output must be closed`)
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
    assert.ok(tool.output.schema.required.includes('ok'), `${name} output must require ok`)
  }
  // 只读工具全部 isConcurrencySafe=true；变更类不设该标记
  // （defineTool 的包装器会先校验参数，所以传入各自合法的参数。）
  const validArgs = {
    ide_diagnostics: {},
    ide_definition: { path: 'src/a.fake', line: 0, character: 0 },
    ide_references: { path: 'src/a.fake', line: 0, character: 0 },
    ide_document_symbols: { path: 'src/a.fake' },
    ide_code_actions: { path: 'src/a.fake', line: 0, character: 0 },
    ide_language_services: {},
  }
  for (const name of READ_ONLY) {
    const tool = registered.get(name)
    assert.equal(tool.isConcurrencySafe(validArgs[name]), true, `${name} should be concurrency safe`)
    if (name !== 'ide_diagnostics' && name !== 'ide_language_services') {
      assert.equal(tool.isConcurrencySafe({}), false, `${name} invalid args are not concurrency safe`)
    }
    assert.match(tool.description, /read-only/i, `${name} should say read-only`)
  }
  const action = registered.get('ide_language_service_action')
  assert.equal(action.isConcurrencySafe, undefined)

  // 参数 schema：必填项与枚举（defineTool 已把 property-level required 编成顶层数组）
  const diagnostics = registered.get('ide_diagnostics')
  assert.equal('required' in diagnostics.parameters, false)
  assert.deepEqual(Object.keys(diagnostics.parameters.properties).sort(), ['languageId', 'limit', 'path'])
  assert.equal(diagnostics.parameters.properties.limit.type, 'integer')
  assert.deepEqual(registered.get('ide_definition').parameters.required, ['path', 'line', 'character'])
  assert.deepEqual(registered.get('ide_references').parameters.required, ['path', 'line', 'character'])
  assert.deepEqual(Object.keys(registered.get('ide_references').parameters.properties).sort(), [
    'character',
    'includeDeclaration',
    'languageId',
    'line',
    'path',
  ])
  assert.deepEqual(registered.get('ide_document_symbols').parameters.required, ['path'])
  assert.deepEqual(registered.get('ide_code_actions').parameters.required, ['path', 'line', 'character'])
  assert.deepEqual(Object.keys(registered.get('ide_code_actions').parameters.properties).sort(), [
    'character',
    'endCharacter',
    'endLine',
    'languageId',
    'line',
    'path',
  ])
  assert.equal('required' in registered.get('ide_language_services').parameters, false)
  assert.deepEqual(Object.keys(registered.get('ide_language_services').parameters.properties).sort(), [
    'includeLogs',
    'logsLines',
  ])
  assert.deepEqual(action.parameters.required, ['action', 'providerId'])
  assert.deepEqual(action.parameters.properties.action.enum, [
    'start',
    'restart',
    'stop',
    'disable-project',
    'enable-project',
  ])
  assert.deepEqual(action.output.schema.required, ['ok', 'action', 'providerId'])
  assert.deepEqual(registered.get('ide_language_services').output.schema.required, ['ok', 'servers'])

  // 工作流指引
  assert.match(diagnostics.description, /ide_definition/)
  assert.match(diagnostics.description, /ide_code_actions/)
  assert.match(registered.get('ide_definition').description, /ide_diagnostics/)
  assert.match(registered.get('ide_language_services').description, /ide_language_service_action/)
})

// ───────────────────────────── ide_diagnostics ─────────────────────────────

test('ide_diagnostics forwards scope fields, renders bounded summary and validates paths before calling the service', async () => {
  const diagnosticResult = {
    ok: true,
    root: ROOT,
    scope: 'file',
    filesScanned: 1,
    filesWithDiagnostics: 1,
    counts: { error: 1, warning: 1, information: 0, hint: 0, total: 2 },
    diagnostics: [
      {
        uri: 'src/a.fake',
        severity: 'error',
        message: 'bad thing',
        range: range(1, 2, 1, 5),
        code: 'E1',
        source: 'lint',
        providerId: 'pack#linter',
      },
      {
        uri: 'src/a.fake',
        severity: 'warning',
        message: 'careful',
        range: range(2, 0, 2, 2),
      },
    ],
    truncated: false,
    skipped: ['node_modules/ (skipped directory)'],
  }
  const { calls, tools } = setup({ diagnostics: async () => diagnosticResult })
  const tool = tools.get('ide_diagnostics')

  const value = await tool.execute({ path: 'src/a.fake', languageId: 'fake', limit: 5 }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'diagnostics',
    input: { root: ROOT, sessionId: SESSION, path: 'src/a.fake', languageId: 'fake', limit: 5 },
  })
  assert.deepEqual(value, diagnosticResult)
  const rendered = tool.output.render({}, value)[0].text
  assert.match(rendered, /Diagnostics \(file in \/workspace\/proj\): 1 error\(s\), 1 warning\(s\)/)
  assert.match(rendered, /1 file\(s\) scanned, 1 with diagnostics; truncated: no/)
  assert.match(rendered, /src\/a\.fake:1:2 error: bad thing \[lint:E1\]/)
  assert.match(rendered, /src\/a\.fake:2:0 warning: careful/)
  assert.match(rendered, /Skipped \(1\):\n {2}- node_modules\/ \(skipped directory\)/)

  // 省略 path = 整个工作区；未提供可选参数时不写 undefined 键
  await tool.execute({}, makeExec())
  assert.deepEqual(calls.at(-1), { method: 'diagnostics', input: { root: ROOT, sessionId: SESSION } })

  // 路径归一
  await tool.execute({ path: './src//a.fake' }, makeExec())
  assert.deepEqual(calls.at(-1).input, { root: ROOT, sessionId: SESSION, path: 'src/a.fake' })
  // '.' 表示工作区根（由服务按 workspace 扫描处理）
  await tool.execute({ path: '.' }, makeExec())
  assert.deepEqual(calls.at(-1).input, { root: ROOT, sessionId: SESSION, path: '.' })

  // 非法路径：可读 failure，绝不调用服务
  for (const badPath of ['/etc/passwd', '../a.fake', 'src/../../x.fake', '']) {
    const before = calls.length
    const failed = await tool.execute({ path: badPath }, makeExec())
    assert.equal(failed.ok, false, badPath)
    assert.equal(failed.failure.code, 'invalid-path')
    assert.equal(typeof failed.failure.message, 'string')
    assert.equal(calls.length, before)
    const text = tool.output.render({}, failed)[0].text
    assert.match(text, /Diagnostics failed:/)
  }

  // 服务 failure 原样透出，可读渲染
  const { tools: failureTools } = setup({
    diagnostics: async () => ({ ok: false, failure: { code: 'not-found', message: 'path "x" does not exist' } }),
  })
  const failureTool = failureTools.get('ide_diagnostics')
  const failed = await failureTool.execute({ path: 'x.fake' }, makeExec())
  assert.deepEqual(failed, { ok: false, failure: { code: 'not-found', message: 'path "x" does not exist' } })
  assert.match(failureTool.output.render({}, failed)[0].text, /Diagnostics failed: path "x" does not exist \(not-found\)/)
})

// ───────────────────────────── ide_definition ─────────────────────────────

test('ide_definition sends the v2 request, bounds locations at 50 and maps failures without leaking internals', async () => {
  const allLocations = Array.from({ length: 55 }, (_, index) =>
    loc(index === 0 ? 'src/a.fake' : `src/other-${String(index)}.fake`, index, index + 1),
  )
  const { calls, tools } = setup({
    requestFeature: async () => ({
      ok: true,
      feature: 'definition',
      strategy: 'primary',
      providers: ['pack#ls'],
      value: allLocations,
    }),
  })
  const tool = tools.get('ide_definition')

  const value = await tool.execute({ path: 'src/a.fake', line: 2, character: 3 }, makeExec())
  assert.equal(calls.at(-1).method, 'requestFeature')
  assert.deepEqual(calls.at(-1).input, {
    root: ROOT,
    sessionId: SESSION,
    feature: 'definition',
    languageId: 'fake',
    request: { uri: 'src/a.fake', position: { line: 2, character: 3 } },
  })
  assert.equal(value.ok, true)
  assert.equal(value.path, 'src/a.fake')
  assert.equal(value.languageId, 'fake')
  assert.equal(value.feature, 'definition')
  assert.deepEqual(value.providers, ['pack#ls'])
  assert.equal(value.locations.length, MAX_LOCATIONS)
  assert.equal(value.total, 55)
  assert.equal(value.truncated, true)
  assert.deepEqual(value.locations[0], allLocations[0])
  const rendered = tool.output.render({ path: 'src/a.fake', line: 2, character: 3 }, value)[0].text
  assert.match(rendered, /Definition for src\/a\.fake:2:3 \(fake\) via pack#ls: 50 location\(s\) — showing first 50 of 55/)
  assert.match(rendered, /src\/a\.fake:0:1/)
  assert.match(rendered, /Truncated: narrow the query/)

  // 显式 languageId 优先，不再探测语言
  calls.length = 0
  await tool.execute({ path: 'src/a.fake', line: 0, character: 0, languageId: 'typescript' }, makeExec())
  assert.equal(calls.some((call) => call.method === 'languageOf'), false)
  assert.equal(calls.at(-1).input.languageId, 'typescript')

  // 无注册语言：可读 failure，不调用 feature
  const { calls: noLangCalls, tools: noLangTools } = setup({ languageOf: () => undefined })
  const noLang = await noLangTools
    .get('ide_definition')
    .execute({ path: 'src/a.txt', line: 0, character: 0 }, makeExec())
  assert.deepEqual(noLang, {
    ok: false,
    path: 'src/a.txt',
    failure: {
      code: 'unsupported-language',
      message: 'no language is registered for "src/a.txt"; pass languageId explicitly or register a language provider',
    },
  })
  assert.equal(noLangCalls.some((call) => call.method === 'requestFeature'), false)

  // 位置非法 / 路径非法
  const { calls: invalidCalls, tools: invalidTools } = setup()
  const invalidTool = invalidTools.get('ide_definition')
  const negativeLine = await invalidTool.execute({ path: 'src/a.fake', line: -1, character: 0 }, makeExec())
  assert.equal(negativeLine.ok, false)
  assert.equal(negativeLine.failure.code, 'invalid-request')
  assert.match(negativeLine.failure.message, /line/)
  const negativeChar = await invalidTool.execute({ path: 'src/a.fake', line: 0, character: -2 }, makeExec())
  assert.equal(negativeChar.ok, false)
  assert.equal(negativeChar.failure.code, 'invalid-request')
  assert.match(negativeChar.failure.message, /character/)
  const absolute = await invalidTool.execute({ path: '/etc/passwd', line: 0, character: 0 }, makeExec())
  assert.equal(absolute.ok, false)
  assert.equal(absolute.failure.code, 'invalid-path')
  assert.equal(invalidCalls.some((call) => call.method === 'requestFeature'), false)

  // endpoint failure：只透出 code/message/providerId（不泄漏 domain/logTail）
  const { tools: failureTools } = setup({
    requestFeature: async () => ({
      ok: false,
      feature: 'definition',
      failure: {
        domain: 'feature',
        code: 'unsupported',
        message: 'no provider is available for feature "definition" (language "fake")',
        providerId: 'pack#x',
        logTail: 'internal stack',
      },
    }),
  })
  const failureTool = failureTools.get('ide_definition')
  const failed = await failureTool.execute({ path: 'src/a.fake', line: 1, character: 2 }, makeExec())
  assert.deepEqual(failed, {
    ok: false,
    path: 'src/a.fake',
    languageId: 'fake',
    failure: {
      code: 'unsupported',
      message: 'no provider is available for feature "definition" (language "fake")',
      providerId: 'pack#x',
    },
  })
  assert.equal('domain' in failed.failure, false)
  assert.equal('logTail' in failed.failure, false)
  const text = failureTool.output.render({ path: 'src/a.fake', line: 1, character: 2 }, failed)[0].text
  assert.match(text, /Definition failed for src\/a\.fake:1:2: no provider is available/)
  assert.match(text, /\[provider pack#x\]/)

  // 空结果：ok 成功 + 可读空提示
  const { tools: emptyTools } = setup({
    requestFeature: async () => ({ ok: true, feature: 'definition', strategy: 'primary', providers: ['pack#ls'], value: [] }),
  })
  const emptyTool = emptyTools.get('ide_definition')
  const empty = await emptyTool.execute({ path: 'src/a.fake', line: 0, character: 0 }, makeExec())
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.locations, [])
  assert.equal(empty.total, 0)
  assert.equal(empty.truncated, false)
  const emptyText = emptyTool.output.render({ path: 'src/a.fake', line: 0, character: 0 }, empty)[0].text
  assert.match(emptyText, /No definition found at that position/)
})

// ───────────────────────────── ide_references ─────────────────────────────

test('ide_references passes includeDeclaration (default true) and requests references with the explicit context', async () => {
  const { calls, tools } = setup({
    requestFeature: async () => ({
      ok: true,
      feature: 'references',
      strategy: 'primary',
      providers: ['pack#ls'],
      value: [loc('src/a.fake', 0, 0), loc('src/b.fake', 3, 4)],
    }),
  })
  const tool = tools.get('ide_references')
  const value = await tool.execute({ path: 'src/a.fake', line: 1, character: 2 }, makeExec())
  assert.deepEqual(calls.at(-1).input, {
    root: ROOT,
    sessionId: SESSION,
    feature: 'references',
    languageId: 'fake',
    request: {
      uri: 'src/a.fake',
      position: { line: 1, character: 2 },
      context: { includeDeclaration: true },
    },
  })
  assert.equal(value.ok, true)
  assert.equal(value.feature, 'references')
  assert.equal(value.locations.length, 2)
  const text = tool.output.render({ path: 'src/a.fake', line: 1, character: 2 }, value)[0].text
  assert.match(text, /References for src\/a\.fake:1:2 \(fake\) via pack#ls: 2 location\(s\)/)
  assert.match(text, /src\/b\.fake:3:4/)

  await tool.execute({ path: 'src/a.fake', line: 1, character: 2, includeDeclaration: false }, makeExec())
  assert.deepEqual(calls.at(-1).input.request.context, { includeDeclaration: false })

  const invalid = await tool.execute({ path: '../escape.fake', line: 0, character: 0 }, makeExec())
  assert.equal(invalid.ok, false)
  assert.equal(invalid.failure.code, 'invalid-path')
})

// ───────────────────────────── ide_document_symbols ─────────────────────────────

function makeSymbols() {
  const make = (name) => ({
    name,
    kind: 'method',
    range: zeroRange,
    selectionRange: zeroRange,
  })
  const roots = []
  const sizes = [100, 100, 47]
  sizes.forEach((size, rootIndex) => {
    roots.push({
      name: `Root${String(rootIndex)}`,
      kind: 'class',
      detail: `detail ${String(rootIndex)}`,
      range: zeroRange,
      selectionRange: zeroRange,
      children: Array.from({ length: size }, (_, childIndex) => make(`m${String(rootIndex)}-${String(childIndex)}`)),
    })
  })
  return roots
}

function countNodes(nodes) {
  let total = 0
  for (const node of nodes) {
    total += 1
    if (Array.isArray(node.children)) total += countNodes(node.children)
  }
  return total
}

test('ide_document_symbols requests documentSymbols and bounds the tree at 200 nodes while preserving hierarchy', async () => {
  const symbols = makeSymbols()
  const expectedTotal = countNodes(symbols)
  assert.equal(expectedTotal, 250)
  const { calls, tools } = setup({
    requestFeature: async () => ({
      ok: true,
      feature: 'documentSymbols',
      strategy: 'primary',
      providers: ['pack#ls'],
      value: symbols,
    }),
  })
  const tool = tools.get('ide_document_symbols')
  const value = await tool.execute({ path: 'src/a.fake' }, makeExec())
  assert.deepEqual(calls.at(-1).input, {
    root: ROOT,
    sessionId: SESSION,
    feature: 'documentSymbols',
    languageId: 'fake',
    request: { uri: 'src/a.fake' },
  })
  assert.equal(value.ok, true)
  assert.equal(value.total, 250)
  assert.equal(value.truncated, true)
  assert.equal(countNodes(value.symbols), MAX_DOCUMENT_SYMBOLS)
  assert.equal(value.symbols.length, 2)
  assert.equal(value.symbols[0].children.length, 100)
  assert.equal(value.symbols[1].children.length, 98)
  assert.equal(value.symbols[0].name, 'Root0')
  assert.equal(value.symbols[0].children[0].name, 'm0-0')
  const rendered = tool.output.render({ path: 'src/a.fake' }, value)[0].text
  assert.match(rendered, /Document symbols for src\/a\.fake \(fake\) via pack#ls: 200 node\(s\) — showing 200 of 250 nodes/)
  assert.match(rendered, /class Root0 — detail 0 @ 0:0/)
  assert.match(rendered, /\n {2}method m0-0 @ 0:0/)
  assert.match(rendered, /Truncated: showing the first 200 nodes/)

  // 小树：不截断，层级与 detail 保留
  const small = [
    {
      name: 'Foo',
      kind: 'class',
      detail: 'class detail',
      range: range(0, 0, 5, 0),
      selectionRange: range(0, 6, 0, 9),
      children: [
        { name: 'bar', kind: 'method', range: range(1, 2, 1, 8), selectionRange: range(1, 2, 1, 5) },
      ],
    },
  ]
  const { tools: smallTools } = setup({
    requestFeature: async () => ({
      ok: true,
      feature: 'documentSymbols',
      strategy: 'primary',
      providers: ['pack#ls'],
      value: small,
    }),
  })
  const smallTool = smallTools.get('ide_document_symbols')
  const smallValue = await smallTool.execute({ path: 'src/a.fake', languageId: 'fake' }, makeExec())
  assert.equal(smallValue.ok, true)
  assert.equal(smallValue.total, 2)
  assert.equal(smallValue.truncated, false)
  const smallText = smallTool.output.render({ path: 'src/a.fake' }, smallValue)[0].text
  assert.match(smallText, /class Foo — class detail @ 0:0/)
  assert.match(smallText, /\n {2}method bar @ 1:2/)

  // 失败映射
  const { tools: failureTools } = setup({
    requestFeature: async () => ({ ok: false, feature: 'documentSymbols', failure: { domain: 'feature', code: 'provider-failed', message: 'ls crashed' } }),
  })
  const failureTool = failureTools.get('ide_document_symbols')
  const failed = await failureTool.execute({ path: 'src/a.fake' }, makeExec())
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.failure, { code: 'provider-failed', message: 'ls crashed' })
  assert.match(failureTool.output.render({ path: 'src/a.fake' }, failed)[0].text, /Document symbols failed for src\/a\.fake: ls crashed \(provider-failed\)/)
})

test('boundDocumentSymbols handles non-array / malformed input safely', () => {
  assert.deepEqual(boundDocumentSymbols(null), { symbols: [], total: 0, truncated: false })
  assert.deepEqual(boundDocumentSymbols('nope'), { symbols: [], total: 0, truncated: false })
  const bounded = boundDocumentSymbols(
    [
      { name: 'ok', kind: 'class', range: zeroRange, selectionRange: zeroRange },
      { name: 42, kind: 'class', range: zeroRange, selectionRange: zeroRange },
      { name: 'broken' },
    ],
    1,
  )
  assert.equal(bounded.total, 1)
  assert.equal(bounded.symbols.length, 1)
  assert.equal(bounded.truncated, false)
})

// ───────────────────────────── ide_code_actions ─────────────────────────────

test('ide_code_actions requests the range and returns summaries only (no edit/data/command)', async () => {
  const actions = [
    {
      title: 'Fix it',
      kind: 'quickfix',
      isPreferred: true,
      edit: { changes: [{ uri: 'src/a.fake', edits: [{ range: zeroRange, newText: 'x' }] }] },
      data: { secret: 'do-not-leak' },
      providerId: 'pack#lint',
    },
    {
      title: 'Run command',
      command: { title: 'Run', command: 'pack.run', arguments: [1, 2] },
    },
    {
      title: 'Plain action',
      isPreferred: false,
      data: { token: 'hidden' },
    },
  ]
  const { calls, tools } = setup({
    requestFeature: async () => ({
      ok: true,
      feature: 'codeActions',
      strategy: 'aggregate',
      providers: ['pack#lint', 'pack#ls'],
      value: actions,
    }),
  })
  const tool = tools.get('ide_code_actions')
  const value = await tool.execute({ path: 'src/a.fake', line: 2, character: 4 }, makeExec())
  assert.deepEqual(calls.at(-1).input, {
    root: ROOT,
    sessionId: SESSION,
    feature: 'codeActions',
    languageId: 'fake',
    request: {
      uri: 'src/a.fake',
      range: { start: { line: 2, character: 4 }, end: { line: 2, character: 4 } },
      context: { diagnostics: [] },
    },
  })
  assert.equal(value.ok, true)
  assert.equal(value.feature, 'codeActions')
  assert.deepEqual(value.providers, ['pack#lint', 'pack#ls'])
  assert.deepEqual(value.actions, [
    {
      title: 'Fix it',
      kind: 'quickfix',
      isPreferred: true,
      hasEdit: true,
      hasCommand: false,
      providerId: 'pack#lint',
    },
    { title: 'Run command', isPreferred: false, hasEdit: false, hasCommand: true },
    { title: 'Plain action', isPreferred: false, hasEdit: false, hasCommand: false },
  ])
  for (const action of value.actions) {
    for (const forbidden of ['edit', 'data', 'command', 'diagnostics']) {
      assert.equal(forbidden in action, false, `${forbidden} must not leak into summaries`)
    }
  }
  const rendered = tool.output.render({ path: 'src/a.fake', line: 2, character: 4 }, value)[0].text
  assert.match(rendered, /Code actions for src\/a\.fake:2:4-2:4 \(fake\) via pack#lint, pack#ls: 3 action\(s\)/)
  assert.match(rendered, /- Fix it \[quickfix\] \(preferred; has edit\) provider=pack#lint/)
  assert.match(rendered, /- Run command \(has command\)/)
  assert.match(rendered, /Summaries only: applying code actions is not supported/)

  // 显式范围
  await tool.execute({ path: 'src/a.fake', line: 1, character: 2, endLine: 3, endCharacter: 0 }, makeExec())
  assert.deepEqual(calls.at(-1).input.request.range, {
    start: { line: 1, character: 2 },
    end: { line: 3, character: 0 },
  })
  // 只给 endLine 时 endCharacter 跟随起点
  await tool.execute({ path: 'src/a.fake', line: 1, character: 2, endLine: 2 }, makeExec())
  assert.deepEqual(calls.at(-1).input.request.range, {
    start: { line: 1, character: 2 },
    end: { line: 2, character: 2 },
  })

  // 范围倒置 / 负值：可读失败且不调用 provider
  const { calls: invalidCalls, tools: invalidTools } = setup()
  const invalidTool = invalidTools.get('ide_code_actions')
  for (const args of [
    { path: 'src/a.fake', line: -1, character: 0 },
    { path: 'src/a.fake', line: 2, character: -1 },
    { path: 'src/a.fake', line: 2, character: 3, endLine: -1, endCharacter: 0 },
    { path: 'src/a.fake', line: 2, character: 3, endLine: 1, endCharacter: 4 },
    { path: 'src/a.fake', line: 2, character: 3, endLine: 2, endCharacter: 2 },
  ]) {
    const failed = await invalidTool.execute(args, makeExec())
    assert.equal(failed.ok, false, JSON.stringify(args))
    assert.equal(failed.failure.code, 'invalid-request')
  }
  assert.equal(invalidCalls.some((call) => call.method === 'requestFeature'), false)

  // 超过 50 条：截断并报告 total
  const many = Array.from({ length: 60 }, (_, index) => ({ title: `Action ${String(index)}` }))
  const { tools: manyTools } = setup({
    requestFeature: async () => ({ ok: true, feature: 'codeActions', strategy: 'aggregate', providers: ['pack#ls'], value: many }),
  })
  const manyValue = await manyTools.get('ide_code_actions').execute({ path: 'src/a.fake', line: 0, character: 0 }, makeExec())
  assert.equal(manyValue.actions.length, MAX_CODE_ACTIONS)
  assert.equal(manyValue.total, 60)
  assert.equal(manyValue.truncated, true)

  // 空结果
  const { tools: emptyTools } = setup({
    requestFeature: async () => ({ ok: true, feature: 'codeActions', strategy: 'aggregate', providers: ['pack#ls'], value: [] }),
  })
  const emptyTool = emptyTools.get('ide_code_actions')
  const empty = await emptyTool.execute({ path: 'src/a.fake', line: 0, character: 0 }, makeExec())
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.actions, [])
  assert.match(emptyTool.output.render({ path: 'src/a.fake', line: 0, character: 0 }, empty)[0].text, /No code actions available/)

  // 失败映射
  const { tools: failureTools } = setup({
    requestFeature: async () => ({ ok: false, feature: 'codeActions', failure: { domain: 'feature', code: 'unsupported', message: 'no code action provider' } }),
  })
  const failureTool = failureTools.get('ide_code_actions')
  const failed = await failureTool.execute({ path: 'src/a.fake', line: 1, character: 2 }, makeExec())
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.failure, { code: 'unsupported', message: 'no code action provider' })
  assert.match(failureTool.output.render({ path: 'src/a.fake', line: 1, character: 2 }, failed)[0].text, /Code actions failed for src\/a\.fake:1:2: no code action provider/)
})

test('summarizeCodeActions drops non-objects and keeps only documented summary fields', () => {
  assert.deepEqual(summarizeCodeActions(undefined), [])
  assert.deepEqual(
    summarizeCodeActions([
      null,
      { title: 42 },
      { title: 'A', kind: 'refactor', isPreferred: 'yes', edit: {}, command: {}, data: { x: 1 }, providerId: 'pack#x' },
    ]),
    [{ title: 'A', kind: 'refactor', isPreferred: false, hasEdit: true, hasCommand: true, providerId: 'pack#x' }],
  )
})

// ───────────────────────────── ide_language_services ─────────────────────────────

test('ide_language_services lists servers and optionally merges bounded per-server logs', async () => {
  const servers = [
    { providerId: 'pack#ls', root: ROOT, languageId: 'fake', state: 'ready', healthy: true, pid: 4242 },
    {
      providerId: 'pack#ls',
      root: ROOT,
      state: 'failed',
      healthy: false,
      message: 'spawn failed\nsecond line',
      code: 'provider-failed',
    },
    { providerId: 'pack#py', root: ROOT, state: 'stopped', healthy: false },
  ]
  const logLines = Array.from({ length: 100 }, (_, index) => `log line ${String(index)}`)
  const { calls, tools } = setup({
    listServers: () => ({ ok: true, servers }),
    serverLogs: (input) => ({
      ok: true,
      providerId: input.providerId,
      root: input.root,
      lines: input.providerId === 'pack#ls' ? logLines : ['py one', 'py two'],
    }),
  })
  const tool = tools.get('ide_language_services')

  // 不带日志：只调 listServers（当前会话根 + sessionId）
  const listed = await tool.execute({}, makeExec())
  assert.deepEqual(calls.at(-1), { method: 'listServers', input: { root: ROOT, sessionId: SESSION } })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.servers, servers)
  assert.equal('logs' in listed, false)
  assert.equal(calls.some((call) => call.method === 'serverLogs'), false)
  const listedText = tool.output.render({}, listed)[0].text
  assert.match(listedText, /Language services: 3 row\(s\)/)
  assert.match(listedText, /pack#ls {2}ready {2}healthy {2}root=\/workspace\/proj {2}language=fake {2}pid=4242/)
  assert.match(listedText, /pack#ls {2}failed {2}unhealthy.*message=spawn failed second line/)
  assert.match(listedText, /pack#py {2}stopped {2}unhealthy/)

  // includeLogs + logsLines：按 providerId+root 去重，取末尾 N 行
  calls.length = 0
  const withLogs = await tool.execute({ includeLogs: true, logsLines: 3 }, makeExec())
  assert.equal(withLogs.ok, true)
  assert.equal(withLogs.logs.length, 2)
  assert.deepEqual(
    calls.filter((call) => call.method === 'serverLogs').map((call) => call.input),
    [
      { providerId: 'pack#ls', root: ROOT, sessionId: SESSION },
      { providerId: 'pack#py', root: ROOT, sessionId: SESSION },
    ],
  )
  assert.deepEqual(withLogs.logs[0], {
    providerId: 'pack#ls',
    root: ROOT,
    ok: true,
    lines: logLines.slice(-3),
  })
  assert.deepEqual(withLogs.logs[1], {
    providerId: 'pack#py',
    root: ROOT,
    ok: true,
    lines: ['py one', 'py two'],
  })
  const logsText = tool.output.render({ includeLogs: true, logsLines: 3 }, withLogs)[0].text
  assert.match(logsText, /Logs for pack#ls \(root \/workspace\/proj\): 3 line\(s\), oldest to newest/)
  assert.match(logsText, / {2}log line 99/)
  assert.match(logsText, /Logs for pack#py/)

  // 默认 40 行；上限 200 行；下限 1 行
  const defaultLogs = await tool.execute({ includeLogs: true }, makeExec())
  assert.equal(defaultLogs.logs[0].lines.length, DEFAULT_SERVICE_LOG_LINES)
  assert.deepEqual(defaultLogs.logs[0].lines[0], 'log line 60')
  const clampedMax = await tool.execute({ includeLogs: true, logsLines: 500 }, makeExec())
  assert.ok(MAX_SERVICE_LOG_LINES >= DEFAULT_SERVICE_LOG_LINES)
  assert.equal(clampedMax.logs[0].lines.length, Math.min(100, MAX_SERVICE_LOG_LINES))
  const clampedMin = await tool.execute({ includeLogs: true, logsLines: 0 }, makeExec())
  assert.deepEqual(clampedMin.logs[0].lines, ['log line 99'])

  // 日志读取失败：单个 server 的失败写入 logs 并渲染为 unavailable
  const { tools: failLogTools } = setup({
    listServers: () => ({ ok: true, servers: [{ providerId: 'pack#ls', root: ROOT, state: 'failed', healthy: false }] }),
    serverLogs: () => ({ ok: false, message: 'logs unavailable' }),
  })
  const failLogTool = failLogTools.get('ide_language_services')
  const failedLogs = await failLogTool.execute({ includeLogs: true }, makeExec())
  assert.equal(failedLogs.ok, true)
  assert.deepEqual(failedLogs.logs, [
    { providerId: 'pack#ls', root: ROOT, ok: false, lines: [], message: 'logs unavailable' },
  ])
  assert.match(
    failLogTool.output.render({ includeLogs: true }, failedLogs)[0].text,
    /Logs for pack#ls \(root \/workspace\/proj\): unavailable — logs unavailable/,
  )

  // 列表失败
  const { tools: failureTools } = setup({
    listServers: () => ({ ok: false, message: 'language platform is not available in this host' }),
  })
  const failureTool = failureTools.get('ide_language_services')
  const failed = await failureTool.execute({}, makeExec())
  assert.deepEqual(failed, {
    ok: false,
    servers: [],
    message: 'language platform is not available in this host',
  })
  assert.match(
    failureTool.output.render({}, failed)[0].text,
    /Cannot list language services: language platform is not available in this host/,
  )
})

// ───────────────────────────── ide_language_service_action ─────────────────────────────

test('ide_language_service_action forwards action/providerId/root/sessionId and reports success or failure', async () => {
  const { calls, tools } = setup()
  const tool = tools.get('ide_language_service_action')

  const started = await tool.execute({ action: 'start', providerId: 'pack#ls' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'serverAction',
    input: { action: 'start', providerId: 'pack#ls', root: ROOT, sessionId: SESSION },
  })
  assert.deepEqual(started, { ok: true, action: 'start', providerId: 'pack#ls' })
  assert.match(
    tool.output.render({ action: 'start', providerId: 'pack#ls' }, started)[0].text,
    /Started language service "pack#ls"\. Use ide_language_services/,
  )

  const restarted = await tool.execute({ action: 'restart', providerId: 'pack#ls' }, makeExec())
  assert.deepEqual(calls.at(-1), {
    method: 'serverAction',
    input: { action: 'restart', providerId: 'pack#ls', root: ROOT, sessionId: SESSION },
  })
  assert.deepEqual(restarted, { ok: true, action: 'restart', providerId: 'pack#ls' })
  const restartedText = tool.output.render({ action: 'restart', providerId: 'pack#ls' }, restarted)[0].text
  assert.match(restartedText, /Restarted language service "pack#ls"\. Use ide_language_services/)

  const stopped = await tool.execute({ action: 'stop', providerId: 'pack#ls' }, makeExec())
  assert.deepEqual(stopped, { ok: true, action: 'stop', providerId: 'pack#ls' })
  assert.match(tool.output.render({ action: 'stop', providerId: 'pack#ls' }, stopped)[0].text, /Stopped language service/)

  const disabled = await tool.execute({ action: 'disable-project', providerId: 'pack#ls' }, makeExec())
  assert.deepEqual(disabled, { ok: true, action: 'disable-project', providerId: 'pack#ls' })
  assert.match(
    tool.output.render({ action: 'disable-project', providerId: 'pack#ls' }, disabled)[0].text,
    /Disabled for this workspace project language service/,
  )
  const enabled = await tool.execute({ action: 'enable-project', providerId: 'pack#ls' }, makeExec())
  assert.equal(enabled.ok, true)
  assert.match(
    tool.output.render({ action: 'enable-project', providerId: 'pack#ls' }, enabled)[0].text,
    /Enabled for this workspace project language service/,
  )

  // 服务失败：可读错误，不伪造成功
  const { calls: failureCalls, tools: failureTools } = setup({
    serverAction: async () => ({ ok: false, message: 'provider "pack#missing" is not registered' }),
  })
  const failureTool = failureTools.get('ide_language_service_action')
  const failed = await failureTool.execute({ action: 'restart', providerId: 'pack#missing' }, makeExec())
  assert.deepEqual(failed, {
    ok: false,
    action: 'restart',
    providerId: 'pack#missing',
    message: 'provider "pack#missing" is not registered',
  })
  const failedText = failureTool.output.render({ action: 'restart', providerId: 'pack#missing' }, failed)[0].text
  assert.match(failedText, /Could not restart language service "pack#missing": provider "pack#missing" is not registered/)
  assert.equal(failureCalls.length, 1)

  // providerId 空串：不调用服务
  const emptyProvider = await failureTool.execute({ action: 'stop', providerId: '   ' }, makeExec())
  assert.equal(emptyProvider.ok, false)
  assert.match(emptyProvider.message, /providerId must be a non-empty string/)
  assert.equal(failureCalls.length, 1)

  // 枚举校验由真实 defineTool 完成
  await assert.rejects(
    () => tool.execute({ action: 'destroy', providerId: 'pack#ls' }, makeExec()),
    /action/,
  )
})

// ───────────────────────────── 降级 / 卸载 / 插件接线 ─────────────────────────────

test('registerLanguageTools degrades quietly without a tools service and disposes registrations through ctx.effect', () => {
  const { api } = fakeApi()
  assert.doesNotThrow(() => registerLanguageTools({}, api))
  assert.doesNotThrow(() => registerLanguageTools({ get: () => undefined }, api))
  assert.doesNotThrow(() =>
    registerLanguageTools(
      {
        get() {
          throw new Error('tools missing')
        },
      },
      api,
    ),
  )

  // 只有 ctx.get('tools') 的宿主
  const registeredViaGet = []
  registerLanguageTools(
    {
      get(name) {
        return name === 'tools'
          ? {
              register(tool) {
                registeredViaGet.push(tool)
                return () => {}
              },
            }
          : undefined
      },
    },
    api,
  )
  assert.deepEqual(registeredViaGet.map((tool) => tool.name).sort(), TOOL_NAMES)

  // 注册 disposer 随 effect 清理
  const registered = new Map()
  const effects = []
  const cleanups = []
  const ctx = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool)
        return () => registered.delete(tool.name)
      },
    },
    effect(fn, label) {
      effects.push(label)
      const disposer = fn()
      cleanups.push(disposer)
      return disposer
    },
  }
  registerLanguageTools(ctx, api)
  assert.equal(registered.size, 7)
  assert.deepEqual(effects, ['dsh-ide-languages: language agent tools'])
  assert.equal(cleanups.length, 1)
  assert.equal(typeof cleanups[0], 'function')
  cleanups[0]()
  assert.equal(registered.size, 0)
})

test('Cordis apply provides devtoolsLanguageAgent and registers knowledge + 7 language tools', () => {
  const provided = new Map()
  const registered = []
  const tools = {
    register(tool) {
      registered.push(tool)
      return () => {}
    },
  }
  const ctx = {
    get(name) {
      if (name === 'tools') return tools
      return undefined
    },
    effect(fn) {
      return fn()
    },
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
    inject(names, callback) {
      const scope = {
        get: ctx.get,
        tools,
      }
      callback(scope)
    },
  }
  plugin.apply(ctx)
  const service = provided.get('devtoolsLanguageAgent')
  assert.ok(service)
  for (const method of ['languageOf', 'requestFeature', 'diagnostics', 'listServers', 'serverLogs', 'serverAction']) {
    assert.equal(typeof service[method], 'function', `devtoolsLanguageAgent.${method}`)
  }
  assert.ok(provided.has('devtoolsLanguagePlatform'))
  assert.ok(provided.has('devtoolsKnowledge'))
  assert.ok(provided.has('devtoolsRoleGateway'))
  const names = registered.map((tool) => tool.name).sort()
  for (const name of TOOL_NAMES) assert.ok(names.includes(name), `missing ${name}`)
  assert.ok(names.includes('language_knowledge_query'), 'existing knowledge tool must stay registered')
})
