/**
 * 「这条运行配置能不能热更新」——**能力 → 文案**的薄映射（票 02 / ADR-0014）。
 *
 * 与 `debug-support.ts` 同一条路：能力由宿主在启动归一化之后解析
 * （`ConfigCapability.dev`），客户端只读它、把 `reasonKey` 翻成一句话。
 *
 * 留给会话视图工具栏上的热更新开关（spec D6）：开关的**状态**来自运行记录
 * 的 `dev` 快照，而「这条配置是否值得给出开关」读这里的 `capability.dev`
 * （开关本体在票 03 接上，本票只把能力映射从推导改成读契约）。
 *
 * ⚠️ 旧实现按「模板 `devCapable` + `fallback` + 实际 `run.via` 是否等于模板 via」
 *   在客户端推导 —— 那套判据已随 ADR-0014 删除，**不许**再写回来（结构守卫
 *   `test/capability-contract.test.mjs` 会拦 `run.via` 判能力）。
 */
import type { LaunchConfig } from '../launch/contract.js'
import { capabilitySupportOf, type CapabilitySupport } from './capability-view.js'

/** 能不能热更新 + 不能时的可读原因。 */
export type DevCapability = CapabilitySupport

/** 判据只读这一个字段（测试可以直接造最小对象）。 */
export type DevCapabilityInput = Pick<LaunchConfig, 'capability'>

/**
 * 一条运行配置能不能热更新。
 * @param config - 配置视图（只读宿主给的 `capability`）。
 * @returns 能力 + 原因。
 */
export function devCapabilityOf(config: DevCapabilityInput): DevCapability {
  return capabilitySupportOf(config.capability?.dev)
}
