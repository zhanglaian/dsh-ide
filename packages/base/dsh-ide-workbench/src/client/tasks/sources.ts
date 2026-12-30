/**
 * 把**运行实例 / Maven 下载**翻译成任务中心里的记录。
 *
 * | 来源 | 数据 | 进度 | 可交互 |
 * |---|---|---|---|
 * | 运行 / 构建 | `remote.runs.list(sessionId)` | 排队、启动、停止（无百分比） | 停止、打开对应窗口 |
 * | 下载 Maven | 项目配置的 `toolchain-download` 状态机 | 无百分比 | 取消 |
 *
 * W7 起语言服务的设置 / 状态 / 生命周期全部由其 v2 提供者设置与平台目录接管；
 * 这里不再轮询 `languageServiceStatus`，也不再向 v1 状态仓库发布任何快照。
 *
 * ## 为什么是轮询而不是新端点
 *
 * 运行实例已经有事实源（`remote.runs.list`）；任务中心是观察者，不该为了展示
 * 状态再发明一套事件流。轮询只在状态条挂载时跑、页面隐藏时跳过、同一时刻最多
 * 一个请求在飞 —— 成本就是一次本地 gateway 调用 / 2s。
 *
 * ## 为什么这里直接 import 工作台自己的模块
 *
 * 这些源都在同一个 bundle 里（`panes.tsx` / `project-config/toolchain-download.ts`），
 * 不是跨 bundle 依赖。跨 bundle 的兄弟插件将来要报送任务时，走 store 的
 * `beginTask` 即可，不需要 import 本文件。
 */
import { t } from '../locale/index.js'
import { workbenchService } from '../panes.js'
import {
  cancelToolchainDownload,
  mavenDownloadSessionKey,
  subscribeToolchainDownloads,
  toolchainDownloadSnapshot,
  type ToolchainDownloadState,
} from '../project-config/toolchain-download.js'
import { currentSession, subscribe } from '../session.js'
import { beginTask, clearRunningTasks, clearSessionTasks, finishTask, updateTask } from './store.js'
import type { TaskAction } from './model.js'

// ────────────────────────────── 远端结构子集 ──────────────────────────────

/** 远端成功/失败（平台 `RemoteResult` 的结构子集）。 */
type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message: string } }

/** `runs.list` 里任务中心用得到的字段。 */
interface RunLike {
  readonly id: string
  readonly label: string
  readonly status: 'queued' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed'
  readonly mode?: 'run' | 'debug'
  readonly origin?: { readonly source?: string }
  readonly queuePosition?: number
  readonly waitingFor?: readonly string[]
  readonly exitCode?: number | null
  readonly signal?: string | null
  readonly failure?: string
}

/**
 * `remote.runs` 里本模块调用的方法（仅非语言域）。
 *
 * 全部可选：旧宿主没有某个端点时，对应来源静默降级，其余来源照常工作。
 */
export interface TaskRunsFace {
  list?(sessionId: string): Promise<RemoteResultLike<readonly RunLike[]>>
  stop?(sessionId: string, runId: string): Promise<RemoteResultLike<unknown>>
}

// ────────────────────────────── 运行期状态 ──────────────────────────────

/** 轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 2000

/** 当前调用面（`apply()` 在 `remote.runs` 就绪后装上）。 */
let face: TaskRunsFace | undefined

/** 状态条挂载了几份（React 严格模式下 effect 会跑两次，所以必须计数）。 */
let consumers = 0

/** 轮询计时器。 */
let timer: ReturnType<typeof setInterval> | undefined

/** 会话订阅的退订函数。 */
let unsubscribeSession: (() => void) | undefined

/** Maven 下载订阅的退订函数。 */
let unsubscribeMaven: (() => void) | undefined

/** 当前跟踪的会话。 */
let session: string | undefined

/** 旧一轮的结果代次（切会话 / 卸载时自增，迟到的响应直接丢弃）。 */
let generation = 0

/** 是否已有一次轮询在飞。 */
let inFlight = false

/** 当前会话里正在跟踪的运行实例（run id）。 */
const trackedRuns = new Set<string>()

/** 用户点了「停止」但运行实例还没收敛的 run（避免把停止造成的非零退出记成失败）。 */
const stoppingRuns = new Set<string>()

/** 每个会话键上一次看到的 Maven 下载阶段。 */
const mavenPhases = new Map<string, ToolchainDownloadState['phase']>()

// ────────────────────────────── 文案 / id ──────────────────────────────

/** 运行任务 id（会话隔离）。 */
function runTaskId(sessionId: string, runId: string): string {
  return `run:${sessionId}:${runId}`
}

/** Maven 下载任务 id（会话隔离）。 */
function mavenTaskId(sessionId: string): string {
  return `toolchain:${sessionId}`
}

// ────────────────────────────── 安装 / 卸载 ──────────────────────────────

/**
 * 装上 `remote.runs` 调用面。
 *
 * 调用面晚到（平台插件同批加载）时，如果状态条已经挂载，这里补一次轮询，
 * 不用等下一个 2s 周期。
 *
 * @param next - 调用面；`undefined` = 卸载。
 */
export function installTaskRunsFace(next: TaskRunsFace | undefined): void {
  face = next
  if (next === undefined) return
  if (consumers > 0) {
    void poll()
  }
}

/**
 * 状态条挂载时调用（引用计数）。
 *
 * @returns 卸载函数。
 */
export function retainTaskHub(): () => void {
  consumers += 1
  if (consumers === 1) start()
  let released = false
  return () => {
    if (released) return
    released = true
    consumers -= 1
    if (consumers === 0) stop()
  }
}

/** 启动轮询 + 订阅会话 / Maven。 */
function start(): void {
  if (timer !== undefined) return
  session = currentSession()
  generation += 1
  if (session !== undefined) {
    // 状态条关掉再打开时，上一轮的「进行中」可能已经是幽灵；收掉，已完成的保留。
    clearRunningTasks(session)
    seedMaven(session)
    void poll()
  }
  unsubscribeSession = subscribe(onSessionChanged)
  unsubscribeMaven = subscribeToolchainDownloads(onMavenDownloadChanged)
  timer = setInterval(() => {
    // 后台标签页不轮询：这里不是通知系统，用户看不见时没必要跑。
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    void poll()
  }, POLL_INTERVAL_MS)
}

/** 停止轮询并退订。 */
function stop(): void {
  if (timer !== undefined) clearInterval(timer)
  timer = undefined
  unsubscribeSession?.()
  unsubscribeSession = undefined
  unsubscribeMaven?.()
  unsubscribeMaven = undefined
  generation += 1
  inFlight = false
  trackedRuns.clear()
  stoppingRuns.clear()
  session = undefined
}

/** 会话切换：旧会话的记录与跟踪全清，免得状态条显示上一个工作区的任务。 */
function onSessionChanged(): void {
  const next = currentSession()
  if (next === session) return
  if (session !== undefined) clearSessionTasks(session)
  trackedRuns.clear()
  stoppingRuns.clear()
  session = next
  generation += 1
  if (next !== undefined) {
    seedMaven(next)
    void poll()
  }
}

// ────────────────────────────── 轮询 ──────────────────────────────

/** 一次轮询：只取运行实例；会话变了就丢弃结果。 */
async function poll(): Promise<void> {
  const currentFace = face
  const sessionId = session
  if (currentFace === undefined || sessionId === undefined || inFlight) return
  inFlight = true
  const pollGeneration = generation
  try {
    if (currentFace.list === undefined) return
    const runs = await currentFace.list(sessionId).catch(() => undefined)
    if (pollGeneration !== generation || sessionId !== session) return
    if (runs !== undefined && runs.ok) applyRuns(sessionId, runs.value)
  } finally {
    inFlight = false
  }
}

/**
 * 运行实例 → 任务。
 *
 * 只跟踪「排队 / 启动 / 停止」和 Maven 来源的「运行中」。普通应用进入 running
 * 后是一次成功启动，任务收尾并给「打开」；否则持续运行的服务会永远占着状态条。
 */
function applyRuns(sessionId: string, runs: readonly RunLike[]): void {
  const present = new Set<string>()
  for (const run of runs) {
    const build = run.origin?.source === 'maven'
    const active = run.status === 'queued' || run.status === 'starting' || run.status === 'stopping'
    const keepRunningBuild = run.status === 'running' && build
    if (active || keepRunningBuild) {
      present.add(run.id)
      trackedRuns.add(run.id)
      const stopping = run.status === 'stopping' || stoppingRuns.has(run.id)
      const taskId = runTaskId(sessionId, run.id)
      beginTask({
        id: taskId,
        sessionId,
        source: 'run',
        title: run.label,
        detail: stopping ? t('tasks.run.stopping') : runDetail(run, build),
        ...(run.failure === undefined ? {} : { hint: run.failure }),
        actions:
          stopping || face?.stop === undefined
            ? []
            : [
                {
                  id: 'stop',
                  label: t('tasks.stop'),
                  kind: 'stop',
                  run: () => {
                    stoppingRuns.add(run.id)
                    updateTask(taskId, { detail: t('tasks.run.stopping'), actions: [] })
                    void face
                      ?.stop?.(sessionId, run.id)
                      ?.then((result) => {
                        if (result.ok) return
                        stoppingRuns.delete(run.id)
                        updateTask(taskId, { detail: t('tasks.stopFailed') })
                      })
                      .catch(() => {
                        stoppingRuns.delete(run.id)
                        updateTask(taskId, { detail: t('tasks.stopFailed') })
                      })
                  },
                },
              ],
      })
      continue
    }
    if (!trackedRuns.delete(run.id)) continue
    const taskId = runTaskId(sessionId, run.id)
    const userStopped = stoppingRuns.delete(run.id)
    if (run.status === 'running') {
      finishTask(taskId, {
        state: userStopped ? 'cancelled' : 'succeeded',
        detail: userStopped ? t('tasks.run.cancelled') : t('tasks.run.started'),
        progress: { percent: 100 },
        actions: [openRunAction(sessionId, run)],
      })
      continue
    }
    if (run.status === 'stopped') {
      const cancelled = userStopped || (run.signal !== undefined && run.signal !== null)
      finishTask(taskId, {
        state: cancelled ? 'cancelled' : run.exitCode === 0 ? 'succeeded' : 'failed',
        detail: cancelled
          ? t('tasks.run.cancelled')
          : run.exitCode === 0
            ? t('tasks.run.finished')
            : t('tasks.run.failed'),
        ...(run.failure === undefined ? {} : { hint: run.failure }),
        actions: [openRunAction(sessionId, run)],
      })
      continue
    }
    if (run.status === 'failed') {
      finishTask(taskId, {
        state: userStopped ? 'cancelled' : 'failed',
        detail: userStopped ? t('tasks.run.cancelled') : t('tasks.run.failed'),
        ...(run.failure === undefined ? {} : { hint: run.failure }),
        actions: [openRunAction(sessionId, run)],
      })
    }
  }
  for (const runId of [...trackedRuns]) {
    if (present.has(runId)) continue
    trackedRuns.delete(runId)
    stoppingRuns.delete(runId)
    finishTask(runTaskId(sessionId, runId), { state: 'cancelled', detail: t('tasks.run.cancelled'), actions: [] })
  }
}

/** 运行任务的一行说明。 */
function runDetail(run: RunLike, build: boolean): string {
  if (run.status === 'queued') return t('tasks.run.queued', { p1: String(run.queuePosition ?? 1) })
  if (run.status === 'starting') return t('tasks.run.starting')
  if (run.status === 'stopping') return t('tasks.run.stopping')
  if (build) return t('tasks.run.building')
  return t('tasks.run.running')
}

/** 打开这条 run 所属的底部窗口。 */
function openRunAction(sessionId: string, run: RunLike): TaskAction {
  const paneId = run.origin?.source === 'maven' ? 'build' : run.mode === 'debug' ? 'debug' : 'run'
  return {
    id: 'open',
    label: t('tasks.open'),
    kind: 'open',
    run: () => {
      workbenchService().openWindow(sessionId, paneId, 'user')
    },
  }
}

// ────────────────────────────── Maven 下载 ──────────────────────────────

/** 会话切换 / 启动时对一次 Maven 下载状态。已经在下载的补一条任务，历史结果不重放。 */
function seedMaven(sessionId: string): void {
  const key = mavenDownloadSessionKey(sessionId)
  const state = toolchainDownloadSnapshot(key)
  mavenPhases.set(key, state.phase)
  if (state.phase === 'downloading') beginMavenTask(sessionId, key, state)
}

/** Maven 下载状态变化（全局订阅，按当前会话过滤）。 */
function onMavenDownloadChanged(): void {
  if (session === undefined) return
  const key = mavenDownloadSessionKey(session)
  const state = toolchainDownloadSnapshot(key)
  const previous = mavenPhases.get(key)
  mavenPhases.set(key, state.phase)
  if (state.phase === 'downloading') {
    if (previous !== 'downloading') beginMavenTask(session, key, state)
    return
  }
  if (previous !== 'downloading') return
  const taskId = mavenTaskId(session)
  if (state.phase === 'done') {
    finishTask(taskId, {
      state: 'succeeded',
      detail: t('tasks.maven.done', { p1: state.version ?? '' }),
      progress: { percent: 100 },
      actions: [],
    })
    return
  }
  if (state.phase === 'failed') {
    finishTask(taskId, {
      state: 'failed',
      detail: t('tasks.maven.failed'),
      ...(state.reason === undefined ? {} : { hint: state.reason }),
      actions: [],
    })
    return
  }
  if (state.phase === 'cancelled') {
    finishTask(taskId, { state: 'cancelled', detail: t('tasks.maven.cancelled'), actions: [] })
  }
}

/** 开始一条 Maven 下载任务。 */
function beginMavenTask(sessionId: string, key: string, state: ToolchainDownloadState): void {
  beginTask({
    id: mavenTaskId(sessionId),
    sessionId,
    source: 'toolchain',
    title: t('tasks.maven'),
    detail: t('tasks.maven.downloading', { p1: state.version ?? '' }),
    actions: [
      {
        id: 'cancel',
        label: t('tasks.cancel'),
        kind: 'cancel',
        run: () => {
          cancelToolchainDownload(key)
        },
      },
    ],
  })
}
