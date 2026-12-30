/**
 * Language Platform v2 —— 受管语言服务器产物 HTTP 端点（W8）。
 *
 * ## 端点
 *
 * - `GET /devtools-languages/artifacts?providerId=&root=`：按平台注册顺序列出所有
 *   `role === 'language-server'` provider 声明的产物（server / runtime），带探测事实
 *   （`inspect`）与最近一次安装 job 的叠加视图。`providerId` 只过滤该 provider
 *   （未知 → 404，非 language-server → 400）；`root` 缺省用注入的 `defaultRoot`
 *   （缺省 `process.cwd()`）。
 * - `POST /devtools-languages/artifacts/install`：`{ providerId, artifactId, root? }`。
 *   立即启动异步受管安装并返回 running job；不阻塞 HTTP。同 `(providerId, artifactId,
 *   root)` 已有 running job 时直接返回它（不重复启动）。仅 `auto.kind === 'managed'`
 *   且带 `install` 规格的产物可安装（否则 409）；未知 provider / artifact → 404。
 * - `POST /devtools-languages/artifacts/cancel`：`{ jobId }`。running job 触发其
 *   `AbortSignal` 并立即返回当前 job（最终状态由安装器 outcome 结算）；已结束 job
 *   幂等返回当前视图；未知 job → 404。
 *
 * ## 产物声明与探测
 *
 * provider 的新可选方法 `artifacts?(context)` 尚未进入 shared v2 契约，这里用结构
 * 交叉类型读取；没有该方法时回退到 `resolveServer(context)` 返回 spec 的 `artifacts`。
 * 两者抛错 / 返回 undefined / 非数组都视为空列表（不让整个列表或安装 500）。每次
 * GET 都重新调用（无缓存）；逐个 artifact `await inspect(context)`：返回合法
 * `{ present: boolean }` 作为事实；`inspect` 缺失、返回非法值或抛错都视为「未知」
 * （抛错时保留 `fact: { present: false, reason }` 供 UI 显示）。单个 artifact 探测
 * 失败不影响其它条目。
 *
 * ## 状态规则（固定）
 *
 * - 最近 job `running` → `'installing'`（优先于事实）；
 * - 最近 job `failed` 且当前 fact 不 present → `'failed'`；
 * - `fact.present === true` → `'installed'`，`installed = true`（事实优先于 job；
 *   job succeeded 时若探测仍为 false 依然显示 missing，下一次 GET 重新 inspect）；
 * - 合法 `fact.present === false` → `'missing'`；
 * - inspect 缺失 / 抛错 / 非法返回 → `'unknown'`。
 *
 * `installable = auto.kind === 'managed'` 且有 `install` 对象；`discover` 永远不可安装，
 * 并带 `autoReason`。
 *
 * ## 安装 job 生命周期与存储
 *
 * 创建时 `state: 'running'`、`startedAt = updatedAt = now()`；安装器的
 * `onProgress` 更新 `percent`（0–100 clamp）/ `phase` / `message` / `updatedAt`，每次
 * 更新生成新的不可变 job 对象（旧视图/响应不被改写）；终态后忽略迟到进度。
 * outcome：
 * - `outcome.cancelled === true` → `cancelled`，`message = outcome.message || 默认取消文案`；
 * - `outcome.ok === true` → `succeeded`，`percent: 100`、`finishedAt`，随后
 *   `await onInstalled?.(providerId, root)`（失败只记日志，不把 job 改成 failed）；
 * - 其它（含安装器同步抛错 / Promise reject）→ `failed`，`error = message || 'install failed'`。
 *
 * 每个 `(providerId, artifactId, root)` 只保留最近 1 个 job（新 job 替换旧 job），全部
 * job 最多 {@link MAX_ARTIFACT_JOBS} 个（淘汰最旧的已结束 job；全部在跑时拒绝新 job）。
 * `root` 在 key 内是规范化后的路径；其它 root 的 job 不影响当前 root 的列表视图。
 *
 * 取消只 abort 信号、不提前写终态（由安装器 outcome 结算）；取消接口同步返回当前 job。
 * 默认安装器在真正 install 时才惰性创建；GET / cancel 不创建、不读盘、不联网。
 *
 * ## 安全围栏
 *
 * 与 server-status / settings 一致：GET 走 `gateListRoute`（回环 Host / 同源 Origin /
 * 非跨站 / GET）；POST 走 `gateRoute`（Host / POST / 非跨站 / JSON content-type）+
 * `originTrusted` + `readJsonBody` 限长（2 MiB）与合法 JSON。root 必须为绝对路径且若
 * 注入 `allowedRoots` 则在白名单内（语法非法 400，不在白名单 / 白名单读取失败 403）。
 * 不额外发明鉴权；路由沿用宿主默认 `auth: 'required'`。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type {
  ArtifactFact,
  ArtifactInstallSpec,
  LanguageId,
  LanguageServerArtifact,
  LanguageServerLaunchSpec,
  LanguageServerResolveContext,
  ProviderDescriptor,
  ProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { parseProviderId } from '@zhangzhian/dsh-ide-shared/language-v2'
import type { LanguagePlatform } from './kernel.js'
import type {
  ManagedArtifactInstallOutcome,
  ManagedArtifactInstallProgress,
  ManagedArtifactInstallRequest,
  ManagedArtifactInstaller,
  ManagedArtifactLogPort,
  ManagedArtifactSlot,
} from './artifact-install/index.js'
import { createManagedArtifactInstaller } from './artifact-install/index.js'
import { gateRoute, readJsonBody, sendJson, type WebServerRouteLike } from './remote.js'
import { gateListRoute, originTrusted } from './settings-endpoint.js'

/** 语言产物列表路由（GET）。 */
export const LANGUAGE_ARTIFACTS_ROUTE = '/devtools-languages/artifacts'

/** 受管产物安装路由（POST JSON）。 */
export const LANGUAGE_ARTIFACT_INSTALL_ROUTE = '/devtools-languages/artifacts/install'

/** 受管产物安装取消路由（POST JSON）。 */
export const LANGUAGE_ARTIFACT_CANCEL_ROUTE = '/devtools-languages/artifacts/cancel'

/** 端点最多保留的 job 数（按 key 每 key 仅最近 1 个；超限淘汰最旧的已结束 job）。 */
export const MAX_ARTIFACT_JOBS = 50

/** 安装 job 状态。 */
export type ArtifactJobState = 'running' | 'succeeded' | 'failed' | 'cancelled'

/** 单个安装 job 的对外视图（不可变快照，每次进度 / 终态生成新对象）。 */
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

/** 产物探测事实的对外投影（只保留可 JSON 序列化的字段）。 */
export interface ArtifactFactView {
  readonly present: boolean
  readonly version?: string
  readonly path?: string
  readonly reason?: string
}

/** 产物自动获取方式。 */
export type ArtifactAutoKind = 'managed' | 'discover'

/** 产物在列表里的派生状态。 */
export type ArtifactState = 'installed' | 'missing' | 'installing' | 'failed' | 'unknown'

/** `GET /devtools-languages/artifacts` 的单个产物视图。 */
export interface ArtifactView {
  readonly providerId: string
  readonly artifactId: string
  readonly role: 'server' | 'runtime'
  readonly label: string
  readonly requiredForStartup?: boolean
  readonly autoKind: ArtifactAutoKind
  readonly autoReason?: string
  readonly state: ArtifactState
  readonly installed: boolean
  /** `autoKind === 'managed'` 且有可用 `auto.install` 规格。 */
  readonly installable: boolean
  readonly fact?: ArtifactFactView
  /** 该 `(providerId, artifactId, 当前 root)` 最近一次 job（存在时）。 */
  readonly job?: ArtifactJobView
}

/** `listArtifacts()` 的可选输入（HTTP 查询参数同形）。 */
export interface ArtifactListInput {
  readonly providerId?: string
  readonly root?: string
  /** 可选：传给 `allowedRoots` 的会话 id（用于按 live 会话 cwd 算白名单）。 */
  readonly sessionId?: string
}

/** `GET /devtools-languages/artifacts` 的结果（`status` 仅映射 HTTP 状态码）。 */
export type ArtifactListResult =
  | { readonly ok: true; readonly artifacts: readonly ArtifactView[] }
  | { readonly ok: false; readonly message: string; readonly status?: number }

/** `POST /devtools-languages/artifacts/install` 的请求体（校验前形状）。 */
export interface ArtifactInstallInput {
  readonly providerId: string
  readonly artifactId: string
  readonly root?: string
  /** 可选：传给 `allowedRoots` 的会话 id。 */
  readonly sessionId?: string
}

/** `POST /devtools-languages/artifacts/install` 的结果。 */
export type ArtifactInstallResult =
  | { readonly ok: true; readonly job: ArtifactJobView }
  | { readonly ok: false; readonly message: string; readonly status?: number }

/** `POST /devtools-languages/artifacts/cancel` 的请求体。 */
export interface ArtifactCancelInput {
  readonly jobId: string
}

/** `POST /devtools-languages/artifacts/cancel` 的结果。 */
export type ArtifactCancelResult =
  | { readonly ok: true; readonly job: ArtifactJobView }
  | { readonly ok: false; readonly message: string; readonly status?: number }

/** 端点日志端口（全部方法可选；默认静默，日志异常不影响请求 / 安装）。 */
export interface ArtifactLogPort {
  info?(message: string): void
  warn?(message: string): void
  debug?(message: string): void
}

/**
 * 端点实际读取的语言平台最小面（真实 `LanguagePlatform` 满足；测试可传替身）。
 *
 * `settingsOf` 可选（缺失 / 抛错 / 无 `.value` 对象都回退 `{}`）；调用时总传
 * `(providerId, root)`，旧签名函数忽略多余参数即可。
 */
export interface ArtifactPlatformLike {
  providers(): readonly unknown[]
  provider?(providerId: ProviderId): unknown
  settingsOf?(
    providerId: ProviderId,
    root?: string,
  ): { readonly value?: Readonly<Record<string, unknown>> } | undefined
}

/** 平台来源：值或 getter（getter 抛错按内部错误处理）。 */
export type ArtifactPlatformSource =
  | LanguagePlatform
  | ArtifactPlatformLike
  | (() => LanguagePlatform | ArtifactPlatformLike | undefined)

/** 产物端点构造选项。 */
export interface ArtifactEndpointOptions {
  readonly platform?: ArtifactPlatformSource
  /** 受管安装器（缺省在首次真正 install 时用 `createManagedArtifactInstaller`）。 */
  readonly installer?: ManagedArtifactInstaller
  /** 安装成功、job 标记 succeeded 之后的回调（如让 engine 会话失效）；异常只记日志。 */
  readonly onInstalled?: (providerId: string, root: string) => void | Promise<void>
  readonly log?: ArtifactLogPort
  /** 时钟（job 时间戳；缺省 `Date.now`）。 */
  readonly now?: () => number
  /** job id 生成器（缺省 `randomUUID`）。 */
  readonly createId?: () => string
  /** 工作区根白名单（同 ServerStatusEndpoint）；省略 = 只校验绝对路径 / resolve。 */
  readonly allowedRoots?: (input: {
    readonly root: string
    readonly sessionId?: string
  }) => readonly string[]
  /** 请求省略 root 时使用的工作区根（缺省 / 抛错 / 非法时回退 `process.cwd()`）。 */
  readonly defaultRoot?: string | (() => string | undefined)
}

type Failure = { readonly ok: false; readonly message: string; readonly status: number }

interface ProviderEntryLike {
  readonly descriptor: ProviderDescriptor
  readonly implementation: Record<string, unknown>
}

interface ArtifactProviderLike {
  artifacts?(context: LanguageServerResolveContext): Promise<readonly LanguageServerArtifact[]>
  resolveServer?(context: LanguageServerResolveContext): Promise<LanguageServerLaunchSpec | undefined>
}

interface NormalizedArtifact {
  readonly id: string
  readonly role: 'server' | 'runtime'
  readonly label: string
  readonly requiredForStartup?: boolean
  readonly autoKind: ArtifactAutoKind
  readonly autoReason?: string
  readonly installable: boolean
  readonly installSpec?: ArtifactInstallSpec
  readonly raw: LanguageServerArtifact
}

interface InspectedArtifact {
  readonly fact?: ArtifactFactView
  readonly unknown: boolean
}

type JobPatch = {
  readonly state: ArtifactJobState
  readonly percent?: number
  readonly phase?: string
  readonly message?: string
  readonly error?: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 从 `providers()` 的 view（真实 `{descriptor, implementation}` 或测试直接给 provider）取描述符。 */
function descriptorFrom(view: unknown): ProviderDescriptor | undefined {
  if (!isRecord(view)) return undefined
  const nested = view['descriptor']
  if (isRecord(nested) && typeof nested['id'] === 'string' && typeof nested['role'] === 'string') {
    return nested as unknown as ProviderDescriptor
  }
  if (typeof view['id'] === 'string' && typeof view['role'] === 'string') {
    return view as unknown as ProviderDescriptor
  }
  return undefined
}

/** 取 provider 实现对象：真实 view 在 `implementation`；测试可直接把方法挂在 view 上。 */
function implementationFrom(view: unknown): Record<string, unknown> | undefined {
  if (!isRecord(view)) return undefined
  const nested = view['implementation']
  if (isRecord(nested)) return nested
  return view
}

function firstLanguageOf(descriptor: ProviderDescriptor): LanguageId | undefined {
  const languages = (descriptor as unknown as { readonly languages?: unknown }).languages
  if (!Array.isArray(languages)) return undefined
  const first: unknown = languages[0]
  return typeof first === 'string' && first !== '' ? first : undefined
}

/** providerId（`<packId>#<localId>`）的 packId：用 shared 的解析，异常形状回退首个 `#` 之前。 */
function packIdOf(providerId: string): string {
  const parsed = parseProviderId(providerId)
  if (parsed !== undefined) return parsed.packId
  const hash = providerId.indexOf('#')
  return hash > 0 ? providerId.slice(0, hash) : providerId.trim()
}

function jobKeyOf(providerId: string, artifactId: string, root: string): string {
  return JSON.stringify([providerId, artifactId, root])
}

/** 运行时校验 provider 声明的产物（坏条目跳过，不抛）。 */
function normalizeArtifact(raw: unknown): NormalizedArtifact | undefined {
  if (!isRecord(raw)) return undefined
  const id = raw['id']
  if (typeof id !== 'string' || id.trim() === '') return undefined
  const role = raw['role']
  if (role !== 'server' && role !== 'runtime') return undefined
  const rawLabel = raw['label']
  const label = typeof rawLabel === 'string' && rawLabel.trim() !== '' ? rawLabel : id
  const rawRequired = raw['requiredForStartup']
  const requiredForStartup = typeof rawRequired === 'boolean' ? rawRequired : undefined
  const rawAuto = raw['auto']
  const auto: Record<string, unknown> = isRecord(rawAuto) ? rawAuto : {}
  const managed = auto['kind'] === 'managed'
  const autoKind: ArtifactAutoKind = managed ? 'managed' : 'discover'
  const rawReason = auto['reason']
  const autoReason = !managed && typeof rawReason === 'string' ? rawReason : undefined
  const rawInstall = managed ? auto['install'] : undefined
  const installable = managed && isRecord(rawInstall)
  return {
    id,
    role,
    label,
    ...(requiredForStartup === undefined ? {} : { requiredForStartup }),
    autoKind,
    ...(autoReason === undefined ? {} : { autoReason }),
    installable,
    ...(installable ? { installSpec: rawInstall as unknown as ArtifactInstallSpec } : {}),
    raw: raw as unknown as LanguageServerArtifact,
  }
}

/**
 * 语言产物列表 / 安装 / 取消核心端点（不依赖 Cordis / HTTP，便于单测）。
 *
 * 所有公开方法都不抛：输入非法、平台缺席、root 未授权、provider / installer 抛错
 * 都转成可读的 `{ ok:false, message, status? }`（或失败 outcome 的 job）。
 */
export class ArtifactEndpoint {
  private readonly platform: ArtifactEndpointOptions['platform']
  private readonly injectedInstaller: ManagedArtifactInstaller | undefined
  private readonly onInstalled: ArtifactEndpointOptions['onInstalled']
  private readonly log: ArtifactLogPort
  private readonly safeLog: ManagedArtifactLogPort
  private readonly now: () => number
  private readonly createId: () => string
  private readonly allowedRoots: ArtifactEndpointOptions['allowedRoots']
  private readonly defaultRoot: ArtifactEndpointOptions['defaultRoot']
  private defaultInstaller: ManagedArtifactInstaller | undefined

  /** jobId → 最新不可变视图。 */
  private readonly jobs = new Map<string, ArtifactJobView>()
  /** `(providerId, artifactId, root)` key → 最近 jobId。 */
  private readonly latestByKey = new Map<string, string>()
  /** 运行中 job 的取消控制器；终态即移除。 */
  private readonly controllers = new Map<string, AbortController>()

  constructor(options: ArtifactEndpointOptions = {}) {
    this.platform = options.platform
    this.injectedInstaller = options.installer
    this.onInstalled = options.onInstalled
    this.log = options.log ?? {}
    this.safeLog = {
      info: (message) => {
        try {
          this.log.info?.(message)
        } catch {
          // 日志异常不影响端点。
        }
      },
      warn: (message) => {
        try {
          this.log.warn?.(message)
        } catch {
          // 日志异常不影响端点。
        }
      },
      debug: (message) => {
        try {
          this.log.debug?.(message)
        } catch {
          // 日志异常不影响端点。
        }
      },
    }
    this.now = options.now ?? Date.now
    this.createId = options.createId ?? randomUUID
    this.allowedRoots = options.allowedRoots
    this.defaultRoot = options.defaultRoot
  }

  /**
   * 列出 language-server provider 声明的产物视图（按平台注册顺序）。
   *
   * 未知 provider → 404；非 language-server → 400；root 语法非法 → 400；root 不在
   * 白名单 → 403；平台缺席 → 503；内部异常 → 500。单个 provider / artifact 的
   * artifacts() / inspect() 失败只降级为空 / unknown，不影响其它条目。
   */
  async listArtifacts(input: ArtifactListInput = {}): Promise<ArtifactListResult> {
    if (input !== undefined && !isRecord(input)) {
      return { ok: false, message: 'artifacts request must be an object', status: 400 }
    }
    const raw = isRecord(input) ? input : {}
    const providerId = this.parseProviderIdInput(raw['providerId'])
    if (providerId !== undefined && !providerId.ok) return providerId.failure
    const sessionId =
      typeof raw['sessionId'] === 'string' && raw['sessionId'] !== '' ? raw['sessionId'] : undefined
    const resolvedRoot = this.resolveRootInput(raw['root'], sessionId)
    if (!resolvedRoot.ok) return resolvedRoot
    const root = resolvedRoot.root

    const platformResult = this.platformOrFailure()
    if (!platformResult.ok) return platformResult
    const platform = platformResult.platform

    const entriesResult = this.providerEntriesOf(platform)
    if (!entriesResult.ok) return entriesResult
    const entries = entriesResult.entries
    let targets: ProviderEntryLike[]
    if (providerId !== undefined && providerId.ok && providerId.providerId !== undefined) {
      const filterId = providerId.providerId
      const match =
        entries.find((entry) => entry.descriptor.id === filterId) ??
        this.findProviderEntry(platform, filterId)
      if (match === undefined) {
        return { ok: false, message: `provider "${filterId}" is not registered`, status: 404 }
      }
      if (match.descriptor.role !== 'language-server') {
        return {
          ok: false,
          message: `provider "${filterId}" is not a language-server provider`,
          status: 400,
        }
      }
      targets = [match]
    } else {
      targets = entries.filter((entry) => entry.descriptor.role === 'language-server')
    }

    const artifacts: ArtifactView[] = []
    for (const entry of targets) {
      const providerIdValue = entry.descriptor.id
      const context = this.contextOf(platform, entry.descriptor, root)
      const rawArtifacts = await this.artifactsOf(entry.implementation, context)
      for (const rawArtifact of rawArtifacts) {
        const artifact = normalizeArtifact(rawArtifact)
        if (artifact === undefined) continue
        const inspected = await this.inspectArtifact(artifact, context)
        const job = this.latestJobOf(providerIdValue, artifact.id, root)
        const fact = inspected.fact
        const factPresent = fact?.present === true
        let state: ArtifactState
        if (job?.state === 'running') state = 'installing'
        else if (job?.state === 'failed' && !factPresent) state = 'failed'
        else if (factPresent) state = 'installed'
        else if (inspected.unknown) state = 'unknown'
        else if (fact?.present === false) state = 'missing'
        else state = 'unknown'
        artifacts.push({
          providerId: providerIdValue,
          artifactId: artifact.id,
          role: artifact.role,
          label: artifact.label,
          ...(artifact.requiredForStartup === undefined
            ? {}
            : { requiredForStartup: artifact.requiredForStartup }),
          autoKind: artifact.autoKind,
          ...(artifact.autoReason === undefined ? {} : { autoReason: artifact.autoReason }),
          state,
          installed: factPresent,
          installable: artifact.installable,
          ...(fact === undefined ? {} : { fact }),
          ...(job === undefined ? {} : { job }),
        })
      }
    }
    return { ok: true, artifacts }
  }

  /**
   * 启动一次受管产物安装（立即返回 running job；安装异步进行）。
   *
   * 已有同 `(providerId, artifactId, root)` 的 running job 时直接返回它，不重复调用
   * 安装器。非 managed / 无 install 规格 → 409；未知 provider / artifact → 404；
   * 非 language-server provider → 400；root 错误 → 400 / 403。
   */
  async installArtifact(
    input: unknown,
    options: { readonly notifyInstalled?: boolean } = {},
  ): Promise<ArtifactInstallResult> {
    if (!isRecord(input)) {
      return { ok: false, message: 'request body must be a JSON object', status: 400 }
    }
    const providerIdRaw = input['providerId']
    if (typeof providerIdRaw !== 'string' || providerIdRaw.trim() === '') {
      return { ok: false, message: 'providerId must be a non-empty string', status: 400 }
    }
    const artifactIdRaw = input['artifactId']
    if (typeof artifactIdRaw !== 'string' || artifactIdRaw.trim() === '') {
      return { ok: false, message: 'artifactId must be a non-empty string', status: 400 }
    }
    const providerId = providerIdRaw as ProviderId
    const artifactId = artifactIdRaw
    const rootRaw = input['root']
    if (rootRaw !== undefined && rootRaw !== null && typeof rootRaw !== 'string') {
      return { ok: false, message: 'root must be an absolute workspace path', status: 400 }
    }
    const sessionId =
      typeof input['sessionId'] === 'string' && input['sessionId'] !== '' ? input['sessionId'] : undefined
    const resolvedRoot = this.resolveRootInput(rootRaw, sessionId)
    if (!resolvedRoot.ok) return resolvedRoot
    const root = resolvedRoot.root

    const platformResult = this.platformOrFailure()
    if (!platformResult.ok) return platformResult
    const platform = platformResult.platform

    const entry = this.findProviderEntry(platform, providerId)
    if (entry === undefined) {
      return { ok: false, message: `provider "${providerId}" is not registered`, status: 404 }
    }
    if (entry.descriptor.role !== 'language-server') {
      return {
        ok: false,
        message: `provider "${providerId}" is not a language-server provider`,
        status: 400,
      }
    }
    const context = this.contextOf(platform, entry.descriptor, root)
    const rawArtifacts = await this.artifactsOf(entry.implementation, context)
    let artifact: NormalizedArtifact | undefined
    for (const rawArtifact of rawArtifacts) {
      const normalized = normalizeArtifact(rawArtifact)
      if (normalized !== undefined && normalized.id === artifactId) {
        artifact = normalized
        break
      }
    }
    if (artifact === undefined) {
      return {
        ok: false,
        message: `artifact "${artifactId}" is not declared by provider "${providerId}"`,
        status: 404,
      }
    }
    if (artifact.autoKind === 'discover') {
      const reason =
        artifact.autoReason === undefined || artifact.autoReason === ''
          ? 'it is discover-only'
          : `it is discover-only: ${artifact.autoReason}`
      return {
        ok: false,
        message: `artifact "${artifactId}" is not installable (${reason})`,
        status: 409,
      }
    }
    if (!artifact.installable || artifact.installSpec === undefined) {
      return {
        ok: false,
        message: `artifact "${artifactId}" is not installable (missing managed install spec)`,
        status: 409,
      }
    }

    const key = jobKeyOf(providerId, artifactId, root)
    const previousId = this.latestByKey.get(key)
    const previous = previousId === undefined ? undefined : this.jobs.get(previousId)
    if (previous?.state === 'running') {
      return { ok: true, job: previous }
    }

    let installer: ManagedArtifactInstaller
    try {
      installer = this.installerOf()
    } catch (error) {
      return {
        ok: false,
        message: `cannot create artifact installer: ${messageOf(error)}`,
        status: 500,
      }
    }

    let jobId: string
    try {
      const rawId = this.createId()
      if (typeof rawId !== 'string' || rawId.trim() === '' || this.jobs.has(rawId)) {
        return { ok: false, message: 'cannot allocate a unique artifact job id', status: 500 }
      }
      jobId = rawId
    } catch (error) {
      return {
        ok: false,
        message: `cannot allocate artifact job id: ${messageOf(error)}`,
        status: 500,
      }
    }

    let startedAt: number
    try {
      startedAt = this.now()
      if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
        return { ok: false, message: 'cannot determine artifact job timestamp', status: 500 }
      }
    } catch (error) {
      return {
        ok: false,
        message: `cannot determine artifact job timestamp: ${messageOf(error)}`,
        status: 500,
      }
    }

    if (previousId !== undefined) this.deleteJob(previousId)
    if (!this.pruneJobsForNewJob()) {
      return {
        ok: false,
        message: 'too many artifact jobs are running; wait for one to finish before starting another',
        status: 503,
      }
    }

    const slot: ManagedArtifactSlot =
      artifact.role === 'server'
        ? { scope: 'server', serviceId: packIdOf(providerId) }
        : { scope: 'runtime', artifactId }
    const controller = new AbortController()
    const job: ArtifactJobView = {
      id: jobId,
      providerId,
      artifactId,
      root,
      state: 'running',
      startedAt,
      updatedAt: startedAt,
    }
    const request: ManagedArtifactInstallRequest = {
      slot,
      root,
      env: process.env,
      install: artifact.installSpec,
      signal: controller.signal,
      onProgress: (progress) => {
        this.applyProgress(jobId, progress)
      },
    }
    this.jobs.set(jobId, job)
    this.latestByKey.set(key, jobId)
    this.controllers.set(jobId, controller)
    const runningView = job
    void this.runInstall({
      jobId,
      providerId,
      root,
      controller,
      installer,
      request,
      notifyInstalled: options.notifyInstalled !== false,
    })
    return { ok: true, job: runningView }
  }

  /**
   * 当前进程里最近一次已知的安装 job 快照（按 jobId，找不到为 undefined）。
   *
   * 供受管自动安装等待 job 完成，不对外走 HTTP —— HTTP 仍只暴露 `/artifacts` 视图。
   */
  jobOf(jobId: string): ArtifactJobView | undefined {
    return this.jobs.get(jobId)
  }

  /**
   * 取消一个安装 job。
   *
   * running：先 abort 其信号再返回当前 job（最终状态由安装器 outcome 结算；安装器
   * 不 settle 前仍是 running）；已结束 job 幂等返回当前视图；未知 job → 404。
   */
  cancelArtifact(input: unknown): ArtifactCancelResult {
    if (!isRecord(input)) {
      return { ok: false, message: 'request body must be a JSON object', status: 400 }
    }
    const jobIdRaw = input['jobId']
    if (typeof jobIdRaw !== 'string' || jobIdRaw.trim() === '') {
      return { ok: false, message: 'jobId must be a non-empty string', status: 400 }
    }
    const jobId = jobIdRaw
    const job = this.jobs.get(jobId)
    if (job === undefined) {
      return { ok: false, message: `artifact job "${jobId}" is not found`, status: 404 }
    }
    if (job.state === 'running') {
      const controller = this.controllers.get(jobId)
      if (controller !== undefined && !controller.signal.aborted) {
        try {
          controller.abort()
        } catch (error) {
          this.safeLog.warn(`artifact install: cannot cancel job "${jobId}": ${messageOf(error)}`)
        }
      }
      return { ok: true, job: this.jobs.get(jobId) ?? job }
    }
    return { ok: true, job }
  }

  // ─────────────────────────────── 内部 ───────────────────────────────

  private platformOf(): ArtifactPlatformLike | undefined {
    const value = this.platform
    return typeof value === 'function' ? value() : value
  }

  private platformOrFailure():
    | { readonly ok: true; readonly platform: ArtifactPlatformLike }
    | Failure {
    let platform: ArtifactPlatformLike | undefined
    try {
      platform = this.platformOf()
    } catch (error) {
      return {
        ok: false,
        message: `cannot access language platform: ${messageOf(error)}`,
        status: 500,
      }
    }
    if (platform === undefined) {
      return {
        ok: false,
        message: 'language platform is not available in this host',
        status: 503,
      }
    }
    return { ok: true, platform }
  }

  private installerOf(): ManagedArtifactInstaller {
    if (this.injectedInstaller !== undefined) return this.injectedInstaller
    if (this.defaultInstaller === undefined) {
      this.defaultInstaller = createManagedArtifactInstaller({ log: this.safeLog })
    }
    return this.defaultInstaller
  }

  private providerEntriesOf(
    platform: ArtifactPlatformLike,
  ):
    | { readonly ok: true; readonly entries: readonly ProviderEntryLike[] }
    | Failure {
    if (typeof platform.providers !== 'function') {
      return {
        ok: false,
        message: 'language platform does not expose providers()',
        status: 500,
      }
    }
    let views: readonly unknown[]
    try {
      views = platform.providers()
    } catch (error) {
      return { ok: false, message: `cannot list providers: ${messageOf(error)}`, status: 500 }
    }
    if (!Array.isArray(views)) {
      return { ok: false, message: 'language platform providers() did not return a list', status: 500 }
    }
    const entries: ProviderEntryLike[] = []
    for (const view of views) {
      const descriptor = descriptorFrom(view)
      const implementation = implementationFrom(view)
      if (descriptor === undefined || implementation === undefined) continue
      entries.push({ descriptor, implementation })
    }
    return { ok: true, entries }
  }

  private findProviderEntry(
    platform: ArtifactPlatformLike,
    providerId: ProviderId,
  ): ProviderEntryLike | undefined {
    const entriesResult = this.providerEntriesOf(platform)
    if (entriesResult.ok) {
      for (const entry of entriesResult.entries) {
        if (entry.descriptor.id === providerId) return entry
      }
    }
    try {
      if (typeof platform.provider === 'function') {
        const view = platform.provider(providerId)
        const descriptor = descriptorFrom(view)
        const implementation = implementationFrom(view)
        if (descriptor !== undefined && descriptor.id === providerId && implementation !== undefined) {
          return { descriptor, implementation }
        }
      }
    } catch {
      // provider() 不可用：已在上面查过 providers() 列表。
    }
    return undefined
  }

  private parseProviderIdInput(
    value: unknown,
  ):
    | { readonly ok: true; readonly providerId?: ProviderId }
    | { readonly ok: false; readonly failure: Failure } {
    if (value === undefined || value === null) return { ok: true }
    if (typeof value !== 'string' || value.trim() === '') {
      return {
        ok: false,
        failure: { ok: false, message: 'providerId must be a non-empty string', status: 400 },
      }
    }
    return { ok: true, providerId: value as ProviderId }
  }

  private contextOf(
    platform: ArtifactPlatformLike,
    descriptor: ProviderDescriptor,
    root: string,
  ): LanguageServerResolveContext {
    const providerId = descriptor.id
    const languageId = firstLanguageOf(descriptor)
    return {
      root,
      ...(languageId === undefined ? {} : { languageId }),
      providerId,
      signal: new AbortController().signal,
      log: () => {},
      platform: process.platform,
      env: process.env,
      settings: this.settingsOf(platform, providerId, root),
    }
  }

  private settingsOf(
    platform: ArtifactPlatformLike,
    providerId: ProviderId,
    root: string,
  ): Readonly<Record<string, unknown>> {
    if (typeof platform.settingsOf !== 'function') return {}
    try {
      const resolved = platform.settingsOf(providerId, root)
      if (isRecord(resolved) && isRecord(resolved['value'])) return resolved['value']
    } catch {
      // 设置读取失败按空对象处理，不让整个列表 500。
    }
    return {}
  }

  private async artifactsOf(
    provider: Record<string, unknown>,
    context: LanguageServerResolveContext,
  ): Promise<readonly LanguageServerArtifact[]> {
    const candidate = provider as unknown as ArtifactProviderLike
    if (typeof candidate.artifacts === 'function') {
      try {
        const list = await candidate.artifacts(context)
        return Array.isArray(list) ? list : []
      } catch {
        return []
      }
    }
    if (typeof candidate.resolveServer === 'function') {
      try {
        const spec = await candidate.resolveServer(context)
        if (!isRecord(spec)) return []
        const list = (spec as LanguageServerLaunchSpec).artifacts
        return Array.isArray(list) ? list : []
      } catch {
        return []
      }
    }
    return []
  }

  private async inspectArtifact(
    artifact: NormalizedArtifact,
    context: LanguageServerResolveContext,
  ): Promise<InspectedArtifact> {
    const host = artifact.raw as unknown as {
      inspect?: (ctx: LanguageServerResolveContext) => Promise<ArtifactFact> | ArtifactFact
    }
    if (typeof host.inspect !== 'function') return { unknown: true }
    try {
      const rawFact: unknown = await host.inspect(context)
      if (!isRecord(rawFact)) return { unknown: true }
      const present = rawFact['present']
      if (typeof present !== 'boolean') return { unknown: true }
      const fact: ArtifactFactView = {
        present,
        ...(typeof rawFact['version'] === 'string' ? { version: rawFact['version'] } : {}),
        ...(typeof rawFact['path'] === 'string' ? { path: rawFact['path'] } : {}),
        ...(typeof rawFact['reason'] === 'string' ? { reason: rawFact['reason'] } : {}),
      }
      return { fact, unknown: false }
    } catch (error) {
      return { fact: { present: false, reason: messageOf(error) }, unknown: true }
    }
  }

  private canonicalRootOf(raw: string): string {
    const resolved = resolve(raw)
    try {
      return realpathSync(resolved)
    } catch {
      return resolved
    }
  }

  private defaultRootPath(): string {
    const value = this.defaultRoot
    try {
      const raw = typeof value === 'function' ? value() : value
      if (typeof raw === 'string' && raw.trim() !== '' && !raw.includes('\0')) {
        return resolve(raw.trim())
      }
    } catch {
      // getter 异常回退到 cwd。
    }
    return resolve(process.cwd())
  }

  private resolveRootInput(
    rootRaw: unknown,
    sessionId: string | undefined,
  ): { readonly ok: true; readonly root: string } | Failure {
    if (rootRaw === undefined || rootRaw === null) {
      return { ok: true, root: this.defaultRootPath() }
    }
    if (
      typeof rootRaw !== 'string' ||
      rootRaw.trim() === '' ||
      rootRaw.includes('\0') ||
      !isAbsolute(rootRaw)
    ) {
      return { ok: false, message: 'root must be an absolute workspace path', status: 400 }
    }
    const requested = resolve(rootRaw)
    if (this.allowedRoots === undefined) return { ok: true, root: requested }
    let allowed: readonly string[]
    try {
      allowed = this.allowedRoots({
        root: requested,
        ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
      })
    } catch (error) {
      return {
        ok: false,
        message: `cannot determine allowed workspace roots: ${messageOf(error)}`,
        status: 403,
      }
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
      status: 403,
    }
  }

  private latestJobOf(
    providerId: string,
    artifactId: string,
    root: string,
  ): ArtifactJobView | undefined {
    const jobId = this.latestByKey.get(jobKeyOf(providerId, artifactId, root))
    return jobId === undefined ? undefined : this.jobs.get(jobId)
  }

  private deleteJob(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (job === undefined) return
    this.jobs.delete(jobId)
    this.controllers.delete(jobId)
    const key = jobKeyOf(job.providerId, job.artifactId, job.root)
    if (this.latestByKey.get(key) === jobId) this.latestByKey.delete(key)
  }

  /** 为即将加入的新 job 腾出位置（只淘汰非 running 的最旧 job）；全部在跑时返回 false。 */
  private pruneJobsForNewJob(): boolean {
    while (this.jobs.size >= MAX_ARTIFACT_JOBS) {
      let evictId: string | undefined
      for (const [jobId, job] of this.jobs) {
        if (job.state !== 'running') {
          evictId = jobId
          break
        }
      }
      if (evictId === undefined) return false
      this.deleteJob(evictId)
    }
    return true
  }

  private nowMs(): number {
    try {
      const value = this.now()
      if (typeof value === 'number' && Number.isFinite(value)) return value
    } catch {
      // 回退系统时钟。
    }
    return Date.now()
  }

  private applyProgress(jobId: string, progress: ManagedArtifactInstallProgress): void {
    const current = this.jobs.get(jobId)
    if (current === undefined || current.state !== 'running') return
    if (!isRecord(progress)) return
    const percentRaw = progress['percent']
    const phaseRaw = progress['phase']
    const messageRaw = progress['message']
    const percent =
      typeof percentRaw === 'number' && Number.isFinite(percentRaw)
        ? Math.min(100, Math.max(0, percentRaw))
        : undefined
    const phase = typeof phaseRaw === 'string' && phaseRaw !== '' ? phaseRaw : undefined
    const message = typeof messageRaw === 'string' && messageRaw !== '' ? messageRaw : undefined
    if (percent === undefined && phase === undefined && message === undefined) return
    const next: ArtifactJobView = {
      ...current,
      ...(percent === undefined ? {} : { percent }),
      ...(phase === undefined ? {} : { phase }),
      ...(message === undefined ? {} : { message }),
      updatedAt: this.nowMs(),
    }
    this.jobs.set(jobId, next)
  }

  private settleJob(jobId: string, patch: JobPatch): void {
    const current = this.jobs.get(jobId)
    if (current === undefined) return
    const at = this.nowMs()
    const next: ArtifactJobView = {
      ...current,
      ...patch,
      updatedAt: at,
      finishedAt: at,
    }
    this.jobs.set(jobId, next)
  }

  private async runInstall(args: {
    readonly jobId: string
    readonly providerId: string
    readonly root: string
    readonly controller: AbortController
    readonly installer: ManagedArtifactInstaller
    readonly request: ManagedArtifactInstallRequest
    readonly notifyInstalled: boolean
  }): Promise<void> {
    let outcome: ManagedArtifactInstallOutcome
    try {
      const rawOutcome: unknown = await Promise.resolve().then(() => args.installer.install(args.request))
      outcome = rawOutcome as ManagedArtifactInstallOutcome
    } catch (error) {
      outcome = { ok: false, code: 'install-failed', message: messageOf(error) }
    }
    if (!isRecord(outcome)) {
      outcome = {
        ok: false,
        code: 'install-failed',
        message: 'artifact installer returned an invalid outcome',
      }
    }
    const outcomeMessage =
      typeof outcome.message === 'string' && outcome.message !== '' ? outcome.message : undefined
    if (outcome.cancelled === true) {
      this.settleJob(args.jobId, {
        state: 'cancelled',
        message: outcomeMessage ?? 'the installation was cancelled',
      })
      this.controllers.delete(args.jobId)
      return
    }
    if (outcome.ok === true) {
      this.settleJob(args.jobId, {
        state: 'succeeded',
        percent: 100,
        ...(outcomeMessage === undefined ? {} : { message: outcomeMessage }),
      })
      this.controllers.delete(args.jobId)
      if (this.onInstalled !== undefined && args.notifyInstalled) {
        try {
          await this.onInstalled(args.providerId, args.root)
        } catch (error) {
          this.safeLog.warn(
            `artifact install: onInstalled callback for provider "${args.providerId}" failed: ${messageOf(error)}`,
          )
        }
      }
      return
    }
    const failureMessage = outcomeMessage ?? 'install failed'
    this.settleJob(args.jobId, {
      state: 'failed',
      message: failureMessage,
      error: failureMessage,
    })
    this.controllers.delete(args.jobId)
  }
}

// ─────────────────────────────── HTTP 层 ───────────────────────────────

function handleFailure(res: ServerResponse): void {
  if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' })
  else res.end()
}

function sendResult(res: ServerResponse, result: object): void {
  const record = result as Record<string, unknown>
  const status = typeof record['status'] === 'number' ? (record['status'] as number) : 200
  const body: Record<string, unknown> = { ...record }
  delete body['status']
  sendJson(res, status, body)
}

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)
  if (value === null) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 注册语言产物列表 / 安装 / 取消路由。
 *
 * 3 条 exact 路由与 server-status / settings 共用同一 HTTP 围栏；不显式声明 `auth`，
 * 沿用宿主默认 `'required'`。返回幂等卸载函数（重复调用安全）。
 */
export function registerArtifactRoutes(
  webServer: WebServerRouteLike,
  endpoint: ArtifactEndpoint,
): () => void {
  const disposers: (() => void)[] = []

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_ARTIFACTS_ROUTE,
      handler: (req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          if (!gateListRoute(req, res, webServer.host)) return
          let providerId: string | undefined
          let root: string | undefined
          let sessionId: string | undefined
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            providerId = queryParam(url, 'providerId')
            root = queryParam(url, 'root')
            sessionId = queryParam(url, 'sessionId')
          } catch {
            // 非法 URL：按无查询参数处理。
          }
          sendResult(
            res,
            await endpoint.listArtifacts({
              ...(providerId === undefined ? {} : { providerId }),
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
      path: LANGUAGE_ARTIFACT_INSTALL_ROUTE,
      handler: (req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          if (!originTrusted(req)) {
            sendJson(res, 403, { ok: false, error: 'cross-origin requests are not allowed' })
            return
          }
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, message: 'request body must be a JSON object' })
            return
          }
          sendResult(res, await endpoint.installArtifact(body.value))
        })().catch(() => {
          handleFailure(res)
        })
      },
    }),
  )

  disposers.push(
    webServer.register({
      kind: 'exact',
      path: LANGUAGE_ARTIFACT_CANCEL_ROUTE,
      handler: (req: IncomingMessage, res: ServerResponse) => {
        void (async () => {
          if (!gateRoute(req, res, webServer.host)) return
          if (!originTrusted(req)) {
            sendJson(res, 403, { ok: false, error: 'cross-origin requests are not allowed' })
            return
          }
          const body = await readJsonBody(req, res)
          if (body === undefined) return
          if (!isRecord(body.value)) {
            sendJson(res, 400, { ok: false, message: 'request body must be a JSON object' })
            return
          }
          sendResult(res, endpoint.cancelArtifact(body.value))
        })().catch(() => {
          handleFailure(res)
        })
      },
    }),
  )

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // 卸载期间的重复摘除不应影响其它清理。
      }
    }
  }
}
