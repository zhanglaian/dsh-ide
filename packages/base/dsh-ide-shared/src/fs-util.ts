/**
 * 扫描用的文件系统小工具。
 *
 * **`ctx.fs` 没有 glob，也没有 grep**（只有 `resolve` / `stat` / `readText` /
 * `listDir` / `watch` / `readBytes`）。所以"找入口点"这件事必须自己走目录树 ——
 * 这里就是那个走法，外加三层保护：深度上限、文件数上限、单文件字节上限。
 *
 * 所有函数都接一个**结构化最小接口** `FsLike` 而不是 cordis 的 `Context`：
 * 这样扫描逻辑可以拿一个内存假文件系统直接测，不用起 cordis。
 * `ctx.fs` 天然满足这个接口（结构类型）。
 */
import type { FsTarget } from '@deepseek-ai/dsh-fs'

/** 一个目录项。 */
export interface FsDirEntryLike<T> {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
  readonly target: T
  /** 后端能便宜地报出来时才有；用来在**读之前**挡掉超大文件。 */
  readonly size?: number | undefined
  /** 后端的不透明 freshness token；walk 的清单指纹直接用它（见 ReadResult.version）。 */
  readonly version?: string | undefined
}

/** 扫描需要的最小文件系统能力。`ctx.fs` 直接满足。 */
export interface FsLike<T = FsTarget> {
  resolve(path: string, opts?: { cwd?: string | undefined; signal?: AbortSignal | undefined }): Promise<T>
  stat(
    target: T,
    signal?: AbortSignal,
  ): Promise<{ type: 'file' | 'directory' | 'other'; size?: number | undefined; version?: string | undefined } | undefined>
  readText(target: T, signal?: AbortSignal): Promise<string>
  listDir(target: T, signal?: AbortSignal): Promise<readonly FsDirEntryLike<T>[]>
  /**
   * 可选：**不跟随末段**的路径探测（识别符号链接用）。
   *
   * `ctx.fs` 有这个方法（`dsh-fs` 的 `lstat` 就是为"在 resolve 跟随链接之前
   * 拒绝路径本身"设计的）；内存假 fs 不实现，walk 会退化成"不跟链接"。
   */
  lstat?(
    path: string,
    opts?: { cwd?: string | undefined; signal?: AbortSignal | undefined },
  ): Promise<{ type: 'file' | 'directory' | 'symlink' | 'other' } | undefined>
  /**
   * 可选：后端自己的包含判定（施工单 §10.2「符号链接不越出工作区」）。
   *
   * `dsh-fs` 明确要求消费者用它而不是解析 `targetKey`；没有它的假 fs
   * 只能退化成"相对路径本身不会越界"。
   */
  contains?(parent: T, child: T): boolean
}

// ───────────────────────────── 读结果（扫描 v2） ─────────────────────────────
//
// 阶段 3 的 `readFileIfPresent` 把一切失败都吞成 `undefined` —— 坏 pom 和
// "没有入口点"长得一模一样，用户既看不到错误，也没有重试的余地（施工单 §1）。
// 扫描 v2 把"读"升级成**可判别结果**：谁失败、为什么失败、失败时文件多大/什么
// 版本，都带回去交给诊断层。
//
// ⚠️ 这里**不记录诊断**：`dsh-ide-shared` 不认识 `Diagnostic`（那是 runs
// 包的契约）。分类只做到"哪一类失败"，要不要记、退避多久由
// `dsh-ide-runs/src/scan/diagnostics.ts` 决定。

/**
 * 读失败的分类。
 *
 * | code | 含义 | 诊断层怎么处理 |
 * | --- | --- | --- |
 * | `not-found` | 文件不存在（`ENOENT` / `FS_NOT_FOUND`） | **不记**（探测就是在问有没有） |
 * | `permission-denied` | 权限不够（`EACCES` / `EPERM`） | 记 error，用户要知道被挡住了 |
 * | `too-large` | 超过单文件字节上限 | 记 warn（预算触顶） |
 * | `not-text` | 不是普通文件 / 不是文本（目录、二进制） | 记 warn |
 * | `io-error` | 其他 IO / 后端错误 | 记 error |
 * | `aborted` | 调用方取消 | **不记**（不是失败） |
 */
export type ReadFailureCode =
  | 'not-found'
  | 'permission-denied'
  | 'too-large'
  | 'not-text'
  | 'io-error'
  | 'aborted'

/** 一次读失败的完整信息。 */
export interface ReadFailure {
  readonly code: ReadFailureCode
  /** 给人/日志看的一句话（后端的原始 message）。 */
  readonly message: string
  /** 原始错误码（`FS_*` / Node errno），只用于排查，不参与判断。 */
  readonly detail?: string
}

/**
 * 一次读文件的结果（**不抛异常**）。
 *
 * `version` 是后端的不透明 freshness token（`ctx.fs.stat` 的 `FsInfo.version`：
 * 本地后端由 stat 身份 + mtime 派生）。施工单 §5.2 写的是 mtime，但
 * `ctx.fs` 只暴露这个不可解析的 token —— 它本来就是给缓存判脏用的，
 * 比 mtime 更可靠（远程后端也成立）。指纹算法按 `version` 走，见 P2-1。
 */
export interface ReadResult {
  readonly ok: boolean
  /** 成功时的文本；失败时没有。 */
  readonly text?: string
  /** 文件字节数（拿不到 stat.size 时用文本 UTF-8 长度兜底）。 */
  readonly bytes: number
  /** 后端 freshness token；后端不提供时 undefined。 */
  readonly version?: string
  /** 失败原因；成功时没有。 */
  readonly failure?: ReadFailure
}

/** `readTextResult` 的选项。 */
export interface ReadTextOptions {
  /** 单文件字节上限；stat 能报 size 时**读之前**就挡掉。 */
  readonly maxBytes?: number
  readonly signal?: AbortSignal
}

/** 错误码 → 分类。两套词汇都认：`dsh-fs` 的 `FS_*` 与 Node 的 errno。 */
const READ_FAILURE_BY_CODE: Readonly<Record<string, ReadFailureCode>> = {
  FS_NOT_FOUND: 'not-found',
  ENOENT: 'not-found',
  FS_PERMISSION_DENIED: 'permission-denied',
  EACCES: 'permission-denied',
  EPERM: 'permission-denied',
  FS_TOO_LARGE: 'too-large',
  EFBIG: 'too-large',
  FS_NOT_TEXT: 'not-text',
  EISDIR: 'not-text',
  FS_ABORTED: 'aborted',
  ABORT_ERR: 'aborted',
}

/**
 * 把一个异常归类成 {@link ReadFailure}。
 *
 * 优先读 `error.code`（`dsh-fs` 的 `FsError` 与 Node 的 `ErrnoException` 都有）；
 * 没有再退到 message 前缀（内存假 fs 与部分后端把码写在 `"FS_NOT_FOUND: …"` 里）。
 * 两套都没有时一律 `io-error` —— 宁可多记一条诊断，也不要静默吞掉。
 * @param error - 任意抛出物。
 * @returns 分类后的失败信息。
 */
export function classifyReadFailure(error: unknown): ReadFailure {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return { code: 'aborted', message: error.message }
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') {
      const mapped = READ_FAILURE_BY_CODE[code]
      if (mapped !== undefined) return { code: mapped, message: error.message, detail: code }
      return { code: 'io-error', message: error.message, detail: code }
    }
    const prefix = /^([A-Z][A-Z0-9_]*):/.exec(error.message)
    const token = prefix === null ? undefined : prefix[1]
    const mapped = token === undefined ? undefined : READ_FAILURE_BY_CODE[token]
    if (token !== undefined && mapped !== undefined) {
      return { code: mapped, message: error.message, detail: token }
    }
    return { code: 'io-error', message: error.message }
  }
  return { code: 'io-error', message: String(error) }
}

/** 拼一个失败结果（`exactOptionalPropertyTypes` 下不能直接塞 undefined）。 */
function failedRead(bytes: number, failure: ReadFailure, version?: string): ReadResult {
  return {
    ok: false,
    bytes,
    failure,
    ...(version === undefined ? {} : { version }),
  }
}

/**
 * 读一个文件，**任何失败都返回结果、不抛**。
 *
 * 和 {@link readFileIfPresent} 的区别：那个只回答"拿到了吗"，这个回答
 * "为什么没拿到"，供 §5.4 的诊断层判断要不要记、要不要退避。
 * `not-found` / `aborted` **不是错误**（调用方通常静默处理），但仍然如实返回。
 * @param fs - 文件系统。
 * @param root - 工作区根（绝对路径）。
 * @param relPath - 相对根的路径。
 * @param options - 字节上限与取消信号。
 * @returns 读结果。
 */
export async function readTextResult<T>(
  fs: FsLike<T>,
  root: string,
  relPath: string,
  options: ReadTextOptions = {},
): Promise<ReadResult> {
  const { maxBytes, signal } = options
  if (signal?.aborted === true) {
    return failedRead(0, { code: 'aborted', message: 'the read was cancelled' })
  }

  let target: T
  try {
    target = await fs.resolve(relPath, { cwd: root, ...(signal === undefined ? {} : { signal }) })
  } catch (error) {
    return failedRead(0, classifyReadFailure(error))
  }

  let info: { type: 'file' | 'directory' | 'other'; size?: number | undefined; version?: string | undefined } | undefined
  try {
    info = await fs.stat(target, signal)
  } catch (error) {
    return failedRead(0, classifyReadFailure(error))
  }
  if (info === undefined) {
    return failedRead(0, { code: 'not-found', message: `not found: ${relPath}` })
  }
  const version = info.version
  if (info.type !== 'file') {
    return failedRead(
      info.size ?? 0,
      { code: 'not-text', message: `not a regular file (${info.type}): ${relPath}` },
      version,
    )
  }
  if (maxBytes !== undefined && info.size !== undefined && info.size > maxBytes) {
    return failedRead(
      info.size,
      {
        code: 'too-large',
        message: `${relPath} is ${String(info.size)} bytes, over the ${String(maxBytes)}-byte limit`,
        detail: `size=${String(info.size)} maxBytes=${String(maxBytes)}`,
      },
      version,
    )
  }

  try {
    const text = await fs.readText(target, signal)
    return {
      ok: true,
      text,
      bytes: info.size ?? new TextEncoder().encode(text).length,
      ...(version === undefined ? {} : { version }),
    }
  } catch (error) {
    return failedRead(info.size ?? 0, classifyReadFailure(error), version)
  }
}


/**
 * 读一个文件；**任何失败都返回 undefined**，不抛。
 *
 * 扫描是"尽力而为"的活儿：`target/` 里有权限不对的文件、`node_modules` 里有
 * 断掉的软链、并发构建把文件删了 —— 这些都不该让整次扫描失败。
 * @param fs - 文件系统。
 * @param root - 工作区根（绝对路径）。
 * @param relPath - 相对根的路径。
 * @param signal - 取消信号。
 * @returns 文件文本；不存在/不是普通文件/读失败都是 undefined。
 */
export async function readFileIfPresent<T>(
  fs: FsLike<T>,
  root: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const target = await fs.resolve(relPath, { cwd: root, ...(signal === undefined ? {} : { signal }) })
    const info = await fs.stat(target, signal)
    if (info?.type !== 'file') return undefined
    return await fs.readText(target, signal)
  } catch {
    return undefined
  }
}

/**
 * 列一个目录；不存在或不是目录时返回空数组。
 * @param fs - 文件系统。
 * @param root - 工作区根。
 * @param relDir - 相对根的目录路径（空串表示根本身）。
 * @param signal - 取消信号。
 * @returns 目录项；失败时为空数组。
 */
export async function listDirIfPresent<T>(
  fs: FsLike<T>,
  root: string,
  relDir: string,
  signal?: AbortSignal,
): Promise<readonly FsDirEntryLike<T>[]> {
  try {
    const target = await fs.resolve(relDir === '' ? '.' : relDir, { cwd: root, ...(signal === undefined ? {} : { signal }) })
    return await fs.listDir(target, signal)
  } catch {
    return []
  }
}

/** 判断一个文件是否存在的便捷封装（只看类型，不读内容）。 */
export async function existsAsFile<T>(
  fs: FsLike<T>,
  root: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const target = await fs.resolve(relPath, { cwd: root, ...(signal === undefined ? {} : { signal }) })
    const info = await fs.stat(target, signal)
    return info?.type === 'file'
  } catch {
    return false
  }
}

/** 递归收集文件时的选项。 */
export interface CollectOptions {
  /** 从根算起的最大深度（`1` 表示只看 `relDir` 的直属文件）。 */
  readonly maxDepth: number
  /** 读文件总数上限，到了就停。 */
  readonly maxFiles: number
  /** 单文件字节上限，超了跳过（不读进内存）。 */
  readonly maxFileBytes: number
  /** 目录名黑名单，命中就整棵跳过。 */
  readonly skipDirs: ReadonlySet<string>
  /** 只读文件名满足它的条目。 */
  readonly match: (name: string) => boolean
  readonly signal?: AbortSignal
}

/** 一个被收集文件的元信息（指纹用；后端报不出来时字段缺省）。 */
export interface CollectedFileMeta {
  readonly size?: number
  readonly version?: string
}

/** 一次递归收集的结果。 */
export interface CollectResult<T> {
  /** 相对工作区根的路径 → 文本。 */
  readonly files: Map<string, string>
  /**
   * 相对路径 → 文件元信息（size / 不透明 version token）。
   *
   * 扫描 v2 的 target 指纹要"源码目录的文件列表 + 各自 mtime"
   * （施工单 §5.2），所以收集时顺手把目录项上的元信息留下来 ——
   * 再读一次 stat 纯属浪费。
   */
  readonly metadata: Map<string, CollectedFileMeta>
  readonly filesRead: number
  readonly dirsVisited: number
  /** 触到上限时的说明。 */
  readonly truncated?: string
  /** 实际被跳过的目录名（去重）。 */
  readonly skippedDirs: Set<string>
  /** 传进来的 fs，方便调用方继续用同一份。 */
  readonly fs: FsLike<T>
}

/**
 * 递归收集目录下匹配的文件内容。
 *
 * 三个上限都是**硬停**：触到就置 `truncated` 并返回已收到的部分。
 * 大仓库里这是唯一能保证扫描不把内存吃光的手段。
 * @param fs - 文件系统。
 * @param root - 工作区根（绝对路径）。
 * @param relDir - 起始目录（相对根）。
 * @param options - 深度/数量/字节上限与过滤规则。
 * @returns 收集结果。
 */
export async function collectFiles<T>(
  fs: FsLike<T>,
  root: string,
  relDir: string,
  options: CollectOptions,
): Promise<CollectResult<T>> {
  const files = new Map<string, string>()
  const metadata = new Map<string, CollectedFileMeta>()
  const skippedDirs = new Set<string>()
  let dirsVisited = 0
  let truncated: string | undefined

  const walk = async (current: string, depth: number): Promise<void> => {
    if (truncated !== undefined) return
    if (depth > options.maxDepth) return
    if (options.signal?.aborted === true) {
      truncated = 'cancelled'
      return
    }
    dirsVisited += 1
    const entries = await listDirIfPresent(fs, root, current, options.signal)
    for (const entry of entries) {
      if (truncated !== undefined) return
      const child = current === '' ? entry.name : `${current}/${entry.name}`
      if (entry.type === 'directory') {
        if (options.skipDirs.has(entry.name)) {
          skippedDirs.add(entry.name)
          continue
        }
        await walk(child, depth + 1)
        continue
      }
      if (entry.type !== 'file') continue
      if (!options.match(entry.name)) continue
      if (files.size >= options.maxFiles) {
        truncated = `More than ${String(options.maxFiles)} files; stopped early`
        return
      }
      if (entry.size !== undefined && entry.size > options.maxFileBytes) {
        truncated ??= `Some files exceeded ${String(options.maxFileBytes)} bytes and were skipped`
        continue
      }
      const text = await readFileIfPresent(fs, root, child, options.signal)
      if (text !== undefined) {
        files.set(child, text)
        metadata.set(child, {
          ...(entry.size === undefined ? {} : { size: entry.size }),
          ...(entry.version === undefined ? {} : { version: entry.version }),
        })
      }
    }
  }

  await walk(relDir, 1)
  return {
    files,
    metadata,
    filesRead: files.size,
    dirsVisited,
    ...(truncated === undefined ? {} : { truncated }),
    skippedDirs,
    fs,
  }
}

/**
 * 默认跳过的目录名。
 *
 * 这些目录的共同点：**里面不可能有我们要找的入口点，但可能有几万个文件**。
 * `target` / `build` / `dist` / `out` / `bin` / `obj` 是各语言的构建产物目录，
 * 而构建产物里经常有一份被复制过去的源码 —— 扫进来就会出现重复候选。
 */
export const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.idea',
  '.vscode',
  '.gradle',
  '.mvn',
  'target',
  'build',
  'dist',
  'out',
  'bin',
  'obj',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.tox',
  'vendor',
  'coverage',
])
