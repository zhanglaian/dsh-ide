/**
 * 宿主侧唯一的一条路由：把 xterm 懒加载块发出去。
 *
 * ## 为什么需要宿主路由
 *
 * 浏览器里 xterm 是几百 KB，不该进启动路径。DSH 的客户端加载器没有代码分割能力
 * （factory 里的 `require` 只认种子模块和已加载的插件行，网络上的块拿不到），
 * 所以懒加载只能自己搭：客户端插一个
 * `<script src="/devtools-terminal/bundle/chunk-terminal.js">`，这个 URL 由宿主发。
 *
 * ## 两个必须守住的点
 *
 * 1. **白名单**：`<name>` 直接拼进文件路径，不校验就是任意文件读取。
 * 2. **Host 围栏**：这个路由不需要会话、不需要工作区，所以任何能访问到端口的
 *    东西都能拿到。绑定在回环上时要求 Host 也是回环名 —— 否则一个恶意网页
 *    可以用 DNS rebinding 把请求打进来读本地文件。绑定 `0.0.0.0` 时用户
 *    已经明确选择对外，放行。
 *
 * （与 `dsh-ide-workbench` 的同名函数刻意各自实现：这是安全边界，
 * 让它跟着各自的路由表走，比共享一份更不容易被改坏。）
 */
import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

/** 路由前缀（客户端 `chunk-loader.ts` 里的 URL 必须与它一致）。 */
export const PREFIX = '/devtools-terminal'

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
  return ctx.webServer.register({
    kind: 'prefix',
    path: `${PREFIX}/bundle`,
    handler: (request, response) => {
      serveBundle(ctx, request, response)
    },
  })
}

/**
 * 发一个懒加载块。
 *
 * @param ctx - host 上下文。
 * @param request - 请求。
 * @param response - 响应。
 */
async function serveBundle(ctx: Context, request: IncomingMessage, response: ServerResponse): Promise<void> {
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
  const stream = createReadStream(new URL(name, clientDir))
  try {
    await once(stream, 'open')
  } catch {
    send(response, 404, 'not found')
    return
  }
  response.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  stream.pipe(response)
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
