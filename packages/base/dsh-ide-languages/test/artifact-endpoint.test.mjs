/**
 * W8：受管语言服务器产物 HTTP 端点测试（核心方法 + 真实 node:http 路由）。
 *
 * 全部使用 fake platform / fake installer / 可控时钟与 id；不触碰真实 home、
 * 网络或安装（仅本机回环 HTTP 服务器用于路由/围栏测试）。
 *
 * 覆盖：
 * - GET artifacts：多 provider 注册顺序、installed / missing / discover / unknown /
 *   inspect 抛错、provider 的 artifacts() 优先与 resolveServer() 回退、上下文内容
 *   （settingsOf(providerId, root)）、不缓存、providerId 过滤、root 默认 / 白名单 /
 *   非法 400 / 403、平台异常、非 language-server 被过滤；
 * - 状态叠加：running → installing、failed（fact 不 present → failed；fact present →
 *   installed）、succeeded / cancelled 以 fact 为准、按 root 隔离 job；
 * - install：server/runtime slot、请求参数透传、进度 clamp 与不可变更新、成功 /
 *   失败 / 取消 / 安装器抛错与 reject、onInstalled（成功时调用、异常只记日志）、
 *   重复 running 返回同一 job、校验拒绝（discover / 缺 install / 未知 / 角色 / root）、
 *   每 key 保留最近 1 个、最多 50 个 job；
 * - cancel：running 触发 abort、未知 404、参数 400、结束后幂等、未 settle 保持 running；
 * - 路由：3 条 exact 路由、disposer 幂等卸载、GET/POST 围栏（Host / Origin / 跨站 /
 *   方法 / content-type / 坏 JSON / 非对象 / 过大 body）、错误码与响应不含 status。
 */
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const {
  ArtifactEndpoint,
  registerArtifactRoutes,
  LANGUAGE_ARTIFACTS_ROUTE,
  LANGUAGE_ARTIFACT_INSTALL_ROUTE,
  LANGUAGE_ARTIFACT_CANCEL_ROUTE,
  MAX_ARTIFACT_JOBS,
} = await import(`${libBase}host/artifact-endpoint.js`)
const { MAX_LANGUAGE_ENDPOINT_BODY_BYTES } = await import(`${libBase}host/remote.js`)

const ROOT_A = '/ws/alpha'
const ROOT_B = '/ws/beta'
const ROOT_C = '/ws/gamma'
const ROOT_DEFAULT = '/ws/default'

// ─────────────────────────────── 测试替身 ───────────────────────────────

function makeDescriptor({ id, role = 'language-server', languages = ['java'], ...rest }) {
  return {
    id,
    role,
    name: id,
    scope: 'language',
    ...(languages === null ? {} : { languages }),
    ...rest,
  }
}

function makeProvider({
  id,
  role = 'language-server',
  languages = ['java'],
  artifacts,
  resolveServer,
  methods = {},
}) {
  const descriptor = makeDescriptor({ id, role, languages })
  const implementation = { ...descriptor, ...methods }
  if (artifacts !== undefined) implementation.artifacts = artifacts
  if (resolveServer !== undefined) implementation.resolveServer = resolveServer
  return { descriptor, implementation }
}

function makeDirectProvider({ id, role = 'language-server', languages = ['java'], ...methods }) {
  return { ...makeDescriptor({ id, role, languages }), ...methods }
}

function managedInstall(id, extra = {}) {
  return { kind: 'artifact', label: `${id} installer`, ...extra }
}

function makeArtifact({ id, role = 'server', label, auto, inspect, requiredForStartup }) {
  const artifact = {
    id,
    role,
    label: label ?? `${id} label`,
    auto: auto ?? { kind: 'managed', install: managedInstall(id) },
  }
  if (requiredForStartup !== undefined) artifact.requiredForStartup = requiredForStartup
  if (inspect !== undefined) artifact.inspect = inspect
  return artifact
}

function makePlatform({ providers = [], settings = {}, settingsOf } = {}) {
  const calls = { settingsOf: [], provider: [] }
  const platform = {
    providersList: providers,
    calls,
    providers() {
      return providers
    },
    provider(id) {
      calls.provider.push(id)
      return providers.find((view) => (view.descriptor ?? view).id === id)
    },
  }
  if (settingsOf !== undefined) {
    platform.settingsOf = settingsOf
  } else {
    platform.settingsOf = (providerId, root) => {
      calls.settingsOf.push({ providerId, root })
      return { value: settings[providerId]?.[root] ?? {} }
    }
  }
  return platform
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeInstaller() {
  const calls = []
  const deferreds = []
  return {
    calls,
    deferreds,
    install(request) {
      calls.push(request)
      const deferred = createDeferred()
      deferreds.push(deferred)
      return deferred.promise
    },
  }
}

function makeClock(start = 1000, step = 10) {
  let current = start
  return () => {
    current += step
    return current
  }
}

function makeIdAllocator(prefix = 'job') {
  let next = 0
  const createId = () => {
    next += 1
    return `${prefix}-${next}`
  }
  createId.count = () => next
  return createId
}

async function flush(times = 4) {
  for (let i = 0; i < times; i += 1) await Promise.resolve()
  await new Promise((resolveImmediate) => setImmediate(resolveImmediate))
}

async function viewOf(endpoint, { providerId, artifactId, root }) {
  const result = await endpoint.listArtifacts({ root })
  assert.equal(result.ok, true)
  const view = result.artifacts.find(
    (item) => item.providerId === providerId && item.artifactId === artifactId,
  )
  assert.ok(view, `artifact view ${providerId}/${artifactId} should exist`)
  return view
}

function startArtifactServer(t, endpoint) {
  const webServer = {
    host: '127.0.0.1',
    routes: new Map(),
    register(route) {
      this.routes.set(route.path, route)
      return () => {
        this.routes.delete(route.path)
      }
    },
  }
  const disposeRoutes = registerArtifactRoutes(webServer, endpoint)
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
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())))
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

function statusWithHost(url, options, body) {
  return new Promise((resolveStatus, rejectRequest) => {
    const request = httpRequest(url, options, (response) => {
      response.resume()
      response.on('end', () => resolveStatus(response.statusCode))
    })
    request.on('error', rejectRequest)
    request.end(body)
  })
}

// ─────────────────────────────── 导出 ───────────────────────────────

test('导出：路由常量、端点类与注册函数齐全', () => {
  assert.equal(LANGUAGE_ARTIFACTS_ROUTE, '/devtools-languages/artifacts')
  assert.equal(LANGUAGE_ARTIFACT_INSTALL_ROUTE, '/devtools-languages/artifacts/install')
  assert.equal(LANGUAGE_ARTIFACT_CANCEL_ROUTE, '/devtools-languages/artifacts/cancel')
  assert.equal(MAX_ARTIFACT_JOBS, 50)
  assert.equal(typeof ArtifactEndpoint, 'function')
  assert.equal(typeof registerArtifactRoutes, 'function')
  const endpoint = new ArtifactEndpoint()
  assert.equal(typeof endpoint.listArtifacts, 'function')
  assert.equal(typeof endpoint.installArtifact, 'function')
  assert.equal(typeof endpoint.cancelArtifact, 'function')
})

// ─────────────────────────────── GET artifacts ───────────────────────────────

test('GET artifacts：注册顺序、多种探测结果、artifacts 优先 / resolveServer 回退、上下文与设置、不缓存', async () => {
  const javaInspectCalls = []
  const javaResolveCalls = []
  const javaInstall = managedInstall('jdtls', {
    url: 'https://example.test/jdtls.tgz',
    sha256: 'a'.repeat(64),
  })
  const javaDeclared = [
    makeArtifact({
      id: 'jdtls',
      role: 'server',
      label: 'JDT Language Server',
      auto: { kind: 'managed', install: javaInstall },
      requiredForStartup: true,
      inspect: async (ctx) => {
        javaInspectCalls.push(ctx)
        return { present: true, version: '1.40.0', path: '/ide/jdtls/1.40.0' }
      },
    }),
    makeArtifact({
      id: 'jre',
      role: 'runtime',
      auto: { kind: 'managed', install: managedInstall('jre') },
      inspect: async () => ({ present: false, reason: 'not downloaded' }),
    }),
    makeArtifact({
      id: 'jdk',
      role: 'runtime',
      label: 'System JDK',
      auto: { kind: 'discover', reason: 'using system JDK' },
      requiredForStartup: false,
      inspect: async () => ({ present: true, version: '21', path: '/usr/lib/jvm/21' }),
    }),
    makeArtifact({
      id: 'throws',
      role: 'server',
      auto: { kind: 'managed', install: managedInstall('throws') },
      inspect: async () => {
        throw new Error('probe exploded')
      },
    }),
    makeArtifact({
      id: 'no-inspect',
      role: 'server',
      auto: { kind: 'managed', install: managedInstall('no-inspect') },
    }),
    makeArtifact({
      id: 'bad-inspect',
      role: 'server',
      auto: { kind: 'managed', install: managedInstall('bad-inspect') },
      inspect: async () => ({ present: 'yes' }),
    }),
    null,
    { id: 'missing-role', auto: { kind: 'discover', reason: 'x' } },
  ]
  let javaArtifactsCalls = 0
  const javaProvider = makeProvider({
    id: 'java#jdtls',
    languages: ['java'],
    artifacts: async (context) => {
      expectContextShape(context)
      javaArtifactsCalls += 1
      return javaDeclared
    },
    resolveServer: async () => {
      javaResolveCalls.push(true)
      throw new Error('resolveServer must not be called when artifacts() exists')
    },
  })

  const pyResolveContexts = []
  const pyProvider = makeProvider({
    id: 'python#pyright',
    languages: ['python'],
    resolveServer: async (context) => {
      pyResolveContexts.push(context)
      return {
        command: 'pyright-langserver',
        artifacts: [
          makeArtifact({
            id: 'pyright',
            role: 'server',
            auto: { kind: 'managed', install: managedInstall('pyright') },
            inspect: async () => ({ present: true, version: '1.1.0' }),
          }),
          makeArtifact({
            id: 'node',
            role: 'runtime',
            auto: { kind: 'managed', install: managedInstall('node') },
            inspect: async () => ({ present: false }),
          }),
        ],
      }
    },
  })

  const kotlinContexts = []
  const kotlinProvider = makeDirectProvider({
    id: 'kotlin#kls',
    languages: ['kotlin'],
    artifacts: async (context) => {
      kotlinContexts.push(context)
      return [
        makeArtifact({
          id: 'kotlin-ls',
          role: 'server',
          auto: { kind: 'managed', install: managedInstall('kotlin-ls') },
          inspect: async () => ({ present: true }),
        }),
      ]
    },
  })

  let swiftResolveCalls = 0
  const swiftProvider = makeProvider({
    id: 'swift#sourcekit',
    languages: ['swift'],
    artifacts: async () => {
      throw new Error('broken provider')
    },
    resolveServer: async () => {
      swiftResolveCalls += 1
      return undefined
    },
  })

  const goContexts = []
  const goProvider = makeProvider({
    id: 'go#gopls',
    languages: ['go'],
    resolveServer: async (context) => {
      goContexts.push(context)
      return undefined
    },
  })

  const rustProvider = makeProvider({
    id: 'rust#analyzer',
    languages: ['rust'],
    resolveServer: async () => {
      throw new Error('server resolution failed')
    },
  })

  let formatterArtifactsCalls = 0
  const formatterProvider = makeProvider({
    id: 'ts#formatter',
    role: 'formatter',
    languages: ['typescript'],
    artifacts: async () => {
      formatterArtifactsCalls += 1
      return [makeArtifact({ id: 'should-not-show' })]
    },
  })

  const providers = [
    javaProvider,
    pyProvider,
    kotlinProvider,
    swiftProvider,
    goProvider,
    rustProvider,
    formatterProvider,
  ]
  const settings = {
    'java#jdtls': { [ROOT_DEFAULT]: { javaHome: '/opt/java', trace: true } },
    'python#pyright': { [ROOT_DEFAULT]: { stubPath: 'typings' } },
  }
  const settingsOfCalls = []
  const platform = makePlatform({
    providers,
    settingsOf: (providerId, root) => {
      settingsOfCalls.push({ providerId, root })
      if (providerId === 'swift#sourcekit') throw new Error('settings boom')
      return { value: settings[providerId]?.[root] ?? {} }
    },
  })

  const endpoint = new ArtifactEndpoint({
    platform,
    defaultRoot: ROOT_DEFAULT,
    // 默认 root 不应再走白名单校验。
    allowedRoots: () => [],
  })
  const result = await endpoint.listArtifacts()
  assert.equal(result.ok, true)
  assert.equal(Object.hasOwn(result, 'status'), false)
  assert.deepEqual(
    result.artifacts.map((view) => `${view.providerId}/${view.artifactId}`),
    [
      'java#jdtls/jdtls',
      'java#jdtls/jre',
      'java#jdtls/jdk',
      'java#jdtls/throws',
      'java#jdtls/no-inspect',
      'java#jdtls/bad-inspect',
      'python#pyright/pyright',
      'python#pyright/node',
      'kotlin#kls/kotlin-ls',
    ],
  )
  assert.equal(formatterArtifactsCalls, 0)
  assert.equal(javaResolveCalls.length, 0)
  assert.equal(swiftResolveCalls, 0)
  assert.equal(javaArtifactsCalls, 1)

  const byKey = new Map(result.artifacts.map((view) => [`${view.providerId}/${view.artifactId}`, view]))
  const installedView = byKey.get('java#jdtls/jdtls')
  assert.deepEqual(installedView, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    role: 'server',
    label: 'JDT Language Server',
    requiredForStartup: true,
    autoKind: 'managed',
    state: 'installed',
    installed: true,
    installable: true,
    fact: { present: true, version: '1.40.0', path: '/ide/jdtls/1.40.0' },
  })
  assert.equal(Object.hasOwn(installedView, 'job'), false)
  assert.equal(Object.hasOwn(installedView, 'autoReason'), false)

  const missingView = byKey.get('java#jdtls/jre')
  assert.deepEqual(missingView, {
    providerId: 'java#jdtls',
    artifactId: 'jre',
    role: 'runtime',
    label: 'jre label',
    autoKind: 'managed',
    state: 'missing',
    installed: false,
    installable: true,
    fact: { present: false, reason: 'not downloaded' },
  })
  assert.equal(Object.hasOwn(missingView, 'requiredForStartup'), false)

  const discoverView = byKey.get('java#jdtls/jdk')
  assert.deepEqual(discoverView, {
    providerId: 'java#jdtls',
    artifactId: 'jdk',
    role: 'runtime',
    label: 'System JDK',
    requiredForStartup: false,
    autoKind: 'discover',
    autoReason: 'using system JDK',
    state: 'installed',
    installed: true,
    installable: false,
    fact: { present: true, version: '21', path: '/usr/lib/jvm/21' },
  })

  assert.deepEqual(byKey.get('java#jdtls/throws'), {
    providerId: 'java#jdtls',
    artifactId: 'throws',
    role: 'server',
    label: 'throws label',
    autoKind: 'managed',
    state: 'unknown',
    installed: false,
    installable: true,
    fact: { present: false, reason: 'probe exploded' },
  })
  const noInspectView = byKey.get('java#jdtls/no-inspect')
  assert.equal(noInspectView.state, 'unknown')
  assert.equal(noInspectView.installed, false)
  assert.equal(noInspectView.installable, true)
  assert.equal(Object.hasOwn(noInspectView, 'fact'), false)
  const badInspectView = byKey.get('java#jdtls/bad-inspect')
  assert.equal(badInspectView.state, 'unknown')
  assert.equal(Object.hasOwn(badInspectView, 'fact'), false)

  assert.equal(byKey.get('python#pyright/pyright').state, 'installed')
  assert.equal(byKey.get('python#pyright/node').state, 'missing')
  assert.equal(byKey.get('python#pyright/node').installed, false)
  assert.equal(byKey.get('kotlin#kls/kotlin-ls').state, 'installed')

  // 上下文：root / providerId / 首语言 / platform / env / 静默 log / signal / settings。
  assert.equal(javaInspectCalls.length, 1)
  const javaContext = javaInspectCalls[0]
  expectContextShape(javaContext)
  assert.equal(javaContext.root, ROOT_DEFAULT)
  assert.equal(javaContext.providerId, 'java#jdtls')
  assert.equal(javaContext.languageId, 'java')
  assert.equal(javaContext.platform, process.platform)
  assert.equal(javaContext.env, process.env)
  assert.equal(javaContext.settings.javaHome, '/opt/java')
  assert.equal(javaContext.settings.trace, true)
  assert.equal(javaContext.signal.aborted, false)
  assert.doesNotThrow(() => javaContext.log('debug', 'ignored'))

  assert.equal(pyResolveContexts.length, 1)
  assert.equal(pyResolveContexts[0].providerId, 'python#pyright')
  assert.equal(pyResolveContexts[0].languageId, 'python')
  assert.deepEqual(pyResolveContexts[0].settings, { stubPath: 'typings' })
  assert.equal(kotlinContexts.length, 1)
  assert.equal(kotlinContexts[0].providerId, 'kotlin#kls')
  assert.equal(kotlinContexts[0].languageId, 'kotlin')
  assert.deepEqual(kotlinContexts[0].settings, {})
  // swift 的 settingsOf 抛错 → settings 回退 {}，仍正常处理后续 provider。
  assert.equal(goContexts.length, 1)
  assert.deepEqual(goContexts[0].settings, {})

  // settingsOf 总收到 (providerId, root)；root 为解析后的默认根。
  assert.ok(settingsOfCalls.length >= 6)
  for (const call of settingsOfCalls) {
    assert.equal(call.root, ROOT_DEFAULT)
    assert.equal(typeof call.providerId, 'string')
  }
  assert.ok(settingsOfCalls.some((call) => call.providerId === 'java#jdtls'))
  assert.ok(settingsOfCalls.some((call) => call.providerId === 'kotlin#kls'))

  // 不缓存：第二次 GET 重新调用 provider 的 artifacts() / resolveServer() / inspect()。
  const second = await endpoint.listArtifacts()
  assert.equal(second.ok, true)
  assert.deepEqual(second.artifacts, result.artifacts)
  assert.equal(javaArtifactsCalls, 2)
  assert.equal(javaInspectCalls.length, 2)
  assert.equal(pyResolveContexts.length, 2)
})

function expectContextShape(context) {
  assert.equal(typeof context.root, 'string')
  assert.equal(typeof context.providerId, 'string')
  assert.ok(context.signal instanceof AbortSignal)
  assert.equal(typeof context.log, 'function')
  assert.equal(context.platform, process.platform)
  assert.equal(typeof context.env, 'object')
  assert.equal(typeof context.settings, 'object')
  assert.notEqual(context.settings, null)
}

test('GET artifacts：providerId 过滤与错误、root 白名单 / 默认根、平台异常与旧 settingsOf 兼容', async () => {
  const lsContexts = []
  const fmtArtifactsCalls = []
  const ls = makeProvider({
    id: 'pack#ls',
    languages: null,
    artifacts: async (context) => {
      lsContexts.push(context)
      return [
        makeArtifact({
          id: 'ls-bin',
          role: 'server',
          auto: { kind: 'managed', install: managedInstall('ls-bin') },
          inspect: async () => ({ present: true, version: '2' }),
        }),
      ]
    },
  })
  const fmt = makeProvider({
    id: 'pack#fmt',
    role: 'formatter',
    artifacts: async () => {
      fmtArtifactsCalls.push(true)
      return []
    },
  })
  const platform = makePlatform({ providers: [ls, fmt], settings: { 'pack#ls': { [ROOT_DEFAULT]: { a: 1 } } } })
  const endpoint = new ArtifactEndpoint({ platform, defaultRoot: ROOT_DEFAULT })
  const all = await endpoint.listArtifacts()
  assert.equal(all.ok, true)
  assert.deepEqual(all.artifacts.map((view) => view.providerId), ['pack#ls'])
  // 描述符没有 languages：上下文不带 languageId。
  assert.equal(lsContexts.length, 1)
  assert.equal(Object.hasOwn(lsContexts[0], 'languageId'), false)
  assert.equal(lsContexts[0].root, ROOT_DEFAULT)

  const filtered = await endpoint.listArtifacts({ providerId: 'pack#ls' })
  assert.equal(filtered.ok, true)
  assert.deepEqual(filtered.artifacts.map((view) => view.artifactId), ['ls-bin'])
  assert.equal(lsContexts.length, 2)

  const unknown = await endpoint.listArtifacts({ providerId: 'pack#missing' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.status, 404)
  assert.match(unknown.message, /not registered/)

  const wrongRole = await endpoint.listArtifacts({ providerId: 'pack#fmt' })
  assert.equal(wrongRole.ok, false)
  assert.equal(wrongRole.status, 400)
  assert.match(wrongRole.message, /not a language-server provider/)
  assert.equal(fmtArtifactsCalls.length, 0)

  for (const badInput of [null, [], 'pack#ls']) {
    const bad = await endpoint.listArtifacts(badInput)
    assert.equal(bad.ok, false)
    assert.equal(bad.status, 400)
    assert.equal(typeof bad.message, 'string')
  }
  for (const badProviderId of ['', '   ', 42, {}]) {
    const bad = await endpoint.listArtifacts({ providerId: badProviderId })
    assert.equal(bad.ok, false)
    assert.equal(bad.status, 400)
    assert.match(bad.message, /providerId must be a non-empty string/)
  }

  // 白名单：显式 root 先按绝对路径 / resolve，再与白名单 realpath 比较。
  const allowedCalls = []
  const restricted = new ArtifactEndpoint({
    platform,
    defaultRoot: ROOT_DEFAULT,
    allowedRoots: (input) => {
      allowedCalls.push(input)
      return [ROOT_A]
    },
  })
  const allowed = await restricted.listArtifacts({ root: `${ROOT_A}/sub/..` })
  assert.equal(allowed.ok, true)
  assert.deepEqual(allowedCalls[0], { root: ROOT_A })
  assert.equal(lsContexts.at(-1).root, ROOT_A)
  const withSession = await restricted.listArtifacts({ root: ROOT_A, sessionId: 'session-9' })
  assert.equal(withSession.ok, true)
  assert.deepEqual(allowedCalls.at(-1), { root: ROOT_A, sessionId: 'session-9' })

  // 省略 root 用 defaultRoot，不强制白名单（也不调用 allowedRoots）。
  const callsBeforeDefault = allowedCalls.length
  const defaultAllowed = await restricted.listArtifacts()
  assert.equal(defaultAllowed.ok, true)
  assert.equal(allowedCalls.length, callsBeforeDefault)
  assert.equal(lsContexts.at(-1).root, ROOT_DEFAULT)

  const denied = await restricted.listArtifacts({ root: ROOT_B })
  assert.equal(denied.ok, false)
  assert.equal(denied.status, 403)
  assert.match(denied.message, /not an allowed workspace/)
  assert.equal(Object.hasOwn(denied, 'status'), true)

  const throwingAllowed = new ArtifactEndpoint({
    platform,
    allowedRoots: () => {
      throw new Error('roots unavailable')
    },
  })
  const rootsUnavailable = await throwingAllowed.listArtifacts({ root: ROOT_A })
  assert.equal(rootsUnavailable.ok, false)
  assert.equal(rootsUnavailable.status, 403)
  assert.match(rootsUnavailable.message, /cannot determine allowed workspace roots/)

  for (const badRoot of ['relative/ws', '', '   ', '/ws/bad\0root', 42, {}]) {
    const bad = await restricted.listArtifacts({ root: badRoot })
    assert.equal(bad.ok, false, JSON.stringify(badRoot))
    assert.equal(bad.status, 400)
    assert.match(bad.message, /root must be an absolute workspace path/)
  }
  // 非法语法不触发白名单回调（仅 denied 那一次显式 root 调用）。
  assert.equal(allowedCalls.length, callsBeforeDefault + 1)

  // 平台缺席 → 503；getter 抛错 / providers() 抛错 → 500。
  const noPlatform = await new ArtifactEndpoint().listArtifacts()
  assert.equal(noPlatform.ok, false)
  assert.equal(noPlatform.status, 503)
  assert.match(noPlatform.message, /not available/)
  const getterThrows = await new ArtifactEndpoint({
    platform: () => {
      throw new Error('platform boom')
    },
  }).listArtifacts()
  assert.equal(getterThrows.ok, false)
  assert.equal(getterThrows.status, 500)
  assert.match(getterThrows.message, /cannot access language platform/)
  const listThrows = await new ArtifactEndpoint({
    platform: {
      providers() {
        throw new Error('cannot list')
      },
    },
  }).listArtifacts()
  assert.equal(listThrows.ok, false)
  assert.equal(listThrows.status, 500)
  assert.match(listThrows.message, /cannot list providers/)

  // settingsOf 缺席 / 只接受一个参数（旧签名）/ 返回 undefined 都回退 {}。
  const legacyCalls = []
  const legacyContexts = []
  const legacyPlatform = {
    providers: () => [
      makeProvider({
        id: 'legacy#ls',
        artifacts: async (ctx) => {
          legacyContexts.push(ctx)
          return []
        },
      }),
    ],
    settingsOf(providerId) {
      legacyCalls.push(providerId)
      return { value: { legacy: true } }
    },
  }
  const legacyEndpoint = new ArtifactEndpoint({ platform: legacyPlatform })
  const legacyResult = await legacyEndpoint.listArtifacts()
  assert.equal(legacyResult.ok, true)
  assert.deepEqual(legacyCalls, ['legacy#ls'])
  assert.deepEqual(legacyContexts[0].settings, { legacy: true })

  const missingSettingsContexts = []
  const missingSettings = await new ArtifactEndpoint({
    platform: {
      providers: () => [
        makeProvider({
          id: 'plain#ls',
          artifacts: async (ctx) => {
            missingSettingsContexts.push(ctx)
            return []
          },
        }),
      ],
    },
  }).listArtifacts()
  assert.equal(missingSettings.ok, true)
  assert.deepEqual(missingSettingsContexts[0].settings, {})

  const undefinedSettingsContexts = []
  await new ArtifactEndpoint({
    platform: {
      providers: () => [
        makeProvider({
          id: 'undef#ls',
          artifacts: async (ctx) => {
            undefinedSettingsContexts.push(ctx)
            return []
          },
        }),
      ],
      settingsOf: () => undefined,
    },
  }).listArtifacts()
  assert.deepEqual(undefinedSettingsContexts[0].settings, {})

  // defaultRoot getter 抛错 / 未注入 → 回退 cwd（resolve 规范化）。
  const cwdCanonical = resolvePath(process.cwd())
  const fallbackContexts = []
  const fallbackEndpoint = new ArtifactEndpoint({
    platform: {
      providers: () => [
        makeProvider({
          id: 'cwd#ls',
          artifacts: async (ctx) => {
            fallbackContexts.push(ctx)
            return []
          },
        }),
      ],
    },
    defaultRoot: () => {
      throw new Error('root boom')
    },
  })
  assert.equal((await fallbackEndpoint.listArtifacts()).ok, true)
  assert.equal(fallbackContexts[0].root, cwdCanonical)
  assert.equal((await new ArtifactEndpoint({
    platform: {
      providers: () => [
        makeProvider({
          id: 'cwd#ls2',
          artifacts: async (ctx) => {
            fallbackContexts.push(ctx)
            return []
          },
        }),
      ],
    },
  }).listArtifacts()).ok, true)
  assert.equal(fallbackContexts[1].root, cwdCanonical)
})

// ─────────────────────────────── 状态叠加 / root 隔离 ───────────────────────────────

test('GET artifacts：job 叠加 state（installing / failed / succeeded / cancelled）以 fact 为准，按 root 隔离', async () => {
  let present = false
  let inspectThrows = false
  let inspectCalls = 0
  let installSpec = managedInstall('jdtls')
  const artifact = () =>
    makeArtifact({
      id: 'jdtls',
      role: 'server',
      auto: { kind: 'managed', install: installSpec },
      inspect: async () => {
        inspectCalls += 1
        if (inspectThrows) throw new Error('inspect down')
        return present ? { present: true, version: '1.0.0' } : { present: false, reason: 'not installed' }
      },
    })
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [artifact()],
  })
  const platform = makePlatform({ providers: [provider], settings: {} })
  const installer = makeInstaller()
  const onInstalledCalls = []
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    defaultRoot: ROOT_DEFAULT,
    createId: makeIdAllocator(),
    now: makeClock(),
    onInstalled: (providerId, root) => {
      onInstalledCalls.push({ providerId, root })
    },
  })

  // 初始：missing，无 job。
  let view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'missing')
  assert.equal(view.installed, false)
  assert.equal(Object.hasOwn(view, 'job'), false)

  // running → installing（即使 fact 仍不 present）。
  const first = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(first.ok, true)
  assert.equal(first.job.state, 'running')
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'installing')
  assert.equal(view.installed, false)
  assert.equal(view.job.id, first.job.id)
  assert.equal(view.job.state, 'running')
  assert.equal(view.job.root, ROOT_A)
  // 其它 root 不受影响，也没有 job。
  const otherRootView = await viewOf(endpoint, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_B,
  })
  assert.equal(otherRootView.state, 'missing')
  assert.equal(Object.hasOwn(otherRootView, 'job'), false)

  // inspect 抛错但 job 仍在跑：running 优先 → installing。
  inspectThrows = true
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'installing')
  assert.equal(view.job.state, 'running')
  inspectThrows = false

  // 成功 outcome，但 fact 仍 false → 以 fact 为准显示 missing，同时保留 succeeded job。
  installer.deferreds[0].resolve({ ok: true, message: 'installed java' })
  await flush()
  assert.deepEqual(onInstalledCalls, [{ providerId: 'java#jdtls', root: ROOT_A }])
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'missing')
  assert.equal(view.installed, false)
  assert.equal(view.job.state, 'succeeded')
  assert.equal(view.job.percent, 100)
  assert.equal(view.job.message, 'installed java')
  assert.equal(typeof view.job.finishedAt, 'number')
  assert.equal(Object.hasOwn(view.job, 'error'), false)

  // fact 变 true → installed，job 仍为最近成功的 job。
  present = true
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'installed')
  assert.equal(view.installed, true)
  assert.equal(view.job.state, 'succeeded')

  // 同 key 再次安装（上一个是 succeeded，允许）：running 覆盖 installed → installing。
  const second = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(second.ok, true)
  assert.notEqual(second.job.id, first.job.id)
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'installing')
  assert.equal(view.installed, true)

  // 进度 + 失败 outcome（fact 为 true 时仍显示 installed；fact 变 false 后显示 failed）。
  installer.calls[1].onProgress({ percent: 40, phase: 'downloading', message: 'downloading' })
  installer.deferreds[1].resolve({ ok: false, message: 'checksum mismatch' })
  await flush()
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'installed')
  assert.equal(view.job.state, 'failed')
  assert.equal(view.job.error, 'checksum mismatch')
  assert.equal(view.job.message, 'checksum mismatch')
  assert.equal(view.job.percent, 40)
  assert.equal(typeof view.job.finishedAt, 'number')
  present = false
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'failed')
  assert.equal(view.installed, false)
  assert.equal(view.job.state, 'failed')
  // inspect 抛错时 job failed + fact 不 present → failed（仍不是 unknown）。
  inspectThrows = true
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'failed')
  assert.equal(view.fact.reason, 'inspect down')

  // 取消：abort 后 outcome cancelled → job cancelled，fact false → missing（不是 failed），失败信号清除。
  inspectThrows = false
  const third = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(third.ok, true)
  const cancelRunning = endpoint.cancelArtifact({ jobId: third.job.id })
  assert.equal(cancelRunning.ok, true)
  assert.equal(installer.calls[2].signal.aborted, true)
  installer.deferreds[2].resolve({ ok: false, cancelled: true, message: 'cancelled by user' })
  await flush()
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'missing')
  assert.equal(view.job.state, 'cancelled')
  assert.equal(view.job.message, 'cancelled by user')
  assert.equal(typeof view.job.finishedAt, 'number')
  assert.equal(Object.hasOwn(view.job, 'error'), false)
  assert.equal(onInstalledCalls.length, 1)

  // inspect 缺失 / 抛错且 job 为 cancelled → unknown。
  inspectThrows = true
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.state, 'unknown')
  assert.equal(view.job.state, 'cancelled')
  assert.ok(inspectCalls > 0)
})

test('job 按 root 隔离：同 provider+artifact 的不同 root 独立运行、独立结算', async () => {
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [
      makeArtifact({
        id: 'jdtls',
        role: 'server',
        auto: { kind: 'managed', install: managedInstall('jdtls') },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const platform = makePlatform({ providers: [provider] })
  const installer = makeInstaller()
  const onInstalledCalls = []
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    createId: makeIdAllocator('job'),
    now: makeClock(),
    onInstalled: (providerId, root) => {
      onInstalledCalls.push({ providerId, root })
    },
  })

  const a = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(a.ok, true)
  const b = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_B })
  assert.equal(b.ok, true)
  assert.notEqual(a.job.id, b.job.id)
  assert.equal(installer.calls.length, 2)
  assert.equal(installer.calls[0].root, ROOT_A)
  assert.equal(installer.calls[1].root, ROOT_B)

  const viewA = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  const viewB = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_B })
  assert.equal(viewA.state, 'installing')
  assert.equal(viewB.state, 'installing')
  assert.equal(viewA.job.id, a.job.id)
  assert.equal(viewB.job.id, b.job.id)

  // 结算 A 失败不影响 B；再结算 B 成功。
  installer.deferreds[0].resolve({ ok: false, message: 'A failed' })
  await flush()
  const afterA = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  const stillB = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_B })
  assert.equal(afterA.state, 'failed')
  assert.equal(afterA.job.state, 'failed')
  assert.equal(stillB.state, 'installing')
  assert.equal(stillB.job.state, 'running')

  installer.deferreds[1].resolve({ ok: true, message: 'B installed' })
  await flush()
  const finalA = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  const finalB = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_B })
  assert.equal(finalA.job.state, 'failed')
  assert.equal(finalB.state, 'missing')
  assert.equal(finalB.job.state, 'succeeded')
  assert.deepEqual(onInstalledCalls, [{ providerId: 'java#jdtls', root: ROOT_B }])
})

// ─────────────────────────────── POST install ───────────────────────────────

test('installArtifact：server / runtime slot、请求透传、进度 clamp / 不可变更新、成功终态与 onInstalled', async () => {
  const serverInstall = managedInstall('jdtls', {
    url: 'https://example.test/jdtls.tgz',
    sha256: 'b'.repeat(64),
  })
  const runtimeInstall = managedInstall('jre', { url: 'https://example.test/jre.tgz' })
  const tsInstall = managedInstall('tsserver')
  const declared = () => [
    makeArtifact({
      id: 'jdtls',
      role: 'server',
      auto: { kind: 'managed', install: serverInstall },
      inspect: async () => ({ present: false }),
    }),
    makeArtifact({
      id: 'jre',
      role: 'runtime',
      auto: { kind: 'managed', install: runtimeInstall },
      inspect: async () => ({ present: false }),
    }),
  ]
  const providers = [
    makeProvider({ id: 'java#jdtls', artifacts: async () => declared() }),
    makeProvider({
      id: 'typescript#language-server',
      artifacts: async () => [
        makeArtifact({
          id: 'tsserver',
          role: 'server',
          auto: { kind: 'managed', install: tsInstall },
          inspect: async () => ({ present: false }),
        }),
      ],
    }),
  ]
  const platform = makePlatform({ providers })
  const installer = makeInstaller()
  const warnings = []
  const installedCalls = []
  let stateDuringHook
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    defaultRoot: ROOT_DEFAULT,
    now: makeClock(1000, 10),
    createId: makeIdAllocator('job'),
    log: { warn: (message) => warnings.push(message) },
    onInstalled: async (providerId, root) => {
      installedCalls.push({ providerId, root })
      const view = await endpoint.listArtifacts({ root })
      const target = view.artifacts.find((item) => item.providerId === providerId)
      stateDuringHook = target?.job?.state
    },
  })

  // server 槽位：root 规范化（多余 .. / 尾斜杠）；立即返回 running 快照。
  const firstResult = await endpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: `${ROOT_A}/sub/..`,
  })
  assert.equal(firstResult.ok, true)
  assert.deepEqual(firstResult.job, {
    id: 'job-1',
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_A,
    state: 'running',
    startedAt: 1010,
    updatedAt: 1010,
  })
  assert.equal(installer.calls.length, 1)
  const call = installer.calls[0]
  assert.deepEqual(call.slot, { scope: 'server', serviceId: 'java' })
  assert.equal(call.root, ROOT_A)
  assert.equal(call.env, process.env)
  assert.equal(call.install, serverInstall)
  assert.ok(call.signal instanceof AbortSignal)
  assert.equal(call.signal.aborted, false)
  assert.equal(typeof call.onProgress, 'function')

  // 进度：新对象不可变（旧响应快照不变），percent clamp，phase / message 更新。
  call.onProgress({ percent: 42.7, phase: 'downloading', message: 'downloading…' })
  const midView = await viewOf(endpoint, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_A,
  })
  assert.equal(midView.job.state, 'running')
  assert.equal(midView.job.percent, 42.7)
  assert.equal(midView.job.phase, 'downloading')
  assert.equal(midView.job.message, 'downloading…')
  assert.equal(midView.job.updatedAt, 1020)
  assert.equal(firstResult.job.percent, undefined)
  assert.equal(firstResult.job.state, 'running')
  const midJobSnapshot = midView.job

  call.onProgress({ percent: 250 })
  let view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.job.percent, 100)
  call.onProgress({ percent: -5 })
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.job.percent, 0)
  const beforeIgnored = view.job
  call.onProgress({ percent: Number.NaN, percent2: 1 })
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.job.percent, 0)
  assert.equal(view.job.updatedAt, beforeIgnored.updatedAt)
  call.onProgress({ percent: Number.POSITIVE_INFINITY, phase: 'extracting', message: 'unpacking…' })
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.job.percent, 0)
  assert.equal(view.job.phase, 'extracting')
  assert.equal(view.job.message, 'unpacking…')
  // 旧快照保持原值。
  assert.equal(midJobSnapshot.percent, 42.7)
  assert.equal(midJobSnapshot.phase, 'downloading')

  // 成功：percent 100、finishedAt、message；onInstalled 在 job 已 succeeded 后被调用。
  installer.deferreds[0].resolve({ ok: true, message: 'installed java 21', version: '21' })
  await flush()
  assert.deepEqual(installedCalls, [{ providerId: 'java#jdtls', root: ROOT_A }])
  assert.equal(stateDuringHook, 'succeeded')
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(view.job.state, 'succeeded')
  assert.equal(view.job.percent, 100)
  assert.equal(view.job.message, 'installed java 21')
  assert.equal(view.job.startedAt, 1010)
  assert.equal(typeof view.job.updatedAt, 'number')
  assert.equal(view.job.finishedAt, view.job.updatedAt)
  assert.equal(Object.hasOwn(view.job, 'error'), false)
  assert.equal(view.state, 'missing')
  assert.equal(view.installed, false)
  const finishedJob = view.job

  // 终态后迟到进度被忽略。
  call.onProgress({ percent: 10, phase: 'late', message: 'late progress' })
  view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.deepEqual(view.job, finishedJob)

  // runtime 槽位：省略 root 用 defaultRoot；runtime slot 用 artifactId。
  const runtimeResult = await endpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jre',
  })
  assert.equal(runtimeResult.ok, true)
  assert.equal(runtimeResult.job.root, ROOT_DEFAULT)
  assert.equal(runtimeResult.job.id, 'job-2')
  assert.equal(installer.calls.length, 2)
  const runtimeCall = installer.calls[1]
  assert.deepEqual(runtimeCall.slot, { scope: 'runtime', artifactId: 'jre' })
  assert.equal(runtimeCall.root, ROOT_DEFAULT)
  assert.equal(runtimeCall.install, runtimeInstall)
  installer.deferreds[1].resolve({ ok: true })
  await flush()
  const runtimeView = await viewOf(endpoint, {
    providerId: 'java#jdtls',
    artifactId: 'jre',
    root: ROOT_DEFAULT,
  })
  assert.equal(runtimeView.job.state, 'succeeded')
  assert.equal(runtimeView.job.percent, 100)
  assert.equal(Object.hasOwn(runtimeView.job, 'message'), false)
  assert.deepEqual(installedCalls[1], { providerId: 'java#jdtls', root: ROOT_DEFAULT })

  // 另一个 pack 的 server 槽位 serviceId 取 providerId 的 packId（typescript）。
  const tsResult = await endpoint.installArtifact({
    providerId: 'typescript#language-server',
    artifactId: 'tsserver',
  })
  assert.equal(tsResult.ok, true)
  assert.deepEqual(installer.calls[2].slot, { scope: 'server', serviceId: 'typescript' })
  installer.deferreds[2].resolve({ ok: true })
  await flush()
  assert.equal(installedCalls.length, 3)
  assert.equal(warnings.length, 0)
})

test('installArtifact：失败 / 取消 / 同步抛错 / reject / 非法 outcome；onInstalled 异常只记日志', async () => {
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [
      makeArtifact({
        id: 'jdtls',
        role: 'server',
        auto: { kind: 'managed', install: managedInstall('jdtls') },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const platform = makePlatform({ providers: [provider] })

  // 1) 失败 outcome（带 message），取消已完成 job 幂等返回 failed。
  const installer = makeInstaller()
  const onInstalledCalls = []
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    defaultRoot: ROOT_DEFAULT,
    createId: makeIdAllocator('fail'),
    now: makeClock(),
    onInstalled: (providerId, root) => onInstalledCalls.push({ providerId, root }),
  })
  const first = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls' })
  assert.equal(first.ok, true)
  installer.calls[0].onProgress({ percent: 25, phase: 'downloading' })
  installer.deferreds[0].resolve({ ok: false, code: 'install-failed', message: 'download failed' })
  await flush()
  const failedCancel = endpoint.cancelArtifact({ jobId: first.job.id })
  assert.equal(failedCancel.ok, true)
  assert.equal(failedCancel.job.state, 'failed')
  assert.equal(failedCancel.job.error, 'download failed')
  assert.equal(failedCancel.job.message, 'download failed')
  assert.equal(failedCancel.job.percent, 25)
  assert.equal(typeof failedCancel.job.finishedAt, 'number')
  assert.equal(onInstalledCalls.length, 0)

  // 2) 失败 outcome 无 message → 默认 'install failed'。
  const second = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls' })
  assert.equal(second.ok, true)
  assert.notEqual(second.job.id, first.job.id)
  installer.deferreds[1].resolve({ ok: false })
  await flush()
  const defaultFailed = endpoint.cancelArtifact({ jobId: second.job.id })
  assert.equal(defaultFailed.ok, true)
  assert.equal(defaultFailed.job.state, 'failed')
  assert.equal(defaultFailed.job.error, 'install failed')
  assert.equal(defaultFailed.job.message, 'install failed')

  // 3) 取消场景：abort 信号触发；outcome cancelled 带 / 不带 message。
  const cancelInstall = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls' })
  const abortEvents = []
  installer.calls[2].signal.addEventListener('abort', () => abortEvents.push('aborted'))
  const cancelResult = endpoint.cancelArtifact({ jobId: cancelInstall.job.id })
  assert.equal(cancelResult.ok, true)
  assert.equal(cancelResult.job.state, 'running')
  assert.equal(installer.calls[2].signal.aborted, true)
  assert.deepEqual(abortEvents, ['aborted'])
  // 尚未 settle 前列表仍是 installing。
  let view = await viewOf(endpoint, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_DEFAULT })
  assert.equal(view.state, 'installing')
  assert.equal(view.job.state, 'running')
  // 重复 cancel 不重复触发 abort。
  assert.equal(endpoint.cancelArtifact({ jobId: cancelInstall.job.id }).ok, true)
  assert.deepEqual(abortEvents, ['aborted'])
  installer.deferreds[2].resolve({ ok: false, cancelled: true })
  await flush()
  const cancelled = endpoint.cancelArtifact({ jobId: cancelInstall.job.id })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.job.state, 'cancelled')
  assert.equal(cancelled.job.message, 'the installation was cancelled')
  assert.equal(typeof cancelled.job.finishedAt, 'number')
  assert.equal(Object.hasOwn(cancelled.job, 'error'), false)
  // 已取消 job 再次取消幂等。
  assert.deepEqual(endpoint.cancelArtifact({ jobId: cancelInstall.job.id }), cancelled)
  assert.equal(onInstalledCalls.length, 0)

  // 4) abort 监听器里立即 resolve cancelled（微任务结算）：cancel 立即返回 running，随后变 cancelled。
  const abortAwareInstaller = {
    calls: [],
    install(request) {
      this.calls.push(request)
      return new Promise((resolve) => {
        request.signal.addEventListener('abort', () => {
          resolve({ ok: false, cancelled: true, message: 'aborted via signal' })
        })
      })
    },
  }
  const abortAwareEndpoint = new ArtifactEndpoint({
    platform,
    installer: abortAwareInstaller,
    createId: makeIdAllocator('abort'),
    now: makeClock(),
  })
  const abortAware = await abortAwareEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  const immediate = abortAwareEndpoint.cancelArtifact({ jobId: abortAware.job.id })
  assert.equal(immediate.ok, true)
  assert.equal(immediate.job.state, 'running')
  await flush()
  const afterAbort = abortAwareEndpoint.cancelArtifact({ jobId: abortAware.job.id })
  assert.equal(afterAbort.ok, true)
  assert.equal(afterAbort.job.state, 'cancelled')
  assert.equal(afterAbort.job.message, 'aborted via signal')
  assert.equal(abortAwareInstaller.calls.length, 1)

  // 5) 已成功 job 再取消：幂等返回 succeeded，不改状态。
  const successEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: async () => ({ ok: true, message: 'done' }) },
    createId: makeIdAllocator('ok'),
    now: makeClock(),
  })
  const succeeded = await successEndpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls' })
  await flush()
  const cancelSucceeded = successEndpoint.cancelArtifact({ jobId: succeeded.job.id })
  assert.equal(cancelSucceeded.ok, true)
  assert.equal(cancelSucceeded.job.state, 'succeeded')
  assert.equal(cancelSucceeded.job.percent, 100)

  // 6) 安装器同步抛错。
  const syncThrowEndpoint = new ArtifactEndpoint({
    platform,
    installer: {
      install() {
        throw new Error('sync boom')
      },
    },
    createId: makeIdAllocator('sync'),
    now: makeClock(),
  })
  const syncJob = await syncThrowEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  assert.equal(syncJob.ok, true)
  assert.equal(syncJob.job.state, 'running')
  await flush()
  const syncDone = syncThrowEndpoint.cancelArtifact({ jobId: syncJob.job.id })
  assert.equal(syncDone.ok, true)
  assert.equal(syncDone.job.state, 'failed')
  assert.equal(syncDone.job.error, 'sync boom')
  assert.equal(Object.hasOwn(syncDone.job, 'finishedAt'), true)

  // 7) 安装器 Promise reject。
  const rejectEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: () => Promise.reject(new Error('async boom')) },
    createId: makeIdAllocator('reject'),
  })
  const rejectJob = await rejectEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  await flush()
  const rejectDone = rejectEndpoint.cancelArtifact({ jobId: rejectJob.job.id })
  assert.equal(rejectDone.ok, true)
  assert.equal(rejectDone.job.state, 'failed')
  assert.equal(rejectDone.job.error, 'async boom')

  // 8) 非法 outcome（非对象）。
  const invalidEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: async () => null },
    createId: makeIdAllocator('bad'),
  })
  const invalidJob = await invalidEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  await flush()
  const invalidDone = invalidEndpoint.cancelArtifact({ jobId: invalidJob.job.id })
  assert.equal(invalidDone.ok, true)
  assert.equal(invalidDone.job.state, 'failed')
  assert.match(invalidDone.job.error, /invalid outcome/)

  // 9) onInstalled 抛错：job 仍 succeeded，warn 记录，不把异常抛给调用方。
  const warnings = []
  const hookFailEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: async () => ({ ok: true, message: 'installed' }) },
    createId: makeIdAllocator('hook'),
    log: { warn: (message) => warnings.push(message) },
    onInstalled: async () => {
      throw new Error('hook broke')
    },
  })
  const hookJob = await hookFailEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  await flush()
  const hookDone = hookFailEndpoint.cancelArtifact({ jobId: hookJob.job.id })
  assert.equal(hookDone.ok, true)
  assert.equal(hookDone.job.state, 'succeeded')
  assert.equal(hookDone.job.percent, 100)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /onInstalled/)
  assert.match(warnings[0], /hook broke/)

  // 日志方法自身抛错也不影响 job / 请求。
  const badLogEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: async () => ({ ok: true }) },
    createId: makeIdAllocator('log'),
    log: {
      warn: () => {
        throw new Error('log broken')
      },
    },
    onInstalled: async () => {
      throw new Error('hook also broke')
    },
  })
  const badLogJob = await badLogEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  await flush()
  assert.equal(badLogEndpoint.cancelArtifact({ jobId: badLogJob.job.id }).job.state, 'succeeded')

  // 10) 永不 settle 的 fake：cancel 后仍是 running（简单可靠：由 outcome 决定终态）。
  const hangingEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: () => new Promise(() => {}) },
    defaultRoot: ROOT_DEFAULT,
    createId: makeIdAllocator('hang'),
    now: makeClock(),
  })
  const hanging = await hangingEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  const hangingCancel = hangingEndpoint.cancelArtifact({ jobId: hanging.job.id })
  assert.equal(hangingCancel.ok, true)
  assert.equal(hangingCancel.job.state, 'running')
  await flush()
  const hangingView = await viewOf(hangingEndpoint, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_DEFAULT,
  })
  assert.equal(hangingView.state, 'installing')
  assert.equal(hangingView.job.state, 'running')
})

test('installArtifact：校验拒绝（body / provider / artifact / 角色 / root / discover / 缺 install spec）', async () => {
  const goodInstall = managedInstall('good')
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [
      makeArtifact({
        id: 'good',
        role: 'server',
        auto: { kind: 'managed', install: goodInstall },
        inspect: async () => ({ present: false }),
      }),
      makeArtifact({
        id: 'jdk',
        role: 'runtime',
        auto: { kind: 'discover', reason: 'system JDK is used' },
        inspect: async () => ({ present: false }),
      }),
      makeArtifact({
        id: 'broken',
        role: 'server',
        auto: { kind: 'managed' },
        inspect: async () => ({ present: false }),
      }),
      makeArtifact({
        id: 'broken2',
        role: 'server',
        auto: { kind: 'managed', install: null },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const throwingProvider = makeProvider({
    id: 'broken#ls',
    artifacts: async () => {
      throw new Error('cannot list artifacts')
    },
  })
  const formatter = makeProvider({
    id: 'java#formatter',
    role: 'formatter',
    artifacts: async () => [
      makeArtifact({ id: 'fmt', role: 'server', auto: { kind: 'managed', install: managedInstall('fmt') } }),
    ],
  })
  const platform = makePlatform({ providers: [provider, throwingProvider, formatter] })
  const installer = makeInstaller()
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    defaultRoot: ROOT_DEFAULT,
    allowedRoots: () => [ROOT_A],
    createId: makeIdAllocator(),
  })

  const rejects = [
    [null, 400],
    [[], 400],
    ['java#jdtls', 400],
    [{}, 400],
    [{ providerId: '', artifactId: 'good' }, 400],
    [{ providerId: '   ', artifactId: 'good' }, 400],
    [{ providerId: 42, artifactId: 'good' }, 400],
    [{ providerId: 'java#jdtls' }, 400],
    [{ providerId: 'java#jdtls', artifactId: '' }, 400],
    [{ providerId: 'java#jdtls', artifactId: '  ' }, 400],
    [{ providerId: 'java#jdtls', artifactId: 9 }, 400],
    [{ providerId: 'java#jdtls', artifactId: 'good', root: 'relative/ws' }, 400],
    [{ providerId: 'java#jdtls', artifactId: 'good', root: '' }, 400],
    [{ providerId: 'java#jdtls', artifactId: 'good', root: 17 }, 400],
    [{ providerId: 'java#jdtls', artifactId: 'good', root: '/ws/x\0y' }, 400],
    [{ providerId: 'java#jdtls', artifactId: 'good', root: ROOT_B }, 403],
  ]
  for (const [body, status] of rejects) {
    const result = await endpoint.installArtifact(body)
    assert.equal(result.ok, false, JSON.stringify(body))
    assert.equal(result.status, status, JSON.stringify(body))
    assert.equal(typeof result.message, 'string')
    assert.ok(result.message.length > 0)
  }

  const unknownProvider = await endpoint.installArtifact({
    providerId: 'java#unknown',
    artifactId: 'good',
  })
  assert.equal(unknownProvider.ok, false)
  assert.equal(unknownProvider.status, 404)
  assert.match(unknownProvider.message, /not registered/)

  const wrongRole = await endpoint.installArtifact({
    providerId: 'java#formatter',
    artifactId: 'fmt',
  })
  assert.equal(wrongRole.ok, false)
  assert.equal(wrongRole.status, 400)
  assert.match(wrongRole.message, /not a language-server provider/)

  const unreadable = await endpoint.installArtifact({ providerId: 'broken#ls', artifactId: 'x' })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.status, 404)
  assert.match(unreadable.message, /not declared/)

  const unknownArtifact = await endpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'nope',
  })
  assert.equal(unknownArtifact.ok, false)
  assert.equal(unknownArtifact.status, 404)
  assert.match(unknownArtifact.message, /not declared/)

  const discoverArtifact = await endpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdk',
  })
  assert.equal(discoverArtifact.ok, false)
  assert.equal(discoverArtifact.status, 409)
  assert.match(discoverArtifact.message, /not installable/)
  assert.match(discoverArtifact.message, /system JDK is used/)

  for (const id of ['broken', 'broken2']) {
    const missingSpec = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: id })
    assert.equal(missingSpec.ok, false)
    assert.equal(missingSpec.status, 409)
    assert.match(missingSpec.message, /missing managed install spec/)
  }
  assert.equal(installer.calls.length, 0)

  // 所有拒绝都没有创建 job（省略 root 走 defaultRoot，不强制白名单）。
  const list = await endpoint.listArtifacts()
  assert.equal(list.ok, true)
  for (const view of list.artifacts) {
    assert.equal(Object.hasOwn(view, 'job'), false)
  }

  // 平台缺席 / getter 抛错。
  const noPlatform = await new ArtifactEndpoint().installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'good',
  })
  assert.equal(noPlatform.ok, false)
  assert.equal(noPlatform.status, 503)
  const platformThrows = await new ArtifactEndpoint({
    platform: () => {
      throw new Error('platform broken')
    },
  }).installArtifact({ providerId: 'java#jdtls', artifactId: 'good' })
  assert.equal(platformThrows.ok, false)
  assert.equal(platformThrows.status, 500)

  // createId 为空 / 重复 → 500 且不启动安装。
  const badIdEndpoint = new ArtifactEndpoint({
    platform,
    installer,
    allowedRoots: () => [ROOT_A],
    createId: () => '   ',
  })
  const badId = await badIdEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'good',
    root: ROOT_A,
  })
  assert.equal(badId.ok, false)
  assert.equal(badId.status, 500)
  let calls = 0
  const duplicateIdEndpoint = new ArtifactEndpoint({
    platform,
    installer,
    allowedRoots: () => [ROOT_A],
    createId: () => {
      calls += 1
      return 'same-id'
    },
  })
  const firstDup = await duplicateIdEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'good',
    root: ROOT_A,
  })
  assert.equal(firstDup.ok, true)
  const secondDup = await duplicateIdEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'good',
    root: ROOT_A,
  })
  // 同 key 已有 running job → 返回旧 job，不消耗第二个 id。
  assert.equal(secondDup.ok, true)
  assert.equal(secondDup.job.id, 'same-id')
  assert.equal(calls, 1)
  assert.equal(installer.calls.length, 1)
})

test('installArtifact：重复 running 返回同 job 不重复启动；失败后可重试；每 key 只保留最近 job', async () => {
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [
      makeArtifact({
        id: 'jdtls',
        role: 'server',
        auto: { kind: 'managed', install: managedInstall('jdtls') },
        inspect: async () => ({ present: false }),
      }),
      makeArtifact({
        id: 'jre',
        role: 'runtime',
        auto: { kind: 'managed', install: managedInstall('jre') },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const secondProvider = makeProvider({
    id: 'python#pyright',
    artifacts: async () => [
      makeArtifact({
        id: 'jdtls',
        role: 'server',
        auto: { kind: 'managed', install: managedInstall('pyright') },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const platform = makePlatform({ providers: [provider, secondProvider] })
  const installer = makeInstaller()
  const createId = makeIdAllocator('dup')
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    createId,
    now: makeClock(),
  })

  const first = await endpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_A,
  })
  assert.equal(first.ok, true)
  assert.equal(installer.calls.length, 1)
  assert.equal(createId.count(), 1)

  // 同 key（含等价路径写法）返回同一个 running job，不再调用 install / createId。
  for (const root of [ROOT_A, `${ROOT_A}/`, `${ROOT_A}/payload/..`]) {
    const duplicate = await endpoint.installArtifact({
      providerId: 'java#jdtls',
      artifactId: 'jdtls',
      root,
    })
    assert.equal(duplicate.ok, true)
    assert.deepEqual(duplicate.job, first.job)
  }
  assert.equal(installer.calls.length, 1)
  assert.equal(createId.count(), 1)

  // 不同 artifact / root / provider 都是独立 key，各自启动。
  const differentArtifact = await endpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jre',
    root: ROOT_A,
  })
  const differentRoot = await endpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_B,
  })
  const differentProvider = await endpoint.installArtifact({
    providerId: 'python#pyright',
    artifactId: 'jdtls',
    root: ROOT_A,
  })
  assert.equal(differentArtifact.ok, true)
  assert.equal(differentRoot.ok, true)
  assert.equal(differentProvider.ok, true)
  assert.equal(new Set([first.job.id, differentArtifact.job.id, differentRoot.job.id, differentProvider.job.id]).size, 4)
  assert.equal(installer.calls.length, 4)
  assert.deepEqual(
    installer.calls.map((call) => call.slot),
    [
      { scope: 'server', serviceId: 'java' },
      { scope: 'runtime', artifactId: 'jre' },
      { scope: 'server', serviceId: 'java' },
      { scope: 'server', serviceId: 'python' },
    ],
  )

  // 失败后可重试：第一轮失败结算，再启动新 job 替换该 key 的最近 job。
  const retryEndpoint = new ArtifactEndpoint({
    platform,
    installer,
    createId: makeIdAllocator('retry'),
    now: makeClock(),
  })
  const attempt1 = await retryEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_A,
  })
  assert.equal(attempt1.ok, true)
  installer.deferreds.at(-1).resolve({ ok: false, message: 'first failed' })
  await flush()
  const attempt2 = await retryEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_A,
  })
  assert.equal(attempt2.ok, true)
  assert.notEqual(attempt2.job.id, attempt1.job.id)
  // 旧 job 被替换：cancel 旧 id → 404。
  const oldCancel = retryEndpoint.cancelArtifact({ jobId: attempt1.job.id })
  assert.equal(oldCancel.ok, false)
  assert.equal(oldCancel.status, 404)
  installer.deferreds.at(-1).resolve({ ok: true })
  await flush()
  const newest = retryEndpoint.cancelArtifact({ jobId: attempt2.job.id })
  assert.equal(newest.ok, true)
  assert.equal(newest.job.state, 'succeeded')
  // 不同 key 的旧 job 不受影响。
  const otherKey = retryEndpoint.cancelArtifact({ jobId: attempt1.job.id })
  assert.equal(otherKey.ok, false)
})

test('installArtifact：最多保留 50 个 job（淘汰最旧已结束；全部 running 时拒绝第 51 个）', async () => {
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [
      makeArtifact({
        id: 'jdtls',
        role: 'server',
        auto: { kind: 'managed', install: managedInstall('jdtls') },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const platform = makePlatform({ providers: [provider] })

  // 已完成 job 超过上限：只保留最近 50 个（最旧 5 个 404）。
  const completedEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: async () => ({ ok: true }) },
    createId: makeIdAllocator('done'),
    now: makeClock(100, 1),
  })
  const ids = []
  for (let index = 0; index < MAX_ARTIFACT_JOBS + 5; index += 1) {
    const started = await completedEndpoint.installArtifact({
      providerId: 'java#jdtls',
      artifactId: 'jdtls',
      root: `/ws/limit-${index}`,
    })
    assert.equal(started.ok, true)
    ids.push(started.job.id)
    await flush()
  }
  for (let index = 0; index < 5; index += 1) {
    const evicted = completedEndpoint.cancelArtifact({ jobId: ids[index] })
    assert.equal(evicted.ok, false, `job ${ids[index]} should be evicted`)
    assert.equal(evicted.status, 404)
  }
  const oldestKept = completedEndpoint.cancelArtifact({ jobId: ids[5] })
  assert.equal(oldestKept.ok, true)
  assert.equal(oldestKept.job.state, 'succeeded')
  const newestKept = completedEndpoint.cancelArtifact({ jobId: ids.at(-1) })
  assert.equal(newestKept.ok, true)
  assert.equal(newestKept.job.state, 'succeeded')

  // 50 个全部 running：第 51 个给出可读 503 拒绝，不覆盖运行中的 job。
  const runningInstaller = makeInstaller()
  const runningEndpoint = new ArtifactEndpoint({
    platform,
    installer: runningInstaller,
    createId: makeIdAllocator('run'),
    now: makeClock(200, 1),
  })
  const runningIds = []
  for (let index = 0; index < MAX_ARTIFACT_JOBS; index += 1) {
    const started = await runningEndpoint.installArtifact({
      providerId: 'java#jdtls',
      artifactId: 'jdtls',
      root: `/ws/run-${index}`,
    })
    assert.equal(started.ok, true)
    runningIds.push(started.job.id)
  }
  assert.equal(runningInstaller.calls.length, MAX_ARTIFACT_JOBS)
  const overLimit = await runningEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: '/ws/run-overflow',
  })
  assert.equal(overLimit.ok, false)
  assert.equal(overLimit.status, 503)
  assert.match(overLimit.message, /too many artifact jobs/)
  assert.equal(runningInstaller.calls.length, MAX_ARTIFACT_JOBS)
  // 全部运行中的 job 仍可取消。
  const firstRunningCancel = runningEndpoint.cancelArtifact({ jobId: runningIds[0] })
  assert.equal(firstRunningCancel.ok, true)
  assert.equal(firstRunningCancel.job.state, 'running')
  assert.equal(runningInstaller.calls[0].signal.aborted, true)
  // 取消后仍 running（未 settle），不能腾出位置。
  const stillFull = await runningEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: '/ws/run-overflow-2',
  })
  assert.equal(stillFull.ok, false)
  assert.equal(stillFull.status, 503)
})

// ─────────────────────────────── POST cancel ───────────────────────────────

test('cancelArtifact：非法请求 / 未知 job 可读拒绝；running abort；结束后幂等', async () => {
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [
      makeArtifact({
        id: 'jdtls',
        role: 'server',
        auto: { kind: 'managed', install: managedInstall('jdtls') },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const platform = makePlatform({ providers: [provider] })
  const installer = makeInstaller()
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    createId: makeIdAllocator('cancel'),
    now: makeClock(),
  })
  const badInputs = [null, [], 'job-1', {}, { jobId: '' }, { jobId: '   ' }, { jobId: 42 }, { jobId: null }]
  for (const bad of badInputs) {
    const result = endpoint.cancelArtifact(bad)
    assert.equal(result.ok, false, JSON.stringify(bad))
    assert.equal(result.status, 400)
    if (bad === null || Array.isArray(bad) || typeof bad === 'string') {
      assert.match(result.message, /request body must be a JSON object/)
    } else {
      assert.match(result.message, /jobId must be a non-empty string/)
    }
  }
  const unknown = endpoint.cancelArtifact({ jobId: 'missing-job' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.status, 404)
  assert.match(unknown.message, /not found/)

  const started = await endpoint.installArtifact({ providerId: 'java#jdtls', artifactId: 'jdtls' })
  assert.equal(started.ok, true)
  const signal = installer.calls[0].signal
  assert.equal(signal.aborted, false)
  const firstCancel = endpoint.cancelArtifact({ jobId: started.job.id })
  assert.equal(firstCancel.ok, true)
  assert.equal(firstCancel.job.id, started.job.id)
  assert.equal(firstCancel.job.state, 'running')
  assert.equal(signal.aborted, true)

  // 重复取消（仍 running）幂等，不抛。
  const secondCancel = endpoint.cancelArtifact({ jobId: started.job.id })
  assert.equal(secondCancel.ok, true)
  assert.equal(secondCancel.job.state, 'running')

  installer.deferreds[0].resolve({ ok: false, cancelled: true, message: 'stopped by user' })
  await flush()
  const settled = endpoint.cancelArtifact({ jobId: started.job.id })
  assert.equal(settled.ok, true)
  assert.equal(settled.job.state, 'cancelled')
  assert.equal(settled.job.message, 'stopped by user')
  assert.equal(settled.job.percent, undefined)
  assert.deepEqual(endpoint.cancelArtifact({ jobId: started.job.id }), settled)

  // 成功 job 取消也幂等。
  const successEndpoint = new ArtifactEndpoint({
    platform,
    installer: { install: async () => ({ ok: true }) },
    createId: makeIdAllocator('cancel-ok'),
    now: makeClock(),
  })
  const successJob = await successEndpoint.installArtifact({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  await flush()
  const successCancel = successEndpoint.cancelArtifact({ jobId: successJob.job.id })
  assert.equal(successCancel.ok, true)
  assert.equal(successCancel.job.state, 'succeeded')
  assert.deepEqual(successEndpoint.cancelArtifact({ jobId: successJob.job.id }), successCancel)
})

// ─────────────────────────────── HTTP 路由 ───────────────────────────────

test('HTTP 路由：3 条 exact 路由、GET 查询 / 错误码、POST install / cancel、安全围栏与卸载', async (t) => {
  let present = true
  const provider = makeProvider({
    id: 'java#jdtls',
    artifacts: async () => [
      makeArtifact({
        id: 'jdtls',
        role: 'server',
        auto: { kind: 'managed', install: managedInstall('jdtls') },
        inspect: async () => (present ? { present: true, version: '1.40' } : { present: false }),
      }),
      makeArtifact({
        id: 'jdk',
        role: 'runtime',
        auto: { kind: 'discover', reason: 'system JDK' },
        inspect: async () => ({ present: false }),
      }),
    ],
  })
  const formatter = makeProvider({
    id: 'java#formatter',
    role: 'formatter',
    artifacts: async () => [],
  })
  const platform = makePlatform({ providers: [provider, formatter] })
  const installer = makeInstaller()
  const allowedCalls = []
  const endpoint = new ArtifactEndpoint({
    platform,
    installer,
    defaultRoot: ROOT_DEFAULT,
    createId: makeIdAllocator('http'),
    now: makeClock(),
    allowedRoots: (input) => {
      allowedCalls.push(input)
      return [ROOT_A]
    },
  })
  const { base, webServer, disposeRoutes } = await startArtifactServer(t, endpoint)
  assert.deepEqual(
    [...webServer.routes.keys()].sort(),
    [
      LANGUAGE_ARTIFACT_CANCEL_ROUTE,
      LANGUAGE_ARTIFACT_INSTALL_ROUTE,
      LANGUAGE_ARTIFACTS_ROUTE,
    ].sort(),
  )

  const artifactsUrl = `${base}${LANGUAGE_ARTIFACTS_ROUTE}`
  const installUrl = `${base}${LANGUAGE_ARTIFACT_INSTALL_ROUTE}`
  const cancelUrl = `${base}${LANGUAGE_ARTIFACT_CANCEL_ROUTE}`
  const postJson = (url, body, init = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...init,
      ...(init.headers === undefined
        ? {}
        : { headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } }),
    })

  // ── GET artifacts ──
  const listResponse = await fetch(artifactsUrl)
  assert.equal(listResponse.status, 200)
  assert.match(listResponse.headers.get('content-type') ?? '', /application\/json/)
  assert.equal(listResponse.headers.get('cache-control'), 'no-store')
  assert.equal(listResponse.headers.get('x-content-type-options'), 'nosniff')
  const listJson = await listResponse.json()
  assert.equal(listJson.ok, true)
  assert.equal(Object.hasOwn(listJson, 'status'), false)
  assert.deepEqual(listJson.artifacts.map((view) => view.artifactId), ['jdtls', 'jdk'])
  const jdtls = listJson.artifacts[0]
  assert.equal(jdtls.state, 'installed')
  assert.equal(jdtls.installed, true)
  assert.equal(jdtls.installable, true)
  assert.equal(Object.hasOwn(jdtls, 'job'), false)

  // providerId / root 查询参数；sessionId 透传 allowedRoots。
  const filteredResponse = await fetch(
    `${artifactsUrl}?providerId=${encodeURIComponent('java#jdtls')}&root=${encodeURIComponent(ROOT_A)}&sessionId=s-1`,
  )
  assert.equal(filteredResponse.status, 200)
  const filteredJson = await filteredResponse.json()
  assert.equal(filteredJson.ok, true)
  assert.equal(filteredJson.artifacts.length, 2)
  assert.deepEqual(allowedCalls.at(-1), { root: ROOT_A, sessionId: 's-1' })

  // 非法 root / 白名单外 / 未知 provider / 非 language-server → 400 / 403 / 404 / 400，body 不含 status。
  const badRootResponse = await fetch(`${artifactsUrl}?root=relative`)
  assert.equal(badRootResponse.status, 400)
  const badRootJson = await badRootResponse.json()
  assert.equal(badRootJson.ok, false)
  assert.equal(typeof badRootJson.message, 'string')
  assert.equal(Object.hasOwn(badRootJson, 'status'), false)

  const deniedRoot = await fetch(`${artifactsUrl}?root=${encodeURIComponent(ROOT_B)}`)
  assert.equal(deniedRoot.status, 403)
  const deniedRootJson = await deniedRoot.json()
  assert.equal(deniedRootJson.ok, false)
  assert.match(deniedRootJson.message, /not an allowed workspace/)
  assert.equal(Object.hasOwn(deniedRootJson, 'status'), false)

  const unknownProvider = await fetch(`${artifactsUrl}?providerId=pack%23missing`)
  assert.equal(unknownProvider.status, 404)
  assert.equal((await unknownProvider.json()).ok, false)
  const wrongRole = await fetch(`${artifactsUrl}?providerId=${encodeURIComponent('java#formatter')}`)
  assert.equal(wrongRole.status, 400)
  assert.match((await wrongRole.json()).message, /not a language-server provider/)

  // GET 围栏：Host / Origin / 跨站 / 方法。
  assert.equal(await statusWithHost(artifactsUrl, { headers: { host: 'evil.example' } }), 403)
  assert.equal(
    (await fetch(artifactsUrl, { headers: { origin: 'https://evil.example' } })).status,
    403,
  )
  assert.equal(
    (await fetch(artifactsUrl, { headers: { origin: 'null' } })).status,
    403,
  )
  assert.equal(
    (await fetch(artifactsUrl, { headers: { 'sec-fetch-site': 'cross-site' } })).status,
    403,
  )
  assert.equal((await fetch(artifactsUrl, { method: 'POST' })).status, 405)
  const sameOrigin = await fetch(artifactsUrl, {
    headers: { origin: `http://127.0.0.1:${new URL(base).port}` },
  })
  assert.equal(sameOrigin.status, 200)

  // ── POST install ──
  const installResponse = await postJson(installUrl, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_A,
  })
  assert.equal(installResponse.status, 200)
  const installJson = await installResponse.json()
  assert.equal(installJson.ok, true)
  assert.equal(Object.hasOwn(installJson, 'status'), false)
  assert.equal(installJson.job.id, 'http-1')
  assert.equal(installJson.job.state, 'running')
  assert.equal(installJson.job.root, ROOT_A)
  assert.equal(installer.calls.length, 1)
  assert.equal(installer.calls[0].root, ROOT_A)
  assert.deepEqual(installer.calls[0].slot, { scope: 'server', serviceId: 'java' })

  // 省略 root → defaultRoot。
  const defaultInstall = await postJson(installUrl, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
  })
  assert.equal(defaultInstall.status, 200)
  const defaultInstallJson = await defaultInstall.json()
  assert.equal(defaultInstallJson.ok, true)
  assert.equal(defaultInstallJson.job.root, ROOT_DEFAULT)
  assert.equal(defaultInstallJson.job.id, 'http-2')
  assert.equal(installer.calls.length, 2)

  // 已完成 job 通过 HTTP 取消（幂等）。
  installer.deferreds[1].resolve({ ok: true, message: 'installed default' })
  await flush()
  const cancelDefault = await postJson(cancelUrl, { jobId: 'http-2' })
  assert.equal(cancelDefault.status, 200)
  const cancelDefaultJson = await cancelDefault.json()
  assert.equal(cancelDefaultJson.ok, true)
  assert.equal(cancelDefaultJson.job.state, 'succeeded')
  assert.equal(cancelDefaultJson.job.percent, 100)

  // 运行中 job 取消：先 abort 返回 running，outcome 结算后变 cancelled。
  const cancelRunning = await postJson(cancelUrl, { jobId: 'http-1' })
  assert.equal(cancelRunning.status, 200)
  const cancelRunningJson = await cancelRunning.json()
  assert.equal(cancelRunningJson.ok, true)
  assert.equal(cancelRunningJson.job.state, 'running')
  assert.equal(installer.calls[0].signal.aborted, true)
  installer.deferreds[0].resolve({ ok: false, cancelled: true, message: 'cancelled over http' })
  await flush()
  const cancelAgain = await postJson(cancelUrl, { jobId: 'http-1' })
  assert.equal(cancelAgain.status, 200)
  const cancelAgainJson = await cancelAgain.json()
  assert.equal(cancelAgainJson.ok, true)
  assert.equal(cancelAgainJson.job.state, 'cancelled')
  assert.equal(cancelAgainJson.job.message, 'cancelled over http')

  // install 错误码：未知 provider 404 / 未知 artifact 404 / discover 409 / 非对象 400 /
  // root 白名单 403 / 非法 root 400 / 重复 running 200 同 job。
  const unknownProviderInstall = await postJson(installUrl, {
    providerId: 'no#provider',
    artifactId: 'jdtls',
  })
  assert.equal(unknownProviderInstall.status, 404)
  assert.equal((await unknownProviderInstall.json()).ok, false)
  const unknownArtifactInstall = await postJson(installUrl, {
    providerId: 'java#jdtls',
    artifactId: 'nope',
  })
  assert.equal(unknownArtifactInstall.status, 404)
  assert.match((await unknownArtifactInstall.json()).message, /not declared/)
  const discoverInstall = await postJson(installUrl, {
    providerId: 'java#jdtls',
    artifactId: 'jdk',
  })
  assert.equal(discoverInstall.status, 409)
  assert.match((await discoverInstall.json()).message, /not installable/)
  const deniedRootInstall = await postJson(installUrl, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: ROOT_B,
  })
  assert.equal(deniedRootInstall.status, 403)
  const badRootInstall = await postJson(installUrl, {
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    root: 'relative',
  })
  assert.equal(badRootInstall.status, 400)
  const nonObjectInstall = await postJson(installUrl, '[]')
  assert.equal(nonObjectInstall.status, 400)
  assert.equal((await nonObjectInstall.json()).ok, false)

  // 重复 running 同 key：先确认有一个 running job（http-1 已 cancelled；重新开始）。
  const dup1 = await postJson(installUrl, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(dup1.status, 200)
  const dup1Json = await dup1.json()
  const dup2 = await postJson(installUrl, { providerId: 'java#jdtls', artifactId: 'jdtls', root: ROOT_A })
  assert.equal(dup2.status, 200)
  const dup2Json = await dup2.json()
  assert.equal(dup2Json.job.id, dup1Json.job.id)
  assert.equal(dup2Json.job.state, 'running')
  // 该 job 索引 2。
  installer.deferreds[2].resolve({ ok: true })
  await flush()

  // POST install 围栏。
  const installWith = (body, headers = {}) =>
    fetch(installUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  assert.equal((await installWith({ providerId: 'java#jdtls', artifactId: 'jdtls' }, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await fetch(installUrl, { method: 'POST', body: '{}' })).status, 415)
  assert.equal((await installWith('{bad')).status, 400)
  assert.equal((await installWith('')).status, 400)
  assert.equal((await installWith('[]')).status, 400)
  assert.equal(
    (await installWith({ providerId: 'java#jdtls', artifactId: 'jdtls' }, { origin: 'https://evil.example' })).status,
    403,
  )
  assert.equal(
    (await installWith({ providerId: 'java#jdtls', artifactId: 'jdtls' }, { origin: 'null' })).status,
    403,
  )
  assert.equal(
    (await installWith({ providerId: 'java#jdtls', artifactId: 'jdtls' }, { 'sec-fetch-site': 'cross-site' })).status,
    403,
  )
  assert.equal(
    await statusWithHost(
      installUrl,
      { method: 'POST', headers: { host: 'evil.example', 'content-type': 'application/json' } },
      JSON.stringify({ providerId: 'java#jdtls', artifactId: 'jdtls' }),
    ),
    403,
  )
  assert.equal((await fetch(installUrl)).status, 405)
  const huge = await installWith({
    providerId: 'java#jdtls',
    artifactId: 'jdtls',
    pad: 'x'.repeat(MAX_LANGUAGE_ENDPOINT_BODY_BYTES + 1024),
  })
  assert.equal(huge.status, 413)
  assert.equal((await huge.json()).ok, false)

  // ── POST cancel 错误与围栏 ──
  const unknownJob = await postJson(cancelUrl, { jobId: 'nope' })
  assert.equal(unknownJob.status, 404)
  const unknownJobJson = await unknownJob.json()
  assert.equal(unknownJobJson.ok, false)
  assert.equal(Object.hasOwn(unknownJobJson, 'status'), false)
  assert.equal((await postJson(cancelUrl, {})).status, 400)
  assert.equal((await postJson(cancelUrl, '[]')).status, 400)
  assert.equal((await postJson(cancelUrl, '{bad')).status, 400)
  assert.equal(
    (await fetch(cancelUrl, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ jobId: 'http-1' }),
    })).status,
    415,
  )
  assert.equal(
    (await postJson(cancelUrl, { jobId: 'http-1' }, { headers: { origin: 'https://evil.example' } })).status,
    403,
  )
  assert.equal(
    (await postJson(cancelUrl, { jobId: 'http-1' }, { headers: { origin: 'null' } })).status,
    403,
  )
  assert.equal(
    (await postJson(cancelUrl, { jobId: 'http-1' }, { headers: { 'sec-fetch-site': 'cross-site' } })).status,
    403,
  )
  assert.equal(
    await statusWithHost(
      cancelUrl,
      { method: 'POST', headers: { host: 'evil.example', 'content-type': 'application/json' } },
      JSON.stringify({ jobId: 'http-1' }),
    ),
    403,
  )
  assert.equal((await fetch(cancelUrl)).status, 405)
  const hugeCancel = await postJson(cancelUrl, {
    jobId: 'http-1',
    pad: 'x'.repeat(MAX_LANGUAGE_ENDPOINT_BODY_BYTES + 1024),
  })
  assert.equal(hugeCancel.status, 413)

  // 同源 Origin 的正常 POST 可用，且响应头带 no-store / nosniff。
  const okOriginInstall = await postJson(
    installUrl,
    { providerId: 'java#jdtls', artifactId: 'jdtls' },
    { headers: { origin: `http://127.0.0.1:${new URL(base).port}` } },
  )
  assert.equal(okOriginInstall.status, 200)
  assert.equal(okOriginInstall.headers.get('cache-control'), 'no-store')
  assert.equal(okOriginInstall.headers.get('x-content-type-options'), 'nosniff')
  const okOriginJson = await okOriginInstall.json()
  assert.equal(okOriginJson.ok, true)
  // 清理：取消该 job 触发的 abort（其 deferred 留在 pending，不影响进程退出）。
  const okOriginCancel = await postJson(cancelUrl, { jobId: okOriginJson.job.id })
  assert.equal(okOriginCancel.status, 200)

  // 卸载：3 条路由摘除；重复调用 disposer 安全；之后 404。
  disposeRoutes()
  disposeRoutes()
  assert.deepEqual([...webServer.routes.keys()], [])
  assert.equal((await fetch(artifactsUrl)).status, 404)
  assert.equal((await postJson(installUrl, {})).status, 404)
  assert.equal((await postJson(cancelUrl, {})).status, 404)
})
