/**
 * 图片 / 音频 / 视频 / PDF 预览。
 *
 * ## 走 HTTP 而不是 Remote
 *
 * 二进制内容没有理由穿过 Typert 网关：`<img src>` / `<video src>` 需要的是一个
 * **URL**，而 `readBytes` 给的是 `Uint8Array`（还得自己造 blob URL、管生命周期、
 * 丢掉浏览器的流式加载和缓存）。所以这里直接用 `fileUrl()` 指向
 * `GET /devtools-files/file`。
 *
 * 那条路由的信任围栏见 `src/routes.ts`：`Host` 头必须是回环地址（或服务本身
 * 就绑在 `0.0.0.0`），`Cross-Origin-Resource-Policy: same-origin`，
 * `X-Content-Type-Options: nosniff`。SVG 额外加 `Content-Security-Policy: sandbox`
 * —— SVG 是**能带脚本的**，不加的话它可以读到我们的 origin。
 *
 * ## PDF 用 iframe
 *
 * 浏览器自带的 PDF 阅读器比我们能写的任何东西都好（翻页、缩放、搜索、打印）。
 * `#toolbar=1` 让它把工具栏显示出来。
 */
import type { ReactNode } from 'react'
import { baseName, isInlineMedia, mimeOf } from '../../contract.js'
import { fileUrl } from '../api.js'
import { t } from '../locale/index.js'
import type { FileTarget } from '../tabs/store.js'

/** 媒体预览的 props。 */
export interface MediaPreviewProps {
  /** 目标。 */
  readonly target: FileTarget
  /** 字节数（有的话显示在底部）。 */
  readonly bytes: number | undefined
}

/**
 * 渲染一个媒体文件。
 *
 * @param props - 见 {@link MediaPreviewProps}。
 * @returns 预览。
 */
export function MediaPreview({ target, bytes }: MediaPreviewProps): ReactNode {
  const name = baseName(target.path)
  const url = fileUrl(target.sessionId, target.path, false)
  const download = fileUrl(target.sessionId, target.path, true)
  const mime = mimeOf(name)
  const kind = mediaKind(name, mime)

  return (
    <div className="dsh-files-media" data-files-media={kind}>
      <div className="dsh-files-media-body">
        {kind === 'image' ? (
          <a href={download} download title={t('preview.openExternal')}>
            <img className="dsh-files-media-image" src={url} alt={name} />
          </a>
        ) : null}
        {kind === 'video' ? <video className="dsh-files-media-video" src={url} controls preload="metadata" /> : null}
        {kind === 'audio' ? <audio className="dsh-files-media-audio" src={url} controls preload="metadata" /> : null}
        {kind === 'pdf' ? <iframe className="dsh-files-media-frame" src={`${url}#toolbar=1`} title={name} /> : null}
        {kind === 'other' ? (
          <div className="dsh-files-empty">
            <p>{t('preview.media')}</p>
            <a className="dsh-files-btn" href={download} download>
              {t('preview.download')}
            </a>
          </div>
        ) : null}
      </div>
      <div className="dsh-files-media-foot">
        <span className="dsh-files-muted">
          {mime}
          {bytes === undefined ? '' : ` · ${formatSize(bytes)}`}
        </span>
        <a className="dsh-files-btn" href={download} download>
          {t('preview.download')}
        </a>
      </div>
    </div>
  )
}

/** 媒体种类。 */
type MediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'other'

/**
 * 判断媒体种类。
 *
 * @param name - 文件名。
 * @param mime - MIME。
 * @returns 种类。
 */
function mediaKind(name: string, mime: string): MediaKind {
  if (/\.pdf$/i.test(name)) return 'pdf'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  if (isInlineMedia(name)) return 'image'
  return 'other'
}

/**
 * 人读的大小。
 *
 * @param bytes - 字节数。
 * @returns 例如 `3.4 MiB`。
 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}
