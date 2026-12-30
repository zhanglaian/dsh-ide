/**
 * `dsh-ide-runtime-node` 的组件配置。
 *
 * v1 没有组件配置：解释器/包管理器的全局默认走「全局设置」（ADR-0021），
 * 项目选择走 `.dshremote/project.json`。loader 仍要求入口导出 `Config`。
 */
export interface NodeConfig {}
/** 把任意原始配置归一为空配置。 */
export function configOf(_raw: unknown): NodeConfig { return {} }
/** 最小 standard-schema（Cordis `resolveConfig` 只读 `~standard.validate`）。 */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-ide',
    validate(_value: unknown): { readonly value: NodeConfig } { return { value: {} } },
  },
}
