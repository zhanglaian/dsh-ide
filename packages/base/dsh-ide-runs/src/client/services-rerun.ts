/**
 * 「服务」面板的**重跑语义**（票 05：Maven 统一重跑；票 09 收口：attach 会话）。
 *
 * ## 为什么单独一个模块
 *
 * 重跑在票 02 里是面板里的十几行内联逻辑：先停（dev 会话连监听一起收）→ 再按
 * 配置启动。票 05 要给构建工具来源（Maven / Gradle）的实例加第三种路径（调各自的
 * 工具动作精确重跑），
 * 如果继续内联在 `services-pane.tsx`，这段"先停再起"的分支会变成三个 if 嵌在一起、
 * 且**没法单测**（面板是 React 组件）。
 *
 * 所以把「重跑一次」收成两个纯/半纯函数：
 *
 * 1. {@link rerunPlanOf}：只决定"该怎么重跑"（按配置 / 按 Maven 动作 / 不能重跑），
 *    纯函数，测试直接断言矩阵；
 * 2. {@link rerunService}：执行计划（停 → 启动 → 恢复热更新），依赖注入通过模块
 *    顶部的 `runsClient()` / 工作台桥取用，测试用假的 Remote 面 + 假工作台。
 *
 * ## 票 09 收口：热更新是运行态能力，不是启动模式
 *
 * 旧实现把「热更新实例」当成一种启动模式：停止走 `devStop`（只认 legacy 会话，
 * attach 上去的会话停不掉），重跑按请求侧 `'dev'` 再启动一次。现在统一成：
 *
 * - **停止**（{@link stopRunWithDev}）：有 `record.dev` 的实例先 `devDetach`
 *   （只摘 watcher，不杀进程）再 `runs.stop`（杀进程）。普通实例直接 `runs.stop`。
 * - **重跑**：先按 `rerunModeOf` 定请求侧模式（调试优先，否则 `run`）→ 停旧实例
 *   → 启动新实例 → 旧实例本来有 dev 状态就对新实例 `devAttach`，把热更新恢复回来。
 *
 * ## 三条计划的判据（与 `services-actions.ts` 的按钮可用性**同一套**）
 *
 * - 有运行配置 → `launch`：停掉旧实例，按配置以原模式（普通 / 调试）再启动，
 *   `restoreDev` 决定启动后要不要重新 attach 热更新；
 * - 构建工具来源（`origin.source === 'maven' | 'gradle'`）且没有配置 → `maven` /
 *   `gradle`：先停，再调用对应工具动作（`maven.execute` / `gradle.execute`）。
 *   动作会从共享上下文的 `runId` 找到**同一次执行**（module / goals 或 project /
 *   tasks）精确重跑 —— 这里不传任何"当前选择"，避免静默跑一个不同的配置；
 * - 其余（终端命令、AI 起的非配置实例、旧记录）→ `none` + 可读原因：**禁用**，
 *   不做"看起来在重跑其实启动了别的东西"的事。
 */
import type { RunRecord } from '../contract.js'
import type { LaunchConfig } from '../launch/contract.js'
import { isBuildToolOrigin, isDebugRun, isDevCapableRun } from '../routing.js'
import { isLiveRun } from '../view.js'
import { t } from './locale/index.js'
import { runsClient } from './remote.js'
import { launchConfiguredRun, rerunModeOf, type LaunchRequestMode } from './run-launch.js'
import { clearDebugSession, refreshDebugState } from './debug-store.js'
import { invokeExecuteAction, type RevealOutcome } from './workbench-bridge.js'

/** 重跑计划（判别联合，`kind` 决定执行分支）。 */
export type RerunPlan =
  /** 按运行配置重新启动（普通 / 调试；热更新按需恢复）。 */
  | {
      readonly kind: 'launch'
      /** 要启动的配置。 */
      readonly configId: string
      /** **请求侧**启动模式（普通 run / 调试）。热更新不是模式，见 `restoreDev`。 */
      readonly mode: LaunchRequestMode
      /**
       * 启动成功后要不要对新实例 `devAttach` 恢复热更新。
       *
       * 判据是旧实例的 `record.dev` **存不存在**；调试启动本身就走 dev loop
       * （自带 dev 会话），所以调试实例恒为 false —— 再 attach 一次会被拒绝。
       */
      readonly restoreDev: boolean
    }
  /** 调 Maven「执行」工具动作，精确重跑这条实例原来的执行。 */
  | { readonly kind: 'maven'; readonly runId: string }
  /** 调 Gradle「执行」工具动作，精确重跑这条实例原来的 project + tasks。 */
  | { readonly kind: 'gradle'; readonly runId: string }
  /** 不能重跑：`reason` 是给用户看的可读原因（按钮禁用时显示）。 */
  | { readonly kind: 'none'; readonly reason: string }

/** 停止一条 run 的结果（失败带可读原因；**永不抛**）。 */
export type StopRunOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/**
 * 停止一条 run：有热更新状态的**先 detach 再 stop**（票 09 收口）。
 *
 * 为什么不能像旧实现那样对 dev 实例调 `devStop`：`devStop` 只认 legacy
 * devStart 会话（工作区级单例），对 attach 到普通 run 上的会话只会回一句
 * "No dev session is running"，进程照跑、watcher 照挂 —— 用户的「停止」没有任何
 * 效果。正确路径是两步：
 *
 * 1. `devDetach(runId)`：只摘 watcher / 编译监听，**不杀进程**；
 * 2. `runs.stop(runId)`：停进程（普通 run 同一条路径）。
 *
 * detach 失败**不阻断** stop：用户点的是「停止」，进程必须停下来；detach 的
 * 失败原因只留痕（console），不把它变成"点了没反应"。
 *
 * 调试实例在停止请求发出时**立刻**清掉本地暂停态（`clearDebugSession`），不等待
 * 被调试进程退出后再由 `exited` 事件收尾；停止失败则重新向宿主对齐调试状态。
 *
 * @param sessionId - 会话 id。
 * @param run - 要停的实例（`id` / `dev` 判据，以及是否为调试实例的 `mode`）。
 * @returns 结果（失败带可读原因）。
 */
export async function stopRunWithDev(
  sessionId: string,
  run: Pick<RunRecord, 'id' | 'dev' | 'mode'>,
): Promise<StopRunOutcome> {
  const face = runsClient()
  if (face === undefined) return { ok: false, reason: t('panel.clientConnectedHost') }
  const debugRun = isDebugRun(run)
  // 先收掉编辑器暂停行与线程 / 变量视图；断点和静音状态保留。
  if (debugRun) clearDebugSession(sessionId)
  /** 停止失败：把刚乐观清掉的调试态重新对齐回宿主。 */
  const restoreDebug = async (): Promise<void> => {
    if (!debugRun) return
    await refreshDebugState(sessionId).catch(() => undefined)
  }
  try {
    if (isDevCapableRun(run)) {
      const detached = await face.runs.devDetach(sessionId, run.id)
      if (!detached.ok) {
        // 传输层拒绝（旧宿主没有 devDetach / 网关签名不匹配）：仍然去停进程。
        console.warn('[devtools-runs] stop: devDetach rejected by the gateway:', detached.error.message)
      } else if (!detached.value.ok) {
        console.warn('[devtools-runs] stop: devDetach failed:', detached.value.reason ?? '?')
      }
    }
    const stopped = await face.runs.stop(sessionId, run.id)
    if (!stopped.ok) {
      await restoreDebug()
      return { ok: false, reason: `${stopped.error.code}: ${stopped.error.message}` }
    }
    if (!stopped.value.ok) {
      await restoreDebug()
      return { ok: false, reason: stopped.value.reason ?? t('live.noReason') }
    }
    return { ok: true }
  } catch (cause) {
    await restoreDebug()
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}

/**
 * 决定一条实例该怎么重跑。
 *
 * @param input - 实例、它对应的配置（可能没有）、Maven 动作是否可用。
 * @returns 重跑计划。
 */
export function rerunPlanOf(input: {
  readonly run: RunRecord
  /** 实例对应的运行配置（可能没有：Maven / Gradle 执行 / 终端命令）。 */
  readonly config?: LaunchConfig | undefined
  /** Maven「执行」工具动作是否可用。 */
  readonly mavenActionAvailable?: boolean | undefined
  /** Gradle「执行」工具动作是否可用。 */
  readonly gradleActionAvailable?: boolean | undefined
}): RerunPlan {
  const { run, config } = input
  if (config !== undefined) {
    const mode = rerunModeOf(run)
    return {
      kind: 'launch',
      configId: config.id,
      mode,
      /*
       * 调试启动自己就带 dev 会话；配置开启 `autoHotReload` 时宿主会在启动成功后
       * 自动 attach（结果随 launchRun 返回），客户端不能再挂第二次。只有
       * 「普通启动 + 旧实例有 dev + 配置没有持久化自动热更新」才由客户端恢复。
       */
      restoreDev: !isDebugRun(run) && isDevCapableRun(run) && config.autoHotReload !== true,
    }
  }
  if (run.configId === undefined) {
    const source = isBuildToolOrigin(run.origin) ? run.origin.source : undefined
    if (source !== undefined) {
      const available = source === 'maven' ? input.mavenActionAvailable === true : input.gradleActionAvailable === true
      if (!available) {
        return {
          kind: 'none',
          reason:
            source === 'maven'
              ? t('svc.act.mavenRerunUnavailable')
              : t('svc.act.gradleRerunUnavailable'),
        }
      }
      return { kind: source, runId: run.id }
    }
  }
  const stopOnly =
    run.configId !== undefined
      ? t('svc.act.noConfig')
      : run.kind === 'maven'
        ? t('svc.act.mavenStopOnly')
        : run.kind === 'gradle'
          ? t('svc.act.gradleStopOnly')
          : t('svc.act.noConfig')
  return { kind: 'none', reason: stopOnly }
}

/**
 * 启动后按计划恢复热更新（`restoreDev`）。
 *
 * 新实例是**同一个 dev loop** 启动的（`startPlainJava` 会留启动身份），所以
 * `devAttach` 的计划一致性校验能通过 —— 这是宿主重启后重跑也能恢复热更新的原因。
 *
 * @param sessionId - 会话 id。
 * @param runId - 刚启动的新实例 id。
 * @returns 结果（失败带可读原因）。
 */
async function restoreDevAfterLaunch(sessionId: string, runId: string | undefined): Promise<StopRunOutcome> {
  if (runId === undefined) {
    return { ok: false, reason: t('svc.act.reattachFailed', { p1: 'the host did not return the new run id' }) }
  }
  const face = runsClient()
  if (face === undefined) return { ok: false, reason: t('panel.clientConnectedHost') }
  const attached = await face.runs.devAttach(sessionId, runId)
  if (!attached.ok) {
    return { ok: false, reason: t('svc.act.reattachFailed', { p1: attached.error.message }) }
  }
  if (!attached.value.ok) {
    return { ok: false, reason: t('svc.act.reattachFailed', { p1: attached.value.reason ?? '?' }) }
  }
  return { ok: true }
}

/**
 * 执行一次重跑（先停旧实例，再按计划启动 / 恢复热更新）。
 *
 * 失败一律收成结果对象（调用方显示 notice）；**不抛**。
 *
 * @param sessionId - 会话 id。
 * @param input - 实例、配置、工具动作可用性（见 {@link rerunPlanOf}）。
 * @returns 结果（成功/失败 + 可读原因）。
 */
export async function rerunService(
  sessionId: string,
  input: {
    readonly run: RunRecord
    /** 实例对应的运行配置（可能没有：Maven / Gradle 执行 / 终端命令）。 */
    readonly config?: LaunchConfig | undefined
    /** Maven「执行」工具动作是否可用。 */
    readonly mavenActionAvailable?: boolean | undefined
    /** Gradle「执行」工具动作是否可用。 */
    readonly gradleActionAvailable?: boolean | undefined
  },
): Promise<RevealOutcome> {
  const plan = rerunPlanOf(input)
  if (plan.kind === 'none') return { ok: false, reason: plan.reason }

  try {
    // 活着就先停：attach 会话要连文件监听一起收（detach + stop），否则重跑会起
    // 两个 watcher 抢同一批源码。只有这一步需要 Remote 面；Maven / Gradle 重跑
    // 本身由工具动作负责（宿主侧起 run）。
    if (isLiveRun(input.run)) {
      const stopped = await stopRunWithDev(sessionId, input.run)
      if (!stopped.ok) return { ok: false, reason: stopped.reason }
    }

    if (plan.kind === 'maven' || plan.kind === 'gradle') {
      // 精确重跑由对应工具动作负责（它按上下文 runId 读执行记录 / run 记录）。
      return await invokeExecuteAction(sessionId, plan.kind, plan.runId)
    }

    const outcome = await launchConfiguredRun(sessionId, plan.configId, plan.mode, { source: 'services' })
    if (!outcome.ok) {
      return { ok: false, ...(outcome.reason === undefined ? {} : { reason: outcome.reason }) }
    }
    /*
     * 配置的 `autoHotReload` 由宿主在启动成功后自动 attach；结果已经返回。
     * 这里直接采用宿主结果，绝不再调一次 devAttach（第二次会因 already attached
     * 被拒，把“重跑成功”误报成失败）。
     */
    if (outcome.hotReload !== undefined) {
      if (!outcome.hotReload.ok) {
        return {
          ok: false,
          reason: t('svc.act.reattachFailed', { p1: outcome.hotReload.reason ?? '?' }),
        }
      }
      return { ok: true }
    }
    if (plan.restoreDev) {
      const restored = await restoreDevAfterLaunch(sessionId, outcome.runId)
      if (!restored.ok) return { ok: false, reason: restored.reason }
    }
    return { ok: true }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}
