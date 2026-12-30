/**
 * **分页文本预览** —— 给"大到不该进编辑器"的文件用。
 *
 * ## 为什么要它
 *
 * 宿主 `read` 是**按行分页**的（默认 5000 行 / 2 MiB），这个接口就是为
 * "大文件只看一部分"设计的。编辑器需要整份文本（CodeMirror 要建全文的状态），
 * 所以大文件走这条路：**追加式分页**，只保留读过的部分。
 *
 * ## 追加式分页的三个坑（参考实现踩过）
 *
 * ### ① 游标必须放 ref，不能放 state
 *
 * 参考实现早期把"下一页从第几行开始"放在 state 里，结果是**无限重新拉取**：
 * 拉完 → setState → 触发 effect → 又拉一次 → …。根因是"游标"是**过程量**，
 * 不是渲染输入。这里 `cursor` 是 `useRef`，`loadMore()` 是纯命令式函数，
 * 没有任何 effect 依赖它。
 *
 * ### ② 只在"快要见底"时才自动拉
 *
 * `IntersectionObserver` 观察底部哨兵。哨兵在视口里 → 拉一页。拉完页面变长，
 * 哨兵被推下去 → 停止。这是自限的。
 *
 * ### ③ 自动拉有上限，超了必须用户点
 *
 * 一个 500 MiB 的日志文件如果一路自动拉，DOM 会先炸。所以累计超过
 * {@link AUTO_LIMIT} 之后**停止自动拉**，只留一个"加载更多"按钮 ——
 * 把"要不要继续"交给用户，而不是替他把标签页卡死。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { FilesCaps } from '../../contract.js'
import { readTextPage } from '../api.js'
import { t } from '../locale/index.js'
import type { FileTarget } from '../tabs/store.js'
import { describe } from './document.js'

/** 自动加载的累计上限（超过后只手动加载）。 */
const AUTO_LIMIT = 1024 * 1024

/** 一页多少行（宿主默认上限）。 */
const PAGE_LINES = 5000

/** 分页预览的 props。 */
export interface PagedPreviewProps {
  /** 目标。 */
  readonly target: FileTarget
  /** 生效配置。 */
  readonly caps: FilesCaps
}

/**
 * 渲染一个分页文本预览。
 *
 * @param props - 见 {@link PagedPreviewProps}。
 * @returns 预览。
 */
export function PagedPreview({ target, caps }: PagedPreviewProps): ReactNode {
  const [text, setText] = useState('')
  const [eof, setEof] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  /**
   * ⚠️ 游标是过程量，必须放 ref（放 state 会无限拉取）。
   *
   * 初值是 **1**：`read` 的 `offset` 是**行号，从 1 开始**，从 0 开始会被宿主
   * 回 `gateway/bad-request: offset must be a safe integer of at least 1`。
   */
  const cursor = useRef(1)
  /** 防止并发拉同一页。 */
  const busy = useRef(false)
  /** 底部哨兵。 */
  const sentinel = useRef<HTMLDivElement | null>(null)

  /** 换文件时重置。 */
  useEffect(() => {
    cursor.current = 1
    busy.current = false
    setText('')
    setEof(false)
    setError(undefined)
    setLoading(false)
  }, [target.sessionId, target.path, target.seq])

  const loadMore = useCallback(() => {
    if (busy.current) return
    busy.current = true
    setLoading(true)
    const offset = cursor.current
    void readTextPage(target.sessionId, target.path, offset, PAGE_LINES)
      .then((page) => {
        cursor.current = offset + page.lines
        setText((previous) => previous + page.text)
        setEof(page.eof)
        setError(undefined)
      })
      .catch((cause: unknown) => {
        setError(describe(cause))
      })
      .finally(() => {
        busy.current = false
        setLoading(false)
      })
  }, [target.sessionId, target.path])

  // 第一页：进组件就拉。
  useEffect(() => {
    if (cursor.current !== 1) return
    loadMore()
    // 只在换文件时跑一次（上面那个 effect 已经把 cursor 归零了）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.sessionId, target.path, target.seq])

  // 自动加载：哨兵可见且还没到底、且没超过自动上限。
  useEffect(() => {
    const node = sentinel.current
    if (node === null || eof) return
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        if (text.length > AUTO_LIMIT) return
        loadMore()
      }
    })
    observer.observe(node)
    return () => {
      observer.disconnect()
    }
  }, [eof, loadMore, text.length])

  const lines = text === '' ? 0 : text.split('\n').length

  return (
    <div className="dsh-files-paged">
      <div className="dsh-files-paged-body">
        <pre className="dsh-files-paged-text">{text}</pre>
        <div className="dsh-files-paged-sentinel" ref={sentinel} />
      </div>
      <div className="dsh-files-paged-foot">
        <span className="dsh-files-muted">
          {t('preview.paged')} · {t('preview.pages', { count: lines })} ·{' '}
          {formatBytes(text.length)}
          {eof ? ` · ${t('preview.eof')}` : ''}
        </span>
        {error !== undefined ? <span className="dsh-files-error">{error}</span> : null}
        {!eof && text.length > AUTO_LIMIT ? (
          <button type="button" className="dsh-files-btn" onClick={loadMore} disabled={loading}>
            {loading ? t('preview.loading') : t('preview.loadMore')}
          </button>
        ) : null}
        {!eof && caps.pageBytes > 0 ? (
          <span className="dsh-files-muted">
            {t('preview.pageSize', { size: `${String(Math.round(caps.pageBytes / 1024))} KiB` })}
          </span>
        ) : null}
      </div>
    </div>
  )
}

/**
 * 人读的字节数。
 *
 * @param bytes - 字节数。
 * @returns 例如 `1.2 MiB`。
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`
}
