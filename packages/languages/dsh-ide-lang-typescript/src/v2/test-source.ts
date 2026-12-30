/**
 * Node 内置测试运行器的**静态发现**（只读源码文本，不执行任何进程）。
 *
 * `node --test` 没有 `--collect-only` 之类的“只列用例”模式：用
 * `--test-name-pattern=<不可能匹配>` 探测只会把所有用例跳过（实测 Node 24 连名字
 * 都不输出），所以发现阶段只能读文件。这里做轻量的 JS/TS 词法扫描 + 调用点匹配，
 * 找 `describe` / `suite` / `test` / `it`（含 `.skip` / `.only` / `.todo` /
 * `.concurrent` 等修饰）的首个字符串字面量标题，按回调 `{ … }` 的花括号深度还原
 * 嵌套。范围是字符串字面量本身的行列（0-based），不伪造位置。
 *
 * 明确的边界（不是假装全覆盖）：
 * - 只做词法级识别：`test.each(...)('name', …)`、循环 / 工厂函数里动态生成的用例、
 *   别名导入（`import { test as check }`）不会被发现；这些用例**运行后**仍会从
 *   runner 输出补进结果（id 为 `<uri>#test:<完整标题>`，可被 `run(items)` 重跑）；
 * - 模板字面量标题只在无 `${…}` 时识别；
 * - 正则字面量用标准“前一个 token 是否允许正则”启发式跳过；把正则当除法的极端写法
 *   可能让后续解析提前结束（不报错，只是少发现用例）；
 * - 单个文件超过 2 MiB 或发现阶段超过 4000 个文件时截断（与 Java provider 同精神）。
 */

import type { Range } from '@zhangzhian/dsh-ide-shared/language-v2'

/** 发现阶段解析出的单个文件。 */
export interface ParsedTestFile {
  readonly uri: string
  readonly suites: readonly ParsedTestSuite[]
  readonly tests: readonly ParsedTestCase[]
}

/** 一个 describe/suite 及其直接子项。 */
export interface ParsedTestSuite {
  readonly title: string
  readonly range?: Range
  readonly suites: readonly ParsedTestSuite[]
  readonly tests: readonly ParsedTestCase[]
}

/** 一个 test/it 用例（标题 + 字符串字面量范围）。 */
export interface ParsedTestCase {
  readonly title: string
  readonly range: Range
}

/** 解析期间的内部可变 suite 节点。 */
interface MutableSuite {
  readonly title: string
  readonly range: Range
  readonly suites: MutableSuite[]
  readonly tests: ParsedTestCase[]
}

/** 静态发现单文件上限（字符数）；超出时不解析（返回空树）。 */
export const MAX_TEST_SOURCE_CHARS = 2 * 1024 * 1024

interface Token {
  readonly kind: 'ident' | 'string' | 'number' | 'punct' | 'other'
  readonly value: string
  readonly start: number
  readonly end: number
}

const CALL_NAMES: ReadonlySet<string> = new Set(['describe', 'suite', 'test', 'it'])
const REGEX_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'case',
  'throw',
  'new',
  'delete',
  'void',
  'do',
  'else',
  'yield',
  'await',
])

function isIdentStart(char: string): boolean {
  return /[A-Za-z_$]/u.test(char)
}

function isIdentPart(char: string): boolean {
  return /[A-Za-z0-9_$]/u.test(char)
}

function decodeStringLiteral(raw: string): string {
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index] ?? ''
    if (char !== '\\') {
      out += char
      continue
    }
    const next = raw[index + 1]
    if (next === undefined) break
    index += 1
    switch (next) {
      case 'n':
        out += '\n'
        break
      case 'r':
        out += '\r'
        break
      case 't':
        out += '\t'
        break
      case 'b':
        out += '\b'
        break
      case 'f':
        out += '\f'
        break
      case 'v':
        out += '\v'
        break
      case '0':
        out += '\0'
        break
      case '\n':
        // 行继续：忽略。
        break
      case '\r':
        if (raw[index + 1] === '\n') index += 1
        break
      case 'x': {
        const hex = raw.slice(index + 1, index + 3)
        if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index += 2
        } else {
          out += 'x'
        }
        break
      }
      case 'u': {
        if (raw[index + 1] === '{') {
          const close = raw.indexOf('}', index + 2)
          const hex = close === -1 ? '' : raw.slice(index + 2, close)
          if (/^[0-9a-fA-F]+$/u.test(hex)) {
            const code = Number.parseInt(hex, 16)
            if (code <= 0x10ffff) out += String.fromCodePoint(code)
            index = close
          } else {
            out += 'u'
          }
          break
        }
        const hex = raw.slice(index + 1, index + 5)
        if (/^[0-9a-fA-F]{4}$/u.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16))
          index += 4
        } else {
          out += 'u'
        }
        break
      }
      default:
        out += next
        break
    }
  }
  return out
}

/** 跳过注释 / 空白后从 `start` 开始读一个字符串字面量；返回结束位置与解码值。 */
function readQuoted(text: string, start: number, quote: string): { readonly end: number; readonly value: string } {
  let index = start + 1
  let raw = ''
  while (index < text.length) {
    const char = text[index] ?? ''
    if (char === '\\') {
      const next = text[index + 1]
      if (next === undefined) {
        index += 1
        break
      }
      raw += char + next
      index += 2
      continue
    }
    if (char === quote) {
      index += 1
      break
    }
    raw += char
    index += 1
  }
  return { end: index, value: decodeStringLiteral(raw) }
}

/** 词法扫描；注释 / 字符串 / 模板 / 正则内容不会产生可被 CALL_NAMES 误匹配的 token。 */
function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  const push = (kind: Token['kind'], value: string, start: number, end: number): void => {
    tokens.push({ kind, value, start, end })
  }
  while (index < text.length) {
    const char = text[index] ?? ''
    if (/\s/u.test(char)) {
      index += 1
      continue
    }
    if (char === '/' && text[index + 1] === '/') {
      const newline = text.indexOf('\n', index + 2)
      index = newline === -1 ? text.length : newline + 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2)
      index = close === -1 ? text.length : close + 2
      continue
    }
    if (char === "'" || char === '"') {
      const start = index
      const read = readQuoted(text, index, char)
      push('string', read.value, start, read.end)
      index = read.end
      continue
    }
    if (char === '`') {
      const start = index
      let cursor = index + 1
      let raw = ''
      let interpolated = false
      while (cursor < text.length) {
        const c = text[cursor] ?? ''
        if (c === '\\') {
          const next = text[cursor + 1]
          if (next === undefined) {
            cursor += 1
            break
          }
          raw += c + next
          cursor += 2
          continue
        }
        if (c === '$' && text[cursor + 1] === '{') {
          interpolated = true
          // 跳过插值到配对的 `}`（不处理内部嵌套反引号；只影响标题识别）。
          let depth = 1
          cursor += 2
          while (cursor < text.length && depth > 0) {
            const inner = text[cursor] ?? ''
            if (inner === '{') depth += 1
            else if (inner === '}') depth -= 1
            cursor += 1
          }
          continue
        }
        if (c === '`') {
          cursor += 1
          break
        }
        raw += c
        cursor += 1
      }
      if (interpolated) push('other', '', start, cursor)
      else push('string', decodeStringLiteral(raw), start, cursor)
      index = cursor
      continue
    }
    if (char === '/') {
      const previous = tokens[tokens.length - 1]
      const regexAllowed =
        previous === undefined ||
        (previous.kind === 'punct' && ![')', ']', '}'].includes(previous.value)) ||
        (previous.kind === 'ident' && REGEX_PREFIX_KEYWORDS.has(previous.value))
      if (regexAllowed) {
        const start = index
        let cursor = index + 1
        let inClass = false
        while (cursor < text.length) {
          const c = text[cursor] ?? ''
          if (c === '\\') {
            cursor += 2
            continue
          }
          if (c === '[') inClass = true
          else if (c === ']') inClass = false
          else if (c === '/' && !inClass) {
            cursor += 1
            break
          } else if (c === '\n') break
          cursor += 1
        }
        while (cursor < text.length && /[a-z]/iu.test(text[cursor] ?? '')) cursor += 1
        push('other', '', start, cursor)
        index = cursor
        continue
      }
      push('punct', '/', index, index + 1)
      index += 1
      continue
    }
    if (isIdentStart(char)) {
      const start = index
      index += 1
      while (index < text.length && isIdentPart(text[index] ?? '')) index += 1
      push('ident', text.slice(start, index), start, index)
      continue
    }
    if (/[0-9]/u.test(char)) {
      const start = index
      index += 1
      while (index < text.length && /[0-9A-Za-z_.]/u.test(text[index] ?? '')) index += 1
      push('number', text.slice(start, index), start, index)
      continue
    }
    push('punct', char, index, index + 1)
    index += 1
  }
  return tokens
}

function lineStartsOf(text: string): readonly number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') starts.push(index + 1)
  }
  return starts
}

function positionAt(starts: readonly number[], offset: number): { readonly line: number; readonly character: number } {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if ((starts[middle] ?? 0) <= offset) low = middle
    else high = middle - 1
  }
  return { line: low, character: offset - (starts[low] ?? 0) }
}

/**
 * 静态解析单个测试源码文件。
 *
 * @param uri - 工作区相对 URI（只用于结果携带）。
 * @param text - 源码文本。
 * @returns suite/test 树；超出大小上限返回空树。
 */
export function parseNodeTestSource(uri: string, text: string): ParsedTestFile {
  if (text.length > MAX_TEST_SOURCE_CHARS) return { uri, suites: [], tests: [] }
  const tokens = tokenize(text)
  const starts = lineStartsOf(text)
  const rangeOf = (start: number, end: number): Range => ({
    start: positionAt(starts, start),
    end: positionAt(starts, end),
  })
  const root: { readonly suites: MutableSuite[]; readonly tests: ParsedTestCase[] } = { suites: [], tests: [] }
  const stack: {
    readonly depth: number
    readonly target: { readonly suites: MutableSuite[]; readonly tests: ParsedTestCase[] }
  }[] = [
    { depth: 0, target: root },
  ]
  const pendingSuiteOpens = new Map<number, MutableSuite>()
  let braceDepth = 0
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined) continue
    if (token.kind === 'ident' && CALL_NAMES.has(token.value)) {
      const previous = tokens[index - 1]
      const isMemberCall = previous !== undefined && previous.kind === 'punct' && previous.value === '.'
      if (!isMemberCall) {
        let cursor = index + 1
        let skipped = false
        while (
          tokens[cursor]?.kind === 'punct' &&
          tokens[cursor]?.value === '.' &&
          tokens[cursor + 1]?.kind === 'ident'
        ) {
          const modifier = tokens[cursor + 1]?.value ?? ''
          if (modifier === 'each' || modifier === 'for') skipped = true
          cursor += 2
        }
        const open = tokens[cursor]
        const titleToken = tokens[cursor + 1]
        if (!skipped && open?.kind === 'punct' && open.value === '(' && titleToken?.kind === 'string') {
          const title = titleToken.value
          const range = rangeOf(titleToken.start, titleToken.end)
          const target = stack[stack.length - 1]?.target ?? root
          if (token.value === 'describe' || token.value === 'suite') {
            const suite: MutableSuite = { title, range, suites: [], tests: [] }
            target.suites.push(suite)
            // 找回调体 `{`：只在本次调用的括号深度为 1 时认，避免把 `describe('x', () => foo({...}))`
            // 里的对象字面量当成 suite body。
            let paren = 1
            for (let probe = cursor + 2; probe < tokens.length; probe += 1) {
              const candidate = tokens[probe]
              if (candidate === undefined || candidate.kind !== 'punct') continue
              if (candidate.value === '(') paren += 1
              else if (candidate.value === ')') {
                paren -= 1
                if (paren === 0) break
              } else if (candidate.value === '{' && paren === 1) {
                pendingSuiteOpens.set(probe, suite)
                break
              }
            }
          } else {
            target.tests.push({ title, range })
          }
        }
      }
    }
    if (token.kind === 'punct' && token.value === '{') {
      braceDepth += 1
      const pending = pendingSuiteOpens.get(index)
      if (pending !== undefined) {
        pendingSuiteOpens.delete(index)
        stack.push({ depth: braceDepth, target: pending })
      }
    } else if (token.kind === 'punct' && token.value === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      while (stack.length > 1 && (stack[stack.length - 1]?.depth ?? 0) > braceDepth) stack.pop()
    }
  }
  return { uri, suites: root.suites, tests: root.tests }
}

/** 把解析树摊平成 `(suitePath, test)` 列表（保持声明顺序）。 */
export function flattenParsedTestFile(file: ParsedTestFile): readonly {
  readonly suitePath: readonly string[]
  readonly test: ParsedTestCase
  /** 本次用例所属 suite 的完整路径 → 首次出现的位置（key 是 `' > '` 连接的完整路径）。 */
  readonly suiteRanges: readonly (readonly [string, Range])[]
}[] {
  const out: {
    readonly suitePath: readonly string[]
    readonly test: ParsedTestCase
    readonly suiteRanges: readonly (readonly [string, Range])[]
  }[] = []
  const walk = (
    suites: readonly ParsedTestSuite[],
    tests: readonly ParsedTestCase[],
    suitePath: readonly string[],
    suiteRanges: readonly (readonly [string, Range])[],
  ): void => {
    for (const test of tests) out.push({ suitePath, test, suiteRanges })
    for (const suite of suites) {
      const nextPath = [...suitePath, suite.title]
      const nextRanges: readonly (readonly [string, Range])[] =
        suite.range === undefined
          ? suiteRanges
          : [...suiteRanges, [nextPath.join(' > '), suite.range] as const]
      walk(suite.suites, suite.tests, nextPath, nextRanges)
    }
  }
  walk(file.suites, file.tests, [], [])
  return out
}
