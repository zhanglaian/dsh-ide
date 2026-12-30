/**
 * Language Platform v2 —— Node 宿主端口实现（W4，ADR-0035 §3.8 / §6）。
 *
 * 把 shared 的端口契约落到宿主：
 * - `workspace`（`project.read`）：只在本次调用指定（或端口默认 `readRoot` /
 *   `process.cwd()`）的工作区根的 realpath 之内列目录、读 UTF-8 文本、查存在、做子串
 *   递归搜索；给出 root 时必须是绝对路径、现有目录、不含 `..`，每次调用独立校验
 *   realpath 包含关系；`..` / 绝对路径 / 符号链接逃逸一律视为不存在（`undefined` /
 *   `false` / 空数组）。不同根的读写互不混淆。
 * - `external`（`external.read`）：只在显式给出的 `externalRoots` 的 realpath 之内只读；
 *   没有给定根时一律 `undefined` / 空数组。
 * - `network`（`network`）：仅允许 `http:` / `https:`，经注入的 `fetch`（默认全局
 *   `fetch`）发请求，支持 method / headers / body / timeoutMs / signal；响应 body 文本
 *   截断到 2 MiB。
 * - `execution`（`process.exec`）：由调用方注入（宿主为 `dsh-ide-runs` 的
 *   `ctx.devtoolsExecution`），本文件不 spawn。
 *
 * 另导出：
 * - `createLazyExecutionPort(getExecution)`：每次调用时懒取 `ExecutionPort`；不可用时以
 *   `ProviderError { domain:'execution', code:'unavailable' }` 明确拒绝（exec/start 都 reject）。
 * - `lspDocumentSourceFromNode(root)`：LSP 引擎的文档源（工作区相对 URI → UTF-8 文本；
 *   `versionOf` 返回 mtime 的 epoch 秒，LSP 文档版本另由会话本地计数器生成）。
 *   `root` 是默认根；`readFile(uri, root?)` / `versionOf(uri, root?)` 可按请求根读取。
 *
 * 说明：所有路径都按工作区相对 URI（`/` 分隔）解释；工作区外的绝对路径不是合法 URI。
 */
import { promises as fs } from 'node:fs'
import type { Dirent } from 'node:fs'
import path from 'node:path'
import type {
  ExecutionPort,
  ExecutionRequest,
  ExecutionResult,
  ExternalReadPort,
  NetworkPort,
  NetworkRequest,
  NetworkResponse,
  ProviderPorts,
  WorkspaceEntry,
  WorkspaceReadPort,
  WorkspaceSearchMatch,
  WorkspaceSearchQuery,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { ProviderError } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LspDocumentSource } from './lsp/session.js'

/** 默认单文件 / 输出读取上限（2 MiB）。 */
export const DEFAULT_NODE_MAX_READ_BYTES = 2 * 1024 * 1024
/** 默认网络响应 body 上限（2 MiB）。 */
export const DEFAULT_MAX_NETWORK_BODY_BYTES = 2 * 1024 * 1024
/** 搜索默认返回条数上限。 */
export const DEFAULT_SEARCH_LIMIT = 50

const SEARCH_PREVIEW_LIMIT = 400
const MAX_SEARCH_DEPTH = 64
/** 递归搜索跳过的常见大目录（按目录名精确匹配）。 */
const SEARCH_SKIPPED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
])

/** `createNodePorts` 的选项。 */
export interface NodePortsOptions {
  /** 执行端口（通常由 `dsh-ide-runs` 的 `devtoolsExecution` 懒取）；省略则不提供 execution 端口。 */
  readonly execution?: ExecutionPort
  /** 工作区只读根；默认 `process.cwd()`。 */
  readonly readRoot?: string
  /** 外部只读可信根列表；省略 / 空数组时 external 端口一律拒绝/空。 */
  readonly externalRoots?: readonly string[]
  /** 单文件读取上限（也会限制搜索读取的文件大小）；默认 2 MiB。 */
  readonly maxReadBytes?: number
  /** 网络 fetch 实现（测试注入）；默认 `globalThis.fetch`。 */
  readonly fetch?: typeof fetch
}

/** `createWorkspaceReadPort` 的选项。 */
export interface WorkspaceReadPortOptions {
  /** 默认工作区根；默认 `process.cwd()`（`readRoot` 是同一选项的别名）。 */
  readonly root?: string
  /** 默认工作区根的别名（与 `root` 同时给出时 `root` 优先）。 */
  readonly readRoot?: string
  /** 单文件读取上限；默认 2 MiB。 */
  readonly maxReadBytes?: number
}

/** `createExternalReadPort` 的选项。 */
export interface ExternalReadPortOptions {
  readonly maxReadBytes?: number
}

/** `createNetworkPort` 的选项。 */
export interface NetworkPortOptions {
  readonly fetch?: typeof fetch
  /** 响应 body 字节上限；默认 2 MiB。 */
  readonly maxBodyBytes?: number
}

/** `lspDocumentSourceFromNode` 的选项。 */
export interface LspDocumentSourceOptions {
  readonly maxReadBytes?: number
}

// ───────────────────────────── 通用工具 ─────────────────────────────

function normalizeMaxReadBytes(value: number | undefined, fallback = DEFAULT_NODE_MAX_READ_BYTES): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** 读取当前中止状态（用函数避免 TS 把早先的 `!== true` 检查窄化到后续分支）。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  if (signal.reason !== undefined) throw signal.reason
  throw abortError()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 规范化工作区相对 URI。返回 `undefined` 表示逃逸/非法：
 * - 反斜杠先按分隔符处理（避免 `..\` 绕过）；
 * - 拒绝绝对路径（`/`、Windows 盘符/UNC）与任何带 scheme 的字符串；
 * - 拒绝 NUL 与任何 `..` 段；忽略空段与 `.` 段。
 */
function normalizeWorkspaceUri(uri: string): string | undefined {
  if (typeof uri !== 'string' || uri.includes('\0')) return undefined
  const slashed = uri.replace(/\\/gu, '/')
  if (slashed.startsWith('/')) return undefined
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(slashed)) return undefined
  const segments: string[] = []
  for (const segment of slashed.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return undefined
    segments.push(segment)
  }
  return segments.join('/')
}

/** `candidateReal` 是否位于 `rootReal` 之内（含根自身）。两者都应是 realpath 结果。 */
function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true
  const relative = path.relative(rootReal, candidateReal)
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  )
}

function decodeText(buffer: Buffer, maxBytes: number): string | undefined {
  if (buffer.length > maxBytes) return undefined
  if (buffer.includes(0)) return undefined // NUL 字节：按二进制处理
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    return undefined
  }
}

async function readTextFile(file: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await fs.stat(file)
    if (!info.isFile() || info.size > maxBytes) return undefined
    const buffer = await fs.readFile(file)
    return decodeText(buffer, maxBytes)
  } catch {
    return undefined
  }
}

// ───────────────────────────── 工作区端口 ─────────────────────────────

/** 把工作区相对 URI 解析到根内的真实路径；逃逸/不存在返回 `undefined`。 */
async function workspaceTargetOf(
  rootReal: string,
  uri: string,
): Promise<{ readonly real: string; readonly relative: string } | undefined> {
  const relative = normalizeWorkspaceUri(uri)
  if (relative === undefined) return undefined
  const absolute = relative === '' ? rootReal : path.join(rootReal, ...relative.split('/'))
  try {
    const real = await fs.realpath(absolute)
    if (!isInsideRoot(rootReal, real)) return undefined
    return { real, relative }
  } catch {
    return undefined
  }
}

interface WorkspaceRoots {
  /**
   * 解析本次调用的根：
   * - `undefined` → 端口默认根（保持旧行为：允许相对路径；只在调用时 realpath，成功缓存）；
   * - 给出字符串 → 必须是非空绝对路径、不含 `..` 段、真实存在的目录；按 realpath 规范化缓存。
   */
  realOf(root: string | undefined): Promise<string | undefined>
}

/** 每个工作区端口实例的根解析 / 缓存（只缓存成功结果；并发共享同一 realpath 请求）。 */
function createWorkspaceRoots(defaultRoot: string): WorkspaceRoots {
  const resolved = new Map<string, Promise<string | undefined>>()

  const canonical = (cacheKey: string, rawRoot: string, validate: boolean): Promise<string | undefined> => {
    const hit = resolved.get(cacheKey)
    if (hit !== undefined) return hit
    const promise = (async (): Promise<string | undefined> => {
      if (validate) {
        if (typeof rawRoot !== 'string' || rawRoot === '' || rawRoot.includes('\0')) return undefined
        if (!path.isAbsolute(rawRoot)) return undefined
        if (rawRoot.split(/[\\/]/u).includes('..')) return undefined
      }
      try {
        const real = await fs.realpath(rawRoot)
        const info = await fs.stat(real)
        if (!info.isDirectory()) return undefined
        return real
      } catch {
        return undefined
      }
    })()
    resolved.set(cacheKey, promise)
    void promise.then((real) => {
      // 失败不缓存：目录稍后创建 / 修复后仍可重试。
      if (real === undefined && resolved.get(cacheKey) === promise) resolved.delete(cacheKey)
    })
    return promise
  }

  return {
    realOf(root: string | undefined): Promise<string | undefined> {
      if (root === undefined) return canonical(`\0default:${defaultRoot}`, defaultRoot, false)
      return canonical(`\0root:${root}`, root, true)
    },
  }
}

/**
 * 编译搜索 glob（可选）。支持 `*`（段内任意非 `/`）、`**`（跨段）、`?`；不含 `/` 时只匹配
 * 文件名。非法/空 glob 视为不过滤。
 */
function compileGlob(glob: string | undefined): ((relative: string, name: string) => boolean) | undefined {
  if (glob === undefined || glob === '') return undefined
  const pattern = glob.replace(/\\/gu, '/')
  const nameOnly = !pattern.includes('/')
  let source = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] ?? ''
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          source += '(?:.*/)?'
          index += 2
        } else {
          source += '.*'
          index += 1
        }
      } else {
        source += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    source += char.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  source += '$'
  let regex: RegExp
  try {
    regex = new RegExp(source, 'u')
  } catch {
    return undefined
  }
  return nameOnly
    ? (_relative, name) => regex.test(name)
    : (relative) => regex.test(relative)
}

function previewOf(line: string): string {
  return line.length > SEARCH_PREVIEW_LIMIT ? line.slice(0, SEARCH_PREVIEW_LIMIT) : line
}

async function searchWorkspace(
  rootReal: string,
  maxReadBytes: number,
  query: WorkspaceSearchQuery,
): Promise<readonly WorkspaceSearchMatch[]> {
  const needle = typeof query.query === 'string' ? query.query : ''
  if (needle === '') return []
  const signal = query.signal
  throwIfAborted(signal)
  const limit =
    query.limit === undefined || !Number.isFinite(query.limit)
      ? DEFAULT_SEARCH_LIMIT
      : Math.max(0, Math.floor(query.limit))
  if (limit === 0) return []
  const matcher = compileGlob(query.glob)
  const matches: WorkspaceSearchMatch[] = []

  const walk = async (dirReal: string, dirRelative: string, depth: number): Promise<void> => {
    if (matches.length >= limit || depth > MAX_SEARCH_DEPTH) return
    throwIfAborted(signal)
    let dirents: Dirent[]
    try {
      dirents = await fs.readdir(dirReal, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((left, right) => compareNames(left.name, right.name))
    for (const dirent of dirents) {
      if (matches.length >= limit) return
      throwIfAborted(signal)
      const name = dirent.name
      const childRelative = dirRelative === '' ? name : `${dirRelative}/${name}`
      const lexicalPath = path.join(dirReal, name)
      if (dirent.isDirectory()) {
        if (SEARCH_SKIPPED_DIRECTORIES.has(name)) continue
        let childReal: string
        try {
          childReal = await fs.realpath(lexicalPath)
        } catch {
          continue
        }
        if (!isInsideRoot(rootReal, childReal)) continue
        await walk(childReal, childRelative, depth + 1)
        continue
      }
      let filePath: string
      if (dirent.isFile()) {
        filePath = lexicalPath
      } else if (dirent.isSymbolicLink()) {
        let resolved: string
        try {
          resolved = await fs.realpath(lexicalPath)
        } catch {
          continue
        }
        if (!isInsideRoot(rootReal, resolved)) continue
        try {
          const info = await fs.stat(resolved)
          if (!info.isFile()) continue // 不跟随符号链接目录（避免环）
        } catch {
          continue
        }
        filePath = resolved
      } else {
        continue
      }
      if (matcher !== undefined && !matcher(childRelative, name)) continue
      let buffer: Buffer
      try {
        const info = await fs.stat(filePath)
        if (!info.isFile() || info.size > maxReadBytes) continue
        buffer = await fs.readFile(filePath)
      } catch {
        continue
      }
      if (buffer.length > maxReadBytes || buffer.includes(0)) continue
      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      } catch {
        continue
      }
      const lines = content.split(/\r?\n/u)
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        throwIfAborted(signal)
        if (matches.length >= limit) return
        const lineText = lines[lineIndex] ?? ''
        let from = 0
        for (;;) {
          const found = lineText.indexOf(needle, from)
          if (found === -1) break
          matches.push({
            uri: childRelative,
            line: lineIndex,
            character: found,
            preview: previewOf(lineText),
          })
          if (matches.length >= limit) return
          from = found + needle.length
        }
      }
    }
  }

  await walk(rootReal, '', 0)
  return matches
}

/**
 * 创建工作区只读端口（`WorkspaceReadPort`）。
 *
 * - `list` 返回 `{ uri, name, kind }[]`，按 name 的码元顺序排序；URI 为工作区相对 `/` 路径。
 * - `readFile` 只读 UTF-8 文本；超 `maxReadBytes`、含 NUL、非法 UTF-8 或非普通文件返回
 *   `undefined`。
 * - `exists` 对越界/非法 URI 返回 `false`。
 * - `search` 做子串搜索（每行每处命中的 `character` 为 0-based UTF-16 偏移）；跳过常见大目录
 *   与符号链接目录；`signal` 中止时抛 `AbortError`（或 signal.reason）；`limit` 默认 50。
 */
export function createWorkspaceReadPort(options: WorkspaceReadPortOptions = {}): WorkspaceReadPort {
  const root = options.root ?? options.readRoot ?? process.cwd()
  const maxReadBytes = normalizeMaxReadBytes(options.maxReadBytes)
  const roots = createWorkspaceRoots(root)

  return {
    async list(uri: string, rootOverride?: string): Promise<readonly WorkspaceEntry[]> {
      const rootReal = await roots.realOf(rootOverride)
      if (rootReal === undefined) return []
      const target = await workspaceTargetOf(rootReal, uri)
      if (target === undefined) return []
      let dirents: Dirent[]
      try {
        const info = await fs.stat(target.real)
        if (!info.isDirectory()) return []
        dirents = await fs.readdir(target.real, { withFileTypes: true })
      } catch {
        return []
      }
      const entries: WorkspaceEntry[] = []
      for (const dirent of dirents) {
        const kind = dirent.isSymbolicLink()
          ? 'symlink'
          : dirent.isDirectory()
            ? 'directory'
            : dirent.isFile()
              ? 'file'
              : 'other'
        if (dirent.isSymbolicLink()) {
          // 指向根外的符号链接不出现在列表里；悬空链接保留为 symlink（读不到内容）。
          try {
            const resolved = await fs.realpath(path.join(target.real, dirent.name))
            if (!isInsideRoot(rootReal, resolved)) continue
          } catch {
            // 悬空链接：留在列表里
          }
        }
        entries.push({
          uri: target.relative === '' ? dirent.name : `${target.relative}/${dirent.name}`,
          name: dirent.name,
          kind,
        })
      }
      entries.sort((left, right) => compareNames(left.name, right.name))
      return entries
    },

    async readFile(uri: string, rootOverride?: string): Promise<string | undefined> {
      const rootReal = await roots.realOf(rootOverride)
      if (rootReal === undefined) return undefined
      const target = await workspaceTargetOf(rootReal, uri)
      if (target === undefined) return undefined
      return readTextFile(target.real, maxReadBytes)
    },

    async exists(uri: string, rootOverride?: string): Promise<boolean> {
      const rootReal = await roots.realOf(rootOverride)
      if (rootReal === undefined) return false
      const target = await workspaceTargetOf(rootReal, uri)
      if (target === undefined) return false
      try {
        await fs.stat(target.real)
        return true
      } catch {
        return false
      }
    },

    async search(query: WorkspaceSearchQuery, rootOverride?: string): Promise<readonly WorkspaceSearchMatch[]> {
      throwIfAborted(query.signal)
      const rootReal = await roots.realOf(rootOverride)
      if (rootReal === undefined) return []
      return searchWorkspace(rootReal, maxReadBytes, query)
    },
  }
}

// ───────────────────────────── 外部只读端口 ─────────────────────────────

async function realRootsOf(roots: readonly string[]): Promise<readonly string[]> {
  const out: string[] = []
  for (const root of roots) {
    if (typeof root !== 'string' || root === '' || root.includes('\0')) continue
    try {
      const real = await fs.realpath(root)
      if (!out.includes(real)) out.push(real)
    } catch {
      // 不存在的可信根忽略（不能因此放宽限制）
    }
  }
  return out
}

function externalCandidates(inputPath: string, realRoots: readonly string[]): readonly string[] {
  if (path.isAbsolute(inputPath)) return [path.resolve(inputPath)]
  return realRoots.map((root) => path.resolve(root, inputPath))
}

async function allowedReal(candidate: string, realRoots: readonly string[]): Promise<string | undefined> {
  try {
    const real = await fs.realpath(candidate)
    for (const root of realRoots) {
      if (isInsideRoot(root, real)) return real
    }
  } catch {
    // 不存在 / 无法解析
  }
  return undefined
}

/**
 * 创建外部只读端口（`ExternalReadPort`）。
 *
 * `readFile(path)` / `list(path)` 接受绝对路径，或相对某个可信根的路径；真实路径必须
 * 落在某个 `externalRoots` 的 realpath 之内（符号链接逃逸同样拒绝）。`list(path)` 返回
 * 目录项的**绝对路径**（已按名排序，可直接传给 `readFile`），越界/不存在返回空数组。
 * 未配置任何根时 `readFile` 一律 `undefined`、`list` 一律空数组。
 */
export function createExternalReadPort(
  roots: readonly string[],
  options: ExternalReadPortOptions = {},
): ExternalReadPort {
  const configuredRoots = [...roots]
  const maxReadBytes = normalizeMaxReadBytes(options.maxReadBytes)

  return {
    async readFile(inputPath: string): Promise<string | undefined> {
      if (configuredRoots.length === 0) return undefined
      if (typeof inputPath !== 'string' || inputPath === '' || inputPath.includes('\0')) return undefined
      const realRoots = await realRootsOf(configuredRoots)
      if (realRoots.length === 0) return undefined
      for (const candidate of externalCandidates(inputPath, realRoots)) {
        const real = await allowedReal(candidate, realRoots)
        if (real === undefined) continue
        const text = await readTextFile(real, maxReadBytes)
        if (text !== undefined) return text
      }
      return undefined
    },

    async list(inputPath: string): Promise<readonly string[]> {
      if (configuredRoots.length === 0) return []
      if (typeof inputPath !== 'string' || inputPath.includes('\0')) return []
      const realRoots = await realRootsOf(configuredRoots)
      if (realRoots.length === 0) return []
      for (const candidate of externalCandidates(inputPath, realRoots)) {
        const real = await allowedReal(candidate, realRoots)
        if (real === undefined) continue
        try {
          const info = await fs.stat(real)
          if (!info.isDirectory()) continue
          const dirents = await fs.readdir(real, { withFileTypes: true })
          const entries: string[] = []
          for (const dirent of dirents) {
            const child = path.join(real, dirent.name)
            try {
              const childReal = await fs.realpath(child)
              if (!realRoots.some((root) => isInsideRoot(root, childReal))) continue
            } catch {
              continue // 悬空链接：不列出
            }
            entries.push(child)
          }
          entries.sort(compareNames)
          return entries
        } catch {
          // 不是目录 / 不可读：尝试下一个根
        }
      }
      return []
    },
  }
}

// ───────────────────────────── 网络端口 ─────────────────────────────

/** 在 promise 与 signal 中止之间取先到者（中止后仍消费 promise 的 settle，避免未处理拒绝）。 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, onAbort: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const abort = (): void => {
      if (settled) return
      settled = true
      reject(onAbort())
    }
    if (signal.aborted) {
      promise.then(
        () => undefined,
        () => undefined,
      )
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

function headersToRecord(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers === undefined || headers === null || typeof headers !== 'object') return out
  const iterable = headers as { readonly entries?: unknown }
  if (typeof iterable.entries === 'function') {
    try {
      const iterator = (iterable.entries as () => Iterable<[string, string]>).call(headers)
      for (const entry of iterator) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
          out[entry[0].toLowerCase()] = entry[1]
        }
      }
      return out
    } catch {
      // 退回普通对象遍历
    }
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === 'string') out[key.toLowerCase()] = value
  }
  return out
}

/** 解码可能被字节截断的 UTF-8（尽量丢弃末尾不完整的码点）。 */
function decodeTruncatedBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // 末尾可能切在多字节码点中间：最多丢 3 个字节再解。
  }
  for (let drop = 1; drop <= 3 && drop < bytes.byteLength; drop += 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytes.byteLength - drop))
    } catch {
      // 继续尝试
    }
  }
  return new TextDecoder('utf-8').decode(bytes)
}

function truncateTextBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.byteLength <= maxBytes) return text
  return decodeTruncatedBytes(bytes.subarray(0, maxBytes))
}

interface BodyReader {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>
  cancel(): Promise<void>
  releaseLock?(): void
}

async function readResponseBody(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  abortErrorOf: () => Error,
): Promise<string> {
  const rawBody = (response as unknown as { readonly body?: unknown }).body
  const getReader =
    rawBody !== null && rawBody !== undefined
      ? (rawBody as { readonly getReader?: unknown }).getReader
      : undefined
  if (typeof getReader === 'function') {
    const reader = (getReader as () => BodyReader).call(rawBody)
    const chunks: Uint8Array[] = []
    let total = 0
    let truncated = false
    try {
      for (;;) {
        const { done, value } = await raceWithAbort(reader.read(), signal, abortErrorOf)
        if (done) break
        if (value === undefined) continue
        const remaining = maxBytes - total
        if (remaining <= 0) {
          truncated = true
          break
        }
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
          truncated = true
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } finally {
      if (truncated) {
        try {
          void reader.cancel().catch(() => {})
        } catch {
          // 已关闭
        }
      } else {
        try {
          reader.releaseLock?.()
        } catch {
          // 忽略
        }
      }
    }
    if (total === 0) return ''
    if (chunks.length === 1) return decodeTruncatedBytes(chunks[0] as Uint8Array)
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return decodeTruncatedBytes(merged)
  }
  const raw = await raceWithAbort(
    Promise.resolve().then(() => response.text()),
    signal,
    abortErrorOf,
  )
  const text = typeof raw === 'string' ? raw : String(raw)
  return truncateTextBytes(text, maxBytes)
}

/**
 * 创建网络端口（`NetworkPort`）。
 *
 * - 仅允许 `http:` / `https:` URL；其它协议（`file:` / `data:` …）直接抛可读 Error。
 * - 请求经 `options.fetch ?? globalThis.fetch`；`method` 默认 `GET`。
 * - `timeoutMs`（`>= 0`）到点中止并抛可读 timeout Error；`signal` 中止抛 `AbortError`。
 * - 返回 `{ status, headers, body }`：headers 归一成小写键的普通对象；body 文本超过
 *   `maxBodyBytes`（默认 2 MiB）时截断到该字节上限。
 */
export function createNetworkPort(options: NetworkPortOptions = {}): NetworkPort {
  const maxBodyBytes = normalizeMaxReadBytes(options.maxBodyBytes ?? DEFAULT_MAX_NETWORK_BODY_BYTES)
  const injectedFetch = options.fetch

  return {
    async fetch(request: NetworkRequest): Promise<NetworkResponse> {
      let url: URL
      try {
        url = new URL(request.url)
      } catch {
        throw new Error(`network port: invalid URL "${String(request.url)}"`)
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(
          `network port only allows http/https URLs; refused "${url.protocol}" (${request.url})`,
        )
      }
      const fetchImpl = injectedFetch ?? globalThis.fetch
      if (typeof fetchImpl !== 'function') {
        throw new Error('network port: no fetch implementation is available')
      }
      const external = request.signal
      if (isAborted(external)) throw abortError()

      const controller = new AbortController()
      let timedOut = false
      let timeoutMs: number | undefined
      const rawTimeout = request.timeoutMs
      if (rawTimeout !== undefined && Number.isFinite(rawTimeout) && rawTimeout >= 0) {
        timeoutMs = rawTimeout
      }
      const onExternalAbort = (): void => {
        controller.abort(external?.reason)
      }
      if (external !== undefined) external.addEventListener('abort', onExternalAbort, { once: true })
      let timer: ReturnType<typeof setTimeout> | undefined
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
      }
      const abortErrorOf = (): Error => {
        if (timedOut) {
          return new Error(
            `network request to "${url.href}" timed out after ${String(timeoutMs ?? 0)}ms`,
          )
        }
        return abortError()
      }
      try {
        const init: RequestInit = {
          method: request.method ?? 'GET',
          signal: controller.signal,
          ...(request.headers === undefined ? {} : { headers: { ...request.headers } }),
          ...(request.body === undefined ? {} : { body: request.body }),
        }
        let response: Response
        try {
          response = await raceWithAbort(
            Promise.resolve().then(() => fetchImpl(url.href, init)),
            controller.signal,
            abortErrorOf,
          )
        } catch (error) {
          if (timedOut) throw abortErrorOf()
          if (isAborted(external)) throw abortError()
          throw error
        }
        const headers = headersToRecord((response as unknown as { readonly headers?: unknown }).headers)
        const body = await readResponseBody(response, controller.signal, maxBodyBytes, abortErrorOf)
        return { status: response.status, headers, body }
      } catch (error) {
        if (timedOut) throw abortErrorOf()
        if (isAborted(external)) throw abortError()
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (external !== undefined) external.removeEventListener('abort', onExternalAbort)
      }
    },
  }
}

// ───────────────────────────── 懒执行端口 ─────────────────────────────

function unavailableExecution(request: ExecutionRequest, detail: string, cause?: unknown): ProviderError {
  return new ProviderError({
    domain: 'execution',
    code: 'unavailable',
    message: `execution port is unavailable for "${request.command}": ${detail}`,
    ...(cause instanceof Error ? { cause } : {}),
  })
}

/**
 * 懒执行端口：每次 `exec` / `start` 时才调用 `getExecution()` 取真实的 `ExecutionPort`
 * （宿主传 `() => ctx.get('devtoolsExecution')`），以便 `dsh-ide-runs` 晚于本插件挂载或
 * 重载。
 *
 * 取不到（`undefined` 或 getter 抛错）时 `exec` / `start` 都 reject 为
 * `ProviderError { domain:'execution', code:'unavailable' }`（不会静默不执行）。
 */
export function createLazyExecutionPort(getExecution: () => ExecutionPort | undefined): ExecutionPort {
  const resolve = (request: ExecutionRequest): ExecutionPort => {
    let port: ExecutionPort | undefined
    try {
      port = getExecution()
    } catch (error) {
      throw unavailableExecution(
        request,
        `"devtoolsExecution" lookup failed: ${errorMessage(error)}`,
        error,
      )
    }
    if (port === undefined || port === null) {
      throw unavailableExecution(
        request,
        'the "devtoolsExecution" service is not provided (dsh-ide-runs is disabled or not loaded)',
      )
    }
    return port
  }

  return {
    async exec(request: ExecutionRequest): Promise<ExecutionResult> {
      return resolve(request).exec(request)
    },
    async start(request: ExecutionRequest) {
      return resolve(request).start(request)
    },
  }
}

// ───────────────────────────── 端口组合与 LSP 文档源 ─────────────────────────────

/**
 * 创建 Node 宿主端口集合。
 *
 * `workspace` / `external` / `network` 总是存在（external 未给根时恒拒绝）；`execution`
 * 仅在传入 `options.execution` 时出现（内核再按 manifest 权限裁剪）。`maxReadBytes`
 * 同时用于工作区/外部文件读取与搜索。`readRoot` 是工作区端口的默认根；provider 每次
 * 调用 `workspace.*(…, ctx.root)` 可显式指定请求根（白名单由宿主端点 / 入口校验）。
 */
export function createNodePorts(options: NodePortsOptions = {}): ProviderPorts {
  const maxReadBytes = normalizeMaxReadBytes(options.maxReadBytes)
  const workspace = createWorkspaceReadPort({
    root: options.readRoot ?? process.cwd(),
    maxReadBytes,
  })
  const external = createExternalReadPort(options.externalRoots ?? [], { maxReadBytes })
  const network = createNetworkPort({
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  })
  return {
    ...(options.execution === undefined ? {} : { execution: options.execution }),
    workspace,
    external,
    network,
  }
}

/**
 * LSP 引擎的宿主文档源：读取 `root`（默认根，默认 `process.cwd()`）或调用时给出的
 * 请求 root 下工作区相对 URI 的 UTF-8 文本，越界 / 读不到返回 `undefined`；
 * `versionOf` 返回文件 mtime 的 epoch 秒
 * （<= int32，且 LSP 会话本身使用本地单调计数器作为 `textDocument.version`，
 * 不会把毫秒时间戳直接发给服务端）。
 */
export function lspDocumentSourceFromNode(
  root: string = process.cwd(),
  options: LspDocumentSourceOptions = {},
): LspDocumentSource {
  const roots = createWorkspaceRoots(root)
  const workspace = createWorkspaceReadPort({
    root,
    ...(options.maxReadBytes === undefined ? {} : { maxReadBytes: options.maxReadBytes }),
  })

  return {
    readFile: (uri: string, rootOverride?: string): Promise<string | undefined> =>
      workspace.readFile(uri, rootOverride),
    async versionOf(uri: string, rootOverride?: string): Promise<number | undefined> {
      try {
        const rootReal = await roots.realOf(rootOverride)
        if (rootReal === undefined) return undefined
        const target = await workspaceTargetOf(rootReal, uri)
        if (target === undefined) return undefined
        const info = await fs.stat(target.real)
        if (!info.isFile()) return undefined
        // 毫秒时间戳超过 LSP int32；用 epoch 秒，并保证非负。
        return Math.min(0x7fffffff, Math.max(0, Math.floor(info.mtimeMs / 1000)))
      } catch {
        return undefined
      }
    },
  }
}
