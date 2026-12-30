/**
 * 面板几何：找到**中心列**、量出它的左右边界、把高度挤给它。
 *
 * ## 为什么需要"找中心列"
 *
 * 面板挂在 `body` 层的固定宿主里（`position: fixed`），横向要撑满窗口。但会话
 * 区左边有导航栏、右边有右栏 —— 面板如果真按窗口铺满，就会盖住两侧。
 * 所以量出中心列的左右边界，把面板的 `left`/`right` 对齐过去。
 *
 * ## 为什么不写宽度、只挤高度
 *
 * 写宽度就得**自己**接管布局：左右两侧的开合、动画、拖动都要跟。而挤高度只需要
 * 一条 CSS 变量 + 给中心列加 `margin-bottom` —— 宿主自己会把内容缩上去，
 * 动画、滚动位置、虚拟列表全都不用我们操心。
 *
 * ## 为什么不用 `:has()`
 *
 * 流式聊天每个 token 都会变异 `#root` 的子树。`:has()` 的选择器匹配会被反复
 * 失效重算，在长会话里是实打实的掉帧来源。这里用一次 `querySelector` 拿到锚点，
 * 之后靠 `ResizeObserver` 跟尺寸。
 *
 * ## 测量降级
 *
 * 找不到中心列（宿主结构变了、或者插件加载得比界面早）时**不报错**：
 * 面板退化成全宽 + 不挤压。宁可少挤一点，也不能因为定位失败而整个面板消失。
 */
import { log } from '../log.js'

/** 中心列的锚点选择器（按优先级）。 */
const ANCHORS = ['#root [data-slot="main.conversation"]', '#root [data-slot="conversation"]', '[data-slot="main.conversation"]', '[data-slot="conversation"]']

/** 中心列上我们加的标记属性（CSS 靠它挂 `margin-bottom`）。 */
export const CENTER_ATTR = 'data-dsh-center-col'

/** 量出来的几何。 */
export interface CenterBox {
  /** 左边界（视口坐标）。 */
  readonly left: number
  /** 右边界（视口坐标）。 */
  readonly right: number
  /**
   * 上边界（视口坐标）。
   *
   * 只有**全屏**用得到：面板要正好盖住中心列，所以高度 = `innerHeight - top`。
   * 少了它就只能猜一个"顶栏大概多高"，换个布局（或者用户隐藏了顶栏）就错。
   */
  readonly top: number
}

/**
 * 找到中心列元素。
 *
 * 从锚点往上走，跳过 `display: contents` 的透明槽包裹 —— 那些元素**没有盒子**
 * （`getBoundingClientRect()` 全 0），拿它们的边界会把面板挤成 0 宽。
 *
 * @returns 元素；找不到时为 `undefined`。
 */
export function findCenterColumn(): HTMLElement | undefined {
  for (const selector of ANCHORS) {
    const anchor = document.querySelector<HTMLElement>(selector)
    if (anchor === null) continue
    let node: HTMLElement | null = anchor
    while (node !== null && node !== document.body) {
      const rect = node.getBoundingClientRect()
      // 真有盒子的第一个祖先。
      if (rect.width > 0 && rect.height > 0) return node
      node = node.parentElement
    }
  }
  return undefined
}

/**
 * 量出中心列的左右边界。
 *
 * @param element - 中心列。
 * @returns 边界。
 */
export function measureCenter(element: HTMLElement): CenterBox {
  const rect = element.getBoundingClientRect()
  return { left: rect.left, right: rect.left + rect.width, top: rect.top }
}

/**
 * 给中心列挂上标记（CSS 靠它挤高度）。
 *
 * @param element - 中心列。
 */
export function markCenter(element: HTMLElement): void {
  element.setAttribute(CENTER_ATTR, '')
}

/**
 * 摘掉标记。
 *
 * @param element - 中心列。
 */
export function unmarkCenter(element: HTMLElement): void {
  element.removeAttribute(CENTER_ATTR)
}

/**
 * 写面板高度（**直接写两个元素的 inline style**）。
 *
 * ## 为什么不再写 `<html>` 上的 CSS 变量
 *
 * 根元素上的自定义属性会继承给全文档：每改一次，样式引擎都要重算整棵树的
 * 样式（实测拖动 30 帧的 RecalcStyle 多花约 260ms —— 用户说的「很卡」）。
 * 这里只改 `.dsh-wb-panel` 的 `height` 和中心列的 `margin-bottom`：两个普通
 * 属性、都不继承，样式重算只落在它们自己身上（同一组实测约 3ms/帧）。
 *
 * ⚠️ 只有这一处写这两个内联样式。多处写会让"谁的值生效"取决于调用顺序。
 *
 * @param height - 像素高度。
 * @param panel - 面板元素（被卸载时为 `null`，只写中心列）。
 * @param center - 中心列元素（定位降级时可能没有）。
 * @returns 写入了合法高度时为 `true`。
 */
export function setWorkbenchHeight(
  height: number,
  panel: HTMLElement | null,
  center: HTMLElement | undefined,
): boolean {
  if (!Number.isFinite(height)) {
    // 配置读取 / 状态迁移出错时也不能把非法值写进样式：`NaNpx` 会让
    // `.dsh-wb-panel` 的 height 退化成 auto，长日志可以把面板撑出视口。
    // 清掉内联样式就走样式里的 260px 兜底，至少页签条和关闭按钮还在。
    log('geometry', `非法面板高度 ${String(height)}，回退到样式默认值`, 'warn')
    clearWorkbenchHeight(panel, center)
    return false
  }
  const pixels = `${String(Math.max(0, Math.round(height)))}px`
  if (panel !== null) panel.style.height = pixels
  if (center !== undefined) center.style.marginBottom = pixels
  return true
}

/**
 * 收起 / 卸载时清掉内联高度（中心列回到不挤压，面板回到样式兜底）。
 *
 * @param panel - 面板元素（可能已被卸载）。
 * @param center - 中心列元素（可能不存在）。
 */
export function clearWorkbenchHeight(panel: HTMLElement | null, center: HTMLElement | undefined): void {
  if (panel !== null) panel.style.height = ''
  if (center !== undefined) center.style.marginBottom = ''
}

/**
 * 定位失败时降级并记一条输出。
 *
 * @param reason - 原因（只用于日志）。
 */
export function reportDegraded(reason: string): void {
  log('geometry', `中心列定位失败（${reason}）—— 面板改为全宽且不挤压会话`, 'warn')
}
