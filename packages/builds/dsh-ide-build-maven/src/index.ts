/**
 * **Maven 构建工具插件**（v2-only，W7）。
 *
 * | 注册面 | 内容 |
 * |---|---|
 * | 运行领域（`ctx.devtoolsRunDomain`） | `maven-goal` 运行类型、`maven` 执行策略（含 Spring Boot 兜底 argv） |
 * | 语言平台 v2（`ctx.devtoolsLanguagePlatform`） | manifest + build / toolchain / run providers |
 * | Remote（`ctx.plugin(MavenService)`） | `devtoolsMaven` 命名空间（Maven 工具窗数据端点） |
 *
 * v1 的 `devtoolsBuildTools` / `devtoolsToolchains` / `devtoolsLanguages` /
 * `devtoolsRunContributions` 注册面已随 W7 删除：构建 / 工具链业务保留在本包
 * （`src/build/maven/**`，契约类型本地化在 `src/contracts.ts`），由 v2 provider 直接
 * 暴露；语言目标发现（旧 `DetectRegistration` / legacyPlan）随 v1 语言注册面删除。
 *
 * 没装 runs 时静态 inject 等待、不报错；没装语言平台时 v2 provider 通过可选
 * `ctx.inject` 安静跳过。
 */
import type { Context } from '@deepseek-ai/cordis'
// ★ 空导入只为加载模块增强：`ctx.subprocess` 由 `@deepseek-ai/dsh-subprocess` 补。
import type {} from '@deepseek-ai/dsh-subprocess'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  LaunchViaRegistration,
  RunContributor,
  RunTypeRegistration,
} from './contracts.js'
import { createMavenRunContributions } from './build/maven/run-contributions.js'
import type { BuildSubprocess } from './build/maven/subprocess.js'
import { configOf, Config, type BuildMavenConfig } from './config.js'
import { MavenService } from './service.js'
import { registerMavenV2 } from './v2/index.js'
import type { MavenV2Platform } from './v2/index.js'

/** 运行领域注册面接受的贡献（与 runs 的 `RunDomainContribution` 结构兼容）。 */
export interface MavenRunDomainContribution {
  readonly id: string
  readonly runTypes?: readonly RunTypeRegistration[]
  readonly vias?: readonly LaunchViaRegistration[]
}

/** 运行领域注册面（由 runs 提供；本地结构类型，不 import runs）。 */
export interface MavenRunDomainRegistry {
  register(contribution: MavenRunDomainContribution): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 运行领域注册面（runs 提供；运行类型 / via 的元数据）。 */
    devtoolsRunDomain: MavenRunDomainRegistry
  }
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-build-maven'

/** 静态依赖：运行领域注册面由 runs 提供（没装 runs 时插件等待）。 */
export const inject = ['devtoolsRunDomain']

export { Config }
export type { BuildMavenConfig }

/**
 * 挂载 Maven 的运行领域贡献与 v2 providers。
 * @param ctx - host 根上下文。
 * @param rawConfig - loader 校验前 / 直接 apply 时给进来的配置。
 */
export function apply(ctx: Context, rawConfig?: BuildMavenConfig): void {
  const config = configOf(rawConfig)
  const fs = (): FsLike<unknown> | undefined => ctx.get('fs') as FsLike<unknown> | undefined
  const subprocess = (): BuildSubprocess | undefined =>
    ctx.get('subprocess') as BuildSubprocess | undefined
  const command = (): string => config.mavenCommand

  /*
   * 运行领域贡献：`maven-goal` 模板 + `maven` 执行策略（Spring Boot 兜底 argv 挂
   * 在 via 的 `fallbackArguments` 上）。preparations 不注册。
   */
  const runContributions: RunContributor = createMavenRunContributions({ fs })
  ctx.effect(
    () =>
      ctx.devtoolsRunDomain.register({
        id: runContributions.id,
        ...(runContributions.runTypes === undefined ? {} : { runTypes: runContributions.runTypes }),
        ...(runContributions.vias === undefined ? {} : { vias: runContributions.vias }),
      }),
    'dsh-devtools-build-maven: run domain',
  )
  /* Maven 工具窗的 host Remote 服务（`devtoolsMaven`）。 */
  ctx.plugin(MavenService)
  /*
   * v2：平台组件装载后注册 Maven 的 manifest / build / toolchain / run providers；
   * 平台缺席时安静跳过（v2-only：不再有 v1 降级路径）。
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
      const platform = scope.get('devtoolsLanguagePlatform') as unknown as MavenV2Platform | undefined
      if (platform === undefined) return
      scope.effect(
        () =>
          registerMavenV2(platform, {
            fs,
            subprocess,
            mavenCommand: command,
            runContributor: runContributions,
          }),
        'dsh-devtools-build-maven: v2 providers',
      )
    })
  }
}
