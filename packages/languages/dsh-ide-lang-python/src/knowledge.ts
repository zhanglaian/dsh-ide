/**
 * Python 知识 provider（Language Platform v2，W6）。
 *
 * 提供两类只读知识：
 * - `docs`：内置的 Python 官方文档 / 标准库 / 调试与测试主题条目（外部 URL 来源）；
 * - `context`：基于宿主注入的 `WorkspaceReadPort` 按本次调用上下文根（`ctx.root`，
 *   知识服务填入 `request.root`；缺失时回退 `request.root`）读取当前文件，抽取模块
 *   docstring 首段与顶层 `def` / `class` 的名称与行范围，供 Agent 引用。多根工作区下
 *   同名 URI 按根隔离，不会跨根读文件。
 *
 * 边界：provider 自己不做文件 IO，只使用构造时注入的 `workspace` 端口（宿主用
 * `platform.portsFor(providerId)` 按 manifest 权限裁剪后传入）；没有端口 / 文件不可读时
 * 安静返回空数组。不拼 prompt，不注册工具。
 */
import type {
  KnowledgeContextRequest,
  KnowledgeDocsRequest,
  KnowledgeEntry,
  KnowledgeProvider,
  Position,
  ProviderCallContext,
  ProviderId,
  Range,
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { makeProviderId } from '@zhangzhian/dsh-ide-shared/language-v2'

/** Python 知识 provider 选项。 */
export interface PythonKnowledgeOptions {
  /** 语言包 id（用于 canonical provider id）；默认 `python`。 */
  readonly packId?: string
  /** 宿主注入的工作区只读端口；缺失时 `context` 返回空数组。 */
  readonly workspace?: WorkspaceReadPort
  /** 时钟（毫秒）；默认 `Date.now`。 */
  readonly now?: () => number
}

interface PythonDocTopic {
  readonly title: string
  readonly url: string
  readonly content: string
  readonly keywords: readonly string[]
}

/** 内置主题：只写通用、可从官方文档核对的说明；API 细节留给官方页面。 */
const PYTHON_DOC_TOPICS: readonly PythonDocTopic[] = [
  {
    title: 'Python 官方教程（Tutorial）',
    url: 'https://docs.python.org/3/tutorial/index.html',
    content: '官方教程入口：语言基础、控制流、数据结构、模块、输入输出、错误与异常、类与标准库概览。',
    keywords: ['tutorial', '教程', '入门', 'basics', '基础', 'learn', '学习'],
  },
  {
    title: 'Python 标准库参考（Library Reference）',
    url: 'https://docs.python.org/3/library/index.html',
    content: '标准库参考入口：内置函数、内置类型与标准库模块的官方文档索引；查找模块、函数与类型说明时从这里检索。',
    keywords: ['library', 'standard library', 'stdlib', '标准库', 'module', '模块', 'api', 'reference', '参考', '内置函数'],
  },
  {
    title: 'Python 语言参考（Language Reference）',
    url: 'https://docs.python.org/3/reference/index.html',
    content: '语言参考：语法、数据模型、执行模型、导入系统等语言定义的官方说明。',
    keywords: ['reference', '语言参考', 'syntax', '语法', 'data model', '数据模型', 'import', '导入', 'semantics', '语义'],
  },
  {
    title: 'Python 错误与异常（Errors and Exceptions）',
    url: 'https://docs.python.org/3/tutorial/errors.html',
    content: '教程章节：异常处理语法（try / except / else / finally）、常见异常与自定义异常的官方说明。',
    keywords: ['error', 'errors', 'exception', 'exceptions', '异常', '错误', '报错', 'try', 'except', 'finally', 'traceback'],
  },
  {
    title: 'pdb —— Python 调试器',
    url: 'https://docs.python.org/3/library/pdb.html',
    content: '标准库调试器 pdb 的官方文档：设置断点、单步执行、查看调用栈与变量等交互式调试命令。',
    keywords: ['debug', 'debugger', 'pdb', '调试', '断点', 'breakpoint', 'stack', '调用栈', '单步'],
  },
  {
    title: 'unittest —— 单元测试框架',
    url: 'https://docs.python.org/3/library/unittest.html',
    content: '标准库 unittest 测试框架文档：测试用例、断言、测试套件与测试运行器。',
    keywords: ['test', 'testing', 'unittest', '测试', '单元测试', 'assert', '断言'],
  },
  {
    title: 'logging —— 日志',
    url: 'https://docs.python.org/3/library/logging.html',
    content: '标准库 logging 日志模块文档：日志级别、Logger、Handler 与 Formatter 的使用与配置。',
    keywords: ['logging', 'log', 'logger', '日志', '日志级别', 'handler', 'formatter'],
  },
  {
    title: 'venv —— 虚拟环境',
    url: 'https://docs.python.org/3/library/venv.html',
    content: '标准库 venv 虚拟环境模块文档：在项目目录中创建与管理隔离的 Python 运行环境。',
    keywords: ['venv', 'virtualenv', 'virtual environment', 'virtual', 'environment', 'env', '虚拟环境', '环境', '隔离'],
  },
  {
    title: 'Python 命令行与环境变量',
    url: 'https://docs.python.org/3/using/cmdline.html',
    content: '解释器命令行与环境变量文档：Python 命令的常用选项与 PYTHON* 环境变量的官方说明。',
    keywords: ['command line', 'cmdline', 'cli', '命令行', 'interpreter', '解释器', 'environment', '环境变量', 'env', 'options', '参数'],
  },
  {
    title: 'typing —— 类型提示支持',
    url: 'https://docs.python.org/3/library/typing.html',
    content: '标准库 typing 模块文档：类型注解、泛型与类型别名的标准库支持。',
    keywords: ['typing', 'type', 'types', '类型', '类型注解', 'type hints', 'annotation', '泛型', 'generic'],
  },
  {
    title: 'asyncio —— 异步 I/O',
    url: 'https://docs.python.org/3/library/asyncio.html',
    content: '标准库 asyncio 文档：事件循环、协程、任务与异步 I/O 的官方说明。',
    keywords: ['asyncio', 'async', 'await', '异步', '协程', 'coroutine', 'event loop', '事件循环'],
  },
  {
    title: 'json —— JSON 编解码',
    url: 'https://docs.python.org/3/library/json.html',
    content: '标准库 json 模块文档：JSON 数据的序列化与反序列化，以及读写文件的辅助函数。',
    keywords: ['json', 'encode', 'decode', '序列化', '反序列化', 'dumps', 'loads'],
  },
]

/**
 * 创建 Python 知识 provider。
 *
 * @param options - 语言包 id、工作区只读端口与时钟。
 * @returns 满足 shared `KnowledgeProvider` 契约的实现（role `knowledge`，语言 `python`）。
 */
export function createPythonKnowledgeProvider(options: PythonKnowledgeOptions = {}): KnowledgeProvider {
  const id: ProviderId = makeProviderId(options.packId ?? 'python', 'knowledge')
  const workspace = options.workspace
  const now = options.now ?? Date.now

  return {
    id,
    role: 'knowledge',
    name: 'Python knowledge',
    scope: 'language',
    languages: ['python'],
    capabilities: ['docs', 'context'],

    async docs(request: KnowledgeDocsRequest, ctx: ProviderCallContext): Promise<readonly KnowledgeEntry[]> {
      if (request.languageId !== undefined && request.languageId !== 'python') return []
      const matched = matchTopics(request.query)
      const limit = effectiveLimit(request.limit, matched.length)
      const timestamp = new Date(now()).toISOString()
      const entries = matched.slice(0, limit).map((topic): KnowledgeEntry => ({
        providerId: id,
        source: { kind: 'external', url: topic.url },
        languageId: 'python',
        scope: 'python',
        title: topic.title,
        content: topic.content,
        kind: 'doc',
        timestamp,
      }))
      ctx.log('debug', `docs: ${String(entries.length)} of ${String(matched.length)} topic(s)`)
      return entries
    },

    async context(request: KnowledgeContextRequest, ctx: ProviderCallContext): Promise<readonly KnowledgeEntry[]> {
      if (request.languageId !== undefined && request.languageId !== 'python') return []
      if (workspace === undefined) {
        ctx.log('debug', 'context: no workspace port is available')
        return []
      }
      const uri = request.uri
      if (uri === undefined || uri === '') {
        ctx.log('debug', 'context: no uri supplied')
        return []
      }
      let text: string | undefined
      try {
        const root =
          typeof ctx.root === 'string' && ctx.root !== '' ? ctx.root : request.root
        text = await workspace.readFile(uri, root)
      } catch (error) {
        ctx.log('warn', `context: failed to read ${uri}: ${error instanceof Error ? error.message : String(error)}`)
        return []
      }
      if (text === undefined) {
        ctx.log('debug', `context: ${uri} is not readable`)
        return []
      }

      const timestamp = new Date(now()).toISOString()
      const moduleDoc = extractModuleDocstring(text)
      const symbols = extractTopLevelSymbols(text)
      const moduleEntry: KnowledgeEntry | undefined =
        moduleDoc === undefined
          ? undefined
          : {
              providerId: id,
              source: { kind: 'file', uri },
              languageId: 'python',
              scope: 'python',
              title: 'module docstring',
              content: moduleDoc.summary,
              uri,
              range: moduleDoc.range,
              kind: 'context',
              timestamp,
            }
      const symbolEntries: KnowledgeEntry[] = symbols.map((symbol) => ({
        providerId: id,
        source: { kind: 'file', uri },
        languageId: 'python',
        scope: 'python',
        title: symbol.title,
        content: symbol.signature,
        uri,
        range: symbol.range,
        kind: 'context',
        timestamp,
      }))

      const ordered: KnowledgeEntry[] = []
      const position = request.position
      if (position !== undefined) {
        let hitIndex = -1
        for (let index = 0; index < symbolEntries.length; index += 1) {
          const candidate = symbolEntries[index]
          if (candidate?.range !== undefined && positionInRange(position, candidate.range)) {
            hitIndex = index
            break
          }
        }
        const hit = symbolEntries[hitIndex]
        if (hit !== undefined) ordered.push(hit)
        if (moduleEntry !== undefined) ordered.push(moduleEntry)
        symbolEntries.forEach((entry, index) => {
          if (index !== hitIndex) ordered.push(entry)
        })
      } else {
        if (moduleEntry !== undefined) ordered.push(moduleEntry)
        ordered.push(...symbolEntries)
      }

      const limit = effectiveLimit(request.limit, ordered.length)
      const entries = ordered.slice(0, limit)
      ctx.log('debug', `context: ${String(entries.length)} of ${String(ordered.length)} entry(ies) for ${uri}`)
      return entries
    },
  }
}

function effectiveLimit(limit: number | undefined, total: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return total
  return Math.max(0, Math.min(Math.floor(limit), total))
}

function matchTopics(query: string | undefined): readonly PythonDocTopic[] {
  const normalized = (query ?? '').trim().toLowerCase()
  if (normalized === '') return PYTHON_DOC_TOPICS
  const tokens = normalized.split(/\s+/u).filter((token) => token !== '')
  return PYTHON_DOC_TOPICS.filter((topic) => {
    const haystack =
      `python\n${topic.title}\n${topic.content}\n${topic.url}\n${topic.keywords.join(' ')}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

interface ModuleDocstring {
  readonly summary: string
  readonly range: Range
}

interface TopLevelSymbol {
  readonly title: string
  readonly signature: string
  readonly range: Range
}

interface ScanState {
  triple: string | null
  depth: number
}

function linesOf(text: string): string[] {
  return text.replace(/\r\n?/gu, '\n').split('\n')
}

/** 找同一行内未转义的分隔符；`from` 之前的反斜杠不计入转义。 */
function findClosingDelimiter(line: string, from: number, delimiter: string): number {
  if (delimiter === '') return -1
  let index = line.indexOf(delimiter, from)
  while (index !== -1) {
    let backslashes = 0
    for (let cursor = index - 1; cursor >= from && line[cursor] === '\\'; cursor -= 1) backslashes += 1
    if (backslashes % 2 === 0) return index
    index = line.indexOf(delimiter, index + 1)
  }
  return -1
}

/** docstring 首段：跳过开头空行，取到第一个空行为止，行内空白折叠为单空格。 */
function firstParagraph(raw: string): string {
  const lines = raw.replace(/\r\n?/gu, '\n').split('\n')
  const paragraph: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '') {
      if (paragraph.length > 0) break
      continue
    }
    paragraph.push(trimmed)
  }
  return paragraph.join(' ').trim()
}

/**
 * 抽取模块第一条语句是字符串字面量时的 docstring 首段与行范围。
 * 只识别普通 / raw / unicode 前缀（不识别 f-string）；找不到闭合引号或首段为空则返回 undefined。
 */
function extractModuleDocstring(text: string): ModuleDocstring | undefined {
  const lines = linesOf(text)
  let startLine = 0
  while (startLine < lines.length) {
    const trimmed = (lines[startLine] ?? '').trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      startLine += 1
      continue
    }
    break
  }
  if (startLine >= lines.length) return undefined
  const firstLine = lines[startLine] ?? ''
  const match = /^([rRuU])?("""|'''|"|')/u.exec(firstLine)
  if (match === null) return undefined
  const prefixLength = match[1]?.length ?? 0
  const delimiter = match[2] ?? ''
  if (delimiter === '') return undefined
  const contentStart = prefixLength + delimiter.length

  let raw: string
  let endLine: number
  let endCharacter: number
  if (delimiter.length === 1) {
    const closing = findClosingDelimiter(firstLine, contentStart, delimiter)
    if (closing === -1) return undefined
    raw = firstLine.slice(contentStart, closing)
    endLine = startLine
    endCharacter = closing + 1
  } else {
    const parts: string[] = []
    let closingLine = -1
    let closingIndex = -1
    for (let index = startLine; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const from = index === startLine ? contentStart : 0
      const closing = findClosingDelimiter(line, from, delimiter)
      if (closing !== -1) {
        parts.push(line.slice(from, closing))
        closingLine = index
        closingIndex = closing
        break
      }
      parts.push(line.slice(from))
    }
    if (closingLine === -1) return undefined
    raw = parts.join('\n')
    endLine = closingLine
    endCharacter = closingIndex + delimiter.length
  }

  const summary = firstParagraph(raw)
  if (summary === '') return undefined
  return {
    summary,
    range: {
      start: { line: startLine, character: 0 },
      end: { line: endLine, character: endCharacter },
    },
  }
}

/** 仅在行首（0 缩进）识别顶层 `def` / `async def` / `class`。 */
function topLevelDefinition(line: string): { readonly title: string } | null {
  const defMatch = /^(async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(line)
  if (defMatch !== null) {
    const prefix = defMatch[1] === undefined ? '' : 'async '
    return { title: `${prefix}def ${defMatch[2] ?? ''}` }
  }
  const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line)
  if (classMatch !== null) return { title: `class ${classMatch[1] ?? ''}` }
  return null
}

/**
 * 推进跨行状态：三引号字符串与括号深度。单行字符串、`#` 注释不改变跨行状态。
 */
function advancePythonState(line: string, state: ScanState): void {
  let index = 0
  while (index < line.length) {
    if (state.triple !== null) {
      const closing = line.indexOf(state.triple, index)
      if (closing === -1) return
      let backslashes = 0
      for (let cursor = closing - 1; cursor >= index && line[cursor] === '\\'; cursor -= 1) backslashes += 1
      if (backslashes % 2 === 1) {
        index = closing + 1
        continue
      }
      index = closing + state.triple.length
      state.triple = null
      continue
    }
    const char = line[index] ?? ''
    if (char === '#') return
    if (char === '"' || char === "'") {
      const triple = char.repeat(3)
      if (line.startsWith(triple, index)) {
        state.triple = triple
        index += 3
        continue
      }
      let cursor = index + 1
      let closed = false
      while (cursor < line.length) {
        const current = line[cursor] ?? ''
        if (current === '\\') {
          cursor += 2
          continue
        }
        if (current === char) {
          cursor += 1
          closed = true
          break
        }
        cursor += 1
      }
      index = closed ? cursor : line.length
      continue
    }
    if (char === '(' || char === '[' || char === '{') state.depth += 1
    else if (char === ')' || char === ']' || char === '}') state.depth = state.depth > 0 ? state.depth - 1 : 0
    index += 1
  }
}

/**
 * 抽取顶层 `def` / `async def` / `class` 及其块范围（0-based，end 为最后一行行尾）。
 *
 * 行范围从定义行起到下一个顶层语句（0 缩进、非空、非注释）之前的最后一个内容行；
 * 三引号字符串与跨行括号内的 0 缩进行不会被误判为块结束。
 */
function extractTopLevelSymbols(text: string): readonly TopLevelSymbol[] {
  const lines = linesOf(text)
  const state: ScanState = { triple: null, depth: 0 }
  const symbols: TopLevelSymbol[] = []
  let pending: { title: string; signature: string; startLine: number; lastContentLine: number } | null = null

  const finalize = (): void => {
    if (pending === null) return
    const lastLine = lines[pending.lastContentLine] ?? ''
    symbols.push({
      title: pending.title,
      signature: pending.signature,
      range: {
        start: { line: pending.startLine, character: 0 },
        end: { line: pending.lastContentLine, character: lastLine.length },
      },
    })
    pending = null
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const trimmed = line.trim()
    const atTopLevel = state.triple === null && state.depth === 0
    if (pending !== null) {
      if (atTopLevel) {
        if (trimmed === '' || trimmed.startsWith('#')) {
          // 空行 / 注释：既不算块内容，也不触发块结束。
        } else if (line.startsWith(' ') || line.startsWith('\t')) {
          pending.lastContentLine = index
        } else {
          finalize()
        }
      } else {
        pending.lastContentLine = index
      }
    }
    if (pending === null && atTopLevel) {
      const definition = topLevelDefinition(line)
      if (definition !== null) {
        pending = {
          title: definition.title,
          signature: trimmed,
          startLine: index,
          lastContentLine: index,
        }
      }
    }
    advancePythonState(line, state)
  }
  finalize()
  return symbols
}

/** 0-based 位置是否落在半开 [start, end] 的块范围里（含最后一行行尾）。 */
function positionInRange(position: Position, range: Range): boolean {
  const afterStart =
    position.line > range.start.line ||
    (position.line === range.start.line && position.character >= range.start.character)
  const beforeEnd =
    position.line < range.end.line ||
    (position.line === range.end.line && position.character <= range.end.character)
  return afterStart && beforeEnd
}
