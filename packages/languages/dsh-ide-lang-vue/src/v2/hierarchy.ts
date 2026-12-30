/**
 * Vue 脚本层级 provider（`vue#hierarchy`，`native-semantic`）：Volar 2.2.12 的
 * `initialize` 不声明 `callHierarchyProvider` / `typeHierarchyProvider`，这里在插件
 * 进程内用 TypeScript 编译器 API 解析工作区源码，直接提供 shared 的 6 个层级
 * FeatureId：
 *
 * - `callHierarchyPrepare` / `callHierarchyIncomingCalls` / `callHierarchyOutgoingCalls`
 * - `typeHierarchyPrepare` / `typeHierarchySupertypes` / `typeHierarchySubtypes`
 *
 * ## 范围与语义
 *
 * - 解析 `.vue` 的 `<script>` / `<script setup>`（把 tag 与模板/样式区域替换为空格
 *   并保留换行，虚拟成同长度 `.vue.ts` / `.vue.tsx` 文件，行/列与原始文件逐字对齐），
 *   以及工作区内 `.ts` / `.tsx` / `.mts` / `.cts` / `.js` / `.jsx` / `.mjs` / `.cjs`
 *   源文件（跳过 `node_modules` / `dist` / `.git` 等目录，最多 600 个文件）。
 * - 调用层次：函数声明、类/对象方法、构造函数、访问器，以及赋值给变量 / 对象属性 /
 *   类字段的箭头函数或函数表达式。`incoming` / `outgoing` 通过 checker 的符号解析
 *   跨文件匹配调用点（支持相对路径 import 的 `.ts`/`.js`/`.vue`，含 `./X.vue`）；
 *   调用点为被调 callee 的标识符/属性名范围（0-based 半开），不伪造位置。
 * - 类型层次：`class` / `interface` 声明；`supertypes` 返回 `extends` / `implements`
 *   的目标（直接父类型，按 heritage 顺序），`subtypes` 返回工作区内直接继承/实现该
 *   类型的 class/interface。来自裸包名（`node_modules` 等未扫描内容）的父类型会被
 *   省略。
 * - 模板中的组件标签 / 模板表达式不参与层级（不推断 Vue 模板语义，也不伪造调用
 *   位置）；`<script src="...">` 不展开。
 * - 需要 TypeScript 编译器 API（`import('typescript')`，从宿主模块解析路径取——
 *   本仓库根 `node_modules/typescript` 已安装；不新增 npm 依赖）。加载失败时返回
 *   可读 `provider-failed`（不伪造空结果）。同一请求内不缓存工作区内容，每次都经
 *   `WorkspaceReadPort` 读取当前磁盘状态（未保存的编辑器缓冲区不会体现）。
 * - 读取工作区只经 `ports.workspace`（`project.read`）；缺少端口或未授权时抛
 *   `ProviderError { domain:'permission', code:'permission-denied' }`。不 import
 *   `node:fs` / `node:child_process`。
 *
 * ## provider 选择
 *
 * manifest 中 `vue#hierarchy` 的 `priority: -10`（语言服务 provider 默认 0）。当前
 * `vue#language-server` 不声明这 6 个 FeatureId，所以它们只会被 native provider 选中；
 * 若将来 Volar 声明了某个层级 feature（manifest 声明 + 握手能力），该 feature 会优先
 * 选语言服务 provider，不会重复选择 native 回退；握手未声明的 feature 仍回退到本
 * provider（shared resolver 按 feature 逐项选主候选）。
 */
import type * as Ts from 'typescript'
import type {
  CallHierarchyIncomingCall,
  CallHierarchyIncomingCallsRequest,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CallHierarchyOutgoingCallsRequest,
  CallHierarchyPrepareRequest,
  FeatureId,
  FeatureProviderDescriptor,
  FeatureRequest,
  FeatureResponse,
  ManifestProvider,
  NativeSemanticProvider,
  Position,
  ProviderCallContext,
  ProviderFailure,
  ProviderId,
  ProviderPorts,
  Range,
  TypeHierarchyItem,
  TypeHierarchyPrepareRequest,
  TypeHierarchySubtypesRequest,
  TypeHierarchySupertypesRequest,
  WorkspaceReadPort,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  ProviderError,
  isRecord,
  manifestProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { VUE_PACK_ID, VUE_V2_MANIFEST } from './manifest.js'

/** manifest / canonical id 使用的包内 provider key。 */
export const VUE_HIERARCHY_PROVIDER_LOCAL_ID = 'hierarchy'

/** 最多扫描的工作区源文件数（超过后结果只覆盖已读部分，README 记录限制）。 */
export const VUE_HIERARCHY_MAX_FILES = 600

/** 端口来源：对象、同步 getter 或异步 getter（每次调用求值）。 */
export type VueHierarchyPortsSource = ProviderPorts | (() => ProviderPorts | Promise<ProviderPorts>)

/** `createVueHierarchyProvider` 的选项。 */
export interface VueHierarchyProviderOptions {
  /** canonical id 前缀；默认 `vue`（`vue#hierarchy`）。 */
  readonly packId?: string | undefined
  /** 宿主端口 getter（注册函数传 `() => platform.portsFor(providerId)`）；省略 = `{}`。 */
  readonly ports?: VueHierarchyPortsSource | undefined
  /** 宿主平台标识（保留；行为不按平台分支）。 */
  readonly platform?: string | undefined
}

// ─────────────────────────── 类型与纯辅助 ───────────────────────────

type TsModule = typeof Ts

const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.nuxt',
  '.output',
  '.next',
  '.cache',
  '.dsh',
  '.vscode',
  '.idea',
  'target',
  '__pycache__',
])

const SOURCE_FILE_PATTERN = /\.(?:vue|ts|tsx|mts|cts|js|jsx|mjs|cjs)$/iu
const SCRIPT_BLOCK_PATTERN = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function makeFailure(
  providerId: ProviderId,
  domain: ProviderFailure['domain'],
  code: string,
  message: string,
): ProviderFailure {
  return { providerId, domain, code, message }
}

function joinUri(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`
}

function normalizeRoot(root: string | undefined): string {
  let value = (root ?? '').replace(/\\/gu, '/')
  while (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1)
  return value === '' ? '/workspace' : value
}

/** 工作区相对 URI 规范化（接受 root 下绝对路径；拒绝 `..` / 工作区外路径）。 */
function workspaceRelativeOf(raw: unknown, root: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  let value = raw.trim().replace(/\\/gu, '/')
  if (value === '') return undefined
  if (value.startsWith('file://')) {
    try {
      value = decodeURIComponent(new URL(value).pathname)
    } catch {
      return undefined
    }
  }
  const absolute = value.startsWith('/') || /^[A-Za-z]:\//u.test(value)
  if (absolute) {
    const base = normalizeRoot(root)
    if (base === '/' && value.startsWith('/')) {
      value = value.slice(1)
    } else if (value.startsWith(`${base}/`)) {
      value = value.slice(base.length + 1)
    } else {
      return undefined
    }
  }
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/\/+$/u, '')
  if (value === '' || value === '.') return undefined
  if (value.split('/').some((segment) => segment === '..')) return undefined
  return value
}

function posixDirname(uri: string): string {
  const slash = uri.lastIndexOf('/')
  return slash === -1 ? '' : uri.slice(0, slash)
}

/** 解析 `dir/import` 为工作区相对 URI（拒绝逃出工作区的 `..`）。 */
function resolveRelativeUri(baseDir: string, specifier: string): string | undefined {
  const segments = baseDir === '' ? [] : baseDir.split('/')
  for (const part of specifier.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (segments.length === 0) return undefined
      segments.pop()
    } else {
      segments.push(part)
    }
  }
  return segments.length === 0 ? undefined : segments.join('/')
}

function lineStartsOf(text: string): readonly number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

/** LSP Position（0-based UTF-16 line/character）→ 文本偏移；越界返回 undefined。 */
function offsetOfPosition(text: string, position: unknown): number | undefined {
  if (!isRecord(position)) return undefined
  const line = position['line']
  const character = position['character']
  if (
    typeof line !== 'number' ||
    !Number.isInteger(line) ||
    line < 0 ||
    typeof character !== 'number' ||
    !Number.isInteger(character) ||
    character < 0
  ) {
    return undefined
  }
  const starts = lineStartsOf(text)
  const start = starts[line]
  if (start === undefined) return undefined
  const lineEnd = starts[line + 1] === undefined ? text.length : starts[line + 1]! - 1
  const contentEnd = lineEnd > start && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd
  if (character > contentEnd - start) return undefined
  return start + character
}

function positionOfOffset(ts: TsModule, sourceFile: Ts.SourceFile, offset: number): Position {
  const clamped = Math.max(0, Math.min(offset, sourceFile.text.length))
  const lineCharacter = ts.getLineAndCharacterOfPosition(sourceFile, clamped)
  return { line: lineCharacter.line, character: lineCharacter.character }
}

function rangeOfOffsets(
  ts: TsModule,
  sourceFile: Ts.SourceFile,
  start: number,
  end: number,
): Range {
  return {
    start: positionOfOffset(ts, sourceFile, start),
    end: positionOfOffset(ts, sourceFile, end),
  }
}

function isRangeShape(value: unknown): value is Range {
  if (!isRecord(value)) return false
  const start = value['start']
  const end = value['end']
  const valid = (position: unknown): boolean =>
    isRecord(position) &&
    typeof position['line'] === 'number' &&
    Number.isFinite(position['line']) &&
    typeof position['character'] === 'number' &&
    Number.isFinite(position['character'])
  return valid(start) && valid(end)
}

interface SourceEntry {
  readonly uri: string
  /** 原始文件文本（位置/行列换算用；`.vue` 的脚本文本在建模时生成）。 */
  readonly text: string
}

interface HierarchyModel {
  readonly ts: TsModule
  readonly root: string
  readonly sources: readonly SourceEntry[]
  readonly uriToSource: ReadonlyMap<string, SourceEntry>
  readonly uriToVirtual: ReadonlyMap<string, string>
  readonly virtualToUri: ReadonlyMap<string, string>
  readonly program: Ts.Program
  readonly checker: Ts.TypeChecker
}

// ─────────────────────────── 工作区读取 / 虚拟文件 ───────────────────────────

async function collectSourceUris(
  workspace: WorkspaceReadPort,
  root: string,
  requiredUri: string | undefined,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const files: string[] = []
  const queue: string[] = ['']
  const seen = new Set<string>([''])
  while (queue.length > 0 && files.length < VUE_HIERARCHY_MAX_FILES) {
    if (signal.aborted) return files
    const directory = queue.shift()!
    let entries: readonly { readonly name: string; readonly kind: string }[]
    try {
      entries = await workspace.list(directory, root)
    } catch {
      entries = []
    }
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (files.length >= VUE_HIERARCHY_MAX_FILES) break
      if (!isRecord(entry) || typeof entry['name'] !== 'string' || typeof entry['kind'] !== 'string') continue
      const uri = joinUri(directory, entry['name'])
      if (entry['kind'] === 'directory') {
        if (SKIPPED_DIRECTORIES.has(entry['name']) || entry['name'].startsWith('.')) continue
        if (!seen.has(uri)) {
          seen.add(uri)
          queue.push(uri)
        }
        continue
      }
      if (entry['kind'] !== 'file') continue
      if (!SOURCE_FILE_PATTERN.test(uri) || uri.endsWith('.d.ts')) continue
      files.push(uri)
    }
  }
  if (requiredUri !== undefined && !files.includes(requiredUri) && files.length < VUE_HIERARCHY_MAX_FILES) {
    files.push(requiredUri)
  }
  return files
}

/**
 * 把 `.vue` 文本转换成与原文同长、同行列的脚本文本：仅保留 `<script>` /
 * `<script setup>` 的内容字符与全部换行，其它字符替换为空格。返回是否检测到
 * tsx/jsx 脚本（决定虚拟文件扩展名）。
 */
export function paddedScriptTextOf(text: string): { readonly text: string; readonly jsx: boolean } {
  const keep = new Uint8Array(text.length)
  let jsx = false
  SCRIPT_BLOCK_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SCRIPT_BLOCK_PATTERN.exec(text)) !== null) {
    const attributes = match[1] ?? ''
    if (/\blang\s*=\s*["']?(?:tsx|jsx)\b/iu.test(attributes)) jsx = true
    const content = match[2] ?? ''
    const contentStart = match.index + match[0].indexOf('>') + 1
    for (let index = contentStart; index < contentStart + content.length; index += 1) {
      keep[index] = 1
    }
  }
  let out = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (keep[index] === 1 || char === '\n' || char === '\r') out += char
    else out += ' '
  }
  return { text: out, jsx }
}

function extensionOfSpecifier(specifier: string): string | undefined {
  const match = /\.([cm]?[jt]sx?)$/iu.exec(specifier)
  return match === null ? undefined : `.${match[1]!.toLowerCase()}`
}

function tsExtensionOf(ts: TsModule, fileName: string): Ts.Extension {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.tsx')) return ts.Extension.Tsx
  if (lower.endsWith('.jsx')) return ts.Extension.Jsx
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return ts.Extension.Js
  return ts.Extension.Ts
}

function resolveModuleUri(
  uriToVirtual: ReadonlyMap<string, string>,
  containingUri: string,
  specifier: string,
): { readonly resolvedFileName: string; readonly extension: Ts.Extension } | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined
  const base = resolveRelativeUri(posixDirname(containingUri), specifier)
  if (base === undefined) return undefined
  const candidates: string[] = []
  if (base.toLowerCase().endsWith('.vue') || extensionOfSpecifier(base) !== undefined) {
    candidates.push(base)
  } else {
    for (const extension of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue']) {
      candidates.push(`${base}${extension}`)
    }
    for (const extension of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
      candidates.push(`${base}/index${extension}`)
    }
  }
  for (const candidate of candidates) {
    const virtual = uriToVirtual.get(candidate)
    if (virtual !== undefined) {
      return { resolvedFileName: virtual, extension: '.ts' as Ts.Extension }
    }
  }
  return undefined
}

// ─────────────────────────── 符号 / 层级条目模型 ───────────────────────────

interface FunctionSymbol {
  readonly key: string
  readonly uri: string
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly sourceFile: Ts.SourceFile
  readonly declStart: number
  readonly declEnd: number
  readonly nameStart: number
  readonly nameEnd: number
  readonly searchNode: Ts.Node
  readonly hasBody: boolean
}

interface TypeSymbol {
  readonly key: string
  readonly uri: string
  readonly name: string
  readonly kind: 'class' | 'interface'
  readonly detail?: string
  readonly sourceFile: Ts.SourceFile
  readonly declStart: number
  readonly declEnd: number
  readonly nameStart: number
  readonly nameEnd: number
  readonly node: Ts.ClassDeclaration | Ts.InterfaceDeclaration
}

function unwrapExpression(ts: TsModule, expression: Ts.Expression | undefined): Ts.Expression | undefined {
  let current = expression
  for (let depth = 0; depth < 16 && current !== undefined; depth += 1) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression
      continue
    }
    return current
  }
  return current
}

function isFunctionInitializerExpression(ts: TsModule, expression: Ts.Expression | undefined): expression is Ts.ArrowFunction | Ts.FunctionExpression {
  const unwrapped = unwrapExpression(ts, expression)
  return unwrapped !== undefined && (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped))
}

function propertyNameText(ts: TsModule, name: Ts.PropertyName | Ts.BindingName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isPrivateIdentifier(name)) return name.text
  return undefined
}

function containerNameOf(ts: TsModule, node: Ts.Node): string | undefined {
  let current = node.parent as Ts.Node | undefined
  while (current !== undefined) {
    if (
      ts.isClassDeclaration(current) ||
      ts.isClassExpression(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isEnumDeclaration(current) ||
      ts.isModuleDeclaration(current)
    ) {
      const name = (current as { readonly name?: Ts.Identifier }).name
      if (name !== undefined && ts.isIdentifier(name)) return name.text
    }
    if (ts.isFunctionDeclaration(current) && current.name !== undefined) return current.name.text
    if (ts.isMethodDeclaration(current)) {
      const name = propertyNameText(ts, current.name)
      if (name !== undefined) return name
    }
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) return current.name.text
    if (current.kind === ts.SyntaxKind.SourceFile) return undefined
    current = current.parent as Ts.Node | undefined
  }
  return undefined
}

function functionSymbolFromWrappingNode(
  ts: TsModule,
  model: HierarchyModel,
  node: Ts.Node,
): FunctionSymbol | undefined {
  const sourceFile = node.getSourceFile()
  const uri = model.virtualToUri.get(sourceFile.fileName)
  if (uri === undefined) return undefined
  let name: string | undefined
  let kind: string | undefined
  let nameStart: number | undefined
  let nameEnd: number | undefined
  let searchNode: Ts.Node = node
  let hasBody = true

  if (ts.isFunctionDeclaration(node)) {
    if (node.name === undefined) return undefined
    name = node.name.text
    kind = 'function'
    nameStart = node.name.getStart(sourceFile)
    nameEnd = node.name.getEnd()
    hasBody = node.body !== undefined
  } else if (ts.isMethodDeclaration(node)) {
    if (ts.isComputedPropertyName(node.name)) return undefined
    name = propertyNameText(ts, node.name)
    kind = 'method'
    nameStart = node.name.getStart(sourceFile)
    nameEnd = node.name.getEnd()
    hasBody = node.body !== undefined
  } else if (ts.isConstructorDeclaration(node)) {
    name = 'constructor'
    kind = 'constructor'
    const keyword = node
      .getChildren(sourceFile)
      .find((child) => child.kind === ts.SyntaxKind.ConstructorKeyword)
    nameStart = keyword?.getStart(sourceFile) ?? node.getStart(sourceFile)
    nameEnd = keyword?.getEnd() ?? nameStart + 'constructor'.length
    hasBody = node.body !== undefined
  } else if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    if (ts.isComputedPropertyName(node.name)) return undefined
    name = propertyNameText(ts, node.name)
    kind = 'method'
    nameStart = node.name.getStart(sourceFile)
    nameEnd = node.name.getEnd()
    hasBody = node.body !== undefined
  } else if (ts.isVariableDeclaration(node)) {
    if (!ts.isIdentifier(node.name) || !isFunctionInitializerExpression(ts, node.initializer)) return undefined
    name = node.name.text
    kind = 'function'
    nameStart = node.name.getStart(sourceFile)
    nameEnd = node.name.getEnd()
    searchNode = unwrapExpression(ts, node.initializer)!
  } else if (ts.isPropertyAssignment(node)) {
    if (!isFunctionInitializerExpression(ts, node.initializer)) return undefined
    name = propertyNameText(ts, node.name)
    if (name === undefined) return undefined
    kind = 'method'
    nameStart = node.name.getStart(sourceFile)
    nameEnd = node.name.getEnd()
    searchNode = unwrapExpression(ts, node.initializer)!
  } else if (ts.isPropertyDeclaration(node)) {
    if (!isFunctionInitializerExpression(ts, node.initializer)) return undefined
    name = propertyNameText(ts, node.name)
    if (name === undefined || name.startsWith('#')) return undefined
    kind = 'method'
    nameStart = node.name.getStart(sourceFile)
    nameEnd = node.name.getEnd()
    searchNode = unwrapExpression(ts, node.initializer)!
  } else {
    return undefined
  }

  if (name === undefined || kind === undefined || nameStart === undefined || nameEnd === undefined) {
    return undefined
  }
  const declStart = node.getStart(sourceFile)
  const declEnd = node.getEnd()
  const detail = containerNameOf(ts, node)
  return {
    key: `${uri}#${String(declStart)}-${String(declEnd)}`,
    uri,
    name,
    kind,
    ...(detail === undefined || detail === '' ? {} : { detail }),
    sourceFile,
    declStart,
    declEnd,
    nameStart,
    nameEnd,
    searchNode,
    hasBody,
  }
}

function typeSymbolFromDeclaration(
  ts: TsModule,
  model: HierarchyModel,
  node: Ts.Node,
): TypeSymbol | undefined {
  if (!ts.isClassDeclaration(node) && !ts.isInterfaceDeclaration(node)) return undefined
  if (node.name === undefined) return undefined
  const sourceFile = node.getSourceFile()
  const uri = model.virtualToUri.get(sourceFile.fileName)
  if (uri === undefined) return undefined
  const nameStart = node.name.getStart(sourceFile)
  const nameEnd = node.name.getEnd()
  const declStart = node.getStart(sourceFile)
  const declEnd = node.getEnd()
  const identifierName = node.name.text
  return {
    key: `${uri}#${String(declStart)}-${String(declEnd)}`,
    uri,
    name: identifierName,
    kind: ts.isClassDeclaration(node) ? 'class' : 'interface',
    sourceFile,
    declStart,
    declEnd,
    nameStart,
    nameEnd,
    node,
  }
}

interface FunctionCollection {
  readonly symbols: readonly FunctionSymbol[]
  readonly byKey: ReadonlyMap<string, FunctionSymbol>
  readonly byNode: ReadonlyMap<Ts.Node, FunctionSymbol>
}

function collectFunctionSymbols(model: HierarchyModel): FunctionCollection {
  const symbols: FunctionSymbol[] = []
  const byKey = new Map<string, FunctionSymbol>()
  const byNode = new Map<Ts.Node, FunctionSymbol>()
  for (const sourceFile of model.program.getSourceFiles()) {
    if (!model.virtualToUri.has(sourceFile.fileName)) continue
    const visit = (node: Ts.Node): void => {
      const symbol = functionSymbolFromWrappingNode(model.ts, model, node)
      if (symbol !== undefined && !byKey.has(symbol.key)) {
        symbols.push(symbol)
        byKey.set(symbol.key, symbol)
        byNode.set(node, symbol)
      }
      model.ts.forEachChild(node, visit)
    }
    model.ts.forEachChild(sourceFile, visit)
  }
  return { symbols, byKey, byNode }
}

interface TypeCollection {
  readonly symbols: readonly TypeSymbol[]
  readonly byKey: ReadonlyMap<string, TypeSymbol>
  readonly byNode: ReadonlyMap<Ts.Node, TypeSymbol>
}

function collectTypeSymbols(model: HierarchyModel): TypeCollection {
  const symbols: TypeSymbol[] = []
  const byKey = new Map<string, TypeSymbol>()
  const byNode = new Map<Ts.Node, TypeSymbol>()
  for (const sourceFile of model.program.getSourceFiles()) {
    if (!model.virtualToUri.has(sourceFile.fileName)) continue
    const visit = (node: Ts.Node): void => {
      const symbol = typeSymbolFromDeclaration(model.ts, model, node)
      if (symbol !== undefined && !byKey.has(symbol.key)) {
        symbols.push(symbol)
        byKey.set(symbol.key, symbol)
        byNode.set(node, symbol)
      }
      model.ts.forEachChild(node, visit)
    }
    model.ts.forEachChild(sourceFile, visit)
  }
  return { symbols, byKey, byNode }
}

function aliasedSymbol(model: HierarchyModel, symbol: Ts.Symbol | undefined): Ts.Symbol | undefined {
  if (symbol === undefined) return undefined
  if ((symbol.flags & model.ts.SymbolFlags.Alias) === 0) return symbol
  try {
    return model.checker.getAliasedSymbol(symbol)
  } catch {
    return symbol
  }
}

function functionSymbolOfDeclaration(
  model: HierarchyModel,
  functions: FunctionCollection,
  declaration: Ts.Declaration,
): FunctionSymbol | undefined {
  const direct = functions.byNode.get(declaration)
  if (direct !== undefined) return direct
  if (declaration.getSourceFile() !== undefined) {
    const rebuilt = functionSymbolFromWrappingNode(model.ts, model, declaration)
    if (rebuilt !== undefined) return functions.byKey.get(rebuilt.key) ?? rebuilt
  }
  return undefined
}

function functionSymbolsOfSymbol(
  model: HierarchyModel,
  functions: FunctionCollection,
  symbol: Ts.Symbol | undefined,
): readonly FunctionSymbol[] {
  const resolved = aliasedSymbol(model, symbol)
  if (resolved === undefined) return []
  const declarations = resolved.getDeclarations() ?? []
  const found: FunctionSymbol[] = []
  const seen = new Set<string>()
  for (const declaration of declarations) {
    const candidate = functionSymbolOfDeclaration(model, functions, declaration)
    if (candidate === undefined || seen.has(candidate.key)) continue
    seen.add(candidate.key)
    found.push(candidate)
  }
  return found
}

function constructorSymbolOfClass(
  ts: TsModule,
  model: HierarchyModel,
  functions: FunctionCollection,
  classSymbol: Ts.Symbol | undefined,
): FunctionSymbol | undefined {
  const resolved = aliasedSymbol(model, classSymbol)
  if (resolved === undefined) return undefined
  for (const declaration of resolved.getDeclarations() ?? []) {
    if (!ts.isClassDeclaration(declaration) && !ts.isClassExpression(declaration)) continue
    const constructor = declaration.members.find((member) => ts.isConstructorDeclaration(member))
    if (constructor === undefined) continue
    const descriptor = functionSymbolOfDeclaration(model, functions, constructor)
    if (descriptor !== undefined) return descriptor
  }
  return undefined
}

function typeSymbolsForDeclaration(
  model: HierarchyModel,
  types: TypeCollection,
  declaration: Ts.Declaration,
): readonly TypeSymbol[] {
  if (!model.ts.isClassDeclaration(declaration) && !model.ts.isInterfaceDeclaration(declaration)) {
    return []
  }
  const direct = types.byNode.get(declaration)
  if (direct !== undefined) return [direct]
  const nodeSymbol = typeSymbolFromDeclaration(model.ts, model, declaration)
  if (nodeSymbol === undefined) return []
  const existing = types.byKey.get(nodeSymbol.key)
  return existing === undefined ? [nodeSymbol] : [existing]
}

function typeSymbolsOfSymbol(
  model: HierarchyModel,
  types: TypeCollection,
  symbol: Ts.Symbol | undefined,
): readonly TypeSymbol[] {
  const resolved = aliasedSymbol(model, symbol)
  if (resolved === undefined) return []
  const found: TypeSymbol[] = []
  const seen = new Set<string>()
  for (const declaration of resolved.getDeclarations() ?? []) {
    for (const candidate of typeSymbolsForDeclaration(model, types, declaration)) {
      if (seen.has(candidate.key)) continue
      seen.add(candidate.key)
      found.push(candidate)
    }
  }
  return found
}

function rangeOfSymbol(ts: TsModule, symbol: FunctionSymbol | TypeSymbol): {
  readonly range: Range
  readonly selectionRange: Range
} {
  return {
    range: rangeOfOffsets(ts, symbol.sourceFile, symbol.declStart, symbol.declEnd),
    selectionRange: rangeOfOffsets(ts, symbol.sourceFile, symbol.nameStart, symbol.nameEnd),
  }
}

function callHierarchyItemOf(ts: TsModule, symbol: FunctionSymbol): CallHierarchyItem {
  const { range, selectionRange } = rangeOfSymbol(ts, symbol)
  return {
    name: symbol.name,
    kind: symbol.kind,
    ...(symbol.detail === undefined ? {} : { detail: symbol.detail }),
    uri: symbol.uri,
    range,
    selectionRange,
    data: {
      schema: 'dsh.vue.hierarchy.v1',
      type: 'call',
      key: symbol.key,
      uri: symbol.uri,
      name: symbol.name,
    },
  }
}

function typeHierarchyItemOf(ts: TsModule, symbol: TypeSymbol): TypeHierarchyItem {
  const { range, selectionRange } = rangeOfSymbol(ts, symbol)
  return {
    name: symbol.name,
    kind: symbol.kind,
    ...(symbol.detail === undefined ? {} : { detail: symbol.detail }),
    uri: symbol.uri,
    range,
    selectionRange,
    data: {
      schema: 'dsh.vue.hierarchy.v1',
      type: 'type',
      key: symbol.key,
      uri: symbol.uri,
      name: symbol.name,
    },
  }
}

// ─────────────────────────── AST 位置查找 / 符号解析 ───────────────────────────

function deepestNodeAt(ts: TsModule, sourceFile: Ts.SourceFile, offset: number): Ts.Node | undefined {
  const visit = (node: Ts.Node): Ts.Node | undefined => {
    if (offset < node.getFullStart() || offset > node.end) return undefined
    let childHit: Ts.Node | undefined
    node.forEachChild((child) => {
      if (childHit !== undefined) return
      childHit = visit(child)
    })
    if (childHit !== undefined) return childHit
    return node
  }
  return visit(sourceFile)
}

function calleeSymbolOf(model: HierarchyModel, call: Ts.CallExpression): Ts.Symbol | undefined {
  const ts = model.ts
  const expression = unwrapExpression(ts, call.expression)
  if (expression === undefined) return undefined
  if (ts.isPropertyAccessExpression(expression)) {
    return aliasedSymbol(
      model,
      model.checker.getSymbolAtLocation(expression.name) ??
        model.checker.getSymbolAtLocation(expression),
    )
  }
  if (ts.isIdentifier(expression)) {
    return aliasedSymbol(model, model.checker.getSymbolAtLocation(expression))
  }
  return undefined
}

function calleeFunctionOfCall(
  model: HierarchyModel,
  functions: FunctionCollection,
  call: Ts.CallExpression,
): FunctionSymbol | undefined {
  const candidates = functionSymbolsOfSymbol(model, functions, calleeSymbolOf(model, call))
  return candidates.find((candidate) => candidate.hasBody) ?? candidates[0]
}

function constructorFunctionOfNew(
  model: HierarchyModel,
  functions: FunctionCollection,
  expression: Ts.NewExpression,
): FunctionSymbol | undefined {
  const ts = model.ts
  const callee = unwrapExpression(ts, expression.expression)
  if (callee === undefined) return undefined
  let symbol: Ts.Symbol | undefined
  if (ts.isPropertyAccessExpression(callee)) {
    symbol =
      model.checker.getSymbolAtLocation(callee.name) ??
      model.checker.getSymbolAtLocation(callee)
  } else if (ts.isIdentifier(callee)) {
    symbol = model.checker.getSymbolAtLocation(callee)
  }
  return constructorSymbolOfClass(ts, model, functions, symbol)
}

function calleeSpanOfCall(ts: TsModule, call: Ts.CallExpression, sourceFile: Ts.SourceFile): { readonly start: number; readonly end: number } {
  const expression = unwrapExpression(ts, call.expression)
  const target =
    expression !== undefined && ts.isPropertyAccessExpression(expression)
      ? expression.name
      : (expression ?? call.expression)
  return { start: target.getStart(sourceFile), end: target.getEnd() }
}

function constructorSpanOfNew(ts: TsModule, expression: Ts.NewExpression, sourceFile: Ts.SourceFile): { readonly start: number; readonly end: number } {
  const callee = unwrapExpression(ts, expression.expression) ?? expression.expression
  const target = ts.isPropertyAccessExpression(callee) ? callee.name : callee
  return { start: target.getStart(sourceFile), end: target.getEnd() }
}

// ─────────────────────────── 调用图（调用层次） ───────────────────────────

interface CallSite {
  readonly caller: FunctionSymbol
  readonly callee: FunctionSymbol
  readonly start: number
  readonly end: number
}

function collectCallSites(model: HierarchyModel, functions: FunctionCollection): readonly CallSite[] {
  const ts = model.ts
  const calls: CallSite[] = []
  for (const sourceFile of model.program.getSourceFiles()) {
    if (!model.virtualToUri.has(sourceFile.fileName)) continue
    const visit = (node: Ts.Node, currentCaller: FunctionSymbol | undefined): void => {
      const wrapper = functions.byNode.get(node)
      const caller = wrapper ?? currentCaller
      if (caller !== undefined) {
        if (ts.isCallExpression(node)) {
          const callee = calleeFunctionOfCall(model, functions, node)
          if (callee !== undefined) {
            const span = calleeSpanOfCall(ts, node, sourceFile)
            calls.push({ caller, callee, ...span })
          }
        } else if (ts.isNewExpression(node)) {
          const callee = constructorFunctionOfNew(model, functions, node)
          if (callee !== undefined) {
            const span = constructorSpanOfNew(ts, node, sourceFile)
            calls.push({ caller, callee, ...span })
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, caller))
    }
    ts.forEachChild(sourceFile, (child) => visit(child, undefined))
  }
  return calls
}

function prepareCallSymbolsAt(
  model: HierarchyModel,
  functions: FunctionCollection,
  uri: string,
  position: unknown,
): readonly FunctionSymbol[] {
  const ts = model.ts
  const source = model.uriToSource.get(uri)
  if (source === undefined) return []
  const virtualName = model.uriToVirtual.get(uri)
  const sourceFile = virtualName === undefined ? undefined : model.program.getSourceFile(virtualName)
  if (sourceFile === undefined) return []
  const offset = offsetOfPosition(source.text, position)
  if (offset === undefined) return []
  const node = deepestNodeAt(ts, sourceFile, offset)
  if (node === undefined) return []

  if (ts.isIdentifier(node)) {
    // 直接点在选择器/声明名上：先查包装声明（函数 / 方法 / 箭头变量 / 对象属性）。
    const parent = node.parent as Ts.Node
    const parentSymbol = functions.byNode.get(parent)
    if (parentSymbol !== undefined) {
      const isName =
        ('name' in parent && (parent as { readonly name?: Ts.Node }).name === node) ||
        ts.isVariableDeclaration(parent) ||
        ts.isPropertyAssignment(parent) ||
        ts.isPropertyDeclaration(parent)
      if (isName) return [parentSymbol]
    }
    // 符号解析（调用点 / 引用 / import 别名）。
    const resolved = functionSymbolsOfSymbol(
      model,
      functions,
      model.checker.getSymbolAtLocation(node),
    )
    if (resolved.length > 0) {
      const withBody = resolved.find((candidate) => candidate.hasBody)
      return [withBody ?? resolved[0]!]
    }
    // `new Ctor()` 中的类名 → 构造函数（若类声明了 constructor）。
    const newExpression = ts.isNewExpression(parent)
      ? parent
      : ts.isPropertyAccessExpression(parent) && ts.isNewExpression(parent.parent) && parent.parent.expression === parent
        ? parent.parent
        : undefined
    if (newExpression !== undefined) {
      const constructor = constructorFunctionOfNew(model, functions, newExpression)
      if (constructor !== undefined) return [constructor]
    }
  }

  if (ts.isNewExpression(node)) {
    const constructor = constructorFunctionOfNew(model, functions, node)
    if (constructor !== undefined) return [constructor]
  }
  if (ts.isCallExpression(node)) {
    const callee = calleeFunctionOfCall(model, functions, node)
    if (callee !== undefined) return [callee]
  }

  // 光标在函数体 / 关键字 / 签名里：归属最近的具名函数包装。
  let current: Ts.Node | undefined = node
  while (current !== undefined) {
    const symbol = functions.byNode.get(current)
    if (symbol !== undefined) return [symbol]
    current = current.parent as Ts.Node | undefined
  }
  return []
}

function callItemForRequest(
  model: HierarchyModel,
  functions: FunctionCollection,
  rawItem: unknown,
): FunctionSymbol | undefined {
  if (!isRecord(rawItem)) return undefined
  const uri = workspaceRelativeOf(rawItem['uri'], model.root)
  if (uri === undefined) return undefined
  const data = rawItem['data']
  if (isRecord(data) && data['schema'] === 'dsh.vue.hierarchy.v1' && data['type'] === 'call') {
    const key = data['key']
    if (typeof key === 'string') {
      const found = functions.byKey.get(key)
      if (found !== undefined && found.uri === uri) return found
    }
  }
  const source = model.uriToSource.get(uri)
  if (source === undefined) return undefined
  const selectionStart = isRangeShape(rawItem['selectionRange'])
    ? offsetOfPosition(source.text, rawItem['selectionRange'].start)
    : undefined
  const name = typeof rawItem['name'] === 'string' ? rawItem['name'] : undefined
  if (selectionStart !== undefined) {
    const exact = functions.symbols.find(
      (candidate) =>
        candidate.uri === uri &&
        selectionStart >= candidate.nameStart &&
        selectionStart <= candidate.nameEnd,
    )
    if (exact !== undefined) return exact
    const containing = functions.symbols.find(
      (candidate) =>
        candidate.uri === uri &&
        selectionStart >= candidate.declStart &&
        selectionStart <= candidate.declEnd &&
        (name === undefined || candidate.name === name),
    )
    if (containing !== undefined) return containing
  }
  if (name !== undefined) {
    const byName = functions.symbols.filter(
      (candidate) => candidate.uri === uri && candidate.name === name,
    )
    if (byName.length === 1) return byName[0]
  }
  return undefined
}

function incomingCallsOf(
  model: HierarchyModel,
  target: FunctionSymbol,
  callSites: readonly CallSite[],
): readonly CallHierarchyIncomingCall[] {
  interface Group {
    readonly from: FunctionSymbol
    readonly ranges: Range[]
  }
  const groups = new Map<string, Group>()
  for (const site of callSites) {
    if (site.callee.key !== target.key) continue
    let group = groups.get(site.caller.key)
    if (group === undefined) {
      group = { from: site.caller, ranges: [] }
      groups.set(site.caller.key, group)
    }
    const range = rangeOfOffsets(model.ts, site.caller.sourceFile, site.start, site.end)
    const duplicate = group.ranges.some(
      (existing) =>
        existing.start.line === range.start.line &&
        existing.start.character === range.start.character &&
        existing.end.line === range.end.line &&
        existing.end.character === range.end.character,
    )
    if (!duplicate) group.ranges.push(range)
  }
  return [...groups.values()]
    .sort((left, right) =>
      left.from.uri !== right.from.uri
        ? left.from.uri.localeCompare(right.from.uri)
        : left.from.declStart - right.from.declStart,
    )
    .map((group) => ({
      from: callHierarchyItemOf(model.ts, group.from),
      fromRanges: group.ranges,
    }))
}

function outgoingCallsOf(
  model: HierarchyModel,
  caller: FunctionSymbol,
  callSites: readonly CallSite[],
): readonly CallHierarchyOutgoingCall[] {
  interface Group {
    readonly to: FunctionSymbol
    readonly ranges: Range[]
  }
  const groups = new Map<string, Group>()
  for (const site of callSites) {
    if (site.caller.key !== caller.key) continue
    let group = groups.get(site.callee.key)
    if (group === undefined) {
      group = { to: site.callee, ranges: [] }
      groups.set(site.callee.key, group)
    }
    const range = rangeOfOffsets(model.ts, caller.sourceFile, site.start, site.end)
    const duplicate = group.ranges.some(
      (existing) =>
        existing.start.line === range.start.line &&
        existing.start.character === range.start.character &&
        existing.end.line === range.end.line &&
        existing.end.character === range.end.character,
    )
    if (!duplicate) group.ranges.push(range)
  }
  return [...groups.values()]
    .sort((left, right) =>
      left.to.uri !== right.to.uri
        ? left.to.uri.localeCompare(right.to.uri)
        : left.to.declStart - right.to.declStart,
    )
    .map((group) => ({
      to: callHierarchyItemOf(model.ts, group.to),
      fromRanges: group.ranges,
    }))
}

// ─────────────────────────── 类型图（类型层次） ───────────────────────────

function supertypeSymbolsOfDeclaration(
  model: HierarchyModel,
  types: TypeCollection,
  symbol: TypeSymbol,
): readonly TypeSymbol[] {
  const ts = model.ts
  const node = symbol.node
  const targets: TypeSymbol[] = []
  const seen = new Set<string>()
  for (const clause of node.heritageClauses ?? []) {
    for (const typeNode of clause.types) {
      const expression = typeNode.expression
      let tsSymbol: Ts.Symbol | undefined = model.checker.getSymbolAtLocation(expression)
      if (tsSymbol === undefined) {
        try {
          tsSymbol = model.checker.getTypeAtLocation(typeNode).getSymbol()
        } catch {
          tsSymbol = undefined
        }
      }
      for (const candidate of typeSymbolsOfSymbol(model, types, tsSymbol)) {
        if (candidate.key === symbol.key || seen.has(candidate.key)) continue
        seen.add(candidate.key)
        targets.push(candidate)
      }
    }
  }
  return targets
}

interface TypeGraph {
  readonly types: TypeCollection
  readonly supers: ReadonlyMap<string, readonly TypeSymbol[]>
  readonly subs: ReadonlyMap<string, readonly TypeSymbol[]>
}

function collectTypeGraph(model: HierarchyModel, types: TypeCollection): TypeGraph {
  const supers = new Map<string, readonly TypeSymbol[]>()
  const subs = new Map<string, TypeSymbol[]>()
  for (const symbol of types.symbols) {
    const supertypes = supertypeSymbolsOfDeclaration(model, types, symbol)
    supers.set(symbol.key, supertypes)
    for (const supertype of supertypes) {
      const existing = subs.get(supertype.key)
      if (existing === undefined) subs.set(supertype.key, [symbol])
      else if (!existing.some((entry) => entry.key === symbol.key)) existing.push(symbol)
    }
  }
  for (const list of subs.values()) {
    list.sort((left, right) =>
      left.uri !== right.uri ? left.uri.localeCompare(right.uri) : left.declStart - right.declStart,
    )
  }
  return { types, supers, subs }
}

function prepareTypeSymbolsAt(
  model: HierarchyModel,
  types: TypeCollection,
  uri: string,
  position: unknown,
): readonly TypeSymbol[] {
  const ts = model.ts
  const source = model.uriToSource.get(uri)
  if (source === undefined) return []
  const virtualName = model.uriToVirtual.get(uri)
  const sourceFile = virtualName === undefined ? undefined : model.program.getSourceFile(virtualName)
  if (sourceFile === undefined) return []
  const offset = offsetOfPosition(source.text, position)
  if (offset === undefined) return []
  const node = deepestNodeAt(ts, sourceFile, offset)
  if (node === undefined) return []

  if (ts.isIdentifier(node)) {
    const parent = node.parent as Ts.Node
    const direct = types.byNode.get(parent)
    if (
      direct !== undefined &&
      'name' in parent &&
      (parent as { readonly name?: Ts.Node }).name === node
    ) {
      return [direct]
    }
    const resolved = typeSymbolsOfSymbol(model, types, model.checker.getSymbolAtLocation(node))
    if (resolved.length > 0) return resolved
  }

  let current: Ts.Node | undefined = node
  while (current !== undefined) {
    const symbol = types.byNode.get(current)
    if (symbol !== undefined) return [symbol]
    current = current.parent as Ts.Node | undefined
  }
  return []
}

function typeItemForRequest(
  model: HierarchyModel,
  types: TypeCollection,
  rawItem: unknown,
): TypeSymbol | undefined {
  if (!isRecord(rawItem)) return undefined
  const uri = workspaceRelativeOf(rawItem['uri'], model.root)
  if (uri === undefined) return undefined
  const data = rawItem['data']
  if (isRecord(data) && data['schema'] === 'dsh.vue.hierarchy.v1' && data['type'] === 'type') {
    const key = data['key']
    if (typeof key === 'string') {
      const found = types.byKey.get(key)
      if (found !== undefined && found.uri === uri) return found
    }
  }
  const source = model.uriToSource.get(uri)
  if (source === undefined) return undefined
  const selectionStart = isRangeShape(rawItem['selectionRange'])
    ? offsetOfPosition(source.text, rawItem['selectionRange'].start)
    : undefined
  const name = typeof rawItem['name'] === 'string' ? rawItem['name'] : undefined
  if (selectionStart !== undefined) {
    const exact = types.symbols.find(
      (candidate) =>
        candidate.uri === uri &&
        selectionStart >= candidate.nameStart &&
        selectionStart <= candidate.nameEnd,
    )
    if (exact !== undefined) return exact
    const containing = types.symbols.find(
      (candidate) =>
        candidate.uri === uri &&
        selectionStart >= candidate.declStart &&
        selectionStart <= candidate.declEnd &&
        (name === undefined || candidate.name === name),
    )
    if (containing !== undefined) return containing
  }
  if (name !== undefined) {
    const byName = types.symbols.filter(
      (candidate) => candidate.uri === uri && candidate.name === name,
    )
    if (byName.length === 1) return byName[0]
  }
  return undefined
}

// ─────────────────────────── provider 工厂 ───────────────────────────

function manifestHierarchyEntry(): ManifestProvider {
  const entry = VUE_V2_MANIFEST.providers?.find(
    (provider) => provider.id === VUE_HIERARCHY_PROVIDER_LOCAL_ID,
  )
  if (entry === undefined) {
    throw new Error(`Vue v2 manifest is missing provider "${VUE_HIERARCHY_PROVIDER_LOCAL_ID}"`)
  }
  return entry
}

function descriptorBase(packId: string): {
  readonly id: ProviderId
  readonly name: string
  readonly features: FeatureProviderDescriptor['features']
  readonly availability: 'auto' | 'optIn'
  readonly priority?: number
} {
  const declared = manifestProviderDescriptor(VUE_V2_MANIFEST, manifestHierarchyEntry())
  if (declared.role !== 'native-semantic' || !('features' in declared)) {
    throw new Error(
      `Vue v2 manifest entry "${VUE_HIERARCHY_PROVIDER_LOCAL_ID}" must declare role "native-semantic" with features`,
    )
  }
  return {
    id: `${packId}#${VUE_HIERARCHY_PROVIDER_LOCAL_ID}`,
    name: declared.name,
    features: declared.features,
    availability: declared.availability ?? 'auto',
    ...(declared.priority === undefined ? {} : { priority: declared.priority }),
  }
}

async function resolvePorts(
  source: VueHierarchyPortsSource | undefined,
  providerId: ProviderId,
): Promise<ProviderPorts> {
  if (source === undefined) return {}
  let value: unknown
  try {
    value = typeof source === 'function' ? await source() : source
  } catch (error) {
    throw new ProviderError(
      makeFailure(
        providerId,
        'permission',
        'permission-denied',
        `provider "${providerId}" could not resolve its host ports: ${errorMessage(error)}`,
      ),
    )
  }
  return isRecord(value) ? (value as ProviderPorts) : {}
}

let typescriptPromise: Promise<TsModule | undefined> | undefined

/** 动态加载宿主可解析的 TypeScript（不写死路径，不新增依赖）。 */
function loadTypeScript(): Promise<TsModule | undefined> {
  if (typescriptPromise === undefined) {
    typescriptPromise = import('typescript')
      .then((module) => {
        const namespace = module as unknown as { readonly default?: TsModule }
        const candidate = namespace.default ?? (module as unknown as TsModule)
        return typeof candidate?.createProgram === 'function' ? candidate : undefined
      })
      .catch(() => undefined)
  }
  return typescriptPromise
}

interface LoadedHierarchy {
  readonly model: HierarchyModel
}

async function loadHierarchy(
  options: VueHierarchyProviderOptions,
  providerId: ProviderId,
  ctx: ProviderCallContext,
  requiredUri: string | undefined,
): Promise<LoadedHierarchy> {
  if (ctx.signal.aborted) {
    throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
  }
  const ports = await resolvePorts(options.ports, providerId)
  const workspace = ports.workspace
  if (workspace === undefined) {
    throw new ProviderError(
      makeFailure(
        providerId,
        'permission',
        'permission-denied',
        `provider "${providerId}" cannot read Vue workspace sources: the workspace port is unavailable ("project.read" is not granted to this provider or the host did not inject a workspace port)`,
      ),
    )
  }
  if (ctx.signal.aborted) {
    throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
  }
  const ts = await loadTypeScript()
  if (ts === undefined) {
    throw new ProviderError(
      makeFailure(
        providerId,
        'feature',
        'provider-failed',
        `Vue script hierarchy requires the TypeScript compiler API, but "typescript" could not be loaded from the host module resolution paths; install TypeScript where the host can resolve it (the workspace root node_modules/typescript in this repository)`,
      ),
    )
  }
  if (ctx.signal.aborted) {
    throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
  }

  const root = normalizeRoot(ctx.root)
  const uris = await collectSourceUris(workspace, ctx.root, requiredUri, ctx.signal)
  if (ctx.signal.aborted) {
    throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
  }
  const sources: SourceEntry[] = []
  for (const uri of uris) {
    if (ctx.signal.aborted) {
      throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
    }
    let text: string | undefined
    try {
      text = await workspace.readFile(uri, ctx.root)
    } catch {
      text = undefined
    }
    if (typeof text !== 'string') continue
    sources.push({ uri, text })
  }
  if (ctx.signal.aborted) {
    throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
  }
  const model = createModel(ts, root, sources)
  return { model }
}

/**
 * 为 `.vue` 源生成 padded 脚本文本后建立 TypeScript program。SourceEntry.text 始终
 * 保留原始文件文本（位置/行列换算用），脚本文本只进入虚拟的 `.vue.ts` 文件。
 */
function createModel(
  ts: TsModule,
  root: string,
  sources: readonly SourceEntry[],
): HierarchyModel {
  const files = new Map<string, string>()
  const uriToVirtual = new Map<string, string>()
  const virtualToUri = new Map<string, string>()
  for (const source of sources) {
    const isVue = source.uri.toLowerCase().endsWith('.vue')
    let virtualName = `${root}/${source.uri}`
    if (isVue) {
      const padded = paddedScriptTextOf(source.text)
      const extension = padded.jsx ? '.tsx' : '.ts'
      virtualName = `${root}/${source.uri}${extension}`
      if (files.has(virtualName)) virtualName = `${root}/${source.uri}.vue${extension}`
      if (files.has(virtualName)) {
        let serial = 2
        while (files.has(`${virtualName}.${String(serial)}.ts`)) serial += 1
        virtualName = `${virtualName}.${String(serial)}.ts`
      }
      files.set(virtualName, padded.text)
    } else {
      if (files.has(virtualName)) {
        let serial = 2
        while (files.has(`${virtualName}.${String(serial)}.ts`)) serial += 1
        virtualName = `${virtualName}.${String(serial)}.ts`
      }
      files.set(virtualName, source.text)
    }
    uriToVirtual.set(source.uri, virtualName)
    virtualToUri.set(virtualName, source.uri)
  }

  const options: Ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    noLib: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.Preserve,
    strict: false,
    types: [],
  }
  const host = {
    getSourceFile(fileName: string, languageVersion: Ts.ScriptTarget) {
      const text = files.get(fileName)
      if (text === undefined) return undefined
      return ts.createSourceFile(fileName, text, languageVersion, true)
    },
    writeFile() {
      // noEmit：不写盘。
    },
    getDefaultLibFileName() {
      return 'lib.d.ts'
    },
    getCurrentDirectory() {
      return root
    },
    getCanonicalFileName(fileName: string) {
      return fileName
    },
    useCaseSensitiveFileNames() {
      return true
    },
    getNewLine() {
      return '\n'
    },
    fileExists(fileName: string) {
      return files.has(fileName)
    },
    readFile(fileName: string) {
      return files.get(fileName)
    },
    resolveModuleNames(moduleNames: readonly string[], containingFile: string) {
      const containingUri = virtualToUri.get(containingFile)
      if (containingUri === undefined) return moduleNames.map(() => undefined)
      return moduleNames.map((specifier) => {
        const resolved = resolveModuleUri(uriToVirtual, containingUri, specifier)
        if (resolved === undefined) return undefined
        return {
          resolvedFileName: resolved.resolvedFileName,
          extension: tsExtensionOf(ts, resolved.resolvedFileName),
          isExternalLibraryImport: false,
        }
      })
    },
  } as unknown as Ts.CompilerHost
  const program = ts.createProgram({ rootNames: [...files.keys()], options, host })
  const checker = program.getTypeChecker()
  return {
    ts,
    root,
    sources,
    uriToSource: new Map(sources.map((source) => [source.uri, source] as const)),
    uriToVirtual,
    virtualToUri,
    program,
    checker,
  }
}

/**
 * 创建 Vue 的 native-semantic 层级 provider（默认 `vue#hierarchy`）。
 *
 * 每次请求经 `ports.workspace` 读取工作区当前源码；不 spawn 进程、不直接访问磁盘。
 * 响应条目带 `data`（schema / type / key / uri / name），原样回传即可作为
 * incoming/outgoing/supertypes/subtypes 的输入；条目丢失 `data` 时按 uri +
 * selectionRange 重新定位。
 */
export function createVueHierarchyProvider(
  options: VueHierarchyProviderOptions = {},
): NativeSemanticProvider {
  const base = descriptorBase(options.packId ?? VUE_PACK_ID)
  const providerId = base.id

  const withWorkspace = async <T>(
    ctx: ProviderCallContext,
    requiredUri: string | undefined,
    run: (model: HierarchyModel) => T | Promise<T>,
  ): Promise<T> => {
    const { model } = await loadHierarchy(options, providerId, ctx, requiredUri)
    if (ctx.signal.aborted) {
      throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
    }
    const value = await run(model)
    if (ctx.signal.aborted) {
      throw new ProviderError(makeFailure(providerId, 'execution', 'cancelled', `Vue hierarchy request for provider "${providerId}" was cancelled`))
    }
    return value
  }

  const handle = (async <K extends FeatureId>(
    feature: K,
    version: number,
    request: FeatureRequest<K>,
    ctx: ProviderCallContext,
  ): Promise<FeatureResponse<K>> => {
    if (version !== 1) {
      throw new ProviderError(
        makeFailure(
          providerId,
          'feature',
          'unsupported',
          `provider "${providerId}" supports hierarchy feature version 1 only (requested "${String(feature)}" version ${String(version)})`,
        ),
      )
    }
    switch (feature) {
      case 'callHierarchyPrepare': {
        const raw = request as CallHierarchyPrepareRequest
        const uri = workspaceRelativeOf(raw.uri, normalizeRoot(ctx.root))
        if (uri === undefined) return [] as unknown as FeatureResponse<K>
        return (await withWorkspace(ctx, uri, (model) => {
          const functions = collectFunctionSymbols(model)
          return prepareCallSymbolsAt(model, functions, uri, raw.position).map((symbol) =>
            callHierarchyItemOf(model.ts, symbol),
          )
        })) as unknown as FeatureResponse<K>
      }
      case 'callHierarchyIncomingCalls': {
        const raw = request as CallHierarchyIncomingCallsRequest
        return (await withWorkspace(ctx, undefined, (model) => {
          const functions = collectFunctionSymbols(model)
          const target = callItemForRequest(model, functions, raw.item)
          if (target === undefined) return []
          const callSites = collectCallSites(model, functions)
          return incomingCallsOf(model, target, callSites)
        })) as unknown as FeatureResponse<K>
      }
      case 'callHierarchyOutgoingCalls': {
        const raw = request as CallHierarchyOutgoingCallsRequest
        return (await withWorkspace(ctx, undefined, (model) => {
          const functions = collectFunctionSymbols(model)
          const caller = callItemForRequest(model, functions, raw.item)
          if (caller === undefined) return []
          const callSites = collectCallSites(model, functions)
          return outgoingCallsOf(model, caller, callSites)
        })) as unknown as FeatureResponse<K>
      }
      case 'typeHierarchyPrepare': {
        const raw = request as TypeHierarchyPrepareRequest
        const uri = workspaceRelativeOf(raw.uri, normalizeRoot(ctx.root))
        if (uri === undefined) return [] as unknown as FeatureResponse<K>
        return (await withWorkspace(ctx, uri, (model) => {
          const types = collectTypeSymbols(model)
          return prepareTypeSymbolsAt(model, types, uri, raw.position).map((symbol) =>
            typeHierarchyItemOf(model.ts, symbol),
          )
        })) as unknown as FeatureResponse<K>
      }
      case 'typeHierarchySupertypes': {
        const raw = request as TypeHierarchySupertypesRequest
        return (await withWorkspace(ctx, undefined, (model) => {
          const types = collectTypeSymbols(model)
          const target = typeItemForRequest(model, types, raw.item)
          if (target === undefined) return []
          const graph = collectTypeGraph(model, types)
          return (graph.supers.get(target.key) ?? []).map((symbol) =>
            typeHierarchyItemOf(model.ts, symbol),
          )
        })) as unknown as FeatureResponse<K>
      }
      case 'typeHierarchySubtypes': {
        const raw = request as TypeHierarchySubtypesRequest
        return (await withWorkspace(ctx, undefined, (model) => {
          const types = collectTypeSymbols(model)
          const target = typeItemForRequest(model, types, raw.item)
          if (target === undefined) return []
          const graph = collectTypeGraph(model, types)
          return (graph.subs.get(target.key) ?? []).map((symbol) =>
            typeHierarchyItemOf(model.ts, symbol),
          )
        })) as unknown as FeatureResponse<K>
      }
      default:
        throw new ProviderError(
          makeFailure(
            providerId,
            'feature',
            'unsupported',
            `provider "${providerId}" cannot serve feature "${String(feature)}"`,
          ),
        )
    }
  }) as NativeSemanticProvider['handle']

  return {
    id: providerId,
    role: 'native-semantic',
    name: base.name,
    scope: 'language',
    languages: ['vue'],
    features: base.features,
    availability: base.availability,
    ...(base.priority === undefined ? {} : { priority: base.priority }),
    handle,
  }
}
