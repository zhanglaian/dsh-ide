/**
 * `dsh-ide-lang-python` 的组件配置。
 *
 * 当前没有组件配置：解释器/包管理器的全局默认走 provider 设置，
 * 项目选择走 `.dshremote/project.json`。loader 仍要求入口导出 `Config`。
 */
export interface PythonConfig {}
/** 把任意原始配置归一为空配置。 */
export function configOf(_raw: unknown): PythonConfig { return {} }
/** 最小 standard-schema（Cordis `resolveConfig` 只读 `~standard.validate`）。 */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-ide',
    validate(_value: unknown): { readonly value: PythonConfig } { return { value: {} } },
  },
}
