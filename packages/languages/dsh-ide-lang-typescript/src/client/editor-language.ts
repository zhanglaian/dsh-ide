/**
 * TypeScript / JavaScript 编辑器的 Language Platform v2 贡献（W5 / ADR-0035 §4）。
 *
 * 一个语言包同时声明 `javascript` 与 `typescript` 两个语言：每门语言各一份
 * 语言描述符、编辑器贡献（editing 元数据 / 懒加载语法 / snippet 路径 / 结构兜底）
 * 与片段定义。LSP、运行、调试 provider 不在这里（见 `src/v2/` 与既有 v1 注册）；
 * 平台组件缺席时客户端入口静默不注册本贡献。
 *
 * 片段事实来源是包根 `snippets/javascript.json` 与 `snippets/typescript.json`；
 * 客户端 bundle 不能读盘，所以 `JAVASCRIPT_SNIPPETS` / `TYPESCRIPT_SNIPPETS` 是
 * 同源内联副本，两处由 `test/editor-language.test.mjs` 钉住一致。
 *
 * 结构兜底是纯正则版：不依赖 DOM / Lezer / LSP，没有语言服务时也能给出粗略的
 * 大纲（function / class / interface / type / 方法）与 `{}` 块折叠；JSX / TS
 * 语法不追求完美，只作为回退。
 */
import { javascript } from '@codemirror/lang-javascript'
import type {
  EditorLanguageContribution,
  EditorOutlineItem,
  EditorStructureInput,
  FoldingRange,
  LanguageDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** 一条 JS/TS snippet 定义（结构对齐 `dsh-ide-languages` 的 `SnippetDefinition`）。 */
export interface TypeScriptSnippetDefinition {
  readonly prefix: string | readonly string[]
  readonly body: string | readonly string[]
  readonly description?: string
  readonly scope?: string
}

/** JavaScript 语言描述符：`.js` / `.jsx` / `.mjs` / `.cjs` 归 `javascript`。 */
export const JAVASCRIPT_LANGUAGE_DESCRIPTOR: LanguageDescriptor = {
  id: 'javascript',
  name: 'JavaScript',
  fileMatch: { extensions: ['.js', '.jsx', '.mjs', '.cjs'] },
}

/** TypeScript 语言描述符：`.ts` / `.tsx` / `.mts` / `.cts` 归 `typescript`。 */
export const TYPESCRIPT_LANGUAGE_DESCRIPTOR: LanguageDescriptor = {
  id: 'typescript',
  name: 'TypeScript',
  fileMatch: { extensions: ['.ts', '.tsx', '.mts', '.cts'] },
}

/**
 * JavaScript snippet 数据（与 `snippets/javascript.json` 完全一致的内联副本）。
 *
 * 字段顺序与 JSON 一致；修改时两处同步。
 */
export const JAVASCRIPT_SNIPPETS: Readonly<Record<string, TypeScriptSnippetDefinition>> = {
  function: {
    prefix: 'function',
    body: ['function ${1:name}(${2:params}) {', '  ${3:return}', '}'],
    description: 'Function declaration',
    scope: 'javascript',
  },
  const: {
    prefix: 'const',
    body: ['const ${1:name} = ${2:value}'],
    description: 'Constant declaration',
    scope: 'javascript',
  },
  if: {
    prefix: 'if',
    body: ['if (${1:condition}) {', '  ${2}', '}'],
    description: 'If statement',
    scope: 'javascript',
  },
  for: {
    prefix: 'for',
    body: ['for (let ${1:i} = 0; ${1:i} < ${2:length}; ${1:i}++) {', '  ${3}', '}'],
    description: 'For loop',
    scope: 'javascript',
  },
  class: {
    prefix: 'class',
    body: ['class ${1:Name} {', '  constructor(${2:args}) {', '    ${3}', '  }', '}'],
    description: 'Class declaration',
    scope: 'javascript',
  },
}

/**
 * TypeScript snippet 数据（与 `snippets/typescript.json` 完全一致的内联副本）。
 *
 * 字段顺序与 JSON 一致；修改时两处同步。
 */
export const TYPESCRIPT_SNIPPETS: Readonly<Record<string, TypeScriptSnippetDefinition>> = {
  interface: {
    prefix: 'interface',
    body: ['interface ${1:Name} {', '  ${2:property}: ${3:string}', '}'],
    description: 'Interface declaration',
    scope: 'typescript',
  },
  type: {
    prefix: 'type',
    body: ['type ${1:Name} = ${2:string}'],
    description: 'Type alias',
    scope: 'typescript',
  },
  function: {
    prefix: 'function',
    body: ['function ${1:name}(${2:params}): ${3:void} {', '  ${4}', '}'],
    description: 'Function declaration',
    scope: 'typescript',
  },
  class: {
    prefix: 'class',
    body: ['class ${1:Name} {', '  constructor(${2:params}) {', '    ${3}', '  }', '}'],
    description: 'Class declaration',
    scope: 'typescript',
  },
  import: {
    prefix: 'import',
    body: ["import { ${1:name} } from '${2:module}'"],
    description: 'Import declaration',
    scope: 'typescript',
  },
}

/** 扫描得到的一行文本及其在全文里的起止偏移（结束位置不含换行）。 */
interface SourceLines {
  readonly lines: readonly string[]
  readonly starts: readonly number[]
  readonly ends: readonly number[]
}

/** 按行切分并记录每行在全文里的起止偏移（CRLF 的 `\r` 不计入行文本与行尾）。 */
function splitSourceLines(text: string): SourceLines {
  const lines: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue
    const lineEnd = index > start && text[index - 1] === '\r' ? index - 1 : index
    lines.push(text.slice(start, lineEnd))
    starts.push(start)
    ends.push(lineEnd)
    start = index + 1
  }
  const lastEnd = text.length > start && text[text.length - 1] === '\r' ? text.length - 1 : text.length
  lines.push(text.slice(start, lastEnd))
  starts.push(start)
  ends.push(lastEnd)
  return { lines, starts, ends }
}

/** 一个配对的 `{}` 块（位置均为 0-based）。 */
interface BraceBlock {
  readonly openLine: number
  readonly openCharacter: number
  readonly openOffset: number
  readonly openDepth: number
  readonly closeLine: number
  readonly closeCharacter: number
  readonly closeOffset: number
}

/** 一次花括号扫描的结果。 */
interface BraceScan {
  readonly blocks: readonly BraceBlock[]
  /** 每行行首的嵌套深度（用于判断类体直接成员）。 */
  readonly lineDepths: readonly number[]
}

/** 只在正则字面量 / 模板字符串 / 注释 / 引号字符串之外把 `{}` 当作块。 */
type ScriptScanState =
  | 'code'
  | 'line-comment'
  | 'block-comment'
  | 'single'
  | 'double'
  | 'template'
  | 'regex'
  | 'regex-class'

/** 这些词之后按值位置处理 `/`（正则字面量），而不是除号。 */
const REGEX_PREFIX_WORDS: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

/** `/` 之前是否允许出现正则字面量（启发式；不追求 JSX / 模板插值的完整语法）。 */
function regexAllowed(lastSignificant: string, currentWord: string): boolean {
  if (currentWord.length > 0) return REGEX_PREFIX_WORDS.has(currentWord)
  if (lastSignificant === '') return true
  return '(,=:[!&|?{};+-*%^~<>'.includes(lastSignificant)
}

/**
 * 扫描 JS/TS 文本里的 `{}` 块；忽略注释、字符串、模板字符串与正则字面量里的花括号。
 *
 * @param text - 源码全文。
 * @returns 按开括号位置排序的块列表与每行行首深度。
 */
function scanScriptBraces(text: string): BraceScan {
  const openStack: Array<{ readonly line: number; readonly character: number; readonly offset: number; readonly depth: number }> = []
  const blocks: BraceBlock[] = []
  const lineDepths: number[] = [0]
  let line = 0
  let character = 0
  let state: ScriptScanState = 'code'
  let lastSignificant = ''
  let currentWord = ''

  const pushLine = (): void => {
    line += 1
    character = 0
    lineDepths[line] = openStack.length
  }
  const flushWord = (): void => {
    currentWord = ''
  }

  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index] ?? ''
    const next = text[index + 1]
    if (state === 'line-comment') {
      if (ch === '\n') {
        state = 'code'
        pushLine()
      } else {
        character += 1
      }
      continue
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        state = 'code'
        index += 1
        character += 2
      } else if (ch === '\n') {
        pushLine()
      } else {
        character += 1
      }
      continue
    }
    if (state === 'single' || state === 'double') {
      const quote = state === 'single' ? "'" : '"'
      if (ch === '\\') {
        if (next === '\n') {
          pushLine()
        } else if (next !== undefined) {
          character += 2
        }
        index += 1
        continue
      }
      if (ch === quote) {
        state = 'code'
        lastSignificant = quote
        character += 1
      } else if (ch === '\n') {
        state = 'code'
        pushLine()
      } else {
        character += 1
      }
      continue
    }
    if (state === 'template') {
      if (ch === '\\') {
        if (next === '\n') {
          pushLine()
        } else if (next !== undefined) {
          character += 2
        }
        index += 1
        continue
      }
      if (ch === '`') {
        state = 'code'
        lastSignificant = '`'
        character += 1
      } else if (ch === '\n') {
        pushLine()
      } else {
        character += 1
      }
      continue
    }
    if (state === 'regex' || state === 'regex-class') {
      if (ch === '\\') {
        if (next !== undefined && next !== '\n') character += 2
        index += 1
        continue
      }
      if (ch === '\n') {
        state = 'code'
        pushLine()
        continue
      }
      if (state === 'regex-class') {
        if (ch === ']') state = 'regex'
        character += 1
        continue
      }
      if (ch === '[') {
        state = 'regex-class'
        character += 1
      } else if (ch === '/') {
        state = 'code'
        lastSignificant = ')'
        character += 1
      } else {
        character += 1
      }
      continue
    }

    // state === 'code'
    if (ch === '\n') {
      flushWord()
      pushLine()
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      character += 1
      continue
    }
    if (ch === '/' && next === '/') {
      flushWord()
      state = 'line-comment'
      index += 1
      character += 2
      continue
    }
    if (ch === '/' && next === '*') {
      flushWord()
      state = 'block-comment'
      index += 1
      character += 2
      continue
    }
    if (ch === '/' && regexAllowed(lastSignificant, currentWord)) {
      flushWord()
      state = 'regex'
      lastSignificant = ')'
      character += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      flushWord()
      state = ch === "'" ? 'single' : ch === '"' ? 'double' : 'template'
      lastSignificant = ch
      character += 1
      continue
    }
    if (ch === '{') {
      flushWord()
      openStack.push({ line, character, offset: index, depth: openStack.length })
      lastSignificant = '{'
      character += 1
      continue
    }
    if (ch === '}') {
      flushWord()
      const opened = openStack.pop()
      if (opened !== undefined) {
        blocks.push({
          openLine: opened.line,
          openCharacter: opened.character,
          openOffset: opened.offset,
          openDepth: opened.depth,
          closeLine: line,
          closeCharacter: character,
          closeOffset: index,
        })
      }
      lastSignificant = '}'
      character += 1
      continue
    }
    if (/[A-Za-z0-9_$]/u.test(ch)) {
      currentWord += ch
    } else {
      flushWord()
    }
    lastSignificant = ch
    character += 1
  }
  blocks.sort((left, right) => left.openOffset - right.openOffset)
  return { blocks, lineDepths }
}

/**
 * 找一条声明行对应的 `{...}` 块：优先同一行上的跨行块（避开参数解构等
 * 同行闭合的小块），其次同一行最后打开的块，最后接受下一非空白字符为 `{`
 * 的「大括号单独一行」风格。
 */
function declarationBlockAfter(
  text: string,
  source: SourceLines,
  blocks: readonly BraceBlock[],
  lineIndex: number,
): BraceBlock | undefined {
  const lineStart = source.starts[lineIndex] ?? 0
  const lineEnd = source.ends[lineIndex] ?? lineStart
  const onLine = blocks.filter((block) => block.openOffset >= lineStart && block.openOffset < lineEnd)
  const spanning = onLine.find((block) => block.closeLine > lineIndex)
  if (spanning !== undefined) return spanning
  if (onLine.length > 0) return onLine[onLine.length - 1]
  const next = blocks.find((block) => block.openOffset >= lineEnd)
  if (next === undefined) return undefined
  const between = text.slice(lineEnd, next.openOffset)
  return between.trim() === '' ? next : undefined
}

/** 类型体（class / interface）的块范围，用来限定哪些行是直接成员。 */
interface TypeBodyRange {
  readonly openLine: number
  readonly closeLine: number
  readonly openDepth: number
}

/** 把正则的指定捕获组在行内定位（0-based 字符偏移）；缺失时回退到 `indexOf`。 */
function capturedStart(match: RegExpExecArray, group: number, trimmed: string, name: string): number {
  const range = match.indices?.[group]
  if (range !== undefined) return range[0]
  return Math.max(0, trimmed.indexOf(name))
}

/** class / interface 等类型声明行（`javascript` 模式下只启用 class）。 */
const TYPE_PATTERNS: ReadonlyArray<{ readonly kind: string; readonly pattern: RegExp; readonly typescriptOnly: boolean; readonly body: boolean }> = [
  {
    kind: 'class',
    pattern: /^(?:@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/du,
    typescriptOnly: false,
    body: true,
  },
  {
    kind: 'interface',
    pattern: /^(?:@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:export\s+)?(?:default\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/du,
    typescriptOnly: true,
    body: true,
  },
  {
    kind: 'enum',
    pattern: /^(?:@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/du,
    typescriptOnly: true,
    body: true,
  },
]

/** function 声明行。 */
const FUNCTION_PATTERN =
  /^(?:@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/du

/** `type Name = ...`（仅 TypeScript）。 */
const TYPE_ALIAS_PATTERN =
  /^(?:@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/du

/** `const name = (...) => ...` / `const name = function ...` 形式的函数值。 */
const ARROW_FUNCTION_PATTERN =
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=>/du
const FUNCTION_EXPRESSION_PATTERN =
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/du

/** 类 / 接口直接成员里形如「方法名(参数) [: 返回类型] {…}」或接口签名的行。 */
const METHOD_PATTERN =
  /^(?:@[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|static|async|abstract|readonly|override|get|set|accessor|declare)\s+)*(?:<[^>{}()]+>\s+)?(?:([A-Za-z_$][\w$<>?,.\[\]\s]*?)\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>{}()]*>)?\s*\([^)]*\)\s*(?::\s*[^;{]+)?\s*([{;])?\s*$/du

/** 不是方法名的控制流关键字。 */
const NOT_METHOD_NAMES: ReadonlySet<string> = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'throw',
  'else',
  'try',
  'finally',
  'do',
  'new',
  'typeof',
  'instanceof',
  'void',
  'delete',
  'await',
  'yield',
  'super',
  'this',
  'function',
])

/** 构造一条大纲条目。 */
function makeOutlineItem(
  lineIndex: number,
  lineLength: number,
  leading: number,
  name: string,
  nameStartInTrimmed: number,
  kind: string,
  block: BraceBlock | undefined,
): EditorOutlineItem {
  const nameStart = leading + nameStartInTrimmed
  return {
    name,
    kind,
    range: {
      start: { line: lineIndex, character: leading },
      end:
        block === undefined
          ? { line: lineIndex, character: lineLength }
          : { line: block.closeLine, character: block.closeCharacter + 1 },
    },
    selectionRange: {
      start: { line: lineIndex, character: nameStart },
      end: { line: lineIndex, character: nameStart + name.length },
    },
  }
}

/** JS/TS 共享的大纲扫描：`typescript` 为 true 时额外识别 interface / type / enum。 */
function scriptOutline(text: string, typescript: boolean): readonly EditorOutlineItem[] {
  if (text.length === 0) return []
  const source = splitSourceLines(text)
  const scan = scanScriptBraces(text)
  const items: EditorOutlineItem[] = []
  const typeBodies: TypeBodyRange[] = []
  const handledLines = new Set<number>()

  // 第一遍：类型 / function / type alias / 箭头函数。
  for (let lineIndex = 0; lineIndex < source.lines.length; lineIndex += 1) {
    const line = source.lines[lineIndex] ?? ''
    const trimmed = line.trimStart()
    if (trimmed === '') continue
    const leading = line.length - trimmed.length

    let matched = false
    for (const { kind, pattern, typescriptOnly, body } of TYPE_PATTERNS) {
      if (typescriptOnly && !typescript) continue
      const match = pattern.exec(trimmed)
      if (match === null) continue
      const name = match[1] ?? ''
      const block = body ? declarationBlockAfter(text, source, scan.blocks, lineIndex) : undefined
      if (block !== undefined && (kind === 'class' || kind === 'interface')) {
        typeBodies.push({ openLine: block.openLine, closeLine: block.closeLine, openDepth: block.openDepth })
      }
      items.push(
        makeOutlineItem(
          lineIndex,
          line.length,
          leading,
          name,
          capturedStart(match, 1, trimmed, name),
          kind,
          block,
        ),
      )
      handledLines.add(lineIndex)
      matched = true
      break
    }
    if (matched) continue

    const functionMatch = FUNCTION_PATTERN.exec(trimmed)
    if (functionMatch !== null) {
      const name = functionMatch[1] ?? ''
      const block = declarationBlockAfter(text, source, scan.blocks, lineIndex)
      items.push(
        makeOutlineItem(
          lineIndex,
          line.length,
          leading,
          name,
          capturedStart(functionMatch, 1, trimmed, name),
          'function',
          block,
        ),
      )
      handledLines.add(lineIndex)
      continue
    }

    if (typescript) {
      const typeMatch = TYPE_ALIAS_PATTERN.exec(trimmed)
      if (typeMatch !== null) {
        const name = typeMatch[1] ?? ''
        const block = declarationBlockAfter(text, source, scan.blocks, lineIndex)
        items.push(
          makeOutlineItem(
            lineIndex,
            line.length,
            leading,
            name,
            capturedStart(typeMatch, 1, trimmed, name),
            'type',
            block,
          ),
        )
        handledLines.add(lineIndex)
        continue
      }
    }

    const valueMatch = ARROW_FUNCTION_PATTERN.exec(trimmed) ?? FUNCTION_EXPRESSION_PATTERN.exec(trimmed)
    if (valueMatch !== null) {
      const name = valueMatch[1] ?? ''
      const block = declarationBlockAfter(text, source, scan.blocks, lineIndex)
      items.push(
        makeOutlineItem(
          lineIndex,
          line.length,
          leading,
          name,
          capturedStart(valueMatch, 1, trimmed, name),
          'function',
          block,
        ),
      )
      handledLines.add(lineIndex)
    }
  }

  // 第二遍：类 / 接口体直接层级上的方法（含接口签名）。
  for (let lineIndex = 0; lineIndex < source.lines.length; lineIndex += 1) {
    if (handledLines.has(lineIndex)) continue
    const line = source.lines[lineIndex] ?? ''
    const trimmed = line.trimStart()
    if (trimmed === '') continue
    const directMember = typeBodies.some(
      (body) =>
        lineIndex > body.openLine &&
        lineIndex < body.closeLine &&
        scan.lineDepths[lineIndex] === body.openDepth + 1,
    )
    if (!directMember) continue
    const leading = line.length - trimmed.length
    const match = METHOD_PATTERN.exec(trimmed)
    if (match === null) continue
    const name = match[2] ?? ''
    if (name === '' || NOT_METHOD_NAMES.has(name)) continue
    const delimiter = match[3] ?? ''
    // 接口成员允许省略分号，方法体也可以在下一行：只有 `;` 结尾明确没有块。
    const block = delimiter === ';' ? undefined : declarationBlockAfter(text, source, scan.blocks, lineIndex)
    items.push(
      makeOutlineItem(
        lineIndex,
        line.length,
        leading,
        name,
        capturedStart(match, 2, trimmed, name),
        name === 'constructor' ? 'constructor' : 'method',
        block,
      ),
    )
  }

  items.sort((left, right) => {
    if (left.range.start.line !== right.range.start.line) {
      return left.range.start.line - right.range.start.line
    }
    return left.range.start.character - right.range.start.character
  })
  return items
}

/** 把扫描到的所有跨行 `{}` 块映射为折叠范围（0-based 行号，按开括号位置排序）。 */
function foldBlocks(text: string): readonly FoldingRange[] {
  if (text.length === 0) return []
  const ranges: FoldingRange[] = []
  const seen = new Set<string>()
  for (const block of scanScriptBraces(text).blocks) {
    if (block.closeLine <= block.openLine) continue
    const key = `${String(block.openLine)}:${String(block.closeLine)}`
    if (seen.has(key)) continue
    seen.add(key)
    ranges.push({ startLine: block.openLine, endLine: block.closeLine })
  }
  return ranges
}

/**
 * JavaScript 本地大纲兜底：function / class / 方法 / 箭头函数（正则版，不建语法树）。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 按出现顺序的大纲条目；range 覆盖声明块，selectionRange 是名字（0-based）。
 */
export function javascriptOutline(input: EditorStructureInput): readonly EditorOutlineItem[] {
  return scriptOutline(input.text, false)
}

/**
 * TypeScript 本地大纲兜底：在 JavaScript 基础上增加 interface / type / enum。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 按出现顺序的大纲条目（0-based）。
 */
export function typescriptOutline(input: EditorStructureInput): readonly EditorOutlineItem[] {
  return scriptOutline(input.text, true)
}

/**
 * JavaScript 本地折叠兜底：全部跨行 `{}` 块（忽略注释/字符串/正则里的花括号）。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 0-based `startLine` / `endLine` 列表（单行块不产出折叠）。
 */
export function javascriptFold(input: EditorStructureInput): readonly FoldingRange[] {
  return foldBlocks(input.text)
}

/**
 * TypeScript 本地折叠兜底：与 {@link javascriptFold} 同一套 `{}` 块扫描。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 0-based `startLine` / `endLine` 列表。
 */
export function typescriptFold(input: EditorStructureInput): readonly FoldingRange[] {
  return foldBlocks(input.text)
}

/** JS/TS 共享的编辑元数据（两门语言注释/括号/缩进规则相同）。 */
const SCRIPT_EDITING = {
  lineComments: ['//'],
  blockComment: { start: '/*', end: '*/' },
  brackets: [
    { open: '(', close: ')' },
    { open: '[', close: ']' },
    { open: '{', close: '}' },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
    { open: '`', close: '`' },
  ],
  autoCloseBefore: ')]}:;,',
  wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$',
  tabSize: 2,
  hardTabs: false,
  indent: {
    unit: 2,
    useTabs: false,
    indentOnInput: ['{', '[', '('],
    dedentOnInput: ['}', ']', ')'],
    brackets: ['{', '[', '('],
  },
} as const

/** JavaScript 编辑器语言贡献：编辑元数据、懒加载语法、snippet 路径与结构兜底。 */
export const JAVASCRIPT_EDITOR_CONTRIBUTION: EditorLanguageContribution = {
  id: 'javascript-editor',
  languageId: 'javascript',
  editing: SCRIPT_EDITING,
  syntax: {
    load: async () => ({ extension: javascript({ jsx: true }), languageId: 'javascript' }),
  },
  snippets: ['snippets/javascript.json'],
  structure: {
    outline: javascriptOutline,
    fold: javascriptFold,
  },
}

/** TypeScript 编辑器语言贡献：编辑元数据、懒加载语法、snippet 路径与结构兜底。 */
export const TYPESCRIPT_EDITOR_CONTRIBUTION: EditorLanguageContribution = {
  id: 'typescript-editor',
  languageId: 'typescript',
  editing: SCRIPT_EDITING,
  syntax: {
    load: async () => ({
      extension: javascript({ typescript: true, jsx: true }),
      languageId: 'typescript',
    }),
  },
  snippets: ['snippets/typescript.json'],
  structure: {
    outline: typescriptOutline,
    fold: typescriptFold,
  },
}

/** 注册 TS/JS 编辑器语言面所需的最小注册表窄面（避免 import 兄弟包运行时）。 */
export interface TypeScriptEditorLanguageRegistry {
  registerLanguage(descriptor: LanguageDescriptor): () => void
  register(contribution: EditorLanguageContribution): () => void
  /**
   * 可选：按语言注册片段定义（`EditorLanguageRegistry.registerSnippetDefinitions`）。
   * 旧注册表/测试替身没有该方法时跳过，语言描述符与编辑器贡献照常注册。
   */
  registerSnippetDefinitions?(
    languageId: string,
    definitions: Readonly<Record<string, TypeScriptSnippetDefinition>>,
  ): () => void
}

/**
 * 把 JavaScript / TypeScript 的语言描述符、编辑器贡献与片段定义注册到 v2 注册表。
 *
 * 顺序：两个语言描述符 → 两份编辑器贡献 → 两份片段定义；任一步失败会逆序回滚
 * 此前已注册的部分再抛出。返回的清理闭包逆序注销全部条目，可重复调用。
 *
 * @param registry - `devtoolsEditorLanguages` 服务实例（结构兼容）。
 * @returns 幂等的清理闭包。
 */
export function registerTypeScriptEditorLanguage(registry: TypeScriptEditorLanguageRegistry): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(registry.registerLanguage(JAVASCRIPT_LANGUAGE_DESCRIPTOR))
    disposers.push(registry.registerLanguage(TYPESCRIPT_LANGUAGE_DESCRIPTOR))
    disposers.push(registry.register(JAVASCRIPT_EDITOR_CONTRIBUTION))
    disposers.push(registry.register(TYPESCRIPT_EDITOR_CONTRIBUTION))
    if (typeof registry.registerSnippetDefinitions === 'function') {
      disposers.push(registry.registerSnippetDefinitions('javascript', JAVASCRIPT_SNIPPETS))
      disposers.push(registry.registerSnippetDefinitions('typescript', TYPESCRIPT_SNIPPETS))
    }
  } catch (error) {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose()
      } catch {
        // 回滚尽力而为，保留原始错误。
      }
    }
    throw error
  }
  let active = true
  return () => {
    if (!active) return
    active = false
    for (const dispose of [...disposers].reverse()) dispose()
  }
}
