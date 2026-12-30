/**
 * W4 / W8：IDE 配置页的通用「语言服务」/「其它提供者与工具」节。
 *
 * ## 数据面
 *
 * - `GET /devtools-languages/providers`（同源、`credentials: 'same-origin'`、
 *   `cache: 'no-store'`）拿已注册 provider 的元数据、状态、设置 Schema 与
 *   全局层解析结果，以及可选的语言显示名表；
 * - `POST /devtools-languages/settings` 写全局层的完整新值。
 * - `GET /devtools-languages/artifacts` 读受管产物；`POST .../artifacts/install`
 *   与 `POST .../artifacts/cancel` 安装 / 取消（UI 不传 root，后端用当前工作区）。
 *
 * 端点由 `dsh-ide-languages` 宿主提供（W4）；本文件不 import 宿主实现，只按
 * HTTP 形状解析数据。读取失败降级为空列表 + 可读提示，不阻塞 IDE 配置页其它节；
 * 保存失败只在对应 provider 下显示错误，不改其它 provider 的本地值。
 *
 * ## UI
 *
 * - **IDE 配置只编辑全局设置**：没有全局 / 项目作用域切换，也不显示工作区地址；
 *   项目级禁用 / 启用与运行时状态由底部语言服务状态条负责；
 * - 配置页不读取 `/servers`、不调用重启 / 停止 / 日志端点，不在服务卡片里重复
 *   显示「已停止 / 重启 / 停止 / 查看日志」等运行态控件；
 * - 语言节不重复渲染分组标题；组件仍支持旧的按语言分组兜底视图（按语言域归并、
 *   默认收起），但 IDE 配置运行时已不再注册那个页面；
 * - 每个语言服务卡片提供「安装方式：自动 / 手动」开关（`installPolicy`，写当前
 *   全局层）；自动由 IDE 管理并自动安装，手动只用自定义路径且不自动下载。通用
 *   Schema 表单隐藏 `installPolicy`，避免两个入口；缺省时按路径是否非空推断模式；
 * - 服务标题行是启用开关；手动模式在安装方式下方直接给路径编辑器（目录选择、
 *   保存、清除）；其余字段收在默认折叠的「高级设置」里，调用
 *   `SchemaSettingsPanel`（字段完全由 Schema 扁平化驱动，不写专属字段）；
 * - 每个 provider 卡片内按 `providerId` 映射受管产物（仅展示 installable / 有 job /
 *   非 installed 的行）：缺失可安装、运行中显示进度并可取消、失败显示原因并可重试、
 *   已安装显示版本 / 路径、discover 只读；artifacts 端点失败时整块隐藏，不阻断设置；
 *   手动模式下隐藏受管产物状态（正在运行的任务除外）；有 running job 时按
 *   `artifactPollMs`（默认 1000ms）轮询并在卸载 / 结束后清理；
 * - 保存成功后用响应里的 `settings` 回填该 provider；服务端 issues
 *   映射到通用表单的 provider / 字段级错误键（`schemaSettingsErrorKeyOf`），失败按
 *   provider 隔离。
 *
 * 这是纯通用组件：不出现任何具体语言、provider 或工具名。
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type {
  ResolvedProviderSettings,
  SettingsSchema,
  SettingsSchemaIssue,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { localizeSettingsSchema } from '@zhangzhian/dsh-ide-shared/language-v2'
import {
  SchemaSettingsPanel,
  type SchemaSettingsLayer,
} from './schema-settings-form.js'
import {
  patchSettingsLayer,
  schemaSettingsErrorKeyOf,
  type ProviderSchemaSettingsInput,
  type SchemaSettingsFieldSource,
} from './schema-settings-model.js'
import {
  artifactKeyOf,
  cancelArtifact,
  installArtifact,
  loadArtifacts,
  loadAutoInstallPreference,
  normalizeProviderLanguages,
  providerRoleRankOf,
  saveAutoInstallPreference,
  type ArtifactCancelResult,
  type ArtifactInstallResult,
  type ArtifactListResult,
  type ArtifactState,
  type ArtifactView,
  type AutoInstallPreferenceResult,
  type ProviderLanguageName,
  type ProviderSettingsGroup,
} from './language-center.js'
import {
  AutoInstallPreferenceController,
  type AutoInstallPreferenceInit,
} from './auto-install.js'
import { currentLocale, t, tOptional, translateInNamespace } from './locale/index.js'
import { languageConfigGroupsOf } from './language-config.js'
import { requestDirectoryPick } from './project-config/directory-dialog.js'
import { PROVIDER_SETTINGS_CSS } from './provider-settings-styles.js'
import {
  IconFolderOutline16,
  IconOutputOutline16,
  IconRefreshOutline16,
  IconStopFill16,
} from './icons.js'

export * from './language-center.js'

/** 宿主 Provider 列表路由（与 `dsh-ide-languages` 的 settings-endpoint 一致）。 */
export const LANGUAGE_PROVIDERS_ROUTE = '/devtools-languages/providers'

/** 宿主 Provider 设置写入路由。 */
export const LANGUAGE_SETTINGS_ROUTE = '/devtools-languages/settings'

/** 设置请求的工作区范围：显式 root 或当前会话 id（由宿主解析到会话工作区根）。 */
export interface ProviderSettingsScopeQuery {
  readonly root?: string
  readonly sessionId?: string
}

// ────────────────────────────── 数据形状 ──────────────────────────────

/** provider 状态摘要（宿主只下发这三项 + 可选错误码）。 */
export interface ProviderSettingsStatus {
  readonly state: string
  readonly healthy: boolean
  readonly lastErrorCode?: string
}

/** 宿主列表里的单个 provider（客户端归一后的形状）。 */
export interface ProviderSettingsProvider {
  readonly providerId: string
  readonly role: string
  readonly name: string
  readonly scope: string
  readonly languages?: readonly string[]
  readonly availability?: string
  readonly priority?: number
  readonly features?: readonly { readonly id: string; readonly version: number }[]
  readonly capabilities?: readonly string[]
  readonly status: ProviderSettingsStatus
  readonly settingsSchema?: SettingsSchema
  readonly settings: ResolvedProviderSettings
}

/** `GET /devtools-languages/providers` 的读取结果。 */
export type ProviderSettingsLoadResult =
  | {
      readonly ok: true
      readonly providers: readonly ProviderSettingsProvider[]
      /** 宿主可选下发的顶层语言显示名表（`{ id, name }`）。 */
      readonly languages?: readonly ProviderLanguageName[]
    }
  | { readonly ok: false; readonly providers: readonly []; readonly message: string }

/** `POST /devtools-languages/settings` 的保存结果。 */
export type ProviderSettingsSaveResult =
  | { readonly ok: true; readonly settings: ResolvedProviderSettings }
  | {
      readonly ok: false
      readonly issues: readonly SettingsSchemaIssue[]
      readonly message: string
    }

export type ProviderSettingsFetcher = typeof fetch

// ────────────────────────────── 归一 / 映射 ──────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {}
  try {
    return structuredClone(value) as Record<string, unknown>
  } catch {
    return { ...value }
  }
}

function stringArrayOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

function featuresOf(
  value: unknown,
): readonly { readonly id: string; readonly version: number }[] | undefined {
  if (!Array.isArray(value)) return undefined
  const features: { readonly id: string; readonly version: number }[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    if (typeof item['id'] !== 'string') continue
    if (typeof item['version'] !== 'number') continue
    features.push({ id: item['id'], version: item['version'] })
  }
  return features
}

function normalizeIssues(value: unknown): SettingsSchemaIssue[] {
  if (!Array.isArray(value)) return []
  const issues: SettingsSchemaIssue[] = []
  for (const issue of value) {
    if (!isRecord(issue)) continue
    issues.push({
      path: typeof issue['path'] === 'string' ? issue['path'] : '',
      message: typeof issue['message'] === 'string' ? issue['message'] : '',
    })
  }
  return issues
}

/** 归一宿主返回的设置解析结果；坏数据降级为「空值 + 空层」。 */
export function normalizeProviderSettingsValue(value: unknown): ResolvedProviderSettings {
  const record = isRecord(value) ? value : {}
  const layers = isRecord(record['layers']) ? record['layers'] : {}
  return {
    value: cloneRecord(record['value']),
    issues: normalizeIssues(record['issues']),
    layers: {
      defaults: cloneRecord(layers['defaults']),
      global: cloneRecord(layers['global']),
      project: cloneRecord(layers['project']),
    },
  }
}

/** 归一一个 provider 条目；缺 providerId 的条目直接丢弃。 */
export function normalizeProviderSettingsItem(value: unknown): ProviderSettingsProvider | undefined {
  if (!isRecord(value)) return undefined
  const providerIdValue = value['providerId']
  if (typeof providerIdValue !== 'string' || providerIdValue.trim() === '') return undefined
  const providerId = providerIdValue
  const statusRaw = isRecord(value['status']) ? value['status'] : {}
  const lastErrorCode =
    typeof statusRaw['lastErrorCode'] === 'string' ? statusRaw['lastErrorCode'] : undefined
  const status: ProviderSettingsStatus = {
    state: typeof statusRaw['state'] === 'string' ? statusRaw['state'] : 'unknown',
    healthy: statusRaw['healthy'] === true,
    ...(lastErrorCode === undefined ? {} : { lastErrorCode }),
  }
  const languages = stringArrayOf(value['languages'])
  const capabilities = stringArrayOf(value['capabilities'])
  const features = featuresOf(value['features'])
  const rawSchema = value['settingsSchema']
  const settingsSchema = isRecord(rawSchema) ? (rawSchema as unknown as SettingsSchema) : undefined
  const availability = typeof value['availability'] === 'string' ? value['availability'] : undefined
  const priority =
    typeof value['priority'] === 'number' && Number.isFinite(value['priority'])
      ? value['priority']
      : undefined
  const name =
    typeof value['name'] === 'string' && value['name'].trim() !== '' ? value['name'] : providerId
  return {
    providerId,
    role: typeof value['role'] === 'string' ? value['role'] : 'unknown',
    name,
    scope: typeof value['scope'] === 'string' ? value['scope'] : 'unknown',
    ...(languages === undefined ? {} : { languages }),
    ...(availability === undefined ? {} : { availability }),
    ...(priority === undefined ? {} : { priority }),
    ...(features === undefined ? {} : { features }),
    ...(capabilities === undefined ? {} : { capabilities }),
    status,
    ...(settingsSchema === undefined ? {} : { settingsSchema }),
    settings: normalizeProviderSettingsValue(value['settings']),
  }
}

/** 归一 `{ providers: [...] }` 形状的列表（也接受直接数组 / 其它坏数据）。 */
export function normalizeProviderSettingsList(value: unknown): ProviderSettingsProvider[] {
  const raw = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value['providers']) ? value['providers'] : []
  const providers: ProviderSettingsProvider[] = []
  for (const item of raw) {
    const normalized = normalizeProviderSettingsItem(item)
    if (normalized !== undefined) providers.push(normalized)
  }
  return providers
}

/**
 * 把宿主 provider 视图转成通用表单的输入（只取有 Schema 的 provider）。
 * 无 Schema 的 provider 由节内的只读列表显示「无可配置项」。
 */
export function providerSettingsFormInputsOf(
  providers: readonly ProviderSettingsProvider[],
  locale: string = currentLocale(),
): ProviderSchemaSettingsInput[] {
  const inputs: ProviderSchemaSettingsInput[] = []
  for (const provider of providers) {
    if (provider.settingsSchema === undefined) continue
    inputs.push({
      providerId: provider.providerId,
      name: provider.name,
      // installPolicy 由 provider 卡片上的「自动 / 手动」开关负责；通用表单隐藏它，
      // 避免同一项设置出现两个入口。保留原始层值，其它字段保存时不会丢掉它。
      schema: providerSettingsSchemaWithoutInstallPolicy(
        localizeSettingsSchema(provider.settingsSchema, locale),
      ),
      global: provider.settings.layers.global,
      project: provider.settings.layers.project,
    })
  }
  return inputs
}

/** 通用表单视图用的 Schema：语言服务的 `installPolicy` 由卡片级开关编辑。 */
function providerSettingsSchemaWithoutInstallPolicy(
  schema: SettingsSchema,
): SettingsSchema {
  if (schema.properties === undefined || !('installPolicy' in schema.properties)) return schema
  const properties: Record<string, SettingsSchema> = { ...schema.properties }
  delete properties['installPolicy']
  return { ...schema, properties, additionalProperties: true }
}

/** 取 Provider 在当前界面语言下的展示 Schema（只影响文案，不影响校验与存储）。 */
export function providerDisplaySchemaOf(
  provider: ProviderSettingsProvider,
  locale: string = currentLocale(),
): SettingsSchema | undefined {
  return provider.settingsSchema === undefined
    ? undefined
    : localizeSettingsSchema(provider.settingsSchema, locale)
}

/**
 * 卡片标题：语言服务 / 测试用 Schema 的本地化标题（例如「Java 语言服务」），
 * 其它工具保留宿主给的名称（例如 Ruff formatter），避免两个工具同名。
 */
export function providerDisplayNameOf(
  provider: ProviderSettingsProvider,
  locale: string = currentLocale(),
  schema: SettingsSchema | undefined = providerDisplaySchemaOf(provider, locale),
): string {
  if (
    (provider.role === 'language-server' || provider.role === 'test') &&
    typeof schema?.title === 'string' &&
    schema.title.trim() !== ''
  ) {
    return schema.title.trim()
  }
  return provider.name
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringAtPath(value: unknown, segments: readonly string[]): string | undefined {
  let current: unknown = value
  for (const segment of segments) {
    if (!isRecordValue(current) || !(segment in current)) return undefined
    current = current[segment]
  }
  return typeof current === 'string' ? current : undefined
}

/** 手动模式下有意义的路径字段定义（`binary.path` 与顶层 `*Path` 字符串）。 */
interface ProviderPathDefinition {
  readonly path: string
  readonly segments: readonly string[]
  readonly label: string
  readonly description: string | undefined
}

function providerPathDefinitionsOf(schema: SettingsSchema | undefined): ProviderPathDefinition[] {
  if (schema?.properties === undefined) return []
  const definitions: ProviderPathDefinition[] = []
  const binary = schema.properties['binary']
  const binaryPath = binary?.properties?.['path']
  if (binaryPath?.type === 'string') {
    definitions.push({
      path: 'binary.path',
      segments: ['binary', 'path'],
      label: binaryPath.title?.trim() || 'binary.path',
      description: binaryPath.description,
    })
  }
  for (const [key, child] of Object.entries(schema.properties)) {
    if (key === 'binary' || child.type !== 'string') continue
    if (!/Path$/u.test(key) && key !== 'path') continue
    definitions.push({
      path: key,
      segments: [key],
      label: child.title?.trim() || key,
      description: child.description,
    })
  }
  return definitions
}

function providerPathFieldRemoved(key: string, child: SettingsSchema): boolean {
  if (child.type !== 'string') return false
  return /Path$/u.test(key) || key === 'path'
}

/** 手动路径字段的展示模型（当前编辑层视角）。 */
export interface ProviderManualPathField extends ProviderPathDefinition {
  /** 当前层原始值；undefined = 当前层未覆盖，显示继承值。 */
  readonly layerValue: string | undefined
  /** 当前层可见的生效值（当前层覆盖 → 继承）。 */
  readonly effectiveValue: string
  /** 生效来源（项目覆盖 / 全局设置 / 默认 / 未设置）。 */
  readonly source: SchemaSettingsFieldSource
}

/**
 * 取一个语言服务在当前编辑层的手动路径字段。文案来自本地化 Schema，值来自当前层
 * 可见的生效值；auto 模式下这些路径不会用于解析，但手动切换后可直接编辑。
 */
export function providerManualPathFieldsOf(
  provider: ProviderSettingsProvider,
  layer: SchemaSettingsLayer,
  locale: string = currentLocale(),
): readonly ProviderManualPathField[] {
  if (provider.role !== 'language-server') return []
  const schema = providerDisplaySchemaOf(provider, locale)
  if (schema === undefined) return []
  const layers = provider.settings.layers
  const rawLayer = layer === 'project' ? layers.project : layers.global
  const effective = layer === 'project' ? provider.settings.value : providerValueForLayer(provider, layer)
  return providerPathDefinitionsOf(schema).map((definition) => {
    const layerValue = stringAtPath(rawLayer, definition.segments)
    const effectiveValue = stringAtPath(effective, definition.segments) ?? ''
    let source: SchemaSettingsFieldSource
    if (layerValue !== undefined) {
      source = layer === 'project' ? 'project' : 'global'
    } else if (layer === 'project' && stringAtPath(layers.global, definition.segments) !== undefined) {
      source = 'global'
    } else if (stringAtPath(layers.defaults, definition.segments) !== undefined) {
      source = 'default'
    } else {
      source = 'unset'
    }
    return {
      ...definition,
      layerValue,
      effectiveValue,
      source,
    }
  })
}

/** 当前层可见的 `enabled`（布尔）；schema 未声明时返回 undefined。 */
export function providerEnabledForLayer(
  provider: ProviderSettingsProvider,
  layer: SchemaSettingsLayer,
): boolean | undefined {
  const declared = provider.settingsSchema?.properties?.['enabled']
  if (declared?.type !== 'boolean') return undefined
  const value = layer === 'project' ? provider.settings.value : providerValueForLayer(provider, layer)
  return typeof value['enabled'] === 'boolean' ? value['enabled'] : undefined
}

/** 当前层的 `enabled` 原始覆盖；undefined = 继承。 */
export function providerEnabledLayerValueOf(
  provider: ProviderSettingsProvider,
  layer: SchemaSettingsLayer,
): boolean | undefined {
  const raw = layer === 'project' ? provider.settings.layers.project : provider.settings.layers.global
  return typeof raw['enabled'] === 'boolean' ? raw['enabled'] : undefined
}

/** 隐藏 `enabled`（卡片开关）后 Schema 是否仍声明 `installPolicy` 与路径字段。 */
function providerAdvancedSchemaOf(provider: ProviderSettingsProvider, locale: string): SettingsSchema | undefined {
  const source = providerDisplaySchemaOf(provider, locale)
  if (source?.properties === undefined) return source
  const removeTop = new Set<string>()
  if (source.properties['enabled']?.type === 'boolean') removeTop.add('enabled')
  let binary = source.properties['binary']
  const hasLanguagePolicy =
    provider.role === 'language-server' && source.properties['installPolicy'] !== undefined
  if (hasLanguagePolicy) {
    removeTop.add('installPolicy')
    if (binary?.properties !== undefined && 'path' in binary.properties) {
      const remaining = { ...binary.properties }
      delete remaining['path']
      if (Object.keys(remaining).length === 0) {
        removeTop.add('binary')
        binary = undefined
      } else {
        binary = { ...binary, properties: remaining, additionalProperties: true }
      }
    }
    for (const [key, child] of Object.entries(source.properties)) {
      if (key !== 'binary' && providerPathFieldRemoved(key, child)) removeTop.add(key)
    }
  }
  if (removeTop.size === 0) return source
  const properties: Record<string, SettingsSchema> = {}
  for (const [key, child] of Object.entries(source.properties)) {
    if (removeTop.has(key)) continue
    properties[key] = key === 'binary' && binary !== undefined ? binary : child
  }
  const required = (source.required ?? []).filter((key) => !removeTop.has(key))
  return {
    ...source,
    properties,
    ...(required.length === 0 ? {} : { required }),
    additionalProperties: true,
  }
}

/** 卡片内「高级设置」的表单输入：隐藏卡片上已经单独呈现的 enabled / 手动路径 / installPolicy。 */
export function providerAdvancedFormInputOf(
  provider: ProviderSettingsProvider,
  locale: string = currentLocale(),
): ProviderSchemaSettingsInput | undefined {
  if (provider.settingsSchema === undefined) return undefined
  const schema = providerAdvancedSchemaOf(provider, locale)
  if (schema === undefined || schema.properties === undefined) return undefined
  if (Object.keys(schema.properties).length === 0) return undefined
  return {
    providerId: provider.providerId,
    name: providerDisplayNameOf(provider, locale),
    schema,
    global: provider.settings.layers.global,
    project: provider.settings.layers.project,
  }
}

/** 统计 Schema 里可渲染的叶子字段数量（高级设置摘要用）。 */
export function providerAdvancedFieldCountOf(schema: SettingsSchema): number {
  if (schema.properties === undefined) return 0
  let count = 0
  for (const child of Object.values(schema.properties)) {
    if (child.type === 'object' || (child.type === undefined && child.properties !== undefined)) {
      count += providerAdvancedFieldCountOf(child)
    } else {
      count += 1
    }
  }
  return count
}

/** 产物标签的客户端本地化（第一方语言包按 `<statusLabelKey>.artifact.<id>.label` 约定）。 */
export function artifactDisplayLabelOf(artifact: ArtifactView): string {
  const packId = artifact.providerId.split('#')[0] ?? ''
  if (packId === '') return artifact.label
  const translated = translateInNamespace(
    `devtools-lang-${packId}`,
    `languageService.${packId}.artifact.${artifact.artifactId}.label`,
  )
  return translated ?? artifact.label
}

/** 语言服务的安装方式：自动（IDE 管理并自动安装）或手动（只用自定义路径）。 */
export type LanguageServiceInstallPolicyMode = 'auto' | 'manual'

/** `providerInstallPolicyOf` 的结果。 */
export interface LanguageServiceInstallPolicyState {
  readonly mode: LanguageServiceInstallPolicyMode
  /** true = 当前层已显式保存 `installPolicy`；false = 继承其它范围或按路径推断。 */
  readonly explicit: boolean
  /** 手动模式下仍为空的路径字段数；自动模式恒为 0。 */
  readonly missingPathCount: number
}

/**
 * 取「当前编辑层」对应的生效值：项目层用解析结果；全局层用 defaults + global。
 * 仅用于读取顶层开关与路径字段；嵌套对象（binary）做浅合并。
 */
function providerValueForLayer(
  provider: ProviderSettingsProvider,
  layer: SchemaSettingsLayer,
): Readonly<Record<string, unknown>> {
  if (layer === 'project') return provider.settings.value
  const defaults = provider.settings.layers.defaults
  const global = provider.settings.layers.global
  const value: Record<string, unknown> = { ...defaults, ...global }
  const defaultBinary = isRecord(defaults['binary']) ? defaults['binary'] : undefined
  const globalBinary = isRecord(global['binary']) ? global['binary'] : undefined
  if (defaultBinary !== undefined || globalBinary !== undefined) {
    value['binary'] = { ...(defaultBinary ?? {}), ...(globalBinary ?? {}) }
  }
  return value
}

/** provider 的手动路径字段与当前层可见值（仅从声明的 Schema 里找）。 */
function providerInstallModePathFieldsOf(
  provider: ProviderSettingsProvider,
  value: Readonly<Record<string, unknown>>,
): readonly { readonly key: string; readonly value: string }[] {
  const schema = provider.settingsSchema
  if (schema === undefined || schema.properties === undefined) return []
  const fields: { key: string; value: string }[] = []
  const binarySchema = schema.properties['binary']
  if (binarySchema?.properties?.['path'] !== undefined) {
    const binaryValue = isRecord(value['binary']) ? value['binary'] : undefined
    const raw = binaryValue?.['path']
    fields.push({ key: 'binary.path', value: typeof raw === 'string' ? raw : '' })
  }
  for (const [key, child] of Object.entries(schema.properties)) {
    if (key === 'binary' || child.type !== 'string' || !/Path$/u.test(key)) continue
    const raw = value[key]
    fields.push({ key, value: typeof raw === 'string' ? raw : '' })
  }
  return fields
}

/**
 * 语言服务器在当前编辑层的安装方式（自动 / 手动）。
 *
 * - 显式写了 `installPolicy`（`auto` / `manual`）时直接使用；
 * - 旧配置没有这个字段时按 v2 语义推断：任一服务 / 运行时路径非空 = 手动；
 * - 非语言服务、或 Schema 未声明 `installPolicy` 的 provider 返回 undefined；
 * - `explicit` 只看「当前层」是否自己保存了 `installPolicy`，继承值也可在当前层覆盖。
 *
 * @param provider - provider 视图。
 * @param layer - 可选编辑层；省略时按解析后的生效值展示。
 * @returns 生效模式、当前层是否显式设置、手动模式下缺失的路径数。
 */
export function providerInstallPolicyOf(
  provider: ProviderSettingsProvider,
  layer?: SchemaSettingsLayer,
): LanguageServiceInstallPolicyState | undefined {
  if (provider.role !== 'language-server') return undefined
  const declared = provider.settingsSchema?.properties?.['installPolicy']
  if (declared === undefined) return undefined
  const value = layer === undefined ? provider.settings.value : providerValueForLayer(provider, layer)
  const fields = providerInstallModePathFieldsOf(provider, value)
  const raw = value['installPolicy']
  const layerValue =
    layer === undefined
      ? raw
      : layer === 'project'
        ? provider.settings.layers.project['installPolicy']
        : provider.settings.layers.global['installPolicy']
  const explicit = layerValue === 'auto' || layerValue === 'manual'
  const mode: LanguageServiceInstallPolicyMode =
    raw === 'auto' || raw === 'manual'
      ? raw
      : fields.some((field) => field.value.trim() !== '')
        ? 'manual'
        : 'auto'
  return {
    mode,
    explicit,
    missingPathCount:
      mode === 'manual' ? fields.filter((field) => field.value.trim() === '').length : 0,
  }
}

/** 服务端 issue 路径 → 通用表单字段路径（`$.nested.depth` → `nested.depth`；数组项归到整个数组字段）。 */
function formFieldPathOf(issuePath: string): string {
  let normalized = issuePath
  if (normalized === '' || normalized === '$') return ''
  if (normalized.startsWith('$.')) normalized = normalized.slice(2)
  else if (normalized.startsWith('$')) normalized = normalized.slice(1)
  const bracket = normalized.indexOf('[')
  if (bracket !== -1) normalized = normalized.slice(0, bracket)
  return normalized
}

/**
 * 把服务端校验 issues 映射成通用表单的 `errors` 表。
 *
 * - 字段级：`providerId:path`（与 `schemaSettingsErrorKeyOf` 同口径）；
 * - provider 级：`providerId`（所有 issues 的汇总；无 issues 时用 fallback 文案）。
 * 任一失败都不会阻止其它 provider 继续保存。
 */
export function providerSettingsErrorsOf(
  providerId: string,
  issues: readonly SettingsSchemaIssue[],
  fallbackMessage?: string,
): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const issue of issues) {
    const path = formFieldPathOf(issue.path)
    const key = schemaSettingsErrorKeyOf(providerId, path)
    const text = issue.message !== '' ? issue.message : t('providerSettings.invalid')
    const previous = errors[key]
    errors[key] = previous === undefined ? text : `${previous}; ${text}`
  }
  if (issues.length > 0) {
    errors[providerId] = issues
      .map((issue) => `${issue.path === '' ? '$' : issue.path}: ${issue.message}`)
      .join('; ')
  } else {
    errors[providerId] =
      fallbackMessage !== undefined && fallbackMessage.trim() !== ''
        ? fallbackMessage
        : t('providerSettings.invalid')
  }
  return errors
}

/** 保存成功：用响应里的 `settings` 替换该 provider 的本地值。 */
export function applySavedProviderSettings(
  providers: readonly ProviderSettingsProvider[],
  providerId: string,
  settings: unknown,
): ProviderSettingsProvider[] {
  return providers.map((provider) =>
    provider.providerId === providerId
      ? { ...provider, settings: normalizeProviderSettingsValue(settings) }
      : provider,
  )
}

/** 清掉某个 provider 的 provider 级与字段级错误，保留其它 provider 的。 */
function withoutProviderErrors(
  errors: Readonly<Record<string, string>>,
  providerId: string,
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(errors)) {
    if (key === providerId || key.startsWith(`${providerId}:`)) continue
    next[key] = value
  }
  return next
}

/** 返回去掉某个 key 后的浅拷贝（key 不存在时原样返回）。 */
function withoutRecordKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Readonly<Record<string, T>> {
  if (!(key in record)) return record
  const next: Record<string, T> = {}
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) next[entryKey] = value
  }
  return next
}

// ────────────────────────────── HTTP 客户端 ──────────────────────────────

/**
 * 读取 provider 列表与设置。永不抛：网络错误 / 非 2xx / 坏响应都返回
 * `{ ok:false, providers: [], message }`（UI 降级为空 + 可读提示）。
 */
export async function loadProviderSettings(
  fetchImpl: ProviderSettingsFetcher = fetch,
  scope: ProviderSettingsScopeQuery = {},
): Promise<ProviderSettingsLoadResult> {
  try {
    const params = new URLSearchParams()
    if (scope.root !== undefined && scope.root !== '') params.set('root', scope.root)
    if (scope.sessionId !== undefined && scope.sessionId !== '') params.set('sessionId', scope.sessionId)
    const search = params.toString()
    const url = `${LANGUAGE_PROVIDERS_ROUTE}${search === '' ? '' : `?${search}`}`
    const response = await fetchImpl(url, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (!response.ok) {
      return { ok: false, providers: [], message: `HTTP ${String(response.status)}` }
    }
    const payload: unknown = await response.json()
    if (!isRecord(payload) || payload['ok'] !== true) {
      const message =
        isRecord(payload) && typeof payload['message'] === 'string'
          ? payload['message']
          : isRecord(payload) && typeof payload['error'] === 'string'
            ? payload['error']
            : `HTTP ${String(response.status)}`
      return { ok: false, providers: [], message }
    }
    return {
      ok: true,
      providers: normalizeProviderSettingsList(payload),
      ...(payload['languages'] === undefined
        ? {}
        : { languages: normalizeProviderLanguages(payload['languages']) }),
    }
  } catch (error) {
    return {
      ok: false,
      providers: [],
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 提交某一层的完整新值。永不抛：校验失败返回 `{ ok:false, issues, message }`。
 */
export async function saveProviderSettings(
  providerId: string,
  layer: SchemaSettingsLayer,
  values: Readonly<Record<string, unknown>>,
  fetchImpl: ProviderSettingsFetcher = fetch,
  scope: ProviderSettingsScopeQuery = {},
): Promise<ProviderSettingsSaveResult> {
  try {
    const body: Record<string, unknown> = { providerId, layer, values }
    if (scope.root !== undefined && scope.root !== '') body['root'] = scope.root
    if (scope.sessionId !== undefined && scope.sessionId !== '') body['sessionId'] = scope.sessionId
    const response = await fetchImpl(LANGUAGE_SETTINGS_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = undefined
    }
    if (!isRecord(payload)) {
      return { ok: false, issues: [], message: `HTTP ${String(response.status)}` }
    }
    if (payload['ok'] === true && isRecord(payload['settings'])) {
      return { ok: true, settings: normalizeProviderSettingsValue(payload['settings']) }
    }
    const issues = normalizeIssues(payload['issues'])
    const message =
      typeof payload['message'] === 'string'
        ? payload['message']
        : typeof payload['error'] === 'string'
          ? payload['error']
          : ''
    return { ok: false, issues, message }
  } catch (error) {
    return {
      ok: false,
      issues: [],
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

// ────────────────────────────── 视图 ──────────────────────────────

/** 旧兜底页使用的全局自动安装开关视图；IDE 配置已不再注册该页，仅保留兼容能力。 */
export interface AutoInstallToggleViewProps {
  readonly enabled: boolean
  readonly saving?: boolean | undefined
  readonly error?: string | undefined
  readonly onToggle?: ((enabled: boolean) => void) | undefined
  readonly onRetry?: (() => void) | undefined
}

/** `ProviderSettingsView` 的 props（纯受控，SSR 可渲染）。 */
export interface ProviderSettingsViewProps {
  /** 归一后的 provider 列表。 */
  readonly providers: readonly ProviderSettingsProvider[]
  /** 宿主顶层下发的语言显示名表（省略时组标题退回 language id）。 */
  readonly languages?: readonly ProviderLanguageName[] | undefined
  /**
   * 分组方式：默认按语言数组自动分组；`single` 表示这是某个语言域的节，
   * 传入的 `providers` 已经过滤好了，全部画在同一个组里（标题由 `groupTitle` 给）。
   */
  readonly groupMode?: 'by-language' | 'single' | undefined
  /** `groupMode: 'single'` 时的组标题（locale 键或数据里的语言名，原样兼容）。 */
  readonly groupTitle?: string | undefined
  /** 该语言节里被折叠的只读技术 provider 数量（只用于避免把空列表误报为空态）。 */
  readonly hiddenProviderCount?: number | undefined
  /**
   * 旧全局「缺失语言服务时自动安装」开关；省略 = 不渲染。IDE 配置已不再注册
   * 兜底页，安装方式改由各语言服务卡片上的「自动 / 手动」控制。
   */
  readonly autoInstall?: AutoInstallToggleViewProps | undefined
  /** 当前界面语言（决定 Schema i18n 文案；默认取 locale 服务当前语言）。 */
  readonly locale?: string | undefined
  readonly onChange: (
    providerId: string,
    layer: SchemaSettingsLayer,
    values: Readonly<Record<string, unknown>>,
  ) => void
  /** 切换某个语言服务的安装方式（写入全局层）。 */
  readonly onInstallPolicyChange?:
    | ((providerId: string, mode: LanguageServiceInstallPolicyMode) => void)
    | undefined
  readonly saving?: boolean | undefined
  readonly loading?: boolean | undefined
  readonly loadError?: string | undefined
  readonly errors?: Readonly<Record<string, string>> | undefined
  readonly onRetry?: (() => void) | undefined
  /** 受管产物（来自 `/artifacts`；不可用时为空，安装区整体隐藏）。 */
  readonly artifacts?: readonly ArtifactView[] | undefined
  /** 产物操作进行中状态（键为 `artifactKeyOf`）。 */
  readonly artifactBusy?: Readonly<Record<string, 'install' | 'cancel'>> | undefined
  /** 每个产物的最近一次操作错误（键为 `artifactKeyOf`）。 */
  readonly artifactErrors?: Readonly<Record<string, string>> | undefined
  readonly onArtifactInstall?:
    | ((providerId: string, artifactId: string) => void)
    | undefined
  readonly onArtifactCancel?: ((jobId: string) => void) | undefined
}

function artifactStateLabelOf(state: ArtifactState): string {
  switch (state) {
    case 'installed':
      return t('providerSettings.artifactInstalled')
    case 'missing':
      return t('providerSettings.artifactState.missing')
    case 'installing':
      return t('providerSettings.artifactState.installing')
    case 'failed':
      return t('providerSettings.artifactState.failed')
    case 'unknown':
      return t('providerSettings.artifactState.unknown')
    default:
      return String(state)
  }
}

/** 产物行是否需要在语言中心显示：installable / 有 job / 非 installed。 */
function artifactVisibleInCenter(artifact: ArtifactView): boolean {
  return (
    artifact.installable ||
    artifact.job !== undefined ||
    artifact.state !== 'installed' ||
    !artifact.installed
  )
}

/**
 * 一个 provider 在「按语言的服务节」里是否属于用户真正需要操作的项。
 *
 * - 语言服务本体始终显示（状态 / 启停 / 日志入口）；
 * - 任何声明了 `settingsSchema` 的 provider 都显示（未来新增可配项自动出现）；
 * - 有可安装 / 有安装 job 的受管产物的 provider 显示（受管安装入口不丢）；
 * - 只读的 run / build / toolchain / debug / knowledge 等技术 provider 默认折叠，
 *   仍可在「其它提供者与工具」节里访问。
 *
 * 判定只依赖运行时数据，不写死 provider id 或角色白名单之外的名单。
 */
export function isLanguageSectionProviderVisible(
  provider: ProviderSettingsProvider,
  artifacts: readonly ArtifactView[],
): boolean {
  if (provider.role === 'language-server') return true
  if (provider.settingsSchema !== undefined) return true
  const hasActionableArtifact = artifacts.some(
    (artifact) =>
      artifact.providerId === provider.providerId &&
      artifactVisibleInCenter(artifact) &&
      (artifact.installable || artifact.job !== undefined),
  )
  if (hasActionableArtifact) return true
  // formatter / linter / test 只有在有 Schema 或可操作产物时才算「必要」；
  // 纯只读条目（没有 Schema、没有产物）与服务端状态无关，折叠进兜底入口。
  return false
}

/**
 * 「其它提供者与工具」兜底节只保留没有语言归属的 provider，以及虽有语言但
 * 已被语言页折叠的只读技术 provider。
 *
 * 语言页已经展示的语言服务、可配置项和可操作产物不在这里重复出现；这样同一个
 * provider 只有一个日常入口，兜底页不会变成第二套语言设置中心。
 *
 * @param providers - 全量 provider 列表。
 * @param artifacts - 全量受管产物（用于判断语言页是否会展示该 provider）。
 * @returns 兜底节需要展示的 provider（保持输入顺序）。
 */
export function otherProviderSettingsProvidersOf(
  providers: readonly ProviderSettingsProvider[],
  artifacts: readonly ArtifactView[] = [],
): readonly ProviderSettingsProvider[] {
  return providers.filter((provider) => {
    const declared = provider.languages ?? []
    const hasLanguage = declared.some((id) => typeof id === 'string' && id.trim() !== '')
    return !hasLanguage || !isLanguageSectionProviderVisible(provider, artifacts)
  })
}

/**
 * 按语言 id 过滤一个语言节里的 provider，并套用精简规则。
 *
 * @param providers - 全量 provider 列表（来自 `/devtools-languages/providers`）。
 * @param languageIds - 该语言域覆盖的语言 id。
 * @param artifacts - 全量受管产物（来自 `/devtools-languages/artifacts`）。
 * @returns `{ visible, hiddenCount }`：可见 provider（保持输入顺序）与被折叠的数量。
 */
export function languageSectionProvidersOf(
  providers: readonly ProviderSettingsProvider[],
  languageIds: readonly string[],
  artifacts: readonly ArtifactView[] = [],
): { readonly visible: readonly ProviderSettingsProvider[]; readonly hiddenCount: number } {
  const wanted = new Set(
    languageIds.map((id) => id.trim().toLowerCase()).filter((id) => id !== ''),
  )
  const visible: ProviderSettingsProvider[] = []
  let hiddenCount = 0
  for (const provider of providers) {
    const declared = provider.languages ?? []
    const inLanguage = declared.some((id) => wanted.has(id.trim().toLowerCase()))
    if (!inLanguage) continue
    if (isLanguageSectionProviderVisible(provider, artifacts)) visible.push(provider)
    else hiddenCount += 1
  }
  return { visible, hiddenCount }
}

/** 只读组标题解析：认识 locale 键就翻译，数据里的语言名原样返回。 */
function groupTitleOf(raw: string | undefined): string {
  if (raw === undefined || raw === '') return t('providerSettings.title')
  return tOptional(raw) ?? raw
}

/** 单组模式下的组内排序：language-server 优先，其后按通用角色优先级与原顺序。 */
function sortedProvidersByRole(
  providers: readonly ProviderSettingsProvider[],
): readonly ProviderSettingsProvider[] {
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort((left, right) => {
      const rank =
        providerRoleRankOf(left.provider.role) - providerRoleRankOf(right.provider.role)
      return rank !== 0 ? rank : left.index - right.index
    })
    .map((entry) => entry.provider)
}

/**
 * 兜底页按语言域分组：与语言页共用同一套域归并规则（JavaScript / TypeScript
 * 合并、已知域序优先），没有声明语言的工具才进「其它工具」。
 *
 * @param providers - 兜底节可见 provider。
 * @param languages - 顶层语言显示名表。
 * @returns 组列表；语言域组在前，其它工具在最后。
 */
function groupOtherProvidersByLanguage(
  providers: readonly ProviderSettingsProvider[],
  languages: readonly ProviderLanguageName[],
): ProviderSettingsGroup[] {
  const groups: ProviderSettingsGroup[] = languageConfigGroupsOf(providers, languages).map(
    (group) => ({
      key: `language:${group.languageIds.join('+')}`,
      languageIds: group.languageIds,
      title: group.panelTitle,
      isOther: false,
      providers: sortedProvidersByRole(group.providers),
    }),
  )
  const others = providers.filter((provider) => {
    const declared = provider.languages ?? []
    return !declared.some((id) => typeof id === 'string' && id.trim() !== '')
  })
  if (others.length > 0) {
    groups.push({
      key: 'other-tools',
      languageIds: [],
      title: t('providerSettings.otherTools'),
      isOther: true,
      providers: sortedProvidersByRole(others),
    })
  }
  return groups
}

interface ArtifactRowProps {
  readonly artifact: ArtifactView
  readonly busy: 'install' | 'cancel' | undefined
  readonly error: string | undefined
  readonly onInstall: ((providerId: string, artifactId: string) => void) | undefined
  readonly onCancel: ((jobId: string) => void) | undefined
}

function ArtifactRow(props: ArtifactRowProps): ReactNode {
  const { artifact, busy, error, onInstall, onCancel } = props
  const job = artifact.job
  const running = job?.state === 'running' || artifact.state === 'installing'
  const failed = artifact.state === 'failed' || job?.state === 'failed'
  const cancelled = job?.state === 'cancelled'
  const hasFailure = failed || job?.error !== undefined
  const canInstall = artifact.installable && artifact.autoKind !== 'discover'
  const showRetry = canInstall && !running && (hasFailure || cancelled)
  const showInstall =
    canInstall &&
    !running &&
    !showRetry &&
    artifact.state !== 'installed' &&
    (artifact.state === 'missing' || artifact.state === 'unknown')
  const failureText = hasFailure
    ? job?.error ??
      artifact.fact?.reason ??
      job?.message ??
      t('providerSettings.artifactFailed')
    : cancelled
      ? job?.message ?? t('providerSettings.artifactCancelled')
      : undefined
  const percent = job?.percent
  const version = artifact.fact?.version
  const path = artifact.fact?.path
  const factReason = artifact.fact?.reason
  const artifactKey = artifactKeyOf(artifact)

  return (
    <div
      className="dsh-wb-provider-settings-artifact"
      data-provider-settings-artifact=""
      data-provider-settings-artifact-key={artifactKey}
      data-artifact-id={artifact.artifactId}
      data-artifact-provider-id={artifact.providerId}
      data-artifact-role={artifact.role}
      data-artifact-state={artifact.state}
      data-artifact-auto-kind={artifact.autoKind}
      data-artifact-installable={artifact.installable ? 'true' : 'false'}
      data-artifact-installed={artifact.installed ? 'true' : 'false'}
      data-artifact-job-id={job?.id ?? ''}
      data-artifact-job-state={job?.state ?? ''}
      data-artifact-required={artifact.requiredForStartup === true ? 'true' : 'false'}
    >
      <div className="dsh-wb-provider-settings-artifact-head">
        <span className="dsh-wb-provider-settings-artifact-label" data-artifact-label="">
          {artifactDisplayLabelOf(artifact)}
        </span>
        <span
          className="dsh-wb-provider-settings-artifact-state"
          data-artifact-state-label={artifact.state}
        >
          {artifactStateLabelOf(artifact.state)}
        </span>
      </div>
      {version !== undefined ||
      path !== undefined ||
      factReason !== undefined ||
      artifact.autoReason !== undefined ? (
        <p className="dsh-wb-provider-settings-artifact-meta" data-provider-settings-artifact-meta="">
          {version !== undefined ? <span data-artifact-version="">{version}</span> : null}
          {path !== undefined ? (
            <code className="dsh-wb-provider-settings-artifact-path" data-artifact-path="">
              {path}
            </code>
          ) : null}
          {factReason !== undefined ? (
            <span data-artifact-reason="">{factReason}</span>
          ) : null}
          {artifact.autoReason !== undefined && artifact.autoReason !== factReason ? (
            <span data-artifact-auto-reason="">{artifact.autoReason}</span>
          ) : null}
        </p>
      ) : null}
      {running ? (
        <div
          className="dsh-wb-provider-settings-artifact-progress"
          data-provider-settings-artifact-progress=""
        >
          {percent !== undefined ? (
            <>
              <p
                className="dsh-wb-provider-settings-artifact-progress-text"
                data-artifact-progress-text=""
              >
                {t('providerSettings.artifactProgress', { p1: percent })}
              </p>
              <progress
                className="dsh-wb-provider-settings-artifact-bar"
                max={100}
                value={percent}
                data-artifact-percent={String(percent)}
              />
            </>
          ) : null}
          {job?.phase !== undefined ? (
            <span className="dsh-wb-provider-settings-artifact-reason" data-artifact-phase="">
              {job.phase}
            </span>
          ) : null}
          {job?.message !== undefined ? (
            <span
              className="dsh-wb-provider-settings-artifact-reason"
              data-artifact-job-message=""
            >
              {job.message}
            </span>
          ) : null}
        </div>
      ) : null}
      {failureText !== undefined ? (
        <p
          className="dsh-wb-provider-settings-artifact-failure"
          role="status"
          data-provider-settings-artifact-failure=""
        >
          {failureText}
        </p>
      ) : null}
      {showInstall || showRetry || (running && job !== undefined) ? (
        <div className="dsh-wb-provider-settings-artifact-actions">
          {showInstall ? (
            <button
              type="button"
              className="dsh-wb-provider-settings-btn"
              data-provider-settings-artifact-action="install"
              data-artifact-id={artifact.artifactId}
              disabled={busy !== undefined || onInstall === undefined}
              onClick={() => {
                onInstall?.(artifact.providerId, artifact.artifactId)
              }}
            >
              {t('providerSettings.artifactInstall')}
            </button>
          ) : null}
          {showRetry ? (
            <button
              type="button"
              className="dsh-wb-provider-settings-btn"
              data-provider-settings-artifact-action="retry"
              data-artifact-id={artifact.artifactId}
              disabled={busy !== undefined || onInstall === undefined}
              onClick={() => {
                onInstall?.(artifact.providerId, artifact.artifactId)
              }}
            >
              {t('providerSettings.artifactRetry')}
            </button>
          ) : null}
          {running && job !== undefined ? (
            <button
              type="button"
              className="dsh-wb-provider-settings-btn"
              data-provider-settings-artifact-action="cancel"
              data-artifact-id={artifact.artifactId}
              data-artifact-job-id={job.id}
              disabled={busy !== undefined || onCancel === undefined}
              onClick={() => {
                onCancel?.(job.id)
              }}
            >
              {t('providerSettings.artifactCancel')}
            </button>
          ) : null}
          {busy !== undefined ? (
            <span
              className="dsh-wb-provider-settings-busy"
              role="status"
              data-provider-settings-artifact-busy=""
            >
              {t('providerSettings.working')}
            </span>
          ) : null}
        </div>
      ) : null}
      {error !== undefined ? (
        <p
          className="dsh-wb-provider-settings-error"
          role="alert"
          data-provider-settings-artifact-action-error={artifactKey}
        >
          {t('providerSettings.artifactActionFailed', { p1: error })}
        </p>
      ) : null}
    </div>
  )
}

interface ProviderSettingsItemProps {
  readonly provider: ProviderSettingsProvider
  readonly locale: string
  readonly languageNames: ReadonlyMap<string, string>
  readonly artifacts: readonly ArtifactView[]
  readonly artifactBusy:
    | Readonly<Record<string, 'install' | 'cancel'>>
    | undefined
  readonly artifactErrors: Readonly<Record<string, string>> | undefined
  readonly onArtifactInstall:
    | ((providerId: string, artifactId: string) => void)
    | undefined
  readonly onArtifactCancel: ((jobId: string) => void) | undefined
  /** 保存中：禁用开关与路径保存。 */
  readonly saving: boolean
  readonly errors: Readonly<Record<string, string>> | undefined
  readonly onChange: (
    providerId: string,
    layer: SchemaSettingsLayer,
    values: Readonly<Record<string, unknown>>,
  ) => void
  /** 切换全局层的安装方式（自动 / 手动）。 */
  readonly onInstallPolicyChange:
    | ((providerId: string, mode: LanguageServiceInstallPolicyMode) => void)
    | undefined
}

/** 手动路径的一行：编辑草稿 + 保存 / 清除 + 目录选择；只有改动后才出现保存按钮。 */
function ManualPathEditor(props: {
  readonly providerId: string
  readonly field: ProviderManualPathField
  readonly layerValues: Readonly<Record<string, unknown>>
  readonly saving: boolean
  readonly error: string | undefined
  readonly onChange: ProviderSettingsItemProps['onChange']
}): ReactNode {
  const { providerId, field, layerValues, saving, error, onChange } = props
  const inputId = useId()
  const [draft, setDraft] = useState<{ readonly external: string; readonly text: string } | undefined>(
    undefined,
  )
  const external = field.effectiveValue
  const text = draft !== undefined && draft.external === external ? draft.text : external
  const dirty = text !== external

  const save = (): void => {
    if (!dirty || saving) return
    onChange(providerId, 'global', patchSettingsLayer(layerValues, field.segments, text))
  }
  const clearOverride = (): void => {
    if (saving) return
    setDraft(undefined)
    onChange(providerId, 'global', patchSettingsLayer(layerValues, field.segments, undefined))
  }
  const pickDirectory = (): void => {
    if (saving) return
    requestDirectoryPick({
      apply: (picked) => {
        setDraft({ external, text: picked })
      },
    })
  }

  return (
    <div
      className="dsh-wb-provider-settings-manual-path"
      data-provider-manual-path={field.path}
      data-manual-path-source={field.source}
    >
      <label className="dsh-wb-provider-settings-manual-path-label" htmlFor={inputId}>
        {field.label}
      </label>
      {field.description !== undefined && field.description !== '' ? (
        <p className="dsh-wb-provider-settings-manual-path-desc">{field.description}</p>
      ) : null}
      <div className="dsh-wb-provider-settings-manual-path-control">
        <span className="dsh-wb-provider-settings-manual-path-input-wrap">
          <input
            id={inputId}
            className="dsh-wb-provider-settings-input has-picker"
            data-manual-path-input={field.path}
            value={text}
            placeholder={t('projectConfig.toolchain.pathPlaceholder')}
            spellCheck={false}
            disabled={saving}
            aria-invalid={error !== undefined ? true : undefined}
            onChange={(event) => {
              setDraft({ external, text: event.target.value })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                save()
              }
            }}
          />
          <button
            type="button"
            className="dsh-wb-provider-settings-icon-btn"
            aria-label={`${t('path.chooseDirectory')}：${field.label}`}
            title={t('path.chooseDirectory')}
            data-manual-path-pick={field.path}
            disabled={saving}
            onClick={pickDirectory}
          >
            <IconFolderOutline16 size={16} />
          </button>
        </span>
        {dirty ? (
          <button
            type="button"
            className="dsh-wb-provider-settings-btn is-primary"
            data-manual-path-save={field.path}
            disabled={saving}
            onClick={save}
          >
            {t('environmentSettings.save')}
          </button>
        ) : null}
        {field.layerValue !== undefined ? (
          <button
            type="button"
            className="dsh-wb-provider-settings-btn is-quiet"
            data-manual-path-clear={field.path}
            disabled={saving}
            onClick={clearOverride}
          >
            {t('environmentSettings.clear')}
          </button>
        ) : null}
      </div>
      {error !== undefined ? (
        <p
          className="dsh-wb-provider-settings-manual-path-error"
          role="alert"
          data-manual-path-error={field.path}
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}

function ProviderSettingsItemView(props: ProviderSettingsItemProps): ReactNode {
  const { provider, locale, artifacts, artifactBusy, artifactErrors, errors } = props
  const schema = providerDisplaySchemaOf(provider, locale)
  const displayName = providerDisplayNameOf(provider, locale, schema)
  const description = schema?.description?.trim()
  const hasSchema = provider.settingsSchema !== undefined
  const isLanguageServer = provider.role === 'language-server'
  const enabled = providerEnabledForLayer(provider, 'global')
  const installPolicy = providerInstallPolicyOf(provider, 'global')
  const manualPaths =
    installPolicy?.mode === 'manual' ? providerManualPathFieldsOf(provider, 'global', locale) : []
  const advancedInput = providerAdvancedFormInputOf(provider, locale)
  const advancedCount = advancedInput === undefined ? 0 : providerAdvancedFieldCountOf(advancedInput.schema)
  const providerError = errors?.[provider.providerId]
  const advancedErrors = (() => {
    if (errors === undefined) return undefined
    const next: Record<string, string> = {}
    for (const [key, value] of Object.entries(errors)) {
      if (key !== provider.providerId) next[key] = value
    }
    return Object.keys(next).length === 0 ? undefined : next
  })()
  const declaredLanguages = Array.isArray(provider.languages) ? provider.languages : []
  const languageText =
    declaredLanguages.length > 0
      ? declaredLanguages.map((id) => props.languageNames.get(id) ?? id).join(', ')
      : undefined
  const layerValues = provider.settings.layers.global
  const patchGlobal = (segments: readonly string[], value: unknown): void => {
    props.onChange(provider.providerId, 'global', patchSettingsLayer(layerValues, segments, value))
  }
  // 手动模式下不再展示受管产物的安装状态，避免把「已安装的受管副本」误解为
  // 当前正在使用；正在运行的安装任务仍保留进度 / 取消入口。
  const displayedArtifacts =
    installPolicy?.mode === 'manual'
      ? artifacts.filter(
          (artifact) => artifact.autoKind !== 'managed' || artifact.job?.state === 'running',
        )
      : artifacts

  return (
    <li
      className="dsh-wb-provider-settings-item"
      data-provider-settings-provider={provider.providerId}
      data-provider-has-schema={hasSchema ? 'true' : 'false'}
      data-provider-settings-role={provider.role}
      data-provider-role={provider.role}
      data-provider-scope={provider.scope}
      data-provider-languages={languageText ?? ''}
      data-provider-availability={provider.availability ?? ''}
      data-provider-status={provider.status.state}
      data-provider-healthy={provider.status.healthy ? 'true' : 'false'}
      data-provider-enabled={enabled === undefined ? undefined : enabled ? 'true' : 'false'}
      data-provider-configurable={hasSchema ? 'true' : 'false'}
      data-provider-compact={!hasSchema && !isLanguageServer ? 'true' : 'false'}
      data-provider-server-card={isLanguageServer ? 'true' : 'false'}
    >
      <div className="dsh-wb-provider-settings-head">
        <div className="dsh-wb-provider-settings-head-main">
          <div className="dsh-wb-provider-settings-title-row">
            <h3 className="dsh-wb-provider-settings-name" data-provider-name="">
              {displayName}
            </h3>
            <code className="dsh-wb-provider-settings-code" data-provider-id="">
              {provider.providerId}
            </code>
          </div>
          {description !== undefined && description !== '' ? (
            <p className="dsh-wb-provider-settings-description" data-provider-description="">
              {description}
            </p>
          ) : null}
        </div>
        {enabled === undefined ? null : (
          <div className="dsh-wb-provider-settings-enabled">
            <button
              type="button"
              role="switch"
              className="dsh-wb-provider-settings-switch"
              aria-checked={enabled}
              aria-label={t('providerSettings.enableToggle', { p1: displayName })}
              data-provider-enabled-toggle=""
              disabled={props.saving || props.onChange === undefined}
              onClick={() => {
                patchGlobal(['enabled'], !enabled)
              }}
            >
              <span
                className="dsh-wb-provider-settings-switch-thumb"
                aria-hidden="true"
              />
            </button>
            <span className="dsh-wb-provider-settings-enabled-label">
              {enabled ? t('providerSettings.enabled') : t('providerSettings.disabled')}
            </span>
          </div>
        )}
      </div>

      {providerError !== undefined ? (
        <p
          className="dsh-wb-provider-settings-error"
          role="alert"
          data-provider-error={provider.providerId}
        >
          {providerError}
        </p>
      ) : null}

      {installPolicy === undefined ? null : (
        <div
          className="dsh-wb-provider-settings-install-mode"
          data-provider-install-policy={installPolicy.mode}
          data-provider-install-policy-explicit={installPolicy.explicit ? 'true' : 'false'}
        >
          <div className="dsh-wb-provider-settings-install-mode-head">
            <span className="dsh-wb-provider-settings-install-mode-label">
              {t('providerSettings.installMode.label')}
            </span>
            <div
              className="dsh-wb-provider-settings-segment"
              role="group"
              aria-label={t('providerSettings.installMode.label')}
            >
              {(['auto', 'manual'] as const).map((mode) => {
                const selected = installPolicy.mode === mode
                return (
                  <button
                    key={mode}
                    type="button"
                    className="dsh-wb-provider-settings-segment-btn"
                    data-install-policy-option={mode}
                    aria-pressed={selected}
                    disabled={props.saving || props.onInstallPolicyChange === undefined || selected}
                    onClick={() => {
                      props.onInstallPolicyChange?.(provider.providerId, mode)
                    }}
                  >
                    {mode === 'auto'
                      ? t('providerSettings.installMode.auto')
                      : t('providerSettings.installMode.manual')}
                  </button>
                )
              })}
            </div>
          </div>
          <p
            className="dsh-wb-provider-settings-install-mode-hint"
            data-provider-install-policy-hint=""
          >
            {installPolicy.mode === 'auto'
              ? t('providerSettings.installMode.autoHint')
              : installPolicy.missingPathCount > 0
                ? t('providerSettings.installMode.manualMissingHint', {
                    p1: String(installPolicy.missingPathCount),
                  })
                : t('providerSettings.installMode.manualHint')}
          </p>
        </div>
      )}

      {installPolicy?.mode === 'manual' && manualPaths.length > 0 ? (
        <div className="dsh-wb-provider-settings-manual-paths" data-provider-manual-paths="">
          {manualPaths.map((field) => (
            <ManualPathEditor
              key={field.path}
              providerId={provider.providerId}
              field={field}
              layerValues={layerValues}
              saving={props.saving}
              error={errors?.[schemaSettingsErrorKeyOf(provider.providerId, field.path)]}
              onChange={props.onChange}
            />
          ))}
        </div>
      ) : null}

      {provider.status.lastErrorCode !== undefined ? (
        <p className="dsh-wb-provider-settings-note" data-provider-last-error="">
          {provider.status.lastErrorCode}
        </p>
      ) : null}

      {displayedArtifacts.length > 0 ? (
        <div
          className="dsh-wb-provider-settings-artifacts"
          data-provider-settings-artifacts={provider.providerId}
        >
          {displayedArtifacts.map((artifact) => {
            const key = artifactKeyOf(artifact)
            return (
              <ArtifactRow
                key={key}
                artifact={artifact}
                busy={artifactBusy?.[key]}
                error={artifactErrors?.[key]}
                onInstall={props.onArtifactInstall}
                onCancel={props.onArtifactCancel}
              />
            )
          })}
        </div>
      ) : null}

      {advancedInput !== undefined && advancedCount > 0 ? (
        <details
          className="dsh-wb-provider-settings-advanced"
          data-provider-settings-advanced={provider.providerId}
          data-provider-settings-settings-fold=""
        >
          <summary className="dsh-wb-provider-settings-advanced-summary">
            <span className="dsh-wb-provider-settings-advanced-title">
              {t('providerSettings.settingsFold')}
            </span>
            <span
              className="dsh-wb-provider-settings-advanced-count"
              data-provider-settings-advanced-count=""
            >
              {advancedCount}
            </span>
          </summary>
          <div
            className="dsh-wb-provider-settings-advanced-body"
            data-provider-settings-settings-body=""
          >
            <SchemaSettingsPanel
              providers={[advancedInput]}
              layer="global"
              onChange={props.onChange}
              saving={props.saving}
              errors={advancedErrors}
              showLayerSwitch={false}
              showSavingStatus={false}
              showProviderHeader={false}
            />
          </div>
        </details>
      ) : null}
    </li>
  )
}

/**
 * 全局「缺失语言服务时自动安装」开关（只在「其它提供者与工具」节顶部出现一次）。
 *
 * @param props - 受控开关状态与回调。
 * @returns 单行开关 + 可读失败 / 重试。
 */
function AutoInstallToggle(props: { readonly autoInstall: AutoInstallToggleViewProps }): ReactNode {
  const { enabled, saving = false, error, onToggle, onRetry } = props.autoInstall
  const busy = saving || error !== undefined
  return (
    <section
      className="dsh-wb-provider-settings-auto-install"
      data-auto-install=""
      data-auto-install-enabled={enabled ? 'true' : 'false'}
      data-auto-install-saving={saving ? 'true' : 'false'}
      aria-label={t('providerSettings.autoInstall.label')}
    >
      <div className="dsh-wb-provider-settings-auto-install-row">
        <div className="dsh-wb-provider-settings-auto-install-copy">
          <span
            className="dsh-wb-provider-settings-auto-install-label"
            id="dsh-wb-auto-install-label"
            data-auto-install-label=""
          >
            {t('providerSettings.autoInstall.label')}
          </span>
          <p
            className="dsh-wb-provider-settings-auto-install-description"
            data-auto-install-description=""
          >
            {t('providerSettings.autoInstall.description')}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          className="dsh-wb-provider-settings-auto-install-switch"
          aria-checked={enabled}
          aria-labelledby="dsh-wb-auto-install-label"
          data-auto-install-toggle=""
          disabled={busy || onToggle === undefined}
          onClick={() => {
            onToggle?.(!enabled)
          }}
        >
          <span
            className="dsh-wb-provider-settings-auto-install-thumb"
            aria-hidden="true"
          />
        </button>
      </div>
      {saving ? (
        <p
          className="dsh-wb-provider-settings-auto-install-status"
          role="status"
          data-auto-install-saving=""
        >
          {t('providerSettings.saving')}
        </p>
      ) : null}
      {error === undefined ? null : (
        <div
          className="dsh-wb-provider-settings-auto-install-error"
          data-auto-install-error=""
        >
          <p
            className="dsh-wb-provider-settings-auto-install-error-text"
            role="alert"
            data-auto-install-error-text=""
          >
            {t('providerSettings.autoInstall.failed', { p1: error })}
          </p>
          {onRetry === undefined ? null : (
            <button
              type="button"
              className="dsh-wb-provider-settings-btn"
              data-auto-install-retry=""
              disabled={saving}
              onClick={onRetry}
            >
              {t('providerSettings.retry')}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * 语言服务 / Provider 设置节的纯视图：只有全局配置，不承载运行状态。
 *
 * - IDE 配置页不显示全局 / 项目作用域切换，也不显示工作区地址；保存统一写全局层；
 * - 每个服务块只保留配置相关内容：启用开关、安装方式、手动路径、受管产物与默认
 *   收起的高级设置（Schema i18n 已按当前语言本地化）；
 * - 服务是否运行、重启 / 停止 / 查看日志由底部语言服务状态条负责，本视图不渲染；
 * - `groupMode: 'by-language'` 作为兼容视图同步保留，供旧入口 / 测试渲染。
 *
 * @param props - 见 {@link ProviderSettingsViewProps}。
 * @returns 节的 React 视图。
 */
export function ProviderSettingsView(props: ProviderSettingsViewProps): ReactNode {
  const { providers, onChange, errors, onRetry } = props
  const locale = props.locale ?? currentLocale()
  const languages = props.languages ?? []
  const loading = props.loading === true
  const saving = props.saving === true
  const loadError = props.loadError
  const languageNames = new Map<string, string>()
  for (const language of languages) {
    const id = language.id.trim()
    if (id !== '') languageNames.set(id, language.name.trim() === '' ? id : language.name)
  }
  const single = props.groupMode === 'single'
  const artifactsByProvider = new Map<string, ArtifactView[]>()
  for (const artifact of props.artifacts ?? []) {
    if (!artifactVisibleInCenter(artifact)) continue
    const existing = artifactsByProvider.get(artifact.providerId)
    if (existing === undefined) artifactsByProvider.set(artifact.providerId, [artifact])
    else existing.push(artifact)
  }
  const groups: ProviderSettingsGroup[] =
    single
      ? providers.length === 0
        ? []
        : [
            {
              key: 'language-section',
              languageIds: [],
              title: groupTitleOf(props.groupTitle),
              isOther: false,
              providers: sortedProvidersByRole(providers),
            },
          ]
      : groupOtherProvidersByLanguage(providers, languages)
  const hasSchemaProvider = providers.some((provider) => provider.settingsSchema !== undefined)
  const hiddenProviderCount = props.hiddenProviderCount ?? 0

  const renderGroupBody = (group: ProviderSettingsGroup): ReactNode => (
    <ul className="dsh-wb-provider-settings-list" data-provider-settings-list="">
      {group.providers.map((provider) => (
        <ProviderSettingsItemView
          key={provider.providerId}
          provider={provider}
          locale={locale}
          languageNames={languageNames}
          artifacts={artifactsByProvider.get(provider.providerId) ?? []}
          artifactBusy={props.artifactBusy}
          artifactErrors={props.artifactErrors}
          onArtifactInstall={props.onArtifactInstall}
          onArtifactCancel={props.onArtifactCancel}
          saving={saving}
          errors={errors}
          onChange={onChange}
          onInstallPolicyChange={props.onInstallPolicyChange}
        />
      ))}
    </ul>
  )

  return (
    <div className="dsh-wb-provider-settings" data-provider-settings="">
      <style>{PROVIDER_SETTINGS_CSS}</style>

      {loading ? (
        <p className="dsh-wb-provider-settings-loading" role="status" data-provider-settings-loading="">
          {t('providerSettings.loading')}
        </p>
      ) : null}

      {loadError !== undefined ? (
        <div className="dsh-wb-provider-settings-banner" role="alert" data-provider-settings-load-error="">
          <p className="dsh-wb-provider-settings-banner-text">
            {t('providerSettings.loadFailed', { p1: loadError })}
          </p>
          {onRetry !== undefined ? (
            <button
              type="button"
              className="dsh-wb-provider-settings-btn"
              data-provider-settings-retry=""
              onClick={onRetry}
            >
              {t('providerSettings.retry')}
            </button>
          ) : null}
        </div>
      ) : null}

      {props.autoInstall === undefined ? null : (
        <AutoInstallToggle autoInstall={props.autoInstall} />
      )}

      {hasSchemaProvider ? (
        <p className="dsh-wb-provider-settings-hint" data-provider-settings-restart-hint="">
          {t('providerSettings.restartHint')}
        </p>
      ) : null}

      {saving ? (
        <p
          className="dsh-wb-provider-settings-saving"
          role="status"
          data-saving=""
          data-provider-settings-saving=""
        >
          {t('providerSettings.saving')}
        </p>
      ) : null}

      {single && providers.length > 0 && !hasSchemaProvider ? (
        <p
          className="dsh-wb-provider-settings-empty"
          data-provider-settings-no-schema=""
        >
          {t('providerSettings.noSchema')}
        </p>
      ) : null}

      {providers.length > 0 ? (
        <div className="dsh-wb-provider-settings-groups" data-provider-settings-groups="">
          {groups.map((group) =>
            single ? (
              <section
                key={group.key}
                className="dsh-wb-provider-settings-group is-single"
                data-provider-settings-group={group.key}
                data-language-group={group.isOther ? 'other' : group.languageIds.join(',')}
                data-language-group-title={group.title}
                data-language-group-other={group.isOther ? 'true' : 'false'}
              >
                {renderGroupBody(group)}
              </section>
            ) : (
              <details
                key={group.key}
                className="dsh-wb-provider-settings-group is-collapsible"
                data-provider-settings-group={group.key}
                data-language-group={group.isOther ? 'other' : group.languageIds.join(',')}
                data-language-group-title={group.title}
                data-language-group-other={group.isOther ? 'true' : 'false'}
              >
                <summary className="dsh-wb-provider-settings-group-summary">
                  <span
                    className="dsh-wb-provider-settings-group-title"
                    data-provider-settings-group-title=""
                  >
                    {group.title}
                  </span>
                  <span
                    className="dsh-wb-provider-settings-group-count"
                    data-provider-settings-group-count=""
                  >
                    {group.providers.length}
                  </span>
                </summary>
                <div
                  className="dsh-wb-provider-settings-group-body"
                  data-provider-settings-group-body=""
                >
                  {renderGroupBody(group)}
                </div>
              </details>
            ),
          )}
        </div>
      ) : null}

      {!loading &&
      loadError === undefined &&
      providers.length === 0 &&
      hiddenProviderCount === 0 ? (
        <p className="dsh-wb-provider-settings-empty" data-provider-settings-empty="">
          {single ? t('providerSettings.empty') : t('providerSettings.otherEmpty')}
        </p>
      ) : null}
    </div>
  )
}

// ────────────────────────────── 有状态容器 ──────────────────────────────

function defaultArtifactInstaller(
  providerId: string,
  artifactId: string,
): Promise<ArtifactInstallResult> {
  return installArtifact({ providerId, artifactId })
}

function defaultArtifactCanceller(jobId: string): Promise<ArtifactCancelResult> {
  return cancelArtifact({ jobId })
}

/** `ProviderSettingsSection` 的可注入依赖（测试 / 独立挂载用；默认走真实 fetch）。 */
export interface ProviderSettingsSectionProps {
  /** 初始 provider 列表（省略 = 挂载后自动读取；SSR 测试可传）。 */
  readonly initialProviders?: readonly ProviderSettingsProvider[] | undefined
  /** 初始语言显示名表（SSR 测试可传）。 */
  readonly initialLanguages?: readonly ProviderLanguageName[] | undefined
  /** 初始自动安装偏好（旧「其它提供者与工具」节兼容；SSR 测试可传）。 */
  readonly initialAutoInstallEnabled?: boolean | undefined
  /** 初始自动安装偏好错误（SSR 测试可传；给可读错误 + 重试）。 */
  readonly initialAutoInstallError?: string | undefined
  /** 初始自动安装端点不可用（SSR 测试可传；安静隐藏开关）。 */
  readonly initialAutoInstallUnavailable?: boolean | undefined
  /** 自动安装偏好读取实现（默认 `loadAutoInstallPreference`）。 */
  readonly autoInstallLoader?: (() => Promise<AutoInstallPreferenceResult>) | undefined
  /** 自动安装偏好写入实现（默认 `saveAutoInstallPreference`）。 */
  readonly autoInstallSaver?:
    | ((enabled: boolean) => Promise<AutoInstallPreferenceResult>)
    | undefined
  /**
   * 只显示归属这些语言 id 的 provider（语言域节用）。省略 = 兼容的「其它提供者与工具」
   * 视图，只展示未归入语言页的提供者。
   */
  readonly languageIds?: readonly string[] | undefined
  /** 单组模式（语言域节用；与 `languageIds` 一起传）。 */
  readonly groupMode?: 'single' | undefined
  /** 单组模式下的组标题（locale 键或语言显示名）。 */
  readonly groupTitle?: string | undefined
  /** 初始受管产物列表（SSR 测试可传；省略 = 挂载后自动读取 `/artifacts`）。 */
  readonly initialArtifacts?: readonly ArtifactView[] | undefined
  /** 读取实现（默认 `loadProviderSettings`）。 */
  readonly loader?: (() => Promise<ProviderSettingsLoadResult>) | undefined
  /** 保存实现（默认 `saveProviderSettings`）。 */
  readonly saver?:
    | ((
        providerId: string,
        layer: SchemaSettingsLayer,
        values: Readonly<Record<string, unknown>>,
      ) => Promise<ProviderSettingsSaveResult>)
    | undefined
  /** 受管产物读取实现（默认 `loadArtifacts`）。 */
  readonly artifactLoader?: (() => Promise<ArtifactListResult>) | undefined
  /** 受管产物安装实现（默认 `installArtifact`）。 */
  readonly artifactInstaller?:
    | ((providerId: string, artifactId: string) => Promise<ArtifactInstallResult>)
    | undefined
  /** 受管产物安装取消实现（默认 `cancelArtifact`）。 */
  readonly artifactCanceller?:
    | ((jobId: string) => Promise<ArtifactCancelResult>)
    | undefined
  /** 有 running job 时的产物轮询间隔（毫秒；默认 1000；组件卸载 / 无 running 时清理）。 */
  readonly artifactPollMs?: number | undefined
}

/**
 * 「语言服务与工具」节（有状态容器）：加载 provider 列表 / 语言名称表 / 受管产物，
 * 保存全局设置、按 provider 隔离错误。
 *
 * IDE 配置是全局配置：不读取语言服务运行状态、不发送启停 / 日志请求，也不切换项目层；
 * 运行态查看与启停由底部语言服务状态条负责。
 *
 * @param props - 见 {@link ProviderSettingsSectionProps}；全部可省略。
 * @returns 节视图。
 */
export function ProviderSettingsSection(props: ProviderSettingsSectionProps = {}): ReactNode {
  const loaderRef = useRef<() => Promise<ProviderSettingsLoadResult>>(
    props.loader ?? (() => loadProviderSettings()),
  )
  const saverRef = useRef<
    (
      providerId: string,
      layer: SchemaSettingsLayer,
      values: Readonly<Record<string, unknown>>,
    ) => Promise<ProviderSettingsSaveResult>
  >(props.saver ?? ((providerId, layer, values) => saveProviderSettings(providerId, layer, values)))
  const artifactLoaderRef = useRef<() => Promise<ArtifactListResult>>(
    props.artifactLoader ?? (() => loadArtifacts()),
  )
  const artifactInstallerRef = useRef<
    (providerId: string, artifactId: string) => Promise<ArtifactInstallResult>
  >(props.artifactInstaller ?? defaultArtifactInstaller)
  const artifactCancellerRef = useRef<
    (jobId: string) => Promise<ArtifactCancelResult>
  >(props.artifactCanceller ?? defaultArtifactCanceller)
  loaderRef.current = props.loader ?? (() => loadProviderSettings())
  saverRef.current =
    props.saver ??
    ((providerId, layer, values) => saveProviderSettings(providerId, layer, values))
  artifactLoaderRef.current = props.artifactLoader ?? (() => loadArtifacts())
  artifactInstallerRef.current = props.artifactInstaller ?? defaultArtifactInstaller
  artifactCancellerRef.current = props.artifactCanceller ?? defaultArtifactCanceller

  const initialProvidersRef = useRef(props.initialProviders)
  const initialArtifactsRef = useRef(props.initialArtifacts)
  const [providers, setProviders] = useState<readonly ProviderSettingsProvider[]>(() => [
    ...(props.initialProviders ?? []),
  ])
  const [languages, setLanguages] = useState<readonly ProviderLanguageName[]>(() => [
    ...(props.initialLanguages ?? []),
  ])
  const [loading, setLoading] = useState(initialProvidersRef.current === undefined)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  const [artifacts, setArtifactsState] = useState<readonly ArtifactView[]>(() => [
    ...(props.initialArtifacts ?? []),
  ])
  const artifactsRef = useRef<readonly ArtifactView[]>(props.initialArtifacts ?? [])
  const applyArtifacts = useCallback((next: readonly ArtifactView[]): void => {
    artifactsRef.current = next
    setArtifactsState(next)
  }, [])
  const [artifactBusy, setArtifactBusy] = useState<
    Readonly<Record<string, 'install' | 'cancel'>>
  >({})
  const [artifactErrors, setArtifactErrors] = useState<Readonly<Record<string, string>>>({})
  const aliveRef = useRef(true)
  const autoInstallControllerRef = useRef<AutoInstallPreferenceController | undefined>(undefined)
  if (autoInstallControllerRef.current === undefined) {
    const initialAutoInstall: AutoInstallPreferenceInit =
      props.languageIds !== undefined
        ? { unavailable: true }
        : {
            ...(props.initialAutoInstallEnabled === undefined
              ? {}
              : { enabled: props.initialAutoInstallEnabled }),
            ...(props.initialAutoInstallError === undefined
              ? {}
              : { error: props.initialAutoInstallError }),
            ...(props.initialAutoInstallUnavailable === true
              ? { unavailable: true }
              : {}),
          }
    autoInstallControllerRef.current = new AutoInstallPreferenceController(
      {
        loader: props.autoInstallLoader ?? loadAutoInstallPreference,
        saver: props.autoInstallSaver ?? saveAutoInstallPreference,
      },
      initialAutoInstall,
    )
  }
  const autoInstallController = autoInstallControllerRef.current
  const autoInstallState = useSyncExternalStore(
    autoInstallController.subscribe,
    autoInstallController.getSnapshot,
    autoInstallController.getSnapshot,
  )
  const autoInstallView: AutoInstallToggleViewProps | undefined =
    autoInstallState.status === 'ready' || autoInstallState.status === 'error'
      ? {
          enabled: autoInstallState.enabled,
          saving: autoInstallState.saving,
          ...(autoInstallState.error === undefined
            ? {}
            : { error: autoInstallState.error }),
          onToggle: (enabled: boolean) => {
            void autoInstallController.toggle(enabled)
          },
          onRetry: () => {
            void autoInstallController.retry()
          },
        }
      : undefined

  // 兼容的全局节挂载后读取一次偏好；语言域节与已有初始值（SSR / 测试）不自动请求。
  useEffect(() => {
    if (props.languageIds !== undefined) return
    if (autoInstallState.status !== 'loading') return
    void autoInstallController.load()
  }, [autoInstallController, autoInstallState.status, props.languageIds])

  const refreshArtifacts = useCallback((): void => {
    void (async () => {
      let result: ArtifactListResult
      try {
        result = await artifactLoaderRef.current()
      } catch (error) {
        result = {
          ok: false,
          artifacts: [],
          message: error instanceof Error ? error.message : String(error),
        }
      }
      if (!aliveRef.current) return
      // 端点不可用（404 / 500 / 网络等）时清空列表：安装区整体隐藏，不阻断设置。
      applyArtifacts(result.ok ? result.artifacts : [])
    })()
  }, [applyArtifacts])

  const refresh = useCallback((): void => {
    setLoading(true)
    setLoadError(undefined)
    void (async () => {
      let result: ProviderSettingsLoadResult
      try {
        result = await loaderRef.current()
      } catch (error) {
        result = {
          ok: false,
          providers: [],
          message: error instanceof Error ? error.message : String(error),
        }
      }
      if (!aliveRef.current) return
      setLoading(false)
      if (result.ok) {
        setProviders(result.providers)
        setLanguages(result.languages ?? [])
        setErrors({})
      } else {
        setProviders([])
        setLanguages([])
        setLoadError(result.message)
      }
    })()
  }, [])

  useEffect(() => {
    aliveRef.current = true
    if (initialProvidersRef.current === undefined) refresh()
    if (initialArtifactsRef.current === undefined) refreshArtifacts()
    return () => {
      aliveRef.current = false
    }
  }, [refresh, refreshArtifacts])

  const scoped =
    props.languageIds === undefined
      ? undefined
      : languageSectionProvidersOf(providers, props.languageIds, artifacts)
  const visibleProviders =
    scoped?.visible ?? otherProviderSettingsProvidersOf(providers, artifacts)
  const visibleProviderIds = new Set(visibleProviders.map((provider) => provider.providerId))
  const visibleArtifacts = artifacts.filter((artifact) =>
    visibleProviderIds.has(artifact.providerId),
  )
  const hasRunningArtifactJob = visibleArtifacts.some(
    (artifact) => artifact.job?.state === 'running',
  )
  const artifactPollMs = props.artifactPollMs ?? 1000
  useEffect(() => {
    if (!hasRunningArtifactJob) return undefined
    const timer = setInterval(() => {
      refreshArtifacts()
    }, Math.max(1, artifactPollMs))
    return () => {
      clearInterval(timer)
    }
  }, [hasRunningArtifactJob, refreshArtifacts, artifactPollMs])

  const handleChange = useCallback(
    (
      providerId: string,
      targetLayer: SchemaSettingsLayer,
      values: Readonly<Record<string, unknown>>,
    ): void => {
      setSaving(true)
      setErrors((previous) => withoutProviderErrors(previous, providerId))
      void (async () => {
        let result: ProviderSettingsSaveResult
        try {
          result = await saverRef.current(providerId, targetLayer, { ...values })
        } catch (error) {
          result = {
            ok: false,
            issues: [],
            message: error instanceof Error ? error.message : String(error),
          }
        }
        if (!aliveRef.current) return
        if (result.ok) {
          setProviders((current) => applySavedProviderSettings(current, providerId, result.settings))
          setErrors((previous) => withoutProviderErrors(previous, providerId))
        } else {
          setErrors((previous) => ({
            ...withoutProviderErrors(previous, providerId),
            ...providerSettingsErrorsOf(providerId, result.issues, result.message),
          }))
        }
        setSaving(false)
      })()
    },
    [],
  )

  const handleInstallPolicyChange = useCallback(
    (providerId: string, mode: LanguageServiceInstallPolicyMode): void => {
      const provider = providers.find((item) => item.providerId === providerId)
      if (provider === undefined || providerInstallPolicyOf(provider) === undefined) return
      handleChange(
        providerId,
        'global',
        patchSettingsLayer(provider.settings.layers.global, ['installPolicy'], mode),
      )
    },
    [handleChange, providers],
  )

  const handleArtifactInstall = useCallback(
    (providerId: string, artifactId: string): void => {
      const artifactKey = artifactKeyOf({ providerId, artifactId })
      setArtifactBusy((previous) => ({ ...previous, [artifactKey]: 'install' }))
      setArtifactErrors((previous) => withoutRecordKey(previous, artifactKey))
      void (async () => {
        let result: ArtifactInstallResult
        try {
          result = await artifactInstallerRef.current(providerId, artifactId)
        } catch (error) {
          result = {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          }
        }
        if (!aliveRef.current) return
        setArtifactBusy((previous) => withoutRecordKey(previous, artifactKey))
        if (result.ok) {
          const job = result.job
          applyArtifacts(
            artifactsRef.current.map((artifact) =>
              artifact.providerId === providerId && artifact.artifactId === artifactId
                ? {
                    ...artifact,
                    job,
                    ...(job.state === 'running' ? { state: 'installing' as const } : {}),
                  }
                : artifact,
            ),
          )
          refreshArtifacts()
        } else {
          setArtifactErrors((previous) => ({
            ...previous,
            [artifactKey]: result.message,
          }))
        }
      })()
    },
    [applyArtifacts, refreshArtifacts],
  )

  const handleArtifactCancel = useCallback(
    (jobId: string): void => {
      const target = artifactsRef.current.find((artifact) => artifact.job?.id === jobId)
      const artifactKey = target === undefined ? jobId : artifactKeyOf(target)
      setArtifactBusy((previous) => ({ ...previous, [artifactKey]: 'cancel' }))
      setArtifactErrors((previous) => withoutRecordKey(previous, artifactKey))
      void (async () => {
        let result: ArtifactCancelResult
        try {
          result = await artifactCancellerRef.current(jobId)
        } catch (error) {
          result = {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          }
        }
        if (!aliveRef.current) return
        setArtifactBusy((previous) => withoutRecordKey(previous, artifactKey))
        if (result.ok) {
          const job = result.job
          if (target !== undefined) {
            applyArtifacts(
              artifactsRef.current.map((artifact) =>
                artifact.providerId === target.providerId &&
                artifact.artifactId === target.artifactId
                  ? { ...artifact, job }
                  : artifact,
              ),
            )
          }
          refreshArtifacts()
        } else {
          setArtifactErrors((previous) => ({
            ...previous,
            [artifactKey]: result.message,
          }))
        }
      })()
    },
    [applyArtifacts, refreshArtifacts],
  )

  return (
    <ProviderSettingsView
      providers={visibleProviders}
      languages={languages}
      {...(props.groupMode === 'single' ? { groupMode: 'single' as const } : {})}
      {...(props.groupTitle === undefined ? {} : { groupTitle: props.groupTitle })}
      {...(scoped === undefined ? {} : { hiddenProviderCount: scoped.hiddenCount })}
      {...(autoInstallView === undefined ? {} : { autoInstall: autoInstallView })}
      onChange={handleChange}
      onInstallPolicyChange={handleInstallPolicyChange}
      locale={currentLocale()}
      saving={saving}
      loading={loading}
      errors={errors}
      onRetry={refresh}
      {...(loadError === undefined ? {} : { loadError })}
      artifacts={visibleArtifacts}
      artifactBusy={artifactBusy}
      artifactErrors={artifactErrors}
      onArtifactInstall={handleArtifactInstall}
      onArtifactCancel={handleArtifactCancel}
    />
  )
}

export { PROVIDER_SETTINGS_CSS }
