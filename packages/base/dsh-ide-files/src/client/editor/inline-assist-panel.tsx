/**
 * Inline Assistant 浮层的纯展示组件（SSR 可渲染，不碰 DOM / 网络 / 控制器）。
 *
 * 文案全部走 `t()`；差异行复用 `computeLineDiff` 的 `LineDiff` 形状，样式只用
 * `styles.ts` 里的 `dsh-files-inline-assist-*` 类与平台令牌。
 */
import { useId, type ReactNode, type Ref } from 'react'
import { t } from '../locale/index.js'
import {
  inlineAssistFailureText,
  type InlineAssistFailure,
} from './inline-assist-core.js'
import type { InlineAssistState } from './inline-assist-controller.js'

/** 浮层展示 props。 */
export interface InlineAssistPanelProps {
  readonly state: InlineAssistState
  readonly draft: string
  readonly onDraftChange: (value: string) => void
  readonly onGenerate: () => void
  readonly onApply: () => void
  readonly onCancel: () => void
  readonly inputRef?: Ref<HTMLInputElement> | undefined
}

/**
 * 渲染 Inline Assistant 浮层内容。
 *
 * @param props - 状态、输入与回调。
 * @returns 浮层面板。
 */
export function InlineAssistPanel({
  state,
  draft,
  onDraftChange,
  onGenerate,
  onApply,
  onCancel,
  inputRef,
}: InlineAssistPanelProps): ReactNode {
  const inputId = useId()
  const busy = state.phase === 'generating' || state.phase === 'applying'
  const showPrompt = state.phase === 'prompt' || state.phase === 'generating' || state.phase === 'error'
  const showPreview = state.phase === 'preview' || state.phase === 'applying'
  const saveFailed = state.phase === 'save-failed'
  const diff = state.diff
  const noChange = diff !== undefined && diff.added === 0 && diff.removed === 0
  const failure = state.failure as InlineAssistFailure | undefined
  const errorText = failure === undefined ? undefined : inlineAssistFailureText(failure)
  return (
    <div
      className="dsh-files-inline-assist"
      role="dialog"
      aria-label={t('inlineAssist.title')}
      data-inline-assist-phase={state.phase}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        onCancel()
      }}
    >
      <div className="dsh-files-inline-assist-head">
        <span className="dsh-files-inline-assist-title">{t('inlineAssist.title')}</span>
        <span className="dsh-files-inline-assist-spacer" />
        <button
          type="button"
          className="dsh-files-inline-assist-close"
          aria-label={t('inlineAssist.close')}
          title={t('inlineAssist.close')}
          disabled={state.phase === 'applying'}
          onClick={onCancel}
        >
          ×
        </button>
      </div>

      {errorText !== undefined ? (
        <p className="dsh-files-inline-assist-error" role="alert">
          {errorText}
        </p>
      ) : null}

      {showPrompt ? (
        <form
          className="dsh-files-inline-assist-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (busy) return
            onGenerate()
          }}
        >
          <label className="dsh-files-inline-assist-label" htmlFor={inputId}>
            {t('inlineAssist.promptLabel')}
          </label>
          <input
            id={inputId}
            ref={inputRef}
            className="dsh-files-inline-assist-input"
            type="text"
            value={draft}
            placeholder={t('inlineAssist.promptPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            aria-label={t('inlineAssist.promptLabel')}
            onChange={(event) => onDraftChange(event.target.value)}
          />
          <p className="dsh-files-inline-assist-hint">{t('inlineAssist.promptHint')}</p>
          <div className="dsh-files-inline-assist-actions">
            {state.phase === 'generating' ? (
              <span className="dsh-files-inline-assist-busy" role="status">
                <span className="dsh-files-spinner" aria-hidden="true" />
                {t('inlineAssist.generating')}
              </span>
            ) : null}
            <span className="dsh-files-inline-assist-spacer" />
            <button
              type="button"
              className="dsh-files-inline-assist-button"
              onClick={onCancel}
            >
              {t('inlineAssist.cancel')}
            </button>
            <button
              type="submit"
              className="dsh-files-inline-assist-button is-primary"
              disabled={busy || draft.trim() === ''}
            >
              {state.phase === 'generating'
                ? t('inlineAssist.generating')
                : state.phase === 'error' && state.instruction !== ''
                  ? t('inlineAssist.regenerate')
                  : t('inlineAssist.generate')}
            </button>
          </div>
        </form>
      ) : null}

      {showPreview ? (
        <div className="dsh-files-inline-assist-preview">
          <div className="dsh-files-inline-assist-preview-head">
            <span>{t('inlineAssist.previewTitle')}</span>
            {diff === undefined ? null : (
              <span className="dsh-files-inline-assist-summary">
                {t('inlineAssist.previewSummary', { added: diff.added, removed: diff.removed })}
              </span>
            )}
          </div>
          {diff === undefined || noChange ? (
            <div className="dsh-files-inline-assist-diff-empty">{t('inlineAssist.previewEmpty')}</div>
          ) : (
            <div
              className="dsh-files-inline-assist-diff"
              role="region"
              aria-label={t('inlineAssist.diffLabel')}
              tabIndex={0}
            >
              {diff.rows.map((row, index) => {
                if (row.kind === 'gap') {
                  return (
                    <div
                      key={`gap-${String(index)}`}
                      className="dsh-files-inline-assist-diff-row is-gap"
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
                    className={`dsh-files-inline-assist-diff-row is-${row.kind}`}
                    data-inline-assist-diff-kind={row.kind}
                  >
                    <span className="dsh-files-inline-assist-diff-no">{row.oldLine ?? ''}</span>
                    <span className="dsh-files-inline-assist-diff-no">{row.newLine ?? ''}</span>
                    <span className="dsh-files-inline-assist-diff-sign" aria-hidden="true">
                      {sign}
                    </span>
                    <span className="dsh-files-inline-assist-diff-text">{row.text}</span>
                  </div>
                )
              })}
            </div>
          )}
          {diff !== undefined && diff.truncated ? (
            <div className="dsh-files-inline-assist-diff-note">
              {t('inlineAssist.previewTruncated', { shown: diff.rows.length, total: diff.totalRows })}
            </div>
          ) : null}
          <div className="dsh-files-inline-assist-actions">
            {state.phase === 'applying' ? (
              <span className="dsh-files-inline-assist-busy" role="status">
                <span className="dsh-files-spinner" aria-hidden="true" />
                {t('inlineAssist.applying')}
              </span>
            ) : null}
            <span className="dsh-files-inline-assist-spacer" />
            <button
              type="button"
              className="dsh-files-inline-assist-button"
              disabled={state.phase === 'applying'}
              onClick={onCancel}
            >
              {t('inlineAssist.cancel')}
            </button>
            <button
              type="button"
              className="dsh-files-inline-assist-button is-primary"
              disabled={state.phase === 'applying' || noChange}
              onClick={onApply}
            >
              {state.phase === 'applying' ? t('inlineAssist.applying') : t('inlineAssist.apply')}
            </button>
          </div>
        </div>
      ) : null}

      {saveFailed ? (
        <div className="dsh-files-inline-assist-actions">
          <span className="dsh-files-inline-assist-spacer" />
          <button type="button" className="dsh-files-inline-assist-button" onClick={onCancel}>
            {t('inlineAssist.close')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
