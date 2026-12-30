/**
 * 底部语言服务状态条的客户端数据仓库 + 轮询器（v2）。
 *
 * - 状态来自 `GET /devtools-languages/servers`（复用 `language-center.ts` 的 HTTP
 *   helper，永不抛：网络 / 404 / 坏 JSON 都降成可读错误）；
 * - 名称来自 `GET /devtools-languages/providers` 的 provider `name` 与顶层
 *   `languages: [{ id, name }]`；名称读取失败只退回 id，不影响状态显示；
 * - 拖一次只保留最近一次成功快照：后续拉取失败不会把「就绪」误报成失败，只标记
 *   `stale`；
 * - `startLanguageServerStatusPolling` 单飞刷新（进行中不重复发请求），隐藏标签页
 *   跳过定时拉取，重新可见 / 窗口聚焦时补一次；测试可直接用假 loader + 短间隔。
 */
import {
  loadLanguageServerStatuses,
  type LanguageServerStatusView,
} from '../language-center.js'
import {
  loadProviderSettings,
  type ProviderSettingsProvider,
  type ProviderSettingsLoadResult,
} from '../provider-settings.js'
import type { LanguageServerStatusesResult } from '../language-center.js'

/**
 * 默认轮询间隔：1 秒。语言服务的 `starting` / `installing` 是短暂过渡态（jdtls 本地
 * 启动约 1 秒级），8 秒轮询会直接跳过它，底部图标就无法显示启动转圈；只有状态条
 * 挂载期间才轮询，代价可接受。
 */
export const LANGUAGE_SERVER_STATUS_POLL_MS = 1000

/** 状态条数据仓库的可注入依赖。 */
export interface LanguageServerStatusStoreDeps {
  /** 状态读取（默认 `loadLanguageServerStatuses`）。 */
  readonly serverLoader?: (() => Promise<LanguageServerStatusesResult>) | undefined
  /** 名称元数据读取（默认 `loadProviderSettings`）。 */
  readonly providerLoader?: (() => Promise<ProviderSettingsLoadResult>) | undefined
  /** 当前工作台会话；给出时默认读取器按该会话的工作区过滤状态 / 设置。 */
  readonly sessionId?: string | undefined
}

/** 一份不可变快照。 */
export interface LanguageServerStatusSnapshot {
  readonly servers: readonly LanguageServerStatusView[]
  readonly providerNames: ReadonlyMap<string, string>
  /** provider → 声明的语言 id（用于没有 server.languageId 时选择语言图标）。 */
  readonly providerLanguages: ReadonlyMap<string, readonly string[]>
  readonly languageNames: ReadonlyMap<string, string>
  /** 支持按项目层 `enabled` 开关的 language-server provider（无 Schema 视为可写）。 */
  readonly projectDisableAvailable: ReadonlySet<string>
  /** 是否至少成功拿到过一次状态。 */
  readonly loaded: boolean
  /** 是否有一次状态请求在途。 */
  readonly loading: boolean
  /** 最近一次拉取失败的可读原因（成功后清空）。 */
  readonly error: string | undefined
  /** 曾成功过、但最近一次刷新失败（保留上次结果）。 */
  readonly stale: boolean
  readonly updatedAt: number | undefined
}

const EMPTY_SNAPSHOT: LanguageServerStatusSnapshot = Object.freeze({
  servers: Object.freeze([]),
  providerNames: new Map<string, string>(),
  providerLanguages: new Map<string, readonly string[]>(),
  languageNames: new Map<string, string>(),
  projectDisableAvailable: new Set<string>(),
  loaded: false,
  loading: false,
  error: undefined,
  stale: false,
  updatedAt: undefined,
})

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** provider 能否通过项目层 `enabled` 开关持久禁用：无 Schema 允许原始设置，有 Schema 必须有布尔 enabled。 */
function supportsProjectDisable(provider: ProviderSettingsProvider): boolean {
  const schema = provider.settingsSchema
  if (schema === undefined) return true
  const enabled = schema.properties?.['enabled']
  if (enabled === undefined) return false
  return enabled.type === undefined || enabled.type === 'boolean'
}

/** 状态条数据仓库：订阅 + 单飞刷新 + 名称元数据懒加载一次。 */
export class LanguageServerStatusStore {
  private snapshotValue: LanguageServerStatusSnapshot = EMPTY_SNAPSHOT
  private readonly listeners = new Set<() => void>()
  private readonly serverLoader: () => Promise<LanguageServerStatusesResult>
  private readonly providerLoader: (() => Promise<ProviderSettingsLoadResult>) | undefined
  private inFlight: Promise<void> | undefined
  private providerAttempted = false
  private providerInFlight: Promise<void> | undefined

  constructor(deps: LanguageServerStatusStoreDeps = {}) {
    const scope = deps.sessionId === undefined ? {} : { sessionId: deps.sessionId }
    this.serverLoader = deps.serverLoader ?? (() => loadLanguageServerStatuses(undefined, scope))
    this.providerLoader = deps.providerLoader ?? (() => loadProviderSettings(undefined, scope))
  }

  /** 订阅快照变化；返回退订闭包。 */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 当前快照（`useSyncExternalStore` 用；引用只在变化时替换）。 */
  getSnapshot = (): LanguageServerStatusSnapshot => this.snapshotValue

  /** 通知订阅者。 */
  private setSnapshot(next: LanguageServerStatusSnapshot): void {
    this.snapshotValue = next
    for (const listener of [...this.listeners]) listener()
  }

  /**
   * 懒加载一次 provider / language 名称。失败只静默退回 id（不阻断状态）。
   * @returns 完成后 resolve（永不 reject）。
   */
  loadProviderNames(): Promise<void> {
    if (this.providerLoader === undefined || this.providerAttempted) {
      return this.providerInFlight ?? Promise.resolve()
    }
    this.providerAttempted = true
    const run = (async () => {
      let result: ProviderSettingsLoadResult
      try {
        result = await this.providerLoader!()
      } catch {
        return
      }
      if (!result.ok) return
      const providerNames = new Map<string, string>()
      const providerLanguages = new Map<string, readonly string[]>()
      const projectDisableAvailable = new Set<string>()
      for (const provider of result.providers) {
        if (provider.name.trim() !== '') providerNames.set(provider.providerId, provider.name)
        const languages = (provider.languages ?? [])
          .map((language) => language.trim())
          .filter((language) => language !== '')
        if (languages.length > 0) providerLanguages.set(provider.providerId, languages)
        if (supportsProjectDisable(provider)) projectDisableAvailable.add(provider.providerId)
      }
      const languageNames = new Map<string, string>()
      for (const language of result.languages ?? []) {
        if (language.id.trim() !== '' && language.name.trim() !== '') {
          languageNames.set(language.id, language.name)
        }
      }
      this.setSnapshot({
        ...this.snapshotValue,
        providerNames,
        providerLanguages,
        languageNames,
        projectDisableAvailable,
      })
    })()
    const wrapped = run.finally(() => {
      if (this.providerInFlight === wrapped) this.providerInFlight = undefined
    })
    this.providerInFlight = wrapped
    return this.providerInFlight
  }

  /**
   * 拉一次 `/servers`（并发调用复用同一个在途请求）。永不 reject。
   * @returns 完成后的 promise。
   */
  refresh(): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight
    const run = (async () => {
      // 名称元数据只读一次；不 await，避免它拖慢状态渲染。
      void this.loadProviderNames()
      this.setSnapshot({ ...this.snapshotValue, loading: true })
      let result: LanguageServerStatusesResult
      try {
        result = await this.serverLoader()
      } catch (error) {
        result = { ok: false, servers: [], message: messageOf(error) }
      }
      if (result.ok) {
        this.setSnapshot({
          ...this.snapshotValue,
          servers: result.servers,
          loaded: true,
          loading: false,
          error: undefined,
          stale: false,
          updatedAt: Date.now(),
        })
        return
      }
      const hadSnapshot = this.snapshotValue.loaded
      this.setSnapshot({
        ...this.snapshotValue,
        loading: false,
        error: result.message,
        stale: hadSnapshot,
      })
    })()
    const wrapped = run.finally(() => {
      if (this.inFlight === wrapped) this.inFlight = undefined
    })
    this.inFlight = wrapped
    return this.inFlight
  }
}

/** 造一个独立的状态仓库（测试 / 注入用）。 */
export function createLanguageServerStatusStore(
  deps: LanguageServerStatusStoreDeps = {},
): LanguageServerStatusStore {
  return new LanguageServerStatusStore(deps)
}

/** 轮询选项（测试可注入可见性 / 事件目标 / 短间隔）。 */
export interface LanguageServerStatusPollingOptions {
  readonly intervalMs?: number | undefined
  /** 当前是否可见（默认读 `document.visibilityState`；SSR / 无 document 视为可见）。 */
  readonly isVisible?: (() => boolean) | undefined
  /** `visibilitychange` 事件目标（默认 `document`）。 */
  readonly visibilityTarget?:
    | {
        addEventListener(type: 'visibilitychange', listener: () => void): void
        removeEventListener(type: 'visibilitychange', listener: () => void): void
      }
    | undefined
  /** `focus` 事件目标（默认 `window`）。 */
  readonly focusTarget?:
    | {
        addEventListener(type: 'focus', listener: () => void): void
        removeEventListener(type: 'focus', listener: () => void): void
      }
    | undefined
}

/**
 * 启动单仓库的轮询：立即拉一次，之后按间隔在可见时拉，隐藏标签页跳过；重新可见 /
 * 窗口聚焦时补一次。返回停止函数（清理 timer 与事件监听）。
 *
 * @param store - 状态仓库。
 * @param options - 轮询选项。
 * @returns 停止轮询。
 */
export function startLanguageServerStatusPolling(
  store: LanguageServerStatusStore,
  options: LanguageServerStatusPollingOptions = {},
): () => void {
  const intervalMs = Math.max(1, options.intervalMs ?? LANGUAGE_SERVER_STATUS_POLL_MS)
  const isVisible =
    options.isVisible ??
    (() => typeof document === 'undefined' || document.visibilityState !== 'hidden')
  const visibilityTarget =
    options.visibilityTarget ??
    (typeof document === 'undefined'
      ? undefined
      : (document as unknown as LanguageServerStatusPollingOptions['visibilityTarget']))
  const focusTarget =
    options.focusTarget ??
    (typeof window === 'undefined'
      ? undefined
      : (window as unknown as LanguageServerStatusPollingOptions['focusTarget']))
  let stopped = false
  const tick = (): void => {
    if (stopped || !isVisible()) return
    void store.refresh()
  }
  const onVisible = (): void => {
    tick()
  }
  tick()
  const timer = setInterval(tick, intervalMs)
  visibilityTarget?.addEventListener('visibilitychange', onVisible)
  focusTarget?.addEventListener('focus', onVisible)
  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    visibilityTarget?.removeEventListener('visibilitychange', onVisible)
    focusTarget?.removeEventListener('focus', onVisible)
  }
}
