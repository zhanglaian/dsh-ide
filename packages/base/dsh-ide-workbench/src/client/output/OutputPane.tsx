/**
 * 输出页签：插件自己的运行轨迹。
 *
 * 不是会话日志（那是宿主的事），而是"工作台为什么没按预期工作"的唯一线索：
 * 终端服务在不在、阶段怎么迁移的、几何测量有没有降级、持久化有没有写进去。
 * 没有这个面板，用户只能去翻浏览器 console。
 *
 * 渲染侧再截一层（{@link RENDER_MAX}）：缓冲是 2000 条，但一次渲染 2000 个
 * DOM 节点在低端机上已经能感觉到。看更早的用过滤。
 */
import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { clearLog, logEntries, subscribeLog, type LogEntry } from '../log.js'
import { t } from '../locale/index.js'

/** 一次最多渲染多少条（从**最新**往回取）。 */
const RENDER_MAX = 400

/**
 * 渲染输出面板。
 *
 * @returns 渲染结果。
 */
export function OutputPane(): ReactNode {
  const entries = useSyncExternalStore(subscribeLog, logEntries, logEntries)
  const [filter, setFilter] = useState('')
  const [copied, setCopied] = useState(false)

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    const matched =
      needle === ''
        ? entries
        : entries.filter(
            (entry) => entry.text.toLowerCase().includes(needle) || entry.source.toLowerCase().includes(needle),
          )
    return matched.slice(Math.max(0, matched.length - RENDER_MAX))
  }, [entries, filter])

  return (
    <div className="dsh-wb-output">
      <div className="dsh-wb-output-bar">
        <input
          className="dsh-wb-input"
          value={filter}
          placeholder={t('output.filter')}
          onChange={(event) => {
            setFilter(event.target.value)
          }}
        />
        <span className="dsh-wb-muted">{t('output.count', { count: visible.length })}</span>
        <button
          type="button"
          className="dsh-wb-btn"
          onClick={() => {
            void (async () => {
              try {
                await navigator.clipboard.writeText(
                  visible.map((entry) => `${new Date(entry.at).toISOString()} [${entry.level}] ${entry.source}: ${entry.text}`).join('\n'),
                )
                setCopied(true)
                setTimeout(() => {
                  setCopied(false)
                }, 1500)
              } catch {
                // 剪贴板被拒（非安全上下文）：静默。
              }
            })()
          }}
        >
          {copied ? t('output.copied') : t('output.copy')}
        </button>
        <button
          type="button"
          className="dsh-wb-btn"
          onClick={() => {
            clearLog()
          }}
        >
          {t('output.clear')}
        </button>
      </div>
      {visible.length === 0 ? (
        <p className="dsh-wb-empty">{t('output.empty')}</p>
      ) : (
        <ol className="dsh-wb-output-list">
          {visible.map((entry) => (
            <OutputRow key={entry.seq} entry={entry} />
          ))}
        </ol>
      )}
    </div>
  )
}

/**
 * 一行输出。
 *
 * @param props - 条目。
 * @returns 渲染结果。
 */
function OutputRow({ entry }: { readonly entry: LogEntry }): ReactNode {
  return (
    <li className="dsh-wb-output-row" data-level={entry.level}>
      <span className="dsh-wb-output-time">{time(entry.at)}</span>
      <span className="dsh-wb-output-source">{entry.source}</span>
      <span className="dsh-wb-output-text">{entry.text}</span>
    </li>
  )
}

/**
 * 时间戳 → `HH:MM:SS.mmm`。
 *
 * @param at - 毫秒时间戳。
 * @returns 文本。
 */
function time(at: number): string {
  const date = new Date(at)
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}
