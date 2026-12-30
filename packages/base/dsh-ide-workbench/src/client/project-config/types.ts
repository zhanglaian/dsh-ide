/**
 * 项目配置弹窗的分组/字段类型（W7：从已删除的 shared/language.ts 本地化）。
 *
 * 外壳只按 group 声明渲染工具链字段，不认识具体语言；v1 语言服务项目字段已删除。
 */
export type ProjectToolchainField = 'jdk' | 'maven' | 'node' | (string & {})

export interface ProjectConfigGroup {
  readonly languageId: string
  readonly label?: string
  readonly toolchains: readonly ProjectToolchainField[]
  readonly env?: boolean
  readonly runDefaults?: boolean
}
