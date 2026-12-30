/**
 * 一个语言服务会话（`(providerId, root, languageId?)`）：进程、握手、文档同步、请求/取消、
 * 诊断缓存与退出清理。
 *
 * - 进程只经注入的 `ExecutionPort.start` 启动（本文件不 spawn）；
 * - `start()` 幂等并共享同一个 Promise（并发请求只握手一次）；失败后会话作废，由引擎
 *   移出注册表，下一次请求新建会话重试；
 * - 每次 feature 请求都挂 caller signal 与引擎 `requestTimeoutMs`；`initialize` 使用
 *   独立的 `initializeTimeoutMs`。取消/超时发
 *   `$/cancelRequest`、摘监听、清定时器，再以带 providerId 的 ProviderError 结算；
 * - 进程退出 / 崩溃：所有 pending 请求以 `provider-exited` 拒绝、清诊断与文档状态、
 *   通知引擎移除会话（下次请求重新拉起）。
 */
import path from 'node:path'
import type {
  CodeActionRequest,
  DiagnosticsRequest,
  ExecutionHandle,
  ExecutionPort,
  ExecutionResult,
  FeatureId,
  FeatureRef,
  FeatureRequest,
  FeatureResponse,
  LanguageId,
  LanguageServerProvider,
  LanguageServerResolveContext,
  ProviderCallContext,
  ProviderDiagnostic,
  ProviderErrorDomain,
  ProviderFailure,
  ProviderId,
  SemanticTokensLegend,
  WorkspaceEdit,
  WorkspaceEditPreview,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  ProviderError,
  isRecord,
  validateFeatureRequest,
  validateFeatureResponse,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  diagnosticsSupportMode,
  effectiveFeaturesFromServer,
  FEATURE_LSP_METHODS,
  buildInitializeParams,
  semanticTokensLegendFromCapabilities,
  serverExecuteCommands,
  serverSupportsCodeActionResolve,
} from './capabilities.js'
import type { PullDiagnosticsReport } from './convert.js'
import {
  LspConversionError,
  codeActionToLsp,
  convertFeatureResult,
  convertPublishDiagnosticsParams,
  convertPullDiagnosticsResponse,
  convertWorkspaceEdit,
} from './convert.js'
import { buildFeatureParams } from './params.js'
import type { JsonRpcOutcome, JsonRpcRequest, JsonRpcRequestReply } from './protocol.js'
import { JsonRpcConnection, LspFrameParser } from './protocol.js'
import { configurationValueOf } from './settings.js'
import { fromLspUri, rootPathOf, rootUriOf, toLspUri } from './uri.js'
import { validateFeatureDocument } from '../kernel.js'
import type { LanguageFeatureDocument } from '../kernel.js'
import { createSeenUris } from '../document-content.js'

/**
 * 文档源：读原始文本与（可选）版本号；uri 是请求传入的原始 URI。
 *
 * 注意：LSP 的 `textDocument.version` 必须落在 32 位有符号整数内且单调递增，
 * 会话使用自己的本地计数器（1,2,3…），不把 `versionOf` 的返回值直接发给服务端
 * （外部时间戳 / 毫秒值会超出 int32）。`versionOf` 仅为兼容旧源保留。
 */
export interface LspDocumentSource {
  /**
   * 读取 `uri`（请求传入的工作区相对 URI）的原始文本；`root` 为本会话的请求根
   * （多根工作区各会话按自己的 `ctx.root` 读文件；省略时源可退回默认根）。
   */
  readFile(uri: string, root?: string): Promise<string | undefined>
  versionOf?(uri: string, root?: string): Promise<number | undefined>
}

/** 服务端 `workspace/applyEdit` 的宿主回执（经 WorkspaceEdit 网关应用后返回）。 */
export interface LspApplyEditResult {
  readonly applied: boolean
  readonly failureReason?: string
  /** 应用成功的预览（供触发命令的编辑器刷新缓冲区；不写进 LSP 回执）。 */
  readonly preview?: WorkspaceEditPreview
}

/** 会话构造选项（由引擎注入；也可直接 new LspSession 做单测）。 */
export interface LspSessionOptions {
  readonly provider: LanguageServerProvider
  readonly execution: ExecutionPort
  readonly root: string
  readonly languageId?: LanguageId | undefined
  /** 服务端 stderr / 生命周期日志（默认静默；引擎传触发请求的 ctx.log）。 */
  readonly log?: ProviderCallContext['log'] | undefined
  /** `LanguageServerResolveContext.platform`（默认 `process.platform`）。 */
  readonly platform?: string | undefined
  /** `LanguageServerResolveContext.env`（默认 `process.env`）。 */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** 宿主注入的设置解析（进 resolveServer 上下文；`workspace/configuration` 兜底）。 */
  readonly settingsFor?:
    | ((
        provider: LanguageServerProvider,
        root?: string,
      ) => Promise<Readonly<Record<string, unknown>>>)
    | undefined
  readonly documents?: LspDocumentSource | undefined
  /** 只在为 true 时向服务端声明 completion snippetSupport。 */
  readonly snippetSupport?: boolean | undefined
  /** 单次普通请求的引擎兜底超时（默认 30000ms；<=0 或 Infinity 关闭）。 */
  readonly requestTimeoutMs?: number | undefined
  /**
   * 启动握手 `initialize` 的兜底超时（默认 120000ms；<=0 或 Infinity 关闭）。
   *
   * 首次导入大项目或语言服务恢复工作区时，握手可能明显慢于普通请求；与普通
   * feature 请求分开计时，避免把正常启动误杀在 30 秒。
   */
  readonly initializeTimeoutMs?: number | undefined
  /** 握手成功后的有效能力回调：`provider.features ∩ 服务端 capabilities`。 */
  readonly onCapabilities?:
    | ((providerId: ProviderId, effective: readonly FeatureRef[], serverCapabilities: unknown) => void)
    | undefined
  /** 会话停止（退出/崩溃/销毁/启动失败）时回调一次（引擎用来移出注册表并留存诊断）。 */
  readonly onStopped?: ((info: LspSessionStopInfo | undefined) => void) | undefined
  /**
   * 首次启动时 `resolveServer` 返回空（缺受管产物）后的自动安装钩子。
   * 返回 true = 尝试过自动安装，调用方会再 `resolveServer` 一次；失败应抛
   * `ProviderError`（由引擎记录为可读失败）。无此钩子保持旧行为。
   */
  readonly autoInstall?:
    | ((
        provider: LanguageServerProvider,
        context: LanguageServerResolveContext,
      ) => Promise<boolean> | boolean)
    | undefined
  /**
   * 服务端请求 `workspace/applyEdit` 时的宿主应用钩子（经 WorkspaceEdit 网关
   * 预览 / 原子应用）。缺省时回 `applied:false`（不声明能应用却假装成功）。
   */
  readonly applyEdit?:
    | ((edit: WorkspaceEdit, context: { readonly root: string }) => Promise<LspApplyEditResult>)
    | undefined
}

/** 会话状态。 */
export type LspSessionState = 'idle' | 'starting' | 'ready' | 'failed' | 'stopped'

/**
 * 会话停止信息（`onStopped` 的入参；旧的无参回调仍兼容）。
 *
 * - `disposed`：宿主主动 dispose / 空闲回收（不是失败）；
 * - `failed`：启动 / 握手失败（`failure` 是归一后的 ProviderError.failure）；
 * - `exited`：进程在会话仍可用时意外退出（`failure.code='provider-exited'`）。
 */
export interface LspSessionStopInfo {
  readonly reason: 'disposed' | 'failed' | 'exited'
  readonly failure?: ProviderFailure
}

interface OpenDocument {
  readonly uri: string
  readonly languageId: string
  version: number
  text: string
}

/** 最近一次 overlay 的文档内容（也就是客户端缓冲区当前内容；按 LSP uri 存）。 */
interface OverlayDocument {
  readonly uri: string
  text: string
  /** 客户端给的文档版本（仅用于判断「版本变化」；不直接作为 LSP version）。 */
  version: number | undefined
}

/** LSP `integer` 上限：文档版本绝不能超过它（否则 jdtls/Gson 等会报错）。 */
export const MAX_LSP_DOCUMENT_VERSION = 2_147_483_647

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_INITIALIZE_TIMEOUT_MS = 120_000
const STDERR_TAIL_LIMIT = 20
const STDERR_LINE_LIMIT = 500
const EXIT_WAIT_MS = 500

/** 一个语言服务会话。 */
export class LspSession {
  readonly providerId: ProviderId
  readonly root: string
  readonly languageId: LanguageId | undefined

  private readonly provider: LanguageServerProvider
  private readonly execution: ExecutionPort
  private readonly documents: LspDocumentSource | undefined
  private readonly options: LspSessionOptions
  private readonly log: ProviderCallContext['log']
  private readonly platform: string
  private readonly env: Readonly<Record<string, string | undefined>>
  private readonly requestTimeoutMs: number
  private readonly initializeTimeoutMs: number
  private readonly onCapabilities: LspSessionOptions['onCapabilities']
  private readonly onStopped: LspSessionOptions['onStopped']
  private readonly rootUri: string
  private readonly rootPath: string
  private readonly workspaceName: string
  private readonly abortController = new AbortController()
  private readonly parser = new LspFrameParser()
  private readonly openDocs = new Map<string, OpenDocument>()
  /**
   * 已由 overlay 同步过的文档：内容优先于磁盘，并且无 document 的后续请求仍用最近
   * overlay，直到会话关闭 / 退出 / dispose。清理由 {@link cleanupLocal} 负责。
   */
  private readonly overlayDocs = new Map<string, OverlayDocument>()
  /**
   * 本会话语言服务返回过的 URI（外部只读文档许可清单的来源一）。
   *
   * 记录放在会话实例上而不是引擎上：服务重启 / 会话结束时对象被丢弃，记录自然
   * 清空 —— 不做跨会话缓存（ADR-0028）。
   */
  private readonly seenUris = createSeenUris()
  /** 会话本地 LSP 文档版本计数器（1,2,3…，<= MAX_LSP_DOCUMENT_VERSION）。 */
  private documentVersion = 0
  private readonly diagnostics = new Map<string, readonly ProviderDiagnostic[]>()
  private readonly pullDiagnostics = new Map<string, readonly ProviderDiagnostic[]>()
  /** 本会话经 `workspace/applyEdit` 成功应用的预览（有界；供命令结果回传刷新）。 */
  private readonly appliedEdits: WorkspaceEditPreview[] = []
  private readonly unsubscribers: (() => void)[] = []
  private readonly stderrTail: string[] = []
  /** 文档同步串行队列：并发请求不能同时 didOpen 同一文档（否则会发多次 didOpen）。 */
  private syncQueue: Promise<unknown> = Promise.resolve()
  private stderrRemainder = ''
  private baseSettings: Readonly<Record<string, unknown>> = {}
  private launchSettings: Readonly<Record<string, unknown>> = {}
  private handle: ExecutionHandle | undefined
  private connection: JsonRpcConnection | undefined
  private startPromise: Promise<void> | undefined
  private currentState: LspSessionState = 'idle'
  private serverCapabilities: Record<string, unknown> | undefined
  private semanticTokensLegend: SemanticTokensLegend | undefined
  private effective: readonly FeatureRef[] = []
  private pid: number | undefined
  private disposed = false
  private exitHandled = false
  private stoppedNotified = false
  private stopInfo: LspSessionStopInfo | undefined

  constructor(options: LspSessionOptions) {
    this.options = options
    this.provider = options.provider
    this.providerId = options.provider.id
    this.execution = options.execution
    this.root = options.root
    this.languageId = options.languageId
    this.documents = options.documents
    this.log = options.log ?? (() => {})
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS
    this.onCapabilities = options.onCapabilities
    this.onStopped = options.onStopped
    this.rootUri = rootUriOf(options.root)
    this.rootPath = rootPathOf(options.root)
    this.workspaceName = path.basename(this.rootPath) || this.rootPath
  }

  /** 当前状态。 */
  state(): LspSessionState {
    return this.currentState
  }

  /** 握手后的有效能力（拷贝）。 */
  effectiveFeatures(): readonly FeatureRef[] {
    return this.effective.map((ref) => ({ id: ref.id, version: ref.version }))
  }

  /** 握手后的服务端 capabilities（拷贝；未握手为 undefined）。 */
  serverCapabilitiesSnapshot(): Record<string, unknown> | undefined {
    return this.serverCapabilities === undefined ? undefined : { ...this.serverCapabilities }
  }

  /** 进程 pid（执行底座提供时）。 */
  pidValue(): number | undefined {
    return this.pid
  }

  /** 本会话语言服务返回过这个 URI 吗（外部只读文档许可清单的来源一）。 */
  hasSeenUri(uri: string): boolean {
    return this.seenUris.has(uri)
  }

  /** 这个外部文档当前是否在服务端打开（用于文档内位置请求的前置校验）。 */
  hasDocument(uri: string): boolean {
    return this.openDocs.has(toLspUri(this.root, uri))
  }

  /**
   * 把刚读到的外部只读文档正文同步给服务端（同一个 URI + 同一份文本）。
   *
   * 首次 didOpen、后续文本变化 didChange；overlay 同时进 `overlayDocs`，之后不带
   * `document` 的 feature 请求继续使用这份文本（不回落读盘）。由同步队列串行，
   * 不会与并发 feature 请求重复 didOpen。
   */
  openDocument(uri: string, text: string): Promise<void> {
    return this.enqueueSync(() => {
      const connection = this.activeConnection()
      const lspUri = toLspUri(this.root, uri)
      this.syncOverlayDocument(connection, lspUri, uri, this.mappedLanguageId(), text, undefined)
    })
  }

  /**
   * 关闭一份外部文档：发 `didClose`、清 overlay 与该 URI 的诊断缓存。
   *
   * @returns 确实发过 didClose 时为 true；本来没打开返回 false。
   */
  closeDocument(uri: string): Promise<boolean> {
    return this.enqueueSync(() => {
      const connection = this.activeConnection()
      const lspUri = toLspUri(this.root, uri)
      const existing = this.openDocs.get(lspUri)
      if (existing === undefined) {
        this.overlayDocs.delete(lspUri)
        return false
      }
      connection.notify('textDocument/didClose', { textDocument: { uri: lspUri } })
      this.openDocs.delete(lspUri)
      this.overlayDocs.delete(lspUri)
      const dtoUri = fromLspUri(this.root, lspUri)
      this.diagnostics.delete(dtoUri)
      this.pullDiagnostics.delete(dtoUri)
      return true
    })
  }

  /**
   * 发一条 provider 私有的 LSP 请求（由 provider 在 `documentProtocols` 里声明）。
   *
   * 与 feature 请求共用取消信号、兜底超时与错误归一；不经过 Feature Catalog，
   * 也不做文档同步（调用方负责前置条件）。
   */
  async customRequest(method: string, params: unknown, ctx: ProviderCallContext): Promise<unknown> {
    const providerId = this.providerId
    const connection = this.activeConnection()
    if (ctx.signal.aborted) throw cancelledError(providerId, `"${method}" request`)
    const outcome = await connection.request(method, params, {
      signal: ctx.signal,
      timeoutMs: this.requestTimeoutMs,
    })
    if (!outcome.ok) throw outcomeError(providerId, method, outcome, this.logTailText())
    return outcome.result
  }

  /**
   * 启动并初始化（幂等：并发调用共享同一个 Promise）。
   *
   * 成功：状态 ready、有效能力收窄并触发一次 onCapabilities；失败：状态 failed、
   * 进程/连接已清理、会话不可复用（引擎已移除，下一次请求会重新 new）。
   */
  start(): Promise<void> {
    if (this.startPromise === undefined) this.startPromise = this.doStart()
    return this.startPromise
  }

  /**
   * 发一个 feature 请求。
   *
   * 调用前必须已 `start()` 成功且 feature 在有效能力内（引擎负责能力检查）；这里再做
   * 请求形状校验、文档同步、取消/超时与结果转换/自检。
   */
  async request<K extends FeatureId>(
    feature: K,
    version: number,
    request: FeatureRequest<K>,
    ctx: ProviderCallContext,
    document?: LanguageFeatureDocument,
  ): Promise<FeatureResponse<K>> {
    const providerId = this.providerId
    const connection = this.activeConnection()
    const requestProblem = validateFeatureRequest(feature, version, request)
    if (requestProblem !== undefined) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `invalid "${String(feature)}" request: ${requestProblem}`,
      })
    }
    const documentProblem = validateFeatureDocument(document, request)
    if (documentProblem !== undefined) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `invalid document overlay for "${String(feature)}": ${documentProblem}`,
      })
    }
    if (ctx.signal.aborted) throw cancelledError(providerId, `"${String(feature)}" request`)
    if (!this.effective.some((ref) => ref.id === feature)) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'unsupported',
        message: `language server for "${providerId}" does not support feature "${String(feature)}"`,
      })
    }

    try {
      if (feature === 'diagnostics') {
        return (await this.requestDiagnostics(
          connection,
          request as unknown as DiagnosticsRequest,
          ctx,
          document,
        )) as FeatureResponse<K>
      }
      const resolveAction =
        feature === 'codeActions' ? (request as unknown as CodeActionRequest).resolve : undefined
      if (resolveAction !== undefined && !serverSupportsCodeActionResolve(this.serverCapabilities)) {
        throw new ProviderError({
          providerId,
          domain: 'lsp',
          code: 'unsupported',
          message: `language server for "${providerId}" does not support codeAction/resolve`,
        })
      }
      const rawUri = (request as { readonly uri?: unknown }).uri
      const uri = typeof rawUri === 'string' ? rawUri : undefined
      /*
       * 非 `file:` 的虚拟文档由服务端自己持有内容（如类源码），没有东西可
       * didOpen / 读盘；跳过同步，直接把原 URI 发给服务端。
       */
      const lspUri =
        uri === undefined ? undefined : isVirtualDocumentUri(uri) ? uri : await this.syncDocument(connection, uri, document)
      let params: unknown
      if (resolveAction === undefined) {
        try {
          params = buildFeatureParams(feature, request, {
            root: this.root,
            ...(lspUri === undefined ? {} : { lspUri }),
          })
        } catch (error) {
          // 请求参数无法映射（例如层级条目的 kind 不可还原）属于调用方输入问题，
          // 归为可读 invalid-request，而不是把本地映射错误记成服务端 provider-failed。
          throw new ProviderError({
            providerId,
            domain: 'lsp',
            code: 'invalid-request',
            message: `invalid "${String(feature)}" request: ${messageOf(error)}`,
            cause: error,
          })
        }
      } else {
        params = codeActionToLsp(resolveAction)
      }
      const method = resolveAction === undefined ? FEATURE_LSP_METHODS[feature] : 'codeAction/resolve'
      const outcome = await connection.request(method, params, {
        signal: ctx.signal,
        timeoutMs: this.requestTimeoutMs,
      })
      if (!outcome.ok) throw outcomeError(providerId, method, outcome, this.logTailText())
      const rawResult =
        resolveAction === undefined
          ? outcome.result
          : outcome.result === null || outcome.result === undefined
            ? []
            : [outcome.result]
      let converted: FeatureResponse<K>
      try {
        converted = convertFeatureResult(feature, rawResult, {
          root: this.root,
          ...(uri === undefined ? {} : { uri }),
          ...(feature === 'semanticTokens' && this.semanticTokensLegend !== undefined
            ? { semanticTokensLegend: this.semanticTokensLegend }
            : {}),
        })
      } catch (error) {
        if (error instanceof LspConversionError) {
          throw new ProviderError({
            providerId,
            domain: 'lsp',
            code: 'invalid-response',
            message: `language server for "${providerId}" returned an invalid "${String(feature)}" result: ${error.message}`,
            cause: error,
          })
        }
        throw error
      }
      const responseProblem = validateFeatureResponse(feature, version, converted)
      if (responseProblem !== undefined) {
        throw new ProviderError({
          providerId,
          domain: 'lsp',
          code: 'invalid-response',
          message: `language server for "${providerId}" returned an invalid "${String(feature)}" response: ${responseProblem}`,
        })
      }
      this.rememberFeatureUris(feature, converted)
      return converted
    } catch (error) {
      const normalized = normalizeError(error, providerId, 'provider-failed')
      this.log('warn', `[lsp] ${String(feature)} failed for "${providerId}": ${normalized.failure.message}`)
      throw normalized
    }
  }

  /**
   * 发送一条 provider 声明的原始 LSP 请求（超时 / 取消 / 退出语义与 feature 相同）。
   *
   * 只应由引擎在确认 provider 声明了对应操作后调用；参数与结果转换/能力判断在
   * 调用方（provider 的 `operations` 声明）完成。
   */
  async rawRequest(method: string, params: unknown, ctx: ProviderCallContext): Promise<unknown> {
    const providerId = this.providerId
    const connection = this.activeConnection()
    if (ctx.signal.aborted) throw cancelledError(providerId, `"${method}"`)
    try {
      const outcome = await connection.request(method, params, {
        signal: ctx.signal,
        timeoutMs: this.requestTimeoutMs,
      })
      if (!outcome.ok) throw outcomeError(providerId, method, outcome, this.logTailText())
      return outcome.result
    } catch (error) {
      const normalized = normalizeError(error, providerId, 'provider-failed')
      this.log('warn', `[lsp] "${method}" failed for "${providerId}": ${normalized.failure.message}`)
      throw normalized
    }
  }

  /**
   * 执行服务端声明的 `workspace/executeCommand`。
   *
   * 只允许 `initialize` 回报的 `executeCommandProvider.commands` 里的命令（未声明的
   * 命令不发请求，直接 unsupported 并带可读说明）。命令执行期间服务端可能发
   * `workspace/applyEdit`：本会话的 `applyEdit` 钩子会经 WorkspaceEdit 网关应用，
   * 成功后的预览随本次结果返回，调用方据此刷新编辑器缓冲区。
   */
  async executeCommand(
    command: string,
    args: readonly unknown[],
    ctx: ProviderCallContext,
  ): Promise<{ readonly result: unknown; readonly appliedEdits: readonly WorkspaceEditPreview[] }> {
    const providerId = this.providerId
    this.activeConnection()
    if (typeof command !== 'string' || command.trim() === '') {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: 'workspace/executeCommand requires a non-empty command id',
      })
    }
    if (ctx.signal.aborted) throw cancelledError(providerId, `command "${command}"`)
    const advertised = serverExecuteCommands(this.serverCapabilities)
    if (!advertised.includes(command)) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'unsupported',
        message: `language server for "${providerId}" does not advertise command "${command}"`,
      })
    }
    try {
      const before = this.appliedEdits.length
      const result = await this.rawRequest(
        'workspace/executeCommand',
        { command, arguments: [...args] },
        ctx,
      )
      return { result, appliedEdits: this.appliedEdits.slice(before) }
    } catch (error) {
      const normalized = normalizeError(error, providerId, 'provider-failed')
      this.log('warn', `[lsp] executeCommand "${command}" failed for "${providerId}": ${normalized.failure.message}`)
      throw normalized
    }
  }

  /**
   * 销毁会话：中止握手、关闭 stdin、取消/杀死进程、结算全部 pending、清缓存。
   * 可重复调用。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.stopInfo === undefined) this.stopInfo = { reason: 'disposed' }
    this.currentState = 'stopped'
    this.abortController.abort()
    const pendingStart = this.startPromise
    if (pendingStart !== undefined) await waitSettled(pendingStart, EXIT_WAIT_MS)
    await this.teardown()
  }

  // ───────────────────────────── 启动 / 握手 ─────────────────────────────

  private async doStart(): Promise<void> {
    const providerId = this.providerId
    const provider = this.provider
    this.currentState = 'starting'
    try {
      if (this.disposed) throw cancelledError(providerId, 'language server startup')

      // 1. 宿主设置（给 resolveServer 的 context.settings）
      let providedSettings: Readonly<Record<string, unknown>> = {}
      if (this.options.settingsFor !== undefined) {
        try {
          providedSettings = await this.options.settingsFor(provider, this.root)
        } catch (error) {
          throw providerError(providerId, 'provider-failed', `settingsFor failed: ${messageOf(error)}`, error)
        }
      }
      if (this.disposed) throw cancelledError(providerId, 'language server startup')
      this.baseSettings = providedSettings

      // 2. provider 定位服务端（只定位；进程由 ExecutionPort 启动）
      let launch: Awaited<ReturnType<LanguageServerProvider['resolveServer']>> | undefined
      const resolveContext: LanguageServerResolveContext = {
        root: this.root,
        ...(this.languageId === undefined ? {} : { languageId: this.languageId }),
        providerId,
        signal: this.abortController.signal,
        log: this.log,
        platform: this.platform,
        env: this.env,
        settings: this.baseSettings,
      }
      try {
        launch = await provider.resolveServer(resolveContext)
      } catch (error) {
        throw normalizeError(error, providerId, 'provider-failed')
      }
      if ((launch === undefined || launch === null) && this.options.autoInstall !== undefined) {
        let installed = false
        try {
          installed = await this.options.autoInstall(provider, resolveContext)
        } catch (error) {
          throw normalizeError(error, providerId, 'provider-failed')
        }
        if (installed) {
          if (this.disposed) throw cancelledError(providerId, 'language server startup')
          try {
            launch = await provider.resolveServer(resolveContext)
          } catch (error) {
            throw normalizeError(error, providerId, 'provider-failed')
          }
        }
      }
      if (launch === undefined || launch === null) {
        throw new ProviderError({
          providerId,
          domain: 'lsp',
          code: 'not-installed',
          message: `language server provider "${providerId}" is not installed or not available`,
        })
      }
      if (!isRecord(launch) || typeof launch.command !== 'string' || launch.command.trim() === '') {
        throw providerError(
          providerId,
          'provider-failed',
          `language server provider "${providerId}" returned an invalid launch spec (missing command)`,
        )
      }
      if (launch.transport !== undefined && launch.transport !== 'stdio') {
        throw providerError(
          providerId,
          'unsupported',
          `language server provider "${providerId}" requested transport "${String(launch.transport)}"; only stdio is supported`,
        )
      }
      if (this.disposed) throw cancelledError(providerId, 'language server startup')
      this.launchSpec = launch
      this.launchSettings = isRecord(launch.settings) ? launch.settings : {}

      // 3. 经 ExecutionPort 启动进程
      const args = Array.isArray(launch.args) ? launch.args.map((arg) => String(arg)) : []
      const env = mergeEnv(process.env, this.options.env, launch.env)
      let handle: ExecutionHandle
      try {
        handle = await this.execution.start({
          providerId,
          command: launch.command,
          args,
          cwd: launch.cwd ?? this.rootPath,
          env,
          purpose: 'language-server',
        })
      } catch (error) {
        throw normalizeError(error, providerId, 'provider-failed')
      }
      if (this.disposed) {
        await closeHandle(handle)
        throw cancelledError(providerId, 'language server startup')
      }
      this.handle = handle
      this.pid = handle.pid
      if (typeof handle.write !== 'function' || typeof handle.onStdout !== 'function') {
        throw providerError(
          providerId,
          'provider-failed',
          `execution handle for "${providerId}" does not expose stdio (write/onStdout)`,
        )
      }

      // 4. 连接：stdout 帧 → dispatch；stdin 写帧；进程退出 → 结算 pending
      const connection = new JsonRpcConnection({
        send: (frame) => {
          const target = this.handle
          if (target === undefined || target.write === undefined) throw new Error('the language server has no writable stdin')
          return target.write(frame)
        },
        onRequest: (request) => this.handleServerRequest(request),
        onNotification: (method, params) => this.handleNotification(method, params),
      })
      this.connection = connection
      this.unsubscribers.push(
        handle.onStdout((chunk) => {
          this.onStdout(chunk)
        }),
      )
      if (typeof handle.onStderr === 'function') {
        this.unsubscribers.push(
          handle.onStderr((chunk) => {
            this.onStderr(chunk)
          }),
        )
      }
      void handle.result.then(
        (result) => {
          this.handleExit(result)
        },
        (error: unknown) => {
          this.handleExit({ exitCode: null, stdout: '', stderr: messageOf(error), durationMs: 0 })
        },
      )

      // 5. initialize 握手（受独立的启动超时与销毁约束）
      const initParams = buildInitializeParams({
        rootUri: this.rootUri,
        rootPath: this.rootPath,
        workspaceName: this.workspaceName,
        ...(this.options.snippetSupport === undefined ? {} : { snippetSupport: this.options.snippetSupport }),
        ...(launch.initializationOptions === undefined ? {} : { initializationOptions: launch.initializationOptions }),
      })
      const outcome = await connection.request('initialize', initParams, { timeoutMs: this.initializeTimeoutMs })
      if (!outcome.ok) throw outcomeError(providerId, 'initialize', outcome, this.logTailText())
      if (!isRecord(outcome.result)) {
        throw providerError(providerId, 'invalid-response', 'initialize result must be an object')
      }
      const capabilities = isRecord(outcome.result.capabilities) ? { ...outcome.result.capabilities } : {}
      this.serverCapabilities = capabilities
      // ADR-0037：legend 只在握手时来自服务端 capabilities，随 semanticTokens 结果附加。
      this.semanticTokensLegend = semanticTokensLegendFromCapabilities(capabilities)
      this.effective = effectiveFeaturesFromServer(provider.features, capabilities, { publishDiagnostics: true })
      connection.notify('initialized', {})
      this.currentState = 'ready'
      this.log(
        'debug',
        `[lsp] "${providerId}" initialized (pid ${String(this.pid ?? 'unknown')}): ${String(this.effective.length)}/${String(provider.features.length)} declared features supported`,
      )
      if (this.onCapabilities !== undefined) {
        try {
          this.onCapabilities(this.providerId, this.effectiveFeatures(), { ...capabilities })
        } catch (error) {
          this.log('warn', `[lsp] onCapabilities callback for "${providerId}" failed: ${messageOf(error)}`)
        }
      }
    } catch (error) {
      const failure = normalizeError(error, providerId, 'provider-failed')
      this.markFailedUnlessStopped()
      if (this.stopInfo === undefined) {
        this.stopInfo = { reason: 'failed', failure: failure.failure }
      }
      await this.teardown()
      throw failure
    }
  }

  private markFailedUnlessStopped(): void {
    if (this.currentState !== 'stopped') this.currentState = 'failed'
  }

  // ───────────────────────────── 文档同步 ─────────────────────────────

  /**
   * 请求前同步文档（首次 didOpen 全量；内容变化 didChange 全量）。
   *
   * 优先级：请求带 `document`（编辑器当前 buffer）> 该 uri 曾经用过的最近 overlay
   * > `LspDocumentSource` 读磁盘。overlay 只进会话内存（不写磁盘、不改文档源），
   * 并在会话退出 / dispose 时随 openDocs 一起清空；从未 overlay 过的 uri 保持旧行为。
   *
   * - 没有 documents 源：首次以空文本 didOpen（不报错，服务端可继续按空文档工作）；
   * - 有 documents 源但读不到：若曾打开则 didClose 并清该 uri 的诊断缓存，然后抛可读
   *   `document-not-found`（不向服务端发送空文档冒充真实内容）；
   * - version：由会话本地计数器给出（1,2,3…，<= int32 上限），不直接使用
   *   `versionOf`（可能是毫秒时间戳）或客户端 `document.version`（可能过大）；
   *   `document.version` 只作为「版本变化」信号参与是否需要 didChange 的判断。
   */
  private syncDocument(
    connection: JsonRpcConnection,
    uri: string,
    document?: LanguageFeatureDocument,
  ): Promise<string> {
    const run = this.syncQueue.then(
      () => this.syncDocumentNow(connection, uri, document),
      () => this.syncDocumentNow(connection, uri, document),
    )
    this.syncQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async syncDocumentNow(
    connection: JsonRpcConnection,
    uri: string,
    document?: LanguageFeatureDocument,
  ): Promise<string> {
    const providerId = this.providerId
    const lspUri = toLspUri(this.root, uri)
    const existing = this.openDocs.get(lspUri)
    const languageId = this.mappedLanguageId()

    /*
     * overlay：文档内容来自缓冲区。第一次打开后记住它；之后没有 document 的请求
     * 仍用最近 overlay（不能回落到磁盘，否则未保存内容会被旧文件覆盖）。
     */
    if (document !== undefined) {
      return this.syncOverlayDocument(connection, lspUri, uri, languageId, document.text, document.version)
    }
    const overlay = this.overlayDocs.get(lspUri)
    if (overlay !== undefined) {
      return this.syncOverlayDocument(connection, lspUri, uri, languageId, overlay.text, overlay.version)
    }

    if (this.documents === undefined) {
      if (existing === undefined) {
        const opened: OpenDocument = { uri, languageId, version: this.nextDocumentVersion(), text: '' }
        connection.notify('textDocument/didOpen', {
          textDocument: { uri: lspUri, languageId, version: opened.version, text: opened.text },
        })
        this.openDocs.set(lspUri, opened)
      }
      return lspUri
    }

    let content: string | undefined
    try {
      content = await this.documents.readFile(uri, this.root)
    } catch (error) {
      throw providerError(providerId, 'document-failed', `failed to read document "${uri}": ${messageOf(error)}`, error)
    }
    if (content === undefined) {
      if (existing !== undefined) {
        connection.notify('textDocument/didClose', { textDocument: { uri: lspUri } })
        this.openDocs.delete(lspUri)
        const dtoUri = fromLspUri(this.root, lspUri)
        this.diagnostics.delete(dtoUri)
        this.pullDiagnostics.delete(dtoUri)
      }
      throw providerError(providerId, 'document-not-found', `document "${uri}" was not found for language server "${providerId}"`)
    }

    if (existing === undefined) {
      // 不把外部 versionOf（mtime 毫秒等，可能超出 int32）放进 LSP 版本。
      const openVersion = this.nextDocumentVersion()
      connection.notify('textDocument/didOpen', {
        textDocument: { uri: lspUri, languageId, version: openVersion, text: content },
      })
      this.openDocs.set(lspUri, { uri, languageId, version: openVersion, text: content })
      return lspUri
    }
    if (content !== existing.text) {
      const nextVersion = this.nextDocumentVersion()
      connection.notify('textDocument/didChange', {
        textDocument: { uri: lspUri, version: nextVersion },
        contentChanges: [{ text: content }],
      })
      existing.version = nextVersion
      existing.text = content
    }
    return lspUri
  }

  /**
   * 把 overlay 文本同步给服务端（didOpen / didChange 全量）。
   *
   * 版本规则：LSP version 永远用会话本地计数器（1,2,3…，<= int32 上限），
   * 客户端给的 `requestedVersion` 只用来判断「版本变化」（不能直接把大版本号
   * 发给服务端）。didChange 只在内容或客户端版本变化时发。
   * 该操作在 `syncQueue` 串行链内执行（由 {@link syncDocument} 排队）。
   */
  private syncOverlayDocument(
    connection: JsonRpcConnection,
    lspUri: string,
    uri: string,
    languageId: string,
    text: string,
    requestedVersion: number | undefined,
  ): string {
    const existing = this.openDocs.get(lspUri)
    const overlaid = this.overlayDocs.get(lspUri)
    if (existing === undefined) {
      const openVersion = this.nextDocumentVersion()
      connection.notify('textDocument/didOpen', {
        textDocument: { uri: lspUri, languageId, version: openVersion, text },
      })
      this.openDocs.set(lspUri, { uri, languageId, version: openVersion, text })
      this.overlayDocs.set(lspUri, { uri, text, version: requestedVersion })
      return lspUri
    }
    const versionChanged = requestedVersion !== undefined && requestedVersion !== overlaid?.version
    if (text === existing.text && !versionChanged) {
      // 内容与版本都未变：不发通知，但保持 overlay 记录（后续无 document 的请求继续用）。
      this.overlayDocs.set(lspUri, { uri, text, version: requestedVersion ?? overlaid?.version })
      return lspUri
    }
    const nextVersion = this.nextDocumentVersion()
    connection.notify('textDocument/didChange', {
      textDocument: { uri: lspUri, version: nextVersion },
      contentChanges: [{ text }],
    })
    existing.version = nextVersion
    existing.text = text
    this.overlayDocs.set(lspUri, { uri, text, version: requestedVersion ?? overlaid?.version })
    return lspUri
  }

  /**
   * 下一个 LSP 文档版本：会话内全局单调递增，从 1 开始，硬上限 int32 最大值。
   * （达到上限后保持最大值；实际会话不可能产生 20 亿次变更。）
   */
  private nextDocumentVersion(): number {
    if (this.documentVersion < MAX_LSP_DOCUMENT_VERSION) this.documentVersion += 1
    return this.documentVersion
  }

  private mappedLanguageId(): string {
    const base = this.languageId ?? this.provider.languages?.[0] ?? 'plaintext'
    const mapped = this.launchSpec?.languageIdMap?.[base]
    return mapped !== undefined && mapped !== '' ? mapped : base
  }

  // ───────────────────────────── 诊断 ─────────────────────────────

  private async requestDiagnostics(
    connection: JsonRpcConnection,
    request: DiagnosticsRequest,
    ctx: ProviderCallContext,
    document?: LanguageFeatureDocument,
  ): Promise<ProviderDiagnostic[]> {
    const providerId = this.providerId
    const mode = diagnosticsSupportMode(this.serverCapabilities ?? {}, true)
    if (mode === 'unsupported') {
      throw providerError(
        providerId,
        'unsupported',
        `language server for "${providerId}" supports neither pull nor push diagnostics`,
      )
    }
    const lspUri = await this.syncDocument(connection, request.uri, document)
    const dtoUri = fromLspUri(this.root, lspUri)

    if (mode === 'pull') {
      const outcome = await connection.request(
        'textDocument/diagnostic',
        { textDocument: { uri: lspUri } },
        { signal: ctx.signal, timeoutMs: this.requestTimeoutMs },
      )
      if (!outcome.ok) throw outcomeError(providerId, 'textDocument/diagnostic', outcome, this.logTailText())
      let report: PullDiagnosticsReport
      try {
        report = convertPullDiagnosticsResponse(outcome.result, dtoUri, this.root)
      } catch (error) {
        if (error instanceof LspConversionError) {
          throw providerError(
            providerId,
            'invalid-response',
            `language server for "${providerId}" returned an invalid diagnostics result: ${error.message}`,
            error,
          )
        }
        throw error
      }
      if (report.kind === 'full') {
        this.pullDiagnostics.set(dtoUri, [...report.items])
        return [...report.items]
      }
      return [...(this.pullDiagnostics.get(dtoUri) ?? this.diagnostics.get(dtoUri) ?? [])]
    }

    // 只支持 push：返回缓存（没有缓存 = 空数组，不是 unsupported）
    return [...(this.diagnostics.get(dtoUri) ?? [])]
  }

  private onPublishDiagnostics(params: unknown): void {
    const published = convertPublishDiagnosticsParams(params, this.root)
    if (published === undefined) {
      this.log('warn', `[lsp] ignored a malformed textDocument/publishDiagnostics from "${this.providerId}"`)
      return
    }
    // 外部文档推来的诊断也证明「这个 URI 是语言服务给出的」→ 进许可清单来源一。
    this.seenUris.remember(published.uri)
    for (const diagnostic of published.diagnostics) {
      for (const related of diagnostic.related ?? []) this.seenUris.remember(related.location.uri)
    }
    // 替换语义：同一 URI 的新通知覆盖旧列表（空数组 = 清空）。
    this.diagnostics.set(published.uri, [...published.diagnostics])
  }

  // ───────────────────────────── 服务端 → 客户端 ─────────────────────────────

  private async resolveSettings(): Promise<Readonly<Record<string, unknown>>> {
    try {
      if (typeof this.provider.settingsFor === 'function') return await this.provider.settingsFor(this.resolveContext())
      if (this.options.settingsFor !== undefined) return this.baseSettings
      return this.launchSettings
    } catch (error) {
      this.log('warn', `[lsp] settingsFor for "${this.providerId}" failed: ${messageOf(error)}`)
      return this.baseSettings
    }
  }

  private resolveContext(): LanguageServerResolveContext {
    return {
      root: this.root,
      ...(this.languageId === undefined ? {} : { languageId: this.languageId }),
      providerId: this.providerId,
      signal: this.abortController.signal,
      log: this.log,
      platform: this.platform,
      env: this.env,
      settings: this.baseSettings,
    }
  }

  private async handleServerRequest(request: JsonRpcRequest): Promise<JsonRpcRequestReply> {
    switch (request.method) {
      case 'workspace/applyEdit': {
        if (this.options.applyEdit === undefined) {
          return {
            result: {
              applied: false,
              failureReason: 'workspace edits from the language server are not enabled on this host',
            },
          }
        }
        let edit: WorkspaceEdit | null
        try {
          edit = convertWorkspaceEdit(isRecord(request.params) ? request.params.edit : undefined, this.root)
        } catch (error) {
          return {
            result: {
              applied: false,
              failureReason: `the server workspace edit is invalid: ${messageOf(error)}`,
            },
          }
        }
        if (edit === null) {
          return { result: { applied: false, failureReason: 'the server workspace edit has no changes' } }
        }
        try {
          const applied = await this.options.applyEdit(edit, { root: this.root })
          if (!applied.applied) {
            return {
              result: {
                applied: false,
                failureReason: applied.failureReason ?? 'the workspace edit was rejected',
              },
            }
          }
          if (applied.preview !== undefined) {
            this.appliedEdits.push(applied.preview)
            if (this.appliedEdits.length > 32) {
              this.appliedEdits.splice(0, this.appliedEdits.length - 32)
            }
          }
          return { result: { applied: true } }
        } catch (error) {
          return { result: { applied: false, failureReason: messageOf(error) } }
        }
      }
      case 'workspace/configuration': {
        const items = isRecord(request.params) && Array.isArray(request.params.items) ? request.params.items : []
        const settings = await this.resolveSettings()
        return {
          result: items.map((item) => configurationValueOf(settings, isRecord(item) ? item.section : undefined)),
        }
      }
      case 'workspace/workspaceFolders':
        return { result: [{ uri: this.rootUri, name: this.workspaceName }] }
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
      case 'window/showMessageRequest':
        return { result: null }
      /*
       * typescript-language-server 在 `_typescript.applyRefactoring` 应用编辑后，
       * 会发 `_typescript.rename` 请求唤起客户端的“提取后重命名”交互。DSH 的
       * 重构编辑已经通过 `workspace/applyEdit` 应用；客户端没有这个交互时按
       * 协议回 null（表示“不重命名”），不能让已成功的命令因 -32601 变成失败。
       */
      case '_typescript.rename':
        return { result: null }
      default:
        return {
          error: {
            code: -32601,
            message: `method "${request.method}" is not supported by the DSH language platform`,
          },
        }
    }
  }

  private handleNotification(method: string, params: unknown): void {
    switch (method) {
      case 'textDocument/publishDiagnostics':
        this.onPublishDiagnostics(params)
        return
      case '$/progress':
        return
      case 'window/logMessage': {
        if (isRecord(params) && typeof params.message === 'string') {
          const level = params.type === 1 ? 'warn' : 'debug'
          this.log(level, `[lsp:${this.providerId}] ${params.message}`)
        }
        return
      }
      case 'window/showMessage': {
        if (isRecord(params) && typeof params.message === 'string') {
          const level = params.type === 1 ? 'warn' : 'info'
          this.log(level, `[lsp:${this.providerId}] ${params.message}`)
        }
        return
      }
      case 'telemetry/event':
      case '$/cancelRequest':
        return
      default:
        this.log('debug', `[lsp] ignored notification "${method}" from "${this.providerId}"`)
    }
  }

  // ───────────────────────────── 传输 / 退出 ─────────────────────────────

  private onStdout(chunk: string): void {
    const parsed = this.parser.feed(chunk)
    for (const error of parsed.errors) {
      this.log('warn', `[lsp] dropped a malformed frame from "${this.providerId}" (${error.kind}): ${error.detail}`)
    }
    for (const message of parsed.messages) this.connection?.dispatch(message)
  }

  private onStderr(chunk: string): void {
    const text = this.stderrRemainder + chunk
    const lines = text.split(/\r?\n/u)
    this.stderrRemainder = lines.pop() ?? ''
    if (this.stderrRemainder.length > STDERR_LINE_LIMIT * 4) {
      lines.push(this.stderrRemainder)
      this.stderrRemainder = ''
    }
    for (const raw of lines) {
      const line = raw.trimEnd().slice(0, STDERR_LINE_LIMIT)
      if (line === '') continue
      this.stderrTail.push(line)
      if (this.stderrTail.length > STDERR_TAIL_LIMIT) this.stderrTail.splice(0, this.stderrTail.length - STDERR_TAIL_LIMIT)
      this.log('debug', `[lsp:${this.providerId}] stderr: ${line}`)
    }
  }

  private logTailText(): string | undefined {
    const lines = [...this.stderrTail]
    if (this.stderrRemainder.trim() !== '') lines.push(this.stderrRemainder.trim().slice(0, STDERR_LINE_LIMIT))
    return lines.length === 0 ? undefined : lines.join('\n')
  }

  private activeConnection(): JsonRpcConnection {
    if (this.currentState !== 'ready' || this.connection === undefined || this.connection.isClosed) {
      const tail = this.logTailText()
      throw new ProviderError({
        providerId: this.providerId,
        domain: 'lsp',
        code: 'provider-exited',
        message: `language server session for "${this.providerId}" is not running`,
        ...(tail === undefined ? {} : { logTail: tail }),
      })
    }
    return this.connection
  }

  /** 进程退出 / 崩溃：结算 pending、清状态、通知引擎移除会话。 */
  private handleExit(result: ExecutionResult): void {
    if (this.exitHandled) return
    this.exitHandled = true
    const stateBefore = this.currentState
    const unexpected = !this.disposed && this.stopInfo === undefined
    if (this.currentState !== 'failed' && this.currentState !== 'stopped') this.currentState = 'stopped'
    const detail =
      result.signal !== undefined && result.signal !== ''
        ? `signal ${result.signal}`
        : `exit code ${String(result.exitCode)}`
    const stderrTail = this.logTailText()
    this.handle = undefined
    this.connection?.close(`the language server exited (${detail})`)
    this.connection = undefined
    this.cleanupLocal()
    this.log('debug', `[lsp] "${this.providerId}" exited (${detail})`)
    if (unexpected && stateBefore !== 'failed' && stateBefore !== 'stopped') {
      this.stopInfo = {
        reason: 'exited',
        failure: {
          providerId: this.providerId,
          domain: 'lsp',
          code: 'provider-exited',
          message: `language server provider "${this.providerId}" exited unexpectedly (${detail})`,
          ...(stderrTail === undefined ? {} : { logTail: stderrTail }),
        },
      }
    }
    this.notifyStopped()
  }

  /** 关闭连接/句柄并等待进程退出（启动失败与 dispose 共用；幂等）。 */
  private async teardown(): Promise<void> {
    this.exitHandled = true
    this.abortController.abort()
    const connection = this.connection
    this.connection = undefined
    connection?.close('the language server session was closed')
    this.cleanupLocal()
    const handle = this.handle
    this.handle = undefined
    if (handle !== undefined) await closeHandle(handle)
    this.notifyStopped()
  }

  private cleanupLocal(): void {
    for (const off of this.unsubscribers.splice(0)) {
      try {
        off()
      } catch {
        // 退订失败不影响清理
      }
    }
    this.openDocs.clear()
    this.overlayDocs.clear()
    this.seenUris.clear()
    this.diagnostics.clear()
    this.pullDiagnostics.clear()
    this.appliedEdits.length = 0
    this.semanticTokensLegend = undefined
  }

  /**
   * 把一次成功 feature 响应里的 URI 记进许可清单来源一（有界、会话内）。
   *
   * 与 v1 同口径：位置结果、工作区符号、诊断（含 related）、代码动作的编辑目标。
   */
  private rememberFeatureUris(feature: FeatureId, value: unknown): void {
    const rememberLocation = (location: unknown): void => {
      if (isRecord(location) && typeof location.uri === 'string') this.seenUris.remember(location.uri)
    }
    const rememberDiagnostic = (diagnostic: unknown): void => {
      if (!isRecord(diagnostic)) return
      if (typeof diagnostic.uri === 'string') this.seenUris.remember(diagnostic.uri)
      if (Array.isArray(diagnostic.related)) {
        for (const related of diagnostic.related) {
          if (isRecord(related) && isRecord(related.location)) rememberLocation(related.location)
        }
      }
    }
    switch (feature) {
      case 'definition':
      case 'declaration':
      case 'typeDefinition':
      case 'implementation':
      case 'references':
        if (Array.isArray(value)) for (const item of value) rememberLocation(item)
        return
      case 'workspaceSymbols':
        if (Array.isArray(value)) {
          for (const item of value) {
            if (isRecord(item)) rememberLocation(item.location)
          }
        }
        return
      case 'diagnostics':
        if (Array.isArray(value)) for (const item of value) rememberDiagnostic(item)
        return
      case 'codeActions':
        if (!Array.isArray(value)) return
        for (const action of value) {
          if (!isRecord(action) || !isRecord(action.edit)) continue
          const changes = action.edit.changes
          if (Array.isArray(changes)) {
            for (const change of changes) {
              if (isRecord(change) && typeof change.uri === 'string') this.seenUris.remember(change.uri)
            }
          }
          const operations = action.edit.resourceOperations
          if (Array.isArray(operations)) {
            for (const operation of operations) {
              if (!isRecord(operation)) continue
              for (const key of ['uri', 'oldUri', 'newUri']) {
                if (typeof operation[key] === 'string') this.seenUris.remember(operation[key])
              }
            }
          }
        }
        return
      case 'callHierarchyPrepare':
      case 'typeHierarchyPrepare':
      case 'typeHierarchySupertypes':
      case 'typeHierarchySubtypes':
        if (Array.isArray(value)) {
          for (const item of value) {
            if (isRecord(item) && typeof item.uri === 'string') this.seenUris.remember(item.uri)
          }
        }
        return
      case 'callHierarchyIncomingCalls':
        if (Array.isArray(value)) {
          for (const call of value) {
            if (isRecord(call) && isRecord(call.from) && typeof call.from.uri === 'string') {
              this.seenUris.remember(call.from.uri)
            }
          }
        }
        return
      case 'callHierarchyOutgoingCalls':
        if (Array.isArray(value)) {
          for (const call of value) {
            if (isRecord(call) && isRecord(call.to) && typeof call.to.uri === 'string') {
              this.seenUris.remember(call.to.uri)
            }
          }
        }
        return
      default:
        return
    }
  }

  /** 把一次同步任务串进会话队列（与 `syncDocument` 共用同一条串行链）。 */
  private enqueueSync<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.syncQueue.then(task, task)
    this.syncQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private notifyStopped(): void {
    if (this.stoppedNotified) return
    this.stoppedNotified = true
    try {
      this.onStopped?.(this.stopInfo)
    } catch {
      // 引擎回调失败不影响会话清理
    }
  }

  private launchSpec: Awaited<ReturnType<LanguageServerProvider['resolveServer']>> | undefined
}

// ───────────────────────────── 模块内工具 ─────────────────────────────

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 非 `file:` 的带 scheme URI（如 provider 的虚拟文档）由服务端自己持有内容，不做文档同步。 */
function isVirtualDocumentUri(uri: string): boolean {
  return /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(uri) && !uri.startsWith('file:')
}

function providerError(
  providerId: ProviderId,
  code: string,
  message: string,
  cause?: unknown,
  logTail?: string,
): ProviderError {
  return new ProviderError({
    providerId,
    domain: 'lsp',
    code,
    message,
    ...(cause === undefined ? {} : { cause }),
    ...(logTail === undefined ? {} : { logTail }),
  })
}

function cancelledError(providerId: ProviderId, what: string): ProviderError {
  return new ProviderError({
    providerId,
    domain: 'lsp',
    code: 'cancelled',
    message: `${what} for language server provider "${providerId}" was cancelled`,
  })
}

/** 归一为带 providerId 的 ProviderError（保留 ProviderError 原有的 domain/code/message）。 */
function normalizeError(error: unknown, providerId: ProviderId, fallbackCode: string): ProviderError {
  if (error instanceof ProviderError) {
    if (error.failure.providerId !== undefined) return error
    return new ProviderError({ ...error.failure, providerId })
  }
  return new ProviderError({
    providerId,
    domain: 'lsp',
    code: fallbackCode,
    message: `language server provider "${providerId}": ${messageOf(error)}`,
    ...(error instanceof Error ? { cause: error } : {}),
  })
}

function outcomeError(
  providerId: ProviderId,
  method: string,
  outcome: Exclude<JsonRpcOutcome, { readonly ok: true }>,
  logTail: string | undefined,
): ProviderError {
  const tail: { readonly logTail?: string } = logTail === undefined ? {} : { logTail }
  switch (outcome.kind) {
    case 'cancelled':
      return new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'cancelled',
        message: `"${method}" for language server provider "${providerId}" was cancelled`,
      })
    case 'timeout':
      return new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'timeout',
        message: `"${method}" for language server provider "${providerId}" timed out: ${outcome.error.message}`,
        ...tail,
      })
    case 'exited':
      return new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'provider-exited',
        message: `"${method}" for language server provider "${providerId}" failed: ${outcome.error.message}`,
        ...tail,
      })
    case 'server-error': {
      const code =
        outcome.error.code === -32601
          ? 'unsupported'
          : outcome.error.code === -32800
            ? 'cancelled'
            : outcome.error.code === -32600 || outcome.error.code === -32602
              ? 'invalid-request'
              : 'provider-failed'
      return new ProviderError({
        providerId,
        domain: 'lsp' satisfies ProviderErrorDomain,
        code,
        message: `"${method}" for language server provider "${providerId}" failed: ${outcome.error.message} (JSON-RPC code ${String(outcome.error.code)})`,
        ...tail,
      })
    }
  }
}

function mergeEnv(
  ...sources: readonly (Readonly<Record<string, string | undefined>> | undefined)[]
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const source of sources) {
    if (source === undefined) continue
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) out[key] = value
    }
  }
  return out
}

/** 等 promise settle，最多 ms 毫秒（不抛；定时器 unref 且总会清理）。 */
async function waitSettled(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      promise.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 关闭 stdin、杀进程并等待退出（最多 EXIT_WAIT_MS；不抛）。 */
async function closeHandle(handle: ExecutionHandle): Promise<void> {
  try {
    await handle.close?.()
  } catch {
    // stdin 已关闭
  }
  try {
    handle.cancel()
  } catch {
    // 进程已退出
  }
  await waitSettled(handle.result, EXIT_WAIT_MS)
}
