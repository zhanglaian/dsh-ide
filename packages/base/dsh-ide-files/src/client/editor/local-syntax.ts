/**
 * **本地语法兜底表**（票 04）：语言 id → 文件内名字索引、大纲、悬停目标识别的实现。
 *
 * ## 为什么允许这张表带 Java
 *
 * ADR-0023 第 5 条要求编辑器只依赖「语言 id + 能力位 + provider」，**不允许 import
 * 语言插件**。但「本文件的 Lezer 解析 / 关键字表 / 名字索引」是 files 包自己的
 * 语法资产（0.6 就有，Java 的移动成员 / 折叠 / 同名兜底都靠它），不是语言服务。
 * 所以把它们收在这张**按语言 id / 扩展名寻址**的本地表里：
 *
 * - 通用路由模块（`navigate.ts` / `symbol-nav.ts` / `language-hover.ts`）只问
 *   `localSyntaxFor(fileName)` 要能力，不出现任何具体语言分支；
 * - 语言服务缺席时，这张表让 `.java` 的 Ctrl+点击同名兜底 / 大纲 / 移动成员照旧
 *   可用（0.6 行为），其它语言没有本地语法就只靠语言服务；
 * - 以后加语言时，本地兜底是**可选**的（TS/Python 票可以加自己的条目，也可以不加）。
 */
import type { EditorState } from '@codemirror/state'
import type { Tree } from '@lezer/common'
import type { SymbolKind, SymbolHit } from '../../contract.js'
import {
  bodyAt,
  declarationsNamed,
  lineAt,
  membersOf,
  treeOf,
  type JavaBody,
  type Member,
} from './java-structure.js'
import {
  JAVA_KEYWORDS,
  hoverTargetAt,
  parseJavaHover,
  type JavaHoverContent,
  type JavaHoverTarget,
} from './java-hover.js'
import { memberAt } from './move-commands.js'
import { javaScoreContext, type SymbolScoreContext } from './symbol-score.js'
import { hoverTargetAtPosition } from './hover-model.js'

/** 本地悬停目标（与 `language-hover.ts` 的结构一致）。 */
export interface LocalHoverTarget {
  readonly line: number
  readonly character: number
  readonly from: number
  readonly to: number
  readonly word: string
}

/** 本地 hover 文本拆解结果（与 `language-hover.ts` 的结构一致）。 */
export interface LocalHoverContent {
  readonly signature: readonly string[]
  readonly documentation: readonly string[]
}

/**
 * 一种语言的本地语法兜底能力。
 *
 * 没有任何一项是必须的：`navigation` 为 true 表示「本文件内的名字索引能兜底」，
 * `outline` 为 true 表示「大纲可以只看本文件」。
 */
export interface LocalEditorSyntax {
  /** 语言 id（与编辑器注册 / 语言服务定义同一口径）。 */
  readonly languageId: string
  /** 本文件名字索引可兜底 Ctrl+点击（`true` 时语言服务缺席也不隐藏入口）。 */
  readonly navigation: boolean
  /** 本文件大纲可本地生成。 */
  readonly outline: boolean
  /** 「移动成员」命令可用（仅可编辑文档；是否可编辑由上下文再判）。 */
  readonly moveMembers: boolean
  /** 取全文语法树。 */
  treeOf(state: EditorState): Tree
  /** 文件内全部声明（大纲）。 */
  membersOf(tree: Tree, text: string): readonly Member[]
  /** 名字命中的声明（Ctrl+点击本地兜底）。 */
  declarationsNamed(tree: Tree, text: string, name: string): readonly Member[]
  /** 光标位置所在 body（打分上下文用）。 */
  bodyAt(tree: Tree, text: string, position: number): JavaBody | undefined
  /** 成员范围判定（打分上下文用）。 */
  memberAt(body: JavaBody, position: number): { readonly member: Member } | undefined
  /** 符号打分上下文。 */
  scoreContextOf(text: string, path: string, container?: string): SymbolScoreContext
  /** 成员 → 符号种类（初始化块没有符号语义 → undefined）。 */
  symbolKindOf(member: Member): SymbolKind | undefined
  /** 行号（1-based）。 */
  lineAt(text: string, offset: number): number
  /** 语言关键字（Ctrl+点击 / 悬停落在这些词上不当作符号）。 */
  readonly keywords: ReadonlySet<string>
  /** 本地 hover 目标识别。 */
  hoverTargetAt(lineStart: number, lineNumber: number, lineText: string, offset: number): LocalHoverTarget | undefined
  /** hover 纯文本拆成签名 / 文档。 */
  parseHover(raw: string | undefined | null): LocalHoverContent | undefined
}

/** Java 的本地语法能力（0.6 就有；行为逐项搬运，不改）。 */
const JAVA_LOCAL_SYNTAX: LocalEditorSyntax = {
  languageId: 'java',
  navigation: true,
  outline: true,
  moveMembers: true,
  treeOf,
  membersOf,
  declarationsNamed,
  bodyAt,
  memberAt: (body, position) => memberAt(body, position),
  scoreContextOf: javaScoreContext,
  symbolKindOf: (member) => {
    switch (member.kind) {
      case 'method':
        return 'method'
      case 'constructor':
        return 'ctor'
      case 'field':
        return 'field'
      case 'class':
        return 'class'
      case 'interface':
        return 'interface'
      case 'enum':
        return 'enum'
      case 'record':
        return 'record'
      case 'annotation':
        return 'annotation'
      case 'initializer':
        return undefined
    }
  },
  lineAt,
  keywords: JAVA_KEYWORDS,
  hoverTargetAt: (lineStart, lineNumber, lineText, offset) => {
    const target: JavaHoverTarget | undefined = hoverTargetAt(lineStart, lineNumber, lineText, offset)
    return target
  },
  parseHover: (raw) => {
    const content: JavaHoverContent | undefined = parseJavaHover(raw)
    return content
  },
}

/** 本地语法表：扩展名（小写、带点）→ 实现。加语言时在这里加一行（可选能力）。 */
const LOCAL_SYNTAX_BY_EXTENSION: Readonly<Record<string, LocalEditorSyntax>> = {
  '.java': JAVA_LOCAL_SYNTAX,
}

/**
 * 外部只读文档的**悬停最小语法**：没有本地语法表时只需要"指针停在哪个词上"
 * 与"hover 文本怎么拆"。不在这里加任何语言条目 —— 文档的语言由扩展名路由，
 * 目标识别是语言中立的标识符扫描。
 */
export const DOCUMENT_HOVER_SYNTAX: Pick<LocalEditorSyntax, 'hoverTargetAt' | 'parseHover'> = {
  hoverTargetAt: hoverTargetAtPosition,
  parseHover: parseJavaHover,
}

/**
 * 某个文件的本地语法能力。
 * @param name - 文件名或路径（只看扩展名）。
 * @returns 本地语法；没有对应条目时 undefined（只能靠语言服务）。
 */
export function localSyntaxFor(name: string): LocalEditorSyntax | undefined {
  const normalized = name.replaceAll('\\', '/')
  const slash = normalized.lastIndexOf('/')
  const base = slash === -1 ? normalized : normalized.slice(slash + 1)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return undefined
  return LOCAL_SYNTAX_BY_EXTENSION[base.slice(dot).toLowerCase()]
}

/** 本地符号命中（`symbol-nav` 的兜底数据结构；与 `SymbolHit` 同形）。 */
export type LocalSymbolHit = SymbolHit
