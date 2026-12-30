// 声明索引夹具：interface / type / namespace / 环境模块 / 类表达式。
//
// 这几种写法在真实前端仓库里很常见，但都不是 `class Foo`：正则规则漏掉任何一个，
// 用户就会觉得「明明有这个类型，类搜索却搜不到」。

export interface Order {
  id: string
}

export type OrderId = string

export namespace Shop {
  export interface Settings {
    currency: string
  }
}

declare module 'order-runtime' {
  export interface RuntimeConfig {
    retries: number
  }
}

export const OrderFactory = class {
  static create(id: string): Order {
    return { id }
  }
}
