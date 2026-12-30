/**
 * TypeScript / JavaScript 调用层次与类型层次（`typescript#hierarchy`，native-semantic）。
 *
 * 本机 typescript-language-server 6.1.0 的 `initialize` **不返回**
 * `callHierarchyProvider` / `typeHierarchyProvider`，所以标准 LSP 方法无法闭合。
 * 这里用真实的 TypeScript compiler API（项目自带的 `node_modules/typescript` 或托管
 * SDK，经 `registerTypeScriptV2` 从现有运行时产物 inspect 解析；不联网、不加依赖）在
 * 宿主内做语义分析，由 `native-semantic` provider 直接实现 6 个 feature：
 *
 * - `callHierarchyPrepare`：光标在函数 / 方法 / 箭头函数变量（或调用点 / 引用）→
 *   0..1 个 `CallHierarchyItem`；
 * - `callHierarchyIncomingCalls` / `callHierarchyOutgoingCalls`：按 TypeChecker 的符号
 *   解析跨文件相对 import（`./x`、`./x.ts`、`./x.js` → `.ts`、目录 index），返回真实
 *   调用者 / 被调用者与调用点 range；
 * - `typeHierarchyPrepare`、`typeHierarchySupertypes`、`typeHierarchySubtypes`：
 *   class / interface 的 `extends` / `implements` 真实关系（跨文件相对 import）。
 *
 * 边界（不虚报）：
 * - 源文件全部经 `WorkspaceReadPort`（`project.read`）读取到内存；不直接读工作区磁盘。
 *   TypeScript compiler API 由注入的 loader 提供（register 里从语言服务 SDK artifacts
 *   解析；测试可注入）。找不到 TS API 时给可读 `unsupported`，不猜。
 * - 只解析工作区内文件（跳过 `node_modules` / 构建 / 隐藏目录）；不以 tsconfig 的
 *   `paths` / `baseUrl` / project references 解析，**相对 import** 与目录 index 支持，
 *   bare package import（`node_modules`、内置模块）不进入层次（被调用者无法归到工作区）；
 * - 支持：function declaration、class/interface method、getter/setter、const/let 变量
 *   或 class property 的箭头 / 函数表达式。**不**把 constructor、匿名回调、`test.each`
 *   之类没有稳定声明名的节点作为条目；光标在匿名回调内时向上归到最近的可命名函数。
 * - JSX / 模板字符串里的标签和表达式可被 TypeScript 正常解析为源码，但不会把 JSX 标签
 *   当作调用层次边（不是函数调用）；模板字面量里的调用若被解析为 CallExpression 则正常
 *   计入。语法错误处按 TS 容错解析，不保证错误节点的层次完整。
 * - 文件加载 / 解析失败不会伪造条目；`incoming/outgoing/supertypes/subtypes` 遇到过期 /
 *   无法解析的 item 时返回 `[]`（条目也只接受自己给出的 uri + selectionRange 定位）。
 * - 每次请求按当前工作区快照重建 Program（没有跨请求缓存，避免编辑后陈旧）。
 */
import type * as ts from 'typescript'
import type {
  CallHierarchyIncomingCall,
  CallHierarchyIncomingCallsRequest,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CallHierarchyOutgoingCallsRequest,
  CallHierarchyPrepareRequest,
  FeatureId,
  FeatureRef,
  FeatureResponse,
  ManifestProvider,
  NativeSemanticProvider,
  Position,
  ProviderCallContext,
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
  makeProviderId,
  manifestProviderDescriptor,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  TYPESCRIPT_HIERARCHY_FEATURES,
  TYPESCRIPT_PACK_ID,
  TYPESCRIPT_V2_MANIFEST,
} from './manifest.js'

/** manifest / canonical id 使用的包内 provider key。 */
export const TYPESCRIPT_HIERARCHY_PROVIDER_LOCAL_ID = 'hierarchy'

/** 一次层次请求最多遍历的目录数。 */
export const TYPESCRIPT_HIERARCHY_MAX_SCAN_DIRS = 2_500
/** 一次层次请求最多解析的源文件数。 */
export const TYPESCRIPT_HIERARCHY_MAX_SOURCE_FILES = 4_000
/** 单文件最大字符数（更大文件跳过，不拖死请求）。 */
export const TYPESCRIPT_HIERARCHY_MAX_SOURCE_CHARS = 2 * 1024 * 1024
/** 目录深度上限。 */
export const TYPESCRIPT_HIERARCHY_MAX_SCAN_DEPTH = 12

/** 载入的 TypeScript compiler API（`typeof import('typescript')`）。 */
export type TypeScriptApi = typeof import('typescript')

/** 注入的 TypeScript API 加载器（按工作区根；返回 undefined = 本机没有可用 TS SDK）。 */
export type TypeScriptApiLoader = (
  root: string,
) => Promise<TypeScriptApi | undefined> | TypeScriptApi | undefined

/** 端口来源（对象 / 同步 / 异步 getter；每次调用懒取）。 */
export type TypeScriptHierarchyPortsSource =
  | ProviderPorts
  | (() => ProviderPorts | Promise<ProviderPorts>)

/** `createTypeScriptHierarchyProvider` 的选项。 */
export interface TypeScriptHierarchyProviderOptions {
  /** canonical id 前缀；默认 `typescript`（`typescript#hierarchy`）。 */
  readonly packId?: string | undefined
  /** 宿主端口 getter（注册函数传 `() => platform.portsFor(providerId)`）；省略 = `{}`。 */
  readonly ports?: TypeScriptHierarchyPortsSource | undefined
  /** TypeScript API 加载器；省略 = 从宿主的包解析 `typescript`（devDependency / 宿主安装）。 */
  readonly loadTypeScript?: TypeScriptApiLoader | undefined
}

/** `createTypeScriptHierarchyProvider` 的返回类型。 */
export type TypeScriptHierarchyProvider = NativeSemanticProvider

interface HierarchyConfig {
  readonly loadTypeScript: TypeScriptApiLoader | undefined
}

async function resolvePorts(
  source: TypeScriptHierarchyPortsSource | undefined,
  providerId: ProviderId,
): Promise<ProviderPorts> {
  if (source === undefined) return {}
  try {
    const value: unknown = typeof source === 'function' ? await source() : source
    return typeof value === 'object' && value !== null ? (value as ProviderPorts) : {}
  } catch (error) {
    throw new ProviderError({
      providerId,
      domain: 'permission',
      code: 'permission-denied',
      message: `provider "${providerId}" could not resolve its host ports: ${
        error instanceof Error ? error.message : String(error)
      }`,
    })
  }
}

/**
 * 默认 loader：从宿主运行环境的模块解析 `typescript`（本仓库 hoisted devDependency /
 * 宿主自带的 TypeScript）。生产 register 会先用语言服务 SDK artifact 的真实路径
 * （项目自带优先 → 托管 SDK）再回退到这里。
 */
export async function defaultTypeScriptApiLoader(): Promise<TypeScriptApi | undefined> {
  try {
    const loaded: unknown = await import('typescript')
    if (typeof loaded !== 'object' || loaded === null) return undefined
    const holder = loaded as { readonly default?: unknown; readonly createProgram?: unknown }
    const candidate =
      holder.default !== undefined &&
      typeof holder.default === 'object' &&
      typeof (holder.default as { readonly createProgram?: unknown }).createProgram === 'function'
        ? holder.default
        : loaded
    return typeof (candidate as { readonly createProgram?: unknown }).createProgram === 'function'
      ? (candidate as TypeScriptApi)
      : undefined
  } catch {
    return undefined
  }
}

// ─────────────────────────── 路径 / 范围辅助 ───────────────────────────

const SOURCE_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u
const DECLARATION_FILE = /\.d\.(?:ts|mts|cts)$/u
const MODULE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.d.mts', '.d.cts', '.js', '.jsx', '.mjs', '.cjs']

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.vitest',
  '.turbo',
  '.cache',
  '.dsh',
  'target',
  'tmp',
])

function normalizeAbs(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const absolute = normalized.startsWith('/')
  const parts: string[] = []
  for (const segment of normalized.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  return `${absolute ? '/' : ''}${parts.join('/')}`
}

function joinAbs(root: string, uri: string): string {
  return normalizeAbs(`${root}/${uri}`)
}

function relativeUriOf(root: string, abs: string): string | undefined {
  const normalizedRoot = normalizeAbs(root)
  const normalizedAbs = normalizeAbs(abs)
  if (normalizedAbs === normalizedRoot) return undefined
  return normalizedAbs.startsWith(`${normalizedRoot}/`) ? normalizedAbs.slice(normalizedRoot.length + 1) : undefined
}

function positionOf(api: TypeScriptApi, sourceFile: ts.SourceFile, offset: number): Position {
  const lc = sourceFile.getLineAndCharacterOfPosition(offset)
  return { line: lc.line, character: lc.character }
}

function rangeOfNode(api: TypeScriptApi, sourceFile: ts.SourceFile, node: ts.Node): Range {
  const start = node.getStart(sourceFile)
  return {
    start: positionOf(api, sourceFile, start),
    end: positionOf(api, sourceFile, node.end),
  }
}

function offsetOfPosition(api: TypeScriptApi, sourceFile: ts.SourceFile, position: Position): number | undefined {
  if (
    !Number.isFinite(position.line) ||
    !Number.isFinite(position.character) ||
    position.line < 0 ||
    position.character < 0
  ) {
    return undefined
  }
  try {
    const offset = api.getPositionOfLineAndCharacter(sourceFile, position.line, position.character)
    return offset < 0 ? undefined : Math.min(offset, sourceFile.text.length)
  } catch {
    return undefined
  }
}

function nodeAtPosition(api: TypeScriptApi, sourceFile: ts.SourceFile, offset: number): ts.Node {
  let current: ts.Node = sourceFile
  for (;;) {
    let next: ts.Node | undefined
    for (const child of current.getChildren(sourceFile)) {
      if (child.getStart(sourceFile) <= offset && offset <= child.end) {
        next = child
        break
      }
    }
    if (next === undefined) return current
    current = next
  }
}

function enclosingClassOrInterfaceName(api: TypeScriptApi, node: ts.Node): string | undefined {
  let current: ts.Node | undefined = node.parent
  while (current !== undefined) {
    if ((api.isClassDeclaration(current) || api.isInterfaceDeclaration(current)) && current.name !== undefined) {
      return current.name.text
    }
    current = current.parent
  }
  return undefined
}

// ─────────────────────────── 工作区快照 / Program ───────────────────────────

interface WorkspaceProgram {
  readonly api: TypeScriptApi
  readonly root: string
  readonly program: ts.Program
  readonly checker: ts.TypeChecker
  /** 工作区相对 URI → 绝对路径。 */
  readonly absByUri: ReadonlyMap<string, string>
  /** 绝对路径 → 工作区相对 URI。 */
  readonly uriByAbs: ReadonlyMap<string, string>
  /** 绝对路径 → SourceFile。 */
  readonly sourceFileByAbs: ReadonlyMap<string, ts.SourceFile>
}

async function listSafe(
  workspace: WorkspaceReadPort,
  uri: string,
  root: string,
): Promise<readonly { readonly uri: string; readonly name: string; readonly kind: string }[]> {
  try {
    return await workspace.list(uri, root)
  } catch {
    return []
  }
}

async function readFileSafe(
  workspace: WorkspaceReadPort,
  uri: string,
  root: string,
): Promise<string | undefined> {
  try {
    return await workspace.readFile(uri, root)
  } catch {
    return undefined
  }
}

async function collectSourceFiles(
  workspace: WorkspaceReadPort,
  root: string,
  providerId: ProviderId,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const files: string[] = []
  const seen = new Set<string>()
  const queue: { readonly uri: string; readonly depth: number }[] = [{ uri: '', depth: 0 }]
  let visited = 0
  while (queue.length > 0) {
    if (signal.aborted) {
      throw new ProviderError({
        providerId,
        domain: 'feature',
        code: 'cancelled',
        message: `TypeScript hierarchy request for provider "${providerId}" was cancelled`,
      })
    }
    const current = queue.shift()!
    visited += 1
    if (visited > TYPESCRIPT_HIERARCHY_MAX_SCAN_DIRS) break
    for (const entry of await listSafe(workspace, current.uri, root)) {
      if (files.length >= TYPESCRIPT_HIERARCHY_MAX_SOURCE_FILES) break
      const uri = current.uri === '' ? entry.name : `${current.uri}/${entry.name}`
      if (entry.kind === 'directory') {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        if (current.depth >= TYPESCRIPT_HIERARCHY_MAX_SCAN_DEPTH) continue
        queue.push({ uri, depth: current.depth + 1 })
        continue
      }
      if (entry.kind !== 'file') continue
      if (!SOURCE_EXTENSIONS.test(entry.name) || entry.name.startsWith('.')) continue
      if (!seen.has(uri)) {
        seen.add(uri)
        files.push(uri)
      }
    }
  }
  files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  return files
}

function extensionOf(api: TypeScriptApi, fileName: string): ts.Extension {
  if (fileName.endsWith('.d.ts')) return api.Extension.Dts
  if (fileName.endsWith('.d.mts')) return api.Extension.Dmts
  if (fileName.endsWith('.d.cts')) return api.Extension.Dcts
  const lastDot = fileName.lastIndexOf('.')
  const suffix = lastDot === -1 ? '' : fileName.slice(lastDot)
  switch (suffix) {
    case '.ts':
      return api.Extension.Ts
    case '.tsx':
      return api.Extension.Tsx
    case '.mts':
      return api.Extension.Mts
    case '.cts':
      return api.Extension.Cts
    case '.js':
      return api.Extension.Js
    case '.jsx':
      return api.Extension.Jsx
    case '.mjs':
      return api.Extension.Mjs
    case '.cjs':
      return api.Extension.Cjs
    default:
      return api.Extension.Ts
  }
}

function directoryOf(absPath: string): string {
  const index = absPath.lastIndexOf('/')
  return index <= 0 ? '/' : absPath.slice(0, index)
}

function resolveRelativeModule(
  api: TypeScriptApi,
  specifier: string,
  containingFile: string,
  files: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) return undefined
  const base = normalizeAbs(
    specifier.startsWith('/') ? specifier : `${directoryOf(containingFile)}/${specifier}`,
  )
  const candidates: string[] = []
  if (/\.(?:js|jsx|mjs|cjs)$/u.test(base)) {
    const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/u, '')
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, base)
  }
  if (base.endsWith('.ts') || base.endsWith('.tsx') || base.endsWith('.mts') || base.endsWith('.cts')) {
    candidates.push(base)
  }
  for (const extension of MODULE_EXTENSIONS) candidates.push(`${base}${extension}`)
  for (const extension of MODULE_EXTENSIONS) candidates.push(`${base}/index${extension}`)
  for (const candidate of candidates) {
    const normalized = normalizeAbs(candidate)
    if (files.has(normalized)) return normalized
  }
  return undefined
}

async function loadWorkspaceProgram(
  api: TypeScriptApi,
  workspace: WorkspaceReadPort,
  root: string,
  providerId: ProviderId,
  signal: AbortSignal,
): Promise<WorkspaceProgram> {
  const uris = await collectSourceFiles(workspace, root, providerId, signal)
  const contents = new Map<string, string>()
  const uriByAbs = new Map<string, string>()
  const absByUri = new Map<string, string>()
  for (const uri of uris) {
    if (signal.aborted) {
      throw new ProviderError({
        providerId,
        domain: 'feature',
        code: 'cancelled',
        message: `TypeScript hierarchy request for provider "${providerId}" was cancelled`,
      })
    }
    const text = await readFileSafe(workspace, uri, root)
    if (text === undefined || text.length > TYPESCRIPT_HIERARCHY_MAX_SOURCE_CHARS) continue
    const abs = joinAbs(root, uri)
    contents.set(abs, text)
    uriByAbs.set(abs, uri)
    absByUri.set(uri, abs)
  }
  const files = new Set(contents.keys())
  const sourceFileByAbs = new Map<string, ts.SourceFile>()
  const readSourceFile = (fileName: string): ts.SourceFile | undefined => {
    const abs = normalizeAbs(fileName)
    const existing = sourceFileByAbs.get(abs)
    if (existing !== undefined) return existing
    const text = contents.get(abs)
    if (text === undefined) return undefined
    const sourceFile = api.createSourceFile(abs, text, api.ScriptTarget.Latest, true)
    sourceFileByAbs.set(abs, sourceFile)
    return sourceFile
  }
  const options: ts.CompilerOptions = {
    target: api.ScriptTarget.ES2022,
    module: api.ModuleKind.ESNext,
    moduleResolution: api.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    noLib: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    jsx: api.JsxEmit.Preserve,
    esModuleInterop: true,
    types: [],
  }
  const host = {
    getSourceFile: (fileName: string): ts.SourceFile | undefined => readSourceFile(fileName),
    writeFile: (): void => undefined,
    getDefaultLibFileName: (): string => '/__dsh_no_lib__.d.ts',
    useCaseSensitiveFileNames: (): boolean => true,
    getCanonicalFileName: (fileName: string): string => normalizeAbs(fileName),
    getCurrentDirectory: (): string => normalizeAbs(root),
    getNewLine: (): string => '\n',
    fileExists: (fileName: string): boolean => files.has(normalizeAbs(fileName)),
    readFile: (fileName: string): string | undefined => contents.get(normalizeAbs(fileName)),
    directoryExists: (directory: string): boolean => {
      const prefix = `${normalizeAbs(directory)}/`
      for (const file of files) if (file.startsWith(prefix)) return true
      return false
    },
    getDirectories: (): readonly string[] => [],
    resolveModuleNameLiterals: (
      literals: readonly ts.StringLiteralLike[],
      containingFile: string,
    ): readonly ts.ResolvedModuleWithFailedLookupLocations[] =>
      literals.map((literal) => {
        const resolved = resolveRelativeModule(api, literal.text, containingFile, files)
        return {
          resolvedModule:
            resolved === undefined
              ? undefined
              : {
                  resolvedFileName: resolved,
                  extension: extensionOf(api, resolved),
                  isExternalLibraryImport: false,
                },
        }
      }),
  } as unknown as ts.CompilerHost
  const program = api.createProgram({ rootNames: [...files], options, host })
  for (const abs of files) {
    const sourceFile = program.getSourceFile(abs) ?? readSourceFile(abs)
    if (sourceFile !== undefined) sourceFileByAbs.set(abs, sourceFile)
  }
  return {
    api,
    root: normalizeAbs(root),
    program,
    checker: program.getTypeChecker(),
    absByUri,
    uriByAbs,
    sourceFileByAbs,
  }
}

// ─────────────────────────── 符号 / 声明识别 ───────────────────────────

function resolveAlias(api: TypeScriptApi, checker: ts.TypeChecker, symbol: ts.Symbol | undefined): ts.Symbol | undefined {
  let current = symbol
  for (let depth = 0; current !== undefined && depth < 16; depth += 1) {
    if ((current.flags & api.SymbolFlags.Alias) === 0) return current
    const next = checker.getAliasedSymbol(current)
    if (next === undefined || next === current) return current
    current = next
  }
  return current
}

function symbolAt(
  api: TypeScriptApi,
  checker: ts.TypeChecker,
  node: ts.Node | undefined,
): ts.Symbol | undefined {
  if (node === undefined) return undefined
  try {
    return resolveAlias(api, checker, checker.getSymbolAtLocation(node))
  } catch {
    return undefined
  }
}

interface CallableInfo {
  readonly symbol: ts.Symbol | undefined
  readonly name: string
  readonly kind: 'function' | 'method'
  readonly detail?: string
  readonly uri: string
  readonly abs: string
  readonly nameNode: ts.Node
  readonly rangeNode: ts.Node
  readonly callableNode: ts.Node
  readonly body: ts.Node | undefined
}

interface TypeInfo {
  readonly symbol: ts.Symbol | undefined
  readonly name: string
  readonly kind: 'class' | 'interface'
  readonly detail?: string
  readonly uri: string
  readonly abs: string
  readonly nameNode: ts.Node
  readonly rangeNode: ts.Node
}

function isFunctionLiteral(
  api: TypeScriptApi,
  node: ts.Node | undefined,
): node is ts.ArrowFunction | ts.FunctionExpression {
  return node !== undefined && (api.isArrowFunction(node) || api.isFunctionExpression(node))
}

function callableFromDeclaration(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  declaration: ts.Node,
): CallableInfo | undefined {
  const { checker, sourceFileByAbs } = snapshot
  const sourceFile = declaration.getSourceFile()
  const uri = snapshot.uriByAbs.get(normalizeAbs(sourceFile.fileName))
  if (uri === undefined) return undefined
  const base = {
    uri,
    abs: normalizeAbs(sourceFile.fileName),
  }
  if (api.isFunctionDeclaration(declaration) && declaration.name !== undefined) {
    return {
      symbol: symbolAt(api, checker, declaration.name),
      name: declaration.name.text,
      kind: 'function',
      ...base,
      nameNode: declaration.name,
      rangeNode: declaration,
      callableNode: declaration,
      body: declaration.body,
    }
  }
  if (
    (api.isMethodDeclaration(declaration) ||
      api.isGetAccessorDeclaration(declaration) ||
      api.isSetAccessorDeclaration(declaration)) &&
    declaration.name !== undefined
  ) {
    const owner = enclosingClassOrInterfaceName(api, declaration)
    const name = declaration.name.getText(sourceFile)
    return {
      symbol: symbolAt(api, checker, declaration.name),
      name,
      kind: 'method',
      ...(owner === undefined ? {} : { detail: owner }),
      ...base,
      nameNode: declaration.name,
      rangeNode: declaration,
      callableNode: declaration,
      body: declaration.body,
    }
  }
  if (api.isVariableDeclaration(declaration) && api.isIdentifier(declaration.name)) {
    if (!isFunctionLiteral(api, declaration.initializer)) return undefined
    return {
      symbol: symbolAt(api, checker, declaration.name),
      name: declaration.name.text,
      kind: 'function',
      ...base,
      nameNode: declaration.name,
      rangeNode: declaration,
      callableNode: declaration.initializer,
      body: declaration.initializer.body,
    }
  }
  if (
    (api.isPropertyDeclaration(declaration) || api.isPropertyAssignment(declaration)) &&
    declaration.name !== undefined &&
    isFunctionLiteral(api, declaration.initializer)
  ) {
    const owner = enclosingClassOrInterfaceName(api, declaration)
    const name = declaration.name.getText(sourceFile)
    return {
      symbol: symbolAt(api, checker, declaration.name),
      name,
      kind: 'method',
      ...(owner === undefined ? {} : { detail: owner }),
      ...base,
      nameNode: declaration.name,
      rangeNode: declaration,
      callableNode: declaration.initializer,
      body: declaration.initializer.body,
    }
  }
  return undefined
}

function callableFromSymbol(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  symbol: ts.Symbol | undefined,
): CallableInfo | undefined {
  const resolved = resolveAlias(api, snapshot.checker, symbol)
  if (resolved === undefined) return undefined
  let fallback: CallableInfo | undefined
  for (const declaration of resolved.declarations ?? []) {
    const info = callableFromDeclaration(api, snapshot, declaration)
    if (info === undefined) continue
    if (info.body !== undefined) return info
    if (fallback === undefined) fallback = info
  }
  return fallback
}

function enclosingCallable(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  node: ts.Node,
): CallableInfo | undefined {
  let current: ts.Node | undefined = node.parent
  while (current !== undefined) {
    if (api.isFunctionDeclaration(current) || api.isMethodDeclaration(current)) {
      return callableFromDeclaration(api, snapshot, current)
    }
    if (api.isArrowFunction(current) || api.isFunctionExpression(current)) {
      const parent = current.parent
      if (parent !== undefined && (api.isVariableDeclaration(parent) || api.isPropertyDeclaration(parent) || api.isPropertyAssignment(parent))) {
        const info = callableFromDeclaration(api, snapshot, parent)
        if (info !== undefined) return info
      }
    }
    current = current.parent
  }
  return undefined
}

function callableItemOf(api: TypeScriptApi, snapshot: WorkspaceProgram, info: CallableInfo): CallHierarchyItem {
  const sourceFile = snapshot.sourceFileByAbs.get(info.abs)
  if (sourceFile === undefined) {
    throw new Error(`internal: missing source file for ${info.uri}`)
  }
  const range = rangeOfNode(api, sourceFile, info.rangeNode)
  const selectionRange = rangeOfNode(api, sourceFile, info.nameNode)
  return {
    name: info.name,
    kind: info.kind,
    ...(info.detail === undefined ? {} : { detail: info.detail }),
    uri: info.uri,
    range,
    selectionRange,
  }
}

function callableAtPosition(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  uri: string,
  position: Position,
): CallableInfo | undefined {
  const abs = snapshot.absByUri.get(uri)
  if (abs === undefined) return undefined
  const sourceFile = snapshot.sourceFileByAbs.get(abs)
  if (sourceFile === undefined) return undefined
  const offset = offsetOfPosition(api, sourceFile, position)
  if (offset === undefined) return undefined
  const node = nodeAtPosition(api, sourceFile, offset)
  const direct = callableFromSymbol(api, snapshot, symbolAt(api, snapshot.checker, node))
  if (direct !== undefined) return direct
  // `obj.method()` 的 `method` 标识符 / 属性访问表达式。
  let current: ts.Node | undefined = node
  while (current !== undefined) {
    if (api.isPropertyAccessExpression(current) || api.isIdentifier(current)) {
      const viaExpression = callableFromSymbol(api, snapshot, symbolAt(api, snapshot.checker, current))
      if (viaExpression !== undefined) return viaExpression
    }
    current = current.parent
  }
  return enclosingCallable(api, snapshot, node)
}

function callableFromItem(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  item: CallHierarchyItem,
): CallableInfo | undefined {
  return callableAtPosition(api, snapshot, item.uri, item.selectionRange.start)
}

function sameSymbol(
  api: TypeScriptApi,
  checker: ts.TypeChecker,
  left: ts.Symbol | undefined,
  right: ts.Symbol | undefined,
): boolean {
  const a = resolveAlias(api, checker, left)
  const b = resolveAlias(api, checker, right)
  if (a === undefined || b === undefined) return false
  if (a === b) return true
  const aDecls = new Set(a.declarations ?? [])
  for (const declaration of b.declarations ?? []) if (aDecls.has(declaration)) return true
  return false
}

function calleeSymbol(
  api: TypeScriptApi,
  checker: ts.TypeChecker,
  call: ts.CallExpression,
): ts.Symbol | undefined {
  const direct = symbolAt(api, checker, call.expression)
  if (direct !== undefined) return direct
  if (api.isPropertyAccessExpression(call.expression)) {
    return symbolAt(api, checker, call.expression.name)
  }
  return undefined
}

function collectCalls(
  api: TypeScriptApi,
  node: ts.Node,
  visit: (call: ts.CallExpression) => void,
  root: ts.Node,
): void {
  if (api.isCallExpression(node)) visit(node)
  api.forEachChild(node, (child) => {
    // 不深入另一份嵌套的 class/interface 声明的主体？调用层次仍按语法包含嵌套函数；
    // 这里保留全部语法后代（与“函数内发出的调用”直觉一致）。
    collectCalls(api, child, visit, root)
  })
}

// ─────────────────────────── 调用层次 ───────────────────────────

function prepareCallHierarchy(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  request: CallHierarchyPrepareRequest,
): readonly CallHierarchyItem[] {
  const info = callableAtPosition(api, snapshot, request.uri, request.position)
  return info === undefined ? [] : [callableItemOf(api, snapshot, info)]
}

function incomingCalls(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  request: CallHierarchyIncomingCallsRequest,
): readonly CallHierarchyIncomingCall[] {
  const target = callableFromItem(api, snapshot, request.item)
  if (target === undefined) return []
  const targetSymbol = target.symbol
  const { checker } = snapshot
  const grouped = new Map<string, { readonly info: CallableInfo; readonly ranges: Range[] }>()
  const orderedFiles = [...snapshot.sourceFileByAbs.values()].sort((left, right) =>
    left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0,
  )
  for (const sourceFile of orderedFiles) {
    collectCalls(api, sourceFile, (call) => {
      const callee = call.expression
      const symbol = calleeSymbol(api, checker, call)
      const called = callableFromSymbol(api, snapshot, symbol)
      if (called === undefined) return
      if (!sameSymbol(api, checker, called.symbol, targetSymbol)) return
      const caller = enclosingCallable(api, snapshot, call)
      if (caller === undefined) return
      const callerItem = callableItemOf(api, snapshot, caller)
      const key = `${callerItem.uri}\u0000${callerItem.selectionRange.start.line}:${callerItem.selectionRange.start.character}`
      const range = rangeOfNode(api, call.getSourceFile(), callee)
      const existing = grouped.get(key)
      if (existing === undefined) grouped.set(key, { info: caller, ranges: [range] })
      else existing.ranges.push(range)
    }, sourceFile)
  }
  return [...grouped.values()].map(({ info, ranges }) => ({
    from: callableItemOf(api, snapshot, info),
    fromRanges: ranges,
  }))
}

function outgoingCalls(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  request: CallHierarchyOutgoingCallsRequest,
): readonly CallHierarchyOutgoingCall[] {
  const target = callableFromItem(api, snapshot, request.item)
  if (target === undefined || target.body === undefined) return []
  const { checker } = snapshot
  const sourceFile = snapshot.sourceFileByAbs.get(target.abs)
  if (sourceFile === undefined) return []
  const grouped = new Map<string, { readonly info: CallableInfo; readonly ranges: Range[] }>()
  collectCalls(api, target.body, (call) => {
    const callee = call.expression
    const symbol = calleeSymbol(api, checker, call)
    const called = callableFromSymbol(api, snapshot, symbol)
    if (called === undefined) return
    const item = callableItemOf(api, snapshot, called)
    const key = `${item.uri}\u0000${item.selectionRange.start.line}:${item.selectionRange.start.character}`
    const range = rangeOfNode(api, call.getSourceFile(), callee)
    const existing = grouped.get(key)
    if (existing === undefined) grouped.set(key, { info: called, ranges: [range] })
    else existing.ranges.push(range)
  }, sourceFile)
  return [...grouped.values()].map(({ info, ranges }) => ({
    to: callableItemOf(api, snapshot, info),
    fromRanges: ranges,
  }))
}

// ─────────────────────────── 类型层次 ───────────────────────────

function typeFromDeclaration(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  declaration: ts.Node,
): TypeInfo | undefined {
  if (!api.isClassDeclaration(declaration) && !api.isInterfaceDeclaration(declaration)) return undefined
  if (declaration.name === undefined) return undefined
  const sourceFile = declaration.getSourceFile()
  const abs = normalizeAbs(sourceFile.fileName)
  const uri = snapshot.uriByAbs.get(abs)
  if (uri === undefined) return undefined
  return {
    symbol: symbolAt(api, snapshot.checker, declaration.name),
    name: declaration.name.text,
    kind: api.isInterfaceDeclaration(declaration) ? 'interface' : 'class',
    uri,
    abs,
    nameNode: declaration.name,
    rangeNode: declaration,
  }
}

function typeFromSymbol(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  symbol: ts.Symbol | undefined,
): TypeInfo | undefined {
  const resolved = resolveAlias(api, snapshot.checker, symbol)
  if (resolved === undefined) return undefined
  for (const declaration of resolved.declarations ?? []) {
    const info = typeFromDeclaration(api, snapshot, declaration)
    if (info !== undefined) return info
  }
  return undefined
}

function typeFromItem(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  item: TypeHierarchyItem,
): TypeInfo | undefined {
  const abs = snapshot.absByUri.get(item.uri)
  if (abs === undefined) return undefined
  const sourceFile = snapshot.sourceFileByAbs.get(abs)
  if (sourceFile === undefined) return undefined
  const offset = offsetOfPosition(api, sourceFile, item.selectionRange.start)
  if (offset === undefined) return undefined
  let current: ts.Node | undefined = nodeAtPosition(api, sourceFile, offset)
  while (current !== undefined) {
    const direct = typeFromDeclaration(api, snapshot, current)
    if (direct !== undefined) return direct
    current = current.parent
  }
  return undefined
}

function prepareTypeHierarchy(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  request: TypeHierarchyPrepareRequest,
): readonly TypeHierarchyItem[] {
  const abs = snapshot.absByUri.get(request.uri)
  if (abs === undefined) return []
  const sourceFile = snapshot.sourceFileByAbs.get(abs)
  if (sourceFile === undefined) return []
  const offset = offsetOfPosition(api, sourceFile, request.position)
  if (offset === undefined) return []
  const node = nodeAtPosition(api, sourceFile, offset)
  let info: TypeInfo | undefined
  let current: ts.Node | undefined = node
  while (current !== undefined && info === undefined) {
    info = typeFromSymbol(api, snapshot, symbolAt(api, snapshot.checker, current))
    if (info === undefined) {
      try {
        const type = snapshot.checker.getTypeAtLocation(current)
        info = typeFromSymbol(api, snapshot, type.getSymbol())
      } catch {
        info = undefined
      }
    }
    if (info === undefined) current = current.parent
  }
  if (info === undefined) return []
  const sf = snapshot.sourceFileByAbs.get(info.abs)
  if (sf === undefined) return []
  return [
    {
      name: info.name,
      kind: info.kind,
      uri: info.uri,
      range: rangeOfNode(api, sf, info.rangeNode),
      selectionRange: rangeOfNode(api, sf, info.nameNode),
    },
  ]
}

function heritageTypeInfos(api: TypeScriptApi, snapshot: WorkspaceProgram, info: TypeInfo): readonly TypeInfo[] {
  if (!api.isClassDeclaration(info.rangeNode) && !api.isInterfaceDeclaration(info.rangeNode)) return []
  const found: TypeInfo[] = []
  const seen = new Set<string>()
  for (const clause of info.rangeNode.heritageClauses ?? []) {
    for (const typeNode of clause.types) {
      const symbol = symbolAt(api, snapshot.checker, typeNode.expression) ?? symbolAt(api, snapshot.checker, typeNode)
      const superInfo = typeFromSymbol(api, snapshot, symbol)
      if (superInfo === undefined) continue
      const key = `${superInfo.uri}\u0000${superInfo.name}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push(superInfo)
    }
  }
  return found
}

function supertypes(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  request: TypeHierarchySupertypesRequest,
): readonly TypeHierarchyItem[] {
  const info = typeFromItem(api, snapshot, request.item)
  if (info === undefined) return []
  const items: TypeHierarchyItem[] = []
  for (const superInfo of heritageTypeInfos(api, snapshot, info)) {
    const sf = snapshot.sourceFileByAbs.get(superInfo.abs)
    if (sf === undefined) continue
    items.push({
      name: superInfo.name,
      kind: superInfo.kind,
      uri: superInfo.uri,
      range: rangeOfNode(api, sf, superInfo.rangeNode),
      selectionRange: rangeOfNode(api, sf, superInfo.nameNode),
    })
  }
  return items
}

function subtypes(
  api: TypeScriptApi,
  snapshot: WorkspaceProgram,
  request: TypeHierarchySubtypesRequest,
): readonly TypeHierarchyItem[] {
  const target = typeFromItem(api, snapshot, request.item)
  if (target === undefined) return []
  const items: TypeHierarchyItem[] = []
  const orderedFiles = [...snapshot.sourceFileByAbs.values()].sort((left, right) =>
    left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0,
  )
  for (const sourceFile of orderedFiles) {
    const visit = (node: ts.Node): void => {
      if (api.isClassDeclaration(node) || api.isInterfaceDeclaration(node)) {
        const candidate = typeFromDeclaration(api, snapshot, node)
        if (candidate !== undefined) {
          const supers = heritageTypeInfos(api, snapshot, candidate)
          if (supers.some((superInfo) => sameSymbol(api, snapshot.checker, superInfo.symbol, target.symbol))) {
            const sf = snapshot.sourceFileByAbs.get(candidate.abs)
            if (sf !== undefined) {
              items.push({
                name: candidate.name,
                kind: candidate.kind,
                uri: candidate.uri,
                range: rangeOfNode(api, sf, candidate.rangeNode),
                selectionRange: rangeOfNode(api, sf, candidate.nameNode),
              })
            }
          }
        }
      }
      api.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return items
}

// ─────────────────────────── provider 工厂 ───────────────────────────

function manifestHierarchyEntry(): ManifestProvider {
  const entry = TYPESCRIPT_V2_MANIFEST.providers?.find(
    (provider) => provider.id === TYPESCRIPT_HIERARCHY_PROVIDER_LOCAL_ID,
  )
  if (entry === undefined) {
    throw new Error(`TypeScript v2 manifest is missing provider "${TYPESCRIPT_HIERARCHY_PROVIDER_LOCAL_ID}"`)
  }
  return entry
}

function hierarchyDescriptorBase(packId: string): {
  readonly id: ProviderId
  readonly name: string
  readonly features: readonly FeatureRef[]
  readonly languages: readonly string[]
  readonly availability: 'auto' | 'optIn'
} {
  const entry = manifestHierarchyEntry()
  const declared = manifestProviderDescriptor(TYPESCRIPT_V2_MANIFEST, entry)
  if (declared.role !== 'native-semantic' || !('features' in declared)) {
    throw new Error(
      `TypeScript v2 manifest entry "${TYPESCRIPT_HIERARCHY_PROVIDER_LOCAL_ID}" must declare role "native-semantic" with features`,
    )
  }
  return {
    id: makeProviderId(packId, TYPESCRIPT_HIERARCHY_PROVIDER_LOCAL_ID),
    name: declared.name,
    features: declared.features.map((feature) => ({ id: feature.id, version: feature.version })),
    languages: [...(declared.languages ?? ['javascript', 'typescript'])],
    availability: declared.availability ?? 'auto',
  }
}

function hierarchyCancelled(providerId: ProviderId): ProviderError {
  return new ProviderError({
    providerId,
    domain: 'feature',
    code: 'cancelled',
    message: `TypeScript hierarchy request for provider "${providerId}" was cancelled`,
  })
}

/**
 * 创建 TypeScript / JavaScript 层级 provider（默认 `typescript#hierarchy`）。
 *
 * @param options - 端口 getter / TypeScript API loader / pack id 覆盖。
 * @returns `NativeSemanticProvider`（6 个 hierarchy feature，服务 javascript + typescript）。
 */
export function createTypeScriptHierarchyProvider(
  options: TypeScriptHierarchyProviderOptions = {},
): TypeScriptHierarchyProvider {
  const base = hierarchyDescriptorBase(options.packId ?? TYPESCRIPT_PACK_ID)
  const providerId = base.id
  const config: HierarchyConfig = { loadTypeScript: options.loadTypeScript }

  async function handleImpl<K extends FeatureId>(
    feature: K,
    version: number,
    request: unknown,
    ctx: ProviderCallContext,
  ): Promise<FeatureResponse<K>> {
    if (ctx.signal.aborted) throw hierarchyCancelled(providerId)
    if (version !== 1) {
      throw new ProviderError({
        providerId,
        domain: 'feature',
        code: 'unsupported',
        message: `TypeScript hierarchy provider "${providerId}" does not support feature "${String(feature)}" version ${String(version)}`,
      })
    }
    const ports = await resolvePorts(options.ports, providerId)
    const workspace = ports.workspace
    if (workspace === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'permission',
        code: 'permission-denied',
        message: `provider "${providerId}" cannot read TypeScript sources: the workspace port is unavailable ("project.read" is not granted to this provider or the host did not inject a workspace port)`,
      })
    }
    const loader = config.loadTypeScript ?? (() => defaultTypeScriptApiLoader())
    let api: TypeScriptApi | undefined
    try {
      api = await loader(ctx.root)
    } catch {
      api = undefined
    }
    if (ctx.signal.aborted) throw hierarchyCancelled(providerId)
    if (api === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'feature',
        code: 'unsupported',
        message: `provider "${providerId}" needs a local TypeScript compiler API (project TypeScript SDK or host-installed typescript) to compute call/type hierarchy`,
      })
    }
    const snapshot = await loadWorkspaceProgram(api, workspace, ctx.root, providerId, ctx.signal)
    if (ctx.signal.aborted) throw hierarchyCancelled(providerId)

    let value: unknown
    switch (feature as FeatureId) {
      case 'callHierarchyPrepare':
        value = prepareCallHierarchy(api, snapshot, request as CallHierarchyPrepareRequest)
        break
      case 'callHierarchyIncomingCalls':
        value = incomingCalls(api, snapshot, request as CallHierarchyIncomingCallsRequest)
        break
      case 'callHierarchyOutgoingCalls':
        value = outgoingCalls(api, snapshot, request as CallHierarchyOutgoingCallsRequest)
        break
      case 'typeHierarchyPrepare':
        value = prepareTypeHierarchy(api, snapshot, request as TypeHierarchyPrepareRequest)
        break
      case 'typeHierarchySupertypes':
        value = supertypes(api, snapshot, request as TypeHierarchySupertypesRequest)
        break
      case 'typeHierarchySubtypes':
        value = subtypes(api, snapshot, request as TypeHierarchySubtypesRequest)
        break
      default:
        throw new ProviderError({
          providerId,
          domain: 'feature',
          code: 'unsupported',
          message: `TypeScript hierarchy provider "${providerId}" cannot serve feature "${String(feature)}"`,
        })
    }
    return value as FeatureResponse<K>
  }

  return {
    id: providerId,
    role: 'native-semantic',
    name: base.name,
    scope: 'language',
    languages: base.languages,
    features: base.features,
    availability: base.availability,
    handle: handleImpl,
  }
}

/** 测试 / 接线辅助：判断 provider 是否支持某 feature 版本。 */
export function hierarchyFeaturesInclude(feature: string, version = 1): boolean {
  return TYPESCRIPT_HIERARCHY_FEATURES.some((ref) => ref.id === feature && ref.version === version)
}
