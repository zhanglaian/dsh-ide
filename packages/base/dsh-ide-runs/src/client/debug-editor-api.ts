/**
 * 暴露给 **文件编辑器**（另一个 bundle）的调试服务。
 *
 * 跨 bundle 不能 import，只能通过 `ctx.provide('devtoolsDebug', ...)`；
 * 这里的方法必须保持**结构简单、无 React**，文件插件会按结构类型接。
 */
import type { DebugBreakpointOptions, DebugState } from '../contract.js'
import {
  continueDebug,
  debugBreakpoints,
  debugPaused,
  evaluateDebug,
  onDebugPause,
  debugMuted,
  pauseDebug,
  refreshDebugState,
  selectDebugFrame,
  stepDebug,
  subscribeDebug,
  toggleDebugBreakpoint,
  updateDebugBreakpoint,
} from './debug-store.js'

/** 断点位置（跨 bundle 的结构类型，和 files 的 `EditorBreakpoint` 对齐）。 */
export interface DebugBreakpointRef {
  /** 行号（1-based）。 */
  readonly line: number
  /** 条件断点表达式（省略 = 普通断点）。 */
  readonly condition?: string
  /** 命中次数条件（省略 = 每次命中都算）。 */
  readonly hitCondition?: string
  /** 日志断点消息模板（省略 = 不输出日志）。 */
  readonly logMessage?: string
  /** 真的装进目标 JVM 了吗（`false` = 永远不会命中）。 */
  readonly applied: boolean
  /** 装不上时的原因。 */
  readonly error?: string
}

/** 编辑器用到的调试面。 */
export interface DebugEditorApi {
  /**
   * 从宿主读一次调试状态（**不**连接调试器）。
   *
   * 编辑器打开时调用：断点注册表在宿主上，客户端刷新后是空的，不拉一次
   * 用户就会以为断点丢了。
   */
  refresh(sessionId: string): Promise<void>
  /**
   * 这个文件能不能打断点（同步；编辑器据此决定装不装断点扩展 / 接不接行号点击）。
   *
   * W7：v1 editorLanguages 能力表已删除；编辑器闸门不再持有语言 → 调试策略，
   * 一律放行，由宿主按 v2 debug-adapter 解析并给可读错误。
   */
  debuggable(sessionId: string, path: string): boolean
  /** 切换断点。 */
  toggleBreakpoint(sessionId: string, path: string, line: number): Promise<void>
  /** 修改已有断点的条件 / 命中次数 / 日志消息（省略 = 不改，null = 清空）。 */
  updateBreakpoint(
    sessionId: string,
    path: string,
    line: number,
    options: DebugBreakpointOptions,
  ): Promise<void>
  /** 某文件已设置的断点（带"装上了没有"）。 */
  breakpoints(sessionId: string, path: string): readonly DebugBreakpointRef[]
  /** 断点当前是否静音（静音时红点画成空心，提示"不会停"）。 */
  muted(sessionId: string): boolean
  /** 订阅断点 / 暂停状态变化。 */
  subscribe(sessionId: string, listener: () => void): () => void
  /**
   * 订阅"停在某处"（只在暂停位置变化时触发）。
   *
   * 文件插件用它把暂停位置变成"打开那个文件并滚到那一行"，对齐 IDEA 的行为。
   */
  onPause(listener: (sessionId: string, pause: { readonly path: string; readonly line?: number }) => void): () => void
  /** 当前暂停位置。 */
  paused(sessionId: string): DebugState['pause']
  /** 悬停求值（只在暂停时有效）。 */
  hover(sessionId: string, word: string): Promise<string | undefined>
  /** 继续 / 暂停 / 单步（调试面板和快捷键共用）。 */
  resume(sessionId: string): Promise<void>
  pause(sessionId: string): Promise<void>
  step(sessionId: string, mode: 'over' | 'into' | 'out'): Promise<void>
  selectFrame(sessionId: string, index: number): Promise<void>
}

/** 文件插件拿到的单例。 */
export const debugEditorApi: DebugEditorApi = {
  async refresh(sessionId): Promise<void> {
    await refreshDebugState(sessionId)
  },
  debuggable(_sessionId, _path): boolean {
    // W7：v1 editorLanguages 能力表已删除。未知 ≠ 不能 —— 放行点击，由宿主按
    // v2 debug-adapter 选择并给出可读错误（不再由客户端猜语言能力）。
    return true
  },
  async toggleBreakpoint(sessionId, path, line): Promise<void> {
    await toggleDebugBreakpoint(sessionId, path, line)
  },
  async updateBreakpoint(sessionId, path, line, options): Promise<void> {
    await updateDebugBreakpoint(sessionId, path, line, options)
  },
  breakpoints(sessionId, path): readonly DebugBreakpointRef[] {
    const normalized = path.replaceAll('\\', '/')
    return debugBreakpoints(sessionId)
      .filter((entry) => entry.path === normalized)
      .map((entry) => ({
        line: entry.line,
        ...(entry.condition === undefined ? {} : { condition: entry.condition }),
        ...(entry.hitCondition === undefined ? {} : { hitCondition: entry.hitCondition }),
        ...(entry.logMessage === undefined ? {} : { logMessage: entry.logMessage }),
        // `undefined` = 还没尝试过（调试器没连），和"装上"一样画实心。
        applied: entry.applied !== false,
        ...(entry.error === undefined ? {} : { error: entry.error }),
      }))
  },
  subscribe(sessionId, listener): () => void {
    return subscribeDebug(sessionId, listener)
  },
  muted(sessionId): boolean {
    return debugMuted(sessionId)
  },
  onPause(listener): () => void {
    return onDebugPause((sessionId, pause) => {
      if (pause.path === undefined) return
      listener(sessionId, {
        path: pause.path,
        ...(pause.line === undefined ? {} : { line: pause.line }),
      })
    })
  },
  paused(sessionId): DebugState['pause'] {
    return debugPaused(sessionId)
  },
  async hover(sessionId, word): Promise<string | undefined> {
    const paused = debugPaused(sessionId)
    if (paused === undefined || word.trim() === '') return undefined
    try {
      const result = await evaluateDebug(sessionId, word)
      return `${word} = ${result.value}`
    } catch {
      return undefined
    }
  },
  async resume(sessionId): Promise<void> {
    await continueDebug(sessionId)
  },
  async pause(sessionId): Promise<void> {
    await pauseDebug(sessionId)
  },
  async step(sessionId, mode): Promise<void> {
    await stepDebug(sessionId, mode)
  },
  async selectFrame(sessionId, index): Promise<void> {
    await selectDebugFrame(sessionId, index)
  },
}
