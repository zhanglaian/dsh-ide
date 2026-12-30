/**
 * **关页签前的"有未保存的改动"对话框**。
 *
 * ## 为什么不是 `window.confirm`
 *
 * 以前这里调浏览器原生的 `confirm()`，换来三个毛病：样式完全不受主题控制（深色界面里
 * 一块刺眼的白）、阻塞渲染进程（对话区正在流式输出时会卡住）、标题是页面标题
 * （"dsh remote"）而不是文件。用户原话："不要使用浏览器默认的太丑了"。
 *
 * ## 三个选项，和 VSCode 一样
 *
 * - **保存并关闭**：先写盘，写成功才关。保存失败（版本冲突 / 宿主报错）时**不关**，
 *   对话框退场，文件上方的冲突条接手说明 —— 失败还照关就是把改动丢了。
 * - **丢弃并关闭**：不写盘，直接关。
 * - **继续编辑**：什么都不做。
 *
 * 保存入口不一定存在（比如文档还没载入完），那时只给"丢弃 / 继续编辑"。
 *
 * ## 交互细节
 *
 * - 焦点进对话框、关掉后还给原来的元素（`autoFocus` 会把焦点丢到 `body`）；
 * - `Esc` = 继续编辑，点背板 = 继续编辑；
 * - `Tab` 在对话框内部循环，不会跑到背景页面上；
 * - 保存中按钮禁用并显示"保存中…"，防连点。
 *
 * 视觉细节（实心浮层表面 / 图标块 / 发丝分隔线 / 唯一实心主按钮）见
 * `styles.ts` 的「对话框」一节 —— 这里是结构，那里是皮肤。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FileTypeIcon, IconWarningTriangleOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locale/index.js'

/** 对话框 props。 */
export interface UnsavedCloseDialogProps {
  /** 显示的文件名（页签上的那个）。 */
  readonly name: string
  /** 工作区相对路径（hover 提示 + 无障碍描述用）。 */
  readonly path: string
  /** 现在能不能保存（登记过保存入口才行）。 */
  readonly canSave: boolean
  /** 继续编辑 / 关掉对话框。 */
  readonly onCancel: () => void
  /** 丢弃改动并关闭页签。 */
  readonly onDiscard: () => void
  /** 保存并关闭；返回 `false` 表示没保存成功（对话框留在原地）。 */
  readonly onSave: () => Promise<boolean>
}

/**
 * 渲染"有未保存的改动"对话框。
 *
 * @param props - 见 {@link UnsavedCloseDialogProps}。
 * @returns 对话框（portal 到 `document.body`）。
 */
export function UnsavedCloseDialog({
  name,
  path,
  canSave,
  onCancel,
  onDiscard,
  onSave,
}: UnsavedCloseDialogProps): ReactNode {
  const titleId = useId()
  const bodyId = useId()
  const card = useRef<HTMLDivElement | null>(null)
  const saveButton = useRef<HTMLButtonElement | null>(null)
  const cancelButton = useRef<HTMLButtonElement | null>(null)
  const [busy, setBusy] = useState(false)

  /*
   * 焦点：打开先落在**主按钮**上（回车 = 保存并关闭，最接近用户点 ✕ 之后想要的
   * 结果），关掉后还给打开它的页签。
   */
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (canSave) saveButton.current?.focus()
    else cancelButton.current?.focus()
    return () => {
      previous?.focus()
    }
  }, [canSave])

  /* `Esc` 在窗口级监听：焦点万一跑到背景上也能关掉。 */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [onCancel])

  /** `Tab` / `Shift+Tab` 在对话框内部循环（模态的基本要求）。 */
  const trapTab = useCallback((event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab') return
    const nodes = [...(card.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
    if (nodes.length === 0) return
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (first === undefined || last === undefined) return
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }, [])

  /** 保存并关闭：`busy` 期间禁用所有按钮。 */
  const handleSave = useCallback(() => {
    if (busy) return
    setBusy(true)
    void onSave().finally(() => {
      setBusy(false)
    })
  }, [busy, onSave])

  return createPortal(
    <div
      className="dsh-files-dialog-backdrop"
      data-files-unsaved-dialog=""
      onMouseDown={onCancel}
      onKeyDown={trapTab}
    >
      <div
        ref={card}
        className="dsh-files-dialog is-unsaved"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onMouseDown={(event) => {
          // 点对话框内部不该当成"点背板"。
          event.stopPropagation()
        }}
      >
        <div className="dsh-files-dialog-head">
          <span className="dsh-files-dialog-mark" aria-hidden="true">
            <IconWarningTriangleOutlineMedium size={16} />
          </span>
          <h3 id={titleId}>{t('editor.dirty.title')}</h3>
        </div>
        <div id={bodyId} className="dsh-files-dialog-body">
          <span className="dsh-files-dialog-file" title={path}>
            <span className="dsh-files-dialog-file-icon" aria-hidden="true">
              <FileTypeIcon path={path} size={14} />
            </span>
            <span className="dsh-files-dialog-file-name">{name}</span>
          </span>
          <p>{t('editor.dirty.body')}</p>
        </div>
        <div className="dsh-files-dialog-foot">
          <button
            type="button"
            ref={cancelButton}
            className="dsh-files-btn is-ghost"
            data-files-unsaved-action="cancel"
            disabled={busy}
            onClick={onCancel}
          >
            {t('editor.dirty.cancel')}
          </button>
          <button
            type="button"
            className="dsh-files-btn is-outline is-danger"
            data-files-unsaved-action="discard"
            disabled={busy}
            onClick={onDiscard}
          >
            {t('editor.dirty.confirm')}
          </button>
          {canSave ? (
            <button
              type="button"
              ref={saveButton}
              className="dsh-files-btn is-primary"
              data-files-unsaved-action="save"
              disabled={busy}
              onClick={handleSave}
            >
              {busy ? t('editor.dirty.saving') : t('editor.dirty.save')}
            </button>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}
