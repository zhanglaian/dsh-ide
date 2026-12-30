/**
 * **dev loop 契约**（票 13 / D-B5-1）。
 *
 * ## 为什么类型在 shared
 *
 * `runs` 与 `lang-java` 不能互相 import（插件只依赖 shared）。dev 请求/计划/状态
 * 要在两边之间传，就必须有一个中立 home。runs 侧从 shared re-export（经
 * `./language.js`，保持旧 import 路径不变），lang-java 侧直接用这里的能力面实现。
 *
 * ## 13a → 13b 的变化
 *
 * 13a 只落类型骨架、不接线。13b 把 Java 的 classpath/编译/JDI/devtools 实现整体
 * 搬进 `dsh-ide-lang-java`；这里补齐真正要用的能力面：
 *
 * - DTO 从 runs `contract.ts` 移到这里（runs 只 re-export，客户端契约不变）；
 * - `DevSettings`：runs 配置里 dev* 字段的快照（UI/持久化仍在 runs，插件只消费快照）；
 * - `DevRuntimeHost`：core 提供的**与语言无关**能力面（子进程 / 运行实例 / watcher /
 *   端口 / 工具链 / 日志）。字段名刻意不用 java/mvn/javac —— 核心不认识语言；
 * - `DevLoop`：插件实现的生命周期（prepare/start/startPlain/reload/stop/state/dispose；
 *   票 04 起还有「挂在 run 上」的 attach/detach/stateOf）。
 *
 * Java 专属的 classpath、mvn/javac 参数、JDI 重定义参数全部留在插件实现里。
 */
import type { LaunchKind, PortHint } from './launch.js'
import type { JvmBuildPort } from './build-tool.js'
import type { RunFailure } from './run-failure.js'

/** 调试目标端点（运行实例声明；tcp 只允许回环）。 */
export interface DebugEndpoint {
  readonly transport: 'tcp' | 'stdio'
  readonly host?: string
  readonly port?: number
}

/**
 * 开发模式的状态机。
 *
 * ```
 * preparing -> starting -> running -> watching
 *                              ├─ compiling -> reloading -> running（JDI 热替换）
 *                              ├─ compiling -> restarting -> running（DevTools 重启）
 *                              └─ compile-error（进程保持）
 * running -> stopped / failed
 * ```
 */
export type DevPhase =
  | 'preparing'
  | 'starting'
  | 'running'
  | 'watching'
  | 'compiling'
  | 'reloading'
  | 'restarting'
  | 'compile-error'
  | 'failed'
  | 'stopped'

/** 热更策略。 */
export type DevStrategy = 'devtools' | 'jdi' | 'jbr' | 'jrebel'

/**
 * 一条 run 的**落盘启动模式**（票 08）。
 *
 * 与 runs 的 `RunMode` 逐字同值，但 shared 不能 import runs（语言插件只依赖
 * shared），所以这里单列一份。用途：dev loop 经 `DevRunRequest.mode` 把"这条进程
 * 是 run 还是 debug 起的"告诉宿主，宿主造记录时直接落对，不再一律写 `run` 再靠
 * `setMode` 事后补 —— attach 后结构变化重启时尤其需要，否则调试会话的重启进程
 * 会丢调试身份（票 05 遗留缺口）。
 *
 * ★ 热更新**不是**启动模式：它由 `DevState` / `RunRecord.dev` 表达。
 */
export type DevRunMode = 'run' | 'debug'

/** 一次热更的结果分类。 */
export type DevReloadKind = 'hot-reloaded' | 'restarted' | 'failed'

/** 一次模块编译的结果（面板展示用）。 */
export interface DevCompileState {
  /** 工作区相对的模块目录；根模块是空串。 */
  readonly module: string
  readonly ms: number
  readonly ok: boolean
  /** 失败时的编译器输出尾部（已截断）。 */
  readonly error?: string
}

/** 一次热更的结果（面板展示用）。 */
export interface DevReloadState {
  readonly at: number
  readonly kind: DevReloadKind
  /** 热替换成功的类数（`restarted` 时是触发前的变更类数）。 */
  readonly count?: number
  /** 从编译开始到热更结束的毫秒数。 */
  readonly ms?: number
  /** 失败/回退原因（宿主给的英文诊断；客户端只在没有稳定 code 时直接展示）。 */
  readonly reason?: string
  /**
   * 失败的**稳定分类 code**（`kind === 'failed'` 时有；可选，旧宿主不传）。
   *
   * 语言插件按自己的分类填（Java：`vm-rejected` / `class-not-loaded` /
   * `module-mismatch` / `jdwp-unreachable` / `helper-failed`；不能就地应用时的
   * 终态拒绝是 `not-hot-swappable`）。客户端据此把原因本地化成当前语言，
   * **不要解析 {@link reason} 的文案**；不认识的 code 退回展示宿主文案。
   */
  readonly code?: string
}

/** 一条给人看的开发模式警告（不阻塞启动）。 */
export interface DevWarning {
  /** 稳定 code，便于排查；不翻译。 */
  readonly code: string
  readonly message: string
}

/** 开发模式的运行状态（挂在 `RunRecord.dev` 上，随 `runs/live` 推给客户端）。 */
export interface DevState {
  /** 当前 dev 会话的 RunRecord id（冷启动兜底后会换新）。 */
  readonly runId: string
  readonly label: string
  /** 工作区相对的 boot 模块目录；根模块是空串。 */
  readonly bootModule: string
  readonly mainClass: string
  /** 实际启动命令（`java @args`），面板像 IDEA 一样显示在控制台头部。 */
  readonly command?: string
  readonly phase: DevPhase
  readonly strategy: DevStrategy
  /**
   * 这条 run 的调试端点（ADR-0033 第 7 条）。
   *
   * 由语言插件按自己的协议填（Java = `tcp://127.0.0.1:<JDWP 端口>`，debugpy =
   * 它监听的 `--listen` 端口）；核心只把端点交给适配器，不认识任何协议字段。
   * 没有可调试端点时省略 —— 调试目标不存在，打开会话会明确说「没有调试目标」。
   */
  readonly debugEndpoint?: DebugEndpoint
  /** 监听了源码的模块目录（工作区相对）。 */
  readonly watchedModules: readonly string[]
  readonly warnings: readonly DevWarning[]
  readonly lastCompile?: DevCompileState
  readonly lastReload?: DevReloadState
  /** 当前阶段的一句话说明（失败原因 / 正在做什么）。 */
  readonly message?: string
}

/** 开发模式计划里的一个模块。 */
export interface DevPlanModule {
  /** 工作区相对目录；根模块是空串。 */
  readonly dir: string
  readonly artifactId?: string
}

/**
 * 一次「开发模式」的准备结果。
 *
 * `classpathEntries` 直接给面板看条数（排查"为什么没依赖"）；
 * 真正的 argv 由宿主拼，不交给客户端 —— 客户端只传候选身份。
 */
export interface DevPlan {
  readonly label: string
  readonly bootModule: string
  readonly mainClass: string
  readonly modules: readonly DevPlanModule[]
  readonly systemJars: readonly string[]
  readonly classpathEntries: readonly string[]
  /**
   * 调试端口（启动时定死；Java 的 JDWP agent 不可卸载）。
   *
   * ★ 端点由运行实例在 `DevState.debugEndpoint` 里声明；计划里只留这个端口，
   *   因为启动 argv（`address=127.0.0.1:<port>`）在进程起来之前就要写定。
   */
  readonly debugPort: number
  readonly javaPath: string
  readonly devtools: boolean
  readonly strategy: DevStrategy
  readonly warnings: readonly DevWarning[]
}

/** 开始开发模式时，客户端交给宿主的候选身份。 */
export interface DevStartRequest {
  readonly label: string
  /** 运行记录分类（`RunRecord.kind`）；不是构建工具标识，见 {@link buildTool}。 */
  readonly kind: LaunchKind
  /**
   * 这个工作区的**构建工具标识**（`maven` / `gradle`…；票 13）。
   *
   * 由宿主按构建工具注册面解析后填进请求（与创建 dev loop 时注入的构建端口同一次
   * 解析）：语言插件据此知道自己是在哪个构建工具下运行，不再从 `kind`（运行记录
   * 分类）里猜。旧宿主不传时按 undefined 处理，插件**不得**把它当必填。
   */
  readonly buildTool?: string
  /** 工作区相对的 boot 模块目录。 */
  readonly module: string
  /** 主类全名。 */
  readonly entryPoint: string
  /** 工作区相对的工作目录。 */
  readonly cwd: string
  readonly expectedPort?: number
  readonly portHint?: PortHint
  /** true = 调试启动（JDWP suspend=y，等调试器 attach 后再跑）。 */
  readonly debug?: boolean
  /**
   * 运行配置里的 JVM 参数（`-Xmx1g` 这类）。
   *
   * ★ 只有直接 `java` 启动（dev 模式）能生效：它写进 `@argfile`、排在主类
   *   之前。`mvn spring-boot:run` 是另一套拼接规则（`build.ts` 的 `withArguments`）。
   */
  readonly jvmArgs?: readonly string[]
  /** 程序参数：写进 `@argfile`，排在主类之后。 */
  readonly programArgs?: readonly string[]
  /** 高级热更新策略覆盖（票 10；jbr/jrebel 互斥，替换默认 devtools/JDI 策略）。 */
  readonly devStrategy?: 'jbr' | 'jrebel'
  /** 运行配置里的环境变量（盖在项目 env 之上）。 */
  readonly env?: Readonly<Record<string, string>>
}

/** `runs/devReload` 的返回体。 */
export interface DevReloadResult {
  readonly ok: boolean
  readonly reason?: string
  readonly state?: DevState
}

/** `runs/devStop` 的返回体（旧双轨入口；attach 会话的关闭见 {@link DevDetachResult}）。 */
export interface DevStopResult {
  readonly ok: boolean
  readonly reason?: string
}

/** `runs/devDetach` 的返回体（票 08：关闭某条 run 上的热更新，只摘能力、不杀进程）。 */
export interface DevDetachResult {
  readonly ok: boolean
  readonly reason?: string
}

/**
 * attach 时用来**接管**一条「不是本 loop 启动」的 run 的启动身份证据。
 *
 * ## 为什么需要它
 *
 * 启动留档（{@link DevLoop.attach} 实现里的 `launched` 表）只在宿主进程内存里。
 * 宿主重启后 JVM 还在跑、`RunRecord.dev` 也还在盘上，但留档已经没了 —— 插件
 * 如果继续一律拒绝（"not started by this dev loop"），热更新就再也开不回来。
 *
 * 所以调用方可以把**盘上还留着的启动身份**交给插件，让插件重新登记留档。注意：
 * 这不是"让调用方授权硬挂"——语言插件必须拿这份证据和当前计划逐字段比对，
 * 任何一项不一致都要拒绝并说明差异（见 `DevAttachOptions.adopt`）。
 *
 * 字段全部是**落盘事实**，不是调用方现算的候选值：
 * - `bootModule` / `mainClass` / `label`：来自 `RunRecord.dev`（由语言插件在
 *   启动/attach 时写进 `DevState` 的身份）；
 * - `argv`：`RunRecord.argv`（真实启动命令，至少包含 java 可执行文件）；
 * - `debugEndpoint`：`RunRecord.dev.debugEndpoint`（启动时定死、之后由 jcmd 开启的端点）。
 */
export interface DevAdoptEvidence {
  /** 启动时的 boot 模块（工作区相对；与 {@link DevPlan.bootModule} 同口径）。 */
  readonly bootModule: string
  /** 启动时的主类全名（与 {@link DevPlan.mainClass} 同口径）。 */
  readonly mainClass: string
  /** 启动时的计划 label（与 {@link DevPlan.label} 同口径）。 */
  readonly label: string
  /**
   * 真实启动 argv（`RunRecord.argv`）。
   *
   * 用来校验"计划里的 java 可执行文件 / 主类 / JDWP 端口"确实是这条进程用的：
   * `java @argfile` 形态只能核对 java 可执行文件；不支持 @argfile 的兜底形态
   * （命令行里直接有 `-cp` 主类）还会核对主类与 JDWP 端口。
   */
  readonly argv: readonly string[]
  /**
   * 启动时定死、运行期由 `jcmd` 开启的调试端点（`RunRecord.dev.debugEndpoint`）。
   *
   * 省略时退回当前计划的端口；提供时它就是这条 run 的权威启动端点（端口是按
   * run 分配的，可能和当前配置里的首选端口不同）。
   */
  readonly debugEndpoint?: DebugEndpoint
}

/** `DevLoop.attach` 的选项（票 04 / 06 / 08）。 */
export interface DevAttachOptions {
  /**
   * 这条 run 的运行配置 id（`RunRecord.configId`）。
   *
   * 结构变化需要整进程重启时用它交给 `host.startRun`，让新进程落回**同一个
   * 运行槽位**。也用于兜底：调用方没传时取 run 启动时记录的值。
   */
  readonly configId?: string
  /**
   * 目标进程号。
   *
   * 按需开启 JDWP（Java：`jcmd <pid> VM.start_java_debugging`）需要它；缺省时
   * 语言插件读 `handle.pid`。两处都没有就明确失败（状态条显示原因）。
   */
  readonly pid?: number
  /**
   * 这条 run 的落盘启动模式（票 08：`run` / `debug`）。
   *
   * attach 会话在结构变化时会把进程整只重启；只有把原模式带进
   * `DevRunRequest.mode`，替代进程才会保住调试身份（否则调试中的 run 重启后
   * 悄悄变成普通 run）。缺省取 run 启动时记录的模式，再缺省按 `run`。
   */
  readonly mode?: DevRunMode
  /**
   * 没有 pid 时是否允许语言插件**反查**目标进程（票 08 的 pid 兜底）。
   *
   * 有些宿主形态下 `DevProcessHandle.pid` 拿不到（例如直接 spawn `java @argfile`
   * 的 raw 启动，没有 shell 的 pid 探测行）。语言插件手里有启动计划（主类 +
   * 启动时定死的 JDWP 端口），可以据此在 `jcmd -l` / `VM.command_line` 里认出
   * 那条进程。默认 `false`：普通调用方不期望插件去扫进程表；宿主明确允许时才查。
   */
  readonly allowPidLookup?: boolean
  /**
   * 没有启动留档时是否允许**接管**这条 run 的启动身份（宿主重启后恢复热更新）。
   *
   * 显式 opt-in：不传时"没有留档"仍然一律拒绝（不拿一份猜出来的计划硬挂）。
   * 传了也只是**证据**——语言插件必须把 `evidence` 与当前计划、真实 argv 逐项
   * 比对，一致才登记留档并继续 attach；任何一项不一致都拒绝并给出差异。
   *
   * 只有调用方手里真的有落盘事实时才该传（`runs` 侧从 `RunRecord.dev` +
   * `RunRecord.argv` 取，见 {@link DevAdoptEvidence}）。
   */
  readonly adopt?: DevAdoptEvidence
}

/**
 * `DevLoop.attach` 的结果（票 04 / 06）。
 *
 * 刻意不复用 `DevLoopStartResult`：attach 不启动进程，语义是"能力挂上/被拒"，
 * 没有 `runId` 之外的启动产物。
 */
export interface DevAttachResult {
  readonly ok: boolean
  /** 拒绝时给人看的原因（plan 与 run 的启动身份不一致、进程已退出、JDWP 未起来……）。 */
  readonly reason?: string
  /**
   * 稳定失败码（语言插件自定义，例如 Java 的 `missing-pid` / `jdwp-not-loaded`）。
   *
   * UI / 日志只能据此分支，不要解析 {@link reason} 的文案。
   */
  readonly code?: string
  /** 挂上后的 dev 状态快照（ok 时）。 */
  readonly state?: DevState
}

// ─────────────────────────── 配置快照（core → 插件） ───────────────────────────

/**
 * runs 配置里 dev* 字段的快照（13b 只传快照；UI/持久化仍在 runs settings）。
 *
 * 字段名与 `RunsConfig` 一一对应，核心直接把 `this.config` 交出去即可。
 */
export interface DevSettings {
  /** 开发模式总开关（核心先判，插件也可以再判）。 */
  readonly devEnabled: boolean
  /** 指定 java 可执行文件；空串 = 工具链/`JAVA_HOME` → PATH。 */
  readonly devJavaPath: string
  /**
   * 指定 mvn 可执行文件；空串 = 工具链/PATH。
   *
   * ★ 票 14：Maven 的全局覆盖已归 lang-java 插件自己的配置（`Config.mavenCommand`），
   *   核心不再提供这个值。字段保留为**可选**只为兼容旧宿主（旧核心还会给），
   *   插件侧按 `?? ''` 处理。
   */
  readonly devMavenCommand?: string
  /** JDWP 端口（被占用时宿主/插件往后找）。 */
  readonly devJdwpPort: number
  /** 全局额外 JVM 参数。 */
  readonly devJvmArgs: readonly string[]
  /** 额外 classpath 条目。 */
  readonly devExtraClasspath: readonly string[]
  /** 单次模块编译超时。 */
  readonly devCompileTimeoutMs: number
  /** 文件变化防抖。 */
  readonly devDebounceMs: number
  /** JRebel agent jar；空串 = 不用。 */
  readonly devJrebelJar: string
  /** 是否把 java 当 JBR 用。 */
  readonly devUseJbr: boolean
  /** `mvn -o` 失败时是否允许联网重试一次。 */
  readonly devAllowOnline: boolean
}

/**
 * 按工作区解析出的**工具链路径与环境**（票 03 的「一处解析，处处注入」）。
 *
 * 字段名与语言无关：`runtime` = 运行目标程序（JVM 的 java）、`compiler` =
 * 编译目标（JVM 的 javac）、`buildTool` = 构建工具（Maven）。插件自己决定怎么用。
 */
export interface DevToolchain {
  /** 运行目标程序（绝对路径或命令名）。 */
  readonly runtime?: string
  /** 编译器（绝对路径或命令名）。 */
  readonly compiler?: string
  /** 构建工具（绝对路径或命令名；undefined = 交给 PATH）。 */
  readonly buildTool?: string
  /**
   * `buildTool` 属于哪个构建工具（构建贡献的 id：`maven` / `gradle` / …）。
   *
   * 多个构建适配器并存时，光有一个路径说不清它是谁：Maven 的 classpath 解析拿到
   * 过 `gradle.bat`（Gradle 规格先解析成功），整条依赖解析全废。核心把**认领这个
   * 工作区**的那个工具的 id 一起给出，消费方只在自己这个 kind 上用它。
   * 旧宿主不填 = 沿用旧行为。
   */
  readonly buildToolId?: string
  /** 完整环境变量（含 JAVA_HOME / PATH 前置 / 项目 env）。 */
  readonly env?: Readonly<Record<string, string>>
}

// ─────────────────────────── 通用能力面（core → 插件） ───────────────────────────

/** 跑一条通用子进程的结果。 */
export interface DevCommandResult {
  readonly code: number | null
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
}

/** 跑一条通用子进程的选项。 */
export interface DevCommandOptions {
  readonly cwd: string
  /** 追加/覆盖的环境变量（核心会合并宿主环境与工具链 env）。 */
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
}

/** 起一条注册进运行实例列表的进程的请求（与具体语言无关）。 */
export interface DevRunRequest {
  readonly label: string
  readonly kind: string
  readonly module: string
  readonly entryPoint?: string
  readonly argv: readonly string[]
  /** 工作区相对目录（核心换绝对路径）。 */
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly expectedPort?: number
  readonly portHint?: PortHint
  readonly configId?: string
  /** 直接执行 argv，不套 pid 探测壳（Java 的 `java @argfile` 需要）。 */
  readonly raw?: boolean
  /**
   * 落盘启动模式（票 08：`run` / `debug`）。
   *
   * 缺省 `run`。调试启动（JDWP `suspend=y`）必须显式传 `debug`；热更新启动
   * 走 `run`（热更新本身由 `dev` 状态表达，不是启动模式）。
   */
  readonly mode?: DevRunMode
  /** 初始 dev 状态（普通 run 不传）。 */
  readonly dev?: DevState
}

/**
 * 一条由 dev loop 启动的进程句柄（core 的通用 run-instance 适配）。
 *
 * 只暴露与语言无关的读/写/停能力；插件据此实现自己的状态机（编译 watcher、
 * JDI 重定义、devtools 重启……）。
 */
export interface DevProcessHandle {
  readonly runId: string
  /**
   * 操作系统进程号（pid）。
   *
   * 可选：只有宿主把 run 实例的 pid 透传上来时才有。Java 的「按需开启 JDWP」
   * 需要它（`jcmd <pid> VM.start_java_debugging`）—— 没有 pid 就无法启用热更新，
   * 语言插件必须明确拒绝，不能假装开启（票 06）。
   */
  readonly pid?: number | undefined
  /** 进程还在跑吗。 */
  readonly live: boolean
  /** 当前日志总字符数（订阅者读之前用来判断"有没有新东西"）。 */
  readonly logCursor: number
  /** 当前 run 的落定状态（`stopped` / `failed` 时看起来像"退出"）。 */
  status(): { readonly status: string; readonly failure?: string }
  /** 读日志增量；`lossy` 时是保留窗口全量。 */
  readLogs(offset: number): { readonly text: string; readonly cursor: number; readonly lossy?: boolean }
  /** 整体替换这条 run 上的 dev 状态。 */
  patchDev(state: DevState): void
  /** 停止进程（SIGTERM → 宽限 → SIGKILL）。 */
  stop(): Promise<{ readonly ok: boolean; readonly reason?: string }>
  /** 订阅"这条 run 有变化"。 */
  onChange(listener: () => void): () => void
  /** 订阅退出（进程落定后触发一次）。 */
  onExit(listener: () => void): () => void
}

/** `startRun` 的返回体。 */
export interface DevRunStartResult {
  readonly ok: boolean
  readonly reason?: string
  readonly handle?: DevProcessHandle
}

/** 通用 fs watcher 的输入。 */
export interface DevWatchInput {
  /** 要递归监听的绝对目录。 */
  readonly paths: readonly string[]
  /** 防抖毫秒数。 */
  readonly debounceMs: number
  /** 有文件变化（已防抖；一次防抖窗口内的路径合并成一批）。 */
  readonly onChange: (paths: readonly string[]) => void
  /** 非致命问题（目录太多等）。 */
  readonly onWarning?: (message: string) => void
}

/** 通用 fs watcher 的句柄。 */
export interface DevWatchHandle {
  /** 实际挂上监听的目录（绝对）。 */
  readonly watchedPaths: readonly string[]
  close(): void
}

/**
 * dev loop 需要 core 提供的**通用能力面**。
 *
 * 明确只放"与语言无关"的能力：子进程、运行实例、文件监听、端口、工具链、日志。
 * classpath/编译/JDI 参数不在这里。
 */
export interface DevRuntimeHost {
  /** 生效的 dev 配置快照。 */
  settings(): DevSettings
  /** 按工作区解析出的工具链路径 + env（异步：项目配置要读磁盘）。 */
  toolchain(root: string): Promise<DevToolchain>
  /** 跑一个通用子进程（不注册运行实例；编译/build-classpath 这类）。 */
  runCommand(argv: readonly string[], options: DevCommandOptions): Promise<DevCommandResult>
  /** 起一个注册进运行实例列表的进程（可看日志、可停）。 */
  startRun(root: string, request: DevRunRequest): Promise<DevRunStartResult>
  /** 通用 fs watcher（保存触发）。 */
  watch(input: DevWatchInput): Promise<DevWatchHandle>
  /** 试绑一个回环端口。 */
  canListen(port: number): Promise<boolean>
  /** 从首选端口往后找一个可绑定的端口。 */
  findFreePort(preferred: number): Promise<number>
  /** 日志。 */
  log(level: 'info' | 'warn', message: string): void
}

/**
 * 共享重定义通道里的一个类（票 07 / 票 08 接线）。
 *
 * **跨包形状必须是语言无关的**：运行层（调试会话持有 JDI 连接）不 import 语言
 * 插件，语言插件也不 import 运行层；两边只靠结构等价对接。字节码而不是文件路径，
 * 因为读 `target/classes` 属于语言插件。
 */
export interface SharedClassDefinition {
  /** 二进制类名（`com.foo.Bar` / `com.foo.Bar$Inner`）。 */
  readonly name: string
  /** 新的 `.class` 字节码。 */
  readonly bytes: Uint8Array
}

/** 共享通道一次重定义的**语言无关**结果（与语言插件内部的 outcome 结构等价）。 */
export interface SharedRedefineOutcome {
  readonly ok: boolean
  readonly count: number
  readonly skipped?: readonly string[]
  /**
   * 调试连接已断（VM 退出 / 调试器断开）。
   *
   * ★ 与「VM 拒绝结构变化」区分：断连 → 语言插件回落独立连接；结构变化 →
   *   回落容器/整进程重启。调用方不要解析 error 文本。
   */
  readonly disconnected?: boolean
  readonly error?: string
}

/**
 * 调试会话共享的 JDWP 连接（票 07）。
 *
 * 由运行层实现（`runs` 的 `sharedRedefineChannel(...)`），经
 * {@link DevLoopContext.reloadPorts} 注入语言插件的 dev session。JDWP 单连接：
 * 调试会话占着连接时，热更新**必须**走这条通道，不能再 spawn 独立 JDI 工具。
 */
export interface SharedRedefineChannel {
  /** 现在有没有活的调试会话占着这条 JDWP 连接。 */
  available(): boolean
  /** 用调试会话已持有的 JDI 连接重定义，不新开 JDWP 连接。 */
  redefine(definitions: readonly SharedClassDefinition[]): Promise<SharedRedefineOutcome>
}

/**
 * 核心注入给 dev loop 的**额外执行端口**（票 08 接线）。
 *
 * 目前只有调试会话共享重定义通道；放成对象是为了以后还能加别的核心能力，
 * 不必再改 `DevLoopContext` 的形状。
 */
export interface DevLoopReloadPorts {
  readonly sharedRedefine?: SharedRedefineChannel
}

/** dev loop 实例化时的上下文（核心按工作区创建）。 */
export interface DevLoopContext {
  readonly root: string
  readonly host: DevRuntimeHost
  /**
   * 核心提供的额外执行端口（可选；旧宿主不传时语言插件退回独立连接）。
   */
  readonly reloadPorts?: DevLoopReloadPorts
  /**
   * 宿主为这个工作区解析出的构建端口（可选）。
   *
   * dev loop 的校验 / classpath / 编译改走它，不再自己拼某一种构建工具的命令；
   * 没有构建工具时省略，语言插件给出可读降级。`JvmBuildPort` 是
   * `BuildToolContribution` 的结构子集，避免本模块反向依赖 `language.ts`。
   */
  readonly build?: JvmBuildPort
}

/** `DevLoop.start` 的选项。 */
export interface DevLoopStartOptions {
  /** 是否挂文件监听（普通 Play 不挂；测试/手动模式可关）。 */
  readonly watch?: boolean
  /** 运行配置 id（实例列表按它挂到配置下）。 */
  readonly configId?: string
}

/** `DevLoop.start` / `startPlain` 的返回体。 */
export interface DevLoopStartResult {
  readonly ok: boolean
  readonly reason?: string
  /**
   * 结构化失败事实（run-failure-and-diagnostics 票 02；加法式字段）。
   *
   * 旧插件继续只给 `reason`：核心按 **prepare** 接缝归一（`normalizeRunFailure`），
   * 行为不变。新插件（如编译失败）可带上 `diagnostics` —— 核心自动并入
   * `languageServiceDiagnostics`（Problems / 编辑器同源），插件不必注册外部 provider。
   */
  readonly failure?: RunFailure
  /** 这次启动的 run id（成功时）。 */
  readonly runId?: string
  /** 启动后的 dev 状态快照。 */
  readonly state?: DevState
}

/**
 * dev loop 的生命周期钩子（插件实现，core 端点纯委派）。
 *
 * 一个工作区一个实例；`prepare`/`start`/`startPlain` 内部的计划缓存、编译、
 * 进程编排全在插件里，core 只负责按注册表取实例、转调、把结果映射回端点返回体。
 */
export interface DevLoop {
  /** 解析模块/system 依赖/classpath，产出计划（不启动进程）。 */
  prepare(request: DevStartRequest): Promise<DevPlan>
  /** 热更新启动：解析计划 → 按需编译 → 起进程 → 挂 watcher。 */
  start(request: DevStartRequest, options?: DevLoopStartOptions): Promise<DevLoopStartResult>
  /** 普通 Play：解析计划 → 按需编译 → 起进程（不挂 watcher、不建 dev 会话）。 */
  startPlain(request: DevStartRequest, options: DevLoopStartOptions): Promise<DevLoopStartResult>
  /** 手动「重新编译」当前会话；给了 `runId` 就是那条 run 上的会话。 */
  reload(runId?: string): Promise<DevReloadResult>
  /** 停止会话（进程 + watcher）。 */
  stop(): Promise<DevStopResult>
  /** 当前 dev 状态；没有会话时 null。 */
  state(): DevState | null
  /**
   * 给一条已经在跑的 run 打开热更新（票 04 / 06 / 08）。
   *
   * 不 spawn 进程：只把 watcher + 重载状态机挂到现有句柄上；按需开启的 JDWP
   * 也在这里启动（失败必须返回可读原因，不能假装开启）。
   */
  attach?(
    runId: string,
    handle: DevProcessHandle,
    plan: DevPlan,
    options?: DevAttachOptions,
  ): Promise<DevAttachResult>
  /** 关闭某条 run 上的热更新：只摘能力，**不杀进程**。 */
  detach?(runId: string): DevDetachResult
  /** 某条 run 上的热更新状态；没挂热更新时 undefined。 */
  stateOf?(runId: string): DevState | undefined
  /** 释放（核心卸载/停止时调用）。 */
  dispose(): void
}
