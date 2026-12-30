/**
 * 语言插件消费的**核心通用端口**（结构类型；本包不 import runs）。
 *
 * ## 为什么是结构类型
 *
 * 语言插件与核心是两个发布包（ADR-0023 第 8 条：语言能力归插件、进程/协议归核心），
 * 互相不 import。票 06 需要读票 05 的标准设置（`<serviceId>.path` / `.version` /
 * `.installPolicy` / `.trace`），于是核心 provide 一个语言无关的只读端口
 * 宿主注入的设置端口（v1 服务已删除；形状保留为结构契约），本包用下面的结构声明消费：
 * 形状漂移由两边的编译期类型 + 适配器单测（fake 端口）发现。
 *
 * ## 为什么不是扩展 `LspResolveContext`
 *
 * `TypeScriptLanguageServiceAdapter` / `LspResolveContext` 是 ADR-0023 冻结的注册面；
 * 为"某个适配器想读设置"改冻结契约，等于让每个后续语言都得跟着改标准。窄端口是
 * 显式、可缺省（没有 runs 时 adapter 用内置默认值）的旁路。
 */

/** 设置字段的生效来源（ADR-0021：项目 > 全局 > 内置）。 */
export type LanguageServiceEffectiveSource = 'project' | 'global' | 'builtin'

/** 一个字段的生效值 + 来源。 */
export interface LanguageServiceEffectiveValue {
  readonly value: string
  readonly source: LanguageServiceEffectiveSource
}

/**
 * 一个服务的四个标准设置（与票 05 的 `LanguageServiceEffectiveSettings` 结构一致）。
 *
 * 适配器只消费 `path`（服务路径覆盖）、`version`（版本 pin，探测结果里回报给检查
 * helper）与 `trace`（映射成 tsserver 的 `--log-level`）；`installPolicy` 由设置页
 * 消费，适配器不读。
 */
export interface LanguageServiceEffectiveSettings {
  readonly path: LanguageServiceEffectiveValue
  readonly version: LanguageServiceEffectiveValue
  readonly installPolicy: LanguageServiceEffectiveValue
  readonly trace: LanguageServiceEffectiveValue
}

/**
 * 一件产物的两个生效设置（与核心设置端口 `artifact()` 的结构一致；spec §2）。
 *
 * `mode` = `auto` 用自动来源 / `manual` 只用配置路径；`path` = 手动模式的路径。
 * 形状漂移由两边的类型检查 + 适配器单测（fake 端口）发现。
 */
export interface LanguageServiceArtifactSettings {
  /** `auto` / `manual` + 来源。 */
  readonly mode: LanguageServiceEffectiveValue
  /** 手动路径 + 来源（server 产物在自身键为空时由核心回退既有 `<serviceId>.path`）。 */
  readonly path: LanguageServiceEffectiveValue
}

/**
 * 核心提供的语言服务设置端口（宿主注入的设置端口（v1 服务已删除；形状保留为结构契约））。
 *
 * 缺失是合法状态（旧核心 / 单测）：适配器按内置默认值工作。
 */
export interface LanguageServiceSettingsPort {
  /**
   * 一个服务在一个工作区里的四字段生效值。
   *
   * @param serviceId - 服务 id（本包固定 `typescript`）。
   * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
   */
  effective(serviceId: string, root: string): Promise<LanguageServiceEffectiveSettings>
  /**
   * 一件产物在一个工作区里的生效设置（模式 + 手动路径）。
   *
   * **可选**：旧宿主没有这个方法时适配器按内置默认（`auto` / 空路径）降级，不抛
   * （spec §1 设置端口：旧宿主没有 `artifact()` 时按 builtin 默认）。
   *
   * @param serviceId - 服务 id。
   * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
   * @param artifactId - 产物 id（`'server'` / `'typescript'`）。
   */
  artifact?(
    serviceId: string,
    root: string,
    artifactId: string,
  ): Promise<LanguageServiceArtifactSettings>
}

/** 没有设置端口时的内置默认值（与票 05 的 builtin 口径逐字一致）。 */
export const BUILTIN_LANGUAGE_SERVICE_SETTINGS: LanguageServiceEffectiveSettings = Object.freeze({
  path: { value: '', source: 'builtin' as const },
  version: { value: '', source: 'builtin' as const },
  installPolicy: { value: 'manual', source: 'builtin' as const },
  trace: { value: 'off', source: 'builtin' as const },
})

/**
 * 没有设置端口时**产物**的内置默认值（spec §2：`mode` 默认 `auto`、`path` 默认空）。
 *
 * 旧宿主（没有 `artifact()`）与设置读取失败都降级到这份值：自动模式照常工作，
 * 不因为读不到手动路径就把语言服务判成不可用。
 */
export const BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS: LanguageServiceArtifactSettings = Object.freeze({
  mode: { value: 'auto', source: 'builtin' as const },
  path: { value: '', source: 'builtin' as const },
})
