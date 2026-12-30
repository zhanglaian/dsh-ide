/**
 * Maven 工具窗（票 14 从 core 搬进 lang-java）的**两端共用类型**。
 *
 * 只含类型与字面量，零运行时依赖 —— 客户端 bundle 只能 `import type` 这个文件。
 * 形状与票 06 的 runs `/config.ts` 契约逐字一致（抽取只搬实现，不改线上 JSON），
 * 这样老客户端/重启期间的宿主-浏览器版本错配不会因为字段改名而炸。
 */

/**
 * 一个**直接依赖**（devtools-ux-pass 票 03：本地解析 pom 得到，不跑 Maven）。
 *
 * 两段式的第一段只靠它渲染：展开 Dependencies 立刻有内容，一次 Maven 都不起。
 * 版本/作用域可能来自父 pom 的 `<dependencyManagement>`（本地尽力解析）；解析不到
 * 时保持 `undefined`，等 `dependency:tree` 拿到 Maven 的最终答案再补。
 */
export interface MavenDirectDependency {
  readonly groupId: string
  readonly artifactId: string
  /** 本 pom 或父链的 `<dependencyManagement>` 给的版本；解析不到时省略。 */
  readonly version?: string
  /** `jar` / `pom` / `war`…（缺省 = Maven 的 `jar`）。 */
  readonly type?: string
  /** 未写 scope = Maven 的 `compile`。 */
  readonly scope?: string
  readonly classifier?: string
  readonly optional?: boolean
  /** 来自父 pom（继承）而非本 pom 自己声明。 */
  readonly inherited?: boolean
}

/** 一个 pom 的摘要（工具窗 Profiles / Plugins / Repositories 段的数据）。 */
export interface MavenModuleInfo {
  /** 工作区相对的模块目录；根模块是空串。 */
  readonly dir: string
  readonly artifactId?: string
  readonly groupId?: string
  readonly version?: string
  readonly packaging: string
  /** 本 pom 的项目级 `<modules>`。 */
  readonly modules: readonly string[]
  readonly profiles: readonly { readonly id: string; readonly activeByDefault: boolean }[]
  readonly plugins: readonly {
    readonly groupId?: string
    readonly artifactId: string
    readonly version?: string
  }[]
  readonly repositories: readonly { readonly id?: string; readonly url?: string }[]
  /**
   * 直接依赖（devtools-ux-pass 票 03 新增，**加性字段**）：本 pom 与父链声明并继承
   * 后的 `<dependencies>`。旧客户端忽略它；新客户端展开 Dependencies 时零 Maven。
   */
  readonly dependencies: readonly MavenDirectDependency[]
}

/** 一个坏 pom 的可读诊断（**带行号**，工具窗直接点进去）。 */
export interface MavenDiagnostic {
  /** 工作区相对的 pom 路径。 */
  readonly path: string
  /** 1-based 行号；能定位到元素时给出。 */
  readonly line?: number
  readonly message: string
}

/**
 * 这个工作区是不是 Maven 工程（面板 gate 用；票 09 与 Gradle 的 `gradleDetect` 同款）。
 *
 * 只看工作区根有没有 `pom.xml`：工具窗的挂载判据是「工程类型」，不是「Maven
 * 命令解析出来了没有」—— 没配 Maven 的 Maven 工程仍要保留页面。
 */
export interface MavenProbe {
  readonly maven: boolean
}

/** 工具窗的静态部分（模块 + 生命周期表 + 坏 pom 诊断）。 */
export interface MavenTree {
  readonly modules: readonly MavenModuleInfo[]
  /** 固定的 9 个 phase（不用扫）。 */
  readonly lifecycle: readonly string[]
  /** 解析不了的 pom（带行号）；不再静默丢模块。 */
  readonly diagnostics: readonly MavenDiagnostic[]
}

/** 一次由工具窗起的 Maven 执行（进运行实例列表的那条 run）。 */
export interface MavenExecution {
  readonly runId: string
  readonly label: string
  readonly goals: readonly string[]
  readonly moduleDir: string
  /**
   * 这次执行激活的 profile（票 05）。
   *
   * 「服务」面板重跑一条 Maven 实例时，靠执行记录里的 module/goals/**profiles**
   * 精确复现同一次执行（profile 不同 = 不同的构建，不能静默省略）。
   * 旧记录没有该字段（`undefined`）→ 重跑时当作空列表。
   */
  readonly profiles?: readonly string[]
  readonly startedAt: number
  /** ★ 票 16 D-B6-3：执行状态；cancel 只对 running 可用并标记 canceled（不删记录）。 */
  readonly status: 'running' | 'finished' | 'canceled' | 'failed'
}

/** Effective POM（`mvn help:effective-pom`）的结果：基础可用，失败有可读原因。 */
export interface MavenEffectivePom {
  readonly ok: boolean
  readonly reason?: string
  /** pom XML（截断到 512KB）。 */
  readonly text?: string
}

/** 依赖树的一行（`mvn dependency:tree` 的文本输出解析而来）。 */
export interface MavenDependencyNode {
  readonly depth: number
  readonly groupId: string
  readonly artifactId: string
  readonly version: string
  readonly type?: string
  readonly scope?: string
  readonly note?: string
  /** 这一行被 Maven 判定为冲突/重复（`(omitted for conflict …)`），UI 要标出来。 */
  readonly conflict?: boolean
  /** 冲突时被谁顶掉（`with g:a:v` 解析出的坐标）。 */
  readonly omittedFor?: string
  /** 被 `dependencyManagement`/BOM 管理版本（`(version managed from …)`）。 */
  readonly managed?: boolean
  /** 被 conflict/duplicate 省略、不在最终 classpath（`(omitted for …)`）。 */
  readonly omitted?: boolean
  /**
   * 这一行是**直接依赖**（devtools-ux-pass 票 03）：来自本地 pom 解析，或在
   * `dependency:tree` 的 depth 1 上被本地声明对上。UI 用它决定树未加载时哪些行
   * 给「加载传递依赖」的 chevron（依赖行本身不再有 direct chip）。
   */
  readonly direct?: boolean
}

/**
 * 工具窗的工作区级持久化状态（D-B6-1：插件自有 host 文件，key = 工作区 root）。
 *
 * 除了 profile 勾选，还带上「跳过测试」开关 —— 两者都是"这个工程怎么跑 Maven"
 * 的偏好，存在同一行里（否则又多一个文件和一套读写）。
 */
export interface MavenProfileState {
  /** 用户显式勾选的 profile id。 */
  readonly selected: readonly string[]
  /** 用户显式停用的 profile id（只能来自 activeByDefault；输出成 `!id`）。 */
  readonly disabled: readonly string[]
  /** 「跳过测试」开关；省略时沿用已存值（兼容旧调用方）。 */
  readonly skipTests?: boolean
}

/** `mavenProfiles` 的返回：持久化状态 + 当前 pom 的 profile 视图。 */
export interface MavenProfilesView {
  readonly selected: readonly string[]
  readonly disabled: readonly string[]
  /** 各模块 `<activeByDefault>` 并集（未勾选时默认激活）。 */
  readonly defaults: readonly string[]
  /** 当前工程所有模块声明的 profile id 并集。 */
  readonly known: readonly string[]
  /** 「跳过测试」开关（工作区级持久化；执行时追加 `-DskipTests`）。 */
  readonly skipTests: boolean
}


/** 一个依赖在 pom 里的声明位置（点击依赖跳 pom 用；D-B6-2 两级）。 */
export interface MavenDependencyLocation {
  /** 工作区相对的 pom 路径。 */
  readonly path: string
  /** 1-based 行号；纯传递依赖扫不到声明时省略。 */
  readonly line?: number
  /** false = 只能打开模块 pom + 给提示（找不到精确声明行）。 */
  readonly exact: boolean
}

/** 下载源码/文档的类型。 */
export type MavenDownloadKind = 'sources' | 'javadoc'

/** 下载结果（失败必须有可读原因）。 */
export interface MavenDownloadResult {
  readonly ok: boolean
  readonly reason?: string
}

/** `mavenRun` 的结果（与 core `StartRunResult` 的结构子集；宿主侧只透传）。 */
export interface MavenRunResult {
  readonly ok: boolean
  readonly reason?: string
  readonly run?: unknown
}
