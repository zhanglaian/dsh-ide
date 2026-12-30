/**
 * `dsh-ide-lang-typescript` 的组件配置。
 *
 * v1 没有组件配置：语言服务的路径/版本/安装策略/日志级别走**全局设置**的
 * `<serviceId>.<field>`（ADR-0021 / 票 05 的标准四字段），项目级覆盖走
 * `.dshremote/project.json` 的 `languageServices` 段。loader 仍要求入口导出 `Config`。
 */
export interface TypeScriptConfig {}

/**
 * 把任意原始配置归一为空配置。
 *
 * @param _raw - loader 校验前的配置（本插件不消费）。
 * @returns 空配置。
 */
export function configOf(_raw: unknown): TypeScriptConfig {
  return {}
}

/**
 * 最小 standard-schema（Cordis `resolveConfig` 只读 `~standard.validate`）。
 *
 * 与 lang-node / lang-python 同形：配置文件里出现未知字段不算错误（loader 的
 * 通用行为），本插件只需要一个"永远合法"的 schema 让入口能被加载。
 */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-ide',
    validate(_value: unknown): { readonly value: TypeScriptConfig } {
      return { value: {} }
    },
  },
}
