/**
 * `dsh-ide-git` — 组件包（loader 行名 = 包名 `dsh-ide-git`）。
 *
 * 这一行提供的是**源代码管理**那一半：
 *   · host 半：`ctx.git` 服务（`GitService`）+ `git_*` 工具
 *   · client 半：右栏「Git」页签、会话内容区的 diff 页签
 *     （侧边栏底部的分支指示器已按用户要求删掉，2026-10-23）
 *
 * ⚠️ 拆包前它是 `dsh-ide` 整包入口的一部分（`apply()` 里
 * `if (config.git.enabled) ctx.plugin(GitService, ...)`）。现在这半独立成包，
 * 插件页上就是**一个可以单独开关的组件** —— 关掉它，启动管理那一半毫发无伤。
 *
 * ⚠️ 客户端 bundle 的发现规则（`dsh-client-modules`）：一个包**最多只有一行**
 * 能背着它的客户端半，而且行名必须能被解析成这个包（裸包名，或路径）。所以
 * 每个组件包**只能被 insert 一次** —— 见根目录 `test/patch.test.mjs` 的回归断言。
 */
import type { Context } from '@deepseek-ai/cordis'
import { GitService } from './service.js'
import { registerGitTools } from './tools/git.js'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { Config, type GitConfig } from './config.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-git'

/**
 * `tools` 是必需的：工具注册表在 cordis 里是 `ctx.tools`，没声明 inject 的话
 * `ctx.tools` 是 undefined，注册会静默跳过整个工具层。
 */
/**
 * ⚠️ 根上**不声明** `inject`（曾经是 `['typert', 'tools']`）。
 *
 * Cordis 的 fiber epoch 含每个注入服务的实例 uid：`typert` 在启动阶段会换几次
 * 实例，根上声明它等于把整个插件（含 `GitService` 的轮询器）跟着重启好几遍。
 * `GitService` 自带 `static inject = ['typert', 'subprocess', 'fs']`，工具层用
 * 下面的 `ctx.inject([...])` 嵌套作用域 —— 依赖下沉后，服务抖动只影响那一层。
 */

export { Config }
export type { GitConfig }

/**
 * 挂载 host 半。
 * @param ctx - host 根上下文。
 * @param config - Loader 校验并填好默认值之后的配置。
 */
export function apply(ctx: Context, config: GitConfig): void {
  const log = createDevtoolsLog(ctx, config.logLevel)

  /*
   * 幂等：`dshmarket` 会给带客户端半的包再挂一条 `mkt-client--<包名>` 条目，
   * 解析到的仍是宿主入口，`apply()` 会被再跑一遍（日志出现两次、`GitService`
   * 多建一份）。本 scope 已能看见 `git` 就直接返回；真正的重载里旧服务先被
   * 回收，不会误挡。
   */
  if (ctx.get('git') !== undefined) return

  // 工具层挂在**服务**上，所以要先等 `ctx.git` 真的可用。
  // 不能自己 `new GitService(...)` 图省事 —— 那样服务会绑到根上下文上，
  // 插件卸载时不会被回收（阶段 5 验过的 `stopAll` 就是靠这条生命周期）。
  //
  // `enabled` 必须在这里判：拆包时漏过一次 —— 日志照样打 `enabled=false`，
  // 服务却照挂，配置成了摆设。两个组件包的结构要**逐字对称**，改一个记得改另一个。
  if (config.enabled) {
    ctx.plugin(GitService, config)
    if (config.tools) {
      ctx.inject(['git', 'tools'], (scope) => {
        registerGitTools(scope, scope.git)
      })
    }
  }
  log.info(
    `loaded (logLevel=${config.logLevel}): ` +
      `git(enabled=${String(config.enabled)}, panel=${String(config.panel)}, ` +
      `tools=${String(config.tools)}, ` +
      `scanDepth=${String(config.repositoryScanMaxDepth)}, ` +
      `poll=${String(config.pollMs)}ms)`,
  )
}
