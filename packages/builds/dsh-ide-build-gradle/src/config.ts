/**
 * `dsh-ide-build-gradle` 组件的配置（当前没有可配置项）。
 *
 * loader 要求组件入口导出 `Config`；直接 apply 的调用点也会传一份任意配置进来。
 * Gradle 可执行文件走工具链规格（项目配置 → wrapper → 全局设置 → 产品自装目录），
 * 不在插件配置里重复一遍。
 */
export interface BuildGradleConfig {}
/** 把任意原始配置归一成空配置。 */
export function configOf(_raw: unknown): BuildGradleConfig { return {} }
/** 最小 standard-schema（Cordis `resolveConfig` 只读 `~standard.validate`）。 */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-ide',
    validate(_value: unknown): { readonly value: BuildGradleConfig } { return { value: {} } },
  },
}
