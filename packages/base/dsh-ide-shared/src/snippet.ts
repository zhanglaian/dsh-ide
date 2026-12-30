/**
 * 纯 TypeScript snippet 展开器（无 DOM / CodeMirror / Node 依赖）。
 *
 * 供语言平台的片段补全与编辑器展开 LSP snippet 共用：
 * - `$0` / `${0}`：最终光标（没有非零 tabstop 时才使用）；
 * - `$1` / `${1}` / `${1:default}` / `${1|a,b|}`：tabstop 与占位默认值；
 *   `cursorOffset` 落在**编号最小的非零 tabstop** 起点，若该 tabstop 带默认文本，
 *   `selectionEndOffset` 给出默认文本结束位置（调用方可选中后让输入直接替换）；
 * - `\$` / `\\` / `\}` 转义；没有 tabstop 与 `$0` 时光标在展开文本末尾；
 * - `${NAME}` / `$NAME`：`variables` 优先，其次内置变量（缺省空串）；
 *   未知变量原样保留，便于上层再处理；
 * - 坏输入不抛，按字面尽量输出。
 *
 * 这里只做静态展开并给出首个占位符范围，不实现多 tabstop 的 Tab 导航与联动。
 */

/** 一次展开的结果；`selectionEndOffset` 仅在首个占位符带非空默认文本时出现。 */
export interface SnippetExpansion {
  readonly text: string
  /** 初始光标相对展开文本开头的 UTF-16 偏移。 */
  readonly cursorOffset: number
  /** 首个占位符默认文本的结束偏移（相对展开文本开头，大于 `cursorOffset`）。 */
  readonly selectionEndOffset?: number
}

/** 一个 tabstop 的当前文本区间（UTF-16 偏移）。 */
interface TabstopRange {
  readonly start: number
  end: number
}

/** 展开缓冲区：累计输出文本，并记录首个 `$0`、各 tabstop 区间。 */
interface ExpansionBuffer {
  readonly parts: string[]
  length: number
  finalCursor: number | undefined
  readonly tabstops: Map<number, TabstopRange>
}

/** 占位符默认值最大嵌套层数（防止病态输入无限递归）。 */
const MAX_SNIPPET_DEPTH = 8

/** 内置变量名：未在 `variables` 里给值时展开为空串（未知变量则原样保留）。 */
const BUILTIN_VARIABLES: ReadonlySet<string> = new Set([
  'TM_FILENAME',
  'TM_FILENAME_BASE',
  'TM_DIRECTORY',
  'TM_FILEPATH',
  'TM_LINE_INDEX',
  'TM_LINE_NUMBER',
  'TM_CURRENT_LINE',
  'TM_CURRENT_WORD',
  'TM_SELECTED_TEXT',
  'RELATIVE_FILEPATH',
  'WORKSPACE_NAME',
  'WORKSPACE_FOLDER',
  'CURSOR_INDEX',
  'CURSOR_NUMBER',
  'CLIPBOARD',
  'LINE_COMMENT',
  'BLOCK_COMMENT_START',
  'BLOCK_COMMENT_END',
])

/** 追加文本并累计长度。 */
function emit(buffer: ExpansionBuffer, text: string): void {
  if (text.length === 0) return
  buffer.parts.push(text)
  buffer.length += text.length
}

/** 记录第一个 `$0` 的位置。 */
function markFinalCursor(buffer: ExpansionBuffer): void {
  if (buffer.finalCursor === undefined) buffer.finalCursor = buffer.length
}

/**
 * 展开一个 tabstop（或其默认值），并把它的文本区间记录下来。
 *
 * 同一个编号只记录第一次出现：重复 `${1:i}` 的后续出现仍展开默认值，但不覆盖
 * 首个占位符的位置（本引擎不联动编辑同名占位符）。
 *
 * @param buffer - 展开缓冲区。
 * @param number - tabstop 编号（0 = 最终光标）。
 * @param expand - 展开该 tabstop 默认文本/选项的函数。
 */
function withTabstop(buffer: ExpansionBuffer, number: number, expand: () => void): void {
  if (number === 0) {
    markFinalCursor(buffer)
    expand()
    return
  }
  const isFirst = !buffer.tabstops.has(number)
  if (isFirst) buffer.tabstops.set(number, { start: buffer.length, end: buffer.length })
  expand()
  if (isFirst) {
    const tabstop = buffer.tabstops.get(number)
    if (tabstop !== undefined) tabstop.end = buffer.length
  }
}

/** 是否数字字符。 */
function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

/** 是否变量名起始字符（字母或下划线）。 */
function isVariableStart(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_')
}

/** 是否变量名后续字符（字母 / 数字 / 下划线）。 */
function isVariableChar(ch: string | undefined): boolean {
  return isVariableStart(ch) || isDigit(ch)
}

/**
 * 查变量值：`variables` 同名键优先；内置变量未赋值时为 `''`；未知变量返回 undefined。
 */
function lookupVariable(name: string, variables: Readonly<Record<string, string>>): string | undefined {
  if (Object.prototype.hasOwnProperty.call(variables, name)) {
    const value = variables[name]
    if (typeof value === 'string') return value
  }
  if (BUILTIN_VARIABLES.has(name)) return ''
  return undefined
}

/**
 * 从 `start` 开始找 `${...}` 的配对右花括号（跳过转义与嵌套 `${`）。
 *
 * @returns 配对 `}` 的下标；找不到返回 -1。
 */
function findClosingBrace(input: string, start: number, end: number): number {
  let depth = 1
  let index = start
  while (index < end) {
    const ch = input[index]
    if (ch === '\\') {
      index += 2
      continue
    }
    if (ch === '$' && input[index + 1] === '{') {
      depth += 1
      index += 2
      continue
    }
    if (ch === '}') {
      depth -= 1
      if (depth === 0) return index
    }
    index += 1
  }
  return -1
}

/** 切分 choice 语法 `${1|a,b|}` 的选项（不支持嵌套逗号；空项保留）。 */
function splitChoices(source: string): readonly string[] {
  return source.split(',')
}

/** 递归展开 `input[start, end)` 区间到缓冲区。 */
function expandInto(
  input: string,
  start: number,
  end: number,
  variables: Readonly<Record<string, string>>,
  buffer: ExpansionBuffer,
  depth: number,
): void {
  let index = start
  while (index < end) {
    const ch = input[index]
    if (ch === undefined) break
    if (ch === '\\') {
      const next = index + 1 < end ? input[index + 1] : undefined
      if (next === '$' || next === '\\' || next === '}') {
        emit(buffer, next)
        index += 2
        continue
      }
      emit(buffer, '\\')
      index += 1
      continue
    }
    if (ch !== '$') {
      emit(buffer, ch)
      index += 1
      continue
    }
    const next = index + 1 < end ? input[index + 1] : undefined
    if (next === undefined) {
      emit(buffer, '$')
      index += 1
      continue
    }
    if (isDigit(next)) {
      let endDigits = index + 1
      while (endDigits < end && isDigit(input[endDigits])) endDigits += 1
      const number = Number.parseInt(input.slice(index + 1, endDigits), 10)
      withTabstop(buffer, number, () => {})
      index = endDigits
      continue
    }
    if (next === '{') {
      if (depth >= MAX_SNIPPET_DEPTH) {
        emit(buffer, '$')
        index += 1
        continue
      }
      const close = findClosingBrace(input, index + 2, end)
      if (close === -1) {
        emit(buffer, '$')
        index += 1
        continue
      }
      const content = input.slice(index + 2, close)
      let digitsEnd = 0
      while (digitsEnd < content.length && isDigit(content[digitsEnd])) digitsEnd += 1
      if (digitsEnd > 0) {
        const number = Number.parseInt(content.slice(0, digitsEnd), 10)
        const rest = content.slice(digitsEnd)
        if (rest === '') {
          withTabstop(buffer, number, () => {})
        } else if (rest.startsWith(':')) {
          const fallback = rest.slice(1)
          withTabstop(buffer, number, () => {
            expandInto(fallback, 0, fallback.length, variables, buffer, depth + 1)
          })
        } else if (rest.startsWith('|') && rest.endsWith('|')) {
          const choice = splitChoices(rest.slice(1, -1))[0] ?? ''
          withTabstop(buffer, number, () => {
            emit(buffer, choice)
          })
        } else {
          emit(buffer, `\${${content}}`)
        }
      } else {
        const resolved = lookupVariable(content, variables)
        if (resolved !== undefined) emit(buffer, resolved)
        else emit(buffer, `\${${content}}`)
      }
      index = close + 1
      continue
    }
    if (isVariableStart(next)) {
      let endName = index + 1
      while (endName < end && isVariableChar(input[endName])) endName += 1
      const name = input.slice(index + 1, endName)
      const resolved = lookupVariable(name, variables)
      if (resolved !== undefined) emit(buffer, resolved)
      else emit(buffer, `$${name}`)
      index = endName
      continue
    }
    emit(buffer, '$')
    index += 1
  }
}

/**
 * 展开 snippet body 为文本、初始光标偏移与首个占位符选区结束偏移。
 *
 * 纯函数、不抛（坏输入按字面尽量输出）。初始光标优先取编号最小的非零 tabstop；
 * 没有非零 tabstop 时取首个 `$0`；都没有则落在末尾。
 *
 * @param body - snippet body 字符串（数组请先连接成文本）。
 * @param variables - 变量表（如 `{ TM_FILENAME: 'a.py', TM_FILENAME_BASE: 'a' }`）。
 * @returns 展开文本与光标/选区偏移。
 */
export function expandSnippet(
  body: string,
  variables?: Readonly<Record<string, string>>,
): SnippetExpansion {
  if (typeof body !== 'string') return { text: '', cursorOffset: 0 }
  const buffer: ExpansionBuffer = { parts: [], length: 0, finalCursor: undefined, tabstops: new Map() }
  expandInto(body, 0, body.length, variables ?? {}, buffer, 0)
  const text = buffer.parts.join('')
  let firstNumber: number | undefined
  let firstTabstop: TabstopRange | undefined
  for (const [number, tabstop] of buffer.tabstops) {
    if (firstNumber === undefined || number < firstNumber) {
      firstNumber = number
      firstTabstop = tabstop
    }
  }
  if (firstTabstop !== undefined) {
    return firstTabstop.end > firstTabstop.start
      ? { text, cursorOffset: firstTabstop.start, selectionEndOffset: firstTabstop.end }
      : { text, cursorOffset: firstTabstop.start }
  }
  return { text, cursorOffset: buffer.finalCursor ?? text.length }
}
