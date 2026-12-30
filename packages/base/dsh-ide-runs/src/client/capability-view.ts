/**
 * 「配置能力（`ConfigCapabilityItem`）→ 界面可用的 `{ supported, reason }`」的
 * **唯一一层薄映射**（票 02 / ADR-0014）。
 *
 * ## 为什么只剩这一层
 *
 * 一条运行配置「能不能运行 / 调试 / 热更新」由宿主在**启动归一化之后**解析
 * （`src/launch/capability.ts` 的 `resolveConfigCapability`），随 `launchList` 的
 * 每条配置交给客户端（`LaunchConfig.capability`）。客户端四个面（gutter 菜单、
 * 会话工具栏、运行条、配置行）都只做同一件事：读 `capability.run` /
 * `capability.debug` / `capability.dev`，把不可用的 `reasonKey` 翻成一句话。
 *
 * ★ **不许在这里再推导**：`run.via` 是「存储里的形状」，不是「这条配置能做什么」
 *   （旧默认值、兜底开关、模板默认策略都在宿主归一化那一步生效）。跨过归一化去
 *   读存储字段，就是真机上三套判据互相矛盾的来源（ADR-0014 记录了这个事故）。
 *
 * ## 契约字段缺失怎么办
 *
 * `capability` 字段缺失 = 升级中的旧运行组件（新客户端 + 旧宿主）。此时只能显示
 * 「不可用 + 运行组件需要升级」，**绝不回退**到用 `run.via` 猜 —— 否则分叉会从
 * 兼容路径重新长回来（ADR-0014 的 Consequences）。
 */
import type { ConfigCapabilityItem } from '../launch/contract.js'
import { capabilityReasonOf, t } from './locale/index.js'

/** 「某项能力可用吗」+ 不可用时的可读原因（四个面共用的形状）。 */
export interface CapabilitySupport {
  /** 可用 = true。 */
  readonly supported: boolean
  /** 不可用原因（`supported: false` 时一定存在）。 */
  readonly reason?: string
}

/**
 * 一项配置能力 → 界面可用的布尔值 + 原因。
 *
 * @param item - 宿主给的 `capability.run` / `capability.debug` / `capability.dev`；
 *   **undefined** = 旧宿主没给能力字段（显示「不可用 + 升级」，不回退推导）。
 * @returns 可用性 + 渲染好的原因。
 */
export function capabilitySupportOf(item: ConfigCapabilityItem | undefined): CapabilitySupport {
  if (item === undefined) {
    return { supported: false, reason: t('rc.capabilityUnavailable') }
  }
  if (item.ok) return { supported: true }
  return { supported: false, reason: capabilityReasonOf(item.reasonKey) }
}
