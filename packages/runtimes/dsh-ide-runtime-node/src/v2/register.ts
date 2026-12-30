/**
 * runtime-node v2 注册入口（W5）。
 *
 * `registerRuntimeNodeV2(platform, options)` 注册 manifest（`node`）、run provider
 * 与 toolchain provider；返回注册结果与幂等 `dispose()`。`platform` 只要求结构化的
 * 最小面，不依赖内核包的运行时 import（语言/运行时包只依赖 shared 契约）。
 *
 * 不注册 debug-adapter：v1 Node 调试适配器是 `createBackend`（同进程 CDP 后端），
 * v2 已冻结的 `DebugAdapterProvider` 只有外部 DAP 的 `resolveAdapter`，没有同进程后端
 * 钩子。v1 调试注册保持原样，待契约补齐后再迁。
 */
import type {
  DshPackManifest,
  LanguageDescriptor,
  Permission,
  ProviderDescriptor,
  ProviderImplementation,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  providerMatchesManifest,
  validateManifest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { NodeRunDeps } from '../run.js'
import type { NodeToolchainDeps } from '../toolchain.js'
import { NODE_V2_MANIFEST } from './manifest.js'
import { createNodeRunProvider } from './run.js'
import { createNodeToolchainProvider } from './toolchain.js'

/** v2 内核的最小结构面（`LanguagePlatform` 结构上满足）。 */
export interface LanguagePlatformLike {
  registerManifest(manifest: DshPackManifest): () => void
  registerProvider(registration: {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
    readonly packId?: string
    readonly permissions?: readonly Permission[]
  }): () => void
}

/** v2 注册选项（测试可注入内存 fs / 窄子进程；生产入口传宿主依赖）。 */
export interface RegisterRuntimeNodeV2Options {
  /** 工具链依赖（fs 与 `node --version` 探测）；省略时无 fs、无版本探测。 */
  readonly toolchain?: NodeToolchainDeps
  /** 与 v1 运行贡献共享的调试运行时事实（debug 启动时记住 runtime）。 */
  readonly debug?: NodeRunDeps['debug']
}

/** `registerRuntimeNodeV2` 的返回：manifest、空语言列表、provider 与幂等清理。 */
export interface RuntimeNodeV2Registration {
  readonly manifest: DshPackManifest
  readonly languages: readonly LanguageDescriptor[]
  readonly providers: readonly ProviderImplementation[]
  dispose(): void
}

/**
 * 在 v2 平台上注册 Node 运行时（manifest + run + toolchain）。
 *
 * @param platform - 最小平台面（`LanguagePlatform` 可直接传入）。
 * @param options - 可注入的工具链/调试依赖。
 * @returns 注册结果 + 幂等 `dispose`（按注册逆序撤销）。
 * @throws manifest 非法、provider 与 manifest 不一致或平台注册冲突时抛可读错误；
 *   抛错前已回滚本次注册的全部条目。
 */
export function registerRuntimeNodeV2(
  platform: LanguagePlatformLike,
  options: RegisterRuntimeNodeV2Options = {},
): RuntimeNodeV2Registration {
  const manifest = NODE_V2_MANIFEST
  const validation = validateManifest(manifest)
  if (!validation.ok) {
    const issues = validation.issues
      .map((issue) => `${issue.path === '' ? '<root>' : issue.path}: ${issue.message}`)
      .join('; ')
    throw new Error(`node v2 manifest is invalid: ${issues}`)
  }
  const providers: readonly ProviderImplementation[] = [
    createNodeRunProvider(options.debug === undefined ? {} : { debug: options.debug }),
    createNodeToolchainProvider(options.toolchain ?? { fs: () => undefined }),
  ]
  for (const provider of providers) {
    const problem = providerMatchesManifest(manifest, provider)
    if (problem !== undefined) {
      throw new Error(`node v2 provider does not match its manifest: ${problem}`)
    }
  }
  const disposers: (() => void)[] = []
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const disposer of disposers.reverse()) {
      try {
        disposer()
      } catch {
        // 清理尽力而为：单个 disposer 失败不阻止其余注销，也不掩盖原始注册错误。
      }
    }
    disposers.length = 0
  }
  try {
    disposers.push(platform.registerManifest(manifest))
    for (const provider of providers) {
      disposers.push(
        platform.registerProvider({
          descriptor: provider,
          implementation: provider,
          packId: manifest.id,
          permissions: manifest.permissions ?? [],
        }),
      )
    }
  } catch (error) {
    dispose()
    throw error
  }
  return { manifest, languages: [], providers, dispose }
}
