/**
 * Maven 包的 v2 注册函数（W5）。
 *
 * `registerMavenV2(platform, options)` 注册 manifest 与 build / toolchain / run 三个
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
import { createMavenBuildTool } from '../build/maven/contribution.js'
import { createMavenRunContributions } from '../build/maven/run-contributions.js'
import type { BuildSubprocess } from '../build/maven/subprocess.js'
import { createMavenToolchainSpec } from '../build/maven/toolchain/spec.js'
import { MAVEN_V2_MANIFEST, mavenProviderDescriptorOf } from './manifest.js'
import {
  createMavenBuildProvider,
  createMavenRunProvider,
  createMavenToolchainProvider,
} from './providers.js'

/** 注册函数需要的最小平台面（结构类型；本包不依赖 `dsh-ide-languages` 运行时）。 */
export interface MavenV2Platform {
  registerManifest(manifest: DshPackManifest): () => void
  registerProvider(registration: {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
    readonly packId?: string
    readonly permissions?: readonly Permission[]
  }): () => void
}

/** Maven v2 注册选项（全部可选；缺省用与 v1 入口相同的依赖工厂）。 */
export interface MavenV2Options {
  /** 插件 ctx 的文件系统（取值函数；调用时再取）。 */
  readonly fs?: () => FsLike<unknown> | undefined
  /** 插件 ctx 的子进程能力。 */
  readonly subprocess?: () => BuildSubprocess | undefined
  /** Maven 全局覆盖（`Config.mavenCommand`）。 */
  readonly mavenCommand?: () => string
  /** 覆盖包内构建工具适配器（测试 / 自定义接线）。 */
  readonly buildTool?: BuildToolAdapter
  /** 覆盖 v1 工具链规格。 */
  readonly toolchainSpec?: ToolchainSpec
  /** 覆盖 v1 运行贡献。 */
  readonly runContributor?: RunContributor
  /** 工具链安装落地的产品根目录（默认按 `DSH_DEVTOOLS_TOOLCHAINS` / HOME）。 */
  readonly toolchainRoot?: () => string
  /** v1 工具链规格的 home（缺省份使用 HOME / USERPROFILE）。 */
  readonly home?: () => string
  /** v1 工具链规格的时钟（测试固定）。 */
  readonly now?: () => number
}

/**
 * 注册 Maven 包的 v2 manifest / providers。
 *
 * @param platform - 语言平台最小面（真实内核或结构等同的测试替身）。
 * @param options - 接入的 v1 业务实现。
 * @returns 幂等注销闭包（逆序注销 provider 与 manifest）。
 */
export function registerMavenV2(
  platform: MavenV2Platform,
  options: MavenV2Options = {},
): () => void {
  const manifest = MAVEN_V2_MANIFEST
  const fs = options.fs ?? (() => undefined)
  const subprocess = options.subprocess ?? (() => undefined)
  const mavenCommand = options.mavenCommand
  const buildTool =
    options.buildTool ??
    createMavenBuildTool({
      fs,
      subprocess,
      ...(mavenCommand === undefined ? {} : { mavenCommand }),
    })
  const toolchainSpec =
    options.toolchainSpec ??
    createMavenToolchainSpec({
      fs,
      subprocess,
      command: mavenCommand ?? (() => ''),
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
  const runContributor =
    options.runContributor ?? createMavenRunContributions({ fs })

  const toolchain = createMavenToolchainProvider(toolchainSpec, {
    ...(options.toolchainRoot === undefined ? {} : { toolchainRoot: options.toolchainRoot }),
  })
  const build = createMavenBuildProvider(buildTool, {
    toolchain,
    toolchainKind: toolchainSpec.kind,
  })
  const run = createMavenRunProvider(runContributor)

  const providers: readonly {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
  }[] = [
    { descriptor: mavenProviderDescriptorOf('build'), implementation: build },
    { descriptor: mavenProviderDescriptorOf('toolchain'), implementation: toolchain },
    { descriptor: mavenProviderDescriptorOf('run'), implementation: run },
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
