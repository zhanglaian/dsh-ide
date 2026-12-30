/**
 * 注册表的三个裸 HTTP 路由（契约 §2 / §3 / §5 / §7）。
 *
 * | 路由 | 方法 | 作用 |
 * |---|---|---|
 * | `/__dsh_remote/ports` | GET | 全量快照 |
 * | `/__dsh_remote/ports/events` | GET | SSE 增量（snapshot / upsert / remove / ping） |
 * | `/__dsh_remote/ports/report` | POST | 终端客户端半身的候选上报（唯一写面） |
 *
 * ## 围栏
 *
 * 三条都过 {@link gate}：Host 回环 + `X-DSH-Remote` 非空 + 方法匹配，否则**统一 404**
 * （不暴露"这里有个路由"）。`report` 额外要求 JSON、字段白名单、每 terminalId
 * 每秒 ≤5 次、同端口 5s 去重，而且**host 侧必须 TCP 验证通过才入表** ——
 * 即使被恶意页面命中，最多多一条"远端确实在监听"的候选。
 *
 * ## 为什么 SSE 用 `subscribe()` 而不是轮询
 *
 * 注册表本来就知道"什么时候变了"；让客户端每 500ms 拉一次全量是把事件源
 * 重新降级成轮询。这里只在变更时写一帧，无变化每 15s 一帧 ping。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PortReport, PortReportResult } from './types.js'
import { gate, sendJson, sendText, type WebServerLike } from './fence.js'
import type { PortsRegistry } from './registry.js'
import { detectCwdPorts, tailLabel } from './config-detect.js'

/** 全量快照路由。 */
export const PORTS_PATH = '/__dsh_remote/ports'
/** SSE 增量路由。 */
export const PORTS_EVENTS_PATH = '/__dsh_remote/ports/events'
/** 候选上报路由。 */
export const PORTS_REPORT_PATH = '/__dsh_remote/ports/report'

/** 订阅者上限（契约 §5：超出直接 503，客户端重连即可）。 */
export const MAX_SSE_SUBSCRIBERS = 16

/** 无变化时的 ping 间隔。 */
export const SSE_PING_MS = 15_000

/** report 请求体上限（字段都很小，8KB 足够）。 */
export const REPORT_MAX_BYTES = 8 * 1024

/** 每 terminalId 每秒最多几次上报（契约 §7）。 */
export const REPORT_RATE_PER_SECOND = 5

/** 同 terminalId 同端口的去重窗口。 */
export const REPORT_DEDUPE_MS = 5000

/** 路由构造选项。 */
export interface PortsRouteOptions {
  readonly registry: PortsRegistry
  readonly log?: { debug(message: string): void }
  readonly now?: () => number
  readonly maxSubscribers?: number
  readonly pingMs?: number
}

/** 一条 SSE 连接。 */
interface Subscriber {
  readonly response: ServerResponse
  readonly send: (event: string, id: number, data: unknown) => void
  readonly close: () => void
}

/**
 * 注册三条路由。
 *
 * @param webServer - `ctx.webServer` 的结构化子集。
 * @param options - 注册表与可注入参数。
 * @returns 卸载函数（交给 `ctx.effect`）。
 */
export function registerPortsRoutes(webServer: WebServerLike, options: PortsRouteOptions): () => void {
  const state: RouteState = { options, subscribers: new Set<Subscriber>() }
  const disposers = [
    // 三条路由都自带 `gate` 围栏（Host 回环 + X-DSH-Remote + 方法），所以对
    // DSH 0.3 宿主显式声明 `auth: 'anonymous'`：否则宿主默认 `required`，没带
    // 登录 Cookie 的 Node/原生客户端会在进 handler 之前就吃 401。放宽的只是
    // 宿主认证闸门，`gate` 的围栏仍完整保留（0.2.2 宿主忽略这个字段）。
    webServer.register({
      kind: 'exact',
      path: PORTS_PATH,
      auth: 'anonymous',
      handler: (request, response) => {
        if (!gate(request, response, 'GET')) return
        sendJson(response, 200, options.registry.snapshot())
      },
    }),
    webServer.register({
      kind: 'exact',
      path: PORTS_EVENTS_PATH,
      auth: 'anonymous',
      handler: (request, response) => {
        handleEvents(state, request, response)
      },
    }),
    webServer.register({
      kind: 'exact',
      path: PORTS_REPORT_PATH,
      auth: 'anonymous',
      handler: (request, response) => handleReport(options, request, response),
    }),
  ]
  return () => {
    for (const dispose of disposers) dispose()
    for (const subscriber of [...state.subscribers]) subscriber.close()
  }
}

/** 路由内部状态（每条注册各一份，互不串）。 */
interface RouteState {
  readonly options: PortsRouteOptions
  readonly subscribers: Set<Subscriber>
}

/**
 * 处理 SSE 连接。
 *
 * @param state - 路由状态。
 * @param request - 请求。
 * @param response - 响应。
 */
function handleEvents(state: RouteState, request: IncomingMessage, response: ServerResponse): void {
  if (!gate(request, response, 'GET')) return
  const max = state.options.maxSubscribers ?? MAX_SSE_SUBSCRIBERS
  if (state.subscribers.size >= max) {
    sendText(response, 503, 'too many subscribers')
    return
  }
  const registry = state.options.registry
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-content-type-options': 'nosniff',
  })
  // 头部写完之后立刻发一帧全量快照：客户端拿到就能建表，不必再发一次 GET。
  response.write(frame('snapshot', registry.revision, registry.snapshot()))

  let closed = false
  const cleanup = (): void => {
    if (closed) return
    closed = true
    clearInterval(ping)
    unsubscribe()
    state.subscribers.delete(subscriber)
    if (!response.writableEnded) response.end()
  }
  const subscriber: Subscriber = {
    response,
    send: (event, id, data) => {
      response.write(frame(event, id, data))
    },
    close: cleanup,
  }

  const ping = setInterval(() => {
    const snapshot = registry.snapshot()
    subscriber.send('ping', snapshot.revision, { revision: snapshot.revision, updatedAt: snapshot.updatedAt })
  }, state.options.pingMs ?? SSE_PING_MS)
  ping.unref?.()

  const unsubscribe = registry.subscribe((event) => {
    if (event.type === 'snapshot') {
      subscriber.send('snapshot', event.revision, event.snapshot)
      return
    }
    if (event.type === 'upsert') {
      subscriber.send('upsert', event.revision, { revision: event.revision, port: event.port })
      return
    }
    subscriber.send('remove', event.revision, { revision: event.revision, port: event.port })
  })

  state.subscribers.add(subscriber)
  response.on('close', cleanup)
  response.on('error', cleanup)
}

/**
 * 拼一帧 SSE（`data:` 一律单行 JSON）。
 *
 * @param event - 事件名。
 * @param id - revision。
 * @param data - 负载。
 * @returns 可以直接 `write()` 的文本。
 */
export function frame(event: string, id: number, data: unknown): string {
  return `event: ${event}\nid: ${String(id)}\ndata: ${JSON.stringify(data)}\n\n`
}

/**
 * 处理候选上报。
 *
 * @param options - 注册表与时间源。
 * @param request - 请求。
 * @param response - 响应。
 */
async function handleReport(
  options: PortsRouteOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const now = options.now ?? Date.now
  if (!gate(request, response, 'POST')) return
  const contentType = request.headers['content-type']
  if (typeof contentType !== 'string' || !contentType.toLowerCase().split(';')[0]?.trim().startsWith('application/json')) {
    sendText(response, 404, 'not found')
    return
  }
  const body = await readBody(request, REPORT_MAX_BYTES)
  if (body === undefined) {
    sendJson(response, 200, { accepted: false, reason: 'invalid' } satisfies PortReportResult)
    return
  }
  const report = parseReport(body)
  if (report === undefined) {
    sendJson(response, 200, { accepted: false, reason: 'invalid' } satisfies PortReportResult)
    return
  }

  const limiter = reportLimiterOf(options)
  const time = now()
  if (!limiter.allow(report.terminalId, time)) {
    sendJson(response, 429, { accepted: false, reason: 'rate-limited' } satisfies PortReportResult)
    return
  }
  if (limiter.duplicate(report.terminalId, report.port, time)) {
    sendJson(response, 200, { accepted: true } satisfies PortReportResult)
    return
  }

  const label = report.cwd === undefined || report.cwd === '' ? report.terminalId : `${tailLabel(report.cwd)} · 终端`
  const accepted = await options.registry.assert(report.port, {
    owner: 'terminal',
    label,
    source: report.source,
    terminalId: report.terminalId,
  })
  // 客户端上报带 cwd 时，顺手把该目录的项目配置端口也读一遍（契约 §4 `project-config`）。
  // 这条链是"P2 不可用"时的补位：输出识别 / 命令行上报带来的 cwd 也能让 host 读到
  // `application.yml` / `.env` / `package.json` 里的端口；配置候选同样要过 TCP 验证。
  if (report.cwd !== undefined && report.cwd !== '') {
    await assertCwdConfig(options, report.terminalId, report.cwd, label)
  }
  sendJson(response, 200, { accepted, ...(accepted ? {} : { reason: 'not-listening' }) } satisfies PortReportResult)
  options.log?.debug(`ports: report ${report.terminalId}:${String(report.port)} accepted=${String(accepted)}`)
}

/**
 * 读某个上报 cwd 的项目配置端口并入表。
 *
 * @param options - 路由选项（含注册表）。
 * @param terminalId - 上报方终端 id。
 * @param cwd - 终端初始工作目录。
 * @param label - 规则标签。
 */
async function assertCwdConfig(
  options: PortsRouteOptions,
  terminalId: string,
  cwd: string,
  label: string,
): Promise<void> {
  let hints
  try {
    hints = await detectCwdPorts(cwd)
  } catch {
    return
  }
  for (const hint of hints) {
    await options.registry.assert(hint.port, {
      owner: 'terminal',
      label,
      source: 'project-config',
      terminalId,
    })
  }
}

/** 限速器（闭包状态）。 */
interface ReportLimiter {
  allow(terminalId: string, now: number): boolean
  duplicate(terminalId: string, port: number, now: number): boolean
}

/** 每个路由注册一份限速器；用 WeakMap 挂到 options 对象上。 */
const limiters = new WeakMap<PortsRouteOptions, ReportLimiter>()

/**
 * 取（或造）这份注册对应的限速器。
 *
 * @param options - 路由选项对象（同一份注册复用同一个）。
 * @returns 限速器。
 */
function reportLimiterOf(options: PortsRouteOptions): ReportLimiter {
  const existing = limiters.get(options)
  if (existing !== undefined) return existing
  const recent = new Map<string, number[]>()
  const dedupe = new Map<string, number>()
  const limiter: ReportLimiter = {
    allow: (terminalId, now) => {
      const times = (recent.get(terminalId) ?? []).filter((time) => now - time < 1000)
      if (times.length >= REPORT_RATE_PER_SECOND) {
        recent.set(terminalId, times)
        return false
      }
      times.push(now)
      recent.set(terminalId, times)
      return true
    },
    duplicate: (terminalId, port, now) => {
      const key = `${terminalId}:${String(port)}`
      const at = dedupe.get(key)
      if (at !== undefined && now - at < REPORT_DEDUPE_MS) return true
      dedupe.set(key, now)
      return false
    },
  }
  limiters.set(options, limiter)
  return limiter
}

/**
 * 读请求体（带上限）。
 *
 * @param request - 请求。
 * @param maxBytes - 字节上限。
 * @returns 文本；超限/出错时 undefined。
 */
function readBody(request: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let size = 0
    const chunks: Buffer[] = []
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        finish(undefined)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      finish(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', () => {
      finish(undefined)
    })
  })
}

/**
 * 校验上报载荷（白名单字段 + 范围）。
 *
 * @param body - 请求体文本。
 * @returns 合法时返回载荷；否则 undefined。
 */
export function parseReport(body: string): PortReport | undefined {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const terminalId = record.terminalId
  const port = record.port
  const source = record.source
  const evidence = record.evidence
  const cwd = record.cwd
  if (typeof terminalId !== 'string' || terminalId.length === 0 || terminalId.length > 64) return undefined
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  if (source !== 'terminal-output' && source !== 'command-line' && source !== 'project-config') return undefined
  if (evidence !== undefined && (typeof evidence !== 'string' || evidence.length > 200)) return undefined
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.length > 1024)) return undefined
  return {
    terminalId,
    port,
    source,
    ...(evidence === undefined ? {} : { evidence }),
    ...(cwd === undefined ? {} : { cwd }),
  }
}
