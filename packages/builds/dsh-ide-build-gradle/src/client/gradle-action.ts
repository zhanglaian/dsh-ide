/**
 * **Gradle 工具动作**（票 05 / ADR-0006）：Gradle 执行作为工具接入工作台的工具动作
 * 注册表，并让「服务」面板能对 Gradle 来源的实例**精确重跑**。
 *
 * ## 这个模块存在的理由
 *
 * 票 04 之后「服务」面板是唯一的运行视图，但 Gradle 工具窗仍然自己一套按钮 +
 * 自己一套启动路径。票 05 要求：
 *
 * 1. Gradle 工具窗把「执行」注册成一个**工具动作**（`{ id, paneId, title, icon,
 *    mode, execute }`），工作台在就注册、不在就静默跳过（动态 inject，见
 *    `index.tsx`）；
 * 2. 「服务」面板对 Gradle 来源的实例**重跑**时调用同一个工具动作，并且必须重跑
 *    **同一次执行**（project + tasks），不能看到什么就跑什么；
 * 3. 工具窗的「执行」与工具动作**共用同一条启动链路**（{@link executeGradleSelection}），
 *    启动语义仍然只有宿主一份（`devtoolsGradle/gradleRun`）。
 *
 * ## 为什么选择「按上下文 runId 精确重跑」
 *
 * 工具动作的 `execute(ctx)` 契约只有一个参数（上下文），没有「参数」通道。所以
 * 重跑语义定成：
 *
 * - **调用时上下文里选中的 runId 命中一条 Gradle 执行记录** → 重跑那条记录
 *   （project + tasks 全来自记录，见下面的「记录从哪来」）；
 * - 上下文里没有选中的 run（例如将来从 `＋` 菜单直接执行）→ 跑 Gradle 页当前
 *   选中的 project / task（这就是「执行」按钮的语义，由面板写入本模块的选择 store）；
 * - 有 runId 但记录找不到（宿主重启 / 不是本工作区 / 不是 Gradle 起的）→
 *   **抛可读错误**，绝不退回「当前选中」去跑一个别的任务。
 *
 * 「服务」面板在调用动作前会先把该实例写进共享上下文，所以这条链路是可预期的。
 *
 * ## 记录从哪来（为什么读 runs 的列表，而不是新加 Gradle 端点）
 *
 * Maven 有自己的执行记录端点；Gradle 的启动走 core 的 `start()`，run 记录本身
 * 就是唯一真值（`kind: 'gradle'`、`origin.source: 'gradle'`，`module` 是项目路径，
 * `argv` 里是宿主规范化过的任务路径）。所以这里按 runId 从 `runs.list` 取记录，
 * 不复制一份执行历史、也不给 core 加 Gradle 词汇。跨 bundle 只按结构读 `remote.runs`
 * 服务（getter 由 `index.tsx` 安装），runs 缺席 / 旧宿主时按「查不到」处理。
 *
 * ## 执行成功后去哪：**构建**窗
 *
 * 窗口归属（ADR-0011）规定 Gradle 工具窗 / `gradle.execute` 发起的实例 → 构建窗。
 * 成功且拿到 run id 时以**用户动作** `openWindow(sessionId, 'build', 'user')` 开窗，
 * 并先把窗口槽位切到这次执行（与 runs `routing.slotKeyOf` 同一规则）；失败且没有
 * 实例的路径**不动窗口**：错误继续走面板 notice / 工具动作 reject 的既有通道。
 */
import { IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { t } from './locale/index.js'
import { gradleClient } from './remote.js'

/** 工具动作归属的开发面板页 id（与 `index.tsx` 注册的 `gradle` 页一致）。 */
export const GRADLE_ACTION_PANE_ID = 'gradle'

/** Gradle「执行」工具动作的稳定 id（跨 bundle 契约串：runs 客户端按它查找）。 */
export const GRADLE_EXECUTE_ACTION_ID = 'gradle.execute'

/** Gradle 页当前选中、可供工具动作执行的一次任务执行。 */
export interface GradleSelection {
  /** 项目路径（`''` 根项目 / `:app`）。 */
  readonly projectPath: string
  /** 任务名（不含项目前缀；宿主会拼成完整任务路径）。 */
  readonly tasks: readonly string[]
}

/** 空选择（引用稳定：面板没加载完时工具动作读到它）。 */
export const EMPTY_GRADLE_SELECTION: GradleSelection = Object.freeze({ projectPath: '', tasks: [] })

/** 当前选择（面板写、工具动作读）。 */
let selection: GradleSelection = EMPTY_GRADLE_SELECTION

/**
 * 冻结一份选择（外部拿到后不会被后续写入改掉）。
 * @param next - 新选择。
 * @returns 冻结副本。
 */
function freezeSelection(next: GradleSelection): GradleSelection {
  return Object.freeze({
    projectPath: next.projectPath,
    tasks: Object.freeze([...next.tasks]),
  })
}

/**
 * 写当前选择（Gradle 页在任务选择 / Options 变化时调用）。
 *
 * 值相同就保持引用稳定（避免无意义的通知 / 重渲染）。
 * @param next - 新选择。
 * @returns 写入后的选择。
 */
export function setGradleSelection(next: GradleSelection): GradleSelection {
  const same =
    selection.projectPath === next.projectPath &&
    selection.tasks.length === next.tasks.length &&
    selection.tasks.every((task, index) => task === next.tasks[index])
  if (same) return selection
  selection = freezeSelection(next)
  return selection
}

/**
 * 读当前选择（工具动作在上下文没有 runId 时用它）。
 * @returns 当前选择（引用稳定）。
 */
export function gradleSelectionSnapshot(): GradleSelection {
  return selection
}

/** 一次 Gradle 执行的客户端结果（工具窗与工具动作共用）。 */
export interface GradleRunOutcome {
  readonly ok: boolean
  /** 失败原因（人话）。 */
  readonly reason?: string | undefined
  /** 成功时宿主分配的 run id。 */
  readonly runId?: string | undefined
  /** 这次执行的项目路径（提示文案用）。 */
  readonly projectPath: string
  /** 这次执行的任务（提示文案用）。 */
  readonly tasks: readonly string[]
}

/**
 * 已装上的工作台服务面（动作注册表 + 用户动作开窗 + 槽位记忆，全部可选）。
 * 结构声明、全部可选：旧版工作台没有某个成员时静默降级。
 */
interface GradleWorkbenchFace extends GradleToolActionWorkbenchFace {
  /** 按**触发原因**打开并激活底部窗口（工作台二轮票 03，spec §D）。 */
  openWindow?(sessionId: string | undefined, paneId: string, trigger: 'user' | 'background'): boolean
  /** 旧版工作台的「打开并激活」入口（`openWindow` 的降级）。 */
  openPane?(paneId: string): void
  /** 记住窗口选中的控制台槽位（开窗后窗口头/控制台第一次渲染就选中这次执行）。 */
  selectWindowSlot?(sessionId: string, paneId: string, slotKey: string | undefined): void
  /** 在会话上下文里选中运行实例（**不打开**任何窗口）。 */
  selectRun?(sessionId: string, runId: string | undefined): unknown
}

/** 当前工作台（没装时为 undefined）。 */
let installedWorkbench: GradleWorkbenchFace | undefined

/** `runs.list` 返回的一条记录里本模块用到的结构子集（跨 bundle 不 import runs 类型）。 */
export interface GradleRunRecordFace {
  readonly id: string
  readonly kind?: string | undefined
  readonly module?: string | undefined
  readonly argv?: readonly string[] | undefined
  readonly origin?: { readonly source?: string | undefined } | undefined
}

/**
 * `runs.list` 的结构子集（runs 客户端挂出来的命名空间服务；缺席 = 旧宿主 / 没装 runs）。
 */
export interface GradleRunsListFace {
  list(
    sessionId: string,
  ): Promise<
    | { readonly ok: true; readonly value: readonly GradleRunRecordFace[] }
    | { readonly ok: false; readonly error: { readonly message: string } }
  >
}

/** runs 列表面的 getter（runs 可能晚于本插件 apply）。 */
let runsListLookup: (() => GradleRunsListFace | undefined) | undefined

/**
 * 安装/卸载 runs 列表面的 getter。
 * @param next - getter；undefined = 卸载。
 */
export function installGradleRunsList(next: typeof runsListLookup): void {
  runsListLookup = next
}

/** 一次 Gradle 执行记录还原出来的执行参数。 */
interface GradleExecutionRecord {
  readonly projectPath: string
  readonly tasks: readonly string[]
}

/**
 * 从一条 run 记录还原「这次执行了什么」。
 *
 * 宿主 `gradleRun` 的 argv 形状固定为 `[命令, '--console=plain', ...任务路径]`，
 * 任务路径一律以 `:` 开头。因此过滤出 `:` 开头的 token 就是这次执行的任务，
 * 顺序也保持。
 * @param record - run 记录。
 * @returns 执行参数；不是 Gradle 执行时 undefined。
 */
function executionOfRecord(record: GradleRunRecordFace): GradleExecutionRecord | undefined {
  const gradleRun = record.kind === 'gradle' || record.origin?.source === 'gradle'
  if (!gradleRun) return undefined
  const tasks = (record.argv ?? []).filter((argument) => argument.startsWith(':') && argument.length > 1)
  if (tasks.length === 0) return undefined
  return { projectPath: typeof record.module === 'string' ? record.module : '', tasks }
}

/**
 * 按 runId 找一条 Gradle 执行记录。
 * @param sessionId - 会话 id（网关换成工作区作用域）。
 * @param runId - 上下文里的运行实例 id。
 * @returns 执行参数；找不到 / 读不了 / 不是 Gradle 执行时 undefined。
 */
async function findGradleExecution(
  sessionId: string,
  runId: string,
): Promise<GradleExecutionRecord | undefined> {
  const face = runsListLookup?.()
  if (face === undefined) return undefined
  try {
    const listed = await face.list(sessionId)
    if (!listed.ok) return undefined
    const record = listed.value.find((item) => item.id === runId)
    return record === undefined ? undefined : executionOfRecord(record)
  } catch {
    // 读记录失败（runs 卸载中 / 旧宿主）：按「查不到」处理，调用方给可读错误。
    return undefined
  }
}

/**
 * run 结果里本模块用到的结构子集（跨 bundle 只按结构读）。
 */
interface GradleRunShape {
  readonly id?: unknown
  readonly configId?: unknown
  readonly kind?: unknown
  readonly module?: unknown
  readonly entryPoint?: unknown
}

/**
 * 从 `gradleRun` 的返回里取 run id。
 * @param run - run 记录（可能缺字段）。
 * @returns run id；没有时 undefined。
 */
function runIdOf(run: unknown): string | undefined {
  const shape: GradleRunShape = typeof run === 'object' && run !== null ? (run as GradleRunShape) : {}
  return typeof shape.id === 'string' && shape.id !== '' ? shape.id : undefined
}

/**
 * 这次执行落在构建窗的哪个槽位。
 *
 * 规则与 runs `routing.ts` 的 `slotKeyOf` **逐字一致**（有运行配置 →
 * `config:<id>`，否则 → `kind:module:entryPoint`）。跨 bundle 不能 import runs 的
 * 客户端 bundle，槽位键是字符串契约，所以在这里重抄三行 —— 目的是开窗瞬间窗口/
 * 控制台就指向刚起的这次执行，不用等 `runs/live` 下一帧。runs 侧随后写的是同一个
 * 值，幂等、不打架。
 * @param run - `gradleRun` 返回的 run 记录（可能缺字段）。
 * @param projectPath - 本次执行的项目路径（记录里没有 `module` 时兜底）。
 * @returns 槽位键（非空）。
 */
function gradleSlotKeyOf(run: unknown, projectPath: string): string {
  const shape: GradleRunShape = typeof run === 'object' && run !== null ? (run as GradleRunShape) : {}
  if (typeof shape.configId === 'string' && shape.configId !== '') return `config:${shape.configId}`
  const kind = typeof shape.kind === 'string' && shape.kind !== '' ? shape.kind : 'gradle'
  const module = typeof shape.module === 'string' ? shape.module : projectPath
  const entryPoint = typeof shape.entryPoint === 'string' ? shape.entryPoint : ''
  return `${kind}:${module}:${entryPoint}`
}

/**
 * 执行成功后把用户带到「构建」窗，并选中这次执行的槽位。
 *
 * - 旧版工作台没有 `openWindow`（但有 `openPane`，语义就是「打开并激活」）→ 降级；
 * - 两者都没有 → 静默（工作台缺席时 Gradle 窗照常可用）；
 * - 跳转抛错 → `console.warn`，绝不把「进程已经起来了」变成异常。
 *
 * ★ 失败且没有实例的路径**不调这里**：错误继续走面板 notice / 工具动作 reject
 * 的既有通道，不为显示错误而开窗。
 * @param sessionId - 会话 id。
 * @param runId - 新实例 id。
 * @param run - `gradleRun` 返回的 run 记录（算槽位键用）。
 * @param projectPath - 本次执行的项目路径（记录缺字段时兜底）。
 */
function focusGradleBuild(sessionId: string, runId: string, run: unknown, projectPath: string): void {
  const face = installedWorkbench
  if (face === undefined) return
  try {
    // 先记住槽位再开窗：窗口/控制台第一次渲染就选中这次执行，不闪旧构建。
    face.selectWindowSlot?.(sessionId, 'build', gradleSlotKeyOf(run, projectPath))
    // 保留 reveal 的「选中实例」语义（服务窗口晚打开时读到的仍是这次执行），
    // 但开哪个窗口由用户动作决定 —— 这里只写上下文，不打开服务窗。
    face.selectRun?.(sessionId, runId)
  } catch (cause) {
    console.warn(
      `[devtools-build-gradle] selecting the gradle build slot failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  try {
    if (typeof face.openWindow === 'function') {
      // 与 runs 桥的 requestWindowOpen(..., 'user') 相同：开窗 + 激活 + 清关闭抑制。
      face.openWindow(sessionId, 'build', 'user')
      return
    }
    face.openPane?.('build')
  } catch (cause) {
    console.warn(
      `[devtools-build-gradle] focusing the gradle build window threw: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}

/**
 * **唯一**的 Gradle 启动链路（Gradle 页「执行」与工具动作都走这里）。
 *
 * 调用 `devtoolsGradle/gradleRun`（宿主 `GradleService.gradleRun` → core
 * `RunsService.start`，来源由服务显式带 `{ source: 'gradle', label }`）。
 * 绝不在这里拼 argv / 起进程 —— 启动语义只有宿主一份。
 * @param sessionId - 会话 id（网关换成工作区作用域）。
 * @param input - 要执行的项目 / 任务 / Options。
 * @returns 结果（失败可读；不抛）。
 */
export async function executeGradleSelection(
  sessionId: string,
  input: GradleSelection,
): Promise<GradleRunOutcome> {
  const tasks = [...input.tasks]
  const projectPath = input.projectPath
  const failure = (reason: string): GradleRunOutcome => ({ ok: false, reason, projectPath, tasks })

  const client = gradleClient()
  if (client === undefined) return failure(t('gradle.error.clientHost'))
  try {
    const result = await client.devtoolsGradle.gradleRun(sessionId, { projectPath, tasks })
    if (!result.ok) return failure(t('gradle.run.failed', { p1: result.error.message }))
    if (!result.value.ok) return failure(t('gradle.run.failed', { p1: result.value.reason ?? '?' }))
    const runId = runIdOf(result.value.run)
    const outcome: GradleRunOutcome = { ok: true, projectPath, tasks, ...(runId === undefined ? {} : { runId }) }
    // ADR-0011 / spec §D：Gradle 工具窗执行是**用户动作**，落点是「构建」窗。
    // 没有 run id（旧宿主只回 ok）时不猜窗口，失败路径同理（见文件头）。
    if (runId !== undefined) focusGradleBuild(sessionId, runId, result.value.run, projectPath)
    return outcome
  } catch (cause) {
    return failure(cause instanceof Error ? cause.message : String(cause))
  }
}

/** 工具动作执行时拿到的上下文（工作台契约的结构子集）。 */
export interface GradleToolActionContext {
  /** 发起调用的会话（有值）。 */
  readonly sessionId: string
  /** 调用那一刻的开发上下文（本模块只用 `runId` 判断「重跑哪一次执行」）。 */
  readonly context: { readonly runId?: string | undefined }
}

/** 工具动作的图标（平台图标组件，`{ size, className }`，跨 bundle 按结构兼容）。 */
export type GradleToolActionIcon = (props: {
  readonly size?: number | undefined
  readonly className?: string | undefined
}) => unknown

/** 注册到工作台的 Gradle 工具动作（工作台 `ToolAction` 的结构子集）。 */
export interface GradleToolAction {
  readonly id: string
  readonly paneId: string
  readonly title: () => string
  readonly icon: GradleToolActionIcon
  readonly mode: 'run'
  readonly execute: (context: GradleToolActionContext) => Promise<void>
}

/**
 * 执行「工具动作」语义的 Gradle 执行。
 *
 * - 上下文里选中了运行实例 → **精确重跑**它的执行记录（project + tasks 全来自
 *   记录；记录不在就抛可读错误，绝不跑别的任务）；
 * - 没选中实例 → 跑 Gradle 页当前选择（就是「执行」按钮的语义）。
 *
 * 失败时**抛错**（`invokeToolAction` 会把拒绝原样交给调用方 → 服务窗口显示原因），
 * 成功时 resolve。
 * @param sessionId - 会话 id。
 * @param runId - 调用上下文的 `runId`（可没有）。
 */
export async function executeGradleAction(sessionId: string, runId: string | undefined): Promise<void> {
  const client = gradleClient()
  if (client === undefined) throw new Error(t('gradle.error.clientHost'))

  if (runId !== undefined) {
    const record = await findGradleExecution(sessionId, runId)
    if (record === undefined) {
      // ★ 不退回「当前选中」：那会静默跑一个不同的任务，正是票面禁止的行为。
      throw new Error(t('action.replayMissing'))
    }
    const outcome = await executeGradleSelection(sessionId, {
      projectPath: record.projectPath,
      tasks: [...record.tasks],
    })
    if (!outcome.ok) throw new Error(outcome.reason ?? t('action.executeFailed'))
    return
  }

  const current = selection
  if (current.tasks.length === 0) throw new Error(t('action.noTask'))
  const outcome = await executeGradleSelection(sessionId, current)
  if (!outcome.ok) throw new Error(outcome.reason ?? t('action.executeFailed'))
}

/** 注册工具动作所需的工作台能力（结构子集；`index.tsx` 动态 inject 拿到）。 */
export interface GradleToolActionWorkbenchFace {
  registerToolAction(action: GradleToolAction): () => void
}

/** Gradle「执行」工具动作（注册到工作台的那一个）。 */
export const GRADLE_EXECUTE_TOOL_ACTION: GradleToolAction = {
  id: GRADLE_EXECUTE_ACTION_ID,
  paneId: GRADLE_ACTION_PANE_ID,
  title: () => t('action.execute'),
  icon: IconLayersOutlineRegular,
  mode: 'run',
  execute: (context) => executeGradleAction(context.sessionId, context.context.runId),
}

/**
 * 装上工作台服务面：注册 Gradle 工具动作 + 记住开窗/槽位能力。
 *
 * 注册/注销都放在 `index.tsx` 的 `withWorkbench.effect(...)` 里：工作台服务
 * 卸载时动作一起消失，Gradle 工具窗本身照常可用。
 * @param workbench - `devtoolsWorkbench` 服务（可能是旧版 / 不完整）。
 * @returns 注销函数（工作台不可用时是空函数）。
 */
export function installGradleToolAction(workbench: unknown): () => void {
  if (typeof workbench !== 'object' || workbench === null) return () => undefined
  const face = workbench as Partial<GradleWorkbenchFace>
  if (typeof face.registerToolAction !== 'function') return () => undefined
  installedWorkbench = face as GradleWorkbenchFace
  const offAction = face.registerToolAction(GRADLE_EXECUTE_TOOL_ACTION)
  return () => {
    offAction()
    if (installedWorkbench === face) installedWorkbench = undefined
  }
}

/** 只有测试用：清空选择 / 工作台 / runs 面。 */
export function resetGradleActionState(): void {
  selection = EMPTY_GRADLE_SELECTION
  installedWorkbench = undefined
  runsListLookup = undefined
}
