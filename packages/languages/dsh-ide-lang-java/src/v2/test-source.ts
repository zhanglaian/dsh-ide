/**
 * Java 测试的**静态发现**（JUnit 5 Jupiter / JUnit 4 注解子集）。
 *
 * 只做纯文本解析：不读盘、不执行构建工具、不启动 JVM。调用方经
 * `WorkspaceReadPort` 读源码，把 `{ uri, text }` 交给
 * {@link parseJavaTestSource}；`id` 规则集中在 {@link javaSuiteId} /
 * {@link javaMethodId}，发现与运行两侧共用。
 *
 * 支持的测试注解（必须有 JUnit 导入证据，避免把同名的自定义注解误报成测试）：
 * - JUnit 5：`org.junit.jupiter.api.Test` / `RepeatedTest` / `TestFactory` /
 *   `TestTemplate`，`org.junit.jupiter.params.ParameterizedTest`；
 * - JUnit 4：`org.junit.Test`；
 * - 结构：顶层测试类与 `@Nested` 内部类（JUnit 5）；`@DisplayName` 用于把报告
 *   里的显示名映射回方法。
 *
 * 静态不可枚举的形态（参数化多组入参、`@RepeatedTest`、`@TestFactory` 动态用例）
 * 只登记**方法**一项；具体调用结果由运行后的 XML 报告补出，不在发现阶段伪造。
 *
 * 明确不支持（如实留空）：JUnit 3 / TestNG / 自定义引擎、抽象基类里被继承的
 * 测试方法、Kotlin、自定义测试源码目录（仅识别 `**\/src/test/java`）。
 */
import type { Range, TestItem } from '@zhangzhian/dsh-ide-shared/language-v2'

/** 静态发现得到的测试方法类别。 */
export type JavaTestMethodKind = 'plain' | 'parameterized' | 'repeated' | 'dynamic' | 'template'

/** 一个测试方法的静态事实（行号 0-based，与 LSP DTO 一致）。 */
export interface JavaTestMethodSource {
  readonly name: string
  readonly kind: JavaTestMethodKind
  readonly line: number
  /** 方法名 token 在该行的起始列。 */
  readonly column: number
  /** 方法名 token 的结束列（不含）。 */
  readonly endColumn: number
  /** JUnit 5 `@DisplayName` 的文本（如有）；用于把 XML 显示名映射回方法。 */
  readonly displayName?: string
}

/** 一个测试类（suite）的静态事实。 */
export interface JavaTestSuiteSource {
  /** 工作区相对源码路径（含 `.java`）。 */
  readonly uri: string
  /** JVM 二进制类名（嵌套类用 `$`）：`com.example.CalcTest$InnerTests`。 */
  readonly fqcn: string
  /** 稳定标签（嵌套类用 `.`）：`CalcTest.InnerTests`。 */
  readonly label: string
  /** 类名 token 所在行（0-based）。 */
  readonly line: number
  readonly column: number
  readonly endColumn: number
  readonly methods: readonly JavaTestMethodSource[]
}

/** 一个待解析的 Java 源文件。 */
export interface JavaTestSourceFile {
  readonly uri: string
  readonly text: string
}

/** suite id：`<uri>#<fqcn>`。 */
export function javaSuiteId(uri: string, fqcn: string): string {
  return `${uri}#${fqcn}`
}

/** 方法 id：`<suiteId>#<methodName>`。 */
export function javaMethodId(suiteId: string, methodName: string): string {
  return `${suiteId}#${methodName}`
}

// ─────────────────────────── 词法遮罩 / tokenizer ───────────────────────────

/** 把注释与字符串 / 字符 / 文本块内容替换为空格（保留换行与字符串引号），长度不变。 */
function maskJava(source: string): string {
  const out = source.split('')
  const length = source.length
  const blank = (index: number): void => {
    const char = source[index]
    if (char !== undefined && char !== '\n' && char !== '\r') out[index] = ' '
  }
  let index = 0
  while (index < length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '/') {
      blank(index)
      blank(index + 1)
      index += 2
      while (index < length && source[index] !== '\n') {
        blank(index)
        index += 1
      }
      continue
    }
    if (char === '/' && next === '*') {
      blank(index)
      blank(index + 1)
      index += 2
      while (index < length) {
        if (source[index] === '*' && source[index + 1] === '/') {
          blank(index)
          blank(index + 1)
          index += 2
          break
        }
        blank(index)
        index += 1
      }
      continue
    }
    if (char === '"' && next === '"' && source[index + 2] === '"') {
      // 文本块：连引号一起遮掉，避免污染结构解析。
      blank(index)
      blank(index + 1)
      blank(index + 2)
      index += 3
      while (index < length) {
        if (source[index] === '\\') {
          blank(index)
          blank(index + 1)
          index += 2
          continue
        }
        if (source[index] === '"' && source[index + 1] === '"' && source[index + 2] === '"') {
          blank(index)
          blank(index + 1)
          blank(index + 2)
          index += 3
          break
        }
        blank(index)
        index += 1
      }
      continue
    }
    if (char === '"' || char === "'") {
      const quote = char
      index += 1
      while (index < length) {
        const current = source[index]
        if (current === '\\') {
          blank(index)
          blank(index + 1)
          index += 2
          continue
        }
        if (current === quote) {
          index += 1
          break
        }
        if (current === '\n' || current === '\r') break
        blank(index)
        index += 1
      }
      continue
    }
    index += 1
  }
  return out.join('')
}

interface Token {
  readonly kind: 'ident' | 'punct' | 'literal'
  readonly text: string
  readonly start: number
  readonly end: number
  readonly line: number
  readonly column: number
}

const IDENT_START = /[A-Za-z_$]/u
const IDENT_PART = /[A-Za-z0-9_$]/u
const NUMBER_PART = /[0-9A-Za-z_.]/u

function tokenize(masked: string): readonly Token[] {
  const tokens: Token[] = []
  const length = masked.length
  let index = 0
  let line = 0
  let lineStart = 0
  while (index < length) {
    const char = masked[index]
    if (char === undefined) break
    if (char === '\n') {
      line += 1
      lineStart = index + 1
      index += 1
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r' || char === '\f' || char === '\uFEFF') {
      index += 1
      continue
    }
    const start = index
    if (IDENT_START.test(char)) {
      index += 1
      while (index < length && IDENT_PART.test(masked[index] ?? '')) index += 1
      tokens.push({ kind: 'ident', text: masked.slice(start, index), start, end: index, line, column: start - lineStart })
      continue
    }
    if (char >= '0' && char <= '9') {
      index += 1
      while (index < length && NUMBER_PART.test(masked[index] ?? '')) index += 1
      tokens.push({ kind: 'literal', text: masked.slice(start, index), start, end: index, line, column: start - lineStart })
      continue
    }
    if (char === '"' || char === "'") {
      index += 1
      while (index < length && masked[index] !== char && masked[index] !== '\n') index += 1
      if (index < length && masked[index] === char) index += 1
      tokens.push({ kind: 'literal', text: masked.slice(start, index), start, end: index, line, column: start - lineStart })
      continue
    }
    index += 1
    tokens.push({ kind: 'punct', text: char, start, end: index, line, column: start - lineStart })
  }
  return tokens
}

// ─────────────────────────── 注解 / import 解析 ───────────────────────────

interface JavaImport {
  readonly name: string
  readonly wildcard: boolean
}

const JUNIT_ANNOTATION_KINDS: Readonly<Record<string, JavaTestMethodKind>> = Object.freeze({
  'org.junit.jupiter.api.Test': 'plain',
  'org.junit.jupiter.params.ParameterizedTest': 'parameterized',
  'org.junit.jupiter.api.RepeatedTest': 'repeated',
  'org.junit.jupiter.api.TestFactory': 'dynamic',
  'org.junit.jupiter.api.TestTemplate': 'template',
  'org.junit.Test': 'plain',
})

const NESTED_ANNOTATION = 'org.junit.jupiter.api.Nested'
const DISPLAY_NAME_ANNOTATION = 'org.junit.jupiter.api.DisplayName'

const JUNIT_WILDCARD_PACKAGES: ReadonlySet<string> = new Set([
  'org.junit.jupiter.api',
  'org.junit.jupiter.params',
  'org.junit.jupiter.api.extension',
  'org.junit',
])

interface PendingAnnotation {
  readonly fullName: string | undefined
  readonly start: number
  readonly end: number
}

const MODIFIER_KEYWORDS: ReadonlySet<string> = new Set([
  'public',
  'protected',
  'private',
  'static',
  'final',
  'abstract',
  'sealed',
  'strictfp',
  'default',
  'synchronized',
  'native',
  'transient',
  'volatile',
])

function isTypeKeyword(text: string): boolean {
  return text === 'class' || text === 'interface' || text === 'enum' || text === 'record'
}

/** 从 tokens[index]（必须是 open）跳到匹配的 close 之后。 */
function skipBalanced(tokens: readonly Token[], index: number, open: string, close: string): number {
  let depth = 0
  let cursor = index
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (token.kind === 'punct' && token.text === open) depth += 1
    else if (token.kind === 'punct' && token.text === close) {
      depth -= 1
      if (depth === 0) return cursor + 1
    }
    cursor += 1
  }
  return tokens.length
}

function resolveAnnotationName(rawName: string, imports: readonly JavaImport[]): string | undefined {
  if (rawName === '') return undefined
  if (rawName.includes('.')) return rawName
  for (const entry of imports) {
    if (!entry.wildcard && entry.name.endsWith(`.${rawName}`)) return entry.name
  }
  for (const entry of imports) {
    if (!entry.wildcard || !entry.name.endsWith('.*')) continue
    const prefix = entry.name.slice(0, -2)
    if (!JUNIT_WILDCARD_PACKAGES.has(prefix)) continue
    const candidate = `${prefix}.${rawName}`
    if (candidate in JUNIT_ANNOTATION_KINDS || candidate === NESTED_ANNOTATION || candidate === DISPLAY_NAME_ANNOTATION) {
      return candidate
    }
  }
  return undefined
}

interface AnnotationScan {
  readonly next: number
  readonly annotations: readonly PendingAnnotation[]
  readonly modifiers: ReadonlySet<string>
}

/** 读成员/类型声明开头的注解与修饰符（两者可交错）。 */
function scanAnnotationsAndModifiers(
  tokens: readonly Token[],
  index: number,
  imports: readonly JavaImport[],
): AnnotationScan {
  const annotations: PendingAnnotation[] = []
  const modifiers = new Set<string>()
  let cursor = index
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (token.kind === 'punct' && token.text === '@') {
      let probe = cursor + 1
      const parts: string[] = []
      const first = tokens[probe]
      if (first !== undefined && first.kind === 'ident' && first.text !== 'interface') {
        parts.push(first.text)
        probe += 1
        while (tokens[probe]?.text === '.' && tokens[probe + 1]?.kind === 'ident') {
          parts.push(tokens[probe + 1]!.text)
          probe += 2
        }
      } else {
        break
      }
      let end = tokens[probe - 1]?.end ?? token.end
      if (tokens[probe]?.text === '(') {
        const after = skipBalanced(tokens, probe, '(', ')')
        end = tokens[after - 1]?.end ?? end
        probe = after
      }
      const rawName = parts.join('.')
      annotations.push({ fullName: resolveAnnotationName(rawName, imports), start: token.start, end })
      cursor = probe
      continue
    }
    if (token.kind === 'ident' && MODIFIER_KEYWORDS.has(token.text)) {
      modifiers.add(token.text)
      cursor += 1
      continue
    }
    break
  }
  return { next: cursor, annotations, modifiers }
}

function javaStringOf(raw: string): string {
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (char !== '\\') {
      out += char ?? ''
      continue
    }
    const next = raw[index + 1]
    if (next === undefined) break
    index += 1
    switch (next) {
      case 'n':
        out += '\n'
        break
      case 't':
        out += '\t'
        break
      case 'r':
        out += '\r'
        break
      case 'b':
        out += '\b'
        break
      case 'f':
        out += '\f'
        break
      case '"':
        out += '"'
        break
      case "'":
        out += "'"
        break
      case '\\':
        out += '\\'
        break
      case 'u': {
        let cursor = index + 1
        while (raw[cursor] === 'u') cursor += 1
        const hex = raw.slice(cursor, cursor + 4)
        if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index = cursor + 3
        }
        break
      }
      default:
        out += next
    }
  }
  return out
}

/** 从 `@DisplayName(...)` 的原始切片提取字符串值；解析不到返回 undefined。 */
function displayNameOf(annotationText: string): string | undefined {
  const match = /DisplayName\s*\(\s*(?:value\s*=\s*)?"((?:[^"\\]|\\.)*)"/u.exec(annotationText)
  if (match?.[1] === undefined) return undefined
  return javaStringOf(match[1])
}

// ─────────────────────────── 结构解析 ───────────────────────────

interface ParseContext {
  readonly uri: string
  readonly source: string
  readonly imports: readonly JavaImport[]
  readonly packageName: string
  readonly suites: JavaTestSuiteSource[]
}

interface TypeContext {
  readonly outerFqcn: string
  readonly outerLabel: string
  readonly emit: boolean
  readonly nested: boolean
}

interface MemberResult {
  readonly next: number
  readonly name?: string
  readonly line?: number
  readonly column?: number
  readonly endColumn?: number
}

/** 解析一个成员声明（字段 / 方法 / 构造器）；返回下一个成员的起始 token 下标。 */
function parseMember(tokens: readonly Token[], start: number): MemberResult {
  let cursor = start
  let sawEquals = false
  let paren = -1
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (token.kind === 'punct') {
      const text = token.text
      if (text === ';') return { next: cursor + 1 }
      if (text === '}') return { next: cursor }
      if (text === '=') {
        sawEquals = true
        cursor += 1
        continue
      }
      if (text === '(') {
        if (sawEquals) {
          cursor = skipBalanced(tokens, cursor, '(', ')')
          continue
        }
        paren = cursor
        break
      }
      if (text === '{') {
        // 无 `=` 的块（数组初始化 / 不应出现的匿名块）：跳过去，吃掉后续 `;`。
        const after = skipBalanced(tokens, cursor, '{', '}')
        cursor = after
        if (tokens[cursor]?.text === ';') cursor += 1
        return { next: cursor }
      }
    }
    cursor += 1
  }
  if (paren === -1) return { next: Math.max(cursor, start + 1) }
  const nameToken = tokens[paren - 1]
  const afterParen = skipBalanced(tokens, paren, '(', ')')
  if (nameToken === undefined || nameToken.kind !== 'ident') {
    return { next: Math.max(afterParen, paren + 1) }
  }
  // 找方法体 `{` 或抽象声明的 `;`（中间允许 throws / default / 数组括号 / 注解）。
  let probe = afterParen
  let brace = -1
  while (probe < tokens.length) {
    const token = tokens[probe]
    if (token === undefined) break
    if (token.kind === 'punct' && token.text === '{') {
      brace = probe
      break
    }
    if (token.kind === 'punct' && (token.text === ';' || token.text === '}')) break
    probe += 1
  }
  let next: number
  if (brace !== -1) next = skipBalanced(tokens, brace, '{', '}')
  else if (tokens[probe]?.text === ';') next = probe + 1
  else next = Math.max(probe, afterParen)
  return {
    next,
    name: nameToken.text,
    line: nameToken.line,
    column: nameToken.column,
    endColumn: nameToken.column + nameToken.text.length,
  }
}

function kindFromAnnotations(
  annotations: readonly PendingAnnotation[],
  source: string,
): { readonly kind: JavaTestMethodKind; readonly displayName?: string } | undefined {
  let kind: JavaTestMethodKind | undefined
  let displayName: string | undefined
  for (const annotation of annotations) {
    if (annotation.fullName === undefined) continue
    const mapped = JUNIT_ANNOTATION_KINDS[annotation.fullName]
    if (mapped !== undefined) {
      if (kind === undefined || (kind === 'plain' && mapped !== 'plain')) kind = mapped
    }
    if (annotation.fullName === DISPLAY_NAME_ANNOTATION) {
      displayName = displayNameOf(source.slice(annotation.start, annotation.end)) ?? displayName
    }
  }
  if (kind === undefined) return undefined
  return {
    kind,
    ...(displayName === undefined || displayName === '' ? {} : { displayName }),
  }
}

function hasAnnotation(annotations: readonly PendingAnnotation[], fullName: string): boolean {
  return annotations.some((annotation) => annotation.fullName === fullName)
}

/** 解析一个类体（`{` 之后），返回 `}` 之后的下标与该类自身声明的方法。 */
function parseClassBody(
  tokens: readonly Token[],
  start: number,
  context: ParseContext,
  classInfo: {
    readonly simpleName: string
    readonly fqcn: string
    readonly label: string
    readonly line: number
    readonly column: number
    readonly endColumn: number
    readonly emit: boolean
    readonly outerFqcn: string
    readonly outerLabel: string
  },
): { readonly next: number; readonly methods: readonly JavaTestMethodSource[] } {
  const methods: JavaTestMethodSource[] = []
  let cursor = start
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (token.kind === 'punct' && token.text === ';') {
      cursor += 1
      continue
    }
    if (token.kind === 'punct' && token.text === '}') {
      cursor += 1
      break
    }
    if (token.kind === 'punct' && token.text === '@' && tokens[cursor + 1]?.text === 'interface') {
      // 嵌套注解类型：整段跳过。
      cursor = skipTypeDeclaration(tokens, cursor + 1)
      continue
    }
    const scanned = scanAnnotationsAndModifiers(tokens, cursor, context.imports)
    let memberStart = scanned.next
    if (memberStart === cursor) {
      // 没有注解 / 修饰符：从当前 token 直接解析成员。
      memberStart = cursor
    }
    const head = tokens[memberStart]
    if (head === undefined) break
    if (head.kind === 'punct' && head.text === '{') {
      // 实例 / 静态初始化块。
      cursor = skipBalanced(tokens, memberStart, '{', '}')
      continue
    }
    if (head.kind === 'ident' && isTypeKeyword(head.text)) {
      const isNested = hasAnnotation(scanned.annotations, NESTED_ANNOTATION) && head.text === 'class'
      cursor = parseTypeDeclaration(tokens, memberStart, context, {
        outerFqcn: classInfo.fqcn,
        outerLabel: classInfo.label,
        emit: classInfo.emit && isNested,
        nested: true,
      })
      continue
    }
    const member = parseMember(tokens, memberStart)
    if (member.name !== undefined && member.name !== classInfo.simpleName) {
      const info = kindFromAnnotations(scanned.annotations, context.source)
      if (info !== undefined) {
        const lineLength = lineLengthAt(context.source, member.line ?? 0)
        const column = member.column ?? 0
        const endColumn = Math.min(member.endColumn ?? column, lineLength)
        methods.push({
          name: member.name,
          kind: info.kind,
          line: member.line ?? 0,
          column,
          endColumn: Math.max(column, endColumn),
          ...(info.displayName === undefined ? {} : { displayName: info.displayName }),
        })
      }
    }
    if (member.next <= cursor) {
      cursor += 1
    } else {
      cursor = member.next
    }
  }
  return { next: cursor, methods }
}

function lineLengthAt(source: string, line: number): number {
  let current = 0
  let startOfLine = 0
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '\n') {
      if (current === line) return index - startOfLine
      current += 1
      startOfLine = index + 1
    }
  }
  return current === line ? source.length - startOfLine : 0
}

/** 跳过（不记录）一个类型声明：从类型关键字或 `@interface` 的 `interface` 开始。 */
function skipTypeDeclaration(tokens: readonly Token[], keywordIndex: number): number {
  let cursor = keywordIndex + 1
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (token.kind === 'punct' && token.text === '{') {
      return skipBalanced(tokens, cursor, '{', '}')
    }
    if (token.kind === 'punct' && token.text === ';') return cursor + 1
    cursor += 1
  }
  return cursor
}

/** 解析 `class|interface|enum|record` 声明（tokens[keywordIndex] 是关键字）。 */
function parseTypeDeclaration(
  tokens: readonly Token[],
  keywordIndex: number,
  context: ParseContext,
  typeContext: TypeContext,
): number {
  const keyword = tokens[keywordIndex]
  if (keyword === undefined) return keywordIndex + 1
  const nameToken = tokens[keywordIndex + 1]
  if (nameToken === undefined || nameToken.kind !== 'ident') {
    return skipTypeDeclaration(tokens, keywordIndex)
  }
  // 非 class（interface / enum / record）不当作 JUnit 测试类。
  if (keyword.text !== 'class' || !typeContext.emit) {
    return skipTypeDeclaration(tokens, keywordIndex)
  }
  // 找类体 `{`（跳过泛型 / extends / implements / permits）。
  let brace = -1
  let probe = keywordIndex + 2
  while (probe < tokens.length) {
    const token = tokens[probe]
    if (token === undefined) break
    if (token.kind === 'punct' && token.text === '{') {
      brace = probe
      break
    }
    if (token.kind === 'punct' && token.text === ';') return probe + 1
    if (token.kind === 'punct' && (token.text === '(' || token.text === '[')) {
      probe = skipBalanced(tokens, probe, token.text, token.text === '(' ? ')' : ']')
      continue
    }
    probe += 1
  }
  if (brace === -1) return tokens.length
  const simpleName = nameToken.text
  const fqcn =
    typeContext.outerFqcn === ''
      ? context.packageName === ''
        ? simpleName
        : `${context.packageName}.${simpleName}`
      : `${typeContext.outerFqcn}$${simpleName}`
  const label = typeContext.outerLabel === '' ? simpleName : `${typeContext.outerLabel}.${simpleName}`
  const body = parseClassBody(tokens, brace + 1, context, {
    simpleName,
    fqcn,
    label,
    line: nameToken.line,
    column: nameToken.column,
    endColumn: nameToken.column + simpleName.length,
    emit: typeContext.emit,
    outerFqcn: typeContext.outerFqcn,
    outerLabel: typeContext.outerLabel,
  })
  if (body.methods.length > 0) {
    context.suites.push({
      uri: context.uri,
      fqcn,
      label,
      line: nameToken.line,
      column: nameToken.column,
      endColumn: nameToken.column + simpleName.length,
      methods: body.methods,
    })
  }
  return body.next
}

/** 收集文件顶层的 package / import 事实。 */
function readHeader(tokens: readonly Token[]): {
  readonly packageName: string
  readonly imports: readonly JavaImport[]
} {
  const imports: JavaImport[] = []
  let packageName = ''
  let depth = 0
  let cursor = 0
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (token.kind === 'punct' && token.text === '{') depth += 1
    if (token.kind === 'punct' && token.text === '}') depth = Math.max(0, depth - 1)
    if (depth !== 0) {
      cursor += 1
      continue
    }
    if (token.kind === 'ident' && token.text === 'package') {
      const parts: string[] = []
      let probe = cursor + 1
      while (probe < tokens.length && tokens[probe]?.text !== ';') {
        const probeToken = tokens[probe]
        if (probeToken !== undefined && probeToken.kind === 'ident') parts.push(probeToken.text)
        probe += 1
      }
      packageName = parts.join('.')
      cursor = probe + 1
      continue
    }
    if (token.kind === 'ident' && token.text === 'import') {
      let probe = cursor + 1
      if (tokens[probe]?.text === 'static') {
        while (probe < tokens.length && tokens[probe]?.text !== ';') probe += 1
        cursor = probe + 1
        continue
      }
      const parts: string[] = []
      let wildcard = false
      while (probe < tokens.length && tokens[probe]?.text !== ';') {
        const probeToken = tokens[probe]
        if (probeToken !== undefined) {
          if (probeToken.text === '*') wildcard = true
          else if (probeToken.kind === 'ident') parts.push(probeToken.text)
        }
        probe += 1
      }
      imports.push({ name: wildcard ? `${parts.join('.')}.*` : parts.join('.'), wildcard })
      cursor = probe + 1
      continue
    }
    cursor += 1
  }
  return { packageName, imports }
}

/**
 * 解析单个 Java 源文件，返回其中所有可静态发现的测试类。
 *
 * 顶层类与带 `@Nested` 的内部类都会被扫描；只有真正声明了测试方法的 class 才产出
 * suite。抽象类不产出（避免把不可运行的基类列成可运行的 suite）。纯函数，不抛。
 */
export function parseJavaTestSource(file: JavaTestSourceFile): readonly JavaTestSuiteSource[] {
  const masked = maskJava(file.text)
  const tokens = tokenize(masked)
  const header = readHeader(tokens)
  const suites: JavaTestSuiteSource[] = []
  const context: ParseContext = {
    uri: file.uri,
    source: file.text,
    imports: header.imports,
    packageName: header.packageName,
    suites,
  }
  let cursor = 0
  while (cursor < tokens.length) {
    const token = tokens[cursor]
    if (token === undefined) break
    if (token.kind === 'ident' && (token.text === 'package' || token.text === 'import')) {
      while (cursor < tokens.length && tokens[cursor]?.text !== ';') cursor += 1
      cursor += 1
      continue
    }
    if (token.kind === 'punct' && token.text === '@' && tokens[cursor + 1]?.text === 'interface') {
      cursor = skipTypeDeclaration(tokens, cursor + 1)
      continue
    }
    const scanned = scanAnnotationsAndModifiers(tokens, cursor, header.imports)
    const keyword = tokens[scanned.next]
    if (keyword === undefined) break
    if (keyword.kind === 'ident' && keyword.text === 'class') {
      const isAbstract = scanned.modifiers.has('abstract')
      // 是否带 @Nested 只对嵌套类有意义；顶层类总是扫描。
      const parsed = parseTypeDeclaration(tokens, scanned.next, context, {
        outerFqcn: '',
        outerLabel: '',
        emit: !isAbstract,
        nested: false,
      })
      cursor = Math.max(parsed, scanned.next + 1)
      continue
    }
    if (keyword.kind === 'ident' && (keyword.text === 'interface' || keyword.text === 'enum' || keyword.text === 'record')) {
      cursor = skipTypeDeclaration(tokens, scanned.next)
      continue
    }
    // 顶层其他内容（package/import/注解前后空白已跳过）：前进一个 token 保证终止。
    cursor = Math.max(scanned.next, cursor + 1)
  }
  return suites
}

/** 生成 suite 的定位 range（行号 0-based，与 LSP DTO 一致）。 */
function suiteRangeOf(suite: JavaTestSuiteSource): Range {
  const start = { line: suite.line, character: suite.column }
  const end = { line: suite.line, character: Math.max(suite.column, suite.endColumn) }
  return { start, end }
}

/** 生成方法的定位 range。 */
export function javaMethodRangeOf(method: JavaTestMethodSource): Range {
  const start = { line: method.line, character: method.column }
  const end = { line: method.line, character: Math.max(method.column, method.endColumn) }
  return { start, end }
}

/** suite 的定位 range。 */
export function javaSuiteRangeOf(suite: JavaTestSuiteSource): Range {
  return suiteRangeOf(suite)
}

/**
 * 把静态事实投影成 shared `TestItem[]`（按 uri / 文件内声明顺序排序）。
 *
 * suite id = `<uri>#<fqcn>`，方法 id = `<suiteId>#<methodName>`；`uri` 是工作区
 * 相对源码路径，`range` 指向类名 / 方法名所在行。参数化 / 动态方法只登记方法项，
 * 不伪造调用子项。
 */
export function buildJavaTestItems(suites: readonly JavaTestSuiteSource[]): readonly TestItem[] {
  const groups = new Map<string, { readonly uri: string; readonly suites: JavaTestSuiteSource[] }>()
  for (const suite of suites) {
    const group = groups.get(suite.uri)
    if (group === undefined) groups.set(suite.uri, { uri: suite.uri, suites: [suite] })
    else group.suites.push(suite)
  }
  const uris = [...groups.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const items: TestItem[] = []
  for (const uri of uris) {
    const group = groups.get(uri)
    if (group === undefined) continue
    const ordered = [...group.suites].sort((left, right) => {
      if (left.line !== right.line) return left.line - right.line
      return left.fqcn < right.fqcn ? -1 : left.fqcn > right.fqcn ? 1 : 0
    })
    for (const suite of ordered) {
      const suiteId = javaSuiteId(suite.uri, suite.fqcn)
      items.push({
        id: suiteId,
        label: suite.label,
        kind: 'suite',
        uri: suite.uri,
        range: suiteRangeOf(suite),
        children: suite.methods.map((method) => ({
          id: javaMethodId(suiteId, method.name),
          label: method.name,
          kind: 'test',
          uri: suite.uri,
          range: javaMethodRangeOf(method),
        })),
      })
    }
  }
  return items
}
