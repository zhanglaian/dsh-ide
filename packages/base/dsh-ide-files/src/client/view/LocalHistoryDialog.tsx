/**
 * **本地历史**弹窗：列出当前文件的历史版本、只读预览 / 与当前文本比较差异、
 * 确认后恢复。
 *
 * 结构分两层：
 * - `LocalHistoryView` 是纯展示组件（无 effect / 无 portal），SSR 与单测直接渲染；
 * - `LocalHistoryDialog` 管数据加载、竞态取消、确认态与恢复后的编辑器刷新。
 *
 * 恢复成功后调用 `onRestored()`（`FileViewer` 里是 `actions.reload`）让编辑器
 * 经正常读取链路重载磁盘内容；同时静默刷新历史列表，新产生的「恢复前备份」
 * 条目会立刻出现。所有文案走 `t()`，不依赖文件名扩展名或语言服务。
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import { createPortal } from 'react-dom'
import { IconClockOutlineMedium, IconCloseOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { FilesHistoryEntry, FilesHistorySnapshot } from '../../contract.js'
import { listHistory, readHistory, restoreHistory } from '../api.js'
import { t } from '../locale/index.js'
import {
  computeLineDiff,
  formatHistoryBytes,
  formatHistoryTime,
  historyLoadError,
  historyReasonLabel,
  historyRestoreError,
} from './local-history.js'
import { Spinner, TextButton } from './ui.js'

/** 列表加载状态。 */
export type HistoryListStatus = 'loading' | 'ready' | 'error'

/** 选中快照的加载状态。 */
export type HistorySnapshotStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 详情区页签。 */
export type HistoryDetailTab = 'diff' | 'content'

/** 纯展示组件的 props。 */
export interface LocalHistoryViewProps {
  /** 当前文件相对路径（标题里显示）。 */
  readonly path: string
  /** 当前编辑器文本（用于和选中快照做差异）。 */
  readonly currentText: string
  readonly entries: readonly FilesHistoryEntry[]
  readonly listStatus: HistoryListStatus
  readonly listError: string | undefined
  readonly selectedId: string | undefined
  readonly snapshot: FilesHistorySnapshot | undefined
  readonly snapshotStatus: HistorySnapshotStatus
  readonly snapshotError: string | undefined
  readonly detailTab: HistoryDetailTab
  /** 是否正在显示"确认恢复"区。 */
  readonly confirming: boolean
  /** 恢复请求是否在途。 */
  readonly restoring: boolean
  readonly restoreError: string | undefined
  /** 最近一次恢复是否成功（成功横幅）。 */
  readonly restored: boolean
  readonly titleId: string | undefined
  readonly dialogRef?: Ref<HTMLDivElement> | undefined
  readonly onClose: () => void
  readonly onRetryList: () => void
  readonly onSelect: (id: string) => void
  readonly onDetailTab: (tab: HistoryDetailTab) => void
  readonly onRetrySnapshot: () => void
  readonly onRequestRestore: () => void
  readonly onConfirmRestore: () => void
  readonly onCancelRestore: () => void
}

/** 当前文本相对历史版本的差异面板。 */
function DiffPanel({ before, after }: { readonly before: string; readonly after: string }): ReactNode {
  const diff = computeLineDiff(before, after)
  if (diff.added === 0 && diff.removed === 0) {
    return (
      <div className="dsh-files-history-diff-empty" data-files-history-diff-empty="">
        {t('history.diff.empty')}
      </div>
    )
  }
  return (
    <div className="dsh-files-history-diff-wrap">
      <div className="dsh-files-history-diff-summary">
        {t('history.diff.summary', { added: diff.added, removed: diff.removed })}
      </div>
      <div
        className="dsh-files-history-diff"
        role="region"
        aria-label={t('history.diff.label')}
        tabIndex={0}
      >
        {diff.rows.map((row, index) => {
          if (row.kind === 'gap') {
            return (
              <div
                key={`gap-${String(index)}`}
                className="dsh-files-history-diff-row is-gap"
                aria-hidden="true"
              >
                {row.text}
              </div>
            )
          }
          const sign = row.kind === 'added' ? '+' : row.kind === 'removed' ? '-' : ' '
          return (
            <div
              key={`row-${String(index)}`}
              className={`dsh-files-history-diff-row is-${row.kind}`}
              data-history-diff-kind={row.kind}
            >
              <span className="dsh-files-history-diff-no">{row.oldLine ?? ''}</span>
              <span className="dsh-files-history-diff-no">{row.newLine ?? ''}</span>
              <span className="dsh-files-history-diff-sign" aria-hidden="true">
                {sign}
              </span>
              <span className="dsh-files-history-diff-text">{row.text}</span>
            </div>
          )
        })}
      </div>
      {diff.truncated ? (
        <div className="dsh-files-history-diff-note">
          {t('history.diff.truncated', { shown: diff.rows.length, total: diff.totalRows })}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 本地历史弹窗的纯展示部分（SSR 可渲染）。
 *
 * @param props - 见 {@link LocalHistoryViewProps}。
 * @returns 对话框卡片（不含背板 / portal）。
 */
export function LocalHistoryView({
  path,
  currentText,
  entries,
  listStatus,
  listError,
  selectedId,
  snapshot,
  snapshotStatus,
  snapshotError,
  detailTab,
  confirming,
  restoring,
  restoreError,
  restored,
  titleId,
  dialogRef,
  onClose,
  onRetryList,
  onSelect,
  onDetailTab,
  onRetrySnapshot,
  onRequestRestore,
  onConfirmRestore,
  onCancelRestore,
}: LocalHistoryViewProps): ReactNode {
  let detail: ReactNode
  if (selectedId === undefined) {
    detail = (
      <div className="dsh-files-history-detail-state" data-files-history-detail="placeholder">
        {t('history.detail.placeholder')}
      </div>
    )
  } else if (snapshotStatus === 'loading') {
    detail = (
      <div className="dsh-files-history-detail-state" data-files-history-detail="loading">
        <Spinner />
        <span>{t('history.detail.loading')}</span>
      </div>
    )
  } else if (snapshotStatus === 'error') {
    detail = (
      <div className="dsh-files-history-detail-state" role="alert" data-files-history-detail="error">
        <p className="dsh-files-error">
          {snapshotError ?? t('history.error.corrupt')}
        </p>
        <TextButton label={t('common.retry')} onClick={onRetrySnapshot}>
          {t('common.retry')}
        </TextButton>
      </div>
    )
  } else if (snapshot === undefined) {
    detail = (
      <div className="dsh-files-history-detail-state" data-files-history-detail="placeholder">
        {t('history.detail.placeholder')}
      </div>
    )
  } else {
    detail = (
      <>
        <div className="dsh-files-history-detail-head">
          <div className="dsh-files-history-detail-meta">
            <span className="dsh-files-history-detail-time">
              {formatHistoryTime(snapshot.recordedAt)}
            </span>
            <span className="dsh-files-muted">
              {t('history.entry.summary', {
                size: formatHistoryBytes(snapshot.bytes),
                hash: snapshot.sha256.slice(0, 8),
              })}{' '}
              · {historyReasonLabel(snapshot.reason)}
            </span>
          </div>
          <div className="dsh-files-history-detail-actions">
            <div
              className="dsh-files-history-tabs"
              role="tablist"
              aria-label={t('history.title')}
            >
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === 'diff'}
                className={
                  detailTab === 'diff'
                    ? 'dsh-files-history-tab is-active'
                    : 'dsh-files-history-tab'
                }
                data-history-tab="diff"
                onClick={() => {
                  onDetailTab('diff')
                }}
              >
                {t('history.tab.diff')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={detailTab === 'content'}
                className={
                  detailTab === 'content'
                    ? 'dsh-files-history-tab is-active'
                    : 'dsh-files-history-tab'
                }
                data-history-tab="content"
                onClick={() => {
                  onDetailTab('content')
                }}
              >
                {t('history.tab.content')}
              </button>
            </div>
            <button
              type="button"
              className="dsh-files-btn dsh-files-history-restore"
              data-history-restore=""
              disabled={restoring || confirming}
              onClick={onRequestRestore}
            >
              {t('history.restore')}
            </button>
          </div>
        </div>
        {restored ? (
          <div className="dsh-files-history-status is-success" role="status">
            {t('history.restore.done')}
          </div>
        ) : null}
        {restoreError === undefined ? null : (
          <div className="dsh-files-history-status is-error" role="alert">
            {restoreError}
          </div>
        )}
        {confirming ? (
          <div
            className="dsh-files-history-confirm"
            role="alertdialog"
            aria-label={t('history.restore.confirmTitle')}
          >
            <p className="dsh-files-history-confirm-title">
              {t('history.restore.confirmTitle')}
            </p>
            <p className="dsh-files-history-confirm-body">
              {t('history.restore.confirmBody')}
            </p>
            <div className="dsh-files-history-confirm-actions">
              <button
                type="button"
                className="dsh-files-btn"
                data-history-cancel-restore=""
                disabled={restoring}
                onClick={onCancelRestore}
              >
                {t('history.restore.cancel')}
              </button>
              <button
                type="button"
                className="dsh-files-btn is-primary"
                data-history-confirm-restore=""
                disabled={restoring}
                onClick={onConfirmRestore}
              >
                {restoring ? t('history.restore.restoring') : t('history.restore.confirm')}
              </button>
            </div>
          </div>
        ) : null}
        {detailTab === 'diff' ? (
          <DiffPanel before={snapshot.content} after={currentText} />
        ) : (
          <div className="dsh-files-history-content">
            {snapshot.content === '' ? (
              <div className="dsh-files-history-diff-empty">{t('history.content.empty')}</div>
            ) : (
              <pre
                className="dsh-files-history-preview"
                tabIndex={0}
                aria-label={t('history.content.label')}
              >
                {snapshot.content}
              </pre>
            )}
          </div>
        )}
      </>
    )
  }

  return (
    <div
      ref={dialogRef}
      className="dsh-files-dialog dsh-files-history-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return
        const nodes = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
          ),
        ]
        const first = nodes[0]
        const last = nodes[nodes.length - 1]
        if (first === undefined || last === undefined) return
        if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }}
    >
      <div className="dsh-files-history-head">
        <span className="dsh-files-history-mark" aria-hidden="true">
          <IconClockOutlineMedium size={18} />
        </span>
        <div className="dsh-files-history-heading">
          <h3 id={titleId}>{t('history.title')}</h3>
          <span className="dsh-files-history-file" title={path}>
            {path}
          </span>
        </div>
        <button
          type="button"
          className="dsh-files-icon dsh-files-history-close"
          aria-label={t('common.close')}
          title={t('common.close')}
          disabled={restoring}
          data-history-close=""
          onClick={onClose}
        >
          <IconCloseOutlineMedium size={14} />
        </button>
      </div>
      {listStatus === 'loading' ? (
        <div className="dsh-files-history-state" data-files-history-state="loading">
          <Spinner />
          <p>{t('history.loading')}</p>
        </div>
      ) : listStatus === 'error' ? (
        <div className="dsh-files-history-state" data-files-history-state="error" role="alert">
          <p className="dsh-files-error">{listError ?? t('history.error.unavailable')}</p>
          <TextButton label={t('common.retry')} onClick={onRetryList}>
            {t('common.retry')}
          </TextButton>
        </div>
      ) : entries.length === 0 ? (
        <div className="dsh-files-history-state" data-files-history-state="empty">
          <p>{t('history.empty')}</p>
          <p className="dsh-files-muted">{t('history.empty.hint')}</p>
        </div>
      ) : (
        <div className="dsh-files-history-body">
          <div
            className="dsh-files-history-list"
            role="listbox"
            aria-label={t('history.listLabel')}
          >
            {entries.map((entry) => {
              const selected = entry.id === selectedId
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={restoring}
                  className={
                    selected
                      ? 'dsh-files-history-entry is-selected'
                      : 'dsh-files-history-entry'
                  }
                  data-history-id={entry.id}
                  onClick={() => {
                    onSelect(entry.id)
                  }}
                >
                  <span className="dsh-files-history-entry-time">
                    {formatHistoryTime(entry.recordedAt)}
                  </span>
                  <span className="dsh-files-history-entry-summary">
                    {t('history.entry.summary', {
                      size: formatHistoryBytes(entry.bytes),
                      hash: entry.sha256.slice(0, 8),
                    })}
                  </span>
                  <span className="dsh-files-history-entry-reason">
                    {historyReasonLabel(entry.reason)}
                  </span>
                </button>
              )
            })}
          </div>
          <div className="dsh-files-history-detail">{detail}</div>
        </div>
      )}
    </div>
  )
}

/** 容器组件的 props。 */
export interface LocalHistoryDialogProps {
  readonly sessionId: string
  readonly path: string
  /** 当前编辑器文本（未保存的改动也算"当前"）。 */
  readonly currentText: string
  readonly onClose: () => void
  /** 恢复成功后刷新编辑器（通常是 `actions.reload`）。 */
  readonly onRestored: () => void
}

/**
 * 本地历史弹窗（带数据加载 / 恢复 / focus 管理）。
 *
 * @param props - 见 {@link LocalHistoryDialogProps}。
 * @returns portal 到 `document.body` 的对话框。
 */
export function LocalHistoryDialog({
  sessionId,
  path,
  currentText,
  onClose,
  onRestored,
}: LocalHistoryDialogProps): ReactNode {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const [entries, setEntries] = useState<readonly FilesHistoryEntry[]>([])
  const [listStatus, setListStatus] = useState<HistoryListStatus>('loading')
  const [listError, setListError] = useState<string | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
  const [snapshot, setSnapshot] = useState<FilesHistorySnapshot | undefined>(undefined)
  const [snapshotStatus, setSnapshotStatus] = useState<HistorySnapshotStatus>('idle')
  const [snapshotError, setSnapshotError] = useState<string | undefined>(undefined)
  const [snapshotAttempt, setSnapshotAttempt] = useState(0)
  const [detailTab, setDetailTab] = useState<HistoryDetailTab>('diff')
  const [confirming, setConfirming] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState<string | undefined>(undefined)
  const [restored, setRestored] = useState(false)
  const listToken = useRef(0)
  const snapshotToken = useRef(0)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const restoringRef = useRef(restoring)
  restoringRef.current = restoring

  const requestList = useCallback(
    (silent: boolean): void => {
      const token = ++listToken.current
      if (!silent) {
        setListStatus('loading')
        setListError(undefined)
      }
      void listHistory(sessionId, path)
        .then((result) => {
          if (token !== listToken.current) return
          setEntries(result.entries)
          setListStatus('ready')
          setListError(undefined)
          setSelectedId((previous) => {
            if (previous !== undefined && result.entries.some((entry) => entry.id === previous)) {
              return previous
            }
            return result.entries[0]?.id
          })
        })
        .catch((error: unknown) => {
          if (token !== listToken.current) return
          setEntries([])
          setSelectedId(undefined)
          setListStatus('error')
          setListError(historyLoadError(error))
        })
    },
    [sessionId, path],
  )

  // 打开 / 换文件：清空状态后加载列表。清理时让在途响应失效。
  useEffect(() => {
    setEntries([])
    setSelectedId(undefined)
    setSnapshot(undefined)
    setSnapshotStatus('idle')
    setSnapshotError(undefined)
    setDetailTab('diff')
    setConfirming(false)
    setRestoring(false)
    setRestoreError(undefined)
    setRestored(false)
    setSnapshotAttempt(0)
    requestList(false)
    return () => {
      listToken.current += 1
      snapshotToken.current += 1
    }
  }, [requestList])

  // 选中的历史版本 → 读快照。
  useEffect(() => {
    const token = ++snapshotToken.current
    setConfirming(false)
    setRestoreError(undefined)
    setRestored(false)
    if (selectedId === undefined) {
      setSnapshot(undefined)
      setSnapshotStatus('idle')
      setSnapshotError(undefined)
      return undefined
    }
    setSnapshot(undefined)
    setSnapshotStatus('loading')
    setSnapshotError(undefined)
    void readHistory(sessionId, path, selectedId)
      .then((result) => {
        if (token !== snapshotToken.current) return
        setSnapshot(result)
        setSnapshotStatus('ready')
      })
      .catch((error: unknown) => {
        if (token !== snapshotToken.current) return
        setSnapshot(undefined)
        setSnapshotStatus('error')
        setSnapshotError(historyLoadError(error))
      })
    return () => {
      snapshotToken.current += 1
    }
  }, [sessionId, path, selectedId, snapshotAttempt])

  // 打开时把焦点交给对话框，关闭时还回去；Esc 关闭（恢复中不关）。
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialogRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || restoringRef.current) return
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      previous?.focus()
    }
  }, [])

  const close = useCallback((): void => {
    if (!restoring) onClose()
  }, [restoring, onClose])

  const selectEntry = useCallback(
    (id: string): void => {
      setDetailTab('diff')
      if (id === selectedId) {
        if (snapshotStatus === 'error') setSnapshotAttempt((value) => value + 1)
        return
      }
      setSelectedId(id)
    },
    [selectedId, snapshotStatus],
  )

  const requestRestore = useCallback((): void => {
    setConfirming(true)
    setRestoreError(undefined)
    setRestored(false)
  }, [])

  const cancelRestore = useCallback((): void => {
    if (!restoring) setConfirming(false)
  }, [restoring])

  const confirmRestore = useCallback((): void => {
    if (restoring || !confirming || selectedId === undefined || snapshot === undefined) return
    setRestoring(true)
    setRestoreError(undefined)
    void restoreHistory(sessionId, path, selectedId)
      .then(() => {
        setRestoring(false)
        setConfirming(false)
        setRestored(true)
        onRestored()
        requestList(true)
      })
      .catch((error: unknown) => {
        setRestoring(false)
        setConfirming(false)
        setRestoreError(historyRestoreError(error))
      })
  }, [restoring, confirming, selectedId, snapshot, sessionId, path, onRestored, requestList])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      className="dsh-files-dialog-backdrop"
      data-files-history-dialog=""
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <LocalHistoryView
        path={path}
        currentText={currentText}
        entries={entries}
        listStatus={listStatus}
        listError={listError}
        selectedId={selectedId}
        snapshot={snapshot}
        snapshotStatus={snapshotStatus}
        snapshotError={snapshotError}
        detailTab={detailTab}
        confirming={confirming}
        restoring={restoring}
        restoreError={restoreError}
        restored={restored}
        titleId={titleId}
        dialogRef={dialogRef}
        onClose={close}
        onRetryList={() => {
          requestList(false)
        }}
        onSelect={selectEntry}
        onDetailTab={setDetailTab}
        onRetrySnapshot={() => {
          setSnapshotAttempt((value) => value + 1)
        }}
        onRequestRestore={requestRestore}
        onConfirmRestore={confirmRestore}
        onCancelRestore={cancelRestore}
      />
    </div>,
    document.body,
  )
}
