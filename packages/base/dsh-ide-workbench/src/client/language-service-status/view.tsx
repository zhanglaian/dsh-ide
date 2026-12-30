/**
 * 底部语言服务状态条的纯视图（SSR 可测）。
 *
 * **一个语言 pack（providerId 的 `#` 前缀）一个 24px 图标按钮**，放在任务中心按钮
 * 左侧；同一 pack 的多个 provider（主语言服务 + companion LSP）与同一 provider 多
 * root 只有一个图标（状态取异常 / 进行中优先的汇总）。点击某个图标只打开该 pack
 * 的弹层：头部是语言名与服务名，操作收为头部 / 行头右侧的图标按钮。同一根下的主
 * 服务与 companion 合并成一行逻辑服务，操作（启动 / 重启 / 停止 / 查看日志 / 项目级
 * 禁用）作用于整行；停止态只显示“启动”，其余可运行态显示重启 / 停止。下方显示状态、
 * 健康、工作区信息带、失败原因、日志尾与安装进度。点另一个图标直接切换，再点 / 点外面
 * / Escape 关闭，任务中心打开时仍互斥。
 *
 * - 没有任何 server（entries 为空）时返回 null，任务条保持安静；
 * - 语言图标来自 provider 语言元数据（Java 咖啡杯 / Python PY / TS / Vue），未知
 *   语言退回平台代码图标；
 * - 弹层 `position: fixed` 由调用方按触发图标矩形定位（默认贴右下，SSR 不依赖 DOM）；
 * - 浏览器入口传 `portalPopover` 时弹层 portal 到 `document.body`：右栏的 tab 节点
 *   自己是一个低 z-index 层叠上下文（10），就地渲染的 fixed 弹层会被底部工作台
 *   （`.dsh-wb-host` 25 / 面板 40）盖住；无 `document` 时回退内联，SSR 仍可渲染。
 */
import type { CSSProperties, ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { IconCodeOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  IconBanOutline16,
  IconFolderOutline16,
  IconLanguageJava16,
  IconLanguagePython16,
  IconLanguageTypeScript16,
  IconLanguageVue16,
  IconOutputOutline16,
  IconPlayOutline16,
  IconRefreshOutline16,
  IconStopFill16,
} from '../icons.js'
import { t } from '../locale/index.js'
import type { LanguageServerActionKind, ServerLogsViewState } from '../language-center.js'
import type {
  LanguageServiceActionTarget,
  LanguageServiceEntry,
  LanguageServiceIconKind,
  LanguageServiceIndicator,
  LanguageServiceStatusItem,
} from './model.js'
import { serviceActionTargetOf } from './model.js'

/** 弹层定位（固定定位坐标）。 */
export interface LanguageServicePopoverPosition {
  readonly left: number
  readonly top?: number
  readonly bottom?: number
}

/** 纯视图 props（SSR / 单测直接驱动）。 */
export interface LanguageServiceStatusStripViewProps {
  /** 一个语言 pack 一个图标（由 `buildLanguageServiceEntries` 归并）。 */
  readonly entries: readonly LanguageServiceEntry[]
  /** 当前打开弹层的入口键（`LanguageServiceEntry.providerId`）；undefined = 收起。 */
  readonly openProviderId?: string | undefined
  readonly position?: LanguageServicePopoverPosition | undefined
  /** 任务中心打开时互斥隐藏弹层（服务图标仍在）。 */
  readonly taskCenterOpen?: boolean | undefined
  /**
   * 把弹层 portal 到 `document.body`（浏览器入口置 true）。
   *
   * 纯视图 / SSR 默认不传：内联渲染，测试与 `renderToStaticMarkup` 不依赖 portal；
   * 即使传了 true，没有 `document` 时也会回退内联。
   */
  readonly portalPopover?: boolean | undefined
  readonly stale?: boolean | undefined
  readonly error?: string | undefined
  /** 正在执行操作的服务键（`LanguageServiceStatusItem.key`）。 */
  readonly busyKey?: string | undefined
  readonly actionErrors?: Readonly<Record<string, string>> | undefined
  readonly logs?: Readonly<Record<string, ServerLogsViewState>> | undefined
  readonly stripRef?: RefObject<HTMLDivElement> | undefined
  readonly popoverRef?: RefObject<HTMLDivElement> | undefined
  /** 点击某个语言图标：由容器决定打开 / 切换 / 收起并定位。 */
  readonly onToggle?:
    | ((providerId: string, anchor: HTMLButtonElement) => void)
    | undefined
  readonly onAction?:
    | ((target: LanguageServiceActionTarget, action: LanguageServerActionKind) => void)
    | undefined
  readonly onToggleLogs?: ((target: LanguageServiceActionTarget) => void) | undefined
}

/** 状态角标（服务图标 + 服务行共用；不只靠颜色表达状态）。 */
function Indicator({ indicator }: { readonly indicator: LanguageServiceIndicator }): ReactNode {
  if (indicator === 'none') return null
  if (indicator === 'spinner') {
    return <span className="dsh-language-indicator is-spinner" aria-hidden="true" />
  }
  if (indicator === 'success') {
    return <span className="dsh-language-indicator is-success" aria-hidden="true" />
  }
  if (indicator === 'blocked') {
    return <span className="dsh-language-indicator is-blocked" aria-hidden="true" data-indicator="blocked" />
  }
  return (
    <span className="dsh-language-indicator is-error" aria-hidden="true">
      !
    </span>
  )
}

/** 语言图标：按语言种类选择；未知语言退回平台代码图标。 */
function LanguageIcon({
  kind,
  size = 15,
}: {
  readonly kind: LanguageServiceIconKind | undefined
  readonly size?: number | undefined
}): ReactNode {
  switch (kind) {
    case 'java':
      return <IconLanguageJava16 size={size} />
    case 'python':
      return <IconLanguagePython16 size={size} />
    case 'typescript':
      return <IconLanguageTypeScript16 size={size} />
    case 'vue':
      return <IconLanguageVue16 size={size} />
    default:
      return <IconCodeOutlineMedium size={size} />
  }
}

/** 弹层 DOM id：按 providerId 稳定清洗，供 aria-controls 使用。 */
export function languagePopoverIdOf(providerId: string): string {
  return `dsh-language-service-popover-${providerId.replace(/[^a-zA-Z0-9_-]/gu, '-')}`
}

/**
 * 计算弹层位置：优先在触发按钮上方、右边缘对齐并夹在视口内；上方空间不足时翻到
 * 下方。与 CSS `.dsh-language-popover.is-servers` 的宽度 `min(360px, 100vw - 16px)`
 * 保持一致。
 */
export function languageServicesPopoverPositionOf(
  anchor: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number },
  viewport: { readonly width: number; readonly height: number },
): LanguageServicePopoverPosition {
  const margin = 8
  const gap = 6
  const width = Math.max(0, Math.min(360, viewport.width - margin * 2))
  const maxLeft = Math.max(margin, viewport.width - width - margin)
  const left = Math.max(margin, Math.min(anchor.right - width, maxLeft))
  const spaceAbove = anchor.top
  const spaceBelow = viewport.height - anchor.bottom
  if (spaceAbove >= 200 || spaceAbove >= spaceBelow) {
    return { left, bottom: Math.max(margin, viewport.height - anchor.top + gap) }
  }
  return { left, top: Math.max(margin, anchor.bottom + gap) }
}

/**
 * 服务操作：重启 / 停止 / 查看日志 / 项目级启用或禁用。
 *
 * 单条服务时放在弹层头部右侧；多条服务时放在各自行头右侧。图标按钮只保留
 * 24px 触达区与 title / aria-label，避免弹层底部出现一排抢占注意力的文字按钮。
 */
function LanguageServerActions({
  item,
  busy,
  actionsDisabled,
  logsOpen,
  onAction,
  onToggleLogs,
}: {
  readonly item: LanguageServiceStatusItem
  readonly busy: boolean
  readonly actionsDisabled: boolean
  readonly logsOpen: boolean
  readonly onAction:
    | ((target: LanguageServiceActionTarget, action: LanguageServerActionKind) => void)
    | undefined
  readonly onToggleLogs: ((target: LanguageServiceActionTarget) => void) | undefined
}): ReactNode {
  if (onAction === undefined && onToggleLogs === undefined) return null
  const disabled = item.state === 'disabled'
  const stopped = item.state === 'stopped'
  const target = serviceActionTargetOf(item)
  const canToggleProject =
    item.canDisableInProject &&
    item.root !== undefined &&
    item.root !== '' &&
    onAction !== undefined
  const projectAction = item.projectDisabled
    ? 'enable-project'
    : disabled
      ? undefined
      : 'disable-project'
  const logsLabel = logsOpen ? t('providerSettings.hideLogs') : t('providerSettings.viewLogs')
  const projectLabel = item.projectDisabled
    ? t('languageStatus.projectEnable')
    : t('languageStatus.projectDisable')
  return (
    <div className="dsh-language-server-actions" data-language-actions="">
      {disabled ? null : (
        <>
          {stopped ? (
            <button
              type="button"
              className="dsh-language-icon-btn"
              title={t('providerSettings.start')}
              aria-label={t('providerSettings.start')}
              data-language-server-action="start"
              data-language-server-key={item.key}
              disabled={actionsDisabled || onAction === undefined}
              onClick={() => {
                onAction?.(target, 'start')
              }}
            >
              <IconPlayOutline16 size={14} />
            </button>
          ) : (
            <>
              <button
                type="button"
                className="dsh-language-icon-btn"
                title={t('providerSettings.restart')}
                aria-label={t('providerSettings.restart')}
                data-language-server-action="restart"
                data-language-server-key={item.key}
                disabled={actionsDisabled || onAction === undefined}
                onClick={() => {
                  onAction?.(target, 'restart')
                }}
              >
                <IconRefreshOutline16 size={14} />
              </button>
              <button
                type="button"
                className="dsh-language-icon-btn"
                title={t('providerSettings.stop')}
                aria-label={t('providerSettings.stop')}
                data-language-server-action="stop"
                data-language-server-key={item.key}
                disabled={actionsDisabled || onAction === undefined}
                onClick={() => {
                  onAction?.(target, 'stop')
                }}
              >
                <IconStopFill16 size={12} />
              </button>
            </>
          )}
        </>
      )}
      <button
        type="button"
        className={`dsh-language-icon-btn${logsOpen ? ' is-active' : ''}`}
        title={logsLabel}
        aria-label={logsLabel}
        data-language-server-action="logs"
        data-language-server-key={item.key}
        aria-expanded={logsOpen}
        disabled={actionsDisabled || onToggleLogs === undefined}
        onClick={() => {
          onToggleLogs?.(target)
        }}
      >
        <IconOutputOutline16 size={14} />
      </button>
      {canToggleProject && projectAction !== undefined ? (
        <button
          type="button"
          className={`dsh-language-icon-btn ${
            projectAction === 'enable-project' ? 'is-project-active' : 'is-danger'
          }`}
          title={projectLabel}
          aria-label={projectLabel}
          aria-pressed={item.projectDisabled ? true : undefined}
          data-language-server-action={projectAction}
          data-language-server-key={item.key}
          disabled={actionsDisabled || onAction === undefined}
          onClick={() => {
            onAction?.(target, projectAction)
          }}
        >
          <IconBanOutline16 size={15} />
        </button>
      ) : null}
      {busy ? (
        <span
          className="dsh-language-server-busy"
          role="status"
          data-language-server-busy=""
          aria-label={t('providerSettings.working')}
        >
          <span className="dsh-language-indicator is-spinner" aria-hidden="true" />
        </span>
      ) : null}
    </div>
  )
}

/** 一个 root 的行：行头（多服务时）/ 状态与健康 / 工作区 / 失败原因 / 安装进度 / 日志。 */
function LanguageServerRow({
  item,
  busy,
  actionsDisabled,
  actionError,
  logs,
  showRowHeader,
  onAction,
  onToggleLogs,
}: {
  readonly item: LanguageServiceStatusItem
  readonly busy: boolean
  readonly actionsDisabled: boolean
  readonly actionError: string | undefined
  readonly logs: ServerLogsViewState | undefined
  /** 多条 server 时在行首显示服务名 / id 与操作图标。 */
  readonly showRowHeader: boolean
  readonly onAction:
    | ((target: LanguageServiceActionTarget, action: LanguageServerActionKind) => void)
    | undefined
  readonly onToggleLogs: ((target: LanguageServiceActionTarget) => void) | undefined
}): ReactNode {
  const logsOpen = logs !== undefined && logs.open
  const rootLabel = item.rootShort ?? item.root
  const progress = item.progress
  const progressVisible =
    progress !== undefined &&
    (progress.percent !== undefined || progress.message !== undefined || progress.artifactId !== undefined)
  return (
    <li
      className="dsh-language-server"
      data-language-server={item.key}
      data-language-server-provider={item.providerId}
      data-language-server-providers={item.providerIds.join(' ')}
      data-language-server-root={item.root ?? ''}
      data-language-server-state={item.state}
      data-language-server-healthy={item.healthy ? 'true' : 'false'}
      data-language-server-tone={item.tone}
      aria-busy={busy ? true : undefined}
    >
      {showRowHeader ? (
        <div className="dsh-language-server-head">
          <span className="dsh-language-server-name" data-language-server-name="">
            {item.label}
          </span>
          <LanguageServerActions
            item={item}
            busy={busy}
            actionsDisabled={actionsDisabled}
            logsOpen={logsOpen}
            onAction={onAction}
            onToggleLogs={onToggleLogs}
          />
        </div>
      ) : null}
      <div className="dsh-language-server-meta">
        <span className={`dsh-language-state is-${item.tone}`} data-language-server-state-label={item.state}>
          <Indicator indicator={item.indicator} />
          {item.stateLabel}
        </span>
        {item.healthLabel === undefined ? null : (
          <span
            className={`dsh-language-server-tag${item.healthy ? '' : ' is-error'}`}
            data-language-server-healthy-label={item.healthy ? 'true' : 'false'}
          >
            {item.healthLabel}
          </span>
        )}
        {item.providerIds.length === 1 && item.label !== item.providerId ? (
          <code className="dsh-language-server-code" data-language-server-provider-code={item.providerId}>
            {item.providerId}
          </code>
        ) : null}
      </div>
      {rootLabel === undefined ? null : (
        <div className="dsh-language-server-workspace" title={item.root} data-language-server-workspace="">
          <span className="dsh-language-server-workspace-glyph" aria-hidden="true">
            <IconFolderOutline16 size={13} />
          </span>
          <span className="dsh-language-server-root" data-language-server-root-label={rootLabel}>
            {rootLabel}
          </span>
        </div>
      )}
      {item.projectDisabled ? (
        <p className="dsh-language-detail" data-language-project-disabled-note="">
          {t('languageStatus.projectDisabledNote')}
        </p>
      ) : null}
      {progressVisible ? (
        <div
          className="dsh-language-server-progress"
          data-language-server-progress=""
          data-language-server-progress-artifact={progress.artifactId ?? ''}
          {...(progress.percent === undefined
            ? {}
            : { 'data-language-server-progress-percent': String(progress.percent) })}
        >
          {progress.percent === undefined ? null : (
            <span className="dsh-language-server-progress-track" aria-hidden="true">
              <span
                className="dsh-language-server-progress-fill"
                style={{ width: `${String(progress.percent)}%` }}
              />
            </span>
          )}
          {progress.message === undefined ? null : (
            <p className="dsh-language-server-progress-message" data-language-server-progress-message="">
              {progress.message}
            </p>
          )}
          {progress.percent === undefined ? null : (
            <p className="dsh-language-server-progress-text" data-language-server-progress-percent-label="">
              {t('languageStatus.progress', { p1: String(progress.percent) })}
            </p>
          )}
        </div>
      ) : null}
      {item.message === undefined && item.code === undefined ? null : (
        <p className="dsh-language-server-message" data-language-server-message="">
          {item.message === undefined ? null : (
            <span data-language-server-message-text="">{item.message}</span>
          )}
          {item.code === undefined ? null : (
            <code data-language-server-code="">{item.code}</code>
          )}
        </p>
      )}
      {item.logTailLines.length === 0 ? null : (
        <details className="dsh-language-log-details" data-language-server-logtail="">
          <summary>
            {t('providerSettings.logTail')} ({item.logTailLines.length})
          </summary>
          <pre className="dsh-language-log" data-language-server-logtail-text="">
            {item.logTailLines.join('\n')}
          </pre>
        </details>
      )}
      {actionError === undefined ? null : (
        <p
          className="dsh-language-action-error"
          role="alert"
          data-language-server-action-error={item.key}
        >
          {t('providerSettings.actionFailed', { p1: actionError })}
        </p>
      )}
      {logsOpen ? (
        <div className="dsh-language-server-logs" data-language-server-logs-panel={item.key}>
          {logs.loading ? (
            <p className="dsh-language-detail" role="status" data-language-server-logs-loading="">
              {t('providerSettings.logsLoading')}
            </p>
          ) : null}
          {logs.error === undefined ? null : (
            <p
              className="dsh-language-action-error"
              role="alert"
              data-language-server-logs-error={item.key}
            >
              {t('providerSettings.logsFailed', { p1: logs.error })}
            </p>
          )}
          {!logs.loading ? (
            logs.lines !== undefined && logs.lines.length > 0 ? (
              <pre className="dsh-language-log" data-language-server-logs={item.key}>
                {logs.lines.join('\n')}
              </pre>
            ) : logs.error === undefined ? (
              <p className="dsh-language-detail" data-language-server-logs-empty="">
                {t('providerSettings.logsEmpty')}
              </p>
            ) : null
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

/**
 * 弹层的挂载边界：浏览器里 portal 到 body，SSR / 无 document 时原样内联。
 *
 * 必须到 body 才能跳出右栏 `.tabCell`（`z-index: 10`）的层叠上下文；留在里面时
 * 弹层自己的 `z-index: 80` 只在该上下文内比较，会被 body 层的工作台宿主
 * （`.dsh-wb-host`，`z-index: 25`，面板 `40`）整块盖住。
 *
 * @param props - `portal` 开关与弹层子节点。
 * @returns portal 节点，或回退的内联子节点。
 */
function LanguagePopoverPortal(props: {
  readonly portal: boolean | undefined
  readonly children: ReactNode
}): ReactNode {
  if (props.portal !== true || typeof document === 'undefined') return props.children
  return createPortal(props.children, document.body)
}

/**
 * 语言服务图标条 + 当前服务弹层的纯渲染视图。
 *
 * @param props - 见 {@link LanguageServiceStatusStripViewProps}。
 * @returns 图标条；没有任何 server（entries 为空）时返回 null。
 */
export function LanguageServiceStatusStripView(
  props: LanguageServiceStatusStripViewProps,
): ReactNode {
  const { entries, onAction, onToggleLogs, onToggle } = props
  if (entries.length === 0) return null
  const taskCenterOpen = props.taskCenterOpen === true
  const active =
    props.openProviderId === undefined
      ? undefined
      : entries.find((entry) => entry.providerId === props.openProviderId)
  const popoverOpen = active !== undefined && !taskCenterOpen
  const headerTitle = active === undefined ? '' : (active.languageLabel ?? active.label)
  const singleItem =
    active !== undefined && active.items.length === 1 ? active.items[0] : undefined
  const headerLogsOpen =
    singleItem === undefined ? false : props.logs?.[singleItem.key]?.open === true
  const showProviderSubtitle =
    singleItem !== undefined &&
    active !== undefined &&
    active.languageLabel !== undefined &&
    active.languageLabel !== active.label
  const showRootCount = active !== undefined && active.items.length > 1
  const busyKey = props.busyKey
  const position = props.position
  const positionStyle: CSSProperties =
    position === undefined
      ? { right: 8, bottom: 32 }
      : {
          left: position.left,
          ...(position.top === undefined ? {} : { top: position.top }),
          ...(position.bottom === undefined ? {} : { bottom: position.bottom }),
        }
  return (
    <div
      ref={props.stripRef}
      className="dsh-task-language-strip"
      data-task-language-strip=""
      data-language-count={String(entries.length)}
    >
      {entries.map((entry) => {
        const expanded = popoverOpen && active?.providerId === entry.providerId
        const popoverId = languagePopoverIdOf(entry.providerId)
        return (
          <button
            key={entry.providerId}
            type="button"
            className={`dsh-task-language-item is-${entry.tone}`}
            title={entry.summary}
            aria-label={entry.summary}
            aria-haspopup="dialog"
            aria-expanded={expanded}
            aria-controls={expanded ? popoverId : undefined}
            data-task-language-trigger=""
            data-language-provider={entry.providerId}
            data-language-state={entry.state}
            data-language-tone={entry.tone}
            data-language-icon={entry.iconKind ?? 'code'}
            onClick={(event) => {
              onToggle?.(entry.providerId, event.currentTarget)
            }}
          >
            <span
              className="dsh-task-language-glyph"
              aria-hidden="true"
              data-language-icon={entry.iconKind ?? 'code'}
            >
              <LanguageIcon kind={entry.iconKind} size={15} />
            </span>
            {entry.indicator === 'spinner' ? (
              <svg
                className="dsh-task-language-ring"
                viewBox="0 0 24 24"
                aria-hidden="true"
                data-task-language-ring=""
              >
                <circle className="dsh-task-language-ring-track" cx="12" cy="12" r="10" />
                <path className="dsh-task-language-ring-arc" d="M12 2a10 10 0 0 1 10 10" />
              </svg>
            ) : (
              <Indicator indicator={entry.indicator} />
            )}
          </button>
        )
      })}
      {popoverOpen && active !== undefined ? (
        <LanguagePopoverPortal portal={props.portalPopover}>
          <div
            ref={props.popoverRef}
            id={languagePopoverIdOf(active.providerId)}
            className="dsh-language-popover is-servers"
            role="dialog"
            aria-label={active.summary}
            data-language-services-popover=""
            data-language-popover-provider={active.providerId}
            tabIndex={-1}
            style={positionStyle}
          >
            <div className="dsh-language-popover-head">
              <span
                className="dsh-language-popover-glyph"
                aria-hidden="true"
                data-language-icon={active.iconKind ?? 'code'}
              >
                <LanguageIcon kind={active.iconKind} size={15} />
              </span>
              <span className="dsh-language-popover-heading">
                <span className="dsh-language-popover-title">{headerTitle}</span>
                {showProviderSubtitle ? (
                  <span className="dsh-language-popover-subtitle" data-language-popover-provider-label="">
                    {active.label}
                  </span>
                ) : null}
              </span>
              {singleItem !== undefined ? (
                <LanguageServerActions
                  item={singleItem}
                  busy={busyKey === singleItem.key}
                  actionsDisabled={busyKey !== undefined}
                  logsOpen={headerLogsOpen}
                  onAction={onAction}
                  onToggleLogs={onToggleLogs}
                />
              ) : showRootCount ? (
                <span
                  className="dsh-language-server-count"
                  data-language-root-count={String(active.rootCount)}
                  title={String(active.rootCount)}
                >
                  {active.rootCount}
                </span>
              ) : null}
            </div>
            <div className="dsh-language-popover-body">
              {props.stale === true ? (
                <p className="dsh-language-stale" role="status" data-language-stale-note="">
                  {t('languageStatus.stale')}
                </p>
              ) : null}
              {props.error === undefined ? null : (
                <p className="dsh-language-action-error" role="status" data-language-status-error="">
                  {t('languageStatus.unavailable', { p1: props.error })}
                </p>
              )}
              <ul className="dsh-language-server-list" data-language-server-list="">
                {active.items.map((item) => {
                  const logs = props.logs?.[item.key]
                  return (
                    <LanguageServerRow
                      key={item.key}
                      item={item}
                      busy={busyKey === item.key}
                      actionsDisabled={busyKey !== undefined}
                      actionError={props.actionErrors?.[item.key]}
                      logs={logs}
                      showRowHeader={active.items.length > 1}
                      onAction={onAction}
                      onToggleLogs={onToggleLogs}
                    />
                  )
                })}
              </ul>
            </div>
          </div>
        </LanguagePopoverPortal>
      ) : null}
    </div>
  )
}
