/**
 * 运行配置的「配置能力」解析（票 01 / ADR-0014 / 决策 D1、D3）。
 *
 * ## 为什么这是全仓唯一一处判能力的代码
 *
 * 真机上出现过三套互相矛盾的判据：宿主按启动归一化后的 `via: 'java'` 执行
 * （能调试、能热更新），客户端却按存储里的旧值 `run.via: "maven"` 判死，gutter
 * 调试项又只看锚点是不是 Java。根因是 `via` 是「存储里的形状」，不是「这条配置
 * 能做什么」—— 旧默认值、兜底开关、模板默认策略都在**启动归一化**那一步生效，
 * 跨过归一化去读存储字段的每一处都会各自长出一套判据。
 *
 * 所以：**宿主在归一化之后解析一次**，输出 `{ run, debug, dev }` 三项能力，
 * 每项不可用时带稳定 `code` 与可渲染 `reasonKey`；配置视图契约（`launchList`）
 * 带这份能力，客户端只做「能力 → 文案 / 是否渲染」的映射。
 *
 * ## 输入为什么是「归一化后的配置 + 注册表事实」
 *
 * - 配置必须是 {@link applyFallbackMode} 的产物：判据只认**真正会执行的形状**；
 * - 模板 / via 来自运行贡献面、dev loop 来自语言能力面：没装插件时要给「不可用 + 原因」，
 *   而不是猜（未知 kind/via 直接判死是刻意的）。
 *
 * 纯函数与「查注册表」分开（`resolveConfigCapability` / `capabilityOfConfig`），
 * 前者可以脱开宿主做表驱动单测，后者只是三行查找。
 */
import type { LaunchConfig, ConfigCapability, ConfigCapabilityCode, ConfigCapabilityItem } from './contract.js'
import type { LaunchViaRegistration, RunTypeRegistration } from '../domain/contracts.js'
import type { RunDomainHost } from '../domain/run-host.js'

/** 能力解析的输入（全部是**启动归一化之后**的事实）。 */
export interface ConfigCapabilityInput {
  /** 启动归一化之后的配置（`applyFallbackMode` 的产物）。 */
  readonly config: LaunchConfig
  /** `config.kind` 的模板注册；undefined = 没有已装语言插件注册它。 */
  readonly runType: RunTypeRegistration | undefined
  /** `config.run.via` 对应的执行策略注册；undefined = 未注册。 */
  readonly via: LaunchViaRegistration | undefined
  /**
   * 这个模板有没有**可执行**的 dev loop（真正能挂热更新/调试会话的执行器）。
   *
   * dev loop 按运行配置模板注册（`DevLoopRegistration.runTypes`），不是按 via，
   * 所以这里问的是模板的 dev loop。
   */
  readonly devLoop: boolean
}

/** 运行时防御用的最小形状（存储 / 旧客户端 / AI 可能给出不完整对象）。 */
interface ConfigShape {
  readonly run?: { readonly via?: unknown; readonly argv?: unknown } | null
  readonly anchor?: { readonly mainClass?: unknown } | null
  readonly fallback?: unknown
}

/** 不可用的三项（同一原因：连配置都跑不起来时，调试/热更新都没有意义）。 */
function allUnavailable(item: ConfigCapabilityItem): ConfigCapability {
  return { run: item, debug: item, dev: item }
}

/**
 * 造一个不可用项。
 * @param code - 稳定 code。
 * @param reasonKey - 客户端 i18n key。
 * @returns 不可用项。
 */
function unavailable(code: ConfigCapabilityCode, reasonKey: string): ConfigCapabilityItem {
  return { ok: false, code, reasonKey }
}

/** 可用项。 */
const AVAILABLE: ConfigCapabilityItem = { ok: true }

/**
 * 一条运行配置的能力（**纯函数**；ADR-0014 的唯一判据）。
 *
 * 判据顺序：
 * 1. 坏数据（缺 `run` / `via` 为空）→ 三项 `invalid-config`（不抛）；
 * 2. 模板没注册 → 三项 `unknown-run-type`；via 没注册 → 三项 `unknown-via`；
 * 3. `run`：兜底要模板支持且 argv 非空；dev 策略要有主类；spawn 策略要有
 *    argv（声明了 `argvAtLaunch` 的策略 / 模板除外，它的命令启动时才算）；
 * 4. `run` 不可用时三项共用同一个原因（配置都跑不起来）；
 * 5. `debug`：dev 模式 + 可执行 dev loop，或 spawn 策略 + 模板 `debuggable`
 *    + 启动时算 argv（单文件直跑能拼 JDWP）；`dev`（热更新）必须 dev 模式 +
 *    可执行 dev loop；兜底模式与不可调试的 spawn 策略分别给 `fallback-mode` /
 *    `non-dev-strategy`。浏览器目标的模板（`debugTarget: 'browser'`）同样走
 *    spawn 分支：调试启动只是把 dev server 跑起来，目标由适配器自己找。
 *
 * @param input - 归一化后的配置 + 模板/via/dev loop 事实。
 * @returns 三项能力。
 */
export function resolveConfigCapability(input: ConfigCapabilityInput): ConfigCapability {
  const { config, runType, via, devLoop } = input
  const shape = config as unknown as ConfigShape | null | undefined
  const step = shape?.run
  // ① 坏数据：读的时候 revive 会丢掉这种记录，但 AI / 旧客户端 / 未来路径仍可能
  //    把不完整对象送到这里。不抛异常，判成不可用 + 原因。
  if (typeof step !== 'object' || step === null || typeof step.via !== 'string' || step.via === '') {
    return allUnavailable(unavailable('invalid-config', 'rc.capabilityInvalidConfig'))
  }
  if (runType === undefined) {
    return allUnavailable(unavailable('unknown-run-type', 'rc.capabilityUnknownRunType'))
  }
  if (via === undefined) {
    return allUnavailable(unavailable('unknown-via', 'rc.capabilityUnknownVia'))
  }

  const viaId = step.via
  const viaMode = via.mode
  const fallback = shape?.fallback === true
  const argv = Array.isArray(step.argv) ? step.argv : []
  const mainClass = typeof shape?.anchor?.mainClass === 'string' ? shape.anchor.mainClass : ''
  /*
   * 「启动时才算 argv」有两个声明处：通用执行策略（`source`：可执行文件来自
   * 工具链）与模板自己（`vue-dev`：挂在通用 `command` 策略上，但命令由用户
   * 配置、空命令要在启动时给可读失败）。任一为真都按晚绑定处理。
   */
  const argvAtLaunch = via.argvAtLaunch === true || runType.argvAtLaunch === true

  // ② 能不能跑：只认归一化之后的形状（via / argv / 兜底）。
  let run: ConfigCapabilityItem
  if (fallback) {
    if (runType.fallback === undefined) {
      run = unavailable('fallback-unsupported', 'rc.capabilityFallbackUnsupported')
    } else if (viaId !== runType.fallback.via) {
      // 存储里的兜底 via 与模板声明的不一致：宿主保存时会重新生成，这种脏数据别硬跑。
      run = unavailable('fallback-mismatch', 'rc.capabilityFallbackMismatch')
    } else if (argv.length === 0) {
      run = unavailable('empty-command', 'rc.capabilityEmptyCommand')
    } else {
      run = AVAILABLE
    }
  } else if (viaMode === 'dev') {
    // dev 策略（`java -cp`）的 classpath 启动时才算，argv 允许为空；但主类必须有，
    // 否则 `buildLaunch` 会拒绝 —— 能力必须先说清楚，不能让用户点下去才知道。
    run = mainClass === '' ? unavailable('missing-main-class', 'rc.capabilityMissingMainClass') : AVAILABLE
  } else if (argvAtLaunch || argv.length > 0) {
    // `source` 这类策略声明了 argv 启动时才算（ADR-0012），空 argv 是合法状态。
    run = AVAILABLE
  } else {
    run = unavailable('empty-command', 'rc.capabilityEmptyCommand')
  }
  if (!run.ok) return { run, debug: run, dev: run }

  // ③ 热更新：执行策略必须走 dev 分支，且模板有可执行的 dev loop。
  const notDev = (capability: 'debug' | 'dev'): ConfigCapabilityItem => {
    if (fallback) {
      // 兜底 = 构建工具自己起 JVM，没有 JDWP / 没有 dev loop。
      return unavailable('fallback-mode', capability === 'debug' ? 'rc.debugFallbackUnsupported' : 'rc.devFallbackUnsupported')
    }
    return unavailable('non-dev-strategy', capability === 'debug' ? 'rc.debugUnsupported' : 'rc.devUnsupported')
  }
  /*
   * ④ spawn 类执行策略的**调试**（单文件直跑，ADR-0012 延伸）。
   *
   * `source`（`java Foo.java`）没有 dev loop，但调试只要启动时把 JDWP 拼进
   * argv 就行 —— 模板声明了 `debuggable` 且命令在启动时算（`argvAtLaunch`）
   * 就说明它支持这件事。热更新仍然不行（没有可重定义的 classpath）。
   *
   * 浏览器目标（`vue-dev`）同样是 spawn：调试不往 argv 里拼任何东西，dev server
   * 照常跑；`argvAtLaunch` 来自模板声明，所以这条判据一并覆盖它。
   */
  const spawnDebuggable = viaMode === 'spawn' && argvAtLaunch && runType.debuggable === true
  const devCapable = (capability: 'debug' | 'dev'): ConfigCapabilityItem => {
    if (viaMode !== 'dev') {
      return capability === 'debug' && spawnDebuggable ? AVAILABLE : notDev(capability)
    }
    // dev 策略但语言插件没注册 dev loop：明确不可用（不出现"点了必失败"的入口）。
    if (!devLoop) return unavailable('no-dev-loop', capability === 'debug' ? 'rc.debugNoDevLoop' : 'rc.devNoDevLoop')
    return AVAILABLE
  }
  return { run: AVAILABLE, debug: devCapable('debug'), dev: devCapable('dev') }
}

/**
 * 一条配置的能力（宿主入口：查注册表 + 纯函数解析）。
 *
 * 列表（`launchList`）与启动前校验（`launchRun` 的 debug/dev 闸门）都走这里
 * —— 客户端只读宿主给的 `config.capability`，不再自己推导。
 *
 * @param config - **启动归一化之后**的配置。
 * @param languages - 语言能力查找面（宿主活注册表）。
 * @returns 三项能力。
 */
export function capabilityOfConfig(config: LaunchConfig, languages: RunDomainHost): ConfigCapability {
  const shape = config as unknown as ConfigShape | null | undefined
  const kind = typeof (config as { readonly kind?: unknown } | null | undefined)?.kind === 'string'
    ? (config as { readonly kind: string }).kind
    : ''
  const viaId = typeof shape?.run?.via === 'string' ? shape.run.via : ''
  return resolveConfigCapability({
    config,
    runType: kind === '' ? undefined : languages.runType(kind),
    via: viaId === '' ? undefined : languages.via(viaId),
    devLoop: kind !== '' && languages.devLoopForRunType(kind) !== undefined,
  })
}

/**
 * 不可用能力 → 宿主给用户的一句话（`StartRunResult.reason` / 宿主日志）。
 *
 * 客户端渲染用 `reasonKey`；这里给宿主自己的拒绝路径一个**可读**兜底 ——
 * code 仍是稳定事实（日志里同时记它）。
 *
 * @param item - 不可用项。
 * @param subject - 动作名（`Debugging` / `Hot reload`）。
 * @returns 给人看的原因（可用时为空串）。
 */
export function unavailableReason(item: ConfigCapabilityItem, subject: string): string {
  if (item.ok) return ''
  switch (item.code) {
    case 'fallback-mode':
      return `${subject} is only available with the default java launch mode; this configuration uses the build-tool fallback.`
    case 'non-dev-strategy':
      return `${subject} is only wired for direct-java (dev mode) configurations so far. Use a Java application configuration.`
    case 'no-dev-loop':
      return `${subject} needs the language plugin that provides the development loop. Install it and retry.`
    case 'missing-main-class':
      return 'a direct-java configuration needs a main class (its anchor has none)'
    case 'empty-command':
      return 'the command is empty: add at least one argument'
    case 'fallback-unsupported':
      return 'this run configuration type has no fallback mode (build-tool run target); switch the launch mode back to the default one'
    case 'fallback-mismatch':
      return 'the fallback launch mode is inconsistent with the run configuration template; save it again so the host can regenerate the command'
    case 'unknown-run-type':
      return 'no installed language plugin registers this run configuration type'
    case 'unknown-via':
      return 'no installed language plugin registers this launch strategy'
    case 'invalid-config':
      return 'the stored run configuration is damaged (it has no usable launch step)'
    default:
      return `${subject} is not available (${item.code})`
  }
}
