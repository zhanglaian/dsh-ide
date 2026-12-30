/**
 * 会话标题栏上的工作台开关。
 *
 * ## 为什么在 `conversation.session.header.utilities`
 *
 * 那个槽是"会话标题栏的右侧工具位"，正是开合一个会话级面板该待的地方。
 * （角落槽被宿主自己占着。）
 *
 * ## 为什么按钮里读的是全局会话来源，而不是 props 的 `sessionId`
 *
 * 面板状态按会话存。如果按钮用 props 的 `sessionId`、面板用全局来源，两边在
 * 切换的一瞬间可能指向不同会话（React 提交顺序），于是"点了没反应"。
 * 统一从 `session.ts` 的来源读，就不会有这种错位。
 */
import { useSyncExternalStore, type ReactNode } from 'react'
import { IconWorkbenchToggle16 } from './icons.js'
import { t } from './locale/index.js'
import { flushPanelState, panelSnapshot, panelStateOf, subscribePanel, updatePanelState } from './layout/state.js'
import { useCurrentSession } from './session.js'

/** 默认高度（`apply()` 里被宿主配置覆盖前的最小可用值）。 */
let fallbackHeight = 260

/**
 * 覆盖默认高度。
 *
 * @param height - 默认高度。
 */
export function configureToggle(height: number): void {
  fallbackHeight = height
}

/**
 * 渲染开关按钮。
 *
 * @returns 渲染结果。
 */
export function HeaderToggle(): ReactNode {
  const sessionId = useCurrentSession()
  // 订阅：面板也可能从**别处**开合（收起按钮、持久化恢复），图标要跟上。
  const snapshot = useSyncExternalStore(subscribePanel, panelSnapshot, panelSnapshot)
  if (sessionId === undefined) return null
  const panel = snapshot.sessionId === sessionId ? snapshot.panel : panelStateOf(sessionId, { height: fallbackHeight })
  const label = panel.open ? t('toggle.close') : t('toggle.open')
  return (
    <button
      type="button"
      className={panel.open ? 'dsh-wb-toggle is-active' : 'dsh-wb-toggle'}
      title={label}
      aria-label={label}
      aria-pressed={panel.open}
      onClick={() => {
        updatePanelState(sessionId, { open: !panel.open })
        flushPanelState(sessionId)
      }}
    >
      {/*
        字形统一收在 icons.tsx（票 10：组件内不再手写 <svg>）。尺寸和同槽位的平台
        按钮对齐：28×28 按钮 + 16px 图标。
      */}
      <IconWorkbenchToggle16 size={16} />
    </button>
  )
}
