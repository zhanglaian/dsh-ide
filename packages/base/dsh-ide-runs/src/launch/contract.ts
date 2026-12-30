/**
 * 运行配置（LaunchConfig）的契约 —— v3 的**新事实来源**。
 *
 * ## 为什么要有这一层
 *
 * 启动管理 v2 的列表只存"扫描出来的某一行"（`PlanEntry.key` = target id），
 * 后果是：扫描器没跑过 / 缓存失效 → 列表里的东西**点不动**；用户想改命令、
 * 加 env、换 JDK → 无处可改。IDEA 的心智模型是"**运行配置是一等公民**"：
 * 它有名字、有锚点、有可编辑的执行参数，扫描结果只是"建议"。
 *
 * ## 与扫描结果的关系（反幻觉的那条线没有变）
 *
 * 客户端只给**锚点**（文件 + 主类 / 脚本名），argv 由宿主读**磁盘上的真实文件**
 * 算出来。浏览器里依然一个字符的命令都不拼。
 *
 * ## 票 12 起：类型搬到了 shared
 *
 * Java 的运行配置模板/锚点识别搬进独立语言插件（`dsh-ide-lang-java`），
 * 插件与核心都必须 import 同一份类型，所以 `LaunchConfig` / `LaunchStep` /
 * `LaunchAnchor` / `LaunchAnchorRequest` 等**搬到了
 * `@zhangzhian/dsh-ide-shared/launch`**。这里只 re-export，保持本包内部
 * 与客户端 bundle 的旧 import 路径不变。
 *
 * 仍然留在这里的是"只有 runs 自己用"的东西：项目配置（ADR-0004）与迁移细节。
 */
import type { LaunchPortPolicy, RunConfigEditorView } from '@zhangzhian/dsh-ide-shared/launch'

// ─────────────────── 票 05：运行配置的「服务成员」标记 ───────────────────
//
// `LaunchConfig` 由 `@zhangzhian/dsh-ide-shared/launch` 拥有（跨语言插件
// 共享）。`serviceMember` 是**运行体系自己的**运行配置字段（哪个窗口收这条配置
// 的实例），不属于语言插件契约，所以在这里做 **module augmentation** 而不是改
// shared：
//
// - 两端都编译进同一份类型（宿主 `launch/*` 与客户端 bundle 都 import 本文件）；
// - 落盘 schema 与 revive 在本包的 `launch/store.ts` 里同步（过滤式 schema 的
//   老坑：少写一个字段 = 加了服务、重启后没了）；
// - 语义：`true` = 服务成员；`undefined`/`false` = 普通配置（旧配置缺省即普通）。
declare module '@zhangzhian/dsh-ide-shared/launch' {
  interface LaunchConfig {
    /** 票 05：这条配置被显式加入了「服务」窗口（跟配置走、跨会话记住）。 */
    readonly serviceMember?: boolean
  }
}

// ───────────────────────── 从 shared 重导出（旧路径兼容） ─────────────────────────

export type {
  AnchorMaterializeInput,
  AnchorMaterializeResult,
  ConfigCapability,
  ConfigCapabilityCode,
  ConfigCapabilityItem,
  LaunchAnchor,
  LaunchAnchorRequest,
  LaunchAnchorResult,
  LaunchConfig,
  LaunchConfigFile,
  LaunchConfigKind,
  LaunchKind,
  LaunchOrigin,
  LaunchPortPolicy,
  LaunchStep,
  LaunchToolchainRef,
  LaunchVia,
  RunConfigBuiltinField,
  RunConfigEditorDeclaration,
  RunConfigEditorFieldDeclaration,
  RunConfigEditorText,
  RunConfigEditorView,
  RunConfigFieldBinding,
  RunConfigFieldCondition,
  RunConfigFieldControl,
  RunConfigFieldOption,
  RunConfigFieldSection,
  RunConfigFieldView,
  RunConfigOptionValue,
  RunConfigToolchainView,
} from '@zhangzhian/dsh-ide-shared/launch'

// 本文件内部还要用到它们（ProjectRunDefaults 的 port 字段）。
export type { LaunchConfig as LaunchConfigType } from '@zhangzhian/dsh-ide-shared/launch'

/** 一个运行配置模板的**客户端视图**（表单的「启动方式」选择用）。 */
export interface RunTypeView {
  /** 模板 id（= `LaunchConfig.kind`）。 */
  readonly id: string
  /** 显示名。 */
  readonly label: string
  /** 默认执行策略（java 配置是 `java`）。 */
  readonly via: string
  /** 这个模板显式使用的工具链 kind；省略 = 不需要工具链选择。 */
  readonly toolchainKind?: string
  /** 兜底模式的执行策略；没有 = 这个模板不支持兜底（表单不显示选择）。 */
  readonly fallbackVia?: string
  /** 这个模板是否支持「热更新启动」（dev loop 可用；运行页据此显示独立入口）。 */
  readonly devCapable: boolean
  /**
   * 宿主组装好的运行配置编辑视图。
   * 旧宿主没有该字段：新客户端显示模板信息不可用，不按 kind 猜字段。
   */
  readonly editor?: RunConfigEditorView
}

/** 一次「从锚点建配置」的结果（宿主内部用，带上要落盘的东西）。 */
export interface MaterializedConfig {
  readonly config: import('@zhangzhian/dsh-ide-shared/launch').LaunchConfig
  /** 已有同锚点配置时为它的 id。 */
  readonly existingId?: string
}

// ───────────────────────── 旧启动列表 → 运行配置 ─────────────────────────

/**
 * 旧 `PlanEntry` 落成配置时的**稳定 id 前缀**。
 *
 * ★ 迁移必须幂等：同一个 targetId 无论迁几次都要落在同一个 id 上，
 * 否则用户每重启一次宿主就多一套配置。用哈希而不是随机串。
 */
export const MIGRATED_ID_PREFIX = 'cfg_migrated_'

// ───────────────────── 项目配置（ADR-0004 / 票 03） ─────────────────────
//
// 这些类型**两端共用**：宿主写读写端点，客户端弹窗与运行配置对话框读它们。
// 所以放在这个零运行时依赖的文件里（不能放 `project-config.ts` —— 那个模块
// 带着 fs 与 toolchain 的值导入，浏览器 bundle 不该碰）。

/** 项目配置里的工具链：存**路径**（本机相关），不存 id。 */
export interface ProjectToolchainConfig {
  /** JDK：安装目录 / `bin` / `bin/java` 三种写法都认。 */
  readonly jdk?: string
  /** Maven：安装目录或 `mvn` 可执行文件，也可以是 PATH 上的命令名。 */
  readonly maven?: string
  /** Node：安装目录或 `node` 可执行文件。 */
  readonly node?: string
  /**
   * 其它语言声明的工具链字段（`python` 等）：键 = 语言插件声明的字段 id。
   *
   * 开放索引签名是 ADR-0021 决策 9 的边界：未知键原样保留、写回不丢。
   */
  readonly [kind: string]: string | undefined
}

/**
 * 项目级「运行默认值」：新建运行配置时的初值（07 的弹窗编辑它们）。
 *
 * ★ 形状定稿（2026-11-16，D5）：只放**可执行的东西**，和 `LaunchConfig`
 *   同名字段一一对应；字段全部可选，缺省 = 继承 UI/全局默认。
 */
export interface ProjectRunDefaults {
  /** 新建配置的默认工作目录（工作区相对；空串 = 工作区根）。 */
  readonly cwd?: string
  /** 新建配置的默认 JVM 参数（仅直接 java 启动时进 argfile）。 */
  readonly jvmArgs?: readonly string[]
  /** 新建配置的默认程序参数（在 java 主类之后 / maven 参数之后）。 */
  readonly programArgs?: readonly string[]
  /** 新建配置的默认端口策略。 */
  readonly port?: LaunchPortPolicy
}

/** `.dshremote/project.json` 的内容（schema 唯一来源：`runs/src/launch/project-config.ts`）。 */
export interface ProjectConfig {
  /** 工具链：存**绝对路径**（本机配置；不存 id —— id 是运行配置的东西）。 */
  readonly toolchain?: ProjectToolchainConfig
  /** 项目级环境变量（注入 spawn / 终端 / dev 编译；运行配置的 env 更高）。 */
  readonly env?: Readonly<Record<string, string>>
  /** 项目级运行默认值（07 弹窗填写，供新建运行配置取初值）。 */
  readonly run?: ProjectRunDefaults
}

/** 项目配置的一条可读诊断（读坏了也不阻塞加载，只是要告诉用户）。 */
export interface ProjectConfigDiagnostic {
  readonly code: 'invalid-json' | 'invalid-field' | 'missing-path' | 'unreadable'
  readonly message: string
}

/** `runs/projectConfig` 的返回体（客户端弹窗初值 + 诊断）。 */
export interface ProjectConfigView {
  /** `.dshremote/project.json` 的绝对路径。 */
  readonly path: string
  /** 文件在不在；false = 回退全局设置（不是错误）。 */
  readonly exists: boolean
  readonly config: ProjectConfig
  readonly diagnostics: readonly ProjectConfigDiagnostic[]
}

/** 一个工作区可选的工具链条目（运行配置的工具链选择器按 kind 使用）。 */
export interface WorkspaceToolchainEntry {
  /** 稳定 id（`jdk_<hash>`），运行配置里存的就是它。 */
  readonly id: string
  readonly kind: 'jdk' | 'maven' | 'node' | (string & {})
  /** 路径或 PATH 上的命令名。 */
  readonly path: string
  readonly source: 'detected' | 'manual'
  /** 人看得懂的来源（`project config` / `JAVA_HOME` / `~/java`）。 */
  readonly label?: string
  /** 探测到的版本（`21.0.12` / `3.9.9`；探测失败时省略）。 */
  readonly version?: string
  /** 工作区自带的 wrapper（`mvnw` / `gradlew`）；项目配置页据此显示「项目自带」。 */
  readonly wrapper?: boolean
}

/** `runs/toolchains` 的返回体。 */
export interface WorkspaceToolchainsView {
  /** 没有任何运行配置覆盖时的默认解析（每类最多一个 id）。 */
  readonly resolved: import('@zhangzhian/dsh-ide-shared/launch').LaunchToolchainRef
  /** 可选条目（按优先级顺序：项目配置在前，环境变量在后）。 */
  readonly entries: readonly WorkspaceToolchainEntry[]
  /** 日志头那一行（"JDK java-21 · Maven maven-3.9.8"）。 */
  readonly line: string
  /** 项目配置的读诊断（坏 JSON / 不存在的路径），UI 原样显示。 */
  readonly diagnostics: readonly string[]
}
