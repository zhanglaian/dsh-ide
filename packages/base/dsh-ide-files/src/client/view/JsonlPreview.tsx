/**
 * `.jsonl`（JSON Lines）预览 —— 一条一行，按**卡片**渲染。
 *
 * ## 为什么不能当普通文本看
 *
 * 会话日志、评测结果、事件流都是 `.jsonl`：一行一个 JSON 对象，几百到几万行。
 * 直接当文本看有两个问题：长行横向滚动到怀疑人生；而且看不出"这一行是什么"。
 *
 * 所以每条解析出来，抽几个常见字段（`type` / `role` / `timestamp` / `level`）
 * 当卡片标题，正文按 `key: value` 平铺。解析失败的行**原样显示**（不是错误）——
 * 日志文件里混着半行、非 JSON 的前言都很正常。
 *
 * 卡片数封顶（{@link MAX_CARDS}）：这是**预览**，不是数据浏览器。要看全部用源码模式。
 */
import { memo, useMemo, type ReactNode } from 'react'
import { t } from '../locale/index.js'

/** 最多渲染多少张卡片。 */
const MAX_CARDS = 500

/** 卡片标题里优先取用的字段（按顺序找第一个存在的）。 */
const TITLE_KEYS = ['type', 'role', 'event', 'name', 'level', 'kind'] as const

/** 时间戳字段名。 */
const TIME_KEYS = ['timestamp', 'time', 'ts', 'created_at', 'createdAt'] as const

/** 一张卡片。 */
interface Card {
  /** 行号（1 起，方便回源码里找）。 */
  readonly line: number
  /** 标题；抽不到就是空串。 */
  readonly title: string
  /** 时间；没有就是 undefined。 */
  readonly time: string | undefined
  /** 正文（已格式化）。 */
  readonly body: string
  /** 解析成功吗（失败的按纯文本展示）。 */
  readonly parsed: boolean
}

/** `JsonlPreview` 的 props。 */
export interface JsonlPreviewProps {
  /** 文件内容。 */
  readonly text: string
}

/**
 * 渲染 JSONL 卡片。
 *
 * @param props - 见 {@link JsonlPreviewProps}。
 * @returns 渲染结果。
 */
export function JsonlPreview({ text }: JsonlPreviewProps): ReactNode {
  const cards = useMemo(() => parseLines(text), [text])
  return (
    <div className="dsh-files-jsonl">
      {cards.length === 0 ? <p className="dsh-files-empty">{t('jsonl.empty')}</p> : null}
      {cards.map((card) => (
        <RecordCard card={card} key={card.line} />
      ))}
      {cards.length >= MAX_CARDS ? (
        <p className="dsh-files-banner is-warn">{t('jsonl.capped')}</p>
      ) : null}
    </div>
  )
}

/**
 * 一张卡片。
 *
 * ★ **必须 `memo`**：`MAX_CARDS` 是 500，父组件任何一次重渲染（比如同一个文件
 * 视图里别的东西变了）都会让 500 个子元素全部重新调和，每次还要跑一遍
 * `String(card.line)` 和两个分支。卡片是纯展示，props 只有 `card` 一个引用，
 * `memo` 的默认浅比较在这里刚好命中（`cards` 本身也被 `useMemo` 钉住了）。
 *
 * @param props - 卡片。
 * @returns 渲染结果。
 */
const RecordCard = memo(function RecordCard({ card }: { readonly card: Card }): ReactNode {
  return (
    <article className="dsh-files-jsonl-card">
      <header className="dsh-files-jsonl-head">
        <span className="dsh-files-jsonl-index">#{String(card.line)}</span>
        {card.title === '' ? null : <span className="dsh-files-jsonl-title">{card.title}</span>}
        {card.time === undefined ? null : <span className="dsh-files-muted">{card.time}</span>}
      </header>
      <pre className={card.parsed ? 'dsh-files-jsonl-body' : 'dsh-files-jsonl-body is-raw'}>{card.body}</pre>
    </article>
  )
})

/**
 * 逐行解析。
 *
 * @param text - 文件内容。
 * @returns 卡片数组（封顶 {@link MAX_CARDS}）。
 */
function parseLines(text: string): readonly Card[] {
  const cards: Card[] = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    if (cards.length >= MAX_CARDS) break
    const raw = (lines[index] ?? '').trim()
    if (raw === '') continue
    cards.push(toCard(raw, index + 1))
  }
  return cards
}

/**
 * 一行 → 一张卡片。
 *
 * @param raw - 原始行。
 * @param line - 行号。
 * @returns 卡片。
 */
function toCard(raw: string, line: number): Card {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    // ⚠️ 解析失败**不是错误**：日志里混着前言、被截断的尾行很正常。
    return { line, title: '', time: undefined, body: raw, parsed: false }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { line, title: '', time: undefined, body: JSON.stringify(value, undefined, 2), parsed: true }
  }
  const record = value as Record<string, unknown>
  return {
    line,
    title: pick(record, TITLE_KEYS),
    time: pick(record, TIME_KEYS),
    body: JSON.stringify(value, undefined, 2),
    parsed: true,
  }
}

/**
 * 从对象里取第一个命中的字段（值转成一行短字符串）。
 *
 * @param record - 对象。
 * @param keys - 候选键。
 * @returns 文本；都没有就是空串。
 */
function pick(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return value
    if (typeof value === 'number') return String(value)
  }
  return ''
}
