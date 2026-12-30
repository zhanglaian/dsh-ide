/**
 * 槽位工具条的**动作层**（票 06 从 `services-pane.tsx` 抽出；票 03 加热更新开关）。
 *
 * 运行 / 调试 / 重跑 / 停止 + 热更新（仅实例启动后显示）在服务窗和运行 / 调试 / 构建三个窗口里
 * 是同一套：可用性走 `servicesActionsOf()`（票 02 / 03 的纯函数矩阵），启动走唯一
 * 链路 `launchConfiguredRun()`，热更新开关走 `toggleDevRun()`（attach / detach，
 * 不新起进程），重跑走 `rerunService()`（先停再起 / Maven 工具动作）。
 *
 * 抽成 hook 而不是在每处内联，是因为五个消费者各抄一遍必然漂移：
 * 「重跑先停」漏一处就会起两个进程抢端口。
 *
 * 失败一律显示在调用方的 notice 里（`notice` 返回值），不抛。
 *
 * 票 03：每次 live 帧变化调 `syncDevFeedback()`，把「这次保存热替换了什么 /
 * 为什么被拒」写进该实例的控制台（spec D8 的唯一出口）。
 */
import { useEffect, useState } from 'react'
import type { RunOrigin, RunRecord } from '../../contract.js'
import type { LaunchConfig } from '../../launch/contract.js'
import { slotKeyOf } from '../../routing.js'
import { syncDevFeedback } from '../dev-feedback.js'
import { toggleDevRun } from '../dev-toggle.js'
import { useLaunchConfigs } from '../launch-store.js'
import { t } from '../locale/index.js'
import { clearLaunchAttempt } from '../launch-attempts.js'
import { launchConfiguredRun } from '../run-launch.js'
import { servicesActionsOf, type ServicesActions } from '../services-actions.js'
import { rerunService, stopRunWithDev } from '../services-rerun.js'
import {
  useGradleExecuteActionAvailable,
  useMavenExecuteActionAvailable,
} from '../workbench-bridge.js'

/** 一个槽位工具条的动作与状态。 */
export interface SlotControls {
  /** 有 Remote 调用在飞（按钮禁用）。 */
  readonly busy: boolean
  /** 上一条可读结果（失败原因 / 无）；由调用方决定显示在哪。 */
  readonly notice?: string | undefined
  /** 五个启动/停止动作的可用性矩阵。 */
  readonly actions: ServicesActions
  /** 按配置以普通模式启动。 */
  readonly run: () => void
  /** 按配置以调试模式启动。 */
  readonly debug: () => void
  /** 开 / 关当前实例的热更新（不新起进程）。 */
  readonly toggleDev: () => void
  /** 重跑（先停再起；Maven 来源走工具动作）。 */
  readonly rerun: () => void
  /** 停止当前实例（dev 会话连文件监听一起收）。 */
  readonly stop: () => void
}

/** 缺省来源：窗口工具条是"按运行配置启动"，来源仍是运行配置。 */
const DEFAULT_ORIGIN: RunOrigin = Object.freeze({ source: 'run-config' })

/** 工具条动作的附加输入。 */
export interface SlotControlsOptions {
  /**
   * 没有实例、但这条配置刚刚启动失败（失败尝试还在）。
   *
   * 让 ▶ / 调试按配置能力保持可用 —— 点它就是**重试**。失败原因已经在控制台里，
   * 工具条不再另造「重试」按钮（用户要求：错误只进控制台、不加新按钮）。
   */
  readonly pendingLaunch?: boolean | undefined
}

/**
 * 一个槽位的工具条动作。
 *
 * @param sessionId - 会话 id。
 * @param current - 槽位当前实例（没有 = 只有禁用按钮）。
 * @param config - 它的运行配置（Maven / AI 槽位没有）。
 * @param origin - 启动来源（服务窗传 `services`，其它窗口用缺省）。
 * @param options - 附加输入（见 {@link SlotControlsOptions}）。
 * @returns 动作与状态。
 */
export function useSlotControls(
  sessionId: string,
  current: RunRecord | undefined,
  config: LaunchConfig | undefined,
  origin: RunOrigin = DEFAULT_ORIGIN,
  options: SlotControlsOptions = {},
): SlotControls {
  const launch = useLaunchConfigs(sessionId)
  const mavenActionAvailable = useMavenExecuteActionAvailable()
  const gradleActionAvailable = useGradleExecuteActionAvailable()
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const actions = servicesActionsOf({
    run: current,
    config,
    loading: launch.state.loading,
    mavenActionAvailable,
    gradleActionAvailable,
    pendingLaunch: options.pendingLaunch === true,
  })

  /*
   * 票 03 / spec D8：热更新结果只有**该实例的输出**一个出口。
   *
   * 数据来自 `runs/live` 的同一份 `dev` 快照（不新开状态通道）；每帧变化调一次
   * `syncDevFeedback()`，由它按 lastReload 身份 / warning code 去重。多个窗口同时
   * 看同一个槽位时，模块级游标保证同一转换只写一行。
   */
  useEffect(() => {
    syncDevFeedback(sessionId, current)
  }, [sessionId, current])

  /** 按配置启动一次（运行 / 调试 / 热更新）。 */
  const start = (mode: 'run' | 'debug' | 'dev'): void => {
    if (config === undefined) return
    setBusy(true)
    void (async () => {
      try {
        const outcome = await launchConfiguredRun(sessionId, config.id, mode, origin)
        /*
         * 失败已经写进目标窗口的控制台正文（`windowId` 有值）时不再叠一条工具栏
         * notice —— 用户要求「控制台有报错就别再弹提示」。只有没落控制台的失败
         * （典型：同配置已在跑被拒、reveal 现有实例）才留一句。
         */
        setNotice(outcome.ok || outcome.windowId !== undefined ? undefined : (outcome.reason ?? t('live.noReason')))
      } finally {
        setBusy(false)
      }
    })()
  }

  /**
   * 停止当前实例。
   *
   * 票 09 收口：**不再调 `devStop`**（它只认 legacy devStart 会话，attach 会话
   * 停不掉）。有 `record.dev` 的实例先 `devDetach` 收监听、再 `runs.stop` 杀进程；
   * 普通实例直接 `runs.stop`。共用 `services-rerun.ts` 的 {@link stopRunWithDev}
   * —— 重跑前的「先停」和这里必须是同一段逻辑。
   */
  const stop = (): void => {
    if (current === undefined) return
    setBusy(true)
    void (async () => {
      try {
        const result = await stopRunWithDev(sessionId, current)
        // 票 01（spec §4.4 清理规则）：停止该槽位 = 这次启动尝试彻底结束，失败页签不
        // 该在停掉实例后还挂着（下一次启动会写新的 preparing）。
        if (result.ok) clearLaunchAttempt(sessionId, slotKeyOf(current))
        setNotice(result.ok ? undefined : result.reason)
      } catch (cause) {
        setNotice(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setBusy(false)
      }
    })()
  }

  /** 重跑（先停再起：运行配置按原模式重启；Maven / Gradle 来源调各自工具动作精确重跑）。 */
  const rerun = (): void => {
    if (current === undefined) return
    setBusy(true)
    void (async () => {
      try {
        const outcome = await rerunService(sessionId, {
          run: current,
          ...(config === undefined ? {} : { config }),
          mavenActionAvailable,
          gradleActionAvailable,
        })
        setNotice(outcome.ok ? undefined : (outcome.reason ?? t('live.noReason')))
      } finally {
        setBusy(false)
      }
    })()
  }

  /** 开 / 关当前实例的热更新（关态 attach、开/失败态 detach，都不新起进程）。 */
  const toggleDev = (): void => {
    if (current === undefined) return
    setBusy(true)
    void (async () => {
      try {
        const result = await toggleDevRun(sessionId, current)
        setNotice(result.ok ? undefined : result.reason)
      } finally {
        setBusy(false)
      }
    })()
  }

  return {
    busy,
    ...(notice === undefined ? {} : { notice }),
    actions,
    run: () => start('run'),
    debug: () => start('debug'),
    toggleDev,
    rerun,
    stop,
  }
}
