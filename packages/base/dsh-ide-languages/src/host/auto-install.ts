/**
 * 受管语言服务的**首用自动安装**（W10）。
 *
 * 设计约束：
 * - 自动安装只使用 provider 清单里固定的版本 / sha256（安装规格来自
 *   `ArtifactEndpoint`，本文件不认识任何具体语言或版本）；
 * - 只在首次真正启动语言服务、且 `resolveServer` 因缺少受管产物返回空时触发；
 *   不在打开工作区 / 首页时预取；
 * - 只安装 `auto.kind === 'managed'` 且 `requiredForStartup !== false` 的缺失产物，
 *   先 runtime、后 server；`discover`（如项目 Python 解释器）与项目自带 TypeScript
 *   SDK 永远不下载；
 * - 语言服务设置里的顶层 `installPolicy`（可选、无默认值）决定每个服务的首用策略：
 *   - `'manual'`：显式手动，不自动安装（即使未设置任何自定义路径）；
 *   - `'auto'`：显式自动，安装缺失受管产物，忽略残留的非空路径字段，也不受旧全局
 *     自动安装偏好开关阻塞（显式关闭语言服务时仍不安装）；
 *   - 缺省 / 其它值：保持旧闸门——用户设置了自定义路径（`binary.path` / `jdkPath` /
 *     `typescriptPath` 等非空路径字段）、显式关闭语言服务或全局偏好关闭时，不自动
 *     回退去下载受管版本；
 * - 每个 `(providerId, root)` 进程内最多自动尝试一轮，失败后要用户显式
 *   restart / 改设置 / 手动安装才会再次自动尝试，避免断网时的下载风暴。
 *
 * 旧全局开关（默认开）存 `<ideHome>/language-service-auto-install.json`，仅为旧端点
 * 兼容保留，不再作为宿主运行时闸门；偏好文件里旧的 `installPolicy` / `version` 字段
 * 不恢复。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  LanguageServerProvider,
  LanguageServerResolveContext,
  ProviderId,
} from '@zhangzhian/dsh-ide-shared/language-v2'
import { ProviderError } from '@zhangzhian/dsh-ide-shared/language-v2'
import { defaultIdeHomeDir } from '@zhangzhian/dsh-ide-shared/ide-home'
import type { ArtifactEndpoint, ArtifactJobView } from './artifact-endpoint.js'
import {
  gateRoute,
  readJsonBody,
  sendJson,
  type WebServerRouteLike,
} from './remote.js'
import { gateListRoute, originTrusted } from './settings-endpoint.js'

/** 自动安装开关路由（GET 读取 / POST 写入）。 */
export const LANGUAGE_AUTO_INSTALL_ROUTE = '/devtools-languages/auto-install'

/** 全局自动安装偏好文件名（在 IDE 数据根下）。 */
export const AUTO_INSTALL_PREFERENCE_FILE = 'language-service-auto-install.json'

/** 自动安装进度（`/servers` 的 installing 行与内部跟踪共用）。 */
export interface AutoInstallProgress {
  readonly artifactId?: string
  readonly percent?: number
  readonly message?: string
}

/** 正在自动安装的 provider / root。 */
export interface AutoInstallActiveState {
  readonly providerId: string
  readonly root: string
  readonly progress: AutoInstallProgress
}

/** 自动安装偏好端口（真实文件存储 / 测试内存实现都可满足）。 */
export interface AutoInstallPreferenceLike {
  getEnabled(): Promise<boolean>
  setEnabled(enabled: boolean): Promise<boolean>
}

/** 自动安装偏好文件选项。 */
export interface AutoInstallPreferenceOptions {
  readonly filePath?: string | undefined
  readonly defaultEnabled?: boolean | undefined
  readonly log?: ((message: string) => void) | undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 文件友好的全局自动安装开关。
 *
 * 缺文件 → 默认 enabled=true；合法文件只读 `enabled` 布尔值；损坏 / IO 失败读取时
 * 回退默认值并记 warning（不因配置损坏阻断语言服务）。写入串行、临时文件 + rename
 * 原子替换，目录 0700 / 文件 0600；写失败抛出，由 HTTP 层转成可读错误。
 */
export class AutoInstallPreference implements AutoInstallPreferenceLike {
  private readonly filePath: string
  private readonly defaultEnabled: boolean
  private readonly log: (message: string) => void
  private enabled: boolean | undefined
  private loadPromise: Promise<boolean> | undefined
  private writes: Promise<void> = Promise.resolve()

  constructor(options: AutoInstallPreferenceOptions = {}) {
    this.filePath =
      options.filePath ?? join(defaultIdeHomeDir(), AUTO_INSTALL_PREFERENCE_FILE)
    this.defaultEnabled = options.defaultEnabled !== false
    this.log = options.log ?? (() => undefined)
  }

  async getEnabled(): Promise<boolean> {
    if (this.enabled !== undefined) return this.enabled
    this.loadPromise ??= this.load()
    return await this.loadPromise
  }

  async setEnabled(enabled: boolean): Promise<boolean> {
    if (typeof enabled !== 'boolean') throw new Error('auto-install enabled must be a boolean')
    // 读取旧值让首次写入保证基于已加载状态；加载失败也回退默认值。
    await this.getEnabled()
    const run = this.writes.then(
      () => this.persist(enabled),
      () => this.persist(enabled),
    )
    this.writes = run.then(
      () => undefined,
      () => undefined,
    )
    await run
    this.enabled = enabled
    return enabled
  }

  private async load(): Promise<boolean> {
    let parsed: unknown
    try {
      const text = await readFile(this.filePath, 'utf8')
      parsed = JSON.parse(text) as unknown
    } catch (error) {
      const code = isRecord(error) && typeof error['code'] === 'string' ? error['code'] : undefined
      if (code !== 'ENOENT') {
        this.log(`auto-install preference could not be read: ${messageOf(error)}; using default`)
      }
      this.enabled = this.defaultEnabled
      return this.enabled
    }
    if (isRecord(parsed) && typeof parsed['enabled'] === 'boolean') {
      this.enabled = parsed['enabled']
      return this.enabled
    }
    this.log('auto-install preference has no boolean "enabled"; using default')
    this.enabled = this.defaultEnabled
    return this.enabled
  }

  private async persist(enabled: boolean): Promise<void> {
    const directory = dirname(this.filePath)
    const tempPath = `${this.filePath}.${String(process.pid)}.${String(Date.now())}.tmp`
    await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(
        tempPath,
        JSON.stringify({ version: 1, enabled }, null, 2) + '\n',
        { encoding: 'utf8', mode: 0o600 },
      )
      await rename(tempPath, this.filePath)
    } finally {
      await rm(tempPath, { force: true }).catch(() => undefined)
    }
  }
}

function manualPathConfigured(value: unknown, depth = 0): boolean {
  if (depth > 8 || !isRecord(value)) return false
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase()
    if (
      typeof item === 'string' &&
      item.trim() !== '' &&
      (normalized === 'path' || normalized.endsWith('path'))
    ) {
      return true
    }
    if (manualPathConfigured(item, depth + 1)) return true
  }
  return false
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function autoInstallError(providerId: ProviderId, message: string): ProviderError {
  return new ProviderError({
    providerId,
    domain: 'execution',
    code: 'install-failed',
    message,
  })
}

/** 自动安装编排器选项。 */
export interface AutoInstallOrchestratorOptions {
  readonly artifacts: Pick<ArtifactEndpoint, 'listArtifacts' | 'installArtifact' | 'jobOf' | 'cancelArtifact'>
  /** 旧全局自动安装偏好；仅在服务设置未显式指定 `installPolicy` 时参与判定。 */
  readonly enabled: () => Promise<boolean> | boolean
  readonly log?: ((level: 'info' | 'warn', message: string) => void) | undefined
  /** 测试注入的轮询间隔（默认 120ms）。 */
  readonly pollMs?: number | undefined
}

/**
 * 自动安装编排器：跟踪每个 `(providerId, root)` 的尝试、进度与单飞。
 */
export class AutoInstallOrchestrator {
  private readonly options: AutoInstallOrchestratorOptions
  private readonly active = new Map<string, AutoInstallActiveState>()
  private readonly attempted = new Set<string>()
  private readonly inFlight = new Map<string, Promise<boolean>>()

  constructor(options: AutoInstallOrchestratorOptions) {
    this.options = options
  }

  /** 正在自动安装的 provider / root（含进度快照）；供 `/servers` 合成 installing 行。 */
  listActive(): readonly AutoInstallActiveState[] {
    return [...this.active.values()].map((state) => ({
      providerId: state.providerId,
      root: state.root,
      progress: { ...state.progress },
    }))
  }

  /**
   * 忘掉某个（或全部）provider/root 的尝试记录。用户显式 restart / 改设置 /
   * 手动安装后调用，让下一次缺产物请求可以再次自动尝试。不取消正在进行的安装。
   */
  forget(providerId?: string, root?: string): void {
    if (providerId === undefined) {
      this.attempted.clear()
      return
    }
    if (root === undefined) {
      for (const key of [...this.attempted]) {
        if (this.keyParts(key)?.providerId === providerId) this.attempted.delete(key)
      }
      return
    }
    this.attempted.delete(this.keyOf(providerId, root))
  }

  /**
   * 语言服务启动前检查缺失的受管产物；有则自动安装（固定版本）并返回是否装了东西。
   * 调用方（LSP session）在返回 true 后重新 `resolveServer`。
   */
  async ensure(
    provider: LanguageServerProvider,
    context: LanguageServerResolveContext,
  ): Promise<boolean> {
    const settings = context.settings
    const installPolicy = isRecord(settings) ? settings['installPolicy'] : undefined
    // 按服务的显式策略优先：manual 直接拒绝；auto 不受旧全局偏好开关阻塞。
    if (installPolicy === 'manual') return false
    if (installPolicy !== 'auto' && !(await this.options.enabled())) return false
    if (isRecord(settings) && settings['enabled'] === false) return false
    // 自定义路径是用户明确不希望使用受管副本的信号；不要偷偷回退下载。
    // 显式 installPolicy='auto' 表示用户明确要求自动管理，残留路径字段不再阻塞。
    if (installPolicy !== 'auto' && manualPathConfigured(settings)) return false
    const providerId = provider.id
    const key = this.keyOf(providerId, context.root)
    if (this.attempted.has(key)) return false
    const existing = this.inFlight.get(key)
    if (existing !== undefined) return await existing
    const promise = this.runAttempt(provider, context, key).finally(() => {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
      this.active.delete(key)
    })
    this.inFlight.set(key, promise)
    return await promise
  }

  private keyOf(providerId: string, root: string): string {
    return JSON.stringify([providerId, root])
  }

  private keyParts(key: string): { readonly providerId: string; readonly root: string } | undefined {
    try {
      const value = JSON.parse(key) as unknown
      if (Array.isArray(value) && typeof value[0] === 'string' && typeof value[1] === 'string') {
        return { providerId: value[0], root: value[1] }
      }
    } catch {
      // 非本类生成的 key。
    }
    return undefined
  }

  private progressKeyOf(providerId: string, root: string): string {
    return this.keyOf(providerId, root)
  }

  private setActive(providerId: string, root: string, progress: AutoInstallProgress): void {
    this.active.set(this.progressKeyOf(providerId, root), { providerId, root, progress })
  }

  private async runAttempt(
    provider: LanguageServerProvider,
    context: LanguageServerResolveContext,
    key: string,
  ): Promise<boolean> {
    const providerId = provider.id
    const root = context.root
    const listed = await this.options.artifacts.listArtifacts({ providerId, root })
    if (!listed.ok) {
      throw autoInstallError(
        providerId,
        `could not inspect artifacts for auto-install: ${listed.message}`,
      )
    }
    const missing = listed.artifacts.filter(
      (artifact) =>
        artifact.autoKind === 'managed' &&
        artifact.installable &&
        artifact.requiredForStartup !== false &&
        !artifact.installed,
    )
    if (missing.length === 0) return false
    const ordered = [
      ...missing.filter((artifact) => artifact.role === 'runtime'),
      ...missing.filter((artifact) => artifact.role === 'server'),
    ]
    this.attempted.add(key)
    this.options.log?.('info', `auto-installing missing artifacts for ${providerId} in ${root}`)
    for (const artifact of ordered) {
      if (context.signal.aborted) {
        throw new ProviderError({
          providerId,
          domain: 'execution',
          code: 'cancelled',
          message: `auto-install for "${providerId}" was cancelled`,
        })
      }
      this.setActive(providerId, root, {
        artifactId: artifact.artifactId,
        message: `preparing ${artifact.label}`,
      })
      const started = await this.options.artifacts.installArtifact(
        { providerId, artifactId: artifact.artifactId, root },
        { notifyInstalled: false },
      )
      if (!started.ok) {
        throw autoInstallError(
          providerId,
          `could not auto-install ${artifact.label} (${artifact.artifactId}): ${started.message}`,
        )
      }
      const job = await this.waitForJob(providerId, root, artifact.artifactId, started.job.id, context.signal)
      if (job.state !== 'succeeded') {
        const reason =
          job.error ??
          job.message ??
          (job.state === 'cancelled' ? 'the installation was cancelled' : 'the installation failed')
        throw autoInstallError(
          providerId,
          `automatic installation of ${artifact.label} (${artifact.artifactId}) ${job.state === 'cancelled' ? 'was cancelled' : 'failed'}: ${reason}`,
        )
      }
    }
    return true
  }

  private async waitForJob(
    providerId: ProviderId,
    root: string,
    artifactId: string,
    jobId: string,
    signal: AbortSignal,
  ): Promise<ArtifactJobView> {
    const pollMs = this.options.pollMs ?? 120
    let last: ArtifactJobView | undefined
    for (;;) {
      const job = this.options.artifacts.jobOf(jobId)
      if (job !== undefined) {
        last = job
        if (job.percent !== undefined || job.message !== undefined) {
          this.setActive(providerId, root, {
            artifactId,
            ...(job.percent === undefined ? {} : { percent: job.percent }),
            ...(job.message === undefined ? {} : { message: job.message }),
          })
        }
        if (job.state !== 'running') return job
      }
      if (signal.aborted) {
        const cancelled = this.options.artifacts.cancelArtifact({ jobId })
        if (cancelled.ok) last = cancelled.job
        if (last !== undefined) return last
        throw new ProviderError({
          providerId,
          domain: 'execution',
          code: 'cancelled',
          message: `auto-install job "${jobId}" for "${providerId}" was cancelled`,
        })
      }
      if (job === undefined) {
        throw autoInstallError(
          providerId,
          `automatic installation job "${jobId}" for ${artifactId} disappeared before finishing`,
        )
      }
      await delay(pollMs)
    }
  }
}

/**
 * 注册自动安装开关的 GET / POST 路由（沿用其它语言端点的 Host / CSRF / JSON 围栏）。
 * 返回幂等卸载函数。
 */
export function registerAutoInstallPreferenceRoutes(
  webServer: WebServerRouteLike,
  preference: AutoInstallPreferenceLike,
): () => void {
  const dispose = webServer.register({
    kind: 'exact',
    path: LANGUAGE_AUTO_INSTALL_ROUTE,
    handler: (req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        if (req.method === 'GET') {
          if (!gateListRoute(req, res, webServer.host)) return
          try {
            const enabled = await preference.getEnabled()
            sendJson(res, 200, { ok: true, enabled })
          } catch (error) {
            sendJson(res, 500, { ok: false, message: messageOf(error) })
          }
          return
        }
        if (!gateRoute(req, res, webServer.host)) return
        if (!originTrusted(req)) {
          sendJson(res, 403, { ok: false, error: 'cross-origin requests are not allowed' })
          return
        }
        const body = await readJsonBody(req, res)
        if (body === undefined) return
        if (!isRecord(body.value) || typeof body.value['enabled'] !== 'boolean') {
          sendJson(res, 400, { ok: false, message: 'body must be {"enabled": boolean}' })
          return
        }
        try {
          const enabled = await preference.setEnabled(body.value['enabled'])
          sendJson(res, 200, { ok: true, enabled })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: messageOf(error) })
        }
      })().catch(() => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, message: 'internal error' })
        else res.end()
      })
    },
  })
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    dispose()
  }
}
