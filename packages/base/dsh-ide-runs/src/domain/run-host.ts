/**
 * runs 的**运行领域查找面**（纯类，不依赖 v1 语言注册表）。
 *
 * 数据源分三层：
 * - v2 `RunProvider.templates()`（经 RoleGateway 发现，异步快照进本对象）；
 * - `devtoolsRunDomain` 领域注册表（执行策略模式 / 兜底 / dev loop 等 v2 暂缺元数据）；
 * - `devtoolsRunAnchors`（gutter 锚点 provider）。
 *
 * 语言身份 / 调试适配器只读 v2 `LanguagePlatform` 的结构化公开方法，不 import
 * languages 运行时。纯函数测试可以传自己的假 platform。
 */
import type {
  DevLoopRegistration,
  LaunchViaRegistration,
  RunTypeRegistration,
} from './contracts.js'
import type {
  AnchorMaterializeInput,
  AnchorMaterializeResult,
} from './contracts.js'
import type {
  DebugAdapterProvider,
  DebugAdapterSelection,
  ProviderDescriptor,
  RunTemplate,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { RunAnchorRegistration, RunAnchorRegistry } from '@zhangzhian/dsh-ide-shared/run-anchor'
import type { RunDomainRegistry } from './run-domain.js'

/** v2 `LanguagePlatform` 的最小结构化面（不 import languages 包）。 */
export interface PlatformProviderView {
  readonly descriptor: ProviderDescriptor
  readonly implementation: unknown
  readonly packId?: string
}

export interface LanguagePlatformView {
  languageOf(file: string, firstLine?: string): string | undefined
  language?(languageId: string): { readonly id?: string } | undefined
  providers(): readonly PlatformProviderView[]
  provider?(providerId: string): PlatformProviderView | undefined
  providerStatus?(providerId: string):
    | { readonly state: string; readonly healthy: boolean; readonly effectiveCapabilities: readonly string[] }
    | undefined
  selectDebugAdapter(languageId: string, targetKind: string, explicitAdapter?: string): DebugAdapterSelection
}

/** 经 RoleGateway 发现的一条 v2 运行模板。 */
export interface DiscoveredRunTemplate {
  readonly template: RunTemplate
  readonly providerId: string
  readonly packId?: string
  readonly languages?: readonly string[]
}

/** 行内动作的能力（沿用既有契约的命名）。 */
export interface RunTypeQuery {
  readonly kind: string
  readonly via: string
}

export type RunTypeResolution =
  | { readonly ok: true; readonly runType: RunTypeRegistration }
  | { readonly ok: false; readonly reason: string }

export interface RunDomainHostOptions {
  readonly domain: RunDomainRegistry
  readonly anchors: RunAnchorRegistry
  readonly platform?: () => LanguagePlatformView | undefined
  readonly templates?: readonly DiscoveredRunTemplate[]
}

/** 一条调试适配器候选（从 v2 provider 描述符 / 实现推导）。 */
export interface DebugAdapterCandidateView {
  readonly id: string
  readonly targetKinds: readonly string[]
  readonly languages: readonly string[]
}

/** 把 v2 `RunTemplate` + 领域元数据投影成既有 `RunTypeRegistration`。 */
function runTypeOf(template: RunTemplate, domain: RunTypeRegistration | undefined): RunTypeRegistration {
  const id = template.id
  const via = template.via ?? domain?.via ?? 'command'
  const recordKind =
    domain?.recordKind ??
    (id === 'spring-boot' || id === 'java-application'
      ? 'java'
      : id === 'maven-goal'
        ? 'maven'
        : id === 'gradle-goal'
          ? 'gradle'
          : id === 'typescript'
            ? 'node'
            : id === 'python'
              ? 'python'
              : id === 'vue-dev'
                ? 'node'
                : template.toolchainKind === 'jdk'
                  ? 'java'
                  : template.toolchainKind === 'node'
                    ? 'node'
                    : template.toolchainKind === 'python'
                      ? 'python'
                      : 'custom')
  return {
    id,
    label: template.label,
    via,
    ...(template.toolchainKind === undefined
      ? domain?.toolchainKind === undefined
        ? {}
        : { toolchainKind: domain.toolchainKind }
      : { toolchainKind: template.toolchainKind }),
    ...(template.configSchema === undefined
      ? domain?.configEditor === undefined
        ? {}
        : { configEditor: domain.configEditor }
      : { configEditor: template.configSchema as unknown as NonNullable<RunTypeRegistration['configEditor']> }),
    ...(domain?.recordKind === undefined ? { recordKind } : { recordKind: domain.recordKind }),
    ...(domain?.fallback === undefined ? {} : { fallback: domain.fallback }),
    ...(domain?.argvAtLaunch === undefined && template.argvAtLaunch === undefined
      ? {}
      : { argvAtLaunch: template.argvAtLaunch ?? domain?.argvAtLaunch }),
    ...(domain?.debuggable === undefined && template.debuggable === undefined
      ? {}
      : { debuggable: template.debuggable ?? domain?.debuggable }),
    ...(domain?.debugTarget === undefined && template.debugTarget === undefined
      ? {}
      : { debugTarget: template.debugTarget ?? domain?.debugTarget } as Partial<RunTypeRegistration>),
    ...(domain?.augmentArguments === undefined ? {} : { augmentArguments: domain.augmentArguments }),
    ...(domain?.resolveArgv === undefined ? {} : { resolveArgv: domain.resolveArgv }),
  } as RunTypeRegistration
}

/**
 * runs 领域查找面。
 *
 * `withTemplates(templates)` 生成一份包含 v2 模板快照的新视图（原对象不变）。
 */
export class RunDomainHost {
  readonly domain: RunDomainRegistry
  readonly anchors: RunAnchorRegistry
  templates: readonly DiscoveredRunTemplate[]
  private readonly platformOf: () => LanguagePlatformView | undefined
  private readonly providerOf: (providerId: string) => PlatformProviderView | undefined
  private readonly mergedRunTypes: Map<string, RunTypeRegistration>
  private readonly providerByRunType: Map<string, string>

  constructor(options: RunDomainHostOptions) {
    this.domain = options.domain
    this.anchors = options.anchors
    this.templates = options.templates ?? []
    this.platformOf = options.platform ?? (() => undefined)
    this.providerOf = (providerId) => this.platformOf()?.provider?.(providerId)
    this.mergedRunTypes = new Map()
    this.providerByRunType = new Map()
    const byId = new Map<string, DiscoveredRunTemplate>()
    for (const discovered of this.templates) byId.set(discovered.template.id, discovered)
    for (const domainType of this.domain.listRunTypes()) {
      const discovered = byId.get(domainType.id)
      this.mergedRunTypes.set(
        domainType.id,
        discovered === undefined ? domainType : runTypeOf(discovered.template, domainType),
      )
      if (discovered !== undefined) this.providerByRunType.set(domainType.id, discovered.providerId)
      byId.delete(domainType.id)
    }
    for (const discovered of this.templates) {
      const template = discovered.template
      if (this.mergedRunTypes.has(template.id)) continue
      this.mergedRunTypes.set(template.id, runTypeOf(template, this.domain.runType(template.id)))
      this.providerByRunType.set(template.id, discovered.providerId)
    }
  }

  /** 带上 v2 模板快照的新视图。 */
  withTemplates(templates: readonly DiscoveredRunTemplate[]): RunDomainHost {
    return new RunDomainHost({
      domain: this.domain,
      anchors: this.anchors,
      platform: this.platformOf,
      templates,
    })
  }

  /** 刷新 v2 模板快照（同一实例内重建合并表；服务层在动作前调用）。 */
  setTemplates(templates: readonly DiscoveredRunTemplate[]): void {
    const next = this.withTemplates(templates)
    this.templates = next.templates
    this.mergedRunTypes.clear()
    for (const [id, entry] of next.mergedRunTypes) this.mergedRunTypes.set(id, entry)
    this.providerByRunType.clear()
    for (const [id, providerId] of next.providerByRunType) this.providerByRunType.set(id, providerId)
  }

  /** 某个 v2 运行模板来自哪个 provider（用于 resolveArgv / prepare）。 */
  providerForRunType(runTypeId: string): string | undefined {
    return this.providerByRunType.get(runTypeId)
  }

  /** @param id - 运行类型 id。 @returns 合并后的登记。 */
  runType(id: string): RunTypeRegistration | undefined {
    return this.mergedRunTypes.get(id) ?? this.domain.runType(id)
  }

  /** @returns 全部运行类型（领域顺序 + v2 独有条目）。 */
  listRunTypes(): readonly RunTypeRegistration[] {
    return [...this.mergedRunTypes.values()].sort((left, right) => left.id.localeCompare(right.id))
  }

  /** @param id - 执行策略 id。 @returns 登记（缺失时合成一个 spawn 降级）。 */
  via(id: string): LaunchViaRegistration | undefined {
    const registered = this.domain.via(id)
    if (registered !== undefined) return registered
    // v2 模板只声明 via id，不声明模式；没有领域登记时按 spawn 处理（不猜 dev）。
    if ([...this.mergedRunTypes.values()].some((runType) => runType.via === id)) {
      return { id, label: id, mode: 'spawn' }
    }
    return undefined
  }

  /** @returns 全部执行策略（领域登记 + 模板引用的合成策略）。 */
  listVias(): readonly LaunchViaRegistration[] {
    const vias = new Map<string, LaunchViaRegistration>()
    for (const via of this.domain.listVias()) vias.set(via.id, via)
    for (const runType of this.mergedRunTypes.values()) {
      if (vias.has(runType.via)) continue
      vias.set(runType.via, { id: runType.via, label: runType.via, mode: 'spawn' })
    }
    return [...vias.values()].sort((left, right) => left.id.localeCompare(right.id))
  }

  /** @param via - 执行策略 id。 @returns spawn / dev。 */
  viaMode(via: string): 'spawn' | 'dev' | undefined {
    return this.via(via)?.mode
  }

  /** @param runTypeId - 运行类型 id。 @returns 实例分类。 */
  recordKind(runTypeId: string): string {
    return this.runType(runTypeId)?.recordKind ?? 'custom'
  }

  /** @param runTypeId - 运行类型 id。 @returns dev loop。 */
  devLoopForRunType(runTypeId: string): DevLoopRegistration | undefined {
    return this.domain.devLoopForRunType(runTypeId)
  }

  /** @param id - dev loop id。 @returns dev loop。 */
  devLoop(id: string): DevLoopRegistration | undefined {
    return this.domain.devLoop(id)
  }

  /** @param runTypeId - 运行类型 id。 @returns 兜底声明。 */
  runTypeFallback(runTypeId: string): RunTypeRegistration['fallback'] | undefined {
    return this.runType(runTypeId)?.fallback
  }

  /** @param runTypeId - 运行类型 id。 @returns 参数合并钩子。 */
  augmentArguments(runTypeId: string): RunTypeRegistration['augmentArguments'] | undefined {
    return this.runType(runTypeId)?.augmentArguments
  }

  /** @param query - kind + via。 @returns 解析结果。 */
  resolveRunType(query: RunTypeQuery): RunTypeResolution {
    const runType = this.runType(query.kind)
    if (runType === undefined) {
      return {
        ok: false,
        reason: `unknown run configuration type "${query.kind}" — no installed language plugin registers it`,
      }
    }
    const via = this.via(query.via)
    if (via === undefined) {
      return {
        ok: false,
        reason: `unknown launch strategy "${query.via}" — no installed language plugin registers it`,
      }
    }
    return { ok: true, runType }
  }

  /** @param file - 工作区相对路径。 @returns 锚点 provider。 */
  anchorFor(file: string, want: string): RunAnchorRegistration | undefined {
    return this.anchors.anchorFor(file, want)
  }

  /** @returns 全部锚点 provider（注册顺序）。 */
  listAnchorProviders(): readonly RunAnchorRegistration[] {
    return this.anchors.listAnchorProviders()
  }

  /** @param file - 工作区相对路径。 @returns 第一个认领它的 provider。 */
  anchorProviderForFile(file: string): RunAnchorRegistration | undefined {
    return this.listAnchorProviders().find((anchor) => anchor.matches(file))
  }

  /** @param file - 工作区相对路径。 @returns 是否有人负责锚点。 */
  hasAnchorProvider(file: string): boolean {
    return this.listAnchorProviders().some((anchor) => anchor.matches(file))
  }

  /** 调锚点 provider 材质化。 */
  async materialize(
    anchor: RunAnchorRegistration,
    input: AnchorMaterializeInput,
  ): Promise<AnchorMaterializeResult> {
    return anchor.materialize(input)
  }

  /** @param file - 工作区相对路径。 @returns 语言 id（v2 平台）。 */
  languageOf(file: string): string | undefined {
    return this.platformOf()?.languageOf(file)
  }


  /** @param runTypeId - 运行类型 id。 @returns 来自 v2 provider 语言范围（或 packId 对应的已登记语言）的归属语言。 */
  languageForRunType(runTypeId: string): string | undefined {
    const providerId = this.providerByRunType.get(runTypeId)
    if (providerId === undefined) return undefined
    const provider = this.providerOf(providerId)
    const scoped = provider?.descriptor.languages?.[0]
    if (scoped !== undefined) return scoped
    // Java / Node 等 workspace 范围的 run provider 不在 manifest 声明 languages：
    // packId 与语言 id 同名时可由平台语言注册表确认（java → java）。
    const packId = provider?.packId ?? providerId.split('#')[0]
    if (packId !== undefined && packId !== '' && this.platformOf()?.language?.(packId) !== undefined) {
      return packId
    }
    return undefined
  }

  /** 全部 v2 调试适配器候选（用于浏览器目标的唯一语言推断）。 */
  debugAdapters(): readonly DebugAdapterCandidateView[] {
    const platform = this.platformOf()
    if (platform === undefined) return []
    const out: DebugAdapterCandidateView[] = []
    for (const entry of platform.providers()) {
      if (entry.descriptor.role !== 'debug-adapter') continue
      const impl = entry.implementation as Partial<DebugAdapterProvider> | undefined
      const targetKinds = Array.isArray(impl?.targetKinds)
        ? impl.targetKinds
        : ((entry.descriptor as { readonly targetKinds?: readonly string[] }).targetKinds ?? [])
      out.push({
        id: entry.descriptor.id,
        targetKinds: [...targetKinds],
        languages: [...(entry.descriptor.languages ?? [])],
      })
    }
    return out
  }

  /** 选中一个调试适配器（委托 v2 平台）。 */
  selectDebugAdapter(
    languageId: string,
    targetKind: string,
    explicitAdapter?: string,
  ): DebugAdapterSelection {
    const platform = this.platformOf()
    if (platform === undefined) return { kind: 'none' }
    return platform.selectDebugAdapter(languageId, targetKind, explicitAdapter)
  }

  /** 取 v2 provider 视图。 */
  provider(providerId: string): PlatformProviderView | undefined {
    return this.providerOf(providerId)
  }
}
