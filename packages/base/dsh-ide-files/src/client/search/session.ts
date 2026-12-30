/**
 * 搜索窗需要的**会话与工作区根**。
 *
 * ## 会话来源沿用"屏幕上正在显示的会话"
 *
 * `fileTabsState().sessionId` 由 `client/index.tsx` 对 `sidebarRight.mounted` 的
 * 全局订阅维护 —— 和文件面板是否挂载无关（面板只是入口，关掉入口不等于关掉
 * 编辑器）。搜索窗打开时它通常已经就绪；没就绪（还没点过任何文件）时状态行给
 * 一句中性说明，而不是静默不搜。
 *
 * ## 工作区根是异步的
 *
 * 根只能由宿主给（见 `api.ts` 里 `workspaceRootOf` 的长注释）。搜索打开的那一刻
 * 往往已经缓存过（文件树 / 打开文件都会写缓存）；没缓存时这里补一次异步解析，
 * 失败返回 `undefined` —— 由数据源决定怎么降级，不抛。
 */
import { useSyncExternalStore } from 'react'
import { cachedWorkspaceRoot, workspaceRootOf } from '../api.js'
import { fileTabsState, subscribeFileTabs } from '../tabs/store.js'

/**
 * 读当前会话（非 React）。
 *
 * @returns 会话 id；没有时为 `undefined`。
 */
export function currentSessionId(): string | undefined {
  return fileTabsState().sessionId
}

/**
 * React 版本：订阅当前会话。
 *
 * @returns 会话 id；没有时为 `undefined`。
 */
export function useSearchSession(): string | undefined {
  return useSyncExternalStore(subscribeFileTabs, currentSessionId, currentSessionId)
}

/**
 * 同步读已缓存的工作区根。
 *
 * @param sessionId - 会话 id；`undefined` 时直接返回 `undefined`。
 * @returns 绝对路径；没缓存过时为 `undefined`。
 */
export function cachedSearchRoot(sessionId: string | undefined): string | undefined {
  if (sessionId === undefined) return undefined
  return cachedWorkspaceRoot(sessionId)
}

/**
 * 异步解析工作区根（结果进 `api.ts` 的缓存）。
 *
 * @param sessionId - 会话 id。
 * @returns 绝对路径；解析失败时为 `undefined`（不抛）。
 */
export async function resolveSearchRoot(sessionId: string | undefined): Promise<string | undefined> {
  if (sessionId === undefined) return undefined
  const cached = cachedWorkspaceRoot(sessionId)
  if (cached !== undefined) return cached
  try {
    return await workspaceRootOf(sessionId)
  } catch {
    return undefined
  }
}
