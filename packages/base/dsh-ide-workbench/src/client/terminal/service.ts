/**
 * 平台终端服务的**结构化探测**。
 *
 * ## 为什么不把 `webTerminals` 写进 `inject`
 *
 * `inject` 是**硬依赖**：服务不在，整个插件不加载。而终端只是工作台的一个页签 ——
 * 用户装了工作台但没有终端控制器时，输出页签、几何挤压、持久化都还应该能用。
 * 所以这里用 `ctx.get('webTerminals')` 探一下，再用**结构**判断它是不是我们要的
 * 东西（`view` / `close` / `recover` 都是函数）。
 *
 * ## 为什么不 import 那个包
 *
 * 平台的 `@deepseek-ai/dsh-api-terminal-controller/client` 不在 9 个种子模块表里，
 * 也没有任何导出是我们需要的 —— 全部能力都是 `ctx.webTerminals` 上的实例方法。
 * 一旦 `import` 它，bundle 就会多一条裸 `require`（浏览器里直接失败）。
 * 所以只做 `import type`（编译期擦除）。
 *
 * ## 版本漂移怎么办
 *
 * 探测是**按能力**而不是按版本：宿主哪天多了一个方法我们不管，少了一个我们
 * 立刻降级成"没有终端服务"。这比版本号比较可靠。
 */
import { log } from '../log.js'

/** 终端视图的状态投影（我们只关心这几个字段）。 */
export interface TerminalStatus {
  /** 生命周期阶段。 */
  readonly phase: string
  /** 现在能输入吗。 */
  readonly writable: boolean
  /** 失败原因。 */
  readonly error: string | undefined
  /**
   * 平台给出的**产品错误标识**（`missingTerminal` / `terminalLimit` / `inputFull`…）。
   *
   * 和 `error` 分开：`error` 是给人看的原文，`issue` 是给代码判断的稳定值。
   * `missingTerminal` 是"这条内容身份绑定的宿主终端已经不存在"——**必须**换内容
   * 身份重建，单纯重试永远好不了（见 `Workbench.tsx` 的 `rebuildTerminal`）。
   */
  readonly issue: string | undefined
  /** 标题。 */
  readonly title: string | undefined
  /** 最大列数（`fit` 时要夹住）。 */
  readonly maxCols: number | undefined
  /** 最大行数。 */
  readonly maxRows: number | undefined
  /** 宿主建议的 scrollback。 */
  readonly scrollback: number | undefined
}

/** 一帧渲染数据（宿主给的原始形状）。 */
export type RenderFrame =
  | { readonly type: 'snapshot'; readonly screen: string; readonly info: { readonly cols: number; readonly rows: number } }
  | { readonly type: 'output'; readonly data: string }

/** 渲染状态。 */
export interface RenderState {
  readonly revision: number
  readonly frame: RenderFrame
}

/** `view.state` 的形状（`SnapshotStore`）。 */
export interface TerminalStateStore {
  getSnapshot(): { readonly phase?: string; readonly writable?: boolean; readonly error?: string; readonly issue?: string; readonly title?: string; readonly render?: RenderState; readonly environment?: { readonly maxCols?: number; readonly maxRows?: number; readonly scrollback?: number } }
  subscribe(listener: () => void): () => void
}

/** 终端视图（`TerminalView` 的结构化类型）。 */
export interface TerminalViewLike {
  readonly id: string
  readonly state: TerminalStateStore
  mount(): () => void
  refresh(): Promise<void>
  connect(): void
  acknowledge(revision: number): void
  write(data: string): void
  resize(cols: number, rows: number): void
  close(): Promise<void>
}

/** 终端服务（`ClientTerminals` 的结构化类型）。 */
export interface WebTerminalsLike {
  view(sessionId: string, key: string, contentId: string, terminalId?: string, shellPath?: string): TerminalViewLike
  launchShells(sessionId: string, signal: AbortSignal): Promise<{ readonly shells: readonly { readonly path: string; readonly name: string }[]; readonly selectedShell: string | undefined }>
  selectShell(path: string): void
  close(sessionId: string, key: string, contentId: string, terminalId?: string): void
  retainTabs(tabs: readonly { readonly sessionId: string; readonly tabId: string; readonly contentId: string }[]): void
  recover(sessionId: string): Promise<readonly { readonly id: string }[]>
}

/** 当前探到的服务（`undefined` = 这个环境没有终端）。 */
let service: WebTerminalsLike | undefined

/**
 * 探测器。
 *
 * ⚠️ 不能只在 `apply()` 里探一次：终端控制器是**别的插件**注册的服务，它可能
 * 比我们晚到（loader 行的顺序不是契约）。所以留一个探测器，`terminals()` 在
 * 还没接上时再探一次 —— 这是**渲染时**的一次属性读，不是轮询。
 */
let probe: (() => unknown) | undefined

/** 「终端服务到了没有」的订阅者。 */
const listeners = new Set<() => void>()

/** 我们声明持有的终端（`retainTabs` 的输入）。 */
const held = new Map<string, { readonly sessionId: string; readonly tabId: string; readonly contentId: string }>()

/**
 * 装服务（`apply()` 里调）。
 *
 * @param source - 服务本身，或一个探测器（`() => ctx.get('webTerminals')`）。
 * @returns 探测成功时为 `true`。
 */
export function installTerminals(source: unknown): boolean {
  probe = typeof source === 'function' ? (source as () => unknown) : () => source
  return adopt(probe())
}

/**
 * 订阅"终端服务到了没有"。
 *
 * ## 为什么必须有这个订阅（这是一个真实 bug 的修复）
 *
 * `ctx.get('webTerminals')` 是**一次性读**：平台那个插件和我们是同一批加载的，
 * 没有顺序保证。原来 `TerminalPane` 在 render 里读一次 `terminalsAvailable()`，
 * 读到 `false` 就渲染成"这个环境没有终端"，而**没有任何东西会再触发一次 render** ——
 * 服务随后到了，界面却永远停在那一帧。
 *
 * 实测症状：工作台打开、终端页签选中，状态永远停在「正在准备终端…」，
 * 控制台一条日志都没有（连"创建终端"都没打出来），因为创建用的 effect 第一行就
 * `if (!available) return`。而它是不是好的**取决于加载顺序** —— 同一个人刷新两次
 * 可能一次能用一次不能用。
 *
 * 所以：`adopt()` 在**可用性真的变了**的时候通知，组件用 `useSyncExternalStore`
 * 订阅。不变就不通知，避免 `terminals()` 反复探测造成的通知风暴。
 *
 * @param listener - 变化回调。
 * @returns 退订。
 */
export function subscribeTerminals(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 通知订阅者（只在可用性真的变了时调）。 */
function notifyTerminals(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * 采纳一个候选。
 *
 * @param candidate - 候选。
 * @returns 成功时为 `true`。
 */
function adopt(candidate: unknown): boolean {
  const next = isTerminals(candidate) ? candidate : undefined
  if (next === service) return next !== undefined
  service = next
  if (next !== undefined) log('terminal', '已接上宿主的终端服务')
  notifyTerminals()
  return next !== undefined
}

/**
 * 这个环境有终端吗。
 *
 * @returns 有则为 `true`。
 */
export function terminalsAvailable(): boolean {
  return terminals() !== undefined
}

/**
 * 取服务（没接上就再探一次 —— 服务可能比我们晚注册）。
 *
 * @returns 服务；没有时为 `undefined`。
 */
export function terminals(): WebTerminalsLike | undefined {
  if (service === undefined && probe !== undefined) adopt(probe())
  return service
}

/**
 * 声明"这个终端我要用"（保命：不声明的话宿主空闲 2 小时后会回收进程）。
 *
 * @param sessionId - 会话 id。
 * @param tabId - 页签 id（**必须**和 `view()` 的 `key` 一致）。
 * @param contentId - 内容身份（稳定字符串，崩溃恢复靠它）。
 */
export function holdTerminal(sessionId: string, tabId: string, contentId: string): void {
  const key = `${sessionId}\u0000${tabId}`
  if (held.has(key)) return
  held.set(key, { sessionId, tabId, contentId })
  syncHolds()
}

/**
 * 撤销声明。
 *
 * @param sessionId - 会话 id。
 * @param tabId - 页签 id。
 */
export function releaseTerminal(sessionId: string, tabId: string): void {
  held.delete(`${sessionId}\u0000${tabId}`)
  syncHolds()
}

/**
 * 撤销某个会话的全部声明（切会话时）。
 *
 * @param sessionId - 会话 id。
 */
export function releaseSession(sessionId: string): void {
  let changed = false
  for (const [key, entry] of [...held]) {
    if (entry.sessionId !== sessionId) continue
    held.delete(key)
    changed = true
  }
  if (changed) syncHolds()
}

/** 把当前持有集合推给宿主。 */
function syncHolds(): void {
  if (service === undefined) return
  try {
    service.retainTabs([...held.values()])
  } catch (error) {
    log('terminal', `retainTabs 失败：${messageOf(error)}`, 'warn')
  }
}

/**
 * 关掉一个终端（**用户明确要关**）。
 *
 * ⚠️ 这里**不**调 `view.dispose()`：那个方法会永久中止这个视图的生命周期，但
 * **不会**关掉进程、也不会把它从宿主的视图表里摘掉 —— 结果是留下一个够不着的
 * 僵尸终端。正确做法是 `close()`（宿主会持久化这个关闭请求，失败还能重试）。
 *
 * @param sessionId - 会话 id。
 * @param tabId - 页签 id。
 * @param contentId - 内容身份。
 */
export function closeTerminal(sessionId: string, tabId: string, contentId: string): void {
  releaseTerminal(sessionId, tabId)
  if (service === undefined) return
  try {
    service.close(sessionId, tabId, contentId)
  } catch (error) {
    log('terminal', `close 失败：${messageOf(error)}`, 'error')
  }
}

/**
 * 列出可用的 shell。
 *
 * @param sessionId - 会话 id。
 * @param signal - 取消信号。
 * @returns shell 列表。
 */
export async function launchShells(
  sessionId: string,
  signal: AbortSignal,
): Promise<{ readonly shells: readonly { readonly path: string; readonly name: string }[]; readonly selectedShell: string | undefined }> {
  if (service === undefined) return { shells: [], selectedShell: undefined }
  try {
    const result = await service.launchShells(sessionId, signal)
    return { shells: result.shells, selectedShell: result.selectedShell }
  } catch (error) {
    log('terminal', `launchShells 失败：${messageOf(error)}`, 'warn')
    return { shells: [], selectedShell: undefined }
  }
}

/**
 * 记下用户选的 shell。
 *
 * @param path - shell 路径。
 */
export function selectShell(path: string): void {
  try {
    service?.selectShell(path)
  } catch {
    // 偏好写不进去不影响这次会话（新终端仍然会用这次传的 shellPath）。
  }
}

/**
 * 形状判断。
 *
 * @param value - 候选。
 * @returns 是终端服务时为 `true`。
 */
function isTerminals(value: unknown): value is WebTerminalsLike {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record['view'] === 'function' &&
    typeof record['close'] === 'function' &&
    typeof record['retainTabs'] === 'function' &&
    typeof record['recover'] === 'function'
  )
}

/**
 * 取错误信息。
 *
 * @param error - 错误。
 * @returns 文本。
 */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
