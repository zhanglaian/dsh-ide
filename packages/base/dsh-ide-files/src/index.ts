/**
 * `dsh-ide-files` — 组件包（loader 行名 = 包名 `dsh-ide-files`）。
 *
 * 这一行提供的是**文件**那一半：
 *
 * - **host 半**：`ctx.devtoolsFiles` 服务（写面，四个变更方法）
 *   + 四条裸 HTTP 路由（原始字节 / HTML 沙箱 / 上传 / 懒加载块）
 *   + 一条客户端存活探针 `GET /__dsh_remote/health`（协议见 `routes.ts`）
 * - **client 半**：开发面板里的「文件」页（右栏唯一入口由
 *   `dsh-ide-workbench` 的面板壳提供）、**会话内容区的文件页签**
 *   （VSCode 式预览/固定语义）、编辑器与预览
 *
 * ## 读在宿主那边，写在我们这边
 *
 * 列目录、按行分页读、按窗口读字节、stat、目录 watch 全都用宿主的
 * `ctx.workspaceFiles`（`dsh-api-workspace-files`）—— 它已经实现过，而且带
 * `maxEntries` / `maxBytes` / `maxLines` 上限。那个服务是**只读**的，所以
 * 写这一半归我们，走 Typert Remote（见 `service.ts` 的文件头）。
 *
 * ## ⚠️ 客户端 bundle 的发现规则
 *
 * `dsh-client-modules` 规定一个包**最多只有一行**能背着它的客户端半，而且
 * 行名必须能被解析成这个包。所以每个组件包**只能被 insert 一次** ——
 * 见根目录 `test/patch.test.mjs` 的回归断言。
 */
import type { Context } from '@deepseek-ai/cordis'
// 纯类型导入：拉进 `ctx.webServer` 的模块增强。
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { Config, type FilesConfig } from './config.js'
import { DevtoolsFilesService } from './service.js'
import { registerHealthRoute, registerRoutes } from './routes.js'
import { createDeclarationIndex, type DeclarationIndex } from './search/declaration-index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * 宿主常驻的声明索引（本插件提供）。
     *
     * 提到插件作用域是为了让**路由与写面拿到同一个实例**：索引原来由
     * `registerRoutes` 自己建，`service.ts` 根本拿不到它，于是"保存完立刻搜得到"
     * 无从谈起（保存只改了磁盘，索引要等下一轮校验）。
     *
     * 仍然不是模块级单例：插件挂载时建一个、卸载时 `dispose()` —— reload 不会
     * 留下一个拿着已死 ctx 继续读盘的孤儿任务。
     */
    devtoolsDeclarationIndex: DeclarationIndex
  }
}

/** Cordis 插件名。 */
export const name = 'dsh-ide-files'

/**
 * 依赖门。
 *
 * 路由处理器里会读 `ctx.fs` / `ctx.sessions` / `ctx.sandboxPolicy`，而 cordis
 * **不允许读没有 inject 的服务键**（报 "cannot get property ... without inject"，
 * 而且是在请求到达时才炸）。所以这四个全部声明成硬依赖 —— 它们都是核心服务，
 * 正常情况下永远在。
 */
export const inject = ['webServer', 'fs', 'sessions', 'sandboxPolicy']

export { Config }
export type { FilesConfig }

/**
 * 挂载 host 半。
 *
 * @param ctx - host 根上下文。
 * @param config - Loader 校验并填好默认值之后的配置。
 */
export function apply(ctx: Context, config: FilesConfig): void {
  const log = createDevtoolsLog(ctx, config.logLevel)

  // 存活探针**先挂、且不受 `enabled` 开关影响**：它答的是"这个 dsh 进程活着吗"，
  // 和文件功能没关系，而客户端（桌面 / 移动）的确定性存活判定依赖它。
  // 用户把文件组件关掉时，探针仍然可用 —— 否则客户端又会退回
  // "ps / 端口枚举 / 远端脚本" 那套在 macOS 上经常判不出来的探测。
  // 卸载（插件行被移除 / reload）时由 effect 的 disposer 摘掉路由。
  ctx.effect(() => registerHealthRoute(ctx), 'dsh-devtools-files: health probe')

  if (!config.enabled) {
    log.info('loaded (enabled=false) —— 文件服务与路由都不挂（存活探针仍挂）')
    return
  }

  // 声明索引在所有 host 半边之前建好并 provide：路由与写面（`DevtoolsFilesService`）
  // 都从 `ctx.devtoolsDeclarationIndex` 拿这**同一个**实例。
  const declarations = createDeclarationIndex()
  ctx.effect(() => {
    const remove = ctx.provide('devtoolsDeclarationIndex', declarations)
    return () => {
      remove()
      // 卸载时掐掉在跑的构建与外部变更订阅 —— 否则 reload 会留下孤儿任务。
      declarations.dispose()
    }
  }, 'dsh-devtools-files: declaration index')

  // 服务用 `ctx.plugin` 挂，**不**自己 `new`：那样会绑到根上下文上，
  // 插件卸载时不会被回收。
  ctx.plugin(DevtoolsFilesService, config)

  // 路由整片挂在 effect 里：卸载时四条一起摘掉，不会留下半张路由表。
  ctx.effect(() => registerRoutes(ctx, declarations), 'dsh-devtools-files: http routes')

  log.info(
    `loaded (logLevel=${config.logLevel}): ` +
      `panel=${String(config.panel)}, htmlPreview=${String(config.htmlPreview)}, ` +
      `maxEditableBytes=${String(config.maxEditableBytes)}, pageBytes=${String(config.pageBytes)}, ` +
      `previewMode=${config.previewMode}`,
  )
}
