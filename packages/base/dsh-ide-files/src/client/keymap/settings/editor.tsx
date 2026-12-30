/**
 * 行内键位编辑器（票 04）：录制 → 预览 → 保存 / 取消；清除（屏蔽）；恢复默认。
 *
 * ## 交互流（键盘也能走完）
 *
 * 1. 行尾「改键」按钮（`data-dsh-keymap-action="edit"`）→ 进入录制；
 * 2. 录制区自动获得焦点：「按下新的组合键」。按任意组合即预览（键帽实时显示，
 *    并校验平台冲突 / 浏览器保留 —— **只提示不阻止**）；只按修饰键 / AltGraph /
 *    输入法组合态 / 无效物理键给可读提示；
 * 3. Tab 到「保存」→ Enter 落盘（`applyKeymapBinding` → 注册表即时生效）；
 *    Esc（任意位置）或「取消」退出并**把焦点还给本行的改键按钮**；
 * 4. 「清除（屏蔽）」把该行设为 `null`：默认键仍被分派器吞掉但什么都不执行；
 * 5. 「恢复默认」删掉这条 patch，回到 IDEA 模板值。
 *
 * ## 为什么把录制面做成一个可聚焦的 div，而不是挂 document 监听
 *
 * 挂 document 会把搜索框、页签条、其它按钮的按键一起吃掉（用户还没录完就改了
 * 别处）。录制面自己收键，范围明确；Tab / Esc 留给按钮与取消，录音之外的一切
 * 行为都不受影响。
 *
 * ## 为什么保存失败还保留改动
 *
 * 见 `editing.ts`：`localStorage` 写失败时改动仍装进注册表（本次会话可用），
 * 行内用 `role="alert"` 说明「只在本次会话生效」。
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
import { formatKeybinding } from '../index.js'
import { t } from '../../locale/index.js'
import type {
  KeyBinding,
  KeymapRegistry,
  KeymapRow,
  KeymapRowSource,
  ResolvedBinding,
  ShortcutPlatform,
} from '../index.js'
import {
  applyKeymapBinding,
  candidateStatus,
  captureKeyboardEvent,
  type CandidateStatus,
  type CaptureRejection,
} from './editing.js'
import type { DescribeBinding } from './model.js'

/** 录制面板里一句话的 props（展示层）。 */
export interface KeymapRowEditorViewProps {
  /** 该行当前的来源（决定显示哪些按钮）。 */
  readonly source: KeymapRowSource
  /** 设备平台（键帽文案）。 */
  readonly platform: ShortcutPlatform
  /** `idle`：只显示操作按钮；`recording`：显示录制面板。 */
  readonly phase: 'idle' | 'recording'
  /** 录制中已捕获的键。 */
  readonly preview: ResolvedBinding | undefined
  /** 录制中的拒绝原因。 */
  readonly rejection: CaptureRejection | undefined
  /** 候选组合的冲突状态（只提示）。 */
  readonly status: CandidateStatus
  /** 保存 / 恢复失败的提示（靠近操作处）。 */
  readonly error: string | undefined
  /** 进入录制。 */
  readonly onStart: () => void
  /** 保存当前预览。 */
  readonly onSave: () => void
  /** 取消录制。 */
  readonly onCancel: () => void
  /** 清除（屏蔽）这一行。 */
  readonly onClear: () => void
  /** 恢复这一行的默认键。 */
  readonly onReset: () => void
  /** 改键按钮 ref（取消 / 保存后焦点还给它）。 */
  readonly editButtonRef?: RefObject<HTMLButtonElement> | undefined
  /** 录制面 ref（进入录制时聚焦它）。 */
  readonly surfaceRef?: RefObject<HTMLDivElement> | undefined
  /** 录制面板的按键处理（Esc 取消；其余交给录制面本身）。 */
  readonly onRecordingKeyDown?: ((event: ReactKeyboardEvent<HTMLDivElement>) => void) | undefined
  /** 录制面上捕获按键。 */
  readonly onSurfaceKeyDown?: ((event: ReactKeyboardEvent<HTMLDivElement>) => void) | undefined
}

/** 录制的拒绝原因 → 可读文案键。 */
const REJECTION_KEYS = {
  'alt-graph': 'keymap.record.altGraph',
  ime: 'keymap.record.ime',
  'modifier-only': 'keymap.record.modifierOnly',
  'invalid-key': 'keymap.record.invalidKey',
} as const

/**
 * 输入法组合态等拒绝原因的文案。
 *
 * @param rejection - 拒绝原因。
 * @returns 文案。
 */
function rejectionText(rejection: CaptureRejection): string {
  return t(REJECTION_KEYS[rejection])
}

/** 一个操作按钮。 */
interface RowActionProps {
  /** `data-dsh-keymap-action` 的值（测试与焦点归位用）。 */
  readonly action: 'edit' | 'save' | 'cancel' | 'clear' | 'reset'
  /** 可见文字。 */
  readonly label: string
  /** 悬停说明。 */
  readonly title?: string | undefined
  /** 是否禁用。 */
  readonly disabled?: boolean | undefined
  /** 点击。 */
  readonly onClick: () => void
  /** 可选的元素 ref。 */
  readonly buttonRef?: RefObject<HTMLButtonElement> | undefined
}

/**
 * 行内操作按钮。
 *
 * @param props - 按钮定义。
 * @returns 按钮。
 */
function RowAction({ action, label, title, disabled, onClick, buttonRef }: RowActionProps): ReactNode {
  return (
    <button
      type="button"
      className="dsh-files-keymap-action-btn"
      data-dsh-keymap-action={action}
      title={title}
      disabled={disabled}
      onClick={onClick}
      ref={buttonRef}
    >
      {label}
    </button>
  )
}

/**
 * 行内编辑器的**展示层**（受控：SSR 可直接渲染每种状态）。
 *
 * @param props - 来源 / 阶段 / 预览 / 提示 / 回调。
 * @returns 行尾操作区或录制面板。
 */
export function KeymapRowEditorView({
  source,
  platform,
  phase,
  preview,
  rejection,
  status,
  error,
  onStart,
  onSave,
  onCancel,
  onClear,
  onReset,
  editButtonRef,
  surfaceRef,
  onRecordingKeyDown,
  onSurfaceKeyDown,
}: KeymapRowEditorViewProps): ReactNode {
  const hintId = useId()
  /** 清除（屏蔽）只对「默认 / 自定义」有意义：屏蔽行已经是屏蔽，未绑定行没有可吞的键。 */
  const canClear = source === 'default' || source === 'override'
  /** 单项恢复只在真的有 patch（覆盖或屏蔽）时出现。 */
  const canReset = source === 'override' || source === 'blocked'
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
    <div className="dsh-files-keymap-row-editor" data-dsh-keymap-editor={phase}>
      {phase === 'idle' ? (
        <div className="dsh-files-keymap-actions">
          <RowAction
            action="edit"
            label={t('keymap.action.edit')}
            title={t('keymap.action.edit.title')}
            onClick={onStart}
            buttonRef={editButtonRef}
          />
          {canClear ? (
            <RowAction
              action="clear"
              label={t('keymap.action.clear')}
              title={t('keymap.action.clear.title')}
              onClick={onClear}
            />
          ) : null}
          {canReset ? (
            <RowAction
              action="reset"
              label={t('keymap.action.reset')}
              title={t('keymap.action.reset.title')}
              onClick={onReset}
            />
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
            {t('keymap.record.hint')}
          </p>
          <div className="dsh-files-keymap-actions">
            <RowAction action="save" label={t('keymap.record.save')} disabled={preview === undefined} onClick={onSave} />
            <RowAction action="cancel" label={t('keymap.record.cancel')} onClick={onCancel} />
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

/** 行内编辑器的 props（容器层）。 */
export interface KeymapRowEditorProps {
  /** 这一行。 */
  readonly row: KeymapRow
  /** 注册表（与编辑器分派器同一个单例）。 */
  readonly registry: KeymapRegistry
  /** 平台候选校验（预览冲突提示用；可缺省）。 */
  readonly describe: DescribeBinding | undefined
  /** 是否处于录制态（由页面容器保证同时只有一行在录）。 */
  readonly recording: boolean
  /** 录制开始 / 结束。 */
  readonly onRecordingChange: (recording: boolean) => void
  /** 改动已写进注册表（让页面重新读 `rows()`）。 */
  readonly onChanged: () => void
}

/**
 * 行内编辑器（容器）。
 *
 * @param props - 行 / 注册表 / 录制状态 / 回调。
 * @returns 行尾操作区或录制面板。
 */
export function KeymapRowEditor({
  row,
  registry,
  describe,
  recording,
  onRecordingChange,
  onChanged,
}: KeymapRowEditorProps): ReactNode {
  const commandId = row.command.id
  const platform = registry.platform
  const [preview, setPreview] = useState<ResolvedBinding | undefined>(undefined)
  const [rejection, setRejection] = useState<CaptureRejection | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)

  /** 把焦点还给本行的「改键」按钮（取消 / 保存 / 恢复之后）。 */
  const returnFocus = (): void => {
    setTimeout(() => editButtonRef.current?.focus(), 0)
  }

  // 进入录制：清掉上一次的草稿 / 提示，并把焦点交给录制面。
  useEffect(() => {
    if (!recording) return undefined
    setPreview(undefined)
    setRejection(undefined)
    setError(undefined)
    const timer = setTimeout(() => surfaceRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [recording])

  /** 结束录制并归还焦点。 */
  const finish = (): void => {
    setPreview(undefined)
    setRejection(undefined)
    onRecordingChange(false)
    returnFocus()
  }

  /** 写一条 patch 并反馈持久化结果。 */
  const write = (binding: KeyBinding | null | undefined): void => {
    const result = applyKeymapBinding(registry, commandId, binding)
    onChanged()
    setError(result.saved ? undefined : t('keymap.save.failed'))
  }

  const onStart = (): void => onRecordingChange(true)
  const onSave = (): void => {
    if (preview === undefined) return
    write(preview)
    finish()
  }
  const onCancel = (): void => finish()
  const onClear = (): void => {
    write(null)
    returnFocus()
  }
  const onReset = (): void => {
    write(undefined)
    returnFocus()
  }

  /** 录制面板整体：Esc 取消（焦点在保存 / 取消按钮上时也有效）。 */
  const onRecordingKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    onCancel()
  }

  /**
   * 录制面：把按键录成候选。
   *
   * Tab 放行（用来走到保存 / 取消按钮）；Esc 也放行，交给外层录制面板统一取消——
   * 否则 Escape 会被录成一个候选组合，用户就再也退不出录制了。
   */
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
    <KeymapRowEditorView
      source={row.source}
      platform={platform}
      phase={recording ? 'recording' : 'idle'}
      preview={preview}
      rejection={rejection}
      status={preview === undefined ? { status: 'normal', conflicts: [], issue: null } : candidateStatus(describe, preview)}
      error={error}
      onStart={onStart}
      onSave={onSave}
      onCancel={onCancel}
      onClear={onClear}
      onReset={onReset}
      editButtonRef={editButtonRef}
      surfaceRef={surfaceRef}
      onRecordingKeyDown={onRecordingKeyDown}
      onSurfaceKeyDown={onSurfaceKeyDown}
    />
  )
}
