/**
 * 双击 `Shift` 打开搜索窗 —— **纯状态机 + 一个 window 监听**。
 *
 * ## 为什么只能自己监听
 *
 * 平台的快捷键系统只接受「单组合键」（`Ctrl+Shift+N` 这种），表达不了「双击
 * Shift」。所以主入口只能由插件在 `keydown` 捕获阶段观察。观察是**只读**的：
 * 不 `preventDefault`（Shift 没有默认行为），不影响浏览器与平台。
 *
 * ## 判定规则（逐条都和 IDEA 对齐）
 *
 * - 只观察 `Shift`：两次 `Shift` keydown，间隔 **≤ 400ms** 才算一次双击；
 * - 中间**任何其它按键**都会重置：`Shift` → `A` → 400ms 内的 `Shift` 不算；
 * - **鼠标按下**也重置（用户已经在点别的东西了）；
 * - `repeat`（按住不放）与输入法组合（`isComposing`）忽略并重置 —— 按住
 *   Shift 时的自动重复不是两次有意按键；
 * - 搜索窗已经打开时不再触发（`doubleShiftPlay` 里判掉，否则双击 Shift 会把
 *   刚打开的窗口再"打开"一次，看起来像闪了一下）。
 *
 * ## 为什么拆成纯函数
 *
 * 「哪些按键序列算双击」是纯逻辑，单测直接喂事件序列，不需要真的键盘。
 */
import { searchState } from './store.js'

/** 两次 Shift 之间的最大间隔（毫秒）。 */
export const DOUBLE_SHIFT_WINDOW_MS = 400

/** 状态机状态。 */
export interface DoubleShiftState {
  /** 上一次**独立** Shift keydown 的时刻；`undefined` = 没有待配对的 Shift。 */
  readonly lastShiftAt: number | undefined
}

/** 初始状态。 */
export const INITIAL_DOUBLE_SHIFT: DoubleShiftState = { lastShiftAt: undefined }

/** 状态机要看的按键事实（`KeyboardEvent` 的结构子集，单测直接构造）。 */
export interface DoubleShiftInput {
  /** `KeyboardEvent.key`。 */
  readonly key: string
  /** 按住不放产生的自动重复。 */
  readonly repeat?: boolean | undefined
  /** 输入法组合中（`KeyboardEvent.isComposing`）。 */
  readonly isComposing?: boolean | undefined
}

/** 状态机结果。 */
export interface DoubleShiftResult {
  readonly state: DoubleShiftState
  /** 这一次按键是否构成"双击 Shift"。 */
  readonly trigger: boolean
}

/**
 * 喂一次 keydown。
 *
 * @param state - 上一次的状态。
 * @param input - 按键事实。
 * @param now - 当前时刻（毫秒；单测自己给，避免依赖真实时钟）。
 * @returns 新状态 + 是否触发。
 */
export function reduceDoubleShift(
  state: DoubleShiftState,
  input: DoubleShiftInput,
  now: number,
): DoubleShiftResult {
  /*
   * 输入法组合中的按键属于输入法，不属于我们的手势；按住不放的 repeat 也不是
   * "第二次按键"。两种都重置 —— 否则「按住 Shift 打字」会在 400ms 里凑出双击。
   */
  if (input.repeat === true || input.isComposing === true) {
    return { state: INITIAL_DOUBLE_SHIFT, trigger: false }
  }
  if (input.key !== 'Shift') {
    // 中间夹了任何其它键：这次手势作废。
    return { state: INITIAL_DOUBLE_SHIFT, trigger: false }
  }
  const previous = state.lastShiftAt
  if (previous !== undefined && now - previous <= DOUBLE_SHIFT_WINDOW_MS) {
    // 配对成功：清空，避免三连 Shift 触发两次。
    return { state: INITIAL_DOUBLE_SHIFT, trigger: true }
  }
  return { state: { lastShiftAt: now }, trigger: false }
}

/**
 * 外部重置（鼠标按下用）。
 *
 * @param state - 当前状态。
 * @returns 清空后的状态。
 */
export function resetDoubleShift(state: DoubleShiftState): DoubleShiftState {
  return state.lastShiftAt === undefined ? state : INITIAL_DOUBLE_SHIFT
}

/**
 * 安装全局监听（捕获阶段观察，不阻止默认行为）。
 *
 * 没有 `window` 的环境（SSR / 单测里的裸 Node）直接 no-op —— 返回一个空
 * disposer，调用方不需要自己判环境。
 *
 * @param onOpen - 双击成功且窗口没打开时调用。
 * @returns 卸载函数。
 */
export function installDoubleShift(onOpen: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  let state: DoubleShiftState = INITIAL_DOUBLE_SHIFT

  const onKeyDown = (event: KeyboardEvent): void => {
    const result = reduceDoubleShift(state, event, Date.now())
    state = result.state
    if (!result.trigger) return
    // 窗口已经开着：双击 Shift 不再重复打开（否则看起来像闪了一下）。
    if (searchState().open) return
    onOpen()
  }
  const onMouseDown = (): void => {
    state = resetDoubleShift(state)
  }

  /*
   * 捕获阶段：平台 / 编辑器可能在其他监听器里 stopPropagation，捕获阶段最不容
   * 易被吞。**只观察**，不调用 preventDefault / stopPropagation。
   */
  window.addEventListener('keydown', onKeyDown, true)
  window.addEventListener('mousedown', onMouseDown, true)
  return () => {
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('mousedown', onMouseDown, true)
  }
}
