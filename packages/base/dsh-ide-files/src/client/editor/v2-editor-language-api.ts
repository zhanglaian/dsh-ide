/**
 * Language Platform v2 —— 编辑器消费层（`EditorLanguageApi` 的 v2 实现）。
 *
 * 旧的 runs `devtoolsEditor`（`editorLanguages` + `languageService*`）在这里被完全
 * 替换为：
 * - **文件 → 语言**：v2 `EditorLanguageRegistry.resolveFile`（`v2-context.ts`）；
 * - **能力闸门**：`GET /devtools-languages/providers` 的 provider 目录
 *   （`v2-providers.ts`）；
 * - **请求**：`POST /devtools-languages/feature`（`requestLanguageFeature`），
 *   编辑器当前文本作为 overlay `document` 发送（不依赖文档同步端点）。
 *
 * 所有方法契约与旧 `EditorLanguageApi` 对齐（不抛；失败 / 无 provider / 无桥 /
 * 无工作区根一律安静降级为空结果或 undefined）。外部只读文档（`file://` 存根与
 * `jdt://` 类源码）的正文 / 位置请求走 v2 专用端点
 * `POST /devtools-languages/document`（宿主按许可清单读盘 / 发私有类源码请求）；
 * 端点缺失 / 旧宿主 / 失败时给可读失败或 undefined，调用方按既有降级路径显示提示。
 */
import { absolutePathOfFileUri } from '@zhangzhian/dsh-ide-shared/path-link'
import { cachedWorkspaceRoot, workspaceRootOf } from '../api.js'
import { documentProviderForUri } from '../documents/registry.js'
import {
  isSafeRelativeUri,
  isV2Position,
  isV2Range,
  requestLanguageFeature,
  resolveRequestUri,
  v2FeatureBridgeForSession,
} from './v2-features.js'
import { resolveV2EditorContext, type V2EditorRequestContext } from './v2-context.js'
import { getEditorLanguageRegistry } from './languages.js'
import {
  editorLanguageDescriptorOfFile,
  editorLanguageDescriptorsOf,
  ensureLanguageProviders,
  languageProviderSummary,
  V2_EDITOR_FEATURE_IDS,
  type V2EditorFeatureId,
  type V2LanguageCapabilitySummary,
} from './v2-providers.js'
import type {
  EditorLanguageApi,
  EditorLanguageCapabilities,
  EditorLanguageCompletionItem,
  EditorLanguageDescriptor,
  EditorLanguageDocumentContent,
  EditorLanguageDocumentFailureCode,
  EditorLanguageDocumentLocation,
  EditorLanguageDocumentLocationKind,
  EditorLanguageLocation,
  EditorLanguageRenameOutcome,
  EditorLanguageSourceDocument,
  EditorLanguageStatus,
  EditorLanguageSymbol,
  EditorLanguageTextEdit,
  EditorLanguageWorkspaceSymbols,
  EditorLanguageWorkspaceEdit,
} from './editor-language.js'

/** 外部只读文档端点路由（与宿主 `host/document-endpoint.ts` 一致）。 */
export const LANGUAGE_DOCUMENT_ROUTE = '/devtools-languages/document'

/** 客户端兜底超时（略长于宿主默认 30s，让宿主先取消并给可读失败）。 */
const DOCUMENT_REQUEST_TIMEOUT_MS = 35_000

/** 全 false 的能力矩阵（无 provider / 无桥时）。 */
const NO_FEATURE_CAPABILITIES: Readonly<Record<string, boolean>> = Object.freeze(
  Object.fromEntries(V2_EDITOR_FEATURE_IDS.map((id) => [id, false])),
)

/** 请求位置是否合法（0-based 非负整数）。 */
function positionValid(line: number, character: number): boolean {
  return isV2Position({ line, character })
}

/** 一个 0-based 位置 → v2 Position 对象。 */
function positionOf(line: number, character: number): { readonly line: number; readonly character: number } {
  return { line, character }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** LSP `SymbolKind` 名字 → 数字（shared v2 用字符串 kind，旧 UI 用数字）。 */
const SYMBOL_KIND_NUMBER: Readonly<Record<string, number>> = Object.freeze({
  file: 1,
  module: 2,
  namespace: 3,
  package: 4,
  class: 5,
  method: 6,
  property: 7,
  field: 8,
  constructor: 9,
  enum: 10,
  interface: 11,
  function: 12,
  variable: 13,
  constant: 14,
  string: 15,
  number: 16,
  boolean: 17,
  array: 18,
  object: 19,
  key: 20,
  null: 21,
  enumMember: 22,
  struct: 23,
  event: 24,
  operator: 25,
  typeParameter: 26,
})

/** LSP `CompletionItemKind` 名字 → 数字（旧补全 UI 的图标映射吃数字）。 */
const COMPLETION_KIND_NUMBER: Readonly<Record<string, number>> = Object.freeze({
  text: 1,
  method: 2,
  function: 3,
  constructor: 4,
  field: 5,
  variable: 6,
  class: 7,
  interface: 8,
  module: 9,
  property: 10,
  unit: 11,
  value: 12,
  enum: 13,
  keyword: 14,
  snippet: 15,
  color: 16,
  file: 17,
  reference: 18,
  folder: 19,
  enumMember: 20,
  constant: 21,
  struct: 22,
  event: 23,
  operator: 24,
  typeParameter: 25,
})

/** 符号 kind（字符串名 / 数字 / `kind-N`）→ 数字。 */
function symbolKindNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  if (typeof value === 'string') {
    const named = SYMBOL_KIND_NUMBER[value]
    if (named !== undefined) return named
    const match = /^kind-(\d+)$/u.exec(value)
    if (match !== null) {
      const parsed = Number(match[1])
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
  }
  return 0
}

/** 补全 kind（字符串名 / 数字 / `kind-N`）→ 数字；未知时 undefined（不画图标）。 */
function completionKindNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  if (typeof value === 'string') {
    const named = COMPLETION_KIND_NUMBER[value]
    if (named !== undefined) return named
    const match = /^kind-(\d+)$/u.exec(value)
    if (match !== null) {
      const parsed = Number(match[1])
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
  }
  return undefined
}

/** v2 Range → 编辑器文本编辑；非法返回 undefined。 */
function textEditOf(value: unknown): EditorLanguageTextEdit | undefined {
  if (!isRecord(value) || !isV2Range(value.range) || typeof value.newText !== 'string') return undefined
  const range = value.range
  if (!positionValid(range.start.line, range.start.character)) return undefined
  if (!positionValid(range.end.line, range.end.character)) return undefined
  return {
    range: {
      start: { line: range.start.line, character: range.start.character },
      end: { line: range.end.line, character: range.end.character },
    },
    newText: value.newText,
  }
}

function textEditsOf(value: unknown): readonly EditorLanguageTextEdit[] {
  if (!Array.isArray(value)) return []
  const edits: EditorLanguageTextEdit[] = []
  for (const raw of value) {
    const edit = textEditOf(raw)
    if (edit !== undefined) edits.push(edit)
  }
  return edits
}

/**
 * 一个 v2 Location → 旧 `EditorLanguageLocation`。
 *
 * 工作区相对 URI（无 scheme / 非绝对路径）→ `{ path: uri, uri }`；其余形状
 * （提供者 scheme / 绝对路径）沿用外部文档规则：保留原 URI、不带 path，并显式
 * `external: true`（ADR-0028）。位置是 0-based 行 / 列，与旧契约一致。
 */
function locationOf(value: unknown): EditorLanguageLocation | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.uri !== 'string' || value.uri.trim() === '') return undefined
  if (!isV2Range(value.range)) return undefined
  const start = value.range.start
  if (!positionValid(start.line, start.character)) return undefined
  if (isSafeRelativeUri(value.uri)) {
    return {
      path: value.uri,
      uri: value.uri,
      line: start.line,
      character: start.character,
    }
  }
  return {
    uri: value.uri,
    line: start.line,
    character: start.character,
    external: true,
  }
}

/** v2 Location[]（不可信）→ 旧位置列表（坏条目丢弃）。 */
function locationsOf(value: unknown): readonly EditorLanguageLocation[] {
  if (!Array.isArray(value)) return []
  const out: EditorLanguageLocation[] = []
  for (const raw of value) {
    const location = locationOf(raw)
    if (location !== undefined) out.push(location)
  }
  return out
}

/** 解析一次请求的 v2 上下文（无会话 / 无语言 / 无桥 / 根未知 / URI 越界 → undefined）。 */
interface FeatureContext extends V2EditorRequestContext {
  readonly uri: string
}

async function resolveFeatureContext(
  sessionId: string,
  path: string,
  signal?: AbortSignal,
): Promise<FeatureContext | undefined> {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (typeof path !== 'string' || path === '') return undefined
  if (signal?.aborted === true) return undefined
  let context: V2EditorRequestContext | undefined
  try {
    context = await resolveV2EditorContext({ sessionId, path, fileName: path })
  } catch {
    context = undefined
  }
  if (context === undefined) return undefined
  const uri = resolveRequestUri(context.root, context.uri, context.fileName)
  if (uri === undefined) return undefined
  return { ...context, uri }
}

/** 该语言的能力汇总（provider 目录未加载 / 无 provider → 全 false）。 */
function summaryOf(languageId: string | undefined): V2LanguageCapabilitySummary | undefined {
  if (languageId === undefined || languageId === '') return undefined
  return languageProviderSummary(languageId)
}

/** 一份文档 URI（或工作区文件）对应的 v2 语言 id（文档提供者声明优先）。 */
function documentLanguageIdOf(path: string): string | undefined {
  if (typeof path !== 'string' || path === '') return undefined
  const provider = documentProviderForUri(path)
  if (provider?.languageId !== undefined && provider.languageId !== '') return provider.languageId
  const registry = getEditorLanguageRegistry()
  if (registry === undefined) return undefined
  const absolute = absolutePathOfFileUri(path)
  return editorLanguageDescriptorOfFile(registry, absolute ?? path)?.languageId
}

/** 会话 → 工作区根（文档端点请求用；失败返回 undefined）。 */
async function rootForDocumentRequest(sessionId: string): Promise<string | undefined> {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    return cachedWorkspaceRoot(sessionId) ?? (await workspaceRootOf(sessionId))
  } catch {
    return undefined
  }
}

/**
 * POST 一次 v2 文档端点。
 *
 * 网络失败 / 非 2xx / JSON 解析失败 / 超时一律安静返回 undefined（调用方给
 * 可读失败或空结果，不抛给 React）。
 */
async function postLanguageDocument(
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted === true) return undefined
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort()
  }, DOCUMENT_REQUEST_TIMEOUT_MS)
  const onAbort = (): void => {
    controller.abort()
  }
  if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(LANGUAGE_DOCUMENT_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ...body, timeoutMs: 30_000 }),
      signal: controller.signal,
    })
    if (response.ok !== true) return undefined
    return (await response.json()) as unknown
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    if (signal !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

const DOCUMENT_FAILURE_CODES: readonly EditorLanguageDocumentFailureCode[] = [
  'not-allowed',
  'not-found',
  'too-large',
  'binary',
  'unavailable',
]

function documentFailureCodeOf(value: unknown): EditorLanguageDocumentFailureCode {
  return typeof value === 'string' && (DOCUMENT_FAILURE_CODES as readonly string[]).includes(value)
    ? (value as EditorLanguageDocumentFailureCode)
    : 'unavailable'
}

function documentFailureOf(payload: unknown, fallback: string): EditorLanguageDocumentContent {
  const source = isRecord(payload) && isRecord(payload.failure) ? payload.failure : undefined
  const code = documentFailureCodeOf(source?.code)
  const message =
    typeof source?.message === 'string' && source.message.trim() !== '' ? source.message : fallback
  return { ok: false, failure: { code, message } }
}

function sourceDocumentOf(value: unknown, expectedUri: string): EditorLanguageSourceDocument | undefined {
  if (!isRecord(value) || typeof value.text !== 'string') return undefined
  const uri = typeof value.uri === 'string' && value.uri !== '' ? value.uri : expectedUri
  const origin =
    value.origin === 'workspace' ||
    value.origin === 'toolchain' ||
    value.origin === 'dependency' ||
    value.origin === 'server'
      ? value.origin
      : 'server'
  const label = typeof value.label === 'string' && value.label !== '' ? value.label : uri
  const detail = typeof value.detail === 'string' && value.detail.trim() !== '' ? value.detail.trim() : undefined
  const languageId = typeof value.languageId === 'string' && value.languageId !== '' ? value.languageId : undefined
  return {
    uri,
    label,
    text: value.text,
    readOnly: true,
    origin,
    ...(detail === undefined ? {} : { detail }),
    ...(languageId === undefined ? {} : { languageId }),
  }
}

/** 该语言是否声明了某 v2 Feature（能力闸门；不满足时不发注定失败的请求）。 */
function supportsFeature(languageId: string, feature: V2EditorFeatureId): boolean {
  return summaryOf(languageId)?.features[feature] === true
}

/**
 * 发一次带文档 URI 的 Feature 请求。
 *
 * @returns 成功时的 `result.value`；无上下文 / 能力不足 / 失败 / 超时 → undefined。
 */
async function requestFeatureAt<T = unknown>(
  sessionId: string,
  path: string,
  feature: V2EditorFeatureId,
  buildRequest: (uri: string) => unknown,
  options: {
    readonly signal?: AbortSignal | undefined
    readonly documentText?: string | undefined
    readonly timeoutMs?: number | undefined
  } = {},
): Promise<T | undefined> {
  const context = await resolveFeatureContext(sessionId, path, options.signal)
  if (context === undefined) return undefined
  if (!supportsFeature(context.languageId, feature)) return undefined
  const document =
    typeof options.documentText === 'string'
      ? { uri: context.uri, text: options.documentText }
      : undefined
  let result
  try {
    result = await requestLanguageFeature(context.bridge, {
      root: context.root,
      sessionId,
      feature,
      version: 1,
      languageId: context.languageId,
      request: buildRequest(context.uri),
      ...(document === undefined ? {} : { document }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch {
    result = undefined
  }
  if (result === undefined || result.ok !== true) return undefined
  return result.value as T
}

/** 位置类 Feature 请求（definition / declaration / … / hover 共用）。 */
async function positionFeature(
  sessionId: string,
  path: string,
  feature: V2EditorFeatureId,
  line: number,
  character: number,
  signal?: AbortSignal,
  extra: Record<string, unknown> = {},
): Promise<unknown> {
  if (!positionValid(line, character)) return undefined
  return await requestFeatureAt(sessionId, path, feature, (uri) => ({
    uri,
    position: positionOf(line, character),
    ...extra,
  }), signal === undefined ? {} : { signal })
}

/** 位置类 Feature 请求 → Location[]。 */
async function locationsVia(
  sessionId: string,
  path: string,
  feature: V2EditorFeatureId,
  line: number,
  character: number,
  signal?: AbortSignal,
  extra: Record<string, unknown> = {},
): Promise<readonly EditorLanguageLocation[]> {
  const value = await positionFeature(sessionId, path, feature, line, character, signal, extra)
  return locationsOf(value)
}

/** hover DTO → 纯文本；空 / 非法 → undefined。 */
function hoverTextOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const contents = value.contents
  if (typeof contents === 'string') return contents === '' ? undefined : contents
  if (!isRecord(contents) || typeof contents.value !== 'string' || contents.value === '') return undefined
  return contents.value
}

/** v2 CompletionItem → 旧补全项；非法返回 undefined。 */
function completionItemOf(value: unknown): EditorLanguageCompletionItem | undefined {
  if (!isRecord(value) || typeof value.label !== 'string' || value.label === '') return undefined
  const kind = completionKindNumber(value.kind)
  const textEdit = textEditOf(value.textEdit)
  const additionalTextEdits = textEditsOf(value.additionalTextEdits)
  const insertTextFormat =
    value.insertTextFormat === 'snippet' || value.insertTextFormat === 'plainText'
      ? value.insertTextFormat
      : undefined
  return {
    label: value.label,
    ...(typeof value.insertText === 'string' && value.insertText !== '' ? { insertText: value.insertText } : {}),
    ...(insertTextFormat === undefined ? {} : { insertTextFormat }),
    ...(typeof value.detail === 'string' && value.detail !== '' ? { detail: value.detail } : {}),
    ...(kind === undefined ? {} : { kind }),
    ...(textEdit === undefined ? {} : { textEdit }),
    ...(additionalTextEdits.length === 0 ? {} : { additionalTextEdits }),
    ...(typeof value.filterText === 'string' && value.filterText !== ''
      ? { filterText: value.filterText }
      : {}),
    ...(typeof value.sortText === 'string' && value.sortText !== '' ? { sortText: value.sortText } : {}),
  }
}

/** v2 CompletionList → 旧补全项列表（坏 item 丢弃；列表形状非法 → []）。 */
function completionItemsOf(value: unknown): readonly EditorLanguageCompletionItem[] {
  const rawItems = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.items)
      ? value.items
      : undefined
  if (rawItems === undefined) return []
  const items: EditorLanguageCompletionItem[] = []
  for (const raw of rawItems) {
    const item = completionItemOf(raw)
    if (item !== undefined) items.push(item)
  }
  return items
}

/** 从 v2 DocumentSymbol[]（可嵌套 children）平铺成旧大纲符号列表。 */
function flattenDocumentSymbols(
  value: unknown,
  depth: number,
  out: EditorLanguageSymbol[],
): void {
  if (!Array.isArray(value)) return
  for (const raw of value) {
    if (!isRecord(raw)) continue
    if (typeof raw.name !== 'string' || raw.name === '') continue
    const range = isV2Range(raw.range) ? raw.range : undefined
    const selection = isV2Range(raw.selectionRange) ? raw.selectionRange : undefined
    const start = selection?.start ?? range?.start
    if (start === undefined) continue
    if (!positionValid(start.line, start.character)) continue
    out.push({
      name: raw.name,
      kind: symbolKindNumber(raw.kind),
      line: start.line,
      character: start.character,
      depth,
    })
    if (Array.isArray(raw.children)) flattenDocumentSymbols(raw.children, depth + 1, out)
  }
}

/** 旧大纲符号列表（v2 documentSymbols 请求）。 */
async function documentSymbolsVia(
  sessionId: string,
  path: string,
): Promise<readonly EditorLanguageSymbol[]> {
  const value = await requestFeatureAt(sessionId, path, 'documentSymbols', (uri) => ({ uri }))
  if (value === undefined) return []
  const out: EditorLanguageSymbol[] = []
  flattenDocumentSymbols(value, 0, out)
  return out
}

/** 一个 v2 WorkspaceSymbol → 旧工作区符号；非法返回 undefined。 */
function workspaceSymbolOf(value: unknown):
  | {
      readonly name: string
      readonly container?: string
      readonly kind: number
      readonly uri: string
      readonly path?: string
      readonly line: number
      readonly character: number
    }
  | undefined {
  if (!isRecord(value) || typeof value.name !== 'string' || value.name === '') return undefined
  const location = value.location
  if (!isRecord(location) || typeof location.uri !== 'string' || location.uri === '') return undefined
  if (!isV2Range(location.range)) return undefined
  const start = location.range.start
  if (!positionValid(start.line, start.character)) return undefined
  const container =
    typeof value.containerName === 'string' && value.containerName !== '' ? value.containerName : undefined
  return {
    name: value.name,
    ...(container === undefined ? {} : { container }),
    kind: symbolKindNumber(value.kind),
    uri: location.uri,
    ...(isSafeRelativeUri(location.uri) ? { path: location.uri } : {}),
    line: start.line,
    character: start.character,
  }
}

/** v2 WorkspaceEdit → 旧 rename 编辑列表（只支持文本编辑；坏形状返回失败）。 */
function renameWorkspaceEditOf(
  value: unknown,
): { readonly ok: true; readonly value: EditorLanguageWorkspaceEdit } | { readonly ok: false; readonly message: string } {
  if (value === null || value === undefined) return { ok: true, value: { changes: [] } }
  if (!isRecord(value) || !Array.isArray(value.changes)) {
    return { ok: false, message: 'the language service returned a malformed rename edit' }
  }
  if (Array.isArray(value.resourceOperations) && value.resourceOperations.length > 0) {
    return {
      ok: false,
      message: 'rename requires unsupported file operations (only text edits are supported)',
    }
  }
  const byPath = new Map<string, EditorLanguageTextEdit[]>()
  for (const change of value.changes) {
    if (!isRecord(change) || typeof change.uri !== 'string' || change.uri === '') {
      return { ok: false, message: 'the rename edit is missing a document URI' }
    }
    const uri = change.uri
    if (!isSafeRelativeUri(uri)) {
      return {
        ok: false,
        message: `rename would edit "${uri}" outside the workspace root; refusing a partial rename`,
      }
    }
    if (!Array.isArray(change.edits)) {
      return { ok: false, message: `rename returned malformed edits for "${uri}"` }
    }
    const edits: EditorLanguageTextEdit[] = []
    for (const rawEdit of change.edits) {
      const edit = textEditOf(rawEdit)
      if (edit === undefined) {
        return { ok: false, message: `rename returned an invalid text edit for "${uri}"` }
      }
      edits.push(edit)
    }
    if (edits.length === 0) continue
    const existing = byPath.get(uri)
    if (existing === undefined) byPath.set(uri, edits)
    else existing.push(...edits)
  }
  return {
    ok: true,
    value: {
      changes: [...byPath.entries()].map(([uri, edits]) => ({ path: uri, edits })),
    },
  }
}

/** provider 能力矩阵 → 状态里的字符串键能力表（全 20 个 v2 Feature）。 */
function statusCapabilitiesOf(summary: V2LanguageCapabilitySummary | undefined): Readonly<Record<string, boolean>> {
  if (summary === undefined) return NO_FEATURE_CAPABILITIES
  const capabilities: Record<string, boolean> = {}
  for (const id of V2_EDITOR_FEATURE_IDS) capabilities[id] = summary.features[id] === true
  return capabilities
}

/** 全 false 的旧 10 位能力（无注册 / 无 provider）。 */
const NO_EDITOR_CAPABILITIES: EditorLanguageCapabilities = Object.freeze({
  navigation: false,
  references: false,
  structure: false,
  diagnostics: false,
  runAnchors: false,
  hover: false,
  completion: false,
  declaration: false,
  typeDefinition: false,
  workspaceSymbols: false,
})

/** 找一门声明了某 Feature 的 v2 语言（workspaceSymbols 省略 languageId 时用）。 */
function firstLanguageWithFeature(
  registry: ReturnType<typeof getEditorLanguageRegistry>,
  feature: V2EditorFeatureId,
): string | undefined {
  for (const descriptor of editorLanguageDescriptorsOf(registry)) {
    if (supportsFeature(descriptor.languageId, feature)) return descriptor.languageId
  }
  return undefined
}

/**
 * `EditorLanguageApi` 的 v2 实现（模块级单例；无状态请求，能力来自 provider 目录）。
 */
export const v2EditorLanguageApi: EditorLanguageApi = {
  async languages(): Promise<readonly EditorLanguageDescriptor[]> {
    await ensureLanguageProviders()
    return editorLanguageDescriptorsOf(getEditorLanguageRegistry())
  },

  async status(sessionId, path): Promise<EditorLanguageStatus> {
    const languageId = documentLanguageIdOf(path)
    if (languageId === undefined) {
      return {
        phase: 'stopped',
        message: 'no language service is registered for this file',
        capabilities: NO_FEATURE_CAPABILITIES,
      }
    }
    const summary = summaryOf(languageId)
    if (summary === undefined || !summary.hasLanguageService) {
      return {
        phase: 'stopped',
        message: `no language service is registered for "${languageId}"`,
        capabilities: NO_FEATURE_CAPABILITIES,
      }
    }
    const bridge = (() => {
      try {
        return v2FeatureBridgeForSession(sessionId)
      } catch {
        return undefined
      }
    })()
    if (bridge === undefined) {
      return {
        phase: 'failed',
        message: 'The editor language bridge is not available',
        capabilities: NO_FEATURE_CAPABILITIES,
      }
    }
    return {
      phase: 'ready',
      capabilities: statusCapabilitiesOf(summary),
    }
  },

  close(sessionId, path): void {
    // 工作区文件的 v2 请求每次携带 overlay，无持久会话；只读文档页签（file-external /
    // jdt）关闭时释放宿主侧外部文档的 didOpen 状态（幂等，失败静默）。
    if (typeof sessionId !== 'string' || sessionId === '' || typeof path !== 'string' || path === '') return
    if (documentProviderForUri(path) === undefined) return
    void (async () => {
      const root = await rootForDocumentRequest(sessionId)
      if (root === undefined) return
      await postLanguageDocument({ action: 'close', root, sessionId, uri: path })
    })().catch(() => undefined)
  },

  definition(sessionId, path, line, character, signal) {
    return locationsVia(sessionId, path, 'definition', line, character, signal)
  },

  references(sessionId, path, line, character, signal) {
    return locationsVia(sessionId, path, 'references', line, character, signal, {
      context: { includeDeclaration: true },
    })
  },

  declaration(sessionId, path, line, character, signal) {
    return locationsVia(sessionId, path, 'declaration', line, character, signal)
  },

  typeDefinition(sessionId, path, line, character, signal) {
    return locationsVia(sessionId, path, 'typeDefinition', line, character, signal)
  },

  implementation(sessionId, path, line, character, signal) {
    return locationsVia(sessionId, path, 'implementation', line, character, signal)
  },

  async hover(sessionId, path, line, character, signal) {
    const value = await positionFeature(sessionId, path, 'hover', line, character, signal)
    return hoverTextOf(value)
  },

  async completion(sessionId, path, line, character, signal, text) {
    if (!positionValid(line, character)) return []
    const value = await requestFeatureAt(sessionId, path, 'completion', (uri) => ({
      uri,
      position: positionOf(line, character),
    }), {
      ...(signal === undefined ? {} : { signal }),
      ...(typeof text === 'string' ? { documentText: text } : {}),
    })
    return completionItemsOf(value)
  },

  async rename(sessionId, path, line, character, newName, text, signal): Promise<EditorLanguageRenameOutcome> {
    if (typeof newName !== 'string' || newName.trim() === '') {
      return { ok: false, message: 'the new symbol name must not be empty' }
    }
    if (!positionValid(line, character)) {
      return { ok: false, message: 'invalid rename position' }
    }
    const context = await resolveFeatureContext(sessionId, path, signal)
    if (context === undefined) {
      return { ok: false, message: `rename is not available for "${path}"` }
    }
    const summary = summaryOf(context.languageId)
    if (summary === undefined || !summary.hasLanguageService) {
      return { ok: false, message: `no language service is registered for "${path}"` }
    }
    if (!summary.features.rename) {
      return { ok: false, message: `rename is not supported for "${context.languageId}"` }
    }
    if (signal?.aborted === true) {
      return { ok: false, message: 'rename was cancelled' }
    }
    const document = typeof text === 'string' ? { uri: context.uri, text } : undefined
    let result
    try {
      result = await requestLanguageFeature(context.bridge, {
        root: context.root,
        sessionId,
        feature: 'rename',
        version: 1,
        languageId: context.languageId,
        request: {
          uri: context.uri,
          position: positionOf(line, character),
          newName,
        },
        ...(document === undefined ? {} : { document }),
        ...(signal === undefined ? {} : { signal }),
      })
    } catch {
      result = undefined
    }
    if (result === undefined) return { ok: false, message: 'rename request failed' }
    if (result.ok !== true) return { ok: false, message: result.failure.message }
    return renameWorkspaceEditOf(result.value)
  },

  documentSymbols(sessionId, path) {
    return documentSymbolsVia(sessionId, path)
  },

  async workspaceSymbols(sessionId, query, limit, signal, languageId): Promise<EditorLanguageWorkspaceSymbols> {
    const fail = (reason: string): EditorLanguageWorkspaceSymbols => ({
      symbols: [],
      supported: false,
      reason,
    })
    if (typeof sessionId !== 'string' || sessionId === '') return fail('The client is not connected to the host yet')
    if (signal?.aborted === true) return fail('workspace symbol query was cancelled')
    const registry = getEditorLanguageRegistry()
    const target =
      typeof languageId === 'string' && languageId !== ''
        ? languageId
        : firstLanguageWithFeature(registry, 'workspaceSymbols')
    if (target === undefined) return fail('no language service provides workspace symbols')
    const summary = summaryOf(target)
    if (summary === undefined || !summary.hasLanguageService || !summary.features.workspaceSymbols) {
      return fail(`no language service provides workspace symbols for "${target}"`)
    }
    let bridge
    try {
      bridge = v2FeatureBridgeForSession(sessionId)
    } catch {
      bridge = undefined
    }
    if (bridge === undefined) return fail('The editor language bridge is not available')
    let root: string | undefined
    try {
      root = cachedWorkspaceRoot(sessionId) ?? (await workspaceRootOf(sessionId))
    } catch {
      root = undefined
    }
    if (root === undefined) return fail('workspace root is not available')
    let result
    try {
      result = await requestLanguageFeature(bridge, {
        root,
        sessionId,
        feature: 'workspaceSymbols',
        version: 1,
        languageId: target,
        request: { query: typeof query === 'string' ? query : '' },
        ...(signal === undefined ? {} : { signal }),
      })
    } catch {
      result = undefined
    }
    if (result === undefined) return fail('workspace symbol request failed')
    if (result.ok !== true) return fail(result.failure.message)
    if (!Array.isArray(result.value)) return fail('invalid workspace symbol response')
    const symbols = []
    for (const raw of result.value) {
      const symbol = workspaceSymbolOf(raw)
      if (symbol !== undefined) symbols.push(symbol)
    }
    const max = typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 ? Math.trunc(limit) : undefined
    const truncated = max !== undefined && symbols.length > max
    const visible = truncated && max !== undefined ? symbols.slice(0, max) : symbols
    return {
      symbols: visible,
      ...(truncated ? { truncated: true } : {}),
      supported: true,
    }
  },

  async documentContent(sessionId, uri): Promise<EditorLanguageDocumentContent> {
    if (typeof uri !== 'string' || uri === '') {
      return {
        ok: false,
        failure: { code: 'unavailable', message: 'a document URI is required to read a source document' },
      }
    }
    const root = await rootForDocumentRequest(sessionId)
    if (root === undefined) {
      return {
        ok: false,
        failure: { code: 'unavailable', message: 'the workspace root is not available for this session' },
      }
    }
    const languageId = documentLanguageIdOf(uri)
    const payload = await postLanguageDocument({
      action: 'content',
      root,
      sessionId,
      uri,
      ...(languageId === undefined ? {} : { languageId }),
    })
    if (payload === undefined) {
      return {
        ok: false,
        failure: {
          code: 'unavailable',
          message: 'the language document endpoint is not available in this host',
        },
      }
    }
    if (!isRecord(payload) || payload.ok !== true) {
      return documentFailureOf(payload, 'the host could not read this source document')
    }
    const value = sourceDocumentOf(payload.value, uri)
    if (value === undefined) {
      return {
        ok: false,
        failure: { code: 'unavailable', message: 'the language document endpoint returned an invalid response' },
      }
    }
    return { ok: true, value }
  },

  async documentLocation(
    sessionId: string,
    uri: string,
    line: number,
    character: number,
    kind: EditorLanguageDocumentLocationKind,
    signal?: AbortSignal,
  ): Promise<EditorLanguageDocumentLocation | undefined> {
    if (!positionValid(line, character) || typeof uri !== 'string' || uri === '') return undefined
    if (kind !== 'definition' && kind !== 'declaration' && kind !== 'references' && kind !== 'hover') {
      return undefined
    }
    const root = await rootForDocumentRequest(sessionId)
    if (root === undefined) return undefined
    const languageId = documentLanguageIdOf(uri)
    const payload = await postLanguageDocument(
      {
        action: 'location',
        root,
        sessionId,
        uri,
        line,
        character,
        kind,
        ...(languageId === undefined ? {} : { languageId }),
      },
      signal,
    )
    if (!isRecord(payload) || payload.ok !== true || !isRecord(payload.value)) return undefined
    const value = payload.value
    if (value.kind === 'hover') {
      return {
        kind: 'hover',
        ...(typeof value.text === 'string' && value.text !== '' ? { text: value.text } : {}),
      }
    }
    if (kind === 'hover' || !Array.isArray(value.locations)) return undefined
    return { kind, locations: locationsOf(value.locations) }
  },
}
