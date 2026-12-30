/**
 * 语言 Agent 服务 / 工具的 LSP 端到端冒烟（真实 LanguagePlatform + LSP 引擎 + stdio
 * 子进程 + fake LSP server fixture）。
 *
 * 与单元测试的 fake provider 不同：这里 `devtoolsLanguageAgent` 的诊断、定义、引用、
 * 文档符号、代码动作与语言服务状态/日志/重启全部走真实 v2 Feature Gateway → LSP 引擎
 * 会话 → 子进程 JSON-RPC；验证同一份 Host 服务与 7 个 `ide_*` 工具在真实 LSP 栈上的
 * 请求形状、结果整形、有界输出与服务生命周期。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { LanguagePlatform } from '../lib/host/kernel.js'
import { attachLspEngine } from '../lib/host/lsp/index.js'
import { createWorkspaceReadPort, lspDocumentSourceFromNode } from '../lib/host/ports.js'
import { LanguageFeatureEndpoint } from '../lib/host/remote.js'
import { ServerStatusEndpoint } from '../lib/host/server-status-endpoint.js'
import { createLanguageAgentApi } from '../lib/host/language-agent-api.js'
import { registerLanguageTools } from '../lib/host/language-tools.js'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'
import {
  FEATURE_IDS,
  makeFakeLspProvider,
  makeLanguage,
  makeManifest,
  makeTempWorkspace,
} from './fixtures/lsp-helpers.mjs'

const LANG = 'fakelang'
const PROVIDER_ID = 'fake-lsp-pack#server'

function makeExec(root, sessionId = 'lsp-session') {
  return {
    agent: { session: { header: { id: sessionId, cwd: root } } },
    signal: new AbortController().signal,
  }
}

function makeStack(t) {
  const workspace = makeTempWorkspace()
  fs.writeFileSync(path.join(workspace.root, 'a.fakelang'), 'class A {\n  method() {}\n}\n')
  fs.mkdirSync(path.join(workspace.root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(workspace.root, 'src', 'b.fakelang'), 'function b() {\n  return 1\n}\n')
  fs.mkdirSync(path.join(workspace.root, 'node_modules', 'dep'), { recursive: true })
  fs.writeFileSync(path.join(workspace.root, 'node_modules', 'dep', 'x.fakelang'), 'class X {}\n')

  const execution = createChildProcessExecutionPort()
  const provider = makeFakeLspProvider({ logPath: workspace.logPath })
  const platform = new LanguagePlatform({ ports: { execution: execution.port } })
  const engine = attachLspEngine(platform, {
    execution: execution.port,
    documents: lspDocumentSourceFromNode(workspace.root),
    snippetSupport: true,
  })
  const manifest = makeManifest({ packId: provider.packId, languageId: LANG, features: FEATURE_IDS })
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
  const allowedRoots = () => [workspace.root]
  const endpoint = new LanguageFeatureEndpoint({ platform, allowedRoots })
  const projectEnabledChanges = []
  const serverStatus = new ServerStatusEndpoint({
    platform,
    engine,
    allowedRoots,
    sessionRoot: () => workspace.root,
    onProjectEnabledChange: async (input) => {
      projectEnabledChanges.push(input)
      return { ok: true }
    },
  })
  const workspacePort = createWorkspaceReadPort({ root: workspace.root })
  const api = createLanguageAgentApi({
    platform: () => platform,
    endpoint,
    serverStatus,
    workspace: workspacePort,
  })
  const tools = new Map()
  registerLanguageTools(
    {
      tools: {
        register(tool) {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      },
    },
    api,
  )
  t.after(async () => {
    for (const dispose of [...disposers].reverse()) dispose()
    platform.dispose()
    await engine.disposeAll()
    endpoint.dispose()
    workspace.cleanup()
  })
  return { workspace, execution, engine, platform, endpoint, serverStatus, api, tools, projectEnabledChanges }
}

test('devtoolsLanguageAgent + ide_* tools work end to end over a real LSP stdio session', async (t) => {
  const stack = makeStack(t)
  const { workspace, execution, tools, api } = stack
  const root = workspace.root
  const exec = makeExec(root)

  // ── diagnostics：单文件（4 个严重级别、来源归因、只保留契约字段） ──
  const diagnosticsTool = tools.get('ide_diagnostics')
  const single = await diagnosticsTool.execute({ path: 'a.fakelang' }, exec)
  assert.equal(single.ok, true, JSON.stringify(single))
  assert.equal(single.scope, 'file')
  assert.equal(single.filesScanned, 1)
  assert.equal(single.filesWithDiagnostics, 1)
  assert.deepEqual(single.counts, { error: 1, warning: 1, information: 1, hint: 1, total: 4 })
  assert.equal(single.truncated, false)
  assert.deepEqual(single.skipped, [])
  assert.deepEqual(
    single.diagnostics.map((item) => [item.uri, item.severity, item.message]),
    [
      ['a.fakelang', 'error', 'pull error'],
      ['a.fakelang', 'warning', 'pull warning'],
      ['a.fakelang', 'information', 'pull info'],
      ['a.fakelang', 'hint', 'pull hint'],
    ],
  )
  assert.ok(single.diagnostics.every((item) => item.providerId === PROVIDER_ID))
  assert.deepEqual(single.diagnostics[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 4 },
  })
  assert.equal(single.diagnostics[0].source, 'fake-lsp')
  assert.equal(single.diagnostics[0].code, 'FAKE001')
  assert.equal('related' in single.diagnostics[0], false)
  assert.equal('tags' in single.diagnostics[0], false)
  const singleText = diagnosticsTool.output.render({ path: 'a.fakelang' }, single)[0].text
  assert.match(singleText, /Diagnostics \(file in .*\): 1 error\(s\), 1 warning\(s\), 1 information, 1 hint\(s\)/)
  assert.match(singleText, /a\.fakelang:0:0 error: pull error \[fake-lsp:FAKE001\]/)

  // ── diagnostics：整个工作区有界扫描（跳过 node_modules；两个源文件 × 4 条） ──
  const workspaceScan = await api.diagnostics({ root, sessionId: 'lsp-session' })
  assert.equal(workspaceScan.ok, true, JSON.stringify(workspaceScan))
  assert.equal(workspaceScan.scope, 'workspace')
  assert.equal(workspaceScan.filesScanned, 2)
  assert.equal(workspaceScan.filesWithDiagnostics, 2)
  assert.deepEqual(workspaceScan.counts, { error: 2, warning: 2, information: 2, hint: 2, total: 8 })
  assert.deepEqual(
    [...new Set(workspaceScan.diagnostics.map((item) => item.uri))].sort(),
    ['a.fakelang', 'src/b.fakelang'],
  )
  assert.equal(workspaceScan.truncated, false)
  assert.ok(workspaceScan.skipped.some((entry) => entry.includes('node_modules/ (skipped directory)')))
  // 所有 LSP 请求共享同一个惰懒启动会话
  assert.equal(execution.starts.length, 1)

  // ── definition / references / documentSymbols / codeActions ──
  const definition = await tools
    .get('ide_definition')
    .execute({ path: 'a.fakelang', line: 0, character: 0 }, exec)
  assert.equal(definition.ok, true, JSON.stringify(definition))
  assert.equal(definition.languageId, LANG)
  assert.deepEqual(definition.providers, [PROVIDER_ID])
  assert.deepEqual(definition.locations, [
    { uri: 'a.fakelang', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } } },
  ])

  const references = await tools
    .get('ide_references')
    .execute({ path: 'a.fakelang', line: 0, character: 0 }, exec)
  assert.equal(references.ok, true, JSON.stringify(references))
  assert.equal(references.locations.length, 2)
  assert.equal(references.locations[0].uri, 'a.fakelang')
  assert.equal(references.locations[1].uri, 'refs.fake')

  const symbols = await tools.get('ide_document_symbols').execute({ path: 'a.fakelang' }, exec)
  assert.equal(symbols.ok, true, JSON.stringify(symbols))
  assert.equal(symbols.total, 3)
  assert.equal(symbols.truncated, false)
  assert.equal(symbols.symbols.length, 2)
  assert.equal(symbols.symbols[0].name, 'FakeClass')
  assert.equal(symbols.symbols[0].kind, 'class')
  assert.equal(symbols.symbols[0].children[0].name, 'fakeMethod')
  assert.equal(symbols.symbols[1].name, 'fakeFn')
  const symbolsText = tools.get('ide_document_symbols').output.render({ path: 'a.fakelang' }, symbols)[0].text
  assert.match(symbolsText, /class FakeClass — class detail @ 0:0/)
  assert.match(symbolsText, /\n {2}method fakeMethod @ 1:2/)

  const actions = await tools
    .get('ide_code_actions')
    .execute({ path: 'a.fakelang', line: 0, character: 0 }, exec)
  assert.equal(actions.ok, true, JSON.stringify(actions))
  assert.equal(actions.actions.length, 3)
  assert.equal(actions.actions[0].title, 'Fix fake')
  assert.equal(actions.actions[0].kind, 'quickfix')
  assert.equal(actions.actions[0].isPreferred, true)
  assert.equal(actions.actions[0].hasEdit, true)
  assert.equal(actions.actions[0].hasCommand, false)
  assert.equal(actions.actions[0].providerId, PROVIDER_ID)
  assert.equal(actions.actions[1].hasEdit, false)
  assert.equal(actions.actions[1].hasCommand, true)
  assert.equal(actions.actions[2].hasCommand, true)
  for (const action of actions.actions) {
    assert.deepEqual(
      Object.keys(action).sort(),
      ['title', 'hasEdit', 'hasCommand', 'isPreferred', ...(action.kind === undefined ? [] : ['kind']), ...(action.providerId === undefined ? [] : ['providerId'])].sort(),
    )
    assert.equal('edit' in action, false)
    assert.equal('command' in action, false)
    assert.equal('data' in action, false)
  }
  const actionsText = tools.get('ide_code_actions').output.render({ path: 'a.fakelang', line: 0, character: 0 }, actions)[0].text
  assert.match(actionsText, /- Fix fake \[quickfix\] \(preferred; has edit\)/)
  assert.match(actionsText, /Summaries only: applying code actions is not supported/)
  assert.equal(execution.starts.length, 1)

  // ── 语言服务状态 / 日志 / 动作 ──
  const servicesTool = tools.get('ide_language_services')
  const services = await servicesTool.execute({}, exec)
  assert.equal(services.ok, true, JSON.stringify(services))
  assert.equal(services.servers.length, 1)
  assert.equal(services.servers[0].providerId, PROVIDER_ID)
  assert.equal(services.servers[0].state, 'ready')
  assert.equal(services.servers[0].healthy, true)
  assert.equal(typeof services.servers[0].pid, 'number')
  assert.equal('logs' in services, false)
  const servicesText = servicesTool.output.render({}, services)[0].text
  assert.match(servicesText, /Language services: 1 row\(s\)/)
  assert.match(servicesText, /fake-lsp-pack#server {2}ready {2}healthy/)

  const withLogs = await servicesTool.execute({ includeLogs: true, logsLines: 5 }, exec)
  assert.equal(withLogs.ok, true)
  assert.equal(withLogs.logs.length, 1)
  assert.equal(withLogs.logs[0].providerId, PROVIDER_ID)
  assert.equal(withLogs.logs[0].ok, true)
  assert.ok(Array.isArray(withLogs.logs[0].lines))
  assert.ok(withLogs.logs[0].lines.length <= 5)

  const actionTool = tools.get('ide_language_service_action')
  const restarted = await actionTool.execute({ action: 'restart', providerId: PROVIDER_ID }, exec)
  assert.deepEqual(restarted, { ok: true, action: 'restart', providerId: PROVIDER_ID })
  // restart 自身立即重建会话；随后的语言请求直接复用新会话。
  const afterRestart = await tools
    .get('ide_definition')
    .execute({ path: 'a.fakelang', line: 0, character: 0 }, exec)
  assert.equal(afterRestart.ok, true, JSON.stringify(afterRestart))
  assert.equal(execution.starts.length, 2)

  const stopped = await actionTool.execute({ action: 'stop', providerId: PROVIDER_ID }, exec)
  assert.deepEqual(stopped, { ok: true, action: 'stop', providerId: PROVIDER_ID })
  const afterStop = await servicesTool.execute({}, exec)
  assert.equal(afterStop.ok, true)
  assert.equal(afterStop.servers[0].state, 'stopped')
  assert.equal(afterStop.servers[0].healthy, false)

  const disabled = await actionTool.execute({ action: 'disable-project', providerId: PROVIDER_ID }, exec)
  assert.deepEqual(disabled, { ok: true, action: 'disable-project', providerId: PROVIDER_ID })
  const enabled = await actionTool.execute({ action: 'enable-project', providerId: PROVIDER_ID }, exec)
  assert.deepEqual(enabled, { ok: true, action: 'enable-project', providerId: PROVIDER_ID })
  assert.deepEqual(
    stack.projectEnabledChanges.map((input) => [input.providerId, input.enabled]),
    [
      [PROVIDER_ID, false],
      [PROVIDER_ID, true],
    ],
  )

  // 渲染检查：动作成功提示带下一步
  assert.match(
    actionTool.output.render({ action: 'restart', providerId: PROVIDER_ID }, restarted)[0].text,
    /Restarted language service "fake-lsp-pack#server"\. Use ide_language_services/,
  )
})
