/**
 * 路径解析与围栏 —— **本插件唯一一个**"把用户给的字符串变成磁盘位置"的地方。
 *
 * ## 为什么要有这个文件
 *
 * 参考实现（DSH-better-sidebar）在 v0.23.0 **主动去掉了**工作区围栏，理由是
 * "文件路由应该能到达宿主用户能到的任何路径"。那个决定的代价是可验证的：
 * 它的字符串前缀比较可以被软链接绕过，而它自己的删除操作删掉过整个项目目录。
 *
 * 我们这里反过来 —— 而且不是靠"更小心的字符串比较"，是靠宿主的**规范身份**：
 *
 * 1. `ctx.fs.resolve(path, { cwd })` 是后端自己的 realpath，产出 `FsTarget.targetKey`
 *    （后端定义的不透明身份，本地后端是 realpath 串）。
 * 2. `ctx.fs.contains(root, target)` 是后端自己的规范包含判定 ——
 *    它**不暴露也不解析** targetKey，所以调用方没有机会把比较写错。
 * 3. 工作区根本身用 `targetKey` **相等**判定，而不是比字符串。
 *    `dev+ino` 那一套在这里是多余的：`targetKey` 就是 realpath 身份，
 *    同一个目录的两种拼法必然得到同一个 key，不同目录必然不同。
 *
 * ## 两条不同的解析路径（**不要混用**）
 *
 * - {@link resolveTarget}：**跟随**末段软链接。写文件、读文件、删目录树用它 ——
 *   语义是"我要操作这个文件"。
 * - {@link entryPath}：**不跟随**末段。删除软链接本身、重命名、建目录用它 ——
 *   语义是"我要操作目录里这个名字"。
 *
 * 两者都先解析**父目录**并断言父目录在工作区内，再拼上末段。父目录可信 +
 * 末段不含分隔符（`splitRelativePath` 已保证），所以拼出来的路径不可能逃逸。
 */
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { FsTarget, FsInfo, FsPathInfo } from '@deepseek-ai/dsh-fs'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { workspaceRootOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { splitRelativePath, joinRelativePath, splitParent, normalizeEol, type FilesEol } from './contract.js'

/** 已经解析好的工作区坐标。 */
export interface WorkspacePaths {
  /** 工作区根的规范目标。 */
  readonly root: FsTarget
  /** 工作区根的进程路径（拼绝对路径、给子进程用）。 */
  readonly rootPath: string
  /** 会话 id，报错信息用。 */
  readonly sessionId: string
}

/**
 * 工作区根解析缓存。
 *
 * 每次列目录都 `resolve()` 一次工作区根是浪费（同一个 session 的 cwd 是
 * 不可变的），但**必须有上限** —— 稳态开销纪律：模块级 Map 一律封顶 + 淘汰。
 */
const ROOT_CACHE_MAX = 32
const rootCache = new Map<string, WorkspacePaths>()

/**
 * 解析工作区坐标。
 *
 * @param ctx - 宿主上下文（要 `fs`）。
 * @param scope - 网关按 session id 换出来的工作区作用域。
 * @returns 规范化的根目标与进程路径。
 * @throws {RemoteError} `devtools-files/io` —— 工作区根不可解析（被删了等）。
 */
export async function resolveWorkspace(ctx: Context, scope: WorkspaceFileScope): Promise<WorkspacePaths> {
  const workspaceRoot = workspaceRootOf(scope)
  const key = `${scope.sessionId}\u0000${workspaceRoot}`
  const hit = rootCache.get(key)
  if (hit !== undefined) {
    // 命中就把它挪到队尾（Map 保序 = LRU）。
    rootCache.delete(key)
    rootCache.set(key, hit)
    return hit
  }
  let root: FsTarget
  try {
    root = await ctx.fs.resolve(workspaceRoot)
  } catch (error) {
    throw new RemoteError(
      'devtools-files/io',
      `工作区根不可访问：${workspaceRoot}`,
      { path: workspaceRoot, reason: messageOf(error) },
      { cause: error },
    )
  }
  const paths: WorkspacePaths = {
    root,
    rootPath: ctx.fs.processPath(root),
    sessionId: scope.sessionId,
  }
  if (rootCache.size >= ROOT_CACHE_MAX) {
    const oldest = rootCache.keys().next()
    if (!oldest.done) rootCache.delete(oldest.value)
  }
  rootCache.set(key, paths)
  return paths
}

/**
 * 解析一个**跟随软链接**的目标，并断言它落在工作区内。
 *
 * @param ctx - 宿主上下文。
 * @param paths - 已解析的工作区坐标。
 * @param relPath - 相对工作区根的路径（`''` = 工作区根本身）。
 * @returns 规范目标。
 * @throws {RemoteError} `devtools-files/invalid-path` / `devtools-files/outside-workspace`。
 */
export async function resolveTarget(
  ctx: Context,
  paths: WorkspacePaths,
  relPath: string,
): Promise<FsTarget> {
  const parts = splitRelativePath(relPath)
  if (parts === null) {
    throw new RemoteError('devtools-files/invalid-path', `非法路径：${relPath}`, {
      path: relPath,
      reason: '路径必须是工作区内的相对路径，且不能包含 `..`',
    })
  }
  const relative = joinRelativePath(parts)
  /*
   * ★ 空相对路径 = **工作区根**，不能直接丢给 `ctx.fs.resolve('')`：后端会报
   *   `file_path must be a non-empty string`。根级新建文件/目录/重命名都要经过
   *   这里（父目录是 `''`），曾因此让面板头部的「新建文件」在根目录下直接失败。
   *   拿绝对根去解析，`contains` 校验照旧。
   */
  const target =
    relative === '' ? await ctx.fs.resolve(paths.rootPath) : await ctx.fs.resolve(relative, { cwd: paths.rootPath })
  if (!ctx.fs.contains(paths.root, target)) {
    throw new RemoteError('devtools-files/outside-workspace', `路径落在工作区外：${relPath}`, { path: relPath })
  }
  return target
}

/**
 * 解析一个**不跟随末段软链接**的绝对路径，并断言父目录在工作区内。
 *
 * 这是删除 / 重命名 / 建目录唯一该用的解析器：软链接本身要能被删掉，
 * 而不是"顺着它删到工作区外面去"。
 *
 * @param ctx - 宿主上下文。
 * @param paths - 已解析的工作区坐标。
 * @param relPath - 相对工作区根的路径；工作区根本身不接受。
 * @returns 进程路径（末段未跟随）。
 * @throws {RemoteError} `devtools-files/invalid-path` / `devtools-files/workspace-root` /
 *   `devtools-files/outside-workspace`。
 */
export async function entryPath(
  ctx: Context,
  paths: WorkspacePaths,
  relPath: string,
): Promise<{ readonly absolute: string; readonly rel: string }> {
  const split = splitParent(relPath)
  if (split === null) {
    throw new RemoteError('devtools-files/workspace-root', '不允许对工作区根执行这个操作', { path: relPath })
  }
  const parent = await resolveTarget(ctx, paths, split.parent)
  const absolute = join(ctx.fs.processPath(parent), split.base)
  return { absolute, rel: relPath }
}

/**
 * 断言这个相对路径不是工作区根本身。
 *
 * @param relPath - 相对路径。
 * @throws {RemoteError} `devtools-files/workspace-root`。
 */
export function assertNotRoot(relPath: string): void {
  const parts = splitRelativePath(relPath)
  if (parts === null || parts.length === 0) {
    throw new RemoteError('devtools-files/workspace-root', '不允许对工作区根执行这个操作', { path: relPath })
  }
}

/**
 * `stat` 的"不抛异常"版本。
 *
 * @param ctx - 宿主上下文。
 * @param target - 目标。
 * @returns 元数据；不存在时为 `undefined`。
 */
export async function statOf(ctx: Context, target: FsTarget): Promise<FsInfo | undefined> {
  return ctx.fs.stat(target)
}

/**
 * `stat` 的强制版本。
 *
 * @param ctx - 宿主上下文。
 * @param target - 目标。
 * @param relPath - 报错用的相对路径。
 * @returns 元数据。
 * @throws {RemoteError} `devtools-files/not-found`。
 */
export async function requireStat(ctx: Context, target: FsTarget, relPath: string): Promise<FsInfo> {
  const info = await ctx.fs.stat(target)
  if (info === undefined) {
    throw new RemoteError('devtools-files/not-found', `目标不存在：${relPath}`, { path: relPath })
  }
  return info
}

/**
 * `lstat` 的"不抛异常"版本（不跟随末段软链接）。
 *
 * @param ctx - 宿主上下文。
 * @param paths - 工作区坐标。
 * @param relPath - 相对路径。
 * @returns 路径元数据；不存在时为 `undefined`。
 */
export async function lstatEntry(
  ctx: Context,
  paths: WorkspacePaths,
  relPath: string,
): Promise<FsPathInfo | undefined> {
  return ctx.fs.lstat(relPath, { cwd: paths.rootPath })
}

/**
 * 探测磁盘上当前的行尾风格。
 *
 * 只在**写之前**调用：编辑器送上来的一律是 LF（CodeMirror 的文档模型就是 LF），
 * 落盘时按这里的结论还原，否则一个 CRLF 文件改一个字就会变成整文件重写。
 *
 * 新文件（读不到）默认 LF。
 *
 * @param ctx - 宿主上下文。
 * @param target - 目标。
 * @returns `'crlf'` 或 `'lf'`。
 */
export async function detectEol(ctx: Context, target: FsTarget): Promise<FilesEol> {
  let head: Uint8Array
  try {
    head = await ctx.fs.readByteRange(target, { offset: 0, length: 64 * 1024 })
  } catch {
    // 不存在 / 不可读 / 二进制：都按 LF 处理。这不是错误路径。
    return 'lf'
  }
  let crlf = 0
  let lf = 0
  for (let i = 0; i < head.length; i++) {
    if (head[i] !== 0x0a) continue
    if (i > 0 && head[i - 1] === 0x0d) crlf++
    else lf++
  }
  return crlf > lf ? 'crlf' : 'lf'
}

/**
 * 把 LF 文本还原成目标行尾。
 *
 * ⚠️ 归一用的是 `contract.ts` 的 {@link normalizeEol}（和客户端载入侧**同一份**
 * 判定，别在这里另写一条正则）：已经有 CRLF 的内容必须先归一，否则对一段本来
 * 就带 CRLF 的文本会写出 `\r\r\n`。
 *
 * @param text - 一律 LF 的文本。
 * @param eol - 目标行尾。
 * @returns 还原后的文本。
 */
export function applyEol(text: string, eol: FilesEol): string {
  const lf = normalizeEol(text)
  if (eol === 'lf') return lf
  return lf.replace(/\n/g, '\r\n')
}

/**
 * 取一个异常的可读消息。
 *
 * @param error - 任意抛出物。
 * @returns 消息串。
 */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
