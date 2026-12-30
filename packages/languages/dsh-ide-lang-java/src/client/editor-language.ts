/**
 * Java 编辑器的 Language Platform v2 贡献（W5 / ADR-0035 §4）。
 *
 * 语言描述符 `java`（`.java`）、编辑元数据（注释 / 括号 / 自动闭合 / 缩进）、
 * 懒加载语法（`@codemirror/lang-java` 的 `java()`）、snippet 数据与无 LSP 时的
 * 本地结构兜底。LSP、运行、调试 provider 不在这里。
 *
 * 本地大纲/折叠是纯正则版（不依赖 DOM / Lezer / LSP）：识别 class / interface /
 * enum / record / @interface、方法/构造器与字段，按 `{}` 块折叠；JS/Java 语法不
 * 追求完美，只作为语言服务缺席时的兜底（W5 从 files 的 Java 本地结构迁出的数据源）。
 *
 * 片段事实来源是包根 `snippets/java.json`；客户端 bundle 不能读盘，所以
 * `JAVA_SNIPPETS` 内联同源数据，两处由 `test/editor-language.test.mjs` 钉住一致。
 */
import { java } from '@codemirror/lang-java'
import type {
  EditorLanguageContribution,
  EditorOutlineItem,
  EditorStructureInput,
  FoldingRange,
  LanguageDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** 一条 Java snippet 定义（结构对齐 `dsh-ide-languages` 的 `SnippetDefinition`）。 */
export interface JavaSnippetDefinition {
  readonly prefix: string | readonly string[]
  readonly body: string | readonly string[]
  readonly description?: string
  readonly scope?: string
}

/** Java 语言描述符：`.java` 归 `java`。 */
export const JAVA_LANGUAGE_DESCRIPTOR: LanguageDescriptor = {
  id: 'java',
  name: 'Java',
  fileMatch: { extensions: ['.java'] },
}

/**
 * Java snippet 数据（与 `snippets/java.json` 完全一致的内联副本）。
 *
 * 字段顺序与 JSON 一致；修改时两处同步。
 */
export const JAVA_SNIPPETS: Readonly<Record<string, JavaSnippetDefinition>> = {
  class: {
    prefix: 'class',
    body: ['public class ${1:Name} {', '    ${2}', '}'],
    description: 'Class declaration',
    scope: 'java',
  },
  interface: {
    prefix: 'interface',
    body: ['public interface ${1:Name} {', '    ${2}', '}'],
    description: 'Interface declaration',
    scope: 'java',
  },
  main: {
    prefix: 'main',
    body: ['public static void main(String[] args) {', '    ${1}', '}'],
    description: 'Java main method',
    scope: 'java',
  },
  sout: {
    prefix: 'sout',
    body: ['System.out.println(${1});'],
    description: 'Print to standard output',
    scope: 'java',
  },
  for: {
    prefix: 'for',
    body: ['for (int ${1:i} = 0; ${1:i} < ${2:length}; ${1:i}++) {', '    ${3}', '}'],
    description: 'For loop',
    scope: 'java',
  },
  if: {
    prefix: 'if',
    body: ['if (${1:condition}) {', '    ${2}', '}'],
    description: 'If statement',
    scope: 'java',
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
  /** 每行行首的嵌套深度（用于判断类型体直接成员）。 */
  readonly lineDepths: readonly number[]
}

/** 只在注释 / 字符串 / 字符 / 文本块之外把 `{}` 当作块。 */
type JavaScanState = 'code' | 'line-comment' | 'block-comment' | 'string' | 'char' | 'text-block'

/**
 * 扫描 Java 文本里的 `{}` 块；忽略注释、字符串、字符与文本块（`"""`）里的花括号。
 *
 * @param text - 源码全文。
 * @returns 按开括号位置排序的块列表与每行行首深度。
 */
function scanJavaBraces(text: string): BraceScan {
  const openStack: Array<{ readonly line: number; readonly character: number; readonly offset: number; readonly depth: number }> = []
  const blocks: BraceBlock[] = []
  const lineDepths: number[] = [0]
  let line = 0
  let character = 0
  let state: JavaScanState = 'code'

  const pushLine = (): void => {
    line += 1
    character = 0
    lineDepths[line] = openStack.length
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
    if (state === 'string' || state === 'char') {
      const quote = state === 'string' ? '"' : "'"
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
        character += 1
      } else if (ch === '\n') {
        state = 'code'
        pushLine()
      } else {
        character += 1
      }
      continue
    }
    if (state === 'text-block') {
      if (ch === '\\') {
        if (next === '\n') {
          pushLine()
        } else if (next !== undefined) {
          character += 2
        }
        index += 1
        continue
      }
      if (ch === '"' && next === '"' && text[index + 2] === '"') {
        state = 'code'
        index += 2
        character += 3
      } else if (ch === '\n') {
        pushLine()
      } else {
        character += 1
      }
      continue
    }

    // state === 'code'
    if (ch === '\n') {
      pushLine()
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      character += 1
      continue
    }
    if (ch === '/' && next === '/') {
      state = 'line-comment'
      index += 1
      character += 2
      continue
    }
    if (ch === '/' && next === '*') {
      state = 'block-comment'
      index += 1
      character += 2
      continue
    }
    if (ch === '"' && next === '"' && text[index + 2] === '"') {
      state = 'text-block'
      index += 2
      character += 3
      continue
    }
    if (ch === '"' || ch === "'") {
      state = ch === '"' ? 'string' : 'char'
      character += 1
      continue
    }
    if (ch === '{') {
      openStack.push({ line, character, offset: index, depth: openStack.length })
      character += 1
      continue
    }
    if (ch === '}') {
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
      character += 1
      continue
    }
    character += 1
  }
  blocks.sort((left, right) => left.openOffset - right.openOffset)
  return { blocks, lineDepths }
}

/**
 * 找一条声明行对应的 `{...}` 块：优先同一行上的跨行块（避开注解数组等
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

/** 类型体的块范围，用来限定哪些行是直接成员（方法 / 字段）。 */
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

/** 类型声明行（Java 的 class / interface / enum / record / @interface）。 */
const JAVA_TYPE_PATTERNS: ReadonlyArray<{
  readonly kind: string
  readonly pattern: RegExp
  readonly members: boolean
}> = [
  {
    kind: 'class',
    pattern:
      /^(?:@(?!interface\b)[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|abstract|static|final|strictfp|sealed|non-sealed)\s+)*class\s+([A-Za-z_$][\w$]*)/du,
    members: true,
  },
  {
    kind: 'interface',
    pattern:
      /^(?:@(?!interface\b)[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|abstract|static|final|strictfp|sealed|non-sealed)\s+)*interface\s+([A-Za-z_$][\w$]*)/du,
    members: true,
  },
  {
    kind: 'enum',
    pattern:
      /^(?:@(?!interface\b)[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|abstract|static|final|strictfp|sealed|non-sealed)\s+)*enum\s+([A-Za-z_$][\w$]*)/du,
    members: false,
  },
  {
    kind: 'record',
    pattern:
      /^(?:@(?!interface\b)[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|abstract|static|final|strictfp|sealed|non-sealed)\s+)*record\s+([A-Za-z_$][\w$]*)/du,
    members: true,
  },
  {
    kind: 'annotation',
    pattern:
      /^(?:@(?!interface\b)[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|abstract|static|final|strictfp)\s+)*@interface\s+([A-Za-z_$][\w$]*)/du,
    members: true,
  },
]

/** 类型体直接成员里的方法 / 构造器声明行（含接口与抽象方法的 `;` 结尾）。 */
const JAVA_METHOD_PATTERN =
  /^(?:@(?!interface\b)[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|abstract|static|final|synchronized|native|default|strictfp)\s+)*(?:<[^{;()]+>\s+)?(?:([A-Za-z_$][\w$<>?,.\[\]\s]*?)\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>{}()]*>)?\s*\([^)]*\)\s*(?:throws\s+[^{;]+)?\s*([{;])\s*$/du

/** 类型体直接成员里的字段声明行。 */
const JAVA_FIELD_PATTERN =
  /^(?:@(?!interface\b)[A-Za-z_$][\w$.]*(?:\([^)]*\))?\s+)*(?:(?:public|protected|private|static|final|transient|volatile)\s+)*([A-Za-z_$][\w$<>?,.\[\]\s]*?)\s+([A-Za-z_$][\w$]*)\s*(?:=[^;]*)?;\s*$/du

/** 不是方法名的控制流关键字（防御性；直接成员层通常不会出现）。 */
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
  'synchronized',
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

/**
 * Java 本地大纲兜底：类型（class / interface / enum / record / @interface）、
 * 方法/构造器与字段的粗粒度正则扫描。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 按出现顺序的大纲条目；range 覆盖声明块，selectionRange 是名字（0-based）。
 */
export function javaOutline(input: EditorStructureInput): readonly EditorOutlineItem[] {
  const text = input.text
  if (text.length === 0) return []
  const source = splitSourceLines(text)
  const scan = scanJavaBraces(text)
  const items: EditorOutlineItem[] = []
  const typeBodies: TypeBodyRange[] = []
  const handledLines = new Set<number>()

  // 第一遍：类型声明。
  for (let lineIndex = 0; lineIndex < source.lines.length; lineIndex += 1) {
    const line = source.lines[lineIndex] ?? ''
    const trimmed = line.trimStart()
    if (trimmed === '') continue
    const leading = line.length - trimmed.length
    for (const { kind, pattern, members } of JAVA_TYPE_PATTERNS) {
      const match = pattern.exec(trimmed)
      if (match === null) continue
      const name = match[1] ?? ''
      const block = declarationBlockAfter(text, source, scan.blocks, lineIndex)
      if (block !== undefined && members) {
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
      break
    }
  }

  // 第二遍：类型体直接层级上的方法/构造器与字段。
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

    const methodMatch = JAVA_METHOD_PATTERN.exec(trimmed)
    if (methodMatch !== null) {
      const name = methodMatch[2] ?? ''
      if (name !== '' && !NOT_METHOD_NAMES.has(name)) {
        const delimiter = methodMatch[3] ?? ''
        const block = delimiter === '{' ? declarationBlockAfter(text, source, scan.blocks, lineIndex) : undefined
        items.push(
          makeOutlineItem(
            lineIndex,
            line.length,
            leading,
            name,
            capturedStart(methodMatch, 2, trimmed, name),
            methodMatch[1] === undefined ? 'constructor' : 'method',
            block,
          ),
        )
        continue
      }
    }

    const fieldMatch = JAVA_FIELD_PATTERN.exec(trimmed)
    if (fieldMatch !== null) {
      const name = fieldMatch[2] ?? ''
      if (name === '' || NOT_METHOD_NAMES.has(name)) continue
      items.push(
        makeOutlineItem(
          lineIndex,
          line.length,
          leading,
          name,
          capturedStart(fieldMatch, 2, trimmed, name),
          'field',
          undefined,
        ),
      )
    }
  }

  items.sort((left, right) => {
    if (left.range.start.line !== right.range.start.line) {
      return left.range.start.line - right.range.start.line
    }
    return left.range.start.character - right.range.start.character
  })
  return items
}

/**
 * Java 本地折叠兜底：全部跨行 `{}` 块（忽略注释/字符串/文本块里的花括号）。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 0-based `startLine` / `endLine` 列表（单行块不产出折叠）。
 */
export function javaFold(input: EditorStructureInput): readonly FoldingRange[] {
  const text = input.text
  if (text.length === 0) return []
  const ranges: FoldingRange[] = []
  const seen = new Set<string>()
  for (const block of scanJavaBraces(text).blocks) {
    if (block.closeLine <= block.openLine) continue
    const key = `${String(block.openLine)}:${String(block.closeLine)}`
    if (seen.has(key)) continue
    seen.add(key)
    ranges.push({ startLine: block.openLine, endLine: block.closeLine })
  }
  return ranges
}

/** Java 编辑器语言贡献：编辑元数据、懒加载语法、snippet 路径与结构兜底。 */
export const JAVA_EDITOR_CONTRIBUTION: EditorLanguageContribution = {
  id: 'java-editor',
  languageId: 'java',
  editing: {
    lineComments: ['//'],
    blockComment: { start: '/*', end: '*/' },
    brackets: [
      { open: '(', close: ')' },
      { open: '[', close: ']' },
      { open: '{', close: '}' },
      { open: '"', close: '"' },
      { open: "'", close: "'" },
    ],
    autoCloseBefore: ')]}:;,',
    wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$',
    tabSize: 4,
    hardTabs: false,
    indent: {
      unit: 4,
      useTabs: false,
      indentOnInput: ['{', '[', '('],
      dedentOnInput: ['}', ']', ')'],
      brackets: ['{', '[', '('],
    },
  },
  syntax: {
    load: async () => ({ extension: java(), languageId: 'java' }),
  },
  snippets: ['snippets/java.json'],
  structure: {
    outline: javaOutline,
    fold: javaFold,
  },
}

/** 注册 Java 编辑器语言面所需的最小注册表窄面（避免 import 兄弟包运行时）。 */
export interface JavaEditorLanguageRegistry {
  registerLanguage(descriptor: LanguageDescriptor): () => void
  register(contribution: EditorLanguageContribution): () => void
  /**
   * 可选：按语言注册片段定义（`EditorLanguageRegistry.registerSnippetDefinitions`）。
   * 旧注册表/测试替身没有该方法时跳过，语言描述符与编辑器贡献照常注册。
   */
  registerSnippetDefinitions?(
    languageId: string,
    definitions: Readonly<Record<string, JavaSnippetDefinition>>,
  ): () => void
}

/**
 * 把 Java 的语言描述符、编辑器贡献与片段定义注册到 v2 `EditorLanguageRegistry`。
 *
 * 顺序：语言描述符 → 编辑器贡献 → 片段定义；任一步失败会回滚此前已注册的部分
 * 再抛出。返回的清理闭包逆序注销全部条目，可重复调用。
 *
 * @param registry - `devtoolsEditorLanguages` 服务实例（结构兼容）。
 * @returns 幂等的清理闭包。
 */
export function registerJavaEditorLanguage(registry: JavaEditorLanguageRegistry): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(registry.registerLanguage(JAVA_LANGUAGE_DESCRIPTOR))
    disposers.push(registry.register(JAVA_EDITOR_CONTRIBUTION))
    if (typeof registry.registerSnippetDefinitions === 'function') {
      disposers.push(registry.registerSnippetDefinitions('java', JAVA_SNIPPETS))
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
