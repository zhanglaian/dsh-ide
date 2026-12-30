/**
 * Language Platform v2 —— W3 语义面端到端：真实假 LSP server + 真实 LanguagePlatform。
 *
 * 覆盖：懒启动、manifest/语言/provider 注册与对账、initialize 握手能力收窄并经
 * `reportProviderHealth` 排除服务端不支持的 feature、全部 feature 走
 * `platform.requestFeature`、rename/codeActions 含资源操作并经 WorkspaceEditGateway
 * 预览/应用/回滚、push 诊断缓存、取消/超时（cancelRequest）、server→client
 * workspace/configuration（provider.settingsFor）、unsupported 带 providerId 不换源、
 * 同语言两台 server 的优先级/用户顺序路由与聚合来源、dispose 清理。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { FEATURE_IDS, validateFeatureResponse } from '@zhangzhian/dsh-ide-shared/language-v2'
import { LanguagePlatform } from '../lib/host/kernel.js'
import {
  FEATURE_LSP_METHODS,
  attachLspEngine,
} from '../lib/host/lsp/index.js'
import { WorkspaceEditGateway } from '../lib/host/workspace-edit-gateway.js'
import { lspDocumentSourceFromNode } from '../lib/host/ports.js'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'
import {
  SERVER_PATH,
  failureOfCall,
  makeCallContext,
  makeDocumentSource,
  makeFakeLspProvider,
  makeLanguage,
  makeManifest,
  makeTempWorkspace,
  notificationsOf,
  readLog,
  requestsOf,
  responsesOf,
  validRequest,
  waitFor,
  waitForLog,
} from './fixtures/lsp-helpers.mjs'
import { createMemoryWorkspaceHost } from './fixtures/memory-workspace-host.mjs'

const LANG = 'fakelang'
const ROOT_SIGNAL = new AbortController().signal

/** 用 LanguagePlatform + attachLspEngine 搭一套完整环境。 */
function makeLspPlatform(t, options = {}) {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const docs = options.docs ?? makeDocumentSource(options.initialDocs)
  const provider = makeFakeLspProvider({
    logPath: workspace.logPath,
    args: options.args ?? [],
    settings: options.settings,
    features: options.features,
    env: options.env ?? {},
    languageIdMap: options.languageIdMap,
    resolveServer: options.resolveServer,
  })
  const platform = new LanguagePlatform({ ports: { execution: execution.port } })
  const callbackCalls = []
  const engine = attachLspEngine(platform, {
    execution: execution.port,
    documents: docs.documentSource,
    snippetSupport: options.snippetSupport ?? true,
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.settingsFor === undefined ? {} : { settingsFor: options.settingsFor }),
    onCapabilities: (providerId, effective, serverCapabilities) => {
      callbackCalls.push({ providerId, effective, serverCapabilities })
    },
  })
  const manifest = makeManifest({
    packId: provider.packId,
    languageId: LANG,
    features: options.features ?? FEATURE_IDS,
  })
  const disposers = [
    platform.registerManifest(manifest),
    platform.registerLanguage(makeLanguage(LANG), { packId: provider.packId }),
    platform.registerProvider({
      descriptor: provider.descriptor,
      implementation: provider.implementation,
      packId: provider.packId,
      permissions: manifest.permissions,
    }),
  ]
  t.after(async () => {
    for (const dispose of [...disposers].reverse()) dispose()
    platform.dispose()
    await engine.disposeAll()
    workspace.cleanup()
  })
  const feature = (name, extra = {}) =>
    platform.requestFeature({
      root: workspace.root,
      feature: name,
      languageId: LANG,
      request: extra.request ?? validRequest(name, extra.uri ?? 'a.fakelang'),
      ...(extra.document === undefined ? {} : { document: extra.document }),
      signal: extra.signal ?? ROOT_SIGNAL,
      ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
    })
  return {
    platform,
    engine,
    workspace,
    root: workspace.root,
    logPath: workspace.logPath,
    execution,
    docs,
    provider,
    providerId: provider.providerId,
    manifest,
    callbackCalls,
    feature,
  }
}

const failureShape = (failure) => ({
  code: failure.code,
  ...(failure.providerId === undefined ? {} : { providerId: failure.providerId }),
})

test('lazy start, manifest reconcile, handshake narrowing via reportProviderHealth, and server→client configuration probe', async (t) => {
  const settings = { fake: { section: { answer: 42 } }, plain: 'yes' }
  const h = makeLspPlatform(t, {
    args: ['--probe'],
    settings,
    settingsFor: async () => ({ fromHost: true }),
  })
  const pid = h.providerId

  // 注册完成但未请求：进程不启动，声明能力仍可被 resolver 看见
  assert.equal(h.execution.starts.length, 0)
  assert.equal(fs.existsSync(h.logPath), false)
  assert.equal(h.provider.resolveContexts.length, 0)
  assert.deepEqual([...h.platform.resolveFeatureProviders('hover', 1, LANG)], [pid])
  assert.equal(h.platform.reconcile(h.manifest.id).ok, true)
  assert.ok(h.platform.portsFor(pid).execution !== undefined, 'manifest process.exec grants the execution port')

  // 首个请求（definition）才启动
  const definition = await h.feature('definition')
  assert.equal(definition.ok, true, JSON.stringify(definition.failure))
  assert.deepEqual(definition.providers, [pid])
  assert.equal(definition.strategy, 'primary')
  assert.equal(definition.value[0].uri, 'a.fakelang')
  assert.equal(h.execution.starts.length, 1)
  assert.equal(h.provider.resolveContexts.length, 1)

  // attachLspEngine 已把能力上报：providerStatus 收窄且健康
  const status = h.platform.providerStatus(pid)
  assert.equal(status.state, 'ready')
  assert.equal(status.healthy, true)
  assert.equal(status.effectiveFeatures.length, FEATURE_IDS.length)
  assert.deepEqual(status.effectiveFeatures, FEATURE_IDS.map((id) => ({ id, version: 1 })))
  assert.equal(h.callbackCalls.length, 1)
  assert.equal(h.callbackCalls[0].providerId, pid)
  assert.equal(h.callbackCalls[0].effective.length, FEATURE_IDS.length)
  assert.equal(h.callbackCalls[0].serverCapabilities.hoverProvider, true)
  assert.deepEqual([...h.platform.resolveFeatureProviders('hover', 1, LANG)], [pid])

  // initialize 客户端能力（snippetSupport 显式 true）
  const init = requestsOf(h.logPath, 'initialize')[0]
  assert.equal(init.params.capabilities.textDocument.completion.completionItem.snippetSupport, true)
  assert.equal(init.params.rootUri, pathToFileURL(h.root).href)
  assert.equal(init.params.rootPath, h.root)
  assert.deepEqual(h.provider.resolveContexts[0].settings, { fromHost: true })
  assert.equal(h.provider.resolveContexts[0].platform, process.platform)
  assert.equal(h.provider.resolveContexts[0].env, process.env)

  // 第二个请求复用同一进程；server→client probe 已被应答
  const hover = await h.feature('hover')
  assert.equal(hover.ok, true)
  assert.equal(hover.value.contents.value, '**fake hover**')
  assert.equal(h.execution.starts.length, 1)
  assert.equal(requestsOf(h.logPath, 'initialize').length, 1)
  await waitFor(() => responsesOf(h.logPath, 9001).length === 1 && responsesOf(h.logPath, 9005).length === 1, {
    label: 'probe responses',
  })
  assert.deepEqual(responsesOf(h.logPath, 9001)[0].result, [{ answer: 42 }, {}, settings])
  assert.deepEqual(responsesOf(h.logPath, 9002)[0].result, null)
  assert.deepEqual(responsesOf(h.logPath, 9003)[0].result, null)
  assert.deepEqual(responsesOf(h.logPath, 9004)[0].result, [{ uri: pathToFileURL(h.root).href, name: path.basename(h.root) }])
  assert.equal(responsesOf(h.logPath, 9005)[0].error.code, -32601)
  assert.equal(h.provider.settingsContexts.length, 1)
  assert.deepEqual(h.provider.settingsContexts[0].settings, { fromHost: true })
  assert.equal(h.provider.settingsContexts[0].providerId, pid)
  assert.equal(h.provider.settingsContexts[0].root, h.root)
})

test('all features through platform.requestFeature with providerId stamping and capability validation', async (t) => {
  const h = makeLspPlatform(t)
  const pid = h.providerId
  const results = {}
  for (const feature of FEATURE_IDS) {
    const result = await h.feature(feature)
    assert.equal(result.ok, true, `${feature}: ${JSON.stringify(result.ok ? {} : result.failure)}`)
    assert.equal(validateFeatureResponse(feature, 1, result.value), undefined, `${feature} DTO validity`)
    assert.deepEqual(result.providers, [pid], `${feature} provider attribution`)
    results[feature] = result
  }
  assert.equal(h.execution.starts.length, 1, 'all features share one lazily-started process')
  assert.equal(requestsOf(h.logPath, 'initialize').length, 1)

  // 全部 LSP 方法都真实打到 server（含 pull diagnostics）
  const methods = new Set(requestsOf(h.logPath).map((message) => message.method))
  for (const feature of FEATURE_IDS) {
    assert.ok(methods.has(FEATURE_LSP_METHODS[feature]), `missing ${FEATURE_LSP_METHODS[feature]}`)
  }
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen').length, 1)
  assert.equal(notificationsOf(h.logPath, 'textDocument/didChange').length, 0)
  // 所有请求共享同一个已打开的文档 URI（file:// 换域后保持一致）
  const docUri = `${pathToFileURL(h.root).href}/a.fakelang`
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen')[0].params.textDocument.uri, docUri)
  assert.equal(requestsOf(h.logPath, 'textDocument/hover')[0].params.textDocument.uri, docUri)

  // 结果形状抽查（详细 DTO 在 lsp-engine / lsp-convert 测试里逐项断言）
  assert.equal(results.definition.value[0].uri, 'a.fakelang')
  assert.equal(results.hover.value.contents.kind, 'markdown')
  assert.equal(results.completion.value.isIncomplete, true)
  assert.equal(results.completion.value.items[0].insertTextFormat, 'snippet')
  assert.equal(results.documentSymbols.value[0].kind, 'class')
  assert.equal(results.workspaceSymbols.value[0].kind, 'class')
  assert.equal(results.signatureHelp.value.signatures[0].label, 'fake(a: number)')
  assert.deepEqual(results.signatureHelp.value.signatures[0].parameters[0].label, [5, 6])
  assert.equal(results.signatureHelp.value.signatures[1].label, 'fake(a: number, b: string)')
  assert.equal(results.rename.value.changes[0].uri, 'a.fakelang')
  assert.deepEqual(
    results.rename.value.resourceOperations.map((operation) => operation.kind),
    ['create', 'rename', 'delete'],
  )
  assert.equal(results.formatting.value[0].newText, '// formatted\n')
  assert.equal(results.rangeFormatting.value[0].newText, 'range-formatted')
  assert.equal(results.codeActions.strategy, 'aggregate')
  assert.equal(results.codeActions.value.length, 3)
  assert.equal(results.codeActions.value[0].edit.changes[0].uri, 'a.fakelang')
  assert.equal(results.codeActions.value[0].providerId, pid, 'kernel stamps providerId onto code actions')
  assert.equal(results.codeActions.value[1].command.command, 'fake.command')
  // diagnostics 聚合：来源被内核强制写成 canonical providerId
  assert.equal(results.diagnostics.strategy, 'aggregate')
  assert.equal(results.diagnostics.value.length, 4)
  assert.deepEqual(
    results.diagnostics.value.map((diagnostic) => [diagnostic.severity, diagnostic.providerId]),
    [
      ['error', pid],
      ['warning', pid],
      ['information', pid],
      ['hint', pid],
    ],
  )
  assert.equal(results.diagnostics.value[0].message, 'pull error')
  assert.equal(results.diagnostics.value[0].uri, 'a.fakelang')
  assert.equal(results.diagnostics.value[0].source, 'fake-lsp')
  assert.equal(results.diagnostics.value[1].code, 200)
  assert.equal(results.semanticTokens.value.resultId, 'sem-1')
  assert.deepEqual(results.semanticTokens.value.data, [0, 0, 4, 0, 0, 0, 5, 3, 1, 1, 1, 2, 4, 5, 2])
  assert.deepEqual(results.semanticTokens.value.legend, {
    tokenTypes: ['keyword', 'function', 'variable', 'string', 'comment', 'type'],
    tokenModifiers: ['declaration', 'readonly'],
  })
  assert.equal(results.inlayHints.value[0].kind, 'type')
  assert.equal(results.documentHighlight.value[0].kind, 'read')
  assert.equal(results.foldingRange.value[0].kind, 'comment')
  assert.equal(results.selectionRange.value[0].parent.parent.range.end.line, 10)
  assert.equal(results.callHierarchyPrepare.value[0].name, 'fakeCaller')
  assert.equal(results.callHierarchyPrepare.value[0].kind, 'function')
  assert.equal(results.callHierarchyPrepare.value[0].uri, 'a.fakelang')
  assert.deepEqual(results.callHierarchyPrepare.value[0].data, { id: 'caller-1' })
  assert.equal(results.callHierarchyIncomingCalls.value[0].from.uri, 'main.fake')
  assert.equal(results.callHierarchyIncomingCalls.value[0].from.kind, 'function')
  assert.equal(results.callHierarchyOutgoingCalls.value[0].to.uri, 'a.fakelang')
  assert.equal(results.typeHierarchyPrepare.value[0].kind, 'class')
  assert.equal(results.typeHierarchyPrepare.value[0].uri, 'a.fakelang')
  assert.equal(results.typeHierarchySupertypes.value[0].uri, 'super.fake')
  assert.equal(results.typeHierarchySubtypes.value[0].uri, 'a.fakelang')
  assert.deepEqual(results.typeHierarchySubtypes.value[0].data, { id: 'sub-1' })
  assert.equal(h.platform.resolveFeatureProviders('diagnostics', 1, LANG).length, 1)
  assert.equal(h.platform.providerStatus(pid).state, 'ready')
})

test('call/type hierarchy through platform: item round-trip and manifest declaration gating', async (t) => {
  const h = makeLspPlatform(t)
  const pid = h.providerId
  assert.deepEqual([...h.platform.resolveFeatureProviders('callHierarchyPrepare', 1, LANG)], [pid])
  assert.deepEqual([...h.platform.resolveFeatureProviders('typeHierarchySubtypes', 1, LANG)], [pid])

  const prepared = await h.feature('callHierarchyPrepare')
  assert.equal(prepared.ok, true, JSON.stringify(prepared.ok ? {} : prepared.failure))
  assert.deepEqual(prepared.providers, [pid])
  assert.deepEqual(prepared.value.map((item) => [item.name, item.kind, item.uri]), [
    ['fakeCaller', 'function', 'a.fakelang'],
    ['FakeClass.method', 'method', 'caller.fake'],
  ])
  const incoming = await h.feature('callHierarchyIncomingCalls', {
    request: { item: prepared.value[0] },
  })
  assert.equal(incoming.ok, true, JSON.stringify(incoming.ok ? {} : incoming.failure))
  assert.equal(incoming.value[0].from.uri, 'main.fake')
  assert.deepEqual(incoming.value[0].fromRanges, [
    { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
    { start: { line: 3, character: 1 }, end: { line: 3, character: 2 } },
  ])
  const outgoing = await h.feature('callHierarchyOutgoingCalls', {
    request: { item: prepared.value[1] },
  })
  assert.equal(outgoing.ok, true, JSON.stringify(outgoing.ok ? {} : outgoing.failure))
  assert.equal(outgoing.value[0].to.uri, 'a.fakelang')
  const outgoingReq = requestsOf(h.logPath, 'callHierarchy/outgoingCalls')[0]
  assert.equal(outgoingReq.params.item.kind, 6)
  assert.equal(outgoingReq.params.item.uri, `${pathToFileURL(h.root).href}/caller.fake`)
  assert.equal(outgoingReq.params.item.name, 'FakeClass.method')

  const typePrepared = await h.feature('typeHierarchyPrepare')
  assert.equal(typePrepared.ok, true, JSON.stringify(typePrepared.ok ? {} : typePrepared.failure))
  assert.deepEqual(typePrepared.value[0].data, { id: 'type-1' })
  const supertypes = await h.feature('typeHierarchySupertypes', {
    request: { item: typePrepared.value[0] },
  })
  assert.equal(supertypes.ok, true, JSON.stringify(supertypes.ok ? {} : supertypes.failure))
  assert.equal(supertypes.value[0].uri, 'super.fake')
  const subtypes = await h.feature('typeHierarchySubtypes', {
    request: { item: typePrepared.value[0] },
  })
  assert.equal(subtypes.ok, true, JSON.stringify(subtypes.ok ? {} : subtypes.failure))
  assert.deepEqual(subtypes.value[0].data, { id: 'sub-1' })
  assert.equal(h.execution.starts.length, 1, 'all hierarchy requests share one lazily-started session')

  // manifest / provider 未声明 hierarchy：resolver 不可见、不启动进程、不请求
  const withoutHierarchy = FEATURE_IDS.filter((id) => !/Hierarchy/u.test(id))
  const missing = makeLspPlatform(t, { features: withoutHierarchy })
  assert.deepEqual([...missing.platform.resolveFeatureProviders('callHierarchyPrepare', 1, LANG)], [])
  assert.deepEqual([...missing.platform.resolveFeatureProviders('typeHierarchySubtypes', 1, LANG)], [])
  const undeclared = await missing.feature('callHierarchyPrepare')
  assert.equal(undeclared.ok, false)
  assert.equal(undeclared.failure.code, 'unsupported')
  assert.equal(missing.execution.starts.length, 0)
  assert.equal(fs.existsSync(missing.logPath), false)
})

test('unsupported after handshake: first request fails with providerId + narrowed capability set; later resolver excludes it; no fallback/source switch', async (t) => {
  const h = makeLspPlatform(t, { args: ['--without=hover,semanticTokens'] })
  const pid = h.providerId
  // 请求前声明里包含 hover，resolver 暂时看得见
  assert.deepEqual([...h.platform.resolveFeatureProviders('hover', 1, LANG)], [pid])

  // 首个请求 hover：握手发现服务端没能力 → onCapabilities 收窄 → 引擎抛 unsupported（带 providerId）
  const firstHover = await h.feature('hover')
  assert.equal(firstHover.ok, false)
  assert.deepEqual(failureShape(firstHover.failure), { code: 'unsupported', providerId: pid })
  assert.equal(h.execution.starts.length, 1)
  assert.equal(h.callbackCalls.length, 1)
  const narrowed = h.callbackCalls[0].effective.map((ref) => ref.id)
  assert.deepEqual(narrowed, FEATURE_IDS.filter((id) => id !== 'hover' && id !== 'semanticTokens'))
  assert.equal(h.callbackCalls[0].serverCapabilities.hoverProvider, undefined)

  // reportProviderHealth 已生效：resolver 不再选它；provider 仍健康
  assert.deepEqual([...h.platform.resolveFeatureProviders('hover', 1, LANG)], [])
  assert.deepEqual([...h.platform.resolveFeatureProviders('semanticTokens', 1, LANG)], [])
  assert.deepEqual([...h.platform.resolveFeatureProviders('definition', 1, LANG)], [pid])
  assert.equal(h.platform.providerStatus(pid).healthy, true)
  assert.equal(h.platform.providerStatus(pid).effectiveFeatures.length, FEATURE_IDS.length - 2)

  // 再请求 hover：内核解析阶段就拒绝（不伪造成空结果、不换源、不启动新进程）
  const secondHover = await h.feature('hover')
  assert.equal(secondHover.ok, false)
  assert.equal(secondHover.failure.code, 'unsupported')
  assert.equal(h.execution.starts.length, 1)
  assert.equal(requestsOf(h.logPath, 'textDocument/hover').length, 0)

  // 同一会话照常服务剩余能力
  const definition = await h.feature('definition')
  assert.equal(definition.ok, true)
  assert.equal(definition.value[0].uri, 'a.fakelang')
  const semantic = await h.feature('semanticTokens')
  assert.equal(semantic.ok, false)
  assert.equal(semantic.failure.code, 'unsupported')
  assert.equal(requestsOf(h.logPath, 'textDocument/semanticTokens/full').length, 0)
  assert.equal(requestsOf(h.logPath, 'initialize').length, 1)
})

test('rename and codeActions resource operations preview/apply/revert through WorkspaceEditGateway', async (t) => {
  const h = makeLspPlatform(t, { docs: makeDocumentSource({ 'a.fakelang': 'fake line\n' }) })
  const initial = { 'a.fakelang': 'fake line\n', 'old.fake': 'old body\n', 'gone.fake': 'gone body\n' }
  const host = createMemoryWorkspaceHost(initial)
  const gateway = new WorkspaceEditGateway(host)

  // rename → WorkspaceEdit v2（文本编辑 + create/rename/delete 资源操作）
  const rename = await h.feature('rename')
  assert.equal(rename.ok, true)
  const renameEdit = rename.value
  assert.deepEqual(renameEdit, {
    changes: [
      {
        uri: 'a.fakelang',
        version: 1,
        edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: 'renamed' }],
      },
    ],
    resourceOperations: [
      { kind: 'create', uri: 'generated/new.fake', overwrite: true },
      { kind: 'rename', oldUri: 'old.fake', newUri: 'new.fake' },
      { kind: 'delete', uri: 'gone.fake' },
    ],
  })

  const renamePreview = await gateway.preview(renameEdit)
  assert.equal(renamePreview.ok, true)
  assert.deepEqual(
    renamePreview.files.map((file) => [file.uri, file.kind]),
    [
      ['a.fakelang', 'modify'],
      ['generated/new.fake', 'create'],
      ['new.fake', 'rename'],
      ['gone.fake', 'delete'],
    ],
  )
  assert.deepEqual(host.snapshot(), initial, 'preview is read-only')

  const renameApplied = await gateway.apply(renameEdit)
  assert.equal(renameApplied.ok, true)
  assert.ok(renameApplied.token.length > 0)
  assert.deepEqual(
    renameApplied.journal.entries.map((entry) => entry.kind),
    ['write', 'create', 'rename', 'delete'],
  )
  assert.deepEqual(host.snapshot(), {
    'a.fakelang': 'renamed line\n',
    'generated/new.fake': '',
    'new.fake': 'old body\n',
  })
  const renameReverted = await gateway.revert(renameApplied.token)
  assert.deepEqual(renameReverted, { ok: true, issues: [] })
  assert.deepEqual(host.snapshot(), initial, 'revert restores text and every resource operation')
  // 同一 token 重复回滚 → 可读 unknown-token
  const again = await gateway.revert(renameApplied.token)
  assert.equal(again.ok, false)
  assert.equal(again.issues[0].code, 'unknown-token')

  // codeActions → aggregate 结果里带 edit 的 CodeAction 同样可预览/应用/回滚
  const actions = await h.feature('codeActions')
  assert.equal(actions.ok, true)
  const fix = actions.value.find((action) => action.title === 'Fix fake')
  assert.ok(fix !== undefined)
  assert.deepEqual(fix.edit, {
    changes: [
      {
        uri: 'a.fakelang',
        version: 1,
        edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: 'fixed' }],
      },
    ],
    resourceOperations: [{ kind: 'create', uri: 'generated/action.fake' }],
  })
  // 上一笔事务已把 a.fakelang 的版本推进到 2；这笔 action 的 edit 基于版本 1，
  // 用新的 host/gateway 模拟“重新打开后的文档版本 1”的独立事务。
  const actionHost = createMemoryWorkspaceHost(initial)
  const actionGateway = new WorkspaceEditGateway(actionHost)
  const actionPreview = await actionGateway.preview(fix.edit)
  assert.equal(actionPreview.ok, true)
  assert.deepEqual(
    actionPreview.files.map((file) => [file.uri, file.kind]),
    [
      ['a.fakelang', 'modify'],
      ['generated/action.fake', 'create'],
    ],
  )
  const actionApplied = await actionGateway.apply(fix.edit)
  assert.equal(actionApplied.ok, true)
  assert.equal(actionHost.files.get('a.fakelang'), 'fixed line\n')
  assert.equal(actionHost.files.get('generated/action.fake'), '')
  assert.deepEqual(await actionGateway.revert(actionApplied.token), { ok: true, issues: [] })
  assert.deepEqual(actionHost.snapshot(), initial)
})

test('push-only diagnostics through the platform: cached publishDiagnostics, replacement on didChange, providerId stamped', async (t) => {
  const h = makeLspPlatform(t, { args: ['--diagnostics=push'] })
  const pid = h.providerId
  assert.equal((await h.feature('definition')).ok, true)
  const first = await h.feature('diagnostics')
  assert.equal(first.ok, true, JSON.stringify(first.failure))
  assert.equal(first.strategy, 'aggregate')
  assert.equal(first.providers[0], pid)
  assert.deepEqual(
    first.value.map((diagnostic) => [diagnostic.severity, diagnostic.message, diagnostic.providerId]),
    [
      ['error', 'push error v1', pid],
      ['warning', 'push warning v1', pid],
      ['information', 'push info v1', pid],
      ['hint', 'push hint v1', pid],
    ],
  )
  assert.equal(first.value[0].uri, 'a.fakelang')
  assert.equal(requestsOf(h.logPath, 'textDocument/diagnostic').length, 0, 'no pull request for push-only server')

  // 修改文档 → 下一次请求触发 didChange（全量）→ server 重新 publish → 缓存替换
  h.docs.write('a.fakelang', 'changed line\n')
  assert.equal((await h.feature('hover')).ok, true)
  const second = await h.feature('diagnostics')
  assert.equal(second.ok, true)
  assert.equal(second.value.length, 4)
  assert.equal(second.value[0].message, 'push error v2')
  const didChange = notificationsOf(h.logPath, 'textDocument/didChange')
  assert.equal(didChange.length, 1)
  assert.deepEqual(didChange[0].params, {
    textDocument: { uri: `${pathToFileURL(h.root).href}/a.fakelang`, version: 2 },
    contentChanges: [{ text: 'changed line\n' }],
  })
  assert.equal(h.platform.providerStatus(pid).effectiveFeatures.length, FEATURE_IDS.length, 'push diagnostics still counted as supported')
  assert.deepEqual([...h.platform.resolveFeatureProviders('diagnostics', 1, LANG)], [pid])
})

test('document overlay: LSP receives unsaved buffer text via didOpen/didChange, stays sticky, versions are local int32 counters', async (t) => {
  const h = makeLspPlatform(t, {
    args: ['--diagnostics=push'],
    initialDocs: { 'a.fakelang': 'disk source\n', 'b.fakelang': 'other disk\n' },
  })
  const docUri = (file) => `${pathToFileURL(h.root).href}/${file}`
  const largeVersion = 1_798_208_984_572 // 毫秒时间戳，超过 LSP int32

  // ① overlay 与磁盘不同：服务端 didOpen 收到 overlay 文本，版本用会话本地计数器（1）。
  const formatting = await h.feature('formatting', {
    document: { uri: 'a.fakelang', text: 'overlay one\n', version: largeVersion },
  })
  assert.equal(formatting.ok, true, JSON.stringify(formatting.failure))
  let didOpens = notificationsOf(h.logPath, 'textDocument/didOpen')
  assert.equal(didOpens.length, 1)
  assert.deepEqual(didOpens[0].params.textDocument, {
    uri: docUri('a.fakelang'),
    languageId: 'fake-lsp-lang',
    version: 1,
    text: 'overlay one\n',
  })
  assert.equal(h.docs.calls.some((call) => call.uri === 'a.fakelang'), false, 'overlay 请求不读磁盘文档源')

  // ② 新的 overlay 文本/版本：didChange 全量；版本仍由本地计数器给出（2），不是客户端大版本号。
  const hover = await h.feature('hover', {
    document: { uri: 'a.fakelang', text: 'overlay two\n', version: largeVersion + 1 },
  })
  assert.equal(hover.ok, true)
  let didChanges = notificationsOf(h.logPath, 'textDocument/didChange')
  assert.equal(didChanges.length, 1)
  assert.deepEqual(didChanges[0].params, {
    textDocument: { uri: docUri('a.fakelang'), version: 2 },
    contentChanges: [{ text: 'overlay two\n' }],
  })

  // ③ 不带 document 的后续请求仍用最近 overlay（不回落磁盘）、不重复 didChange；
  //    push 诊断看到的是服务端当前文档版本（v2），证明 didChange 已生效。
  const diagnostics = await h.feature('diagnostics')
  assert.equal(diagnostics.ok, true, JSON.stringify(diagnostics.failure))
  assert.equal(diagnostics.value[0].message, 'push error v2')
  assert.equal(notificationsOf(h.logPath, 'textDocument/didChange').length, 1)
  assert.equal(h.docs.calls.some((call) => call.uri === 'a.fakelang'), false)
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen').length, 1)

  // ④ 从未 overlay 的另一个 URI 继续走磁盘源（旧逻辑不变）；本地版本继续递增（3）。
  const diskHover = await h.feature('hover', { uri: 'b.fakelang', request: validRequest('hover', 'b.fakelang') })
  assert.equal(diskHover.ok, true)
  didOpens = notificationsOf(h.logPath, 'textDocument/didOpen')
  assert.equal(didOpens.length, 2)
  assert.equal(didOpens[1].params.textDocument.uri, docUri('b.fakelang'))
  assert.equal(didOpens[1].params.textDocument.text, 'other disk\n')
  assert.equal(didOpens[1].params.textDocument.version, 3)
  assert.equal(h.docs.calls.some((call) => call.uri === 'b.fakelang'), true)

  // ⑤ a.fakelang 的 overlay 仍保留：不带 document 的请求也不读盘、不发通知。
  await h.feature('hover', { request: validRequest('hover', 'a.fakelang') })
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen').length, 2)
  assert.equal(notificationsOf(h.logPath, 'textDocument/didChange').length, 1)
  assert.equal(h.docs.calls.some((call) => call.uri === 'a.fakelang'), false)

  // ⑥ 再带 overlay（版本号变化/内容变化）→ didChange v4；push 诊断版本随之变为 v4。
  const next = await h.feature('hover', {
    document: { uri: 'a.fakelang', text: 'overlay three\n', version: 10 },
  })
  assert.equal(next.ok, true)
  didChanges = notificationsOf(h.logPath, 'textDocument/didChange')
  assert.equal(didChanges.length, 2)
  assert.deepEqual(didChanges[1].params.textDocument, { uri: docUri('a.fakelang'), version: 4 })
  assert.deepEqual(didChanges[1].params.contentChanges, [{ text: 'overlay three\n' }])
  const latest = await h.feature('diagnostics')
  assert.equal(latest.ok, true)
  assert.equal(latest.value[0].message, 'push error v4')

  // ⑦ document.uri 与 request.uri 不一致：内核直接 invalid-request，不触达服务端。
  const mismatch = await h.feature('hover', {
    document: { uri: 'b.fakelang', text: 'wrong target\n' },
  })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.failure.code, 'invalid-request')
  assert.equal(requestsOf(h.logPath, 'textDocument/hover').length, 4)
})

test('cancellation via caller signal and timeout through requestFeature: $/cancelRequest sent, providerId stays attached, session survives', async (t) => {
  const h = makeLspPlatform(t, { args: ['--hang=textDocument/hover'] })
  const pid = h.providerId
  assert.equal((await h.feature('definition')).ok, true)

  // ① 调用方 AbortSignal
  const controller = new AbortController()
  const cancelledPromise = h.feature('hover', { signal: controller.signal, timeoutMs: 5000 })
  const hoverRecv = await waitForLog(
    h.logPath,
    (line) => line.dir === 'recv' && line.message?.method === 'textDocument/hover',
    { label: 'first hover reaching server' },
  )
  const firstHoverId = hoverRecv.message.id
  controller.abort()
  const cancelled = await cancelledPromise
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.failure.code, 'cancelled')
  assert.equal(cancelled.failure.providerId, pid)
  await waitForLog(
    h.logPath,
    (line) => line.dir === 'recv' && line.message?.method === '$/cancelRequest' && line.message.params?.id === firstHoverId,
    { label: '$/cancelRequest after abort' },
  )

  // ② 内核 timeoutMs → abort 内部 signal → 引擎发 cancelRequest → failure timeout
  const timedOut = await h.feature('hover', { timeoutMs: 120 })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.failure.code, 'timeout')
  assert.equal(timedOut.failure.providerId, pid)
  const hoverRequests = requestsOf(h.logPath, 'textDocument/hover')
  assert.equal(hoverRequests.length, 2)
  const secondHoverId = hoverRequests[1].id
  await waitForLog(
    h.logPath,
    (line) => line.dir === 'recv' && line.message?.method === '$/cancelRequest' && line.message.params?.id === secondHoverId,
    { label: '$/cancelRequest after kernel timeout' },
  )
  assert.equal(h.execution.starts.length, 1, 'cancel/timeout does not restart the server')
  assert.equal(h.platform.providerStatus(pid).state, 'ready')

  // 取消/超时之后会话照常服务其它 feature
  const definition = await h.feature('definition')
  assert.equal(definition.ok, true)
  assert.equal(definition.value[0].uri, 'a.fakelang')

  // ③ 引擎自身 requestTimeoutMs（调用方不设 timeoutMs）：engine 兜底超时 → failure timeout 带 providerId
  const h2 = makeLspPlatform(t, { args: ['--hang=textDocument/hover'], requestTimeoutMs: 120 })
  const engineTimeout = await h2.feature('hover')
  assert.equal(engineTimeout.ok, false)
  assert.equal(engineTimeout.failure.code, 'timeout')
  assert.equal(engineTimeout.failure.providerId, h2.providerId)
  await waitForLog(
    h2.logPath,
    (line) => line.dir === 'recv' && line.message?.method === '$/cancelRequest',
    { label: '$/cancelRequest after engine timeout' },
  )
  assert.equal(h2.execution.starts.length, 1)
  const afterTimeout = await h2.feature('definition')
  assert.equal(afterTimeout.ok, true)
})

test('two language servers for one language: priority then user order routing, lazy per provider, aggregate diagnostics keeps both sources', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const docs = makeDocumentSource({ 'a.fakelang': 'fake line\n' })
  const logA = path.join(workspace.root, '.logs', 'a.jsonl')
  const logB = path.join(workspace.root, '.logs', 'b.jsonl')
  const providerA = makeFakeLspProvider({ packId: 'pack-a', localId: 'server', logPath: logA })
  const providerB = makeFakeLspProvider({ packId: 'pack-b', localId: 'server', logPath: logB })
  // B 优先级更高
  const descriptorB = { ...providerB.descriptor, priority: 30 }
  const implementationB = { ...providerB.implementation, priority: 30 }
  const platform = new LanguagePlatform({ ports: { execution: execution.port } })
  const engine = attachLspEngine(platform, { execution: execution.port, documents: docs.documentSource })
  const disposers = [
    platform.registerManifest(makeManifest({ packId: 'pack-a', languageId: LANG })),
    platform.registerManifest(makeManifest({ packId: 'pack-b', languageId: LANG })),
    platform.registerLanguage(makeLanguage(LANG), { packId: 'pack-a' }),
    platform.registerProvider({
      descriptor: providerA.descriptor,
      implementation: providerA.implementation,
      packId: 'pack-a',
      permissions: ['process.exec'],
    }),
    platform.registerProvider({
      descriptor: descriptorB,
      implementation: implementationB,
      packId: 'pack-b',
      permissions: ['process.exec'],
    }),
  ]
  t.after(async () => {
    for (const dispose of [...disposers].reverse()) dispose()
    platform.dispose()
    await engine.disposeAll()
    workspace.cleanup()
  })
  const idA = providerA.providerId
  const idB = descriptorB.id
  const feature = (name, extra = {}) =>
    platform.requestFeature({
      root: workspace.root,
      feature: name,
      languageId: LANG,
      request: validRequest(name),
      signal: ROOT_SIGNAL,
      ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
    })

  // 解析顺序：primary 只取第一个（优先级高的 B）；aggregate 返回全部候选（B 在前）；都没有启动进程
  assert.deepEqual([...platform.resolveFeatureProviders('hover', 1, LANG)], [idB])
  assert.deepEqual([...platform.resolveFeatureProviders('diagnostics', 1, LANG)], [idB, idA])
  assert.equal(execution.starts.length, 0)

  // 请求 hover（primary）只启动并请求 B；A 保持未启动（懒启动按 provider 独立）
  const hoverB = await feature('hover')
  assert.equal(hoverB.ok, true)
  assert.deepEqual(hoverB.providers, [idB])
  assert.equal(execution.starts.length, 1)
  assert.equal(providerA.resolveContexts.length, 0)
  assert.equal(providerB.resolveContexts.length, 1)
  assert.equal(platform.providerStatus(idB).state, 'ready')
  assert.notEqual(platform.providerStatus(idA), undefined)
  assert.equal(platform.providerStatus(idA).requestCount, 0)

  // 用户显式顺序把 A 放到前面 → 后续请求路由到 A，并单独懒启动 A 的进程
  platform.setUserOrder(LANG, [idA, idB])
  assert.deepEqual([...platform.resolveFeatureProviders('hover', 1, LANG)], [idA])
  assert.deepEqual([...platform.resolveFeatureProviders('diagnostics', 1, LANG)], [idA, idB])
  const hoverA = await feature('hover')
  assert.equal(hoverA.ok, true)
  assert.deepEqual(hoverA.providers, [idA])
  assert.equal(execution.starts.length, 2)
  assert.equal(providerA.resolveContexts.length, 1)
  assert.equal(platform.providerStatus(idA).state, 'ready')
  assert.equal(platform.providerStatus(idB).state, 'ready')

  // 聚合 feature diagnostics：按用户顺序询问两台 server，结果带各自 providerId
  const diagnostics = await feature('diagnostics')
  assert.equal(diagnostics.ok, true, JSON.stringify(diagnostics.failure))
  assert.equal(diagnostics.strategy, 'aggregate')
  assert.deepEqual(diagnostics.providers, [idA, idB])
  assert.equal(diagnostics.value.length, 8)
  const byProvider = (id) => diagnostics.value.filter((diagnostic) => diagnostic.providerId === id)
  assert.equal(byProvider(idA).length, 4)
  assert.equal(byProvider(idB).length, 4)
  assert.deepEqual(byProvider(idA).map((diagnostic) => diagnostic.message), ['pull error', 'pull warning', 'pull info', 'pull hint'])
  assert.deepEqual(byProvider(idB).map((diagnostic) => diagnostic.severity), ['error', 'warning', 'information', 'hint'])
  assert.equal(new Set(diagnostics.value.map((diagnostic) => diagnostic.providerId)).size, 2)
  assert.equal(execution.starts.length, 2, 'both servers were already started; no extra processes')

  // 只销毁 A 的会话：B 仍在，A 可被下次请求重新拉起
  const disposed = await engine.disposeProvider(idA, workspace.root)
  assert.equal(disposed, 1)
  assert.equal(engine.sessionStatus(idA, workspace.root), undefined)
  assert.equal(engine.sessionStatus(idB, workspace.root).state, 'ready')
  await waitForLog(logA, (line) => line.dir === 'lifecycle' && line.event === 'exit', { label: 'server A exit' })
  assert.equal(readLog(logB).filter((line) => line.dir === 'lifecycle' && line.event === 'exit').length, 0)
  // 用户顺序仍是 A 优先 → 下次 hover 重新启动 A（第三次 start）
  const hoverAgain = await feature('hover')
  assert.equal(hoverAgain.ok, true)
  assert.deepEqual(hoverAgain.providers, [idA])
  assert.equal(execution.starts.length, 3)
})

test('resolveServer undefined → not-installed failure through platform (no fallback); engine still retryable directly', async (t) => {
  const h = makeLspPlatform(t, { resolveServer: async () => undefined })
  const pid = h.providerId
  const result = await h.feature('hover')
  assert.equal(result.ok, false)
  assert.deepEqual(failureShape(result.failure), { code: 'not-installed', providerId: pid })
  assert.match(result.failure.message, /not installed/u)
  assert.equal(h.execution.starts.length, 0)
  assert.equal(h.platform.providerStatus(pid).healthy, true, 'transient start failure does not permanently mark the provider unhealthy')
  assert.equal(h.platform.providerStatus(pid).lastError.code, 'not-installed')

  // 用同一 engine 直接再请求：provider 仍可被重试（resolveServer 仍 undefined → 仍 not-installed）
  const retried = await failureOfCall(
    h.engine.request(h.provider.implementation, 'hover', 1, validRequest('hover'), makeCallContext(pid, h.root).context),
  )
  assert.equal(retried.code, 'not-installed')
  assert.equal(h.provider.resolveContexts.length, 2, 'resolveServer is retried on every new request after a failed start')
  assert.equal(h.execution.starts.length, 0)
})

test('multi-root: platform feature requests open per-root sessions and read the matching workspace documents', async (t) => {
  const workspaceA = makeTempWorkspace()
  const workspaceB = makeTempWorkspace()
  fs.writeFileSync(path.join(workspaceA.root, 'a.fakelang'), 'alpha fake\n')
  fs.writeFileSync(path.join(workspaceB.root, 'a.fakelang'), 'beta fake\n')
  const logA = path.join(workspaceA.root, '.logs', 'server.jsonl')
  const logB = path.join(workspaceB.root, '.logs', 'server.jsonl')
  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({
    logPath: logA,
    resolveServer: (context) => ({
      command: process.execPath,
      args: [SERVER_PATH, `--log=${context.root === workspaceA.root ? logA : logB}`],
      env: {},
      languageIdMap: { [LANG]: 'fake-lsp-lang' },
      initializationOptions: { token: 'init-token' },
    }),
  })
  const platform = new LanguagePlatform({ ports: { execution: execution.port } })
  const engine = attachLspEngine(platform, {
    execution: execution.port,
    documents: lspDocumentSourceFromNode(workspaceA.root),
  })
  const manifest = makeManifest({ packId: provider.packId, languageId: LANG })
  const disposers = [
    platform.registerManifest(manifest),
    platform.registerLanguage(makeLanguage(LANG), { packId: provider.packId }),
    platform.registerProvider({
      descriptor: provider.descriptor,
      implementation: provider.implementation,
      packId: provider.packId,
      permissions: manifest.permissions,
    }),
  ]
  t.after(async () => {
    for (const dispose of [...disposers].reverse()) dispose()
    platform.dispose()
    await engine.disposeAll()
    workspaceA.cleanup()
    workspaceB.cleanup()
  })
  const feature = (root, extra = {}) =>
    platform.requestFeature({
      root,
      feature: 'hover',
      languageId: LANG,
      request: validRequest('hover'),
      signal: ROOT_SIGNAL,
      ...(extra.document === undefined ? {} : { document: extra.document }),
    })

  const resultA = await feature(workspaceA.root)
  const resultB = await feature(workspaceB.root)
  assert.equal(resultA.ok, true, JSON.stringify(resultA.failure))
  assert.equal(resultB.ok, true, JSON.stringify(resultB.failure))
  assert.equal(execution.starts.length, 2)
  assert.equal(execution.starts[0].request.cwd, workspaceA.root)
  assert.equal(execution.starts[1].request.cwd, workspaceB.root)
  assert.equal(requestsOf(logA, 'initialize')[0].params.rootPath, workspaceA.root)
  assert.equal(requestsOf(logB, 'initialize')[0].params.rootPath, workspaceB.root)
  assert.equal(notificationsOf(logA, 'textDocument/didOpen')[0].params.textDocument.text, 'alpha fake\n')
  assert.equal(notificationsOf(logB, 'textDocument/didOpen')[0].params.textDocument.text, 'beta fake\n')
  assert.equal(engine.sessionStatus(provider.providerId, workspaceA.root).state, 'ready')
  assert.equal(engine.sessionStatus(provider.providerId, workspaceB.root).state, 'ready')

  // B 根 overlay 优先于 B 磁盘文档且不污染 A 根会话。
  const overlay = await feature(workspaceB.root, { document: { uri: 'a.fakelang', text: 'overlay beta\n' } })
  assert.equal(overlay.ok, true, JSON.stringify(overlay.failure))
  assert.deepEqual(
    notificationsOf(logB, 'textDocument/didChange').map((item) => item.params.contentChanges[0].text),
    ['overlay beta\n'],
  )
  assert.equal(notificationsOf(logA, 'textDocument/didChange').length, 0)
})
