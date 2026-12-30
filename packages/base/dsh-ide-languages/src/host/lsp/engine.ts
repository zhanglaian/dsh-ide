/**
 * Language Platform v2 —— 语言服务网关实现（`LanguageServerGatewayHandler`）。
 *
 * `LanguageServerEngine` 按 `(providerId, root, languageId?)` 管多个 `LspSession`：
 * - **懒启动**：只有内核把某个 provider 的 feature 请求经网关送进来时才 `start()`；
 * - **握手共享**：同一会话上的并发请求共享同一个 `initialize` Promise；
 * - **多根**：会话按 `(providerId, root, languageId?)` 隔离；同步文档时把会话的
 *   `root` 传给 `LspDocumentSource`，同名 URI 在不同根下读取各自工作区的文件；
 * - **能力收窄**：握手后把 `provider.features ∩ 服务端 capabilities` 经 `onCapabilities`
 *   报给宿主（`attachLspEngine` 会自动调用 `platform.reportProviderHealth`，让
 *   resolver 把服务端不支持的 feature 排除，而不是伪造空结果）；
 * - **失败归属**：所有失败都是带 `providerId` 的 `ProviderError`（domain 'lsp'）：
 *   `unsupported` / `invalid-request` / `invalid-response` / `cancelled` / `timeout` /
 *   `provider-exited` / `provider-failed` / `not-installed`；请求失败不换源；
 * - **退出/重试**：会话进程退出时引擎移除会话，下一次请求重新拉起；握手失败会话作废，
 *   下一次请求重试（不把 provider 标成永久不健康）；握手失败且进程已启动时，先让
 *   provider 的 `recoverStartupFailure` 清理可丢弃缓存，成功则后台自动用新会话重试
 *   一次（即使原调用方已超时取消）；重试不再递归自愈；
 * - **空闲回收**：`idleTimeoutMs`（可选）在最后一个请求完成 N ms 后自动销毁会话
 *   （下次请求再懒启动）。
 */
import type {
  ExecutionPort,
  FeatureId,
  FeatureRef,
  FeatureRequest,
  FeatureResponse,
  LanguageId,
  LanguageServerProvider,
  LanguageServerResolveContext,
  ProviderCallContext,
  ProviderErrorDomain,
  ProviderId,
  WorkspaceEditPreview,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { ProviderError, failureOf } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LanguagePlatform, LanguageServerGatewayHandler } from '../kernel.js'
import { validateFeatureDocument } from '../kernel.js'
import type { LanguageFeatureDocument } from '../kernel.js'
import type { LspDocumentSource, LspSessionOptions, LspSessionStopInfo } from './session.js'
import { LspSession } from './session.js'
import { convertWorkspaceEdit } from './convert.js'
import { toLspUri } from './uri.js'

/** 引擎构造选项。 */
export interface LanguageServerEngineOptions {
  /** 进程只能经它启动（通常来自 `dsh-ide-runs` 的执行底座；测试传 child_process 适配器）。 */
  readonly execution: ExecutionPort
  /** 文档源：请求前读内容做 didOpen/didChange 全量同步；缺省按空文本打开。 */
  readonly documents?: LspDocumentSource
  /** 仅当显式为 true 时向服务端声明 `completion.completionItem.snippetSupport`。 */
  readonly snippetSupport?: boolean
  /** 握手成功回调：provider 声明 ∩ 服务端 capabilities 的有效 feature 与原始 capabilities 对象。 */
  readonly onCapabilities?: (
    providerId: ProviderId,
    effective: readonly FeatureRef[],
    serverCapabilities: unknown,
  ) => void
  /** `LanguageServerResolveContext.platform`（默认 `process.platform`）。 */
  readonly platform?: string
  /** `LanguageServerResolveContext.env`（默认 `process.env`）。 */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** 宿主设置解析：结果进 `resolveServer` 的 `context.settings`，也是 configuration 的兜底。 */
  readonly settingsFor?: (
    provider: LanguageServerProvider,
    root?: string,
  ) => Promise<Readonly<Record<string, unknown>>>
  /** 单次普通请求的引擎兜底超时（默认 30000ms；<=0 / Infinity 关闭）。 */
  readonly requestTimeoutMs?: number
  /**
   * 启动握手 `initialize` 的兜底超时（默认 120000ms；<=0 / Infinity 关闭）。
   *
   * 首次导入大项目或语言服务恢复工作区时，握手可能明显慢于普通请求；与普通
   * 请求分开计时。初始化失败后，引擎会调用 provider 的一次性启动自愈钩子
   * `recoverStartupFailure`（若提供），返回 true 时在同一工作区重试一次。
   */
  readonly initializeTimeoutMs?: number
  /** 空闲回收：最后一个请求完成后超过该毫秒数销毁会话（默认关闭）。 */
  readonly idleTimeoutMs?: number
  /**
   * 首用自动安装钩子：`resolveServer` 因缺受管产物返回空时调用；返回 true 会
   * 重新定位服务器一次。缺省不自动安装（保持旧调用方行为）。
   */
  readonly autoInstall?:
    | ((
        provider: LanguageServerProvider,
        context: LanguageServerResolveContext,
      ) => Promise<boolean> | boolean)
    | undefined
  /**
   * 服务端 `workspace/applyEdit` 的宿主应用钩子（经 WorkspaceEdit 网关）。
   * 省略时对服务端回 `applied:false`，不假装应用成功。
   */
  readonly applyEdit?: LspSessionOptions['applyEdit']
}

/** 显式启动一个语言服务会话所需的输入（引擎自己补 providerId / signal / 日志包装）。 */
export interface LanguageServerStartInput {
  readonly root: string
  readonly languageId?: LanguageId
  readonly log?: ProviderCallContext['log']
}

/** 每个 `(providerId, root)` 的会话日志环容量（行）；超过时丢最旧行。 */
export const LSP_ENGINE_LOG_LIMIT = 200

/** 日志环中单行的最大字符数（超长截断）。 */
export const LSP_ENGINE_LOG_LINE_LIMIT = 2000

/**
 * 最近一次语言服务失败（按 `(providerId, root)` 留存；会话被移除后仍可查询）。
 *
 * 成功重新握手 ready 或显式 `clearFailure` 时清除。`logTail` 取 ProviderError 自带
 * 的尾部，缺省时由引擎日志环最近若干行补齐。
 */
export interface LspFailureRecord {
  readonly providerId: ProviderId
  readonly root: string
  readonly languageId?: LanguageId
  readonly domain: ProviderErrorDomain
  readonly code: string
  readonly message: string
  readonly logTail?: string
  /** 记录时刻（毫秒时间戳）。 */
  readonly at: number
}

/** `sessionStatus` 返回的会话快照。 */
export interface LspSessionStatus {
  readonly providerId: ProviderId
  readonly root: string
  readonly languageId?: LanguageId
  readonly state: 'starting' | 'ready' | 'failed' | 'stopped'
  readonly pid?: number
  readonly effectiveFeatures: readonly FeatureRef[]
  readonly serverCapabilities?: Readonly<Record<string, unknown>>
}

interface SessionEntry {
  readonly key: string
  readonly root: string
  readonly languageId: LanguageId | undefined
  readonly session: LspSession
  idleTimer: ReturnType<typeof setTimeout> | undefined
  /** 在飞请求数：>0 时不触发空闲回收。 */
  active: number
  /**
   * 该会话启动失败后发起的一次性自愈；并发等待者共享同一个 Promise，
   * provider 钩子最多调用一次。
   */
  recovery: Promise<boolean> | undefined
  /**
   * 这次启动失败后是否允许触发自愈。自愈成功后的重试 / 后台重启用 false，
   * 避免重试仍失败时无限清理、反复拉起进程。
   */
  allowStartupRecovery: boolean
}

interface EngineLogLine {
  readonly seq: number
  readonly line: string
}

/**
 * v2 LSP 网关引擎。
 *
 * 管理方法（测试与宿主接线用）：
 * - `disposeProvider(providerId, root?)`：关闭并移除匹配的会话（可按 root 过滤），返回销毁数量；
 * - `disposeAll()`：关闭全部会话；
 * - `sessionStatus(providerId, root?)`：查看某个 provider（可按 root 过滤）最新会话的状态快照，
 *   没有存活/进行中的会话时返回 `undefined`；
 * - `sessionStatuses(providerId?, root?)`：列出全部存活 / 进行中的会话快照（多根共存）；
 * - `recentFailure(providerId, root?)` / `recentFailures(providerId?)`：最近失败记录（失败 /
 *   退出 / 主动 dispose 后仍可查询；成功重新 ready 或 `clearFailure` 后清除）；
 * - `logsOf(providerId, root?)`：最近日志行（旧 → 新；按 `(providerId, root)` 的 200 行环，
 *   新会话续写同一个环；不含级别前缀；单行最长 2000 字符）；
 * - `clearFailure(providerId?, root?)`：清除最近失败（按 provider / root 过滤），返回清除条数。
 */
export class LanguageServerEngine implements LanguageServerGatewayHandler {
  private readonly options: LanguageServerEngineOptions
  private readonly entries = new Map<string, SessionEntry>()
  private readonly idleTimeoutMs: number | undefined
  /** `(providerId, root)` → 最近一次失败；会话移除后仍保留。 */
  private readonly failures = new Map<string, LspFailureRecord>()
  /** `(providerId, root)` → 日志环（旧 → 新）。新会话续写同一个环。 */
  private readonly logRings = new Map<string, EngineLogLine[]>()
  /** 正在执行启动自愈的会话 key；新请求等它结束再决定是否拉起会话。 */
  private readonly recoveries = new Map<string, Promise<boolean>>()
  /** `disposeAll()` 后引擎生命周期结束，未完成的启动 / 自愈不得再拉起新会话。 */
  private unloaded = false
  /** 引擎生命周期信号：取消进行中的启动自愈（不随单个调用方取消）。 */
  private readonly lifetime = new AbortController()
  /**
   * 用户显式停止的 `(providerId, root)`：停止后 feature 请求不得懒启动，
   * 只有显式 `startProvider` / `clearSuspension` 才恢复。与空闲回收（可懒启动）不同。
   */
  private readonly suspendedRoots = new Map<ProviderId, Set<string>>()
  /** 曾经出现过会话 / 失败的根：`restart` 不带 root 时据此重建，而不是只释放会话。 */
  private readonly knownRoots = new Map<ProviderId, Set<string>>()
  private logSequence = 0

  constructor(options: LanguageServerEngineOptions) {
    this.options = options
    this.idleTimeoutMs =
      options.idleTimeoutMs !== undefined && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs >= 0
        ? options.idleTimeoutMs
        : undefined
  }

  /**
   * 处理内核分派来的一次 language-server feature 请求（`LanguageServerGatewayHandler`）。
   *
   * 校验：feature 必须在 provider 声明里且版本一致；会话握手后 feature 必须在有效能力内。
   * 不满足时抛带 providerId 的 ProviderError（unsupported / invalid-request），不伪造空结果。
   */
  async request<K extends FeatureId>(
    provider: LanguageServerProvider,
    feature: K,
    version: number,
    request: FeatureRequest<K>,
    ctx: ProviderCallContext,
    document?: LanguageFeatureDocument,
  ): Promise<FeatureResponse<K>> {
    const providerId = provider.id
    if (provider.role !== 'language-server') {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `provider "${providerId}" is not a language-server provider`,
      })
    }
    const declared = provider.features.find((ref) => ref.id === feature)
    if (declared === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'unsupported',
        message: `language server provider "${providerId}" does not declare feature "${String(feature)}"`,
      })
    }
    if (!provider.features.some((ref) => ref.id === feature && ref.version === version)) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `language server provider "${providerId}" does not declare "${String(feature)}" version ${String(version)}`,
      })
    }
    if (ctx.signal.aborted) throw cancelledRequest(providerId, feature)
    const documentProblem = validateFeatureDocument(document, request)
    if (documentProblem !== undefined) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `invalid document overlay for "${String(feature)}": ${documentProblem}`,
      })
    }

    const { entry, release } = await this.openEntry(provider, ctx, String(feature))
    try {
      if (ctx.signal.aborted) throw cancelledRequest(providerId, feature)
      // 握手后能力收窄：服务端没给的能力不请求、不伪造空结果。
      if (!entry.session.effectiveFeatures().some((ref) => ref.id === feature)) {
        throw new ProviderError({
          providerId,
          domain: 'lsp',
          code: 'unsupported',
          message: `language server provider "${providerId}" does not support feature "${String(feature)}" after initialize (missing server capability)`,
        })
      }
      return await entry.session.request(feature, version, request, ctx, document)
    } catch (error) {
      this.recordFailure(providerId, ctx.root, ctx.languageId, error)
      throw error
    } finally {
      release()
    }
  }

  /**
   * 执行服务端的 `workspace/executeCommand`（只允许 `initialize` 声明的命令）。
   *
   * 与会话生命周期一致：懒启动、能力未声明时给出可读 unsupported、取消 / 超时、
   * 进程退出记失败。命令期间服务端发起的 `workspace/applyEdit` 由宿主钩子应用，
   * 成功的预览随结果返回（供编辑器刷新已挂载缓冲区）。
   */
  async executeCommand(
    provider: LanguageServerProvider,
    command: string,
    args: readonly unknown[],
    ctx: ProviderCallContext,
  ): Promise<{ readonly result: unknown; readonly appliedEdits: readonly WorkspaceEditPreview[] }> {
    const providerId = provider.id
    if (provider.role !== 'language-server') {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `provider "${providerId}" is not a language-server provider`,
      })
    }
    if (ctx.signal.aborted) throw cancelledRequest(providerId, `command "${command}"`)
    const { entry, release } = await this.openEntry(provider, ctx, `command "${command}"`)
    try {
      if (ctx.signal.aborted) throw cancelledRequest(providerId, `command "${command}"`)
      return await entry.session.executeCommand(command, args, ctx)
    } catch (error) {
      this.recordFailure(providerId, ctx.root, ctx.languageId, error)
      throw error
    } finally {
      release()
    }
  }

  /**
   * 执行 provider 声明的编辑器扩展操作（非标准 LSP 方法；见 shared
   * `LanguageServerOperation`）。只有 provider 自己声明的操作 id 会被接受；
   * 参数 / 结果转换留在 provider，核心只做能力判断、超时/取消与 WorkspaceEdit
   * 的安全转换（原始编辑 → v2 相对 URI 形状）。
   */
  async operation(
    provider: LanguageServerProvider,
    operationId: string,
    input: Readonly<Record<string, unknown>>,
    ctx: ProviderCallContext,
  ): Promise<unknown> {
    const providerId = provider.id
    if (provider.role !== 'language-server') {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `provider "${providerId}" is not a language-server provider`,
      })
    }
    const operation = (provider.operations ?? []).find((item) => item.id === operationId)
    if (operation === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'unsupported',
        message: `language server provider "${providerId}" does not declare operation "${operationId}"`,
      })
    }
    if (ctx.signal.aborted) throw cancelledRequest(providerId, `operation "${operationId}"`)
    const { entry, release } = await this.openEntry(provider, ctx, `operation "${operationId}"`)
    try {
      if (ctx.signal.aborted) throw cancelledRequest(providerId, `operation "${operationId}"`)
      if (
        operation.when !== undefined &&
        !operation.when(entry.session.serverCapabilitiesSnapshot())
      ) {
        throw new ProviderError({
          providerId,
          domain: 'lsp',
          code: 'unsupported',
          message: `operation "${operationId}" is not supported by language server provider "${providerId}" after initialize`,
        })
      }
      const context = {
        root: ctx.root,
        lspUri: (uri: string): string => toLspUri(ctx.root, uri),
      }
      let params: unknown
      try {
        params = operation.params === undefined ? input : operation.params(input, context)
      } catch (error) {
        throw new ProviderError({
          providerId,
          domain: 'lsp',
          code: 'invalid-request',
          message: `operation "${operationId}" has invalid input: ${failureOf(error, { domain: 'lsp', code: 'invalid-request', providerId }).message}`,
          cause: error,
        })
      }
      const raw = await entry.session.rawRequest(operation.method, params, ctx)
      if (operation.result === undefined) return raw
      try {
        return operation.result(raw, {
          ...context,
          workspaceEdit: (edit: unknown) => convertWorkspaceEdit(edit, ctx.root),
        })
      } catch (error) {
        throw new ProviderError({
          providerId,
          domain: 'lsp',
          code: 'invalid-response',
          message: `operation "${operationId}" returned an invalid result: ${failureOf(error, { domain: 'lsp', code: 'invalid-response', providerId }).message}`,
          cause: error,
        })
      }
    } catch (error) {
      this.recordFailure(providerId, ctx.root, ctx.languageId, error)
      throw error
    } finally {
      release()
    }
  }

  /**
   * 打开一份外部只读文档：懒启动会话并把同一 URI + 文本 didOpen 给语言服务。
   *
   * 权限判定在调用方（文档端点）；这里只负责进程/会话生命周期与握手。
   */
  async openDocument(
    provider: LanguageServerProvider,
    ctx: ProviderCallContext,
    uri: string,
    text: string,
  ): Promise<void> {
    const { entry, release } = await this.openEntry(provider, ctx, 'document open')
    try {
      await entry.session.openDocument(uri, text)
    } catch (error) {
      this.recordFailure(provider.id, ctx.root, ctx.languageId, error)
      throw error
    } finally {
      release()
    }
  }

  /**
   * 关闭一份外部只读文档；没有活动会话 / 文档本来没打开返回 false（不启动进程）。
   */
  async closeDocument(
    provider: LanguageServerProvider,
    ctx: ProviderCallContext,
    uri: string,
  ): Promise<boolean> {
    if (provider.role !== 'language-server') {
      throw new ProviderError({
        providerId: provider.id,
        domain: 'lsp',
        code: 'invalid-request',
        message: `provider "${provider.id}" is not a language-server provider`,
      })
    }
    const key = sessionKey(provider.id, ctx.root, ctx.languageId)
    const entry = this.entries.get(key)
    if (entry === undefined) return false
    if (entry.session.state() !== 'ready') {
      if (entry.session.state() !== 'starting') return false
      try {
        await waitForStart(entry.session.start(), ctx.signal, provider.id, 'document close')
      } catch {
        return false
      }
      if (entry.session.state() !== 'ready') return false
    }
    this.clearIdle(entry)
    entry.active += 1
    try {
      return await entry.session.closeDocument(uri)
    } catch {
      return false
    } finally {
      entry.active -= 1
      if (this.entries.get(key) === entry) this.scheduleIdle(key, entry)
    }
  }

  /**
   * 发一条 provider 私有的 LSP 请求（由 provider 的 `documentProtocols` 声明）。
   *
   * 懒启动 / 握手共享 / 取消 / 超时 / 失败记录与 Feature 请求同一条路径。
   */
  async customRequest(
    provider: LanguageServerProvider,
    ctx: ProviderCallContext,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const { entry, release } = await this.openEntry(provider, ctx, method)
    try {
      return await entry.session.customRequest(method, params, ctx)
    } catch (error) {
      this.recordFailure(provider.id, ctx.root, ctx.languageId, error)
      throw error
    } finally {
      release()
    }
  }

  /** 指定会话当前是否打开了这个外部文档（不启动进程）。 */
  hasDocument(provider: LanguageServerProvider, ctx: ProviderCallContext, uri: string): boolean {
    const entry = this.entries.get(sessionKey(provider.id, ctx.root, ctx.languageId))
    return entry?.session.hasDocument(uri) ?? false
  }

  /**
   * 本工作区根下是否有任一语言服务会话返回过这个 URI（外部文档许可清单来源一）。
   *
   * @param root - 规范化工作区根。
   * @param uri - 目标 URI。
   * @param languageId - 可选：只看这门语言的会话。
   */
  hasSeenUri(root: string, uri: string, languageId?: LanguageId): boolean {
    for (const entry of this.entries.values()) {
      if (entry.root !== root) continue
      if (languageId !== undefined && entry.languageId !== languageId) continue
      if (entry.session.hasSeenUri(uri)) return true
    }
    return false
  }

  /** 某个会话握手后的服务器 capabilities（拷贝）；无会话时 undefined。 */
  serverCapabilitiesOf(
    providerId: ProviderId,
    root: string,
    languageId?: LanguageId,
  ): Readonly<Record<string, unknown>> | undefined {
    for (const entry of this.entries.values()) {
      if (entry.root !== root || entry.session.providerId !== providerId) continue
      if (languageId !== undefined && entry.languageId !== languageId) continue
      return entry.session.serverCapabilitiesSnapshot()
    }
    return undefined
  }

  /**
   * 关闭某 provider 的会话（可按 root 过滤）并移出注册表。
   *
   * @returns 被关闭的会话数。
   */
  async disposeProvider(providerId: ProviderId, root?: string): Promise<number> {
    const matched: SessionEntry[] = []
    for (const [key, entry] of [...this.entries]) {
      if (entry.session.providerId !== providerId) continue
      if (root !== undefined && entry.root !== root) continue
      this.clearIdle(entry)
      this.entries.delete(key)
      matched.push(entry)
    }
    await Promise.all(matched.map((entry) => entry.session.dispose()))
    return matched.length
  }

  /**
   * 显式启动（或复用已就绪的）会话：清除该根的“用户已停止”状态并等待握手完成。
   *
   * 与懒启动共用同一套会话 / 并发 / 自愈语义；启动失败会写入最近失败并向调用方抛错。
   */
  async startProvider(provider: LanguageServerProvider, input: LanguageServerStartInput): Promise<void> {
    const providerId = provider.id
    if (provider.role !== 'language-server') {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `provider "${providerId}" is not a language-server provider`,
      })
    }
    if (this.unloaded) throw engineUnloaded(providerId, 'explicit start')
    this.clearSuspension(providerId, input.root)
    const log: ProviderCallContext['log'] = typeof input.log === 'function' ? input.log : () => {}
    const ctx: ProviderCallContext = {
      root: input.root,
      ...(input.languageId === undefined ? {} : { languageId: input.languageId }),
      providerId,
      signal: this.lifetime.signal,
      log,
    }
    try {
      const { release } = await this.openEntry(provider, ctx, 'explicit start')
      release()
    } catch (error) {
      this.recordFailure(providerId, ctx.root, ctx.languageId, error)
      throw error
    }
  }

  /** 该 provider 在该根是否被用户显式停止（feature 解析据此排除，避免报错或偷懒启动）。 */
  isProviderSuspended(providerId: ProviderId, root: string): boolean {
    return this.suspendedRoots.get(providerId)?.has(root) === true
  }

  /** 标记某根的会话为用户主动停止；之后请求不再自动拉起，直到显式 start。 */
  suspendProvider(providerId: ProviderId, root: string): void {
    let roots = this.suspendedRoots.get(providerId)
    if (roots === undefined) {
      roots = new Set()
      this.suspendedRoots.set(providerId, roots)
    }
    roots.add(root)
    this.rememberRoot(providerId, root)
  }

  /** 清除用户主动停止标记；省略 root 时清除该 provider 的全部根。 */
  clearSuspension(providerId: ProviderId, root?: string): void {
    if (root === undefined) {
      this.suspendedRoots.delete(providerId)
      return
    }
    const roots = this.suspendedRoots.get(providerId)
    if (roots === undefined) return
    roots.delete(root)
    if (roots.size === 0) this.suspendedRoots.delete(providerId)
  }

  /** 已知的 provider 根（出现过会话 / 最近失败 / 被显式停止）的拷贝，按登记顺序。 */
  knownRootsOf(providerId: ProviderId): string[] {
    return [...(this.knownRoots.get(providerId) ?? [])]
  }

  /** 关闭全部会话（宿主卸载 / 测试清理）。 */
  async disposeAll(): Promise<void> {
    this.unloaded = true
    this.lifetime.abort()
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of entries) this.clearIdle(entry)
    await Promise.all(entries.map((entry) => entry.session.dispose()))
    this.suspendedRoots.clear()
    this.knownRoots.clear()
  }

  /**
   * 查看某 provider（可按 root 过滤）最新会话的状态快照；无会话返回 undefined。
   *
   * 同一 provider 在多个 root / languageId 并存时返回最后创建的那个会话；需要逐个查看时请
   * 用 `sessionStatuses()`。
   */
  sessionStatus(providerId: ProviderId, root?: string): LspSessionStatus | undefined {
    let match: SessionEntry | undefined
    for (const entry of this.entries.values()) {
      if (entry.session.providerId !== providerId) continue
      if (root !== undefined && entry.root !== root) continue
      match = entry
    }
    return match === undefined ? undefined : this.sessionSnapshot(match)
  }

  /**
   * 列出存活 / 进行中的全部会话快照（可选按 provider / root 过滤），按创建顺序。
   *
   * 每个会话一条：`(providerId, root, languageId?)` 各自独立，多根不会只返回最新一条。
   */
  sessionStatuses(providerId?: ProviderId, root?: string): LspSessionStatus[] {
    const out: LspSessionStatus[] = []
    for (const entry of this.entries.values()) {
      if (providerId !== undefined && entry.session.providerId !== providerId) continue
      if (root !== undefined && entry.root !== root) continue
      out.push(this.sessionSnapshot(entry))
    }
    return out
  }

  private sessionSnapshot(entry: SessionEntry): LspSessionStatus {
    const state = entry.session.state()
    const pid = entry.session.pidValue()
    const capabilities = entry.session.serverCapabilitiesSnapshot()
    return {
      providerId: entry.session.providerId,
      root: entry.root,
      ...(entry.languageId === undefined ? {} : { languageId: entry.languageId }),
      state: state === 'idle' ? 'starting' : state,
      ...(pid === undefined ? {} : { pid }),
      effectiveFeatures: entry.session.effectiveFeatures(),
      ...(capabilities === undefined ? {} : { serverCapabilities: capabilities }),
    }
  }

  /**
   * 最近一次失败记录（拷贝）；无记录返回 undefined。
   *
   * `root` 给出时只查该 `(providerId, root)`；省略时返回该 provider 最近（`at` 最大；
   * 相同时间取后写入）的一条。
   */
  recentFailure(providerId: ProviderId, root?: string): LspFailureRecord | undefined {
    if (root !== undefined) {
      const record = this.failures.get(failureKey(providerId, root))
      return record === undefined ? undefined : cloneFailure(record)
    }
    let latest: LspFailureRecord | undefined
    for (const record of this.failures.values()) {
      if (record.providerId !== providerId) continue
      if (latest === undefined || record.at >= latest.at) latest = record
    }
    return latest === undefined ? undefined : cloneFailure(latest)
  }

  /** 全部最近失败记录（拷贝；可选按 provider 过滤），按写入顺序（旧 → 新）。 */
  recentFailures(providerId?: ProviderId): LspFailureRecord[] {
    const out: LspFailureRecord[] = []
    for (const record of this.failures.values()) {
      if (providerId !== undefined && record.providerId !== providerId) continue
      out.push(cloneFailure(record))
    }
    return out
  }

  /**
   * 清除最近失败记录；返回清除条数。
   *
   * - 给 `providerId` + `root`：只清该 `(providerId, root)`；
   * - 只给 `providerId`：清该 provider 所有 root 的失败；
   * - 都不给：清空全部。
   */
  clearFailure(providerId?: ProviderId, root?: string): number {
    if (providerId === undefined) {
      const count = this.failures.size
      this.failures.clear()
      return count
    }
    if (root !== undefined) {
      return this.failures.delete(failureKey(providerId, root)) ? 1 : 0
    }
    let count = 0
    for (const [key, record] of [...this.failures]) {
      if (record.providerId !== providerId) continue
      this.failures.delete(key)
      count += 1
    }
    return count
  }

  /**
   * 最近日志行（旧 → 新，拷贝）；无记录返回 []。
   *
   * - 带 `root`：只返回该 `(providerId, root)` 的日志环；
   * - 省略 `root`：合并该 provider 所有 root 的环（按写入顺序取最近 200 行）。
   *
   * 日志行是 session `log(level, message)` 的 message（已按换行拆分、单行限长）；
   * 不使用级别前缀。session dispose / 失败后仍保留；新会话续写同一个环。
   */
  logsOf(providerId: ProviderId, root?: string): string[] {
    if (root !== undefined) {
      return (this.logRings.get(failureKey(providerId, root)) ?? []).map((entry) => entry.line)
    }
    const merged: EngineLogLine[] = []
    for (const [key, ring] of this.logRings) {
      if (!key.startsWith(`[${JSON.stringify(providerId)},`)) continue
      merged.push(...ring)
    }
    merged.sort((left, right) => left.seq - right.seq)
    return merged.slice(-LSP_ENGINE_LOG_LIMIT).map((entry) => entry.line)
  }

  private recordFailure(
    providerId: ProviderId,
    root: string,
    languageId: LanguageId | undefined,
    error: unknown,
  ): void {
    const failure = failureOf(error, { domain: 'lsp', code: 'provider-failed', providerId })
    // 调用方取消 / 参数或能力校验失败不是服务端诊断，不覆盖上一次真实失败。
    if (
      failure.code === 'cancelled' ||
      failure.code === 'invalid-request' ||
      failure.code === 'unsupported' ||
      failure.code === 'document-not-found'
    ) {
      return
    }
    let logTail = failure.logTail
    if (logTail === undefined) {
      const tail = this.logsOf(providerId, root).slice(-20)
      if (tail.length > 0) logTail = tail.join('\n')
    }
    this.failures.set(failureKey(providerId, root), {
      providerId,
      root,
      ...(languageId === undefined ? {} : { languageId }),
      domain: failure.domain,
      code: failure.code,
      message: failure.message,
      ...(logTail === undefined ? {} : { logTail }),
      at: Date.now(),
    })
    // 把失败概要也写入日志环（启动失败没有会话 stderr 时也能在日志接口里看到原因）。
    this.appendLog(providerId, root, `[lsp] ${failure.code}: ${failure.message}`)
  }

  private appendLog(providerId: ProviderId, root: string, message: string): void {
    const key = failureKey(providerId, root)
    let ring = this.logRings.get(key)
    if (ring === undefined) {
      ring = []
      this.logRings.set(key, ring)
    }
    for (const raw of String(message).split(/\r?\n/u)) {
      if (raw === '') continue
      ring.push({ seq: this.logSequence, line: raw.slice(0, LSP_ENGINE_LOG_LINE_LIMIT) })
      this.logSequence += 1
    }
    if (ring.length > LSP_ENGINE_LOG_LIMIT) ring.splice(0, ring.length - LSP_ENGINE_LOG_LIMIT)
  }

  private createEntry(
    provider: LanguageServerProvider,
    key: string,
    ctx: ProviderCallContext,
    allowStartupRecovery: boolean,
  ): SessionEntry {
    let sessionRef: LspSession | undefined
    let entryRef: SessionEntry | undefined
    const providerId = provider.id
    const originalLog = ctx.log
    const log: ProviderCallContext['log'] = (level, message) => {
      // 先写引擎日志环（即使原始 ctx.log 抛错也能留存），再保留原调用。
      try {
        this.appendLog(providerId, ctx.root, message)
      } catch {
        // 日志环失败不影响会话。
      }
      if (typeof originalLog === 'function') originalLog(level, message)
    }
    const options: LspSessionOptions = {
      provider,
      execution: this.options.execution,
      root: ctx.root,
      languageId: ctx.languageId,
      log,
      documents: this.options.documents,
      snippetSupport: this.options.snippetSupport,
      platform: this.options.platform,
      env: this.options.env,
      settingsFor: this.options.settingsFor,
      requestTimeoutMs: this.options.requestTimeoutMs,
      initializeTimeoutMs: this.options.initializeTimeoutMs,
      autoInstall: this.options.autoInstall,
      applyEdit: this.options.applyEdit,
      onCapabilities: (providerId, effective, serverCapabilities) => {
        this.options.onCapabilities?.(providerId, effective, serverCapabilities)
      },
      onStopped: (info) => {
        if (info !== undefined && info.failure !== undefined && info.reason !== 'disposed') {
          this.recordFailure(providerId, ctx.root, ctx.languageId, info.failure)
        }
        if (sessionRef !== undefined) {
          this.removeEntry(key, sessionRef)
          // 握手失败时由引擎主动发起一次性自愈，不依赖某个调用方仍在等待。
          // 例如调用方可能在 10s 就超时取消，而 initialize 到 120s 才失败；此时
          // 仍需清理缓存，下一次请求才能用全新工作区启动。
          if (
            entryRef !== undefined &&
            entryRef.allowStartupRecovery &&
            info !== undefined &&
            info.reason === 'failed' &&
            info.failure !== undefined &&
            sessionRef.pidValue() !== undefined &&
            !this.unloaded &&
            provider.recoverStartupFailure !== undefined
          ) {
            void this.startRecovery(provider, entryRef, ctx, info.failure)
          }
        }
      },
    }
    const session = new LspSession(options)
    sessionRef = session
    entryRef = {
      key,
      root: ctx.root,
      languageId: ctx.languageId,
      session,
      idleTimer: undefined,
      active: 0,
      recovery: undefined,
      allowStartupRecovery,
    }
    return entryRef
  }

  /**
   * 取得（必要时懒启动）一个会话并登记一个在飞请求；`release()` 归还并安排空闲回收。
   *
   * 与 {@link request} 共用同一套失败 / 取消 / 健康语义；供文档方法复用。
   */
  private async openEntry(
    provider: LanguageServerProvider,
    ctx: ProviderCallContext,
    what: string,
    options: { readonly allowStartupRecovery?: boolean } = {},
  ): Promise<{ readonly entry: SessionEntry; readonly release: () => void }> {
    const providerId = provider.id
    if (provider.role !== 'language-server') {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'invalid-request',
        message: `provider "${providerId}" is not a language-server provider`,
      })
    }
    if (ctx.signal.aborted) throw cancelledRequest(providerId, what)
    if (this.unloaded) throw engineUnloaded(providerId, what)
    if (this.isProviderSuspended(providerId, ctx.root)) {
      throw new ProviderError({
        providerId,
        domain: 'lsp',
        code: 'unsupported',
        message: `language server provider "${providerId}" is stopped for this workspace; start it explicitly`,
      })
    }
    this.rememberRoot(providerId, ctx.root)
    const key = sessionKey(providerId, ctx.root, ctx.languageId)
    let allowStartupRecovery = options.allowStartupRecovery !== false
    let retried = false
    for (;;) {
      // 另一个等待者正在为该会话执行启动自愈；等它结束后再决定是否拉起新会话，
      // 避免在清理缓存期间并发启动出一个使用同一数据目录的进程。
      const recovering = this.recoveries.get(key)
      if (recovering !== undefined) {
        await recovering
        if (ctx.signal.aborted) throw cancelledRequest(providerId, what)
      }
      if (this.unloaded) throw engineUnloaded(providerId, what)
      let entry = this.entries.get(key)
      if (entry === undefined) {
        entry = this.createEntry(provider, key, ctx, allowStartupRecovery)
        this.entries.set(key, entry)
      }
      this.clearIdle(entry)
      entry.active += 1
      try {
        await waitForStart(entry.session.start(), ctx.signal, providerId, what)
        if (ctx.signal.aborted) throw cancelledRequest(providerId, what)
        this.clearFailure(providerId, ctx.root)
        let released = false
        const owned = entry
        const release = (): void => {
          if (released) return
          released = true
          owned.active -= 1
          if (this.entries.get(key) === owned) this.scheduleIdle(key, owned)
        }
        return { entry, release }
      } catch (error) {
        entry.active -= 1
        if (this.entries.get(key) === entry) this.scheduleIdle(key, entry)
        // 调用方取消只影响该调用，不代表启动失败，也不应该触发缓存清理。
        if (ctx.signal.aborted) throw error
        if (this.unloaded) throw engineUnloaded(providerId, what)
        // 仅当进程已经拉起、握手失败后，才询问 provider 是否可自愈（ADR-0023）。
        // 同一次启动最多自愈一次；自愈失败保留原始启动失败。
        if (
          !retried &&
          allowStartupRecovery &&
          entry.allowStartupRecovery &&
          provider.recoverStartupFailure !== undefined &&
          entry.session.state() === 'failed' &&
          entry.session.pidValue() !== undefined
        ) {
          retried = await this.recoverStartupFailure(provider, entry, ctx, error)
          if (retried) {
            // 本次调用已用完自愈额度；重试建立的新会话不得再触发自愈。
            allowStartupRecovery = false
            continue
          }
        }
        throw error
      }
    }
  }

  /**
   * 启动失败的一次性自愈：并发等待同一个失败会话的请求共享 provider 钩子调用，
   * 最多执行一次；钩子抛错 / 取消 / dispose 一律视为不可重试并保留原始失败。
   */
  private async recoverStartupFailure(
    provider: LanguageServerProvider,
    entry: SessionEntry,
    ctx: ProviderCallContext,
    error: unknown,
  ): Promise<boolean> {
    if (entry.recovery !== undefined) {
      try {
        return await entry.recovery
      } catch {
        return false
      }
    }
    const failure = failureOf(error, {
      domain: 'lsp',
      code: 'provider-failed',
      providerId: provider.id,
    })
    try {
      return await this.startRecovery(provider, entry, ctx, failure)
    } catch {
      return false
    }
  }

  /**
   * 发起（或复用）一次启动自愈。调用方全部取消时仍在后台完成清理，供下一次请求
   * 使用干净缓存；引擎卸载后立即终止，且 self-heal 的 signal 不随单个调用方取消。
   */
  private async startRecovery(
    provider: LanguageServerProvider,
    entry: SessionEntry,
    ctx: ProviderCallContext,
    failure: NonNullable<LspSessionStopInfo['failure']>,
  ): Promise<boolean> {
    const hook = provider.recoverStartupFailure
    if (hook === undefined) return Promise.resolve(false)
    let pending = entry.recovery
    if (pending === undefined) {
      if (this.unloaded) return Promise.resolve(false)
      const key = entry.key
      const log = ctx.log
      pending = Promise.resolve().then(async (): Promise<boolean> => {
        if (this.unloaded) return false
        try {
          return await hook.call(provider, {
            root: ctx.root,
            ...(ctx.languageId === undefined ? {} : { languageId: ctx.languageId }),
            providerId: provider.id,
            signal: this.lifetime.signal,
            log,
            env: this.options.env ?? process.env,
            failure,
          })
        } catch (cause) {
          try {
            log(
              'warn',
              `[lsp] recoverStartupFailure for "${provider.id}" failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            )
          } catch {
            // 日志失败不影响保留原始启动失败。
          }
          return false
        }
      })
      entry.recovery = pending
      this.recoveries.set(key, pending)
      void pending.then(
        (recovered) => {
          if (this.recoveries.get(key) === pending) this.recoveries.delete(key)
          if (recovered) this.prewarmAfterRecovery(provider, ctx)
        },
        () => {
          if (this.recoveries.get(key) === pending) this.recoveries.delete(key)
        },
      )
    }
    try {
      return await pending
    } catch {
      return false
    }
  }

  /**
   * 自愈成功后的后台重起：即使发起请求的调用方早已超时取消，也用干净缓存主动
   * 拉起一次新会话，让状态条从失败恢复。该次启动不允许再触发自愈，失败即记录
   * 失败并停止，避免无限清理/拉起。
   */
  private prewarmAfterRecovery(provider: LanguageServerProvider, ctx: ProviderCallContext): void {
    if (this.unloaded) return
    const retryCtx: ProviderCallContext = {
      root: ctx.root,
      ...(ctx.languageId === undefined ? {} : { languageId: ctx.languageId }),
      providerId: provider.id,
      signal: this.lifetime.signal,
      log: ctx.log,
    }
    void this.openEntry(provider, retryCtx, 'startup recovery retry', { allowStartupRecovery: false })
      .then(({ release }) => {
        release()
      })
      .catch(() => {
        // 失败已由会话 onStopped 记录；后台重起不向调用方抛错。
      })
  }

  private removeEntry(key: string, session: LspSession): void {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.session !== session) return
    this.clearIdle(entry)
    this.entries.delete(key)
  }

  private rememberRoot(providerId: ProviderId, root: string): void {
    let roots = this.knownRoots.get(providerId)
    if (roots === undefined) {
      roots = new Set()
      this.knownRoots.set(providerId, roots)
    }
    roots.add(root)
  }

  private clearIdle(entry: SessionEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  private scheduleIdle(key: string, entry: SessionEntry): void {
    this.clearIdle(entry)
    const idleTimeoutMs = this.idleTimeoutMs
    if (idleTimeoutMs === undefined || entry.active > 0 || this.entries.get(key) !== entry) return
    const timer = setTimeout(() => {
      entry.idleTimer = undefined
      if (this.entries.get(key) !== entry || entry.active > 0) return
      // dispose 会触发 onStopped → removeEntry（幂等）。
      void entry.session.dispose()
    }, idleTimeoutMs)
    timer.unref?.()
    entry.idleTimer = timer
  }
}

/** `attachLspEngine` 的选项：与引擎选项相同，`onCapabilities` 可选（引擎会先上报健康）。 */
export type AttachLspEngineOptions = Omit<LanguageServerEngineOptions, 'onCapabilities'> & {
  readonly onCapabilities?: LanguageServerEngineOptions['onCapabilities']
}

/**
 * 宿主接线辅助：构造引擎、把 `onCapabilities` 接到 `platform.reportProviderHealth`
 * （healthy=true 且 effectiveFeatures=握手收窄后的集合），再 `setLanguageServerHandler`。
 *
 * 不改 kernel.ts；宿主入口或测试可直接调用。返回引擎以便 `disposeAll()`。
 *
 * 注意：握手失败不会调用 reportProviderHealth(false)——失败时引擎清理会话、抛带
 * providerId 的错误，下一次请求会重新尝试启动（不把 provider 永久标成不健康）。
 */
export function attachLspEngine(platform: LanguagePlatform, options: AttachLspEngineOptions): LanguageServerEngine {
  const engine = new LanguageServerEngine({
    ...options,
    onCapabilities: (providerId, effective, serverCapabilities) => {
      platform.reportProviderHealth(providerId, { healthy: true, effectiveFeatures: effective })
      options.onCapabilities?.(providerId, effective, serverCapabilities)
    },
  })
  platform.setLanguageServerHandler(engine)
  return engine
}

function sessionKey(providerId: ProviderId, root: string, languageId: LanguageId | undefined): string {
  return JSON.stringify([providerId, root, languageId ?? null])
}

/** 诊断（失败 / 日志环）按 `(providerId, root)` 寻址的 key。 */
function failureKey(providerId: ProviderId, root: string): string {
  return JSON.stringify([providerId, root])
}

function cloneFailure(record: LspFailureRecord): LspFailureRecord {
  return { ...record }
}

function cancelledRequest(providerId: ProviderId, what: string): ProviderError {
  return new ProviderError({
    providerId,
    domain: 'lsp',
    code: 'cancelled',
    message: `request "${what}" for language server provider "${providerId}" was cancelled`,
  })
}

function engineUnloaded(providerId: ProviderId, what: string): ProviderError {
  return new ProviderError({
    providerId,
    domain: 'lsp',
    code: 'provider-exited',
    message: `language server engine was disposed before "${what}" for provider "${providerId}" could start`,
  })
}

/**
 * 等待共享的 `start()`，但调用方 signal 中止时立即以 cancelled 拒绝。
 *
 * 不取消共享握手（其它并发请求可能还在等）；被放弃的 start 仍会消费其 settle，避免未处理拒绝。
 */
function waitForStart(
  start: Promise<void>,
  signal: AbortSignal,
  providerId: ProviderId,
  what: string,
): Promise<void> {
  if (signal.aborted) {
    start.then(
      () => undefined,
      () => undefined,
    )
    return Promise.reject(cancelledRequest(providerId, what))
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      start.then(
        () => undefined,
        () => undefined,
      )
      reject(cancelledRequest(providerId, what))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    start.then(
      () => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
