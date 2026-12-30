// v2 编辑器语言测试世界（不是测试文件）：假 v2 注册表 + 假 providers HTTP + 假 v2 Feature 桥。
//
// 旧测试用 `devtoolsEditor` 的 `languages()` / `languageService*` 假桥；W7 之后
// 编辑器 API 走 v2 注册表 + `GET /devtools-languages/providers` + `requestFeature`。
// 这里把三件外设收敛成可注入的测试替身，测试只关心行为。
import { installV2FeatureBridge, uninstallV2FeatureBridge } from '../../.scratch/client/client/editor/v2-features.js'
import { refreshEditorLanguages } from '../../.scratch/client/client/editor/editor-language.js'
import { setEditorLanguageRegistry } from '../../.scratch/client/client/editor/languages.js'
import { installFilesClient, uninstallFilesClient } from '../../.scratch/client/client/remote.js'

/** 旧编辑器 10 位能力位（全开）。 */
export const ALL_EDITOR_CAPABILITIES = Object.freeze({
  navigation: true,
  references: true,
  structure: true,
  diagnostics: true,
  runAnchors: false,
  hover: true,
  completion: true,
  declaration: true,
  typeDefinition: true,
  workspaceSymbols: true,
})

/** 能力位 → 对应 v2 Feature 列表（额外特性由调用方追加）。 */
export function featuresOfCapabilities(capabilities = ALL_EDITOR_CAPABILITIES, extra = []) {
  const features = []
  if (capabilities.navigation === true) features.push('definition')
  if (capabilities.references === true) features.push('references')
  if (capabilities.structure === true) features.push('documentSymbols')
  if (capabilities.diagnostics === true) features.push('diagnostics')
  if (capabilities.hover === true) features.push('hover')
  if (capabilities.completion === true) features.push('completion')
  if (capabilities.declaration === true) features.push('declaration')
  if (capabilities.typeDefinition === true) features.push('typeDefinition')
  if (capabilities.workspaceSymbols === true) features.push('workspaceSymbols')
  for (const id of extra) if (!features.includes(id)) features.push(id)
  return features
}

/** 一条 v2 `LanguageDescriptor`。 */
export function descriptorOf(id = 'probe', extensions = ['.probe']) {
  const normalizedExtensions = extensions.map((item) => (item.startsWith('.') ? item : `.${item}`))
  return { id, name: id, fileMatch: { extensions: normalizedExtensions } }
}

/** 造一个结构兼容 `EditorLanguageRegistry` 的假注册表。 */
export function createFakeRegistry(descriptors = []) {
  const languages = descriptors.map((item) =>
    item.fileMatch === undefined
      ? {
          id: item.id ?? item.languageId,
          name: item.name ?? item.id ?? item.languageId,
          fileMatch: { extensions: [...(item.extensions ?? ['.probe'])] },
        }
      : item,
  )
  const contributions = new Map()
  const listeners = new Set()
  const registry = {
    languages: () => languages.slice(),
    list: () => [...contributions.values()],
    get: (languageId) => contributions.get(languageId),
    resolveFile(file) {
      const normalized = String(file).replaceAll('\\', '/')
      const base = normalized.slice(normalized.lastIndexOf('/') + 1)
      const dot = base.lastIndexOf('.')
      const extension = dot > 0 ? base.slice(dot).toLowerCase() : undefined
      const descriptor = languages.find((item) => {
        if ((item.fileMatch.fileNames ?? []).includes(base)) return true
        return extension !== undefined && item.fileMatch.extensions.includes(extension)
      })
      if (descriptor === undefined) return {}
      const contribution = contributions.get(descriptor.id)
      return { descriptor, ...(contribution === undefined ? {} : { contribution }) }
    },
    loadSyntax: async () => undefined,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getRevision: () => 0,
    setContribution(languageId, contribution) {
      contributions.set(languageId, contribution)
    },
  }
  return registry
}

/** 一条 provider 投影（`GET /devtools-languages/providers` 的 providers[]）。 */
export function providerOf(languageId, features, overrides = {}) {
  const providerId = overrides.providerId ?? `${languageId}-pack#server`
  return {
    providerId,
    role: overrides.role ?? 'language-server',
    name: overrides.name ?? providerId,
    scope: overrides.scope ?? 'language',
    languages: overrides.languages ?? [languageId],
    availability: overrides.availability ?? 'auto',
    priority: overrides.priority ?? 1,
    ...(features === undefined
      ? {}
      : { features: features.map((id) => ({ id, version: overrides.version ?? 1 })) }),
    status: overrides.status ?? { state: 'registered', healthy: true },
  }
}

/** 由旧能力位描述造 provider 列表；`hasLanguageService=false` 时没有 provider。 */
export function providersOfDescriptor(descriptor) {
  if (descriptor.hasLanguageService === false) return []
  const features =
    descriptor.features ??
    featuresOfCapabilities(descriptor.capabilities ?? ALL_EDITOR_CAPABILITIES, descriptor.extraFeatures ?? [])
  const providers = [providerOf(descriptor.languageId ?? descriptor.id ?? 'probe', features)]
  if (descriptor.debug === true) {
    providers.push(
      providerOf(descriptor.languageId ?? descriptor.id ?? 'probe', undefined, {
        providerId: `${descriptor.languageId ?? descriptor.id ?? 'probe'}-pack#debug`,
        role: 'debug-adapter',
      }),
    )
  }
  return providers
}

/** 记录 GET `/devtools-languages/providers` 的假 fetch。 */
export function providerFetch(providers) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    return { ok: true, json: async () => ({ ok: true, providers }) }
  }
  impl.calls = calls
  return impl
}

/** 设置假 v2 注册表 + provider 目录（不装 v2 Feature 桥）。 */
export async function installLanguageWorld({ descriptors = [descriptorOf()], providers = [], root = '/w' } = {}) {
  const registry = createFakeRegistry(descriptors)
  setEditorLanguageRegistry(registry)
  if (root !== false) installWorkspaceRoot(root)
  const fetchImpl = providerFetch(providers)
  await refreshEditorLanguages({ fetchImpl })
  return { fetchImpl, registry }
}

/** 只刷新 provider 目录（注册表保持当前值）。 */
export async function refreshProviders(providers) {
  const fetchImpl = providerFetch(providers)
  await refreshEditorLanguages({ fetchImpl })
  return fetchImpl
}

/** 装 v2 Feature 桥：handler(params) → FeatureResult | undefined 或 Promise。 */
export function installFeatureBridge(handler) {
  const bridge = typeof handler === 'function' ? { requestFeature: handler } : handler
  installV2FeatureBridge(bridge)
  return bridge
}

/** 清空测试世界：注册表 / 桥 / provider 快照。 */
export async function clearLanguageWorld() {
  setEditorLanguageRegistry(undefined)
  uninstallV2FeatureBridge()
  uninstallFilesClient()
  await refreshEditorLanguages({ fetchImpl: providerFetch([]) })
}

/** 给 files 客户端装一个只回答 workspaceRoot 的远程面（API 请求需要工作区根）。 */
export function installWorkspaceRoot(root = '/w') {
  installFilesClient({
    workspaceRoot: async () => ({ ok: true, value: { root } }),
  })
}

/** 成功 FeatureResult。 */
export function featureOk(feature, value) {
  return { ok: true, feature, strategy: 'primary', providers: ['fake#provider'], value }
}

/** 业务失败 FeatureResult。 */
export function featureFailure(feature, message, code = 'provider-failed') {
  return { ok: false, feature, failure: { domain: 'feature', code, message } }
}
