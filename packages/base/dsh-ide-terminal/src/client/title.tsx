/**
 * 页签标题（终端 chip 上显示的文字）。
 *
 * 标题是**活**的：终端进程起来之后宿主会给一个 shell 名（`zsh` / `pwsh`），
 * 用户改过名就用改过的。所以这里订阅终端状态而不是用页签打开时捕获的那份
 * `title` —— 后者永远是「终端」两个字。
 *
 * 没有改名入口（平台终端双击 chip 可改名）：改名要写宿主的会话布局，
 * 属于「平台特性」，我们这一版先不做，宁可少一个功能也不去碰别人的存储。
 */
import type { ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TerminalBodyInjected, TerminalStateSnapshot } from './injection.js'
import { t } from './locale/index.js'
import { injectStyle } from './styles.js'

/** 注入一次标题的样式。 */
injectStyle(
  'dsh-ide-terminal/title',
  '.dsh-devtools-terminal-title{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;' +
    'text-overflow:ellipsis;white-space:nowrap}' +
    '.dsh-devtools-terminal-title-icon{flex:none;display:inline-flex;color:currentColor;opacity:.8}',
)

/** 标题组件 props：槽运行时给的运行时 props + 注入面。 */
export type TerminalTitleProps = PropsRuntime<'sidebar.right.pane.tab.title'> & InjectFace<TerminalBodyInjected>

/**
 * 终端页签标题。
 *
 * @param props - 槽运行时 props。
 * @returns 图标 + 当前名称。
 */
export function TerminalTitle(props: TerminalTitleProps): ReactNode {
  const { tab } = props.useTabInfo()
  const live = props.useTerminal(tab.id, (state: TerminalStateSnapshot | undefined) => state?.info?.title ?? state?.title)
  const title = (live !== undefined && live !== '' ? live : undefined) ?? tab.title ?? t('title')
  return (
    <span className="dsh-devtools-terminal-title">
      <span className="dsh-devtools-terminal-title-icon" aria-hidden="true">
        {/* 终端提示符图形：与平台终端页签的图标同样式，换掉会让页签栏看起来混搭。 */}
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <path d="M3 4L7 8L3 12" stroke="currentColor" />
          <path d="M9 12H13" stroke="currentColor" />
        </svg>
      </span>
      {title}
    </span>
  )
}
