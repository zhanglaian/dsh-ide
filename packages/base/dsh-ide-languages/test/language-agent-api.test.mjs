/**
 * Host 语言 Agent 服务（devtoolsLanguageAgent）单元测试。
 *
 * 覆盖：
 * - `languageOf` / `requestFeature` 委托；
 * - `diagnostics()` 单文件 / 目录 / 整个工作区的有界扫描：counts、diagnostics 规范化、
 *   跳过目录与符号链接、不支持语言 / provider 失败的可读处理、limit / maxFiles / truncated、
 *   根白名单与越界 / 不存在路径、无 provider、provider 异常；
 * - `listServers` / `serverLogs` / `serverAction` 与真实 ServerStatusEndpoint 的委托；
 * - `validateWorkspaceRelativePath` 的绝对路径 / `..` / Windows 盘符 / NUL 拒绝。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { makeFeatureDescriptor, makeImplementation, makeLanguage } from './host-helpers.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)
const { LanguageFeatureEndpoint } = await import(`${libBase}host/remote.js`)
const { ServerStatusEndpoint } = await import(`${libBase}host/server-status-endpoint.js`)
const { createWorkspaceReadPort } = await import(`${libBase}host/ports.js`)
const {
  createLanguageAgentApi,
  validateWorkspaceRelativePath,
  DEFAULT_DIAGNOSTICS_LIMIT,
  MAX_DIAGNOSTICS_LIMIT,
  DEFAULT_DIAGNOSTICS_MAX_FILES,
  MAX_DIAGNOSTICS_MAX_FILES,
  MAX_DIAGNOSTICS_SKIPPED,
} = await import(`${libBase}host/language-agent-api.js`)

const range = (sl, sc, el, ec) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec },
})

async function tempWorkspace(t, prefix = 'dsh-lang-agent-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return { dir, real: await realpath(dir) }
}

async function put(root, relative, content = 'content\n') {
  const target = join(root, ...relative.split('/'))
  await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, content, 'utf8')
}

function makePlatform(options = {}) {
  const platform = new LanguagePlatform()
  platform.registerLanguage(makeLanguage({ id: 'fake', extensions: ['.fake'] }))
  platform.registerLanguage(makeLanguage({ id: 'other', extensions: ['.other'] }))
  const calls = { lint: [], codeActions: [], hover: [] }
  const linter = makeFeatureDescriptor({
    id: 'pack#linter',
    role: 'linter',
    features: ['diagnostics', 'codeActions'],
  })
  platform.registerProvider({
    descriptor: linter,
    implementation: makeImplementation(linter, {
      async lint(request, ctx) {
        calls.lint.push({ request, ctx })
        if (options.lint !== undefined) return await options.lint(request, ctx)
        return []
      },
      async codeActions(request, ctx) {
        calls.codeActions.push({ request, ctx })
        return []
      },
    }),
  })
  const server = makeFeatureDescriptor({
    id: 'pack#server',
    role: 'language-server',
    features: ['hover'],
  })
  platform.registerProvider({
    descriptor: server,
    implementation: makeImplementation(server, {
      async resolveServer() {
        return undefined
      },
    }),
  })
  return { platform, calls, linter, server }
}

function makeFakeEngine({ sessions = [], failures = [], logs = new Map() } = {}) {
  const state = {
    sessions: sessions.map((session) => ({ ...session })),
    failures: failures.map((failure) => ({ ...failure })),
    logs: new Map(logs),
    disposeCalls: [],
    clearCalls: [],
  }
  return {
    state,
    sessionStatuses(providerId) {
      return state.sessions
        .filter((session) => providerId === undefined || session.providerId === providerId)
        .map((session) => ({ ...session }))
    },
    recentFailures(providerId) {
      return state.failures
        .filter((failure) => providerId === undefined || failure.providerId === providerId)
        .map((failure) => ({ ...failure }))
    },
    logsOf(providerId, root) {
      if (root !== undefined) return [...(state.logs.get(JSON.stringify([providerId, root])) ?? [])]
      const out = []
      for (const [key, lines] of state.logs) {
        if (!key.startsWith(`[${JSON.stringify(providerId)},`)) continue
        out.push(...lines)
      }
      return out
    },
    async disposeProvider(providerId, root) {
      state.disposeCalls.push({ providerId, root: root ?? null })
      const before = state.sessions.length
      state.sessions = state.sessions.filter(
        (session) => !(session.providerId === providerId && (root === undefined || session.root === root)),
      )
      return before - state.sessions.length
    },
    clearFailure(providerId, root) {
      state.clearCalls.push({ providerId, root: root ?? null })
      const before = state.failures.length
      state.failures = state.failures.filter(
        (failure) => !(failure.providerId === providerId && (root === undefined || failure.root === root)),
      )
      return before - state.failures.length
    },
  }
}

function makeApi({ platform, root, engine, allowedRoots, onProjectEnabledChange, sessionRoot } = {}) {
  const endpoint = new LanguageFeatureEndpoint({
    platform,
    allowedRoots: allowedRoots ?? (() => (root === undefined ? [] : [root])),
  })
  const serverStatus = new ServerStatusEndpoint({
    platform,
    ...(engine === undefined ? {} : { engine }),
    allowedRoots: allowedRoots ?? (() => (root === undefined ? [] : [root])),
    ...(sessionRoot === undefined ? {} : { sessionRoot }),
    ...(onProjectEnabledChange === undefined ? {} : { onProjectEnabledChange }),
  })
  const workspace = root === undefined ? undefined : createWorkspaceReadPort({ root })
  const api = createLanguageAgentApi({
    platform: () => platform,
    endpoint,
    serverStatus,
    workspace,
  })
  return { api, endpoint, serverStatus, workspace }
}

// ───────────────────────────── 路径校验 ─────────────────────────────

test('validateWorkspaceRelativePath accepts normalized relative paths and rejects traversal/absolute/NUL', () => {
  const root = '/workspace/project'
  assert.deepEqual(validateWorkspaceRelativePath(root, 'src/a.fake'), { ok: true, path: 'src/a.fake' })
  assert.deepEqual(validateWorkspaceRelativePath(root, './src//a.fake'), { ok: true, path: 'src/a.fake' })
  assert.deepEqual(validateWorkspaceRelativePath(root, 'src\\a.fake'), { ok: true, path: 'src/a.fake' })
  assert.deepEqual(validateWorkspaceRelativePath(root, '.'), { ok: true, path: '' })
  assert.deepEqual(validateWorkspaceRelativePath(root, '/workspace/project/src/a.fake'), {
    ok: false,
    message: 'path "/workspace/project/src/a.fake" must be relative to the workspace root; absolute paths are not accepted',
  })
  for (const bad of [
    '/etc/passwd',
    'C:\\temp\\a.ts',
    'C:/temp/a.ts',
    '\\\\server\\share\\a',
    '..',
    '../a.fake',
    'src/../../outside.fake',
    '',
    '   ',
    'a\u0000b',
  ]) {
    const checked = validateWorkspaceRelativePath(root, bad)
    assert.equal(checked.ok, false, `expected rejection for ${JSON.stringify(bad)}`)
    assert.equal(typeof checked.message, 'string')
    assert.notEqual(checked.message, '')
  }
  assert.equal(validateWorkspaceRelativePath(root, 42).ok, false)
})

// ───────────────────────────── 基础委托 ─────────────────────────────

test('languageOf and requestFeature delegate to the platform and feature endpoint', async (t) => {
  const { real } = await tempWorkspace(t)
  const { platform, calls } = makePlatform()
  const { api } = makeApi({ platform, root: real })
  t.after(() => platform.dispose())

  assert.equal(api.languageOf('src/a.fake'), 'fake')
  assert.equal(api.languageOf('src/b.other'), 'other')
  assert.equal(api.languageOf('README.md'), undefined)
  assert.equal(api.languageOf(''), undefined)

  const result = await api.requestFeature({
    root: real,
    feature: 'diagnostics',
    languageId: 'fake',
    request: { uri: 'src/a.fake' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.feature, 'diagnostics')
  assert.equal(calls.lint.length, 1)
  assert.deepEqual(calls.lint[0].request, { uri: 'src/a.fake' })
  assert.equal(calls.lint[0].ctx.root, real)
  assert.equal(calls.lint[0].ctx.providerId, 'pack#linter')

  // 平台缺席时 languageOf 返回 undefined，requestFeature 仍返回可读 failure（不抛）
  const missing = createLanguageAgentApi({
    platform: () => undefined,
    endpoint: {
      async requestFeature() {
        return {
          ok: false,
          feature: 'definition',
          failure: { domain: 'feature', code: 'unsupported', message: 'language platform is not available in this host' },
        }
      },
      async validateRoot() {
        return { ok: true, root: real }
      },
    },
    serverStatus: {
      listServers: () => ({ ok: false, message: 'language platform is not available in this host' }),
      serverLogs: () => ({ ok: false, message: 'language platform is not available in this host' }),
      serverAction: async () => ({ ok: false, message: 'language platform is not available in this host' }),
    },
  })
  assert.equal(missing.languageOf('src/a.fake'), undefined)
  const failed = await missing.requestFeature({
    root: real,
    feature: 'definition',
    languageId: 'fake',
    request: { uri: 'src/a.fake', position: { line: 0, character: 0 } },
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.failure.code, 'unsupported')
})

// ───────────────────────────── 诊断：单文件 ─────────────────────────────

test('diagnostics(file) returns normalized entries, counts, provider attribution and readable failures', async (t) => {
  const { real } = await tempWorkspace(t)
  await put(real, 'src/a.fake')
  await put(real, 'src/missing.txt')
  await put(real, 'src/other.other')
  const { platform, calls } = makePlatform({
    lint(request) {
      if (request.uri === 'src/a.fake') {
        return [
          {
            uri: 'src/a.fake',
            range: range(1, 2, 1, 5),
            severity: 'error',
            code: 'E1',
            source: 'fake-lint',
            message: 'boom',
            tags: ['unnecessary'],
            related: [{ location: { uri: 'src/a.fake', range: range(1, 2, 1, 5) }, message: 'related' }],
          },
          { uri: 'src/a.fake', range: range(2, 0, 2, 3), severity: 'warning', code: 42, message: 'warn' },
          { uri: 'src/a.fake', range: range(3, 0, 3, 1), severity: 'information', message: 'info' },
          { uri: 'src/a.fake', range: range(4, 0, 4, 1), severity: 'hint', message: 'hint' },
        ]
      }
      return []
    },
  })
  const { api } = makeApi({ platform, root: real })
  t.after(() => platform.dispose())

  const result = await api.diagnostics({ root: real, sessionId: 'sess-a', path: 'src/a.fake' })
  assert.equal(result.ok, true)
  assert.equal(result.root, real)
  assert.equal(result.scope, 'file')
  assert.equal(result.filesScanned, 1)
  assert.equal(result.filesWithDiagnostics, 1)
  assert.deepEqual(result.counts, { error: 1, warning: 1, information: 1, hint: 1, total: 4 })
  assert.equal(result.truncated, false)
  assert.deepEqual(result.skipped, [])
  assert.equal(result.diagnostics.length, 4)
  assert.deepEqual(result.diagnostics[0], {
    uri: 'src/a.fake',
    severity: 'error',
    message: 'boom',
    range: range(1, 2, 1, 5),
    code: 'E1',
    source: 'fake-lint',
    providerId: 'pack#linter',
  })
  assert.equal('tags' in result.diagnostics[0], false)
  assert.equal('related' in result.diagnostics[0], false)
  assert.equal(result.diagnostics[1].code, 42)
  assert.equal(result.diagnostics[1].providerId, 'pack#linter')
  assert.deepEqual(calls.lint.map((call) => call.request.uri), ['src/a.fake'])
  assert.equal(calls.lint[0].ctx.root, real)
  assert.equal(JSON.parse(JSON.stringify(result)).ok, true)

  // limit：截断诊断并报告 truncated；counts 基于返回的诊断
  const limited = await api.diagnostics({ root: real, path: 'src/a.fake', limit: 2 })
  assert.equal(limited.ok, true)
  assert.equal(limited.diagnostics.length, 2)
  assert.equal(limited.truncated, true)
  assert.deepEqual(limited.counts, { error: 1, warning: 1, information: 0, hint: 0, total: 2 })
  // limit 上限夹紧与默认值
  const clamped = await api.diagnostics({ root: real, path: 'src/a.fake', limit: 99999 })
  assert.equal(clamped.ok, true)
  assert.equal(clamped.diagnostics.length, 4)
  assert.equal(clamped.truncated, false)
  assert.ok(DEFAULT_DIAGNOSTICS_LIMIT > 0 && MAX_DIAGNOSTICS_LIMIT >= DEFAULT_DIAGNOSTICS_LIMIT)

  // 越界 / 绝对路径 / 不存在 / 不支持语言
  for (const badPath of ['/etc/passwd', '../outside.fake', 'src/../../outside.fake']) {
    const bad = await api.diagnostics({ root: real, path: badPath })
    assert.equal(bad.ok, false, badPath)
    assert.equal(bad.failure.code, 'invalid-path')
  }
  const missing = await api.diagnostics({ root: real, path: 'src/nope.fake' })
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.code, 'not-found')
  const unsupportedLanguage = await api.diagnostics({ root: real, path: 'src/missing.txt' })
  assert.equal(unsupportedLanguage.ok, false)
  assert.equal(unsupportedLanguage.failure.code, 'unsupported-language')

  // 有注册语言但没有 diagnostics provider：返回 endpoint 的可读 unsupported
  const noProvider = await api.diagnostics({ root: real, path: 'src/other.other' })
  assert.equal(noProvider.ok, false)
  assert.equal(noProvider.failure.code, 'unsupported')
  assert.match(noProvider.failure.message, /no provider is available for feature "diagnostics"/)

  // languageId 覆盖：即使没有扩展名映射也可指定语言
  await put(real, 'src/weird.txt')
  const overridden = await api.diagnostics({
    root: real,
    path: 'src/weird.txt',
    languageId: 'fake',
  })
  assert.equal(overridden.ok, true)
  assert.equal(calls.lint.at(-1).request.uri, 'src/weird.txt')
  assert.equal(calls.lint.at(-1).ctx.languageId, 'fake')

  // 根白名单拒绝
  const denied = await api.diagnostics({ root: '/tmp/not-allowed-dsh-root', path: 'src/a.fake' })
  assert.equal(denied.ok, false)
  assert.ok(['invalid-root', 'permission-denied'].includes(denied.failure.code))
  const deniedRoot = await api.diagnostics({ root: '/', path: 'etc/passwd' })
  assert.equal(deniedRoot.ok, false)
  assert.ok(['invalid-root', 'permission-denied'].includes(deniedRoot.failure.code))

  // 输入非法
  const invalid = await api.diagnostics({ root: '', path: 'a.fake' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.failure.code, 'invalid-root')
})

test('diagnostics(file) surfaces provider failure readably without fabricating results', async (t) => {
  const { real } = await tempWorkspace(t)
  await put(real, 'src/a.fake')
  const { platform } = makePlatform({
    lint() {
      throw new Error('linter exploded')
    },
  })
  const { api } = makeApi({ platform, root: real })
  t.after(() => platform.dispose())

  const result = await api.diagnostics({ root: real, path: 'src/a.fake' })
  assert.equal(result.ok, false)
  assert.equal(result.failure.code, 'provider-failed')
  assert.match(result.failure.message, /linter exploded/)
  assert.equal('diagnostics' in result, false)
})

// ───────────────────────────── 诊断：目录 / 工作区扫描 ─────────────────────────────

test('diagnostics scans directories/workspace with skip lists, symlink handling and truncation', async (t) => {
  const { real } = await tempWorkspace(t)
  await put(real, 'src/a.fake')
  await put(real, 'src/nested/b.fake')
  await put(real, 'src/skip.other')
  await put(real, 'README.md')
  await put(real, 'node_modules/dep/x.fake')
  await put(real, 'dist/y.fake')
  await put(real, 'build/z.fake')
  await put(real, '.cache/ignored.fake')
  await mkdir(join(real, 'linked-dir'), { recursive: true })
  await put(real, 'linked-dir/hidden.fake')
  await symlink(join(real, 'src'), join(real, 'dir-link'))
  await symlink(join(real, 'src', 'a.fake'), join(real, 'file-link.fake'))

  const { platform, calls } = makePlatform({
    lint(request) {
      if (request.uri.endsWith('a.fake')) {
        return [
          { uri: request.uri, range: range(0, 0, 0, 1), severity: 'error', message: 'bad a' },
          { uri: request.uri, range: range(0, 1, 0, 2), severity: 'warning', message: 'warn a' },
        ]
      }
      if (request.uri === 'src/nested/b.fake') {
        return [{ uri: request.uri, range: range(1, 1, 1, 2), severity: 'hint', message: 'hint b' }]
      }
      return []
    },
  })
  const { api } = makeApi({ platform, root: real })
  t.after(() => platform.dispose())

  // 目录范围：只扫 src 下的 .fake
  const directory = await api.diagnostics({ root: real, sessionId: 'sess-a', path: 'src' })
  assert.equal(directory.ok, true)
  assert.equal(directory.scope, 'directory')
  assert.equal(directory.filesScanned, 2)
  assert.equal(directory.filesWithDiagnostics, 2)
  assert.deepEqual(directory.counts, { error: 1, warning: 1, information: 0, hint: 1, total: 3 })
  assert.deepEqual(directory.diagnostics.map((item) => item.uri).sort(), ['src/a.fake', 'src/a.fake', 'src/nested/b.fake'])
  assert.deepEqual(
    calls.lint.map((call) => call.request.uri).sort(),
    ['src/a.fake', 'src/nested/b.fake'],
  )
  assert.equal(directory.truncated, false)
  assert.ok(directory.skipped.includes('language "other" has no diagnostics provider'))

  // 工作区范围（省略 path）：跳过 node_modules / dist / build / 符号链接
  calls.lint.length = 0
  const workspaceResult = await api.diagnostics({ root: real })
  assert.equal(workspaceResult.ok, true)
  assert.equal(workspaceResult.scope, 'workspace')
  assert.equal(workspaceResult.filesScanned, 3)
  assert.deepEqual(calls.lint.map((call) => call.request.uri).sort(), [
    'linked-dir/hidden.fake',
    'src/a.fake',
    'src/nested/b.fake',
  ])
  const skippedText = workspaceResult.skipped.join('\n')
  assert.match(skippedText, /node_modules\/ \(skipped directory\)/)
  assert.match(skippedText, /dist\/ \(skipped directory\)/)
  assert.match(skippedText, /build\/ \(skipped directory\)/)
  assert.match(skippedText, /\.cache\/ \(skipped directory\)/)
  assert.match(skippedText, /dir-link \(symbolic link\)/)
  assert.match(skippedText, /file-link\.fake \(symbolic link\)/)
  assert.match(skippedText, /language "other" has no diagnostics provider/)
  assert.equal(calls.lint.some((call) => call.request.uri.includes('.cache')), false)
  assert.equal(workspaceResult.truncated, false)

  // languageId 过滤：只扫 fake，other 语言文件被忽略
  calls.lint.length = 0
  const filtered = await api.diagnostics({ root: real, languageId: 'fake' })
  assert.equal(filtered.ok, true)
  assert.equal(filtered.filesScanned, 3)
  assert.ok(filtered.diagnostics.every((item) => item.uri.endsWith('.fake')))
  assert.equal(calls.lint.length, 3)

  // maxFiles 有界扫描：留一个候选未扫时 truncated=true
  calls.lint.length = 0
  const bounded = await api.diagnostics({ root: real, maxFiles: 2 })
  assert.equal(bounded.ok, true)
  assert.equal(bounded.filesScanned, 2)
  assert.equal(bounded.truncated, true)
  assert.equal(calls.lint.length, 2)
  // maxFiles 足够大且无更多候选时不截断
  calls.lint.length = 0
  const enough = await api.diagnostics({ root: real, maxFiles: 20 })
  assert.equal(enough.ok, true)
  assert.equal(enough.filesScanned, 3)
  assert.equal(enough.truncated, false)
  assert.ok(MAX_DIAGNOSTICS_MAX_FILES >= DEFAULT_DIAGNOSTICS_MAX_FILES)

  // diagnostics limit 跨文件截断：diagnostics 取满后停止请求后续文件
  calls.lint.length = 0
  const limited = await api.diagnostics({ root: real, path: 'src', limit: 2 })
  assert.equal(limited.ok, true)
  assert.equal(limited.diagnostics.length, 2)
  assert.equal(limited.truncated, true)
  assert.equal(calls.lint.length, 1)
  assert.deepEqual(limited.counts, { error: 1, warning: 1, information: 0, hint: 0, total: 2 })

  // 空 / 只有无语言文件的目录：如实返回 0，不伪造
  await mkdir(join(real, 'empty'), { recursive: true })
  const empty = await api.diagnostics({ root: real, path: 'empty' })
  assert.equal(empty.ok, true)
  assert.equal(empty.filesScanned, 0)
  assert.equal(empty.diagnostics.length, 0)
  assert.deepEqual(empty.counts, { error: 0, warning: 0, information: 0, hint: 0, total: 0 })

  // 只有「有语言但无 diagnostics provider」的目录：不返回空成功，而是可读 failure
  await put(real, 'only-other/x.other')
  const unsupportedOnly = await api.diagnostics({ root: real, path: 'only-other' })
  assert.equal(unsupportedOnly.ok, false)
  assert.equal(unsupportedOnly.failure.code, 'unsupported')
  assert.match(unsupportedOnly.failure.message, /language\(s\): other/)

  // 显式 languageId 没有 diagnostics provider：可读 failure（不返回空成功）
  const unsupportedFilter = await api.diagnostics({ root: real, languageId: 'missing-lang' })
  assert.equal(unsupportedFilter.ok, false)
  assert.equal(unsupportedFilter.failure.code, 'unsupported')
  assert.match(unsupportedFilter.failure.message, /language "missing-lang"/)
})

test('diagnostics scan handles partial and total provider failures and caps skipped entries', async (t) => {
  const { real } = await tempWorkspace(t)
  await put(real, 'src/good.fake')
  await put(real, 'src/bad.fake')
  const failures = new Set(['src/bad.fake'])
  const { platform } = makePlatform({
    lint(request) {
      if (failures.has(request.uri)) throw new Error(`boom ${request.uri}`)
      return [{ uri: request.uri, range: range(0, 0, 0, 1), severity: 'error', message: 'ok' }]
    },
  })
  const { api } = makeApi({ platform, root: real })
  t.after(() => platform.dispose())

  // 部分失败：成功的诊断照常返回，失败文件写入 skipped 并计入尝试扫描数
  const partial = await api.diagnostics({ root: real, path: 'src' })
  assert.equal(partial.ok, true)
  assert.equal(partial.filesScanned, 2)
  assert.equal(partial.filesWithDiagnostics, 1)
  assert.equal(partial.diagnostics.length, 1)
  assert.equal(partial.diagnostics[0].uri, 'src/good.fake')
  assert.equal(partial.skipped.length, 1)
  assert.match(partial.skipped[0], /^src\/bad\.fake \(provider-failed: .*boom src\/bad\.fake\)$/)

  // 全部失败：返回第一条 failure，不伪造空成功
  failures.add('src/good.fake')
  const total = await api.diagnostics({ root: real, path: 'src' })
  assert.equal(total.ok, false)
  assert.equal(total.failure.code, 'provider-failed')
  assert.match(total.failure.message, /boom/)

  // skipped 上限：大量符号链接被跳过时 truncated=true 且 skipped 不超过上限
  const linksDir = join(real, 'links')
  await mkdir(linksDir, { recursive: true })
  for (let index = 0; index < MAX_DIAGNOSTICS_SKIPPED + 5; index += 1) {
    await symlink(join(real, 'src', 'good.fake'), join(linksDir, `l${String(index)}.fake`))
  }
  const capped = await api.diagnostics({ root: real, path: 'links' })
  assert.equal(capped.ok, true)
  assert.equal(capped.skipped.length, MAX_DIAGNOSTICS_SKIPPED)
  assert.equal(capped.truncated, true)
  assert.equal(capped.filesScanned, 0)
})

test('diagnostics rejects symlink path arguments and unauthorized roots', async (t) => {
  const { real } = await tempWorkspace(t)
  await put(real, 'src/a.fake')
  await symlink(join(real, 'src', 'a.fake'), join(real, 'link.fake'))
  const { platform } = makePlatform({})
  const { api } = makeApi({ platform, root: real, allowedRoots: () => [real] })
  t.after(() => platform.dispose())

  const link = await api.diagnostics({ root: real, path: 'link.fake' })
  assert.equal(link.ok, false)
  assert.equal(link.failure.code, 'invalid-path')
  assert.match(link.failure.message, /symbolic link/)

  // 平台缺席 / workspace 端口缺席时给出可读失败
  const noPlatform = createLanguageAgentApi({
    platform: () => undefined,
    endpoint: {
      async requestFeature() {
        throw new Error('not called')
      },
      async validateRoot(root) {
        return { ok: true, root }
      },
    },
    serverStatus: {
      listServers: () => ({ ok: false, message: 'missing' }),
      serverLogs: () => ({ ok: false, message: 'missing' }),
      serverAction: async () => ({ ok: false, message: 'missing' }),
    },
    workspace: createWorkspaceReadPort({ root: real }),
  })
  const missingPlatform = await noPlatform.diagnostics({ root: real })
  assert.equal(missingPlatform.ok, false)
  assert.equal(missingPlatform.failure.code, 'unsupported')

  const noWorkspace = createLanguageAgentApi({
    platform: () => platform,
    endpoint: {
      async requestFeature() {
        throw new Error('not called')
      },
      async validateRoot(root) {
        return { ok: true, root }
      },
    },
    serverStatus: {
      listServers: () => ({ ok: false, message: 'missing' }),
      serverLogs: () => ({ ok: false, message: 'missing' }),
      serverAction: async () => ({ ok: false, message: 'missing' }),
    },
  })
  const missingWorkspace = await noWorkspace.diagnostics({ root: real })
  assert.equal(missingWorkspace.ok, false)
  assert.equal(missingWorkspace.failure.code, 'unsupported')
})

// ───────────────────────────── 语言服务：列表 / 日志 / 动作 ─────────────────────────────

test('listServers / serverLogs / serverAction reuse ServerStatusEndpoint and enforce root scope', async (t) => {
  const { real } = await tempWorkspace(t)
  await mkdir(join(real, 'other'), { recursive: true })
  const { real: otherRoot } = await tempWorkspace(t)
  const { platform, server } = makePlatform()
  const providerId = server.id
  const engine = makeFakeEngine({
    sessions: [
      {
        providerId,
        root: real,
        languageId: 'fake',
        state: 'ready',
        pid: 4242,
      },
    ],
    logs: new Map([[JSON.stringify([providerId, real]), ['line one', 'line two']]]),
  })
  const projectEnabledCalls = []
  const { api } = makeApi({
    platform,
    root: real,
    engine,
    allowedRoots: (input) => {
      if (input.sessionId === 'sess-a') return [real]
      if (input.sessionId === 'sess-other') return [otherRoot]
      return [real, otherRoot]
    },
    sessionRoot: (sessionId) => (sessionId === 'sess-a' ? real : sessionId === 'sess-other' ? otherRoot : undefined),
    onProjectEnabledChange: async (input) => {
      projectEnabledCalls.push(input)
      return { ok: true }
    },
  })
  t.after(() => platform.dispose())

  // listServers：按会话根过滤，只返回 language-server 角色
  const listed = api.listServers({ root: real, sessionId: 'sess-a' })
  assert.equal(listed.ok, true)
  assert.equal(listed.servers.length, 1)
  assert.equal(listed.servers[0].providerId, providerId)
  assert.equal(listed.servers[0].state, 'ready')
  assert.equal(listed.servers[0].healthy, true)
  assert.equal(listed.servers[0].pid, 4242)
  assert.equal(listed.servers[0].root, real)
  assert.equal('status' in listed, false)

  // 会话根之外的 root 被拒绝
  const denied = api.listServers({ root: otherRoot, sessionId: 'sess-a' })
  assert.equal(denied.ok, false)
  assert.match(denied.message, /not an allowed workspace|invalid/)

  // serverLogs：旧 → 新，带 providerId/root，不泄漏 status
  const logs = api.serverLogs({ providerId, root: real, sessionId: 'sess-a' })
  assert.equal(logs.ok, true)
  assert.equal(logs.providerId, providerId)
  assert.equal(logs.root, real)
  assert.deepEqual(logs.lines, ['line one', 'line two'])
  assert.equal('status' in logs, false)

  const unknownProvider = api.serverLogs({ providerId: 'pack#missing', root: real, sessionId: 'sess-a' })
  assert.equal(unknownProvider.ok, false)
  assert.match(unknownProvider.message, /not registered/)

  const unknownLogs = api.serverLogs({ providerId: '', root: real, sessionId: 'sess-a' })
  assert.equal(unknownLogs.ok, false)
  assert.match(unknownLogs.message, /providerId/)

  // stop：释放会话并清失败；下一次 list 反馈 stopped
  const stopped = await api.serverAction({ action: 'stop', providerId, root: real, sessionId: 'sess-a' })
  assert.equal(stopped.ok, true)
  assert.deepEqual(stopped, { ok: true })
  assert.deepEqual(engine.state.disposeCalls, [{ providerId, root: real }])
  const afterStop = api.listServers({ root: real, sessionId: 'sess-a' })
  assert.equal(afterStop.ok, true)
  assert.equal(afterStop.servers[0].state, 'stopped')

  // restart 成功；未知动作 / 未知 provider 返回可读错误
  const restarted = await api.serverAction({ action: 'restart', providerId, root: real, sessionId: 'sess-a' })
  assert.equal(restarted.ok, true)
  assert.equal(engine.state.disposeCalls.length, 2)

  const unknownAction = await api.serverAction({ action: 'bogus', providerId, root: real })
  assert.equal(unknownAction.ok, false)
  assert.match(unknownAction.message, /action must be/)

  const unknownActionProvider = await api.serverAction({ action: 'restart', providerId: 'pack#missing', root: real })
  assert.equal(unknownActionProvider.ok, false)
  assert.match(unknownActionProvider.message, /not registered/)

  // 项目级 disable / enable：交给 onProjectEnabledChange（SettingsEndpoint 在真实宿主里的接线）
  const disabled = await api.serverAction({
    action: 'disable-project',
    providerId,
    root: real,
    sessionId: 'sess-a',
  })
  assert.equal(disabled.ok, true)
  assert.deepEqual(projectEnabledCalls.at(-1), { providerId, root: real, enabled: false })
  const enabled = await api.serverAction({
    action: 'enable-project',
    providerId,
    root: real,
    sessionId: 'sess-a',
  })
  assert.equal(enabled.ok, true)
  assert.deepEqual(projectEnabledCalls.at(-1), { providerId, root: real, enabled: true })

  // 白名单外根 / 非法输入
  const forbidden = await api.serverAction({ action: 'restart', providerId, root: otherRoot, sessionId: 'sess-a' })
  assert.equal(forbidden.ok, false)
  assert.match(forbidden.message, /workspace|root/)

  const malformed = await api.serverAction(null)
  assert.equal(malformed.ok, false)
  assert.equal(typeof malformed.message, 'string')
})

test('language service API degrades readably when the platform or status endpoint is unavailable', async () => {
  const api = createLanguageAgentApi({
    platform: () => undefined,
    endpoint: {
      async requestFeature() {
        throw new Error('not called')
      },
      async validateRoot() {
        return { ok: false, code: 'invalid-root', message: 'no root' }
      },
    },
    serverStatus: {
      listServers() {
        throw new Error('status exploded')
      },
      serverLogs() {
        throw new Error('logs exploded')
      },
      async serverAction() {
        throw new Error('action exploded')
      },
    },
  })
  const listed = api.listServers()
  assert.deepEqual(listed, { ok: false, message: 'status exploded' })
  const logs = api.serverLogs({ providerId: 'pack#server' })
  assert.deepEqual(logs, { ok: false, message: 'logs exploded' })
  const action = await api.serverAction({ action: 'restart', providerId: 'pack#server' })
  assert.deepEqual(action, { ok: false, message: 'action exploded' })
  const diagnostics = await api.diagnostics({ root: '/tmp' })
  assert.equal(diagnostics.ok, false)
  assert.equal(diagnostics.failure.code, 'invalid-root')
})
