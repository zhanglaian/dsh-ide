/**
 * Vue 语言插件消费的**核心通用端口**（结构类型；本包不 import runs）。
 *
 * ## 为什么是结构类型
 *
 * 语言插件与核心是两个发布包（ADR-0023 第 8 条：语言能力归插件、进程/协议归核心），
 * 互相不 import。票 06 起核心 provide 一个语言无关的只读端口
 * 宿主注入的设置端口（v1 服务已删除；形状保留为结构契约），暴露票 05 的四个标准设置字段
 * （`<serviceId>.path` / `.version` / `.installPolicy` / `.trace`）的生效值
 * （项目 > 全局 > 内置）。本包用下面的结构声明消费：形状漂移由两边的编译期类型 +
 * 适配器单测（fake 端口）发现。
 *
 * ## 本包消费哪几个字段
 *
 * - `path`：`vue-language-server` 可执行文件的**手动覆盖**（自动探测失败时的兜底；
 *   设置页 `vue.path`）；
 * - `version`：设置页的版本 pin/检查事实（本包的 `inspect` 回报探测版本，统一
 *   helper `languageServiceCheckOf()` 比较两者）；适配器不拿它选版本 —— 支持线由
 *   文件头的「自托管 2.x」门槛决定；
 * - `installPolicy`：设置页安装确认消费，适配器不读；
 * - `trace`：`vue-language-server` 没有日志级别 CLI（只有 `--stdio` / `--tsdk=`），
 *   所以本包**不消费** `trace` —— 语言服务日志级别由核心日志面（票 10）统一。
 *
 * 缺失端口是合法状态（旧核心 / 单测）：适配器按内置默认值工作。
 */

/** 设置字段的生效来源（ADR-0021：项目 > 全局 > 内置）。 */
export type LanguageServiceEffectiveSource = 'project' | 'global' | 'builtin'

/** 一个字段的生效值 + 来源。 */
export interface LanguageServiceEffectiveValue {
  readonly value: string
  readonly source: LanguageServiceEffectiveSource
}

/** 一个服务的四个标准设置（与票 05 的 `LanguageServiceEffectiveSettings` 结构一致）。 */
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
   * @param serviceId - 服务 id（本包固定 `vue`）。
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
