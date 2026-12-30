/**
 * **Node 运行时插件**（W7：v2-only）。
 *
 * 本包是运行时（ADR-0024 第 4 条：没有语言身份），提供：
 *
 * - 运行锚点 `want: 'node'`（`ctx.devtoolsRunAnchors`）；
 * - 运行领域注册 `node` 模板 + `node` 策略（`ctx.devtoolsRunDomain`）；
 * - v2 manifest（`node`）+ run / toolchain provider（`registerRuntimeNodeV2`，经
 *   `ctx.inject(['devtoolsLanguagePlatform'])` 注册）；
 * - Node 调试运行时事实 `createNodeDebugRuntime`（CDP 后端；供 `lang-typescript`
 *   的 v2 `typescript#node-debugger` provider 复用）；
 * - 浏览器 CDP 能力（`connectBrowser` 等；供 Vue 浏览器调试 provider 复用）。
 *
 * v1 语言 / 运行贡献 / 工具链注册面、旧 debug 注册 id 与 shared v1 类型导入已删除；
 * 工具链规格在包内本地化为 `createNodeToolchain`（只被 v2 toolchain provider 消费）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type { RunAnchorRegistration, RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { Config, configOf, type NodeConfig } from './config.js'
import type { AnchorMaterializeInput, RunDomainRegistry } from './contracts.js'
import { createNodeDebugRuntime } from './debug/node-adapter.js'
import { materializeNodeAnchor, createNodeRunDomain } from './run.js'
import { isNodeRunFile } from './anchors.js'
import { runBuildCommand, type BuildSubprocess } from './subprocess.js'
import { registerRuntimeNodeV2, type LanguagePlatformLike } from './v2/index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 运行锚点注册面（gutter ▶ provider；ADR-0024 第 8 条）。 */
    devtoolsRunAnchors: RunAnchorRegistry
    /** runs 的领域注册面（runTypes / vias / devLoops；`register` 返回注销闭包）。 */
    devtoolsRunDomain: RunDomainRegistry
  }
}

/** Cordis 插件名（= 包名，0.8 起 `runtime-node`）。 */
export const name = 'dsh-ide-runtime-node'

/** 静态依赖：运行锚点与运行领域注册面都由 runs 提供。 */
export const inject = ['devtoolsRunAnchors', 'devtoolsRunDomain']

export { Config }
export { createNodeDebugRuntime, NODE_DEBUG_ADAPTER_ID, NODE_DEBUG_CAPABILITIES } from './debug/node-adapter.js'
export type { NodeDebugAdapterDeps, NodeDebugBackendOptions, NodeDebugRuntime } from './debug/node-adapter.js'
export { createNodeRunDomain, materializeNodeAnchor } from './run.js'
export type { NodeConfig }
// ── W5：v2 manifest / provider（v1 注册保持不动）──
export {
  NODE_PACK_ID,
  NODE_V2_MANIFEST,
  createNodeRunProvider,
  createNodeToolchainProvider,
  registerRuntimeNodeV2,
} from './v2/index.js'
export type {
  LanguagePlatformLike,
  RegisterRuntimeNodeV2Options,
  RuntimeNodeV2Registration,
} from './v2/index.js'

/*
 * 票 14 的浏览器 attach 能力：Node 之外的第二个 `DebugBackend` 使用者（Vue）
 * 在别的包里，只能从包根取得；它不是新的注册面，只是本包导出的通用能力。
 */
export {
  BrowserCdpBackend,
  CHROME_PROFILE_DIR,
  browserLaunchArgs,
  connectBrowser,
  findBrowserExecutable,
} from './debug/browser.js'
export type {
  BrowserExecutableOptions,
  BrowserLaunchArgsOptions,
  BrowserProcess,
  ConnectBrowserOptions,
} from './debug/browser.js'

/**
 * 造 Node 的运行锚点 provider（`want: 'node'`，ADR-0024 第 8 条）。
 *
 * 文件路由（`.js` → `javascript`）由 TS/JS 插件拥有；锚点 provider 与语言 id
 * 解耦（ADR-0023 第 8 条）：注册面按 `want` + `matches(file)` 找 provider，不查
 * 语言 id。`id`/`want` 仍叫 `node`（旧设置/日志/运行配置里的身份不漂移），
 * `matches` 的扩展名集合逐字不变。
 *
 * @returns 可以直接交给 `ctx.devtoolsRunAnchors.register` 的锚点 provider。
 */
export function createNodeRunAnchor(): RunAnchorRegistration {
  return {
    id: 'node',
    want: 'node',
    matches: (file) => isNodeRunFile(file),
    materialize: async (input: AnchorMaterializeInput) => materializeNodeAnchor(input),
  }
}

/**
 * 挂载 Node 能力。
 * @param ctx - host 根上下文。
 * @param rawConfig - loader 配置。
 */
export function apply(ctx: Context, rawConfig?: NodeConfig): void {
  void configOf(rawConfig)
  const fs = (): FsLike<unknown> | undefined => ctx.get('fs') as FsLike<unknown> | undefined
  const subprocess = (): BuildSubprocess | undefined => ctx.get('subprocess') as BuildSubprocess | undefined
  /*
   * 调试运行时事实与调试启动共用同一个实例：`resolveArgv` 记下的工具链 runtime
   * 就是适配器 `inspect` 随后回答的那个（票 13）。
   */
  const debug = createNodeDebugRuntime()

  ctx.effect(
    () => ctx.devtoolsRunAnchors.register(createNodeRunAnchor()),
    'dsh-devtools-runtime-node: run anchors',
  )
  ctx.effect(
    () => ctx.devtoolsRunDomain.register(createNodeRunDomain({ debug })),
    'dsh-devtools-runtime-node: run domain',
  )
  /*
   * v2（W5 / W7）：v2 平台内核存在时注册 manifest + run/toolchain provider；平台
   * 缺席时安静跳过（锚点与运行领域注册仍生效）。注入作用域随平台服务生命周期回收
   * （卸载时 manifest / provider 一并注销）。
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
      const platform = scope.get('devtoolsLanguagePlatform') as unknown as LanguagePlatformLike | undefined
      if (platform === undefined) return
      scope.effect(
        () => {
          const registration = registerRuntimeNodeV2(platform, {
            debug,
            toolchain: {
              fs,
              run: async (argv, options) => {
                const process = subprocess()
                if (process === undefined) return { code: null, out: '', err: 'subprocess service is not available' }
                const result = await runBuildCommand(process, argv, {
                  cwd: options.cwd,
                  platform: options.platform,
                  timeoutMs: 10_000,
                })
                return { code: result.code, out: result.out, err: result.err }
              },
            },
          })
          return () => registration.dispose()
        },
        'dsh-devtools-runtime-node: v2 providers',
      )
    })
  }
}
