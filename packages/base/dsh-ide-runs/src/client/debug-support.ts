/**
 * 「这条运行配置能不能调试」——**能力 → 文案**的薄映射（票 02 / ADR-0014）。
 *
 * 判据本身不在这里：宿主在启动归一化之后解析好 `config.capability.debug`，
 * 客户端只读它、把 `reasonKey` 翻成当前语言的一句话（见 `capability-view.ts`）。
 *
 * ⚠️ 曾经这里按存储里的 `config.run.via === 'java'` 自行推导 —— 真机上落盘是
 *   `via: "maven"`（旧默认值）、宿主却归一化成 `java` 真正执行，于是工具栏说
 *   「不能调试」、gutter 调试项却可点。能力改由宿主给之后，**不许**再按 `via`
 *   推理；`capability` 字段缺失时显示「不可用 + 运行组件需要升级」。
 */
import type { LaunchConfig } from '../launch/contract.js'
import { capabilitySupportOf, type CapabilitySupport } from './capability-view.js'

/** 能不能调试 + 不能时的可读原因。 */
export type DebugSupport = CapabilitySupport

/** 判据只读这一个字段（测试可以直接造最小对象）。 */
export type DebugSupportInput = Pick<LaunchConfig, 'capability'>

/**
 * 一条运行配置能不能调试。
 * @param config - 配置视图（只读宿主给的 `capability`）。
 * @returns 能力 + 原因。
 */
export function debugSupportOf(config: DebugSupportInput): DebugSupport {
  return capabilitySupportOf(config.capability?.debug)
}
