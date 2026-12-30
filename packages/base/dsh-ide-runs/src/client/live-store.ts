/**
 * 本工作区的 run 状态流（`runs/live`）—— **一个 session 一条流，面板共享**。
 *
 * ## 为什么要收口
 *
 * 「运行配置」窗和「运行中」列表都要这份数据。各自订阅的话，同一时刻宿主侧
 * 会有两条流、两套去重指纹在跑（`runs/live` 是"变了才推"，但订阅者各有自己的
 * 生成器）。收口在这里，谁挂载谁加引用，最后一个卸载才 `dispose()`。
 *
 * ## ⚠️ 清理必须 `dispose()`，不能只 abort
 *
 * 只 abort 的话挂起的 `next()` 不一定结算，宿主侧生成器的 `finally` 跑不到，
 * 流就永远留着（`run-pane.tsx` 的历史注释里记过同一个坑）。
 *
 * ## 为什么是模块级单例
 *
 * 面板挂在平台的槽里，没有共同的 React 祖先，往外壳塞 provider 不是组件包能做
 * 的事 —— 所以用 `useSyncExternalStore` + 模块级 Map。差别是这份状态**永远来自
 * 流**，没有"请求"（配置那份在 `launch-store.ts`）。
 */
import { useEffect, useSyncExternalStore } from 'react'
import type { RunRecord } from '../contract.js'
import { runsClient } from './remote.js'

/** 一个 session 的共享状态。 */
interface Entry {
  runs: readonly RunRecord[]
  readonly listeners: Set<() => void>
  /** 当前有几个订阅者（最后一个走的时候关流）。 */
  refs: number
  /** 在飞的流（有就说明已经订上了）。 */
  dispose: (() => void) | undefined
}

const entries = new Map<string, Entry>()

/**
 * 取（或建）一个 session 的条目。
 * @param sessionId - 会话 id。
 * @returns 条目。
 */
function entryOf(sessionId: string): Entry {
  const existing = entries.get(sessionId)
  if (existing !== undefined) return existing
  const created: Entry = { runs: [], listeners: new Set(), refs: 0, dispose: undefined }
  entries.set(sessionId, created)
  return created
}

/**
 * 订上流（幂等；已有就不重复订）。
 * @param entry - 条目。
 * @param sessionId - 会话 id。
 */
function subscribe(entry: Entry, sessionId: string): void {
  if (entry.dispose !== undefined) return
  const face = runsClient()
  if (face === undefined) return
  const handle = face.runs.live(sessionId)
  let closed = false
  void (async () => {
    try {
      for await (const next of handle) {
        if (closed) return
        entry.runs = next
        for (const listener of entry.listeners) listener()
      }
    } catch {
      // 流断了：保留最后一帧（清空看起来像"服务全停了"）。重新挂载会重订。
    }
  })()
  entry.dispose = () => {
    closed = true
    handle.dispose()
  }
}

/**
 * 按引用持有一条 run 状态流（**非 React**；gutter / 菜单这类同步查询用）。
 *
 * 票 10：gutter 菜单要同步回答「这个锚点现在有正在跑的实例吗」，但 `runs/live`
 * 是流、且只在有面板订阅时才存在。编辑器挂载时借订阅多持有一份引用，卸载时还回去
 * —— 这样用户在编辑器里点 ▶ 时 `liveRunsOf()` 已经是热的那一帧，不用等一次往返。
 *
 * @param sessionId - 会话 id。
 * @returns 释放函数（引用计数归零时关流、删条目）。
 */
export function ensureLiveRuns(sessionId: string): () => void {
  return acquire(entryOf(sessionId), sessionId)
}

/**
 * 订阅本工作区的 run 列表。
 * @param sessionId - 会话 id。
 * @returns run 列表（流没来时是空数组）。
 */
export function useLiveRuns(sessionId: string): readonly RunRecord[] {
  const entry = entryOf(sessionId)

  useEffect(() => {
    return acquire(entry, sessionId)
  }, [entry, sessionId])

  return useSyncExternalStore(
    (listener: () => void) => {
      entry.listeners.add(listener)
      return () => entry.listeners.delete(listener)
    },
    () => entry.runs,
    () => entry.runs,
  )
}

/**
 * 读某个会话当前的 run 列表（**非 React**；路由驱动用）。
 * @param sessionId - 会话 id。
 * @returns run 列表（流没来时是空数组）。
 */
export function liveRunsOf(sessionId: string): readonly RunRecord[] {
  return entries.get(sessionId)?.runs ?? []
}

/**
 * 只有测试用：直接放一帧 run 列表进去（不订流、不通知）。
 *
 * 路由驱动 / 状态点判定的单测需要构造「历史 + 活着的实例」这类帧；真的起一条
 * remote 流会把测试变成集成测试。生产代码不调用本函数。
 *
 * @param sessionId - 会话 id。
 * @param runs - run 列表。
 */
export function setLiveRunsForTest(sessionId: string, runs: readonly RunRecord[]): void {
  entryOf(sessionId).runs = runs
}

/**
 * 订阅某个会话的 run 列表**变化**（非 React；票 05 的路由驱动用）。
 *
 * 和 {@link useLiveRuns} 共享同一条流与同一份条目：引用计数 +1 保证驱动活着时
 * 流不会被最后一个卸载的面板关掉。
 *
 * @param sessionId - 会话 id。
 * @param listener - 每次新帧到达时回调。
 * @returns 退订。
 */
export function watchLiveRuns(sessionId: string, listener: () => void): () => void {
  const entry = entryOf(sessionId)
  entry.listeners.add(listener)
  const release = acquire(entry, sessionId)
  return () => {
    entry.listeners.delete(listener)
    release()
  }
}

/**
 * 引用计数 +1 并确保流已订上。
 * @param entry - 条目。
 * @param sessionId - 会话 id。
 * @returns 引用计数 -1（归零时关流）。
 */
function acquire(entry: Entry, sessionId: string): () => void {
  entry.refs += 1
  subscribe(entry, sessionId)
  return () => {
    entry.refs -= 1
    if (entry.refs > 0) return
    entry.dispose?.()
    entry.dispose = undefined
    entries.delete(sessionId)
  }
}
