/**
 * 「在文件树里定位这个目录」的**模块级投递通道**。
 *
 * ## 为什么需要它
 *
 * 搜索窗的目录命中要"进入文件树"（展开并选中），但文件树的状态活在
 * `tree/use-tree.ts` 的 hook 里 —— 没有任何服务 / props 通道能让覆盖层拿到它。
 * 覆盖层与文件面板唯一的公共点是**模块作用域**，所以这里放一个极小的
 * 「待定位」投递箱：
 *
 * 1. 覆盖层打开目录时 `requestTreeReveal(sessionId, path)`；
 * 2. 文件面板挂载时先取一次待办（`pendingTreeReveal`），**并**订阅后续请求
 *    （`subscribeTreeReveal`）—— 面板可能晚于搜索窗挂载（用户先把右栏切走），
 *    所以请求必须能等它；
 * 3. 面板应用成功后 `settleTreeReveal(id)` 清掉；带自增 id，旧请求不会误删新请求。
 *
 * ## 为什么只保留最新一条
 *
 * 目录定位是「把用户带到某个地方」而不是任务队列：用户在搜索窗里连点两个目录
 * 时，第二个才是他最后想要的。所以每个会话只留最新一条（后到的覆盖先到的）。
 */
/** 一条目录定位请求。 */
export interface TreeRevealRequest {
  /** 自增 id（新旧请求靠它区分）。 */
  readonly id: number
  readonly sessionId: string
  /** 工作区相对路径（已归一成正斜杠、无尾部斜杠）。 */
  readonly path: string
}

/** 每个会话的最新待办。 */
const pending = new Map<string, TreeRevealRequest>()

/** 订阅者（文件面板挂载期间监听新请求）。 */
const listeners = new Set<(request: TreeRevealRequest) => void>()

/** 下一个请求 id。 */
let nextId = 1

/**
 * 登记一条目录定位请求（并立刻通知已挂载的面板）。
 *
 * @param sessionId - 会话 id。
 * @param path - 工作区相对路径（允许带尾部斜杠 / 反斜杠）。
 * @returns 登记出来的请求。
 */
export function requestTreeReveal(sessionId: string, path: string): TreeRevealRequest {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/u, '')
  const request: TreeRevealRequest = { id: nextId, sessionId, path: normalized }
  nextId += 1
  pending.set(sessionId, request)
  for (const listener of [...listeners]) listener(request)
  return request
}

/**
 * 看一眼某会话有没有待处理的定位请求（**不清除**）。
 *
 * @param sessionId - 会话 id。
 * @returns 请求；没有时 `undefined`。
 */
export function pendingTreeReveal(sessionId: string): TreeRevealRequest | undefined {
  return pending.get(sessionId)
}

/**
 * 标记一条请求已经应用（只清掉它自己；旧请求的 settle 不会误删新请求）。
 *
 * @param id - `requestTreeReveal` 返回的 id。
 */
export function settleTreeReveal(id: number): void {
  for (const [sessionId, request] of pending) {
    if (request.id === id) pending.delete(sessionId)
  }
}

/**
 * 订阅新的定位请求。
 *
 * @param listener - 新请求到达时调用。
 * @returns 退订函数。
 */
export function subscribeTreeReveal(listener: (request: TreeRevealRequest) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 清空全部待办与订阅（测试用）。 */
export function resetTreeReveals(): void {
  pending.clear()
  listeners.clear()
}
