/**
 * 裸 HTTP 路由的**围栏**（契约 §2）。
 *
 * ## 为什么是 404 而不是 403 / 405
 *
 * 客户端只区分"200 = 有路由 / 其它 = 没有"，而扫描器能从 403 / 405 读出
 * "这里确实有个东西"。统一 404 让"路径不存在"和"路径存在但不让你调"
 * 在响应上不可区分 —— 不泄漏信息，也不影响真实客户端（它永远带对头和回环 Host）。
 *
 * ## 为什么只认回环 Host
 *
 * DNS rebinding 的攻击面是"攻击者让浏览器把 evil.com 解析到 127.0.0.1，
 * 然后用 `Host: evil.com` 打过来"。浏览器会把 Host 设成攻击者域名，所以这一条
 * 就挡住了。**刻意不实现** `dsh-ide-files` 里"绑定 0.0.0.0 时放行"的分支：
 * 注册表是内部写面，没有对外暴露的产品需求（见契约 §10 的注意条目）。
 *
 * 这一层是纯字符串判断（`req` 只按结构取 `method` / `headers`），方便单测喂假请求。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

/** 客户端必须带的请求头（值非空即可）。 */
export const REMOTE_HEADER = 'x-dsh-remote'

/** 认定为回环的 Host 名。 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * 路由处理函数用到的最小请求形状。
 *
 * 不直接写 `IncomingMessage` 是为了单测能喂普通对象；运行时 node:http 的请求
 * 天然满足它。
 */
export interface RequestLike {
  readonly method?: string | undefined
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
}

/**
 * `ctx.webServer` 的最小结构。
 *
 * ⚠️ **刻意不 import `@deepseek-ai/dsh-host-webserver`**：那个包不在本包的
 * `peerDependencies` 里，为了一个 `register` 的签名去加依赖会把 pnpm 的解析
 * 表面扩大（而且插件与 dsh 版本不匹配时类型先红）。所以照 `dsh-ide-files`
 * 的做法在自己的上下文里描述用到的这一个方法。
 */
export interface WebRouteLike {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>
  /**
   * DSH 0.3 的 `WebRoute.auth`（缺省 `required`）：路由在进入 handler 之前先过
   * 宿主的认证闸门。本包编译期类型仍是 DSH 0.2.2，那里没有这个字段，所以在
   * 本地结构类型里补上 —— 0.3 宿主据此把自围栏路由标成 `anonymous`；0.2.2
   * 宿主不认识多余字段，原样忽略（不改变行为）。
   */
  readonly auth?: WebAuthPolicyLike | undefined
}

/** DSH 0.3 路由认证策略的本地镜像（`'anonymous' | 'required' | 'deny'`）。 */
export type WebAuthPolicyLike = 'anonymous' | 'required' | 'deny'

/** `ctx.webServer` 的结构化子集。 */
export interface WebServerLike {
  /** 绑定地址；缺席时按"回环"处理（路由围栏本身仍要求 Host 回环）。 */
  readonly host?: string | undefined
  register(route: WebRouteLike): () => void
}

/**
 * 从 `Host` 头里取主机名（去掉端口，保留 IPv6 方括号）。
 *
 * @param host - `Host` 头原文（`127.0.0.1:3080` / `[::1]:3080` / `localhost`）。
 * @returns 主机名；空串时返回空串。
 */
export function hostnameOf(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end < 0 ? host : host.slice(0, end + 1)
  }
  // 裸 IPv6 字面量（`::1`）里冒号不止一个，不能按"主机:端口"切。
  if (host.split(':').length > 2) return host
  return host.split(':')[0] ?? host
}

/**
 * 这个请求可信吗（Host 回环 + `X-DSH-Remote` 非空）。
 *
 * @param request - 请求（只读 method 之外的头）。
 * @returns 满足围栏时为 true。
 */
export function isTrustedRequest(request: RequestLike): boolean {
  const header = request.headers[REMOTE_HEADER]
  if (typeof header !== 'string' || header === '') return false
  const host = request.headers.host
  if (typeof host !== 'string' || host === '') return false
  return LOOPBACK.has(hostnameOf(host))
}

/**
 * 围栏 + 方法检查。
 *
 * @param request - 请求。
 * @param response - 响应。
 * @param method - 期望的方法。
 * @returns 通过时为 true；否则已经写过 404。
 */
export function gate(request: RequestLike, response: ServerResponse, method: string): boolean {
  if (request.method !== method || !isTrustedRequest(request)) {
    sendText(response, 404, 'not found')
    return false
  }
  return true
}

/**
 * 回一个 JSON 响应。
 *
 * @param response - 响应。
 * @param status - 状态码。
 * @param body - 可 JSON 序列化的负载。
 */
export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.writableEnded) return
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(body))
}

/**
 * 回一个短文本响应。
 *
 * @param response - 响应。
 * @param status - 状态码。
 * @param body - 文本。
 */
export function sendText(response: ServerResponse, status: number, body: string): void {
  if (response.headersSent || response.writableEnded) return
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}
