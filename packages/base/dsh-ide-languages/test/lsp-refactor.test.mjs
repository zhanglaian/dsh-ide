/**
 * 代码动作解析 / 服务端命令 / workspace/applyEdit 的宿主测试（真实 Node 子进程假
 * LSP server，走 LspSession / LanguageServerEngine / LanguageFeatureEndpoint）。
 *
 * 覆盖：
 * - 客户端能力声明（applyEdit / executeCommand / codeAction data + resolveSupport）；
 * - codeActions 的未解析动作保留 data → `codeAction/resolve` 返回真实 WorkspaceEdit
 *   或 command；服务端未声明 resolveProvider 时给可读 unsupported、不发请求；超时取消；
 * - `workspace/executeCommand`：声明内命令返回结果、未声明命令拒绝、服务端错误可读、
 *   命令期间 `workspace/applyEdit` 经宿主钩子应用且回执 applied 正确、失败回执不假装成功；
 * - 端点 executeCommand 的根白名单 / 参数校验 / 无执行器 / 抛错归一；
 * - convert 层保留 data、codeActionToLsp 不泄漏 providerId、请求校验接受 resolve 字段。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateFeatureRequest } from '@zhangzhian/dsh-ide-shared/language-v2'
import { LanguageServerEngine, buildClientCapabilities, serverExecuteCommands, serverSupportsCodeActionResolve } from '../lib/host/lsp/index.js'
import { codeActionToLsp, convertCodeActions } from '../lib/host/lsp/index.js'
import { LanguageFeatureEndpoint } from '../lib/host/remote.js'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'
import {
  failureOfCall,
  makeCallContext,
  makeDocumentSource,
  makeFakeLspProvider,
  makeTempWorkspace,
  readLog,
  requestsOf,
  validRequest,
  waitFor,
} from './fixtures/lsp-helpers.mjs'

const RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }

function makeHarness(t, options = {}) {
  const workspace = makeTempWorkspace('dsh-lsp-refactor-')
  const execution = createChildProcessExecutionPort()
  const docs = makeDocumentSource(options.initialDocs)
  const provider = makeFakeLspProvider({
    logPath: workspace.logPath,
    args: options.args ?? [],
    env: options.env ?? {},
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    documents: docs.documentSource,
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.applyEdit === undefined ? {} : { applyEdit: options.applyEdit }),
    env: { DSH_TEST_ENV: 'yes' },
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
    engine,
    provider,
    actor: provider.implementation,
    providerId: provider.providerId,
    call,
  }
}

test('客户端能力：声明 applyEdit / executeCommand / codeAction data + resolveSupport', () => {
  const capabilities = buildClientCapabilities(false)
  assert.equal(capabilities.workspace.applyEdit, true)
  assert.deepEqual(capabilities.workspace.executeCommand, { dynamicRegistration: false })
  assert.equal(capabilities.textDocument.codeAction.dataSupport, true)
  assert.deepEqual(capabilities.textDocument.codeAction.resolveSupport, { properties: ['edit'] })
  const kinds = capabilities.textDocument.codeAction.codeActionLiteralSupport.codeActionKind.valueSet
  for (const kind of ['refactor', 'refactor.extract.function', 'refactor.extract.variable', 'refactor.inline', 'refactor.change.signature']) {
    assert.ok(kinds.includes(kind), `missing code action kind ${kind}`)
  }
})

test('能力解析：resolveProvider / executeCommandProvider.commands 的容错', () => {
  assert.equal(serverSupportsCodeActionResolve({ codeActionProvider: { resolveProvider: true } }), true)
  assert.equal(serverSupportsCodeActionResolve({ codeActionProvider: { resolveProvider: false } }), false)
  assert.equal(serverSupportsCodeActionResolve({ codeActionProvider: true }), false)
  assert.equal(serverSupportsCodeActionResolve(null), false)
  assert.deepEqual(
    serverExecuteCommands({ executeCommandProvider: { commands: ['a', 'b', 'a', 3, ''] } }),
    ['a', 'b'],
  )
  assert.deepEqual(serverExecuteCommands({ executeCommandProvider: true }), [])
  assert.deepEqual(serverExecuteCommands(undefined), [])
})

test('convert 层：未解析动作保留 data；codeActionToLsp 只送 title/kind/isPreferred/data，不泄漏 providerId', () => {
  const actions = convertCodeActions(
    [
      {
        title: 'Extract to method',
        kind: 'refactor.extract.method',
        data: { pid: '4', rid: '1' },
      },
      { title: 'Bare command', command: 'x.run', arguments: [1] },
    ],
    { root: '/w', uri: 'a.fake' },
  )
  assert.deepEqual(actions[0].data, { pid: '4', rid: '1' })
  assert.equal(actions[0].edit, undefined)
  const wire = codeActionToLsp({ ...actions[0], providerId: 'fake#server' })
  assert.deepEqual(wire, {
    title: 'Extract to method',
    kind: 'refactor.extract.method',
    data: { pid: '4', rid: '1' },
  })
  assert.equal('providerId' in wire, false)
  assert.equal(validateFeatureRequest('codeActions', 1, {
    uri: 'a.fake',
    range: RANGE,
    context: { diagnostics: [] },
    resolve: wire,
  }), undefined)
  assert.match(
    validateFeatureRequest('codeActions', 1, {
      uri: 'a.fake',
      range: RANGE,
      context: { diagnostics: [] },
      resolve: { title: '' },
    }) ?? '',
    /request\.resolve/u,
  )
})

test('codeActions → codeAction/resolve：真实服务端返回 WorkspaceEdit / command；未解析动作带 data', async (t) => {
  const h = makeHarness(t, { args: ['--code-action-resolve'] })
  const listed = await h.engine.request(h.actor, 'codeActions', 1, validRequest('codeActions'), h.call.context)
  assert.equal(listed.length, 6)
  const extract = listed.find((action) => action.title === 'Extract to method')
  assert.ok(extract !== undefined)
  assert.equal(extract.edit, undefined, 'jdtls-like unresolved action has no edit yet')
  assert.deepEqual(extract.data, { id: 'extract-method', uri: 'file://' + h.root + '/a.fakelang' })

  // 未解析动作原样带回（含 data）→ resolve 得到真实 edit。
  const resolved = await h.engine.request(
    h.actor,
    'codeActions',
    1,
    {
      uri: 'a.fakelang',
      range: RANGE,
      context: { diagnostics: [] },
      resolve: {
        title: extract.title,
        kind: extract.kind,
        data: extract.data,
      },
    },
    h.call.context,
  )
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].title, 'Extract to method')
  assert.equal(resolved[0].edit.changes.length, 1)
  assert.equal(resolved[0].edit.changes[0].uri, 'a.fakelang')
  assert.deepEqual(resolved[0].edit.changes[0].edits, [
    { range: RANGE, newText: 'extracted(' },
  ])
  const resolveRequests = requestsOf(h.logPath, 'codeAction/resolve')
  assert.equal(resolveRequests.length, 1)
  assert.deepEqual(resolveRequests[0].params, {
    title: 'Extract to method',
    kind: 'refactor.extract.function',
    data: { id: 'extract-method', uri: 'file://' + h.root + '/a.fakelang' },
  })
  assert.equal('providerId' in resolveRequests[0].params, false)

  // resolve 为 command 的动作。
  const commandResolved = await h.engine.request(
    h.actor,
    'codeActions',
    1,
    {
      uri: 'a.fakelang',
      range: RANGE,
      context: { diagnostics: [] },
      resolve: { title: 'Resolve to command', kind: 'refactor.rewrite', data: { id: 'resolve-command' } },
    },
    h.call.context,
  )
  assert.equal(commandResolved[0].command.command, 'fake.echo')
  assert.deepEqual(commandResolved[0].command.arguments, ['resolved'])

  // 服务端 resolve 返回没有 edit/command 的动作：透传（客户端按「无编辑」报错）。
  const emptyResolved = await h.engine.request(
    h.actor,
    'codeActions',
    1,
    {
      uri: 'a.fakelang',
      range: RANGE,
      context: { diagnostics: [] },
      resolve: { title: 'Resolve to nothing', kind: 'refactor.extract.variable', data: { id: 'resolve-empty' } },
    },
    h.call.context,
  )
  assert.equal(emptyResolved.length, 1)
  assert.equal(emptyResolved[0].edit, undefined)
  assert.equal(emptyResolved[0].command, undefined)
})

test('codeActions resolve：服务端没声明 resolveProvider → 可读 unsupported 且不发请求', async (t) => {
  const h = makeHarness(t, { args: [] })
  const failure = await failureOfCall(
    h.engine.request(
      h.actor,
      'codeActions',
      1,
      {
        uri: 'a.fakelang',
        range: RANGE,
        context: { diagnostics: [] },
        resolve: { title: 'No resolve', data: { id: 'x' } },
      },
      h.call.context,
    ),
  )
  assert.equal(failure.code, 'unsupported')
  assert.match(failure.message, /codeAction\/resolve/u)
  assert.equal(requestsOf(h.logPath, 'codeAction/resolve').length, 0)
})

test('codeActions resolve：超时发 $/cancelRequest 并回 timeout', async (t) => {
  const h = makeHarness(t, {
    args: ['--code-action-resolve', '--hang=codeAction/resolve'],
    requestTimeoutMs: 120,
  })
  const failure = await failureOfCall(
    h.engine.request(
      h.actor,
      'codeActions',
      1,
      {
        uri: 'a.fakelang',
        range: RANGE,
        context: { diagnostics: [] },
        resolve: { title: 'Hang', data: { id: 'extract-method', uri: 'file://' + h.root + '/a.fakelang' } },
      },
      h.call.context,
    ),
  )
  assert.equal(failure.code, 'timeout')
  const cancelled = await waitFor(
    () => readLog(h.logPath).some((line) => line.dir === 'recv' && line.message?.method === '$/cancelRequest'),
    { label: '$/cancelRequest after resolve timeout' },
  )
  assert.equal(cancelled, true)
})

test('workspace/executeCommand：声明内命令返回结果；未声明命令可读拒绝；服务端错误可读', async (t) => {
  const h = makeHarness(t, { args: ['--execute-command'] })
  const echo = await h.engine.executeCommand(h.actor, 'fake.echo', ['x', 2], h.call.context)
  assert.deepEqual(echo.result, { echo: ['x', 2] })
  assert.deepEqual(echo.appliedEdits, [])
  assert.equal(requestsOf(h.logPath, 'workspace/executeCommand').length, 1)

  const unadvertised = await failureOfCall(h.engine.executeCommand(h.actor, 'fake.notThere', [], h.call.context))
  assert.equal(unadvertised.code, 'unsupported')
  assert.match(unadvertised.message, /fake\.notThere/u)
  assert.equal(requestsOf(h.logPath, 'workspace/executeCommand').length, 1)

  const exploded = await failureOfCall(h.engine.executeCommand(h.actor, 'fake.fail', [], h.call.context))
  assert.equal(exploded.code, 'provider-failed')
  assert.match(exploded.message, /fake command exploded/u)
})

test('workspace/executeCommand → workspace/applyEdit：经宿主钩子应用、回执 applied:true 并回传预览', async (t) => {
  const calls = []
  const preview = {
    ok: true,
    issues: [],
    files: [{ uri: 'a.fakelang', kind: 'modify', before: 'old', after: 'from-command' }],
    affected: ['a.fakelang'],
  }
  const h = makeHarness(t, {
    args: ['--execute-command'],
    applyEdit: async (edit, context) => {
      calls.push({ edit, root: context.root })
      return { applied: true, preview }
    },
  })
  const outcome = await h.engine.executeCommand(h.actor, 'fake.applyEdit', ['a.fakelang'], h.call.context)
  assert.deepEqual(outcome.result, { applied: true, reply: { applied: true } })
  assert.deepEqual(outcome.appliedEdits, [preview])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].root, h.root)
  assert.deepEqual(calls[0].edit.changes, [
    {
      uri: 'a.fakelang',
      version: 1,
      edits: [{ range: RANGE, newText: 'from-command' }],
    },
  ])

  // 服务端日志里能看到客户端对 workspace/applyEdit 的回执 applied:true。
  const replies = readLog(h.logPath)
    .filter((line) => line.dir === 'recv' && line.message?.method === undefined && line.message?.result !== undefined)
    .map((line) => line.message.result)
  assert.ok(replies.some((reply) => reply.applied === true))
})

test('workspace/applyEdit：钩子拒绝 / 缺钩子 / 越界编辑都回 applied:false，不假装成功', async (t) => {
  // 钩子返回 applied:false。
  const rejected = makeHarness(t, {
    args: ['--execute-command'],
    applyEdit: async () => ({ applied: false, failureReason: 'conflict on a.fakelang' }),
  })
  const rejectedOutcome = await rejected.engine.executeCommand(rejected.actor, 'fake.applyEdit', [], rejected.call.context)
  assert.deepEqual(rejectedOutcome.result, {
    applied: false,
    reply: { applied: false, failureReason: 'conflict on a.fakelang' },
  })
  assert.deepEqual(rejectedOutcome.appliedEdits, [])
  await rejected.engine.disposeAll()

  // 没有 applyEdit 钩子。
  const noHook = makeHarness(t, { args: ['--execute-command'] })
  const noHookOutcome = await noHook.engine.executeCommand(noHook.actor, 'fake.applyEdit', [], noHook.call.context)
  assert.equal(noHookOutcome.result.applied, false)
  assert.match(noHookOutcome.result.reply.failureReason, /not enabled/u)
  await noHook.engine.disposeAll()

  // 服务端给的编辑出工作区：URI 保留为 file://，宿主网关拒绝（这里钩子模拟网关拒绝）
  // → applied:false，不假装成功。
  const calls = []
  const outOfRoot = makeHarness(t, {
    args: ['--execute-command'],
    applyEdit: async (edit) => {
      calls.push(edit)
      const outside = edit.changes.some((change) => change.uri.startsWith('file:'))
      return outside
        ? { applied: false, failureReason: 'workspace edit targets a URI outside the workspace' }
        : { applied: true }
    },
  })
  const badOutcome = await outOfRoot.engine.executeCommand(outOfRoot.actor, 'fake.applyEditReject', [], outOfRoot.call.context)
  assert.equal(badOutcome.result.applied, false)
  assert.match(badOutcome.result.reply.failureReason, /outside/iu)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].changes[0].uri, 'file:///outside-workspace/secret.txt')
  assert.deepEqual(badOutcome.appliedEdits, [])
})

test('workspace/executeCommand：已中止的调用回 cancelled；无 executeCommandProvider 时可读拒绝', async (t) => {
  const h = makeHarness(t, { args: ['--execute-command'] })
  const controller = new AbortController()
  controller.abort()
  const call = makeCallContext(h.providerId, h.root, { signal: controller.signal })
  const cancelled = await failureOfCall(h.engine.executeCommand(h.actor, 'fake.echo', [], call.context))
  assert.equal(cancelled.code, 'cancelled')

  const plain = makeHarness(t, { args: [] })
  const unsupported = await failureOfCall(plain.engine.executeCommand(plain.actor, 'fake.echo', [], plain.call.context))
  assert.equal(unsupported.code, 'unsupported')
  assert.match(unsupported.message, /fake\.echo/u)
})

test('LanguageFeatureEndpoint.executeCommand：根白名单 / 参数校验 / 注入执行器 / 失败归一', async (t) => {
  const workspace = makeTempWorkspace('dsh-endpoint-command-')
  const other = makeTempWorkspace('dsh-endpoint-other-')
  t.after(() => {
    workspace.cleanup()
    other.cleanup()
  })
  const calls = []
  const preview = { ok: true, issues: [], files: [], affected: [] }
  const endpoint = new LanguageFeatureEndpoint({
    allowedRoots: () => [workspace.root],
    executeCommand: async (input) => {
      calls.push(input)
      if (input.command === 'throw') throw new Error('boom from executor')
      return { result: { echoed: input.args }, appliedEdits: [preview] }
    },
  })
  const ok = await endpoint.executeCommand({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'java.action.demo',
    arguments: [1, 'two'],
  })
  assert.deepEqual(ok, { ok: true, value: { echoed: [1, 'two'] }, appliedEdits: [preview] })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, [1, 'two'])

  const denied = await endpoint.executeCommand({
    root: other.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'x',
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.failure.code, 'permission-denied')

  const badArgs = await endpoint.executeCommand({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'x',
    arguments: 'not-an-array',
  })
  assert.equal(badArgs.ok, false)
  assert.equal(badArgs.failure.code, 'invalid-request')

  const noCommand = await endpoint.executeCommand({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    command: '  ',
  })
  assert.equal(noCommand.ok, false)
  assert.equal(noCommand.failure.code, 'invalid-request')

  const thrown = await endpoint.executeCommand({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'throw',
  })
  assert.equal(thrown.ok, false)
  assert.equal(thrown.failure.code, 'provider-failed')
  assert.match(thrown.failure.message, /boom from executor/u)

  const noExecutor = new LanguageFeatureEndpoint({ allowedRoots: () => [workspace.root] })
  const unsupported = await noExecutor.executeCommand({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    command: 'x',
  })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.failure.code, 'unsupported')
})

test('provider 扩展操作：白名单 / when 能力 / 参数与结果转换 / WorkspaceEdit 安全转换', async (t) => {
  const h = makeHarness(t)
  h.actor.operations = [
    {
      id: 'test.hover',
      method: 'textDocument/hover',
      params: (input, context) => ({
        textDocument: { uri: context.lspUri(String(input.uri)) },
        position: input.position,
      }),
      result: (value) => ({ hovered: value !== null && value !== undefined }),
    },
    {
      id: 'test.rename',
      method: 'textDocument/rename',
      result: (value, context) => context.workspaceEdit(value),
    },
    {
      id: 'test.disabled',
      method: 'textDocument/hover',
      when: () => false,
      result: () => ({ shouldNotHappen: true }),
    },
    {
      id: 'test.badResult',
      method: 'textDocument/hover',
      result: () => {
        throw new Error('result converter exploded')
      },
    },
  ]
  const hovered = await h.engine.operation(
    h.actor,
    'test.hover',
    { uri: 'a.fakelang', position: { line: 0, character: 0 } },
    h.call.context,
  )
  assert.deepEqual(hovered, { hovered: true })
  const hoverRequests = requestsOf(h.logPath, 'textDocument/hover')
  assert.equal(hoverRequests.length, 1)
  assert.match(hoverRequests[0].params.textDocument.uri, /\/a\.fakelang$/u)
  assert.deepEqual(hoverRequests[0].params.position, { line: 0, character: 0 })

  // 结果转换里给的安全转换把 LSP WorkspaceEdit 转成 v2 相对 URI 形状。
  const edit = await h.engine.operation(h.actor, 'test.rename', {}, h.call.context)
  assert.equal(edit.changes[0].uri, 'a.fakelang')
  assert.equal(edit.changes[0].edits[0].newText, 'renamed')
  assert.ok(Array.isArray(edit.resourceOperations))

  // 未声明的操作 / when 返回 false / 结果转换抛错。
  const undeclared = await failureOfCall(h.engine.operation(h.actor, 'test.nope', {}, h.call.context))
  assert.equal(undeclared.code, 'unsupported')
  assert.match(undeclared.message, /does not declare operation "test\.nope"/u)
  const beforeDisabled = requestsOf(h.logPath, 'textDocument/hover').length
  const disabled = await failureOfCall(h.engine.operation(h.actor, 'test.disabled', {}, h.call.context))
  assert.equal(disabled.code, 'unsupported')
  assert.match(disabled.message, /not supported/u)
  assert.equal(requestsOf(h.logPath, 'textDocument/hover').length, beforeDisabled)
  const badResult = await failureOfCall(h.engine.operation(h.actor, 'test.badResult', {}, h.call.context))
  assert.equal(badResult.code, 'invalid-response')
  assert.match(badResult.message, /result converter exploded/u)
})

test('LanguageFeatureEndpoint.serverOperation：根白名单 / 参数校验 / 注入执行器 / 失败归一', async (t) => {
  const workspace = makeTempWorkspace('dsh-endpoint-operation-')
  const other = makeTempWorkspace('dsh-endpoint-operation-other-')
  t.after(() => {
    workspace.cleanup()
    other.cleanup()
  })
  const calls = []
  const endpoint = new LanguageFeatureEndpoint({
    allowedRoots: () => [workspace.root],
    serverOperation: async (input) => {
      calls.push(input)
      if (input.operation === 'throw') throw new Error('operation executor exploded')
      return { form: { title: 'Change Signature', fields: [] }, state: input.input }
    },
  })
  const ok = await endpoint.serverOperation({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    operation: 'dsh.refactor.prepareForm',
    input: { uri: 'a.java', range: RANGE },
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.value.form, { title: 'Change Signature', fields: [] })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].input, { uri: 'a.java', range: RANGE })

  const defaultInput = await endpoint.serverOperation({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    operation: 'dsh.refactor.prepareForm',
  })
  assert.equal(defaultInput.ok, true)
  assert.deepEqual(calls[1].input, {})

  const denied = await endpoint.serverOperation({
    root: other.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    operation: 'x',
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.failure.code, 'permission-denied')

  for (const input of [
    { root: workspace.root, languageId: 'java', providerId: '', operation: 'x' },
    { root: workspace.root, languageId: '', providerId: 'java#jdtls', operation: 'x' },
    { root: workspace.root, languageId: 'java', providerId: 'java#jdtls', operation: ' ' },
    { root: workspace.root, languageId: 'java', providerId: 'java#jdtls', operation: 'x', input: 'nope' },
  ]) {
    const bad = await endpoint.serverOperation(input)
    assert.equal(bad.ok, false)
    assert.equal(bad.failure.code, 'invalid-request')
  }

  const thrown = await endpoint.serverOperation({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    operation: 'throw',
  })
  assert.equal(thrown.ok, false)
  assert.equal(thrown.failure.code, 'provider-failed')
  assert.match(thrown.failure.message, /operation executor exploded/u)

  const noHandler = new LanguageFeatureEndpoint({ allowedRoots: () => [workspace.root] })
  const unsupported = await noHandler.serverOperation({
    root: workspace.root,
    languageId: 'java',
    providerId: 'java#jdtls',
    operation: 'x',
  })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.failure.code, 'unsupported')
})
