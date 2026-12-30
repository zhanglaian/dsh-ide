/**
 * **调试工具条的可用性矩阵**（pass3 票 02）：IDEA 的八颗按钮谁亮谁灭、灭的原因。
 *
 * ## 为什么单独一个纯函数
 *
 * 工具条按 IDEA 对齐：启动或重启（互斥交替）/ 停止 / 继续 / 暂停 / 步过 / 步入 /
 * 步出 / 静音断点，且**每个禁用态都要能解释**（title / aria-label 带原因）。
 * 「能不能点」是纯决策，不该散在 JSX 的 `disabled={...}` 里 —— 那样每颗按钮的
 * 判据各写一遍、测试只能靠 SSR 猜。这个模块零依赖（连 locale 都不 import：
 * 只返回**原因种类**，文案由组件用 `devT` 映射），所以单测可以直接打矩阵。
 *
 * ## 不是"第二套动作层"
 *
 * 真正的**动作执行**仍然只有一套：
 * - 启动 / 停止 / 重启 → `useSlotControls()`（`services-actions.ts` 的 `ServicesActions`
 *   矩阵 + 唯一启动链路）；
 * - 继续 / 暂停 / 步进 / 静音断点 → `debug-store.ts` 的 `continueDebug()` 等。
 *
 * 本文件只回答"这颗按钮现在该不该亮、灭的时候说什么"，不调用任何宿主接口。
 * 启动 / 停止的可用性**直接吃** `servicesActionsOf()` 的结果（传入 `actions`），
 * 不重复推导。
 */
import type { DebugPhase } from '../../contract.js'
import type { ServicesActions } from '../services-actions.js'

/** 调试工具条上的动作 id（顺序 = 渲染顺序，照票面的 IDEA 顺序）。 */
export type DebugToolbarActionId =
  | 'start'
  | 'rerun'
  | 'stop'
  | 'resume'
  | 'pause'
  | 'over'
  | 'into'
  | 'out'
  | 'mute'

/**
 * 禁用原因的种类（组件映射成 8 语之外的 zh/en 开发文案，见 `dev-text.ts`）。
 *
 * 用种类而不是成稿文案：矩阵测试断言的是"为什么灭"，与语言无关；
 * 文案只在 `SlotToolbar` 渲染时取一次。
 */
export type DebugToolbarReason =
  | 'busy'
  | 'notAttached'
  | 'notPaused'
  | 'alreadyPaused'
  | 'noBreakpoints'
  | 'notRunning'
  | 'noStart'
  | 'noRerun'

/** 矩阵里的一颗按钮。 */
export interface DebugToolbarAction {
  /** 动作 id（点击回调、`data-services-act` 探针都按它分派）。 */
  readonly id: DebugToolbarActionId
  /** 现在能不能点。 */
  readonly enabled: boolean
  /** 灭了的原因（`enabled === false` 时一定有）。 */
  readonly reason?: DebugToolbarReason | undefined
  /** 开关型动作的按下态（目前只有「静音断点」）。 */
  readonly active?: boolean | undefined
}

/** 矩阵输入。 */
export interface DebugToolbarInput {
  /** 调试器阶段（`detached` / `attaching` / `running` / `paused` / `exited`）。 */
  readonly phase: DebugPhase
  /** 断点数量（静音断点的对象）。 */
  readonly breakpointCount: number
  /** 断点当前是否静音。 */
  readonly muted: boolean
  /** 有动作在飞（防连点）。 */
  readonly busy: boolean
  /** 槽位的启动 / 停止 / 重跑可用性（`servicesActionsOf()` 的结果）。 */
  readonly actions: ServicesActions
}

/** 调试器算不算"已经连上"（能暂停；与 `SlotToolbar` 的 `attached` 同口径）。 */
function isAttached(phase: DebugPhase): boolean {
  return phase === 'running' || phase === 'paused' || phase === 'attaching'
}

/**
 * 算出一帧调试工具条的可用性矩阵。
 *
 * 禁用原因优先级：**busy 优先**（上一动作没结算时，其它原因都不重要），
 * 其次才是各自动作的前置条件。顺序固定，测试按顺序断言。
 *
 * @param input - 阶段 / 断点数 / 静音态 / busy / 槽位动作矩阵。
 * @returns 八颗按钮：启动 **或** 重启（有活实例只给重启）/ 停止 / 继续 / 暂停 /
 *   步过 / 步入 / 步出 / 静音断点。
 */
export function debugToolbarActionsOf(input: DebugToolbarInput): readonly DebugToolbarAction[] {
  const { phase, breakpointCount, muted, busy, actions } = input
  const paused = phase === 'paused'
  const attached = isAttached(phase)

  /**
   * 生成一颗按钮：busy 时统一禁用并给出「上一个动作还没完成」。
   *
   * @param id - 动作 id。
   * @param ready - 非 busy 时是否可用。
   * @param reason - 非 busy 且不可用时的原因。
   * @returns 矩阵项。
   */
  const action = (
    id: DebugToolbarActionId,
    ready: boolean,
    reason: DebugToolbarReason,
  ): DebugToolbarAction => {
    if (busy) return { id, enabled: false, reason: 'busy' }
    if (ready) return { id, enabled: true }
    return { id, enabled: false, reason }
  }

  /*
   * 启动 / 重启**交替**：与运行窗、服务窗同一条判据 —— 有活实例（排队 / 启动中 /
   * 运行中 / 停止中）只给「重启」，没有活实例才给「启动」。调试窗的启动走调试模式
   * （`onDebug`），因此读 `actions.canDebug`；重启沿用槽位的重跑语义与可用性。
   */
  const primary = actions.canStop
    ? action('rerun', actions.canRerun, 'noRerun')
    : action('start', actions.canDebug, 'noStart')
  return [
    primary,
    // 停止：停的是**槽位实例**，可用性直接吃 servicesActionsOf 的结果。
    action('stop', actions.canStop, 'notRunning'),
    // 继续：只在暂停时可用（IDEA 的 Resume 同理）。
    action('resume', paused, 'notPaused'),
    // 暂停：已经暂停就没意义；没连上调试器也停不了。
    action('pause', attached && !paused, paused ? 'alreadyPaused' : 'notAttached'),
    // 步进三颗：只在暂停时可用。
    action('over', paused, 'notPaused'),
    action('into', paused, 'notPaused'),
    action('out', paused, 'notPaused'),
    // 静音断点：开关型；没有断点时没有对象可静音（和工具条旧行为一致）。
    {
      ...action('mute', breakpointCount > 0, 'noBreakpoints'),
      active: muted,
    },
  ]
}
