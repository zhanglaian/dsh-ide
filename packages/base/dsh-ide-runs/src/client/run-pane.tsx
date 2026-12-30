/**
 * 「运行」页 —— 开发面板里的一页（票 05 / D-B2-3；票 04 接共享上下文）。
 *
 * ## 它是什么
 *
 * ```
 * ┌ 运行条：当前配置 + 工具链 + 运行/调试（票 04） ┐
 * ├──────────────────────────────────────────────┤
 * │ 运行配置列表（含每条配置下的实例状态）          │
 * ├──────────────────────────────────────────────┤
 * │ 控制台（选中实例就只看它，没选就是全部）         │
 * └──────────────────────────────────────────────┘
 * ```
 *
 * ## 票 04：选中态从哪来
 *
 * 不再自带一套选中态：运行页与服务窗口都读写工作台的**会话级开发上下文**
 * （`workbench-bridge.ts`）。工作台没装时自动退回模块级 `run-pane-store`，
 * 所以"没装工作台"仍然是一个可用（只是不共享）的运行页。
 *
 * 反过来，上下文里的 `runId` 被别的入口改了（例如 Maven 工具窗启动后
 * `reveal`、服务窗口点了某行）时：这里会把对应实例所属**配置**写回上下文，
 * 于是配置列表高亮跟着走 —— 两个视图始终指向同一个"当前应用"。
 *
 * ## 状态保留
 *
 * - 面板壳 keep-alive：切图标时整页只隐藏不卸载 → 控制台的滚动位置（DOM）与
 *   配置列表的展开/加载状态都还在；
 * - 选中态在开发上下文（或退化的模块级 store）里：即使页签正文被平台卸载再
 *   回来也还在。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { RunConfigsPane } from './run-configs-pane.js'
import { useLaunchConfigs } from './launch-store.js'
import { fallbackSelection } from './run-pane-store.js'
import { useLiveRuns } from './live-store.js'
import { launchConfiguredRun, type LaunchRequestMode } from './run-launch.js'
import { RunBar } from './run-bar.js'
import {
  selectRunConfigShared,
  selectRunShared,
  useSharedDevContext,
} from './workbench-bridge.js'
import type { SessionPromptServices } from './session-prompt.js'

/** 「运行」页的 props（槽框架注入 `sessionId`）。 */
export interface RunPaneProps {
  readonly sessionId: string
  /** 「AI 帮我配」要用的会话服务读取函数（透传给运行配置列表）。 */
  readonly sessionPrompt?: SessionPromptServices
}

/**
 * 运行页。
 *
 * @param props - 见 {@link RunPaneProps}。
 * @returns 运行条 + 配置列表 + 控制台。
 */
export function RunPane({ sessionId, sessionPrompt }: RunPaneProps): ReactNode {
  // 票 04：与服务窗口共享同一份选中（工作台上下文；缺席时退回模块级 store）。
  const context = useSharedDevContext(sessionId)
  const selectedRunId = context.runId
  const selectedConfigId = context.runConfigId
  const { state: launch } = useLaunchConfigs(sessionId)
  const [busy, setBusy] = useState(false)
  /*
   * 选中实例可能被 `prune()` 清掉（历史记录滚动淘汰）：继续按一个不存在的 id
   * 过滤就是空屏。这里按当前实例列表算"这一帧**实际生效**的选择"——失效就回退
   * 到「全部 run」（`fallbackSelection` 是纯函数，单测覆盖）。
   *
   * ⚠️ 只在渲染期回退、**不**把死 id 从上下文里清掉：`reveal` 之后新实例可能
   * 还没到 `runs/live` 下一帧，此时清掉会让"刚启动就失去选中"。
   */
  const runs = useLiveRuns(sessionId)
  const liveIds = useMemo(() => new Set(runs.map((run) => run.id)), [runs])
  const effectiveSelection = fallbackSelection(selectedRunId, liveIds)

  /*
   * 上下文里的 `runId` 来自别的入口（reveal / 服务窗口）时：把该实例所属的
   * 运行配置写回上下文，运行条与配置列表的高亮就跟上了。
   * 条件里比对 `selectedConfigId`，写一次之后自然不再触发。
   */
  useEffect(() => {
    if (selectedRunId === undefined) return
    const run = runs.find((item) => item.id === selectedRunId)
    if (run?.configId === undefined || run.configId === selectedConfigId) return
    selectRunConfigShared(sessionId, run.configId)
  }, [runs, selectedConfigId, selectedRunId, sessionId])

  /** 点实例 = 选中它 + 把它所属配置设为启动目标（一次用户动作写两格）。 */
  const selectInstance = (runId: string): void => {
    selectRunShared(sessionId, runId)
    const run = runs.find((item) => item.id === runId)
    if (run?.configId !== undefined) selectRunConfigShared(sessionId, run.configId)
  }

  /** 配置列表里的「运行 / 调试 / 热更新」统一走唯一的启动链路（票 02/04）。 */
  const launchConfig = async (configId: string, mode: LaunchRequestMode): Promise<void> => {
    setBusy(true)
    try {
      await launchConfiguredRun(sessionId, configId, mode, { source: 'run-config' })
    } finally {
      setBusy(false)
    }
  }

  const selectedConfig = launch.configs.find((config) => config.id === selectedConfigId)
  /*
   * 票 06：控制台按**槽位**（不是实例）显示。
   *
   * 选中实例 → 它的槽位键；只选中配置 → `config:<id>`（还没起来的配置也有槽位
   * 记忆，起来后日志自然接上）；都没有 → 空态（不再有"显示全部"这种混合视图）。
   */
  return (
    <div className="dsh-runs-run-pane" data-runs-pane="run">
      {/* 票 04：运行条（当前配置 + 解析后的工具链 + 运行/调试）。 */}
      <RunBar
        sessionId={sessionId}
        config={selectedConfig}
        busy={busy}
        onRun={() => {
          if (selectedConfig !== undefined) void launchConfig(selectedConfig.id, 'run')
        }}
        onDebug={() => {
          if (selectedConfig !== undefined) void launchConfig(selectedConfig.id, 'debug')
        }}
      />
      <div className="dsh-runs-run-pane-configs">
        <RunConfigsPane
          sessionId={sessionId}
          {...(sessionPrompt === undefined ? {} : { sessionPrompt })}
          {...(effectiveSelection === undefined ? {} : { selectedRunId: effectiveSelection })}
          onSelectRun={selectInstance}
          {...(selectedConfigId === undefined ? {} : { selectedConfigId })}
          onSelectConfig={(configId) => selectRunConfigShared(sessionId, configId)}
        />
      </div>
    </div>
  )
}
