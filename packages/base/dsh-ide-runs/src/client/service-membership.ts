/**
 * 「添加到服务 / 从服务移除」的**动作层**（票 05）。
 *
 * 成员身份跟**运行配置**走（跨会话记住，`LaunchConfig.serviceMember`），所以：
 *
 * - 运行配置行的右键菜单：任何配置都能切换（还没跑也能先加进服务）；
 * - 运行窗口的槽位菜单：槽位键 `config:<id>` 还原出配置再切换；Maven / AI 的
 *   槽位没有配置，菜单不提供这一项（不是禁用后点不动，而是根本不出现）。
 *
 * 切换后**立即重路由**由 `run-routing.ts` 的驱动完成（配置 store 通知 → 重算），
 * 这里只多做一件"用户动作要有落点"的事：把用户带到目标窗口。
 */
import type { RunRecord } from '../contract.js'
import type { LaunchConfig } from '../launch/contract.js'
import { routeRunWindow } from '../routing.js'
import { liveRunsOf } from './live-store.js'
import { setServiceMember } from './launch-store.js'
import { t } from './locale/index.js'
import type { PaneMenuItem } from './pane-menu.js'
import { openWindowShared } from './workbench-bridge.js'

/** 这个配置现在能做的成员动作。 */
export type ServiceMembershipAction = 'add' | 'remove'

/**
 * 菜单里该显示哪个动作。
 * @param config - 运行配置。
 * @returns `add`（当前不是成员）或 `remove`（当前是成员）。
 */
export function membershipActionOf(config: Pick<LaunchConfig, 'serviceMember'>): ServiceMembershipAction {
  return config.serviceMember === true ? 'remove' : 'add'
}

/**
 * 成员动作的菜单文案。
 * @param action - 动作。
 * @returns 本地化文案。
 */
export function membershipLabelOf(action: ServiceMembershipAction): string {
  return action === 'add' ? t('window.addToServices') : t('window.removeFromServices')
}

/**
 * 一条配置的成员菜单项（空数组 = 这条配置不能切换，调用方不渲染菜单）。
 * @param config - 运行配置。
 * @returns 菜单项。
 */
export function membershipMenuItems(config: Pick<LaunchConfig, 'serviceMember'>): readonly PaneMenuItem[] {
  const action = membershipActionOf(config)
  return [{ id: action, label: membershipLabelOf(action) }]
}

/**
 * 切换一条运行配置的服务成员身份，并把用户带到它该去的窗口。
 *
 * @param sessionId - 会话 id。
 * @param config - 运行配置（用它的当前成员状态决定下一步）。
 * @returns 是否落盘成功（失败原因已进配置 store 的 `error`）。
 */
export async function toggleServiceMember(sessionId: string, config: LaunchConfig): Promise<boolean> {
  const action = membershipActionOf(config)
  const adding = action === 'add'
  const ok = await setServiceMember(sessionId, config.id, adding)
  if (!ok) return false
  // 用户动作要有落点：加进服务 → 打开服务窗；移出服务 → 打开它现在该去的窗口。
  // 走 `user` 触发（二轮票 03）：开窗并激活，同时清掉本会话的关闭抑制。
  openWindowShared(sessionId, adding ? 'services' : destinationWindowOf(sessionId, config.id))
  return true
}

/**
 * 一条配置移出服务后该去的窗口（按它实例的**来源 + 模式**算，ADR-0011）。
 * @param sessionId - 会话 id。
 * @param configId - 配置 id。
 * @returns 窗口 id。
 */
function destinationWindowOf(sessionId: string, configId: string): string {
  const run: RunRecord | undefined = liveRunsOf(sessionId).find((candidate) => candidate.configId === configId)
  return (
    routeRunWindow({
      mode: run?.mode ?? 'run',
      ...(run?.origin === undefined ? {} : { origin: run.origin }),
      ...(run?.configId === undefined ? {} : { configId: run.configId }),
      // 移出服务后它已经不是成员了 —— 传 false，否则会算回 services。
      serviceMember: false,
    }) ?? 'run'
  )
}
