import type { LaunchConfig, RunConfigEditorDeclaration } from '@zhangzhian/dsh-ide-shared/launch'
import type { DevLoop, DevLoopContext, DevToolchain } from './dev-contracts.js'
export type { AnchorMaterializeInput, AnchorMaterializeResult } from '@zhangzhian/dsh-ide-shared/launch'
export * from './dev-contracts.js'
/**
 * runs 本地化的运行领域契约（W7：shared/language 已删除）。
 * 形状与原 shared 的领域类型逐字兼容；只放 runs 与其插件真正消费的字段。
 */

export type RunTypeId = string
export type LaunchViaId = string
export type DebugTargetKind = 'process' | 'browser'

export interface RunFallbackArgumentsInput {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** 模块目录（工作区相对；根模块是空串）。 */
  readonly module: string
  /** 主类全名（模板没有锚点时为 undefined）。 */
  readonly mainClass?: string | undefined
  /** 宿主平台（`win32` / `darwin` / `linux`）。 */
  readonly platform: string
  /**
   * 工作区工具链解析出来的构建工具命令（`./gradlew` 的绝对路径 / 用户配置的
   * `gradle` / 自装目录里的可执行文件）。
   *
   * 由核心在启动归一化时按**工作区工具链**解析后交下来（票 09）：兜底 argv 不该
   * 只靠运行贡献自己去猜 wrapper —— 用户在项目配置里选的路径、全局设置、产品
   * 自装目录都只有工具链规格知道。旧宿主 / 纯函数调用可以省略，届时生成器按
   * 工作区事实回退（与加这个字段之前一致）。
   */
  readonly toolchainCommand?: string | undefined
}

/**
 * 一种运行配置模板（`LaunchConfig.kind`）。
 *
 * 插件只声明**能力**（哪些 kind 存在、默认走哪种 via、实例归哪类），具体命令
 * 怎么算仍由核心的 launch 管线负责（B2 不搬家；票 12 再把 materialize 搬到
 * 语言插件）。
 */
export interface RunTypeRegistration {
  /** 模板 id（写进 `LaunchConfig.kind`）。 */
  readonly id: RunTypeId
  /** 显示名（B2 只有宿主日志/未来 UI 用；不做 i18n，插件自己决定语言）。 */
  readonly label: string
  /** 这个模板默认的执行策略 id；必须是某个已注册的 via。 */
  readonly via: LaunchViaId
  /**
   * 这个模板使用的工具链 kind（`jdk` / `node` / `python` …）。
   *
   * 这是显式能力声明：省略 = 不需要可选择 / 可覆盖的工具链，界面不会推断成 JDK。
   * 名称与解析信息来自对应 ToolchainSpec，核心不认识具体语言。
   */
  readonly toolchainKind?: string
  /**
   * 运行配置编辑器的声明式字段。
   *
   * 只描述模板专属语义；名称、工作目录、环境变量由核心统一提供。
   * 工具链字段由 `toolchainKind` 显式声明，兜底启动 / 热更新策略由
   * `fallback` / dev loop 能力派生，都不需要模板重复声明。
   */
  readonly configEditor?: RunConfigEditorDeclaration
  /**
   * 运行实例分类（`RunRecord.kind`），只影响图标与日志分组。
   *
   * 省略时核心用 `'custom'`。
   */
  readonly recordKind?: string
  /**
   * 可选的「兜底模式」：同一模板也可以改用构建工具自己的 run 目标启动。
   *
   * 为什么需要：Spring Boot 默认用 java + classpath 启动（能热更新/调试），但
   * classpath 解析失败或用户想临时绕开时，`mvn spring-boot:run` 是逃生门。
   * `via` 是兜底模式的执行策略。
   *
   * `arguments` **可选**（票 13）：兜底 argv 优先由执行策略自己提供
   * （`LaunchViaRegistration.fallbackArguments`）—— 构建工具适配器比模板更清楚
   * 自己的命令怎么拼（wrapper、`-pl`、目标名、`-D…main-class`）。模板只在没有
   * 构建工具适配器时兜底；两侧都没有声明时，启动归一化给可读错误。
   */
  readonly fallback?: {
    readonly via: LaunchViaId
    readonly arguments?: (input: RunFallbackArgumentsInput) => Promise<{
      readonly argv: readonly string[]
      readonly goals?: readonly string[]
      readonly display: string
    }>
  }
  /**
   * 这个模板的 `resolveArgv` 能不能在**调试启动**时把调试参数拼进命令行
   * （JDWP `suspend=y` 之类）。
   *
   * 为什么需要：spawn 类执行策略（`source`：`java Foo.java`）没有 dev loop，
   * 但单文件调试是合法需求（IDEA 的 scratch 文件也能调试）。声明了它，核心
   * 会在 `mode: 'debug'` 时把宿主选好的 `debugPort` 交给 `resolveArgv`，
   * 并把 `capability.debug` 判成可用；没声明 = 这个模板只能跑、不能调试。
   *
   * 热更新（`capability.dev`）**不**受影响：它仍然要求 dev 类执行策略 + dev loop。
   */
  readonly debuggable?: boolean
  /**
   * 程序参数 / 运行器参数怎么并进 argv（**模板专属拼法**）。
   *
   * 为什么需要：不同执行方式拼法完全不同（Spring Boot 的
   * `-Dspring-boot.run.arguments=` vs 普通 command 直接追加），核心不该知道
   * 具体模板的名字。省略时核心用通用规则（command 追加程序参数、忽略 VM 参数；
   * 其它 via 两者都忽略并给 warning）。
   *
   * @returns 合并后的 argv + 非致命提示。
   */
  readonly augmentArguments?: (input: {
    readonly argv: readonly string[]
    readonly programArgs: readonly string[]
    readonly vmArgs: readonly string[]
  }) => { readonly argv: readonly string[]; readonly warnings: readonly string[] }
  /**
   * 启动时算 argv（**执行策略或模板声明 `argvAtLaunch` 时由核心调用**）。
   *
   * 为什么需要：有些策略的命令行依赖**启动时才有的事实** —— 工作区工具链解析
   * 出来的可执行文件路径（`java` / `node` / `python`）、以及运行配置里允许为空
   * 的 argv。建配置时（`materialize`）拿不到工具链，所以这里留一个"到时候再说"
   * 的钩子，和 dev 类 via 的「argv 启动时算」是同一件事。
   *
   * 约定：
   * - 只在 `config.run.argv` **为空**、且该 via 或本模板声明了 `argvAtLaunch`
   *   时调用（通用策略 `command` 不认识具体模板，模板知道自己要晚绑定时用它）；
   * - 失败必须给**用户能执行**的原因（文件不存在 / 没装工具链），不许把工具链
   *   的原始输出直接当原因；
   * - 返回的 `cwd` 省略 = 沿用配置里的 `cwd`。
   */
  readonly resolveArgv?: (input: RunArgvInput) => Promise<LaunchArgvResolution>
  /**
   * 本模板的命令行在**启动时**才算（与 `LaunchViaRegistration.argvAtLaunch` 同义）。
   *
   * 为什么模板也要能声明：`vue-dev` 这类模板挂在通用 `command` 策略上 —— 策略
   * 不知道哪个模板需要晚绑定，模板自己最清楚。声明后，空 argv 是合法状态，
   * 启动时由 {@link resolveArgv} 补齐（算不出来就给可读失败）。
   */
  readonly argvAtLaunch?: boolean
  /**
   * 这个模板的调试目标种类（ADR-0033 修订；缺省 `'process'`）。
   *
   * - `'process'`：调试目标就是我们启动的目标进程（JDWP / debugpy / node inspector），
   *   宿主按 `debugEndpoint` 找它；
   * - `'browser'`：应用进程（dev server）照常跑，调试目标是浏览器**页面**。宿主登记
   *   `{ kind: 'browser', url }` 目标，适配器自己启动 / 连接浏览器；页面地址由运行
   *   配置的 expected port 推出（不猜）。
   */
  readonly debugTarget?: DebugTargetKind
}

/**
 * `RunTypeRegistration.resolveArgv` 的输入。
 *
 * 与 dev loop 的能力面同一个口径：**核心解析工具链，插件决定怎么用**。
 * `toolchain.runtime` 是工作区解析出的运行目标程序（JVM 的 `java`）；非 JVM
 * 语言插件在自己那一侧解析 `node` / `python`（见 `docs/adr/0012`）。
 */
export interface RunArgvInput {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** 这条配置（`run.argv` 为空，`anchor.file` 是唯一的定位事实）。 */
  readonly config: LaunchConfig
  /** 工作区工具链（含已合好的 env）。 */
  readonly toolchain: DevToolchain
  /** 宿主平台（`win32` / `darwin` / `linux`）。 */
  readonly platform: string
  /**
   * 这次启动的请求侧模式（`run` / `debug`）。
   *
   * 默认 `run`（旧宿主不传时按普通运行处理）。`debug` 只在模板声明了
   * {@link RunTypeRegistration.debuggable} 时出现 —— 模板据此决定要不要把
   * JDWP 参数拼进 argv。
   */
  readonly mode?: 'run' | 'debug'
  /**
   * 调试端口（`mode === 'debug'` 时由宿主选好并**定死**）。
   *
   * 为什么端口由宿主给：JDWP 的 `address=0` 拿不回真实端口（见 lang-java 的
   * `jdwp-launch-args.ts`），调试器要连的端口必须在写 argv 时就确定；
   * 找空闲端口是宿主的能力（`findFreePort`），不是语言的。
   */
  readonly debugPort?: number
}

/**
 * `resolveArgv` 失败的分型（票 10）。
 *
 * `configuration`（缺省）= 这条配置本身有问题；`toolchain` = 配置没问题，但本机缺
 * 一个运行时必须有的组件（例如 Python 的调试组件 debugpy 装不上）。核心据此选
 * 失败阶段（configuration / toolchain）与错误码，客户端按 code 渲染文案 —— 缺
 * 组件不该被说成「配置无效」，用户会去改配置而白费工夫。
 */
export type LaunchArgvFailureKind = 'configuration' | 'toolchain'

/** `resolveArgv` 的结果。 */
export type LaunchArgvResolution =
  | {
      readonly ok: true
      /** 完整 argv（含可执行文件本身）。 */
      readonly argv: readonly string[]
      /** 覆盖配置里的 `cwd`（工作区相对）；省略 = 沿用。 */
      readonly cwd?: string
      /**
       * 追加到本次启动的环境变量（与工具链 env / 配置 env 合并，配置优先级最高，
       * **不落盘**）。
       *
       * Python 用它注入 `PYTHONPATH`（托管 debugpy，票 10）；没有注入时省略。
       */
      readonly env?: Readonly<Record<string, string>>
      /** 展示用的一行命令（可以比 argv 短，例如把绝对路径写成相对路径）。 */
      readonly display: string
    }
  | {
      readonly ok: false
      readonly reason: string
      /** 失败分型；省略 = `configuration`（旧插件不传时的行为）。 */
      readonly kind?: LaunchArgvFailureKind
    }

/**
 * 一种执行策略（`LaunchConfig.run.via`）。
 *
 * - `spawn`：argv 是现成命令行，交给进程注册表直接起；
 * - `dev`：启动时要先算 classpath / 编译产物（dev loop），走 dev 分支。
 *
 * ★ 具体怎么执行由**核心**决定（B2）；插件注册 via 的意义是「这个运行类型需要
 *   哪种执行路径」，以及为票 13 把执行实现搬进插件留好挂点。
 */
export interface LaunchViaRegistration {
  readonly id: LaunchViaId
  readonly label: string
  readonly mode: 'spawn' | 'dev'
  /**
   * 「兜底模式」的 argv 生成钩子（**票 13**：兜底归执行策略 / 构建工具适配器所有）。
   *
   * 运行配置模板只声明 `fallback: { via: this.id }`，由这里算 `mvn spring-boot:run …`
   * 这类命令；核心启动归一化时**优先用它**，没有时退回模板的
   * `RunTypeRegistration.fallback.arguments`。两者都没有 → 可读错误（说清这个模板
   * 的兜底由谁提供），绝不 spawn 一条空命令。
   */
  readonly fallbackArguments?: (input: RunFallbackArgumentsInput) => Promise<{
    readonly argv: readonly string[]
    readonly goals?: readonly string[]
    readonly display: string
  }>
  /**
   * 这个策略的 argv 在**启动时**才算，配置里允许为空。
   *
   * 与 `mode: 'dev'` 的区别：dev 是"启动前要编译 + 能热更新"，本字段只说明
   * 「命令行现在算不出来」，不需要 dev loop。典型用途是 `source`（直接跑源码
   * 文件）：可执行文件路径来自工作区工具链，建配置时还不知道。
   *
   * 声明了它的 via 必须由某个运行配置模板提供 `resolveArgv`，否则核心在启动时
   * 明确拒绝（而不是 spawn 一条空命令）。
   */
  readonly argvAtLaunch?: boolean
}


export type DevReloadStrategy = 'hotswap' | 'restart'

export interface DevLoopRegistration {
  /** 策略 id（`jvm` 等）。 */
  readonly id: string
  readonly label: string
  /** 使用这套 dev loop 的运行配置模板 id。 */
  readonly runTypes: readonly RunTypeId[]
  /** 支持的重载策略（运行面板据此显示"热更新/重启"）。 */
  readonly strategies: readonly DevReloadStrategy[]
  /**
   * 创建 dev loop 实例（票 13b：lang-java 实现；core 端点纯委派）。
   *
   * 缺省 undefined = 该插件只声明元数据、没有可执行的 dev loop（core 明确降级：
   * 无 Java 插件时热更新入口不出现、devStart 拒绝）。
   */
  readonly create?: (context: DevLoopContext) => DevLoop
}
export interface EditorDiagnostic {
  readonly path: string
  readonly line: number
  readonly character: number
  /**
   * 区间终点的行（0-based；可选）。
   *
   * 语言服务本来就有完整的 `range`，0.8 之前只保留了起点，编辑器画不出精确
   * 下划线。现在有 end 就按区间渲染；缺失 = 旧宿主 / 旧插件，消费方按
   * 「标识符边界 → 行尾」兜底，行为与以前一致。
   *
   * 与 {@link line} 同一坐标系（0-based、UTF-16 码元）；`[line/character, endLine/endCharacter)`
   * 是半开区间，`end*` 等于起点时等价于"没有长度"。
   */
  readonly endLine?: number
  /** 区间终点的列（0-based、UTF-16 码元；可选）。见 {@link endLine}。 */
  readonly endCharacter?: number
  readonly severity: 'error' | 'warning' | 'info' | 'hint'
  readonly message: string
  readonly source?: string
}
export interface DebugEndpoint {
  readonly transport: 'tcp' | 'stdio'
  readonly host?: string
  readonly port?: number
}
export interface DebugBackendLike {
  /** 关闭连接并回收后端进程（必须幂等）。 */
  dispose(): void
}
export interface DebugAdapterResolveContext {
  /** 工作区根（绝对）。 */
  readonly root: string
  /**
   * 运行配置的工作目录（工作区相对；'' = 工作区根）。
   *
   * 浏览器调试要用它把 dev server 的 URL 路径映射回工作区文件：Vite 的
   * `/src/App.vue` 是相对**项目根**的，而项目可能在 `<工作区>/vue/`。
   * 进程目标通常用不到，省略即可。
   */
  readonly cwd?: string
  /** 宿主平台（`win32` / `darwin` / `linux`）。 */
  readonly platform: string
  /** 这次是启动目标还是 attach 已有目标。 */
  readonly mode: 'launch' | 'attach'
  /** 调试目标端点（进程目标的事实；浏览器目标没有）。 */
  readonly endpoint?: DebugEndpoint
  /**
   * 浏览器目标的页面地址（`target: 'browser'` 的适配器消费）。
   *
   * 进程目标不填；浏览器目标一定有（宿主在登记目标时已从运行配置的 expected
   * port 推出并校验过）。
   */
  readonly url?: string
  /**
   * 宿主日志（适配器 / 后端把诊断写进统一日志，别只留在插件自己的洞里）。
   *
   * 浏览器后端、DAP 适配器的「断点装到哪个脚本 / 还在等」只能从这里看见 ——
   * 没有它，用户报"断点不停"时宿主日志里一个字都没有（真机踩过）。
   */
  readonly log?: ((message: string) => void) | undefined
  /**
   * 运行实例声明的源码目录（工作区相对）。
   *
   * 内置后端（Java 的 JDI）反查「类名 → 源码路径」时用；外部 DAP 适配器可以
   * 忽略它（DAP 用 `source.path`）。由核心按调试目标填，不是插件自己找。
   */
  readonly modules?: readonly string[]
}
/** 归一诊断路径：反斜杠 → `/`，去掉一个 `./` 前缀。 */
export function normalizeDiagnosticPath(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  return normalized.startsWith('./') ? normalized.slice(2) : normalized
}

export interface LegacyPlanMapping {
  /** 旧条目是否归本语言管（只看旧 kind/role/argv，不读文件）。 */
  readonly matches: (entry: {
    readonly kind: string
    readonly role?: string | undefined
    readonly argv: readonly string[]
  }) => boolean
  /**
   * 命中的条目的运行配置模板 id。
   * @param entry - 旧条目（同 matches 的形状 + argv）。
   * @returns 模板 id。
   */
  readonly runType: (entry: {
    readonly kind: string
    readonly role?: string | undefined
    readonly argv: readonly string[]
  }) => RunTypeId
  /** 命中条目的执行策略 id。 */
  readonly via: LaunchViaId
}
