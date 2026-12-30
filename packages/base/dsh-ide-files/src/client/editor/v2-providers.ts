/**
 * Language Platform v2 —— **语言能力目录**（Provider 列表 + 文件 → 语言描述）。
 *
 * 这一层只做纯数据 / 同源 HTTP：
 * - `GET /devtools-languages/providers` 取已注册 provider 的公开投影（descriptor
 *   元数据 / 状态 / 能力，不含 implementation）；
 * - 按语言计算 v2 Feature 能力位与旧编辑器 UI 的 10 位描述（`navigation` /
 *   `references` / `structure` / …），以及 `hasLanguageService` / `debug`；
 * - 文件 → 语言描述统一走 v2 `EditorLanguageRegistry`（`resolveFile` / `languages`）。
 *
 * 没有 JSON 桥 / 端点不可用 / 响应不合法：provider 快照保持空，所有能力位为 false
 * （安静降级，不伪造任何能力）。
 */
import type { LanguageDescriptor } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { EditorLanguageCapabilities } from './editor-language.js'
import type { EditorLanguageRegistryLike } from './editor-language-contributions.js'
import type { V2FetchLike } from './v2-features.js'

/** Provider 列表路由（与宿主一致）。 */
export const LANGUAGE_PROVIDERS_ROUTE = '/devtools-languages/providers'

/** 全部 v2 Feature id（顺序与 shared Feature Catalog 一致）。 */
export const V2_EDITOR_FEATURE_IDS = Object.freeze([
  'definition',
  'declaration',
  'typeDefinition',
  'implementation',
  'references',
  'hover',
  'completion',
  'documentSymbols',
  'workspaceSymbols',
  'signatureHelp',
  'rename',
  'formatting',
  'rangeFormatting',
  'codeActions',
  'diagnostics',
  'documentHighlight',
  'foldingRange',
  'selectionRange',
  'semanticTokens',
  'inlayHints',
] as const)

/** 一个 v2 Feature id。 */
export type V2EditorFeatureId = (typeof V2_EDITOR_FEATURE_IDS)[number]

/** Feature 引用（provider 声明）。 */
export interface V2ProviderFeatureRef {
  readonly id: string
  readonly version: number
}

/** Provider 状态摘要（`ProviderSettingsView.status` 子集）。 */
export interface V2ProviderStatusView {
  readonly state?: string
  readonly healthy?: boolean
  readonly lastErrorCode?: string
}

/** `GET /devtools-languages/providers` 里的单个 provider（结构镜像；不 import 宿主）。 */
export interface V2ProviderView {
  readonly providerId: string
  readonly role: string
  readonly scope?: string
  readonly name?: string
  readonly languages?: readonly string[]
  readonly availability?: 'auto' | 'optIn'
  readonly priority?: number
  readonly features?: readonly V2ProviderFeatureRef[]
  readonly capabilities?: readonly string[]
  readonly status?: V2ProviderStatusView
}

/** Provider 请求选项（测试可注入 fetch）。 */
export interface V2ProviderFetchOptions {
  readonly fetchImpl?: V2FetchLike
  readonly baseUrl?: string
}

/** 单门语言的 provider 能力汇总。 */
export interface V2LanguageCapabilitySummary {
  readonly languageId: string
  /** 全部 v2 Feature 的布尔矩阵（缺省 false）。 */
  readonly features: Readonly<Record<V2EditorFeatureId, boolean>>
  /** 旧编辑器 UI 消费的 10 位固定能力位（由 v2 Feature 投影）。 */
  readonly capabilities: EditorLanguageCapabilities
  /** 有没有可用于该语言的 Feature provider。 */
  readonly hasLanguageService: boolean
  /** 有没有声明该语言的 debug-adapter（role provider）。 */
  readonly debug: boolean
}

/** 模型里的 provider 角色（与 shared `FeatureProviderRole` 一致）。 */
const FEATURE_PROVIDER_ROLES: ReadonlySet<string> = new Set([
  'language-server',
  'native-semantic',
  'formatter',
  'linter',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把不可信 JSON 响应归一成 provider 列表；外层不合法时 undefined。 */
export function normalizeLanguageProviders(payload: unknown): readonly V2ProviderView[] | undefined {
  if (!isRecord(payload) || payload.ok !== true || !Array.isArray(payload.providers)) return undefined
  const out: V2ProviderView[] = []
  for (const raw of payload.providers) {
    if (!isRecord(raw)) continue
    if (typeof raw.providerId !== 'string' || raw.providerId.trim() === '') continue
    if (typeof raw.role !== 'string' || raw.role.trim() === '') continue
    const providerId = raw.providerId
    const role = raw.role
    const languages = Array.isArray(raw.languages)
      ? raw.languages.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
      : undefined
    const features = Array.isArray(raw.features)
      ? raw.features.flatMap((item): V2ProviderFeatureRef[] => {
          if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') return []
          const version =
            typeof item.version === 'number' && Number.isInteger(item.version) && item.version >= 1
              ? item.version
              : 1
          return [{ id: item.id, version }]
        })
      : undefined
    const capabilities = Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((item): item is string => typeof item === 'string')
      : undefined
    let status: V2ProviderStatusView | undefined
    if (isRecord(raw.status)) {
      const state = typeof raw.status.state === 'string' ? raw.status.state : undefined
      const healthy = typeof raw.status.healthy === 'boolean' ? raw.status.healthy : undefined
      const lastErrorCode =
        typeof raw.status.lastErrorCode === 'string' ? raw.status.lastErrorCode : undefined
      status = {
        ...(state === undefined ? {} : { state }),
        ...(healthy === undefined ? {} : { healthy }),
        ...(lastErrorCode === undefined ? {} : { lastErrorCode }),
      }
    }
    out.push({
      providerId,
      role,
      ...(typeof raw.scope === 'string' ? { scope: raw.scope } : {}),
      ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
      ...(languages === undefined ? {} : { languages }),
      ...(raw.availability === 'auto' || raw.availability === 'optIn'
        ? { availability: raw.availability }
        : {}),
      ...(typeof raw.priority === 'number' && Number.isFinite(raw.priority)
        ? { priority: raw.priority }
        : {}),
      ...(features === undefined ? {} : { features }),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(status === undefined ? {} : { status }),
    })
  }
  return out
}

/**
 * 同源 HTTP 读取 provider 列表。网络失败 / 非 2xx / JSON 解析失败 / 外层不合法
 * 一律返回 undefined（不抛）。
 */
export async function fetchLanguageProviders(
  options: V2ProviderFetchOptions = {},
): Promise<readonly V2ProviderView[] | undefined> {
  const base = (options.baseUrl ?? '').replace(/\/+$/u, '')
  const fetchImpl: V2FetchLike =
    options.fetchImpl ??
    ((url, init) =>
      (globalThis.fetch as unknown as (input: string, init?: RequestInit) => Promise<{
        readonly ok: boolean
        json(): Promise<unknown>
      }>)(url, init))
  try {
    const response = await fetchImpl(`${base}${LANGUAGE_PROVIDERS_ROUTE}`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    })
    if (response.ok !== true) return undefined
    return normalizeLanguageProviders(await response.json())
  } catch {
    return undefined
  }
}

/** provider 是否参与默认选择（规则与 shared Resolver 对齐）。 */
function providerUsable(provider: V2ProviderView): boolean {
  if (provider.availability === 'optIn') return false
  const status = provider.status
  if (status?.healthy === false) return false
  if (status?.state === 'disabled' || status?.state === 'failed') return false
  return true
}

/** 该 language-scoped Feature provider 是否服务这门语言。 */
function servesLanguage(provider: V2ProviderView, languageId: string): boolean {
  if (provider.scope !== undefined && provider.scope !== 'language') return false
  if (!Array.isArray(provider.languages) || !provider.languages.includes(languageId)) return false
  if (!FEATURE_PROVIDER_ROLES.has(provider.role)) return false
  if (!Array.isArray(provider.features) || provider.features.length === 0) return false
  return providerUsable(provider)
}

/** 汇总一门语言在 provider 目录里的能力。 */
export function summarizeLanguageProviders(
  providers: readonly V2ProviderView[],
  languageId: string,
): V2LanguageCapabilitySummary {
  const featureSet = new Set<string>()
  let hasLanguageService = false
  let debug = false
  for (const provider of providers) {
    if (!providerUsable(provider)) continue
    if (provider.role === 'debug-adapter') {
      if (Array.isArray(provider.languages) && provider.languages.includes(languageId)) debug = true
      continue
    }
    if (!servesLanguage(provider, languageId)) continue
    hasLanguageService = true
    for (const ref of provider.features ?? []) {
      if (ref.version === 1) featureSet.add(ref.id)
    }
  }
  const features = Object.fromEntries(
    V2_EDITOR_FEATURE_IDS.map((id) => [id, featureSet.has(id)]),
  ) as Record<V2EditorFeatureId, boolean>
  const capabilities: EditorLanguageCapabilities = {
    navigation: features.definition,
    references: features.references,
    structure: features.documentSymbols,
    diagnostics: features.diagnostics,
    runAnchors: false,
    hover: features.hover,
    completion: features.completion,
    declaration: features.declaration,
    typeDefinition: features.typeDefinition,
    workspaceSymbols: features.workspaceSymbols,
  }
  return { languageId, features, capabilities, hasLanguageService, debug }
}

/** 空 provider 目录下的稳定汇总（全部 false）。 */
const EMPTY_SUMMARY_CACHE = new Map<string, V2LanguageCapabilitySummary>()

/** 稳定空汇总（没有 provider 时；供 descriptor 助手使用）。 */
export function emptyLanguageProviderSummary(languageId: string): V2LanguageCapabilitySummary {
  const cached = EMPTY_SUMMARY_CACHE.get(languageId)
  if (cached !== undefined) return cached
  const summary = summarizeLanguageProviders([], languageId)
  EMPTY_SUMMARY_CACHE.set(languageId, summary)
  return summary
}

// ─────────────────────── 模块级 provider 快照 ───────────────────────

/** 最近一次成功拉取的 provider 列表（失败保持上一份；首轮失败为空）。 */
let snapshot: readonly V2ProviderView[] = []

/** 按语言缓存的能力汇总（快照替换时清空）。 */
let summaryCache = new Map<string, V2LanguageCapabilitySummary>()

/** 最近一次刷新 promise。 */
let refreshLoading: Promise<boolean> | undefined

/** 是否已经尝试过刷新（避免每一次读取都发请求）。 */
let refreshAttempted = false

/** 最近一次 provider 目录是否成功落地（失败时 ensure 会再试一次）。 */
let refreshSucceeded = false

/** 当前 provider 快照。 */
export function languageProviderSnapshot(): readonly V2ProviderView[] {
  return snapshot
}

/** 当前快照下单门语言的能力汇总（同步）。 */
export function languageProviderSummary(languageId: string): V2LanguageCapabilitySummary {
  const cached = summaryCache.get(languageId)
  if (cached !== undefined) return cached
  const summary =
    snapshot.length === 0
      ? emptyLanguageProviderSummary(languageId)
      : summarizeLanguageProviders(snapshot, languageId)
  summaryCache.set(languageId, summary)
  return summary
}

/**
 * 替换 provider 快照；内容相同返回 false（不触发修订号变化）。
 * @param providers - 归一后的 provider 列表。
 * @returns 是否真的变化。
 */
export function setLanguageProviderSnapshot(
  providers: readonly V2ProviderView[],
): boolean {
  if (snapshot.length === providers.length && JSON.stringify(snapshot) === JSON.stringify(providers)) {
    return false
  }
  snapshot = [...providers]
  summaryCache = new Map()
  return true
}

/**
 * 拉一次 provider 目录并替换快照。
 * @returns 快照是否变化；失败返回 false 且保留旧快照。
 */
export function refreshLanguageProviders(options: V2ProviderFetchOptions = {}): Promise<boolean> {
  refreshAttempted = true
  const task = (async () => {
    const providers = await fetchLanguageProviders(options)
    if (providers === undefined) return false
    refreshSucceeded = true
    return setLanguageProviderSnapshot(providers)
  })()
  refreshLoading = task
  return task
}

/**
 * 等到 provider 目录至少尝试过一次（未尝试则发起一次）。
 * 失败也 resolve（能力保持 false，安静降级）。
 */
export async function ensureLanguageProviders(options: V2ProviderFetchOptions = {}): Promise<void> {
  if (refreshLoading !== undefined) await refreshLoading
  if (!refreshAttempted || !refreshSucceeded) {
    await refreshLanguageProviders(options)
  }
}

// ─────────────────────── 文件 → 语言描述 ───────────────────────

/** 由注册表 + 当前 provider 快照生成某语言描述。 */
function descriptorOf(
  languageId: string,
  extensions: readonly string[],
): ReturnType<typeof buildDescriptor> {
  const summary = languageProviderSummary(languageId)
  return buildDescriptor(languageId, extensions, summary)
}

function buildDescriptor(
  languageId: string,
  extensions: readonly string[],
  summary: V2LanguageCapabilitySummary,
): {
  readonly languageId: string
  readonly extensions: readonly string[]
  readonly capabilities: EditorLanguageCapabilities
  readonly hasLanguageService: boolean
  readonly debug: boolean
} {
  return {
    languageId,
    extensions: [...extensions],
    capabilities: summary.capabilities,
    hasLanguageService: summary.hasLanguageService,
    debug: summary.debug,
  }
}

/** 注册表里的全部语言描述（按注册顺序）。 */
export function editorLanguageDescriptorsOf(
  registry: EditorLanguageRegistryLike | undefined,
): readonly ReturnType<typeof buildDescriptor>[] {
  if (registry === undefined) return []
  let descriptors: readonly LanguageDescriptor[] = []
  try {
    if (typeof registry.languages === 'function') descriptors = registry.languages()
  } catch {
    descriptors = []
  }
  const out: ReturnType<typeof buildDescriptor>[] = []
  const seen = new Set<string>()
  for (const descriptor of descriptors) {
    const id = typeof descriptor?.id === 'string' ? descriptor.id : undefined
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const extensions = Array.isArray(descriptor.fileMatch?.extensions)
      ? descriptor.fileMatch.extensions.filter((item): item is string => typeof item === 'string')
      : []
    out.push(descriptorOf(id, extensions))
  }
  // 兼容只有贡献 / 没有 languages() 的旧注册表窄面：用 list() 的贡献补出语言 id。
  if (out.length === 0 && typeof registry.list === 'function') {
    try {
      for (const contribution of registry.list()) {
        const id = contribution?.languageId
        if (typeof id !== 'string' || id === '' || seen.has(id)) continue
        seen.add(id)
        out.push(descriptorOf(id, []))
      }
    } catch {
      // 观察注册表失败按空表处理。
    }
  }
  return out
}

/** 文件 → 语言描述（v2 注册表 `resolveFile`；失败 / 未注册 undefined）。 */
export function editorLanguageDescriptorOfFile(
  registry: EditorLanguageRegistryLike | undefined,
  file: string,
): ReturnType<typeof buildDescriptor> | undefined {
  if (registry === undefined) return undefined
  let resolved: ReturnType<EditorLanguageRegistryLike['resolveFile']> | undefined
  try {
    resolved = registry.resolveFile(file)
  } catch {
    return undefined
  }
  const languageId = resolved?.descriptor?.id ?? resolved?.contribution?.languageId
  if (languageId === undefined) return undefined
  const extensions = Array.isArray(resolved?.descriptor?.fileMatch?.extensions)
    ? (resolved.descriptor.fileMatch.extensions as readonly string[])
    : []
  return descriptorOf(languageId, extensions)
}
