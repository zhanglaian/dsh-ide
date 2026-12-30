/**
 * `dsh-ide-terminal` — 右侧栏终端（接管平台内置 `terminal` 页签，带链接能力）。
 *
 * ## 这一行为什么存在
 *
 * 平台的右侧栏终端只做了「PTY → xterm」，**没有 link provider**：输出里的 URL
 * 只是普通文字，点不了。平台把那个终端做成了**私有**懒加载块，第三方插件既拿
 * 不到 xterm 实例、也换不掉它的 UI —— 唯一干净的扩展点是页签类型注册表：
 * 一个 `priority: 'extension'` 的注册可以**顶替**同 kind 的内置类型
 * （`sidebar-right` 的 `tab-registry` 文档原话；仓库里的 `dsh-ide-files`
 * 已经用同一手法接管了内置 `files`）。
 *
 * 所以我们接管 `terminal` 这个 kind：自己渲染终端（xterm 走懒加载块），
 * 顺手在 xterm 上注册 link provider。PTY 仍然用**平台的** `ctx.webTerminals`，
 * 不自己起进程 —— 否则会和宿主的并发上限、空闲回收、崩溃恢复三套机制打架。
 *
 * ## host 半
 *
 * 只有一条路由：把 `chunk-terminal.js`（xterm + FitAddon）发给浏览器。
 */
import type { Context } from '@deepseek-ai/cordis'
// 纯类型导入：拉进 `ctx.webServer` 的模块增强。
import type {} from '@deepseek-ai/dsh-host-webserver'
import { registerRoutes } from './routes.js'

/** 依赖门：只有 `webServer`（懒加载块路由）。 */
export const inject = ['webServer']

/**
 * 挂载 host 半。
 *
 * @param ctx - host 根上下文。
 */
export function apply(ctx: Context): void {
  ctx.effect(() => registerRoutes(ctx), 'dsh-devtools-terminal: bundle route')
}
