/**
 * Gradle 工具窗（票 03）的**两端共用类型**，逐字对齐 `spec.md` 的「契约」一节。
 *
 * 只含类型，零运行时依赖 —— 客户端 bundle 只能 `import type` 这个文件。
 * host 侧的 `GradleService`（`devtoolsGradle` 命名空间）与客户端描述符
 * （`client/remote.ts`）都从这里取形状，参数名由 `test/client/remote-parity.test.mjs` 钉住。
 *
 * 为什么把 `GradleModel.commandSource` 做成三值而不是 `ToolchainResolvedSource`：
 * UI 要区分「项目自带 wrapper / 用户配置的路径 / 产品自装的 8.x」三种来源，
 * 核心的 `project | global` 两层分不出后两者。
 */

/**
 * 这个工作区是不是 Gradle 工程（面板 gate 用），以及命令来自哪一层（空态用）。
 *
 * `gradle` 与 `source` 是**两件独立的事**：Gradle 工程可能还没装 Gradle
 * （`gradle: true` + `source: 'none'` → 页面保留空态，给下载 / 选路径）；
 * 非 Gradle 工程即使全局配了命令也不该出现这一页。
 */
export interface GradleProbe {
  readonly gradle: boolean
  readonly source: 'wrapper' | 'configured' | 'installed' | 'none'
}

/** 一个可从工具窗执行的任务。 */
export interface GradleTask {
  /** 任务名（`bootRun`）。 */
  readonly name: string
  /** 从根执行的完整任务路径（`:bootRun` / `:app:bootRun`）。 */
  readonly path: string
  /** 所属项目路径（根项目是空串）。 */
  readonly projectPath: string
  /** 分组（`application` / `build` / `Build Setup` / `documentation` / `help` / `other` / `verification`）。 */
  readonly group: string
  readonly description?: string
}

/** 一个 Gradle 项目（根 + `include` 出来的子项目）。 */
export interface GradleProject {
  /** 项目路径；根项目是空串。 */
  readonly path: string
  readonly name: string
  /** 工作区相对目录；根项目是空串。 */
  readonly dir: string
  /**
   * 实际生效的构建文件（工作区相对；`build.gradle.kts` 或 `build.gradle`）。
   *
   * 由 init script 用 Gradle 自己的 `project.buildFile` 报上来 —— Kotlin DSL 工程
   * 没有这个字段时「Reveal in build.gradle」只能猜 Groovy 文件（票 09）。文件不
   * 存在 / 在工作区外时省略，面板据此禁用菜单项。
   */
  readonly buildFile?: string
  readonly tasks: readonly GradleTask[]
}

/** 一个 configuration（依赖树的顶层节点）。 */
export interface GradleConfiguration {
  readonly name: string
  readonly description?: string
  readonly resolvable: boolean
}

/** 一条可读告警；`code` 是稳定枚举（面板按 code 决定动作，不解析 message）。 */
export interface GradleWarning {
  readonly code: string
  readonly message: string
}

/** `gradleModel` 的返回：项目 + 任务 + configuration + 命令来源。 */
export interface GradleModel {
  readonly projects: readonly GradleProject[]
  readonly configurations: readonly GradleConfiguration[]
  readonly gradleVersion?: string
  readonly commandSource: 'wrapper' | 'configured' | 'installed'
  /** 给人看的命令（`./gradlew` / `/abs/path/gradle`）。 */
  readonly commandLabel: string
  readonly warnings: readonly GradleWarning[]
  readonly fetchedAt: number
}

/**
 * 依赖树里的一个节点（Gradle 的 `ResolutionResult` 逐层展开，IDEA 的形状）。
 *
 * 同一个模块在树里出现多次时，第二次起 `duplicate` = true（IDEA / Gradle 的 `(*)`），
 * 不再重复展开它的子树 —— 否则 spring-boot 这种图会指数爆炸。
 */
export interface GradleDependency {
  readonly group: string
  readonly name: string
  /** 解析出来的版本（`selected.moduleVersion`；工程依赖没有）。 */
  readonly version?: string
  /** 请求的版本（与 `version` 不同 = 冲突消解抬高/降低了版本）。 */
  readonly requested?: string
  /** 树里已经出现过（Gradle 的 `(*)`）—— 不再展开。 */
  readonly duplicate?: boolean
  /** 解析失败（`UnresolvedDependencyResult`）。 */
  readonly unresolved?: boolean
  /** 子依赖（同一个 module 可能出现多次；顺序即 Gradle 的遍历顺序）。 */
  readonly children: readonly GradleDependency[]
}

/** `gradleReveal` 的结果：构建文件路径 + 1-based 行号。 */
export interface GradleReveal {
  /** 工作区相对的构建文件路径。 */
  readonly path: string
  /** 1-based 行号（找不到依赖声明时是 1）。 */
  readonly line: number
  /** false = 只能打开文件第 1 行（没定位到声明）。 */
  readonly exact: boolean
}

/** `gradleDependencies` 的返回（一个 configuration 的依赖）。 */
export interface GradleDependencyView {
  readonly configuration: string
  readonly dependencies: readonly GradleDependency[]
  readonly warnings: readonly GradleWarning[]
  /** 解析结果超过上限时置位（面板给「只显示前 N 条」提示）。 */
  readonly truncated?: boolean
}

/** 一次任务执行请求（`projectPath` + 任务名；任务名不含项目前缀）。 */
export interface GradleRunRequest {
  readonly projectPath: string
  readonly tasks: readonly string[]
}

/** `gradleRun` 的结果（与 core `StartRunResult` 的结构子集；宿主侧只透传）。 */
export interface GradleRunResult {
  readonly ok: boolean
  readonly reason?: string
  readonly run?: unknown
}

/** 工作区级的 Gradle 工具窗设置（目前只有离线开关）。 */
export interface GradleOfflineState {
  readonly offline: boolean
}

/** `gradleResolve` 的结果：刷新时「解析并下载依赖」跑完没有。 */
export interface GradleResolveResult {
  readonly ok: boolean
  /** 失败的 configuration（逐条可读原因）；成功且无问题时为 []。 */
  readonly warnings: readonly GradleWarning[]
}

/** `gradleDaemon` 的结果：`gradle --status` / `--stop` 的原始输出。 */
export interface GradleDaemonResult {
  readonly ok: boolean
  /** 命令输出（status 的守护进程列表 / stop 的一行结果）。 */
  readonly output: string
  /** 失败原因（命令没解析出来 / 超时等）。 */
  readonly reason?: string
}

/** `gradleInstall` 的结果（规格的安装结果投影成工具窗认识的字段）。 */
export interface GradleInstallResult {
  readonly ok: boolean
  readonly version?: string
  readonly root?: string
  readonly stage?: string
  readonly reason?: string
  readonly hint?: string
  readonly cancelled?: boolean
}
