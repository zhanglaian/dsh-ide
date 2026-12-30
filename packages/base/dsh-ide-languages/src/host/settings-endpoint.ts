/**
 * Language Platform v2 —— 宿主 Provider 设置 HTTP 端点（W4）。
 *
 * ## 端点
 *
 * - `GET /devtools-languages/providers`：列出已注册 provider 的**公开投影**
 *   （descriptor 元数据、状态摘要、设置 Schema 与「默认 → 全局 → 项目」解析结果）。
 *   不返回 implementation / permissions / 任意内部对象。
 * - `POST /devtools-languages/settings`：写入某一层（`global` / `project`）的完整新值。
 *   `values: {}` 表示清除该层覆盖。provider 有 Schema 时先校验**本层**（缺省字段允许
 *   继承，因此逐层只校验已给出的值）再校验**合并结果**（默认 → 全局 → 项目，含
 *   `required`）；任一失败返回 `{ ok:false, issues }` 且不写入。
 *
 * ## 安全围栏
 *
 * 复用 W3 的同一条 HTTP 围栏（`remote.ts`）：回环 Host（挡 DNS rebinding）、
 * 拒绝跨站 `sec-fetch-site: cross-site`、POST 必须是 `application/json`、请求体
 * 限长与合法 JSON。路由不显式声明 `auth`，沿用宿主默认的 `auth: 'required'`
 * （与 files / W3 的浏览器路由一致）；不额外发明令牌或鉴权头。
 *
 * ## 持久化（W4）
 *
 * 内核 `LanguagePlatform` 仍是内存态；端点可选注入一个 `SettingsStore`
 * （`settings-store.ts`，默认文件后备 `~/.dsh/dshIDE/language-platform-settings.json`，
 * `DSH_LANGUAGE_PLATFORM_SETTINGS` 可覆盖）。约定：
 *
 * - 启动恢复：构造时自动开始一次单飞幂等异步 `restore()`（也可显式 await）；读出
 *   global 与**当前工作区根**的 project 层，经内核 `seedSettings` 暂存（provider 尚未
 *   注册也可恢复，之后注册立即生效）。坏文件 / 缺文件不阻塞；问题记录在
 *   `persistenceIssues()` 并由可选的 `onIssue` 上报。
 * - HTTP `POST /settings`（以及 `saveSettings()`）：校验 → 内核写 → `await store.save`。
 *   写盘失败**回滚内存层**并返回 `{ ok:false, message }`，不谎报成功。
 *   写盘成功且有效设置相对写前发生变化时（global 比较 global 层值；project 比较目标
 *   root 的解析结果），调用可选 `onProviderSettingsChanged(providerId, root?)`：global
 *   不带 root（全部会话失效），project 带目标 root。回调失败只记 issue
 *   （`settings-changed-failed`）并走 `onIssue`，不回滚已落盘设置，也不把保存结果改成
 *   失败。有效设置未变化不通知。没有回调时保持旧行为。
 * - 直接调用同步 `setSettings()`（旧测试 / 嵌入用）：校验 → 内核写 → 异步排队写盘；
 *   写盘失败只记录 issue（不改变同步返回，内存层不回滚）；设置变化回调也同步发起（异步
 *   注：注入 store 时回调在异步写盘成功后发起，写盘失败不回调；无 store 的纯内存路径
 *   立即发起。回调本身失败只记 issue）。需要强一致请用 `saveSettings()`。
 * - project 层按工作区根保存在内核的独立槽（`LanguagePlatform.settingsOf(id, root)`），
 *   每个根可独立读取 / 写入 / 合并；切换当前根不再清掉其它根的覆盖。构造选项
 *   `projectRoot` 是初始根（默认 `process.cwd()`，入口可用
 *   `DSH_LANGUAGE_PLATFORM_PROJECT_ROOT` 覆盖）。注入 `allowedRoots` 白名单后，请求体 /
 *   查询里的 `root` 必须在白名单内，并切换到该根（rootless 兼容读取指向当前根）；
 *   未注入白名单时保持单根语义：`root` 必须与当前根一致（否则可读拒绝）。`global` 层
 *   共享、不依赖 root。持久化仍按 `project.<root>.<providerId>` 分组。
 * - `GET /providers` 的顶层响应可带 `languages: [{ id, name }]`（来自
 *   `platform.languages()`，按注册顺序稳定），供语言中心按语言分组显示名称。
 * - `dispose()` 标记关闭；`disposeAndFlush()` / `flush()` 等待恢复与在途写完成。
 *
 * ## Schema 来源
 *
 * 暴露的是**运行时已解析**的 Schema：`registerSettingsSchema`（最高）>
 * `registerProvider({ settingsSchema })` > manifest 加载的 `settingsSchema` 文件
 * （`manifest-schemas.ts` / `registerManifest(manifest, { schemas })`）。尚未注册
 * Schema 的 provider 在列表里没有 `settingsSchema` 字段（UI 显示「无可配置项」），
 * 设置仍可按层原样读写。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import {
  isFeatureProviderDescriptor,
  isRoleProviderDescriptor,
  resolveProviderSettings,
  validateSettingsValue,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type {
  FeatureRef,
  LanguageId,
  ProviderAvailability,
  ProviderDescriptor,
  ProviderId,
  ProviderRole,
  ProviderScope,
  ResolvedProviderSettings,
  SettingsSchema,
  SettingsSchemaIssue,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LanguagePlatform, ProviderStatus } from './kernel.js'
import { gateRoute, hostTrusted, readJsonBody, sendJson, type WebServerRouteLike } from './remote.js'
import type {
  ProviderSettingsLayer,
  SettingsStore,
  SettingsStoreIssue,
  StoredProviderSettings,
} from './settings-store.js'

/** Provider 列表路由（GET）。 */
export const LANGUAGE_PROVIDERS_ROUTE = '/devtools-languages/providers'

/** Provider 设置写入路由（POST JSON）。 */
export const LANGUAGE_SETTINGS_ROUTE = '/devtools-languages/settings'

/**
 * 单次写入的 `values` JSON 上限（1 MiB；HTTP 请求体本身另有 W3 的 2 MiB 限长）。
 * 设置是配置值不是大段文本；超限直接拒绝，不落内核。
 */
export const MAX_PROVIDER_SETTINGS_VALUE_BYTES = 1024 * 1024

/** 设置层（定义在 `settings-store.ts`，这里 re-export 保持既有导入面）。 */
export type { ProviderSettingsLayer } from './settings-store.js'

/** 列表里的 provider 状态摘要（不返回 logTail / 内部计数）。 */
export interface ProviderSettingsStatusView {
  readonly state: ProviderStatus['state']
  readonly healthy: boolean
  readonly lastErrorCode?: string
}

/** 列表里的单个 provider。 */
export interface ProviderSettingsView {
  readonly providerId: ProviderId
  readonly role: ProviderRole
  readonly name: string
  readonly scope: ProviderScope
  readonly languages?: readonly LanguageId[]
  readonly availability?: ProviderAvailability
  readonly priority?: number
  readonly features?: readonly FeatureRef[]
  readonly capabilities?: readonly string[]
  readonly status: ProviderSettingsStatusView
  readonly settingsSchema?: SettingsSchema
  readonly settings: ResolvedProviderSettings
}

/** `/providers` 顶层的语言名称投影（按平台注册顺序；供 UI 按语言分组显示）。 */
export interface ProviderLanguageSummary {
  readonly id: LanguageId
  readonly name: string
}

/** `listProviders()` 的结果（从不抛）。 */
export type ProviderSettingsListResult =
  | {
      readonly ok: true
      readonly providers: readonly ProviderSettingsView[]
      /** 平台已注册语言（id + descriptor.name）；平台不提供 `languages()` 时省略。 */
      readonly languages?: readonly ProviderLanguageSummary[]
    }
  | { readonly ok: false; readonly message: string }

/** `POST /devtools-languages/settings` 的请求体。 */
export interface ProviderSettingsUpdateInput {
  readonly providerId: string
  readonly layer: ProviderSettingsLayer
  /** 该层的完整新值；`{}` 表示清除该层覆盖。 */
  readonly values: Record<string, unknown>
  /**
   * 可选：project 层的工作区根。未注入 `allowedRoots` 时必须与当前活动根一致；
   * 注入后必须解析为白名单中的根并切换到该根；省略 = 当前活动根。
   * global 层忽略。用于客户端显式确认自己写的是哪个工作区。
   */
  readonly root?: string
  /** 可选：当前 Agent 会话 id（交给 `allowedRoots` 解析会话 cwd 白名单）。 */
  readonly sessionId?: string
}

/** `listProviders()` 的可选根查询（HTTP GET 查询参数 / 多根切换用）。 */
export interface ProviderSettingsListOptions {
  /** project 层目标工作区根；须为绝对路径且在允许列表内。省略 = 当前根。 */
  readonly root?: string
  /** 可选：当前 Agent 会话 id（交给 `allowedRoots`）。 */
  readonly sessionId?: string
}

/** `setSettings()` 的结果（从不抛）。 */
export type ProviderSettingsUpdateResult =
  | { readonly ok: true; readonly settings: ResolvedProviderSettings }
  | { readonly ok: false; readonly message?: string; readonly issues?: readonly SettingsSchemaIssue[] }

/** 按项目持久启用 / 禁用语言服务的结果。 */
export type ProviderProjectEnabledResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly issues?: readonly SettingsSchemaIssue[] }

/** `restore()` 的结果（从不抛；坏文件 / 不可用都进 issues）。 */
export interface ProviderSettingsRestoreResult {
  readonly ok: boolean
  readonly restored: {
    readonly global: readonly string[]
    readonly project: readonly string[]
  }
  readonly projectRoot?: string
  readonly issues: readonly SettingsStoreIssue[]
}

/** 端点构造选项（与 W3 `LanguageFeatureEndpointOptions.platform` 同形）。 */
export interface SettingsEndpointOptions {
  /** 语言平台；缺席 / 返回 undefined 时请求返回可读失败。 */
  readonly platform?: LanguagePlatform | (() => LanguagePlatform | undefined)
  /** 可选持久化端口（`createFileSettingsStore` 或测试替身）；省略 = 纯内存态。 */
  readonly store?: SettingsStore
  /**
   * 初始活动工作区根（绝对路径，构造函数 / getter）。省略 = `process.cwd()`。
   * 非绝对路径会被 `resolve`；getter 抛错时回退 `process.cwd()`。注入 `allowedRoots`
   * 后初始根按 realpath 规范化，并随允许的请求 root 切换。
   */
  readonly projectRoot?: string | (() => string | undefined)
  /**
   * 可选：project 层允许的工作区根白名单（如 `workspaceRootsForRequest(sessions, sessionId, platformRoot)`）。
   *
   * - 省略：只允许构造时的 `projectRoot`（单根兼容行为，其它 root 可读拒绝）；
   * - 给出：请求可带 `root`（绝对现有目录，按 realpath 规范化），须与白名单中的
   *   某一项解析为同一目录；命中的规范根成为当前根，project 覆盖按根隔离切换。
   *   请求携带的 root 只是候选，不是授权来源。
   */
  readonly allowedRoots?: (input: {
    readonly root: string
    readonly sessionId?: string
  }) => readonly string[]
  /**
   * 可选：sessionId → 该 Agent 会话的工作区根（宿主从 sessions store 解析）。
   * 给出后，project 层读写 / `/providers` 请求只带 sessionId 而不带 root 时，
   * 会自动落到当前会话的工作区根，而不是 Host 的 cwd。
   */
  readonly sessionRoot?: ((sessionId: string) => string | undefined) | undefined
  /** 持久化 issue 回调（入口可拿它写日志）；每个 issue 只回调一次（同一次加载 / 写失败）。 */
  readonly onIssue?: (issue: SettingsStoreIssue) => void
  /**
   * 保存成功且有效设置发生变化后通知宿主（用于让对应 LSP 会话失效 / 重启）。
   *
   * - global 层变化：不带 root 调用（全部工作区会话失效）；
   * - project 层变化：带目标（规范化后的）工作区 root 调用（只影响该根）。
   *
   * 有效设置未变化（global 层值相同；project 的解析结果相同）时不调用。回调在保存成功
   * 之后触发；失败只记录 persistence issue（`code: 'settings-changed-failed'`）并交给
   * `onIssue`，不会把已落盘的保存报成失败，也不会回滚。
   */
  readonly onProviderSettingsChanged?: (
    providerId: ProviderId,
    root?: string,
  ) => Promise<void> | void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 普通对象（JSON 解析产物 / `{}` / `Object.create(null)`）；拒绝数组、Date、类实例。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function cloneRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {}
  try {
    return structuredClone(value)
  } catch {
    return { ...value }
  }
}

function cloneValue<T>(value: T, fallback: T): T {
  try {
    return structuredClone(value)
  } catch {
    return fallback
  }
}

function emptySettings(): ResolvedProviderSettings {
  return { value: {}, issues: [], layers: { defaults: {}, global: {}, project: {} } }
}

function statusViewOf(status: ProviderStatus): ProviderSettingsStatusView {
  const lastError = status.lastError as { readonly code?: unknown } | undefined
  const direct = (status as unknown as { readonly lastErrorCode?: unknown }).lastErrorCode
  const code = typeof lastError?.code === 'string' ? lastError.code : typeof direct === 'string' ? direct : undefined
  return {
    state: status.state,
    healthy: status.healthy === true,
    ...(code === undefined ? {} : { lastErrorCode: code }),
  }
}

/** 只保留可 JSON 序列化的设置解析结果；内部层对象做深拷贝，避免调用方改到内核状态。 */
function settingsViewOf(raw: unknown): ResolvedProviderSettings {
  const record = isRecord(raw) ? raw : {}
  const layers = isRecord(record['layers']) ? record['layers'] : {}
  const rawIssues = Array.isArray(record['issues']) ? record['issues'] : []
  const issues: SettingsSchemaIssue[] = []
  for (const issue of rawIssues) {
    if (!isRecord(issue)) continue
    issues.push({
      path: typeof issue['path'] === 'string' ? issue['path'] : '',
      message: typeof issue['message'] === 'string' ? issue['message'] : '',
    })
  }
  return {
    value: cloneRecord(record['value']),
    issues,
    layers: {
      defaults: cloneRecord(layers['defaults']),
      global: cloneRecord(layers['global']),
      project: cloneRecord(layers['project']),
    },
  }
}

/** 单个 provider 的列表投影；每一步失败都只影响这一项（追加进 `settings.issues`）。 */
function providerViewOf(
  platform: LanguagePlatform,
  descriptor: ProviderDescriptor,
  root?: string,
): ProviderSettingsView {
  const providerId = descriptor.id
  const issues: SettingsSchemaIssue[] = []

  let status: ProviderSettingsStatusView
  try {
    const found = typeof platform.providerStatus === 'function' ? platform.providerStatus(providerId) : undefined
    if (found === undefined) {
      status = { state: 'registered', healthy: false, lastErrorCode: 'status-unavailable' }
      issues.push({ path: '$', message: `status of provider "${providerId}" is not available` })
    } else {
      status = statusViewOf(found)
    }
  } catch (error) {
    status = { state: 'failed', healthy: false, lastErrorCode: 'status-failed' }
    issues.push({ path: '$', message: `provider status failed: ${messageOf(error)}` })
  }

  let settingsSchema: SettingsSchema | undefined
  try {
    const found =
      typeof platform.settingsSchemaOf === 'function' ? platform.settingsSchemaOf(providerId) : undefined
    if (found !== undefined) settingsSchema = cloneValue(found, found)
  } catch (error) {
    issues.push({ path: '$', message: `provider settings schema failed: ${messageOf(error)}` })
  }

  let settings: ResolvedProviderSettings
  try {
    // 带请求 / 当前 root 读取该根的 project 层（多根互不串）；未给 root 保持旧行为。
    settings = settingsViewOf(
      root === undefined ? platform.settingsOf(providerId) : platform.settingsOf(providerId, root),
    )
  } catch (error) {
    settings = emptySettings()
    issues.push({ path: '$', message: `provider settings failed: ${messageOf(error)}` })
  }
  if (issues.length > 0) {
    settings = { ...settings, issues: [...settings.issues, ...issues] }
  }
  // 该 root 的生效设置显式关闭时，provider 投影也必须是 disabled：编辑器能力闸门
  // 与语言中心都据此不请求 / 不展示为可用，而不是等到启动时再报 not-installed。
  if (settings.value['enabled'] === false && status.state !== 'disabled') {
    status = { state: 'disabled', healthy: false }
  }

  const extras: {
    languages?: readonly LanguageId[]
    availability?: ProviderAvailability
    priority?: number
    features?: readonly FeatureRef[]
    capabilities?: readonly string[]
  } = {}
  if (Array.isArray(descriptor.languages)) extras.languages = [...descriptor.languages]
  if (descriptor.availability !== undefined) extras.availability = descriptor.availability
  if (descriptor.priority !== undefined) extras.priority = descriptor.priority
  if (isFeatureProviderDescriptor(descriptor)) {
    extras.features = descriptor.features.map((ref) => ({ id: ref.id, version: ref.version }))
  }
  if (isRoleProviderDescriptor(descriptor)) extras.capabilities = [...descriptor.capabilities]

  return {
    providerId,
    role: descriptor.role,
    name: descriptor.name,
    scope: descriptor.scope,
    ...extras,
    status,
    ...(settingsSchema === undefined ? {} : { settingsSchema }),
    settings,
  }
}

/**
 * 逐层校验用的 Schema：递归去掉 `required`。
 *
 * 层值允许只含部分字段（缺省字段继承自默认或另一层），因此对单层的校验只检查
 * 「已给出的值」的类型 / 枚举 / 数组项 / 未知属性；合并后的 `required` 由
 * `resolveProviderSettings` 校验。仍复用 shared 的 `validateSettingsValue`。
 */
function partialSchemaOf(schema: SettingsSchema): SettingsSchema {
  const out: { -readonly [K in keyof SettingsSchema]: SettingsSchema[K] } = { ...schema }
  delete out.required
  if (schema.properties !== undefined) {
    const properties: Record<string, SettingsSchema> = {}
    for (const [key, child] of Object.entries(schema.properties)) properties[key] = partialSchemaOf(child)
    out.properties = properties
  }
  if (schema.items !== undefined) out.items = partialSchemaOf(schema.items)
  return out
}

function dedupeIssues(issues: readonly SettingsSchemaIssue[]): SettingsSchemaIssue[] {
  const seen = new Set<string>()
  const out: SettingsSchemaIssue[] = []
  for (const issue of issues) {
    const key = `${issue.path}\u0000${issue.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ path: issue.path, message: issue.message })
  }
  return out
}

/** 稳定 JSON（对象 key 排序），用于判断一层值是否真的变化。 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  const encoded = JSON.stringify(value)
  return encoded === undefined ? 'null' : encoded
}

function providerExists(platform: LanguagePlatform, providerId: ProviderId): boolean {
  if (typeof platform.provider === 'function') return platform.provider(providerId) !== undefined
  if (typeof platform.providerStatus === 'function') return platform.providerStatus(providerId) !== undefined
  return platform.providers().some((view) => view.descriptor.id === providerId)
}

/** 待持久化的一次层写入（内核算成功后生成）。 */
interface SettingsWrite {
  readonly providerId: ProviderId
  readonly layer: ProviderSettingsLayer
  readonly values: Record<string, unknown>
  readonly root?: string
  /** 写前该层值（写盘失败时回滚内存用）。 */
  readonly previous?: Record<string, unknown>
}

/** 校验 + 内核写的内部结果。 */
interface AppliedSettings {
  readonly result: ProviderSettingsUpdateResult
  readonly write?: SettingsWrite
  /** 实际写入的层值发生变化时的通知范围（成功落盘 / 内存写入后由调用方触发）。 */
  readonly change?: { readonly providerId: ProviderId; readonly root?: string }
}

/**
 * Provider 设置核心端点（不依赖 Cordis / HTTP，便于单测）。
 *
 * 所有公开方法都不抛：平台缺席、输入非法、Schema 校验失败、内核写入失败都返回
 * 可读的 `{ ok:false, ... }`。
 */
export class SettingsEndpoint {
  private readonly platform: SettingsEndpointOptions['platform']
  private readonly store: SettingsStore | undefined
  private readonly projectRoot: SettingsEndpointOptions['projectRoot']
  private readonly allowedRoots: SettingsEndpointOptions['allowedRoots']
  private readonly sessionRoot: SettingsEndpointOptions['sessionRoot']
  private readonly onIssue: ((issue: SettingsStoreIssue) => void) | undefined
  private readonly onProviderSettingsChanged: SettingsEndpointOptions['onProviderSettingsChanged']
  /** 构造时的初始活动根（保持单根默认语义）。 */
  private readonly activeProjectRoot: string
  /** 当前活动根：随允许的 root 请求切换；project 层读写针对它。 */
  private currentRoot: string
  private readonly pendingWrites = new Set<Promise<void>>()
  private readonly issueList: SettingsStoreIssue[] = []
  private readonly restorePromises = new Map<string, Promise<ProviderSettingsRestoreResult>>()
  /** 每个工作区根自己的 project 覆盖（内存镜像；store 仍按根分组持久化）。 */
  private readonly projectLayers = new Map<string, Map<string, Record<string, unknown>>>()
  /** 已见过的 provider id（含尚未注册但已 seed 的），切换根时据此清理 / 恢复 project 层。 */
  private readonly knownProviderIds = new Set<string>()
  private writeChain: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(options: SettingsEndpointOptions = {}) {
    this.platform = options.platform
    this.store = options.store
    this.projectRoot = options.projectRoot
    this.allowedRoots = options.allowedRoots
    this.sessionRoot = options.sessionRoot
    this.onIssue = options.onIssue
    this.onProviderSettingsChanged = options.onProviderSettingsChanged
    // 构造时求值一次作为初始根；后续可通过允许的请求 root 切换。
    this.activeProjectRoot = this.resolveProjectRoot()
    this.currentRoot = this.activeProjectRoot
    if (this.store !== undefined) void this.restore()
  }

  /**
   * 丢弃端点状态（幂等；标记关闭，之后的写入 / 恢复返回可读失败）。
   * 在途写不会取消（原子写半途打断更糟）；用 `flush()` / `disposeAndFlush()` 等待完成。
   */
  dispose(): void {
    this.disposed = true
  }

  /** 标记关闭并等待启动恢复与在途写全部 settle（不抛）。 */
  async disposeAndFlush(): Promise<void> {
    this.disposed = true
    await this.flush()
  }

  /** 等待启动恢复与所有在途持久化写完成（失败不抛；错误已记录在 `persistenceIssues()`）。 */
  async flush(): Promise<void> {
    if (this.restorePromises.size > 0) {
      await Promise.allSettled([...this.restorePromises.values()])
    }
    await this.writeChain.catch(() => undefined)
    while (this.pendingWrites.size > 0) {
      await Promise.allSettled([...this.pendingWrites])
    }
    await this.writeChain.catch(() => undefined)
  }

  /** 本次生命周期内记录的持久化 issue（读 / 写失败、恢复跳过等；副本）。 */
  persistenceIssues(): readonly SettingsStoreIssue[] {
    return [...this.issueList]
  }

  /**
   * 从注入的 store 恢复设置（同根幂等单飞；从不抛）。
   *
   * - global 层全部恢复；project 层按根装入内存镜像，并把**当前根**的覆盖应用到
   *   内核（其它根的覆盖按根保留，切换到该根时应用，不会串到当前根）。
   * - 可选 `root`：指定要恢复并切换到的允许根（受 `allowedRoots` / 单根规则校验）；
   *   省略 = 当前根。已恢复过的根再次 `restore(root)` 只切换当前根。
   * - 内核支持 `seedSettings` 时 provider 尚未注册也能恢复（注册后立即生效）。
   * - 坏文件 / 缺文件：不阻塞，问题进入返回的 `issues` 与 `persistenceIssues()`。
   */
  restore(root?: string): Promise<ProviderSettingsRestoreResult> {
    if (root === undefined) {
      const key = this.currentRoot
      const existing = this.restorePromises.get(key)
      if (existing !== undefined) return existing
      return this.startRestore(key)
    }
    let resolved: { readonly ok: true; readonly root: string } | { readonly ok: false; readonly message: string }
    try {
      resolved = this.resolveProjectRootInput(root, undefined)
    } catch (error) {
      resolved = { ok: false, message: messageOf(error) }
    }
    if (!resolved.ok) {
      const issue: SettingsStoreIssue = { code: 'invalid-root', message: resolved.message }
      this.recordIssue(issue)
      return Promise.resolve({
        ok: false,
        restored: { global: [], project: [] },
        issues: [issue],
      })
    }
    const key = resolved.root
    const existing = this.restorePromises.get(key)
    if (existing !== undefined) {
      if (this.currentRoot === key) return existing
      return existing.then((result) => {
        if (this.disposed) return result
        this.switchProjectRoot(key)
        return { ...result, projectRoot: key }
      })
    }
    return this.startRestore(key)
  }

  private startRestore(root: string): Promise<ProviderSettingsRestoreResult> {
    const existing = this.restorePromises.get(root)
    if (existing !== undefined) return existing
    const promise = this.runRestore(root).catch((error): ProviderSettingsRestoreResult => {
      const issue: SettingsStoreIssue = {
        code: 'restore-failed',
        message: `cannot restore provider settings: ${messageOf(error)}`,
      }
      this.recordIssue(issue)
      return { ok: false, restored: { global: [], project: [] }, issues: [issue] }
    })
    this.restorePromises.set(root, promise)
    return promise
  }

  private async runRestore(root: string): Promise<ProviderSettingsRestoreResult> {
    const issues: SettingsStoreIssue[] = []
    const restored: { global: string[]; project: string[] } = { global: [], project: [] }
    const empty = (ok: boolean): ProviderSettingsRestoreResult => ({
      ok,
      restored: { global: [...restored.global], project: [...restored.project] },
      issues,
    })
    if (this.disposed) {
      const issue: SettingsStoreIssue = { code: 'disposed', message: 'settings endpoint is disposed; persisted settings were not restored' }
      issues.push(issue)
      this.recordIssue(issue)
      return empty(false)
    }
    const store = this.store
    if (store === undefined) return empty(true)

    let loaded: Awaited<ReturnType<SettingsStore['load']>>
    try {
      loaded = await store.load()
    } catch (error) {
      const issue: SettingsStoreIssue = {
        code: 'load-failed',
        message: `cannot load persisted provider settings: ${messageOf(error)}`,
      }
      issues.push(issue)
      this.recordIssue(issue)
      return empty(false)
    }
    for (const issue of loaded.issues) {
      issues.push(issue)
      this.recordIssue(issue)
    }
    if (this.disposed) {
      const issue: SettingsStoreIssue = {
        code: 'disposed',
        message: 'settings endpoint was disposed while loading persisted settings',
      }
      issues.push(issue)
      this.recordIssue(issue)
      return empty(false)
    }

    let platform: LanguagePlatform | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      const issue: SettingsStoreIssue = {
        code: 'platform-unavailable',
        message: `language platform is not available; persisted settings were not restored (${messageOf(error)})`,
      }
      issues.push(issue)
      this.recordIssue(issue)
      return empty(false)
    }
    if (platform === undefined) {
      const issue: SettingsStoreIssue = {
        code: 'platform-unavailable',
        message: 'language platform is not available; persisted settings were not restored',
      }
      issues.push(issue)
      this.recordIssue(issue)
      return empty(false)
    }

    const adopt = (
      providerId: string,
      layer: ProviderSettingsLayer,
      values: StoredProviderSettings,
      layerRoot?: string,
    ): boolean => {
      const seed = (
        platform as unknown as {
          seedSettings?: (
            id: ProviderId,
            layer: ProviderSettingsLayer,
            values: Readonly<Record<string, unknown>>,
            root?: string,
          ) => void
        }
      ).seedSettings
      try {
        if (typeof seed === 'function') {
          seed.call(
            platform,
            providerId as ProviderId,
            layer,
            values,
            layer === 'project' ? layerRoot : undefined,
          )
          return true
        }
        if (!providerExists(platform, providerId as ProviderId)) {
          const issue: SettingsStoreIssue = {
            code: 'provider-unavailable',
            providerId,
            ...(layer === 'project' ? { root } : {}),
            message: `persisted settings for "${providerId}" (${layer}) were not restored: provider is not registered`,
          }
          issues.push(issue)
          this.recordIssue(issue)
          return false
        }
        platform.setSettings(
          providerId as ProviderId,
          layer,
          values,
          layer === 'project' ? layerRoot : undefined,
        )
        return true
      } catch (error) {
        const issue: SettingsStoreIssue = {
          code: 'restore-failed',
          providerId,
          ...(layer === 'project' ? { root } : {}),
          message: `cannot restore settings for "${providerId}" (${layer}): ${messageOf(error)}`,
        }
        issues.push(issue)
        this.recordIssue(issue)
        return false
      }
    }

    for (const [providerId, values] of Object.entries(loaded.global)) {
      if (adopt(providerId, 'global', values)) restored.global.push(providerId)
    }

    // project 层：先保存当前内存根的覆盖，再用 store 读出的各根覆盖刷新内存镜像。
    this.snapshotCurrentRoot()
    let targetLayerLoaded = false
    for (const [entryRoot, providers] of Object.entries(loaded.project)) {
      // 白名单模式下持久化键统一为规范路径（兼容旧文件里的软链 / 非规范根）。
      const normalizedRoot =
        this.allowedRoots === undefined ? entryRoot : this.canonicalRootOf(entryRoot)
      const layer = new Map<string, Record<string, unknown>>()
      for (const [providerId, values] of Object.entries(providers)) {
        layer.set(providerId, cloneRecord(values))
        this.knownProviderIds.add(providerId)
      }
      if (layer.size > 0) this.projectLayers.set(normalizedRoot, layer)
      else this.projectLayers.delete(normalizedRoot)
      if (normalizedRoot === root) targetLayerLoaded = true
    }
    if (!targetLayerLoaded) this.projectLayers.delete(root)

    // 其它根：它们的 project 覆盖也装入内核对应 root 槽（多根 LSP 会话的 settingsFor 直接
    // 按自己的 root 读取，不必等设置端点先切到该根）。最后装目标根，让不带 root 的兼容
    // 读取仍指向目标 / 当前根。
    for (const [mirrorRoot, layer] of this.projectLayers) {
      if (mirrorRoot === root) continue
      for (const [providerId, values] of layer) {
        this.knownProviderIds.add(providerId)
        try {
          if (typeof platform.seedSettings === 'function') {
            platform.seedSettings(providerId as ProviderId, 'project', values, mirrorRoot)
          } else if (providerExists(platform, providerId as ProviderId)) {
            platform.setSettings(providerId as ProviderId, 'project', values, mirrorRoot)
          }
        } catch {
          // 单个 provider 写入失败不影响其它恢复
        }
      }
    }

    // 把目标根的 project 覆盖装进内核（其它根在内核里的 project 层保持不动）。
    // 目标根没有覆盖的 provider 以带 root 的空值清除该根自己的槽，rootless 最近层也随之
    // 回到目标根。
    const targetLayer = this.projectLayers.get(root) ?? new Map<string, Record<string, unknown>>()
    const known = new Set<string>(this.knownProviderIds)
    try {
      for (const view of platform.providers()) known.add(view.descriptor.id)
    } catch {
      // 列表不可用时只按已知 id 清理
    }
    for (const providerId of known) {
      this.knownProviderIds.add(providerId)
      if (targetLayer.has(providerId)) continue
      try {
        if (typeof platform.seedSettings === 'function') {
          platform.seedSettings(providerId as ProviderId, 'project', {}, root)
        } else if (providerExists(platform, providerId as ProviderId)) {
          platform.setSettings(providerId as ProviderId, 'project', {}, root)
        }
      } catch {
        // 单个 provider 清理失败不影响其它恢复
      }
    }
    for (const [providerId, values] of targetLayer.entries()) {
      this.knownProviderIds.add(providerId)
      if (adopt(providerId, 'project', values, root)) restored.project.push(providerId)
    }
    this.currentRoot = root
    return {
      ok: issues.length === 0,
      restored: { global: [...restored.global], project: [...restored.project] },
      projectRoot: root,
      issues,
    }
  }

  private recordIssue(issue: SettingsStoreIssue): void {
    this.issueList.push(issue)
    if (this.issueList.length > 100) this.issueList.splice(0, this.issueList.length - 100)
    if (this.onIssue === undefined) return
    try {
      this.onIssue(issue)
    } catch {
      // 上报回调失败不影响端点。
    }
  }

  private projectRootOf(): string {
    return this.currentRoot
  }

  /** 工作区根规范路径：能 realpath 时用真实路径（软链根与目标根视为同一目录），否则按 resolve。 */
  private canonicalRootOf(raw: string): string {
    const resolved = resolve(raw)
    try {
      return realpathSync(resolved)
    } catch {
      return resolved
    }
  }

  /**
   * 校验并规范化一次请求 / 恢复里的可选 root。
   *
   * - 省略：使用当前根（`currentRoot`）。
   * - 无 `allowedRoots`：必须与当前根相同（保持单根拒绝语义）。
   * - 有 `allowedRoots`：候选 root 必须解析为白名单中某个根（按真实路径 / resolve 比较）；
   *   返回白名单项的规范根，由调用方切换当前根。
   */
  private resolveProjectRootInput(
    rootRaw: unknown,
    sessionId: string | undefined,
  ): { readonly ok: true; readonly root: string } | { readonly ok: false; readonly message: string } {
    let candidateRaw = rootRaw
    // 只带 sessionId 的请求（IDE 配置页 / 状态条）按当前会话的工作区根解析；
    // 否则会错误地落到 Host 进程 cwd（例如 /Users/zhian）。
    if (
      candidateRaw === undefined &&
      typeof sessionId === 'string' &&
      sessionId !== '' &&
      this.sessionRoot !== undefined
    ) {
      try {
        const sessionCwd = this.sessionRoot(sessionId)
        if (typeof sessionCwd === 'string' && sessionCwd.trim() !== '') candidateRaw = sessionCwd
      } catch {
        // 会话根解析失败按未给出 root 处理。
      }
    }
    if (candidateRaw === undefined) return { ok: true, root: this.currentRoot }
    if (
      typeof candidateRaw !== 'string' ||
      candidateRaw.trim() === '' ||
      candidateRaw.includes('\0') ||
      !isAbsolute(candidateRaw)
    ) {
      return { ok: false, message: 'root must be an absolute workspace path' }
    }
    const requested = resolve(candidateRaw)
    if (this.allowedRoots === undefined) {
      if (requested !== this.currentRoot) {
        return {
          ok: false,
          message: `project root "${requested}" does not match the active workspace root "${this.currentRoot}"`,
        }
      }
      return { ok: true, root: requested }
    }
    let allowed: readonly string[]
    try {
      allowed = this.allowedRoots({
        root: requested,
        ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
      })
    } catch (error) {
      return { ok: false, message: `cannot determine allowed workspace roots: ${messageOf(error)}` }
    }
    const candidate = this.canonicalRootOf(requested)
    for (const rawCandidate of Array.isArray(allowed) ? allowed : []) {
      if (typeof rawCandidate !== 'string' || rawCandidate.trim() === '') continue
      const allowedResolved = resolve(rawCandidate.trim())
      const allowedCanonical = this.canonicalRootOf(allowedResolved)
      if (allowedResolved === requested || allowedCanonical === candidate) {
        return { ok: true, root: allowedCanonical }
      }
    }
    return {
      ok: false,
      message: `workspace root "${candidate}" is not an allowed workspace`,
    }
  }

  /** 把当前根在内核里的 project 覆盖（含直接经内核写入 / 尚未落镜像的变更）记到内存镜像。 */
  private snapshotCurrentRoot(): void {
    const platform = this.platformOf()
    if (platform === undefined) return
    const ids = new Set<string>(this.knownProviderIds)
    try {
      for (const view of platform.providers()) ids.add(view.descriptor.id)
    } catch {
      // 列表不可用：按已知 id 快照
    }
    const layer = new Map<string, Record<string, unknown>>()
    for (const providerId of ids) {
      this.knownProviderIds.add(providerId)
      let values: Record<string, unknown>
      try {
        // 读取当前根自己的 project 层（含历史无 root 写入的兼容默认层回退）。
        values = cloneRecord(
          platform.settingsOf(providerId as ProviderId, this.currentRoot).layers.project,
        )
      } catch {
        continue
      }
      if (Object.keys(values).length > 0) layer.set(providerId, values)
    }
    if (layer.size > 0) this.projectLayers.set(this.currentRoot, layer)
    else this.projectLayers.delete(this.currentRoot)
  }

  /**
   * 把指定根的 project 覆盖写入内核对应 root 的槽；不改 `currentRoot`。
   *
   * 内核按 root 独立保存 project 层：这里只更新目标根的槽（没有覆盖的 provider 以
   * 空值清除该根自己的槽），其它根在内核里的 project 覆盖保持不变。
   */
  private applyProjectLayerToKernel(targetRoot: string): void {
    const platform = this.platformOf()
    if (platform === undefined) return
    const ids = new Set<string>(this.knownProviderIds)
    try {
      for (const view of platform.providers()) {
        ids.add(view.descriptor.id)
        this.knownProviderIds.add(view.descriptor.id)
      }
    } catch {
      // 列表不可用：按已知 id 切换
    }
    const targetLayer = this.projectLayers.get(targetRoot) ?? new Map<string, Record<string, unknown>>()
    for (const providerId of new Set([...ids, ...targetLayer.keys()])) {
      this.knownProviderIds.add(providerId)
      const values = cloneRecord(targetLayer.get(providerId) ?? {})
      try {
        if (typeof platform.seedSettings === 'function') {
          platform.seedSettings(providerId as ProviderId, 'project', values, targetRoot)
        } else if (providerExists(platform, providerId as ProviderId)) {
          platform.setSettings(providerId as ProviderId, 'project', values, targetRoot)
        }
      } catch {
        // 单个 provider 写入失败不影响其它 provider
      }
    }
  }

  /** 切换当前 project 根：快照旧根内核值 → 应用目标根覆盖。 */
  private switchProjectRoot(targetRoot: string): void {
    if (targetRoot === this.currentRoot) return
    this.snapshotCurrentRoot()
    this.refreshRootFromKernel(targetRoot)
    this.applyProjectLayerToKernel(targetRoot)
    this.currentRoot = targetRoot
  }

  /**
   * 把内核里目标 root 已有的非空 project 覆盖并入镜像（不引入无 root 的兼容默认层）。
   *
   * 用于保护直接经内核 `seedSettings(..., root)` 写入、但镜像尚未见过的值：列表 / 写入
   * 切换 root 时不会把它用空镜像覆盖掉。
   */
  private refreshRootFromKernel(targetRoot: string): void {
    const platform = this.platformOf()
    if (platform === undefined || typeof platform.projectRootsOf !== 'function') return
    const ids = new Set<string>(this.knownProviderIds)
    try {
      for (const view of platform.providers()) {
        ids.add(view.descriptor.id)
        this.knownProviderIds.add(view.descriptor.id)
      }
    } catch {
      // 列表不可用：只刷新已知 id
    }
    for (const providerId of ids) {
      let roots: readonly string[]
      try {
        roots = platform.projectRootsOf(providerId as ProviderId)
      } catch {
        continue
      }
      if (!roots.includes(targetRoot)) continue
      try {
        const values = cloneRecord(
          platform.settingsOf(providerId as ProviderId, targetRoot).layers.project,
        )
        if (Object.keys(values).length > 0) {
          this.mirrorProjectValues(targetRoot, providerId, values)
        }
      } catch {
        // 单个 provider 刷新失败不影响其它
      }
    }
  }

  /** 更新某个根 / provider 的内存 project 覆盖镜像（空对象删除）。 */
  private mirrorProjectValues(
    root: string,
    providerId: string,
    values: Record<string, unknown>,
  ): void {
    this.knownProviderIds.add(providerId)
    const layer = this.projectLayers.get(root) ?? new Map<string, Record<string, unknown>>()
    if (Object.keys(values).length === 0) layer.delete(providerId)
    else layer.set(providerId, cloneRecord(values))
    if (layer.size > 0) this.projectLayers.set(root, layer)
    else this.projectLayers.delete(root)
  }

  private resolveProjectRoot(): string {
    let configured: string | undefined
    try {
      const value = this.projectRoot
      configured = typeof value === 'function' ? value() : value
    } catch {
      configured = undefined
    }
    const resolved =
      typeof configured === 'string' && configured.trim() !== ''
        ? resolve(configured)
        : resolve(process.cwd())
    // 白名单模式与其他允许根的 realpath 规范化保持一致；单根模式保留原 resolve 语义。
    return this.allowedRoots === undefined ? resolved : this.canonicalRootOf(resolved)
  }

  private platformOf(): LanguagePlatform | undefined {
    const value = this.platform
    return typeof value === 'function' ? value() : value
  }

  /**
   * 列出已注册 provider 的元数据 / 状态 / Schema / 设置；单个 provider 出错不影响列表。
   *
   * 多根工作区可传 `{ root }`（或 root 字符串）：校验允许后切换到该根的 project 层
   * 再投影列表。省略则列出当前根。
   */
  listProviders(input?: ProviderSettingsListOptions | string): ProviderSettingsListResult {
    let targetRoot = this.currentRoot
    if (input !== undefined) {
      const rawRoot = typeof input === 'string' ? input : input.root
      const sessionId = typeof input === 'string' ? undefined : input.sessionId
      if (rawRoot !== undefined || (typeof sessionId === 'string' && sessionId !== '')) {
        let resolved: { readonly ok: true; readonly root: string } | { readonly ok: false; readonly message: string }
        try {
          resolved = this.resolveProjectRootInput(rawRoot, sessionId)
        } catch (error) {
          return { ok: false, message: messageOf(error) }
        }
        if (!resolved.ok) return { ok: false, message: resolved.message }
        try {
          this.switchProjectRoot(resolved.root)
        } catch (error) {
          return { ok: false, message: `cannot switch workspace root: ${messageOf(error)}` }
        }
        targetRoot = resolved.root
      }
    }
    let platform: LanguagePlatform | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      return { ok: false, message: `cannot access language platform: ${messageOf(error)}` }
    }
    if (platform === undefined) {
      return { ok: false, message: 'language platform is not available in this host' }
    }
    let views: readonly { readonly descriptor: ProviderDescriptor }[]
    try {
      views = platform.providers()
    } catch (error) {
      return { ok: false, message: `cannot list providers: ${messageOf(error)}` }
    }
    const providers: ProviderSettingsView[] = []
    for (const view of views) {
      const candidate = view as unknown as {
        readonly descriptor?: ProviderDescriptor
        readonly id?: unknown
      }
      // 真实内核返回 `{ descriptor, implementation, ... }`；测试替身若直接给 descriptor 也接受。
      const descriptor =
        candidate?.descriptor ??
        (typeof candidate?.id === 'string' ? (view as unknown as ProviderDescriptor) : undefined)
      if (descriptor === undefined || descriptor === null) continue
      try {
        // 显式传本次请求对应的 root（并发 / 多根时即使在列表构建期间 currentRoot
        // 被其它请求切换，也不会读到别家的 project 层）。
        providers.push(providerViewOf(platform, descriptor, targetRoot))
      } catch {
        // 连投影都构造不出来的单个 provider 直接跳过，不影响其它项。
      }
    }
    let languages: ProviderLanguageSummary[] | undefined
    if (typeof platform.languages === 'function') {
      try {
        languages = platform.languages().map((language) => ({
          id: language.id,
          name:
            typeof language.name === 'string' && language.name.trim() !== ''
              ? language.name
              : language.id,
        }))
      } catch {
        languages = undefined
      }
    }
    return {
      ok: true,
      providers,
      ...(languages === undefined ? {} : { languages }),
    }
  }

  /**
   * 按项目持久启用 / 禁用某个 provider：在当前项目层的已有值上只改 `enabled`，
   * 保留该层的其它字段；走与 IDE 设置表单相同的校验、持久化与变更通知。
   *
   * @param providerId - provider id。
   * @param enabled - false = 在此项目中禁用；true = 重新启用（项目层显式覆盖）。
   * @param input - 可选 root / sessionId；省略时落到当前活动根。
   * @returns 成功 / 可读失败（未知 provider、root 越界或 Schema 拒绝都会失败）。
   */
  async setProjectEnabled(
    providerId: string,
    enabled: boolean,
    input: { readonly root?: string; readonly sessionId?: string } = {},
  ): Promise<ProviderProjectEnabledResult> {
    const resolved = this.resolveProjectRootInput(input.root, input.sessionId)
    if (!resolved.ok) return { ok: false, message: resolved.message }
    const root = resolved.root
    let platform: LanguagePlatform | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      return { ok: false, message: `cannot access language platform: ${messageOf(error)}` }
    }
    if (platform === undefined) {
      return { ok: false, message: 'language platform is not available in this host' }
    }
    let exists = false
    try {
      exists = providerExists(platform, providerId as ProviderId)
    } catch (error) {
      return { ok: false, message: `cannot look up provider "${providerId}": ${messageOf(error)}` }
    }
    if (!exists) return { ok: false, message: `provider "${providerId}" is not registered` }

    // 先把内核里目标 root 的已有 project 覆盖并入镜像，再只改 enabled，避免覆盖该
    // provider 在此项目里的其它设置（binary.path / arguments / env 等）。
    this.snapshotCurrentRoot()
    this.refreshRootFromKernel(root)
    const current = cloneRecord(this.projectLayers.get(root)?.get(providerId) ?? {})
    const saved = await this.saveSettings({
      providerId,
      layer: 'project',
      values: { ...current, enabled },
      root,
    })
    if (saved.ok) return { ok: true }
    const first = saved.issues?.[0]
    return {
      ok: false,
      message: first?.message ?? saved.message ?? `cannot update project settings for "${providerId}"`,
      ...(saved.issues === undefined ? {} : { issues: saved.issues }),
    }
  }

  /**
   * 写入某一层设置（整层替换；`{}` 清除该层覆盖）。
   *
   * 校验顺序：请求形状 → provider 存在 → 大小 → root（project）→ Schema（本层 + 合并结果）。
   * 任何校验失败都不写入；成功返回写后重新解析的 `settings`。
   *
   * 同步方法保持既有语义；注入 store 时写盘是**异步排队**的（失败只记 issue，不回滚
   * 内存层）。HTTP POST 与需要「写盘确认」的调用应使用 `saveSettings()`。
   */
  setSettings(input: ProviderSettingsUpdateInput): ProviderSettingsUpdateResult {
    if (this.disposed) return { ok: false, message: 'settings endpoint is disposed' }
    const applied = this.applySettings(input)
    if (!applied.result.ok) return applied.result
    if (applied.write !== undefined) {
      const write = applied.write
      const change = applied.change
      // 注入 store 时：等异步写盘成功后再通知（写盘失败只记 issue，不通知）；
      // 没有 store（纯内存）时立即通知。
      void this.persist(write).then(
        () => {
          if (change !== undefined) void this.notifySettingsChanged(change)
        },
        (error) => {
          this.recordIssue({
            code: 'persist-failed',
            providerId: write.providerId,
            ...(write.root === undefined ? {} : { root: write.root }),
            message: `cannot persist settings for "${write.providerId}" (${write.layer}): ${messageOf(error)}`,
          })
        },
      )
    } else if (applied.change !== undefined) {
      // 纯内存同步路径：无法等待异步回调；回调失败由 notifySettingsChanged 记录 issue。
      void this.notifySettingsChanged(applied.change)
    }
    return applied.result
  }

  /**
   * 校验 → 内核写 → **等待** store.save（HTTP `POST /settings` 使用）。
   *
   * 写盘失败：把内存层回滚到写前值并返回 `{ ok:false, message }`（不谎报成功）。
   * 写操作串行执行，避免并发回滚互相覆盖；从不抛。
   */
  async saveSettings(input: ProviderSettingsUpdateInput): Promise<ProviderSettingsUpdateResult> {
    if (this.disposed) return { ok: false, message: 'settings endpoint is disposed' }
    const run = async (): Promise<ProviderSettingsUpdateResult> => {
      if (this.disposed) return { ok: false, message: 'settings endpoint is disposed' }
      // 启动恢复进行中时先等它落地，避免刚保存的层被随后恢复的旧值覆盖。
      if (this.store !== undefined && this.restorePromises.size > 0) {
        await Promise.all(
          [...this.restorePromises.values()].map((promise) => promise.catch(() => undefined)),
        )
        if (this.disposed) return { ok: false, message: 'settings endpoint is disposed' }
      }
      const applied = this.applySettings(input)
      if (!applied.result.ok) return applied.result
      const write = applied.write
      if (write !== undefined) {
        try {
          await this.persist(write)
        } catch (error) {
          let rollback = ''
          if (write.previous !== undefined) {
            try {
              const platform = this.platformOf()
              if (platform === undefined) throw new Error('language platform is not available')
              if (write.layer === 'project' && write.root !== undefined && this.currentRoot !== write.root) {
                this.switchProjectRoot(write.root)
              }
              platform.setSettings(
                write.providerId,
                write.layer,
                write.previous,
                write.layer === 'project' ? write.root : undefined,
              )
              if (write.layer === 'project' && write.root !== undefined) {
                this.mirrorProjectValues(write.root, write.providerId, write.previous)
              }
              rollback = '; in-memory layer restored'
            } catch (rollbackError) {
              rollback = `; in-memory layer could not be restored: ${messageOf(rollbackError)}`
            }
          }
          const message = `cannot persist settings for "${write.providerId}" (${write.layer}): ${messageOf(error)}${rollback}`
          this.recordIssue({
            code: 'persist-failed',
            providerId: write.providerId,
            ...(write.root === undefined ? {} : { root: write.root }),
            message,
          })
          return { ok: false, message }
        }
      }
      // 回调失败只记 issue，不把已落盘的保存报成失败 / 不执行回滚。
      if (applied.change !== undefined) await this.notifySettingsChanged(applied.change)
      return applied.result
    }
    const queued = this.writeChain.then(run, run).catch(
      (error): ProviderSettingsUpdateResult => ({
        ok: false,
        message: `cannot save settings: ${messageOf(error)}`,
      }),
    )
    this.writeChain = queued.then(
      () => undefined,
      () => undefined,
    )
    return queued
  }

  /** 通知宿主 provider 有效设置变化（失败只记录 issue，不影响保存结果）。 */
  private async notifySettingsChanged(change: {
    readonly providerId: ProviderId
    readonly root?: string
  }): Promise<void> {
    const callback = this.onProviderSettingsChanged
    if (callback === undefined) return
    try {
      if (change.root === undefined) await callback(change.providerId)
      else await callback(change.providerId, change.root)
    } catch (error) {
      this.recordIssue({
        code: 'settings-changed-failed',
        providerId: change.providerId,
        ...(change.root === undefined ? {} : { root: change.root }),
        message: `provider settings were saved, but notifying the host failed for "${change.providerId}": ${messageOf(error)}`,
      })
    }
  }

  private persist(write: SettingsWrite): Promise<void> {
    const store = this.store
    if (store === undefined) return Promise.resolve()
    const promise = Promise.resolve().then(() =>
      store.save(write.providerId, write.layer, write.values, write.root),
    )
    this.pendingWrites.add(promise)
    const release = (): void => {
      this.pendingWrites.delete(promise)
    }
    promise.then(release, release)
    return promise
  }

  /**
   * 校验并落内核（不碰 store）；成功时给出待持久化的写描述（仅注入 store 时）。
   */
  private applySettings(input: ProviderSettingsUpdateInput): AppliedSettings {
    const raw: unknown = input
    if (!isRecord(raw)) return { result: { ok: false, message: 'settings request must be a JSON object' } }

    const providerIdRaw = raw['providerId']
    if (typeof providerIdRaw !== 'string' || providerIdRaw.trim() === '') {
      return { result: { ok: false, message: 'providerId must be a non-empty string' } }
    }
    const providerId = providerIdRaw as ProviderId

    const layerRaw = raw['layer']
    if (layerRaw !== 'global' && layerRaw !== 'project') {
      return { result: { ok: false, message: 'layer must be "global" or "project"' } }
    }
    const layer: ProviderSettingsLayer = layerRaw

    const valuesRaw = raw['values']
    if (!isPlainObject(valuesRaw)) {
      return { result: { ok: false, message: 'values must be a plain JSON object' } }
    }
    const values = valuesRaw

    let serialized: string | undefined
    try {
      serialized = JSON.stringify(values)
    } catch {
      return { result: { ok: false, message: 'values must be JSON-serializable' } }
    }
    if (
      serialized !== undefined &&
      Buffer.byteLength(serialized, 'utf8') > MAX_PROVIDER_SETTINGS_VALUE_BYTES
    ) {
      return {
        result: {
          ok: false,
          message: `settings values exceed the ${String(MAX_PROVIDER_SETTINGS_VALUE_BYTES)} byte limit`,
        },
      }
    }

    let writeRoot: string | undefined
    let targetProjectRoot: string | undefined
    if (layer === 'project') {
      const rootRaw = raw['root']
      const sessionIdRaw = raw['sessionId']
      const sessionId =
        typeof sessionIdRaw === 'string' && sessionIdRaw !== '' ? sessionIdRaw : undefined
      const resolvedRoot = this.resolveProjectRootInput(rootRaw, sessionId)
      if (!resolvedRoot.ok) return { result: { ok: false, message: resolvedRoot.message } }
      targetProjectRoot = resolvedRoot.root
      if (this.store !== undefined) writeRoot = targetProjectRoot
    }

    let platform: LanguagePlatform | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      return { result: { ok: false, message: `cannot access language platform: ${messageOf(error)}` } }
    }
    if (platform === undefined) {
      return { result: { ok: false, message: 'language platform is not available in this host' } }
    }
    let exists: boolean
    try {
      exists = providerExists(platform, providerId)
    } catch (error) {
      return {
        result: { ok: false, message: `cannot look up provider "${providerId}": ${messageOf(error)}` },
      }
    }
    if (!exists) return { result: { ok: false, message: `provider "${providerId}" is not registered` } }

    // project 写入前先把当前根在内核里的 project 覆盖同步进镜像（兼容直接经内核写入），
    // 并把目标 root 在内核里已有的非空覆盖并入镜像（直接 seedSettings 的 root 层）。
    if (layer === 'project') {
      this.snapshotCurrentRoot()
      if (targetProjectRoot !== undefined) this.refreshRootFromKernel(targetProjectRoot)
    }

    let schema: SettingsSchema | undefined
    try {
      schema =
        typeof platform.settingsSchemaOf === 'function' ? platform.settingsSchemaOf(providerId) : undefined
    } catch (error) {
      return {
        result: {
          ok: false,
          message: `cannot read settings schema for "${providerId}": ${messageOf(error)}`,
        },
      }
    }

    if (schema !== undefined) {
      let current: ResolvedProviderSettings
      try {
        current = settingsViewOf(platform.settingsOf(providerId))
      } catch (error) {
        return {
          result: {
            ok: false,
            message: `cannot read current settings for "${providerId}": ${messageOf(error)}`,
          },
        }
      }
      const existingGlobal = current.layers.global
      const existingProject =
        layer === 'project' && targetProjectRoot !== undefined
          ? cloneRecord(this.projectLayers.get(targetProjectRoot)?.get(providerId) ?? {})
          : current.layers.project
      const nextGlobal = layer === 'global' ? values : existingGlobal
      const nextProject = layer === 'project' ? values : existingProject
      let layerIssues: readonly SettingsSchemaIssue[]
      let merged: ResolvedProviderSettings
      try {
        layerIssues = validateSettingsValue(partialSchemaOf(schema), values)
        merged = resolveProviderSettings(schema, { global: nextGlobal, project: nextProject })
      } catch (error) {
        return {
          result: {
            ok: false,
            message: `cannot validate settings for "${providerId}": ${messageOf(error)}`,
          },
        }
      }
      const issues = dedupeIssues([...layerIssues, ...merged.issues])
      if (issues.length > 0) return { result: { ok: false, issues } }
    }

    // 写前层值（用于变化检测与写盘失败回滚）。
    let previousLayer: Record<string, unknown>
    if (layer === 'global') {
      try {
        previousLayer = cloneRecord(platform.settingsOf(providerId).layers.global)
      } catch {
        previousLayer = {}
      }
    } else {
      previousLayer = cloneRecord(
        this.projectLayers.get(targetProjectRoot as string)?.get(providerId) ?? {},
      )
    }

    // 多根：先切换到请求的根（快照旧根镜像 → 把目标根的 project 覆盖写入内核对应 root 槽）。
    // 内核按 root 独立保存 project 层，切换不会清掉其它根的覆盖。
    if (layer === 'project' && targetProjectRoot !== undefined && targetProjectRoot !== this.currentRoot) {
      try {
        this.switchProjectRoot(targetProjectRoot)
      } catch (error) {
        return {
          result: {
            ok: false,
            message: `cannot switch workspace root to "${targetProjectRoot}": ${messageOf(error)}`,
          },
        }
      }
    }

    let previous: Record<string, unknown> | undefined
    if (this.store !== undefined) {
      previous = cloneRecord(previousLayer)
    }
    // project 的“有效设置是否变化”以目标 root 写前 / 写后的解析值比较（例如把 project
    // 写成与 global 相同的值，有效值不变则不通知）；global 按层值变化比较（任意 global
    // 层变化都让全部 root 的会话失效）。
    let beforeEffective: string | undefined
    if (layer === 'project' && targetProjectRoot !== undefined) {
      try {
        beforeEffective = canonicalJson(platform.settingsOf(providerId, targetProjectRoot).value)
      } catch {
        beforeEffective = undefined
      }
    }
    try {
      platform.setSettings(
        providerId,
        layer,
        values,
        layer === 'project' ? targetProjectRoot : undefined,
      )
    } catch (error) {
      return {
        result: { ok: false, message: `cannot save settings for "${providerId}": ${messageOf(error)}` },
      }
    }
    if (layer === 'project' && targetProjectRoot !== undefined) {
      this.mirrorProjectValues(targetProjectRoot, providerId, values)
    }
    let settings: ResolvedProviderSettings
    try {
      settings = settingsViewOf(
        layer === 'project' && targetProjectRoot !== undefined
          ? platform.settingsOf(providerId, targetProjectRoot)
          : platform.settingsOf(providerId),
      )
    } catch (error) {
      return {
        result: {
          ok: false,
          message: `settings for "${providerId}" were saved but could not be read back: ${messageOf(error)}`,
        },
      }
    }
    const write: SettingsWrite | undefined =
      this.store === undefined
        ? undefined
        : {
            providerId,
            layer,
            values: cloneRecord(values),
            ...(writeRoot === undefined ? {} : { root: writeRoot }),
            ...(previous === undefined ? {} : { previous }),
          }
    const changed =
      layer === 'global'
        ? canonicalJson(previousLayer) !== canonicalJson(values)
        : beforeEffective === undefined
          ? canonicalJson(previousLayer) !== canonicalJson(values)
          : beforeEffective !== canonicalJson(settings.value)
    const change =
      changed
        ? {
            providerId,
            ...(layer === 'project' && targetProjectRoot !== undefined
              ? { root: targetProjectRoot }
              : {}),
          }
        : undefined
    return {
      result: { ok: true, settings },
      ...(write === undefined ? {} : { write }),
      ...(change === undefined ? {} : { change }),
    }
  }
}

// ─────────────────────────────── HTTP 层 ───────────────────────────────

const LOOPBACK_ORIGIN_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'])

/**
 * `Origin` 头校验（纵深防御）：同源 GET 可能不带 Origin（放行），但带了就必须是
 * 回环 http(s) 源；`null`（沙箱 iframe / file 页）与外部源拒绝。W3 的
 * `sec-fetch-site: cross-site` 围栏对不发送该头的旧客户端无效，这一层补上。
 */
export function originTrusted(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (LOOPBACK_ORIGIN_HOSTNAMES.has(parsed.hostname)) return true
  // 宿主显式绑定所有网卡时（`webServer.host === '0.0.0.0'`）允许与 Host 同名的
  // 同源页面（W3 的 hostTrusted 对同一形态放行）；其它外部源仍拒绝。
  const host = req.headers.host
  if (typeof host === 'string' && host !== '') {
    const hostname = host.startsWith('[')
      ? host.slice(0, host.indexOf(']') + 1) || host
      : (host.split(':')[0] ?? host)
    return parsed.hostname === hostname
  }
  return false
}

/** GET 围栏：回环 Host、非跨站、GET。 */
export function gateListRoute(req: IncomingMessage, res: ServerResponse, host: string | undefined): boolean {
  if (!hostTrusted(req, host)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }
  if (!originTrusted(req)) {
    sendJson(res, 403, { ok: false, error: 'cross-origin requests are not allowed' })
    return false
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method not allowed' })
    return false
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    sendJson(res, 403, { ok: false, error: 'cross-site requests are not allowed' })
    return false
  }
  return true
}

function handleFailure(res: ServerResponse): void {
  if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
  else res.end()
}

/**
 * 注册 Provider 列表 / 设置路由。
 *
 * 路由不显式声明 `auth`，沿用宿主默认的 `'required'`（与 W3 的 Feature 路由一致）。
 * 返回幂等卸载函数：插件卸载时把两条路由都摘掉。
 *
 * @param webServer - 宿主 webServer（或测试替身）。
 * @param endpoint - 设置端点。
 * @returns 卸载函数。
 */
export function registerSettingsRoutes(
  webServer: WebServerRouteLike,
  endpoint: SettingsEndpoint,
): () => void {
  const disposers: (() => void)[] = []

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_PROVIDERS_ROUTE,
      handler: (req, res) => {
        void (async () => {
          if (!gateListRoute(req, res, webServer.host)) return
          let root: string | undefined
          let sessionId: string | undefined
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const rootParam = url.searchParams.get('root')
            const sessionParam = url.searchParams.get('sessionId')
            if (rootParam !== null && rootParam.trim() !== '') root = rootParam.trim()
            if (sessionParam !== null && sessionParam.trim() !== '') sessionId = sessionParam.trim()
          } catch {
            // 非法 URL：按无查询参数处理
          }
          sendJson(
            res,
            200,
            root === undefined && sessionId === undefined
              ? endpoint.listProviders()
              : endpoint.listProviders({
                  ...(root === undefined ? {} : { root }),
                  ...(sessionId === undefined ? {} : { sessionId }),
                }),
          )
        })().catch(() => {
          handleFailure(res)
        })
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_SETTINGS_ROUTE,
      handler: (req, res) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          if (!originTrusted(req)) {
            sendJson(res, 403, { ok: false, error: 'cross-origin requests are not allowed' })
            return
          }
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' })
            return
          }
          sendJson(
            res,
            200,
            await endpoint.saveSettings(body.value as unknown as ProviderSettingsUpdateInput),
          )
        })().catch(() => {
          handleFailure(res)
        })
      },
    }),
  )

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 卸载期间的重复摘除不应影响其它清理。
      }
    }
  }
}
