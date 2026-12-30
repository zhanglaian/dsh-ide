/**
 * 与工作台 `devtoolsWorkbench` 服务的**可选桥**（票 04 / ADR-0006）。
 *
 * ## 为什么需要这一层
 *
 * 「运行」页和服务窗口各自持有一份选中态的历史在票 04 结束：两者都要读写工作台
 * 上的**会话级开发上下文**（`selectRunConfig` / `selectRun` / `clearRun`），启动
 * 成功/失败后还要调 `reveal` 把用户带到实例控制台。
 *
 * 但工作台是**可选组件**（动态 inject，见 `index.tsx`）：没装工作台时运行页面板
 * 也必须在。所以这里把"工作台在不在"收成一个模块级桥：
 *
 * - 装了 → 所有读写走工作台的 Dev Context（一份真值）；
 * - 没装 → 退回 `run-pane-store.ts` 的模块级选择（旧行为），不硬依赖。
 *
 * 桥只在 `index.tsx` 的 `scoped.inject(['devtoolsWorkbench'], …)` 回调里安装，
 * 卸载时拆掉。为什么用模块级单例：面板挂在平台的槽里，没有共同的 React 祖先，
 * 跨组件拿不到同一个 props；跨 bundle 又只能走运行时服务。
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { runPaneSnapshot, selectConfig, selectRun, subscribeRunPane } from './run-pane-store.js'

/**
 * 共享的开发上下文（本包只关心运行相关的两个字段）。
 *
 * 工作台给的是完整快照（还带 workspacePath / module / activeFile），结构上兼容，
 * 直接返回即可 —— 多出来的字段不影响消费方。
 */
export interface SharedDevContext {
  /** 当前选中的运行实例 id。 */
  readonly runId?: string | undefined
  /** 当前选中的运行配置 id（启动意图）。 */
  readonly runConfigId?: string | undefined
}

/** `reveal` 结果的**结构子集**（跨 bundle 不 import 工作台类型）。 */
export interface RevealResultLike {
  readonly ok: boolean
  readonly reason?: string | undefined
}

/**
 * 一个工具动作的**结构子集**（票 03 注册表；runs 客户端只按 id 找动作）。
 *
 * 为什么按结构声明：跨 bundle 拿不到工作台的 `.d.ts`（每个包的 `./client` 导出
 * 指向打包产物），而且旧版工作台可能没有工具动作 API —— 全部**可选**，缺席时
 * 整体降级（服务窗口重跑 Maven 的按钮会禁用并说明原因）。
 */
export interface WorkbenchToolActionFace {
  /** 稳定 id（跨 bundle 契约串，例如 `maven.execute`）。 */
  readonly id: string
  /** 归属页 id（Maven 的动作为 `maven`）。 */
  readonly paneId?: string | undefined
  /** 模式（`run` / `debug` / `reveal` / `stop`）。 */
  readonly mode: string
  /** 标题（每次调用重新取，跟随语言）。 */
  readonly title: () => string
}

/**
 * 工作台工具动作 API 的**结构子集**（票 03；旧版工作台没有这三个成员）。
 *
 * 票 05 起「服务」面板用它在重跑构建工具来源的实例时**调用各自的工具动作**
 * （Maven / Gradle，而不是自己再拼一遍启动逻辑）。
 */
export interface WorkbenchToolActionFaceApi {
  /** 当前全部工具动作（按模式、id 排序）。 */
  listToolActions?(): readonly WorkbenchToolActionFace[]
  /** 用调用那一刻的会话上下文执行动作；动作不存在 / 没会话返回 `false`。 */
  invokeToolAction?(actionId: string, sessionId: string): Promise<boolean>
  /** 订阅动作注册表变化（Maven 插件晚加载时按钮要跟着可用）。 */
  subscribeToolActions?(listener: () => void): () => void
}

/** 跨 bundle 的开窗触发原因（与工作台 `WindowOpenTrigger` 同值）。 */
export type WindowOpenTrigger = 'user' | 'background'

/** 工作台服务面里本包用到的**上下文 + reveal + 工具动作**子集。 */
export interface WorkbenchDevContextFace extends WorkbenchToolActionFaceApi {
  snapshot(sessionId: string): SharedDevContext
  subscribe(sessionId: string, listener: () => void): () => void
  selectRunConfig(sessionId: string, runConfigId: string | undefined): unknown
  selectRun(sessionId: string, runId: string | undefined): unknown
  clearRun(sessionId: string): unknown
  reveal(runId: string, sessionId?: string | undefined): RevealResultLike
  /** 只打开页签（没有实例可选中时，失败提示仍要落到服务窗口）。 */
  openPane?: (paneId: string) => void
  /*
   * 底部工具窗面（票 04 起；二轮票 03 改成**触发感知**；旧版工作台没有 → 可选）。
   *
   * - `openWindow`：`user` = 开窗并激活（用户关过也照开）；`background` = 永远
   *   不开、不激活（后台刷新只更新页签状态点）；
   * - `notifyPaneStatus`：告诉页签条「后台活动可能变了」，让它重算状态点；
   * - `selectWindowSlot` / `windowSlot`：每个窗口记住最后选中的控制台槽位
   *   （会话内、不落盘；只由用户动作 / 用户手选写入）。
   */
  /** 按触发原因打开并激活窗口；返回是否真的打开了。 */
  openWindow?:
    | ((sessionId: string | undefined, paneId: string, trigger: WindowOpenTrigger) => boolean)
    | undefined
  /** 通知页签条重算后台活动状态点。 */
  notifyPaneStatus?: (() => void) | undefined
  /** 记住窗口最后选中的控制台槽位。 */
  selectWindowSlot?: ((sessionId: string, paneId: string, slotKey: string | undefined) => void) | undefined
  /** 读窗口最后选中的控制台槽位。 */
  windowSlot?: ((sessionId: string, paneId: string) => string | undefined) | undefined
}

/** 当前装上的工作台上下文面（undefined = 没装 / 旧工作台没有上下文 API）。 */
let installed: WorkbenchDevContextFace | undefined

/** 桥变化的订阅者（hook 用它触发重新订阅）。 */
const bridgeListeners = new Set<() => void>()

/** 通知桥变化。 */
function notifyBridge(): void {
  for (const listener of [...bridgeListeners]) listener()
}

/**
 * 一个对象是否具备完整的上下文 + reveal 能力。
 *
 * 旧版工作台（票 03 之前）只有页签注册表；那时 `snapshot` 这些方法不存在，
 * 必须**整体降级**回模块级 store，而不是调一半抛错。
 * @param value - 动态 inject 拿到的服务对象。
 * @returns 是完整上下文面时为 true。
 */
function isWorkbenchDevContext(value: unknown): value is WorkbenchDevContextFace {
  if (typeof value !== 'object' || value === null) return false
  const face = value as Partial<WorkbenchDevContextFace>
  return (
    typeof face.snapshot === 'function' &&
    typeof face.subscribe === 'function' &&
    typeof face.selectRunConfig === 'function' &&
    typeof face.selectRun === 'function' &&
    typeof face.clearRun === 'function' &&
    typeof face.reveal === 'function'
  )
}

/**
 * 装上工作台上下文面。
 *
 * @param service - `devtoolsWorkbench` 服务（可能是旧版 / 不完整）。
 * @returns 卸载函数（只拆自己装的那一个）。
 */
export function installWorkbenchBridge(service: unknown): () => void {
  if (!isWorkbenchDevContext(service)) return () => undefined
  installed = service
  notifyBridge()
  return () => {
    if (installed !== service) return
    installed = undefined
    notifyBridge()
  }
}

/**
 * 当前桥（没装时为 undefined；测试也用它断言降级）。
 * @returns 工作台上下文面。
 */
export function workbenchBridge(): WorkbenchDevContextFace | undefined {
  return installed
}

/**
 * 订阅桥的安装/卸载。
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeWorkbenchBridge(listener: () => void): () => void {
  bridgeListeners.add(listener)
  return () => {
    bridgeListeners.delete(listener)
  }
}

/** 没装工作台时的上下文缓存（引用稳定 —— `useSyncExternalStore` 要求）。 */
let fallbackFrom: ReturnType<typeof runPaneSnapshot> | undefined
let fallbackValue: SharedDevContext = Object.freeze({})

/**
 * 从模块级 store 造一份**引用稳定**的上下文快照。
 * @returns 共享上下文。
 */
function fallbackContext(): SharedDevContext {
  const state = runPaneSnapshot()
  if (state !== fallbackFrom) {
    fallbackFrom = state
    fallbackValue = Object.freeze({
      ...(state.selectedRunId === undefined ? {} : { runId: state.selectedRunId }),
      ...(state.selectedConfigId === undefined ? {} : { runConfigId: state.selectedConfigId }),
    })
  }
  return fallbackValue
}

/**
 * 读某个会话的共享上下文（**非 React**；快捷键/回调里用）。
 * @param sessionId - 会话 id。
 * @returns 上下文快照。
 */
export function sharedDevContext(sessionId: string): SharedDevContext {
  return installed === undefined ? fallbackContext() : installed.snapshot(sessionId)
}

/**
 * 订阅共享上下文变化（工作台缺席时订阅模块级 store）。
 * @param sessionId - 会话 id。
 * @param listener - 回调。
 * @returns 退订。
 */
export function subscribeSharedDevContext(sessionId: string, listener: () => void): () => void {
  return installed === undefined ? subscribeRunPane(listener) : installed.subscribe(sessionId, listener)
}

/**
 * React 绑定：读共享上下文。
 *
 * 工作台晚加载也没问题：`subscribeWorkbenchBridge` 会触发一次重渲染，重新订阅到
 * 工作台的上下文上。桥只在安装/卸载时变化，所以这个 hook 的重订阅次数是 O(1)。
 * @param sessionId - 会话 id。
 * @returns 当前上下文快照。
 */
export function useSharedDevContext(sessionId: string): SharedDevContext {
  const [bridge, setBridge] = useState(installed)
  useEffect(() => {
    setBridge(installed)
    return subscribeWorkbenchBridge(() => setBridge(installed))
  }, [])
  const subscribe = useCallback(
    (listener: () => void) =>
      bridge === undefined ? subscribeRunPane(listener) : bridge.subscribe(sessionId, listener),
    [bridge, sessionId],
  )
  const snapshot = useCallback(
    () => (bridge === undefined ? fallbackContext() : bridge.snapshot(sessionId)),
    [bridge, sessionId],
  )
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/*
 * 写操作同时更新**工作台上下文 + 模块级 store**。
 *
 * 为什么两处都写：工作台上下文是会话级的（正确），但全局快捷键 `resolve()` 是
 * 同步、无 React 上下文的，它只能读模块级 store（还需要 store 里记着 sessionId）。
 * 所以 store 退化成"同步镜像 / 工作台缺席时的兜底"，真正被面板订阅的真值仍是
 * 工作台上下文（没装工作台时自然只剩 store 一份）。
 */

/**
 * 写「选中的运行配置」（运行页 / 快捷键）。
 *
 * @param sessionId - 会话 id。
 * @param runConfigId - 配置 id；`undefined` 清掉。
 */
export function selectRunConfigShared(sessionId: string, runConfigId: string | undefined): void {
  if (installed !== undefined) installed.selectRunConfig(sessionId, runConfigId)
  selectConfig(sessionId, runConfigId)
}

/**
 * 写「选中的运行实例」（服务窗口 / 运行页 / reveal）。
 *
 * @param sessionId - 会话 id。
 * @param runId - 实例 id；`undefined` 清掉。
 */
export function selectRunShared(sessionId: string, runId: string | undefined): void {
  if (installed !== undefined) installed.selectRun(sessionId, runId)
  selectRun(runId)
}

/**
 * 清掉选中的运行实例（保留选中的配置）。
 * @param sessionId - 会话 id。
 */
export function clearRunShared(sessionId: string): void {
  if (installed !== undefined) installed.clearRun(sessionId)
  selectRun(undefined)
}

/** `reveal` 的降级结果（消费方只需要"成没成 + 原因"）。 */
export interface RevealOutcome {
  readonly ok: boolean
  /** 失败原因（`workbench-unavailable` / 工作台给的原因 / 异常文本）。 */
  readonly reason?: string | undefined
}

/**
 * 把用户带到某个运行实例（打开服务窗口 + 选中它）。
 *
 * 契约要求这里**永不抛**：调用方都在异步启动回调里，`reveal` 失败只该让用户
 * 少一次跳转，不该把"进程已经起来了"变成一条异常。失败一律 `console.warn` 留痕
 * （验收脚本把 console 收进 errors，能看到降级）。
 *
 * @param runId - 运行实例 id。
 * @param sessionId - 会话 id。
 * @returns 结果对象。
 */
export function revealRunShared(runId: string, sessionId: string | undefined): RevealOutcome {
  if (installed === undefined) {
    console.warn('[devtools-runs] reveal unavailable: devtoolsWorkbench is not installed')
    return { ok: false, reason: 'workbench-unavailable' }
  }
  try {
    const result = installed.reveal(runId, sessionId)
    if (result.ok) return { ok: true }
    const reason = result.reason ?? 'unknown'
    console.warn(`[devtools-runs] reveal(${runId}) failed: ${reason}`)
    return { ok: false, reason }
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    console.warn(`[devtools-runs] reveal(${runId}) threw: ${reason}`)
    return { ok: false, reason }
  }
}

/**
 * 按**触发原因**请求打开一个底部窗口（二轮票 03，spec §D）。
 *
 * - `user`：开窗并激活（工作台会清掉本会话的关闭抑制 —— 用户意图优先）；
 * - `background`：工作台永远返回 `false`（不开、不抢焦点）。
 *
 * 旧版工作台没有 `openWindow`（只有 `openPane`）时：用户动作退回 `openPane`
 * （它的语义本来就是"打开并激活"），后台什么都不做 —— 降级也绝不抢焦点。
 * 工作台没装时返回 `false`，调用方（路由）可以把它记成"待用户动作补开"。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id（`run` / `debug` / `build` / `services`）。
 * @param trigger - 触发原因（调用方的事实）。
 * @returns 是否真的打开了窗口。
 */
export function requestWindowOpen(
  sessionId: string,
  paneId: string,
  trigger: WindowOpenTrigger,
): boolean {
  const face = installed
  if (face === undefined) return false
  if (face.openWindow !== undefined) {
    try {
      return face.openWindow(sessionId, paneId, trigger)
    } catch (cause) {
      // 契约同 reveal：界面跳转失败不能把"实例已经起来了"变成异常。
      console.warn(
        `[devtools-runs] opening the ${paneId} window (${trigger}) threw: ${cause instanceof Error ? cause.message : String(cause)}`,
      )
      return false
    }
  }
  // 旧版工作台：没有触发模型。只有用户动作能用 openPane 近似；后台绝不抢焦点。
  if (trigger === 'background' || face.openPane === undefined) return false
  try {
    face.openPane(paneId)
    return true
  } catch (cause) {
    console.warn(`[devtools-runs] opening the ${paneId} window threw: ${cause instanceof Error ? cause.message : String(cause)}`)
    return false
  }
}

/**
 * 显式打开一个底部窗口（**用户动作**用，例如「添加到服务 / 移出服务」后切过去）。
 *
 * 走 `user` 触发：开窗并激活，同时清掉本会话的关闭抑制 —— 「用户要求看这个
 * 窗口」就是用户意图。`sessionId` 缺席时退回 `openPane`。
 *
 * @param sessionId - 会话 id。
 * @param paneId - 窗口 id。
 */
export function openWindowShared(sessionId: string | undefined, paneId: string): void {
  const face = installed
  if (face === undefined) return
  if (sessionId !== undefined && sessionId !== '' && face.openWindow !== undefined) {
    try {
      face.openWindow(sessionId, paneId, 'user')
      return
    } catch (cause) {
      console.warn(`[devtools-runs] opening the ${paneId} window threw: ${cause instanceof Error ? cause.message : String(cause)}`)
      return
    }
  }
  if (face.openPane === undefined) return
  try {
    face.openPane(paneId)
  } catch (cause) {
    console.warn(`[devtools-runs] opening the ${paneId} window threw: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
}

/**
 * 通知工作台：窗口的后台活动可能变了（页签状态点重算）。
 *
 * 后台刷新（`runs/live` / 配置变化）只配得到这个 —— 不是开窗、不是激活。
 * 工作台没装 / 旧版没有该能力时静默（状态点只是提示，缺席不影响功能）。
 */
export function notifyPaneStatusShared(): void {
  const notify = installed?.notifyPaneStatus
  if (notify === undefined) return
  try {
    notify()
  } catch (cause) {
    console.warn(
      `[devtools-runs] notifying pane status threw: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}

/**
 * 构建工具来源 → 「执行」工具动作的稳定 id（跨 bundle 契约串，票 05）。
 *
 * 动作由各自的构建工具包注册（Maven 的 `maven-action.ts` / Gradle 的
 * `gradle-action.ts`），工作台只在中间传话。runs 这边按 id 查找、调
 * `invokeToolAction`，**不** import 对方的实现（跨 bundle 只能走运行时服务）。
 *
 * 为什么不写死一个 `maven.execute`：来源是路由与重跑的唯一判据，动作 id 必须由
 * **来源**查表得到；否则 Gradle 实例会被拿去调 Maven 的动作。
 */
export const EXECUTE_TOOL_ACTION_IDS = Object.freeze({
  maven: 'maven.execute',
  gradle: 'gradle.execute',
} as const)

/** 能经「执行」工具动作重跑的构建工具来源。 */
export type ExecuteActionSource = keyof typeof EXECUTE_TOOL_ACTION_IDS

/** Maven「执行」工具动作的稳定 id（保留给 Maven 既有调用方）。 */
export const MAVEN_EXECUTE_TOOL_ACTION_ID = EXECUTE_TOOL_ACTION_IDS.maven

/**
 * 来源 → 「执行」工具动作 id。
 * @param source - 构建工具来源。
 * @returns 稳定 id。
 */
export function executeActionIdOf(source: ExecuteActionSource): string {
  return EXECUTE_TOOL_ACTION_IDS[source]
}

/**
 * 某个来源的「执行」工具动作当前可不可用。
 *
 * 工作台没装 / 旧版工作台没有动作 API / 对应构建工具插件没加载时都是 `false`。
 * 服务窗口据此把该来源实例的「重跑」禁用并给出可读原因（票 05）。
 * @param source - 构建工具来源。
 * @returns 可用时为 true。
 */
export function executeActionAvailable(source: ExecuteActionSource): boolean {
  const list = installed?.listToolActions
  if (list === undefined) return false
  const actionId = executeActionIdOf(source)
  try {
    return list().some((action) => action.id === actionId)
  } catch {
    // 工作台内部注册表坏掉不该把面板搞崩：当作不可用处理。
    return false
  }
}

/**
 * Maven「执行」工具动作是否可用（Maven 既有调用方的稳定入口）。
 * @returns 可用时为 true。
 */
export function mavenExecuteActionAvailable(): boolean {
  return executeActionAvailable('maven')
}

/**
 * React 绑定：某个来源的「执行」工具动作是否可用。
 *
 * 订阅两件事：桥的安装/卸载（工作台晚加载）与动作注册表变化（构建工具插件晚加载）
 * —— 否则先渲染的服务窗口会一直显示禁用。
 * @param source - 构建工具来源。
 * @returns 可用时为 true。
 */
export function useExecuteActionAvailable(source: ExecuteActionSource): boolean {
  const [bridge, setBridge] = useState(installed)
  useEffect(() => {
    setBridge(installed)
    return subscribeWorkbenchBridge(() => setBridge(installed))
  }, [])
  const subscribe = useCallback(
    (listener: () => void) => {
      const offBridge = subscribeWorkbenchBridge(listener)
      const offActions = bridge?.subscribeToolActions?.(listener)
      return () => {
        offBridge()
        offActions?.()
      }
    },
    [bridge],
  )
  const actionId = executeActionIdOf(source)
  const snapshot = useCallback(() => {
    if (bridge?.listToolActions === undefined) return false
    try {
      return bridge.listToolActions().some((action) => action.id === actionId)
    } catch {
      return false
    }
  }, [actionId, bridge])
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/**
 * React 绑定：Maven「执行」工具动作是否可用（Maven 既有调用方的稳定入口）。
 * @returns 可用时为 true。
 */
export function useMavenExecuteActionAvailable(): boolean {
  return useExecuteActionAvailable('maven')
}

/**
 * React 绑定：Gradle「执行」工具动作是否可用。
 * @returns 可用时为 true。
 */
export function useGradleExecuteActionAvailable(): boolean {
  return useExecuteActionAvailable('gradle')
}

/**
 * 调用某个来源的「执行」工具动作（票 05：服务窗口重跑构建工具来源的实例）。
 *
 * 调用前先把该实例写进共享上下文（{@link selectRunShared}）：动作靠
 * `context.runId` 找到要**精确重跑**的那次执行（module / goals 或 project / tasks）。
 * 动作不存在时返回 `<source>-action-unavailable`；`execute` 抛错时把可读原因
 * 原样返回（面板显示 notice），**不静默**。
 * @param sessionId - 会话 id。
 * @param source - 构建工具来源（决定调哪个动作）。
 * @param runId - 要重跑的运行实例 id。
 * @returns 结果对象（永不抛）。
 */
export async function invokeExecuteAction(
  sessionId: string,
  source: ExecuteActionSource,
  runId: string,
): Promise<RevealOutcome> {
  const face = installed
  const unavailable = `${source}-action-unavailable`
  if (face?.invokeToolAction === undefined) {
    console.warn(
      `[devtools-runs] the ${source} tool action is unavailable: devtoolsWorkbench has no tool actions`,
    )
    return { ok: false, reason: unavailable }
  }
  // ★ 先写上下文：动作从这里读 runId 判断「重跑哪一次执行」。
  selectRunShared(sessionId, runId)
  try {
    const executed = await face.invokeToolAction(executeActionIdOf(source), sessionId)
    return executed ? { ok: true } : { ok: false, reason: unavailable }
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    console.warn(`[devtools-runs] the ${source} tool action failed: ${reason}`)
    return { ok: false, reason }
  }
}

/**
 * 调用 Maven「执行」工具动作（Maven 既有调用方的稳定入口）。
 * @param sessionId - 会话 id。
 * @param runId - 要重跑的 Maven 运行实例 id。
 * @returns 结果对象（永不抛）。
 */
export function invokeMavenExecuteAction(sessionId: string, runId: string): Promise<RevealOutcome> {
  return invokeExecuteAction(sessionId, 'maven', runId)
}

/** 只有测试用：拆桥 + 清掉缓存。 */
export function resetWorkbenchBridge(): void {
  installed = undefined
  fallbackFrom = undefined
  fallbackValue = Object.freeze({})
  notifyBridge()
}
