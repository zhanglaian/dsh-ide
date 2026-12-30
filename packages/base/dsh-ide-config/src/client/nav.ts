/**
 * 「IDE 配置」的**域导航服务**（票 08）。
 *
 * 为什么需要一个服务：页面状态（当前域）只在本 bundle 里（`state.ts` 的模块级
 * store），而「在 TypeScript / JavaScript 中配置」这类链接长在别的 bundle 的面板里
 * （workbench 的语言服务节）。跨 bundle 不 import 实现，只能走根上下文服务：本包
 * `provide('ideConfigNav')`，面板 `ctx.inject(['ideConfigNav'])` 后调 `openDomain`。
 *
 * 服务与页面共用同一个模块级状态，所以 `openDomain` 就是「点左侧域导航」的等价
 * 动作（页面订阅它重渲染）。外壳缺席的组合里 `inject` 静默不执行 —— 链接不渲染，
 * 不会有「点了没反应」的入口。
 */
import type { Context } from '@deepseek-ai/cordis'
import { openIdeConfigDomain } from './state.js'

/** 域导航服务面。 */
export interface IdeConfigNavFace {
  /**
   * 切到某一域（当前页已打开时立即生效）。
   * @param domainId - 域 id（例如 `typescript`）。
   */
  openDomain(domainId: string): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 「IDE 配置」页的域导航入口（由本包 provide；面板跨 bundle 用）。 */
    ideConfigNav: IdeConfigNavFace
  }
}

/** 引用一下 `Context`，让上面的模块增强真的并进 cordis 类型（同 `service.ts` 的坑）。 */
export type IdeConfigNavService = Context['ideConfigNav']

/** 服务实现（单例：与页面共用模块级状态）。 */
export const ideConfigNav: IdeConfigNavFace = Object.freeze({
  openDomain: (domainId: string): void => {
    openIdeConfigDomain(domainId)
  },
})

/**
 * 键盘导航：当前焦点在第 `currentIndex` 个域时，按 `key` 应该移到哪个域。
 *
 * 纯函数（不碰 DOM）：页面负责把返回值变成 focus + 激活，测试直接驱动这张表。
 * 左右 / 上下都按「上一项 / 下一项」处理（竖排与窄窗横排共用一套按键）；
 * Home / End 跳到首尾；其余键返回 undefined，交给浏览器原生行为（Tab / Enter /
 * Space 不动）。
 *
 * 环绕：在最后一项按「下一项」回到第一项（域导航是环形列表，不是分页）。
 * 列表为空或下标越界时返回 undefined（没有可移的目标）。
 *
 * @param currentIndex - 当前域下标。
 * @param length - 域总数。
 * @param key - 键盘事件的 `key`。
 * @returns 目标下标；不该由导航处理时 undefined。
 */
export function nextDomainIndex(currentIndex: number, length: number, key: string): number | undefined {
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || length <= 0 || currentIndex >= length) {
    return undefined
  }
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return (currentIndex + 1) % length
    case 'ArrowUp':
    case 'ArrowLeft':
      return (currentIndex - 1 + length) % length
    case 'Home':
      return 0
    case 'End':
      return length - 1
    default:
      return undefined
  }
}
