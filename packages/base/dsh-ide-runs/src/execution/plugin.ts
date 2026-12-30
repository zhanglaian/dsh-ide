/**
 * Language Platform v2 —— 执行端口 Cordis 插件（W4）。
 *
 * `dsh-ide-runs` 在 `if (config.enabled)` 守卫内挂载本插件，向宿主提供
 * `ctx.devtoolsExecution`（`ExecutionPort`）。`dsh-ide-languages` 通过
 * `ctx.get('devtoolsExecution')` 懒取它并注入 LSP 引擎与角色网关；插件卸载时端口
 * 随 scope 回收。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ExecutionPort } from '@zhangzhian/dsh-ide-shared/language-v2'
import { createExecutionPort } from './port.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    devtoolsExecution: ExecutionPort
  }
}

/** Cordis 插件：provide `devtoolsExecution`。 */
export const ExecutionPlugin = {
  name: 'dsh-ide-runs/execution',
  /**
   * 插件体：构造执行端口并经 `ctx.effect(() => ctx.provide(...))` 暴露。
   *
   * @param ctx - 插件自己的 scope（provide/effect 都挂在这里，卸载即回收）。
   * @param _config - loader 校验后的 runs 配置（当前不需要，保留签名以接受 `ctx.plugin(ExecutionPlugin, config)`）。
   */
  apply(ctx: Context, _config?: unknown): void {
    const port = createExecutionPort()
    ctx.effect(
      () => ctx.provide('devtoolsExecution', port),
      'dsh-ide-runs: execution port',
    )
  },
}
