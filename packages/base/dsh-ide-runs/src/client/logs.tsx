/**
 * 日志尾巴的渲染（§6.3 的 `logs.tsx`）。
 *
 * ★ 关键语义来自 §6.2 验证 2 的实测：
 * `readFrom(offset)` 在 `lossy: false` 时给的是**增量**，在 `lossy: true` 时
 * 给的是**整个保留窗口**。所以缓冲区不能无脑追加 —— 见 `appendChunk()`。
 *
 * 另一个细节：`cursor` 是**每个订阅者各自**的字符游标（不是全局字节偏移），
 * 所以两个页签同时看一条 run 不会互相吃掉日志。展示用的「已接收 N 字节」
 * 来自 `RunRecord.logBytes`，那是宿主侧的字节计数。
 */
import { useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import type { RunLogChunk } from '../contract.js'
import { fileLinksIn } from '@zhangzhian/dsh-ide-shared/path-link'
import { appendChunk, formatBytes } from '../view.js'
import { t } from './locale/index.js'

/** 面板等宽小字。 */
const MONO = 'var(--dsw-font-markdown-code-block-font-family, ui-monospace, monospace)'

/** 日志尾巴。 */
export interface LogTailHandle {
  /** 追加一段。 */
  push: (chunk: RunLogChunk) => void
  /** 清空。 */
  clear: () => void
}

/**
 * 维护一份日志缓冲。
 *
 * 单独抽出来是为了让 `push` 稳定 —— 流回调里直接 setState 会让每来一段
 * 日志都重建一次回调，进而重建整条订阅。
 * @returns 当前文本与操作句柄。
 */
export function useLogTail(): { readonly text: string; readonly handle: LogTailHandle } {
  const [text, setText] = useState('')
  const handle = useMemo<LogTailHandle>(
    () => ({
      push: (chunk) => setText((previous) => appendChunk(previous, chunk)),
      clear: () => setText(''),
    }),
    [],
  )
  return { text, handle }
}

/** 日志视图的 props。 */
export interface LogTailProps {
  /** 完整日志文本。 */
  readonly text: string
  /** 全流字节数（含滚出窗口的部分）。 */
  readonly bytes: number
  /** 内存窗口丢过数据。 */
  readonly lossy: boolean
  /** 完整日志的落盘路径。 */
  readonly spillPath?: string
  /**
   * 逐行给错误/警告上色（IDEA 控制台那种）。
   *
   * 只给开发模式控制台开：普通 run 的日志保持原样文本，避免改变既有面板。
   */
  readonly highlightErrors?: boolean
  /**
   * 纯终端外观：不显示字节数 / 跟随按钮 / 卡片边框，只留日志本身。
   * 底部「控制台」用它；普通 run 的日志仍保留原来的工具条。
   */
  readonly minimal?: boolean
  /**
   * 打开日志里的**文件链接**（票 18：`Foo.java:42`，单击打开；拖选复制不抢点击）。
   *
   * 省略时日志保持纯文本（老行为）。落点由调用方决定（工作区外会收到提示）。
   * @param path - 文本里原样的路径。
   * @param line - 行号。
   * @param column - 列号。
   */
  readonly onOpenLink?: (path: string, line?: number, column?: number) => void
  /**
   * 把**日志正文滚动容器**暴露给调用方（票 06 的右键「全选」用）。
   *
   * 全选走浏览器选区（`selection.selectAllChildren(正文)`），需要正文节点本身
   * —— 滚动容器和滚动位置都在 `LogTail` 内部，所以只能反向交出去。省略时行为
   * 不变（普通运行日志页不需要）。
   */
  readonly bodyRef?: MutableRefObject<HTMLDivElement | null> | undefined
}

/**
 * 一行日志 → React 节点：把 `path:line[:col]` 包成可点链接，其余原样。
 *
 * 链接**单击**就打开（IDEA Build Output 的行为）；如果用户正在拖选文本
 * （选区非折叠）则不抢点击，让复制/选中照常工作。Ctrl/Cmd+点击仍然可用。
 * 文本内容不变 —— 复制出来的仍是原文。
 * @param line - 一行文本。
 * @param onOpenLink - 打开动作。
 * @returns 节点。
 */
function renderLogLine(
  line: string,
  onOpenLink: (path: string, line?: number, column?: number) => void,
): ReactNode {
  if (line === '') return '\u00a0'
  const links = fileLinksIn(line)
  if (links.length === 0) return line
  const out: ReactNode[] = []
  let cursor = 0
  for (const [index, link] of links.entries()) {
    const start = link.start ?? -1
    const end = link.end ?? -1
    if (start < cursor || end <= start) continue
    if (start > cursor) out.push(line.slice(cursor, start))
    out.push(
      <span
        key={`link-${String(index)}`}
        style={S.link}
        role="link"
        tabIndex={-1}
        title={t('logs.openInEditor')}
        data-log-link={link.raw}
        onClick={(event) => {
          // 拖选（选区未折叠）优先：用户是在复制日志，不是要跳转。
          const selection = window.getSelection()
          if (selection !== null && !selection.isCollapsed) return
          event.preventDefault()
          onOpenLink(link.path, link.line, link.column)
        }}
      >
        {line.slice(start, end)}
      </span>,
    )
    cursor = end
  }
  if (cursor < line.length) out.push(line.slice(cursor))
  return out
}

/** 去掉 Spring/ANSI 颜色码：终端里好看，HTML 里只会显示成 `[0;39m`。 */
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '').replace(/\r\n/gu, '\n')
}

/** 一行是不是错误/警告（只用于上色，不做过滤）。 */
function lineTone(line: string): 'error' | 'warn' | undefined {
  if (/\b(ERROR|FATAL|Exception|Caused by:|NoClassDefFoundError|ClassNotFoundException|BUILD FAILURE|APPLICATION FAILED)\b/u.test(line)) {
    return 'error'
  }
  if (/\bWARN(?:ING)?\b/u.test(line)) return 'warn'
  return undefined
}

/** 日志尾巴。自动跟到底部，除非用户往上滚了。 */
export function LogTail({
  text,
  bytes,
  lossy,
  spillPath,
  highlightErrors = false,
  minimal = false,
  onOpenLink,
  bodyRef,
}: LogTailProps): React.ReactElement {
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [pinned, setPinned] = useState(true)
  const clean = stripAnsi(text)

  // 只在"贴着底"的时候自动滚动 —— 用户翻历史时别把他拽回去
  useEffect(() => {
    const box = boxRef.current
    if (box === null || !pinned) return
    box.scrollTop = box.scrollHeight
  }, [text, pinned])

  return (
    <div style={minimal ? S.minimalWrap : S.wrap}>
      {!minimal && (
        <div style={S.bar}>
          <span data-logs-bytes>{formatBytes(bytes)}</span>
          {lossy && (
            <span style={S.warn} data-logs-lossy>
              {t('logs.memoryWindowAlready')}
              {spillPath === undefined ? '' : t('logs.fullLog', { p1: spillPath })}
            </span>
          )}
          <button
            type="button"
            style={S.pin}
            data-logs-pin={String(pinned)}
            onClick={() => setPinned((value) => !value)}
            title={pinned ? t('logs.followingAutomaticallyClick') : t('logs.pinnedClickFollow')}
          >
            {pinned ? t('logs.follow') : t('logs.pin')}
          </button>
        </div>
      )}
      <div
        ref={(node) => {
          boxRef.current = node
          if (bodyRef !== undefined) bodyRef.current = node
        }}
        style={minimal ? S.minimalBox : S.box}
        data-logs-body
        data-logs-minimal={String(minimal)}
        role="log"
        aria-live="off"
        tabIndex={0}
        onScroll={(event: React.UIEvent<HTMLDivElement>) => {
          const el = event.currentTarget
          // 离底 24px 以内算"贴着底"
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          setPinned((value) => (value === atBottom ? value : atBottom))
        }}
      >
        {clean === '' ? (
          <span style={S.empty}>{t('logs.outputYet')}</span>
        ) : highlightErrors ? (
          clean
            .split('\n')
            .map((line, index) => {
              const tone = lineTone(line)
              return (
                <div
                  key={index}
                  style={tone === 'error' ? S.errorLine : tone === 'warn' ? S.warnLine : undefined}
                  data-logs-tone={tone}
                >
                  {onOpenLink === undefined ? (line === '' ? '\u00a0' : line) : renderLogLine(line, onOpenLink)}
                </div>
              )
            })
        ) : onOpenLink === undefined ? (
          clean
        ) : (
          clean.split('\n').map((line, index) => (
            <span key={index}>
              {renderLogLine(line, onOpenLink)}
              {'\n'}
            </span>
          ))
        )}
      </div>
    </div>
  )
}

/** 样式。全部内联：客户端 bundle 不能引外部 css。 */
const S = {
  wrap: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto', gap: '2px' },
  minimalWrap: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' },
  minimalBox: {
    flex: '1 1 auto',
    minHeight: 0,
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    background: 'transparent',
    padding: '8px 10px',
    fontFamily: MONO,
    fontSize: '12px',
    lineHeight: 1.55,
    color: 'var(--dsw-alias-label-primary)',
  },
  bar: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '10px',
    color: 'var(--dsw-alias-label-tertiary)',
  },
  warn: { color: 'var(--dsw-alias-state-warn-primary)', overflow: 'hidden', textOverflow: 'ellipsis' },
  pin: {
    marginLeft: 'auto',
    background: 'none',
    border: 'none',
    color: 'var(--dsw-alias-label-tertiary)',
    fontFamily: MONO,
    fontSize: '10px',
    cursor: 'pointer',
    padding: 0,
  },
  box: {
    flex: '1 1 auto',
    minHeight: '120px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: 'var(--dsw-radius-md)',
    padding: '8px',
    fontSize: '12px',
    lineHeight: 1.55,
    color: 'var(--dsw-alias-label-primary)',
  },
  empty: { color: 'var(--dsw-alias-label-tertiary)' },
  link: {
    color: 'var(--dsw-alias-brand-primary)',
    textDecoration: 'underline',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
  },
  errorLine: { color: 'var(--dsw-alias-state-error-primary)' },
  warnLine: { color: 'var(--dsw-alias-state-warn-primary)' },
} as const
