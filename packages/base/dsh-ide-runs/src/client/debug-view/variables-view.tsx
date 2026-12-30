/**
 * 「线程与变量」里的**变量 + 求值输入 + 监视（Watch） + 调试输出**（票 06 从
 * `services-pane.tsx` 抽出；pass3 票 02 按 IDEA 重排；本次加入条件 / 日志断点
 * 的 Watch 与调试输出）。
 *
 * ## 布局（IDEA 的 Variables 栏）
 *
 * ```
 * ┌ 变量（右栏） ─────────────────────────────┐
 * │ 计算表达式（回车）                         │ ← 一次性求值（与之前一致）
 * │ args           = []        java.lang.String[] │
 * │ msg            = "hello"   java.lang.String   │
 * │ 监视  + [ 添加监视表达式（回车） ]          │ ← Watch：持久化、暂停自动求值
 * │   count = 3                                │
 * │ 调试输出                                   │ ← 日志断点输出 / 条件求值错误
 * │   i = 3, value = 6                         │
 * └───────────────────────────────────────────┘
 * ```
 *
 * ★ pass3 票 02 删除的东西（spec §C.3）：
 *   - 顶部那条横跨整块内容的「没有线程 | 计算表达式（回车） | 变量」横条 ——
 *     线程节点收进左栏自己的树/滚动区（见 `threads-view.tsx`），不再是一条窗口级
 *     的横带；
 *   - 输入行右侧的「变量」作用域 chip（原 `services.evaluateScope` 文案与它的
 *     样式整块删除）—— IDEA 的求值行就是**一个输入**，没有额外的开关按钮。
 *
 * 一次性求值输入仍是调试会话的求值表达式（`data-services-evaluate`）；Watch 是
 * 另一条持久化的表达式列表（`debug-watch.ts`），两者互不替代。
 */
import type { MutableRefObject, ReactNode } from 'react'
import { useState } from 'react'
import type { DebugPhase } from '../../contract.js'
import { evaluateDebug, useDebugPendingCommand, useDebugState } from '../debug-store.js'
import {
  addDebugWatch,
  removeDebugWatch,
  updateDebugWatch,
  useDebugWatches,
  type DebugWatch,
} from '../debug-watch.js'
import { devT } from '../dev-text.js'
import { debugIdleTextOf } from './idle-text.js'

/** Watch 的非结果状态文案（结果态由值 / 错误自己表达）。 */
function watchStateTextOf(watch: DebugWatch, paused: boolean): string | undefined {
  if (watch.status === 'evaluating') return devT('services.watch.evaluating')
  if (watch.status === 'inactive') {
    return paused ? devT('services.watch.waiting') : devT('services.watch.inactive')
  }
  return undefined
}

/** 求值输入 + 变量列表（IDEA 右栏：求值框在顶部，下面就是变量树）。 */
export function VariablesPane({
  sessionId,
  paused,
  phase,
  inputRef,
}: {
  readonly sessionId: string
  readonly paused: boolean
  readonly phase: DebugPhase
  readonly inputRef: MutableRefObject<HTMLInputElement | null>
}): ReactNode {
  const state = useDebugState(sessionId)
  const pending = useDebugPendingCommand(sessionId)
  const watches = useDebugWatches(sessionId)
  const [expression, setExpression] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [results, setResults] = useState<readonly string[]>([])
  const [watchDraft, setWatchDraft] = useState('')
  const [editingWatch, setEditingWatch] = useState<string | undefined>(undefined)
  const [watchEditDraft, setWatchEditDraft] = useState('')
  const output = state.output ?? []

  /** 提交一次求值（回车 / 表单提交）。 */
  const submit = async (): Promise<void> => {
    const text = expression.trim()
    if (text === '') return
    setBusy(true)
    setError(undefined)
    try {
      const result = await evaluateDebug(sessionId, text)
      setExpression('')
      setResults((previous) => [...previous.slice(-4), `${text} = ${result.value}`])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  /** 添加一条 Watch（空串忽略；重复表达式由 store 去重）。 */
  const addWatch = (): void => {
    const text = watchDraft.trim()
    if (text === '') return
    addDebugWatch(sessionId, text)
    setWatchDraft('')
  }

  /** 开始编辑一条 Watch。 */
  const startWatchEdit = (watch: DebugWatch): void => {
    setEditingWatch(watch.id)
    setWatchEditDraft(watch.expression)
  }

  /** 提交 Watch 编辑（空串 / 冲突时保持原样并退出编辑）。 */
  const commitWatchEdit = (watch: DebugWatch): void => {
    updateDebugWatch(sessionId, watch.id, watchEditDraft)
    setEditingWatch(undefined)
    setWatchEditDraft('')
  }

  return (
    <div style={S.varsCol} data-runs-debug-variables>
      {/*
       * 求值行在**变量面板内部**的顶部（IDEA 的 "Evaluate expression (Enter) or
       * add a watch" 位置）：一个输入，没有「变量」按钮（票 02）。
       */}
      <form
        style={S.evalRow}
        data-runs-debug-evaluate
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <input
          ref={inputRef}
          style={S.evalInput}
          aria-label={devT('services.evaluateHint')}
          placeholder={devT('services.evaluateHint')}
          value={expression}
          disabled={!paused || busy}
          onChange={(event) => setExpression(event.target.value)}
          data-services-evaluate
        />
      </form>
      {error === undefined ? null : <div style={S.evalError}>{error}</div>}

      <div style={S.varsBody} data-runs-debug-var-list>
        {state.variables.length === 0 ? (
          <div style={S.muted}>{paused ? devT('services.noVariables') : debugIdleTextOf(phase, pending)}</div>
        ) : (
          state.variables.map((variable) => (
            <div key={variable.name} style={S.varRow} title={`${variable.type} ${variable.name}`}>
              <span style={S.varName}>{variable.name}</span>
              <span style={S.varEq}>=</span>
              <span style={S.varValue}>{variable.value}</span>
              <span style={S.varType}>{variable.type}</span>
            </div>
          ))
        )}
        {results.length > 0 ? (
          <div style={S.evalResults}>
            {results.map((line, index) => (
              <div key={`${String(index)}:${line}`} style={S.evalLine}>
                {line}
              </div>
            ))}
          </div>
        ) : null}

        {/* ── Watch（监视）区：持久化 + 暂停自动求值 ── */}
        <section style={S.watchSection} data-runs-debug-watch aria-label={devT('services.watch.title')}>
          <div style={S.sectionHead}>
            <span>{devT('services.watch.title')}</span>
            <span style={S.sectionCount}>{watches.length}</span>
          </div>
          <form
            style={S.watchAddRow}
            data-runs-debug-watch-form
            onSubmit={(event) => {
              event.preventDefault()
              addWatch()
            }}
          >
            <input
              style={S.watchInput}
              aria-label={devT('services.watch.addHint')}
              placeholder={devT('services.watch.addHint')}
              value={watchDraft}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setWatchDraft(event.target.value)}
              data-watch-input
            />
            <button
              type="submit"
              style={S.iconBtn}
              aria-label={devT('services.watch.add')}
              title={devT('services.watch.add')}
              data-watch-add
            >
              +
            </button>
          </form>
          {watches.length === 0 ? (
            <div style={S.muted}>{devT('services.watch.empty')}</div>
          ) : (
            watches.map((watch) => {
              const stateText = watchStateTextOf(watch, paused)
              const editing = editingWatch === watch.id
              return (
                <div key={watch.id} style={S.watchItem} data-watch-item={watch.id} data-watch-status={watch.status}>
                  {editing ? (
                    <form
                      style={S.watchEditRow}
                      data-watch-editor
                      onSubmit={(event) => {
                        event.preventDefault()
                        commitWatchEdit(watch)
                      }}
                    >
                      <input
                        style={S.watchInput}
                        aria-label={devT('services.watch.edit')}
                        value={watchEditDraft}
                        spellCheck={false}
                        autoComplete="off"
                        onChange={(event) => setWatchEditDraft(event.target.value)}
                        data-watch-edit
                      />
                      <button
                        type="submit"
                        style={S.smallBtn}
                        aria-label={devT('services.watch.save')}
                        title={devT('services.watch.save')}
                        data-watch-save
                      >
                        ✓
                      </button>
                      <button
                        type="button"
                        style={S.iconBtn}
                        aria-label={devT('services.watch.cancel')}
                        title={devT('services.watch.cancel')}
                        data-watch-edit-cancel
                        onClick={() => setEditingWatch(undefined)}
                      >
                        ×
                      </button>
                    </form>
                  ) : (
                    <>
                      <span style={S.watchExpression} title={watch.expression} data-watch-expression>
                        {watch.expression}
                      </span>
                      <span style={S.varEq}>=</span>
                      {watch.status === 'ok' ? (
                        <span style={S.watchValue} title={watch.type} data-watch-value>
                          {watch.value}
                        </span>
                      ) : watch.status === 'error' ? (
                        <span style={S.watchError} title={watch.error} data-watch-error>
                          {watch.error}
                        </span>
                      ) : (
                        <span style={S.watchState} data-watch-state>
                          {stateText}
                        </span>
                      )}
                      {watch.status === 'ok' && watch.type !== undefined && watch.type !== '' ? (
                        <span style={S.varType}>{watch.type}</span>
                      ) : null}
                      <button
                        type="button"
                        style={S.iconBtn}
                        aria-label={devT('services.watch.edit')}
                        title={devT('services.watch.edit')}
                        data-watch-edit-button
                        onClick={() => startWatchEdit(watch)}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        style={S.iconBtn}
                        aria-label={devT('services.watch.remove')}
                        title={devT('services.watch.remove')}
                        data-watch-remove
                        onClick={() => removeDebugWatch(sessionId, watch.id)}
                      >
                        ×
                      </button>
                    </>
                  )}
                </div>
              )
            })
          )}
        </section>

        {/* ── 调试输出：日志断点输出 + 条件 / 模板求值错误 ── */}
        <section style={S.outputSection} data-runs-debug-output aria-label={devT('services.debugOutput.title')}>
          <div style={S.sectionHead}>
            <span>{devT('services.debugOutput.title')}</span>
            {output.length === 0 ? null : <span style={S.sectionCount}>{output.length}</span>}
          </div>
          {output.length === 0 ? (
            <div style={S.muted}>{devT('services.debugOutput.empty')}</div>
          ) : (
            output.map((entry, index) => (
              <div
                key={`${String(index)}:${entry.text}`}
                style={entry.category === 'error' ? S.outputError : S.outputLog}
                data-debug-output-category={entry.category}
              >
                {entry.text}
              </div>
            ))
          )}
        </section>
      </div>
    </div>
  )
}

/** 样式（只走 `--dsw-*` 令牌）。 */
const S = {
  varsCol: { display: 'flex', flexDirection: 'column', flex: '1 1 190px', minWidth: '160px', minHeight: 0 },
  /**
   * 求值行：变量面板里的一条窄行（不是窗口级横条）。
   *
   * 只有输入本身；没有「变量」按钮、没有作用域 chip（票 02 删除）。
   */
  evalRow: {
    display: 'flex',
    alignItems: 'center',
    flex: '0 0 auto',
    minWidth: 0,
    padding: '2px 8px',
    borderBottom: '1px solid var(--dsw-alias-border-l2)',
  },
  evalInput: {
    flex: '1 1 auto',
    minWidth: 0,
    border: 'none',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: '11px',
    outline: 'none',
    padding: '2px 0',
  },
  evalError: {
    flex: '0 0 auto',
    fontSize: '10px',
    color: 'var(--dsw-alias-state-error-primary)',
    padding: '2px 8px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  varsBody: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '4px 8px' },
  varRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(52px, auto) 8px minmax(0, 1fr) minmax(0, 42%)',
    gap: '6px',
    alignItems: 'baseline',
    fontSize: '11px',
    padding: '2px 0',
  },
  varName: { color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis' },
  varEq: { color: 'var(--dsw-alias-label-tertiary)' },
  varValue: {
    color: 'var(--dsw-alias-state-success-primary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--dsw-font-markdown-code-block-font-family, monospace)',
    fontSize: '10.5px',
  },
  varType: {
    color: 'var(--dsw-alias-label-dimmed)',
    fontSize: '10px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  muted: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', padding: '2px 0' },
  evalResults: { marginTop: '8px', borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: '4px' },
  evalLine: {
    fontSize: '11px',
    fontFamily: 'var(--dsw-font-markdown-code-block-font-family, monospace)',
    whiteSpace: 'pre-wrap',
    color: 'var(--dsw-alias-label-secondary)',
  },
  watchSection: {
    marginTop: '8px',
    paddingTop: '4px',
    borderTop: '1px solid var(--dsw-alias-border-l2)',
  },
  sectionHead: {
    display: 'flex',
    alignItems: 'center',
    gap: '5px',
    fontSize: '10px',
    fontWeight: 600,
    color: 'var(--dsw-alias-label-secondary)',
    padding: '2px 0',
  },
  sectionCount: { fontSize: '9.5px', fontWeight: 400, color: 'var(--dsw-alias-label-tertiary)' },
  watchAddRow: { display: 'flex', alignItems: 'center', gap: '4px', padding: '1px 0 3px' },
  watchEditRow: { display: 'flex', alignItems: 'center', gap: '4px', flex: '1 1 auto', minWidth: 0 },
  watchInput: {
    flex: '1 1 auto',
    minWidth: 0,
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '4px',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: '11px',
    padding: '1px 5px',
    outline: 'none',
  },
  watchItem: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '4px',
    minWidth: 0,
    fontSize: '11px',
    padding: '2px 0',
  },
  watchExpression: {
    color: 'var(--dsw-alias-label-secondary)',
    maxWidth: '46%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--dsw-font-markdown-code-block-font-family, monospace)',
    fontSize: '10.5px',
  },
  watchValue: {
    flex: '1 1 auto',
    minWidth: 0,
    color: 'var(--dsw-alias-state-success-primary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: 'var(--dsw-font-markdown-code-block-font-family, monospace)',
    fontSize: '10.5px',
  },
  watchError: {
    flex: '1 1 auto',
    minWidth: 0,
    color: 'var(--dsw-alias-state-error-primary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '10.5px',
  },
  watchState: {
    flex: '1 1 auto',
    minWidth: 0,
    color: 'var(--dsw-alias-label-tertiary)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '10px',
  },
  iconBtn: {
    flex: '0 0 auto',
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    cursor: 'pointer',
    padding: '0 2px',
    font: 'inherit',
    fontSize: '11px',
    lineHeight: 1,
  },
  smallBtn: {
    flex: '0 0 auto',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: '4px',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    cursor: 'pointer',
    padding: '0 4px',
    font: 'inherit',
    fontSize: '10px',
    lineHeight: '16px',
  },
  outputSection: {
    marginTop: '8px',
    paddingTop: '4px',
    borderTop: '1px solid var(--dsw-alias-border-l2)',
  },
  outputLog: {
    fontSize: '10.5px',
    fontFamily: 'var(--dsw-font-markdown-code-block-font-family, monospace)',
    whiteSpace: 'pre-wrap',
    color: 'var(--dsw-alias-label-secondary)',
    padding: '1px 0',
  },
  outputError: {
    fontSize: '10.5px',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    color: 'var(--dsw-alias-state-error-primary)',
    padding: '1px 0',
  },
} as const
