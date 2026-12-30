/**
 * `dsh-ide-runs` — 组件包（loader 行名 = 包名 `dsh-ide-runs`）。
 *
 * 这一行提供的是**启动管理**那一半：
 *   · host 半：`ctx.runs` 服务（`RunsService`）+ `run_*` / `run_config_*` / `dev_*` 工具
 *   · client 半：右栏「启动管理」页签（运行配置 + 运行实例）、底部「服务」面板
 *
 * ⚠️ 扫描器已退役（ADR-0001）：本包**没有**扫描端点、没有 Rust sidecar、没有
 * 旧「启动列表」的写入侧；跨文件符号索引由 jdtls 提供。
 *
 * ⚠️ 拆包前它是 `dsh-ide` 整包入口的一部分（`apply()` 里
 * `if (config.runs.enabled) ctx.plugin(RunsService, ...)`）。现在这半独立成包，
 * 插件页上就是**一个可以单独开关的组件** —— 关掉它，Git 那一半毫发无伤。
 *
 * ⚠️ 客户端 bundle 的发现规则（`dsh-client-modules`）：一个包**最多只有一行**
 * 能背着它的客户端半，而且行名必须能被解析成这个包（裸包名，或路径）。所以
 * 每个组件包**只能被 insert 一次** —— 见根目录 `test/patch.test.mjs` 的回归断言。
 *
 * Loader 从插件对象上读 `Config`（函数入口就是 `export const Config`），
 * 注册是隐式的 —— 不需要调用任何 register。行里没写 `config` 时全部走 `.default()`。
 */
import type { Context } from '@deepseek-ai/cordis'
import { RunsService } from './service.js'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import { registerRunTools } from './tools/runs.js'
import { registerDevTools } from './tools/dev.js'
import { registerLaunchTools } from './tools/launch.js'
import { registerToolchainTools } from './tools/toolchain.js'
import { registerTestTools } from './tools/tests.js'
import { registerDebugTools } from './tools/debug.js'
import { Config, type RunsConfig } from './config.js'
import { RunDomainPlugin } from './domain/service.js'
import { ExecutionPlugin } from './execution/plugin.js'

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-runs'

/**
 * 先等 Typert 运行时起来，再注册 Remote 服务。
 *
 * `tools` 也是必需的：工具注册表在 cordis 里是 `ctx.tools`，没声明 inject 的话
 * `ctx.tools` 是 undefined，注册会静默跳过整个工具层。
 */
/**
 * ⚠️ 根上**不声明** `inject`（曾经是 `['typert', 'tools']`）。
 *
 * Cordis 的 fiber epoch = `revision:uid(每个注入服务)…`：**任何一个注入的服务换了
 * 实例，整个插件就会 unload + reload**。而 `typert` 在启动阶段会被提供好几次，
 * 于是这一行（以及 git / tunnel）被连带重载 3 遍 —— 每次重载都会重建
 * `RunsService`，而它的卸载路径上有 `registry.stopAll()`（见 service.ts），
 * 后果是**运行中的应用被杀、热更新会话丢失**。
 *
 * 现在依赖都下沉到真正用它的地方：`RunsService` 自带 `static inject`，
 * 工具层用下面那个 `ctx.inject([...])` 的嵌套作用域。
 * 根上零依赖 = 服务抖动只影响用到它的那一层，不再重启整个插件。
 */

export { Config }
export type { RunsConfig }

/**
 * 挂载 host 半。
 * @param ctx - host 根上下文。
 * @param config - Loader 校验并填好默认值之后的配置。
 */
export function apply(ctx: Context, config: RunsConfig): void {
  const log = createDevtoolsLog(ctx, config.logLevel)

  /*
   * 幂等：同一进程里这一行会被再 apply 一次。
   *
   * 现场证据（entry-trace）：`dshmarket` 会给每个带客户端半的包再挂一条
   * `mkt-client--<包名>` 条目，那条条目解析到的还是**包的宿主入口**，于是
   * `apply()` 又跑一遍（同一条 `loaded(...)` 日志出现两次，`RunsService` 也
   * 多建一份）。服务已经在本 scope 可见时直接返回 —— 真正的重载场景里旧服务
   * 先被回收（`ctx.get('runs')` 为 undefined），所以不会挡住正常重启。
   */
  if (ctx.get('runs') !== undefined) return

  // 工具层挂在**服务**上，所以要先等 `ctx.runs` 真的可用。
  // 不能自己 `new RunsService(...)` 图省事 —— 那样服务会绑到根上下文上，
  // 插件卸载时不会被回收（阶段 5 验过的 `stopAll` 就是靠这条生命周期）。
  if (config.enabled) {
    // W7：v1 语言注册面（devtoolsLanguages / devtoolsRunContributions /
    // devtoolsBuildTools / devtoolsToolchains / 语言服务管理器）已删除；runs 只
    // 提供运行领域注册面（devtoolsRunDomain + devtoolsRunAnchors），运行模板 /
    // 准备 / argv 与构建 / 工具链消费 v2 providers。
    ctx.plugin(RunDomainPlugin, config)
    ctx.plugin(RunsService, config)
    /*
     * ★ Language Platform v2（W4）：执行底座端口（`ctx.devtoolsExecution`）。
     *
     * 只在 `config.enabled` 守卫内挂载：runs 组件关掉时端口不存在，
     * `dsh-ide-languages` 的懒执行端口会以 `unavailable` 明确拒绝，而不是悄悄 spawn。
     */
    ctx.plugin(ExecutionPlugin, config)
    if (config.tools) {
      ctx.inject(['runs', 'tools'], (scope) => {
        registerRunTools(scope, scope.runs)
        // 开发模式：起 / 状态 / 重编译 / 停
        registerDevTools(scope, scope.runs)
        // v3：运行配置的读写（AI 只能给文件路径，命令由宿主算）
        registerLaunchTools(scope, scope.runs)
        // 工具链状态（只读）与项目级配置（R1）
        registerToolchainTools(scope, scope.runs)
        // Batch 2 D：测试发现 / 异步运行 / 查询 / 取消 + 调试只读快照
        registerTestTools(scope, scope.runs)
        registerDebugTools(scope, scope.runs)
      })
    }
  }
  log.info(
    `loaded (logLevel=${config.logLevel}): ` +
      `runs(enabled=${String(config.enabled)}, panel=${String(config.panel)}, ` +
      `tools=${String(config.tools)}, max=${String(config.maxConcurrentRuns)}, ` +
      `launchMax=${String(config.launchMaxConfigs)}, ` +
      `logMax=${String(Math.round(config.logMaxBytes / 1024))}K, ` +
      `grace=${String(config.graceMs)}ms)`,
  )
}
