/**
 * Feature Gateway（`LanguagePlatform.requestFeature`）测试。
 *
 * 覆盖：primary / aggregate 分派、校验、激活缓存、失败不换源、超时/取消、响应校验、
 * providerId 盖章与聚合去重、语言服务 handler、日志与状态计数。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HOVER,
  RANGE,
  codeActionsRequest,
  diagnostic,
  formattingRequest,
  hoverRequest,
  makeFeatureDescriptor,
  makeImplementation,
  rangeFormattingRequest,
} from './host-helpers.mjs'

const LIB = '../lib/'
const { LanguagePlatform, MAX_FEATURE_DOCUMENT_BYTES } = await import(`${LIB}host/kernel.js`)

// ───────────────────────────── primary ─────────────────────────────

test('requestFeature dispatches native-semantic primary, builds ctx, logs and tracks status', async () => {
  const platform = new LanguagePlatform({ now: () => 4321 })
  const descriptor = makeFeatureDescriptor({ id: 'pack#ns', features: ['hover'] })
  const calls = []
  let activateCalls = 0
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async handle(feature, version, request, ctx) {
        calls.push({ feature, version, request, ctx })
        ctx.log('info', 'hello')
        ctx.log('warn', 'careful')
        return HOVER
      },
    }),
    hooks: {
      activate() {
        activateCalls += 1
      },
    },
  })
  const request = hoverRequest('src/a.fake')
  const result = await platform.requestFeature({
    root: '/workspace',
    feature: 'hover',
    languageId: 'fake',
    request,
  })
  assert.equal(result.ok, true)
  assert.equal(result.feature, 'hover')
  assert.equal(result.strategy, 'primary')
  assert.deepEqual(result.providers, ['pack#ns'])
  assert.deepEqual(result.value, HOVER)
  assert.equal(result.byProvider, undefined)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].feature, 'hover')
  assert.equal(calls[0].version, 1)
  assert.deepEqual(calls[0].request, request)
  assert.equal(calls[0].ctx.root, '/workspace')
  assert.equal(calls[0].ctx.languageId, 'fake')
  assert.equal(calls[0].ctx.providerId, 'pack#ns')
  assert.equal(calls[0].ctx.signal.aborted, false)
  assert.equal(typeof calls[0].ctx.log, 'function')

  assert.equal(activateCalls, 1)
  let status = platform.providerStatus('pack#ns')
  assert.equal(status.state, 'ready')
  assert.equal(status.requestCount, 1)
  assert.equal(status.lastRequestAt, 4321)
  assert.equal(status.logTail.length, 2)
  assert.ok(status.logTail[0].includes('hello'))
  assert.ok(status.logTail[1].includes('careful'))

  // 第二次请求复用激活结果
  const second = await platform.requestFeature({
    root: '/workspace',
    feature: 'hover',
    languageId: 'fake',
    request,
  })
  assert.equal(second.ok, true)
  assert.equal(activateCalls, 1)
  status = platform.providerStatus('pack#ns')
  assert.equal(status.requestCount, 2)
  assert.equal(status.logTail.length, 4)
})

test('activate runs once for concurrent requests and caches the promise', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#slow-activate', features: ['hover'] })
  let activateCalls = 0
  let handleCalls = 0
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async handle() {
        handleCalls += 1
        return HOVER
      },
    }),
    hooks: {
      async activate() {
        activateCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 20))
      },
    },
  })
  const [first, second] = await Promise.all([
    platform.requestFeature({
      root: '/w',
      feature: 'hover',
      languageId: 'fake',
      request: hoverRequest(),
    }),
    platform.requestFeature({
      root: '/w',
      feature: 'hover',
      languageId: 'fake',
      request: hoverRequest(),
    }),
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(activateCalls, 1)
  assert.equal(handleCalls, 2)
  assert.equal(platform.providerStatus('pack#slow-activate').state, 'ready')
})

test('activate failure marks provider failed with providerId and provider-failed code', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#bad-activate', features: ['hover'] })
  let activateCalls = 0
  let handleCalls = 0
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async handle() {
        handleCalls += 1
        return HOVER
      },
    }),
    hooks: {
      async activate() {
        activateCalls += 1
        await new Promise((resolve) => setTimeout(resolve, 10))
        throw new Error('activate boom')
      },
    },
  })
  const [first, second] = await Promise.all([
    platform.requestFeature({
      root: '/w',
      feature: 'hover',
      languageId: 'fake',
      request: hoverRequest(),
    }),
    platform.requestFeature({
      root: '/w',
      feature: 'hover',
      languageId: 'fake',
      request: hoverRequest(),
    }),
  ])
  for (const result of [first, second]) {
    assert.equal(result.ok, false)
    assert.equal(result.failure.code, 'provider-failed')
    assert.equal(result.failure.domain, 'feature')
    assert.equal(result.failure.providerId, 'pack#bad-activate')
    assert.match(result.failure.message, /activate boom/)
  }
  assert.equal(activateCalls, 1)
  assert.equal(handleCalls, 0)
  const status = platform.providerStatus('pack#bad-activate')
  assert.equal(status.state, 'failed')
  assert.equal(status.healthy, false)
  assert.equal(status.lastError.code, 'provider-failed')
  assert.equal(status.lastError.providerId, 'pack#bad-activate')

  // 失败的 provider 不再进入候选
  const later = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(later.ok, false)
  assert.equal(later.failure.code, 'unsupported')
  assert.equal(handleCalls, 0)
})

test('requestFeature rejects unknown or invalid requests and missing candidates without calling providers', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#ns', features: ['hover'] })
  let handleCalls = 0
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async handle() {
        handleCalls += 1
        return HOVER
      },
    }),
  })

  const unknown = await platform.requestFeature({
    root: '/w',
    feature: 'nope',
    languageId: 'fake',
    request: {},
  })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.failure.code, 'invalid-request')
  assert.equal(unknown.failure.domain, 'feature')

  const wrongVersion = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    version: 2,
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(wrongVersion.ok, false)
  assert.equal(wrongVersion.failure.code, 'invalid-request')

  const badRequest = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: {},
  })
  assert.equal(badRequest.ok, false)
  assert.equal(badRequest.failure.code, 'invalid-request')
  assert.equal(handleCalls, 0)

  const otherLanguage = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'other',
    request: hoverRequest(),
  })
  assert.equal(otherLanguage.ok, false)
  assert.equal(otherLanguage.failure.code, 'unsupported')
  assert.equal(otherLanguage.failure.providerId, undefined)
  assert.equal(handleCalls, 0)
  assert.equal(platform.providerStatus('pack#ns').requestCount, 0)
  assert.equal(platform.providerStatus('pack#ns').state, 'registered')
})

test('primary failure is not silently retried on another provider', async () => {
  const platform = new LanguagePlatform({ now: () => 10 })
  const firstDescriptor = makeFeatureDescriptor({ id: 'pack#first', features: ['hover'], priority: 10 })
  const secondDescriptor = makeFeatureDescriptor({ id: 'pack#second', features: ['hover'], priority: 0 })
  let secondCalls = 0
  platform.registerProvider({
    descriptor: firstDescriptor,
    implementation: makeImplementation(firstDescriptor, {
      async handle() {
        throw new Error('provider boom')
      },
    }),
  })
  platform.registerProvider({
    descriptor: secondDescriptor,
    implementation: makeImplementation(secondDescriptor, {
      async handle() {
        secondCalls += 1
        return HOVER
      },
    }),
  })
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'provider-failed')
  assert.equal(result.failure.providerId, 'pack#first')
  assert.equal(result.failure.message, 'provider boom')
  assert.equal(secondCalls, 0)

  const firstStatus = platform.providerStatus('pack#first')
  assert.equal(firstStatus.requestCount, 1)
  assert.equal(firstStatus.lastRequestAt, 10)
  assert.equal(firstStatus.lastError.code, 'provider-failed')
  assert.equal(platform.providerStatus('pack#second').requestCount, 0)
})

test('invalid provider responses become invalid-response and do not fall back', async () => {
  const platform = new LanguagePlatform()
  const bad = makeFeatureDescriptor({ id: 'pack#bad', features: ['hover'], priority: 10 })
  const good = makeFeatureDescriptor({ id: 'pack#good', features: ['hover'], priority: 0 })
  let secondCalls = 0
  platform.registerProvider({
    descriptor: bad,
    implementation: makeImplementation(bad, {
      async handle() {
        return { contents: { kind: 'plaintext' } }
      },
    }),
  })
  platform.registerProvider({
    descriptor: good,
    implementation: makeImplementation(good, {
      async handle() {
        secondCalls += 1
        return HOVER
      },
    }),
  })
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'invalid-response')
  assert.equal(result.failure.providerId, 'pack#bad')
  assert.equal(secondCalls, 0)
  assert.equal(platform.providerStatus('pack#bad').lastError.code, 'invalid-response')
})

// ─────────────────────────── formatter / linter ───────────────────────────

test('formatter dispatches formatting and rangeFormatting; missing rangeFormat is unsupported', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({
    id: 'pack#fmt',
    role: 'formatter',
    features: ['formatting', 'rangeFormatting'],
  })
  const edits = [{ range: RANGE, newText: 'formatted' }]
  const rangeEdits = [{ range: RANGE, newText: 'range-formatted' }]
  const calls = []
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async format(request, ctx) {
        calls.push({ kind: 'format', request, providerId: ctx.providerId })
        return edits
      },
      async rangeFormat(request, ctx) {
        calls.push({ kind: 'rangeFormat', request, providerId: ctx.providerId })
        return rangeEdits
      },
    }),
  })
  const formatting = await platform.requestFeature({
    root: '/w',
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest(),
  })
  assert.equal(formatting.ok, true)
  assert.deepEqual(formatting.value, edits)
  const range = await platform.requestFeature({
    root: '/w',
    feature: 'rangeFormatting',
    languageId: 'fake',
    request: rangeFormattingRequest(),
  })
  assert.equal(range.ok, true)
  assert.deepEqual(range.value, rangeEdits)
  assert.deepEqual(calls.map((call) => call.kind), ['format', 'rangeFormat'])
  assert.equal(calls[0].providerId, 'pack#fmt')
  assert.equal(platform.providerStatus('pack#fmt').requestCount, 2)

  // 声明了 rangeFormatting 却没有实现 rangeFormat → unsupported（带 providerId）
  const p2 = new LanguagePlatform()
  const d2 = makeFeatureDescriptor({
    id: 'pack#fmt-only',
    role: 'formatter',
    features: ['formatting', 'rangeFormatting'],
  })
  let formatCalls = 0
  p2.registerProvider({
    descriptor: d2,
    implementation: makeImplementation(d2, {
      async format() {
        formatCalls += 1
        return edits
      },
    }),
  })
  const missing = await p2.requestFeature({
    root: '/w',
    feature: 'rangeFormatting',
    languageId: 'fake',
    request: rangeFormattingRequest(),
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.code, 'unsupported')
  assert.equal(missing.failure.providerId, 'pack#fmt-only')
  assert.equal(formatCalls, 0)
  assert.equal(p2.providerStatus('pack#fmt-only').lastError.code, 'unsupported')
})

test('linter dispatches diagnostics and codeActions; missing codeActions is unsupported', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({
    id: 'pack#lint',
    role: 'linter',
    features: ['diagnostics', 'codeActions'],
  })
  const diag = diagnostic('lint problem')
  const actions = [{ title: 'Fix it' }]
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async lint(request, ctx) {
        assert.equal(request.uri, 'a.fake')
        assert.equal(ctx.providerId, 'pack#lint')
        return [diag]
      },
      async codeActions(request, ctx) {
        assert.equal(request.uri, 'a.fake')
        assert.equal(ctx.providerId, 'pack#lint')
        return actions
      },
    }),
  })
  const diagnostics = await platform.requestFeature({
    root: '/w',
    feature: 'diagnostics',
    languageId: 'fake',
    request: { uri: 'a.fake' },
  })
  assert.equal(diagnostics.ok, true)
  assert.equal(diagnostics.strategy, 'aggregate')
  assert.deepEqual(diagnostics.providers, ['pack#lint'])
  assert.equal(diagnostics.value.length, 1)
  assert.equal(diagnostics.value[0].providerId, 'pack#lint')
  assert.equal(diagnostics.value[0].message, 'lint problem')
  assert.equal(diagnostics.byProvider.length, 1)
  assert.equal(diagnostics.byProvider[0].providerId, 'pack#lint')
  assert.equal(diagnostics.byProvider[0].value[0].providerId, 'pack#lint')

  const actionResult = await platform.requestFeature({
    root: '/w',
    feature: 'codeActions',
    languageId: 'fake',
    request: codeActionsRequest(),
  })
  assert.equal(actionResult.ok, true)
  assert.equal(actionResult.value.length, 1)
  assert.equal(actionResult.value[0].title, 'Fix it')
  assert.equal(actionResult.value[0].providerId, 'pack#lint')

  const p2 = new LanguagePlatform()
  const d2 = makeFeatureDescriptor({
    id: 'pack#lint-only',
    role: 'linter',
    features: ['diagnostics', 'codeActions'],
  })
  p2.registerProvider({
    descriptor: d2,
    implementation: makeImplementation(d2, { async lint() { return [] } }),
  })
  const missing = await p2.requestFeature({
    root: '/w',
    feature: 'codeActions',
    languageId: 'fake',
    request: codeActionsRequest(),
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.code, 'unsupported')
  assert.equal(missing.failure.providerId, 'pack#lint-only')
})

// ─────────────────────────── language-server handler ───────────────────────────

test('language-server requests go through the injected handler and reject when absent', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({
    id: 'pack#ls',
    role: 'language-server',
    features: ['hover'],
  })
  let resolveServerCalls = 0
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async resolveServer() {
        resolveServerCalls += 1
        return { command: 'fake-lsp' }
      },
    }),
  })
  const without = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(without.ok, false)
  assert.equal(without.failure.code, 'unsupported')
  assert.equal(without.failure.providerId, 'pack#ls')
  assert.equal(resolveServerCalls, 0)

  const handlerCalls = []
  platform.setLanguageServerHandler({
    async request(provider, feature, version, request, ctx) {
      handlerCalls.push({ provider, feature, version, request, ctx })
      return HOVER
    },
  })
  const withHandler = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(withHandler.ok, true)
  assert.deepEqual(withHandler.value, HOVER)
  assert.equal(handlerCalls.length, 1)
  assert.equal(handlerCalls[0].provider.id, 'pack#ls')
  assert.equal(handlerCalls[0].feature, 'hover')
  assert.equal(handlerCalls[0].version, 1)
  assert.equal(handlerCalls[0].ctx.providerId, 'pack#ls')
  assert.equal(handlerCalls[0].ctx.signal.aborted, false)
  assert.equal(platform.providerStatus('pack#ls').state, 'ready')

  // 构造参数注入的 handler 同样生效；响应仍经过校验
  const p2 = new LanguagePlatform({
    languageServerHandler: {
      async request() {
        return { contents: {} }
      },
    },
  })
  const d2 = makeFeatureDescriptor({ id: 'pack#ls2', role: 'language-server', features: ['hover'] })
  p2.registerProvider({
    descriptor: d2,
    implementation: makeImplementation(d2, { async resolveServer() { return undefined } }),
  })
  const invalid = await p2.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.failure.code, 'invalid-response')
  assert.equal(invalid.failure.providerId, 'pack#ls2')
  assert.equal(p2.providerStatus('pack#ls2').state, 'ready')

  platform.setLanguageServerHandler(undefined)
  const afterRemove = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
  })
  assert.equal(afterRemove.ok, false)
  assert.equal(afterRemove.failure.code, 'unsupported')
  assert.equal(afterRemove.failure.providerId, 'pack#ls')
})

test('Feature document overlay: validated at the gateway, forwarded only to language-server handlers', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({
    id: 'pack#ls',
    role: 'language-server',
    features: ['hover', 'workspaceSymbols'],
  })
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, { async resolveServer() { return undefined } }),
  })
  const handlerCalls = []
  platform.setLanguageServerHandler({
    async request(provider, feature, version, request, ctx, document) {
      handlerCalls.push({ provider, feature, version, request, ctx, document })
      return feature === 'hover' ? HOVER : []
    },
  })
  const root = '/w'
  const withDocument = async (extra) =>
    await platform.requestFeature({
      root,
      feature: 'hover',
      languageId: 'fake',
      request: hoverRequest('src/a.fake'),
      ...extra,
    })

  // 合法的 document 按原样交给 language-server handler（第六个参数）。
  const document = { uri: 'src/a.fake', text: 'unsaved overlay\n', version: 7 }
  const accepted = await withDocument({ document })
  assert.equal(accepted.ok, true)
  assert.equal(handlerCalls.length, 1)
  assert.deepEqual(handlerCalls[0].document, document)
  assert.equal(handlerCalls[0].ctx.providerId, 'pack#ls')
  // 没有 document 时保持旧签名（undefined），不伪造空内容。
  const plain = await withDocument({})
  assert.equal(plain.ok, true)
  assert.equal(handlerCalls.length, 2)
  assert.equal(handlerCalls[1].document, undefined)

  // 不匹配 / 超限 / 非法版本 / 非文档请求都返回 invalid-request，且不调用 handler。
  const reject = async (extra, feature = 'hover', request = hoverRequest('src/a.fake')) => {
    const result = await platform.requestFeature({ root, feature, languageId: 'fake', request, ...extra })
    assert.equal(result.ok, false)
    assert.equal(result.failure.code, 'invalid-request')
    return result
  }
  await reject({ document: { uri: 'other.fake', text: 'x' } })
  await reject({ document: { uri: 'src/a.fake', text: 'x'.repeat(MAX_FEATURE_DOCUMENT_BYTES + 1) } })
  await reject({ document: { uri: 'src/a.fake', text: 'x', version: 1.5 } })
  await reject({ document: { uri: 'src/a.fake', text: 'x', version: -1 } })
  await reject({ document: { uri: 'src/a.fake', text: 42 } })
  await reject({ document: null })
  await reject(
    { document: { uri: 'src/a.fake', text: 'x' } },
    'workspaceSymbols',
    { query: 'Sym' },
  )
  assert.equal(handlerCalls.length, 2, 'invalid overlay 不得触达 language-server handler')
  // 刚好到上限的文本是合法的（按 UTF-8 字节计）。
  const atLimit = await withDocument({ document: { uri: 'src/a.fake', text: 'x'.repeat(MAX_FEATURE_DOCUMENT_BYTES) } })
  assert.equal(atLimit.ok, true)
  assert.equal(handlerCalls.length, 3)
})

// ─────────────────────────── aggregate ───────────────────────────

test('aggregate diagnostics runs all candidates in order, stamps providerId and dedupes within provider', async () => {
  const platform = new LanguagePlatform()
  const order = []
  const first = diagnostic('first')
  const shared = diagnostic('shared')
  const second = diagnostic('second')
  const l1 = makeFeatureDescriptor({ id: 'pack#l1', role: 'linter', features: ['diagnostics'], priority: 10 })
  const l2 = makeFeatureDescriptor({ id: 'pack#l2', role: 'linter', features: ['diagnostics'], priority: 0 })
  platform.registerProvider({
    descriptor: l1,
    implementation: makeImplementation(l1, {
      async lint() {
        order.push('l1')
        return [first, first, shared]
      },
    }),
  })
  platform.registerProvider({
    descriptor: l2,
    implementation: makeImplementation(l2, {
      async lint() {
        order.push('l2')
        return [shared, second]
      },
    }),
  })
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'diagnostics',
    languageId: 'fake',
    request: { uri: 'a.fake' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.strategy, 'aggregate')
  assert.deepEqual(result.providers, ['pack#l1', 'pack#l2'])
  assert.deepEqual(order, ['l1', 'l2'])
  assert.equal(result.value.length, 4)
  assert.deepEqual(
    result.value.map((item) => [item.message, item.providerId]),
    [
      ['first', 'pack#l1'],
      ['shared', 'pack#l1'],
      ['shared', 'pack#l2'],
      ['second', 'pack#l2'],
    ],
  )
  assert.equal(result.byProvider.length, 2)
  assert.equal(result.byProvider[0].providerId, 'pack#l1')
  assert.equal(result.byProvider[0].value.length, 3)
  assert.ok(result.byProvider[0].value.every((item) => item.providerId === 'pack#l1'))
  assert.equal(result.byProvider[1].providerId, 'pack#l2')
  assert.equal(result.byProvider[1].value.length, 2)
  assert.ok(result.byProvider[1].value.every((item) => item.providerId === 'pack#l2'))
  assert.equal(platform.providerStatus('pack#l1').requestCount, 1)
  assert.equal(platform.providerStatus('pack#l2').requestCount, 1)
})

test('aggregate codeActions merges and dedupes per provider with stamped providerId', async () => {
  const platform = new LanguagePlatform()
  const ns = makeFeatureDescriptor({ id: 'pack#ns', features: ['codeActions'], priority: 10 })
  const lint = makeFeatureDescriptor({ id: 'pack#lint', role: 'linter', features: ['codeActions'], priority: 0 })
  platform.registerProvider({
    descriptor: ns,
    implementation: makeImplementation(ns, {
      async handle(feature) {
        assert.equal(feature, 'codeActions')
        return [{ title: 'Same' }, { title: 'Same' }, { title: 'Native' }]
      },
    }),
  })
  platform.registerProvider({
    descriptor: lint,
    implementation: makeImplementation(lint, {
      async lint() {
        return []
      },
      async codeActions() {
        return [{ title: 'Same' }, { title: 'Lint' }]
      },
    }),
  })
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'codeActions',
    languageId: 'fake',
    request: codeActionsRequest(),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.providers, ['pack#ns', 'pack#lint'])
  assert.deepEqual(
    result.value.map((action) => [action.title, action.providerId]),
    [
      ['Same', 'pack#ns'],
      ['Native', 'pack#ns'],
      ['Same', 'pack#lint'],
      ['Lint', 'pack#lint'],
    ],
  )
  assert.equal(result.byProvider[0].value.length, 3)
  assert.equal(result.byProvider[1].value.length, 2)
})

test('aggregate failure stops and surfaces the failing provider without fallback', async () => {
  const platform = new LanguagePlatform()
  const calls = []
  const l1 = makeFeatureDescriptor({ id: 'pack#l1', role: 'linter', features: ['diagnostics'], priority: 10 })
  const l2 = makeFeatureDescriptor({ id: 'pack#l2', role: 'linter', features: ['diagnostics'], priority: 0 })
  const l3 = makeFeatureDescriptor({ id: 'pack#l3', role: 'linter', features: ['diagnostics'], priority: -10 })
  platform.registerProvider({
    descriptor: l1,
    implementation: makeImplementation(l1, {
      async lint() {
        calls.push('l1')
        return [diagnostic('ok')]
      },
    }),
  })
  platform.registerProvider({
    descriptor: l2,
    implementation: makeImplementation(l2, {
      async lint() {
        calls.push('l2')
        throw new Error('lint boom')
      },
    }),
  })
  platform.registerProvider({
    descriptor: l3,
    implementation: makeImplementation(l3, {
      async lint() {
        calls.push('l3')
        return []
      },
    }),
  })
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'diagnostics',
    languageId: 'fake',
    request: { uri: 'a.fake' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'provider-failed')
  assert.equal(result.failure.providerId, 'pack#l2')
  assert.equal(result.failure.message, 'lint boom')
  assert.deepEqual(calls, ['l1', 'l2'])
  assert.equal(platform.providerStatus('pack#l1').requestCount, 1)
  assert.equal(platform.providerStatus('pack#l2').requestCount, 1)
  assert.equal(platform.providerStatus('pack#l3').requestCount, 0)
  assert.equal(platform.providerStatus('pack#l2').lastError.code, 'provider-failed')
})

test('aggregate invalid response on a later provider is returned instead of a partial merge', async () => {
  const platform = new LanguagePlatform()
  const l1 = makeFeatureDescriptor({ id: 'pack#l1', role: 'linter', features: ['diagnostics'], priority: 10 })
  const l2 = makeFeatureDescriptor({ id: 'pack#l2', role: 'linter', features: ['diagnostics'], priority: 0 })
  platform.registerProvider({
    descriptor: l1,
    implementation: makeImplementation(l1, { async lint() { return [diagnostic('ok')] } }),
  })
  platform.registerProvider({
    descriptor: l2,
    implementation: makeImplementation(l2, { async lint() { return { not: 'an array' } } }),
  })
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'diagnostics',
    languageId: 'fake',
    request: { uri: 'a.fake' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'invalid-response')
  assert.equal(result.failure.providerId, 'pack#l2')
})

// ─────────────────────────── timeout / cancel ───────────────────────────

test('timeout aborts the provider signal and returns timeout with providerId', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#hung', features: ['hover'] })
  let aborted = false
  let signalSeen
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      handle(feature, version, request, ctx) {
        signalSeen = ctx.signal
        return new Promise((resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('aborted by host'))
          })
        })
      },
    }),
  })
  const started = Date.now()
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
    timeoutMs: 25,
  })
  assert.ok(Date.now() - started < 2000)
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'timeout')
  assert.equal(result.failure.providerId, 'pack#hung')
  assert.equal(signalSeen.aborted, true)
  assert.equal(aborted, true)
  const status = platform.providerStatus('pack#hung')
  assert.equal(status.requestCount, 1)
  assert.equal(status.lastError.code, 'timeout')
  assert.equal(status.state, 'ready')
})

test('timeout still settles when the provider ignores the abort signal', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#ignore-abort', features: ['hover'] })
  let signalSeen
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      handle(feature, version, request, ctx) {
        signalSeen = ctx.signal
        return new Promise(() => {})
      },
    }),
  })
  const started = Date.now()
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
    timeoutMs: 20,
  })
  assert.ok(Date.now() - started < 2000)
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'timeout')
  assert.equal(result.failure.providerId, 'pack#ignore-abort')
  assert.equal(signalSeen.aborted, true)
})

test('external abort cancels the request and aborts the provider signal', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#cancel', features: ['hover'] })
  let aborted = false
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      handle(feature, version, request, ctx) {
        return new Promise((resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('cancelled'))
          })
        })
      },
    }),
  })
  const controller = new AbortController()
  const pending = platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
    signal: controller.signal,
    timeoutMs: 2000,
  })
  setTimeout(() => controller.abort(), 15)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'cancelled')
  assert.equal(result.failure.providerId, 'pack#cancel')
  assert.equal(aborted, true)
  assert.equal(platform.providerStatus('pack#cancel').lastError.code, 'cancelled')
})

test('a signal already aborted before the request returns cancelled without activating or calling the provider', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#pre-aborted', features: ['hover'] })
  let activateCalls = 0
  let handleCalls = 0
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async handle() {
        handleCalls += 1
        return HOVER
      },
    }),
    hooks: {
      activate() {
        activateCalls += 1
      },
    },
  })
  const controller = new AbortController()
  controller.abort()
  const result = await platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
    signal: controller.signal,
  })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'cancelled')
  assert.equal(result.failure.providerId, 'pack#pre-aborted')
  assert.equal(activateCalls, 0)
  assert.equal(handleCalls, 0)
  assert.equal(platform.providerStatus('pack#pre-aborted').state, 'registered')
  assert.equal(platform.providerStatus('pack#pre-aborted').requestCount, 1)
})

test('external cancellation also settles when the provider ignores the signal', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#ignore-cancel', features: ['hover'] })
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      handle() {
        return new Promise(() => {})
      },
    }),
  })
  const controller = new AbortController()
  const pending = platform.requestFeature({
    root: '/w',
    feature: 'hover',
    languageId: 'fake',
    request: hoverRequest(),
    signal: controller.signal,
    timeoutMs: 2000,
  })
  setTimeout(() => controller.abort(), 10)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'cancelled')
  assert.equal(result.failure.providerId, 'pack#ignore-cancel')
})

test('enabled=false in provider settings skips the feature provider per root instead of failing at startup', async () => {
  const platform = new LanguagePlatform()
  const descriptor = makeFeatureDescriptor({ id: 'pack#gated', features: ['hover'] })
  let calls = 0
  platform.registerProvider({
    descriptor,
    implementation: makeImplementation(descriptor, {
      async handle() {
        calls += 1
        return HOVER
      },
    }),
    settingsSchema: {
      type: 'object',
      properties: { enabled: { type: 'boolean', default: true } },
      additionalProperties: false,
    },
  })
  const request = hoverRequest()
  const ask = (root) =>
    platform.requestFeature({ root, feature: 'hover', languageId: 'fake', request })

  // 项目层禁用只影响该 root；另一个 root 正常调用。
  platform.setSettings(descriptor.id, 'project', { enabled: false }, '/root-a')
  const disabled = await ask('/root-a')
  assert.equal(disabled.ok, false)
  assert.equal(disabled.failure.code, 'unsupported', '禁用的 provider 不进入候选，不产生 not-installed')
  assert.equal(calls, 0)
  const enabled = await ask('/root-b')
  assert.equal(enabled.ok, true)
  assert.deepEqual(enabled.providers, [descriptor.id])
  assert.equal(calls, 1)

  // 全局关闭对所有 root 生效；项目层显式 true 可覆盖全局 false。
  platform.setSettings(descriptor.id, 'global', { enabled: false })
  const globallyDisabled = await ask('/root-b')
  assert.equal(globallyDisabled.ok, false)
  assert.equal(globallyDisabled.failure.code, 'unsupported')
  platform.setSettings(descriptor.id, 'project', { enabled: true }, '/root-b')
  const projectEnabled = await ask('/root-b')
  assert.equal(projectEnabled.ok, true)
  assert.equal(calls, 2)

  // 无 root 的公开解析 API 保持旧口径（root 未给出时不按设置里的 enabled 过滤）。
  assert.deepEqual(platform.resolveFeatureProviders('hover', 1, 'fake'), [descriptor.id])
})
