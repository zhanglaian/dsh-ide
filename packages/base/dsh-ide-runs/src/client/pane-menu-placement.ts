/**
 * 右键菜单的**落点**（纯函数：单测直接喂坐标，不需要 React / DOM）。
 *
 * ## 为什么单独拆一个模块
 *
 * 平台 `Menu` 只接受一个**已经算好的**视口坐标（`anchorPoint`）和一个展开方向。
 * 「优先在光标右下方展开，只有下方 / 右侧放不下才翻边」是产品口径，不是平台
 * 默认值；拆成纯函数后，`pane-menu.tsx` 只负责渲染，这几条口径由 Node 侧单测钉住。
 *
 * ## 坐标层
 *
 * 这里进出都是**客户端视口坐标**（`event.clientX/clientY` 的同一层），不是页面
 * 坐标、不是面板局部坐标。错层会整体偏移一个面板原点 —— 那是旧的「量矩形」
 * 机制的坑（见 `pane-menu.tsx` 的文件头）。
 *
 * ## 为什么不再按「视口下半屏」判断上翻
 *
 * 底部控制台本身就位于视口下半部：旧口径会让那里的大部分右键都向上弹，即使
 * 光标下方到视口底边还有充足空间。现在改为按**菜单实际尺寸 + 当前位置剩余空间**
 * 判断：下方放得下就保持向下（右下优先），只有确实放不下才向上翻。
 */

/** 一次右键菜单的落点。 */
export interface PaneMenuPlacement {
  /** 喂给 `Menu.anchorPoint` 的客户端视口坐标（手势坐标；空间不足时会被平移进视口）。 */
  readonly anchorPoint: { readonly x: number; readonly y: number }
  /** 菜单从锚点下方（`bottom`）还是上方（`top`）展开。 */
  readonly side: 'top' | 'bottom'
  /**
   * 横向对齐：`start` = 卡片左缘贴指针、往右长（默认，和用户对右键菜单的预期一致）；
   * `end` = 卡片右缘贴指针、往左长（右侧放不下且左侧放得下时用）。
   */
  readonly align: 'start' | 'end'
}

/** 菜单与视口边缘保留的最小距离（与平台菜单的 12px 安全边一致）。 */
const VIEWPORT_MARGIN = 12

/** 平台就地列表相对锚点的纵向间隙（`top/bottom: calc(100% + 4px)`）。 */
const MENU_GAP = 4

/** 未测量前的兜底宽度：紧凑菜单卡片的最小宽度（平台 `compactList` 为 156px）。 */
const FALLBACK_MENU_WIDTH = 156

/** 未测量前的兜底高度：三个紧凑条目（上下内距 8 + 3 × 24）。 */
const FALLBACK_MENU_HEIGHT = 80

/**
 * 把数值夹在 `[min, max]` 里；当上界比下界还小时保底取下界，避免出现反向区间。
 *
 * @param value - 待夹取的数值。
 * @param min - 下界。
 * @param max - 上界。
 * @returns 夹取后的数值。
 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/** 菜单落点的计算入参。 */
export interface PaneMenuPlacementOptions {
  /** 指针客户端视口横坐标（`event.clientX`）。 */
  readonly x: number
  /** 指针客户端视口纵坐标（`event.clientY`）。 */
  readonly y: number
  /** 视口高度（与 `y` 同一坐标层）。 */
  readonly viewportHeight: number
  /** 视口宽（与 `x` 同一坐标层）；省略 = 不翻边、不夹取，坐标原样返回。 */
  readonly viewportWidth?: number
  /** 菜单实测宽度（像素）；省略时按紧凑卡片的最小宽度估算。 */
  readonly menuWidth?: number
  /** 菜单实测高度（像素）；省略时按三行紧凑菜单估算。 */
  readonly menuHeight?: number
}

/**
 * 算一次右键菜单的落点。
 *
 * - 纵向：**优先向下**（光标右下方）；下方剩余空间不足时才向上翻。上下都放不下时
 *   选空间更大的一边，并平移锚点让菜单尽量留在视口内；
 * - 横向：**优先向右**（左缘贴指针）；右侧空间不足时才改成右缘贴指针、向左长；
 * - 指针先夹进视口（留 12px 边距），空间不足时再沿展开方向平移锚点，保证菜单
 *   本身不顶出屏幕。
 *
 * `viewportWidth` 省略时（Node / 未知环境）不翻边、不夹取，坐标原样返回。
 *
 * @param options - 指针视口坐标 + 视口尺寸 + 菜单实测尺寸。
 * @returns 锚点、展开方向、横向对齐。
 */
export function paneMenuPlacementOf(options: PaneMenuPlacementOptions): PaneMenuPlacement {
  const width = options.viewportWidth
  if (width === undefined) {
    return {
      anchorPoint: { x: options.x, y: options.y },
      side: 'bottom',
      align: 'start',
    }
  }

  const height = Math.max(0, options.viewportHeight)
  const menuWidth = Math.max(1, options.menuWidth ?? FALLBACK_MENU_WIDTH)
  const menuHeight = Math.max(1, options.menuHeight ?? FALLBACK_MENU_HEIGHT)
  const maxX = Math.max(VIEWPORT_MARGIN, width - VIEWPORT_MARGIN)
  const maxY = Math.max(VIEWPORT_MARGIN, height - VIEWPORT_MARGIN)
  let x = clamp(options.x, VIEWPORT_MARGIN, maxX)
  let y = clamp(options.y, VIEWPORT_MARGIN, maxY)

  // 纵向：默认向下；只有下方放不下、上方放得下时才翻到上方。
  const below = height - VIEWPORT_MARGIN - (y + MENU_GAP)
  const above = y - MENU_GAP - VIEWPORT_MARGIN
  let side: 'top' | 'bottom'
  if (menuHeight <= below) {
    side = 'bottom'
  } else if (menuHeight <= above) {
    side = 'top'
  } else {
    // 两侧都放不下：选空间更大的一边，再把锚点平移进能容纳菜单的范围。
    side = below >= above ? 'bottom' : 'top'
  }
  if (side === 'bottom') {
    // 卡片上缘 = anchor.y + gap；完整显示时 anchor.y ∈ [margin - gap, height - margin - menuHeight - gap]。
    const minAnchorY = VIEWPORT_MARGIN - MENU_GAP
    const maxAnchorY = height - VIEWPORT_MARGIN - menuHeight - MENU_GAP
    y = clamp(y, minAnchorY, Math.max(minAnchorY, maxAnchorY))
  } else {
    // 卡片下缘 = anchor.y - gap；完整显示时 anchor.y ∈ [margin + menuHeight + gap, height - margin + gap]。
    const minAnchorY = VIEWPORT_MARGIN + menuHeight + MENU_GAP
    const maxAnchorY = height - VIEWPORT_MARGIN + MENU_GAP
    y = clamp(y, Math.min(minAnchorY, maxAnchorY), maxAnchorY)
  }

  // 横向：默认左缘贴指针；只有右侧放不下、左侧放得下时才改成右缘贴指针。
  const right = width - VIEWPORT_MARGIN - x
  const left = x - VIEWPORT_MARGIN
  let align: 'start' | 'end'
  if (menuWidth <= right) {
    align = 'start'
  } else if (menuWidth <= left) {
    align = 'end'
  } else {
    // 两侧都放不下：选空间更大的一边，再平移锚点让卡片贴着视口安全边。
    align = right >= left ? 'start' : 'end'
  }
  if (align === 'start') {
    const maxAnchorX = width - VIEWPORT_MARGIN - menuWidth
    x = clamp(x, VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, maxAnchorX))
  } else {
    const minAnchorX = VIEWPORT_MARGIN + menuWidth
    const maxAnchorX = width - VIEWPORT_MARGIN
    x = clamp(x, Math.min(minAnchorX, maxAnchorX), maxAnchorX)
  }

  return {
    anchorPoint: { x, y },
    side,
    align,
  }
}
