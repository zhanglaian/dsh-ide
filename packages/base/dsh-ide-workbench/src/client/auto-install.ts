/**
 * 全局「缺失语言服务时自动安装」偏好的纯状态机（无 React / DOM）。
 *
 * - 读取 GET `/devtools-languages/auto-install`：404/405/501 安静隐藏开关；
 *   其它失败给可读错误 + 重试；
 * - 切换 POST `{ enabled }`：保存中禁用；失败保留原值并给可读错误 + 重试
 *   （重试提交同一个目标值）；成功以宿主返回的 `enabled` 为准；
 * - 语言域节不读取也不渲染这个全局偏好；IDE 配置已不再注册全局兜底页，
 *   自动安装行为改由每个语言服务的 `installPolicy` 控制，偏好端点仅保留兼容。
 */
import {
  loadAutoInstallPreference,
  saveAutoInstallPreference,
  type AutoInstallPreferenceResult,
} from './language-center.js'

/** 偏好状态：`hidden` 表示旧宿主没有端点（不渲染）。 */
export type AutoInstallPreferenceStatus = 'loading' | 'ready' | 'hidden' | 'error'

/** 控制器快照（引用只在变化时替换）。 */
export interface AutoInstallPreferenceState {
  readonly status: AutoInstallPreferenceStatus
  /** 当前生效的偏好值（默认开）；`error` 且读取失败时仍是默认值但不冒充宿主值。 */
  readonly enabled: boolean
  readonly saving: boolean
  readonly error: string | undefined
  /** 保存失败时待重试的目标值；成功 / 清除后 undefined。 */
  readonly pendingEnabled: boolean | undefined
}

/** 初始状态（SSR 测试 / 注入用）。 */
export interface AutoInstallPreferenceInit {
  readonly enabled?: boolean | undefined
  readonly error?: string | undefined
  readonly unavailable?: boolean | undefined
}

/** 控制器依赖（默认走真实 HTTP helper）。 */
export interface AutoInstallPreferenceDeps {
  readonly loader?: (() => Promise<AutoInstallPreferenceResult>) | undefined
  readonly saver?: ((enabled: boolean) => Promise<AutoInstallPreferenceResult>) | undefined
}

const LOADING_STATE: AutoInstallPreferenceState = Object.freeze({
  status: 'loading',
  enabled: true,
  saving: false,
  error: undefined,
  pendingEnabled: undefined,
})

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把 SSR / 初始选项转成控制器初始状态。
 * @param init - 可选的初始值 / 初始错误 / 不可用标记。
 * @returns 初始状态。
 */
export function autoInstallInitialStateOf(
  init: AutoInstallPreferenceInit | undefined,
): AutoInstallPreferenceState {
  if (init === undefined) return LOADING_STATE
  if (init.unavailable === true) {
    return {
      status: 'hidden',
      enabled: init.enabled ?? true,
      saving: false,
      error: undefined,
      pendingEnabled: undefined,
    }
  }
  if (init.error !== undefined) {
    return {
      status: 'error',
      enabled: init.enabled ?? true,
      saving: false,
      error: init.error,
      pendingEnabled: undefined,
    }
  }
  if (init.enabled !== undefined) {
    return {
      status: 'ready',
      enabled: init.enabled,
      saving: false,
      error: undefined,
      pendingEnabled: undefined,
    }
  }
  return LOADING_STATE
}

/** 自动安装偏好控制器。 */
export class AutoInstallPreferenceController {
  private stateValue: AutoInstallPreferenceState
  private readonly listeners = new Set<() => void>()
  private readonly loader: () => Promise<AutoInstallPreferenceResult>
  private readonly saver: (enabled: boolean) => Promise<AutoInstallPreferenceResult>
  private loadInFlight: Promise<void> | undefined
  private saveInFlight: Promise<void> | undefined
  private disposed = false

  constructor(deps: AutoInstallPreferenceDeps = {}, initialState?: AutoInstallPreferenceInit) {
    this.loader = deps.loader ?? (() => loadAutoInstallPreference())
    this.saver = deps.saver ?? ((enabled) => saveAutoInstallPreference(enabled))
    this.stateValue = autoInstallInitialStateOf(initialState)
  }

  /** 订阅状态变化。 */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 当前状态（`useSyncExternalStore` 用）。 */
  getSnapshot = (): AutoInstallPreferenceState => this.stateValue

  private setState(next: AutoInstallPreferenceState): void {
    this.stateValue = next
    for (const listener of [...this.listeners]) listener()
  }

  /**
   * 拉取偏好。并发调用复用同一个在途请求；永不 reject。
   * @returns 完成后 resolve。
   */
  load(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.loadInFlight !== undefined) return this.loadInFlight
    this.setState({
      ...this.stateValue,
      status: 'loading',
      saving: false,
      error: undefined,
      pendingEnabled: undefined,
    })
    const run = (async () => {
      let result: AutoInstallPreferenceResult
      try {
        result = await this.loader()
      } catch (error) {
        result = { ok: false, message: messageOf(error), unavailable: false }
      }
      if (this.disposed) return
      if (result.ok) {
        this.setState({
          status: 'ready',
          enabled: result.enabled,
          saving: false,
          error: undefined,
          pendingEnabled: undefined,
        })
        return
      }
      if (result.unavailable) {
        this.setState({
          status: 'hidden',
          enabled: this.stateValue.enabled,
          saving: false,
          error: undefined,
          pendingEnabled: undefined,
        })
        return
      }
      this.setState({
        status: 'error',
        enabled: this.stateValue.enabled,
        saving: false,
        error: result.message,
        pendingEnabled: undefined,
      })
    })()
    const wrapped = run.finally(() => {
      if (this.loadInFlight === wrapped) this.loadInFlight = undefined
    })
    this.loadInFlight = wrapped
    return this.loadInFlight
  }

  /**
   * 请求把偏好切到 `enabled`。保存中 / 非 ready 时忽略；永不 reject。
   * @param enabled - 目标值。
   * @returns 完成后 resolve。
   */
  toggle(enabled: boolean): Promise<void> {
    if (
      this.disposed ||
      this.stateValue.status !== 'ready' ||
      this.stateValue.saving ||
      this.saveInFlight !== undefined
    ) {
      return Promise.resolve()
    }
    this.setState({
      ...this.stateValue,
      saving: true,
      error: undefined,
      pendingEnabled: enabled,
    })
    const run = (async () => {
      let result: AutoInstallPreferenceResult
      try {
        result = await this.saver(enabled)
      } catch (error) {
        result = { ok: false, message: messageOf(error), unavailable: false }
      }
      if (this.disposed) return
      if (result.ok) {
        this.setState({
          status: 'ready',
          enabled: result.enabled,
          saving: false,
          error: undefined,
          pendingEnabled: undefined,
        })
        return
      }
      if (result.unavailable) {
        this.setState({
          status: 'hidden',
          enabled: this.stateValue.enabled,
          saving: false,
          error: undefined,
          pendingEnabled: undefined,
        })
        return
      }
      this.setState({
        ...this.stateValue,
        saving: false,
        error: result.message,
        pendingEnabled: enabled,
      })
    })()
    const wrapped = run.finally(() => {
      if (this.saveInFlight === wrapped) this.saveInFlight = undefined
    })
    this.saveInFlight = wrapped
    return this.saveInFlight
  }

  /**
   * 失败后的重试：读取失败重读 GET；保存失败重新提交同一个目标值。
   * @returns 完成后 resolve。
   */
  retry(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.stateValue.status === 'error') return this.load()
    if (this.stateValue.pendingEnabled !== undefined) {
      return this.toggle(this.stateValue.pendingEnabled)
    }
    return Promise.resolve()
  }

  /** 标记销毁（之后的异步回调不再更新状态；清理订阅）。 */
  dispose(): void {
    this.disposed = true
    this.listeners.clear()
  }
}
