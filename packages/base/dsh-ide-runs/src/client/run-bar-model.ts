/**
 * 「运行」页头部**运行条**的展示模型（票 04）。
 *
 * 单独一个文件而不是写在 `run-bar.tsx` 里：`.tsx` 会 import 平台图标包，node 侧
 * 单测跑不起来（客户端 bundle 才有平台种子模块）；模型是纯函数，放在这里可以
 * 直接被 `test/client/*.test.mjs` import 断言文案与可用性。
 *
 * 调试可用性来自宿主给的 `config.capability.debug`（ADR-0014，经 `debugSupportOf()`
 * 映射）—— 与 gutter / 会话工具栏 / 配置行同一份能力，不在这里按 `run.via` 推导。
 * 运行可用性同理只读 `config.capability.run`（经 `capabilitySupportOf()` 映射）：
 * 命令为空 / 缺主类 / 旧宿主缺能力字段时按钮禁用并说明原因。
 */
import type { LaunchConfig } from '../launch/contract.js'
import { capabilitySupportOf } from './capability-view.js'
import { debugSupportOf } from './debug-support.js'
import { t } from './locale/index.js'

/** 运行条要显示的东西（纯函数产物，便于单测断言文案）。 */
export interface RunBarModel {
  /** 当前选中的配置名；没选中时为 undefined。 */
  readonly configName?: string | undefined
  /** 解析后的工具链行（`JDK java-21 · Maven maven-3.9.8`）；没有时为 undefined。 */
  readonly toolchainLine?: string | undefined
  /** 能不能点「运行」。 */
  readonly canRun: boolean
  /** 不能运行时说明的可读原因。 */
  readonly runReason?: string | undefined
  /** 能不能点「调试」。 */
  readonly canDebug: boolean
  /** 不能调试时的可读原因。 */
  readonly debugReason?: string | undefined
  /** 没选中配置时的提示。 */
  readonly emptyHint: string
}

/**
 * 由一个配置 + 工具链行算出运行条模型（纯函数）。
 *
 * @param config - 当前选中的运行配置。
 * @param toolchainLine - 宿主解析出的工具链行。
 * @returns 展示模型。
 */
export function runBarModel(
  config: LaunchConfig | undefined,
  toolchainLine: string | undefined,
): RunBarModel {
  if (config === undefined) {
    return {
      toolchainLine: toolchainLine === '' ? undefined : toolchainLine,
      canRun: false,
      canDebug: false,
      emptyHint: t('bar.noConfig'),
    }
  }
  const runSupport = capabilitySupportOf(config.capability?.run)
  const debug = debugSupportOf(config)
  return {
    configName: config.name,
    ...(toolchainLine === undefined || toolchainLine === '' ? {} : { toolchainLine }),
    canRun: runSupport.supported,
    ...(runSupport.reason === undefined ? {} : { runReason: runSupport.reason }),
    canDebug: debug.supported,
    ...(debug.reason === undefined ? {} : { debugReason: debug.reason }),
    emptyHint: t('bar.noConfig'),
  }
}
