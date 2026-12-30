/**
 * 跨域设置搜索（纯函数，不碰 DOM）。
 *
 * 搜索只覆盖可配置的 `settings` 节（整节只读的 `diagnostics` 不混进设置结果）：
 * 域/节的标题、说明、关键词，以及
 * 每行的标题、说明、关键词、当前值和 enum 候选项文案。多个词按「全部命中」
 * 处理（AND），和 VS Code 设置搜索的直觉一致：输入「java path」时，命中需要
 * 同时包含两个词。
 *
 * 返回按「域 → 节」分组的命中列表：命中行时列行；只有当节本身（或所属域）
 * 命中、且没有任何行命中时，才给一条节级结果，避免把「Java」搜索变成每个
 * 域内行都重复出现一次。
 */
import type {
  IdeConfigDomainGroup,
  IdeConfigDomainView,
  IdeConfigGroupView,
  IdeConfigRowView,
  IdeConfigView,
} from '@zhangzhian/dsh-ide-shared/ide-config'

/** 命中的一条搜索结果。 */
export interface IdeConfigSearchHit {
  readonly domainId: string
  readonly domainLabel: string
  readonly domainGroup: IdeConfigDomainGroup
  readonly sectionId: string
  readonly sectionLabel: string
  /** 命中行时的行 key；节级结果省略。 */
  readonly rowKey?: string
  readonly label: string
  readonly hint?: string
  readonly kind: 'row' | 'section'
}

/** 同一域内同一节的命中。 */
export interface IdeConfigSearchGroup {
  readonly domainId: string
  readonly domainLabel: string
  readonly domainGroup: IdeConfigDomainGroup
  readonly sectionId: string
  readonly sectionLabel: string
  readonly hits: readonly IdeConfigSearchHit[]
}

/** 一次搜索的结果。 */
export interface IdeConfigSearchResult {
  readonly total: number
  readonly groups: readonly IdeConfigSearchGroup[]
}

/** 文案高亮片段。 */
export interface IdeConfigTextSegment {
  readonly text: string
  readonly match: boolean
}

/** 把查询拆成去重、按长度倒序的词，长词优先参与高亮。 */
function termsOf(query: string): readonly string[] {
  const unique = new Set(
    query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0),
  )
  return [...unique].sort((left, right) => right.length - left.length)
}

/** 文本是否包含所有查询词（空查询返回 true）。 */
function matchesText(text: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const haystack = text.toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

/** 一行的全部可搜索文本。 */
function searchableOfRow(row: IdeConfigRowView): string {
  const value = row.value === undefined ? '' : String(row.value)
  return [
    row.key,
    row.label,
    row.hint ?? '',
    ...row.keywords,
    value,
    ...row.options.map((option) => option.label),
  ].join('\n')
}

/** 一个节（含所属域）的全部可搜索文本。 */
function searchableOfSection(domain: IdeConfigDomainView, section: IdeConfigGroupView): string {
  return [
    domain.id,
    domain.label,
    domain.description ?? '',
    section.id,
    section.label,
    section.description ?? '',
    ...section.keywords,
  ].join('\n')
}

/**
 * 搜索投影后的设置视图。
 *
 * @param view - 页面当前投影好的域/节/行。
 * @param query - 搜索框原始文本。
 * @returns 分组结果；空查询（或仅空白）返回零结果。
 */
export function searchIdeConfig(view: IdeConfigView, query: string): IdeConfigSearchResult {
  const terms = termsOf(query)
  if (terms.length === 0) return { total: 0, groups: [] }

  const groups: IdeConfigSearchGroup[] = []
  let total = 0

  for (const domain of view.domains) {
    for (const section of domain.sections) {
      if (section.surface !== 'settings') continue
      const rowHits: IdeConfigSearchHit[] = section.rows
        .filter((row) => matchesText(searchableOfRow(row), terms))
        .map((row) => ({
          domainId: domain.id,
          domainLabel: domain.label,
          domainGroup: domain.group,
          sectionId: section.id,
          sectionLabel: section.label,
          rowKey: row.key,
          label: row.label,
          ...(row.hint === undefined ? {} : { hint: row.hint }),
          kind: 'row' as const,
        }))

      const sectionMatches = matchesText(searchableOfSection(domain, section), terms)
      const hits = rowHits.length > 0
        ? rowHits
        : sectionMatches
          ? [{
              domainId: domain.id,
              domainLabel: domain.label,
              domainGroup: domain.group,
              sectionId: section.id,
              sectionLabel: section.label,
              label: section.label,
              ...(section.description === undefined ? {} : { hint: section.description }),
              kind: 'section' as const,
            }]
          : []

      if (hits.length === 0) continue
      total += hits.length
      groups.push({
        domainId: domain.id,
        domainLabel: domain.label,
        domainGroup: domain.group,
        sectionId: section.id,
        sectionLabel: section.label,
        hits,
      })
    }
  }

  return { total, groups }
}

/** 转义一段字面量，供高亮用的正则使用。 */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 把文本按查询词切成高亮片段（大小写不敏感；多个词取并集）。
 *
 * @param text - 要显示的文本。
 * @param query - 原始搜索词。
 * @returns 按出现顺序排列的片段；没有命中时返回单个 `match: false` 片段。
 */
export function matchSegments(text: string, query: string): readonly IdeConfigTextSegment[] {
  const terms = termsOf(query)
  if (terms.length === 0 || text.length === 0) return [{ text, match: false }]
  const pattern = new RegExp(terms.map(escapeRegExp).join('|'), 'gi')
  const segments: IdeConfigTextSegment[] = []
  let cursor = 0
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0
    if (start > cursor) segments.push({ text: text.slice(cursor, start), match: false })
    segments.push({ text: match[0], match: true })
    cursor = start + match[0].length
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), match: false })
  return segments.length === 0 ? [{ text, match: false }] : segments
}
