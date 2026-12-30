/**
 * 中间 diff 的「左右对比」正文（官方「变更视图」默认就是这种两栏）。
 *
 * ## 为什么不直接用官方组件（用户追问过三次）
 *
 * 1. 官方 `ChangesTab` / `DiffFile` **没有导出**：`@deepseek-ai/dsh-experimental-client-ui-forge`
 *    的 `./client` 只导出 `apply` / `inject`，组件只存在于 `.d.ts` 的类型里。
 * 2. 平台槽渲染也借不到：`renderSlot` 只授权给"自己注册时声明过的子槽"
 *    （`PropsRenderSlots` 的 `children` 声明），`sidebar.right.pane.tab` 不是我们的子槽；
 *    而且官方那半的 `useTabInfo` 要读右栏已提交的页签记录，伪造上下文会把官方那边的
 *    评论 / 资源保留 / 可见性刷新一起带错。
 *
 * 所以这一层只能自己拼，但**能复用的都复用了**：
 *
 * - **数据**：`official-diff.ts` 里官方 `remote.forgePanel.localDiff` 算好的 hunk（含两侧行号）；
 * - **高亮**：平台官方 `useCodeHighlighter`（和官方变更视图同一条 shiki 管线），
 *   颜色走官方主题的 `--shiki-*` 变量；
 * - **配色 / 行高 / 等宽字体**：官方变更视图那套令牌 ——
 *   `--dsw-alias-file-diff-added-bg` / `--dsw-alias-file-diff-deleted-bg` /
 *   `--dsw-alias-file-diff-*-gutter` / `--dsw-alias-file-diff-*-marker`、
 *   `--dsw-font-markdown-code-block`、行高 22px、行号列 3.5em。
 *
 * ## 两种排布（用户第三轮反馈后定下来的）
 *
 * **不折行**（默认）：左右各一个**独立的滚动容器**，各占一半宽度 ——
 * 这是用户要的"把文件放在窗口里面，一人一半，超出的在自己这一半里出滚动条"。
 * 两半的竖向滚动**联动**（滚左边右边跟着走，像 VSCode 的 side-by-side diff），
 * 横向各自滚：左边看旧行、右边看新行，互不干扰。
 *
 * **折行**：所有行共用一个 grid（列宽两等分、`white-space: pre-wrap`），
 * 两半的行高由同一行网格决定，天然对齐、不会错行。
 *
 * 纯新增 / 纯删除的文件由调用方固定成单栏（官方同样规则），走不到这里。
 */
import { useMemo, useRef, type ReactNode } from 'react'
import {
  languageForPath,
  useCodeHighlighter,
  type HighlightSpan,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { GitFileDiff } from '../../contract.js'
import { buildSplitModel, type SplitRow, type SplitSideLine, type SplitModel } from './split-model.js'
import { t } from '../locale/index.js'

/**
 * 折行模式下的一栏（半格）。
 *
 * @param props.side - 这一行；空 = 改动块里另一侧没有对应行。
 * @param props.tokens - 整侧高亮结果。
 * @returns 左右半格。
 */
function SideCell({ side, tokens }: { side: SplitSideLine | undefined; tokens: readonly HighlightSpan[][] | undefined }): ReactNode {
  if (side === undefined) return <div className="dsh-scm-split-cell is-empty" aria-hidden="true" />
  return (
    <div className={`dsh-scm-split-cell is-${side.kind}`}>
      <span className="dsh-scm-split-no">{side.no}</span>
      <span className="dsh-scm-split-text">
        <TokenSpans side={side} tokens={tokens} />
      </span>
    </div>
  )
}

/**
 * 一行的 token 片段；语法高亮还没就绪时退回纯文本。
 *
 * @param props.side - 这一行。
 * @param props.tokens - 整侧高亮结果。
 * @returns 片段或纯文本。
 */
function TokenSpans({ side, tokens }: { side: SplitSideLine; tokens: readonly HighlightSpan[][] | undefined }): ReactNode {
  const spans = tokens?.[side.tokenLine]
  if (spans === undefined) return <>{side.text}</>
  return (
    <>
      {spans.map((span, index) => (
        <span key={index} style={span.style}>
          {span.text}
        </span>
      ))}
    </>
  )
}

/**
 * 折行模式的一行（两栏共享 grid，行高由网格统一决定）。
 *
 * @param props.row - hunk 头 / meta 行 / 左右配对行。
 * @param props.oldTokens - 旧侧高亮结果。
 * @param props.newTokens - 新侧高亮结果。
 * @returns 一行。
 */
function SplitRowView({
  row,
  oldTokens,
  newTokens,
}: {
  row: SplitRow
  oldTokens: readonly HighlightSpan[][] | undefined
  newTokens: readonly HighlightSpan[][] | undefined
}): ReactNode {
  if (row.kind === 'hunk') return <div className="dsh-scm-split-hunk">{row.header}</div>
  if (row.kind === 'meta') return <div className="dsh-scm-split-meta">{row.text}</div>
  return (
    <div className="dsh-scm-split-row">
      <SideCell side={row.left} tokens={oldTokens} />
      <SideCell side={row.right} tokens={newTokens} />
    </div>
  )
}

/**
 * 不折行模式的一行（每半各自滚动，行宽跟内容走）。
 *
 * @param props.row - hunk 头 / meta 行 / 左右配对行。
 * @param props.side - 这一半看的是哪一侧。
 * @param props.tokens - 这一侧的高亮结果。
 * @returns 一行。
 */
function PaneRow({
  row,
  side,
  tokens,
}: {
  row: SplitRow
  side: 'left' | 'right'
  tokens: readonly HighlightSpan[][] | undefined
}): ReactNode {
  if (row.kind === 'hunk') return <div className="dsh-scm-split-line is-hunk">{row.header}</div>
  if (row.kind === 'meta') return <div className="dsh-scm-split-line is-meta">{row.text}</div>
  const line = side === 'left' ? row.left : row.right
  if (line === undefined) return <div className="dsh-scm-split-line is-empty" aria-hidden="true" />
  return (
    <div className={`dsh-scm-split-line is-${line.kind}`}>
      <span className="dsh-scm-split-no">{line.no}</span>
      <span className="dsh-scm-split-text">
        <TokenSpans side={line} tokens={tokens} />
      </span>
    </div>
  )
}

/** 不折行模式的两栏（各自横滚、竖向联动）。 */
function SplitPanes({ model, oldTokens, newTokens }: { model: SplitModel; oldTokens?: readonly HighlightSpan[][]; newTokens?: readonly HighlightSpan[][] }): ReactNode {
  const leftRef = useRef<HTMLDivElement>(null)
  const rightRef = useRef<HTMLDivElement>(null)
  /** 防回环：A 滚动 → 同步 B → B 的 scroll 事件又同步回 A。 */
  const syncing = useRef(false)

  /**
   * 把一侧的竖向滚动同步到另一侧。
   *
   * 只同步 `scrollTop`：横向是两半各自的事（用户第三轮反馈："超出的在自己这一半里出滚动条"）。
   *
   * @param from - 正在滚的那一半。
   * @param to - 要跟着走的那一半。
   */
  const syncVertical = (from: HTMLDivElement | null, to: HTMLDivElement | null): void => {
    if (syncing.current || from === null || to === null) return
    if (to.scrollTop === from.scrollTop) return
    syncing.current = true
    to.scrollTop = from.scrollTop
    requestAnimationFrame(() => {
      syncing.current = false
    })
  }

  return (
    <div className="dsh-scm-split-panes" data-scm-split-panes="">
      <div
        ref={leftRef}
        className="dsh-scm-split-pane"
        data-scm-split-pane="left"
        onScroll={() => {
          syncVertical(leftRef.current, rightRef.current)
        }}
      >
        {model.rows.map((row, index) => (
          <PaneRow key={index} row={row} side="left" tokens={oldTokens} />
        ))}
        {model.hiddenLines === 0 ? null : (
          <div className="dsh-scm-split-line is-meta" data-scm-split-capped="">
            {t('diff.splitCapped', { p1: String(model.hiddenLines) })}
          </div>
        )}
      </div>
      <div
        ref={rightRef}
        className="dsh-scm-split-pane"
        data-scm-split-pane="right"
        onScroll={() => {
          syncVertical(rightRef.current, leftRef.current)
        }}
      >
        {model.rows.map((row, index) => (
          <PaneRow key={index} row={row} side="right" tokens={newTokens} />
        ))}
        {model.hiddenLines === 0 ? null : (
          <div className="dsh-scm-split-line is-meta" data-scm-split-capped="">
            {t('diff.splitCapped', { p1: String(model.hiddenLines) })}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 左右对比正文。
 *
 * @param props.diff - 这份文件的 diff（官方数据或自研数据同形）。
 * @param props.wrap - 长行是否折行。
 * @returns 两栏 diff。
 */
export function SplitDiff({ diff, wrap }: { diff: GitFileDiff; wrap: boolean }): ReactNode {
  const model = useMemo(() => buildSplitModel(diff.hunks), [diff.hunks])
  const language = useMemo(() => languageForPath(diff.path), [diff.path])
  const highlighter = useCodeHighlighter(language)
  /*
   * ★ 整侧一次性高亮（不是逐行）：`useCodeHighlighter` 是行级 tokenize，
   *   整段喂进去行号才对得上；模型里的 `tokenLine` 就是每行在这段文本里的下标。
   */
  const oldTokens = useMemo(() => highlighter?.(model.oldText), [highlighter, model.oldText])
  const newTokens = useMemo(() => highlighter?.(model.newText), [highlighter, model.newText])
  if (!wrap) {
    return (
      <div className="dsh-scm-split" data-scm-split="">
        <SplitPanes model={model} oldTokens={oldTokens} newTokens={newTokens} />
      </div>
    )
  }
  return (
    <div className="dsh-scm-split" data-scm-split="" data-scm-split-wrap="">
      {/*
        折行时两半共享一个 grid（行本身 `display: contents`）：行高由同一行决定，
        不会出现左右错行；列宽两等分，不需要横向滚动。
      */}
      <div className="dsh-scm-split-grid">
        {model.rows.map((row, index) => (
          <SplitRowView key={index} row={row} oldTokens={oldTokens} newTokens={newTokens} />
        ))}
        {model.hiddenLines === 0 ? null : (
          <div className="dsh-scm-split-meta" data-scm-split-capped="">
            {t('diff.splitCapped', { p1: String(model.hiddenLines) })}
          </div>
        )}
      </div>
    </div>
  )
}
