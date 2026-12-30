/**
 * Source Map v3 的最小实现（票 14）：只做调试需要的两个方向。
 *
 * - **原始位置 → 生成位置**：浏览器里跑的是 Vite 编译后的 JS，断点在 `.vue` /
 *   `.ts` 行上。Chrome（至少 136–142 实测）**不会**按 sourcemap 的原始源码
 *   URL 解析 `Debugger.setBreakpointByUrl`（spike 结论见票 14 Comments），
 *   所以要自己解 map，把原始行映射成生成行/列，再用脚本级
 *   `Debugger.setBreakpoint` 下发。
 * - **生成位置 → 原始位置**：暂停帧 / HMR 后的栈帧要显示回 `.vue` 的行号。
 *
 * 只实现 v3 的 `mappings` / `sources` / `sourceRoot`；`names`、`sourcesContent`
 * 不参与调试。行列号在模块内一律 **0-based**（与 sourcemap / CDP 一致），
 * 后端在端口边界转 1-based。
 *
 * 解析失败（坏 VLQ、越界索引、缺 `mappings`）返回 `undefined` 而不是抛：
 * sourcemap 是目标页面给的第三方内容，坏 map 只该让映射退化，不该炸掉调试。
 */

/** 一条映射段。 */
export interface SourceMapMapping {
  readonly generatedLine: number
  readonly generatedColumn: number
  /** 未映射段（只有 generated 列）时为 undefined。 */
  readonly sourceIndex?: number | undefined
  readonly originalLine?: number | undefined
  readonly originalColumn?: number | undefined
}

/** 解析后的 sourcemap（只保留调试要的字段）。 */
export interface SourceMap {
  readonly sources: readonly string[]
  readonly sourceRoot?: string | undefined
  readonly mappings: readonly SourceMapMapping[]
}

/** 一个 0-based 位置。 */
export interface SourceMapPosition {
  readonly line: number
  readonly column: number
}

/** 生成位置 → 原始位置的结果。 */
export interface OriginalPosition extends SourceMapPosition {
  readonly sourceIndex: number
  readonly source: string
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * 解析一个 Source Map v3 对象。
 *
 * @param value - `JSON.parse` 之后的未知值（data URI / `.map` 文件的内容）。
 * @returns 解析后的 map；形状不对 / VLQ 坏掉时返回 undefined。
 */
export function parseSourceMap(value: unknown): SourceMap | undefined {
  const record = asRecord(value)
  if (record === undefined || record.version !== 3) return undefined
  if (!Array.isArray(record.sources)) return undefined
  const sources: string[] = []
  for (const source of record.sources) {
    if (typeof source !== 'string') return undefined
    sources.push(source)
  }
  const mappingsText = typeof record.mappings === 'string' ? record.mappings : undefined
  if (mappingsText === undefined) return undefined
  const mappings = decodeMappings(mappingsText)
  if (mappings === undefined) return undefined
  const sourceRoot = typeof record.sourceRoot === 'string' ? record.sourceRoot : undefined
  return {
    sources,
    ...(sourceRoot === undefined ? {} : { sourceRoot }),
    mappings,
  }
}

/**
 * 生成位置 → 原始位置（取同一生成行上、列号不超过 `column` 的最近一段）。
 *
 * @param map - `parseSourceMap` 的结果。
 * @param position - 0-based 生成行列。
 * @returns 原始位置（含 source 下标与原字符串）；该位置没有映射时 undefined。
 */
export function originalPositionFor(
  map: SourceMap,
  position: SourceMapPosition,
): OriginalPosition | undefined {
  let found: SourceMapMapping | undefined
  for (const mapping of map.mappings) {
    if (mapping.generatedLine !== position.line) continue
    if (mapping.generatedColumn > position.column) continue
    if (mapping.sourceIndex === undefined) continue
    // mappings 按生成位置递增；后面的段总是「更近」的映射。
    if (found === undefined || mapping.generatedColumn >= found.generatedColumn) found = mapping
  }
  if (found === undefined) return undefined
  const sourceIndex = found.sourceIndex
  const originalLine = found.originalLine
  const originalColumn = found.originalColumn
  if (sourceIndex === undefined || originalLine === undefined || originalColumn === undefined) {
    return undefined
  }
  const source = map.sources[sourceIndex]
  if (source === undefined) return undefined
  return { sourceIndex, source, line: originalLine, column: originalColumn }
}

/**
 * 原始位置 → 生成位置（用于下断点）。
 *
 * 取映射顺序里第一个「同一原始行、原始列 ≥ 请求列」的段：一原始行可能被
 * 编译到多处（函数声明 + 调用点），下在最早出现的生成位置即可，Chrome 会把
 * 断点校正到该位置最近的可执行代码。
 *
 * @param map - `parseSourceMap` 的结果。
 * @param sourceIndex - 目标源码在 `map.sources` 里的下标。
 * @param position - 0-based 原始行列。
 * @returns 0-based 生成行列；这一行没有映射时 undefined。
 */
export function generatedPositionFor(
  map: SourceMap,
  sourceIndex: number,
  position: SourceMapPosition,
): SourceMapPosition | undefined {
  for (const mapping of map.mappings) {
    if (mapping.sourceIndex !== sourceIndex) continue
    if (mapping.originalLine !== position.line) continue
    const originalColumn = mapping.originalColumn
    if (originalColumn === undefined || originalColumn < position.column) continue
    return { line: mapping.generatedLine, column: mapping.generatedColumn }
  }
  return undefined
}

/**
 * 解 `mappings` 字符串。
 *
 * 状态（source / original line / original column / name）跨行累计，generated
 * column 每行归零 —— 这是 v3 规范里最容易写错的地方，单测钉住。
 */
function decodeMappings(text: string): readonly SourceMapMapping[] | undefined {
  const mappings: SourceMapMapping[] = []
  let sourceIndex = 0
  let originalLine = 0
  let originalColumn = 0
  let nameIndex = 0
  const lines = text.split(';')
  for (let generatedLine = 0; generatedLine < lines.length; generatedLine += 1) {
    let generatedColumn = 0
    const segments = (lines[generatedLine] ?? '').split(',')
    for (const segment of segments) {
      if (segment === '') continue
      const fields = decodeSegment(segment)
      if (fields === undefined) return undefined
      const first = fields[0]
      if (first === undefined) return undefined
      generatedColumn += first
      if (fields.length === 1) {
        mappings.push({ generatedLine, generatedColumn })
        continue
      }
      if (fields.length !== 4 && fields.length !== 5) return undefined
      const sourceDelta = fields[1]
      const lineDelta = fields[2]
      const columnDelta = fields[3]
      if (sourceDelta === undefined || lineDelta === undefined || columnDelta === undefined) {
        return undefined
      }
      sourceIndex += sourceDelta
      originalLine += lineDelta
      originalColumn += columnDelta
      if (fields.length === 5) nameIndex += fields[4] ?? 0
      if (sourceIndex < 0 || originalLine < 0 || originalColumn < 0) return undefined
      mappings.push({
        generatedLine,
        generatedColumn,
        sourceIndex,
        originalLine,
        originalColumn,
      })
    }
  }
  return mappings
}

/** 解一段 VLQ；非法字符 / 悬空续位返回 undefined。 */
function decodeSegment(segment: string): readonly number[] | undefined {
  const values: number[] = []
  let value = 0
  let shift = 0
  for (const char of segment) {
    const digit = BASE64.indexOf(char)
    if (digit < 0) return undefined
    const continuation = (digit & 32) !== 0
    value += (digit & 31) << shift
    if (continuation) {
      shift += 5
      if (shift > 30) return undefined
      continue
    }
    const negative = (value & 1) === 1
    const magnitude = value >>> 1
    values.push(negative ? -magnitude : magnitude)
    value = 0
    shift = 0
  }
  // 最后一个字符还带续位 → 段没写完。
  if (shift !== 0) return undefined
  return values
}

/** 未知值 → 普通对象（数组 / null 返回 undefined）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
