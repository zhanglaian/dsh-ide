/**
 * Language Platform v2 —— 角色调度网关（W4，ADR-0035 §3.3 / §4.3）。
 *
 * 用 `LanguagePlatform` 的公开方法（`resolveRoleProviders` / `portsFor` / `provider` /
 * `providerStatus`）为 run / build / toolchain / test / debug 各角色做专用解析与调度：
 *
 * - **解析**：走内核的角色解析器（用户顺序 → 优先级 → canonical id，排除禁用/不健康/
 *   optIn 未启用/缺能力者），不重写 shared 规则。
 * - **显式 providerId**（`runPrepare` / `runResolveArgv` / `buildProjectModel` /
 *   `buildUnitForFile` / `buildClasspath` / `buildCompile` / `toolchain*` / `testRun` /
 *   `resolveDebugAdapter`）：先校验 provider 存在、角色匹配、启用且健康、声明了该能力
 *   （运行时有效能力也包含）且实现了对应方法；不满足抛带 `providerId` 的 `ProviderError`
 *   （domain `'resolution'`，code `'not-found'` / `'unsupported'`）。调用失败**不静默换源**。
 * - **多 provider 聚合**（`runTemplates` / `testDiscover` / `locateDebugScenarios`）：按解析
 *   顺序逐个调用；单个失败归一为 `RoleIssue` 并继续下一个，成功的按顺序合并并标记
 *   `providerId`；调试场景经 shared `mergeDebugScenarios` 按 id 去重（保留首次出现）。
 * - **buildDetect**：按解析顺序探测；单个 provider 失败记 issue 并继续下一个；首个返回
 *   `true` 的胜出；都不命中则 `{ detected: false, issues }`。
 * - **runPrepare 的构建端口**：若请求自带 `build`（调用方已绑定），原样交给 run
 *   provider；否则按 `projectModel` 能力候选顺序调 `detect`（root / 平台 / env 来自
 *   prepare 请求），首个返回 `true` 的 build provider 被绑定成只读
 *   `RunPrepareBuildPort` 放进请求的 `build`。单个 detect 失败记日志并继续；没有可用
 *   构建工具时不注入（run provider 按「没有构建工具」安静降级）。端口上的每次方法
 *   调用都重新校验角色 / 启用健康 / 能力 / 方法，失败抛带 `providerId` 的
 *   `ProviderError`；外层 `runPrepare` 的取消/超时信号会中止嵌套的构建调用。
 * - **调用上下文**：`ProviderCallContext = { root, languageId?, providerId, signal, log }`；
 *   `signal` 由内部 `AbortController` 提供，`timeoutMs` 到点或调用方 signal 中止都会真正
 *   abort 传给 provider；超时/取消归一为 `ProviderError`（domain `'execution'`，code
 *   `'timeout'` / `'cancelled'`），其它异常经 `failureOf` 归一为 `provider-failed`
 *   （已有 `ProviderError` / `ProviderFailure` 保留原 domain/code，只补缺失的 providerId）。
 * - **权限**：`testRun` 经 `platform.portsFor(providerId).execution` 取执行端口；缺失时抛
 *   `ProviderError { domain:'permission', code:'permission-denied' }`，不把进程能力交给
 *   provider 自己。
 * - **日志**：provider 的 `ctx.log(level, message)` 转发到构造选项的 `log(providerId, level,
 *   message)`；未提供时静默（不写 console / stdout，避免污染协议与测试输出）。
 *
 * 说明：`DebugLocateRequest` / `DebugScenario` 的 DTO 没有工作区 root 字段，
 * `locateDebugScenarios` / `resolveDebugAdapter` 使用构造选项 `defaultRoot`（默认
 * `process.cwd()`）作为 `ProviderCallContext.root`；`resolveDebugAdapter` 优先用场景里的
 * `target.cwd ?? request.cwd`。
 */
import type {
  AdapterLaunchSpec,
  BuildDetectRequest,
  BuildFileRequest,
  BuildProjectRequest,
  BuildProvider,
  BuildUnit,
  BuildUnitRequest,
  Classpath,
  CompileResult,
  DebugAdapterProvider,
  DebugAdapterSelection,
  DebugLocatorProvider,
  DebugLocateRequest,
  DebugScenario,
  DebugTargetKind,
  LanguageId,
  ProjectModel,
  ProviderCallContext,
  ProviderFailure,
  ProviderId,
  RoleProviderDescriptor,
  RoleProviderRole,
  RunArgvRequest,
  RunArgvResolution,
  RunPrepareBuildPort,
  RunPrepareRequest,
  RunPreparationResult,
  RunProvider,
  RunTemplate,
  RunTemplateRequest,
  TestDiscoverRequest,
  TestItem,
  TestProvider,
  TestRunRequest,
  TestRunResult,
  ToolchainInspection,
  ToolchainInstallRequest,
  ToolchainInstallResult,
  ToolchainProvider,
  ToolchainResolveRequest,
  ToolchainResolved,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { ProviderError, failureOf, mergeDebugScenarios } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LanguagePlatform, RegisteredProvider } from './kernel.js'

/** 单次角色调用的取消/超时选项。 */
export interface RoleCallOptions {
  /** 调用方取消信号；中止后 provider 的 `ctx.signal` 同步中止，调用以 `cancelled` 拒绝。 */
  readonly signal?: AbortSignal
  /** 单次调用超时（毫秒）；`0` 立即超时，非有限值/负数视为不超时。 */
  readonly timeoutMs?: number
}

/** `runPrepare` 的调用选项（在通用取消/超时之外可指定构建探测的平台）。 */
export interface RolePrepareOptions extends RoleCallOptions {
  /**
   * build provider `detect` 使用的工作区平台标识（`BuildDetectRequest.platform`）；
   * 默认 `process.platform`。根路径与环境直接取 `RunPrepareRequest.root/env`。
   */
  readonly platform?: string
}

/** 多 provider 聚合时，单个 provider 失败或跳过的归因问题。 */
export interface RoleIssue {
  readonly providerId?: ProviderId
  readonly code: string
  readonly message: string
}

/** `RoleGateway` 构造选项。 */
export interface RoleGatewayOptions {
  /** 时钟（毫秒）；保留给宿主注入，当前不参与行为。 */
  readonly now?: () => number
  /** provider 日志回调（`ctx.log` 转发）；省略时静默。 */
  readonly log?: (providerId: ProviderId, level: 'debug' | 'info' | 'warn', message: string) => void
  /** 请求 DTO 不含 root 的调用（locate / adapter）使用的工作区根；默认 `process.cwd()`。 */
  readonly defaultRoot?: string
}

type AbortOutcome = 'timeout' | 'cancelled'

type CallRaceResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly outcome: AbortOutcome }

/**
 * 角色调度网关。
 *
 * 所有方法都经 `LanguagePlatform` 公开 API 取 provider；不缓存 provider 实现（unregister /
 * 重注册后立即按最新注册表校验）。`now` 选项保留但当前未使用。
 */
export class RoleGateway {
  private readonly platform: LanguagePlatform
  private readonly log: (providerId: ProviderId, level: 'debug' | 'info' | 'warn', message: string) => void
  private readonly defaultRoot: string

  constructor(platform: LanguagePlatform, options: RoleGatewayOptions = {}) {
    this.platform = platform
    this.log = options.log ?? (() => {})
    this.defaultRoot = options.defaultRoot ?? process.cwd()
  }

  // ───────────────────────────────── run ─────────────────────────────────

  /**
   * 解析全部 run provider 的模板并按顺序合并；每个模板带来源 `providerId`。
   * 单个 provider 失败记录 issue 并继续。
   */
  async runTemplates(request: RunTemplateRequest): Promise<{
    readonly templates: readonly { readonly providerId: ProviderId; readonly template: RunTemplate }[]
    readonly issues: readonly RoleIssue[]
  }> {
    const templates: { readonly providerId: ProviderId; readonly template: RunTemplate }[] = []
    const issues: RoleIssue[] = []
    const providerIds = this.resolve('run', 'templates', request.languageId)
    for (const providerId of providerIds) {
      try {
        const { registered } = this.requireProvider(providerId, 'run', 'templates', 'templates')
        const provider = registered.implementation as unknown as RunProvider
        const result = await this.call(providerId, request.root, request.languageId, undefined, (ctx) =>
          provider.templates!(request, ctx),
        )
        if (!Array.isArray(result)) {
          issues.push({
            providerId,
            code: 'invalid-response',
            message: `provider "${providerId}" returned a non-array from run.templates()`,
          })
          continue
        }
        for (const template of result) templates.push({ providerId, template })
      } catch (error) {
        issues.push(issueOf(error, providerId))
      }
    }
    return { templates, issues }
  }

  /**
   * 显式调用某 run provider 的 `prepare`（不换源）。
   *
   * 在调用 run provider 之前解析构建端口：请求自带 `request.build` 时原样保留（不覆盖、
   * 不再探测）；否则按 `projectModel` 候选顺序 `detect`，首个命中者绑定为
   * `RunPrepareBuildPort`。全部未命中/失败时不注入 `build`（安静降级）。构建探测与
   * run prepare 共用同一次调用的超时/取消预算。
   */
  async runPrepare(
    providerId: ProviderId,
    request: RunPrepareRequest,
    options?: RolePrepareOptions,
  ): Promise<RunPreparationResult> {
    const { registered } = this.requireProvider(providerId, 'run', 'prepare', 'prepare')
    const provider = registered.implementation as unknown as RunProvider
    const platform = options?.platform ?? process.platform
    return await this.call(providerId, request.root, undefined, options, async (ctx) => {
      if (request.build !== undefined) return await provider.prepare!(request, ctx)
      const build = await this.resolvePrepareBuildPort(
        request.root,
        request.env,
        platform,
        ctx.signal,
      )
      const effective: RunPrepareRequest =
        build === undefined ? request : { ...request, build }
      return await provider.prepare!(effective, ctx)
    })
  }

  /** 显式调用某 run provider 的 `resolveArgv`（不换源）。 */
  async runResolveArgv(
    providerId: ProviderId,
    request: RunArgvRequest,
    options?: RoleCallOptions,
  ): Promise<RunArgvResolution> {
    const { registered } = this.requireProvider(providerId, 'run', 'resolveArgv', 'resolveArgv')
    const provider = registered.implementation as unknown as RunProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.resolveArgv!(request, ctx),
    )
  }

  // ──────────────────────────────── build ────────────────────────────────

  /**
   * 按角色解析顺序调用各 build provider 的 `detect`；单个失败记 issue 并继续，返回首个
   * `true` 的 providerId。全部不命中返回 `{ detected: false, issues }`。
   */
  async buildDetect(request: BuildDetectRequest): Promise<{
    readonly providerId?: ProviderId
    readonly detected: boolean
    readonly issues: readonly RoleIssue[]
  }> {
    const issues: RoleIssue[] = []
    const providerIds = this.resolve('build', 'detect')
    for (const providerId of providerIds) {
      try {
        const { registered } = this.requireProvider(providerId, 'build', 'detect', 'detect')
        const provider = registered.implementation as unknown as BuildProvider
        const detected = await this.call(providerId, request.root, undefined, undefined, (ctx) =>
          provider.detect(request, ctx),
        )
        if (detected === true) return { providerId, detected: true, issues }
      } catch (error) {
        issues.push(issueOf(error, providerId))
      }
    }
    return { detected: false, issues }
  }

  /** 显式调用某 build provider 的 `projectModel`（不换源）。 */
  async buildProjectModel(
    providerId: ProviderId,
    request: BuildProjectRequest,
    options?: RoleCallOptions,
  ): Promise<ProjectModel> {
    const { registered } = this.requireProvider(providerId, 'build', 'projectModel', 'projectModel')
    const provider = registered.implementation as unknown as BuildProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.projectModel(request, ctx),
    )
  }

  /**
   * 显式调用某 build provider 的 `unitForFile`（不换源）。
   *
   * `unitForFile` 不在 shared 的构建能力词表里（是可选的附加方法），因此只校验角色 /
   * 启用健康 / 方法存在；provider 未实现时抛 `unsupported`。
   */
  async buildUnitForFile(
    providerId: ProviderId,
    request: BuildFileRequest,
    options?: RoleCallOptions,
  ): Promise<BuildUnit | undefined> {
    const { registered } = this.requireProvider(providerId, 'build', 'unitForFile')
    const provider = registered.implementation as unknown as BuildProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.unitForFile!(request, ctx),
    )
  }

  /** 显式调用某 build provider 的 `classpath`（不换源）。 */
  async buildClasspath(
    providerId: ProviderId,
    request: BuildUnitRequest,
    options?: RoleCallOptions,
  ): Promise<Classpath> {
    const { registered } = this.requireProvider(providerId, 'build', 'classpath', 'classpath')
    const provider = registered.implementation as unknown as BuildProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.classpath!(request, ctx),
    )
  }

  /** 显式调用某 build provider 的 `compile`（不换源）。 */
  async buildCompile(
    providerId: ProviderId,
    request: BuildUnitRequest,
    options?: RoleCallOptions,
  ): Promise<CompileResult> {
    const { registered } = this.requireProvider(providerId, 'build', 'compile', 'compile')
    const provider = registered.implementation as unknown as BuildProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.compile!(request, ctx),
    )
  }

  // ────────────────────────────── toolchain ──────────────────────────────

  /** 显式调用某 toolchain provider 的 `resolve`（不换源；provider 可返回 undefined）。 */
  async toolchainResolve(
    providerId: ProviderId,
    request: ToolchainResolveRequest,
    options?: RoleCallOptions,
  ): Promise<ToolchainResolved | undefined> {
    const { registered } = this.requireProvider(providerId, 'toolchain', 'resolve', 'resolve')
    const provider = registered.implementation as unknown as ToolchainProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.resolve(request, ctx),
    )
  }

  /** 显式调用某 toolchain provider 的 `inspect`（缺失 → unsupported，不换源）。 */
  async toolchainInspect(
    providerId: ProviderId,
    request: ToolchainResolveRequest,
    options?: RoleCallOptions,
  ): Promise<ToolchainInspection> {
    const { registered } = this.requireProvider(providerId, 'toolchain', 'inspect', 'inspect')
    const provider = registered.implementation as unknown as ToolchainProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.inspect!(request, ctx),
    )
  }

  /** 显式调用某 toolchain provider 的 `install`（缺失 → unsupported，不换源）。 */
  async toolchainInstall(
    providerId: ProviderId,
    request: ToolchainInstallRequest,
    options?: RoleCallOptions,
  ): Promise<ToolchainInstallResult> {
    const { registered } = this.requireProvider(providerId, 'toolchain', 'install', 'install')
    const provider = registered.implementation as unknown as ToolchainProvider
    return await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.install!(request, ctx),
    )
  }

  // ──────────────────────────────── test ────────────────────────────────

  /**
   * 解析全部 test provider（按语言 + 用户顺序）并发现测试项；单个失败记 issue 并继续，
   * 成功的按顺序合并，每项带来源 `providerId`。
   */
  async testDiscover(request: TestDiscoverRequest): Promise<{
    readonly items: readonly { readonly providerId: ProviderId; readonly items: readonly TestItem[] }[]
    readonly issues: readonly RoleIssue[]
  }> {
    const items: { readonly providerId: ProviderId; readonly items: readonly TestItem[] }[] = []
    const issues: RoleIssue[] = []
    const providerIds = this.resolve('test', 'discover', request.languageId)
    for (const providerId of providerIds) {
      try {
        const { registered } = this.requireProvider(providerId, 'test', 'discover', 'discover')
        const provider = registered.implementation as unknown as TestProvider
        const result = await this.call(providerId, request.root, request.languageId, undefined, (ctx) =>
          provider.discover(request, ctx),
        )
        if (!Array.isArray(result)) {
          issues.push({
            providerId,
            code: 'invalid-response',
            message: `provider "${providerId}" returned a non-array from test.discover()`,
          })
          continue
        }
        items.push({ providerId, items: result })
      } catch (error) {
        issues.push(issueOf(error, providerId))
      }
    }
    return { items, issues }
  }

  /**
   * 显式调用某 test provider 的 `run`。执行端口取自 `platform.portsFor(providerId)`；
   * 缺失（没有 `process.exec` 权限或宿主未注入执行端口）→ `permission-denied`。
   */
  async testRun(
    providerId: ProviderId,
    request: TestRunRequest,
    options?: RoleCallOptions,
  ): Promise<{ readonly providerId: ProviderId; readonly result: TestRunResult }> {
    const { registered } = this.requireProvider(providerId, 'test', 'run', 'run')
    const provider = registered.implementation as unknown as TestProvider
    const execution = this.platform.portsFor(providerId).execution
    if (execution === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'permission',
        code: 'permission-denied',
        message: `provider "${providerId}" cannot run tests: the "process.exec" permission (execution port) is not granted or the host did not inject an execution port`,
      })
    }
    const result = await this.call(providerId, request.root, undefined, options, (ctx) =>
      provider.run(request, { ...ctx, execution }),
    )
    return { providerId, result }
  }

  // ──────────────────────────────── debug ────────────────────────────────

  /**
   * 解析全部 debug-locator（按语言 + 用户顺序）并收集场景；单个失败记 issue 并继续，
   * 结果经 shared `mergeDebugScenarios` 按 id 去重（保留首次出现顺序）。
   */
  async locateDebugScenarios(request: DebugLocateRequest): Promise<{
    readonly scenarios: readonly DebugScenario[]
    readonly issues: readonly RoleIssue[]
  }> {
    const issues: RoleIssue[] = []
    const collected: DebugScenario[] = []
    const languageId = request.source.languageId
    const providerIds = this.resolve('debug-locator', 'locate', languageId)
    for (const providerId of providerIds) {
      try {
        const { registered } = this.requireProvider(providerId, 'debug-locator', 'locate', 'locate')
        const provider = registered.implementation as unknown as DebugLocatorProvider
        const scenarios = await this.call(providerId, this.defaultRoot, languageId, undefined, (ctx) =>
          provider.locate(request, ctx),
        )
        if (!Array.isArray(scenarios)) {
          issues.push({
            providerId,
            code: 'invalid-response',
            message: `provider "${providerId}" returned a non-array from debug-locator.locate()`,
          })
          continue
        }
        collected.push(...scenarios)
      } catch (error) {
        issues.push(issueOf(error, providerId))
      }
    }
    return { scenarios: mergeDebugScenarios(collected), issues }
  }

  /** 直接委托内核的 shared 调试适配器选择（显式不可用报错、不任意挑选）。 */
  selectDebugAdapter(
    languageId: LanguageId,
    targetKind: DebugTargetKind,
    explicitAdapter?: ProviderId,
  ): DebugAdapterSelection {
    return this.platform.selectDebugAdapter(languageId, targetKind, explicitAdapter)
  }

  /**
   * 显式解析某 debug-adapter 的启动规格。校验：provider 存在 / 角色 / 启用健康 / 实现
   * `resolveAdapter`；场景显式指定的 adapter 必须是本 provider；适配器必须支持场景的语言
   * （language scope）与目标类型。失败抛 `ProviderError`（不换源、不回退）。
   */
  async resolveDebugAdapter(
    providerId: ProviderId,
    scenario: DebugScenario,
    options?: RoleCallOptions,
  ): Promise<AdapterLaunchSpec | undefined> {
    const { registered, descriptor } = this.requireProvider(
      providerId,
      'debug-adapter',
      'resolveAdapter',
    )
    if (scenario.adapter !== undefined && scenario.adapter !== providerId) {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `debug scenario "${scenario.id}" explicitly requests adapter "${scenario.adapter}", not "${providerId}"`,
      })
    }
    if (descriptor.scope === 'language' && descriptor.languages?.includes(scenario.languageId) !== true) {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `debug adapter "${providerId}" does not support language "${scenario.languageId}"`,
      })
    }
    const targetKinds = targetKindsOf(registered)
    if (!targetKinds.includes(scenario.targetKind)) {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `debug adapter "${providerId}" does not support target kind "${scenario.targetKind}"`,
      })
    }
    const provider = registered.implementation as unknown as DebugAdapterProvider
    const resolveAdapter = provider.resolveAdapter
    if (resolveAdapter === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `provider "${providerId}" (role "debug-adapter") does not implement debug-adapter.resolveAdapter()`,
      })
    }
    const root = scenario.target.cwd ?? scenario.request.cwd ?? this.defaultRoot
    return await this.call(providerId, root, scenario.languageId, options, (ctx) =>
      resolveAdapter(scenario, ctx),
    )
  }

  // ─────────────────────────────── 内部 ───────────────────────────────

  /**
   * 为 `runPrepare` 选择并绑定构建端口：按 `projectModel` 能力候选顺序调 `detect`，
   * 首个返回 `true` 的 build provider 胜出；单个失败记日志并继续，全部未命中返回
   * undefined（不注入 `build`）。
   */
  private async resolvePrepareBuildPort(
    root: string,
    env: Readonly<Record<string, string>>,
    platform: string,
    signal: AbortSignal,
  ): Promise<RunPrepareBuildPort | undefined> {
    const request: BuildDetectRequest = { root, platform, env }
    for (const buildId of this.resolve('build', 'projectModel')) {
      if (signal.aborted) return undefined
      let detected: boolean
      try {
        const { registered } = this.requireProvider(buildId, 'build', 'detect', 'detect')
        const provider = registered.implementation as unknown as BuildProvider
        detected = await this.call(buildId, root, undefined, { signal }, (ctx) =>
          provider.detect(request, ctx),
        )
      } catch (error) {
        const issue = issueOf(error, buildId)
        this.log(buildId, 'warn', `build detect failed while preparing a run: ${issue.message}`)
        continue
      }
      if (detected !== true) continue
      return this.prepareBuildPort(buildId, signal)
    }
    return undefined
  }

  /**
   * 绑定一个 build provider 的只读准备端口。
   *
   * 每个方法调用都重新走 `requireProvider`（角色 / 启用健康 / 能力 / 方法）再 `call`
   * （上下文与错误归一）；`signal` 是外层 run prepare 的取消信号，保证超时/取消能
   * 中止嵌套的构建调用。
   */
  private prepareBuildPort(buildId: ProviderId, signal: AbortSignal): RunPrepareBuildPort {
    const invoke = async <T>(
      method: 'detect' | 'projectModel' | 'unitForFile' | 'classpath' | 'compile',
      capability: string | undefined,
      root: string,
      run: (provider: BuildProvider, ctx: ProviderCallContext) => Promise<T>,
    ): Promise<T> => {
      const { registered } = this.requireProvider(buildId, 'build', method, capability)
      const provider = registered.implementation as unknown as BuildProvider
      return await this.call(buildId, root, undefined, { signal }, (ctx) => run(provider, ctx))
    }
    return {
      providerId: buildId,
      detect: (request) =>
        invoke('detect', 'detect', request.root, (provider, ctx) => provider.detect(request, ctx)),
      projectModel: (request) =>
        invoke('projectModel', 'projectModel', request.root, (provider, ctx) =>
          provider.projectModel(request, ctx),
        ),
      unitForFile: (request) =>
        invoke('unitForFile', undefined, request.root, (provider, ctx) =>
          provider.unitForFile!(request, ctx),
        ),
      classpath: (request) =>
        invoke('classpath', 'classpath', request.root, (provider, ctx) =>
          provider.classpath!(request, ctx),
        ),
      compile: (request) =>
        invoke('compile', 'compile', request.root, (provider, ctx) =>
          provider.compile!(request, ctx),
        ),
    }
  }

  /** 委托内核角色解析器；只在有 languageId 时传该字段（exactOptionalPropertyTypes）。 */
  private resolve(
    role: RoleProviderRole,
    capability: string,
    languageId?: LanguageId,
  ): readonly ProviderId[] {
    return this.platform.resolveRoleProviders(role, {
      capability,
      ...(languageId === undefined ? {} : { languageId }),
    })
  }

  /**
   * 校验显式 provider 可用于某个角色方法。
   *
   * 顺序：存在 → 角色匹配 → 启用/健康 → 声明且当前有效的能力（可选）→ 实现方法存在。
   * 任何不满足都抛带 providerId 的 `ProviderError`（domain `'resolution'`）。
   */
  private requireProvider(
    providerId: ProviderId,
    role: RoleProviderRole,
    method: string,
    capability?: string,
  ): { readonly registered: RegisteredProvider; readonly descriptor: RoleProviderDescriptor } {
    const registered = this.platform.provider(providerId)
    if (registered === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'not-found',
        message: `provider "${providerId}" is not registered (required role "${role}", method "${method}")`,
      })
    }
    const descriptor = registered.descriptor
    if (descriptor.role !== role) {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `provider "${providerId}" has role "${descriptor.role}", not "${role}" (required for ${role}.${method}())`,
      })
    }
    const status = this.platform.providerStatus(providerId)
    if (status === undefined) {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'not-found',
        message: `provider "${providerId}" is no longer registered (required role "${role}", method "${method}")`,
      })
    }
    if (status.state === 'disabled' || !status.healthy) {
      const detail = status.lastError === undefined ? '' : ` (${status.lastError.message})`
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `provider "${providerId}" is not available: state "${status.state}", healthy=${String(status.healthy)}${detail}`,
      })
    }
    if (capability !== undefined) {
      const declared = Array.isArray(descriptor.capabilities) ? descriptor.capabilities : []
      if (!declared.includes(capability)) {
        throw new ProviderError({
          providerId,
          domain: 'resolution',
          code: 'unsupported',
          message: `provider "${providerId}" (role "${role}") does not declare capability "${capability}" (required for ${role}.${method}())`,
        })
      }
      if (!status.effectiveCapabilities.includes(capability)) {
        throw new ProviderError({
          providerId,
          domain: 'resolution',
          code: 'unsupported',
          message: `provider "${providerId}" capability "${capability}" is not currently effective (required for ${role}.${method}())`,
        })
      }
    }
    const implementation = registered.implementation as unknown as Record<string, unknown>
    if (typeof implementation[method] !== 'function') {
      throw new ProviderError({
        providerId,
        domain: 'resolution',
        code: 'unsupported',
        message: `provider "${providerId}" (role "${role}") does not implement ${role}.${method}()`,
      })
    }
    return { registered, descriptor: descriptor as RoleProviderDescriptor }
  }

  /**
   * 在统一预算下调用 provider 方法：构造 `ProviderCallContext`、接超时/取消并竞速。
   *
   * 成功返回 provider 的值；否则抛 `ProviderError`：超时 `timeout`、取消 `cancelled`（均为
   * domain `'execution'`），provider 抛出的错误经 `failureOf` 归一（保留已有
   * `ProviderError`/`ProviderFailure` 的 domain/code，只补 providerId）。
   */
  private async call<T>(
    providerId: ProviderId,
    root: string,
    languageId: LanguageId | undefined,
    options: RoleCallOptions | undefined,
    invoke: (ctx: ProviderCallContext) => Promise<T>,
  ): Promise<T> {
    const external = options?.signal
    const timeoutMs = options?.timeoutMs
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const onExternalAbort = (): void => {
      controller.abort(external?.reason)
    }
    if (external !== undefined) {
      if (external.aborted) controller.abort(external.reason)
      else external.addEventListener('abort', onExternalAbort, { once: true })
    }
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    }
    const outcome = (): AbortOutcome => (timedOut ? 'timeout' : 'cancelled')
    try {
      if (controller.signal.aborted) throw abortFailure(providerId, outcome(), timeoutMs)
      const ctx: ProviderCallContext = {
        root,
        ...(languageId === undefined ? {} : { languageId }),
        providerId,
        signal: controller.signal,
        log: (level, message) => {
          this.log(providerId, level, message)
        },
      }
      let invocation: Promise<T>
      try {
        invocation = Promise.resolve(invoke(ctx))
      } catch (error) {
        throw normalizeCallError(error, providerId)
      }
      let result: CallRaceResult<T>
      try {
        result = await raceWithAbort(invocation, controller.signal, outcome)
      } catch (error) {
        throw normalizeCallError(error, providerId)
      }
      if (!result.ok) throw abortFailure(providerId, result.outcome, timeoutMs)
      return result.value
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (external !== undefined) external.removeEventListener('abort', onExternalAbort)
    }
  }
}

// ───────────────────────────── 纯辅助 ─────────────────────────────

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  outcome: () => AbortOutcome,
): Promise<CallRaceResult<T>> {
  return new Promise<CallRaceResult<T>>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      resolve({ ok: false, outcome: outcome() })
    }
    if (signal.aborted) {
      settled = true
      promise.then(
        () => undefined,
        () => undefined,
      )
      resolve({ ok: false, outcome: outcome() })
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve({ ok: true, value })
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

function abortFailure(
  providerId: ProviderId,
  outcome: AbortOutcome,
  timeoutMs: number | undefined,
): ProviderError {
  if (outcome === 'timeout') {
    return new ProviderError({
      providerId,
      domain: 'execution',
      code: 'timeout',
      message: `provider "${providerId}" timed out${
        timeoutMs === undefined ? '' : ` after ${String(timeoutMs)}ms`
      }`,
    })
  }
  return new ProviderError({
    providerId,
    domain: 'execution',
    code: 'cancelled',
    message: `request to provider "${providerId}" was cancelled`,
  })
}

function normalizeCallError(error: unknown, providerId: ProviderId): ProviderError {
  if (error instanceof ProviderError) return error
  return new ProviderError(
    failureOf(error, { domain: 'execution', code: 'provider-failed', providerId }),
  )
}

function issueOf(error: unknown, providerId: ProviderId): RoleIssue {
  const failure: ProviderFailure = failureOf(error, {
    domain: 'execution',
    code: 'provider-failed',
    providerId,
  })
  return {
    providerId: failure.providerId ?? providerId,
    code: failure.code,
    message: failure.message,
  }
}

/** 读取 debug adapter 的 targetKinds（descriptor 优先，其次 implementation）。 */
function targetKindsOf(registered: RegisteredProvider): readonly string[] {
  const fromDescriptor = (registered.descriptor as unknown as { readonly targetKinds?: unknown })
    .targetKinds
  const fromImplementation = (registered.implementation as unknown as { readonly targetKinds?: unknown })
    .targetKinds
  const value = fromDescriptor !== undefined ? fromDescriptor : fromImplementation
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}
