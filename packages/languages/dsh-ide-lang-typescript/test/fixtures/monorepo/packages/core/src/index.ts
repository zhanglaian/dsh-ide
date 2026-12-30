/** core 包的公开事实（monorepo 夹具；只用于项目模型/编译回退测试）。 */
export interface Fact {
  readonly value: number
}

export const answer: Fact = { value: 42 }
