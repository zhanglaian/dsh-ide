/**
 * **Java dev loop 实现**（票 13b；`DevLoopRegistration.create` 返回的实例）。
 *
 * 这是 core 的 `devPlan/devStart/*Plain/devReload/devStop/devStatus` 端点背后的
 * 全部编排：计划缓存、按需编译、argfile、起进程、watcher、重载、停止。
 *
 * 与 core 的边界只有 `DevRuntimeHost`（通用能力面）：
 * - `settings()` 拿 dev 配置快照（UI/持久化仍在 core）；
 * - `toolchain(root)` 拿按工作区解析的 JDK 路径与环境；
 * - `runCommand` 跑 JDI 小工具等宿主命令（构建命令由构建端口负责）；
 * - `startRun` 起注册进运行实例列表的进程（日志/端口/停止都走 core）；
 * - `watch` 是通用目录监听（模块/源码目录/后缀知识在本包）；
 * - `canListen/findFreePort` 处理 JDWP 端口。
 *
 * 一个工作区一个实例（core 按 `${loopId}|${root}` 缓存），所以计划缓存和当前
 * 会话都是实例字段，不再需要 core 的 `devPlanCache`/`devSessions`。
 *
 * ## 票 04：会话从「一个工作区一个」变成「按 runId」
 *
 * 热更新不再是一种启动方式，而是**挂到已经在跑的 run 上的能力**：`attach()`
 * 把会话挂到某条 run 上，`detach()` 只摘 watcher、不碰进程。旧路径
 * `start()`/`stop()`/`state()` 保持原语义（双轨，阶段 2 期间两种入口并存），
 * 区别只是旧路径的会话也用 runId 记进同一张表。
 */
import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import type {
  DevAdoptEvidence,
  DevAttachOptions,
  DevAttachResult,
  DebugEndpoint,
  DevDetachResult,
  DevLoop,
  DevLoopContext,
  DevLoopStartOptions,
  DevLoopStartResult,
  DevPlan,
  DevProcessHandle,
  DevReloadResult,
  DevRunMode,
  DevRunRequest,
  DevRuntimeHost,
  DevSettings,
  DevStartRequest,
  DevState,
  DevStopResult,
  DevToolchain,
  DevWarning,
} from '../contracts.js'
import { invalidRepoPaths } from '@zhangzhian/dsh-ide-shared/repo-paths'
import type { JvmBuildPort } from '../contracts.js'
import { jvmBuildCallOf, type JvmBuildCall } from './build-port.js'
import { devTriggerFileOf, writeArgfile } from './launch-args.js'
import { prepareJvmDevPlan } from './plan.js'
import { compileBeforeLaunch, compileRunFailureOf, jvmBuildNeeded, type JvmBuildFacts } from './preparation.js'
import type { InitialLogRequest } from './initial-log.js'
import { javaSupportsArgfile, removeJavaArgfile, writeJavaArgfile } from './argfile.js'
import { startPreloadedJdwp, jcmdFor, type JdwpAttachResult } from './jdwp-attach-tool.js'
import { plainJavaArgsOf, plainJavaLaunchArgs, runPlainLaunch } from './plain-launch.js'
import { DevSession } from './session.js'
import type { ReloadPorts } from './reload-ports.js'

/** 计划的复用窗口（和 core 原实现一致：30 分钟）。 */
const PLAN_TTL_MS = 30 * 60_000

/**
 * 计划里的依赖 classpath 是否解析失败。
 *
 * 这些计划**不能缓存**：真机上构建工具解析错了（认领工作区的工具与命令对不上），
 * 依赖列表为空、计划却被缓存 30 分钟；用户把环境修好之后点运行，拿到的仍是旧计划，
 * 报的还是 `NoClassDefFoundError` —— 看起来像"修了也没用"。解析失败下次必须重算。
 *
 * 只看 warning code 的形状（适配器各自命名，语言侧不认识具体构建工具）：
 * 「…-classpath」或「…classpath-failed」都表示依赖列表没解析出来。
 * @param plan - 开发计划。
 * @returns 有 classpath 失败 warning 时为 true（该计划不缓存、命中了也重算）。
 */
function classpathFailed(plan: DevPlan): boolean {
  return plan.warnings.some(({ code }) => /classpath$/u.test(code) || code.endsWith('classpath-failed'))
}

/** 计划里 classpath 文件的磁盘状态（构建安装会重写这些 jar）。 */
interface PlanFileStamp {
  /** 文件绝对路径。 */
  readonly path: string
  /** 修改时间（毫秒，取整避免浮点漂移）。 */
  readonly mtimeMs: number
  /** 文件字节数。 */
  readonly size: number
}

/**
 * 记下计划 classpath 里每个**文件**条目的状态（目录条目跳过）。
 *
 * 计划缓存按 30 分钟复用，但本地仓库不在计划的身份里：用户先 prepare 一次、
 * 再跑一次构建安装、然后点运行，拿到的还是安装之前的清单。而
 * `-pl <boot> dependency:build-classpath` 读的正是仓库里 install 出来的兄弟模块
 * 模块元数据 —— 旧的元数据少了新依赖，整棵子树（例如 `io.vertx`）就从 classpath 上凭空消失，
 * 启动时才在某个父类/接口上报
 * `FileNotFoundException: class path resource [io/vertx/core/Handler.class]`。
 *
 * 磁盘缓存（`classpath-cache.ts` 的 stamp 方案）早就按 jar 与模块元数据的 mtime+size
 * 失效，偏偏内存里这份计划缓存不看它。所以这里用同一套判据把内存缓存也接上：
 * 条目里任何一个 jar 变了，计划作废、重新走一遍解析（解析本身仍可命中磁盘缓存）。
 * @param entries - classpath 条目。
 * @returns 文件状态（不存在/是目录的条目忽略：Java 本来也会忽略它们）。
 */
async function classpathFileStamps(entries: readonly string[]): Promise<PlanFileStamp[]> {
  const stamps: PlanFileStamp[] = []
  await Promise.all(
    entries.map(async (entry) => {
      try {
        const info = await fs.stat(entry)
        if (!info.isFile()) return
        stamps.push({ path: entry, mtimeMs: Math.round(info.mtimeMs), size: info.size })
      } catch {
        return
      }
    }),
  )
  return stamps
}

/**
 * 校验 {@link classpathFileStamps} 记下的状态是否仍与磁盘一致。
 * @param stamps - 记录的文件状态。
 * @returns 全部一致时为 true；任一文件消失/被重写为 false。
 */
async function classpathStampsUnchanged(stamps: readonly PlanFileStamp[]): Promise<boolean> {
  for (const stamp of stamps) {
    try {
      const info = await fs.stat(stamp.path)
      if (!info.isFile()) return false
      if (Math.round(info.mtimeMs) !== stamp.mtimeMs || info.size !== stamp.size) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * 「这个工作区没有构建工具支持」的可读原因（dev 不可用）。
 *
 * ★ 票 11：不再出现具体构建工具的标识。端口在不在由核心解析（构建工具注册面 +
 * 当前工作区），语言插件只说清楚"缺什么、下一步做什么"。
 */
const NO_BUILD_TOOL_REASON =
  'Dev mode needs a build tool for this workspace, but no build tool plugin claims it. ' +
  'Install the build tool plugin for this project type and try again.'

/** 循环实例的依赖。 */
export interface JvmDevLoopOptions {
  /**
   * core 建的上下文（root + 通用能力面 + 构建端口）。
   *
   * ★ 票 11：构建知识全在 `context.build`（核心按工作区解析好的 `JvmBuildPort`）；
   * 语言插件不再读构建文件、不再 import 构建适配器。
   */
  readonly context: DevLoopContext
  /** 测试注入：热更新动作端口（生产不传）。 */
  readonly reloadPorts?: Partial<ReloadPorts>
}

/*
 * 票 06：attach / detach / stateOf 的 DTO 已下沉到 shared —— `DevLoop` 接口要声明
 * 这三个方法，运行层与语言插件必须共用同一份类型。这里 re-export，保持本包旧的
 * import 路径不变。
 */
export type { DevAttachOptions, DevAttachResult } from '../contracts.js'

/**
 * 一条由本 loop 发起的 run 的身份留档（票 04）。
 *
 * 用途：`attach()` 校验"要挂的计划"与"run 启动时的计划"是同一身份；并在日志里
 * 带上运行配置 id / 落盘启动模式。
 *
 * ★ 票 04 起**不再**用于结构变化重启（attach 会话没有重启能力，旧
 *   `relaunchAttached` 已退役）。
 */
interface JvmLaunchedRun {
  /** 启动时用的计划（attach 校验的基准）。 */
  readonly plan: DevPlan
  /** 启动用的候选身份（jvmArgs / programArgs / env / 端口都在里面）。 */
  readonly request: DevStartRequest
  /** 启动时的计划 key（root|module|entryPoint|label|toolchain）。 */
  readonly planKey: string
  /** 启动时的工具链指纹（拼在计划 key 里，单独留一份便于报差异）。 */
  readonly toolchainKey: string
  /** 运行配置 id（有就记着；attach 日志里展示）。 */
  readonly configId?: string
  /**
   * 这条 run 的落盘启动模式（票 08：`run` / `debug`）。
   *
   * 票 04 起只用于 attach 日志（不再有替代进程要继承调试身份）。
   */
  readonly mode?: DevRunMode
}

/**
 * 开启「预装 JDWP」（`jcmd VM.start_java_debugging`）的结果（票 06）。
 *
 * `missing-pid` 是本包补的失败码：目标 run 没有 pid 时连 jcmd 都无法执行 ——
 * 这必须是一个显式的、可展示的失败，不能被当成"已开启"。
 */
type ActivateJdwpResult =
  | JdwpAttachResult
  | { readonly ok: false; readonly code: 'missing-pid'; readonly error: string }

/**
 * Java/JVM 的 dev loop。
 *
 * 状态机本身在 `DevSession`（会话内），这里管工作区级生命周期：缓存、编译、
 * 起进程、把端点调用转给对应的会话（票 04 起按 runId 查表）。
 */
export class JvmDevLoop implements DevLoop {
  private readonly root: string
  private readonly host: DevRuntimeHost
  /** 核心按工作区解析出的构建端口；undefined = 没有构建工具（dev 明确不可用）。 */
  private readonly build: JvmBuildPort | undefined
  private readonly reloadPorts: Partial<ReloadPorts> | undefined
  /** 计划缓存：面板先 devPlan（拿 warning），紧接着 devStart / 普通 Play 复用。 */
  private readonly plans = new Map<string, { plan: DevPlan; at: number; stamps: readonly PlanFileStamp[] }>()
  /**
   * 按 runId 的热更新会话（票 04）。
   *
   * 旧 `devStart` 起出来的会话和 attach 到普通 run 上的会话都在这里；
   * 二者由 `legacyRunId` 区分（旧路径独占「当前 dev 会话」语义）。
   */
  private readonly sessions = new Map<string, DevSession>()
  /** 旧 `start()` 起出来的那个会话的 runId（双轨：旧端点的唯一会话）。 */
  private legacyRunId: string | undefined
  /** 由本 loop 发起过的 run 的身份留档（attach 校验用）。 */
  private readonly launched = new Map<string, JvmLaunchedRun>()
  /**
   * 已分配给"预装 JDWP、尚未监听"的 run 的端口（票 06）。
   *
   * `onjcmd=y` 启动时 JDWP **不 bind**，`host.findFreePort` 看不见这些端口；同工作区
   * 两条 run 会都拿到 5005，先开热更新的那条一监听，另一条就必然 `address in use`
   * —— 而且不可撤销。所以这里给每条 run 预留一个端口，进程退出时释放。
   */
  private readonly debugPorts = new Set<number>()

  /**
   * @param options - root + core 能力面 + 插件 fs。
   */
  constructor(options: JvmDevLoopOptions) {
    this.root = options.context.root
    this.host = options.context.host
    this.build = options.context.build
    this.reloadPorts = options.reloadPorts
  }

  /** 生效的 dev 配置快照。 */
  private settings(): DevSettings {
    return this.host.settings()
  }

  /**
   * 取构建端口；没有构建工具时给可读原因。
   *
   * 这条检查放在**每个**会用到构建工具的入口（prepare / start / startPlain /
   * attach）之前：没有端口就不该走到"解析 classpath 时才报构建工具原文"。
   * @returns 构建端口。
   */
  private requireBuild(): JvmBuildPort {
    if (this.build === undefined) throw new Error(NO_BUILD_TOOL_REASON)
    return this.build
  }

  /**
   * 现造一次构建调用面（端口 + 上下文 + 现解析的工具链/配置）。
   *
   * ★ 每次动作现解析工具链：项目配置改了立刻生效（与改前 `host.toolchain()`
   *   的调用时机一致）。
   * @returns 构建调用面。
   */
  private async buildCall(): Promise<JvmBuildCall> {
    return jvmBuildCallOf(this.host, this.root, this.requireBuild())
  }

  /**
   * 启动前编译的事实（dev 请求 → `JvmBuildFacts`）。
   *
   * dev 分支不经过 core 的 `RunPreparationInput`：`DevStartRequest.kind` 是
   * `LaunchKind`（运行记录分类，不是构建工具标识）；构建工具标识在
   * `DevStartRequest.buildTool`（票 13，core 按构建工具注册面解析后填入）。
   * 准备实现只读 root/module/entryPoint，不会用 kind 做判断。
   * @param request - dev 启动请求。
   * @returns 启动事实。
   */
  private buildFacts(request: DevStartRequest): JvmBuildFacts {
    return {
      root: this.root,
      module: request.module,
      entryPoint: request.entryPoint,
      log: (level, message) => this.host.log(level, `before-launch: ${message}`),
    }
  }

  /**
   * 工具链指纹：工具链换了（改了项目配置）就不能复用旧计划。
   * @param toolchain - 工作区工具链。
   * @returns 指纹。
   */
  private toolchainKey(toolchain: DevToolchain): string {
    return `${toolchain.buildTool ?? ''}|${toolchain.env?.JAVA_HOME ?? ''}`
  }

  /**
   * 计划缓存的 key。
   * @param request - 启动请求。
   * @param toolchainKey - 工具链指纹。
   * @returns key。
   */
  private planKey(request: DevStartRequest, toolchainKey: string): string {
    return this.planKeyOf(
      { label: request.label, bootModule: request.module, mainClass: request.entryPoint },
      toolchainKey,
    )
  }

  /**
   * 计划 key 的**唯一**拼法：`root|module|entryPoint|label|toolchain`（票 04）。
   *
   * 启动（`start`/`startPlain`）和 attach 都走这一个函数 —— 校验"要挂的计划是不是
   * 这条 run 启动时的计划"靠的就是两侧算出来的 key 完全相等，各拼一套必然漂移。
   * @param identity - 计划的身份字段（计划/请求都能提供）。
   * @param toolchainKey - 工具链指纹。
   * @returns key。
   */
  private planKeyOf(
    identity: { readonly label: string; readonly bootModule: string; readonly mainClass: string },
    toolchainKey: string,
  ): string {
    return `${this.root}|${identity.bootModule}|${identity.mainClass}|${identity.label}|${toolchainKey}`
  }

  /**
   * 记下一条 run 的启动身份（attach 校验用）。
   * @param runId - run id。
   * @param plan - 启动计划。
   * @param request - 启动请求。
   * @param toolchainKey - 启动时的工具链指纹。
   * @param configId - 运行配置 id（有就记）。
   * @param mode - 落盘启动模式（票 08：`run` / `debug`）。
   */
  private rememberLaunch(
    runId: string,
    plan: DevPlan,
    request: DevStartRequest,
    toolchainKey: string,
    configId?: string,
    mode?: DevRunMode,
  ): void {
    this.launched.set(runId, {
      plan,
      request,
      planKey: this.planKey(request, toolchainKey),
      toolchainKey,
      ...(configId === undefined || configId === '' ? {} : { configId }),
      ...(mode === undefined ? {} : { mode }),
    })
  }

  /** 旧 `start()` 的那个会话（双轨语义的锚点）。 */
  private legacySession(): DevSession | undefined {
    return this.legacyRunId === undefined ? undefined : this.sessions.get(this.legacyRunId)
  }

  /**
   * 把会话从旧 runId 移到新 runId（旧 devStart 的结构变化重启后 run id 会变）。
   *
   * 不移动的话：attach 校验查不到新 run 的留档、`detach(newRunId)` 摘不到 watcher、
   * 旧 key 指着一个已经不存在的进程。
   * @param from - 旧 runId。
   * @param to - 新 runId。
   */
  private moveSession(from: string, to: string): void {
    const session = this.sessions.get(from)
    if (session === undefined) return
    this.sessions.delete(from)
    this.sessions.set(to, session)
    if (this.legacyRunId === from) this.legacyRunId = to
    const launch = this.launched.get(from)
    if (launch !== undefined) {
      this.launched.delete(from)
      this.launched.set(to, launch)
    }
  }

  /** 忘掉旧路径会话（只动表，不停进程 —— 调用方决定怎么处理进程）。 */
  private dropLegacySession(): void {
    if (this.legacyRunId === undefined) return
    this.sessions.delete(this.legacyRunId)
    this.legacyRunId = undefined
  }

  /** 唯一一个会话（旧 devReload 端点没有 runId 时的桥）。 */
  private onlySession(): DevSession | undefined {
    return this.sessions.size === 1 ? this.sessions.values().next().value : undefined
  }

  /**
   * 会话的 trigger 文件路径（与 `writeArgfile` 算的是同一个）。
   *
   * attach 到普通 run 时不会重写 argfile，但 `DevSession` 构造需要它；路径规则
   * 必须和 `writeArgfile` 一致，否则 devtools 容器重启会去 touch 一个没人读的文件。
   * @param plan - 计划。
   * @returns 绝对路径。
   */
  private triggerFileOf(plan: DevPlan): string {
    return devTriggerFileOf(this.root, plan.bootModule)
  }

  /**
   * 给一条要预装 JDWP（`onjcmd=y`）的 run 分配端口（票 06）。
   *
   * 首选宿主给的端口；被占用或已经预留给别的 run 就往后找。分配出去的端口在
   * 进程退出前一直占着 —— 预装阶段 JDWP 还没 bind，`canListen` 检测不到冲突。
   * @param preferred - 计划/配置里的首选端口。
   * @returns 可用的回环端口（已登记）。
   */
  private async allocateJdwpPort(preferred: number): Promise<number> {
    let candidate = preferred
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const found = await this.host.findFreePort(candidate)
      if (!this.debugPorts.has(found)) {
        this.debugPorts.add(found)
        return found
      }
      candidate = found + 1
    }
    // 极端情况（100 个端口都预留着）：不要在启动路径上抛错，退回首选端口，
    // 让 jcmd 在开启热更新时给出真实失败（可见，不假装）。
    this.debugPorts.add(preferred)
    return preferred
  }

  /**
   * 进程退出时释放它预装的 JDWP 端口（票 06）。
   * @param handle - run 句柄。
   * @param port - `allocateJdwpPort` 分配的端口。
   */
  private releaseJdwpPortOnExit(handle: DevProcessHandle, port: number): void {
    handle.onExit(() => {
      this.debugPorts.delete(port)
    })
  }

  /**
   * 开启「预装 JDWP」的监听：`jcmd <pid> VM.start_java_debugging`（票 06）。
   *
   * `onjcmd=y` 的 JVM 启动后 agent 已加载但**没有监听端口**；必须显式开启。
   * 失败不抛：调用方决定是拒绝 attach，还是记 warning 后继续（进程照跑）。
   * @param javaPath - 启动该 run 用的 java（用来推 jcmd）。
   * @param pid - 目标进程号；缺省时返回 `missing-pid`。
   * @param expectedPort - 启动参数里定死的端口。
   * @returns 结果；成功时 `port` 是**实际**监听端口。
   */
  private async activateJdwp(
    javaPath: string,
    pid: number | undefined,
    expectedPort: number,
  ): Promise<ActivateJdwpResult> {
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
      return {
        ok: false,
        code: 'missing-pid',
        error:
          `the run has no process id (pid), and starting the preloaded JDWP listener needs ` +
          '`jcmd <pid> VM.start_java_debugging` on 127.0.0.1:' +
          String(expectedPort) +
          '. Pass the pid from the run host (RunRecord/RunInstance) or expose it on the process handle.',
      }
    }
    return startPreloadedJdwp(this.host, javaPath, pid, expectedPort)
  }

  /**
   * 反查某条 run 的 pid（票 08 的兜底；见 `DevAttachOptions.allowPidLookup`）。
   *
   * 背景：raw `java @argfile` 启动没有 `sh -c 'echo DSH_DEVTOOLS_PID=$$'` 那层壳，
   * 宿主拿不到 pid，而这种启动恰恰是普通 run 的常态（Windows 的 java.exe 也不会
   * 经过 cmd 包装）。插件手里有**启动身份**：主类 + 启动时定死的 JDWP 端口
   * （`-agentlib:jdwp=...,address=127.0.0.1:<port>,onjcmd=y`，端口按 run 唯一预留）。
   *
   * 做法：`jcmd -l` 列出 JVM（pid + 主类）→ 同主类的候选再读
   * `jcmd <pid> VM.command_line`，jvm_args 里带那个唯一端口的才是目标。
   * 任一步失败（没 jcmd / 输出不认识 / 进程已退出）都返回 undefined —— 调用方
   * 按 `missing-pid` 明确拒绝，不猜 pid。
   * @param plan - 这条 run 的启动计划（主类 + JDWP 端口）。
   * @returns 认出来的 pid；认不出时 undefined。
   */
  private async lookupRunPid(plan: DevPlan): Promise<number | undefined> {
    if (!Number.isInteger(plan.debugPort) || plan.debugPort <= 0) return undefined
    const jcmd = jcmdFor(plan.javaPath)
    const listed = await this.host
      .runCommand([jcmd, '-l'], { cwd: os.tmpdir(), timeoutMs: 15_000 })
      .catch(() => undefined)
    if (listed === undefined || listed.code !== 0) return undefined
    const candidates: { readonly pid: number; readonly name: string }[] = []
    for (const line of listed.out.split('\n')) {
      const match = /^\s*(\d+)\s+(\S.*?)\s*$/u.exec(line)
      if (match?.[1] === undefined || match[2] === undefined) continue
      const pid = Number(match[1])
      if (!Number.isInteger(pid) || pid <= 0) continue
      candidates.push({ pid, name: match[2].trim() })
    }
    // 先按主类收窄；`jcmd -l` 的主类列对直接 java 启动是 FQCN。
    const sameMain = candidates.filter((candidate) => candidate.name === plan.mainClass)
    const pool = sameMain.length > 0 ? sameMain : candidates
    const marker = `address=127.0.0.1:${String(plan.debugPort)}`
    for (const candidate of pool) {
      const line = await this.host
        .runCommand([jcmd, String(candidate.pid), 'VM.command_line'], { cwd: os.tmpdir(), timeoutMs: 15_000 })
        .catch(() => undefined)
      if (line === undefined) continue
      if (`${line.out}\n${line.err}`.includes(marker)) return candidate.pid
    }
    return undefined
  }

  /**
   * 把「开启预装 JDWP」的结果翻译成给用户看的 warning（票 06）。
   *
   * 失败**不能静默**：热更新是用户明确打开的，JDI 通道没起来就必须说清楚，
   * 否则下一次保存会莫名其妙地"整进程重启"。成功时返回空数组（只记日志）。
   * @param jdwp - `activateJdwp` 的结果。
   * @param expectedPort - 启动参数里定死的端口。
   * @param runId - run id（日志用）。
   * @returns 0 或 1 条 warning。
   */
  private jdwpWarningOf(jdwp: ActivateJdwpResult, expectedPort: number, runId: string): DevWarning[] {
    if (jdwp.ok) {
      this.host.log(
        'info',
        `jdwp start id=${runId} port=${String(jdwp.port ?? expectedPort)} already=${String(jdwp.alreadyActive === true)}`,
      )
      return []
    }
    this.host.log('warn', `jdwp start failed id=${runId} code=${String(jdwp.code ?? 'unknown')}: ${jdwp.error ?? ''}`)
    return [
      {
        code: jdwp.code === 'missing-pid' ? 'jdwp-missing-pid' : 'jdwp-not-started',
        message:
          `The preloaded JDWP listener could not be started on 127.0.0.1:${String(expectedPort)}, ` +
          `so hot reload will fall back to a full process restart. ${jdwp.error ?? 'VM.start_java_debugging failed.'}`,
      },
    ]
  }

  /**
   * 校验 dev 请求（Java 专属规则放在插件里，core 不再判断语言）。
   *
   * ★ 票 11：不再检查 `request.kind`（那是具体构建工具的标识）。「这个工作区有没有
   * 构建工具」由核心解析的 `context.build` 回答 —— 没有端口的拒绝在
   * {@link requireBuild} 里，文案是"缺构建工具支持"，不是"只支持某某构建工具"。
   * @param request - 启动请求。
   */
  private validate(request: DevStartRequest): void {
    if (request.entryPoint.trim() === '') throw new Error('The main class (entryPoint) is required for dev mode.')
    const bad = invalidRepoPaths([request.module, request.cwd].filter((value) => value !== ''))
    if (bad.length > 0) throw new Error(`Dev module paths must be workspace-relative: ${bad.join(', ')}`)
  }

  /**
   * 取计划：缓存命中就复用（同一次 start 里 prepare 先跑过）。
   *
   * ★ 复用前必须校验 classpath 文件状态：构建安装重写仓库里的 reactor
   * jar 之后，旧计划的清单已经不能代表当前依赖树（见 classpathFileStamps）。
   * @param request - 启动请求。
   * @param call - 本次动作的构建调用面（classpath 经端口解析）。
   * @returns 计划。
   */
  private async cachedPlan(request: DevStartRequest, call: JvmBuildCall): Promise<DevPlan> {
    const key = this.planKey(request, this.toolchainKey(call.toolchain))
    const cached = this.plans.get(key)
    if (
      cached !== undefined &&
      Date.now() - cached.at < PLAN_TTL_MS &&
      !classpathFailed(cached.plan) &&
      (await classpathStampsUnchanged(cached.stamps))
    ) {
      return cached.plan
    }
    if (cached !== undefined) this.plans.delete(key)
    const plan = await prepareJvmDevPlan({ root: this.root, request, call })
    await this.rememberPlan(key, plan)
    return plan
  }

  /**
   * 把一个计划记进缓存（连同 classpath 文件状态）。
   *
   * 解析失败的计划**不进缓存**（见 classpathFailed）：环境修好后必须能重算。
   * @param key - 计划身份。
   * @param plan - 计划。
   */
  private async rememberPlan(key: string, plan: DevPlan): Promise<void> {
    if (classpathFailed(plan)) {
      this.plans.delete(key)
      return
    }
    this.plans.set(key, { plan, at: Date.now(), stamps: await classpathFileStamps(plan.classpathEntries) })
  }

  /** 解析计划（不启动进程；面板先拿 warning）。 */
  async prepare(request: DevStartRequest): Promise<DevPlan> {
    this.validate(request)
    const call = await this.buildCall()
    const plan = await prepareJvmDevPlan({ root: this.root, request, call })
    await this.rememberPlan(this.planKey(request, this.toolchainKey(call.toolchain)), plan)
    return plan
  }

  /** 热更新启动：计划 → 按需编译 → 起进程 → 挂 watcher。 */
  async start(request: DevStartRequest, options: DevLoopStartOptions = {}): Promise<DevLoopStartResult> {
    let plan: DevPlan
    let toolchain: DevToolchain
    let call: JvmBuildCall
    let arg: { argfile: string; triggerFile: string; classpath: string }
    /**
     * 票 06：本次启动预留给"预装 JDWP"的端口。启动途中失败要还回去，
     * 否则这个端口会一直占着（直到 loop dispose）。
     */
    let allocatedJdwpPort: number | undefined
    /**
     * 票 04：启动前编译的日志块。**只有这次启动真的编译了**才非空 ——
     * 起进程之前的编译才有资格当初始日志；watcher 之后的重编译发生在实例
     * 已存在时（那属于 dev 会话自己的编译状态，不重播"Before launch"）。
     */
    let initialLog = ''
    try {
      this.validate(request)
      // ★ 票 11：先取构建端口（没有就明确拒绝）+ 本次动作的构建调用面（含现解析的
      //   工具链与环境）。classpath / 编译 / 模块判定全经它。
      call = await this.buildCall()
      toolchain = call.toolchain
      const settings = call.settings
      // 端口被占用时不要等到 Spring 启动到一半才报「Port 8080 was already in use」。
      if (request.expectedPort !== undefined && !(await this.host.canListen(request.expectedPort))) {
        return {
          ok: false,
          reason: `Port ${String(request.expectedPort)} is already in use. Stop the other instance (IDEA run, previous dev run, or another service) before starting dev mode.`,
        }
      }
      // 双轨：旧 devStart 路径仍然"一个工作区一个 dev 会话"，但会话按 runId 入表。
      const existing = this.legacySession()
      if (existing !== undefined) {
        const phase = existing.status().phase
        if (phase !== 'stopped' && phase !== 'failed') {
          return { ok: false, reason: `A dev session is already running for this workspace (${phase}).` }
        }
        this.dropLegacySession()
      }

      // 只在主类缺失 / 源码比主类新时编译。IDEA 的 Run 不会每次都 Build；
      // 每次启动都编译会明显变慢。
      // ★ 票 11：判断与编译走 `preparation.ts`（和 `startPlain` 是同一份实现），
      //   内部经构建端口 —— 语言插件不拼任何构建命令。
      const buildFacts = this.buildFacts(request)
      if (await jvmBuildNeeded(call, buildFacts)) {
        const built = await compileBeforeLaunch(call, buildFacts)
        if (!built.ok) {
          return {
            ok: false,
            reason: `Boot module could not be compiled: ${built.reason ?? (tailText(built.output ?? '') || 'the build failed')}`,
            // ★ 票 03：结构化失败（prepare / compile-failed / 命令 / 日志 / 诊断）交给核心。
            failure: compileRunFailureOf(built),
          }
        }
        // 票 04：编译真的跑过了 → 它的命令行与输出尾部要成为实例的初始日志。
        initialLog = built.initialLog ?? ''
        // 刚才的 devPlan 里 boot 的输出目录可能回退成了 jar，缓存作废
        this.plans.delete(this.planKey(request, this.toolchainKey(toolchain)))
      }

      plan = await this.cachedPlan(request, call)
      // 票 06：JDWP 端口必须在启动时定死（`address=0` 拿不回真实端口），并且要
      // 避开其它"预装但还没监听"的 run —— 见 allocateJdwpPort。
      plan = { ...plan, debugPort: await this.allocateJdwpPort(plan.debugPort) }
      allocatedJdwpPort = plan.debugPort
      await this.rememberPlan(this.planKey(request, this.toolchainKey(toolchain)), plan)

      // 调试启动：JDWP suspend=y，JVM 停在启动阶段等宿主 attach + 应用断点；
      // 运行 / 热更新：onjcmd=y 预装，不监听、不挂起（票 06）。
      arg = await writeArgfile(plan, settings, this.root, plan.debugPort, request.debug === true, {
        ...(request.jvmArgs === undefined ? {} : { jvmArgs: request.jvmArgs }),
        ...(request.programArgs === undefined ? {} : { programArgs: request.programArgs }),
      })
    } catch (cause) {
      if (allocatedJdwpPort !== undefined) this.debugPorts.delete(allocatedJdwpPort)
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }

    const initial: DevState = {
      // 真正的 id 在 startRun 之后由 DevSession 立刻补上
      runId: '',
      label: plan.label,
      bootModule: plan.bootModule,
      mainClass: plan.mainClass,
      command: `${plan.javaPath} @${arg.argfile}`,
      phase: 'starting',
      strategy: plan.strategy,
      debugEndpoint: jdwpEndpointOf(plan.debugPort),
      watchedModules: [],
      warnings: [...plan.warnings],
      message: 'Starting the application…',
    }
    // 用 boot 模块目录而不是工作区根：`spring-boot:run` 的 forked 进程也以
    // 模块 basedir 为工作目录，相对路径（日志、上传）才和平时一致。
    /* 票 08：落盘启动模式随请求交给宿主 —— 调试启动（suspend=y）必须记成 debug。 */
    const startMode: DevRunMode = request.debug === true ? 'debug' : 'run'
    const startRequest: DevRunRequest = {
      label: `dev: ${request.label}`,
      kind: request.kind,
      module: request.module,
      entryPoint: request.entryPoint,
      // raw：直接跑 java，不套 /bin/sh（Windows 上没有它）
      argv: [plan.javaPath, `@${arg.argfile}`],
      cwd: request.module,
      raw: true,
      mode: startMode,
      dev: initial,
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.expectedPort === undefined ? {} : { expectedPort: request.expectedPort }),
      ...(request.portHint === undefined ? {} : { portHint: request.portHint }),
      ...(options.configId === undefined ? {} : { configId: options.configId }),
    }
    /*
     * 票 04：启动前编译块只挂到**第一次**启动的请求上。下面的 `restart`（devtools
     * 冷重启）刻意用不含它的那份请求 —— 重启不是"启动前编译"，不该再播一遍。
     */
    const launchRequest: DevRunRequest & InitialLogRequest =
      initialLog === '' ? startRequest : { ...startRequest, initialLog }

    let started
    try {
      started = await this.host.startRun(this.root, launchRequest)
    } catch (cause) {
      if (allocatedJdwpPort !== undefined) this.debugPorts.delete(allocatedJdwpPort)
      return { ok: false, reason: `Could not start the Java process: ${cause instanceof Error ? cause.message : String(cause)}` }
    }
    if (!started.ok || started.handle === undefined) {
      if (allocatedJdwpPort !== undefined) this.debugPorts.delete(allocatedJdwpPort)
      return { ok: false, reason: started.reason ?? 'The Java process could not be started.' }
    }
    const handle: DevProcessHandle = started.handle
    /*
     * 票 06：运行 / 热更新启动的 JDWP 是 `onjcmd=y` 预装的 —— agent 已加载但
     * **没有监听**。开会话之前必须 `jcmd <pid> VM.start_java_debugging`，否则
     * 第一次 JDI 重定义会连一个不存在的端口，热更新退化成整进程重启。
     * 调试启动（suspend=y）本来就监听，不需要这一步。
     */
    const jdwpWarnings: DevWarning[] = []
    if (request.debug !== true) {
      const jdwp = await this.activateJdwp(plan.javaPath, handle.pid, plan.debugPort)
      jdwpWarnings.push(...this.jdwpWarningOf(jdwp, plan.debugPort, handle.runId))
      if (jdwp.ok && jdwp.port !== undefined && jdwp.port !== plan.debugPort) {
        plan = { ...plan, debugPort: jdwp.port }
      }
    }
    this.releaseJdwpPortOnExit(handle, plan.debugPort)
    // 真正的 run id 由 core 在 startRun 时生成；这里补进状态并立刻 patch 回去。
    const sessionInitial = {
      ...initial,
      runId: handle.runId,
      debugEndpoint: jdwpEndpointOf(plan.debugPort),
      warnings: [...initial.warnings, ...jdwpWarnings],
    }
    /**
     * 会话当前挂着的 runId。旧的冷重启会在进程重启后换 run id，闭包里的
     * `handle.runId` 会过期 —— 用一个可变变量跟着走，重启后把表也搬过去。
     */
    let sessionRunId = handle.runId

    const session = new DevSession(
      {
        host: this.host,
        settings: this.settings(),
        root: this.root,
        plan,
        request,
        handle,
        initial: sessionInitial,
        toolchain,
        log: {
          info: (message) => this.host.log('info', message),
          warn: (message) => this.host.log('warn', message),
          debug: (message) => this.host.log('info', message),
        },
        ...(options.watch === undefined ? {} : { watch: options.watch }),
        ...(this.reloadPorts === undefined ? {} : { reloadPorts: this.reloadPorts }),
        // 票 11：保存后的重新编译经构建端口（与本次启动同一套工具链/环境）。
        build: call,
        // 没有 devtools 时的兜底：经同一个 host.startRun 再起一个新进程。
        restart: async (state) => {
          const next = await this.host.startRun(this.root, { ...startRequest, dev: { ...state, phase: 'restarting' } })
          if (!next.ok || next.handle === undefined) return undefined
          if (next.handle.runId !== sessionRunId) {
            this.moveSession(sessionRunId, next.handle.runId)
            sessionRunId = next.handle.runId
          }
          // 票 06：新进程也是 `onjcmd=y` 预装的 —— 同样要先开启 JDWP，否则下一次
          // 保存又连不上端口，热更新会陷入"每次保存都重启进程"。
          // 旧进度的退出事件可能刚释放过这个端口，重启后要重新占回来。
          this.debugPorts.add(plan.debugPort)
          this.releaseJdwpPortOnExit(next.handle, plan.debugPort)
          const jdwp = await this.activateJdwp(plan.javaPath, next.handle.pid, plan.debugPort)
          if (!jdwp.ok) {
            this.host.log(
              'warn',
              `dev restart: JDWP did not start on the replacement process (pid ${String(next.handle.pid ?? '?')}): ${jdwp.error ?? 'unknown error'}`,
            )
          }
          return next.handle
        },
      },
      arg.triggerFile,
    )
    this.sessions.set(handle.runId, session)
    this.legacyRunId = handle.runId
    this.rememberLaunch(handle.runId, plan, request, this.toolchainKey(toolchain), options.configId, startMode)
    void session.start()
    this.host.log(
      'info',
      `dev start id=${handle.runId} module=${request.module} main=${request.entryPoint} ` +
        `jdwp=${String(plan.debugPort)} strategy=${plan.strategy} ` +
        `classpath=${String(plan.classpathEntries.length)} systemJars=${String(plan.systemJars.length)} ` +
        `warnings=${String(plan.warnings.length)}`,
    )
    return { ok: true, runId: handle.runId, state: session.status() }
  }

  /**
   * **普通 Play**：解析 classpath → 按需编译一次 → 起一个普通 java 进程。
   *
   * 与热更新启动共用计划缓存，但**不创建 DevSession**：没有编译 watcher、
   * 没有 JDI/devtools 重载（argv 关掉 devtools 自动重启）。
   */
  async startPlain(request: DevStartRequest, options: DevLoopStartOptions): Promise<DevLoopStartResult> {
    let plan: DevPlan
    let toolchain: DevToolchain
    let call: JvmBuildCall
    let allocatedJdwpPort: number | undefined
    try {
      this.validate(request)
      // ★ 票 11：同 `start`，先取构建端口与调用面（没有构建工具时给可读原因）。
      call = await this.buildCall()
      toolchain = call.toolchain
      const cached = await this.cachedPlan(request, call)
      // 票 06：普通 run 也预装 JDWP（`onjcmd=y`，启动不监听）；端口必须启动时定死，
      // 之后 attach 时 jcmd 报回来的就是它。
      plan = { ...cached, debugPort: await this.allocateJdwpPort(cached.debugPort) }
      allocatedJdwpPort = plan.debugPort
    } catch (cause) {
      if (allocatedJdwpPort !== undefined) this.debugPorts.delete(allocatedJdwpPort)
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }

    let handle: DevProcessHandle | undefined
    // ★ 票 11：与 `start` 同一份「判断 → 端口编译」实现。
    const buildFacts = this.buildFacts(request)
    const result = await runPlainLaunch(
      {
        preparePlan: async () => plan,
        needsCompile: () => jvmBuildNeeded(call, buildFacts),
        compile: async () => {
          const built = await compileBeforeLaunch(call, buildFacts)
          if (built.ok) return { ok: true, ...(built.initialLog === undefined ? {} : { initialLog: built.initialLog }) }
          return {
            ok: false,
            reason: built.reason ?? (tailText(built.output ?? '') || 'the build failed'),
            // ★ 票 03：与 dev 启动同一份包装（compileRunFailureOf 只有一处）。
            failure: compileRunFailureOf(built),
          }
        },
        // ★ ADR-0007：普通运行也走 @argfile。RuoYi 这类多模块项目 classpath
        //   几万字符，放命令行在 Windows 上直接 `spawn ENAMETOOLONG`。
        materializeArgs: async (plainPlan, argsOptions) => {
          if (!(await javaSupportsArgfile(plainPlan.javaPath))) {
            this.host.log('warn', 'plain java launch: this JDK does not support @argfile; using the command-line classpath')
            return { argv: plainJavaLaunchArgs(plainPlan, argsOptions) }
          }
          const argfile = await writeJavaArgfile({
            tag: 'plain',
            root: this.root,
            args: plainJavaArgsOf(plainPlan, argsOptions),
          })
          return {
            argv: [plainPlan.javaPath, `@${argfile}`],
            raw: true,
            cleanup: async () => {
              await removeJavaArgfile(argfile)
            },
          }
        },
        start: async (startRequest) => {
          const runRequest: DevRunRequest & InitialLogRequest = {
            label: startRequest.label,
            kind: startRequest.kind,
            module: startRequest.module,
            ...(startRequest.entryPoint === undefined ? {} : { entryPoint: startRequest.entryPoint }),
            argv: startRequest.argv,
            // plain-launch 给的是绝对 cwd；host 的 path.resolve 会原样保留
            cwd: startRequest.cwd,
            ...(startRequest.raw === true ? { raw: true } : {}),
            // 票 08：调试身份的落盘通道（普通 Play 一般是 run，但别把模式猜死）。
            mode: request.debug === true ? 'debug' : 'run',
            ...(startRequest.expectedPort === undefined ? {} : { expectedPort: startRequest.expectedPort }),
            ...(options.configId === undefined ? {} : { configId: options.configId }),
            ...(request.env === undefined ? {} : { env: request.env }),
            // 票 04：普通 Play 的启动前编译块（没有编译时这个字段不存在）。
            ...(startRequest.initialLog === undefined ? {} : { initialLog: startRequest.initialLog }),
          }
          const started = await this.host.startRun(this.root, runRequest)
          handle = started.handle
          return { ok: started.ok, ...(started.reason === undefined ? {} : { reason: started.reason }) }
        },
        logInfo: (message) => this.host.log('info', message),
      },
      {
        root: this.root,
        configId: options.configId ?? '',
        env: request.env ?? {},
        request: {
          label: request.label,
          kind: request.kind,
          module: request.module,
          entryPoint: request.entryPoint,
          cwd: request.cwd,
          ...(request.programArgs === undefined ? {} : { programArgs: request.programArgs }),
          ...(request.jvmArgs === undefined ? {} : { jvmArgs: request.jvmArgs }),
          ...(request.expectedPort === undefined ? {} : { expectedPort: request.expectedPort }),
          ...(request.debug === true ? { debug: true } : {}),
        },
      },
    )
    if (!result.ok) {
      this.debugPorts.delete(plan.debugPort)
      return {
        ok: false,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
        // ★ 票 03：plain 路径的结构化失败同样经 DevLoopStartResult.failure 交核心。
        ...(result.failure === undefined ? {} : { failure: result.failure }),
      }
    }
    /*
     * 票 04：普通 run 也要留下启动身份 —— 之后 `attach()` 才能校验"要挂的计划是不是
     * 它启动时的那个"。
     */
    if (handle !== undefined) {
      this.releaseJdwpPortOnExit(handle, plan.debugPort)
      this.rememberLaunch(
        handle.runId,
        plan,
        request,
        this.toolchainKey(toolchain),
        options.configId,
        request.debug === true ? 'debug' : 'run',
      )
    }
    // 进程落定后删掉 argfile（进程活着时删也可能被 JVM 再读，等它退出最稳）。
    if (result.cleanup !== undefined && handle !== undefined) handle.onExit(() => void result.cleanup?.())
    return { ok: true, ...(handle === undefined ? {} : { runId: handle.runId }) }
  }

  /**
   * **给一条已经在跑的 run 打开热更新**（票 04 的核心动作；票 06 起还负责开 JDWP）。
   *
   * 不 spawn 进程：只把 watcher + 重载状态机挂到现有 `handle` 上。调用约定：
   *
   * ```ts
   * const plan = await loop.prepare(request) // 与 run 启动时同一身份
   * const result = await loop.attach(runId, handle, plan, { configId, pid })
   * // 关闭：loop.detach(runId) —— 只摘 watcher，进程照跑
   * ```
   *
   * 计划一致性：用与 run 启动时**完全相同**的 plan key
   * （`root|module|entryPoint|label|toolchain`）校验；不一致就拒绝并说明哪一项变了。
   * 因此 run 必须是由**同一个 loop 实例**的 `start`/`startPlain` 发起过的（调用方
   * 要拿它启动时的那份 `DevStartRequest` 去 `prepare()`）；没有启动留档的 run 一律
   * 拒绝，而不是拿一份猜出来的计划硬挂。
   *
   * **宿主重启后的接管**（`options.adopt`）：留档只在宿主内存里，重启后 JVM 还在跑
   * 但留档没了。调用方若提供**落盘事实**（`RunRecord.dev` 的身份 + `RunRecord.argv`），
   * 这里会先逐项校验（module / 主类 / label / java 可执行文件 / argv 里的主类与
   * JDWP 端口），一致才重新登记留档并继续 attach；任何一项不一致都拒绝并列出差异。
   * 不传 `adopt` 时行为不变（一律拒绝）。
   *
   * 校验通过后会话里用降级计划：普通 run 的 argv 关掉了 devtools 自动重启、也没加载
   * JBR/JRebel agent，所以 attach 会话只能做 JDI 方法体热替换；结构 / 资源变化
   * 明确拒绝（`not-hot-swappable`），**不杀进程**（票 04 / D9）。
   *
   * **票 06 的 JDWP 开启**：普通 run 的 JVM 用 `onjcmd=y` 预装了 JDWP（不监听）。
   * attach 先对 pid 执行 `jcmd <pid> VM.start_java_debugging`，用**实际端口**建会话；
   * 没有 pid / jcmd 失败都返回 `ok:false` + 可读原因（状态条直接展示），绝不假装开启。
   * @param runId - 要挂的 run id。
   * @param handle - 该 run 的进程句柄（由宿主运行实例适配而来）。
   * @param plan - 这条 run 的热更新计划（`prepare()` 产出）。
   * @param options - 运行配置 id（日志展示）+ 目标 pid（缺省读 `handle.pid`）
   *   + 宿主重启后重建留档用的启动身份证据（`adopt`）。
   * @returns 挂上后的状态，或被拒绝的可读原因。
   */
  async attach(
    runId: string,
    handle: DevProcessHandle,
    plan: DevPlan,
    options: DevAttachOptions = {},
  ): Promise<DevAttachResult> {
    if (runId.trim() === '') return { ok: false, reason: 'Hot reload needs the run id of an existing run.' }
    if (handle.runId !== runId) {
      return { ok: false, reason: `The process handle belongs to run ${handle.runId}, not ${runId}.` }
    }
    const adopt = options.adopt
    let launch = this.launched.get(runId)
    if (launch === undefined && adopt === undefined) {
      return {
        ok: false,
        reason: `Run ${runId} was not started by this dev loop (or its launch record was released); start it from a Java run configuration first.`,
      }
    }
    if (this.sessions.has(runId)) {
      return { ok: false, reason: `Hot reload is already attached to run ${runId}.` }
    }
    if (!handle.live) {
      return { ok: false, reason: `The process for run ${runId} is not running.` }
    }

    let call: JvmBuildCall
    try {
      call = await this.buildCall()
    } catch (cause) {
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }
    const toolchain = call.toolchain
    const toolchainKey = this.toolchainKey(toolchain)
    if (launch === undefined && adopt !== undefined) {
      /*
       * 宿主重启后的接管：留档只活在宿主内存里，进程却还在跑。用调用方给的落盘
       * 身份重建留档 —— 先逐项校验，对不上就拒绝并说明差异（不猜、不硬挂）。
       */
      const adopted = this.adoptedLaunch(runId, plan, toolchainKey, adopt)
      if (typeof adopted === 'string') {
        return { ok: false, code: 'launch-identity-mismatch', reason: adopted }
      }
      launch = adopted
      /*
       * 留档当场重建：宿主重启后的接管必须能被复用（detach 后再次 attach 不再
       * 需要证据；attach 校验也按这份计划身份走）。票 04 之前这里还会在 attach
       * 成功后把留档换成"会话计划"，那只是为了结构变化重启 —— 现在不需要了。
       */
      this.launched.set(runId, adopted)
    }
    if (launch === undefined) {
      // 上面两个分支已经保证了有值；这里只为类型收窄（行为不可达）。
      return {
        ok: false,
        reason: `Run ${runId} was not started by this dev loop; start it from a Java run configuration first.`,
      }
    }
    const mismatch = this.describePlanMismatch(launch, plan, toolchainKey, runId)
    if (mismatch !== undefined) return { ok: false, reason: mismatch }

    /*
     * 票 06/08：普通 run 的 JVM 是带 `onjcmd=y` 预装的 —— agent 已加载但**没有监听**。
     * 开热更新 = 先 `jcmd <pid> VM.start_java_debugging` 拿到真实端口，再用 JDI
     * redefine。pid 由 handle 或 options 提供；都没有就无法开启：明确拒绝并给出
     * 可读原因，**不建一个连不上的会话假装开启**（验收要求）。
     */
    let pid = handle.pid ?? options.pid
    if (pid === undefined && options.allowPidLookup === true) {
      /*
       * 票 08 的 pid 兜底：raw `java @argfile` 启动没有 "echo pid" 的壳，宿主拿不到
       * pid。启动计划里有主类 + 启动时定死的 JDWP 端口（`address=127.0.0.1:<port>`，
       * 每个 run 唯一），据此在进程表里认出目标 JVM；认不出就照旧返回 missing-pid。
       */
      pid = await this.lookupRunPid(launch.plan)
      this.host.log(
        'info',
        pid === undefined
          ? `hot reload attach id=${runId}: pid lookup failed (main=${launch.plan.mainClass} jdwp=${String(launch.plan.debugPort)})`
          : `hot reload attach id=${runId}: pid resolved by plan identity pid=${String(pid)}`,
      )
    }
    const jdwp = await this.activateJdwp(launch.plan.javaPath, pid, launch.plan.debugPort)
    if (!jdwp.ok) {
      return {
        ok: false,
        ...(jdwp.code === undefined ? {} : { code: jdwp.code }),
        reason:
          `Hot reload could not be enabled for run ${runId}: ${jdwp.error ?? jdwp.code ?? 'JDWP did not start'}. ` +
          'The process is still running; hot reload stays off (nothing is faked).',
      }
    }
    // 端口以 jcmd 报回来的实际地址为准（启动参数里定死的端口正常就是它）。
    const debugPort = jdwp.port ?? launch.plan.debugPort
    const jdwpWarnings: DevWarning[] = []
    if (jdwp.alreadyActive === true) {
      jdwpWarnings.push({
        code: 'jdwp-already-active',
        message: `JDWP was already listening on 127.0.0.1:${String(debugPort)}; hot reload reuses that listener.`,
      })
    }
    if (debugPort !== launch.plan.debugPort) {
      jdwpWarnings.push({
        code: 'jdwp-port-mismatch',
        message:
          `The preloaded JDWP listener reported 127.0.0.1:${String(debugPort)} instead of the launch port ` +
          `${String(launch.plan.debugPort)}; hot reload uses the reported port.`,
      })
    }

    const configId =
      options.configId === undefined || options.configId === '' ? launch.configId : options.configId
    /*
     * 票 08 的落盘启动模式：这里只用于日志（票 04 起 attach 会话不再整进程重启，
     * 所以也不再需要把 mode 带进替代进程的启动请求）。
     */
    const mode: DevRunMode = options.mode ?? launch.mode ?? 'run'
    /*
     * 普通 run 的进程不是 dev 启动：devtools 自动重启是关的，JBR 增强重定义/
     * JRebel agent 也没加载。会话计划降级为 jdi。
     *
     * ★ 票 04 / D9：attach 会话**没有** restart 回调（下面不传 `restart`），
     *   因此 `canRestartProcess` 恒为 false：结构变化 / 资源变化由决策表落成
     *   `not-hot-swappable` 的显式拒绝，进程不会被保存动作杀掉。
     */
    const sessionPlan: DevPlan = { ...plan, debugPort, devtools: false, strategy: 'jdi' }
    const initial: DevState = {
      runId,
      label: sessionPlan.label,
      bootModule: sessionPlan.bootModule,
      mainClass: sessionPlan.mainClass,
      command: `${sessionPlan.javaPath} (already running)`,
      phase: 'starting',
      strategy: sessionPlan.strategy,
      debugEndpoint: jdwpEndpointOf(sessionPlan.debugPort),
      watchedModules: [],
      warnings: [...sessionPlan.warnings, ...jdwpWarnings],
      message: 'Attaching hot reload to the running process…',
    }
    const session = new DevSession(
      {
        host: this.host,
        settings: this.settings(),
        root: this.root,
        plan: sessionPlan,
        request: launch.request,
        handle,
        initial,
        toolchain,
        log: {
          info: (message) => this.host.log('info', message),
          warn: (message) => this.host.log('warn', message),
          debug: (message) => this.host.log('info', message),
        },
        ...(this.reloadPorts === undefined ? {} : { reloadPorts: this.reloadPorts }),
        // 票 11：attach 会话的保存重编译同样经构建端口。
        build: call,
        // ★ 票 04：不给 restart 回调 —— attach 会话不能整进程重启（D9/D10）。
      },
      this.triggerFileOf(sessionPlan),
    )
    this.sessions.set(runId, session)
    void session.start()
    this.host.log(
      'info',
      `hot reload attach id=${runId} module=${sessionPlan.bootModule} main=${sessionPlan.mainClass} ` +
        `pid=${String(pid)} jdwp=${String(sessionPlan.debugPort)} already=${String(jdwp.alreadyActive === true)} ` +
        `strategy=${sessionPlan.strategy} config=${configId ?? '(none)'} mode=${mode}`,
    )
    return { ok: true, state: session.status() }
  }

  /**
   * **关闭某条 run 上的热更新**（票 04）。
   *
   * 只摘 watcher + 让会话停止接收变化：**不杀进程、不碰句柄** —— 进程属于那条
   * run，关热更新不能让用户的 run 跟着消失。关掉后重新 `attach` 仍可再开。
   * @param runId - 要摘掉的 run id。
   * @returns 结果；没有挂着的会话时为可读失败。
   */
  detach(runId: string): DevDetachResult {
    const session = this.sessions.get(runId)
    if (session === undefined) return { ok: false, reason: `Hot reload is not attached to run ${runId}.` }
    this.sessions.delete(runId)
    if (this.legacyRunId === runId) this.legacyRunId = undefined
    session.stopWatching()
    this.host.log('info', `hot reload detach id=${runId}`)
    return { ok: true }
  }

  /** 手动「重新编译」：默认旧路径的会话（双轨兼容），也可指定某条 run。 */
  async reload(runId?: string): Promise<DevReloadResult> {
    const session = runId === undefined ? (this.legacySession() ?? this.onlySession()) : this.sessions.get(runId)
    if (session === undefined) {
      return {
        ok: false,
        reason:
          runId === undefined
            ? 'No dev session is running for this workspace.'
            : `Hot reload is not attached to run ${runId}.`,
      }
    }
    const result = await session.reload()
    return { ...result, state: session.status() }
  }

  /** 停止旧路径的 dev 会话（进程 + watcher）；attach 的会话归 run 自己停。 */
  async stop(): Promise<DevStopResult> {
    const session = this.legacySession()
    if (session === undefined) return { ok: false, reason: 'No dev session is running for this workspace.' }
    const clean = await session.stop()
    this.dropLegacySession()
    return clean
      ? { ok: true }
      : { ok: true, reason: 'The process did not exit within the grace period and was killed' }
  }

  /**
   * 当前 dev 状态（旧端点用）。
   *
   * 双轨语义：旧路径有会话就以它为准（老 UI 行为不变）；没有旧会话但只挂着一条
   * run 时返回那条的（阶段 2 过渡期旧「重新编译」端点仍可用）。多条时 null。
   */
  state(): DevState | null {
    return (this.legacySession() ?? this.onlySession())?.status() ?? null
  }

  /**
   * 某条 run 上的 dev 状态（按 runId 查；票 05/06 接线用）。
   * @param runId - run id。
   * @returns 状态；没挂热更新时 undefined。
   */
  stateOf(runId: string): DevState | undefined {
    return this.sessions.get(runId)?.status()
  }

  /** 释放：停旧会话、摘 attach 会话的 watcher、清缓存。 */
  dispose(): void {
    const legacy = this.legacySession()
    const attached = [...this.sessions.values()].filter((session) => session !== legacy)
    this.sessions.clear()
    this.legacyRunId = undefined
    this.launched.clear()
    this.plans.clear()
    this.debugPorts.clear()
    // 旧 devStart 会话拥有进程：保持原语义停掉。
    if (legacy !== undefined) void legacy.stop()
    // attach 会话的进程属于 run：只摘 watcher，不替运行层杀进程。
    for (const session of attached) session.stopWatching()
  }

  /**
   * 宿主重启后：用调用方提供的**落盘启动身份**重建留档（attach 的接管路径）。
   *
   * 校验规则（任何一项不一致都拒绝，并列出差异）：
   * 1. 身份字段：`bootModule` / `mainClass` / `label` 必须与当前计划完全一致
   *    （计划是调用方按 run 记录 `prepare()` 出来的；这里再对一遍，防止调用方
   *    拿错 run 的证据来硬挂）；
   * 2. java 可执行文件：`argv[0]` 必须等于计划里的 `javaPath`（工具链换了就拒绝）；
   * 3. 不支持 `@argfile` 的兜底 argv：还必须能在 argv 里认出主类与 JDWP 端口
   *    （`address=127.0.0.1:<port>`），否则同样拒绝；
   * 4. JDWP 端口：优先用证据里的（端口按 run 分配，可能不是当前配置的首选端口）。
   *
   * 通过的证据变成一份最小启动请求 + 留档：`request.jvmArgs/programArgs/env` 在
   * 落盘记录里不存在，所以这份重建的请求只用于会话身份（attach / 日志）——
   * 票 04 起 attach 会话不再整进程重启，因此没有"重启时参数退回缺省"的降级了。
   * @param runId - run id（报错文案用）。
   * @param plan - 当前计划（`prepare()` 产出）。
   * @param toolchainKey - 当前工具链指纹。
   * @param evidence - 调用方给的落盘启动身份。
   * @returns 重建好的留档；校验失败时是可读原因（含差异）。
   */
  private adoptedLaunch(
    runId: string,
    plan: DevPlan,
    toolchainKey: string,
    evidence: DevAdoptEvidence,
  ): JvmLaunchedRun | string {
    const missing: string[] = []
    if (evidence.bootModule.trim() === '') missing.push('module')
    if (evidence.mainClass.trim() === '') missing.push('main class')
    if (evidence.label.trim() === '') missing.push('label')
    if (evidence.argv.length === 0) missing.push('argv')
    if (missing.length > 0) {
      return (
        `Hot reload cannot adopt run ${runId}: the launch identity evidence is incomplete ` +
        `(missing ${missing.join(', ')}). Start the run again with the current configuration, then enable hot reload.`
      )
    }

    const diffs: string[] = []
    if (evidence.bootModule !== plan.bootModule) diffs.push(`module "${evidence.bootModule}" → "${plan.bootModule}"`)
    if (evidence.mainClass !== plan.mainClass) diffs.push(`main class "${evidence.mainClass}" → "${plan.mainClass}"`)
    if (evidence.label !== plan.label) diffs.push(`label "${evidence.label}" → "${plan.label}"`)
    const argvJava = evidence.argv[0] ?? ''
    if (!sameJavaExecutable(argvJava, plan.javaPath)) {
      diffs.push(`java executable "${argvJava}" → "${plan.javaPath}"`)
    }
    const debugPort = evidence.debugEndpoint?.port ?? plan.debugPort
    if (!isTcpPort(debugPort)) {
      diffs.push(`JDWP port ${String(evidence.debugEndpoint?.port ?? plan.debugPort)} is not a valid TCP port`)
    }
    /*
     * `java @argfile` 形态：命令行里只有 java 与 @ 文件，主类/端口在 argfile 里。
     * argfile 路径来自 argv，但进程活着期间文件可能已被清掉 / 在临时目录里 ——
     * 不读它（读不到就变成猜）。身份以落盘 dev 字段 + java 可执行文件为准。
     */
    if (!isArgfileArgv(evidence.argv)) {
      const argvMain = inlineJavaMainOf(evidence.argv)
      if (argvMain === undefined) {
        diffs.push('argv is not a recognizable Java launch (no `-cp` main-class pair)')
      } else if (argvMain !== plan.mainClass) {
        diffs.push(`argv main class "${argvMain}" → "${plan.mainClass}"`)
      }
      const jdwpArg = evidence.argv.find((arg) => arg.startsWith('-agentlib:jdwp='))
      const argvPort = jdwpArg === undefined ? undefined : debugPortOfArg(jdwpArg)
      if (argvPort === undefined) {
        diffs.push('argv has no preloaded JDWP agent argument (the JVM cannot be enabled for hot reload)')
      } else if (argvPort !== debugPort) {
        diffs.push(`argv JDWP port "${String(argvPort)}" → "${String(debugPort)}"`)
      }
    }
    if (diffs.length > 0) {
      return (
        `Hot reload cannot adopt run ${runId}: its recorded launch identity does not match the current plan ` +
        `(${diffs.join('; ')}). Start the run again with the current configuration, then enable hot reload.`
      )
    }

    const request: DevStartRequest = {
      label: plan.label,
      // 接管只用于会话身份（不 spawn 进程）：记录种类取通用值，不带构建工具标识。
      kind: 'custom',
      module: plan.bootModule,
      entryPoint: plan.mainClass,
      cwd: plan.bootModule,
    }
    this.host.log(
      'info',
      `hot reload adopt id=${runId} module=${plan.bootModule} main=${plan.mainClass} ` +
        `java=${plan.javaPath} jdwp=${String(debugPort)} (launch record rebuilt from the persisted dev state)`,
    )
    return {
      plan: { ...plan, debugPort },
      request,
      planKey: this.planKeyOf(plan, toolchainKey),
      toolchainKey,
    }
  }

  /**
   * 校验 attach 的计划是不是这条 run 启动时的那个。
   *
   * 用同一条 key 拼法分别算两侧，相等才放行；不等时逐项报差异，让用户知道是
   * 改了运行配置（module/entryPoint/label）还是换了 JDK/构建工具（toolchain）。
   * @param launch - run 的启动留档。
   * @param plan - 要挂的计划。
   * @param toolchainKey - 当前工具链指纹。
   * @param runId - run id（报错文案用）。
   * @returns 不一致时的可读原因；一致时 undefined。
   */
  private describePlanMismatch(
    launch: JvmLaunchedRun,
    plan: DevPlan,
    toolchainKey: string,
    runId: string,
  ): string | undefined {
    if (launch.planKey === this.planKeyOf(plan, toolchainKey)) return undefined
    const diffs: string[] = []
    if (launch.plan.bootModule !== plan.bootModule) diffs.push(`module "${launch.plan.bootModule}" → "${plan.bootModule}"`)
    if (launch.plan.mainClass !== plan.mainClass) diffs.push(`main class "${launch.plan.mainClass}" → "${plan.mainClass}"`)
    if (launch.plan.label !== plan.label) diffs.push(`label "${launch.plan.label}" → "${plan.label}"`)
    if (launch.toolchainKey !== toolchainKey) diffs.push(`toolchain "${launch.toolchainKey}" → "${toolchainKey}"`)
    return (
      `Hot reload cannot attach to run ${runId}: its plan no longer matches the launch identity ` +
      `(${diffs.join('; ') === '' ? 'unknown difference' : diffs.join('; ')}). ` +
      'Restart the run with the current configuration, then enable hot reload.'
    )
  }
}

/** 输出尾部（错误原因用）。 */
function tailText(text: string, max = 800): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max)
}

/**
 * 端口是否是合法的 TCP 端口（1..65535）。
 * @param port - 端口。
 * @returns 合法时 true。
 */
function isTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535
}

/**
 * 两个 java 可执行文件是不是同一个（启动留档校验用）。
 *
 * 规则刻意保守（"不猜"）：完全相同的字符串直接通过；两个都是绝对路径时按
 * 平台规范化后比较（Windows 大小写不敏感）；一个绝对一个裸命令名（或两个不同的
 * 裸命令名）一律判不同 —— 裸命令名要比较就得解 PATH，那属于猜。
 * @param left - 一方的 java 可执行文件。
 * @param right - 另一方的 java 可执行文件。
 * @returns 同一工具链的 java 时 true。
 */
function sameJavaExecutable(left: string, right: string): boolean {
  if (left === '' || right === '') return false
  if (left === right) return true
  const leftAbs = path.isAbsolute(left)
  const rightAbs = path.isAbsolute(right)
  if (leftAbs !== rightAbs || !leftAbs) return false
  const a = path.normalize(left)
  const b = path.normalize(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * 启动 argv 是不是 `java @argfile` 形态（dev / plain 启动的常态）。
 * @param argv - run 记录里的 argv。
 * @returns 是 @argfile 形态时 true。
 */
function isArgfileArgv(argv: readonly string[]): boolean {
  return argv.length === 2 && (argv[1]?.startsWith('@') ?? false)
}

/**
 * 从命令行兜底形态的 argv 里取主类（`-cp <classpath> <mainClass>`）。
 * @param argv - run 记录里的 argv。
 * @returns 主类；argv 不认识时 undefined。
 */
function inlineJavaMainOf(argv: readonly string[]): string | undefined {
  const cp = argv.indexOf('-cp')
  return cp < 0 ? undefined : argv[cp + 2]
}

/**
 * 从 `-agentlib:jdwp=...` 启动参数里取回环端口。
 * @param arg - JDWP agent 启动参数。
 * @returns 端口；参数里没有 `address=127.0.0.1:<port>` 时 undefined。
 */
function debugPortOfArg(arg: string): number | undefined {
  const match = /(?:^|,)address=127\.0\.0\.1:(\d+)(?:,|$)/u.exec(arg)
  if (match?.[1] === undefined) return undefined
  const port = Number(match[1])
  return isTcpPort(port) ? port : undefined
}

/**
 * Java 的调试端点（ADR-0033 第 7 条）。
 *
 * JDWP 只监听回环 TCP：宿主与语言插件都按这条事实填 `DevState.debugEndpoint`，
 * 核心只把端点交给适配器，不再读任何 JDWP 字段。端口来自计划里启动时定死的值
 * （`address=0` 拿不回真实端口），由 `jcmd` 报回的实际地址覆盖时也走这里。
 *
 * @param port - JDWP 端口。
 * @returns 调试端点。
 */
function jdwpEndpointOf(port: number): DebugEndpoint {
  return { transport: 'tcp', host: '127.0.0.1', port }
}
