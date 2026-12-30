/**
 * LSP base protocol 单测：UTF-8 字节 Content-Length、增量分帧/坏帧恢复、JSON-RPC 2.0 通道的
 * 取消/超时/关闭清理、服务端 → 客户端请求应答与写失败结算。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  JsonRpcConnection,
  LspFrameParser,
  encodeLspFrame,
} from '../lib/host/lsp/index.js'

const frame = (message) => encodeLspFrame(message)

test('encodeLspFrame: Content-Length is UTF-8 byte length (Chinese/emoji)', () => {
  const message = { jsonrpc: '2.0', id: 1, method: 'fake/echo', params: { text: '中文注释 😀' } }
  const encoded = frame(message)
  const [header, body] = encoded.split('\r\n\r\n')
  const expectedBytes = Buffer.byteLength(JSON.stringify(message), 'utf8')
  assert.equal(header, `Content-Length: ${expectedBytes}`)
  assert.ok(expectedBytes > JSON.stringify(message).length, 'byte length must exceed JS string length')
  assert.equal(Buffer.byteLength(body, 'utf8'), expectedBytes)
  assert.deepEqual(JSON.parse(body), message)
})

test('LspFrameParser: arbitrary chunk splits, multiple frames, lowercase header and extra headers', () => {
  const first = { jsonrpc: '2.0', id: 1, method: 'a', params: { text: '你好世界' } }
  const second = { jsonrpc: '2.0', id: 2, result: { ok: true } }
  const third = { jsonrpc: '2.0', method: 'note', params: {} }
  const stream = Buffer.concat([
    Buffer.from(frame(first), 'utf8'),
    Buffer.from(frame(second), 'utf8'),
    Buffer.from(`content-length: ${Buffer.byteLength(JSON.stringify(third), 'utf8')}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${JSON.stringify(third)}`, 'utf8'),
  ])
  const parser = new LspFrameParser()
  const messages = []
  const errors = []
  // 逐字节喂入：覆盖半个头、半个头结束符、半个 UTF-8 字符与多条消息同 chunk 的边界
  for (let index = 0; index < stream.length; index += 1) {
    const result = parser.feed(stream.subarray(index, index + 1))
    messages.push(...result.messages)
    errors.push(...result.errors)
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(messages, [first, second, third])
  assert.equal(parser.pending, 0)

  // 一个 chunk 里多条消息 + 半个尾消息
  const combined = Buffer.concat([Buffer.from(frame(first), 'utf8'), Buffer.from(frame(second), 'utf8'), Buffer.from('Content-Length: 13\r\n\r\n{"half":', 'utf8')])
  const once = parser.feed(combined)
  assert.deepEqual(once.messages, [first, second])
  assert.ok(parser.pending > 0)
  // 补齐尾消息
  const rest = parser.feed(Buffer.from('true}', 'utf8'))
  assert.deepEqual(rest.messages, [{ half: true }])
})

test('LspFrameParser: bad frames are dropped and later frames still parse; oversized body skipped by bytes', () => {
  const good = { jsonrpc: '2.0', id: 3, result: 'ok' }
  const parser = new LspFrameParser({ maxMessageBytes: 64 })

  // 缺 Content-Length → bad-length，后面的帧仍解析
  let result = parser.feed(Buffer.from(`Content-Type: x\r\n\r\n{bad}${frame(good)}`, 'utf8'))
  assert.equal(result.errors[0].kind, 'bad-length')
  assert.deepEqual(result.messages, [good])

  // 非法 Content-Length → bad-length
  result = parser.feed(Buffer.from(`Content-Length: NaN\r\n\r\n${frame(good)}`, 'utf8'))
  assert.equal(result.errors[0].kind, 'bad-length')
  assert.deepEqual(result.messages, [good])

  // 坏 JSON 体 → bad-json，后续帧继续
  result = parser.feed(Buffer.from('Content-Length: 5\r\n\r\n{bad}' + frame(good), 'utf8'))
  assert.equal(result.errors[0].kind, 'bad-json')
  assert.deepEqual(result.messages, [good])

  // 非对象 JSON 体 → bad-json
  result = parser.feed(Buffer.from('Content-Length: 2\r\n\r\n[]' + frame(good), 'utf8'))
  assert.equal(result.errors[0].kind, 'bad-json')
  assert.deepEqual(result.messages, [good])

  // 超限帧（>64 字节）整条跳过（按字节），尾随的合法帧仍解析
  const huge = { jsonrpc: '2.0', id: 9, result: 'x'.repeat(200) }
  const hugeFrame = Buffer.from(frame(huge), 'utf8')
  // 先喂一半超限帧的头 + 体，再喂剩余（证明跨 chunk 的 skip 对齐）
  result = parser.feed(hugeFrame.subarray(0, 30))
  assert.equal(result.errors[0].kind, 'oversized')
  assert.deepEqual(result.messages, [])
  result = parser.feed(Buffer.concat([hugeFrame.subarray(30), Buffer.from(frame(good), 'utf8')]))
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.messages, [good])
  assert.equal(parser.pending, 0)

  // 无限头（无 \r\n\r\n 且超过 8KB 上限）→ bad-header 并清空缓冲；默认上限内不误判
  const smallParser = new LspFrameParser({ maxHeaderBytes: 64 })
  result = smallParser.feed(Buffer.from('X'.repeat(100), 'utf8'))
  assert.equal(result.errors[0].kind, 'bad-header')
  assert.equal(smallParser.pending, 0)
})

test('LspFrameParser: LF-only headers accepted, header not terminated yet waits', () => {
  const parser = new LspFrameParser()
  const message = { jsonrpc: '2.0', id: 1, result: 'lf' }
  const body = JSON.stringify(message)
  let result = parser.feed(Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\n\n`, 'utf8'))
  assert.deepEqual(result.messages, [])
  result = parser.feed(Buffer.from(body, 'utf8'))
  assert.deepEqual(result.messages, [message])
})

function makeConnection(overrides = {}) {
  const sent = []
  const notifications = []
  const connection = new JsonRpcConnection({
    send: (frameText) => {
      sent.push(frameText)
      if (overrides.sendError !== undefined) throw overrides.sendError
    },
    onRequest: overrides.onRequest ?? (() => ({ result: null })),
    onNotification: (method, params) => notifications.push({ method, params }),
  })
  return { connection, sent, notifications }
}

function sentMessages(sent) {
  return sent.map((frameText) => JSON.parse(frameText.split('\r\n\r\n')[1]))
}

test('JsonRpcConnection: request/response correlation, notifications and pre-aborted signal', async () => {
  const { connection, sent, notifications } = makeConnection()
  const pending = connection.request('textDocument/hover', { textDocument: { uri: 'a' } })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(connection.pendingCount(), 1)
  assert.deepEqual(sentMessages(sent)[0], {
    jsonrpc: '2.0',
    id: 1,
    method: 'textDocument/hover',
    params: { textDocument: { uri: 'a' } },
  })
  connection.dispatch({ jsonrpc: '2.0', id: 1, result: { contents: 'hi' } })
  assert.deepEqual(await pending, { ok: true, result: { contents: 'hi' } })
  assert.equal(connection.pendingCount(), 0)

  // 服务端错误响应
  const failing = connection.request('textDocument/hover', {})
  connection.dispatch({ jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'nope', data: { x: 1 } } })
  assert.deepEqual(await failing, {
    ok: false,
    kind: 'server-error',
    error: { code: -32601, message: 'nope', data: { x: 1 } },
  })

  // 服务端通知
  connection.dispatch({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: 'a', diagnostics: [] } })
  assert.deepEqual(notifications, [{ method: 'textDocument/publishDiagnostics', params: { uri: 'a', diagnostics: [] } }])
  // 未知 id 的响应被忽略（不抛）
  connection.dispatch({ jsonrpc: '2.0', id: 999, result: null })

  // 已中止的 signal：不占 id、不写帧、直接 cancelled
  const controller = new AbortController()
  controller.abort()
  const before = sent.length
  const preAborted = await connection.request('textDocument/hover', {}, { signal: controller.signal })
  assert.equal(preAborted.ok, false)
  assert.equal(preAborted.kind, 'cancelled')
  assert.equal(sent.length, before)
  assert.equal(connection.pendingCount(), 0)
})

test('JsonRpcConnection: external abort sends $/cancelRequest, cleans listeners/timers, late response ignored', async () => {
  const { connection, sent } = makeConnection()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15)
  const outcome = await connection.request('textDocument/hover', {}, { signal: controller.signal, timeoutMs: 5000 })
  clearTimeout(timer)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.kind, 'cancelled')
  assert.equal(connection.pendingCount(), 0)
  const messages = sentMessages(sent)
  assert.equal(messages[0].method, 'textDocument/hover')
  assert.deepEqual(messages[1], { jsonrpc: '2.0', method: '$/cancelRequest', params: { id: messages[0].id } })
  // 迟到的响应不会引发任何后续发送（监听/定时器已清）
  const count = sent.length
  connection.dispatch({ jsonrpc: '2.0', id: messages[0].id, result: 'late' })
  assert.equal(sent.length, count)
})

test('JsonRpcConnection: engine timeout sends $/cancelRequest and removes abort listener', async () => {
  const { connection, sent } = makeConnection()
  const controller = new AbortController()
  const outcome = await connection.request('textDocument/hover', {}, { signal: controller.signal, timeoutMs: 20 })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.kind, 'timeout')
  assert.match(outcome.error.message, /timed out after 20ms/u)
  assert.equal(connection.pendingCount(), 0)
  const messages = sentMessages(sent)
  assert.deepEqual(messages[1], { jsonrpc: '2.0', method: '$/cancelRequest', params: { id: messages[0].id } })
  // 超时后 signal 再 abort：不应再发第二条 cancel 或修改结果
  controller.abort()
  assert.equal(sent.length, 2)
})

test('JsonRpcConnection: server->client requests get results/errors; string ids preserved; handler throw → -32603', async () => {
  const { connection, sent } = makeConnection({
    onRequest: async (request) => {
      if (request.method === 'workspace/configuration') return { result: [1, 2] }
      if (request.method === 'fake/throw') throw new Error('handler failed')
      return { error: { code: -32601, message: `unknown ${request.method}` } }
    },
  })
  connection.dispatch({ jsonrpc: '2.0', id: 9001, method: 'workspace/configuration', params: { items: [] } })
  connection.dispatch({ jsonrpc: '2.0', id: 'srv-2', method: 'fake/unknown', params: {} })
  connection.dispatch({ jsonrpc: '2.0', id: 9003, method: 'fake/throw', params: {} })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(
    sentMessages(sent).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    [
      { jsonrpc: '2.0', id: 9001, result: [1, 2] },
      { jsonrpc: '2.0', id: 9003, error: { code: -32603, message: 'handler failed' } },
      { jsonrpc: '2.0', id: 'srv-2', error: { code: -32601, message: 'unknown fake/unknown' } },
    ],
  )
})

test('JsonRpcConnection: close / write failure settle pending as exited and drop further frames', async () => {
  const { connection, sent } = makeConnection()
  const first = connection.request('slow/one', {})
  const second = connection.request('slow/two', {})
  connection.notify('note/test', { a: 1 })
  connection.close('process gone')
  const [one, two] = await Promise.all([first, second])
  assert.deepEqual(one, { ok: false, kind: 'exited', error: { code: -32000, message: 'process gone' } })
  assert.deepEqual(two, one)
  assert.equal(connection.pendingCount(), 0)
  assert.equal(connection.isClosed, true)
  const count = sent.length
  connection.notify('note/after-close', {})
  const afterClose = await connection.request('slow/three', {})
  assert.equal(afterClose.ok, false)
  assert.equal(afterClose.kind, 'exited')
  assert.equal(sent.length, count)
  connection.close() // 幂等

  // 写失败 → 通道关闭、pending 以 exited 结算、不再继续写
  const failing = makeConnection({ sendError: new Error('EPIPE') })
  const pending = failing.connection.request('textDocument/hover', {})
  const settled = await pending
  assert.equal(settled.ok, false)
  assert.equal(settled.kind, 'exited')
  assert.equal(failing.connection.isClosed, true)
  failing.connection.notify('note/later', {})
  assert.equal(failing.sent.length, 1)
})
