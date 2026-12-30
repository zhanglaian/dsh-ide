/**
 * 「把底部工作台切到**当前调试会话所在的窗口**」的动作。
 *
 * 工作台是可选的，而且可能比 runs 晚加载；这里只存一个函数面，由
 * `index.tsx` 在动态 inject 到 `devtoolsWorkbench` 时填进来。
 *
 * ★ 不是“切到服务窗”，也不是无条件“切到调试窗”：目标由
 *   `debug-window-target.ts` 按实例路由算（服务成员在服务窗，其余在调试窗）。
 */
let action: ((sessionId: string) => void) | undefined

/** 安装动作。 */
export function setOpenDebugPane(next: ((sessionId: string) => void) | undefined): void {
  action = next
}

/** 请求打开当前调试会话所在的窗口。 */
export function openDebugPane(sessionId: string): void {
  action?.(sessionId)
}
