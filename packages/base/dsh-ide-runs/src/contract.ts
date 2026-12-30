/**
 * 阶段 4 的共享类型（零 import，两端都只依赖它）。
 *
 * 和 `git/contract.ts` 一样：客户端 bundle 只能 `import type`，所以这里
 * **不能出现任何运行时依赖** —— 类型 + 常量字符串字面量是上限。
 */
import type { LaunchKind, PortHint } from './detect/types.js'
import type { DevAttachResult, DevState } from './domain/contracts.js'
import type { ToolchainIssue } from '@zhangzhian/dsh-ide-shared/toolchain'
import type { RunFailure } from '@zhangzhian/dsh-ide-shared/run-failure'
import type {
  DebugBreakpointOptions,
  DebugEvaluation,
  DebugFrame,
  DebugOutput,
  DebugThread,
  DebugVariable,
} from '@zhangzhian/dsh-ide-shared/debug'

/**
 * 一个 run 的状态。
 *
 * ```
 * queued --轮到它了--> starting --就绪--> running --进程退出--> stopped / failed
 *                        |                  |
 *                        +--spawn 失败--> failed
 *                                           +--stop()--> stopping --> stopped
 * ```
 *
 * 没有 `unknown`：拿不准的时候我们宁可留在 `starting`（还没就绪），
 * 也不要发明一个用户看不懂的状态。
 *
 * `queued`（阶段 5）是**宿主侧**的状态：进程还没 spawn，只是排着队。
 * 它和 `starting` 必须分开 —— 用户看到"排队中 #2"和看到"启动中"是两件事，
 * 前者说明在等别人，后者说明在等它自己。
 */
export type RunStatus = 'queued' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed'

/**
 * 一条 run 的**落盘启动模式**（票 05 收敛后只剩两种）。
 *
 * - `run`：普通启动（只起进程；热更新是它上面的**运行态能力**）；
 * - `debug`：调试启动（JDWP 挂起 + 自动附加）。
 *
 * ★ 热更新**不再是启动模式**：它由 `RunRecord.dev` 是否存在表达。旧盘上可能还有
 * `mode: 'dev'`，读回时由 `store.ts` 的 `reviveRecord` 迁移成 `run` + 保留 dev
 * 状态（推断规则见 `routing.ts` 的 `inferRunMode`）。
 *
 * ★ 为什么 `debug` 必须落盘：调试启动**也**经过 dev loop（也带 `DevState`），
 * 光看 dev 状态分不出调试与热更新，所以模式显式记。热更新则反过来 —— 看 dev。
 *
 * 端点参数上的 `dev` 是另一个类型 {@link LaunchRequestMode}，别和它混用。
 * 路由（窗口分工）见 `routing.ts`；本字段只描述“用户点的是哪种启动”。
 */
export type RunMode = 'run' | 'debug'

/**
 * **请求侧**的启动模式（票 05 拆出来的第二个类型，只出现在端点参数上）。
 *
 * 比 {@link RunMode} 多一个 `'dev'`：阶段 2 双轨期 `launchRun(scope, id, mode)`
 * 仍允许客户端说“走 legacy 热更新启动”（`devStart` / dev loop 的 `start()`，
 * 票 04 保留的旧路径）。它**绝不能写进 `RunRecord`** —— 记录层只认
 * `run | debug`，热更新由 `dev` 状态表达（映射见 `service.ts` 的 `recordModeOf`）。
 */
export type LaunchRequestMode = 'run' | 'debug' | 'dev'

/** 已确认的端口。 */
export interface RunPort {
  readonly port: number
  readonly url: string
  /**
   * `probe` = lsof 反查到的（归属事实）；`log` = 从日志里认出来的（线索）；
   * `expected` = compose 兜底：配置声明 + TCP 实测通，但监听者不在受管进程里，
   * 不能冒充归属事实（注册表按 `run-port` 收）。
   */
  readonly source: 'probe' | 'log' | 'expected'
}

/**
 * 就绪是怎么判定的。
 */
/**
 * 它是靠**哪个信号**被判定为"跑起来了"的。
 *
 * - `port`：端口探测确认了（最可信）
 * - `log`：日志里出现了 started/ready 标记（Spring Boot、Vite 这类）
 * - `alive`：活过了宽限期还没退出 —— 常驻的构建/监听进程（`tsdown --watch`）
 *   既不开端口也不打标记，只有这一条能救它们（见 `READY_ALIVE_MS`）
 */
export type ReadyVia = 'port' | 'log' | 'alive'

/**
 * 一条 run 是**哪个入口**起的（ADR-0006）。
 *
 * 为什么要记：同一个列表里混着 gutter、运行页、服务窗口、Maven、AI 起的实例，
 * 用户找不到"我刚才点的那个进程"往往就是因为没有来源。来源是**元数据**：它不
 * 参与启动、不改变行为，只影响展示。
 *
 * 旧记录没有这个字段（客户端/宿主升级前落的盘）→ UI 显示 `unknown`（见
 * `view.ts` 的 {@link originOf}），**不做存储迁移**。
 */
export type RunOriginSource = 'gutter' | 'run-config' | 'services' | 'maven' | 'gradle' | 'ai' | 'unknown'

/** 一条 run 的来源：稳定的机读 `source` + 可选的补充说明。 */
export interface RunOrigin {
  /**
   * 来源种类（UI 按它本地化，**不要**把中文写进 `label` 再依赖它）。
   */
  readonly source: RunOriginSource
  /**
   * 可选的人类可读补充（例如具体是哪个 gutter 锚点）。
   *
   * UI 优先显示本地化的 `source` 名；`label` 只作为额外上下文（tooltip / 详情）。
   */
  readonly label?: string
}

/** 一条 run 的完整状态（也是写进 storageDomain 的形状）。 */
export interface RunRecord {
  /** `run_<base36>` —— storageDomain 的 key 必须匹配 `[a-zA-Z0-9_-]+`。 */
  readonly id: string
  readonly label: string
  readonly kind: LaunchKind
  /**
   * 落盘启动模式（票 05：只有 `run` / `debug`；旧记录的 `dev` 由 `reviveRecord`
   * 迁移成 `run` 并保留 dev 状态）。
   *
   * ⚠️ 加这个字段时 `store.ts` 的 `runSchema` 必须同步加，否则落盘后再读回来就没了。
   */
  readonly mode: RunMode
  readonly module: string
  readonly entryPoint?: string
  readonly argv: readonly string[]
  /**
   * 用户在终端里敲的**那一行原文**（阶段 8）。
   *
   * ⚠️ 展示命令时要用它，**不能**直接 `formatCommand(argv)`：终端命令的
   * argv 是 `[zsh, '-lc', 那一行]` 这种壳，铺出来用户看到的是
   * `$ /bin/zsh -lc 'echo hi'` —— 而他明明只敲了 `echo hi`。
   * 运行配置 / gutter 起出来的 run 没有这个字段，它们的 argv 就是命令本身。
   */
  readonly command?: string
  /**
   * 这条 run 是不是**用户在底部终端里敲出来的**（阶段 8）。
   *
   * 它和其它 run 走同一套 spawn / 日志 / 停止，唯一的区别是
   * **没有 module、没有入口点、没有预计端口** —— 就是一条裸命令。
   * 右栏「运行」视图靠它把这些过滤掉（那是服务看板，不是终端）。
   */
  readonly terminal?: boolean
  /** 相对工作区根。 */
  readonly cwd: string
  readonly status: RunStatus
  /** 受管进程范围的组长 pid（= 进程组 id）。拿不到时为 undefined。 */
  readonly pid?: number
  /** 启动时按配置 / 端口提示推出来的"预计端口"。 */
  readonly expectedPort?: number
  readonly portHint?: PortHint
  /** ★ 只放**已确认**的端口。 */
  readonly ports: readonly RunPort[]
  readonly startedAt: number
  readonly readyAt?: number
  readonly readyVia?: ReadyVia
  readonly endedAt?: number
  readonly exitCode?: number | null
  readonly signal?: string | null
  /** 失败原因（spawn 失败 / 非零退出 / 被信号杀）。 */
  readonly failure?: string
  /**
   * 排队位置（1 起）。只有 `status === 'queued'` 时有值。
   *
   * 位置是**动态**的：前面有人起来之后它会变小。
   */
  readonly queuePosition?: number
  /**
   * 还在等哪些中间件就绪（它们的 label）。
   *
   * 非空说明这条 run 已经排到队首、但 `dependsOn` 的中间件还没通端口。
   */
  readonly waitingFor?: readonly string[]
  /**
   * 一句给人看的说明。
   *
   * 目前只有一种：等中间件等到超时了（"等 redis 超时，先起了"）。
   * 这不是失败 —— 进程照常跑，只是要告诉用户"别以为依赖一定好了"。
   */
  readonly note?: string
  /**
   * 票 04：实例创建时**已经有**的日志文本（目前只有「启动前编译」这一种）。
   *
   * 它不是子进程输出：编译在起进程之前就跑完了，文本由语言插件算好交回来，
   * 宿主在造实例时把它种进日志环形缓冲的开头 —— 所以控制台第一屏就是
   * `Before launch: <mvn … compile>` 加编译输出尾部，之后才是应用自己的日志。
   *
   * 没有编译步骤时**没有这个字段**（不是空串）：干净日志保持干净。
   * ⚠️ 加这个字段时 `store.ts` 的 `runSchema` 必须同步加，否则落盘后再读回来就没了。
   */
  readonly initialLog?: string
  /** 日志累计字节数（含已经滚出内存窗口的部分）。 */
  readonly logBytes: number
  /** 内存窗口是否已经丢过数据。 */
  readonly logLossy: boolean
  /** 溢出时的完整日志落盘路径。 */
  readonly logSpillPath?: string
  /**
   * 热更新（Dev Mode）的额外状态（票 05：热更新是**运行态能力**，不再是启动模式）。
   *
   * ★ **存不存在**就是“这条 run 开着 / 开过热更新吗”的判据：重跑时据此决定要不要
   * 恢复热更新（见客户端 `rerunModeOf`），旧记录迁移也靠它保留热更新历史。
   *
   * ⚠️ 不能反过来用它判断“是不是调试”：调试启动经过 dev loop，也会带这个字段
   * （调试看 `mode`）。普通 run 完全没有这个字段 —— 面板据此决定要不要画
   * 「热更新」那一块，而不是靠 label 猜。
   */
  readonly dev?: DevState
  /**
   * v3：起它的那条运行配置（`LaunchConfig.id`）。
   *
   * 终端命令 / 旧扫描树（已退役）里直接"运行一次"的 run 没有这个字段 —— 它们不属于任何
   * 配置。⚠️ 加这个字段时 `store.ts` 的 `runSchema` 必须同步加，否则落盘后
   * 再读回来就没了（那个 schema 是过滤式的）。
   */
  readonly configId?: string
  /**
   * ADR-0006：这条 run 是哪个入口起的。
   *
   * 旧记录没有（升级前落的盘）→ UI 按 `unknown` 显示，不做迁移。
   * ⚠️ 加这个字段时 `store.ts` 的 `runSchema` 必须同步加，否则落盘后再读回来就没了。
   */
  readonly origin?: RunOrigin
}

/** 一段日志增量。 */
export interface RunLogChunk {
  readonly id: string
  /**
   * 读完之后的**字符游标**；下次把它传回来就能接着读。
   *
   * ⚠️ 它是**每个订阅者各自**的游标，不是全局的字节偏移 —— 两个页签同时
   * 看同一条 run 时，各自从自己的位置继续，谁也不会把对方的日志吃掉。
   * （展示用的总字节数在 `RunRecord.logBytes` 里，那是另一回事。）
   */
  readonly cursor: number
  /**
   * 本次读到的文本。
   *
   * ⚠️ `lossy` 为 true 时它是**整个保留窗口**（不是增量），客户端必须
   * **替换**缓冲而不是追加 —— 那说明订阅者落后太多、中间那段已经滚掉了。
   */
  readonly text: string
  readonly lossy: boolean
  /** 内存窗口丢过数据时的完整日志落盘路径。 */
  readonly spillPath?: string
}

/** `runs/watch` 流的一帧：全量 run 列表 + 这一轮的日志增量。 */
export interface RunsFrame {
  readonly runs: readonly RunRecord[]
  readonly logs: readonly RunLogChunk[]
}

/**
 * 启动一个 run 的请求。
 *
 * 阶段 5 起，批量启动走 `runs/startBatch`，这个形状被复用。
 */
export interface StartRunRequest {
  /** 候选的联合键（`kind:module:entryPoint`），用来在日志里对上号。 */
  readonly key?: string
  readonly label: string
  readonly kind: LaunchKind
  readonly module: string
  readonly entryPoint?: string
  /**
   * 落盘启动模式（票 05）。
   *
   * 缺省 = `run`（由 `RunInstance` 兜底）；`dev` **不是**合法值 —— 热更新一律用
   * 请求里的 `dev` 状态表达。请求侧的三种模式见 {@link LaunchRequestMode}。
   */
  readonly mode?: RunMode
  readonly argv: readonly string[]
  readonly cwd: string
  /** 用户在底部终端里敲的原文（见 `RunRecord.command`）。 */
  readonly command?: string
  /** 用户在底部终端里敲出来的命令（见 `RunRecord.terminal`）。 */
  readonly terminal?: boolean
  readonly expectedPort?: number
  readonly portHint?: PortHint
  /**
   * 要等哪些中间件就绪（它们的 label）。
   *
   * ★ §7.3 的关键洞察：**微服务之间不设依赖**。注册中心（Nacos/Eureka）
   * 已经把它们解耦了，谁先起都能成功。只有**前置中间件**（Nacos/MySQL/Redis）
   * 需要等 —— 没有它，服务起来也会立刻报错退出。
   *
   * 空数组或省略 = 不用等。
   */
  readonly dependsOn?: readonly string[]
  /**
   * 直接执行 argv，不再套 `/bin/sh` 的 pid 探测壳。
   *
   * ★ 只有开发模式用：它要的是 `java @args.txt`，Windows 上没有 `/bin/sh`，
   * 而且 argv 已经是一条完整的命令行。普通 run 保持 `false`（默认），
   * 这样端口反查需要的进程组 pid 还在。
   */
  readonly raw?: boolean
  /** 追加到子进程环境变量（开发模式用来传 JAVA_HOME / 自定义变量）。 */
  readonly env?: Readonly<Record<string, string>>
  /** 开发模式的初始状态；普通 run 不传。 */
  readonly dev?: DevState
  /**
   * 票 04：**启动前编译**的日志块（见 `RunRecord.initialLog`）。
   *
   * 由语言插件（Java 的 dev loop）算好交回来，宿主只负责种进实例日志 ——
   * 不在这里拼文案、也不把编译改造成一次 run（那会让每次启动多一条列表记录）。
   * 没有编译步骤的启动不传。
   */
  readonly initialLog?: string
  /**
   * v3：这条 run 是按哪条**运行配置**起的。
   *
   * ★ 「运行」工具窗要把实例挂在配置下面（IDEA 的 Services 就是这个结构），
   * 靠 label 猜关联是不可靠的（用户可以重命名配置）。终端命令 / 旧面板启动的
   * run 没有这个字段。
   */
  readonly configId?: string
  /**
   * ADR-0006：这次启动是哪个入口发起的（gutter / 运行页 / 服务窗口 / Maven / AI）。
   *
   * 票 05 起来源**只来自调用方**：跨 bundle 的 `RunsService.start()` 原样转发
   * `view.ts` 的 {@link startOriginOf}（显式 → 原样，没给 → `unknown`），
   * **不再**按 `kind`/`key` 猜 Maven。Maven 控制器在请求里显式带
   * `{ source: 'maven', label }`；`launchRun` 端点缺省仍是 `run-config`。
   */
  readonly origin?: RunOrigin
}

/** `runs/start` 的返回体。 */
export interface StartRunResult {
  readonly ok: boolean
  /** 失败时的原因；成功时为 undefined。 */
  readonly reason?: string
  /**
   * 失败是因为工具链不够用时的结构化原因（票 01）。
   *
   * 客户端按 `code` + `expected` / `found` 拼本地化文案并给「打开环境设置」入口；
   * `reason` 只留给日志与 AI 读。其它失败（编译、端口占用）没有这个字段。
   */
  readonly issue?: ToolchainIssue
  /**
   * 结构化的启动失败事实（run-failure-and-diagnostics 票 02；**加法式**字段）。
   *
   * `launchRun` 的所有失败都会带它（阶段 / 稳定码 / 命令 / 退出码 / 诊断 / 日志尾）；
   * 客户端优先读 `failure`，读不到再退回 `reason` / `issue`（旧宿主兼容）。
   * `issue` 与 `failure.issue` 会同时出现一个版本（旧客户端只认前者）。
   */
  readonly failure?: RunFailure
  readonly run?: RunRecord
  /**
   * 配置开启 `autoHotReload` 时，宿主在普通启动成功后自动 attach 的结果（加法式字段）。
   *
   * 只有普通 Java/Maven 启动且配置要求自动热更新时存在；启动成功与热更新成功
   * 独立判断：这里 `ok:false` 时 run 仍然活着，可手动 `dev_attach` 重试。失败
   * 不会中断启动，也不会产生半截的 `record.dev`。
   */
  readonly hotReload?: DevAttachResult
}

/** `runs/stop` 的返回体。 */
export interface StopRunResult {
  readonly ok: boolean
  readonly reason?: string
  readonly run?: RunRecord
}

// ─────────────────────────── 开发模式（Dev Mode） ───────────────────────────
//
// ★ 票 13b：dev 的 DTO 全部迁到 `dsh-ide-shared/src/dev.ts`（经
// `./domain/contracts.js` re-export）。这里只 re-export，
// 保持 `../contract.js` 这个旧 import 路径对客户端/宿主都不变。
export type {
  DevAttachResult,
  DevCompileState,
  DevDetachResult,
  DevPhase,
  DevPlan,
  DevPlanModule,
  DevReloadKind,
  DevReloadResult,
  DevReloadState,
  DevStartRequest,
  DevState,
  DevStopResult,
  DevStrategy,
  DevWarning,
} from './domain/contracts.js'

/** 一个源码断点（路径相对工作区根）。 */
export interface DebugBreakpoint {
  readonly path: string
  readonly line: number
  /** 条件断点表达式（省略 = 普通断点）。 */
  readonly condition?: string
  /**
   * 命中次数条件（省略 = 每次命中都算）。例如 `>= 3`、`== 5`、`% 2`；裸整数
   * `3` 等价 `>= 3`。DAP 原样交给适配器的 `hitCondition`，JDI 在命中断点时计数。
   */
  readonly hitCondition?: string
  /** 日志断点消息模板（省略 = 不输出日志、按普通 / 条件断点处理）。 */
  readonly logMessage?: string
  /**
   * 目标侧的位置标识（对界面不透明）。
   *
   * JDI 放全限定类名，DAP 放 source reference —— 核心不认识它的内容，只把它
   * 原样交还给后端取消断点。宿主记录断点时没有这个值；后端安装成功（或拒绝时
   * 已能定位）后由 `DebugSession` 回填（ADR-0033 第 5 条）。
   */
  readonly target?: string
  /**
   * 后端**回报**这条断点生效了吗（DAP 的 `verified` / JDI 的安装成功）。
   *
   * `false` = 记录在案但后端拒绝了它（最常见：这一行没有可执行代码 / 源码比
   * 目标构建新，行号已经漂了）。这种断点永远不会命中，界面必须说出来
   * —— 只显示一个红点然后一片安静，是最难查的一类问题。
   *
   * `undefined` = 还没尝试过（调试器没连接）。
   */
  readonly applied?: boolean
  /** 后端回报的失败 `message`（装不上 / 被拒绝时的原因）。 */
  readonly error?: string
}

/** 一帧调用栈 / 局部变量 / 线程 / 求值结果 / 调试输出（形状在 shared 的调试端口里）。 */
export type { DebugBreakpointOptions, DebugEvaluation, DebugFrame, DebugOutput, DebugThread, DebugVariable }

/** 调试阶段。 */
export type DebugPhase = 'detached' | 'attaching' | 'running' | 'paused' | 'exited'

/** 调试器快照（客户端整帧替换，不做增量合并）。 */
export interface DebugState {
  readonly phase: DebugPhase
  readonly breakpoints: readonly DebugBreakpoint[]
  readonly frames: readonly DebugFrame[]
  readonly variables: readonly DebugVariable[]
  readonly threads: readonly DebugThread[]
  /** 当前选中的栈帧下标。 */
  readonly frameIndex: number
  /**
   * 调试输出（日志断点 + JDI / DAP 错误消息，按到达顺序）。
   *
   * 可选：旧宿主 / 旧快照没有这个字段。宿主侧只保留最近若干条，整帧替换。
   */
  readonly output?: readonly DebugOutput[]
  /**
   * 断点是否处于**静音**状态（IDEA 的 Mute Breakpoints）。
   *
   * 静音时断点记录仍然在，但 JVM 里一条请求都没有 —— 程序不会停。
   * 取消静音后按注册表重新装回去。
   */
  readonly muted?: boolean
  /** 暂停位置（工作区相对路径）。 */
  readonly pause?: {
    readonly reason: 'breakpoint' | 'step' | 'pause'
    readonly path?: string
    readonly line?: number
  }
  /** 失败 / 提示。 */
  readonly message?: string
}

/** 调试事件流的一帧。 */
export interface DebugFrameEvent {
  readonly state: DebugState
}
