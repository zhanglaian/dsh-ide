/**
 * Java 语法结构分析 —— 从 CodeMirror 的 Lezer 语法树里取「类体成员」。
 *
 * ## 为什么是 Lezer，不是 tree-sitter
 *
 * 编辑器已经是 CodeMirror 6；`@codemirror/language` 自带 Lezer 运行时，缺的只是
 * 一份 Java 语法表（`@codemirror/lang-java`，纯 JS、约 100KB）。引 tree-sitter
 * 意味着再来一份 wasm（约 1MB）、宿主路由要加 MIME 白名单、同一份文本维护两套
 * 解析器 —— 移动成员只需要**语法**，不需要语义，Lezer 就够（附 A.0）。
 *
 * ## 两个和 tree-sitter 不一样的细节
 *
 * 1. **javadoc 不是成员的子节点**：Lezer 的 Java 语法里注释是独立的
 *    `LineComment` / `BlockComment` 节点（或 skip token），不会挂在
 *    `MethodDeclaration` 里面。所以注释要**按行往上扫**：连续 `//`、`/* … *\/`、
 *    以 `*` 开头的行，扫到空行或代码行为止 —— 扫到多少就归给下面那个成员。
 * 2. **注解天然包含在成员节点里**：`@Override public void m()` 的节点从 `@` 开始
 *    （`Modifiers` 是第一个子节点），所以移动时无需额外拼注解，`range` 直接从
 *    节点起点量起即可。
 *
 * ## `range` 与 `gap`
 *
 * - `range` = **javadoc 起点 → 成员结尾**。选中/移动一个方法必须连注释一起，
 *   否则移完注释留在原地（附 A.2 的边界 ①）。
 * - `gap` = 这个成员**前面**到上一个成员结尾之间的原文（空行 / 缩进 / 类体里
 *   残留的其它节点）。`move-members.ts` 用它实现「格式不越移越散」，并在拼块时
 *   把「非空白的头部」锚成不可移动的 prefix（例如枚举常量）。
 *
 * ## 纯函数，不碰 DOM
 *
 * 这里只用语法树 + 字符串。`node:test` 里可以直接跑（不需要 jsdom），
 * 这也是为什么 `treeOf(state)` 只在编辑器里用、其它函数都接受 `Tree`。
 */
import { javaLanguage } from '@codemirror/lang-java'
import { ensureSyntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { SyntaxNode, Tree } from '@lezer/common'

/** 成员的种类（和附 A.3 的符号种类同构，去掉语义层没有的 `record` 也保留）。 */
export type MemberKind =
  | 'method'
  | 'constructor'
  | 'field'
  | 'class'
  | 'interface'
  | 'enum'
  | 'annotation'
  | 'record'
  | 'initializer'

/** 文档里的一段区间（绝对偏移，半开）。 */
export interface TextRange {
  readonly from: number
  readonly to: number
}

/** 类体里的一个成员。 */
export interface Member {
  readonly kind: MemberKind
  /** 主名字（字段多声明时取第一个；完整列表见 {@link Member.names}）。 */
  readonly name: string
  /**
   * 这个声明引入的全部名字。
   *
   * `int a, b;` 是一条 `FieldDeclaration` 但有两个名字 —— 移动时是一个块，
   * 符号查找时两个名字都该能命中。
   */
  readonly names: readonly string[]
  /** javadoc 起点 → 成员结尾。 */
  readonly range: TextRange
  /** 上一个成员结尾到本成员 javadoc 起点之间的原文。 */
  readonly gap: string
  /** 外层类型链（`Outer.Inner`）；顶层类型自己的 container 是包名。 */
  readonly container: string
  /** `@Override` / `@SuppressWarnings("x")` 的原文（不含 `public` 等修饰符）。 */
  readonly annotations: readonly string[]
  /** 紧挨在上面的 javadoc / 行注释原文；没有时是空串。 */
  readonly javadoc: string
  /** 折叠范围（和 {@link Member.range} 相同 —— javadoc 一起折起来）。 */
  readonly fold: TextRange
  /** 嵌套深度（顶层类型自己的成员为 1，顶层类型本身为 1）。 */
  readonly depth: number
}

/** 一个类体（花括号内部）的视图。 */
export interface JavaBody {
  /** 花括号内部区间（不含 `{` / `}`）。 */
  readonly range: TextRange
  /** 直接成员，按文档顺序。 */
  readonly members: readonly Member[]
  /**
   * 同一行出现了两个成员（`void a(){} void b(){}`）。
   *
   * 这种文件按「块重排」移动没有安全解 —— 直接拒绝并提示（附 A.2 的边界 ②）。
   */
  readonly singleLine: boolean
  /** 容器链（`Outer.Inner`）。 */
  readonly container: string
}

/** 五种可以当「类体」看的节点。 */
const BODY_NODE_NAMES: ReadonlySet<string> = new Set([
  'ClassBody',
  'InterfaceBody',
  'EnumBody',
  'RecordBody',
  'AnnotationTypeBody',
])

/** 类型声明节点 → 成员种类。 */
const TYPE_KINDS: Readonly<Record<string, MemberKind>> = {
  ClassDeclaration: 'class',
  InterfaceDeclaration: 'interface',
  EnumDeclaration: 'enum',
  RecordDeclaration: 'record',
  AnnotationTypeDeclaration: 'annotation',
}

/** 类体直接子节点 → 成员种类。 */
const DIRECT_KINDS: Readonly<Record<string, MemberKind>> = {
  MethodDeclaration: 'method',
  ConstructorDeclaration: 'constructor',
  FieldDeclaration: 'field',
  StaticInitializer: 'initializer',
  // 注解类型里的元素（`String value();`）在语法上是个方法声明，对用户也一样。
  AnnotationTypeElementDeclaration: 'method',
}

/**
 * 解析一段 Java 文本。
 *
 * @param text - 源码。
 * @returns Lezer 语法树（增量解析的起点；编辑器里应优先用 {@link treeOf}）。
 */
export function parseJava(text: string): Tree {
  return javaLanguage.parser.parse(text)
}

/**
 * 取编辑器当前状态的**完整**语法树。
 *
 * `syntaxTree(state)` 可能只覆盖已解析到的一段（CodeMirror 按视口增量解析），
 * 而「移动成员 / 跳转」需要全文。先用 `ensureSyntaxTree` 给一个很短的预算把
 * 全文补齐；补不出来（几 MB 的异常文件）再退回纯函数解析 —— 宁可卡一次，
 * 不要在错误的位置移动成员。
 *
 * @param state - 编辑器状态。
 * @returns 完整语法树。
 */
export function treeOf(state: EditorState): Tree {
  return ensureSyntaxTree(state, state.doc.length, 120) ?? parseJava(state.doc.toString())
}

/**
 * 偏移 → 行号（1-based）。
 *
 * @param text - 全文。
 * @param offset - 绝对偏移（越界会被夹到合法范围）。
 * @returns 行号。
 */
export function lineAt(text: string, offset: number): number {
  const limit = Math.min(Math.max(offset, 0), text.length)
  let line = 1
  for (let index = text.indexOf('\n'); index !== -1 && index < limit; index = text.indexOf('\n', index + 1)) {
    line += 1
  }
  return line
}

/**
 * 取光标所在位置**最内层**的类体。
 *
 * 点击嵌套类里的方法时，能移动的是那个方法（内层类体），不是外层的某个成员；
 * 点击嵌套类声明的头部（`{` 之前）时，最内层能包含它的是外层类体 —— 于是可以
 * 移动整个嵌套类。这个选择全部由「最内层 body 包含该偏移」决定。
 *
 * @param tree - 语法树。
 * @param text - 全文。
 * @param position - 绝对偏移。
 * @returns 类体视图；不在任何类体里时为 `undefined`。
 */
export function bodyAt(tree: Tree, text: string, position: number): JavaBody | undefined {
  const node = deepestBody(tree.topNode, position)
  return node === undefined ? undefined : buildBody(node, text)
}

/**
 * 全文里的全部声明（含顶层类型本身，按位置排序）。
 *
 * 用途：同文件符号兜底（Ctrl+点击在扫描器缺席时）与大钢（Ctrl+F12）。
 * 和 `bodyAt` 的区别是它**递归**：嵌套类里的方法也会出现。
 *
 * @param tree - 语法树。
 * @param text - 全文。
 * @returns 声明列表（保持文档顺序）。
 */
export function membersOf(tree: Tree, text: string): readonly Member[] {
  const out: Member[] = []
  const packageName = packageNameOf(text)
  // 顶层类型不在任何 body 里，但点类名时也要能跳回来，所以单独收一遍。
  for (let child = tree.topNode.firstChild; child !== null; child = child.nextSibling) {
    if (TYPE_KINDS[child.type.name] === undefined) continue
    const seed = seedOf(child, text, packageName, 1)
    if (seed !== undefined) out.push(seed)
  }
  collectBodyMembers(tree.topNode, text, out)
  return out.sort((left, right) => left.range.from - right.range.from || left.range.to - right.range.to)
}

/**
 * 按名字找声明（同文件符号兜底用）。
 *
 * @param tree - 语法树。
 * @param text - 全文。
 * @param name - 单词（大小写敏感，与 Java 一致）。
 * @returns 命中的声明。
 */
export function declarationsNamed(tree: Tree, text: string, name: string): readonly Member[] {
  return membersOf(tree, text).filter((member) => member.names.includes(name))
}

/**
 * 数 ERROR 节点。
 *
 * 「移完重新解析，ERROR 变多就回滚」的判据（附 A.2 的边界 ④）。Lezer 的错误
 * 恢复会产生 `⚠` 节点，类型名是 `ERROR` 且 `type.isError === true`。
 *
 * @param tree - 语法树。
 * @returns ERROR 节点数量。
 */
export function syntaxErrorCount(tree: Tree): number {
  return countErrors(tree.topNode)
}

// ─────────────────────────────── 内部 ───────────────────────────────

/** 递归数 ERROR。 */
function countErrors(node: SyntaxNode): number {
  let count = node.type.isError ? 1 : 0
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    count += countErrors(child)
  }
  return count
}

/** 找包含某个偏移的最内层 body（从 Program 往下钻）。 */
function deepestBody(node: SyntaxNode, position: number): SyntaxNode | undefined {
  if (!BODY_NODE_NAMES.has(node.type.name)) {
    // 不是 body 也可能**包着** body（Program → ClassDeclaration → ClassBody），
    // 所以非 body 节点要继续向下找，不能直接返回。
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      const hit = deepestBody(child, position)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (position < node.from || position > node.to) return undefined
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    const hit = deepestBody(child, position)
    if (hit !== undefined) return hit
  }
  return node
}

/** 递归收集每个 body 的直接成员。 */
function collectBodyMembers(node: SyntaxNode, text: string, out: Member[]): void {
  if (BODY_NODE_NAMES.has(node.type.name)) out.push(...buildBody(node, text).members)
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    collectBodyMembers(child, text, out)
  }
}

/**
 * 类体的「直接成员节点」。
 *
 * `EnumBody` 多包了一层 `EnumBodyDeclarations`：方法 / 字段都在它里面，而枚举
 * 常量在它外面。不展开这一层的话，枚举里连一个方法都找不到（移动、大纲、
 * 符号兜底全失效）。
 *
 * @param body - 类体节点。
 * @returns 直接成员候选节点（顺序不变）。
 */
function directMemberNodes(body: SyntaxNode): SyntaxNode[] {
  const nodes: SyntaxNode[] = []
  for (let child = body.firstChild; child !== null; child = child.nextSibling) {
    if (child.type.name === 'EnumBodyDeclarations') {
      for (let inner = child.firstChild; inner !== null; inner = inner.nextSibling) nodes.push(inner)
      continue
    }
    nodes.push(child)
  }
  return nodes
}

/** 造一个类体视图（补 gap / singleLine）。 */
function buildBody(node: SyntaxNode, text: string): JavaBody {
  const range: TextRange = { from: node.from + 1, to: node.to - 1 }
  const chain = containerChainOf(node, text)
  const container = chain.join('.')
  const seeds: Member[] = []
  for (const child of directMemberNodes(node)) {
    const seed = seedOf(child, text, container, chain.length)
    if (seed !== undefined) seeds.push(seed)
  }
  let previousEnd = range.from
  let singleLine = false
  const members = seeds.map((seed, index) => {
    const gap = text.slice(previousEnd, seed.range.from)
    // 第一个成员的 gap 从 `{` 后面算起；只有成员之间的 gap 才用于「同一行」判定。
    if (index > 0 && !gap.includes('\n')) singleLine = true
    previousEnd = seed.range.to
    return { ...seed, gap }
  })
  return { range, members, singleLine, container }
}

/** 一个节点能否当成员；能的话把它的全部字段算出来。 */
function seedOf(node: SyntaxNode, text: string, container: string, depth: number): Member | undefined {
  const typeName = node.type.name
  const kind: MemberKind | undefined =
    TYPE_KINDS[typeName] ??
    DIRECT_KINDS[typeName] ??
    // 实例初始化块：`{ init(); }` 在 ClassBody 里是一个裸 `Block`。
    (typeName === 'Block' ? 'initializer' : undefined)
  if (kind === undefined) return undefined
  const names = namesOf(node, text, kind)
  // 初始化块没有名字；其余声明至少得有一个名字，否则不是我们理解的成员。
  if (kind !== 'initializer' && names.length === 0) return undefined
  const javadoc = javadocBefore(text, node.from)
  const from = javadoc === undefined ? node.from : javadoc.from
  const range: TextRange = { from, to: node.to }
  return {
    kind,
    name: names[0] ?? (kind === 'initializer' ? initializerName(node, text) : ''),
    names,
    range,
    gap: '',
    container,
    annotations: annotationsOf(node, text),
    javadoc: javadoc === undefined ? '' : javadoc.text,
    fold: range,
    depth,
  }
}

/** 初始化块的名字（只用于展示；移动/查找都不依赖它）。 */
function initializerName(node: SyntaxNode, text: string): string {
  const head = text.slice(node.from, node.to).trimStart()
  return head.startsWith('static') ? 'static' : '{}'
}

/** 成员引入的名字。 */
function namesOf(node: SyntaxNode, text: string, kind: MemberKind): string[] {
  if (kind === 'initializer') return []
  if (kind === 'field') {
    const names: string[] = []
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (child.type.name !== 'VariableDeclarator') continue
      const definition = child.getChild('Definition')
      if (definition !== null) names.push(text.slice(definition.from, definition.to))
    }
    return names
  }
  // 方法 / 构造器 / 类型都是 `Definition`；注解类型元素是 `Identifier`。
  const definition = node.getChild('Definition') ?? node.getChild('Identifier')
  return definition === null ? [] : [text.slice(definition.from, definition.to)]
}

/** 成员上的注解原文（`Modifiers` 里的 MarkerAnnotation / Annotation）。 */
function annotationsOf(node: SyntaxNode, text: string): string[] {
  const modifiers = node.getChild('Modifiers')
  if (modifiers === null) return []
  const annotations: string[] = []
  for (let child = modifiers.firstChild; child !== null; child = child.nextSibling) {
    if (child.type.name === 'MarkerAnnotation' || child.type.name === 'Annotation') {
      annotations.push(text.slice(child.from, child.to))
    }
  }
  return annotations
}

/** 外层类型链（从外到内）。 */
function containerChainOf(body: SyntaxNode, text: string): string[] {
  const chain: string[] = []
  for (let node = body.parent; node !== null; node = node.parent) {
    if (TYPE_KINDS[node.type.name] === undefined) continue
    const definition = node.getChild('Definition')
    if (definition !== null) chain.unshift(text.slice(definition.from, definition.to))
  }
  return chain
}

/** 包名（没有 `package` 声明时是空串）。 */
function packageNameOf(text: string): string {
  const match = /^\s*package\s+([\w.]+)\s*;/m.exec(text)
  return match?.[1] ?? ''
}

/**
 * 往上扫连续的注释行，归给下面的成员。
 *
 * 规则来自附 A.1：连续 `//`、`/* … *\/`、以 `*` 开头的行，**扫到空行或代码行为止**。
 * 另外，成员如果和别的代码同处一行（`void a(){} void b(){}`），这一行前面不是
 * 空白 —— 那就没有「独占的上一行」，不能把上面的注释归给它。
 *
 * @param text - 全文。
 * @param from - 成员节点起点。
 * @returns 注释块起点与原文；没有时 `undefined`。
 */
function javadocBefore(text: string, from: number): { readonly from: number; readonly text: string } | undefined {
  const lineStart = text.lastIndexOf('\n', from - 1) + 1
  // 成员前面同一行已经有代码 → 注释不在「上一行」，不归它。
  if (text.slice(lineStart, from).trim() !== '') return undefined
  let start = -1
  let cursor = lineStart
  while (cursor > 0) {
    const previousNewline = cursor - 1
    const previousStart = text.lastIndexOf('\n', previousNewline - 1) + 1
    // ⚠️ CRLF：行尾的 `\r` 用 trim 去掉，不能按 `\n` 切完再比整行。
    const rawLine = text.slice(previousStart, previousNewline)
    const line = rawLine.trim()
    if (line === '') break
    if (!isCommentLine(line)) break
    start = previousStart
    cursor = previousStart
  }
  if (start === -1) return undefined
  // range 从**注释记号本身**开始，不含第一行的缩进：缩进属于成员前面的 gap，
  // 这样移动时「空行 + 缩进」跟着走，块文本从 `/**` / `//` 开始（和节点起点一致）。
  const firstLineEnd = text.indexOf('\n', start)
  const firstLine = text.slice(start, firstLineEnd === -1 ? text.length : firstLineEnd)
  const indent = /^[ \t]*/u.exec(firstLine)?.[0] ?? ''
  const commentStart = start + indent.length
  return { from: commentStart, text: text.slice(commentStart, lineStart).trim() }
}

/** 这一整行是注释的一部分吗。 */
function isCommentLine(line: string): boolean {
  return (
    line.startsWith('//') ||
    line.startsWith('/*') ||
    line.startsWith('*') ||
    line.endsWith('*/')
  )
}
