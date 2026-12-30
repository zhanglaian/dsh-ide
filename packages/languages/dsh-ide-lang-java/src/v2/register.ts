/**
 * Java 包的 v2 注册函数（W5）。
 *
 * `registerJavaV2(platform, options)` 注册 manifest、语言与全部 v2 provider，并返回
 * 幂等的注销闭包；卸载由宿主 `ctx.effect` 回收（v2-only，v1 注册面已删除）。
 */
import { fileURLToPath } from 'node:url'
import type {
  DshPackManifest,
  LanguageDescriptor,
  Permission,
  ProviderDescriptor,
  ProviderId,
  ProviderImplementation,
  ProviderPorts,
  SettingsSchema,
  ToolchainProvider,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { languageDescriptorOf, makeProviderId } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  loadManifestSettingsSchemasSync,
  type ManifestSettingsSchemaIssue,
} from '@zhangzhian/dsh-ide-languages'
import type {
  JavaLanguageServiceAdapter,
  RunContributor,
  RunPreparationInput,
} from '../contracts.js'
import { createJavaRunContributions } from '../capabilities.js'
import {
  JAVA_V2_MANIFEST,
  JAVA_V2_PACK_ID,
  javaProviderDescriptorOf,
} from './manifest.js'
import {
  createJavaDebugAdapterProvider,
  createJavaDebugLocatorProvider,
  createJavaLanguageServerProvider,
  createJavaRunProvider,
  type JavaDebugBackendFactory,
} from './providers.js'
import {
  createJavaTestProvider,
  JAVA_TEST_PROVIDER_LOCAL_ID,
  type JavaTestProviderOptions,
} from './test-provider.js'
import {
  JAVA_LANGUAGE_SERVER_PROVIDER_ID,
  javaExplicitSettingsPatchOf,
  type JavaResolvedSettings,
} from './settings.js'

/**
 * 注册函数需要的最小平台面（结构类型；不 import 内核的 `LanguagePlatform` 类）。
 *
 * manifest 声明的 settingsSchema 由 `@zhangzhian/dsh-ide-languages` 的同步加载器
 * 解析（与 Python 包同一条 W4 链路）。
 */
export interface JavaV2Platform {
  /**
   * 可选第二参：manifest 声明的 settingsSchema 文件加载结果（真实内核的 W4 链路；
   * 旧宿主 / 最小替身忽略多余参数时 manifest schema 不生效，provider 仍可运行）。
   */
  registerManifest(
    manifest: DshPackManifest,
    options?: {
      readonly schemas?: ReadonlyMap<string, SettingsSchema>
      readonly schemaIssues?: readonly ManifestSettingsSchemaIssue[]
    },
  ): () => void
  registerLanguage(
    descriptor: LanguageDescriptor,
    options?: { readonly packId?: string },
  ): () => void
  registerProvider(registration: {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
    readonly packId?: string
    readonly permissions?: readonly Permission[]
  }): () => void
  /**
   * 可选：按工作区根解析 provider 设置（默认 → 全局 → 项目）。第二参 root 为
   * 可选，旧平台只接收一个参数也兼容（JS 忽略多余实参）。
   */
  settingsOf?(providerId: ProviderId, root?: string): JavaResolvedSettings | undefined
  /**
   * 可选：按权限裁剪后的宿主端口（真实内核有；旧宿主 / 最小替身可省略，此时
   * `java#test` 拿不到工作区 / 执行端口并按 `permission-denied` 可读失败）。
   */
  portsFor?(providerId: ProviderId): ProviderPorts
  /**
   * 可选：已注册 provider 的只读视图（真实内核有）。`java#test` 用它复用 Maven /
   * Gradle 包已注册的 v2 toolchain provider 的命令定位；没有时回退到自己的
   * 设置 → wrapper → 裸命令链。
   */
  providers?(): readonly {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
  }[]
}

/** Java v2 注册选项。 */
export interface JavaV2Options {
  /** 本包语言服务定义（`JavaLanguageServiceHost.definition()`；本地 v2 形状）。 */
  readonly service?: JavaLanguageServiceAdapter
  /** 覆盖运行贡献（测试 / 自定义接线）；缺省用本地 `createJavaRunContributions()`。 */
  readonly runContributions?: RunContributor
  /**
   * 静态的 v1 构建调用面兜底（见 `JavaRunProviderOptions`）；正常 v2 路径由宿主经
   * `RunPrepareRequest.build` 每轮注入构建端口，请求自带时优先于本字段。
   */
  readonly prepareBuild?: RunPreparationInput['build']
  /**
   * 同进程 JDI 后端工厂（宿主注入；真实接线由 runs 提供 `devtoolsJvmDebugBackend`，
   * Java 插件入口取到后传入）。缺省时 `java#jdi` 的 `createBackend` 返回 undefined。
   */
  readonly debugBackend?: JavaDebugBackendFactory
  /**
   * pack 根目录（manifest settingsSchema 相对路径的解析基准）。默认由
   * `import.meta.url` 推到包根（`lib/v2/register.js` → `<pkg>/`）；测试 / 临时编译
   * 目录可显式注入。
   */
  readonly manifestRoot?: string | undefined
}

/**
 * 注册 Java 包的 v2 manifest / 语言 / providers。
 *
 * @param platform - 语言平台最小面（真实内核或结构等同的测试替身）。
 * @param options - 接入的 v1 业务实现。
 * @returns 幂等注销闭包（逆序注销全部 provider、语言与 manifest）。
 */
export function registerJavaV2(platform: JavaV2Platform, options: JavaV2Options = {}): () => void {
  const manifest = JAVA_V2_MANIFEST
  const service = options.service
  const runContributor = options.runContributions ?? createJavaRunContributions()
  const manifestRoot = options.manifestRoot ?? fileURLToPath(new URL('../..', import.meta.url))
  const loadedSchemas = loadManifestSettingsSchemasSync(manifest, manifestRoot)
  const settingsOf = (root: string): Readonly<Record<string, unknown>> | undefined => {
    if (typeof platform.settingsOf !== 'function') return undefined
    try {
      return javaExplicitSettingsPatchOf(
        platform.settingsOf(JAVA_LANGUAGE_SERVER_PROVIDER_ID, root),
      )
    } catch {
      return undefined
    }
  }

  const testProviderId = makeProviderId(JAVA_V2_PACK_ID, JAVA_TEST_PROVIDER_LOCAL_ID)
  const resolveJdk: JavaTestProviderOptions['resolveJdk'] =
    service === undefined
      ? undefined
      : async (input) => {
          const artifact = (service.artifacts ?? []).find((entry) => entry.role === 'runtime')
          if (artifact === undefined) return undefined
          try {
            const fact = await artifact.inspect({ root: input.root, env: input.env })
            return fact.available && fact.path !== undefined && fact.path !== '' ? fact.path : undefined
          } catch {
            return undefined
          }
        }
  const platformProviders =
    typeof platform.providers === 'function' ? platform.providers.bind(platform) : undefined
  const resolveToolchain: JavaTestProviderOptions['resolveToolchain'] =
    platformProviders === undefined
      ? undefined
        : async (kind, request, ctx) => {
          for (const entry of platformProviders()) {
            if (entry.descriptor.role !== 'toolchain') continue
            // 只问对应构建工具的 toolchain provider（`maven#toolchain` / `gradle#toolchain`），
            // 不调用无关语言的工具链解析。
            if (entry.descriptor.id !== `${kind}#toolchain`) continue
            const candidate = entry.implementation as ToolchainProvider
            if (typeof candidate.resolve !== 'function') continue
            try {
              const resolved = await candidate.resolve(request, {
                root: ctx.root,
                providerId: entry.descriptor.id,
                signal: ctx.signal,
                log: (level, message) => ctx.log(level, `toolchain "${entry.descriptor.id}": ${message}`),
              })
              if (resolved !== undefined && resolved.kind === kind && resolved.path.trim() !== '') {
                return resolved
              }
            } catch {
              // 某个工具链 provider 解析失败时继续看其它 provider，全部失败再回退。
            }
          }
          return undefined
        }
  const testProvider = createJavaTestProvider({
    ports: () =>
      typeof platform.portsFor === 'function' ? platform.portsFor(testProviderId) : {},
    settings: () => {
      if (typeof platform.settingsOf !== 'function') return {}
      return platform.settingsOf(testProviderId)?.value ?? {}
    },
    ...(resolveJdk === undefined ? {} : { resolveJdk }),
    ...(resolveToolchain === undefined ? {} : { resolveToolchain }),
  })

  const providers: readonly {
    readonly descriptor: ProviderDescriptor
    readonly implementation: ProviderImplementation
  }[] = [
    {
      descriptor: javaProviderDescriptorOf('jdtls'),
      implementation: createJavaLanguageServerProvider(service, { settingsOf }),
    },
    {
      descriptor: javaProviderDescriptorOf('jdi'),
      implementation: createJavaDebugAdapterProvider(
        options.debugBackend === undefined ? {} : { createBackend: options.debugBackend },
      ),
    },
    {
      descriptor: javaProviderDescriptorOf('locator'),
      implementation: createJavaDebugLocatorProvider(),
    },
    {
      descriptor: javaProviderDescriptorOf('run'),
      implementation: createJavaRunProvider(runContributor, {
        ...(options.prepareBuild === undefined ? {} : { prepareBuild: options.prepareBuild }),
      }),
    },
    {
      descriptor: javaProviderDescriptorOf('test'),
      implementation: testProvider,
    },
  ]

  const disposers: (() => void)[] = []
  try {
    disposers.push(
      platform.registerManifest(manifest, {
        schemas: loadedSchemas.schemas,
        schemaIssues: loadedSchemas.issues,
      }),
    )
    const language = manifest.languages?.[0]
    if (language === undefined) throw new Error('the Java v2 manifest declares no language')
    disposers.push(
      platform.registerLanguage(languageDescriptorOf(language), { packId: manifest.id }),
    )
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
