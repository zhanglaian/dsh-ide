/**
 * 「服务」面板工具条的动作可用性（票 02；票 03 加热更新开关）。
 *
 * 工具条上现在有五个启动/停止类动作：运行 / 调试 / 重跑 / 停止 / 热更新
 * （热更新是运行态动作，只在实例启动后显示）。哪些
 * 能点、为什么不能点，全在 `servicesActionsOf()` 这一个纯函数里 —— 面板只负责画
 * 按钮，测试直接断言这个矩阵（不用 SSR / 假 DOM）。
 *
 * ## 判据
 *
 * - **构建工具来源的实例**（`origin.source === 'maven' | 'gradle'`）：票 05 起可以
 *   「重跑」—— 但重跑走的是各自的工具动作（`maven.execute` / `gradle.execute`），
 *   所以还要求工作台里有这个动作；没有动作时禁用并说明（旧工作台 / 没装对应插件）。
 * - **配置找不到**（列表还没拉回来 / 配置被别处删了）：同样只能停，给一条可读原因。
 * - **运行 / 重跑**：读宿主给的 `config.capability.run`（经 `capability-view.ts`
 *   的薄映射，见 ADR-0014）—— 命令为空 / 缺主类 / via 没注册等「点下去必失败」的
 *   配置不许亮着运行按钮；重跑与运行同一个结论、同一句原因。
 * - **调试 / 热更新**：读宿主给的配置能力 `config.capability.debug` /
 *   `config.capability.dev`（经 `capability-view.ts` 的薄映射，见 ADR-0014 与
 *   那两个文件）；四个面（gutter / 会话工具栏 / 运行条 / 配置行）因此对同一条
 *   配置给出同一个结论。
 * - **停止**：只有活着的实例可停（`isLiveRun`）。
 * - **重跑**：有配置可启动 / 有对应工具动作可调就行；活着的实例先停再起
 *   （模式见 `rerunModeOf`）。
 *
 * ## 热更新开关（票 03 / spec D6）
 *
 * 热更新开关的**状态**不来自能力，而来自这条运行实例已有的 `dev` 快照
 * （随 `runs/live` 推帧，不新开状态通道）：
 *
 * - `off`：没有 `dev` 快照 / 会话已停 → 点它是 attach；
 * - `on`：`dev` 在（监听 / 编译 / 重启中、编译错误都算还开着）→ 点它是 detach；
 * - `failed`：`dev.phase === 'failed'`（票 04 的终态拒绝）→ 点它是 detach。
 *
 * **能不能点**分两种来源：
 * - 开/失败态：只要求这条 run 有 id（detach 直接认 run，不依赖配置与进程状态）；
 * - 关态：要能 attach —— 配置能力允许（`capability.dev`）且实例已经起了进程
 *   （`queued` 还没 spawn、`stopping` 正在退出，都不能挂）。
 *
 * **显不显示**：无实例（含失败尝试）、排队中、已停止时不渲染热更新按钮；实例
 * 启动后（starting / running，或仍挂着 dev 会话）才显示。运行中的非热更新配置
 * 保留禁用态，用 hover 原因说明为什么不支持。
 */
import type { DevState, RunRecord } from '../contract.js'
import type { LaunchConfig } from '../launch/contract.js'
import { isBuildToolOrigin } from '../routing.js'
import { isLiveRun } from '../view.js'
import { capabilitySupportOf } from './capability-view.js'
import { debugSupportOf } from './debug-support.js'
import { devCapabilityOf } from './dev-capability.js'
import { devFailureReasonOf } from './dev-reason.js'
import { t } from './locale/index.js'

/** 热更新开关的三种状态（spec D6：关 / 开 / 失败）。 */
export type DevToggleState = 'off' | 'on' | 'failed'

/** 工具条动作的可用性矩阵。 */
export interface ServicesActions {
  /** 按配置再启动一次（普通 run）。 */
  readonly canRun: boolean
  /** 按配置以调试模式启动（JDWP）。 */
  readonly canDebug: boolean
  /** 开关这条实例的热更新（关态 attach / 开态 detach，不新起进程）。 */
  readonly canToggleDev: boolean
  /**
   * 工具条是否渲染热更新按钮。
   *
   * 热更新是运行态动作：没有实例 / 还在排队（未启动）/ 已停止时不显示；实例
   * 启动后（starting / running / stopping 且已有 dev 状态）才出现。能力不支持
   * 的**运行中**实例仍显示禁用态并用 `devReason` 说明原因。
   */
  readonly devVisible: boolean
  /** 热更新开关的状态（关 / 开 / 失败）。 */
  readonly devState: DevToggleState
  /** 停掉当前实例（先停再起）。 */
  readonly canStop: boolean
  /** 重跑：活着就先停，然后按配置再启动。 */
  readonly canRerun: boolean
  /** 运行不可用时的原因（`canRun === false` 时给出）。 */
  readonly runReason?: string
  /** 调试不可用时的原因（`canDebug === false` 时给出）。 */
  readonly debugReason?: string
  /** 热更新不可点时的原因（`canToggleDev === false` 时给出）。 */
  readonly devReason?: string
  /** 失败态的原因（`devState === 'failed'` 时给出；来自 `dev` 快照）。 */
  readonly devFailureReason?: string
  /** 重跑不可用时的原因（`canRerun === false` 时给出）。 */
  readonly rerunReason?: string
}

/**
 * 这条 run 上的 `dev` 快照 → 开关三态（**纯函数**，不读能力）。
 *
 * `stopped` 是会话的终态（进程可能还在，但热更新已经不挂了），按「关」算；
 * `compile-error` 不改成失败态 —— 进程与监听都还在，下一次保存还会重试。
 *
 * @param dev - 运行记录上的 dev 快照；`undefined` = 这条实例没开过热更新。
 * @returns 三态之一。
 */
function devStateOf(dev: DevState | undefined): DevToggleState {
  if (dev === undefined || dev.phase === 'stopped') return 'off'
  /*
   * `compile-error` 仍然算「开」：会话还挂着 watcher，用户改完再保存就会重试，
   * 一次编译失败不该把开关染成失败红。编译失败靠**该实例输出里的一行**告知
   * （`dev-feedback.ts` 的 `lastCompileKeyOf`），不是靠开关状态。
   */
  return dev.phase === 'failed' ? 'failed' : 'on'
}

/**
 * 这条 run 现在能挂热更新吗：已经起了进程才算（`queued` / `stopping` 都不行）。
 *
 * 注意不能用 `isLiveRun()` 的宽口径：它为了面板显示把排队中的也当「活着」，
 * 但 attach 要的是真进程（`service.devAttach` 检查的是 `RunInstance.live`）。
 *
 * @param run - 运行记录。
 * @returns 可 attach 时为 true。
 */
function isAttachableRun(run: RunRecord): boolean {
  return run.status === 'starting' || run.status === 'running'
}

/**
 * 算热更新开关的三个字段。
 *
 * @param run - 当前实例。
 * @param config - 它的运行配置（可能没有）。
 * @param offReason - 关态不可点时的原因（由调用方按"没有配置"的具体情形给）。
 * @returns 可用性 + 三态 + 原因。
 */
function devFieldsOf(
  run: RunRecord,
  config: LaunchConfig | undefined,
  offReason?: string,
): Pick<ServicesActions, 'canToggleDev' | 'devVisible' | 'devState' | 'devReason' | 'devFailureReason'> {
  const devState = devStateOf(run.dev)
  // 开/失败态：关闭是对**这条 run** 的现有会话 detach，不依赖配置与能力。
  if (devState !== 'off') {
    return {
      canToggleDev: true,
      devVisible: true,
      devState,
      ...(devState === 'failed' && run.dev !== undefined
        ? { devFailureReason: devFailureReasonOf(run.dev) }
        : {}),
    }
  }
  if (config === undefined) {
    return {
      canToggleDev: false,
      devVisible: false,
      devState,
      devReason: offReason ?? t('svc.act.noConfig'),
    }
  }
  const attachable = isAttachableRun(run)
  const support = devCapabilityOf(config)
  if (!support.supported) {
    return {
      canToggleDev: false,
      // 运行中的非热更新配置仍显示禁用态（title 里给原因）；启动前完全不出现。
      devVisible: attachable,
      devState,
      devReason: support.reason ?? t('rc.capabilityUnavailable'),
    }
  }
  if (!attachable) {
    return { canToggleDev: false, devVisible: false, devState, devReason: t('svc.act.devNotRunning') }
  }
  return { canToggleDev: true, devVisible: true, devState }
}

/**
 * 一条实例 + 它对应的配置 → 五个动作能不能点。
 *
 * @param input - 当前选中的实例（可能没有）和它的配置（可能没有）。
 * @returns 可用性矩阵 + 禁用原因。
 */
export function servicesActionsOf(input: {
  readonly run: RunRecord | undefined
  readonly config: LaunchConfig | undefined
  /** 配置列表还在加载（此时"找不到配置"是暂时的，不该报"已被删除"）。 */
  readonly loading?: boolean
  /**
   * 工作台里有没有 Maven「执行」工具动作（票 05）。
   *
   * Maven 来源的实例没有运行配置，唯一的重跑通道是这个工具动作；缺席时
   * 重跑禁用并说明原因（旧工作台 / 没装 Maven 插件）。
   */
  readonly mavenActionAvailable?: boolean
  /**
   * 工作台里有没有 Gradle「执行」工具动作（票 05）。
   *
   * 与 Maven 同构：Gradle 来源的实例只能经它精确重跑（同 project + tasks）。
   */
  readonly gradleActionAvailable?: boolean
  /**
   * 没有实例、但这条配置刚刚启动失败：让 ▶ / 调试按配置能力保持可用（重试）。
   *
   * 失败原因已经在控制台正文里，工具条不为它另造「重试」按钮。
   */
  readonly pendingLaunch?: boolean | undefined
}): ServicesActions {
  const { run, config } = input
  if (run === undefined) {
    /*
     * 失败尝试没有实例，但配置还在：▶ / 调试照常按能力可用 —— 点下去就是重试。
     * 停止 / 重跑 / 热更新仍然不可用（没有进程可停、没有实例可重跑）。
     */
    if (input.pendingLaunch === true && config !== undefined) {
      const runSupport = capabilitySupportOf(config.capability?.run)
      const debug = debugSupportOf(config)
      return {
        canRun: runSupport.supported,
        canDebug: debug.supported,
        canToggleDev: false,
        devVisible: false,
        devState: 'off',
        devReason: t('svc.act.devNoInstance'),
        canStop: false,
        canRerun: false,
        ...(runSupport.reason === undefined ? {} : { runReason: runSupport.reason }),
        ...(debug.reason === undefined ? {} : { debugReason: debug.reason }),
      }
    }
    return {
      canRun: false,
      canDebug: false,
      canToggleDev: false,
      devVisible: false,
      devState: 'off',
      devReason: t('svc.act.devNoInstance'),
      canStop: false,
      canRerun: false,
    }
  }
  const canStop = isLiveRun(run)
  if (config === undefined) {
    // 三种"没有配置"的情况分开说，别让用户对着错误的解释猜：
    //   1. 构建工具工具窗起的实例（origin.source === 'maven' / 'gradle'，票 05）——
    //      没有运行配置，但可以经对应工具动作重跑；动作不可用时禁用并说明；
    //   2. 终端命令 / 其它非配置实例 —— 本来就没有可重跑的配置；
    //   3. 有 configId 但配置找不到（被删了 / 列表还没加载）—— 说"配置已不可用"。
    const source =
      run.configId === undefined && isBuildToolOrigin(run.origin) ? run.origin.source : undefined
    if (source !== undefined) {
      const ready =
        source === 'maven' ? input.mavenActionAvailable === true : input.gradleActionAvailable === true
      const stopOnly = source === 'maven' ? t('svc.act.mavenStopOnly') : t('svc.act.gradleStopOnly')
      const unavailable =
        source === 'maven' ? t('svc.act.mavenRerunUnavailable') : t('svc.act.gradleRerunUnavailable')
      return {
        canRun: false,
        canDebug: false,
        ...devFieldsOf(run, undefined, stopOnly),
        canStop,
        canRerun: ready,
        runReason: stopOnly,
        debugReason: stopOnly,
        ...(ready ? {} : { rerunReason: unavailable }),
      }
    }
    const reason =
      run.configId === undefined
        ? run.kind === 'maven'
          ? t('svc.act.mavenStopOnly')
          : run.kind === 'gradle'
            ? t('svc.act.gradleStopOnly')
            : t('svc.act.noConfig')
        : input.loading === true
          ? t('rc.loading')
          : t('svc.act.configMissing')
    const dev = devFieldsOf(run, undefined, reason)
    return {
      canRun: false,
      canDebug: false,
      ...dev,
      canStop,
      canRerun: false,
      runReason: reason,
      debugReason: reason,
      rerunReason: reason,
    }
  }
  /*
   * 运行 / 重跑：只读宿主给的 `capability.run`（ADR-0014）。不可用时两个动作一起
   * 禁用并共用同一句原因 —— 重跑同样要经过这条配置的启动链路，判据不能分叉。
   */
  const runSupport = capabilitySupportOf(config.capability?.run)
  const debug = debugSupportOf(config)
  const dev = devFieldsOf(run, config)
  return {
    canRun: runSupport.supported,
    canDebug: debug.supported,
    ...dev,
    canStop,
    canRerun: runSupport.supported,
    ...(runSupport.reason === undefined ? {} : { runReason: runSupport.reason, rerunReason: runSupport.reason }),
    ...(debug.reason === undefined ? {} : { debugReason: debug.reason }),
  }
}
