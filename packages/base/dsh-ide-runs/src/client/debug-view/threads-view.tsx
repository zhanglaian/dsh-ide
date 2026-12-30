/**
 * 「线程与变量」（票 06 从 `services-pane.tsx` 抽出，供调试窗与服务窗共用；
 * pass3 票 02 按 IDEA 重排）。
 *
 * 布局照 IDEA：左边是**线程 + 调用栈**（一棵可滚动的树），中间可拖分隔条，右边是
 * 变量（求值输入在变量面板内部的顶部，见 `variables-view.tsx`）。
 * 拖动宽度存在 `services-store`（模块级，切窗口/页签不丢）。
 *
 * ## pass3 票 02：顶部那条全宽横条删掉了
 *
 * 之前线程行是左栏顶部的一条「表头」，求值行是右栏顶部的一条「表头」，两者在
 * 窗口顶部横向对齐，看起来就是一条横跨整窗的
 * 「没有线程 | 计算表达式（回车） | 变量」信息带（spec §C.3 / 票面）。
 * 现在：
 * - **线程节点收进左栏自己的滚动区**（IDEA 里线程本来就是 Threads 树的第一层
 *   节点，而不是上面再加一行标题），不再占固定高度；
 * - **求值输入只属于变量面板**（右栏内部顶部，一个输入、没有「变量」按钮）；
 * - 左/右两栏都直接用剩余高度，没有自己的固定表头行（spec §E 的密度要求）。
 *
 * 调试状态是**会话级**的（一个 JVM 一个调试会话），所以这一块没有「槽位」概念，
 * 只按 `sessionId` 读 `debug-store`；这也是它和按槽位复用的控制台正文的区别。
 */
import type { ReactNode } from 'react'
import { useRef } from 'react'
import type { DebugPhase } from '../../contract.js'
import { useDebugPendingCommand, useDebugState, selectDebugFrame } from '../debug-store.js'
import { devT } from '../dev-text.js'
import { debugIdleTextOf } from './idle-text.js'
import { openSourceAt } from '../nav-action.js'
import { SplitHandle } from '../services-splitter.js'
import {
  FRAMES_WIDTH_MAX,
  FRAMES_WIDTH_MIN,
  setFramesWidth,
  useServices,
} from '../services-store.js'
import { IconCheckOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { VariablesPane } from './variables-view.js'

/** 线程行 + 调用栈（IDEA 左栏：线程是树根，栈帧是它下面的节点）。 */
export function ThreadsList({
  sessionId,
  paused,
  phase,
  onNeedEvaluate,
}: {
  readonly sessionId: string
  readonly paused: boolean
  readonly phase: DebugPhase
  readonly onNeedEvaluate: () => void
}): ReactNode {
  const state = useDebugState(sessionId)
  const pending = useDebugPendingCommand(sessionId)
  const thread = state.threads.find((item) => item.current) ?? state.threads[0]
  const top = state.frames[state.frameIndex] ?? state.frames[0]
  return (
    /*
     * 整块只有一个滚动区（票 02）：线程节点和栈帧一起滚，**没有固定表头行**。
     * 线程节点不放进 `role=listbox`（listbox 的合法子项只有 option），所以它是
     * 滚动区里 listbox 的兄弟节点。
     */
    <div style={S.framesScroll} data-runs-debug-frames>
      <div style={S.threadRow} data-services-thread>
        <span style={paused ? S.threadCheckOn : S.threadCheck} aria-hidden="true">
          <IconCheckOutlineMedium size={11} />
        </span>
        <span style={S.threadName}>
          {thread === undefined ? devT('services.noThread') : `${thread.name}@${thread.id}`}
          {top === undefined ? '' : ` in ${shortClass(top.className)}.${top.method}`}
        </span>
      </div>
      <div role="listbox" aria-label={devT('services.frames')}>
        {state.frames.length === 0 ? (
          <div style={S.muted}>{paused ? devT('services.noFrames') : debugIdleTextOf(phase, pending)}</div>
        ) : (
          state.frames.slice(0, 30).map((frame) => (
            <button
              key={frame.index}
              type="button"
              role="option"
              aria-selected={frame.index === state.frameIndex}
              title={`${frame.className}.${frame.method}:${String(frame.line)}`}
              style={frame.index === state.frameIndex ? { ...S.frameRow, ...S.rowActive } : S.frameRow}
              onClick={() => {
                void selectDebugFrame(sessionId, frame.index)
                onNeedEvaluate()
                // 票 19：点栈帧不只切帧，还要跳到源码对应行（JDI 行号是 1-based）。
                if (frame.path !== undefined) openSourceAt(sessionId, frame.path, frame.line)
              }}
            >
              <span style={S.frameMethod}>
                {frame.method}:{frame.line}
              </span>
              <span style={S.frameClass}>{shortClass(frame.className)}</span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}

/**
 * 「线程与变量」整块（左调用栈 + 右变量，中间可拖）。
 *
 * 调试窗的主体与服务窗的「线程与变量」页签都用它 —— 两处行为必须一致。
 *
 * @param props - 会话 id。
 * @returns 内容节点。
 */
export function DebugView({ sessionId }: { readonly sessionId: string }): ReactNode {
  const { framesWidth } = useServices()
  const debug = useDebugState(sessionId)
  const paused = debug.phase === 'paused'
  const framesRef = useRef<HTMLDivElement | null>(null)
  const evaluateRef = useRef<HTMLInputElement | null>(null)
  return (
    <div style={S.threadsRow} data-runs-debug-view>
      <div ref={framesRef} style={{ ...S.framesCol, width: `${String(framesWidth)}px` }}>
        <ThreadsList
          sessionId={sessionId}
          paused={paused}
          phase={debug.phase}
          onNeedEvaluate={() => evaluateRef.current?.focus()}
        />
      </div>

      <SplitHandle
        width={framesWidth}
        min={FRAMES_WIDTH_MIN}
        max={FRAMES_WIDTH_MAX}
        label={devT('services.split.frames')}
        apply={(next) => {
          if (framesRef.current !== null) framesRef.current.style.width = `${String(next)}px`
        }}
        commit={setFramesWidth}
      />

      <VariablesPane sessionId={sessionId} paused={paused} phase={debug.phase} inputRef={evaluateRef} />
    </div>
  )
}

/** 简类名。 */
function shortClass(className: string): string {
  const parts = className.split('.')
  return parts[parts.length - 1] ?? className
}

/** 样式（只走 `--dsw-*` 令牌）。 */
const S = {
  threadsRow: { display: 'flex', flex: '1 1 auto', minHeight: 0, minWidth: 0 },
  framesCol: {
    // 调用栈一栏也允许收缩到 minWidth
    flex: '0 1 auto',
    minWidth: `${String(FRAMES_WIDTH_MIN)}px`,
    maxWidth: `${String(FRAMES_WIDTH_MAX)}px`,
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    borderRight: '1px solid var(--dsw-alias-border-l2)',
  },
  /** 左栏唯一的滚动区：线程节点 + 栈帧一起滚（没有固定表头行）。 */
  framesScroll: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, overflow: 'auto', padding: '2px 4px 6px' },
  threadRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
    padding: '1px 4px 2px',
    flex: '0 0 auto',
    minWidth: 0,
  },
  threadCheck: { display: 'inline-flex', alignItems: 'center', color: 'var(--dsw-alias-label-tertiary)' },
  threadCheckOn: { display: 'inline-flex', alignItems: 'center', color: 'var(--dsw-alias-state-success-primary)' },
  threadName: {
    fontSize: '11px',
    fontWeight: 600,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  frameRow: {
    display: 'flex',
    alignItems: 'baseline',
    gap: '6px',
    width: '100%',
    height: '21px',
    textAlign: 'left',
    border: 'none',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: '11px',
    padding: '0 6px',
    borderRadius: '3px',
    cursor: 'pointer',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
  },
  frameMethod: { flex: '0 0 auto' },
  frameClass: { color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis' },
  rowActive: { background: 'var(--dsw-alias-bg-multi-select)' },
  muted: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', padding: '2px 0' },
} as const
