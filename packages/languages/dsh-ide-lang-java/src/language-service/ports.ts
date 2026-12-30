/**
 * Java 语言服务适配器对宿主的**产物设置窄端口**（结构类型，不 import runs）。
 *
 * v1 的语言服务管理器/兼容层已删除；只剩 `artifactSettings`（`<serviceId>.
 * <artifactId>.mode|path`）这一项可注入的宿主事实。v2 入口不注册它，宿主缺省时
 * 适配器按 `auto` / 空路径降级（单测可注入）。
 */

/** 设置字段的生效来源。 */
export type LanguageServiceEffectiveSource = 'project' | 'global' | 'builtin'

/** 一个设置字段的生效值 + 来源。 */
export interface LanguageServiceEffectiveValue {
  readonly value: string
  readonly source: LanguageServiceEffectiveSource
}

/** 一件产物的生效设置（`<serviceId>.<artifactId>.mode` / `.path`）。 */
export interface LanguageServiceArtifactSettings {
  readonly mode: LanguageServiceEffectiveValue
  readonly path: LanguageServiceEffectiveValue
}

/** 一个服务的四个标准设置（本包只为了形状一致而镜像，不消费）。 */
export interface LanguageServiceEffectiveSettings {
  readonly path: LanguageServiceEffectiveValue
  readonly version: LanguageServiceEffectiveValue
  readonly installPolicy: LanguageServiceEffectiveValue
  readonly trace: LanguageServiceEffectiveValue
}

/** 语言服务产物设置端口（结构形状；v2 宿主不提供时适配器按默认降级）。 */
export interface LanguageServiceSettingsPort {
  effective(serviceId: string, root: string): Promise<LanguageServiceEffectiveSettings>
  artifact(serviceId: string, root: string, artifactId: string): Promise<LanguageServiceArtifactSettings>
}
