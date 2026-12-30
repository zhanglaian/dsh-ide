/**
 * Language Platform v2 编辑器语言贡献 → CodeMirror 消费层（ADR-0035 §4 / W2）。
 *
 * `dsh-ide-files` 与 `dsh-ide-languages` 是两个客户端 bundle，不能互相 import
 * 运行时值。这里只接收结构化的注册表实例（`EditorLanguageRegistryLike`）与
 * shared 契约类型，把语言贡献里的编辑元数据转换成 CodeMirror 扩展，并在真正
 * 打开文件时懒加载语法。
 *
 * 约定：
 * - 没有注册表 / 没有贡献 / 语法加载失败（resolveFile 抛错、loadSyntax 返回
 *   undefined 或 reject）一律返回 `[]`（纯文本），绝不向调用方抛出；
 * - 不按语言 id 写分支：所有行为只来自贡献对象；
 * - `editingExtensions` 是纯函数：仅用 CodeMirror 的 facet 与输入扩展，不依赖
 *   EditorView / DOM，可在 Node 下用 EditorState 验证。
 */
import {
  closeBrackets,
  closeBracketsKeymap,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from '@codemirror/autocomplete'
import { indentOnInput, indentUnit } from '@codemirror/language'
import { EditorState, type Extension, type TransactionSpec } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import type {
  CompletionItem,
  EditorEditingMetadata,
  EditorLanguageContribution,
  EditorStructureContribution,
  EditorSyntaxSupport,
  LanguageDescriptor,
  LanguageId,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/**
 * 文件解析结果的结构形状（与 `EditorLanguageRegistry.resolveFile` 对齐）。
 * 不用 import 语言包运行时，只按结构消费。
 */
export interface EditorFileResolutionLike {
  readonly descriptor?: LanguageDescriptor
  readonly contribution?: EditorLanguageContribution
}

/**
 * 文件编辑器实际消费的注册表窄面（`ctx.get('devtoolsEditorLanguages')` 的实例
 * 结构兼容）。`resolveFile` 封装了统一的文件 → 语言解析。
 */
export interface EditorLanguageRegistryLike {
  resolveFile(file: string, firstLine?: string): EditorFileResolutionLike
  get(languageId: LanguageId): EditorLanguageContribution | undefined
  loadSyntax(languageId: LanguageId): Promise<EditorSyntaxSupport | undefined>
  /** 可选：全部已注册语言描述符（`EditorLanguageRegistry.languages()`）。 */
  languages?(): readonly LanguageDescriptor[]
  /** 可选：全部已注册编辑器贡献（`EditorLanguageRegistry.list()`）。 */
  list?(): readonly EditorLanguageContribution[]
  /**
   * 可选：注册表变化通知（含语法加载状态变化）。消费层只关心内容 revision 变化，
   * 会再用 `getRevision()` 过滤语法状态通知。
   */
  subscribe?(listener: () => void): () => void
  /** 可选：注册表内容 revision（注册/注销语言或贡献时递增）。 */
  getRevision?(): number
  /** 可选：按语言取本地结构贡献（v2 地图/折叠兜底用）。 */
  structureOf?(languageId: LanguageId): EditorStructureContribution | undefined
  /** 可选：按语言取已展开的片段补全项（v2 snippet 补全用）。 */
  snippetCompletions?(languageId: LanguageId): readonly CompletionItem[]
}

/**
 * 片段补全消费的注册表窄面（`EditorLanguageRegistry.snippetCompletions`）。
 *
 * `snippetCompletions(languageId)` 返回**已可应用**的共享 `CompletionItem[]`：
 * `insertText` 是展开后的纯文本（registry 负责展开，files 不 import 语言包运行时），
 * `data.cursorOffset` 给出首个占位符的初始光标偏移，`data.selectionEndOffset`
 * 可选地给出该占位符默认文本的结束偏移（两者缺省时落文本末尾）。
 */
export interface SnippetCompletionRegistryLike {
  snippetCompletions?(languageId: LanguageId): readonly CompletionItem[]
}

/** 还需按文件名解析语言 id 的片段注册表窄面。 */
export interface SnippetFileRegistryLike extends SnippetCompletionRegistryLike {
  resolveFile(file: string, firstLine?: string): EditorFileResolutionLike
}

/** CodeMirror `closeBrackets` 的括号配对（与 @codemirror/autocomplete 保持一致）。 */
const DEFAULT_CLOSING_PAIRS: readonly string[] = ['()', '[]', '{}', '<>', '«»', '»«', '［］', '｛｝']

/**
 * CodeMirror `closeBrackets` 对某个开括号推导出的闭括号；未知符号返回 undefined。
 * 只把能正确推导的元数据括号交给 `closeBrackets`，避免自定义 close 与 CM 默认冲突。
 */
function closingForOpen(open: string): string | undefined {
  const first = [...open][0]
  if (first === undefined) return undefined
  for (const pair of DEFAULT_CLOSING_PAIRS) {
    const chars = [...pair]
    if (chars[0] === first) return chars[1]
  }
  return undefined
}

/**
 * 元数据的括号规则 → CodeMirror `closeBrackets` 的 `brackets` 配置。
 *
 * 同时接受两类规则：
 * - 成对括号（`open` / `close` 不同，且与 CodeMirror 默认成对表一致），如 `()`；
 * - 对称 token（`open === close` 的单字符，如 `"`、`'`、`` ` ``）：CodeMirror
 *   的 `closeBrackets` 支持这种 `handleSame` 语义，输入引号时自动补对并在中间
 *   落下光标。多字符对称规则不接受（CodeMirror 只按首字符推导闭合）。
 *
 * 不符合两类规则的条目安静跳过，避免语言包写错规则时把整个括号配置带坏。
 */
function closeBracketTokens(editing: EditorEditingMetadata): string[] | undefined {
  if (!Array.isArray(editing.brackets)) return undefined
  const tokens = editing.brackets
    .filter(
      (rule) =>
        typeof rule === 'object' &&
        rule !== null &&
        typeof rule.open === 'string' &&
        rule.open.length > 0 &&
        typeof rule.close === 'string' &&
        ((rule.open === rule.close && [...rule.open].length === 1) || closingForOpen(rule.open) === rule.close),
    )
    .map((rule) => rule.open)
  return tokens.length > 0 ? tokens : undefined
}

/** 元数据的括号/自动闭合规则 → `closeBrackets` 的 language data 配置。 */
function closeBracketsConfigOf(
  editing: EditorEditingMetadata,
): { readonly brackets?: readonly string[]; readonly before?: string } | undefined {
  const brackets = closeBracketTokens(editing)
  const before = typeof editing.autoCloseBefore === 'string' ? editing.autoCloseBefore : undefined
  if (brackets === undefined && before === undefined) return undefined
  return {
    ...(brackets === undefined ? {} : { brackets }),
    ...(before === undefined ? {} : { before }),
  }
}

/** 元数据的注释规则 → CodeMirror `commentTokens` language data。 */
function commentTokensOf(
  editing: EditorEditingMetadata,
): { readonly line?: string; readonly block?: { readonly open: string; readonly close: string } } | undefined {
  const line = Array.isArray(editing.lineComments)
    ? editing.lineComments.find((item) => typeof item === 'string' && item.length > 0)
    : undefined
  const block = editing.blockComment
  const validBlock =
    block !== undefined &&
    typeof block.start === 'string' &&
    block.start.length > 0 &&
    typeof block.end === 'string' &&
    block.end.length > 0
  if (line === undefined && !validBlock) return undefined
  return {
    ...(line === undefined ? {} : { line }),
    ...(validBlock ? { block: { open: block.start, close: block.end } } : {}),
  }
}

/** 把字面触发字符转成行尾匹配的正则（如 `:` → `/:$/`）。 */
function literalTriggerPattern(trigger: string): RegExp | undefined {
  if (trigger.length === 0) return undefined
  const escaped = trigger.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  try {
    return new RegExp(`${escaped}$`, 'u')
  } catch {
    return undefined
  }
}

/** 把受限正则源码编译成 RegExp；非法或空源码跳过（不抛）。 */
function sourcePattern(source: string): RegExp | undefined {
  if (source.length === 0) return undefined
  try {
    return new RegExp(source, 'u')
  } catch {
    return undefined
  }
}

/**
 * 缩进触发规则 → 交给 `indentOnInput()` 消费的 RegExp 列表。
 *
 * `indentOnInput` / `dedentOnInput` 的条目按字面触发字符处理（行尾匹配）；
 * `continueLine` 的条目按受限正则源码处理。空串/非法正则安静跳过。
 */
function indentTriggerPatterns(editing: EditorEditingMetadata): RegExp[] {
  const indent = editing.indent
  if (indent === undefined) return []
  const patterns: RegExp[] = []
  for (const trigger of indent.indentOnInput ?? []) {
    if (typeof trigger !== 'string') continue
    const pattern = literalTriggerPattern(trigger)
    if (pattern !== undefined) patterns.push(pattern)
  }
  for (const trigger of indent.dedentOnInput ?? []) {
    if (typeof trigger !== 'string') continue
    const pattern = literalTriggerPattern(trigger)
    if (pattern !== undefined) patterns.push(pattern)
  }
  for (const source of indent.continueLine ?? []) {
    if (typeof source !== 'string') continue
    const pattern = sourcePattern(source)
    if (pattern !== undefined) patterns.push(pattern)
  }
  return patterns
}

/**
 * 缩进单位 → CodeMirror `indentUnit` 值。
 *
 * - `indent.unit` 是字符串：必须是纯空白（全空格或全 tab），否则忽略；
 * - 否则 `useTabs: true` → `"\t"`；
 * - 否则 `unit` 是正数 → 对应个数的空格；
 * - 都没有 → undefined（让编辑器沿用原有推断/默认）。
 */
function indentUnitStringOf(editing: EditorEditingMetadata): string | undefined {
  const indent = editing.indent
  if (indent === undefined) return undefined
  const unit = indent.unit
  if (typeof unit === 'string') {
    if (/^(?: +|\t+)$/u.test(unit)) return unit
  }
  if (indent.useTabs === true) return '\t'
  if (typeof unit === 'number' && Number.isFinite(unit) && unit > 0 && Number.isInteger(unit)) {
    return ' '.repeat(unit)
  }
  return undefined
}

/**
 * 把编辑器语言贡献的编辑元数据转换成 CodeMirror 扩展（纯函数，无语言分支）。
 *
 * - `indent.unit` / `useTabs` → `indentUnit` facet；
 * - `tabSize` → `EditorState.tabSize` facet；
 * - `lineComments` / `blockComment` → `EditorState.languageData` 的 `commentTokens`；
 * - `brackets` / `autoCloseBefore` → language data 的 `closeBrackets` 配置 +
 *   `closeBrackets()` 输入处理 + `closeBracketsKeymap` 键位；
 * - `wordCharacters` → language data 的 `wordChars`（补全/分词使用）；
 * - `indent.indentOnInput` / `dedentOnInput` / `continueLine` → language data 的
 *   `indentOnInput` 正则 + `indentOnInput()` 事务过滤器。
 *
 * 没有任何可消费字段时返回空数组；容错：非法值（如 `"x"` 缩进单位、坏正则）
 * 被跳过而不是抛出。
 *
 * @param editing - 贡献里的编辑元数据（纯数据）。
 * @returns CodeMirror 扩展数组；空数组表示不附加任何编辑行为。
 */
export function editingExtensions(editing: EditorEditingMetadata): Extension[] {
  if (editing === undefined || editing === null || typeof editing !== 'object') return []
  const extensions: Extension[] = []

  const indentUnitText = indentUnitStringOf(editing)
  if (indentUnitText !== undefined) extensions.push(indentUnit.of(indentUnitText))

  if (
    typeof editing.tabSize === 'number' &&
    Number.isInteger(editing.tabSize) &&
    editing.tabSize > 0 &&
    editing.tabSize <= 16
  ) {
    extensions.push(EditorState.tabSize.of(editing.tabSize))
  }

  const commentTokens = commentTokensOf(editing)
  const closeConfig = closeBracketsConfigOf(editing)
  const dataEntries: Record<string, unknown>[] = []
  const baseData: Record<string, unknown> = {}
  if (commentTokens !== undefined) baseData.commentTokens = commentTokens
  if (closeConfig !== undefined) baseData.closeBrackets = closeConfig
  if (typeof editing.wordCharacters === 'string' && editing.wordCharacters.length > 0) {
    baseData.wordChars = editing.wordCharacters
  }
  if (Object.keys(baseData).length > 0) dataEntries.push(baseData)

  const patterns = indentTriggerPatterns(editing)
  for (const pattern of patterns) dataEntries.push({ indentOnInput: pattern })
  if (dataEntries.length > 0) {
    extensions.push(EditorState.languageData.of(() => dataEntries))
  }

  if (closeConfig !== undefined) {
    extensions.push(closeBrackets(), keymap.of(closeBracketsKeymap))
  }
  if (patterns.length > 0) {
    extensions.push(indentOnInput())
  }
  return extensions
}

/**
 * 组合一个语言贡献的语法扩展与编辑元数据扩展。
 *
 * `support.extension` 缺失/非法、没有贡献或没有语法支持时返回 `[]`（纯文本）。
 * 注意：调用方应只在 `Registry.loadSyntax` 返回了合法支持时调用；本函数不抛。
 *
 * @param contribution - 编辑器语言贡献（可选）。
 * @param support - 已加载的语法支持（可选）。
 * @returns CodeMirror 扩展（语法扩展 + 编辑元数据扩展，或 `[]`）。
 */
export function languageExtensionFor(
  contribution: EditorLanguageContribution | undefined,
  support: EditorSyntaxSupport | undefined,
): Extension {
  if (contribution === undefined || contribution === null) return []
  if (support === undefined || support === null) return []
  const syntax: unknown = support.extension
  if (syntax === undefined || syntax === null) return []
  if (typeof syntax !== 'object' && typeof syntax !== 'function') return []
  let editing: Extension[] = []
  if (contribution.editing !== undefined) {
    try {
      editing = editingExtensions(contribution.editing)
    } catch {
      editing = []
    }
  }
  // 编辑元数据排在语法扩展之前：语言包自己的 LanguageSupport 也可能带 commentTokens /
  // closeBrackets 等 language data 或缩进 facet（CodeMirror 取首个值），贡献里声明的
  // 元数据必须优先于语法包的默认值。
  return [...editing, syntax as Extension]
}

/**
 * 打开文件时懒加载该文件的 v2 语言贡献并组合 CodeMirror 扩展。
 *
 * 解析路径：`registry.resolveFile(fileName)` → 语言 id / 贡献 → `registry.loadSyntax`
 * → `languageExtensionFor`。显式传入的 `languageId` 与文件解析出的语言不一致时
 * 不加载错误语言（返回 `[]`）；文件名认不出但给了 `languageId` 时按该语言从
 * `registry.get(languageId)` 兜底。任何失败（缺注册表、resolveFile 抛错、无贡献、
 * 无语法、load 失败/reject、扩展非法）都返回 `[]`，**绝不 reject**。
 *
 * @param registry - 注册表（`EditorLanguageRegistry` 或结构等价实例）；可空。
 * @param languageId - 期望语言 id（可空；空时只按文件名解析）。
 * @param fileName - 文件名或路径。
 * @returns 语法 + 编辑元数据扩展；失败/无贡献为 `[]`。
 */
export async function loadContributionExtension(
  registry: EditorLanguageRegistryLike | undefined | null,
  languageId: LanguageId | undefined,
  fileName: string,
): Promise<Extension> {
  if (registry === undefined || registry === null) return []
  try {
    let resolved: EditorFileResolutionLike | undefined
    try {
      resolved = registry.resolveFile(fileName)
    } catch {
      resolved = undefined
    }
    const resolvedId = resolved?.descriptor?.id ?? resolved?.contribution?.languageId
    if (languageId !== undefined && resolvedId !== undefined && resolvedId !== languageId) return []
    const effectiveId = languageId ?? resolvedId
    if (effectiveId === undefined) return []
    let contribution = resolved?.contribution
    if (contribution === undefined || contribution.languageId !== effectiveId) {
      try {
        contribution = registry.get(effectiveId)
      } catch {
        contribution = undefined
      }
    }
    if (contribution === undefined || contribution.languageId !== effectiveId) return []
    const support = await registry.loadSyntax(effectiveId)
    if (support === undefined || support === null || typeof support !== 'object') return []
    if (support.languageId !== undefined && support.languageId !== effectiveId) return []
    return languageExtensionFor(contribution, support)
  } catch {
    return []
  }
}

// ───────────────────────────── 片段补全（snippets） ─────────────────────────────

/** 触发补全的当前词（字母/数字/下划线/`$`，覆盖语言包常用标识符字符）。 */
const SNIPPET_WORD_BEFORE = /[\p{L}\p{N}_$]+$/u

/** 补全结果在继续输入时保持有效的词模式（与上面同一字符集，允许空词）。 */
const SNIPPET_VALID_FOR = /^[\p{L}\p{N}_$]*$/u

/**
 * 内置片段的排序提升。
 *
 * LSP 源码结果带 `filter: false` 保持服务端顺序，CodeMirror 会给其中每条候选
 * `1e9 - 序号` 的分数；这里让匹配到的本地片段稳定压过这些服务端候选，避免
 * `sout` / `if` 的首项被同名普通候选或无关类候选占住。内置片段经 CodeMirror
 * 严格前缀匹配后才进入排序，因此只影响真正匹配当前前缀的片段。
 */
export const SNIPPET_COMPLETION_BOOST = 1_000_001_000

/** 从 `CompletionItem.data` 安全读取初始光标偏移；缺失/非法时落文本末尾。 */
function snippetCursorOffsetOf(data: unknown, textLength: number): number {
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const raw = (data as { readonly cursorOffset?: unknown }).cursorOffset
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.max(0, Math.min(textLength, Math.trunc(raw)))
    }
  }
  return textLength
}

/**
 * 从 `CompletionItem.data` 安全读取首个占位符的选区结束偏移。
 *
 * 缺失、非法、未超过光标偏移或越界时返回 undefined（仅落光标，不建立选区）。
 */
function snippetSelectionEndOf(data: unknown, textLength: number, cursorOffset: number): number | undefined {
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const raw = (data as { readonly selectionEndOffset?: unknown }).selectionEndOffset
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const end = Math.max(cursorOffset, Math.min(textLength, Math.trunc(raw)))
      if (end > cursorOffset) return end
    }
  }
  return undefined
}

/**
 * 生成插入 snippet 的纯事务规格（可在 Node 下用 `EditorState.update` 验证）。
 *
 * 用 `from..to` 替换输入中的前缀并插入完整多行文本；选区落在
 * `from + cursorOffset`（clamp 到 `[0, text.length]`）；给出合法的
 * `selectionEndOffset` 时选区扩展到默认占位文本末尾，继续输入会替换它。
 * `userEvent: 'input.complete'` 让撤销/监听器按补全输入处理。
 *
 * @param text - 展开后的纯文本（可多行）。
 * @param cursorOffset - 相对插入文本开头的 UTF-16 光标偏移。
 * @param from - 替换起点（当前词开头）。
 * @param to - 替换终点（光标处）。
 * @param selectionEndOffset - 可选：第一个占位符默认文本的相对结束偏移。
 * @returns CodeMirror 事务规格。
 */
export function snippetApplySpec(
  text: string,
  cursorOffset: number,
  from: number,
  to: number,
  selectionEndOffset?: number,
): TransactionSpec {
  const insert = typeof text === 'string' ? text : ''
  const start = Math.max(0, Math.min(from, to))
  const end = Math.max(from, to)
  const offset = Number.isFinite(cursorOffset)
    ? Math.max(0, Math.min(insert.length, Math.trunc(cursorOffset)))
    : insert.length
  const selectionEnd =
    selectionEndOffset !== undefined && Number.isFinite(selectionEndOffset)
      ? Math.max(offset, Math.min(insert.length, Math.trunc(selectionEndOffset)))
      : offset
  return {
    changes: { from: start, to: end, insert },
    selection:
      selectionEnd > offset
        ? { anchor: start + offset, head: start + selectionEnd }
        : { anchor: start + offset },
    userEvent: 'input.complete',
    scrollIntoView: true,
  }
}

/**
 * 把一个共享 `CompletionItem` 映射成 CodeMirror `Completion`。
 *
 * - `type: 'snippet'`、`detail` 透传；
 * - `apply` 是函数：替换当前词并排入展开文本，光标/选区由 `data.cursorOffset`
 *   与可选的 `data.selectionEndOffset` 决定；
 * - 自定义 `apply` 负责加 `pickedCompletion` 注解（CodeMirror 的约定）；
 * - 带排序提升，确保匹配到的内置片段优先于普通 LSP 候选；
 * - 非法项（无 label）返回 undefined（跳过，不抛）。
 *
 * @param item - registry 返回的补全项。
 * @returns CodeMirror 补全项，或 undefined。
 */
export function snippetCompletionOption(item: CompletionItem): Completion | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  const label = typeof item.label === 'string' && item.label.length > 0 ? item.label : undefined
  if (label === undefined) return undefined
  const text = typeof item.insertText === 'string' ? item.insertText : label
  const cursorOffset = snippetCursorOffsetOf(item.data, text.length)
  const selectionEndOffset = snippetSelectionEndOf(item.data, text.length, cursorOffset)
  const detail = typeof item.detail === 'string' ? item.detail : undefined
  const option: Completion = {
    label,
    type: 'snippet',
    boost: SNIPPET_COMPLETION_BOOST,
    ...(detail === undefined ? {} : { detail }),
    apply: (view, completion, from, to) => {
      view.dispatch({
        ...snippetApplySpec(text, cursorOffset, from, to, selectionEndOffset),
        annotations: pickedCompletion.of(completion),
      })
    },
  }
  if (typeof item.sortText === 'string' && item.sortText.length > 0) option.sortText = item.sortText
  return option
}

/**
 * 批量映射共享 `CompletionItem[]` → CodeMirror `Completion[]`（跳过非法项）。
 *
 * @param items - 共享补全项。
 * @returns CodeMirror 补全项数组；输入非法时 `[]`。
 */
export function snippetCompletionOptions(items: readonly CompletionItem[]): Completion[] {
  if (!Array.isArray(items)) return []
  const options: Completion[] = []
  for (const item of items) {
    const option = snippetCompletionOption(item)
    if (option !== undefined) options.push(option)
  }
  return options
}

/**
 * 把 registry 的 `snippetCompletions(languageId)` 转成 CodeMirror 补全源。
 *
 * 源每次触发时从 registry 现取，注册表变化（片段注册/注销）无需重建源码对象；
 * 没有注册表/没有该 API/查询抛错/没有可用项时返回 undefined 或 `null`（安静降级）。
 * 只有显式唤起或光标前有词时才返回结果，避免在空白处弹出全部片段。
 *
 * @param registry - 片段注册表窄面（可空）。
 * @param languageId - 当前语言 id（可空）。
 * @returns CompletionSource；不可用时 undefined。
 */
export function snippetAutocompleteSource(
  registry: SnippetCompletionRegistryLike | undefined | null,
  languageId: LanguageId | undefined,
): CompletionSource | undefined {
  if (registry === undefined || registry === null) return undefined
  if (typeof languageId !== 'string' || languageId.length === 0) return undefined
  const lookup = registry.snippetCompletions
  if (typeof lookup !== 'function') return undefined
  return (context: CompletionContext): CompletionResult | null => {
    let items: readonly CompletionItem[]
    try {
      items = lookup.call(registry, languageId)
    } catch {
      return null
    }
    if (!Array.isArray(items) || items.length === 0) return null
    const options = snippetCompletionOptions(items)
    if (options.length === 0) return null
    const word = context.matchBefore(SNIPPET_WORD_BEFORE)
    if (word === null && !context.explicit) return null
    return {
      from: word?.from ?? context.pos,
      options,
      validFor: SNIPPET_VALID_FOR,
    }
  }
}

/**
 * 先按文件名解析到 v2 语言 id，再生成该语言的片段补全源。
 *
 * `resolveFile` 抛错/认不出文件/没有 v2 贡献/当前没有可用片段时返回 undefined
 * （调用方保持现状，不挂空的 `autocompletion`）。片段注册/注销会递增注册表
 * revision，调用方（`CodeEditor`）据此重新计算。
 *
 * @param registry - 文件解析 + 片段注册表窄面（可空）。
 * @param fileName - 文件名或路径。
 * @returns CompletionSource；不可用时 undefined。
 */
export function snippetAutocompleteSourceForFile(
  registry: SnippetFileRegistryLike | undefined | null,
  fileName: string,
): CompletionSource | undefined {
  if (registry === undefined || registry === null) return undefined
  let resolved: EditorFileResolutionLike | undefined
  try {
    resolved = registry.resolveFile(fileName)
  } catch {
    resolved = undefined
  }
  const contribution = resolved?.contribution
  if (contribution === undefined) return undefined
  const languageId = resolved?.descriptor?.id ?? contribution.languageId
  if (languageId === undefined) return undefined
  try {
    const items = registry.snippetCompletions?.(languageId)
    if (!Array.isArray(items) || items.length === 0) return undefined
  } catch {
    return undefined
  }
  return snippetAutocompleteSource(registry, languageId)
}
