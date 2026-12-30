/**
 * 单元格显示文本（`numFmt`）—— ExcelJS 的 `cell.text` **不套数字格式**
 * （它只给 Date 的 `toString()`，数字原样字符串化），而 `m` 是 FortuneSheet
 * 真正画出来的东西，所以这一步必须自己做。
 *
 * 官方 `model.ts` 里有一个 `formatCell()` 干同样的事；这里只覆盖"看得懂"的
 * 那部分：小数位、千分位、百分比、科学计数、货币符号、单位后缀，以及
 * `yyyy-mm-dd` / `h:mm:ss` 这类日期时间格式。
 *
 * 只做显示，不做公式重算。
 */

/** 日期时间字段。 */
type DateField = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second'

/**
 * 一个值按 `numFmt` 显示成文本。
 *
 * @param value - 原始值（Date / number / string / boolean / undefined）。
 * @param numFmt - Excel 的数字格式串。
 * @returns 显示文本。
 */
export function formatValue(value: unknown, numFmt: string | undefined): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return formatDate(value, numFmt)
  if (typeof value === 'number') return formatNumber(value, numFmt)
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return String(value)
}

/**
 * 数字格式化。
 *
 * @param value - 数值。
 * @param numFmt - 格式串。
 * @returns 文本。
 */
function formatNumber(value: number, numFmt: string | undefined): string {
  const code = numFmt ?? ''
  if (code === '' || /^general$/i.test(code)) return String(value)
  if (!Number.isFinite(value)) return String(value)
  const percent = (code.match(/%/g) ?? []).length
  const scaled = value * 100 ** percent
  const negative = scaled < 0
  const abs = Math.abs(scaled)

  if (/E[+-]/i.test(code)) {
    const decimals = decimalPlaces(code).max
    const text = abs.toExponential(Math.min(decimals, 10))
    const [mantissa, exponentText] = text.split('e')
    const exponent = Number(exponentText ?? '0')
    return `${negative ? '-' : ''}${mantissa ?? text}E${exponent < 0 ? '-' : '+'}${String(Math.abs(exponent)).padStart(2, '0')}`
  }

  const decimals = decimalPlaces(code)
  const grouping = /[0#],[0#]/.test(code)
  const body = new Intl.NumberFormat('en-US', {
    useGrouping: grouping,
    minimumFractionDigits: decimals.min,
    maximumFractionDigits: decimals.max,
  }).format(abs)
  const symbol = currencySymbol(code)
  const suffix = quotedSuffix(code)
  return `${negative ? '-' : ''}${symbol}${body}${percent > 0 ? '%' : ''}${suffix}`
}

/**
 * `.` 后面有多少位（`0` 算必填，`#` 算可选）。
 *
 * @param code - 格式串。
 * @returns 最少 / 最多小数位。
 */
function decimalPlaces(code: string): { min: number; max: number } {
  const dot = code.indexOf('.')
  if (dot === -1) return { min: 0, max: 0 }
  let min = 0
  let max = 0
  for (let index = dot + 1; index < code.length; index++) {
    const ch = code.charAt(index)
    if (ch !== '0' && ch !== '#') break
    max++
    if (ch === '0') min++
  }
  return { min, max }
}

/**
 * 格式串里的货币符号。
 *
 * @param code - 格式串。
 * @returns 符号；没有时为空串。
 */
function currencySymbol(code: string): string {
  const match = /\$|¥|€|£/.exec(code)
  return match?.[0] ?? ''
}

/**
 * 格式串里引号包着的后缀（`0.00"元"` → `元`）。
 *
 * @param code - 格式串。
 * @returns 后缀。
 */
function quotedSuffix(code: string): string {
  const match = /"([^"]*)"\s*$/.exec(code)
  return match?.[1] ?? ''
}

/**
 * 日期格式化。
 *
 * 用 UTC 取值：Excel 的序列号在解析后变成 UTC 零点的 Date，按本地时区读会把
 * 3 月 15 日读成 3 月 14 日（东八区尤甚）。
 *
 * @param date - 日期。
 * @param numFmt - 格式串。
 * @returns 文本。
 */
function formatDate(date: Date, numFmt: string | undefined): string {
  const code = numFmt ?? 'yyyy-mm-dd'
  const fields = dateFields(code)
  if (fields.size === 0) return date.toISOString().slice(0, 10)
  const datePart = buildDatePart(date, code, fields)
  const timePart = buildTimePart(date, code, fields)
  return timePart === '' ? datePart : `${datePart} ${timePart}`
}

/**
 * 格式串里出现了哪些日期字段。
 *
 * `m` 紧跟在 `h` 后面、或后面跟着 `s`，算分钟；其余算月份。
 *
 * @param code - 格式串。
 * @returns 字段集合。
 */
function dateFields(code: string): Set<DateField> {
  const fields = new Set<DateField>()
  const tokens = code.toLowerCase().match(/[ymdhs]/g) ?? []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === undefined) continue
    if (token === 'y') fields.add('year')
    if (token === 'd') fields.add('day')
    if (token === 'h') fields.add('hour')
    if (token === 's') fields.add('second')
    if (token === 'm') {
      const before = tokens[index - 1]
      const after = tokens[index + 1]
      if (before === 'h' || after === 's') fields.add('minute')
      else fields.add('month')
    }
  }
  return fields
}

/**
 * 日期部分（年 / 月 / 日，保留格式串里的分隔符）。
 *
 * @param date - 日期。
 * @param code - 格式串。
 * @param fields - 出现的字段。
 * @returns 文本。
 */
function buildDatePart(date: Date, code: string, fields: Set<DateField>): string {
  const order: DateField[] = []
  if (fields.has('year')) order.push('year')
  if (fields.has('month')) order.push('month')
  if (fields.has('day')) order.push('day')
  if (order.length === 0) return ''
  const separator = separatorOf(code) ?? '-'
  return order
    .map((field) => {
      if (field === 'year') return String(date.getUTCFullYear())
      if (field === 'month') return String(date.getUTCMonth() + 1).padStart(2, '0')
      return String(date.getUTCDate()).padStart(2, '0')
    })
    .join(separator)
}

/**
 * 时间部分（时 / 分 / 秒）。
 *
 * @param date - 日期。
 * @param code - 格式串。
 * @param fields - 出现的字段。
 * @returns 文本；没有时间字段时为空串。
 */
function buildTimePart(date: Date, code: string, fields: Set<DateField>): string {
  if (!fields.has('hour') && !fields.has('second') && !fields.has('minute')) return ''
  const twelve = /am\/pm|a\/p/i.test(code)
  const hours = date.getUTCHours()
  const hour = twelve ? (hours % 12 === 0 ? 12 : hours % 12) : hours
  const parts = [`${String(hour).padStart(2, '0')}`, `${String(date.getUTCMinutes()).padStart(2, '0')}`]
  if (fields.has('second')) parts.push(`${String(date.getUTCSeconds()).padStart(2, '0')}`)
  const suffix = twelve ? (hours < 12 ? ' AM' : ' PM') : ''
  return `${parts.join(':')}${suffix}`
}

/**
 * 日期格式里用的分隔符（`yyyy-mm-dd` → `-`，`m/d/yyyy` → `/`）。
 *
 * @param code - 格式串。
 * @returns 分隔符；认不出时 `undefined`。
 */
function separatorOf(code: string): string | undefined {
  const match = /[ymd][^ymdhs]+[ymd]/i.exec(code)
  const separator = match?.[0].replace(/[ymd]/gi, '').trim()
  return separator === undefined || separator === '' ? undefined : separator
}
