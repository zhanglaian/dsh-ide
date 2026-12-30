/**
 * v2 LSP 引擎测试（真实 Node 子进程假 server + child_process ExecutionPort 适配器）。
 *
 * 覆盖：懒启动、initialize 握手参数与能力收窄、全部 feature 的端到端映射、pull/push
 * 诊断缓存、取消（caller AbortSignal）/引擎超时（发 $/cancelRequest 并清理）、server→client
 * 请求（workspace/configuration 三种设置来源、registerCapability、workspaceFolders、未知方法 -32601）、
 * resolveServer 缺失/抛错/重试、握手失败重试、崩溃后 pending 拒绝与会话重建、invalid-response、
 * 文档同步（didOpen/didChange/didClose、version、languageIdMap、无文档源回退）、并发握手共享、
 * 空闲回收与 dispose/sessionStatus。
 *
 * 依赖 lead 统一编译后的 `../lib/host/lsp/index.js`。测试不写仓库 lib。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { FEATURE_IDS, ProviderError, validateFeatureResponse } from '@zhangzhian/dsh-ide-shared/language-v2'
import { FEATURE_LSP_METHODS, LanguageServerEngine, LspSession } from '../lib/host/lsp/index.js'
import { lspDocumentSourceFromNode } from '../lib/host/ports.js'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'
import {
  SERVER_PATH,
  failureOfCall,
  makeCallContext,
  makeDocumentSource,
  makeFakeLspProvider,
  makeTempWorkspace,
  notificationsOf,
  readLog,
  requestsOf,
  responsesOf,
  sentNotificationsOf,
  validRequest,
  waitFor,
  waitForLog,
} from './fixtures/lsp-helpers.mjs'

/** 建一套隔离的 engine + provider + 假 server + 文档源；t.after 统一清理。 */
function makeHarness(t, options = {}) {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const docs = options.documentBundle ?? makeDocumentSource(options.initialDocs)
  const provider = makeFakeLspProvider({
    logPath: workspace.logPath,
    args: options.args ?? [],
    env: options.env ?? {},
    settings: options.settings,
    features: options.features,
    languageIdMap: options.languageIdMap,
    initializationOptions: options.initializationOptions,
    resolveServer: options.resolveServer,
  })
  const capabilitiesLog = []
  const engine = new LanguageServerEngine({
    execution: execution.port,
    ...(options.noDocuments === true ? {} : { documents: docs.documentSource }),
    ...(options.snippetSupport === undefined ? {} : { snippetSupport: options.snippetSupport }),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    platform: 'test-platform',
    env: options.engineEnv ?? { DSH_TEST_ENV: 'yes' },
    ...(options.settingsFor === undefined ? {} : { settingsFor: options.settingsFor }),
    ...(options.autoInstall === undefined ? {} : { autoInstall: options.autoInstall }),
    onCapabilities: (providerId, effective, serverCapabilities) => {
      capabilitiesLog.push({ providerId, effective, serverCapabilities })
    },
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  return {
    workspace,
    root: workspace.root,
    logPath: workspace.logPath,
    execution,
    docs,
    provider,
    engine,
    actor: provider.implementation,
    providerId: provider.providerId,
    capabilitiesLog,
    call,
  }
}

const initialized = (line) => line.dir === 'recv' && line.message?.method === 'initialize'

test('lazy start: no process before first request; initialize params, didOpen, didChange, sessionStatus, dispose and restart', async (t) => {
  const h = makeHarness(t, { snippetSupport: true })
  assert.equal(h.execution.starts.length, 0, 'no process before first request')
  assert.equal(fs.existsSync(h.logPath), false, 'fake server never started before first request')
  assert.equal(h.engine.sessionStatus(h.providerId, h.root), undefined)
  assert.equal(h.provider.resolveContexts.length, 0)

  // ① 首个请求才 resolveServer → start → initialize → didOpen → hover
  const hover = await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  assert.deepEqual(hover, {
    contents: { kind: 'markdown', value: '**fake hover**' },
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
  })
  assert.equal(h.execution.starts.length, 1)
  assert.equal(h.provider.resolveContexts.length, 1)
  const start = h.execution.starts[0]
  assert.equal(start.request.providerId, h.providerId)
  assert.equal(start.request.command, process.execPath)
  assert.deepEqual(start.request.args, [SERVER_PATH, `--log=${h.logPath}`])
  assert.equal(start.request.cwd, h.root)
  assert.equal(start.request.purpose, 'language-server')

  // resolveServer 上下文：provider/root/languageId/platform/env/settings/log
  const resolveCtx = h.provider.resolveContexts[0]
  assert.equal(resolveCtx.providerId, h.providerId)
  assert.equal(resolveCtx.root, h.root)
  assert.equal(resolveCtx.languageId, 'fakelang')
  assert.equal(resolveCtx.platform, 'test-platform')
  assert.equal(resolveCtx.env.DSH_TEST_ENV, 'yes')
  assert.deepEqual(resolveCtx.settings, {})
  assert.equal(typeof resolveCtx.log, 'function')
  assert.ok(resolveCtx.signal instanceof AbortSignal)

  // initialize 参数
  const initMsg = requestsOf(h.logPath, 'initialize')[0]
  assert.equal(initMsg.params.processId, null)
  assert.deepEqual(initMsg.params.clientInfo, { name: 'dsh-ide-languages', version: '2.0.0' })
  assert.equal(initMsg.params.rootUri, pathToFileURL(h.root).href)
  assert.equal(initMsg.params.rootPath, h.root)
  assert.deepEqual(initMsg.params.workspaceFolders, [{ uri: pathToFileURL(h.root).href, name: path.basename(h.root) }])
  assert.deepEqual(initMsg.params.initializationOptions, { token: 'init-token' })
  const completionCaps = initMsg.params.capabilities.textDocument.completion.completionItem
  assert.equal(completionCaps.snippetSupport, true, 'snippetSupport=true is advertised')

  // didOpen：URI 换域为 file://，languageId 走 languageIdMap，version 是会话本地计数器（1）
  const didOpens = notificationsOf(h.logPath, 'textDocument/didOpen')
  assert.equal(didOpens.length, 1)
  assert.deepEqual(didOpens[0].params, {
    textDocument: {
      uri: `${pathToFileURL(h.root).href}/a.fakelang`,
      languageId: 'fake-lsp-lang',
      version: 1,
      text: 'fake line\n',
    },
  })

  // onCapabilities：声明 ∩ 服务端能力 = 全部 feature
  assert.equal(h.capabilitiesLog.length, 1)
  assert.equal(h.capabilitiesLog[0].providerId, h.providerId)
  assert.deepEqual(h.capabilitiesLog[0].effective, FEATURE_IDS.map((id) => ({ id, version: 1 })))
  assert.equal(h.capabilitiesLog[0].serverCapabilities.hoverProvider, true)

  // 会话状态
  const status = h.engine.sessionStatus(h.providerId, h.root)
  assert.equal(status.providerId, h.providerId)
  assert.equal(status.root, h.root)
  assert.equal(status.languageId, 'fakelang')
  assert.equal(status.state, 'ready')
  assert.equal(status.pid, start.pid)
  assert.equal(status.effectiveFeatures.length, FEATURE_IDS.length)
  assert.equal(status.serverCapabilities.hoverProvider, true)
  assert.equal(h.engine.sessionStatus(h.providerId, '/elsewhere'), undefined)
  assert.equal(h.engine.sessionStatus('other#server', h.root), undefined)

  // ② 同一文档内容未变：不重复 initialize/didOpen/didChange
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  assert.equal(h.execution.starts.length, 1)
  assert.equal(requestsOf(h.logPath, 'initialize').length, 1)
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen').length, 1)
  const sourceReads = h.docs.calls.filter((call) => call.op === 'readFile')
  assert.ok(sourceReads.length >= 1)
  assert.ok(
    sourceReads.every((call) => call.uri === 'a.fakelang' && call.root === h.root),
    'document source receives the session root',
  )
  assert.equal(notificationsOf(h.logPath, 'textDocument/didChange').length, 0)

  // ③ 内容变化 → didChange 全量 + 版本递增
  h.docs.write('a.fakelang', 'changed line\n')
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  const didChanges = notificationsOf(h.logPath, 'textDocument/didChange')
  assert.equal(didChanges.length, 1)
  assert.deepEqual(didChanges[0].params, {
    textDocument: { uri: `${pathToFileURL(h.root).href}/a.fakelang`, version: 2 },
    contentChanges: [{ text: 'changed line\n' }],
  })
  assert.equal(h.execution.starts.length, 1)
  assert.equal(h.capabilitiesLog.length, 1, 'onCapabilities fires once per successful handshake')

  // ④ disposeProvider 清理 → 下次请求重新拉起（懒启动）
  const disposed = await h.engine.disposeProvider(h.providerId, h.root)
  assert.equal(disposed, 1)
  assert.equal(h.engine.sessionStatus(h.providerId, h.root), undefined)
  assert.equal(await h.engine.disposeProvider(h.providerId, h.root), 0)
  await waitFor(() => readLog(h.logPath).some((line) => line.dir === 'lifecycle' && line.event === 'exit'), {
    label: 'fake server exit after dispose',
  })
  await h.engine.request(h.actor, 'definition', 1, validRequest('definition'), h.call.context)
  assert.equal(h.execution.starts.length, 2)
  assert.equal(readLog(h.logPath).filter((line) => line.dir === 'lifecycle' && line.event === 'start').length, 2)
  assert.ok(h.engine.sessionStatus(h.providerId, h.root) !== undefined)
  await h.engine.disposeAll()
  assert.equal(h.engine.sessionStatus(h.providerId, h.root), undefined)
})

test('snippetSupport defaults to false; languageIdMap absent falls back to requested languageId; versions increment without versionOf', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({ logPath: workspace.logPath, languageIdMap: {} })
  const docs = makeDocumentSource({ 'a.fakelang': 'one\n' })
  // 只有 readFile 的文档源：没有 versionOf → 版本从 1 递增
  const documents = { readFile: (uri) => docs.documentSource.readFile(uri) }
  const engine = new LanguageServerEngine({ execution: execution.port, documents })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  const init = requestsOf(workspace.logPath, 'initialize')[0]
  assert.equal(init.params.capabilities.textDocument.completion.completionItem.snippetSupport, false)
  assert.deepEqual(init.params.initializationOptions, { token: 'init-token' })
  const opened = notificationsOf(workspace.logPath, 'textDocument/didOpen')[0]
  assert.equal(opened.params.textDocument.languageId, 'fakelang')
  assert.equal(opened.params.textDocument.version, 1)
  docs.write('a.fakelang', 'two\n')
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  const changed = notificationsOf(workspace.logPath, 'textDocument/didChange')[0]
  assert.equal(changed.params.textDocument.version, 2)
  assert.deepEqual(changed.params.contentChanges, [{ text: 'two\n' }])
})

test('document versions are session-local int32 counters: huge versionOf / document.version are never sent to the server', async (t) => {
  const huge = 1_798_208_984_572
  const docs = makeDocumentSource({ 'a.fakelang': 'one\n' }, { 'a.fakelang': huge })
  const h = makeHarness(t, { documentBundle: docs })
  const request = (document) =>
    h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context, document)

  await request(undefined)
  docs.write('a.fakelang', 'two\n')
  await request(undefined)
  // overlay 携带毫秒时间戳版本：只作为变化信号，LSP version 仍是本地计数器。
  await request({ uri: 'a.fakelang', text: 'three\n', version: huge })
  // 内容相同但客户端版本变化 → didChange，本地版本继续递增。
  await request({ uri: 'a.fakelang', text: 'three\n', version: huge + 1 })

  const opens = notificationsOf(h.logPath, 'textDocument/didOpen')
  const changes = notificationsOf(h.logPath, 'textDocument/didChange')
  assert.equal(opens.length, 1)
  assert.equal(opens[0].params.textDocument.version, 1)
  assert.equal(changes.length, 3)
  assert.deepEqual(
    changes.map((item) => [item.params.textDocument.version, item.params.contentChanges[0].text]),
    [
      [2, 'two\n'],
      [3, 'three\n'],
      [4, 'three\n'],
    ],
  )
  for (const message of [...opens, ...changes]) {
    const version = message.params.textDocument.version
    assert.ok(Number.isInteger(version) && version >= 0 && version <= 0x7fffffff, `version ${version} must fit LSP int32`)
  }
  assert.equal(docs.calls.some((call) => call.op === 'versionOf'), false, 'versionOf 不再进入 LSP 版本')

  // 引擎直连也校验 document.uri 必须等于 request.uri。
  const mismatch = await failureOfCall(
    request({ uri: 'b.fakelang', text: 'wrong\n' }),
  )
  assert.equal(mismatch.code, 'invalid-request')
  assert.equal(mismatch.providerId, h.providerId)
})

test('capability narrowing after handshake: missing server capability → unsupported with providerId; declared subset never spawns', async (t) => {
  const h = makeHarness(t, { args: ['--without=hover,semanticTokens'] })
  // 首个请求就是服务端缺失的能力：先握手 → onCapabilities 收窄 → 再 unsupported（不伪造空结果）
  const hoverFailure = await failureOfCall(
    h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context),
  )
  assert.equal(hoverFailure.providerId, h.providerId)
  assert.equal(hoverFailure.domain, 'lsp')
  assert.equal(hoverFailure.code, 'unsupported')
  assert.equal(h.execution.starts.length, 1)
  const effectiveIds = h.capabilitiesLog[0].effective.map((ref) => ref.id)
  assert.deepEqual(effectiveIds, FEATURE_IDS.filter((id) => id !== 'hover' && id !== 'semanticTokens'))
  assert.equal(h.engine.sessionStatus(h.providerId, h.root).effectiveFeatures.length, FEATURE_IDS.length - 2)

  // 会话仍然可用；同一进程服务其它能力；缺失能力仍 unsupported 且不再启动新进程
  const definition = await h.engine.request(h.actor, 'definition', 1, validRequest('definition'), h.call.context)
  assert.equal(definition[0].uri, 'a.fakelang')
  const semanticFailure = await failureOfCall(
    h.engine.request(h.actor, 'semanticTokens', 1, validRequest('semanticTokens'), h.call.context),
  )
  assert.equal(semanticFailure.code, 'unsupported')
  assert.equal(semanticFailure.providerId, h.providerId)
  assert.equal(h.execution.starts.length, 1)
  assert.equal(requestsOf(h.logPath, 'textDocument/semanticTokens/full').length, 0)
  assert.equal(requestsOf(h.logPath, 'initialize').length, 1)

  // provider 自己没声明的 feature：不启动进程、直接 unsupported
  const partial = makeHarness(t, { features: ['definition'] })
  const undeclared = await failureOfCall(
    partial.engine.request(partial.actor, 'hover', 1, validRequest('hover'), partial.call.context),
  )
  assert.deepEqual(
    { providerId: undeclared.providerId, domain: undeclared.domain, code: undeclared.code },
    { providerId: partial.providerId, domain: 'lsp', code: 'unsupported' },
  )
  assert.equal(partial.execution.starts.length, 0)
  assert.equal(fs.existsSync(partial.logPath), false)
  assert.equal(partial.provider.resolveContexts.length, 0)

  // 版本不匹配 → invalid-request（不启动）；请求形状非法 → invalid-request
  const wrongVersion = await failureOfCall(
    partial.engine.request(partial.actor, 'definition', 2, validRequest('definition'), partial.call.context),
  )
  assert.equal(wrongVersion.code, 'invalid-request')
  assert.equal(wrongVersion.providerId, partial.providerId)
  assert.equal(partial.execution.starts.length, 0)

  const badShape = await failureOfCall(
    partial.engine.request(partial.actor, 'definition', 1, { uri: 'a.fakelang' }, partial.call.context),
  )
  assert.equal(badShape.code, 'invalid-request')
  assert.equal(badShape.providerId, partial.providerId)
  assert.equal(partial.execution.starts.length, 1, 'shape validation happens after session start (session already created)')
})

test('all features route to the right LSP method and produce valid DTOs (pull diagnostics)', async (t) => {
  const h = makeHarness(t)
  const results = {}
  for (const feature of FEATURE_IDS) {
    const result = await h.engine.request(h.actor, feature, 1, validRequest(feature), h.call.context)
    assert.equal(validateFeatureResponse(feature, 1, result), undefined, `${feature} response must pass shared validation`)
    results[feature] = result
  }
  assert.equal(h.execution.starts.length, 1, 'one process for all features')
  assert.equal(requestsOf(h.logPath, 'initialize').length, 1)
  const requestedMethods = new Set(requestsOf(h.logPath).map((message) => message.method))
  for (const feature of FEATURE_IDS) {
    if (feature === 'diagnostics') continue
    assert.ok(requestedMethods.has(FEATURE_LSP_METHODS[feature]), `expected ${FEATURE_LSP_METHODS[feature]} for ${feature}`)
  }
  assert.ok(requestedMethods.has('textDocument/diagnostic'), 'pull diagnostics method used')
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen').length, 1, 'one didOpen across all features')
  assert.equal(notificationsOf(h.logPath, 'textDocument/didChange').length, 0)

  // 请求参数抽查
  const refs = requestsOf(h.logPath, 'textDocument/references')[0]
  assert.deepEqual(refs.params.context, { includeDeclaration: true })
  const completionReq = requestsOf(h.logPath, 'textDocument/completion')[0]
  assert.deepEqual(completionReq.params.context, { triggerKind: 2, triggerCharacter: '.' })
  const formatReq = requestsOf(h.logPath, 'textDocument/formatting')[0]
  assert.deepEqual(formatReq.params.options, {
    tabSize: 2,
    insertSpaces: true,
    trimTrailingWhitespace: false,
    insertFinalNewline: true,
    trimFinalNewlines: false,
  })
  const codeActionReq = requestsOf(h.logPath, 'textDocument/codeAction')[0]
  assert.equal(codeActionReq.params.context.triggerKind, 1)
  assert.deepEqual(codeActionReq.params.context.only, ['quickfix'])
  assert.equal(codeActionReq.params.context.diagnostics[0].severity, 1)
  assert.equal(codeActionReq.params.context.diagnostics[0].relatedInformation[0].location.uri, `${pathToFileURL(h.root).href}/related.fake`)
  assert.deepEqual(codeActionReq.params.context.diagnostics[0].tags, [1])

  // DTO 抽查
  assert.deepEqual(results.definition, [
    { uri: 'a.fakelang', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } },
  ])
  assert.deepEqual(
    results.declaration.map((location) => location.uri),
    ['declaration-a.fake', 'a.fakelang'],
  )
  assert.deepEqual(
    results.typeDefinition.map((location) => location.range),
    [{ start: { line: 0, character: 1 }, end: { line: 0, character: 3 } }],
  )
  assert.equal(results.implementation[0].uri, 'impl.fake')
  assert.deepEqual(
    results.references.map((location) => location.uri),
    ['a.fakelang', 'refs.fake'],
  )
  assert.deepEqual(results.hover.contents, { kind: 'markdown', value: '**fake hover**' })
  assert.equal(results.completion.isIncomplete, true)
  assert.equal(results.completion.items.length, 2)
  assert.equal(results.completion.items[0].kind, 'function')
  assert.equal(results.completion.items[0].insertTextFormat, 'snippet')
  assert.equal(results.completion.items[1].kind, 'text')
  assert.deepEqual(results.documentSymbols[0].children[0], {
    name: 'fakeMethod',
    kind: 'method',
    range: { start: { line: 1, character: 2 }, end: { line: 2, character: 3 } },
    selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
  })
  assert.deepEqual(
    results.workspaceSymbols.map((symbol) => [symbol.name, symbol.kind, symbol.location.uri]),
    [
      ['FakeClass', 'class', 'class.fake'],
      ['FakeFn', 'function', 'a.fakelang'],
    ],
  )
  assert.equal(results.signatureHelp.signatures[0].label, 'fake(a: number)')
  assert.deepEqual(results.signatureHelp.signatures[0].parameters[0].label, [5, 6])
  assert.equal(results.signatureHelp.signatures[1].label, 'fake(a: number, b: string)')
  assert.equal(results.signatureHelp.signatures[1].documentation.kind, 'markdown')
  assert.deepEqual(results.signatureHelp.signatures[1].parameters[1], { label: 'b: string' })
  assert.equal(results.signatureHelp.activeSignature, 0)
  assert.equal(results.signatureHelp.activeParameter, 0)
  assert.equal(results.rename.changes[0].uri, 'a.fakelang')
  assert.deepEqual(results.rename.changes[0].edits, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: 'renamed' },
  ])
  assert.deepEqual(results.rename.resourceOperations, [
    { kind: 'create', uri: 'generated/new.fake', overwrite: true },
    { kind: 'rename', oldUri: 'old.fake', newUri: 'new.fake' },
    { kind: 'delete', uri: 'gone.fake' },
  ])
  assert.deepEqual(results.formatting, [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: '// formatted\n' },
  ])
  assert.equal(results.rangeFormatting[0].newText, 'range-formatted')
  assert.equal(results.codeActions.length, 3)
  assert.equal(results.codeActions[0].kind, 'quickfix')
  assert.equal(results.codeActions[0].edit.changes[0].uri, 'a.fakelang')
  assert.deepEqual(results.codeActions[0].edit.resourceOperations, [{ kind: 'create', uri: 'generated/action.fake' }])
  assert.deepEqual(results.codeActions[1].command, {
    title: 'Run fake command',
    command: 'fake.command',
    arguments: [1, 'two'],
  })
  assert.equal(results.diagnostics.length, 4)
  assert.deepEqual(
    results.diagnostics.map((diagnostic) => diagnostic.severity),
    ['error', 'warning', 'information', 'hint'],
  )
  assert.deepEqual(
    results.diagnostics.map((diagnostic) => diagnostic.message),
    ['pull error', 'pull warning', 'pull info', 'pull hint'],
  )
  assert.equal(results.diagnostics[0].uri, 'a.fakelang')
  assert.equal(results.diagnostics[0].code, 'FAKE001')
  assert.equal(results.diagnostics[1].code, 200)
  assert.equal(results.diagnostics[0].source, 'fake-lsp')
  assert.deepEqual(results.diagnostics[0].tags, ['unnecessary'])
  assert.deepEqual(results.diagnostics[0].related, [
    {
      location: { uri: 'related.fake', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } } },
      message: 'related info',
    },
  ])
  assert.deepEqual(
    results.documentHighlight.map((highlight) => highlight.kind),
    ['read', 'write', 'text'],
  )
  assert.deepEqual(results.foldingRange, [
    { startLine: 0, endLine: 2, kind: 'comment' },
    { startLine: 3, endLine: 5, kind: 'imports' },
    { startLine: 6, endLine: 7 },
  ])
  assert.equal(results.selectionRange.length, 2)
  assert.equal(results.selectionRange[0].parent.parent.range.end.line, 10)
  assert.deepEqual(results.semanticTokens, {
    resultId: 'sem-1',
    data: [0, 0, 4, 0, 0, 0, 5, 3, 1, 1, 1, 2, 4, 5, 2],
    legend: {
      tokenTypes: ['keyword', 'function', 'variable', 'string', 'comment', 'type'],
      tokenModifiers: ['declaration', 'readonly'],
    },
  })
  assert.equal(results.inlayHints.length, 2)
  assert.equal(results.inlayHints[0].kind, 'type')
  assert.deepEqual(results.inlayHints[1].label, [{ value: 'arg', tooltip: 'argument' }])
})

test('call/type hierarchy: prepare → incoming/outgoing/supertypes/subtypes round-trip with normalized items and data', async (t) => {
  const h = makeHarness(t)
  const r = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })
  const position = { line: 0, character: 0 }
  const request = (feature, body) => h.engine.request(h.actor, feature, 1, body, h.call.context)

  // prepare：file:// → 工作区相对 URI、数字 kind → 字符串、detail/data 保留
  const prepared = await request('callHierarchyPrepare', { uri: 'a.fakelang', position })
  assert.deepEqual(prepared, [
    {
      name: 'fakeCaller',
      kind: 'function',
      detail: 'function detail',
      uri: 'a.fakelang',
      range: r(0, 0, 0, 4),
      selectionRange: r(0, 9, 0, 13),
      data: { id: 'caller-1' },
    },
    {
      name: 'FakeClass.method',
      kind: 'method',
      uri: 'caller.fake',
      range: r(1, 0, 3, 1),
      selectionRange: r(1, 2, 1, 8),
    },
  ])
  const prepareReq = requestsOf(h.logPath, 'textDocument/prepareCallHierarchy')[0]
  assert.deepEqual(prepareReq.params, {
    textDocument: { uri: `${pathToFileURL(h.root).href}/a.fakelang` },
    position,
  })

  // incoming：把 prepare 返回的条目原样回传；server 收到 kind=12 + file URI + data
  const incoming = await request('callHierarchyIncomingCalls', { item: prepared[0] })
  assert.deepEqual(incoming, [
    {
      from: {
        name: 'callerMain',
        kind: 'function',
        detail: 'main',
        uri: 'main.fake',
        range: r(0, 0, 0, 4),
        selectionRange: r(0, 0, 0, 4),
        data: { id: 'main-1' },
      },
      fromRanges: [r(2, 4, 2, 8), r(3, 1, 3, 2)],
    },
  ])
  const incomingReq = requestsOf(h.logPath, 'callHierarchy/incomingCalls')[0]
  assert.deepEqual(incomingReq.params, {
    item: {
      name: 'fakeCaller',
      kind: 12,
      detail: 'function detail',
      uri: `${pathToFileURL(h.root).href}/a.fakelang`,
      range: r(0, 0, 0, 4),
      selectionRange: r(0, 9, 0, 13),
      data: { id: 'caller-1' },
    },
  })

  const outgoing = await request('callHierarchyOutgoingCalls', { item: prepared[0] })
  assert.deepEqual(outgoing, [
    {
      to: {
        name: 'callee',
        kind: 'function',
        uri: 'a.fakelang',
        range: r(1, 0, 1, 6),
        selectionRange: r(1, 0, 1, 6),
      },
      fromRanges: [r(0, 4, 0, 9)],
    },
  ])
  const outgoingReq = requestsOf(h.logPath, 'callHierarchy/outgoingCalls')[0]
  assert.equal(outgoingReq.params.item.kind, 12)
  assert.equal(outgoingReq.params.item.uri, `${pathToFileURL(h.root).href}/a.fakelang`)
  assert.deepEqual(outgoingReq.params.item.data, { id: 'caller-1' })

  // type hierarchy：prepare + supertypes/subtypes 同样归一
  const typePrepared = await request('typeHierarchyPrepare', { uri: 'a.fakelang', position })
  assert.deepEqual(typePrepared, [
    {
      name: 'FakeBase',
      kind: 'class',
      detail: 'class detail',
      uri: 'a.fakelang',
      range: r(0, 0, 4, 0),
      selectionRange: r(0, 6, 0, 14),
      data: { id: 'type-1' },
    },
  ])
  assert.deepEqual(await request('typeHierarchySupertypes', { item: typePrepared[0] }), [
    {
      name: 'FakeSuper',
      kind: 'class',
      uri: 'super.fake',
      range: r(0, 0, 0, 5),
      selectionRange: r(0, 0, 0, 5),
    },
  ])
  assert.deepEqual(await request('typeHierarchySubtypes', { item: typePrepared[0] }), [
    {
      name: 'FakeSub',
      kind: 'class',
      uri: 'a.fakelang',
      range: r(2, 0, 2, 7),
      selectionRange: r(2, 0, 2, 7),
      data: { id: 'sub-1' },
    },
  ])
  const supertypesReq = requestsOf(h.logPath, 'typeHierarchy/supertypes')[0]
  assert.equal(supertypesReq.params.item.kind, 5)
  assert.equal(supertypesReq.params.item.uri, `${pathToFileURL(h.root).href}/a.fakelang`)
  assert.deepEqual(supertypesReq.params.item.data, { id: 'type-1' })
  const subtypesReq = requestsOf(h.logPath, 'typeHierarchy/subtypes')[0]
  assert.equal(subtypesReq.params.item.kind, 5)
  assert.equal(subtypesReq.params.item.detail, 'class detail')

  // 返回过的条目 URI 记入会话许可清单（外部只读文档来源一）
  assert.equal(h.engine.hasSeenUri(h.root, 'caller.fake'), true)
  assert.equal(h.engine.hasSeenUri(h.root, 'main.fake'), true)
  assert.equal(h.engine.hasSeenUri(h.root, 'super.fake'), true)
  assert.equal(h.engine.hasSeenUri(h.root, 'a.fakelang'), true)

  // 无法映射的 kind → 可读 invalid-request（不发请求）
  const beforeIncoming = requestsOf(h.logPath, 'callHierarchy/incomingCalls').length
  const badKind = await failureOfCall(
    request('callHierarchyIncomingCalls', { item: { ...prepared[0], kind: 'mystery' } }),
  )
  assert.deepEqual(
    { providerId: badKind.providerId, domain: badKind.domain, code: badKind.code },
    { providerId: h.providerId, domain: 'lsp', code: 'invalid-request' },
  )
  assert.match(badKind.message, /mystery/u)
  assert.equal(requestsOf(h.logPath, 'callHierarchy/incomingCalls').length, beforeIncoming)
})

test('call/type hierarchy: handshake narrowing shares provider bits and undeclared features never start or request', async (t) => {
  const missing = makeHarness(t, { args: ['--without=callHierarchyPrepare,typeHierarchyPrepare'] })
  const first = await failureOfCall(
    missing.engine.request(
      missing.actor,
      'callHierarchyIncomingCalls',
      1,
      validRequest('callHierarchyIncomingCalls'),
      missing.call.context,
    ),
  )
  assert.deepEqual(
    { providerId: first.providerId, domain: first.domain, code: first.code },
    { providerId: missing.providerId, domain: 'lsp', code: 'unsupported' },
  )
  assert.equal(missing.execution.starts.length, 1, 'initialize still runs to know server capabilities')
  assert.equal(missing.capabilitiesLog.length, 1)
  const effective = missing.capabilitiesLog[0].effective.map((ref) => ref.id)
  const hierarchyIds = FEATURE_IDS.filter((id) => /Hierarchy/u.test(id))
  assert.deepEqual(
    effective,
    FEATURE_IDS.filter((id) => !hierarchyIds.includes(id)),
    'missing callHierarchyProvider / typeHierarchyProvider narrows all six hierarchy features',
  )
  assert.equal(missing.capabilitiesLog[0].serverCapabilities.callHierarchyProvider, undefined)
  assert.equal(missing.capabilitiesLog[0].serverCapabilities.typeHierarchyProvider, undefined)
  // 收窄后：不发任何 hierarchy LSP 请求
  for (const feature of hierarchyIds) {
    const failure = await failureOfCall(
      missing.engine.request(missing.actor, feature, 1, validRequest(feature), missing.call.context),
    )
    assert.equal(failure.code, 'unsupported', feature)
    assert.equal(failure.providerId, missing.providerId, feature)
  }
  assert.deepEqual(
    requestsOf(missing.logPath).map((message) => message.method).filter((method) => /Hierarchy/u.test(method)),
    [],
  )
  // 同会话其它能力照常可用
  const definition = await missing.engine.request(
    missing.actor,
    'definition',
    1,
    validRequest('definition'),
    missing.call.context,
  )
  assert.equal(definition[0].uri, 'a.fakelang')
  assert.equal(missing.execution.starts.length, 1)

  // provider manifest 未声明 hierarchy：不启动进程、不请求
  const partial = makeHarness(t, { features: ['definition', 'callHierarchyPrepare'] })
  const undeclared = await failureOfCall(
    partial.engine.request(
      partial.actor,
      'callHierarchyIncomingCalls',
      1,
      validRequest('callHierarchyIncomingCalls'),
      partial.call.context,
    ),
  )
  assert.deepEqual(
    { providerId: undeclared.providerId, domain: undeclared.domain, code: undeclared.code },
    { providerId: partial.providerId, domain: 'lsp', code: 'unsupported' },
  )
  assert.equal(partial.execution.starts.length, 0)
  assert.equal(fs.existsSync(partial.logPath), false)

  const prepared = await partial.engine.request(
    partial.actor,
    'callHierarchyPrepare',
    1,
    validRequest('callHierarchyPrepare'),
    partial.call.context,
  )
  assert.equal(prepared[0].uri, 'a.fakelang')
  assert.deepEqual(
    partial.capabilitiesLog[0].effective,
    [
      { id: 'definition', version: 1 },
      { id: 'callHierarchyPrepare', version: 1 },
    ],
    'server capability shared by declared/undeclared hierarchy features only keeps declared ones',
  )
  const undeclaredType = await failureOfCall(
    partial.engine.request(
      partial.actor,
      'typeHierarchyPrepare',
      1,
      validRequest('typeHierarchyPrepare'),
      partial.call.context,
    ),
  )
  assert.equal(undeclaredType.code, 'unsupported')
  assert.equal(requestsOf(partial.logPath, 'textDocument/prepareTypeHierarchy').length, 0)
  assert.equal(requestsOf(partial.logPath, 'callHierarchy/incomingCalls').length, 0)
})

test('call/type hierarchy: invalid server results → invalid-response with providerId; invalid requests never reach server', async (t) => {
  const h = makeHarness(t, {
    args: [
      '--bad-response=textDocument/prepareCallHierarchy,callHierarchy/incomingCalls,textDocument/prepareTypeHierarchy',
    ],
  })
  const prep = await failureOfCall(
    h.engine.request(h.actor, 'callHierarchyPrepare', 1, validRequest('callHierarchyPrepare'), h.call.context),
  )
  assert.deepEqual(
    { providerId: prep.providerId, domain: prep.domain, code: prep.code },
    { providerId: h.providerId, domain: 'lsp', code: 'invalid-response' },
  )
  assert.match(prep.message, /callHierarchy prepare result must be an array or null/u)

  const incoming = await failureOfCall(
    h.engine.request(
      h.actor,
      'callHierarchyIncomingCalls',
      1,
      validRequest('callHierarchyIncomingCalls'),
      h.call.context,
    ),
  )
  assert.equal(incoming.code, 'invalid-response')
  assert.equal(incoming.providerId, h.providerId)
  assert.match(incoming.message, /callHierarchy\/incomingCalls result must be an array or null/u)

  const typePrep = await failureOfCall(
    h.engine.request(h.actor, 'typeHierarchyPrepare', 1, validRequest('typeHierarchyPrepare'), h.call.context),
  )
  assert.equal(typePrep.code, 'invalid-response')
  assert.match(typePrep.message, /typeHierarchy prepare result must be an array or null/u)

  // 会话存活，其它请求仍可用
  const definition = await h.engine.request(
    h.actor,
    'definition',
    1,
    validRequest('definition'),
    h.call.context,
  )
  assert.equal(definition[0].uri, 'a.fakelang')

  // 坏请求形状 / 无法还原的 kind：invalid-request，且不发 LSP 请求
  const badShape = await failureOfCall(
    h.engine.request(h.actor, 'typeHierarchySupertypes', 1, { item: { name: 'x' } }, h.call.context),
  )
  assert.equal(badShape.code, 'invalid-request')
  assert.equal(badShape.providerId, h.providerId)
  assert.match(badShape.message, /request\.item/u)
  assert.equal(requestsOf(h.logPath, 'typeHierarchy/supertypes').length, 0)
  const badKind = await failureOfCall(
    h.engine.request(
      h.actor,
      'typeHierarchySubtypes',
      1,
      { item: { ...validRequest('typeHierarchySubtypes').item, kind: 'bogus' } },
      h.call.context,
    ),
  )
  assert.equal(badKind.code, 'invalid-request')
  assert.match(badKind.message, /bogus/u)
  assert.equal(requestsOf(h.logPath, 'typeHierarchy/subtypes').length, 0)
})

test('push diagnostics: publishDiagnostics cache, replacement on didChange, didClose on missing doc, re-open', async (t) => {
  const h = makeHarness(t, { args: ['--diagnostics=push'] })
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  const first = await h.engine.request(h.actor, 'diagnostics', 1, validRequest('diagnostics'), h.call.context)
  assert.equal(first.length, 4)
  assert.deepEqual(
    first.map((diagnostic) => [diagnostic.severity, diagnostic.message]),
    [
      ['error', 'push error v1'],
      ['warning', 'push warning v1'],
      ['information', 'push info v1'],
      ['hint', 'push hint v1'],
    ],
  )
  assert.equal(first[0].uri, 'a.fakelang')
  assert.equal(first[0].source, 'fake-lsp')
  assert.equal(requestedMethodCount(h.logPath, 'textDocument/diagnostic'), 0, 'push-only server gets no pull request')

  // didChange → 新 publish 替换旧缓存（不是追加）
  h.docs.write('a.fakelang', 'changed line\n')
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  const second = await h.engine.request(h.actor, 'diagnostics', 1, validRequest('diagnostics'), h.call.context)
  assert.equal(second.length, 4)
  assert.equal(second[0].message, 'push error v2')
  assert.equal(second[3].message, 'push hint v2')

  // 文档消失：didClose + 清缓存 + 可读 document-not-found
  h.docs.remove('a.fakelang')
  const missing = await failureOfCall(
    h.engine.request(h.actor, 'diagnostics', 1, validRequest('diagnostics'), h.call.context),
  )
  assert.equal(missing.code, 'document-not-found')
  assert.equal(missing.domain, 'lsp')
  assert.equal(missing.providerId, h.providerId)
  assert.match(missing.message, /a\.fakelang/u)
  await waitFor(() => notificationsOf(h.logPath, 'textDocument/didClose').length === 1, {
    label: 'didClose notification',
  })

  // 重新放回文档 → 下次请求 didOpen，publish 重新填缓存
  h.docs.docs.set('a.fakelang', 'back again\n')
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen').length, 2)
  const third = await h.engine.request(h.actor, 'diagnostics', 1, validRequest('diagnostics'), h.call.context)
  // 会话本地版本计数器跨 didClose/didOpen 继续递增（v1 didOpen → v2 didChange → v3 reopen）。
  assert.equal(third[0].message, 'push error v3')
  assert.equal(
    notificationsOf(h.logPath, 'textDocument/didOpen')[1].params.textDocument.version,
    3,
    'LSP version 由会话本地计数器生成，<= int32 上限且严格递增',
  )
  assert.equal(third.length, 4)
})

test('pull diagnostics: full then unchanged reuses cached items; malformed document read fails readably', async (t) => {
  const h = makeHarness(t, { args: ['--pull-unchanged=1'] })
  const first = await h.engine.request(h.actor, 'diagnostics', 1, validRequest('diagnostics'), h.call.context)
  assert.equal(first.length, 4)
  assert.equal(first[0].message, 'pull error')
  const second = await h.engine.request(h.actor, 'diagnostics', 1, validRequest('diagnostics'), h.call.context)
  assert.deepEqual(second, first, 'unchanged report returns the last cached full items')
  assert.equal(requestsOf(h.logPath, 'textDocument/diagnostic').length, 2)
  // 服务端先发过 push 缓存也不影响 pull 结果
  assert.equal(sentNotificationsOf(h.logPath, 'textDocument/publishDiagnostics').length >= 1, true)

  // 文档源读取抛错 → document-failed（带 providerId）；文档不存在 → document-not-found
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({ logPath: workspace.logPath })
  const call = makeCallContext(provider.providerId, workspace.root)
  const failingDocs = {
    async readFile(uri) {
      if (uri === 'throws.fakelang') throw new Error('EACCES: permission denied')
      return undefined
    },
  }
  const engine = new LanguageServerEngine({ execution: execution.port, documents: failingDocs })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const throwing = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover', 'throws.fakelang'), call.context),
  )
  assert.equal(throwing.code, 'document-failed')
  assert.equal(throwing.providerId, provider.providerId)
  assert.match(throwing.message, /EACCES/u)
  const notFound = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover', 'nope.fakelang'), call.context),
  )
  assert.equal(notFound.code, 'document-not-found')
  assert.equal(notFound.providerId, provider.providerId)
  assert.equal(requestsOf(workspace.logPath, 'textDocument/hover').length, 0)
})

function requestedMethodCount(logPath, method) {
  return requestsOf(logPath, method).length
}

test('no document source: opens with empty text and still serves requests', async (t) => {
  const h = makeHarness(t, { noDocuments: true })
  const hover = await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  assert.equal(hover.contents.kind, 'markdown')
  const opened = notificationsOf(h.logPath, 'textDocument/didOpen')[0]
  assert.deepEqual(opened.params.textDocument, {
    uri: `${pathToFileURL(h.root).href}/a.fakelang`,
    languageId: 'fake-lsp-lang',
    version: 1,
    text: '',
  })
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  assert.equal(notificationsOf(h.logPath, 'textDocument/didOpen').length, 1)
  assert.equal(notificationsOf(h.logPath, 'textDocument/didChange').length, 0)
})

test('cancellation via caller signal: sends $/cancelRequest, rejects cancelled with providerId, session stays usable', async (t) => {
  const h = makeHarness(t, { args: ['--hang=textDocument/hover'] })
  // 先用 definition 完成握手并确认会话可用
  await h.engine.request(h.actor, 'definition', 1, validRequest('definition'), h.call.context)
  const controller = new AbortController()
  const cancelledCall = makeCallContext(h.providerId, h.root, { signal: controller.signal })
  const pending = h.engine.request(h.actor, 'hover', 1, validRequest('hover'), cancelledCall.context)
  const sentHover = await waitForLog(
    h.logPath,
    (line) => line.dir === 'recv' && line.message?.method === 'textDocument/hover',
    { label: 'hover request reaching server' },
  )
  const hoverId = sentHover.message.id
  controller.abort()
  const failure = await failureOfCall(pending)
  assert.equal(failure.providerId, h.providerId)
  assert.equal(failure.domain, 'lsp')
  assert.equal(failure.code, 'cancelled')

  // $/cancelRequest 用同一个 id 发出，服务端收到
  const cancel = await waitForLog(
    h.logPath,
    (line) => line.dir === 'recv' && line.message?.method === '$/cancelRequest' && line.message.params?.id === hoverId,
    { label: '$/cancelRequest for hover' },
  )
  assert.equal(cancel.message.method, '$/cancelRequest')

  // 会话仍可用；被取消后服务端迟到的 -32800 响应不污染后续请求
  const after = await h.engine.request(h.actor, 'definition', 1, validRequest('definition'), h.call.context)
  assert.equal(after[0].uri, 'a.fakelang')
  assert.equal(h.execution.starts.length, 1)
  assert.equal(h.engine.sessionStatus(h.providerId, h.root).state, 'ready')
})

test('engine requestTimeoutMs: sends $/cancelRequest, rejects timeout with providerId; warm request after timeout still works', async (t) => {
  const h = makeHarness(t, { args: ['--hang=textDocument/hover'], requestTimeoutMs: 150 })
  const pending = h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  const failure = await failureOfCall(pending)
  assert.equal(failure.providerId, h.providerId)
  assert.equal(failure.domain, 'lsp')
  assert.equal(failure.code, 'timeout')
  assert.match(failure.message, /timed out/u)
  const hoverRequest = requestsOf(h.logPath, 'textDocument/hover')[0]
  const cancel = await waitForLog(
    h.logPath,
    (line) => line.dir === 'recv' && line.message?.method === '$/cancelRequest' && line.message.params?.id === hoverRequest.id,
    { label: '$/cancelRequest for timed-out hover' },
  )
  assert.ok(cancel !== undefined)
  // 超时只取消该请求，不杀会话
  const definition = await h.engine.request(h.actor, 'definition', 1, validRequest('definition'), h.call.context)
  assert.equal(definition[0].uri, 'a.fakelang')
  assert.equal(h.execution.starts.length, 1)
})

test('caller abort during shared initialize rejects cancelled promptly without cancelling the shared handshake', async (t) => {
  const h = makeHarness(t, { args: ['--init-delay=400'] })
  const controller = new AbortController()
  const cancelledCall = makeCallContext(h.providerId, h.root, { signal: controller.signal })
  const pending = h.engine.request(h.actor, 'hover', 1, validRequest('hover'), cancelledCall.context)
  await waitForLog(h.logPath, (line) => line.dir === 'recv' && line.message?.method === 'initialize', {
    label: 'initialize reaching server',
  })
  const abortedAt = Date.now()
  controller.abort()
  const failure = await failureOfCall(pending)
  assert.equal(failure.providerId, h.providerId)
  assert.equal(failure.domain, 'lsp')
  assert.equal(failure.code, 'cancelled')
  assert.ok(Date.now() - abortedAt < 300, 'abort during initialize rejects promptly (does not wait for the delayed handshake)')
  // 共享握手继续完成；后续请求复用同一进程与同一次 initialize
  const definition = await h.engine.request(h.actor, 'definition', 1, validRequest('definition'), h.call.context)
  assert.equal(definition[0].uri, 'a.fakelang')
  assert.equal(h.execution.starts.length, 1)
  assert.equal(requestsOf(h.logPath, 'initialize').length, 1)
  assert.equal(h.capabilitiesLog.length, 1)
  assert.equal(h.engine.sessionStatus(h.providerId, h.root).state, 'ready')
})

test('server→client requests: workspace/configuration (provider.settingsFor), null replies, workspaceFolders, MethodNotFound', async (t) => {
  const hostSettings = { host: 'settings' }
  const providerSettings = { fake: { section: { answer: 42 } }, plain: 'yes' }
  const h = makeHarness(t, {
    args: ['--probe'],
    settings: providerSettings,
    settingsFor: async () => hostSettings,
  })
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  await waitForLog(h.logPath, (line) => line.dir === 'recv' && line.message?.id === 9005, { label: 'probe replies' })
  await waitFor(() => responsesOf(h.logPath, 9001).length === 1 && responsesOf(h.logPath, 9005).length === 1, {
    label: 'all probe replies',
  })

  // 9001 workspace/configuration：provider.settingsFor 优先；section 缺失 → 整份设置；未知 → {}
  const configuration = responsesOf(h.logPath, 9001)[0]
  assert.deepEqual(configuration.result, [{ answer: 42 }, {}, providerSettings])
  // 9002/9003 → null
  assert.deepEqual(responsesOf(h.logPath, 9002)[0], { jsonrpc: '2.0', id: 9002, result: null })
  assert.deepEqual(responsesOf(h.logPath, 9003)[0], { jsonrpc: '2.0', id: 9003, result: null })
  // 9004 workspace/workspaceFolders → 工作区根
  assert.deepEqual(responsesOf(h.logPath, 9004)[0].result, [
    { uri: pathToFileURL(h.root).href, name: path.basename(h.root) },
  ])
  // 9005 未知方法 → MethodNotFound 错误
  const unknown = responsesOf(h.logPath, 9005)[0]
  assert.equal(unknown.error.code, -32601)
  assert.match(unknown.error.message, /fake\/unknownRequest/u)

  // provider.resolveServer / settingsFor 收到的上下文：settings 来自引擎 options.settingsFor
  assert.deepEqual(h.provider.resolveContexts[0].settings, hostSettings)
  assert.equal(h.provider.settingsContexts.length, 1)
  const settingsCtx = h.provider.settingsContexts[0]
  assert.equal(settingsCtx.providerId, h.providerId)
  assert.equal(settingsCtx.root, h.root)
  assert.equal(settingsCtx.languageId, 'fakelang')
  assert.equal(settingsCtx.platform, 'test-platform')
  assert.equal(settingsCtx.env.DSH_TEST_ENV, 'yes')
  assert.deepEqual(settingsCtx.settings, hostSettings)

  // server 还发了 $/progress 通知 → 被忽略，后续请求照常
  const after = await h.engine.request(h.actor, 'definition', 1, validRequest('definition'), h.call.context)
  assert.equal(after[0].uri, 'a.fakelang')
})

test('workspace/configuration without provider.settingsFor: options.settingsFor, then launch.settings fallback', async (t) => {
  // ① 仅构造选项 settingsFor
  const first = makeHarness(t, {
    args: ['--probe'],
    settingsFor: async () => ({ fake: { section: { beta: 7 } } }),
  })
  await first.engine.request(first.actor, 'hover', 1, validRequest('hover'), first.call.context)
  await waitFor(() => responsesOf(first.logPath, 9001).length === 1, { label: 'configuration reply (options)' })
  assert.deepEqual(responsesOf(first.logPath, 9001)[0].result, [
    { beta: 7 },
    {},
    { fake: { section: { beta: 7 } } },
  ])
  assert.deepEqual(first.provider.resolveContexts[0].settings, { fake: { section: { beta: 7 } } })

  // ② 都没有 → launch.settings
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  const provider = makeFakeLspProvider({
    logPath,
    args: ['--probe'],
    resolveServer: () => ({
      command: process.execPath,
      args: [SERVER_PATH, `--log=${logPath}`, '--probe'],
      settings: { fake: { section: 'launch' } },
    }),
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  await waitFor(() => responsesOf(logPath, 9001).length === 1, { label: 'configuration reply (launch)' })
  assert.deepEqual(responsesOf(logPath, 9001)[0].result, ['launch', {}, { fake: { section: 'launch' } }])
})

test('resolveServer: undefined → not-installed, throw → provider-failed, invalid/unsupported launch; retry creates a fresh session', async (t) => {
  // ① undefined → not-installed（带 providerId），不启动进程
  const missing = makeHarness(t, { resolveServer: async () => undefined })
  const notInstalled = await failureOfCall(
    missing.engine.request(missing.actor, 'hover', 1, validRequest('hover'), missing.call.context),
  )
  assert.equal(notInstalled.providerId, missing.providerId)
  assert.equal(notInstalled.domain, 'lsp')
  assert.equal(notInstalled.code, 'not-installed')
  assert.equal(missing.execution.starts.length, 0)
  assert.equal(missing.engine.sessionStatus(missing.providerId, missing.root), undefined)

  // ② 抛普通 Error → provider-failed（带 providerId，保留原因）
  const throwing = makeHarness(t, {
    resolveServer: async () => {
      throw new Error('server binary probe exploded')
    },
  })
  const failed = await failureOfCall(
    throwing.engine.request(throwing.actor, 'hover', 1, validRequest('hover'), throwing.call.context),
  )
  assert.equal(failed.providerId, throwing.providerId)
  assert.equal(failed.domain, 'lsp')
  assert.equal(failed.code, 'provider-failed')
  assert.match(failed.message, /server binary probe exploded/u)
  assert.equal(throwing.execution.starts.length, 0)

  // ③ 抛无 providerId 的 ProviderError → 补上 providerId，保留原 code
  const wrapped = makeHarness(t, {
    resolveServer: async () => {
      throw new ProviderError({ domain: 'lifecycle', code: 'not-installed', message: 'please install fake-lsp' })
    },
  })
  const wrappedFailure = await failureOfCall(
    wrapped.engine.request(wrapped.actor, 'hover', 1, validRequest('hover'), wrapped.call.context),
  )
  assert.equal(wrappedFailure.providerId, wrapped.providerId)
  assert.equal(wrappedFailure.domain, 'lifecycle')
  assert.equal(wrappedFailure.code, 'not-installed')
  assert.equal(wrapped.execution.starts.length, 0)

  // ④ tcp 传输 → unsupported；空 command → provider-failed；都不 spawn
  const tcp = makeHarness(t, { resolveServer: async () => ({ command: 'fake-lsp', transport: 'tcp' }) })
  const tcpFailure = await failureOfCall(
    tcp.engine.request(tcp.actor, 'hover', 1, validRequest('hover'), tcp.call.context),
  )
  assert.deepEqual(
    { providerId: tcpFailure.providerId, domain: tcpFailure.domain, code: tcpFailure.code },
    { providerId: tcp.providerId, domain: 'lsp', code: 'unsupported' },
  )
  assert.equal(tcp.execution.starts.length, 0)

  const empty = makeHarness(t, { resolveServer: async () => ({ command: '  ' }) })
  const emptyFailure = await failureOfCall(
    empty.engine.request(empty.actor, 'hover', 1, validRequest('hover'), empty.call.context),
  )
  assert.equal(emptyFailure.code, 'provider-failed')
  assert.equal(emptyFailure.providerId, empty.providerId)
  assert.equal(empty.execution.starts.length, 0)

  // ⑤ 失败后可重试：resolveServer 第一次 undefined，第二次成功
  let calls = 0
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  const retryProvider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      calls += 1
      if (calls === 1) return undefined
      return { command: process.execPath, args: [SERVER_PATH, `--log=${logPath}`] }
    },
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(retryProvider.providerId, workspace.root)
  const firstTry = await failureOfCall(
    engine.request(retryProvider.implementation, 'hover', 1, validRequest('hover'), call.context),
  )
  assert.equal(firstTry.code, 'not-installed')
  const secondTry = await engine.request(retryProvider.implementation, 'hover', 1, validRequest('hover'), call.context)
  assert.equal(secondTry.contents.value, '**fake hover**')
  assert.equal(calls, 2)
  assert.equal(execution.starts.length, 1)
  assert.ok(engine.sessionStatus(retryProvider.providerId, workspace.root) !== undefined)
})

test('initialize failure (process exits during handshake) rejects with providerId, cleans the session, and a retry starts fresh', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  let callCount = 0
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      callCount += 1
      // 第一次：命令立即退出（握手期间进程退出）
      if (callCount === 1) return { command: process.execPath, args: ['-e', 'process.exit(7)'] }
      return { command: process.execPath, args: [SERVER_PATH, `--log=${logPath}`] }
    },
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const first = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context),
  )
  assert.equal(first.providerId, provider.providerId)
  assert.equal(first.domain, 'lsp')
  assert.equal(first.code, 'provider-exited')
  assert.equal(engine.sessionStatus(provider.providerId, workspace.root), undefined)
  assert.equal(execution.starts.length, 1)

  const second = await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  assert.equal(second.contents.value, '**fake hover**')
  assert.equal(callCount, 2)
  assert.equal(execution.starts.length, 2)
  assert.equal(engine.sessionStatus(provider.providerId, workspace.root).state, 'ready')
  assert.equal(readLog(logPath).filter((line) => line.dir === 'lifecycle' && line.event === 'start').length, 1)
})

test('LspSession initializeTimeoutMs is independent from requestTimeoutMs', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({
    logPath: workspace.logPath,
    args: ['--init-delay=250'],
  })
  const session = new LspSession({
    provider: provider.implementation,
    execution: execution.port,
    root: workspace.root,
    languageId: 'fakelang',
    requestTimeoutMs: 20,
    initializeTimeoutMs: 2000,
  })
  t.after(async () => {
    await session.dispose()
    workspace.cleanup()
  })
  await session.start()
  assert.equal(session.state(), 'ready')
  assert.equal(requestsOf(workspace.logPath, 'initialize').length, 1)
})

test('initialize timeout triggers one provider startup recovery, then starts a fresh session', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  const recoveries = []
  let startCount = 0
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      startCount += 1
      const args = [SERVER_PATH, `--log=${logPath}`]
      if (startCount === 1) args.push('--init-delay=700')
      return { command: process.execPath, args }
    },
    recoverStartupFailure: async (context) => {
      recoveries.push(context)
      return true
    },
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    requestTimeoutMs: 2000,
    initializeTimeoutMs: 60,
    env: { DSH_TEST_ENV: 'yes' },
  })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const hover = await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  assert.equal(hover.contents.value, '**fake hover**')
  assert.equal(execution.starts.length, 2, 'initial failed process + one fresh retry')
  assert.equal(recoveries.length, 1, 'recovery hook runs exactly once')
  const recovery = recoveries[0]
  assert.equal(recovery.root, workspace.root)
  assert.equal(recovery.providerId, provider.providerId)
  assert.equal(recovery.languageId, 'fakelang')
  assert.equal(recovery.failure.code, 'timeout')
  assert.equal(recovery.failure.providerId, provider.providerId)
  assert.equal(recovery.env.DSH_TEST_ENV, 'yes')
  assert.equal(typeof recovery.log, 'function')
  assert.ok(recovery.signal instanceof AbortSignal)
  assert.equal(requestsOf(logPath, 'initialize').length, 2)
  assert.equal(engine.sessionStatus(provider.providerId, workspace.root).state, 'ready')
})

test('startup recovery returning false preserves the initialize timeout and does not loop', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  const recoveries = []
  let startCount = 0
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      startCount += 1
      const args = [SERVER_PATH, `--log=${logPath}`]
      if (startCount === 1) args.push('--init-delay=700')
      return { command: process.execPath, args }
    },
    recoverStartupFailure: async (context) => {
      recoveries.push(context)
      return false
    },
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    requestTimeoutMs: 2000,
    initializeTimeoutMs: 60,
  })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const first = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context),
  )
  assert.equal(first.code, 'timeout')
  assert.equal(first.providerId, provider.providerId)
  assert.match(first.message, /initialize/u)
  assert.equal(recoveries.length, 1)
  assert.equal(execution.starts.length, 1, 'false must not start a retry within the same request')
  assert.equal(engine.sessionStatus(provider.providerId, workspace.root), undefined)

  // 下一次显式请求仍可正常拉起（自愈 false 只是不自动重试，不把 provider 永久禁用）。
  const second = await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  assert.equal(second.contents.value, '**fake hover**')
  assert.equal(execution.starts.length, 2)
  assert.equal(recoveries.length, 1)
})

test('startup recovery with no remaining waiter cleans the cache and restarts a fresh session in the background', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  let startCount = 0
  let cleaned = false
  const recoveries = []
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      startCount += 1
      const args = [SERVER_PATH, `--log=${logPath}`]
      if (!cleaned) args.push('--init-delay=700')
      return { command: process.execPath, args }
    },
    recoverStartupFailure: async (context) => {
      recoveries.push(context)
      cleaned = true
      return true
    },
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    requestTimeoutMs: 2000,
    initializeTimeoutMs: 80,
  })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const firstCall = makeCallContext(provider.providerId, workspace.root)
  const pending = engine.request(
    provider.implementation,
    'hover',
    1,
    validRequest('hover'),
    firstCall.context,
  )
  // 模拟编辑器 / 内核在 initialize 完成前就取消这次调用（真实默认请求超时远短于启动超时）。
  firstCall.controller.abort()
  const first = await failureOfCall(pending)
  assert.equal(first.code, 'cancelled')
  await waitFor(() => recoveries.length === 1, { label: 'background startup recovery' })
  assert.equal(cleaned, true)
  // 调用方已经取消，没有 waiter 负责重试；引擎必须在自愈成功后主动重起，才能让状态条恢复。
  await waitFor(() => execution.starts.length === 2, {
    timeout: 3000,
    label: 'background restart after recovery',
  })
  await waitFor(() => engine.sessionStatus(provider.providerId, workspace.root)?.state === 'ready', {
    timeout: 3000,
    label: 'background restart ready',
  })
  await waitFor(() => engine.recentFailure(provider.providerId, workspace.root) === undefined, {
    timeout: 3000,
    label: 'background restart clears failure',
  })

  // 之后的请求复用后台重起的会话，不再新拉进程。
  const secondCall = makeCallContext(provider.providerId, workspace.root)
  const second = await engine.request(
    provider.implementation,
    'hover',
    1,
    validRequest('hover'),
    secondCall.context,
  )
  assert.equal(second.contents.value, '**fake hover**')
  assert.equal(startCount, 2)
  assert.equal(recoveries.length, 1)
  assert.equal(execution.starts.length, 2)
})

test('background restart after recovery stops if the fresh session also fails (no recovery loop)', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  let startCount = 0
  let recoveries = 0
  const provider = makeFakeLspProvider({
    logPath,
    // 两次启动都卡在 initialize：自愈后的后台重起仍失败，必须停止而不是再次清理重试。
    resolveServer: () => {
      startCount += 1
      return {
        command: process.execPath,
        args: [SERVER_PATH, `--log=${logPath}`, '--init-delay=700'],
      }
    },
    recoverStartupFailure: async () => {
      recoveries += 1
      return true
    },
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    initializeTimeoutMs: 60,
  })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const pending = engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  call.controller.abort()
  const first = await failureOfCall(pending)
  assert.equal(first.code, 'cancelled')
  await waitFor(() => recoveries === 1, { timeout: 3000, label: 'background startup recovery' })
  await waitFor(() => execution.starts.length === 2, { timeout: 3000, label: 'background restart attempt' })
  await waitFor(
    () =>
      engine.sessionStatus(provider.providerId, workspace.root) === undefined &&
      engine.recentFailure(provider.providerId, workspace.root)?.code === 'timeout',
    { timeout: 3000, label: 'background retry fails' },
  )
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(recoveries, 1, 'the failed retry must not trigger another recovery')
  assert.equal(execution.starts.length, 2, 'one fresh retry only; no loop')
  assert.equal(startCount, 2)
  assert.equal(engine.recentFailure(provider.providerId, workspace.root)?.code, 'timeout')
})

test('startup recovery throwing preserves the original initialize timeout failure', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  let startCount = 0
  let recoveries = 0
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      startCount += 1
      const args = [SERVER_PATH, `--log=${logPath}`]
      if (startCount === 1) args.push('--init-delay=700')
      return { command: process.execPath, args }
    },
    recoverStartupFailure: async () => {
      recoveries += 1
      throw new Error('cache busy')
    },
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    initializeTimeoutMs: 60,
  })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const failure = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context),
  )
  assert.equal(failure.code, 'timeout')
  assert.match(failure.message, /initialize/u)
  assert.doesNotMatch(failure.message, /cache busy/u)
  assert.equal(recoveries, 1)
  assert.equal(execution.starts.length, 1)
})

test('concurrent callers share one startup recovery and one fresh initialize', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  let startCount = 0
  let recoveries = 0
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      startCount += 1
      const args = [SERVER_PATH, `--log=${logPath}`]
      if (startCount === 1) args.push('--init-delay=700')
      return { command: process.execPath, args }
    },
    recoverStartupFailure: async () => {
      recoveries += 1
      await new Promise((resolve) => setTimeout(resolve, 15))
      return true
    },
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    requestTimeoutMs: 2000,
    initializeTimeoutMs: 60,
  })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const [definition, hover, symbols] = await Promise.all([
    engine.request(provider.implementation, 'definition', 1, validRequest('definition'), call.context),
    engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context),
    engine.request(provider.implementation, 'documentSymbols', 1, validRequest('documentSymbols'), call.context),
  ])
  assert.equal(definition[0].uri, 'a.fakelang')
  assert.equal(hover.contents.value, '**fake hover**')
  assert.equal(symbols[0].name, 'FakeClass')
  assert.equal(recoveries, 1, 'all waiters share one recovery hook call')
  assert.equal(startCount, 2, 'one failed process + one shared fresh process')
  assert.equal(execution.starts.length, 2)
  assert.equal(requestsOf(logPath, 'initialize').length, 2)
})

test('startup recovery is not called when failure happens before the process starts', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  let resolveCount = 0
  let recoveries = 0
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      resolveCount += 1
      if (resolveCount === 1) throw new Error('resolve boom')
      return { command: process.execPath, args: [SERVER_PATH, `--log=${logPath}`] }
    },
    recoverStartupFailure: async () => {
      recoveries += 1
      return true
    },
  })
  const engine = new LanguageServerEngine({ execution: execution.port })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const failure = await failureOfCall(
    engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context),
  )
  assert.equal(failure.code, 'provider-failed')
  assert.match(failure.message, /resolve boom/u)
  assert.equal(recoveries, 0)
  assert.equal(execution.starts.length, 0)
})

test('disposeAll during startup recovery prevents a retry from spawning after unload', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const logPath = workspace.logPath
  let startCount = 0
  let markRecoveryStarted
  let releaseRecovery
  const recoveryStarted = new Promise((resolve) => {
    markRecoveryStarted = resolve
  })
  const recoveryGate = new Promise((resolve) => {
    releaseRecovery = resolve
  })
  const provider = makeFakeLspProvider({
    logPath,
    resolveServer: () => {
      startCount += 1
      const args = [SERVER_PATH, `--log=${logPath}`]
      if (startCount === 1) args.push('--init-delay=700')
      return { command: process.execPath, args }
    },
    recoverStartupFailure: async () => {
      markRecoveryStarted()
      await recoveryGate
      return true
    },
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    initializeTimeoutMs: 60,
  })
  t.after(async () => {
    releaseRecovery()
    await engine.disposeAll()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  const pending = engine.request(provider.implementation, 'hover', 1, validRequest('hover'), call.context)
  await recoveryStarted
  await engine.disposeAll()
  releaseRecovery()
  const failure = await failureOfCall(pending)
  assert.equal(failure.code, 'provider-exited')
  assert.match(failure.message, /disposed/u)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(execution.starts.length, 1, 'no retry process after disposeAll')
  assert.equal(engine.sessionStatus(provider.providerId, workspace.root), undefined)
})

test('crash mid-request: pending rejects provider-exited, session removed, next request restarts; malformed response → invalid-response and session stays alive', async (t) => {
  // ① 进程崩溃
  const crashing = makeHarness(t, { args: ['--crash=textDocument/hover'] })
  await crashing.engine.request(crashing.actor, 'definition', 1, validRequest('definition'), crashing.call.context)
  const crashFailure = await failureOfCall(
    crashing.engine.request(crashing.actor, 'hover', 1, validRequest('hover'), crashing.call.context),
  )
  assert.equal(crashFailure.providerId, crashing.providerId)
  assert.equal(crashFailure.domain, 'lsp')
  assert.equal(crashFailure.code, 'provider-exited')
  await waitFor(() => crashing.engine.sessionStatus(crashing.providerId, crashing.root) === undefined, {
    label: 'crashed session removed',
  })
  await waitForLog(crashing.logPath, (line) => line.dir === 'lifecycle' && line.event === 'exit', { label: 'crash exit logged' })
  // 下一次请求重新拉起进程
  const restarted = await crashing.engine.request(crashing.actor, 'definition', 1, validRequest('definition'), crashing.call.context)
  assert.equal(restarted[0].uri, 'a.fakelang')
  assert.equal(crashing.execution.starts.length, 2)
  assert.equal(readLog(crashing.logPath).filter((line) => line.dir === 'lifecycle' && line.event === 'start').length, 2)
  assert.equal(crashing.engine.sessionStatus(crashing.providerId, crashing.root).state, 'ready')

  // ② 非法响应 → invalid-response（带 providerId），会话与进程仍可用
  const bad = makeHarness(t, { args: ['--bad-response=textDocument/hover'] })
  await bad.engine.request(bad.actor, 'definition', 1, validRequest('definition'), bad.call.context)
  const invalid = await failureOfCall(bad.engine.request(bad.actor, 'hover', 1, validRequest('hover'), bad.call.context))
  assert.equal(invalid.providerId, bad.providerId)
  assert.equal(invalid.domain, 'lsp')
  assert.equal(invalid.code, 'invalid-response')
  assert.match(invalid.message, /hover/u)
  const again = await bad.engine.request(bad.actor, 'definition', 1, validRequest('definition'), bad.call.context)
  assert.equal(again[0].uri, 'a.fakelang')
  assert.equal(bad.execution.starts.length, 1)
  assert.equal(bad.engine.sessionStatus(bad.providerId, bad.root).state, 'ready')
})

test('concurrent requests share one initialize; idleTimeoutMs disposes the session and the next request restarts it', async (t) => {
  const shared = makeHarness(t, { args: ['--init-delay=80'] })
  const [definition, hover, symbols] = await Promise.all([
    shared.engine.request(shared.actor, 'definition', 1, validRequest('definition'), shared.call.context),
    shared.engine.request(shared.actor, 'hover', 1, validRequest('hover'), shared.call.context),
    shared.engine.request(shared.actor, 'documentSymbols', 1, validRequest('documentSymbols'), shared.call.context),
  ])
  assert.equal(definition[0].uri, 'a.fakelang')
  assert.equal(hover.contents.value, '**fake hover**')
  assert.equal(symbols[0].name, 'FakeClass')
  assert.equal(shared.execution.starts.length, 1, 'concurrent requests share one process')
  assert.equal(requestsOf(shared.logPath, 'initialize').length, 1, 'concurrent requests share one initialize')
  assert.equal(shared.provider.resolveContexts.length, 1)
  assert.equal(shared.capabilitiesLog.length, 1)
  assert.equal(notificationsOf(shared.logPath, 'textDocument/didOpen').length, 1)

  // 空闲回收：最后一个请求完成 60ms 后销毁
  const idle = makeHarness(t, { idleTimeoutMs: 60 })
  await idle.engine.request(idle.actor, 'definition', 1, validRequest('definition'), idle.call.context)
  assert.ok(idle.engine.sessionStatus(idle.providerId, idle.root) !== undefined)
  await waitFor(() => idle.engine.sessionStatus(idle.providerId, idle.root) === undefined, {
    timeout: 3000,
    label: 'idle session disposed',
  })
  await waitFor(() => readLog(idle.logPath).some((line) => line.dir === 'lifecycle' && line.event === 'exit'), {
    label: 'idle fake server exit',
  })
  const afterIdle = await idle.engine.request(idle.actor, 'definition', 1, validRequest('definition'), idle.call.context)
  assert.equal(afterIdle[0].uri, 'a.fakelang')
  assert.equal(idle.execution.starts.length, 2, 'idle-disposed session is lazily restarted')
})

test('LspSession is exported and usable directly: start/request/dispose', async (t) => {
  const workspace = makeTempWorkspace()
  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({ logPath: workspace.logPath })
  const docs = makeDocumentSource()
  const logs = []
  const capabilities = []
  const session = new LspSession({
    provider: provider.implementation,
    execution: execution.port,
    root: workspace.root,
    languageId: 'fakelang',
    log: (level, message) => logs.push(`[${level}] ${message}`),
    documents: docs.documentSource,
    snippetSupport: true,
    requestTimeoutMs: 3000,
    onCapabilities: (providerId, effective) => capabilities.push({ providerId, effective }),
  })
  t.after(async () => {
    await session.dispose()
    workspace.cleanup()
  })
  const call = makeCallContext(provider.providerId, workspace.root)
  await session.start()
  // start 幂等
  await session.start()
  assert.equal(session.state(), 'ready')
  assert.equal(session.effectiveFeatures().length, FEATURE_IDS.length)
  assert.ok(session.pidValue() > 0)
  assert.equal(session.serverCapabilitiesSnapshot().hoverProvider, true)
  assert.equal(capabilities.length, 1)
  const hover = await session.request('hover', 1, validRequest('hover'), call.context)
  assert.equal(hover.contents.kind, 'markdown')
  assert.equal(execution.starts.length, 1)
  assert.equal(requestsOf(workspace.logPath, 'initialize').length, 1)
  await session.dispose()
  assert.equal(session.state(), 'stopped')
  assert.equal(execution.starts.length, 1)
  // dispose 之后请求 → provider-exited（不抛未处理异常）
  const disposedFailure = await failureOfCall(session.request('hover', 1, validRequest('hover'), call.context))
  assert.equal(disposedFailure.code, 'provider-exited')
  assert.equal(disposedFailure.providerId, provider.providerId)
  assert.ok(logs.some((line) => line.includes('initialized')))
})

test('multi-root: sessions read documents from their own ctx.root; overlay stays sticky per session', async (t) => {
  const workspaceA = makeTempWorkspace()
  const workspaceB = makeTempWorkspace()
  fs.writeFileSync(path.join(workspaceA.root, 'a.fakelang'), 'alpha fake\n')
  fs.writeFileSync(path.join(workspaceB.root, 'a.fakelang'), 'beta fake\n')
  const logA = path.join(workspaceA.root, '.logs', 'server.jsonl')
  const logB = path.join(workspaceB.root, '.logs', 'server.jsonl')
  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({
    logPath: workspaceA.logPath,
    resolveServer: (context) => ({
      command: process.execPath,
      args: [SERVER_PATH, `--log=${context.root === workspaceA.root ? logA : logB}`],
      env: {},
      languageIdMap: { fakelang: 'fake-lsp-lang' },
      initializationOptions: { token: 'init-token' },
    }),
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    documents: lspDocumentSourceFromNode(workspaceA.root),
  })
  t.after(async () => {
    await engine.disposeAll()
    workspaceA.cleanup()
    workspaceB.cleanup()
  })
  const callA = makeCallContext(provider.providerId, workspaceA.root)
  const callB = makeCallContext(provider.providerId, workspaceB.root)

  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), callA.context)
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), callB.context)
  assert.equal(execution.starts.length, 2, 'one lazy-started session per root')
  assert.equal(requestsOf(logA, 'initialize')[0].params.rootPath, workspaceA.root)
  assert.equal(requestsOf(logB, 'initialize')[0].params.rootPath, workspaceB.root)
  assert.equal(notificationsOf(logA, 'textDocument/didOpen')[0].params.textDocument.text, 'alpha fake\n')
  assert.equal(notificationsOf(logB, 'textDocument/didOpen')[0].params.textDocument.text, 'beta fake\n')
  assert.equal(engine.sessionStatus(provider.providerId, workspaceA.root).state, 'ready')
  assert.equal(engine.sessionStatus(provider.providerId, workspaceB.root).state, 'ready')

  // root B 的 overlay 只作用于 B 会话：优先于 B 磁盘文件，并在无 document 的后续请求保持粘性。
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), callB.context, {
    uri: 'a.fakelang',
    text: 'overlay beta\n',
  })
  assert.deepEqual(
    notificationsOf(logB, 'textDocument/didChange').map((item) => item.params.contentChanges[0].text),
    ['overlay beta\n'],
  )
  await engine.request(provider.implementation, 'hover', 1, validRequest('hover'), callB.context)
  assert.equal(notificationsOf(logB, 'textDocument/didChange').length, 1, 'sticky overlay does not fall back to disk')
  assert.equal(notificationsOf(logA, 'textDocument/didChange').length, 0, 'root A session is unaffected')
  assert.equal(notificationsOf(logA, 'textDocument/didOpen')[0].params.textDocument.text, 'alpha fake\n')

  // 按 root 过滤销毁：只关闭 B，A 仍可用。
  assert.equal(await engine.disposeProvider(provider.providerId, workspaceB.root), 1)
  assert.equal(engine.sessionStatus(provider.providerId, workspaceB.root), undefined)
  assert.equal(engine.sessionStatus(provider.providerId, workspaceA.root).state, 'ready')
})

test('W10 autoInstall hook: resolveServer undefined → auto install once → resolveServer retried, then normal hover', async (t) => {
  let resolves = 0
  let installs = 0
  let captured = undefined
  const h = makeHarness(t, {
    resolveServer: () => {
      resolves += 1
      if (resolves === 1) return undefined
      return {
        command: process.execPath,
        args: [SERVER_PATH, `--log=${h.logPath}`],
        env: {},
        languageIdMap: { fakelang: 'fake-lsp-lang' },
        initializationOptions: { token: 'init-token' },
      }
    },
    autoInstall: async (_provider, context) => {
      installs += 1
      captured = context
      return true
    },
  })
  const hover = await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  assert.ok(hover !== undefined)
  assert.equal(resolves, 2, '缺失 → 自动安装 → 重新 resolveServer')
  assert.equal(installs, 1)
  assert.equal(captured?.root, h.root)
  assert.equal(h.engine.sessionStatus(h.providerId, h.root)?.state, 'ready')
  await h.engine.request(h.actor, 'hover', 1, validRequest('hover'), h.call.context)
  assert.equal(installs, 1, '会话已就绪后不再调用自动安装')
})
