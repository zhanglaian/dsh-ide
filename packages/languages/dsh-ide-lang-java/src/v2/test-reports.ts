/**
 * JUnit XML 报告解析（Maven Surefire / Gradle `TEST-*.xml`）。
 *
 * 纯字符串解析：不访问网络、不读盘、不解析外部实体。覆盖标准 `<testsuite>` /
 * `<testsuites>` 结构、CDATA、实体、`failure` / `error` / `skipped`、自闭合
 * `<testcase/>` 与 `system-out` / `system-err`。无法识别的节点安静忽略。
 *
 * 解析结果保留报告里的原始 `classname` / `name` 与耗时；把报告用例映射到
 * 发现阶段 id（含参数化 / 动态用例补结果）由 provider 层完成。
 */

/** 单个报告用例的状态（只可能是这三态；其余状态不由报告表达）。 */
export type JunitCaseStatus = 'passed' | 'failed' | 'skipped'

/** 报告里的单条 testcase（原始字段）。 */
export interface ParsedJunitCase {
  readonly classname: string
  readonly name: string
  readonly status: JunitCaseStatus
  /** XML `time`（秒）→ 毫秒；缺失 / 非法时省略。 */
  readonly durationMs?: number
  /** 失败 / 错误 / 跳过的可读说明（含断言消息与栈；截断）。 */
  readonly message?: string
  /** testcase 级 `system-out` + `system-err` 的尾部。 */
  readonly outputTail?: string
}

/** 一个 `<testsuite>` 的解析结果。 */
export interface ParsedJunitSuite {
  /** `testsuite@name`（缺失时为空串）。 */
  readonly name: string
  readonly cases: readonly ParsedJunitCase[]
}

/** 失败消息最大字符数。 */
export const JUNIT_FAILURE_MESSAGE_CHARS = 4_000
/** 跳过原因最大字符数。 */
export const JUNIT_SKIPPED_MESSAGE_CHARS = 1_000
/** testcase 输出尾最大字符数。 */
export const JUNIT_CASE_OUTPUT_CHARS = 4_096

interface XmlElement {
  readonly name: string
  readonly attrs: Readonly<Record<string, string>>
  readonly children: XmlElement[]
  readonly text: string
}

function decodeEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/gu, (whole, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&'
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      default:
        break
    }
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return whole
  })
}

const TAG_NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/uy

/** 读 XML 属性（支持单 / 双引号；属性值里的实体稍后统一解码）。 */
function parseAttributes(text: string, start: number, end: number): {
  readonly attrs: Record<string, string>
  readonly selfClosing: boolean
  readonly tagEnd: number
} {
  const attrs: Record<string, string> = {}
  let cursor = start
  let selfClosing = false
  while (cursor < end) {
    const char = text[cursor]
    if (char === undefined) break
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      cursor += 1
      continue
    }
    if (char === '/') {
      selfClosing = true
      cursor += 1
      continue
    }
    if (char === '>') {
      cursor += 1
      break
    }
    let nameEnd = cursor
    while (nameEnd < end) {
      const c = text[nameEnd]
      if (c === undefined || c === '=' || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '/' || c === '>') break
      nameEnd += 1
    }
    const name = text.slice(cursor, nameEnd)
    cursor = nameEnd
    while (cursor < end && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\n' || text[cursor] === '\r')) cursor += 1
    let value = ''
    if (text[cursor] === '=') {
      cursor += 1
      while (cursor < end && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\n' || text[cursor] === '\r')) cursor += 1
      const quote = text[cursor]
      if (quote === '"' || quote === "'") {
        cursor += 1
        const valueStart = cursor
        while (cursor < end && text[cursor] !== quote) cursor += 1
        value = text.slice(valueStart, cursor)
        if (cursor < end) cursor += 1
      } else {
        const valueStart = cursor
        while (cursor < end && text[cursor] !== ' ' && text[cursor] !== '>' && text[cursor] !== '\t' && text[cursor] !== '\n' && text[cursor] !== '\r') cursor += 1
        value = text.slice(valueStart, cursor)
      }
    }
    if (name !== '') attrs[name] = decodeEntities(value)
  }
  return { attrs, selfClosing, tagEnd: cursor }
}

/** 把整份报告解析成简单元素树（容错；坏片段跳过，不抛）。 */
function parseXmlTree(xml: string): XmlElement | undefined {
  const root: XmlElement = { name: '#document', attrs: {}, children: [], text: '' }
  const stack: { readonly element: XmlElement; readonly textParts: string[] }[] = [{ element: root, textParts: [] }]
  const length = xml.length
  let cursor = 0
  const appendText = (text: string): void => {
    if (text === '') return
    const top = stack[stack.length - 1]
    if (top !== undefined) top.textParts.push(text)
  }
  while (cursor < length) {
    const lt = xml.indexOf('<', cursor)
    if (lt === -1) {
      appendText(decodeEntities(xml.slice(cursor)))
      break
    }
    if (lt > cursor) appendText(decodeEntities(xml.slice(cursor, lt)))
    if (xml.startsWith('<!--', lt)) {
      const close = xml.indexOf('-->', lt + 4)
      cursor = close === -1 ? length : close + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const close = xml.indexOf(']]>', lt + 9)
      const end = close === -1 ? length : close
      appendText(xml.slice(lt + 9, end))
      cursor = close === -1 ? length : close + 3
      continue
    }
    if (xml.startsWith('<?', lt)) {
      const close = xml.indexOf('?>', lt + 2)
      cursor = close === -1 ? length : close + 2
      continue
    }
    if (xml.startsWith('<!', lt)) {
      // DOCTYPE 等：跳过到配对的 `>`（不展开实体）。
      let probe = lt + 2
      let depth = 0
      while (probe < length) {
        const ch = xml[probe]
        if (ch === '<') depth += 1
        else if (ch === '>') {
          if (depth === 0) break
          depth -= 1
        }
        probe += 1
      }
      cursor = probe < length ? probe + 1 : length
      continue
    }
    if (xml[lt + 1] === '/') {
      const close = xml.indexOf('>', lt + 2)
      if (close === -1) break
      const rawName = xml.slice(lt + 2, close).trim()
      // 弹出到匹配的结束标签；容忍未闭合的子节点。
      for (let index = stack.length - 1; index >= 1; index -= 1) {
        const entry = stack[index]
        if (entry !== undefined && entry.element.name === rawName) {
          const text = entry.textParts.join('')
          stack.length = index
          const parent = stack[stack.length - 1]
          if (parent !== undefined) {
            parent.element.children.push({
              name: entry.element.name,
              attrs: entry.element.attrs,
              children: entry.element.children,
              text,
            })
          }
          break
        }
      }
      cursor = close + 1
      continue
    }
    // 开始标签：找标签结束的 `>`（跳过引号内的 `>`）。
    let probe = lt + 1
    let quote: string | undefined
    while (probe < length) {
      const ch = xml[probe]
      if (quote !== undefined) {
        if (ch === quote) quote = undefined
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
      probe += 1
    }
    if (probe >= length) break
    TAG_NAME.lastIndex = lt + 1
    const nameMatch = TAG_NAME.exec(xml)
    if (nameMatch === null) {
      cursor = probe + 1
      continue
    }
    const name = nameMatch[0]
    const attrStart = lt + 1 + name.length
    const parsed = parseAttributes(xml, attrStart, probe)
    cursor = probe + 1
    const element: XmlElement = { name, attrs: parsed.attrs, children: [], text: '' }
    const parent = stack[stack.length - 1]
    if (parent === undefined) break
    if (parsed.selfClosing) {
      parent.element.children.push(element)
    } else {
      stack.push({ element, textParts: [] })
    }
  }
  return root
}

function elementText(element: XmlElement): string {
  const parts: string[] = []
  if (element.text !== '') parts.push(element.text)
  for (const child of element.children) {
    const childText = elementText(child)
    if (childText !== '') parts.push(childText)
  }
  return parts.join('')
}

function tailOf(text: string, limit: number): string | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  return trimmed.length <= limit ? trimmed : trimmed.slice(trimmed.length - limit)
}

function headOf(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

function failureOf(nodes: readonly XmlElement[]): string | undefined {
  const parts: string[] = []
  for (const node of nodes) {
    const type = node.attrs['type']?.trim() ?? ''
    const messageAttr = node.attrs['message']?.trim() ?? ''
    const body = elementText(node).trim()
    let text: string
    if (body !== '') {
      text = body
      if (messageAttr !== '' && !body.includes(messageAttr)) {
        text = `${type !== '' && !body.startsWith(type) ? `${type}: ` : ''}${messageAttr}\n${body}`
      }
    } else if (type !== '' && messageAttr !== '') {
      text = `${type}: ${messageAttr}`
    } else if (messageAttr !== '') {
      text = messageAttr
    } else if (type !== '') {
      text = type
    } else {
      text = 'test failed'
    }
    parts.push(text)
  }
  if (parts.length === 0) return undefined
  return headOf(parts.join('\n\n'), JUNIT_FAILURE_MESSAGE_CHARS)
}

function skippedOf(nodes: readonly XmlElement[]): string | undefined {
  for (const node of nodes) {
    const message = node.attrs['message']?.trim() ?? ''
    const body = elementText(node).trim()
    const text = message !== '' ? message : body
    if (text !== '') return headOf(text, JUNIT_SKIPPED_MESSAGE_CHARS)
  }
  return undefined
}

function caseOf(element: XmlElement, fallbackClassname: string): ParsedJunitCase | undefined {
  const name = element.attrs['name'] ?? ''
  const classname = element.attrs['classname'] ?? fallbackClassname
  const timeRaw = element.attrs['time']
  let durationMs: number | undefined
  if (timeRaw !== undefined && timeRaw.trim() !== '') {
    const seconds = Number(timeRaw.trim())
    if (Number.isFinite(seconds) && seconds >= 0) durationMs = Math.round(seconds * 1000)
  }
  const failures = element.children.filter((child) => child.name === 'failure' || child.name === 'error')
  const skipped = element.children.filter((child) => child.name === 'skipped')
  let status: JunitCaseStatus = 'passed'
  let message: string | undefined
  if (failures.length > 0) {
    status = 'failed'
    message = failureOf(failures)
  } else if (skipped.length > 0) {
    status = 'skipped'
    message = skippedOf(skipped)
  }
  const outputParts: string[] = []
  for (const child of element.children) {
    if (child.name === 'system-out' || child.name === 'system-err') {
      const text = elementText(child).trim()
      if (text !== '') outputParts.push(text)
    }
  }
  const outputTail = tailOf(outputParts.join('\n'), JUNIT_CASE_OUTPUT_CHARS)
  return {
    classname,
    name,
    status,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(message === undefined || message === '' ? {} : { message }),
    ...(outputTail === undefined ? {} : { outputTail }),
  }
}

/**
 * 解析一份 JUnit XML 报告（Surefire / Gradle 的 `TEST-*.xml` 通用）。
 *
 * 支持多 `<testsuite>` 与 `<testsuites>` 包装；同名的 `<testcase>` 原样保留（由调用方
 * 决定 id 去重）。空 / 非报告文本返回 `[]`。
 */
export function parseJunitXml(xml: string): readonly ParsedJunitSuite[] {
  if (typeof xml !== 'string' || xml.trim() === '') return []
  const tree = parseXmlTree(xml)
  if (tree === undefined) return []
  const suites: ParsedJunitSuite[] = []
  const visit = (element: XmlElement): void => {
    if (element.name === 'testsuite') {
      const suiteName = element.attrs['name'] ?? ''
      const cases: ParsedJunitCase[] = []
      for (const child of element.children) {
        if (child.name !== 'testcase') continue
        const parsed = caseOf(child, suiteName)
        if (parsed !== undefined) cases.push(parsed)
      }
      suites.push({ name: suiteName, cases })
      // 嵌套 testsuite 极少见；继续遍历子节点以不漏。
      for (const child of element.children) {
        if (child.name === 'testsuite') visit(child)
      }
      return
    }
    for (const child of element.children) visit(child)
  }
  visit(tree)
  return suites
}

/**
 * 把 suite 级失败/错误元素以外、testcase 平铺成列表（保留所属 suite 名）。
 *
 * 便于调用方按 `classname` 聚合；不从 suite 汇总属性推算结果（避免与 testcase 重复）。
 */
export function junitCasesOf(xml: string): readonly { readonly suiteName: string; readonly case: ParsedJunitCase }[] {
  const out: { readonly suiteName: string; readonly case: ParsedJunitCase }[] = []
  for (const suite of parseJunitXml(xml)) {
    for (const entry of suite.cases) out.push({ suiteName: suite.name, case: entry })
  }
  return out
}
