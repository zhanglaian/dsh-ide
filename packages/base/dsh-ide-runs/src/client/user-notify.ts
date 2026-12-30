/**
 * 平台通知面（右下角 toast）的**可选桥**（票 09）。
 *
 * ## 为什么需要它
 *
 * gutter 菜单的「打开运行配置」是跨 bundle 的**异步**动作：建配置在宿主侧做，失败
 * 原因（文件不在 Maven 模块里、宿主拒绝…）发生时编辑器已经收不到同步异常了
 * （files 侧只 catch 同步抛）。而运行页错误区可能还没挂载、或随列表刷新被清掉 ——
 * 所以用平台 `contextMenus.notify()` 补一句，**绝不静默**。
 *
 * `contextMenus` 是可选服务（和 `devtoolsWorkbench` 同一纪律）：没有它时退回
 * `console.warn` 留痕，不让提示失败变成新的异常。解析放在**调用那一刻**（不是
 * apply 时 `ctx.get` 一次）：服务可能比本包晚就位。
 */

/** 当前可用的通知函数（undefined = 平台没有通知面）。 */
let notify: ((message: string) => void) | undefined

/**
 * 安装通知桥（由 `index.tsx` 的根 ctx 装一次）。
 * @param next - 通知函数，或 undefined。
 */
export function setUserNotify(next: ((message: string) => void) | undefined): void {
  notify = next
}

/**
 * 给用户一句失败原因（带通知面就用通知面，否则 console.warn）。
 *
 * @param message - 给人看的一句话。
 */
export function notifyUser(message: string): void {
  try {
    if (notify === undefined) {
      console.warn(`[devtools-runs] ${message}`)
      return
    }
    notify(message)
  } catch (cause) {
    // 提示本身失败不能再抛：原消息进 console，至少排查时能看到。
    console.warn(
      `[devtools-runs] user notification failed: ${cause instanceof Error ? cause.message : String(cause)}; original: ${message}`,
    )
  }
}
