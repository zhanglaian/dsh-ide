/**
 * 「把控制台切到底部工作台」的动作。
 *
 * 和 `terminal-action.ts` 同一个模式：工作台比本插件起得晚，而且它是**可选**
 * 组件；所以这里保存一个**函数面**，由 `index.tsx` 在动态 inject 到
 * `devtoolsWorkbench` 时填进来。没装工作台时调用是 no-op。
 */

/** 当前可用的「打开开发模式页签」动作。 */
let action: (() => boolean) | undefined

/**
 * 安装动作（由 `index.tsx` 调）。
 * @param next - 动作，或 undefined。
 */
export function setOpenDevConsole(next: (() => boolean) | undefined): void {
  action = next
}

/**
 * 请求把底部工作台切到「开发模式」页签。
 * @returns 工作台和新版 openPane 都可用时为 true；否则 false（调用方退回通知）。
 */
export function openDevConsole(): boolean {
  return action?.() ?? false
}
