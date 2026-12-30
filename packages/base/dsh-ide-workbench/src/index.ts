/**
 * `dsh-ide-workbench` — 底部工作台（loader 行名 = 包名）。
 *
 * ## 这一行提供什么
 *
 * - **host 半**：一条路由，把 `chunk-terminal.js`（xterm + FitAddon）发给浏览器。
 *   终端本身用的是**平台的** PTY（`ctx.webTerminals`，见客户端
 *   `terminal/session.ts`），我们不自己起进程 —— 那样会和宿主的
 *   `maxTerminals`、空闲回收、崩溃恢复三套机制打架。
 * - **client 半**：`body` 层的固定宿主 + 可拖拽/可折叠的面板，
 *   两个页签：终端（真 PTY）与输出（插件自己的诊断日志）。
 *
 * ## 为什么面板挂在 `body` 层而不是塞进某个槽
 *
 * 底部工作台要**横向撑满整个窗口**，而对话区、右栏都是槽里的盒子，宽度由
 * 宿主决定。塞进任何一个槽都只能拿到那个槽的宽度。所以面板挂成
 * `position: fixed` 的独立层，自己量中心列的位置（见
 * `client/layout/host-layer.ts`），只**挤高度**、绝不写宽度。
 */
import type { Context } from '@deepseek-ai/cordis'
// 纯类型导入：拉进 `ctx.webServer` 的模块增强。
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { Config, type WorkbenchConfig } from './config.js'
import { registerRoutes } from './routes.js'

/** Cordis 插件名。 */
export const name = 'dsh-ide-workbench'

/**
 * 依赖门。
 *
 * 只有 `webServer`：路由处理器里读 `ctx.webServer.register/host`，而 cordis
 * 不允许读没有 inject 的服务键（报错发生在请求到达时，很难查）。
 * 终端服务**不在这里** —— 它是客户端服务，而且缺失时要**优雅降级**
 * （面板显示"这个环境没有终端"），所以走结构化探测而不是硬依赖。
 */
export const inject = ['webServer']

export { Config }
export type { WorkbenchConfig }

/**
 * 挂载 host 半。
 *
 * @param ctx - host 根上下文。
 * @param config - Loader 校验并填好默认值之后的配置。
 */
export function apply(ctx: Context, config: WorkbenchConfig): void {
  const log = createDevtoolsLog(ctx, config.logLevel)

  if (!config.enabled) {
    log.info('loaded (enabled=false) —— 懒加载块路由不挂')
    return
  }

  ctx.effect(() => registerRoutes(ctx), 'dsh-devtools-workbench: bundle route')

  log.info(
    `loaded (logLevel=${config.logLevel}): defaultHeight=${String(config.defaultHeight.get())}, ` +
      `minHeight=${String(config.minHeight.get())}, conversationMinHeight=${String(config.conversationMinHeight.get())}`,
  )
}
