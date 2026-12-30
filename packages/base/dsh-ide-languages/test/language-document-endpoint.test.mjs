/**
 * 外部只读文档 / 类源码端点（v2）测试。
 *
 * 覆盖：
 * - `document-content` 纯逻辑：有界 seen URI 环、许可清单（工作区 / 可信根 / 本会话返回过）、
 *   软链逃逸、目录 / >2 MiB / NUL / 非法 UTF-8 / 不存在可读失败；
 * - 真实 stdio 假 LSP server + 真实 LanguageServerEngine：seen URI 来源、正文读取后
 *   `didOpen` 同一 URI + 文本、外部文档内 definition / hover、`didClose` 幂等；
 * - `jdt://` 类源码：`java/classFileContents`、LSP 3.18 `workspace/textDocumentContent`
 *   降级、类名 / 来源标题、超时、大小限制、位置请求不触发 didOpen / 文档同步；
 * - HTTP 路由：POST / 围栏（回环 Host / 方法 / 跨站 / content-type）。
 *
 * 依赖 lead 统一编译后的 `../lib/`（本地可先 `tsc -p tsconfig.json`）。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createChildProcessExecutionPort } from './fixtures/execution-port.mjs'
import {
  makeCallContext,
  makeDocumentSource,
  makeFakeLspProvider,
  makeTempWorkspace,
  notificationsOf,
  requestsOf,
  waitFor,
  waitForLog,
} from './fixtures/lsp-helpers.mjs'
import { makeLanguage } from './host-helpers.mjs'

const {
  LanguagePlatform,
} = await import('../lib/host/kernel.js')
const { LanguageServerEngine } = await import('../lib/host/lsp/engine.js')
const {
  LanguageDocumentEndpoint,
  registerLanguageDocumentRoutes,
  LANGUAGE_DOCUMENT_ROUTE,
} = await import('../lib/host/document-endpoint.js')
const {
  createNodeSourceDocumentFs,
  createSeenUris,
  readSourceDocument,
  EXTERNAL_DOCUMENT_MAX_BYTES,
} = await import('../lib/host/document-content.js')

// ───────────────────────── ① seen URI 有界环 ─────────────────────────

test('★ seen URI 环形：去重、默认 256 上限、淘汰最旧、可清空', () => {
  const ring = createSeenUris(3)
  ring.remember('a')
  ring.remember('b')
  ring.remember('a')
  assert.equal(ring.size, 2)
  ring.remember('c')
  ring.remember('d')
  assert.equal(ring.size, 3)
  assert.equal(ring.has('a'), false)
  assert.equal(ring.has('b'), true)
  assert.equal(ring.has('d'), true)
  ring.clear()
  assert.equal(ring.size, 0)
  assert.equal(ring.has('d'), false)

  const big = createSeenUris()
  for (let index = 0; index < 300; index += 1) big.remember(`file:///x/${String(index)}`)
  assert.equal(big.size, 256)
  assert.equal(big.has('file:///x/0'), false)
  assert.equal(big.has('file:///x/299'), true)
})

// ───────────────────────── ② 许可清单 / 防护（内存 fs） ─────────────────────────

/**
 * 一个够用的内存 fs（跟随软链求规范路径）。
 */
function memoryFs(input) {
  const files = new Map(Object.entries(input.files))
  const dirs = new Set(input.dirs ?? [])
  const addParents = (path) => {
    const parts = path.split('/').filter((part) => part !== '')
    for (let index = 1; index < parts.length; index += 1) dirs.add(`/${parts.slice(0, index).join('/')}`)
  }
  for (const path of files.keys()) addParents(path)
  const links = new Map(Object.entries(input.links ?? {}))
  const readErrors = new Map(Object.entries(input.readError ?? {}))
  const canonical = (path) => {
    const seen = new Set()
    let current = path
    while (links.has(current)) {
      if (seen.has(current)) throw new Error('symlink loop')
      seen.add(current)
      current = links.get(current)
    }
    return current
  }
  return {
    async resolve(path) {
      const key = canonical(path)
      if (!files.has(key) && !dirs.has(key)) throw new Error(`ENOENT: ${path}`)
      return { targetKey: key, displayPath: path }
    },
    contains(parent, child) {
      return child.targetKey === parent.targetKey || child.targetKey.startsWith(`${parent.targetKey}/`)
    },
    async stat(target) {
      const value = files.get(target.targetKey)
      if (value !== undefined) {
        const size = typeof value === 'string' ? Buffer.byteLength(value) : value.length
        return { type: 'file', size }
      }
      if (dirs.has(target.targetKey)) return { type: 'directory' }
      return undefined
    },
    async readByteRange(target, range) {
      const value = files.get(target.targetKey)
      const bytes = typeof value === 'string' ? Buffer.from(value) : value
      return bytes.subarray(range.offset, range.offset + range.length)
    },
    async readText(target) {
      const failure = readErrors.get(target.targetKey)
      if (failure !== undefined) throw failure
      const value = files.get(target.targetKey)
      if (value === undefined) throw new Error('ENOENT')
      return typeof value === 'string' ? value : Buffer.from(value).toString('utf8')
    },
  }
}

const ROOT = '/work/app'
const TOOL_ROOT = '/opt/tools/node_modules/server'
const INTERPRETER_ROOT = '/usr/local'
const ROOTS = [
  { path: ROOT, kind: 'workspace' },
  { path: TOOL_ROOT, kind: 'server', label: 'fake toolchain' },
  { path: INTERPRETER_ROOT, kind: 'toolchain' },
]

function treeOf(extra = {}) {
  return memoryFs({
    files: {
      [`${ROOT}/src/a.py`]: 'print("in workspace")\n',
      [`${TOOL_ROOT}/dist/typeshed/stdlib/builtins.pyi`]: 'def print(*args): ...\n',
      [`${INTERPRETER_ROOT}/lib/python3.12/os.py`]: 'def path():\n    pass\n',
      '/etc/passwd': 'root:x:0:0:root:/root:/bin/sh\n',
      ...extra.files,
    },
    dirs: [ROOT, `${ROOT}/src`, TOOL_ROOT, `${TOOL_ROOT}/dist`, '/opt/tools', INTERPRETER_ROOT, '/etc'],
    ...(extra.links === undefined ? {} : { links: extra.links }),
    ...(extra.readError === undefined ? {} : { readError: extra.readError }),
  })
}

test('★ 许可清单：工作区 / 可信根内可读并给出命中来源；许可外 not-allowed', async () => {
  const fs = treeOf()
  const inWorkspace = await readSourceDocument({ fs, absolutePath: `${ROOT}/src/a.py`, roots: ROOTS, seen: false })
  assert.equal(inWorkspace.ok, true)
  assert.equal(inWorkspace.value.matchedRoot?.kind, 'workspace')

  const inTool = await readSourceDocument({
    fs,
    absolutePath: `${TOOL_ROOT}/dist/typeshed/stdlib/builtins.pyi`,
    roots: ROOTS,
    seen: false,
  })
  assert.equal(inTool.ok, true)
  assert.equal(inTool.value.matchedRoot?.label, 'fake toolchain')

  const denied = await readSourceDocument({ fs, absolutePath: '/etc/passwd', roots: ROOTS, seen: false })
  assert.equal(denied.ok, false)
  assert.equal(denied.failure.code, 'not-allowed')

  const seen = await readSourceDocument({ fs, absolutePath: '/etc/passwd', roots: [], seen: true })
  assert.equal(seen.ok, true)
  assert.equal(seen.value.matchedRoot, undefined)
})

test('★ 软链逃逸：工作区 / 可信根里的软链指向区外 → not-allowed', async () => {
  const fs = treeOf({
    links: {
      [`${TOOL_ROOT}/escape.pyi`]: '/etc/passwd',
      [`${ROOT}/escape.py`]: '/etc/passwd',
    },
  })
  const tool = await readSourceDocument({ fs, absolutePath: `${TOOL_ROOT}/escape.pyi`, roots: ROOTS, seen: false })
  assert.equal(tool.ok, false)
  assert.equal(tool.failure.code, 'not-allowed')
  const workspace = await readSourceDocument({ fs, absolutePath: `${ROOT}/escape.py`, roots: ROOTS, seen: false })
  assert.equal(workspace.ok, false)
  assert.equal(workspace.failure.code, 'not-allowed')
})

test('★ 防护：目录 / 超过 2 MiB / 前 8 KiB 有 NUL / 非法 UTF-8 / 不存在均给可读失败码', async () => {
  const tooLarge = Buffer.alloc(EXTERNAL_DOCUMENT_MAX_BYTES + 1, 0x61)
  const fs = treeOf({
    files: {
      [`${TOOL_ROOT}/huge.pyi`]: tooLarge,
      [`${TOOL_ROOT}/blob.pyi`]: Buffer.from('abc\u0000def'),
    },
  })
  const huge = await readSourceDocument({ fs, absolutePath: `${TOOL_ROOT}/huge.pyi`, roots: ROOTS, seen: true })
  assert.equal(huge.ok, false)
  assert.equal(huge.failure.code, 'too-large')

  const blob = await readSourceDocument({ fs, absolutePath: `${TOOL_ROOT}/blob.pyi`, roots: ROOTS, seen: true })
  assert.equal(blob.ok, false)
  assert.equal(blob.failure.code, 'binary')

  const directory = await readSourceDocument({ fs, absolutePath: `${TOOL_ROOT}/dist`, roots: ROOTS, seen: false })
  assert.equal(directory.ok, false)
  assert.equal(directory.failure.code, 'not-allowed')
  assert.match(directory.failure.message, /directory/u)

  const notText = Object.assign(new Error('not text'), { code: 'FS_NOT_TEXT' })
  const invalid = await readSourceDocument({
    fs: treeOf({ files: { [`${TOOL_ROOT}/bad.pyi`]: 'x' }, readError: { [`${TOOL_ROOT}/bad.pyi`]: notText } }),
    absolutePath: `${TOOL_ROOT}/bad.pyi`,
    roots: ROOTS,
    seen: false,
  })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.failure.code, 'binary')

  const hidden = await readSourceDocument({ fs, absolutePath: `${TOOL_ROOT}/missing.pyi`, roots: ROOTS, seen: false })
  assert.equal(hidden.ok, false)
  assert.equal(hidden.failure.code, 'not-allowed', '未授权的缺失路径不暴露存在性')
  const missing = await readSourceDocument({ fs, absolutePath: `${TOOL_ROOT}/missing.pyi`, roots: ROOTS, seen: true })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.code, 'not-found')
})

test('★ 真实 Node fs 端口：目录 / NUL / 非法 UTF-8 / >2 MiB / 软链拒绝，正常文件可读', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-doc-fs-'))
  const outside = await mkdtemp(join(tmpdir(), 'dsh-doc-outside-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })
  const fs = createNodeSourceDocumentFs()
  const goodPath = join(dir, 'ok.pyi')
  await writeFile(goodPath, 'def print(*args): ...\n')
  assert.equal((await readSourceDocument({ fs, absolutePath: goodPath, roots: [{ path: dir, kind: 'server' }], seen: false })).ok, true)

  const binaryPath = join(dir, 'binary.pyi')
  await writeFile(binaryPath, Buffer.from([0x61, 0x00, 0x62]))
  const binary = await readSourceDocument({ fs, absolutePath: binaryPath, roots: [{ path: dir, kind: 'server' }], seen: false })
  assert.equal(binary.ok, false)
  assert.equal(binary.failure.code, 'binary')

  const badTextPath = join(dir, 'badutf8.pyi')
  await writeFile(badTextPath, Buffer.from([0xff, 0xfe, 0xfd]))
  const badText = await readSourceDocument({ fs, absolutePath: badTextPath, roots: [{ path: dir, kind: 'server' }], seen: false })
  assert.equal(badText.ok, false)
  assert.equal(badText.failure.code, 'binary')

  const hugePath = join(dir, 'huge.pyi')
  await writeFile(hugePath, Buffer.alloc(EXTERNAL_DOCUMENT_MAX_BYTES + 1, 0x61))
  const huge = await readSourceDocument({ fs, absolutePath: hugePath, roots: [{ path: dir, kind: 'server' }], seen: false })
  assert.equal(huge.ok, false)
  assert.equal(huge.failure.code, 'too-large')

  const linkPath = join(dir, 'escape.pyi')
  const secretPath = join(outside, 'secret.pyi')
  await writeFile(secretPath, 'secret\n')
  await symlink(secretPath, linkPath)
  const escaped = await readSourceDocument({ fs, absolutePath: linkPath, roots: [{ path: dir, kind: 'server' }], seen: false })
  assert.equal(escaped.ok, false)
  assert.equal(escaped.failure.code, 'not-allowed')
})

// ───────────────────────── ③ 引擎 + 假 LSP server 集成 ─────────────────────────

async function makeHarness(t, options = {}) {
  const workspace = makeTempWorkspace()
  const root = await realpath(workspace.root)
  const execution = createChildProcessExecutionPort()
  const docs = makeDocumentSource(options.initialDocs ?? { 'src/a.fakelang': 'inside\n' })
  const languageId = options.languageId ?? 'fakelang'
  const provider = makeFakeLspProvider({
    languageId,
    logPath: workspace.logPath,
    args: options.args ?? [],
    env: {},
    ...(options.languageIdMap === undefined ? {} : { languageIdMap: options.languageIdMap }),
    ...(options.features === undefined ? {} : { features: options.features }),
  })
  if (options.trustedRoot !== undefined) {
    provider.implementation.sourceRoots = async () => [
      { path: options.trustedRoot, kind: 'server', label: 'fake toolchain' },
    ]
  }
  if (options.languageId === 'java') {
    // 宿主不写具体语言：虚拟文档协议由 provider 声明（真实环境由语言包提供）。
    provider.implementation.documentProtocols = [
      {
        scheme: 'jdt',
        content: [
          { method: 'java/classFileContents', params: (uri) => ({ uri }) },
          {
            method: 'workspace/textDocumentContent',
            params: (uri) => ({ uri }),
            when: (capabilities) => {
              const workspace = capabilities?.workspace
              const content = workspace?.textDocumentContent
              if (content === undefined || content === null || content === false) return false
              if (typeof content === 'object' && Array.isArray(content.schemes)) {
                return content.schemes.includes('jdt')
              }
              return true
            },
          },
        ],
        metaOf: (uri) =>
          uri.includes('java.base') && uri.endsWith('/String.class')
            ? { label: 'String', detail: 'JDK · java.base', origin: 'toolchain' }
            : { label: 'Class', detail: 'classpath', origin: 'server' },
      },
    ]
  }
  const platform = new LanguagePlatform()
  platform.registerLanguage(
    makeLanguage({
      id: languageId,
      name: languageId,
      extensions: options.extensions ?? [`.${languageId}`],
    }),
  )
  platform.registerProvider({
    descriptor: provider.descriptor,
    implementation: provider.implementation,
    packId: provider.packId,
  })
  const engine = new LanguageServerEngine({
    execution: execution.port,
    documents: docs.documentSource,
    requestTimeoutMs: options.requestTimeoutMs ?? 3000,
    platform: 'test-platform',
    env: {},
    settingsFor: async () => ({}),
  })
  platform.setLanguageServerHandler(engine)
  const endpoint = new LanguageDocumentEndpoint({
    platform,
    engine,
    allowedRoots: () => [workspace.root],
    ...(options.maxDocumentBytes === undefined ? {} : { maxDocumentBytes: options.maxDocumentBytes }),
    ...(options.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.defaultTimeoutMs }),
  })
  t.after(async () => {
    await engine.disposeAll()
    workspace.cleanup()
  })
  const providerObject = { ...provider.descriptor, ...provider.implementation }
  const call = makeCallContext(provider.providerId, root, { languageId })
  return { workspace, root, execution, docs, provider, providerObject, platform, engine, endpoint, call }
}

test('★ 外部文档：位置结果返回的 URI 进 seen 清单 → content 读取并 didOpen 同一 URI/文本 → 文档内 definition / hover → close', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-doc-seen-'))
  t.after(async () => {
    await rm(outside, { recursive: true, force: true })
  })
  const externalPath = join(outside, 'builtins.fakelang')
  const externalText = 'def fake_builtin():\n    ...\n'
  await writeFile(externalPath, externalText)
  const externalUri = pathToFileURL(externalPath).href
  const h = await makeHarness(t, {
    args: [`--external-uri=${externalUri}`],
    // 只有 .fakelang：外部路径不在任何可信根内 → 只能靠 seen URI 来源。
    extensions: ['.fakelang'],
  })

  const definition = await h.engine.request(
    h.providerObject,
    'definition',
    1,
    { uri: 'src/a.fakelang', position: { line: 0, character: 0 } },
    h.call.context,
  )
  assert.equal(definition[0].uri, externalUri)
  assert.equal(h.engine.hasSeenUri(h.root, externalUri), true)

  const content = await h.endpoint.handle({
    action: 'content',
    root: h.root,
    sessionId: 's-1',
    uri: externalUri,
  })
  assert.equal(content.ok, true, content.ok ? '' : content.failure.message)
  assert.equal(content.value.text, externalText)
  assert.equal(content.value.label, 'builtins.fakelang')
  assert.equal(content.value.readOnly, true)
  assert.equal(content.value.languageId, 'fakelang')

  await waitForLog(
    h.workspace.logPath,
    (line) => line.dir === 'recv' && line.message?.method === 'textDocument/didOpen' && line.message?.params?.textDocument?.uri === externalUri,
    { label: 'external didOpen' },
  )
  const didOpens = notificationsOf(h.workspace.logPath, 'textDocument/didOpen')
  const opened = didOpens.find((line) => line.params?.textDocument?.uri === externalUri)
  assert.notEqual(opened, undefined, '外部文档要 didOpen 给语言服务')
  assert.equal(opened.params.textDocument.text, externalText, 'didOpen 的文本必须是刚读到的那一份')
  assert.equal(opened.params.textDocument.languageId, 'fake-lsp-lang')

  const inDoc = await h.endpoint.handle({
    action: 'location',
    root: h.root,
    uri: externalUri,
    line: 0,
    character: 4,
    kind: 'definition',
  })
  assert.equal(inDoc.ok, true, inDoc.ok ? '' : inDoc.failure.message)
  assert.equal(inDoc.value.kind, 'definition')
  assert.equal(inDoc.value.locations.length, 1)
  assert.equal(inDoc.value.locations[0].uri, externalUri)
  assert.equal(Object.hasOwn(inDoc.value.locations[0], 'path'), false, 'v2 Location 只在区内才归成工作区相对路径')

  const hover = await h.endpoint.handle({
    action: 'location',
    root: h.root,
    uri: externalUri,
    line: 0,
    character: 4,
    kind: 'hover',
  })
  assert.equal(hover.ok, true, hover.ok ? '' : hover.failure.message)
  assert.equal(hover.value.kind, 'hover')
  assert.equal(hover.value.text, '**fake hover**')

  const requests = requestsOf(h.workspace.logPath)
  const definitionRequest = requests.find(
    (request) => request.method === 'textDocument/definition' && request.params?.textDocument?.uri === externalUri,
  )
  assert.notEqual(definitionRequest, undefined, '文档内 definition 请求必须携带外部 URI')
  const hoverRequest = requests.find(
    (request) => request.method === 'textDocument/hover' && request.params?.textDocument?.uri === externalUri,
  )
  assert.notEqual(hoverRequest, undefined, '文档内 hover 请求必须携带外部 URI')

  const closed = await h.endpoint.handle({ action: 'close', root: h.root, uri: externalUri })
  assert.equal(closed.ok, true)
  assert.equal(closed.value, true)
  await waitFor(
    () =>
      notificationsOf(h.workspace.logPath, 'textDocument/didClose').filter(
        (line) => line.params?.textDocument?.uri === externalUri,
      ).length === 1,
    { label: 'external didClose' },
  )
  const again = await h.endpoint.handle({ action: 'close', root: h.root, uri: externalUri })
  assert.equal(again.ok, true)
  assert.equal(again.value, false, '重复 close 幂等 no-op')
  const afterClose = await h.endpoint.handle({
    action: 'location',
    root: h.root,
    uri: externalUri,
    line: 0,
    character: 0,
    kind: 'definition',
  })
  assert.equal(afterClose.ok, false)
  assert.equal(afterClose.failure.code, 'unsupported', '关闭后的外部文档位置请求要求重新打开')
})

test('★ 许可边界：未授权 / 未返回的任意文件、目录、过大、二进制一律拒绝，不 didOpen', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-doc-denied-'))
  t.after(async () => {
    await rm(outside, { recursive: true, force: true })
  })
  const secret = join(outside, 'secret.py')
  await writeFile(secret, 'top secret\n')
  const binary = join(outside, 'binary.pyi')
  await writeFile(binary, Buffer.from([0x61, 0x00, 0x62]))
  const huge = join(outside, 'huge.pyi')
  await writeFile(huge, Buffer.alloc(EXTERNAL_DOCUMENT_MAX_BYTES + 1, 0x61))
  const badText = join(outside, 'bad.pyi')
  await writeFile(badText, Buffer.from([0xff, 0xfe]))
  const h = await makeHarness(t, { extensions: ['.py', '.pyi'] })

  for (const [file, code] of [
    [secret, 'not-allowed'],
    [binary, 'not-allowed'],
    [huge, 'not-allowed'],
    [badText, 'not-allowed'],
    [join(outside, 'missing.py'), 'not-allowed'],
  ]) {
    const outcome = await h.endpoint.handle({
      action: 'content',
      root: h.root,
      uri: pathToFileURL(file).href,
    })
    assert.equal(outcome.ok, false, `${file} 不该被读取`)
    assert.equal(outcome.failure.code, code, `${file} 的失败码`)
  }
  const directory = await h.endpoint.handle({
    action: 'content',
    root: h.root,
    uri: pathToFileURL(outside).href,
  })
  assert.equal(directory.ok, false)
  assert.equal(directory.failure.code, 'not-allowed')
  assert.equal(notificationsOf(h.workspace.logPath, 'textDocument/didOpen').length, 0, '拒绝路径不能触发 didOpen')

  // 其它 scheme 与非 file://：一律拒绝，不读盘。
  for (const uri of ['https://example.invalid/a.py', 'untitled:Untitled-1', 'file:///etc/passwd']) {
    const outcome = await h.endpoint.handle({ action: 'content', root: h.root, uri })
    assert.equal(outcome.ok, false, uri)
    assert.equal(outcome.failure.code, 'not-allowed', uri)
  }
})

test('★ 可信根（provider.sourceRoots）内的外部文档无需 seen 也可读，并带来源名 / 卡片', async (t) => {
  const trusted = await mkdtemp(join(tmpdir(), 'dsh-doc-trusted-'))
  t.after(async () => {
    await rm(trusted, { recursive: true, force: true })
  })
  const stub = join(trusted, 'builtins.pyi')
  await writeFile(stub, 'def print(*args): ...\n')
  const binary = join(trusted, 'blob.pyi')
  await writeFile(binary, Buffer.from([0x61, 0x00, 0x62]))
  const huge = join(trusted, 'huge.pyi')
  await writeFile(huge, Buffer.alloc(EXTERNAL_DOCUMENT_MAX_BYTES + 1, 0x61))
  const invalidText = join(trusted, 'bad.pyi')
  await writeFile(invalidText, Buffer.from([0xff, 0xfe, 0xfd]))
  const h = await makeHarness(t, { extensions: ['.py', '.pyi'], trustedRoot: trusted })
  const outcome = await h.endpoint.handle({
    action: 'content',
    root: h.root,
    uri: pathToFileURL(stub).href,
  })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.failure.message)
  assert.equal(outcome.value.origin, 'server')
  assert.equal(outcome.value.detail, 'fake toolchain')
  await waitFor(
    () =>
      notificationsOf(h.workspace.logPath, 'textDocument/didOpen').filter(
        (line) => line.params?.textDocument?.uri === pathToFileURL(stub).href,
      ).length === 1,
    { label: 'trusted didOpen' },
  )
  for (const [file, code] of [
    [binary, 'binary'],
    [huge, 'too-large'],
    [invalidText, 'binary'],
  ]) {
    const result = await h.endpoint.handle({
      action: 'content',
      root: h.root,
      uri: pathToFileURL(file).href,
    })
    assert.equal(result.ok, false, `${file} 不该被读取`)
    assert.equal(result.failure.code, code, `${file} 的失败码`)
  }
})

test('★ 边界：根白名单外 / 非法 root / 非法 action / 非法位置参数给可读失败', async (t) => {
  const h = await makeHarness(t)
  const outsideRoot = await mkdtemp(join(tmpdir(), 'dsh-doc-root-'))
  t.after(async () => {
    await rm(outsideRoot, { recursive: true, force: true })
  })
  for (const input of [
    { action: 'unknown', root: h.root, uri: 'file:///x.py' },
    { action: 'content', root: 'relative/root', uri: 'file:///x.py' },
    { action: 'content', root: outsideRoot, uri: 'file:///x.py' },
    { action: 'content', root: h.root, uri: '' },
    { action: 'location', root: h.root, uri: 'file:///opt/x.py', line: -1, character: 0, kind: 'definition' },
    { action: 'location', root: h.root, uri: 'file:///opt/x.py', line: 0, character: 0, kind: 'bogus' },
    { action: 'location', root: h.root, uri: 'file:///opt/x.py', line: 0, character: 0, kind: 'definition' },
    { action: 'content', root: h.root, uri: 'file:///work/a.py', timeoutMs: 'fast' },
  ]) {
    const outcome = await h.endpoint.handle(input)
    assert.equal(outcome.ok, false, JSON.stringify(input))
    assert.equal(typeof outcome.failure.message, 'string')
    assert.ok(outcome.failure.message.length > 0)
  }
})

test('★ jdt:// 类源码：java/classFileContents 源码、类名 + 来源、大小限制；位置请求不触发同步', async (t) => {
  const classText = 'package java.lang;\npublic final class String {}\n'
  const h = await makeHarness(t, {
    languageId: 'java',
    extensions: ['.java'],
    args: [`--class-file=${classText}`],
  })
  const uri = 'jdt://contents/java.base/java.lang/String.class'
  const content = await h.endpoint.handle({
    action: 'content',
    root: h.root,
    languageId: 'java',
    uri,
  })
  assert.equal(content.ok, true, content.ok ? '' : content.failure.message)
  assert.equal(content.value.text, classText)
  assert.equal(content.value.label, 'String')
  assert.equal(content.value.detail, 'JDK · java.base')
  assert.equal(content.value.origin, 'toolchain')
  assert.equal(content.value.languageId, 'java')
  assert.equal(content.value.readOnly, true)
  const classFileRequests = requestsOf(h.workspace.logPath, 'java/classFileContents')
  assert.equal(classFileRequests.length, 1)
  assert.deepEqual(classFileRequests[0].params, { uri })
  assert.equal(notificationsOf(h.workspace.logPath, 'textDocument/didOpen').length, 0, '类源码不 didOpen 虚拟 URI')

  const hover = await h.endpoint.handle({
    action: 'location',
    root: h.root,
    languageId: 'java',
    uri,
    line: 1,
    character: 17,
    kind: 'hover',
  })
  assert.equal(hover.ok, true, hover.ok ? '' : hover.failure.message)
  assert.equal(hover.value.kind, 'hover')
  assert.equal(hover.value.text, '**fake hover**')
  const definition = await h.endpoint.handle({
    action: 'location',
    root: h.root,
    languageId: 'java',
    uri,
    line: 1,
    character: 17,
    kind: 'definition',
  })
  assert.equal(definition.ok, true, definition.ok ? '' : definition.failure.message)
  assert.equal(definition.value.kind, 'definition')
  assert.equal(definition.value.locations[0].uri, uri, 'jdt:// 位置结果保留 URI')
  assert.equal(notificationsOf(h.workspace.logPath, 'textDocument/didOpen').length, 0, '位置请求也不该尝试同步 jdt:// 文档')

  // 大小限制（类源码与外部文件同一上限口径）
  const small = await makeHarness(t, {
    languageId: 'java',
    extensions: ['.java'],
    args: [`--class-file=${classText}`],
    maxDocumentBytes: 8,
  })
  const tooLarge = await small.endpoint.handle({ action: 'content', root: small.root, languageId: 'java', uri })
  assert.equal(tooLarge.ok, false)
  assert.equal(tooLarge.failure.code, 'too-large')

  // 缺失 languageId / 不服务该语言的 provider → 可读失败
  const noLang = await h.endpoint.handle({ action: 'content', root: h.root, uri })
  assert.equal(noLang.ok, false)
  assert.equal(noLang.failure.code, 'invalid-request')
})

test('★ jdt:// 降级：私有方法失败且服务端声明 workspace.textDocumentContent 时读 { text }', async (t) => {
  const fallbackText = 'class String { /* from LSP 3.18 */ }\n'
  const h = await makeHarness(t, {
    languageId: 'java',
    extensions: ['.java'],
    args: [`--class-file-fallback=${fallbackText}`],
  })
  const uri = 'jdt://contents/java.base/java.lang/String.class'
  const outcome = await h.endpoint.handle({ action: 'content', root: h.root, languageId: 'java', uri })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.failure.message)
  assert.equal(outcome.value.text, fallbackText)
  const methods = requestsOf(h.workspace.logPath).map((request) => request.method)
  assert.ok(methods.includes('java/classFileContents'))
  assert.ok(methods.includes('workspace/textDocumentContent'))
  assert.deepEqual(requestsOf(h.workspace.logPath, 'workspace/textDocumentContent')[0].params, { uri })
})

test('★ 超时：位置请求超时给 timeout；类源码私有请求超时给可读正文失败（不再等待）', async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'dsh-doc-timeout-'))
  t.after(async () => {
    await rm(outside, { recursive: true, force: true })
  })
  const external = join(outside, 'slow.fakelang')
  await writeFile(external, 'x\n')
  const externalUri = pathToFileURL(external).href
  const h = await makeHarness(t, {
    args: ['--hang=textDocument/definition'],
    trustedRoot: outside,
    defaultTimeoutMs: 150,
  })
  const opened = await h.endpoint.handle({ action: 'content', root: h.root, uri: externalUri })
  assert.equal(opened.ok, true)
  const timedOut = await h.endpoint.handle({
    action: 'location',
    root: h.root,
    uri: externalUri,
    line: 0,
    character: 0,
    kind: 'definition',
    timeoutMs: 150,
  })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.failure.code, 'timeout')

  const classHarness = await makeHarness(t, {
    languageId: 'java',
    extensions: ['.java'],
    args: ['--hang=java/classFileContents'],
    defaultTimeoutMs: 150,
  })
  const classTimeout = await classHarness.endpoint.handle({
    action: 'content',
    root: classHarness.root,
    languageId: 'java',
    uri: 'jdt://contents/java.base/java.lang/String.class',
    timeoutMs: 150,
  })
  assert.equal(classTimeout.ok, false)
  assert.equal(classTimeout.failure.code, 'unavailable')
  assert.match(classTimeout.failure.message, /timed out/u)
})

// ───────────────────────── ④ HTTP 路由围栏 ─────────────────────────

test('★ POST /devtools-languages/document：围栏（Host / 方法 / 跨站 / content-type）与 JSON 往返', async (t) => {
  let handler
  let route
  const endpoint = {
    async handle(input) {
      return { ok: true, value: { echo: input.action } }
    },
  }
  const webServer = {
    host: undefined,
    register(definition) {
      route = definition
      handler = definition.handler
      return () => {
        handler = undefined
      }
    },
  }
  const dispose = registerLanguageDocumentRoutes(webServer, endpoint)
  t.after(() => dispose())
  assert.equal(route.path, LANGUAGE_DOCUMENT_ROUTE)
  const server = createServer((req, res) => {
    webServer.host = req.headers.host
    if (handler === undefined) {
      res.writeHead(500)
      res.end()
      return
    }
    void handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => await new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()
  const base = `http://127.0.0.1:${String(port)}`
  const post = async (body, headers = {}) => {
    const response = await fetch(`${base}${LANGUAGE_DOCUMENT_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    return { status: response.status, json: await response.json().catch(() => undefined) }
  }
  const ok = await post({ action: 'content', root: '/w', uri: 'file:///x.py' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, value: { echo: 'content' } })

  const get = await fetch(`${base}${LANGUAGE_DOCUMENT_ROUTE}`)
  assert.equal(get.status, 405)
  const cross = await post({ action: 'content' }, { 'sec-fetch-site': 'cross-site' })
  assert.equal(cross.status, 403)
  const plain = await fetch(`${base}${LANGUAGE_DOCUMENT_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  })
  assert.equal(plain.status, 415)
  const bad = await fetch(`${base}${LANGUAGE_DOCUMENT_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: 'not json',
  })
  assert.equal(bad.status, 400)
})
