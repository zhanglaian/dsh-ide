/**
 * 「查看断点」浮层（票 06 从 `services-pane.tsx` 抽出；票 07 的 10px 圆点跟随）。
 *
 * 断点是**调试会话级**状态（不是槽位级），所以只依赖 `sessionId` 与 `debug-store`。
 * 服务窗在工具条上开关它；调试窗只有「静音断点」那颗开关（pass3 票 02 的 IDEA
 * 动作集），没有面板位置，所以不画「查看断点」（见 `SlotToolbar` 的 `breakpoints`
 * 参数与 `variant`）。
 *
 * 条件 / 命中次数 / 日志断点：
 * - 行上带「条件」「次数」「日志」徽标 + 明细；
 * - 「编辑断点条件」就地展开三个输入框：留空即清空（回到普通断点），保存走
 *   `debugUpdateBreakpoint` **原地更新**已有断点（不取消重建）；
 * - 后端拒绝（`applied:false` + `error`）照旧在行下显示原因，编辑不会被吞掉。
 */
import type { ReactNode } from 'react'
import { useState } from 'react'
import type { DebugBreakpoint } from '../../contract.js'
import {
  clearDebugBreakpoints,
  toggleDebugBreakpoint,
  updateDebugBreakpoint,
  useDebugState,
} from '../debug-store.js'
import { devT } from '../dev-text.js'
import { openSourceAt } from '../nav-action.js'

/** 断点浮层的 props。 */
export interface BreakpointsPanelProps {
  readonly sessionId: string
  /** 关掉浮层（右上角 × / 删完最后一个之后）。 */
  readonly onClose: () => void
}

/** 一行断点的稳定 key。 */
function breakpointKeyOf(breakpoint: DebugBreakpoint): string {
  return `${breakpoint.path}:${String(breakpoint.line)}`
}

/**
 * 一个断点列表浮层（IDEA 的 View Breakpoints）。
 *
 * @param props - 见 {@link BreakpointsPanelProps}。
 * @returns 浮层节点。
 */
export function BreakpointsPanel({ sessionId, onClose }: BreakpointsPanelProps): ReactNode {
  const debug = useDebugState(sessionId)
  const muted = debug.muted === true
  const [editing, setEditing] = useState<string | undefined>(undefined)
  const cancelEdit = (): void => {
    setEditing(undefined)
  }

  return (
    <div style={S.bpPanel} role="dialog" aria-label={devT('services.bp.title')} data-services-breakpoints>
      <div style={S.bpHead}>
        <span>{devT('services.bp.title')}</span>
        <span style={S.bpCount}>{debug.breakpoints.length}</span>
        <button
          type="button"
          style={S.bpClose}
          aria-label={devT('services.bp.close')}
          title={devT('services.bp.close')}
          onClick={onClose}
        >
          <span aria-hidden="true" style={S.glyph}>
            ×
          </span>
        </button>
      </div>
      <div style={S.bpList}>
        {debug.breakpoints.length === 0 ? (
          <div style={S.muted}>{devT('services.bp.empty')}</div>
        ) : (
          debug.breakpoints.map((breakpoint) => {
            const key = breakpointKeyOf(breakpoint)
            const isEditing = editing === key
            const hasCondition = breakpoint.condition !== undefined
            const hasHit = breakpoint.hitCondition !== undefined
            const hasLog = breakpoint.logMessage !== undefined
            return (
              <div key={key} style={S.bpItem} data-bp-item={key}>
                <div style={S.bpRow}>
                  <span
                    style={breakpoint.applied === false ? S.bpDotMissing : muted ? S.bpDotMuted : S.bpDot}
                    aria-hidden="true"
                  />
                  <button
                    type="button"
                    style={S.bpName}
                    title={`${breakpoint.path}:${String(breakpoint.line)}`}
                    onClick={() => {
                      onClose()
                      openSourceAt(sessionId, breakpoint.path, breakpoint.line)
                    }}
                  >
                    {shortPath(breakpoint.path)}:{breakpoint.line}
                  </button>
                  {hasCondition ? (
                    <span
                      style={S.bpBadge}
                      title={`${devT('services.bp.badgeCondition')}：${breakpoint.condition ?? ''}`}
                      data-bp-badge="condition"
                    >
                      {devT('services.bp.badgeCondition')}
                    </span>
                  ) : null}
                  {hasHit ? (
                    <span
                      style={S.bpBadge}
                      title={`${devT('services.bp.badgeHit')}：${breakpoint.hitCondition ?? ''}`}
                      data-bp-badge="hit"
                    >
                      {devT('services.bp.badgeHit')}
                    </span>
                  ) : null}
                  {hasLog ? (
                    <span
                      style={S.bpBadgeLog}
                      title={`${devT('services.bp.badgeLog')}：${breakpoint.logMessage ?? ''}`}
                      data-bp-badge="log"
                    >
                      {devT('services.bp.badgeLog')}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    style={S.bpEdit}
                    aria-label={devT('services.bp.edit')}
                    title={devT('services.bp.edit')}
                    aria-expanded={isEditing}
                    data-bp-edit
                    onClick={() => setEditing(isEditing ? undefined : key)}
                  >
                    {devT('services.bp.edit')}
                  </button>
                  <button
                    type="button"
                    style={S.bpRemove}
                    aria-label={devT('services.bp.remove')}
                    title={devT('services.bp.remove')}
                    onClick={() => {
                      if (isEditing) cancelEdit()
                      void toggleDebugBreakpoint(sessionId, breakpoint.path, breakpoint.line)
                    }}
                  >
                    <span aria-hidden="true" style={S.glyph}>
                      ×
                    </span>
                  </button>
                </div>
                {hasCondition || hasHit || hasLog ? (
                  <div style={S.bpDetail}>
                    {hasCondition ? (
                      <div style={S.bpDetailLine} title={breakpoint.condition}>
                        <span style={S.bpDetailLabel}>{devT('services.bp.badgeCondition')}</span>
                        <code style={S.bpCode}>{breakpoint.condition}</code>
                      </div>
                    ) : null}
                    {hasHit ? (
                      <div style={S.bpDetailLine} title={breakpoint.hitCondition}>
                        <span style={S.bpDetailLabel}>{devT('services.bp.badgeHit')}</span>
                        <code style={S.bpCode}>{breakpoint.hitCondition}</code>
                      </div>
                    ) : null}
                    {hasLog ? (
                      <div style={S.bpDetailLine} title={breakpoint.logMessage}>
                        <span style={S.bpDetailLabel}>{devT('services.bp.badgeLog')}</span>
                        <code style={S.bpCode}>{breakpoint.logMessage}</code>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {breakpoint.applied === false && breakpoint.error !== undefined ? (
                  <div style={S.bpError} data-bp-error>
                    {breakpoint.error}
                  </div>
                ) : null}
                {isEditing ? (
                  <BreakpointOptionsForm
                    sessionId={sessionId}
                    breakpoint={breakpoint}
                    onDone={cancelEdit}
                  />
                ) : null}
              </div>
            )
          })
        )}
      </div>
      <div style={S.bpFoot}>
        <button
          type="button"
          style={S.bpFootBtn}
          disabled={debug.breakpoints.length === 0}
          onClick={() => {
            cancelEdit()
            void clearDebugBreakpoints(sessionId)
            onClose()
          }}
        >
          {devT('services.bp.removeAll')}
        </button>
      </div>
    </div>
  )
}

/**
 * 一条断点的条件 / 命中次数 / 日志消息编辑表单（SSR 测试直接渲染它来钉住预填值）。
 *
 * 三个输入都留空 → 传 `null` 清空（回到普通断点）；只改一个字段时其它保持
 * 不变（省略字段 = 不改）。保存失败（连接问题）时把原因显示在表单里，不关闭，
 * 让用户能改了再试。
 */
export function BreakpointOptionsForm({
  sessionId,
  breakpoint,
  onDone,
}: {
  readonly sessionId: string
  readonly breakpoint: DebugBreakpoint
  readonly onDone: () => void
}): ReactNode {
  const [draftCondition, setDraftCondition] = useState(breakpoint.condition ?? '')
  const [draftHit, setDraftHit] = useState(breakpoint.hitCondition ?? '')
  const [draftLog, setDraftLog] = useState(breakpoint.logMessage ?? '')
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState<string | undefined>(undefined)

  const save = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    setEditError(undefined)
    try {
      await updateDebugBreakpoint(sessionId, breakpoint.path, breakpoint.line, {
        condition: draftCondition.trim() === '' ? null : draftCondition.trim(),
        hitCondition: draftHit.trim() === '' ? null : draftHit.trim(),
        logMessage: draftLog.trim() === '' ? null : draftLog,
      })
      onDone()
    } catch (cause) {
      setEditError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      style={S.bpEditor}
      data-bp-editor
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      <label style={S.bpField}>
        <span style={S.bpFieldLabel}>{devT('services.bp.conditionLabel')}</span>
        <input
          style={S.bpInput}
          value={draftCondition}
          placeholder={devT('services.bp.conditionPlaceholder')}
          aria-label={devT('services.bp.conditionLabel')}
          data-bp-condition
          disabled={saving}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setDraftCondition(event.target.value)}
        />
      </label>
      <label style={S.bpField}>
        <span style={S.bpFieldLabel}>{devT('services.bp.hitLabel')}</span>
        <input
          style={S.bpInput}
          value={draftHit}
          placeholder={devT('services.bp.hitPlaceholder')}
          aria-label={devT('services.bp.hitLabel')}
          data-bp-hit
          disabled={saving}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setDraftHit(event.target.value)}
        />
      </label>
      <label style={S.bpField}>
        <span style={S.bpFieldLabel}>{devT('services.bp.logLabel')}</span>
        <input
          style={S.bpInput}
          value={draftLog}
          placeholder={devT('services.bp.logPlaceholder')}
          aria-label={devT('services.bp.logLabel')}
          data-bp-log
          disabled={saving}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setDraftLog(event.target.value)}
        />
      </label>
      <div style={S.bpHint}>{devT('services.bp.logHint')}</div>
      {editError === undefined ? null : (
        <div style={S.bpError} data-bp-edit-error>
          {editError}
        </div>
      )}
      <div style={S.bpEditorActions}>
        <button type="button" style={S.bpBtn} disabled={saving} onClick={onDone}>
          {devT('services.bp.cancel')}
        </button>
        <button type="submit" style={{ ...S.bpBtn, ...S.bpBtnPrimary }} disabled={saving} data-bp-save>
          {devT('services.bp.save')}
        </button>
      </div>
    </form>
  )
}

/** 只留文件名（断点列表一行要窄）。 */
function shortPath(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/')
  return parts[parts.length - 1] ?? path
}

/** 样式（只走 `--dsw-*` 令牌）。 */
const S = {
  bpPanel: {
    display: 'flex',
    flexDirection: 'column',
    flex: '0 1 auto',
    maxHeight: '60%',
    minHeight: 0,
    borderBottom: '1px solid var(--dsw-alias-border-l2)',
    background: 'var(--dsw-alias-bg-layer-2)',
  },
  bpHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    padding: '3px 8px',
    fontSize: '11px',
    fontWeight: 600,
    color: 'var(--dsw-alias-label-secondary)',
  },
  bpCount: { fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)' },
  bpClose: {
    marginLeft: 'auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    cursor: 'pointer',
    padding: 0,
    lineHeight: 1,
  },
  bpList: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '0 6px 4px' },
  bpItem: { display: 'flex', flexDirection: 'column', padding: '1px 0' },
  bpRow: { display: 'flex', alignItems: 'center', gap: '6px', minHeight: '21px' },
  bpDot: {
    flex: '0 0 auto',
    // 票 07：与编辑器 gutter 的断点观感一致（12px 圆 / 20px 命中区，列表行 21px 高 → 10px）。
    width: '10px',
    height: '10px',
    borderRadius: '50%',
    background: 'var(--dsw-alias-state-error-primary)',
  },
  bpDotMissing: {
    flex: '0 0 auto',
    width: '10px',
    height: '10px',
    borderRadius: '50%',
    border: '1.5px solid var(--dsw-alias-state-warn-primary)',
    boxSizing: 'border-box',
  },
  bpDotMuted: {
    flex: '0 0 auto',
    width: '10px',
    height: '10px',
    borderRadius: '50%',
    background: 'var(--dsw-alias-state-error-primary)',
    opacity: 0.4,
  },
  bpName: {
    flex: '1 1 auto',
    minWidth: 0,
    textAlign: 'left',
    border: 'none',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: '11px',
    cursor: 'pointer',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    padding: 0,
  },
  bpBadge: {
    flex: '0 0 auto',
    borderRadius: '3px',
    padding: '0 4px',
    fontSize: '9.5px',
    lineHeight: '15px',
    border: '1px solid var(--dsw-alias-state-warn-primary)',
    color: 'var(--dsw-alias-state-warn-primary)',
  },
  bpBadgeLog: {
    flex: '0 0 auto',
    borderRadius: '3px',
    padding: '0 4px',
    fontSize: '9.5px',
    lineHeight: '15px',
    border: '1px solid var(--dsw-alias-state-business-primary)',
    color: 'var(--dsw-alias-state-business-primary)',
  },
  bpEdit: {
    flex: '0 0 auto',
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    cursor: 'pointer',
    padding: 0,
    font: 'inherit',
    fontSize: '10px',
    lineHeight: 1,
  },
  bpRemove: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    cursor: 'pointer',
    padding: 0,
    lineHeight: 1,
  },
  glyph: { fontSize: '13px', lineHeight: 1 },
  bpDetail: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    paddingLeft: '16px',
    paddingBottom: '2px',
  },
  bpDetailLine: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '4px',
    minWidth: 0,
    fontSize: '10px',
    color: 'var(--dsw-alias-label-tertiary)',
  },
  bpDetailLabel: { flex: '0 0 auto', fontSize: '9.5px' },
  bpCode: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--dsw-font-markdown-code-block-font-family, monospace)',
    fontSize: '10px',
    color: 'var(--dsw-alias-label-secondary)',
  },
  bpError: {
    paddingLeft: '16px',
    fontSize: '10px',
    color: 'var(--dsw-alias-state-error-primary)',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  bpEditor: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    margin: '3px 0 5px 16px',
    padding: '6px',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '5px',
    background: 'var(--dsw-alias-bg-layer-1, transparent)',
  },
  bpField: { display: 'flex', flexDirection: 'column', gap: '2px' },
  bpFieldLabel: { fontSize: '10px', color: 'var(--dsw-alias-label-secondary)' },
  bpInput: {
    width: '100%',
    boxSizing: 'border-box',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '4px',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: '11px',
    padding: '2px 5px',
    outline: 'none',
  },
  bpHint: { fontSize: '9.5px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.4 },
  bpEditorActions: { display: 'flex', justifyContent: 'flex-end', gap: '5px', marginTop: '2px' },
  bpBtn: {
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '4px',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    fontSize: '10px',
    padding: '1px 8px',
    cursor: 'pointer',
  },
  bpBtnPrimary: {
    border: '1px solid var(--dsw-alias-state-error-primary)',
    background: 'var(--dsw-alias-state-error-primary)',
    color: '#fff',
  },
  bpFoot: { display: 'flex', justifyContent: 'flex-end', padding: '3px 8px 5px' },
  bpFootBtn: {
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '4px',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    font: 'inherit',
    fontSize: '10px',
    padding: '1px 8px',
    cursor: 'pointer',
  },
  muted: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', padding: '2px 0' },
} as const
