/**
 * 「请打开这条运行配置的表单」的**跨组件请求**（票 09）。
 *
 * ## 为什么需要一条请求通道
 *
 * 「打开运行配置」的入口在**编辑器 gutter**（files bundle 的事件层），而表单在
 * **运行页**（`RunConfigsPane` 的内联编辑态）。跨 bundle 不能 import 组件，运行页
 * 也不一定在同一拍挂载（开发面板可能停在其它的页、甚至还没打开）。
 *
 * 所以 runs 客户端内部加一条模块级「待打开」请求：
 *
 * 1. `run-editor-api.ts` 的 `openConfig()` 建好配置后 `requestRunConfigEdit()`；
 * 2. `RunConfigsPane` 挂载时 `takeRunConfigEdit()` 取一次（面板晚开也能补上），
 *    挂载后经 `subscribeRunConfigEdits()` 当场收到；
 * 3. 收到后走**既有**的 `edit(draftOf(config))` —— 同一份表单，不建第二套。
 *
 * ## 为什么带整条配置而不是 id
 *
 * 请求方（`launchCreateFromAnchor`）手里就是**已保存的完整配置**；带 id 的话运行页
 * 还得等配置列表刷新、再查一次，配置刚建出来时那一帧查不到就会丢请求。
 *
 * 同一时间只留一条待处理请求（用户连点两次「打开运行配置」= 看最后一条）。
 */
import type { LaunchConfig } from '../launch/contract.js'

/** 一次「打开某条配置的表单」的请求。 */
export interface RunConfigEditRequest {
  /** 配置所属会话（面板只处理本会话的请求）。 */
  readonly sessionId: string
  /** 已保存的配置（表单初值直接由它来）。 */
  readonly config: LaunchConfig
}

/** 留给「下一次挂载」的请求。 */
let pending: RunConfigEditRequest | undefined

/** 已挂载面板的订阅者。 */
const listeners = new Set<(request: RunConfigEditRequest) => void>()

/**
 * 请求打开一条配置的表单。
 *
 * @param sessionId - 配置所属会话。
 * @param config - 已保存的配置。
 */
export function requestRunConfigEdit(sessionId: string, config: LaunchConfig): void {
  const request: RunConfigEditRequest = { sessionId, config }
  pending = request
  for (const listener of [...listeners]) listener(request)
}

/**
 * 取走（并清掉）留给这个会话的待处理请求（面板挂载时调一次）。
 *
 * 别的会话的请求**原样保留**：同一个浏览器里可能有多个会话的面板。
 *
 * @param sessionId - 会话 id。
 * @returns 配置；没有请求时为 undefined。
 */
export function takeRunConfigEdit(sessionId: string): LaunchConfig | undefined {
  const request = pending
  if (request === undefined || request.sessionId !== sessionId) return undefined
  pending = undefined
  return request.config
}

/**
 * 订阅「打开配置」请求（面板挂载期间用）。
 *
 * @param listener - 回调。
 * @returns 退订函数。
 */
export function subscribeRunConfigEdits(listener: (request: RunConfigEditRequest) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 只有测试用：清掉待处理请求与订阅者。 */
export function resetRunConfigEditsForTest(): void {
  pending = undefined
  listeners.clear()
}
