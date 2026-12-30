/**
 * **G1b Follow Agent**：客户端跟随控制器。
 *
 * ## 它做什么
 *
 * 用户在会话标题栏打开「跟随」后，控制器用
 * `ctx.sessions.retain(sessionId, { source: 'ideAgentFollow', connection: true })`
 * 保留当前查看会话的事件连接，订阅 `binding.eventSource` 的 **live append**：
 *
 * 1. `tool/call` / `tool/ptc-dispatch-start`：按 `agent-activity.ts` 的白名单解析
 *    文件工具的参数，把 `callId` / `subCallId` 记进待配对表；
 * 2. `tool/result` / `tool/ptc-dispatch`：按 id 配对，**只有 `isError !== true` 才动作**
 *    （用 `meta.path` / `meta.diffs` 纠正成 canonical 路径）；
 * 3. 去抖后取**最后一个有效活动**，交给打开路由（`open-route.ts`）在 IDE 里打开。
 *
 * ## 为什么只在成功结果上动作（审批前假的 `tool/call`）
 *
 * 宿主在进入 pre-execute / 审批**之前**就把 `tool/call` 写进 Session 日志
 * （G0 spike §1.1），所以被拒绝、被取消、执行失败的调用都会先出现 `tool/call`。
 * 如果一看到 `tool/call` 就切文件，用户会看到 IDE 跳到一份**根本没被读到/写到**的
 * 文件；事后也无法"撤销"那次切换。所以 Follow 的策略是：
 *
 * - 读、写都**等结果**再动作；成功结果才打开 / 重载（写完成时磁盘已是新内容，读到
 *   的即最新版本）；`isError === true` 的结果直接丢弃对应待配对项，绝不切文件。
 *
 * 代价是「读」的跟随要等工具返回（通常几十毫秒），换来的是没有假阳性 —— 这是有意的
 * 取舍，测试钉住了它。
 *
 * ## 只处理 live append，不重放历史
 *
 * 挂上订阅时先记下当前 `revision`，只有之后到来的 `change.kind === 'append'` 才处理；
 * `replace`（历史窗口重建）/ `prepend`（加载更老历史）/ `settle-assistant` 一律忽略。
 * 所以开开关不会把整段历史重新打开一遍。
 *
 * ## 生命周期（切换会话 / 关闭开关 / 卸载 / 连接 reset）
 *
 * 任何一次 `unbind()` 都会：让 `generation` 自增（作废还没 resolve 的 `ready` 与
 * 正在 await 的打开）、取消去抖定时器、清空待配对表，并**退订事件源 + release
 * 引用**。切会话、关闭开关、卸载、连接 reset 都走这条路；旧会话的迟到事件 / 迟到
 * 异步打开一律被 generation 拦截，不会出现"幽灵跟随"。
 *
 * ## 依赖都是结构类型
 *
 * 客户端 bundle 只认平台种子模块（`tsdown.config.ts` 的 `neverBundle`），所以这里
 * **不 import** `@deepseek-ai/dsh-api-session-controller` 的运行时值（只加一条
 * `import type` 做 source 名字声明，编译后擦除）；`sessions` 由 `index.tsx` 的
 * 动态 `inject(['sessions'])` 交进来，缺服务时按钮显示不可用而不是整个插件加载失败。
 *
 * ## 只做显示/打开
 *
 * Follow 不写文件、不改 Agent 调用、不拦截工具；它唯一的动作是把打开请求交给
 * `open-route.ts`（dirty 时只激活已有页签、不重载）。
 */
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import { defaultPreferenceStorage, type PreferenceStorage } from '../prefs.js'
import { t } from '../locale/index.js'
import { fileTargetsFromResultMeta, fileTargetsOfToolCall, type ToolFileTarget } from './agent-activity.js'
import type { OpenFileOutcome, OpenFileRequest } from '../open-route.js'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** IDE「跟随 Agent」自己保留的一份当前会话引用（见 follow.ts）。 */
    ideAgentFollow: unknown
  }
}

/** 持有会话连接时使用的 source 标签（引用计数里可见）。 */
export const FOLLOW_SOURCE = 'ideAgentFollow' as const

/** Follow 开关的本地持久化键（按浏览器保存，不是按会话）。 */
export const FOLLOW_STORAGE_KEY = 'dsh-devtools:files:follow:v1'

/** 去抖时长（ms）：并行工具 / 连续事件只跟最后一个有效活动。 */
export const FOLLOW_DEBOUNCE_MS = 150

/** 待配对调用的上限（只保留最近的，防止长会话无限增长）。 */
const PENDING_MAX = 256

/** 可注入的最小可订阅快照。 */
export interface ObservableLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** 会话事件窗口（只声明控制器读取的字段）。 */
export interface SessionEventWindowLike {
  readonly revision?: number | undefined
  readonly change?:
    | {
        readonly kind: string
        readonly entries?: readonly unknown[] | undefined
      }
    | undefined
}

/** 订阅面：`binding.eventSource`。 */
export type SessionEventSourceLike = ObservableLike<SessionEventWindowLike>

/** `session.projections.faceOf(key)` 的最小形状。 */
export interface SessionProjectionFaceLike {
  getSnapshot(): unknown
}

/** 控制器读取的 Session 面。 */
export interface SessionFaceLike {
  readonly projections?: { faceOf(key: string): SessionProjectionFaceLike } | undefined
  getSnapshot?(): { readonly cwd?: string | undefined } | undefined
  workingDirectory?(): string | undefined
}

/** 控制器读取的 `binding` 面。 */
export interface SessionBindingLike {
  readonly eventSource?: SessionEventSourceLike | undefined
  readonly session?: SessionFaceLike | undefined
}

/** 控制器读取的 `SessionReference` 面（`reference.ready` 异步给 binding）。 */
export interface SessionReferenceLike {
  readonly binding?: SessionBindingLike | undefined
  readonly ready?: Promise<SessionBindingLike> | undefined
  release(): void
}

/** 控制器读取的 `ctx.sessions` 面。 */
export interface SessionsLike {
  retain(
    target: string,
    options: { readonly source: typeof FOLLOW_SOURCE; readonly connection: true },
  ): SessionReferenceLike
}

/** 当前会话的执行目录 / 是否本地主机（跟随前的过滤条件）。 */
export interface FollowPathContext {
  readonly cwd: string | undefined
  readonly local: boolean
}

/** 去抖调度器（测试可注入手动时钟）。 */
export interface FollowScheduler {
  schedule(run: () => void, delayMs: number): () => void
}

/** Follow UI 读到的状态。 */
export interface FollowState {
  readonly enabled: boolean
  /** `ctx.sessions` 是否已经就绪（否则按钮不可用）。 */
  readonly available: boolean
}

/** 控制器对外面。 */
export interface FollowController {
  state(): FollowState
  subscribe(listener: () => void): () => void
  setEnabled(enabled: boolean): void
  toggle(): void
  setActiveSession(sessionId: string | undefined): void
  setSessions(sessions: SessionsLike | undefined): void
  /** 连接 reset 后重新 retain 新 generation（旧引用先释放）。 */
  resetConnection(): void
  /** 卸载：释放订阅与引用、作废进行中的打开。 */
  dispose(): void
}

/** 创建控制器的选项。 */
export interface FollowControllerOptions {
  /** 打开一个文件（通常就是 `openWorkspaceFile` 的绑定）。 */
  readonly open: (request: OpenFileRequest) => Promise<OpenFileOutcome>
  /** 用户可见提示（dirty 未重载时）；没有注入面时静默。 */
  readonly notify?: ((message: string) => void) | undefined
  /** 当前查看会话的可观察量（`sidebarRight.mounted`）；省略时由调用方 `setActiveSession`。 */
  readonly mounted?: ObservableLike<string | undefined> | undefined
  /** 持久化开关；`undefined` = 用默认 localStorage，`null` = 明确禁用存储（测试用）。 */
  readonly storage?: PreferenceStorage | null | undefined
  /** 去抖调度器；省略 = `setTimeout`。 */
  readonly scheduler?: FollowScheduler | undefined
  /** 去抖时长（ms）；省略 = {@link FOLLOW_DEBOUNCE_MS}。 */
  readonly debounceMs?: number | undefined
}

/** 默认去抖：`setTimeout` / `clearTimeout`。 */
const DEFAULT_SCHEDULER: FollowScheduler = {
  schedule(run, delayMs) {
    const handle = setTimeout(run, delayMs)
    return () => {
      clearTimeout(handle)
    }
  },
}

/** 读开关初始值；读不到 / 隐私模式一律默认关。 */
function readEnabled(storage: PreferenceStorage | undefined): boolean {
  if (storage === undefined) return false
  try {
    return storage.getItem(FOLLOW_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

/** 写开关值（失败不影响本次会话内的状态）。 */
function persistEnabled(storage: PreferenceStorage | undefined, enabled: boolean): void {
  if (storage === undefined) return
  try {
    storage.setItem(FOLLOW_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // 隐私模式 / 配额满：忽略。
  }
}

/** 取记录对象（非对象时 undefined）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** 取非空字符串字段。 */
function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * 从 binding 的 session 读当前 Follow 过滤条件。
 *
 * `workingDirectoryHost` 非空 = 会话当前工具调用在**非本地执行主机**上，IDE 打不开
 * 那台机器上的文件 → 不跟随。执行目录优先用 `workingDirectory` projection，回退
 * session snapshot 的 `cwd` / `workingDirectory()`。
 *
 * @param binding - 当前保留的会话 binding（可能还没就绪）。
 * @returns `{ cwd, local }`。
 */
export function readPathContext(binding: SessionBindingLike | undefined): FollowPathContext {
  const session = binding?.session
  let local = true
  try {
    const host = session?.projections?.faceOf('workingDirectoryHost')?.getSnapshot()
    if (host !== null && host !== undefined) local = false
  } catch {
    // projection 读不到时按本地处理（不阻塞本地会话）。
  }
  let cwd: string | undefined
  try {
    const dir = session?.projections?.faceOf('workingDirectory')?.getSnapshot()
    if (typeof dir === 'string' && dir !== '') cwd = dir
  } catch {
    // 忽略：走下面的回退。
  }
  if (cwd === undefined) {
    try {
      const snapshot = session?.getSnapshot?.()
      if (typeof snapshot?.cwd === 'string' && snapshot.cwd !== '') cwd = snapshot.cwd
    } catch {
      // 忽略。
    }
  }
  if (cwd === undefined) {
    try {
      const dir = session?.workingDirectory?.()
      if (typeof dir === 'string' && dir !== '') cwd = dir
    } catch {
      // 忽略。
    }
  }
  return { cwd, local }
}

/** 一个被保留的引用 / 订阅。 */
interface Attachment {
  readonly reference: SessionReferenceLike
  unsubscribe: (() => void) | undefined
  binding: SessionBindingLike | undefined
}

/**
 * 创建 Follow 控制器（每个控制器独立；模块级单例由 `follow/store.ts` 安装）。
 *
 * @param options - 注入依赖与配置。
 * @returns 控制器。
 */
export function createFollowController(options: FollowControllerOptions): FollowController {
  const storage =
    options.storage === undefined
      ? defaultPreferenceStorage()
      : options.storage === null
        ? undefined
        : options.storage
  const scheduler = options.scheduler ?? DEFAULT_SCHEDULER
  const debounceMs = options.debounceMs ?? FOLLOW_DEBOUNCE_MS
  const listeners = new Set<() => void>()

  let disposed = false
  let enabled = readEnabled(storage)
  let sessions: SessionsLike | undefined
  let activeSessionId: string | undefined
  let attachment: Attachment | undefined
  let generation = 0
  let pendingCalls = new Map<string, readonly ToolFileTarget[]>()
  let latest: ToolFileTarget | undefined
  let cancelTimer: (() => void) | undefined
  let flushSeq = 0
  let mountedOff: (() => void) | undefined
  let snapshot: FollowState = { enabled, available: false }

  /** 状态有变化才通知订阅者。 */
  const notifyState = (): void => {
    const next: FollowState = { enabled, available: !disposed && sessions !== undefined }
    if (next.enabled === snapshot.enabled && next.available === snapshot.available) return
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  /** 取消待执行的去抖并作废它。 */
  const cancelFlush = (): void => {
    flushSeq += 1
    latest = undefined
    const cancel = cancelTimer
    cancelTimer = undefined
    try {
      cancel?.()
    } catch {
      // 调度器清理失败不影响后续。
    }
  }

  /** 释放订阅与 retain 引用，作废进行中的异步工作。 */
  const unbind = (): void => {
    generation += 1
    cancelFlush()
    pendingCalls = new Map()
    const current = attachment
    attachment = undefined
    if (current === undefined) return
    const unsubscribe = current.unsubscribe
    current.unsubscribe = undefined
    try {
      unsubscribe?.()
    } catch {
      // 退订失败也要继续 release。
    }
    try {
      current.reference.release()
    } catch {
      // 引用可能已经被释放。
    }
  }

  /** 处理一批追加进来的事件条目（只认 durable `event`，忽略 transient）。 */
  const handleEntries = (entries: readonly unknown[]): void => {
    for (const entry of entries) {
      const record = asRecord(entry)
      if (record?.type !== 'event') continue
      const event = asRecord(record.event)
      if (event === undefined) continue
      handleEvent(event)
    }
  }

  /** 记一个待配对的调用（保留最近的 PENDING_MAX 个）。 */
  const rememberPending = (id: string, targets: readonly ToolFileTarget[]): void => {
    pendingCalls.delete(id)
    pendingCalls.set(id, targets)
    while (pendingCalls.size > PENDING_MAX) {
      const oldest = pendingCalls.keys().next().value
      if (oldest === undefined) break
      pendingCalls.delete(oldest)
    }
  }

  /** 取并删除待配对项。 */
  const takePending = (id: string): readonly ToolFileTarget[] | undefined => {
    const targets = pendingCalls.get(id)
    pendingCalls.delete(id)
    return targets
  }

  /** 安排一次去抖后的跟随（新的覆盖旧的）。 */
  const scheduleFollow = (target: ToolFileTarget): void => {
    latest = target
    const seq = ++flushSeq
    const cancel = cancelTimer
    cancelTimer = undefined
    try {
      cancel?.()
    } catch {
      // 忽略。
    }
    try {
      cancelTimer = scheduler.schedule(() => {
        if (disposed || seq !== flushSeq) return
        cancelTimer = undefined
        const pending = latest
        latest = undefined
        if (pending !== undefined) void flush(pending, seq)
      }, debounceMs)
    } catch {
      cancelTimer = undefined
    }
  }

  /** 真正把最后一个有效活动交给打开路由。 */
  const flush = async (target: ToolFileTarget, seq: number): Promise<void> => {
    if (disposed || !enabled || seq !== flushSeq) return
    const sessionId = activeSessionId
    const current = attachment
    if (sessionId === undefined || current === undefined) return
    const context = readPathContext(current.binding)
    if (!context.local) return
    const gen = generation
    const isActive = (): boolean =>
      !disposed &&
      enabled &&
      seq === flushSeq &&
      gen === generation &&
      activeSessionId === sessionId &&
      attachment === current
    try {
      const outcome = await options.open({
        sessionId,
        path: target.path,
        base: context.cwd,
        ...(target.line === undefined ? {} : { line: target.line }),
        mode: 'single',
        isActive,
      })
      if (!isActive()) return
      if (outcome.ok && outcome.dirty && outcome.target === 'content') {
        options.notify?.(t('follow.dirtyNotice', { path: outcome.relativePath }))
      }
    } catch {
      // 打开失败不能让控制器挂掉；也不弹错误（避免 Agent 的失败调用制造噪音）。
    }
  }

  /** 一条 durable Session 事件。只处理白名单里的文件工具事件。 */
  const handleEvent = (event: Record<string, unknown>): void => {
    const type = event.type
    if (typeof type !== 'string') return
    const data = asRecord(event.data)
    if (data === undefined) return
    switch (type) {
      case 'tool/call': {
        const callId = stringField(data.callId)
        const name = stringField(data.name)
        if (callId === undefined || name === undefined) return
        const targets = fileTargetsOfToolCall(name, data.arguments)
        if (targets.length > 0) rememberPending(callId, targets)
        return
      }
      case 'tool/ptc-dispatch-start': {
        const subCallId = stringField(data.subCallId)
        const name = stringField(data.name)
        if (subCallId === undefined || name === undefined) return
        const targets = fileTargetsOfToolCall(name, data.arguments)
        if (targets.length > 0) rememberPending(subCallId, targets)
        return
      }
      case 'tool/result': {
        const message = asRecord(data.message)
        if (message === undefined) return
        const source = asRecord(message.source)
        const callId = stringField(source?.callId) ?? stringField(message.toolCallId)
        if (callId === undefined) return
        const pending = takePending(callId)
        if (pending === undefined) return
        // ★ 失败 / 被拒绝 / 取消的调用：丢弃，不切文件（见文件头）。
        if (message.isError === true) return
        const targets = fileTargetsFromResultMeta(pending, data.meta)
        const last = targets[targets.length - 1]
        if (last !== undefined) scheduleFollow(last)
        return
      }
      case 'tool/ptc-dispatch': {
        const subCallId = stringField(data.subCallId)
        const pending = subCallId === undefined ? undefined : takePending(subCallId)
        // 子调用失败同样丢弃（含 abort）。
        if (data.isError === true) return
        const name = stringField(data.name)
        const base =
          pending ??
          (name === undefined ? [] : fileTargetsOfToolCall(name, data.arguments))
        if (base.length === 0) return
        const targets = fileTargetsFromResultMeta(base, data.meta)
        const last = targets[targets.length - 1]
        if (last !== undefined) scheduleFollow(last)
        return
      }
      default:
        return
    }
  }

  /** 保留当前会话并挂上 live append 订阅。 */
  const bind = (): void => {
    if (disposed || !enabled || activeSessionId === undefined || sessions === undefined) return
    const sessionId = activeSessionId
    const gen = generation
    let reference: SessionReferenceLike
    try {
      reference = sessions.retain(sessionId, { source: FOLLOW_SOURCE, connection: true })
    } catch {
      return
    }
    const entry: Attachment = { reference, unsubscribe: undefined, binding: undefined }
    attachment = entry
    const finish = (binding: SessionBindingLike | undefined): void => {
      if (disposed || gen !== generation || attachment !== entry) return
      let resolved = binding
      if (resolved === undefined) {
        try {
          resolved = entry.reference.binding
        } catch {
          resolved = undefined
        }
      }
      if (resolved === undefined) return
      entry.binding = resolved
      const source = resolved.eventSource
      if (source === undefined || typeof source.subscribe !== 'function') return
      let revision: number | undefined
      try {
        revision = source.getSnapshot()?.revision
      } catch {
        revision = undefined
      }
      try {
        entry.unsubscribe = source.subscribe(() => {
          if (disposed || gen !== generation || attachment !== entry) return
          let snapshotWindow: SessionEventWindowLike
          try {
            snapshotWindow = source.getSnapshot()
          } catch {
            return
          }
          if (snapshotWindow === null || snapshotWindow === undefined) return
          const nextRevision = snapshotWindow.revision
          if (typeof nextRevision === 'number') {
            if (nextRevision === revision) return
            revision = nextRevision
          }
          const change = snapshotWindow.change
          if (change?.kind !== 'append') return
          if (!Array.isArray(change.entries)) return
          handleEntries(change.entries)
        })
      } catch {
        entry.unsubscribe = undefined
      }
    }
    try {
      const ready = reference.ready
      if (ready !== undefined && typeof ready.then === 'function') {
        ready.then((binding) => finish(binding)).catch(() => undefined)
      } else {
        finish(undefined)
      }
    } catch {
      // 引用已释放 / 不可读：忽略。
    }
  }

  /** 先释放旧绑定，再按需绑定。 */
  const rebind = (): void => {
    unbind()
    bind()
  }

  const setActiveSession = (sessionId: string | undefined): void => {
    if (disposed) return
    const next = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
    if (next === activeSessionId) return
    activeSessionId = next
    rebind()
  }

  const setSessions = (next: SessionsLike | undefined): void => {
    if (disposed) return
    const changed = sessions !== next
    sessions = next
    if (changed) rebind()
    notifyState()
  }

  const setEnabled = (next: boolean): void => {
    if (disposed || enabled === next) return
    enabled = next
    persistEnabled(storage, enabled)
    if (enabled) bind()
    else unbind()
    notifyState()
  }

  const resetConnection = (): void => {
    if (disposed) return
    rebind()
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unbind()
    const off = mountedOff
    mountedOff = undefined
    try {
      off?.()
    } catch {
      // 忽略。
    }
    listeners.clear()
    snapshot = { enabled, available: false }
  }

  // 初始订阅当前会话来源。`mounted` 可能缺失（由调用方 setActiveSession）。
  if (options.mounted !== undefined && !disposed) {
    const mounted = options.mounted
    const sync = (): void => {
      if (disposed) return
      let value: string | undefined
      try {
        value = mounted.getSnapshot()
      } catch {
        value = undefined
      }
      setActiveSession(value)
    }
    sync()
    try {
      mountedOff = mounted.subscribe(sync)
    } catch {
      mountedOff = undefined
    }
  }

  return {
    state: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setEnabled,
    toggle: () => {
      setEnabled(!enabled)
    },
    setActiveSession,
    setSessions,
    resetConnection,
    dispose,
  }
}
