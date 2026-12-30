/**
 * 客户端数据层：把**两个** Remote 命名空间 + 三条 HTTP 路由收成一套调用。
 *
 * ## 读为什么用宿主的命名空间
 *
 * `ctx.workspaceFiles`（`dsh-api-workspace-files`）已经实现了列目录、按行分页读、
 * 按窗口读字节、stat、目录 watch，而且带 `maxEntries` / `maxBytes` / `maxLines`
 * 上限和一套稳定错误码。我们**不重写**这一半。
 *
 * ## 写为什么用我们自己的
 *
 * 那个服务是只读的。写走 `devtoolsFiles`（见 `remote.ts`），它内部用
 * `ctx.fs.writeText` —— 原子写 + 版本守卫都是宿主后端做的。
 *
 * ## HTTP 只负责"浏览器要 URL"的那三件事
 *
 * `<img src>` / `<iframe src>` / 上传的请求体，见 `src/routes.ts` 的文件头。
 *
 * ## 错误形状
 *
 * Remote 的 `RemoteResult` 是 `{ok:true,value}` / `{ok:false,error}`。这里统一
 * 拆成抛出 {@link FilesApiError}，让调用方写普通的 try/catch —— 但**保留
 * `code`**，因为"不是文本"（`workspace-file/not-text`）和"不存在"
 * （`workspace-file/not-found`）要按码分支，不能靠匹配消息。
 */
import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import {
  OPS_MAX_PATHS,
  SEARCH_ROUTE,
  normalizeListing,
  type FilesCaps,
  type FilesHistoryList,
  type FilesHistoryRestoreResult,
  type FilesHistorySnapshot,
  type FilesInlineAssistRequest,
  type FilesInlineAssistResult,
  type FilesInlineAssistStatus,
  type FilesListing,
  type FilesOpResult,
  type FilesRemoveFailure,
  type FilesRemoveResult,
  type FilesSearchPayload,
  type FilesWriteResult,
} from '../contract.js'
import { filesClient } from './remote.js'

// ─────────────────────────── 宿主命名空间的结构类型 ───────────────────────────

/**
 * 宿主 `workspaceFiles` 命名空间里我们用到的那几个方法。
 *
 * 刻意写**结构类型**而不是 import 宿主的类型：那个包的形状可能随版本漂移，
 * 而我们只关心这几个字段。漂了的话是运行时报错（能看见），不是编译期
 * 绑定到一个不存在的类型上。
 */
export interface WorkspaceFilesFace {
  readonly list: (
    sessionId: string,
    location: WorkspaceLocation | string,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<{ path: string; entries: readonly RawEntry[]; truncated: boolean }>>
  readonly read: (
    sessionId: string,
    location: WorkspaceLocation | string,
    range: { offset?: number; limit?: number },
    signal?: AbortSignal,
  ) => Promise<RemoteResult<{ text: string; lines: number; eof: boolean; version: string; bytes: number }>>
  readonly readBytes: (
    sessionId: string,
    location: WorkspaceLocation | string,
    options: { range: { offset: number; length: number }; baseFile?: string },
    signal?: AbortSignal,
  ) => Promise<RemoteResult<ByteRead>>
  readonly stat: (
    sessionId: string,
    location: WorkspaceLocation | string,
    signal?: AbortSignal,
  ) => Promise<RemoteResult<{ absolutePath: string; version: string; bytes?: number }>>
  readonly changes: (
    sessionId: string,
    location: WorkspaceLocation | string,
    signal?: AbortSignal,
  ) => RemoteStreamHandle<WorkspaceWatchFrame, never>
}

/**
 * DSH 0.4.0-alpha.2 起 `workspaceFiles` RPC 的显式位置坐标。
 *
 * 旧版（<= 0.4.0-alpha.1）第二个参数直接是路径字符串；指针形状见
 * {@link workspaceLocationOf}。
 */
export interface WorkspaceLocation {
  /** 绝对路径（相对路径会被新版网关以 `gateway/input-invalid` 拒绝）。 */
  readonly path: string
  /** 非本机执行主机 id；本机省略。 */
  readonly hostId?: string
}

/** 宿主 `list` 的原始条目。 */
interface RawEntry {
  readonly name: string
  readonly type: string
  readonly size?: number
}

/**
 * `readBytes` 的**返回值形状**。
 *
 * ⚠️ 踩过：平台的 `readBytes` 不是"一个裸的 `Uint8Array`"，而是一个
 * `WorkspaceFileBytes` 信封 —— `{ absolutePath, version, bytes, offset, data, eof }`，
 * 真正的字节在 `data` 里。
 *
 * 第一版按裸数组去接，`DataView` 收到的是一个普通对象，界面上就是：
 *
 *   `这不是一个 xlsx 文件（读不出 ZIP 结构）：First argument to DataView
 *    constructor must be an ArrayBuffer`
 *
 * 类型在这里写死成结构类型（不 import 宿主），所以**形状错了编译器不会拦**——
 * 只能靠这条注释和 `test/client/sheet-preview.test.mjs` 的接线断言。
 */
export interface ByteRead {
  /** 这一窗口的字节。 */
  readonly data: Uint8Array
  /** 完整文件大小（宿主报的，不是窗口大小）。 */
  readonly bytes?: number
  /** 这一窗口是否包含文件的最后一个字节。 */
  readonly eof?: boolean
}

/** 宿主 `changes` 的帧。 */
export type WorkspaceWatchFrame =
  | { readonly kind: 'ready' }
  | { readonly kind: 'change'; readonly change: { readonly absolutePath: string; readonly version?: string; readonly absent?: boolean } }

/** 宿主命名空间的调用面。 */
let workspaceFiles: WorkspaceFilesFace | undefined

/**
 * 由 apply() 在宿主命名空间就绪后调用。
 * @param next - `ctx.remote.workspaceFiles`。
 */
export function installWorkspaceFiles(next: WorkspaceFilesFace): void {
  workspaceFiles = next
}

/** 卸载时清掉（避免插件停用后还拿着旧命名空间）。 */
export function uninstallWorkspaceFiles(): void {
  workspaceFiles = undefined
}

/**
 * 宿主读面可用吗。
 *
 * 宿主那一行插件没加载时（用户关掉了它）读面就整个缺席 —— 界面要给一句
 * 说清原因的话，而不是抛一个 `undefined.list`。
 *
 * @returns 可用时为 `true`。
 */
export function workspaceFilesAvailable(): boolean {
  return workspaceFiles !== undefined
}

// ─────────────────────────────── 错误 ───────────────────────────────

/** 带稳定错误码的调用失败。 */
export class FilesApiError extends Error {
  /** 稳定码，判别**永远**按它，不按消息。 */
  readonly code: string
  /** 结构化的补充信息（路径、上限…）。 */
  readonly details: unknown

  /**
   * @param code - 稳定码。
   * @param message - 人读的消息。
   * @param details - 结构化补充。
   */
  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'FilesApiError'
    this.code = code
    this.details = details
  }
}

/**
 * 拆一个 `RemoteResult`。
 *
 * @param result - Remote 调用结果。
 * @param what - 出错信息里"在做什么"。
 * @returns 成功时的值。
 * @throws {FilesApiError} 失败时。
 */
function unwrap<T>(result: RemoteResult<T>, what: string): T {
  if (result.ok) return result.value
  const error = result.error
  throw new FilesApiError(String(error.code), error.message || `${what} 失败`, error.details)
}

/**
 * 是不是"这个文件不是 UTF-8 文本"。
 *
 * 宿主的码是 `workspace-file/not-text` —— 它**认的是码**，不是消息。
 * @param error - 抛出物。
 * @returns 是时为 `true`。
 */
export function isNotText(error: unknown): boolean {
  return error instanceof FilesApiError && error.code === 'workspace-file/not-text'
}

/**
 * 是不是"目标已存在"。
 *
 * 宿主的码是 `devtools-files/exists`（新建 / 重命名都可能给）。
 * @param error - 抛出物。
 * @returns 是时为 `true`。
 */
export function isExists(error: unknown): boolean {
  return error instanceof FilesApiError && error.code === 'devtools-files/exists'
}

/**
 * 是不是"目标不存在"。
 * @param error - 抛出物。
 * @returns 是时为 `true`。
 */
export function isMissing(error: unknown): boolean {
  if (!(error instanceof FilesApiError)) return false
  return error.code === 'workspace-file/not-found' || error.code === 'devtools-files/not-found'
}

// ─────────────────────────────── 配置 ───────────────────────────────

/**
 * 客户端需要的配置。
 *
 * host 拉不到时（服务还没挂、Remote 没就绪）退回这份**与 host 默认值一致**的
 * 兜底 —— 界面在插件刚加载的那一瞬间也要能画出正确的形状。
 */
export const DEFAULT_CAPS: FilesCaps = {
  maxEditableBytes: 5 * 1024 * 1024,
  pageBytes: 128 * 1024,
  uploadMaxBytes: 512 * 1024 * 1024,
  htmlPreview: true,
  wordWrap: true,
  previewMode: 'auto',
}

/** 当前生效的 caps。 */
let caps: FilesCaps = DEFAULT_CAPS

/**
 * 从 host 拉一次配置。
 *
 * 在 `apply()` 里调一次就够 —— 配置在插件生命周期内不变。
 * @returns 生效配置（拉不到时是 {@link DEFAULT_CAPS}）。
 */
export async function loadCaps(): Promise<FilesCaps> {
  const face = filesClient()
  if (face === undefined) return DEFAULT_CAPS
  try {
    const result = await face.effectiveConfig()
    if (result.ok) {
      caps = result.value
      return caps
    }
  } catch {
    // 拉不到就用默认值：这不是致命错误，界面照常能用。
  }
  return DEFAULT_CAPS
}

/**
 * 取当前生效的配置（同步）。
 * @returns 配置。
 */
export function currentCaps(): FilesCaps {
  return caps
}

// ─────────────────────────────── 读面 ───────────────────────────────

/** 一页文本。 */
export interface TextPage {
  readonly text: string
  /** 这一页**包含**多少行（不是文件总行数）。 */
  readonly lines: number
  readonly eof: boolean
  /** 读到这一页时磁盘上的版本令牌。 */
  readonly version: string
  /** 这一页的字节数。 */
  readonly bytes: number
}

/**
 * 取工作区根的绝对路径。
 *
 * `stat('')` 返回的就是工作区根 —— 不需要额外加一个 Remote 方法。
 * @param sessionId - 会话 id。
 * @param signal - 取消。
 * @returns 绝对路径；拿不到时为 `undefined`。
 */
/** 会话 → 工作区根（`workspaceRootOf` 解析成功后写入，供**同步**读取）。 */
const roots = new Map<string, string>()

/** 根缓存上限（会话数封顶，稳态开销纪律）。 */
const ROOTS_MAX = 32

/**
 * 同步读已缓存的工作区根。
 *
 * 有些地方**没法 await**（例如插在平台文件页签上的动作按钮，它需要立刻知道
 * "这个绝对路径在工作区里的相对路径是什么"）。这些地方先读缓存，miss 时再
 * 起一次异步解析。
 *
 * @param sessionId - 会话 id。
 * @returns 根路径；没缓存过时为 `undefined`。
 */
export function cachedWorkspaceRoot(sessionId: string): string | undefined {
  return roots.get(sessionId)
}

/**
 * 异步解析工作区根（结果进缓存）。
 *
 * @param sessionId - 会话 id。
 * @param signal - 取消信号。
 * @returns 根路径。
 */
export async function workspaceRootOf(
  sessionId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  // ★ 根**必须**由宿主给，客户端自己算不出来。
  //
  // 曾经想用 `workspaceFiles.stat(sessionId, '')` 蒙一个：契约里 `stat` 报的是
  // "**一个普通文件**的身份"，工作区根是目录，它不接受；换成 `.` 也一样。
  // 结果是 `root` 永远 undefined —— 树能列出来（`list` 用 `.` 兜底），
  // 但**点文件没有任何反应**（打开那条路要求根已知），而且一句错都不报。
  //
  // 现在走自己的命名空间：网关已经把 session id 换成 `{ sessionId, workspaceRoot }`，
  // 宿主把根规范化后回传（见 `FilesRootInfo`）。
  try {
    const face = filesClient()
    if (face === undefined) {
      warnRootFailure(sessionId, '客户端还没挂上 Remote 命名空间')
      return undefined
    }
    const result = await face.workspaceRoot(sessionId)
    if (!result.ok) {
      warnRootFailure(sessionId, `${result.error.code} ${String(result.error.message)}`)
      return undefined
    }
    rememberRoot(sessionId, result.value.root)
    return result.value.root
  } catch (error) {
    warnRootFailure(sessionId, String(error))
    return undefined
  }
}

/**
 * 已经就"根解析失败"报过警的会话。
 *
 * 每个会话只报一次：这条 warn 是为了**定位**，不是日志流。
 */
const rootWarned = new Set<string>()

/**
 * 记一条"根解析不出来"的警告（每个会话一次）。
 *
 * ## 为什么值得占一行日志
 *
 * 根拿不到时面板是**静默降级**的：文件树照列（`list` 不需要根）、点文件照开，
 * 但"绝对路径"相关的界面会少东西。实测就是这样 —— 宿主半身是旧的
 * （`/api/devtoolsFiles/workspaceRoot` 直接 404），用户看到的是
 * "这个搜索功能没用"，而控制台里**一个字都没有**。
 *
 * 搜索与面板头那组按钮现在都不再依赖根（各自有注释说明），但根仍是绝对路径的
 * 唯一来源，缺了它至少得在控制台留下能查的线索。
 *
 * @param sessionId - 会话 id。
 * @param detail - 失败原因（错误码 + 消息）。
 */
function warnRootFailure(sessionId: string, detail: string): void {
  if (rootWarned.has(sessionId)) return
  rootWarned.add(sessionId)
  console.warn(`[dsh-ide-files] 工作区根解析失败（${sessionId}）：${detail}`)
}

/**
 * 记下根（带 LRU 淘汰）。
 *
 * @param sessionId - 会话 id。
 * @param root - 根路径。
 */
function rememberRoot(sessionId: string, root: string): void {
  roots.delete(sessionId)
  roots.set(sessionId, root)
  while (roots.size > ROOTS_MAX) {
    const oldest = roots.keys().next()
    if (oldest.done === true) break
    roots.delete(oldest.value)
  }
}

/**
 * 这个路径是不是绝对路径（POSIX 根、Windows 盘符或 UNC）。
 *
 * @param path - 路径。
 * @returns 绝对路径时为 true。
 */
function isAbsoluteWorkspacePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith('\\\\')
}

/**
 * 把工作区相对路径拼成绝对路径。
 *
 * DSH 0.4.0-alpha.2 起 `workspaceFiles` 的所有 RPC 都要求绝对 `location.path`
 * （见 DSH 升级指南 `explicit-hostid-workspace-files`）。路径本身已经绝对时
 * 原样返回；Windows 根用反斜杠拼接，相对路径始终以 `/` 分隔。
 *
 * @param root - 工作区根绝对路径。
 * @param path - 相对路径（`''` 或 `'.'` 表示根）。
 * @returns 绝对路径。
 */
function joinWorkspacePath(root: string, path: string): string {
  if (path === '' || path === '.') return root
  if (isAbsoluteWorkspacePath(path)) return path
  const windows = /^[A-Za-z]:[\\/]/u.test(root) || root.startsWith('\\\\')
  const separator = windows ? '\\' : '/'
  const trimmedRoot = root.replace(/[\\/]+$/u, '')
  const relative = path
    .replace(/^(?:\.\/)+/u, '')
    .split('/')
    .filter((segment) => segment !== '')
    .join(separator)
  return relative === '' ? trimmedRoot : `${trimmedRoot}${separator}${relative}`
}

/**
 * 取本次调用用的工作区根绝对路径。
 *
 * @param sessionId - 会话 id。
 * @param root - 调用方已知的根（可选；不是绝对路径时忽略）。
 * @param signal - 取消信号。
 * @returns 绝对根。
 * @throws {FilesApiError} 根解析不出来。
 */
async function workspaceRootForCall(
  sessionId: string,
  root: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  if (root !== undefined && isAbsoluteWorkspacePath(root)) return root
  const cached = cachedWorkspaceRoot(sessionId)
  if (cached !== undefined && isAbsoluteWorkspacePath(cached)) return cached
  const resolved = await workspaceRootOf(sessionId, signal)
  if (resolved !== undefined && isAbsoluteWorkspacePath(resolved)) return resolved
  throw new FilesApiError(
    'devtools-files/no-workspace-root',
    `无法解析会话 ${sessionId} 的工作区根（workspaceFiles RPC 需要绝对路径）`,
  )
}

/**
 * 比较两个 DSH 发布版本号（SemVer，含预发布标识）。
 *
 * @param left - 左版本。
 * @param right - 右版本。
 * @returns 左大于右为正、相等为 0、小于为负；无法解析时返回 0。
 */
function compareDshRelease(left: string, right: string): number {
  const parse = (version: string): { core: [number, number, number]; pre: string[] } | undefined => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim())
    if (match === null) return undefined
    return {
      core: [Number(match[1]), Number(match[2]), Number(match[3])],
      pre: match[4] === undefined ? [] : match[4].split('.'),
    }
  }
  const a = parse(left)
  const b = parse(right)
  if (a === undefined || b === undefined) return 0
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (difference !== 0) return difference
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/u.test(x)
    const yNumeric = /^\d+$/u.test(y)
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y)
      if (difference !== 0) return difference
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/**
 * 运行中的宿主是否采用新的 `WorkspaceLocation` 参数（>= 0.4.0-alpha.2）。
 *
 * Web 启动清单 `window.__DSH_BOOT__.release.version` 就是宿主版本（DSH 0.3
 * 起就有）。读不到或认不出时按新协议处理 —— 当前运行的是 0.4.0-rc.1。
 *
 * @returns 新协议时为 true；旧版（<= 0.4.0-alpha.1）为 false。
 */
function usesWorkspaceLocation(): boolean {
  interface BootShape {
    readonly release?: { readonly version?: unknown }
  }
  const scope = globalThis as { __DSH_BOOT__?: BootShape; window?: { __DSH_BOOT__?: BootShape } }
  const version = (scope.window?.__DSH_BOOT__ ?? scope.__DSH_BOOT__)?.release?.version
  if (typeof version !== 'string' || version === '') return true
  return compareDshRelease(version, '0.4.0-alpha.2') >= 0
}

/**
 * 第二个实参的线上形状：新版是 `{ path }`，旧版兼容裸路径字符串。
 *
 * @param absolutePath - 绝对路径。
 * @returns 线上参数。
 */
function workspaceLocationOf(absolutePath: string): WorkspaceLocation | string {
  return usesWorkspaceLocation() ? { path: absolutePath } : absolutePath
}

/**
 * 列一个目录。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对工作区根的目录路径（`''` = 根）。
 * @param root - 工作区根绝对路径（`normalizeListing` 要它）。
 * @param signal - 取消。
 * @returns 归一化后的列表。
 * @throws {FilesApiError} 读面缺席或宿主拒绝。
 */
export async function listDirectory(
  sessionId: string,
  path: string,
  root: string,
  signal?: AbortSignal,
): Promise<FilesListing> {
  const ns = requireWorkspaceFiles()
  // ★ DSH 0.4.0-alpha.2 起必须发绝对路径，并包成 WorkspaceLocation `{ path }`。
  //   树的根目录在客户端用 `''` 表示（所有相对路径都以它为准），发给宿主时
  //   换成绝对根；根没解析出来时先异步解析，不再用 `.` 兜底（新版会拒）。
  const base = await workspaceRootForCall(sessionId, root, signal)
  const target = joinWorkspacePath(base, path)
  const result = await ns.list(sessionId, workspaceLocationOf(target), signal)
  const listing = unwrap(result, `列目录 ${path === '' ? target : path}`)
  return normalizeListing(listing.entries, listing.truncated, path, base)
}

/**
 * 读一页文本（按行分页）。
 *
 * ⚠️ `offset` 是**行偏移**，不是字节偏移 —— 宿主的 `read` 契约就是行。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param offset - 起始行号（0 基）。
 * @param limit - 最多几行。
 * @param signal - 取消。
 * @returns 这一页。
 * @throws {FilesApiError} 含 `workspace-file/not-text`（非 UTF-8）。
 */
export async function readTextPage(
  sessionId: string,
  path: string,
  offset: number,
  limit: number,
  signal?: AbortSignal,
): Promise<TextPage> {
  const ns = requireWorkspaceFiles()
  const target = joinWorkspacePath(await workspaceRootForCall(sessionId, undefined, signal), path)
  const result = await ns.read(sessionId, workspaceLocationOf(target), { offset, limit }, signal)
  return unwrap(result, `读 ${path}`)
}

/**
 * 读一个字节窗口。
 *
 * ⚠️ 返回的是**解包后的字节**，不是宿主的信封 —— 宿主回的是
 * `{ data, bytes, eof, … }`（见 {@link ByteRead}），这里把 `data` 取出来。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param offset - 起始字节。
 * @param length - 最多几个字节。
 * @param signal - 取消。
 * @returns 字节窗口（可能是空的，表示越过末尾）。
 * @throws {FilesApiError} 读面缺席或宿主拒绝。
 */
export async function readBytes(
  sessionId: string,
  path: string,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const ns = requireWorkspaceFiles()
  const target = joinWorkspacePath(await workspaceRootForCall(sessionId, undefined, signal), path)
  const result = await ns.readBytes(sessionId, workspaceLocationOf(target), { range: { offset, length } }, signal)
  const value = unwrap(result, `读字节 ${path}`)
  const data = asUint8Array(value)
  if (data === undefined) {
    throw new FilesApiError('devtools-files/bad-bytes', `宿主返回的字节形状不认识：${typeof value}`)
  }
  return data
}

/**
 * 把宿主回来的字节收成 `Uint8Array`。
 *
 * 信封（`value.data`）是正常路径；也接受裸的 `Uint8Array` / `ArrayBuffer`，
 * 因为跨 realm 的视图 `instanceof` 会失败（这个坑在 `platform.ts` 里踩过）。
 *
 * @param value - 宿主返回值。
 * @returns 字节；认不出时 `undefined`。
 */
function asUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  if (typeof value === 'object' && value !== null && 'data' in value) {
    const data = (value as { data?: unknown }).data
    if (data instanceof Uint8Array) return data
    if (data instanceof ArrayBuffer) return new Uint8Array(data)
    if (ArrayBuffer.isView(data as ArrayBufferView | undefined)) {
      const view = data as ArrayBufferView
      return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    }
  }
  return undefined
}

/** 文件元数据。 */
export interface FileStat {
  readonly absolutePath: string
  readonly version: string
  readonly bytes?: number
}

/**
 * 取元数据。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param signal - 取消。
 * @returns 元数据；不存在时为 `undefined`。
 * @throws {FilesApiError} 读面缺席。
 */
export async function statFile(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<FileStat | undefined> {
  const ns = requireWorkspaceFiles()
  try {
    const target = joinWorkspacePath(await workspaceRootForCall(sessionId, undefined, signal), path)
    const result = await ns.stat(sessionId, workspaceLocationOf(target), signal)
    if (!result.ok) return undefined
    return result.value
  } catch {
    return undefined
  }
}

/**
 * 订阅一个目录（或文件）的变化。
 *
 * 宿主**每个会话共享一条 `changes` 流**（它自己的 `change-feed.ts` 就是干这个的），
 * 所以这里直接调，不需要我们再做一层复用。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param signal - 取消（**必须**传：页签 parked 时要能断开）。
 * @returns 帧流。
 * @throws {FilesApiError} 读面缺席。
 */
export async function watchPath(
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Promise<RemoteStreamHandle<WorkspaceWatchFrame, never>> {
  const ns = requireWorkspaceFiles()
  const target = joinWorkspacePath(await workspaceRootForCall(sessionId, undefined, signal), path)
  return ns.changes(sessionId, workspaceLocationOf(target), signal)
}

// ─────────────────────────────── 写面 ───────────────────────────────

/**
 * 原子写入。
 *
 * ★ 编辑器保存**一律**传 {@link FORCE_WRITE}（无条件写，VSCode 语义见
 * `view/document.ts` 的文件头）。版本守卫仍然留在 host（`writeText` 的
 * `replaceIfVersion` 分支），但客户端不再用它来拦保存：磁盘上的变化不该让
 * `Ctrl+S` 失败，更不该弹对话框。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param content - **一律 LF** 的完整内容（host 负责还原行尾）。
 * @param expectedVersion - `FORCE_WRITE` = 无条件覆盖；`null` = 仅新建。
 * @returns 新版本令牌与落盘字节数。
 * @throws {FilesApiError} 宿主拒绝时（IO、太大、路径非法…）。
 */
export async function writeFile(
  sessionId: string,
  path: string,
  content: string,
  expectedVersion: string | null,
): Promise<FilesWriteResult> {
  const face = requireFilesClient()
  const result = await face.writeText(sessionId, path, content, expectedVersion)
  return unwrap(result, `写 ${path}`)
}

/**
 * 新建空文件或目录。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param kind - `'file'` 或 `'directory'`。
 * @returns 目标路径。
 * @throws {FilesApiError} 含 `devtools-files/exists`。
 */
export async function createEntry(
  sessionId: string,
  path: string,
  kind: 'file' | 'directory',
): Promise<FilesOpResult> {
  const face = requireFilesClient()
  const result = await face.createEntry(sessionId, path, kind)
  return unwrap(result, `新建 ${path}`)
}

/**
 * 确保一组**目录**存在（逐级建，已存在的跳过）。
 *
 * ## 为什么拖拽上传需要它
 *
 * 拖一个文件夹进来，客户端按 `<落点>/<文件夹名>/…` 传文件 —— 那个文件夹在这之前
 * 根本不存在。用户实拍：
 *
 * > `ENOENT: no such file or directory, open '…/python/app/Screenshot….png.dsh-upload-…'`
 *
 * 宿主的上传路由也会 `mkdir -p`（旧客户端 / 别的调用方兜底），但这里先建一遍有
 * 两个好处：目录树立刻出现在面板里（不用等第一块字节），而且**不用重启宿主**
 * 就生效（路由改动要重启 dsh 才加载）。
 *
 * `createEntry` 是**非递归**的，所以每一级都要单独建；已存在的当成功
 * （`devtools-files/exists`）。
 *
 * @param sessionId - 会话 id。
 * @param paths - 相对工作区根的目录路径（可以带嵌套）。
 * @throws {FilesApiError} 建不了（权限 / 工作区外 / 中间某级是个文件）。
 */
export async function ensureDirectories(sessionId: string, paths: readonly string[]): Promise<void> {
  const wanted = new Set<string>()
  for (const path of paths) {
    let accumulated = ''
    for (const part of path.split('/').filter((segment) => segment !== '')) {
      accumulated = accumulated === '' ? part : `${accumulated}/${part}`
      wanted.add(accumulated)
    }
  }
  // 浅的在前：父目录不存在时建子目录一定是 not-found。
  const ordered = [...wanted].sort((left, right) => left.split('/').length - right.split('/').length)
  for (const path of ordered) {
    try {
      await createEntry(sessionId, path, 'directory')
    } catch (cause) {
      if (isExists(cause)) continue
      throw cause
    }
  }
}

/**
 * 重命名 / 移动。
 *
 * @param sessionId - 会话 id。
 * @param from - 源相对路径。
 * @param to - 目标相对路径。
 * @returns 目标路径。
 * @throws {FilesApiError} 含 `devtools-files/exists`。
 */
export async function renameEntry(
  sessionId: string,
  from: string,
  to: string,
): Promise<FilesOpResult> {
  const face = requireFilesClient()
  const result = await face.renameEntry(sessionId, from, to)
  return unwrap(result, `重命名 ${from}`)
}

/**
 * 批量删除。
 *
 * @param sessionId - 会话 id。
 * @param paths - 相对路径数组（上限由 host 校验，见 `OPS_MAX_PATHS`）。
 * @returns 成功的与失败的。
 * @throws {FilesApiError} 条数超限时。
 */
export async function removeEntries(
  sessionId: string,
  paths: readonly string[],
): Promise<FilesRemoveResult> {
  const face = requireFilesClient()
  const result = await face.removeEntries(sessionId, [...paths])
  return unwrap(result, '删除')
}

/**
 * 批量删除，**自动分块**。
 *
 * 宿主对单次请求的路径数有上限（`OPS_MAX_PATHS = 64`，见 `contract.ts`）。
 * 用户框选 200 个文件时不能直接报错 —— 分成 4 次发，把结果合并。
 *
 * ⚠️ 分块是**客户端**的责任，不是宿主的：宿主那个上限是"防止一次请求把
 * 事件循环占死"的护栏，不是业务限制。两边共用同一个常量，改一处就够。
 *
 * @param sessionId - 会话 id。
 * @param paths - 相对路径数组（任意长度）。
 * @returns 合并后的成功/失败清单。
 */
export async function removeEntriesChunked(
  sessionId: string,
  paths: readonly string[],
): Promise<FilesRemoveResult> {
  const removed: string[] = []
  const failed: FilesRemoveFailure[] = []
  for (let index = 0; index < paths.length; index += OPS_MAX_PATHS) {
    const chunk = paths.slice(index, index + OPS_MAX_PATHS)
    const result = await removeEntries(sessionId, chunk)
    removed.push(...result.removed)
    failed.push(...result.failed)
  }
  return { removed, failed }
}

// ─────────────────────────────── 本地历史 ───────────────────────────────

/**
 * 列出当前文件的本地历史版本（从新到旧）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @returns 历史摘要列表（没有历史时 `entries` 为空）。
 * @throws {FilesApiError} 宿主拒绝或 Remote 未就绪时。
 */
export async function listHistory(sessionId: string, path: string): Promise<FilesHistoryList> {
  const face = requireFilesClient()
  const result = await face.listHistory(sessionId, path)
  return unwrap(result, `读取 ${path} 的本地历史`)
}

/**
 * 读取一条本地历史快照（只读预览 / 差异用）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param historyId - 快照 id。
 * @returns 快照（含正文）。
 * @throws {FilesApiError} 快照缺失/过期/损坏或 Remote 未就绪时。
 */
export async function readHistory(
  sessionId: string,
  path: string,
  historyId: string,
): Promise<FilesHistorySnapshot> {
  const face = requireFilesClient()
  const result = await face.readHistory(sessionId, path, historyId)
  return unwrap(result, `读取 ${path} 的历史快照`)
}

/**
 * 把一个本地历史版本写回磁盘。
 *
 * 宿主在覆盖前会把当前版本记进本地历史；调用方成功后应重新载入文档，让编辑器
 * 拿到恢复后的磁盘内容。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param historyId - 要恢复的快照 id。
 * @returns 写入结果与被恢复的快照 id。
 * @throws {FilesApiError} 快照缺失/过期/损坏、写入被拒或 Remote 未就绪时。
 */
export async function restoreHistory(
  sessionId: string,
  path: string,
  historyId: string,
): Promise<FilesHistoryRestoreResult> {
  const face = requireFilesClient()
  const result = await face.restoreHistory(sessionId, path, historyId)
  return unwrap(result, `恢复 ${path} 的历史版本`)
}

// ───────────────────────────── Inline Assistant ─────────────────────────────

/**
 * 查询 Inline Assistant 是否可用（配置开关 + 宿主是否挂载 ctx.llm）。
 *
 * @returns 可用性；旧宿主没有这个方法时按可用处理（点击后由请求结果给出原因）。
 * @throws {FilesApiError} Remote 尚未就绪 / 宿主拒绝。
 */
export async function inlineAssistStatus(): Promise<FilesInlineAssistStatus> {
  const face = requireFilesClient()
  if (typeof face.inlineAssistStatus !== 'function') return { enabled: true, available: true }
  return unwrap(await face.inlineAssistStatus(), 'Inline Assistant 状态')
}

/**
 * 请宿主针对当前选区生成一次替换文本（**不写盘**）。
 *
 * 传输层失败抛 {@link FilesApiError}；业务失败（无模型 / 无路由 / 取消 / 超时 /
 * 模型错误 / 空输出 / 截断 / 选区过大）是返回结果里的 `ok:false`，由调用方展示。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径。
 * @param request - 指令、文档快照与选区。
 * @param signal - 取消信号。
 * @returns 宿主的结构化结果。
 * @throws {FilesApiError} 网关/传输失败。
 */
export async function requestInlineAssist(
  sessionId: string,
  path: string,
  request: FilesInlineAssistRequest,
  signal?: AbortSignal,
): Promise<FilesInlineAssistResult> {
  const face = requireFilesClient()
  const result = await face.inlineAssist(sessionId, path, request, signal)
  return unwrap(result, `为 ${path} 生成 Inline Assistant 结果`)
}

/**
 * 串行删除，**首个失败即停**。
 *
 * ## 为什么不能沿用 {@link removeEntriesChunked} 的"跳过失败继续删"
 *
 * 批量删除的失败几乎都不是随机的：权限不对、目录非空、被别的进程占着 —— 这些
 * 原因**通常对整批都成立**。继续往下删只会把同一个错误重复 N 遍（每次都弹一条
 * 提示），而用户真正需要的是"停下来，让我看看为什么"。
 *
 * 所以这里在**第一个出错的块**处停下，并把"没删掉的"原样交回去 —— 调用方把它
 * 留在选区里，用户改完原因直接再按一次删除就行。
 *
 * 分块（`OPS_MAX_PATHS`）仍然保留：块内仍然是**一次请求**，不能退化成逐文件
 * 往返（64 个文件就是 64 次 RPC）。
 *
 * @param sessionId - 会话 id。
 * @param paths - 要删除的相对路径。
 * @returns 已删除的路径、失败信息、以及**还没处理**的路径。
 */
export async function removeEntriesStopping(
  sessionId: string,
  paths: readonly string[],
): Promise<{ readonly removed: readonly string[]; readonly failure: FilesRemoveFailure | undefined; readonly remaining: readonly string[] }> {
  const removed: string[] = []
  for (let index = 0; index < paths.length; index += OPS_MAX_PATHS) {
    const chunk = paths.slice(index, index + OPS_MAX_PATHS)
    const result = await removeEntries(sessionId, chunk)
    removed.push(...result.removed)
    if (result.failed.length > 0) {
      // 失败块里"没被删掉的那些" + 后面所有还没处理的块，一起留给用户。
      const failedPaths = new Set(result.failed.map((entry) => entry.path))
      const untouched = chunk.filter((path) => failedPaths.has(path))
      return { removed, failure: result.failed[0], remaining: [...untouched, ...paths.slice(index + OPS_MAX_PATHS)] }
    }
  }
  return { removed, failure: undefined, remaining: [] }
}

// ─────────────────────────────── HTTP URL ───────────────────────────────

/**
 * 原始文件的 URL（`<img src>` / `<video src>` / 下载）。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径。
 * @param download - 加 `Content-Disposition: attachment`。
 * @returns 同源绝对路径。
 */
export function fileUrl(sessionId: string, path: string, download = false): string {
  const query = new URLSearchParams({ session: sessionId, path })
  if (download) query.set('download', '1')
  return `/devtools-files/file?${query.toString()}`
}

/**
 * HTML 沙箱预览的 URL。
 *
 * ⚠️ 必须是**路径形**的：预览页里的 `./style.css` 靠 URL 解析回到同一条
 * 前缀路由。用查询串的话相对引用会解析到 `/devtools-files/`，直接 404。
 *
 * @param sessionId - 会话 id。
 * @param path - 相对路径（目录也行，host 会找 `index.html` 或生成列表页）。
 * @returns 同源绝对路径。
 */
export function htmlUrl(sessionId: string, path: string): string {
  const segments = path
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => encodeURIComponent(segment))
  return `/devtools-files/html/${encodeURIComponent(sessionId)}/${segments.join('/')}`
}

/**
 * 上传的 URL。
 * @param sessionId - 会话 id。
 * @param dir - 目标目录（相对工作区根）。
 * @param name - 文件名（单段）。
 * @returns 同源绝对路径。
 */
export function uploadUrl(sessionId: string, dir: string, name: string): string {
  const query = new URLSearchParams({ session: sessionId, dir, name })
  return `/devtools-files/upload?${query.toString()}`
}

/**
 * 全文查找的 URL（附 B，Ctrl+Shift+F）。
 *
 * @param sessionId - 会话 id。
 * @param query - 查询文本（调用方负责 trim / 非空）。
 * @param limit - 最多要多少条；省略由宿主用默认上限。
 * @returns 同源绝对路径。
 */
export function searchUrl(sessionId: string, query: string, limit?: number): string {
  const params = new URLSearchParams({ session: sessionId, q: query })
  if (limit !== undefined) params.set('limit', String(limit))
  return `${SEARCH_ROUTE}?${params.toString()}`
}

/**
 * 在**文件内容**里查找（IDEA 的 Ctrl+Shift+F）。
 *
 * 走裸 HTTP 而不是 Remote：结果是可能几十 KB 的 JSON，而这条路由是只读的，
 * 围栏与 `/file` 完全一致（回环 Host + 工作区 contain）。
 *
 * @param sessionId - 会话 id。
 * @param query - 查询文本。
 * @param options - `signal` 取消（换关键词时中止上一次）；`limit` 结果上限。
 * @returns 命中、截断与完整标记。
 * @throws {FilesApiError} 网络失败或宿主回了非 2xx。
 */
export async function searchText(
  sessionId: string,
  query: string,
  options?: { readonly signal?: AbortSignal; readonly limit?: number },
): Promise<FilesSearchPayload> {
  const response = await fetch(searchUrl(sessionId, query, options?.limit), {
    // `exactOptionalPropertyTypes` 下不能把 `undefined` 塞进 `RequestInit.signal`。
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    headers: { accept: 'application/json' },
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new FilesApiError('devtools-files/search-failed', `查找失败：${String(response.status)} ${text.slice(0, 200)}`)
  }
  return (await response.json()) as FilesSearchPayload
}


/**
 * 懒加载块 / 资源的 URL。
 *
 * ⚠️ 调用方传的已经是**文件名**（`chunk-sheet.js` / `fortune-sheet.css`）。
 * 这里曾经无条件再拼一个 `.js`，于是请求成 `chunk-sheet.js.js` —— 404。
 *
 * @param name - 文件名；不带扩展名时按 `.js` 补。
 * @returns 同源绝对路径。
 */
export function bundleUrl(name: string): string {
  const file = name.endsWith('.js') || name.endsWith('.css') ? name : `${name}.js`
  return `/devtools-files/bundle/${encodeURIComponent(file)}`
}

// ─────────────────────────────── 内部 ───────────────────────────────

/**
 * 取宿主的读面，缺席时抛一个能看懂的错。
 * @returns 命名空间。
 * @throws {FilesApiError} 读面缺席。
 */
function requireWorkspaceFiles(): WorkspaceFilesFace {
  if (workspaceFiles === undefined) {
    throw new FilesApiError(
      'devtools-files/no-read-service',
      '宿主的 workspaceFiles 服务不可用（dsh-api-workspace-files 这一行没加载）',
    )
  }
  return workspaceFiles
}

/**
 * 取本组件的写面。
 * @returns 调用面。
 * @throws {FilesApiError} 写面尚未就绪。
 */
function requireFilesClient() {
  const face = filesClient()
  if (face === undefined) {
    throw new FilesApiError('devtools-files/not-mounted', 'Remote 命名空间还没挂上')
  }
  return face
}
