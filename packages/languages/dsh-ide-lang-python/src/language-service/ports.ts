/**
 * 语言插件消费的**本地可选设置端口**（结构类型；本包不 import runs）。
 *
 * ## 为什么是结构类型
 *
 * W7 起核心的 v1 设置端口（`ctx.devtoolsLanguageServiceSettings`）已删除；
 * 语言服务宿主仍可接受一个可选的只读设置端口（单测 / 嵌入方注入），暴露
 * `<serviceId>.path` / `.version` / `.installPolicy` / `.trace` 的生效值
 * （项目 > 全局 > 内置）与产物设置。生产入口不再从 Cordis 取 v1 端口，缺失时
 * 按内置默认值（auto / 空路径）工作；形状由包内类型与适配器单测（fake 端口）钉住。
 *
 * ## 本包消费哪几个字段
 *
 * - `path` / `version` / `trace` / `installPolicy`：设置页的四字段事实（本包只读
 *   `path` 做手动模式回退；`version` 只作检查显示，不拿它选版本；`trace` 无等价
 *   CLI 映射，**不消费**；`installPolicy` 由设置页/安装执行器消费）；
 * - 票 03 / 票 07 的**产物设置** `artifact(serviceId, root, artifactId)`：每件产物
 *   的 `mode`（`auto` / `manual`）与手动 `path`。票 07 用它决定「服务本体用托管
 *   目录还是配置路径」「解释器用 discover 还是用户路径」—— 自动/手动的边界只在
 *   这一处读取，适配器不自己猜。
 *
 * 缺失端口是合法状态（旧核心 / 单测）：适配器按内置默认值工作（四字段 builtin +
 * 产物 `auto` / 空路径）。`artifact()` 本身也可缺失（旧核心），同样按 builtin 降级。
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
 * 可选的语言服务设置端口（包内本地注入；不再对应任何 Cordis 服务）。
 *
 * 缺失是合法状态（生产默认 / 单测）：适配器按内置默认值工作。
 */
export interface LanguageServiceSettingsPort {
  /**
   * 一个服务在一个工作区里的四字段生效值。
   *
   * @param serviceId - 服务 id（本包固定 `python`）。
   * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
   */
  effective(serviceId: string, root: string): Promise<LanguageServiceEffectiveSettings>
  /**
   * 一件产物的生效设置（`mode` + 手动 `path`；票 03）。
   *
   * 省略 = 旧核心：按内置默认值（`auto` / 空路径）降级。
   *
   * @param serviceId - 服务 id（本包固定 `python`）。
   * @param root - 工作区根（绝对；空串 = 没有工作区作用域）。
   * @param artifactId - 产物 id（`'server'` = 服务本体；`'python'` = 解释器）。
   */
  artifact?(serviceId: string, root: string, artifactId: string): Promise<LanguageServiceArtifactSettings>
}

/** 产物的两种模式（`auto` = 用自动来源；`manual` = 只用用户路径；票 03）。 */
export type LanguageServiceArtifactMode = 'auto' | 'manual'

/** 一件产物的两个生效设置（模式 + 手动路径）。 */
export interface LanguageServiceArtifactSettings {
  /** `auto` / `manual` + 来源。 */
  readonly mode: LanguageServiceEffectiveValue
  /** 手动路径 + 来源（server 产物在自身键为空时回退既有 `<serviceId>.path`）。 */
  readonly path: LanguageServiceEffectiveValue
}

/** 没有设置端口时的内置默认值（与票 05 的 builtin 口径逐字一致）。 */
export const BUILTIN_LANGUAGE_SERVICE_SETTINGS: LanguageServiceEffectiveSettings = Object.freeze({
  path: { value: '', source: 'builtin' as const },
  version: { value: '', source: 'builtin' as const },
  installPolicy: { value: 'manual', source: 'builtin' as const },
  trace: { value: 'off', source: 'builtin' as const },
})

/** 没有设置端口时的内置产物默认值（自动模式 + 空路径；与票 03 的 builtin 口径一致）。 */
export const BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS: LanguageServiceArtifactSettings = Object.freeze({
  mode: { value: 'auto' as const, source: 'builtin' as const },
  path: { value: '', source: 'builtin' as const },
})
