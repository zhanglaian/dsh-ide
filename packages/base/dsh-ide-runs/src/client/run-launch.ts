/**
 * 「按运行配置启动」的**客户端动作层**（票 02；票 04 起是**唯一启动链路**）。
 *
 * 运行页行按钮、服务窗口的 运行/调试/重跑、全局快捷键、编辑器 gutter 四处都要走
 * 同一个启动契约（ADR-0006：所有入口走同一条启动链路）。差别只在"拿哪条配置"、
 * "来源是什么"和"失败怎么说出来"——所以把启动调用收在这里，别让各处各拼一遍
 * `runsClient().runs.launchRun`。
 *
 * ## 票 04/05 加的三件事
 *
 * 1. **来源**：每次启动都带 `origin`（gutter / run-config / services / ai），宿主
 *    写进 `RunRecord.origin`，服务窗口据此显示"这条是谁起的"。
 * 2. **落到该去的窗口**（票 05；二轮票 03 改成**用户动作**开窗）：成功后按
 *    `routing.ts` 的路由表打开运行 / 调试 / 构建 / 服务窗口（`run-routing.ts` 的
 *    `routeLaunchedRun`）；开窗失败只在 console 留痕（工作台晚加载时会补开），
 *    **绝不**把"进程已经起来了"变成失败。
 * 3. **结果留痕**：票 01 起结果由启动尝试（`launch-attempts.ts`）承载；票 08 删除了
 *    零生产读者的 `launch-outcome.ts`（服务窗 / 运行页都读 attempt，没有消费者）。
 *
 * ## 票 01（run-failure-and-diagnostics）：启动尝试
 *
 * 失败（含编译失败这种没有进程的情况）过去会 `openServicesPane()` 把错误塞进
 * 服务窗 —— 这是六窗拆分前的遗留债（spec §1.1）。现在：
 *
 * - **请求发出的同步时刻**写 `preparing` 尝试（`launch-attempts.ts`）并记槽位记忆；
 *   **不开窗** —— 编译失败要落构建窗、成功要落运行 / 调试窗，先开一个再跳另一个会
 *   留下空窗（IDEA 编译期间也不开 Run）；
 * - 失败且**没有实例** → 尝试置 `failed`、控制台写本地失败行（`appendLocalLineToSlot`，
 *   合成 owner），再按**最终阶段**开一次目标窗（`prepare` = 编译阶段 → 构建窗）；
 *   窗口不弹「服务」；
 * - 失败且**带 runId**（同一配置已在跑被拒）→ 不建 attempt，保持既有
 *   `revealRunShared(现有实例)` + 行错误标记；
 * - 成功 → 尝试静默移除、清掉本地启动行（真实日志由 `runs/console` 接管），
 *   再按路由表打开运行 / 调试窗。
 *
 * ⚠️ 宿主 `launchRun(scope, id, mode, origin?)` 的 `mode` 是**请求侧**模式
 * （`run` / `debug` / `dev`，见 `LaunchRequestMode`）；`dev` 只是阶段 2 双轨期的
 * legacy 热更新启动。**落盘记录**只有 `run` / `debug`，热更新由 `record.dev`
 * 是否存在表达 —— 重跑的模式判据看 `record.mode`（调试优先，见 `rerunModeOf`），
 * 「恢复热更新」由重跑流程在启动后按 `record.dev` 重新 attach。
 */
import type { DevAttachResult, LaunchRequestMode, RunOrigin, RunRecord } from '../contract.js'
import type { ToolchainIssue } from '@zhangzhian/dsh-ide-shared/toolchain'
import { isDebugRun, slotKeyOf, type ToolWindowId } from '../routing.js'
import { isLiveRun } from '../view.js'
import {
  appendLocalLineToSlot,
  attemptOwnerIdOf,
  clearConsoleSlot,
  consoleBufferOf,
} from './console/buffer.js'
import {
  attemptFailureOf,
  attemptSlotKeyOf,
  beginLaunchAttempt,
  failLaunchAttempt,
  launchAttemptOfSlot,
  succeedLaunchAttempt,
  type LaunchAttempt,
  type LaunchAttemptFailure,
} from './launch-attempts.js'
import {
  ensureLaunchConfigs,
  launchConfigsOf,
  subscribeLaunchConfigs,
} from './launch-store.js'
import { liveRunsOf } from './live-store.js'
import { attachDebug } from './debug-store.js'
import { openDebugPane } from './debug-action.js'
import { notifyUser } from './user-notify.js'
import { runsClient } from './remote.js'
import { selectedLaunchTarget } from './run-pane-store.js'
import { t } from './locale/index.js'
import { revealRunShared } from './workbench-bridge.js'
import { routeLaunchAttempt, routeLaunchedRun } from './run-routing.js'
import { failureConsoleLinesOf, failureIssueOf } from './launch-failure-text.js'
import { toolchainIssueTextOf } from './toolchain-issue-text.js'

/**
 * 启动模式（**请求侧**；与宿主 `launchRun` 的第三个参数一致）。
 *
 * 引用契约里的 {@link LaunchRequestMode}，避免和落盘记录模式 `RunMode` 混用：
 * 只有请求能说 `'dev'`，记录永远只有 `run` / `debug`。
 */
export type { LaunchRequestMode }

/** 一次启动的结果（客户端视角：只关心"成没成 + 原因"）。 */
export interface LaunchOutcomeResult {
  readonly ok: boolean
  /** 失败时的可读原因。 */
  readonly reason?: string
  /** 失败是工具链不够用时的结构化原因（票 01）；界面据此给「打开环境设置」。 */
  readonly issue?: ToolchainIssue
  /**
   * 这次启动造出来的运行实例 id（宿主返回了实例时）。
   *
   * 重跑要「按原实例有没有热更新决定是否 attach 回来」—— 目标就是**新实例**，
   * 所以启动结果必须把这枚 id 交给调用方（见 `services-rerun.ts`）。
   */
  readonly runId?: string
  /**
   * 配置开启 `autoHotReload` 时，宿主自动 attach 的结果。
   *
   * 仅在宿主实际尝试自动挂载时存在；失败不影响启动成功（进程已启动），
   * 调用方/重跑据此给出可读结果，而不是把启动判失败。
   */
  readonly hotReload?: DevAttachResult
  /**
   * 失败尝试被路由到的底部工具窗（票 01；只有「没有实例可 reveal 的失败」才有）。
   *
   * 有值 = 控制台正文已经有完整错误（编译失败是构建窗）。跨 bundle 的 gutter
   * 据此**不再**弹编辑器提示（用户要求：控制台有报错就别重复弹窗）；只有没落到
   * 控制台的失败才退回一句提示。
   */
  readonly windowId?: ToolWindowId
}

/** 缺省来源（端点本身就是"按运行配置启动"）。 */
const DEFAULT_ORIGIN: RunOrigin = Object.freeze({ source: 'run-config' })

/**
 * 启动成功后把用户带到**该去的那一个窗口**（票 05）。
 *
 * 票 04 时这里固定 reveal 服务窗口；拆出六个窗口之后，普通启动要去「运行」、
 * 调试去「调试」、Maven 去「构建」、服务成员去「服务」—— 决定权在
 * `routing.ts` 的路由表，本函数只负责调 `run-routing.ts` 的接线。
 *
 * 拆出来是为了让"路由失败不改变启动结果"这条语义只有一处实现。
 * @param run - 新实例（宿主返回的 `StartRunResult.run`）。
 * @param sessionId - 会话 id。
 */
function revealAfterLaunch(run: RunRecord | undefined, sessionId: string): void {
  if (run === undefined) {
    // 没有实例就无从跳转；留痕即可（调试时能看出宿主返回体变形了）。
    console.warn('[devtools-runs] launch succeeded without a run; cannot route it to a tool window')
    return
  }
  // 决定性副作用在 `run-routing.ts`：写槽位 + 以 `user` 触发开窗（工作台晚加载
  // 时会补开，见 `pendingUserOpens`）；bridge 里的降级不会把启动变成异常。
  routeLaunchedRun(sessionId, run)
}

/** 这个槽位现在有活着的实例吗（决定「失败也被拒」时要不要动控制台）。 */
function slotHasLiveInstance(sessionId: string, slotKey: string): boolean {
  return liveRunsOf(sessionId).some((run) => slotKeyOf(run) === slotKey && isLiveRun(run))
}

/**
 * 把「正在启动…」写进该槽位控制台（preparing 状态，spec §4.5）。
 *
 * ★ 同槽位已有活实例时**不写**：典型是「同一配置已在跑又点 ▶」，宿主会拒绝并带
 *   回现有实例（见 `launchConfiguredRun` 的重复启动分支）；此时清缓冲 / 写启动行
 *   只会污染那条实例的输出。真正的新启动才从头开始。
 *
 * ★ **重试**（同槽位已有失败尝试）先显式清掉旧尝试行（spec §4.9 重试时序）；
 *   第一次尝试不清：同槽位的历史日志保留到失败内容落下的那一刻（失败时才清
 *   尝试缓冲，避免「点了取消」式的无谓丢失）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param retry - 这是同一槽位的重试（开始前已有尝试）。
 */
function paintPreparing(sessionId: string, slotKey: string, retry: boolean): void {
  if (slotHasLiveInstance(sessionId, slotKey)) return
  if (retry) clearConsoleSlot(sessionId, slotKey)
  appendLocalLineToSlot(sessionId, slotKey, `> ${t('launch.preparing')}`)
}

/**
 * 把失败内容写进该槽位控制台（spec §4.5：阶段标题 + message + 命令 + 完整日志）。
 *
 * 有结构化 `failure` 时走 {@link failureConsoleLinesOf}（阶段 / 摘要 / 命令块 /
 * 日志尾 / 诊断可点行）；旧数据只有 `reason` 时保持 T1 的两行形态（行为不退化）。
 * 工具链缺口追加一行本地化原因（与设置页的来源同源）。
 *
 * 只在缓冲 owner 是尝试合成值 / 没有 owner 时先清空：同槽位真有一条活实例时
 * 不清它的输出（边界：失败但没有 runId 的罕见组合）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 */
function paintFailedAttempt(sessionId: string, slotKey: string): void {
  const buffer = consoleBufferOf(sessionId, slotKey)
  const ownedByAttempt =
    buffer.ownerRunId === undefined || buffer.ownerRunId === attemptOwnerIdOf(slotKey)
  if (ownedByAttempt) clearConsoleSlot(sessionId, slotKey)
  const attempt = launchAttemptOfSlot(sessionId, slotKey)
  if (attempt === undefined) return
  const failure = attempt.failure
  const lines: string[] =
    failure === undefined
      ? [`[${t('launch.failed.title')}]`, attempt.reason ?? t('live.noReason')]
      : [...failureConsoleLinesOf(failure, t)]
  const issue = failureIssueOf(attempt)
  if (issue !== undefined) lines.push(toolchainIssueTextOf(issue, t))
  appendLocalLineToSlot(sessionId, slotKey, lines.join('\n'))
}

/**
 * 写 preparing 尝试 + 记槽位记忆（**请求发出前同步执行**；不开窗）。
 *
 * ★ 开窗时机：结果出来前不弹窗。编译失败要落「构建」窗、成功要落「运行 / 调试」窗，
 *   先开一个再跳另一个会留下空窗（IDEA 编译期间也不开 Run）。preparing 只写槽位记忆
 *   与页签状态点；开窗由 `failLaunchAndRoute()` / `revealAfterLaunch()` 各自负责。
 *
 * 配置列表可能还没加载（`serviceMember` 未知）：先按 mode / origin 路由，配置到齐后
 * 由 store 订阅重算一次（spec §4.4；只影响首次极窄窗口，不阻塞启动）。
 *
 * ★ 票 08（spec §4.4）：**同槽位已有活实例时不建可见尝试**。用户对一条正在跑的
 *   配置再点 ▶ 是「重复启动」——宿主要么 `startReplacing` 先停旧实例再起新的，要么
 *   拒绝并带回现有实例（客户端 reveal）。两种情况都不需要 preparing 页签：建了它
 *   会让用户**关掉的页签**在这一帧短暂重现，而页签 / 控制台本来就该由真实实例承担。
 *   请求照发；失败带 runId 时 `discardRejectedAttempt()` 只收本次痕迹（没有痕迹可收）。
 *
 * @param sessionId - 会话 id。
 * @param configId - 运行配置 id。
 * @param mode - 请求侧启动模式。
 * @param origin - 启动入口。
 * @returns 刚写入的尝试（重复启动时为 undefined）与路由到的窗口。
 */
function beginAttemptAndRoute(
  sessionId: string,
  configId: string,
  mode: LaunchRequestMode,
  origin: RunOrigin,
): { readonly attempt?: LaunchAttempt; readonly windowId?: ToolWindowId } {
  const slotKey = attemptSlotKeyOf(configId)
  if (slotHasLiveInstance(sessionId, slotKey)) return {}
  const retry = launchAttemptOfSlot(sessionId, slotKey) !== undefined
  const attempt = beginLaunchAttempt({ sessionId, configId, mode, origin })
  paintPreparing(sessionId, attempt.slotKey, retry)
  /*
   * ★ preparing 不开窗：结果还没出来，先开「运行」窗、编译失败后再跳「构建」窗会
   *   留下一个空运行窗（IDEA 在编译期间也不开 Run）。这里只写槽位记忆与页签状态点；
   *   成功由 `revealAfterLaunch()` 开窗，失败由 `failLaunchAndRoute()` 按最终阶段开窗。
   */
  const windowId = routeLaunchAttempt(sessionId, attempt, { open: false })
  if (launchConfigsOf(sessionId).some((config) => config.id === attempt.configId)) {
    return { attempt, windowId }
  }
  /*
   * 配置到齐后再算一次窗口归属：服务成员启动失败要落**服务窗**，但「是不是成员」
   * 只有配置加载后才知道。订阅只保留到第一次非空配置帧；尝试已经被下一次启动替换
   * 或移除了就不再重算（`startedAt` 是尝试身份的一部分）。
   *
   * 已经失败的尝试要补开一次窗（归属可能从运行 / 构建改到服务）；preparing 仍然
   * 不开窗。
   */
  ensureLaunchConfigs(sessionId)
  const unsubscribe = subscribeLaunchConfigs(sessionId, () => {
    if (launchConfigsOf(sessionId).length === 0) return
    unsubscribe()
    const current = launchAttemptOfSlot(sessionId, attempt.slotKey)
    if (current === undefined || current.startedAt !== attempt.startedAt) return
    routeLaunchAttempt(sessionId, current, { open: current.state === 'failed' })
  })
  return { attempt, windowId }
}

/**
 * 失败收尾：写 failed 尝试 + 失败控制台正文 + 按**最终阶段**打开目标窗口。
 *
 * 编译失败（`phase === 'prepare'`）经 `windowOfLaunchAttempt()` 落到构建窗；其它
 * 失败仍回发起窗口。返回窗口 id 给启动结果（gutter 据此判断控制台是否已经有错误）。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 * @param failure - failed 尝试的附加信息。
 * @returns 窗口 id（尝试已被下一次启动顶掉时 undefined）。
 */
function failLaunchAndRoute(
  sessionId: string,
  slotKey: string,
  failure: LaunchAttemptFailure,
): ToolWindowId | undefined {
  failLaunchAttempt(sessionId, slotKey, failure)
  paintFailedAttempt(sessionId, slotKey)
  const attempt = launchAttemptOfSlot(sessionId, slotKey)
  return attempt === undefined ? undefined : routeLaunchAttempt(sessionId, attempt)
}

/**
 * 收掉 preparing 尝试并清掉可能写下的「正在启动…」本地行（成功路径，spec §4.4）。
 *
 * ★ 票 08（spec §4.9）：只清**本次尝试写入的**本地行。真实实例的首帧 / `initialLog`
 *   可能先于启动响应到达（宿主先推 `runs/console` 再回响应），此刻缓冲 owner 已是
 *   真实 run id；无条件 `clearConsoleSlot()` 会永久抹掉日志 —— 游标去重让重放不会
 *   把它们倒回来。owner 判定与 `discardRejectedAttempt()` 同一口径。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 */
function settleSucceededAttempt(sessionId: string, slotKey: string): void {
  succeedLaunchAttempt(sessionId, slotKey)
  // 真实日志随后由 `runs/console` 接管；只清尝试合成 owner 下的本地行。
  const buffer = consoleBufferOf(sessionId, slotKey)
  if (buffer.ownerRunId === undefined || buffer.ownerRunId === attemptOwnerIdOf(slotKey)) {
    clearConsoleSlot(sessionId, slotKey)
  }
}

/**
 * 失败且**带 runId**（重复启动被拒）时收回尝试痕迹。
 *
 * 只清「确实是本次启动写下的」启动行（owner 是合成 id / 还没有 owner）：同槽位
 * 现有实例的日志缓冲不能被误清。
 *
 * @param sessionId - 会话 id。
 * @param slotKey - 槽位键。
 */
function discardRejectedAttempt(sessionId: string, slotKey: string): void {
  succeedLaunchAttempt(sessionId, slotKey)
  const buffer = consoleBufferOf(sessionId, slotKey)
  if (buffer.ownerRunId === undefined || buffer.ownerRunId === attemptOwnerIdOf(slotKey)) {
    clearConsoleSlot(sessionId, slotKey)
  }
}

/**
 * 按配置启动一次。
 *
 * @param sessionId - 会话（远程调用拿它换工作区作用域）。
 * @param configId - 运行配置 id。
 * @param mode - 请求侧启动模式（`run` / `debug` / `dev`）。
 * @param origin - 启动入口（缺省 `run-config`）。
 * @returns 结果；客户端没连上宿主 / 网关拒绝 / 宿主拒绝都转成 `ok: false`。
 */
export async function launchConfiguredRun(
  sessionId: string,
  configId: string,
  mode: LaunchRequestMode,
  origin?: RunOrigin,
): Promise<LaunchOutcomeResult> {
  const resolvedOrigin: RunOrigin = origin ?? DEFAULT_ORIGIN
  const slotKey = attemptSlotKeyOf(configId)
  /*
   * ★ 票 01：请求发出前**同步**写 preparing 尝试（槽位记忆 / 页签状态点立即生效），
   *   但不在这一刻开窗 —— 结果出来前开窗会先弹运行窗、再跳构建窗（编译失败）。
   *   成功 / 失败各自按最终阶段开一次窗。
   */
  beginAttemptAndRoute(sessionId, configId, mode, resolvedOrigin)
  const client = runsClient()
  if (client === undefined) {
    const reason = t('panel.clientConnectedHost')
    const windowId = failLaunchAndRoute(sessionId, slotKey, { reason })
    return { ok: false, reason, ...(windowId === undefined ? {} : { windowId }) }
  }
  try {
    const result = await client.runs.launchRun(sessionId, configId, mode, resolvedOrigin)
    if (!result.ok) {
      // 验收脚本把 console.error 收进 errors：网关拒绝要留痕，别只弹一句。
      console.error('[devtools-runs] launchRun rejected by the gateway:', result.error.message)
      const windowId = failLaunchAndRoute(sessionId, slotKey, { reason: result.error.message })
      return {
        ok: false,
        reason: result.error.message,
        ...(windowId === undefined ? {} : { windowId }),
      }
    }
    if (!result.value.ok) {
      const reason = result.value.reason ?? t('live.noReason')
      console.error('[devtools-runs] launchRun refused:', reason)
      /*
       * 失败也可能带着一条实例：典型是"同一配置已经在跑"被 `RunRegistry.refuse`
       * 拒掉，拒绝里给出那条占用中的实例。把用户带到它（并在控制台标错误）比
       * 只弹一句原因有用得多。
       *
       * ★ 票 01（spec §4.4）：这条路径**不建 attempt** —— attempt 只承载「根本
       *   没有实例」的失败；这里保持 reveal 现有实例 + 该行错误标记的既有行为。
       */
      const existingRunId = result.value.run?.id
      const issue = result.value.issue
      let windowId: ToolWindowId | undefined
      if (existingRunId !== undefined) discardRejectedAttempt(sessionId, slotKey)
      else {
        /*
         * ★ 票 02：宿主返回结构化 `failure`（阶段 / 稳定码 / 命令 / 诊断 / 日志尾）；
         *   旧宿主没有该字段时由 `attemptFailureOf` 归一（不出现空 phase）。
         */
        windowId = failLaunchAndRoute(sessionId, slotKey, {
          reason,
          ...(issue === undefined ? {} : { issue }),
          failure: attemptFailureOf(result.value),
        })
      }
      if (existingRunId !== undefined) revealRunShared(existingRunId, sessionId)
      return {
        ok: false,
        reason,
        ...(issue === undefined ? {} : { issue }),
        ...(windowId === undefined ? {} : { windowId }),
      }
    }
    const runId = result.value.run?.id
    settleSucceededAttempt(sessionId, slotKey)
    revealAfterLaunch(result.value.run, sessionId)
    // 调试启动：宿主已经自动 attach（`suspend=y` 必须尽早连上），客户端这条
    // `debugEvents` 流要自己开，否则没有线程/栈帧/断点状态（工具栏全是禁用态）。
    if (mode === 'debug') connectDebuggerAfterLaunch(sessionId)
    const hotReload = result.value.hotReload
    if (hotReload !== undefined && !hotReload.ok) {
      notifyUser(`Hot reload was not attached automatically: ${hotReload.reason ?? 'unknown reason'}`)
    }
    // 重跑要在这次启动之后对**新实例**恢复热更新，所以把实例 id 带回去。
    return {
      ok: true,
      ...(runId === undefined ? {} : { runId }),
      ...(hotReload === undefined ? {} : { hotReload }),
    }
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    const windowId = failLaunchAndRoute(sessionId, slotKey, { reason })
    return { ok: false, reason, ...(windowId === undefined ? {} : { windowId }) }
  }
}

/**
 * 调试启动之后的**客户端连接**（B7-10）。
 *
 * 宿主在 spawn 调试启动时会自动 attach —— `suspend=y` 的 JVM 必须由宿主尽早
 * 连上，否则进程永远不会跑。但**客户端**的线程 / 栈帧 / 断点状态来自
 * `debugEvents` 流，这条流只有 `attachDebug()` 才会开：少了这一步，界面停在
 * `detached`，继续 / 步进 / 暂停全部是禁用态（"点了调试，进程停住了，按钮都没用"）。
 *
 * 不阻塞启动结果：进程已经在跑，连接失败只提示，不该把一次成功的启动判成失败；
 * 调试窗里的「附加」按钮仍可重试。
 *
 * @param sessionId - 会话 id。
 */
function connectDebuggerAfterLaunch(sessionId: string): void {
  openDebugPane(sessionId)
  void attachDebug(sessionId).catch((cause: unknown) => {
    const reason = cause instanceof Error ? cause.message : String(cause)
    console.error('[devtools-runs] debug attach failed:', reason)
    notifyUser(reason)
  })
}

/**
 * 启动「运行」页当前选中的配置（全局快捷键用）。
 *
 * 没有选中配置时**不静默**：返回 `ok: false` + 可读原因（调用方负责弹提示）。
 * @param mode - 请求侧启动模式。
 * @returns 结果。
 */
export async function launchSelectedConfiguration(mode: LaunchRequestMode): Promise<LaunchOutcomeResult> {
  const target = selectedLaunchTarget()
  if (target === undefined) return { ok: false, reason: t('shortcut.noSelection') }
  // 快捷键是"运行页选中的配置"的快捷方式，来源仍然是运行配置。
  return launchConfiguredRun(target.sessionId, target.configId, mode, { source: 'run-config' })
}

/**
 * 一条实例「重跑」时该用哪个**请求侧**模式（票 05；票 09 收口修正）。
 *
 * ## 判据（优先级从高到低）
 *
 * 1. **调试实例优先**：`record.mode === 'debug'` → 请求侧 `'debug'`。调试启动
 *    走的是 JDWP `suspend=y` + 宿主自动附加；一旦退化成普通 `run`，新进程不再
 *    挂起、调试器也接不回去，等于把用户的调试会话悄悄弄丢。
 * 2. 其余一律 `'run'`：热更新**不是启动模式**（D5），而是 run 上的运行态能力。
 *    重跑时「要不要恢复热更新」由 `services-rerun.ts` 按 `record.dev` 是否存在
 *    在**启动之后**重新 attach —— 而不是靠请求侧 `'dev'` 再走一次 legacy
 *    devStart（那会新起一个 legacy 会话，和 attach 语义打架）。
 *
 * ★ 为什么不能按 `record.dev` 返回 `'dev'`：调试实例也带 `record.dev`，用 dev
 *   判断会把调试重跑降级成热更新（票 05 遗留的 bug）；反过来热更新实例用
 *   `'dev'` 重跑也不是「恢复能力」，而是又开了一条 legacy 启动路径。
 * @param run - 当前实例（可以是记录片段）。
 * @returns 请求侧启动模式。
 */
export function rerunModeOf(run: { readonly mode?: unknown; readonly dev?: unknown } | undefined): LaunchRequestMode {
  if (isDebugRun(run)) return 'debug'
  return 'run'
}
