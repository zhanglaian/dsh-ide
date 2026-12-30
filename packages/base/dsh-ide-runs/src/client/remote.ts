/**
 * 客户端侧的 Typert Remote 契约（手写，代替生成产物）—— **只有 `runs` 命名空间**。
 *
 * 拆包前它住在 `dsh-ide` 的 `client/remote.ts` 里，和 `git` 那份挤在一个文件。
 * 现在两个组件包各持一份，各自 `$mount` —— 关掉 Git 组件不会动到这一份。
 *
 * 描述符外壳（strict codec / SCOPE_PARAMETER / 方法外壳）来自
 * `@zhangzhian/dsh-ide-shared/client-kit`。
 */
import type { RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { SCOPE_PARAMETER, jsonParameter, methodDescriptor } from '@zhangzhian/dsh-ide-shared/client-kit'
import type {
  DebugBreakpointOptions,
  DebugEvaluation,
  DebugState,
  DevAttachResult,
  DevDetachResult,
  DevPlan,
  DevReloadResult,
  DevStartRequest,
  DevState,
  LaunchRequestMode,
  RunOrigin,
  RunRecord,
  RunsFrame,
  StartRunRequest,
  StartRunResult,
  StopRunResult,
} from '../contract.js'
import type {
  LaunchAnchorRequest,
  LaunchAnchorResult,
  LaunchConfig,
  LaunchConfigFile,
  ProjectConfig,
  ProjectConfigView,
  RunTypeView,
  WorkspaceToolchainsView,
} from '../launch/contract.js'
import type {
  GlobalSettingsCatalogView,
  GlobalSettingsPatch,
  GlobalSettingsView,
} from '../settings/contract.js'
import type { MavenInstallOptions, MavenInstallResult } from '../launch/toolchain-contract.js'
import type {
  TestCancelResult,
  TestDiscoveryView,
  TestDiscoverInput,
  TestRunInput,
  TestRunOutcome,
} from '../tests/contract.js'
import type { ToolchainInstallOptions, ToolchainInstallResult } from '@zhangzhian/dsh-ide-shared/toolchain'

/**
 * 把本组件的 Remote 命名空间并进客户端类型表。
 */
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    /**
     * 启动管理：run 生命周期 / 运行配置 / dev / 调试 / jdtls / Maven。
     * `sessionId` 同样由网关换成 workspace scope。
     */
    readonly runs: {
      start(sessionId: string, request: StartRunRequest): Promise<RemoteResult<StartRunResult>>
      /** 阶段 8：在底部终端里执行一条命令。 */
      exec(sessionId: string, command: string): Promise<RemoteResult<StartRunResult>>
      stop(sessionId: string, id: string): Promise<RemoteResult<StopRunResult>>
      list(sessionId: string): Promise<RemoteResult<RunRecord[]>>
      watch(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<RunsFrame, never>
      /** 本工作区的统一控制台：所有 run 的日志（java/maven/终端）。 */
      console(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<RunsFrame, never>
      /**
       * ★ 这个工作区里的 run 状态流（**不带日志**）——「运行中」那一段用它。
       *
       * 和 `watch` 的区别只有两点，但两点都是刻意的：
       * ① 宿主侧按工作区根筛过（`list` / `watch` 是**全局**的，直接用会把隔壁
       *    工作区的 run 也画进来）；② 不推日志增量（那段不需要，见 host 侧注释）。
       */
      live(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<RunRecord[], never>
      /** 这一行 loader 喂进来的生效配置（设置页用）。 */
      effectiveConfig(): Promise<RemoteResult<RunsEffectiveConfig>>
      /** 用户级全局设置（跨工作区；ADR-0021 / 票 02）。 */
      globalSettings(): Promise<RemoteResult<GlobalSettingsView>>
      /** 全局设置目录：值 + 已注册工具链的设置字段（设置页用）。 */
      globalSettingsCatalog(): Promise<RemoteResult<GlobalSettingsCatalogView>>
      /** 应用一次全局设置补丁（`set` 空串 = 删除）。 */
      globalSettingsApply(patch: GlobalSettingsPatch): Promise<RemoteResult<GlobalSettingsView>>
      /** 清除指定全局设置键。 */
      globalSettingsReset(keys: readonly string[]): Promise<RemoteResult<GlobalSettingsView>>
      /** 保存时校验一个工具链路径（票 02：设置页即时反馈）。 */
      validateToolchain(
        sessionId: string,
        kind: string,
        path: string,
      ): Promise<RemoteResult<{ readonly ok: boolean; readonly version?: string; readonly reason?: string }>>

      // ── v3：运行配置（一等公民） ──
      /** 本工作区的全部运行配置（第一次读会顺手迁移旧启动列表）。 */
      launchList(sessionId: string): Promise<RemoteResult<LaunchConfigFile>>
      /** 建 / 改一条配置（`id` 为空 = 新建）。 */
      launchSave(sessionId: string, draft: LaunchConfig): Promise<RemoteResult<LaunchConfig>>
      /** 删一条配置。 */
      launchDelete(sessionId: string, id: string): Promise<RemoteResult<LaunchConfigFile>>
      /** ★ gutter ▶：有同锚点的配置就复用，没有就建一条并保存。 */
      launchCreateFromAnchor(
        sessionId: string,
        request: LaunchAnchorRequest,
      ): Promise<RemoteResult<LaunchAnchorResult>>
      /** 跑 / 调试一条配置（工具链在宿主侧解析并注入；origin = 启动入口）。 */
      launchRun(
        sessionId: string,
        id: string,
        mode: LaunchRequestMode,
        origin?: RunOrigin,
      ): Promise<RemoteResult<StartRunResult>>
      /**
       * 这个工作区可选/生效的工具链（票 03 / D7）。
       *
       * 运行配置对话框的 JDK 下拉用它：`entries` 是 id + path + label，
       * `resolved` 是"什么都不选时"的默认（都是 id，存进 `config.toolchain`）。
       */
      launchToolchains(sessionId: string): Promise<RemoteResult<WorkspaceToolchainsView>>
      /** 已装语言插件注册的运行配置模板（表单的「启动方式」选择用；票 09）。 */
      launchRunTypes(): Promise<RemoteResult<RunTypeView[]>>
      /** 读项目配置（`.dshremote/project.json`；坏 JSON 也返回诊断，不抛）。 */
      projectConfig(sessionId: string): Promise<RemoteResult<ProjectConfigView>>
      /** 写项目配置（原子写；非法值抛可读错误）。 */
      projectConfigSave(sessionId: string, config: ProjectConfig): Promise<RemoteResult<ProjectConfigView>>
      /**
       * 读一个**工作区**的项目配置（B7-04：不需要会话，工作区右键菜单用）。
       *
       * 宿主校验 root：绝对路径、不含 `..`、存在且是目录、配置路径不越出 root。
       */
      projectConfigAt(root: string): Promise<RemoteResult<ProjectConfigView>>
      /** 写一个**工作区**的项目配置（B7-04；校验同上，只写 `<root>/.dshremote/project.json`）。 */
      projectConfigSaveAt(root: string, config: ProjectConfig): Promise<RemoteResult<ProjectConfigView>>
      /** 一个**工作区**可选/生效的工具链（B7-04；不需要会话）。 */
      launchToolchainsAt(root: string): Promise<RemoteResult<WorkspaceToolchainsView>>

      // ── 票 06：Maven 内置下载（候选枚举已删：解析只剩显式三层）──
      /**
       * 下载并安装 Maven（显式动作，可取消、幂等）。
       *
       * 宿主按「官方源 → 镜像」下载 → SHA-512 校验 → 解压 → 用本工作区的 JDK
       * 跑 `mvn -version` 自检 → 装进全局工具链目录。旧宿主没有该端点时客户端
       * 拿到可读的 remote 错误（环境横幅显示失败而不是静默）。
       */
      mavenInstall(
        sessionId: string,
        options?: MavenInstallOptions,
        signal?: AbortSignal,
      ): Promise<RemoteResult<MavenInstallResult>>

      // ── 票 01：通用工具链安装（mavenInstall 是它的冻结包装）──
      /**
       * 安装一种工具链（显式动作，可取消、幂等）。
       *
       * 宿主按 `kind` 找插件注册的工具链规格，把工作区环境 / 安装目录交给规格；
       * 下载源与自检由规格决定（Maven 与 Gradle 各一套）。
       */
      toolchainInstall(
        sessionId: string,
        kind: string,
        options?: ToolchainInstallOptions,
        signal?: AbortSignal,
      ): Promise<RemoteResult<ToolchainInstallResult>>

      // ── 开发模式（Dev Mode）──
      /** 准备：解析模块 / system 依赖 / classpath（不启动）。 */
      devPlan(sessionId: string, request: DevStartRequest): Promise<RemoteResult<DevPlan>>
      /** 启动开发模式（直接 java @argfile，不经过 spring-boot:run）。 */
      devStart(sessionId: string, request: DevStartRequest): Promise<RemoteResult<StartRunResult>>
      /**
       * 开发模式状态（票 08 起可按 run 查）。
       *
       * 省略 `runId` = 工作区级旧口径（旧客户端兼容）。
       */
      devStatus(sessionId: string, runId?: string): Promise<RemoteResult<DevState | null>>
      /** 手动重新编译 + 热更（给了 `runId` 就是那条 run 上的会话）。 */
      devReload(sessionId: string, runId?: string): Promise<RemoteResult<DevReloadResult>>
      /** 停止开发模式（旧双轨入口：进程 + watcher）。 */
      devStop(sessionId: string): Promise<RemoteResult<StopRunResult>>
      /**
       * 票 08：给一条已经在跑的 run **打开热更新**（不启动新进程）。
       *
       * 失败时 `value.ok === false` 并带可读原因 / 稳定失败码 —— 状态条直接展示，
       * 绝不假装开启。
       */
      devAttach(sessionId: string, runId: string): Promise<RemoteResult<DevAttachResult>>
      /** 票 08：关闭某条 run 上的热更新（只摘能力，进程照跑）。 */
      devDetach(sessionId: string, runId: string): Promise<RemoteResult<DevDetachResult>>
      /** 调试：attach 当前 dev 的 JDWP。 */
      debugAttach(sessionId: string): Promise<RemoteResult<DebugState>>
      /** 调试：当前快照。 */
      debugState(sessionId: string): Promise<RemoteResult<DebugState>>
      /** 调试：切换断点。 */
      debugToggleBreakpoint(sessionId: string, relativePath: string, line: number): Promise<RemoteResult<DebugState>>
      /** 调试：修改已有断点的条件 / 日志消息（省略 = 不改，null = 清空）。 */
      debugUpdateBreakpoint(
        sessionId: string,
        relativePath: string,
        line: number,
        options: DebugBreakpointOptions,
      ): Promise<RemoteResult<DebugState>>
      /** 调试：清空断点。 */
      debugClearBreakpoints(sessionId: string): Promise<RemoteResult<DebugState>>
      /** 调试：静音 / 取消静音断点。 */
      debugMuteBreakpoints(sessionId: string, muted: boolean): Promise<RemoteResult<DebugState>>
      /** 调试：继续。 */
      debugContinue(sessionId: string): Promise<RemoteResult<DebugState>>
      /** 调试：暂停。 */
      debugPause(sessionId: string): Promise<RemoteResult<DebugState>>
      /** 调试：单步。 */
      debugStep(sessionId: string, mode: 'over' | 'into' | 'out'): Promise<RemoteResult<DebugState>>
      /** 调试：选择栈帧。 */
      debugSelectFrame(sessionId: string, index: number): Promise<RemoteResult<DebugState>>
      /** 调试：选择线程。 */
      debugSelectThread(sessionId: string, threadId: string): Promise<RemoteResult<DebugState>>
      /** 调试：表达式求值。 */
      debugEvaluate(sessionId: string, expression: string): Promise<RemoteResult<DebugEvaluation>>
      /** 调试：状态流。 */
      debugEvents(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<DebugState, never>

      // ── Tests 工具窗（v2 test 角色；root 由会话作用域解析，不含命令 / 任意路径）──
      /** 发现测试：跨 test provider 合并，按 provider 分组、每项带 providerId。 */
      testDiscover(
        sessionId: string,
        request: TestDiscoverInput | string,
      ): Promise<RemoteResult<TestDiscoveryView>>
      /** 运行某个 test provider 的 item ids（空数组 = 全部），可选 requestId 用于取消。 */
      testRun(sessionId: string, request: TestRunInput): Promise<RemoteResult<TestRunOutcome>>
      /** 取消同一会话里仍在进行的一次测试运行（按 requestId 隔离）。 */
      testCancel(sessionId: string, requestId: string): Promise<RemoteResult<TestCancelResult>>
    }
  }
}

/** 描述符 id / codec 类型符号的前缀，也是贡献的 `package` 字段。 */
const OWNER = 'dsh-ide-runs'

/** `runs` 命名空间下每个方法的共同外壳。 */
function runsDescriptor(method: string, extra: Record<string, unknown>): Record<string, unknown> {
  return methodDescriptor(OWNER, 'runs', method, extra)
}

/**
 * 手写的客户端贡献（约束同 `dsh-ide-git` 那一份）。
 */
export const TYPERT_REMOTE = {
  package: OWNER,
  descriptors: [
    // ── 阶段 4：run 生命周期 ──
    runsDescriptor('start', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'request', 'runs/start')],
    }),
    // ── 阶段 8：在终端里执行用户手打的命令 ──
    //
    // ⚠️ **客户端目前没有消费者**（2026-02-14）：原来调用它的是底部那块手搓
    // 终端，那块按用户要求整块删掉了（「命令行不是这样的，重构要用标准的」），
    // 终端改用平台自带的真 PTY（`ctx.sidebarRight.openTab('terminal')`）。
    //
    // 这里**故意留着**：`runs/exec` 是宿主侧一条能独立工作的能力
    // （`src/runs/service.ts` 的 `@Remote exec`，自带 `wrapArgv` 的单测），
    // 也是将来"把用户手打的命令记进 run 历史"的入口。删它要连带删
    // `RunRecord.command` / `RunRecord.terminal` 和它们的单测 —— 那是另一个
    // 决定，不该是这次"换终端"的顺带产物。
    //
    // 类型键用 `runs/exec`：宿主侧 `exec` 的第二个参数是**字符串**而不是 json
    // 对象，所以这个 codec 只提供名字，不做结构校验。
    runsDescriptor('exec', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'command', 'runs/exec')],
    }),
    runsDescriptor('stop', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'id', 'runs/stop')],
    }),
    runsDescriptor('list', {
      parameters: [SCOPE_PARAMETER],
    }),
    runsDescriptor('watch', {
      mode: 'stream',
      parameters: [SCOPE_PARAMETER],
      cancellation: { parameter: 'signal' },
    }),
    // 统一控制台：本工作区所有 run 的日志（按 workspace root 在宿主筛过）
    runsDescriptor('console', {
      mode: 'stream',
      parameters: [SCOPE_PARAMETER],
      cancellation: { parameter: 'signal' },
    }),
    // ── 「运行中」：本工作区的 run 状态流（不带日志）──
    runsDescriptor('live', {
      mode: 'stream',
      parameters: [SCOPE_PARAMETER],
      cancellation: { parameter: 'signal' },
    }),
    // ── 设置页：把这一行生效的配置读出来 ──
    runsDescriptor('effectiveConfig', { parameters: [] }),

    // ── 全局设置（ADR-0021 / 票 02）──
    runsDescriptor('globalSettings', { parameters: [] }),
    runsDescriptor('globalSettingsCatalog', { parameters: [] }),
    runsDescriptor('globalSettingsApply', {
      parameters: [jsonParameter(OWNER, 'patch', 'runs/globalSettingsApply')],
    }),
    runsDescriptor('globalSettingsReset', {
      parameters: [jsonParameter(OWNER, 'keys', 'runs/globalSettingsReset')],
    }),
    // 票 02：设置页保存时的路径校验（kind + path；工作区作用域由会话换）。
    runsDescriptor('validateToolchain', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'kind', 'runs/validateToolchain'),
        jsonParameter(OWNER, 'path', 'runs/validateToolchain'),
      ],
    }),

    // ── v3：运行配置 ──
    //
    // ⚠️ `launchRun` 的第三个参数（mode）**必须**一起声明：客户端按 descriptor
    //    的 `parameters` 装配实参，宿主侧 SRC 会校验实参个数与名字，少一个就报
    //    参数不匹配（`launchRun` 那次踩过）。
    runsDescriptor('launchList', { parameters: [SCOPE_PARAMETER] }),
    runsDescriptor('launchSave', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'draft', 'runs/launchSave')],
    }),
    runsDescriptor('launchDelete', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'id', 'runs/launchDelete')],
    }),
    runsDescriptor('launchCreateFromAnchor', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'request', 'runs/launchCreateFromAnchor')],
    }),
    runsDescriptor('launchRun', {
      // ⚠️ 第四个参数 origin 必须一起声明：宿主侧 SRC 按名字绑定参数，少一个
      //    不是"默认值生效"，而是启动请求根本到不了（见 remote-parity 回归）。
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'id', 'runs/launchRun'),
        jsonParameter(OWNER, 'mode', 'runs/launchRun'),
        jsonParameter(OWNER, 'origin', 'runs/launchRun'),
      ],
    }),
    // ── 票 03：项目配置 + 按工作区解析的工具链（01/07 消费） ──
    runsDescriptor('launchToolchains', { parameters: [SCOPE_PARAMETER] }),
    // 票 09：已装语言插件注册的运行配置模板（表单的「启动方式」选择用；无参数）。
    runsDescriptor('launchRunTypes', { parameters: [] }),
    runsDescriptor('projectConfig', { parameters: [SCOPE_PARAMETER] }),
    runsDescriptor('projectConfigSave', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'config', 'runs/projectConfigSave')],
    }),
    // ── B7-04：工作区作用域（无会话也能读写项目配置；root 由宿主校验） ──
    runsDescriptor('projectConfigAt', {
      parameters: [jsonParameter(OWNER, 'root', 'runs/projectConfigAt')],
    }),
    runsDescriptor('projectConfigSaveAt', {
      parameters: [
        jsonParameter(OWNER, 'root', 'runs/projectConfigSaveAt'),
        jsonParameter(OWNER, 'config', 'runs/projectConfigSaveAt'),
      ],
    }),
    runsDescriptor('launchToolchainsAt', {
      parameters: [jsonParameter(OWNER, 'root', 'runs/launchToolchainsAt')],
    }),
    // ── 票 06：Maven 下载（参数名必须与 host 一致）──
    // 候选枚举已随 `toolchain-explicit` 票 05/06 删除：解析只剩显式三层。
    runsDescriptor('mavenInstall', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'options', 'runs/mavenInstall')],
      cancellation: { parameter: 'signal' },
    }),
    // 票 01：通用工具链安装（`mavenInstall` 改为委派同一实现，端点本身不变）。
    runsDescriptor('toolchainInstall', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'kind', 'runs/toolchainInstall'),
        jsonParameter(OWNER, 'options', 'runs/toolchainInstall'),
      ],
      cancellation: { parameter: 'signal' },
    }),

    // ── 开发模式（Dev Mode）──
    runsDescriptor('devPlan', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'request', 'runs/devPlan')],
    }),
    runsDescriptor('devStart', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'request', 'runs/devStart')],
    }),
    runsDescriptor('devStatus', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'runId', 'runs/devStatus')],
    }),
    runsDescriptor('devReload', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'runId', 'runs/devReload')],
    }),
    runsDescriptor('devStop', { parameters: [SCOPE_PARAMETER] }),
    // 票 08：热更新从「启动方式」变成 run 上的能力 —— 开启 / 关闭都按 runId。
    runsDescriptor('devAttach', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'runId', 'runs/devAttach')],
    }),
    runsDescriptor('devDetach', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'runId', 'runs/devDetach')],
    }),
    // ── 调试（JDI attach 到 dev 的 JDWP）──
    runsDescriptor('debugAttach', { parameters: [SCOPE_PARAMETER] }),
    runsDescriptor('debugState', { parameters: [SCOPE_PARAMETER] }),
    runsDescriptor('debugToggleBreakpoint', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'relativePath', 'runs/debugToggleBreakpoint'),
        jsonParameter(OWNER, 'line', 'runs/debugToggleBreakpoint'),
      ],
    }),
    runsDescriptor('debugUpdateBreakpoint', {
      parameters: [
        SCOPE_PARAMETER,
        jsonParameter(OWNER, 'relativePath', 'runs/debugUpdateBreakpoint'),
        jsonParameter(OWNER, 'line', 'runs/debugUpdateBreakpoint'),
        jsonParameter(OWNER, 'options', 'runs/debugUpdateBreakpoint'),
      ],
    }),
    runsDescriptor('debugClearBreakpoints', { parameters: [SCOPE_PARAMETER] }),
    runsDescriptor('debugMuteBreakpoints', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'muted', 'runs/debugMuteBreakpoints')],
    }),
    runsDescriptor('debugContinue', { parameters: [SCOPE_PARAMETER] }),
    runsDescriptor('debugPause', { parameters: [SCOPE_PARAMETER] }),
    runsDescriptor('debugStep', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'mode', 'runs/debugStep')],
    }),
    runsDescriptor('debugSelectFrame', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'index', 'runs/debugSelectFrame')],
    }),
    runsDescriptor('debugSelectThread', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'threadId', 'runs/debugSelectThread')],
    }),
    runsDescriptor('debugEvaluate', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'expression', 'runs/debugEvaluate')],
    }),
    runsDescriptor('debugEvents', {
      mode: 'stream',
      parameters: [SCOPE_PARAMETER],
      cancellation: { parameter: 'signal' },
    }),
    // ── Tests 工具窗（test 角色）──
    runsDescriptor('testDiscover', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'request', 'runs/testDiscover')],
    }),
    runsDescriptor('testRun', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'request', 'runs/testRun')],
    }),
    runsDescriptor('testCancel', {
      parameters: [SCOPE_PARAMETER, jsonParameter(OWNER, 'requestId', 'runs/testCancel')],
    }),
  ],
} as unknown as TypertRemoteContribution

/**
 * 本组件用到的调用面。
 *
 * UI 组件不能自己去读 `ctx.remote.runs`：那是个服务键，必须在一个声明了它的
 * `ctx.inject([...], cb)` 作用域里读。apply() 里读一次、抓住对象、存到这里。
 */
export interface RunsClientFace {
  /** 启动管理的调用面。 */
  readonly runs: {
    start(sessionId: string, request: StartRunRequest): Promise<RemoteResult<StartRunResult>>
    /** 阶段 8：在底部终端里执行一条命令。 */
    exec(sessionId: string, command: string): Promise<RemoteResult<StartRunResult>>
    stop(sessionId: string, id: string): Promise<RemoteResult<StopRunResult>>
    list(sessionId: string): Promise<RemoteResult<RunRecord[]>>
    watch(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<RunsFrame, never>
    /** 本工作区的统一控制台：所有 run 的日志（java/maven/终端）。 */
    console(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<RunsFrame, never>
    /** 本工作区的 run 状态流（不带日志，「运行中」那一段用）。 */
    live(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<RunRecord[], never>
    /** 这一行 loader 喂进来的生效配置（设置页用）。 */
    effectiveConfig(): Promise<RemoteResult<RunsEffectiveConfig>>
    /** 本工作区的全部运行配置。 */
    launchList(sessionId: string): Promise<RemoteResult<LaunchConfigFile>>
    /** 建 / 改一条配置。 */
    launchSave(sessionId: string, draft: LaunchConfig): Promise<RemoteResult<LaunchConfig>>
    /** 删一条配置。 */
    launchDelete(sessionId: string, id: string): Promise<RemoteResult<LaunchConfigFile>>
    /** gutter ▶：有就复用，没有就建一条并保存。 */
    launchCreateFromAnchor(
      sessionId: string,
      request: LaunchAnchorRequest,
    ): Promise<RemoteResult<LaunchAnchorResult>>
    /** 跑 / 调试一条配置（`origin` = 启动入口，ADR-0006）。 */
    launchRun(
      sessionId: string,
      id: string,
      mode: LaunchRequestMode,
      origin?: RunOrigin,
    ): Promise<RemoteResult<StartRunResult>>
    /** 这个工作区可选/生效的工具链（运行配置对话框的 JDK 下拉）。 */
    launchToolchains(sessionId: string): Promise<RemoteResult<WorkspaceToolchainsView>>
    /** 已装语言插件注册的运行配置模板（表单的「启动方式」选择用；票 09）。 */
    launchRunTypes(): Promise<RemoteResult<RunTypeView[]>>
    /** 读项目配置（坏 JSON 也返回诊断，不抛）。 */
    projectConfig(sessionId: string): Promise<RemoteResult<ProjectConfigView>>
    /** 写项目配置（原子写；非法值抛可读错误）。 */
    projectConfigSave(sessionId: string, config: ProjectConfig): Promise<RemoteResult<ProjectConfigView>>
    /** 读**工作区**项目配置（B7-04：不需要会话）。 */
    projectConfigAt(root: string): Promise<RemoteResult<ProjectConfigView>>
    /** 写**工作区**项目配置（B7-04；只写 `<root>/.dshremote/project.json`）。 */
    projectConfigSaveAt(root: string, config: ProjectConfig): Promise<RemoteResult<ProjectConfigView>>
    /** **工作区**可选/生效的工具链（B7-04）。 */
    launchToolchainsAt(root: string): Promise<RemoteResult<WorkspaceToolchainsView>>
    /** 下载并安装 Maven（票 06；可取消、幂等）。 */
    mavenInstall(
      sessionId: string,
      options?: MavenInstallOptions,
      signal?: AbortSignal,
    ): Promise<RemoteResult<MavenInstallResult>>
    /** 安装一种工具链（票 01；`kind` 由插件注册，可取消、幂等）。 */
    toolchainInstall(
      sessionId: string,
      kind: string,
      options?: ToolchainInstallOptions,
      signal?: AbortSignal,
    ): Promise<RemoteResult<ToolchainInstallResult>>
    /** 开发模式：准备计划。 */
    devPlan(sessionId: string, request: DevStartRequest): Promise<RemoteResult<DevPlan>>
    /** 开发模式：启动。 */
    devStart(sessionId: string, request: DevStartRequest): Promise<RemoteResult<StartRunResult>>
    /** 开发模式：状态（票 08 起可按 run 查；省略 runId = 工作区级旧口径）。 */
    devStatus(sessionId: string, runId?: string): Promise<RemoteResult<DevState | null>>
    /** 开发模式：重新编译 + 热更（给了 runId 就是那条 run 上的会话）。 */
    devReload(sessionId: string, runId?: string): Promise<RemoteResult<DevReloadResult>>
    /** 开发模式：停止（旧双轨入口）。 */
    devStop(sessionId: string): Promise<RemoteResult<StopRunResult>>
    /** 票 08：给已经在跑的 run 打开热更新（不启动新进程）。 */
    devAttach(sessionId: string, runId: string): Promise<RemoteResult<DevAttachResult>>
    /** 票 08：关闭某条 run 上的热更新（只摘能力，进程照跑）。 */
    devDetach(sessionId: string, runId: string): Promise<RemoteResult<DevDetachResult>>
    /** 调试：attach 当前 dev 的 JDWP。 */
    debugAttach(sessionId: string): Promise<RemoteResult<DebugState>>
    /** 调试：当前快照。 */
    debugState(sessionId: string): Promise<RemoteResult<DebugState>>
    /** 调试：切换断点。 */
    debugToggleBreakpoint(sessionId: string, relativePath: string, line: number): Promise<RemoteResult<DebugState>>
    /** 调试：修改已有断点的条件 / 日志消息（省略 = 不改，null = 清空）。 */
    debugUpdateBreakpoint(
      sessionId: string,
      relativePath: string,
      line: number,
      options: DebugBreakpointOptions,
    ): Promise<RemoteResult<DebugState>>
    /** 调试：清空断点。 */
    debugClearBreakpoints(sessionId: string): Promise<RemoteResult<DebugState>>
    /** 调试：静音 / 取消静音断点。 */
    debugMuteBreakpoints(sessionId: string, muted: boolean): Promise<RemoteResult<DebugState>>
    /** 调试：继续。 */
    debugContinue(sessionId: string): Promise<RemoteResult<DebugState>>
    /** 调试：暂停。 */
    debugPause(sessionId: string): Promise<RemoteResult<DebugState>>
    /** 调试：单步。 */
    debugStep(sessionId: string, mode: 'over' | 'into' | 'out'): Promise<RemoteResult<DebugState>>
    /** 调试：选择栈帧。 */
    debugSelectFrame(sessionId: string, index: number): Promise<RemoteResult<DebugState>>
    /** 调试：选择线程。 */
    debugSelectThread(sessionId: string, threadId: string): Promise<RemoteResult<DebugState>>
    /** 调试：表达式求值。 */
    debugEvaluate(sessionId: string, expression: string): Promise<RemoteResult<DebugEvaluation>>
    /** 调试：状态流。 */
    debugEvents(sessionId: string, signal?: AbortSignal): RemoteStreamHandle<DebugState, never>

    // ── Tests 工具窗（v2 test 角色）──
    /** 发现测试：跨 test provider 合并（按 provider 分组）。 */
    testDiscover(
      sessionId: string,
      request: TestDiscoverInput | string,
    ): Promise<RemoteResult<TestDiscoveryView>>
    /** 运行某个 test provider 的 item ids（空 = 全部）。 */
    testRun(sessionId: string, request: TestRunInput): Promise<RemoteResult<TestRunOutcome>>
    /** 取消一次进行中的测试运行。 */
    testCancel(sessionId: string, requestId: string): Promise<RemoteResult<TestCancelResult>>
  }
}

/**
 * 设置页要摊开的那几项（与 host 侧 `RunsConfig` 对齐，理由同 git 那一份）。
 */
export interface RunsEffectiveConfig {
  readonly logLevel: 'silent' | 'info' | 'debug'
  readonly enabled: boolean
  readonly panel: boolean
  readonly tools: boolean
  readonly maxConcurrentRuns: number
  readonly middlewareReadyMs: number
  readonly logMaxBytes: number
  readonly logSpillBytes: number
  readonly graceMs: number
  readonly logPollMs: number
  readonly idlePollMs: number
  /** 一个工作区最多几条运行配置（v3）。 */
  readonly launchMaxConfigs: number
  // ── 开发模式（Dev Mode）──
  readonly devEnabled: boolean
  readonly devJavaPath: string
  readonly devJdwpPort: number
  readonly devJvmArgs: readonly string[]
  readonly devExtraClasspath: readonly string[]
  readonly devCompileTimeoutMs: number
  readonly devDebounceMs: number
  readonly devJrebelJar: string
  readonly devUseJbr: boolean
  readonly devAllowOnline: boolean
}

/** 当前已挂载的调用面；未挂载时为 undefined。 */
let face: RunsClientFace | undefined

/**
 * 由 apply() 在 Remote 命名空间就绪后调用。
 * @param next - 命名空间对象上本组件用到的方法。
 */
export function installRunsClient(next: RunsClientFace): void {
  face = next
}

/**
 * 取当前调用面。
 * @returns 调用面，或 undefined（Remote 尚未就绪 / 已卸载）。
 */
export function runsClient(): RunsClientFace | undefined {
  return face
}
