/**
 * 「调试暂停 / 调试启动」应该把哪个底部窗口带到前台。
 *
 * pass3 之后调试窗（`debug`）和服务窗（`services`）是两个独立页签，右侧虽然
 * 复用同一份「线程与变量 / 控制台」，但**服务成员**的实例只进服务窗
 * （`routing.ts` 的优先级：成员 > 来源 > 模式）。如果暂停一律打开 `debug`，
 * 服务成员的调试会话会打开一个没有它的空白调试窗；一律打开 `services`，普通
 * 调试又会被切到工具条语义不同的槽位窗口（“调试”变成再启动一次）。
 *
 * 所以这里按**当前活着的 debug 实例**走同一张路由表。找不到时返回 undefined：
 * 调用方什么都不做（启动路径已经由 `routeLaunchedRun` 打开过正确窗口）。
 */
import type { RunRecord } from '../contract.js'
import type { LaunchConfig } from '../launch/contract.js'
import { isDebugRun, routeOfRun } from '../routing.js'
import { isLiveRun } from '../view.js'

/** 调试会话可能落到的两个窗口。 */
export type DebugWindowTarget = 'debug' | 'services'

/**
 * 当前调试会话应该在哪个窗口里看。
 *
 * 取**最近启动的、还活着的** `mode === 'debug'` 实例，再套 `routeOfRun()`：
 * 服务成员 → `services`，普通调试 → `debug`。落到 run / build（只有控制台）
 * 或找不到实例时返回 undefined —— 调用方什么都不做。
 *
 * @param runs - 当前会话的实例列表（`liveRunsOf`）。
 * @param configs - 运行配置（算服务成员身份；没加载时会退化成非成员）。
 * @returns 目标窗口；没有落在线程视图窗口的活 debug 实例时为 undefined。
 */
export function debugWindowOf(
  runs: readonly RunRecord[],
  configs: readonly LaunchConfig[],
): DebugWindowTarget | undefined {
  const configById = new Map(configs.map((config) => [config.id, config]))
  const latest = runs
    .filter((run) => isLiveRun(run) && isDebugRun(run))
    .sort((left, right) => right.startedAt - left.startedAt)[0]
  if (latest === undefined) return undefined
  const config = latest.configId === undefined ? undefined : configById.get(latest.configId)
  const window = routeOfRun(latest, config)
  // run / build 窗只有控制台，没有线程与变量；不抢它们的焦点（也不存在这种实例）。
  if (window === 'services') return 'services'
  if (window === 'debug') return 'debug'
  return undefined
}
