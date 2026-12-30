/**
 * 底部工具窗的**共用面板容器**（票 04 起；pass3 票 01 起只剩容器语义）。
 *
 * ```
 * ┌ 窗口（本文件） ─────────────────────────────┐
 * │ 内容（runs 的 SessionView：会话页签 / 工具栏 │
 * │        / 视图页签 / 当前视图内容）            │
 * └──────────────────────────────────────────────┘
 * ```
 *
 * ## 为什么这里只有两层
 *
 * pass3 票 01 删掉了旧骨架的「当前槽位名 + 状态点」窗口头、窗口内槽位列表行和
 * 底部分栏（spec §C）：底部工作台的窗口页签已经写了窗口名，窗口头再写一遍就是
 * 三层重复。状态信息归到会话页签的状态点上，控制台变成会话视图里的一格。
 *
 * ★ 删掉的东西**不再保留成隐藏元素**：这里没有 `slotName` / `status` / `console`
 *   输入，样式表里也没有对应的 `dsh-wb-window-head|slot|dot|empty|console`。
 *
 * ## 为什么壳不 import 内容
 *
 * 内容在 `dsh-ide-runs`（跨 bundle 不能 import 组件）。所以壳只把这个
 * **组件**通过 `devtoolsWorkbench` 服务面递过去（和 `icons` 同一套路），内容方
 * 在自己的 pane 里渲染它、往里塞内容。
 */
import type { ReactNode } from 'react'
import type { WindowShellProps } from './windows.js'

/**
 * 渲染一个底部工具窗的面板容器。
 *
 * @param props - 见 {@link WindowShellProps}。
 * @returns 窗口节点。
 */
export function WindowShell({ windowId, children }: WindowShellProps): ReactNode {
  return (
    <div className="dsh-wb-window" data-wb-window={windowId}>
      <div className="dsh-wb-window-body">{children ?? null}</div>
    </div>
  )
}
