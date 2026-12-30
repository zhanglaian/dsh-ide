/**
 * 后台任务报送面（底部状态条 / 任务中心）。
 *
 * 为什么要有这一层：任务 store 在工作台 bundle 里，跨 bundle 拿不到；工作台把
 * `tasks` 能力挂在 `devtoolsWorkbench` 服务上，入口在 `index.tsx` 里动态
 * `inject` 之后装进来。没装工作台时这里是 undefined —— 面板照常刷新，只是没有
 * 底部任务条。
 */

/** 一条任务的进度（与工作台的字段结构同形）。 */
export interface BackgroundTaskProgress {
  /** 0–100；不确定进度时省略。 */
  readonly percent?: number
  /** 进度里的一句话。 */
  readonly message?: string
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
  update(id: string, patch: { readonly detail?: string; readonly progress?: BackgroundTaskProgress }): void
  finish(id: string, state: 'succeeded' | 'failed' | 'cancelled', detail?: string): void
}

/** 当前生效的报送面（工作台缺席时 undefined）。 */
let current: BackgroundTaskFace | undefined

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
