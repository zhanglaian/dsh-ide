/**
 * 传输（上传 / 下载）的**底层**实现：带进度。
 *
 * ## 为什么上传不用 `fetch`
 *
 * `fetch` 的请求体没有上传进度事件（`ReadableStream` 请求体在浏览器里还不可用），
 * 而"传了 80% 还是卡死了"正是用户这次要看见的东西。`XMLHttpRequest` 的
 * `upload.onprogress` 是唯一稳定的选择 —— 这也是所有网盘类页面的做法。
 *
 * ## 为什么下载不直接点 `<a download>`
 *
 * 那条路会把下载交给浏览器，我们既看不到进度、也不知道什么时候失败（403 /
 * 404 时浏览器只在自己的下载列表里留一个失败项）。这里改成**流式读**：边读边
 * 报字节，读完整块再落盘。
 *
 * 代价是文件要在内存里过一遍，所以有 {@link STREAM_DOWNLOAD_MAX_BYTES} 上限：
 * 超过就退回 {@link downloadNatively}（浏览器下载），用"看不见进度"换"不会把
 * 标签页撑爆"。上限取 64 MiB —— 这个面板里的常见文件（源码、图片、文档）都远小于它。
 */
import type { ByteProgress } from './background.js'

/** 超过这个字节数的下载交给浏览器（不报进度），避免整份文件驻留内存。 */
export const STREAM_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024

/** 传输失败（带 HTTP 状态码；网络层失败时没有状态码）。 */
export class TransferError extends Error {
  /** HTTP 状态码；网络中断 / 取消时 `undefined`。 */
  readonly status: number | undefined

  /**
   * @param message - 可读原因。
   * @param status - HTTP 状态码。
   */
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'TransferError'
    this.status = status
  }
}

/** 进度回调。 */
export type ProgressReporter = (progress: ByteProgress) => void

/** 上传选项。 */
export interface UploadOptions {
  /** 进度回调。 */
  readonly onProgress?: ProgressReporter
}

/** 下载选项。 */
export interface DownloadOptions {
  /** 进度回调。 */
  readonly onProgress?: ProgressReporter
  /** 超过多少字节就交给浏览器；默认 {@link STREAM_DOWNLOAD_MAX_BYTES}。 */
  readonly maxBytes?: number
}

/** 下载结果：要么拿到了整份字节，要么"太大，已交给浏览器"。 */
export type DownloadOutcome =
  | { readonly kind: 'blob'; readonly blob: Blob; readonly total: number | undefined }
  | { readonly kind: 'too-large'; readonly total: number }

/**
 * 从响应体里抠出可读的错误原因。
 *
 * 我们的路由在失败时回 `{ error: '...' }` 的 JSON（见 `src/routes.ts`），
 * 但代理 / 网关出错时可能是纯文本或 HTML —— 两种都要能显示。
 *
 * @param text - 响应正文。
 * @param fallback - 正文里没有可用信息时的兜底文案。
 * @returns 一句话。
 */
function reasonOf(text: string, fallback: string): string {
  const trimmed = text.trim()
  if (trimmed === '') return fallback
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
      const error = (parsed as { error: unknown }).error
      if (typeof error === 'string' && error !== '') return error
    }
  } catch {
    // 不是 JSON：多半是纯文本错误页，按原文显示（截断，别把整页 HTML 塞进任务条）。
  }
  return trimmed.slice(0, 200)
}

/**
 * 上传一个文件（带进度）。
 *
 * @param url - 上传地址（`uploadUrl(...)`）。
 * @param file - 文件本体。
 * @param options - 进度回调。
 * @returns 完成时 resolve；失败时 reject 一个 {@link TransferError}。
 */
export function uploadFile(url: string, file: File, options: UploadOptions = {}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (typeof XMLHttpRequest === 'undefined') {
      reject(new TransferError('当前环境不支持上传（没有 XMLHttpRequest）'))
      return
    }
    const xhr = new XMLHttpRequest()
    const total = file.size > 0 ? file.size : undefined
    options.onProgress?.({ done: 0, ...(total === undefined ? {} : { total }) })
    xhr.open('POST', url, true)
    // 上传进度：`lengthComputable` 为真时按事件给的总长，否则退回文件大小。
    xhr.upload.onprogress = (event) => {
      options.onProgress?.({
        done: event.loaded,
        ...(event.lengthComputable ? { total: event.total } : total === undefined ? {} : { total }),
      })
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        options.onProgress?.({ done: total ?? file.size, ...(total === undefined ? {} : { total }) })
        resolve()
        return
      }
      reject(new TransferError(reasonOf(xhr.responseText, `上传失败（HTTP ${String(xhr.status)}）`), xhr.status))
    }
    xhr.onerror = () => reject(new TransferError('上传中断：网络错误或连接被重置'))
    xhr.onabort = () => reject(new TransferError('上传已取消'))
    xhr.send(file)
  })
}

/**
 * 流式下载到内存（带进度）。
 *
 * 超过上限（默认 64 MiB）时**不读完**：取消流并返回 `too-large`，调用方改用
 * 浏览器下载。
 *
 * @param url - 下载地址（`fileUrl(..., true)`）。
 * @param options - 进度回调与上限。
 * @returns 字节 or "太大"。
 * @throws {TransferError} 服务端拒绝（403 / 404 / 500）或网络中断。
 */
export async function downloadToBlob(url: string, options: DownloadOptions = {}): Promise<DownloadOutcome> {
  const limit = options.maxBytes ?? STREAM_DOWNLOAD_MAX_BYTES
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new TransferError(reasonOf(text, `下载失败（HTTP ${String(response.status)}）`), response.status)
  }
  const header = response.headers.get('content-length')
  const declared = header === null ? undefined : Number(header)
  const total = declared !== undefined && Number.isFinite(declared) && declared >= 0 ? declared : undefined
  if (total !== undefined && total > limit) {
    await response.body?.cancel().catch(() => undefined)
    return { kind: 'too-large', total }
  }
  if (response.body === null) {
    // 老浏览器没有流：只能整份 blob，仍然报一次 100%。
    const blob = await response.blob()
    options.onProgress?.({ done: blob.size, total: blob.size })
    return { kind: 'blob', blob, total: blob.size }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let done = 0
  for (;;) {
    const { done: ended, value } = await reader.read()
    if (ended) break
    if (value === undefined) continue
    chunks.push(value)
    done += value.byteLength
    options.onProgress?.({ done, ...(total === undefined ? {} : { total }) })
  }
  const blob = new Blob(chunks as BlobPart[], {
    type: response.headers.get('content-type') ?? 'application/octet-stream',
  })
  return { kind: 'blob', blob, total: total ?? blob.size }
}
