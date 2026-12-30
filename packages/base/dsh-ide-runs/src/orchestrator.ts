/**
 * 批量启动的调度：并发上限 + 依赖门控。
 *
 * ## 并发上限管的是"**启动**"，不是"在跑"
 *
 * §7.2 给的理由是"4 个 JVM **同时启动**会打满开发机（Maven + Spring 启动
 * 很吃 CPU/内存）" —— 说的是启动那一下的开销，不是运行时的常驻开销。
 * 所以槽位从"发车"占到"这条 run 落定"（`running` / `failed` / `stopped`），
 * 落定之后就让给下一个。
 *
 * ⚠️ §7.2 那段示例代码 `start(id).finally(() => { this.running-- })` 是
 * **没有效果**的：`start()` 把进程 spawn 出去就返回了，槽位在 JVM 还没
 * 开始吃 CPU 的时候就还回去了。这里按**它自己写的理由**实现。
 *
 * 副作用是"在跑的服务数"可以超过上限（上限 3 时跑 5 个服务是允许的），
 * 这是有意的 —— 限制常驻数量会让"批量起一整套微服务"变得做不到。
 *
 * ## 依赖门控为什么可以跳队
 *
 * 队列里找的是"**第一个能发车的**"，不是死守 FIFO。因为中间件永远排在
 * 应用前面（客户端就是这么排的），死守 FIFO 没有额外好处，反而会在
 * "第一条的中间件一直不就绪"时把后面无关的 run 一起卡住。
 *
 * 这个类只做**纯调度**：不认识进程、不认识 cordis。谁满足依赖、谁能发车，
 * 都由调用方通过 `ready` 回调告诉它 —— 所以它能单测。
 */

/** 排队中的一条。 */
export interface QueueEntry {
  /** run id。 */
  readonly id: string
  /** 给人看的名字（也是 `dependsOn` 里引用的键）。 */
  readonly label: string
  /** 要等哪些 label 就绪。 */
  readonly dependsOn: readonly string[]
  /**
   * 这条自己映射的宿主机端口（中间件才有）。
   *
   * 用来在"中间件不是我们起的"时直接探端口 —— 比如用户自己
   * `docker compose up` 过了，或者上一次忘了关。
   */
  readonly expectedPort?: number
}

/** 批量启动的调度队列。 */
export class RunQueue {
  /** 还没发车的。顺序就是入队顺序。 */
  private readonly pending: QueueEntry[] = []
  /** 已经发车、占着槽位的 id。 */
  private readonly active = new Set<string>()

  /**
   * 入队。
   * @param entry - 排队项。
   */
  enqueue(entry: QueueEntry): void {
    this.pending.push(entry)
  }

  /**
   * 把一条从队列里摘掉（用户手动停了它，或者它自己失败了）。
   * @param id - run id。
   * @returns 摘掉了吗。
   */
  remove(id: string): boolean {
    const index = this.pending.findIndex((entry) => entry.id === id)
    if (index < 0) return false
    this.pending.splice(index, 1)
    return true
  }

  /** 还在排队的（只读快照）。 */
  pendingEntries(): readonly QueueEntry[] {
    return this.pending
  }

  /** 排队的条数。 */
  get queuedCount(): number {
    return this.pending.length
  }

  /** 占着槽位的条数。 */
  get activeCount(): number {
    return this.active.size
  }

  /**
   * 某条在队列里的位置（1 起）。
   * @param id - run id。
   * @returns 位置；不在队列里就是 undefined。
   */
  positionOf(id: string): number | undefined {
    const index = this.pending.findIndex((entry) => entry.id === id)
    return index < 0 ? undefined : index + 1
  }

  /**
   * 取下一个能发车的。
   *
   * 同时满足两个条件才会被取走：**还有槽位**，且 `ready` 认它。
   * 取走之后它立刻占一个槽位，直到 {@link release}。
   * @param max - 并发上限（≤0 视为不限）。
   * @param ready - 这条的依赖满足了吗。
   * @returns 取到的那条；没有就是 undefined。
   */
  takeNext(max: number, ready: (entry: QueueEntry) => boolean): QueueEntry | undefined {
    if (max > 0 && this.active.size >= max) return undefined
    const index = this.pending.findIndex((entry) => ready(entry))
    if (index < 0) return undefined
    const entry = this.pending.splice(index, 1)[0]
    if (entry === undefined) return undefined
    this.active.add(entry.id)
    return entry
  }

  /**
   * 释放槽位（这条落定了）。
   * @param id - run id。
   */
  release(id: string): void {
    this.active.delete(id)
  }

  /**
   * 清空（插件卸载 / 全部停掉）。
   * @returns 被清掉的排队项。
   */
  clear(): QueueEntry[] {
    const drained = this.pending.splice(0, this.pending.length)
    this.active.clear()
    return drained
  }
}

/**
 * 判断一条 run 算不算"落定"了（可以让出启动槽位）。
 *
 * `running` 也算落定 —— 机器最吃紧的是 Spring 启动那几秒，起来了就过去了。
 * @param status - run 状态。
 * @returns 落定了吗。
 */
export function isSettled(status: string): boolean {
  return status === 'running' || status === 'stopped' || status === 'failed'
}

/**
 * 判断一条 run 是不是**真的结束了**（进程退出 / 启动失败 / 被停）。
 *
 * ★ 和 {@link isSettled} 分开：`running` 算落定（可以让出启动槽位），但**不算**
 *   结束。把两者混用，会在应用刚打出第一行日志、状态变 `running` 的那一刻
 *   触发"进程没了"的清理 —— 真机上就是这么把调试会话收掉的。
 * @param status - run 状态。
 * @returns 结束了吗。
 */
export function isStopped(status: string): boolean {
  return status === 'stopped' || status === 'failed'
}
