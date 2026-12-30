/**
 * Language Platform v2 —— 宿主内核（W1）。
 *
 * 语言 / provider / manifest 注册表、设置、权限端口、Feature Resolver 与 Feature
 * Gateway、健康/状态/日志和空闲回收。校验与解析全部委托 `@zhangzhian/dsh-ide-shared/
 * language-v2` 的纯函数；本文件只维护运行时状态与生命周期。
 */
import type {
  CodeAction,
  CodeActionRequest,
  DebugAdapterProvider,
  DebugAdapterSelection,
  DebugTargetKind,
  DshPackManifest,
  FeatureCandidate,
  FeatureId,
  FeatureRef,
  FeatureRequest,
  FeatureResolutionPreferences,
  FeatureResponse,
  FeatureStrategy,
  FormatRequest,
  FormatterProvider,
  LanguageDescriptor,
  LanguageId,
  LanguageServerProvider,
  LintRequest,
  LinterProvider,
  ManifestReconciliation,
  NativeSemanticProvider,
  Permission,
  ProviderCallContext,
  ProviderDescriptor,
  ProviderDiagnostic,
  ProviderFailure,
  ProviderId,
  ProviderImplementation,
  ProviderPorts,
  ProviderRuntimeState,
  Range,
  ResolvedProviderSettings,
  RoleCandidate,
  RoleProviderDescriptor,
  RoleProviderRole,
  RoleResolutionPreferences,
  SettingsSchema,
  SettingsSchemaIssue,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  ProviderError,
  dedupeFeatureResponse,
  failureOf,
  featureDefinition,
  featureRefProblem,
  isFeatureProviderDescriptor,
  isRoleProviderDescriptor,
  languageDescriptorProblem,
  makeProviderId,
  parseProviderId,
  portsForPermissions,
  providerDescriptorProblem,
  reconcileHostManifest,
  resolveFeatureCandidates,
  resolveFeatureProviders as resolveSharedFeatureProviders,
  resolveProviderSettings,
  resolveRoleCandidates,
  selectDebugAdapter as selectSharedDebugAdapter,
  validateFeatureRequest,
  validateFeatureResponse,
  validateManifest,
  validateSettingsSchema,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { loadManifestSettingsSchemas } from './manifest-schemas.js'
import type { ManifestSettingsSchemaIssue } from './manifest-schemas.js'

export type { LanguageDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'

/**
 * 随 Feature 请求携带的当前文档内容（overlay）。
 *
 * 只用于以文档为目标的请求（request 里带 `uri` 的 feature）；`workspaceSymbols`
 * 这类没有文档 uri 的请求不接受。`uri` 必须与 `request.uri` 完全一致。
 */
export interface LanguageFeatureDocument {
  readonly uri: string
  readonly text: string
  readonly version?: number
}

/** 单次 Feature overlay 文本的 UTF-8 字节上限（与 HTTP 文档上限同值）。 */
export const MAX_FEATURE_DOCUMENT_BYTES = 2 * 1024 * 1024

/**
 * 校验客户端给的 overlay 文档（边界数据，不信任）。
 *
 * @param document - 未校验的 document 字段；省略 / undefined 视为没有 overlay。
 * @param request - Feature 请求 DTO（用于核对 request.uri）。
 * @returns 可读问题；合法返回 undefined。
 */
export function validateFeatureDocument(document: unknown, request: unknown): string | undefined {
  if (document === undefined) return undefined
  if (!isPlainRecord(document)) return 'document must be an object with string uri and text'
  const { uri, text, version } = document
  if (typeof uri !== 'string' || uri.trim() === '') return 'document.uri must be a non-empty string'
  if (typeof text !== 'string') return 'document.text must be a string'
  if (version !== undefined) {
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
      return 'document.version must be a non-negative integer'
    }
  }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_FEATURE_DOCUMENT_BYTES) {
    return `document.text is ${String(bytes)} bytes, exceeding the ${String(MAX_FEATURE_DOCUMENT_BYTES)} byte limit`
  }
  const requestUri = isPlainRecord(request) ? request.uri : undefined
  if (typeof requestUri !== 'string') {
    return 'document is only accepted for feature requests that target a document uri'
  }
  if (uri !== requestUri) {
    return `document.uri "${uri}" does not match request.uri "${requestUri}"`
  }
  return undefined
}

/** 语言服务网关处理器（LSP 会话引擎由宿主注入；内核只做校验与分派）。 */
export interface LanguageServerGatewayHandler {
  request<K extends FeatureId>(
    provider: LanguageServerProvider,
    feature: K,
    version: number,
    request: FeatureRequest<K>,
    ctx: ProviderCallContext,
    document?: LanguageFeatureDocument,
  ): Promise<FeatureResponse<K>>
  /** 该 provider 在该根是否被用户主动停止（停止不参与解析，直到显式启动）。 */
  isProviderSuspended?(providerId: ProviderId, root: string): boolean
}

/** 内核构造选项。 */
export interface LanguagePlatformOptions {
  readonly ports?: ProviderPorts
  readonly now?: () => number
  readonly languageServerHandler?: LanguageServerGatewayHandler
}

/** 注册一个 provider 所需的全部运行时材料。 */
export interface ProviderRegistration {
  readonly descriptor: ProviderDescriptor
  readonly implementation: ProviderImplementation
  readonly packId?: string
  readonly permissions?: readonly Permission[]
  readonly settingsSchema?: SettingsSchema
  readonly hooks?: {
    readonly activate?: () => Promise<void> | void
    readonly deactivate?: () => Promise<void> | void
  }
}

/**
 * `registerManifest` 的可选附加材料（W4 manifest settingsSchema 加载链路）。
 *
 * 加载文件是异步的：调用方先 `loadManifestSettingsSchemas(manifest, packRoot)` /
 * `loadManifestSettingsSchemasSync`，再把结果交给这里（或直接用
 * `registerManifestFromDirectory`）。
 */
export interface RegisterManifestOptions {
  /**
   * 已加载并校验通过的 manifest settingsSchema，key 是 canonical `ProviderId`
   * （`<pack id>#<local id>`）。provider 的 `registration.settingsSchema` 未给时，
   * `settingsSchemaOf` / `settingsOf` 自动回退到这里。
   */
  readonly schemas?: ReadonlyMap<string, SettingsSchema>
  /** 加载期非致命 issue（缺文件 / 坏 JSON / 非法 schema 等）；`manifestSchemaIssuesOf` 可查。 */
  readonly schemaIssues?: readonly ManifestSettingsSchemaIssue[]
}

/** `registerManifestFromDirectory` 的返回。 */
export interface ManifestDirectoryRegistration {
  /** 幂等注销 manifest（连带清掉已加载的 settings schemas / issues）。 */
  readonly dispose: () => void
  /** 加载成功的 schema（canonical ProviderId → SettingsSchema）。 */
  readonly schemas: ReadonlyMap<ProviderId, SettingsSchema>
  /** 加载期 issue（非致命；对应 provider 不注册 schema，其余照常）。 */
  readonly issues: readonly ManifestSettingsSchemaIssue[]
}

/** 已注册 provider 的公开视图。 */
export interface RegisteredProvider {
  readonly descriptor: ProviderDescriptor
  readonly implementation: ProviderImplementation
  readonly packId: string
  readonly permissions: readonly Permission[]
}

/** provider 的运行时状态快照。 */
export interface ProviderStatus {
  readonly providerId: ProviderId
  readonly state: 'registered' | 'ready' | 'failed' | 'disabled' | 'stopped'
  readonly healthy: boolean
  readonly lastError?: ProviderFailure
  readonly logTail: readonly string[]
  readonly effectiveFeatures: readonly FeatureRef[]
  readonly effectiveCapabilities: readonly string[]
  readonly requestCount: number
  readonly lastRequestAt?: number
}

/** 健康 / 有效能力报告（manifest ∩ 运行时收窄）。 */
export interface ProviderHealthReport {
  readonly healthy: boolean
  readonly effectiveFeatures?: readonly FeatureRef[]
  readonly effectiveCapabilities?: readonly string[]
  readonly failure?: ProviderFailure
}

/** 一次 Feature Gateway 请求。 */
export interface FeatureGatewayRequest<K extends FeatureId = FeatureId> {
  readonly root: string
  readonly feature: K
  readonly version?: number
  readonly languageId: LanguageId
  readonly request: FeatureRequest<K>
  /** 编辑器当前文档文本（未保存的 overlay）；只交给 language-server 网关处理器。 */
  readonly document?: LanguageFeatureDocument
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/** Feature Gateway 结果。 */
export type FeatureResult<K extends FeatureId = FeatureId> =
  | {
      readonly ok: true
      readonly feature: K
      readonly strategy: FeatureStrategy
      readonly providers: readonly ProviderId[]
      readonly value: FeatureResponse<K>
      readonly byProvider?: readonly { readonly providerId: ProviderId; readonly value: unknown }[]
    }
  | { readonly ok: false; readonly feature: K; readonly failure: ProviderFailure }

interface LanguageEntry {
  readonly descriptor: LanguageDescriptor
  readonly packId: string | undefined
}

interface ProviderEntry {
  readonly descriptor: ProviderDescriptor
  readonly implementation: ProviderImplementation
  readonly packId: string
  readonly permissions: readonly Permission[]
  readonly hooks: ProviderRegistration['hooks']
  readonly settingsSchema: SettingsSchema | undefined
  readonly log: string[]
  enabled: boolean
  healthy: boolean
  state: ProviderStatus['state']
  lastError: ProviderFailure | undefined
  effectiveFeatures: readonly FeatureRef[]
  effectiveCapabilities: readonly string[]
  requestCount: number
  lastRequestAt: number | undefined
  activation: Promise<void> | undefined
  activated: boolean
}

interface SettingsLayers {
  global: Record<string, unknown>
  /**
   * 最近一次写入的 project 层（带 root 或不带 root 都算）。
   *
   * 仅用于旧调用方 / 旧测试的 `settingsOf(providerId)`（不带 root）兼容：
   * 保持「项目层是最近一次 seed/set 的那份」这一旧行为。按 root 的隔离读取
   * 必须走 `settingsOf(providerId, root)`，不要依赖这个兼容值。
   */
  project: Record<string, unknown>
  /**
   * 仅由**不带 root** 的 project 写入设置的兼容默认层（旧嵌入方 / 旧测试）。
   *
   * 带 root 写入的 project 层只进 `projects`，不会写到这里；因此各 root 的
   * project 覆盖不会经由这里串用。`settingsOf(providerId, root)` 在某 root
   * 没有自己的 project 覆盖时回退到这一层（保持未注册 root 的旧默认语义；
   * 生产路径的写入都带 root，这一层通常是空对象）。
   */
  legacyProject: Record<string, unknown>
  /** 工作区根 → 该根自己的 project 覆盖（空对象 = 明确清除，不保留条目）。 */
  projects: Map<string, Record<string, unknown>>
}

type AbortOutcome = 'timeout' | 'cancelled'

type AbortRaceResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly outcome: AbortOutcome }

const LOG_TAIL_LIMIT = 40

/** 宿主语言平台内核（`ctx.devtoolsLanguagePlatform`）。 */
export class LanguagePlatform {
  private readonly languageEntries = new Map<LanguageId, LanguageEntry>()
  private readonly providerEntries = new Map<ProviderId, ProviderEntry>()
  private readonly manifests = new Map<string, DshPackManifest>()
  private readonly manifestSettingsSchemas = new Map<string, ReadonlyMap<ProviderId, SettingsSchema>>()
  private readonly manifestSchemaIssues = new Map<string, readonly ManifestSettingsSchemaIssue[]>()
  private readonly settingsSchemas = new Map<ProviderId, SettingsSchema>()
  private readonly settingsLayers = new Map<ProviderId, SettingsLayers>()
  private readonly userOrder = new Map<LanguageId, readonly ProviderId[]>()
  private readonly optInEnabled = new Set<ProviderId>()
  private readonly defaultAdapters = new Map<string, ProviderId>()
  private readonly ports: ProviderPorts
  private readonly now: () => number
  private languageServerHandler: LanguageServerGatewayHandler | undefined

  constructor(options: LanguagePlatformOptions = {}) {
    this.ports = options.ports ?? {}
    this.now = options.now ?? Date.now
    this.languageServerHandler = options.languageServerHandler
  }

  /** 设置 / 清空语言服务网关处理器（宿主注入）。 */
  setLanguageServerHandler(handler: LanguageServerGatewayHandler | undefined): void {
    this.languageServerHandler = handler
  }

  // ───────────────────────────── 语言 ─────────────────────────────

  /**
   * 注册语言描述符。
   *
   * @returns 幂等的注销闭包（只删自己那一份注册）。
   * @throws 描述符非法、语言 id 重复、扩展名或文件名被其它语言占用时抛。
   */
  registerLanguage(descriptor: LanguageDescriptor, options?: { readonly packId?: string }): () => void {
    const problem = languageDescriptorProblem(descriptor)
    if (problem !== undefined) throw new Error(problem)
    if (this.languageEntries.has(descriptor.id)) throw new Error(`language "${descriptor.id}" is already registered`)
    for (const extension of descriptor.fileMatch.extensions) {
      for (const entry of this.languageEntries.values()) {
        if (entry.descriptor.fileMatch.extensions.includes(extension)) {
          throw new Error(`extension "${extension}" is already claimed by language "${entry.descriptor.id}"`)
        }
      }
    }
    for (const fileName of descriptor.fileMatch.fileNames ?? []) {
      for (const entry of this.languageEntries.values()) {
        if ((entry.descriptor.fileMatch.fileNames ?? []).includes(fileName)) {
          throw new Error(`file name "${fileName}" is already claimed by language "${entry.descriptor.id}"`)
        }
      }
    }
    const entry: LanguageEntry = { descriptor, packId: options?.packId }
    this.languageEntries.set(descriptor.id, entry)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.languageEntries.get(descriptor.id) === entry) this.languageEntries.delete(descriptor.id)
    }
  }

  /** 按 id 取语言描述符。 */
  language(languageId: LanguageId): LanguageDescriptor | undefined {
    return this.languageEntries.get(languageId)?.descriptor
  }

  /** 按注册顺序返回全部语言描述符。 */
  languages(): readonly LanguageDescriptor[] {
    return [...this.languageEntries.values()].map((entry) => entry.descriptor)
  }

  /**
   * 文件 → 语言：先精确文件名（兼容 `/` 与 `\`），再小写扩展名，最后首行正则；
   * 每类内按注册顺序返回首个命中。非法首行正则视为不匹配。
   */
  languageOf(file: string, firstLine?: string): LanguageId | undefined {
    const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
    const base = slash === -1 ? file : file.slice(slash + 1)
    for (const entry of this.languageEntries.values()) {
      if ((entry.descriptor.fileMatch.fileNames ?? []).includes(base)) return entry.descriptor.id
    }
    const dot = base.lastIndexOf('.')
    if (dot > 0) {
      const extension = base.slice(dot).toLowerCase()
      for (const entry of this.languageEntries.values()) {
        if (entry.descriptor.fileMatch.extensions.includes(extension)) return entry.descriptor.id
      }
    }
    if (firstLine !== undefined) {
      for (const entry of this.languageEntries.values()) {
        const pattern = entry.descriptor.fileMatch.firstLine
        if (pattern === undefined) continue
        let matched = false
        try {
          matched = new RegExp(pattern).test(firstLine)
        } catch {
          matched = false
        }
        if (matched) return entry.descriptor.id
      }
    }
    return undefined
  }

  // ──────────────────────────── provider ────────────────────────────

  /**
   * 注册 provider。校验先于落表：失败时注册表保持不变。
   *
   * @returns 幂等的注销闭包（只删自己那一份注册）。
   */
  registerProvider(registration: ProviderRegistration): () => void {
    const descriptor = registration.descriptor
    const problem = providerDescriptorProblem(descriptor)
    if (problem !== undefined) throw new Error(problem)
    if (this.providerEntries.has(descriptor.id)) throw new Error(`provider "${descriptor.id}" is already registered`)
    this.validateProviderRegistration(descriptor, registration.implementation)
    const parsed = parseProviderId(descriptor.id)
    if (parsed === undefined) throw new Error(`provider id "${descriptor.id}" is not a canonical "<pack>#<id>" id`)
    const packId = registration.packId ?? parsed.packId
    const manifest = this.manifests.get(packId)
    const permissions =
      registration.permissions !== undefined
        ? [...registration.permissions]
        : [...(manifest?.permissions ?? [])]
    const settingsSchema = registration.settingsSchema
    if (settingsSchema !== undefined) {
      const issues = validateSettingsSchema(settingsSchema)
      if (issues.length > 0) {
        throw new Error(`provider "${descriptor.id}" settings schema is invalid: ${formatSettingsIssues(issues)}`)
      }
    }
    let effectiveFeatures: readonly FeatureRef[] = []
    let effectiveCapabilities: readonly string[] = []
    if (isFeatureProviderDescriptor(descriptor)) {
      effectiveFeatures = descriptor.features.map((ref) => ({ id: ref.id, version: ref.version }))
    } else {
      effectiveCapabilities = [...descriptor.capabilities]
    }
    const entry: ProviderEntry = {
      descriptor,
      implementation: registration.implementation,
      packId,
      permissions,
      hooks: registration.hooks,
      settingsSchema,
      log: [],
      enabled: true,
      healthy: true,
      state: 'registered',
      lastError: undefined,
      effectiveFeatures,
      effectiveCapabilities,
      requestCount: 0,
      lastRequestAt: undefined,
      activation: undefined,
      activated: false,
    }
    this.providerEntries.set(descriptor.id, entry)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.providerEntries.get(descriptor.id) === entry) this.providerEntries.delete(descriptor.id)
    }
  }

  /** 按 canonical id 取 provider 视图。 */
  provider(providerId: ProviderId): RegisteredProvider | undefined {
    const entry = this.providerEntries.get(providerId)
    return entry === undefined ? undefined : providerView(entry)
  }

  /** 按注册顺序返回全部 provider 视图。 */
  providers(): readonly RegisteredProvider[] {
    return [...this.providerEntries.values()].map((entry) => providerView(entry))
  }

  /** 启用 / 禁用 provider：禁用后不参与解析；重新启用恢复 registered/healthy。 */
  setProviderEnabled(providerId: ProviderId, enabled: boolean): void {
    const entry = this.providerEntries.get(providerId)
    if (entry === undefined) throw new Error(`provider "${providerId}" is not registered`)
    if (!enabled) {
      entry.enabled = false
      entry.healthy = false
      entry.state = 'disabled'
      return
    }
    if (!entry.enabled || entry.state === 'disabled') {
      entry.enabled = true
      entry.healthy = true
      entry.state = 'registered'
    }
  }

  /** 设置某语言的用户 provider 顺序（显式列出的排前面）。 */
  setUserOrder(languageId: LanguageId, order: readonly ProviderId[]): void {
    this.userOrder.set(languageId, [...order])
  }

  /** 显式启用 / 停用 optIn provider。 */
  setOptInEnabled(providerId: ProviderId, enabled: boolean): void {
    if (enabled) this.optInEnabled.add(providerId)
    else this.optInEnabled.delete(providerId)
  }

  /** 设置某 (语言, 目标类型) 的默认调试适配器。 */
  setDefaultDebugAdapter(languageId: LanguageId, targetKind: DebugTargetKind, providerId: ProviderId): void {
    this.defaultAdapters.set(defaultAdapterKey(languageId, targetKind), providerId)
  }

  // ───────────────────────────── 解析 ─────────────────────────────

  /** 解析某 feature 策略后的 provider 列表（primary 1 个 / aggregate 全部）。 */
  resolveFeatureProviders(
    featureId: FeatureId,
    version: number,
    languageId: LanguageId,
    root?: string,
  ): readonly ProviderId[] {
    const definition = featureDefinition(featureId, version)
    if (definition === undefined) return []
    return this.selectedFeatureEntries(featureId, version, languageId, definition.strategy, root).map(
      (entry) => entry.descriptor.id,
    )
  }

  /** 解析某角色排序后的全部 provider（可选语言 / 能力 / 调试目标过滤）。 */
  resolveRoleProviders(
    role: RoleProviderRole,
    options?: {
      readonly languageId?: LanguageId
      readonly capability?: string
      readonly targetKind?: DebugTargetKind
    },
  ): readonly ProviderId[] {
    const candidates: RoleCandidate[] = []
    for (const entry of this.providerEntries.values()) {
      if (!isRoleProviderDescriptor(entry.descriptor)) continue
      if (entry.descriptor.role !== role) continue
      candidates.push({ descriptor: roleDescriptorView(entry), state: runtimeState(entry) })
    }
    const order = options?.languageId === undefined ? undefined : this.userOrder.get(options.languageId)
    const preferences: RoleResolutionPreferences = {
      role,
      ...(options?.languageId === undefined ? {} : { languageId: options.languageId }),
      ...(options?.capability === undefined ? {} : { capability: options.capability }),
      ...(options?.targetKind === undefined ? {} : { targetKind: options.targetKind }),
      ...(order === undefined ? {} : { userOrder: order }),
      enabledOptIn: [...this.optInEnabled],
      disabled: this.disabledProviderIds(),
    }
    return resolveRoleCandidates(candidates, preferences).map((candidate) => candidate.descriptor.id)
  }

  /** 选择调试适配器（委托 shared；`selected.provider` 保留）。 */
  selectDebugAdapter(
    languageId: LanguageId,
    targetKind: DebugTargetKind,
    explicitAdapter?: ProviderId,
  ): DebugAdapterSelection {
    const providers: DebugAdapterProvider[] = []
    for (const entry of this.providerEntries.values()) {
      if (!isRoleProviderDescriptor(entry.descriptor)) continue
      if (entry.descriptor.role !== 'debug-adapter') continue
      const targetKinds = targetKindsOf(entry.descriptor, entry.implementation) ?? []
      const view = {
        ...(entry.implementation as DebugAdapterProvider),
        ...entry.descriptor,
        targetKinds,
      } as unknown as DebugAdapterProvider
      providers.push(view)
    }
    const order = this.userOrder.get(languageId)
    const defaultAdapter = this.defaultAdapters.get(defaultAdapterKey(languageId, targetKind))
    return selectSharedDebugAdapter(providers, {
      languageId,
      targetKind,
      ...(explicitAdapter === undefined ? {} : { explicitAdapter }),
      ...(defaultAdapter === undefined ? {} : { defaultAdapter }),
      ...(order === undefined ? {} : { userOrder: order }),
      enabledOptIn: [...this.optInEnabled],
      disabled: this.unavailableProviderIds(),
    })
  }

  // ───────────────────────── Feature Gateway ─────────────────────────

  /**
   * 执行一次 Feature 请求。
   *
   * 顺序：目录/请求校验 → 解析候选 → 逐个按需激活并调用（primary 取首个，aggregate
   * 依次执行全部候选）→ 响应校验、来源盖章与聚合去重。任一候选失败立即返回该
   * provider 的 failure，不静默换源。
   */
  async requestFeature<K extends FeatureId>(input: FeatureGatewayRequest<K>): Promise<FeatureResult<K>> {
    const feature = input.feature
    const version = input.version ?? 1
    const failed = (failure: ProviderFailure): FeatureResult<K> => ({ ok: false, feature, failure })
    const definition = featureDefinition(feature, version)
    if (definition === undefined) {
      return failed({
        domain: 'feature',
        code: 'invalid-request',
        message: `feature "${String(feature)}" version ${String(version)} is not in the feature catalog`,
      })
    }
    const problem = validateFeatureRequest(feature, version, input.request)
    if (problem !== undefined) return failed({ domain: 'feature', code: 'invalid-request', message: problem })
    const documentProblem = validateFeatureDocument(input.document, input.request)
    if (documentProblem !== undefined) {
      return failed({ domain: 'feature', code: 'invalid-request', message: documentProblem })
    }
    const selected = this.selectedFeatureEntries(
      feature,
      version,
      input.languageId,
      definition.strategy,
      input.root,
    )
    if (selected.length === 0) {
      return failed({
        domain: 'feature',
        code: 'unsupported',
        message: `no provider is available for feature "${String(feature)}" (language "${input.languageId}")`,
      })
    }
    if (definition.strategy === 'primary') {
      const entry = selected[0]
      if (entry === undefined) {
        return failed({
          domain: 'feature',
          code: 'unsupported',
          message: `no provider is available for feature "${String(feature)}" (language "${input.languageId}")`,
        })
      }
      const result = await this.attemptFeature(entry, input, version)
      if (!result.ok) return failed(result.failure)
      return {
        ok: true,
        feature,
        strategy: definition.strategy,
        providers: [entry.descriptor.id],
        value: result.value,
      }
    }
    const successes: { readonly providerId: ProviderId; readonly value: FeatureResponse<K> }[] = []
    for (const entry of selected) {
      const result = await this.attemptFeature(entry, input, version)
      if (!result.ok) return failed(result.failure)
      successes.push({ providerId: entry.descriptor.id, value: result.value })
    }
    const combined: unknown[] = []
    for (const success of successes) {
      const value: unknown = success.value
      if (Array.isArray(value)) combined.push(...value)
      else combined.push(value)
    }
    const merged = dedupeFeatureResponse(feature, version, combined as unknown as FeatureResponse<K>)
    return {
      ok: true,
      feature,
      strategy: definition.strategy,
      providers: successes.map((success) => success.providerId),
      value: merged as unknown as FeatureResponse<K>,
      byProvider: successes.map((success) => ({ providerId: success.providerId, value: success.value })),
    }
  }

  // ───────────────────── 健康 / 状态 / 日志 / 回收 ─────────────────────

  /** 上报 provider 健康与有效能力（取声明 ∩ 上报；未给时保持当前）。 */
  reportProviderHealth(providerId: ProviderId, report: ProviderHealthReport): void {
    const entry = this.providerEntries.get(providerId)
    if (entry === undefined) return
    entry.healthy = report.healthy
    if (report.effectiveFeatures !== undefined && isFeatureProviderDescriptor(entry.descriptor)) {
      const declared = entry.descriptor.features
      const seen = new Set<string>()
      const next: FeatureRef[] = []
      for (const ref of report.effectiveFeatures) {
        const key = `${ref.id}@${String(ref.version)}`
        if (seen.has(key)) continue
        if (!declared.some((item) => item.id === ref.id && item.version === ref.version)) continue
        seen.add(key)
        next.push({ id: ref.id, version: ref.version })
      }
      entry.effectiveFeatures = next
    }
    if (report.effectiveCapabilities !== undefined && isRoleProviderDescriptor(entry.descriptor)) {
      const declared = entry.descriptor.capabilities
      const seen = new Set<string>()
      const next: string[] = []
      for (const capability of report.effectiveCapabilities) {
        if (seen.has(capability)) continue
        if (!declared.includes(capability)) continue
        seen.add(capability)
        next.push(capability)
      }
      entry.effectiveCapabilities = next
    }
    if (!report.healthy) {
      entry.state = 'failed'
      if (report.failure !== undefined) {
        entry.lastError = failureOf(report.failure, {
          domain: 'lifecycle',
          code: 'provider-failed',
          providerId,
        })
      }
      return
    }
    entry.lastError = undefined
    if (entry.state === 'failed') entry.state = entry.activated ? 'ready' : 'registered'
  }

  /** provider 状态快照（含 logTail 与有效能力拷贝）；未知 id 返回 undefined。 */
  providerStatus(providerId: ProviderId): ProviderStatus | undefined {
    const entry = this.providerEntries.get(providerId)
    if (entry === undefined) return undefined
    const lastError = entry.lastError
    return {
      providerId: entry.descriptor.id,
      state: entry.state,
      healthy: entry.healthy,
      ...(lastError === undefined ? {} : { lastError: { ...lastError } }),
      logTail: [...entry.log],
      effectiveFeatures: entry.effectiveFeatures.map((ref) => ({ id: ref.id, version: ref.version })),
      effectiveCapabilities: [...entry.effectiveCapabilities],
      requestCount: entry.requestCount,
      ...(entry.lastRequestAt === undefined ? {} : { lastRequestAt: entry.lastRequestAt }),
    }
  }

  /** 最近若干行 provider 日志（默认全部，最多保留 40 行）；未知 id 返回 []。 */
  logTailOf(providerId: ProviderId, maxLines?: number): readonly string[] {
    const entry = this.providerEntries.get(providerId)
    if (entry === undefined) return []
    if (maxLines === undefined) return [...entry.log]
    if (!(maxLines > 0)) return []
    return entry.log.slice(-Math.floor(maxLines))
  }

  /**
   * 回收到期空闲 provider：state='ready'、声明了 `activation.idleTimeoutMs`、
   * 有 lastRequestAt 且 `now - lastRequestAt >= idleTimeoutMs` 时调用 deactivate。
   *
   * deactivate 失败不抛，只记 lastError 并标 failed；无论成败都算作被回收。
   */
  async reclaimIdle(now?: number): Promise<readonly ProviderId[]> {
    const at = now ?? this.now()
    const reclaimed: ProviderId[] = []
    for (const entry of [...this.providerEntries.values()]) {
      if (entry.state !== 'ready') continue
      const idleTimeoutMs = entry.descriptor.activation?.idleTimeoutMs
      if (idleTimeoutMs === undefined) continue
      if (entry.lastRequestAt === undefined) continue
      if (at - entry.lastRequestAt < idleTimeoutMs) continue
      try {
        await entry.hooks?.deactivate?.()
        entry.state = 'stopped'
      } catch (error) {
        entry.lastError = failureOf(error, {
          domain: 'lifecycle',
          code: 'provider-failed',
          providerId: entry.descriptor.id,
        })
        entry.healthy = false
        entry.state = 'failed'
      }
      reclaimed.push(entry.descriptor.id)
    }
    return reclaimed
  }

  // ───────────────────────────── 设置 ─────────────────────────────

  /** 注册（覆盖）provider 的设置 schema；校验失败抛含 issues 的 Error。 */
  registerSettingsSchema(providerId: ProviderId, schema: SettingsSchema): void {
    const issues = validateSettingsSchema(schema)
    if (issues.length > 0) {
      throw new Error(`settings schema for "${providerId}" is invalid: ${formatSettingsIssues(issues)}`)
    }
    this.settingsSchemas.set(providerId, schema)
  }

  /**
   * 读取 provider 的设置 Schema（`registerProvider` 携带的 `settingsSchema` 或
   * `registerSettingsSchema` 后注册的，后者优先；也支持先注册 Schema 再注册 provider）。
   * 两者都没有时回退到 manifest 加载的 `settingsSchema` 文件（provider 的 packId
   * 对应 `registerManifest(manifest, { schemas })` 的内容）。
   * 未知 provider / 未声明 Schema 返回 undefined。返回注册时的原对象（不可变约定）。
   */
  settingsSchemaOf(providerId: ProviderId): SettingsSchema | undefined {
    return this.settingsSchemaFor(providerId)
  }

  /**
   * 写入某一层设置值（global / project）；未知 provider 抛 Error。
   *
   * project 层可带工作区 `root`（多根互不串）；不带 root 时保持旧行为：写兼容
   * 默认 project 层（`settingsOf(providerId)` 立即可见，`settingsOf(providerId, root)`
   * 在该 root 没有自己的覆盖时也会读到这份兼容默认值）。
   */
  setSettings(
    providerId: ProviderId,
    layer: 'global' | 'project',
    values: Readonly<Record<string, unknown>>,
    root?: string,
  ): void {
    if (!this.providerEntries.has(providerId)) throw new Error(`provider "${providerId}" is not registered`)
    this.seedSettings(providerId, layer, values, root)
  }

  /**
   * 恢复 / 写入一层设置而不要求 provider 已经注册（启动恢复用）。
   *
   * 与 `setSettings` 的差别只有「未知 provider 不抛」：值按 providerId 暂存在内核，
   * 等该 provider 之后注册时 `settingsOf` / `settingsSchemaOf` 立即能读到。非法值
   * 不在内核层校验（由端点 / schema 负责）。
   *
   * @param root - 仅 project 层：工作区根。给出时写入该 root 独立的 project 覆盖
   *   （多根并存互不串）；省略时保持旧行为（写兼容默认 project 层，也是未带 root
   *   的 `settingsOf` 读取的那一层）。
   */
  seedSettings(
    providerId: ProviderId,
    layer: 'global' | 'project',
    values: Readonly<Record<string, unknown>>,
    root?: string,
  ): void {
    const layers = this.settingsLayers.get(providerId) ?? {
      global: {},
      project: {},
      legacyProject: {},
      projects: new Map<string, Record<string, unknown>>(),
    }
    if (layer === 'global') {
      layers.global = { ...values }
    } else if (root !== undefined) {
      const copy = { ...values }
      if (Object.keys(copy).length === 0) layers.projects.delete(root)
      else layers.projects.set(root, copy)
      // 兼容无 root 的读取：最近一次 project 写入（含 rooted 写入）。
      layers.project = copy
    } else {
      const copy = { ...values }
      layers.legacyProject = copy
      layers.project = { ...copy }
    }
    this.settingsLayers.set(providerId, layers)
  }

  /**
   * 按 schema 解析设置（默认 → 全局 → 项目）；无 schema 时只合并层。
   *
   * - 带 `root`：使用该工作区根自己的 project 覆盖（该 root 没有覆盖时回退到不带
   *   root 写入的兼容默认层，通常为空对象）；其它 root 的值不会串进来。
   * - 不带 `root`：保持旧行为，使用最近一次写入的 project 层。
   */
  settingsOf(providerId: ProviderId, root?: string): ResolvedProviderSettings {
    const schema = this.settingsSchemaFor(providerId)
    const layers = this.settingsLayers.get(providerId)
    const project =
      root === undefined
        ? (layers?.project ?? {})
        : (layers?.projects.get(root) ?? layers?.legacyProject ?? {})
    return resolveProviderSettings(schema, {
      global: layers?.global ?? {},
      project,
    })
  }

  /**
   * 内核里实际保存了 project 覆盖（非空）的工作区根（拷贝，按写入顺序）；
   * 未知 provider / 没有 rooted project 层返回 []。
   */
  projectRootsOf(providerId: ProviderId): readonly string[] {
    const layers = this.settingsLayers.get(providerId)
    return layers === undefined ? [] : [...layers.projects.keys()]
  }

  // ───────────────────────────── manifest ─────────────────────────────

  /**
   * 校验并注册 manifest；非法抛 ProviderError，重复 id 抛 Error。
   *
   * `options.schemas`（来自 `loadManifestSettingsSchemas*`）是 manifest 声明的
   * settingsSchema 文件内容；provider 注册时未携带 `settingsSchema` 则由这里回退采用。
   * 优先级：`registerSettingsSchema` > `registerProvider({settingsSchema})` >
   * manifest 加载的 schema。
   */
  registerManifest(manifest: DshPackManifest, options: RegisterManifestOptions = {}): () => void {
    const result = validateManifest(manifest)
    if (!result.ok) {
      throw new ProviderError({
        domain: 'manifest',
        code: 'manifest-invalid',
        message: `manifest is invalid: ${result.issues
          .map((issue) => `${issue.path === '' ? '<root>' : issue.path}: ${issue.message}`)
          .join('; ')}`,
      })
    }
    if (this.manifests.has(manifest.id)) throw new Error(`manifest "${manifest.id}" is already registered`)
    let schemas: ReadonlyMap<ProviderId, SettingsSchema> | undefined
    if (options.schemas !== undefined) {
      const declared = new Set(
        (manifest.providers ?? []).map((provider) => makeProviderId(manifest.id, provider.id)),
      )
      const loaded = new Map<ProviderId, SettingsSchema>()
      for (const [rawId, schema] of options.schemas) {
        const providerId = rawId as ProviderId
        if (!declared.has(providerId)) {
          throw new Error(
            `manifest "${manifest.id}" settings schema references undeclared provider "${providerId}"`,
          )
        }
        const issues = validateSettingsSchema(schema)
        if (issues.length > 0) {
          throw new Error(
            `manifest "${manifest.id}" settings schema for "${providerId}" is invalid: ${formatSettingsIssues(issues)}`,
          )
        }
        loaded.set(providerId, schema)
      }
      if (loaded.size > 0) schemas = loaded
    }
    const schemaIssues = options.schemaIssues === undefined ? [] : [...options.schemaIssues]
    this.manifests.set(manifest.id, manifest)
    if (schemas !== undefined) this.manifestSettingsSchemas.set(manifest.id, schemas)
    if (schemaIssues.length > 0) this.manifestSchemaIssues.set(manifest.id, schemaIssues)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (this.manifests.get(manifest.id) === manifest) {
        this.manifests.delete(manifest.id)
        this.manifestSettingsSchemas.delete(manifest.id)
        this.manifestSchemaIssues.delete(manifest.id)
      }
    }
  }

  /**
   * 从 pack 根目录加载 manifest 声明的 settingsSchema 并注册 manifest（异步便捷入口）。
   *
   * 单个 provider 坏 schema 只记录在返回的 `issues` / `manifestSchemaIssuesOf` 中，
   * 不阻止 manifest 注册，也不影响其它 provider；manifest 本身非法时抛 ProviderError。
   */
  async registerManifestFromDirectory(
    manifest: DshPackManifest,
    packRoot: string,
  ): Promise<ManifestDirectoryRegistration> {
    const loaded = await loadManifestSettingsSchemas(manifest, packRoot)
    const dispose = this.registerManifest(manifest, {
      schemas: loaded.schemas,
      schemaIssues: loaded.issues,
    })
    return { dispose, schemas: loaded.schemas, issues: loaded.issues }
  }

  /** 按 pack id 取 manifest。 */
  manifestOf(packId: string): DshPackManifest | undefined {
    return this.manifests.get(packId)
  }

  /** 某 pack 的 manifest settingsSchema 加载 issue（未注册 / 无 issue 返回空数组）。 */
  manifestSchemaIssuesOf(packId: string): readonly ManifestSettingsSchemaIssue[] {
    return this.manifestSchemaIssues.get(packId) ?? []
  }

  /** 对账某 pack 的宿主侧注册（语言 + provider）；manifest 不存在返回 missing-manifest。 */
  reconcile(packId: string): ManifestReconciliation {
    const manifest = this.manifests.get(packId)
    if (manifest === undefined) {
      return {
        ok: false,
        issues: [
          {
            path: '',
            code: 'missing-manifest',
            message: `manifest for pack "${packId}" is not registered`,
          },
        ],
      }
    }
    const languages = [...this.languageEntries.values()]
      .filter((entry) => entry.packId === packId)
      .map((entry) => ({ id: entry.descriptor.id }))
    const providers = [...this.providerEntries.values()]
      .filter((entry) => entry.packId === packId)
      .map((entry) => entry.descriptor)
    return reconcileHostManifest(manifest, { languages, providers })
  }

  // ─────────────────────────── 权限端口 ───────────────────────────

  /** 按 provider 的 manifest 权限裁剪宿主端口（未声明权限的端口不出现）。 */
  portsFor(providerId: ProviderId): ProviderPorts {
    const entry = this.providerEntries.get(providerId)
    if (entry === undefined) return {}
    return portsForPermissions(entry.permissions, this.ports)
  }

  // ───────────────────────────── 清理 ─────────────────────────────

  /** 清空全部内部状态；不抛。 */
  dispose(): void {
    this.languageEntries.clear()
    this.providerEntries.clear()
    this.manifests.clear()
    this.manifestSettingsSchemas.clear()
    this.manifestSchemaIssues.clear()
    this.settingsSchemas.clear()
    this.settingsLayers.clear()
    this.userOrder.clear()
    this.optInEnabled.clear()
    this.defaultAdapters.clear()
    this.languageServerHandler = undefined
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  /** Schema 解析优先级：显式注册 > provider 携带 > manifest 加载。 */
  private settingsSchemaFor(providerId: ProviderId): SettingsSchema | undefined {
    const explicit = this.settingsSchemas.get(providerId)
    if (explicit !== undefined) return explicit
    const carried = this.providerEntries.get(providerId)?.settingsSchema
    if (carried !== undefined) return carried
    const packId = this.providerEntries.get(providerId)?.packId ?? parseProviderId(providerId)?.packId
    if (packId === undefined) return undefined
    return this.manifestSettingsSchemas.get(packId)?.get(providerId)
  }

  private validateProviderRegistration(descriptor: ProviderDescriptor, implementation: ProviderImplementation): void {
    if (typeof implementation !== 'object' || implementation === null) {
      throw new Error(`provider "${descriptor.id}" needs an implementation object`)
    }
    if (isFeatureProviderDescriptor(descriptor)) {
      for (const ref of descriptor.features) {
        const problem = featureRefProblem(ref)
        if (problem !== undefined) {
          throw new Error(`provider "${descriptor.id}" has an invalid feature reference: ${problem}`)
        }
        const definition = featureDefinition(ref.id, ref.version)
        if (definition === undefined) {
          throw new Error(
            `provider "${descriptor.id}" declares unsupported feature "${String(ref.id)}" version ${String(ref.version)}`,
          )
        }
        if (!definition.providerRoles.includes(descriptor.role)) {
          throw new Error(
            `provider "${descriptor.id}" role "${descriptor.role}" may not provide feature "${String(ref.id)}"`,
          )
        }
      }
    }
    const record = implementation as unknown as Record<string, unknown>
    const missing: string[] = []
    const requireMethod = (name: string): void => {
      if (typeof record[name] !== 'function') missing.push(name)
    }
    switch (descriptor.role) {
      case 'language-server':
        requireMethod('resolveServer')
        break
      case 'native-semantic':
        requireMethod('handle')
        break
      case 'formatter':
        requireMethod('format')
        break
      case 'linter':
        requireMethod('lint')
        break
      case 'test':
        requireMethod('discover')
        requireMethod('run')
        break
      case 'debug-adapter': {
        // ADR-0036：外部 DAP（resolveAdapter）与同进程后端（createBackend）二选一，至少实现一个。
        const hasResolve = typeof record['resolveAdapter'] === 'function'
        const hasBackend = typeof record['createBackend'] === 'function'
        if (!hasResolve && !hasBackend) missing.push('resolveAdapter/createBackend')
        break
      }
      case 'debug-locator':
        requireMethod('locate')
        break
      case 'knowledge':
        break
      case 'run':
        break
      case 'build':
        requireMethod('detect')
        requireMethod('projectModel')
        break
      case 'toolchain':
        requireMethod('resolve')
        break
    }
    if (missing.length > 0) {
      throw new Error(
        `provider "${descriptor.id}" (role "${descriptor.role}") is missing required method${
          missing.length > 1 ? 's' : ''
        }: ${missing.map((name) => `"${name}"`).join(', ')}`,
      )
    }
    if (descriptor.role === 'debug-adapter') {
      const kinds = targetKindsOf(descriptor, implementation)
      if (
        kinds === undefined ||
        kinds.length === 0 ||
        kinds.some((kind) => typeof kind !== 'string' || kind.trim() === '')
      ) {
        throw new Error(
          `provider "${descriptor.id}" is a debug-adapter and must declare at least one targetKind`,
        )
      }
    }
  }

  private orderedFeatureCandidates(
    featureId: FeatureId,
    version: number,
    languageId: LanguageId,
    root?: string,
  ): readonly FeatureCandidate[] {
    const candidates: FeatureCandidate[] = []
    for (const entry of this.providerEntries.values()) {
      if (!isFeatureProviderDescriptor(entry.descriptor)) continue
      candidates.push({ descriptor: entry.descriptor, state: runtimeState(entry) })
    }
    return resolveFeatureCandidates(
      candidates,
      this.featurePreferences(languageId, featureId, version, root),
    )
  }

  private featurePreferences(
    languageId: LanguageId,
    featureId: FeatureId,
    version: number,
    root?: string,
  ): FeatureResolutionPreferences {
    const order = this.userOrder.get(languageId)
    const disabled = this.disabledProviderIds()
    if (root !== undefined) {
      for (const entry of this.providerEntries.values()) {
        if (disabled.includes(entry.descriptor.id)) continue
        // v2 的 enabled 设置（全局/项目层）按请求 root 生效：项目 A 关闭了语言
        // 服务，不能只在 resolveServer 里返回 undefined 让会话报 not-installed；
        // 这里直接从候选里剔除，未禁用其它根不受影响。
        if (this.providerDisabledInSettings(entry.descriptor.id, root)) disabled.push(entry.descriptor.id)
      }
      // 用户显式停止的语言服务与该根的 feature 解析隔离：停止后不能靠下一次请求
      // 偷偷懒启动，编辑器按“没有可用 provider”降级，直到显式 start / restart。
      const handler = this.languageServerHandler
      if (typeof handler?.isProviderSuspended === 'function') {
        for (const entry of this.providerEntries.values()) {
          if (entry.descriptor.role !== 'language-server') continue
          if (disabled.includes(entry.descriptor.id)) continue
          if (handler.isProviderSuspended(entry.descriptor.id, root)) disabled.push(entry.descriptor.id)
        }
      }
    }
    return {
      languageId,
      featureId,
      version,
      ...(order === undefined ? {} : { userOrder: order }),
      enabledOptIn: [...this.optInEnabled],
      disabled,
    }
  }

  private selectedFeatureEntries(
    featureId: FeatureId,
    version: number,
    languageId: LanguageId,
    strategy: FeatureStrategy,
    root?: string,
  ): readonly ProviderEntry[] {
    const ordered = resolveSharedFeatureProviders(
      this.orderedFeatureCandidates(featureId, version, languageId, root),
      this.featurePreferences(languageId, featureId, version, root),
      strategy,
    )
    const entries: ProviderEntry[] = []
    for (const candidate of ordered) {
      const entry = this.providerEntries.get(candidate.descriptor.id)
      if (entry !== undefined) entries.push(entry)
    }
    return entries
  }

  /** 某 provider 在该 root 的生效设置是否显式禁用（schema `enabled=false`）。 */
  private providerDisabledInSettings(providerId: ProviderId, root: string): boolean {
    try {
      return this.settingsOf(providerId, root).value['enabled'] === false
    } catch {
      return false
    }
  }

  private disabledProviderIds(): ProviderId[] {
    const ids: ProviderId[] = []
    for (const entry of this.providerEntries.values()) {
      if (!entry.enabled) ids.push(entry.descriptor.id)
    }
    return ids
  }

  private unavailableProviderIds(): ProviderId[] {
    const ids: ProviderId[] = []
    for (const entry of this.providerEntries.values()) {
      if (!entry.enabled || !entry.healthy) ids.push(entry.descriptor.id)
    }
    return ids
  }

  /** 懒激活：同一 entry 的 activate 只调用一次并共享 Promise（并发安全）。 */
  private activationOf(entry: ProviderEntry): Promise<void> {
    if (entry.activation === undefined) {
      entry.activation = (async () => {
        try {
          await entry.hooks?.activate?.()
        } catch (error) {
          entry.activated = false
          entry.healthy = false
          entry.state = 'failed'
          const failure = failureOf(error, {
            domain: 'feature',
            code: 'provider-failed',
            providerId: entry.descriptor.id,
          })
          entry.lastError = failure
          throw new ProviderError(failure)
        }
        entry.activated = true
        if (entry.enabled) entry.state = 'ready'
      })()
    }
    return entry.activation
  }

  private async attemptFeature<K extends FeatureId>(
    entry: ProviderEntry,
    input: FeatureGatewayRequest<K>,
    version: number,
  ): Promise<
    { readonly ok: true; readonly value: FeatureResponse<K> } | { readonly ok: false; readonly failure: ProviderFailure }
  > {
    const providerId = entry.descriptor.id
    const feature = input.feature
    entry.requestCount += 1
    entry.lastRequestAt = this.now()
    const external = input.signal
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutMs = input.timeoutMs
    const onExternalAbort = (): void => {
      controller.abort()
    }
    if (external !== undefined) {
      if (external.aborted) controller.abort()
      else external.addEventListener('abort', onExternalAbort, { once: true })
    }
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    }
    const outcome = (): AbortOutcome => (timedOut ? 'timeout' : 'cancelled')
    const fail = (
      failure: ProviderFailure,
    ): { readonly ok: false; readonly failure: ProviderFailure } => {
      entry.lastError = failure
      return { ok: false, failure }
    }
    try {
      if (controller.signal.aborted) {
        return fail(abortFailure(providerId, outcome(), timeoutMs))
      }
      let activation: AbortRaceResult<void>
      try {
        activation = await raceWithSignal(this.activationOf(entry), controller.signal, outcome)
      } catch (error) {
        return fail(failureOf(error, { domain: 'feature', code: 'provider-failed', providerId }))
      }
      if (!activation.ok) return fail(abortFailure(providerId, activation.outcome, timeoutMs))
      entry.activated = true
      if (entry.enabled) entry.state = 'ready'
      if (controller.signal.aborted) {
        return fail(abortFailure(providerId, outcome(), timeoutMs))
      }
      const context: ProviderCallContext = {
        root: input.root,
        languageId: input.languageId,
        providerId,
        signal: controller.signal,
        log: (level, message) => {
          appendLog(entry.log, level, message)
        },
      }
      let invocation: Promise<unknown>
      try {
        invocation = this.invokeProvider(entry, feature, version, input.request, context, input.document)
      } catch (error) {
        return fail(failureOf(error, { domain: 'feature', code: 'provider-failed', providerId }))
      }
      let result: AbortRaceResult<unknown>
      try {
        result = await raceWithSignal(invocation, controller.signal, outcome)
      } catch (error) {
        return fail(failureOf(error, { domain: 'feature', code: 'provider-failed', providerId }))
      }
      if (!result.ok) return fail(abortFailure(providerId, result.outcome, timeoutMs))
      const problem = validateFeatureResponse(feature, version, result.value)
      if (problem !== undefined) {
        return fail({
          domain: 'feature',
          code: 'invalid-response',
          providerId,
          message: `provider "${providerId}" returned an invalid "${String(feature)}" response: ${problem}`,
        })
      }
      return { ok: true, value: stampProviderId(feature, result.value as FeatureResponse<K>, providerId) }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (external !== undefined) external.removeEventListener('abort', onExternalAbort)
    }
  }

  private invokeProvider<K extends FeatureId>(
    entry: ProviderEntry,
    feature: K,
    version: number,
    request: FeatureRequest<K>,
    ctx: ProviderCallContext,
    document: LanguageFeatureDocument | undefined,
  ): Promise<unknown> {
    const providerId = entry.descriptor.id
    const implementation = entry.implementation
    const featureName: string = feature
    switch (entry.descriptor.role) {
      case 'native-semantic':
        return (implementation as NativeSemanticProvider).handle(feature, version, request, ctx)
      case 'formatter': {
        const formatter = implementation as FormatterProvider
        if (featureName === 'formatting') {
          return formatter.format(request as unknown as FormatRequest, ctx)
        }
        if (featureName === 'rangeFormatting') {
          if (formatter.rangeFormat === undefined) {
            throw unsupportedFailure(
              providerId,
              `formatter provider "${providerId}" does not implement rangeFormat`,
            )
          }
          return formatter.rangeFormat(
            request as unknown as FormatRequest & { readonly range: Range },
            ctx,
          )
        }
        throw unsupportedFailure(
          providerId,
          `formatter provider "${providerId}" cannot serve feature "${featureName}"`,
        )
      }
      case 'linter': {
        const linter = implementation as LinterProvider
        if (featureName === 'diagnostics') {
          return linter.lint(request as unknown as LintRequest, ctx)
        }
        if (featureName === 'codeActions') {
          if (linter.codeActions === undefined) {
            throw unsupportedFailure(
              providerId,
              `linter provider "${providerId}" does not implement codeActions`,
            )
          }
          return linter.codeActions(request as unknown as CodeActionRequest, ctx)
        }
        throw unsupportedFailure(
          providerId,
          `linter provider "${providerId}" cannot serve feature "${featureName}"`,
        )
      }
      case 'language-server': {
        const handler = this.languageServerHandler
        if (handler === undefined) {
          throw unsupportedFailure(
            providerId,
            `no language-server gateway handler is installed for provider "${providerId}"`,
          )
        }
        return handler.request(implementation as LanguageServerProvider, feature, version, request, ctx, document)
      }
      default:
        throw unsupportedFailure(
          providerId,
          `provider "${providerId}" with role "${entry.descriptor.role}" cannot serve features`,
        )
    }
  }
}

// ─────────────────────────── 模块内工具 ───────────────────────────

function providerView(entry: ProviderEntry): RegisteredProvider {
  return {
    descriptor: entry.descriptor,
    implementation: entry.implementation,
    packId: entry.packId,
    permissions: [...entry.permissions],
  }
}

function runtimeState(entry: ProviderEntry): ProviderRuntimeState {
  return {
    providerId: entry.descriptor.id,
    enabled: entry.enabled,
    healthy: entry.healthy,
    effectiveFeatures: entry.effectiveFeatures,
    effectiveCapabilities: entry.effectiveCapabilities,
  }
}

function targetKindsOf(
  descriptor: ProviderDescriptor,
  implementation: ProviderImplementation,
): readonly string[] | undefined {
  const fromDescriptor = (descriptor as unknown as { readonly targetKinds?: unknown }).targetKinds
  const fromImplementation = (implementation as unknown as { readonly targetKinds?: unknown }).targetKinds
  const value = fromDescriptor !== undefined ? fromDescriptor : fromImplementation
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

function roleDescriptorView(entry: ProviderEntry): RoleProviderDescriptor {
  if (entry.descriptor.role !== 'debug-adapter') return entry.descriptor as RoleProviderDescriptor
  const targetKinds = targetKindsOf(entry.descriptor, entry.implementation)
  return {
    ...(entry.descriptor as RoleProviderDescriptor),
    ...(targetKinds === undefined ? {} : { targetKinds }),
  } as RoleProviderDescriptor
}

function defaultAdapterKey(languageId: LanguageId, targetKind: DebugTargetKind): string {
  return `${languageId}\u0000${targetKind}`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function appendLog(log: string[], level: 'debug' | 'info' | 'warn', message: string): void {
  log.push(`[${level}] ${message}`)
  if (log.length > LOG_TAIL_LIMIT) log.splice(0, log.length - LOG_TAIL_LIMIT)
}

function abortFailure(providerId: ProviderId, outcome: AbortOutcome, timeoutMs: number | undefined): ProviderFailure {
  if (outcome === 'timeout') {
    return {
      providerId,
      domain: 'feature',
      code: 'timeout',
      message: `provider "${providerId}" timed out${
        timeoutMs === undefined ? '' : ` after ${String(timeoutMs)}ms`
      }`,
    }
  }
  return {
    providerId,
    domain: 'feature',
    code: 'cancelled',
    message: `request to provider "${providerId}" was cancelled`,
  }
}

function unsupportedFailure(providerId: ProviderId, message: string): ProviderError {
  return new ProviderError({ providerId, domain: 'feature', code: 'unsupported', message })
}

function formatSettingsIssues(issues: readonly SettingsSchemaIssue[]): string {
  return issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')
}

function stampProviderId<K extends FeatureId>(
  feature: K,
  value: FeatureResponse<K>,
  providerId: ProviderId,
): FeatureResponse<K> {
  const featureName: string = feature
  if (featureName === 'diagnostics') {
    const items = value as unknown as readonly ProviderDiagnostic[]
    return items.map((item) => ({ ...item, providerId })) as unknown as FeatureResponse<K>
  }
  if (featureName === 'codeActions') {
    const items = value as unknown as readonly CodeAction[]
    return items.map((item) => ({ ...item, providerId })) as unknown as FeatureResponse<K>
  }
  return value
}

/**
 * 在 `signal` 中止或 promise 完成之间取先到者。
 *
 * 超时/取消时 provider 的后续 settle 仍被消费（不会成为未处理拒绝）；中止后停止监听，
 * 正常结束时由调用方清理外部 signal 监听与定时器。
 */
function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  outcome: () => AbortOutcome,
): Promise<AbortRaceResult<T>> {
  return new Promise<AbortRaceResult<T>>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      resolve({ ok: false, outcome: outcome() })
    }
    if (signal.aborted) {
      settled = true
      promise.then(
        () => undefined,
        () => undefined,
      )
      resolve({ ok: false, outcome: outcome() })
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve({ ok: true, value })
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
