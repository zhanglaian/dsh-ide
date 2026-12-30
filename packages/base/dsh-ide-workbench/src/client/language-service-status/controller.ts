/**
 * 底部语言服务状态条的交互控制器（无 React / DOM，纯状态机）。
 *
 * 把弹层开关、整组服务的启动 / 重启 / 停止、操作忙碌 / 失败隔离与按组加载日志这些
 * 异步状态从 React hook 里抽出来，既能被 `useLanguageServiceStrip` 直接订阅，也能用
 * 假 action / logger 单测「启动 / 重启 / 停止 / 查看日志 / 失败降级」而不依赖 DOM。
 */
import type {
  LanguageServerActionKind,
  LanguageServerActionRequest,
  LanguageServerActionResult,
  LanguageServerLogsRequest,
  LanguageServerLogsResult,
  ServerLogsViewState,
} from '../language-center.js'
import type { LanguageServiceActionTarget } from './model.js'
import type { LanguageServicePopoverPosition } from './view.js'

/** 控制器可用的状态仓库面（只需要 refresh；测试可传替身）。 */
export interface LanguageStatusRefresher {
  refresh(): Promise<void>
}

/** 控制器可注入的动作 / 日志实现。 */
export interface LanguageServiceStripControllerDeps {
  readonly action: (request: LanguageServerActionRequest) => Promise<LanguageServerActionResult>
  readonly logger: (request: LanguageServerLogsRequest) => Promise<LanguageServerLogsResult>
}

/** 控制器状态（引用只在变化时替换）。 */
export interface LanguageServiceStripControllerState {
  readonly open: boolean
  /** 当前弹层对应的语言服务 providerId；没有打开时 undefined。 */
  readonly openProviderId: string | undefined
  readonly position: LanguageServicePopoverPosition | undefined
  readonly busyKey: string | undefined
  readonly actionErrors: Readonly<Record<string, string>>
  readonly logs: Readonly<Record<string, ServerLogsViewState>>
}

const INITIAL_STATE: LanguageServiceStripControllerState = Object.freeze({
  open: false,
  openProviderId: undefined,
  position: undefined,
  busyKey: undefined,
  actionErrors: Object.freeze({}),
  logs: Object.freeze({}),
})

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * server 状态键：与 `languageServerKeyOf` 同口径（`providerId::root`）。
 */
export function languageStripServerKeyOf(providerId: string, root: string | undefined): string {
  return `${providerId}::${root ?? ''}`
}

/** 语言服务状态条交互控制器。 */
export class LanguageServiceStripController {
  private stateValue: LanguageServiceStripControllerState = INITIAL_STATE
  private readonly listeners = new Set<() => void>()
  private disposed = false

  constructor(
    private readonly store: LanguageStatusRefresher,
    private readonly deps: LanguageServiceStripControllerDeps,
  ) {}

  /** 订阅控制器状态变化。 */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 当前状态（`useSyncExternalStore` 用）。 */
  getSnapshot = (): LanguageServiceStripControllerState => this.stateValue

  private setState(next: LanguageServiceStripControllerState): void {
    this.stateValue = next
    for (const listener of [...this.listeners]) listener()
  }

  /** 在给定定位处打开弹层（`providerId` 省略时只保留旧兼容的 open 标记）。 */
  openAt(
    position: LanguageServicePopoverPosition | undefined,
    providerId?: string,
  ): void {
    this.setState({
      ...this.stateValue,
      open: true,
      openProviderId: providerId,
      position,
    })
  }

  /** 打开某个语言服务的弹层（切换服务时直接替换 openProviderId）。 */
  openFor(providerId: string, position: LanguageServicePopoverPosition | undefined): void {
    this.openAt(position, providerId)
  }

  /** 收起弹层并清掉定位。 */
  close(): void {
    if (
      !this.stateValue.open &&
      this.stateValue.openProviderId === undefined &&
      this.stateValue.position === undefined
    ) {
      return
    }
    this.setState({
      ...this.stateValue,
      open: false,
      openProviderId: undefined,
      position: undefined,
    })
  }

  /** 清空本地 UI 状态（测试 / 卸载时用）。 */
  dispose(): void {
    this.disposed = true
    this.listeners.clear()
    this.stateValue = INITIAL_STATE
  }

  /**
   * 启动 / 重启 / 停止一个逻辑语言服务（同行的全部 provider 一起操作）。
   * 忙碌时忽略重复提交；失败按逻辑服务行隔离。
   *
   * @param target - 逻辑服务行操作目标；兼容旧调用可传 providerId 字符串。
   * @param action - `start` / `restart` / `stop` / 项目级启停。
   * @param root - 兼容旧字符串调用时的可选工作区根。
   */
  async runAction(
    target: LanguageServiceActionTarget | string,
    action: LanguageServerActionKind,
    root?: string,
  ): Promise<void> {
    if (this.disposed || this.stateValue.busyKey !== undefined) return
    const normalized: LanguageServiceActionTarget =
      typeof target === 'string'
        ? {
            providerId: target,
            providerIds: [target],
            ...(root === undefined ? {} : { root }),
          }
        : target
    const providerIds =
      normalized.providerIds.length > 0 ? normalized.providerIds : [normalized.providerId]
    const serverKey = languageStripServerKeyOf(normalized.providerId, normalized.root)
    const actionErrors: Record<string, string> = {}
    for (const [key, value] of Object.entries(this.stateValue.actionErrors)) {
      if (key !== serverKey) actionErrors[key] = value
    }
    this.setState({ ...this.stateValue, busyKey: serverKey, actionErrors })
    const outcomes = await Promise.all(
      providerIds.map(async (providerId) => {
        let result: LanguageServerActionResult
        try {
          result = await this.deps.action({
            action,
            providerId,
            ...(normalized.root === undefined ? {} : { root: normalized.root }),
          })
        } catch (error) {
          result = { ok: false, message: messageOf(error) }
        }
        return { providerId, result }
      }),
    )
    if (this.disposed) return
    const failures: string[] = []
    for (const outcome of outcomes) {
      if (!outcome.result.ok) {
        failures.push(
          providerIds.length > 1
            ? `${outcome.providerId}: ${outcome.result.message}`
            : outcome.result.message,
        )
      }
    }
    try {
      await this.store.refresh()
    } catch {
      // 自定义 store 刷新失败不应把已提交的动作伪装成失败；轮询会继续补状态。
    }
    if (this.disposed) return
    if (failures.length === 0) {
      this.setState({
        ...this.stateValue,
        busyKey: this.stateValue.busyKey === serverKey ? undefined : this.stateValue.busyKey,
      })
      return
    }
    this.setState({
      ...this.stateValue,
      busyKey: this.stateValue.busyKey === serverKey ? undefined : this.stateValue.busyKey,
      actionErrors: { ...this.stateValue.actionErrors, [serverKey]: failures.join('; ') },
    })
  }

  /**
   * 展开 / 收起某个语言服务的日志并加载。失败 / 空行都归一成可读状态。
   *
   * @param target - 逻辑服务行操作目标；兼容旧调用可传 providerId 字符串。
   * @param root - 兼容旧字符串调用时的可选工作区根。
   */
  async toggleLogs(target: LanguageServiceActionTarget | string, root?: string): Promise<void> {
    if (this.disposed) return
    const normalized: LanguageServiceActionTarget =
      typeof target === 'string'
        ? {
            providerId: target,
            providerIds: [target],
            ...(root === undefined ? {} : { root }),
          }
        : target
    const providerIds =
      normalized.providerIds.length > 0 ? normalized.providerIds : [normalized.providerId]
    const serverKey = languageStripServerKeyOf(normalized.providerId, normalized.root)
    const current = this.stateValue.logs[serverKey]
    if (current?.open === true) {
      this.setState({
        ...this.stateValue,
        logs: { ...this.stateValue.logs, [serverKey]: { ...current, open: false, loading: false } },
      })
      return
    }
    const loadingState: ServerLogsViewState = {
      ...(current ?? { loading: false }),
      open: true,
      loading: true,
      error: undefined,
    }
    this.setState({
      ...this.stateValue,
      logs: { ...this.stateValue.logs, [serverKey]: loadingState },
    })
    const outcomes = await Promise.all(
      providerIds.map(async (providerId) => {
        let result: LanguageServerLogsResult
        try {
          result = await this.deps.logger({
            providerId,
            ...(normalized.root === undefined ? {} : { root: normalized.root }),
          })
        } catch (error) {
          result = {
            ok: false,
            providerId,
            ...(normalized.root === undefined ? {} : { root: normalized.root }),
            lines: [],
            message: messageOf(error),
          }
        }
        return { providerId, result }
      }),
    )
    if (this.disposed) return
    const latest = this.stateValue.logs[serverKey]
    const stillOpen = latest?.open === true
    const lines: string[] = []
    const errors: string[] = []
    for (const outcome of outcomes) {
      if (outcome.result.ok) {
        if (providerIds.length === 1) {
          lines.push(...outcome.result.lines)
        } else if (outcome.result.lines.length > 0) {
          lines.push(`[${outcome.providerId}]`, ...outcome.result.lines)
        }
      } else {
        errors.push(
          providerIds.length > 1
            ? `${outcome.providerId}: ${outcome.result.message}`
            : outcome.result.message,
        )
      }
    }
    if (errors.length === 0) {
      this.setState({
        ...this.stateValue,
        logs: {
          ...this.stateValue.logs,
          [serverKey]: { open: stillOpen, loading: false, lines },
        },
      })
      return
    }
    this.setState({
      ...this.stateValue,
      logs: {
        ...this.stateValue.logs,
        [serverKey]: {
          open: stillOpen,
          loading: false,
          lines: lines.length > 0 ? lines : latest?.lines,
          error: errors.join('; '),
        },
      },
    })
  }
}
