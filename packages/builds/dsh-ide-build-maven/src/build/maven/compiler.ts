/**
 * **Java dev loop：模块级增量编译 + 「哪些 .class 真的变了」的快照**
 * （票 13b 从 core 整体迁入）。
 *
 * ## 为什么只编译变化的模块
 *
 * `mvn -pl ruoyi-system compile` 只跑一个模块，通常 1–5 秒；整仓 `mvn install`
 * 是几十秒到几分钟。开发模式的体感由这里决定。
 *
 * ## 为什么用快照而不是解析编译器输出
 *
 * Maven 的增量编译输出格式不稳定，而 `.class` 的 mtime/size 是事实。
 * 编译前拍一张、编译后再拍一张，差集就是"这次真的变了"的类 ——
 * 只把这些交给 JDI，没变的不碰。
 */
import path from 'node:path'
import type {
  DevCommandResult,
  DevRuntimeHost,
  DevSettings,
  DevToolchain,
} from '../../contracts.js'
import { absDir } from '../paths.js'
import { classesDir, hasClassFile } from '../compile-files.js'
import { runCommand, type CommandHost } from '../../dev/commands.js'
import { mavenCommand, mavenEnv, moduleArg } from './classpath.js'
import { commandLabelOf } from '@zhangzhian/dsh-ide-shared/command-line'
import { compileFailureLog, compileLogBlock } from './compile-log.js'

/**
 * 编译只需要「跑命令 + 写日志」两件事：`DevRuntimeHost` 与构建工具适配器都满足。
 *
 * 适配器（票 12）没有 dev 设置 / 运行实例，只从插件入口拿到子进程能力与上下文日志；
 * 把它收成窄面之后，编译实现只有一份。
 */
export type CompileHost = Pick<DevRuntimeHost, 'runCommand' | 'log'>

/**
 * 编译用到的配置子集。
 *
 * 适配器没有插件设置（`devMavenCommand` 等由核心 dev 配置提供，票 14 才搬），
 * 用默认值跑同一条命令；`DevSettings` 天然满足这个子集。
 */
export type CompileSettings = Pick<DevSettings, 'devMavenCommand' | 'devCompileTimeoutMs' | 'devAllowOnline'>

/**
 * 一次编译的结果。
 *
 * `reason` 是失败时给人看的**单行**诊断：实际命令行 + cwd + 模块选择方式
 * （票 01）。调用方不要再自己拼 `exit code` 之类没有信息量的短句。
 */
export interface CompileResult {
  readonly ok: boolean
  readonly ms: number
  readonly out: string
  readonly err: string
  readonly timedOut: boolean
  readonly reason?: string
  /**
   * 票 04：这次编译的**初始日志块**（见 `compile-log.ts` 的格式与界）。
   *
   * 由这里定稿（只有编译编排知道最终那一发的 argv / cwd / 选择方式 / 输出），
   * 调用方（普通 Play / 热更新启动）原样交给宿主种进实例日志 —— **不要**自己
   * 再拼一块。失败时它是「失败原因本身」（同一份字符串），调用方不要另算一份。
   * 永远不会是空串以外的东西：没有输出时也至少有可识别前缀（编译确实跑过）。
   */
  readonly initialLog: string
}

/*
 * 兼容出口（票 11）：`.class` / 资源快照与目录约定已搬到中立的
 * `build/compile-files.ts`（`dev/**` 与 Maven 适配器共用）；这里转出，测试与既有
 * 调用方的 import 路径不变。
 */
export {
  changedClasses,
  changedResources,
  classesDir,
  hasClassFile,
  resourcesDir,
  snapshotClasses,
  snapshotResources,
  type ClassFingerprint,
  type FileFingerprint,
  type ResourceFingerprint,
} from '../compile-files.js'
export { type CommandHost } from '../../dev/commands.js'

/*
 * ───────────────────── 模块校验与 `-pl` / `-f` 决策（票 01，纯函数） ─────────────────────
 *
 * 背景：运行配置里的 `run.module` 是**建配置时**从 pom 的 `<modules>` 推出来的，
 * 之后不会重新校验。真实工程里模块改名 / `git pull` 换了目录 / 手改配置之后它
 * 就过期了；此时 `mvn -pl <过期目录> compile` 得到的是一句
 * `Could not find the selected project in the reactor` —— 用户看不出是我们发错了
 * 命令。所以发命令**之前**拿当前的 reactor 模块列表校验一次：
 *
 * | 运行模块在 reactor 里 | 模块选择方式 | cwd |
 * | --- | --- | --- |
 * | 命中 | `-pl <模块目录>`（与今天完全一致） | 工作区根 |
 * | 未命中 / reactor 为空 | `-f <模块绝对路径>/pom.xml` | 该模块目录 |
 *
 * 未命中时用 `-f` 而不是删掉 `-pl`：`-f` 从模块自己的 pom 建 reactor，
 * `project.basedir` 也指向模块目录（system scope 的 `${project.basedir}` 才对）。
 */

/** 编译时把「模块」告诉 Maven 的两种方式。 */
export type ModuleSelection = 'pl' | 'f'

/**
 * 规范化工作区相对的模块目录，便于比较（**纯函数**）。
 *
 * 配置里的 `module`、pom 里 `<module>` 解析出来的 `dir` 都可能是 `a/b`、
 * `a\b`、`./a/b` 这几种写法，比较前统一成正斜杠、无尾斜杠、无 `./` 前缀。
 * @param module - 工作区相对目录（空串 = 根模块）。
 * @returns 规范化后的目录。
 */
export function normalizeModuleDir(module: string): string {
  const normalized = module
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '')
  return normalized === '.' ? '' : normalized
}

/**
 * 运行模块是否在解析出的 reactor 模块列表里（**纯函数**）。
 * @param module - 运行配置的模块（工作区相对）。
 * @param reactorDirs - `readMavenModules` 解析出的模块目录。
 * @returns 命中时为 true；列表为空一定 false。
 */
export function isModuleInReactor(module: string, reactorDirs: readonly string[]): boolean {
  const target = normalizeModuleDir(module)
  return reactorDirs.some((dir) => normalizeModuleDir(dir) === target)
}

/**
 * 模块选择方式决策（**纯函数**）：命中 → `-pl`，未命中 / 空列表 → `-f`。
 * @param module - 运行配置的模块（工作区相对）。
 * @param reactorDirs - reactor 模块列表。
 * @returns 选择方式。
 */
export function selectModuleSelection(module: string, reactorDirs: readonly string[]): ModuleSelection {
  return isModuleInReactor(module, reactorDirs) ? 'pl' : 'f'
}

/**
 * 这次编译的工作目录（**纯函数**）。
 *
 * `-pl` 的语义是「在工作的 reactor 里挑项目」，必须待在工作区根；`-f` 指向的是
 * 单个 pom，把 cwd 换到模块目录 —— 与 IDEA 以模块为 basedir 跑 Maven 时一致，
 * `${project.basedir}` 与相对输出路径（日志、上传目录）才不会错位。
 * @param root - 工作区根。
 * @param module - 模块（工作区相对）。
 * @param selection - 选择方式。
 * @returns 绝对目录。
 */
export function compileCwd(root: string, module: string, selection: ModuleSelection): string {
  return selection === 'f' ? absDir(root, module) : root
}

/**
 * `-f` 模式要指向的模块 pom（**纯函数**）。
 * @param root - 工作区根。
 * @param module - 模块（工作区相对）。
 * @returns pom 的绝对路径。
 */
export function modulePomPath(root: string, module: string): string {
  return path.join(absDir(root, module), 'pom.xml')
}

/**
 * 人看的一行命令（**纯函数**）：含空白 / 引号的参数加引号。
 *
 * 实现只有一处（shared 的 `commandLabelOf`），与启动前编译日志块 / 失败命令块
 * 同一口径 —— 日志里 `command=` 与用户点「复制命令」拿到的是同一份字符串。
 * @param argv - 命令与参数。
 * @returns 可复制到终端里自查的字符串。
 */
export function commandLine(argv: readonly string[]): string {
  return commandLabelOf(argv)
}

/** 这一发失败后最多再做什么。 */
export type CompileRetry =
  /** 落定，不再重试。 */
  | 'none'
  /** `-pl` 失败 → 换成 `-f <模块>/pom.xml` 再来一发（**只此一次**）。 */
  | 'fallback'
  /** 离线失败 → 去掉 `-o` 联网重试（既有策略，与本票无关）。 */
  | 'online'

/** `decideCompileRetry` 的输入。 */
export interface CompileRetryInput {
  /** 这一发用的模块选择方式。 */
  readonly mode: ModuleSelection
  /** 退出码；`null` = 进程没起来/被信号杀掉。 */
  readonly code: number | null
  /** stderr + stdout（判断 reactor 不匹配 / 离线失败用）。 */
  readonly output: string
  /** 配置里是否允许联网重试（`devAllowOnline`）。 */
  readonly allowOnline: boolean
  /** 这一发之后模块的 `target/classes` 里有没有 class 产物。 */
  readonly producedClasses: boolean
  /**
   * 是否允许 `-pl` → `-f` 兜底。
   *
   * 只有**启动路径传了 reactor 清单**（真的校验过）才允许：热更新重编译
   * （`session.ts`）的模块来自计划本身，一次保存失败不能悄悄再跑一遍 Maven。
   */
  readonly allowFallback: boolean
}

/** Maven 的「这个模块不在 reactor 里」特征。 */
const REACTOR_MISMATCH = [
  'could not find the selected project in the reactor',
  'is not a member of the reactor',
  'not a member of project',
]

/** 「离线 / 访问不到仓库」特征（沿用既有在线重试的判据）。 */
function isOfflineFailure(output: string): boolean {
  const text = output.toLowerCase()
  return text.includes('offline') || text.includes('cannot access')
}

/**
 * 判断这一发失败后要不要重试（**纯函数**，不 spawn、不碰文件系统）。
 *
 * 判据顺序是有意的：
 * 1. **离线失败优先**走既有的「去掉 `-o` 再试一次」——那是"没网 / 仓库访问不到"，
 *    和模块在不在 reactor 里是两件事（本票显式区分，别以后再混起来）。
 * 2. 只有调用方给了 reactor 清单（`allowFallback`）时才允许：`-pl` 且看起来是
 *    reactor 不匹配，或退出码非零且**没有产出 class** → 降级成 `-f`。
 * 3. 其余落定。
 *
 * 只返回「下一步做什么」而不管次数：调用方只允许走一发兜底（见 `compileWith`），
 * `-f` 那一发失败后不会再走在线重试，也不会再回到 `-pl`。
 * @param input - 这一发的事实。
 * @returns 下一步。
 */
export function decideCompileRetry(input: CompileRetryInput): CompileRetry {
  if (input.code === 0) return 'none'
  if (input.allowOnline && isOfflineFailure(input.output)) return 'online'
  if (
    input.allowFallback &&
    input.mode === 'pl' &&
    (!input.producedClasses || looksLikeReactorMismatch(input.output))
  ) {
    return 'fallback'
  }
  return 'none'
}

/**
 * 输出里有没有 reactor 不匹配的特征（大小写不敏感）。
 * @param output - stderr + stdout。
 * @returns 命中时为 true。
 */
export function looksLikeReactorMismatch(output: string): boolean {
  const text = output.toLowerCase()
  return REACTOR_MISMATCH.some((marker) => text.includes(marker))
}

/** 失败原因里保留的日志尾巴长度（与 loop 的 `tailText` 同口径）。 */
const REASON_OUTPUT_LIMIT = 800

/**
 * 组装失败原因（**纯函数**）：
 * `Compile failed after falling back from -pl (selection=-f, cwd=…, command=…): <最后一段输出>`
 *
 * 诊断三件套（实际命令行 / cwd / 选择方式）缺一不可 —— 用户不用开 `-X`、
 * 也不用翻宿主日志就能在终端里复现。刻意保持**单行**（换行压成空格）。
 * @param input - 最后一次尝试的事实。
 * @returns 人类可读的失败原因。
 */
export function compileFailureReason(input: {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly selection: ModuleSelection
  /** 是否已经历过一次 `-pl` → `-f` 的降级。 */
  readonly fellBack?: boolean
  readonly output: string
  readonly timedOut?: boolean
}): string {
  const status = input.timedOut === true ? 'Compile timed out' : 'Compile failed'
  const prefix = input.fellBack === true ? `${status} after falling back from -pl` : status
  const output = input.output.replace(/\s+/gu, ' ').trim()
  const tail = output.length <= REASON_OUTPUT_LIMIT ? output : output.slice(output.length - REASON_OUTPUT_LIMIT)
  return (
    `${prefix} (selection=${input.selection === 'f' ? '-f' : '-pl'}, cwd=${input.cwd}, ` +
    `command=${commandLine(input.argv)})` +
    (tail === '' ? '' : `: ${tail}`)
  )
}

/**
 * 编译命令的 argv（**纯函数**，单测在这里验"用的是工作区工具链的 mvn"）。
 *
 * 默认仍产出今天的 `-pl <模块目录>`（一字节不变）；只有 `selection: 'f'` 时
 * 换成 `-f <模块>/pom.xml`，其余参数与顺序保持一致。
 * @param settings - 配置（只用到全局 `devMavenCommand` 兜底）。
 * @param module - 模块（工作区相对；根模块空串）。
 * @param options - 离线 / 是否带 `-am` / 模块选择方式。
 * @param toolchain - 按工作区解析出的工具链（maven 路径会赢过全局设置）。
 * @returns argv。
 */
export function compileArgv(
  settings: Pick<DevSettings, 'devMavenCommand'>,
  module: string,
  options: {
    readonly offline?: boolean
    readonly includeDependencies?: boolean
    /** 模块选择方式；缺省 `-pl`（旧行为）。 */
    readonly selection?: ModuleSelection
    /** `-f` 模式用的模块 pom（绝对路径）；缺省按模块目录推。 */
    readonly modulePom?: string
  } = {},
  toolchain?: DevToolchain,
): string[] {
  const selector =
    options.selection === 'f'
      ? ['-f', options.modulePom ?? path.join(moduleArg(module), 'pom.xml')]
      : ['-pl', moduleArg(module)]
  return [
    mavenCommand(settings, toolchain),
    '-q',
    ...(options.offline === true ? ['-o'] : []),
    ...selector,
    ...(options.includeDependencies === true ? ['-am'] : []),
    '-DskipTests',
    '-Dmaven.compiler.debug=true',
    /*
     * ★ 局部变量表（等价 javac `-g`）。
     *
     * 只有 `debug=true` 时 javac 仍然**不写 LocalVariableTable**，调试器里
     * 「变量」一栏永远是空的（JDI 会抛 AbsentInformationException）。热更新
     * 编译是我们自己发起的，顺手把变量表也编出来，断点停下来就能看变量。
     */
    '-Dmaven.compiler.debuglevel=lines,vars,source',
    'compile',
  ]
}

/**
 * 编译子进程的环境变量（**纯函数**）。
 *
 * 工具链 env（JAVA_HOME + 前置 PATH + 项目 env）必须盖到 Maven 的进程上，
 * 否则 `mvn` 会拿宿主的 JAVA_HOME 去编译 —— 那正是"跑起来用 21、编译用 17"
 * 这类漂移的入口。
 * @param toolchain - 工作区工具链。
 * @returns 环境变量（`runCommand` 会与宿主 env 合并）。
 */
export function compileEnv(toolchain?: DevToolchain): Record<string, string> {
  return mavenEnv(toolchain?.env)
}

/**
 * 编译一个模块。
 *
 * 先 `-o` 离线；失败且允许时联网重试一次（既有策略）。
 *
 * `reactorDirs` **有值**时（启动路径会传）：先用它校验 `module` 在不在 reactor 里，
 * 不在 / 列表为空就改用 `-f <module>/pom.xml` 并只兜底一次（票 01）。
 * `undefined` = 调用方拿不到 reactor 清单（fs 服务不可用 / 解析失败 / 热更新
 * 重编译），此时维持今天的 `-pl` —— 不能拿"没校验成功"当"不匹配"去降级。
 * @param host - 核心的通用能力面。
 * @param settings - 配置。
 * @param root - 工作区根。
 * @param module - 模块（工作区相对；根模块空串）。
 * @param toolchain - 按工作区解析出的工具链。
 * @param reactorDirs - reactor 模块列表（工作区相对目录）；`undefined` = 不校验。
 * @returns 编译结果（失败时带可读 `reason`）。
 */
export async function compileModule(
  host: CompileHost,
  settings: CompileSettings,
  root: string,
  module: string,
  toolchain?: DevToolchain,
  reactorDirs?: readonly string[],
): Promise<CompileResult> {
  return compileWith(host, settings, root, module, false, toolchain, reactorDirs)
}

/**
 * 首次启动前的构建：`-am` 把 boot 模块依赖的 reactor 模块一起编译。
 *
 * 只在 `target/classes` 不存在时调用（第一次打开项目、刚 clean 过）。
 * 不这么做的话，`java -cp target/classes` 会立刻 `NoClassDefFoundError`。
 * @param host - 核心的通用能力面。
 * @param settings - 配置。
 * @param root - 工作区根。
 * @param module - boot 模块。
 * @param toolchain - 按工作区解析出的工具链。
 * @param reactorDirs - reactor 模块列表；`undefined` = 不校验。
 * @returns 编译结果。
 */
export async function buildDevProject(
  host: CompileHost,
  settings: CompileSettings,
  root: string,
  module: string,
  toolchain?: DevToolchain,
  reactorDirs?: readonly string[],
): Promise<CompileResult> {
  return compileWith(host, settings, root, module, true, toolchain, reactorDirs)
}

/**
 * 编译的共用实现。
 *
 * 一发（`-pl`，或 reactor 里没有这个模块时直接用 `-f`）→ 失败后**最多**再一发：
 * - 离线失败 → 去掉 `-o` 重试（既有策略）；
 * - `-pl` 的 reactor 不匹配 / 非零退出且没产出 class → 换成 `-f`。
 *
 * ★ 永远不会有三发：兜底那一发失败就落定。**兜底失败不再走在线重试**——reactor
 * 不匹配不是"没网"，两者在 `decideCompileRetry` 里显式分开；这条是为了防止
 * 后来者把两个重试串起来变成"离线 → 联网 → 兜底"三条命令。
 * @param host - 核心的通用能力面。
 * @param settings - 配置。
 * @param root - 工作区根。
 * @param module - 模块（工作区相对；根模块空串）。
 * @param includeDependencies - 是否带 `-am`。
 * @param toolchain - 工作区工具链。
 * @param reactorDirs - reactor 模块列表；`undefined` = 不校验。
 * @returns 编译结果。
 */
async function compileWith(
  host: CompileHost,
  settings: CompileSettings,
  root: string,
  module: string,
  includeDependencies: boolean,
  toolchain?: DevToolchain,
  reactorDirs?: readonly string[],
): Promise<CompileResult> {
  const started = Date.now()
  const env = compileEnv(toolchain)
  const selection: ModuleSelection =
    reactorDirs === undefined ? 'pl' : selectModuleSelection(module, reactorDirs)

  /** 跑一发，并在发之前把 argv / cwd / 选择方式写进 dev 日志（供 /diagnose 自查）。 */
  const attempt = async (
    mode: ModuleSelection,
    offline: boolean,
  ): Promise<{ argv: string[]; cwd: string; result: DevCommandResult }> => {
    const cwd = compileCwd(root, module, mode)
    const argv = compileArgv(
      settings,
      module,
      { offline, includeDependencies, selection: mode, modulePom: modulePomPath(root, module) },
      toolchain,
    )
    /*
     * ★ 日志级别：`DevRuntimeHost.log` 只有 info / warn 两级，本包的既有约定是
     *   「debug 走 info 通道、由 runs 侧加 `dev: ` 前缀」（见 loop.ts 里
     *   `DevSessionLog.debug` 的接线）。编译不是高频动作，info 够用且可回放。
     */
    host.log(
      'info',
      `compile module=${module === '' ? '(root)' : module} selection=${mode === 'f' ? '-f' : '-pl'} ` +
        `cwd=${cwd} argv=${commandLine(argv)}`,
    )
    return { argv, cwd, result: await runCommand(host, argv, cwd, settings.devCompileTimeoutMs, env) }
  }

  let mode = selection
  let last = await attempt(mode, true)
  if (last.result.code !== 0) {
    const retry = decideCompileRetry({
      mode,
      code: last.result.code,
      output: `${last.result.err}\n${last.result.out}`,
      allowOnline: settings.devAllowOnline,
      producedClasses: await hasClassFile(classesDir(root, module)),
      // 只有真的校验过 reactor（调用方给了清单）才允许换 -f 兜底。
      allowFallback: reactorDirs !== undefined,
    })
    // 只此一次：'fallback' 之后不再决策、不再联网重试。
    if (retry === 'fallback') {
      mode = 'f'
      last = await attempt(mode, true)
    } else if (retry === 'online') {
      last = await attempt(mode, false)
    }
  }

  const ok = last.result.code === 0
  const output = last.result.err !== '' ? last.result.err : last.result.out
  /*
   * 票 04：失败原因只在这里算一次 —— 下一行把它同时交给「日志块」和「reason」，
   * 保证用户在两处看到的是**同一份字符串**（不是两次拼出来的两份）。
   */
  const failure = ok
    ? undefined
    : compileFailureReason({
        argv: last.argv,
        cwd: last.cwd,
        selection: mode,
        fellBack: selection === 'pl' && mode === 'f',
        output,
        timedOut: last.result.timedOut,
      })
  return {
    ok,
    ms: Date.now() - started,
    out: last.result.out,
    err: last.result.err,
    timedOut: last.result.timedOut,
    ...(failure === undefined ? {} : { reason: failure }),
    initialLog:
      failure === undefined
        ? compileLogBlock({
            argv: last.argv,
            cwd: last.cwd,
            selection: mode,
            output: [last.result.out, last.result.err].filter((part) => part.trim() !== '').join('\n'),
          })
        : compileFailureLog(failure),
  }
}
