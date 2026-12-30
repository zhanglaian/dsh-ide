#!/usr/bin/env node
/**
 * 真实 Node 子进程假 LSP server（仅测试）。
 *
 * 走 stdin/stdout 的 LSP base protocol（Content-Length 字节帧 + JSON-RPC 2.0），所有收发行
 * 以 JSONL 追加到 `--log=<path>`，测试据此断言握手能力、文档同步、取消、服务端请求应答与退出。
 *
 * 参数（均 `--name=value`）：
 * - `--log=<path>`：JSONL 日志文件（缺省不记录）。
 * - `--without=<feature,…>`：从 initialize 能力里去掉这些 v2 feature 对应的服务端字段
 *   （如 `hover,semanticTokens`；`diagnostics` 只去掉 pull 的 diagnosticProvider）。
 * - `--diagnostics=pull|push`（默认 pull）：pull 时声明 diagnosticProvider 并响应
 *   textDocument/diagnostic；push 时不声明 diagnosticProvider、只发 publishDiagnostics。
 *   两种模式都会在 didOpen/didChange 后发 publishDiagnostics。
 * - `--hang=<method,…>`：收到这些 LSP 方法（如 `textDocument/hover`）只记录不响应，直到
 *   收到 `$/cancelRequest` 才回 -32800（测取消/超时）。
 * - `--crash=<method,…>`：收到这些方法立即退出（exit code 3），不回响应（测崩溃重启）。
 * - `--bad-response=<method,…>`：对这些方法返回标量 42（测 invalid-response）。
 * - `--probe`：initialize 后向客户端发 server→client 请求：workspace/configuration、
 *   client/registerCapability、window/workDoneProgress/create、workspace/workspaceFolders、
 *   fake/unknownRequest（未知方法应回 MethodNotFound），并先发一条 $/progress 通知。
 * - `--init-delay=<ms>`：延迟 initialize 响应（测共享握手 Promise）。
 */
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)

function arg(name, fallback = '') {
  const prefix = `--${name}=`
  const hit = argv.find((item) => item.startsWith(prefix))
  return hit === undefined ? fallback : hit.slice(prefix.length)
}

function list(name) {
  return arg(name, '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

const logPath = arg('log')
const without = new Set(list('without'))
const hangMethods = new Set(list('hang'))
const crashMethods = new Set(list('crash'))
const badMethods = new Set(list('bad-response'))
const diagnosticsMode = arg('diagnostics', 'pull') === 'push' ? 'push' : 'pull'
const probe = argv.includes('--probe')
// 代码动作 resolve / 服务端命令 / workspace/applyEdit 测试（默认关闭，保持旧用例不变）。
const codeActionResolve = argv.includes('--code-action-resolve')
const executeCommandEnabled = argv.includes('--execute-command')
const initDelayMs = Number(arg('init-delay', '0')) || 0
// >0 时，同一 URI 的第 N+1 次 textDocument/diagnostic 返回 { kind:'unchanged' }（测引擎缓存回退）
const pullUnchangedAfter = Number(arg('pull-unchanged', '0')) || 0
// 文档 / 类源码端点测试用：
// --external-uri=<uri>：textDocument/definition 指向这个外部目标（测 seen URI 许可）；
// --class-file=<text>：java/classFileContents 返回源码；
// --class-file-fallback=<text>：声明并实现 workspace/textDocumentContent 降级路径。
const externalUri = arg('external-uri')
const classFileText = arg('class-file')
const classFileFallbackText = arg('class-file-fallback')

function append(record) {
  if (logPath === '') return
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    fs.appendFileSync(logPath, `${JSON.stringify({ ts: Date.now(), ...record })}\n`)
  } catch {
    // 日志失败不影响协议行为
  }
}

append({ dir: 'lifecycle', event: 'start', pid: process.pid, argv })

const FEATURE_CAPABILITY = {
  definition: 'definitionProvider',
  declaration: 'declarationProvider',
  typeDefinition: 'typeDefinitionProvider',
  implementation: 'implementationProvider',
  references: 'referencesProvider',
  hover: 'hoverProvider',
  completion: 'completionProvider',
  documentSymbols: 'documentSymbolProvider',
  workspaceSymbols: 'workspaceSymbolProvider',
  signatureHelp: 'signatureHelpProvider',
  rename: 'renameProvider',
  formatting: 'documentFormattingProvider',
  rangeFormatting: 'documentRangeFormattingProvider',
  codeActions: 'codeActionProvider',
  diagnostics: 'diagnosticProvider',
  documentHighlight: 'documentHighlightProvider',
  foldingRange: 'foldingRangeProvider',
  selectionRange: 'selectionRangeProvider',
  semanticTokens: 'semanticTokensProvider',
  inlayHints: 'inlayHintProvider',
  callHierarchyPrepare: 'callHierarchyProvider',
  callHierarchyIncomingCalls: 'callHierarchyProvider',
  callHierarchyOutgoingCalls: 'callHierarchyProvider',
  typeHierarchyPrepare: 'typeHierarchyProvider',
  typeHierarchySupertypes: 'typeHierarchyProvider',
  typeHierarchySubtypes: 'typeHierarchyProvider',
}

let rootUri = 'file:///workspace'
const docs = new Map()
const hung = new Map()
const pullCounts = new Map()
/** 服务端主动请求（workspace/applyEdit）的待回执：id → resolve。 */
const pendingServerRequests = new Map()
let nextServerRequestId = 8000
let buffer = Buffer.alloc(0)
let closed = false

const uriOf = (relative) => `${rootUri.replace(/\/+$/u, '')}/${relative}`
const range = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })
const docUri = (params, fallback = 'a.fakelang') => params?.textDocument?.uri ?? uriOf(fallback)

function capabilities() {
  const caps = {
    textDocumentSync: 1,
    completionProvider: { triggerCharacters: ['.'] },
    signatureHelpProvider: { triggerCharacters: ['('] },
    renameProvider: { prepareProvider: false },
    codeActionProvider: { codeActionKinds: ['quickfix'], ...(codeActionResolve ? { resolveProvider: true } : {}) },
  }
  // `--without=<feature>` 按 v2 feature 名去掉对应能力位；多个 feature 共用同一能力位
  // （调用层次 / 类型层次各 3 个）时，去掉任一个都收窄整个能力位。
  const disabledCapabilities = new Set(
    [...without].map((feature) => FEATURE_CAPABILITY[feature]).filter((key) => key !== undefined),
  )
  for (const [feature, key] of Object.entries(FEATURE_CAPABILITY)) {
    if (feature === 'diagnostics') continue
    if (disabledCapabilities.has(key)) continue
    caps[key] =
      feature === 'semanticTokens'
        ? {
            legend: {
              tokenTypes: ['keyword', 'function', 'variable', 'string', 'comment', 'type'],
              tokenModifiers: ['declaration', 'readonly'],
            },
            full: true,
          }
        : true
  }
  if (diagnosticsMode === 'pull' && !without.has('diagnostics')) {
    caps.diagnosticProvider = { interFileDependencies: false, workspaceDiagnostics: false }
  }
  // codeActionProvider 需要对象形状（resolveProvider）；上面的统一循环只给 true。
  if (without.has('codeActions')) {
    delete caps.codeActionProvider
  } else {
    caps.codeActionProvider = {
      codeActionKinds: ['quickfix', 'refactor.extract.function'],
      ...(codeActionResolve ? { resolveProvider: true } : {}),
    }
  }
  if (classFileFallbackText !== '') {
    caps.workspace = { textDocumentContent: { schemes: ['jdt'] } }
  }
  if (executeCommandEnabled) {
    caps.executeCommandProvider = {
      commands: ['fake.echo', 'fake.applyEdit', 'fake.applyEditReject', 'fake.fail'],
    }
  }
  return caps
}

/** 向客户端发一条请求，等它的回执（测试 workspace/applyEdit）。 */
function requestClient(method, params) {
  const id = nextServerRequestId
  nextServerRequestId += 1
  return new Promise((resolve) => {
    pendingServerRequests.set(id, resolve)
    sendMessage({ jsonrpc: '2.0', id, method, params })
  })
}

/** `workspace/executeCommand` 的假实现（只在 --execute-command 时可达）。 */
async function handleExecuteCommand(id, params) {
  const command = params?.command
  const args = Array.isArray(params?.arguments) ? params.arguments : []
  if (command === 'fake.echo') {
    respond(id, { echo: args })
    return
  }
  if (command === 'fake.fail') {
    respondError(id, -32603, 'fake command exploded')
    return
  }
  if (command === 'fake.applyEdit' || command === 'fake.applyEditReject') {
    const target = command === 'fake.applyEdit' && typeof args[0] === 'string' ? args[0] : uriOf('a.fakelang')
    const edit =
      command === 'fake.applyEdit'
        ? {
            documentChanges: [
              {
                textDocument: { uri: target, version: 1 },
                edits: [{ range: range(0, 0, 0, 4), newText: 'from-command' }],
              },
            ],
          }
        : {
            documentChanges: [
              {
                textDocument: { uri: 'file:///outside-workspace/secret.txt', version: 1 },
                edits: [{ range: range(0, 0, 0, 1), newText: 'nope' }],
              },
            ],
          }
    const reply = await requestClient('workspace/applyEdit', { edit, label: `fake ${command}` })
    respond(id, { applied: reply?.result?.applied === true, reply: reply?.result ?? null })
    return
  }
  respondError(id, -32601, `fake command ${String(command)} is not implemented`)
}

function lspDiagnostics(prefix, versionText = '') {
  return [
    {
      range: range(0, 0, 0, 4),
      severity: 1,
      code: 'FAKE001',
      source: 'fake-lsp',
      message: `${prefix} error${versionText}`,
      tags: [1],
      relatedInformation: [
        { location: { uri: uriOf('related.fake'), range: range(1, 0, 1, 3) }, message: 'related info' },
      ],
    },
    { range: range(1, 0, 1, 2), severity: 2, code: 200, source: 'fake-lsp', message: `${prefix} warning${versionText}` },
    { range: range(2, 0, 2, 1), severity: 3, code: 'FAKE003', source: 'fake-lsp', message: `${prefix} info${versionText}` },
    { range: range(3, 0, 3, 1), severity: 4, source: 'fake-lsp', message: `${prefix} hint${versionText}` },
  ]
}

function publish(uri) {
  const doc = docs.get(uri)
  const versionText = diagnosticsMode === 'push' && doc !== undefined ? ` v${String(doc.version)}` : ''
  sendMessage({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, diagnostics: lspDiagnostics('push', versionText) },
  })
}

function sendMessage(message) {
  if (closed) return
  append({ dir: 'send', message })
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.from(`Content-Length: ${String(body.length)}\r\n\r\n`, 'ascii')
  process.stdout.write(Buffer.concat([header, body]))
}

function respond(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  sendMessage({ jsonrpc: '2.0', id, error: { code, message } })
}

function startProbes() {
  sendMessage({
    jsonrpc: '2.0',
    method: '$/progress',
    params: { token: 'fake-token', value: { kind: 'begin', title: 'fake' } },
  })
  sendMessage({
    jsonrpc: '2.0',
    id: 9001,
    method: 'workspace/configuration',
    params: { items: [{ section: 'fake.section' }, { section: 'fake.missing' }, {}] },
  })
  sendMessage({ jsonrpc: '2.0', id: 9002, method: 'client/registerCapability', params: { registrations: [] } })
  sendMessage({ jsonrpc: '2.0', id: 9003, method: 'window/workDoneProgress/create', params: { token: 'fake-token' } })
  sendMessage({ jsonrpc: '2.0', id: 9004, method: 'workspace/workspaceFolders', params: null })
  sendMessage({ jsonrpc: '2.0', id: 9005, method: 'fake/unknownRequest', params: {} })
}

function finish(code) {
  if (closed) return
  closed = true
  append({ dir: 'lifecycle', event: 'exit', pid: process.pid, code })
  process.exit(code)
}

function resultFor(method, params) {
  switch (method) {
    case 'textDocument/definition':
      return { uri: externalUri === '' ? docUri(params) : externalUri, range: range(0, 0, 0, 4) }
    case 'java/classFileContents':
      return classFileText === '' ? undefined : classFileText
    case 'workspace/textDocumentContent':
      return classFileFallbackText === '' ? undefined : { text: classFileFallbackText }
    case 'textDocument/declaration':
      return [
        { uri: uriOf('declaration-a.fake'), range: range(0, 0, 0, 2) },
        { uri: docUri(params), range: range(1, 1, 1, 3) },
      ]
    case 'textDocument/typeDefinition':
      return [
        {
          targetUri: uriOf('types.fake'),
          targetRange: range(0, 0, 0, 2),
          targetSelectionRange: range(0, 1, 0, 3),
          originSelectionRange: range(0, 0, 0, 1),
        },
      ]
    case 'textDocument/implementation':
      return [
        {
          targetUri: uriOf('impl.fake'),
          targetRange: range(2, 0, 2, 4),
          targetSelectionRange: range(2, 1, 2, 3),
        },
      ]
    case 'textDocument/references':
      return [
        { uri: docUri(params), range: range(0, 0, 0, 4) },
        { targetUri: uriOf('refs.fake'), targetSelectionRange: range(3, 2, 3, 5), targetRange: range(3, 0, 3, 6) },
      ]
    case 'textDocument/hover':
      return { contents: { kind: 'markdown', value: '**fake hover**' }, range: range(0, 0, 0, 4) }
    case 'textDocument/completion':
      return {
        isIncomplete: true,
        items: [
          {
            label: 'fakeCompletion',
            kind: 3,
            detail: 'detail',
            documentation: { kind: 'markdown', value: 'docs' },
            insertText: 'fake(${1:arg})',
            insertTextFormat: 2,
            textEdit: { range: range(0, 0, 0, 4), newText: 'fake(${1:arg})' },
            additionalTextEdits: [{ range: range(1, 0, 1, 0), newText: 'import fake\n' }],
            command: { title: 'Run fake', command: 'fake.run', arguments: [1] },
            filterText: 'fake',
            sortText: '0001',
            data: { id: 42 },
          },
          { label: 'plain', kind: 1 },
        ],
      }
    case 'textDocument/documentSymbol':
      return [
        {
          name: 'FakeClass',
          detail: 'class detail',
          kind: 5,
          range: range(0, 0, 4, 0),
          selectionRange: range(0, 6, 0, 11),
          children: [
            { name: 'fakeMethod', kind: 6, range: range(1, 2, 2, 3), selectionRange: range(1, 2, 1, 8) },
          ],
        },
        { name: 'fakeFn', kind: 12, range: range(5, 0, 6, 0), selectionRange: range(5, 9, 5, 15) },
      ]
    case 'workspace/symbol':
      return [
        { name: 'FakeClass', kind: 5, location: { uri: uriOf('class.fake'), range: range(1, 0, 1, 10) }, containerName: 'fake' },
        { name: 'FakeFn', kind: 12, location: { uri: uriOf('a.fakelang'), range: range(0, 0, 0, 4) } },
      ]
    case 'textDocument/signatureHelp':
      return {
        signatures: [
          {
            label: 'fake(a: number)',
            documentation: 'signature doc',
            parameters: [{ label: [5, 6], documentation: 'param doc' }],
          },
          {
            label: 'fake(a: number, b: string)',
            documentation: { kind: 'markdown', value: 'overloaded **fake**' },
            parameters: [{ label: [5, 6] }, { label: 'b: string' }],
          },
        ],
        activeSignature: 0,
        activeParameter: 0,
      }
    case 'textDocument/rename':
      return {
        documentChanges: [
          {
            textDocument: { uri: docUri(params), version: 1 },
            edits: [{ range: range(0, 0, 0, 4), newText: 'renamed' }],
          },
          { kind: 'create', uri: uriOf('generated/new.fake'), options: { overwrite: true } },
          { kind: 'rename', oldUri: uriOf('old.fake'), newUri: uriOf('new.fake') },
          { kind: 'delete', uri: uriOf('gone.fake'), options: { recursive: false, ignoreIfNotExists: true } },
        ],
      }
    case 'textDocument/formatting':
      return [{ range: range(0, 0, 0, 0), newText: '// formatted\n' }]
    case 'textDocument/rangeFormatting':
      return [{ range: params?.range ?? range(0, 0, 0, 1), newText: 'range-formatted' }]
    case 'textDocument/codeAction':
      return [
        {
          title: 'Fix fake',
          kind: 'quickfix',
          diagnostics: Array.isArray(params?.context?.diagnostics) ? params.context.diagnostics.slice(0, 1) : [],
          isPreferred: true,
          edit: {
            documentChanges: [
              { textDocument: { uri: docUri(params), version: 1 }, edits: [{ range: range(0, 0, 0, 4), newText: 'fixed' }] },
              { kind: 'create', uri: uriOf('generated/action.fake') },
            ],
          },
        },
        { title: 'Run fake command', command: 'fake.command', arguments: [1, 'two'] },
        {
          title: 'Refactor fake',
          kind: 'refactor',
          command: { title: 'Apply refactor', command: 'fake.refactor', arguments: ['x'] },
        },
        ...(codeActionResolve
          ? [
              {
                title: 'Extract to method',
                kind: 'refactor.extract.function',
                data: { id: 'extract-method', uri: docUri(params) },
              },
              {
                title: 'Resolve to command',
                kind: 'refactor.rewrite',
                data: { id: 'resolve-command', title: 'Resolved command' },
              },
              {
                title: 'Resolve to nothing',
                kind: 'refactor.extract.variable',
                data: { id: 'resolve-empty' },
              },
            ]
          : []),
      ]
    case 'codeAction/resolve': {
      const data = params?.data
      if (data?.id === 'extract-method') {
        return {
          title: params.title,
          kind: params.kind,
          edit: {
            documentChanges: [
              {
                textDocument: { uri: data.uri, version: 1 },
                edits: [{ range: range(0, 0, 0, 4), newText: 'extracted(' }],
              },
            ],
          },
        }
      }
      if (data?.id === 'resolve-command') {
        return {
          title: params.title,
          kind: params.kind,
          command: { title: 'Resolved command', command: 'fake.echo', arguments: ['resolved'] },
        }
      }
      if (data?.id === 'resolve-empty') return { title: params.title, kind: params.kind }
      return undefined
    }
    case 'textDocument/diagnostic':
      if (diagnosticsMode !== 'pull') return undefined
      if (pullUnchangedAfter > 0) {
        const uri = docUri(params)
        const count = (pullCounts.get(uri) ?? 0) + 1
        pullCounts.set(uri, count)
        if (count > pullUnchangedAfter) return { kind: 'unchanged', resultId: 'pull-1' }
      }
      return { kind: 'full', resultId: 'pull-1', items: lspDiagnostics('pull') }
    case 'textDocument/documentHighlight':
      return [
        { range: range(0, 0, 0, 4), kind: 2 },
        { range: range(0, 5, 0, 7), kind: 3 },
        { range: range(1, 0, 1, 2), kind: 1 },
      ]
    case 'textDocument/foldingRange':
      return [
        { startLine: 0, endLine: 2, kind: 'comment' },
        { startLine: 3, endLine: 5, kind: 'imports' },
        { startLine: 6, endLine: 7 },
      ]
    case 'textDocument/selectionRange': {
      const positions = Array.isArray(params?.positions) ? params.positions : [{ line: 0, character: 0 }]
      return positions.map((position) => ({
        range: {
          start: { line: position.line, character: position.character },
          end: { line: position.line, character: position.character + 1 },
        },
        parent: {
          range: range(position.line, 0, position.line + 1, 0),
          parent: { range: range(0, 0, 10, 0) },
        },
      }))
    }
    case 'textDocument/semanticTokens/full':
      // 三枚 token：line 0 col 0 'keyw' keyword；同 line col 5 'fun' function + declaration；
      // line 1 col 2 长度 3 type + readonly（相对 delta 编码）。
      return { resultId: 'sem-1', data: [0, 0, 4, 0, 0, 0, 5, 3, 1, 1, 1, 2, 4, 5, 2] }
    case 'textDocument/inlayHint':
      return [
        {
          position: { line: 0, character: 4 },
          label: ' type: Fake',
          kind: 1,
          tooltip: { kind: 'markdown', value: 'fake hint' },
          paddingLeft: true,
        },
        {
          position: { line: 1, character: 0 },
          label: [{ value: 'arg', tooltip: 'argument' }],
          kind: 2,
          paddingRight: true,
        },
      ]
    case 'textDocument/prepareCallHierarchy':
      return [
        {
          name: 'fakeCaller',
          kind: 12,
          detail: 'function detail',
          uri: docUri(params),
          range: range(0, 0, 0, 4),
          selectionRange: range(0, 9, 0, 13),
          data: { id: 'caller-1' },
        },
        {
          name: 'FakeClass.method',
          kind: 6,
          uri: uriOf('caller.fake'),
          range: range(1, 0, 3, 1),
          selectionRange: range(1, 2, 1, 8),
        },
      ]
    case 'callHierarchy/incomingCalls':
      return [
        {
          from: {
            name: 'callerMain',
            kind: 12,
            detail: 'main',
            uri: uriOf('main.fake'),
            range: range(0, 0, 0, 4),
            selectionRange: range(0, 0, 0, 4),
            data: { id: 'main-1' },
          },
          fromRanges: [range(2, 4, 2, 8), range(3, 1, 3, 2)],
        },
      ]
    case 'callHierarchy/outgoingCalls':
      return [
        {
          to: {
            name: 'callee',
            kind: 12,
            uri: docUri(params),
            range: range(1, 0, 1, 6),
            selectionRange: range(1, 0, 1, 6),
          },
          fromRanges: [range(0, 4, 0, 9)],
        },
      ]
    case 'textDocument/prepareTypeHierarchy':
      return [
        {
          name: 'FakeBase',
          kind: 5,
          detail: 'class detail',
          uri: docUri(params),
          range: range(0, 0, 4, 0),
          selectionRange: range(0, 6, 0, 14),
          data: { id: 'type-1' },
        },
      ]
    case 'typeHierarchy/supertypes':
      return [
        {
          name: 'FakeSuper',
          kind: 5,
          uri: uriOf('super.fake'),
          range: range(0, 0, 0, 5),
          selectionRange: range(0, 0, 0, 5),
        },
      ]
    case 'typeHierarchy/subtypes':
      return [
        {
          name: 'FakeSub',
          kind: 5,
          uri: docUri(params),
          range: range(2, 0, 2, 7),
          selectionRange: range(2, 0, 2, 7),
          data: { id: 'sub-1' },
        },
      ]
    default:
      return undefined
  }
}

function handleRequest(message) {
  const { id, method, params } = message
  append({ dir: 'recv', message })
  if (method === 'initialize') {
    const complete = () => {
      if (typeof params?.rootUri === 'string' && params.rootUri !== '') rootUri = params.rootUri
      respond(id, { capabilities: capabilities(), serverInfo: { name: 'fake-lsp', version: '1.0.0' } })
      if (probe) setTimeout(startProbes, 0)
    }
    if (initDelayMs > 0) setTimeout(complete, initDelayMs)
    else complete()
    return
  }
  if (method === 'shutdown') {
    respond(id, null)
    return
  }
  if (method === 'workspace/executeCommand' && executeCommandEnabled) {
    void handleExecuteCommand(id, params)
    return
  }
  if (crashMethods.has(method)) {
    finish(3)
    return
  }
  if (hangMethods.has(method)) {
    hung.set(id, { method, params })
    return
  }
  if (badMethods.has(method)) {
    respond(id, 42)
    return
  }
  const result = resultFor(method, params)
  if (result === undefined) respondError(id, -32601, `fake server does not implement ${method}`)
  else respond(id, result)
}

function handleNotification(message) {
  const { method, params } = message
  append({ dir: 'recv', message })
  switch (method) {
    case 'textDocument/didOpen': {
      const document = params?.textDocument
      if (document !== undefined && typeof document.uri === 'string') {
        docs.set(document.uri, {
          text: typeof document.text === 'string' ? document.text : '',
          version: typeof document.version === 'number' ? document.version : 1,
        })
        publish(document.uri)
      }
      return
    }
    case 'textDocument/didChange': {
      const document = params?.textDocument
      const changes = Array.isArray(params?.contentChanges) ? params.contentChanges : []
      const last = changes[changes.length - 1]
      if (document !== undefined && typeof document.uri === 'string') {
        const existing = docs.get(document.uri) ?? { text: '', version: 0 }
        if (last !== undefined && typeof last.text === 'string') existing.text = last.text
        if (typeof document.version === 'number') existing.version = document.version
        docs.set(document.uri, existing)
        publish(document.uri)
      }
      return
    }
    case 'textDocument/didClose': {
      const uri = params?.textDocument?.uri
      if (typeof uri === 'string') {
        docs.delete(uri)
        sendMessage({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } })
      }
      return
    }
    case '$/cancelRequest': {
      const id = params?.id
      const pending = hung.get(id)
      if (pending !== undefined) {
        hung.delete(id)
        respondError(id, -32800, 'Request cancelled')
      }
      return
    }
    case 'exit':
      finish(0)
      return
    default:
      return
  }
}

function handleMessage(message) {
  if (typeof message.method === 'string') {
    if (message.id !== undefined && message.id !== null) handleRequest(message)
    else handleNotification(message)
    return
  }
  // 客户端对服务端主动请求的响应（probe）：只记录，供测试断言。
  append({ dir: 'recv', message })
  if (typeof message.id === 'number' && pendingServerRequests.has(message.id)) {
    const resolve = pendingServerRequests.get(message.id)
    pendingServerRequests.delete(message.id)
    resolve(message.result === undefined ? message : { result: message.result, error: message.error })
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) break
    const header = buffer.subarray(0, headerEnd).toString('ascii')
    let length = -1
    for (const line of header.split('\r\n')) {
      const cut = line.indexOf(':')
      if (cut < 0) continue
      if (line.slice(0, cut).trim().toLowerCase() === 'content-length') {
        length = Number(line.slice(cut + 1).trim())
      }
    }
    if (!Number.isInteger(length) || length < 0) {
      buffer = buffer.subarray(headerEnd + 4)
      continue
    }
    const bodyStart = headerEnd + 4
    if (buffer.length < bodyStart + length) break
    const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
    buffer = buffer.subarray(bodyStart + length)
    let message
    try {
      message = JSON.parse(body)
    } catch {
      continue
    }
    handleMessage(message)
  }
})
process.stdin.on('end', () => finish(0))
process.stdin.on('close', () => finish(0))
process.on('SIGTERM', () => finish(0))
process.on('SIGINT', () => finish(0))
process.stdout.on('error', () => finish(0))
process.stdin.resume()
