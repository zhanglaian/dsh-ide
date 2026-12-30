/**
 * 注册表路由单测（围栏 / GET / SSE / report 校验与限速）。
 *
 * 用**假 webServer + 假 req/res**：这三条路由是裸 HTTP（不经网关），
 * 安全边界全靠自己写，必须能把"Host 不对 / 没头 / 方法不对 → 404"钉死。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const lib = '../lib/'
const { PortsRegistry } = await import(`${lib}registry.js`)
const {
  registerPortsRoutes,
  parseReport,
  PORTS_PATH,
  PORTS_EVENTS_PATH,
  PORTS_REPORT_PATH,
  MAX_SSE_SUBSCRIBERS,
} = await import(`${lib}routes.js`)

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

/**
 * 假响应：够 routes.ts 用到的那几个成员。
 * @returns {object} 假 res。
 */
function makeResponse() {
  const listeners = new Map()
  const chunks = []
  return {
    headersSent: false,
    writableEnded: false,
    status: 0,
    headers: {},
    chunks,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
      this.headersSent = true
    },
    write(chunk) {
      chunks.push(String(chunk))
      return true
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(String(chunk))
      this.writableEnded = true
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener()
    },
    body() {
      return chunks.join('')
    },
    json() {
      return JSON.parse(chunks.join(''))
    },
  }
}

/**
 * 假请求：headers/method 直接给；body 在监听器注册完之后再发。
 * @param {object} options - method / url / headers / body。
 * @returns {object} 假 req。
 */
function makeRequest(options = {}) {
  const listeners = new Map()
  const request = {
    method: options.method ?? 'GET',
    url: options.url ?? '/',
    headers: options.headers ?? {},
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
    },
    fire(event, value) {
      for (const listener of listeners.get(event) ?? []) listener(value)
    },
    feed(body) {
      setImmediate(() => {
        if (body !== undefined) request.fire('data', Buffer.from(body))
        request.fire('end')
      })
    },
    emit(event, value) {
      for (const listener of listeners.get(event) ?? []) listener(value)
    },
  }
  return request
}

/** 正常请求头（回环 Host + 围栏头）。 */
const GOOD_HEADERS = { host: '127.0.0.1:3080', 'x-dsh-remote': '1' }

/**
 * 装一套路由。
 * @param {object} [registryOptions] - 注册表覆盖项。
 * @returns {object} webServer 假件、注册表、请求辅助。
 */
function setup(registryOptions = {}) {
  const registry = new PortsRegistry({
    now: () => 1000,
    verify: registryOptions.verify ?? (async () => '127.0.0.1'),
    instanceId: 'test-instance',
  })
  const routes = new Map()
  const webServer = {
    host: '127.0.0.1',
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const dispose = registerPortsRoutes(webServer, { registry })
  return {
    registry,
    routes,
    dispose,
    /**
     * 调一条路由。
     * @param path - 路由路径。
     * @param request - 假请求。
     * @returns {object} 假响应。
     */
    async call(path, request) {
      const route = routes.get(path)
      assert.ok(route !== undefined, `route ${path} registered`)
      const response = makeResponse()
      await route.handler(request, response)
      return response
    },
  }
}

/**
 * 发一个 report（自动喂 body）。
 * @param env - setup 的返回值。
 * @param payload - JSON 负载（字符串则原样发）。
 * @param headers - 覆盖请求头。
 * @returns {object} 假响应。
 */
async function postReport(env, payload, headers = {}) {
  const request = makeRequest({
    method: 'POST',
    headers: { ...GOOD_HEADERS, 'content-type': 'application/json', ...headers },
  })
  request.feed(typeof payload === 'string' ? payload : JSON.stringify(payload))
  return env.call(PORTS_REPORT_PATH, request)
}

process.stdout.write('\n── 围栏 ──\n')

await check('注册了三条路由', async () => {
  const env = setup()
  assert.ok(env.routes.has(PORTS_PATH))
  assert.ok(env.routes.has(PORTS_EVENTS_PATH))
  assert.ok(env.routes.has(PORTS_REPORT_PATH))
  env.dispose()
})

await check('★ 三条路由显式 auth:"anonymous"（0.3 默认 required 会 401 掉无 Cookie 客户端）', async () => {
  const env = setup()
  for (const path of [PORTS_PATH, PORTS_EVENTS_PATH, PORTS_REPORT_PATH]) {
    const route = env.routes.get(path)
    assert.ok(route !== undefined, `route ${path} registered`)
    assert.equal(route.auth, 'anonymous', `${path} 必须显式匿名；围栏由 handler 里的 gate 负责`)
  }
  env.dispose()
})

await check('★ 非回环 Host / 缺 X-DSH-Remote / 方法不对 → 统一 404', async () => {
  const env = setup()
  const cases = [
    { headers: { host: 'evil.com', 'x-dsh-remote': '1' } },
    { headers: { host: '127.0.0.1:3080' } },
    { headers: { host: '127.0.0.1:3080', 'x-dsh-remote': '' } },
  ]
  for (const item of cases) {
    const response = await env.call(PORTS_PATH, makeRequest({ method: 'GET', headers: item.headers }))
    assert.equal(response.status, 404)
  }
  const wrongMethod = await env.call(PORTS_PATH, makeRequest({ method: 'POST', headers: GOOD_HEADERS }))
  assert.equal(wrongMethod.status, 404)
  env.dispose()
})

await check('回环 Host 带端口 / localhost / [::1] 都放行', async () => {
  const env = setup()
  for (const host of ['127.0.0.1:3080', 'localhost:3080', '[::1]:3080', '::1']) {
    const response = await env.call(PORTS_PATH, makeRequest({ method: 'GET', headers: { ...GOOD_HEADERS, host } }))
    assert.equal(response.status, 200, `host ${host}`)
  }
  env.dispose()
})

process.stdout.write('\n── GET /ports ──\n')

await check('返回完整快照（§3 字段齐全）', async () => {
  const env = setup()
  await env.registry.assert(5173, { owner: 'terminal', label: 'web-shop · 终端', source: 'terminal-output' })
  const response = await env.call(PORTS_PATH, makeRequest({ method: 'GET', headers: GOOD_HEADERS }))
  const snapshot = response.json()
  assert.equal(snapshot.schemaVersion, 1)
  assert.equal(snapshot.instanceId, 'test-instance')
  assert.equal(snapshot.ports.length, 1)
  assert.equal(snapshot.ports[0].port, 5173)
  env.dispose()
})

process.stdout.write('\n── SSE /ports/events ──\n')

await check('★ 连接即发 snapshot，后续 upsert / remove 各一帧', async () => {
  const env = setup()
  const request = makeRequest({ method: 'GET', headers: GOOD_HEADERS })
  const response = makeResponse()
  await env.routes.get(PORTS_EVENTS_PATH).handler(request, response)
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'text/event-stream; charset=utf-8')
  assert.match(response.body(), /^event: snapshot\nid: 0\ndata: \{/u)

  await env.registry.assert(5173, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  assert.match(response.body(), /event: upsert\nid: 1\n/u)

  env.registry.remove(5173)
  assert.match(response.body(), /event: remove\nid: 2\ndata: \{"revision":2,"port":5173\}/u)

  response.emit('close')
  env.dispose()
})

await check('★ 订阅者上限 16，超出 503', async () => {
  const env = setup()
  const responses = []
  for (let index = 0; index < MAX_SSE_SUBSCRIBERS; index++) {
    const response = makeResponse()
    await env.routes.get(PORTS_EVENTS_PATH).handler(makeRequest({ method: 'GET', headers: GOOD_HEADERS }), response)
    responses.push(response)
  }
  const overflow = makeResponse()
  await env.routes.get(PORTS_EVENTS_PATH).handler(makeRequest({ method: 'GET', headers: GOOD_HEADERS }), overflow)
  assert.equal(overflow.status, 503)
  for (const response of responses) response.emit('close')
  env.dispose()
})

await check('连接关闭后不再写帧（res.on("close") 清理）', async () => {
  const env = setup()
  const response = makeResponse()
  await env.routes.get(PORTS_EVENTS_PATH).handler(makeRequest({ method: 'GET', headers: GOOD_HEADERS }), response)
  const before = response.body().length
  response.emit('close')
  await env.registry.assert(5173, { owner: 'terminal', label: '终端', source: 'terminal-output' })
  assert.equal(response.body().length, before)
  env.dispose()
})

process.stdout.write('\n── POST /ports/report ──\n')

await check('非 JSON content-type → 404', async () => {
  const env = setup()
  const response = await postReport(env, { terminalId: 'pty-1', port: 5173, source: 'terminal-output' }, {
    'content-type': 'text/plain',
  })
  assert.equal(response.status, 404)
  env.dispose()
})

await check('非法载荷 → accepted:false / invalid', async () => {
  const env = setup()
  for (const payload of ['not json', { terminalId: '', port: 5173, source: 'terminal-output' }, { terminalId: 'a', port: 0, source: 'terminal-output' }, { terminalId: 'a', port: 5173, source: 'run-port' }]) {
    const response = await postReport(env, payload)
    assert.deepEqual(response.json(), { accepted: false, reason: 'invalid' })
  }
  env.dispose()
})

await check('★ host 侧 TCP 验证不通过 → accepted:false / not-listening，不入表', async () => {
  const env = setup({ verify: async () => undefined })
  const response = await postReport(env, { terminalId: 'pty-1', port: 5173, source: 'terminal-output', evidence: 'Local: http://localhost:5173/' })
  assert.deepEqual(response.json(), { accepted: false, reason: 'not-listening' })
  assert.equal(env.registry.snapshot().ports.length, 0)
  env.dispose()
})

await check('★ 验证通过 → 入表，标签用 cwd 尾名 / terminalId', async () => {
  const env = setup()
  const withCwd = await postReport(env, {
    terminalId: 'pty-1',
    port: 5173,
    source: 'terminal-output',
    evidence: 'Local: http://localhost:5173/',
    cwd: '/work/web-shop',
  })
  assert.deepEqual(withCwd.json(), { accepted: true })
  const port = env.registry.snapshot().ports[0]
  assert.equal(port.label, 'web-shop · 终端')
  assert.equal(port.source, 'terminal-output')
  assert.equal(port.terminalId, 'pty-1')

  const other = await postReport(env, { terminalId: 'pty-2', port: 8081, source: 'project-config' })
  assert.deepEqual(other.json(), { accepted: true })
  env.dispose()
})

await check('★ 上报带 cwd → host 顺手读该目录配置端口（P2 不可用时的补位）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-report-cwd-'))
  try {
    await mkdir(join(root, 'src', 'main', 'resources'), { recursive: true })
    await writeFile(join(root, 'src', 'main', 'resources', 'application.yml'), 'server:\n  port: 8123\n')
    const env = setup()
    const response = await postReport(env, {
      terminalId: 'pty-java',
      port: 5173,
      source: 'terminal-output',
      cwd: root,
    })
    assert.deepEqual(response.json(), { accepted: true })
    const ports = env.registry.snapshot().ports
    // 5173 = 上报端口；8123 = host 从 cwd 的 application.yml 读出来、再 TCP 验证通过的配置端口。
    assert.deepEqual(
      ports.map((port) => [port.port, port.source, port.terminalId]),
      [
        [5173, 'terminal-output', 'pty-java'],
        [8123, 'project-config', 'pty-java'],
      ],
    )
    env.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

await check('★ 同 terminalId 同端口 5s 内去重（不重复提 revision）', async () => {
  const env = setup()
  const payload = { terminalId: 'pty-1', port: 5173, source: 'terminal-output' }
  await postReport(env, payload)
  const revision = env.registry.snapshot().revision
  const second = await postReport(env, payload)
  assert.deepEqual(second.json(), { accepted: true })
  assert.equal(env.registry.snapshot().revision, revision)
  env.dispose()
})

await check('★ 每 terminalId 每秒 ≤5 次，第 6 次 429', async () => {
  const env = setup()
  let status
  for (let index = 0; index < 6; index++) {
    const response = await postReport(env, { terminalId: 'pty-9', port: 10000 + index, source: 'terminal-output' })
    status = response.status
    if (index < 5) assert.equal(status, 200)
  }
  assert.equal(status, 429)
  env.dispose()
})

process.stdout.write('\n── report 校验纯函数 ──\n')

await check('parseReport：字段白名单与截断范围', async () => {
  assert.deepEqual(parseReport('{"terminalId":"pty-1","port":3000,"source":"terminal-output"}'), {
    terminalId: 'pty-1',
    port: 3000,
    source: 'terminal-output',
  })
  assert.equal(parseReport('{"terminalId":"x".repeat(65)}'), undefined)
  assert.equal(parseReport('{"terminalId":"a","port":3000,"source":"terminal-output","evidence":"x".repeat(201)}'), undefined)
  assert.equal(parseReport('{"terminalId":"a","port":3000,"source":"terminal-output","cwd":"x".repeat(1025)}'), undefined)
  assert.equal(parseReport('[]'), undefined)
})

process.stdout.write(`\n${failed === 0 ? '全部通过' : '有失败'}（${passed} 项断言${failed === 0 ? '' : `，${failed} 项失败`}）\n`)
process.exit(failed === 0 ? 0 : 1)
