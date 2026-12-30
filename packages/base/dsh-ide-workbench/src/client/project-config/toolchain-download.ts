/**
 * 工具链下载的**共享状态机**（票 06 泛化；原 Maven 专用版本）。
 *
 * 弹窗里 Maven / Gradle 两行都用它：状态按 `作用域 + <kind>:<field>` 分开，
 * 同一份「下载中 / 已装好 / 失败 / 取消」语义，取消走同一个 AbortSignal。
 *
 * ## 为什么是模块级 store 而不是 React Context
 *
 * 下载可能从项目配置弹窗（`shell.overlay`）发起，也可能被其它入口触发后再次打开
 * 弹窗查看同一份进度；两者在组件树上没有共同 Provider。模块级 store +
 * `useSyncExternalStore` 是仓库既有的跨挂载点共享方式（`store.ts` 同一先例）。
 * 状态键用**会话 id**（下载端点只有 session 作用域）；workspace 模式的弹窗没有
 * 会话 —— 那种情况调用方根本不提供 installer，UI 显示可读降级。
 *
 * ## 为什么成功回调带上 root
 *
 * 安装目录就是项目配置里该工具链字段要填的值：成功后由调用方自动写进草稿
 * （`withToolchainPath`），用户不必再从日志里抄一遍路径。
 */
import { t } from '../locale/index.js'

/** 下载状态机（四档 + 取消）。 */
export type ToolchainDownloadPhase = 'idle' | 'downloading' | 'done' | 'failed' | 'cancelled'

/** 下载状态（纯数据，便于 SSR 断言）。 */
export interface ToolchainDownloadState {
  readonly phase: ToolchainDownloadPhase
  readonly version?: string
  readonly root?: string
  readonly reason?: string
  readonly hint?: string
}

/** 初始状态。 */
export const IDLE_TOOLCHAIN_DOWNLOAD: ToolchainDownloadState = { phase: 'idle' }

/** 一次安装的归一结果（旧 `mavenInstall` / 新 `toolchainInstall` 都收敛到这里）。 */
export interface ToolchainDownloadOutcome {
  readonly ok: boolean
  readonly version?: string
  readonly root?: string
  readonly reason?: string
  readonly hint?: string
  readonly cancelled?: boolean
}

/** 成功回调拿到的安装事实（用于自动填字段）。 */
export interface ToolchainDownloadInstalled {
  readonly version?: string
  readonly root?: string
}

/** 一次安装调用的返回（结构上等于 `RemoteResult<ToolchainDownloadOutcome>`）。 */
export type ToolchainInstallerResult =
  | { readonly ok: true; readonly value: ToolchainDownloadOutcome }
  | { readonly ok: false; readonly error: { readonly message: string } }

/** installer：由调用方提供（弹窗走 project-config 的远端面）。 */
export type ToolchainInstaller = (signal: AbortSignal) => Promise<ToolchainInstallerResult>

/** 一个可下载的工具链字段（字段 id 与安装 kind 同名，但分开建模以便未来不同）。 */
export interface ToolchainDownloadTarget {
  readonly field: string
  readonly kind: string
  /** 传给宿主的版本；undefined = 宿主默认（Gradle 走这条：默认版本只在宿主一处）。 */
  readonly version?: string
  /** 下载中展示的版本（宿主还没回报实际版本；undefined = 文案不提版本）。 */
  readonly displayVersion?: string
  /** 安装成功后是否把安装目录自动填进字段（Gradle 是；Maven 保持「用户自己填」）。 */
  readonly autoFill: boolean
}

/** 弹窗里支持"下载"的工具链字段。 */
export const TOOLCHAIN_DOWNLOAD_TARGETS: readonly ToolchainDownloadTarget[] = [
  { field: 'maven', kind: 'maven', displayVersion: '3.9.x', autoFill: false },
  { field: 'gradle', kind: 'gradle', autoFill: true },
]

/**
 * 字段 → 下载目标。
 * @param field - 工具链字段 id。
 * @returns 目标；该字段不支持下载时 undefined。
 */
export function toolchainDownloadTargetOf(field: string): ToolchainDownloadTarget | undefined {
  return TOOLCHAIN_DOWNLOAD_TARGETS.find((target) => target.field === field)
}

/**
 * 状态键：作用域 + `<kind>:<field>`。
 *
 * 同一会话里 Maven 与 Gradle 可以同时下载，互不覆盖；字段 id 与 kind 解耦，
 * 将来 `kind` 与项目配置字段不同名（例如 `temurin` 装进 `jdk`）也不用改键规则。
 * @param scope - 会话 / 工作区作用域。
 * @param kind - 安装 kind。
 * @param field - 项目配置工具链字段（省略 = 与 kind 同名）。
 * @returns 状态键。
 */
export function toolchainDownloadKey(
  scope: { readonly sessionId?: string; readonly workspacePath: string },
  kind: string,
  field: string = kind,
): string {
  const scopeKey =
    scope.sessionId === undefined ? `workspace:${scope.workspacePath}` : `session:${scope.sessionId}`
  return downloadKeyOf(scopeKey, kind, field)
}

/**
 * 拼状态键（作用域键已经带前缀）。
 * @param scopeKey - `session:<id>` 或 `workspace:<path>`。
 * @param kind - 安装 kind。
 * @param field - 项目配置工具链字段。
 * @returns 状态键。
 */
function downloadKeyOf(scopeKey: string, kind: string, field: string): string {
  return `${scopeKey}:${kind}:${field}`
}

/**
 * Maven 下载的状态键（任务中心只认这一条；弹窗仍用 {@link toolchainDownloadKey}）。
 *
 * 键形如 `session:<id>:maven:maven`：与弹窗的 Maven 行指向同一份状态，任务中心
 * 看到的就是用户在弹窗里发起的那次下载。
 * @param sessionId - 会话 id。
 * @returns 状态键。
 */
export function mavenDownloadSessionKey(sessionId: string): string {
  return downloadKeyOf(`session:${sessionId}`, 'maven', 'maven')
}

/** 全局监听者（任务中心用：它不知道用户会从哪个入口发起下载）。 */
const anyListeners = new Set<() => void>()

/**
 * 订阅**所有键**的下载状态变化。
 *
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeToolchainDownloads(listener: () => void): () => void {
  anyListeners.add(listener)
  return () => {
    anyListeners.delete(listener)
  }
}

/** 每个键的状态 + 监听者 + 进行中的 abort 控制器。 */
const states = new Map<string, ToolchainDownloadState>()
const listeners = new Map<string, Set<() => void>>()
const controllers = new Map<string, AbortController>()

/**
 * 失败提示：按 kind 选文案（Gradle 的下一步是"选 JDK 17+"，Maven 的不一样）。
 * @param kind - 安装 kind。
 * @returns 本地化提示。
 */
function failedHintOf(kind: string): string {
  return kind === 'gradle'
    ? t('projectConfig.toolchain.gradleDownloadFailedHint')
    : t('projectConfig.toolchain.mavenDownloadFailedHint')
}

/**
 * 读状态快照（引用稳定，供 `useSyncExternalStore`）。
 * @param key - 状态键。
 * @returns 状态（没有 = idle）。
 */
export function toolchainDownloadSnapshot(key: string): ToolchainDownloadState {
  return states.get(key) ?? IDLE_TOOLCHAIN_DOWNLOAD
}

/**
 * 订阅某个键的状态变化。
 * @param key - 状态键。
 * @param listener - 回调。
 * @returns 取消订阅。
 */
export function subscribeToolchainDownload(key: string, listener: () => void): () => void {
  let bucket = listeners.get(key)
  if (bucket === undefined) {
    bucket = new Set()
    listeners.set(key, bucket)
  }
  bucket.add(listener)
  return () => {
    bucket.delete(listener)
    if (bucket.size === 0) listeners.delete(key)
  }
}

/**
 * 改状态并通知该键的监听者。
 * @param key - 状态键。
 * @param next - 新状态。
 */
function commit(key: string, next: ToolchainDownloadState): void {
  states.set(key, next)
  for (const listener of listeners.get(key) ?? []) listener()
  for (const listener of anyListeners) listener()
}

/** 重置（测试用；生产不调用）。 */
export function resetToolchainDownloads(): void {
  for (const controller of controllers.values()) controller.abort()
  controllers.clear()
  states.clear()
}

/** 当前是否有下载在进行（键无关；测试/调试用）。 */
export function isToolchainDownloading(key: string): boolean {
  return states.get(key)?.phase === 'downloading'
}

/**
 * 启动一次下载（幂等：已经在下载就直接返回）。
 *
 * 成功后调 `onSuccess`（弹窗把 `root` 自动填进工具链字段）。
 * @param input - 状态键 + kind + 展示版本 + installer + 成功回调。
 */
export function startToolchainDownload(input: {
  readonly key: string
  readonly kind: string
  readonly version?: string
  readonly installer: ToolchainInstaller
  readonly onSuccess?: (installed: ToolchainDownloadInstalled) => void
}): void {
  const { key, kind, installer, onSuccess, version } = input
  if (states.get(key)?.phase === 'downloading') return
  const controller = new AbortController()
  controllers.set(key, controller)
  commit(key, { phase: 'downloading', ...(version === undefined ? {} : { version }) })
  void installer(controller.signal).then(
    (result) => {
      // 取消后 installer 仍可能正常 resolve（宿主早就算完了）：以用户取消为准，
      // 不能让一次已取消的下载把状态改回 done。
      if (controller.signal.aborted) {
        if (controllers.get(key) === controller) controllers.delete(key)
        if (states.get(key)?.phase !== 'cancelled') commit(key, { phase: 'cancelled' })
        return
      }
      if (controllers.get(key) === controller) controllers.delete(key)
      if (!result.ok) {
        commit(key, { phase: 'failed', reason: result.error.message, hint: failedHintOf(kind) })
        return
      }
      const value = result.value
      if (value.cancelled === true) {
        commit(key, { phase: 'cancelled' })
        return
      }
      if (!value.ok) {
        commit(key, {
          phase: 'failed',
          ...(value.version === undefined ? {} : { version: value.version }),
          ...(value.reason === undefined ? {} : { reason: value.reason }),
          hint: value.hint ?? failedHintOf(kind),
        })
        return
      }
      commit(key, {
        phase: 'done',
        ...(value.version === undefined ? {} : { version: value.version }),
        ...(value.root === undefined ? {} : { root: value.root }),
      })
      onSuccess?.({
        ...(value.version === undefined ? {} : { version: value.version }),
        ...(value.root === undefined ? {} : { root: value.root }),
      })
    },
    (cause: unknown) => {
      if (controllers.get(key) === controller) controllers.delete(key)
      if (cause instanceof Error && cause.name === 'AbortError') {
        commit(key, { phase: 'cancelled' })
        return
      }
      commit(key, {
        phase: 'failed',
        reason: cause instanceof Error ? cause.message : String(cause),
        hint: failedHintOf(kind),
      })
    },
  )
}

/**
 * 直接落一个失败状态（没有 installer 的场景：旧宿主没有对应端点）。
 * @param key - 状态键。
 * @param input - kind（选提示文案）+ 可读原因 / 下一步。
 */
export function failToolchainDownload(
  key: string,
  input: { readonly kind: string; readonly reason: string; readonly hint?: string },
): void {
  commit(key, {
    phase: 'failed',
    reason: input.reason,
    hint: input.hint ?? failedHintOf(input.kind),
  })
}

/**
 * 取消进行中的下载（宿主侧收到 abort 会清掉临时目录）。
 * @param key - 状态键。
 */
export function cancelToolchainDownload(key: string): void {
  const controller = controllers.get(key)
  if (controller === undefined) return
  controller.abort()
  controllers.delete(key)
  commit(key, { phase: 'cancelled' })
}
