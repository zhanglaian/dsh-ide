/**
 * `CdpBackend` 的协议级回归（票 12）。
 *
 * 不联网、不启动真 Node：`/json/list` 用假 fetch，WebSocket 用假 socket。
 * 假 socket 记录每一条出站命令，测试按脚本回响应 / 推事件 —— 这样能精确断言
 * 「发了什么命令、参数对不对、事件有没有被吞」，而真机闸门（Lead）只负责证明
 * 协议字段和 Node 实际行为一致。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { CdpBackend } from '../lib/debug/cdp.js'

/** 让已排队的微任务 / 事件先跑完。 */
function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 假 HTTP 响应。 */
function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

/** 默认 CDP 应答（每一条命令都有回音，避免测试被超时卡住）。 */
function defaultRespond(message, socket) {
  if (message.method === 'Debugger.setBreakpointByUrl') {
    socket.respond(message.id, {
      breakpointId: `bp:${message.params.url}:${message.params.lineNumber}`,
      locations: [{ scriptId: '1', lineNumber: message.params.lineNumber, columnNumber: 0 }],
    })
    return
  }
  if (message.method === 'Runtime.getProperties') {
    socket.respond(message.id, { result: [] })
    return
  }
  if (message.method === 'Debugger.evaluateOnCallFrame') {
    socket.respond(message.id, { result: { type: 'number', value: 42, description: '42' } })
    return
  }
  socket.respond(message.id, {})
}

/** 假 WebSocket（足够让 `CdpBackend` 认为自己在跟 inspector 说话）。 */
class FakeSocket {
  constructor() {
    this.url = undefined
    this.readyState = 0
    this.sent = []
    this.closeCount = 0
    this.listeners = new Map()
    this.handler = defaultRespond
    queueMicrotask(() => {
      this.readyState = 1
      this.emit('open', {})
    })
  }

  addEventListener(type, listener) {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type, event) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  send(text) {
    const message = JSON.parse(text)
    this.sent.push(message)
    this.handler(message, this)
  }

  close() {
    if (this.readyState === 3) return
    this.closeCount += 1
    this.readyState = 3
    this.emit('close', { code: 1000, reason: 'disposed' })
  }

  respond(id, result) {
    queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id, result }) }))
  }

  respondError(id, message) {
    queueMicrotask(() =>
      this.emit('message', { data: JSON.stringify({ id, error: { code: -32_000, message } }) }),
    )
  }

  serverEvent(method, params = {}) {
    this.emit('message', { data: JSON.stringify({ method, params }) })
  }

  methods() {
    return this.sent.map((message) => message.method)
  }
}

/** 连一个假 inspector；默认 `/json/list` 立即给出回环 target。 */
async function connectWith({ root, socket = new FakeSocket(), fetchImpl, handler, ...options } = {}) {
  if (handler !== undefined) socket.handler = handler
  const fetchCalls = []
  const fetchFn =
    fetchImpl ??
    (async (url) => {
      fetchCalls.push(url)
      return jsonResponse([{ webSocketDebuggerUrl: 'ws://127.0.0.1:9229/uuid' }])
    })
  const backend = await CdpBackend.connect({
    root,
    port: 9229,
    retryDelayMs: 1,
    requestTimeoutMs: 1_000,
    entryReleaseDelayMs: 60_000,
    fetch: fetchFn,
    createWebSocket: (url) => {
      socket.url = url
      return socket
    },
    ...options,
  })
  return { backend, socket, fetchCalls }
}

/** 一个临时工作区 + 一个 `app.js`（返回真实路径，macOS 的 `/tmp` 会归一）。 */
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cdp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const app = join(dir, 'app.js')
  writeFileSync(app, 'function main() {\n  const answer = 42\n  return answer + 1\n}\n')
  return { dir, realDir: realpathSync(dir), realApp: realpathSync(app) }
}

/**
 * 一帧暂停的 callFrame（真机形状：`url` 是空串，位置在 `location` 里）。
 *
 * 源码 URL 由 `scriptParsed` 事件先喂给后端（`callFrames[].url` 在 Node 24
 * 上恒为空串）。
 */
function callFrame({ id, scriptId, lineNumber = 0, functionName = '', scopeId } = {}) {
  return {
    callFrameId: id,
    functionName,
    url: '',
    location: { scriptId, lineNumber, columnNumber: 0 },
    scopeChain: scopeId === undefined ? [] : [{ type: 'local', object: { objectId: scopeId } }],
  }
}

/** 推一条 `Debugger.scriptParsed`（建 scriptId → url 索引）。 */
function scriptParsed(socket, scriptId, url) {
  socket.serverEvent('Debugger.scriptParsed', { scriptId, url, executionContextId: 1 })
}

// ─────────────────────────── 连接 ───────────────────────────

test('连接：/json/list 按退避重试直到拿到带 webSocketDebuggerUrl 的 target', async (t) => {
  const { dir } = workspace(t)
  const socket = new FakeSocket()
  let attempts = 0
  const { backend } = await connectWith({
    root: dir,
    socket,
    fetchImpl: async (url) => {
      attempts += 1
      assert.equal(url, 'http://127.0.0.1:9229/json/list')
      if (attempts === 1) throw new Error('connect ECONNREFUSED 127.0.0.1:9229')
      if (attempts === 2) return jsonResponse([{ id: 'no-websocket-url' }])
      return jsonResponse([
        { id: 'other' },
        { id: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/uuid' },
      ])
    },
  })
  t.after(() => backend.dispose())

  assert.equal(attempts, 3)
  assert.equal(socket.url, 'ws://127.0.0.1:9229/uuid')
  assert.deepEqual(socket.methods(), ['Runtime.enable', 'Debugger.enable'])
})

test('连接：/json/list 一直失败时按 connectTimeoutMs 给出可读错误', async (t) => {
  const { dir } = workspace(t)
  await assert.rejects(
    CdpBackend.connect({
      root: dir,
      port: 9229,
      connectTimeoutMs: 30,
      retryDelayMs: 5,
      fetch: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9229')
      },
      createWebSocket: () => {
        throw new Error('must not connect')
      },
    }),
    /could not reach the Node inspector at http:\/\/127\.0\.0\.1:9229\/json\/list within 30 ms: connect ECONNREFUSED/u,
  )
})

test('连接：只接受回环端点', async (t) => {
  const { dir } = workspace(t)
  await assert.rejects(
    CdpBackend.connect({ root: dir, port: 9229, host: '10.0.0.5', fetch: async () => jsonResponse([]) }),
    /must be a loopback address/u,
  )
})

test('连接：target 的 WebSocket URL 不是回环时拒绝', async (t) => {
  const { dir } = workspace(t)
  await assert.rejects(
    CdpBackend.connect({
      root: dir,
      port: 9229,
      retryDelayMs: 1,
      fetch: async () => jsonResponse([{ webSocketDebuggerUrl: 'ws://10.0.0.5:9229/uuid' }]),
      createWebSocket: () => {
        throw new Error('must not connect')
      },
    }),
    /non-loopback WebSocket URL/u,
  )
})

// ─────────────────────────── 门闩 + 断点 ───────────────────────────

test('门闩：入口暂停被吞；第一次 setBreakpoint 后放行，file:// 绝对 URL + 0-based 行号', async (t) => {
  const { dir, realApp } = workspace(t)
  const { backend, socket } = await connectWith({ root: dir })
  t.after(() => backend.dispose())
  const events = []
  backend.onEvent((event) => events.push(event))

  // --inspect-brk：目标在入口停住，事件在放行前到达（attach 已暂停目标的形状）。
  scriptParsed(socket, 's-app', pathToFileURL(realApp).href)
  socket.serverEvent('Debugger.paused', {
    reason: 'Break on start',
    callFrames: [callFrame({ id: 'entry', scriptId: 's-app' })],
  })
  await tick()
  assert.deepEqual(events, [], '入口暂停不能被当成断点命中')

  const result = await backend.setBreakpoint({ path: 'app.js', line: 12 })
  assert.deepEqual(result, {
    ok: true,
    location: `bp:${pathToFileURL(realApp).href}:11`,
  })

  const methods = socket.methods()
  const setIndex = methods.indexOf('Debugger.setBreakpointByUrl')
  const releaseIndex = methods.indexOf('Runtime.runIfWaitingForDebugger')
  assert.ok(setIndex >= 0, `没有发 setBreakpointByUrl：${methods.join(',')}`)
  assert.ok(releaseIndex > setIndex, '断点装好之后才允许放行入口')
  assert.deepEqual(socket.sent[setIndex].params, {
    url: pathToFileURL(realApp).href,
    lineNumber: 11,
    columnNumber: 0,
  })

  // 放行：入口暂停对应的 resumed 也要吞掉；之后才是正常命中。
  socket.serverEvent('Debugger.resumed')
  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    hitBreakpoints: [result.location],
    callFrames: [callFrame({ id: 'f0', scriptId: 's-app', lineNumber: 1 })],
  })
  await tick()
  assert.deepEqual(events, [{ kind: 'paused', reason: 'breakpoint' }])
})

test('门闩：Node 24 在放行后才报 Break on start —— 吞掉并主动 resume，不永久停在入口', async (t) => {
  const { dir, realApp } = workspace(t)
  const { backend, socket } = await connectWith({ root: dir })
  t.after(() => backend.dispose())
  const events = []
  backend.onEvent((event) => events.push(event))

  scriptParsed(socket, 's-app', pathToFileURL(realApp).href)
  const breakpoint = await backend.setBreakpoint({ path: 'app.js', line: 2 })
  assert.equal(breakpoint.ok, true)
  const resumesBefore = socket.methods().filter((method) => method === 'Debugger.resume').length

  socket.serverEvent('Debugger.paused', {
    reason: 'Break on start',
    callFrames: [callFrame({ id: 'entry', scriptId: 's-app', lineNumber: 4 })],
  })
  await tick()
  assert.deepEqual(events, [], '入口暂停不能被当成断点命中')
  assert.equal(
    socket.methods().filter((method) => method === 'Debugger.resume').length,
    resumesBefore + 1,
    '吞掉 Break on start 之后必须主动 resume，否则目标永远停在入口',
  )

  socket.serverEvent('Debugger.resumed')
  await tick()
  assert.deepEqual(events, [], '入口暂停对应的 resumed 不往上推')

  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    hitBreakpoints: [breakpoint.location],
    callFrames: [callFrame({ id: 'f0', scriptId: 's-app', functionName: 'add', lineNumber: 1 })],
  })
  await tick()
  assert.deepEqual(events, [{ kind: 'paused', reason: 'breakpoint' }])
})

test('门闩：没人下断点时 entryReleaseDelayMs 超时后自动放行', async (t) => {
  const { dir, realApp } = workspace(t)
  const { backend, socket } = await connectWith({ root: dir, entryReleaseDelayMs: 20 })
  t.after(() => backend.dispose())
  const events = []
  backend.onEvent((event) => events.push(event))

  assert.equal(socket.methods().includes('Runtime.runIfWaitingForDebugger'), false)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(
    socket.sent.filter((message) => message.method === 'Runtime.runIfWaitingForDebugger').map((message) => message.params),
    [{}],
  )

  scriptParsed(socket, 's-app', pathToFileURL(realApp).href)
  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    callFrames: [callFrame({ id: 'f0', scriptId: 's-app' })],
  })
  await tick()
  assert.deepEqual(events, [{ kind: 'paused', reason: 'pause' }])
})

// ─────────────────────────── 栈 / 变量 / 求值 ───────────────────────────

test('暂停：callFrames → 帧映射（符号链接工作区）、第一个作用域的变量、当前帧求值', async (t) => {
  if (process.platform === 'win32') {
    t.skip('符号链接需要额外权限；macOS/Linux 是主战场')
    return
  }
  const { dir, realDir, realApp } = workspace(t)
  const linkParent = mkdtempSync(join(tmpdir(), 'dsh-cdp-link-'))
  t.after(() => rmSync(linkParent, { recursive: true, force: true }))
  const linkRoot = join(linkParent, 'workspace')
  symlinkSync(realDir, linkRoot, 'dir')

  const seen = []
  const { backend, socket } = await connectWith({
    root: linkRoot,
    handler: (message, current) => {
      if (message.method === 'Runtime.getProperties') {
        seen.push({ method: message.method, params: message.params })
        current.respond(message.id, {
          result: [
            { name: 'answer', value: { type: 'number', value: 42, description: '42' } },
            { name: 'list', value: { type: 'object', subtype: 'array', description: 'Array(2)' } },
          ],
        })
        return
      }
      if (message.method === 'Debugger.evaluateOnCallFrame') {
        seen.push({ method: message.method, params: message.params })
        current.respond(message.id, { result: { type: 'number', value: 43, description: '43' } })
        return
      }
      defaultRespond(message, current)
    },
  })
  t.after(() => backend.dispose())

  // 断点 URL 用符号链接背后的真实路径（与 V8 的 scriptParsed.url 一致）。
  const breakpoint = await backend.setBreakpoint({ path: 'app.js', line: 2 })
  assert.equal(breakpoint.ok, true)
  const setMessage = socket.sent.find((message) => message.method === 'Debugger.setBreakpointByUrl')
  assert.equal(setMessage.params.url, pathToFileURL(realApp).href)

  scriptParsed(socket, 's-app', pathToFileURL(realApp).href)
  scriptParsed(socket, 's-loader', 'node:internal/modules/cjs/loader')
  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    hitBreakpoints: [breakpoint.location],
    callFrames: [
      callFrame({
        id: 'frame-0',
        functionName: 'main',
        scriptId: 's-app',
        lineNumber: 1,
        scopeId: 'scope-0',
      }),
      callFrame({
        id: 'frame-1',
        functionName: '',
        scriptId: 's-loader',
        lineNumber: 99,
      }),
    ],
  })
  await tick()

  assert.deepEqual(await backend.frames(), {
    ok: true,
    frames: [
      { index: 0, className: 'app.js', method: 'main', line: 2, path: 'app.js' },
      { index: 1, className: 'loader', method: '', line: 100 },
    ],
  })

  assert.deepEqual(await backend.variables(0), {
    ok: true,
    variables: [
      { name: 'answer', type: 'number', value: '42' },
      { name: 'list', type: 'array', value: 'Array(2)' },
    ],
  })
  const properties = seen.find((entry) => entry.method === 'Runtime.getProperties')
  assert.equal(properties.params.objectId, 'scope-0')
  assert.equal(properties.params.ownProperties, true)

  assert.deepEqual(await backend.evaluate(0, 'answer + 1'), {
    ok: true,
    evaluation: { type: 'number', value: '43' },
  })
  const evaluation = seen.find((entry) => entry.method === 'Debugger.evaluateOnCallFrame')
  assert.equal(evaluation.params.callFrameId, 'frame-0')
  assert.equal(evaluation.params.expression, 'answer + 1')

  assert.deepEqual(await backend.threads(), {
    ok: true,
    threads: [{ id: '1', name: 'MainThread', current: true }],
  })
})

test('暂停前读帧 / 变量、求值异常、CDP 错误都返回可读失败', async (t) => {
  const { dir, realApp } = workspace(t)
  const { backend, socket } = await connectWith({
    root: dir,
    handler: (message, current) => {
      if (message.method === 'Debugger.evaluateOnCallFrame') {
        current.respond(message.id, {
          exceptionDetails: { text: 'Uncaught', exception: { type: 'object', description: 'ReferenceError: nope' } },
        })
        return
      }
      if (message.method === 'Debugger.setBreakpointByUrl') {
        current.respondError(message.id, 'Could not resolve breakpoint')
        return
      }
      defaultRespond(message, current)
    },
  })
  t.after(() => backend.dispose())

  assert.deepEqual(await backend.frames(), {
    ok: false,
    frames: [],
    error: 'the debugger is not paused',
  })
  assert.equal((await backend.variables(0)).ok, false)

  const failed = await backend.setBreakpoint({ path: 'app.js', line: 1 })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /Debugger\.setBreakpointByUrl failed: Could not resolve breakpoint/u)

  scriptParsed(socket, 's-app', pathToFileURL(realApp).href)
  socket.serverEvent('Debugger.paused', {
    reason: 'other',
    hitBreakpoints: [],
    callFrames: [callFrame({ id: 'f0', functionName: 'main', scriptId: 's-app' })],
  })
  await tick()
  const evaluation = await backend.evaluate(0, 'nope')
  assert.deepEqual(evaluation, { ok: false, error: 'ReferenceError: nope' })

  // 无作用域对象的帧 → 空变量表（不报错）。
  assert.deepEqual(await backend.variables(0), { ok: true, variables: [] })
})

// ─────────────────────────── 控制 / 生命周期 ───────────────────────────

test('控制命令：resume / pause / step 发对方法；clear 用 breakpointId；dispose 幂等', async (t) => {
  const { dir } = workspace(t)
  const { backend, socket } = await connectWith({ root: dir })
  t.after(() => backend.dispose())

  const first = await backend.setBreakpoint({ path: 'app.js', line: 1 })
  const second = await backend.setBreakpoint({ path: 'app.js', line: 2 })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.notEqual(first.location, second.location)

  assert.deepEqual(await backend.resume(), { ok: true })
  assert.deepEqual(await backend.pause(), { ok: true })
  assert.deepEqual(await backend.step('over'), { ok: true })
  assert.deepEqual(await backend.step('into'), { ok: true })
  assert.deepEqual(await backend.step('out'), { ok: true })

  await backend.clearBreakpoint({ path: 'app.js', line: 1, location: first.location })
  const removed = socket.sent.filter((message) => message.method === 'Debugger.removeBreakpoint')
  assert.deepEqual(removed.map((message) => message.params.breakpointId), [first.location])

  await backend.clearAllBreakpoints()
  const all = socket.sent.filter((message) => message.method === 'Debugger.removeBreakpoint')
  assert.deepEqual(all.map((message) => message.params.breakpointId), [first.location, second.location])

  for (const method of [
    'Debugger.resume',
    'Debugger.pause',
    'Debugger.stepOver',
    'Debugger.stepInto',
    'Debugger.stepOut',
  ]) {
    assert.ok(socket.methods().includes(method), `没发 ${method}`)
  }

  backend.dispose()
  backend.dispose()
  assert.equal(socket.closeCount, 1, 'dispose 必须幂等（只关一次连接）')
  assert.deepEqual(await backend.resume(), {
    ok: false,
    error: 'debug session disposed',
  })
  assert.deepEqual(await backend.threads(), {
    ok: false,
    threads: [],
    error: 'debug session disposed',
  })
})

test('退出：executionContextDestroyed / WebSocket 断开各推一帧 exit（不重复）', async (t) => {
  const { dir } = workspace(t)
  const { backend, socket } = await connectWith({ root: dir })
  t.after(() => backend.dispose())
  const events = []
  backend.onEvent((event) => events.push(event))

  socket.serverEvent('Runtime.executionContextDestroyed', { executionContextId: 1 })
  socket.serverEvent('Runtime.executionContextDestroyed', { executionContextId: 2 })
  await tick()
  assert.deepEqual(events, [
    { kind: 'exit', reason: 'target exited (the inspector execution context was destroyed)' },
  ])

  const closed = await connectWith({ root: dir })
  t.after(() => closed.backend.dispose())
  const closedEvents = []
  closed.backend.onEvent((event) => closedEvents.push(event))
  closed.socket.emit('close', { code: 1006, reason: 'target gone' })
  closed.socket.emit('close', { code: 1006, reason: 'target gone' })
  await tick()
  assert.deepEqual(closedEvents, [
    { kind: 'exit', reason: 'the debugger connection closed (code 1006, target gone)' },
  ])
})

test('命令超时：不抛，返回带方法名与超时的错误', async (t) => {
  const { dir } = workspace(t)
  const { backend } = await connectWith({
    root: dir,
    requestTimeoutMs: 15,
    handler: (message, socket) => {
      if (message.method === 'Debugger.setBreakpointByUrl') return
      defaultRespond(message, socket)
    },
  })
  t.after(() => backend.dispose())

  const result = await backend.setBreakpoint({ path: 'app.js', line: 3 })
  assert.deepEqual(result, {
    ok: false,
    error: 'request "Debugger.setBreakpointByUrl" timed out after 15 ms',
  })
})

// ─────────────────────────── 断点增强（condition / hitCondition / logMessage） ───────────────────────────

/** 从编译后的 condition 里取 `Runtime.addBinding` 的绑定名。 */
function bindingNameOf(condition) {
  const match = /globalThis\["([^"]+)"\]/u.exec(condition ?? '')
  assert.ok(match?.[1], `condition 里找不到绑定名: ${String(condition)}`)
  return match[1]
}

test('断点增强：condition/hitCondition/logMessage 编译进 CDP condition，日志通过 bindingCalled 变成 output 事件', async (t) => {
  const { dir, realApp } = workspace(t)
  const { backend, socket } = await connectWith({ root: dir })
  t.after(() => backend.dispose())
  const events = []
  backend.onEvent((event) => events.push(event))

  const result = await backend.setBreakpoint({
    path: 'app.js',
    line: 2,
    condition: 'n > 2',
    hitCondition: '>= 3',
    logMessage: 'n={n}',
  })
  assert.equal(result.ok, true, result.error)

  const addBinding = socket.sent.find((message) => message.method === 'Runtime.addBinding')
  assert.ok(addBinding, '第一次增强断点要先注册 Runtime.addBinding')
  assert.match(addBinding.params.name, /^__dshDebugBp_/u)
  const bindingName = addBinding.params.name

  const setMessage = socket.sent.find((message) => message.method === 'Debugger.setBreakpointByUrl')
  assert.equal(setMessage.params.url, pathToFileURL(realApp).href)
  assert.equal(setMessage.params.lineNumber, 1)
  assert.equal(setMessage.params.columnNumber, 0)
  assert.equal(typeof setMessage.params.condition, 'string')
  const condition = setMessage.params.condition
  assert.equal(bindingNameOf(condition), bindingName)
  assert.match(condition, /n > 2/u, '用户条件必须进条件表达式')
  assert.match(condition, /c\.n >= 3/u, '命中次数必须编译成计数比较')
  assert.match(condition, /category:"log"/u)
  assert.ok(condition.indexOf('n > 2') < condition.indexOf('c.n+=1'), '条件先通过再计数')
  assert.ok(condition.indexOf('c.n+=1') < condition.indexOf('category:"log"'), '命中次数满足才输出日志')
  assert.match(condition, /return false;\s*\}\)\(\)\s*$/u, '日志点表达式必须返回 false（不暂停）')
  assert.equal(
    socket.methods().filter((method) => method === 'Debugger.resume').length,
    0,
    '增强断点不能靠暂停后自动 resume',
  )

  // 绑定回调 → output 事件。
  socket.serverEvent('Runtime.bindingCalled', {
    name: bindingName,
    payload: JSON.stringify({ category: 'log', text: 'n=7' }),
  })
  socket.serverEvent('Runtime.bindingCalled', { name: 'someoneElse', payload: '{"category":"log","text":"x"}' })
  socket.serverEvent('Runtime.bindingCalled', { name: bindingName, payload: 'not-json' })
  socket.serverEvent('Runtime.bindingCalled', {
    name: bindingName,
    payload: JSON.stringify({ category: 'error', text: 'boom' }),
  })
  await tick()
  assert.deepEqual(events, [
    { kind: 'output', text: 'n=7', category: 'log' },
    { kind: 'output', text: 'boom', category: 'error' },
  ])
})

test('断点增强：非法 hitCondition / logMessage 给可读失败，不下发断点也不注册绑定', async (t) => {
  const { dir } = workspace(t)
  const { backend, socket } = await connectWith({ root: dir })
  t.after(() => backend.dispose())

  for (const bad of ['0', '-1', 'abc', '% 0', '>= 1.5', '>= nope']) {
    const rejected = await backend.setBreakpoint({ path: 'app.js', line: 1, hitCondition: bad })
    assert.equal(rejected.ok, false, `非法命中次数必须被拒绝: ${bad}`)
    assert.match(rejected.error ?? '', /invalid hit condition/u)
  }
  for (const [bad, pattern] of [
    ['broken {', /unclosed '\{' in log message/u],
    ['empty {}', /empty expression in log message/u],
    ['bad {i +}', /invalid expression in log message/u],
  ]) {
    const rejected = await backend.setBreakpoint({ path: 'app.js', line: 1, logMessage: bad })
    assert.equal(rejected.ok, false, `非法日志模板必须被拒绝: ${bad}`)
    assert.match(rejected.error ?? '', pattern)
  }
  assert.deepEqual(
    socket.methods().filter(
      (method) => method === 'Debugger.setBreakpointByUrl' || method === 'Runtime.addBinding',
    ),
    [],
    '校验失败不能向目标下发任何东西',
  )

  // 合法断点存在时，非法更新不能删掉旧断点（校验在替换之前）。
  const installed = await backend.setBreakpoint({ path: 'app.js', line: 2, condition: 'i > 1' })
  assert.equal(installed.ok, true, installed.error)
  const rejected = await backend.setBreakpoint({ path: 'app.js', line: 2, hitCondition: 'nope' })
  assert.equal(rejected.ok, false)
  assert.deepEqual(
    socket.sent.filter((message) => message.method === 'Debugger.removeBreakpoint'),
    [],
    '非法更新不能移除仍在工作的旧断点',
  )
})

test('断点增强：同一位置更新先 remove 旧 CDP 断点再装新配置；清除/清除全部同步清理', async (t) => {
  const { dir, realApp } = workspace(t)
  let sequence = 0
  const { backend, socket } = await connectWith({
    root: dir,
    handler: (message, current) => {
      if (message.method === 'Debugger.setBreakpointByUrl') {
        sequence += 1
        current.respond(message.id, {
          breakpointId: `bp-${String(sequence)}`,
          locations: [{ scriptId: 's-app', lineNumber: message.params.lineNumber, columnNumber: 0 }],
        })
        return
      }
      defaultRespond(message, current)
    },
  })
  t.after(() => backend.dispose())

  const first = await backend.setBreakpoint({ path: 'app.js', line: 2, condition: 'i > 1' })
  assert.deepEqual(first, { ok: true, location: 'bp-1' })
  const second = await backend.setBreakpoint({
    path: 'app.js',
    line: 2,
    hitCondition: '% 2',
    logMessage: 'i={i}',
  })
  assert.deepEqual(second, { ok: true, location: 'bp-2' })

  const sets = socket.sent.filter((message) => message.method === 'Debugger.setBreakpointByUrl')
  assert.equal(sets.length, 2)
  assert.equal(sets[0].params.condition.includes('i > 1'), true)
  assert.equal(sets[1].params.condition.includes('i > 1'), false, '旧条件不能留进新断点')
  assert.match(sets[1].params.condition, /c\.n % 2 === 0/u)
  assert.match(sets[1].params.condition, /category:"log"/u)
  assert.notEqual(
    /globalThis\["([^"]+_c\d+)"\]/u.exec(sets[0].params.condition ?? '')?.[1],
    /globalThis\["([^"]+_c\d+)"\]/u.exec(sets[1].params.condition ?? '')?.[1],
    '替换后计数器键必须换新（计数从 1 重来）',
  )

  const removed = socket.sent
    .map((message, index) => ({ message, index }))
    .filter((entry) => entry.message.method === 'Debugger.removeBreakpoint')
  assert.deepEqual(removed.map((entry) => entry.message.params.breakpointId), ['bp-1'])
  const firstSetIndex = socket.sent.indexOf(sets[0])
  const secondSetIndex = socket.sent.indexOf(sets[1])
  const removeIndex = removed[0].index
  assert.ok(removeIndex > firstSetIndex && removeIndex < secondSetIndex, '移除旧断点在安装新断点之前')

  await backend.clearBreakpoint({ path: 'app.js', line: 2, location: 'bp-2' })
  const afterClear = socket.sent.filter((message) => message.method === 'Debugger.removeBreakpoint')
  assert.deepEqual(afterClear.map((message) => message.params.breakpointId), ['bp-1', 'bp-2'])

  // 清除后同一位置再装 = 全新断点；clearAll 撤掉全部活动断点（含增强断点）。
  const third = await backend.setBreakpoint({ path: 'app.js', line: 2, logMessage: 'again {i}' })
  assert.deepEqual(third, { ok: true, location: 'bp-3' })
  const fourth = await backend.setBreakpoint({ path: 'app.js', line: 3, condition: 'x' })
  assert.deepEqual(fourth, { ok: true, location: 'bp-4' })
  await backend.clearAllBreakpoints()
  assert.deepEqual(
    socket.sent.filter((message) => message.method === 'Debugger.removeBreakpoint').map((m) => m.params.breakpointId),
    ['bp-1', 'bp-2', 'bp-3', 'bp-4'],
  )
})

test('断点增强：Runtime.addBinding 被目标拒绝时日志点可读失败、纯条件仍可用，且只尝试一次绑定', async (t) => {
  const { dir } = workspace(t)
  const { backend, socket } = await connectWith({
    root: dir,
    handler: (message, current) => {
      if (message.method === 'Runtime.addBinding') {
        current.respondError(message.id, 'Method not found')
        return
      }
      defaultRespond(message, current)
    },
  })
  t.after(() => backend.dispose())

  const failed = await backend.setBreakpoint({ path: 'app.js', line: 2, logMessage: 'i={i}' })
  assert.equal(failed.ok, false)
  assert.match(failed.error ?? '', /logpoints need Runtime\.addBinding/u)
  assert.match(failed.error ?? '', /Method not found/u)
  assert.equal(
    socket.methods().includes('Debugger.setBreakpointByUrl'),
    false,
    '绑不上日志回调时不能装一个永远不出日志的断点',
  )

  const condition = await backend.setBreakpoint({ path: 'app.js', line: 2, condition: 'i > 0' })
  assert.equal(condition.ok, true, condition.error)
  assert.equal(socket.methods().filter((method) => method === 'Runtime.addBinding').length, 1)
  assert.equal(socket.methods().filter((method) => method === 'Debugger.setBreakpointByUrl').length, 1)
})
