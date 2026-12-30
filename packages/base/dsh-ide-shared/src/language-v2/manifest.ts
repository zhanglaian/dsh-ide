/**
 * Language Platform v2 —— 声明式 manifest schema v1、版本协商、权限矩阵与运行时对账。
 *
 * manifest 是插件页、设置页、能力发现、工作区配置与测试校验的声明式事实来源；
 * 运行时注册必须与它逐项一致。纯数据校验，零 IO。
 */
import type {
  FeatureRef,
  LanguageId,
  ProviderActivation,
  ProviderAvailability,
  ProviderDescriptor,
  ProviderId,
  ProviderRole,
  ProviderScope,
} from './ids.js'
import {
  FEATURE_PROVIDER_ROLES,
  ROLE_CAPABILITIES,
  isFeatureProviderRole,
  isProviderId,
  isProviderRole,
  isSafeRelativePath,
  makeProviderId,
  providerDescriptorProblem,
} from './ids.js'
import { featureDefinition, featureRefProblem } from './features.js'

/** 当前平台版本（manifest 的 minPlatformVersion 与它比较）。 */
export const PLATFORM_VERSION = '2.0.0'

/** 当前 manifest schema 版本。 */
export const MANIFEST_SCHEMA_VERSION = 1

/** 权限词表（v2.0 最小集）。 */
export type Permission = 'project.read' | 'process.exec' | 'external.read' | 'network'

/** 全部权限（顺序固定）。 */
export const PERMISSIONS: readonly Permission[] = Object.freeze([
  'project.read',
  'process.exec',
  'external.read',
  'network',
])

/** 权限 → 门控的宿主端口（W0 冻结的矩阵）。 */
export const PERMISSION_PORTS: Readonly<Record<Permission, readonly string[]>> = Object.freeze({
  'project.read': Object.freeze(['WorkspaceReadPort']),
  'process.exec': Object.freeze(['ExecutionPort']),
  'external.read': Object.freeze(['ExternalReadPort']),
  network: Object.freeze(['NetworkPort']),
})

/** 权限说明（插件页展示用；不是安全边界本身）。 */
export const PERMISSION_DESCRIPTIONS: Readonly<Record<Permission, string>> = Object.freeze({
  'project.read': '读取工作区文件、列目录、搜索项目事实（不含工作区外文件与写入）',
  'process.exec': '通过执行底座按声明的命令启动受管进程（由核心审批、记录、取消与回收）',
  'external.read': '读取工作区外受可信根/许可清单约束的只读文档或源码',
  network: '发起 provider 自己的 HTTP(S) 请求（如文档索引、包建议）',
})

/** manifest 里的语言声明。 */
export interface ManifestLanguage {
  readonly id: LanguageId
  readonly name: string
  readonly aliases?: readonly string[]
  readonly extensions: readonly string[]
  readonly fileNames?: readonly string[]
  readonly firstLine?: string
}

/** manifest 里的编辑器贡献声明（运行时贡献 id 必须与之一致）。 */
export interface ManifestEditor {
  readonly id: string
  readonly languageId: LanguageId
  readonly editing?: Readonly<Record<string, unknown>>
  readonly syntax?: boolean
  readonly snippets?: readonly string[]
  readonly structure?: boolean
  readonly embedded?: boolean
}

/** manifest 里的 provider 声明（`id` 是包内 key；canonical id 由 pack id 拼出）。 */
export interface ManifestProvider {
  readonly id: string
  readonly role: ProviderRole
  readonly name?: string
  readonly scope: ProviderScope
  readonly languages?: readonly LanguageId[]
  readonly features?: readonly FeatureRef[]
  readonly capabilities?: readonly string[]
  readonly availability?: ProviderAvailability
  readonly priority?: number
  readonly settingsSchema?: string
  readonly activation?: ProviderActivation
  readonly targetKinds?: readonly string[]
  readonly configSchema?: string
}

/** 一个语言包的 manifest（`dsh-pack.json` 或 `package.json` 的 `dsh.pack`）。 */
export interface DshPackManifest {
  readonly schemaVersion: number
  readonly minPlatformVersion: string
  readonly id: string
  readonly name?: string
  readonly languages?: readonly ManifestLanguage[]
  readonly editor?: readonly ManifestEditor[]
  readonly providers?: readonly ManifestProvider[]
  readonly permissions?: readonly Permission[]
}

/** 一条 manifest 问题。 */
export interface ManifestIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

/** manifest 校验结果。 */
export type ManifestValidationResult =
  | { readonly ok: true; readonly manifest: DshPackManifest }
  | { readonly ok: false; readonly issues: readonly ManifestIssue[] }

/** 解析 semver（major.minor.patch[-prerelease]）；非法返回 undefined。 */
export function parseSemver(
  value: string,
): { readonly major: number; readonly minor: number; readonly patch: number; readonly prerelease: readonly string[] } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(value)
  if (match === null) return undefined
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

/** 比较两个 semver；任一非法返回 undefined。 */
export function compareSemver(a: string, b: string): number | undefined {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left === undefined || right === undefined) return undefined
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const l = left.prerelease[index]
    const r = right.prerelease[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const ln = /^\d+$/u.test(l)
    const rn = /^\d+$/u.test(r)
    if (ln && rn) return Number(l) < Number(r) ? -1 : 1
    if (ln) return -1
    if (rn) return 1
    return l < r ? -1 : 1
  }
  return 0
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 校验 manifest 的结构、schema/平台版本、id 唯一性、feature/角色/权限与路径安全。
 *
 * 未知/过高的 manifest schema 或 feature 版本快速失败并给出可读原因。
 */
export function validateManifest(
  value: unknown,
  options: { readonly platformVersion?: string } = {},
): ManifestValidationResult {
  const issues: ManifestIssue[] = []
  const add = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, issues: [{ path: '', code: 'invalid-manifest', message: 'manifest must be a JSON object' }] }
  }
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    add(
      'schemaVersion',
      'schema-version-unsupported',
      `manifest schemaVersion ${String(record.schemaVersion)} is not supported (expected ${String(MANIFEST_SCHEMA_VERSION)})`,
    )
  }
  const platformVersion = options.platformVersion ?? PLATFORM_VERSION
  if (typeof record.minPlatformVersion !== 'string' || parseSemver(record.minPlatformVersion) === undefined) {
    add('minPlatformVersion', 'invalid-platform-version', 'minPlatformVersion must be a semver string')
  } else {
    const comparison = compareSemver(record.minPlatformVersion, platformVersion)
    if (comparison === undefined || comparison > 0) {
      add(
        'minPlatformVersion',
        'platform-version-unsupported',
        `manifest requires platform ${record.minPlatformVersion}, current platform is ${platformVersion}`,
      )
    }
  }
  if (!isNonEmptyString(record.id)) {
    add('id', 'invalid-pack-id', 'pack id must be a non-empty string')
  } else if (record.id.includes('#')) {
    add('id', 'invalid-pack-id', 'pack id must not contain "#"')
  }
  if (record.name !== undefined && typeof record.name !== 'string') {
    add('name', 'invalid-name', 'name must be a string')
  }

  const languageIds = new Set<string>()
  const extensions = new Map<string, string>()
  if (record.languages !== undefined) {
    if (!Array.isArray(record.languages)) {
      add('languages', 'invalid-languages', 'languages must be an array')
    } else {
      record.languages.forEach((entry, index) => {
        const path = `languages[${String(index)}]`
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          add(path, 'invalid-language', 'language must be an object')
          return
        }
        const language = entry as Record<string, unknown>
        if (!isNonEmptyString(language.id)) add(`${path}.id`, 'invalid-language-id', 'language id must be a non-empty string')
        else if (languageIds.has(language.id)) add(`${path}.id`, 'duplicate-language-id', `language "${language.id}" is declared twice`)
        else languageIds.add(language.id)
        if (!isNonEmptyString(language.name)) add(`${path}.name`, 'invalid-language-name', 'language name must be a non-empty string')
        if (language.aliases !== undefined && !isStringArray(language.aliases)) {
          add(`${path}.aliases`, 'invalid-aliases', 'aliases must be an array of strings')
        }
        if (!isStringArray(language.extensions) || language.extensions.length === 0) {
          add(`${path}.extensions`, 'invalid-extensions', 'extensions must be a non-empty array of strings')
        } else {
          for (const extension of language.extensions) {
            if (!/^\.[a-z0-9][a-z0-9+_-]*$/u.test(extension)) {
              add(`${path}.extensions`, 'invalid-extension', `extension "${extension}" must be lowercase and start with "."`)
            }
            const owner = extensions.get(extension)
            if (owner !== undefined) {
              add(`${path}.extensions`, 'duplicate-extension', `extension "${extension}" is already claimed by language "${owner}"`)
            } else {
              extensions.set(extension, String(language.id))
            }
          }
        }
        if (language.fileNames !== undefined && (!isStringArray(language.fileNames) || language.fileNames.some((name) => name.trim() === ''))) {
          add(`${path}.fileNames`, 'invalid-file-names', 'fileNames must be an array of non-empty strings')
        }
        if (language.firstLine !== undefined && typeof language.firstLine !== 'string') {
          add(`${path}.firstLine`, 'invalid-first-line', 'firstLine must be a string')
        }
      })
    }
  }

  const editorIds = new Set<string>()
  if (record.editor !== undefined) {
    if (!Array.isArray(record.editor)) {
      add('editor', 'invalid-editor', 'editor must be an array')
    } else {
      record.editor.forEach((entry, index) => {
        const path = `editor[${String(index)}]`
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          add(path, 'invalid-editor', 'editor contribution must be an object')
          return
        }
        const editor = entry as Record<string, unknown>
        if (!isNonEmptyString(editor.id)) add(`${path}.id`, 'invalid-editor-id', 'editor id must be a non-empty string')
        else if (editorIds.has(editor.id)) add(`${path}.id`, 'duplicate-editor-id', `editor contribution "${editor.id}" is declared twice`)
        else editorIds.add(editor.id)
        if (!isNonEmptyString(editor.languageId)) {
          add(`${path}.languageId`, 'invalid-editor-language', 'editor languageId must be a non-empty string')
        } else if (!languageIds.has(editor.languageId)) {
          add(`${path}.languageId`, 'unknown-editor-language', `editor language "${editor.languageId}" is not declared in languages`)
        }
        if (editor.syntax !== undefined && typeof editor.syntax !== 'boolean') {
          add(`${path}.syntax`, 'invalid-editor-syntax', 'syntax must be a boolean')
        }
        if (editor.snippets !== undefined) {
          if (!isStringArray(editor.snippets)) add(`${path}.snippets`, 'invalid-snippets', 'snippets must be an array of paths')
          else {
            for (const snippet of editor.snippets) {
              if (!isSafeRelativePath(snippet)) add(`${path}.snippets`, 'invalid-snippet-path', `snippet path "${snippet}" must be a safe relative path`)
            }
          }
        }
        if (editor.editing !== undefined && (typeof editor.editing !== 'object' || editor.editing === null || Array.isArray(editor.editing))) {
          add(`${path}.editing`, 'invalid-editing', 'editing must be an object')
        }
        for (const key of ['structure', 'embedded'] as const) {
          if (editor[key] !== undefined && typeof editor[key] !== 'boolean') {
            add(`${path}.${key}`, `invalid-editor-${key}`, `${key} must be a boolean`)
          }
        }
      })
    }
  }

  const providerIds = new Set<string>()
  if (record.providers !== undefined) {
    if (!Array.isArray(record.providers)) {
      add('providers', 'invalid-providers', 'providers must be an array')
    } else {
      record.providers.forEach((entry, index) => {
        const path = `providers[${String(index)}]`
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          add(path, 'invalid-provider', 'provider must be an object')
          return
        }
        const provider = entry as Record<string, unknown>
        if (!isNonEmptyString(provider.id)) add(`${path}.id`, 'invalid-provider-id', 'provider id must be a non-empty string')
        else if (provider.id.includes('#')) add(`${path}.id`, 'invalid-provider-id', 'provider id must not contain "#"')
        else if (providerIds.has(provider.id)) add(`${path}.id`, 'duplicate-provider-id', `provider "${provider.id}" is declared twice`)
        else providerIds.add(provider.id)
        if (!isProviderRole(provider.role)) {
          add(`${path}.role`, 'unknown-provider-role', `unknown provider role "${String(provider.role)}"`)
        }
        if (provider.scope !== 'language' && provider.scope !== 'workspace' && provider.scope !== 'global') {
          add(`${path}.scope`, 'unknown-provider-scope', `unknown provider scope "${String(provider.scope)}"`)
        }
        if (provider.name !== undefined && typeof provider.name !== 'string') {
          add(`${path}.name`, 'invalid-provider-name', 'provider name must be a string')
        }
        if (provider.scope === 'language') {
          if (!isStringArray(provider.languages) || provider.languages.length === 0) {
            add(`${path}.languages`, 'missing-provider-languages', 'language-scoped provider must declare at least one language')
          } else {
            for (const language of provider.languages) {
              if (!languageIds.has(language)) {
                add(`${path}.languages`, 'unknown-provider-language', `provider language "${language}" is not declared in languages`)
              }
            }
          }
        } else if (provider.languages !== undefined && !isStringArray(provider.languages)) {
          add(`${path}.languages`, 'invalid-provider-languages', 'languages must be an array of strings')
        }
        if (provider.availability !== undefined && provider.availability !== 'auto' && provider.availability !== 'optIn') {
          add(`${path}.availability`, 'invalid-availability', 'availability must be "auto" or "optIn"')
        }
        if (provider.priority !== undefined && (typeof provider.priority !== 'number' || !Number.isFinite(provider.priority))) {
          add(`${path}.priority`, 'invalid-priority', 'priority must be a finite number')
        }
        for (const key of ['settingsSchema', 'configSchema'] as const) {
          const schemaPath = provider[key]
          if (schemaPath !== undefined && (typeof schemaPath !== 'string' || !isSafeRelativePath(schemaPath))) {
            add(`${path}.${key}`, 'invalid-schema-path', `${key} must be a safe relative path`)
          }
        }
        if (provider.activation !== undefined) {
          if (typeof provider.activation !== 'object' || provider.activation === null || Array.isArray(provider.activation)) {
            add(`${path}.activation`, 'invalid-activation', 'activation must be an object')
          } else {
            const activation = provider.activation as Record<string, unknown>
            if (activation.idleTimeoutMs !== undefined && (typeof activation.idleTimeoutMs !== 'number' || !Number.isFinite(activation.idleTimeoutMs) || activation.idleTimeoutMs < 0)) {
              add(`${path}.activation.idleTimeoutMs`, 'invalid-idle-timeout', 'idleTimeoutMs must be a non-negative number')
            }
            if (activation.lazy !== undefined && activation.lazy !== true) {
              add(`${path}.activation.lazy`, 'invalid-lazy', 'lazy may only be true')
            }
          }
        }
        if (isProviderRole(provider.role)) {
          const providerRole = provider.role
          if (isFeatureProviderRole(providerRole)) {
            if (!Array.isArray(provider.features) || provider.features.length === 0) {
              add(`${path}.features`, 'missing-provider-features', 'feature provider must declare at least one feature')
            } else {
              const seen = new Set<string>()
              provider.features.forEach((feature, featureIndex) => {
                const featurePath = `${path}.features[${String(featureIndex)}]`
                if (typeof feature !== 'object' || feature === null || Array.isArray(feature)) {
                  add(featurePath, 'invalid-feature-ref', 'feature reference must be an object')
                  return
                }
                const ref = feature as Record<string, unknown>
                if (typeof ref.id !== 'string' || typeof ref.version !== 'number' || !Number.isInteger(ref.version) || ref.version < 1) {
                  add(featurePath, 'invalid-feature-ref', 'feature reference needs a string id and positive integer version')
                  return
                }
                const key = `${ref.id}@${String(ref.version)}`
                if (seen.has(key)) add(featurePath, 'duplicate-feature-ref', `feature ${key} is declared twice`)
                seen.add(key)
                const problem = featureRefProblem({ id: ref.id as FeatureRef['id'], version: ref.version })
                if (problem !== undefined) add(featurePath, 'feature-version-unsupported', problem)
                const definition = featureDefinition(ref.id, ref.version)
                if (definition !== undefined && !definition.providerRoles.includes(providerRole)) {
                  add(featurePath, 'feature-role-mismatch', `role "${providerRole}" may not provide feature "${ref.id}"`)
                }
              })
            }
            if (provider.capabilities !== undefined) {
              add(`${path}.capabilities`, 'unexpected-capabilities', 'feature providers declare features, not role capabilities')
            }
          } else {
            if (provider.features !== undefined) {
              add(`${path}.features`, 'unexpected-features', 'role providers declare capabilities, not features')
            }
            if (!isStringArray(provider.capabilities)) {
              add(`${path}.capabilities`, 'missing-provider-capabilities', 'role provider must declare a capabilities array')
            } else {
              const allowed = ROLE_CAPABILITIES[providerRole]
              for (const capability of provider.capabilities) {
                if (!allowed.includes(capability)) {
                  add(`${path}.capabilities`, 'unknown-role-capability', `role "${providerRole}" has no capability "${capability}"`)
                }
              }
              if (new Set(provider.capabilities).size !== provider.capabilities.length) {
                add(`${path}.capabilities`, 'duplicate-role-capability', 'capabilities must not repeat')
              }
            }
          }
        }
        if (provider.targetKinds !== undefined && !isStringArray(provider.targetKinds)) {
          add(`${path}.targetKinds`, 'invalid-target-kinds', 'targetKinds must be an array of strings')
        }
      })
    }
  }

  if (record.permissions !== undefined) {
    if (!Array.isArray(record.permissions)) {
      add('permissions', 'invalid-permissions', 'permissions must be an array')
    } else {
      const seen = new Set<string>()
      record.permissions.forEach((permission, index) => {
        const path = `permissions[${String(index)}]`
        if (typeof permission !== 'string' || !(PERMISSIONS as readonly string[]).includes(permission)) {
          add(path, 'unknown-permission', `unknown permission "${String(permission)}"`)
          return
        }
        if (seen.has(permission)) add(path, 'duplicate-permission', `permission "${permission}" is declared twice`)
        seen.add(permission)
      })
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, manifest: value as DshPackManifest }
}

/** 一个 provider 的协商结果。 */
export interface ManifestProviderNegotiation {
  readonly providerId: ProviderId
  readonly localId: string
  readonly available: boolean
  readonly reason?: string
}

/** manifest 版本协商结果。 */
export interface ManifestNegotiation {
  readonly ok: boolean
  readonly issues: readonly ManifestIssue[]
  readonly providers: readonly ManifestProviderNegotiation[]
}

/**
 * 版本协商：校验 manifest 并给出每个 provider 的可用性。
 *
 * 未知/过高的 feature 版本会让对应 provider 明确不可用并说明原因；manifest 本身
 * 不合法时整体失败。
 */
export function negotiateManifest(
  manifest: DshPackManifest,
  options: { readonly platformVersion?: string } = {},
): ManifestNegotiation {
  const validation = validateManifest(manifest, options)
  if (!validation.ok) return { ok: false, issues: validation.issues, providers: [] }
  const providers: ManifestProviderNegotiation[] = []
  for (const provider of manifest.providers ?? []) {
    const providerId = makeProviderId(manifest.id, provider.id)
    let reason: string | undefined
    if (isFeatureProviderRole(provider.role)) {
      for (const ref of provider.features ?? []) {
        const problem = featureRefProblem(ref)
        if (problem !== undefined) {
          reason = problem
          break
        }
      }
    }
    providers.push({
      providerId,
      localId: provider.id,
      available: reason === undefined,
      ...(reason === undefined ? {} : { reason }),
    })
  }
  return { ok: true, issues: [], providers }
}

/** 运行时注册视图（宿主侧语言 / 编辑器 / provider 注册表）。 */
export interface RuntimeManifestView {
  readonly languages: readonly { readonly id: LanguageId }[]
  readonly editors: readonly { readonly id: string; readonly languageId: LanguageId }[]
  readonly providers: readonly ProviderDescriptor[]
}

/** manifest 与运行时注册的对账结果。 */
export interface ManifestReconciliation {
  readonly ok: boolean
  readonly issues: readonly ManifestIssue[]
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const set = new Set(left)
  return right.every((item) => set.has(item))
}

/**
 * 对账 manifest 与运行时注册：id 集合必须完全一致，角色/语言/feature/能力必须匹配。
 *
 * 任一侧缺少、重复或未知都返回可读问题；不静默忽略。
 */
export function reconcileManifest(manifest: DshPackManifest, runtime: RuntimeManifestView): ManifestReconciliation {
  const issues: ManifestIssue[] = []
  const add = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message })
  }
  const manifestLanguages = (manifest.languages ?? []).map((language) => language.id)
  const runtimeLanguages = runtime.languages.map((language) => language.id)
  const manifestLanguageSet = new Set(manifestLanguages)
  const runtimeLanguageSet = new Set(runtimeLanguages)
  for (const language of manifestLanguages) {
    if (!runtimeLanguageSet.has(language)) add('languages', 'missing-runtime-language', `manifest language "${language}" was not registered at runtime`)
  }
  for (const language of runtimeLanguages) {
    if (!manifestLanguageSet.has(language)) add('languages', 'unknown-runtime-language', `runtime language "${language}" is not declared in the manifest`)
  }
  if (new Set(runtimeLanguages).size !== runtimeLanguages.length) {
    add('languages', 'duplicate-runtime-language', 'runtime registered a language id twice')
  }

  const manifestEditors = manifest.editor ?? []
  const manifestEditorById = new Map(manifestEditors.map((editor) => [editor.id, editor]))
  const runtimeEditorById = new Map(runtime.editors.map((editor) => [editor.id, editor]))
  if (runtimeEditorById.size !== runtime.editors.length) {
    add('editor', 'duplicate-runtime-editor', 'runtime registered an editor contribution id twice')
  }
  for (const editor of manifestEditors) {
    const actual = runtimeEditorById.get(editor.id)
    if (actual === undefined) {
      add('editor', 'missing-runtime-editor', `manifest editor contribution "${editor.id}" was not registered at runtime`)
    } else if (actual.languageId !== editor.languageId) {
      add('editor', 'editor-language-mismatch', `editor contribution "${editor.id}" targets "${actual.languageId}" but manifest declares "${editor.languageId}"`)
    }
  }
  for (const editor of runtime.editors) {
    if (!manifestEditorById.has(editor.id)) {
      add('editor', 'unknown-runtime-editor', `runtime editor contribution "${editor.id}" is not declared in the manifest`)
    }
  }

  const manifestProviderById = new Map((manifest.providers ?? []).map((provider) => [makeProviderId(manifest.id, provider.id), provider]))
  const runtimeProviderById = new Map(runtime.providers.map((provider) => [provider.id, provider]))
  if (runtimeProviderById.size !== runtime.providers.length) {
    add('providers', 'duplicate-runtime-provider', 'runtime registered a provider id twice')
  }
  for (const [providerId, declared] of manifestProviderById) {
    const actual = runtimeProviderById.get(providerId)
    if (actual === undefined) {
      add('providers', 'missing-runtime-provider', `manifest provider "${providerId}" was not registered at runtime`)
      continue
    }
    if (actual.role !== declared.role) {
      add('providers', 'provider-role-mismatch', `provider "${providerId}" registered role "${actual.role}" but manifest declares "${declared.role}"`)
      continue
    }
    if (actual.scope !== declared.scope) {
      add('providers', 'provider-scope-mismatch', `provider "${providerId}" registered scope "${actual.scope}" but manifest declares "${declared.scope}"`)
    }
    if (declared.scope === 'language') {
      const declaredLanguages = declared.languages ?? []
      const actualLanguages = actual.languages ?? []
      if (!sameSet(declaredLanguages, actualLanguages)) {
        add('providers', 'provider-languages-mismatch', `provider "${providerId}" languages do not match the manifest`)
      }
    }
    if (isFeatureProviderRole(declared.role) && 'features' in actual) {
      const declaredFeatures = (declared.features ?? []).map((ref) => `${ref.id}@${String(ref.version)}`)
      const actualFeatures = actual.features.map((ref) => `${ref.id}@${String(ref.version)}`)
      if (!sameSet(declaredFeatures, actualFeatures)) {
        add('providers', 'provider-features-mismatch', `provider "${providerId}" features do not match the manifest`)
      }
    }
    if (!isFeatureProviderRole(declared.role) && 'capabilities' in actual) {
      if (!sameSet(declared.capabilities ?? [], actual.capabilities)) {
        add('providers', 'provider-capabilities-mismatch', `provider "${providerId}" capabilities do not match the manifest`)
      }
    }
  }
  for (const providerId of runtimeProviderById.keys()) {
    if (!manifestProviderById.has(providerId)) {
      add('providers', 'unknown-runtime-provider', `runtime provider "${providerId}" is not declared in the manifest`)
    }
  }
  return { ok: issues.length === 0, issues }
}



/** 只对账宿主侧（语言 + provider）；编辑器贡献由客户端侧单独对账。 */
export function reconcileHostManifest(
  manifest: DshPackManifest,
  runtime: { readonly languages: readonly { readonly id: LanguageId }[]; readonly providers: readonly ProviderDescriptor[] },
): ManifestReconciliation {
  const issues: ManifestIssue[] = []
  const add = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message })
  }
  const manifestLanguages = (manifest.languages ?? []).map((language) => language.id)
  const runtimeLanguages = runtime.languages.map((language) => language.id)
  const manifestLanguageSet = new Set(manifestLanguages)
  const runtimeLanguageSet = new Set(runtimeLanguages)
  for (const language of manifestLanguages) {
    if (!runtimeLanguageSet.has(language)) add('languages', 'missing-runtime-language', `manifest language "${language}" was not registered at runtime`)
  }
  for (const language of runtimeLanguages) {
    if (!manifestLanguageSet.has(language)) add('languages', 'unknown-runtime-language', `runtime language "${language}" is not declared in the manifest`)
  }
  if (new Set(runtimeLanguages).size !== runtimeLanguages.length) {
    add('languages', 'duplicate-runtime-language', 'runtime registered a language id twice')
  }
  const manifestProviderById = new Map((manifest.providers ?? []).map((provider) => [makeProviderId(manifest.id, provider.id), provider]))
  const runtimeProviderById = new Map(runtime.providers.map((provider) => [provider.id, provider]))
  if (runtimeProviderById.size !== runtime.providers.length) {
    add('providers', 'duplicate-runtime-provider', 'runtime registered a provider id twice')
  }
  for (const [providerId, declared] of manifestProviderById) {
    const actual = runtimeProviderById.get(providerId)
    if (actual === undefined) {
      add('providers', 'missing-runtime-provider', `manifest provider "${providerId}" was not registered at runtime`)
      continue
    }
    if (actual.role !== declared.role) {
      add('providers', 'provider-role-mismatch', `provider "${providerId}" registered role "${actual.role}" but manifest declares "${declared.role}"`)
      continue
    }
    if (actual.scope !== declared.scope) {
      add('providers', 'provider-scope-mismatch', `provider "${providerId}" registered scope "${actual.scope}" but manifest declares "${declared.scope}"`)
    }
    if (declared.scope === 'language') {
      if (!sameSet(declared.languages ?? [], actual.languages ?? [])) {
        add('providers', 'provider-languages-mismatch', `provider "${providerId}" languages do not match the manifest`)
      }
    }
    if (isFeatureProviderRole(declared.role) && 'features' in actual) {
      const declaredFeatures = (declared.features ?? []).map((ref) => `${ref.id}@${String(ref.version)}`)
      const actualFeatures = actual.features.map((ref) => `${ref.id}@${String(ref.version)}`)
      if (!sameSet(declaredFeatures, actualFeatures)) {
        add('providers', 'provider-features-mismatch', `provider "${providerId}" features do not match the manifest`)
      }
    }
    if (!isFeatureProviderRole(declared.role) && 'capabilities' in actual) {
      if (!sameSet(declared.capabilities ?? [], actual.capabilities)) {
        add('providers', 'provider-capabilities-mismatch', `provider "${providerId}" capabilities do not match the manifest`)
      }
    }
  }
  for (const providerId of runtimeProviderById.keys()) {
    if (!manifestProviderById.has(providerId)) {
      add('providers', 'unknown-runtime-provider', `runtime provider "${providerId}" is not declared in the manifest`)
    }
  }
  return { ok: issues.length === 0, issues }
}

/** 只对账编辑器贡献（客户端侧用；不要求客户端知道语言/provider 注册表）。 */
export function reconcileEditorManifest(
  manifest: DshPackManifest,
  editors: readonly { readonly id: string; readonly languageId: LanguageId }[],
): ManifestReconciliation {
  const issues: ManifestIssue[] = []
  const add = (path: string, code: string, message: string): void => {
    issues.push({ path, code, message })
  }
  const declared = new Map((manifest.editor ?? []).map((editor) => [editor.id, editor]))
  const actual = new Map(editors.map((editor) => [editor.id, editor]))
  if (actual.size !== editors.length) add('editor', 'duplicate-runtime-editor', 'runtime registered an editor contribution id twice')
  for (const [id, editor] of declared) {
    const runtime = actual.get(id)
    if (runtime === undefined) {
      add('editor', 'missing-runtime-editor', `manifest editor contribution "${id}" was not registered at runtime`)
    } else if (runtime.languageId !== editor.languageId) {
      add('editor', 'editor-language-mismatch', `editor contribution "${id}" targets "${runtime.languageId}" but manifest declares "${editor.languageId}"`)
    }
  }
  for (const id of actual.keys()) {
    if (!declared.has(id)) add('editor', 'unknown-runtime-editor', `runtime editor contribution "${id}" is not declared in the manifest`)
  }
  return { ok: issues.length === 0, issues }
}

/** 由 manifest 声明构造 canonical provider 描述符（运行时实现另绑）。 */
export function manifestProviderDescriptor(manifest: DshPackManifest, provider: ManifestProvider): ProviderDescriptor {
  const base = {
    id: makeProviderId(manifest.id, provider.id),
    role: provider.role,
    name: provider.name ?? provider.id,
    scope: provider.scope,
    ...(provider.languages === undefined ? {} : { languages: provider.languages }),
    ...(provider.availability === undefined ? {} : { availability: provider.availability }),
    ...(provider.priority === undefined ? {} : { priority: provider.priority }),
    ...(provider.settingsSchema === undefined ? {} : { settingsSchema: provider.settingsSchema }),
    ...(provider.activation === undefined ? {} : { activation: provider.activation }),
  }
  if (isFeatureProviderRole(provider.role)) {
    return { ...base, role: provider.role, features: provider.features ?? [] }
  }
  return { ...base, role: provider.role, capabilities: provider.capabilities ?? [] }
}

/** 校验一个 provider 描述符是否与 manifest 声明一致（单条便捷入口）。 */
export function providerMatchesManifest(
  manifest: DshPackManifest,
  descriptor: ProviderDescriptor,
): string | undefined {
  const declared = (manifest.providers ?? []).find((provider) => makeProviderId(manifest.id, provider.id) === descriptor.id)
  if (declared === undefined) return `provider "${descriptor.id}" is not declared in manifest "${manifest.id}"`
  const problem = providerDescriptorProblem(descriptor)
  if (problem !== undefined) return problem
  if (descriptor.role !== declared.role) return `provider "${descriptor.id}" role mismatch`
  if (descriptor.scope !== declared.scope) return `provider "${descriptor.id}" scope mismatch`
  if (declared.scope === 'language' && !sameSet(declared.languages ?? [], descriptor.languages ?? [])) {
    return `provider "${descriptor.id}" languages mismatch`
  }
  if (isFeatureProviderRole(declared.role) && 'features' in descriptor) {
    const declaredFeatures = (declared.features ?? []).map((ref) => `${ref.id}@${String(ref.version)}`)
    const actualFeatures = descriptor.features.map((ref) => `${ref.id}@${String(ref.version)}`)
    if (!sameSet(declaredFeatures, actualFeatures)) return `provider "${descriptor.id}" features mismatch`
  }
  if (!isFeatureProviderRole(declared.role) && 'capabilities' in descriptor) {
    if (!sameSet(declared.capabilities ?? [], descriptor.capabilities)) return `provider "${descriptor.id}" capabilities mismatch`
  }
  return undefined
}

/** manifest 声明的权限集合。 */
export function permissionsOf(manifest: DshPackManifest): readonly Permission[] {
  return manifest.permissions ?? []
}

/** 判断 manifest 是否声明了某权限。 */
export function hasPermission(manifest: DshPackManifest, permission: Permission): boolean {
  return (manifest.permissions ?? []).includes(permission)
}
