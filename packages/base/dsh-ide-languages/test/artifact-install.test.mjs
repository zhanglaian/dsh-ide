/**
 * W8 **受管语言服务器产物安装器**（`host/artifact-install`）的回归测试。
 *
 * 缝：`createManagedArtifactInstaller(deps).install()` 就是公共接口 —— 测试只从它
 * 读结果、只看它真的落盘了什么。三条边界全部是注入的：假 fetch（不碰网络）、假
 * 子进程（不跑真 npm/tar）、`mkdtemp` 临时 home（不碰真实 home）。断言的是外部可
 * 观察行为：受管目录形状、argv、runtime.json / registry.json、取消后的残留。
 *
 * 默认导入 `../lib/host/artifact-install/index.js`；本地临时编译可用
 * `DSH_IDE_LANGUAGES_LIB=file:///.../out/ node --test test/artifact-install.test.mjs`。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const {
  MANAGED_ARTIFACT_INSTALL_REGISTRY_LIMIT,
  artifactCandidateError,
  artifactInstallPlanOf,
  createManagedArtifactInstaller,
  managedArtifactIdeHomeOf,
  managedArtifactRegistryPathOf,
  mergeStagedPackageJsonTextOf,
  readManagedArtifactRegistry,
  resolveManagedArtifactCandidates,
  usableArtifactCandidateOf,
} = await import(`${libBase}host/artifact-install/index.js`)

const SILENT_LOG = { info() {}, warn() {}, debug() {} }

/** 字节串的 sha256（hex）。 */
const sha256Of = (buffer) => createHash('sha256').update(buffer).digest('hex')

/** 睡一会儿（等待假子进程被调用 / 取消传播）。 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 临时 home（`mkdtemp`）；测试结束删掉。 */
async function tempHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-artifact-install-home-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

const ideHomeOf = (home) => join(home, '.dsh', 'dshIDE')
const serverRootOf = (home) => join(ideHomeOf(home), 'language-servers')
const runtimeRootOf = (home) => join(ideHomeOf(home), 'runtimes')
const registryPathOf = (home) => join(ideHomeOf(home), 'registry.json')

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function registryOf(home) {
  return JSON.parse(await readFile(registryPathOf(home), 'utf8'))
}

/** 假子进程端口：每次 spawn 记下来，行为由 `handler` 决定。 */
function fakeSubprocess(handler) {
  const calls = []
  return {
    calls,
    spawn(spec) {
      calls.push(spec)
      const stdout = []
      const stderr = []
      let resolveDone
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      queueMicrotask(async () => {
        let result = { exitCode: 0 }
        try {
          result = (await handler?.(spec)) ?? { exitCode: 0 }
        } catch (cause) {
          stderr.push(cause instanceof Error ? cause.message : String(cause))
          result = { exitCode: 1 }
        }
        stdout.push(result.stdout ?? '')
        stderr.push(result.stderr ?? '')
        resolveDone({ exitCode: result.exitCode ?? 0 })
      })
      const text = (chunks) => chunks.join('')
      return {
        done,
        collected: {
          stdout: { readFrom: (offset) => ({ text: text(stdout).slice(offset) }) },
          stderr: { readFrom: (offset) => ({ text: text(stderr).slice(offset) }) },
        },
        terminate() {
          resolveDone({ exitCode: null })
        },
      }
    },
  }
}

/** 只记录、不该被调用的子进程（artifact 分支里不该起进程）。 */
const idleSubprocess = () => fakeSubprocess(() => ({ exitCode: 0 }))

/** 假 npm：按 argv 里的 `--prefix` 造出 `node_modules/<pkg>/package.json`。 */
function fakeNpm(options = {}) {
  const packageName = options.package ?? 'typescript-language-server'
  return fakeSubprocess(async (spec) => {
    const prefix = spec.argv[spec.argv.indexOf('--prefix') + 1]
    await options.onSpawn?.({ argv: spec.argv, prefix, env: spec.env })
    const version =
      typeof options.version === 'function' ? await options.version(spec) : (options.version ?? '4.3.3')
    const packageRoot = join(prefix, 'node_modules', ...packageName.split('/'))
    await mkdir(packageRoot, { recursive: true })
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: packageName, version }))
    return { exitCode: 0 }
  })
}

/** 一个安装器 + 它的进度/日志收集器；默认假子进程 + 空 env + 静默日志。 */
function makeInstaller(homeDir, overrides = {}) {
  const { onProgress, ...deps } = overrides
  const progress = []
  const info = []
  const warn = []
  const installer = createManagedArtifactInstaller({
    subprocess: idleSubprocess(),
    log: {
      info: (message) => info.push(message),
      warn: (message) => warn.push(message),
      debug: () => {},
    },
    homeDir,
    env: {},
    ...deps,
  })
  return {
    installer,
    progress,
    info,
    warn,
    install: (request) =>
      installer.install({
        onProgress: (value) => {
          progress.push(value)
          onProgress?.(value)
        },
        ...request,
      }),
  }
}

/** 一个可取消的假 fetch 响应（按块慢速发送，abort 时抛 AbortError）。 */
function streamedResponse(slice, { status, headers, slowMs = 0, signal }) {
  let offset = 0
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
        if (offset >= slice.length) {
          controller.close()
          return
        }
        if (slowMs > 0) await sleep(slowMs)
        if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
        const end = Math.min(offset + 4096, slice.length)
        controller.enqueue(new Uint8Array(slice.subarray(offset, end)))
        offset = end
      } catch (cause) {
        controller.error(cause)
      }
    },
  })
  return new Response(stream, { status, headers })
}

/**
 * 假下载源：按 URL 路由，支持 Range 探测 / 慢速流 / 网络错误，**不碰真实网络**。
 *
 * @param {object} options - `body`（默认响应）、`ranges`、`slowMs`、`routes`（URL → 路由）。
 * @returns {{ fetchImpl: typeof fetch, requests: Array<object> }}
 */
function fakeFetch(options = {}) {
  const requests = []
  const defaultRoute = {
    body: options.body ?? Buffer.alloc(0),
    ranges: options.ranges ?? true,
    slowMs: options.slowMs ?? 0,
  }
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    const headers = new Headers(init.headers)
    const request = { url: href, range: headers.get('range'), signal: init.signal }
    requests.push(request)
    const configured = options.routes?.[href]
    if (typeof configured === 'function') return await configured(request, init)
    const route = configured ?? defaultRoute
    if (route.error !== undefined) throw route.error
    const body = route.body ?? Buffer.alloc(0)
    const ranges = route.ranges ?? true
    const slowMs = route.slowMs ?? 0
    const match = ranges && request.range !== null ? /^bytes=(\d+)-(\d+)$/u.exec(request.range) : null
    let status = 200
    let responseHeaders = { 'content-length': String(body.length) }
    let slice = body
    if (match !== null) {
      const start = Number(match[1])
      const end = Math.min(Number(match[2]), body.length - 1)
      slice = body.subarray(start, end + 1)
      status = 206
      responseHeaders = {
        'content-length': String(slice.length),
        'content-range': `bytes ${start}-${end}/${body.length}`,
      }
    }
    if (slowMs > 0 || init.signal !== undefined) {
      return streamedResponse(slice, { status, headers: responseHeaders, slowMs, signal: init.signal })
    }
    return new Response(slice, { status, headers: responseHeaders })
  }
  return { fetchImpl, requests }
}

/** 一个真实 zip 的构造器（测试用；解包器不校验 CRC，整包 sha256 是主防线）。 */
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data))
    const method = entry.store === true ? 0 : 8
    const body = method === 8 ? deflateRawSync(raw) : raw
    const flags = /[^\x00-\x7f]/u.test(entry.name) ? 0x0800 : 0
    const unixMode = entry.symlink === true ? 0o120777 : entry.dir === true ? 0o040755 : 0o100644
    const madeBy = 0x0314
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(madeBy, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(unixMode * 0x10000, 38)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    centrals.push(central, name)
    offset += local.length + name.length + body.length
  }
  const centralDir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDir, eocd])
}

/** 一个归档候选。 */
function candidateOf(overrides = {}) {
  return {
    version: '1.0.0',
    url: 'https://artifacts.invalid/demo/bin/tool',
    sha256: sha256Of(Buffer.from('artifact payload')),
    archive: 'none',
    executable: 'bin/tool',
    ...overrides,
  }
}

/** v2 artifact 声明（metadata.candidates 数组）。 */
function artifactSpecOf(candidate, label = 'demo') {
  return {
    kind: 'artifact',
    label,
    metadata: { verification: 'sha256', candidates: [candidate] },
  }
}

/** v2 package 声明（manager 档；root-sha256 用形参覆盖）。 */
function packageSpecOf(overrides = {}) {
  const { metadata = {}, ...rest } = overrides
  const base = {
    kind: 'package',
    label: 'demo',
    package: 'typescript-language-server',
    version: '4.3.3',
    metadata: {
      manager: 'npm',
      bin: 'typescript-language-server',
      verification: 'manager',
      reason: 'the root tarball integrity is not published for this service',
      ...metadata,
    },
    ...rest,
  }
  return base
}

/** 一条 v1 形状的 package 计划（legacyInstallPlan 用）。 */
function legacyPackagePlan(overrides = {}) {
  return {
    kind: 'package',
    manager: 'npm',
    package: 'typescript-language-server',
    version: '4.3.3',
    bin: 'typescript-language-server',
    verification: 'manager',
    reason: 'the root tarball integrity is not published for this service',
    ...overrides,
  }
}

/** 一条 v1 形状的 artifact 计划。 */
function legacyArtifactPlan(candidate) {
  return { kind: 'artifact', verification: 'sha256', candidates: async () => [candidate] }
}

// ─────────────────────────── 计划转换与候选选择 ───────────────────────────

test('artifactInstallPlanOf：legacy 优先；package/artifact 形状转换；非法输入可读失败', async () => {
  const body = Buffer.from('payload')
  const sha = sha256Of(body)
  const candidate = {
    version: '1.0.0',
    url: 'https://artifacts.invalid/demo-1.0.0.tar.gz',
    sha256: sha,
    archive: 'tar.gz',
  }
  const legacyCandidates = async () => [candidate]
  const fromLegacyArtifact = artifactInstallPlanOf({
    kind: 'artifact',
    metadata: { legacyInstallPlan: { kind: 'artifact', verification: 'sha256', candidates: legacyCandidates } },
  })
  assert.equal(fromLegacyArtifact.ok, true)
  assert.equal(fromLegacyArtifact.plan.kind, 'artifact')
  assert.equal(fromLegacyArtifact.plan.candidates, legacyCandidates, 'legacy 的候选函数必须原样保留')

  const fromLegacyPackage = artifactInstallPlanOf({
    kind: 'package',
    // 顶层字段故意缺失：legacy 优先时不该被它们影响。
    metadata: {
      legacyInstallPlan: {
        kind: 'package',
        manager: 'npm',
        package: 'foo',
        version: '1.2.3',
        bin: 'foo',
        verification: 'manager',
        reason: 'legacy fixture',
      },
    },
  })
  assert.equal(fromLegacyPackage.ok, true)
  assert.equal(fromLegacyPackage.plan.kind, 'package')
  assert.equal(fromLegacyPackage.plan.verification, 'manager')
  assert.equal(fromLegacyPackage.plan.reason, 'legacy fixture')

  const fromPackage = artifactInstallPlanOf(
    {
      kind: 'package',
      package: 'foo',
      version: '1.2.3',
      url: 'https://artifacts.invalid/foo-1.2.3.tgz',
      sha256: sha,
      metadata: { manager: 'npm', bin: 'foo-bin', verification: 'root-sha256', license: 'MIT' },
    },
    'demo',
  )
  assert.equal(fromPackage.ok, true)
  assert.deepEqual(fromPackage.plan.integrity, {
    url: 'https://artifacts.invalid/foo-1.2.3.tgz',
    sha256: sha,
  })
  assert.equal(fromPackage.plan.bin, 'foo-bin')
  assert.equal(fromPackage.plan.license, 'MIT')

  const fromArray = artifactInstallPlanOf({
    kind: 'artifact',
    metadata: { verification: 'sha256', candidates: [candidate] },
  })
  assert.equal(fromArray.ok, true)
  const probe = { root: '/ws', env: {}, platform: 'linux', arch: 'x64' }
  assert.deepEqual(await fromArray.plan.candidates(probe), [candidate])

  const fromSingle = artifactInstallPlanOf({
    kind: 'artifact',
    version: '1.0.0',
    url: 'https://artifacts.invalid/tool.zip',
    sha256: sha,
    metadata: {},
  })
  assert.equal(fromSingle.ok, true)
  const single = await fromSingle.plan.candidates(probe)
  assert.equal(single.length, 1)
  assert.equal(single[0].archive, 'zip', '没有 candidates 时按 URL 扩展名推断归档格式')

  const bad = [
    [null, /not an object/u],
    [{ kind: 'nope' }, /unsupported kind/u],
    [{ kind: 'artifact', metadata: {} }, /does not declare metadata\.candidates/u],
    [{ kind: 'artifact', metadata: { candidates: 'nope' } }, /function or an array/u],
    [
      { kind: 'artifact', metadata: { candidates: [{ ...candidate, sha256: 'abc' }] } },
      /64 hex characters/u,
    ],
    [
      { kind: 'artifact', metadata: { candidates: [{ ...candidate, archive: 'rar' }] } },
      /unsupported archive/u,
    ],
    [
      { kind: 'artifact', metadata: { candidates: [{ ...candidate, url: 'file:///etc/passwd' }] } },
      /http\(s\) URL/u,
    ],
    [
      { kind: 'package', package: 'foo', version: '^1', url: 'https://x.invalid/foo.tgz', sha256: sha },
      /exact version/u,
    ],
    [
      { kind: 'package', package: 'foo', version: '1.2.3', metadata: { verification: 'manager' } },
      /without a non-empty reason/u,
    ],
    [
      {
        kind: 'package',
        package: 'foo',
        version: '1.2.3',
        url: 'https://x.invalid/foo.tgz',
        sha256: sha,
        metadata: { verification: 'manager', reason: 'x' },
      },
      /also provides url\/sha256/u,
    ],
    [
      { kind: 'package', package: 'foo', version: '1.2.3', metadata: { verification: 'magic' } },
      /unsupported verification/u,
    ],
    [
      { kind: 'artifact', metadata: { legacyInstallPlan: { kind: 'wat' } } },
      /unsupported kind/u,
    ],
  ]
  for (const [input, pattern] of bad) {
    const result = artifactInstallPlanOf(input)
    assert.equal(result.ok, false, JSON.stringify(input))
    assert.match(result.message, pattern, JSON.stringify(input))
  }

  const throwing = artifactInstallPlanOf({
    kind: 'artifact',
    metadata: { candidates: async () => { throw new Error('candidate probe exploded') } },
  })
  assert.equal(throwing.ok, true)
  const resolved = await resolveManagedArtifactCandidates(throwing.plan, probe)
  assert.equal(resolved.ok, false)
  assert.match(resolved.message, /could not resolve the artifact install candidates: candidate probe exploded/u)
})

test('候选选择（旧规则）：跳过带 requires 的候选；全被跳过时用第一条候选的理由', () => {
  const base = candidateOf()
  const skipped = usableArtifactCandidateOf([
    { ...base, version: '1.0.0', requires: 'needs JDK 21+, found 17' },
    { ...base, version: '2.0.0' },
  ])
  assert.equal(skipped.ok, true)
  assert.equal(skipped.candidate.version, '2.0.0')

  const blocked = usableArtifactCandidateOf([
    { ...base, version: '1.0.0', requires: 'needs JDK 21+, found 17' },
    { ...base, version: '0.9.0', requires: 'needs JDK 17' },
  ])
  assert.deepEqual(blocked, { ok: false, reason: 'needs JDK 21+, found 17' })

  assert.deepEqual(usableArtifactCandidateOf([]), { ok: false, reason: '' })
  assert.match(artifactCandidateError({ ...base, executable: '../../escape' }), /relative path/u)
})

// ─────────────────────────── artifact 基础安装 ───────────────────────────

test('artifact（candidates 数组）：下载、落位、registry、进度与幂等快速路径', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('demo-tool-binary')
  const sha = sha256Of(body)
  const fetcher = fakeFetch({ body, ranges: false })
  const { install, progress } = makeInstaller(home, { fetchImpl: fetcher.fetchImpl })
  const installSpec = artifactSpecOf(
    candidateOf({
      version: '1.0.0',
      url: 'https://artifacts.invalid/demo/tool',
      sha256: sha,
    }),
  )
  const request = {
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: installSpec,
  }
  const outcome = await install(request)
  assert.equal(outcome.ok, true, outcome.message)
  assert.equal(outcome.version, '1.0.0')
  assert.equal(outcome.source, 'https://artifacts.invalid/demo/tool')
  assert.equal(outcome.sha256, sha)
  assert.equal(outcome.alreadyInstalled, undefined)
  const versionDir = join(serverRootOf(home), 'demo', '1.0.0')
  assert.equal(outcome.path, versionDir)
  assert.deepEqual(await readFile(join(versionDir, 'bin', 'tool')), body)
  assert.ok(progress.some((value) => value.phase === 'downloading'))
  assert.equal(progress.at(-1).phase, 'done')
  assert.equal(progress.at(-1).percent, 100)
  assert.ok(
    progress.every((value) => !('artifactId' in value)),
    'server 槽位的进度不带 artifactId',
  )

  const registry = await registryOf(home)
  assert.equal(registry.entries.length, 1)
  assert.deepEqual(
    { ...registry.entries[0], at: 'at' },
    {
      scope: 'server',
      ownerId: 'demo',
      version: '1.0.0',
      source: 'https://artifacts.invalid/demo/tool',
      sha256: sha,
      ok: true,
      at: 'at',
    },
  )
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])

  // 幂等快速路径：不下载、不写台账。
  const fetchCount = fetcher.requests.length
  const registryText = await readFile(registryPathOf(home), 'utf8')
  const again = await install(request)
  assert.equal(again.ok, true)
  assert.equal(again.alreadyInstalled, true)
  assert.equal(again.path, versionDir)
  assert.equal(again.version, '1.0.0')
  assert.equal(fetcher.requests.length, fetchCount, '已安装快速路径不得再下载')
  assert.equal(await readFile(registryPathOf(home), 'utf8'), registryText, '快速路径不得重写台账')
})

test('多 Range 并行下载：大文件走分片，最终字节与 sha256 一致', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.alloc(5 * 1024 * 1024)
  for (let index = 0; index < body.length; index += 1) body[index] = index % 251
  const sha = sha256Of(body)
  const fetcher = fakeFetch({ body, ranges: true })
  const { install, progress } = makeInstaller(home, { fetchImpl: fetcher.fetchImpl })
  const outcome = await install({
    slot: { scope: 'server', serviceId: 'big' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url: 'https://artifacts.invalid/big/tool', sha256: sha })),
  })
  assert.equal(outcome.ok, true, outcome.message)
  assert.equal(outcome.sha256, sha)
  assert.deepEqual(
    await readFile(join(serverRootOf(home), 'big', '1.0.0', 'bin', 'tool')),
    body,
  )
  const rangeRequests = fetcher.requests.filter((request) => request.range !== null)
  assert.ok(rangeRequests.some((request) => request.range === 'bytes=0-0'))
  assert.ok(rangeRequests.length > 2, `应走多连接分片下载，实际 Range 请求数：${String(rangeRequests.length)}`)
  assert.ok(progress.some((value) => value.totalBytes === body.length && (value.receivedBytes ?? 0) > 0))
})

test('legacyInstallPlan 优先：v1 的 artifact / package 计划可直接执行', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('legacy-artifact')
  const sha = sha256Of(body)
  const fetcher = fakeFetch({ body, ranges: false })
  const candidate = candidateOf({ version: '1.0.0', sha256: sha })
  const artifactInstaller = makeInstaller(home, { fetchImpl: fetcher.fetchImpl })
  const artifactOutcome = await artifactInstaller.install({
    slot: { scope: 'server', serviceId: 'legacy-art' },
    root: '/ws',
    env: {},
    install: {
      kind: 'artifact',
      metadata: { legacyInstallPlan: legacyArtifactPlan(candidate) },
    },
  })
  assert.equal(artifactOutcome.ok, true, artifactOutcome.message)
  assert.deepEqual(
    await readFile(join(serverRootOf(home), 'legacy-art', '1.0.0', 'bin', 'tool')),
    body,
  )

  const npm = fakeNpm({ version: '2.0.0', package: 'legacy-pkg' })
  const packageInstaller = makeInstaller(home, { subprocess: npm, fetchImpl: fetcher.fetchImpl })
  const packageOutcome = await packageInstaller.install({
    slot: { scope: 'server', serviceId: 'legacy-pkg' },
    root: '/ws',
    env: {},
    install: {
      kind: 'package',
      package: 'legacy-pkg',
      version: '2.0.0',
      metadata: {
        verification: 'manager',
        manager: 'npm',
        legacyInstallPlan: legacyPackagePlan({ package: 'legacy-pkg', version: '2.0.0', bin: 'legacy-pkg' }),
      },
    },
  })
  assert.equal(packageOutcome.ok, true, packageOutcome.message)
  assert.equal(npm.calls.length, 1)
  assert.equal(npm.calls[0].argv.at(-1), 'legacy-pkg@2.0.0')
  assert.equal(
    JSON.parse(
      await readFile(
        join(serverRootOf(home), 'legacy-pkg', '2.0.0', 'node_modules', 'legacy-pkg', 'package.json'),
        'utf8',
      ),
    ).version,
    '2.0.0',
  )
})

// ─────────────────────────── package 安装 ───────────────────────────

test('package（manager 档）：npm 精确版本/--ignore-scripts/env 传递/staging 与幂等', async (t) => {
  const home = await tempHome(t)
  let spawnedEnv
  const npm = fakeNpm({
    version: '5.9.3',
    package: 'typescript',
    onSpawn: ({ env }) => {
      spawnedEnv = env
    },
  })
  const fetcher = fakeFetch()
  const { install, progress } = makeInstaller(home, { subprocess: npm, fetchImpl: fetcher.fetchImpl })
  const installSpec = packageSpecOf({
    package: 'typescript',
    version: '5.9.3',
    metadata: { bin: 'tsc', license: 'Apache-2.0' },
  })
  const request = {
    slot: { scope: 'server', serviceId: 'ts' },
    root: '/ws',
    env: { KEEP_ME: 'yes' },
    install: installSpec,
  }
  const outcome = await install(request)
  assert.equal(outcome.ok, true, outcome.message)
  assert.equal(fetcher.requests.length, 0, 'manager 档不下载')
  assert.ok(progress.some((value) => /installing typescript 5\.9\.3/u.test(value.message ?? '')))
  assert.equal(progress.at(-1).percent, 100)
  assert.equal(npm.calls.length, 1)
  const { argv, env, cwd } = npm.calls[0]
  assert.ok(argv.includes('--ignore-scripts'), '必须禁掉安装脚本')
  assert.ok(!argv.includes('--global'), '不用 --global，目标只能是受管安装根')
  assert.equal(argv.at(-1), 'typescript@5.9.3', '精确版本必须出现在 argv')
  const prefix = argv[argv.indexOf('--prefix') + 1]
  assert.ok(prefix.startsWith(join(serverRootOf(home), '.tmp')), `--prefix 必须是同根的暂存目录：${prefix}`)
  assert.equal(cwd, prefix)
  assert.equal(env.KEEP_ME, 'yes', '子进程必须拿到本次请求的 env')
  const versionDir = join(serverRootOf(home), 'ts', '5.9.3')
  assert.equal(outcome.path, versionDir)
  assert.equal(
    JSON.parse(await readFile(join(versionDir, 'node_modules', 'typescript', 'package.json'), 'utf8')).version,
    '5.9.3',
  )
  assert.equal((await registryOf(home)).entries[0].source, 'manager')
  assert.equal((await registryOf(home)).entries[0].ok, true)

  const again = await install(request)
  assert.equal(again.ok, true)
  assert.equal(again.alreadyInstalled, true)
  assert.equal(again.source, 'manager')
  assert.equal(npm.calls.length, 1, '已安装快速路径不得再起 npm')
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])
})

test('package（root-sha256 档）：先下 tarball 校验再交 npm；哈希不符不启动 npm 且进失败台账', async (t) => {
  const home = await tempHome(t)
  const tarball = Buffer.alloc(32 * 1024, 7)
  const tarballSha = sha256Of(tarball)
  const fetcher = fakeFetch({ body: tarball, ranges: false })
  let seen = undefined
  const npm = fakeSubprocess(async (spec) => {
    const target = spec.argv.at(-1)
    seen = { target, bytes: await readFile(target) }
    const prefix = spec.argv[spec.argv.indexOf('--prefix') + 1]
    await mkdir(join(prefix, 'node_modules', 'typescript-language-server'), { recursive: true })
    await writeFile(
      join(prefix, 'node_modules', 'typescript-language-server', 'package.json'),
      JSON.stringify({ version: '4.3.3' }),
    )
    return { exitCode: 0 }
  })
  const { install } = makeInstaller(home, { subprocess: npm, fetchImpl: fetcher.fetchImpl })
  const rootSpec = (sha256) =>
    packageSpecOf({
      url: 'https://artifacts.invalid/root.tgz',
      sha256,
      metadata: { verification: 'root-sha256', reason: undefined },
    })
  const outcome = await install({
    slot: { scope: 'server', serviceId: 'ts' },
    root: '/ws',
    env: {},
    install: rootSpec(tarballSha),
  })
  assert.equal(outcome.ok, true, outcome.message)
  assert.equal(outcome.sha256, tarballSha)
  assert.equal(outcome.source, 'https://artifacts.invalid/root.tgz')
  assert.deepEqual(seen.bytes, tarball, 'npm 装的是校验过的本地 tarball')
  assert.ok(!seen.target.includes('typescript-language-server@'), 'root-sha256 档不能按包名装')
  assert.ok(npm.calls[0].argv.includes('--ignore-scripts'))
  const versionDir = join(serverRootOf(home), 'ts', '4.3.3')
  assert.equal(
    JSON.parse(
      await readFile(join(versionDir, 'node_modules', 'typescript-language-server', 'package.json'), 'utf8'),
    ).version,
    '4.3.3',
  )
  const registry = await registryOf(home)
  assert.equal(registry.entries[0].source, 'https://artifacts.invalid/root.tgz')
  assert.equal(registry.entries[0].sha256, tarballSha)

  // 哈希不符：不启动 npm，不落位，失败进台账（同 key 去重后只有一条）。
  const wrong = 'b'.repeat(64)
  const badNpm = fakeNpm({ version: '4.3.3' })
  const bad = await makeInstaller(home, { subprocess: badNpm, fetchImpl: fetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'ts-bad' },
    root: '/ws',
    env: {},
    install: rootSpec(wrong),
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'install-failed')
  assert.match(bad.message, new RegExp(wrong, 'u'))
  assert.match(bad.message, new RegExp(tarballSha, 'u'))
  assert.equal(badNpm.calls.length, 0, '校验不过就不能把任何东西交给包管理器')
  assert.equal(await exists(join(serverRootOf(home), 'ts-bad', '4.3.3')), false)
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])
  const after = await registryOf(home)
  const failed = after.entries.find((entry) => entry.ownerId === 'ts-bad')
  assert.equal(failed.ok, false)
  assert.equal(failed.source, 'https://artifacts.invalid/root.tgz')
})

test('package 安全规则：非法包名/版本/管理器/overrides 可读失败；读回版本不符不进版本目录', async (t) => {
  const home = await tempHome(t)
  const npm = fakeNpm()
  const { install } = makeInstaller(home, { subprocess: npm })
  const cases = [
    [{ package: 'typescript-language-server; rm -rf /' }, /package name/u],
    [{ package: 'file:../evil' }, /package name/u],
    [{ version: '^4.3.3' }, /version/u],
    [{ metadata: { manager: 'pip' } }, /not supported/u],
    [{ metadata: { reason: undefined } }, /reason/u],
    [
      {
        metadata: {
          overrides: {
            packages: { '@emmetio/css-parser': 'git+https://github.com/ramya-rao-a/css-parser#vscode' },
            reason: 'x',
          },
        },
      },
      /exact registry version|dependency specifier/u,
    ],
    [
      {
        metadata: {
          overrides: { packages: { '@emmetio/css-parser': '^0.4.1' }, reason: 'x' },
        },
      },
      /exact registry version/u,
    ],
    [{ metadata: { overrides: { packages: {}, reason: 'x' } } }, /packages map is empty/u],
  ]
  let index = 0
  for (const [overrides, pattern] of cases) {
    index += 1
    const outcome = await install({
      slot: { scope: 'server', serviceId: `bad-${String(index)}` },
      root: '/ws',
      env: {},
      install: packageSpecOf(overrides),
    })
    assert.equal(outcome.ok, false, JSON.stringify(overrides))
    assert.equal(outcome.code, 'install-failed', JSON.stringify(overrides))
    assert.match(outcome.message, pattern, JSON.stringify(overrides))
  }
  assert.equal(npm.calls.length, 0, '声明不合法时不该起 npm')

  // 装完读回版本不符 → 失败、清理、不落位。
  const wrongNpm = fakeNpm({ version: '4.9.9' })
  const outcome = await makeInstaller(home, { subprocess: wrongNpm }).install({
    slot: { scope: 'server', serviceId: 'wrong-version' },
    root: '/ws',
    env: {},
    install: packageSpecOf(),
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'install-failed')
  assert.match(outcome.message, /4\.9\.9/u)
  assert.match(outcome.message, /4\.3\.3/u)
  assert.equal(await exists(join(serverRootOf(home), 'wrong-version', '4.3.3')), false)
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])
  const registry = await registryOf(home)
  assert.equal(registry.entries.find((entry) => entry.ownerId === 'wrong-version').ok, false)
})

test('package overrides：staging 先写 { private, overrides } 再装；合并函数拒绝坏 JSON', async (t) => {
  const overrides = {
    packages: { '@emmetio/css-parser': '0.4.1' },
    reason: 'volar-service-emmet@0.0.64 pulls @emmetio/css-parser from a GitHub git shorthand',
  }
  const fresh = mergeStagedPackageJsonTextOf(undefined, overrides)
  assert.equal(fresh.ok, true)
  assert.deepEqual(JSON.parse(fresh.text), { private: true, overrides: overrides.packages })

  const merged = mergeStagedPackageJsonTextOf(
    JSON.stringify({ name: 'staged-project', overrides: { 'left-pad': '1.3.0' } }),
    overrides,
  )
  assert.equal(merged.ok, true)
  assert.deepEqual(JSON.parse(merged.text), {
    name: 'staged-project',
    private: true,
    overrides: { 'left-pad': '1.3.0', '@emmetio/css-parser': '0.4.1' },
  })
  assert.equal(mergeStagedPackageJsonTextOf('{not json', overrides).ok, false)

  const home = await tempHome(t)
  const staged = []
  const npm = fakeNpm({
    package: '@vue/language-server',
    version: '2.2.12',
    onSpawn: async ({ prefix }) => {
      staged.push({ prefix, packageJson: JSON.parse(await readFile(join(prefix, 'package.json'), 'utf8')) })
    },
  })
  const outcome = await makeInstaller(home, { subprocess: npm }).install({
    slot: { scope: 'server', serviceId: 'vue' },
    root: '/ws',
    env: {},
    install: packageSpecOf({
      package: '@vue/language-server',
      version: '2.2.12',
      metadata: { bin: 'vue-language-server', overrides },
    }),
  })
  assert.equal(outcome.ok, true, outcome.message)
  assert.equal(staged.length, 1)
  assert.ok(staged[0].prefix.startsWith(join(serverRootOf(home), '.tmp')))
  assert.deepEqual(staged[0].packageJson, { private: true, overrides: overrides.packages })
  const versionDir = join(serverRootOf(home), 'vue', '2.2.12')
  assert.deepEqual(
    JSON.parse(await readFile(join(versionDir, 'package.json'), 'utf8')),
    { private: true, overrides: overrides.packages },
  )
  assert.equal(
    JSON.parse(
      await readFile(join(versionDir, 'node_modules', '@vue', 'language-server', 'package.json'), 'utf8'),
    ).version,
    '2.2.12',
  )
})

// ─────────────────────────── 下载、校验与多源 ───────────────────────────

test('sha256 不符：可读失败、不落位、失败进台账、旧版本一个字节不动', async (t) => {
  const home = await tempHome(t)
  const oldBody = Buffer.from('old-version')
  const badBody = Buffer.from('tampered-version')
  const oldUrl = 'https://artifacts.invalid/demo/old'
  const badUrl = 'https://artifacts.invalid/demo/new'
  const wrong = 'f'.repeat(64)
  const fetcher = fakeFetch({
    routes: {
      [oldUrl]: { body: oldBody, ranges: false },
      [badUrl]: { body: badBody, ranges: false },
    },
  })
  const { install } = makeInstaller(home, { fetchImpl: fetcher.fetchImpl })
  const before = await install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({ version: '1.0.0', url: oldUrl, sha256: sha256Of(oldBody) }),
    ),
  })
  assert.equal(before.ok, true, before.message)
  const oldDir = join(serverRootOf(home), 'demo', '1.0.0')
  const oldBytes = await readFile(join(oldDir, 'bin', 'tool'))

  const outcome = await install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({ version: '2.0.0', url: badUrl, sha256: wrong }),
    ),
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'install-failed')
  assert.match(outcome.message, new RegExp(wrong, 'u'))
  assert.match(outcome.message, new RegExp(sha256Of(badBody), 'u'))
  assert.equal(await exists(join(serverRootOf(home), 'demo', '2.0.0')), false)
  assert.deepEqual(await readFile(join(oldDir, 'bin', 'tool')), oldBytes, '旧版本一个字节都不动')
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])
  const registry = await registryOf(home)
  const failed = registry.entries.find((entry) => entry.version === '2.0.0')
  assert.equal(failed.ok, false)
  assert.match(failed.message, /pinned sha256/u)
  assert.equal(failed.ownerId, 'demo')
})

test('下载失败可读（保留下层原因）；多源回退记录实际命中的镜像；全部失败列出每个源并脱敏 URL', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('mirror-artifact')
  const sha = sha256Of(body)
  const primaryUrl = 'https://primary.invalid/demo/tool'
  const mirrorUrl = 'https://mirror.invalid/demo/tool'
  const deadUrl = 'https://dead.invalid.example/demo/tool'
  const fetcher = fakeFetch({
    routes: {
      [primaryUrl]: {
        error: new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }),
      },
      [mirrorUrl]: { body, ranges: false },
      [deadUrl]: {
        error: new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND dead.invalid.example') }),
      },
    },
  })
  const installer = makeInstaller(home, { fetchImpl: fetcher.fetchImpl })

  const network = await installer.install({
    slot: { scope: 'server', serviceId: 'dead' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url: deadUrl, sha256: sha })),
  })
  assert.equal(network.ok, false)
  assert.equal(network.code, 'install-failed')
  assert.match(network.message, /check the network \/ proxy/u)
  assert.match(network.message, /fetch failed/u)
  assert.match(network.message, /getaddrinfo ENOTFOUND/u)
  assert.equal(await exists(join(serverRootOf(home), 'dead', '1.0.0')), false)

  // 主源网络错误 → 镜像成功；runtime 回执与台账记录**实际使用**的源。
  const mirrored = await installer.install({
    slot: { scope: 'runtime', artifactId: 'jdk' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({ url: primaryUrl, mirrors: [mirrorUrl], sha256: sha }),
      'jdk',
    ),
  })
  assert.equal(mirrored.ok, true, mirrored.message)
  assert.equal(mirrored.source, mirrorUrl)
  const receipt = JSON.parse(
    await readFile(join(runtimeRootOf(home), 'jdk', '1.0.0', 'runtime.json'), 'utf8'),
  )
  assert.equal(receipt.source, mirrorUrl)
  const recorded = (await registryOf(home)).entries.find((entry) => entry.scope === 'runtime')
  assert.equal(recorded.source, mirrorUrl)

  // 主源哈希不符 → 镜像成功。
  const badPrimaryUrl = 'https://bad-primary.invalid/demo/tool'
  const badFetcher = fakeFetch({
    routes: {
      [badPrimaryUrl]: { body: Buffer.from('tampered'), ranges: false },
      [mirrorUrl]: { body, ranges: false },
    },
  })
  const viaMirror = await makeInstaller(home, { fetchImpl: badFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'via-mirror' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({ url: badPrimaryUrl, mirrors: [mirrorUrl], sha256: sha }),
    ),
  })
  assert.equal(viaMirror.ok, true, viaMirror.message)
  assert.equal(viaMirror.source, mirrorUrl)

  // 全部失败：消息列出每个源与原因；URL userinfo 脱敏。
  const secretPrimary = 'https://user:topsecretpw@secret-primary.invalid/demo/tool'
  const secondMirror = 'https://second-mirror.invalid/demo/tool'
  const failFetcher = fakeFetch({
    routes: {
      [secretPrimary]: {
        error: new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }),
      },
      [secondMirror]: { body: Buffer.from('wrong-bytes'), ranges: false },
    },
  })
  const allFailed = await makeInstaller(home, { fetchImpl: failFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'all-failed' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({ url: secretPrimary, mirrors: [secondMirror], sha256: sha }),
    ),
  })
  assert.equal(allFailed.ok, false)
  assert.equal(allFailed.code, 'install-failed')
  assert.match(allFailed.message, /from any pinned source/u)
  assert.ok(allFailed.message.includes(secondMirror))
  assert.ok(!allFailed.message.includes('topsecretpw'), 'URL 里的密码不能出现在失败消息里')
  assert.match(allFailed.message, /\*\*\*:\*\*\*@secret-primary\.invalid/u)
  assert.equal(await exists(join(serverRootOf(home), 'all-failed', '1.0.0')), false)
})

test('取消：下载中途 / 预取消 / 不动旧版本 / 包管理器子进程 terminate', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('slow-artifact').toString().repeat(4096)
  const slowBody = Buffer.from(body)
  const sha = sha256Of(slowBody)
  const slowUrl = 'https://slow.invalid/demo/tool'
  const mirrorUrl = 'https://mirror-cancelled.invalid/demo/tool'
  const slowFetcher = fakeFetch({
    routes: {
      [slowUrl]: { body: slowBody, ranges: false, slowMs: 2 },
      [mirrorUrl]: { body: slowBody, ranges: false },
    },
  })
  const controller = new AbortController()
  const canceller = makeInstaller(home, {
    fetchImpl: slowFetcher.fetchImpl,
    onProgress: (value) => {
      if ((value.receivedBytes ?? 0) > 0) controller.abort()
    },
  })
  const cancelled = await canceller.install({
    slot: { scope: 'runtime', artifactId: 'jdk' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({ url: slowUrl, mirrors: [mirrorUrl], sha256: sha }),
      'jdk',
    ),
    signal: controller.signal,
  })
  assert.deepEqual(cancelled, {
    ok: false,
    cancelled: true,
    message: 'the installation was cancelled',
  })
  assert.equal(cancelled.code, undefined, '取消不是失败，不能带 install-failed')
  assert.equal(
    slowFetcher.requests.filter((request) => request.url === mirrorUrl).length,
    0,
    '取消后不得再试镜像源',
  )
  assert.equal(await exists(registryPathOf(home)), false, '取消不写台账')
  assert.equal(await exists(join(runtimeRootOf(home), 'jdk', '1.0.0')), false)
  assert.deepEqual(await readdir(join(runtimeRootOf(home), '.tmp')).catch(() => []), [])

  // 预取消：连数据根都不创建、不 fetch。
  const preHome = await tempHome(t)
  const preFetcher = fakeFetch({ body: slowBody, ranges: false })
  const preController = new AbortController()
  preController.abort()
  const pre = await makeInstaller(preHome, { fetchImpl: preFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'pre' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url: slowUrl, sha256: sha })),
    signal: preController.signal,
  })
  assert.equal(pre.cancelled, true)
  assert.equal(pre.ok, false)
  assert.equal(preFetcher.requests.length, 0)
  assert.equal(await exists(ideHomeOf(preHome)), false)

  // 已装好的旧版本在取消后一个字节不动（台账也不变）。
  const oldHome = await tempHome(t)
  const fastUrl = 'https://fast.invalid/demo/tool'
  const fastBody = Buffer.from('old-fast')
  const fastFetcher = fakeFetch({ routes: { [fastUrl]: { body: fastBody, ranges: false } } })
  const old = await makeInstaller(oldHome, { fetchImpl: fastFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url: fastUrl, sha256: sha256Of(fastBody) })),
  })
  assert.equal(old.ok, true, old.message)
  const registryBefore = await readFile(registryPathOf(oldHome), 'utf8')
  const slowController = new AbortController()
  const slowHomeFetcher = fakeFetch({ routes: { [slowUrl]: { body: slowBody, ranges: false, slowMs: 2 } } })
  const cancelledOld = await makeInstaller(oldHome, {
    fetchImpl: slowHomeFetcher.fetchImpl,
    onProgress: (value) => {
      if ((value.receivedBytes ?? 0) > 0) slowController.abort()
    },
  }).install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({ version: '2.0.0', url: slowUrl, sha256: sha }),
    ),
    signal: slowController.signal,
  })
  assert.equal(cancelledOld.cancelled, true)
  assert.equal(await exists(join(serverRootOf(oldHome), 'demo', '2.0.0')), false)
  assert.deepEqual(await readFile(join(serverRootOf(oldHome), 'demo', '1.0.0', 'bin', 'tool')), fastBody)
  assert.equal(await readFile(registryPathOf(oldHome), 'utf8'), registryBefore)

  // 包管理器子进程取消：terminate 被调用，结果 cancelled，无版本目录 / 台账残留。
  const pkgHome = await tempHome(t)
  let terminated = false
  const calls = []
  const hanging = {
    calls,
    spawn(spec) {
      calls.push(spec)
      let resolveDone
      const done = new Promise((resolve) => {
        resolveDone = resolve
      })
      return {
        done,
        terminate() {
          terminated = true
          resolveDone({ exitCode: null })
        },
      }
    },
  }
  const pkgController = new AbortController()
  const pkgInstaller = makeInstaller(pkgHome, { subprocess: hanging })
  const pending = pkgInstaller.install({
    slot: { scope: 'server', serviceId: 'ts' },
    root: '/ws',
    env: {},
    install: packageSpecOf(),
    signal: pkgController.signal,
  })
  while (calls.length === 0) await sleep(1)
  pkgController.abort()
  const pkgOutcome = await pending
  assert.equal(pkgOutcome.ok, false)
  assert.equal(pkgOutcome.cancelled, true)
  assert.equal(pkgOutcome.code, undefined)
  assert.equal(terminated, true, '取消必须终止子进程')
  assert.equal(await exists(join(serverRootOf(pkgHome), 'ts', '4.3.3')), false)
  assert.deepEqual(await readdir(join(serverRootOf(pkgHome), '.tmp')).catch(() => []), [])
  assert.equal(await exists(registryPathOf(pkgHome)), false)
})

test('子进程输出与失败台账脱敏：env secret / URL userinfo / Bearer 都不泄露', async (t) => {
  const home = await tempHome(t)
  const secret = 'SEKRET-VALUE-987654'
  const npm = fakeSubprocess(() => ({
    exitCode: 1,
    stderr:
      'fatal SERVICE_TOKEN=' + secret +
      ' https://user:pw123456@registry.invalid/x Bearer abcdefghijklmnop',
  }))
  const { install } = makeInstaller(home, { subprocess: npm })
  const outcome = await install({
    slot: { scope: 'server', serviceId: 'secret-demo' },
    root: '/ws',
    env: { SERVICE_TOKEN: secret },
    install: packageSpecOf(),
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'install-failed')
  assert.ok(!outcome.message.includes(secret), 'env secret 不能出现在失败消息里')
  assert.ok(!outcome.message.includes('pw123456'), 'URL 密码不能出现在失败消息里')
  assert.ok(!outcome.message.includes('abcdefghijklmnop'), 'Bearer token 不能出现在失败消息里')
  assert.match(outcome.message, /\*\*\*/u)
  const recorded = (await registryOf(home)).entries.find((entry) => entry.ownerId === 'secret-demo')
  assert.equal(recorded.ok, false)
  assert.equal(typeof recorded.message, 'string')
  assert.ok(!recorded.message.includes(secret), '台账里的失败原因也必须脱敏')
  assert.ok(!recorded.message.includes('pw123456'))
})

// ─────────────────────────── 解包 ───────────────────────────

test('tar.gz 走注入子进程（含 stripComponents）；zip 走内置解包且一个子进程都不起', async (t) => {
  const home = await tempHome(t)
  const tarBody = Buffer.from('fake tar bytes')
  const tarFetcher = fakeFetch({ body: tarBody, ranges: false })
  const tarSub = fakeSubprocess(async (spec) => {
    const destination = spec.argv[spec.argv.indexOf('-C') + 1]
    const strip = spec.argv.includes('--strip-components')
    const nested = strip ? join(destination, 'pkg') : destination
    await mkdir(join(nested, 'bin'), { recursive: true })
    await writeFile(join(nested, 'bin', 'tool'), Buffer.from('from-tar'))
    return { exitCode: 0 }
  })
  const tarInstaller = makeInstaller(home, {
    subprocess: tarSub,
    fetchImpl: tarFetcher.fetchImpl,
  })
  const tarOutcome = await tarInstaller.install({
    slot: { scope: 'server', serviceId: 'demo-tar' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/demo.tar.gz',
        sha256: sha256Of(tarBody),
        archive: 'tar.gz',
      }),
    ),
  })
  assert.equal(tarOutcome.ok, true, tarOutcome.message)
  assert.deepEqual(
    await readFile(join(serverRootOf(home), 'demo-tar', '1.0.0', 'bin', 'tool')),
    Buffer.from('from-tar'),
  )
  const tarCall = tarSub.calls[0]
  assert.deepEqual(tarCall.argv.slice(0, 2), ['tar', '-xzf'])
  assert.equal(tarCall.argv[3], '-C')
  assert.equal(tarSub.calls.length, 1)

  // tar.gz + stripComponents：解到私有目录后剥掉唯一顶层目录再落位。
  const tarStripSub = fakeSubprocess(async (spec) => {
    const destination = spec.argv[spec.argv.indexOf('-C') + 1]
    await mkdir(join(destination, 'pkg', 'bin'), { recursive: true })
    await writeFile(join(destination, 'pkg', 'bin', 'tool'), Buffer.from('from-tar-strip'))
    return { exitCode: 0 }
  })
  const tarStripOutcome = await makeInstaller(home, {
    subprocess: tarStripSub,
    fetchImpl: tarFetcher.fetchImpl,
  }).install({
    slot: { scope: 'server', serviceId: 'demo-tar-strip' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/demo.tar.gz',
        sha256: sha256Of(tarBody),
        archive: 'tar.gz',
        stripComponents: 1,
      }),
    ),
  })
  assert.equal(tarStripOutcome.ok, true, tarStripOutcome.message)
  assert.deepEqual(
    await readFile(join(serverRootOf(home), 'demo-tar-strip', '1.0.0', 'bin', 'tool')),
    Buffer.from('from-tar-strip'),
  )
  assert.equal(tarStripSub.calls.length, 1)

  const zipBody = makeZip([{ name: 'pkg/bin/tool', data: Buffer.from('from-zip') }])
  const zipFetcher = fakeFetch({ body: zipBody, ranges: false })
  const zipSub = idleSubprocess()
  const zipOutcome = await makeInstaller(home, {
    subprocess: zipSub,
    fetchImpl: zipFetcher.fetchImpl,
  }).install({
    slot: { scope: 'server', serviceId: 'demo-zip' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/demo.zip',
        sha256: sha256Of(zipBody),
        archive: 'zip',
        stripComponents: 1,
      }),
    ),
  })
  assert.equal(zipOutcome.ok, true, zipOutcome.message)
  assert.deepEqual(
    await readFile(join(serverRootOf(home), 'demo-zip', '1.0.0', 'bin', 'tool')),
    Buffer.from('from-zip'),
  )
  assert.equal(zipSub.calls.length, 0, 'zip 是内置解包，不能再起 unzip 子进程')

  // 解包后没有约定的可执行文件 → 失败、无残留。
  const otherZip = makeZip([{ name: 'other.txt', data: 'x' }])
  const otherFetcher = fakeFetch({ body: otherZip, ranges: false })
  const missing = await makeInstaller(home, { fetchImpl: otherFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'demo-missing' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/other.zip',
        sha256: sha256Of(otherZip),
        archive: 'zip',
      }),
    ),
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'install-failed')
  assert.match(missing.message, /bin\/tool/u)
  assert.equal(await exists(join(serverRootOf(home), 'demo-missing', '1.0.0')), false)
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])
})

test('内置 zip 安全：体积上限、路径穿越、symlink、坏布局都拒绝且不落位', async (t) => {
  const home = await tempHome(t)

  // 1MB 零用 deflate 挤压到很小；声明体积超过注入上限。
  const bomb = makeZip([{ name: 'bin/tool', data: Buffer.alloc(1024 * 1024) }])
  const bombFetcher = fakeFetch({ body: bomb, ranges: false })
  const bombOutcome = await makeInstaller(home, {
    fetchImpl: bombFetcher.fetchImpl,
    maxUncompressedArchiveBytes: 4096,
  }).install({
    slot: { scope: 'server', serviceId: 'zip-bomb' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/bomb.zip',
        sha256: sha256Of(bomb),
        archive: 'zip',
      }),
    ),
  })
  assert.equal(bombOutcome.ok, false)
  assert.equal(bombOutcome.code, 'install-failed')
  assert.match(bombOutcome.message, /limit|uncompressed|size/u)
  assert.equal(await exists(join(serverRootOf(home), 'zip-bomb', '1.0.0')), false)
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])

  // 路径穿越（绝对路径 / .. / 盘符 / 反斜杠）：全部拒绝，且一个字节都不写出。
  const names = ['../evil.txt', '/abs-evil.txt', 'C:/evil.txt', 'a/../../evil.txt', 'a\\..\\evil.txt']
  for (const name of names) {
    const zip = makeZip([{ name, data: 'pwned' }])
    const fetcher = fakeFetch({ body: zip, ranges: false })
    const outcome = await makeInstaller(home, { fetchImpl: fetcher.fetchImpl }).install({
      slot: { scope: 'server', serviceId: 'zip-evil' },
      root: '/ws',
      env: {},
      install: artifactSpecOf(
        candidateOf({
          url: 'https://artifacts.invalid/evil.zip',
          sha256: sha256Of(zip),
          archive: 'zip',
        }),
      ),
    })
    assert.equal(outcome.ok, false, name)
    assert.equal(outcome.code, 'install-failed', name)
    assert.match(outcome.message, /unsafe|escape/u, `${name}: ${outcome.message}`)
    assert.equal(await exists(join(serverRootOf(home), 'zip-evil', '1.0.0')), false, name)
  }
  assert.equal(await exists(join(home, 'evil.txt')), false)
  assert.equal(await exists(join(serverRootOf(home), 'evil.txt')), false)
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])

  // symbolic link 条目。
  const symlinkZip = makeZip([
    { name: 'bin/tool', data: 'real' },
    { name: 'link', data: '/etc/passwd', symlink: true },
  ])
  const symlinkFetcher = fakeFetch({ body: symlinkZip, ranges: false })
  const symlinkOutcome = await makeInstaller(home, { fetchImpl: symlinkFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'zip-symlink' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/symlink.zip',
        sha256: sha256Of(symlinkZip),
        archive: 'zip',
      }),
    ),
  })
  assert.equal(symlinkOutcome.ok, false)
  assert.match(symlinkOutcome.message, /symbolic link/u)
  assert.equal(await exists(join(serverRootOf(home), 'zip-symlink', '1.0.0')), false)

  // stripComponents 遇到多个顶层条目：不猜布局。
  const flatZip = makeZip([
    { name: 'a.txt', data: 'a' },
    { name: 'b.txt', data: 'b' },
  ])
  const flatFetcher = fakeFetch({ body: flatZip, ranges: false })
  const flatOutcome = await makeInstaller(home, { fetchImpl: flatFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'zip-flat' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/flat.zip',
        sha256: sha256Of(flatZip),
        archive: 'zip',
        stripComponents: 1,
      }),
    ),
  })
  assert.equal(flatOutcome.ok, false)
  assert.match(flatOutcome.message, /single top-level directory/u)
  assert.equal(await exists(join(serverRootOf(home), 'zip-flat', '1.0.0')), false)

  // 损坏的 zip：可读失败、无残留。
  const garbage = Buffer.from('this is definitely not a zip file')
  const garbageFetcher = fakeFetch({ body: garbage, ranges: false })
  const broken = await makeInstaller(home, { fetchImpl: garbageFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'zip-broken' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/broken.zip',
        sha256: sha256Of(garbage),
        archive: 'zip',
      }),
    ),
  })
  assert.equal(broken.ok, false)
  assert.match(broken.message, /zip/u)
  assert.equal(await exists(join(serverRootOf(home), 'zip-broken', '1.0.0')), false)
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])
})

// ─────────────────────────── runtime 槽位与回执 ───────────────────────────

test('runtime 槽位：落 runtimes/<artifactId>/<version>/、写 runtime.json、台账 scope=runtime、进度带 artifactId', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('jdk-runtime')
  const sha = sha256Of(body)
  const fetcher = fakeFetch({ body, ranges: false })
  const { install, progress } = makeInstaller(home, {
    fetchImpl: fetcher.fetchImpl,
    now: () => 1765000000000,
  })
  const outcome = await install({
    slot: { scope: 'runtime', artifactId: 'jdk' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        version: '21.0.5+11',
        url: 'https://artifacts.invalid/jdk.tar.gz',
        sha256: sha,
        license: 'GPL-2.0 WITH Classpath-exception-2.0',
      }),
      'jdk',
    ),
  })
  assert.equal(outcome.ok, true, outcome.message)
  const versionDir = join(runtimeRootOf(home), 'jdk', '21.0.5+11')
  assert.equal(outcome.path, versionDir)
  assert.deepEqual(await readFile(join(versionDir, 'bin', 'tool')), body)
  assert.equal(await exists(join(serverRootOf(home), 'jdk')), false, 'runtime 槽位不能落进 language-servers')
  const receipt = JSON.parse(await readFile(join(versionDir, 'runtime.json'), 'utf8'))
  assert.deepEqual(receipt, {
    artifactId: 'jdk',
    version: '21.0.5+11',
    source: 'https://artifacts.invalid/jdk.tar.gz',
    sha256: sha,
    at: 1765000000000,
    license: 'GPL-2.0 WITH Classpath-exception-2.0',
  })
  const registry = await registryOf(home)
  assert.equal(registry.entries.length, 1)
  const { at, ...entry } = registry.entries[0]
  assert.equal(at, 1765000000000)
  assert.deepEqual(entry, {
    scope: 'runtime',
    ownerId: 'jdk',
    version: '21.0.5+11',
    source: 'https://artifacts.invalid/jdk.tar.gz',
    sha256: sha,
    ok: true,
  })
  assert.ok(progress.some((value) => value.artifactId === 'jdk'), 'runtime 进度要标出产物 id')

  // 没写 license 的 pin 不编造：回执里直接没有该字段。
  const bare = await install({
    slot: { scope: 'runtime', artifactId: 'bare' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ sha256: sha }), 'bare'),
  })
  assert.equal(bare.ok, true, bare.message)
  const bareReceipt = JSON.parse(
    await readFile(join(runtimeRootOf(home), 'bare', '1.0.0', 'runtime.json'), 'utf8'),
  )
  assert.equal('license' in bareReceipt, false)

  // runtime + package 计划：回执记录 manager/package，共用台账去重键。
  const pkgHome = await tempHome(t)
  const npm = fakeNpm({ version: '5.9.3', package: 'typescript' })
  const pkgOutcome = await makeInstaller(pkgHome, {
    subprocess: npm,
    now: () => 42,
  }).install({
    slot: { scope: 'runtime', artifactId: 'typescript' },
    root: '/ws',
    env: {},
    install: packageSpecOf({
      package: 'typescript',
      version: '5.9.3',
      metadata: { bin: 'tsc', license: 'Apache-2.0' },
    }),
  })
  assert.equal(pkgOutcome.ok, true, pkgOutcome.message)
  const pkgReceipt = JSON.parse(
    await readFile(join(runtimeRootOf(pkgHome), 'typescript', '5.9.3', 'runtime.json'), 'utf8'),
  )
  assert.deepEqual(pkgReceipt, {
    artifactId: 'typescript',
    version: '5.9.3',
    source: 'manager',
    at: 42,
    manager: 'npm',
    package: 'typescript',
    license: 'Apache-2.0',
  })
  const pkgRegistry = await registryOf(pkgHome)
  assert.equal(pkgRegistry.entries.length, 1)
  assert.equal(pkgRegistry.entries[0].scope, 'runtime')
  assert.equal(pkgRegistry.entries[0].ownerId, 'typescript')
})

test('runtime 锁在 runtimes/locks/：别人的锁挡住同一产物且不下载；失败不写回执', async (t) => {
  const home = await tempHome(t)
  const lockPath = join(runtimeRootOf(home), 'locks', 'jdk.lock')
  await mkdir(join(runtimeRootOf(home), 'locks'), { recursive: true })
  await writeFile(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }))
  const body = Buffer.from('jdk')
  const fetcher = fakeFetch({ body, ranges: false })
  const { install } = makeInstaller(home, {
    fetchImpl: fetcher.fetchImpl,
    lockTimeoutMs: 80,
    lockPollMs: 10,
  })
  const blocked = await install({
    slot: { scope: 'runtime', artifactId: 'jdk' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ sha256: sha256Of(body) }), 'jdk'),
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'install-failed')
  assert.match(blocked.message, /timed out/u)
  assert.match(blocked.message, /jdk/u)
  assert.equal(fetcher.requests.length, 0, '拿不到锁就不能开始下载')
  assert.equal(await exists(lockPath), true, '别人的锁不能被超时的一方删掉')
  assert.equal(await exists(join(serverRootOf(home), 'locks', 'jdk.lock')), false)

  // 哈希不符：runtime 不留回执、不落位、临时目录清空。
  const bad = await makeInstaller(home, {
    fetchImpl: fetcher.fetchImpl,
    now: () => 1,
  }).install({
    slot: { scope: 'runtime', artifactId: 'other' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ sha256: 'd'.repeat(64) }), 'other'),
  })
  assert.equal(bad.ok, false)
  assert.equal(await exists(join(runtimeRootOf(home), 'other', '1.0.0')), false)
  assert.deepEqual(await readdir(join(runtimeRootOf(home), '.tmp')).catch(() => []), [])
  const registry = await registryOf(home)
  const recorded = registry.entries.find((entry) => entry.ownerId === 'other')
  assert.equal(recorded.scope, 'runtime')
  assert.equal(recorded.ok, false)
  assert.equal(recorded.sha256, undefined)
})

// ─────────────────────────── 并发、锁与隔离 ───────────────────────────

test('同进程并发同一槽位：只下载一次、两个都拿到同一结果；不同槽位互不干扰', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.alloc(64 * 1024, 3)
  const slowUrl = 'https://artifacts.invalid/demo/slow-tool'
  const fetcher = fakeFetch({ routes: { [slowUrl]: { body, ranges: true, slowMs: 1 } } })
  const { install } = makeInstaller(home, { fetchImpl: fetcher.fetchImpl })
  const installSpec = artifactSpecOf(candidateOf({ url: slowUrl, sha256: sha256Of(body) }))
  const [first, second] = await Promise.all([
    install({ slot: { scope: 'server', serviceId: 'demo' }, root: '/ws-a', env: {}, install: installSpec }),
    install({ slot: { scope: 'server', serviceId: 'demo' }, root: '/ws-b', env: {}, install: installSpec }),
  ])
  assert.equal(first.ok, true, first.message)
  assert.equal(second.ok, true, second.message)
  assert.equal(first.path, second.path)
  const probes = fetcher.requests.filter((request) => request.range === 'bytes=0-0')
  assert.equal(probes.length, 1, '同一槽位的第二个请求必须等第一个，不重复下载')
  assert.deepEqual(await readFile(join(serverRootOf(home), 'demo', '1.0.0', 'bin', 'tool')), body)
  assert.equal((await registryOf(home)).entries.length, 1)

  // 不同槽位/产物各自落位、互不覆盖。
  const files = {
    alpha: Buffer.from('alpha-tool'),
    beta: Buffer.from('beta-tool'),
    runtime: Buffer.from('runtime-tool'),
  }
  const routes = {
    'https://artifacts.invalid/alpha': { body: files.alpha, ranges: false },
    'https://artifacts.invalid/beta': { body: files.beta, ranges: false },
    'https://artifacts.invalid/jdk': { body: files.runtime, ranges: false },
  }
  const isoFetcher = fakeFetch({ routes })
  const iso = makeInstaller(home, { fetchImpl: isoFetcher.fetchImpl })
  const alphaPending = iso.install({
    slot: { scope: 'server', serviceId: 'alpha' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/alpha',
        sha256: sha256Of(files.alpha),
      }),
      'alpha',
    ),
  })
  const betaPending = iso.install({
    slot: { scope: 'server', serviceId: 'beta' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/beta',
        sha256: sha256Of(files.beta),
      }),
      'beta',
    ),
  })
  const jdkPending = iso.install({
    slot: { scope: 'runtime', artifactId: 'jdk' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(
      candidateOf({
        url: 'https://artifacts.invalid/jdk',
        sha256: sha256Of(files.runtime),
      }),
      'jdk',
    ),
  })
  const [alpha, beta, jdk] = await Promise.all([alphaPending, betaPending, jdkPending])
  assert.equal(alpha.ok, true, alpha.message)
  assert.equal(beta.ok, true, beta.message)
  assert.equal(jdk.ok, true, jdk.message)
  assert.deepEqual(await readFile(join(serverRootOf(home), 'alpha', '1.0.0', 'bin', 'tool')), files.alpha)
  assert.deepEqual(await readFile(join(serverRootOf(home), 'beta', '1.0.0', 'bin', 'tool')), files.beta)
  assert.deepEqual(await readFile(join(runtimeRootOf(home), 'jdk', '1.0.0', 'bin', 'tool')), files.runtime)
  assert.equal(await exists(join(serverRootOf(home), 'jdk')), false)
  assert.equal(await exists(join(runtimeRootOf(home), 'alpha')), false)
  const registry = await registryOf(home)
  assert.deepEqual(
    registry.entries.map(({ scope, ownerId }) => ({ scope, ownerId })).sort((a, b) => `${a.ownerId}`.localeCompare(b.ownerId)),
    [
      { scope: 'server', ownerId: 'alpha' },
      { scope: 'server', ownerId: 'beta' },
      { scope: 'server', ownerId: 'demo' },
      { scope: 'runtime', ownerId: 'jdk' },
    ],
  )
})

test('跨进程锁：等锁超时可读、stale 锁被接管并留痕；共享安装的等待者可单独取消', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('locked-tool')
  const sha = sha256Of(body)
  const url = 'https://artifacts.invalid/demo/locked'
  const fetcher = fakeFetch({ body, ranges: false })

  // 新鲜锁挡住 → 超时且不下载、不删别人的锁。
  const lockPath = join(serverRootOf(home), 'locks', 'demo.lock')
  await mkdir(join(serverRootOf(home), 'locks'), { recursive: true })
  await writeFile(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }))
  const { install } = makeInstaller(home, {
    fetchImpl: fetcher.fetchImpl,
    lockTimeoutMs: 80,
    lockPollMs: 10,
  })
  const timedOut = await install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url, sha256: sha })),
  })
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.code, 'install-failed')
  assert.match(timedOut.message, /timed out/u)
  assert.match(timedOut.message, /demo/u)
  assert.equal(fetcher.requests.length, 0)
  assert.equal(await exists(lockPath), true)

  // 超过 30 分钟的残留锁 → 接管、装成功，并留下接管日志。
  await writeFile(lockPath, JSON.stringify({ pid: 4242, startedAt: Date.now() - 31 * 60 * 1000 }))
  const stale = makeInstaller(home, { fetchImpl: fetcher.fetchImpl, lockTimeoutMs: 5000 })
  const takeover = await stale.install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url, sha256: sha })),
  })
  assert.equal(takeover.ok, true, takeover.message)
  assert.ok(
    stale.warn.some((line) => /taking over the stale demo install lock/u.test(line)),
    `接管必须留痕：${JSON.stringify(stale.warn)}`,
  )
  assert.equal(await exists(lockPath), false, '装完必须释放锁')

  // 共享安装：第二个请求取消自己的等待，不取消第一个。
  const sharedHome = await tempHome(t)
  const slowBody = Buffer.alloc(64 * 1024, 9)
  const slowUrl = 'https://artifacts.invalid/shared/slow'
  const slowFetcher = fakeFetch({ routes: { [slowUrl]: { body: slowBody, ranges: false, slowMs: 2 } } })
  const shared = makeInstaller(sharedHome, { fetchImpl: slowFetcher.fetchImpl })
  const request = {
    slot: { scope: 'server', serviceId: 'shared' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url: slowUrl, sha256: sha256Of(slowBody) })),
  }
  const firstPending = shared.install(request)
  while (slowFetcher.requests.length === 0) await sleep(1)
  const secondController = new AbortController()
  const secondPending = shared.install({ ...request, signal: secondController.signal })
  await sleep(2)
  secondController.abort()
  const secondOutcome = await secondPending
  assert.equal(secondOutcome.cancelled, true, '等待中的第二个请求应可单独取消')
  const firstOutcome = await firstPending
  assert.equal(firstOutcome.ok, true, firstOutcome.message)
})

// ─────────────────────────── 非法路径与无候选 ───────────────────────────

test('非法槽位 / 版本 / 可执行路径 / 坏计划 / 候选错误都返回可读失败（不抛、不下载、不落位）', async (t) => {
  const home = await tempHome(t)
  const fetcher = fakeFetch({ body: Buffer.from('artifact payload'), ranges: false })
  const { install, installer } = makeInstaller(home, { fetchImpl: fetcher.fetchImpl })
  const goodCandidate = candidateOf()

  const badId = await install({
    slot: { scope: 'server', serviceId: '../escape' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(goodCandidate),
  })
  assert.equal(badId.ok, false)
  assert.equal(badId.code, 'install-failed')
  assert.match(badId.message, /directory name/u)

  const badRuntimeId = await install({
    slot: { scope: 'runtime', artifactId: '..\\escape' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(goodCandidate),
  })
  assert.equal(badRuntimeId.ok, false)
  assert.match(badRuntimeId.message, /directory name/u)

  const badVersion = await install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ version: '../1.0.0' })),
  })
  assert.equal(badVersion.ok, false)
  assert.match(badVersion.message, /directory name/u)

  const badExecutable = await install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ executable: '../../escape' })),
  })
  assert.equal(badExecutable.ok, false)
  assert.match(badExecutable.message, /relative path/u)

  const badPlan = await install({
    slot: { scope: 'server', serviceId: 'demo' },
    root: '/ws',
    env: {},
    install: { kind: 'artifact', metadata: { candidates: 'nope' } },
  })
  assert.equal(badPlan.ok, false)
  assert.equal(badPlan.code, 'install-failed')
  assert.match(badPlan.message, /function or an array/u)

  const probeThrows = await install({
    slot: { scope: 'server', serviceId: 'demo-throws' },
    root: '/ws',
    env: {},
    install: {
      kind: 'artifact',
      metadata: {
        candidates: async () => {
          throw new Error('candidate probe exploded')
        },
      },
    },
  })
  assert.equal(probeThrows.ok, false)
  assert.equal(probeThrows.code, 'install-failed')
  assert.match(probeThrows.message, /could not resolve the artifact install candidates: candidate probe exploded/u)

  const nonArray = await install({
    slot: { scope: 'server', serviceId: 'demo-non-array' },
    root: '/ws',
    env: {},
    install: { kind: 'artifact', metadata: { candidates: async () => 'not-an-array' } },
  })
  assert.equal(nonArray.ok, false)
  assert.match(nonArray.message, /must be an array/u)

  const skipped = await install({
    slot: { scope: 'server', serviceId: 'demo-skipped' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ requires: 'needs JDK 21+, found 17' })),
  })
  assert.equal(skipped.ok, false)
  assert.equal(skipped.code, 'not-installed')
  assert.equal(skipped.message, 'needs JDK 21+, found 17')

  const empty = await install({
    slot: { scope: 'server', serviceId: 'demo-empty' },
    root: '/ws',
    env: {},
    install: { kind: 'artifact', metadata: { verification: 'sha256', candidates: [] } },
  })
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'not-installed')
  assert.match(empty.message, /demo-empty/u)

  const malformedSlot = await installer.install({
    slot: { scope: 'bogus' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(goodCandidate),
  })
  assert.equal(malformedSlot.ok, false)
  assert.equal(malformedSlot.code, 'install-failed')
  assert.match(malformedSlot.message, /slot is malformed/u)

  assert.equal(fetcher.requests.length, 0, '非法输入一个字节都不该下载')
  assert.equal(await exists(join(home, '.dsh', 'escape')), false)
  assert.equal(await exists(join(serverRootOf(home), 'demo', '1.0.0')), false)
  assert.equal(await exists(join(serverRootOf(home), 'escape')), false)
  assert.equal(await exists(registryPathOf(home)), false, '没有可记录版本时不该写台账')
  assert.deepEqual(await readdir(join(serverRootOf(home), '.tmp')).catch(() => []), [])
})

// ─────────────────────────── 数据根、台账与回执细节 ───────────────────────────

test('数据根：默认 <home>/.dsh/dshIDE；DSH_IDE_HOME（deps.env / request.env）覆盖，不写旧 devtools', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('root-demo')
  const sha = sha256Of(body)
  assert.equal(managedArtifactIdeHomeOf(home, {}), join(home, '.dsh', 'dshIDE'))
  assert.equal(
    managedArtifactIdeHomeOf(home, { DSH_IDE_HOME: '  /tmp/custom-ide  ' }),
    '/tmp/custom-ide',
    'DSH_IDE_HOME trim 后非空即原样使用',
  )

  const baseFetcher = fakeFetch({ body, ranges: false })
  const defaultInstall = await makeInstaller(home, { fetchImpl: baseFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'default-root' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ sha256: sha })),
  })
  assert.equal(defaultInstall.ok, true, defaultInstall.message)
  assert.ok(defaultInstall.path.startsWith(serverRootOf(home)), defaultInstall.path)
  assert.equal(await exists(join(home, '.dsh', 'devtools')), false, '绝不创建旧 ~/.dsh/devtools')

  // deps.env 覆盖。
  const depsHome = await tempHome(t)
  const customDeps = join(depsHome, 'custom-deps-ide')
  const depsFetcher = fakeFetch({ body, ranges: false })
  const depsOutcome = await makeInstaller(depsHome, {
    fetchImpl: depsFetcher.fetchImpl,
    env: { DSH_IDE_HOME: customDeps },
  }).install({
    slot: { scope: 'server', serviceId: 'deps-root' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ sha256: sha })),
  })
  assert.equal(depsOutcome.ok, true, depsOutcome.message)
  assert.ok(depsOutcome.path.startsWith(join(customDeps, 'language-servers')), depsOutcome.path)
  assert.equal(await exists(join(depsHome, '.dsh', 'dshIDE')), false)
  assert.equal(await exists(join(depsHome, '.dsh', 'devtools')), false)

  // request.env 覆盖（安装器未注入 env）。
  const reqHome = await tempHome(t)
  const customReq = join(reqHome, 'custom-request-ide')
  const reqFetcher = fakeFetch({ body, ranges: false })
  const reqOutcome = await makeInstaller(reqHome, { fetchImpl: reqFetcher.fetchImpl }).install({
    slot: { scope: 'runtime', artifactId: 'req-root' },
    root: '/ws',
    env: { DSH_IDE_HOME: customReq },
    install: artifactSpecOf(candidateOf({ sha256: sha }), 'req-root'),
  })
  assert.equal(reqOutcome.ok, true, reqOutcome.message)
  assert.ok(reqOutcome.path.startsWith(join(customReq, 'runtimes')), reqOutcome.path)
  assert.equal(await exists(join(reqHome, '.dsh', 'dshIDE')), false)
  assert.equal(await exists(join(customReq, 'registry.json')), true)
  assert.equal(await exists(join(reqHome, '.dsh', 'devtools')), false)
})

test('registry：同 key 去重、只留最近 10 条、旧台账只读兼容、坏台账留痕后继续', async (t) => {
  const home = await tempHome(t)
  const body = Buffer.from('registry-tool')
  const sha = sha256Of(body)
  const fetcher = fakeFetch({ body, ranges: false })
  const url = 'https://artifacts.invalid/registry/tool'

  // 先失败、后成功（同 key）：旧失败记录被成功顶掉，只留一条。
  const failed = await makeInstaller(home, { fetchImpl: fetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'record' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url, sha256: 'a'.repeat(64) })),
  })
  assert.equal(failed.ok, false)
  assert.equal((await registryOf(home)).entries.length, 1)
  assert.equal((await registryOf(home)).entries[0].ok, false)

  const succeeded = await makeInstaller(home, { fetchImpl: fetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'record' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url, sha256: sha })),
  })
  assert.equal(succeeded.ok, true, succeeded.message)
  const deduped = await registryOf(home)
  assert.equal(deduped.entries.length, 1, '同 (scope, ownerId, version) 只有一条')
  assert.equal(deduped.entries[0].ok, true)
  assert.equal(deduped.entries[0].sha256, sha)

  // 只留最近 10 条。
  const limitHome = await tempHome(t)
  const limitFetcher = fakeFetch({ body, ranges: false })
  for (let index = 0; index < 12; index += 1) {
    const version = `1.0.${String(index)}`
    const outcome = await makeInstaller(limitHome, { fetchImpl: limitFetcher.fetchImpl }).install({
      slot: { scope: 'server', serviceId: 'many' },
      root: '/ws',
      env: {},
      install: artifactSpecOf(candidateOf({ version, url, sha256: sha })),
    })
    assert.equal(outcome.ok, true, outcome.message)
  }
  const limited = await registryOf(limitHome)
  assert.equal(limited.entries.length, MANAGED_ARTIFACT_INSTALL_REGISTRY_LIMIT)
  assert.deepEqual(
    limited.entries.map((entry) => entry.version),
    Array.from({ length: 10 }, (_, index) => `1.0.${String(index + 2)}`),
  )

  // 旧台账只读兼容：新文件不存在时读 language-servers/registry.json，下一次写只落新文件。
  const legacyHome = await tempHome(t)
  await mkdir(serverRootOf(legacyHome), { recursive: true })
  await writeFile(
    join(serverRootOf(legacyHome), 'registry.json'),
    `${JSON.stringify({
      entries: [
        { serviceId: 'old-service', version: '0.9.0', source: 'old-source', at: 11, ok: true },
      ],
    })}\n`,
  )
  const legacyRead = await readManagedArtifactRegistry(ideHomeOf(legacyHome), SILENT_LOG)
  assert.deepEqual(legacyRead, [
    {
      scope: 'server',
      ownerId: 'old-service',
      version: '0.9.0',
      source: 'old-source',
      at: 11,
      ok: true,
    },
  ])
  const freshFetcher = fakeFetch({ body, ranges: false })
  const fresh = await makeInstaller(legacyHome, { fetchImpl: freshFetcher.fetchImpl }).install({
    slot: { scope: 'server', serviceId: 'fresh' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url, sha256: sha })),
  })
  assert.equal(fresh.ok, true, fresh.message)
  assert.equal(await exists(registryPathOf(legacyHome)), true, '写永远只写新台账')
  assert.equal(await exists(join(serverRootOf(legacyHome), 'registry.json')), true, '旧文件不删')
  const combined = await registryOf(legacyHome)
  assert.deepEqual(
    combined.entries.map((entry) => `${entry.scope}:${entry.ownerId}:${entry.version}`),
    ['server:old-service:0.9.0', 'server:fresh:1.0.0'],
  )

  // 新台账损坏：留痕后按空台账继续，安装本身不改判。
  const corruptHome = await tempHome(t)
  await mkdir(ideHomeOf(corruptHome), { recursive: true })
  await writeFile(registryPathOf(corruptHome), 'not json at all')
  const corruptFetcher = fakeFetch({ body, ranges: false })
  const corrupt = makeInstaller(corruptHome, { fetchImpl: corruptFetcher.fetchImpl })
  const recovered = await corrupt.install({
    slot: { scope: 'server', serviceId: 'recovered' },
    root: '/ws',
    env: {},
    install: artifactSpecOf(candidateOf({ url, sha256: sha })),
  })
  assert.equal(recovered.ok, true, recovered.message)
  assert.ok(corrupt.warn.some((line) => /not valid JSON/u.test(line)))
  const rewritten = await registryOf(corruptHome)
  assert.equal(rewritten.entries.length, 1)
  assert.equal(rewritten.entries[0].ownerId, 'recovered')
})
