/**
 * 宿主侧唯一的一条路由：把懒加载块发出去。
 *
 * ## 为什么需要宿主路由
 *
 * 浏览器里 xterm 是几百 KB，不该进启动路径。DSH 的客户端加载器**没有**代码
 * 分割能力（factory 里 `require` 不到网络上的块），所以懒加载只能自己搭：
 * 客户端插一个 `<script src="/devtools-workbench/bundle/chunk-terminal.js">`，
 * 这个 URL 由宿主发。
 *
 * ## 两个必须守住的点
 *
 * 1. **白名单**：`<name>` 直接拼进文件路径，不校验就是任意文件读取。
 *    只放行 `chunk-terminal.js` 这一个名字。
 * 2. **Host 围栏**：这个路由不需要会话、不需要工作区，所以任何能访问到端口的
 *    东西都能拿到。绑定在回环上时要求 Host 也是回环名 —— 否则一个恶意网页
 *    可以用 DNS rebinding 把请求打进来读本地文件。绑定 `0.0.0.0` 时用户
 *    已经明确选择对外，放行。
 *
 * 信任围栏的细节与 `dsh-ide-files` 的同名函数一致（两边都独立实现，
 * 故意不共享：这是**安全边界**，让它跟着各自的路由表走更不容易被改坏）。
 */
import { createReadStream } from 'node:fs'
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

/** 路由前缀。 */
const PREFIX = '/devtools-workbench'

/** 允许发出去的产物名（白名单，**不要**改成读目录）。 */
const BUNDLE_NAMES = new Set(['chunk-terminal.js'])

/** 认定为回环的 Host 名。 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

/** 客户端产物目录。 */
const clientDir = new URL('../client/', import.meta.url)

/**
 * 注册路由。
 *
 * @param ctx - host 上下文（需要 `ctx.webServer`）。
 * @returns 卸载函数。
 */
export function registerRoutes(ctx: Context): () => void {
  const disposeBundle = ctx.webServer.register({
    kind: 'prefix',
    path: `${PREFIX}/bundle`,
    handler: (request, response) => {
      serveBundle(ctx, request, response)
    },
  })
  return () => {
    disposeBundle()
  }
}

/**
 * 发一个懒加载块。
 *
 * @param ctx - host 上下文。
 * @param request - 请求。
 * @param response - 响应。
 */
function serveBundle(ctx: Context, request: IncomingMessage, response: ServerResponse): void {
  if (!trusted(request, ctx)) {
    send(response, 403, 'forbidden')
    return
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    send(response, 405, 'method not allowed')
    return
  }
  const name = decodeURIComponent((request.url ?? '').split('?')[0] ?? '').slice(`${PREFIX}/bundle/`.length)
  if (!BUNDLE_NAMES.has(name)) {
    // 白名单之外一律 404（**不要**回显 name：那是反射）。
    send(response, 404, 'not found')
    return
  }
  const url = new URL(name, clientDir)
  const stream = createReadStream(url)
  stream.once('error', () => {
    // 还没提交响应头才能改状态码；已经提交了就只剩 destroy。
    if (!response.headersSent) send(response, 404, 'not found')
    else response.destroy()
  })
  void (async () => {
    try {
      // ⚠️ 先等 `open` 再写响应头：文件不存在时 `createReadStream` 的错误是
      //    异步来的，先 `writeHead(200)` 再报错就变成了"200 + 空响应体"，
      //    客户端拿到一个语法错误的 JS，报错信息完全指不到这里。
      await once(stream, 'open')
    } catch {
      return
    }
    if (response.headersSent || response.writableEnded) return
    response.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    stream.pipe(response)
  })()
}

/**
 * 请求来自可信来源吗。
 *
 * @param request - 请求。
 * @param ctx - host 上下文。
 * @returns 可信时为 `true`。
 */
function trusted(request: IncomingMessage, ctx: Context): boolean {
  if (ctx.webServer.host === '0.0.0.0') return true
  const host = request.headers.host ?? ''
  // Host 可能带端口：`127.0.0.1:3080`。
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : (host.split(':')[0] ?? '')
  return LOOPBACK.has(name)
}

/**
 * 回一个短文本响应。
 *
 * @param response - 响应。
 * @param status - 状态码。
 * @param body - 响应体。
 */
function send(response: ServerResponse, status: number, body: string): void {
  if (response.headersSent || response.writableEnded) return
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}
