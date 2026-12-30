/**
 * `dsh-ide-agent` 消费的宿主服务契约（**结构化类型**）。
 *
 * 这里故意不 import `@zhangzhian/dsh-ide-languages`：本包只通过
 * `ctx.get('devtoolsLanguageAgent')` 惰性读取服务，没装语言包时也要能加载、
 * 给出可读错误。字段与 `.scratch/ide-agent/batch1-contract.md` 的服务契约一致。
 *
 * @module @zhangzhian/dsh-ide-agent/types
 */

/** 诊断严重度（与语言平台的 DTO 一致）。 */
export type IdeDiagnosticSeverity = 'error' | 'warning' | 'information' | 'hint'

/** 0-based 行列位置。 */
export interface IdePosition {
  readonly line: number
  readonly character: number
}

/** 诊断范围。 */
export interface IdeRange {
  readonly start: IdePosition
  readonly end: IdePosition
}

/** 一条诊断。 */
export interface IdeDiagnostic {
  readonly uri: string
  readonly severity: IdeDiagnosticSeverity
  readonly message: string
  readonly range: IdeRange
  readonly code?: string | number | undefined
  readonly source?: string | undefined
  readonly providerId?: string | undefined
}

/** `/ide problems` 的计数摘要。 */
export interface IdeDiagnosticCounts {
  readonly error: number
  readonly warning: number
  readonly information: number
  readonly hint: number
  readonly total: number
}

/** `devtoolsLanguageAgent.diagnostics()` 的结果。 */
export type IdeDiagnosticsResult =
  | {
      readonly ok: true
      readonly root: string
      readonly scope: 'file' | 'directory' | 'workspace'
      readonly filesScanned: number
      readonly filesWithDiagnostics: number
      readonly counts: IdeDiagnosticCounts
      readonly diagnostics: readonly IdeDiagnostic[]
      readonly truncated: boolean
      readonly skipped?: readonly string[] | undefined
    }
  | {
      readonly ok: false
      readonly failure: { readonly code: string; readonly message: string }
    }

/** `devtoolsLanguageAgent.diagnostics()` 的入参。 */
export interface IdeDiagnosticsInput {
  readonly root: string
  readonly sessionId?: string | undefined
  readonly path?: string | undefined
  readonly languageId?: string | undefined
  readonly limit?: number | undefined
  readonly maxFiles?: number | undefined
}

/** 语言服务状态行（`ServerStatusView` 的最小子集）。 */
export interface IdeServerStatus {
  readonly providerId: string
  readonly root?: string | undefined
  readonly languageId?: string | undefined
  readonly state: 'starting' | 'ready' | 'failed' | 'stopped' | 'disabled' | 'installing'
  readonly healthy: boolean
  readonly message?: string | undefined
  readonly code?: string | undefined
  readonly pid?: number | undefined
  readonly logTail?: string | undefined
  readonly projectDisabled?: boolean | undefined
}

/** `devtoolsLanguageAgent.listServers()` 的结果。 */
export type IdeListServersResult =
  | { readonly ok: true; readonly servers: readonly IdeServerStatus[] }
  | { readonly ok: false; readonly message: string }

/** `devtoolsLanguageAgent.serverLogs()` 的结果。 */
export type IdeServerLogsResult =
  | {
      readonly ok: true
      readonly providerId: string
      readonly root?: string | undefined
      readonly lines: readonly string[]
    }
  | { readonly ok: false; readonly message: string }

/** 语言服务可执行的项目级动作。 */
export type IdeServerAction = 'restart' | 'stop' | 'disable-project' | 'enable-project'

/** `devtoolsLanguageAgent.serverAction()` 的入参。 */
export interface IdeServerActionInput {
  readonly action: IdeServerAction
  readonly providerId: string
  readonly root?: string | undefined
  readonly sessionId?: string | undefined
}

/** `devtoolsLanguageAgent.serverAction()` 的结果。 */
export type IdeServerActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string }

/**
 * `dsh-ide-languages` 提供的公共 Host 服务 `devtoolsLanguageAgent`。
 *
 * 命令与语言 Agent 工具共用同一份实现，不读内部端点、不走 HTTP 环回。
 */
export interface IdeLanguageAgentApi {
  diagnostics(input: IdeDiagnosticsInput): Promise<IdeDiagnosticsResult>
  listServers(input?: {
    readonly root?: string | undefined
    readonly sessionId?: string | undefined
  }): IdeListServersResult
  serverLogs(input: {
    readonly providerId: string
    readonly root?: string | undefined
    readonly sessionId?: string | undefined
  }): IdeServerLogsResult
  serverAction(input: IdeServerActionInput): Promise<IdeServerActionResult>
}

/** 命令处理器从 `agent.session.header` 只需要读到的字段。 */
export interface IdeAgentLike {
  readonly session?:
    | {
        readonly header?:
          | {
              readonly id?: string | undefined
              readonly cwd?: string | undefined
            }
          | undefined
      }
    | undefined
}

/** 只通过 `get()` 惰性读取可选服务的读取面（Cordis Context 或测试替身）。 */
export interface IdeServiceReader {
  get(name: string): unknown
}

/** 构建服务失败的可读形状（不含堆栈）。 */
export interface IdeBuildFailure {
  readonly code: string
  readonly message: string
}

/** 构建单元（`devtoolsBuildAgent.modules()` 的最小展示形状）。 */
export interface IdeBuildUnit {
  readonly id: string
  readonly name: string
  readonly dir: string
  readonly kind?: string | undefined
  readonly sourceRoots?: readonly string[] | undefined
  readonly outputDirs?: readonly string[] | undefined
  readonly resourceDirs?: readonly string[] | undefined
}

/** 构建告警。 */
export interface IdeBuildWarning {
  readonly code: string
  readonly message: string
  readonly unit?: string | undefined
}

/** 构建单元引用。 */
export interface IdeBuildUnitRef {
  readonly id: string
  readonly name: string
  readonly dir: string
}

/** `devtoolsBuildAgent.modules()` 的入参。 */
export interface IdeBuildModulesInput {
  readonly root: string
  readonly sessionId?: string | undefined
  readonly path?: string | undefined
}

/** `devtoolsBuildAgent.modules()` 的结果。 */
export type IdeBuildModulesResult =
  | {
      readonly ok: true
      readonly providerId: string
      readonly units: readonly IdeBuildUnit[]
      readonly matchedUnitId?: string | undefined
      readonly warnings: readonly IdeBuildWarning[]
      readonly truncated: boolean
      readonly total: number
    }
  | { readonly ok: false; readonly failure: IdeBuildFailure }

/** `devtoolsBuildAgent.classpath()` 的入参（`path` 优先于 `unit`）。 */
export interface IdeBuildClasspathInput {
  readonly root: string
  readonly sessionId?: string | undefined
  readonly unit?: string | undefined
  readonly path?: string | undefined
}

/** `devtoolsBuildAgent.classpath()` 的结果。 */
export type IdeBuildClasspathResult =
  | {
      readonly ok: true
      readonly providerId: string
      readonly unit: IdeBuildUnitRef
      readonly entries: readonly string[]
      readonly systemEntries?: readonly string[] | undefined
      readonly warnings: readonly IdeBuildWarning[]
      readonly truncated: boolean
      readonly total: number
      readonly systemTotal?: number | undefined
    }
  | { readonly ok: false; readonly failure: IdeBuildFailure }

/** `devtoolsBuildAgent.compile()` 的入参（`path` 优先于 `unit`）。 */
export interface IdeBuildCompileInput {
  readonly root: string
  readonly sessionId?: string | undefined
  readonly unit?: string | undefined
  readonly path?: string | undefined
}

/** `devtoolsBuildAgent.compile()` 的启动结果（立即返回 buildId）。 */
export type IdeBuildCompileStartResult =
  | {
      readonly ok: true
      readonly buildId: string
      readonly providerId: string
      readonly unit: IdeBuildUnitRef
      readonly status: 'running'
    }
  | { readonly ok: false; readonly failure: IdeBuildFailure }

/** `devtoolsBuildAgent.compileStatus()` / `compileCancel()` 的句柄入参。 */
export interface IdeBuildHandleInput {
  readonly sessionId: string
  readonly root: string
  readonly buildId: string
}

/** 编译命令事实（有界）。 */
export interface IdeBuildCompileCommand {
  readonly label: string
  readonly argv: readonly string[]
  readonly exitCode?: number | undefined
}

/** 编译结果视图（有界、无裸堆栈）。 */
export interface IdeBuildCompileResultView {
  readonly ok: boolean
  readonly ms: number
  readonly output?: string | undefined
  readonly reason?: string | undefined
  readonly initialLog?: string | undefined
  readonly diagnostics?: readonly IdeDiagnostic[] | undefined
  readonly command?: IdeBuildCompileCommand | undefined
  readonly truncated: boolean
  readonly truncatedFields?: readonly string[] | undefined
}

/** 编译句柄状态。 */
export type IdeBuildCompileStatus = 'running' | 'done' | 'failed' | 'cancelled'

/** `devtoolsBuildAgent.compileStatus()` 的结果。 */
export type IdeBuildCompileStatusResult =
  | {
      readonly ok: true
      readonly buildId: string
      readonly providerId: string
      readonly unit: IdeBuildUnitRef
      readonly status: IdeBuildCompileStatus
      readonly result?: IdeBuildCompileResultView | undefined
    }
  | { readonly ok: false; readonly failure: IdeBuildFailure }

/** `devtoolsBuildAgent.compileCancel()` 的结果。 */
export type IdeBuildCompileCancelResult =
  | { readonly ok: true; readonly cancelled: boolean }
  | { readonly ok: false; readonly failure: IdeBuildFailure }

/**
 * `dsh-ide-languages` 提供的公共 Host 服务 `devtoolsBuildAgent`（结构化类型）。
 *
 * 与构建 Agent 工具共用同一份实现；本包不 import 语言包。
 */
export interface IdeBuildAgentApi {
  modules(input: IdeBuildModulesInput): Promise<IdeBuildModulesResult>
  classpath(input: IdeBuildClasspathInput): Promise<IdeBuildClasspathResult>
  compile(input: IdeBuildCompileInput): Promise<IdeBuildCompileStartResult>
  compileStatus(input: IdeBuildHandleInput): IdeBuildCompileStatusResult
  compileCancel(input: IdeBuildHandleInput): IdeBuildCompileCancelResult
}

/** 构造给 `runs` 测试服务的工作区作用域（兼容新旧 DSH 作用域形状）。 */
export interface IdeWorkspaceScope {
  readonly sessionId: string
  readonly roots?: readonly unknown[] | undefined
  readonly workspaceRoot?: string | undefined
}

/** `runs.testDiscover()` 的请求（可选按工作区相对路径 / 语言收窄）。 */
export interface IdeTestDiscoverInput {
  readonly uri?: string | undefined
  readonly languageId?: string | undefined
}

/** 发现出来的测试项（树形）。 */
export interface IdeTestItemView {
  readonly providerId?: string | undefined
  readonly id: string
  readonly label?: string | undefined
  readonly kind?: string | undefined
  readonly uri?: string | undefined
  readonly debug?: boolean | undefined
  readonly children?: readonly IdeTestItemView[] | undefined
}

/** 一个 test provider 及其发现结果。 */
export interface IdeTestProviderView {
  readonly providerId: string
  readonly label?: string | undefined
  readonly items: readonly IdeTestItemView[]
}

/** 发现阶段的一条诊断。 */
export interface IdeTestIssueView {
  readonly providerId?: string | undefined
  readonly code: string
  readonly message: string
}

/** `runs.testDiscover()` 的返回体。 */
export interface IdeTestDiscoveryView {
  readonly providers: readonly IdeTestProviderView[]
  readonly issues: readonly IdeTestIssueView[]
}

/** 测试 provider 失败信息（结构化子集）。 */
export interface IdeTestFailure {
  readonly code?: string | undefined
  readonly message?: string | undefined
  readonly logTail?: string | undefined
  readonly domain?: string | undefined
  readonly providerId?: string | undefined
}

/** 单个测试项的运行结果。 */
export interface IdeTestResultEntry {
  readonly id: string
  readonly status: string
  readonly durationMs?: number | undefined
  readonly message?: string | undefined
  readonly outputTail?: string | undefined
  readonly failure?: IdeTestFailure | undefined
}

/** 一次测试运行的结果。 */
export interface IdeTestRunResult {
  readonly status: string
  readonly results: readonly IdeTestResultEntry[]
  readonly durationMs?: number | undefined
  readonly outputTail?: string | undefined
  readonly cancelled?: boolean | undefined
  readonly failure?: IdeTestFailure | undefined
}

/** `runs.testRun()` 的请求（`requestId` 用于取消定位）。 */
export interface IdeTestRunInput {
  readonly providerId: string
  readonly items: readonly string[]
  readonly requestId?: string | undefined
}

/** `runs.testRun()` 的返回体。 */
export interface IdeTestRunOutcome {
  readonly providerId: string
  readonly result: IdeTestRunResult
  readonly requestId?: string | undefined
}

/** `runs.testCancel()` 的返回体。 */
export interface IdeTestCancelResult {
  readonly cancelled: boolean
}

/**
 * 本包消费的 `runs` 服务最小面（`RunsService` 结构上满足）。
 *
 * 测试运行按会话 + `requestId` 隔离；root 只来自命令解析出的会话作用域。
 */
export interface IdeTestService {
  testDiscover(
    scope: IdeWorkspaceScope,
    request: IdeTestDiscoverInput | string,
  ): Promise<IdeTestDiscoveryView>
  testRun(scope: IdeWorkspaceScope, request: IdeTestRunInput): Promise<IdeTestRunOutcome>
  testCancel(scope: IdeWorkspaceScope, requestId: string): Promise<IdeTestCancelResult>
}

/** 测试运行句柄状态。 */
export type IdeTestRunStatus = 'running' | 'done' | 'failed' | 'cancelled'

/** 测试结果计数。 */
export interface IdeTestCounts {
  readonly passed: number
  readonly failed: number
  readonly skipped: number
  readonly cancelled: number
  readonly total: number
}

/** 有界的失败项摘要。 */
export interface IdeTestFailureSummary {
  readonly id: string
  readonly status: string
  readonly durationMs?: number | undefined
  readonly message?: string | undefined
  readonly failure?: { readonly code?: string | undefined; readonly message?: string | undefined } | undefined
  readonly outputTail?: string | undefined
}

/** 通用可读失败（code / message 均可选，便于直接映射服务返回）。 */
export interface IdeFailure {
  readonly code?: string | undefined
  readonly message?: string | undefined
}

/** `/ide test result <runId>` 的返回值（有界摘要）。 */
export interface IdeTestRunValue {
  readonly ok: boolean
  readonly runId: string
  readonly providerId?: string | undefined
  readonly status?: IdeTestRunStatus | undefined
  readonly counts?: IdeTestCounts | undefined
  readonly failures?: readonly IdeTestFailureSummary[] | undefined
  readonly failuresTruncated?: boolean | undefined
  readonly outputTail?: string | undefined
  readonly outputTailTruncated?: boolean | undefined
  readonly durationMs?: number | undefined
  readonly truncated?: boolean | undefined
  readonly failure?: IdeFailure | undefined
}

/** `/ide test run` 的启动结果。 */
export interface IdeTestRunStartValue {
  readonly ok: boolean
  readonly runId?: string | undefined
  readonly providerId?: string | undefined
  readonly status?: IdeTestRunStatus | undefined
  readonly itemCount?: number | undefined
  readonly failure?: IdeFailure | undefined
}

/** `/ide test cancel` 的结果（`status` 是取消前记录到的状态）。 */
export interface IdeTestCancelValue {
  readonly ok: boolean
  readonly cancelled: boolean
  readonly status?: IdeTestRunStatus | undefined
  readonly failure?: IdeFailure | undefined
}

/** 人类命令专用测试运行记录的最小面（测试替身与 `IdeTestRunStore` 均满足）。 */
export interface IdeTestRunStoreLike {
  start(
    service: IdeTestService,
    scope: IdeWorkspaceScope,
    providerId: string,
    items: readonly string[],
  ): IdeTestRunStartValue
  result(sessionId: string, runId: string): IdeTestRunValue
  cancel(
    service: IdeTestService,
    sessionId: string,
    runId: string,
  ): Promise<IdeTestCancelValue>
}

/** 命令返回值（与 DSH `CommandResult` 同形；UI 直接渲染，不进入模型历史）。 */
export type IdeCommandOutcome =
  | { readonly kind: 'success'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string }

/** `runIdeCommand()` 的入参。 */
export interface IdeCommandRequest {
  readonly rawInput: string
  readonly agent: IdeAgentLike
  readonly signal?: AbortSignal | undefined
  /** 宿主上下文；只通过 `get()` 读取 `workingDirectory` / `devtoolsLanguageAgent` / `devtoolsBuildAgent` / `runs`。 */
  readonly ctx: IdeServiceReader
  /**
   * 可选的测试运行记录存储；插件路径每个实例传一份，直接调用 `runIdeCommand`
   * 时省略则使用模块级有界默认存储（同一进程内跨命令保持句柄）。
   */
  readonly testRuns?: IdeTestRunStoreLike | undefined
}
