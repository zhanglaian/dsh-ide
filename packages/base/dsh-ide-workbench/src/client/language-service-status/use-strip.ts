/**
 * 底部语言服务状态条的客户端控制器（React hook）。
 *
 * 职责：
 * - 订阅共享的 `LanguageServerStatusStore`（单飞轮询、隐藏标签页跳过）；
 * - 通过无 React 的 `LanguageServiceStripController` 管理弹层 / 操作 / 日志状态；
 * - 处理弹层固定定位、外部点击 / Escape 与互斥关闭；
 * - 把视图所需的受控 props 交给纯视图 `LanguageServiceStatusStripView`。
 *
 * 默认按当前 `sessionId` 共享 store 与轮询器：会话切换时切换到该会话的状态仓库，
 * 避免把别的工作区的服务混进当前状态条；测试可直接测 store / controller / 纯视图，
 * 或注入自定义 loader。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import {
  loadLanguageServerLogs,
  runLanguageServerAction,
  type LanguageServerActionKind,
  type LanguageServerActionRequest,
  type LanguageServerActionResult,
  type LanguageServerLogsRequest,
  type LanguageServerLogsResult,
} from '../language-center.js'
import {
  buildLanguageServiceEntries,
  type LanguageServiceActionTarget,
} from './model.js'
import {
  LanguageServiceStripController,
  type LanguageServiceStripControllerDeps,
} from './controller.js'
import {
  createLanguageServerStatusStore,
  LANGUAGE_SERVER_STATUS_POLL_MS,
  startLanguageServerStatusPolling,
  type LanguageServerStatusStore,
  type LanguageServerStatusStoreDeps,
} from './store.js'
import {
  languageServicesPopoverPositionOf,
  type LanguageServicePopoverPosition,
  type LanguageServiceStatusStripViewProps,
} from './view.js'

/** 可注入的请求实现（测试 / 独立挂载用；默认走真实 v2 helper）。 */
export interface LanguageServiceStripDeps extends LanguageServerStatusStoreDeps {
  readonly action?:
    | ((request: LanguageServerActionRequest) => Promise<LanguageServerActionResult>)
    | undefined
  readonly logger?:
    | ((request: LanguageServerLogsRequest) => Promise<LanguageServerLogsResult>)
    | undefined
  readonly pollMs?: number | undefined
}

/** hook 选项。 */
export interface UseLanguageServiceStripOptions {
  /** 任务中心弹层是否打开（打开时本弹层收起，互斥）。 */
  readonly taskCenterOpen: boolean
  /** 当前工作台会话；给出时状态条只展示该会话工作区的语言服务。 */
  readonly sessionId?: string | undefined
  /** 用户打开本弹层时通知外层收起任务中心。 */
  readonly onOpenPopover?: (() => void) | undefined
  /** 注入依赖（省略 = 共享默认 store + 真实 HTTP helper）。 */
  readonly deps?: LanguageServiceStripDeps | undefined
}

interface SharedStoreEntry {
  readonly store: LanguageServerStatusStore
  pollingStop?: (() => void) | undefined
  users: number
}

const sharedStoreEntries = new Map<string, SharedStoreEntry>()

function sharedStoreEntryOf(sessionId: string | undefined): SharedStoreEntry {
  const key = sessionId ?? '\u0000global'
  let entry = sharedStoreEntries.get(key)
  if (entry === undefined) {
    entry = { store: createLanguageServerStatusStore(sessionId === undefined ? {} : { sessionId }), users: 0 }
    sharedStoreEntries.set(key, entry)
  }
  return entry
}

function retainSharedPolling(entry: SharedStoreEntry, intervalMs: number): () => void {
  if (entry.pollingStop === undefined) {
    entry.pollingStop = startLanguageServerStatusPolling(entry.store, { intervalMs })
  }
  entry.users += 1
  let released = false
  return () => {
    if (released) return
    released = true
    entry.users -= 1
    if (entry.users <= 0) {
      entry.pollingStop?.()
      entry.pollingStop = undefined
      entry.users = 0
    }
  }
}

/** 计算触发图标相对视口的弹层位置（无 DOM 时返回 undefined）。 */
function popoverPositionFor(
  anchor: HTMLButtonElement | null | undefined,
): LanguageServicePopoverPosition | undefined {
  if (anchor === null || anchor === undefined || typeof window === 'undefined') return undefined
  return languageServicesPopoverPositionOf(anchor.getBoundingClientRect(), {
    width: window.innerWidth,
    height: window.innerHeight,
  })
}

/**
 * 状态条控制器 hook：返回可直接展开到 `LanguageServiceStatusStripView` 的 props。
 *
 * @param options - 任务中心状态 / 打开回调 / 可注入依赖。
 * @returns 视图 props。
 */
export function useLanguageServiceStrip(
  options: UseLanguageServiceStripOptions,
): LanguageServiceStatusStripViewProps {
  const deps = options.deps
  const injectedStoreRef = useRef<LanguageServerStatusStore | undefined>(undefined)
  if (deps !== undefined && injectedStoreRef.current === undefined) {
    injectedStoreRef.current = createLanguageServerStatusStore({
      ...(deps.serverLoader === undefined ? {} : { serverLoader: deps.serverLoader }),
      ...(deps.providerLoader === undefined ? {} : { providerLoader: deps.providerLoader }),
    })
  }
  const sharedEntry = deps === undefined ? sharedStoreEntryOf(options.sessionId) : undefined
  const store = sharedEntry === undefined ? injectedStoreRef.current! : sharedEntry.store
  const controllerDepsRef = useRef<LanguageServiceStripControllerDeps | undefined>(undefined)
  if (controllerDepsRef.current === undefined) {
    const action = deps?.action ?? ((request: LanguageServerActionRequest) => runLanguageServerAction(request))
    const logger = deps?.logger ?? ((request: LanguageServerLogsRequest) => loadLanguageServerLogs(request))
    controllerDepsRef.current = { action, logger }
  }
  const controller = useMemo(
    () => new LanguageServiceStripController(store, controllerDepsRef.current!),
    [store],
  )
  const pollMs = deps?.pollMs ?? LANGUAGE_SERVER_STATUS_POLL_MS
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const controllerState = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )

  const stripRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const anchorRef = useRef<HTMLButtonElement | null>(null)

  const entries = buildLanguageServiceEntries(snapshot.servers, {
    providerNames: snapshot.providerNames,
    providerLanguages: snapshot.providerLanguages,
    languageNames: snapshot.languageNames,
    projectDisableAvailable: snapshot.projectDisableAvailable,
  })

  // 轮询生命周期：默认共享 store / 共享轮询；注入 deps 时独立仓库 + 独立轮询。
  useEffect(() => {
    if (deps !== undefined) {
      return startLanguageServerStatusPolling(store, { intervalMs: pollMs })
    }
    return sharedEntry === undefined ? undefined : retainSharedPolling(sharedEntry, pollMs)
  }, [store, deps, pollMs, sharedEntry])

  // 任务中心打开时互斥收起本弹层。
  useEffect(() => {
    if (options.taskCenterOpen) {
      controller.close()
      anchorRef.current = null
    }
  }, [controller, options.taskCenterOpen])

  // 当前打开的服务不再有 server 时收起，避免弹层悬在已卸载的图标上。
  useEffect(() => {
    const openProviderId = controllerState.openProviderId
    if (
      openProviderId !== undefined &&
      !entries.some((entry) => entry.providerId === openProviderId)
    ) {
      controller.close()
      anchorRef.current = null
    }
  }, [controller, controllerState.openProviderId, entries])

  const reposition = useCallback((): void => {
    const state = controller.getSnapshot()
    if (!state.open || state.openProviderId === undefined) return
    controller.openFor(state.openProviderId, popoverPositionFor(anchorRef.current))
  }, [controller])

  // 打开后：外部点击 / Escape 关闭，窗口尺寸或滚动时重算位置；焦点移入弹层。
  useEffect(() => {
    if (!controllerState.open) return undefined
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      // 弹层在浏览器里 portal 到 body（不在 strip 子树里）：两条都算内部点击，
      // 否则点弹层里的重启 / 日志按钮会被当成「点外面」立刻关掉。
      if (
        target instanceof Node &&
        (stripRef.current?.contains(target) === true ||
          popoverRef.current?.contains(target) === true)
      ) {
        return
      }
      controller.close()
      anchorRef.current = null
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      controller.close()
      anchorRef.current?.focus()
      anchorRef.current = null
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    popoverRef.current?.focus()
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [controller, controllerState.open, reposition])

  const handleToggle = useCallback(
    (providerId: string, anchor: HTMLButtonElement): void => {
      const state = controller.getSnapshot()
      if (state.open && state.openProviderId === providerId) {
        controller.close()
        anchorRef.current = null
        return
      }
      anchorRef.current = anchor
      controller.openFor(providerId, popoverPositionFor(anchor))
      options.onOpenPopover?.()
    },
    [controller, options],
  )

  const handleAction = useCallback(
    (target: LanguageServiceActionTarget, action: LanguageServerActionKind): void => {
      void controller.runAction(target, action)
    },
    [controller],
  )

  const handleToggleLogs = useCallback(
    (target: LanguageServiceActionTarget): void => {
      void controller.toggleLogs(target)
    },
    [controller],
  )

  return {
    entries,
    ...(controllerState.openProviderId === undefined
      ? {}
      : { openProviderId: controllerState.openProviderId }),
    ...(controllerState.position === undefined ? {} : { position: controllerState.position }),
    taskCenterOpen: options.taskCenterOpen,
    stale: snapshot.stale,
    ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
    ...(controllerState.busyKey === undefined ? {} : { busyKey: controllerState.busyKey }),
    actionErrors: controllerState.actionErrors,
    logs: controllerState.logs,
    stripRef,
    popoverRef,
    // 浏览器入口开启 portal；纯视图在没有 document 的 SSR 里自动回退内联。
    portalPopover: true,
    onToggle: handleToggle,
    onAction: handleAction,
    onToggleLogs: handleToggleLogs,
  }
}
