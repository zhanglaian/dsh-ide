/**
 * Language Platform v2 —— **外部只读文档 / 类源码端点**（`POST /devtools-languages/document`）。
 *
 * ## 为什么是专用端点（而不是 Feature Catalog 第 21 项）
 *
 * 外部文档正文不是「某门语言的语义 feature」：`file://` 文档由宿主按许可清单
 * 读盘（工作区 / 语言服务 provider 的 `sourceRoots` / 本会话返回过的 URI），
 * provider 私有的虚拟只读文档（例如库类源码）走 provider 在
 * `documentProtocols` 里声明的 scheme 与有序 LSP 内容请求（可用握手后的
 * server capabilities 收窄步骤）；核心不写任何具体语言名或私有方法名。
 * v1 的 `languageServiceDocumentContent` / `languageServiceDocumentLocation`
 * 端点名不再恢复；v2 的 Feature Catalog 保持 20 项不变。
 *
 * ## 动作
 *
 * - `content`：读一份只读文档正文。只接受 `file://` 与 provider 声明的虚拟文档：
 *   - `file://`：许可清单（本会话返回过的 URI / realpath 落在工作区或 provider
 *     可信根内）→ 存在 → 非目录 → ≤2 MiB → 前 8 KiB 无 NUL → 合法 UTF-8；
 *     通过后对同一 URI + 同一文本发 `textDocument/didOpen`（best-effort）再返回；
 *   - 虚拟文档：按请求 `languageId` 路由到声明该 scheme 协议的 language-server
 *     provider，按声明顺序尝试内容请求；返回源码全文。
 * - `location`：外部只读文档内的位置请求（`definition` / `declaration` /
 *   `references` / `hover`）。`file://` 文档必须已经通过 content 打开；虚拟文档
 *   不需要 didOpen。结果仍是 v2 shared `Location[]` / 悬停文本。
 * - `close`：释放 `file://` 外部文档（发 `textDocument/didClose`，幂等）。
 *
 * ## 安全围栏
 *
 * HTTP 层与 Feature / 设置端点共用 `gateRoute`（回环 Host / POST / 非跨站 /
 * JSON content-type）与 `readJsonBody` 限长；`root` 必须在注入的 `allowedRoots`
 * 白名单内（live 会话 cwd + 平台根）。`file://` 的任意未授权路径一律
 * `not-allowed`，不泄露存在性。错误全部是可读 `{ ok:false, failure }`，不向
 * 客户端回传异常栈。
 *
 * ## 取消 / 超时
 *
 * 每次请求持有自己的 AbortController；`timeoutMs` 归一后上限 120s，超时中止
 * 在途 LSP 请求并返回可读的 `timeout`（正文失败统一归入 `unavailable`，
 * 文案里保留原因）。引擎自身的单请求兜底超时同样映射成可读失败。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type {
  Location,
  LanguageId,
  LanguageServerDocumentProtocol,
  LanguageServerProvider,
  LanguageServerResolveContext,
  LanguageServerSourceRoot,
  ProviderCallContext,
  ProviderDescriptor,
  ProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { ProviderError } from '@zhangzhian/dsh-ide-shared/language-v2'
import { absolutePathOfFileUri, baseNameOfPath } from '@zhangzhian/dsh-ide-shared/path-link'
import type { LanguagePlatform } from './kernel.js'
import { gateRoute, readJsonBody, sendJson, type WebServerRouteLike } from './remote.js'
import {
  createNodeSourceDocumentFs,
  readSourceDocument,
  type SourceDocumentFailureCode,
  type SourceDocumentFs,
  type SourceDocumentRoot,
} from './document-content.js'
import type { LanguageServerEngine } from './lsp/engine.js'

/** 外部文档端点路由（POST JSON）。 */
export const LANGUAGE_DOCUMENT_ROUTE = '/devtools-languages/document'

/** 单次文档请求的默认 / 最大超时（毫秒）。 */
export const DEFAULT_DOCUMENT_TIMEOUT_MS = 30_000
export const MAX_DOCUMENT_TIMEOUT_MS = 120_000

/** 文档位置请求种类。 */
export type DocumentLocationKind = 'definition' | 'declaration' | 'references' | 'hover'

/** 文档正文结果（结构对齐 files 客户端既有的 `EditorLanguageSourceDocument`）。 */
export interface DocumentSourceView {
  readonly uri: string
  readonly label: string
  readonly detail?: string
  readonly languageId?: string
  readonly text: string
  readonly readOnly: true
  readonly origin: 'workspace' | 'toolchain' | 'dependency' | 'server'
}

/** 位置请求结果。 */
export type DocumentLocationValue =
  | { readonly kind: 'hover'; readonly text?: string }
  | {
      readonly kind: 'definition' | 'declaration' | 'references'
      readonly locations: readonly Location[]
    }

/** 端点请求体（字段按不可信输入校验）。 */
export interface LanguageDocumentRequestInput {
  readonly action: 'content' | 'location' | 'close'
  readonly root: string
  readonly sessionId?: string
  readonly uri: string
  /** 虚拟文档（provider 声明的 scheme）必需：用于路由到对应语言的 provider。 */
  readonly languageId?: string
  readonly line?: number
  readonly character?: number
  readonly kind?: DocumentLocationKind
  readonly timeoutMs?: number
}

/** 端点失败（可读；不抛）。 */
export interface LanguageDocumentFailure {
  readonly code: string
  readonly message: string
}

/** 端点结果：成功时 `value` 的含义由 `action` 决定。 */
export type LanguageDocumentResult =
  | { readonly ok: true; readonly value: DocumentSourceView }
  | { readonly ok: true; readonly value: DocumentLocationValue }
  | { readonly ok: true; readonly value: boolean }
  | { readonly ok: false; readonly failure: LanguageDocumentFailure }

/** 端点构造选项。 */
export interface LanguageDocumentEndpointOptions {
  readonly platform?: LanguagePlatform | (() => LanguagePlatform | undefined)
  readonly engine?: LanguageServerEngine | (() => LanguageServerEngine | undefined)
  /** 工作区根白名单（与 Feature / 设置端点同源）；省略 = 只做绝对路径校验。 */
  readonly allowedRoots?: (input: {
    readonly root: string
    readonly sessionId?: string
  }) => readonly string[] | Promise<readonly string[]>
  /** 正文读取 fs 端口；默认真实 Node fs。 */
  readonly documentFs?: SourceDocumentFs
  /** 单份正文的字节上限（默认 2 MiB，测试可设更小）。 */
  readonly maxDocumentBytes?: number
  readonly defaultTimeoutMs?: number
  readonly log?: (level: 'debug' | 'warn', message: string) => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failure(code: string, message: string): { readonly ok: false; readonly failure: LanguageDocumentFailure } {
  return { ok: false, failure: { code, message } }
}

function normalizeTimeoutMs(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
  return Math.min(Math.floor(value), MAX_DOCUMENT_TIMEOUT_MS)
}

function rootSyntaxProblem(root: unknown): string | undefined {
  if (typeof root !== 'string' || root.trim() === '') return 'root must be a non-empty absolute path'
  const value = root.trim()
  if (!isAbsolute(value)) return `workspace root "${value}" must be an absolute path`
  if (value.replaceAll('\\', '/').split('/').includes('..')) {
    return `workspace root "${value}" must not contain ".." segments`
  }
  return undefined
}

async function canonicalDirectory(
  raw: string,
): Promise<{ readonly ok: true; readonly root: string } | { readonly ok: false; readonly message: string }> {
  let info
  try {
    info = await stat(raw)
  } catch {
    return { ok: false, message: `workspace root "${raw}" does not exist` }
  }
  if (!info.isDirectory()) return { ok: false, message: `workspace root "${raw}" is not a directory` }
  try {
    return { ok: true, root: await realpath(raw) }
  } catch (error) {
    return { ok: false, message: `workspace root "${raw}" cannot be resolved: ${messageOf(error)}` }
  }
}

const ROOT_KINDS: readonly SourceDocumentRoot['kind'][] = ['workspace', 'server', 'toolchain', 'dependency']
function isRootKind(value: unknown): value is SourceDocumentRoot['kind'] {
  return typeof value === 'string' && (ROOT_KINDS as readonly string[]).includes(value)
}

/** LSP Hover（v2 MarkupContent）→ 纯文本；空 / 非法 → undefined。 */
function hoverTextOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const contents = value.contents
  if (typeof contents === 'string') return contents === '' ? undefined : contents
  if (isRecord(contents) && typeof contents.value === 'string' && contents.value !== '') return contents.value
  return undefined
}

/** 文档 URI 的 scheme（小写）；没有 scheme 时为 undefined。 */
function schemeOfUri(uri: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):/u.exec(uri)
  return match?.[1]?.toLowerCase()
}

/** 通用内容应答 → 源码（字符串 / 字符串数组首项 / `{ text }`）。 */
function defaultTextOfDocumentResult(result: unknown): string | undefined {
  if (typeof result === 'string') return result === '' ? undefined : result
  if (Array.isArray(result)) {
    const first = result[0]
    return typeof first === 'string' ? defaultTextOfDocumentResult(first) : undefined
  }
  if (isRecord(result) && typeof result.text === 'string' && result.text !== '') return result.text
  return undefined
}

/** 取 provider 为某个 scheme 声明的文档协议。 */
function documentProtocolOf(
  provider: LanguageServerProvider,
  scheme: string,
): LanguageServerDocumentProtocol | undefined {
  const protocols = provider.documentProtocols
  return Array.isArray(protocols) ? protocols.find((protocol) => protocol.scheme === scheme) : undefined
}

/** 按协议声明的 `textOf` / 通用解析把内容应答转成源码文本。 */
function textOfDocumentResult(protocol: LanguageServerDocumentProtocol, result: unknown): string | undefined {
  try {
    return typeof protocol.textOf === 'function'
      ? protocol.textOf(result)
      : defaultTextOfDocumentResult(result)
  } catch {
    return undefined
  }
}

interface RegisteredView {
  readonly descriptor: ProviderDescriptor
  readonly implementation: Record<string, unknown>
}

/**
 * 外部只读文档 / 类源码端点核心（不依赖 Cordis / HTTP，便于单测）。
 *
 * 所有公开方法都不抛：输入非法、根未授权、许可清单拒绝、provider / 引擎缺席、
 * 语言服务失败都返回可读的 `{ ok:false, failure }`。
 */
export class LanguageDocumentEndpoint {
  private readonly platform: LanguageDocumentEndpointOptions['platform']
  private readonly engine: LanguageDocumentEndpointOptions['engine']
  private readonly allowedRoots: LanguageDocumentEndpointOptions['allowedRoots']
  private readonly documentFs: SourceDocumentFs
  private readonly maxDocumentBytes: number
  private readonly defaultTimeoutMs: number
  private readonly log: (level: 'debug' | 'warn', message: string) => void

  constructor(options: LanguageDocumentEndpointOptions = {}) {
    this.platform = options.platform
    this.engine = options.engine
    this.allowedRoots = options.allowedRoots
    this.documentFs = options.documentFs ?? createNodeSourceDocumentFs(options.maxDocumentBytes)
    this.maxDocumentBytes = options.maxDocumentBytes ?? 2 * 1024 * 1024
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_DOCUMENT_TIMEOUT_MS
    this.log = options.log ?? (() => {})
  }

  /**
   * 处理一次文档请求（不抛；失败一律可读）。
   *
   * @param input - 客户端给的根 / 动作 / URI / 位置（按不可信数据校验）。
   */
  async handle(input: LanguageDocumentRequestInput): Promise<LanguageDocumentResult> {
    const action =
      input !== null && typeof input === 'object' ? (input as { readonly action?: unknown }).action : undefined
    if (action !== 'content' && action !== 'location' && action !== 'close') {
      return failure('invalid-request', 'action must be "content", "location" or "close"')
    }
    const uri = input !== null && typeof input === 'object' && typeof input.uri === 'string' ? input.uri : ''
    if (uri === '') return failure('invalid-request', 'uri must be a non-empty string')

    let timeoutMs: number
    try {
      const root = await this.resolveRoot(input.root, input.sessionId)
      if (!root.ok) return failure(root.code, root.message)
      timeoutMs = normalizeTimeoutMs(input.timeoutMs, this.defaultTimeoutMs)
      return await this.dispatch(action, root.root, uri, input, timeoutMs)
    } catch (error) {
      return failure(action === 'content' ? 'unavailable' : 'provider-failed', messageOf(error))
    }
  }

  private async dispatch(
    action: 'content' | 'location' | 'close',
    root: string,
    uri: string,
    input: LanguageDocumentRequestInput,
    timeoutMs: number,
  ): Promise<LanguageDocumentResult> {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    timer.unref?.()
    try {
      if (action === 'content') {
        return await this.content(root, uri, input, controller.signal, () => timedOut, timeoutMs)
      }
      if (action === 'location') {
        if (typeof input.line !== 'number' || !Number.isInteger(input.line) || input.line < 0) {
          return failure('invalid-request', 'line must be a non-negative integer')
        }
        if (typeof input.character !== 'number' || !Number.isInteger(input.character) || input.character < 0) {
          return failure('invalid-request', 'character must be a non-negative integer')
        }
        if (
          input.kind !== 'definition' &&
          input.kind !== 'declaration' &&
          input.kind !== 'references' &&
          input.kind !== 'hover'
        ) {
          return failure('invalid-request', 'kind must be "definition", "declaration", "references" or "hover"')
        }
        return await this.location(
          root,
          uri,
          input,
          input.kind,
          { line: input.line, character: input.character },
          controller.signal,
          () => timedOut,
        )
      }
      return await this.close(root, uri, input, controller.signal)
    } catch (error) {
      if (timedOut) {
        return failure(
          action === 'content' ? 'unavailable' : 'timeout',
          `document request for "${uri}" timed out after ${String(timeoutMs)}ms`,
        )
      }
      if (error instanceof ProviderError) {
        const code = error.failure.code === 'cancelled' ? 'cancelled' : error.failure.code === 'timeout' ? 'timeout' : error.failure.code
        return failure(action === 'content' && code !== 'too-large' && code !== 'binary' ? 'unavailable' : code, error.failure.message)
      }
      return failure(action === 'content' ? 'unavailable' : 'provider-failed', messageOf(error))
    } finally {
      clearTimeout(timer)
    }
  }

  // ───────────────────────────── 内容 ─────────────────────────────

  private async content(
    root: string,
    uri: string,
    input: LanguageDocumentRequestInput,
    signal: AbortSignal,
    timedOut: () => boolean,
    timeoutMs: number,
  ): Promise<LanguageDocumentResult> {
    const scheme = schemeOfUri(uri)
    if (scheme === undefined) {
      return failure('not-allowed', 'only file:// documents and provider-declared document schemes can be read through this endpoint')
    }
    if (scheme !== 'file') {
      return await this.virtualContent(root, uri, scheme, input, signal, timedOut, timeoutMs)
    }
    const absolutePath = absolutePathOfFileUri(uri)
    if (absolutePath === undefined) {
      return failure('not-allowed', 'only file:// documents can be read through this endpoint')
    }
    const platform = this.platformOf()
    const engine = this.engineOf()
    if (platform === undefined || engine === undefined) {
      return failure('unavailable', 'the language platform is not available in this host')
    }
    const platformLanguage = this.languageOf(platform, absolutePath)
    const requestedLanguage = this.requestedLanguageId(input)
    const routedLanguage = platformLanguage ?? requestedLanguage
    const selected = platformLanguage !== undefined || requestedLanguage !== undefined
      ? routedLanguage === undefined
        ? undefined
        : this.selectProvider(platform, routedLanguage, root)
      : undefined

    const roots = await this.sourceRootsFor(
      platform,
      root,
      platformLanguage,
      signal,
    )
    const seen = engine.hasSeenUri(root, uri)
    const outcome = await readSourceDocument({
      fs: this.documentFs,
      absolutePath,
      roots,
      seen,
    })
    if (!outcome.ok) {
      const code: SourceDocumentFailureCode = outcome.failure.code
      return failure(code, outcome.failure.message)
    }
    if (selected !== undefined && routedLanguage !== undefined) {
      try {
        await engine.openDocument(selected, this.callContextOf(selected, root, routedLanguage, signal), uri, outcome.value.text)
      } catch (error) {
        // 只读页签不该因为语言服务没装 / 没起来 / 超时打不开：正文已读到，didOpen 尽力而为。
        this.log('debug', `opening the external document ${uri} in the language server failed: ${messageOf(error)}`)
      }
    }
    const matchedRoot = outcome.value.matchedRoot
    const documentLanguage = platformLanguage ?? routedLanguage
    return {
      ok: true,
      value: {
        uri,
        label: baseNameOfPath(absolutePath),
        text: outcome.value.text,
        readOnly: true,
        origin: matchedRoot?.kind ?? 'server',
        ...(matchedRoot?.label === undefined ? {} : { detail: matchedRoot.label }),
        ...(documentLanguage === undefined ? {} : { languageId: documentLanguage }),
      },
    }
  }

  private async virtualContent(
    root: string,
    uri: string,
    scheme: string,
    input: LanguageDocumentRequestInput,
    signal: AbortSignal,
    timedOut: () => boolean,
    timeoutMs: number,
  ): Promise<LanguageDocumentResult> {
    const platform = this.platformOf()
    const engine = this.engineOf()
    if (platform === undefined || engine === undefined) {
      return failure('unavailable', 'the language platform is not available in this host')
    }
    const declared = this.rootProvidersOf(platform, undefined, root).some(
      (view) => documentProtocolOf(this.mergedProvider(view), scheme) !== undefined,
    )
    if (!declared) {
      return failure('not-allowed', `no language-server provider declares a document protocol for scheme "${scheme}"`)
    }
    const languageId = this.requestedLanguageId(input)
    if (languageId === undefined) {
      return failure('invalid-request', `languageId is required for "${scheme}:" documents`)
    }
    const provider = this.selectProvider(platform, languageId, root)
    if (provider === undefined) {
      return failure('unavailable', `no language-server provider serves language "${languageId}"`)
    }
    const protocol = documentProtocolOf(provider, scheme)
    if (protocol === undefined || protocol.content.length === 0) {
      return failure('not-allowed', `no language-server provider declares a document protocol for scheme "${scheme}"`)
    }
    const ctx = this.callContextOf(provider, root, languageId, signal)
    const failures: { readonly method: string; readonly failure?: ProviderError['failure'] }[] = []
    let text: string | undefined
    for (const step of protocol.content) {
      if (timedOut() || text !== undefined) break
      if (step.when !== undefined) {
        const capabilities = engine.serverCapabilitiesOf(provider.id, root, languageId)
        let allowed = false
        try {
          allowed = step.when(capabilities) === true
        } catch {
          allowed = false
        }
        if (!allowed) continue
      }
      const method = step.method
      try {
        const params = typeof step.params === 'function' ? step.params(uri) : { uri }
        const result = await engine.customRequest(provider, ctx, method, params)
        if (timedOut()) break
        const parsed = textOfDocumentResult(protocol, result)
        if (parsed === undefined || parsed === '') failures.push({ method })
        else text = parsed
      } catch (error) {
        if (error instanceof ProviderError) failures.push({ method, failure: error.failure })
        else failures.push({ method })
      }
    }
    if (timedOut()) {
      return failure(
        'unavailable',
        `reading the document source for "${uri}" timed out after ${String(timeoutMs)}ms; the language server may still be indexing — retry in a moment`,
      )
    }
    if (text === undefined) {
      const last = failures.at(-1)
      const lastFailure = last?.failure
      const reason =
        lastFailure?.code === 'unsupported'
          ? `the language server does not support the "${last?.method ?? 'document content'}" request (method not found or not advertised)`
          : lastFailure !== undefined
            ? lastFailure.message
            : last?.method !== undefined
              ? `the language server returned no source for ${last.method}`
              : 'the language server returned no source'
      return failure('unavailable', `no source was returned for "${uri}": ${reason}`)
    }
    if (Buffer.byteLength(text, 'utf8') > this.maxDocumentBytes) {
      return failure(
        'too-large',
        `the document source for "${uri}" is larger than ${String(Math.floor(this.maxDocumentBytes / (1024 * 1024)))} MiB; refusing to load it`,
      )
    }
    let meta
    try {
      meta = protocol.metaOf?.(uri)
    } catch {
      meta = undefined
    }
    return {
      ok: true,
      value: {
        uri,
        label: meta?.label ?? baseNameOfPath(uri),
        text,
        readOnly: true,
        origin: meta?.origin ?? 'server',
        ...(meta?.detail === undefined || meta.detail === '' ? {} : { detail: meta.detail }),
        languageId,
      },
    }
  }

  // ───────────────────────────── 位置 ─────────────────────────────

  private async location(
    root: string,
    uri: string,
    input: LanguageDocumentRequestInput,
    kind: DocumentLocationKind,
    position: { readonly line: number; readonly character: number },
    signal: AbortSignal,
    timedOut: () => boolean,
  ): Promise<LanguageDocumentResult> {
    const platform = this.platformOf()
    const engine = this.engineOf()
    if (platform === undefined || engine === undefined) return failure('unavailable', 'the language platform is not available in this host')
    const scheme = schemeOfUri(uri)
    const virtual = scheme !== undefined && scheme !== 'file'
    if (!virtual && absolutePathOfFileUri(uri) === undefined) {
      return failure(
        'invalid-request',
        'document location requests require a file:// URI or a provider-declared document scheme',
      )
    }
    let languageId: string | undefined
    let provider: LanguageServerProvider | undefined
    if (virtual) {
      languageId = this.requestedLanguageId(input)
      if (languageId === undefined) {
        return failure('invalid-request', `languageId is required for "${scheme ?? ''}:" documents`)
      }
      provider = this.selectProvider(platform, languageId, root)
      if (provider === undefined) return failure('unsupported', `no language-server provider serves language "${languageId}"`)
      if (documentProtocolOf(provider, scheme ?? '') === undefined) {
        return failure('unsupported', `no language-server provider declares a document protocol for scheme "${scheme ?? ''}"`)
      }
    } else {
      const absolutePath = absolutePathOfFileUri(uri) as string
      languageId = this.languageOf(platform, absolutePath) ?? this.requestedLanguageId(input)
      if (languageId === undefined) return failure('unsupported', `no language is registered for "${uri}"`)
      provider = this.selectProvider(platform, languageId, root)
      if (provider === undefined) return failure('unsupported', `no language-server provider serves language "${languageId}"`)
    }
    const ctx = this.callContextOf(provider, root, languageId, signal)
    if (!virtual && !engine.hasDocument(provider, ctx, uri)) {
      return failure(
        'unsupported',
        `the document "${uri}" is not open in the language service; open it through the document content endpoint first`,
      )
    }
    try {
      if (kind === 'hover') {
        const hover = await engine.request(provider, 'hover', 1, { uri, position }, ctx)
        const text = hoverTextOf(hover)
        return { ok: true, value: { kind: 'hover', ...(text === undefined ? {} : { text }) } }
      }
      if (kind === 'references') {
        const locations = await engine.request(provider, 'references', 1, { uri, position, context: { includeDeclaration: true } }, ctx)
        return { ok: true, value: { kind, locations: Array.isArray(locations) ? locations : [] } }
      }
      if (kind === 'declaration') {
        const locations = await engine.request(provider, 'declaration', 1, { uri, position }, ctx)
        return { ok: true, value: { kind, locations: Array.isArray(locations) ? locations : [] } }
      }
      const locations = await engine.request(provider, 'definition', 1, { uri, position }, ctx)
      return { ok: true, value: { kind, locations: Array.isArray(locations) ? locations : [] } }
    } catch (error) {
      if (timedOut()) return failure('timeout', `document location request for "${uri}" timed out`)
      if (error instanceof ProviderError) {
        if (error.failure.code === 'timeout') return failure('timeout', error.failure.message)
        if (error.failure.code === 'cancelled') return failure('cancelled', error.failure.message)
        return failure(error.failure.code, error.failure.message)
      }
      return failure('provider-failed', messageOf(error))
    }
  }

  // ───────────────────────────── 关闭 ─────────────────────────────

  private async close(
    root: string,
    uri: string,
    input: LanguageDocumentRequestInput,
    signal: AbortSignal,
  ): Promise<LanguageDocumentResult> {
    if (schemeOfUri(uri) !== 'file') return { ok: true, value: false }
    const absolutePath = absolutePathOfFileUri(uri)
    if (absolutePath === undefined) return failure('invalid-request', 'close requires a file:// URI')
    const platform = this.platformOf()
    const engine = this.engineOf()
    if (platform === undefined || engine === undefined) return { ok: true, value: false }
    const languageId = this.languageOf(platform, absolutePath) ?? this.requestedLanguageId(input)
    if (languageId === undefined) return { ok: true, value: false }
    const provider = this.selectProvider(platform, languageId, root)
    if (provider === undefined) return { ok: true, value: false }
    try {
      return { ok: true, value: await engine.closeDocument(provider, this.callContextOf(provider, root, languageId, signal), uri) }
    } catch (error) {
      this.log('debug', `closing the external document ${uri} failed: ${messageOf(error)}`)
      return { ok: true, value: false }
    }
  }

  // ───────────────────────────── 平台 / 根 ─────────────────────────────

  private platformOf(): LanguagePlatform | undefined {
    try {
      return typeof this.platform === 'function' ? this.platform() : this.platform
    } catch {
      return undefined
    }
  }

  private engineOf(): LanguageServerEngine | undefined {
    try {
      return typeof this.engine === 'function' ? this.engine() : this.engine
    } catch {
      return undefined
    }
  }

  private requestedLanguageId(input: LanguageDocumentRequestInput): string | undefined {
    return typeof input.languageId === 'string' && input.languageId.trim() !== '' ? input.languageId.trim() : undefined
  }

  private languageOf(platform: LanguagePlatform, file: string): string | undefined {
    if (typeof platform.languageOf !== 'function') return undefined
    try {
      return platform.languageOf(file)
    } catch {
      return undefined
    }
  }

  private async resolveRoot(
    rawRoot: unknown,
    rawSessionId: unknown,
  ): Promise<{ readonly ok: true; readonly root: string } | { readonly ok: false; readonly code: string; readonly message: string }> {
    const syntax = rootSyntaxProblem(rawRoot)
    if (syntax !== undefined) return { ok: false, code: 'invalid-root', message: syntax }
    const canonical = await canonicalDirectory((rawRoot as string).trim())
    if (!canonical.ok) return { ok: false, code: 'invalid-root', message: canonical.message }
    if (this.allowedRoots !== undefined) {
      const sessionId = typeof rawSessionId === 'string' && rawSessionId !== '' ? rawSessionId : undefined
      let allowed: readonly string[]
      try {
        allowed = await this.allowedRoots({
          root: canonical.root,
          ...(sessionId === undefined ? {} : { sessionId }),
        })
      } catch (error) {
        return {
          ok: false,
          code: 'permission-denied',
          message: `cannot determine allowed workspace roots: ${messageOf(error)}`,
        }
      }
      let matched = false
      for (const candidate of allowed) {
        if (typeof candidate !== 'string' || candidate.trim() === '') continue
        const other = await canonicalDirectory(candidate.trim())
        if (other.ok && other.root === canonical.root) {
          matched = true
          break
        }
      }
      if (!matched) {
        return {
          ok: false,
          code: 'permission-denied',
          message: `workspace root "${canonical.root}" is not an allowed workspace`,
        }
      }
    }
    return canonical
  }

  /** 平台注册表里 role=language-server 的 provider 视图（deployment: descriptor + implementation）。 */
  private registeredViewsOf(platform: LanguagePlatform): readonly RegisteredView[] {
    let raw: readonly unknown[]
    try {
      raw = typeof platform.providers === 'function' ? platform.providers() : []
    } catch {
      return []
    }
    const out: RegisteredView[] = []
    for (const view of raw) {
      if (!isRecord(view)) continue
      const descriptor = isRecord(view.descriptor)
        ? view.descriptor
        : typeof view.id === 'string' && typeof view.role === 'string'
          ? view
          : undefined
      const implementation = isRecord(view.implementation) ? view.implementation : view
      if (descriptor === undefined || !isRecord(implementation)) continue
      out.push({
        descriptor: descriptor as unknown as ProviderDescriptor,
        implementation: implementation as Record<string, unknown>,
      })
    }
    return out
  }

  private isDisabled(platform: LanguagePlatform, providerId: ProviderId, root?: string): boolean {
    if (typeof platform.providerStatus !== 'function') return false
    try {
      if (platform.providerStatus(providerId)?.state === 'disabled') return true
      if (root === undefined || typeof platform.settingsOf !== 'function') return false
      const settings = platform.settingsOf(providerId, root)
      return isRecord(settings) && isRecord(settings.value) && settings.value['enabled'] === false
    } catch {
      return false
    }
  }

  private mergedProvider(view: RegisteredView): LanguageServerProvider {
    return { ...view.descriptor, ...view.implementation } as unknown as LanguageServerProvider
  }

  /** 选一个 serving provider：优先内核 resolver 的 `definition` 选择顺序，其次按注册顺序。 */
  private selectProvider(
    platform: LanguagePlatform,
    languageId: LanguageId,
    root?: string,
  ): LanguageServerProvider | undefined {
    const views = this.registeredViewsOf(platform).filter(
      (view) =>
        view.descriptor.role === 'language-server' &&
        Array.isArray(view.descriptor.languages) &&
        view.descriptor.languages.includes(languageId) &&
        !this.isDisabled(platform, view.descriptor.id, root),
    )
    if (views.length === 0) return undefined
    let order: readonly ProviderId[] = []
    try {
      if (typeof platform.resolveFeatureProviders === 'function') {
        order = platform.resolveFeatureProviders('definition', 1, languageId, root)
      }
    } catch {
      order = []
    }
    for (const id of order) {
      const match = views.find((view) => view.descriptor.id === id)
      if (match !== undefined) return this.mergedProvider(match)
    }
    return this.mergedProvider(views[0] as RegisteredView)
  }

  /** 提供可信源码根的 provider：已知语言时只问该语言的 language-server，否则问全部启用者。 */
  private rootProvidersOf(
    platform: LanguagePlatform,
    languageId: LanguageId | undefined,
    root?: string,
  ): readonly RegisteredView[] {
    const views = this.registeredViewsOf(platform).filter(
      (view) =>
        view.descriptor.role === 'language-server' && !this.isDisabled(platform, view.descriptor.id, root),
    )
    if (languageId === undefined) return views
    return views.filter(
      (view) => Array.isArray(view.descriptor.languages) && view.descriptor.languages.includes(languageId),
    )
  }

  private async sourceRootsFor(
    platform: LanguagePlatform,
    root: string,
    languageId: LanguageId | undefined,
    signal: AbortSignal,
  ): Promise<readonly SourceDocumentRoot[]> {
    const roots: SourceDocumentRoot[] = []
    const seenPaths = new Set<string>()
    const add = (rootEntry: SourceDocumentRoot): void => {
      const key = rootEntry.path.replace(/\/+$/u, '') || rootEntry.path
      if (key === '' || seenPaths.has(key)) return
      seenPaths.add(key)
      roots.push(rootEntry)
    }
    if (root !== '/' && root !== '') add({ path: root, kind: 'workspace' })
    for (const view of this.rootProvidersOf(platform, languageId, root)) {
      const hook = view.implementation.sourceRoots
      if (typeof hook !== 'function') continue
      try {
        const provider = this.mergedProvider(view)
        const context = this.resolveContextOf(platform, provider, root, languageId, signal)
        const list = await (hook as (context: LanguageServerResolveContext) => Promise<readonly LanguageServerSourceRoot[]>).call(
          provider,
          context,
        )
        if (!Array.isArray(list)) continue
        for (const entry of list) {
          if (!isRecord(entry) || typeof entry.path !== 'string' || entry.path.trim() === '') continue
          add({
            path: entry.path,
            kind: isRootKind(entry.kind) ? entry.kind : 'server',
            ...(typeof entry.label === 'string' && entry.label !== '' ? { label: entry.label } : {}),
          })
        }
      } catch (error) {
        this.log('warn', `language document sourceRoots failed for provider "${view.descriptor.id}": ${messageOf(error)}`)
      }
    }
    return roots
  }

  private settingsOf(platform: LanguagePlatform, providerId: ProviderId, root: string): Readonly<Record<string, unknown>> {
    if (typeof platform.settingsOf !== 'function') return {}
    try {
      const resolved = platform.settingsOf(providerId, root)
      if (isRecord(resolved) && isRecord(resolved.value)) return resolved.value
    } catch {
      // 设置读取失败按空对象处理：provider 的 sourceRoots 自己会回退到内置默认。
    }
    return {}
  }

  private resolveContextOf(
    platform: LanguagePlatform,
    provider: LanguageServerProvider,
    root: string,
    languageId: LanguageId | undefined,
    signal: AbortSignal,
  ): LanguageServerResolveContext {
    return {
      root,
      ...(languageId === undefined ? {} : { languageId }),
      providerId: provider.id,
      signal,
      log: (level, message) => this.log(level === 'debug' ? 'debug' : 'warn', `[lsp:${provider.id}] ${message}`),
      platform: process.platform,
      env: process.env,
      settings: this.settingsOf(platform, provider.id, root),
    }
  }

  private callContextOf(
    provider: LanguageServerProvider,
    root: string,
    languageId: LanguageId | undefined,
    signal: AbortSignal,
  ): ProviderCallContext {
    return {
      root,
      ...(languageId === undefined ? {} : { languageId }),
      providerId: provider.id,
      signal,
      log: (level, message) => this.log(level === 'debug' ? 'debug' : 'warn', `[lsp:${provider.id}] ${message}`),
    }
  }
}

// ─────────────────────────────── HTTP 层 ───────────────────────────────

/**
 * 注册外部只读文档端点路由（POST JSON）。
 *
 * 与 Feature / 设置 / 状态端点共用 `gateRoute` 与 `readJsonBody` 限长；不额外
 * 声明鉴权（沿用宿主默认 `auth: 'required'`）。返回卸载函数。
 */
export function registerLanguageDocumentRoutes(
  webServer: WebServerRouteLike,
  endpoint: LanguageDocumentEndpoint,
): () => void {
  return webServer.register({
    kind: 'exact',
    path: LANGUAGE_DOCUMENT_ROUTE,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        if (!gateRoute(req, res, webServer.host)) return
        const body = await readJsonBody(req, res)
        if (body === undefined) return
        if (!isRecord(body.value)) {
          sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' })
          return
        }
        sendJson(res, 200, await endpoint.handle(body.value as unknown as LanguageDocumentRequestInput))
      })().catch(() => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
        else res.end()
      })
    },
  })
}
