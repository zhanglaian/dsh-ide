/**
 * 每个底部窗口的**当前槽位记忆**（票 05 消费票 04 的 `windowSlot` / `selectWindowSlot`）。
 *
 * ## 为什么还要一层
 *
 * 票 04 的记忆在工作台里，但它**没有订阅面**（`windows.ts` 是纯状态 + 函数）。
 * 窗口组件需要"路由把槽位改了 → 活动会话页签跟着换"，所以这里做一个薄的响应式包装：
 *
 * - 真相优先读工作台（装了才有）；旁边镜像一份模块级 Map —— 工作台缺席 / 晚到
 *   时记忆仍然在，窗口组件也照样能订阅；
 * - 每次写都 bump 版本并通知订阅者（`useSyncExternalStore`）。
 *
 * 记忆是**会话级、不落盘**（ADR-0010）：刷新页面重新开始。
 */
import { useCallback, useSyncExternalStore } from 'react'
import { workbenchBridge } from './workbench-bridge.js'

/** 键 = `<sessionId>\u0000<paneId>`（两个 id 都不含 NUL，拼起来无歧义）。 */
function keyOf(sessionId: string, paneId: string): string {
  return `${sessionId}\u0000${paneId}`
}

/** 镜像（工作台缺席 / 晚到时的兜底，也是订阅的版本源）。 */
const mirrored = new Map<string, string>()

/** 订阅者。 */
const listeners = new Set<() => void>()

/**
 * 读窗口最后选中的槽位键。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id。
 * @returns 槽位键；没选过时为 `undefined`。
 */
export function windowSlotKey(sessionId: string, paneId: string): string | undefined {
  const bridge = workbenchBridge()
  if (bridge?.windowSlot !== undefined) {
    try {
      const fromWorkbench = bridge.windowSlot(sessionId, paneId)
      if (fromWorkbench !== undefined) return fromWorkbench
    } catch {
      // 工作台内部状态坏掉不该让窗口白屏：退回镜像。
    }
  }
  return mirrored.get(keyOf(sessionId, paneId))
}

/**
 * 记住窗口最后选中的槽位键（同时写工作台与镜像）。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id。
 * @param slotKey - 槽位键；`undefined` = 清掉记忆。
 */
export function setWindowSlotKey(sessionId: string, paneId: string, slotKey: string | undefined): void {
  const bridge = workbenchBridge()
  if (bridge?.selectWindowSlot !== undefined) {
    try {
      bridge.selectWindowSlot(sessionId, paneId, slotKey)
    } catch {
      // 同读：界面状态失败不抛给调用方。
    }
  }
  const key = keyOf(sessionId, paneId)
  const previous = mirrored.get(key)
  if (slotKey === undefined) mirrored.delete(key)
  else mirrored.set(key, slotKey)
  if (previous === slotKey) return
  notify()
}

/**
 * 订阅槽位记忆变化。
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeWindowSlot(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 通知订阅者。 */
function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * React 绑定：读窗口当前槽位键。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id。
 * @returns 槽位键；没选过时为 `undefined`。
 */
export function useWindowSlotKey(sessionId: string, paneId: string): string | undefined {
  const snapshot = useCallback(() => windowSlotKey(sessionId, paneId), [sessionId, paneId])
  return useSyncExternalStore(subscribeWindowSlot, snapshot, snapshot)
}

/** 只有测试用：清空镜像 + 订阅者。 */
export function resetWindowSlotsForTest(): void {
  mirrored.clear()
  notify()
}
