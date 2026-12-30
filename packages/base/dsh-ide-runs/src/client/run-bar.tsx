/**
 * 「运行」页头部的**运行条**（票 04）。
 *
 * 运行页原来的头部是空的 —— 用户得先看懂下面的配置列表才知道"现在选的是哪条、
 * 工具链解析成什么、点哪里跑"。这条运行条就是 IDEA 工具栏的那一行：
 *
 * ```
 * [demo-app]            JDK java-21 · Maven maven-3.9.8        [▶ 运行] [🐞 调试]
 * ```
 *
 * ## 数据都从既有来源来
 *
 * - 当前配置：共享开发上下文里的 `runConfigId` + `launch-store` 的配置列表；
 * - 工具链：只显示当前模板显式声明的运行时（`launchRunTypes` 的编辑视图 +
 *   `launchToolchains` 的解析结果），与编辑弹窗共用同一份显示规则；
 * - 运行 / 调试按钮：`launchConfiguredRun()`（票 02 的唯一启动链路），可用性与
 *   运行配置行上的 ▶/🐞 统一走 `capabilitySupportOf()`（运行）/ `debugSupportOf()`
 *   （调试）—— 只读宿主给的 `config.capability`，不在这里推导。
 *
 * 刻意**不**重画整页：只加一条 32px 的头，配置列表与控制台保持原样。模型是
 * 纯函数，在 `run-bar-model.ts`（node 单测直接覆盖）。
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { LaunchConfig, RunTypeView, WorkspaceToolchainsView } from '../launch/contract.js'
import { IconPlayOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import { runBarModel } from './run-bar-model.js'
import { runsClient } from './remote.js'
import { IconDebug } from './services-icons.js'
import { runToolchainDisplayOf, runToolchainSelectionOf } from './run-toolchain-display.js'
import { t } from './locale/index.js'

/** 运行条的 props。 */
export interface RunBarProps {
  /** 会话 id（工具链端点的作用域）。 */
  readonly sessionId: string
  /** 当前选中的配置（undefined = 没选中）。 */
  readonly config: LaunchConfig | undefined
  /** 启动中（按钮禁用）。 */
  readonly busy: boolean
  /** 点「运行」。 */
  readonly onRun: () => void
  /** 点「调试」。 */
  readonly onDebug: () => void
}

/**
 * 运行条。
 * @param props - 见 {@link RunBarProps}。
 * @returns 头部节点。
 */
export function RunBar({ sessionId, config, busy, onRun, onDebug }: RunBarProps): ReactNode {
  const [toolchains, setToolchains] = useState<WorkspaceToolchainsView | undefined>(undefined)
  const [runTypes, setRunTypes] = useState<readonly RunTypeView[] | undefined>(undefined)
  /*
   * 顶部只显示当前配置实际相关的运行时：模板声明什么就显示什么，具体用哪套
   * 由配置覆盖 + 工作区解析共同决定。全局 `toolchains.line` 会把 JDK / Gradle
   * 一并塞给 npm 任务，这里不再使用。取不到元数据就省略，不猜类型。
   */
  useEffect(() => {
    const client = runsClient()
    if (client === undefined) return
    let alive = true
    void Promise.all([client.runs.launchRunTypes(), client.runs.launchToolchains(sessionId)])
      .then(([typesResult, toolchainsResult]) => {
        if (!alive) return
        if (typesResult.ok) setRunTypes(typesResult.value)
        if (toolchainsResult.ok) setToolchains(toolchainsResult.value)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [sessionId])

  const template = config === undefined ? undefined : runTypes?.find((entry) => entry.id === config.kind)
  const display =
    config === undefined
      ? undefined
      : runToolchainDisplayOf(template?.editor, toolchains, runToolchainSelectionOf(config, template?.editor))
  const toolchainLine = display?.compact
  const model = runBarModel(config, toolchainLine)
  return (
    <div className="dsh-runs-run-bar" data-runs-run-bar>
      <span
        className="dsh-runs-run-bar-config"
        data-runs-run-bar-config
        title={model.configName === undefined ? model.emptyHint : model.configName}
      >
        {model.configName ?? model.emptyHint}
      </span>
      {model.toolchainLine === undefined ? null : (
        <span
          className={`dsh-runs-run-bar-toolchain${display?.warning === true ? ' is-warning' : ''}`}
          data-runs-run-bar-toolchain
          data-runs-run-bar-toolchain-kind={template?.editor?.toolchain?.kind ?? ''}
          title={display?.text ?? t('bar.toolchain')}
        >
          {model.toolchainLine}
        </span>
      )}
      <span className="dsh-runs-run-bar-fill" />
      <button
        type="button"
        className="dsh-runs-run-bar-action"
        data-runs-run-bar-act="run"
        title={model.canRun ? t('bar.run') : (model.runReason ?? model.emptyHint)}
        aria-label={model.canRun ? t('bar.run') : (model.runReason ?? model.emptyHint)}
        disabled={busy || !model.canRun}
        onClick={onRun}
      >
        <IconPlayOutlineMedium size={13} />
        <span>{t('bar.run')}</span>
      </button>
      <button
        type="button"
        className="dsh-runs-run-bar-action"
        data-runs-run-bar-act="debug"
        title={model.canDebug ? t('bar.debug') : (model.debugReason ?? t('bar.debug'))}
        aria-label={model.canDebug ? t('bar.debug') : (model.debugReason ?? t('bar.debug'))}
        disabled={busy || !model.canDebug}
        onClick={onDebug}
      >
        <IconDebug size={13} />
        <span>{t('bar.debug')}</span>
      </button>
    </div>
  )
}
