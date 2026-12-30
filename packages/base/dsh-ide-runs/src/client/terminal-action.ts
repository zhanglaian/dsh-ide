/**
 * 「打开平台标准终端」这个**动作**的持有者。
 *
 * ## 为什么单独一个模块
 *
 * 动作在 `apply()` 里就绪（那时才拿得到 `ctx.sidebarRight`），而使用它的
 * 是「启动」面板里的一个按钮。如果让 `run-pane.tsx` 直接从 `index.tsx`
 * import，就形成 `index → devtools-panel → runs-panel → index` 的循环 ——
 * 现在能跑通，但任何一边把 import 提到模块顶层求值就会炸（客户端 bundle 是
 * 一个 CJS 工厂，循环 import 拿到的是半成品 exports）。
 *
 * 所以照 `scm/state.ts` 的 `mountDiffTab` 那套做：**一个模块只放这一个动作**，
 * 两边都只依赖它。
 *
 * ## 为什么是"交出一个动作"而不是把 ctx 传下去
 *
 * 组件是纯 UI。让它拿到整个服务上下文，等于把注册顺序的耦合散到每个组件里；
 * 这里只交出**一个函数**，`apply()` 卸载时收回 —— 拿不到就禁用按钮，
 * 不会静默失败。
 *
 * ## 为什么不用自己的终端
 *
 * 平台的终端是**真 PTY + xterm.js**（`@deepseek-ai/dsh-client-ui-sidebar-terminal`），
 * Enter 执行、Shift+Enter 换行、历史、Tab 补全、Ctrl+R、作业控制、选中复制
 * 全是标准的。我们自己的 `runs` 模型是"每条命令 `sh -lc` 跑完就结束"，
 * 那些能力**根本没有**，模仿不出来 —— 这是用户否掉手搓终端的根本原因。
 *
 * ⚠️ 平台终端的生命周期锁死在右栏页签上：保活由
 * `ctx.webTerminals.retainTabs(右栏里 kind === 'terminal' 的页签)` 决定，
 * 不在那个列表里的终端下一次 `reconcileHolds()` 就会被 release（进程被收走）。
 * 所以**不要**试图把它挂到别的地方（比如会话底部）—— 那是绕过平台的所有权模型。
 */

/** 由 `apply()` 交出、卸载时收回的动作。 */
let action: (() => void) | undefined

/**
 * 交出/收回「打开终端」。
 * @param next - 动作；`undefined` 表示收回。
 */
export function setOpenTerminal(next: (() => void) | undefined): void {
  action = next
}

/**
 * 平台的标准终端能不能开。
 * @returns 动作是否已经就绪。
 */
export function canOpenTerminal(): boolean {
  return action !== undefined
}

/**
 * 打开平台的**标准终端**页签。
 *
 * 页签类型 kind `'terminal'` 是平台的公开约定（由 sidebar-terminal 插件注册），
 * `openTab` 是 `ISidebarRight` 上的公开 API —— 不是绕后门。
 * @returns 是否真的发起了打开动作；`false` 时调用方应当禁用按钮。
 */
export function openStandardTerminal(): boolean {
  if (action === undefined) return false
  action()
  return true
}
