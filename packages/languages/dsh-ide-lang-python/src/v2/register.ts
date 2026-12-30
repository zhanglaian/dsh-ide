/**
 * Python 语言包的 v2 注册接线（W5）。
 *
 * 顺序固定：manifest → language → 11 个 provider（pyright / refactor /
 * type-hierarchy / ruff-format / ruff-lint / test / run / toolchain / debugpy /
 * debug-locator / knowledge）。任一环节失败都会逆序
 * 回滚已经注册的部分，并把原始错误抛回（不静默留下半套注册）。
 *
 * 入口 `src/index.ts` 在可选 `ctx.inject(['devtoolsLanguagePlatform'], ...)` 里调用
 * 本函数；平台缺席时安静跳过。W7 起 v1 注册面已删除：运行锚点走
 * `ctx.devtoolsRunAnchors`，运行模板 / 策略走 `ctx.devtoolsRunDomain`。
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
  WorkspaceReadPort,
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
import type { FsLike } from '@zhangzhian/dsh-ide-shared/fs-util'
import type { PythonDebugRuntime } from '../debugpy.js'
import { createPythonKnowledgeProvider } from '../knowledge.js'
import { PythonLanguageServiceHost } from '../language-service/definition.js'
import type { ProbeFs } from '../language-service/locate.js'
import type { LanguageServiceSettingsPort } from '../language-service/ports.js'
import { runBuildCommand, type BuildSubprocess } from '../subprocess.js'
import { PYTHON_PACK_ID, PYTHON_V2_MANIFEST } from './manifest.js'
import {
  createPythonTypeHierarchyProvider,
  createPythonV2Providers,
  PYTHON_V2_PROVIDER_IDS,
  type PythonToolchainRun,
} from './providers.js'
import {
  DEFAULT_TOOL_SETTINGS_SCHEMA,
  createPythonRuffFormatterProvider,
  createPythonRuffLinterProvider,
} from './tools.js'
import { createPythonTestProvider } from './test-provider.js'
import {
  createPyrightSettingsPort,
  readProviderSettingsValue,
  type ProviderSettingsSnapshotLike,
} from './settings-adapter.js'

/**
 * 本包需要的平台最小结构面。
 *
 * 用结构类型而不是 import `LanguagePlatform` 类：语言包不依赖内核运行时，旧宿主 /
 * 测试替身只要实现这些方法即可。
 */
export interface LanguagePlatformLike {
  /**
   * 可选第二参：manifest 声明的 settingsSchema 文件内容（W4 加载链路）。旧宿主 /
   * 最小替身只接收第一个参数也兼容（JS 忽略多余实参）；此时 manifest schema 不生效，
   * provider 回退到内联 `settingsSchema` 或没有 schema。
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
    readonly settingsSchema?: SettingsSchema
  }): () => void
  /** 可选：旧宿主/最小替身可以没有端口查询；没有时 knowledge 的 workspace 为空。 */
  portsFor?(providerId: ProviderId): ProviderPorts
  /**
   * 可选：旧宿主/最小替身可以没有设置查询；没有时 ruff 的设置 getter 返回 `{}`
   * （等价于全部默认值：enabled=true、command=ruff、15s 超时），pyright 走内置默认。
   *
   * 可选第二参 `root` 是工作区根（W8 根感知设置）：新核心按项目层取对应根的生效值，
   * 旧主机 / 最小替身忽略多余实参也兼容；返回值里的 `layers` 用于推断手动路径来源。
   */
  settingsOf?(providerId: ProviderId, root?: string): ProviderSettingsSnapshotLike
}

/** `registerPythonV2` 的选项。 */
export interface RegisterPythonV2Options {
  /** 插件 fs getter（run 的项目包管理器识别 + v2 toolchain 的解释器存在性判断）。 */
  readonly fs?: (() => FsLike<unknown> | undefined) | undefined
  /** 插件 subprocess getter（v2 toolchain 的版本探测）。 */
  readonly subprocess?: (() => BuildSubprocess | undefined) | undefined
  /** 调试运行时（与运行领域贡献共用同一实例）。 */
  readonly debug?: PythonDebugRuntime | undefined
  /** 语言服务设置端口 getter（仅在没有传入 `host` 时用于新建宿主）。 */
  readonly settings?: (() => LanguageServiceSettingsPort | undefined) | undefined
  /** 宿主注入的工作区只读端口 getter；省略时用 `platform.portsFor('python#knowledge').workspace`。 */
  readonly workspace?: (() => WorkspaceReadPort | undefined) | undefined
  /** 现成的语言服务宿主（省略时按 options 新建；与 v2 pyright provider 共用同一份解析）。 */
  readonly host?: PythonLanguageServiceHost | undefined
  /** pyright 的 fs 探测面 getter（仅在没有传入 `host` 时使用；单测注入）。 */
  readonly probeFs?: (() => ProbeFs | undefined) | undefined
  /** 宿主平台 getter（仅在没有传入 `host` 时使用；单测注入）。 */
  readonly hostPlatform?: (() => string) | undefined
  /** 用户主目录 getter（仅在没有传入 `host` 时使用；单测注入）。 */
  readonly home?: (() => string) | undefined
  /** knowledge 的时钟（单测注入）。 */
  readonly now?: (() => number) | undefined
  /**
   * pack 根目录（manifest settingsSchema 相对路径的解析基准）。默认由
   * `import.meta.url` 推到包根（发布后 `lib/v2/register.js` → `<pkg>/`）；单测 /
   * 临时编译目录可用它显式指定。
   */
  readonly manifestRoot?: string | undefined
  /**
   * manifest 覆盖（**测试 / 嵌入用**，生产恒用 `PYTHON_V2_MANIFEST`）。
   *
   * 主要用于验证「manifest 非法时注册函数给出可读错误且不留半套注册」；合法 override
   * 必须与静态 manifest 的 provider 声明一致，否则对账校验会拒绝。
   */
  readonly manifest?: DshPackManifest | undefined
  readonly [key: string]: unknown
}

/** `registerPythonV2` 的返回。 */
export interface PythonV2Registration {
  readonly manifest: DshPackManifest
  readonly language: LanguageDescriptor
  /** 按 manifest 顺序注册的 provider 实现（同时带 descriptor 字段）。 */
  readonly providers: readonly ProviderImplementation[]
  /** 幂等清理：逆序注销 provider / language / manifest。 */
  dispose(): void
}

/** 校验 manifest 并给出可读错误（不合法时抛）。 */
export function assertPythonV2Manifest(manifest: DshPackManifest): void {
  const validation = validateManifest(manifest)
  if (validation.ok) return
  const issues = validation.issues
    .map((issue) => `${issue.path === '' ? '<root>' : issue.path}: ${issue.message}`)
    .join('; ')
  throw new Error(`Python v2 manifest is invalid: ${issues}`)
}

/** 工具链版本探测形状：复用 `runBuildCommand`（同一超时与平台处理）。 */
function toolchainRunOf(subprocess: () => BuildSubprocess | undefined): PythonToolchainRun {
  return async (argv, options) => {
    const spawner = subprocess()
    if (spawner === undefined) {
      return { code: null, out: '', err: 'subprocess service is not available' }
    }
    const result = await runBuildCommand(spawner, argv, {
      cwd: options.cwd,
      platform: options.platform,
      timeoutMs: 10_000,
    })
    return { code: result.code, out: result.out, err: result.err }
  }
}

interface LazyWorkspacePort {
  readonly port: WorkspaceReadPort
  bind(port: WorkspaceReadPort | undefined): void
}

/**
 * 懒绑定 workspace 端口（与 W6 原实现同形）。
 *
 * knowledge provider 在构造时只拿到一个稳定代理；注册完成后才把
 * `platform.portsFor('python#knowledge').workspace`（按 manifest 的 project.read
 * 权限裁剪）绑进来。没有端口时各方法安静返回空值。代理把每次调用的可选 `root`
 * 原样转发给底层端口（多根工作区按请求根读取）。
 */
function createLazyWorkspacePort(): LazyWorkspacePort {
  let current: WorkspaceReadPort | undefined
  return {
    port: {
      list: (uri, root) => current?.list(uri, root) ?? Promise.resolve([]),
      readFile: (uri, root) => current?.readFile(uri, root) ?? Promise.resolve(undefined),
      exists: (uri, root) => current?.exists(uri, root) ?? Promise.resolve(false),
      search: (query, root) => current?.search(query, root) ?? Promise.resolve([]),
    },
    bind: (port) => {
      current = port
    },
  }
}

/**
 * 把 Python 的 Language Platform v2 贡献注册到平台。
 *
 * @param platform - `devtoolsLanguagePlatform`（或其最小结构替身）。
 * @param options - 运行期依赖（fs / subprocess / debug / host 等）。
 * @returns 注册结果 + 幂等 `dispose`。
 *
 * @throws manifest 非法、manifest 与 provider 不一致、或平台注册冲突时抛可读 Error；
 *   抛错前已回滚本次注册的全部条目。
 */
export function registerPythonV2(
  platform: LanguagePlatformLike,
  options: RegisterPythonV2Options = {},
): PythonV2Registration {
  const manifest = options.manifest ?? PYTHON_V2_MANIFEST
  assertPythonV2Manifest(manifest)
  // W4：manifest 声明的 settingsSchema 在注册期同步加载（≤256 KiB/文件，路径安全
  // 由 helper 校验）。单个 provider 的坏 schema 只记录 issue、不阻止其余注册。
  const manifestRoot = options.manifestRoot ?? fileURLToPath(new URL('../..', import.meta.url))
  const loadedSchemas = loadManifestSettingsSchemasSync(manifest, manifestRoot)
  const manifestLanguage = manifest.languages?.[0]
  if (manifestLanguage === undefined) {
    throw new Error('Python v2 manifest does not declare a language')
  }
  const language = languageDescriptorOf(manifestLanguage)

  // W8：`python#pyright` 的 v2 设置（enabled / binary.path/arguments/env）接线。
  // - 生产默认宿主（未显式传 options.host / options.settings）把平台设置适配成本地
  //   LanguageServiceSettingsPort，让 host 用 binary.path 走现有 locateServer manual；
  // - provider 的 enabled / arguments / env 通过根感知 getter 在每次 resolve 时读取；
  // - 旧 fake platform 没有 settingsOf 时两个 getter 都缺席，回退内置默认（auto / 开启）。
  const hasSettingsOf = typeof platform.settingsOf === 'function'
  const adapterSettingsPort = hasSettingsOf
    ? createPyrightSettingsPort(platform, PYTHON_V2_PROVIDER_IDS.languageServer)
    : undefined
  const resolvedSettingsPort =
    options.settings ?? (adapterSettingsPort === undefined ? undefined : () => adapterSettingsPort)
  const pyrightProviderSettings = hasSettingsOf
    ? (root: string): Readonly<Record<string, unknown>> | undefined =>
        readProviderSettingsValue(platform, PYTHON_V2_PROVIDER_IDS.languageServer, root)
    : undefined

  const host =
    options.host ??
    new PythonLanguageServiceHost({
      ...(resolvedSettingsPort === undefined ? {} : { settings: resolvedSettingsPort }),
      ...(options.probeFs === undefined ? {} : { fs: options.probeFs }),
      ...(options.home === undefined ? {} : { home: options.home }),
      ...(options.hostPlatform === undefined ? {} : { platform: options.hostPlatform }),
    })

  const parts = createPythonV2Providers({
    ...(options.fs === undefined ? {} : { fs: options.fs }),
    ...(options.debug === undefined ? {} : { debug: options.debug }),
    ...(options.subprocess === undefined ? {} : { run: toolchainRunOf(options.subprocess) }),
    ...(pyrightProviderSettings === undefined ? {} : { providerSettings: pyrightProviderSettings }),
    host,
  })

  const lazyWorkspace = createLazyWorkspacePort()
  const knowledge = createPythonKnowledgeProvider({
    packId: PYTHON_PACK_ID,
    workspace: lazyWorkspace.port,
    ...(options.now === undefined ? {} : { now: options.now }),
  })

  // W4 外部工具：端口与设置都懒取（每次请求时按当前平台状态求值），注册完成后
  // `platform.portsFor('python#ruff-*')` 已按 manifest 权限裁剪（project.read /
  // process.exec），`settingsOf` 返回 schema 默认值 + 用户/项目覆盖。
  const ruffPortsOf = (providerId: ProviderId) => (): ProviderPorts =>
    typeof platform.portsFor === 'function' ? platform.portsFor(providerId) : {}
  const ruffSettingsOf = (providerId: ProviderId) => (): Readonly<Record<string, unknown>> =>
    typeof platform.settingsOf === 'function' ? platform.settingsOf(providerId).value : {}
  const ruffFormatter = createPythonRuffFormatterProvider({
    ports: ruffPortsOf(PYTHON_V2_PROVIDER_IDS.ruffFormatter),
    settings: ruffSettingsOf(PYTHON_V2_PROVIDER_IDS.ruffFormatter),
  })
  const ruffLinter = createPythonRuffLinterProvider({
    ports: ruffPortsOf(PYTHON_V2_PROVIDER_IDS.ruffLinter),
    settings: ruffSettingsOf(PYTHON_V2_PROVIDER_IDS.ruffLinter),
  })
  // W4 测试 provider：pytest 经 ExecutionPort 执行。端口 / 设置同样懒取：每次
  // discover/run 时才向平台查 `portsFor(id)`（按 manifest 的 process.exec /
  // project.read 权限裁剪）与 `settingsOf(id).value`。
  const testProvider = createPythonTestProvider({
    packId: manifest.id,
    ports: () =>
      typeof platform.portsFor === 'function' ? platform.portsFor(testProvider.id) : {},
    settings: () =>
      typeof platform.settingsOf === 'function' ? platform.settingsOf(testProvider.id).value : {},
  })
  // 类型层次：只读工作区端口按请求懒取（测试可通过 options.workspace 注入）。
  const typeHierarchy = createPythonTypeHierarchyProvider({
    workspace: () => {
      const injected = options.workspace?.()
      if (injected !== undefined) return injected
      if (typeof platform.portsFor !== 'function') return undefined
      return platform.portsFor(PYTHON_V2_PROVIDER_IDS.typeHierarchy).workspace
    },
  })

  const providers: readonly ProviderImplementation[] = [
    parts.pyright,
    parts.refactor,
    typeHierarchy,
    ruffFormatter,
    ruffLinter,
    testProvider,
    parts.run,
    parts.toolchain,
    parts.debugpy,
    parts.debugLocator,
    knowledge,
  ]

  // 先做 provider ↔ manifest 对账（静态 manifest 派生 descriptor，正常恒等；这里
  // 兜住未来改动与 manifest override 的不一致）。
  for (const provider of providers) {
    const problem = providerMatchesManifest(manifest, provider)
    if (problem !== undefined) {
      throw new Error(`Python v2 provider does not match its manifest: ${problem}`)
    }
  }

  const disposers: (() => void)[] = []
  // 设置 Schema：ruff 工具仍随注册内联传入；test 与 pyright provider 只声明在 manifest
  // （`settings/test.schema.json` / `settings/pyright.schema.json`），由
  // registerManifest 的 schemas 回退生效——证明真实 provider 的 manifest 相对路径加载
  // 链路。其余 provider 暂无设置。
  const settingsSchemaOf = (provider: ProviderImplementation): SettingsSchema | undefined => {
    if (
      provider.id === PYTHON_V2_PROVIDER_IDS.ruffFormatter ||
      provider.id === PYTHON_V2_PROVIDER_IDS.ruffLinter
    ) {
      return DEFAULT_TOOL_SETTINGS_SCHEMA
    }
    return undefined
  }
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
    disposers.push(platform.registerLanguage(language, { packId: manifest.id }))
    for (const provider of providers) {
      const settingsSchema = settingsSchemaOf(provider)
      disposers.push(
        platform.registerProvider({
          descriptor: provider,
          implementation: provider,
          packId: manifest.id,
          permissions: manifest.permissions ?? [],
          ...(settingsSchema === undefined ? {} : { settingsSchema }),
        }),
      )
    }
    // 注册完成后再按 manifest 权限裁剪端口绑定（W6 的 lazyWorkspace 行为）。
    const workspacePort =
      options.workspace?.() ??
      (typeof platform.portsFor === 'function'
        ? platform.portsFor(PYTHON_V2_PROVIDER_IDS.knowledge).workspace
        : undefined)
    lazyWorkspace.bind(workspacePort)
  } catch (error) {
    dispose()
    throw error
  }

  return { manifest, language, providers, dispose }
}
