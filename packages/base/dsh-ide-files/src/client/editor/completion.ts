/**
 * 编辑器补全的**纯逻辑 + 请求源**（票 03 / 0.8 Track A1），语言无关。
 *
 * ## 分层
 *
 * - **触发判定**（{@link completionTriggerAt}）：显式唤出总是触发；光标前是
 *   `.` / `:` 触发空前缀成员补全；标识符前缀 ≥ {@link AUTO_TRIGGER_MIN_PREFIX}
 *   才自动触发。其余情况返回 `undefined` —— CodeMirror 的
 *   `activateOnTyping` 每个 `input.type` 事务都会问一次 source，source 用这个
 *   判定决定要不要真的发请求（不靠语法树、不认具体语言）。
 * - **结果规整**（{@link selectCompletionItems} / {@link completionResultOf}）：
 *   客户端按输入做**前缀/包含**过滤（服务端 `filterText` 优先，否则 `label`），
 *   同 label 去重（保留服务端顺序的第一个），上限 {@link COMPLETION_LIMIT}，
 *   **保持服务端顺序**、不做模糊评分。
 * - **插入构造**（{@link completionInsertionOf} / {@link completionEditsOf}）：03 的
 *   简单插入（`label` / `insertText` 在 `[from, to)` 上替换）保留为**回退路径**；
 *   04 起候选带 `textEdit` 时按 LSP 精确区间替换，`additionalTextEdits`（自动
 *   import）与主编辑合并成**同一个编辑事务**；附加编辑非法 / 冲突时逐条丢弃并写
 *   宿主日志（不抛、不弹窗；弹窗 / 过滤 / 取消逻辑不受影响）。LSP 标记为
 *   `insertTextFormat: 'snippet'` 的文本先经共享 snippet 展开器展开，再按首个
 *   占位符设置光标/默认文本选区，避免 `${0}` 等语法原样插入。
 * - **请求源**（{@link createCompletionSource}）：能力位 + 语言服务闸门在**请求时
 *   现取**（语言表晚就绪 / 桥重装都能工作），`AbortSignal` 接到桥上，失败 /
 *   不支持 / 空结果一律返回 `null`（安静、不弹窗、不提示）。
 *
 * ## 为什么这里没有语言词
 *
 * files 包不知道也不允许知道「哪些语言有补全」：闸门只读语言表里的
 * `completion` 能力位与 `hasLanguageService`（见 `editor-language.ts`）。
 * 加语言只开能力位，本模块一行不改（ADR-0023 第 5 条）。
 */
import {
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from '@codemirror/autocomplete'
import type { EditorState } from '@codemirror/state'
import { expandSnippet } from '@zhangzhian/dsh-ide-shared/snippet'
import {
  getEditorLanguageApi,
  hasEditorCapability,
  hasLanguageServiceForFile,
  type EditorLanguageCompletionItem,
  type EditorLanguageTextEdit,
  type EditorLanguageTextPosition,
} from './editor-language.js'

/** 自动触发前至少要有的标识符前缀长度（1 个字符时先不查，避免每个字母都发请求）。 */
export const AUTO_TRIGGER_MIN_PREFIX = 2

/** 打字停顿多久后才自动查询（透传给 CodeMirror 的 `activateOnTypingDelay`）。 */
export const AUTO_TRIGGER_DELAY_MS = 150

/** 一次补全最多保留多少条候选（服务端顺序里的前 N 条；CodeMirror 渲染上限同值）。 */
export const COMPLETION_LIMIT = 500

/** 触发补全的「成员访问」字符：刚敲完它们时按空前缀补全（`a.` / `key:`）。 */
const MEMBER_TRIGGER_CHARS: ReadonlySet<string> = new Set(['.', ':'])

/** 标识符字符（JS 口径 `\w` + `$`；补全前缀只做字符级扫描，不建语法树）。 */
const IDENTIFIER_CHAR = /[A-Za-z0-9_$]/

/** LSP `CompletionItemKind` 中方法/函数/构造器（无占位符时把光标放进尾部空括号）。 */
const CALLABLE_COMPLETION_KINDS: ReadonlySet<number> = new Set([2, 3, 4])

/**
 * 一次补全的替换区间与输入前缀。
 *
 * `from..to` 是 CodeMirror 文档位置：服务端候选插进来时替换这一段。
 * 前缀为空 = 成员补全 / 显式唤出（`a.` 之后、或 `Ctrl-Space` 时光标前没有词）。
 */
export interface CompletionTrigger {
  /** 替换区间起点（标识符起点；`.`/`:` 触发时等于光标位置）。 */
  readonly from: number
  /** 替换区间终点（= 触发时的光标位置）。 */
  readonly to: number
  /** 光标前的输入前缀（可能为空串）。 */
  readonly prefix: string
}

/**
 * 光标前的标识符前缀（文档位置 + 文本）。
 *
 * `from` 是前缀在文档里的起点；`prefix` 是 `[from, pos)` 的文本。两者一起比较才能
 * 判断「是不是同一个词的继续输入」（见 {@link isCompletionContinuation}）——
 * 只看前缀文本的话，空前缀（`.` 之后）会匹配任意位置。
 */
export interface CompletionPrefix {
  /** 前缀起点（CodeMirror 文档位置；等于 `pos` 表示光标前没有标识符字符）。 */
  readonly from: number
  /** 前缀文本（可能为空串）。 */
  readonly prefix: string
}

/**
 * 取 `pos` 之前的标识符前缀（文档位置 + 文本）。
 * @param state - 编辑器状态。
 * @param pos - 光标位置。
 * @returns 前缀；光标前没有标识符字符时 `from === pos` 且 `prefix === ''`。
 */
export function completionPrefixAt(state: EditorState, pos: number): CompletionPrefix {
  const line = state.doc.lineAt(pos)
  let from = pos
  while (from > line.from && IDENTIFIER_CHAR.test(state.sliceDoc(from - 1, from))) from -= 1
  return { from, prefix: state.sliceDoc(from, pos) }
}

/**
 * 这次输入是不是「把已打开的弹窗继续收窄」（续写）。
 *
 * ## 为什么需要它
 *
 * CodeMirror 6.20.3 的 autocomplete 在弹窗打开后，每敲一个字符都会把结果置为
 * Pending 并重新调用 source；**source 返回 `null` 就会清空候选、关闭弹窗**
 * （`CompletionDialog.build` 没有 options 时返回 `null`）。而票面的自动触发门槛是
 * 「标识符前缀 ≥2」，于是 `foo.`（空前缀，弹窗已开）之后打第 1 个字符 `b` 时，
 * 前缀只有 1 个字符 —— 若照常返回 `null`，弹窗会闪一下就没。显式唤出
 * （`Ctrl+Space`）后打第 1 个字符同理。
 *
 * 所以这里放一个**续写豁免**：上一次成功返回过非 null 结果（`last`），且这次还是
 * 同一个词（`from` 相同）、前缀严格变长并以旧前缀开头 → 允许这次继续查询。
 * 空格 / 标点 / 跑到别的词都不会命中（`from` 不同或前缀不延伸），冷启动的 1 字符
 * 也不会命中（`last === undefined`）。
 *
 * @param last - 上一次**成功**结果的触发前缀；`undefined` = 上一次没有结果。
 * @param current - 这一次光标前的标识符前缀。
 * @returns 是否应把这次输入当作续写并继续请求。
 */
export function isCompletionContinuation(
  last: CompletionPrefix | undefined,
  current: CompletionPrefix,
): boolean {
  if (last === undefined) return false
  if (current.from !== last.from) return false
  if (current.prefix.length <= last.prefix.length) return false
  return current.prefix.startsWith(last.prefix)
}

/**
 * 判定这一次是否该补全、以及替换哪一段。
 *
 * 规则（票 03）：
 * 1. **显式**（`Ctrl+Space`）总是触发：替换光标前的标识符前缀（可能为空）；
 * 2. 光标前刚敲完 `.` / `:`：触发**空前缀**成员补全（只替换光标处）；
 * 3. 光标前的标识符前缀长度 ≥ {@link AUTO_TRIGGER_MIN_PREFIX}：自动触发；
 * 4. 其余（空白后 1 个字母 / 行首 / 标点后）：返回 `undefined`，不查服务。
 *
 * @param state - 编辑器状态。
 * @param pos - 光标位置（CodeMirror 文档位置，UTF-16 码元下标）。
 * @param explicit - 是否由用户显式唤出（`Ctrl+Space` / 内置 `startCompletion`）。
 * @returns 触发描述；不该补全时 `undefined`。
 */
export function completionTriggerAt(
  state: EditorState,
  pos: number,
  explicit: boolean,
): CompletionTrigger | undefined {
  const { from, prefix } = completionPrefixAt(state, pos)
  if (explicit) return { from, to: pos, prefix }
  if (pos > 0) {
    const before = state.sliceDoc(pos - 1, pos)
    if (MEMBER_TRIGGER_CHARS.has(before)) return { from: pos, to: pos, prefix: '' }
  }
  if (prefix.length >= AUTO_TRIGGER_MIN_PREFIX) return { from, to: pos, prefix }
  return undefined
}

/**
 * 这一次该不该查询：先按常规触发规则判，再给「续写已打开的弹窗」一次机会。
 *
 * 常规规则见 {@link completionTriggerAt}；常规规则不成立（比如弹窗打开后打第 1 个
 * 字符，前缀只有 1 个）时，只有 {@link isCompletionContinuation} 说这是同一个词在
 * 继续收窄，才允许这次请求 —— 否则 CodeMirror 会把 source 的 `null` 当成「没有
 * 候选」清空列表、关闭弹窗。
 *
 * @param state - 编辑器状态。
 * @param pos - 光标位置。
 * @param explicit - 是否显式唤出。
 * @param last - 上一次成功结果的触发前缀（没有 = undefined）。
 * @returns 触发描述；不该补全时 undefined。
 */
function completionTriggerFor(
  state: EditorState,
  pos: number,
  explicit: boolean,
  last: CompletionPrefix | undefined,
): CompletionTrigger | undefined {
  const direct = completionTriggerAt(state, pos, explicit)
  if (direct !== undefined) return direct
  const current = completionPrefixAt(state, pos)
  if (!isCompletionContinuation(last, current)) return undefined
  return { from: current.from, to: pos, prefix: current.prefix }
}

/** 把 CodeMirror 文档位置翻译成 LSP 的 0-based 行 / 列。 */
export interface CompletionRequestPosition {
  /** 0-based 行号（LSP `Position.line`）。 */
  readonly line: number
  /** 0-based 列偏移（LSP `Position.character`，UTF-16 码元）。 */
  readonly character: number
}

/**
 * 请求位置换算：CodeMirror 文档位置 → LSP `Position`（0-based）。
 * @param state - 编辑器状态。
 * @param pos - 光标位置。
 * @returns 0-based 行 / 列。
 */
export function completionRequestPosition(state: EditorState, pos: number): CompletionRequestPosition {
  const line = state.doc.lineAt(pos)
  return { line: line.number - 1, character: pos - line.from }
}

/**
 * LSP `CompletionItemKind` → CodeMirror 内置图标类型。
 *
 * CodeMirror 的内置图标只有 12 类（`class` / `constant` / `enum` / `function` /
 * `interface` / `keyword` / `method` / `namespace` / `property` / `text` / `type` /
 * `variable`），所以超出的 LSP kind 归到语义最近的类（如 Module → namespace、
 * Constructor → function、Field → property）。不认识的 kind 不画图标。
 */
const COMPLETION_TYPE_BY_KIND: Readonly<Record<number, string>> = Object.freeze({
  1: 'text', // Text
  2: 'method', // Method
  3: 'function', // Function
  4: 'function', // Constructor（内置没有构造器图标，按函数画）
  5: 'property', // Field
  6: 'variable', // Variable
  7: 'class', // Class
  8: 'interface', // Interface
  9: 'namespace', // Module（内置没有 module 图标）
  10: 'property', // Property
  11: 'variable', // Unit
  12: 'constant', // Value
  13: 'enum', // Enum
  14: 'keyword', // Keyword
  15: 'text', // Snippet（插入前由共享 snippet 展开器展开）
  16: 'constant', // Color
  17: 'text', // File
  18: 'variable', // Reference
  19: 'namespace', // Folder
  20: 'constant', // EnumMember
  21: 'constant', // Constant
  22: 'class', // Struct
  23: 'function', // Event
  24: 'keyword', // Operator
  25: 'type', // TypeParameter
})

/**
 * LSP `CompletionItemKind` → CodeMirror 候选的 `type`。
 * @param kind - LSP kind 数字（服务端可省略）。
 * @returns CodeMirror 图标类型；省略 / 未知时 `undefined`（不画图标）。
 */
export function completionTypeOfKind(kind: number | undefined): string | undefined {
  if (kind === undefined) return undefined
  return COMPLETION_TYPE_BY_KIND[kind]
}

/**
 * 按输入前缀过滤候选：**前缀或包含**都算命中（大小写不敏感）。
 *
 * 过滤键用服务端 `filterText`（LSP 的匹配串，典型用于 `@` 之类的装饰前缀），
 * 省略 / 空串时用 `label`。同一 label 只保留服务端顺序里的第一条；结果截到
 * {@link COMPLETION_LIMIT} 条。**不做模糊评分、不重排** —— 顺序是服务端的。
 *
 * @param items - 服务端候选（宿主已按顺序给好）。
 * @param prefix - 光标前的输入前缀（空串 = 不过滤）。
 * @returns 过滤后的候选（只读，保持服务端顺序）。
 */
export function selectCompletionItems(
  items: readonly EditorLanguageCompletionItem[],
  prefix: string,
): readonly EditorLanguageCompletionItem[] {
  const needle = prefix.toLowerCase()
  const selected: EditorLanguageCompletionItem[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.label === '') continue
    const filterText = item.filterText === undefined || item.filterText === '' ? item.label : item.filterText
    if (needle !== '' && !filterText.toLowerCase().includes(needle)) continue
    if (seen.has(item.label)) continue
    seen.add(item.label)
    selected.push(item)
    if (selected.length >= COMPLETION_LIMIT) break
  }
  return selected
}

/**
 * 一条候选的**简单插入**（票 03 语义；票 04 的回退路径）。
 *
 * 「在 `[from, to)` 上替换为 `insertText ?? label`」。04 起：候选带合法
 * `textEdit` 时用它做唯一主编辑（见 {@link completionEditsOf}）；`textEdit` 缺失
 * 或非法时回退到这条简单插入。
 */
export interface CompletionInsertion {
  /** 替换区间起点。 */
  readonly from: number
  /** 替换区间终点。 */
  readonly to: number
  /** 替换文本（`insertText` 优先，否则 `label`）。 */
  readonly insertText: string
}

/**
 * 构造一条候选的简单插入（纯函数）。
 *
 * 服务端 payload 是不可信输入：`insertText` 不是 string 时回落 `label`，`label`
 * 也不是 string 时用空串（不抛；正常路径由 runs 映射层先校验）。
 *
 * @param item - 服务端候选。
 * @param from - 替换区间起点（触发判定的 `from`）。
 * @param to - 替换区间终点（触发判定的 `to`）。
 * @returns 简单插入描述。
 */
export function completionInsertionOf(
  item: EditorLanguageCompletionItem,
  from: number,
  to: number,
): CompletionInsertion {
  const insertText =
    typeof item.insertText === 'string' ? item.insertText : typeof item.label === 'string' ? item.label : ''
  return { from, to, insertText }
}

/** 一条补全文档编辑（CodeMirror **原始文档坐标**；可直接作为 `TransactionSpec.changes` 的数组项）。 */
export interface CompletionDocumentEdit {
  /** 替换区间起点（原始文档偏移）。 */
  readonly from: number
  /** 替换区间终点（原始文档偏移，半开）。 */
  readonly to: number
  /** 替换文本。 */
  readonly insert: string
}

/** 一条附加编辑被丢弃的原因（见 {@link completionEditsOf} 的冲突规则）。 */
export type CompletionEditDropReason =
  /** LSP 行/列非法：非整数、负数、行数越界、列超过该行长度、`start > end`。 */
  | 'invalid-range'
  /** 与主编辑重叠（区间相交，或零宽插入落在主编辑区间内/边界上）。 */
  | 'overlap-main'
  /** 与**先保留**的附加编辑重叠 / 完全同一替换区间。 */
  | 'overlap-additional'

/** 一条被丢弃的附加编辑（下标 = 在 `additionalTextEdits` 里的位置，便于对照服务端 payload）。 */
export interface CompletionEditDrop {
  /** `additionalTextEdits` 数组下标。 */
  readonly index: number
  /** 丢弃原因。 */
  readonly reason: CompletionEditDropReason
}

/** {@link completionEditsOf} 的结果：同一事务要应用的编辑 + 主插入光标/选区 + 丢弃记录。 */
export interface CompletionEdits {
  /**
   * 本次事务的全部编辑（CodeMirror 原始文档坐标；按 `from` 倒序排列，便于阅读；
   * 顺序不是正确性前提 —— CodeMirror 用区间建 ChangeSet，所有坐标都相对事务开始
   * 前的文档）。
   */
  readonly changes: readonly CompletionDocumentEdit[]
  /**
   * 应用 `changes` **之后**文档里的光标位置。普通候选在主编辑插入文本的末尾；
   * snippet 候选落在首个占位符起点（无占位符时回退 `$0` / 末尾）；无占位符的
   * 无参方法/构造器候选落在尾部 `()` 内。
   */
  readonly cursor: number
  /**
   * 可选：首个占位符默认文本的选区终点（应用 `changes` 后的文档位置）。
   * 只有 snippet 占位符带非空默认文本且位于主编辑内时出现；省略 = 光标折叠。
   */
  readonly selectionEnd?: number
  /** 主编辑来源：`textEdit`（精确区间）或 `insertion`（03 的简单插入 / 回退）。 */
  readonly mainEdit: 'textEdit' | 'insertion'
  /** 候选带了 `textEdit` 但区间非法、已回退简单插入（上层据此写日志）。 */
  readonly mainTextEditDropped: boolean
  /** 被丢弃的附加编辑（按服务端顺序；能留的都留在 `changes` 里）。 */
  readonly dropped: readonly CompletionEditDrop[]
}

/**
 * LSP 0-based line/character → CodeMirror 文档偏移；非法返回 `undefined`。
 *
 * CodeMirror 的文档偏移是 UTF-16 码元下标，LSP 的 `character` 也按 UTF-16 码元
 * 计（会话客户端能力声明了 `positionEncodings: ['utf-16']`），所以直接
 * `line.from + character`。校验口径与 runs 映射层一致：两端必须是非负整数、
 * 行号在文档内、列不超过该行长度 —— 服务端结果是不可信输入，宁可回退/丢弃也不
 * 让 `state.update` 抛 `RangeError`。
 *
 * @param state - 当前编辑器状态。
 * @param position - LSP 位置（0-based）。
 * @returns 文档偏移；非法时 `undefined`。
 */
function positionOffsetOf(state: EditorState, position: EditorLanguageTextPosition): number | undefined {
  const line = position.line
  const character = position.character
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return undefined
  if (line + 1 > state.doc.lines) return undefined
  const docLine = state.doc.line(line + 1)
  if (character > docLine.length) return undefined
  return docLine.from + character
}

/**
 * 一条 `EditorLanguageTextEdit` → 文档偏移区间；形状/区间非法返回 `undefined`。
 *
 * 形状防御（`payload` 不可信）：`range` / `start` / `end` 必须是对象、`newText`
 * 必须是 string。`start > end`（跨行倒序）也算非法。
 *
 * @param state - 当前编辑器状态。
 * @param edit - 候选里的文本编辑（可能 undefined / 形状损坏）。
 * @returns 文档偏移区间；非法时 `undefined`。
 */
function textEditOffsetsOf(
  state: EditorState,
  edit: EditorLanguageTextEdit | undefined,
): { readonly from: number; readonly to: number } | undefined {
  if (edit === undefined || typeof edit !== 'object' || edit === null) return undefined
  if (typeof edit.newText !== 'string') return undefined
  const range = edit.range
  if (typeof range !== 'object' || range === null) return undefined
  const start = range.start
  const end = range.end
  if (typeof start !== 'object' || start === null || typeof end !== 'object' || end === null) return undefined
  const from = positionOffsetOf(state, start)
  const to = positionOffsetOf(state, end)
  if (from === undefined || to === undefined) return undefined
  if (from > to) return undefined
  return { from, to }
}

/**
 * 两个编辑区间是否冲突。
 *
 * - 完全同一替换区间 → 冲突（两条零宽插入落在同一点也不重复应用，先到先得）；
 * - 正长度区间相交 → 冲突；
 * - 零宽插入落在另一区间的**内部或边界** → 冲突（保守：插在被替换文本两端会把
 *   import 之类插进词中间 / 造成光标歧义）。
 *
 * @param a - 区间 A。
 * @param b - 区间 B。
 * @returns 是否冲突。
 */
function editsConflict(
  a: { readonly from: number; readonly to: number },
  b: { readonly from: number; readonly to: number },
): boolean {
  if (a.from === b.from && a.to === b.to) return true
  if (a.from < b.to && b.from < a.to) return true
  if (a.from === a.to) return a.from >= b.from && a.from <= b.to
  if (b.from === b.to) return b.from >= a.from && b.from <= a.to
  return false
}

/**
 * 把简单插入钳到文档范围内（防御 `from`/`to` 异常；正常路径不会触发）。
 *
 * @param state - 当前编辑器状态。
 * @param insertion - 简单插入。
 * @returns 合法文档编辑。
 */
function clampedInsertionOf(state: EditorState, insertion: CompletionInsertion): CompletionDocumentEdit {
  const limit = state.doc.length
  const clamp = (value: number): number => (Number.isInteger(value) ? Math.min(Math.max(value, 0), limit) : 0)
  const from = clamp(insertion.from)
  const to = Math.max(from, clamp(insertion.to))
  return { from, to, insert: insertion.insertText }
}

/**
 * 方法/函数/构造器候选没有占位符时，把初始光标放进尾部空调用括号。
 *
 * JDT LS 对无参方法的 `textEdit.newText` 是 `label()`（没有 `${1}` / `$0`），
 * 展开后若按普通文本落末尾，光标会停在 `)` 后。只处理 callable kind 且文本确实
 * 以 `()` 结尾的情况；带参数方法（JDT 会给 `${1:...}` 占位符）与带返回值/链式
 * 表达式的文本不受影响。
 *
 * @param kind - LSP CompletionItemKind 数字。
 * @param text - 已完成 snippet 展开、即将插入的主编辑文本。
 * @returns 空括号内的 UTF-16 偏移；不适用时 undefined。
 */
function emptyCallCursorOffsetOf(kind: number | undefined, text: string): number | undefined {
  if (kind === undefined || !CALLABLE_COMPLETION_KINDS.has(kind)) return undefined
  const match = /\(\)\s*$/.exec(text)
  if (match === null) return undefined
  return match.index + 1
}

/**
 * 一条候选在当前文档里要做的**全部编辑**（票 04 的核心纯函数）。
 *
 * ## 主编辑（唯一）
 *
 * 候选带合法 `textEdit` 时，它是**唯一**主编辑：LSP 的 0-based line/character 换算
 * 成 CodeMirror 文档偏移（见 {@link positionOffsetOf}），替换区间是服务端给的
 * 精确范围（可以比用户已输入的标识符前缀长/短，接受候选 = 整段替换）。行/列越界、
 * 非整数、`start > end` 都算非法 → **回退** 03 的简单插入（`insertText ?? label`
 * 在 `[from, to)` 上替换），`mainTextEditDropped` 置 true 让上层写日志；候选不丢。
 *
 * snippet 候选（`insertTextFormat: 'snippet'`，含 `textEdit.newText` / `insertText`
 * 回退）先经共享 `expandSnippet` 展开：`${…}` / `$n` 占位符转为默认文本，初始
 * 光标取编号最小的非零 tabstop，并可在 `selectionEnd` 中返回其默认文本的选区
 * 终点。纯文本候选即使正文含 `$` 也不做展开。
 *
 * 已知边界：`textEdit` 的 LSP 坐标是**服务端回复时**的文档快照。若用户在接受前
 * 又改了文档，绝对行/列可能已漂移；本函数只按**当前 state** 换算并做上界校验，
 * 不做跨版本映射（正常路径下每次按键都会重新请求，payload 与 state 同代）。
 *
 * ## 附加编辑（自动 import 等）
 *
 * `additionalTextEdits` 逐条按同一文档坐标换算，**非法/冲突就丢弃这一条**，其余
 * 照常应用、主编辑永远保留（逐条原因见 {@link CompletionEditDropReason}）。按
 * 服务端顺序"先到先得"，同一份 payload 的结果确定。
 *
 * 没有"不同文件"分支：共享 DTO 的 `EditorTextEdit` 只有 range + newText，不带
 * URI；LSP 的 `additionalTextEdits` 语义上就是**同文档**编辑（跨文件改动必须走
 * `WorkspaceEdit` / code action，不会出现在补全候选里）。
 *
 * ## 事务形状
 *
 * 返回的 `changes` 是 **CodeMirror 原始文档坐标**的编辑列表，与
 * `TransactionSpec.changes` 的数组语义一致：所有区间都相对**本次事务开始前**的
 * 文档，CodeMirror 内部按区间建 ChangeSet 并按位置应用，不会互相漂移。列表按
 * `from` 倒序排列只是便于阅读与断言确定（实测倒序/正序得到同一文档，见测试）。
 *
 * `cursor` 是应用 `changes` **之后**文档里的位置 = 映射后的主编辑起点 + 主插入文本
 * 内的偏移（普通候选为整段长度，snippet 为首个占位符偏移，省略时回退末尾）：先把
 * 主编辑**起点**映射过它面前的附加编辑（典型是文件头的 import 行），再加上偏移 ——
 * 所以 import 插在主编辑之前时光标仍落在插入的名字/占位符处。
 *
 * ⚠️ 映射主编辑起点必须用 `mapPos(main.from, -1)`（左关联），不能用 `+1`：
 * CodeMirror 对**零宽纯插入**（`from === to`，典型是 `.` 触发 / `Ctrl-Space` 空前缀
 * 后的简单插入）在 `assoc = 1` 时会把该位置映射到插入文本**之后**，再 `+
 * insert.length` 就把插入长度算了两遍（光标跑到两倍处：行尾文本够长时粘错位置，
 * 不够长时 `dispatch` 直接抛 `RangeError: Selection points outside of document`，
 * 候选根本插不进去）。`assoc = -1` 时纯插入映射到插入起点、替换区间（`len > 0`）
 * 仍映射到替换起点（CodeMirror 对 `pos === 区间起点` 不分 assoc 都返回起点），
 * 两种主编辑形状都正确。票 07 修（票 04 的 `+1` 只测过非零宽替换区间）。
 *
 * 纯函数：不 dispatch、不写日志、不抛；校验失败只体现在 `dropped` /
 * `mainTextEditDropped`，dispatch 与日志在 {@link completionOptionOf} 的 `apply`。
 *
 * @param state - 当前编辑器状态（事务开始前的文档）。
 * @param item - 服务端候选（不可信 payload）。
 * @param from - 简单插入回退时的替换区间起点（触发判定的 `from`）。
 * @param to - 简单插入回退时的替换区间终点（触发判定的 `to`）。
 * @returns 同一事务要应用的编辑 + 光标（及可选占位符选区）+ 丢弃记录。
 */
export function completionEditsOf(
  state: EditorState,
  item: EditorLanguageCompletionItem,
  from: number,
  to: number,
): CompletionEdits {
  const fallback = clampedInsertionOf(state, completionInsertionOf(item, from, to))
  const mainOffsets = textEditOffsetsOf(state, item.textEdit)
  const mainTextEditDropped = item.textEdit !== undefined && mainOffsets === undefined
  const rawMain: CompletionDocumentEdit =
    mainOffsets === undefined
      ? fallback
      : { from: mainOffsets.from, to: mainOffsets.to, insert: item.textEdit?.newText ?? fallback.insert }
  let main = rawMain
  let cursorOffset = rawMain.insert.length
  let selectionEndOffset: number | undefined
  if (item.insertTextFormat === 'snippet') {
    const selected = state.selection.main
    const expanded = expandSnippet(rawMain.insert, {
      TM_SELECTED_TEXT: state.sliceDoc(selected.from, selected.to),
    })
    main = { ...rawMain, insert: expanded.text }
    cursorOffset = expanded.cursorOffset
    selectionEndOffset = expanded.selectionEndOffset
  }
  /*
   * 无参方法/构造器的空括号落点：仅在展开器没有给出占位符时补（有 `${1}` /
   * `$0` 时 cursorOffset 已不是正文末尾，不覆盖）。
   */
  if (selectionEndOffset === undefined && cursorOffset === main.insert.length) {
    const callCursor = emptyCallCursorOffsetOf(item.kind, main.insert)
    if (callCursor !== undefined) cursorOffset = callCursor
  }

  const additional = Array.isArray(item.additionalTextEdits) ? item.additionalTextEdits : []
  const dropped: CompletionEditDrop[] = []
  const kept: CompletionDocumentEdit[] = []
  for (let index = 0; index < additional.length; index += 1) {
    const edit = additional[index]
    const offsets = textEditOffsetsOf(state, edit)
    if (offsets === undefined) {
      dropped.push({ index, reason: 'invalid-range' })
      continue
    }
    if (editsConflict(offsets, main)) {
      dropped.push({ index, reason: 'overlap-main' })
      continue
    }
    if (kept.some((keptEdit) => editsConflict(offsets, keptEdit))) {
      dropped.push({ index, reason: 'overlap-additional' })
      continue
    }
    kept.push({ from: offsets.from, to: offsets.to, insert: edit.newText })
  }

  // 原始文档坐标 + 倒序只为可读/确定性（CodeMirror 的 ChangeSet 与顺序无关）。
  const changes = [main, ...kept].sort((a, b) => b.from - a.from || b.to - a.to)
  // 左关联映射主编辑起点：零宽纯插入下 `mapPos(pos, 1)` 会落到插入文本之后，
  // 再 + insert.length 就双计（光标越界 → dispatch 抛）；`-1` 对纯插入/替换都正确。
  // 附加编辑不可能与主编辑重叠（前面已丢弃），所以起点不会被别的编辑截断。
  const mappedStart = state.changes(changes).mapPos(main.from, -1)
  const cursor = mappedStart + cursorOffset
  return {
    changes,
    cursor,
    ...(selectionEndOffset === undefined ? {} : { selectionEnd: mappedStart + selectionEndOffset }),
    mainEdit: mainOffsets === undefined ? 'insertion' : 'textEdit',
    mainTextEditDropped,
    dropped,
  }
}

/**
 * 把一条线形候选映射成 CodeMirror 的 `Completion`。
 *
 * `detail` / `sortText` 服务端给了才透传（`sortText` 是 CodeMirror 的同名字段，
 * 04 若改回内置过滤/排序时它才会参与打分）；`type` 由 LSP kind 映射。
 *
 * `apply` 是**函数**（不是字符串）：主编辑 + `additionalTextEdits` 必须在同一个
 * 事务里应用，内置的字符串 apply 只会替换候选区间、接不住额外编辑。按
 * `@codemirror/autocomplete` 的契约，函数 apply 自己 dispatch 事务时必须自己带
 * `pickedCompletion` 注解（内置字符串路径由 `insertCompletionText` 带
 * `userEvent: "input.complete"`，这里按同样口径给上）。
 *
 * apply 只用 `view.state` / `view.dispatch`（不直接操作 DOM），所以测试可以用
 * 假 view 驱动而不需要挂载 `EditorView`；日志口径见 {@link completionEditsOf}。
 *
 * `from` / `to` 参数保留自 03 的签名（候选对应的触发区间）：真正 apply 时
 * CodeMirror 会把**映射后的当前区间**作为回调参数传进来，回退插入用的是回调参数
 * 而不是这里捕获的值（用户接受前继续输入时区间会变）。
 *
 * @param item - 服务端候选。
 * @param from - 候选对应的触发区间起点（透传/签名兼容）。
 * @param to - 候选对应的触发区间终点（透传/签名兼容）。
 * @returns CodeMirror 候选。
 */
export function completionOptionOf(
  item: EditorLanguageCompletionItem,
  from: number,
  to: number,
): Completion {
  const type = completionTypeOfKind(item.kind)
  /*
   * 与 label 一字不差的 detail 是纯噪声：服务端偶尔把名字原样重复一遍（默认包
   * 里的类型、某些构造器候选），列表里就成了"demo … demo"。
   */
  const detail = item.detail === item.label ? undefined : item.detail
  return {
    label: item.label,
    ...(detail === undefined ? {} : { detail }),
    ...(type === undefined ? {} : { type }),
    ...(item.sortText === undefined ? {} : { sortText: item.sortText }),
    apply: (view, completion, applyFrom, applyTo) => {
      const edits = completionEditsOf(view.state, item, applyFrom, applyTo)
      if (edits.mainTextEditDropped) {
        console.warn(`[dsh-ide-files] 补全 textEdit 非法，已回退简单插入：${item.label}`)
      }
      if (edits.dropped.length > 0) {
        const details = edits.dropped.map((drop) => `${String(drop.index)}:${drop.reason}`).join(', ')
        console.warn(`[dsh-ide-files] 补全附加编辑已丢弃 ${String(edits.dropped.length)} 条（${details}）：${item.label}`)
      }
      view.dispatch({
        changes: edits.changes,
        selection:
          edits.selectionEnd === undefined
            ? { anchor: edits.cursor }
            : { anchor: edits.cursor, head: edits.selectionEnd },
        annotations: pickedCompletion.of(completion),
        scrollIntoView: true,
        userEvent: 'input.complete',
      })
    },
  }
}

/**
 * 组装一次补全结果：过滤 + 映射 + 空结果判定。
 *
 * ## 为什么 `filter: false`
 *
 * 过滤已经在 {@link selectCompletionItems} 里按「前缀/包含 + 服务端 `filterText`
 * + 去重 + 上限 + 服务端顺序」做过了。CodeMirror 默认还会用自己的匹配器再过滤
 * 一遍：开了 `filterStrict` 会把「仅包含」的候选丢掉、按匹配分重排（破坏服务端
 * 顺序）。所以这里显式关掉内置过滤，保留我们算好的列表与原顺序；`sortText`
 * 仍按 CodeMirror 的字段透传（`filter: false` 时不参与排序）。
 *
 * @param trigger - 触发判定结果。
 * @param items - 服务端候选。
 * @returns CodeMirror 结果；过滤后没有候选时 `null`（不弹窗）。
 */
export function completionResultOf(
  trigger: CompletionTrigger,
  items: readonly EditorLanguageCompletionItem[],
): CompletionResult | null {
  const options = selectCompletionItems(items, trigger.prefix).map((item) =>
    completionOptionOf(item, trigger.from, trigger.to),
  )
  if (options.length === 0) return null
  return { from: trigger.from, to: trigger.to, options, filter: false }
}

/** 补全请求源需要的最小上下文（文件身份；桥在请求时现取）。 */
export interface CompletionHost {
  /** 会话 id（宿主按它解析工作区）。 */
  readonly sessionId: string
  /** 工作区相对路径（决定语言 / 语言服务）。 */
  readonly path: string
}

/** 一个补全源的句柄：source 给 CodeMirror，abort 给视图销毁 / 扩展重配用。 */
export interface CompletionSourceHandle {
  /** 交给 `autocompletion({ override: [...] })` 的 source。 */
  readonly source: CompletionSource
  /** 取消所有未完成请求（视图销毁 / 扩展重配时调；CodeMirror 6.20.3 自己不做）。 */
  abort(): void
}

/**
 * 造一个补全请求源。
 *
 * ## 闸门在请求时现取
 *
 * 语言表是异步拉取的、桥可能重装（宿主重连 / 测试），所以**不缓存**任何一项：
 * 每次 source 被调用都重新问 `hasEditorCapability` / `hasLanguageServiceForFile`
 * 与 `getEditorLanguageApi()`。语言表晚就绪 / 桥重装后下一次按键就能工作。
 *
 * ## 取消
 *
 * - 继续输入：CodeMirror 对我们注册的 abort 监听器带 `{ onDocChange: true }`，
 *   文档一变更就 abort 旧查询（旧结果 `aborted`，返回 `null`，不会覆盖新结果）；
 * - 视图销毁 / 扩展重配：CodeMirror 6.20.3 的 autocomplete ViewPlugin **没有**
 *   `destroy()` 清理在途查询（实测其类定义只有 update/eventHandlers），所以由
 *   `completion-extension.ts` 的守卫插件在 `destroy()` 里调 {@link CompletionSourceHandle.abort}；
 * - 桥那头：`AbortSignal` 一路传进 `languageServiceCompletion`（宿主取消 LSP 请求）。
 *
 * ## 续写已打开的弹窗
 *
 * CodeMirror 6.20.3 在弹窗打开后每敲一个字符都会重新调用 source，source 返回
 * `null` 就清空候选并关闭弹窗。而自动触发要求前缀 ≥2，直接按规则判会让
 * 「`.` 触发后打第 1 个字符」的成员补全闪一下消失。所以这里记住**上一次成功结果的
 * 触发前缀**，常规规则不成立时用 {@link isCompletionContinuation} 放行真正的续写
 * （同一个词、前缀严格变长），其余情况（空格/标点/冷启动 1 字符）仍然不请求。
 *
 * ## 安静降级
 *
 * 没有桥 / 能力位 false / 没有语言服务 / 触发不成立 / 请求失败 / 空结果：一律
 * `null`（不弹窗、不提示、不写日志）。补全失败不该打断打字。
 *
 * @param host - 会话 + 路径。
 * @returns source 与取消句柄。
 */
export function createCompletionSource(host: CompletionHost): CompletionSourceHandle {
  /** 在途请求的取消器（视图销毁时统一 abort）。 */
  const inFlight = new Set<AbortController>()

  /**
   * 上一次**成功**结果的触发前缀（续写豁免用）。
   *
   * CodeMirror 6.20.3 在弹窗打开后每敲一个字符都会重新调用 source，source 返回
   * `null` 就会清空候选并关闭弹窗；而票面的自动触发门槛是前缀 ≥2 —— 不记这个状态
   * 的话，`.` 触发（空前缀）后打第 1 个字符弹窗就会闪一下消失。
   */
  let lastTrigger: CompletionPrefix | undefined

  /**
   * 查询代次：只有**最新**一次查询能改 `lastTrigger`。
   *
   * 继续输入会 abort 旧查询；旧查询晚到的 `null` 不能清掉新查询刚记下的状态，否则
   * 续写会莫名其妙失效（旧请求先 abort、新请求随后才 150ms 后发出）。
   */
  let generation = 0

  const abort = (): void => {
    for (const controller of [...inFlight]) controller.abort()
    inFlight.clear()
  }

  const source: CompletionSource = async (context: CompletionContext) => {
    if (context.aborted) return null
    const query = ++generation
    const trigger = completionTriggerFor(context.state, context.pos, context.explicit, lastTrigger)
    /**
     * 记录「最新查询」的结果对应的触发前缀（null 结果清空，避免弹窗已关还继续
     * 请求）；被更新查询取代的旧查询不碰状态。
     *
     * @param result - 本次 source 的返回值。
     * @param applied - 本次实际使用的触发（undefined = 没有触发）。
     * @returns 原样返回 result。
     */
    const settle = (
      result: CompletionResult | null,
      applied: CompletionTrigger | undefined = trigger,
    ): CompletionResult | null => {
      if (query === generation) {
        lastTrigger =
          result === null || applied === undefined
            ? undefined
            : { from: applied.from, prefix: applied.prefix }
      }
      return result
    }
    if (trigger === undefined) return settle(null, undefined)
    // 闸门现取：只有「语言注册声明了 completion 能力位」且「该文件有语言服务」才发请求。
    if (!hasEditorCapability(host.path, 'completion')) return settle(null)
    if (!hasLanguageServiceForFile(host.path)) return settle(null)
    const api = getEditorLanguageApi()
    if (api === undefined) return settle(null)
    const controller = new AbortController()
    inFlight.add(controller)
    context.addEventListener('abort', () => controller.abort(), { onDocChange: true })
    try {
      const position = completionRequestPosition(context.state, context.pos)
      let items: readonly EditorLanguageCompletionItem[]
      try {
        /*
         * 带上**当前缓冲区快照**：宿主先同步再补全。
         *
         * W7 起补全请求把当前缓冲区快照作为 v2 overlay `document` 一起发送
         * （v2 没有单独的同步端点）；服务端按同一份文本解析位置，不会出现
         * "位置超出行尾 → 永远不出补全"的漂移。
         */
        items = await api.completion(
          host.sessionId,
          host.path,
          position.line,
          position.character,
          controller.signal,
          context.state.doc.toString(),
        )
      } catch {
        // 桥抛错（旧宿主没有 completion 方法 / 传输失败）：安静当作没有候选。
        return settle(null)
      }
      /*
       * 等待期间被 abort（继续输入 / 视图销毁）：旧结果必须丢弃，但**不要**清
       * `lastTrigger` —— 新的查询可能正是靠它才允许续写。
       */
      if (controller.signal.aborted) return null
      return settle(completionResultOf(trigger, items ?? []))
    } finally {
      inFlight.delete(controller)
    }
  }

  return { source, abort }
}
