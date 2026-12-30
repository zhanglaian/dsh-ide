/**
 * Python 类型层次（Type Hierarchy）—— 本包实现的 `native-semantic` 能力。
 *
 * 背景：pyright 1.1.414 的 initialize 只宣布 `callHierarchyProvider: true`，没有
 * `typeHierarchyProvider`（调用 `textDocument/prepareTypeHierarchy` 会得到
 * `-32601 Unhandled method`）。因此本包用已有的 `@codemirror/lang-python` Lezer
 * Python 语法树解析工作区内的类定义与基类关系，经只读 `WorkspaceReadPort`
 * 访问 `.py` / `.pyi` 文件，提供真正可解析的 `typeHierarchyPrepare` /
 * `typeHierarchySupertypes` / `typeHierarchySubtypes`。
 *
 * 解析/解析范围（保守、不做猜测）：
 * - 只收集模块顶层与嵌套类定义（跳过函数/lambda 内部的局部类）；条目 kind 固定
 *   `class`，`range` 为类定义整体，`selectionRange` 为类名；
 * - 基类支持工作区闭环：同文件类、`from ... import ... [as ...]`（含相对导入与
 *   括号多行）、`import ... [as ...]` 后点号路径、通配导入、模块 re-export（from
 *   导入链、通配再导出）、包 `__init__.py` / `.pyi` 与常见 `src/` 布局的模块后缀匹配；
 * - 泛型下标（`Generic[T]` / `Base[T, U]`）按底层基类路径处理；`metaclass=...`、
 *   `*bases` 等非类基类参数忽略；
 * - `object`、内置/第三方/未知基类不创建伪造条目，直接省略（supertypes 只返回能
 *   在工作区解析到的直接基类）；不猜测未导入的外部模块；
 * - `supertypes` / `subtypes` 只返回直接关系（LSP 客户端按需继续展开树）；
 *   同名歧义/无法唯一解析时省略该基类；
 * - 多根工作区把 `ctx.root` 原样传给 WorkspaceReadPort；URI 一律工作区相对 POSIX
 *   路径（与 shared DTO / 端口约定一致）；
 * - 没有 workspace 端口时安静返回空数组；工作区文件数上限默认 400，跳过常见依赖/
 *   缓存目录，避免为一次导航遍历 `venv` / `node_modules`。
 *
 * 已知限制：仅解析当前磁盘文本（native-semantic 的 handle 拿不到编辑器未保存
 * overlay）；不支持动态基类、`__mro_entries__`、类型别名/泛型参数替换、未导入模块
 * 的推断；仅 `.py` / `.pyi` 文件。这些限制与「不伪造外部库类型」一致。
 */
import { pythonLanguage } from '@codemirror/lang-python'
import type {
  FeatureId,
  Position,
  ProviderCallContext,
  Range,
  TypeHierarchyItem,
  TypeHierarchyPrepareRequest,
  TypeHierarchySubtypesRequest,
  TypeHierarchySupertypesRequest,
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'

type PythonTree = ReturnType<typeof pythonLanguage.parser.parse>
type SyntaxNode = PythonTree['topNode']

/** 默认一次索引最多读取的 Python 文件数。 */
export const PYTHON_TYPE_HIERARCHY_DEFAULT_MAX_FILES = 400

/** 本 provider 真实实现的三个类型层次 feature id。 */
export const PYTHON_TYPE_HIERARCHY_FEATURES: readonly FeatureId[] = Object.freeze([
  'typeHierarchyPrepare',
  'typeHierarchySupertypes',
  'typeHierarchySubtypes',
])

/** 解析/索引期间跳过的目录名（与工作区搜索常见排除项一致）。 */
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  '.tox',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
])

/** 一条导入目标：目标模块（路径分段）+ 模块内符号路径分段。 */
interface PythonSymbolTarget {
  readonly moduleParts: readonly string[]
  readonly symbolParts: readonly string[]
}

/** 一个工作区 Python 文件的解析结果。 */
export interface PythonTypeHierarchyFileIndex {
  readonly uri: string
  readonly text: string
  readonly lineStarts: readonly number[]
  readonly moduleParts: readonly string[]
  readonly isPackage: boolean
  readonly classes: readonly PythonTypeHierarchyClass[]
  readonly fromImports: ReadonlyMap<string, PythonSymbolTarget>
  readonly wildcardImports: readonly (readonly string[])[]
  readonly moduleAliases: ReadonlyMap<string, readonly string[]>
}

/** 一个被解析出的类定义。 */
export interface PythonTypeHierarchyClass {
  readonly id: string
  readonly uri: string
  readonly name: string
  readonly qualifiedName: string
  readonly range: Range
  readonly selectionRange: Range
  /** 基类表达式归一化后的点号路径（未解析，如 `models.Animal` / `Animal`）。 */
  readonly bases: readonly string[]
  /** 类定义头（`class` 关键字到 body 之前）的偏移，用于 prepare 光标命中。 */
  readonly headerFrom: number
  readonly headerTo: number
  readonly nameFrom: number
  readonly nameTo: number
}

/** 整个工作区的类型层次索引（纯数据，无 IO）。 */
export interface PythonTypeHierarchyIndex {
  readonly files: readonly PythonTypeHierarchyFileIndex[]
  readonly byUri: ReadonlyMap<string, PythonTypeHierarchyFileIndex>
  readonly classes: readonly PythonTypeHierarchyClass[]
  readonly byId: ReadonlyMap<string, PythonTypeHierarchyClass>
  readonly modulesByKey: ReadonlyMap<string, readonly PythonTypeHierarchyFileIndex[]>
}

/** 提供给 provider 的选项。 */
export interface PythonTypeHierarchyHandlerOptions {
  /** 最大索引文件数；默认 {@link PYTHON_TYPE_HIERARCHY_DEFAULT_MAX_FILES}。 */
  readonly maxFiles?: number | undefined
}

const DOTTED_IDENTIFIER = /^[\p{ID_Start}_][\p{ID_Continue}]*(?:\.[\p{ID_Start}_][\p{ID_Continue}]*)*$/u

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function lineStartsOf(text: string): readonly number[] {
  const starts: number[] = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function offsetOfPosition(text: string, starts: readonly number[], position: Position): number | undefined {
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

function positionOfOffset(text: string, starts: readonly number[], offset: number): Position {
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

function rangeOfOffsets(text: string, starts: readonly number[], from: number, to: number): Range {
  return { start: positionOfOffset(text, starts, from), end: positionOfOffset(text, starts, to) }
}

function moduleInfoOf(uri: string): { readonly moduleParts: readonly string[]; readonly isPackage: boolean } {
  const segments = uri
    .replace(/\\/gu, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
  const file = segments.pop() ?? ''
  const isPackage = file === '__init__.py' || file === '__init__.pyi'
  const stem = file.replace(/\.(?:py|pyi)$/u, '')
  return {
    moduleParts: isPackage ? segments : [...segments, stem].filter((segment) => segment !== ''),
    isPackage,
  }
}

/** `Generic[T]` / `Base[T, U]` → 底层点号路径；非法基类表达式返回 undefined。 */
export function normalizePythonBaseExpression(raw: string): string | undefined {
  let text = raw.trim()
  if (text === '' || text.startsWith('*')) return undefined
  const bracket = text.indexOf('[')
  if (bracket >= 0) {
    let depth = 0
    let end = -1
    for (let index = bracket; index < text.length; index += 1) {
      const char = text[index]
      if (char === '[') depth += 1
      else if (char === ']') {
        depth -= 1
        if (depth === 0) {
          end = index
          break
        }
      }
    }
    if (end !== text.length - 1) return undefined
    text = text.slice(0, bracket).trim()
  }
  text = text.replace(/\s+/gu, '')
  return DOTTED_IDENTIFIER.test(text) ? text : undefined
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = []
  for (let child = node.firstChild; child !== null; child = child.nextSibling) children.push(child)
  return children
}

function findDirectChild(node: SyntaxNode, name: string): SyntaxNode | undefined {
  for (let child = node.firstChild; child !== null; child = child.nextSibling) {
    if (child.name === name) return child
  }
  return undefined
}

function basesFromArgList(argList: SyntaxNode, text: string): readonly string[] {
  const bases: string[] = []
  let current: SyntaxNode[] = []
  const flush = (): void => {
    if (current.length === 1) {
      const only = current[0]
      if (only !== undefined && (only.name === 'VariableName' || only.name === 'MemberExpression')) {
        const normalized = normalizePythonBaseExpression(text.slice(only.from, only.to))
        if (normalized !== undefined) bases.push(normalized)
      }
    }
    current = []
  }
  for (const child of directChildren(argList)) {
    if (child.name === ',') {
      flush()
      continue
    }
    if (child.name === '(' || child.name === ')' || child.name === 'Comment') continue
    current.push(child)
  }
  flush()
  return bases
}

function tokensOf(node: SyntaxNode, text: string): { readonly name: string; readonly text: string }[] {
  const tokens: { readonly name: string; readonly text: string }[] = []
  for (const child of directChildren(node)) {
    if (child.name === 'Comment') continue
    tokens.push({ name: child.name, text: text.slice(child.from, child.to) })
  }
  return tokens
}

function parseImportStatement(
  node: SyntaxNode,
  text: string,
  file: {
    readonly moduleParts: readonly string[]
    readonly isPackage: boolean
    readonly fromImports: Map<string, PythonSymbolTarget>
    readonly wildcardImports: (readonly string[])[]
    readonly moduleAliases: Map<string, readonly string[]>
  },
): void {
  const tokens = tokensOf(node, text)
  if (tokens.length === 0) return
  if (tokens[0]?.name === 'import') {
    // import a, b.c as d
    let group: { readonly name: string; readonly text: string }[] = []
    const flush = (): void => {
      const segments: string[] = []
      let alias: string | undefined
      let afterAs = false
      for (const token of group) {
        if (token.name === 'as') {
          afterAs = true
          continue
        }
        if (token.name !== 'VariableName') continue
        if (afterAs) alias = token.text
        else segments.push(token.text)
      }
      group = []
      if (segments.length === 0) return
      const local = alias ?? segments[0]
      if (local === undefined) return
      file.moduleAliases.set(local, alias === undefined ? [segments[0] ?? local] : [...segments])
    }
    for (const token of tokens.slice(1)) {
      if (token.name === ',') flush()
      else if (token.name === '(' || token.name === ')') continue
      else group.push(token)
    }
    flush()
    return
  }
  if (tokens[0]?.name !== 'from') return
  const importIndex = tokens.findIndex((token) => token.name === 'import')
  if (importIndex < 0) return
  const prefix = tokens.slice(1, importIndex)
  const suffix = tokens.slice(importIndex + 1)
  // 只有 `from` 之后、模块名之前的点才是相对导入层级；`pkg.base` 里的点属于模块路径。
  let dotCount = 0
  let sawModuleName = false
  const moduleNameParts: string[] = []
  for (const token of prefix) {
    if (token.name === 'VariableName') {
      sawModuleName = true
      moduleNameParts.push(token.text)
    } else if (!sawModuleName && /^\.+$/u.test(token.text)) {
      dotCount += token.text.length
    }
  }
  let baseModule: string[] | undefined
  if (dotCount > 0) {
    const packageParts = file.isPackage ? [...file.moduleParts] : [...file.moduleParts.slice(0, -1)]
    const up = dotCount - 1
    if (up > packageParts.length) return
    baseModule = [...packageParts.slice(0, packageParts.length - up), ...moduleNameParts]
  } else if (moduleNameParts.length > 0) {
    baseModule = [...moduleNameParts]
  }
  if (baseModule === undefined) return
  if (suffix.some((token) => token.name === '*')) {
    file.wildcardImports.push(baseModule)
    return
  }
  let group: { readonly name: string; readonly text: string }[] = []
  const flush = (): void => {
    const segments: string[] = []
    let alias: string | undefined
    let afterAs = false
    for (const token of group) {
      if (token.name === 'as') {
        afterAs = true
        continue
      }
      if (token.name !== 'VariableName') continue
      if (afterAs) alias = token.text
      else segments.push(token.text)
    }
    group = []
    if (segments.length === 0) return
    const local = alias ?? segments[segments.length - 1] ?? segments[0]
    if (local === undefined) return
    file.fromImports.set(local, { moduleParts: baseModule, symbolParts: segments })
  }
  for (const token of suffix) {
    if (token.name === ',') flush()
    else if (token.name === '(' || token.name === ')') continue
    else group.push(token)
  }
  flush()
}

/**
 * 纯逻辑：解析一个 Python 文件里的类定义 / 基类 / 导入。
 *
 * @param uri - 工作区相对 URI（用于条目与模块路径）。
 * @param text - 文件全文（UTF-16 偏移与 Lezer 一致）。
 */
export function parsePythonTypeHierarchyFile(uri: string, text: string): PythonTypeHierarchyFileIndex {
  const starts = lineStartsOf(text)
  const module = moduleInfoOf(uri)
  const classes: PythonTypeHierarchyClass[] = []
  const fromImports = new Map<string, PythonSymbolTarget>()
  const wildcardImports: (readonly string[])[] = []
  const moduleAliases = new Map<string, readonly string[]>()
  const importContext = {
    moduleParts: module.moduleParts,
    isPackage: module.isPackage,
    fromImports,
    wildcardImports,
    moduleAliases,
  }
  const tree = pythonLanguage.parser.parse(text)

  const visit = (node: SyntaxNode, classStack: readonly string[]): void => {
    if (node.name === 'FunctionDefinition' || node.name === 'LambdaExpression') return
    if (node.name === 'ClassDefinition') {
      const nameNode = findDirectChild(node, 'VariableName')
      if (nameNode !== undefined) {
        const name = text.slice(nameNode.from, nameNode.to)
        if (name !== '') {
          const qualifiedName = [...classStack, name].join('.')
          const argList = findDirectChild(node, 'ArgList')
          const body = findDirectChild(node, 'Body')
          classes.push({
            id: `${uri}#${qualifiedName}`,
            uri,
            name,
            qualifiedName,
            range: rangeOfOffsets(text, starts, node.from, node.to),
            selectionRange: rangeOfOffsets(text, starts, nameNode.from, nameNode.to),
            bases: argList === undefined ? [] : basesFromArgList(argList, text),
            headerFrom: node.from,
            headerTo: body?.from ?? nameNode.to,
            nameFrom: nameNode.from,
            nameTo: nameNode.to,
          })
          const nextStack = [...classStack, name]
          for (const child of directChildren(node)) {
            if (child.name === 'Body') visit(child, nextStack)
          }
          return
        }
      }
      return
    }
    if (node.name === 'ImportStatement') {
      if (classStack.length === 0) parseImportStatement(node, text, importContext)
      return
    }
    for (const child of directChildren(node)) visit(child, classStack)
  }
  visit(tree.topNode, [])

  return {
    uri,
    text,
    lineStarts: starts,
    moduleParts: module.moduleParts,
    isPackage: module.isPackage,
    classes,
    fromImports,
    wildcardImports,
    moduleAliases,
  }
}

/** 纯逻辑：从已解析文件构建工作区类型层次索引。 */
export function buildPythonTypeHierarchyIndex(
  files: readonly { readonly uri: string; readonly text: string }[],
): PythonTypeHierarchyIndex {
  const parsed: PythonTypeHierarchyFileIndex[] = []
  const byUri = new Map<string, PythonTypeHierarchyFileIndex>()
  const byId = new Map<string, PythonTypeHierarchyClass>()
  const modulesByKey = new Map<string, PythonTypeHierarchyFileIndex[]>()
  for (const file of files) {
    if (byUri.has(file.uri)) continue
    const index = parsePythonTypeHierarchyFile(file.uri, file.text)
    parsed.push(index)
    byUri.set(file.uri, index)
    for (const cls of index.classes) byId.set(cls.id, cls)
    const key = index.moduleParts.join('.')
    if (key !== '') {
      const entries = modulesByKey.get(key)
      if (entries === undefined) modulesByKey.set(key, [index])
      else entries.push(index)
    }
  }
  const classes: PythonTypeHierarchyClass[] = []
  for (const file of parsed) classes.push(...file.classes)
  return { files: parsed, byUri, classes, byId, modulesByKey }
}

function endsWithParts(parts: readonly string[], suffix: readonly string[]): boolean {
  if (parts.length < suffix.length) return false
  const offset = parts.length - suffix.length
  for (let index = 0; index < suffix.length; index += 1) {
    if (parts[offset + index] !== suffix[index]) return false
  }
  return true
}

function filesForModule(index: PythonTypeHierarchyIndex, moduleParts: readonly string[]): readonly PythonTypeHierarchyFileIndex[] {
  if (moduleParts.length === 0) return []
  const exact = index.modulesByKey.get(moduleParts.join('.'))
  if (exact !== undefined && exact.length > 0) return exact
  // 常见 src/ 布局：输入只有包内模块路径；只有唯一后缀匹配时才采用，避免歧义猜测。
  const matches = index.files.filter(
    (file) => file.moduleParts.length > moduleParts.length && endsWithParts(file.moduleParts, moduleParts),
  )
  return matches.length === 1 ? matches : []
}

function hasModule(index: PythonTypeHierarchyIndex, moduleParts: readonly string[]): boolean {
  return filesForModule(index, moduleParts).length > 0
}

function resolveSymbolPath(
  index: PythonTypeHierarchyIndex,
  moduleParts: readonly string[],
  symbolParts: readonly string[],
  visited: Set<string>,
): string | undefined {
  if (symbolParts.length === 0) return undefined
  const key = `${moduleParts.join('.')}::${symbolParts.join('.')}`
  if (visited.has(key)) return undefined
  visited.add(key)
  const symbolJoined = symbolParts.join('.')
  for (const file of filesForModule(index, moduleParts)) {
    const local = file.classes.find((cls) => cls.qualifiedName === symbolJoined)
    if (local !== undefined) return local.id
    const first = symbolParts[0]
    const rest = symbolParts.slice(1)
    if (first === undefined) continue
    const target = file.fromImports.get(first)
    if (target !== undefined) {
      const targetModule = [...target.moduleParts, ...target.symbolParts]
      if (rest.length > 0 && hasModule(index, targetModule)) {
        const viaModule = resolveSymbolPath(index, targetModule, rest, visited)
        if (viaModule !== undefined) return viaModule
      }
      const viaSymbol = resolveSymbolPath(index, target.moduleParts, [...target.symbolParts, ...rest], visited)
      if (viaSymbol !== undefined) return viaSymbol
    }
    for (const wildcard of file.wildcardImports) {
      const viaWildcard = resolveSymbolPath(index, wildcard, symbolParts, visited)
      if (viaWildcard !== undefined) return viaWildcard
    }
  }
  return undefined
}

function resolveDottedFromModule(
  index: PythonTypeHierarchyIndex,
  moduleParts: readonly string[],
  remainder: readonly string[],
  visited: Set<string>,
): string | undefined {
  if (remainder.length === 0) return undefined
  const combined = [...moduleParts, ...remainder]
  for (let split = combined.length - 1; split >= moduleParts.length; split -= 1) {
    const candidateModule = combined.slice(0, split)
    const candidateSymbol = combined.slice(split)
    if (candidateSymbol.length === 0 || !hasModule(index, candidateModule)) continue
    const found = resolveSymbolPath(index, candidateModule, candidateSymbol, visited)
    if (found !== undefined) return found
  }
  return undefined
}

function resolveBaseClassId(
  index: PythonTypeHierarchyIndex,
  file: PythonTypeHierarchyFileIndex,
  cls: PythonTypeHierarchyClass,
  basePath: string,
  visited: Set<string>,
): string | undefined {
  const segments = basePath.split('.')
  const first = segments[0]
  if (first === undefined) return undefined
  const localNames: string[] = [basePath]
  if (cls.qualifiedName.includes('.') && segments.length === 1) {
    const enclosing = cls.qualifiedName.split('.').slice(0, -1)
    for (let length = enclosing.length; length >= 1; length -= 1) {
      localNames.push([...enclosing.slice(0, length), basePath].join('.'))
    }
  }
  for (const name of localNames) {
    const local = file.classes.find((candidate) => candidate.qualifiedName === name)
    if (local !== undefined) return local.id
  }
  const rest = segments.slice(1)
  const fromTarget = file.fromImports.get(first)
  if (fromTarget !== undefined) {
    const targetModule = [...fromTarget.moduleParts, ...fromTarget.symbolParts]
    if (rest.length > 0 && hasModule(index, targetModule)) {
      const viaModule = resolveSymbolPath(index, targetModule, rest, visited)
      if (viaModule !== undefined) return viaModule
    }
    const viaSymbol = resolveSymbolPath(index, fromTarget.moduleParts, [...fromTarget.symbolParts, ...rest], visited)
    if (viaSymbol !== undefined) return viaSymbol
    return undefined
  }
  const aliasModule = file.moduleAliases.get(first)
  if (aliasModule !== undefined && rest.length > 0) {
    return resolveDottedFromModule(index, aliasModule, rest, visited)
  }
  for (const wildcard of file.wildcardImports) {
    const viaWildcard = resolveSymbolPath(index, wildcard, segments, visited)
    if (viaWildcard !== undefined) return viaWildcard
  }
  return undefined
}

const baseIdCaches = new WeakMap<PythonTypeHierarchyIndex, Map<string, readonly string[]>>()

function resolvedBaseIds(index: PythonTypeHierarchyIndex, cls: PythonTypeHierarchyClass): readonly string[] {
  let cache = baseIdCaches.get(index)
  if (cache === undefined) {
    cache = new Map<string, readonly string[]>()
    baseIdCaches.set(index, cache)
  }
  const cached = cache.get(cls.id)
  if (cached !== undefined) return cached
  const file = index.byUri.get(cls.uri)
  const ids: string[] = []
  if (file !== undefined) {
    for (const basePath of cls.bases) {
      const id = resolveBaseClassId(index, file, cls, basePath, new Set())
      if (id !== undefined && id !== cls.id && !ids.includes(id)) ids.push(id)
    }
  }
  cache.set(cls.id, ids)
  return ids
}

function typeHierarchyItemOf(cls: PythonTypeHierarchyClass): TypeHierarchyItem {
  return {
    name: cls.name,
    kind: 'class',
    uri: cls.uri,
    range: cls.range,
    selectionRange: cls.selectionRange,
    data: {
      language: 'python',
      uri: cls.uri,
      qualifiedName: cls.qualifiedName,
    },
  }
}

function rangesEqual(left: Range, right: Range): boolean {
  return (
    left.start.line === right.start.line &&
    left.start.character === right.start.character &&
    left.end.line === right.end.line &&
    left.end.character === right.end.character
  )
}

function classFromItem(index: PythonTypeHierarchyIndex, item: TypeHierarchyItem): PythonTypeHierarchyClass | undefined {
  if (isRecord(item.data)) {
    const uri = item.data['uri']
    const qualifiedName = item.data['qualifiedName']
    if (typeof uri === 'string' && typeof qualifiedName === 'string') {
      const byData = index.byId.get(`${uri}#${qualifiedName}`)
      if (byData !== undefined) return byData
    }
  }
  const candidates = index.classes.filter((cls) => cls.uri === item.uri && cls.name === item.name)
  if (candidates.length === 0) return undefined
  const exactSelection = candidates.find((cls) => rangesEqual(cls.selectionRange, item.selectionRange))
  if (exactSelection !== undefined) return exactSelection
  const exactRange = candidates.find((cls) => rangesEqual(cls.range, item.range))
  if (exactRange !== undefined) return exactRange
  if (candidates.length === 1) return candidates[0]
  return (
    candidates.find(
      (cls) =>
        cls.selectionRange.start.line === item.selectionRange.start.line &&
        cls.selectionRange.start.character === item.selectionRange.start.character,
    ) ?? candidates[0]
  )
}

/** 纯逻辑：prepare —— 位置在类名 / 类定义头内时返回该类（嵌套类优先）。 */
export function preparePythonTypeHierarchy(
  index: PythonTypeHierarchyIndex,
  uri: string,
  position: Position,
): readonly TypeHierarchyItem[] {
  const file = index.byUri.get(uri)
  if (file === undefined) return []
  const offset = offsetOfPosition(file.text, file.lineStarts, position)
  if (offset === undefined) return []
  const inName = file.classes
    .filter((cls) => cls.nameFrom <= offset && offset <= cls.nameTo)
    .sort((left, right) => right.qualifiedName.split('.').length - left.qualifiedName.split('.').length)
  const target = inName[0]
  if (target !== undefined) return [typeHierarchyItemOf(target)]
  const inHeader = file.classes
    .filter((cls) => cls.headerFrom <= offset && offset <= cls.headerTo)
    .sort((left, right) => right.qualifiedName.split('.').length - left.qualifiedName.split('.').length)
  const headerTarget = inHeader[0]
  return headerTarget === undefined ? [] : [typeHierarchyItemOf(headerTarget)]
}

/** 纯逻辑：给定类型条目返回工作区内可解析的直接基类（`object` / 外部基类省略）。 */
export function pythonTypeHierarchySupertypes(
  index: PythonTypeHierarchyIndex,
  item: TypeHierarchyItem,
): readonly TypeHierarchyItem[] {
  const cls = classFromItem(index, item)
  if (cls === undefined) return []
  const result: TypeHierarchyItem[] = []
  for (const baseId of resolvedBaseIds(index, cls)) {
    const base = index.byId.get(baseId)
    if (base !== undefined) result.push(typeHierarchyItemOf(base))
  }
  return result
}

/** 纯逻辑：给定类型条目返回工作区内直接子类（按 name / uri 稳定排序）。 */
export function pythonTypeHierarchySubtypes(
  index: PythonTypeHierarchyIndex,
  item: TypeHierarchyItem,
): readonly TypeHierarchyItem[] {
  const cls = classFromItem(index, item)
  if (cls === undefined) return []
  const result: PythonTypeHierarchyClass[] = []
  for (const candidate of index.classes) {
    if (candidate.id === cls.id) continue
    if (resolvedBaseIds(index, candidate).includes(cls.id)) result.push(candidate)
  }
  result.sort((left, right) => {
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    if (left.uri !== right.uri) return left.uri < right.uri ? -1 : 1
    return left.selectionRange.start.line - right.selectionRange.start.line
  })
  return result.map(typeHierarchyItemOf)
}

/**
 * 递归发现工作区 `.py` / `.pyi` 文件；跳过依赖/缓存目录与符号链接。
 * `workspace.list` 为空时退回 `workspace.search`（部分最小端口只实现 search）。
 */
export async function collectPythonTypeHierarchyFiles(
  workspace: WorkspaceReadPort,
  root: string,
  maxFiles: number = PYTHON_TYPE_HIERARCHY_DEFAULT_MAX_FILES,
): Promise<readonly string[]> {
  const limit = Number.isFinite(maxFiles) && maxFiles > 0 ? Math.floor(maxFiles) : PYTHON_TYPE_HIERARCHY_DEFAULT_MAX_FILES
  const files: string[] = []
  const seenFiles = new Set<string>()
  const queue: { readonly uri: string; readonly depth: number }[] = [{ uri: '', depth: 0 }]
  while (queue.length > 0 && files.length < limit) {
    const current = queue.shift()
    if (current === undefined || current.depth > 16) continue
    let entries
    try {
      entries = await workspace.list(current.uri, root)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files.length >= limit) break
      if (entry.kind === 'directory') {
        if (current.depth < 16 && !SKIPPED_DIRECTORIES.has(entry.name)) {
          queue.push({ uri: entry.uri, depth: current.depth + 1 })
        }
        continue
      }
      if (entry.kind !== 'file' || !/\.(?:py|pyi)$/u.test(entry.name)) continue
      if (!seenFiles.has(entry.uri)) {
        seenFiles.add(entry.uri)
        files.push(entry.uri)
      }
    }
  }
  if (files.length === 0) {
    for (const glob of ['*.py', '*.pyi']) {
      let matches
      try {
        matches = await workspace.search({ query: 'class', glob, limit }, root)
      } catch {
        continue
      }
      for (const match of matches) {
        if (files.length >= limit) break
        if (!seenFiles.has(match.uri)) {
          seenFiles.add(match.uri)
          files.push(match.uri)
        }
      }
    }
  }
  return files
}

/** 工作区扫描 + 构建索引；目标 URI 不在列表里也会单独读取（如临时/未索引文件）。 */
export async function loadPythonTypeHierarchyIndex(
  workspace: WorkspaceReadPort,
  root: string,
  extraUris: readonly string[],
  maxFiles: number = PYTHON_TYPE_HIERARCHY_DEFAULT_MAX_FILES,
): Promise<PythonTypeHierarchyIndex> {
  const discovered = await collectPythonTypeHierarchyFiles(workspace, root, maxFiles)
  const uris: string[] = []
  const seen = new Set<string>()
  for (const uri of [...discovered, ...extraUris]) {
    if (typeof uri !== 'string' || uri === '' || seen.has(uri)) continue
    seen.add(uri)
    uris.push(uri)
  }
  const files: { readonly uri: string; readonly text: string }[] = []
  for (const uri of uris) {
    let text
    try {
      text = await workspace.readFile(uri, root)
    } catch {
      continue
    }
    if (typeof text === 'string') files.push({ uri, text })
  }
  return buildPythonTypeHierarchyIndex(files)
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  const reason: unknown = signal.reason
  if (reason instanceof Error) throw reason
  const error = new Error('the Python type hierarchy request was aborted')
  error.name = 'AbortError'
  throw error
}

/**
 * `python#type-hierarchy` 的请求处理（配合 providers.ts 的 provider 工厂）。
 *
 * 仅处理三个 typeHierarchy feature；返回类型层次条目数组。没有 workspace 端口、
 * 无法读取文件或无可解析基类时返回空数组（不伪造外部类型）。
 */
export async function handlePythonTypeHierarchyRequest(
  feature: FeatureId,
  request: unknown,
  ctx: ProviderCallContext,
  workspace: WorkspaceReadPort | undefined,
  options: PythonTypeHierarchyHandlerOptions = {},
): Promise<readonly TypeHierarchyItem[]> {
  if (!PYTHON_TYPE_HIERARCHY_FEATURES.includes(feature)) {
    throw new Error(`python#type-hierarchy does not implement feature "${feature}"`)
  }
  throwIfAborted(ctx.signal)
  if (workspace === undefined) {
    ctx.log('debug', `type hierarchy: no workspace read port (${feature})`)
    return []
  }
  let targetUri: string | undefined
  if (feature === 'typeHierarchyPrepare') {
    const raw = request as TypeHierarchyPrepareRequest
    targetUri = raw.uri
  } else {
    const raw = request as TypeHierarchySupertypesRequest | TypeHierarchySubtypesRequest
    targetUri = isRecord(raw.item) && typeof raw.item.uri === 'string' ? raw.item.uri : undefined
  }
  const index = await loadPythonTypeHierarchyIndex(
    workspace,
    ctx.root,
    targetUri === undefined ? [] : [targetUri],
    options.maxFiles ?? PYTHON_TYPE_HIERARCHY_DEFAULT_MAX_FILES,
  )
  throwIfAborted(ctx.signal)
  if (feature === 'typeHierarchyPrepare') {
    const raw = request as TypeHierarchyPrepareRequest
    return preparePythonTypeHierarchy(index, raw.uri, raw.position)
  }
  if (feature === 'typeHierarchySupertypes') {
    const raw = request as TypeHierarchySupertypesRequest
    return pythonTypeHierarchySupertypes(index, raw.item)
  }
  const raw = request as TypeHierarchySubtypesRequest
  return pythonTypeHierarchySubtypes(index, raw.item)
}
