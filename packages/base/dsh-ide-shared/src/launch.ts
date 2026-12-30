/**
 * **运行配置 / 运行目标发现的共享契约**（零运行时依赖，只有类型）。
 *
 * ## 为什么从 runs 搬到 shared
 *
 * 票 12 把 Java 的运行配置模板、锚点识别、可运行目标发现搬进独立语言插件
 * （`dsh-ide-lang-java`）。插件要产出 `LaunchConfig`、`LaunchCandidate`，
 * 核心（runs）要消费它们 —— 两边都必须 import 同一份定义，又不能 import 对方实现。
 * `shared` 是两边都已经依赖的那个包，所以契约放这里。
 *
 * `runs/src/launch/contract.ts` 与 `runs/src/detect/types.ts` 现在只是
 * re-export（保持客户端 bundle 里的旧 import 路径不变）。
 *
 * ## 约束
 *
 * 客户端 bundle 会 `import type` 这个模块：**只能有类型与字面量联合**，
 * 不能出现运行时导入（浏览器里 shared 不是种子模块）。
 */

import type { JvmBuildPort } from './build-tool.js'

// ───────────────────────── 运行目标发现（detect） ─────────────────────────

/**
 * 一个运行实例的分类（`RunRecord.kind`）或一次扫描识别到的构建体系。
 *
 * ★ **开放集合**（票 13）：分类由运行类型模板的 `recordKind` 声明，注册面不假设
 *   只有已知的几种构建工具。下面列出已知值只为自动补全提示；**未知标识原样透传**
 *   （核心不改写），客户端渲染时必须自带兜底，不能因为不认识就显示 `undefined`。
 */
export type LaunchKind = 'maven' | 'gradle' | 'node' | 'compose' | 'custom' | (string & {})

/**
 * 端口提示的形态。
 *
 * **这只是"提示"，不是事实。** 真相靠 PID→socket 反查。
 */
export type PortHintKind =
  /** `port: 8081` —— 写死的。 */
  | 'literal'
  /** `${USER_PORT:8081}` —— 取到默认值，但**可被环境变量覆盖**。 */
  | 'placeholder'
  /** `port: 0` 或 `${random.int}` —— 由系统分配，无法预测。 */
  | 'random'
  /** 没写、或写了但解析不出来。 */
  | 'unknown'

/** 端口提示：原始文本 + 归类 + 能确定的默认值。 */
export interface PortHint {
  /** 配置文件里那一行的原始值，原样展示给用户（含 `${...}`）。 */
  readonly raw: string
  readonly kind: PortHintKind
  /** `literal` / `placeholder` 能确定的端口；`random` / `unknown` 为 undefined。 */
  readonly port?: number
  /** 提示来自哪个文件（仓库相对路径）。 */
  readonly source?: string
  /** `${...}` 里的环境变量名，供界面写"可被 X 覆盖"。 */
  readonly envVar?: string
}

/**
 * 一个可启动项。
 *
 * ★ 设计原则：**全部返回，不过滤**。判错时用户能看见理由并手动勾上，
 * 比悄悄漏掉一个模块强得多。
 */
export interface LaunchCandidate {
  readonly kind: LaunchKind
  /** 模块路径（相对 workspace）；根项目为空串。 */
  readonly module: string
  /** 入口点：主类全名 / script 名 / compose service 名。 */
  readonly entryPoint?: string
  /** 给人看的标题。 */
  readonly label: string
  /** 完整 argv（不含 shell）。 */
  readonly argv: readonly string[]
  /** 相对 workspace 的工作目录。 */
  readonly cwd: string
  readonly portHint?: PortHint
  /** `portHint` 能确定时的快捷字段。 */
  readonly expectedPort?: number
  /** 能不能启动。 */
  readonly runnable: boolean
  /** ★ 给用户看的理由 —— 可启动的也要写清楚凭什么。 */
  readonly reason: string
  /** 默认勾不勾。 */
  readonly preselected: boolean
}

/** 一次扫描的结果：候选 + 扫描过程本身的元信息。 */
export interface LaunchScanResult {
  readonly root: string
  /** 识别到的构建体系；一个都没有时为空数组。 */
  readonly kinds: readonly LaunchKind[]
  /** 构建文件所在目录（相对 workspace）；没找到时为空串。 */
  readonly buildRoot: string
  /** 构建文件在第几层找到的：1 = 根目录，2 = 直接子目录。 */
  readonly buildLayer: 1 | 2
  readonly candidates: readonly LaunchCandidate[]
  /** 扫描过程中跳过的目录（去重后的名字），让用户知道"为什么没扫到"。 */
  readonly skippedDirs: readonly string[]
  /** 触到上限而提前收工时的说明；正常结束为 undefined。 */
  readonly truncated?: string
  /** 扫了多少个文件、花了多久 —— 大仓库里这个数很关键。 */
  readonly stats: {
    readonly filesRead: number
    readonly dirsVisited: number
    readonly elapsedMs: number
  }
}

/** 扫描的上限与开关（核心与语言插件的 detect provider 共用）。 */
export interface DetectOptions {
  /** 单个模块最多读多少个源文件。 */
  readonly maxFilesPerModule: number
  /** 单文件字节上限。 */
  readonly maxFileBytes: number
  /** 是否给候选读端口提示。 */
  readonly readPorts: boolean
  /** 是否展开 Node 的 monorepo 子包。 */
  readonly expandWorkspaces: boolean
  readonly signal?: AbortSignal
}

/**
 * 插件侧 detect provider 的输入。
 *
 * `dir` 是核心正在探测的目录（相对工作区根；第 1 层是空串，第 2 层是子目录名）。
 * provider 需要读文件时用**自己插件 ctx 里的 `fs`**（钩子闭包捕获），核心不把
 * 宿主 fs 类型带进契约。
 */
export interface DetectContext {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** 正在探测的目录（相对工作区根；空串 = 根）。 */
  readonly dir: string
  readonly options: DetectOptions
}

/** 一个 detect provider 的产出：识别到的构建体系 + 候选（可选扫描计数）。 */
export interface DetectContribution {
  readonly kinds: readonly LaunchKind[]
  readonly candidates: readonly LaunchCandidate[]
  readonly stats?: {
    readonly filesRead: number
    readonly dirsVisited: number
    readonly skippedDirs?: readonly string[]
  }
}

// ───────────────────────── 运行配置（LaunchConfig） ─────────────────────────

/**
 * 一种运行配置模板的 id。
 *
 * ★ 不再是封闭枚举：模板由语言插件向核心注册（票 11 的契约），核心只查注册表。
 * 内建值：`spring-boot` / `java-application` / `maven-goal`（Java 插件注册）与
 * `npm-script` / `compose` / `command`（core 注册的通用逃生门）。
 * 存储里已有的旧值必须原样 revive（schema 收字符串）。
 */
export type LaunchConfigKind = string

// ───────────────────────── 配置能力（ADR-0014 / 票 01） ─────────────────────────

/**
 * 一条运行配置「不能做某件事」的稳定 code。
 *
 * ★ **改名等于破坏兼容**：客户端按它渲染文案（经 `reasonKey`），宿主日志/输出也
 *   记它。新增 code 只能追加，不能把旧 code 换成同义新词。
 *
 * - `invalid-config`：存储的形状坏了（缺 `run` / `via` 为空）——读的时候不炸，
 *   只把三项能力都判成不可用。
 * - `unknown-run-type`：`kind` 没有被任何已装语言插件注册（插件没装 / 版本旧）。
 * - `unknown-via`：执行策略没有被注册（旧客户端 / 手改的 `via`）。
 * - `fallback-unsupported`：配置要兜底模式，但模板没有声明兜底能力。
 * - `fallback-mismatch`：兜底配置的 `via` 与模板声明的兜底 `via` 不一致（存储脏）。
 * - `empty-command`：spawn 类策略没有命令（允许空 argv 的策略除外）。
 * - `missing-main-class`：dev 类策略必须有主类（`anchor.mainClass`），这个配置没有。
 * - `fallback-mode`：兜底模式（构建工具 spawn）不提供 JDWP / dev loop。
 * - `non-dev-strategy`：执行策略不是 dev 模式（source / maven / command…）。
 * - `no-dev-loop`：执行策略是 dev，但语言插件没有为这个模板注册可执行的 dev loop。
 */
export type ConfigCapabilityCode =
  | 'invalid-config'
  | 'unknown-run-type'
  | 'unknown-via'
  | 'fallback-unsupported'
  | 'fallback-mismatch'
  | 'empty-command'
  | 'missing-main-class'
  | 'fallback-mode'
  | 'non-dev-strategy'
  | 'no-dev-loop'

/**
 * 一项配置能力。
 *
 * 可用时只有 `{ ok: true }`；不可用时带稳定 `code` 与可渲染的原因 `reasonKey`
 * （客户端 i18n key；宿主自己的拒绝消息由 code 另给）。
 */
export type ConfigCapabilityItem =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ConfigCapabilityCode; readonly reasonKey: string }

/** 一条运行配置的三项能力：能否运行 / 能否调试 / 能否热更新。 */
export interface ConfigCapability {
  readonly run: ConfigCapabilityItem
  readonly debug: ConfigCapabilityItem
  readonly dev: ConfigCapabilityItem
}

/**
 * 这条配置从哪来的。
 *
 * ★ 它不是装饰：面板要据此显示「由 gutter 创建」「从旧启动列表迁移」，
 * 迁移/覆盖逻辑也要区分（`migration` 生成的配置 id 是稳定的，重复迁移是幂等的）。
 */
export type LaunchOrigin = 'gutter' | 'dialog' | 'suggestion' | 'agent' | 'migration'

/**
 * 一步怎么执行（执行策略 id）。
 *
 * ★ 由语言插件注册（`LaunchViaRegistration`），核心按注册信息决定走 spawn
 *   还是 dev 分支。内建值：`maven` / `java` / `command` / `compose`。
 */
export type LaunchVia = string

/** 锚点：这条配置对应**哪个文件的哪一处**。 */
export interface LaunchAnchor {
  /** 工作区相对路径。 */
  readonly file: string
  /** Java：主类全名。 */
  readonly mainClass?: string
  /** package.json：脚本名。 */
  readonly script?: string
  /** 锚点在文件里的行号（1-based，只用于展示/跳转，不参与启动）。 */
  readonly line?: number
}

/** 一步可执行动作。 */
export interface LaunchStep {
  readonly via: LaunchVia
  /** 完整 argv（宿主原样 spawn，客户端不拼）。dev 类 via 可为空（启动时算）。 */
  readonly argv: readonly string[]
  /** 模块目录（工作区相对；根模块是空串）。 */
  readonly module?: string
  /** 构建工具目标（`spring-boot:run` / `package` / …）。 */
  readonly goals?: readonly string[]
  /** 显示用的原文（只读展示，执行仍用 argv）。 */
  readonly display: string
}

/** 工具链引用：只存 id，不存路径（路径属于机器，id 属于配置）。 */
export interface LaunchToolchainRef {
  readonly jdk?: string
  readonly maven?: string
  /** Gradle（与 Maven 并列的构建工具工具链）。 */
  readonly gradle?: string
  readonly node?: string
  readonly packageManager?: 'npm' | 'pnpm' | 'yarn'
}

/** 端口策略。 */
export interface LaunchPortPolicy {
  /** `auto` = 从日志/配置识别；`off` = 不探测。 */
  readonly mode: 'auto' | 'off'
  readonly expected?: number
}

// ───────────────────────── 运行配置编辑器声明（模板 → 宿主 → 通用渲染器） ─────────────────────────

/**
 * 插件提供的界面文本：要么是普通字符串，要么是带英文回退的多语言映射。
 * 结构对齐 DSH 的 `LocalizedText`，客户端用当前 locale 的 `resolveText` 解析。
 */
export type RunConfigEditorText = string | { readonly en: string; readonly [locale: string]: string }

/** 编辑器分区：basic 常显；advanced 折叠，已有非默认值时自动展开。 */
export type RunConfigFieldSection = 'basic' | 'advanced'

/** 核心已有的可绑定配置字段。 */
export type RunConfigBuiltinField =
  | 'name'
  | 'cwd'
  | 'argv'
  | 'programArgs'
  | 'vmArgs'
  | 'env'
  | 'toolchain'
  | 'port'
  | 'fallback'
  | 'devStrategy'
  | 'autoHotReload'

/** 模板专属参数值的持久化类型（公共外壳之外，由模板解释）。 */
export type RunConfigOptionValue = string | number | boolean | readonly string[]

/** 字段写入哪里：核心配置字段，或模板自己的 options 命名空间。 */
export type RunConfigFieldBinding =
  | { readonly source: 'config'; readonly key: RunConfigBuiltinField }
  | { readonly source: 'option'; readonly key: string }

/** 核心提供的标准控件。插件只能从这个固定词表里选，不能携带任意组件。 */
export type RunConfigFieldControl =
  | 'text'
  | 'textarea'
  | 'tokens'
  | 'keyValue'
  | 'select'
  | 'toggle'
  | 'number'
  | 'portPolicy'
  | 'toolchain'

/** 下拉选项。 */
export interface RunConfigFieldOption {
  readonly value: string
  readonly label: RunConfigEditorText
}

/** 由核心求值的有限条件；不支持插件传入表达式或函数。 */
export interface RunConfigFieldCondition {
  /** 仅当没有选择兜底启动时显示（例如热更新策略）。 */
  readonly fallbackSelected?: false
}

/** 插件对模板表单的声明。 */
export interface RunConfigEditorDeclaration {
  readonly version: 1
  /**
   * 模板专属字段。标准字段可以只写 id（核心补全控件、绑定与默认文案），
   * 也可覆盖 label / hint / placeholder / section / order。
   * 自定义字段必须给出 control 与 option binding。
   */
  readonly fields?: readonly RunConfigEditorFieldDeclaration[]
}

/** 单个字段声明。 */
export interface RunConfigEditorFieldDeclaration {
  readonly id: string
  readonly section?: RunConfigFieldSection
  readonly order?: number
  readonly label?: RunConfigEditorText
  readonly hint?: RunConfigEditorText
  readonly placeholder?: RunConfigEditorText
  /** 自定义字段必填。 */
  readonly control?: RunConfigFieldControl
  /** 自定义字段必填，且只能写模板自己的 options。 */
  readonly binding?: { readonly source: 'option'; readonly key: string }
  /** select 控件的选项。 */
  readonly options?: readonly RunConfigFieldOption[]
  readonly when?: RunConfigFieldCondition
}

/** 宿主投影后的字段视图：客户端只按这份数据渲染。 */
export interface RunConfigFieldView {
  readonly id: string
  readonly binding: RunConfigFieldBinding
  readonly control: RunConfigFieldControl
  readonly section: RunConfigFieldSection
  readonly order: number
  readonly label: RunConfigEditorText
  readonly hint?: RunConfigEditorText
  readonly placeholder?: RunConfigEditorText
  readonly options?: readonly RunConfigFieldOption[]
  readonly when?: RunConfigFieldCondition
}

/** 模板显式声明的工具链选择器信息（标签来自 ToolchainSpec，不来自语言判断）。 */
export interface RunConfigToolchainView {
  readonly kind: string
  readonly label: string
}

/** 宿主交给通用渲染器的完整编辑视图。 */
export interface RunConfigEditorView {
  readonly version: 1
  readonly fields: readonly RunConfigFieldView[]
  readonly toolchain?: RunConfigToolchainView
}

/** 一条运行配置。 */
export interface LaunchConfig {
  /** `cfg_<base36>`；storageDomain 的 key 必须匹配 `[a-zA-Z0-9_-]+`。 */
  readonly id: string
  /** 用户可见的名字，默认取主类简单名 / 脚本名。 */
  readonly name: string
  readonly kind: LaunchConfigKind
  readonly origin: LaunchOrigin
  /** gutter 创建时才有；对话框手填命令的配置没有锚点。 */
  readonly anchor?: LaunchAnchor
  /** 工作区相对；空串 = 工作区根。 */
  readonly cwd: string
  /** 执行策略（字段按 `via` 取）。 */
  readonly run: LaunchStep
  /** 程序参数（跟 argv 里已有的一起用，追加在末尾）。 */
  readonly programArgs: readonly string[]
  /** JVM / 运行器参数（由模板的 `augmentArguments` 决定怎么拼）。 */
  readonly vmArgs: readonly string[]
  /** 环境变量（字面量）。 */
  readonly env: Readonly<Record<string, string>>
  /**
   * 模板专属参数（由声明了对应 option 字段的模板解释）。
   * 核心只负责保存和原样回传，不解释 key 的含义；缺省不落盘。
   */
  readonly options?: Readonly<Record<string, RunConfigOptionValue>>
  /** 工具链覆盖：不填 = 继承工作区。 */
  readonly toolchain?: LaunchToolchainRef
  readonly port?: LaunchPortPolicy
  /**
   * 高级热更新策略覆盖（票 10）：`jbr` / `jrebel` 互斥，替换默认策略；
   * 缺省 = 自动（devtools > JDI）。
   */
  readonly devStrategy?: 'jbr' | 'jrebel'
  /**
   * 启动后自动开启热更新（持久化在运行配置里，跨宿主重启保留）。
   *
   * 仅对支持热更新的配置生效（当前为 Java/Maven dev loop）；启动成功后宿主自动
   * attach，失败不阻断启动。缺省 / `false` = 维持普通启动，手动 attach。
   */
  readonly autoHotReload?: boolean
  /**
   * 显式「兜底模式」：Spring Boot 类配置默认走 `via: 'java'`（宿主解析 classpath）；
   * 勾选后改用构建工具自己的 run 目标（`mvn spring-boot:run`）。
   *
   * 只有声明了 `fallback` 的运行类型模板才支持；缺省/`false` = 默认 java 启动。
   */
  readonly fallback?: boolean
  /**
   * 配置能力（ADR-0014）：**宿主**在启动归一化之后解析出来的事实能力，
   * 随配置视图交给客户端（`launchList` 的每一条都有）。
   *
   * ★ 只出现在视图里，不是存储字段：落盘 schema 刻意不声明它（派生值不持久化，
   *   否则会出现"存储里的能力和当前插件注册不一致"的第二真相）。
   * 旧宿主不会给这个字段，客户端遇到缺失只能显示「不可用 + 需要升级」，
   * 不许回退到用 `run.via` 自行推导。
   */
  readonly capability?: ConfigCapability
  /** 同一配置最多同时跑几个实例（默认 1）。 */
  readonly maxInstances: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** 一个工作区的全部运行配置。 */
export interface LaunchConfigFile {
  readonly workspaceRoot: string
  readonly configs: readonly LaunchConfig[]
  readonly updatedAt: number
}

// ───────────────────────── 客户端 → 宿主的锚点请求 ─────────────────────────

/**
 * gutter ▶ 点击时客户端发的东西。
 *
 * ★ 只有"我在哪个文件的哪一处"，**没有命令**。宿主读磁盘文件、交给注册表里
 * 对应语言插件的锚点 provider 算 argv（反幻觉原则）。
 */
export interface LaunchAnchorRequest {
  /** 工作区相对文件路径。 */
  readonly file: string
  /** 客户端认出来的锚点种类（开放的权限串；宿主会按 `want` 找 provider 重新校验）。 */
  readonly want: string
  /** 插件自定义的锚点事实（如 Java 主类；宿主/插件会拿文件内容核对）。 */
  readonly mainClass?: string
  /** package.json：脚本名。 */
  readonly script?: string
}

/** `launchCreateFromAnchor` 的返回体。 */
export interface LaunchAnchorResult {
  /** 成功时是**已保存**的配置。 */
  readonly config?: LaunchConfig
  /** 已有同锚点的配置时它会被复用（不重复建），这里是它的 id。 */
  readonly reused?: boolean
  /** 失败原因（给人看）。 */
  readonly reason?: string
}

// ───────────────────────── 语言插件的锚点 provider ─────────────────────────

/**
 * 运行锚点 materialize 的输入（核心读好磁盘文本后交给语言插件）。
 *
 * 插件**不信任** `mainClass` / `script`（客户端给的）：必须用 `text` 重新校验，
 * 和旧实现「宿主拿磁盘版本再认一次」是同一条原则。
 */
export interface AnchorMaterializeInput {
  /** 工作区根（绝对）。 */
  readonly root: string
  /** 工作区相对文件路径。 */
  readonly file: string
  /** 客户端认出来的种类（`java` / `npm-script`）。 */
  readonly want: string
  /** 宿主读到的**磁盘**文本（不是编辑器缓冲区）。 */
  readonly text: string
  readonly mainClass?: string
  readonly script?: string
  /** 宿主平台（`win32` 时要 `mvnw.cmd`）。 */
  readonly platform: string
  /** 时间戳（测试可注入）。 */
  readonly now: number
  /**
   * 宿主为这个工作区解析出的构建端口（可选）。
   *
   * 有构建工具时，锚点问「这个文件属于哪个构建单元」只经端口，不自己读构建
   * 文件；没有构建工具时省略，语言插件退回单文件运行。`JvmBuildPort` 是
   * `BuildToolContribution` 的结构子集，避免本模块反向依赖 `language.ts`。
   */
  readonly build?: JvmBuildPort
}

/** 锚点 materialize 的结果。 */
export type AnchorMaterializeResult =
  | { readonly ok: true; readonly config: LaunchConfig }
  | { readonly ok: false; readonly reason: string }
