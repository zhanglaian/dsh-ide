/**
 * 后台任务报送面（底部状态条 / 任务中心）。
 *
 * ## 为什么要有这一层
 *
 * 任务 store 在工作台 bundle 里，跨 bundle 拿不到；工作台把 `tasks` 能力挂在
 * `devtoolsWorkbench` 服务上，本包在 `index.tsx` 里动态 `inject` 之后装进来。
 * 没装工作台时这里是 undefined —— 上传下载照常跑，只是没有底部任务条。
 *
 * ## 为什么任务里带**字节**而不是百分比
 *
 * 传输的进度天然是"已传 / 总共"，百分比是它的一个投影。任务中心自己会画
 * IDEA 式的 `37.75 MB / 132.52 MB`，所以这里把字节原样报上去，别在客户端
 * 先算成百分比再把信息丢掉。
 */

/** 一条传输的进度。 */
export interface ByteProgress {
  /** 已传输字节。 */
  readonly done: number
  /** 总字节；请求没给 `Content-Length` / 文件大小未知时省略。 */
  readonly total?: number
}

/** 一条任务的进度（与工作台 `WorkbenchTaskProgress` 同形；跨 bundle 只认形状）。 */
export interface BackgroundTaskProgress {
  /** 0–100；由 {@link percentOf} 从字节算出来。 */
  readonly percent?: number
  /** 进度里的一句话。 */
  readonly message?: string
  /** 字节进度。 */
  readonly bytes?: ByteProgress
}

/** 后台任务报送面（结构类型；不 import 工作台，跨 bundle 只认运行时形状）。 */
export interface BackgroundTaskFace {
  begin(input: {
    readonly id: string
    readonly sessionId: string
    readonly title: string
    readonly detail?: string
    readonly progress?: BackgroundTaskProgress
  }): void
  update(
    id: string,
    patch: { readonly detail?: string; readonly progress?: BackgroundTaskProgress },
  ): void
  finish(id: string, state: 'succeeded' | 'failed' | 'cancelled', detail?: string): void
}

/** 当前生效的报送面（工作台缺席时 undefined）。 */
let current: BackgroundTaskFace | undefined

/** 任务 id 的序号（同一毫秒内连续触发两次上传也不会撞 id）。 */
let sequence = 0

/**
 * 安装/卸载后台任务报送面。
 * @param next - 工作台的 tasks 能力；undefined = 卸载。
 */
export function installBackgroundTasks(next: BackgroundTaskFace | undefined): void {
  current = next
}

/**
 * 当前报送面。
 * @returns 报送面；没装工作台时 undefined。
 */
export function backgroundTasks(): BackgroundTaskFace | undefined {
  return current
}

/**
 * 字节进度 → 百分比。
 *
 * @param progress - 字节进度。
 * @returns 0–100 的整数；总字节未知（或非正数）时 `undefined`（界面画不定量动画）。
 */
export function percentOf(progress: ByteProgress): number | undefined {
  if (progress.total === undefined || !Number.isFinite(progress.total) || progress.total <= 0) return undefined
  const ratio = Math.min(Math.max(progress.done / progress.total, 0), 1)
  return Math.round(ratio * 100)
}

/** 一条正在跑的传输任务的句柄。 */
export interface TransferTask {
  /**
   * 报一次进度。
   * @param progress - 字节进度。
   * @param detail - 可选的一句话（例如正在传第几个文件）。
   */
  update(progress: ByteProgress, detail?: string): void
  /**
   * 收尾。**只生效一次**：先失败后成功这类竞态不会把记录改回去。
   * @param state - 终态。
   * @param detail - 可选的一句话（失败原因）。
   */
  finish(state: 'succeeded' | 'failed' | 'cancelled', detail?: string): void
}

/**
 * 开一条传输任务（上传 / 下载各算一条）。
 *
 * 没有工作台时返回 `undefined` —— 调用方一律 `task?.update(...)`，业务照跑。
 *
 * @param input - 会话 / 标题 / 初始详情与进度。
 * @returns 任务句柄；没装工作台时 `undefined`。
 */
export function beginTransferTask(input: {
  readonly sessionId: string
  readonly title: string
  readonly detail?: string
  readonly progress?: ByteProgress
}): TransferTask | undefined {
  const face = current
  if (face === undefined) return undefined
  sequence += 1
  const id = `files-transfer:${input.sessionId}:${String(sequence)}`
  const progressOf = (next: ByteProgress): BackgroundTaskProgress => {
    const percent = percentOf(next)
    return {
      bytes: next,
      ...(percent === undefined ? {} : { percent }),
    }
  }
  face.begin({
    id,
    sessionId: input.sessionId,
    title: input.title,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.progress === undefined ? {} : { progress: progressOf(input.progress) }),
  })

  let settled = false
  return {
    update(progress, detail) {
      if (settled) return
      face.update(id, {
        progress: progressOf(progress),
        ...(detail === undefined ? {} : { detail }),
      })
    },
    finish(state, detail) {
      if (settled) return
      settled = true
      face.finish(id, state, detail)
    },
  }
}
