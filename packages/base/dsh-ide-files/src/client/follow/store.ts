/**
 * Follow 控制器的**模块级持有者** + React 订阅口。
 *
 * 控制器与 React 组件分开（同 `tabs/store.ts` 的做法）：控制器在 `index.tsx` 的
 * scope 里创建 / 销毁，`FollowToggle` 只通过这里拿状态并切换；没有控制器时按钮
 * 显示为关闭且不可用，不会抛错。
 */
import { useSyncExternalStore } from 'react'
import type { FollowController, FollowState } from './follow.js'

/** 当前安装的控制器；scope 卸载时清空。 */
let controller: FollowController | undefined

/** 控制器的状态订阅退订（安装下一个控制器前先摘掉）。 */
let offController: (() => void) | undefined

/** React 侧的订阅者。 */
const listeners = new Set<() => void>()

/** 当前对外快照（`useSyncExternalStore` 要求引用稳定）。 */
let snapshot: FollowState = { enabled: false, available: false }

/** 重算快照；变了才通知。 */
function recompute(): void {
  const next: FollowState =
    controller === undefined ? { enabled: false, available: false } : controller.state()
  if (next.enabled === snapshot.enabled && next.available === snapshot.available) return
  snapshot = next
  for (const listener of [...listeners]) listener()
}

/**
 * 安装 / 卸载当前控制器。
 *
 * @param next - 控制器；`undefined` = 卸载（恢复关闭 + 不可用）。
 */
export function installFollowController(next: FollowController | undefined): void {
  const off = offController
  offController = undefined
  try {
    off?.()
  } catch {
    // 忽略：旧控制器可能已经销毁。
  }
  controller = next
  if (next !== undefined) offController = next.subscribe(recompute)
  recompute()
}

/** 当前控制器（测试 / 其它模块读）。 */
export function currentFollowController(): FollowController | undefined {
  return controller
}

/** 读当前快照。 */
export function followSnapshot(): FollowState {
  return snapshot
}

/**
 * 订阅 Follow 状态变化。
 *
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribeFollow(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** React hook：Follow 开关状态。 */
export function useFollowState(): FollowState {
  return useSyncExternalStore(subscribeFollow, followSnapshot, followSnapshot)
}

/** 切换 Follow 开关（没有控制器时是空操作）。 */
export function toggleFollow(): void {
  controller?.toggle()
}

/** 设置 Follow 开关（没有控制器时是空操作；测试 / 程序化入口用）。 */
export function setFollowEnabled(enabled: boolean): void {
  controller?.setEnabled(enabled)
}
