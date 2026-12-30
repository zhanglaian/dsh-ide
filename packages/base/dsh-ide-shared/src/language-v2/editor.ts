/**
 * Language Platform v2 —— 编辑器语言贡献契约（ADR-0035 §4）。
 *
 * 按 `languageId` 寻址的客户端注册表；元数据是可被宿主与客户端共同读取的纯数据，
 * 语法加载器只在打开对应语言文件时懒加载。没有贡献/加载失败时回退纯文本。
 */
import type { LanguageId } from './ids.js'
import type { FoldingRange, Position, Range, SelectionRange } from './dto.js'
import { isRange, isRecord } from './dto.js'
import { isSafeRelativePath } from './ids.js'

/** 括号规则（自动闭合 / 匹配）；`open === close` 的单字符表示引号等对称 token。 */
export interface BracketRule {
  readonly open: string
  readonly close: string
}

/** 缩进规则（纯数据；由编辑器通用缩进扩展消费）。 */
export interface IndentRules {
  /** 一个缩进单位：数字 = 空格数，字符串 = 字面缩进（如 "\t"）。 */
  readonly unit?: number | string
  readonly useTabs?: boolean
  /** 输入这些字符时触发缩进。 */
  readonly indentOnInput?: readonly string[]
  /** 输入这些字符时先回退一级缩进。 */
  readonly dedentOnInput?: readonly string[]
  /** 在这些字符前自动缩进。 */
  readonly brackets?: readonly string[]
  /** 行尾继续缩进的模式（受限正则源码）。 */
  readonly continueLine?: readonly string[]
}

/** 编辑元数据（注释、括号、自动闭合、缩进、tab、wordCharacters）。 */
export interface EditorEditingMetadata {
  readonly lineComments?: readonly string[]
  readonly blockComment?: { readonly start: string; readonly end: string }
  readonly brackets?: readonly BracketRule[]
  readonly autoCloseBefore?: string
  readonly wordCharacters?: string
  readonly tabSize?: number
  readonly hardTabs?: boolean
  readonly indent?: IndentRules
}

/**
 * 语法加载结果（CodeMirror LanguageSupport 或通用 tokenizer 适配）。
 *
 * 共享层不依赖 CodeMirror：`extension` 是交给客户端消费层挂载的不透明扩展对象。
 */
export interface EditorSyntaxSupport {
  readonly languageId?: string
  readonly extension: unknown
}

/** 语法贡献：只有被请求时才调用 load。 */
export interface EditorSyntaxContribution {
  readonly load: () => Promise<EditorSyntaxSupport>
}

/** 结构兜底输入（纯文本 + 语言 id）。 */
export interface EditorStructureInput {
  readonly languageId: LanguageId
  readonly uri?: string
  readonly text: string
}

/** 大纲条目（本地兜底）。 */
export interface EditorOutlineItem {
  readonly name: string
  readonly kind?: string
  readonly detail?: string
  readonly range: Range
  readonly selectionRange?: Range
}

/** 扩展选择输入。 */
export interface EditorSelectionInput extends EditorStructureInput {
  readonly positions: readonly Position[]
}

/** 本地结构兜底（大纲 / 折叠 / 扩展选择；无 LSP 也工作）。 */
export interface EditorStructureContribution {
  outline?(input: EditorStructureInput): readonly EditorOutlineItem[] | Promise<readonly EditorOutlineItem[]>
  fold?(input: EditorStructureInput): readonly FoldingRange[] | Promise<readonly FoldingRange[]>
  selection?(input: EditorSelectionInput): readonly SelectionRange[] | undefined | Promise<readonly SelectionRange[] | undefined>
}

/** 嵌入/注入语言贡献（由语言自己的贡献组合；核心不保存注入表）。 */
export interface EmbeddedLanguageContribution {
  readonly languageIds: readonly LanguageId[]
  readonly configure?: () => Promise<unknown>
}

/** 一个语言的编辑器贡献。 */
export interface EditorLanguageContribution {
  readonly id: string
  readonly languageId: LanguageId
  readonly editing?: EditorEditingMetadata
  readonly syntax?: EditorSyntaxContribution
  readonly snippets?: readonly string[]
  readonly structure?: EditorStructureContribution
  readonly embedded?: EmbeddedLanguageContribution
}

/** 校验编辑元数据形状；返回第一处问题或 undefined。 */
export function editorEditingProblem(editing: unknown): string | undefined {
  if (!isRecord(editing)) return 'editing must be an object'
  for (const key of ['lineComments', 'brackets'] as const) {
    const value = editing[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) return `editing.${key} must be an array`
    if (key === 'lineComments') {
      if (!value.every((item) => typeof item === 'string' && item.length > 0)) {
        return 'editing.lineComments must contain non-empty strings'
      }
    } else if (!value.every((item) => isRecord(item) && typeof item.open === 'string' && typeof item.close === 'string' && item.open.length > 0 && item.close.length > 0)) {
      return 'editing.brackets must contain { open, close } rules'
    }
  }
  if (editing.blockComment !== undefined) {
    if (!isRecord(editing.blockComment) || typeof editing.blockComment.start !== 'string' || typeof editing.blockComment.end !== 'string' || editing.blockComment.start.length === 0 || editing.blockComment.end.length === 0) {
      return 'editing.blockComment must be { start, end } with non-empty strings'
    }
  }
  for (const key of ['autoCloseBefore', 'wordCharacters'] as const) {
    if (editing[key] !== undefined && typeof editing[key] !== 'string') return `editing.${key} must be a string`
  }
  if (editing.tabSize !== undefined && (typeof editing.tabSize !== 'number' || !Number.isInteger(editing.tabSize) || editing.tabSize < 1 || editing.tabSize > 16)) {
    return 'editing.tabSize must be an integer between 1 and 16'
  }
  if (editing.hardTabs !== undefined && typeof editing.hardTabs !== 'boolean') return 'editing.hardTabs must be a boolean'
  if (editing.indent !== undefined) {
    const indent = editing.indent
    if (!isRecord(indent)) return 'editing.indent must be an object'
    if (indent.unit !== undefined && (typeof indent.unit !== 'string' && (typeof indent.unit !== 'number' || indent.unit < 0))) {
      return 'editing.indent.unit must be a non-negative number or a string'
    }
    if (indent.useTabs !== undefined && typeof indent.useTabs !== 'boolean') return 'editing.indent.useTabs must be a boolean'
    for (const key of ['indentOnInput', 'dedentOnInput', 'brackets', 'continueLine'] as const) {
      const value = indent[key]
      if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === 'string'))) {
        return `editing.indent.${key} must be an array of strings`
      }
    }
  }
  return undefined
}

/**
 * 校验 EditorLanguageContribution 的静态形状。
 *
 * @returns 第一处问题的人话；合法时 undefined。
 */
export function editorContributionProblem(contribution: EditorLanguageContribution): string | undefined {
  if (typeof contribution !== 'object' || contribution === null) return 'editor contribution must be an object'
  if (typeof contribution.id !== 'string' || contribution.id.trim() === '') return 'editor contribution needs a non-empty id'
  if (typeof contribution.languageId !== 'string' || contribution.languageId.trim() === '') {
    return `editor contribution "${contribution.id}" needs a non-empty languageId`
  }
  if (contribution.editing !== undefined) {
    const problem = editorEditingProblem(contribution.editing)
    if (problem !== undefined) return `editor contribution "${contribution.id}": ${problem}`
  }
  if (contribution.syntax !== undefined) {
    if (!isRecord(contribution.syntax) || typeof contribution.syntax.load !== 'function') {
      return `editor contribution "${contribution.id}" syntax must provide load()`
    }
  }
  if (contribution.snippets !== undefined) {
    if (!Array.isArray(contribution.snippets) || !contribution.snippets.every((path) => isSafeRelativePath(path))) {
      return `editor contribution "${contribution.id}" snippets must be safe relative paths`
    }
  }
  if (contribution.structure !== undefined) {
    if (!isRecord(contribution.structure)) return `editor contribution "${contribution.id}" structure must be an object`
    for (const key of ['outline', 'fold', 'selection'] as const) {
      if (contribution.structure[key] !== undefined && typeof contribution.structure[key] !== 'function') {
        return `editor contribution "${contribution.id}" structure.${key} must be a function`
      }
    }
  }
  if (contribution.embedded !== undefined) {
    if (!isRecord(contribution.embedded) || !Array.isArray(contribution.embedded.languageIds) || !contribution.embedded.languageIds.every((id) => typeof id === 'string' && id.trim() !== '')) {
      return `editor contribution "${contribution.id}" embedded.languageIds must be an array of language ids`
    }
  }
  return undefined
}

/** 校验轮廓/折叠条目形状（结构兜底返回值；纯函数供 UI 与测试复用）。 */
export function isOutlineItem(value: unknown): value is EditorOutlineItem {
  return isRecord(value) && typeof value.name === 'string' && isRange(value.range)
}
