/**
 * 工具链契约：一种工具链种类的声明（种类、路径归一化、版本探测、解析、可选安装），
 * 以及核心注入给消费者的窄端口。
 *
 * 决策见 `docs/adr/0018-language-build-tool-separation.md` 与
 * `docs/adr/0021-global-settings-and-toolchain-defaults.md`（决策 5 被
 * `toolchain-explicit` 修订）：
 * - 核心不再内置任何具体种类，全部由插件声明；
 * - 解析只剩**显式三层**（运行配置 > 项目配置 > 全局设置）：规格不读环境变量、
 *   不扫盘、不枚举候选；
 * - 安装结果都是**工具链自己的形状**，核心不解释具体种类；
 * - 路径归一化与环境变量映射显式接收平台参数，不读 `process.platform`。
 *
 * 本模块零 IO、零 cordis、零 React：只有类型。
 */

import type { IdeConfigDomainDeclaration } from './ide-config-domain.js'

/**
 * 工具链窄端口：消费者（构建工具插件、JVM 适配器）只要「这个工作区该用哪个」。
 *
 * 实现在核心（`runs/src/launch/toolchain-port.ts`）；契约在这里，插件的类型
 * 依赖只需要 `shared/toolchain` 一个出口。
 */
export interface ToolchainPort {
  /** 按 kind 解析这个工作区该用的那个路径；解析不出时 undefined。 */
  resolve(kind: string): Promise<{ readonly path: string; readonly version?: string } | undefined>
}

/** 解析结果来自显式三层里的哪一层（ADR-0021 决策 5）。 */
export type ToolchainResolvedSource = 'project' | 'global'

/** 解析出来的工具链路径。 */
export interface ToolchainResolvedPath {
  readonly path: string
  readonly version?: string
  /** 这个结果来自哪一层；省略 = 规格没标（UI 不展示来源）。 */
  readonly source?: ToolchainResolvedSource
  /**
   * 这个值是**工作区自带的可执行入口**（例如项目里的 wrapper）。
   *
   * wrapper 不是探测：它是工作区事实，存在即视为该项目已配置（spec 决策 3）。
   * 核心据此在运行期区分"项目自己给的答案"和"用户填的路径"。
   */
  readonly wrapper?: boolean
}

/** 全局设置的字段类型（固定几种，不引入 JSON-Schema）。 */
export type ToolchainSettingType = 'path' | 'string' | 'enum' | 'boolean'

/** 枚举字段的一个选项。 */
export interface ToolchainSettingOption {
  /** 存进设置文件的值。 */
  readonly value: string
  /** 文案 key（客户端插件注册 8 语言）。 */
  readonly label: string
}

/**
 * 工具链规格声明的**全局设置字段**（ADR-0021 决策 3 / 票 03）。
 *
 * 外壳按它渲染固定行；`label` 是稳定 key，由插件客户端注册文案，外壳只 join。
 * `validate` 是纯函数，返回可读错误或 undefined；密钥字段由后续凭据存储承接。
 */
export interface ToolchainSettingField {
  /** 键（相对本 kind；落盘为 `<kind>.<key>`）。 */
  readonly key: string
  /** 文案 key（客户端注册）。 */
  readonly label: string
  readonly type: ToolchainSettingType
  /** 默认值（空 = 没有默认）。 */
  readonly default?: string
  /** enum 的候选值。 */
  readonly options?: readonly ToolchainSettingOption[]
  /** 占位提示（文案 key）。 */
  readonly placeholder?: string
  /** 是否是密钥（不落普通设置文件；v1 只标记，后续接凭据存储）。 */
  readonly secret?: boolean
}

/** FNV-1a 32 位（base36）：工具的稳定 id 只需要稳定与分散，不需要密码学强度。 */
function stableHash(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

/**
 * 由「种类 + 路径」算稳定工具链 id（`<kind>_<hash>`）。
 *
 * 项目配置与运行配置里存的是这个 id（同一套算法在核心与插件之间必须一致，
 * 否则换机器 / 升级后引用失配）；把算法放在契约里是唯一的事实来源。
 * @param kind - 工具链种类（规格自己声明）。
 * @param path - 安装目录 / 可执行文件 / 命令名。
 * @returns 稳定 id。
 */
export function toolchainIdOf(kind: string, path: string): string {
  return `${kind}_${stableHash(`${kind}:${path}`)}`
}

/** 安装选项：版本与发行版由调用方（用户或 AI 计划）选择。 */
export interface ToolchainInstallOptions {
  readonly version?: string
  readonly vendor?: string
  /** 已安装也重新下载覆盖（缺省 = 幂等跳过）。 */
  readonly force?: boolean
}

/**
 * 解析的上下文。
 *
 * 由**核心**在动作发生的那一刻构造并显式传入：规格（插件）不读进程环境、
 * 不自己再读一次项目配置 —— 「按工作区解析」这件事只有一个事实来源。
 *
 * 上下文里**没有环境变量**：解析只剩显式三层，`JAVA_HOME` / `PATH` 不是输入。
 */
export interface ToolchainResolveContext {
  /** 工作区根（绝对路径）。 */
  readonly root: string
  /** 平台（`process.platform` 的值）；契约不读进程平台。 */
  readonly platform: string
  /**
   * 项目配置里的工具链选择（`project.json` 的 `toolchain` 段，扁平键值）。
   *
   * 规格自己按 `projectToolchain[自己的 kind]` 取；核心不解释具体种类。
   */
  readonly projectToolchain: Readonly<Record<string, string>>
  /**
   * 本 kind 的全局设置值切片（`<kind>.<field>` 已去掉前缀；ADR-0021）。
   *
   * 规格自己决定怎么用（例如 `path` / `packageManager`）；没有设置时是空对象。
   */
  readonly settings?: Readonly<Record<string, string>>
}

/**
 * 安装动作的上下文：解析事实 + 安装用的环境变量 + 全局工具链目录（安装位置）。
 *
 * 这里的 `env` 是**安装自检子进程**的基础环境（自检命令要用的变量由规格自己取），
 * 不是解析输入。
 */
export interface ToolchainInstallContext extends ToolchainResolveContext {
  /** 安装自检子进程的基础环境（宿主 env + 已解析的工具链）。 */
  readonly env: Readonly<Record<string, string | undefined>>
  /** 全局工具链目录（产品下载/安装的落地位置，跨工作区共享）。 */
  readonly toolchainRoot: string
}

/**
 * 安装结果：成功分支带可读信息、安装产物（目录/可执行文件）与版本；失败分支
 * 带可读原因与下一步。
 *
 * `stage` / `cancelled` / `details` 是**给端点原样透传**的诊断信息：核心不认识
 * 具体阶段名，只把它交回调用方（`details` 由规格定义，核心不解释）。
 */
export type ToolchainInstallResult =
  | {
      readonly ok: true
      readonly message?: string
      /** 安装目录或可执行文件路径（规格自己定义语义）。 */
      readonly value?: string
      readonly version?: string
      /** 由规格定义的附加结果；核心原样透传，不解释。 */
      readonly details?: Readonly<Record<string, unknown>>
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly hint?: string
      /** 失败阶段（规格的稳定字符串；核心只透传）。 */
      readonly stage?: string
      /** 用户取消（不是报错）。 */
      readonly cancelled?: boolean
      /** 由规格定义的附加结果；核心原样透传，不解释。 */
      readonly details?: Readonly<Record<string, unknown>>
    }

/**
 * 校验一个全局设置值（纯函数；宿主与设置页共用）。
 *
 * 空串 = 未设置，永远合法（清除同名键）。其余按字段类型给稳定可读原因；
 * 返回值只用于诊断/表单错误，不参与落盘格式。
 * @param field - 字段描述符。
 * @param value - 用户输入/补丁值。
 * @returns 可读错误；合法时 undefined。
 */
export function toolchainSettingError(field: ToolchainSettingField, value: string): string | undefined {
  if (value === '') return undefined
  if (value.length > 4096) return 'value is too long'
  if (value.includes('\u0000')) return 'value contains a NUL character'
  switch (field.type) {
    case 'enum':
      if (field.options === undefined) return undefined
      return field.options.some((option) => option.value === value)
        ? undefined
        : `value must be one of: ${field.options.map((option) => option.value).join(', ')}`
    case 'boolean':
      return value === 'true' || value === 'false' ? undefined : 'value must be true or false'
    case 'path':
    case 'string':
      return undefined
  }
}

/** 一种工具链种类的声明。 */
export interface ToolchainSpec {
  /** 种类标识（插件定义的稳定字符串）；核心按这个键解析。 */
  readonly kind: string
  readonly label: string
  /**
   * 这个工具链的全局设置字段（ADR-0021 / 票 03）。
   *
   * 外壳按描述符渲染「环境与工具链」设置页；省略 = 这个工具链没有可配置项。
   */
  readonly settings?: readonly ToolchainSettingField[]
  /**
   * 旧位置的全局覆盖（迁移提示用；ADR-0021 决策 8）。
   *
   * 返回字段 key → 旧值。设置页显示「旧覆盖：…」并允许导入到全局设置；
   * 不自动写盘。省略 = 这个工具链没有旧字段。
   */
  readonly legacySettings?: () => Readonly<Record<string, string>>
  /**
   * 这个工具链的设置节所属的 IDE 配置域（IDE 配置票 03）。
   *
   * 结构是共享 `IdeConfigDomainRef` 的子集（`id` / `order` / `label` / 可选
   * `description`）；同一域的多个声明必须逐字一致。省略 = 旧插件：设置页按
   * 单节域回退，行为与旧版一致。
   */
  readonly domain?: IdeConfigDomainDeclaration
  /**
   * 设置节在域内的顺序（spec 的「节内 order」；只在域内比较，不是全局顺序）。
   *
   * 省略 = 由设置页按 catalog 顺序兜底。
   */
  readonly sectionOrder?: number
  /**
   * 这个设置节的贡献方包名（spec 的 `owner`；只用于「高级」里的来源展示与排障）。
   *
   * 第一方插件填自己的包名；省略 = 由设置页按生成者兜底（旧插件没有来源信息）。
   */
  readonly owner?: string
  /** 把用户输入归一化成可比较的路径 / 可执行文件；平台显式传入。 */
  readonly normalizePath: (raw: string, platform: string) => string
  /**
   * 读一个已经解析出来的路径的版本；读不出来返回 undefined。
   *
   * 这是版本读法的**唯一实现**：设置页保存时的校验与运行期的版本补全都调它，
   * 核心不再按具体工具写正则。
   */
  readonly probeVersion: (path: string) => Promise<string | undefined>
  /**
   * 解析这个工作区该用的那一套。优先级只能是显式三层：
   * 项目配置 → 项目自带 wrapper（工作区事实）→ 全局设置。
   *
   * 不读环境变量、不扫盘、不枚举候选：解析不到返回 undefined，消费者给可读降级。
   */
  readonly resolve: (ctx: ToolchainResolveContext) => Promise<ToolchainResolvedPath | undefined>
  /** 安装（可选）；不提供表示这种工具链只能手工准备。 */
  readonly install?: (
    options: ToolchainInstallOptions,
    ctx: ToolchainInstallContext,
    signal?: AbortSignal,
  ) => Promise<ToolchainInstallResult>
  /** 由解析结果推导子进程环境变量；平台显式传入。 */
  readonly envOf: (
    resolved: ToolchainResolvedPath,
    base: Readonly<Record<string, string>>,
    platform: string,
  ) => Record<string, string>
}

// ─────────────────────────── 运行期工具链缺口 ───────────────────────────

/**
 * 为什么会拒绝启动。
 *
 * - `toolchain.missing`：三层（运行配置 > 项目配置 > 全局设置）都没有值；
 * - `toolchain.pathInvalid`：有值，但那个路径上找不到可执行文件；
 * - `toolchain.versionMismatch`：有值，但不满足项目要求（目前只对 JVM 工具链判）。
 */
export type ToolchainIssueCode =
  | 'toolchain.missing'
  | 'toolchain.pathInvalid'
  | 'toolchain.versionMismatch'

/**
 * 一次"环境不够用"的结论 —— 运行期唯一会说话的地方，也是设置页校验与 AI 读的
 * 同一份形状。文案由客户端按 `code` + `expected` / `found` 拼，宿主不拼人话。
 */
export interface ToolchainIssue {
  /** 哪个工具链（规格声明的 kind）。 */
  readonly kind: string
  readonly code: ToolchainIssueCode
  /** 项目要求的版本（有要求时）。 */
  readonly expected?: string
  /** 实际解析到的值（版本号或路径）。 */
  readonly found?: string
  /** 唯一修复入口：打开设置里的哪一行。 */
  readonly fix: {
    readonly kind: 'open-settings'
    /** 设置页签 id。 */
    readonly section: string
    /** 页内要定位的行/字段 id。 */
    readonly target?: string
  }
}
