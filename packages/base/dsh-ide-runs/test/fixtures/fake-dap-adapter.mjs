/**
 * 假 DAP 适配器（票 03）：用 Content-Length 分帧说话的小 node 进程，状态全在内存里。
 *
 * 它不碰任何真实目标，只提供测试要断言的事实：
 * - `initialize` 回能力位；`launch` / `attach` 回响应并发 `initialized`；
 * - `setBreakpoints` 逐行回 `verified`（第 99 行故意不 verified，带 message）；
 * - `continue` → `continued` + `stopped(breakpoint)`；单步 → `stopped(step)`；
 *   `pause` → `stopped(pause)`；
 * - `threads` / `stackTrace`（响应字段是 DAP 的 `stackFrames`）/ `scopes` / `variables` / `evaluate` 回固定数据；
 * - `evaluate("hang")` 故意不回（测请求超时）；
 * - `evaluate("__crash__")` 往 stderr 写一行再退出（测 stderr 尾巴与退出事件）；
 * - `--tcp <port>` 改成监听回环地址（0 = 随机端口，实际端口写进 `FAKE_DAP_PORT_FILE`）。
 *
 * 环境变量：
 * - `FAKE_DAP_SOURCE`：栈帧源码的绝对路径；
 * - `FAKE_DAP_PID_FILE`：启动后把 pid 写进去（测 dispose 是否收掉子进程）；
 * - `FAKE_DAP_PORT_FILE`：TCP 模式下的实际监听端口；
 * - `FAKE_DAP_LISTEN_DELAY_MS`：延迟多久才开始 listen（模拟 debugpy 冷启动）。
 * - `FAKE_DAP_REQUESTS_FILE`：把 `setBreakpoints` 的原始 arguments 逐行追加进去
 *   （条件 / 日志断点的载荷断言用）。
 * - 条件为 `unsupported` 的断点回 `verified:false` + 可读 message（模拟不支持条件
 *   断点的适配器）；带 `logMessage` 的断点回一条 `output` 事件（模拟日志点）。
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const SOURCE_PATH = process.env.FAKE_DAP_SOURCE ?? path.join(process.cwd(), 'demo.src')
const PID_FILE = process.env.FAKE_DAP_PID_FILE
const PORT_FILE = process.env.FAKE_DAP_PORT_FILE
const REQUESTS_FILE = process.env.FAKE_DAP_REQUESTS_FILE

if (PID_FILE !== undefined && PID_FILE !== '') fs.writeFileSync(PID_FILE, String(process.pid))
process.stderr.write('fake dap adapter ready\n')

/** 把一条 DAP 消息编码成帧。 */
function frame(message) {
  const body = JSON.stringify(message)
  return `Content-Length: ${String(Buffer.byteLength(body, 'utf8'))}\r\n\r\n${body}`
}

/** 增量解析 Content-Length 帧（故意不复用被测代码的解析器）。 */
function createParser(onMessage) {
  let buffer = Buffer.alloc(0)
  return (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)])
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) {
        if (buffer.length > 8192) buffer = Buffer.alloc(0)
        break
      }
      const header = buffer.subarray(0, headerEnd).toString('ascii')
      const match = /content-length:\s*(\d+)/iu.exec(header)
      if (match === null) {
        buffer = buffer.subarray(headerEnd + 4)
        continue
      }
      const bodyStart = headerEnd + 4
      const length = Number(match[1])
      if (buffer.length < bodyStart + length) break
      const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      buffer = buffer.subarray(bodyStart + length)
      try {
        onMessage(JSON.parse(body))
      } catch (cause) {
        process.stderr.write(`fake dap adapter: bad frame: ${String(cause)}\n`)
      }
    }
  }
}

/**
 * 造一套「一条连接」的协议处理。
 *
 * @param {(frame: string) => void} send - 把帧写回对端。
 */
function createProtocol(send) {
  let seq = 1
  /** 目标里当前的断点（按文件整组替换；用来证明后端每次重发了整组）。 */
  const breakpointLines = new Map()
  /** 下一次 `continue` 停在哪一行（第一个 verified 断点；没有就 0）。 */
  let stopLine = 12
  /** 收到的是 launch 还是 attach（线程名里体现，证明后端的启动语义真的到了线上）。 */
  let startupKind = 'attach'
  /** 还没回的 launch/attach 请求（真实适配器要等到 configurationDone 之后才回）。 */
  let startupRequest

  const respond = (request, body = {}) => {
    send(
      frame({
        seq: seq++,
        type: 'response',
        request_seq: request.seq,
        success: true,
        command: request.command,
        body,
      }),
    )
  }
  const fail = (request, message) => {
    send(
      frame({
        seq: seq++,
        type: 'response',
        request_seq: request.seq,
        success: false,
        command: request.command,
        message,
        body: {},
      }),
    )
  }
  const event = (name, body = {}) => {
    send(frame({ seq: seq++, type: 'event', event: name, body }))
  }

  const stop = (reason, threadId = 1) => {
    setTimeout(() => event('stopped', { reason, threadId, allThreadsStopped: true }), 10)
  }

  return (message) => {
    if (message === null || typeof message !== 'object' || message.type !== 'request') return
    const args = message.arguments ?? {}
    switch (message.command) {
      case 'initialize':
        respond(message, {
          supportsConfigurationDoneRequest: true,
          supportsEvaluateForHovers: true,
          supportsSetVariable: false,
          supportsTerminateRequest: false,
          exceptionBreakpointFilters: [{ filter: 'all', label: 'All Exceptions' }],
        })
        return
      case 'launch':
      case 'attach':
        startupKind = message.command
        startupRequest = message
        event('initialized')
        return
      case 'setBreakpoints': {
        const requested = Array.isArray(args.breakpoints) ? args.breakpoints : []
        if (REQUESTS_FILE !== undefined && REQUESTS_FILE !== '') {
          fs.appendFileSync(REQUESTS_FILE, `${JSON.stringify({ command: 'setBreakpoints', arguments: args })}\n`)
        }
        const verifiedLines = []
        const response = requested.map((breakpoint) => {
          const line = typeof breakpoint.line === 'number' ? breakpoint.line : 0
          const conditionRejected = breakpoint.condition === 'unsupported'
          const verified = line !== 99 && !conditionRejected
          if (verified) verifiedLines.push(line)
          return {
            id: line,
            verified,
            line,
            source: { name: 'demo.src', path: SOURCE_PATH },
            ...(line === 99
              ? { message: 'no executable code at this line' }
              : conditionRejected
                ? { message: 'conditional breakpoints are not supported by this adapter' }
                : {}),
          }
        })
        // 整组替换：这次没列出来的行就是被撤掉了。
        const key = typeof args.source?.path === 'string' ? args.source.path : SOURCE_PATH
        breakpointLines.set(key, verifiedLines)
        respond(message, { breakpoints: response })
        for (const breakpoint of requested) {
          if (typeof breakpoint.logMessage === 'string' && breakpoint.logMessage !== '') {
            const text = `logpoint ${String(breakpoint.line)}: ${breakpoint.logMessage}`
            const category = breakpoint.logMessage.startsWith('stderr:') ? 'stderr' : 'console'
            setTimeout(() => event('output', { category, output: text }), 0)
          }
        }
        return
      }
      case 'setExceptionBreakpoints':
        respond(message, { breakpoints: [] })
        return
      case 'configurationDone':
        respond(message)
        if (startupRequest !== undefined) {
          respond(startupRequest)
          startupRequest = undefined
        }
        return
      case 'threads':
        respond(message, {
          threads: [
            { id: 1, name: startupKind === 'launch' ? 'launched-main' : 'main' },
            { id: 2, name: 'worker' },
          ],
        })
        return
      case 'stackTrace':
        respond(message, {
          stackFrames: [
            {
              id: 101,
              name: 'main',
              source: { name: 'demo.src', path: SOURCE_PATH },
              line: stopLine,
              column: 1,
            },
            {
              id: 102,
              name: 'helper',
              source: { name: 'demo.src', path: SOURCE_PATH },
              line: 7,
              column: 3,
            },
          ],
          totalFrames: 2,
        })
        return
      case 'scopes':
        respond(message, {
          scopes: [
            { name: 'Locals', variablesReference: 1000, expensive: false },
            { name: 'Globals', variablesReference: 2000, expensive: false },
          ],
        })
        return
      case 'variables':
        respond(
          message,
          args.variablesReference === 1000
            ? {
                variables: [
                  { name: 'count', value: '42', type: 'int', variablesReference: 0 },
                  { name: 'message', value: '"hello"', type: 'str', variablesReference: 0 },
                ],
              }
            : { variables: [{ name: 'globalFlag', value: 'true', type: 'bool', variablesReference: 0 }] },
        )
        return
      case 'evaluate':
        if (args.expression === 'hang') return
        if (args.expression === '__crash__') {
          process.stderr.write('fatal: fake dap adapter crashed on purpose\n')
          setTimeout(() => process.exit(1), 20)
          return
        }
        respond(message, { result: '42', type: 'int', variablesReference: 0 })
        return
      case 'continue': {
        const first = [...breakpointLines.values()].flat().sort((left, right) => left - right)[0]
        stopLine = typeof first === 'number' ? first : 0
        respond(message, { allThreadsContinued: true })
        event('continued', { threadId: 1, allThreadsContinued: true })
        stop('breakpoint')
        return
      }
      case 'next':
      case 'stepIn':
      case 'stepOut':
        respond(message)
        stop('step')
        return
      case 'pause':
        respond(message)
        stop('pause')
        return
      case 'disconnect':
        respond(message)
        setTimeout(() => process.exit(0), 10)
        return
      default:
        respond(message)
    }
  }
}

/** 跑 stdio 形态。 */
function serveStdio() {
  const feed = createParser(createProtocol((payload) => process.stdout.write(payload)))
  process.stdin.on('data', feed)
  process.stdin.on('end', () => process.exit(0))
  process.stdin.resume()
}

/**
 * 跑 TCP 形态：只监听回环地址。
 *
 * @param {number} port - 端口；0 = 随机。
 */
function serveTcp(port) {
  const server = net.createServer((socket) => {
    socket.setNoDelay(true)
    const feed = createParser(createProtocol((payload) => socket.write(payload)))
    socket.on('data', feed)
    socket.on('error', () => undefined)
    socket.on('close', () => server.close())
  })
  server.on('error', (cause) => {
    process.stderr.write(`fake dap adapter: listen failed: ${cause.message}\n`)
    process.exit(1)
  })
  const start = () => {
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      const actual = typeof address === 'object' && address !== null ? address.port : port
      if (PORT_FILE !== undefined && PORT_FILE !== '') fs.writeFileSync(PORT_FILE, String(actual))
      process.stderr.write(`listening on 127.0.0.1:${String(actual)}\n`)
    })
  }
  const delay = Number(process.env.FAKE_DAP_LISTEN_DELAY_MS ?? '0')
  if (delay > 0) setTimeout(start, delay)
  else start()
}

const argv = process.argv.slice(2)
const tcpIndex = argv.indexOf('--tcp')
if (tcpIndex >= 0) {
  serveTcp(Number(argv[tcpIndex + 1] ?? '0'))
} else {
  serveStdio()
}
