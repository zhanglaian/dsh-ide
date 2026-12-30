/**
 * `ctx.ideConfig` 背后的**登记簿实例**。
 *
 * ## 为什么是模块级单例
 *
 * 注册发生在贡献方的 `apply()`（别的 bundle），消费发生在页面组件里 —— 两边
 * 不在同一棵 React 树。登记簿在根上下文上 `provide('ideConfig', registry)`，
 * 页面直接读同一个实例；贡献方 `ctx.inject(['ideConfig'], …)` 之后往同一份登记簿
 * 里加组。`ctx.provide` 只是把实例交出去，不复制。
 *
 * ## 与 `searchRegistry` 同一先例
 *
 * 模块级单例，卸载时不额外清理：登记簿里只有分组声明，没有 IO 与定时器；
 * 贡献方注册时拿到的 disposer 负责撤回自己的那一份（见 shared 的
 * `IdeConfigRegistry.register`）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { IdeConfigRegistry } from '@zhangzhian/dsh-ide-shared/ide-config'

/**
 * 运行时唯一的配置组登记簿。
 *
 * 页面与 `ctx.ideConfig` 共用这一份 —— 两处各建一个的话，贡献方注册的组页面
 * 永远看不到（而且不会报错）。
 */
export const ideConfigRegistry = new IdeConfigRegistry()
