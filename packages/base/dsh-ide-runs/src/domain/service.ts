/**
 * runs 的**领域注册面**插件：`devtoolsRunDomain` + `devtoolsRunAnchors`。
 *
 * 与已删除的 v1 语言注册面不同：这里不登记语言身份 / LSP / 编辑器能力，
 * 只承载 v2 RunProvider 暂未覆盖的运行领域元数据（via mode、兜底 argv、
 * recordKind、dev loop）与 gutter 锚点 provider。服务随 runs 插件 scope 回收。
 */
import type { Context } from '@deepseek-ai/cordis'
import { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import type { RunsConfig } from '../config.js'
import { RunDomainRegistry } from './run-domain.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 运行领域注册表（runs 提供；语言/运行时/构建包登记 v2 暂缺的运行元数据与 dev loop）。 */
    devtoolsRunDomain: RunDomainRegistry
    /** 运行锚点注册表（runs 提供；语言/运行时包登记 gutter ▶ 的材质化 provider）。 */
    devtoolsRunAnchors: RunAnchorRegistry
  }
}

/** 运行领域注册面插件。 */
export const RunDomainPlugin = {
  name: 'dsh-ide-runs/run-domain',
  /**
   * @param ctx - 插件 scope。
   * @param _config - runs 配置（当前不需要）。
   */
  apply(ctx: Context, _config: RunsConfig): void {
    const domain = new RunDomainRegistry()
    const anchors = new RunAnchorRegistry()
    ctx.effect(
      () => ctx.provide('devtoolsRunDomain', domain),
      'dsh-devtools-runs: run domain registry',
    )
    ctx.effect(
      () => ctx.provide('devtoolsRunAnchors', anchors),
      'dsh-devtools-runs: run anchor registry',
    )
  },
}
