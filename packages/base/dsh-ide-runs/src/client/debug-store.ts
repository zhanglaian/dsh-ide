/**
 * 调试状态的前端单例。
 *
 * 三个消费者共享它：
 * - 底部「调试」面板；
 * - 文件编辑器的断点 gutter / 当前行 / hover；
 * - 调试控制台。
 *
 * 所有状态都来自宿主 `debugEvents` 流（整帧替换）；这里只做订阅、缓存与
 * 轻量的编排。跨 bundle 的编辑器拿不到这个模块，所以对外还 provide 一份
 * `DebugEditorApi`（见 `debug-editor-api.ts`）。
 */
import { useSyncExternalStore } from 'react'
import type {
  DebugBreakpoint,
  DebugBreakpointOptions,
  DebugEvaluation,
  DebugState,
  DebugVariable,
} from '../contract.js'
import { runsClient } from './remote.js'
import { openDebugPane } from './debug-action.js'
import { syncDebugWatches } from './debug-watch.js'

/** 空状态（必须引用稳定：`useSyncExternalStore` 每帧都拿它）。 */
const EMPTY_DEBUG_STATE: DebugState = {
  phase: 'detached',
  breakpoints: [],
  frames: [],
  variables: [],
  threads: [],
  frameIndex: 0,
}

/** 空状态。 */
export function emptyDebugState(): DebugState {
  return EMPTY_DEBUG_STATE
}

const states = new Map<string, DebugState>()
const listeners = new Map<string, Set<() => void>>()
/** 一条事件流的句柄（带代号，避免旧流的 `finally` 删掉新流的登记）。 */
interface StreamHandle {
  dispose: () => void
}

const streams = new Map<string, StreamHandle>()

/** 上一次通知过的暂停位置（去重：同一位置的重复帧不再打扰订阅者）。 */
const pausedKeys = new Map<string, string>()

/**
 * "调试器停下来了"的订阅者。
 *
 * 文件编辑器（另一个 bundle）用它把**停在哪儿**变成"打开那个文件、滚到那一行"。
 * 只在暂停位置**变化**时通知：流里同一帧可能被重复推送（选线程 / 刷新变量），
 * 每次都通知会把用户正在看的页签反复抢回来。
 */
const pauseListeners = new Set<(sessionId: string, pause: NonNullable<DebugState['pause']>) => void>()

/**
 * 订阅"调试器停下来了"。
 * @param listener - 回调（会话 id + 暂停位置；`path` 一定存在）。
 * @returns 退订。
 */
export function onDebugPause(
  listener: (sessionId: string, pause: NonNullable<DebugState['pause']>) => void,
): () => void {
  pauseListeners.add(listener)
  return () => {
    pauseListeners.delete(listener)
  }
}

/** 当前快照（引用稳定）。 */
export function debugStateOf(sessionId: string): DebugState {
  return states.get(sessionId) ?? emptyDebugState()
}

/** 订阅某会话的状态。 */
export function subscribeDebug(sessionId: string, listener: () => void): () => void {
  let set = listeners.get(sessionId)
  if (set === undefined) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

/** 覆盖状态并通知。 */
function setState(sessionId: string, state: DebugState): void {
  states.set(sessionId, state)
  // Watch 跟着最新快照自动刷新：暂停时按当前活动帧求值，非暂停标为未暂停。
  // 放在广播之前，保证同一帧里的监听者已经能看到「求值中」状态。
  syncDebugWatches(sessionId, state)
  // 程序停回来了：在飞的命令落地（`跳过`/`继续`/`暂停` 都等这一帧）。
  // 会话结束 / 断开也一样：没有"在等"这回事了，别把一句话挂在那儿。
  // 先清再通知：否则面板会闪一下"正在单步"再变回暂停态。
  if (state.phase !== 'running' && state.phase !== 'attaching') setPendingCommand(sessionId, undefined)
  for (const listener of [...(listeners.get(sessionId) ?? [])]) listener()

  const pause = state.phase === 'paused' ? state.pause : undefined
  if (pause?.path === undefined) {
    pausedKeys.delete(sessionId)
    return
  }
  const key = `${pause.path}:${String(pause.line ?? 0)}`
  if (pausedKeys.get(sessionId) === key) return
  pausedKeys.set(sessionId, key)
  for (const listener of [...pauseListeners]) listener(sessionId, pause)
}

/**
 * 这一帧要不要把**调试会话所在的窗口**带到前台（纯判定）。
 *
 * 只在**进入**暂停（running / attaching / detached → paused）时抢焦点：
 * 选栈帧、选线程、刷新变量都会让宿主再推一帧 `paused`，那些是用户已经在调试
 * 窗里的动作；再 `openPane` 一次会把用户从正在看的窗口（服务窗 / 编辑器）
 * 拽回来，表现就是“点一下变量/栈帧，底部自己跳到服务窗”。
 *
 * @param previous - 收到这一帧之前的状态（第一次收到时为 undefined）。
 * @param next - 新状态。
 * @returns 需要打开窗口时为 true。
 */
export function opensDebugPaneOn(previous: DebugState | undefined, next: DebugState): boolean {
  return next.phase === 'paused' && previous?.phase !== 'paused'
}

/**
 * 订阅宿主调试事件流（只开一次）。
 *
 * @param sessionId - 会话 id。
 * @param restart - `true` 时先丢掉旧流再开。
 *
 * ★ `attachDebug` 必须用 `restart: true`：旧流挂在**上一台 JVM** 的
 *   `DebugSession` 上（宿主推完 `exited` 才结束它，而客户端这边的 `for await`
 *   收尾是异步的）。不重启的话，第二次「调试」只更新了一帧 running，之后新
 *   JVM 停在断点这件事客户端永远收不到 —— 表现就是"又启动了一次，但这次
 *   不停在断点"。
 */
export function startDebugStream(sessionId: string, restart = false): void {
  if (restart) {
    const existing = streams.get(sessionId)
    if (existing !== undefined) {
      streams.delete(sessionId)
      existing.dispose()
    }
  }
  if (streams.has(sessionId)) return
  const face = runsClient()
  if (face === undefined) return
  const handle = face.runs.debugEvents(sessionId)
  const entry: StreamHandle = {
    dispose: () => {
      if (streams.get(sessionId) === entry) streams.delete(sessionId)
      handle.dispose()
    },
  }
  streams.set(sessionId, entry)
  void (async () => {
    try {
      for await (const state of handle) {
        const previous = states.get(sessionId)
        setState(sessionId, state)
        if (opensDebugPaneOn(previous, state)) openDebugPane(sessionId)
      }
    } catch {
      // 流断了保留最后一帧
    } finally {
      // ★ 只删**自己**那一条：重启时新流已经登记进来了，旧流的 finally
      //   不能把新流的登记抹掉（否则下一次 attach 又会以为"已经有流了"）。
      if (streams.get(sessionId) === entry) streams.delete(sessionId)
    }
  })()
}

/** 解包 RemoteResult。 */
async function valueOf<T>(promise: Promise<{ ok: boolean; value?: T; error?: { code: string; message: string } }>): Promise<T> {
  const result = await promise
  if (!result.ok || result.value === undefined) {
    throw new Error(result.error === undefined ? 'remote call failed' : `${result.error.code}: ${result.error.message}`)
  }
  return result.value
}

/** 连接调试器。 */
export async function attachDebug(sessionId: string): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  const state = await valueOf(face.runs.debugAttach(sessionId))
  setState(sessionId, state)
  // ★ 旧流可能还挂在**上一台 JVM** 上：必须重启，否则新 JVM 的暂停事件收不到。
  startDebugStream(sessionId, true)
  return state
}

/**
 * 从宿主**重新读一次**调试状态（不连接、不启动调试器）。
 *
 * 断点注册表住在宿主上（`RunsService`），但客户端这一份是内存态：刷新页面、
 * 重开编辑器之后就是空的 —— 用户看到的是"我刚打的断点自己没了"。所以编辑器
 * 挂载、调试面板打开时都要来这里对齐一次。`debugState` 在没有调试会话时也会
 * 把已记录的断点带回来。
 *
 * @param sessionId - 会话 id。
 * @returns 最新状态。
 */
export async function refreshDebugState(sessionId: string): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) return debugStateOf(sessionId)
  const state = await valueOf(face.runs.debugState(sessionId))
  setState(sessionId, state)
  // 已经连着（刷新页面时宿主那边的调试会话还在）就把事件流接回来，
  // 否则这次暂停之后的"继续 / 单步 / 再次命中断点"客户端都收不到。
  // 用 restart：旧流可能还挂在上一台 JVM 上（宿主侧那次订阅已结束但客户端还没收尾）。
  if (state.phase === 'running' || state.phase === 'paused' || state.phase === 'attaching') {
    startDebugStream(sessionId, true)
  }
  return state
}

/** 切换断点。 */
export async function toggleDebugBreakpoint(sessionId: string, path: string, line: number): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  const state = await valueOf(face.runs.debugToggleBreakpoint(sessionId, path, line))
  setState(sessionId, state)
  return state
}

/**
 * 修改一条已存在断点的条件 / 日志消息（原地更新，不取消重建）。
 *
 * `options` 里省略的字段保持原值，`null`（或空串）清空；普通断点传两个 `null`
 * 即回到无附加配置。后端拒绝时宿主把 `applied:false` + 原因带回来，界面照常
 * 显示（不抛错，方便面板刷新徽标）。
 */
export async function updateDebugBreakpoint(
  sessionId: string,
  path: string,
  line: number,
  options: DebugBreakpointOptions,
): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  const state = await valueOf(face.runs.debugUpdateBreakpoint(sessionId, path, line, options))
  setState(sessionId, state)
  return state
}

/**
 * 静音 / 取消静音断点（IDEA 的 Mute Breakpoints）。
 *
 * 静音不会删断点：宿主只把 JVM 里的请求撤掉，注册表原样保留。
 * @param sessionId - 会话 id。
 * @param muted - 	rue 静音。
 * @returns 最新状态。
 */
export async function muteDebugBreakpoints(sessionId: string, muted: boolean): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  const state = await valueOf(face.runs.debugMuteBreakpoints(sessionId, muted))
  setState(sessionId, state)
  return state
}

/** 断点是否静音。 */
export function debugMuted(sessionId: string): boolean {
  return debugStateOf(sessionId).muted === true
}

/**
 * 停止 / 重启调试实例时**立刻**撤掉本地的执行态（暂停行高亮、线程 / 栈帧 / 变量），
 * 不等宿主把调试器退出事件推回来。
 *
 * 为什么需要：点「停止」后进程退出可能要等一小段（尤其是被调试的 JVM 正在收尾），
 * 这期间 `debugEvents` 还停在 paused，编辑器就继续画着暂停行 —— 用户看到的是
 * "已经停止了，编辑器里还是停在那行，过一会才消失"。停止动作一发出就先把本地
 * 暂停态收掉；断点与静音状态原样保留（断点是用户资产，不随停止消失）。
 *
 * 如果停止请求最终失败，调用方会用 `refreshDebugState` 从宿主重新对齐，恢复真实
 * 暂停态。宿主随后的 `exited` 事件也会正常覆盖这一帧。
 *
 * @param sessionId - 会话 id。
 */
export function clearDebugSession(sessionId: string): void {
  const current = states.get(sessionId)
  if (current === undefined) return
  const alreadyClear =
    current.phase === 'detached' &&
    current.pause === undefined &&
    current.frames.length === 0 &&
    current.variables.length === 0 &&
    current.threads.length === 0
  if (alreadyClear) return
  const { pause: _pause, message: _message, ...rest } = current
  const next: DebugState = {
    ...rest,
    phase: 'detached',
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
  }
  setState(sessionId, next)
}

/** 清空断点。 */
export async function clearDebugBreakpoints(sessionId: string): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  const state = await valueOf(face.runs.debugClearBreakpoints(sessionId))
  setState(sessionId, state)
  return state
}

/*
 * ★ 继续 / 暂停 / 单步**不把远程返回值写进 store**：返回值是"命令发出那一刻"
 *   的快照，单步甚至在 StepEvent 之前就回了（helper 回 OK 时 JVM 才刚 resume）。
 *   它可能比 `debugEvents` 流里的新暂停位置更旧；写进去就是"步进到第 7 行，
 *   编辑器却退回第 6 行"的覆盖竞态。状态一律以事件流为准。
 */

/** 继续。 */
export async function continueDebug(sessionId: string): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  return await controlCommand(sessionId, 'continue', async () => await valueOf(face.runs.debugContinue(sessionId)))
}

/** 暂停。 */
export async function pauseDebug(sessionId: string): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  return await controlCommand(sessionId, 'pause', async () => await valueOf(face.runs.debugPause(sessionId)))
}

/** 单步。 */
export async function stepDebug(sessionId: string, mode: 'over' | 'into' | 'out'): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  return await controlCommand(sessionId, 'step', async () => await valueOf(face.runs.debugStep(sessionId, mode)))
}

/** 选择栈帧。 */
export async function selectDebugFrame(sessionId: string, index: number): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  const state = await valueOf(face.runs.debugSelectFrame(sessionId, index))
  setState(sessionId, state)
  return state
}

/** 选择线程。 */
export async function selectDebugThread(sessionId: string, threadId: string): Promise<DebugState> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  const state = await valueOf(face.runs.debugSelectThread(sessionId, threadId))
  setState(sessionId, state)
  return state
}

/** 求值。 */
export async function evaluateDebug(sessionId: string, expression: string): Promise<DebugEvaluation> {
  const face = runsClient()
  if (face === undefined) throw new Error('devtools host is not connected')
  return await valueOf(face.runs.debugEvaluate(sessionId, expression))
}

/** 当前断点。 */
export function debugBreakpoints(sessionId: string): readonly DebugBreakpoint[] {
  return debugStateOf(sessionId).breakpoints
}

/**
 * 测试接缝：直接种一帧调试快照并通知订阅者（含 Watch 自动求值）。
 *
 * 与 `live-store.ts` 的 `setLiveRunsForTest` 同一套路，只给 SSR / 客户端测试
 * 用；运行时不会调用。没有真实宿主连接时 Watch 求值会落到可读的「未连接」错误。
 */
export function setDebugStateForTest(sessionId: string, state: DebugState): void {
  setState(sessionId, state)
}

/**
 * 一个调试状态里**有效的**暂停位置。
 *
 * `pause` 字段只在 `phase === 'paused'` 时有意义；`exited` / `detached` 即使
 * 因为旧帧残留带着 pause，也不能再拿去画编辑器的暂停行（否则会话已经结束，
 * 编辑器还停在那一行）。
 *
 * @param state - 调试快照。
 * @returns 暂停位置；不在暂停态时为 undefined。
 */
export function pausedOf(state: DebugState): DebugState['pause'] {
  return state.phase === 'paused' ? state.pause : undefined
}

/** 当前暂停位置。 */
export function debugPaused(sessionId: string): DebugState['pause'] {
  return pausedOf(debugStateOf(sessionId))
}

/** 当前帧的局部变量。 */
export function debugVariables(sessionId: string): readonly DebugVariable[] {
  return debugStateOf(sessionId).variables
}

/** React 绑定。 */
export function useDebugState(sessionId: string): DebugState {
  return useSyncExternalStore(
    (listener) => subscribeDebug(sessionId, listener),
    () => debugStateOf(sessionId),
    () => debugStateOf(sessionId),
  )
}

/** 已经发出、但程序还没停回调试器的命令。 */
export type DebugPendingCommand = 'step' | 'continue' | 'pause'

/**
 * 在飞的命令（每个会话一条）。
 *
 * 为什么需要它：`跳过` 只把 StepRequest 装进 JVM 就回来了（实测几毫秒），真正
 * 什么时候停下来取决于**目标程序**执行那一行要多久 —— 跳过一个
 * `SpringApplication.run(...)` 就是整个启动（真机日志里 10.4s）。这段时间状态是
 * `running`，界面上只有一句"未暂停"，用户看到的就是"点了下一步没反应"。
 *
 * 存的是"命令发出去了"这个事实，不是调试状态：状态仍然只认宿主的 `debugEvents`
 * 流，这里只为**说清楚在等什么**。
 */
const pendingCommands = new Map<string, DebugPendingCommand>()
const pendingListeners = new Map<string, Set<() => void>>()

/** 订阅"在飞的命令"变化。 */
function subscribePending(sessionId: string, listener: () => void): () => void {
  let set = pendingListeners.get(sessionId)
  if (set === undefined) {
    set = new Set()
    pendingListeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

/** 记 / 清一条在飞的命令。 */
function setPendingCommand(sessionId: string, command: DebugPendingCommand | undefined): void {
  if (command === undefined) {
    if (!pendingCommands.delete(sessionId)) return
  } else {
    pendingCommands.set(sessionId, command)
  }
  for (const listener of [...(pendingListeners.get(sessionId) ?? [])]) listener()
}

/**
 * 当前在等什么（`undefined` = 没有在等）。
 * @param sessionId - 会话 id。
 * @returns 在飞的命令。
 */
export function debugPendingCommand(sessionId: string): DebugPendingCommand | undefined {
  return pendingCommands.get(sessionId)
}

/** 订阅「在等程序停下来」这件事（面板文案用）。 */
export function useDebugPendingCommand(sessionId: string): DebugPendingCommand | undefined {
  return useSyncExternalStore(
    (listener) => subscribePending(sessionId, listener),
    () => debugPendingCommand(sessionId),
    () => debugPendingCommand(sessionId),
  )
}

/** 发一条控制命令，并把「在飞」标记挂到下一次「停下来了」的帧上。 */
async function controlCommand<T>(
  sessionId: string,
  command: DebugPendingCommand,
  run: () => Promise<T>,
): Promise<T> {
  setPendingCommand(sessionId, command)
  try {
    return await run()
  } catch (cause) {
    setPendingCommand(sessionId, undefined)
    throw cause
  }
}
