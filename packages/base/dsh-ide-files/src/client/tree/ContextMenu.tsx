/**
 * 文件树的右键菜单。
 *
 * ## 对齐 Git 面板的右键菜单
 *
 * 以前这里是自绘的 `div` + `button` 菜单，字体、圆角、留白都和别的面板不一样
 * （用户："右键菜单的样式要改下，太丑了，你看看 git 菜单那边，对齐那边。"）。
 * 现在直接使用平台 `Menu`（`compact`），和 `dsh-ide-git` 的 SCM 右键菜单走同一套
 * 组件与主题令牌：同样的行高、圆角、hover / danger 态与键盘导航。
 *
 * ## 定位：`anchorPoint` + 自己算翻边
 *
 * 平台 `Menu` 的指针锚定参数是 `anchorPoint`（与 `event.clientX/clientY` 同一
 * 客户端坐标系）；落点由 `menu-placement.ts` 的纯函数算：下半屏往上翻，
 * 贴右边缘时向左长。
 *
 * ## 整棵菜单 portal 到 `document.body`
 *
 * 文件树住在宿主右栏里，就地渲染的 fixed 包裹元素会被滚动 / 裁剪祖先当成包含块，
 * 菜单会被底部工作台或别的浮层盖住。整棵挂到 body 再用 `.dsh-files-menu-root`
 * 补回 `z-index: 1100`（与平台 portal 列表同档）。
 */
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import { filesMenuPlacementOf } from './menu-placement.js'

/** 一个菜单项。 */
export interface MenuItem {
  readonly id: string
  readonly label: string
  /** 菜单项左侧的图标（和 Git 面板的菜单一样，每一行都有）。 */
  readonly icon?: ReactNode
  readonly onSelect: () => void
  readonly disabled?: boolean
  readonly danger?: boolean
  /** 分隔线：这一项之前画一条。 */
  readonly separatorBefore?: boolean
}

/** 菜单 props。 */
export interface ContextMenuProps {
  /** 鼠标位置（视口坐标）。 */
  readonly x: number
  readonly y: number
  readonly items: readonly MenuItem[]
  readonly onClose: () => void
}

/**
 * 把本地的「分隔线挂在前一项上」描述翻译成平台 `MenuEntry[]`。
 *
 * @param items - 本地菜单项。
 * @returns 平台菜单条目（首项前的分隔线丢掉，避免一条悬空的线）。
 */
function toMenuEntries(items: readonly MenuItem[]): MenuEntry[] {
  const entries: MenuEntry[] = []
  for (const item of items) {
    if (item.separatorBefore === true && entries.length > 0) {
      entries.push({ type: 'separator', id: `sep:${item.id}` })
    }
    entries.push({
      id: item.id,
      label: item.label,
      ...(item.icon === undefined ? {} : { icon: item.icon }),
      ...(item.disabled === true ? { disabled: true } : {}),
      ...(item.danger === true ? { danger: true } : {}),
    })
  }
  return entries
}

/**
 * 渲染一个右键菜单。
 *
 * @param props - 见 {@link ContextMenuProps}。
 * @returns 菜单。
 */
export function ContextMenu({ x, y, items, onClose }: ContextMenuProps): ReactNode {
  const placement = filesMenuPlacementOf({
    x,
    y,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  })
  return createPortal(
    <Menu
      open
      anchor={<span />}
      anchorPoint={placement.anchorPoint}
      side={placement.side}
      align={placement.align}
      items={toMenuEntries(items)}
      onSelect={(id) => {
        onClose()
        items.find((item) => item.id === id)?.onSelect()
      }}
      onClose={onClose}
      className="dsh-files-menu-root"
      compact
    />,
    document.body,
  )
}
