/**
 * `.xlsx` / `.xlsm` → FortuneSheet 的工作表数据（**官方同款栈**）。
 *
 * ## 为什么是 ExcelJS + FortuneSheet
 *
 * 官方 `@deepseek-ai/dsh-client-ui-sidebar-documentpreview` 的两块底座就是
 * 这两样：**ExcelJS** 浏览器端解析工作簿，**FortuneSheet** 渲染格子（选区、
 * 公式栏、工作表标签、冻结都是它自带的）。它们没有把组件导出成公共 API
 * （包里只有 `apply`），模块系统也只允许"包内相对 chunk"，所以没法直接 import
 * 官方的 `ExcelBody`；但可以装**同版本**的同一套库，把数据喂给同一个组件。
 *
 * 于是后续官方升级 Excel 预览时，我们跟着升这两个依赖即可；需要改的是这张
 * 映射表（ExcelJS 的单元格模型 → FortuneSheet 的 `Sheet`），而不是重写解析器
 * 或自己画网格。
 *
 * ## 映射到哪些字段
 *
 * 只映射"看"需要的：值、显示文本（`m`，直接用 ExcelJS 按 `numFmt` 算好的
 * `cell.text`）、字体、填充、对齐、数字格式、合并、列宽行高、冻结、边框。
 * 不映射：图表、图片、条件格式、数据透视表（官方也会提示"未展示"）。
 *
 * ## 上限
 *
 * 官方默认是 16 MiB / 25 万格 / 15 秒；这里给 16 MiB / 10 万格（超过就不渲染，
 * 免得把页面拖死）。`MAX_SHEET_CELLS` 是**所有工作表合计**的已用格。
 */
import type { Cell as ExcelCell, Fill as ExcelFill, Workbook, Worksheet } from 'exceljs'
import type { Cell as FortuneCell, CellWithRowAndCol, Sheet } from '@fortune-sheet/core'
import { formatValue } from './format.js'

/**
 * 我们真正会读的颜色字段。
 *
 * ExcelJS 的 `Color` 在 `font.color` / `fill.fgColor` 位置上都是
 * `Partial<Color>`，所以这里只声明实际用到的 `argb`，免得被它那套必填字段绑住。
 */
interface ColorLike {
  readonly argb?: string
}

/** 边框的一条边（ExcelJS 的 `Partial<Border>` 结构）。 */
interface BorderSideLike {
  readonly style?: string
  readonly color?: ColorLike
}

/** 能进预览的最大文件字节数（和官方 `excel.maxBytes` 默认值一致）。 */
export const MAX_SHEET_BYTES = 16 * 1024 * 1024

/** 所有工作表合计最多映射多少格。 */
export const MAX_SHEET_CELLS = 100_000

/** 单个工作表最多多少行 / 列。 */
export const MAX_SHEET_ROWS = 5000

/** 单个工作表最多多少列。 */
export const MAX_SHEET_COLS = 200

/** 转换结果。 */
export interface SheetConversion {
  /** FortuneSheet 的 `Workbook data`。 */
  readonly sheets: Sheet[]
  /** 有没有因为上限截断。 */
  readonly truncated: boolean
}

/** 默认行高（px，和 Excel 的 15pt 对齐）。 */
const DEFAULT_ROW_HEIGHT = 20

/** 默认列宽（px）。 */
const DEFAULT_COL_WIDTH = 80

/** FortuneSheet 的水平对齐：0 居中 / 1 左 / 2 右。 */
const HORIZONTAL: Record<string, number> = {
  center: 0,
  centerContinuous: 0,
  left: 1,
  justify: 1,
  distributed: 1,
  right: 2,
  fill: 1,
}

/** FortuneSheet 的垂直对齐：0 居中 / 1 上 / 2 下。 */
const VERTICAL: Record<string, number> = {
  middle: 0,
  top: 1,
  bottom: 2,
}

/** ExcelJS 边框样式名 → FortuneSheet 线型编号。 */
const BORDER_STYLE: Record<string, number> = {
  hair: 2,
  thin: 1,
  dotted: 3,
  dashed: 4,
  dashDot: 5,
  dashDotDot: 6,
  double: 7,
  medium: 8,
  mediumDashed: 9,
  mediumDashDot: 10,
  mediumDashDotDot: 11,
  slantDashDot: 12,
  thick: 13,
}

/**
 * 把 ExcelJS 工作簿映射成 FortuneSheet 数据。
 *
 * @param workbook - 已用 `workbook.xlsx.load()` 解析好的工作簿。
 * @returns 工作表数据与截断标记。
 */
export function convertWorkbook(workbook: Workbook): SheetConversion {
  let budget = MAX_SHEET_CELLS
  let truncated = false
  const sheets: Sheet[] = []
  workbook.worksheets.forEach((worksheet, index) => {
    const converted = convertWorksheet(worksheet, index, budget)
    budget -= converted.cells
    if (converted.truncated) truncated = true
    sheets.push(converted.sheet)
  })
  return { sheets, truncated }
}

/**
 * 映射一个工作表。
 *
 * @param worksheet - ExcelJS 工作表。
 * @param index - 工作表下标（顺序与默认激活页）。
 * @param budget - 还能用多少格。
 * @returns 工作表数据、用掉的格数、是否截断。
 */
function convertWorksheet(
  worksheet: Worksheet,
  index: number,
  budget: number,
): { sheet: Sheet; cells: number; truncated: boolean } {
  const rowCount = Math.min(worksheet.rowCount, MAX_SHEET_ROWS)
  const columnCount = Math.min(worksheet.columnCount, MAX_SHEET_COLS)
  const merges = new Map<string, { r: number; c: number; rs: number; cs: number }>()
  const covered = new Set<string>()
  const config: NonNullable<Sheet['config']> = {}
  const celldata: CellWithRowAndCol[] = []
  const borderInfo: unknown[] = []
  let cells = 0
  let truncated = worksheet.rowCount > MAX_SHEET_ROWS || worksheet.columnCount > MAX_SHEET_COLS

  // 合并先建索引：被盖住的格子要么没有值，要么只有样式，不该再单独画一次。
  for (const reference of worksheet.model.merges ?? []) {
    const range = parseRange(reference)
    if (range === undefined) continue
    if (range.startRow >= MAX_SHEET_ROWS || range.startCol >= MAX_SHEET_COLS) {
      truncated = true
      continue
    }
    const rs = range.endRow - range.startRow + 1
    const cs = range.endCol - range.startCol + 1
    merges.set(`${String(range.startRow)}_${String(range.startCol)}`, {
      r: range.startRow,
      c: range.startCol,
      rs,
      cs,
    })
    for (let row = range.startRow; row <= range.endRow; row++) {
      for (let col = range.startCol; col <= range.endCol; col++) {
        if (row === range.startRow && col === range.startCol) continue
        covered.add(`${String(row)}_${String(col)}`)
      }
    }
  }
  config.merge = Object.fromEntries(merges)

  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const row = worksheet.getRow(rowIndex + 1)
    const height = row.height
    if (typeof height === 'number' && height > 0 && height !== 15) {
      config.rowlen ??= {}
      config.rowlen[String(rowIndex)] = Math.max(16, Math.round((height * 4) / 3))
    }
    for (let colIndex = 0; colIndex < columnCount; colIndex++) {
      const key = `${String(rowIndex)}_${String(colIndex)}`
      if (covered.has(key)) continue
      const cell = row.getCell(colIndex + 1)
      const merge = merges.get(key)
      const converted = convertCell(cell, rowIndex, colIndex, merge)
      if (converted === undefined) continue
      if (cells >= budget) {
        truncated = true
        break
      }
      celldata.push({ r: rowIndex, c: colIndex, v: converted })
      cells++
      const border = borderEntry(cell.border, rowIndex, colIndex)
      if (border !== undefined) borderInfo.push(border)
    }
    if (cells >= budget) {
      truncated = true
      break
    }
  }
  if (borderInfo.length > 0) config.borderInfo = borderInfo

  for (let colIndex = 0; colIndex < columnCount; colIndex++) {
    const width = worksheet.getColumn(colIndex + 1).width
    if (typeof width === 'number' && width > 0 && width !== 8.43) {
      config.columnlen ??= {}
      config.columnlen[String(colIndex)] = Math.max(24, Math.min(640, Math.round(width * 7 + 5)))
    }
  }

  const frozen = frozenOf(worksheet)
  const tabColor = colorHex(worksheet.properties?.tabColor)
  const sheet: Sheet = {
    name: worksheet.name,
    id: `sheet-${String(index)}`,
    order: index,
    status: index === 0 ? 1 : 0,
    row: Math.max(rowCount, 1),
    column: Math.max(columnCount, 1),
    defaultRowHeight: DEFAULT_ROW_HEIGHT,
    defaultColWidth: DEFAULT_COL_WIDTH,
    celldata,
    config,
    showGridLines: true,
    luckysheet_select_save: [{ row: [0, 0], column: [0, 0] }],
  }
  if (tabColor !== undefined) sheet.color = tabColor
  if (frozen !== undefined) sheet.frozen = frozen
  return { sheet, cells, truncated }
}

/**
 * 映射一个单元格。
 *
 * @param cell - ExcelJS 单元格。
 * @param row - 行（0 起算）。
 * @param col - 列（0 起算）。
 * @param merge - 以这个格子为左上角的合并区域。
 * @returns FortuneSheet 单元格；完全空白且无样式时为 `undefined`。
 */
function convertCell(
  cell: ExcelCell,
  row: number,
  col: number,
  merge: { r: number; c: number; rs: number; cs: number } | undefined,
): FortuneCell | undefined {
  const value = cell.value
  const styled = hasStyle(cell)
  if (value === null || value === undefined) {
    if (!styled && merge === undefined) return undefined
  }
  const extracted = extractValue(value)
  const text = formatValue(extracted.raw, cell.numFmt)
  const converted: FortuneCell = {
    m: text,
    ct: { fa: cell.numFmt ?? 'General', t: extracted.type },
  }
  if (extracted.v !== undefined) converted.v = extracted.v
  if (extracted.f !== undefined) converted.f = extracted.f
  if (merge !== undefined) converted.mc = { r: merge.r, c: merge.c, rs: merge.rs, cs: merge.cs }

  const font = cell.font
  if (font !== undefined) {
    if (font.bold === true) converted.bl = 1
    if (font.italic === true) converted.it = 1
    if (typeof font.size === 'number') converted.fs = font.size
    if (typeof font.name === 'string' && font.name !== '') converted.ff = font.name
    const fc = colorHex(font.color)
    if (fc !== undefined) converted.fc = fc
  }
  const bg = fillHex(cell.fill)
  if (bg !== undefined) converted.bg = bg
  const alignment = cell.alignment
  if (alignment !== undefined) {
    const ht = alignment.horizontal === undefined ? undefined : HORIZONTAL[alignment.horizontal]
    if (ht !== undefined) converted.ht = ht
    const vt = alignment.vertical === undefined ? undefined : VERTICAL[alignment.vertical]
    if (vt !== undefined) converted.vt = vt
    if (alignment.wrapText === true) converted.tb = '2'
  }
  // 纯样式格（没有值）：FortuneSheet 只认单元格对象，给一个空 m 就行。
  if (converted.v === undefined && converted.m === '') converted.m = ''
  return converted
}

/** 从 ExcelJS 值里取出 `v` / `f` / 类型，以及用于显示格式化的原始值。 */
function extractValue(value: unknown): { v?: string | number | boolean; f?: string; type: string; raw?: unknown } {
  if (value === null || value === undefined) return { type: 'g' }
  if (typeof value === 'number') return { v: value, raw: value, type: 'n' }
  if (typeof value === 'boolean') return { v: value, raw: value, type: 'b' }
  if (typeof value === 'string') return { v: value, raw: value, type: 's' }
  if (value instanceof Date) return { v: value.toISOString(), raw: value, type: 'd' }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (Array.isArray(record.richText)) {
      const text = record.richText
        .map((run) => (typeof run === 'object' && run !== null ? String((run as { text?: unknown }).text ?? '') : ''))
        .join('')
      return { v: text, raw: text, type: 's' }
    }
    const formula =
      typeof record.formula === 'string'
        ? record.formula
        : typeof record.sharedFormula === 'string'
          ? record.sharedFormula
          : undefined
    if (formula !== undefined) {
      const typed = extractValue(record.result)
      return { ...typed, f: formula }
    }
    if (typeof record.error === 'string') return { v: record.error, raw: record.error, type: 'e' }
    if (typeof record.text === 'string') return { v: record.text, raw: record.text, type: 's' }
    if (typeof record.hyperlink === 'string') {
      const text = String(record.text ?? record.hyperlink)
      return { v: text, raw: text, type: 's' }
    }
  }
  return { type: 's' }
}

/**
 * 这个格子有需要显示的样式吗。
 *
 * @param cell - 单元格。
 * @returns 有字体 / 填充 / 边框 / 对齐之一时为 `true`。
 */
function hasStyle(cell: ExcelCell): boolean {
  if (cell.fill !== undefined && fillHex(cell.fill) !== undefined) return true
  if (cell.font !== undefined && (cell.font.bold === true || colorHex(cell.font.color) !== undefined)) return true
  if (cell.border !== undefined && borderEntry(cell.border, 0, 0) !== undefined) return true
  if (cell.alignment !== undefined) return true
  return false
}

/**
 * ExcelJS 颜色 → `#RRGGBB`。
 *
 * `argb` 形如 `FF1F3B57`（前两位是 alpha）；主题色 / 索引色没有实际
 * RGB，只能放弃（返回 `undefined` 而不是猜一个）。
 *
 * @param color - ExcelJS 颜色。
 * @returns 颜色；认不出时 `undefined`。
 */
function colorHex(color: ColorLike | undefined): string | undefined {
  if (color === undefined) return undefined
  const argb = color.argb
  if (typeof argb === 'string' && /^[0-9a-fA-F]{6,8}$/.test(argb)) return `#${argb.slice(-6).toUpperCase()}`
  return undefined
}

/**
 * 填充 → 背景色。
 *
 * @param fill - ExcelJS 填充。
 * @returns 颜色；不是纯色填充时为 `undefined`。
 */
function fillHex(fill: ExcelFill | undefined): string | undefined {
  if (fill === undefined || fill.type !== 'pattern') return undefined
  if (fill.pattern !== 'solid') return undefined
  return colorHex(fill.fgColor)
}

/**
 * 边框 → FortuneSheet 的 `borderInfo` 一项。
 *
 * @param border - ExcelJS 边框。
 * @param row - 行（0 起算）。
 * @param col - 列（0 起算）。
 * @returns 边框项；四边都没有时为 `undefined`。
 */
function borderEntry(border: unknown, row: number, col: number): unknown | undefined {
  if (border === null || typeof border !== 'object') return undefined
  const sides = border as Record<string, BorderSideLike | undefined>
  const value: Record<string, unknown> = { row_index: row, col_index: col }
  let any = false
  for (const side of ['left', 'right', 'top', 'bottom'] as const) {
    const style = sides[side]
    const code = style?.style === undefined ? undefined : BORDER_STYLE[style.style]
    if (code === undefined) continue
    any = true
    value[side === 'left' ? 'l' : side === 'right' ? 'r' : side === 'top' ? 't' : 'b'] = {
      style: code,
      color: colorHex(style?.color) ?? '#000000',
    }
  }
  return any ? { rangeType: 'cell', value } : undefined
}

/**
 * 冻结窗格 → FortuneSheet 的 `frozen`。
 *
 * @param worksheet - 工作表。
 * @returns 冻结配置；没冻结时为 `undefined`。
 */
function frozenOf(worksheet: Worksheet): Sheet['frozen'] | undefined {
  // ExcelJS 把冻结视图放在联合类型里，`xSplit` / `ySplit` 只在冻结那一支上；
  // 用结构断言取，避免为它的类型分支写一大段 narrowing。
  const views = Array.isArray(worksheet.views) ? worksheet.views : []
  const view = views.find((item) => item.state === 'frozen') as
    | { readonly xSplit?: number; readonly ySplit?: number }
    | undefined
  if (view === undefined) return undefined
  const ySplit = typeof view.ySplit === 'number' ? Math.max(0, view.ySplit) : 0
  const xSplit = typeof view.xSplit === 'number' ? Math.max(0, view.xSplit) : 0
  if (ySplit > 0 && xSplit > 0) {
    return { type: 'rangeBoth', range: { row_focus: ySplit - 1, column_focus: xSplit - 1 } }
  }
  if (ySplit > 0) return { type: 'rangeRow', range: { row_focus: ySplit - 1, column_focus: 0 } }
  if (xSplit > 0) return { type: 'rangeColumn', range: { row_focus: 0, column_focus: xSplit - 1 } }
  return undefined
}

/**
 * `A1:E12` → 起止行列（0 起算）。
 *
 * @param reference - 区域引用。
 * @returns 区域；认不出时为 `undefined`。
 */
function parseRange(reference: string): { startRow: number; startCol: number; endRow: number; endCol: number } | undefined {
  const parts = reference.split(':')
  const first = parseCell(parts[0])
  if (first === undefined) return undefined
  const second = parts.length > 1 ? parseCell(parts[1]) : first
  if (second === undefined) return undefined
  return {
    startRow: Math.min(first.row, second.row),
    startCol: Math.min(first.col, second.col),
    endRow: Math.max(first.row, second.row),
    endCol: Math.max(first.col, second.col),
  }
}

/**
 * `B12` → `{ row: 11, col: 1 }`。
 *
 * @param reference - 单元格引用。
 * @returns 行列；认不出时为 `undefined`。
 */
function parseCell(reference: string | undefined): { row: number; col: number } | undefined {
  if (reference === undefined) return undefined
  const match = /^([A-Za-z]+)(\d+)$/.exec(reference.trim())
  if (match === null) return undefined
  const letters = (match[1] ?? '').toUpperCase()
  const row = Number(match[2])
  if (!Number.isInteger(row) || row < 1) return undefined
  let col = 0
  for (const letter of letters) col = col * 26 + (letter.charCodeAt(0) - 64)
  return { row: row - 1, col: Math.max(0, col - 1) }
}
