/**
 * 底部工具窗 / 运行配置行 / 控制台用的**右键菜单**（票 05；票 16 修落点）。
 *
 * 用平台 `Menu`（主题令牌、键盘走位、4px 内距、键盘导航都自带）而不是手写浮层：
 * 和 `dsh-ide-files` 的 gutter 菜单、`dsh-ide-git` 的 SCM 菜单同一形态。
 *
 * ## 指针锚定用 `anchorPoint`（宿主 0.2.2 API）
 *
 * 右键没有"被点的元素"可当锚点，只有视口坐标。宿主 `Menu` 已删除旧的「量矩形」
 * 定位 prop，且不 spread 未知 props（传了会被静默丢弃），所以这里只传
 * `anchorPoint: { x, y }` —— 坐标系与 `event.clientX/clientY` 一致。键盘入口
 * 传的是被点行的 `getBoundingClientRect()` 角点，同一坐标系。
 *
 * ## 为什么不给 `Menu` 传 `portal`（票 16 的根因）
 *
 * `portal` 模式下平台把列表挂到 `body`，再用 CSS anchor positioning
 * （列表上的 `position-anchor` + 规则里的 `anchor(left/top)`）把它摆在 0×0 包裹
 * 元素旁边。这条链在本宿主里**不可靠**：`anchor()` 一旦解析不到（或解析到别的
 * `Menu` 实例的同名锚点 —— 插件与宿主各有一份 `useId` 计数，锚点名会撞），列表
 * 就退回 `.portal` 的静态兜底 `bottom/right: 12px`，也就是用户报的
 * 「右键菜单跑到窗口右上角，不在光标旁边」。
 *
 * 所以这里只给 `anchorPoint`：平台把包裹元素 `position: fixed` 钉在手势坐标上，
 * 列表作为它的**绝对定位子节点**落在旁边（`top: calc(100% + 4px)`；需要时
 * `bottom`；右侧放不下时 `align="end"` 让卡片向左长）—— 纯静态定位，不依赖任何
 * anchor 解析，也不会被 `position-try-fallbacks` 拎到角落。代价是平台不再做视口
 * 钳制，落点由 `pane-menu-placement.ts` 的纯函数自己算。
 *
 * ## 右下优先 + 实测尺寸
 *
 * 默认在光标右下方展开；只有下方剩余空间不足时才向上翻，右侧空间不足时才向左长。
 * 渲染前先按条目数估算尺寸，提交后 `useLayoutEffect` 读取列表实际 `getBoundingClientRect()`
 * 再重算一次（发生在绘制前）—— 菜单高度由内容决定，不能再用「视口下半屏」这种
 * 与菜单大小无关的规则来判断。
 *
 * ## 整棵菜单 portal 到 `document.body`
 *
 * 底部工具窗的宿主里有 `contain` / `overflow` 祖先，fixed 定位的包裹元素一旦留在
 * 子树里，就会以那个祖先为包含块，坐标再对也会整体偏移。所以用 `createPortal`
 * 把**整个 `Menu`** 挂到 body（列表跟着就地渲染，不再单独 portal）。就地渲染的
 * 列表没有平台 portal 列表的 `z-index: 1100`，由根包裹元素补（见
 * `pane-menu-styles.ts`）。
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Menu, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { paneMenuPlacementOf } from './pane-menu-placement.js'
import { installPaneMenuStyles } from './pane-menu-styles.js'

/** 菜单实测尺寸（客户端像素）。 */
interface PaneMenuSize {
  /** 卡片宽度。 */
  readonly width: number
  /** 卡片高度。 */
  readonly height: number
}

/**
 * 未测量前的紧凑菜单高度估算：上下内距 8px + 每个条目最小高度 24px。
 *
 * @param itemCount - 菜单条目数。
 * @returns 估算高度（像素）。
 */
function estimatedMenuHeight(itemCount: number): number {
  return 8 + itemCount * 24
}

/** 菜单项（纯数据；菜单的行为由调用方决定）。 */
export interface PaneMenuItem {
  /** 稳定 id（选中回调收到它）。 */
  readonly id: string
  /** 文案（调用方已本地化）。 */
  readonly label: string
  /** 禁用（例如没有对应运行配置时）。 */
  readonly disabled?: boolean
  /** 在这项之前画分隔线。 */
  readonly separatorBefore?: boolean
}

/** 菜单 props。 */
export interface PaneContextMenuProps {
  /** 是否打开（关着时不渲染，hook 也就不用处理中间态）。 */
  readonly open: boolean
  /** 客户端视口坐标（`event.clientX`）。 */
  readonly x: number
  /** 客户端视口坐标（`event.clientY`）。 */
  readonly y: number
  /** 菜单项。 */
  readonly items: readonly PaneMenuItem[]
  /** 选中一项（调用方负责关菜单后的动作）。 */
  readonly onSelect: (id: string) => void
  /** 关闭（outside click / Esc / 选中之后）。 */
  readonly onClose: () => void
}

/**
 * 视口坐标处的右键菜单。
 *
 * @param props - 见 {@link PaneContextMenuProps}。
 * @returns 菜单节点（关着时 `null`）。
 */
export function PaneContextMenu({ open, x, y, items, onSelect, onClose }: PaneContextMenuProps): ReactNode {
  // 幂等注入：菜单可能在底部工具窗 / 运行配置窗 / 控制台里出现，样式跟着第一个
  // 打开它的窗口进 head，之后不再重复。
  installPaneMenuStyles()
  /** portal 宿主：只用于查列表节点量尺寸，`display: contents` 不参与布局。 */
  const hostRef = useRef<HTMLDivElement | null>(null)
  /** 列表实测尺寸；菜单重开 / 条目变化时在绘制前重新量。 */
  const [measured, setMeasured] = useState<PaneMenuSize | undefined>(undefined)

  useLayoutEffect(() => {
    if (!open) {
      setMeasured(undefined)
      return
    }
    const list = hostRef.current?.querySelector<HTMLElement>('.dsh-runs-pane-menu') ?? null
    if (list === null) return
    const rect = list.getBoundingClientRect()
    const width = Math.ceil(rect.width)
    const height = Math.ceil(rect.height)
    setMeasured((previous) =>
      previous !== undefined && previous.width === width && previous.height === height
        ? previous
        : { width, height },
    )
  }, [open, x, y, items])

  if (!open) return null
  const menuWidth = measured?.width
  const menuHeight = measured?.height ?? estimatedMenuHeight(items.length)
  const placement = paneMenuPlacementOf({
    x,
    y,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    ...(menuWidth === undefined ? {} : { menuWidth }),
    menuHeight,
  })
  return createPortal(
    <div ref={hostRef} style={{ display: 'contents' }}>
      <Menu
        open
        autoFocus
        compact
        side={placement.side}
        align={placement.align}
        anchorPoint={placement.anchorPoint}
        className="dsh-runs-pane-menu-root"
        listClassName="dsh-runs-pane-menu"
        // anchorPoint 负责定位；`anchor` 只是 API 必填的触发元素占位（零尺寸）。
        anchor={<span />}
        items={[]}
        onClose={onClose}
      >
        {items.map((item) => (
          <MenuItemButton
            key={item.id}
            separatorBefore={item.separatorBefore}
            disabled={item.disabled === true}
            onSelect={() => {
              onClose()
              onSelect(item.id)
            }}
          >
            {item.label}
          </MenuItemButton>
        ))}
      </Menu>
    </div>,
    document.body,
  )
}
