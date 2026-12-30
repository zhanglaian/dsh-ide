/**
 * Language Platform v2 —— 纯解析器（Feature / 角色 / 调试适配器选择）。
 *
 * 规则（ADR-0035 §3.7 / §4.3）：
 * - 候选 = 注册且启用、声明该语言与 feature、运行时有效能力仍包含该 feature；
 * - 默认只考虑 auto；optIn 被用户显式启用后加入；
 * - 排序：用户显式顺序 → priority 降序 → canonical ProviderId 升序（不依赖加载顺序）；
 * - primary 取第一个；aggregate 取全部并带来源合并；
 * - 请求已执行后失败必须归到该 provider，不静默切到下一个。
 */
import { isFeatureProviderRole } from './ids.js'
import type {
  FeatureId,
  FeatureProviderDescriptor,
  FeatureRef,
  LanguageId,
  ProviderId,
  RoleProviderDescriptor,
  RoleProviderRole,
} from './ids.js'
import type { DebugAdapterProvider, DebugScenario, DebugTargetKind } from './roles.js'

/** 运行时状态（注册表/生命周期提供；纯解析时可选）。 */
export interface ProviderRuntimeState {
  readonly providerId: ProviderId
  readonly enabled: boolean
  readonly healthy?: boolean
  /** 运行时有效 feature（manifest ∩ 初始化/健康结果）；省略 = 用描述符声明。 */
  readonly effectiveFeatures?: readonly FeatureRef[]
  /** 运行时有效能力（角色型）；省略 = 用描述符声明。 */
  readonly effectiveCapabilities?: readonly string[]
}

/** Feature 解析偏好。 */
export interface FeatureResolutionPreferences {
  readonly languageId: LanguageId
  readonly featureId: FeatureId
  readonly version: number
  /** 用户为语言配置的 provider 顺序（显式列出的排前面）。 */
  readonly userOrder?: readonly ProviderId[]
  /** 用户显式启用的 optIn provider。 */
  readonly enabledOptIn?: readonly ProviderId[]
  /** 用户禁用的 provider。 */
  readonly disabled?: readonly ProviderId[]
}

/** Feature 候选（描述符 + 可选运行时状态）。 */
export interface FeatureCandidate {
  readonly descriptor: FeatureProviderDescriptor
  readonly state?: ProviderRuntimeState
}

function orderOf(userOrder: readonly ProviderId[] | undefined, id: ProviderId): number {
  if (userOrder === undefined) return Number.POSITIVE_INFINITY
  const index = userOrder.indexOf(id)
  return index === -1 ? Number.POSITIVE_INFINITY : index
}

function compareCandidates(
  left: { readonly descriptor: { readonly id: ProviderId; readonly priority?: number } },
  right: { readonly descriptor: { readonly id: ProviderId; readonly priority?: number } },
  userOrder: readonly ProviderId[] | undefined,
): number {
  const leftOrder = orderOf(userOrder, left.descriptor.id)
  const rightOrder = orderOf(userOrder, right.descriptor.id)
  if (leftOrder !== rightOrder) return leftOrder - rightOrder
  const leftPriority = left.descriptor.priority ?? 0
  const rightPriority = right.descriptor.priority ?? 0
  if (leftPriority !== rightPriority) return rightPriority - leftPriority
  return left.descriptor.id.localeCompare(right.descriptor.id)
}

function availabilityAllowed(
  descriptor: { readonly id: ProviderId; readonly availability?: 'auto' | 'optIn' },
  enabledOptIn: readonly ProviderId[] | undefined,
): boolean {
  if (descriptor.availability === 'optIn') return enabledOptIn?.includes(descriptor.id) === true
  return true
}

function stateEnabled(state: ProviderRuntimeState | undefined, disabled: readonly ProviderId[] | undefined, id: ProviderId): boolean {
  if (disabled?.includes(id) === true) return false
  if (state === undefined) return true
  if (!state.enabled) return false
  if (state.healthy === false) return false
  return true
}

/**
 * 解析某 (languageId, featureId, version) 的全部候选（已排序）。
 *
 * 不启动任何 provider；只做纯选择。`primary` 取第一个，`aggregate` 取全部。
 */
export function resolveFeatureCandidates(
  candidates: readonly FeatureCandidate[],
  preferences: FeatureResolutionPreferences,
): readonly FeatureCandidate[] {
  const { languageId, featureId, version, userOrder, enabledOptIn, disabled } = preferences
  const matched = candidates.filter(({ descriptor, state }) => {
    if (!isFeatureProviderRole(descriptor.role) || !Array.isArray(descriptor.features)) return false
    if (descriptor.scope !== 'language') return false
    if (!descriptor.languages?.includes(languageId)) return false
    if (!stateEnabled(state, disabled, descriptor.id)) return false
    if (!availabilityAllowed(descriptor, enabledOptIn)) return false
    const declared = descriptor.features.some((ref) => ref.id === featureId && ref.version === version)
    if (!declared) return false
    if (state?.effectiveFeatures !== undefined) {
      return state.effectiveFeatures.some((ref) => ref.id === featureId && ref.version === version)
    }
    return true
  })
  return [...matched].sort((left, right) => compareCandidates(left, right, userOrder))
}

/** 解析某 feature 的选中 provider（primary 取第一个；aggregate 取全部）。 */
export function resolveFeatureProviders(
  candidates: readonly FeatureCandidate[],
  preferences: FeatureResolutionPreferences,
  strategy: 'primary' | 'aggregate',
): readonly FeatureCandidate[] {
  const ordered = resolveFeatureCandidates(candidates, preferences)
  return strategy === 'aggregate' ? ordered : ordered.slice(0, 1)
}

/** 解析某 feature 的唯一主 provider（primary 策略；无候选返回 undefined）。 */
export function resolveFeatureProvider(
  candidates: readonly FeatureCandidate[],
  preferences: FeatureResolutionPreferences,
): FeatureCandidate | undefined {
  return resolveFeatureCandidates(candidates, preferences)[0]
}

/** 角色解析偏好。 */
export interface RoleResolutionPreferences {
  readonly role: RoleProviderRole
  readonly languageId?: LanguageId
  readonly capability?: string
  readonly targetKind?: DebugTargetKind
  readonly userOrder?: readonly ProviderId[]
  readonly enabledOptIn?: readonly ProviderId[]
  readonly disabled?: readonly ProviderId[]
}

/** 角色候选（描述符 + 可选运行时状态）。 */
export interface RoleCandidate {
  readonly descriptor: RoleProviderDescriptor
  readonly state?: ProviderRuntimeState
}

/**
 * 解析某角色的候选（已排序）。
 *
 * - 语言作用域 provider 需要匹配 languageId；workspace/global 不参加语言 feature
 *   解析，但进入角色自己的解析器；
 * - `capability` 与 `targetKind` 按声明/运行时有效能力过滤。
 */
export function resolveRoleCandidates(
  candidates: readonly RoleCandidate[],
  preferences: RoleResolutionPreferences,
): readonly RoleCandidate[] {
  const { role, languageId, capability, targetKind, userOrder, enabledOptIn, disabled } = preferences
  const matched = candidates.filter(({ descriptor, state }) => {
    if (descriptor.role !== role) return false
    if (!stateEnabled(state, disabled, descriptor.id)) return false
    if (!availabilityAllowed(descriptor, enabledOptIn)) return false
    if (descriptor.scope === 'language') {
      if (languageId === undefined) return false
      if (!descriptor.languages?.includes(languageId)) return false
    }
    if (capability !== undefined) {
      const effective = state?.effectiveCapabilities ?? descriptor.capabilities
      if (!effective.includes(capability)) return false
    }
    if (targetKind !== undefined) {
      const kinds = (descriptor as { readonly targetKinds?: readonly string[] }).targetKinds
      if (kinds === undefined || !kinds.includes(targetKind)) return false
    }
    return true
  })
  return [...matched].sort((left, right) => compareCandidates(left, right, userOrder))
}

/** 调试适配器选择偏好。 */
export interface DebugAdapterSelectionPreferences {
  readonly languageId: LanguageId
  readonly targetKind: DebugTargetKind
  readonly explicitAdapter?: ProviderId
  readonly defaultAdapter?: ProviderId
  readonly userOrder?: readonly ProviderId[]
  readonly enabledOptIn?: readonly ProviderId[]
  readonly disabled?: readonly ProviderId[]
}

/** 调试适配器选择结果。 */
export type DebugAdapterSelection =
  | { readonly kind: 'selected'; readonly provider: DebugAdapterProvider; readonly reason: 'explicit' | 'default' | 'only' }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly DebugAdapterProvider[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'error'; readonly reason: string }

/**
 * 按 §4.3 规则选择一个调试适配器。
 *
 * 1. 显式 adapter：只使用它（必须存在、启用、支持语言与目标类型）；不可用直接报错，
 *    不回退到别的适配器。
 * 2. 未显式给出：取支持语言与目标类型的候选（排除未启用的 optIn）；有用户默认则取它；
 *    只有一个候选时选它；多个候选返回 ambiguous 让用户明确选择。
 */
export function selectDebugAdapter(
  providers: readonly DebugAdapterProvider[],
  preferences: DebugAdapterSelectionPreferences,
): DebugAdapterSelection {
  const { languageId, targetKind, explicitAdapter, defaultAdapter, userOrder, enabledOptIn, disabled } = preferences
  const supports = (provider: DebugAdapterProvider): boolean =>
    provider.role === 'debug-adapter' &&
    provider.scope === 'language' &&
    provider.languages?.includes(languageId) === true &&
    provider.targetKinds.includes(targetKind) &&
    disabled?.includes(provider.id) !== true &&
    availabilityAllowed(provider, enabledOptIn)

  if (explicitAdapter !== undefined) {
    const provider = providers.find((candidate) => candidate.id === explicitAdapter)
    if (provider === undefined) return { kind: 'error', reason: `debug adapter "${explicitAdapter}" is not registered` }
    if (!supports(provider)) {
      return {
        kind: 'error',
        reason: `debug adapter "${explicitAdapter}" is not available for language "${languageId}" and target "${targetKind}"`,
      }
    }
    return { kind: 'selected', provider, reason: 'explicit' }
  }

  const candidates = providers.filter(supports).sort((left, right) => compareCandidates({ descriptor: left }, { descriptor: right }, userOrder))
  if (defaultAdapter !== undefined) {
    const provider = candidates.find((candidate) => candidate.id === defaultAdapter)
    if (provider === undefined) {
      return { kind: 'error', reason: `default debug adapter "${defaultAdapter}" is not available for language "${languageId}" and target "${targetKind}"` }
    }
    return { kind: 'selected', provider, reason: 'default' }
  }
  if (candidates.length === 0) return { kind: 'none' }
  if (candidates.length === 1) {
    const only = candidates[0]
    if (only === undefined) return { kind: 'none' }
    return { kind: 'selected', provider: only, reason: 'only' }
  }
  return { kind: 'ambiguous', candidates }
}

/** 合并多个 locator 返回的场景：按 id 去重、保留首次出现顺序。 */
export function mergeDebugScenarios(scenarios: readonly DebugScenario[]): readonly DebugScenario[] {
  const seen = new Set<string>()
  const out: DebugScenario[] = []
  for (const scenario of scenarios) {
    if (seen.has(scenario.id)) continue
    seen.add(scenario.id)
    out.push(scenario)
  }
  return out
}

/** 按用户顺序 / priority / canonical id 排序任意 provider 描述符（通用工具）。 */
export function orderProviders<T extends { readonly id: ProviderId; readonly priority?: number }>(
  providers: readonly T[],
  userOrder?: readonly ProviderId[],
): readonly T[] {
  return [...providers].sort((left, right) => compareCandidates({ descriptor: left }, { descriptor: right }, userOrder))
}
