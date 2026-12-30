/**
 * TypeScript / JavaScript 测试输出解析（纯字符串，不读盘、不派生子进程）。
 *
 * 两种真实 runner 的输出都用结构化解析，不靠正则猜“大概通过了几条”：
 *
 * - Node 内置 runner（`node --test --test-reporter=junit`）：JUnit XML，含嵌套
 *   `<testsuite>`、`<testcase file="…">`、`<failure>` / `<skipped>`；文件加载失败
 *   会得到一条以文件名为 name 的 testcase（同样解析，不丢弃）。
 * - Vitest（`vitest run --reporter=tap`）：TAP 13 的嵌套 `{ … }` 块；顶层是文件
 *   节点，下面是 suite / test。`# SKIP` / `# TODO` 记为 skipped，`not ok` 为
 *   failed；YAML 诊断块里取 `message:` / `error:` 作为可读失败消息。
 *
 * 解析结果只保留“文件 + suite 路径 + 用例名 + 状态 + 耗时/消息”的原始事实；
 * 到发现树 id 的映射（含发现阶段没见过的动态用例）由 provider 层完成。
 */

/** 原始用例状态。 */
export type RawTestStatus = 'passed' | 'failed' | 'skipped'

/** 一条 runner 输出里的用例（尚未映射到 TestItem id）。 */
export interface RawTestResult {
  /** 报告里的文件：Node JUnit 是绝对路径；Vitest TAP 是相对 cwd 的路径。 */
  readonly file?: string
  /** 所属 suite 标题链（不包含文件节点）。 */
  readonly suitePath: readonly string[]
  /** 用例标题（Vitest 文件级失败时是文件名）。 */
  readonly name: string
  readonly status: RawTestStatus
  readonly durationMs?: number
  readonly message?: string
  /** Vitest 文件节点自身失败（测试加载失败等），不是某个具体用例。 */
  readonly fileLevel?: boolean
}

/** 失败消息上限（与 Java/Python provider 一致：可读、有界）。 */
export const TS_TEST_FAILURE_MESSAGE_CHARS = 4_000

function headOf(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…`
}

function failureMessageOf(text: string): string | undefined {
  const trimmed = text.trim()
  return trimmed === '' ? undefined : headOf(trimmed, TS_TEST_FAILURE_MESSAGE_CHARS)
}

// ───────────────────────────── Node JUnit XML ─────────────────────────────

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

function parseAttributes(text: string, start: number, end: number): {
  readonly attrs: Record<string, string>
  readonly selfClosing: boolean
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
    if (char === '>') break
    let nameEnd = cursor
    while (nameEnd < end) {
      const c = text[nameEnd]
      if (c === undefined || c === '=' || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '/' || c === '>') break
      nameEnd += 1
    }
    const name = text.slice(cursor, nameEnd)
    cursor = nameEnd
    while (cursor < end && /\s/u.test(text[cursor] ?? '')) cursor += 1
    let value = ''
    if (text[cursor] === '=') {
      cursor += 1
      while (cursor < end && /\s/u.test(text[cursor] ?? '')) cursor += 1
      const quote = text[cursor]
      if (quote === '"' || quote === "'") {
        cursor += 1
        const valueStart = cursor
        while (cursor < end && text[cursor] !== quote) cursor += 1
        value = text.slice(valueStart, cursor)
        if (cursor < end) cursor += 1
      } else {
        const valueStart = cursor
        while (cursor < end && !/\s/u.test(text[cursor] ?? '') && text[cursor] !== '>') cursor += 1
        value = text.slice(valueStart, cursor)
      }
    }
    if (name !== '') attrs[name] = decodeEntities(value)
  }
  return { attrs, selfClosing }
}

const TAG_NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/uy

/** 把整份 JUnit 报告解析成简单元素树（容错；坏片段跳过，不抛）。 */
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
    const parsed = parseAttributes(xml, lt + 1 + name.length, probe)
    cursor = probe + 1
    const element: XmlElement = { name, attrs: parsed.attrs, children: [], text: '' }
    const parent = stack[stack.length - 1]
    if (parent === undefined) break
    if (parsed.selfClosing) parent.element.children.push(element)
    else stack.push({ element, textParts: [] })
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

function junitMessageOf(testcase: XmlElement): string | undefined {
  const childFailures = testcase.children.filter((child) => child.name === 'failure' || child.name === 'error')
  const pieces: string[] = []
  for (const node of childFailures) {
    const type = node.attrs['type']?.trim() ?? ''
    const messageAttr = node.attrs['message']?.trim() ?? ''
    const body = elementText(node).trim()
    let text: string
    if (body !== '') {
      text = body
      if (messageAttr !== '' && !body.includes(messageAttr)) {
        text = `${type !== '' && !body.startsWith(type) ? `${type}: ` : ''}${messageAttr}\n${body}`
      }
    } else if (type !== '' && messageAttr !== '') text = `${type}: ${messageAttr}`
    else if (messageAttr !== '') text = messageAttr
    else if (type !== '') text = type
    else text = 'test failed'
    pieces.push(text)
  }
  if (pieces.length > 0) return failureMessageOf(pieces.join('\n\n'))
  const attr = testcase.attrs['failure']?.trim() ?? ''
  return attr === '' ? undefined : failureMessageOf(attr)
}

function junitCaseOf(element: XmlElement, suitePath: readonly string[]): RawTestResult | undefined {
  const name = element.attrs['name'] ?? ''
  if (name === '') return undefined
  const file = element.attrs['file']
  const timeRaw = element.attrs['time']
  let durationMs: number | undefined
  if (timeRaw !== undefined && timeRaw.trim() !== '') {
    const seconds = Number(timeRaw.trim())
    if (Number.isFinite(seconds) && seconds >= 0) durationMs = Math.round(seconds * 1000)
  }
  const failures = element.children.filter((child) => child.name === 'failure' || child.name === 'error')
  const skipped = element.children.filter((child) => child.name === 'skipped')
  let status: RawTestStatus = 'passed'
  let message: string | undefined
  if (failures.length > 0 || (element.attrs['failure'] !== undefined && element.attrs['failure'] !== '')) {
    status = 'failed'
    message = junitMessageOf(element)
  } else if (skipped.length > 0) {
    status = 'skipped'
    const reason = skipped
      .map((node) => node.attrs['message']?.trim() ?? elementText(node).trim())
      .find((value) => value !== '' && value !== 'true')
    if (reason !== undefined) message = headOf(reason, 1_000)
  }
  return {
    ...(file === undefined || file === '' ? {} : { file }),
    suitePath: [...suitePath],
    name,
    status,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(message === undefined ? {} : { message }),
  }
}

/**
 * 解析 Node 内置 runner 的 JUnit XML 输出（`node --test --test-reporter=junit`）。
 *
 * 保留 `<testsuite>` 嵌套链为 suitePath；文件 attr 原样保留（绝对路径由调用方
 * 转成工作区相对 URI）。空 / 非报告文本返回 `[]`。
 */
export function parseNodeJunit(xml: string): readonly RawTestResult[] {
  if (typeof xml !== 'string' || xml.trim() === '') return []
  const tree = parseXmlTree(xml)
  if (tree === undefined) return []
  const out: RawTestResult[] = []
  const walk = (element: XmlElement, suitePath: readonly string[]): void => {
    if (element.name === 'testcase') {
      const parsed = junitCaseOf(element, suitePath)
      if (parsed !== undefined) out.push(parsed)
      return
    }
    if (element.name === 'testsuite') {
      const name = element.attrs['name']?.trim() ?? ''
      const next = name === '' ? suitePath : [...suitePath, name]
      for (const child of element.children) walk(child, next)
      return
    }
    for (const child of element.children) walk(child, suitePath)
  }
  walk(tree, [])
  return out
}

// ───────────────────────────── Vitest TAP ─────────────────────────────

function tapMessageLine(line: string): string | undefined {
  const message = /^\s+message:\s*(.*)$/u.exec(line)
  if (message !== null) {
    const raw = (message[1] ?? '').trim()
    if (raw === '' || /^[>|][-+]?$/u.test(raw)) return undefined
    if (raw.startsWith('"') || raw.startsWith("'")) {
      try {
        if (raw.startsWith('"')) {
          const parsed: unknown = JSON.parse(raw)
          if (typeof parsed === 'string') return parsed
        }
      } catch {
        // 不是合法 JSON：退回去掉首尾引号。
      }
      return raw.slice(1, raw.endsWith(raw[0] ?? '') ? -1 : undefined)
    }
    return raw
  }
  const error = /^\s+(?:error|Error):\s*(.*)$/u.exec(line)
  if (error !== null) {
    const raw = (error[1] ?? '').trim()
    return raw === '' || /^[>|][-+]?$/u.test(raw) ? undefined : raw
  }
  return undefined
}

interface TapFrame {
  readonly indent: number
  readonly name: string
}

/**
 * 解析 Vitest 的 TAP reporter 输出（`vitest run --reporter=tap`）。
 *
 * 顶层节点是文件（相对 root 的路径），缩进的下级是 suite / test；以缩进而非花括号
 * 行维持层级（`{` / `}` 行只参与文本，不参与结构）。非 `ok` / `not ok` 行、TAP
 * 计划行与诊断文本都忽略（失败用例的 YAML `message:` 会挂到该用例上）。
 */
export function parseVitestTap(tap: string): readonly RawTestResult[] {
  if (typeof tap !== 'string' || tap.trim() === '') return []
  const out: RawTestResult[] = []
  const stack: TapFrame[] = []
  let pendingMessage: { readonly raw: RawTestResult; readonly indent: number; message?: string } | undefined
  const commitPending = (): void => {
    if (pendingMessage === undefined) return
    const { raw, message } = pendingMessage
    pendingMessage = undefined
    if (message !== undefined && message !== '') {
      const index = out.lastIndexOf(raw)
      const failure = failureMessageOf(message)
      if (index !== -1 && failure !== undefined) {
        out[index] = { ...raw, message: failure }
      }
    }
  }
  for (const rawLine of tap.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+$/u, '')
    const testLine = /^(\s*)(ok|not ok)\s+\d+\s+-\s+(.*)$/u.exec(line)
    if (testLine === null) {
      if (pendingMessage !== undefined && line.trim() !== '') {
        const indent = line.length - line.trimStart().length
        if (indent > pendingMessage.indent) {
          const message = tapMessageLine(line)
          if (message !== undefined && pendingMessage.message === undefined) pendingMessage.message = message
        }
      }
      if (line === '}' || line === '})' || line.trim() === '...') {
        // TAP 的收尾行不结束层级（下一个同缩进/更浅的测试行会结束）；但若整个文件
        // 只剩空白则无需处理。这里仅用于清理失败消息收集的挂起状态。
      }
      continue
    }
    commitPending()
    const indentRaw = testLine[1] ?? ''
    const indent = indentRaw.replace(/\t/gu, '    ').length
    const ok = testLine[2] === 'ok'
    let rest = (testLine[3] ?? '').trimEnd()
    let hasChildren = false
    if (rest.endsWith('{')) {
      hasChildren = true
      rest = rest.slice(0, -1).trimEnd()
    }
    let durationMs: number | undefined
    const timeMatch = / # time=([0-9.]+)(ms|s)$/u.exec(rest)
    if (timeMatch !== null) {
      const value = Number(timeMatch[1])
      if (Number.isFinite(value)) {
        durationMs = Math.round(timeMatch[2] === 's' ? value * 1000 : value)
      }
      rest = rest.slice(0, timeMatch.index).trimEnd()
    }
    let skipped = false
    const todoMatch = / # (SKIP|TODO)$/u.exec(rest)
    if (todoMatch !== null) {
      skipped = true
      rest = rest.slice(0, todoMatch.index).trimEnd()
    }
    const name = rest.trim()
    if (name === '') continue
    while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? -1) >= indent) stack.pop()
    if (stack.length === 0) {
      if (hasChildren) {
        stack.push({ indent, name })
        continue
      }
      if (skipped || ok) continue
      // 文件级失败（加载 / 转译失败等）：以文件本身作为结果，id 由 provider 映射到文件项。
      const lookLikeFile = name.includes('/') || /\.[cm]?[jt]sx?$/u.test(name)
      if (!lookLikeFile) continue
      const raw: RawTestResult = {
        file: name,
        suitePath: [],
        name: name.split('/').pop() ?? name,
        status: 'failed',
        ...(durationMs === undefined ? {} : { durationMs }),
        fileLevel: true,
      }
      out.push(raw)
      pendingMessage = { raw, indent }
      continue
    }
    const suitePath = stack.slice(1).map((frame) => frame.name)
    if (hasChildren) {
      stack.push({ indent, name })
      continue
    }
    const status: RawTestStatus = !ok ? 'failed' : skipped ? 'skipped' : 'passed'
    const raw: RawTestResult = {
      file: stack[0]?.name ?? '',
      suitePath,
      name,
      status,
      ...(durationMs === undefined ? {} : { durationMs }),
    }
    out.push(raw)
    if (status === 'failed') pendingMessage = { raw, indent }
  }
  commitPending()
  return out
}
