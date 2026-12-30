/**
 * Language Platform v2 —— 身份、角色与 provider 公共元数据（ADR-0035）。
 *
 * 本模块是纯契约：零 IO、零 Cordis、零 Node/浏览器全局。客户端与宿主都从这里取
 * 同一套类型；运行时校验函数只做纯数据检查。
 */
import type { FeatureMap } from './features.js'

/** 语言 id（全局唯一；`python` / `typescript` …）。 */
export type LanguageId = string

/**
 * canonical provider id：`<语言包 id>#<包内 provider id>`。
 *
 * 一经发布不复用；设置、诊断来源、测试结果、日志与状态都以它寻址。
 */
export type ProviderId = `${string}#${string}`

/** 全部 provider 角色。 */
export type ProviderRole =
  | 'language-server'
  | 'native-semantic'
  | 'formatter'
  | 'linter'
  | 'test'
  | 'debug-adapter'
  | 'debug-locator'
  | 'knowledge'
  | 'run'
  | 'build'
  | 'toolchain'

/** Feature 型 provider 的角色（走 Feature Resolver）。 */
export type FeatureProviderRole = 'language-server' | 'native-semantic' | 'formatter' | 'linter'

/** 角色型 provider 的角色（走各自角色的专用解析路径）。 */
export type RoleProviderRole = Exclude<ProviderRole, FeatureProviderRole>

/** 全部角色（运行时顺序固定，便于守卫与展示）。 */
export const PROVIDER_ROLES: readonly ProviderRole[] = Object.freeze([
  'language-server',
  'native-semantic',
  'formatter',
  'linter',
  'test',
  'debug-adapter',
  'debug-locator',
  'knowledge',
  'run',
  'build',
  'toolchain',
])

/** Feature 型角色。 */
export const FEATURE_PROVIDER_ROLES: readonly FeatureProviderRole[] = Object.freeze([
  'language-server',
  'native-semantic',
  'formatter',
  'linter',
])

/** 角色型角色。 */
export const ROLE_PROVIDER_ROLES: readonly RoleProviderRole[] = Object.freeze([
  'test',
  'debug-adapter',
  'debug-locator',
  'knowledge',
  'run',
  'build',
  'toolchain',
])

/** 一个 feature 的 id（由共享层 FeatureMap 编译期绑定）。 */
export type FeatureId = keyof FeatureMap

/** 带版本的 feature 引用（manifest 与 provider 声明共用）。 */
export interface FeatureRef {
  readonly id: FeatureId
  readonly version: number
}

/** provider 作用域。 */
export type ProviderScope = 'language' | 'workspace' | 'global'

/** 是否参与默认选择（不是自动启动开关；进程永远按需启动）。 */
export type ProviderAvailability = 'auto' | 'optIn'

/** 生命周期提示：进程永远按需启动；idle 由执行底座回收。 */
export interface ProviderActivation {
  readonly idleTimeoutMs?: number
  readonly lazy?: true
}

/** provider 公共元数据（所有角色共用）。 */
export interface ProviderBase {
  readonly id: ProviderId
  readonly role: ProviderRole
  readonly name: string
  readonly scope: ProviderScope
  /** `scope=language` 必填；其余 scope 忽略。 */
  readonly languages?: readonly LanguageId[]
  /** 默认 `auto`；`optIn` 只有被用户显式启用才参与。 */
  readonly availability?: ProviderAvailability
  /** 默认 0，越大越靠前。 */
  readonly priority?: number
  /** 相对 provider 包根的 JSON Schema 文件。 */
  readonly settingsSchema?: string
  readonly activation?: ProviderActivation
}

/** Feature 型 provider 描述符（由 Feature Resolver 按语言 + feature + 版本解析）。 */
export interface FeatureProviderDescriptor extends ProviderBase {
  readonly role: FeatureProviderRole
  readonly features: readonly FeatureRef[]
}

/** 角色型 provider 描述符（能力由各自角色契约定义，不填 FeatureRef）。 */
export interface RoleProviderDescriptor extends ProviderBase {
  readonly role: RoleProviderRole
  readonly capabilities: readonly string[]
}

/** 任一 provider 描述符。 */
export type ProviderDescriptor = FeatureProviderDescriptor | RoleProviderDescriptor

/** 角色型 provider 的稳定能力名（W0 冻结）。 */
export const ROLE_CAPABILITIES: Readonly<Record<RoleProviderRole, readonly string[]>> = Object.freeze({
  test: Object.freeze(['discover', 'run', 'rerunFailed']),
  'debug-adapter': Object.freeze([
    'attach',
    'launch',
    'conditionalBreakpoints',
    'hitCondition',
    'logPoints',
    'evaluate',
    'setVariable',
    'exceptionBreakpoints',
    'hotSwap',
  ]),
  'debug-locator': Object.freeze(['locate']),
  knowledge: Object.freeze(['docs', 'context']),
  run: Object.freeze(['templates', 'prepare', 'resolveArgv']),
  build: Object.freeze(['detect', 'projectModel', 'classpath', 'compile']),
  toolchain: Object.freeze(['resolve', 'inspect', 'install']),
})

/** 每次 provider 调用的上下文（W0 冻结）。 */
export interface ProviderCallContext {
  readonly root: string
  readonly languageId?: LanguageId
  readonly providerId: ProviderId
  readonly signal: AbortSignal
  readonly log: (level: 'debug' | 'info' | 'warn', message: string) => void
}

/** 判断角色是否 Feature 型。 */
export function isFeatureProviderRole(role: ProviderRole): role is FeatureProviderRole {
  return (FEATURE_PROVIDER_ROLES as readonly string[]).includes(role)
}

/** 判断角色是否角色型。 */
export function isRoleProviderRole(role: ProviderRole): role is RoleProviderRole {
  return (ROLE_PROVIDER_ROLES as readonly string[]).includes(role)
}

/** 判断值是否是已知角色。 */
export function isProviderRole(value: unknown): value is ProviderRole {
  return typeof value === 'string' && (PROVIDER_ROLES as readonly string[]).includes(value)
}

/**
 * 构造 canonical provider id。
 *
 * @throws 包 id / 包内 id 为空，或包含 `#` 时抛（接线错误要响亮）。
 */
export function makeProviderId(packId: string, localId: string): ProviderId {
  if (packId.trim() === '') throw new Error('provider id: pack id must be non-empty')
  if (localId.trim() === '') throw new Error('provider id: local id must be non-empty')
  if (packId.includes('#')) throw new Error(`provider id: pack id "${packId}" must not contain "#"`)
  if (localId.includes('#')) throw new Error(`provider id: local id "${localId}" must not contain "#"`)
  return `${packId}#${localId}`
}

/** 判断值是否是合法 canonical provider id。 */
export function isProviderId(value: unknown): value is ProviderId {
  if (typeof value !== 'string') return false
  const hash = value.indexOf('#')
  if (hash <= 0 || hash === value.length - 1) return false
  return value.indexOf('#', hash + 1) === -1
}

/** 拆 canonical provider id；非法时返回 undefined。 */
export function parseProviderId(id: string): { readonly packId: string; readonly localId: string } | undefined {
  if (!isProviderId(id)) return undefined
  const hash = id.indexOf('#')
  return { packId: id.slice(0, hash), localId: id.slice(hash + 1) }
}

/** 判断描述符是否 Feature 型（有 `features` 数组）。 */
export function isFeatureProviderDescriptor(
  descriptor: ProviderDescriptor,
): descriptor is FeatureProviderDescriptor {
  return isFeatureProviderRole(descriptor.role) && 'features' in descriptor
}

/** 判断描述符是否角色型（有 `capabilities` 数组）。 */
export function isRoleProviderDescriptor(descriptor: ProviderDescriptor): descriptor is RoleProviderDescriptor {
  return isRoleProviderRole(descriptor.role) && 'capabilities' in descriptor
}

/**
 * 校验 provider 公共元数据与角色专属字段的静态形状。
 *
 * 只做注册期能判断的纯数据检查；不调用任何 provider 钩子。
 *
 * @returns 第一处问题的人话；合法时 undefined。
 */
export function providerDescriptorProblem(descriptor: ProviderDescriptor): string | undefined {
  if (!isProviderId(descriptor.id)) return `provider id "${String(descriptor.id)}" is not a canonical "<pack>#<id>" id`
  if (!isProviderRole(descriptor.role)) return `provider "${descriptor.id}" has unknown role "${String(descriptor.role)}"`
  if (typeof descriptor.name !== 'string' || descriptor.name.trim() === '') {
    return `provider "${descriptor.id}" needs a non-empty name`
  }
  if (descriptor.scope !== 'language' && descriptor.scope !== 'workspace' && descriptor.scope !== 'global') {
    return `provider "${descriptor.id}" has unknown scope "${String(descriptor.scope)}"`
  }
  if (descriptor.scope === 'language') {
    if (!Array.isArray(descriptor.languages) || descriptor.languages.length === 0) {
      return `provider "${descriptor.id}" is language-scoped and must declare at least one language`
    }
    if (descriptor.languages.some((language) => typeof language !== 'string' || language.trim() === '')) {
      return `provider "${descriptor.id}" has an empty language id`
    }
  }
  if (descriptor.availability !== undefined && descriptor.availability !== 'auto' && descriptor.availability !== 'optIn') {
    return `provider "${descriptor.id}" has unknown availability "${String(descriptor.availability)}"`
  }
  if (descriptor.priority !== undefined && (typeof descriptor.priority !== 'number' || !Number.isFinite(descriptor.priority))) {
    return `provider "${descriptor.id}" has a non-finite priority`
  }
  if (descriptor.settingsSchema !== undefined && !isSafeRelativePath(descriptor.settingsSchema)) {
    return `provider "${descriptor.id}" settingsSchema must be a safe relative path`
  }
  if (descriptor.activation !== undefined) {
    const idle = descriptor.activation.idleTimeoutMs
    if (idle !== undefined && (typeof idle !== 'number' || !Number.isFinite(idle) || idle < 0)) {
      return `provider "${descriptor.id}" has an invalid activation.idleTimeoutMs`
    }
    if (descriptor.activation.lazy !== undefined && descriptor.activation.lazy !== true) {
      return `provider "${descriptor.id}" activation.lazy may only be true`
    }
  }
  if (isFeatureProviderRole(descriptor.role)) {
    if ('capabilities' in descriptor) {
      return `feature provider "${descriptor.id}" must not declare role capabilities`
    }
    if (!('features' in descriptor) || !Array.isArray(descriptor.features) || descriptor.features.length === 0) {
      return `feature provider "${descriptor.id}" must declare at least one feature`
    }
    const seen = new Set<string>()
    for (const feature of descriptor.features) {
      if (typeof feature.id !== 'string' || typeof feature.version !== 'number' || !Number.isInteger(feature.version) || feature.version < 1) {
        return `feature provider "${descriptor.id}" has an invalid feature reference`
      }
      const key = `${feature.id}@${feature.version}`
      if (seen.has(key)) return `feature provider "${descriptor.id}" declares ${key} twice`
      seen.add(key)
    }
  } else {
    if ('features' in descriptor) {
      return `role provider "${descriptor.id}" must not declare feature references`
    }
    if (!('capabilities' in descriptor) || !Array.isArray(descriptor.capabilities)) {
      return `role provider "${descriptor.id}" must declare a capabilities array`
    }
    const allowed = ROLE_CAPABILITIES[descriptor.role]
    for (const capability of descriptor.capabilities) {
      if (typeof capability !== 'string' || capability.trim() === '') {
        return `role provider "${descriptor.id}" has an empty capability`
      }
      if (!allowed.includes(capability)) {
        return `role provider "${descriptor.id}" declares unknown capability "${capability}" for role "${descriptor.role}"`
      }
    }
    if (new Set(descriptor.capabilities).size !== descriptor.capabilities.length) {
      return `role provider "${descriptor.id}" declares a capability twice`
    }
  }
  return undefined
}

/** 安全相对路径：非空、非绝对、不含 `..` 段、不含反斜杠。 */
export function isSafeRelativePath(path: string): boolean {
  if (typeof path !== 'string' || path.trim() === '') return false
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(path)) return false
  if (path.includes('\\')) return false
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}
