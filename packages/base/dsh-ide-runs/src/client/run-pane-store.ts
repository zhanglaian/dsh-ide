/**
 * 「运行」页的**会话级选择状态**（票 05；票 02 起增加"选中哪条运行配置"）。
 *
 * ## 为什么是模块级 store，而不是组件 state
 *
 * 开发面板是 keep-alive 的（切图标只隐藏不卸载），所以组件 state 本来就能活过
 * 切换。但还差两种路径：
 *
 * 1. **页签正文被平台卸载**（切到终端页签、右栏收起、会话切换再回来）——组件
 *    state 全丢；模块级 store 还在。
 * 2. 控制台槽位（`console/`）的滚动位置在 DOM 上（keep-alive 保住），而"选中哪条实例"
 *    是跨组件的事实（配置列表选中 → 控制台过滤），放在共享 store 里才只有
 *    一份真相。
 *
 * ## 票 02：为什么还要记"选中的运行配置"
 *
 * 全局快捷键（Shift+F10 运行 / Shift+F9 调试）的 `resolve()` 是**同步、无 React
 * 上下文**的：它只能读模块级快照。而「运行」页原来的选中态只有"选中的运行实例"
 * （`RunRecord.id`）—— 实例反查配置得先有 live 列表，快捷键拿不到。
 *
 * 所以选中配置时把 `{ sessionId, selectedConfigId }` 一起记下来，快捷键据此启动。
 * 这不是第二套真值：实例的选中仍由 `selectedRunId` 表示，配置的选中只是"眼下的
 * 启动目标"，两者在同一次用户动作里一起写（`run-pane.tsx`）。
 *
 * 与 `services-store.ts` 同一手法（模块级 + `useSyncExternalStore`），不引依赖。
 */
import { useSyncExternalStore } from 'react'

/** 「运行」页的状态。 */
export interface RunPaneState {
  /**
   * 选中的运行实例 id（`RunRecord.id`）；undefined = 不筛，控制台显示全部 run。
   *
   * 用户点运行配置列表里的某条实例时写入；点同一条再点一次不清除 —— 清除是
   * 顶部「全部」入口的事（见 `run-pane.tsx`），不是误触能触发的。
   */
  readonly selectedRunId?: string
  /**
   * 选中的运行配置 id（`LaunchConfig.id`）—— 快捷键的**启动目标**。
   *
   * 只在 `selectedConfigId` 有值时才有意义；`sessionId` 是它所属的会话（快捷键
   * 的 `resolve()` 没有会话参数，只能从这里拿）。
   */
  readonly selectedConfigId?: string
  /** `selectedConfigId` 所属的会话 id。 */
  readonly sessionId?: string
}

/** 初始状态（不选中任何实例 = 和今天一样显示全部 run 的日志）。 */
let state: RunPaneState = {}

/** 订阅者。 */
const listeners = new Set<() => void>()

/**
 * 只保留有值的字段（快照形状要和旧版一致：什么都没选时是 `{}`）。
 * @param patch - 三个可选字段。
 * @returns 干净的状态对象。
 */
function tidy(patch: RunPaneState): RunPaneState {
  const next: { selectedRunId?: string; selectedConfigId?: string; sessionId?: string } = {}
  if (patch.selectedRunId !== undefined) next.selectedRunId = patch.selectedRunId
  if (patch.selectedConfigId !== undefined) next.selectedConfigId = patch.selectedConfigId
  if (patch.sessionId !== undefined) next.sessionId = patch.sessionId
  return next
}

/**
 * 改状态并通知（引用稳定：内容没变就不动，避免无谓重渲染）。
 * @param next - 新状态。
 */
function commit(next: RunPaneState): void {
  const clean = tidy(next)
  if (
    clean.selectedRunId === state.selectedRunId &&
    clean.selectedConfigId === state.selectedConfigId &&
    clean.sessionId === state.sessionId
  ) {
    return
  }
  state = clean
  for (const listener of listeners) listener()
}

/**
 * 选中一条运行实例（`undefined` = 清除选择，控制台回到"全部 run"）。
 *
 * 只动实例那一格：选中的配置（快捷键目标）保留 —— 用户从配置 A 的实例切到
 * 配置 B 的实例时，两步写入（`run-pane.tsx`）各自生效且不会互相清掉。
 * @param runId - 运行实例 id。
 */
export function selectRun(runId: string | undefined): void {
  commit({ ...state, selectedRunId: runId })
}

/**
 * 选中一条运行配置（快捷键的启动目标）。
 *
 * @param sessionId - 这条配置所属的会话。
 * @param configId - 配置 id；`undefined` = 清掉启动目标。
 */
export function selectConfig(sessionId: string, configId: string | undefined): void {
  commit(
    configId === undefined
      ? { ...state, selectedConfigId: undefined, sessionId: undefined }
      : { ...state, selectedConfigId: configId, sessionId },
  )
}

/**
 * 当前快照（`useSyncExternalStore` 用；引用稳定）。
 * @returns 状态。
 */
export function runPaneSnapshot(): RunPaneState {
  return state
}

/**
 * 订阅状态变化。
 * @param listener - 回调。
 * @returns 取消订阅。
 */
export function subscribeRunPane(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 读当前选中的实例 id（组件里用）。
 * @returns id；没选中时为 `undefined`。
 */
export function useSelectedRunId(): string | undefined {
  return useSyncExternalStore(subscribeRunPane, runPaneSnapshot, runPaneSnapshot).selectedRunId
}

/**
 * 读当前选中的运行配置 id（组件里用：配置列表据此画选中态）。
 * @returns id；没选中时为 `undefined`。
 */
export function useSelectedConfigId(): string | undefined {
  return useSyncExternalStore(subscribeRunPane, runPaneSnapshot, runPaneSnapshot).selectedConfigId
}

/**
 * 快捷键的启动目标（同步、无 React：`ShortcutCommand.resolve()` 里调用）。
 *
 * @returns `{ sessionId, configId }`；没选中配置时为 `undefined`。
 */
export function selectedLaunchTarget(): { readonly sessionId: string; readonly configId: string } | undefined {
  if (state.selectedConfigId === undefined || state.sessionId === undefined) return undefined
  return { sessionId: state.sessionId, configId: state.selectedConfigId }
}

/**
 * 一条实例还在不在（面板用它把"已停止的历史选择"收掉）。
 *
 * 运行实例会被 `prune()` 清掉；选中的那条消失后控制台仍在筛一个不存在的 id 上
 * 就是空屏。所以渲染时发现选择失效 → 由调用方决定回退（`run-pane.tsx` 的 effect）。
 * @param runId - 选中 id。
 * @param liveIds - 当前列表里的 id 集合。
 * @returns 仍在时为 true。
 */
export function selectionAlive(runId: string | undefined, liveIds: ReadonlySet<string>): boolean {
  return runId !== undefined && liveIds.has(runId)
}

/**
 * 选中实例失效时的**回退值**（票 05 返工：接上回退，不留空屏）。
 *
 * - 选中且还活着 → 原样保留；
 * - 选中但已被 `prune()` 清掉 / 从未存在 → `undefined`（控制台回到「全部 run」）；
 * - 本来没选 → `undefined`。
 *
 * 单独做成纯函数：面板渲染用它算"这一帧实际按谁过滤"，effect 用它决定要不要
 * 把 store 里那条死 id 清掉（两处同一判据，避免渲染与清理各写一套）。
 * @param runId - store 里选中的 id。
 * @param liveIds - 当前实例列表的 id 集合。
 * @returns 这一帧生效的选中 id。
 */
export function fallbackSelection(
  runId: string | undefined,
  liveIds: ReadonlySet<string>,
): string | undefined {
  return selectionAlive(runId, liveIds) ? runId : undefined
}
