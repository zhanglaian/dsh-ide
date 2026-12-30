/**
 * Language Platform v2 —— Fake Provider Harness 端到端测试（W1）。
 *
 * 依赖 lead 统一编译后的 `../lib/host/kernel.js` 与 `../lib/testing/index.js`。
 * 覆盖：11 个角色注册与 manifest 对账、角色/Feature 解析、全部 feature 的
 * requestFeature（native-semantic / formatter / linter / language-server handler）、
 * diagnostics 与 codeActions 聚合去重、权限端口、非法 manifest、健康收窄、dispose。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEBUG_ADAPTER_CAPABILITIES,
  FEATURE_IDS,
  PROVIDER_ROLES,
  ROLE_CAPABILITIES,
  editorContributionProblem,
  languageDescriptorProblem,
  providerDescriptorProblem,
  providerMatchesManifest,
  reconcileEditorManifest,
  reconcileHostManifest,
  validateFeatureRequest,
  validateFeatureResponse,
  validateManifest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { LanguagePlatform } from '../lib/host/kernel.js'
import {
  createFakeEditorContribution,
  createFakeLanguage,
  createFakeManifest,
  createFakeProviders,
  installFakePack,
} from '../lib/testing/index.js'

const ROOT = '/workspace'
const PACK = 'fake-pack'
const LANG = 'fake'
const signal = new AbortController().signal
const zeroRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }

/** 最小假端口：函数占位，测试里不会真正调用。 */
function fakePorts() {
  return {
    execution: {
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0 }),
      start: async () => {
        throw new Error('fake execution.start should not be called')
      },
    },
    workspace: {
      list: async () => [],
      readFile: async () => undefined,
      exists: async () => false,
      search: async () => [],
    },
    external: {
      readFile: async () => undefined,
      list: async () => [],
    },
    network: {
      fetch: async () => ({ status: 200, body: '' }),
    },
  }
}

function makePlatform(options = {}) {
  return new LanguagePlatform({ ports: fakePorts(), ...options })
}

function ctxFor(providerId, extra = {}) {
  return { root: ROOT, languageId: LANG, providerId, signal, log: () => {}, ...extra }
}

/** 每个 feature 的合法请求（与 shared validateFeatureRequest 对齐）。 */
function validRequest(feature) {
  const position = { line: 0, character: 0 }
  const options = { tabSize: 2, insertSpaces: true }
  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'hover':
    case 'documentHighlight':
      return { uri: 'a.fake', position }
    case 'references':
      return { uri: 'a.fake', position, context: { includeDeclaration: true } }
    case 'completion':
      return { uri: 'a.fake', position, context: { triggerKind: 'invoked' } }
    case 'signatureHelp':
      return { uri: 'a.fake', position, context: { triggerKind: 'invoked' } }
    case 'rename':
      return { uri: 'a.fake', position, newName: 'fakeName' }
    case 'documentSymbols':
    case 'foldingRange':
    case 'semanticTokens':
      return { uri: 'a.fake' }
    case 'workspaceSymbols':
      return { query: 'fake' }
    case 'formatting':
      return { uri: 'a.fake', options }
    case 'rangeFormatting':
      return { uri: 'a.fake', range: zeroRange, options }
    case 'codeActions':
      return { uri: 'a.fake', range: zeroRange, context: { diagnostics: [] } }
    case 'diagnostics':
      return { uri: 'a.fake' }
    case 'selectionRange':
      return { uri: 'a.fake', positions: [position] }
    case 'inlayHints':
      return { uri: 'a.fake', range: zeroRange }
    case 'callHierarchyPrepare':
    case 'typeHierarchyPrepare':
      return { uri: 'a.fake', position }
    case 'callHierarchyIncomingCalls':
    case 'callHierarchyOutgoingCalls':
    case 'typeHierarchySupertypes':
    case 'typeHierarchySubtypes':
      return {
        item: {
          name: 'fakeTarget',
          kind: 'function',
          uri: 'a.fake',
          range: zeroRange,
          selectionRange: zeroRange,
          data: { id: 'fake-target-1' },
        },
      }
    default:
      throw new Error(`no fake request for ${feature}`)
  }
}

/** 每个 feature 的合法响应（测试侧 language-server handler 用）。 */
function validResponse(feature) {
  switch (feature) {
    case 'definition':
    case 'declaration':
    case 'typeDefinition':
    case 'implementation':
    case 'references':
      return []
    case 'hover':
      return { contents: { kind: 'plaintext', value: 'fake lsp hover' } }
    case 'completion':
      return { isIncomplete: false, items: [] }
    case 'documentSymbols':
    case 'workspaceSymbols':
    case 'documentHighlight':
    case 'foldingRange':
    case 'selectionRange':
    case 'inlayHints':
    case 'callHierarchyPrepare':
    case 'callHierarchyIncomingCalls':
    case 'callHierarchyOutgoingCalls':
    case 'typeHierarchyPrepare':
    case 'typeHierarchySupertypes':
    case 'typeHierarchySubtypes':
      return []
    case 'signatureHelp':
    case 'rename':
      return null
    case 'formatting':
    case 'rangeFormatting':
      return [{ range: zeroRange, newText: 'fake lsp formatted' }]
    case 'codeActions':
      return [{ title: 'Fake lsp action' }]
    case 'diagnostics':
      return [{ uri: 'a.fake', range: zeroRange, severity: 'warning', code: 'FAKE-LSP', message: 'fake lsp' }]
    case 'semanticTokens':
      return { data: [] }
    default:
      throw new Error(`no fake response for ${feature}`)
  }
}

// ─────────────────────────── 描述符 / manifest ───────────────────────────

test('Fake 语言与 11 个角色 descriptor 全部通过 shared 校验，manifest 与 providers 一一对应', () => {
  const language = createFakeLanguage()
  assert.deepEqual(language, { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } })
  assert.equal(languageDescriptorProblem(language), undefined)
  assert.deepEqual(createFakeLanguage({ id: 'custom', name: 'Custom', extensions: ['.custom'] }), {
    id: 'custom',
    name: 'Custom',
    fileMatch: { extensions: ['.custom'] },
  })

  const providers = createFakeProviders()
  assert.equal(providers.length, 11)
  assert.deepEqual(
    providers.map((entry) => entry.descriptor.role).sort(),
    [...PROVIDER_ROLES].sort(),
  )
  for (const entry of providers) {
    const { descriptor } = entry
    assert.equal(providerDescriptorProblem(descriptor), undefined, descriptor.id)
    assert.equal(descriptor.id, `${PACK}#${descriptor.role}`)
    assert.equal(descriptor.name, `Fake ${descriptor.role}`)
    if (['run', 'build', 'toolchain'].includes(descriptor.role)) {
      assert.equal(descriptor.scope, 'workspace', descriptor.id)
      assert.equal(descriptor.languages, undefined, descriptor.id)
    } else {
      assert.equal(descriptor.scope, 'language', descriptor.id)
      assert.deepEqual(descriptor.languages, [LANG], descriptor.id)
    }
  }

  const manifest = createFakeManifest()
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.minPlatformVersion, '2.0.0')
  assert.equal(manifest.id, PACK)
  assert.deepEqual(manifest.permissions, ['project.read', 'process.exec'])
  assert.deepEqual(manifest.languages, [{ id: LANG, name: 'Fake', extensions: ['.fake'] }])
  assert.deepEqual(manifest.editor, [{ id: 'fake-editor', languageId: LANG }])
  assert.equal(manifest.providers.length, 11)
  const validation = validateManifest(manifest)
  assert.equal(validation.ok, true, JSON.stringify(validation))
  for (const entry of providers) {
    assert.equal(providerMatchesManifest(manifest, entry.descriptor), undefined, entry.descriptor.id)
  }
  const reconciliation = reconcileHostManifest(manifest, {
    languages: [language],
    providers: providers.map((entry) => entry.descriptor),
  })
  assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation))
  assert.equal(reconcileEditorManifest(manifest, [createFakeEditorContribution()]).ok, true)
})

test('createFakeProviders / createFakeManifest 支持自定义 packId 与 languageId', () => {
  const providers = createFakeProviders({ packId: 'other-pack', languageId: 'other-lang' })
  const manifest = createFakeManifest({ packId: 'other-pack', languageId: 'other-lang' })
  assert.equal(providers[0].descriptor.id, 'other-pack#language-server')
  assert.equal(manifest.id, 'other-pack')
  assert.equal(manifest.languages[0].id, 'other-lang')
  assert.equal(manifest.editor[0].id, 'other-lang-editor')
  const language = createFakeLanguage({ id: 'other-lang' })
  assert.equal(
    reconcileHostManifest(manifest, {
      languages: [language],
      providers: providers.map((entry) => entry.descriptor),
    }).ok,
    true,
  )
})

test('createFakeProviders 共享传入的 calls 数组；默认新建', async () => {
  const calls = []
  const providers = createFakeProviders({ calls })
  const formatter = providers.find((entry) => entry.descriptor.role === 'formatter').implementation
  await formatter.format(validRequest('formatting'), ctxFor(`${PACK}#formatter`))
  assert.deepEqual(calls, [{ provider: `${PACK}#formatter`, method: 'formatter.format' }])
})

// ─────────────────────────── 安装 / 对账 / 解析 ───────────────────────────

test('installFakePack 注册全部 11 个角色，reconcile 通过，语言可解析', () => {
  const platform = makePlatform()
  const installed = installFakePack(platform)
  assert.equal(installed.providers.length, 11)
  assert.equal(platform.providers().length, 11)
  assert.equal(platform.languages().length, 1)
  assert.equal(platform.language(LANG).id, LANG)
  assert.equal(platform.languageOf('a.fake'), LANG)
  assert.equal(platform.languageOf('dir/a.fake'), LANG)
  assert.equal(platform.languageOf('a.txt'), undefined)
  const reconciliation = platform.reconcile(PACK)
  assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation))
  assert.deepEqual(platform.manifestOf(PACK), installed.manifest)
  assert.equal(platform.provider(`${PACK}#language-server`).descriptor.role, 'language-server')
  assert.equal(platform.provider(`${PACK}#run`).descriptor.scope, 'workspace')
  assert.deepEqual(platform.provider(`${PACK}#debug-adapter`).descriptor.targetKinds, ['process', 'browser'])
})

test('installFakePack 支持自定义 packId / languageId 并通过对账', () => {
  const platform = makePlatform()
  installFakePack(platform, { packId: 'other-pack', languageId: 'other-lang' })
  assert.equal(platform.reconcile('other-pack').ok, true)
  assert.equal(platform.languageOf('x.fake'), 'other-lang')
  assert.deepEqual(platform.resolveFeatureProviders('completion', 1, 'other-lang'), ['other-pack#language-server'])
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'templates' }), ['other-pack#run'])
})

test('全部角色型 provider 经 resolveRoleProviders 解析（workspace scope 可不传 languageId）', () => {
  const platform = makePlatform()
  installFakePack(platform)
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: LANG, capability: 'discover' }), [`${PACK}#test`])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: LANG, capability: 'run' }), [`${PACK}#test`])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: LANG, capability: 'rerunFailed' }), [`${PACK}#test`])
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: LANG, targetKind: 'process' }),
    [`${PACK}#debug-adapter`],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: LANG, targetKind: 'browser' }),
    [`${PACK}#debug-adapter`],
  )
  assert.deepEqual(platform.resolveRoleProviders('debug-adapter', { languageId: LANG, targetKind: 'nope' }), [])
  assert.deepEqual(
    platform.resolveRoleProviders('debug-locator', { languageId: LANG, capability: 'locate' }),
    [`${PACK}#debug-locator`],
  )
  assert.deepEqual(platform.resolveRoleProviders('knowledge', { languageId: LANG, capability: 'docs' }), [
    `${PACK}#knowledge`,
  ])
  assert.deepEqual(platform.resolveRoleProviders('knowledge', { languageId: LANG, capability: 'context' }), [
    `${PACK}#knowledge`,
  ])
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'templates' }), [`${PACK}#run`])
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: LANG, capability: 'prepare' }), [`${PACK}#run`])
  assert.deepEqual(platform.resolveRoleProviders('build', { capability: 'detect' }), [`${PACK}#build`])
  assert.deepEqual(platform.resolveRoleProviders('toolchain', { capability: 'resolve' }), [`${PACK}#toolchain`])
  // 错误语言不会命中 language scope
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'other', capability: 'discover' }), [])
})

test('Feature 型角色经 resolveFeatureProviders 解析（primary 与 aggregate）', () => {
  const platform = makePlatform()
  installFakePack(platform)
  assert.deepEqual(platform.resolveFeatureProviders('completion', 1, LANG), [`${PACK}#language-server`])
  assert.deepEqual(platform.resolveFeatureProviders('definition', 1, LANG), [`${PACK}#native-semantic`])
  assert.deepEqual(platform.resolveFeatureProviders('hover', 1, LANG), [`${PACK}#native-semantic`])
  assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, LANG), [`${PACK}#formatter`])
  assert.deepEqual(platform.resolveFeatureProviders('rangeFormatting', 1, LANG), [`${PACK}#formatter`])
  assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, LANG), [
    `${PACK}#linter`,
    `${PACK}#language-server`,
  ])
  assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, LANG), [
    `${PACK}#linter`,
    `${PACK}#native-semantic`,
    `${PACK}#language-server`,
  ])
  assert.deepEqual(platform.resolveFeatureProviders('definition', 2, LANG), [])
  assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'other'), [])
})

test('selectDebugAdapter 自动选中唯一适配器，并支持默认/显式选择', () => {
  const platform = makePlatform()
  installFakePack(platform)
  const auto = platform.selectDebugAdapter(LANG, 'process')
  assert.equal(auto.kind, 'selected')
  assert.equal(auto.provider.id, `${PACK}#debug-adapter`)
  assert.equal(auto.reason, 'only')
  const browser = platform.selectDebugAdapter(LANG, 'browser')
  assert.equal(browser.kind, 'selected')
  assert.equal(browser.provider.id, `${PACK}#debug-adapter`)
  assert.equal(platform.selectDebugAdapter(LANG, 'nope').kind, 'none')

  platform.setDefaultDebugAdapter(LANG, 'process', `${PACK}#debug-adapter`)
  const byDefault = platform.selectDebugAdapter(LANG, 'process')
  assert.equal(byDefault.kind, 'selected')
  assert.equal(byDefault.reason, 'default')
  assert.equal(byDefault.provider.id, `${PACK}#debug-adapter`)

  const explicit = platform.selectDebugAdapter(LANG, 'process', `${PACK}#debug-adapter`)
  assert.equal(explicit.kind, 'selected')
  assert.equal(explicit.reason, 'explicit')
  assert.equal(platform.selectDebugAdapter(LANG, 'process', `${PACK}#nope`).kind, 'error')
})

// ─────────────────────────── Feature Gateway ───────────────────────────

test('language-server：注入假 handler 后全部 feature 经 requestFeature 成功', async () => {
  const handlerCalls = []
  const handler = {
    request: async (provider, feature, version, request, ctx) => {
      handlerCalls.push({ provider, feature, version, request, ctx })
      return validResponse(feature)
    },
  }
  const platform = makePlatform({ languageServerHandler: handler })
  installFakePack(platform)
  // 只留 language-server，确保每个 feature 都走 handler
  platform.setProviderEnabled(`${PACK}#native-semantic`, false)
  platform.setProviderEnabled(`${PACK}#formatter`, false)
  platform.setProviderEnabled(`${PACK}#linter`, false)

  for (const feature of FEATURE_IDS) {
    const request = validRequest(feature)
    assert.equal(validateFeatureRequest(feature, 1, request), undefined, `request ${feature}`)
    const result = await platform.requestFeature({ root: ROOT, feature, languageId: LANG, request })
    assert.equal(result.ok, true, `${feature}: ${JSON.stringify(result)}`)
    assert.equal(result.feature, feature)
    assert.equal(result.strategy, feature === 'diagnostics' || feature === 'codeActions' ? 'aggregate' : 'primary')
    assert.deepEqual(result.providers, [`${PACK}#language-server`])
    assert.equal(validateFeatureResponse(feature, 1, result.value), undefined, `response ${feature}`)
    const expected = validResponse(feature)
    if (feature === 'diagnostics' || feature === 'codeActions') {
      assert.equal(result.value.length, expected.length, feature)
      for (const item of result.value) assert.equal(item.providerId, `${PACK}#language-server`, feature)
      assert.ok(Array.isArray(result.byProvider), feature)
      assert.equal(result.byProvider[0].providerId, `${PACK}#language-server`)
    } else {
      assert.deepEqual(result.value, expected, feature)
    }
  }
  assert.equal(handlerCalls.length, FEATURE_IDS.length)
  for (const call of handlerCalls) {
    assert.equal(call.provider.id, `${PACK}#language-server`)
    assert.equal(call.version, 1)
    assert.equal(call.ctx.providerId, `${PACK}#language-server`)
    assert.equal(call.ctx.root, ROOT)
    assert.equal(call.ctx.languageId, LANG)
  }
})

test('native-semantic：definition / hover 走 handle，codeActions 聚合带 providerId', async () => {
  const platform = makePlatform()
  const installed = installFakePack(platform)
  const definition = await platform.requestFeature({
    root: ROOT,
    feature: 'definition',
    languageId: LANG,
    request: validRequest('definition'),
  })
  assert.equal(definition.ok, true, JSON.stringify(definition))
  assert.deepEqual(definition.providers, [`${PACK}#native-semantic`])
  assert.deepEqual(definition.value, [])
  const hover = await platform.requestFeature({
    root: ROOT,
    feature: 'hover',
    languageId: LANG,
    request: validRequest('hover'),
  })
  assert.equal(hover.ok, true, JSON.stringify(hover))
  assert.deepEqual(hover.providers, [`${PACK}#native-semantic`])
  assert.deepEqual(hover.value, { contents: { kind: 'plaintext', value: 'fake hover' } })
  assert.ok(
    installed.calls.some(
      (call) => call.provider === `${PACK}#native-semantic` && call.method === 'native-semantic.handle',
    ),
  )
})

test('formatter：formatting / rangeFormatting 走 formatter 实现', async () => {
  const platform = makePlatform()
  const installed = installFakePack(platform)
  const formatting = await platform.requestFeature({
    root: ROOT,
    feature: 'formatting',
    languageId: LANG,
    request: validRequest('formatting'),
  })
  assert.equal(formatting.ok, true, JSON.stringify(formatting))
  assert.deepEqual(formatting.providers, [`${PACK}#formatter`])
  assert.deepEqual(formatting.value, [{ range: zeroRange, newText: 'fake formatted' }])
  const range = await platform.requestFeature({
    root: ROOT,
    feature: 'rangeFormatting',
    languageId: LANG,
    request: validRequest('rangeFormatting'),
  })
  assert.equal(range.ok, true, JSON.stringify(range))
  assert.deepEqual(range.providers, [`${PACK}#formatter`])
  assert.deepEqual(range.value, [{ range: zeroRange, newText: 'fake formatted' }])
  assert.ok(installed.calls.some((call) => call.method === 'formatter.format'))
  assert.ok(installed.calls.some((call) => call.method === 'formatter.rangeFormat'))
})

test('linter：diagnostics / codeActions 直接走实现，内核盖 providerId', async () => {
  const platform = makePlatform()
  const installed = installFakePack(platform)
  platform.setProviderEnabled(`${PACK}#language-server`, false)
  platform.setProviderEnabled(`${PACK}#native-semantic`, false)
  const diagnostics = await platform.requestFeature({
    root: ROOT,
    feature: 'diagnostics',
    languageId: LANG,
    request: validRequest('diagnostics'),
  })
  assert.equal(diagnostics.ok, true, JSON.stringify(diagnostics))
  assert.deepEqual(diagnostics.providers, [`${PACK}#linter`])
  assert.equal(diagnostics.value.length, 1)
  assert.equal(diagnostics.value[0].providerId, `${PACK}#linter`)
  assert.equal(diagnostics.value[0].message, 'fake lint')
  const actions = await platform.requestFeature({
    root: ROOT,
    feature: 'codeActions',
    languageId: LANG,
    request: validRequest('codeActions'),
  })
  assert.equal(actions.ok, true, JSON.stringify(actions))
  assert.deepEqual(actions.providers, [`${PACK}#linter`])
  assert.deepEqual(actions.value, [{ title: 'Fake lint action', providerId: `${PACK}#linter` }])
  assert.ok(installed.calls.some((call) => call.method === 'linter.lint'))
  assert.ok(installed.calls.some((call) => call.method === 'linter.codeActions'))
})

test('diagnostics 聚合 linter + language-server：合并、去重、每条带 providerId', async () => {
  // 与 linter 完全相同的诊断：来源不同（providerId 不同）不得被跨来源去重；
  // 同一 provider 返回两份完全相同的诊断只保留一份。
  const duplicate = { uri: 'a.fake', range: zeroRange, severity: 'error', code: 'FAKE', message: 'fake lint' }
  const handler = {
    request: async (provider, feature) => (feature === 'diagnostics' ? [duplicate, duplicate] : validResponse(feature)),
  }
  const platform = makePlatform({ languageServerHandler: handler })
  installFakePack(platform)
  const result = await platform.requestFeature({
    root: ROOT,
    feature: 'diagnostics',
    languageId: LANG,
    request: validRequest('diagnostics'),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.strategy, 'aggregate')
  assert.deepEqual(result.providers, [`${PACK}#linter`, `${PACK}#language-server`])
  assert.equal(result.value.length, 2)
  assert.deepEqual(
    result.value.map((item) => item.providerId).sort(),
    [`${PACK}#language-server`, `${PACK}#linter`],
  )
  for (const item of result.value) assert.equal(item.message, 'fake lint')
  assert.ok(Array.isArray(result.byProvider))
  assert.deepEqual(
    result.byProvider.map((entry) => entry.providerId),
    [`${PACK}#linter`, `${PACK}#language-server`],
  )
  for (const entry of result.byProvider) {
    assert.ok(entry.value.length >= 1)
    for (const item of entry.value) assert.equal(item.providerId, entry.providerId)
  }
})

test('codeActions 聚合 native-semantic + linter + language-server：合并、去重、每条带 providerId', async () => {
  const handler = {
    request: async (provider, feature) =>
      feature === 'codeActions'
        ? [{ title: 'Fake lsp action' }, { title: 'Fake lsp action' }]
        : validResponse(feature),
  }
  const platform = makePlatform({ languageServerHandler: handler })
  installFakePack(platform)
  const result = await platform.requestFeature({
    root: ROOT,
    feature: 'codeActions',
    languageId: LANG,
    request: validRequest('codeActions'),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.strategy, 'aggregate')
  assert.deepEqual(result.providers, [
    `${PACK}#linter`,
    `${PACK}#native-semantic`,
    `${PACK}#language-server`,
  ])
  assert.equal(result.value.length, 3)
  assert.deepEqual(
    result.value.map((item) => item.title).sort(),
    ['Fake lint action', 'Fake lsp action', 'Fake native action'],
  )
  assert.deepEqual(
    result.value.map((item) => item.providerId).sort(),
    [`${PACK}#language-server`, `${PACK}#linter`, `${PACK}#native-semantic`],
  )
})

// ─────────────────────────── 权限 / manifest 拒绝 ───────────────────────────

test('权限端口：默认 manifest 给 execution/workspace，不给 external/network', () => {
  const platform = makePlatform()
  installFakePack(platform)
  const runPorts = platform.portsFor(`${PACK}#run`)
  assert.ok(runPorts.execution)
  assert.ok(runPorts.workspace)
  assert.equal(runPorts.external, undefined)
  assert.equal(runPorts.network, undefined)
  const lspPorts = platform.portsFor(`${PACK}#language-server`)
  assert.ok(lspPorts.execution)
  assert.ok(lspPorts.workspace)
  assert.equal(lspPorts.external, undefined)
  assert.equal(lspPorts.network, undefined)
})

test('权限收窄：manifest 只给 project.read 时 provider 只拿到 workspace', () => {
  const platform = makePlatform()
  const manifest = createFakeManifest({ permissions: ['project.read'] })
  const language = createFakeLanguage()
  const providers = createFakeProviders()
  platform.registerManifest(manifest)
  platform.registerLanguage(language, { packId: PACK })
  for (const entry of providers) {
    platform.registerProvider({
      descriptor: entry.descriptor,
      implementation: entry.implementation,
      packId: PACK,
      permissions: manifest.permissions,
    })
  }
  for (const role of ['run', 'build', 'toolchain', 'language-server', 'test']) {
    const ports = platform.portsFor(`${PACK}#${role}`)
    assert.ok(ports.workspace, role)
    assert.equal(ports.execution, undefined, role)
    assert.equal(ports.external, undefined, role)
    assert.equal(ports.network, undefined, role)
  }
  assert.equal(platform.reconcile(PACK).ok, true)
})

test('非法 manifest 注册抛错：未知权限 / 未知 feature / 不支持的 feature 版本', () => {
  const platform = makePlatform()
  const invalidPermissions = createFakeManifest({ permissions: ['root'] })
  assert.deepEqual(invalidPermissions.permissions, ['root'])
  assert.throws(() => platform.registerManifest(invalidPermissions), /root|permission/i)
  assert.equal(platform.manifestOf(PACK), undefined)

  const base = createFakeManifest()
  const badFeature = {
    ...base,
    providers: base.providers.map((provider) =>
      provider.id === 'language-server'
        ? { ...provider, features: [...provider.features, { id: 'not-a-feature', version: 1 }] }
        : provider,
    ),
  }
  assert.throws(() => platform.registerManifest(badFeature), /not-a-feature|unknown feature|feature/i)
  assert.equal(platform.manifestOf(PACK), undefined)

  const badVersion = {
    ...base,
    providers: base.providers.map((provider) =>
      provider.id === 'language-server' ? { ...provider, features: [{ id: 'definition', version: 2 }] } : provider,
    ),
  }
  assert.throws(() => platform.registerManifest(badVersion), /version|definition/i)
  assert.equal(platform.manifestOf(PACK), undefined)
})

// ─────────────────────────── 健康收窄 ───────────────────────────

test('reportProviderHealth 收窄 effectiveFeatures 后解析与请求排除对应 provider', async () => {
  const platform = makePlatform()
  installFakePack(platform)
  assert.deepEqual(platform.resolveFeatureProviders('completion', 1, LANG), [`${PACK}#language-server`])
  platform.reportProviderHealth(`${PACK}#language-server`, {
    healthy: true,
    effectiveFeatures: [{ id: 'hover', version: 1 }],
  })
  const status = platform.providerStatus(`${PACK}#language-server`)
  assert.equal(status.healthy, true)
  assert.deepEqual(status.effectiveFeatures, [{ id: 'hover', version: 1 }])
  assert.deepEqual(platform.resolveFeatureProviders('completion', 1, LANG), [])
  assert.deepEqual(platform.resolveFeatureProviders('definition', 1, LANG), [`${PACK}#native-semantic`])
  const completion = await platform.requestFeature({
    root: ROOT,
    feature: 'completion',
    languageId: LANG,
    request: validRequest('completion'),
  })
  assert.equal(completion.ok, false)
  assert.equal(completion.failure.code, 'unsupported')

  platform.reportProviderHealth(`${PACK}#language-server`, {
    healthy: true,
    effectiveFeatures: FEATURE_IDS.map((id) => ({ id, version: 1 })),
  })
  assert.deepEqual(platform.resolveFeatureProviders('completion', 1, LANG), [`${PACK}#language-server`])
})

test('reportProviderHealth 收窄 effectiveCapabilities 后角色解析排除对应 provider', () => {
  const platform = makePlatform()
  installFakePack(platform)
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: LANG, capability: 'run' }), [`${PACK}#test`])
  platform.reportProviderHealth(`${PACK}#test`, { healthy: true, effectiveCapabilities: ['discover'] })
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: LANG, capability: 'run' }), [])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: LANG, capability: 'discover' }), [
    `${PACK}#test`,
  ])
  assert.deepEqual(platform.providerStatus(`${PACK}#test`).effectiveCapabilities, ['discover'])
})

// ─────────────────────────── 各角色实现直调 ───────────────────────────

test('每个角色的假实现返回合法 DTO 并记录 canonical 调用', async () => {
  const calls = []
  const providers = createFakeProviders({ calls })
  const byRole = new Map(providers.map((entry) => [entry.descriptor.role, entry]))
  const impl = (role) => byRole.get(role).implementation
  const ctx = (role) => ctxFor(`${PACK}#${role}`)
  const lspCtx = { ...ctx('language-server'), platform: 'linux', env: {}, settings: {} }

  const server = impl('language-server')
  assert.deepEqual(await server.resolveServer(lspCtx), { command: 'fake-lsp', args: [] })
  assert.deepEqual(await server.settingsFor(lspCtx), {})
  assert.equal((await server.inspect(lspCtx)).available, true)
  assert.deepEqual(await server.sourceRoots(lspCtx), [{ path: ROOT, kind: 'workspace' }])

  const native = impl('native-semantic')
  assert.deepEqual(await native.handle('definition', 1, validRequest('definition'), ctx('native-semantic')), [])
  assert.deepEqual(await native.handle('hover', 1, validRequest('hover'), ctx('native-semantic')), {
    contents: { kind: 'plaintext', value: 'fake hover' },
  })
  assert.deepEqual(await native.handle('codeActions', 1, validRequest('codeActions'), ctx('native-semantic')), [
    { title: 'Fake native action' },
  ])

  const formatter = impl('formatter')
  assert.deepEqual(await formatter.format(validRequest('formatting'), ctx('formatter')), [
    { range: zeroRange, newText: 'fake formatted' },
  ])
  assert.deepEqual(await formatter.rangeFormat(validRequest('rangeFormatting'), ctx('formatter')), [
    { range: zeroRange, newText: 'fake formatted' },
  ])

  const linter = impl('linter')
  const lint = await linter.lint(validRequest('diagnostics'), ctx('linter'))
  assert.equal(lint.length, 1)
  assert.equal(lint[0].providerId, undefined)
  assert.equal(lint[0].message, 'fake lint')
  assert.deepEqual(await linter.codeActions(validRequest('codeActions'), ctx('linter')), [
    { title: 'Fake lint action' },
  ])

  const testProvider = impl('test')
  const items = await testProvider.discover({ root: ROOT, languageId: LANG }, ctx('test'))
  assert.equal(items.length, 1)
  assert.equal(items[0].id, 'fake-test')
  const runResult = await testProvider.run(
    { root: ROOT, items: ['fake-test'] },
    { ...ctx('test'), execution: fakePorts().execution },
  )
  assert.equal(runResult.status, 'passed')
  assert.deepEqual(runResult.results, [{ id: 'fake-test', status: 'passed', durationMs: 1 }])

  const adapter = impl('debug-adapter')
  assert.deepEqual(adapter.targetKinds, ['process', 'browser'])
  assert.deepEqual(
    await adapter.resolveAdapter(
      {
        id: 'scenario',
        label: 'Scenario',
        languageId: LANG,
        targetKind: 'process',
        request: { kind: 'launch' },
        target: { kind: 'process' },
      },
      ctx('debug-adapter'),
    ),
    { transport: 'stdio', command: 'fake-dap', args: [] },
  )

  const locator = impl('debug-locator')
  const scenarios = await locator.locate({ source: { kind: 'run-config', id: 'fake-run' } }, ctx('debug-locator'))
  assert.equal(scenarios.length, 1)
  assert.equal(scenarios[0].id, 'fake-run')
  assert.equal(scenarios[0].languageId, LANG)
  assert.equal(scenarios[0].targetKind, 'process')
  assert.deepEqual(scenarios[0].request, { kind: 'launch' })
  assert.deepEqual(scenarios[0].target, { kind: 'process' })

  const knowledge = impl('knowledge')
  const docs = await knowledge.docs({ root: ROOT, languageId: LANG }, ctx('knowledge'))
  assert.equal(docs.length, 1)
  assert.equal(docs[0].providerId, `${PACK}#knowledge`)
  assert.deepEqual(docs[0].source, { kind: 'workspace', uri: 'docs/fake.md' })
  const context = await knowledge.context({ root: ROOT, languageId: LANG }, ctx('knowledge'))
  assert.equal(context.length, 1)
  assert.equal(context[0].providerId, `${PACK}#knowledge`)

  const run = impl('run')
  assert.deepEqual(await run.templates({ root: ROOT }, ctx('run')), [{ id: 'fake-run', label: 'Fake run' }])
  assert.deepEqual(await run.prepare({ root: ROOT, templateId: 'fake-run', config: {}, env: {} }, ctx('run')), {
    ok: true,
  })
  assert.deepEqual(
    await run.resolveArgv({ root: ROOT, templateId: 'fake-run', config: {}, platform: 'linux' }, ctx('run')),
    { ok: true, argv: ['fake'], display: 'fake' },
  )

  const build = impl('build')
  const detectRequest = { root: ROOT, platform: 'linux', env: {} }
  assert.equal(await build.detect(detectRequest, ctx('build')), true)
  const model = await build.projectModel(detectRequest, ctx('build'))
  assert.equal(model.units.length, 1)
  assert.equal(model.units[0].id, 'fake-unit')
  assert.deepEqual(await build.classpath({ ...detectRequest, unit: model.units[0] }, ctx('build')), {
    entries: [],
    warnings: [],
  })
  assert.deepEqual(await build.compile({ ...detectRequest, unit: model.units[0] }, ctx('build')), {
    ok: true,
    ms: 1,
  })

  const toolchain = impl('toolchain')
  const resolveRequest = { root: ROOT, platform: 'linux', env: {} }
  assert.deepEqual(await toolchain.resolve(resolveRequest, ctx('toolchain')), {
    kind: 'fake',
    path: '/fake/tool',
  })
  assert.deepEqual(await toolchain.inspect(resolveRequest, ctx('toolchain')), { available: true })
  assert.deepEqual(await toolchain.install({ root: ROOT, platform: 'linux' }, ctx('toolchain')), {
    ok: true,
    path: '/fake/tool',
  })

  const methods = calls.map((call) => `${call.provider} ${call.method}`)
  for (const expected of [
    `${PACK}#language-server language-server.resolveServer`,
    `${PACK}#native-semantic native-semantic.handle`,
    `${PACK}#formatter formatter.format`,
    `${PACK}#linter linter.lint`,
    `${PACK}#test test.discover`,
    `${PACK}#debug-adapter debug-adapter.resolveAdapter`,
    `${PACK}#debug-locator debug-locator.locate`,
    `${PACK}#knowledge knowledge.docs`,
    `${PACK}#run run.templates`,
    `${PACK}#build build.detect`,
    `${PACK}#toolchain toolchain.resolve`,
  ]) {
    assert.ok(methods.includes(expected), `missing call record: ${expected}`)
  }
  for (const call of calls) {
    assert.ok(call.provider.startsWith(`${PACK}#`))
    assert.match(call.method, /^[a-z-]+\.[a-zA-Z]+$/)
  }
})

test('角色能力词表与 shared 冻结词表一致', () => {
  const providers = createFakeProviders()
  const byRole = new Map(providers.map((entry) => [entry.descriptor.role, entry.descriptor]))
  assert.deepEqual(byRole.get('test').capabilities, [...ROLE_CAPABILITIES.test])
  assert.deepEqual(byRole.get('debug-adapter').capabilities, [...DEBUG_ADAPTER_CAPABILITIES])
  assert.deepEqual(byRole.get('debug-locator').capabilities, [...ROLE_CAPABILITIES['debug-locator']])
  assert.deepEqual(byRole.get('knowledge').capabilities, [...ROLE_CAPABILITIES.knowledge])
  assert.deepEqual(byRole.get('run').capabilities, [...ROLE_CAPABILITIES.run])
  assert.deepEqual(byRole.get('build').capabilities, [...ROLE_CAPABILITIES.build])
  assert.deepEqual(byRole.get('toolchain').capabilities, [...ROLE_CAPABILITIES.toolchain])
})

// ─────────────────────────── 编辑器贡献 ───────────────────────────

test('createFakeEditorContribution：合法贡献、懒加载计数、失败抛错、可对账', async () => {
  const contribution = createFakeEditorContribution()
  assert.equal(editorContributionProblem(contribution), undefined)
  assert.equal(contribution.id, 'fake-editor')
  assert.equal(contribution.languageId, LANG)
  assert.equal(contribution.state.loads, 0)
  assert.deepEqual(contribution.editing.lineComments, ['//'])
  assert.ok(contribution.editing.brackets.length > 0)
  assert.equal(contribution.editing.tabSize, 2)
  assert.deepEqual(contribution.snippets, ['snippets/fake.json'])
  assert.deepEqual(contribution.embedded.languageIds, [LANG])
  assert.ok(Array.isArray(contribution.structure.outline({ languageId: LANG, text: '' })))
  assert.ok(Array.isArray(contribution.structure.fold({ languageId: LANG, text: '' })))

  const first = await contribution.syntax.load()
  assert.deepEqual(first, { extension: [] })
  assert.equal(contribution.state.loads, 1)
  const second = await contribution.syntax.load()
  assert.deepEqual(second, { extension: [] })
  assert.equal(contribution.state.loads, 2)

  const extension = { custom: true }
  const custom = createFakeEditorContribution({ id: 'custom-editor', languageId: 'custom', extension })
  assert.equal(custom.id, 'custom-editor')
  assert.equal(custom.languageId, 'custom')
  assert.deepEqual(custom.embedded.languageIds, ['custom'])
  assert.equal((await custom.syntax.load()).extension, extension)

  const failing = createFakeEditorContribution({ failSyntax: true })
  await assert.rejects(() => failing.syntax.load(), /fake syntax load failed/)
  assert.equal(failing.state.loads, 1)

  const manifest = createFakeManifest()
  assert.equal(reconcileEditorManifest(manifest, [contribution]).ok, true)
})

// ─────────────────────────── dispose ───────────────────────────

test('installFakePack 的 dispose 逆序注销且幂等', () => {
  const platform = makePlatform()
  const installed = installFakePack(platform)
  assert.equal(platform.providers().length, 11)
  installed.dispose()
  assert.equal(platform.providers().length, 0)
  assert.equal(platform.languages().length, 0)
  assert.equal(platform.manifestOf(PACK), undefined)
  const reconcile = platform.reconcile(PACK)
  assert.equal(reconcile.ok, false)
  assert.ok(reconcile.issues.some((issue) => issue.code === 'missing-manifest'))
  assert.doesNotThrow(() => installed.dispose())
  assert.equal(platform.providers().length, 0)
})

test('installFakePack 暴露共享 calls 数组', async () => {
  const calls = []
  const platform = makePlatform()
  const installed = installFakePack(platform, { calls })
  assert.equal(installed.calls, calls)
  const result = await platform.requestFeature({
    root: ROOT,
    feature: 'formatting',
    languageId: LANG,
    request: validRequest('formatting'),
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(
    calls.some((call) => call.provider === `${PACK}#formatter` && call.method === 'formatter.format'),
  )
})
