/**
 * Vue SFC v2 注册入口（W5）。
 *
 * `registerVueV2(platform, options)` 注册 manifest（`vue`）、语言 `vue` 与
 * language-server / hierarchy（native-semantic 层级回退）/ test（Vitest）/ run /
 * vue-debugger（浏览器 CDP 后端）provider；
 * 返回注册结果与幂等 `dispose()`。`platform` 只要求结构化的最小面，不依赖内核包的运行时 import。
 *
 * debug-adapter（`vue#vue-debugger`）复用包内 `createVueDebugAdapter`
 * （ADR-0036）；`options.debugDeps` 可注入测试用假连接 / 假浏览器，不启动真实 Chrome。
 */
import { fileURLToPath } from 'node:url'
import type {
  DshPackManifest,
  LanguageDescriptor,
  Permission,
  ProviderDescriptor,
  ProviderImplementation,
  ProviderId,
  ProviderPorts,
  SettingsSchema,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  languageDescriptorOf,
  providerMatchesManifest,
  validateManifest,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  loadManifestSettingsSchemasSync,
  type ManifestSettingsSchemaIssue,
} from '@zhangzhian/dsh-ide-languages'
import { VueLanguageServiceHost } from '../language-service/definition.js'
import type { LanguageServiceSettingsPort } from '../language-service/ports.js'
import type { VueDebugAdapterDeps } from '../debug/browser.js'
import { VUE_V2_MANIFEST, vueProviderDescriptor } from './manifest.js'
import { createVueDebugAdapterProvider } from './debug-adapter.js'
import { createVueLanguageServerProvider } from './language-server.js'
import { createVueHierarchyProvider } from './hierarchy.js'
import { createVueRunProvider } from './run.js'
import { createVueTestProvider } from './test-provider.js'
import { createLanguageServiceSettingsPort, readProviderSettings } from './settings-adapter.js'

/** v2 内核的最小结构面（`LanguagePlatform` 结构上满足）。 */
export interface LanguagePlatformLike {
  /**
   * 可选第二参：manifest 声明的 settingsSchema 文件内容（W4 加载链路）。旧宿主 /
   * 最小替身只接收第一个参数也兼容（JS 忽略多余实参）；此时 manifest schema 不生效。
   */
  registerManifest(
    manifest: DshPackManifest,
    options?: {
      readonly schemas?: ReadonlyMap<string, SettingsSchema>
      readonly schemaIssues?: readonly ManifestSettingsSchemaIssue[]
    },
  ): () => void
  registerLanguage(descriptor: LanguageDescriptor, options?: { readonly packId?: string }): () => void
  registerProvider(registration: {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
    readonly packId?: string
    readonly permissions?: readonly Permission[]
  }): () => void
  /** 可选：按 canonical provider id 取按 manifest 权限裁剪后的宿主端口（test provider 用）。 */
  portsFor?(providerId: ProviderId): ProviderPorts
  /**
   * 可选：按 canonical provider id（第二参 root 为工作区根）读根感知的设置值。
   * 旧宿主 / 最小测试替身可以没有；没有时宿主与 provider 回退内置默认。
   */
  settingsOf?(
    providerId: ProviderId,
    root?: string,
  ): { readonly value: Readonly<Record<string, unknown>> } | undefined
}

/** v2 注册选项（测试可注入内存 fs 的语言服务宿主）。 */
export interface RegisterVueV2Options {
  /** 语言服务宿主；省略时新建一个默认宿主（Node fs / 设置懒取）。 */
  readonly host?: VueLanguageServiceHost
  /** 语言服务设置端口 getter（仅在没有传入 `host` 时用于新建默认宿主；测试用）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** v1 浏览器调试适配器依赖（连接 / 找 Chrome 等）；省略时用生产默认实现。 */
  readonly debugDeps?: VueDebugAdapterDeps
  /**
   * pack 根目录（manifest settingsSchema 相对路径的解析基准）。默认由
   * `import.meta.url` 推到包根（发布后 `lib/v2/register.js` → `<pkg>/`）；单测 /
   * 临时编译目录可用它显式指定。
   */
  readonly manifestRoot?: string | undefined
  /**
   * manifest 覆盖（**测试 / 嵌入用**，生产恒用 `VUE_V2_MANIFEST`）。
   * 主要用于验证「manifest 权限裁剪 / manifest 非法时注册函数给出可读错误且不留半套
   * 注册」；合法 override 必须与静态 manifest 的 provider 声明一致，否则对账校验会拒绝。
   */
  readonly manifest?: DshPackManifest | undefined
}

/** `registerVueV2` 的返回：manifest、语言、provider 与幂等清理。 */
export interface VueV2Registration {
  readonly manifest: DshPackManifest
  readonly languages: readonly LanguageDescriptor[]
  readonly providers: readonly ProviderImplementation[]
  dispose(): void
}

/**
 * 在 v2 平台上注册 Vue SFC（manifest + 语言 + 两个 provider）。
 *
 * @param platform - 最小平台面（`LanguagePlatform` 可直接传入）。
 * @param options - 可注入的语言服务宿主。
 * @returns 注册结果 + 幂等 `dispose`（按注册逆序撤销）。
 * @throws manifest 非法、provider 与 manifest 不一致或平台注册冲突时抛可读错误；
 *   抛错前已回滚本次注册的全部条目。
 */
export function registerVueV2(
  platform: LanguagePlatformLike,
  options: RegisterVueV2Options = {},
): VueV2Registration {
  const manifest = options.manifest ?? VUE_V2_MANIFEST
  const validation = validateManifest(manifest)
  if (!validation.ok) {
    const issues = validation.issues
      .map((issue) => `${issue.path === '' ? '<root>' : issue.path}: ${issue.message}`)
      .join('; ')
    throw new Error(`vue v2 manifest is invalid: ${issues}`)
  }
  const languages = (manifest.languages ?? []).map(languageDescriptorOf)
  const manifestRoot = options.manifestRoot ?? fileURLToPath(new URL('../..', import.meta.url))
  const loadedSchemas = loadManifestSettingsSchemasSync(manifest, manifestRoot)
  const languageServerProviderId = vueProviderDescriptor('language-server').id
  const settingsPort =
    options.settings ?? (() => createLanguageServiceSettingsPort(platform, languageServerProviderId))
  const host = options.host ?? new VueLanguageServiceHost({ settings: settingsPort })
  // 测试 provider（vue#test）：Vitest 经宿主 ExecutionPort 运行；端口 / 设置每次
  // 调用懒取（注册完成后 `platform.portsFor(vue#test)` 已按 manifest 权限裁剪）。
  const testProvider: ProviderImplementation = createVueTestProvider({
    packId: manifest.id,
    ports: () =>
      typeof platform.portsFor === 'function' ? platform.portsFor(testProvider.id) : {},
    settings: () => {
      if (typeof platform.settingsOf !== 'function') return {}
      return platform.settingsOf(testProvider.id)?.value ?? {}
    },
  })
  // 层级回退（vue#hierarchy，native-semantic）：Volar 2.2.12 不声明调用/类型层级
  // 能力时处理 6 个层级 FeatureId；只经 ports.workspace 读取工作区源码。
  const hierarchyProvider: ProviderImplementation = createVueHierarchyProvider({
    packId: manifest.id,
    ports: () =>
      typeof platform.portsFor === 'function' ? platform.portsFor(hierarchyProvider.id) : {},
  })
  const providers: readonly ProviderImplementation[] = [
    createVueLanguageServerProvider(host.definition(), {
      settings: (root) => readProviderSettings(platform, languageServerProviderId, root),
    }),
    hierarchyProvider,
    testProvider,
    createVueRunProvider(),
    createVueDebugAdapterProvider(options.debugDeps),
  ]
  for (const provider of providers) {
    const problem = providerMatchesManifest(manifest, provider)
    if (problem !== undefined) {
      throw new Error(`vue v2 provider does not match its manifest: ${problem}`)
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
    disposers.push(
      platform.registerManifest(manifest, {
        schemas: loadedSchemas.schemas,
        schemaIssues: loadedSchemas.issues,
      }),
    )
    for (const language of languages) {
      disposers.push(platform.registerLanguage(language, { packId: manifest.id }))
    }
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
  return { manifest, languages, providers, dispose }
}
