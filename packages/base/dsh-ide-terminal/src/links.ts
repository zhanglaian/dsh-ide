/**
 * 终端链接的**纯逻辑**：URL 识别、折行拼接、字符→单元格映射。
 *
 * ## 为什么单独放这里（不塞进客户端半）
 *
 * 客户端半进浏览器、只能靠 E2E 验；而这几个函数是纯字符串/坐标运算，
 * 放在 host 可编译进 `lib/`，用 `node --test` 就能把边界钉死
 * （折行、宽字符、中文标点、成对括号……）。客户端分块再 import 同一份代码
 * （tsdown 会内联进去）。
 *
 * ## 只依赖「行」的最小结构
 *
 * xterm 的 `IBufferLine` 在这里只以结构类型出现（`isWrapped` / `length` /
 * `getCell`），不 import xterm —— 于是测试可以喂假行，客户端也照常编译。
 */

import { fileLinksIn, type FileLink } from '@zhangzhian/dsh-ide-shared/path-link'

/** 一条逻辑行最多往回/往前拼多少行（防病态 scrollback 把主线程卡住）。 */
export const MAX_LOGICAL_ROWS = 256

/** `path:line[:col]` 解析器（shared 一份实现，终端与运行控制台共用；票 18）。 */
export type { FileLink } from '@zhangzhian/dsh-ide-shared/path-link'

/** 一行里的一个字符落在哪个单元格（`row`/`col` 为 0 基，`width` 为 1 或 2）。 */
export interface CellRef {
  readonly row: number
  readonly col: number
  readonly width: number
}

/** 一条逻辑行：拼好的文本 + 每个字符的单元格映射。 */
export interface LogicalLine {
  readonly text: string
  readonly cells: readonly CellRef[]
}

/** 文本里命中的一条 URL（下标是**文本下标**，不是列号）。 */
export interface UrlMatch {
  readonly url: string
  readonly start: number
  readonly end: number
}

/** 按行切开的一段链接范围（`startCol`/`endCol` 0 基，`endCol` 是最后一个被占单元格）。 */
export interface LinkSegment {
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}

/** xterm `IBufferCell` 里我们用到的两个方法。 */
export interface LineCellLike {
  getWidth(): number
  getChars(): string
}

/** xterm `IBufferLine` 里我们用到的三个成员。 */
export interface LineLike {
  readonly isWrapped: boolean
  readonly length: number
  getCell(col: number): LineCellLike | undefined
}

/**
 * URL 字符集。
 *
 * 停止符比一般实现多两类：
 * - `\u3000-\u303f`、`\u4e00-\u9fff`、`\uff00-\uffef`：中文/全角标点。终端输出
 *   常见「地址：https://x 然后紧跟中文」，不排掉就会把后半句吃进 URL。
 * - 引号/反引号/尖括号/反斜杠：shell 引号、markdown 包裹的常见形式。
 * 末尾的标点另外在 {@link trimTrailing} 里剥，因为 `)`/`。` 有时属于 URL 本身。
 */
const URL_PATTERN =
  /https?:\/\/[^\s\u0000-\u001f\u007f<>"'`\\\u2000-\u206f\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/gi

/** 一律剥掉的收尾标点（中英文都算）。 */
const TRAILING_PUNCTUATION = /[.,;:!?，。；：！？、'"'`）】》」』…]/

/** `http://a` 的长度：短于它的候选不可能是合法 URL。 */
const MIN_URL_LENGTH = 'http://a'.length

/**
 * 判断字符串是不是可打开的 http(s) 地址。
 *
 * @param text - 候选文本。
 * @returns http/https 且能被 URL 解析时为 true。
 */
export function isHttpUrl(text: string): boolean {
  try {
    const parsed = new URL(text)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** 统计子串出现次数（判断收尾的 `)` 有没有配对的 `(`）。 */
function countOf(text: string, char: string): number {
  let count = 0
  for (let index = 0; index < text.length; index++) if (text[index] === char) count++
  return count
}

/**
 * 剥掉 URL 末尾不属于它的标点。
 *
 * 两种规则：常见中英文句读一律剥；收尾的 `)`/`]`/`}` 只有在**没有配对的开括号**
 * 时才剥（`https://en.wikipedia.org/wiki/Foo_(bar)` 保持完整）。
 *
 * @param url - 正则刚匹配出来的候选。
 * @returns 剥过尾巴的候选（可能为空串）。
 */
export function trimTrailing(url: string): string {
  let candidate = url
  while (candidate.length > 0) {
    const last = candidate[candidate.length - 1] ?? ''
    if (TRAILING_PUNCTUATION.test(last)) {
      candidate = candidate.slice(0, -1)
      continue
    }
    if (last === ')' && countOf(candidate, '(') < countOf(candidate, ')')) {
      candidate = candidate.slice(0, -1)
      continue
    }
    if (last === ']' && countOf(candidate, '[') < countOf(candidate, ']')) {
      candidate = candidate.slice(0, -1)
      continue
    }
    if (last === '}' && countOf(candidate, '{') < countOf(candidate, '}')) {
      candidate = candidate.slice(0, -1)
      continue
    }
    break
  }
  return candidate
}

/**
 * 找出一段文本里的所有 http(s) URL。
 *
 * @param text - 一条逻辑行的纯文本。
 * @returns 命中列表（`end` 开区间）。
 */
export function findUrls(text: string): UrlMatch[] {
  const urls: UrlMatch[] = []
  if (typeof text !== 'string' || text.length < MIN_URL_LENGTH) return urls
  URL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_PATTERN.exec(text)) !== null) {
    const candidate = trimTrailing(match[0])
    // 正则已经吃掉尾部标点，下一轮从候选末尾继续，避免重叠匹配。
    URL_PATTERN.lastIndex = match.index + Math.max(candidate.length, 1)
    if (candidate.length < MIN_URL_LENGTH || !isHttpUrl(candidate)) continue
    urls.push({ url: candidate, start: match.index, end: match.index + candidate.length })
  }
  return urls
}

/**
 * 从请求行往回走到逻辑行开头，再把续行拼起来。
 *
 * 终端里的「一行」在 buffer 里可能是多行：**只有续行**的 `isWrapped` 为 true。
 * URL 被折成两行是常见情况，所以识别必须以逻辑行为单位。
 *
 * @param getLine - `(row0) => 行 | undefined`，row0 为 0 基行号。
 * @param row - 请求行（0 基）。
 * @returns 逻辑行；拿不到行时返回 null。
 */
export function readLogicalLine(getLine: (row: number) => LineLike | undefined, row: number): LogicalLine | null {
  let line = getLine(row)
  if (line === undefined) return null

  // 1) 往回找逻辑行开头：请求行自己是续行时，前面还有内容。
  let start = row
  let back = 0
  while (start > 0 && line.isWrapped && back < MAX_LOGICAL_ROWS) {
    start--
    back++
    const previous = getLine(start)
    if (previous === undefined) break
    line = previous
  }

  // 2) 从开头往后把所有续行拼起来，同时保留「文本下标 → 单元格」的表。
  let text = ''
  const cells: CellRef[] = []
  let current = start
  let guard = 0
  while (guard < MAX_LOGICAL_ROWS) {
    const currentLine = getLine(current)
    if (currentLine === undefined) break
    // current > start 时，非续行说明逻辑行到此为止。
    if (current > start && !currentLine.isWrapped) break
    for (let col = 0; col < currentLine.length; col++) {
      const cell = currentLine.getCell(col)
      if (cell === undefined) continue
      const width = cell.getWidth()
      // 宽字符的第二个单元格是占位符（width 0），跳过：它在文本里只算一个字符。
      if (width === 0) continue
      const chars = cell.getChars() === '' ? ' ' : cell.getChars()
      for (let index = 0; index < chars.length; index++) cells.push({ row: current, col, width })
      text += chars
    }
    current++
    guard++
  }
  return { text, cells }
}

/**
 * 把「文本下标区间」切成按行分段的单元格区间。
 *
 * xterm 的 ILink 可以跨行，但渲染器按行画下划线；按行切段最省事，每段都带完整
 * URL 文本（点任何一段打开的都是整个 URL）。
 *
 * @param cells - {@link readLogicalLine} 的 cells。
 * @param start - 起始文本下标（含）。
 * @param end - 结束文本下标（不含）。
 * @returns 按行的分段。
 */
export function segmentsOf(cells: readonly CellRef[], start: number, end: number): LinkSegment[] {
  const segments: LinkSegment[] = []
  let current: { row: number; startCol: number; endCol: number } | null = null
  for (let index = start; index < end; index++) {
    const cell = cells[index]
    if (cell === undefined) continue
    const lastCol = cell.col + cell.width - 1
    if (current !== null && current.row === cell.row) {
      current.endCol = lastCol
    } else {
      if (current !== null) segments.push(current)
      current = { row: cell.row, startCol: cell.col, endCol: lastCol }
    }
  }
  if (current !== null) segments.push(current)
  return segments
}

/**
 * 生成请求行上的链接范围（1 基、含首尾，xterm ILink 的坐标约定）。
 *
 * @param getLine - `(row0) => 行 | undefined`。
 * @param row - 请求行（0 基）。
 * @param makeLink - `(url, range) => T`，由调用方决定 ILink 的 activate 实现。
 * @returns 请求行上的链接。
 */
export function linksForRow<T>(
  getLine: (row: number) => LineLike | undefined,
  row: number,
  makeLink: (url: string, range: { start: { x: number; y: number }; end: { x: number; y: number } }) => T,
): T[] {
  const logical = readLogicalLine(getLine, row)
  if (logical === null) return []
  const links: T[] = []
  for (const entry of findUrls(logical.text)) {
    for (const segment of segmentsOf(logical.cells, entry.start, entry.end)) {
      // 只回答被问的那一行：xterm 是按行查询的，返回别行会被判成重叠链接。
      if (segment.row !== row) continue
      links.push(
        makeLink(entry.url, {
          start: { x: segment.startCol + 1, y: segment.row + 1 },
          end: { x: segment.endCol + 1, y: segment.row + 1 },
        }),
      )
    }
  }
  return links
}


/** 一条文本文件链接在终端里的分段（点任何一段打开的都是同一个文件/行）。 */
export interface FileLinkMatch {
  readonly link: FileLink
  readonly segment: LinkSegment
}

/**
 * 生成请求行上的**文件链接**范围（票 18：`Foo.java:42` Ctrl/Cmd+点击跳编辑器）。
 *
 * 与 {@link linksForRow}（URL）同一套坐标口径：先拼逻辑行 → 用 shared 的
 * `fileLinksIn` 找文本命中 → `segmentsOf` 映射成 xterm 单元格范围。
 *
 * @param getLine - `(row0) => 行 | undefined`。
 * @param row - 请求行（0 基）。
 * @returns 这一行上的文件链接（跨行折行的也按分段返回，只回本行）。
 */
export function fileLinksForRow(
  getLine: (row: number) => LineLike | undefined,
  row: number,
): FileLinkMatch[] {
  const logical = readLogicalLine(getLine, row)
  if (logical === null) return []
  const out: FileLinkMatch[] = []
  for (const link of fileLinksIn(logical.text)) {
    if (link.start === undefined || link.end === undefined) continue
    for (const segment of segmentsOf(logical.cells, link.start, link.end)) {
      if (segment.row !== row) continue
      out.push({ link, segment })
    }
  }
  return out
}
