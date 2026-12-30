/**
 * 本地历史弹窗的纯函数：行级差异、时间/字节格式化、错误文案映射。
 *
 * 不依赖文件名 / 扩展名，也不依赖任何语言服务 —— 所有语言共享同一套历史
 * 版本、差异与恢复流程。文案全部走 `t()`，可随宿主语言切换。
 */
import { FilesApiError } from '../api.js'
import { t } from '../locale/index.js'

/** 差异行的种类（`gap` 是折叠上下文时的省略标记）。 */
export type DiffRowKind = 'same' | 'added' | 'removed' | 'gap'

/** 差异里的一行。 */
export interface DiffRow {
  readonly kind: DiffRowKind
  readonly text: string
  /** 历史版本侧行号（1 基；新增行 / 省略行没有）。 */
  readonly oldLine: number | undefined
  /** 当前文本侧行号（1 基；删除行 / 省略行没有）。 */
  readonly newLine: number | undefined
}

/** 一次行级差异的结果。 */
export interface LineDiff {
  /** 展示用行（带上下文与省略标记，最多 `maxRows` 行）。 */
  readonly rows: readonly DiffRow[]
  /** 当前文本相对历史版本新增的行数（按完整差异计数）。 */
  readonly added: number
  /** 历史版本相对当前文本删除的行数（按完整差异计数）。 */
  readonly removed: number
  /** 是否因 `maxRows` 截断了展示行。 */
  readonly truncated: boolean
  /** 截断前的展示行总数。 */
  readonly totalRows: number
}

/** 行级 LCS 动态规划的格子上限（超过则退化为整段删除 + 整段新增）。 */
const MAX_LCS_CELLS = 1_000_000

/** 默认上下文行数。 */
export const DIFF_CONTEXT_LINES = 3

/** 默认最多展示多少行。 */
export const DIFF_MAX_ROWS = 2000

/** 把文本切成行（忽略末尾换行；统一 CRLF）。 */
function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

interface DiffOp {
  readonly kind: 'same' | 'added' | 'removed'
  readonly text: string
  readonly oldLine: number | undefined
  readonly newLine: number | undefined
}

/** 计算完整编辑操作序列（行级 LCS；超大改动退化为整段替换）。 */
function editOps(before: readonly string[], after: readonly string[]): DiffOp[] {
  let prefix = 0
  const minLength = Math.min(before.length, after.length)
  while (prefix < minLength && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const left = before.slice(prefix, before.length - suffix)
  const right = after.slice(prefix, after.length - suffix)
  const ops: DiffOp[] = []
  for (let index = 0; index < prefix; index += 1) {
    ops.push({
      kind: 'same',
      text: before[index] ?? '',
      oldLine: index + 1,
      newLine: index + 1,
    })
  }
  const n = left.length
  const m = right.length
  if (n > 0 || m > 0) {
    if (n > 0 && m > 0 && n * m <= MAX_LCS_CELLS) {
      const width = m + 1
      const table = new Int32Array((n + 1) * width)
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          table[i * width + j] =
            left[i] === right[j]
              ? (table[(i + 1) * width + j + 1] ?? 0) + 1
              : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0)
        }
      }
      let i = 0
      let j = 0
      while (i < n && j < m) {
        if (left[i] === right[j]) {
          ops.push({
            kind: 'same',
            text: left[i] ?? '',
            oldLine: prefix + i + 1,
            newLine: prefix + j + 1,
          })
          i += 1
          j += 1
        } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
          ops.push({
            kind: 'removed',
            text: left[i] ?? '',
            oldLine: prefix + i + 1,
            newLine: undefined,
          })
          i += 1
        } else {
          ops.push({
            kind: 'added',
            text: right[j] ?? '',
            oldLine: undefined,
            newLine: prefix + j + 1,
          })
          j += 1
        }
      }
      while (i < n) {
        ops.push({
          kind: 'removed',
          text: left[i] ?? '',
          oldLine: prefix + i + 1,
          newLine: undefined,
        })
        i += 1
      }
      while (j < m) {
        ops.push({
          kind: 'added',
          text: right[j] ?? '',
          oldLine: undefined,
          newLine: prefix + j + 1,
        })
        j += 1
      }
    } else {
      for (let i = 0; i < n; i += 1) {
        ops.push({
          kind: 'removed',
          text: left[i] ?? '',
          oldLine: prefix + i + 1,
          newLine: undefined,
        })
      }
      for (let j = 0; j < m; j += 1) {
        ops.push({
          kind: 'added',
          text: right[j] ?? '',
          oldLine: undefined,
          newLine: prefix + j + 1,
        })
      }
    }
  }
  for (let index = 0; index < suffix; index += 1) {
    const oldIndex = before.length - suffix + index
    const newIndex = after.length - suffix + index
    ops.push({
      kind: 'same',
      text: before[oldIndex] ?? '',
      oldLine: oldIndex + 1,
      newLine: newIndex + 1,
    })
  }
  return ops
}

/**
 * 计算历史版本（before）与当前文本（after）的行级差异。
 *
 * `added` = 当前文本多出来的行；`removed` = 历史版本有、当前没有的行。
 * 仅展示有变化的段落及上下各 `context` 行（默认 3），段落之间用 `gap` 行
 * 表示省略；展示行最多 `maxRows` 行（默认 2000），超出时置 `truncated`。
 *
 * @param before - 历史快照正文。
 * @param after - 当前编辑器文本。
 * @param options - `context` 上下文行数；`maxRows` 最大展示行数。
 * @returns 差异结果。
 */
export function computeLineDiff(
  before: string,
  after: string,
  options: { readonly context?: number; readonly maxRows?: number } = {},
): LineDiff {
  const ops = editOps(splitLines(before), splitLines(after))
  let added = 0
  let removed = 0
  for (const op of ops) {
    if (op.kind === 'added') added += 1
    else if (op.kind === 'removed') removed += 1
  }
  if (added === 0 && removed === 0) {
    return { rows: [], added: 0, removed: 0, truncated: false, totalRows: 0 }
  }
  const context = options.context ?? DIFF_CONTEXT_LINES
  const keep = new Array<boolean>(ops.length).fill(context < 0)
  if (context >= 0) {
    for (let index = 0; index < ops.length; index += 1) {
      if (ops[index]?.kind === 'same') continue
      const start = Math.max(0, index - context)
      const end = Math.min(ops.length - 1, index + context)
      for (let cursor = start; cursor <= end; cursor += 1) keep[cursor] = true
    }
  }
  const rows: DiffRow[] = []
  let previousKept = -2
  for (let index = 0; index < ops.length; index += 1) {
    if (keep[index] !== true) continue
    if (context >= 0 && previousKept >= 0 && index > previousKept + 1) {
      rows.push({ kind: 'gap', text: '…', oldLine: undefined, newLine: undefined })
    }
    const op = ops[index]
    if (op !== undefined) {
      rows.push({ kind: op.kind, text: op.text, oldLine: op.oldLine, newLine: op.newLine })
    }
    previousKept = index
  }
  const totalRows = rows.length
  const maxRows = options.maxRows ?? DIFF_MAX_ROWS
  const truncated = maxRows >= 0 && rows.length > maxRows
  return {
    rows: truncated ? rows.slice(0, maxRows) : rows,
    added,
    removed,
    truncated,
    totalRows,
  }
}

/**
 * 格式化历史时间（本地时区；非法时间回落原串）。
 *
 * @param recordedAt - ISO 时间串。
 * @param locale - 可选区域设置（测试可固定）。
 * @param timeZone - 可选时区（测试可固定）。
 * @returns 可读时间。
 */
export function formatHistoryTime(recordedAt: string, locale?: string, timeZone?: string): string {
  const date = new Date(recordedAt)
  if (Number.isNaN(date.getTime())) return recordedAt
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    ...(timeZone === undefined ? {} : { timeZone }),
  }
  try {
    return new Intl.DateTimeFormat(locale, options).format(date)
  } catch {
    return recordedAt
  }
}

/**
 * 历史条目摘要里的体积文本（与预览页的字节格式一致）。
 *
 * @param bytes - 字节数。
 * @returns 可读体积。
 */
export function formatHistoryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GiB`
}

/** 历史条目的原因文案。 */
export function historyReasonLabel(reason: 'save' | 'before-restore'): string {
  return reason === 'before-restore'
    ? t('history.entry.reason.restore')
    : t('history.entry.reason.save')
}

/** 已知历史错误码 → 本地化的一句话；不是本地历史已知错误时为 `undefined`。 */
function knownHistoryError(error: unknown): string | undefined {
  if (!(error instanceof FilesApiError)) return undefined
  if (error.code === 'devtools-files/history-not-found') return t('history.error.expired')
  if (error.code === 'devtools-files/history-corrupt') return t('history.error.corrupt')
  if (
    error.code === 'devtools-files/not-mounted' ||
    error.code === 'devtools-files/no-read-service'
  ) {
    return t('history.error.unavailable')
  }
  return undefined
}

/** 原始错误详情（用于拼进本地化模板）。 */
function rawHistoryMessage(error: unknown): string {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  return String(error)
}

/**
 * 列表 / 快照读取失败的用户可读消息。
 *
 * @param error - 抛出物。
 * @returns 可直接显示的一句话。
 */
export function historyLoadError(error: unknown): string {
  const known = knownHistoryError(error)
  if (known !== undefined) return known
  return t('history.error.load', { reason: rawHistoryMessage(error) })
}

/**
 * 恢复失败的用户可读消息。
 *
 * @param error - 抛出物。
 * @returns 可直接显示的一句话。
 */
export function historyRestoreError(error: unknown): string {
  const known = knownHistoryError(error)
  if (known !== undefined) return known
  return t('history.error.restore', { reason: rawHistoryMessage(error) })
}
