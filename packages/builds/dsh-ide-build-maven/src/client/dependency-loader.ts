/**
 * **依赖树加载器**（devtools-ux-pass 票 03）—— 两段式的状态机 + FIFO 执行队列。
 *
 * 为什么从 `maven-pane.tsx` 里抽出来：队列 / 取消 / 缓存这些行为是**可观察**的
 * （「展开直接依赖才发一次请求」「第二个模块排队、前一个结束自动续跑」「Reload
 * 真取消」），而 React 组件没法在 `node:test` 里直接驱动（没有 DOM、effect 也不
 * 跑）。抽成这个不依赖 React 的小状态机后，测试用一个**假 host**（`fetchTree`
 * 计数）就能把这些验收逐条钉住。
 *
 * 职责边界：
 * - 这里只做「什么时候发请求 / 结果放哪 / 队怎么走 / 怎么取消」；
 * - 真正的 RPC（`devtoolsMaven.mavenDependencies`）由调用方注入 `fetchTree`；
 * - 渲染由调用方订阅 `onChange` 重新读 `deps` / `queue`。
 *
 * 两段式：`deps` 里没有条目 = 第一段（只显示本地 pom 的直接依赖，**零请求**）；
 * 用户展开某条直接依赖 → {@link DependencyLoader.request} 才把模块放进队列。
 */
import type { MavenDependencyNode } from '../contract.js'
import {
  EMPTY_DEPENDENCY_QUEUE,
  dependencyQueuePosition,
  dependencyLoadDecision,
  dependencyQueueClear,
  dependencyQueueEnqueue,
  dependencyQueueFinish,
  type DependencyLoadDecision,
  type DependencyQueue,
} from './maven-view.js'

/** 一个模块依赖树的客户端状态（`idle` = 只显示直接依赖）。 */
export type DepsEntry =
  | { readonly kind: 'idle' }
  | { readonly kind: 'ready'; readonly tree: readonly MavenDependencyNode[] }
  | { readonly kind: 'error'; readonly message: string }

/** 空条目（引用稳定：没加载过的模块共用）。 */
export const EMPTY_DEPS_ENTRY: DepsEntry = { kind: 'idle' }

/** 依赖树加载器（`maven-pane` 持有实例，测试直接驱动）。 */
export interface DependencyLoader {
  /** 各模块的已加载状态（不可变快照：没变的模块条目引用不变，模块子树才能 memo）。 */
  readonly deps: Readonly<Record<string, DepsEntry>>
  /** 执行队列（同一时刻最多一个在跑 + FIFO 等待表）。 */
  readonly queue: DependencyQueue
  /**
   * 展开某条直接依赖（或重试失败）→ 排队一次 `dependency:tree`。
   * @param dir - 模块目录。
   * @returns 决策（`cached` / `loading` / `queued` 都表示这次什么都不用发）。
   */
  request(dir: string): DependencyLoadDecision
  /**
   * **刷新**一个模块的依赖树：强制重跑，但**保留旧结果**在屏幕上，新结果回来再替换
   * （Reload 时不塌、不闪）。
   * @param dir - 模块目录。
   * @returns 决策（`loading` / `queued` 表示已经在队里，不用重复入队）。
   */
  refresh(dir: string): DependencyLoadDecision
  /**
   * Reload / 面板卸载：**取消在飞请求**（abort → 宿主 kill 进程）、清内存缓存、
   * 清空队列。磁盘缓存不归这里管（宿主侧保留）。
   */
  reset(): void
  /** 卸载（等价 reset，但不再通知渲染）。 */
  dispose(): void
}

/**
 * 建一个依赖树加载器。
 * @param input - 发请求 + 状态变化回调。
 * @returns 加载器。
 */
export function createDependencyLoader(input: {
  /** 发一次 `dependency:tree`（signal 用于 Reload 取消）。 */
  readonly fetchTree: (dir: string, signal: AbortSignal) => Promise<readonly MavenDependencyNode[]>
  /** 状态变化（队列 / 条目 / 取消）时调用，调用方据此重渲染。 */
  readonly onChange: () => void
}): DependencyLoader {
  let deps: Readonly<Record<string, DepsEntry>> = {}
  let queue: DependencyQueue = EMPTY_DEPENDENCY_QUEUE
  /** Reload 代次：旧请求回来时代次不一致 → 结果丢弃。 */
  let epoch = 0
  /** 当前在飞请求的取消句柄（一个时刻最多一个）。 */
  let inFlight: AbortController | undefined

  /**
   * 通知调用方重渲染。
   *
   * ⚠️ 卸载后仍可能被调用（迟到 Promise）：React 18 对「已卸载组件 setState」是静默
   * no-op，不会炸；真正的 UI 正确性由 `epoch` 保证（卸载/Reload 都会 +1）。
   */
  const notify = (): void => {
    input.onChange()
  }

  /**
   * 真正发起一次请求（队列的「执行」落点）。
   * @param dir - 模块目录。
   * @param epochAtStart - 发起时的 Reload 代次。
   */
  const start = (dir: string, epochAtStart: number): void => {
    const controller = new AbortController()
    inFlight = controller
    void input.fetchTree(dir, controller.signal).then(
      (tree) => finish(dir, epochAtStart, { kind: 'ready', tree }),
      (cause: unknown) =>
        // 取消不是错误：Reload 已经代次 +1（结果会被丢弃），这里只兜底复位。
        finish(
          dir,
          epochAtStart,
          controller.signal.aborted
            ? { kind: 'idle' }
            : { kind: 'error', message: cause instanceof Error ? cause.message : String(cause) },
        ),
    )
  }

  /**
   * 一个任务结束：写结果 → 队列出队 → **自动开始下一个**。
   * @param dir - 模块目录。
   * @param epochAtStart - 发起时的 Reload 代次。
   * @param entry - 要写入的依赖条目。
   */
  const finish = (dir: string, epochAtStart: number, entry: DepsEntry): void => {
    if (epoch !== epochAtStart) return
    inFlight = undefined
    deps = { ...deps, [dir]: entry }
    const finished = dependencyQueueFinish(queue)
    queue = finished.queue
    notify()
    if (finished.next !== undefined) start(finished.next, epoch)
  }

  return {
    get deps(): Readonly<Record<string, DepsEntry>> {
      return deps
    },
    get queue(): DependencyQueue {
      return queue
    },
    request(dir: string): DependencyLoadDecision {
      const entry = deps[dir] ?? EMPTY_DEPS_ENTRY
      const decision = dependencyLoadDecision({
        treeLoaded: entry.kind === 'ready',
        loading: queue.running === dir,
        queued: queue.pending,
        dir,
        requested: true,
      })
      if (decision.kind !== 'needs-tree') return decision
      const enqueued = dependencyQueueEnqueue(queue, dir)
      queue = enqueued.queue
      notify()
      if (enqueued.action === 'start') start(dir, epoch)
      return decision
    },
    refresh(dir: string): DependencyLoadDecision {
      if (queue.running === dir) return { kind: 'loading' }
      if (queue.pending.includes(dir)) {
        const position = dependencyQueuePosition(queue, dir)
        return position === undefined ? { kind: 'loading' } : { kind: 'queued', position }
      }
      const enqueued = dependencyQueueEnqueue(queue, dir)
      queue = enqueued.queue
      notify()
      if (enqueued.action === 'start') start(dir, epoch)
      return { kind: 'needs-tree' }
    },
    reset(): void {
      epoch += 1
      inFlight?.abort()
      inFlight = undefined
      deps = {}
      queue = dependencyQueueClear()
      notify()
    },
    dispose(): void {
      // 卸载：取消在飞、让字段数据失效，但**不**把自己标成永久死亡 ——
      // React StrictMode 的 mount → unmount → mount 会先跑一次 cleanup；
      // 组件重新挂载后 loader 必须还能工作（这里只 abort + epoch++ 就够）。
      epoch += 1
      inFlight?.abort()
      inFlight = undefined
    },
  }
}
