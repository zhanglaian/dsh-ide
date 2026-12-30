/**
 * 暴露给**文件编辑器**（另一个 bundle）的运行服务（gutter ▶）。
 *
 * 跨 bundle 不能 import，只能通过 `ctx.provide('devtoolsRun', ...)`；
 * 这里的方法必须保持**结构简单、无 React**（文件插件按结构类型接）。
 *
 * ## 一次点击做两件事
 *
 * 1. `launchCreateFromAnchor`：宿主读磁盘、算 argv、**同锚点复用**、落盘；
 * 2. `launchRun`：拿刚拿到的 `id` 去跑（工具链在宿主侧解析并注入）。
 *
 * 为什么不在客户端先建再跑两步拼成一步：宿主那两个端点各自都有独立用途
 * （面板上是"编辑配置"和"运行"两个动作），拆开才能复用同一套校验。
 *
 * ## 票 02：gutter 菜单的「运行 / 调试」
 *
 * 文件包里的 `run-gutter.ts` 按**结构类型**接这个对象（不 import 它）。菜单需要
 * 两个模式，所以这里多一个 `launch(sessionId, path, anchor, mode)`；`run()` 保留为
 * 单模式快捷方法（旧版文件包只会调它，向后兼容）。两个方法共用同一条链路
 * （建配置 → `launchRun(mode)`），**不新增第二条调试链路**。
 *
 * ## 票 09 / 票 02：调试能力与「打开运行配置」的供给
 *
 * gutter 菜单的能力表现在只剩两项可选成员，缺了菜单就少一项（不可用的动作
 * **不渲染**，不画灰按钮）：
 *
 * - `debugSupport(...)`：调试能不能用、为什么不能用。**读宿主解析的
 *   `config.capability.debug`**（ADR-0014），不再按存储里的 `run.via` 推导；
 * - `runSupport(...)`：运行能不能用、为什么不能用（票 02 后续补齐）。**读宿主
 *   解析的 `config.capability.run`**；锚点还没有落盘配置时保持乐观（gutter 就是
 *   建配置入口），已落盘配置说不可运行时菜单不出现运行项；
 * - `openConfig(...)`：先打开开发面板，再让**同一份**运行配置表单打开这条配置
 *   （`config-editor.ts` 的请求 → `RunConfigsPane` 的 `edit(draftOf(config))`）。
 *
 * 热更新**不再是跨 bundle 的能力**（spec D5）：gutter 菜单删掉了热更新项，
 * 文件插件不再知道热更新存在，所以这里也没有 `devState` / `devToggle`。
 */
import type { LaunchAnchorRequest, LaunchConfig } from '../launch/contract.js'
import type { RunAnchorMark } from '@zhangzhian/dsh-ide-shared/run-anchor'
import type { RunRecord } from '../contract.js'
import { capabilitySupportOf } from './capability-view.js'
import { debugSupportOf } from './debug-support.js'
import { requestRunConfigEdit } from './config-editor.js'
import { openDevPanel } from './dev-panel-action.js'
import { t } from './locale/index.js'
import { launchConfiguredRun } from './run-launch.js'
import { runsClient } from './remote.js'
import {
  configsForFile,
  configuredLinesOf,
  ensureLaunchConfigs,
  refreshLaunchConfigs,
  reportLaunchError,
  subscribeLaunchConfigs,
} from './launch-store.js'
import { ensureLiveRuns, liveRunsOf } from './live-store.js'
import { selectRunConfigShared } from './workbench-bridge.js'
import { notifyUser } from './user-notify.js'
import { runAnchorDetectors } from './run-anchor-detectors.js'

/** 编辑器点 ▶ 时给的锚点（只有位置，没有命令）。 */
export interface RunEditorAnchor {
  readonly kind: string
  readonly mainClass?: string
  readonly script?: string
}

/** 点 ▶ 的结果。 */
export interface RunEditorOutcome {
  readonly ok: boolean
  readonly reason?: string
  /**
   * 失败尝试被路由到的底部工具窗（票 01：run-failure-and-diagnostics）。
   *
   * 有值 = 控制台正文已经有完整错误（编译失败是构建窗）。files 侧据此**不再**弹
   * 编辑器提示；只有没落到控制台的失败（`windowId` 缺省）才退回一句提示。
   */
  readonly windowId?: string
}

/**
 * 一条锚点对应的配置「能不能运行」（同步快照；票 02 后续 / ADR-0014）。
 *
 * - `supported`：读宿主解析的 `config.capability.run`，客户端不推导；
 * - `reason`：不可用时给人看的一句话（由 `reasonKey` 渲染）；
 *   锚点还没有落盘配置时是无条件的乐观（没有原因）。
 */
export interface RunEditorRunSupport {
  readonly supported: boolean
  readonly reason?: string
}

/**
 * 一条锚点对应的配置「能不能调试」（同步快照；票 02 / ADR-0014）。
 *
 * - `supported`：读宿主解析的 `config.capability.debug`，客户端不推导；
 * - `reason`：不可用时给人看的一句话（由 `reasonKey` 渲染；
 *   锚点还没有落盘配置时没有原因）。
 */
export interface RunEditorDebugSupport {
  readonly supported: boolean
  readonly reason?: string
}

/** 算作「正在运行」的实例状态（菜单要按在跑的那条配置读调试能力）。 */
const LIVE_RUN_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['starting', 'running'])

/**
 * 启动模式：gutter 菜单能发起的两种（运行 / 调试）。
 *
 * 热更新**不是启动模式**（spec D2 / D5）：它是挂在已运行实例上的运行态开关，
 * 由会话视图工具栏负责，文件插件不参与。
 */
export type RunEditorMode = 'run' | 'debug'

/** 编辑器用到的运行面（和 files 包 `run-api.ts` 的 `EditorRunApi` 结构一致）。 */
export interface RunEditorApi {
  configuredLines(sessionId: string, path: string): readonly number[]
  /**
   * 这个文件在当前编辑器文本下的运行锚点（gutter 的 ▶ 位置）。
   *
   * 由各语言 / 运行时 / 框架插件客户端半注册的 detector 汇总；基础编辑器只消费
   * 结果，不再自己扫描语言入口。同步、纯函数 —— 每次文档变化都会调用。
   * @param sessionId - 会话（detector 目前不区分会话；保留参数与其它方法同形）。
   * @param path - 工作区相对路径。
   * @param text - 当前编辑器缓冲区文本（可以是未保存的）。
   * @returns 按行号升序的锚点。
   */
  anchors(sessionId: string, path: string, text: string): readonly RunAnchorMark[]
  /** 点 ▶（= `launch(..., 'run')`，旧版文件包只认这个）。 */
  run(sessionId: string, path: string, anchor: RunEditorAnchor): Promise<RunEditorOutcome>
  /** 菜单里的运行 / 调试（票 02 / 票 09）。 */
  launch(sessionId: string, path: string, anchor: RunEditorAnchor, mode: RunEditorMode): Promise<RunEditorOutcome>
  /**
   * 这条锚点对应的配置能不能调试（票 02；同步 —— files 侧菜单打开那一刻就要用）。
   *
   * 能力来自宿主解析的 `LaunchConfig.capability.debug`（ADR-0014），客户端只做
   * 「能力 → 布尔 + 文案」的映射。旧版运行组件没有这个成员时，files 侧不渲染
   * 调试项（不可用的动作不出现）。
   *
   * ★ 锚点还没有落盘配置时**能力未知**：保持今天的乐观行为（Java 锚点先给出
   *   调试入口），配置一旦建出来，下一次弹菜单就按宿主的真实能力判。
   *
   * @param sessionId - 会话。
   * @param path - 工作区相对路径。
   * @param anchor - 锚点。
   * @returns 可调试性 + 不可用原因。
   */
  debugSupport(sessionId: string, path: string, anchor: RunEditorAnchor): RunEditorDebugSupport
  /**
   * 这条锚点对应的配置能不能运行（票 02 后续；同步 —— files 侧菜单打开那一刻就要用）。
   *
   * 能力来自宿主解析的 `LaunchConfig.capability.run`（ADR-0014），客户端只做
   * 「能力 → 布尔 + 文案」的映射。旧版运行组件没有这个成员时，files 侧保持今天的
   * 乐观菜单（运行项恒在）；新版有成员时，已落盘配置不可运行则运行项不出现。
   *
   * ★ 锚点还没有落盘配置时**能力未知**：保持乐观（`supported: true`）——
   *   gutter 就是建配置入口，第一次点不该被挡。配置一旦建出来，下一次弹菜单就按
   *   宿主的真实能力判。
   *
   * @param sessionId - 会话。
   * @param path - 工作区相对路径。
   * @param anchor - 锚点。
   * @returns 可运行性 + 不可用原因。
   */
  runSupport(sessionId: string, path: string, anchor: RunEditorAnchor): RunEditorRunSupport
  /**
   * 打开这条锚点对应的运行配置表单（票 09）。
   *
   * 语义：建配置（同锚点复用）→ 打开开发面板 → 选中它 → 请求运行页用**既有表单**
   * 打开编辑态。失败（文件不在 Maven 模块里、连不上宿主…）进运行页错误区 +
   * console.warn —— 方法本身是 `void`（files 侧不消费返回值）。
   *
   * 同步抛错只有「运行组件没连上宿主」这一种（files 侧会把它显示成编辑器提示）。
   *
   * @param sessionId - 会话。
   * @param path - 工作区相对路径。
   * @param anchor - 锚点。
   */
  openConfig(sessionId: string, path: string, anchor: RunEditorAnchor): void
  subscribe(sessionId: string, listener: () => void): () => void
}

/**
 * 锚点 + 文件 → 宿主请求（客户端只给位置，命令由宿主算）。
 * @param path - 工作区相对路径。
 * @param anchor - 锚点。
 * @returns 宿主请求。
 */
function anchorRequestOf(path: string, anchor: RunEditorAnchor): LaunchAnchorRequest {
  return {
    file: path.replaceAll('\\', '/'),
    want: anchor.kind,
    ...(anchor.mainClass === undefined ? {} : { mainClass: anchor.mainClass }),
    ...(anchor.script === undefined ? {} : { script: anchor.script }),
  }
}

/**
 * 同一锚点的**全部**配置。
 *
 * 为什么不是 `find` 第一条：一个文件可以有两个 main（或同时有脚本），同锚点
 * 也可能有多条配置（例如先在没有 pom 时建过一条 `via:'source'`，后来工作区加了
 * pom 又建了一条 `via:'java'`）。只看第一条会把「真正在跑的那条」判错，热更新
 * 入口跟着错。
 *
 * @param sessionId - 会话。
 * @param path - 工作区相对路径。
 * @param anchor - 锚点。
 * @returns 匹配的配置（配置列表顺序）。
 */
function anchoredConfigsOf(
  sessionId: string,
  path: string,
  anchor: RunEditorAnchor,
): readonly LaunchConfig[] {
  return configsForFile(sessionId, [], path).filter((config) => {
    const saved = config.anchor
    if (saved === undefined) return false
    if (anchor.mainClass !== undefined) return saved.mainClass === anchor.mainClass
    if (anchor.script !== undefined) return saved.script === anchor.script
    return saved.mainClass === undefined && saved.script === undefined
  })
}

/**
 * 这些配置里**最近启动**的在跑实例。
 * @param configs - 同一锚点的配置。
 * @param sessionId - 会话。
 * @returns run 记录；没有运行中的实例时为 undefined。
 */
function latestLiveRunOf(
  configs: readonly LaunchConfig[],
  sessionId: string,
): RunRecord | undefined {
  if (configs.length === 0) return undefined
  const ids = new Set(configs.map((config) => config.id))
  const candidates = liveRunsOf(sessionId).filter(
    (run) => run.configId !== undefined && ids.has(run.configId) && LIVE_RUN_STATUSES.has(run.status),
  )
  // 最近启动的优先（`startedAt` 相等时用 id 兜底，保证稳定）。
  candidates.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id))
  return candidates[0]
}

/**
 * 这条锚点对应的配置「能不能调试」（同步）。
 *
 * 配置可能还没加载过（用户只在编辑器里点菜单）：这里触发一次加载，本次按现有
 * 缓存判 —— 下一次弹菜单就有准确结果。
 *
 * 判据**只读宿主给的 `capability.debug`**（ADR-0014）：不再按 `run.via` /
 * `fallback` 推导，也不再需要运行配置模板列表。
 *
 * ★ 锚点还没有落盘配置时**能力未知**：保持今天的乐观行为 —— Java 锚点先把调试
 *   入口给出来（配置一旦建出来，下一次弹菜单立刻按宿主的真实能力判）；非 Java
 *   锚点本来就没有 JDWP，保持不出现。
 *
 * 同锚点有多条配置时按**在跑的那条**判（与运行页一致），没有实例才用第一条。
 *
 * @param sessionId - 会话。
 * @param path - 工作区相对路径。
 * @param anchor - 锚点。
 * @returns 可调试性 + 不可用原因。
 */
function debugSupportForAnchor(
  sessionId: string,
  path: string,
  anchor: RunEditorAnchor,
): RunEditorDebugSupport {
  ensureLaunchConfigs(sessionId)
  const configs = anchoredConfigsOf(sessionId, path, anchor)
  if (configs.length === 0) {
    /*
     * 还没有落盘配置：只有「provider 保证产出可调试配置」的锚点才乐观。
     * - java：JDI 内置适配器；
     * - vue：`.vue` 锚点材质化成 `vue-dev`（浏览器目标，调试就是它存在的理由）。
     * 其它种类第一次点不被挡的是「运行」（gutter 本来就是建配置入口），调试
     * 等配置建出来、按宿主给的能力判。
     */
    return { supported: anchor.kind === 'java' || anchor.kind === 'vue' }
  }
  const live = latestLiveRunOf(configs, sessionId)
  const config = configs.find((candidate) => candidate.id === live?.configId) ?? configs[0]
  /*
   * 锚点说它是 Vue dev（`vue`），但复用到的还是旧的 npm-script 配置：宿主会在下一次
   * 创建/复用时把它原地升级成 `vue-dev`。菜单先按「将要升级」乐观显示调试项，否则
   * 用户要先点一次运行、再重开菜单才看得到调试。
   */
  if (anchor.kind === 'vue' && !configs.some((candidate) => candidate.kind === 'vue-dev')) {
    return { supported: true }
  }
  return config === undefined ? { supported: false } : debugSupportOf(config)
}

/**
 * 这条锚点对应的配置「能不能运行」（同步）。
 *
 * 与 {@link debugSupportForAnchor} 同一条路（配置可能还没加载过，这里触发一次
 * 加载、本次按现有缓存判）；同锚点有多条配置时按**在跑的那条**判，与运行页 /
 * 调试入口保持一致。
 *
 * 判据**只读宿主给的 `capability.run`**（ADR-0014）：不再按 `run.via` / argv
 * 推导；契约缺字段时由能力映射给「不可用 + 运行组件需要升级」。
 *
 * ★ 锚点还没有落盘配置时**保持乐观**（`supported: true`）：gutter 就是建配置
 *   入口，第一次点 ▶ 不该被挡。配置一旦建出来，下一次弹菜单立刻按真实能力判。
 *
 * @param sessionId - 会话。
 * @param path - 工作区相对路径。
 * @param anchor - 锚点。
 * @returns 可运行性 + 不可用原因。
 */
function runSupportForAnchor(
  sessionId: string,
  path: string,
  anchor: RunEditorAnchor,
): RunEditorRunSupport {
  ensureLaunchConfigs(sessionId)
  const configs = anchoredConfigsOf(sessionId, path, anchor)
  if (configs.length === 0) return { supported: true }
  const live = latestLiveRunOf(configs, sessionId)
  const config = configs.find((candidate) => candidate.id === live?.configId) ?? configs[0]
  // 理论上 config 一定在（上面刚确认列表非空）；沿用 debug 的防御写法：
  // 万一取不到就不许乐观 —— 走能力映射给「不可用 + 升级」。
  return capabilitySupportOf(config?.capability?.run)
}

/**
 * 建配置（同锚点复用）后按模式启动。
 * @param sessionId - 会话。
 * @param path - 工作区相对路径。
 * @param anchor - 锚点（宿主会拿磁盘重新核对）。
 * @param mode - 启动模式（`run` / `debug`）。
 * @returns 结果。
 */
async function launchFromAnchor(
  sessionId: string,
  path: string,
  anchor: RunEditorAnchor,
  mode: RunEditorMode,
): Promise<RunEditorOutcome> {
  const client = runsClient()
  if (client === undefined) return { ok: false, reason: t('panel.clientConnectedHost') }

  const created = await client.runs.launchCreateFromAnchor(sessionId, anchorRequestOf(path, anchor))
  if (!created.ok) return { ok: false, reason: created.error.message }
  if (created.value.config === undefined) {
    return { ok: false, reason: created.value.reason ?? 'the run configuration could not be created' }
  }
  // 面板上要立刻能看到这条新配置（它可能刚刚被建出来）
  refreshLaunchConfigs(sessionId)

  // ADR-0006：gutter 是一个独立入口，来源要标成 gutter（不是运行页）。
  // 与运行页的 `actions.run(id, mode)` 走**同一个** `launchConfiguredRun`。
  const started = await launchConfiguredRun(sessionId, created.value.config.id, mode, { source: 'gutter' })
  if (!started.ok) {
    return {
      ok: false,
      ...(started.reason === undefined ? {} : { reason: started.reason }),
      // 票 01：失败已经落在目标窗口的控制台正文里，编辑器不再重复提示。
      ...(started.windowId === undefined ? {} : { windowId: started.windowId }),
    }
  }
  return { ok: true }
}

/**
 * 文件插件拿到的单例。
 */
export const runEditorApi: RunEditorApi = {
  configuredLines(sessionId, path): readonly number[] {
    return configuredLinesOf(sessionId, path)
  },
  anchors(_sessionId, path, text): readonly RunAnchorMark[] {
    return runAnchorDetectors.detect({ file: path, text })
  },
  async run(sessionId, path, anchor): Promise<RunEditorOutcome> {
    return launchFromAnchor(sessionId, path, anchor, 'run')
  },
  async launch(sessionId, path, anchor, mode): Promise<RunEditorOutcome> {
    return launchFromAnchor(sessionId, path, anchor, mode)
  },
  debugSupport(sessionId, path, anchor): RunEditorDebugSupport {
    return debugSupportForAnchor(sessionId, path, anchor)
  },
  runSupport(sessionId, path, anchor): RunEditorRunSupport {
    return runSupportForAnchor(sessionId, path, anchor)
  },
  openConfig(sessionId, path, anchor): void {
    const client = runsClient()
    if (client === undefined) {
      // 同步抛：files 侧 `openConfigFor` 把它显示成编辑器提示（异步失败只能进面板）。
      throw new Error(t('panel.clientConnectedHost'))
    }
    // 用户点这一项就是要看表单：先把右侧 IDE 面板打开并切到「运行」页（否则
    // 面板若停在 Git 等页，运行页不会挂载，编辑器请求的弹窗就没人消费），
    // 不要等宿主往返回来才动界面。
    openDevPanel(sessionId)
    void client.runs
      .launchCreateFromAnchor(sessionId, anchorRequestOf(path, anchor))
      .then((created) => {
        if (!created.ok) {
          reportLaunchError(sessionId, created.error.message)
          // 宿主给的原因本身就是给人看的一句话（英文原文），直接转给通知面。
          notifyUser(created.error.message)
          console.warn(`[devtools-runs] openConfig failed: ${created.error.message}`)
          return
        }
        const config = created.value.config
        if (config === undefined) {
          const reason = created.value.reason ?? 'the run configuration could not be created'
          reportLaunchError(sessionId, reason)
          notifyUser(reason)
          console.warn(`[devtools-runs] openConfig failed: ${reason}`)
          return
        }
        // 面板列表刷新 + 共享上下文选中它（运行页运行条/高亮跟着走）。
        refreshLaunchConfigs(sessionId)
        selectRunConfigShared(sessionId, config.id)
        // 请求运行页用**既有表单**打开编辑态（面板还没挂载时会留着，见 config-editor.ts）。
        requestRunConfigEdit(sessionId, config)
      })
      .catch((cause: unknown) => {
        const reason = cause instanceof Error ? cause.message : String(cause)
        reportLaunchError(sessionId, reason)
        notifyUser(reason)
        console.warn(`[devtools-runs] openConfig threw: ${reason}`)
      })
  },
  subscribe(sessionId, listener): () => void {
    /*
     * 菜单里的「调试」要同步回答"这个锚点有没有正在跑的实例"（同锚点多条配置时
     * 按在跑的那条读能力），所以编辑器挂载期间**持有一条 runs/live 引用**（面板
     * 没开时也有热缓存帧）；卸载时还回去（最后一个引用释放才关流，见 live-store.ts）。
     *
     * ★ 流订阅失败不能把编辑器拖下水：gutter 扩展在 `subscribe()` 里初始化，
     *   这里抛错会让整个 CodeMirror 扩展装不上。失败就当没有缓存（退回按第一条
     *   配置判能力）。
     */
    let releaseLive = (): void => undefined
    try {
      releaseLive = ensureLiveRuns(sessionId)
    } catch (cause) {
      console.warn(`[devtools-runs] live stream unavailable for the gutter menu: ${String(cause)}`)
    }
    const off = subscribeLaunchConfigs(sessionId, listener)
    // detector 注册 / 注销（插件晚加载、被停用）也要让已挂载的 gutter 重画。
    const offAnchors = runAnchorDetectors.subscribe(listener)
    return () => {
      offAnchors()
      off()
      releaseLive()
    }
  },
}
