/**
 * 会话页签的**显示 / 关闭状态**（运行 / 调试 / 构建 / 服务四个窗口共用的 hook）。
 *
 * ## 为什么抽出来
 *
 * pass3 评审：服务窗的会话页签没有关闭按钮，而运行 / 调试 / 构建窗有。关闭语义
 * 是同一套（spec §D：只从页签条移除视图，不停止进程、不动服务成员身份；关掉的
 * 是活动页签时回落到剩余页签里最新的）。为了避免服务窗再长一套「自己的关闭
 * 状态」，把「槽位分组 + 用户关掉了谁 → 可见页签」收进这个小 hook，四个窗口
 * 调同一份实现。
 *
 * ## 状态形状
 *
 * `closeKeys` = 「槽位键 → 关闭那一刻该槽位的**会话身份**（`closeKey`：有实例 =
 * 最新 run id，只有尝试 = 尝试身份）」。它必须**按槽位**记（不是记 run id）：同一
 * 配置重跑 / 重试会拿到新身份，页签要自动回来；后台刷新同一实例则不能把它顶回来
 * （见 `session-view-model.ts` 的 {@link sessionTabsOf}）。
 *
 * 状态放在组件 state 里（和 pass3 票 01 的窗口实现一致）：关闭是**视图级**的
 * 临时收起，不进会话级记忆（关掉的服务成员仍在服务树里，重新点一下就回来）。
 */
import { useCallback, useMemo, useState } from 'react'
import {
  markSessionClosed,
  markSessionOpen,
  sessionIdentityOf,
  sessionTabsOfSessions,
  type SessionTab,
  type WindowSession,
} from './session-view-model.js'

/** 一个窗口的会话页签状态。 */
export interface SessionTabsState {
  /** 可见的会话页签（新→旧；已关掉的那些不在里面）。 */
  readonly sessions: readonly SessionTab[]
  /** 被用户关掉的页签：槽位键 → 关闭时的会话身份（调用方算回落用）。 */
  readonly closeKeys: ReadonlyMap<string, string>
  /**
   * 关掉一个会话页签：**只从页签条移除视图**（不停止进程、不动成员身份）。
   * @param slotKey - 槽位键。
   */
  readonly closeSession: (slotKey: string) => void
  /**
   * 让一个被关掉的页签重新出现（用户又点了服务树 / 外部 reveal 指向它）。
   * @param slotKey - 槽位键。
   */
  readonly reopenSession: (slotKey: string) => void
}

/**
 * 会话页签的显示 / 关闭状态。
 *
 * @param windowSessions - 窗口会话（**最近活动顺序**，来自 `windowSessionsOf`；
 *   票 01 起带启动尝试，关闭记忆按会话身份记 —— 有实例 = run id，只有尝试 =
 *   尝试身份，重试才回来）。
 * @returns 可见页签 + 关闭 / 重开函数。
 */
export function useSessionTabs(windowSessions: readonly WindowSession[]): SessionTabsState {
  const [closeKeys, setCloseKeys] = useState<ReadonlyMap<string, string>>(() => new Map())
  const sessions = useMemo(
    () => sessionTabsOfSessions(windowSessions, closeKeys),
    [windowSessions, closeKeys],
  )
  const closeSession = useCallback(
    (slotKey: string): void => {
      const session = windowSessions.find((candidate) => candidate.slotKey === slotKey)
      if (session === undefined) return
      setCloseKeys((previous) => markSessionClosed(previous, slotKey, sessionIdentityOf(session)))
    },
    [windowSessions],
  )
  const reopenSession = useCallback((slotKey: string): void => {
    setCloseKeys((previous) => markSessionOpen(previous, slotKey))
  }, [])
  return { sessions, closeKeys, closeSession, reopenSession }
}
