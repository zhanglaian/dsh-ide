/**
 * 诊断来源（providerId）分组 / 筛选纯模型（Problems 面板与测试共用）。
 *
 * v2 聚合诊断带 `providerId`（canonical `<pack>#<provider>`），旧 runs / v1 诊断
 * 没有。没有来源的诊断统一归入 {@link UNATTRIBUTED_DIAGNOSTIC_SOURCE} 分组，
 * 不伪造来源；来源筛选只按 providerId 字符串比较，不含任何语言分支。
 */
import type { EditorLanguageDiagnostic } from './editor-language.js'

/** 「无来源」分组 id（不会与 canonical providerId 冲突）。 */
export const UNATTRIBUTED_DIAGNOSTIC_SOURCE = '\u0000unattributed'

/** 来源筛选选择：`'all'` 或选中的来源 id 列表（空列表等价全部）。 */
export type DiagnosticSourceSelection = 'all' | readonly string[]

/** 一条诊断的来源 id（缺失 / 空白 providerId 归入无来源）。 */
export function diagnosticSourceOf(item: Pick<EditorLanguageDiagnostic, 'providerId'>): string {
  return typeof item.providerId === 'string' && item.providerId.trim() !== ''
    ? item.providerId
    : UNATTRIBUTED_DIAGNOSTIC_SOURCE
}

/** 来源汇总（筛选芯片用）：providerId 升序，无来源排最后。 */
export interface DiagnosticSourceSummary {
  /** 分组 id（providerId 或 {@link UNATTRIBUTED_DIAGNOSTIC_SOURCE}）。 */
  readonly id: string
  /** 有来源时的 providerId；无来源分组为 undefined。 */
  readonly providerId?: string
  /** 是否是无来源分组。 */
  readonly unattributed: boolean
  /** 该来源的诊断条数。 */
  readonly count: number
}

/**
 * 汇总一份诊断列表里出现过的来源（按 providerId 升序；无来源排最后）。
 *
 * @param diagnostics - 诊断列表（任意顺序）。
 * @returns 来源汇总列表；没有诊断时为空。
 */
export function summarizeDiagnosticSources(
  diagnostics: readonly EditorLanguageDiagnostic[],
): readonly DiagnosticSourceSummary[] {
  const counts = new Map<string, number>()
  for (const item of diagnostics) {
    const id = diagnosticSourceOf(item)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const entries: DiagnosticSourceSummary[] = []
  for (const [id, count] of counts) {
    if (id === UNATTRIBUTED_DIAGNOSTIC_SOURCE) continue
    entries.push({ id, providerId: id, unattributed: false, count })
  }
  entries.sort((left, right) => left.id.localeCompare(right.id))
  const unattributed = counts.get(UNATTRIBUTED_DIAGNOSTIC_SOURCE)
  if (unattributed !== undefined) {
    entries.push({
      id: UNATTRIBUTED_DIAGNOSTIC_SOURCE,
      unattributed: true,
      count: unattributed,
    })
  }
  return entries
}

/**
 * 按选中的来源筛选诊断（保留原顺序）。`'all'` 或空选择返回全部。
 *
 * @param diagnostics - 诊断列表。
 * @param selection - 来源选择。
 * @returns 过滤后的诊断。
 */
export function filterDiagnosticsBySources(
  diagnostics: readonly EditorLanguageDiagnostic[],
  selection: DiagnosticSourceSelection,
): readonly EditorLanguageDiagnostic[] {
  if (selection === 'all') return diagnostics
  const selected = new Set(selection)
  if (selected.size === 0) return diagnostics
  return diagnostics.filter((item) => selected.has(diagnosticSourceOf(item)))
}

/**
 * 点击一个来源芯片后的新选择：
 * - 当前是全部 → 只看这个来源；
 * - 已选 → 取消；取消到空 → 回到全部；
 * - 未选 → 加入选择。
 *
 * @param selection - 当前选择。
 * @param id - 被点击的来源 id。
 * @returns 新选择。
 */
export function toggleDiagnosticSource(
  selection: DiagnosticSourceSelection,
  id: string,
): DiagnosticSourceSelection {
  if (selection === 'all') return [id]
  if (selection.includes(id)) {
    const next = selection.filter((item) => item !== id)
    return next.length === 0 ? 'all' : next
  }
  return [...selection, id]
}

/**
 * 把选择收敛到当前仍然存在的来源：仍存在的保留（原顺序），全部消失时回到
 * `'all'`。`'all'` 保持 `'all'`。供 Problems 在来源集合变化（v1/v2 快照替换 /
 * 文件变化）后渲染前收敛，避免停在一个筛选不出任何条目的来源上。
 *
 * @param selection - 当前选择。
 * @param available - 当前存在的来源 id（`summarizeDiagnosticSources` 的 id）。
 * @returns 收敛后的选择。
 */
export function pruneDiagnosticSourceSelection(
  selection: DiagnosticSourceSelection,
  available: Iterable<string>,
): DiagnosticSourceSelection {
  if (selection === 'all') return 'all'
  const ids = available instanceof Set ? available : new Set(available)
  const retained = selection.filter((id) => ids.has(id))
  return retained.length === 0 ? 'all' : retained
}

/**
 * 某个来源芯片是否处于选中态（「全部」态下不单独高亮来源芯片）。
 *
 * @param selection - 当前选择。
 * @param id - 来源 id。
 * @returns 是否高亮。
 */
export function diagnosticSourceIsActive(
  selection: DiagnosticSourceSelection,
  id: string,
): boolean {
  return selection !== 'all' && selection.includes(id)
}
