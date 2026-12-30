/**
 * Language Platform v2 —— Node 宿主端口测试（W4）。
 *
 * 依赖编译后的 `../lib/host/ports.js`。覆盖：
 * - workspace：list / readFile / exists / search、路径逃逸（..、绝对路径、符号链接）、
 *   二进制与非法 UTF-8、maxReadBytes 截断、limit/glob/signal；
 * - external：仅显式根内只读、符号链接逃逸拒绝、未给根一律 undefined/空；
 * - network：注入 fetch、URL 协议限制、method/headers/body、超时/取消、body 截断；
 * - lazy execution：无服务时 ProviderError(domain execution, code unavailable)、委托；
 * - createNodePorts 组合与 lspDocumentSourceFromNode。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProviderError } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  createExternalReadPort,
  createLazyExecutionPort,
  createNetworkPort,
  createNodePorts,
  createWorkspaceReadPort,
  lspDocumentSourceFromNode,
} from '../lib/host/ports.js'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-language-ports-'))
const workspaceRoot = join(sandbox, 'workspace')
const secondRoot = join(sandbox, 'workspace-b')
const secondRootLink = join(sandbox, 'workspace-b-link')
const outsideRoot = join(sandbox, 'outside')
const externalRoot = join(sandbox, 'external')

function write(root, relative, content) {
  const target = join(root, relative)
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, content)
  return target
}

mkdirSync(workspaceRoot, { recursive: true })
mkdirSync(secondRoot, { recursive: true })
mkdirSync(outsideRoot, { recursive: true })
mkdirSync(externalRoot, { recursive: true })

// 工作区文件
write(workspaceRoot, 'a.txt', 'alpha\nbeta\n')
write(workspaceRoot, 'b.md', '# hi\n')
write(workspaceRoot, 'empty.txt', '')
write(workspaceRoot, 'src/a.txt', 'needle one\nnothing\nneedle two needle three\n')
write(workspaceRoot, 'src/b.js', 'const needle = 1\n')
write(workspaceRoot, 'node_modules/pkg/index.js', 'needle in node_modules\n')
write(workspaceRoot, '.git/config', 'needle in git\n')
write(workspaceRoot, 'sub/c.txt', 'gamma\n')
// 第二工作区：同名 URI 内容不同，用于多根隔离测试
write(secondRoot, 'a.txt', 'bravo\nbeta\n')
write(secondRoot, 'src/a.txt', 'needle bravo\n')
write(secondRoot, 'only-b.txt', 'second root only\n')
writeFileSync(join(workspaceRoot, 'binary.dat'), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]))
writeFileSync(join(workspaceRoot, 'bad-utf8.txt'), Buffer.from([0xff, 0xfe, 0xfd]))
// 外部文件
write(outsideRoot, 'secret.txt', 'top secret outside workspace')
write(outsideRoot, 'other.txt', 'other outside file')
write(externalRoot, 'doc.md', 'external doc')
write(externalRoot, 'nested/a.txt', 'nested external')

// 链接（越界 + 根内）
symlinkSync(join(outsideRoot, 'secret.txt'), join(workspaceRoot, 'escape-link.txt'))
symlinkSync(outsideRoot, join(workspaceRoot, 'escape-dir'))
symlinkSync(join(workspaceRoot, 'a.txt'), join(workspaceRoot, 'inside-link.txt'))
symlinkSync(join(outsideRoot, 'secret.txt'), join(secondRoot, 'escape-link.txt'))
symlinkSync(join(workspaceRoot, 'a.txt'), join(secondRoot, 'cross-root-link.txt'))
symlinkSync(secondRoot, secondRootLink)
symlinkSync(join(outsideRoot, 'secret.txt'), join(externalRoot, 'escape.txt'))
symlinkSync(join(externalRoot, 'doc.md'), join(externalRoot, 'link-inside.txt'))
symlinkSync(outsideRoot, join(externalRoot, 'escape-dir'))

test.after(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

// ───────────────────────────── workspace ─────────────────────────────

test('workspace: list returns sorted entries with workspace-relative URIs and safe kinds', async () => {
  const port = createWorkspaceReadPort({ root: workspaceRoot })
  const entries = await port.list('')
  const names = entries.map((entry) => entry.name)
  assert.deepEqual(names, [...names].sort())
  assert.ok(names.includes('a.txt'))
  assert.ok(names.includes('src'))
  assert.ok(names.includes('inside-link.txt'))
  // 指向根外的符号链接不出现在列表里
  assert.equal(names.includes('escape-link.txt'), false, 'escaping file symlink must be hidden')
  assert.equal(names.includes('escape-dir'), false, 'escaping directory symlink must be hidden')
  assert.equal(entries.find((entry) => entry.name === 'a.txt')?.kind, 'file')
  assert.equal(entries.find((entry) => entry.name === 'src')?.kind, 'directory')
  assert.equal(entries.find((entry) => entry.name === 'inside-link.txt')?.kind, 'symlink')
  assert.equal(entries.find((entry) => entry.name === 'src')?.uri, 'src')
  assert.equal(entries.find((entry) => entry.name === 'a.txt')?.uri, 'a.txt')

  const nested = await port.list('src')
  assert.deepEqual(
    nested.map((entry) => ({ uri: entry.uri, name: entry.name, kind: entry.kind })),
    [
      { uri: 'src/a.txt', name: 'a.txt', kind: 'file' },
      { uri: 'src/b.js', name: 'b.js', kind: 'file' },
    ],
  )
  assert.deepEqual(await port.list('missing'), [])
  assert.deepEqual(await port.list('a.txt'), [], 'file is not a directory')
  assert.deepEqual(await port.list('../outside'), [])
  assert.deepEqual(await port.list('/etc'), [])
  assert.deepEqual(await port.list('src/../src'), [], '.. segments are rejected even if they stay inside')
})

test('workspace: readFile / exists enforce UTF-8, size limit and root containment', async () => {
  const port = createWorkspaceReadPort({ root: workspaceRoot, maxReadBytes: 64 })
  assert.equal(await port.readFile('a.txt'), 'alpha\nbeta\n')
  assert.equal(await port.readFile('src/a.txt'), 'needle one\nnothing\nneedle two needle three\n')
  assert.equal(await port.readFile('empty.txt'), '')
  assert.equal(await port.readFile('inside-link.txt'), 'alpha\nbeta\n', 'symlink inside root resolves')
  assert.equal(await port.readFile('binary.dat'), undefined, 'NUL bytes are treated as binary')
  assert.equal(await port.readFile('bad-utf8.txt'), undefined, 'invalid UTF-8 is rejected')
  assert.equal(await port.readFile('missing.txt'), undefined)
  assert.equal(await port.readFile('src'), undefined, 'directories are not files')

  // 越界：.. / 绝对路径 / 符号链接逃逸 / scheme
  for (const uri of [
    '../outside/secret.txt',
    'src/../../outside/secret.txt',
    'escape-link.txt',
    'escape-dir/secret.txt',
    'escape-dir/other.txt',
    join(outsideRoot, 'secret.txt'),
    join(workspaceRoot, 'a.txt'),
    '/etc/passwd',
    `file://${join(workspaceRoot, 'a.txt')}`,
    '..\\outside\\secret.txt',
    'a.txt\0',
  ]) {
    assert.equal(await port.readFile(uri), undefined, `readFile agent must reject "${uri}"`)
  }

  // maxReadBytes：大文件返回 undefined（不截断内容）
  write(workspaceRoot, 'big.txt', 'x'.repeat(200))
  assert.equal(await port.readFile('big.txt'), undefined)
  const larger = createWorkspaceReadPort({ root: workspaceRoot, maxReadBytes: 1024 })
  assert.equal(await larger.readFile('big.txt'), 'x'.repeat(200))

  // exists
  assert.equal(await port.exists('a.txt'), true)
  assert.equal(await port.exists('src'), true)
  assert.equal(await port.exists('inside-link.txt'), true)
  assert.equal(await port.exists('missing.txt'), false)
  assert.equal(await port.exists('escape-link.txt'), false)
  assert.equal(await port.exists('escape-dir'), false)
  assert.equal(await port.exists('escape-dir/other.txt'), false)
  assert.equal(await port.exists('../outside/secret.txt'), false)
  assert.equal(await port.exists('/etc'), false)
  assert.equal(await port.exists('a.txt\0'), false)
})

test('workspace: search finds substring matches with 0-based line/character, preview, limit and signal', async () => {
  const port = createWorkspaceReadPort({ root: workspaceRoot })

  const all = await port.search({ query: 'needle' })
  assert.deepEqual(all, [
    { uri: 'src/a.txt', line: 0, character: 0, preview: 'needle one' },
    { uri: 'src/a.txt', line: 2, character: 0, preview: 'needle two needle three' },
    { uri: 'src/a.txt', line: 2, character: 11, preview: 'needle two needle three' },
    { uri: 'src/b.js', line: 0, character: 6, preview: 'const needle = 1' },
  ])
  // node_modules / .git / 二进制 / 符号链接逃逸都不参与
  assert.equal(all.some((match) => match.uri.includes('node_modules')), false)
  assert.equal(all.some((match) => match.uri.includes('.git')), false)
  assert.equal(all.some((match) => match.uri === 'binary.dat'), false)
  assert.equal(all.some((match) => match.uri === 'escape-link.txt'), false)

  assert.equal((await port.search({ query: 'needle', limit: 2 })).length, 2)
  assert.deepEqual(await port.search({ query: 'needle', limit: 0 }), [])
  assert.deepEqual(await port.search({ query: '' }), [])
  assert.deepEqual(await port.search({ query: 'no-such-text-anywhere' }), [])

  // glob 过滤（不含 / 时只匹配文件名；含 / 时匹配相对路径）
  const jsOnly = await port.search({ query: 'needle', glob: '*.js' })
  assert.deepEqual(jsOnly.map((match) => match.uri), ['src/b.js'])
  const srcTxt = await port.search({ query: 'needle', glob: 'src/*.txt' })
  assert.deepEqual(srcTxt.map((match) => match.uri), ['src/a.txt', 'src/a.txt', 'src/a.txt'])
  const deepTxt = await port.search({ query: 'needle', glob: '**/*.txt' })
  assert.deepEqual(deepTxt.map((match) => match.uri), ['src/a.txt', 'src/a.txt', 'src/a.txt'])

  // 命中发生在非零列且行尾 \r\n 时 preview 不带 \r
  write(workspaceRoot, 'crlf.txt', 'first\r\n  second needle here\r\n')
  const crlf = await port.search({ query: 'needle', glob: 'crlf.txt' })
  assert.equal(crlf.length, 1)
  assert.equal(crlf[0].uri, 'crlf.txt')
  assert.equal(crlf[0].line, 1)
  assert.equal(crlf[0].character, 9)
  assert.equal(crlf[0].preview, '  second needle here')

  // signal 已中止：以 AbortError 拒绝
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    port.search({ query: 'needle', signal: controller.signal }),
    (error) => error?.name === 'AbortError',
  )
})

test('workspace: search honours maxReadBytes by skipping oversized files and missing roots are empty', async () => {
  const small = createWorkspaceReadPort({ root: workspaceRoot, maxReadBytes: 10 })
  const matches = await small.search({ query: 'needle', limit: 100 })
  // src/a.txt (42 bytes)、src/b.js (17 bytes) 都超过 10 字节 → 跳过
  assert.equal(matches.some((match) => match.uri.startsWith('src/')), false)

  const missingRoot = createWorkspaceReadPort({ root: join(sandbox, 'does-not-exist') })
  assert.deepEqual(await missingRoot.list(''), [])
  assert.equal(await missingRoot.readFile('a.txt'), undefined)
  assert.equal(await missingRoot.exists('a.txt'), false)
  assert.deepEqual(await missingRoot.search({ query: 'a' }), [])
})

test('workspace multi-root: per-call root isolates same-URI reads/lists/searches and rejects invalid roots', async () => {
  const port = createWorkspaceReadPort({ root: workspaceRoot })
  // 省略 root = 默认根（旧行为）；显式 root 每次独立解析 / 校验。
  assert.equal(await port.readFile('a.txt'), 'alpha\nbeta\n')
  assert.equal(await port.readFile('a.txt', workspaceRoot), 'alpha\nbeta\n')
  assert.equal(await port.readFile('a.txt', secondRoot), 'bravo\nbeta\n')
  assert.equal(await port.readFile('a.txt', secondRootLink), 'bravo\nbeta\n', 'root 自身软链按 realpath 规范化')

  const entries = await port.list('src', secondRoot)
  assert.deepEqual(
    entries.map((entry) => ({ uri: entry.uri, name: entry.name, kind: entry.kind })),
    [{ uri: 'src/a.txt', name: 'a.txt', kind: 'file' }],
  )
  assert.equal(await port.exists('only-b.txt'), false, '默认根看不到 B 独有文件')
  assert.equal(await port.exists('only-b.txt', secondRoot), true)
  assert.equal(await port.exists('a.txt', secondRoot), true)

  const searchA = await port.search({ query: 'needle' })
  const searchB = await port.search({ query: 'needle' }, secondRoot)
  assert.deepEqual(searchA.filter((match) => match.uri.startsWith('src/')), [
    { uri: 'src/a.txt', line: 0, character: 0, preview: 'needle one' },
    { uri: 'src/a.txt', line: 2, character: 0, preview: 'needle two needle three' },
    { uri: 'src/a.txt', line: 2, character: 11, preview: 'needle two needle three' },
    { uri: 'src/b.js', line: 0, character: 6, preview: 'const needle = 1' },
  ])
  assert.equal(searchA.some((match) => match.preview?.includes('bravo')), false, 'A 根搜索不混入 B 根内容')
  assert.deepEqual(searchB, [
    { uri: 'src/a.txt', line: 0, character: 0, preview: 'needle bravo' },
  ])
  assert.deepEqual(await port.search({ query: 'bravo' }), [], 'A 根搜索不混入 B 根内容')
  assert.deepEqual(await port.search({ query: 'needle', glob: 'only-b.txt' }, secondRoot), [])

  // 根内 containment：显式 root 下 `..` / 绝对路径 / 符号链接逃逸（含跨根）仍被拒绝。
  for (const uri of [
    '../workspace/a.txt',
    'src/../../outside/secret.txt',
    'escape-link.txt',
    'cross-root-link.txt',
    join(workspaceRoot, 'a.txt'),
    '/etc/passwd',
  ]) {
    assert.equal(await port.readFile(uri, secondRoot), undefined, `root B must reject "${uri}"`)
    assert.equal(await port.exists(uri, secondRoot), false)
  }
  assert.deepEqual(await port.list('..', secondRoot), [])
  assert.deepEqual(await port.list(workspaceRoot, secondRoot), [])

  // 非法 root：非绝对 / 不存在 / 文件 / 含 `..` / 空串 / NUL —— 一律不存在 / 空，不抛。
  const invalidRoots = [
    'relative/root',
    '',
    join(sandbox, 'does-not-exist'),
    join(workspaceRoot, 'a.txt'),
    `${secondRoot}/../workspace`,
    `${secondRoot}\0`,
  ]
  for (const root of invalidRoots) {
    assert.equal(await port.readFile('a.txt', root), undefined, `invalid root ${JSON.stringify(root)}`)
    assert.equal(await port.exists('a.txt', root), false)
    assert.deepEqual(await port.list('', root), [])
    assert.deepEqual(await port.search({ query: 'needle' }, root), [])
  }

  // 并发跨根调用不串内容；失败 root 不缓存（目录创建后可重试）。
  const freshRoot = join(sandbox, 'fresh-root')
  assert.deepEqual(await port.list('', freshRoot), [])
  mkdirSync(freshRoot, { recursive: true })
  write(freshRoot, 'a.txt', 'fresh\n')
  assert.equal(await port.readFile('a.txt', freshRoot), 'fresh\n')
  const [concurrentA, concurrentB, concurrentAFiles, concurrentBOnly] = await Promise.all([
    port.readFile('a.txt', workspaceRoot),
    port.readFile('a.txt', secondRoot),
    port.list('', workspaceRoot),
    port.list('', secondRoot),
  ])
  assert.equal(concurrentA, 'alpha\nbeta\n')
  assert.equal(concurrentB, 'bravo\nbeta\n')
  assert.ok(concurrentAFiles.some((entry) => entry.name === 'src'))
  assert.equal(concurrentAFiles.some((entry) => entry.name === 'only-b.txt'), false)
  assert.ok(concurrentBOnly.some((entry) => entry.name === 'only-b.txt'))
  assert.equal(concurrentBOnly.some((entry) => entry.name === 'src'), true)
})

// ───────────────────────────── external ─────────────────────────────

test('external: reads only inside explicit roots; rejects traversal and symlink escapes', async () => {
  const realExternal = realpathSync(externalRoot)
  const port = createExternalReadPort([externalRoot])

  assert.equal(await port.readFile(join(externalRoot, 'doc.md')), 'external doc')
  assert.equal(await port.readFile('doc.md'), 'external doc', 'relative path resolves against a trusted root')
  assert.equal(await port.readFile('nested/a.txt'), 'nested external')
  assert.equal(await port.readFile(join(externalRoot, 'link-inside.txt')), 'external doc')

  // 越界 / 符号链接逃逸 / 不存在
  for (const target of [
    join(outsideRoot, 'secret.txt'),
    join(externalRoot, 'escape.txt'),
    join(externalRoot, 'escape-dir', 'secret.txt'),
    join(externalRoot, '..', 'outside', 'secret.txt'),
    '../outside/secret.txt',
    join(sandbox, 'missing.txt'),
    '',
  ]) {
    assert.equal(await port.readFile(target), undefined, `external read must reject "${target}"`)
  }

  const listing = await port.list(externalRoot)
  assert.deepEqual(listing, [
    join(realExternal, 'doc.md'),
    join(realExternal, 'link-inside.txt'),
    join(realExternal, 'nested'),
  ])
  assert.equal(listing.includes(join(realExternal, 'escape.txt')), false)
  assert.equal(listing.includes(join(realExternal, 'escape-dir')), false)
  assert.deepEqual(await port.list(join(externalRoot, 'nested')), [join(realExternal, 'nested', 'a.txt')])
  assert.deepEqual(await port.list(join(outsideRoot, 'outside')), [])
  assert.deepEqual(await port.list(join(outsideRoot)), [], 'outside directory is not listable')
  assert.deepEqual(await port.list(join(externalRoot, 'doc.md')), [], 'file is not a directory')
})

test('external: no roots means undefined readFile and empty list; nonexistent roots stay closed', async () => {
  const empty = createExternalReadPort([])
  assert.equal(await empty.readFile(join(externalRoot, 'doc.md')), undefined)
  assert.deepEqual(await empty.list(externalRoot), [])

  const missing = createExternalReadPort([join(sandbox, 'missing-root')])
  assert.equal(await missing.readFile(join(externalRoot, 'doc.md')), undefined)
  assert.deepEqual(await missing.list(externalRoot), [])

  const ports = createNodePorts({ readRoot: workspaceRoot })
  assert.ok(ports.external, 'external port is always present but closed without roots')
  assert.equal(await ports.external.readFile(join(externalRoot, 'doc.md')), undefined)
  assert.deepEqual(await ports.external.list(externalRoot), [])
})

// ───────────────────────────── network ─────────────────────────────

test('network: injects fetch, forwards method/headers/body and normalises response', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return new Response('{"ok":true}', {
      status: 201,
      headers: { 'Content-Type': 'application/json', 'X-Extra': 'yes' },
    })
  }
  const port = createNetworkPort({ fetch: fakeFetch })
  const response = await port.fetch({
    url: 'https://example.test/api?q=1',
    method: 'POST',
    headers: { 'X-Test': 'one' },
    body: 'payload',
  })
  assert.equal(calls.length, 1)
  assert.equal(String(calls[0].url), 'https://example.test/api?q=1')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(calls[0].init.headers, { 'X-Test': 'one' })
  assert.equal(calls[0].init.body, 'payload')
  assert.ok(calls[0].init.signal instanceof AbortSignal)
  assert.equal(response.status, 201)
  assert.equal(response.body, '{"ok":true}')
  assert.equal(response.headers['content-type'], 'application/json')
  assert.equal(response.headers['x-extra'], 'yes')

  // 默认 method GET；plain-object 响应（无真实 body 流）也支持；头部小写归一
  const plainFetch = async (_url, init) => {
    assert.equal(init.method, 'GET')
    return { status: 200, headers: { 'Content-Type': 'text/plain' }, text: async () => 'hello' }
  }
  const plain = await createNetworkPort({ fetch: plainFetch }).fetch({ url: 'http://example.test/x' })
  assert.deepEqual(plain, { status: 200, headers: { 'content-type': 'text/plain' }, body: 'hello' })
})

test('network: rejects non-http(s) URLs and invalid URLs without calling fetch', async () => {
  let calls = 0
  const port = createNetworkPort({
    fetch: async () => {
      calls += 1
      return new Response('nope')
    },
  })
  for (const url of ['file:///etc/passwd', 'data:text/plain,hi', 'ftp://example.test/a', 'not a url', '']) {
    await assert.rejects(port.fetch({ url }), /http|invalid URL/i)
  }
  assert.equal(calls, 0)
})

test('network: timeout and external abort reject with readable errors', async () => {
  // fetch 实现忽略 signal 也必须由端口自身超时
  const hangingFetch = () => new Promise(() => {})
  const port = createNetworkPort({ fetch: hangingFetch })
  const started = Date.now()
  await assert.rejects(
    port.fetch({ url: 'https://example.test/hang', timeoutMs: 30 }),
    /timed out after 30ms/,
  )
  assert.ok(Date.now() - started < 2000)

  // fetch 响应外部 signal：中止后 → AbortError
  const controller = new AbortController()
  const pending = port.fetch({ url: 'https://example.test/abort', signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(pending, (error) => error?.name === 'AbortError')

  // 已中止的 signal 不调用 fetch
  let called = false
  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(
    createNetworkPort({
      fetch: async () => {
        called = true
        return new Response('x')
      },
    }).fetch({ url: 'https://example.test/x', signal: preAborted.signal }),
    (error) => error?.name === 'AbortError',
  )
  assert.equal(called, false)
})

test('network: body is truncated to maxBodyBytes for text and stream responses', async () => {
  const textPort = createNetworkPort({
    fetch: async () => ({ status: 200, headers: {}, text: async () => 'x'.repeat(100) }),
    maxBodyBytes: 16,
  })
  const text = await textPort.fetch({ url: 'https://example.test/text' })
  assert.equal(text.body.length, 16)
  assert.equal(text.body, 'x'.repeat(16))

  const streamPort = createNetworkPort({
    fetch: async () => new Response('y'.repeat(100), { status: 200 }),
    maxBodyBytes: 12,
  })
  const stream = await streamPort.fetch({ url: 'https://example.test/stream' })
  assert.equal(stream.body, 'y'.repeat(12))

  // 不超过上限时完整返回
  const small = await textPort.fetch({ url: 'https://example.test/text' })
  assert.equal(small.body.length, 16)
})

// ───────────────────────────── lazy execution ─────────────────────────────

test('lazy execution: rejects with ProviderError(execution, unavailable) when no port is available', async () => {
  const port = createLazyExecutionPort(() => undefined)
  const request = { providerId: 'fake#test', command: 'fake-command', args: ['a'] }
  for (const call of [port.exec(request), port.start(request)]) {
    await assert.rejects(call, (error) => {
      assert.ok(error instanceof ProviderError || error?.name === 'ProviderError')
      assert.equal(error.failure.domain, 'execution')
      assert.equal(error.failure.code, 'unavailable')
      assert.match(error.failure.message, /fake-command/)
      assert.match(error.failure.message, /devtoolsExecution/)
      return true
    })
  }
  // getter 抛错也归一为 unavailable（保留 cause）
  const failing = createLazyExecutionPort(() => {
    throw new Error('lookup exploded')
  })
  await assert.rejects(failing.exec(request), (error) => {
    assert.equal(error.failure.domain, 'execution')
    assert.equal(error.failure.code, 'unavailable')
    assert.match(error.failure.message, /lookup exploded/)
    assert.ok(error.failure.cause instanceof Error)
    return true
  })
})

test('lazy execution: resolves the current port on every call', async () => {
  const seen = []
  let current
  const lazy = createLazyExecutionPort(() => current)
  const request = { providerId: 'fake#test', command: 'tool', args: ['x'] }

  await assert.rejects(lazy.exec(request), /unavailable/)

  const result = { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 }
  const handle = { pid: 42, result: Promise.resolve(result), cancel() {}, write: async () => {}, close: async () => {} }
  current = {
    async exec(input) {
      seen.push(['exec', input])
      return result
    },
    async start(input) {
      seen.push(['start', input])
      return handle
    },
  }
  assert.equal(await lazy.exec(request), result)
  const started = await lazy.start(request)
  assert.equal(started.pid, 42)
  assert.equal(await started.result, result)
  assert.deepEqual(seen.map(([kind]) => kind), ['exec', 'start'])
  assert.equal(seen[0][1], request)
})

// ───────────────────────────── createNodePorts / LSP 文档源 ─────────────────────────────

test('createNodePorts: assembles workspace/external/network and passes execution through only when given', async () => {
  const execution = {
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 }
    },
    async start() {
      throw new Error('unused')
    },
  }
  const ports = createNodePorts({
    execution,
    readRoot: workspaceRoot,
    externalRoots: [externalRoot],
    fetch: async () => ({ status: 200, headers: {}, text: async () => 'via-ports' }),
  })
  assert.equal(ports.execution, execution)
  assert.equal(await ports.workspace.readFile('a.txt'), 'alpha\nbeta\n')
  assert.equal(await ports.external.readFile('doc.md'), 'external doc')
  assert.equal((await ports.network.fetch({ url: 'https://example.test/' })).body, 'via-ports')

  const withoutExecution = createNodePorts({ readRoot: workspaceRoot })
  assert.equal('execution' in withoutExecution, false)
  assert.ok(withoutExecution.workspace)
  assert.ok(withoutExecution.external)
  assert.ok(withoutExecution.network)
  assert.equal(await withoutExecution.workspace.readFile('../outside/secret.txt'), undefined)
})

test('lspDocumentSourceFromNode: reads workspace-relative UTF-8 files and returns int32-safe mtime epoch seconds', async () => {
  const source = lspDocumentSourceFromNode(workspaceRoot)
  assert.equal(await source.readFile('a.txt'), 'alpha\nbeta\n')
  assert.equal(await source.readFile('../outside/secret.txt'), undefined)
  assert.equal(await source.readFile('/etc/passwd'), undefined)
  assert.equal(await source.readFile('binary.dat'), undefined)
  const version = await source.versionOf('a.txt')
  assert.ok(typeof version === 'number' && Number.isInteger(version) && version >= 0)
  // 不能再返回毫秒时间戳（会超过 LSP int32 上限，jdtls/Gson 会拒绝该通知）。
  assert.equal(version, Math.floor(statSync(join(workspaceRoot, 'a.txt')).mtimeMs / 1000))
  assert.ok(version <= 0x7fffffff, 'versionOf 必须落在 LSP integer 范围内')
  assert.equal(await source.versionOf('missing.txt'), undefined)
  assert.equal(await source.versionOf('../outside/secret.txt'), undefined)
})

test('lspDocumentSourceFromNode: optional call root reads/versions the matching workspace', async () => {
  const source = lspDocumentSourceFromNode(workspaceRoot)
  assert.equal(await source.readFile('a.txt'), 'alpha\nbeta\n')
  assert.equal(await source.readFile('a.txt', secondRoot), 'bravo\nbeta\n')
  assert.equal(await source.readFile('a.txt', workspaceRoot), 'alpha\nbeta\n')
  assert.equal(await source.readFile('a.txt', secondRootLink), 'bravo\nbeta\n')
  for (const invalid of ['relative', join(sandbox, 'missing'), join(workspaceRoot, 'a.txt'), `${secondRoot}/../workspace`]) {
    assert.equal(await source.readFile('a.txt', invalid), undefined)
    assert.equal(await source.versionOf('a.txt', invalid), undefined)
  }
  assert.equal(await source.readFile('../workspace/a.txt', secondRoot), undefined)
  assert.equal(await source.readFile('escape-link.txt', secondRoot), undefined)
  const versionB = await source.versionOf('a.txt', secondRoot)
  assert.equal(versionB, Math.floor(statSync(join(secondRoot, 'a.txt')).mtimeMs / 1000))
  assert.ok(Number.isInteger(versionB) && versionB >= 0 && versionB <= 0x7fffffff)
  assert.equal(await source.versionOf('missing.txt', secondRoot), undefined)
  assert.equal(await source.versionOf('../outside/secret.txt', secondRoot), undefined)
})
