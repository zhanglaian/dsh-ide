/**
 * 开发面板的**会话态**：上次用到哪一页。
 *
 * ## 为什么自己存
 *
 * 平台的持久化布局 schema（`dsh.sidebar-right.v1.<sessionId>`）只记页签的
 * `{ id, kind, contentId, title }` —— **没有 params**，所以「面板里激活的是文件还是
 * Git」没法写进布局。面板正文是会话级的，那就按会话记一个独立 key。
 *
 * ## 为什么带会话 id
 *
 * 同一个浏览器里可能有多个会话，各自的面板停在不同页是合理的（和 IDEA 的
 * 工具窗记忆一致）。切换会话时 `sessionId` 变了，正文会按新会话重新解析。
 *
 * 失败策略：localStorage 不可用（隐私模式 / SSR）时**静默降级**成「每次都默认页」，
 * 不能让记忆功能把面板搞崩。
 */

/** 面板记住的页在 localStorage 里的 key 前缀。 */
export const ACTIVE_PANE_STORAGE_PREFIX = 'dsh.devtools.panel.active.'

/**
 * 某个会话的「上次用到哪一页」key。
 *
 * @param sessionId - 会话 id。
 * @returns localStorage key。
 */
export function activePaneKey(sessionId: string): string {
  return `${ACTIVE_PANE_STORAGE_PREFIX}${sessionId}`
}

/**
 * 读「上次用到哪一页」。
 *
 * @param sessionId - 会话 id。
 * @returns 页 id；没记过 / 读不到时为 `undefined`。
 */
export function readActivePane(sessionId: string): string | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    const value = localStorage.getItem(activePaneKey(sessionId))
    return value === null || value === '' ? undefined : value
  } catch {
    return undefined
  }
}

/**
 * 记下「上次用到哪一页」。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 页 id。
 */
export function writeActivePane(sessionId: string, paneId: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(activePaneKey(sessionId), paneId)
  } catch {
    // 存不进去只影响「下次打开停在哪一页」，不影响这次使用。
  }
}

// ───────────────────── 「外部请求切页」（票 04 的迁移用） ─────────────────────
//
// 旧布局迁移发生在**壳外面**（workbench 的 apply 里，通过平台公开导航面操作
// 当前挂载会话）。它算出了「应该打开面板的哪一页」（`MigrateResult.activePane` /
// 迁移计划），但面板正文可能：
//   · 还没挂载（页签还没开）→ 迁移只能先 openTab，等正文第一次挂载时读；
//   · 已经挂载（用户本来就在开发面板）→ 需要**当场**切过去，而 `remembered`
//     是组件 state，写 localStorage 不会触发重渲染。
//
// 所以这里加一条极小的「请求切页」通道：模块级 pending + 订阅。DevPanel 挂载时
// 消费一次，挂载后收到的请求直接 `setRemembered`。它只存在于本 bundle 内，
// 不跨包、不碰平台私有键（lead 裁决 §7 D2）。

/** 一次「请把某个会话的面板切到某一页」的请求。 */
export interface ActivePaneRequest {
  readonly sessionId: string
  readonly paneId: string
}

let pendingRequest: ActivePaneRequest | undefined
const requestListeners = new Set<(request: ActivePaneRequest) => void>()

/**
 * 请求把某会话的开发面板切到某一页（无订阅者时留给下一次挂载消费）。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 页 id（必须已经由贡献方注册）。
 */
export function requestActivePane(sessionId: string, paneId: string): void {
  writeActivePane(sessionId, paneId)
  const request: ActivePaneRequest = { sessionId, paneId }
  pendingRequest = request
  for (const listener of requestListeners) listener(request)
}

/**
 * 取走（并清掉）留给这个会话的待处理请求。
 *
 * @param sessionId - 会话 id。
 * @returns 页 id；没有请求时为 `undefined`。
 */
export function takePendingActivePane(sessionId: string): string | undefined {
  const request = pendingRequest
  if (request === undefined || request.sessionId !== sessionId) return undefined
  pendingRequest = undefined
  return request.paneId
}

/**
 * 订阅切页请求（DevPanel 挂载期间用）。
 *
 * @param listener - 回调。
 * @returns 取消订阅。
 */
export function subscribeActivePaneRequests(listener: (request: ActivePaneRequest) => void): () => void {
  requestListeners.add(listener)
  return () => {
    requestListeners.delete(listener)
  }
}
