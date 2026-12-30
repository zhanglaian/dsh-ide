/**
 * Language Platform v2 —— 编辑器通用消费层（W3）。
 *
 * 这一层不 import `dsh-ide-languages` 的运行时（两个客户端 bundle 互相独立）：
 * - 与宿主 `/devtools-languages/*` 路由通信的纯 JSON 桥；
 * - `formatting` / `codeActions` / `diagnostics` Feature 请求与 DTO 归一；
 * - TextEdit → CodeMirror change 的纯映射（多编辑按偏移逆序应用、越界/重叠拒绝）；
 * - 通用触发入口：`Alt+Shift+F` 格式化、`Mod+.` 代码动作菜单。
 *
 * ## 失败降级
 *
 * 没有桥、没有 provider、请求失败、超时、返回形状不合法：全部返回 `undefined`
 * （或 `unavailable`），**不抛**、不改变编辑器内容；调用方只是没有动作发生。
 * 代码动作的 edit 若只涉及当前文档，直接在当前 `EditorView` 上 dispatch（保留
 * 撤销栈与未保存状态）；跨文件 / 资源操作通过宿主 `applyWorkspaceEdit` 事务应用，
 * 成功后按预览回填已挂载的编辑器缓冲区。
 * 带 command 的动作通过注入的 `executeCommand` 执行（`arguments` 原样传入）；
 * edit + command 先应用 edit（失败则不执行 command），命令失败时提示（可选回滚）。
 *
 * ## 键位为什么不在 keymap 注册表里
 *
 * 注册表命令的 `labelKey` 必须是 8 套 locale 字典里存在的键，而 W3 的文件所有权
 * 不含文案文件。这里使用一个独立的 CodeMirror keymap 扩展，键位不与 IDEA 模板
 * 的默认键重叠（`Alt+Shift+F` / `Mod+.`），不改动既有键位注册表的任何一行。
 * 后续接设置页时可把这两条迁移进注册表并补文案键。
 */
import type { Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import type { EditorView } from '@codemirror/view'
import { editorBuffersOf } from './editor-buffers.js'
import { showEditorNotice } from './notice.js'

// ─────────────────────────── 线上路由（与宿主保持一致） ───────────────────────────

/** 通用 Feature 请求路由。 */
export const LANGUAGE_FEATURE_ROUTE = '/devtools-languages/feature'

/** WorkspaceEdit 预览 / 应用 / 回滚路由。 */
export const LANGUAGE_WORKSPACE_EDIT_ROUTE = '/devtools-languages/workspace-edit'

/** 语言服务命令路由（与宿主 `host/remote.ts` 一致）。 */
export const LANGUAGE_EXECUTE_COMMAND_ROUTE = '/devtools-languages/execute-command'

/** provider 扩展操作路由（与宿主 `host/remote.ts` 一致）。 */
export const LANGUAGE_SERVER_OPERATION_ROUTE = '/devtools-languages/server-operation'

/** 客户端默认请求超时（毫秒）；调用方可传更短 / 更长的 `timeoutMs`。 */
export const DEFAULT_LANGUAGE_FEATURE_TIMEOUT_MS = 10_000

/** 与宿主一致的最大超时。 */
export const MAX_LANGUAGE_FEATURE_TIMEOUT_MS = 120_000

// ───────────────────────────────── DTO ─────────────────────────────────

/** 0-based 行 / UTF-16 列。 */
export interface V2Position {
  readonly line: number
  readonly character: number
}

/** 半开区间。 */
export interface V2Range {
  readonly start: V2Position
  readonly end: V2Position
}

/** 一次文本替换。 */
export interface V2TextEdit {
  readonly range: V2Range
  readonly newText: string
}

/** 随 Feature 请求发送的编辑器当前文档（未保存 overlay）。uri 会被归一成请求里的 uri。 */
export interface V2FeatureDocument {
  readonly uri: string
  readonly text: string
  readonly version?: number
}

/** 一个文件上的文本编辑组。 */
export interface V2WorkspaceTextEdit {
  readonly uri: string
  readonly version?: number
  readonly edits: readonly V2TextEdit[]
}

/** 资源操作（创建 / 改名 / 删除 / 移动）。 */
export type V2ResourceOperation =
  | { readonly kind: 'create'; readonly uri: string; readonly overwrite?: boolean }
  | { readonly kind: 'rename'; readonly oldUri: string; readonly newUri: string; readonly overwrite?: boolean }
  | { readonly kind: 'delete'; readonly uri: string; readonly recursive?: boolean }
  | { readonly kind: 'move'; readonly oldUri: string; readonly newUri: string; readonly overwrite?: boolean }

/** WorkspaceEdit v2。 */
export interface V2WorkspaceEdit {
  readonly changes: readonly V2WorkspaceTextEdit[]
  readonly resourceOperations?: readonly V2ResourceOperation[]
}

/** 与 shared `ProviderDiagnostic` 同形的结构类型。 */
export interface V2Diagnostic {
  readonly providerId?: string
  readonly uri: string
  readonly range: V2Range
  readonly severity: 'error' | 'warning' | 'information' | 'hint'
  readonly code?: string | number
  readonly source?: string
  readonly message: string
  readonly tags?: readonly ('unnecessary' | 'deprecated')[]
}

/** 客户端命令（宿主命令执行器暂未接入；只做展示 / 归一）。 */
export interface V2Command {
  readonly title: string
  readonly command: string
  readonly arguments?: readonly unknown[]
}

/** 与 shared `CodeAction` 同形的结构类型。 */
export interface V2CodeAction {
  readonly title: string
  readonly kind?: string
  readonly diagnostics?: readonly V2Diagnostic[]
  readonly isPreferred?: boolean
  readonly edit?: V2WorkspaceEdit
  readonly command?: V2Command
  readonly providerId?: string
}

/** 格式化选项（与 shared `FormattingOptions` 同形）。 */
export interface V2FormattingOptions {
  readonly tabSize: number
  readonly insertSpaces: boolean
  readonly trimTrailingWhitespace?: boolean
  readonly insertFinalNewline?: boolean
  readonly trimFinalNewlines?: boolean
}

/** 统一 provider 失败形状（去掉了不可序列化的 cause）。 */
export interface V2ProviderFailure {
  readonly providerId?: string
  readonly domain?: string
  readonly code: string
  readonly message: string
  readonly logTail?: string
}

/** 宿主返回的 FeatureResult（结构类型；成功时 `value` 由 feature 决定）。 */
export type V2FeatureResult =
  | {
      readonly ok: true
      readonly feature: string
      readonly strategy?: string
      readonly providers?: readonly string[]
      readonly value: unknown
      readonly byProvider?: readonly { readonly providerId: string; readonly value: unknown }[]
    }
  | { readonly ok: false; readonly feature?: string; readonly failure: V2ProviderFailure }

/** 一条 WorkspaceEdit 问题。 */
export interface V2WorkspaceEditIssue {
  readonly code: string
  readonly message: string
  readonly uri?: string
}

/** 预览里的一个文件变化。 */
export interface V2WorkspaceEditPreviewFile {
  readonly uri: string
  readonly kind: 'modify' | 'create' | 'delete' | 'rename' | 'move'
  readonly before?: string
  readonly after?: string
  readonly from?: string
  readonly to?: string
}

/** WorkspaceEdit 预览结果。 */
export interface V2WorkspaceEditPreview {
  readonly ok: boolean
  readonly issues: readonly V2WorkspaceEditIssue[]
  readonly files: readonly V2WorkspaceEditPreviewFile[]
  readonly affected: readonly string[]
}

/** 应用结果：成功带 token 与预览；失败带问题列表 / 是否已回滚。 */
export type V2WorkspaceEditApplyResult =
  | { readonly ok: true; readonly token: string; readonly preview: V2WorkspaceEditPreview }
  | { readonly ok: false; readonly issues: readonly V2WorkspaceEditIssue[]; readonly rolledBack?: boolean }

/** 回滚结果。 */
export interface V2WorkspaceEditRevertResult {
  readonly ok: boolean
  readonly issues: readonly V2WorkspaceEditIssue[]
}

/** `workspace/executeCommand` 请求参数。 */
export interface V2ExecuteCommandParams {
  readonly root: string
  readonly sessionId?: string
  readonly languageId: string
  /** 发出该命令的 provider（来自 CodeAction.providerId）。 */
  readonly providerId: string
  readonly command: string
  readonly args?: readonly unknown[]
}

/** 命令执行结果：服务端原始返回值 + 期间经 `workspace/applyEdit` 应用的预览。 */
export type V2ExecuteCommandResult =
  | { readonly ok: true; readonly value?: unknown; readonly appliedEdits?: readonly V2WorkspaceEditPreview[] }
  | { readonly ok: false; readonly failure: { readonly code?: string; readonly message: string } }

/** provider 声明的扩展操作请求参数。 */
export interface V2ServerOperationParams {
  readonly root: string
  readonly sessionId?: string
  readonly languageId: string
  readonly providerId: string
  readonly operation: string
  readonly input?: Readonly<Record<string, unknown>>
}

/** provider 扩展操作结果（失败带可读原因）。 */
export type V2ServerOperationResult =
  | { readonly ok: true; readonly value?: unknown }
  | { readonly ok: false; readonly failure: { readonly code?: string; readonly message: string } }

// ─────────────────────────────── 请求 / 桥 ───────────────────────────────

/** 通用 Feature 请求参数（root 为工作区绝对路径）。 */
export interface V2FeatureRequestParams {
  readonly root: string
  readonly sessionId?: string
  readonly feature: string
  readonly version?: number
  readonly languageId: string
  readonly request: unknown
  readonly document?: V2FeatureDocument
  readonly timeoutMs?: number
  /** 取消信号（只用于传输层；不进入 JSON 请求体）。 */
  readonly signal?: AbortSignal
}

/** WorkspaceEdit 预览 / 应用参数。 */
export interface V2WorkspaceEditParams {
  readonly root: string
  readonly sessionId?: string
  readonly edit: V2WorkspaceEdit
}

/** WorkspaceEdit 回滚参数。 */
export interface V2WorkspaceEditRevertParams {
  readonly root: string
  readonly sessionId?: string
  readonly token: string
}

/**
 * 编辑器消费层依赖的唯一传输面。任何实现（HTTP / 测试替身 / 未来 Typert）都可。
 * 失败时返回 `undefined`；业务失败放在返回值里（不抛）。
 */
export interface LanguageFeatureBridge {
  requestFeature(params: V2FeatureRequestParams): Promise<V2FeatureResult | undefined>
  previewWorkspaceEdit?(params: V2WorkspaceEditParams): Promise<V2WorkspaceEditPreview | undefined>
  applyWorkspaceEdit?(params: V2WorkspaceEditParams): Promise<V2WorkspaceEditApplyResult | undefined>
  revertWorkspaceEdit?(params: V2WorkspaceEditRevertParams): Promise<V2WorkspaceEditRevertResult | undefined>
  executeCommand?(params: V2ExecuteCommandParams): Promise<V2ExecuteCommandResult | undefined>
  serverOperation?(params: V2ServerOperationParams): Promise<V2ServerOperationResult | undefined>
}

/** 同源 `fetch` 的最小响应面（测试可注入）。 */
export interface V2HttpResponseLike {
  readonly ok: boolean
  json(): Promise<unknown>
}

/** 可注入的 fetch 形状。 */
export type V2FetchLike = (url: string, init?: RequestInit) => Promise<V2HttpResponseLike>

/** HTTP 桥选项。 */
export interface HttpLanguageFeatureBridgeOptions {
  /** 默认使用全局 `fetch`；测试可注入替身。 */
  readonly fetchImpl?: V2FetchLike
  /** 同源路径前缀（默认空串 = 当前 origin）。 */
  readonly baseUrl?: string
  /** 额外请求头（一般不需要）。 */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * 同源 HTTP 桥：把每个请求 POST 到 `/devtools-languages/*`，Body / 响应都是
 * JSON。网络失败、非 2xx、响应 JSON 解析失败一律安静返回 `undefined`。
 */
export function createHttpLanguageFeatureBridge(
  options: HttpLanguageFeatureBridgeOptions = {},
): LanguageFeatureBridge {
  const base = (options.baseUrl ?? '').replace(/\/+$/u, '')
  const fetchImpl: V2FetchLike =
    options.fetchImpl ??
    ((url, init) =>
      (globalThis.fetch as unknown as (input: string, init?: RequestInit) => Promise<V2HttpResponseLike>)(url, init))
  const post = async <T>(path: string, body: unknown, signal?: AbortSignal): Promise<T | undefined> => {
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        ...(signal === undefined ? {} : { signal }),
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(options.headers ?? {}),
        },
        body: JSON.stringify(body),
      })
      if (response.ok !== true) return undefined
      return (await response.json()) as T
    } catch {
      return undefined
    }
  }
  return {
    async requestFeature(params) {
      const body: Record<string, unknown> = {
        root: params.root,
        feature: params.feature,
        languageId: params.languageId,
        request: params.request,
      }
      if (params.sessionId !== undefined) body.sessionId = params.sessionId
      if (params.version !== undefined) body.version = params.version
      if (params.document !== undefined) body.document = params.document
      if (params.timeoutMs !== undefined) body.timeoutMs = params.timeoutMs
      return await post<V2FeatureResult>(LANGUAGE_FEATURE_ROUTE, body, params.signal)
    },
    async previewWorkspaceEdit(params) {
      return await post<V2WorkspaceEditPreview>(LANGUAGE_WORKSPACE_EDIT_ROUTE, {
        action: 'preview',
        root: params.root,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        edit: params.edit,
      })
    },
    async applyWorkspaceEdit(params) {
      return await post<V2WorkspaceEditApplyResult>(LANGUAGE_WORKSPACE_EDIT_ROUTE, {
        action: 'apply',
        root: params.root,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        edit: params.edit,
      })
    },
    async revertWorkspaceEdit(params) {
      return await post<V2WorkspaceEditRevertResult>(LANGUAGE_WORKSPACE_EDIT_ROUTE, {
        action: 'revert',
        root: params.root,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        token: params.token,
      })
    },
    async executeCommand(params) {
      return await post<V2ExecuteCommandResult>(LANGUAGE_EXECUTE_COMMAND_ROUTE, {
        root: params.root,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        languageId: params.languageId,
        providerId: params.providerId,
        command: params.command,
        arguments: [...(params.args ?? [])],
      })
    },
    async serverOperation(params) {
      return await post<V2ServerOperationResult>(LANGUAGE_SERVER_OPERATION_ROUTE, {
        root: params.root,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        languageId: params.languageId,
        providerId: params.providerId,
        operation: params.operation,
        ...(params.input === undefined ? {} : { input: params.input }),
      })
    },
  }
}

// ─────────────────────────────── 全局桥安装点 ───────────────────────────────

let installedBridge: LanguageFeatureBridge | undefined

/**
 * 安装全局桥（files 客户端 apply 调一次）；返回卸载函数（只清自己那一份）。
 */
export function installV2FeatureBridge(bridge: LanguageFeatureBridge | undefined): () => void {
  installedBridge = bridge
  return () => {
    if (installedBridge === bridge) installedBridge = undefined
  }
}

/** 直接清空全局桥（插件卸载兜底）。 */
export function uninstallV2FeatureBridge(): void {
  installedBridge = undefined
}

/** 当前安装的全局桥（未安装时 undefined）。 */
export function currentV2FeatureBridge(): LanguageFeatureBridge | undefined {
  return installedBridge
}

/** 把桥包装成某个会话的作用域（host 用它挑允许的工作区根）。 */
export function scopeBridgeToSession(
  bridge: LanguageFeatureBridge,
  sessionId: string,
): LanguageFeatureBridge {
  return {
    async requestFeature(params) {
      return await bridge.requestFeature({ ...params, sessionId })
    },
    ...(bridge.previewWorkspaceEdit === undefined
      ? {}
      : {
          async previewWorkspaceEdit(params: V2WorkspaceEditParams) {
            return await bridge.previewWorkspaceEdit?.({ ...params, sessionId })
          },
        }),
    ...(bridge.applyWorkspaceEdit === undefined
      ? {}
      : {
          async applyWorkspaceEdit(params: V2WorkspaceEditParams) {
            return await bridge.applyWorkspaceEdit?.({ ...params, sessionId })
          },
        }),
    ...(bridge.revertWorkspaceEdit === undefined
      ? {}
      : {
          async revertWorkspaceEdit(params: V2WorkspaceEditRevertParams) {
            return await bridge.revertWorkspaceEdit?.({ ...params, sessionId })
          },
        }),
    ...(bridge.executeCommand === undefined
      ? {}
      : {
          async executeCommand(params: V2ExecuteCommandParams) {
            return await bridge.executeCommand?.({ ...params, sessionId })
          },
        }),
    ...(bridge.serverOperation === undefined
      ? {}
      : {
          async serverOperation(params: V2ServerOperationParams) {
            return await bridge.serverOperation?.({ ...params, sessionId })
          },
        }),
  }
}

/**
 * 取绑定到当前会话的全局桥；未安装 / 没有会话时 undefined。
 *
 * CodeEditor 每次触发动作时现取（桥在插件晚加载后自动可用）。
 */
export function v2FeatureBridgeForSession(sessionId: string | undefined): LanguageFeatureBridge | undefined {
  if (installedBridge === undefined || sessionId === undefined || sessionId === '') return undefined
  return scopeBridgeToSession(installedBridge, sessionId)
}

// ─────────────────────────────── 纯校验 / 归一 ───────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 数值是否有限。 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 是否合法 Position。 */
export function isV2Position(value: unknown): value is V2Position {
  return isRecord(value) && isFiniteNumber(value.line) && isFiniteNumber(value.character) && value.line >= 0 && value.character >= 0
}

/** 是否合法 Range（start <= end）。 */
export function isV2Range(value: unknown): value is V2Range {
  if (!isRecord(value) || !isV2Position(value.start) || !isV2Position(value.end)) return false
  const start = value.start
  const end = value.end
  return start.line < end.line || (start.line === end.line && start.character <= end.character)
}

/** 是否合法 TextEdit。 */
export function isV2TextEdit(value: unknown): value is V2TextEdit {
  return isRecord(value) && isV2Range(value.range) && typeof value.newText === 'string'
}

/** 是否合法 WorkspaceTextEdit。 */
function isV2WorkspaceTextEdit(value: unknown): value is V2WorkspaceTextEdit {
  if (!isRecord(value) || typeof value.uri !== 'string' || !Array.isArray(value.edits)) return false
  if (value.version !== undefined && !isFiniteNumber(value.version)) return false
  return value.edits.every(isV2TextEdit)
}

/** 是否合法 WorkspaceEdit（结构级；URI 安全性由调用方再校验）。 */
export function isV2WorkspaceEdit(value: unknown): value is V2WorkspaceEdit {
  if (!isRecord(value) || !Array.isArray(value.changes)) return false
  if (!value.changes.every(isV2WorkspaceTextEdit)) return false
  if (value.resourceOperations !== undefined && !Array.isArray(value.resourceOperations)) return false
  return true
}

/** 是否合法诊断（客户端展示所需字段）。 */
export function isV2Diagnostic(value: unknown): value is V2Diagnostic {
  if (!isRecord(value) || typeof value.uri !== 'string' || !isV2Range(value.range) || typeof value.message !== 'string') return false
  return (
    value.severity === 'error' ||
    value.severity === 'warning' ||
    value.severity === 'information' ||
    value.severity === 'hint'
  )
}

/**
 * 工作区相对 URI 是否安全（非空、无 scheme、无反斜杠、无空段 / `.` / `..`）。
 * 与 shared `workspaceUriProblem` 同口径，但这里是浏览器侧的结构校验。
 */
export function isSafeRelativeUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.trim() === '') return false
  if (uri.startsWith('/') || uri.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(uri)) return false
  if (uri.includes('\\')) return false
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(uri)) return false
  const segments = uri.split('/')
  return !segments.some((segment) => segment === '' || segment === '.' || segment === '..')
}

function normalizeSlashes(value: string): string {
  return value.replaceAll('\\', '/')
}

function isAbsolutePathLike(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:\//u.test(value)
}

/**
 * 把文件名 / 路径转成工作区相对 URI。
 *
 * - 相对路径：去掉开头的 `./` 后按 URI 规则校验；
 * - 绝对路径：必须位于 `root` 下，返回相对部分；根外 / 根本身返回 undefined；
 * - 反斜杠统一成 `/` 后再判断。
 */
export function workspaceRelativeUri(root: string, file: string): string | undefined {
  if (typeof root !== 'string' || typeof file !== 'string') return undefined
  const normalizedRoot = normalizeSlashes(root.trim()).replace(/\/+$/u, '')
  const normalizedFile = normalizeSlashes(file.trim())
  if (normalizedFile === '') return undefined
  let relativePart: string
  if (isAbsolutePathLike(normalizedFile)) {
    if (normalizedRoot === '') return undefined
    const prefix = `${normalizedRoot}/`
    if (normalizedFile === normalizedRoot) return undefined
    if (!normalizedFile.startsWith(prefix)) return undefined
    relativePart = normalizedFile.slice(prefix.length)
  } else {
    relativePart = normalizedFile.replace(/^(?:\.\/)+/u, '')
  }
  return isSafeRelativeUri(relativePart) ? relativePart : undefined
}

/** 把某次请求的 uri / 文件名解析成安全的工作区相对 URI。 */
export function resolveRequestUri(root: string, uri: string | undefined, fileName: string | undefined): string | undefined {
  if (uri !== undefined) return workspaceRelativeUri(root, uri)
  if (fileName !== undefined) return workspaceRelativeUri(root, fileName)
  return undefined
}

/** 归一时长（非法 / 缺省用默认值；上限与宿主一致）。 */
export function normalizeTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return DEFAULT_LANGUAGE_FEATURE_TIMEOUT_MS
  return Math.min(Math.floor(value), MAX_LANGUAGE_FEATURE_TIMEOUT_MS)
}

/** 在 promise 与定时器之间取先到者；超时返回 undefined（不抛）。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolvePromise, rejectPromise) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolvePromise(undefined)
    }, timeoutMs)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectPromise(error)
      },
    )
  })
}

/** 取消信号是否已中止（读取函数避免 TS 对同一 readonly 字段的错误收窄）。 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * 发一次 Feature 请求；传输层抛错 / 超时 / 没有桥 → `undefined`，业务失败原样
 * 返回 `{ ok:false, failure }`。
 */
export async function requestLanguageFeature(
  bridge: LanguageFeatureBridge | undefined,
  params: V2FeatureRequestParams,
): Promise<V2FeatureResult | undefined> {
  if (bridge === undefined) return undefined
  if (signalAborted(params.signal)) return undefined
  const timeoutMs = normalizeTimeoutMs(params.timeoutMs)
  try {
    const call = bridge.requestFeature({ ...params, timeoutMs })
    const result = await withTimeout(call, timeoutMs)
    if (signalAborted(params.signal)) return undefined
    return result
  } catch {
    return undefined
  }
}

function normalizeFormattingOptions(options: Partial<V2FormattingOptions> | undefined): V2FormattingOptions {
  const tabSize =
    options?.tabSize !== undefined && Number.isInteger(options.tabSize) && (options.tabSize as number) > 0
      ? (options.tabSize as number)
      : 2
  const insertSpaces = typeof options?.insertSpaces === 'boolean' ? options.insertSpaces : true
  return {
    tabSize,
    insertSpaces,
    ...(typeof options?.trimTrailingWhitespace === 'boolean'
      ? { trimTrailingWhitespace: options.trimTrailingWhitespace }
      : {}),
    ...(typeof options?.insertFinalNewline === 'boolean' ? { insertFinalNewline: options.insertFinalNewline } : {}),
    ...(typeof options?.trimFinalNewlines === 'boolean' ? { trimFinalNewlines: options.trimFinalNewlines } : {}),
  }
}

function normalizeTextEdits(value: unknown): V2TextEdit[] | undefined {
  if (!Array.isArray(value)) return undefined
  const edits: V2TextEdit[] = []
  for (const item of value) {
    if (!isV2TextEdit(item)) return undefined
    edits.push({ range: item.range, newText: item.newText })
  }
  return edits
}

/**
 * 把调用方给的 overlay 归一成线上 document：`uri` 始终等于解析后的请求 uri
 * （宿主校验二者相等）。没有显式 `document` 时返回 undefined（保持旧行为）。
 */
function requestDocumentOf(
  uri: string,
  document: V2FeatureDocument | undefined,
): V2FeatureDocument | undefined {
  if (document !== undefined) {
    if (typeof document.text !== 'string') return undefined
    return {
      uri,
      text: document.text,
      ...(document.version === undefined ? {} : { version: document.version }),
    }
  }
  return undefined
}

// ─────────────────────────────── 格式化 ───────────────────────────────

/**
 * 格式化请求参数。`document` 是当前编辑器文档（含未保存修改）；省略则保持旧行为
 * （服务端按 URI 读文件）。`content` / `text` 只保留兼容，不再隐式充当 overlay。
 */
export interface FormatDocumentParams {
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly content?: string
  readonly text?: string
  readonly document?: V2FeatureDocument
  readonly uri?: string
  readonly sessionId?: string
  readonly options?: Partial<V2FormattingOptions>
  readonly timeoutMs?: number
}

function formatRequestUri(params: { root: string; fileName?: string; uri?: string }): string | undefined {
  return resolveRequestUri(params.root, params.uri, params.fileName)
}

/**
 * 请求 `formatting` Feature：成功返回 TextEdit[]（可能为空数组），没有任何
 * 可用 provider / 失败 / 超时 / 响应形状不合法返回 `undefined`。
 */
export async function formatDocumentViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: FormatDocumentParams,
): Promise<V2TextEdit[] | undefined> {
  if (bridge === undefined) return undefined
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return undefined
  const document = requestDocumentOf(uri, params.document)
  const result = await requestLanguageFeature(bridge, {
    root: params.root,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    feature: 'formatting',
    languageId: params.languageId,
    request: { uri, options: normalizeFormattingOptions(params.options) },
    ...(document === undefined ? {} : { document }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (result === undefined || result.ok !== true) return undefined
  return normalizeTextEdits(result.value)
}

/** 保存时格式化判断的纯函数：设置开启 **且** provider 声明支持 formatting。 */
export interface FormatOnSaveSettings {
  readonly formatOnSave?: boolean | undefined
  readonly formatOnSaveEnabled?: boolean | undefined
  readonly supportsFormatting?: boolean | undefined
  readonly formatting?: boolean | undefined
  readonly supportedFeatures?: readonly string[] | undefined
}

/**
 * 只有在「设置开启」且「provider 声明了 formatting 支持」时才应保存时格式化。
 * 没有设置对象 / 没有任何一方的明确声明 → false（不伪造能力）。
 */
export function shouldFormatOnSave(settings: FormatOnSaveSettings | undefined): boolean {
  if (settings === undefined) return false
  const enabled = settings.formatOnSave === true || settings.formatOnSaveEnabled === true
  const supported =
    settings.supportsFormatting === true ||
    settings.formatting === true ||
    (Array.isArray(settings.supportedFeatures) && settings.supportedFeatures.includes('formatting'))
  return enabled && supported
}

// ─────────────────────────────── 代码动作 / 诊断 ───────────────────────────────

/** 代码动作请求参数。 */
export interface CodeActionsParams {
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly range: V2Range
  readonly uri?: string
  readonly sessionId?: string
  /** 当前编辑器文档（未保存文本）；省略保持旧行为（服务端按 URI 读文件）。 */
  readonly document?: V2FeatureDocument
  readonly diagnostics?: readonly V2Diagnostic[]
  readonly only?: readonly string[]
  readonly triggerKind?: 'invoked' | 'automatic'
  readonly timeoutMs?: number
}

/** 归一后的代码动作条目（可直接展示 / 执行）。 */
export interface V2CodeActionItem {
  readonly title: string
  readonly kind?: string
  readonly preferred: boolean
  readonly isPreferred: boolean
  /** providerId 由内核聚合时盖章（来源展示用）。 */
  readonly providerId?: string
  readonly edit?: V2WorkspaceEdit
  readonly command?: V2Command
  readonly diagnostics?: readonly V2Diagnostic[]
  /** 服务端为 `codeAction/resolve` 保留的不透明数据；解析时原样送回宿主。 */
  readonly data?: unknown
  /** 是否有可应用的 WorkspaceEdit（command-only 动作为 false）。 */
  readonly hasEdit: boolean
}

/** 把一条宿主 CodeAction 归一成可展示条目；标题缺失 / 非对象返回 undefined。 */
export function normalizeCodeAction(value: unknown): V2CodeActionItem | undefined {
  if (!isRecord(value) || typeof value.title !== 'string' || value.title.trim() === '') return undefined
  const isPreferred = value.isPreferred === true
  const edit = isV2WorkspaceEdit(value.edit) ? value.edit : undefined
  let command: V2Command | undefined
  if (isRecord(value.command) && typeof value.command.title === 'string' && typeof value.command.command === 'string') {
    command = {
      title: value.command.title,
      command: value.command.command,
      ...(Array.isArray(value.command.arguments) ? { arguments: value.command.arguments } : {}),
    }
  }
  const diagnostics = Array.isArray(value.diagnostics)
    ? value.diagnostics.filter(isV2Diagnostic)
    : undefined
  return {
    title: value.title,
    ...(typeof value.kind === 'string' ? { kind: value.kind } : {}),
    preferred: isPreferred,
    isPreferred,
    ...(typeof value.providerId === 'string' ? { providerId: value.providerId } : {}),
    ...(edit === undefined ? {} : { edit }),
    ...(command === undefined ? {} : { command }),
    ...(diagnostics === undefined || diagnostics.length === 0 ? {} : { diagnostics }),
    ...(value.data === undefined || value.data === null ? {} : { data: value.data }),
    hasEdit: edit !== undefined,
  }
}

/** 请求 `codeActions` 的结果（失败带可读原因，供重构菜单等显示而不是静默）。 */
export type V2CodeActionsResult =
  | { readonly ok: true; readonly actions: readonly V2CodeActionItem[] }
  | { readonly ok: false; readonly message: string }

/**
 * 请求 `codeActions` Feature 并归一；失败 / 超时 / 响应不合法返回可读失败。
 * 空数组是成功结果（没有可用动作）。
 */
export async function requestCodeActionsViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: CodeActionsParams,
): Promise<V2CodeActionsResult> {
  if (bridge === undefined) return { ok: false, message: 'Language service is not available' }
  if (!isV2Range(params.range)) return { ok: false, message: 'The requested code action range is invalid' }
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return { ok: false, message: 'The current document has no valid workspace URI' }
  const document = requestDocumentOf(uri, params.document)
  const diagnostics = Array.isArray(params.diagnostics) ? params.diagnostics.filter(isV2Diagnostic) : []
  const context: Record<string, unknown> = { diagnostics, triggerKind: params.triggerKind ?? 'invoked' }
  if (Array.isArray(params.only)) context.only = params.only
  const result = await requestLanguageFeature(bridge, {
    root: params.root,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    feature: 'codeActions',
    languageId: params.languageId,
    request: { uri, range: params.range, context },
    ...(document === undefined ? {} : { document }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (result === undefined) {
    return { ok: false, message: 'The language service did not respond in time or the connection failed' }
  }
  if (result.ok !== true) {
    return { ok: false, message: result.failure?.message ?? 'The language server rejected the code action request' }
  }
  if (!Array.isArray(result.value)) {
    return { ok: false, message: 'The language server returned an invalid code action response' }
  }
  const items: V2CodeActionItem[] = []
  for (const raw of result.value) {
    const item = normalizeCodeAction(raw)
    if (item !== undefined) items.push(item)
  }
  return { ok: true, actions: items }
}

/**
 * 请求 `codeActions` Feature，返回归一后的条目列表；失败 / 无 provider /
 * 超时 / 响应不合法返回 `undefined`。空数组是成功结果（没有可用动作）。
 */
export async function codeActionsViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: CodeActionsParams,
): Promise<V2CodeActionItem[] | undefined> {
  const result = await requestCodeActionsViaV2(bridge, params)
  return result.ok ? [...result.actions] : undefined
}

/**
 * 解析一条未解析的代码动作（`codeAction/resolve`）。只把服务端保留的
 * `data` / `title` / `kind` 原样送回宿主；解析失败 / 服务端没有返回动作时给出
 * 可读原因，由调用方显示。
 */
export async function resolveCodeActionViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: CodeActionsParams,
  action: V2CodeActionItem,
): Promise<{ readonly ok: true; readonly action: V2CodeActionItem } | { readonly ok: false; readonly message: string }> {
  if (bridge === undefined) return { ok: false, message: 'Language service is not available' }
  if (!isV2Range(params.range)) return { ok: false, message: 'The requested code action range is invalid' }
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return { ok: false, message: 'The current document has no valid workspace URI' }
  if (action.data === undefined) {
    return { ok: false, message: `The language server did not provide enough data to resolve "${action.title}"` }
  }
  const document = requestDocumentOf(uri, params.document)
  const diagnostics = Array.isArray(params.diagnostics) ? params.diagnostics.filter(isV2Diagnostic) : []
  const wire: Record<string, unknown> = {
    title: action.title,
    ...(action.kind === undefined ? {} : { kind: action.kind }),
    ...(action.isPreferred === undefined ? {} : { isPreferred: action.isPreferred }),
    data: action.data,
  }
  const result = await requestLanguageFeature(bridge, {
    root: params.root,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    feature: 'codeActions',
    languageId: params.languageId,
    request: {
      uri,
      range: params.range,
      context: { diagnostics, triggerKind: params.triggerKind ?? 'invoked' },
      resolve: wire,
    },
    ...(document === undefined ? {} : { document }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (result === undefined) {
    return { ok: false, message: 'The language service did not respond in time or the connection failed' }
  }
  if (result.ok !== true) {
    return { ok: false, message: result.failure?.message ?? 'The language server rejected the resolve request' }
  }
  if (!Array.isArray(result.value)) {
    return { ok: false, message: 'The language server returned an invalid resolved code action' }
  }
  for (const raw of result.value) {
    const item = normalizeCodeAction(raw)
    if (item !== undefined) return { ok: true, action: item }
  }
  return { ok: false, message: `The language server returned no result when resolving "${action.title}"` }
}

/**
 * 经宿主执行语言服务的 `workspace/executeCommand`。
 *
 * 传输失败 / 没有命令端口 / 服务端拒绝都归一成 `{ ok:false, failure }`（可读原因），
 * 不抛异常。命令期间服务端经 `workspace/applyEdit` 应用的预览随 `appliedEdits`
 * 返回，调用方据此刷新已挂载缓冲区。
 */
export async function executeLspCommandViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: V2ExecuteCommandParams,
): Promise<V2ExecuteCommandResult> {
  if (bridge === undefined) {
    return { ok: false, failure: { code: 'unsupported', message: 'Language service is not available' } }
  }
  if (bridge.executeCommand === undefined) {
    return { ok: false, failure: { code: 'unsupported', message: 'This host cannot execute language server commands' } }
  }
  if (typeof params.command !== 'string' || params.command.trim() === '') {
    return { ok: false, failure: { code: 'invalid-request', message: 'The language server command id is empty' } }
  }
  let result: V2ExecuteCommandResult | undefined
  try {
    result = await bridge.executeCommand({ ...params, args: [...(params.args ?? [])] })
  } catch (error) {
    return {
      ok: false,
      failure: { code: 'provider-failed', message: error instanceof Error ? error.message : String(error) },
    }
  }
  if (result === undefined) {
    return {
      ok: false,
      failure: {
        code: 'unavailable',
        message: `The language service did not respond to command "${params.command}"`,
      },
    }
  }
  return result
}

/**
 * 调用 provider 声明的编辑器扩展操作（如需要输入表单的重构准备 / 应用）。
 * 传输失败 / 没有端口 / provider 拒绝都归一成 `{ ok:false, failure }`。
 */
export async function callServerOperationViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: V2ServerOperationParams,
): Promise<V2ServerOperationResult> {
  if (bridge === undefined) {
    return { ok: false, failure: { code: 'unsupported', message: 'Language service is not available' } }
  }
  if (bridge.serverOperation === undefined) {
    return {
      ok: false,
      failure: { code: 'unsupported', message: 'This host cannot run language-specific editor operations' },
    }
  }
  let result: V2ServerOperationResult | undefined
  try {
    result = await bridge.serverOperation(params)
  } catch (error) {
    return {
      ok: false,
      failure: { code: 'provider-failed', message: error instanceof Error ? error.message : String(error) },
    }
  }
  if (result === undefined) {
    return {
      ok: false,
      failure: {
        code: 'unavailable',
        message: `The language service did not respond to operation "${params.operation}"`,
      },
    }
  }
  return result
}

/** 诊断请求参数。 */
export interface DiagnosticsParams {
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly uri?: string
  readonly sessionId?: string
  readonly version?: number
  /** 当前编辑器文档（未保存文本）；省略保持旧行为（服务端按 URI 读文件）。 */
  readonly document?: V2FeatureDocument
  readonly timeoutMs?: number
}

/** 请求 `diagnostics` Feature；失败 / 形状不合法返回 undefined。 */
export async function diagnosticsViaV2(
  bridge: LanguageFeatureBridge | undefined,
  params: DiagnosticsParams,
): Promise<V2Diagnostic[] | undefined> {
  if (bridge === undefined) return undefined
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return undefined
  const document = requestDocumentOf(uri, params.document)
  const result = await requestLanguageFeature(bridge, {
    root: params.root,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    feature: 'diagnostics',
    languageId: params.languageId,
    request: { uri, ...(params.version === undefined ? {} : { version: params.version }) },
    ...(document === undefined ? {} : { document }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (result === undefined || result.ok !== true || !Array.isArray(result.value)) return undefined
  return result.value.filter(isV2Diagnostic)
}

// ───────────────────────────── TextEdit → CodeMirror ─────────────────────────────

/** 已解析成 JS 字符串偏移的一条编辑。 */
export interface V2OffsetEdit {
  readonly from: number
  readonly to: number
  readonly insert: string
}

/** TextEdit 应用结果（失败不抛）。 */
export type V2TextEditsResult =
  | { readonly ok: true; readonly changes: readonly V2OffsetEdit[]; readonly text: string }
  | { readonly ok: false; readonly message: string }

function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function offsetOfPosition(
  text: string,
  starts: readonly number[],
  position: V2Position,
): number | undefined {
  const { line, character } = position
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return undefined
  const start = starts[line]
  if (start === undefined) return undefined
  const next = starts[line + 1]
  let contentEnd = next === undefined ? text.length : next - 1
  if (next !== undefined && contentEnd > start && text.charCodeAt(contentEnd - 1) === 13) contentEnd -= 1
  if (character > contentEnd - start) return undefined
  return start + character
}

/**
 * 把 TextEdit[] 解析成基于当前文本的 CodeMirror change 列表（按偏移升序）。
 *
 * - 位置越界 / 反向区间 / 编辑互相重叠 → `ok:false`（整组拒绝，不应用半截）；
 * - 空编辑数组 → `ok:true, changes:[], text` 原样返回；
 * - 应用文本时按偏移**逆序**替换，避免前面的插入移动后面的坐标。
 */
export function textEditsToChanges(text: string, edits: readonly V2TextEdit[]): V2TextEditsResult {
  if (!Array.isArray(edits)) return { ok: false, message: 'edits must be an array' }
  if (edits.length === 0) return { ok: true, changes: [], text }
  const starts = lineStartsOf(text)
  const resolved: V2OffsetEdit[] = []
  for (const edit of edits) {
    if (!isV2TextEdit(edit)) return { ok: false, message: 'invalid text edit' }
    const from = offsetOfPosition(text, starts, edit.range.start)
    const to = offsetOfPosition(text, starts, edit.range.end)
    if (from === undefined || to === undefined || to < from) {
      return { ok: false, message: 'text edit range is outside the document' }
    }
    resolved.push({ from, to, insert: edit.newText })
  }
  resolved.sort((left, right) => left.from - right.from || left.to - right.to)
  for (let index = 1; index < resolved.length; index += 1) {
    const previous = resolved[index - 1]
    const current = resolved[index]
    if (previous !== undefined && current !== undefined && previous.to > current.from) {
      return { ok: false, message: 'text edits overlap' }
    }
  }
  let next = text
  for (let index = resolved.length - 1; index >= 0; index -= 1) {
    const change = resolved[index]
    if (change === undefined) continue
    next = next.slice(0, change.from) + change.insert + next.slice(change.to)
  }
  return { ok: true, changes: resolved, text: next }
}

/**
 * 纯文本应用别名：把 TextEdit[] 应用到一段LF文本。
 */
export function applyTextEditsToText(text: string, edits: readonly V2TextEdit[]): V2TextEditsResult {
  return textEditsToChanges(text, edits)
}

/** 格式化结果（TextEdit[]）→ CodeMirror changes 的别名入口。 */
export function formatDocumentEditsToChanges(
  text: string,
  edits: readonly V2TextEdit[],
): V2TextEditsResult {
  return textEditsToChanges(text, edits)
}

/**
 * 为一组 TextEdit 生成共享 WorkspaceEdit v2（单文件）。URI 不安全 / 编辑非法
 * 时返回 undefined。
 */
export function workspaceEditForCodeMirror(
  uri: string,
  edits: readonly V2TextEdit[],
  options?: { readonly version?: number },
): V2WorkspaceEdit | undefined {
  if (!isSafeRelativeUri(uri)) return undefined
  if (!Array.isArray(edits) || !edits.every(isV2TextEdit)) return undefined
  const entry: V2WorkspaceTextEdit = {
    uri,
    ...(options?.version === undefined ? {} : { version: options.version }),
    edits: edits.map((edit) => ({ range: edit.range, newText: edit.newText })),
  }
  return { changes: [entry] }
}

/** 把文本偏移解析成 0-based 行列（用于代码动作的 range）。 */
export function offsetToPosition(text: string, offset: number): V2Position {
  const clamped = Math.min(Math.max(0, Number.isFinite(offset) ? Math.trunc(offset) : 0), text.length)
  let line = 0
  let lineStart = 0
  for (let index = 0; index < clamped; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1
      lineStart = index + 1
    }
  }
  return { line, character: clamped - lineStart }
}

/** 文本偏移区间 → LSP Range（有 selection 时用）。 */
export function rangeOfOffsets(text: string, from: number, to: number): V2Range {
  const startOffset = Math.min(from, to)
  const endOffset = Math.max(from, to)
  return { start: offsetToPosition(text, startOffset), end: offsetToPosition(text, endOffset) }
}

/** 当前编辑器选择（主选区）→ LSP Range。 */
export function selectionRangeOf(view: EditorView): V2Range {
  const selection = view.state.selection.main
  return rangeOfOffsets(view.state.doc.toString(), selection.from, selection.to)
}

/** 应用到 EditorView 的结果。 */
export type V2ApplyToViewResult =
  | { readonly ok: true; readonly changes: readonly V2OffsetEdit[] }
  | { readonly ok: false; readonly message: string }

/**
 * 把 WorkspaceEdit 的当前文档文本编辑应用到可见编辑器（dispatch，保留 undo）。
 *
 * - 只接受**单个文档**、**无资源操作**的编辑；
 * - 未传 `uri` 时要求 edit 只有一个 changes 条目；
 * - 位置非法 / 重叠整体拒绝，不 dispatch 半截。
 */
export function applyWorkspaceEditToCodeMirror(
  view: EditorView,
  edit: V2WorkspaceEdit,
  uri?: string,
): V2ApplyToViewResult {
  if (!isV2WorkspaceEdit(edit)) return { ok: false, message: 'invalid WorkspaceEdit' }
  if ((edit.resourceOperations?.length ?? 0) > 0) {
    return { ok: false, message: 'resource operations must be applied by the host endpoint' }
  }
  const targetUri = uri ?? (edit.changes.length === 1 ? edit.changes[0]?.uri : undefined)
  if (targetUri === undefined) return { ok: false, message: 'the edit does not target a single document' }
  if (edit.changes.some((change) => change.uri !== targetUri)) {
    return { ok: false, message: 'the edit touches multiple documents' }
  }
  const entry = edit.changes.find((change) => change.uri === targetUri)
  if (entry === undefined) return { ok: false, message: 'the edit does not target this document' }
  const text = view.state.doc.toString()
  const result = textEditsToChanges(text, entry.edits)
  if (!result.ok) return result
  if (result.changes.length > 0) {
    try {
      view.dispatch({
        changes: result.changes.map((change) => ({ from: change.from, to: change.to, insert: change.insert })),
        userEvent: 'input.format',
      })
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ok: true, changes: result.changes }
}

// ─────────────────────────────── 编辑器触发 ───────────────────────────────

/** 编辑器触发请求的公共上下文。 */
export interface EditorFeatureParams {
  readonly bridge: LanguageFeatureBridge | undefined
  readonly root: string
  readonly fileName: string
  readonly languageId: string
  readonly sessionId?: string
  readonly uri?: string
  readonly timeoutMs?: number
}

/** 一次编辑器内格式化的结果。 */
export type EditorFormatOutcome = 'formatted' | 'unchanged' | 'unavailable' | 'failed'

function viewAlive(view: EditorView): boolean {
  const dom = (view as unknown as { readonly dom?: { readonly isConnected?: boolean } }).dom
  return dom === undefined || dom.isConnected !== false
}

/**
 * 在当前编辑器里执行 v2 格式化：请求 formatting → 直接 dispatch TextEdit。
 *
 * 失败 / 无 provider / 空结果都不改文档，返回可区分的结果供调用方决定是否提示。
 */
export async function formatEditorInPlace(
  view: EditorView,
  params: EditorFeatureParams & { readonly options?: Partial<V2FormattingOptions> },
): Promise<EditorFormatOutcome> {
  if (view.state.readOnly) return 'unavailable'
  const text = view.state.doc.toString()
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return 'unavailable'
  const edits = await formatDocumentViaV2(params.bridge, {
    root: params.root,
    fileName: params.fileName,
    languageId: params.languageId,
    content: text,
    document: { uri, text },
    ...(params.uri === undefined ? {} : { uri: params.uri }),
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    ...(params.options === undefined ? {} : { options: params.options }),
    ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
  })
  if (edits === undefined) return 'unavailable'
  if (edits.length === 0) return 'unchanged'
  if (!viewAlive(view)) return 'unavailable'
  const result = textEditsToChanges(view.state.doc.toString(), edits)
  if (!result.ok) return 'failed'
  if (result.changes.length === 0) return 'unchanged'
  try {
    view.dispatch({
      changes: result.changes.map((change) => ({ from: change.from, to: change.to, insert: change.insert })),
      userEvent: 'input.format',
    })
  } catch {
    return 'failed'
  }
  return 'formatted'
}

/**
 * 用宿主的预览结果回填已经挂载的编辑器缓冲区（跨文件 / 资源操作应用后刷新）。
 *
 * 只处理 `modify` 文件且带 `after` 文本的条目；未挂载 / 未打开的文件下次读盘
 * 自然是新内容。返回被更新的缓冲区数量。
 */
export function refreshEditorsFromPreview(
  sessionId: string | undefined,
  preview: V2WorkspaceEditPreview | undefined,
): number {
  if (sessionId === undefined || preview === undefined) return 0
  let refreshed = 0
  for (const file of preview.files) {
    if (file.kind !== 'modify' || typeof file.after !== 'string') continue
    for (const buffer of editorBuffersOf(sessionId, file.uri)) {
      if (!viewAlive(buffer)) continue
      const current = buffer.state.doc.toString()
      if (current === file.after) continue
      try {
        buffer.dispatch({
          changes: { from: 0, to: current.length, insert: file.after },
          userEvent: 'input.v2WorkspaceEdit',
        })
        refreshed += 1
      } catch {
        // 视图正在卸载：下次打开时自然读新内容。
      }
    }
  }
  return refreshed
}

// ───────────────────────────── 代码动作执行 ─────────────────────────────

/**
 * 命令执行器：按 command id + 原样 arguments 执行；true 表示成功。
 * 只能接已有命令分发 / 显式注册的处理器，不得 eval 或执行任意 shell。
 */
export interface V2CommandContext {
  /** 发出该命令的动作来源 provider（宿主据此把 LSP 命令路由到对应语言服务）。 */
  readonly providerId?: string
}

export type V2CommandExecutor = (
  command: string,
  args: readonly unknown[],
  context?: V2CommandContext,
) => boolean | Promise<boolean>

/** 代码动作 UI 的命令运行时：执行器 + 可选的已知命令查询（查询必须无副作用）。 */
export interface V2CodeActionRuntime {
  readonly executeCommand?: V2CommandExecutor
  readonly canExecuteCommand?: (command: string, args: readonly unknown[], context?: V2CommandContext) => boolean
  /** 未解析动作（只有 data）的解析器；提供时这类动作也可选（点击先 resolve）。 */
  readonly resolveAction?: (action: V2CodeActionItem) => V2CodeActionItem | Promise<V2CodeActionItem>
}

/** 动作形态。 */
export type V2CodeActionMode = 'edit' | 'command' | 'edit+command' | 'resolve' | 'none'

/** 一条代码动作是否可选及原因。 */
export interface V2CodeActionSelectability {
  readonly selectable: boolean
  readonly mode: V2CodeActionMode
  readonly reason?: 'empty' | 'no-executor' | 'unknown-command'
  readonly message?: string
}

type CommandReadiness =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'no-executor' | 'unknown-command'; readonly message: string }

function commandReadinessOf(
  command: V2Command,
  runtime: V2CodeActionRuntime,
  action: V2CodeActionItem,
): CommandReadiness {
  const context: V2CommandContext | undefined =
    action.providerId === undefined ? undefined : { providerId: action.providerId }
  if (runtime.executeCommand === undefined) {
    return {
      ok: false,
      reason: 'no-executor',
      message: `No command executor is available for "${command.command}"`,
    }
  }
  if (runtime.canExecuteCommand !== undefined) {
    let known = false
    try {
      known = runtime.canExecuteCommand(command.command, command.arguments ?? [], context) === true
    } catch {
      known = false
    }
    if (!known) {
      return {
        ok: false,
        reason: 'unknown-command',
        message: `Command "${command.command}" is not available in this editor`,
      }
    }
  }
  return { ok: true }
}

/**
 * 一条代码动作是否可选：编辑动作总是可选；带 command 的动作必须有执行器
 * （且若提供 canExecuteCommand，命令须被识别），否则不可选并给出可读原因。
 * 无 edit 无 command 的条目永远不可选。
 */
export function codeActionSelectabilityOf(
  action: V2CodeActionItem,
  runtime: V2CodeActionRuntime = {},
): V2CodeActionSelectability {
  const hasEdit = action.edit !== undefined
  const hasCommand = action.command !== undefined
  const mode: V2CodeActionMode = hasEdit ? (hasCommand ? 'edit+command' : 'edit') : hasCommand ? 'command' : 'none'
  if (!hasEdit && !hasCommand) {
    if (action.data !== undefined && runtime.resolveAction !== undefined) {
      return { selectable: true, mode: 'resolve' }
    }
    return { selectable: false, mode, reason: 'empty', message: 'This code action has no edit or command' }
  }
  if (action.command !== undefined) {
    const readiness = commandReadinessOf(action.command, runtime, action)
    if (!readiness.ok) {
      return { selectable: false, mode, reason: readiness.reason, message: readiness.message }
    }
  }
  return { selectable: true, mode }
}

/** {@link runCodeAction} 的选项。 */
export interface V2CodeActionRunOptions extends V2CodeActionRuntime {
  /** 应用 WorkspaceEdit；true 表示成功。本地 dispatch 与宿主事务都走这里。 */
  readonly applyEdit?: (edit: V2WorkspaceEdit) => boolean | Promise<boolean>
  /** 命令失败后可选的回滚（只在 edit 已成功应用时调用）。 */
  readonly revertEdit?: () => boolean | Promise<boolean>
}

/** {@link runCodeAction} 的结果：成功或带阶段的失败（含是否已改文档 / 是否回滚）。 */
export type V2CodeActionRunResult =
  | {
      readonly ok: true
      readonly action: V2CodeActionItem
      readonly appliedEdit: boolean
      readonly executedCommand: boolean
      readonly rolledBack: false
    }
  | {
      readonly ok: false
      readonly action: V2CodeActionItem
      readonly stage: 'empty' | 'resolve' | 'edit' | 'command'
      readonly appliedEdit: boolean
      readonly executedCommand: boolean
      readonly rolledBack: boolean
      readonly message: string
      readonly command?: string
    }

function messageOfError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function rollbackAfterCommandFailure(options: V2CodeActionRunOptions): Promise<boolean> {
  if (options.revertEdit === undefined) return false
  try {
    return (await options.revertEdit()) === true
  } catch {
    return false
  }
}

/**
 * 执行一条归一后的代码动作（纯模型，便于 Node 测试）。
 *
 * 顺序与失败语义：
 * 1. 空动作（无 edit 无 command）→ `stage:'empty'`；
 * 2. 带 command 先做预检：没有执行器或 canExecuteCommand 判定未知 → 直接失败，
 *    **不应用 edit**（避免留下半截修改）；
 * 3. 有 edit 先 `applyEdit`，失败 / 抛错 → `stage:'edit'`，**不执行 command**；
 * 4. edit 成功后再执行 command，`arguments` 原样传入；返回 false / 抛错 →
 *    `stage:'command'`，若提供 revertEdit 则尝试回滚并在结果标记 `rolledBack`；
 * 5. 全部成功 → `ok:true`（`appliedEdit` / `executedCommand` 标明实际做了什么）。
 */
export async function runCodeAction(
  action: V2CodeActionItem,
  options: V2CodeActionRunOptions = {},
): Promise<V2CodeActionRunResult> {
  /*
   * 未解析动作（jdtls 1.54 默认返回 `{ title, kind, data }`）：先经 resolveAction
   * 换成带真实 WorkspaceEdit / command 的动作，再走下面的统一执行规则。
   */
  let resolved = action
  if (resolved.edit === undefined && resolved.command === undefined) {
    if (resolved.data === undefined || options.resolveAction === undefined) {
      return {
        ok: false,
        action: resolved,
        stage: 'empty',
        appliedEdit: false,
        executedCommand: false,
        rolledBack: false,
        message: 'This code action has no edit or command',
      }
    }
    try {
      resolved = await options.resolveAction(resolved)
    } catch (error) {
      return {
        ok: false,
        action: resolved,
        stage: 'resolve',
        appliedEdit: false,
        executedCommand: false,
        rolledBack: false,
        message: `Failed to resolve the code action: ${messageOfError(error)}`,
      }
    }
    if (resolved.edit === undefined && resolved.command === undefined) {
      return {
        ok: false,
        action: resolved,
        stage: 'resolve',
        appliedEdit: false,
        executedCommand: false,
        rolledBack: false,
        message: `The language server did not produce an edit or command for "${resolved.title}"`,
      }
    }
  }
  action = resolved
  const hasEdit = action.edit !== undefined
  /*
   * 一些语言服务在已经返回真实 WorkspaceEdit 的同时附带客户端 UI 提示命令
   * （例如 Volar 的提取常量 / 函数附带 `editor.action.rename`，想唤起客户端的
   * 重命名框）。DSH 的重构入口没有这条客户端命令；参数里的虚拟 URI 也不是
   * `workspace/executeCommand` 能处理的。编辑已经足够完成重构，不能因为附带
   * 提示命令失败而回滚已正确的编辑。仅忽略 `editor.action.*` 客户端命令；
   * 语言服务自己的命令（如 `_typescript.applyRefactoring`）仍然必须成功。
   */
  const command =
    hasEdit && action.command?.command.startsWith('editor.action.') === true ? undefined : action.command
  if (!hasEdit && command === undefined) {
    return {
      ok: false,
      action,
      stage: 'empty',
      appliedEdit: false,
      executedCommand: false,
      rolledBack: false,
      message: 'This code action has no edit or command',
    }
  }
  if (command !== undefined) {
    const readiness = commandReadinessOf(command, options, action)
    if (!readiness.ok) {
      return {
        ok: false,
        action,
        stage: 'command',
        appliedEdit: false,
        executedCommand: false,
        rolledBack: false,
        command: command.command,
        message: readiness.message,
      }
    }
  }
  let appliedEdit = false
  if (action.edit !== undefined) {
    if (options.applyEdit === undefined) {
      return {
        ok: false,
        action,
        stage: 'edit',
        appliedEdit: false,
        executedCommand: false,
        rolledBack: false,
        message: 'No edit applier is available for this code action',
      }
    }
    let applied = false
    try {
      applied = (await options.applyEdit(action.edit)) === true
    } catch (error) {
      return {
        ok: false,
        action,
        stage: 'edit',
        appliedEdit: false,
        executedCommand: false,
        rolledBack: false,
        message: `Failed to apply the code action edit: ${messageOfError(error)}`,
      }
    }
    if (!applied) {
      return {
        ok: false,
        action,
        stage: 'edit',
        appliedEdit: false,
        executedCommand: false,
        rolledBack: false,
        message: 'Failed to apply the code action edit',
      }
    }
    appliedEdit = true
  }
  if (command !== undefined) {
    const executor = options.executeCommand
    if (executor === undefined) {
      // 预检已经拦住；这里只做类型收窄。
      return {
        ok: false,
        action,
        stage: 'command',
        appliedEdit,
        executedCommand: false,
        rolledBack: false,
        command: command.command,
        message: `No command executor is available for "${command.command}"`,
      }
    }
    let succeeded = false
    let failure: string | undefined
    const commandContext: V2CommandContext | undefined =
      action.providerId === undefined ? undefined : { providerId: action.providerId }
    try {
      succeeded = (await executor(command.command, command.arguments ?? [], commandContext)) === true
      if (!succeeded) failure = `Command "${command.command}" failed`
    } catch (error) {
      failure = `Command "${command.command}" failed: ${messageOfError(error)}`
    }
    if (!succeeded) {
      const rolledBack = appliedEdit ? await rollbackAfterCommandFailure(options) : false
      const suffix = appliedEdit
        ? rolledBack
          ? ' The edit was rolled back.'
          : options.revertEdit === undefined
            ? ' The edit remains applied.'
            : ' The edit could not be rolled back.'
        : ''
      return {
        ok: false,
        action,
        stage: 'command',
        appliedEdit,
        executedCommand: false,
        rolledBack,
        command: command.command,
        message: `${failure ?? `Command "${command.command}" failed`}${suffix}`,
      }
    }
  }
  return {
    ok: true,
    action,
    appliedEdit,
    executedCommand: command !== undefined,
    rolledBack: false,
  }
}

/** 代码动作菜单的触发参数。 */
export interface EditorCodeActionsParams extends EditorFeatureParams {
  readonly diagnostics?: readonly V2Diagnostic[]
  readonly only?: readonly string[]
  readonly range?: V2Range
  /** 命令执行器；缺席时 command 动作不可选（显示原因）。 */
  readonly executeCommand?: V2CommandExecutor
  /** 已知命令查询（无副作用）；省略 = 有执行器即视为可执行。 */
  readonly canExecuteCommand?: (command: string, args: readonly unknown[], context?: V2CommandContext) => boolean
}

/** 菜单触发结果。 */
export type EditorCodeActionsOutcome = 'shown' | 'empty' | 'unavailable' | 'failed'

const ACTION_MENU_CLASS = 'dsh-files-v2-code-actions'

function closeActionMenus(view: EditorView): void {
  for (const node of view.dom.querySelectorAll(`.${ACTION_MENU_CLASS}`)) node.remove()
}

function actionButtonStyle(button: HTMLButtonElement, preferred: boolean): void {
  Object.assign(button.style, {
    display: 'block',
    width: '100%',
    boxSizing: 'border-box',
    padding: '6px 8px',
    border: 'none',
    borderRadius: '4px',
    background: 'transparent',
    color: 'inherit',
    textAlign: 'left',
    font: 'inherit',
    fontWeight: preferred ? '600' : '400',
    cursor: 'pointer',
  })
}

/**
 * 请求 diagnostics + codeActions，并在编辑器顶部弹出一个可点击的动作菜单。
 *
 * 菜单列出全部归一动作；带 command 的动作只有在提供了执行器（且
 * `canExecuteCommand` 识别该命令）时才可点，否则显示为禁用条目并带原因提示。
 * 带 WorkspaceEdit 条目的应用规则：
 * - 仅当前文档的纯文本编辑 → 本地 dispatch（保留 undo / 未保存状态）；
 * - 跨文件或资源操作 → 宿主 `applyWorkspaceEdit`，成功后按预览回填已挂载缓冲区。
 * 同时带 command 的动作在 edit 成功后按原样 `arguments` 执行命令。
 */
export async function openV2CodeActions(
  view: EditorView,
  params: EditorCodeActionsParams,
): Promise<EditorCodeActionsOutcome> {
  if (view.state.readOnly || params.bridge === undefined) return 'unavailable'
  const uri = resolveRequestUri(params.root, params.uri, params.fileName)
  if (uri === undefined) return 'unavailable'
  const text = view.state.doc.toString()
  const range = params.range ?? selectionRangeOf(view)
  const bridge = params.bridge
  const timeoutMs = params.timeoutMs
  const requestDocument: V2FeatureDocument = { uri, text }
  const diagnostics =
    params.diagnostics ??
    (await diagnosticsViaV2(bridge, {
      root: params.root,
      fileName: params.fileName,
      languageId: params.languageId,
      uri,
      document: requestDocument,
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })) ??
    []
  const actions = await codeActionsViaV2(bridge, {
    root: params.root,
    fileName: params.fileName,
    languageId: params.languageId,
    uri,
    range,
    diagnostics,
    document: requestDocument,
    ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
    ...(params.only === undefined ? {} : { only: params.only }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
  if (actions === undefined) return 'unavailable'
  if (actions.length === 0) return 'empty'
  if (!viewAlive(view) || typeof document === 'undefined') return 'failed'

  closeActionMenus(view)
  const menu = document.createElement('div')
  menu.className = ACTION_MENU_CLASS
  menu.setAttribute('role', 'menu')
  menu.dataset.v2CodeActions = ''
  Object.assign(menu.style, {
    position: 'absolute',
    top: '6px',
    left: '50%',
    transform: 'translateX(-50%)',
    minWidth: '240px',
    maxWidth: '420px',
    maxHeight: '260px',
    overflow: 'auto',
    padding: '4px',
    borderRadius: '8px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
    background: 'var(--dsw-alias-bg-layer-2, #ffffff)',
    color: 'var(--dsw-alias-label-primary, #1f2328)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
    fontSize: '12px',
    zIndex: '40',
  })

  let closed = false
  const onPointerDown = (event: MouseEvent): void => {
    if (event.target instanceof Node && menu.contains(event.target)) return
    close()
  }
  const close = (focus: boolean = true): void => {
    if (closed) return
    closed = true
    view.dom.removeEventListener('mousedown', onPointerDown, true)
    menu.remove()
    if (focus && viewAlive(view)) view.focus()
  }

  // 未解析的动作（data-only，如 jdtls 1.54）经 codeAction/resolve 换成真实编辑或命令。
  const resolveAction = async (candidate: V2CodeActionItem): Promise<V2CodeActionItem> => {
    const resolved = await resolveCodeActionViaV2(
      bridge,
      {
        root: params.root,
        fileName: params.fileName,
        languageId: params.languageId,
        uri,
        range,
        document: requestDocument,
        diagnostics,
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
      },
      candidate,
    )
    if (!resolved.ok) throw new Error(resolved.message)
    return resolved.action
  }

  const applyAction = async (action: V2CodeActionItem): Promise<void> => {
    const outcome = await runCodeAction(action, {
      ...(params.executeCommand === undefined ? {} : { executeCommand: params.executeCommand }),
      ...(params.canExecuteCommand === undefined ? {} : { canExecuteCommand: params.canExecuteCommand }),
      resolveAction,
      applyEdit: async (edit) => {
        const resourceOps = edit.resourceOperations ?? []
        const uris = new Set(edit.changes.map((change) => change.uri))
        const local = resourceOps.length === 0 && uris.size <= 1 && (uris.size === 0 || uris.has(uri))
        if (local) {
          const applied = applyWorkspaceEditToCodeMirror(view, edit, uri)
          if (!applied.ok) throw new Error(applied.message)
          return true
        }
        if (bridge.applyWorkspaceEdit === undefined) {
          throw new Error('the host workspace edit bridge is not available')
        }
        const applied = await bridge.applyWorkspaceEdit({
          root: params.root,
          edit,
          ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
        })
        if (applied === undefined || applied.ok !== true) {
          const issues = applied !== undefined && applied.ok === false ? applied.issues : []
          const detail = issues
            .map((issue) => issue.message)
            .filter((message) => message !== '')
            .join('; ')
          throw new Error(detail === '' ? 'the host did not apply the edit' : detail)
        }
        refreshEditorsFromPreview(params.sessionId, applied.preview)
        return true
      },
    })
    if (!outcome.ok && viewAlive(view)) {
      try {
        showEditorNotice(view, outcome.message)
      } catch {
        // 非浏览器环境（纯 Node 测试）没有 window / 完整 DOM：提示失败不能影响编辑。
      }
    }
  }

  const buttons: HTMLButtonElement[] = []
  for (const action of actions) {
    const button = document.createElement('button')
    button.type = 'button'
    button.setAttribute('role', 'menuitem')
    button.dataset.v2CodeAction = ''
    button.textContent = action.title
    if (action.kind !== undefined) button.title = action.kind
    if (action.preferred) button.dataset.preferred = 'true'
    actionButtonStyle(button, action.preferred)
    const selectability = codeActionSelectabilityOf(action, {
      ...(params.executeCommand === undefined ? {} : { executeCommand: params.executeCommand }),
      ...(params.canExecuteCommand === undefined ? {} : { canExecuteCommand: params.canExecuteCommand }),
      resolveAction,
    })
    if (!selectability.selectable) {
      // 没有可用执行器 / 命令未注册 / 既无 edit 也无 command：展示但禁用并说明原因。
      button.disabled = true
      button.style.cursor = 'default'
      button.style.opacity = '0.55'
      button.dataset.v2CodeActionDisabled = selectability.reason ?? 'disabled'
      button.setAttribute('aria-disabled', 'true')
      const reason = selectability.message ?? 'This code action is not available'
      button.title = action.kind === undefined ? reason : `${action.kind} — ${reason}`
      button.setAttribute('aria-label', `${action.title} — ${reason}`)
    } else {
      button.addEventListener('mouseenter', () => {
        button.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14))'
      })
      button.addEventListener('mouseleave', () => {
        button.style.background = 'transparent'
      })
      button.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        close(false)
        void applyAction(action).catch(() => undefined)
      })
    }
    buttons.push(button)
    menu.append(button)
  }

  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const enabled = buttons.filter((button) => !button.disabled)
    if (enabled.length === 0) return
    const active = document.activeElement
    const index = enabled.findIndex((button) => button === active)
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const nextIndex = index === -1 ? (delta === 1 ? 0 : enabled.length - 1) : (index + delta + enabled.length) % enabled.length
    enabled[nextIndex]?.focus()
  })
  view.dom.addEventListener('mousedown', onPointerDown, true)
  view.dom.append(menu)
  buttons.find((button) => !button.disabled)?.focus()
  return 'shown'
}

// ─────────────────────────────── 键位入口 ───────────────────────────────

/** 键位处理器（返回 true 表示按键已被消费）。 */
export interface V2FeatureKeymapHandlers {
  readonly format: (view: EditorView) => boolean
  readonly codeActions: (view: EditorView) => boolean
  readonly refactor: (view: EditorView) => boolean
}

/**
 * v2 编辑器键位：
 * - `Alt+Shift+F`：格式化（与 VS Code / IDEA 常见的 Shift+Alt+F 一致）；
 * - `Mod+.`：代码动作菜单（macOS 为 ⌘+.，其它平台 Ctrl+.）。
 * - `Mod+Alt+Shift+T`：重构菜单（IDEA「Refactor This…」的常见组合；也见页签工具栏按钮）。
 *
 * 故意不放进 `keymap/commands` 注册表：那要求文案键存在于 8 套 locale 字典中，
 * 而 W3 不改文案文件。两个键位都不在 IDEA 默认模板 / CodeMirror defaultKeymap
 * 里，不会覆盖已有快捷键。
 */
export function v2FeatureKeymap(handlers: V2FeatureKeymapHandlers): Extension {
  return keymap.of([
    {
      key: 'Alt-Shift-f',
      run: (view) => handlers.format(view),
    },
    {
      key: 'Mod-.',
      run: (view) => handlers.codeActions(view),
    },
    {
      key: 'Mod-Alt-Shift-t',
      run: (view) => handlers.refactor(view),
    },
  ])
}
