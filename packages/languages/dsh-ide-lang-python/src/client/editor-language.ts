/**
 * Python 编辑器的 Language Platform v2 贡献（W2 / ADR-0035 §4）。
 *
 * 只负责「编辑器语言面」：语言描述符（文件 → python）、编辑元数据（注释 / 括号 /
 * 自动闭合 / 缩进）、懒加载语法（`@codemirror/lang-python`）、snippet 数据与无 LSP
 * 时的本地结构兜底（正则版大纲 / 折叠）。LSP、运行、调试 provider 不在这里
 * （W5 迁移）；平台组件缺席时客户端入口静默不注册本贡献。
 *
 * 片段事实来源是包根 `snippets/python.json`；客户端 bundle 不能读盘，所以
 * `PYTHON_SNIPPETS` 内联同源数据，两处由 `test/editor-language.test.mjs` 钉住一致。
 */
import { python } from '@codemirror/lang-python'
import type {
  EditorLanguageContribution,
  EditorOutlineItem,
  EditorStructureInput,
  FoldingRange,
  LanguageDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** 一条 Python snippet 定义（结构对齐 `dsh-ide-languages` 的 `SnippetDefinition`）。 */
export interface PythonSnippetDefinition {
  readonly prefix: string | readonly string[]
  readonly body: string | readonly string[]
  readonly description?: string
  readonly scope?: string
}

/** Python 语言描述符：`.py` / `.pyi` 归 `python`。 */
export const PYTHON_LANGUAGE_DESCRIPTOR: LanguageDescriptor = {
  id: 'python',
  name: 'Python',
  fileMatch: { extensions: ['.py', '.pyi'] },
}

/**
 * Python snippet 数据（与 `snippets/python.json` 完全一致的内联副本）。
 *
 * 字段顺序与 JSON 一致；修改时两处同步。
 */
export const PYTHON_SNIPPETS: Readonly<Record<string, PythonSnippetDefinition>> = {
  main: {
    prefix: 'main',
    body: ['if __name__ == "__main__":', '    ${1:main()}'],
    description: 'Python main guard',
    scope: 'python',
  },
  def: {
    prefix: ['def', 'defn'],
    body: ['def ${1:name}(${2:args}):', '    ${3:pass}'],
    description: 'Function definition',
    scope: 'python',
  },
  class: {
    prefix: 'class',
    body: ['class ${1:Name}:', '    def __init__(self, ${2:args}):', '        ${3:pass}'],
    description: 'Class definition',
    scope: 'python',
  },
  for: {
    prefix: 'for',
    body: ['for ${1:item} in ${2:iterable}:', '    ${3:pass}'],
    description: 'For loop',
    scope: 'python',
  },
  if: {
    prefix: 'if',
    body: ['if ${1:condition}:', '    ${2:pass}'],
    description: 'If statement',
    scope: 'python',
  },
  try: {
    prefix: 'try',
    body: ['try:', '    ${1:pass}', 'except ${2:Exception} as ${3:exc}:', '    ${4:pass}'],
    description: 'Try/except block',
    scope: 'python',
  },
  with: {
    prefix: 'with',
    body: ['with ${1:expr} as ${2:name}:', '    ${3:pass}'],
    description: 'With statement',
    scope: 'python',
  },
  'async-def': {
    prefix: 'adef',
    body: ['async def ${1:name}(${2:args}):', '    ${3:pass}'],
    description: 'Async function definition',
    scope: 'python',
  },
}

/** 一个 def/class 块（本地结构兜底用）。 */
interface PythonBlock {
  readonly name: string
  readonly kind: 'function' | 'class'
  readonly headerLine: number
  readonly startCharacter: number
  readonly nameStart: number
  readonly endLine: number
  readonly endCharacter: number
}

/** 行首缩进宽度（tab 按 4 列对齐，空格按 1 列）。 */
function indentWidth(line: string): number {
  let width = 0
  for (const ch of line) {
    if (ch === ' ') width += 1
    else if (ch === '\t') width += 4 - (width % 4)
    else break
  }
  return width
}

/** 扫描全部 def / class 声明，按缩进推断块尾（纯正则降级，不建语法树）。 */
function pythonBlocks(text: string): PythonBlock[] {
  const lines = text.split(/\r?\n/u)
  const blocks: PythonBlock[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const defMatch = /^([ \t]*)(?:async[ \t]+)?def[ \t]+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line)
    const classMatch = defMatch === null ? /^([ \t]*)class[ \t]+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line) : null
    const match = defMatch ?? classMatch
    if (match === null) continue
    const leading = match[1] ?? ''
    const name = match[2] ?? ''
    if (name === '') continue
    const headerLine = index
    const headerIndent = indentWidth(leading)
    let endLine = headerLine
    for (let next = headerLine + 1; next < lines.length; next += 1) {
      const candidate = lines[next] ?? ''
      if (candidate.trim() === '') continue
      if (indentWidth(candidate) <= headerIndent) break
      endLine = next
    }
    const endText = lines[endLine] ?? ''
    const nameStart = match[0].lastIndexOf(name)
    blocks.push({
      name,
      kind: defMatch === null ? 'class' : 'function',
      headerLine,
      startCharacter: leading.length,
      nameStart: nameStart < 0 ? leading.length : nameStart,
      endLine,
      endCharacter: endText.length,
    })
  }
  return blocks
}

/**
 * 本地大纲兜底：按 `def` / `class` 行与缩进块生成 `EditorOutlineItem[]`。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 按出现顺序的大纲条目（行号 0-based，range 覆盖整个缩进块，selectionRange 是名字）。
 */
export function pythonOutline(input: EditorStructureInput): readonly EditorOutlineItem[] {
  return pythonBlocks(input.text).map((block) => ({
    name: block.name,
    kind: block.kind,
    range: {
      start: { line: block.headerLine, character: block.startCharacter },
      end: { line: block.endLine, character: block.endCharacter },
    },
    selectionRange: {
      start: { line: block.headerLine, character: block.nameStart },
      end: { line: block.headerLine, character: block.nameStart + block.name.length },
    },
  }))
}

/**
 * 本地折叠兜底：把跨行的 `def` / `class` 缩进块映射为 CodeMirror/LSP 形状的折叠范围。
 *
 * @param input - `{ languageId, text, uri? }`。
 * @returns 0-based `startLine` / `endLine` 列表（单行块不产出折叠）。
 */
export function pythonFold(input: EditorStructureInput): readonly FoldingRange[] {
  return pythonBlocks(input.text)
    .filter((block) => block.endLine > block.headerLine)
    .map((block) => ({ startLine: block.headerLine, endLine: block.endLine }))
}

/** Python 编辑器语言贡献：编辑元数据、懒加载语法、snippet 路径与结构兜底。 */
export const PYTHON_EDITOR_CONTRIBUTION: EditorLanguageContribution = {
  id: 'python-editor',
  languageId: 'python',
  editing: {
    lineComments: ['#'],
    brackets: [
      { open: '(', close: ')' },
      { open: '[', close: ']' },
      { open: '{', close: '}' },
      { open: '"', close: '"' },
      { open: "'", close: "'" },
    ],
    autoCloseBefore: ')]}:;,',
    wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_',
    tabSize: 4,
    hardTabs: false,
    indent: { unit: 4, useTabs: false, indentOnInput: [':'] },
  },
  syntax: {
    load: async () => ({ extension: python() }),
  },
  snippets: ['snippets/python.json'],
  structure: {
    outline: pythonOutline,
    fold: pythonFold,
  },
}

/** 注册 Python 编辑器语言面所需的最小注册表窄面（避免 import 兄弟包运行时）。 */
export interface PythonEditorLanguageRegistry {
  registerLanguage(descriptor: LanguageDescriptor): () => void
  register(contribution: EditorLanguageContribution): () => void
  /**
   * 可选：按语言注册片段定义（`EditorLanguageRegistry.registerSnippetDefinitions`）。
   * 旧注册表/测试替身没有该方法时跳过，语言描述符与编辑器贡献照常注册。
   */
  registerSnippetDefinitions?(
    languageId: string,
    definitions: Readonly<Record<string, PythonSnippetDefinition>>,
  ): () => void
}

/**
 * 把 Python 的语言描述符、编辑器贡献与片段定义注册到 v2 `EditorLanguageRegistry`。
 *
 * 顺序：语言描述符 → 编辑器贡献 → 片段定义；任一步失败会回滚此前已注册的
 * 部分再抛出。返回的清理闭包逆序注销片段、贡献与语言描述符，可重复调用。
 *
 * @param registry - `devtoolsEditorLanguages` 服务实例（结构兼容）。
 * @returns 幂等的清理闭包：逆序注销片段定义、贡献与语言描述符。
 */
export function registerPythonEditorLanguage(registry: PythonEditorLanguageRegistry): () => void {
  const disposeLanguage = registry.registerLanguage(PYTHON_LANGUAGE_DESCRIPTOR)
  let disposeContribution: (() => void) | undefined
  let disposeSnippets: (() => void) | undefined
  try {
    disposeContribution = registry.register(PYTHON_EDITOR_CONTRIBUTION)
    if (typeof registry.registerSnippetDefinitions === 'function') {
      disposeSnippets = registry.registerSnippetDefinitions('python', PYTHON_SNIPPETS)
    }
  } catch (error) {
    try {
      disposeSnippets?.()
    } catch {
      // 回滚尽力而为，保留原始错误。
    }
    try {
      disposeContribution?.()
    } catch {
      // 回滚尽力而为，保留原始错误。
    }
    disposeLanguage()
    throw error
  }
  let active = true
  return () => {
    if (!active) return
    active = false
    disposeSnippets?.()
    disposeContribution?.()
    disposeLanguage()
  }
}
