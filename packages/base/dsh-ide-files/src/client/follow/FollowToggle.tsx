/**
 * 会话标题栏上的 **Follow Agent** 开关（默认关闭）。
 *
 * 放在 `conversation.session.header.utilities`：会话一出现就有位置，不依赖编辑器
 * 页签是否打开（空白会话/没开过文件也能按）；与工作台的开关并排。
 *
 * - `aria-pressed` 表达开关状态；`title` / `aria-label` 给出开启/关闭/不可用说明；
 * - 按钮文字跟随 locale 切换（`t()` 在渲染时取词，不缓存）；
 * - 会话服务还没就绪时 `disabled`，不会出现"点了没反应"。
 */
import type { ReactNode } from 'react'
import { IconFollowsystemOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from '../locale/index.js'
import { toggleFollow, useFollowState } from './store.js'

/**
 * 渲染 Follow 开关。
 *
 * @returns 标题栏按钮。
 */
export function FollowToggle(): ReactNode {
  const state = useFollowState()
  const label = t('follow.toggle.label')
  const title = !state.available
    ? t('follow.unavailable')
    : state.enabled
      ? t('follow.toggle.on')
      : t('follow.toggle.off')
  return (
    <button
      type="button"
      className={state.enabled ? 'dsh-files-follow-toggle is-active' : 'dsh-files-follow-toggle'}
      aria-pressed={state.enabled}
      aria-label={title}
      title={title}
      disabled={!state.available}
      onClick={() => {
        toggleFollow()
      }}
    >
      <IconFollowsystemOutlineRegular size={16} />
      <span className="dsh-files-follow-toggle-label">{label}</span>
    </button>
  )
}
