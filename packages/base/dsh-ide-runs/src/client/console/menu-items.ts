/**
 * 控制台右键菜单的**条目表**（票 06；纯函数，单测直接断言集合）。
 *
 * 单独一个文件是因为它要能被 Node 的 SSR / 纯函数测试直接 import ——
 * `ConsoleSlot.tsx` 会连带平台 `Menu`（`dsh-client-ui-primitives`，只能在浏览器
 * 种子模块里加载），本文件只依赖文案。
 */
import type { PaneMenuItem } from '../pane-menu.js'
import { t } from '../locale/index.js'

/**
 * 控制台右键菜单项：清除日志 / 复制 / 全选。
 *
 * 没有文本时「复制 / 全选」禁用（「清除」保持可用 —— 幂等，且用户可能想清空
 * 一个已经为空的视图来重置 lossy 提示）。
 *
 * @param hasText - 当前槽位有没有文本。
 * @returns 菜单项。
 */
export function consoleMenuItems(hasText: boolean): readonly PaneMenuItem[] {
  return [
    { id: 'clear', label: t('console.clearLog') },
    { id: 'copy', label: t('console.copy'), disabled: !hasText },
    { id: 'selectAll', label: t('console.selectAll'), disabled: !hasText },
  ]
}
