/**
 * Gradle 包的 v2 注册函数（W5）。
 *
 * `registerGradleV2(platform, options)` 注册 manifest 与 build / toolchain / run 三个
 * provider，返回幂等注销闭包（v2-only；v1 构建/工具链/运行/语言注册面已删除）。
 */
import type {
  DshPackManifest,
  ProviderDescriptor,
  ProviderImplementation,
  Permission,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type {
  BuildToolAdapter,
  RunContributor,
  ToolchainSpec,
} from '../contracts.js'
import { createGradleBuildTool } from '../build-tool.js'
import { createGradleRunContributions } from '../run-contributions.js'
import type { BuildSubprocess } from '../subprocess.js'
import type { GradleTimeouts } from '../timeouts.js'
import { createGradleToolchainSpec, gradleToolchainRootOf } from '../toolchain/spec.js'
import { GRADLE_V2_MANIFEST, gradleProviderDescriptorOf } from './manifest.js'
import {
  createGradleBuildProvider,
  createGradleRunProvider,
  createGradleToolchainProvider,
} from './providers.js'

/** 注册函数需要的最小平台面（结构类型；本包不依赖 `dsh-ide-languages` 运行时）。 */
export interface GradleV2Platform {
  registerManifest(manifest: DshPackManifest): () => void
  registerProvider(registration: {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
    readonly packId?: string
    readonly permissions?: readonly Permission[]
  }): () => void
}

/** Gradle v2 注册选项（全部可选；缺省用与 v1 入口相同的依赖工厂）。 */
export interface GradleV2Options {
  /** 插件 ctx 的文件系统（取值函数；调用时再取）。 */
  readonly fs?: () => FsLike<unknown> | undefined
  /** 插件 ctx 的子进程能力。 */
  readonly subprocess?: () => BuildSubprocess | undefined
  /** 覆盖包内构建工具适配器（测试 / 自定义接线）。 */
  readonly buildTool?: BuildToolAdapter
  /** 覆盖 v1 工具链规格。 */
  readonly toolchainSpec?: ToolchainSpec
  /** 覆盖 v1 运行贡献。 */
  readonly runContributor?: RunContributor
  /** 产品工具链根目录（默认与 v1 入口同一份 `gradleToolchainRootOf` 计算）。 */
  readonly toolchainRoot?: () => string
  /** 工具链规格的 home（缺省 HOME / USERPROFILE）。 */
  readonly home?: () => string
  /** 工具链规格的当前平台（缺省 process.platform）。 */
  readonly platform?: () => string
  /** 工具链规格的时钟（测试固定）。 */
  readonly now?: () => number
  /** 构建超时覆盖（默认见表 `timeouts.ts`）。 */
  readonly timeouts?: Partial<GradleTimeouts>
}

/**
 * 注册 Gradle 包的 v2 manifest / providers。
 *
 * @param platform - 语言平台最小面（真实内核或结构等同的测试替身）。
 * @param options - 接入的 v1 业务实现。
 * @returns 幂等注销闭包（逆序注销 provider 与 manifest）。
 */
export function registerGradleV2(
  platform: GradleV2Platform,
  options: GradleV2Options = {},
): () => void {
  const manifest = GRADLE_V2_MANIFEST
  const fs = options.fs ?? (() => undefined)
  const subprocess = options.subprocess ?? (() => undefined)
  const home = options.home
  const toolchainRoot =
    options.toolchainRoot ??
    (() => gradleToolchainRootOf(process.env, home?.() ?? process.env.HOME ?? process.env.USERPROFILE ?? '.'))
  const buildTool =
    options.buildTool ??
    createGradleBuildTool({
      fs,
      subprocess,
      ...(options.timeouts === undefined ? {} : { timeouts: options.timeouts }),
    })
  const toolchainSpec =
    options.toolchainSpec ??
    createGradleToolchainSpec({
      fs,
      subprocess,
      toolchainRoot,
      ...(home === undefined ? {} : { home }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
  const runContributor =
    options.runContributor ?? createGradleRunContributions({ fs })

  const toolchain = createGradleToolchainProvider(toolchainSpec, { toolchainRoot })
  const build = createGradleBuildProvider(buildTool, {
    toolchain,
    toolchainKind: toolchainSpec.kind,
  })
  const run = createGradleRunProvider(runContributor)

  const providers: readonly {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
  }[] = [
    { descriptor: gradleProviderDescriptorOf('build'), implementation: build },
    { descriptor: gradleProviderDescriptorOf('toolchain'), implementation: toolchain },
    { descriptor: gradleProviderDescriptorOf('run'), implementation: run },
  ]

  const disposers: (() => void)[] = []
  try {
    disposers.push(platform.registerManifest(manifest))
    for (const provider of providers) {
      disposers.push(
        platform.registerProvider({
          descriptor: provider.descriptor,
          implementation: provider.implementation,
          packId: manifest.id,
          ...(manifest.permissions === undefined ? {} : { permissions: manifest.permissions }),
        }),
      )
    }
  } catch (cause) {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose()
      } catch {
        // 回滚失败不掩盖原始注册错误。
      }
    }
    throw cause
  }

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose()
      } catch {
        // 注销闭包幂等；单个失败不阻断其它清理。
      }
    }
  }
}
