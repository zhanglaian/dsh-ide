/**
 * 应用命令（平台快捷键）的行内编辑器（票 05）。
 *
 * 与 04 的编辑器同一套交互，区别是保存要**异步写回平台**（带 revision）：
 *
 * - 成功：重新读平台目录（父组件订阅了 `catalog`），结束录制、焦点还给改键按钮；
 * - `stale` / `write-failed` / `unreadable` / `not-ready` / `conflict`：把可读文案
 *   显示在录制面板里，**保留草稿**（preview 不清），用户可以直接再按一次保存；
 * - 越权 id 在调用平台前就被挡住（`platform.ts` 的 `savePlatformBinding`）。
 *
 * ## 为什么不用平台自带的快捷键对话框
 *
 * 平台「设置 → 快捷键」是平台包的 UI，本票边界明确不改它；这一页只通过
 * `shortcuts.edit()` 这个公开写回面工作，范围只有 devtools 自己注册的命令。
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { t } from '../../locale/index.js'
import { formatKeybinding } from '../index.js'
import type { ResolvedBinding } from '../index.js'
import {
  candidateStatus,
  captureKeyboardEvent,
  type CandidateStatus,
  type CaptureRejection,
} from './editing.js'
import {
  describePlatformShortcuts,
  platformFailureText,
  resetPlatformBinding,
  savePlatformBinding,
  type PlatformShortcutRow,
  type PlatformShortcutsBridge,
  type PlatformSaveFailure,
} from './platform.js'

/** 录制的拒绝原因 → 可读文案键（与 04 相同的一批键）。 */
const REJECTION_KEYS = {
  'alt-graph': 'keymap.record.altGraph',
  ime: 'keymap.record.ime',
  'modifier-only': 'keymap.record.modifierOnly',
  'invalid-key': 'keymap.record.invalidKey',
} as const

/**
 * 拒绝原因的文案。
 *
 * @param rejection - 拒绝原因。
 * @returns 文案。
 */
function rejectionText(rejection: CaptureRejection): string {
  return t(REJECTION_KEYS[rejection])
}

/** 应用命令行编辑器的展示层 props（受控，SSR 可测每种状态）。 */
export interface PlatformShortcutRowEditorViewProps {
  /** 这一行（平台目录投影）。 */
  readonly row: PlatformShortcutRow
  /** 设备平台（键帽文案）。 */
  readonly platform: 'macos' | 'windows' | 'linux'
  /** `idle` / `recording`。 */
  readonly phase: 'idle' | 'recording'
  /** 录制中已捕获的键。 */
  readonly preview: ResolvedBinding | undefined
  /** 录制中的拒绝原因。 */
  readonly rejection: CaptureRejection | undefined
  /** 候选冲突状态（只提示；平台写回时才是硬约束）。 */
  readonly status: CandidateStatus
  /** 保存 / 恢复失败的提示（靠近操作处）。 */
  readonly error: string | undefined
  /** 正在等平台写回（按钮禁用 + 文案「保存中…」）。 */
  readonly saving: boolean
  /** 进入录制。 */
  readonly onStart: () => void
  /** 保存（异步写回平台）。 */
  readonly onSave: () => void
  /** 取消录制（保留平台原值）。 */
  readonly onCancel: () => void
  /** 恢复平台默认键。 */
  readonly onReset: () => void
  /** 改键按钮 ref（取消 / 保存后焦点归位）。 */
  readonly editButtonRef?: RefObject<HTMLButtonElement> | undefined
  /** 录制面 ref。 */
  readonly surfaceRef?: RefObject<HTMLDivElement> | undefined
  /** 录制面板上的 Esc / 键盘处理。 */
  readonly onRecordingKeyDown?: ((event: ReactKeyboardEvent<HTMLDivElement>) => void) | undefined
  /** 录制面上的按键捕获。 */
  readonly onSurfaceKeyDown?: ((event: ReactKeyboardEvent<HTMLDivElement>) => void) | undefined
}

/**
 * 应用命令行编辑器的展示层。
 *
 * @param props - 行 / 阶段 / 预览 / 提示 / 回调。
 * @returns 操作区或录制面板。
 */
export function PlatformShortcutRowEditorView({
  row,
  platform,
  phase,
  preview,
  rejection,
  status,
  error,
  saving,
  onStart,
  onSave,
  onCancel,
  onReset,
  editButtonRef,
  surfaceRef,
  onRecordingKeyDown,
  onSurfaceKeyDown,
}: PlatformShortcutRowEditorViewProps): ReactNode {
  const hintId = useId()
  const previewKeycap = preview === undefined ? '' : formatKeybinding(preview, platform)
  /** 录制状态的一句话（aria-live 播报）。 */
  const statusText: string[] = []
  if (preview === undefined) statusText.push(t('keymap.record.waiting'))
  else statusText.push(t('keymap.record.current', { keycap: previewKeycap }))
  if (preview !== undefined && status.status === 'conflict') {
    statusText.push(t('keymap.record.conflict', { ids: status.conflicts.join(', ') }))
  }
  if (preview !== undefined && status.status === 'reserved') statusText.push(t('keymap.record.reserved'))
  if (rejection !== undefined) statusText.push(rejectionText(rejection))

  return (
    <div className="dsh-files-keymap-row-editor" data-dsh-keymap-editor={phase} data-dsh-keymap-platform="true">
      {phase === 'idle' ? (
        <div className="dsh-files-keymap-actions">
          <button
            type="button"
            className="dsh-files-keymap-action-btn"
            data-dsh-keymap-action="edit"
            onClick={onStart}
            ref={editButtonRef}
          >
            {t('keymap.action.edit')}
          </button>
          {row.modified ? (
            <button
              type="button"
              className="dsh-files-keymap-action-btn"
              data-dsh-keymap-action="reset-platform"
              title={t('keymap.platform.reset.title')}
              onClick={onReset}
            >
              {t('keymap.platform.reset')}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="dsh-files-keymap-recorder" onKeyDown={onRecordingKeyDown}>
          <div
            className="dsh-files-keymap-recorder-surface"
            tabIndex={0}
            role="group"
            aria-label={t('keymap.record.surface')}
            aria-describedby={hintId}
            ref={surfaceRef}
            onKeyDown={onSurfaceKeyDown}
          >
            {t('keymap.record.surface')}
          </div>
          <p className="dsh-files-keymap-recorder-status" role="status" aria-atomic="true">
            {statusText.join(' ')}
          </p>
          <p className="dsh-files-keymap-recorder-hint" id={hintId}>
            {t('keymap.platform.recordHint')}
          </p>
          <div className="dsh-files-keymap-actions">
            <button
              type="button"
              className="dsh-files-keymap-action-btn"
              data-dsh-keymap-action="save"
              disabled={preview === undefined || saving}
              onClick={onSave}
            >
              {saving ? t('keymap.platform.saving') : t('keymap.record.save')}
            </button>
            <button
              type="button"
              className="dsh-files-keymap-action-btn"
              data-dsh-keymap-action="cancel"
              onClick={onCancel}
            >
              {t('keymap.record.cancel')}
            </button>
          </div>
        </div>
      )}
      {error === undefined ? null : (
        <p className="dsh-files-keymap-row-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

/** 应用命令行编辑器的容器 props。 */
export interface PlatformShortcutRowEditorProps {
  /** 这一行。 */
  readonly row: PlatformShortcutRow
  /** 平台服务面（缺席时只读展示，不显示改键按钮）。 */
  readonly bridge: PlatformShortcutsBridge | undefined
  /** 设备平台。 */
  readonly platform: 'macos' | 'windows' | 'linux'
  /** 是否处于录制态（页面容器保证同时只有一行）。 */
  readonly recording: boolean
  /** 录制开始 / 结束。 */
  readonly onRecordingChange: (recording: boolean) => void
  /** 平台目录可能变了（让页面重新读）。 */
  readonly onChanged: () => void
}

/**
 * 应用命令行编辑器（容器）：录制 + 异步写回平台 + 失败保留草稿。
 *
 * @param props - 行 / 平台服务 / 录制状态 / 回调。
 * @returns 操作区或录制面板。
 */
export function PlatformShortcutRowEditor({
  row,
  bridge,
  platform,
  recording,
  onRecordingChange,
  onChanged,
}: PlatformShortcutRowEditorProps): ReactNode {
  const [preview, setPreview] = useState<ResolvedBinding | undefined>(undefined)
  const [rejection, setRejection] = useState<CaptureRejection | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)

  /** 焦点还给本行的改键按钮。 */
  const returnFocus = (): void => {
    setTimeout(() => editButtonRef.current?.focus(), 0)
  }

  // 进入录制：清空草稿 / 提示并把焦点交给录制面（每次重新进入都从干净状态开始）。
  useEffect(() => {
    if (!recording) return undefined
    setPreview(undefined)
    setRejection(undefined)
    setError(undefined)
    setSaving(false)
    const timer = setTimeout(() => surfaceRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [recording])

  /** 结束录制并归还焦点（草稿在保存失败时不会被清）。 */
  const finish = (): void => {
    setPreview(undefined)
    setRejection(undefined)
    setSaving(false)
    onRecordingChange(false)
    returnFocus()
  }

  /** 把失败结果转成可读文案（保留草稿，用户可再按保存）。 */
  const showFailure = (failure: PlatformSaveFailure, conflicts: readonly string[]): void => {
    setError(platformFailureText(failure, conflicts))
  }

  const onStart = (): void => onRecordingChange(true)

  const onSave = (): void => {
    if (preview === undefined || saving) return
    setSaving(true)
    setError(undefined)
    void savePlatformBinding(bridge, row.id, {
      code: preview.code,
      modifiers: [...preview.modifiers],
    }).then(
      (outcome) => {
        setSaving(false)
        if (outcome.ok) {
          onChanged()
          finish()
          return
        }
        // stale 时平台快照已经更新：重读目录（revision 会在下一次保存时重新取）。
        if (outcome.failure === 'stale') onChanged()
        if (outcome.failure !== undefined) showFailure(outcome.failure, outcome.conflicts)
      },
      () => {
        // savePlatformBinding 内部已兜住所有异常；这里只是最后一道保险。
        setSaving(false)
        showFailure('write-failed', [])
      },
    )
  }

  const onCancel = (): void => finish()

  const onReset = (): void => {
    setError(undefined)
    void resetPlatformBinding(bridge, row.id).then(
      (outcome) => {
        if (outcome.ok) {
          onChanged()
          return
        }
        if (outcome.failure !== undefined) showFailure(outcome.failure, outcome.conflicts)
      },
      () => showFailure('write-failed', []),
    )
    returnFocus()
  }

  /** 录制面板整体：Esc 取消。 */
  const onRecordingKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    onCancel()
  }

  /** 录制面：捕获候选（Tab / Esc 放行）。 */
  const onSurfaceKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Tab' || event.key === 'Escape') return
    const result = captureKeyboardEvent(event.nativeEvent, platform)
    if (result.kind === 'ignore') return
    event.preventDefault()
    event.stopPropagation()
    if (result.kind === 'rejected') {
      setRejection(result.reason)
      return
    }
    setPreview(result.binding)
    setRejection(undefined)
  }

  return (
    <PlatformShortcutRowEditorView
      row={row}
      platform={platform}
      phase={recording ? 'recording' : 'idle'}
      preview={preview}
      rejection={rejection}
      status={
        preview === undefined
          ? { status: 'normal', conflicts: [], issue: null }
          : candidateStatus(describePlatformShortcuts(bridge), preview)
      }
      error={error}
      saving={saving}
      onStart={onStart}
      onSave={onSave}
      onCancel={onCancel}
      onReset={onReset}
      editButtonRef={editButtonRef}
      surfaceRef={surfaceRef}
      onRecordingKeyDown={onRecordingKeyDown}
      onSurfaceKeyDown={onSurfaceKeyDown}
    />
  )
}
