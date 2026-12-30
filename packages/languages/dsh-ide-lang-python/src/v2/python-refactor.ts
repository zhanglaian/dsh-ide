/**
 * Python 本地重构（纯逻辑，无 IO / 无进程 / 无客户端依赖）。
 *
 * 背景：Pyright 1.1.414 的 `codeActionProvider` 只声明 `quickfix` 与
 * `source.organizeImports` 两种 kind，`codeAction` 实现里只返回创建 type stub 的
 * quickfix（且是未在 `executeCommandProvider.commands` 公开的命令）；对
 * `only:['refactor']` / `refactor.extract` 返回空数组。为了让 Python 编辑器的
 * 「重构…」菜单有真实可用的动作，本模块实现一个保守的 Python **Extract Variable**
 * 重构：基于编辑器同款 `@codemirror/lang-python` 的 Lezer Python 语法树定位表达式，
 * 生成「在语句前插入赋值 + 用新变量替换表达式」两个单文件 TextEdit。
 *
 * 安全边界（不做「猜测式」重构）：
 * - 文档存在任何 Lezer 语法错误节点时不提供动作；
 * - 只接受可提取的表达式节点（调用 / 二元 / 一元 / 条件 / 成员 / 容器 / 推导式整体 /
 *   列表元组字典集合 / 括号 / await / f-string 整体）；裸变量、字面量、lambda、
 *   yield、命名表达式（:=）不作为动作；
 * - 表达式必须位于独立的简单语句（赋值右侧 / 表达式语句 / return）里，且该语句在
 *   其行首只有缩进（不处理 `if x: y = ...` / 分号语句组）；`if`/`while` 条件、
 *   循环头、with 头、装饰器、默认参数、类型注解、模式匹配等全部拒绝；
 * - 表达式不能位于推导式 / 生成器表达式、lambda、f-string 插值、yield 内部（这些
 *   位置提前求值会改变作用域或求值时机）；整条推导式 / f-string 作为整体可提取；
 * - 赋值目标（`=` 左侧）不提取，增强赋值（`+=`）语句不提取；
 * - 新变量名扫描全文标识符后取 `extracted` / `extracted_2` / …，避免与现有名字冲突；
 * - 只返回「真实可应用」的编辑，没有动作时返回 undefined（由上层如实返回空动作）。
 *
 * 未实现的候选（明确限制）：Extract function/method、Inline、Change signature、
 * Rename（rename 仍由 pyright 的 rename feature 提供）、Organize imports（pyright
 * 1.1.414 未通过 codeAction 返回；其 organizeimports 是未公开的命令）。
 */
import { pythonLanguage } from '@codemirror/lang-python'
import type { Position, Range, TextEdit } from '@zhangzhian/dsh-ide-shared/language-v2'

/** 「提取变量」动作标题（与 LSP action 的 title 一致）。 */
export const PYTHON_EXTRACT_VARIABLE_TITLE = 'Extract variable'

/** 「提取变量」动作 kind（可被 `only:['refactor']` 前缀匹配）。 */
export const PYTHON_EXTRACT_VARIABLE_KIND = 'refactor.extract'

/** 一次 Extract Variable 的结果（纯数据，可直接映射成 LSP CodeAction）。 */
export interface PythonExtractVariableResult {
  readonly title: string
  readonly kind: string
  /** 生成的新变量名（已避开文档中出现的所有标识符）。 */
  readonly name: string
  /** 被提取的表达式源码（trim 后）。 */
  readonly expression: string
  /** 单文件两个 TextEdit：先插入赋值，再替换表达式。 */
  readonly edits: readonly TextEdit[]
}

type PythonTree = ReturnType<typeof pythonLanguage.parser.parse>
type SyntaxNode = PythonTree['topNode']

/**
 * 可作为整体提取的表达式节点。来自 `@lezer/python` 的表达式规则；
 * 刻意不包含裸变量 / 字面量 / lambda / yield / 命名表达式。
 */
const EXTRACTABLE_EXPRESSION_NAMES: ReadonlySet<string> = new Set([
  'BinaryExpression',
  'UnaryExpression',
  'ConditionalExpression',
  'AwaitExpression',
  'CallExpression',
  'MemberExpression',
  'ParenthesizedExpression',
  'TupleExpression',
  'ArrayExpression',
  'ArrayComprehensionExpression',
  'DictionaryExpression',
  'DictionaryComprehensionExpression',
  'SetExpression',
  'SetComprehensionExpression',
  'ComprehensionExpression',
  'FormatString',
])

/** 所有表达式节点（含被拒绝的原子 / lambda 等，用于找「最小覆盖表达式」）。 */
const EXPRESSION_NODE_NAMES: ReadonlySet<string> = new Set([
  ...EXTRACTABLE_EXPRESSION_NAMES,
  'VariableName',
  'Number',
  'String',
  'ContinuedString',
  'Boolean',
  'None',
  '...',
  'LambdaExpression',
  'YieldExpression',
  'NamedExpression',
])

const SIMPLE_STATEMENT_NAMES: ReadonlySet<string> = new Set([
  'AssignStatement',
  'ExpressionStatement',
  'ReturnStatement',
])

/**
 * 表达式的严格祖先中出现即拒绝的节点。
 *
 * 推导式 / 生成器 / lambda / f-string 插值会改变作用域或求值上下文；TypeDef /
 * Decorator / ParamList 属于声明而非语句执行体；命名表达式与 yield 会引入额外绑定 /
 * 挂起语义。
 */
const FORBIDDEN_ANCESTOR_NAMES: ReadonlySet<string> = new Set([
  'LambdaExpression',
  'ArrayComprehensionExpression',
  'DictionaryComprehensionExpression',
  'SetComprehensionExpression',
  'ComprehensionExpression',
  'FormatString',
  'FormatReplacement',
  'TypeDef',
  'Decorator',
  'ParamList',
  'NamedExpression',
  'YieldExpression',
])

function lineStartsOf(text: string): readonly number[] {
  const starts: number[] = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

/** 0-based line/character → 文档偏移；越界或非整数返回 undefined。 */
export function offsetOfPythonPosition(
  text: string,
  starts: readonly number[],
  position: Position,
): number | undefined {
  const { line, character } = position
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return undefined
  if (line >= starts.length) return undefined
  const start = starts[line]
  if (start === undefined) return undefined
  let end = line + 1 < starts.length ? (starts[line + 1] ?? text.length) - 1 : text.length
  if (end > start && text.charCodeAt(end - 1) === 13) end -= 1
  if (start + character > end) return undefined
  return start + character
}

/** 文档偏移 → 0-based line/character（offset 截断到文档内）。 */
export function pythonPositionOfOffset(text: string, starts: readonly number[], offset: number): Position {
  const clamped = Math.min(Math.max(0, Math.trunc(offset)), text.length)
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if ((starts[mid] ?? 0) <= clamped) low = mid
    else high = mid - 1
  }
  return { line: low, character: clamped - (starts[low] ?? 0) }
}

function hasErrorNode(node: SyntaxNode): boolean {
  if (node.type.isError || node.name === '⚠') return true
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (hasErrorNode(child)) return true
  }
  return false
}

function hasDirectChildNamed(node: SyntaxNode, name: string): boolean {
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === name) return true
  }
  return false
}

function hasDescendantNamed(node: SyntaxNode, name: string): boolean {
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === name || hasDescendantNamed(child, name)) return true
  }
  return false
}

/** 扫描全文标识符（含字符串 / 注释，偏保守），生成不冲突的新变量名。 */
export function freshPythonVariableName(text: string, base = 'extracted'): string {
  const used = new Set<string>()
  const identifier = /[A-Za-z_][A-Za-z0-9_]*/gu
  let match: RegExpExecArray | null
  while ((match = identifier.exec(text)) !== null) used.add(match[0])
  if (!used.has(base)) return base
  let suffix = 2
  for (;;) {
    const candidate = `${base}_${suffix}`
    if (!used.has(candidate)) return candidate
    suffix += 1
  }
}

function candidateNodesFor(
  nodes: readonly SyntaxNode[],
  start: number,
  end: number,
  cursor: boolean,
): readonly SyntaxNode[] {
  const covering = nodes.filter(
    (node) =>
      EXPRESSION_NODE_NAMES.has(node.name) &&
      (cursor ? node.from <= start && node.to >= start : node.from <= start && node.to >= end),
  )
  covering.sort((left, right) => {
    const bySize = left.to - left.from - (right.to - right.from)
    if (bySize !== 0) return bySize
    return right.from - left.from
  })
  return covering
}

/**
 * 在当前选区 / 光标位置计算一个 Extract Variable 重构。
 *
 * @param text - 当前文档全文（编辑器 overlay；不是过期磁盘内容）。
 * @param range - 0-based 选区；空选区按光标位置取最小可提取表达式。
 * @returns 动作与单文件编辑；没有安全可用的提取时返回 undefined。
 */
export function extractVariableAt(text: string, range: Range): PythonExtractVariableResult | undefined {
  const starts = lineStartsOf(text)
  const startOffset = offsetOfPythonPosition(text, starts, range.start)
  const endOffset = offsetOfPythonPosition(text, starts, range.end)
  if (startOffset === undefined || endOffset === undefined || endOffset < startOffset) return undefined

  // 去掉选区两端空白；只剩光标时按光标处理。
  let selectedStart = startOffset
  let selectedEnd = endOffset
  while (selectedStart < selectedEnd && /\s/u.test(text[selectedStart] ?? '')) selectedStart += 1
  while (selectedEnd > selectedStart && /\s/u.test(text[selectedEnd - 1] ?? '')) selectedEnd -= 1
  const cursor = selectedStart === selectedEnd

  const tree = pythonLanguage.parser.parse(text)
  if (hasErrorNode(tree.topNode)) return undefined

  const nodes: SyntaxNode[] = []
  const stack: SyntaxNode[] = [tree.topNode]
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === undefined) continue
    nodes.push(node)
    for (let child = node.firstChild; child !== null; child = child.nextSibling) stack.push(child)
  }

  const candidates = candidateNodesFor(nodes, selectedStart, selectedEnd, cursor)
  let candidate: SyntaxNode | undefined
  if (cursor) {
    // 光标：跳过裸变量 / 字面量 / lambda 等不可提取表达式，找到最小的可提取表达式；
    // 该表达式若被安全规则拒绝，不再向外层回退（避免悄悄提取更大的范围）。
    candidate = candidates.find((node) => EXTRACTABLE_EXPRESSION_NAMES.has(node.name))
  } else {
    // 非空选区：看最小覆盖表达式；它是原子 / lambda 等就明确不提供动作。
    const smallest = candidates[0]
    if (smallest === undefined || !EXTRACTABLE_EXPRESSION_NAMES.has(smallest.name)) return undefined
    candidate = smallest
  }
  if (candidate === undefined) return undefined

  // 最近的简单语句（赋值 / 表达式语句 / return）。
  let statement: SyntaxNode | undefined
  for (let ancestor = candidate.parent; ancestor !== null; ancestor = ancestor.parent) {
    if (SIMPLE_STATEMENT_NAMES.has(ancestor.name)) {
      statement = ancestor
      break
    }
  }
  if (statement === undefined) return undefined

  // 候选表达式到包含语句之间的严格祖先：作用域 / 求值时机敏感结构一律拒绝。
  for (let ancestor = candidate.parent; ancestor !== null && ancestor !== statement; ancestor = ancestor.parent) {
    if (FORBIDDEN_ANCESTOR_NAMES.has(ancestor.name)) return undefined
    // 生成器表达式在 Lezer 里没有独立包装节点：`f(x for x in xs)` 的 `for` 是
    // ArgList 的直接子 token。表达式祖先里出现 `for` 即视为生成器 / 推导式内部。
    if (hasDirectChildNamed(ancestor, 'for')) return undefined
  }
  if (hasDescendantNamed(candidate, 'YieldExpression')) return undefined

  // 赋值语句只允许 `=` 右侧（不能提取赋值目标）；`x = y = expr` 取最后一个 `=`。
  if (statement.name === 'AssignStatement') {
    let assignOpEnd: number | undefined
    for (let child = statement.firstChild; child !== null; child = child.nextSibling) {
      if (child.name === 'AssignOp') assignOpEnd = child.to
    }
    if (assignOpEnd === undefined || candidate.from < assignOpEnd) return undefined
  }

  // 语句必须独占行首（只有缩进）：拒绝 `if x: y = ...` / `a = 1; b = ...` 这类行内语句。
  const statementLineStart = text.lastIndexOf('\n', statement.from - 1) + 1
  const indent = text.slice(statementLineStart, statement.from)
  if (!/^[ \t]*$/u.test(indent)) return undefined

  const expression = text.slice(candidate.from, candidate.to)
  if (expression.trim() === '') return undefined

  const name = freshPythonVariableName(text, 'extracted')
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const insertionPosition = pythonPositionOfOffset(text, starts, statementLineStart)
  const replaceStart = pythonPositionOfOffset(text, starts, candidate.from)
  const replaceEnd = pythonPositionOfOffset(text, starts, candidate.to)
  const edits: TextEdit[] = [
    {
      range: { start: insertionPosition, end: insertionPosition },
      newText: `${indent}${name} = ${expression}${eol}`,
    },
    {
      range: { start: replaceStart, end: replaceEnd },
      newText: name,
    },
  ]
  return {
    title: PYTHON_EXTRACT_VARIABLE_TITLE,
    kind: PYTHON_EXTRACT_VARIABLE_KIND,
    name,
    expression,
    edits,
  }
}
