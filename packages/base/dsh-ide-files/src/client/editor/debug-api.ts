/**
 * 文件编辑器与 runs 插件的调试服务之间的**运行时桥**。
 *
 * 两个包是独立 bundle，不能互相 import；runs 在根上下文
 * `provide('devtoolsDebug', api)`，这里用动态 `inject` 接住，再让
 * `CodeEditor` 按需使用。没装 runs 时 api 是 undefined，编辑器完全不受影响。
 */
import { useSyncExternalStore } from 'react'

/** 当前暂停位置。 */
export interface EditorPaused {
  readonly reason: 'breakpoint' | 'step' | 'pause'
  readonly path?: string
  readonly line?: number
}

/** 某一行上的断点（gutter 画点用）。 */
export interface EditorBreakpoint {
  /** 行号（1-based）。 */
  readonly line: number
  /** 条件断点表达式（省略 = 普通断点）。 */
  readonly condition?: string
  /** 命中次数条件（省略 = 每次命中都算）。 */
  readonly hitCondition?: string
  /** 日志断点消息模板（省略 = 不输出日志、暂停行为按普通 / 条件断点）。 */
  readonly logMessage?: string
  /**
   * 真的装进调试目标了吗。
   *
   * `false` = 记录在案但调试后端拒绝了它（这一行没有可执行代码 / 源码与目标
   * 不同步，行号已经漂了）—— 这种断点永远不会命中，gutter 必须画成空心的，
   * 否则用户会一直等一个不会发生的事。
   */
  readonly applied: boolean
  /** 装不上时的原因。 */
  readonly error?: string
}

/** 修改已有断点的条件 / 命中次数 / 日志消息：省略 = 不改，null = 清空。 */
export interface EditorBreakpointOptions {
  readonly condition?: string | null
  readonly hitCondition?: string | null
  readonly logMessage?: string | null
}

/** runs 提供的调试面（结构类型，不做跨包 import）。 */
export interface EditorDebugApi {
  /**
   * 从宿主读一次调试状态（**不**连接调试器）。
   *
   * 断点注册表在宿主上；客户端这份是内存态，刷新页面之后是空的。编辑器挂载时
   * 调一次，用户才会看到"上次打的断点还在"。
   */
  refresh(sessionId: string): Promise<void>
  /**
   * 这个文件能不能打断点（**由宿主回答**，同步）。
   *
   * 事实来源是宿主语言注册里的调试适配器（`editorLanguages` 的 `debug` 位），
   * 编辑器不再持有「哪些语言能调试」的策略。宿主没有语言表数据 / 没装 runs 时
   * 是 `false`：不装调试扩展、不接行号点击，也不发任何请求。
   */
  debuggable(sessionId: string, path: string): boolean
  toggleBreakpoint(sessionId: string, path: string, line: number): Promise<void>
  /** 修改已有断点的条件 / 日志消息（右键 gutter 菜单用）。 */
  updateBreakpoint(sessionId: string, path: string, line: number, options: EditorBreakpointOptions): Promise<void>
  /** 某文件已设置的断点。 */
  breakpoints(sessionId: string, path: string): readonly EditorBreakpoint[]
  /** 断点当前是否静音（IDEA 的 Mute Breakpoints）。 */
  muted(sessionId: string): boolean
  subscribe(sessionId: string, listener: () => void): () => void
  /**
   * 订阅"调试器停下来了"（只在暂停位置变化时触发）。
   *
   * 用来实现 IDEA 那种"停在断点就打开源码并滚到那一行"。
   */
  onPause(
    listener: (sessionId: string, pause: { readonly path: string; readonly line?: number }) => void,
  ): () => void
  paused(sessionId: string): EditorPaused | undefined
  hover(sessionId: string, word: string): Promise<string | undefined>
}

let current: EditorDebugApi | undefined
const listeners = new Set<() => void>()

/** 安装 / 卸载（由 `client/index.tsx` 动态 inject 调用）。 */
export function setEditorDebugApi(next: EditorDebugApi | undefined): void {
  current = next
  for (const listener of [...listeners]) listener()
}

/** 当前服务。 */
export function getEditorDebugApi(): EditorDebugApi | undefined {
  return current
}

/** 订阅服务出现 / 消失。 */
export function subscribeEditorDebugApi(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** React 绑定。 */
export function useEditorDebugApi(): EditorDebugApi | undefined {
  return useSyncExternalStore(subscribeEditorDebugApi, getEditorDebugApi, getEditorDebugApi)
}
