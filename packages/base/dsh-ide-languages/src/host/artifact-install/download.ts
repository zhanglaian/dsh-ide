/**
 * **归档下载**（多连接 Range + 单流兜底）：安装器唯一的下载实现（从旧 install-core 移植）。
 *
 * 规则：
 * - 先发 `Range: bytes=0-0` 探测：`206` + `Content-Range: bytes 0-0/总长` 才算支持；
 * - 总长 ≥ 阈值（默认 4MB）才并行，连接数上限 8；
 * - 任何一段失败 → 清掉半成品、退回单流（不把用户卡死在并行实现上）；
 * - 全程流式写盘，不整包进内存；进度按已接收字节聚合；
 * - 取消（AbortSignal）必须能中断，且不留 `.part*` 残片；
 * - 重定向由 fetch 默认跟随（`redirect: 'follow'`）；URL 协议在计划转换时已限制为
 *   http/https。
 *
 * 哈希在写完之后按文件重算：并行分片的顺序与拼接都不可信，**只信最终字节**。
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { finished } from 'node:stream/promises'

/** 下载进度。 */
export interface DownloadProgress {
  readonly receivedBytes: number
  readonly totalBytes?: number
  readonly percent?: number
}

/** 下载参数。 */
export interface DownloadOptions {
  /** 归档地址（http/https）。 */
  readonly url: string
  /** 落盘路径（父目录由调用方创建）。 */
  readonly destination: string
  /** 取消信号。 */
  readonly signal?: AbortSignal
  /** 进度回调。 */
  readonly onProgress?: (progress: DownloadProgress) => void
  /** 并行连接数（默认 8；1 = 只用单流）。 */
  readonly connections?: number
  /** 小于这个字节数不值得并行（默认 4MB）。 */
  readonly rangedThresholdBytes?: number
  /** 注入的 fetch（测试用）。 */
  readonly fetchImpl?: typeof fetch
}

/** 下载结果。 */
export interface DownloadResult {
  readonly bytes: number
  readonly sha256: string
  /** 是否走了多连接（日志/排障用）。 */
  readonly ranged: boolean
}

/** Range 探测结果。 */
interface RangeProbe {
  readonly size: number
  readonly acceptRanges: boolean
}

/** 判断是不是取消（取消不该被当成"并行失败"再兜底一次）。 */
function isAbort(cause: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  return cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'TimeoutError')
}

/** 解析 `Content-Range: bytes 0-0/49503950` 里的总长度。 */
function totalOfContentRange(header: string | null): number | undefined {
  if (header === null) return undefined
  const match = /\/\s*(\d+)\s*$/u.exec(header)
  if (match === null) return undefined
  const total = Number(match[1])
  return Number.isFinite(total) && total > 0 ? total : undefined
}

/** 探测服务端是否支持 Range（顺带拿总长）。 */
async function probeRanges(fetchImpl: typeof fetch, options: DownloadOptions): Promise<RangeProbe | undefined> {
  try {
    const response = await fetchImpl(options.url, {
      headers: { Range: 'bytes=0-0' },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (response.status === 206) {
      const size = totalOfContentRange(response.headers.get('content-range'))
      await response.body?.cancel().catch(() => undefined)
      return size === undefined ? undefined : { size, acceptRanges: true }
    }
    const size = Number(response.headers.get('content-length') ?? '')
    await response.body?.cancel().catch(() => undefined)
    return Number.isFinite(size) && size > 0 ? { size, acceptRanges: false } : undefined
  } catch {
    return undefined
  }
}

/** 单流下载（Range 不可用 / 并行失败兜底）。 */
async function downloadSingle(fetchImpl: typeof fetch, options: DownloadOptions): Promise<number> {
  options.signal?.throwIfAborted()
  const response = await fetchImpl(options.url, options.signal === undefined ? {} : { signal: options.signal })
  if (!response.ok) throw new Error(`HTTP ${String(response.status)} ${response.statusText}`)
  if (response.body === null) throw new Error('the server returned no response body')
  const declared = Number(response.headers.get('content-length') ?? '')
  const totalBytes = Number.isFinite(declared) && declared > 0 ? declared : undefined
  const handle = await open(options.destination, 'w')
  let received = 0
  try {
    const reader = response.body.getReader()
    for (;;) {
      options.signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      const chunk = Buffer.from(value)
      await handle.write(chunk)
      received += chunk.length
      options.onProgress?.({
        receivedBytes: received,
        ...(totalBytes === undefined
          ? {}
          : { totalBytes, percent: Math.min(100, Math.round((received / totalBytes) * 100)) }),
      })
    }
  } finally {
    await handle.close().catch(() => undefined)
  }
  return received
}

/** 多连接 Range 下载 → 分片文件。 */
async function downloadRanged(
  fetchImpl: typeof fetch,
  options: DownloadOptions,
  size: number,
  connections: number,
): Promise<number> {
  const chunk = Math.ceil(size / connections)
  let received = 0
  const parts: string[] = []
  const tasks: Promise<void>[] = []
  for (let index = 0; index < connections; index += 1) {
    const start = index * chunk
    if (start >= size) break
    const end = Math.min(start + chunk - 1, size - 1)
    const part = `${options.destination}.part${String(index)}`
    parts.push(part)
    tasks.push(
      (async () => {
        const response = await fetchImpl(options.url, {
          headers: { Range: `bytes=${String(start)}-${String(end)}` },
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
        if (response.status !== 206) throw new Error(`range request returned HTTP ${String(response.status)}`)
        if (response.body === null) throw new Error('the server returned no response body for a range request')
        const handle = await open(part, 'w')
        try {
          const reader = response.body.getReader()
          for (;;) {
            options.signal?.throwIfAborted()
            const { done, value } = await reader.read()
            if (done) break
            if (value === undefined) continue
            const buffer = Buffer.from(value)
            await handle.write(buffer)
            received += buffer.length
            options.onProgress?.({
              receivedBytes: received,
              totalBytes: size,
              percent: Math.min(100, Math.round((received / size) * 100)),
            })
          }
        } finally {
          await handle.close().catch(() => undefined)
        }
      })(),
    )
  }
  try {
    await Promise.all(tasks)
  } catch (cause) {
    await cleanupParts(parts)
    throw cause
  }
  const out = createWriteStream(options.destination)
  try {
    for (const part of parts) {
      await new Promise<void>((resolve, reject) => {
        const input = createReadStream(part)
        input.on('error', reject)
        out.on('error', reject)
        input.on('end', resolve)
        input.pipe(out, { end: false })
      })
    }
    out.end()
    await finished(out)
  } finally {
    await cleanupParts(parts)
  }
  return received
}

/** 删除分片（尽力而为）。 */
async function cleanupParts(parts: readonly string[]): Promise<void> {
  await Promise.all(parts.map((part) => rm(part, { force: true }).catch(() => undefined)))
}

/** 整个文件的 sha256（流式，不整包进内存）。 */
async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('error', reject)
    stream.on('end', resolve)
    stream.on('data', (chunk) => hash.update(chunk))
  })
  return hash.digest('hex')
}

/**
 * 下载一个归档：优先多连接，失败退回单流，最后按文件算 sha256。
 *
 * @param options - 地址、落盘路径、进度/取消、并行度。
 * @returns 字节数与 sha256。
 */
export async function downloadArchive(options: DownloadOptions): Promise<DownloadResult> {
  options.signal?.throwIfAborted()
  const fetchImpl = options.fetchImpl ?? fetch
  const connections = Math.max(1, options.connections ?? 8)
  const threshold = options.rangedThresholdBytes ?? 4 * 1024 * 1024
  let ranged = false
  let bytes = 0
  if (connections > 1) {
    const probe = await probeRanges(fetchImpl, options)
    options.signal?.throwIfAborted()
    if (probe !== undefined && probe.acceptRanges && probe.size >= threshold) {
      try {
        bytes = await downloadRanged(fetchImpl, options, probe.size, connections)
        ranged = true
      } catch (cause) {
        if (isAbort(cause, options.signal)) throw cause
        await rm(options.destination, { force: true }).catch(() => undefined)
      }
    }
  }
  if (!ranged) bytes = await downloadSingle(fetchImpl, options)
  return { bytes, sha256: await sha256OfFile(options.destination), ranged }
}

/** 安装器的 fetch 依赖类型（保留别名，便于调用方注入测试实现）。 */
export type ManagedArtifactFetch = typeof fetch
