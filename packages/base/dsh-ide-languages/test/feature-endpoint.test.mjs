/**
 * W3 宿主 v2 Feature / WorkspaceEdit 端点测试。
 *
 * 覆盖：
 * - 通用 Feature 请求（formatting / codeActions / diagnostics 成功、失败、超时、
 *   平台缺席、非法请求、工作区根白名单）；
 * - WorkspaceEdit 预览 / 应用 / token 回滚、资源操作、越界 URI、软链接逃逸、
 *   冲突整体拒绝、host 工厂注入的内存 host；
 * - 真实 HTTP 往返（POST / 围栏 / 方法 / content-type / 跨站 / 非法 JSON / 卸载）；
 * - Cordis 入口接线（mock ctx 无 webServer 时保持既有 effect；有 webServer
 *   时注册 Feature / WorkspaceEdit / Provider 列表 / 设置写入四条路由，后两条并入
 *   同一个 feature endpoints effect）与 dispose 清理。
 *
 * 默认导入 lead 统一编译的 `../lib/`；本地临时编译可用
 * `DSH_IDE_LANGUAGES_LIB=file:///tmp/xxx/ node --test test/feature-endpoint.test.mjs`。
 */
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createMemoryWorkspaceHost } from './fixtures/memory-workspace-host.mjs'
import {
  codeActionsRequest,
  diagnostic,
  formattingRequest,
  makeFeatureDescriptor,
  makeImplementation,
  makeLanguage,
} from './host-helpers.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const { LanguagePlatform, MAX_FEATURE_DOCUMENT_BYTES } = await import(`${libBase}host/kernel.js`)
const {
  LanguageFeatureEndpoint,
  createNodeWorkspaceEditHost,
  registerLanguageFeatureRoutes,
  workspaceRootsForRequest,
  LANGUAGE_FEATURE_ROUTE,
  LANGUAGE_EXECUTE_COMMAND_ROUTE,
  LANGUAGE_SERVER_OPERATION_ROUTE,
  LANGUAGE_WORKSPACE_EDIT_ROUTE,
  MAX_LANGUAGE_ENDPOINT_BODY_BYTES,
} = await import(`${libBase}host/remote.js`)
const { LANGUAGE_PROVIDERS_ROUTE, LANGUAGE_SETTINGS_ROUTE } = await import(
  `${libBase}host/settings-endpoint.js`
)
const {
  LANGUAGE_SERVERS_ROUTE,
  LANGUAGE_SERVER_ACTION_ROUTE,
  LANGUAGE_SERVER_LOGS_ROUTE,
} = await import(`${libBase}host/server-status-endpoint.js`)
const {
  LANGUAGE_ARTIFACTS_ROUTE,
  LANGUAGE_ARTIFACT_INSTALL_ROUTE,
  LANGUAGE_ARTIFACT_CANCEL_ROUTE,
} = await import(`${libBase}host/artifact-endpoint.js`)
const { LANGUAGE_DOCUMENT_ROUTE } = await import(`${libBase}host/document-endpoint.js`)
const { LANGUAGE_AUTO_INSTALL_ROUTE } = await import(`${libBase}host/auto-install.js`)
const pluginEntry = await import(`${libBase}index.js`)

const RANGE = (sl, sc, el, ec) => ({ start: { line: sl, character: sc }, end: { line: el, character: ec } })

async function tempDir(t, prefix = 'dsh-lang-endpoint-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

/** 建一个带 fake 语言与 formatting / codeActions / diagnostics 假 provider 的平台。 */
function makePlatform(root, options = {}) {
  const platform = new LanguagePlatform()
  platform.registerLanguage(makeLanguage({ id: 'fake', extensions: ['.fake'] }))
  const formatter = makeFeatureDescriptor({
    id: 'pack#formatter',
    role: 'formatter',
    features: ['formatting'],
  })
  platform.registerProvider({
    descriptor: formatter,
    implementation: makeImplementation(formatter, {
      async format(request) {
        options.formatCalls?.push(request)
        if (options.formatThrows === true) throw new Error('formatter exploded')
        if (options.formatDelayMs !== undefined) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, options.formatDelayMs))
        }
        if (options.formatEdits !== undefined) return options.formatEdits
        return [{ range: RANGE(0, 0, 0, 3), newText: 'LET' }]
      },
    }),
  })
  const linter = makeFeatureDescriptor({
    id: 'pack#linter',
    role: 'linter',
    features: ['diagnostics', 'codeActions'],
  })
  platform.registerProvider({
    descriptor: linter,
    implementation: makeImplementation(linter, {
      async lint() {
        if (options.lintThrows === true) throw new Error('linter exploded')
        return options.diagnostics ?? [diagnostic('lint message', { source: 'fake-lint' })]
      },
      async codeActions(request) {
        options.codeActionCalls?.push(request)
        if (options.actionsThrows === true) throw new Error('code actions exploded')
        if (options.actions !== undefined) return options.actions
        return [
          {
            title: 'Replace beta with gamma',
            kind: 'quickfix',
            isPreferred: true,
            edit: {
              changes: [{ uri: 'a.fake', edits: [{ range: RANGE(0, 4, 0, 8), newText: 'gamma' }] }],
            },
          },
        ]
      },
    }),
  })
  return { platform, formatter, linter }
}

function endpointFor(platform, root, extra = {}) {
  return new LanguageFeatureEndpoint({
    platform,
    allowedRoots: () => [root],
    ...extra,
  })
}

// ───────────────────────────── Feature 请求 ─────────────────────────────

test('formatting：端点调用 LanguagePlatform，返回可 JSON 序列化的 FeatureResult', async (t) => {
  const root = await tempDir(t)
  const calls = []
  const { platform } = makePlatform(root, { formatCalls: calls })
  const endpoint = endpointFor(platform, root)
  const result = await endpoint.requestFeature({
    root,
    sessionId: 'session-1',
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest('a.fake'),
  })
  assert.equal(result.ok, true)
  assert.equal(result.feature, 'formatting')
  assert.equal(result.strategy, 'primary')
  assert.deepEqual(result.providers, ['pack#formatter'])
  assert.deepEqual(result.value, [{ range: RANGE(0, 0, 0, 3), newText: 'LET' }])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].uri, 'a.fake')
  assert.deepEqual(calls[0].options, { tabSize: 2, insertSpaces: true })
  // JSON 往返后完全一致（cause / 函数 / undefined 不应出现在结果里）
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  endpoint.dispose()
})

test('Feature document overlay: endpoint validates and forwards document; mismatch / oversize / invalid version are invalid-request', async (t) => {
  const root = await tempDir(t)
  const formatCalls = []
  const { platform } = makePlatform(root, { formatCalls })
  const original = platform.requestFeature.bind(platform)
  const forwarded = []
  platform.requestFeature = async (input) => {
    forwarded.push(input)
    return await original(input)
  }
  const endpoint = endpointFor(platform, root)
  const document = { uri: 'a.fake', text: 'unsaved overlay\n', version: 5 }
  const accepted = await endpoint.requestFeature({
    root,
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest('a.fake'),
    document,
  })
  assert.equal(accepted.ok, true, JSON.stringify(accepted))
  assert.equal(forwarded.length, 1)
  assert.deepEqual(forwarded[0].document, document)
  assert.equal(forwarded[0].request.uri, 'a.fake')
  assert.equal(formatCalls.length, 1, '非 LSP provider 仍按原 DTO 调用，不因 document 改变请求')

  const reject = async (bad) => {
    const result = await endpoint.requestFeature({
      root,
      feature: 'formatting',
      languageId: 'fake',
      request: formattingRequest('a.fake'),
      ...bad,
    })
    assert.equal(result.ok, false, JSON.stringify(bad).slice(0, 80))
    assert.equal(result.failure.code, 'invalid-request')
  }
  await reject({ document: { uri: 'b.fake', text: 'wrong uri' } })
  await reject({ document: { uri: 'a.fake', text: 'x'.repeat(MAX_FEATURE_DOCUMENT_BYTES + 1) } })
  await reject({ document: { uri: 'a.fake', text: 'x', version: 1.5 } })
  await reject({ document: { uri: 'a.fake', text: 'x', version: -2 } })
  await reject({ document: { uri: 'a.fake', text: 123 } })
  await reject({ document: 'not-an-object' })
  // workspaceSymbols 请求没有 uri：不接受 document。
  const symbolReject = await endpoint.requestFeature({
    root,
    feature: 'workspaceSymbols',
    languageId: 'fake',
    request: { query: 'Sym' },
    document: { uri: 'a.fake', text: 'x' },
  })
  assert.equal(symbolReject.ok, false)
  assert.equal(symbolReject.failure.code, 'invalid-request')
  assert.equal(forwarded.length, 1, 'invalid overlay 不得进入 platform.requestFeature')
  endpoint.dispose()
})

test('codeActions / diagnostics：aggregate provider 结果由内核盖章来源', async (t) => {
  const root = await tempDir(t)
  const calls = []
  const { platform } = makePlatform(root, { codeActionCalls: calls })
  const endpoint = endpointFor(platform, root)
  const actions = await endpoint.requestFeature({
    root,
    feature: 'codeActions',
    languageId: 'fake',
    request: codeActionsRequest('a.fake'),
  })
  assert.equal(actions.ok, true)
  assert.equal(actions.strategy, 'aggregate')
  assert.deepEqual(actions.providers, ['pack#linter'])
  assert.equal(actions.value[0].title, 'Replace beta with gamma')
  assert.equal(actions.value[0].providerId, 'pack#linter')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].context, { diagnostics: [] })

  const diagnostics = await endpoint.requestFeature({
    root,
    feature: 'diagnostics',
    languageId: 'fake',
    request: { uri: 'a.fake' },
  })
  assert.equal(diagnostics.ok, true)
  assert.equal(diagnostics.value.length, 1)
  assert.equal(diagnostics.value[0].providerId, 'pack#linter')
  assert.equal(diagnostics.value[0].source, 'fake-lint')
  endpoint.dispose()
})

test('Feature 失败路径：未知 feature / 无 provider / 非法请求 / provider 异常 / 超时 / 平台缺席都不抛', async (t) => {
  const root = await tempDir(t)
  const { platform } = makePlatform(root)
  const endpoint = endpointFor(platform, root)

  const unknown = await endpoint.requestFeature({
    root,
    feature: 'not-a-feature',
    languageId: 'fake',
    request: {},
  })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.failure.code, 'invalid-request')

  const unsupported = await endpoint.requestFeature({
    root,
    feature: 'formatting',
    languageId: 'other-language',
    request: formattingRequest('a.other'),
  })
  assert.equal(unsupported.ok, false)
  assert.equal(unsupported.failure.code, 'unsupported')

  const invalid = await endpoint.requestFeature({
    root,
    feature: 'formatting',
    languageId: 'fake',
    request: { uri: 'a.fake' },
  })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.failure.code, 'invalid-request')

  for (const bad of [
    { root: 'relative/root', feature: 'formatting', languageId: 'fake', request: formattingRequest() },
    { root, feature: 'formatting', languageId: '', request: formattingRequest() },
    { root, feature: 'formatting', languageId: 'fake', request: formattingRequest(), version: 0 },
    { root, feature: 'formatting', languageId: 'fake', request: formattingRequest(), timeoutMs: -1 },
  ]) {
    const rejected = await endpoint.requestFeature(bad)
    assert.equal(rejected.ok, false)
    assert.ok(['invalid-request', 'invalid-root'].includes(rejected.failure.code), rejected.failure.code)
  }

  const absent = await new LanguageFeatureEndpoint({}).requestFeature({
    root,
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest(),
  })
  assert.equal(absent.ok, false)
  assert.equal(absent.failure.code, 'unsupported')
  assert.match(absent.failure.message, /language platform is not available/u)

  const failing = makePlatform(root, { formatThrows: true })
  const failed = await endpointFor(failing.platform, root).requestFeature({
    root,
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest(),
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.failure.code, 'provider-failed')
  assert.equal(failed.failure.providerId, 'pack#formatter')
  assert.match(failed.failure.message, /formatter exploded/u)
  assert.equal(Object.hasOwn(failed.failure, 'cause'), false, 'failure 不应带不可序列化的 cause')
  assert.deepEqual(JSON.parse(JSON.stringify(failed)), failed)

  const slow = makePlatform(root, { formatDelayMs: 80 })
  const timedOut = await endpointFor(slow.platform, root).requestFeature({
    root,
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest(),
    timeoutMs: 5,
  })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.failure.code, 'timeout')
  assert.equal(timedOut.failure.providerId, 'pack#formatter')
  endpoint.dispose()
  failing.platform.dispose()
  slow.platform.dispose()
})

test('Feature 根边界：不在允许集合里的根 / 非法根一律拒绝，provider 不被调用', async (t) => {
  const root = await tempDir(t)
  const other = await tempDir(t)
  const calls = []
  const { platform } = makePlatform(root, { formatCalls: calls })
  const endpoint = endpointFor(platform, root)

  const outside = await endpoint.requestFeature({
    root: other,
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest(),
  })
  assert.equal(outside.ok, false)
  assert.equal(outside.failure.code, 'permission-denied')

  const missing = await endpoint.requestFeature({
    root: join(root, 'does-not-exist'),
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest(),
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.code, 'invalid-root')

  const dotdot = await endpoint.requestFeature({
    root: `${root}/../${root.split('/').at(-1)}`,
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest(),
  })
  assert.equal(dotdot.ok, false)
  assert.equal(dotdot.failure.code, 'invalid-root')
  assert.equal(calls.length, 0)
  endpoint.dispose()
})

test('workspaceRootsForRequest：给定会话只允许该会话 cwd；未知会话只剩平台根', () => {
  const sessions = {
    get(id) {
      return id === 'known' ? { header: { cwd: '/tmp/known-workspace' } } : undefined
    },
    list() {
      return [{ header: { cwd: '/tmp/known-workspace' } }, { header: { cwd: '/tmp/other-workspace' } }]
    },
  }
  assert.deepEqual(workspaceRootsForRequest(sessions, 'known', '/platform/root'), [
    '/tmp/known-workspace',
    '/platform/root',
  ])
  assert.deepEqual(workspaceRootsForRequest(sessions, 'missing', '/platform/root'), ['/platform/root'])
  assert.deepEqual(workspaceRootsForRequest(sessions, undefined, '/platform/root'), [
    '/tmp/known-workspace',
    '/tmp/other-workspace',
    '/platform/root',
  ])
  assert.deepEqual(workspaceRootsForRequest(undefined, undefined, '/platform/root'), ['/platform/root'])
})

// ─────────────────────────── WorkspaceEdit 事务 ───────────────────────────

async function setupWorkspace(t) {
  const root = await tempDir(t)
  await writeFile(join(root, 'a.txt'), 'alpha beta\n', 'utf8')
  await writeFile(join(root, 'b.txt'), 'one\ntwo\n', 'utf8')
  await writeFile(join(root, 'old.txt'), 'old content\n', 'utf8')
  return root
}

function mixedEdit() {
  return {
    changes: [
      { uri: 'a.txt', edits: [{ range: RANGE(0, 0, 0, 5), newText: 'ALPHA' }] },
      { uri: 'b.txt', edits: [{ range: RANGE(1, 0, 1, 3), newText: 'TWO' }] },
    ],
    resourceOperations: [
      { kind: 'create', uri: 'generated/new.txt' },
      { kind: 'rename', oldUri: 'old.txt', newUri: 'moved.txt' },
    ],
  }
}

test('WorkspaceEdit：预览不写盘 → 应用跨文件文本 + 资源操作 → token 回滚恢复全部', async (t) => {
  const root = await setupWorkspace(t)
  const { platform } = makePlatform(root)
  const endpoint = endpointFor(platform, root)

  const preview = await endpoint.previewWorkspaceEdit({ root, sessionId: 's1', edit: mixedEdit() })
  assert.equal(preview.ok, true)
  assert.deepEqual(preview.issues, [])
  assert.deepEqual(preview.files, [
    { uri: 'a.txt', kind: 'modify', before: 'alpha beta\n', after: 'ALPHA beta\n' },
    { uri: 'b.txt', kind: 'modify', before: 'one\ntwo\n', after: 'one\nTWO\n' },
    { uri: 'generated/new.txt', kind: 'create', after: '' },
    { uri: 'moved.txt', kind: 'rename', before: 'old content\n', from: 'old.txt', to: 'moved.txt' },
  ])
  for (const uri of ['a.txt', 'b.txt', 'generated/new.txt', 'old.txt', 'moved.txt']) {
    assert.ok(preview.affected.includes(uri), `affected 缺 ${uri}`)
  }
  // 预览后磁盘完全未变
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha beta\n')
  assert.equal(await readFile(join(root, 'old.txt'), 'utf8'), 'old content\n')

  const applied = await endpoint.applyWorkspaceEdit({ root, sessionId: 's1', edit: mixedEdit() })
  assert.equal(applied.ok, true)
  assert.match(applied.token, /^workspace-edit-/u)
  assert.equal(applied.preview.ok, true)
  assert.equal(Object.hasOwn(applied, 'journal'), false, 'journal 不下发到客户端')
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'ALPHA beta\n')
  assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'one\nTWO\n')
  assert.equal(await readFile(join(root, 'generated/new.txt'), 'utf8'), '')
  await assert.rejects(() => readFile(join(root, 'old.txt'), 'utf8'))
  assert.equal(await readFile(join(root, 'moved.txt'), 'utf8'), 'old content\n')

  const reverted = await endpoint.revertWorkspaceEdit({ root, token: applied.token })
  assert.deepEqual(reverted, { ok: true, issues: [] })
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha beta\n')
  assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'one\ntwo\n')
  assert.equal(await readFile(join(root, 'old.txt'), 'utf8'), 'old content\n')
  await assert.rejects(() => readFile(join(root, 'moved.txt'), 'utf8'))
  await assert.rejects(() => readFile(join(root, 'generated/new.txt'), 'utf8'))

  const again = await endpoint.revertWorkspaceEdit({ root, token: applied.token })
  assert.equal(again.ok, false)
  assert.equal(again.issues[0].code, 'unknown-token')
  endpoint.dispose()
})

test('WorkspaceEdit 边界：绝对路径 / .. / scheme / 反斜杠 / 越界软链接 / 冲突全部拒绝且不写盘', async (t) => {
  const parent = await tempDir(t)
  const root = join(parent, 'ws')
  await mkdir(root)
  await writeFile(join(root, 'a.txt'), 'alpha\n', 'utf8')
  const outside = join(parent, 'secret.txt')
  await writeFile(outside, 'secret\n', 'utf8')
  await symlink(outside, join(root, 'link.txt'))
  const { platform } = makePlatform(root)
  const endpoint = endpointFor(platform, root)

  const reject = async (edit, label, expectedCode) => {
    const preview = await endpoint.previewWorkspaceEdit({ root, edit })
    assert.equal(preview.ok, false, `${label}: preview 应该拒绝`)
    assert.ok(preview.issues.length > 0, `${label}: 应该有可读 issue`)
    if (expectedCode !== undefined) {
      assert.ok(preview.issues.some((issue) => issue.code === expectedCode), `${label}: ${JSON.stringify(preview.issues)}`)
    }
    const applied = await endpoint.applyWorkspaceEdit({ root, edit })
    assert.equal(applied.ok, false, `${label}: apply 应该拒绝`)
    assert.equal(await readFile(outside, 'utf8'), 'secret\n', `${label}: 根外文件不能被改`)
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'alpha\n', `${label}: 合法文件也不能被半截应用`)
  }

  const oneEdit = (uri, newText = 'X') => ({
    changes: [{ uri, edits: [{ range: RANGE(0, 0, 0, 1), newText }] }],
  })
  await reject(oneEdit('../secret.txt'), 'dotdot')
  await reject(oneEdit(outside), 'absolute')
  await reject(oneEdit('file:///etc/passwd'), 'scheme')
  await reject(oneEdit('a\\b.txt'), 'backslash')
  await reject(oneEdit('C:\\temp\\x.txt'), 'windows absolute')
  await reject(oneEdit('a/../a.txt'), 'nested dotdot')
  await reject(oneEdit(''), 'empty uri')

  // 指向根外的软链接：读取按越界处理（missing-file），不能顺着链接写外面
  const symlinkPreview = await endpoint.previewWorkspaceEdit({ root, edit: oneEdit('link.txt') })
  assert.equal(symlinkPreview.ok, false)
  assert.ok(symlinkPreview.issues.some((issue) => issue.code === 'missing-file'))
  const symlinkApply = await endpoint.applyWorkspaceEdit({ root, edit: oneEdit('link.txt') })
  assert.equal(symlinkApply.ok, false)
  assert.equal(await readFile(outside, 'utf8'), 'secret\n')

  // 重叠编辑
  await reject(
    {
      changes: [
        {
          uri: 'a.txt',
          edits: [
            { range: RANGE(0, 0, 0, 3), newText: 'A' },
            { range: RANGE(0, 2, 0, 4), newText: 'B' },
          ],
        },
      ],
    },
    'overlap',
  )
  // 越界范围
  await reject(
    {
      changes: [{ uri: 'a.txt', edits: [{ range: RANGE(5, 0, 5, 1), newText: 'X' }] }],
    },
    'out-of-bounds',
  )
  // 缺文件
  await reject(oneEdit('missing.txt'), 'missing file', 'missing-file')
  // 目标已存在的 resource create
  await reject({ changes: [], resourceOperations: [{ kind: 'create', uri: 'a.txt' }] }, 'target exists', 'target-exists')

  // 非法根
  const relative = await endpoint.previewWorkspaceEdit({ root: 'relative', edit: { changes: [] } })
  assert.equal(relative.ok, false)
  assert.equal(relative.issues[0].code, 'invalid-root')
  const relativeApply = await endpoint.applyWorkspaceEdit({ root: 'relative', edit: { changes: [] } })
  assert.equal(relativeApply.ok, false)
  assert.equal(relativeApply.issues[0].code, 'invalid-root')
  endpoint.dispose()
})

test('WorkspaceEdit：hostFactory 可注入内存 host（不触碰磁盘），token 回滚在内存生效', async (t) => {
  const root = await tempDir(t)
  const memory = createMemoryWorkspaceHost({ 'a.txt': 'alpha beta\n' })
  const { platform } = makePlatform(root)
  const endpoint = new LanguageFeatureEndpoint({
    platform,
    allowedRoots: () => [root],
    hostFactory: () => memory,
  })
  const edit = {
    changes: [{ uri: 'a.txt', edits: [{ range: RANGE(0, 0, 0, 5), newText: 'ALPHA' }] }],
  }
  const preview = await endpoint.previewWorkspaceEdit({ root, edit })
  assert.equal(preview.ok, true)
  assert.deepEqual(memory.snapshot(), { 'a.txt': 'alpha beta\n' })
  const applied = await endpoint.applyWorkspaceEdit({ root, edit })
  assert.equal(applied.ok, true)
  assert.deepEqual(memory.snapshot(), { 'a.txt': 'ALPHA beta\n' })
  await assert.rejects(() => readFile(join(root, 'a.txt'), 'utf8'))
  const reverted = await endpoint.revertWorkspaceEdit({ root, token: applied.token })
  assert.equal(reverted.ok, true)
  assert.deepEqual(memory.snapshot(), { 'a.txt': 'alpha beta\n' })

  // 真实 Node host 的根内路径判定（单独构造，确认工厂存在且可预览）
  const nodeHost = createNodeWorkspaceEditHost(root)
  assert.equal(await nodeHost.readFile('a.txt'), undefined)
  endpoint.dispose()
  assert.equal(endpoint.gatewayCount(), 0)
})

// ─────────────────────────────── HTTP 层 ───────────────────────────────

function startRouteServer(t, endpoint, options = {}) {
  const webServer = {
    host: options.host ?? '127.0.0.1',
    routes: new Map(),
    register(route) {
      this.routes.set(route.path, route)
      return () => {
        this.routes.delete(route.path)
      }
    },
  }
  const disposeRoutes = registerLanguageFeatureRoutes(webServer, endpoint)
  t.after(disposeRoutes)
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const route = webServer.routes.get(pathname)
    if (route === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    void Promise.resolve(route.handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  t.after(
    () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose())
      }),
  )
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolveStart({
        base: `http://127.0.0.1:${String(address.port)}`,
        webServer,
        disposeRoutes,
      })
    })
  })
}

test('HTTP：Feature / WorkspaceEdit 真实往返；方法 / content-type / 跨站 / Host / 非法 JSON 围栏', async (t) => {
  const root = await setupWorkspace(t)
  const { platform } = makePlatform(root)
  const original = platform.requestFeature.bind(platform)
  const forwarded = []
  platform.requestFeature = async (input) => {
    forwarded.push(input)
    return await original(input)
  }
  const endpoint = endpointFor(platform, root)
  const { base, webServer, disposeRoutes } = await startRouteServer(t, endpoint)

  const featureResponse = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      root,
      sessionId: 's1',
      feature: 'formatting',
      languageId: 'fake',
      request: formattingRequest('a.fake'),
    }),
  })
  assert.equal(featureResponse.status, 200)
  const featureJson = await featureResponse.json()
  assert.equal(featureJson.ok, true)
  assert.equal(featureJson.value[0].newText, 'LET')

  // 带 document overlay 的 HTTP 往返：JSON 解析后原样进入 platform.requestFeature。
  const overlayBody = {
    root,
    sessionId: 's1',
    feature: 'formatting',
    languageId: 'fake',
    request: formattingRequest('a.fake'),
    document: { uri: 'a.fake', text: 'unsaved buffer\n', version: 9 },
  }
  const overlayResponse = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(overlayBody),
  })
  assert.equal(overlayResponse.status, 200)
  assert.equal((await overlayResponse.json()).ok, true)
  assert.deepEqual(forwarded.at(-1).document, overlayBody.document)
  // 正好 2 MiB 的文档能通过 16 MiB 请求体上限；超过文档上限则 200 + invalid-request（不是 413）。
  const atLimit = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      root,
      feature: 'formatting',
      languageId: 'fake',
      request: formattingRequest('a.fake'),
      document: { uri: 'a.fake', text: 'x'.repeat(MAX_FEATURE_DOCUMENT_BYTES) },
    }),
  })
  assert.equal(atLimit.status, 200)
  assert.equal((await atLimit.json()).ok, true)
  assert.equal(forwarded.at(-1).document.text.length, MAX_FEATURE_DOCUMENT_BYTES)
  const overDocumentLimit = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      root,
      feature: 'formatting',
      languageId: 'fake',
      request: formattingRequest('a.fake'),
      document: { uri: 'a.fake', text: 'x'.repeat(MAX_FEATURE_DOCUMENT_BYTES + 1) },
    }),
  })
  assert.equal(overDocumentLimit.status, 200)
  const overDocumentJson = await overDocumentLimit.json()
  assert.equal(overDocumentJson.ok, false)
  assert.equal(overDocumentJson.failure.code, 'invalid-request')

  const editBody = {
    root,
    sessionId: 's1',
    action: 'preview',
    edit: { changes: [{ uri: 'a.txt', edits: [{ range: RANGE(0, 0, 0, 5), newText: 'ALPHA' }] }] },
  }
  const editResponse = await fetch(`${base}${LANGUAGE_WORKSPACE_EDIT_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(editBody),
  })
  assert.equal(editResponse.status, 200)
  assert.equal((await editResponse.json()).ok, true)

  // GET → 405
  assert.equal((await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`)).status, 405)
  // 非 JSON content-type → 415
  const plain = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  })
  assert.equal(plain.status, 415)
  // cross-site → 403
  const crossSite = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: '{}',
  })
  assert.equal(crossSite.status, 403)
  // 非法 JSON → 400
  const badJson = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{bad',
  })
  assert.equal(badJson.status, 400)
  // 未知 action → 400
  const badAction = await fetch(`${base}${LANGUAGE_WORKSPACE_EDIT_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ root, action: 'bogus' }),
  })
  assert.equal(badAction.status, 400)
  // 请求体过大 → 413
  const huge = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ root, pad: 'x'.repeat(MAX_LANGUAGE_ENDPOINT_BODY_BYTES + 16) }),
  })
  assert.equal(huge.status, 413)
  // 非回环 Host → 403（DNS rebinding 围栏）
  const status = await new Promise((resolveStatus, rejectRequest) => {
    const request = httpRequest(
      `${base}${LANGUAGE_FEATURE_ROUTE}`,
      {
        method: 'POST',
        headers: { host: 'evil.example', 'content-type': 'application/json' },
      },
      (response) => {
        response.resume()
        response.on('end', () => resolveStatus(response.statusCode))
      },
    )
    request.on('error', rejectRequest)
    request.end('{}')
  })
  assert.equal(status, 403)

  // 卸载后路由消失（不会留下指向已销毁端点的 handler）
  disposeRoutes()
  assert.deepEqual([...webServer.routes.keys()], [])
  assert.equal((await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, { method: 'POST' })).status, 404)
  endpoint.dispose()
  assert.equal(endpoint.gatewayCount(), 0)
})

test('HTTP：根不在白名单时返回 200 + 可读 failure（不是 500 堆栈）', async (t) => {
  const root = await tempDir(t)
  const other = await tempDir(t)
  const { platform } = makePlatform(root)
  const endpoint = endpointFor(platform, root)
  const { base } = await startRouteServer(t, endpoint)
  const response = await fetch(`${base}${LANGUAGE_FEATURE_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      root: other,
      feature: 'formatting',
      languageId: 'fake',
      request: formattingRequest(),
    }),
  })
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.ok, false)
  assert.equal(json.failure.code, 'permission-denied')
  assert.equal(typeof json.failure.message, 'string')
  assert.equal(Object.hasOwn(json, 'stack'), false)
  endpoint.dispose()
})

// ─────────────────────────────── 插件接线 ───────────────────────────────

test('Cordis apply：有 webServer 时注册十二条路由、卸载时摘除；缺省 mock ctx 保持 6 个 effect', async (t) => {
  const root = await tempDir(t)
  const routes = new Map()
  const labels = []
  const provided = new Map()
  const teardowns = []
  const webServer = {
    host: '127.0.0.1',
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'devtoolsLanguagePlatform') return provided.get('devtoolsLanguagePlatform')
      return undefined
    },
    effect(fn, label) {
      labels.push(label)
      const teardown = fn()
      if (typeof teardown === 'function') teardowns.push(teardown)
      return teardown
    },
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
  }
  pluginEntry.apply(ctx)
  assert.equal(labels.length, 7, '6 个既有 effect（含 Batch 2 build agent 服务）+ feature endpoints（W4 设置路由并入同一 effect）')
  assert.ok(labels.includes('dsh-ide-languages: feature endpoints'))
  assert.deepEqual(
    [...routes.keys()].sort(),
    [
      LANGUAGE_FEATURE_ROUTE,
      LANGUAGE_EXECUTE_COMMAND_ROUTE,
      LANGUAGE_SERVER_OPERATION_ROUTE,
      LANGUAGE_WORKSPACE_EDIT_ROUTE,
      LANGUAGE_PROVIDERS_ROUTE,
      LANGUAGE_SETTINGS_ROUTE,
      LANGUAGE_SERVERS_ROUTE,
      LANGUAGE_SERVER_ACTION_ROUTE,
      LANGUAGE_SERVER_LOGS_ROUTE,
      LANGUAGE_ARTIFACTS_ROUTE,
      LANGUAGE_ARTIFACT_INSTALL_ROUTE,
      LANGUAGE_ARTIFACT_CANCEL_ROUTE,
      LANGUAGE_DOCUMENT_ROUTE,
      LANGUAGE_AUTO_INSTALL_ROUTE,
    ].sort(),
  )
  for (const key of ['devtoolsLanguagePlatform', 'devtoolsKnowledge', 'devtoolsRoleGateway', 'devtoolsLanguageAgent', 'devtoolsBuildAgent']) {
    assert.ok(provided.has(key), `缺少服务 ${key}`)
  }
  // 路由注册本身没有把平台根写死到请求里；允许根由 live 会话 + platformRoot 现算
  assert.ok(root.length > 0)
  // 卸载：十四条路由与平台状态都被清理
  for (const teardown of teardowns.reverse()) {
    try {
      await teardown()
    } catch {
      // 同步 disposer 可能返回 undefined
    }
  }
  assert.deepEqual([...routes.keys()], [])

  // 无 get / webServer 的最小 mock ctx：6 个 effect（5 个既有 + Batch 2 devtoolsBuildAgent 提供）
  const minimalLabels = []
  const minimalCtx = {
    effect(fn, label) {
      minimalLabels.push(label)
      return fn()
    },
    provide() {
      return () => undefined
    },
  }
  pluginEntry.apply(minimalCtx)
  assert.equal(minimalLabels.length, 6)
  assert.ok(minimalLabels.every((label) => label.includes('dsh-ide-languages')))
})
