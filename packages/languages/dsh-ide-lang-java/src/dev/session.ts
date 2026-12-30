/**
 * **Java dev loop：开发模式状态机**（票 13b 从 core 整体迁入）。
 *
 * 一次「保存」的流水线：
 *
 * ```
 * watcher 防抖 -> 只编译那个模块 -> 拍 .class / 资源快照 -> diff
 *   ├─ 类没变、资源也没变 -> 空保存：完全静默（回 watching，不决策、不 warning）
 *   ├─ 类没变、只改了 yml/xml -> 资源：devtools 上下文重启 / JRebel 热重载；
 *   │     不能重启的注意实例只留一条「需要重跑」提示（不是失败，工具栏保持开）
 *   ├─ 有类变化 -> JDI redefineClasses
 *   │     ├─ 成功 -> 不重启（方法体热替换）
 *   │     ├─ 失败（结构变了） -> devtools 会话：touch trigger 容器重启
 *   │     │                     普通运行的 attach 会话：明确拒绝（进程保持）
 *   │     └─ 失败（连不上 / 类未加载 / 选错模块） -> 分类上报，不静默升级成重启
 *   └─ 编译失败 -> 进程保持，状态标 compile-error
 * ```
 *
 * ★ 热替换和容器重启的**唯一开关**是 DevTools 的 trigger-file：
 *   设了它之后，classpath 变化本身不会触发重启，只有 touch 它才会。
 *   所以 JDI 成功时我们**不碰** trigger，失败时才碰。
 *
 * ★ 票 04 / D9：普通运行实例上的热更新是 attach 上来的能力，它**没有**整进程
 *   重启能力（`DevSessionOptions.restart` 缺席）。结构变化只能落成
 *   `not-hot-swappable` 的显式拒绝（warning + failed 状态），绝不偷偷杀进程；
 *   资源变化**不是失败** —— 它只需要重跑，留一条提示并保持 watching。
 *
 * 与 core 的边界：进程/日志/停止/重启都经 `DevProcessHandle`（`run.host` 的
 * 通用 run-instance 能力），本文件不 import 任何 core 类型。
 */
import { promises as fs } from 'node:fs'
import type {
  DevProcessHandle,
  DevPlan,
  DevReloadState,
  DevRuntimeHost,
  DevSettings,
  DevStartRequest,
  DevState,
  DevToolchain,
} from '../contracts.js'
import {
  changedClasses,
  changedResources,
  classesDir,
  resourcesDir,
  snapshotClasses,
  snapshotResources,
  type ClassFingerprint,
  type ResourceFingerprint,
} from '../build/compile-files.js'
import type { JvmBuildCall } from './build-port.js'
import { javacCommand } from './jvm-commands.js'
import { resolveBuildUnit } from './plan.js'
import {
  classifyRedefineFailure,
  redefineClasses,
  summarizeUnloadedClasses,
  type RedefineContext,
} from './redefine-tool.js'
import { decideReload, type ReloadDecision, type ReloadDecisionInput } from './reload-decision.js'
import {
  performReload,
  type RedefineOutcome,
  type ReloadPorts,
  type SharedClassDefinition,
  type SharedRedefineChannel,
} from './reload-ports.js'
import { startWatcher, type WatcherHandle } from './watcher.js'

/** 一次 Started 日志的判定。 */
const STARTED = /(?:Started\s+.*\s+in\s+[\d.]+\s+seconds|Tomcat started on port|Netty started on port)/u

/** 等 DevTools 重启完成的上限。 */
const RESTART_TIMEOUT_MS = 90_000

/**
 * 「资源变化、但这条实例不能重启」的提示码（稳定值，界面 / 排查只读 code）。
 *
 * ★ **不是失败**：资源变化既不能 JDI 就地替换、也不该把普通运行的进程杀掉；
 *   它需要的是用户重跑这条实例。所以只留一条提示、阶段保持 `watching`，
 *   绝不写 `failed` 的 `lastReload`（那会把工具栏刷成红色的「热更新：失败」）。
 */
const RESOURCE_NEEDS_RESTART = 'hot-reload-resource-needs-restart'

/** 插件侧的日志面（由 loop 转接 core 的 `DevRuntimeHost.log`）。 */
export interface DevSessionLog {
  info(message: string): void
  warn(message: string): void
  debug(message: string): void
}

/** 启动开发模式会话的参数。 */
export interface DevSessionOptions {
  /** 核心的通用能力面（编译 spawn / JDI 小工具）。 */
  readonly host: DevRuntimeHost
  readonly settings: DevSettings
  readonly root: string
  readonly plan: DevPlan
  readonly request: DevStartRequest
  /** 已经起好的进程句柄（由 loop 经 `host.startRun` 拿到）。 */
  readonly handle: DevProcessHandle
  /** 初始 dev 状态（loop 把计划里的 warning/strategy/command 都填好了）。 */
  readonly initial: DevState
  readonly log: DevSessionLog
  /**
   * 按本工作区解析出的工具链（票 03）。
   *
   * ★ 保存后的重新编译必须用它：否则"项目配了 JDK 21、改完代码用宿主 JDK 17
   * 编译"—— 编译能过但类版本不对，热替换当场 `UnsupportedClassVersionError`。
   */
  readonly toolchain?: DevToolchain
  /**
   * 构建调用面（票 11）：保存后的重新编译经端口完成。
   *
   * 缺失 = 宿主没给构建端口（旧宿主 / 没有构建工具的测试）：会话仍能 attach /
   * 重定义，但保存触发的重新编译会给出可读失败原因，而不是偷偷跑某个构建命令。
   */
  readonly build?: JvmBuildCall
  /**
   * 没有 devtools 时，结构变更 / 资源变更的兜底：冷启动一个新进程。
   *
   * ★ **只有旧 `devStart` 会话提供它**（进程由那个会话自己起的，它拥有
   *   `host.startRun`）。普通运行实例的 attach 会话**永远不提供** —— 进程属于
   *   那条 run，保存动作不许杀它（票 04 / D9）。没有这个回调时，结构 / 资源
   *   变化落成 `not-hot-swappable` 的显式拒绝。
   */
  readonly restart?: (state: DevState) => Promise<DevProcessHandle | undefined>
  /**
   * 热更新动作端口的**测试注入**（票 10 / D-B4-2）。
   *
   * 生产环境不传：`DevSession` 用真实的 JDI 重定义 / devtools 触发文件 /
   * 整进程重启。测试传 fake，断言"决策 → 调用了哪个端口"的序列。
   */
  readonly reloadPorts?: Partial<ReloadPorts>
  /** 是否启用文件监听 + 保存自动编译/重载（票 10）。 */
  readonly watch?: boolean
}

/** 开发模式会话。 */
export class DevSession {
  private readonly options: DevSessionOptions
  private state: DevState
  private watcher: WatcherHandle | undefined
  private readonly triggerFile: string
  private busy = false
  private pendingModule: string | undefined
  private closed = false
  private finished = false
  /** 正在冷启动替代进程：期间旧进程的退出事件要忽略。 */
  private restarting = false
  private handleValue: DevProcessHandle
  private offExit: () => void
  /** 当前要重定义的类（决策执行时用；由 compileAndReload 写入）。 */
  private changedForReload: ReturnType<typeof changedClasses> | undefined
  /**
   * 本次变化来自哪个模块（工作区相对；票 04 分类"编译模块不在运行实例 classpath
   * 上"要用它算 `target/classes` 路径）。
   */
  private changedModule: string | undefined

  /**
   * @param options - 会话参数。
   * @param triggerFile - DevTools 的 trigger 文件（由 classpath 准备阶段算好）。
   */
  constructor(options: DevSessionOptions, triggerFile: string) {
    this.options = options
    this.triggerFile = triggerFile
    this.handleValue = options.handle
    this.state = options.initial
    this.handleValue.patchDev(this.state)
    this.offExit = this.bindExit()
  }

  /**
   * 订阅当前进程的退出事件。
   *
   * 进程自己退出（启动失败 / 手动 kill / 端口冲突）时，把监听收掉并把状态
   * 落定。不这么做的话，watcher 会一直跑，下一次保存去编译一个已经死掉的进程。
   * @returns 取消订阅。
   */
  private bindExit(): () => void {
    return this.handleValue.onExit(() => {
      if (this.finished || this.restarting) return
      const status = this.handleValue.status()
      if (status.status !== 'stopped' && status.status !== 'failed') return
      this.finished = true
      this.watcher?.close()
      this.watcher = undefined
      /*
       * 失败文本由运行实例负责（票 01）：`RunInstance.onExit` 现在会带上
       * 「实际命令行 + 最后一段输出」，所以这里**不再**自己追加日志尾巴 ——
       * 否则同一段 800 字符会在状态里出现两次。真正的原因
       * （NoClassDefFoundError / 端口占用 / 配置错误）已经在 failure 里了。
       */
      const failure = status.failure ?? 'The application process exited.'
      this.setState({
        phase: status.status === 'failed' ? 'failed' : 'stopped',
        message: failure,
      })
    })
  }

  /** 当前状态（快照）。 */
  status(): DevState {
    return this.state
  }

  /** 当前关联的 run id（冷启动兜底后会换成新的）。 */
  get runId(): string {
    return this.handleValue.runId
  }

  /**
   * 启动 watcher。
   *
   * 进程已经由 loop 起好，这里只负责"监听 + 状态"。
   * @returns 完成信号。
   */
  async start(): Promise<void> {
    if (this.options.watch === false) {
      // 不监听：进程照常跑，重载只能手动（票 10 的测试/手动模式）。
      this.setState({ phase: 'running', message: 'Running without file watching.' })
      return
    }
    try {
      this.watcher = await startWatcher({
        host: this.options.host,
        root: this.options.root,
        modules: this.watchedModuleDirs(),
        debounceMs: this.options.settings.devDebounceMs,
        onChange: (module) => this.handleChange(module),
        onWarning: (message) => this.addWarning('watch-limit', message),
      })
      // watcher 启动这几秒里进程可能已经挂了：别再把状态改成「监听中」。
      if (this.finished || !this.handleValue.live) {
        this.watcher.close()
        this.watcher = undefined
        return
      }
      this.setState({
        phase: 'watching',
        watchedModules: this.watcher.watchedModules,
        message: 'Watching source changes.',
      })
    } catch (cause) {
      this.addWarning('watch-failed', `Could not watch source directories: ${String(cause)}`)
      this.setState({ phase: 'running', message: 'Running without file watching.' })
    }
  }

  /** 监听哪些模块（boot + 所有 reactor 模块，去重）。 */
  private watchedModuleDirs(): string[] {
    const dirs = new Set<string>([this.options.plan.bootModule])
    for (const module of this.options.plan.modules) dirs.add(module.dir)
    return [...dirs]
  }

  /** 文件变化（watcher 已经防抖）。 */
  private handleChange(module: string): void {
    if (this.closed) return
    if (this.busy) {
      // 合并：同一次编译期间只记最后一个模块；编译完再跑
      this.pendingModule = module
      return
    }
    this.startCompile(module)
  }

  /**
   * 起一次「编译 → 热替换 / 重启」，并**保证异常不会逃出去**。
   *
   * ⚠️ `void this.compileAndReload(...)` 看着无害，但 Node 对**未处理的 Promise
   * rejection** 的默认处置是让进程退出：用户按一次 `Ctrl+S` 触发一次编译，只要
   * 链路上任何一步抛了（工具链解析、快照扫描、JDI 连接、devtools 触发文件…），
   * **整个宿主进程**就没了 —— 界面上就是"保存之后应用断开连接、一直重新连接中"。
   * 编译 / 热替换失败是可恢复的业务状态，不该升级成宿主事故。
   *
   * @param module - 工作区相对的模块目录。
   */
  private startCompile(module: string): void {
    void this.compileAndReload(module).catch((cause: unknown) => {
      const message = cause instanceof Error ? cause.message : String(cause)
      this.busy = false
      this.addWarning('hot-reload-crashed', `Hot reload was interrupted: ${message}`)
      this.setState({ phase: 'failed', message: `Hot reload failed: ${message}` })
      this.debug(`compileAndReload threw: ${message}`)
      this.drainPending()
    })
  }

  /**
   * 手动「重新编译」。
   *
   * 没指定模块时编译 boot 模块（用户最常改的就是它）；watcher 平时会自动
   * 定位到变化模块，手动按钮只是兜底。
   * @returns 结果。
   */
  async reload(): Promise<{ ok: boolean; reason?: string }> {
    if (this.closed) return { ok: false, reason: 'The dev session is closed.' }
    if (this.busy) return { ok: false, reason: 'A compile is already running.' }
    await this.compileAndReload(this.options.plan.bootModule)
    if (this.state.phase !== 'failed' && this.state.phase !== 'compile-error') return { ok: true }
    return { ok: false, ...(this.state.message === undefined ? {} : { reason: this.state.message }) }
  }

  /** 停止：先停 run，再收 watcher。 */
  async stop(): Promise<boolean> {
    if (this.closed) return true
    this.closed = true
    this.finished = true
    this.watcher?.close()
    this.watcher = undefined
    this.offExit()
    this.setState({ phase: 'stopped', message: 'Dev mode stopped.' })
    if (!this.handleValue.live) return true
    const result = await this.handleValue.stop()
    return result.ok
  }

  /**
   * 只摘掉 watcher（票 04）：**不杀进程、不 dispose 句柄**。
   *
   * 热更新从「启动方式」变成「运行态能力」之后，关闭热更新不能把用户的 run 停掉；
   * 这条路径只让会话失效（保存不再触发编译、在途编译不再重载），进程和 run 记录
   * 原样留在运行层。同时解掉 exit 订阅：句柄仍归 run 所有，我们不再替它记状态。
   * @returns 之前是否挂着 watcher。
   */
  stopWatching(): boolean {
    const watching = this.watcher !== undefined
    // 先置 closed：在途的 compileAndReload 看到它就不再执行重载动作。
    this.closed = true
    this.watcher?.close()
    this.watcher = undefined
    this.offExit()
    if (!this.finished) {
      this.setState({
        phase: this.handleValue.live ? 'running' : 'stopped',
        message: 'Hot reload is off; the process is still running.',
      })
    }
    // 之后不再接收任何事件：stopWatching 之后这个会话就是死的。
    this.finished = true
    return watching
  }

  /**
   * 决策输入里"有哪些策略可用"的部分（与具体变化类型无关）。
   * @returns 策略能力。
   */
  private reloadCapabilities(): Pick<ReloadDecisionInput, 'hasDevtools' | 'hasJbr' | 'hasJrebel' | 'canRestartProcess'> {
    return {
      hasDevtools: this.options.plan.devtools,
      hasJbr: this.options.plan.strategy === 'jbr',
      hasJrebel: this.options.plan.strategy === 'jrebel',
      canRestartProcess: this.options.restart !== undefined,
    }
  }

  /**
   * 本次变化对应的运行实例事实（票 04：分类"编译模块不在运行实例 classpath 上"）。
   * @returns 分类上下文。
   */
  private redefineContext(): RedefineContext {
    const module = this.changedModule ?? this.options.plan.bootModule
    return {
      module,
      classesDir: classesDir(this.options.root, module),
      classpathEntries: this.options.plan.classpathEntries,
      runningModule: this.options.plan.bootModule,
    }
  }

  /**
   * 把一次 redefine 失败按分类写成**可见** warning（票 04 / D11）。
   *
   * 分类 code 是稳定值（`jdwp-unreachable` / `class-not-loaded` / `module-mismatch` /
   * `vm-rejected` / `helper-failed`），warning code 用 `hot-reload-<分类>`，
   * 界面 / 排查只读 code、不解析文案。
   * @param code - 分类 code（共享通道拒绝时可能没有）。
   * @param message - 可读原因。
   */
  private warnRedefineFailure(code: string | undefined, message: string): void {
    this.addWarning(code === undefined ? 'hot-reload-redefine-failed' : `hot-reload-${code}`, message)
  }

  /**
   * 真实动作端口（可被测试注入覆盖）。
   *
   * ★ 票 07：`redefine` 的**执行端口选择**在这里 ——
   *   1. 有活的调试会话（`sharedRedefine.available()`）→ 复用它的 JDI 连接
   *      （JDWP 单连接，不能再 SocketAttach）；
   *   2. 没有调试会话 / 共享连接中途断掉 → spawn 独立 `RedefineTool`；
   *   3. 失败 → 按分类上报（票 04），由上游按新契约决策（devtools 容器重启 /
   *      普通运行的 attach 会话明确拒绝）。
   *
   * ★ 票 04：`restartProcess` 端口**只在会话自己拥有进程时**（旧 devStart 的
   *   `restart` 回调存在）才暴露 —— attach 会话连这个端口都没有，整进程重启
   *   从结构上不可达。
   *
   * @param count - 本次变化的类数（进状态/lastReload）。
   * @returns 端口。
   */
  private reloadPorts(count: number): ReloadPorts {
    const overrides = this.options.reloadPorts ?? {}
    const shared = overrides.sharedRedefine
    return {
      ...(shared === undefined ? {} : { sharedRedefine: shared }),
      redefine: async () => {
        if (overrides.redefine !== undefined) return overrides.redefine()
        const classes = this.changedForReload ?? []
        let outcome: RedefineOutcome
        if (shared !== undefined && classes.length > 0 && shared.available()) {
          const sharedResult = await this.redefineThroughDebugSession(shared, classes)
          // undefined = 共享通道不可用/中途断开：继续走下面的独立工具回落。
          if (sharedResult !== undefined) return sharedResult
        }
        const result = await redefineClasses(
          this.options.host,
          this.options.plan.javaPath,
          javacCommand(this.options.toolchain),
          this.options.plan.debugPort,
          classes,
          this.redefineContext(),
        )
        outcome = result.ok
          ? { ok: true, count: result.count, ...(result.skipped.length === 0 ? {} : { skipped: result.skipped }) }
          : {
              ok: false,
              count: result.count,
              ...(result.code === undefined ? {} : { code: result.code }),
              ...(result.error === undefined ? {} : { error: result.error }),
            }
        // 成功但跳过了未加载的类：也要可见（可能正是"编译模块不在实例 classpath 上"）。
        if (outcome.ok && (outcome.skipped?.length ?? 0) > 0) {
          const skipped = outcome.skipped ?? []
          /*
           * ★ 只留一行摘要（数量 + 前 3 个类名 + 省略号）：真机上一次保存可能有
           *   235 个类还没加载，把整份清单塞进 warning 会把用户控制台打爆。
           *
           * 分类器仍负责「编译模块压根不在实例 classpath 上」这一独立判决；
           * 其余（只是类还没被加载）直接用摘要，不套分类器的长模板。
           */
          const summary = summarizeUnloadedClasses(skipped)
          const classified = classifyRedefineFailure('not-loaded', summary, this.redefineContext())
          if (classified.code === 'class-not-loaded') {
            this.addWarning('hot-reload-class-not-loaded', summary)
          } else {
            this.warnRedefineFailure(classified.code, classified.error)
          }
        }
        return outcome
      },
      restartContainer: async () => {
        if (overrides.restartContainer !== undefined) return overrides.restartContainer()
        await this.restartContainer(count, 'Structural change; restarting the Spring context.')
      },
      // ★ 票 04 / D9：没有 restart 回调 = 没有整进程重启能力 —— 连端口都不提供。
      ...(this.options.restart === undefined
        ? {}
        : {
            restartProcess: async () => {
              if (overrides.restartProcess !== undefined) return overrides.restartProcess()
              await this.restartProcess(count, 'Structural change; restarting the application process.')
            },
          }),
    }
  }

  /**
   * 用调试会话已持有的 JDI 连接做热替换（票 07）。
   *
   * 返回 `undefined` 表示**该回落独立工具**（连接不可用/中途断了/读不到字节码）；
   * 返回结果对象表示共享通道给出了结论（成功，或 VM 明确拒绝结构变化 —— 后者
   * 不能回落独立工具，因为独立工具同样会拒绝，应按决策处理（容器重启 / 拒绝）。
   *
   * @param shared - 调试会话共享通道。
   * @param classes - 本次变化的类（`.class` 路径来自语言插件自己的 classes 目录）。
   * @returns 结论；`undefined` = 回落独立连接。
   */
  private async redefineThroughDebugSession(
    shared: SharedRedefineChannel,
    classes: ReturnType<typeof changedClasses>,
  ): Promise<RedefineOutcome | undefined> {
    let definitions: SharedClassDefinition[]
    try {
      // 跨包形状只放字节：文件路径是语言插件自己的知识，运行层不读 target/classes。
      definitions = await Promise.all(
        classes.map(async (entry) => ({ name: entry.name, bytes: await fs.readFile(entry.file) })),
      )
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      this.addWarning(
        'hot-reload-shared-connection-lost',
        `Could not read compiled classes for the shared JDI connection (${message}); falling back to a separate JDI attach.`,
      )
      this.debug(`shared redefine: read failed: ${message}; falling back to RedefineTool`)
      return undefined
    }
    try {
      const result = await shared.redefine(definitions)
      if (result.ok) {
        this.debug(
          `shared redefine: replaced ${String(result.count)} class(es) through the debug session's JDI connection`,
        )
        return {
          ok: true,
          count: result.count,
          ...(result.skipped === undefined || result.skipped.length === 0 ? {} : { skipped: result.skipped }),
        }
      }
      if (result.disconnected === true) {
        const reason = result.error ?? 'the debugger connection was lost'
        this.addWarning(
          'hot-reload-shared-connection-lost',
          `The debugger connection could not be used for hot reload (${reason}); falling back to a separate JDI attach.`,
        )
        this.debug(`shared redefine: connection lost (${reason}); falling back to RedefineTool`)
        return undefined
      }
      // VM 明确拒绝（加/删方法、改签名等结构变化）：保持原决策链路去重启。
      const error = result.error ?? 'redefine failed'
      this.debug(`shared redefine: rejected by the VM: ${error}`)
      return { ok: false, count: result.count, error }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.addWarning(
        'hot-reload-shared-connection-lost',
        `The debugger connection could not be used for hot reload (${reason}); falling back to a separate JDI attach.`,
      )
      this.debug(`shared redefine: failed (${reason}); falling back to RedefineTool`)
      return undefined
    }
  }

  /**
   * 通过构建端口重新编译一个模块（票 11）。
   *
   * 工具链 / 命令 / 重试策略全在构建工具适配器里；这里只把结果投影成会话需要的
   * 形状（`output` 保留改前 `err || out` 的语义，失败原因用适配器给的单行诊断）。
   * @param module - 工作区相对模块目录。
   * @returns 编译结果；没有构建端口时 `ok:false` + 可读原因。
   */
  private async compileWithBuildPort(module: string): Promise<{
    readonly ok: boolean
    readonly ms: number
    readonly output: string
    readonly reason?: string
  }> {
    const call = this.options.build
    if (call === undefined) {
      return {
        ok: false,
        ms: 0,
        output: '',
        reason:
          'Hot reload cannot recompile this workspace because the host did not provide a build tool port ' +
          '(no build tool plugin claims the workspace). The process is still running.',
      }
    }
    try {
      const unit = await resolveBuildUnit(call, module)
      const built = await call.build.compile(call.context, unit)
      const output = built.output ?? ''
      return {
        ok: built.ok,
        ms: built.ms,
        output,
        ...(built.reason === undefined ? {} : { reason: built.reason }),
      }
    } catch (cause) {
      return {
        ok: false,
        ms: 0,
        output: '',
        reason: `The build tool failed to compile module ${module === '' ? '(root)' : module}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }
    }
  }

  /**
   * 编译一个模块，然后按结果热替换 / 重启。
   * @param module - 工作区相对的模块目录。
   * @returns 完成信号。
   */
  private async compileAndReload(module: string): Promise<void> {
    if (this.busy || this.closed) {
      this.pendingModule = module
      return
    }
    this.busy = true
    this.setState({ phase: 'compiling', message: `Compiling ${module === '' ? '(root)' : module}…` })
    const started = Date.now()

    let before: Map<string, ClassFingerprint> = new Map()
    try {
      before = await snapshotClasses(classesDir(this.options.root, module))
    } catch {
      before = new Map()
    }
    // 资源快照与类快照同一时刻拍：一次保存可能只改 yml/xml（一个 .class 都没变）。
    let resourcesBefore: Map<string, ResourceFingerprint> = new Map()
    try {
      resourcesBefore = await snapshotResources(resourcesDir(this.options.root, module))
    } catch {
      resourcesBefore = new Map()
    }

    const compile = await this.compileWithBuildPort(module)
    const after = await snapshotClasses(classesDir(this.options.root, module)).catch(() => new Map())
    const changed = changedClasses(before, after, classesDir(this.options.root, module))
    const resourcesAfter = await snapshotResources(resourcesDir(this.options.root, module)).catch(() => new Map())
    const changedResourceFiles = changedResources(resourcesBefore, resourcesAfter, resourcesDir(this.options.root, module))

    if (!compile.ok) {
      const output = tail(compile.output) || compile.reason || 'Compile failed.'
      // 编译失败：**进程保持**（不杀），面板给出失败原因（D-B4-2）。
      const decision = decideReload({ compileOk: false, change: 'method-bodies', ...this.reloadCapabilities(), reason: output })
      this.setState({
        phase: 'compile-error',
        lastCompile: { module, ms: compile.ms, ok: false, error: output },
        message: decision.message,
      })
      this.busy = false
      this.drainPending()
      return
    }

    this.setState({
      lastCompile: { module, ms: compile.ms, ok: true },
      message: `Compiled in ${String(compile.ms)}ms.`,
    })

    this.changedForReload = changed
    this.changedModule = module

    /*
     * ① 空保存：类没变、资源也没变 —— 完全静默。
     *
     * 一次保存可能什么都没真正改变（构建工具没重写 .class、也没碰资源）。旧实现把
     * "0 个类变化"一律当成资源变化，于是在不能重启的 attach 实例上落成 failed，
     * 工具栏变成红色的「热更新：失败」，用户以为热更新坏了。空保存不决策、
     * 不留 warning、不写 lastReload —— 只把阶段放回 watching。
     */
    if (changed.length === 0 && changedResourceFiles.length === 0) {
      this.setState({ phase: 'watching' })
      this.busy = false
      this.drainPending()
      return
    }

    const change: ReloadDecisionInput['change'] = changed.length === 0 ? 'resources' : 'method-bodies'
    let decision = decideReload({ compileOk: true, change, ...this.reloadCapabilities() })

    /*
     * ② 只有资源变化、这条会话又不能重启（普通运行的 attach 实例）：不是失败。
     *
     * 资源变化本来就无法通过 JDI 就地应用；它需要的是用户重跑这条实例。旧实现
     * 按结构变化的终态拒绝处理（failed + 红色工具栏），把"一次资源保存"误报成
     * "热更新失败"。这里只留一条稳定 code 的提示，监听状态保持 watching，
     * 也不写 failed 的 lastReload。
     */
    if (change === 'resources' && decision.action === 'not-hot-swappable') {
      // 文案不带"变了几个文件"：同一句才能被 addWarning 去重，反复保存资源不刷屏。
      this.addWarning(
        RESOURCE_NEEDS_RESTART,
        'Saved changes to resource files (src/main/resources); this instance cannot apply them in place and needs a rerun to take effect. ' +
          'Hot reload is still watching; the process is still running (not restarted).',
      )
      this.setState({
        phase: 'watching',
        message: 'Resource files were saved: this instance needs a rerun for them to take effect (hot reload is still watching).',
      })
      this.busy = false
      this.drainPending()
      return
    }

    // method-bodies 先按"能就地替换"试；JDI/JBR 失败 → 重新决策成结构变化
    // （devtools 上下文重启 / 旧 devStart 的整进程重启 / 普通运行 attach 会话的拒绝）。
    let execution = await performReload(decision, this.reloadPorts(changed.length))
    if (execution.action === 'redefine' && execution.redefine !== undefined && !execution.redefine.ok) {
      const failure = execution.redefine
      const error = failure.error ?? 'redefine failed'
      // 票 04：失败先按分类可见（连不上 / 类未加载 / 模块错配 / VM 拒绝），
      // 不能只留一句宽泛的 hot-reload-fallback 就悄悄升级成重启。
      this.warnRedefineFailure(failure.code, error)
      // 失败后不再用 jrebel/jbr（它们已经试过），按 devtools / 重启能力重新决策。
      decision = decideReload({
        compileOk: true,
        change: 'structure',
        ...this.reloadCapabilities(),
        hasJbr: false,
        hasJrebel: false,
        reason: error,
      })
      // 只有真的回落到容器 / 整进程重启时才补这句历史 warning；拒绝时原因由
      // `hot-reload-not-hot-swappable` 一行说清（不重复刷屏）。
      if (decision.action === 'restart-container' || decision.action === 'restart-process') {
        this.addWarning('hot-reload-fallback', error)
      }
      execution = await performReload(decision, this.reloadPorts(changed.length))
    }

    if (execution.action === 'redefine') {
      this.setState({
        phase: 'watching',
        lastReload: {
          at: Date.now(),
          kind: 'hot-reloaded',
          count: execution.redefine?.count ?? changed.length,
          ms: Date.now() - started,
        },
        message: decision.message,
      })
    } else if (execution.action === 'not-hot-swappable') {
      /*
       * 票 04 / D9：普通运行的 attach 会话换不了类，也**不许**杀进程 —— 这是
       * 终态拒绝。必须可见：warning（D8 的"该实例输出一行"）+ failed 状态，
       * 而不是只写进状态对象、等用户事后才发现进程被重启过。
       *
       * ★ 资源变化不在这里：它在上面单独处理成「需要重跑」的提示（watching），
       *   能走到这条分支的拒绝只有结构变化（JDI 明确换不了的类）—— 红色是对的。
       */
      const reason = execution.message === '' ? decision.message : execution.message
      this.addWarning('hot-reload-not-hot-swappable', reason)
      this.setState({
        phase: 'failed',
        lastReload: {
          at: Date.now(),
          kind: 'failed',
          count: changed.length,
          ms: Date.now() - started,
          reason,
          // ★ 稳定分类 code（客户端据此本地化；不解析 reason 里的英文文案）。
          code: 'not-hot-swappable',
        },
        message: reason,
      })
      this.debug(`hot reload refused (not hot-swappable): ${reason}`)
    } else if (execution.action === 'restart-container' || execution.action === 'restart-process') {
      // 端口内部已经完成重启并 setState；这里把决策文案补到状态上，确保面板**明示
      // 「已重启」**（而不是一句含糊的 "restarting"）。
      this.setState({ ...this.state, message: decision.message })
    }

    this.busy = false
    this.drainPending()
  }

  /** 跑积压的下一次编译（同样不许把异常漏给进程，见 {@link startCompile}）。 */
  private drainPending(): void {
    const next = this.pendingModule
    this.pendingModule = undefined
    if (next === undefined || this.closed) return
    this.startCompile(next)
  }

  /**
   * 触发 DevTools 容器重启并等它起来。
   * @param count - 触发前的变更类数（展示用）。
   * @param reason - 一句说明。
   * @returns 完成信号。
   */
  private async restartContainer(count: number, reason: string): Promise<void> {
    const started = Date.now()
    this.setState({ phase: 'restarting', message: reason })
    const cursor = this.handleValue.logCursor
    try {
      await fs.utimes(this.triggerFile, new Date(), new Date())
    } catch {
      await fs.writeFile(this.triggerFile, String(Date.now()), 'utf8').catch(() => undefined)
    }
    const ok = await this.waitForStarted(cursor, RESTART_TIMEOUT_MS)
    if (ok) {
      this.setState({
        phase: 'watching',
        lastReload: {
          at: Date.now(),
          kind: 'restarted',
          count,
          ms: Date.now() - started,
        },
        message: `Spring context restarted in ${String(Date.now() - started)}ms.`,
      })
    } else {
      this.setState({
        phase: 'failed',
        lastReload: {
          at: Date.now(),
          kind: 'failed',
          count,
          ms: Date.now() - started,
          reason: 'Timed out waiting for "Started".',
          // ★ 超时不是分类失败（没有 vm-rejected 之类的稳定 code）：客户端按
          //   宿主英文文案兜底展示，不硬塞一个会误导的分类。
        },
        message: 'Timed out waiting for the Spring context to restart; check the logs.',
      })
    }
  }

  /**
   * 冷启动兜底：杀掉旧进程，让 loop 经 `host.startRun` 再起一个新的。
   *
   * ★ 票 04 / D9：**只有旧 `devStart` 会话会走到这里**（它拥有进程、持有
   *   `restart` 回调）。普通运行实例的 attach 会话没有这个回调，重载决策在
   *   `decideReload` 里就是 `not-hot-swappable`，根本不会调用这个方法。
   * @param count - 触发前的变更类数。
   * @param reason - 一句说明。
   * @returns 完成信号。
   */
  private async restartProcess(count: number, reason: string): Promise<void> {
    const restart = this.options.restart
    if (restart === undefined) {
      // 防御：端口只在有回调时暴露；走到这里说明调用方绕过了决策表。不杀进程。
      this.setState({
        phase: 'failed',
        message: 'Refusing to restart the process: this dev session has no full-process restart capability (the process is still running).',
      })
      return
    }
    const started = Date.now()
    this.restarting = true
    this.setState({ phase: 'restarting', message: reason })
    try {
      // 旧进程先停干净：端口、JDWP、文件锁都要释放
      await this.handleValue.stop().catch(() => ({ ok: false }))
      let next: DevProcessHandle | undefined
      try {
        next = await restart(this.state)
      } catch (cause) {
        this.setState({
          phase: 'failed',
          message: `The replacement process could not be started: ${cause instanceof Error ? cause.message : String(cause)}`,
        })
        return
      }
      if (next === undefined) {
        this.setState({ phase: 'failed', message: 'The replacement process could not be started.' })
        return
      }
      this.offExit()
      this.handleValue = next
      this.offExit = this.bindExit()
      this.setState({ runId: next.runId })
      if (!next.live) {
        this.setState({
          phase: 'failed',
          message: next.status().failure ?? 'The replacement process exited immediately.',
        })
        return
      }

      const ok = await this.waitForStarted(0, RESTART_TIMEOUT_MS)
      if (ok) {
        this.setState({
          phase: 'watching',
          lastReload: {
            at: Date.now(),
            kind: 'restarted',
            count,
            ms: Date.now() - started,
          },
          message: `Application restarted in ${String(Date.now() - started)}ms (no devtools; cold start).`,
        })
      } else {
        this.setState({
          phase: 'failed',
          lastReload: {
            at: Date.now(),
            kind: 'failed',
            count,
            ms: Date.now() - started,
            reason: 'Timed out waiting for "Started".',
            // ★ 超时不是分类失败：客户端按宿主英文文案兜底（见 restartContainer）。
          },
          message: 'Timed out waiting for the restarted application; check the logs.',
        })
      }
    } finally {
      this.restarting = false
    }
  }

  /**
   * 等日志里出现一条新的 Started。
   * @param cursor - 触发前的日志游标。
   * @param timeoutMs - 上限。
   * @returns 等到了为 true。
   */
  private async waitForStarted(cursor: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    let offset = cursor
    for (;;) {
      if (this.closed) return false
      const chunk = this.handleValue.readLogs(offset)
      offset = chunk.cursor
      if (STARTED.test(chunk.text)) return true
      if (Date.now() >= deadline) return false
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  /** 整体替换状态并推给客户端。 */
  private setState(patch: Partial<DevState>): void {
    const next: DevState = { ...this.state, ...patch }
    this.state = next
    if (!this.finished || next.phase === 'failed' || next.phase === 'stopped') {
      this.handleValue.patchDev(next)
    }
  }

  /** 追加一条 warning（去重）。 */
  private addWarning(code: string, message: string): void {
    if (this.state.warnings.some((warning) => warning.code === code && warning.message === message)) return
    this.setState({ warnings: [...this.state.warnings, { code, message }] })
  }

  /** 日志里带一条诊断。 */
  private debug(message: string): void {
    this.options.log.debug(`dev: ${message}`)
  }
}

/** 输出尾部。 */
function tail(text: string, max = 800): string {
  const trimmed = text.trim()
  return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max)
}
