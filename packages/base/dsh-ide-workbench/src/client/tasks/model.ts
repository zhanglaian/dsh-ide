/**
 * 任务中心的**数据形状**与纯函数。
 *
 * 这个文件不碰 React、不碰远端、不碰计时器 —— 它的全部输入是一组不可变记录，
 * 输出是排好序的视图或一句摘要。这么做有两个理由：
 *
 * 1. 仓库没有 jsdom，状态机只能靠在 node:test 里直接喂数据取证；
 * 2. 底部状态条只关心「有没有活、活到哪一步」，不应该反过来知道某个任务来自
 *    语言服务还是 Maven。
 */

/** 任务来源。UI 只拿它选字形，不拿它做业务分支。 */
export type TaskSource = 'run' | 'toolchain' | 'external'

/** 任务的粗粒度状态。`running` 之外的都算「已结束」，界面会给个收尾按钮。 */
export type TaskState = 'running' | 'succeeded' | 'failed' | 'cancelled'

/** 行内动作的语义（决定字号/颜色与点击后的默认行为）。 */
export type TaskActionKind = 'stop' | 'cancel' | 'retry' | 'open'

/**
 * 一个可点的行内动作。
 *
 * `run` 由生产方提供：任务中心不知道「停止一条 run」和「取消一次下载」在远端
 * 有什么区别，它只负责把按钮画出来、把点击转交回去。
 */
export interface TaskAction {
  readonly id: string
  readonly label: string
  readonly kind: TaskActionKind
  readonly run: () => void
}

/** 已传输 / 总字节（IDEA 式的 `37.75 MB / 132.52 MB`）。 */
export interface TaskBytes {
  readonly done: number
  /** 总字节；服务端没给 `Content-Length` 时省略。 */
  readonly total?: number
}

/** 进度。`percent` 省略 = 不知道百分比（界面画不定量动画，语义仍是「进行中」）。 */
export interface TaskProgress {
  readonly percent?: number
  /** 进度里的一句话（例如「正在导入 Maven 项目…」）。没有时用任务 detail。 */
  readonly message?: string
  /** 下载/传输类任务的字节进度。 */
  readonly bytes?: TaskBytes
}

/** 任务记录。同一 id 只存在一条；更新会保留第一次出现时的 `startedAt`。 */
export interface TaskRecord {
  readonly id: string
  /** 会话 id。任务中心只显示当前会话的记录，切换会话时旧记录会被清掉。 */
  readonly sessionId: string
  readonly source: TaskSource
  /** 一行标题（语言服务名 / 运行配置名）。 */
  readonly title: string
  /** 一行补充说明（正在做什么）。 */
  readonly detail?: string
  /**
   * 原始错误尾（远端可能给英文）。界面把它放在 `title` 提示里，**不**直接当正文，
   * 免得中文界面里冒出一整段英文栈。
   */
  readonly hint?: string
  readonly state: TaskState
  readonly progress?: TaskProgress
  readonly startedAt: number
  readonly endedAt?: number
  readonly actions?: readonly TaskAction[]
}

/** 开始一条任务（同 id 再调用 = 更新正在进行的记录）。 */
export interface BeginTaskInput {
  readonly id: string
  readonly sessionId: string
  readonly source: TaskSource
  readonly title: string
  readonly detail?: string
  readonly hint?: string
  readonly progress?: TaskProgress
  readonly actions?: readonly TaskAction[]
  /** 测试注入用；生产省略 = 当前时间。 */
  readonly startedAt?: number
}

/** 更新正在进行的任务时允许改的字段（状态只能走 {@link finishTaskInput}）。 */
export interface TaskPatch {
  readonly title?: string
  readonly detail?: string
  readonly hint?: string
  readonly progress?: TaskProgress
  readonly actions?: readonly TaskAction[]
}

/** 结束一条任务。 */
export interface FinishTaskInput {
  readonly state: Exclude<TaskState, 'running'>
  readonly title?: string
  readonly detail?: string
  readonly hint?: string
  readonly progress?: TaskProgress
  readonly actions?: readonly TaskAction[]
  /** 测试注入用；生产省略 = 当前时间。 */
  readonly endedAt?: number
}

/** 状态权重：进行中排在最前，失败次之，成功再次，取消最后。 */
const STATE_WEIGHT: Readonly<Record<TaskState, number>> = {
  running: 0,
  failed: 1,
  succeeded: 2,
  cancelled: 3,
}

/**
 * 把百分比收进 `[0, 100]` 的整数。
 *
 * @param value - 原始值。
 * @returns 合法百分比；输入不是有限数时 `undefined`。
 */
export function normalizePercent(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

/**
 * 任务中心 / 状态条的排序。
 *
 * - 进行中按开始时间**升序**（先来的排在前面，用户知道哪个等最久）；
 * - 已结束的按结束时间**降序**（刚完成的排前面）；
 * - 同状态同时间时按 id 稳定排序，避免每次渲染换位置。
 *
 * @param tasks - 任意顺序的记录。
 * @returns 新数组，不修改入参。
 */
export function sortTasks(tasks: readonly TaskRecord[]): readonly TaskRecord[] {
  return [...tasks].sort((left, right) => {
    const weight = STATE_WEIGHT[left.state] - STATE_WEIGHT[right.state]
    if (weight !== 0) return weight
    if (left.state === 'running') {
      const started = left.startedAt - right.startedAt
      if (started !== 0) return started
    } else {
      const ended = (right.endedAt ?? right.startedAt) - (left.endedAt ?? left.startedAt)
      if (ended !== 0) return ended
    }
    return left.id.localeCompare(right.id)
  })
}

/**
 * 状态条左侧要重点展示的那条任务。
 *
 * 优先「有百分比」的进行中任务 —— 状态条能画一条真实的进度线；没有百分比时
 * 退到最早开始的那条，至少让用户看到在忙什么。
 *
 * @param tasks - 已过滤到当前会话的记录。
 * @returns 主任务；没有进行中的任务时 `undefined`。
 */
export function primaryTask(tasks: readonly TaskRecord[]): TaskRecord | undefined {
  const running = tasks.filter((task) => task.state === 'running')
  if (running.length === 0) return undefined
  return running.find((task) => task.progress?.percent !== undefined) ?? running[0]
}

/**
 * 一句话摘要（状态条 + 无障碍播报共用）。
 *
 * @param tasks - 当前会话的记录。
 * @param t - 文案函数。
 * @returns 摘要；没有进行中/失败任务时 `undefined`，交给界面画默认文案。
 */
export function taskSummary(
  tasks: readonly TaskRecord[],
  t: (key: 'tasks.runningCount' | 'tasks.failedCount', params?: Record<string, unknown>) => string,
): string | undefined {
  const running = tasks.filter((task) => task.state === 'running').length
  if (running > 0) return t('tasks.runningCount', { p1: String(running) })
  const failed = tasks.filter((task) => task.state === 'failed').length
  if (failed > 0) return t('tasks.failedCount', { p1: String(failed) })
  return undefined
}

/**
 * 字节数的紧凑写法（IDEA 任务浮层同款两位小数）。
 *
 * @param bytes - 字节数。
 * @returns `640 B` / `1.25 KB` / `37.75 MB` / `1.20 GB`。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${String(Math.round(bytes))} B`
  const units = ['KB', 'MB', 'GB', 'TB'] as const
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(2)} ${units[index]}`
}

/** 秒级持续时间的紧凑写法：`8s` / `1m 05s` / `1h 02m`。 */
export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (seconds < 60) return `${String(seconds)}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${String(minutes)}m ${String(seconds % 60).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${String(hours)}h ${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * 「多久之前」的分档（界面负责拼文案）。
 *
 * @param milliseconds - 距今毫秒数。
 * @returns `now` / `seconds` / `minutes` / `hours` 与对应数字。
 */
export function ageBucket(milliseconds: number): {
  readonly unit: 'now' | 'seconds' | 'minutes' | 'hours'
  readonly value: number
} {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (seconds < 5) return { unit: 'now', value: 0 }
  if (seconds < 60) return { unit: 'seconds', value: seconds }
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return { unit: 'minutes', value: minutes }
  return { unit: 'hours', value: Math.floor(minutes / 60) }
}
