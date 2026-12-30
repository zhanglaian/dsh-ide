/**
 * Language Platform v2 —— 语言服务状态、日志与启停 HTTP 端点（W8）。
 *
 * ## 端点（与 W3 / W4 共用同一条 webServer 围栏）
 *
 * - `GET /devtools-languages/servers`：列出全部 `role === 'language-server'` provider 的
 *   状态视图（每个活跃会话一条；无会话但有最近失败 → `failed`；provider 被禁用 →
 *   `disabled`；其余 `stopped`）。可选 `root` / `sessionId` 查询参数按工作区白名单过滤。
 * - `GET /devtools-languages/server-logs?providerId=<id>&root=<可选>`：最近日志行
 *   （旧 → 新；固定顺序），合并该 `(providerId, root)` 最近失败的 `logTail` 并去重。
 * - `POST /devtools-languages/server-action`：`{ action: 'start' | 'restart' | 'stop'
 *   | 'disable-project' | 'enable-project', providerId, root?, sessionId?, languageId? }`。
 *   `start` 立即启动并清除“用户已停止”；`restart` 立即重建（先停旧会话再启动新会话）；
 *   `stop` 立即释放匹配会话并记住该根已由用户停止，之后 feature 请求不再偷懒启动，
 *   直到显式 `start` / `restart`；`disable-project` / `enable-project` 通过宿主回调持久写
 *   项目层 `enabled`。
 *
 * ## 状态语义
 *
 * - `starting` / `ready` / `stopped` / `failed` 来自 engine 的会话快照；
 * - `healthy` 仅 `state === 'ready'` 时为 true；
 * - `failed` 条目带 `message` / `code` / 可选 `logTail`（引擎最近失败记录）；
 * - `disabled` 来自 `platform.providerStatus(providerId).state === 'disabled'`（即
 *   `setProviderEnabled(false)` / 禁用的 provider），或按 root 的生效设置
 *   `enabled=false`（项目层禁用时带 `projectDisabled: true`）；
 * - 没有任何会话 / 失败 / 禁用时给出一个无 root 的 `stopped` 汇总条目（有 root 过滤时
 *   带过滤 root）。
 *
 * ## 日志
 *
 * 日志环由 engine 维护（每 `(providerId, root)` 最近 200 行、单行最长 2000 字符；
 * 包含 session 写出的 `[lsp:...] stderr: ...` 与 `window/logMessage` 等）。session
 * dispose / 失败后仍保留；新会话续写同一个环。HTTP 层把失败 `logTail` 中尚未出现在
 * 环里的行追加到末尾（去重：完全相同的行，或环里已有以 `: <tailLine>` /空格结尾的
 * 行，如 `[lsp:x] stderr: <tailLine>`），最终仍按旧 → 新返回并截到最近 200 行。
 *
 * ## 安全围栏
 *
 * 与设置端点一致：GET 校验回环 Host / 同源 Origin / 非跨站 / 方法；POST 走
 * `gateRoute`（Host / 方法 / 跨站 / `application/json`）+ `originTrusted`，请求体经
 * W3 的 `readJsonBody` 限长（2 MiB）与 JSON 校验。不额外增加鉴权；路由沿用宿主默认
 * `auth: 'required'`。
 *
 * 工作区根过滤：注入 `allowedRoots` 时（入口传 live 会话 cwd + 平台根）请求的 root
 * 只是候选，须与白名单某项 realpath / resolve 一致；不合法返回 `{ ok:false, message }`
 * （HTTP 400 语法错误 / 403 不在白名单）。未注入白名单（单测 / 嵌入）只校验绝对路径，
 * 按 resolve 后的 root 过滤。未给 root 时不过滤（列出所有根本）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type {
  LanguageId,
  LanguageServerProvider,
  ProviderDescriptor,
  ProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LanguagePlatform, ProviderStatus, RegisteredProvider } from './kernel.js'
import type {
  LanguageServerStartInput,
  LspFailureRecord,
  LspSessionStatus,
} from './lsp/engine.js'
import { LSP_ENGINE_LOG_LIMIT, LSP_ENGINE_LOG_LINE_LIMIT } from './lsp/engine.js'
import type { AutoInstallActiveState, AutoInstallProgress } from './auto-install.js'
import {
  gateRoute,
  hostTrusted,
  readJsonBody,
  sendJson,
  type WebServerRouteLike,
} from './remote.js'
import { gateListRoute, originTrusted } from './settings-endpoint.js'

/** 语言服务状态列表路由（GET）。 */
export const LANGUAGE_SERVERS_ROUTE = '/devtools-languages/servers'

/** 语言服务启停 / 重启路由（POST JSON）。 */
export const LANGUAGE_SERVER_ACTION_ROUTE = '/devtools-languages/server-action'

/** 语言服务日志路由（GET）。 */
export const LANGUAGE_SERVER_LOGS_ROUTE = '/devtools-languages/server-logs'

/** 服务状态（disabled 来自平台 provider 状态，其余来自 LSP engine 会话 / 最近失败）。 */
export type ServerState = 'starting' | 'ready' | 'failed' | 'stopped' | 'disabled' | 'installing'

/** `GET /devtools-languages/servers` 的单个条目。 */
export interface ServerStatusView {
  readonly providerId: ProviderId
  readonly root?: string
  readonly languageId?: LanguageId
  readonly state: ServerState
  readonly healthy: boolean
  readonly message?: string
  readonly code?: string
  readonly pid?: number
  readonly logTail?: string
  /** 首用自动安装进行中时的进度（仅 `state === 'installing'` 时存在）。 */
  readonly progress?: AutoInstallProgress
  /** 该 root 是否由项目层 `enabled=false` 显式禁止（`state` 同时为 disabled）。 */
  readonly projectDisabled?: boolean
}

/** 状态端点实际需要的 engine 最小面（真实 `LanguageServerEngine` 满足；测试可传替身）。 */
export interface ServerStatusEngineLike {
  sessionStatuses?(providerId?: ProviderId, root?: string): readonly LspSessionStatus[]
  sessionStatus?(providerId: ProviderId, root?: string): LspSessionStatus | undefined
  recentFailures?(providerId?: ProviderId): readonly LspFailureRecord[]
  recentFailure?(providerId: ProviderId, root?: string): LspFailureRecord | undefined
  logsOf?(providerId: ProviderId, root?: string): readonly string[]
  disposeProvider(providerId: ProviderId, root?: string): Promise<number> | number
  clearFailure?(providerId?: ProviderId, root?: string): number
  /** 显式启动（引擎实现；旧嵌入方缺省时 start 返回 503，restart 保持旧释放语义）。 */
  startProvider?(provider: LanguageServerProvider, input: LanguageServerStartInput): Promise<void>
  /** 记住该根由用户主动停止：之后 feature 请求不再懒启动。 */
  suspendProvider?(providerId: ProviderId, root: string): void
  /** 清除主动停止标记（显式启动 / 项目重新启用）。 */
  clearSuspension?(providerId: ProviderId, root?: string): void
  /** 已知的 provider 根（用于不带 root 的 restart / stop）。 */
  knownRootsOf?(providerId: ProviderId): readonly string[]
}

/** 状态端点构造选项。 */
export interface ServerStatusEndpointOptions {
  readonly platform?: LanguagePlatform | (() => LanguagePlatform | undefined)
  readonly engine?:
    | ServerStatusEngineLike
    | (() => ServerStatusEngineLike | undefined)
  /** 工作区根白名单（同 SettingsEndpoint / workspaceRootsForRequest）。省略 = 只校验绝对路径。 */
  readonly allowedRoots?: (input: {
    readonly root: string
    readonly sessionId?: string
  }) => readonly string[]
  /** 可选：sessionId → 当前 Agent 会话的工作区根；只带 sessionId 的请求据此过滤。 */
  readonly sessionRoot?: ((sessionId: string) => string | undefined) | undefined
  /** 自动安装进行中的 provider / root（用于合成 installing 状态行）。 */
  readonly installStates?: (() => readonly AutoInstallActiveState[]) | undefined
  /** 显式 restart / stop 后通知宿主重置自动安装尝试记录。 */
  readonly onLifecycleAction?:
    | ((info: {
        readonly providerId: ProviderId
        readonly root?: string
        readonly action: 'start' | 'restart' | 'stop'
      }) => void)
    | undefined
  /** 按项目持久启用 / 禁用语言服务（由 SettingsEndpoint.setProjectEnabled 接线）。 */
  readonly onProjectEnabledChange?:
    | ((info: {
        readonly providerId: ProviderId
        readonly root: string
        readonly enabled: boolean
      }) =>
        | { readonly ok: true }
        | { readonly ok: false; readonly message: string; readonly status?: number }
        | Promise<
            | { readonly ok: true }
            | { readonly ok: false; readonly message: string; readonly status?: number }
          >)
    | undefined
}

/** `GET servers` 的可选查询（root / sessionId 仅用于白名单与 root 过滤）。 */
export interface ServerListOptions {
  readonly root?: string
  readonly sessionId?: string
}

/** `POST server-action` 的请求体。 */
export interface ServerActionRequest {
  readonly action: 'start' | 'restart' | 'stop' | 'disable-project' | 'enable-project'
  readonly providerId: string
  readonly root?: string
  readonly sessionId?: string
  readonly languageId?: string
}

/** `POST server-action` 的结果。`status` 仅给 HTTP 层映射状态码，不出现在响应体里。 */
export type ServerActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly status?: number }

/** `GET servers` 的结果。`status` 同上（失败时 HTTP 状态码提示）。 */
export type ServerListResult =
  | { readonly ok: true; readonly servers: readonly ServerStatusView[] }
  | { readonly ok: false; readonly message: string; readonly status?: number }

/** `GET server-logs` 的参数。 */
export interface ServerLogsInput {
  readonly providerId: string
  readonly root?: string
  readonly sessionId?: string
}

/** `GET server-logs` 的结果。`lines` 固定为旧 → 新。 */
export type ServerLogsResult =
  | {
      readonly ok: true
      readonly providerId: ProviderId
      readonly root?: string
      readonly lines: readonly string[]
    }
  | { readonly ok: false; readonly message: string; readonly status?: number }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 从 `providers()` 的 view（真实内核 `{descriptor,...}` 或测试直接给 descriptor）取描述符。 */
function descriptorFrom(value: unknown): ProviderDescriptor | undefined {
  if (!isRecord(value)) return undefined
  if (isRecord(value['descriptor'])) return value['descriptor'] as unknown as ProviderDescriptor
  if (typeof value['id'] === 'string' && typeof value['role'] === 'string') {
    return value as unknown as ProviderDescriptor
  }
  return undefined
}

function sessionStateOf(state: LspSessionStatus['state']): ServerState {
  if (state === 'ready' || state === 'failed' || state === 'stopped' || state === 'starting') return state
  return 'stopped'
}

/** 日志环里是否已覆盖失败 tail 的某一行（环行可能带 `[lsp:...] stderr: ` 前缀）。 */
function logLineCoversTail(logLine: string, tailLine: string): boolean {
  if (logLine === tailLine) return true
  if (logLine.endsWith(`: ${tailLine}`)) return true
  if (logLine.endsWith(` ${tailLine}`)) return true
  return false
}

/**
 * 语言服务状态 / 日志 / 启停核心端点（不依赖 Cordis / HTTP，便于单测）。
 *
 * 所有公开方法都不抛：输入非法、平台缺席、root 未授权、engine 抛错都返回可读的
 * `{ ok:false, message }`。
 */
export class ServerStatusEndpoint {
  private readonly platform: ServerStatusEndpointOptions['platform']
  private readonly engine: ServerStatusEndpointOptions['engine']
  private readonly allowedRoots: ServerStatusEndpointOptions['allowedRoots']
  private readonly sessionRoot: ServerStatusEndpointOptions['sessionRoot']
  private readonly installStates: ServerStatusEndpointOptions['installStates']
  private readonly onLifecycleAction: ServerStatusEndpointOptions['onLifecycleAction']
  private readonly onProjectEnabledChange: ServerStatusEndpointOptions['onProjectEnabledChange']

  constructor(options: ServerStatusEndpointOptions = {}) {
    this.platform = options.platform
    this.engine = options.engine
    this.allowedRoots = options.allowedRoots
    this.sessionRoot = options.sessionRoot
    this.installStates = options.installStates
    this.onLifecycleAction = options.onLifecycleAction
    this.onProjectEnabledChange = options.onProjectEnabledChange
  }

  /**
   * 列出已注册 language-server provider 的状态视图。
   *
   * @param input - 可选 `{ root }`（或 root 字符串）按工作区根白名单过滤。
   */
  listServers(input?: ServerListOptions | string): ServerListResult {
    const rawRoot = typeof input === 'string' ? input : input?.root
    const sessionId = typeof input === 'string' ? undefined : input?.sessionId
    const resolvedRoot = this.resolveRootInput(rawRoot, sessionId)
    if (!resolvedRoot.ok) return resolvedRoot
    const filterRoot = resolvedRoot.root

    let platform: LanguagePlatform | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      return { ok: false, message: `cannot access language platform: ${messageOf(error)}` }
    }
    if (platform === undefined) {
      return { ok: false, message: 'language platform is not available in this host' }
    }
    let views: readonly unknown[]
    try {
      views = platform.providers()
    } catch (error) {
      return { ok: false, message: `cannot list providers: ${messageOf(error)}` }
    }
    const engine = this.engineOf()
    const servers: ServerStatusView[] = []
    for (const view of views) {
      const descriptor = descriptorFrom(view)
      if (descriptor === undefined || descriptor.role !== 'language-server') continue
      const providerId = descriptor.id
      const providerStatus = this.providerStatusOf(platform, providerId)
      if (providerStatus?.state === 'disabled') {
        servers.push({
          providerId,
          ...(filterRoot === undefined ? {} : { root: filterRoot }),
          state: 'disabled',
          healthy: false,
        })
        continue
      }
      // v2 的 `enabled=false`（全局 / 项目层）需要按 root 视为真正的禁用，不能等到
      // 启动时由 resolveServer 返回 undefined 再报 not-installed。当前会话 / 工作区
      // 过滤时 filterRoot 一定存在，直接给出该根的 disabled 行并跳过会话。
      if (filterRoot !== undefined) {
        const disabled = this.settingsDisabledOf(platform, providerId, filterRoot)
        if (disabled.disabled) {
          servers.push({
            providerId,
            root: filterRoot,
            state: 'disabled',
            healthy: false,
            ...(disabled.projectDisabled ? { projectDisabled: true } : {}),
          })
          continue
        }
      }
      const sessions = this.sessionsOf(engine, providerId).filter(
        (session) => filterRoot === undefined || this.rootMatches(session.root, filterRoot),
      )
      const failures = this.failuresOf(engine, providerId).filter(
        (failure) => filterRoot === undefined || this.rootMatches(failure.root, filterRoot),
      )
      const sessionRoots = new Set(sessions.map((session) => session.root))
      let activeInstalls: readonly AutoInstallActiveState[] = []
      try {
        activeInstalls = (this.installStates?.() ?? []).filter(
          (state) =>
            state.providerId === providerId &&
            (filterRoot === undefined || this.rootMatches(state.root, filterRoot)),
        )
      } catch {
        activeInstalls = []
      }
      const installingRoots = activeInstalls.map((state) => state.root)
      for (const state of activeInstalls) {
        servers.push({
          providerId,
          root: state.root,
          state: 'installing',
          healthy: false,
          ...(Object.keys(state.progress).length === 0 ? {} : { progress: { ...state.progress } }),
        })
      }
      for (const session of sessions) {
        if (installingRoots.some((root) => this.rootMatches(session.root, root))) continue
        const state = sessionStateOf(session.state)
        const failure =
          state === 'failed'
            ? this.latestFailure(failures, session.root)
            : undefined
        servers.push({
          providerId,
          root: session.root,
          ...(session.languageId === undefined ? {} : { languageId: session.languageId }),
          state,
          healthy: state === 'ready',
          ...(session.pid === undefined ? {} : { pid: session.pid }),
          ...(failure === undefined
            ? {}
            : {
                message: failure.message,
                code: failure.code,
                ...(failure.logTail === undefined ? {} : { logTail: failure.logTail }),
              }),
        })
      }
      for (const failure of failures) {
        if (installingRoots.some((root) => this.rootMatches(failure.root, root))) continue
        if ([...sessionRoots].some((root) => this.rootMatches(root, failure.root))) continue
        const failureRoot =
          typeof failure.root === 'string' && failure.root !== '' ? failure.root : undefined
        servers.push({
          providerId,
          ...(failureRoot === undefined ? {} : { root: failureRoot }),
          state: 'failed',
          healthy: false,
          message: failure.message,
          code: failure.code,
          ...(failure.logTail === undefined ? {} : { logTail: failure.logTail }),
        })
      }
      if (sessions.length === 0 && failures.length === 0 && activeInstalls.length === 0) {
        const lastError = providerStatus?.state === 'failed' ? providerStatus.lastError : undefined
        if (lastError !== undefined) {
          servers.push({
            providerId,
            ...(filterRoot === undefined ? {} : { root: filterRoot }),
            state: 'failed',
            healthy: false,
            message: lastError.message,
            code: lastError.code,
            ...(lastError.logTail === undefined ? {} : { logTail: lastError.logTail }),
          })
          continue
        }
        servers.push({
          providerId,
          ...(filterRoot === undefined ? {} : { root: filterRoot }),
          state: 'stopped',
          healthy: false,
        })
      }
    }
    return { ok: true, servers }
  }

  /**
   * 执行服务动作：`start` / `restart` / `stop` 管理会话生命周期，
   * `disable-project` / `enable-project` 持久切换该 root 的项目层 `enabled`。
   *
   * `restart` 立即重建匹配的会话；`stop` 立即释放并记住“用户已停止”，之后 feature
   * 请求不会自动拉起，直到显式 `start` / `restart`（与空闲回收不同）。可按 root 过滤；
   * 省略 root 时 `stop` / `restart` 作用于该 provider 已知的全部根。未知 provider /
   * 非 language-server 返回可读失败（`status: 404`）。
   */
  async serverAction(input: unknown): Promise<ServerActionResult> {
    if (!isRecord(input)) {
      return { ok: false, message: 'request body must be a JSON object', status: 400 }
    }
    const action = input['action']
    if (
      action !== 'start' &&
      action !== 'restart' &&
      action !== 'stop' &&
      action !== 'disable-project' &&
      action !== 'enable-project'
    ) {
      return {
        ok: false,
        message: 'action must be "start", "restart", "stop", "disable-project" or "enable-project"',
        status: 400,
      }
    }
    const providerIdRaw = input['providerId']
    if (typeof providerIdRaw !== 'string' || providerIdRaw.trim() === '') {
      return { ok: false, message: 'providerId must be a non-empty string', status: 400 }
    }
    const providerId = providerIdRaw as ProviderId
    const rootRaw = input['root']
    if (rootRaw !== undefined && typeof rootRaw !== 'string') {
      return { ok: false, message: 'root must be an absolute workspace path', status: 400 }
    }
    const languageIdRaw = input['languageId']
    if (
      languageIdRaw !== undefined &&
      (typeof languageIdRaw !== 'string' || languageIdRaw.trim() === '')
    ) {
      return { ok: false, message: 'languageId must be a non-empty string', status: 400 }
    }
    const languageId =
      typeof languageIdRaw === 'string' ? (languageIdRaw.trim() as LanguageId) : undefined
    const sessionId = typeof input['sessionId'] === 'string' && input['sessionId'] !== '' ? input['sessionId'] : undefined
    const resolvedRoot = this.resolveRootInput(rootRaw, sessionId)
    if (!resolvedRoot.ok) return resolvedRoot
    const targetRoot = resolvedRoot.root

    let platform: LanguagePlatform | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      return { ok: false, message: `cannot access language platform: ${messageOf(error)}`, status: 500 }
    }
    if (platform === undefined) {
      return { ok: false, message: 'language platform is not available in this host', status: 503 }
    }
    const descriptor = this.findProvider(platform, providerId)
    if (descriptor === undefined) {
      return { ok: false, message: `provider "${providerId}" is not registered`, status: 404 }
    }
    if (descriptor.role !== 'language-server') {
      return {
        ok: false,
        message: `provider "${providerId}" is not a language-server provider`,
        status: 404,
      }
    }
    if (action === 'disable-project' || action === 'enable-project') {
      if (targetRoot === undefined) {
        return {
          ok: false,
          message: `action "${action}" requires a workspace root (or a sessionId resolving to one)`,
          status: 400,
        }
      }
      if (this.onProjectEnabledChange === undefined) {
        return { ok: false, message: 'project-level language service toggling is not supported by this host', status: 503 }
      }
      try {
        const result = await this.onProjectEnabledChange({
          providerId,
          root: targetRoot,
          enabled: action === 'enable-project',
        })
        if (!result.ok) {
          return { ok: false, message: result.message, status: result.status ?? 400 }
        }
        if (action === 'enable-project') {
          try {
            this.engineOf()?.clearSuspension?.(providerId, targetRoot)
          } catch {
            // 清理显式停止标记是附加行为：设置已成功启用，不因此把动作判失败。
          }
        }
      } catch (error) {
        return {
          ok: false,
          message: `cannot ${action} language server provider "${providerId}": ${messageOf(error)}`,
          status: 500,
        }
      }
      return { ok: true }
    }
    const engine = this.engineOf()
    if (engine === undefined) {
      return { ok: false, message: 'language server engine is not available', status: 503 }
    }
    if (action === 'start' && targetRoot === undefined) {
      return {
        ok: false,
        message: 'action "start" requires a workspace root (or a sessionId resolving to one)',
        status: 400,
      }
    }
    if (action !== 'stop') {
      const disabled = this.disabledReasonOf(platform, providerId, targetRoot)
      if (disabled !== undefined) {
        return { ok: false, message: disabled, status: 409 }
      }
    }
    if (action === 'start' && typeof engine.startProvider !== 'function') {
      return {
        ok: false,
        message: 'explicit language server startup is not supported by this host',
        status: 503,
      }
    }
    try {
      if (action === 'stop') {
        await this.stopServer(engine, providerId, targetRoot)
      } else if (action === 'restart' && typeof engine.startProvider !== 'function') {
        // 兼容没有显式启动能力的旧嵌入 engine：保持旧的“释放会话、下次请求再起”语义。
        if (targetRoot === undefined) {
          await engine.disposeProvider(providerId)
          engine.clearFailure?.(providerId)
        } else {
          for (const target of this.lifecycleRootsOf(engine, providerId, targetRoot)) {
            await engine.disposeProvider(providerId, target)
            engine.clearFailure?.(providerId, target)
          }
        }
      } else {
        const registered = this.registeredProviderOf(platform, providerId)
        if (registered === undefined) {
          return { ok: false, message: `provider "${providerId}" is not registered`, status: 404 }
        }
        await this.startOrRestartServer(
          engine,
          providerId,
          registered.implementation as LanguageServerProvider,
          targetRoot,
          action,
          languageId,
        )
      }
    } catch (error) {
      return {
        ok: false,
        message: `cannot ${action} language server provider "${providerId}": ${messageOf(error)}`,
        status: 500,
      }
    }
    try {
      this.onLifecycleAction?.({
        providerId,
        ...(targetRoot === undefined ? {} : { root: targetRoot }),
        action,
      })
    } catch {
      // 生命周期通知是附加行为，不能把已成功的 start / restart / stop 变成失败。
    }
    return { ok: true }
  }

  /** 停止：记住“用户已停止”并释放匹配的会话 / 最近失败。 */
  private async stopServer(
    engine: ServerStatusEngineLike,
    providerId: ProviderId,
    targetRoot: string | undefined,
  ): Promise<void> {
    const roots = this.lifecycleRootsOf(engine, providerId, targetRoot)
    if (targetRoot === undefined) {
      for (const root of roots) engine.suspendProvider?.(providerId, root)
      await engine.disposeProvider(providerId)
      engine.clearFailure?.(providerId)
      return
    }
    for (const root of roots) {
      engine.suspendProvider?.(providerId, root)
      await engine.disposeProvider(providerId, root)
      engine.clearFailure?.(providerId, root)
    }
  }

  /** 显式启动 / 立即重启：清失败、清停止标记，并同步等待新会话 ready。 */
  private async startOrRestartServer(
    engine: ServerStatusEngineLike,
    providerId: ProviderId,
    provider: LanguageServerProvider,
    targetRoot: string | undefined,
    action: 'start' | 'restart',
    languageId: LanguageId | undefined,
  ): Promise<void> {
    if (engine.startProvider === undefined) {
      throw new Error('explicit language server startup is not supported by this host')
    }
    const roots = this.lifecycleRootsOf(engine, providerId, targetRoot)
    if (action === 'restart' && targetRoot === undefined && roots.length === 0) {
      await engine.disposeProvider(providerId)
      engine.clearFailure?.(providerId)
      return
    }
    // restart 前先记住各根正在使用的 languageId，避免多语言 provider 只重启其中一种。
    const previousLanguages = new Map<string, (LanguageId | undefined)[]>()
    for (const root of roots) {
      const languages: (LanguageId | undefined)[] = []
      const seen = new Set<string>()
      for (const session of this.sessionsOf(engine, providerId)) {
        if (!this.rootMatches(session.root, root)) continue
        const key = session.languageId ?? '\u0000'
        if (seen.has(key)) continue
        seen.add(key)
        languages.push(session.languageId)
      }
      previousLanguages.set(root, languages)
    }
    for (const root of roots) {
      if (action === 'restart') await engine.disposeProvider(providerId, root)
      engine.clearFailure?.(providerId, root)
      engine.clearSuspension?.(providerId, root)
    }
    const fallbackLanguage = this.defaultLanguageOf(provider)
    for (const root of roots) {
      const remembered = previousLanguages.get(root) ?? []
      const languages =
        languageId !== undefined
          ? [languageId]
          : remembered.length > 0
            ? remembered
            : [fallbackLanguage]
      for (const language of languages) {
        await engine.startProvider(provider, {
          root,
          ...(language === undefined ? {} : { languageId: language }),
        })
      }
    }
  }

  /** 动作目标根：给定 root 时取匹配的已知根（无已知根时用该 root）；省略时取全部已知根。 */
  private lifecycleRootsOf(
    engine: ServerStatusEngineLike,
    providerId: ProviderId,
    targetRoot: string | undefined,
  ): string[] {
    const roots: string[] = []
    const add = (root: string | undefined): void => {
      if (typeof root !== 'string' || root === '') return
      if (!roots.includes(root)) roots.push(root)
    }
    const matches = (root: string): boolean =>
      targetRoot === undefined || this.rootMatches(root, targetRoot)
    for (const session of this.sessionsOf(engine, providerId)) {
      if (matches(session.root)) add(session.root)
    }
    for (const failure of this.failuresOf(engine, providerId)) {
      if (matches(failure.root)) add(failure.root)
    }
    if (typeof engine.knownRootsOf === 'function') {
      try {
        for (const root of engine.knownRootsOf(providerId) ?? []) {
          if (matches(root)) add(root)
        }
      } catch {
        // 已知根只是优化；读取失败时仍能通过会话 / 失败 / targetRoot 定位。
      }
    }
    if (targetRoot !== undefined && roots.length === 0) add(targetRoot)
    return roots
  }

  private defaultLanguageOf(provider: LanguageServerProvider): LanguageId | undefined {
    return provider.languages?.[0]
  }

  private registeredProviderOf(
    platform: LanguagePlatform,
    providerId: ProviderId,
  ): RegisteredProvider | undefined {
    try {
      if (typeof platform.provider === 'function') return platform.provider(providerId)
    } catch {
      // 无法读取注册视图时按未注册处理。
    }
    return undefined
  }

  /** 启动 / 重启前的禁用检查：禁用态不能靠动作接口绕过。 */
  private disabledReasonOf(
    platform: LanguagePlatform,
    providerId: ProviderId,
    targetRoot: string | undefined,
  ): string | undefined {
    if (this.providerStatusOf(platform, providerId)?.state === 'disabled') {
      return `provider "${providerId}" is disabled; enable it before starting`
    }
    if (targetRoot !== undefined && this.settingsDisabledOf(platform, providerId, targetRoot).disabled) {
      return `provider "${providerId}" is disabled for this workspace; enable it before starting`
    }
    return undefined
  }

  /**
   * 最近日志行（旧 → 新）；合并最近失败的 `logTail` 并去重；最多最近 200 行。
   *
   * 未知 provider → `status: 404`；非 language-server → `status: 400`；root 不在白名单 →
   * `status: 403`。
   */
  serverLogs(input: ServerLogsInput): ServerLogsResult {
    const raw: unknown = input
    if (!isRecord(raw)) {
      return { ok: false, message: 'logs request must be an object', status: 400 }
    }
    const providerIdRaw = raw['providerId']
    if (typeof providerIdRaw !== 'string' || providerIdRaw.trim() === '') {
      return { ok: false, message: 'providerId must be a non-empty string', status: 400 }
    }
    const providerId = providerIdRaw as ProviderId
    const rootRaw = raw['root']
    const sessionId = typeof raw['sessionId'] === 'string' && raw['sessionId'] !== '' ? raw['sessionId'] : undefined
    let resolvedRoot: { readonly ok: true; readonly root: string | undefined } | { readonly ok: false; readonly message: string; readonly status?: number }
    try {
      resolvedRoot = this.resolveRootInput(rootRaw, sessionId)
    } catch (error) {
      return { ok: false, message: messageOf(error), status: 400 }
    }
    if (!resolvedRoot.ok) return resolvedRoot
    const targetRoot = resolvedRoot.root

    let platform: LanguagePlatform | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      return { ok: false, message: `cannot access language platform: ${messageOf(error)}`, status: 500 }
    }
    if (platform === undefined) {
      return { ok: false, message: 'language platform is not available in this host', status: 503 }
    }
    const descriptor = this.findProvider(platform, providerId)
    if (descriptor === undefined) {
      return { ok: false, message: `provider "${providerId}" is not registered`, status: 404 }
    }
    if (descriptor.role !== 'language-server') {
      return {
        ok: false,
        message: `provider "${providerId}" is not a language-server provider`,
        status: 400,
      }
    }
    const engine = this.engineOf()
    let lines: string[] = []
    let failure: LspFailureRecord | undefined
    if (engine !== undefined) {
      if (targetRoot === undefined) {
        lines = this.engineLogs(engine, providerId)
        failure = this.latestFailure(this.failuresOf(engine, providerId))
      } else {
        const candidates = new Set<string>([targetRoot])
        if (this.canonicalRootOf(targetRoot) !== targetRoot) candidates.add(this.canonicalRootOf(targetRoot))
        for (const session of this.sessionsOf(engine, providerId)) {
          if (this.rootMatches(session.root, targetRoot)) candidates.add(session.root)
        }
        const failures = this.failuresOf(engine, providerId).filter((record) =>
          this.rootMatches(record.root, targetRoot),
        )
        for (const record of failures) {
          if (typeof record.root === 'string' && record.root !== '') candidates.add(record.root)
        }
        const seenLines = new Set<string>()
        for (const candidate of candidates) {
          for (const line of this.engineLogs(engine, providerId, candidate)) {
            if (seenLines.has(line)) continue
            seenLines.add(line)
            lines.push(line)
          }
        }
        failure = this.latestFailure(failures)
      }
      if (failure !== undefined && failure.logTail !== undefined) {
        for (const rawLine of failure.logTail.split(/\r?\n/u)) {
          const line = rawLine.slice(0, LSP_ENGINE_LOG_LINE_LIMIT)
          if (line === '') continue
          if (lines.some((existing) => logLineCoversTail(existing, line))) continue
          lines.push(line)
        }
        if (lines.length > LSP_ENGINE_LOG_LIMIT) lines = lines.slice(-LSP_ENGINE_LOG_LIMIT)
      }
    }
    return {
      ok: true,
      providerId,
      ...(targetRoot === undefined ? {} : { root: targetRoot }),
      lines,
    }
  }

  private platformOf(): LanguagePlatform | undefined {
    const value = this.platform
    return typeof value === 'function' ? value() : value
  }

  private engineOf(): ServerStatusEngineLike | undefined {
    const value = this.engine
    try {
      return typeof value === 'function' ? value() : value
    } catch {
      return undefined
    }
  }

  private findProvider(platform: LanguagePlatform, providerId: ProviderId): ProviderDescriptor | undefined {
    try {
      if (typeof platform.provider === 'function') {
        const view = platform.provider(providerId)
        const descriptor = descriptorFrom(view)
        if (descriptor !== undefined) return descriptor
      }
    } catch {
      // 回退到 providers() 列表
    }
    try {
      for (const view of platform.providers()) {
        const descriptor = descriptorFrom(view)
        if (descriptor !== undefined && descriptor.id === providerId) return descriptor
      }
    } catch {
      // 无法列出 = 找不到
    }
    return undefined
  }

  private providerStatusOf(
    platform: LanguagePlatform,
    providerId: ProviderId,
  ): ProviderStatus | undefined {
    try {
      if (typeof platform.providerStatus !== 'function') return undefined
      return platform.providerStatus(providerId)
    } catch {
      return undefined
    }
  }

  private sessionsOf(engine: ServerStatusEngineLike | undefined, providerId: ProviderId): LspSessionStatus[] {
    if (engine === undefined) return []
    try {
      if (typeof engine.sessionStatuses === 'function') {
        const list = engine.sessionStatuses(providerId)
        if (!Array.isArray(list)) return []
        return list.filter((session) => session.providerId === providerId)
      }
      if (typeof engine.sessionStatus === 'function') {
        const one = engine.sessionStatus(providerId)
        return one === undefined || one.providerId !== providerId ? [] : [one]
      }
    } catch {
      return []
    }
    return []
  }

  private failuresOf(
    engine: ServerStatusEngineLike | undefined,
    providerId: ProviderId,
  ): LspFailureRecord[] {
    if (engine === undefined) return []
    try {
      if (typeof engine.recentFailures === 'function') {
        const list = engine.recentFailures(providerId)
        if (!Array.isArray(list)) return []
        return list.filter((record) => record.providerId === providerId)
      }
      if (typeof engine.recentFailure === 'function') {
        const one = engine.recentFailure(providerId)
        return one === undefined || one.providerId !== providerId ? [] : [one]
      }
    } catch {
      return []
    }
    return []
  }

  private engineLogs(engine: ServerStatusEngineLike, providerId: ProviderId, root?: string): string[] {
    try {
      if (typeof engine.logsOf !== 'function') return []
      const lines = root === undefined ? engine.logsOf(providerId) : engine.logsOf(providerId, root)
      return Array.isArray(lines) ? lines.map((line) => String(line)) : []
    } catch {
      return []
    }
  }

  private latestFailure(
    failures: readonly LspFailureRecord[],
    root?: string,
  ): LspFailureRecord | undefined {
    let latest: LspFailureRecord | undefined
    for (const record of failures) {
      if (root !== undefined && record.root !== root) continue
      if (latest === undefined || record.at >= latest.at) latest = record
    }
    return latest
  }

  private canonicalRootOf(raw: string): string {
    const resolved = resolve(raw)
    try {
      return realpathSync(resolved)
    } catch {
      return resolved
    }
  }

  private rootMatches(left: string, right: string): boolean {
    if (left === right) return true
    return this.canonicalRootOf(left) === this.canonicalRootOf(right)
  }

  private resolveRootInput(
    rootRaw: unknown,
    sessionId: string | undefined,
  ):
    | { readonly ok: true; readonly root: string | undefined }
    | { readonly ok: false; readonly message: string; readonly status: number } {
    if (rootRaw === undefined || rootRaw === null) {
      if (
        typeof sessionId === 'string' &&
        sessionId !== '' &&
        this.sessionRoot !== undefined
      ) {
        try {
          const cwd = this.sessionRoot(sessionId)
          if (typeof cwd === 'string' && cwd.trim() !== '' && isAbsolute(cwd)) {
            return { ok: true, root: this.canonicalRootOf(resolve(cwd)) }
          }
        } catch {
          // 会话根解析失败按未给 root 处理（列出全部根）。
        }
      }
      return { ok: true, root: undefined }
    }
    if (
      typeof rootRaw !== 'string' ||
      rootRaw.trim() === '' ||
      rootRaw.includes('\0') ||
      !isAbsolute(rootRaw)
    ) {
      return { ok: false, message: 'root must be an absolute workspace path', status: 400 }
    }
    const requested = resolve(rootRaw)
    if (this.allowedRoots === undefined) return { ok: true, root: requested }
    let allowed: readonly string[]
    try {
      allowed = this.allowedRoots({
        root: requested,
        ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
      })
    } catch (error) {
      return {
        ok: false,
        message: `cannot determine allowed workspace roots: ${messageOf(error)}`,
        status: 403,
      }
    }
    const candidate = this.canonicalRootOf(requested)
    for (const rawCandidate of Array.isArray(allowed) ? allowed : []) {
      if (typeof rawCandidate !== 'string' || rawCandidate.trim() === '') continue
      const allowedResolved = resolve(rawCandidate.trim())
      const allowedCanonical = this.canonicalRootOf(allowedResolved)
      if (allowedResolved === requested || allowedCanonical === candidate) {
        return { ok: true, root: allowedCanonical }
      }
    }
    return {
      ok: false,
      message: `workspace root "${candidate}" is not an allowed workspace`,
      status: 403,
    }
  }

  /** 某 provider 在该 root 的生效 enabled 是否为 false；区分是否来自项目层覆盖。 */
  private settingsDisabledOf(
    platform: LanguagePlatform,
    providerId: ProviderId,
    root: string,
  ): { readonly disabled: boolean; readonly projectDisabled: boolean } {
    try {
      const resolved = platform.settingsOf(providerId, root)
      const record = resolved as unknown as {
        readonly value?: unknown
        readonly layers?: { readonly project?: unknown }
      }
      const value = isRecord(record.value) ? record.value : {}
      const project = isRecord(record.layers?.project) ? record.layers.project : {}
      const projectDisabled = project['enabled'] === false
      return {
        disabled: value['enabled'] === false || projectDisabled,
        projectDisabled,
      }
    } catch {
      return { disabled: false, projectDisabled: false }
    }
  }
}

// ─────────────────────────────── HTTP 层 ───────────────────────────────

function handleFailure(res: ServerResponse): void {
  if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
  else res.end()
}

function sendResult(res: ServerResponse, result: object): void {
  const record = result as Record<string, unknown>
  const status = typeof record['status'] === 'number' ? (record['status'] as number) : 200
  const body: Record<string, unknown> = { ...record }
  delete body['status']
  sendJson(res, status, body)
}

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)
  if (value === null) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 注册语言服务状态 / 日志 / 启停路由。
 *
 * 路由不显式声明 `auth`，沿用宿主默认的 `'required'`。返回幂等卸载函数。
 */
export function registerServerStatusRoutes(
  webServer: WebServerRouteLike,
  endpoint: ServerStatusEndpoint,
): () => void {
  const disposers: (() => void)[] = []

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_SERVERS_ROUTE,
      handler: (req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          if (!gateListRoute(req, res, webServer.host)) return
          let root: string | undefined
          let sessionId: string | undefined
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            root = queryParam(url, 'root')
            sessionId = queryParam(url, 'sessionId')
          } catch {
            // 非法 URL：按无查询参数处理
          }
          sendResult(
            res,
            root === undefined && sessionId === undefined
              ? endpoint.listServers()
              : endpoint.listServers({
                  ...(root === undefined ? {} : { root }),
                  ...(sessionId === undefined ? {} : { sessionId }),
                }),
          )
        })().catch(() => {
          handleFailure(res)
        })
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_SERVER_LOGS_ROUTE,
      handler: (req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          if (!gateListRoute(req, res, webServer.host)) return
          let providerId: string | undefined
          let root: string | undefined
          let sessionId: string | undefined
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            providerId = queryParam(url, 'providerId')
            root = queryParam(url, 'root')
            sessionId = queryParam(url, 'sessionId')
          } catch {
            // 非法 URL：providerId 缺失 → 400
          }
          sendResult(
            res,
            endpoint.serverLogs({
              providerId: providerId ?? '',
              ...(root === undefined ? {} : { root }),
              ...(sessionId === undefined ? {} : { sessionId }),
            }),
          )
        })().catch(() => {
          handleFailure(res)
        })
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_SERVER_ACTION_ROUTE,
      handler: (req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          if (!originTrusted(req)) {
            sendJson(res, 403, { ok: false, error: 'cross-origin requests are not allowed' })
            return
          }
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, message: 'request body must be a JSON object' })
            return
          }
          sendResult(res, await endpoint.serverAction(body.value))
        })().catch(() => {
          handleFailure(res)
        })
      },
    }),
  )

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 卸载期间的重复摘除不应影响其它清理。
      }
    }
  }
}
