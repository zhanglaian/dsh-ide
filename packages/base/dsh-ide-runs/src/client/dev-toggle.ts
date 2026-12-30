/**
 * 会话工具栏「热更新开关」的**动作层**（票 03 / spec D6）。
 *
 * 开关只有两个动作，都作用在**当前这条运行实例**上，且都不新起进程：
 *
 * - 关（`record.dev` 不存在）→ `runs/devAttach(runId)`：把编译 watcher + 重载
 *   状态机挂到已有进程上（失败原因原样带回，绝不假装开启）；
 * - 开 / 失败（`record.dev` 存在）→ `runs/devDetach(runId)`：只摘能力，进程照跑。
 *
 * ## 为什么单独一个模块
 *
 * 组件只拿到一个 `toggleDev()` 回调（见 `debug-view/use-slot-controls.ts`），
 * 三态语义和端点调用都收在这里：面板 / 工具栏不判断能力（能力在
 * `services-actions.ts` 的矩阵里），也不直接摸 `runsClient()`。
 *
 * 失败一律收成结果对象（调用方放进工具条 notice / 输出），**永不抛**。
 */
import type { RunRecord } from '../contract.js'
import { isDevCapableRun } from '../routing.js'
import { t } from './locale/index.js'
import { runsClient } from './remote.js'

/** 开关一次热更新的结果（失败带可读原因；**永不抛**）。 */
export type DevToggleOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * 开 / 关一条实例上的热更新。
 *
 * @param sessionId - 会话 id。
 * @param run - 目标实例（只要 `id` 与「有没有 dev 快照」两个事实）。
 * @returns 结果（失败带可读原因）。
 */
export async function toggleDevRun(
  sessionId: string,
  run: Pick<RunRecord, 'id' | 'dev'>,
): Promise<DevToggleOutcome> {
  const face = runsClient()
  if (face === undefined) return { ok: false, reason: t('panel.clientConnectedHost') }
  try {
    // 两层 ok：外层是 Remote 传输成功，内层才是"宿主真的挂上 / 摘掉了"。
    if (isDevCapableRun(run)) {
      const detached = await face.runs.devDetach(sessionId, run.id)
      if (!detached.ok) return { ok: false, reason: detached.error.message }
      return detached.value.ok ? { ok: true } : { ok: false, reason: detached.value.reason ?? t('live.noReason') }
    }
    const attached = await face.runs.devAttach(sessionId, run.id)
    if (!attached.ok) return { ok: false, reason: attached.error.message }
    return attached.value.ok ? { ok: true } : { ok: false, reason: attached.value.reason ?? t('live.noReason') }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}
