/**
 * **内置 zip 解包**（不依赖 `unzip` / 平台 tar；从旧 install-core 移植）。
 *
 * 为什么必须自己写：Windows 没有 `unzip`，Linux 的 GNU tar 不认 zip，外置工具没有
 * 三平台通吃的选择；实现只用 `node:zlib`（`inflateRaw`）+ 手写中央目录解析。
 *
 * 安全边界（sha256 是主防线，这里是第二道）：
 * - 条目名拒绝：绝对路径（`/`、`\\`、盘符 `C:`）、任何 `..` 段、NUL；
 * - 拒绝 symbolic link 条目（装出一个指向别处的产物 = 越界写 / 执行）；
 * - 拒绝加密条目、zip64 / 多卷（我们的归档用不到，拒绝比猜安全）；
 * - 解压体积上限：先按中央目录声明值筛一遍，再在**实际写出**时累计计数，
 *   超过即中止（声明值可以撒谎，实际字节不会）；
 * - 写任何字之前先把全部条目名过一遍（不安全条目不会先写出兄弟文件）；
 * - 失败即中止：调用方只在整包 sha256 通过后才走到这里，任何失败都清暂存目录。
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw } from 'node:zlib'

/** 解包失败（可读原因；调用方映射成 `install-failed`）。 */
export class InstallArchiveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InstallArchiveError'
  }
}

/** 默认解压体积上限（2 GiB：足够放下 300 MB 级的托管产物，不至于把磁盘写穿）。 */
export const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024

/** 中央目录里一条条目的解析结果。 */
interface ZipEntry {
  readonly name: string
  readonly method: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
  readonly directory: boolean
}

/** zip 结构签名。 */
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
/** EOCD 固定 22 字节 + 最多 65535 字节注释。 */
const MAX_EOCD_SEARCH = 22 + 0xffff

/** 可读的"条目名不安全"错误。 */
function unsafeNameError(name: string, why: string): InstallArchiveError {
  return new InstallArchiveError(`the zip archive contains an unsafe entry name "${name}": ${why}`)
}

/**
 * 条目名 → 安全相对路径段（不在归档里的条目返回 undefined，例如 `./`）。
 *
 * @param rawName - 中央目录里的原始文件名。
 * @returns 归一后的路径段（目录条目已去掉尾部空段）。
 * @throws {@link InstallArchiveError} 绝对路径 / `..` / NUL。
 */
function safeSegmentsOf(rawName: string): string[] | undefined {
  if (rawName.includes('\u0000')) throw unsafeNameError(rawName, 'it contains a NUL byte')
  const normalized = rawName.replaceAll('\\', '/')
  if (normalized.startsWith('/')) throw unsafeNameError(rawName, 'it is an absolute path')
  if (/^[A-Za-z]:/u.test(normalized)) throw unsafeNameError(rawName, 'it starts with a drive letter')
  const segments = normalized.split('/').filter((segment) => segment !== '' && segment !== '.')
  if (segments.includes('..')) throw unsafeNameError(rawName, 'it escapes the destination with ".."')
  return segments.length === 0 ? undefined : segments
}

/** 读一段缓冲区（随机读；读不满即视为损坏）。 */
async function readExactly(
  handle: Awaited<ReturnType<typeof open>>,
  length: number,
  position: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const result = await handle.read(buffer, read, length - read, position + read)
    if (result.bytesRead === 0) break
    read += result.bytesRead
  }
  if (read !== length) throw new InstallArchiveError('the zip archive is truncated')
  return buffer
}

/**
 * 在文件尾部找 EOCD 并解析中央目录。
 *
 * 只返回条目：EOCD 里的 `centralDirSize` / `centralDirOffset` 是定位中央目录用的
 * 中间量（同时参与越界校验），调用方只消费条目。
 */
async function centralDirectoryOf(
  handle: Awaited<ReturnType<typeof open>>,
  fileSize: number,
): Promise<{ readonly entries: readonly ZipEntry[] }> {
  if (fileSize < 22) throw new InstallArchiveError('the zip archive is too small to be valid')
  const tailLength = Math.min(fileSize, MAX_EOCD_SEARCH)
  const tail = await readExactly(handle, tailLength, fileSize - tailLength)
  let eocd = -1
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === EOCD_SIGNATURE) {
      eocd = index
      break
    }
  }
  if (eocd < 0) throw new InstallArchiveError('the zip archive is not valid: end of central directory not found')
  const diskNumber = tail.readUInt16LE(eocd + 4)
  const centralDisk = tail.readUInt16LE(eocd + 6)
  const entriesOnDisk = tail.readUInt16LE(eocd + 8)
  const entriesTotal = tail.readUInt16LE(eocd + 10)
  const centralDirSize = tail.readUInt32LE(eocd + 12)
  const centralDirOffset = tail.readUInt32LE(eocd + 16)
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entriesTotal) {
    throw new InstallArchiveError('the zip archive is not valid: multi-volume archives are not supported')
  }
  if (
    entriesTotal === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    throw new InstallArchiveError('the zip archive is not valid: zip64 archives are not supported')
  }
  if (centralDirOffset + centralDirSize > fileSize) {
    throw new InstallArchiveError('the zip archive is not valid: the central directory is out of bounds')
  }
  return { entries: parseCentralDirectory(await readExactly(handle, centralDirSize, centralDirOffset)) }
}

/** 解析中央目录（条目顺序即解包顺序）。 */
function parseCentralDirectory(directory: Buffer): readonly ZipEntry[] {
  const entries: ZipEntry[] = []
  let offset = 0
  while (offset < directory.length) {
    if (offset + 46 > directory.length) throw new InstallArchiveError('the zip archive has a truncated central directory')
    if (directory.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new InstallArchiveError('the zip archive has a corrupt central directory')
    }
    const flags = directory.readUInt16LE(offset + 8)
    const method = directory.readUInt16LE(offset + 10)
    const compressedSize = directory.readUInt32LE(offset + 20)
    const uncompressedSize = directory.readUInt32LE(offset + 24)
    const nameLength = directory.readUInt16LE(offset + 28)
    const extraLength = directory.readUInt16LE(offset + 30)
    const commentLength = directory.readUInt16LE(offset + 32)
    const externalAttributes = directory.readUInt32LE(offset + 38)
    const localHeaderOffset = directory.readUInt32LE(offset + 42)
    const nameStart = offset + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > directory.length) throw new InstallArchiveError('the zip archive has a truncated central directory')
    const name =
      (flags & 0x0800) === 0
        ? directory.subarray(nameStart, nameEnd).toString('latin1')
        : directory.subarray(nameStart, nameEnd).toString('utf8')
    if ((flags & 0x0001) !== 0) {
      throw new InstallArchiveError(`the zip archive entry "${name}" is encrypted; encrypted archives are not supported`)
    }
    if (method !== 0 && method !== 8) {
      throw new InstallArchiveError(
        `the zip archive entry "${name}" uses unsupported compression method ${String(method)} (only store and deflate are supported)`,
      )
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new InstallArchiveError(`the zip archive entry "${name}" needs zip64, which is not supported`)
    }
    // 条目的 unix 模式高 4 位是文件类型：0o120000 = symbolic link。
    const unixMode = externalAttributes >>> 16
    if ((unixMode & 0o170000) === 0o120000) {
      throw new InstallArchiveError(
        `the zip archive entry "${name}" is a symbolic link; symbolic links are not allowed in managed artifacts`,
      )
    }
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      directory: name.endsWith('/') || (unixMode & 0o170000) === 0o040000,
    })
    offset = nameEnd + extraLength + commentLength
  }
  return entries
}

/** 每个条目解压数据的落盘上限（已写出字节计数；超出即中止）。 */
interface ByteBudget {
  readonly maxBytes: number
  used: number
}

/**
 * 把一个条目解到目标文件（store 直接拷贝 / deflate 走 inflateRaw）。
 *
 * @throws {@link InstallArchiveError} 解压失败或超过体积上限。
 */
async function extractEntry(
  file: string,
  entry: ZipEntry,
  handle: Awaited<ReturnType<typeof open>>,
  destination: string,
  budget: ByteBudget,
  signal: AbortSignal | undefined,
): Promise<void> {
  const header = await readExactly(handle, 30, entry.localHeaderOffset)
  if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) {
    throw new InstallArchiveError(`the zip archive entry "${entry.name}" has a corrupt local header`)
  }
  const localNameLength = header.readUInt16LE(26)
  const localExtraLength = header.readUInt16LE(28)
  const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength
  const segments = safeSegmentsOf(entry.name)
  if (segments === undefined) throw unsafeNameError(entry.name, 'it has no usable path segments')
  const target = join(destination, ...segments)
  await mkdir(dirname(target), { recursive: true })
  if (entry.compressedSize === 0) {
    await writeFile(target, Buffer.alloc(0))
    return
  }
  const allowance = budget.maxBytes - budget.used
  let written = 0
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length
      if (written > allowance) {
        callback(
          new InstallArchiveError(
            `the zip archive expands beyond the ${String(budget.maxBytes)} byte limit; refusing to extract it`,
          ),
        )
        return
      }
      callback(null, chunk)
    },
  })
  const streams: (NodeJS.ReadableStream | NodeJS.WritableStream)[] = [
    createReadStream(file, { start: dataStart, end: dataStart + entry.compressedSize - 1 }),
  ]
  if (entry.method === 8) streams.push(createInflateRaw())
  streams.push(guard, createWriteStream(target))
  const options: { signal?: AbortSignal } = signal === undefined ? {} : { signal }
  try {
    await (pipeline as (...args: readonly unknown[]) => Promise<void>)(...streams, options)
  } catch (cause) {
    if ((cause as Error | undefined)?.name === 'AbortError') throw cause
    if (cause instanceof InstallArchiveError) throw cause
    throw new InstallArchiveError(
      `the zip archive is not valid: entry "${entry.name}" could not be decompressed ` +
        `(${cause instanceof Error ? cause.message : String(cause)})`,
    )
  }
  budget.used += written
}

/**
 * 把 zip 归档解到目标目录（条目名校验 / symlink 拒绝 / 体积上限）。
 *
 * @param options - 归档文件、目标目录、体积上限、取消信号。
 * @throws {@link InstallArchiveError} 结构损坏 / 不安全条目 / 超上限。
 * @throws AbortError 被取消。
 */
export async function extractZipArchive(options: {
  readonly file: string
  readonly destination: string
  /** 解压后的总字节上限（默认 {@link MAX_ZIP_UNCOMPRESSED_BYTES}）。 */
  readonly maxUncompressedBytes?: number
  readonly signal?: AbortSignal
}): Promise<void> {
  const maxBytes = options.maxUncompressedBytes ?? MAX_ZIP_UNCOMPRESSED_BYTES
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new InstallArchiveError(`the zip extraction byte limit ${String(maxBytes)} is not a positive number`)
  }
  const handle = await open(options.file, 'r')
  try {
    const info = await handle.stat()
    const { entries } = await centralDirectoryOf(handle, info.size)
    // 先按声明体积筛一遍：撒谎的声明在真正写盘时还会被逐字节计数拦住。
    let declared = 0
    for (const entry of entries) {
      if (entry.directory) continue
      if (entry.uncompressedSize > maxBytes || declared + entry.uncompressedSize > maxBytes) {
        throw new InstallArchiveError(
          `the zip archive expands beyond the ${String(maxBytes)} byte limit; refusing to extract it`,
        )
      }
      declared += entry.uncompressedSize
    }
    // 在写出任何文件前先检查全部条目名（不安全名字不会让兄弟条目先落盘）。
    for (const entry of entries) safeSegmentsOf(entry.name)
    await mkdir(options.destination, { recursive: true })
    const budget: ByteBudget = { maxBytes, used: 0 }
    for (const entry of entries) {
      options.signal?.throwIfAborted()
      if (entry.directory) {
        const segments = safeSegmentsOf(entry.name)
        if (segments !== undefined) await mkdir(join(options.destination, ...segments), { recursive: true })
        continue
      }
      await extractEntry(options.file, entry, handle, options.destination, budget, options.signal)
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
}
