/**
 * **Gradle 构建工具插件**（v2-only，W7）。
 *
 * | 注册面 | 内容 |
 * |---|---|
 * | 运行领域（`ctx.devtoolsRunDomain`） | `gradle-goal` 运行类型、`gradle` 执行策略（含 `bootRun` 兜底 argv） |
 * | 语言平台 v2（`ctx.devtoolsLanguagePlatform`） | manifest + build / toolchain / run providers |
 * | Remote（`ctx.plugin(GradleService)`） | `devtoolsGradle` 命名空间（Gradle 工具窗数据端点） |
 *
 * v1 的 `devtoolsBuildTools` / `devtoolsToolchains` / `devtoolsLanguages` /
 * `devtoolsRunContributions` 注册面已随 W7 删除：构建 / 工具链业务保留在本包
 * （`src/build-tool.ts` / `src/toolchain/**`，契约类型本地化在 `src/contracts.ts`），
 * 由 v2 provider 直接暴露；语言目标发现（旧 DetectRegistration / legacyPlan）随
 * v1 语言面删除。
 *
 * 语言插件不 import 本包：Java 侧只经 v2 build provider 使用它。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  LaunchViaRegistration,
  RunContributor,
  RunTypeRegistration,
} from './contracts.js'
import { Config, configOf, type BuildGradleConfig } from './config.js'
import { createGradleRunContributions } from './run-contributions.js'
import type { BuildSubprocess } from './subprocess.js'
import { gradleToolchainRootOf } from './toolchain/spec.js'
import { GradleService } from './service.js'
import { registerGradleV2 } from './v2/index.js'
import type { GradleV2Platform } from './v2/index.js'

/** 运行领域注册面接受的贡献（与 runs 的 `RunDomainContribution` 结构兼容）。 */
export interface GradleRunDomainContribution {
  readonly id: string
  readonly runTypes?: readonly RunTypeRegistration[]
  readonly vias?: readonly LaunchViaRegistration[]
}

/** 运行领域注册面（由 runs 提供；本地结构类型，不 import runs）。 */
export interface GradleRunDomainRegistry {
  register(contribution: GradleRunDomainContribution): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 运行领域注册面（runs 提供；运行类型 / via 的元数据）。 */
    devtoolsRunDomain: GradleRunDomainRegistry
  }
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-build-gradle'

/** 静态依赖：运行领域注册面由 runs 提供（没装 runs 时插件等待）。 */
export const inject = ['devtoolsRunDomain']

export { Config }
export type { BuildGradleConfig }

// 项目路径映射与超时是「构建链路与工具窗服务共用的事实」，从包入口给稳定路径。
export {
  dirOfProjectPath,
  dirToProjectPath,
  projectPathOfDir,
  projectPathsOfSettings,
  taskPathOf,
  type GradleProjectPath,
} from './project-paths.js'
export {
  GRADLE_COMPILE_TIMEOUT_MS,
  GRADLE_MODEL_TIMEOUT_MS,
  gradleTimeoutsOf,
  type GradleTimeouts,
} from './timeouts.js'

/**
 * 挂载 Gradle 的运行领域贡献与 v2 providers。
 * @param ctx - host 根上下文。
 * @param rawConfig - loader 校验前 / 直接 apply 时的配置。
 */
export function apply(ctx: Context, rawConfig?: BuildGradleConfig): void {
  void configOf(rawConfig)
  const fs = (): FsLike<unknown> | undefined => ctx.get('fs') as FsLike<unknown> | undefined
  const subprocess = (): BuildSubprocess | undefined =>
    ctx.get('subprocess') as BuildSubprocess | undefined
  const toolchainRoot = (): string =>
    gradleToolchainRootOf(process.env, process.env.HOME ?? process.env.USERPROFILE ?? '.')
  /*
   * 运行领域贡献：`gradle-goal` 模板 + `gradle` 执行策略（`bootRun` 兜底 argv）；
   * preparations 不注册。
   */
  const runContributions: RunContributor = createGradleRunContributions({ fs })
  ctx.effect(
    () =>
      ctx.devtoolsRunDomain.register({
        id: runContributions.id,
        ...(runContributions.runTypes === undefined ? {} : { runTypes: runContributions.runTypes }),
        ...(runContributions.vias === undefined ? {} : { vias: runContributions.vias }),
      }),
    'dsh-devtools-build-gradle: run domain',
  )
  /* Gradle 工具窗的 host Remote 服务（`devtoolsGradle`，票 03）。 */
  ctx.plugin(GradleService)
  /*
   * v2：平台组件装载后注册 Gradle 的 manifest / build / toolchain / run providers；
   * 平台缺席时安静跳过（v2-only：不再有 v1 降级路径）。
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
      const platform = scope.get('devtoolsLanguagePlatform') as unknown as GradleV2Platform | undefined
      if (platform === undefined) return
      scope.effect(
        () =>
          registerGradleV2(platform, {
            fs,
            subprocess,
            toolchainRoot,
            runContributor: runContributions,
          }),
        'dsh-devtools-build-gradle: v2 providers',
      )
    })
  }
}
