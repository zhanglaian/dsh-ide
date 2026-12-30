/**
 * **Maven 工具动作**（票 05 / ADR-0006）：Maven 执行作为第一个「非运行核心」的
 * 工具接入工作台工具动作注册表。
 *
 * ## 这个模块存在的理由
 *
 * 票 04 之后「服务」面板是唯一的运行视图，但 Maven 工具窗仍然自己一套按钮 +
 * 自己一套执行记录。票 05 要求：
 *
 * 1. Maven 工具窗把「执行」注册成一个**工具动作**（`{ id, paneId, title, icon,
 *    mode, execute }`），工作台在就注册、不在就静默跳过（动态 inject，见
 *    `index.tsx`）；
 * 2. 「服务」面板对 Maven 来源的实例**重跑**时调用同一个工具动作，并且必须重跑
 *    **同一次执行**（module / goals / profiles），不能看到什么就跑什么；
 * 3. 工具窗的「执行」与工具动作**共用同一条启动链路**（{@link executeMavenSelection}），
 *    执行记录的权威来源只有宿主一份（`devtoolsMaven/mavenExecutions`）；执行状态
 *    与取消都在「构建」窗，工具窗不跟踪。
 *
 * ## 为什么选择「按上下文 runId 精确重跑」
 *
 * 工具动作的 `execute(ctx)` 契约只有一个参数（上下文），没有「参数」通道，而
 * 票 05 又不许改工作台契约。所以重跑语义定成：
 *
 * - **调用时上下文里选中的 runId 命中一条 Maven 执行记录** → 重跑那条记录
 *   （精确：module / goals / profiles 全来自记录）；
 * - 上下文里没有选中的 run（例如将来从 `＋` 菜单直接执行）→ 跑 Maven 页当前
 *   选中的 module / goal / profiles（这就是「执行」按钮的语义）；
 * - 有 runId 但记录找不到（宿主重启 / 不是本工作区 / 不是 Maven 起的）→
 *   **抛可读错误**，绝不退回「当前选中」去跑一个别的配置。
 *
 * 「服务」面板在调用动作前会先把该实例写进共享上下文，所以这条链路是可预期的。
 *
 * ## 执行成功后去哪：**构建**窗，不是服务窗（二轮票 05）
 *
 * 窗口归属（ADR-0011）规定「Maven 工具窗 / `maven.execute` 发起的实例 → 构建窗」。
 * 但票 05 的旧实现在执行成功后紧接着调 `devtoolsWorkbench.reveal()` —— 它的契约
 * 是「打开**服务**面板并在上下文里选中实例」，回答的是「这条实例在服务树里的
 * 哪儿」，不是「构建输出在哪儿」。于是刚被打开的构建窗又被服务窗顶掉，用户眼里
 * 就是「执行完不知道跑哪去了」。
 *
 * 现在成功路径改走**用户动作开窗**：`openWindow(sessionId, 'build', 'user')`
 * （runs 桥的 `requestWindowOpen(..., 'user')` / `openWindowShared` 底下调的就是
 * 这个工作台服务方法；lang-java 跨 bundle 不能 import runs 客户端，所以直接调
 * 同一层服务，不新造机制），并把这个窗口的选中槽位切到刚起的这次执行。
 * 失败且没有实例的路径**不动窗口**：错误继续走面板 notice / 工具动作 reject 的
 * 既有通道（不为显示错误而开窗）。
 */
import type { MavenExecution } from '../contract.js'
import { IconMaven, type JavaGlyphProps } from './icons.js'
import { t } from './locale/index.js'
import { mavenClient } from './remote.js'

/** 工具动作归属的开发面板页 id（与 `index.tsx` 注册的 `maven` 页一致）。 */
export const MAVEN_ACTION_PANE_ID = 'maven'

/** Maven「执行」工具动作的稳定 id（跨 bundle 契约串：runs 客户端按它查找）。 */
export const MAVEN_EXECUTE_ACTION_ID = 'maven.execute'

/** Maven 页当前选中、可供工具动作执行的一次构建。 */
export interface MavenSelection {
  /** 工作区相对模块目录（空串 = 根）。 */
  readonly moduleDir: string
  /** 目标（phase / 插件目标；含 `-DskipTests` 之类的附加参数）。 */
  readonly goals: readonly string[]
  /** 激活的 profile。 */
  readonly profiles: readonly string[]
}

/** 空选择（引用稳定：面板没加载完时工具动作读到它）。 */
export const EMPTY_MAVEN_SELECTION: MavenSelection = Object.freeze({ moduleDir: '', goals: [], profiles: [] })

/** 当前选择（面板写、工具动作读）。 */
let selection: MavenSelection = EMPTY_MAVEN_SELECTION

/**
 * 已装上的工作台服务面（动作注册表 + 用户动作开窗 + 槽位记忆，全部可选）。
 *
 * ★ 这里**故意不再声明 `reveal`**：它的契约是「打开服务窗口 + 选中实例」，是
 * 「去服务树里找这条实例」的意思，不是「看这次构建的输出」。Maven 工具窗执行按
 * ADR-0011 归属构建窗，所以成功路径只走用户动作开窗（见 {@link focusMavenBuild}）。
 *
 * 结构声明、全部可选：旧版工作台没有某个成员时静默降级。
 */
interface MavenWorkbenchFace extends MavenToolActionWorkbenchFace {
  /**
   * 按**触发原因**打开并激活底部窗口（工作台二轮票 03，spec §D）。
   *
   * runs 桥的 `requestWindowOpen(..., 'user')` / `openWindowShared` 就是它的
   * 薄包装；旧版工作台没有该成员时降级到 `openPane`。
   */
  openWindow?(sessionId: string | undefined, paneId: string, trigger: 'user' | 'background'): boolean
  /** 旧版工作台的「打开并激活」入口（`openWindow` 的降级；语义本来就是开+激活）。 */
  openPane?(paneId: string): void
  /** 记住窗口选中的控制台槽位（开窗后窗口头/控制台第一次渲染就选中这次执行）。 */
  selectWindowSlot?(sessionId: string, paneId: string, slotKey: string | undefined): void
  /** 在会话上下文里选中运行实例（**不打开**任何窗口；保留 `reveal` 的选择语义）。 */
  selectRun?(sessionId: string, runId: string | undefined): unknown
}

/** 当前工作台（没装时为 undefined）。 */
let installedWorkbench: MavenWorkbenchFace | undefined

/**
 * 写当前选择（Maven 页在 module / goal / profiles / skipTests 变化时调用）。
 *
 * 值相同就保持引用稳定（避免无意义的通知）。
 * @param next - 新选择。
 * @returns 写入后的选择。
 */
export function setMavenSelection(next: MavenSelection): MavenSelection {
  const same =
    selection.moduleDir === next.moduleDir &&
    selection.goals.length === next.goals.length &&
    selection.goals.every((goal, index) => goal === next.goals[index]) &&
    selection.profiles.length === next.profiles.length &&
    selection.profiles.every((profile, index) => profile === next.profiles[index])
  if (same) return selection
  selection = Object.freeze({
    moduleDir: next.moduleDir,
    goals: Object.freeze([...next.goals]),
    profiles: Object.freeze([...next.profiles]),
  })
  return selection
}

/**
 * 读当前选择（工具动作在上下文没有 runId 时用它）。
 * @returns 当前选择（引用稳定）。
 */
export function mavenSelectionSnapshot(): MavenSelection {
  return selection
}

/** 一次 Maven 执行的客户端结果（工具窗与工具动作共用）。 */
export interface MavenRunOutcome {
  readonly ok: boolean
  /** 失败原因（人话）。 */
  readonly reason?: string | undefined
  /** 成功时宿主分配的 run id。 */
  readonly runId?: string | undefined
  /** 这次执行的目标（重跑/日志用）。 */
  readonly goals: readonly string[]
  /** 这次执行的模块（重跑/日志用）。 */
  readonly moduleDir: string
}

/**
 * **唯一**的 Maven 启动链路（Maven 页「执行」与工具动作都走这里）。
 *
 * 调用 `devtoolsMaven/mavenRun`（宿主 `MavenService.mavenRun` → 控制器 →
 * `RunsService.start`，来源由控制器显式带 `{ source: 'maven', label }`）。
 * 绝不在这里拼 argv / 起进程 —— 启动语义只有宿主一份。
 *
 * @param sessionId - 会话 id（网关换成工作区作用域）。
 * @param input - 要执行的 module / goals / profiles。
 * @returns 结果（失败可读；不抛）。
 */
export async function executeMavenSelection(
  sessionId: string,
  input: MavenSelection,
): Promise<MavenRunOutcome> {
  const goals = [...input.goals]
  const moduleDir = input.moduleDir
  const failure = (reason: string): MavenRunOutcome => ({ ok: false, reason, goals, moduleDir })

  const client = mavenClient()
  if (client === undefined) {
    return failure(t('panel.clientConnectedHost'))
  }
  try {
    const result = await client.devtoolsMaven.mavenRun(sessionId, moduleDir, goals, [...input.profiles])
    if (!result.ok) {
      return failure(t('maven.failed', { p1: result.error.message }))
    }
    if (!result.value.ok) {
      return failure(t('maven.failed', { p1: result.value.reason ?? '?' }))
    }
    const run = result.value.run
    const runId =
      typeof run === 'object' && run !== null && 'id' in run && typeof (run as { id: unknown }).id === 'string'
        ? (run as { id: string }).id
        : undefined
    const outcome: MavenRunOutcome = {
      ok: true,
      goals,
      moduleDir,
      ...(runId === undefined ? {} : { runId }),
    }
    // ADR-0011 / spec §D：Maven 工具窗执行是**用户动作**，落点是「构建」窗。
    // 没有 run id（旧宿主只回 ok）时不猜窗口，失败路径同理（见文件头）。
    if (runId !== undefined) focusMavenBuild(sessionId, runId, run, moduleDir)
    return outcome
  } catch (cause) {
    return failure(cause instanceof Error ? cause.message : String(cause))
  }
}

/** 工具动作执行时拿到的上下文（工作台契约的结构子集）。 */
export interface MavenToolActionContext {
  /** 发起调用的会话（有值）。 */
  readonly sessionId: string
  /** 调用那一刻的开发上下文（本模块只用 `runId` 判断「重跑哪一次执行」）。 */
  readonly context: { readonly runId?: string | undefined }
}

/** 工具动作的图标（自绘字形，`{ size, className }`，跨 bundle 按结构兼容）。 */
export type MavenToolActionIcon = (props: JavaGlyphProps) => unknown

/** 注册到工作台的 Maven 工具动作（工作台 `ToolAction` 的结构子集）。 */
export interface MavenToolAction {
  readonly id: string
  readonly paneId: string
  readonly title: () => string
  readonly icon: MavenToolActionIcon
  readonly mode: 'run'
  readonly execute: (context: MavenToolActionContext) => Promise<void>
}

/**
 * 执行「工具动作」语义的 Maven 执行。
 *
 * - 上下文里选中了运行实例 → **精确重跑**它的执行记录（module / goals /
 *   profiles 全来自记录；记录不在就抛可读错误，绝不跑别的配置）；
 * - 没选中实例 → 跑 Maven 页当前选择（就是「执行」按钮的语义）。
 *
 * 失败时**抛错**（`invokeToolAction` 会把拒绝原样交给调用方 → 服务窗口
 * 显示原因），成功时 resolve。
 *
 * @param sessionId - 会话 id。
 * @param runId - 调用上下文的 `runId`（可没有）。
 */
export async function executeMavenAction(sessionId: string, runId: string | undefined): Promise<void> {
  const client = mavenClient()
  if (client === undefined) throw new Error(t('panel.clientConnectedHost'))

  if (runId !== undefined) {
    const executions = await client.devtoolsMaven.mavenExecutions(sessionId)
    if (!executions.ok) throw new Error(t('maven.failed', { p1: executions.error.message }))
    const record: MavenExecution | undefined = executions.value.find((item) => item.runId === runId)
    if (record === undefined) {
      // ★ 不退回「当前选中」：那会静默跑一个不同的配置，正是票面禁止的行为。
      throw new Error(t('action.replayMissing'))
    }
    const outcome = await executeMavenSelection(sessionId, {
      moduleDir: record.moduleDir,
      goals: [...record.goals],
      profiles: [...(record.profiles ?? [])],
    })
    if (!outcome.ok) throw new Error(outcome.reason ?? t('action.executeFailed'))
    return
  }

  const current = selection
  if (current.goals.length === 0) throw new Error(t('action.noGoal'))
  const outcome = await executeMavenSelection(sessionId, current)
  if (!outcome.ok) throw new Error(outcome.reason ?? t('action.executeFailed'))
}

/** 注册工具动作所需的工作台能力（结构子集；`index.tsx` 动态 inject 拿到）。 */
export interface MavenToolActionWorkbenchFace {
  registerToolAction(action: MavenToolAction): () => void
}

/** Maven「执行」工具动作（注册到工作台的那一个）。 */
export const MAVEN_EXECUTE_TOOL_ACTION: MavenToolAction = {
  id: MAVEN_EXECUTE_ACTION_ID,
  paneId: MAVEN_ACTION_PANE_ID,
  title: () => t('action.execute'),
  icon: IconMaven,
  mode: 'run',
  execute: (context) => executeMavenAction(context.sessionId, context.context.runId),
}

/** 构建窗的窗口 id（跨 bundle 契约串，与工作台 `WINDOW_TAB_IDS` / runs 路由一致）。 */
const BUILD_WINDOW_ID = 'build'

/** `mavenRun` 返回的 run 记录里本模块用到的结构子集（跨 bundle 只按结构读）。 */
interface MavenRunShape {
  readonly configId?: unknown
  readonly kind?: unknown
  readonly module?: unknown
  readonly entryPoint?: unknown
}

/**
 * 这次执行落在构建窗的哪个槽位。
 *
 * 规则与 runs `routing.ts` 的 `slotKeyOf` **逐字一致**（有运行配置 →
 * `config:<id>`，否则 → `kind:module:entryPoint`）。为什么在 lang-java 里重抄这
 * 三行：槽位键是跨 bundle 的**字符串契约**，而 lang-java 不能 import runs 的
 * 客户端 bundle。这里写它的目的只有一个 —— 开窗瞬间窗口头/控制台就指向刚起的
 * 这次执行，不用等 `runs/live` 下一帧（否则会先闪一下旧构建）。runs 侧随后在
 * `routeLaunchedRun` 里写的是同一个值，幂等、不打架。
 *
 * @param run - `mavenRun` 返回的 run 记录（可能缺字段）。
 * @param moduleDir - 本次执行的模块目录（记录里没有 `module` 时兜底）。
 * @returns 槽位键（非空）。
 */
function mavenSlotKeyOf(run: unknown, moduleDir: string): string {
  const shape: MavenRunShape = typeof run === 'object' && run !== null ? (run as MavenRunShape) : {}
  const configId =
    typeof shape.configId === 'string' && shape.configId !== '' ? shape.configId : undefined
  if (configId !== undefined) return `config:${configId}`
  // Maven 控制器固定带 `kind: 'maven'`；缺失时按我们的已知事实兜底。
  const kind = typeof shape.kind === 'string' && shape.kind !== '' ? shape.kind : 'maven'
  const module = typeof shape.module === 'string' ? shape.module : moduleDir
  const entryPoint = typeof shape.entryPoint === 'string' ? shape.entryPoint : ''
  return `${kind}:${module}:${entryPoint}`
}

/**
 * 执行成功后把用户带到「构建」窗，并选中这次执行的槽位（二轮票 05）。
 *
 * ## 为什么不再用 `reveal`
 *
 * `reveal` 的契约是「打开**服务**面板 + 在会话上下文里选中实例」—— 它回答的是
 * 「这条实例在服务树里的哪儿」，不是「构建输出在哪儿」。Maven 工具窗执行按
 * ADR-0011 归属「构建」窗；成功后紧接着 reveal 会把刚开的构建窗顶掉、把焦点
 * 拽去服务窗（真机表现：执行完不知道跑哪去了）。这里只改 Maven 执行这一个
 * 调用方，`reveal` 对 runs 的其它调用方契约不变。
 *
 * ## 用的是哪条开窗路径
 *
 * `devtoolsWorkbench.openWindow(sessionId, 'build', 'user')` —— runs 桥的
 * `requestWindowOpen(..., 'user')` / `openWindowShared` 就是调它（桥只是这个
 * 服务方法的薄包装 + 旧版降级）。lang-java 跨 bundle 不能 import runs 客户端，
 * 只能走工作台服务面，所以这里直接调同一个既有方法，**不新造第三套机制**。
 * 触发原因是调用方的事实：Maven 工具窗执行 = 用户动作（spec §D）。
 *
 * - 旧版工作台没有 `openWindow`（但有 `openPane`，语义就是"打开并激活"）→ 降级；
 * - 两者都没有 → 静默（工作台缺席时 Maven 窗照常可用）；
 * - 跳转抛错 → `console.warn`，绝不把"进程已经起来了"变成异常（与 reveal 同约定）。
 *
 * ★ 失败且没有实例的路径**不调这里**：错误继续走面板 notice / 工具动作 reject
 * 的既有通道，不为显示错误而开窗。
 *
 * @param sessionId - 会话 id。
 * @param runId - 新实例 id。
 * @param run - `mavenRun` 返回的 run 记录（算槽位键用）。
 * @param moduleDir - 本次执行的模块目录（记录缺字段时兜底）。
 */
function focusMavenBuild(sessionId: string, runId: string, run: unknown, moduleDir: string): void {
  const face = installedWorkbench
  if (face === undefined) return
  try {
    // 先记住槽位再开窗：窗口/控制台第一次渲染就选中这次执行，不闪旧构建。
    face.selectWindowSlot?.(sessionId, BUILD_WINDOW_ID, mavenSlotKeyOf(run, moduleDir))
    // 保留 reveal 的「选中实例」语义（服务窗口晚打开时读到的仍是这次执行），
    // 但开哪个窗口由用户动作决定 —— 这里只写上下文，不打开服务窗。
    face.selectRun?.(sessionId, runId)
  } catch (cause) {
    console.warn(
      `[devtools-lang-java] selecting the maven build slot failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  try {
    if (typeof face.openWindow === 'function') {
      // 与 runs 桥的 requestWindowOpen(..., 'user') 相同：开窗 + 激活 + 清关闭抑制。
      face.openWindow(sessionId, BUILD_WINDOW_ID, 'user')
      return
    }
    // 旧版工作台：openPane 的语义本来就是"打开并激活"。
    face.openPane?.(BUILD_WINDOW_ID)
  } catch (cause) {
    // 契约同 reveal：界面跳转失败不能把"实例已经起来了"变成异常。
    console.warn(
      `[devtools-lang-java] focusing the maven build window threw: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}

/**
 * 装上工作台服务面：注册 Maven 工具动作 + 记住开窗/槽位能力（票 05 / 二轮票 05）。
 *
 * 注册/注销都放在 `index.tsx` 的 `withWorkbench.effect(...)` 里：工作台服务
 * 卸载时动作一起消失，Maven 工具窗本身照常可用。
 *
 * @param workbench - `devtoolsWorkbench` 服务（可能是旧版 / 不完整）。
 * @returns 注销函数（工作台不可用时是空函数）。
 */
export function installMavenToolAction(workbench: unknown): () => void {
  if (typeof workbench !== 'object' || workbench === null) return () => undefined
  const face = workbench as Partial<MavenWorkbenchFace>
  if (typeof face.registerToolAction !== 'function') return () => undefined
  installedWorkbench = face as MavenWorkbenchFace
  const offAction = face.registerToolAction(MAVEN_EXECUTE_TOOL_ACTION)
  return () => {
    offAction()
    if (installedWorkbench === face) installedWorkbench = undefined
  }
}

/** 只有测试用：清空选择与工作台引用。 */
export function resetMavenActionState(): void {
  selection = EMPTY_MAVEN_SELECTION
  installedWorkbench = undefined
}
