/**
 * **测试用最小 JSON-RPC stdio 客户端**（票 01 测试缝的一部分）。
 *
 * 为什么不用 mock：语言服务报告的问题几乎都在「真实进程 + 真实 stdio 分帧」这一层
 * （半个头、半个体、多个消息粘一个 chunk、Content-Length 按字节还是按字符）。
 * 这个客户端只做三件事：spawn 假 server、增量解帧、把请求/通知/服务端请求分派给
 * 测试。它**不是**生产 LSP 客户端 —— 生产客户端在 `dsh-ide-runs`（票 02）。
 *
 * 用法：
 *
 * ```js
 * import { startFakeLspClient } from './fake-lsp-client.mjs'
 * import { fakeLspServerFlags } from './fake-lsp-server.mjs'
 *
 * const client = await startFakeLspClient()
 * const result = await client.initialize({ initializationOptions: { fake: true } })
 * client.notify('textDocument/didOpen', { textDocument: { uri: 'file:///w/a.fake', languageId: 'fake', version: 1, text: 'x' } })
 * const diagnostics = await client.waitForNotification('textDocument/publishDiagnostics')
 * await client.dispose()
 * ```
 */
import { spawn } from 'node:child_process'
import process from 'node:process'
import { FAKE_LSP_SERVER_PATH } from './fake-lsp-server.mjs'

/** 默认请求超时（测试里避免永久挂起；超时算失败而不是静默）。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 5000

/** 默认 initialize 参数（每个测试可以覆盖任意字段）。 */
const DEFAULT_INITIALIZE_PARAMS = {
  processId: null,
  rootUri: 'file:///fake-workspace',
  capabilities: {},
  workspaceFolders: [{ uri: 'file:///fake-workspace', name: 'fake-workspace' }],
}

/**
 * 一条消息编码成 LSP 帧（`Content-Length` 按 UTF-8 **字节**）。
 *
 * @param {object} message - JSON-RPC 消息。
 * @returns {string} 帧文本。
 */
export function encodeLanguageServerFrame(message) {
  const body = JSON.stringify(message)
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`
}

/**
 * 起一个假语言服务进程，返回测试用客户端。
 *
 * @param {object} options - 选项。
 * @param {readonly string[]} [options.flags] - 传给假 server 的 CLI 参数（可用
 *   `fakeLspServerFlags()` 生成）。
 * @param {string} [options.serverPath] - 假 server 脚本路径（默认本目录的）。
 * @param {string} [options.command] - Node 可执行文件（默认 `process.execPath`）。
 * @param {string} [options.cwd] - 子进程 cwd。
 * @param {Record<string, string|undefined>} [options.env] - 子进程环境。
 * @param {number} [options.requestTimeoutMs] - 默认请求超时。
 * @param {unknown} [options.configurationResult] - 不注册 handler 时，
 *   `workspace/configuration` 服务端请求的自动应答（包在单元素数组里回）。
 * @returns {Promise<FakeLspClient>} 客户端。
 */
export async function startFakeLspClient(options = {}) {
  const {
    flags = [],
    serverPath = FAKE_LSP_SERVER_PATH,
    command = process.execPath,
    cwd = process.cwd(),
    env = process.env,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    configurationResult,
  } = options
  const child = spawn(command, [serverPath, ...flags], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const client = new FakeLspClient(child, { requestTimeoutMs, configurationResult })
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  return client
}

/**
 * 最小 JSON-RPC stdio 客户端。
 *
 * 请求成功解析成 result；JSON-RPC error / 超时 / 进程退出都 reject（测试里失败要
 * 响亮，不要静默返回 undefined）。
 */
export class FakeLspClient {
  #child
  #requestTimeoutMs
  #configurationResult
  /** 输入分帧缓冲（Buffer，按字节切）。 */
  #buffer = Buffer.alloc(0)
  #nextId = 1
  /** id → 等待中的请求。 */
  #pending = new Map()
  /** 服务端请求处理器（workspace/configuration 等）。 */
  #serverRequestHandler
  /** 通知订阅者。 */
  #notificationHandlers = new Set()
  /** 已收到但还没被 `waitForNotification` 消费的通知。 */
  #notificationQueue = []
  /** `waitForNotification` 的等待者。 */
  #notificationWaiters = []
  #stderr = ''
  #disposed = false
  #exit
  /** 收到过的全部通知（按到达顺序；断言用）。 */
  notifications = []
  /** initialize 的应答（`initialize()` 之后可用）。 */
  initializeResult

  /**
   * @param {import('node:child_process').ChildProcess} child - 已 spawn 的子进程。
   * @param {{requestTimeoutMs?: number, configurationResult?: unknown}} options - 选项。
   */
  constructor(child, options = {}) {
    this.#child = child
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#configurationResult = options.configurationResult
    this.closed = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        this.#exit = { code, signal }
        resolve({ code, signal })
      })
    })
    child.stdout.on('data', (chunk) => this.#onData(chunk))
    child.stderr.on('data', (chunk) => {
      this.#stderr += chunk.toString('utf8')
    })
    child.stdin.on('error', () => {
      // 子进程先退出时写 stdin 会 EPIPE：请求已经由 exit 统一 reject，这里吞掉。
    })
    child.on('error', (error) => {
      this.#failAll(new Error(`fake language server failed to start: ${error.message}`))
    })
    child.on('exit', (code, signal) => {
      this.#failAll(new Error(`fake language server exited (code=${String(code)}, signal=${String(signal)})`))
      const waiters = this.#notificationWaiters.splice(0)
      for (const waiter of waiters) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error(`fake language server exited while waiting for notification ${waiter.method}`))
      }
    })
  }

  /** 子进程 pid。 */
  get pid() {
    return this.#child.pid
  }

  /** 子进程对象（需要 kill/signal 的测试用）。 */
  get child() {
    return this.#child
  }

  /** 累积的 stderr 文本（logTail 断言用）。 */
  get stderrText() {
    return this.#stderr
  }

  /** 子进程退出结果（未退出时 undefined）。 */
  get exit() {
    return this.#exit
  }

  /**
   * 发一条请求并等 result。
   *
   * @param {string} method - JSON-RPC 方法。
   * @param {unknown} [params] - 参数（undefined = 不带 params 字段）。
   * @param {{timeoutMs?: number}} [options] - 超时覆盖。
   * @returns {Promise<unknown>} 应答 result。
   * @throws JSON-RPC error / 超时 / 进程退出时抛。
   */
  request(method, params, options = {}) {
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs
    const id = this.#nextId
    this.#nextId += 1
    return new Promise((resolve, reject) => {
      if (this.#disposed) {
        reject(new Error(`fake LSP client already disposed (request ${method})`))
        return
      }
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.#pending.set(id, { method, resolve, reject, timer })
      this.#write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  /**
   * 发一条通知（不期待应答）。
   *
   * @param {string} method - 通知方法。
   * @param {unknown} [params] - 参数。
   */
  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  /**
   * 应答一条服务端请求（自定义 `onServerRequest` 之外想手动回时用）。
   *
   * @param {number|string} id - 请求 id。
   * @param {unknown} result - 结果。
   */
  respond(id, result) {
    this.#write({ jsonrpc: '2.0', id, result })
  }

  /**
   * 注册服务端请求处理器（默认：`workspace/configuration` 回配置、其它回 null）。
   *
   * @param {(message: object) => unknown} handler - 同步或异步返回 result。
   * @returns {() => void} 取消注册。
   */
  onServerRequest(handler) {
    this.#serverRequestHandler = handler
    return () => {
      if (this.#serverRequestHandler === handler) this.#serverRequestHandler = undefined
    }
  }

  /**
   * 订阅所有服务端通知（除了 `waitForNotification` 消费之外想旁听时用）。
   *
   * @param {(message: object) => void} handler - 通知处理器。
   * @returns {() => void} 取消订阅。
   */
  onNotification(handler) {
    this.#notificationHandlers.add(handler)
    return () => {
      this.#notificationHandlers.delete(handler)
    }
  }

  /**
   * 等一条通知（先注册再触发，或用队列里已到达的）。
   *
   * @param {string} method - 通知方法名。
   * @param {{timeoutMs?: number, predicate?: (message: object) => boolean}} [options] - 超时 / 过滤。
   * @returns {Promise<object>} 通知消息。
   */
  waitForNotification(method, options = {}) {
    const predicate = options.predicate
    const queued = this.#notificationQueue.findIndex(
      (message) => message.method === method && (predicate === undefined || predicate(message)),
    )
    if (queued >= 0) {
      const [message] = this.#notificationQueue.splice(queued, 1)
      return Promise.resolve(message)
    }
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.#notificationWaiters.findIndex((waiter) => waiter.resolve === resolve)
        if (index >= 0) this.#notificationWaiters.splice(index, 1)
        reject(new Error(`timed out waiting for notification ${method} after ${timeoutMs}ms`))
      }, timeoutMs)
      this.#notificationWaiters.push({ method, predicate, resolve, reject, timer })
    })
  }

  /**
   * 标准握手：`initialize`（带默认参数，可覆盖）→ 等应答 → 发 `initialized`。
   *
   * @param {object} [overrides] - initialize params 的覆盖（浅合并）。
   * @returns {Promise<object>} initialize 结果（含 serverCapabilities）。
   */
  async initialize(overrides = {}) {
    const result = await this.request('initialize', { ...DEFAULT_INITIALIZE_PARAMS, ...overrides })
    this.initializeResult = result
    this.notify('initialized', {})
    return result
  }

  /**
   * 读假 server 的自省快照（`fake/state` 请求）。
   *
   * @returns {Promise<object>} 快照。
   */
  async state() {
    return this.request('fake/state')
  }

  /**
   * 关掉假 server（幂等；先 SIGTERM，2s 不退再 SIGKILL）。
   *
   * @returns {Promise<unknown>} 退出结果。
   */
  async dispose() {
    if (this.#disposed) return this.closed
    this.#disposed = true
    this.#failAll(new Error('fake LSP client disposed'))
    const waiters = this.#notificationWaiters.splice(0)
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('fake LSP client disposed'))
    }
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill('SIGTERM')
    const timedOut = Symbol('timeout')
    const outcome = await Promise.race([
      this.closed,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(timedOut), 2000)
        timer.unref?.()
      }),
    ])
    if (outcome === timedOut && this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill('SIGKILL')
      return this.closed
    }
    return outcome
  }

  /**
   * 写一帧到子进程 stdin。
   *
   * @param {object} message - JSON-RPC 消息。
   */
  #write(message) {
    if (this.#child.stdin.destroyed || this.#child.stdin.writableEnded) return
    this.#child.stdin.write(encodeLanguageServerFrame(message))
  }

  /**
   * 吃一块 stdout 数据，尽可能解出完整消息。
   *
   * @param {Buffer} chunk - 数据块。
   */
  #onData(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    for (;;) {
      const headerEnd = this.#buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) {
        if (this.#buffer.length > 16 * 1024) {
          this.#buffer = Buffer.alloc(0)
          this.#failAll(new Error('malformed LSP frame from fake server: header does not terminate'))
        }
        return
      }
      const header = this.#buffer.subarray(0, headerEnd).toString('ascii')
      const match = /(?:^|\r\n)content-length:\s*(\d+)/i.exec(header)
      if (match === null) {
        this.#buffer = this.#buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      const bodyStart = headerEnd + 4
      if (this.#buffer.length < bodyStart + length) return
      const body = this.#buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      this.#buffer = this.#buffer.subarray(bodyStart + length)
      let message
      try {
        message = JSON.parse(body)
      } catch {
        continue
      }
      this.#dispatch(message)
    }
  }

  /**
   * 分发一条已解析的消息：应答 / 服务端请求 / 通知。
   *
   * @param {object} message - JSON-RPC 消息。
   */
  #dispatch(message) {
    const isResponse =
      message.id !== undefined && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))
    if (isResponse) {
      const pending = this.#pending.get(message.id)
      if (pending === undefined) return
      this.#pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error !== undefined) {
        const error = new Error(
          `${pending.method} failed: ${String(message.error.message)} (code ${String(message.error.code)})`,
        )
        error.code = message.error.code
        pending.reject(error)
        return
      }
      pending.resolve(message.result)
      return
    }
    if (message.id !== undefined && message.method !== undefined) {
      this.#handleServerRequest(message)
      return
    }
    if (message.method !== undefined) this.#handleNotification(message)
  }

  /**
   * 处理服务端发来的请求（握手时 `workspace/configuration`）；处理器抛错时回 error。
   *
   * @param {object} message - JSON-RPC 请求。
   */
  async #handleServerRequest(message) {
    try {
      const handler = this.#serverRequestHandler
      let result
      if (handler !== undefined) {
        result = await handler(message)
      } else if (message.method === 'workspace/configuration' && this.#configurationResult !== undefined) {
        result = [this.#configurationResult]
      } else {
        result = null
      }
      this.respond(message.id, result)
    } catch (error) {
      this.#write({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  /**
   * 处理服务端通知：记下来、通知订阅者、唤醒 `waitForNotification` 的等待者。
   *
   * @param {object} message - JSON-RPC 通知。
   */
  #handleNotification(message) {
    this.notifications.push(message)
    for (const handler of [...this.#notificationHandlers]) handler(message)
    const index = this.#notificationWaiters.findIndex(
      (waiter) =>
        waiter.method === message.method &&
        (waiter.predicate === undefined || waiter.predicate(message)),
    )
    if (index >= 0) {
      const [waiter] = this.#notificationWaiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(message)
      return
    }
    this.#notificationQueue.push(message)
  }

  /**
   * 进程退出 / 致命错误时把在飞请求全部 reject（调用方不会等一个永远不来的响应）。
   *
   * @param {Error} error - 失败原因。
   */
  #failAll(error) {
    const pending = [...this.#pending.values()]
    this.#pending.clear()
    for (const entry of pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }
}
