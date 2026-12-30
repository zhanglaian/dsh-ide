/**
 * `@zhangzhian/dsh-ide-languages` 宿主 Cordis 插件入口（Language Platform v2）。
 *
 * 提供：
 * - `ctx.devtoolsLanguagePlatform`：语言平台内核（真实 Node 端口 + LSP 引擎）；
 * - `ctx.devtoolsKnowledge`：知识聚合服务；
 * - `ctx.devtoolsRoleGateway`：run / build / toolchain / test / debug 的角色调度网关。
 * - `ctx.devtoolsLanguageAgent`：Agent / 命令用的语言服务面（语言解析、通用 v2 Feature
 *   请求、有界诊断汇总、语言服务状态 / 日志 / 动作），与 7 个 `ide_*` Agent 工具共用
 *   同一份实现；只读工具在 `tools` 服务可用时挂载，缺失时安静降级。
 * - `ctx.devtoolsBuildAgent`：Agent / `/ide build` 用的构建服务面（模块 / 项目模型、
 *   classpath、异步编译句柄），与 5 个 `ide_build_*` 工具共用同一份实现；环境优先取
 *   `runs.workspaceEnvironment`，构建能力经 `devtoolsRoleGateway`。
 *
 * 宿主接线（W4）：
 * - 执行端口经 `createLazyExecutionPort(() => ctx.get('devtoolsExecution'))` 从
 *   `dsh-ide-runs` 懒取（runs 关掉/晚挂载时，执行请求以 `unavailable` 明确拒绝）；
 * - 工作区/外部只读/网络端口用本包的 Node 实现（`createNodePorts`）；
 * - LSP 引擎用 `attachLspEngine` 挂到内核（握手后回报有效 feature），文档源读
 *   `process.cwd()` 下的工作区相对 URI；`snippetSupport: true` 因为 W2 的纯 TS snippet
 *   引擎已随本包提供（客户端消费语言贡献的 snippets）；
 * - W4 设置面：`host/settings-endpoint.ts` 暴露 `GET /devtools-languages/providers` 与
 *   `POST /devtools-languages/settings`（Provider Schema / 状态 / 两层设置读写），与 W3
 *   路由共用同一个 webServer effect 与安全围栏；可选持久化 store 默认落
 *   `~/.dsh/dshIDE/language-platform-settings.json`（`DSH_LANGUAGE_PLATFORM_SETTINGS`
 *   覆盖；HOME 不可解析时不创建 store）。启动恢复异步进行、不阻塞注册；在途写由
 *   插件卸载时的 effect disposer 等待完成。工作区根可用
 *   `DSH_LANGUAGE_PLATFORM_PROJECT_ROOT` 覆盖；settings 端点按请求 root 读写内核里该根
 *   独立的 project 层（白名单 = live 会话 cwd + 平台根），不同根的覆盖互不串；保存后
 *   经 `onProviderSettingsChanged` 让对应 LSP 会话失效（global → 全部 root；project →
 *   目标 root），下次请求自动懒启动。LSP `settingsFor(provider, root)` 也按会话 root 取设置。
 * - W8 状态面：`host/server-status-endpoint.ts` 暴露 `GET /devtools-languages/servers`、
 *   `GET /devtools-languages/server-logs`、`POST /devtools-languages/server-action`
 *   （restart / stop：释放会话、清最近失败，下次请求自动重启），与 feature / settings
 *   路由共用同一个 webServer effect、安全围栏与卸载生命周期。
 * - 插件卸载时关闭全部 LSP 会话并清理平台状态。
 *
 * 服务通过 `ctx.effect` 绑定到插件自身 scope，插件卸载时自动回收；`tools` 可用时把
 * 只读知识查询工具挂到平台 Agent 工具面。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ExecutionPort, LanguageId, LanguageServerProvider, ProviderId } from '@zhangzhian/dsh-ide-shared/language-v2'
import { workspaceFileScopeOf } from '@zhangzhian/dsh-ide-shared/workspace-scope'
import { LanguagePlatform } from './host/kernel.js'
import { KnowledgeService } from './host/knowledge.js'
import { registerKnowledgeTools } from './host/knowledge-tool.js'
import { createLanguageAgentApi, type LanguageAgentApi } from './host/language-agent-api.js'
import { registerLanguageTools } from './host/language-tools.js'
import { createBuildAgentApi, type BuildAgentApi } from './host/build-agent-api.js'
import { registerBuildTools } from './host/build-tools.js'
import { createLazyExecutionPort, createNodePorts, lspDocumentSourceFromNode } from './host/ports.js'
import { RoleGateway } from './host/role-gateway.js'
import { attachLspEngine } from './host/lsp/engine.js'
import {
  LanguageFeatureEndpoint,
  registerLanguageFeatureRoutes,
  workspaceRootsForRequest,
  type SessionStoreLike,
  type WebServerRouteLike,
} from './host/remote.js'
import { SettingsEndpoint, registerSettingsRoutes } from './host/settings-endpoint.js'
import {
  ServerStatusEndpoint,
  registerServerStatusRoutes,
} from './host/server-status-endpoint.js'
import {
  ArtifactEndpoint,
  registerArtifactRoutes,
} from './host/artifact-endpoint.js'
import {
  AutoInstallOrchestrator,
  AutoInstallPreference,
  registerAutoInstallPreferenceRoutes,
} from './host/auto-install.js'
import {
  LanguageDocumentEndpoint,
  registerLanguageDocumentRoutes,
} from './host/document-endpoint.js'
import {
  createFileSettingsStore,
  defaultSettingsFilePath,
  PROJECT_ROOT_ENV,
} from './host/settings-store.js'

export const name = 'dsh-ide-languages'

/**
 * 语言服务空闲回收阈值：最后一个请求完成后再空闲 10 分钟，宿主自动销毁该
 * `(providerId, root)` 的 LSP 会话；下次请求会自动懒启动。与 v1 管理器的
 * 10 分钟空闲停止口径一致（v2 按请求计时，不依赖编辑器页签的 didClose）。
 */
export const LANGUAGE_SERVER_IDLE_TIMEOUT_MS = 10 * 60 * 1000

export { LanguagePlatform }
export { KnowledgeService }
export { RoleGateway }
export {
  createLanguageAgentApi,
  validateWorkspaceRelativePath,
  DEFAULT_DIAGNOSTICS_LIMIT,
  MAX_DIAGNOSTICS_LIMIT,
  DEFAULT_DIAGNOSTICS_MAX_FILES,
  MAX_DIAGNOSTICS_MAX_FILES,
  MAX_DIAGNOSTICS_SKIPPED,
  MAX_DIAGNOSTICS_DIRECTORIES,
  DIAGNOSTICS_SKIPPED_DIRECTORIES,
} from './host/language-agent-api.js'
export type {
  LanguageAgentApi,
  LanguageAgentApiOptions,
  LanguageAgentServerActionInput,
  LanguageAgentServerActionName,
  LanguageAgentServerActionResult,
  LanguageAgentServerList,
  LanguageAgentServerLogs,
  LanguageDiagnosticEntry,
  LanguageDiagnosticPosition,
  LanguageDiagnosticRange,
  LanguageDiagnosticsCounts,
  LanguageDiagnosticsInput,
  LanguageDiagnosticsResult,
  LanguageDiagnosticsScope,
  LanguageDiagnosticSeverity,
  WorkspacePathCheck,
} from './host/language-agent-api.js'
export {
  registerLanguageTools,
  boundDocumentSymbols,
  summarizeCodeActions,
  MAX_LOCATIONS,
  MAX_DOCUMENT_SYMBOLS,
  MAX_CODE_ACTIONS,
  DEFAULT_SERVICE_LOG_LINES,
  MAX_SERVICE_LOG_LINES,
} from './host/language-tools.js'
export {
  createBuildAgentApi,
  DEFAULT_MAX_BUILD_JOBS,
  MAX_BUILD_JOBS_LIMIT,
  MAX_BUILD_UNITS,
  MAX_BUILD_WARNINGS,
  MAX_CLASSPATH_ENTRIES,
  MAX_CLASSPATH_SYSTEM_ENTRIES,
  MAX_COMPILE_OUTPUT_CHARS,
  MAX_COMPILE_INITIAL_LOG_CHARS,
  MAX_COMPILE_REASON_CHARS,
  MAX_COMPILE_DIAGNOSTICS,
  MAX_COMPILE_COMMAND_ARGS,
  MAX_BUILD_MESSAGE_CHARS,
} from './host/build-agent-api.js'
export type {
  BuildAgentApi,
  BuildAgentApiOptions,
  BuildAgentEnvironmentReader,
  BuildAgentFailure,
  BuildAgentGateway,
  BuildAgentScopeInput,
  BuildAgentService,
  BuildAgentUnitRef,
  BuildClasspathInput,
  BuildClasspathResult,
  BuildCompileCancelResult,
  BuildCompileCommand,
  BuildCompileHandleInput,
  BuildCompileInput,
  BuildCompileResultView,
  BuildCompileStartResult,
  BuildCompileStatus,
  BuildCompileStatusResult,
  BuildModulesInput,
  BuildModulesResult,
} from './host/build-agent-api.js'
export { registerBuildTools } from './host/build-tools.js'
export {
  LanguageFeatureEndpoint,
  createNodeWorkspaceEditHost,
  registerLanguageFeatureRoutes,
  workspaceRootsForRequest,
  LANGUAGE_FEATURE_ROUTE,
  LANGUAGE_EXECUTE_COMMAND_ROUTE,
  LANGUAGE_SERVER_OPERATION_ROUTE,
  LANGUAGE_WORKSPACE_EDIT_ROUTE,
} from './host/remote.js'
export {
  SettingsEndpoint,
  registerSettingsRoutes,
  LANGUAGE_PROVIDERS_ROUTE,
  LANGUAGE_SETTINGS_ROUTE,
  MAX_PROVIDER_SETTINGS_VALUE_BYTES,
} from './host/settings-endpoint.js'
export type {
  ProviderSettingsLayer,
  ProviderLanguageSummary,
  ProviderSettingsListOptions,
  ProviderSettingsListResult,
  ProviderSettingsStatusView,
  ProviderSettingsUpdateInput,
  ProviderSettingsUpdateResult,
  ProviderSettingsView,
  SettingsEndpointOptions,
  ProviderSettingsRestoreResult,
} from './host/settings-endpoint.js'
export {
  ServerStatusEndpoint,
  registerServerStatusRoutes,
  LANGUAGE_SERVERS_ROUTE,
  LANGUAGE_SERVER_ACTION_ROUTE,
  LANGUAGE_SERVER_LOGS_ROUTE,
} from './host/server-status-endpoint.js'
export type {
  ServerActionRequest,
  ServerActionResult,
  ServerListOptions,
  ServerListResult,
  ServerLogsInput,
  ServerLogsResult,
  ServerState,
  ServerStatusEndpointOptions,
  ServerStatusEngineLike,
  ServerStatusView,
} from './host/server-status-endpoint.js'
export {
  ArtifactEndpoint,
  registerArtifactRoutes,
  LANGUAGE_ARTIFACTS_ROUTE,
  LANGUAGE_ARTIFACT_INSTALL_ROUTE,
  LANGUAGE_ARTIFACT_CANCEL_ROUTE,
  MAX_ARTIFACT_JOBS,
} from './host/artifact-endpoint.js'
export type {
  ArtifactAutoKind,
  ArtifactCancelInput,
  ArtifactCancelResult,
  ArtifactEndpointOptions,
  ArtifactFactView,
  ArtifactInstallInput,
  ArtifactInstallResult,
  ArtifactJobState,
  ArtifactJobView,
  ArtifactListInput,
  ArtifactListResult,
  ArtifactLogPort,
  ArtifactPlatformLike,
  ArtifactPlatformSource,
  ArtifactState,
  ArtifactView,
} from './host/artifact-endpoint.js'
export {
  applySettingsStoreWrite,
  createFileSettingsStore,
  defaultSettingsFilePath,
  emptySettingsSnapshot,
  normalizeSettingsStoreFile,
  serializeSettingsSnapshot,
  MAX_SETTINGS_STORE_BYTES,
  PROJECT_ROOT_ENV,
  SETTINGS_FILE_ENV,
  SETTINGS_FILE_NAME,
  SETTINGS_STORE_VERSION,
} from './host/settings-store.js'
export {
  LanguageDocumentEndpoint,
  registerLanguageDocumentRoutes,
  LANGUAGE_DOCUMENT_ROUTE,
  DEFAULT_DOCUMENT_TIMEOUT_MS,
  MAX_DOCUMENT_TIMEOUT_MS,
} from './host/document-endpoint.js'
export type {
  DocumentLocationKind,
  DocumentLocationValue,
  DocumentSourceView,
  LanguageDocumentEndpointOptions,
  LanguageDocumentFailure,
  LanguageDocumentRequestInput,
  LanguageDocumentResult,
} from './host/document-endpoint.js'
export {
  createNodeSourceDocumentFs,
  createSeenUris,
  readSourceDocument,
  EXTERNAL_DOCUMENT_MAX_BYTES,
  EXTERNAL_DOCUMENT_SNIFF_BYTES,
  SEEN_URIS_MAX,
} from './host/document-content.js'
export type {
  ReadSourceDocumentInput,
  ReadSourceDocumentOutcome,
  ReadSourceDocumentValue,
  SourceDocumentFailure,
  SourceDocumentFailureCode,
  SourceDocumentFs,
  SourceDocumentRoot,
} from './host/document-content.js'
export type {
  FileSettingsStore,
  SettingsStore,
  SettingsStoreIssue,
  SettingsStoreLoadResult,
  SettingsStoreSnapshot,
  StoredProviderSettings,
} from './host/settings-store.js'
export {
  loadManifestSettingsSchemas,
  loadManifestSettingsSchemasSync,
  MAX_SETTINGS_SCHEMA_BYTES,
} from './host/manifest-schemas.js'
export type {
  LoadManifestSettingsSchemasOptions,
  ManifestSettingsSchemaIssue,
  ManifestSettingsSchemaIssueCode,
  ManifestSettingsSchemaLoadResult,
} from './host/manifest-schemas.js'
export type {
  ApplyWorkspaceEditInput,
  EndpointApplyWorkspaceEditResult,
  EndpointExecuteCommandResult,
  EndpointFeatureResult,
  EndpointRevertWorkspaceEditResult,
  EndpointServerOperationResult,
  ExecuteServerCommandInput,
  ExecuteServerCommandValue,
  ExecuteServerOperationInput,
  LanguageExecuteCommandInput,
  LanguageFeatureEndpointOptions,
  LanguageFeatureRequestInput,
  LanguageServerOperationRequestInput,
  PreviewWorkspaceEditInput,
  RevertWorkspaceEditInput,
  SessionStoreLike,
  WebServerRouteLike,
  WorkspaceEditScopeInput,
} from './host/remote.js'
export * from './host/external-tools.js'
export * from './host/debug-backend.js'
export type * from './host/index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsLanguagePlatform: LanguagePlatform
    devtoolsKnowledge: KnowledgeService
    devtoolsRoleGateway: RoleGateway
    devtoolsLanguageAgent: LanguageAgentApi
    devtoolsBuildAgent: BuildAgentApi
  }
}

/** 插件体：构造内核 / 知识服务 / 角色网关并以服务形式提供，接入 LSP 引擎与只读知识工具。 */
export function apply(ctx: Context): void {
  // 执行底座由 dsh-ide-runs 提供（`ctx.devtoolsExecution`）；每次调用时懒取。
  // 集成测试的 mock ctx 可能没有 `get`：视为执行端口不可用，不在这里抛错。
  const execution = createLazyExecutionPort(() => {
    if (typeof ctx.get !== 'function') return undefined
    return ctx.get('devtoolsExecution') as ExecutionPort | undefined
  })
  const root = process.cwd()
  const ports = createNodePorts({ execution })
  const platform = new LanguagePlatform({ ports })
  let autoInstallOrchestrator: AutoInstallOrchestrator | undefined
  /*
   * 服务端 `workspace/applyEdit` 需要端点持有的 WorkspaceEdit 网关；引擎早于端点
   * 构造，用一格可变引用让回调在真正被调用时（端点已就绪）取到它。
   */
  const endpointRef: { current?: LanguageFeatureEndpoint } = {}
  const engine = attachLspEngine(platform, {
    execution,
    documents: lspDocumentSourceFromNode(root),
    // 恢复 v1 的 10 分钟空闲自动停服：请求结束后计时，期间有新请求会重置；
    // 到点销毁会话（下次请求懒启动），避免多个工作区的 jdtls 永久常驻。
    idleTimeoutMs: LANGUAGE_SERVER_IDLE_TIMEOUT_MS,
    // W2 的 snippet 引擎（client/snippets.ts）已可用：向 LSP 服务端声明 snippetSupport。
    snippetSupport: true,
    // 运行期解析按会话 root 取对应 project 层（多根互不串）。
    settingsFor: async (provider, root) => platform.settingsOf(provider.id, root).value,
    // W10：provider 定位不到服务器时，尝试首用自动安装受管产物；是否自动安装由
    // 服务设置的 `installPolicy` 决定（缺省沿用旧闸门），没装任何东西或策略不允许
    // 时返回 false，保持旧的 not-installed 失败路径。
    autoInstall: async (provider, context) =>
      autoInstallOrchestrator === undefined
        ? false
        : await autoInstallOrchestrator.ensure(provider, context),
    // 服务端请求 `workspace/applyEdit`：走与编辑器相同的 WorkspaceEdit 网关
    // （根白名单 → 预览/冲突拒绝 → 原子应用/回滚），成功带预览供编辑器刷新。
    applyEdit: async (edit, context) => {
      const target = endpointRef.current
      if (target === undefined) {
        return { applied: false, failureReason: 'the workspace edit service is not ready' }
      }
      const applied = await target.applyWorkspaceEdit({ root: context.root, edit })
      if (applied.ok) return { applied: true, preview: applied.preview }
      const reason = applied.issues
        .map((issue) => issue.message)
        .filter((message) => message !== '')
        .join('; ')
      return { applied: false, failureReason: reason === '' ? 'the workspace edit was rejected' : reason }
    },
  })
  const knowledge = new KnowledgeService(platform)
  const roleGateway = new RoleGateway(platform)
  /*
   * W3：Feature / WorkspaceEdit HTTP 端点。
   *
   * 平台经 `ctx.get` 惰性取（测试/单独装配时缺席返回可读失败）；工作区根白名单
   * 由 live 会话的 cwd + 平台根（`DSH_LANGUAGE_PLATFORM_PROJECT_ROOT` 或
   * `process.cwd()`）现算，客户端传来的 root 只是待校验的候选，不是授权来源。
   *
   * 集成测试的 mock ctx 没有 `get` / `webServer`：此时不注册路由（也不多挂
   * effect），其余插件的接线与测试断言保持兼容。
   */
  const serviceOf = (name: string): unknown => {
    if (typeof ctx.get !== 'function') return undefined
    try {
      return ctx.get(name)
    } catch {
      return undefined
    }
  }
  const sessions = (): SessionStoreLike | undefined => serviceOf('sessions') as SessionStoreLike | undefined
  const sessionRootOf = (sessionId: string): string | undefined => {
    try {
      const cwd = sessions()?.get?.(sessionId)?.header?.cwd
      return typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : undefined
    } catch {
      return undefined
    }
  }
  const projectRootOf = (): string => {
    const configured = process.env[PROJECT_ROOT_ENV]
    return configured !== undefined && configured.trim() !== '' ? configured : process.cwd()
  }
  const endpoint = new LanguageFeatureEndpoint({
    platform: () => {
      const fromContext = serviceOf('devtoolsLanguagePlatform') as LanguagePlatform | undefined
      return fromContext ?? platform
    },
    allowedRoots: (input) => workspaceRootsForRequest(sessions(), input.sessionId, projectRootOf()),
    // 通用 `workspace/executeCommand`：只交给真正注册为该语言语言服务的 provider；
    // 命令是否被服务端声明由 LSP 会话按 initialize 的能力再校验。
    executeCommand: async (input) => {
      const registered = platform.provider(input.providerId as ProviderId)
      const implementation = registered?.implementation as LanguageServerProvider | undefined
      if (implementation === undefined || implementation.role !== 'language-server') {
        throw new Error(
          `provider "${input.providerId}" is not a registered language-server provider for language "${input.languageId}"`,
        )
      }
      const controller = new AbortController()
      return await engine.executeCommand(implementation, input.command, input.args, {
        root: input.root,
        languageId: input.languageId as LanguageId,
        providerId: input.providerId as ProviderId,
        signal: controller.signal,
        log: (level, message) => {
          if (level === 'warn') warnHost(`dsh-ide-languages: ${message}`)
        },
      })
    },
    // provider 声明的编辑器扩展操作（需要表单输入的私有重构，如 Change Signature）。
    serverOperation: async (input) => {
      const registered = platform.provider(input.providerId as ProviderId)
      const implementation = registered?.implementation as LanguageServerProvider | undefined
      if (implementation === undefined || implementation.role !== 'language-server') {
        throw new Error(
          `provider "${input.providerId}" is not a registered language-server provider for language "${input.languageId}"`,
        )
      }
      const controller = new AbortController()
      return await engine.operation(implementation, input.operation, input.input, {
        root: input.root,
        languageId: input.languageId as LanguageId,
        providerId: input.providerId as ProviderId,
        signal: controller.signal,
        log: (level, message) => {
          if (level === 'warn') warnHost(`dsh-ide-languages: ${message}`)
        },
      })
    },
  })
  endpointRef.current = endpoint
  /*
   * W4：Provider 设置端点（GET /devtools-languages/providers、POST /devtools-languages/settings）。
   *
   * 与 Feature / WorkspaceEdit 端点共用同一个 webServer、同一条 effect 与同一套围栏
   * （回环 Host / CSRF / JSON 限长）；不额外增加 effect，既有 mock ctx 的 effect
   * 计数保持不变。
   */
  const warnHost = (message: string): void => {
    try {
      const logger = (ctx as unknown as { logger?: { warn?: (text: string) => void } }).logger
      if (typeof logger?.warn === 'function') logger.warn(message)
    } catch {
      // 日志失败不影响启动 / 保存。
    }
  }
  /*
   * W4 持久化：默认文件后备只在能解析路径且 ctx 有 `get`（真实宿主 / 带宿主面的
   * 集成）时创建；不主动写盘（首次成功保存才创建文件）。mock ctx 无 `get` 时纯内存。
   * 启动恢复异步进行（单飞），不阻塞平台 / 语言包注册。
   */
  const settingsStore = (() => {
    if (typeof ctx.get !== 'function') return undefined
    const filePath = defaultSettingsFilePath()
    return filePath === undefined ? undefined : createFileSettingsStore(filePath)
  })()
  const settingsEndpoint = new SettingsEndpoint({
    platform: () => {
      const fromContext = serviceOf('devtoolsLanguagePlatform') as LanguagePlatform | undefined
      return fromContext ?? platform
    },
    ...(settingsStore === undefined ? {} : { store: settingsStore }),
    projectRoot: () => projectRootOf(),
    allowedRoots: (input) => workspaceRootsForRequest(sessions(), input.sessionId, projectRootOf()),
    sessionRoot: sessionRootOf,
    // 设置变化后让对应 LSP 会话失效：清除旧会话与最近失败，下次请求自动懒启动。
    onProviderSettingsChanged: async (providerId, root) => {
      await engine.disposeProvider(providerId, root)
      engine.clearFailure(providerId, root)
      autoInstallOrchestrator?.forget(providerId, root)
    },
    onIssue: (issue) => {
      warnHost(`dsh-ide-languages: provider settings: ${issue.message}`)
    },
  })
  /*
   * W8：语言服务状态 / 日志 / 启停端点（GET servers、GET server-logs、POST server-action）。
   * 与 settings / feature 路由共用同一个 webServer effect 与围栏；不新增 effect。
   */
  const serverStatusEndpoint = new ServerStatusEndpoint({
    platform: () => {
      const fromContext = serviceOf('devtoolsLanguagePlatform') as LanguagePlatform | undefined
      return fromContext ?? platform
    },
    engine: () => engine,
    allowedRoots: (input) => workspaceRootsForRequest(sessions(), input.sessionId, projectRootOf()),
    sessionRoot: sessionRootOf,
    installStates: () => autoInstallOrchestrator?.listActive() ?? [],
    onLifecycleAction: ({ providerId, root }) => {
      autoInstallOrchestrator?.forget(providerId, root)
    },
    onProjectEnabledChange: async ({ providerId, root, enabled }) => {
      const result = await settingsEndpoint.setProjectEnabled(providerId, enabled, { root })
      return result.ok ? { ok: true } : { ok: false, message: result.message, status: 400 }
    },
  })
  /*
   * Batch 1：Agent / 命令共用的语言服务面。诊断扫描复用上述 Feature / 状态端点与
   * Node workspace 端口（不走 HTTP loopback）；工具、`/ide` 命令与其它插件都经
   * 这一个 `devtoolsLanguageAgent` 服务访问语言能力。
   */
  const languageAgent = createLanguageAgentApi({
    platform: () => {
      const fromContext = serviceOf('devtoolsLanguagePlatform') as LanguagePlatform | undefined
      return fromContext ?? platform
    },
    endpoint,
    serverStatus: serverStatusEndpoint,
    workspace: ports.workspace,
  })
  /*
   * Batch 2 C：Agent / `/ide build` 共用的构建服务面。
   *
   * - 构建事实 / classpath / 编译都经 `devtoolsRoleGateway`（真实宿主优先取上下文里
   *   已注册的网关），不 import 具体构建包；
   * - 环境变量优先 `runs.workspaceEnvironment(scope)`（与运行 / 构建共用工具链环境），
   *   runs 服务缺席、形状不符或抛错时退回 process.env（由服务内部处理）；
   * - 编译是后台 Promise + 有界 job 表（不是新执行器 / 队列）；插件卸载时 dispose 会
   *   中止运行中的编译并清空句柄。
   */
  const buildAgent = createBuildAgentApi({
    gateway: () => {
      const fromContext = serviceOf('devtoolsRoleGateway') as RoleGateway | undefined
      return fromContext ?? roleGateway
    },
    env: async ({ root, sessionId }) => {
      const runs = serviceOf('runs') as
        | { workspaceEnvironment?: (scope: unknown) => Promise<Record<string, string>> | Record<string, string> }
        | undefined
      if (typeof runs?.workspaceEnvironment !== 'function') return undefined
      try {
        const env = await runs.workspaceEnvironment(workspaceFileScopeOf(sessionId ?? '', root))
        return env !== null && typeof env === 'object' && !Array.isArray(env) ? env : undefined
      } catch {
        return undefined
      }
    },
  })
  /*
   * W8：受管语言服务器产物（GET artifacts、POST artifacts/install | cancel）。
   * 安装成功后清理对应 provider 的会话与失败记录，下次请求重新定位新产物。
   */
  const artifactEndpoint = new ArtifactEndpoint({
    platform: () => {
      const fromContext = serviceOf('devtoolsLanguagePlatform') as LanguagePlatform | undefined
      return fromContext ?? platform
    },
    allowedRoots: (input) => workspaceRootsForRequest(sessions(), input.sessionId, projectRootOf()),
    defaultRoot: () => projectRootOf(),
    onInstalled: async (providerId, root) => {
      const id = providerId as ProviderId
      autoInstallOrchestrator?.forget(providerId, root)
      await engine.disposeProvider(id, root)
      engine.clearFailure(id, root)
    },
    log: { warn: (message) => warnHost(`dsh-ide-languages: ${message}`) },
  })
  const autoInstallPreference = new AutoInstallPreference({
    log: (message) => warnHost(`dsh-ide-languages: ${message}`),
  })
  autoInstallOrchestrator = new AutoInstallOrchestrator({
    artifacts: artifactEndpoint,
    // 旧全局自动安装开关端点仅为兼容保留，不再作为运行时闸门；按服务的
    // `installPolicy` 才是有效入口。始终返回 true，避免历史落盘的 false 阻塞
    // 显式 auto（以及缺省策略下的旧行为）。
    enabled: () => true,
    log: (level, message) => {
      if (level === 'warn') warnHost(`dsh-ide-languages: ${message}`)
    },
  })
  /*
   * 外部只读文档 / 类源码端点（v2）：正文读取只在宿主按许可清单进行；根白名单与
   * Feature / 设置 / 状态端点同源。provider 私有的虚拟只读文档（如库类源码）
   * 经 provider 声明的 `documentProtocols` 有序 LSP 内容请求读取，核心不写具体语言。
   */
  const documentEndpoint = new LanguageDocumentEndpoint({
    platform: () => {
      const fromContext = serviceOf('devtoolsLanguagePlatform') as LanguagePlatform | undefined
      return fromContext ?? platform
    },
    engine: () => engine,
    allowedRoots: (input) => workspaceRootsForRequest(sessions(), input.sessionId, projectRootOf()),
    log: (level, message) => {
      if (level === 'warn') warnHost(`dsh-ide-languages: ${message}`)
    },
  })
  const webServer = serviceOf('webServer') as WebServerRouteLike | undefined
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(
      () => {
        const disposeFeatures = registerLanguageFeatureRoutes(webServer, endpoint)
        const disposeDocuments = registerLanguageDocumentRoutes(webServer, documentEndpoint)
        const disposeSettings = registerSettingsRoutes(webServer, settingsEndpoint)
        const disposeServerStatus = registerServerStatusRoutes(webServer, serverStatusEndpoint)
        const disposeArtifacts = registerArtifactRoutes(webServer, artifactEndpoint)
        const disposeAutoInstall = registerAutoInstallPreferenceRoutes(webServer, autoInstallPreference)
        return () => {
          disposeAutoInstall()
          disposeArtifacts()
          disposeServerStatus()
          disposeSettings()
          disposeDocuments()
          disposeFeatures()
        }
      },
      'dsh-ide-languages: feature endpoints',
    )
  } else if (typeof ctx.inject === 'function') {
    /*
     * webServer 晚于本插件就绪时等它出现再挂路由（动态 inject 不会阻塞本插件
     * 其余服务）。已经拿到 webServer 时不走这里，避免重复注册同一路径。
     */
    ctx.inject(['webServer'], (scope) => {
      const scoped = scope as unknown as {
        webServer?: WebServerRouteLike
        get?: (name: string) => unknown
      }
      const server =
        scoped.webServer ??
        (typeof scoped.get === 'function' ? (scoped.get('webServer') as WebServerRouteLike | undefined) : undefined)
      if (server === undefined || typeof server.register !== 'function') return
      scope.effect(
        () => {
          const disposeFeatures = registerLanguageFeatureRoutes(server, endpoint)
          const disposeDocuments = registerLanguageDocumentRoutes(server, documentEndpoint)
          const disposeSettings = registerSettingsRoutes(server, settingsEndpoint)
          const disposeServerStatus = registerServerStatusRoutes(server, serverStatusEndpoint)
          const disposeArtifacts = registerArtifactRoutes(server, artifactEndpoint)
          const disposeAutoInstall = registerAutoInstallPreferenceRoutes(server, autoInstallPreference)
          return () => {
            disposeAutoInstall()
            disposeArtifacts()
            disposeServerStatus()
            disposeSettings()
            disposeDocuments()
            disposeFeatures()
          }
        },
        'dsh-ide-languages: feature endpoints',
      )
    })
  }

  ctx.effect(
    () => () => {
      void engine.disposeAll()
      endpoint.dispose()
      return settingsEndpoint.disposeAndFlush().finally(() => {
        platform.dispose()
      })
    },
    'dsh-ide-languages: language server engine',
  )
  ctx.effect(
    () => ctx.provide('devtoolsLanguagePlatform', platform),
    'dsh-ide-languages: language platform',
  )
  ctx.effect(
    () => ctx.provide('devtoolsKnowledge', knowledge),
    'dsh-ide-languages: knowledge service',
  )
  ctx.effect(
    () => ctx.provide('devtoolsRoleGateway', roleGateway),
    'dsh-ide-languages: role gateway',
  )
  ctx.effect(
    () => ctx.provide('devtoolsLanguageAgent', languageAgent),
    'dsh-ide-languages: language agent service',
  )
  ctx.effect(
    () => {
      const disposeProvide = ctx.provide('devtoolsBuildAgent', buildAgent)
      return () => {
        buildAgent.dispose()
        disposeProvide()
      }
    },
    'dsh-ide-languages: build agent service',
  )
  // tools 是可选的平台服务：缺席时知识服务仍可用；集成测试的 mock ctx 可能没有 inject。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      registerKnowledgeTools(scope, knowledge)
      registerLanguageTools(scope, languageAgent)
      registerBuildTools(scope, buildAgent)
    })
  }
}
