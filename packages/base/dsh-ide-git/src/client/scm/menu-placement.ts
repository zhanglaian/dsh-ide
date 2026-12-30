/**
 * SCM 右键菜单的**落点**（纯函数：单测直接喂坐标，不需要 React / DOM）。
 *
 * 和 `dsh-ide-runs` 的 `pane-menu-placement.ts` 是同一条口径（两个包各自
 * 一份，避免为一个 20 行的纯函数新增跨包依赖）：
 *
 * - 纵向：指针在视口下半部就往**上**翻；
 * - 横向：默认左缘贴指针；只有贴右边缘（剩余宽度不足一张卡片）时才改成「右缘
 *   贴指针、向左长」—— SCM 面板就在窗口最右边，右键常常贴着边缘。
 *
 * 坐标进出都是**客户端视口坐标**（`event.clientX/clientY` 同一层）。
 */

/** 一次右键菜单的落点。 */
export interface ScmMenuPlacement {
  /** 喂给 `Menu.anchorPoint` 的客户端视口坐标。 */
  readonly anchorPoint: { readonly x: number; readonly y: number }
  /** 菜单从锚点下方（`bottom`）还是上方（`top`）展开。 */
  readonly side: 'top' | 'bottom'
  /** 横向对齐：`start` = 左缘贴指针；`end` = 右缘贴指针。 */
  readonly align: 'start' | 'end'
}

/**
 * 菜单的最小宽度（`compact` 平台卡片的 `min-width` 144px + 余量）。
 * 卡片宽度由内容决定，渲染前拿不到，所以用这个下界判断"贴边了吗"。
 */
const MIN_MENU_WIDTH = 168

/**
 * 算一次右键菜单的落点。
 *
 * @param options - 指针视口坐标 + 视口尺寸（`viewportWidth` 省略时不翻边、不夹取）。
 * @returns 锚点、展开方向、横向对齐。
 */
export function scmMenuPlacementOf(options: {
  readonly x: number
  readonly y: number
  readonly viewportHeight: number
  /** 视口宽（与 `x` 同一坐标层）；省略 = 不翻边、不夹取。 */
  readonly viewportWidth?: number
}): ScmMenuPlacement {
  const margin = 12
  const width = options.viewportWidth
  const x = width === undefined
    ? options.x
    : Math.min(Math.max(options.x, margin), Math.max(margin, width - margin))
  return {
    anchorPoint: { x, y: options.y },
    side: options.y > options.viewportHeight / 2 ? 'top' : 'bottom',
    align: width !== undefined && options.x > width - MIN_MENU_WIDTH ? 'end' : 'start',
  }
}
