/**
 * 「把开发面板切出来 / 聚焦到它」的动作（票 09）。
 *
 * 和 `terminal-action.ts` / `dev-action.ts` 同一个模式：右栏是平台的，本包只在
 * `index.tsx` 的 scoped 注入里拿得到 `ctx.sidebarRight`，所以保存一个**函数面**，
 * 由 `openConfig()`（gutter 菜单的「打开运行配置」）调用。没装右栏时调用是 no-op
 * （调用方按返回值决定是否只是降级，不抛）。
 *
 * ★ 跨 bundle 的**字符串契约**：开发面板是右栏 `devtools-panel` 这个 kind
 *   （`dsh-ide-workbench/src/client/dev-panel/contract.ts` 的 `PANEL_TAB_KIND`）。
 *   本包不 import 工作台，也不该 import —— 壳缺席时这里只是打不开面板。
 */

/** 当前可用的「打开开发面板并选中运行页」动作（参数：会话 id）。 */
let action: ((sessionId: string) => boolean) | undefined

/**
 * 安装动作（由 `index.tsx` 调）。
 * @param next - 动作，或 undefined。
 */
export function setOpenDevPanel(next: ((sessionId: string) => boolean) | undefined): void {
  action = next
}

/**
 * 请求把开发面板打开并切到运行配置页。
 * @param sessionId - 当前编辑器所属会话；面板要切到该会话的运行页。
 * @returns 右栏可用且 `openTab` 没抛时为 true；否则 false（调用方只降级，不报错）。
 */
export function openDevPanel(sessionId: string): boolean {
  try {
    return action?.(sessionId) ?? false
  } catch (cause) {
    // 导航失败不能把「打开配置」变成异常：面板没开出来最多是用户少一次跳转。
    console.warn(`[devtools-runs] opening the dev panel threw: ${cause instanceof Error ? cause.message : String(cause)}`)
    return false
  }
}
