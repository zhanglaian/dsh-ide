/**
 * **Java 语言插件**（v2-only，W7）：向 runs 的运行领域注册面登记 Java 的运行
 * 类型 / 执行策略 / dev loop，向运行锚点面登记 gutter 锚点，并在语言平台装载后
 * 注册 manifest / 语言 / language-server / debug-adapter / debug-locator / run
 * providers。
 *
 * ## 不再有的 v1 注册面
 *
 * v1 的 `devtoolsLanguages` / `devtoolsRunContributions` / `devtoolsJvm` /
 * `devtoolsJavaCompat` / `devtoolsLanguageServiceSettings` 已随 W7 删除；jdtls
 * 适配器与运行/调试业务仍在本包（`src/language-service` / `src/dev` / `src/v2`），
 * 只是契约类型本地化为 `src/contracts.ts`。
 *
 * ## 没装 runs / 语言平台时
 *
 * - 没有 runs（`devtoolsRunDomain` / `devtoolsRunAnchors` 缺席）时静态 inject 等待，不报错；
 * - 没有 `devtoolsLanguagePlatform` 时 v2 provider 注册通过可选 `ctx.inject` 安静跳过。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type { RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import { createDevtoolsLog } from '@zhangzhian/dsh-ide-shared/log'
import type {
  DevLoopRegistration,
  LaunchViaRegistration,
  RunTypeRegistration,
} from './contracts.js'
import {
  createJavaRunAnchor,
  createJavaRunContributions,
  createJavaRunDomainContribution,
} from './capabilities.js'
import { configOf, Config, type JavaConfig } from './config.js'
import { JavaLanguageServiceHost, type JavaServiceSettings } from './language-service/host.js'
import { createJavaV2SettingsAdapter, registerJavaV2 } from './v2/index.js'
import type { JavaDebugBackendFactory, JavaV2Platform } from './v2/index.js'

/** 运行领域注册面接受的贡献（与 runs 的 `RunDomainContribution` 结构兼容）。 */
export interface JavaRunDomainContribution {
  readonly id: string
  readonly runTypes?: readonly RunTypeRegistration[]
  readonly vias?: readonly LaunchViaRegistration[]
  readonly devLoops?: readonly DevLoopRegistration[]
}

/** 运行领域注册面（由 runs 提供；本地结构类型，不 import runs）。 */
export interface JavaRunDomainRegistry {
  register(contribution: JavaRunDomainContribution): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 运行领域注册面（runs 提供；运行类型 / via / dev loop 的元数据与实现）。 */
    devtoolsRunDomain: JavaRunDomainRegistry
    /** 核心提供的运行锚点注册面（gutter ▶ provider；ADR-0024 第 8 条）。 */
    devtoolsRunAnchors: RunAnchorRegistry
  }
}

/** Cordis 插件名（= 包名）。 */
export const name = 'dsh-ide-lang-java'

/** 静态依赖：运行领域与锚点注册面都由 runs 提供（没装 runs 时插件等待）。 */
export const inject = ['devtoolsRunDomain', 'devtoolsRunAnchors']

export { Config }
export type { JavaConfig }

/**
 * 插件 Config 里与 Java 语言服务有关的兜底设置（core 推送的生效值优先）。
 * @param config - 归一后的插件配置。
 * @returns 可交给宿主的局部设置。
 */
function javaServiceSettingsOf(config: JavaConfig): Partial<JavaServiceSettings> {
  return {
    ...(config.javaEnabled === undefined ? {} : { enabled: config.javaEnabled }),
    ...(config.jdtlsPath === undefined ? {} : { path: config.jdtlsPath }),
    ...(config.jdtlsMaxHeapMb === undefined ? {} : { maxHeapMb: config.jdtlsMaxHeapMb }),
    ...(config.jdtlsDownloadUrl === undefined ? {} : { downloadUrl: config.jdtlsDownloadUrl }),
    ...(config.jdtlsSha256 === undefined ? {} : { sha256: config.jdtlsSha256 }),
  }
}

/**
 * 挂载 Java 的运行领域贡献、gutter 锚点与 v2 语言平台 provider。
 * @param ctx - host 根上下文。
 * @param rawConfig - loader 校验前 / 直接 apply 时给进来的配置。
 */
export function apply(ctx: Context, rawConfig?: JavaConfig): void {
  const config = configOf(rawConfig)
  const log = createDevtoolsLog(ctx, config.logLevel)
  const configSettings = javaServiceSettingsOf(config)
  /*
   * gutter 锚点仍登记在独立运行锚点注册面（`ctx.devtoolsRunAnchors`）：
   * `want: 'java'` / `.java` 匹配与 materialize 行为不变。
   */
  ctx.effect(
    () => ctx.devtoolsRunAnchors.register(createJavaRunAnchor()),
    'dsh-devtools-lang-java: gutter anchors',
  )
  /*
   * 运行领域注册：runTypes / vias / devLoops 登记到 `ctx.devtoolsRunDomain`；
   * preparations 不注册（由 v2 RunProvider.prepare 承担）。
   */
  const runContributions = createJavaRunContributions()
  const domainContribution = createJavaRunDomainContribution()
  ctx.effect(
    () => ctx.devtoolsRunDomain.register(domainContribution),
    'dsh-devtools-lang-java: run domain',
  )
  /*
   * v2：语言平台组件装载后注册 Java 的 manifest / 语言 / providers；平台缺席时
   * 安静跳过（v2-only：不再有 v1 降级路径）。
   */
  if (typeof ctx.inject === 'function') {
    ctx.inject(['devtoolsLanguagePlatform'], (scope) => {
      const platform = scope.get('devtoolsLanguagePlatform') as unknown as JavaV2Platform | undefined
      if (platform === undefined) return
      scope.effect(
        () => {
          /*
           * Java 语言服务宿主：只保留 v2 language-server provider 需要的业务事实
           * （locate jdtls / 产物 inspect / resolveServer / settingsFor / 自愈）。
           * 平台设置按工作区根动态读取：v2 显式 global/project 值优先，未被显式
           * 覆盖的字段回退插件 Config（configSettings）与 schema 默认。
           */
          const settingsAdapter = createJavaV2SettingsAdapter({
            platform,
            fallback: configSettings,
          })
          const host = new JavaLanguageServiceHost({
            fs: () => ctx.get('fs') as FsLike<unknown> | undefined,
            log,
            settings: configSettings,
            runtimeSettings: (root) => settingsAdapter.settingsOf(root),
            artifactSettings: settingsAdapter.artifactSettings,
          })
          /*
           * 同进程 JDI 后端工厂由 runs 以 Cordis 服务提供（语言包不能 import runs）；
           * 必须在**每次创建调试后端时**现取：RunsService 与平台服务的提供顺序不
           * 固定，注册 Java provider 的那一刻该服务可能还没出现（之前只读一次导致
           * 重载后 `java#jdi` 永久缺工厂）。缺服务时返回 undefined 由核心报可读不可用。
           */
          const debugBackend: JavaDebugBackendFactory = async (context) => {
            const factory = scope.get('devtoolsJvmDebugBackend') as
              | JavaDebugBackendFactory
              | undefined
            if (factory === undefined) {
              context.log?.(
                'the built-in JDI backend factory is not available in the host: ' +
                  'devtoolsJvmDebugBackend service is not registered',
              )
              return undefined
            }
            return await factory(context)
          }
          return registerJavaV2(platform, {
            service: host.definition(),
            runContributions,
            debugBackend,
          })
        },
        'dsh-devtools-lang-java: v2 providers',
      )
    })
  }
}
