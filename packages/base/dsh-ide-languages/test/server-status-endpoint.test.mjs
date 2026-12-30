/**
 * W8：语言服务状态 / 日志 / 启停 HTTP 端点测试（真实 node:http + WebServerRouteLike）。
 *
 * 覆盖：
 * - GET /devtools-languages/servers：ready/starting 会话行（多 root、pid、languageId）、
 *   无会话失败行（message/code/logTail）、disabled、stopped 汇总；不列非 language-server；
 *   ?root= 白名单过滤、?sessionId= 传给 allowedRoots、非法 root 400/403；
 * - GET /devtools-languages/server-logs：旧 → 新日志、失败 tail 合并去重、root 过滤、
 *   未知 / 非 language-server / 缺 providerId 的可读失败；
 * - POST /devtools-languages/server-action：stop 调用 engine 清理会话 + 清失败 + 记住停止；
 *   start / restart 立即启动或重建（stub engine）；缺 root / 禁用 / 非法参数拒绝；
 *   未知 / 非 language-server / 非法 action / 非法 root 拒绝；
 * - 安全围栏：Host / Origin / sec-fetch-site / 方法 / content-type / 坏 JSON / 过大 body；
 * - 卸载摘除全部 3 条路由。
 */
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import {
  makeFeatureDescriptor,
  makeImplementation,
} from './host-helpers.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)
const {
  ServerStatusEndpoint,
  registerServerStatusRoutes,
  LANGUAGE_SERVERS_ROUTE,
  LANGUAGE_SERVER_ACTION_ROUTE,
  LANGUAGE_SERVER_LOGS_ROUTE,
} = await import(`${libBase}host/server-status-endpoint.js`)
const { MAX_LANGUAGE_ENDPOINT_BODY_BYTES } = await import(`${libBase}host/remote.js`)

const ROOT_A = '/ws/a'
const ROOT_B = '/ws/b'
const ROOT_C = '/ws/c'

function makePlatform() {
  const platform = new LanguagePlatform()
  const registerLs = (id) => {
    const descriptor = makeFeatureDescriptor({ id, role: 'language-server', features: ['hover'] })
    platform.registerProvider({
      descriptor,
      implementation: makeImplementation(descriptor, {
        async resolveServer() {
          return undefined
        },
      }),
    })
    return descriptor
  }
  const server = registerLs('pack#server')
  const idle = registerLs('pack#idle')
  const disabled = registerLs('pack#disabled')
  platform.setProviderEnabled(disabled.id, false)
  const tool = makeFeatureDescriptor({ id: 'pack#tool', role: 'formatter', features: ['formatting'] })
  platform.registerProvider({
    descriptor: tool,
    implementation: makeImplementation(tool, {
      async format() {
        return []
      },
    }),
  })
  return { platform, server, idle, disabled, tool }
}

function makeFakeEngine() {
  const state = {
    sessions: [],
    failures: [],
    logs: new Map(),
    disposeCalls: [],
    clearCalls: [],
    suspendCalls: [],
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
      if (root !== undefined) {
        return [...(state.logs.get(JSON.stringify([providerId, root])) ?? [])]
      }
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
    suspendProvider(providerId, root) {
      state.suspendCalls.push({ providerId, root })
    },
    clearSuspension() {},
    knownRootsOf(providerId) {
      const roots = new Set()
      for (const session of state.sessions) {
        if (session.providerId === providerId) roots.add(session.root)
      }
      for (const failure of state.failures) {
        if (failure.providerId === providerId) roots.add(failure.root)
      }
      return [...roots]
    },
  }
}

function startStatusServer(t, endpoint) {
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
  const disposeRoutes = registerServerStatusRoutes(webServer, endpoint)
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
      resolveStart({ base: `http://127.0.0.1:${String(address.port)}`, webServer, disposeRoutes })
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

// ───────────────────────────── GET /servers ─────────────────────────────

test('GET servers：会话（多 root）/ 失败 / disabled / stopped；root 白名单过滤与 sessionId 透传', async (t) => {
  const { platform, server, idle, disabled, tool } = makePlatform()
  const engine = makeFakeEngine()
  engine.state.sessions = [
    {
      providerId: server.id,
      root: ROOT_A,
      languageId: 'fake',
      state: 'ready',
      pid: 111,
      effectiveFeatures: [],
    },
    {
      providerId: server.id,
      root: ROOT_B,
      languageId: 'fake',
      state: 'starting',
      effectiveFeatures: [],
    },
  ]
  engine.state.failures = [
    {
      providerId: server.id,
      root: ROOT_C,
      domain: 'lsp',
      code: 'provider-failed',
      message: 'server failed to start',
      logTail: 'tail-c',
      at: 10,
    },
    // disabled provider 即使有失败记录也只显示 disabled。
    {
      providerId: disabled.id,
      root: ROOT_A,
      domain: 'lsp',
      code: 'provider-failed',
      message: 'old failure',
      at: 5,
    },
  ]
  const seenAllowed = []
  const endpoint = new ServerStatusEndpoint({
    platform,
    engine,
    allowedRoots: (input) => {
      seenAllowed.push(input)
      return [ROOT_A, ROOT_B, ROOT_C]
    },
  })
  const { base } = await startStatusServer(t, endpoint)

  const response = await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  const json = await response.json()
  assert.equal(json.ok, true)
  const byProvider = (providerId) => json.servers.filter((row) => row.providerId === providerId)
  const serverRows = byProvider(server.id)
  assert.equal(serverRows.length, 3)
  const ready = serverRows.find((row) => row.root === ROOT_A)
  assert.deepEqual(ready, {
    providerId: server.id,
    root: ROOT_A,
    languageId: 'fake',
    state: 'ready',
    healthy: true,
    pid: 111,
  })
  const starting = serverRows.find((row) => row.root === ROOT_B)
  assert.deepEqual(starting, {
    providerId: server.id,
    root: ROOT_B,
    languageId: 'fake',
    state: 'starting',
    healthy: false,
  })
  const failed = serverRows.find((row) => row.root === ROOT_C)
  assert.deepEqual(failed, {
    providerId: server.id,
    root: ROOT_C,
    state: 'failed',
    healthy: false,
    message: 'server failed to start',
    code: 'provider-failed',
    logTail: 'tail-c',
  })
  assert.deepEqual(byProvider(idle.id), [{ providerId: idle.id, state: 'stopped', healthy: false }])
  assert.deepEqual(byProvider(disabled.id), [{ providerId: disabled.id, state: 'disabled', healthy: false }])
  assert.deepEqual(byProvider(tool.id), [], '非 language-server 不出现')

  // root 过滤：只出该 root 的会话 / 失败；无会话的 provider 给带过滤 root 的 stopped。
  const listA = await (await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}?root=${encodeURIComponent(ROOT_A)}&sessionId=s1`)).json()
  assert.equal(listA.ok, true)
  assert.deepEqual(by(listA).server, [
    {
      providerId: server.id,
      root: ROOT_A,
      languageId: 'fake',
      state: 'ready',
      healthy: true,
      pid: 111,
    },
  ])
  assert.deepEqual(by(listA).idle, [{ providerId: idle.id, root: ROOT_A, state: 'stopped', healthy: false }])
  assert.deepEqual(by(listA).disabled, [{ providerId: disabled.id, root: ROOT_A, state: 'disabled', healthy: false }])
  assert.deepEqual(seenAllowed.at(-1), { root: ROOT_A, sessionId: 's1' })

  const listC = await (await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}?root=${encodeURIComponent(ROOT_C)}`)).json()
  assert.equal(listC.ok, true)
  assert.deepEqual(by(listC).server, [
    {
      providerId: server.id,
      root: ROOT_C,
      state: 'failed',
      healthy: false,
      message: 'server failed to start',
      code: 'provider-failed',
      logTail: 'tail-c',
    },
  ])

  // 非法 root：语法错误 400；不在白名单 403（body 是可读 {ok:false,message}，无 status 字段）。
  const badSyntax = await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}?root=relative/ws`)
  assert.equal(badSyntax.status, 400)
  const badSyntaxJson = await badSyntax.json()
  assert.equal(badSyntaxJson.ok, false)
  assert.match(badSyntaxJson.message, /absolute workspace path/)
  assert.equal(Object.hasOwn(badSyntaxJson, 'status'), false)

  const badAllowed = await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}?root=${encodeURIComponent('/ws/elsewhere')}`)
  assert.equal(badAllowed.status, 403)
  const badAllowedJson = await badAllowed.json()
  assert.equal(badAllowedJson.ok, false)
  assert.match(badAllowedJson.message, /not an allowed workspace/)
  assert.equal(Object.hasOwn(badAllowedJson, 'status'), false)

  platform.dispose()
})

// ───────────────────────────── GET /server-logs ─────────────────────────────

test('GET server-logs：旧 → 新、失败 tail 合并去重、root 过滤与错误请求', async (t) => {
  const { platform, server, tool } = makePlatform()
  const engine = makeFakeEngine()
  const logA = [
    'line-1',
    'line-2',
    '[lsp:pack#server] stderr: boom',
  ]
  engine.state.logs.set(JSON.stringify([server.id, ROOT_A]), logA)
  engine.state.logs.set(JSON.stringify([server.id, ROOT_B]), ['b-1', 'b-2'])
  engine.state.failures = [
    {
      providerId: server.id,
      root: ROOT_A,
      domain: 'lsp',
      code: 'provider-failed',
      message: 'failed A',
      logTail: 'boom\nnew-tail',
      at: 20,
    },
    {
      providerId: server.id,
      root: ROOT_B,
      domain: 'lsp',
      code: 'provider-failed',
      message: 'failed B',
      logTail: 'tail-b',
      at: 10,
    },
  ]
  const endpoint = new ServerStatusEndpoint({
    platform,
    engine,
    allowedRoots: () => [ROOT_A, ROOT_B],
  })
  const { base } = await startStatusServer(t, endpoint)
  const logsUrl = (query) => `${base}${LANGUAGE_SERVER_LOGS_ROUTE}?${query}`

  // 固定旧 → 新；tail 的 'boom' 已被环里 '[lsp:...] stderr: boom' 覆盖（去重），new-tail 追加。
  const response = await fetch(logsUrl(`providerId=${encodeURIComponent(server.id)}&root=${encodeURIComponent(ROOT_A)}`))
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.deepEqual(json, {
    ok: true,
    providerId: server.id,
    root: ROOT_A,
    lines: ['line-1', 'line-2', '[lsp:pack#server] stderr: boom', 'new-tail'],
  })

  // root B 只返回 B 的环 + B 的 tail。
  const jsonB = await (await fetch(logsUrl(`providerId=${encodeURIComponent(server.id)}&root=${encodeURIComponent(ROOT_B)}`))).json()
  assert.deepEqual(jsonB.lines, ['b-1', 'b-2', 'tail-b'])
  assert.equal(jsonB.root, ROOT_B)

  // 不带 root：聚合该 provider 所有 root 的环，并用最近失败（at 最大 = A）的 tail 去重合并。
  const jsonAll = await (await fetch(logsUrl(`providerId=${encodeURIComponent(server.id)}`))).json()
  assert.equal(jsonAll.ok, true)
  assert.equal(jsonAll.providerId, server.id)
  assert.equal(Object.hasOwn(jsonAll, 'root'), false)
  assert.deepEqual(jsonAll.lines, ['line-1', 'line-2', '[lsp:pack#server] stderr: boom', 'b-1', 'b-2', 'new-tail'])

  // 错误请求：缺失 / 空 providerId、未知 provider、非 language-server、非法 root。
  const missing = await fetch(logsUrl(''))
  assert.equal(missing.status, 400)
  const missingJson = await missing.json()
  assert.equal(missingJson.ok, false)
  assert.match(missingJson.message, /providerId must be a non-empty string/)
  assert.equal(Object.hasOwn(missingJson, 'status'), false)

  const unknown = await fetch(logsUrl('providerId=pack%23missing'))
  assert.equal(unknown.status, 404)
  assert.equal((await unknown.json()).ok, false)

  const wrongRole = await fetch(logsUrl(`providerId=${encodeURIComponent(tool.id)}`))
  assert.equal(wrongRole.status, 400)
  const wrongRoleJson = await wrongRole.json()
  assert.equal(wrongRoleJson.ok, false)
  assert.match(wrongRoleJson.message, /not a language-server provider/)

  const badRoot = await fetch(logsUrl(`providerId=${encodeURIComponent(server.id)}&root=${encodeURIComponent('/ws/nope')}`))
  assert.equal(badRoot.status, 403)
  assert.equal((await badRoot.json()).ok, false)

  // 围栏：GET 的 Host / Origin / 跨站 / 方法。
  assert.equal(
    await statusWithHost(logsUrl(`providerId=${encodeURIComponent(server.id)}`), {
      headers: { host: 'evil.example' },
    }),
    403,
  )
  assert.equal(
    (await fetch(logsUrl(`providerId=${encodeURIComponent(server.id)}`), {
      headers: { origin: 'https://evil.example' },
    })).status,
    403,
  )
  assert.equal(
    (await fetch(logsUrl(`providerId=${encodeURIComponent(server.id)}`), {
      headers: { 'sec-fetch-site': 'cross-site' },
    })).status,
    403,
  )
  assert.equal(
    (await fetch(logsUrl(`providerId=${encodeURIComponent(server.id)}`), { method: 'POST' })).status,
    405,
  )
  platform.dispose()
})

// ───────────────────────────── POST /server-action ─────────────────────────────

test('POST server-action：restart / stop 清理对应会话与最近失败；非法请求拒绝；卸载', async (t) => {
  const { platform, server, tool } = makePlatform()
  const engine = makeFakeEngine()
  engine.state.sessions = [
    { providerId: server.id, root: ROOT_A, languageId: 'fake', state: 'ready', effectiveFeatures: [] },
    { providerId: server.id, root: ROOT_B, languageId: 'fake', state: 'ready', effectiveFeatures: [] },
  ]
  engine.state.failures = [
    {
      providerId: server.id,
      root: ROOT_A,
      domain: 'lsp',
      code: 'provider-failed',
      message: 'a failed',
      at: 1,
    },
    {
      providerId: server.id,
      root: ROOT_B,
      domain: 'lsp',
      code: 'provider-failed',
      message: 'b failed',
      at: 2,
    },
  ]
  const endpoint = new ServerStatusEndpoint({
    platform,
    engine,
    allowedRoots: () => [ROOT_A, ROOT_B],
  })
  const { base, webServer, disposeRoutes } = await startStatusServer(t, endpoint)
  const post = (body, init = {}) =>
    fetch(`${base}${LANGUAGE_SERVER_ACTION_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...init,
    })

  // stop root A：只清理 A 的会话 + 最近失败；B 保留。
  const stopA = await post({ action: 'stop', providerId: server.id, root: ROOT_A })
  assert.equal(stopA.status, 200)
  assert.deepEqual(await stopA.json(), { ok: true })
  assert.deepEqual(engine.state.disposeCalls, [{ providerId: server.id, root: ROOT_A }])
  assert.deepEqual(engine.state.clearCalls, [{ providerId: server.id, root: ROOT_A }])
  assert.deepEqual(engine.state.suspendCalls, [{ providerId: server.id, root: ROOT_A }])
  assert.deepEqual(engine.state.sessions.map((session) => session.root), [ROOT_B])
  assert.deepEqual(engine.state.failures.map((failure) => failure.root), [ROOT_B])

  // restart 不带 root：清理该 provider 全部剩余会话 + 失败。
  const restartAll = await post({ action: 'restart', providerId: server.id })
  assert.equal(restartAll.status, 200)
  assert.deepEqual(await restartAll.json(), { ok: true })
  assert.deepEqual(engine.state.disposeCalls.at(-1), { providerId: server.id, root: null })
  assert.deepEqual(engine.state.clearCalls.at(-1), { providerId: server.id, root: null })
  assert.equal(engine.state.sessions.length, 0)
  assert.equal(engine.state.failures.length, 0)

  const callsBefore = engine.state.disposeCalls.length

  // 未知 provider / 非 language-server → 404，且不动 engine。
  const unknown = await post({ action: 'restart', providerId: 'pack#missing' })
  assert.equal(unknown.status, 404)
  const unknownJson = await unknown.json()
  assert.equal(unknownJson.ok, false)
  assert.match(unknownJson.message, /not registered/)
  assert.equal(Object.hasOwn(unknownJson, 'status'), false)

  const wrongRole = await post({ action: 'restart', providerId: tool.id })
  assert.equal(wrongRole.status, 404)
  const wrongRoleJson = await wrongRole.json()
  assert.equal(wrongRoleJson.ok, false)
  assert.match(wrongRoleJson.message, /not a language-server provider/)

  // 非法 action / providerId / root → 400 / 403，且不调用 engine。
  for (const body of [
    { action: 'toggle', providerId: server.id },
    { action: 'restart', providerId: '' },
    { action: 'restart' },
    { action: 'restart', providerId: server.id, root: 'relative/ws' },
  ]) {
    const response = await post(body)
    assert.equal(response.status, 400, JSON.stringify(body))
    const json = await response.json()
    assert.equal(json.ok, false)
    assert.equal(typeof json.message, 'string')
  }
  const badRoot = await post({ action: 'stop', providerId: server.id, root: '/ws/elsewhere' })
  assert.equal(badRoot.status, 403)
  assert.equal((await badRoot.json()).ok, false)
  assert.equal(engine.state.disposeCalls.length, callsBefore)

  // 安全围栏：Host / Origin / 跨站 / 方法 / content-type / 坏 JSON / 非对象 / 过大 body。
  assert.equal(
    await statusWithHost(
      `${base}${LANGUAGE_SERVER_ACTION_ROUTE}`,
      {
        method: 'POST',
        headers: { host: 'evil.example', 'content-type': 'application/json' },
      },
      JSON.stringify({ action: 'restart', providerId: server.id }),
    ),
    403,
  )
  assert.equal(
    (await post({ action: 'restart', providerId: server.id }, { headers: { 'content-type': 'application/json', origin: 'https://evil.example' } })).status,
    403,
  )
  assert.equal(
    (await post({ action: 'restart', providerId: server.id }, { headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } })).status,
    403,
  )
  assert.equal((await fetch(`${base}${LANGUAGE_SERVER_ACTION_ROUTE}`)).status, 405)
  assert.equal(
    (await fetch(`${base}${LANGUAGE_SERVER_ACTION_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })).status,
    415,
  )
  assert.equal((await post({ action: 'restart', providerId: server.id }, { body: '{bad' })).status, 400)
  assert.equal((await post({ action: 'restart', providerId: server.id }, { body: '' })).status, 400)
  assert.equal((await post([], { body: '[]' })).status, 400)
  const huge = await post(
    { action: 'restart', providerId: server.id, pad: 'x'.repeat(MAX_LANGUAGE_ENDPOINT_BODY_BYTES + 1024) },
  )
  assert.equal(huge.status, 413)
  assert.equal((await huge.json()).ok, false)

  // 卸载后 3 条路由全部摘除。
  disposeRoutes()
  assert.deepEqual([...webServer.routes.keys()], [])
  assert.equal((await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}`)).status, 404)
  assert.equal((await fetch(`${base}${LANGUAGE_SERVER_LOGS_ROUTE}?providerId=x`)).status, 404)
  assert.equal(
    (await fetch(`${base}${LANGUAGE_SERVER_ACTION_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).status,
    404,
  )
  platform.dispose()
})

test('POST server-action：start 立即启动并透传 languageId；缺 root / disabled / 非法 languageId 拒绝', async () => {
  const { platform, server, disabled } = makePlatform()
  const engine = makeFakeEngine()
  const started = []
  engine.startProvider = async (provider, input) => {
    started.push({
      providerId: provider.id,
      ...input,
    })
    engine.state.sessions.push({
      providerId: provider.id,
      root: input.root,
      ...(input.languageId === undefined ? {} : { languageId: input.languageId }),
      state: 'ready',
      effectiveFeatures: [],
    })
  }
  const endpoint = new ServerStatusEndpoint({
    platform,
    engine,
    allowedRoots: () => [ROOT_A],
  })

  const ok = await endpoint.serverAction({
    action: 'start',
    providerId: server.id,
    root: ROOT_A,
    languageId: 'python',
  })
  assert.deepEqual(ok, { ok: true })
  assert.deepEqual(started, [{ providerId: server.id, root: ROOT_A, languageId: 'python' }])

  const noRoot = await endpoint.serverAction({ action: 'start', providerId: server.id })
  assert.equal(noRoot.ok, false)
  assert.equal(noRoot.status, 400)
  assert.match(noRoot.message, /requires a workspace root/)

  for (const languageId of ['', '   ', 42]) {
    const badLanguage = await endpoint.serverAction({
      action: 'start',
      providerId: server.id,
      root: ROOT_A,
      languageId,
    })
    assert.equal(badLanguage.ok, false, JSON.stringify(languageId))
    assert.equal(badLanguage.status, 400)
  }

  const disabledStart = await endpoint.serverAction({
    action: 'start',
    providerId: disabled.id,
    root: ROOT_A,
  })
  assert.equal(disabledStart.ok, false)
  assert.equal(disabledStart.status, 409)
  assert.match(disabledStart.message, /disabled/)
  assert.equal(started.length, 1, '被拒绝的 start 不调用引擎')
  platform.dispose()
})

test('GET servers：无 engine 失败时回退读平台 providerStatus 的 failed / disabled 状态', async (t) => {
  const { platform, server, disabled } = makePlatform()
  platform.reportProviderHealth(server.id, {
    healthy: false,
    failure: { domain: 'lifecycle', code: 'provider-failed', message: 'backend unhealthy' },
  })
  const endpoint = new ServerStatusEndpoint({ platform })
  const { base } = await startStatusServer(t, endpoint)
  const json = await (await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}`)).json()
  assert.equal(json.ok, true)
  const failed = json.servers.find((row) => row.providerId === server.id)
  assert.deepEqual(failed, {
    providerId: server.id,
    state: 'failed',
    healthy: false,
    message: 'backend unhealthy',
    code: 'provider-failed',
  })
  assert.equal(json.servers.find((row) => row.providerId === disabled.id).state, 'disabled')
  platform.dispose()
})

test('GET servers：只带 sessionId 时按会话 root 过滤；项目层 enabled=false 显示为 disabled', async (t) => {
  const { platform, server, idle } = makePlatform()
  platform.setSettings(server.id, 'project', { enabled: false }, ROOT_A)
  const engine = makeFakeEngine()
  engine.state.sessions = [
    {
      providerId: server.id,
      root: ROOT_A,
      languageId: 'fake',
      state: 'ready',
      effectiveFeatures: [],
    },
    {
      providerId: server.id,
      root: ROOT_B,
      languageId: 'fake',
      state: 'ready',
      effectiveFeatures: [],
    },
  ]
  const seenSessions = []
  const endpoint = new ServerStatusEndpoint({
    platform,
    engine,
    sessionRoot: (sessionId) => {
      seenSessions.push(sessionId)
      return sessionId === 'session-a' ? ROOT_A : undefined
    },
  })
  const { base } = await startStatusServer(t, endpoint)

  const jsonA = await (await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}?sessionId=session-a`)).json()
  assert.equal(jsonA.ok, true)
  assert.ok(seenSessions.includes('session-a'))
  assert.deepEqual(by(jsonA).server, [
    {
      providerId: server.id,
      root: ROOT_A,
      state: 'disabled',
      healthy: false,
      projectDisabled: true,
    },
  ])
  assert.deepEqual(by(jsonA).idle, [
    { providerId: idle.id, root: ROOT_A, state: 'stopped', healthy: false },
  ])

  // 同一 provider 在另一个 root 仍然正常（项目层 disabled 只作用于 ROOT_A）。
  const jsonB = await (
    await fetch(`${base}${LANGUAGE_SERVERS_ROUTE}?root=${encodeURIComponent(ROOT_B)}`)
  ).json()
  assert.equal(jsonB.ok, true)
  assert.deepEqual(by(jsonB).server, [
    {
      providerId: server.id,
      root: ROOT_B,
      languageId: 'fake',
      state: 'ready',
      healthy: true,
    },
  ])
  platform.dispose()
})

test('POST server-action：disable-project / enable-project 经会话 root 调用设置回调', async (t) => {
  const { platform, server } = makePlatform()
  const calls = []
  const endpoint = new ServerStatusEndpoint({
    platform,
    sessionRoot: (sessionId) => (sessionId === 'session-a' ? ROOT_A : undefined),
    onProjectEnabledChange: async (info) => {
      calls.push(info)
      return { ok: true }
    },
  })
  const { base } = await startStatusServer(t, endpoint)

  const disable = await fetch(`${base}${LANGUAGE_SERVER_ACTION_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable-project', providerId: server.id, sessionId: 'session-a' }),
  })
  assert.equal(disable.status, 200)
  assert.deepEqual(await disable.json(), { ok: true })

  const enable = await fetch(`${base}${LANGUAGE_SERVER_ACTION_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'enable-project', providerId: server.id, root: ROOT_A }),
  })
  assert.equal(enable.status, 200)
  assert.deepEqual(await enable.json(), { ok: true })
  assert.deepEqual(calls, [
    { providerId: server.id, root: ROOT_A, enabled: false },
    { providerId: server.id, root: ROOT_A, enabled: true },
  ])

  const missingRoot = await fetch(`${base}${LANGUAGE_SERVER_ACTION_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable-project', providerId: server.id }),
  })
  assert.equal(missingRoot.status, 400)
  platform.dispose()
})

function by(json) {
  return {
    server: json.servers.filter((row) => row.providerId === 'pack#server'),
    idle: json.servers.filter((row) => row.providerId === 'pack#idle'),
    disabled: json.servers.filter((row) => row.providerId === 'pack#disabled'),
  }
}
