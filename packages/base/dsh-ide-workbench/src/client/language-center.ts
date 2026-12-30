/**
 * W8：语言中心的数据面。
 *
 * ## 职责
 *
 * - 把 `/devtools-languages/providers` 的顶层 `languages` 名称表归一成显示名；
 * - 按 provider 的 `languages` 分组（多语言 provider 只出现一次，组标题由后端名称
 *   或 language id 兜底拼出；没有语言的 provider 归入中性的「其它工具」组）；
 * - 语言服务状态 / 日志 / 启动、重启与停止操作的 HTTP 客户端（支持注入 fetch）。
 *
 * ## 边界
 *
 * 纯数据层：不 import React / DOM / 宿主实现，也不含任何具体语言或 provider id。
 * 所有 HTTP 客户端**永不抛**：网络错误、非 2xx、坏 JSON 都降级成可读的 `ok:false`
 * 结果，由视图决定隐藏状态区 / 展示一行提示，不影响设置表单渲染。
 */
import type {
  ProviderSettingsFetcher,
  ProviderSettingsProvider,
} from './provider-settings.js'

// ────────────────────────────── 路由 ──────────────────────────────

/** 语言服务状态列表（GET）。 */
export const LANGUAGE_SERVERS_ROUTE = '/devtools-languages/servers'

/** 语言服务操作（POST JSON：启动 / 重启 / 停止 / 项目级启停）。 */
export const LANGUAGE_SERVER_ACTION_ROUTE = '/devtools-languages/server-action'

/** 语言服务日志（GET，`providerId` + 可选 `root`）。 */
export const LANGUAGE_SERVER_LOGS_ROUTE = '/devtools-languages/server-logs'

/** 受管语言服务产物列表（GET）。 */
export const LANGUAGE_ARTIFACTS_ROUTE = '/devtools-languages/artifacts'

/** 受管语言服务产物安装（POST JSON：`{ providerId, artifactId }`）。 */
export const LANGUAGE_ARTIFACT_INSTALL_ROUTE = '/devtools-languages/artifacts/install'

/** 受管语言服务产物安装取消（POST JSON：`{ jobId }`）。 */
export const LANGUAGE_ARTIFACT_CANCEL_ROUTE = '/devtools-languages/artifacts/cancel'

/** 语言服务缺失时自动安装的全局偏好（GET / POST JSON `{ enabled }`）。 */
export const LANGUAGE_AUTO_INSTALL_ROUTE = '/devtools-languages/auto-install'

// ────────────────────────────── 数据形状 ──────────────────────────────

/** 顶层 `languages: [{ id, name }]` 的显示名条目。 */
export interface ProviderLanguageName {
  readonly id: string
  readonly name: string
}

/** 宿主的语言服务状态枚举。 */
export const LANGUAGE_SERVER_STATES = [
  'starting',
  'installing',
  'ready',
  'failed',
  'stopped',
  'disabled',
] as const

export type LanguageServerState = (typeof LANGUAGE_SERVER_STATES)[number]

/** `installing` 阶段的可选进度（artifact / 百分比 / 阶段说明）。 */
export interface LanguageServerProgress {
  readonly artifactId?: string
  readonly percent?: number
  readonly message?: string
}

/** `GET /devtools-languages/servers` 返回的单个状态视图。 */
export interface LanguageServerStatusView {
  readonly providerId: string
  readonly root?: string
  readonly languageId?: string
  readonly state: LanguageServerState
  readonly healthy: boolean
  readonly progress?: LanguageServerProgress
  readonly message?: string
  readonly code?: string
  readonly pid?: number
  readonly logTail?: string
  /** 该 root 由项目层 `enabled=false` 显式禁止（state 同时为 disabled）。 */
  readonly projectDisabled?: boolean
}

/** `GET /devtools-languages/servers` 的读取结果。 */
export type LanguageServerStatusesResult =
  | { readonly ok: true; readonly servers: readonly LanguageServerStatusView[] }
  | { readonly ok: false; readonly servers: readonly []; readonly message: string }

/** 可执行的语言服务操作。 */
export type LanguageServerActionKind =
  | 'start'
  | 'restart'
  | 'stop'
  | 'disable-project'
  | 'enable-project'

/** `POST /devtools-languages/server-action` 的请求体。 */
export interface LanguageServerActionRequest {
  readonly action: LanguageServerActionKind
  readonly providerId: string
  readonly root?: string
  readonly sessionId?: string
  readonly languageId?: string
}

/** `GET /devtools-languages/servers` 的可选工作区过滤。 */
export interface LanguageServerStatusQuery {
  readonly root?: string
  readonly sessionId?: string
}

/** 操作结果：失败时带可读 message（不抛到 UI）。 */
export type LanguageServerActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string }

/** `GET /devtools-languages/server-logs` 的查询参数。 */
export interface LanguageServerLogsRequest {
  readonly providerId: string
  readonly root?: string
}

/** 日志读取结果；`tail` 是宿主可选的整段文本兜底。 */
export type LanguageServerLogsResult =
  | {
      readonly ok: true
      readonly providerId: string
      readonly root?: string
      readonly lines: readonly string[]
      readonly tail?: string
    }
  | {
      readonly ok: false
      readonly providerId: string
      readonly root?: string
      readonly lines: readonly []
      readonly message: string
    }

/** 底部语言服务状态条里单个服务的日志区视图状态。 */
export interface ServerLogsViewState {
  readonly open: boolean
  readonly loading: boolean
  readonly lines?: readonly string[] | undefined
  readonly error?: string | undefined
}

/** 产物角色。 */
export type ArtifactRole = 'server' | 'runtime'

/** 产物自动获取方式。 */
export type ArtifactAutoKind = 'managed' | 'discover'

/** 产物派生状态。 */
export type ArtifactState = 'installed' | 'missing' | 'installing' | 'failed' | 'unknown'

/** 安装 job 状态。 */
export type ArtifactJobState = 'running' | 'succeeded' | 'failed' | 'cancelled'

/** 产物探测事实。 */
export interface ArtifactFactView {
  readonly present: boolean
  readonly version?: string
  readonly path?: string
  readonly reason?: string
}

/** 最近一次安装 job 的对外视图。 */
export interface ArtifactJobView {
  readonly id: string
  readonly providerId: string
  readonly artifactId: string
  readonly root: string
  readonly state: ArtifactJobState
  readonly percent?: number
  readonly phase?: string
  readonly message?: string
  readonly error?: string
  readonly startedAt: number
  readonly updatedAt: number
  readonly finishedAt?: number
}

/** `GET /devtools-languages/artifacts` 的单个产物视图。 */
export interface ArtifactView {
  readonly providerId: string
  readonly artifactId: string
  readonly role: ArtifactRole
  readonly label: string
  readonly requiredForStartup?: boolean
  readonly autoKind: ArtifactAutoKind
  readonly autoReason?: string
  readonly state: ArtifactState
  readonly installed: boolean
  readonly installable: boolean
  readonly fact?: ArtifactFactView
  readonly job?: ArtifactJobView
}

/** `GET /devtools-languages/artifacts` 的读取结果。 */
export type ArtifactListResult =
  | { readonly ok: true; readonly artifacts: readonly ArtifactView[] }
  | { readonly ok: false; readonly artifacts: readonly []; readonly message: string }

/** `POST /devtools-languages/artifacts/install` 的请求体（不传 root）。 */
export interface ArtifactInstallRequest {
  readonly providerId: string
  readonly artifactId: string
}

/** 安装请求结果：成功带 job，失败带可读 message。 */
export type ArtifactInstallResult =
  | { readonly ok: true; readonly job: ArtifactJobView }
  | { readonly ok: false; readonly message: string }

/** `POST /devtools-languages/artifacts/cancel` 的请求体。 */
export interface ArtifactCancelRequest {
  readonly jobId: string
}

/** 取消请求结果：成功带 job，失败带可读 message。 */
export type ArtifactCancelResult =
  | { readonly ok: true; readonly job: ArtifactJobView }
  | { readonly ok: false; readonly message: string }

/**
 * 自动安装偏好的读取 / 写入结果。
 *
 * `unavailable` 只用于宿主没有这个端点（404 / 405 / 501）：UI 据此安静隐藏开关，
 * 保持旧宿主行为；其它失败给可读 `message` 并由 UI 展示可重试错误。
 */
export type AutoInstallPreferenceResult =
  | { readonly ok: true; readonly enabled: boolean }
  | { readonly ok: false; readonly message: string; readonly unavailable: boolean }

// ────────────────────────────── 小工具 ──────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOfRecord(record: Record<string, unknown> | undefined): string | undefined {
  if (record === undefined) return undefined
  for (const key of ['message', 'error'] as const) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nonEmptyStringOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.trim() === '' ? undefined : value
}

/** 归一 `languages` 数组：丢弃无 id 的条目、按 id 去重，缺名时用 id 兜底。 */
export function normalizeProviderLanguages(value: unknown): ProviderLanguageName[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const languages: ProviderLanguageName[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
    if (id === '' || seen.has(id)) continue
    const rawName = typeof item['name'] === 'string' ? item['name'].trim() : ''
    seen.add(id)
    languages.push({ id, name: rawName === '' ? id : rawName })
  }
  return languages
}

// ────────────────────────────── 语言服务状态 / 操作 / 日志 ──────────────────────────────

function serverStateOf(value: unknown): LanguageServerState {
  return value === 'starting' ||
    value === 'installing' ||
    value === 'ready' ||
    value === 'failed' ||
    value === 'stopped' ||
    value === 'disabled'
    ? value
    : 'stopped'
}

/** 归一 `installing` 的可选进度；坏字段逐项丢弃，百分比收敛到 0–100。 */
export function normalizeLanguageServerProgress(
  value: unknown,
): LanguageServerProgress | undefined {
  if (!isRecord(value)) return undefined
  const artifactId = nonEmptyStringOf(value['artifactId'])
  const message = nonEmptyStringOf(value['message'])
  const rawPercent = value['percent']
  const percent =
    typeof rawPercent === 'number' && Number.isFinite(rawPercent)
      ? Math.max(0, Math.min(100, Math.round(rawPercent)))
      : undefined
  if (artifactId === undefined && message === undefined && percent === undefined) {
    return undefined
  }
  return {
    ...(artifactId === undefined ? {} : { artifactId }),
    ...(percent === undefined ? {} : { percent }),
    ...(message === undefined ? {} : { message }),
  }
}

/** 归一单个语言服务状态；缺 providerId 的条目丢弃。 */
export function normalizeLanguageServerStatusItem(
  value: unknown,
): LanguageServerStatusView | undefined {
  if (!isRecord(value)) return undefined
  const providerId = nonEmptyStringOf(value['providerId'])
  if (providerId === undefined) return undefined
  const root = nonEmptyStringOf(value['root'])
  const languageId = nonEmptyStringOf(value['languageId'])
  const message = nonEmptyStringOf(value['message'])
  const code = nonEmptyStringOf(value['code'])
  const logTail = nonEmptyStringOf(value['logTail'])
  const progress = normalizeLanguageServerProgress(value['progress'])
  const rawPid = value['pid']
  const pid =
    typeof rawPid === 'number' && Number.isFinite(rawPid) ? rawPid : undefined
  return {
    providerId,
    state: serverStateOf(value['state']),
    healthy: value['healthy'] === true,
    ...(root === undefined ? {} : { root }),
    ...(languageId === undefined ? {} : { languageId }),
    ...(message === undefined ? {} : { message }),
    ...(code === undefined ? {} : { code }),
    ...(pid === undefined ? {} : { pid }),
    ...(logTail === undefined ? {} : { logTail }),
    ...(progress === undefined ? {} : { progress }),
    ...(value['projectDisabled'] === true ? { projectDisabled: true } : {}),
  }
}

// ────────────────────────────── 自动安装偏好 HTTP ──────────────────────────────

function autoInstallUnavailableStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501
}

/**
 * 读取 `GET /devtools-languages/auto-install`。永不抛。
 *
 * 404 / 405 / 501 → `{ ok:false, unavailable:true, message }`（旧宿主安静隐藏开关）；
 * 其它非 2xx / `{ok:false}` / 坏 JSON / 网络错误 → `unavailable:false` 可读错误。
 */
export async function loadAutoInstallPreference(
  fetchImpl: ProviderSettingsFetcher = fetch,
): Promise<AutoInstallPreferenceResult> {
  try {
    const response = await fetchImpl(LANGUAGE_AUTO_INSTALL_ROUTE, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = undefined
    }
    const record = isRecord(payload) ? payload : undefined
    if (response.ok && record?.['ok'] === true && typeof record['enabled'] === 'boolean') {
      return { ok: true, enabled: record['enabled'] }
    }
    if (!response.ok && autoInstallUnavailableStatus(response.status)) {
      return {
        ok: false,
        message: `HTTP ${String(response.status)}`,
        unavailable: true,
      }
    }
    if (response.ok && record?.['ok'] === true) {
      return {
        ok: false,
        message: 'auto-install response is invalid',
        unavailable: false,
      }
    }
    const message =
      messageOfRecord(record) ??
      (response.ok
        ? 'auto-install preference is unavailable'
        : `HTTP ${String(response.status)}`)
    return { ok: false, message, unavailable: false }
  } catch (error) {
    return { ok: false, message: errorMessageOf(error), unavailable: false }
  }
}

/**
 * 写入 `POST /devtools-languages/auto-install`（JSON `{ enabled }`）。永不抛。
 *
 * 成功响应的 `enabled` 必须是布尔值，避免把坏响应当成保存成功。
 */
export async function saveAutoInstallPreference(
  enabled: boolean,
  fetchImpl: ProviderSettingsFetcher = fetch,
): Promise<AutoInstallPreferenceResult> {
  try {
    const response = await fetchImpl(LANGUAGE_AUTO_INSTALL_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      payload = undefined
    }
    const record = isRecord(payload) ? payload : undefined
    if (response.ok && record?.['ok'] === true && typeof record['enabled'] === 'boolean') {
      return { ok: true, enabled: record['enabled'] }
    }
    if (!response.ok && autoInstallUnavailableStatus(response.status)) {
      return {
        ok: false,
        message: `HTTP ${String(response.status)}`,
        unavailable: true,
      }
    }
    if (response.ok && record?.['ok'] === true) {
      return {
        ok: false,
        message: 'auto-install response is invalid',
        unavailable: false,
      }
    }
    const message =
      messageOfRecord(record) ??
      (response.ok
        ? 'auto-install preference update failed'
        : `HTTP ${String(response.status)}`)
    return { ok: false, message, unavailable: false }
  } catch (error) {
    return { ok: false, message: errorMessageOf(error), unavailable: false }
  }
}

/** 归一 `{ ok:true, servers:[...] }`（也接受直接数组 / 坏数据降级为空）。 */
export function normalizeLanguageServerStatusList(
  value: unknown,
): LanguageServerStatusView[] {
  const raw = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value['servers'])
      ? value['servers']
      : []
  const servers: LanguageServerStatusView[] = []
  for (const item of raw) {
    const normalized = normalizeLanguageServerStatusItem(item)
    if (normalized !== undefined) servers.push(normalized)
  }
  return servers
}

/**
 * 读取语言服务状态列表。永不抛：404 / 500 / 网络 / 坏 JSON 都返回 `ok:false`
 * 与可读 message（UI 据此隐藏动作区并给一行提示，不阻断设置）。`query` 可带
 * root / sessionId，让宿主只返回当前工作区（或缺省全部根）的状态。
 */
export async function loadLanguageServerStatuses(
  fetchImpl: ProviderSettingsFetcher = fetch,
  query: LanguageServerStatusQuery = {},
): Promise<LanguageServerStatusesResult> {
  try {
    const params = new URLSearchParams()
    if (query.root !== undefined && query.root !== '') params.set('root', query.root)
    if (query.sessionId !== undefined && query.sessionId !== '') params.set('sessionId', query.sessionId)
    const search = params.toString()
    const suffix = search === '' ? '' : `?${search}`
    const response = await fetchImpl(`${LANGUAGE_SERVERS_ROUTE}${suffix}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (!response.ok) {
      return {
        ok: false,
        servers: [],
        message: `HTTP ${String(response.status)}`,
      }
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      return { ok: false, servers: [], message: errorMessageOf(error) }
    }
    if (!isRecord(payload) || payload['ok'] !== true) {
      return {
        ok: false,
        servers: [],
        message:
          messageOfRecord(isRecord(payload) ? payload : undefined) ??
          `server statuses unavailable (HTTP ${String(response.status)})`,
      }
    }
    return { ok: true, servers: normalizeLanguageServerStatusList(payload) }
  } catch (error) {
    return { ok: false, servers: [], message: errorMessageOf(error) }
  }
}

/**
 * 执行语言服务操作（重启 / 停止 / 项目级禁用或启用）。永不抛：非 2xx /
 * `{ok:false}` / 网络错误都返回 `{ ok:false, message }`。
 */
export async function runLanguageServerAction(
  request: LanguageServerActionRequest,
  fetchImpl: ProviderSettingsFetcher = fetch,
): Promise<LanguageServerActionResult> {
  try {
    const body: Record<string, unknown> = {
      action: request.action,
      providerId: request.providerId,
    }
    if (request.root !== undefined && request.root !== '') {
      body['root'] = request.root
    }
    if (request.sessionId !== undefined && request.sessionId !== '') {
      body['sessionId'] = request.sessionId
    }
    if (request.languageId !== undefined && request.languageId !== '') {
      body['languageId'] = request.languageId
    }
    const response = await fetchImpl(LANGUAGE_SERVER_ACTION_ROUTE, {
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
    const record = isRecord(payload) ? payload : undefined
    if (response.ok && record?.['ok'] === true) return { ok: true }
    return {
      ok: false,
      message:
        messageOfRecord(record) ??
        (response.ok
          ? 'server action failed'
          : `HTTP ${String(response.status)}`),
    }
  } catch (error) {
    return { ok: false, message: errorMessageOf(error) }
  }
}

/**
 * 读取某个语言服务的日志。永不抛。
 *
 * `request` 可传 providerId 字符串（无 root）或 `{ providerId, root? }`。
 * 响应 `lines` 优先；`lines` 缺失/为空时用 `tail` 文本按行拆分兜底。
 */
export async function loadLanguageServerLogs(
  request: string | LanguageServerLogsRequest,
  fetchImpl: ProviderSettingsFetcher = fetch,
): Promise<LanguageServerLogsResult> {
  const providerId = typeof request === 'string' ? request : request.providerId
  const requestedRoot =
    typeof request === 'string'
      ? undefined
      : request.root !== undefined && request.root !== ''
        ? request.root
        : undefined
  const query = new URLSearchParams()
  query.set('providerId', providerId)
  if (requestedRoot !== undefined) query.set('root', requestedRoot)
  const url = `${LANGUAGE_SERVER_LOGS_ROUTE}?${query.toString()}`
  try {
    const response = await fetchImpl(url, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      return {
        ok: false,
        providerId,
        ...(requestedRoot === undefined ? {} : { root: requestedRoot }),
        lines: [],
        message: response.ok ? errorMessageOf(error) : `HTTP ${String(response.status)}`,
      }
    }
    const record = isRecord(payload) ? payload : undefined
    if (!response.ok || record?.['ok'] !== true) {
      return {
        ok: false,
        providerId,
        ...(requestedRoot === undefined ? {} : { root: requestedRoot }),
        lines: [],
        message:
          messageOfRecord(record) ??
          (response.ok
            ? 'server logs unavailable'
            : `HTTP ${String(response.status)}`),
      }
    }
    const rawLines = Array.isArray(record['lines'])
      ? record['lines'].filter((line): line is string => typeof line === 'string')
      : []
    const rawTail =
      typeof record['tail'] === 'string' && record['tail'] !== ''
        ? record['tail']
        : undefined
    let lines: readonly string[] = rawLines
    if (lines.length === 0 && rawTail !== undefined && rawTail.trim() !== '') {
      lines = rawTail.replace(/\r?\n$/u, '').split(/\r?\n/u)
    }
    const resolvedProviderId =
      nonEmptyStringOf(record['providerId']) ?? providerId
    const resolvedRoot =
      nonEmptyStringOf(record['root']) ?? requestedRoot
    return {
      ok: true,
      providerId: resolvedProviderId,
      lines,
      ...(resolvedRoot === undefined ? {} : { root: resolvedRoot }),
      ...(rawTail === undefined ? {} : { tail: rawTail }),
    }
  } catch (error) {
    return {
      ok: false,
      providerId,
      ...(requestedRoot === undefined ? {} : { root: requestedRoot }),
      lines: [],
      message: errorMessageOf(error),
    }
  }
}

// ────────────────────────────── 受管产物归一 / HTTP ──────────────────────────────

function artifactRoleOf(value: unknown): ArtifactRole {
  return value === 'runtime' ? 'runtime' : 'server'
}

function artifactAutoKindOf(value: unknown): ArtifactAutoKind {
  return value === 'discover' ? 'discover' : 'managed'
}

function artifactStateOf(value: unknown): ArtifactState {
  return value === 'installed' ||
    value === 'missing' ||
    value === 'installing' ||
    value === 'failed' ||
    value === 'unknown'
    ? value
    : 'unknown'
}

function artifactJobStateOf(value: unknown): ArtifactJobState {
  return value === 'running' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'cancelled'
    ? value
    : 'failed'
}

/** 归一产物探测事实；坏数据返回 undefined。 */
export function normalizeArtifactFact(value: unknown): ArtifactFactView | undefined {
  if (!isRecord(value)) return undefined
  const version = nonEmptyStringOf(value['version'])
  const path = nonEmptyStringOf(value['path'])
  const reason = nonEmptyStringOf(value['reason'])
  return {
    present: value['present'] === true,
    ...(version === undefined ? {} : { version }),
    ...(path === undefined ? {} : { path }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/** 归一安装 job；缺 job id 的条目丢弃。 */
export function normalizeArtifactJob(value: unknown): ArtifactJobView | undefined {
  if (!isRecord(value)) return undefined
  const id = nonEmptyStringOf(value['id'])
  if (id === undefined) return undefined
  const providerId = typeof value['providerId'] === 'string' ? value['providerId'] : ''
  const artifactId = typeof value['artifactId'] === 'string' ? value['artifactId'] : ''
  const root = typeof value['root'] === 'string' ? value['root'] : ''
  const rawPercent = value['percent']
  const percent =
    typeof rawPercent === 'number' && Number.isFinite(rawPercent)
      ? rawPercent
      : undefined
  const phase = nonEmptyStringOf(value['phase'])
  const message = nonEmptyStringOf(value['message'])
  const error = nonEmptyStringOf(value['error'])
  const rawStarted = value['startedAt']
  const startedAt =
    typeof rawStarted === 'number' && Number.isFinite(rawStarted) ? rawStarted : 0
  const rawUpdated = value['updatedAt']
  const updatedAt =
    typeof rawUpdated === 'number' && Number.isFinite(rawUpdated) ? rawUpdated : 0
  const rawFinished = value['finishedAt']
  const finishedAt =
    typeof rawFinished === 'number' && Number.isFinite(rawFinished)
      ? rawFinished
      : undefined
  return {
    id,
    providerId,
    artifactId,
    root,
    state: artifactJobStateOf(value['state']),
    startedAt,
    updatedAt,
    ...(percent === undefined ? {} : { percent }),
    ...(phase === undefined ? {} : { phase }),
    ...(message === undefined ? {} : { message }),
    ...(error === undefined ? {} : { error }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  }
}

/** 归一单个产物视图；缺 providerId / artifactId 的条目丢弃。 */
export function normalizeArtifactView(value: unknown): ArtifactView | undefined {
  if (!isRecord(value)) return undefined
  const providerId = nonEmptyStringOf(value['providerId'])
  const artifactId = nonEmptyStringOf(value['artifactId'])
  if (providerId === undefined || artifactId === undefined) return undefined
  const label = nonEmptyStringOf(value['label']) ?? artifactId
  const autoKind = artifactAutoKindOf(value['autoKind'])
  const autoReason = nonEmptyStringOf(value['autoReason'])
  const requiredForStartup =
    typeof value['requiredForStartup'] === 'boolean'
      ? value['requiredForStartup']
      : undefined
  const fact = normalizeArtifactFact(value['fact'])
  const job = normalizeArtifactJob(value['job'])
  return {
    providerId,
    artifactId,
    role: artifactRoleOf(value['role']),
    label,
    autoKind,
    state: artifactStateOf(value['state']),
    installed: value['installed'] === true,
    installable: value['installable'] === true,
    ...(requiredForStartup === undefined ? {} : { requiredForStartup }),
    ...(autoReason === undefined ? {} : { autoReason }),
    ...(fact === undefined ? {} : { fact }),
    ...(job === undefined ? {} : { job }),
  }
}

/** 归一 `{ ok:true, artifacts:[...] }`（也接受直接数组 / 坏数据降级为空）。 */
export function normalizeArtifactViewList(value: unknown): ArtifactView[] {
  const raw = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value['artifacts'])
      ? value['artifacts']
      : []
  const artifacts: ArtifactView[] = []
  for (const item of raw) {
    const normalized = normalizeArtifactView(item)
    if (normalized !== undefined) artifacts.push(normalized)
  }
  return artifacts
}

/**
 * 读取全部受管产物。永不抛：404 / 500 / 网络 / 坏 JSON 都返回 `ok:false`
 * 与可读 message（UI 据此隐藏安装区，不阻断设置）。
 */
export async function loadArtifacts(
  fetchImpl: ProviderSettingsFetcher = fetch,
): Promise<ArtifactListResult> {
  try {
    const response = await fetchImpl(LANGUAGE_ARTIFACTS_ROUTE, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      return {
        ok: false,
        artifacts: [],
        message: response.ok ? errorMessageOf(error) : `HTTP ${String(response.status)}`,
      }
    }
    const record = isRecord(payload) ? payload : undefined
    if (!response.ok || record?.['ok'] !== true) {
      const fallback = response.ok
        ? 'artifact list response is invalid'
        : `HTTP ${String(response.status)}`
      return {
        ok: false,
        artifacts: [],
        message: messageOfRecord(record) ?? fallback,
      }
    }
    return { ok: true, artifacts: normalizeArtifactViewList(record) }
  } catch (error) {
    return { ok: false, artifacts: [], message: errorMessageOf(error) }
  }
}

/**
 * 请求安装一个受管产物。请求体只带 `{ providerId, artifactId }`（不传 root），
 * 后端使用当前工作区默认根。永不抛。
 */
export async function installArtifact(
  request: ArtifactInstallRequest,
  fetchImpl: ProviderSettingsFetcher = fetch,
): Promise<ArtifactInstallResult> {
  try {
    const response = await fetchImpl(LANGUAGE_ARTIFACT_INSTALL_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: request.providerId,
        artifactId: request.artifactId,
      }),
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      return {
        ok: false,
        message: response.ok ? errorMessageOf(error) : `HTTP ${String(response.status)}`,
      }
    }
    const record = isRecord(payload) ? payload : undefined
    if (response.ok && record?.['ok'] === true) {
      const job = normalizeArtifactJob(record['job'])
      if (job === undefined) {
        return { ok: false, message: 'artifact install response is missing a job' }
      }
      return { ok: true, job }
    }
    return {
      ok: false,
      message:
        messageOfRecord(record) ??
        (response.ok
          ? 'artifact install failed'
          : `HTTP ${String(response.status)}`),
    }
  } catch (error) {
    return { ok: false, message: errorMessageOf(error) }
  }
}

/**
 * 请求取消一个安装 job。`request` 可传 `{ jobId }` 或 jobId 字符串。永不抛。
 */
export async function cancelArtifact(
  request: string | ArtifactCancelRequest,
  fetchImpl: ProviderSettingsFetcher = fetch,
): Promise<ArtifactCancelResult> {
  const jobId = typeof request === 'string' ? request : request.jobId
  try {
    const response = await fetchImpl(LANGUAGE_ARTIFACT_CANCEL_ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId }),
    })
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      return {
        ok: false,
        message: response.ok ? errorMessageOf(error) : `HTTP ${String(response.status)}`,
      }
    }
    const record = isRecord(payload) ? payload : undefined
    if (response.ok && record?.['ok'] === true) {
      const job = normalizeArtifactJob(record['job'])
      if (job === undefined) {
        return { ok: false, message: 'artifact cancel response is missing a job' }
      }
      return { ok: true, job }
    }
    return {
      ok: false,
      message:
        messageOfRecord(record) ??
        (response.ok
          ? 'artifact cancel failed'
          : `HTTP ${String(response.status)}`),
    }
  } catch (error) {
    return { ok: false, message: errorMessageOf(error) }
  }
}

// ────────────────────────────── 展示辅助 ──────────────────────────────

/** 同一 provider 多根的状态 / 日志状态键。 */
export function languageServerKeyOf(server: {
  readonly providerId: string
  readonly root?: string | undefined
}): string {
  return `${server.providerId}::${server.root ?? ''}`
}

/** 同一 provider 下某个产物的状态 / 错误键。 */
export function artifactKeyOf(artifact: {
  readonly providerId: string
  readonly artifactId: string
}): string {
  return `${artifact.providerId}::${artifact.artifactId}`
}

/**
 * 工作区根的短显示：最多保留最后两段（更长时前缀 `…/`）；空值返回 undefined。
 * 路径中的反斜杠按分隔符处理；根 `/` 保留 `/`。
 */
export function shortRootOf(root: string | undefined): string | undefined {
  if (root === undefined) return undefined
  const trimmed = root.trim()
  if (trimmed === '') return undefined
  const normalized = trimmed.replace(/\\/gu, '/').replace(/\/+$/u, '')
  if (normalized === '') return '/'
  const parts = normalized.split('/').filter((part) => part !== '')
  if (parts.length <= 2) return normalized
  return `…/${parts.slice(-2).join('/')}`
}

// ────────────────────────────── 分组 ──────────────────────────────

const ROLE_RANK: Readonly<Record<string, number>> = {
  'language-server': 0,
  formatter: 10,
  linter: 20,
  test: 30,
  run: 40,
  build: 50,
  'debug-adapter': 60,
  'debug-locator': 70,
  toolchain: 80,
  knowledge: 90,
  'native-semantic': 100,
}

/** 角色的通用展示 / 排序优先级（只认识通用角色名，其它角色排在后面）。 */
export function providerRoleRankOf(role: string): number {
  return ROLE_RANK[role] ?? 500
}

/** 按语言归并后的一个设置组。 */
export interface ProviderSettingsGroup {
  /** 稳定组键：`language:<排序后的 id 用 + 连接>` 或 `other-tools`。 */
  readonly key: string
  /** 该组的语言 id（排序、去重）；中性组为空数组。 */
  readonly languageIds: readonly string[]
  /** 组标题：语言显示名按 ` / ` 连接；中性组用调用方给的文案。 */
  readonly title: string
  /** 是否是没有声明语言的中性组。 */
  readonly isOther: boolean
  /** 组内 provider（language-server 优先，其后按角色优先级，再按原顺序）。 */
  readonly providers: readonly ProviderSettingsProvider[]
}

/**
 * 按 `provider.languages` 分组。
 *
 * - 同一 provider 声明多个语言（如两种）只出现一次，组标题连接这些语言的显示名；
 * - 显示名来自 `languages` 参数（`{ id, name }`），缺失 / 名称为空时退回 language id；
 * - 没有语言的 provider 全部归入中性组并排在最后；
 * - 组内与组间都把 `language-server` 排在最前，其后是格式化 / 检查 / 测试 / 运行 /
 *   构建 / 工具链等角色（再按输入顺序稳定排序）。
 *
 * @param providers - provider 列表。
 * @param languages - 顶层语言名称表（可缺省）。
 * @param otherTitle - 中性组标题（由视图按当前 locale 传入）。
 * @returns 分组列表。
 */
export function groupProvidersByLanguage(
  providers: readonly ProviderSettingsProvider[],
  languages: readonly ProviderLanguageName[] = [],
  otherTitle = 'Other tools',
): ProviderSettingsGroup[] {
  const nameOf = new Map<string, string>()
  const languageOrder = new Map<string, number>()
  for (const language of languages) {
    const id = language.id.trim()
    if (id === '') continue
    const name = language.name.trim()
    nameOf.set(id, name === '' ? id : name)
    if (!languageOrder.has(id)) languageOrder.set(id, languageOrder.size)
  }

  interface DraftGroup {
    readonly key: string
    readonly languageIds: readonly string[]
    readonly displayIds: readonly string[]
    readonly firstIndex: number
    readonly providers: { readonly provider: ProviderSettingsProvider; readonly index: number }[]
  }

  const drafts = new Map<string, DraftGroup>()
  const otherProviders: { readonly provider: ProviderSettingsProvider; readonly index: number }[] = []

  providers.forEach((provider, index) => {
    const declared = provider.languages ?? []
    const ids: string[] = []
    for (const raw of declared) {
      const id = raw.trim()
      if (id !== '' && !ids.includes(id)) ids.push(id)
    }
    if (ids.length === 0) {
      otherProviders.push({ provider, index })
      return
    }
    const canonical = [...ids].sort((a, b) => a.localeCompare(b))
    const key = `language:${canonical.join('+')}`
    const existing = drafts.get(key)
    if (existing !== undefined) {
      existing.providers.push({ provider, index })
      return
    }
    drafts.set(key, {
      key,
      languageIds: canonical,
      // 标题顺序跟随后端语言名称表的顺序；表里没有的 id 按字典序补在后面。
      displayIds: [...ids].sort((a, b) => {
        const ai = languageOrder.get(a)
        const bi = languageOrder.get(b)
        if (ai !== undefined && bi !== undefined) return ai - bi
        if (ai !== undefined) return -1
        if (bi !== undefined) return 1
        return a.localeCompare(b)
      }),
      firstIndex: index,
      providers: [{ provider, index }],
    })
  })

  const sortByRole = (
    entries: { readonly provider: ProviderSettingsProvider; readonly index: number }[],
  ): { readonly provider: ProviderSettingsProvider; readonly index: number }[] =>
    [...entries].sort((a, b) => {
      const rankDiff =
        providerRoleRankOf(a.provider.role) - providerRoleRankOf(b.provider.role)
      return rankDiff !== 0 ? rankDiff : a.index - b.index
    })

  const rankedGroups: {
    readonly group: ProviderSettingsGroup
    readonly firstIndex: number
    readonly hasLanguageServer: boolean
    readonly minRoleRank: number
    readonly isOther: boolean
  }[] = []

  for (const draft of drafts.values()) {
    const sorted = sortByRole(draft.providers)
    const group: ProviderSettingsGroup = {
      key: draft.key,
      languageIds: draft.languageIds,
      title: draft.displayIds
        .map((id) => nameOf.get(id) ?? id)
        .join(' / '),
      isOther: false,
      providers: sorted.map((entry) => entry.provider),
    }
    rankedGroups.push({
      group,
      firstIndex: draft.firstIndex,
      hasLanguageServer: sorted.some((entry) => entry.provider.role === 'language-server'),
      minRoleRank: Math.min(...sorted.map((entry) => providerRoleRankOf(entry.provider.role))),
      isOther: false,
    })
  }

  if (otherProviders.length > 0) {
    const sorted = sortByRole(otherProviders)
    rankedGroups.push({
      group: {
        key: 'other-tools',
        languageIds: [],
        title: otherTitle,
        isOther: true,
        providers: sorted.map((entry) => entry.provider),
      },
      firstIndex: otherProviders[0]?.index ?? 0,
      hasLanguageServer: sorted.some((entry) => entry.provider.role === 'language-server'),
      minRoleRank: Math.min(...sorted.map((entry) => providerRoleRankOf(entry.provider.role))),
      isOther: true,
    })
  }

  rankedGroups.sort((a, b) => {
    if (a.hasLanguageServer !== b.hasLanguageServer) return a.hasLanguageServer ? -1 : 1
    if (a.minRoleRank !== b.minRoleRank) return a.minRoleRank - b.minRoleRank
    if (a.isOther !== b.isOther) return a.isOther ? 1 : -1
    return a.firstIndex - b.firstIndex
  })
  return rankedGroups.map((entry) => entry.group)
}
