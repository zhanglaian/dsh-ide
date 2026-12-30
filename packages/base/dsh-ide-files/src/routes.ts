/**
 * 裸 HTTP 路由 —— **只做 Remote 做不了的事**。
 *
 * 三件事必须走 HTTP，因为浏览器需要的是一个 **URL**：
 *
 * 1. `GET /devtools-files/file` —— `<img src>` / `<video src>` / 下载。
 *    浏览器不会替我们调 Remote 再把字节塞进 `src`。
 * 2. `GET /devtools-files/html/<sid>/<path>` —— HTML 预览的沙箱 iframe。
 *    必须是**路径形**的 URL（不是查询串），否则预览页里的相对引用
 *    （`./style.css`、`../assets/logo.png`）没法解析回这条路由。
 * 3. `POST /devtools-files/upload` —— 拖拽上传。请求体是原始字节流，
 *    走 Remote 要先 base64，体积和内存都翻倍。
 *
 * 外加一条 `GET /devtools-files/bundle/*` 发懒加载块（mermaid / xterm）。
 *
 * 还有一条 `GET /__dsh_remote/health` —— **存活探针**，见 {@link registerHealthRoute}。
 * 它不是给浏览器用的，是给桌面/移动客户端（dsh-electron / dsh-mobile）用的：
 * 客户端要一个确定性的"这个 dsh 进程还活着吗"，而不是靠 `ps` / 端口枚举去猜。
 *
 * 写操作**不**在这里 —— 它们在 `service.ts` 里走 Typert Remote，理由是
 * 那边白送网关自己的 Host/Origin 围栏、参数校验和错误码。少开一个可写的
 * HTTP 面，就少一个要守的洞。
 *
 * ## 围栏
 *
 * 这些路由不经过网关，所以得自己挡 DNS rebinding：请求的 `Host` 头必须是
 * 回环地址（或者宿主显式绑定到所有网卡）。详见 {@link trusted}。
 */
import { createReadStream, createWriteStream, readFileSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// 纯类型导入：拉进 `ctx.fs` / `ctx.webServer` 的模块增强。
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import {
  DECLARATIONS_ROUTE,
  SEARCH_MAX_HITS,
  SEARCH_PREVIEW_MAX,
  SEARCH_ROUTE,
  isHtml,
  mimeOf,
  UPLOAD_MAX_BYTES,
  splitRelativePath,
  type DeclarationsResponse,
  type FilesSearchHit,
  type FilesSearchPayload,
} from './contract.js'
import { entryPath, messageOf, resolveTarget, resolveWorkspace, type WorkspacePaths } from './guard.js'
import { declarationKeyOf } from './search/declaration-keys.js'
import { declarationLimitOf, declarationSinceOf, isDeclarationSource } from './search/declarations.js'
import { DECLARATIONS_LANGUAGE_QUOTA, type DeclarationIndex } from './search/declaration-index.js'
import { walkWorkspace } from './search/walker.js'
import { resolveScope } from './scope.js'

// 每种语言的保底条数由索引层定义：索引按它保住小语言的条目，切片按同一个数分。
export { DECLARATIONS_LANGUAGE_QUOTA }

/** 路由前缀。所有路径都挂在它下面，卸载时整片摘掉。 */
const PREFIX = '/devtools-files'

/**
 * 存活探针路径。**这是跨仓库契约**：dsh-electron / dsh-mobile 按这个路径
 * 硬编码调用，改路径等于让老客户端探不到（它们会退回旧的非确定性探测）。
 * 与 {@link PREFIX} 无关，故意放在顶层，免得哪天改前缀把它一起搬走。
 */
export const HEALTH_PATH = '/__dsh_remote/health'

/**
 * 懒加载块白名单。**不含任何用户输入** —— 这就是防目录穿越的全部。
 *
 * `fortune-sheet.css` 不是脚本，是 FortuneSheet 的全局样式（构建时从依赖里
 * 复制过来，见 `scripts/copy-sheet-css.mjs`）；它和分块一起走这条路由。
 */
const BUNDLE_NAMES = new Set([
  'chunk-mermaid.js',
  'chunk-terminal.js',
  'chunk-sheet.js',
  'fortune-sheet.css',
])

/**
 * 注册全部路由。
 *
 * @param ctx - 宿主上下文（要 `webServer` / `fs` / `sessions` / `sandboxPolicy`）。
 * @param declarations - 宿主常驻的声明索引（**由 `apply()` 建好并持有**）。
 *   路由只读它，不负责建也不负责销毁：写面（`service.ts`）要往**同一个**实例
 *   上 patch，两边各建一个的话"保存完立刻搜得到"就会断在这一行。
 * @returns 卸载函数（由 `ctx.effect` 持有）。
 */
export function registerRoutes(ctx: Context, declarations: DeclarationIndex): () => void {
  const disposers: (() => void)[] = []
  const clientDir = new URL('../client/', import.meta.url)

  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/file`,
      handler: (req, res) => void handleFile(ctx, req, res),
    }),
  )

  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/upload`,
      handler: (req, res) => void handleUpload(ctx, declarations, req, res),
    }),
  )

  // 路径形（prefix）而不是 exact：预览页里的相对引用要能落回同一条路由。
  disposers.push(
    ctx.webServer.register({
      kind: 'prefix',
      path: `${PREFIX}/html`,
      handler: (req, res) => void handleHtml(ctx, req, res),
    }),
  )

  disposers.push(
    ctx.webServer.register({
      kind: 'prefix',
      path: `${PREFIX}/bundle`,
      handler: (req, res) => void handleBundle(req, res, clientDir),
    }),
  )

  // 全文查找（附 B）：IDEA 的 Ctrl+Shift+F。只读，围栏与 /file 一致。
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: SEARCH_ROUTE,
      handler: (req, res) => void handleSearch(ctx, req, res),
    }),
  )

  // 声明索引（附 C）：类搜索的 L2 数据源。和 /search 共用遍历器，同样只读、
  // 同一道围栏；只是逐文件做的是「抽类型声明」而不是「匹配正文」。
  disposers.push(
    ctx.webServer.register({
      kind: 'exact',
      path: DECLARATIONS_ROUTE,
      handler: (req, res) => void handleDeclarations(ctx, declarations, req, res),
    }),
  )

  // 索引的 `dispose()` 挂在 `apply()` 的 effect 上（它比这一片路由活得久：
  // 路由摘掉之后写面仍可能在跑），所以这里只摘路由。
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

// ─────────────────────────── ⑤ 存活探针 ───────────────────────────

/**
 * 探针请求必须带的头。**客户端契约**的一部分：`X-DSH-Remote: 1`。
 *
 * 为什么要有这个头：探针路径是公开的裸 HTTP 面，浏览器里随手打开一个 URL
 * 就能打到它（`<img>` / 地址栏 / 恶意页面导航）。要求一个自定义头之后，
 * 浏览器的**简单请求**（导航、img、form）就带不上它；而跨源带自定义头要先过
 * CORS 预检，我们根本不回 `Access-Control-Allow-*`，预检直接被 404 掉。
 * Host 围栏仍然是主防线（挡 DNS rebinding），这个头是第二道。
 */
const HEALTH_HEADER = 'x-dsh-remote'

/**
 * 进程启动时刻（毫秒时间戳）。
 *
 * `process.uptime()` 是"进程活了多久"（秒，含小数），`Date.now() - uptime*1000`
 * 就是进程启动时刻。**模块加载时算一次**、之后不再重算：探针的语义是
 * "同一个 pid 就是同一个进程"，每次请求现算会让 `startedAt` 漂移几毫秒，
 * 客户端拿它跟 `lastKnown.startedAt` 比对时会误判成"重启过"。
 */
const STARTED_AT_MS = Date.now() - process.uptime() * 1000

/**
 * 本组件版本（`pluginVersion` 字段）。
 *
 * 从包自己的 `package.json` 现读：`src/routes.ts` 与产物 `lib/routes.js`
 * 到包根的距离相同（都是 `../package.json`），所以开发期和发布后一致。
 * 读不到就回 `unknown` —— 探针的价值在"活着"，不该因为读不到版本号就 500。
 */
const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

/**
 * 注册存活探针。
 *
 * ## 协议（客户端硬编码，不能改）
 *
 * ```http
 * GET /__dsh_remote/health
 * X-DSH-Remote: 1
 * ```
 *
 * 200 响应：
 *
 * ```json
 * { "ok": true, "pid": 123, "startedAt": "2026-01-01T00:00:00.000Z",
 *   "uptimeMs": 1234, "pluginVersion": "0.3.2",
 *   "heartbeatAt": "2026-01-01T00:00:01.234Z" }
 * ```
 *
 * ## 为什么是 404 而不是 403 / 405
 *
 * 这条路由**不经过网关**，所以拒绝必须自己写。而拒绝时用哪个状态码是有讲究的：
 * 客户端只区分"200 = 有探针 / 其它 = 没有（回退旧探测）"，而扫描器能从
 * 403 / 405 读出"这里确实有个东西"。统一 404 让"路径不存在"和"路径存在但不让
 * 你调"在响应上不可区分 —— 不泄漏信息，也不影响真实客户端（它永远带对头和
 * 回环 Host）。
 *
 * ## 围栏
 *
 * 复用 {@link trusted}（Host 必须是回环 / 宿主显式绑定所有网卡）。DNS rebinding
 * 的浏览器请求带的是攻击者的 `Host`，在这里就被挡掉。
 *
 * @param ctx - 宿主上下文（只读 `webServer.host`，不碰 `fs` / `sessions`）。
 * @returns 卸载函数（由 `ctx.effect` 持有）。
 */
export function registerHealthRoute(ctx: Context): () => void {
  /*
   * DSH 0.3 的 `WebRoute` 新增 `auth`（默认 `required`）。本包编译期解析到的
   * 0.2.2 类型里没有这个字段，直接写字面量会被 excess property check 拦下；
   * 这里用本地交叉类型把它补上（0.2.2 宿主会原样忽略多出来的字段）。
   *
   * 只有这条自围栏的探针显式声明 `anonymous`：它自己校验 Host 回环 +
   * `X-DSH-Remote`；浏览器用的文件路由一律不写 `auth`，保持 0.3 默认的
   * `required`，不能跟着放宽。
   */
  const route: Parameters<Context['webServer']['register']>[0] & { readonly auth: 'anonymous' } = {
    kind: 'exact',
    path: HEALTH_PATH,
    auth: 'anonymous',
    handler: (req, res) => handleHealth(ctx, req, res),
  }
  return ctx.webServer.register(route)
}

/**
 * 处理一次存活探针。
 *
 * 响应里**只有**协议约定的六个字段：没有 token、没有路径、没有版本清单。
 * `pid` + `startedAt` 已经足够客户端做"同一进程"判定（pid 复用 + 启动时刻
 * 一起比就不会误判）。
 *
 * @param ctx - 宿主上下文。
 * @param req - 请求。
 * @param res - 响应。
 */
function handleHealth(ctx: Context, req: IncomingMessage, res: ServerResponse): void {
  // 任何一条不满足都回同一个 404：不区分"方法不对"和"Host 不对"。
  if (
    req.method !== 'GET' ||
    !trusted(req, ctx) ||
    typeof req.headers[HEALTH_HEADER] !== 'string' ||
    req.headers[HEALTH_HEADER] === ''
  ) {
    sendText(res, 404, 'not found')
    return
  }
  const now = Date.now()
  sendJson(res, 200, {
    ok: true,
    pid: process.pid,
    startedAt: new Date(STARTED_AT_MS).toISOString(),
    uptimeMs: Math.max(0, Math.round(now - STARTED_AT_MS)),
    pluginVersion: PLUGIN_VERSION,
    heartbeatAt: new Date(now).toISOString(),
  })
}

// ─────────────────────────── 附 B：全文查找 ───────────────────────────

/**
 * 全文查找用到的业务常量。
 *
 * 遍历骨架（跳过目录集合、BFS、时限、软链接处理）已经搬进
 * `./search/walker.js` —— 声明索引路由会复用同一套遍历。这里只留
 * 「文本查找」自己的规则。
 */

/** 单个文件超过这个字节数就不进全文查找（读进来也只会拖慢时限）。 */
const SEARCH_MAX_FILE_BYTES = 512 * 1024

/** 一个文件里最多收多少条命中（避免一个压缩包/日志占满整个结果列表）。 */
const SEARCH_MAX_PER_FILE = 20

/** 一行最多匹配前多少个字符（超长行截断，避免正则在大段 JSON 上跑飞）。 */
const SEARCH_MAX_LINE_CHARS = 2000

/** 一次查找的总时限。到点就返回已经拿到的部分结果（`complete: false`）。 */
const SEARCH_DEADLINE_MS = 4_000

/**
 * 把一段用户输入转成字面量正则片段。
 *
 * @param value - 用户输入。
 * @returns 转义后的正则源码。
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 把一行整理成可以放进结果列表的预览。
 *
 * @param line - 原始行。
 * @returns 去掉首尾空白并按 {@link SEARCH_PREVIEW_MAX} 截断的文本。
 */
function previewOf(line: string): string {
  return line.trim().slice(0, SEARCH_PREVIEW_MAX)
}

/**
 * `GET /devtools-files/search?session=<id>&q=<text>[&limit=<n>]`
 *
 * 「在文件中查找」（IDEA 的 Ctrl+Shift+F）。工作区 BFS + 逐文件读文本 + 正则，
 * 带三重上限（单文件字节、单文件命中、总命中）和一个总时限。
 *
 * BFS 骨架（跳过目录集合、软链接、总时限、逐条目回调）在
 * `./search/walker.js` 的 {@link walkWorkspace} 里 —— 声明索引路由会复用同一套
 * 遍历，所以「怎么走」不再属于本文件。这里只留「文本查找」自己的规则：
 * 哪些文件读、怎么匹配、命中怎么收。
 *
 * ## 为什么 smart case
 *
 * IDEA 的默认行为：查询里有大写字母才区分大小写。`contract` 命中
 * `Contract`，`Contract` 只命中 `Contract`。
 *
 * @param ctx - 宿主上下文（要 `fs` / `sessions` / `sandboxPolicy`）。
 * @param req - 请求。
 * @param res - 响应。
 */
async function handleSearch(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!gate(req, res, ctx, 'GET')) return
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sessionId = url.searchParams.get('session')
  const query = (url.searchParams.get('q') ?? '').trim()
  if (sessionId === null || query === '') {
    sendText(res, 400, 'missing session or q')
    return
  }
  if (query.length > 200) {
    sendText(res, 400, 'query too long')
    return
  }
  const rawLimit = Number(url.searchParams.get('limit') ?? '')
  const limit =
    Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, SEARCH_MAX_HITS) : SEARCH_MAX_HITS

  const scope = await resolveScope(ctx, sessionId)
  if (scope === undefined) {
    sendText(res, 404, 'unknown session')
    return
  }
  let paths
  try {
    paths = await resolveWorkspace(ctx, scope)
  } catch (error) {
    sendText(res, 404, messageOf(error))
    return
  }

  // smart case：输入里有大写就区分大小写。
  const flags = /[A-Z]/.test(query) ? 'g' : 'gi'
  const pattern = new RegExp(escapeRegExp(query), flags)

  const matches: FilesSearchHit[] = []
  /*
   * 遍历、跳过目录、软链接、总时限全交给 walker；这里只决定三件事：
   *   1. 这个文件要不要读（超过单文件字节上限的跳过）；
   *   2. 读到之后怎么匹配、怎么收命中；
   *   3. 命中数到上限时返回 `false` —— 让 walker 停下并标记 `stopped: 'limit'`。
   *
   * 读失败（二进制 / 非 UTF-8）**不需要**在这里 try/catch：`readText` 抛出来，
   * walker 把这当成"这个文件没结果"静默跳过，也不计入 `scanned`。
   */
  const { complete, scanned, stopped } = await walkWorkspace(ctx, paths.root, {
    deadlineMs: SEARCH_DEADLINE_MS,
    shouldReadFile: (entry) => (entry.size ?? 0) <= SEARCH_MAX_FILE_BYTES,
    onFile: async (entry, rel) => {
      const text = await ctx.fs.readText(entry.target)
      const lines = text.split('\n')
      for (let index = 0; index < lines.length; index++) {
        const raw = lines[index] ?? ''
        if (raw.length === 0) continue
        const lineText = raw.length > SEARCH_MAX_LINE_CHARS ? raw.slice(0, SEARCH_MAX_LINE_CHARS) : raw
        pattern.lastIndex = 0
        let hit = 0
        for (;;) {
          const match = pattern.exec(lineText)
          if (match === null) break
          if (match[0] === '') {
            // 空匹配不可能（query 非空），但防御一下避免死循环。
            pattern.lastIndex += 1
            continue
          }
          matches.push({
            path: rel,
            line: index + 1,
            column: match.index + 1,
            preview: previewOf(raw),
          })
          hit += 1
          if (matches.length >= limit) return false
          if (hit >= SEARCH_MAX_PER_FILE) break
        }
      }
    },
  })

  // 两种「不完整」语义不能合并：撞命中上限 = `truncated`（结果是前 N 条），
  // 到时限 = `complete: false`（结果可能缺）。walker 用 `stopped` 把两者分开。
  const truncated = stopped === 'limit'
  const payload: FilesSearchPayload = { matches, truncated, complete, scanned }
  sendJson(res, 200, payload)
}

// ─────────────────────────── 附 C：声明索引 ───────────────────────────

/**
 * 按语言配额切一批声明（**纯函数**）。
 *
 * 规则（方案决策 11）：
 *
 * 1. 每种语言先取 `min(2000, limit)` 条保底；语言数多到保底之和超过 limit 时，
 *    保底按 `floor(limit / 语言数)` 均分（否则根本装不下，排在后面的语言遭殃）；
 * 2. 剩下的名额按**扫描顺序**填满；
 * 3. 输出保持输入顺序（客户端按遍历顺序展示、增量重查都依赖它）。
 *
 * **为什么不能直接 `slice(0, limit)`**：遍历是浅层优先的，`src/*.ts` 永远排在
 * `internal/orders/*.go` 前面；一个大前端仓能把前 20000 条全占掉，Go 一条不剩。
 *
 * @param items - 索引快照里的声明（扫描顺序）。
 * @param limit - 这一单最多返回多少条。
 * @returns 切片后的条目与**切片后的**每语言计数（`byLanguage` 不能报切片前的数）。
 */
export function sliceDeclarationsWithQuota<T extends { readonly language: string }>(
  items: readonly T[],
  limit: number,
): { readonly items: readonly T[]; readonly byLanguage: Readonly<Record<string, number>> } {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.language, (counts.get(item.language) ?? 0) + 1)
  const total = Math.max(0, limit)
  // 没撞上限：原样返回（连条目引用都不动，客户端才不会重渲染）。
  if (items.length <= total) return { items, byLanguage: Object.fromEntries(counts) }

  const quota = Math.min(
    DECLARATIONS_LANGUAGE_QUOTA,
    total,
    Math.floor(total / Math.max(1, counts.size)),
  )
  const selected = new Array<boolean>(items.length).fill(false)
  const taken = new Map<string, number>()
  let picked = 0
  // 第一轮：每门语言按保底额度各取一段，顺序仍是扫描顺序。
  for (let index = 0; index < items.length && picked < total; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    const used = taken.get(item.language) ?? 0
    if (used >= quota) continue
    taken.set(item.language, used + 1)
    selected[index] = true
    picked += 1
  }
  // 第二轮：剩余名额按扫描顺序填满（不再看语言）。
  for (let index = 0; index < items.length && picked < total; index += 1) {
    if (selected[index] === true) continue
    selected[index] = true
    picked += 1
  }

  const sliced: T[] = []
  const slicedCounts = new Map<string, number>()
  for (let index = 0; index < items.length; index += 1) {
    if (selected[index] !== true) continue
    const item = items[index]
    if (item === undefined) continue
    sliced.push(item)
    slicedCounts.set(item.language, (slicedCounts.get(item.language) ?? 0) + 1)
  }
  return { items: sliced, byLanguage: Object.fromEntries(slicedCounts) }
}

/**
 * `GET /devtools-files/declarations?session=<id>[&limit=<n>][&since=<version>]`
 *
 * 类搜索的 L2 数据源（方案 §5.2）。**请求只读快照、永不阻塞**：索引是宿主侧
 * 按工作区常驻的（见 `./search/declaration-index.js`），`cold` 时这一请求顺手
 * 启动后台构建并立刻返回 `{ phase: 'building', declarations: [] }`，`warm` 时
 * 返回全量。原来那个 4 秒硬时限随"请求不再等遍历"一起取消。
 *
 * ## `since` 与版本
 *
 * 响应带 `version` / `phase` / `building` / `byLanguage`。客户端拿上一轮的
 * `version` 当 `since` 再来：命中就说明"你手里那份还是最新的"，响应体里
 * **不含 `declarations`**（进度字段照给，客户端要靠它看见 `warm`）。
 * 不传 `since` 的旧客户端拿到的仍是全量 —— 行为逐字不变。
 *
 * ## 与 `/search` 的关系
 *
 * 「怎么走」（跳过目录集合、BFS 顺序、软链接、读失败静默跳过）完全复用
 * `./search/walker.js` 的 {@link walkWorkspace}；「读什么 / 抽什么」在
 * `./search/declarations.js` 里，重规则在 shared。三条上限各自独立：
 *
 * - 单文件字节：`isDeclarationSource`（512KB）；
 * - 单文件条数：`declarationHitsOf`（200 条）；
 * - 总条数：20000（构建时封顶）；请求的 `limit` 只能在这个基础上再收窄。
 *
 * 收窄不是盲切：{@link sliceDeclarationsWithQuota} 先给每门语言保底
 * `min(2000, limit)` 条，剩余名额再按扫描顺序填满 —— 多语言仓里大前端不会把
 * 小后端挤成 0 条。响应里的 `byLanguage` 是**切片之后**的计数。
 *
 * ## 围栏
 *
 * 与 `/search` 逐项相同：回环 Host（DNS rebinding）、GET-only、`session` 必填
 * （缺 400 / 未知 404）、工作区根不可解析 404。**不**接受客户端传 root。
 *
 * @param ctx - 宿主上下文（要 `fs` / `sessions` / `sandboxPolicy`）。
 * @param index - 宿主常驻的声明索引（由 `registerRoutes` 持有）。
 * @param req - 请求。
 * @param res - 响应。
 */
async function handleDeclarations(
  ctx: Context,
  index: DeclarationIndex,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!gate(req, res, ctx, 'GET')) return
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sessionId = url.searchParams.get('session')
  if (sessionId === null) {
    sendText(res, 400, 'missing session')
    return
  }
  const limit = declarationLimitOf(url.searchParams.get('limit'))

  const scope = await resolveScope(ctx, sessionId)
  if (scope === undefined) {
    sendText(res, 404, 'unknown session')
    return
  }
  let paths
  try {
    paths = await resolveWorkspace(ctx, scope)
  } catch (error) {
    sendText(res, 404, messageOf(error))
    return
  }

  /*
   * 读快照（同步）：`cold` 时这一行顺手把后台构建启动起来，但**不**等它。
   * 这是"按下 Ctrl+N 立刻有结果"的全部保证 —— 慢的是后台任务，不是请求。
   */
  const snapshot = index.ensure(paths.root.targetKey, paths.root, ctx)
  /*
   * 多语言配额切片（方案决策 11）：先按语言保底、再按扫描顺序填满。
   * `byLanguage` 必须报**切片之后**的数 —— 客户端拿它写「只覆盖了前 N 条，
   * 其中 TypeScript M 条 / Go K 条」，报切片前的数会和实际结果对不上。
   */
  const sliced = sliceDeclarationsWithQuota(snapshot.items, limit)
  // 撞总量上限、或这一单真的丢了条目，都算 truncated（语义与 /search 一致）。
  const truncated = snapshot.truncated || sliced.items.length < snapshot.items.length
  const status = {
    version: snapshot.version,
    phase: snapshot.phase,
    building: snapshot.phase === 'building',
    truncated,
    complete: snapshot.complete,
    scanned: snapshot.scanned,
    byLanguage: sliced.byLanguage,
  }

  const since = declarationSinceOf(url.searchParams.get('since'))
  if (since !== undefined && since === snapshot.version) {
    // 版本没变：**不返回 declarations**（客户端据此不重渲染）。
    sendJson(res, 200, status)
    return
  }

  const payload: DeclarationsResponse = { declarations: sliced.items, ...status }
  sendJson(res, 200, payload)
}

// ─────────────────────────────── 围栏 ───────────────────────────────

/** 回环主机名（IPv4 / IPv6 / 字面量）。 */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

/**
 * 这个请求可信吗。
 *
 * 判据只有一条：`Host` 头是不是回环。DNS rebinding 的攻击面就是"攻击者让
 * 你的浏览器把 `evil.com` 解析到 127.0.0.1，然后用 `Host: evil.com` 打过来"——
 * 浏览器会把 `Host` 设成 `evil.com`，所以这一条就挡住了。
 *
 * 绑定到 `0.0.0.0` 时放行：用户显式选了 LAN 暴露（宿主自己的
 * `trustedHosts` 也在管这件事），此时按 IP 字面量做围栏已经没有意义。
 *
 * @param req - 请求。
 * @param ctx - 宿主上下文。
 * @returns 可信时为 `true`。
 */
function trusted(req: IncomingMessage, ctx: Context): boolean {
  const host = req.headers.host
  if (typeof host !== 'string' || host === '') return false
  // 去掉端口：`[::1]:3080` / `127.0.0.1:3080` / `localhost:3080`。
  const hostname = host.startsWith('[')
    ? (host.slice(0, host.indexOf(']') + 1) || host)
    : host.split(':')[0] ?? host
  if (LOOPBACK.has(hostname)) return true
  return ctx.webServer.host === '0.0.0.0'
}

/**
 * 围栏 + 方法检查。
 *
 * @param req - 请求。
 * @param res - 响应。
 * @param ctx - 宿主上下文。
 * @param method - 期望的方法。
 * @returns 通过时为 `true`；否则已经写过响应。
 */
function gate(req: IncomingMessage, res: ServerResponse, ctx: Context, method: string): boolean {
  if (!trusted(req, ctx)) {
    sendText(res, 403, 'forbidden')
    return false
  }
  if (req.method !== method) {
    sendText(res, 405, 'method not allowed')
    return false
  }
  return true
}

// ─────────────────────────── ① 原始文件 ───────────────────────────

/**
 * `GET /devtools-files/file?session=<id>&path=<rel>[&download=1]`
 *
 * 流式发送原始字节。`<img>` / `<video>` / 下载都走这里。
 *
 * @param ctx - 宿主上下文。
 * @param req - 请求。
 * @param res - 响应。
 */
async function handleFile(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!gate(req, res, ctx, 'GET')) return
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sessionId = url.searchParams.get('session')
  const rel = url.searchParams.get('path') ?? ''
  if (sessionId === null) {
    sendText(res, 400, 'missing session')
    return
  }
  const scope = await resolveScope(ctx, sessionId)
  if (scope === undefined) {
    sendText(res, 404, 'unknown session')
    return
  }

  let absolute: string
  let size: number | undefined
  let name: string
  try {
    const paths = await resolveWorkspace(ctx, scope)
    const target = await resolveTarget(ctx, paths, rel)
    const info = await ctx.fs.stat(target)
    if (info === undefined || info.type !== 'file') {
      sendText(res, 404, 'not a file')
      return
    }
    absolute = ctx.fs.processPath(target)
    size = info.size
    name = rel.slice(rel.lastIndexOf('/') + 1)
  } catch (error) {
    sendText(res, 404, error instanceof Error ? error.message : 'not found')
    return
  }

  const download = url.searchParams.get('download') !== null
  const mime = mimeOf(name)
  const headers: Record<string, string> = {
    'content-type': mime,
    // 工作区里的文件随时会变，任何缓存都会让预览显示旧内容。
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }
  if (size !== undefined) headers['content-length'] = String(size)
  if (download) headers['content-disposition'] = contentDisposition(name)
  // SVG 是**可执行**的 XML：直接内联等于把工作区里的脚本放进页面同源上下文。
  // 加沙箱头之后它仍然能渲染，但拿不到 cookie / localStorage / 父页面。
  if (mime === 'image/svg+xml') {
    headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
  }

  await streamFile(absolute, res, headers)
}

// ─────────────────────────── ② HTML 沙箱 ───────────────────────────

/**
 * `GET /devtools-files/html/<sessionId>/<相对路径>`
 *
 * 目录会被解析成 `<目录>/index.html`（存在时），否则给一个生成的列表页 ——
 * "预览一个文件夹里的 HTML" 是常见需求，没有 index 时也不该是空白。
 *
 * @param ctx - 宿主上下文。
 * @param req - 请求。
 * @param res - 响应。
 */
async function handleHtml(ctx: Context, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!gate(req, res, ctx, 'GET')) return
  const url = new URL(req.url ?? '/', 'http://localhost')
  const rest = url.pathname.slice(`${PREFIX}/html`.length)
  const segments = rest.split('/').filter((segment) => segment !== '')
  const rawSession = segments[0]
  if (rawSession === undefined) {
    sendText(res, 400, 'missing session')
    return
  }
  const sessionId = safeDecode(rawSession)
  const rel = segments
    .slice(1)
    .map(safeDecode)
    .join('/')

  const scope = await resolveScope(ctx, sessionId)
  if (scope === undefined) {
    sendText(res, 404, 'unknown session')
    return
  }

  try {
    const paths = await resolveWorkspace(ctx, scope)
    const target = await resolveTarget(ctx, paths, rel)
    const info = await ctx.fs.stat(target)
    if (info === undefined) {
      sendText(res, 404, 'not found')
      return
    }

    if (info.type === 'directory') {
      // 目录：优先 index.html，否则列表页。
      const indexRel = rel === '' ? 'index.html' : `${rel}/index.html`
      const indexTarget = await resolveTarget(ctx, paths, indexRel)
      const indexInfo = await ctx.fs.stat(indexTarget)
      if (indexInfo !== undefined && indexInfo.type === 'file') {
        await sendHtml(ctx, res, ctx.fs.processPath(indexTarget), indexInfo.size)
        return
      }
      const listing = await renderListing(ctx, paths.rootPath, rel)
      sendHtmlBody(res, listing)
      return
    }

    if (info.type !== 'file') {
      sendText(res, 415, 'not previewable')
      return
    }
    if (!isHtml(rel)) {
      // 非 HTML 也能预览（CSS/JS/JSON 会按纯文本渲染），但明确说清内容类型。
      const body = await ctx.fs.readText(target)
      sendHtmlBody(res, renderText(body, rel))
      return
    }
    await sendHtml(ctx, res, ctx.fs.processPath(target), info.size)
  } catch (error) {
    sendText(res, 404, error instanceof Error ? error.message : 'not found')
  }
}

/**
 * 发送一个 HTML 文件，带上完整的沙箱响应头。
 *
 * `sandbox allow-scripts ...` **故意不给 `allow-same-origin`**：
 * 预览页因此拿到一个不透明源，碰不到应用的 cookie / localStorage / 父窗口。
 * 相对资源照样能加载（那是 URL 解析，不是同源判定）。
 *
 * @param ctx - 宿主上下文。
 * @param res - 响应。
 * @param absolute - 绝对路径。
 * @param size - 字节数。
 */
async function sendHtml(
  ctx: Context,
  res: ServerResponse,
  absolute: string,
  size: number | undefined,
): Promise<void> {
  void ctx
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "sandbox allow-scripts allow-popups allow-downloads allow-modals allow-forms; object-src 'none'; base-uri 'none'",
  }
  if (size !== undefined) headers['content-length'] = String(size)
  await streamFile(absolute, res, headers)
}

// ─────────────────────────── ③ 上传 ───────────────────────────

/**
 * 上传失败 → 一句**人话**。
 *
 * 直接把 `ENOENT: no such file or directory, open '/Users/…'` 甩到界面上，用户
 * 只知道"失败了"，不知道是权限、空间还是路径问题；而且那串绝对路径又长又会把
 * Toast 撑成两行。这里按 errno 归类，未知错误才回原文。
 *
 * @param error - 写文件过程里抛出的错误。
 * @returns 可读原因。
 */
function uploadFailureText(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : ''
  if (code === 'ENOSPC') return '磁盘空间不足，上传没有写入'
  if (code === 'EACCES' || code === 'EPERM') return '没有写入权限，上传被拒绝'
  if (code === 'EISDIR') return '目标是一个目录，不能当文件覆盖'
  if (code === 'ENOTDIR') return '目标路径上有一项不是目录'
  if (code === 'ENOENT') return '目标路径不可写（目录可能刚被移动或删除）'
  return error instanceof Error ? error.message : 'upload failed'
}

/**
 * `POST /devtools-files/upload?session=<id>&dir=<rel>&name=<file>`
 *
 * 请求体就是文件字节。写到目标目录里的一个**唯一临时兄弟文件**再
 * `rename` 过去：中途失败（超限、连接断）不会在用户的目录里留半个文件，
 * 也不会覆盖一个同名文件的一部分。
 *
 * 目标目录不存在时**就地建出来**：拖一个文件夹进来，里面的文件按
 * `<落点>/<文件夹名>/…` 传，那个文件夹只有这条请求会提到它。
 *
 * @param ctx - 宿主上下文。
 * @param declarations - 宿主常驻的声明索引（上传成功后往里 patch）。
 * @param req - 请求。
 * @param res - 响应。
 */
async function handleUpload(
  ctx: Context,
  declarations: DeclarationIndex,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!gate(req, res, ctx, 'POST')) return
  // 变更类请求：额外的跨站拒绝。沙箱 iframe 不会 POST 到这里，
  // 所以这条不会误伤预览。
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    sendText(res, 403, 'cross-site')
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  const sessionId = url.searchParams.get('session')
  const dir = url.searchParams.get('dir') ?? ''
  const name = url.searchParams.get('name')
  if (sessionId === null || name === null || name === '') {
    sendText(res, 400, 'missing session or name')
    return
  }
  // 目标名必须是一个**单段**名字：`../` 之类在这里就被挡掉。
  const parts = splitRelativePath(name)
  if (parts === null || parts.length !== 1) {
    sendText(res, 400, 'invalid name')
    return
  }
  const rel = dir === '' ? (parts[0] as string) : `${dir}/${parts[0] as string}`

  const scope = await resolveScope(ctx, sessionId)
  if (scope === undefined) {
    sendText(res, 404, 'unknown session')
    return
  }

  let absolute: string
  let paths: WorkspacePaths
  try {
    paths = await resolveWorkspace(ctx, scope)
    const entry = await entryPath(ctx, paths, rel)
    absolute = entry.absolute
  } catch (error) {
    sendText(res, 400, error instanceof Error ? error.message : 'invalid target')
    return
  }

  const temp = `${absolute}.dsh-upload-${randomBytes(6).toString('hex')}`
  let written = 0
  try {
    /*
     * ★ 目标目录可能还没建出来：拖一个**文件夹**进来时，客户端按
     *   `<落点>/<文件夹名>/…` 传文件，那个文件夹要到这里才第一次出现。
     *   不建的话临时文件写不进去 —— 用户实拍 `ENOENT: … .dsh-upload-xxxx`，
     *   界面只有一句"上传失败"，一个文件都没上去。`recursive` 顺带处理多级子目录
     *   （拖进来的目录本身可以有嵌套）。目录已存在时是空操作。
     */
    await mkdir(dirname(absolute), { recursive: true })
    await pipeline(
      req,
      async function* count(source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          written += chunk.length
          if (written > UPLOAD_MAX_BYTES) {
            throw new Error(`上传超过 ${String(Math.round(UPLOAD_MAX_BYTES / 1024 / 1024))} MB 上限`)
          }
          yield chunk
        }
      },
      createWriteStream(temp, { flags: 'wx' }),
    )
    await rename(temp, absolute)
  } catch (error) {
    // 清掉半个临时文件；`force` 让"本来就没建起来"也不报错。
    await rm(temp, { force: true }).catch(() => undefined)
    sendJson(res, 500, { error: uploadFailureText(error) })
    return
  }

  await patchUploaded(ctx, declarations, paths.root, absolute, rel, parts[0] as string)

  sendJson(res, 200, { path: rel, bytes: written })
}

/**
 * 把一次上传推给声明索引。
 *
 * 上传走的是**字节流**，正文没有经过我们手里，所以白名单之外的扩展名连读都
 * 不读（图片、压缩包、日志读进来只会撞一次二进制拒绝）。白名单内的才回读一遍
 * 正文交给索引 —— 上传是低频动作，多一次读换"传完立刻搜得到"是划算的。
 *
 * @param ctx - 宿主上下文。
 * @param declarations - 声明索引。
 * @param root - 工作区根目标（索引的 root 键）。
 * @param absolute - 落盘后的进程路径。
 * @param rel - 目标相对路径。
 * @param name - 目标文件名（白名单判定用）。
 */
async function patchUploaded(
  ctx: Context,
  declarations: DeclarationIndex,
  root: FsTarget,
  absolute: string,
  rel: string,
  name: string,
): Promise<void> {
  const key = declarationKeyOf(rel)
  if (!isDeclarationSource({ name })) return
  try {
    const target = await ctx.fs.resolve(absolute)
    const text = await ctx.fs.readText(target)
    await declarations.applyWrite(root.targetKey, {
      kind: 'write',
      path: key,
      text,
      size: Buffer.byteLength(text, 'utf8'),
    })
  } catch {
    // 读不出来（伪装成源文件的二进制 / 权限）：至少把该路径的旧条目摘掉。
    await declarations.applyWrite(root.targetKey, { kind: 'remove', path: key })
  }
}

// ─────────────────────────── ④ 懒加载块 ───────────────────────────

/**
 * `GET /devtools-files/bundle/<name>`
 *
 * @param req - 请求。
 * @param res - 响应。
 * @param clientDir - 包的 `client/` 目录。
 */
async function handleBundle(
  req: IncomingMessage,
  res: ServerResponse,
  clientDir: URL,
): Promise<void> {
  if (req.method !== 'GET') {
    sendText(res, 405, 'method not allowed')
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  const name = safeDecode(url.pathname.slice(`${PREFIX}/bundle/`.length))
  // 白名单就是防穿越：名字不可能是 `../../etc/passwd`。
  if (!BUNDLE_NAMES.has(name)) {
    sendText(res, 404, 'unknown bundle')
    return
  }
  const file = new URL(name, clientDir)
  let size: number
  try {
    const info = await stat(file)
    if (!info.isFile()) throw new Error('not a file')
    size = info.size
  } catch {
    sendText(res, 404, 'missing bundle')
    return
  }
  await streamFile(fileURLToPath(file), res, {
    'content-type': name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
    'content-length': String(size),
    // 块文件名带内容哈希的话可以长缓存；这里不带，所以只做短缓存。
    'cache-control': 'no-cache',
  })
}

// ─────────────────────────────── 工具 ───────────────────────────────

/**
 * 把文件流式写进响应。
 *
 * ## 这个函数的唯一不变量
 *
 * **先 `open` 再 `writeHead`。**
 *
 * `createReadStream` 的失败（ENOENT / EACCES）是**异步**到达的。如果先
 * `writeHead(200, {content-length})` 再等数据，文件不存在时响应头已经发出去了，
 * 只能 `destroy()` —— 浏览器看到的是"连接被重置"，而不是一个能看懂的 404。
 *
 * 所以：`await once(stream, 'open')` 成功之后才提交状态行。
 * **提交之后只允许 `destroy()`**，不能再写任何东西（包括错误页）。
 *
 * @param absolute - 绝对路径。
 * @param res - 响应。
 * @param headers - 已定好的响应头。
 */
async function streamFile(
  absolute: string,
  res: ServerResponse,
  headers: Record<string, string>,
): Promise<void> {
  const stream = createReadStream(absolute)
  try {
    await once(stream, 'open')
  } catch {
    // 还没提交：可以正常回一个 404。
    sendText(res, 404, 'not found')
    return
  }
  res.writeHead(200, headers)
  // 提交之后：任何错误都只能断开。
  stream.on('error', () => {
    res.destroy()
  })
  res.on('close', () => {
    stream.destroy()
  })
  stream.pipe(res)
}

/**
 * 发一段纯文本。
 * @param res - 响应。
 * @param status - 状态码。
 * @param body - 正文。
 */
function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

/**
 * 发一段 JSON。
 * @param res - 响应。
 * @param status - 状态码。
 * @param body - 可序列化的值。
 */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

/**
 * 发一个 HTML 文档（沙箱头与 `sendHtml` 一致）。
 * @param res - 响应。
 * @param body - HTML 正文。
 */
function sendHtmlBody(res: ServerResponse, body: string): void {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "sandbox allow-scripts allow-popups allow-downloads allow-modals allow-forms; object-src 'none'; base-uri 'none'",
  })
  res.end(body)
}

/**
 * `Content-Disposition`，文件名走 RFC 5987 编码（中文文件名不能裸放）。
 * @param name - 文件名。
 * @returns 响应头值。
 */
function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/**
 * `decodeURIComponent` 的"不抛异常"版本。
 * @param value - 已百分号编码的片段。
 * @returns 解码结果；编码非法时原样返回。
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * 生成一个目录列表页（沙箱里的）。
 *
 * 只列出**这一层**的直接子项，全部转义。没有任何用户输入直接进 HTML。
 *
 * @param ctx - 宿主上下文。
 * @param rootPath - 工作区根绝对路径。
 * @param rel - 相对路径。
 * @returns HTML 文档。
 */
async function renderListing(ctx: Context, rootPath: string, rel: string): Promise<string> {
  const absolute = rel === '' ? rootPath : join(rootPath, rel)
  let names: string[]
  try {
    names = await readdir(absolute)
  } catch {
    names = []
  }
  names.sort((a, b) => a.localeCompare(b))
  const items = names
    .map((name) => `<li><a href="${encodeURIComponent(name)}">${escapeHtml(name)}</a></li>`)
    .join('\n')
  void ctx
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(rel === '' ? '/' : rel)}</title>
<style>body{font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;margin:16px;color:#111}
a{color:#0b5cad;text-decoration:none}a:hover{text-decoration:underline}ul{padding-left:18px}</style>
<h3>${escapeHtml(rel === '' ? '/' : rel)}</h3><ul>${items}</ul>`
}

/**
 * 把一段文本包成可读的 HTML 预览页。
 * @param body - 文本。
 * @param rel - 相对路径（标题用）。
 * @returns HTML 文档。
 */
function renderText(body: string, rel: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(rel)}</title>
<style>body{margin:0;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:#111}
pre{margin:0;padding:12px;white-space:pre-wrap;word-break:break-word}</style>
<pre>${escapeHtml(body)}</pre>`
}

/**
 * HTML 转义。
 * @param value - 原始文本。
 * @returns 转义后的文本。
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
