/**
 * 项目配置弹窗的打开状态（模块级 store，`shell.overlay` 里的常驻组件订阅它）。
 *
 * 菜单点击时把 target 转成 `ProjectConfigTarget` 写进来；overlay 组件据此渲染
 * 弹窗。票 07 起弹窗走平台 `Modal`（portal 到 body）—— **初始焦点 / Tab 循环 /
 * Esc / 关闭后的焦点归还都由平台的 `useModalLayer` 负责**，这里不再手写回焦，
 * 避免两套焦点逻辑互相抢 `document.activeElement`。
 */

/** 打开弹窗需要的事实。 */
export interface ProjectConfigTarget {
  /**
   * 用来调 runs **session 作用域**端点的会话 id。
   *
   * 省略 = **workspace 模式**（B7-04）：直接调 `projectConfigAt(workspacePath)`
   * 等端点，不需要会话（工作区右键菜单在无会话时也能打开）。
   */
  readonly sessionId?: string
  /** 工作区根（绝对路径；workspace 模式直接用它当 root）。 */
  readonly workspacePath: string
  /** 工作区标题（弹窗副标题）。 */
  readonly workspaceTitle: string
  /**
   * 打开时落在哪个分组（票 08：Maven 空态/缺 JDK 的「去配置」直接跳到工具链）。
   * 省略 = 弹窗默认分组。
   */
  readonly group?: import('./model.js').ConfigGroupId | undefined
}

/** 弹窗状态。 */
export interface ProjectConfigState {
  readonly target?: ProjectConfigTarget
}

let state: ProjectConfigState = {}
const listeners = new Set<() => void>()

/**
 * 改状态并通知（引用变化只在真有变化时发生）。
 * @param next - 新状态。
 */
function commit(next: ProjectConfigState): void {
  if (next.target === state.target) return
  state = next
  for (const listener of listeners) listener()
}

/**
 * 打开弹窗。
 * @param target - 目标工作区 + 会话。
 */
export function openProjectConfig(target: ProjectConfigTarget): void {
  commit({ target })
}

/** 关闭弹窗（焦点归还由平台 Modal 负责，见文件头）。 */
export function closeProjectConfig(): void {
  commit({})
}

/**
 * 当前状态快照（引用稳定，供 `useSyncExternalStore`）。
 * @returns 状态。
 */
export function projectConfigSnapshot(): ProjectConfigState {
  return state
}

/**
 * 订阅状态变化。
 * @param listener - 回调。
 * @returns 取消订阅。
 */
export function subscribeProjectConfig(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
