/**
 * TypeScript / JavaScript v2 注册入口（W5）。
 *
 * `registerTypeScriptV2(platform, options)` 注册 manifest（`typescript`）、两个语言
 * （`javascript` / `typescript`）与 language-server / run / node-debugger / test /
 * hierarchy provider；
 * 返回注册结果与幂等 `dispose()`。`platform` 只要求结构化的最小面，不依赖内核包的
 * 运行时 import。
 *
 * debug-adapter（`typescript#node-debugger`）复用 v1 `runtime-node` 的
 * `NodeDebugRuntime`（ADR-0036）：`options.debugRuntime` 可注入与 v1 相同的实例（生产
 * 入口可传入；缺省新建一个，不启动进程）或测试假 runtime。v1 调试注册保持原样。
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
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
import { TypeScriptLanguageServiceHost } from '../language-service/definition.js'
import type { LanguageServiceSettingsPort } from '../language-service/ports.js'
import type { TypeScriptRunDeps } from '../run.js'
import { TYPESCRIPT_V2_MANIFEST, typescriptProviderDescriptor } from './manifest.js'
import type { NodeDebugRuntime } from '@zhangzhian/dsh-ide-runtime-node'
import { createTypeScriptLanguageServerProvider } from './language-server.js'
import { createTypeScriptRunProvider, defaultTypeScriptRunDeps } from './run.js'
import { createTypeScriptDebugAdapterProvider } from './debug-adapter.js'
import { createTypeScriptTestProvider } from './test-provider.js'
import {
  createTypeScriptHierarchyProvider,
  defaultTypeScriptApiLoader,
  type TypeScriptApi,
} from './hierarchy.js'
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
  /**
   * 可选：按 canonical provider id（第二参 root 为工作区根）读根感知的设置值。
   * 旧宿主 / 最小测试替身可以没有；没有时宿主与 provider 回退内置默认。
   */
  settingsOf?(
    providerId: ProviderId,
    root?: string,
  ): { readonly value: Readonly<Record<string, unknown>> } | undefined
  /**
   * 可选：按 canonical provider id 取按 manifest 权限裁剪后的宿主端口。
   * 旧宿主 / 最小测试替身可以没有；没有时 test provider 按「未授权」处理
   * （发现 / 运行返回可读 permission-denied，而不是自行 spawn / 读盘）。
   */
  portsFor?(providerId: ProviderId): ProviderPorts
}

/** v2 注册选项（测试可注入内存 fs / 假子进程；生产入口传宿主依赖）。 */
export interface RegisterTypeScriptV2Options {
  /** 语言服务宿主；省略时新建一个默认宿主（Node fs / 设置懒取）。 */
  readonly host?: TypeScriptLanguageServiceHost
  /** 语言服务设置端口 getter（仅在没有传入 `host` 时用于新建默认宿主；测试用）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 运行依赖；省略时用默认 Node fs / 平台 / 主目录（无子进程与设置端口）。 */
  readonly runDeps?: TypeScriptRunDeps
  /**
   * Node 调试运行时事实（与 v1 调试适配器共享同一实例最一致）；省略时新建一个
   * 默认 runtime（不启动任何进程）。
   */
  readonly debugRuntime?: NodeDebugRuntime
  /**
   * pack 根目录（manifest settingsSchema 相对路径的解析基准）。默认由
   * `import.meta.url` 推到包根（发布后 `lib/v2/register.js` → `<pkg>/`）；单测 /
   * 临时编译目录可用它显式指定。
   */
  readonly manifestRoot?: string | undefined
}

/** `registerTypeScriptV2` 的返回：manifest、语言、provider 与幂等清理。 */
export interface TypeScriptV2Registration {
  readonly manifest: DshPackManifest
  readonly languages: readonly LanguageDescriptor[]
  readonly providers: readonly ProviderImplementation[]
  dispose(): void
}

/**
 * 在 v2 平台上注册 TypeScript/JavaScript（manifest + 两个语言 + 五个 provider）。
 *
 * @param platform - 最小平台面（`LanguagePlatform` 可直接传入）。
 * @param options - 可注入的语言服务宿主 / 运行依赖。
 * @returns 注册结果 + 幂等 `dispose`（按注册逆序撤销）。
 * @throws manifest 非法、provider 与 manifest 不一致或平台注册冲突时抛可读错误；
 *   抛错前已回滚本次注册的全部条目。
 */
export function registerTypeScriptV2(
  platform: LanguagePlatformLike,
  options: RegisterTypeScriptV2Options = {},
): TypeScriptV2Registration {
  const manifest = TYPESCRIPT_V2_MANIFEST
  const validation = validateManifest(manifest)
  if (!validation.ok) {
    const issues = validation.issues
      .map((issue) => `${issue.path === '' ? '<root>' : issue.path}: ${issue.message}`)
      .join('; ')
    throw new Error(`typescript v2 manifest is invalid: ${issues}`)
  }
  const languages = (manifest.languages ?? []).map(languageDescriptorOf)
  const manifestRoot = options.manifestRoot ?? fileURLToPath(new URL('../..', import.meta.url))
  const loadedSchemas = loadManifestSettingsSchemasSync(manifest, manifestRoot)
  const languageServerProviderId = typescriptProviderDescriptor('language-server').id
  const settingsPort =
    options.settings ?? (() => createLanguageServiceSettingsPort(platform, languageServerProviderId))
  const host = options.host ?? new TypeScriptLanguageServiceHost({ settings: settingsPort })
  const testProviderId = typescriptProviderDescriptor('test').id
  const testPorts = (): ProviderPorts =>
    typeof platform.portsFor === 'function' ? platform.portsFor(testProviderId) : {}
  const testSettings = (): Readonly<Record<string, unknown>> => {
    if (typeof platform.settingsOf !== 'function') return {}
    return platform.settingsOf(testProviderId)?.value ?? {}
  }
  const hierarchyProviderId = typescriptProviderDescriptor('hierarchy').id
  const hierarchyPorts = (): ProviderPorts =>
    typeof platform.portsFor === 'function' ? platform.portsFor(hierarchyProviderId) : {}
  const hasCreateProgram = (value: unknown): value is TypeScriptApi =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly createProgram?: unknown }).createProgram === 'function'
  /*
   * 层级 provider 的 TypeScript compiler API：优先用语言服务已经解析的 SDK 运行时
   * 产物（项目自带 `node_modules/typescript` 优先 → 托管 SDK，inspect 是纯探测），
   * 再回退到宿主模块解析到的 `typescript`。不联网、不写 lockfile。
   */
  const loadTypeScript = async (root: string): Promise<TypeScriptApi | undefined> => {
    try {
      const runtime = (host.definition().artifacts ?? []).find((artifact) => artifact.role === 'runtime')
      if (runtime !== undefined) {
        const fact = await runtime.inspect({ root, env: {} })
        if (fact.available && typeof fact.path === 'string' && fact.path.endsWith('/tsserver.js')) {
          const compilerPath = fact.path.replace(/tsserver\.js$/u, 'typescript.js')
          const loaded: unknown = await import(pathToFileURL(compilerPath).href)
          const holder = loaded as { readonly default?: unknown }
          if (hasCreateProgram(holder.default)) return holder.default
          if (hasCreateProgram(loaded)) return loaded
        }
      }
    } catch {
      // SDK 路径不可用 / 不是可载入的 TypeScript：回退到宿主模块解析。
    }
    return await defaultTypeScriptApiLoader()
  }
  const providers: readonly ProviderImplementation[] = [
    createTypeScriptLanguageServerProvider(host.definition(), {
      settings: (root) => readProviderSettings(platform, languageServerProviderId, root),
    }),
    createTypeScriptRunProvider(options.runDeps ?? defaultTypeScriptRunDeps()),
    createTypeScriptDebugAdapterProvider(options.debugRuntime),
    createTypeScriptTestProvider({ ports: testPorts, settings: testSettings }),
    createTypeScriptHierarchyProvider({ ports: hierarchyPorts, loadTypeScript }),
  ]
  for (const provider of providers) {
    const problem = providerMatchesManifest(manifest, provider)
    if (problem !== undefined) {
      throw new Error(`typescript v2 provider does not match its manifest: ${problem}`)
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
