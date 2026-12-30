/**
 * 开发面板底部的**状态条**与后台任务弹层。
 *
 * ## 视觉口径（按 IDEA 现状对齐）
 *
 * 底边不是「一个大按钮」，而是一条安静的状态栏：
 *
 * - 左侧只在有活动时出现一条**行内进度**：`标签 … 细进度条 ×`，与 IDEA 状态栏里
 *   `Gradle: Building model... [====----] ×` 同构；空闲时左侧什么也不画；
 * - 右侧放异构状态项：其它插件通过 `registerStatusItem` 注册（分支 / 编码 /
 *   问题数…），以及任务中心入口；
 * - 任务中心弹层只在点击后出现，承载详情、字节进度、失败原因和停止/重试。
 *
 * ## 布局契约
 *
 * - 高度 26px，横跨内容列 + 图标列（IDEA 状态条同款）；
 * - 面板宽度可以低到 300px：行内标签是**唯一**允许收缩的元素，右侧图标固定
 *   24px/格；任务多于一条时只把第一条画成行内进度，其余折成 `+N`；
 * - 弹层向上展开、盖住内容，不改变面板高度。
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  IconCheckCircleFillMedium,
  IconChevronDownOutlineMedium,
  IconCloseCircleFillMedium,
  IconCloseOutlineMedium,
  IconQueueOutlineMedium,
  IconStopFillMedium,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { t as translate, type WorkbenchLocaleKey } from '../locale/index.js'
import { useCurrentSession } from '../session.js'
import { statusItemsSnapshot, subscribeStatusItems, type WorkbenchStatusItem } from '../status/items.js'
import {
  ageBucket,
  formatBytes,
  formatDuration,
  primaryTask,
  sortTasks,
  taskSummary,
  type TaskAction,
  type TaskRecord,
} from './model.js'
import { clearFinished, removeTask, subscribeTasks, tasksSnapshot } from './store.js'
import { retainTaskHub } from './sources.js'
import { useLanguageServiceStrip } from '../language-service-status/use-strip.js'
import {
  LanguageServiceStatusStripView,
  type LanguageServiceStatusStripViewProps,
} from '../language-service-status/view.js'

/** 本文件接受的文案函数（容器传全局 `t`，测试可以传假函数）。 */
type Translate = (key: WorkbenchLocaleKey, params?: Record<string, unknown>) => string

/** 一行任务左侧的状态字形。 */
function TaskStateGlyph({ task }: { readonly task: TaskRecord }): ReactNode {
  if (task.state === 'running') return <span className="dsh-task-spinner" aria-hidden="true" />
  if (task.state === 'failed') return <IconCloseCircleFillMedium size={14} className="dsh-task-state is-failed" />
  if (task.state === 'succeeded') return <IconCheckCircleFillMedium size={14} className="dsh-task-state is-succeeded" />
  return <IconStopFillMedium size={12} className="dsh-task-state is-cancelled" />
}

/** 运行中任务的「多久了」；已结束的用「多久之前」。 */
function taskTimeText(task: TaskRecord, now: number, t: Translate): string {
  if (task.state === 'running') return formatDuration(now - task.startedAt)
  const bucket = ageBucket(now - (task.endedAt ?? task.startedAt))
  if (bucket.unit === 'now') return t('tasks.age.now')
  if (bucket.unit === 'seconds') return t('tasks.age.seconds', { p1: String(bucket.value) })
  if (bucket.unit === 'minutes') return t('tasks.age.minutes', { p1: String(bucket.value) })
  return t('tasks.age.hours', { p1: String(bucket.value) })
}

/** 行内任务可用的「停止 / 取消」动作。 */
function inlineCancelAction(task: TaskRecord): TaskAction | undefined {
  return task.actions?.find((action) => action.kind === 'stop' || action.kind === 'cancel')
}

/** 任务行里的动作按钮。 */
function TaskActions({
  task,
  onAction,
}: {
  readonly task: TaskRecord
  readonly onAction: (action: TaskAction) => void
}): ReactNode {
  if (task.actions === undefined || task.actions.length === 0) return null
  return (
    <div className="dsh-task-actions">
      {task.actions.map((action) => (
        <button
          key={action.id}
          type="button"
          className={action.kind === 'stop' || action.kind === 'cancel' ? 'dsh-task-action is-danger' : 'dsh-task-action'}
          data-task-action={action.kind}
          onClick={() => {
            onAction(action)
          }}
        >
          {action.label}
        </button>
      ))}
    </div>
  )
}

/** 任务中心里的一行。 */
function TaskRow({
  task,
  now,
  t,
  onAction,
  onDismiss,
}: {
  readonly task: TaskRecord
  readonly now: number
  readonly t: Translate
  readonly onAction: (action: TaskAction) => void
  readonly onDismiss: (id: string) => void
}): ReactNode {
  const percent = task.progress?.percent
  return (
    <div className={`dsh-task-row is-${task.state}`} data-task-id={task.id} data-task-state={task.state}>
      <span className="dsh-task-row-glyph" aria-hidden="true">
        <TaskStateGlyph task={task} />
      </span>
      <div className="dsh-task-row-main">
        <div className="dsh-task-row-titleline">
          <span className="dsh-task-row-title" title={task.title}>
            {task.title}
          </span>
          <span className="dsh-task-row-time">{taskTimeText(task, now, t)}</span>
        </div>
        {task.detail === undefined ? null : (
          <span className="dsh-task-row-detail" title={task.detail}>
            {task.detail}
          </span>
        )}
        {task.state === 'running' ? (
          <div
            className={percent === undefined ? 'dsh-task-progress is-indeterminate' : 'dsh-task-progress'}
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            {...(percent === undefined ? {} : { 'aria-valuenow': percent })}
            aria-label={task.title}
          >
            <span className="dsh-task-progress-fill" style={percent === undefined ? undefined : { width: `${String(percent)}%` }} />
          </div>
        ) : null}
        {task.progress?.bytes === undefined ? null : (
          <span className="dsh-task-row-bytes">
            {formatBytes(task.progress.bytes.done)}
            {task.progress.bytes.total === undefined ? '' : ` / ${formatBytes(task.progress.bytes.total)}`}
          </span>
        )}
        {task.hint === undefined ? null : (
          <span className="dsh-task-row-hint" title={task.hint}>
            {task.hint}
          </span>
        )}
        <TaskActions task={task} onAction={onAction} />
      </div>
      {task.state === 'running' ? null : (
        <button
          type="button"
          className="dsh-task-dismiss"
          data-task-dismiss=""
          aria-label={t('tasks.dismiss')}
          title={t('tasks.dismiss')}
          onClick={() => {
            onDismiss(task.id)
          }}
        >
          <IconCloseOutlineMedium size={12} />
        </button>
      )}
    </div>
  )
}

/** 任务中心弹层。 */
function TaskCenter({
  tasks,
  now,
  t,
  onClearFinished,
  onMinimize,
  onAction,
  onDismiss,
}: {
  readonly tasks: readonly TaskRecord[]
  readonly now: number
  readonly t: Translate
  readonly onClearFinished: () => void
  readonly onMinimize: () => void
  readonly onAction: (action: TaskAction) => void
  readonly onDismiss: (id: string) => void
}): ReactNode {
  const running = tasks.filter((task) => task.state === 'running')
  const finished = tasks.filter((task) => task.state !== 'running')
  const summary = taskSummary(tasks, t)
  return (
    <div className="dsh-task-center" role="dialog" aria-label={t('tasks.center')} data-task-center="">
      <div className="dsh-task-center-head">
        <span className="dsh-task-center-title">{t('tasks.center')}</span>
        <span className="dsh-task-center-summary">{summary ?? t('tasks.idle')}</span>
        {finished.length === 0 ? null : (
          <button
            type="button"
            className="dsh-task-center-clear"
            data-task-clear=""
            onClick={onClearFinished}
          >
            {t('tasks.clearFinished')}
          </button>
        )}
        <button
          type="button"
          className="dsh-task-center-minimize"
          aria-label={t('tasks.minimize')}
          title={t('tasks.minimize')}
          data-task-minimize=""
          onClick={onMinimize}
        >
          <IconChevronDownOutlineMedium size={14} />
        </button>
      </div>
      {tasks.length === 0 ? (
        <div className="dsh-task-center-empty" role="status">
          <IconQueueOutlineMedium size={16} />
          <span>{t('tasks.empty')}</span>
        </div>
      ) : (
        <div className="dsh-task-center-list">
          {running.length === 0 ? null : (
            <div className="dsh-task-section" data-task-section="running">
              <div className="dsh-task-section-title">{t('tasks.sectionRunning')}</div>
              {running.map((task) => (
                <TaskRow key={task.id} task={task} now={now} t={t} onAction={onAction} onDismiss={onDismiss} />
              ))}
            </div>
          )}
          {finished.length === 0 ? null : (
            <div className="dsh-task-section" data-task-section="finished">
              <div className="dsh-task-section-title">{t('tasks.sectionFinished')}</div>
              {finished.map((task) => (
                <TaskRow key={task.id} task={task} now={now} t={t} onAction={onAction} onDismiss={onDismiss} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** 状态条右侧的异构状态项（注册表来的）。 */
function StatusItemButton({ item }: { readonly item: WorkbenchStatusItem }): ReactNode {
  const title = item.title()
  const tone = item.tone?.() ?? 'idle'
  const badge = item.badge?.()
  const Glyph = item.icon
  const content = (
    <>
      <Glyph size={14} />
      {tone === 'idle' ? null : <span className={`dsh-task-status-dot is-${tone}`} aria-hidden="true" />}
      {badge === undefined ? null : <span className="dsh-task-status-badge">{badge}</span>}
    </>
  )
  if (item.run === undefined) {
    return (
      <span className={`dsh-task-status-item is-${tone}`} title={title} data-status-item={item.id}>
        {content}
      </span>
    )
  }
  return (
    <button
      type="button"
      className={`dsh-task-status-item is-${tone}`}
      title={title}
      aria-label={title}
      data-status-item={item.id}
      onClick={() => {
        try {
          item.run?.()
        } catch {
          // 状态项是别人的闭包；一个动作抛错不该把整条状态栏带到白屏。
        }
      }}
    >
      {content}
    </button>
  )
}

/** 左侧行内进度：标签 + 细进度条 + 取消。IDEA 状态栏里的后台任务就是这一条。 */
function InlineTask({
  task,
  t,
  onToggle,
  onAction,
}: {
  readonly task: TaskRecord
  readonly t: Translate
  readonly onToggle: () => void
  readonly onAction: (action: TaskAction) => void
}): ReactNode {
  const percent = task.progress?.percent
  const cancel = inlineCancelAction(task)
  const title = `${task.title}${task.detail === undefined ? '' : ` · ${task.detail}`}`
  return (
    <div className="dsh-task-inline" data-task-inline="" data-task-id={task.id}>
      <button
        type="button"
        className="dsh-task-inline-open"
        title={title}
        aria-label={title}
        onClick={onToggle}
      >
        <span className="dsh-task-inline-label">{task.title}</span>
      </button>
      <span
        className={percent === undefined ? 'dsh-task-inline-track is-indeterminate' : 'dsh-task-inline-track'}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === undefined ? {} : { 'aria-valuenow': percent })}
        aria-label={t('tasks.progress', { p1: task.title })}
      >
        <span
          className="dsh-task-inline-fill"
          style={percent === undefined ? undefined : { width: `${String(percent)}%` }}
        />
      </span>
      {cancel === undefined ? null : (
        <button
          type="button"
          className="dsh-task-inline-cancel"
          data-task-inline-cancel=""
          aria-label={cancel.label}
          title={cancel.label}
          onClick={() => {
            onAction(cancel)
          }}
        >
          <IconCloseOutlineMedium size={11} />
        </button>
      )}
    </div>
  )
}

/** 纯渲染视图（SSR 测试直接驱动）。 */
export interface TaskStatusBarViewProps {
  readonly tasks: readonly TaskRecord[]
  readonly statusItems?: readonly WorkbenchStatusItem[] | undefined
  /**
   * 语言服务状态条入口（只读视图 props；省略 = 不画入口）。
   *
   * 纯渲染：数据 / 操作由 {@link TaskStatusBar} 里的 `useLanguageServiceStrip` 注入；
   * SSR 测试可直接传假 items / 回调，不依赖远端或 DOM。
   */
  readonly languageStatus?: LanguageServiceStatusStripViewProps | undefined
  readonly open: boolean
  readonly now: number
  readonly t: Translate
  readonly buttonRef?: RefObject<HTMLButtonElement> | undefined
  readonly onToggle: () => void
  readonly onClearFinished: () => void
  readonly onDismiss: (id: string) => void
  readonly onAction: (action: TaskAction) => void
}

/**
 * 状态条 +（可选的）任务中心。
 *
 * @param props - 已排序 / 已过滤到当前会话的任务与回调。
 * @returns 状态条。
 */
export function TaskStatusBarView({
  tasks,
  statusItems,
  languageStatus,
  open,
  now,
  t,
  buttonRef,
  onToggle,
  onClearFinished,
  onDismiss,
  onAction,
}: TaskStatusBarViewProps): ReactNode {
  const running = tasks.filter((task) => task.state === 'running')
  const failed = tasks.filter((task) => task.state === 'failed')
  const primary = primaryTask(tasks)
  const summary = taskSummary(tasks, t)
  const attention = running.length
  const tasksLabel = open
    ? running.length === 0
      ? t('tasks.hide')
      : t('tasks.hideRunning', { p1: String(running.length) })
    : running.length > 0
      ? t('tasks.centerRunning', { p1: String(running.length) })
      : failed.length > 0
        ? t('tasks.centerFailed', { p1: String(failed.length) })
        : t('tasks.center')
  return (
    <div className="dsh-task-bar" data-task-bar="" data-open={open ? 'true' : 'false'}>
      <div className="dsh-task-bar-left">
        {primary === undefined ? null : (
          <InlineTask task={primary} t={t} onToggle={onToggle} onAction={onAction} />
        )}
        {primary === undefined && failed.length > 0 ? (
          <button
            type="button"
            className="dsh-task-bar-failed"
            title={t('tasks.failedCount', { p1: String(failed.length) })}
            onClick={onToggle}
          >
            <IconCloseCircleFillMedium size={12} />
            <span>{t('tasks.failedCount', { p1: String(failed.length) })}</span>
          </button>
        ) : null}
      </div>
      <div className="dsh-task-bar-right">
        {(statusItems ?? []).map((item) => (
          <StatusItemButton key={item.id} item={item} />
        ))}
        {languageStatus === undefined ? null : (
          <LanguageServiceStatusStripView {...languageStatus} taskCenterOpen={open} />
        )}
        <button
          ref={buttonRef}
          type="button"
          className="dsh-task-bar-tasks"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={tasksLabel}
          title={tasksLabel}
          data-task-trigger=""
          onClick={onToggle}
        >
          <IconQueueOutlineMedium size={14} />
          {attention > 0 ? (
            <span className="dsh-task-bar-count" aria-hidden="true">
              {attention}
            </span>
          ) : null}
          {failed.length > 0 ? <span className="dsh-task-bar-error-dot" aria-hidden="true" /> : null}
        </button>
      </div>
      <span className="dsh-task-visually-hidden" role="status" aria-live="polite">
        {summary ?? t('tasks.idle')}
      </span>
      {open ? (
        <TaskCenter
          tasks={tasks}
          now={now}
          t={t}
          onClearFinished={onClearFinished}
          onMinimize={onToggle}
          onAction={onAction}
          onDismiss={onDismiss}
        />
      ) : null}
    </div>
  )
}

/**
 * 常驻容器：把 store / 会话 / 状态项注册表 / 计时器接到纯视图上。
 *
 * @returns 状态条。
 */
export function TaskStatusBar({ sessionId: sessionProp }: { readonly sessionId?: string | undefined } = {}): ReactNode {
  const mountedSession = useCurrentSession()
  // 面板本身从槽里拿到了权威的 sessionId；`sidebarRight.mounted` 只是兜底
  // （标题栏开关 / 兼容 alias 等不在槽里的挂载点）。
  const sessionId = sessionProp ?? mountedSession
  const records = useSyncExternalStore(subscribeTasks, tasksSnapshot, tasksSnapshot)
  const statusItems = useSyncExternalStore(subscribeStatusItems, statusItemsSnapshot, statusItemsSnapshot)
  const tasks = useMemo(
    () => sortTasks(records.filter((task) => task.sessionId === sessionId)),
    [records, sessionId],
  )
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const buttonRef = useRef<HTMLButtonElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const running = tasks.some((task) => task.state === 'running')
  const languageStatus = useLanguageServiceStrip({
    taskCenterOpen: open,
    ...(sessionId === undefined ? {} : { sessionId }),
    onOpenPopover: () => {
      setOpen(false)
    },
  })

  // 轮询与 store 同生共死：状态条只在开发面板存在时挂载。
  useEffect(() => retainTaskHub(), [])

  // 切会话时旧任务已经被源清掉；顺手把弹层关掉，避免它悬在新会话上。
  useEffect(() => {
    setOpen(false)
  }, [sessionId])

  // 秒表只在需要时跑：进行中要看耗时，弹层打开要看「多久之前」。
  useEffect(() => {
    if (!open && !running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [open, running])

  // 外部点击 / Escape 关闭。pointerdown 用捕获阶段，避免被内容区 stopPropagation。
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && rootRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  return (
    <div ref={rootRef} className="dsh-task-bar-host">
      <TaskStatusBarView
        tasks={tasks}
        statusItems={statusItems}
        languageStatus={languageStatus}
        open={open}
        now={now}
        t={translate}
        buttonRef={buttonRef}
        onToggle={() => {
          setOpen((value) => !value)
          setNow(Date.now())
        }}
        onClearFinished={() => {
          if (sessionId !== undefined) clearFinished(sessionId)
        }}
        onDismiss={removeTask}
        onAction={(action) => {
          try {
            action.run()
          } catch {
            // 动作是生产方给的闭包；一个动作抛错不该把整个任务条带到白屏。
          }
          if (action.kind === 'open') setOpen(false)
          setNow(Date.now())
        }}
      />
    </div>
  )
}
