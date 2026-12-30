/**
 * **外部只读源码文档的许可清单与读取防护**（v2，ADR-0028 的 v1 实现迁入宿主）。
 *
 * ## 为什么读取仍在 `dsh-ide-languages`，而不是文件插件
 *
 * 文件插件的工作区围栏是安全边界。外部读取的判据全部是**宿主已有的事实**：本会话
 * 语言服务返回过的 URI、工作区根、语言服务 provider 回答的可信根（`sourceRoots`）。
 * 所以读盘只发生在宿主；HTTP 端点的客户端拿到的永远是成品正文。
 *
 * ## 许可清单是「来源」，不是「路径形态」
 *
 * | 来源 | 谁回答 |
 * |---|---|
 * | 本会话语言服务在位置 / 符号 / 诊断结果里返回过的 URI | `createSeenUris()`（会话内、有界、重启清空） |
 * | realpath 落在工作区 / provider 可信根内 | `readSourceDocument()` 的 `roots` |
 *
 * 两者都不满足 → `not-allowed`。终端里手打的任意绝对路径不会因为「它也是个绝对
 * 路径」而获得读取权限。
 *
 * ## 防护顺序
 *
 * 许可 → 存在 → 不是目录 → 不超过 2 MiB → 前 8 KiB 无 NUL → UTF-8 解码。
 * 超限直接拒绝，**不截断**：截断的源码会给出错误的行号与内容。
 */
import { open, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import type { LanguageServerSourceRoot } from '@zhangzhian/dsh-ide-shared/language-v2'

/** 单份外部文档的字节上限（2 MiB；`.pyi` 存根远小于它）。 */
export const EXTERNAL_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024

/** 二进制嗅探窗口（前 8 KiB 出现 NUL 即视为二进制）。 */
export const EXTERNAL_DOCUMENT_SNIFF_BYTES = 8 * 1024

/** 已返回 URI 的默认上限（有界环形，防止长会话把内存吃光）。 */
export const SEEN_URIS_MAX = 256

/** 一个**可信根** = shared `LanguageServerSourceRoot` 的别名。 */
export type SourceDocumentRoot = LanguageServerSourceRoot

/** 文档正文失败码（与既有的 `EditorLanguageDocumentFailureCode` 五码一致）。 */
export type SourceDocumentFailureCode = 'not-allowed' | 'not-found' | 'too-large' | 'binary' | 'unavailable'

/** 读取失败的可读形状（不抛）。 */
export interface SourceDocumentFailure {
  readonly code: SourceDocumentFailureCode
  readonly message: string
}

/** 读取所需的最小 fs 端口（生产 = Node fs；测试 = 内存实现）。 */
export interface SourceDocumentFs {
  /** 解析成规范目标（realpath 身份）。 */
  resolve(path: string): Promise<{ readonly targetKey: string; readonly displayPath: string }>
  /** 后端自己的规范包含判定。 */
  contains(parent: { readonly targetKey: string }, child: { readonly targetKey: string }): boolean
  /** 目标元数据；不存在时 `undefined`。 */
  stat(
    target: { readonly targetKey: string },
  ): Promise<{ readonly type: 'file' | 'directory' | 'other'; readonly size?: number } | undefined>
  /** 前 N 字节（窗口读；不整份缓冲）。 */
  readByteRange(
    target: { readonly targetKey: string },
    range: { readonly offset: number; readonly length: number },
  ): Promise<Uint8Array>
  /** 整份 UTF-8 文本（后端负责二进制 / 编码 / 大小拒绝）。 */
  readText(target: { readonly targetKey: string }): Promise<string>
}

/** 一次读取的输入。 */
export interface ReadSourceDocumentInput {
  readonly fs: SourceDocumentFs
  /** 目标绝对路径（已从 `file://` URI 解出）。 */
  readonly absolutePath: string
  /** provider 回答的可信根（空数组 = 只有来源一可用）。 */
  readonly roots: readonly SourceDocumentRoot[]
  /** 本会话语言服务是否返回过这个 URI（来源一）。 */
  readonly seen: boolean
}

/** 读取成功的结果。 */
export interface ReadSourceDocumentValue {
  /** 完整正文（不截断）。 */
  readonly text: string
  /** 命中的可信根；只靠来源一时省略。 */
  readonly matchedRoot?: SourceDocumentRoot
}

/** 读取结果。 */
export type ReadSourceDocumentOutcome =
  | { readonly ok: true; readonly value: ReadSourceDocumentValue }
  | { readonly ok: false; readonly failure: SourceDocumentFailure }

/**
 * 造一个会话级的「已返回 URI」记录（有界环形 + 去重）。
 *
 * 去重不只是省内存：一个文件被反复引用时，重复入队会把更早的目标挤出去，
 * 反而让「刚点过的存根」变得不可读。
 *
 * @param limit - 上限（默认 {@link SEEN_URIS_MAX}）。
 * @returns 记录器。
 */
export function createSeenUris(limit: number = SEEN_URIS_MAX): {
  remember(uri: string): void
  has(uri: string): boolean
  clear(): void
  readonly size: number
} {
  const order: string[] = []
  const present = new Set<string>()
  return {
    remember(uri: string): void {
      if (typeof uri !== 'string' || uri === '' || present.has(uri)) return
      present.add(uri)
      order.push(uri)
      while (order.length > limit) {
        const evicted = order.shift()
        if (evicted !== undefined) present.delete(evicted)
      }
    },
    has(uri: string): boolean {
      return present.has(uri)
    },
    clear(): void {
      order.length = 0
      present.clear()
    },
    get size(): number {
      return order.length
    },
  }
}

function failure(code: SourceDocumentFailureCode, message: string): ReadSourceDocumentOutcome {
  return { ok: false, failure: { code, message } }
}

function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 目标是否落在某个可信根下（realpath 判定）。
 *
 * @param fs - fs 端口。
 * @param target - 已解析的目标。
 * @param roots - 可信根。
 * @returns 命中的根；都不命中时 `undefined`。
 */
async function matchedRootOf(
  fs: SourceDocumentFs,
  target: { readonly targetKey: string },
  roots: readonly SourceDocumentRoot[],
): Promise<SourceDocumentRoot | undefined> {
  for (const root of roots) {
    if (root.path === '') continue
    try {
      const rootTarget = await fs.resolve(root.path)
      if (fs.contains(rootTarget, target)) return root
    } catch {
      // 根不存在 / 不可解析 = 这个根今天不可用；继续看下一个（不影响来源一）。
    }
  }
  return undefined
}

/**
 * 按许可清单与防护读一份外部源码文档。
 *
 * @param input - 目标、来源与 fs 端口。
 * @returns 正文或可读失败（**不抛**）。
 */
export async function readSourceDocument(input: ReadSourceDocumentInput): Promise<ReadSourceDocumentOutcome> {
  const { fs, absolutePath, roots, seen } = input
  let target: { readonly targetKey: string; readonly displayPath: string } | undefined
  try {
    target = await fs.resolve(absolutePath)
  } catch {
    /*
     * 解析失败可能是「不存在」，也可能是「根不可访问」。没有 realpath 就没有可信的
     * 包含判定，不能对未授权路径暴露存在性：只按来源一回答。
     */
    if (!seen) {
      return failure(
        'not-allowed',
        `${absolutePath} is not allowed: it was not returned by a language service in this session and is outside the known source roots`,
      )
    }
    return failure('not-found', `${absolutePath} could not be resolved on disk`)
  }
  const matchedRoot = await matchedRootOf(fs, target, roots)
  if (!seen && matchedRoot === undefined) {
    return failure(
      'not-allowed',
      `${absolutePath} is not allowed: it was not returned by a language service in this session and is outside the known source roots`,
    )
  }

  let info: Awaited<ReturnType<SourceDocumentFs['stat']>>
  try {
    info = await fs.stat(target)
  } catch (error) {
    return failure('not-found', `${absolutePath} could not be read: ${messageOf(error)}`)
  }
  if (info === undefined) return failure('not-found', `${absolutePath} does not exist`)
  if (info.type !== 'file') {
    return failure(
      'not-allowed',
      `${absolutePath} is a ${info.type === 'directory' ? 'directory' : 'special file'}, not a regular file`,
    )
  }
  if (info.size !== undefined && info.size > EXTERNAL_DOCUMENT_MAX_BYTES) {
    return failure(
      'too-large',
      `${absolutePath} is larger than 2 MiB (${String(info.size)} bytes); refusing to load it`,
    )
  }

  let head: Uint8Array
  try {
    head = await fs.readByteRange(target, { offset: 0, length: EXTERNAL_DOCUMENT_SNIFF_BYTES })
  } catch (error) {
    return failure('not-found', `${absolutePath} could not be read: ${messageOf(error)}`)
  }
  if (head.includes(0)) {
    return failure('binary', `${absolutePath} looks binary (a NUL byte in its first 8 KiB)`)
  }

  let text: string
  try {
    text = await fs.readText(target)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'FS_NOT_TEXT') return failure('binary', `${absolutePath} is not valid UTF-8 text`)
    if (code === 'FS_TOO_LARGE') {
      return failure('too-large', `${absolutePath} is larger than the host read limit; refusing to load it`)
    }
    return failure('not-found', `${absolutePath} could not be read: ${messageOf(error)}`)
  }
  return { ok: true, value: { text, ...(matchedRoot === undefined ? {} : { matchedRoot }) } }
}

function fsError(code: string, message: string): Error {
  const error = new Error(message)
  ;(error as Error & { code?: string }).code = code
  return error
}

/**
 * 真实 Node fs 的 `SourceDocumentFs` 端口（生产接线；测试可注入内存 fs）。
 *
 * @param maxBytes - 整份读取的字节上限（默认 2 MiB）。
 * @returns 端口。
 */
export function createNodeSourceDocumentFs(maxBytes: number = EXTERNAL_DOCUMENT_MAX_BYTES): SourceDocumentFs {
  return {
    async resolve(path: string): Promise<{ readonly targetKey: string; readonly displayPath: string }> {
      const key = await realpath(path)
      return { targetKey: key, displayPath: path }
    },
    contains(parent, child): boolean {
      if (child.targetKey === parent.targetKey) return true
      const rel = relative(parent.targetKey, child.targetKey)
      return rel !== '' && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel)
    },
    async stat(target) {
      try {
        const info = await stat(target.targetKey)
        return {
          type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
          size: info.size,
        }
      } catch {
        return undefined
      }
    },
    async readByteRange(target, range): Promise<Uint8Array> {
      const handle = await open(target.targetKey, 'r')
      try {
        const buffer = Buffer.alloc(range.length)
        const { bytesRead } = await handle.read(buffer, 0, range.length, range.offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    async readText(target): Promise<string> {
      const buffer = await readFile(target.targetKey)
      if (buffer.length > maxBytes) {
        throw fsError('FS_TOO_LARGE', `file is larger than the ${String(maxBytes)} byte read limit`)
      }
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      } catch {
        throw fsError('FS_NOT_TEXT', 'file is not valid UTF-8 text')
      }
    },
  }
}
