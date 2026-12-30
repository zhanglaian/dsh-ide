/**
 * **Vue 的浏览器调试适配器**（票 15 / ADR-0033 修订）。
 *
 * ## 这个适配器回答什么
 *
 * Vue 的运行时是浏览器里的 JS（Vite 编译后的模块 + `.vue` sourcemap）。调试
 * 目标不是我们启动的进程，而是 dev server 打开的**页面**：`vue-dev` 运行配置
 * 负责起 dev server，本适配器负责
 *
 * 1. 等页面地址（`http://localhost:<expected port>`）可达；
 * 2. 选一个空闲端口启动托管 Chrome（票 14 的 `connectBrowser`）；
 * 3. 把页面 CDP 会话交回核心 —— 断点经 sourcemap 落到 Vite 生成脚本上。
 *
 * ## 为什么端口由适配器选
 *
 * `connectBrowser` 需要 Chrome 的远程调试端口，但宿主给浏览器目标的上下文只有
 * `{ root, url, platform }`（没有端点）。`findFreePort` 在核心 `runs` 里，语言
 * 插件不能 import 它，所以这里用 `node:net` 绑 0 端口再释放 —— 与宿主同一策略。
 *
 * ## 缺浏览器
 *
 * `inspect()` 用票 14 的 `findBrowserExecutable` 回答「这台机器能不能调」：
 * 找不到 Chrome 时把可读原因带给设置页 / 调试入口（`VUE_BROWSER_PATH` 是当前的
 * 手动覆盖；`vue.browserPath` 设置项留给后续票，见票 Comments）。
 *
 * ## 只认 `createBackend`
 *
 * 浏览器目标没有端点可交给外部 DAP 传输：适配器必须自己拥有「启动 / 找到页面」
 * 这条能力。因此本适配器只声明 `createBackend`，`target: 'browser'`。
 */
import { createServer } from 'node:net'
import type {
  DebugAdapterCapabilities,
  DebugAdapterInspection,
  DebugAdapterResolveContext,
  DebugBackendLike,
  DebugTargetKind,
} from '../contracts.js'
import { connectBrowser, findBrowserExecutable } from '@zhangzhian/dsh-ide-runtime-node'
import { VUE_LANGUAGE_ID } from '../language-service/locate.js'

/** 稳定适配器 id（日志 / 设置键用）。 */
export const VUE_DEBUG_ADAPTER_ID = 'vue-browser'

/**
 * 九项能力位。
 *
 * 与票 14 的页面后端一致：attach（连页面）、evaluate（在暂停帧里求值）与
 * 条件断点 / 命中次数 / 日志点为真（`BrowserCdpBackend` 把三者编译成一条 V8
 * 断点条件表达式，日志经 `Runtime.addBinding` 回传；见 runtime-node 的
 * `cdp-breakpoints.ts`）。异常断点 / 变量改写 / 热替换不开口。`launch` 为假：
 * 调试会话的语义是 attach 页面（浏览器由后端启动，但目标先存在）。
 */
export const VUE_DEBUG_CAPABILITIES: DebugAdapterCapabilities = Object.freeze({
  attach: true,
  launch: false,
  conditionalBreakpoints: true,
  hitCondition: true,
  logPoints: true,
  evaluate: true,
  setVariable: false,
  exceptionBreakpoints: false,
  hotSwap: false,
})

/** 等 dev server 可达的总超时（Vite 冷启动 + 依赖预构建通常远小于它）。 */
export const VUE_DEV_SERVER_TIMEOUT_MS = 30_000

/** 等 dev server 的重试间隔。 */
export const VUE_DEV_SERVER_RETRY_MS = 250

/** 打开浏览器后端所需的参数（`connectBrowser` 的子集；单测注入假实现）。 */
export interface VueBrowserConnectOptions {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** dev server 的 origin（`http://localhost:5173`，不带路径）。 */
  readonly origin: string
  /** 要打开的页面 URL。 */
  readonly url: string
  /** Chrome 远程调试端口（适配器自己选空闲端口）。 */
  readonly port: number
  /** 是否无头（生产固定 false：用户要看页面）。 */
  readonly headless: boolean
  /** dev server 的项目根（工作区相对；来自运行配置的 cwd）。 */
  readonly basePath?: string | undefined
  /** 宿主日志（适配器 / 后端诊断写进统一日志）。 */
  readonly log?: ((message: string) => void) | undefined
}

/** 连接浏览器（缺省 = 票 14 的 `connectBrowser`）。 */
export type VueBrowserConnector = (options: VueBrowserConnectOptions) => Promise<DebugBackendLike>

/** 查找 Chrome 可执行文件（缺省 = `findBrowserExecutable`；不可用时抛可读错误）。 */
export type VueBrowserFinder = () => string

/** 选一个空闲的浏览器调试端口。 */
export type VueBrowserPortFinder = () => Promise<number>

/** 等 dev server 可达；超时给可读错误。 */
export type VueDevServerWaiter = (url: string) => Promise<void>

/** 适配器依赖（生产默认值；单测注入假实现，不启动真 Chrome）。 */
export interface VueDebugAdapterDeps {
  /** 连接浏览器（缺省 = `connectBrowser`）。 */
  readonly connectBrowser?: VueBrowserConnector | undefined
  /** Chrome 可执行文件查找（缺省 = `findBrowserExecutable`）。 */
  readonly findBrowser?: VueBrowserFinder | undefined
  /** 空闲端口查找（缺省 = {@link findFreeBrowserPort}）。 */
  readonly findBrowserPort?: VueBrowserPortFinder | undefined
  /** 等 dev server（缺省 = {@link waitForDevServer}）。 */
  readonly waitForDevServer?: VueDevServerWaiter | undefined
  /** 宿主日志（Chrome stderr / 连接过程）。 */
  readonly log?: ((message: string) => void) | undefined
}

/** 从任意错误取一句话（不把原始对象直接塞给用户）。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 选一个空闲的回环端口（绑定后立刻释放）。
 *
 * @returns 可用端口。
 */
export async function findFreeBrowserPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', (cause) => {
      reject(new Error(`could not find a free browser debugging port: ${messageOf(cause)}`))
    })
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close((cause) => {
        if (cause !== undefined) {
          reject(new Error(`could not release the browser debugging port: ${messageOf(cause)}`))
          return
        }
        if (port < 1) {
          reject(new Error('could not find a free browser debugging port: the OS returned no port'))
          return
        }
        resolve(port)
      })
    })
  })
}

/**
 * 等 dev server 的页面地址可达。
 *
 * 为什么必须等：`connectBrowser` 只发现**一次**页面；dev server 还没起来时 Chrome
 * 打开的是错误页，attach 上去既没有 Vite 模块也没有 sourcemap，用户看到的是
 * 「断点永远不命中」。这里只要求「TCP/HTTP 有响应」（任何状态码都算起来），
 * 不解析页面内容。
 *
 * @param url - 页面地址。
 * @param options - 超时 / 重试间隔（单测可缩短）。
 */
export async function waitForDevServer(
  url: string,
  options: { readonly timeoutMs?: number; readonly retryDelayMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? VUE_DEV_SERVER_TIMEOUT_MS
  const retryDelayMs = options.retryDelayMs ?? VUE_DEV_SERVER_RETRY_MS
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      await fetch(url, { method: 'GET', redirect: 'manual' })
      return
    } catch (cause) {
      lastError = messageOf(cause)
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
  }
  throw new Error(
    `the Vue dev server at "${url}" did not become reachable within ${String(Math.round(timeoutMs / 1000))}s` +
      (lastError === '' ? '' : `: ${lastError}`) +
      '; start the dev server first (check the command in this run configuration)',
  )
}

/** 页面地址的 origin（`http://localhost:5173/src/App.vue` → `http://localhost:5173`）。 */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    throw new Error(`the Vue debug page URL is invalid: "${url}"`)
  }
}

/**
 * 可用性检测：本机找得到 Chrome / Chromium 吗。
 *
 * @param deps - 查找实现（单测注入）。
 * @returns 可用 / 不可用 + 可读原因。
 */
function inspectBrowser(deps: VueDebugAdapterDeps): DebugAdapterInspection {
  try {
    ;(deps.findBrowser ?? (() => findBrowserExecutable()))()
    return { available: true }
  } catch (cause) {
    return { available: false, reason: messageOf(cause) }
  }
}

/** 本地调试适配器形状（v2 `vue#vue-debugger` provider 的直接实现来源）。 */
export interface VueDebugAdapter {
  readonly id: string
  readonly languageIds: readonly string[]
  readonly target: DebugTargetKind
  readonly capabilities: DebugAdapterCapabilities
  readonly createBackend: (context: DebugAdapterResolveContext) => Promise<DebugBackendLike>
  readonly inspect: () => DebugAdapterInspection
}

/**
 * 造 Vue 的调试适配器（本地形状；v2 provider 包装成 `vue#vue-debugger`）。
 *
 * @param deps - 连接 / 查找 / 等待实现（单测注入假实现）。
 * @returns 本地调试适配器。
 */
export function createVueDebugAdapter(deps: VueDebugAdapterDeps = {}): VueDebugAdapter {
  const connect: VueBrowserConnector =
    deps.connectBrowser ??
    ((options) =>
      connectBrowser({
        root: options.root,
        origin: options.origin,
        url: options.url,
        port: options.port,
        headless: options.headless,
        ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
        ...(options.log === undefined ? {} : { log: options.log }),
      }))
  const wait: VueDevServerWaiter =
    deps.waitForDevServer ?? ((url) => waitForDevServer(url))
  const findPort: VueBrowserPortFinder = deps.findBrowserPort ?? findFreeBrowserPort

  return {
    id: VUE_DEBUG_ADAPTER_ID,
    languageIds: [VUE_LANGUAGE_ID],
    target: 'browser',
    capabilities: { ...VUE_DEBUG_CAPABILITIES },
    createBackend: async (context: DebugAdapterResolveContext): Promise<DebugBackendLike> => {
      const url = context.url?.trim() ?? ''
      if (url === '') {
        throw new Error(
          'Vue debugging needs the page URL, but the host did not provide one; ' +
            'start the dev server with Debug from a run configuration that has an expected port',
        )
      }
      const origin = originOf(url)
      await wait(url)
      const port = await findPort()
      return await connect({
        root: context.root,
        origin,
        url,
        port,
        headless: false,
        basePath: context.cwd ?? '',
        ...(context.log === undefined ? {} : { log: context.log }),
      })
    },
    inspect: () => inspectBrowser(deps),
  }
}
