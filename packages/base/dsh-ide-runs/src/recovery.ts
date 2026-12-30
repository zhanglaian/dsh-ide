/**
 * 宿主重启后的**热更新会话重建判定**（票 09 收口）。
 *
 * ## 问题
 *
 * `RunRecord.dev` 是落盘的：宿主被杀时盘上会留着「热更新开着」的记录。重启后
 * 内存里的 dev loop 会话已经没了，盘上那条记录却还在。两种做法都不对：
 *
 * - 直接把 `record.dev` 当「现在开着」显示 → 骗用户（状态条点开关会失败）；
 * - 直接无视它 → 用户丢了「这条 run 曾经开着热更新」的事实，重跑时也不会恢复。
 *
 * 所以启动时对每条**带 dev 的历史记录**做一次判定：
 *
 * - **进程已经不在了** → 清掉 `record.dev`（并写回盘，记录自洽）；
 * - **进程还活着**（原 JVM 仍在跑）→ 保留 dev，并把记录**接管**成活的 run
 *   （`RunRegistry.revive`），让状态条的「开启热更新」还能对它发起 attach。
 *
 * ## 为什么只判「pid 还活着」
 *
 * 「进程存在且是 HotSpot」在 runs（语言无关的宿主层）里能拿到的证据只有 pid：
 *
 * - `record.dev` **只可能由 JVM 的 dev loop 写**（目前唯一实现 dev loop 的语言
 *   插件是 Java）——所以「有 dev 状态」本身就是「它是一条 JVM run」的证据；
 * - 拿不到 pid 的启动（raw `java @argfile`）在判定前会先做一次 **jcmd 反查**
 *   （票 13，`recovery-pid.ts`：主类 + 唯一 JDWP 端口双证据），命中就把 pid
 *   补进记录再走这里；**反查不到 / 不唯一**时才落到"没有 pid 无法确认"→ 保守
 *   **清掉**（不猜、不假装开着）；
 * - **不**用裸 TCP 连 JDWP 端口探活：JDWP 会把一次没有握手的连接当成失败的
 *   调试器，往目标 stderr 打 `Debugger failed to attach: handshake failed`
 *   （见 lang-java 的 `jdwp-attach-tool.ts` 文件头实测结论）。
 *
 * 本文件仍是**纯判定**：反查在 service 层（`withRecoveredPid`）完成，判定只看
 * 传进来的 pid；没有 pid 一律 clear（调用方没补上 = 没证据）。
 *
 * ## 为什么不自动 attach
 *
 * 判定只回答「留不留」，**不开端口**：attach 由用户点状态条的「开启热更新」触发
 * （`devAttach`），失败原因照常可读地展示出来。
 *
 * 判定与真实探针分离：{@link devRecoveryOf} 是纯函数，单测直接喂假探针
 * （`test/dev-recovery.test.mjs`）。
 */
import type { RunRecord } from './contract.js'

/**
 * 判定输入：从盘上记录里只取恢复判定需要的两项。
 *
 * 用自定义形状而不是 `Pick<RunRecord, 'dev' | 'pid'>`：`exactOptionalPropertyTypes`
 * 下 `Pick` 会把两个可选字段变成「必须存在（值可以是 undefined）」，调用方传
 * 一个没有 `dev` 的记录就过不了类型检查。
 */
export interface DevRecoveryInput {
  /** 落盘的热更新状态（不存在 = 这条记录没开过热更新）。 */
  readonly dev?: RunRecord['dev']
  /** 受管进程组的组长 pid（raw 启动拿不到时由票 13 的 jcmd 反查补上；反查失败才会缺）。 */
  readonly pid?: number | undefined
}

/**
 * 进程探针（宿主可注入；测试用假探针）。
 *
 * 只暴露一个同步判定，避免把「怎么查进程」绑死在恢复逻辑里。
 */
export interface DevRecoveryProbe {
  /** `pid` 这个进程还在吗（不存在 / pid 非法 → false）。 */
  readonly processAlive: (pid: number) => boolean
}

/** 一条记录的重建判定。 */
export type DevRecoveryDecision =
  /** 没有 dev 状态：不需要重建（调用方通常直接跳过）。 */
  | { readonly kind: 'none' }
  /** 进程仍在：保留 dev，并把记录接管成活的实例。 */
  | { readonly kind: 'keep' }
  /** 进程不在了 / 无法确认：清掉 dev 状态（原因写日志与测试断言用，界面上不显示）。 */
  | { readonly kind: 'clear'; readonly reason: string }

/**
 * 判定一条盘上记录的热更新状态还要不要保留。
 *
 * @param record - 读回来的 run 记录（至少带 `dev` / `pid`）。
 * @param probe - 进程探针。
 * @returns 判定结果。
 */
export function devRecoveryOf(
  record: DevRecoveryInput,
  probe: DevRecoveryProbe,
): DevRecoveryDecision {
  if (record.dev === undefined) return { kind: 'none' }
  const pid = record.pid
  if (pid === undefined) {
    // 拿不到 pid 的 run（raw `java @argfile` 启动，且上游 jcmd 反查也没命中）在
    // 宿主侧无法确认进程身份：保留一份「开着」的状态去骗状态条，比丢掉它更糟。
    return { kind: 'clear', reason: 'the run has no pid, so its process cannot be verified after the host restart' }
  }
  if (!probe.processAlive(pid)) {
    return { kind: 'clear', reason: `process ${String(pid)} is no longer running` }
  }
  return { kind: 'keep' }
}

/**
 * 生产探针：用 `process.kill(pid, 0)` 判断进程是否存在。
 *
 * - `ESRCH`：没有这个进程 → 不在；
 * - `EPERM`：进程存在但没有权限发信号 → 仍在（同用户之外的进程）；
 * - 其它错误（参数非法等）按「不在」处理 —— 恢复判定宁可保守。
 *
 * @param pid - 进程号。
 * @returns 进程还在时为 true。
 */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 生产用的缺省探针。 */
export const REAL_DEV_RECOVERY_PROBE: DevRecoveryProbe = Object.freeze({ processAlive })

/** 结束进程时的轮询间隔。 */
const TERMINATE_POLL_MS = 100

/**
 * 结束一个**不是本宿主 spawn 出来的**进程（宿主重启后接管的孤儿进程）。
 *
 * 普通 run 停止走的是 provider 的 `terminate()`（它知道整棵受管进程树）；接管的
 * 进程没有 `SubprocessHandle`，只能按 pid 发信号：
 *
 * - POSIX：`SIGTERM` → 宽限期内轮询 → 仍在就 `SIGKILL`；
 * - Windows：`SIGTERM` 本身就是 TerminateProcess（没有可捕获的优雅退出），随后的
 *   轮询/`SIGKILL` 只是兜底。
 *
 * @param pid - 进程号。
 * @param graceMs - 等它自己退出的宽限。
 * @returns 宽限期结束时进程确实不在了为 true。
 */
export async function terminateProcess(pid: number, graceMs: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return !processAlive(pid)
  }
  const deadline = Date.now() + Math.max(graceMs, TERMINATE_POLL_MS)
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, TERMINATE_POLL_MS))
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    return !processAlive(pid)
  }
  return !processAlive(pid)
}
