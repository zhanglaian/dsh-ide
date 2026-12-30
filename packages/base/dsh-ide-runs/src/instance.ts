/**
 * 一个 run 的实例：状态机 + 日志尾巴 + 端口反查 + 停止。
 *
 * 生命周期（§6.5）：
 * ```
 * queued --轮到它了--> starting --就绪（端口 OR 日志）--> running --退出--> stopped / failed
 *                        |                                 |
 *                        +--spawn 失败--> failed            +--stop()--> stopping --> stopped
 * ```
 *
 * `queued` 是阶段 5 加的：批量启动时进程**还没 spawn**，只是排着队。
 * 造实例的时候是 `starting`，`markQueued()` 会把它压回 `queued`。
 *
 * **日志读取的关键语义**（§6.2 验证 2 实测）：
 * `readFrom(offset).text` 在 `lossy: false` 时是**增量**，在 `lossy: true` 时
 * 是**整个保留窗口**。所以消费端不能无脑追加 —— 见 `drainLog()`。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import { OutputBannerFilter, utf8OutputEnv } from '@zhangzhian/dsh-ide-shared/encoding'
import type { LaunchKind, PortHint } from './detect/types.js'
import type { DevState, ReadyVia, RunLogChunk, RunMode, RunOrigin, RunPort, RunRecord, RunStatus } from './contract.js'
import { isSettled, isStopped } from './orchestrator.js'
import { probeGroupPorts } from './probe/port.js'
import { probeTcp } from './probe/tcp.js'
import { processAlive, terminateProcess } from './recovery.js'
import { mergeFacts, readLogFacts, type LogFacts } from './probe/log.js'

/** 启动窗口内的端口轮询间隔（D6）。 */
const PORT_POLL_FAST_MS = 500
/** 启动窗口过后的端口轮询间隔（D6：2–3 秒，取中间值）。 */
const PORT_POLL_SLOW_MS = 2500
/** 实例启动后保持快轮询的窗口（D6）。 */
const PORT_POLL_FAST_WINDOW_MS = 60_000

/**
 * 下一次端口轮询的间隔（D6）：启动后前 60 秒 500ms，之后 2.5 秒。
 *
 * 纯函数、`now` 可注入，单测不需要等真实时间。
 * @param startedAt - 实例的启动时间（epoch ms）。
 * @param now - 当前时间（epoch ms）。
 * @returns 下一次反查前的等待毫秒数。
 */
export function nextPortPollMs(startedAt: number, now: number): number {
  return now - startedAt < PORT_POLL_FAST_WINDOW_MS ? PORT_POLL_FAST_MS : PORT_POLL_SLOW_MS
}

/** 日志轮询间隔 —— 比端口快，用户盯着的是它。 */
const LOG_POLL_MS = 200
/**
 * 「活着就算就绪」的宽限：spawn 成功之后这么久还没退出，就认为它跑起来了。
 *
 * 为什么需要这一条：就绪判定原本只有两个信号 —— 端口确认、或者日志里出现
 * Spring Boot 的 `Started …` / Vite 的 `ready in …`。**常驻的构建/监听进程
 * 两个都没有**：`tsdown --watch`、`tsc --watch`、`npm run watch` 既不开端口，
 * 也不打任何"started"标记。它们会永远停在「启动中」，而「运行中」那一段
 * 一显示就露馅：用户看着一个明明在哗哗输出的进程写着"启动中"。
 *
 * 宽限 2.5 秒是为了**让端口优先**：真开端口的服务通常在这之前就被 `pollPorts`
 * 确认了，那时 `readyVia` 是 `'port'`（更有信息量）；只有一直没端口的才落到
 * `'alive'`。
 */
const READY_ALIVE_MS = 2500
/** 停止时的 SIGTERM→SIGKILL 宽限期。**必填**，没有默认值。 */
export const DEFAULT_GRACE_MS = 10_000

/**
 * 宿主侧给每个订阅者保留的日志回看窗口（字符）。
 *
 * 为什么要留窗口而不是"读完就扔"：日志是**多个订阅者共享**的（两个页签、
 * 一次重连），谁都可能落后。读走就删的话，第二个订阅者只能拿到半截日志。
 */
const RING_CHARS = 64 * 1024

/** 造 run 实例的参数。 */
export interface RunInstanceOptions {
  readonly label: string
  readonly kind: LaunchKind
  readonly module: string
  readonly entryPoint?: string
  /** 用户 / 运行配置给出的命令（**不含**我们的 pid 探测壳）。 */
  readonly argv: readonly string[]
  /** 用户在终端里敲的原文（终端命令才有）。 */
  readonly command?: string
  /** 是不是终端里敲的命令。 */
  readonly terminal?: boolean
  /** 绝对路径。 */
  readonly cwd: string
  readonly expectedPort?: number
  readonly portHint?: PortHint
  /** stdout/stderr 各自的内存窗口字节数。 */
  readonly logMaxBytes: number
  /** 完整日志落盘的字节上限；0 表示不落盘。 */
  readonly logSpillBytes: number
  /** SIGTERM→SIGKILL 的宽限。 */
  readonly graceMs: number
  /**
   * argv 已经是一条完整命令（`java @args.txt`），不要按普通命令再加工。
   *
   * 影响只在 Windows：那里 raw 不套 `cmd.exe`（沿用原样 spawn 的语义），但仍
   * 经过 `node -e` 的 pid 小壳；POSIX 上 raw 仍然经过 pid 探测壳（端口反查需要
   * 组长 pid），`exec "$@"` 保证 argv 不被 shell 重新解释。
   */
  readonly raw?: boolean
  /** 追加到子进程环境变量。 */
  readonly env?: Readonly<Record<string, string>>
  /** v3：这条 run 是按哪条运行配置起的。 */
  readonly configId?: string
  /** ADR-0006：这条 run 是哪个入口起的（缺省 = 旧记录/未知）。 */
  readonly origin?: RunOrigin
  /**
   * 票 05：落盘启动模式（只有 `run` / `debug`）。
   *
   * 缺省 = `run`。热更新不参与推断 —— 它由 `dev` 字段的存在表达；调试必须显式
   * 传 `'debug'`（调试启动也带 `DevState`，光看 dev 分不出来）。
   */
  readonly mode?: RunMode
  /** 开发模式初始状态。 */
  readonly dev?: DevState
  /**
   * 票 04：实例创建时**已经有**的日志文本（启动前编译块）。
   *
   * 语义是「进程还没输出任何东西之前，这段文本已经在日志里了」：构造时种进
   * 环形缓冲、并写进记录（`store.ts` 里有它，刷新/宿主重启后还在）。
   * 空串与省略等价 —— 没有编译步骤的启动**不能**出现空块。
   */
  readonly initialLog?: string
  /**
   * 宿主重启后的**接管**（票 09 收口）：直接复用盘上的一条 run 记录，
   * 不 spawn、不包装 argv。
   *
   * 只有会话重建判定（`recovery.ts`）确认这条 run 的进程还活着时才会传：
   * 记录整体接管为「运行中」，之后补发 dev 状态 / 停止都按既有路径走。普通
   * 启动永远不传。
   */
  readonly adopted?: RunRecord
}

/**
 * 组长 pid 的探测行。
 *
 * 它是**我们自己**插进去的（见 `wrapArgv`），不是被测程序打印的 ——
 * 所以拿到 pid 之后要从日志里摘掉，否则用户会在 Spring Boot 的输出最上面
 * 看到一行莫名其妙的 `DSH_DEVTOOLS_PID=35776`。
 */
const PID_LINE = /^DSH_DEVTOOLS_PID=(\d+)\s*$/m

/** 只匹配**开头**的那一行（摘除用）。 */
const PID_LINE_HEAD = /^DSH_DEVTOOLS_PID=\d+\r?\n/

/**
 * Windows 的 pid 小壳（`node -e` 执行）。
 *
 * Windows 没有 POSIX 进程组，`SubprocessHandle` 也没有 pid；用一层 Node 小壳把
 * 真实命令包起来：`spawn` 之后把**子进程 pid** 打到 stdout（`DSH_DEVTOOLS_PID=`，
 * 与 POSIX 壳同一行格式，实例会解析并从日志里摘掉），stdio 用 `inherit` 直通，
 * 退出码原样返回。
 *
 * 只借一层 Node，不经过 shell 重新拼命令 —— 命令的 argv 形状在
 * {@link spawnArgvOf} 里已经决定好了（raw 不套 cmd，普通命令已按 cmd 规则包好）。
 *
 * ⚠️ pid 行必须在子进程输出之前：用 `writeSync(1, ...)` 同步写 fd，不会因为
 * stdout 是管道而被缓冲到子进程输出之后。
 *
 * @internal 导出给单测钉住脚本内容与真实执行行为。
 */
export const WINDOWS_PID_SHELL = `const { spawn } = require('node:child_process');
const { writeSync } = require('node:fs');
const argv = process.argv.slice(1);
if (argv.length === 0) process.exit(2);
const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', windowsHide: true });
if (child.pid !== undefined) writeSync(1, 'DSH_DEVTOOLS_PID=' + child.pid + '\\n');
child.on('error', (error) => {
  writeSync(2, String((error && error.message) || error) + '\\n');
  process.exit(1);
});
child.on('exit', (code, signal) => process.exit(code === null ? (signal ? 1 : 0) : code));
`

/**
 * 把用户的 argv 包一层，好从 stdout 里拿到**组长 pid**。
 *
 * 为什么要这么绕：`SubprocessHandle` 没有 `pid` 字段，而端口反查需要
 * 进程组 id。provider 会给每个 spawn 建一个新进程组、组长就是直接子进程，
 * 所以 `echo $$` 出来的就是 pgid。
 *
 * `exec "$@"` 让真实命令**替换掉**这层 sh，pid 不变、也不多留一个进程。
 * @param argv - 真实命令。
 * @returns 包装后的 argv。
 */
export function wrapArgv(argv: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  // Windows 没有 /bin/sh：普通 run 也要能启动。`mvn` / `npm` 是 .cmd 或无扩展名，
  // Node 的 CreateProcess 直接跑不了，统一经 cmd.exe（与 shared 的
  // `windowsCommandArgv` 同一份逻辑，Maven 工具窗也用它）；pid 由外层的
  // `node -e` 小壳拿（见 `spawnArgvOf`），这里只负责命令本身能不能跑起来。
  if (platform === 'win32') return windowsCommandArgv(argv, platform)
  return ['/bin/sh', '-c', 'echo "DSH_DEVTOOLS_PID=$$"; exec "$@"', 'dsh-ide', ...argv]
}

/**
 * 最终交给 `ctx.subprocess.spawn` 的 argv（**纯决策**，可按平台单测）。
 *
 * 契约：
 * - POSIX：所有启动方式都套 pid 探测壳 —— 包括 raw 的 `java @argfile`。
 *   `exec "$@"` 把 argv **逐项**交给真实命令，`@argfile` 与带空格的参数都不经
 *   shell 重新拼接；`exec` 之后进程 pid 不变，壳里的 `$$` 就是组长 pid。
 * - Windows：没有 POSIX 进程组，统一套一层 `node -e` pid 小壳（见
 *   {@link WINDOWS_PID_SHELL}），从子进程 pid 拿观察范围。raw 的真实命令不套
 *   cmd.exe（沿用原样 spawn 的语义）；普通启动仍按 `.cmd` / PATHEXT 交给
 *   cmd.exe（沿用 {@link wrapArgv} 的规则），再整体交给小壳。
 * @param options - 运行选项（只看 `argv` / `raw`）。
 * @param platform - 平台（缺省当前宿主）。
 * @returns 最终 spawn 的 argv。
 */
export function spawnArgvOf(
  options: Pick<RunInstanceOptions, 'argv' | 'raw'>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32') {
    const command = options.raw === true ? [...options.argv] : wrapArgv(options.argv, platform)
    return [process.execPath, '-e', WINDOWS_PID_SHELL, ...command]
  }
  // POSIX 上 raw 与非 raw 没有区别：端口反查要的是组长 pid，只有壳里的 `echo $$`
  // 给得出；raw 的 argv 原样交给 `exec "$@"`，不会被 shell 解释。
  return wrapArgv(options.argv, platform)
}

/**
 * 这些 shell 的 `-l -c` 语义一致，可以放心拿来做终端。
 *
 * ⚠️ 白名单而不是直接用 `$SHELL`：fish / nu 这类 shell 的 `-c` 不是 POSIX
 * 语义 —— `export A=1`、`VAR=x cmd`、`2>&1` 全都不一样。用户敲的命令是
 * POSIX 风格（照着教程敲的），拿 fish 去执行只会得到一堆语法错误。
 */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'ksh', 'dash'])

/**
 * 终端里执行用户命令用哪个 shell。
 *
 * 用**登录 shell**（`-l`）是为了把用户 profile 里的 PATH 捞回来：dsh 从
 * 桌面图标启动时 PATH 可能只有 `/usr/bin:/bin`，那样 `pnpm`、`mvn`、`java`
 * 全都找不到 —— 而用户 profile 里明明写着。VSCode 的集成终端也是这个行为
 * （它默认就是登录 shell）。
 *
 * ⚠️ 代价是 profile 里的 `echo`（nvm 提示、conda init 之类）会出现在终端
 * 输出最上面。这是可接受的：宁可多两行噪音，也不要"命令找不到"。
 * @param env - 环境变量（测试用，默认 `process.env`）。
 * @returns shell 的绝对路径。
 */
export function loginShell(env: NodeJS.ProcessEnv = process.env): string {
  const shell = env.SHELL
  if (shell !== undefined && POSIX_SHELLS.has(shell.replace(/.*\//, ''))) return shell
  return '/bin/sh'
}

/**
 * 这个平台能接受的命令行/环境块字符预算。
 *
 * Windows `CreateProcess` 的上限是 32767，留一点余量给 cmd 包装与转义；
 * POSIX 的 ARG_MAX 通常是 1MB 以上，按 900k 算。超限时不应该让用户看到
 * 裸 `ENAMETOOLONG`：普通运行的 classpath 已经走 `@argfile`，剩下的只能是
 * 用户参数/环境变量太长，要给出可操作的提示。
 * @param platform - 平台。
 * @returns 字符预算。
 */
export function launchSizeBudget(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? 30_000 : 900_000
}

/** 启动前体积检查结果。 */
export type LaunchSizeCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/**
 * 启动前检查 argv / 环境块是否超过平台上限。
 *
 * @param argv - 最终要 spawn 的 argv（已包含 shell 包装）。
 * @param env - 要传给子进程的环境变量（可省略）。
 * @param platform - 平台（测试可注入）。
 * @returns 通过或可读的拒绝原因。
 */
export function checkLaunchSize(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform = process.platform,
): LaunchSizeCheck {
  const budget = launchSizeBudget(platform)
  const argvLength = argv.reduce((sum, arg) => sum + arg.length + 1, 0)
  if (argvLength > budget) {
    return {
      ok: false,
      reason:
        `The launch command is too long for this platform (${String(argvLength)} characters, limit about ${String(budget)}). ` +
        'The classpath is already passed through an @argfile; shorten the JVM/program arguments and retry.',
    }
  }
  if (env !== undefined) {
    let envLength = 0
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) envLength += key.length + value.length + 2
    }
    if (envLength > budget) {
      return {
        ok: false,
        reason:
          `The environment block is too long for this platform (${String(envLength)} characters, limit about ${String(budget)}). ` +
          'Remove some environment variables from this run configuration and retry.',
      }
    }
  }
  return { ok: true }
}

/**
 * 把盘上的记录变成「接管中」的初始记录（票 09 收口）。
 *
 * 只改**状态相关**的字段：进程还活着 → `running`；上一轮宿主留下的 `endedAt` /
 * `exitCode` / `signal` / `failure` 必须整个摘掉（留着会让卡片显示「已停止 / 失败」
 * 却同时是活的）。`dev` 原样保留 —— 保留它正是「允许重新 attach」的前提。
 *
 * @param past - 从盘上读回的 run 记录。
 * @returns 接管用的记录。
 */
function adoptedRecordOf(past: RunRecord): RunRecord {
  const {
    endedAt: _endedAt,
    exitCode: _exitCode,
    signal: _signal,
    failure: _failure,
    ...rest
  } = past
  return { ...rest, status: 'running' }
}

/** 接管进程的存活轮询间隔（进程退出后卡片要跟着落定）。 */
const ADOPTED_POLL_MS = 2000

/**
 * 一条 run。
 *
 * 它自己不认识 cordis 之外的东西：`Context` 只用来 spawn 和 `lsof`。
 */
export class RunInstance {
  /** 当前状态。**每次变更都整体替换**（`this.record = {...this.record, x}`），
   *  这样客户端按引用比较就能知道"变了没有"。 */
  record: RunRecord
  private readonly options: RunInstanceOptions
  private handle: SubprocessHandle | undefined
  private facts: LogFacts = { started: false, registered: false }
  private logOffset = 0
  private readonly listeners = new Set<() => void>()
  private portTimer: ReturnType<typeof setTimeout> | undefined
  /** 实际 spawn 时间：端口轮询快窗口从这一刻算（排队时间不算，D6）。 */
  private portPollStartedAt: number | undefined
  private logTimer: ReturnType<typeof setInterval> | undefined
  /** 一次性：spawn 之后 `READY_ALIVE_MS` 到点就把它判成"跑起来了"。 */
  private readyTimer: ReturnType<typeof setTimeout> | undefined
  /** 已经通知过"有变化"；避免同一轮重复通知。 */
  private dirty = false
  /** 接管的孤儿进程 pid（普通实例是 undefined）。 */
  private adoptedPid: number | undefined
  /** 接管进程的存活轮询（普通实例没有）。 */
  private adoptedTimer: ReturnType<typeof setInterval> | undefined
  /**
   * 这条 JVM 实例的调试/JDWP 端口（当前 + 曾用过的）。
   *
   * 这些端口是 IDE 的调试通道，**不是应用服务端口**：不能出现在
   * `record.ports` / `run_ports` / 端口注册表里。尤其是端口注册表的存活复验
   * 会用裸 TCP connect 探活，JDWP 会把每次无握手连接记成一条
   * `Debugger failed to attach: handshake failed - connection prematurely closed`
   * 打到目标控制台。热更新 detach 后 JDWP 监听仍可能存在，所以这里保留历史
   * 端口集合，不随 `clearDev()` 清空。
   */
  private readonly debugPorts = new Set<number>()

  /**
   * @param id - 记录 id。
   * @param options - 启动参数。
   */
  constructor(id: string, options: RunInstanceOptions) {
    this.options = options
    /*
     * 票 09 收口：**接管**一条宿主重启前留下的、进程仍在跑的 run。
     *
     * 它不是一次启动：不 spawn、不套 pid 壳、不重放「启动前编译」日志（那些日志
     * 在盘上只留了长度没有文本）。记录直接沿用盘上的字段，只把状态拉回
     * `running`，并起一个轻量的存活轮询 —— 进程之后退出时卡片也要落定，而不是
     * 永远显示「运行中」。
     */
    if (options.adopted !== undefined) {
      this.record = adoptedRecordOf(options.adopted)
      this.seedDebugPorts(this.record.dev)
      this.dropDebugPorts()
      this.adoptedPid = this.record.pid
      this.watchAdoptedLiveness()
      return
    }
    /*
     * ★ 票 04：启动前编译块是这条实例日志的**开头**。
     *
     * 编译（`mvn compile`）是起进程之前的裸子进程，不是运行实例 —— 它的输出
     * 本来谁都看不到。这里把语言插件交回来的文本种进环形缓冲：`totalChars`
     * 一起加，订阅者从 cursor 0 读就能拿到（客户端第一屏），之后子进程的输出
     * 自然接在后面。没有编译块时（undefined / 空串）**一个字节都不种**。
     */
    const initialLog = options.initialLog === undefined || options.initialLog === '' ? undefined : options.initialLog
    if (initialLog !== undefined) {
      this.totalChars = initialLog.length
      // 和 drainLog 一样守住环形窗口上限：超长文本只留尾部（正常不会到 64KB，
      // 语言插件那边已经有 4KB 的界）。
      this.ring = initialLog.length > RING_CHARS ? initialLog.slice(initialLog.length - RING_CHARS) : initialLog
    }
    this.record = {
      id,
      label: options.label,
      kind: options.kind,
      // 票 05：落盘模式只有 run|debug；热更新由下面的 dev 字段表达，不参与推断。
      mode: options.mode ?? 'run',
      module: options.module,
      ...(options.entryPoint === undefined ? {} : { entryPoint: options.entryPoint }),
      argv: options.argv,
      ...(options.command === undefined ? {} : { command: options.command }),
      ...(options.terminal === undefined ? {} : { terminal: options.terminal }),
      ...(options.configId === undefined ? {} : { configId: options.configId }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      cwd: options.cwd,
      status: 'starting',
      ...(options.expectedPort === undefined ? {} : { expectedPort: options.expectedPort }),
      ...(options.portHint === undefined ? {} : { portHint: options.portHint }),
      ...(options.dev === undefined ? {} : { dev: options.dev }),
      ...(initialLog === undefined ? {} : { initialLog }),
      ports: [],
      startedAt: Date.now(),
      // 票 04：初始化日志已经占了缓冲开通的字节数，不能从 0 起算（否则控制台的
      // 「收到 N 字节」会一直偏小）。
      logBytes: initialLog?.length ?? 0,
      logLossy: initialLog !== undefined && initialLog.length > RING_CHARS,
    }
    this.seedDebugPorts(this.record.dev)
    this.dropDebugPorts()
  }

  /**
   * 记下 dev 快照里的 JDWP/debug 端口（若有）。只在内存里记；端口轮询和
   * `patchDev` 都用它把调试通道挡在“应用端口”之外。
   * @param dev - dev 快照（可能来自构造参数 / adopt / patchDev）。
   */
  private seedDebugPorts(dev: DevState | undefined): void {
    const endpoint = dev?.debugEndpoint
    if (endpoint?.transport !== 'tcp') return
    if (typeof endpoint.port !== 'number' || !Number.isInteger(endpoint.port) || endpoint.port <= 0) return
    this.debugPorts.add(endpoint.port)
  }

  /**
   * 从 `record.ports` 剔除已登记的调试端口。
   * @returns 真的剔除了端口时为 true（调用方决定要不要 touch）。
   */
  private dropDebugPorts(): boolean {
    if (this.debugPorts.size === 0 || !this.record.ports.some((port) => this.debugPorts.has(port.port))) return false
    this.record = {
      ...this.record,
      ports: this.record.ports.filter((port) => !this.debugPorts.has(port.port)),
    }
    return true
  }

  /**
   * 补上这条 run 的**落盘启动模式**（票 05：只有 `run` / `debug`）。
   *
   * 为什么和 {@link setOrigin} 同一套路（事后补而不是构造时给）：`via: 'java'`
   * 的启动要经过语言插件的 dev loop，`DevRunRequest` 在 shared 里、没有模式字段，
   * 实例先被造出来，模式只能由 core 在拿到 `launchRun` 的请求模式之后映射补写
   * （`dev` 请求不会写进记录 —— 热更新由 `dev` 状态表达）。
   *
   * @param mode - 落盘启动模式。
   * @returns 真的写入了时为 true（已经是这个模式时 false）。
   */
  setMode(mode: RunMode): boolean {
    if (this.record.mode === mode) return false
    this.record = { ...this.record, mode }
    this.touch()
    return true
  }

  /**
   * 补上这条 run 的来源（ADR-0006）。
   *
   * 为什么是**事后补**而不是构造时给：`via: 'java'` 的普通/调试启动要经过语言
   * 插件的 dev loop（`startPlain` / `start`），`DevStartRequest` 里没有来源字段；
   * 而来源只有启动入口知道。`launchRun` 在拿到实例后调用这里，行为等价于构造时
   * 传入。**先到先得**：已经有了就不覆盖（正常路径不会重复调用）。
   *
   * @param origin - 来源。
   * @returns 真的写入了时为 true（已有来源时 false）。
   */
  setOrigin(origin: RunOrigin): boolean {
    if (this.record.origin !== undefined) return false
    this.record = { ...this.record, origin }
    this.touch()
    return true
  }

  /**
   * 整体替换开发模式状态。
   *
   * ★ 每次传**完整**的 `DevState`（不是 patch 对象）：这样状态机不会出现
   * "上一阶段的 message 忘了清掉"这类脏字段，也方便单测。
   * @param state - 新的开发模式状态。
   */
  patchDev(state: DevState): void {
    this.seedDebugPorts(state)
    this.record = { ...this.record, dev: state }
    this.dropDebugPorts()
    this.touch()
  }

  /**
   * 补上**反查到的 pid**（票 13）：Windows 上 raw `java @argfile` 没有 pid 探测壳
   * （POSIX 自票 01 起一律套壳）。
   *
   * 只补空位：spawn 时靠 `DSH_DEVTOOLS_PID` 探测行拿到的组长 pid 是更可信的
   * 一手事实，反查结果绝不能覆盖它。`touch()` 走和状态变更同一条路 → 落盘 +
   * `runs/live` 推一帧，宿主重启后 recovery 才能拿这个 pid 判活并接管。
   *
   * @param pid - 反查出来的 JVM pid。
   * @returns 真的写入了时为 true（已有 pid / pid 非法时 false）。
   */
  setPid(pid: number): boolean {
    if (this.record.pid !== undefined) return false
    if (!Number.isInteger(pid) || pid <= 0) return false
    this.record = { ...this.record, pid }
    this.touch()
    return true
  }

  /**
   * 摘掉这条 run 上的热更新状态（票 08：**关闭热更新**）。
   *
   * `RunRecord.dev` 的**存在**就是"这条 run 开着热更新"的判据（D5），所以关闭时
   * 必须整个删掉字段，而不是写一个 `phase: 'stopped'` 的状态 —— 后者会让客户端
   * 继续把它当热更新实例（重跑走 dev 链路、服务列表画「热更新」标记）。
   *
   * 与 {@link patchDev} 一样触发 `touch()`：落盘 + `runs/live` 推一帧。
   *
   * @returns 真的删了时为 true（本来就没有 dev 状态时 false）。
   */
  clearDev(): boolean {
    if (this.record.dev === undefined) return false
    const { dev: _dev, ...rest } = this.record
    this.record = rest
    this.touch()
    return true
  }

  /** 订阅"这条 run 有变化"。 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private touch(): void {
    this.dirty = true
    for (const listener of this.listeners) listener()
  }

  /** 当前快照（每次都是新对象，客户端按引用比较）。 */
  snapshot(): RunRecord {
    return { ...this.record, ports: [...this.record.ports] }
  }

  /** 这条 run 还在跑吗。 */
  get live(): boolean {
    return this.record.status === 'starting' || this.record.status === 'running' || this.record.status === 'stopping'
  }

  /**
   * 这条 run 落定了吗（可以让出启动槽位）。
   *
   * `running` 也算 —— 见 `orchestrator.ts` 里对 §7.2 的解释。
   */
  get settled(): boolean {
    return isSettled(this.record.status)
  }

  /**
   * 订阅"落定"（只触发一次）。
   *
   * 已经落定了就同步回调 —— 否则调用方会永远等下去。
   * @param listener - 回调。
   * @returns 取消订阅。
   */
  onSettle(listener: () => void): () => void {
    if (this.settled) {
      listener()
      return () => undefined
    }
    const off = this.onChange(() => {
      if (!this.settled) return
      off()
      listener()
    })
    return off
  }

  /**
   * 订阅"这条 run 真的结束了"（进程退出 / 启动失败 / 被停）。
   *
   * ★ 和 {@link onSettle} **不是**一回事：`settled` 的语义是"让出启动槽位"
   *   （见 `orchestrator.ts` §7.2），所以 **`running` 也算落定**。把 `onSettle`
   *   当成"进程没了"来用，会在应用刚打出第一行日志、状态从 starting 变 running
   *   的那一瞬间触发 —— 真机上就是这么把调试会话（和 JDI 桥）收掉的：桥一死，
   *   JDWP 立刻放跑 `suspend=y` 的目标 VM，用户看到"点跳过，应用自己跑完"。
   *
   * 已经结束的 run 会同步回调一次（否则调用方会永远等下去）。
   * @param listener - 回调。
   * @returns 取消订阅。
   */
  onStopped(listener: () => void): () => void {
    if (isStopped(this.record.status)) {
      listener()
      return () => undefined
    }
    const off = this.onChange(() => {
      if (!isStopped(this.record.status)) return
      off()
      listener()
    })
    return off
  }

  /**
   * 标记成"排队中"。
   *
   * 批量启动时用：实例先造出来（这样面板上立刻能看到它），但不 spawn。
   * @param position - 队列位置（1 起）。
   * @param waitingFor - 还在等哪些中间件。
   */
  markQueued(position: number, waitingFor: readonly string[]): void {
    this.record = {
      ...this.record,
      status: 'queued',
      queuePosition: position,
      ...(waitingFor.length === 0 ? {} : { waitingFor: [...waitingFor] }),
    }
    this.touch()
  }

  /**
   * 更新排队信息（位置会随前面的人发车而变小）。
   * @param position - 队列位置。
   * @param waitingFor - 还在等哪些中间件。
   */
  updateQueue(position: number, waitingFor: readonly string[]): void {
    if (this.record.status !== 'queued') return
    // `exactOptionalPropertyTypes` 下不能把 undefined 赋给可选属性，只能整个摘掉
    const { waitingFor: _drop, ...rest } = this.record
    this.record = {
      ...rest,
      queuePosition: position,
      ...(waitingFor.length === 0 ? {} : { waitingFor: [...waitingFor] }),
    }
  }

  /** 取消一条还在排队的 run（进程从没起过）。 */
  cancelQueued(): void {
    if (this.record.status !== 'queued') return
    const { queuePosition: _p, waitingFor: _w, ...rest } = this.record
    this.record = { ...rest, status: 'stopped', endedAt: Date.now(), exitCode: null, signal: null }
    this.touch()
  }

  /**
   * 挂一句说明（等中间件超时时用）。
   * @param note - 给人看的一句话。
   */
  setNote(note: string): void {
    this.record = { ...this.record, note }
  }

  /**
   * 启动。
   * @param ctx - 带 subprocess 的上下文。
   */
  start(ctx: Context): void {
    // 从队列里发车：把状态推回 starting，并清掉排队信息
    const { queuePosition: _p, waitingFor: _w, ...running } = this.record
    this.record = { ...running, status: 'starting' }
    // ★ 最终 spawn 的 argv 收敛到 `spawnArgvOf`：POSIX 上 raw（开发模式 /
    //   argfile）也要套 pid 探测壳；Windows 上 raw 不套 cmd，但所有启动都经过
    //   `node -e` pid 小壳（拿子进程 pid 给端口归属用）。
    const argv = spawnArgvOf(this.options)
    // ★ 预检：argfile 解决了 classpath，但用户参数/环境块仍可能超过平台上限。
    //   在 spawn 之前拦住，给可读原因，而不是让用户看到裸 `ENAMETOOLONG`。
    const size = checkLaunchSize(argv, this.options.env)
    if (!size.ok) {
      this.fail(size.reason)
      return
    }
    let handle: SubprocessHandle
    const env = spawnEnvOf(this.options)
    try {
      handle = ctx.subprocess.spawn({
        argv,
        cwd: this.options.cwd,
        ...(env === undefined ? {} : { env }),
        stdio: {
          // stdin 关掉：Spring Boot / Vite 都不该等输入，留着反而会挂住
          stdin: 'ignore',
          stdout: {
            maxBytes: this.options.logMaxBytes,
            ...(this.options.logSpillBytes > 0 ? { spill: { maxBytes: this.options.logSpillBytes } } : {}),
          },
          stderr: {
            maxBytes: this.options.logMaxBytes,
            ...(this.options.logSpillBytes > 0 ? { spill: { maxBytes: this.options.logSpillBytes } } : {}),
          },
        },
        graceMs: this.options.graceMs,
      })
    } catch (cause) {
      this.fail(`spawn failed: ${cause instanceof Error ? cause.message : String(cause)}`)
      return
    }
    this.handle = handle

    // ★ 终端命令**没有"就绪"这回事**，spawn 成功就算在跑。
    //
    // 不这么做的话，`node -e 'setInterval(...)'` 会永远停在「启动中」——
    // 就绪判定找的是 Spring Boot 的 "Started … in 3.2 seconds" 或 Vite 的
    // "ready in 300 ms"，一条普通命令永远匹配不上。用户看着一个明明在
    // 哗哗输出日志的进程写着"启动中"，只会以为哪里卡住了。
    if (this.record.terminal === true) {
      this.record = { ...this.record, status: 'running', readyAt: Date.now(), readyVia: 'log' }
    }

    this.logTimer = setInterval(() => this.drainLog(), LOG_POLL_MS)
    this.portPollStartedAt = Date.now()
    this.schedulePortPoll(ctx)
    // ★ 第三个就绪信号：活着本身（见 `READY_ALIVE_MS` 的注释）。
    this.readyTimer = setTimeout(() => this.checkReady('alive'), READY_ALIVE_MS)
    // 立刻读一次，别等第一个 interval
    this.drainLog()

    void handle.done.then(
      (outcome) => this.onExit(outcome.exitCode, outcome.signal),
      (cause: unknown) => this.fail(`the process failed to start: ${cause instanceof Error ? cause.message : String(cause)}`),
    )
  }

  /** 读一次日志增量并更新事实。 */
  private drainLog(): void {
    const stdout = this.handle?.collected.stdout
    const stderr = this.handle?.collected.stderr
    if (stdout === undefined && stderr === undefined) return

    let changed = false
    for (const reader of [stdout, stderr]) {
      if (reader === undefined) continue
      const read = reader.readFrom(this.offsets.get(reader) ?? 0)
      this.offsets.set(reader, read.nextOffset)
      if (read.text === '') continue
      changed = true
      const display = this.stripPidLine(read.text)
      if (display === '') continue
      /*
       * 摘掉 JVM 因 `JAVA_TOOL_OPTIONS` 打印的 "Picked up …" 提示行（ADR-0016）。
       *
       * 它**不是**乱码，是注入编码参数带来的副作用；留着会让每条 Maven 日志的
       * 开头多一行噪音，用户会以为又出问题了。过滤器有状态：chunk 边界切在
       * 行中间时先攒着，补齐后再整行摘掉。
       */
      const clean = this.bannerFilter.push(display)
      if (clean === '') continue
      this.ring += clean
      this.totalChars += clean.length
      if (this.ring.length > RING_CHARS) this.ring = this.ring.slice(this.ring.length - RING_CHARS)
      this.record = {
        ...this.record,
        logBytes: read.nextOffset,
        // ★ 这个标志说的是"宿主侧窗口丢过数据"，和某个订阅者落没落后无关
        logLossy: this.record.logLossy || read.lossy || this.totalChars > this.ring.length,
      }
      if (read.spillPath !== undefined && this.record.logSpillPath === undefined) {
        this.record = { ...this.record, logSpillPath: read.spillPath }
      }
      const facts = readLogFacts(clean)
      this.facts = mergeFacts(this.facts, facts)
    }

    // 组长 pid 只在第一段输出里
    if (this.record.pid === undefined) {
      const head = stdout?.readFrom(0).text ?? ''
      const match = PID_LINE.exec(head)
      if (match !== null) {
        const pid = Number(match[1])
        if (Number.isInteger(pid) && pid > 0) this.record = { ...this.record, pid }
      }
    }

    const logPort = this.facts.port
    if (
      logPort !== undefined &&
      !this.debugPorts.has(logPort) &&
      !this.record.ports.some((existing) => existing.port === logPort)
    ) {
      this.record = {
        ...this.record,
        ports: [
          ...this.record.ports,
          { port: logPort, url: `http://127.0.0.1:${String(logPort)}`, source: 'log' as const },
        ].sort((a, b) => a.port - b.port),
      }
      changed = true
    }

    this.checkReady('log')
    if (changed) this.touch()
  }

  /** 每个 reader 的读游标（stdout / stderr 各一个）。 */
  private readonly offsets = new Map<object, number>()
  /**
   * 日志的环形窗口。
   *
   * 存文本 + 一个"总共产出过多少字符"的计数。订阅者拿自己的游标来读，
   * **读不走数据** —— 这是它和"队列"的关键区别。
   */
  private ring = ''
  private totalChars = 0
  /**
   * 摘 "Picked up JAVA_TOOL_OPTIONS" 提示行的有状态过滤器（ADR-0016）。
   *
   * 有状态是必须的：管道 chunk 可能把一行切成两半，无状态正则会在半个行上失效、
   * 把前半截漏给用户。
   */
  private readonly bannerFilter = new OutputBannerFilter()
  /**
   * 已经摘掉 pid 探测行了吗。
   *
   * 没摘之前**不往下发**：那一行可能被 chunk 边界切成两半，先发出去
   * 用户就会看到一个半截的 `DSH_DEVTOOLS_PI`。所以等见到换行再发。
   */
  private pidLineDone = false
  /** 等换行的暂存（只在 `pidLineDone` 为 false 时有内容）。 */
  private pidHold = ''

  /**
   * 从一个游标处读日志。
   *
   * 语义对齐 `SubprocessCollect.readFrom`：
   * - 游标还在窗口内 → 返回**增量**
   * - 游标已经滚出窗口 → `lossy: true`，返回**整个窗口**（客户端要替换而不是追加）
   * @param cursor - 订阅者上次读到的位置；首次传 0。
   * @returns 这一段的文本与新的游标。
   */
  readLogs(cursor: number): RunLogChunk {
    const start = this.totalChars - this.ring.length
    const lossy = cursor < start
    const from = lossy ? start : cursor
    return {
      id: this.record.id,
      cursor: this.totalChars,
      text: lossy ? this.ring : this.ring.slice(from - start),
      lossy,
      ...(this.record.logSpillPath === undefined ? {} : { spillPath: this.record.logSpillPath }),
    }
  }

  /**
   * 摘掉开头那行 `DSH_DEVTOOLS_PID=<n>`（我们自己的插桩）。
   * @param text - 刚从 reader 读到的文本。
   * @returns 该展示给用户的文本（可能为空）。
   */
  private stripPidLine(text: string): string {
    if (this.pidLineDone) return text
    this.pidHold += text
    const newline = this.pidHold.indexOf('\n')
    // 还没有完整的行就先攒着 —— 不能把半截行发出去
    if (newline < 0) return ''
    this.pidLineDone = true
    const head = this.pidHold.slice(0, newline + 1)
    const rest = this.pidHold.slice(newline + 1)
    this.pidHold = ''
    return PID_LINE_HEAD.test(head) ? rest : head + rest
  }

  /** 当前日志总字符数（订阅者第一次读之前用来判断"有没有新东西"）。 */
  get logCursor(): number {
    return this.totalChars
  }

  /**
   * 这条实例还该不该反查端口。
   *
   * `stopping` 不算：停止后端口归属已经没有意义，而且在途的一轮
   * `pollPorts` 结束时不能再把计时器排回来（stop 清计时器的竞态）。
   */
  private get portPollActive(): boolean {
    return this.record.status === 'starting' || this.record.status === 'running'
  }

  /**
   * 安排下一轮端口反查（D6）：启动窗口 500ms、之后 2.5s。
   *
   * 用**自排链**而不是固定 `setInterval`：间隔要随实例年龄变化。实例已停止时
   * 不再排下一轮 —— 空闲时零扫描，也不会在 stop 之后偷偷跑 `lsof`。
   * @param ctx - 带 subprocess 的上下文。
   */
  private schedulePortPoll(ctx: Context): void {
    if (!this.portPollActive || this.portTimer !== undefined) return
    this.portTimer = setTimeout(() => {
      this.portTimer = undefined
      if (!this.portPollActive) return
      void this.pollPorts(ctx).finally(() => {
        this.schedulePortPoll(ctx)
      })
    }, nextPortPollMs(this.portPollStartedAt ?? this.record.startedAt, Date.now()))
    this.portTimer.unref?.()
  }

  /** 清掉端口轮询计时器（stop / 退出 / 失败都走这里，幂等）。 */
  private clearPortPoll(): void {
    if (this.portTimer === undefined) return
    clearTimeout(this.portTimer)
    this.portTimer = undefined
  }

  /** 端口反查一次。 */
  private async pollPorts(ctx: Context): Promise<void> {
    const pid = this.record.pid
    if (pid === undefined || !this.portPollActive) return
    // 当前 dev 快照可能刚被插件写入（或接管时还在 options 里）：确保调试端口
    // 在下一轮 lsof 结果里被排除。
    this.seedDebugPorts(this.record.dev)
    let ports: RunPort[]
    try {
      ports = await probeGroupPorts(ctx, pid)
    } catch {
      // lsof 不可用不该杀掉 run；端口这一路放弃，还有日志那一路
      return
    }
    // ★ 容器型中间件的兜底：`docker compose up` 的监听者是 Docker 虚拟机的
    //   端口转发进程，**不在我们的进程组里**（实测见 probe/tcp.ts 的注释），
    //   所以按进程组一条都查不到 —— redis 明明在服务，卡片却永远显示"启动中"。
    //   这里直接探它声明要映射的端口。
    //   ⚠️ 只对 compose 兜底：普通服务如果端口被别人占了，那是**启动失败**，
    //   不能因此把它标成就绪。
    //   ⚠️ 来源记 `expected`（配置期望 + TCP 实测），**不是** `probe`：监听者
    //   不在受管进程里，写成归属事实会让注册表按 run-probe 收，压过真实线索。
    if (ports.length === 0 && this.options.kind === 'compose' && this.options.expectedPort !== undefined) {
      if (await probeTcp(ctx, this.options.expectedPort).catch(() => false)) {
        ports = [
          {
            port: this.options.expectedPort,
            url: `http://127.0.0.1:${String(this.options.expectedPort)}`,
            source: 'expected',
          },
        ]
      }
    }
    // JDWP / debug 通道不是应用端口：不进 record.ports（UI/run_ports 不展示，端口
    // 注册表也不会对它做裸 TCP 存活复验）。
    ports = ports.filter((port) => !this.debugPorts.has(port.port))
    if (ports.length === 0) return
    const merged = [...this.record.ports]
    let changed = false
    for (const port of ports) {
      const index = merged.findIndex((existing) => existing.port === port.port)
      if (index < 0) {
        merged.push(port)
        changed = true
        continue
      }
      // 归属事实 > 日志线索：日志通常先认到端口（就绪行先出现），反查随后才
      // 确认同一个监听。就地升级来源，**不能**再插一条 —— 否则注册表永远只
      // 拿得到先到的那份 `log`（run-log），`run-probe` 的优先级形同虚设。
      // ⚠️ 只允许真正的反查结果升级：compose 的 `expected` 兜底只能补缺，
      //   不能把已有的 log / probe 线索改写成配置期望（D1/D5）。
      const existing = merged[index]
      if (existing !== undefined && existing.source !== 'probe' && port.source === 'probe') {
        merged[index] = port
        changed = true
      }
    }
    if (!changed) return
    merged.sort((a, b) => a.port - b.port)
    this.record = { ...this.record, ports: merged }
    this.checkReady('port')
    this.touch()
  }

  /**
   * 就绪判定：**端口确认 OR 日志就绪 OR 活过宽限期，谁先到用谁**。
   * @param via - 这一次是哪个信号把它推过来的。
   */
  private checkReady(via: ReadyVia): void {
    if (this.record.status !== 'starting') return
    const hasPort = this.record.ports.length > 0
    // `alive` 是**它自己**就是就绪信号（不是"有事实才算"）：这个回调只在
    // 活过 `READY_ALIVE_MS` 之后才被调一次，能走到这里就说明进程还在。
    if (via !== 'alive' && !hasPort && !this.facts.started) return
    this.record = {
      ...this.record,
      status: 'running',
      readyAt: Date.now(),
      // ★ 原样记下**这一次是哪个信号**把它推过来的：`port`（端口确认）、
      //   `log`（日志里的 started 标记）、`alive`（活过宽限期）。
      //   以前这里写的是 `hasPort ? via : 'log'`，等价于把 `alive` 记成 `log`。
      readyVia: via,
    }
  }

  /** 进程退出。 */
  private onExit(exitCode: number | null, signal: string | null): void {
    this.stopTimers()
    this.drainLog()
    const wasStopping = this.record.status === 'stopping'
    const clean = exitCode === 0 || wasStopping
    this.record = {
      ...this.record,
      status: clean ? 'stopped' : 'failed',
      endedAt: Date.now(),
      exitCode,
      signal,
      ...(clean || this.record.failure !== undefined ? {} : { failure: this.exitFailure(exitCode) }),
    }
    this.touch()
  }

  /**
   * 非零退出的失败原因：**实际命令行 + 最后一段输出**（票 01）。
   *
   * `process exit code -1` 本身查不出任何东西 —— Windows 上被外部结束、JVM
   * 启动即崩都长这样；真正的原因在日志尾部，而"我们到底发了什么命令"只在
   * argv 里。两样都带上，用户不必开 `-X`、也不必去翻宿主日志。
   *
   * ★ 为什么在 core 里拼而不是让语言插件带：失败文本是 `RunInstance.onExit`
   *   从**它自己持有的**日志环形缓冲和 argv 组装出来的；插件侧的
   *   `DevProcessHandle` 只有读日志 / 停进程，没有"写失败原因"的口子。
   * @param exitCode - 退出码（`null` = 被信号结束）。
   * @returns 单行人可读原因。
   */
  private exitFailure(exitCode: number | null): string {
    const reason = this.facts.error ?? `process exit code ${String(exitCode)}`
    const output = this.ring.replace(/\s+/gu, ' ').trim()
    // 尾巴长度与语言插件的 `tailText` 同口径（800）：一眼能看到，也不刷屏
    const tail = output.length <= 800 ? output : output.slice(output.length - 800)
    const raw = this.options.argv.map((part) => (/[\s'"]/u.test(part) ? `"${part}"` : part)).join(' ')
    // 极端情况（JDK 8 没走 @argfile、classpath 全在命令行上）会有几万字符：
    // 截中间、留两头（可执行文件 + 主类/参数），别让一条记录膨胀成日志。
    const command = raw.length <= 1_200 ? raw : `${raw.slice(0, 600)} … ${raw.slice(raw.length - 600)}`
    return `${reason} (command: ${command})${tail === '' ? '' : `; last output: ${tail}`}`
  }

  /** 启动阶段就失败了。 */
  private fail(reason: string): void {
    this.stopTimers()
    this.record = {
      ...this.record,
      status: 'failed',
      endedAt: Date.now(),
      failure: reason,
    }
    this.touch()
  }

  private stopTimers(): void {
    this.clearPortPoll()
    if (this.logTimer !== undefined) clearInterval(this.logTimer)
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer)
    this.logTimer = undefined
    this.readyTimer = undefined
  }

  /**
   * 接管进程的存活轮询：进程没了就把卡片落定（并保留 dev 状态供重跑判断）。
   *
   * `unref()`：这是一条后台探活，不能因为它把宿主的事件循环一直挂住（单测里
   * 创建接管实例后也能正常退出）。
   */
  private watchAdoptedLiveness(): void {
    if (this.adoptedPid === undefined) return
    this.adoptedTimer = setInterval(() => {
      const pid = this.adoptedPid
      if (pid === undefined || processAlive(pid)) return
      this.adoptedPid = undefined
      this.clearAdoptedTimer()
      // 没有退出码可看（进程不是我们 spawn 的）：按「已停止」落定，不编造失败原因。
      this.record = { ...this.record, status: 'stopped', endedAt: Date.now(), exitCode: null, signal: null }
      this.touch()
    }, ADOPTED_POLL_MS)
    this.adoptedTimer.unref?.()
  }

  /** 停掉接管轮询。 */
  private clearAdoptedTimer(): void {
    if (this.adoptedTimer === undefined) return
    clearInterval(this.adoptedTimer)
    this.adoptedTimer = undefined
  }

  /**
   * 停止：SIGTERM → 宽限 → SIGKILL，然后等**整个受管范围**清空。
   *
   * **为什么先 SIGTERM**：Spring Boot 收到 SIGTERM 会跑 shutdown hook，
   * 主动从 Nacos 摘除注册。直接 SIGKILL 会在注册中心留僵尸实例，
   * gateway 继续往死实例转发。
   * @param ctx - 上下文（保留给后续扩展）。
   * @returns 是否在宽限期内干净退出。
   */
  async stop(ctx: Context): Promise<boolean> {
    void ctx
    // 停止后不再反查端口：日志还在收尾，但归属已经没有意义。
    this.clearPortPoll()
    if (!this.live) return true
    // 接管进程没有 SubprocessHandle：按 pid 发信号（见 recovery.ts）。
    if (this.adoptedPid !== undefined) {
      const pid = this.adoptedPid
      this.record = { ...this.record, status: 'stopping' }
      this.touch()
      const clean = await terminateProcess(pid, this.options.graceMs)
      this.adoptedPid = undefined
      this.clearAdoptedTimer()
      this.onExit(clean ? 0 : null, clean ? null : 'SIGKILL')
      return clean
    }
    this.record = { ...this.record, status: 'stopping' }
    this.touch()
    // terminate() 是 provider 的终止流程（POSIX 上 TERM→KILL 分段），
    // 不接受参数、不能选信号 —— 宽限期在 spawn 时用 graceMs 定好了。
    this.handle?.terminate()
    const exited = await this.handle?.waitForExit().catch(() => false)
    if (exited !== true) {
      // provider 观察不到受管范围时 waitForExit 会抛；兜底把状态落定
      this.onExit(null, 'SIGKILL')
    }
    return exited === true
  }
}

/**
 * 一条 run 真正 spawn 时用的环境变量：调用方给的 + **输出编码**（ADR-0016）。
 *
 * ## 为什么收在这里
 *
 * 这是**所有 run** 的同一个出口（运行配置 / Maven 目标 / AI 直跑 / 未来插件的
 * run 类型都经过 `RunInstance.start`）。把编码注入放在这一层，新插件不需要记得
 * 做任何事就自动获得"子进程吐 UTF-8"；靠每个调用方自觉加环境变量的方案，已经
 * 在 plain 启动那条路上漏过一次（见 `jvm-args.ts` 文件头）。
 *
 * ## 为什么交互式终端不加
 *
 * `terminal: true` 是用户自己的 shell。往里塞 `JAVA_TOOL_OPTIONS` 会让他在终端
 * 里敲的任何 Java 命令都多打一行 "Picked up …"，还会改变他 shell 环境的语义。
 * 终端里跑什么、编码怎么配，是终端那一侧的事（pty 有独立的解码路径），不属于
 * run 日志这条链路。
 *
 * @param options - run 实例参数。
 * @returns 要传给 provider 的环境；`undefined` = 完全继承父进程（和以前一致）。
 */
export function spawnEnvOf(options: RunInstanceOptions): Record<string, string> | undefined {
  const own = options.env === undefined ? undefined : { ...options.env }
  if (options.terminal === true) return own
  const base = { ...process.env, ...(options.env ?? {}) }
  const encoding = utf8OutputEnv(base)
  if (Object.keys(encoding).length === 0) return own
  return { ...(options.env ?? {}), ...encoding }
}
