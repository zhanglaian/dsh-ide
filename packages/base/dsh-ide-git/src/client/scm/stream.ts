/**
 * Git 面板状态流的重连循环。
 *
 * 以前 `ScmPanel` 的 `useEffect` 只订阅一次：首帧读取失败（还没装 Git、Git 路径
 * 不对）会让整条流以错误结束，界面只留下“状态流中断”的红条，之后哪怕装好
 * Git / 改好路径也不会再连。这里统一负责：
 * - 失败或正常结束后按退避间隔重新订阅（1s → 2s → 5s → 10s，封顶）；
 * - 收到任意一帧就把退避重置回 1s；
 * - 卸载时取消定时器并显式 `dispose()` 当前 handle（只 abort 不一定结算，
 *   host 侧生成器的 finally 跑不到，流会泄漏）。
 */

/** 默认重连间隔（毫秒）：第一档短，随后退避并封顶。 */
export const DEFAULT_STREAM_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 10000]

/** 状态流 handle 的最小面（供测试注入）。 */
export interface WorkspaceStreamHandle<T> extends AsyncIterable<T> {
  dispose?(): void
}

/** `subscribeWorkspaceStream` 的参数。 */
export interface WorkspaceStreamRetryOptions<T> {
  /** 开一条新流。 */
  readonly open: () => WorkspaceStreamHandle<T>
  /** 收到一帧；调用方在这里清掉之前的错误。 */
  readonly onFrame: (frame: T) => void
  /** 流发生异常；调用方在这里显示错误。 */
  readonly onError: (error: unknown) => void
  /** 覆盖退避间隔（测试用）。 */
  readonly retryDelaysMs?: readonly number[]
  /** 覆盖定时器（测试用）。 */
  readonly schedule?: (callback: () => void, delayMs: number) => unknown
  /** 覆盖取消定时器（测试用）。 */
  readonly cancel?: (token: unknown) => void
}

/**
 * 订阅一条会在失败 / 结束后自动重连的状态流。
 * @param options - 开流、帧、错误回调与（测试用的）定时器。
 * @returns 停止订阅并释放当前流的闭包。
 */
export function subscribeWorkspaceStream<T>(options: WorkspaceStreamRetryOptions<T>): () => void {
  const schedule =
    options.schedule ?? ((callback: () => void, delayMs: number): unknown => setTimeout(callback, delayMs))
  const cancel =
    options.cancel ??
    ((token: unknown): void => {
      clearTimeout(token as ReturnType<typeof setTimeout>)
    })
  let disposed = false
  let attempt = 0
  let timer: unknown
  let active: WorkspaceStreamHandle<T> | undefined

  const retry = (): void => {
    if (disposed) return
    const delays = options.retryDelaysMs ?? DEFAULT_STREAM_RETRY_DELAYS_MS
    const index = Math.min(attempt, Math.max(0, delays.length - 1))
    const delay = delays[index] ?? 1000
    attempt += 1
    timer = schedule(() => {
      timer = undefined
      void connect()
    }, delay)
  }

  const connect = async (): Promise<void> => {
    if (disposed) return
    let handle: WorkspaceStreamHandle<T>
    try {
      handle = options.open()
    } catch (error) {
      if (disposed) return
      options.onError(error)
      retry()
      return
    }
    active = handle
    try {
      for await (const frame of handle) {
        if (disposed) return
        options.onFrame(frame)
        attempt = 0
      }
    } catch (error) {
      if (disposed) return
      options.onError(error)
    }
    if (disposed) return
    handle.dispose?.()
    if (active === handle) active = undefined
    retry()
  }

  void connect()
  return () => {
    disposed = true
    if (timer !== undefined) {
      cancel(timer)
      timer = undefined
    }
    const handle = active
    active = undefined
    handle?.dispose?.()
  }
}
