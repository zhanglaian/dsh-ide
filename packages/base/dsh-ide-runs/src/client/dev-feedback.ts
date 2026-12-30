/**
 * 「保存后到底发生了什么」的**唯一出口**：该实例的控制台（票 03 / spec D8）。
 *
 * 底部状态条删除之后，热更新的结果不能再只写在状态对象里 —— 一次热替换成功、
 * 一次拒绝 / 失败，都要在**那条实例的输出**里留一行（不新开面板、不加 toast）。
 *
 * ## 数据从哪来
 *
 * 不新开状态通道：`runs/live` 推的 `RunRecord.dev` 已经带 `phase` /
 * `lastCompile` / `lastReload` / `warnings`（票 04 的失败也在这份快照里）。
 * `useSlotControls` 在每次 live 帧变化时调用 {@link syncDevFeedback}，本模块
 * 只比较「这一帧和上一帧」，有变化才写一行。
 *
 * ## 去重（为什么不会每帧刷屏）
 *
 * `runs/live` 是"变了才推"，但同一份 `dev` 快照仍可能因实例状态变化被重发。
 * 所以按**转换**去重：
 *
 * - `lastReload` 的身份 = `at + kind`（每完成一次重载换一个 at）；
 * - 每条 warning 按**稳定 code** 只打一次（后端自己也按 code+message 去重）；
 * - 拒绝时 `lastReload` 与 warning 指向同一个失败分类：本地化之后两条文案不再是
 *   同一个字符串，所以按**分类 code** 压掉 warning 那一行（旧宿主没有 code 时仍
 *   按原始文案相等去重），一次拒绝不写成两行。
 *
 * 第一次看到某条 run 的 dev 快照时只**记基线、不补历史** —— 用户切页签回来
 * 不该被上一次的历史再刷一遍。
 *
 * ## 文案
 *
 * 走 `dev-text.ts` 的 zh/en（开发模式文案，和工具栏同一套），不进 8 语字典。
 * 失败原因统一经 `dev-reason.ts`：宿主诊断是英文，客户端按稳定 code 本地化；
 * 工具栏（`services-actions.ts`）调同一个函数，两边不会各说一句。
 */
import type { DevState, DevWarning, RunRecord } from '../contract.js'
import { appendConsoleLine } from './console/buffer.js'
import { devCauseOf, devFailureCauseOf, devFailureReasonOf, devWarningTextOf } from './dev-reason.js'
import { devT, type DevCauseCode } from './dev-text.js'

/** 一条 run 已经打过的转换（去重游标）。 */
interface FeedbackCursor {
  /** 已经记过基线了吗（第一次只记不打）。 */
  seeded: boolean
  /** 已经打过的 `lastReload` 身份（`at:kind`）。 */
  lastReloadKey: string | undefined
  /** 已经打过的「编译失败」身份（`module:ms`）；成功时为 undefined。 */
  lastCompileKey: string | undefined
  /** 已经打过的 warning code。 */
  readonly warningCodes: Set<string>
}

/** 会话 → run id → 游标。 */
const cursors = new Map<string, Map<string, FeedbackCursor>>()

/**
 * 取（或建）一条 run 的去重游标。
 *
 * @param sessionId - 会话 id。
 * @param runId - 运行实例 id。
 * @returns 游标。
 */
function cursorOf(sessionId: string, runId: string): FeedbackCursor {
  let byRun = cursors.get(sessionId)
  if (byRun === undefined) {
    byRun = new Map()
    cursors.set(sessionId, byRun)
  }
  const existing = byRun.get(runId)
  if (existing !== undefined) return existing
  const created: FeedbackCursor = {
    seeded: false,
    lastReloadKey: undefined,
    lastCompileKey: undefined,
    warningCodes: new Set(),
  }
  byRun.set(runId, created)
  return created
}

/**
 * 忘掉一条 run 的去重游标（热更新关掉后重新开，重新从基线开始）。
 *
 * @param sessionId - 会话 id。
 * @param runId - 运行实例 id。
 */
function forget(sessionId: string, runId: string): void {
  const byRun = cursors.get(sessionId)
  if (byRun === undefined) return
  byRun.delete(runId)
  if (byRun.size === 0) cursors.delete(sessionId)
}

/**
 * `lastReload` 的转换身份。
 *
 * @param dev - dev 快照。
 * @returns 身份字符串；没有重载记录时为 undefined。
 */
function lastReloadKeyOf(dev: DevState): string | undefined {
  const reload = dev.lastReload
  return reload === undefined ? undefined : `${String(reload.at)}:${reload.kind}`
}

/**
 * 「编译失败」的转换身份（`module:ms`）。
 *
 * 编译失败既没有 `lastReload` 也没有 warning（会话直接进 `compile-error`），
 * 所以状态条删掉之后（spec D7）必须单独给它留一条输出 —— 否则用户保存完
 * 什么都看不到，还以为代码已经换进 JVM 了。
 *
 * @param dev - dev 快照。
 * @returns 身份字符串；编译成功或还没编译过时为 undefined。
 */
function lastCompileKeyOf(dev: DevState): string | undefined {
  const compile = dev.lastCompile
  if (compile === undefined || compile.ok) return undefined
  return `${compile.module}:${String(compile.ms)}`
}

/**
 * 编译失败的那一行（编译器输出只取第一条有内容的行）。
 *
 * @param dev - dev 快照（调用方保证 `lastCompile.ok === false`）。
 * @returns 一行文本。
 */
function compileFailedLineOf(dev: DevState): string {
  const compile = dev.lastCompile
  const module = compile === undefined || compile.module === '' ? dev.bootModule : compile.module
  const raw = compile?.error ?? ''
  const firstLine = raw.split(/\r?\n/u).find((candidate) => candidate.trim() !== '')?.trim() ?? ''
  return devT('services.dev.line.compileFailed', {
    p1: module === '' ? devT('services.dev.rootModule') : module,
    p2: firstLine === '' ? devT('services.dev.noReason') : firstLine,
  })
}

/**
 * 输出里的模块名（工作区相对；根模块写成「根模块」）。
 *
 * @param dev - dev 快照。
 * @returns 可读模块名。
 */
function moduleOf(dev: DevState): string {
  const module = dev.lastCompile?.module ?? dev.bootModule
  return module === '' ? devT('services.dev.rootModule') : module
}

/**
 * 一次热更新的结果行（成功 / 容器重启 / 失败）。
 *
 * @param dev - dev 快照（调用方保证有 `lastReload`）。
 * @returns 一行文本。
 */
function reloadLineOf(dev: DevState): string {
  const reload = dev.lastReload
  // 调用方只在 lastReloadKeyOf() 有值时进来，理论上不会走到这里。
  if (reload === undefined) return devT('services.dev.line.warning', { p1: 'lastReload', p2: '?' })
  const count = reload.count === undefined ? '?' : String(reload.count)
  const ms = reload.ms === undefined ? '?' : String(reload.ms)
  switch (reload.kind) {
    case 'hot-reloaded':
      return devT('services.dev.line.hotReloaded', { p1: count, p2: moduleOf(dev), p3: ms })
    case 'restarted':
      return devT('services.dev.line.restarted', { p1: count, p2: moduleOf(dev), p3: ms })
    case 'failed': {
      // 与工具栏同一个出口（`dev-reason.ts`）：有稳定 code 就本地化。
      return devT('services.dev.line.failed', { p1: devFailureReasonOf(dev) })
    }
  }
}

/**
 * 一条 warning 的输出行（带稳定 code，排查时不用猜是哪一类）。
 *
 * 认识的分类 code → 本地化原因（必要时附宿主细节）；否则原样用宿主英文文案。
 *
 * @param warning - dev 快照里的 warning。
 * @returns 一行文本。
 */
function warningLineOf(warning: DevWarning): string {
  return devT('services.dev.line.warning', { p1: warning.code, p2: devWarningTextOf(warning) })
}

/**
 * 把这一帧的 `dev` 快照和上一帧对一下，有转换就往该实例的输出写一行。
 *
 * @param sessionId - 会话 id。
 * @param run - 当前选中的运行实例；`undefined` = 没有实例（什么都不写）。
 */
export function syncDevFeedback(sessionId: string, run: RunRecord | undefined): void {
  if (run === undefined) return
  const dev = run.dev
  // 热更新关了（或已停止）：忘掉游标，下次再开是新的基线。
  if (dev === undefined || dev.phase === 'stopped') {
    forget(sessionId, run.id)
    return
  }
  const cursor = cursorOf(sessionId, run.id)
  if (!cursor.seeded) {
    // 第一次看到这条 run 的 dev 快照：只记基线，不补历史（切页签回来不刷旧账）。
    cursor.seeded = true
    cursor.lastReloadKey = lastReloadKeyOf(dev)
    cursor.lastCompileKey = lastCompileKeyOf(dev)
    for (const warning of dev.warnings) cursor.warningCodes.add(warning.code)
    return
  }

  const lines: string[] = []
  const reloadKey = lastReloadKeyOf(dev)
  /** 本次失败行的**分类**（有 code 时；压掉同分类的 warning 用）。 */
  let failureCause: DevCauseCode | undefined
  /** 本次失败的原始宿主原因（没有分类的旧宿主按文案相等压重复用）。 */
  let failureReason: string | undefined
  if (reloadKey !== undefined && reloadKey !== cursor.lastReloadKey) {
    cursor.lastReloadKey = reloadKey
    lines.push(reloadLineOf(dev))
    const reload = dev.lastReload
    if (reload?.kind === 'failed') {
      failureCause = devFailureCauseOf(dev)
      failureReason = reload.reason ?? dev.message
    }
  }
  /*
   * 编译失败单独一行：它没有 `lastReload`、也没有 warning，上面那段探测不到。
   * 成功一次就把身份清回 undefined，下次再失败仍然是新的一行。
   */
  const compileKey = lastCompileKeyOf(dev)
  if (compileKey !== undefined && compileKey !== cursor.lastCompileKey) {
    lines.push(compileFailedLineOf(dev))
  }
  cursor.lastCompileKey = compileKey
  for (const warning of dev.warnings) {
    if (cursor.warningCodes.has(warning.code)) continue
    cursor.warningCodes.add(warning.code)
    /*
     * 同一次失败：warning 与 `lastReload` 指向同一个分类时（拒绝 → 两条文案
     * 本地化后不再是同一句字符串），只保留失败那一行；没有分类的旧宿主 / 没有
     * code 的失败仍按原始文案相等去重。
     */
    if (failureCause !== undefined && devCauseOf(warning.code) === failureCause) continue
    if (failureCause === undefined && failureReason !== undefined && warning.message === failureReason) continue
    lines.push(warningLineOf(warning))
  }
  if (lines.length === 0) return
  appendConsoleLine(sessionId, run, lines.join('\n'))
}

/** 只有测试用：清掉全部去重游标。 */
export function resetDevFeedbackForTest(): void {
  cursors.clear()
}
