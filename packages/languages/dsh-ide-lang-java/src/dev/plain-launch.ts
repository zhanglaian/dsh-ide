/**
 * **普通 Play 的启动编排**（票 10 / 票 13a 迁入 lang-java）。
 *
 * 13a 先用本地类型保持自包含；13b 接线时改用 shared/dev 的 `DevPlan`、
 * `DevStartRequest` 与 core 的 `DevRuntimeHost.startRun`。
 *
 * 普通 Play = 只起进程，但**不是**跳过编译：干净 checkout / 改了源码没 build 时
 * `target/classes` 不存在，直接 spawn 会 `Could not find or load main class`。
 * 编排：preparePlan -> needsCompile? -> compile（一次性，不建 watcher）-> start。
 *
 * ★ 与热更新的边界：不创建 dev session、不挂 watcher、不做 JDI/devtools 重载。
 */
import path from 'node:path'
import type { RunFailure } from '../contracts.js'
import type { InitialLogRequest } from './initial-log.js'
import { debugJdwpArg, onjcmdJdwpArg } from './jdwp-launch-args.js'
import { utf8JvmArgs } from './jvm-args.js'

/** 计划里与普通 Play 有关的最小字段（13b 换 shared DevPlan）。 */
export interface PlainLaunchPlan {
  readonly javaPath: string
  readonly mainClass: string
  readonly classpathEntries: readonly string[]
  /**
   * JDWP 端口（票 06）。
   *
   * 有值时启动参数里带预装的 JDWP（`onjcmd=y`，不监听），开热更新时再由
   * `jcmd VM.start_java_debugging` 开启。没有值时完全不带 JDWP（单测/旧行为）。
   */
  readonly debugPort?: number | undefined
}

/** 交给 run 注册表的启动请求（13b 换 shared StartRunRequest）。 */
export interface PlainLaunchRequest extends InitialLogRequest {
  readonly label: string
  readonly kind: string
  readonly module: string
  readonly entryPoint?: string | undefined
  readonly programArgs?: readonly string[] | undefined
  readonly jvmArgs?: readonly string[] | undefined
  readonly expectedPort?: number | undefined
}

/** 启动结果（13b 换 core 的 StartRunResult）。 */
export interface PlainLaunchResult {
  readonly ok: boolean
  readonly reason?: string
  /**
   * 结构化失败事实（run-failure-and-diagnostics 票 03；加法式字段）。
   *
   * 本模块不认识语言：编译失败的结构（阶段 / 码 / 命令 / 诊断）由注入的
   * `deps.compile()` 产出，这里只原样转交给 `DevLoopStartResult.failure`。
   */
  readonly failure?: RunFailure
  /** 启动成功后的清理动作（argfile 删除等；失败时调用方无需再清）。 */
  readonly cleanup?: () => Promise<void>
}

/** 运行配置里的 JVM / 程序参数。 */
export interface PlainJavaArgsOptions {
  readonly programArgs?: readonly string[] | undefined
  readonly jvmArgs?: readonly string[] | undefined
  /**
   * 是否调试启动（票 06）。
   *
   * 调试要 `suspend=y` 等调试器 attach，因此**不带** `onjcmd`；普通运行带
   * `onjcmd=y`（预装 JDWP、不监听）。两者都要求计划里有 `debugPort`。
   */
  readonly debug?: boolean | undefined
}

/**
 * 物化后的 argv。
 *
 * 默认实现直接拼命令行（`java -cp ...`）；dev loop 注入 `@argfile` 版本，
 * 让普通运行也不再把 classpath 放上命令行（ADR-0007）。
 */
export interface PlainLaunchMaterialized {
  readonly argv: readonly string[]
  /** 直接执行 argv，不套 pid 探测壳（`java @argfile` 需要）。 */
  readonly raw?: boolean
  readonly cleanup?: () => Promise<void>
}

/** 可注入的启动动作。 */
export interface PlainLaunchDeps {
  preparePlan(): Promise<PlainLaunchPlan>
  needsCompile(): Promise<boolean>
  /**
   * 启动前编译。
   *
   * 成功时把「初始日志块」一并交回来（票 04）：它会被原样转进 `deps.start` 的
   * 请求，host 造实例时种进日志开头。编译没跑（`needsCompile` 为 false）时
   * 这个函数根本不会被调用，所以**没有编译步骤 = 没有块**。
   */
  compile(): Promise<{
    readonly ok: boolean
    readonly reason?: string
    readonly initialLog?: string
    /** 失败时的结构化事实（编译器诊断 / 可复制命令），由语言侧包装好再交进来。 */
    readonly failure?: RunFailure
  }>
  /**
   * 可选：把计划和参数物化成 argv。不传就拼命令行（JDK 8 的兜底路径）。
   * @param plan - 已解析的计划。
   * @param options - JVM / 程序参数。
   * @returns 实际 argv（可能带 raw 与清理动作）。
   */
  materializeArgs?(plan: PlainLaunchPlan, options: PlainJavaArgsOptions): Promise<PlainLaunchMaterialized>
  start(
    request: PlainLaunchRequest & { readonly argv: readonly string[]; readonly cwd: string; readonly raw?: boolean },
  ): Promise<PlainLaunchResult>
  logInfo(message: string): void
}

/** 一次普通 Play 的输入。 */
export interface PlainLaunchInput {
  readonly root: string
  readonly configId: string
  readonly env: Readonly<Record<string, string>>
  readonly request: {
    readonly label: string
    readonly kind: string
    readonly module: string
    readonly entryPoint?: string | undefined
    readonly cwd: string
    readonly programArgs?: readonly string[] | undefined
    readonly jvmArgs?: readonly string[] | undefined
    readonly expectedPort?: number | undefined
    /** true = 调试启动（JDWP `suspend=y`，等调试器 attach 后再跑；票 06）。 */
    readonly debug?: boolean | undefined
  }
}

/**
 * 普通 Play 的参数表（**不含** `java` 本身）：`[-jvmArgs] -D… [JDWP] -cp <cp> 主类 [程序参数]`。
 *
 * 这份参数表既用于命令行兜底，也用于写 `@argfile` —— 两条路径的顺序必须一致。
 * 票 06：计划里有 `debugPort` 时带 JDWP 启动参数。普通运行是 `onjcmd=y`
 * （预装、不监听，开热更新时才用 jcmd 开启）；调试启动是 `suspend=y`（等 attach）。
 * @param plan - 计划。
 * @param request - 请求。
 * @returns 参数表。
 */
export function plainJavaArgsOf(
  plan: PlainLaunchPlan,
  request: PlainJavaArgsOptions,
): string[] {
  return [
    ...(request.jvmArgs ?? []),
    // ★ classpath 里可能有 spring-boot-devtools：不关掉的话 Spring Boot 自己会监听
    //   classpath 变化并重启 —— "只起进程"就不成立了。
    '-Dspring.devtools.restart.enabled=false',
    // 和 dev 启动共用同一份编码参数：漏掉这三个 -D，中文日志在 Windows 上就是乱码。
    ...utf8JvmArgs(),
    // 票 06：JDWP 与 dev 启动共用同一份拼法（jdwp-launch-args.ts）。
    ...(plan.debugPort === undefined
      ? []
      : [request.debug === true ? debugJdwpArg(plan.debugPort) : onjcmdJdwpArg(plan.debugPort)]),
    '-cp',
    plan.classpathEntries.map((entry) => entry.replaceAll('\\', '/')).join(path.delimiter),
    plan.mainClass,
    ...(request.programArgs ?? []),
  ]
}

/**
 * 普通 Play 的 argv（命令行兜底）：`java [-jvmArgs] -D… -cp <cp> 主类 [程序参数]`。
 * @param plan - 计划。
 * @param request - 请求。
 * @returns argv。
 */
export function plainJavaLaunchArgs(
  plan: PlainLaunchPlan,
  request: PlainJavaArgsOptions,
): string[] {
  return [plan.javaPath, ...plainJavaArgsOf(plan, request)]
}

/**
 * 执行一次普通 Play。
 * @param deps - 可注入动作。
 * @param input - 工作区/环境/请求。
 * @returns 启动结果。
 */
export async function runPlainLaunch(deps: PlainLaunchDeps, input: PlainLaunchInput): Promise<PlainLaunchResult> {
  let plan: PlainLaunchPlan
  try {
    plan = await deps.preparePlan()
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }

  let needsCompile = false
  try {
    needsCompile = await deps.needsCompile()
  } catch {
    needsCompile = false
  }
  /*
   * 票 04：只有**真的编译了**才有初始日志块。它为 `undefined` 时请求里不带这个
   * 字段 —— 干净日志保持干净（不能出现空标题 / 空行）。
   */
  let initialLog: string | undefined
  if (needsCompile) {
    const compiled = await deps.compile()
    if (!compiled.ok) {
      return {
        ok: false,
        reason: `The application could not be compiled before launch: ${compiled.reason ?? 'compile failed'}`,
        // ★ 票 03：结构化失败（含 javac 诊断 / 可复制命令）原样往上传，不在这里解释。
        ...(compiled.failure === undefined ? {} : { failure: compiled.failure }),
      }
    }
    initialLog = compiled.initialLog === undefined || compiled.initialLog === '' ? undefined : compiled.initialLog
  }

  const options: PlainJavaArgsOptions = {
    ...(input.request.programArgs === undefined ? {} : { programArgs: input.request.programArgs }),
    ...(input.request.jvmArgs === undefined ? {} : { jvmArgs: input.request.jvmArgs }),
    ...(input.request.debug === true ? { debug: true } : {}),
  }
  // ★ ADR-0007：优先让 loop 物化成 `java @argfile`（classpath 不进命令行）；
  //   没有 materializeArgs（JDK 8 兜底/单测）才退回拼命令行。
  let materialized: PlainLaunchMaterialized
  try {
    materialized =
      deps.materializeArgs === undefined
        ? { argv: plainJavaLaunchArgs(plan, options) }
        : await deps.materializeArgs(plan, options)
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
  const cwdAbs = input.request.module === '' ? input.root : path.join(input.root, input.request.module)
  deps.logInfo(
    `plain java launch config=${input.configId} module=${input.request.module === '' ? '(root)' : input.request.module} ` +
      `compiled=${String(needsCompile)} classpath=${String(plan.classpathEntries.length)} entries ` +
      `argfile=${materialized.raw === true ? 'yes' : 'no'} (no watcher: plain Play)`,
  )
  const started = await deps.start({
    label: input.request.label,
    kind: input.request.kind,
    module: input.request.module,
    ...(input.request.entryPoint === undefined ? {} : { entryPoint: input.request.entryPoint }),
    argv: materialized.argv,
    cwd: cwdAbs,
    ...(materialized.raw === true ? { raw: true } : {}),
    ...(input.request.expectedPort === undefined ? {} : { expectedPort: input.request.expectedPort }),
    ...(initialLog === undefined ? {} : { initialLog }),
  })
  // 启动失败时 argfile 没人会清理：当场删掉，别在临时目录里堆垃圾。
  if (!started.ok) await materialized.cleanup?.()
  return started.ok && materialized.cleanup !== undefined ? { ...started, cleanup: materialized.cleanup } : started
}
