/**
 * 全局设置的**线上契约**（客户端与宿主共用；不含 Node 依赖）。
 *
 * 形状与 `settings/global.ts` 的文件/纯函数模块分开：客户端 bundle 只 import
 * 这里，不能把 `node:fs` 拉进浏览器。
 */
import type { IdeConfigDomainDeclaration } from '@zhangzhian/dsh-ide-shared/ide-config-domain'
/** 设置页/端点用的视图（带文件状态与旧字段提示）。 */
export interface GlobalSettingsView {
  /** 设置文件绝对路径。 */
  readonly path: string
  /** 文件在不在；false = 还没写过（不是错误）。 */
  readonly exists: boolean
  /** 当前值（已归一化；未知键保留）。 */
  readonly values: Readonly<Record<string, string>>
  /** 旧位置里的覆盖值（本版本只有 `jdk.path` ← `runs.devJavaPath`）。 */
  readonly legacy: Readonly<Record<string, string>>
  /** 可读诊断（损坏 / 非法键被丢弃等）；空数组 = 正常。 */
  readonly diagnostics: readonly string[]
}

/** 一次写入的补丁：`set` 里的空串 = 删除该键。 */
export interface GlobalSettingsPatch {
  readonly set?: Readonly<Record<string, string>>
  readonly remove?: readonly string[]
}

/** 一个全局设置字段的线上视图（含当前值）。 */
export interface GlobalSettingsFieldView {
  /** 字段键（相对 kind；落盘为 `<kind>.<key>`）。 */
  readonly key: string
  /** 文案 key（客户端 8 语言注册；缺省时显示 key 末段）。 */
  readonly label: string
  readonly type: 'path' | 'string' | 'enum' | 'boolean'
  readonly options?: readonly { readonly value: string; readonly label: string }[]
  readonly placeholder?: string
  readonly secret?: boolean
  /** 默认值（描述符声明；空串 = 没有默认）。 */
  readonly defaultValue?: string
  /** 当前值（空串 = 未设置）。 */
  readonly value: string
  /** 旧位置里的值（只在页面提示/导入用）。 */
  readonly legacyValue?: string
}

/** 一个工具链 kind 的字段组。 */
export interface GlobalSettingsKindView {
  readonly kind: string
  /** 显示名（宿主给的英文/插件 label；客户端可优先按 kind 本地化）。 */
  readonly label: string
  /**
   * 这个 kind 的设置节所属的 IDE 配置域（IDE 配置票 03）。
   *
   * 来自 `ToolchainSpec.domain`；旧宿主 / 旧规格省略 = 客户端按单节域回退。
   */
  readonly domain?: IdeConfigDomainDeclaration
  /** 设置节在域内的顺序（来自 `ToolchainSpec.sectionOrder`；旧数据省略）。 */
  readonly order?: number
  /**
   * 贡献方包名（来自 `ToolchainSpec.owner`；spec 的 `owner`）。
   *
   * 客户端「高级」节的来源列表用它回答「这个节是哪个插件提供的」；旧数据省略。
   */
  readonly owner?: string
  readonly fields: readonly GlobalSettingsFieldView[]
}

/** 设置页的目录视图：全局值 + 所有已注册工具链的字段 + 语言服务描述符。 */
export interface GlobalSettingsCatalogView extends GlobalSettingsView {
  readonly kinds: readonly GlobalSettingsKindView[]
}
