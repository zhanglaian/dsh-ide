/**
 * 拖动条逻辑：**纯状态机 + 回调**，不碰 React。
 *
 * ## 为什么不用 React state 驱动拖动
 *
 * 拖动时每一帧都在改高度。走 React state 的话，一次 move 就是一次 setState →
 * 整棵工作台（含 xterm 容器）重渲染，60fps 下必掉帧。所以：
 * **指针事件 → 合帧（rAF）→ 直接写 DOM**。React 完全不在路径上。
 *
 * ## 三个容易写错的地方（都踩过）
 *
 * 1. **delta 必须用增量，不能用累计。**
 *    累计写法是"当前指针 Y − 按下时的 Y"，但每次 move 都基于同一个起点算，
 *    于是把已经应用过的位移**又加了一遍** —— 分隔条会跑飞。这里每次 move 都
 *    更新 `lastY`，只取"这一次相对上一次"的差。
 * 2. **`pointerup` 必须 `flushNow()`。**
 *    最后一帧如果还在 rAF 队列里就被取消了，高度会停在倒数第二帧的值上，
 *    用户会觉得"拖到位了又弹回去一点"。
 * 3. **`pointercancel` / `lostpointercapture` 也要收尾。**
 *    否则 rAF 里那个待执行的回调会在指针已经走了之后还改一次高度。
 *
 * ## 两个方向共用一套状态机
 *
 * 高度（面板底边）和宽度（终端列表左边）**是同一种拖动**：都是"指针沿一个轴移动 →
 * 改一个尺寸"。差别只有两处：
 *
 * - 读哪个坐标（`clientY` / `clientX`）；
 * - 往哪个方向是"变大"（往上 / 往左）。
 *
 * 所以加一个 `axis` 参数，而不是抄第二份 —— 抄出来的那份迟早会漏掉上面三条里的某一条。
 */

/** 拖动轴：`y` = 上下拖（改高度），`x` = 左右拖（改宽度）。 */
export type ResizeAxis = 'x' | 'y'

/** 拖动状态。 */
export interface ResizeSession {
  /** 指针 id（用于过滤别的指针）。 */
  readonly pointerId: number
  /** 上一次的指针坐标（沿 `axis`）。 */
  lastY: number
  /** 累积但还没应用的位移（像素，向上为正）。 */
  pending: number
  /** 已经排了 rAF 吗。 */
  frame: number | undefined
  /** 结束回调（用于清理）。 */
  finish: () => void
}

/** 拖动条的指针事件绑定选项。 */
export interface ResizerOptions {
  /** 拖动条元素。 */
  readonly handle: HTMLElement
  /**
   * 拖动轴。默认 `y`（上下拖、改高度）。
   *
   * `x` 用于"右侧列表的左边缘"这种横向分隔条：**往左拖 = 变大**（列表变宽），
   * 和 `y` 的"往上拖 = 变大"在符号上一致。
   */
  readonly axis?: ResizeAxis
  /** 起始高度。 */
  currentHeight(): number
  /** 高度下限。 */
  minHeight(): number
  /** 高度上限（由中心列保命线算出）。 */
  maxHeight(): number
  /** 应用新高度（**直接写 DOM**，不要进 React state）。 */
  apply(height: number): void
  /** 结束（用于 flush 持久化）。 */
  end(): void
}

/**
 * 绑定拖动条。
 *
 * @param options - 见 {@link ResizerOptions}。
 * @returns 解绑函数。
 */
export function attachResizer(options: ResizerOptions): () => void {
  const { handle } = options
  const axis: ResizeAxis = options.axis ?? 'y'
  /** 读指针沿轴的坐标。 */
  const read = (event: PointerEvent): number => (axis === 'y' ? event.clientY : event.clientX)
  let session: ResizeSession | undefined

  /** 把待应用的位移落到 DOM 上。 */
  const flush = (): void => {
    if (session === undefined) return
    session.frame = undefined
    if (session.pending === 0) return
    const next = clamp(options.currentHeight() + session.pending, options.minHeight(), options.maxHeight())
    session.pending = 0
    options.apply(next)
  }

  /** 收尾（幂等）。 */
  const stop = (): void => {
    if (session === undefined) return
    const active = session
    session = undefined
    if (active.frame !== undefined) cancelAnimationFrame(active.frame)
    // ★ 先 flush 再 end：顺序反了的话持久化拿到的是旧高度。
    flush()
    options.end()
    if (handle.hasPointerCapture(active.pointerId)) handle.releasePointerCapture(active.pointerId)
  }

  const onDown = (event: PointerEvent): void => {
    // 只认主键（右键/中键不该开始拖动）。
    if (event.button !== 0) return
    event.preventDefault()
    // 指针捕获：指针移出拖动条（甚至移出窗口）也继续收 move。
    handle.setPointerCapture(event.pointerId)
    session = { pointerId: event.pointerId, lastY: read(event), pending: 0, frame: undefined, finish: stop }
  }

  const onMove = (event: PointerEvent): void => {
    const active = session
    if (active === undefined || event.pointerId !== active.pointerId) return
    // ★ 增量，不是"相对起点"。x 轴同样是"指针往负方向走 = 变大"。
    const at = read(event)
    active.pending += active.lastY - at
    active.lastY = at
    // 合帧：一帧内来多少次 move 都只应用一次。
    if (active.frame === undefined) active.frame = requestAnimationFrame(flush)
  }

  const onUp = (event: PointerEvent): void => {
    if (session === undefined || event.pointerId !== session.pointerId) return
    // ★ 拖动结束必须把队列里的那一帧立刻落下去。
    if (session.frame !== undefined) {
      cancelAnimationFrame(session.frame)
      session.frame = undefined
    }
    const next = clamp(options.currentHeight() + session.pending, options.minHeight(), options.maxHeight())
    session.pending = 0
    options.apply(next)
    stop()
  }

  /** 双击复位到默认高度。 */
  const onDoubleClick = (): void => {
    options.apply(options.minHeight())
    options.end()
  }

  // 触摸设备上不加这句，浏览器会把拖动当成滚动手势抢走。
  handle.style.touchAction = 'none'
  handle.addEventListener('pointerdown', onDown)
  handle.addEventListener('pointermove', onMove)
  handle.addEventListener('pointerup', onUp)
  handle.addEventListener('pointercancel', stop)
  handle.addEventListener('lostpointercapture', stop)
  handle.addEventListener('dblclick', onDoubleClick)

  return () => {
    stop()
    handle.removeEventListener('pointerdown', onDown)
    handle.removeEventListener('pointermove', onMove)
    handle.removeEventListener('pointerup', onUp)
    handle.removeEventListener('pointercancel', stop)
    handle.removeEventListener('lostpointercapture', stop)
    handle.removeEventListener('dblclick', onDoubleClick)
  }
}

/**
 * 夹到区间里。
 *
 * @param value - 值。
 * @param low - 下限。
 * @param high - 上限。
 * @returns 夹住的值。
 */
export function clamp(value: number, low: number, high: number): number {
  if (high < low) return low
  return Math.min(high, Math.max(low, value))
}
