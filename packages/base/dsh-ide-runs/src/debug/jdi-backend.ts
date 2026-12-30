/**
 * JDI 调试后端（ADR-0033 的**第一个适配器**）。
 *
 * 这个文件是「Java 那一半」的唯一落点：源码路径 ↔ 类名的翻译、类名 → 源码
 * 的反查、JDWP 端口与 `javac` 位置、桥进程的生命周期。`session.ts` 一行
 * JDI 也不认识 —— 以后接 DAP（debugpy / dlv）时，会话与端点不需要改。
 *
 * ## 为什么类名映射在这里，不在核心
 *
 * `com.shop.Order` 这种身份只有 Java 有：Python 用文件 + 行号，DAP 用 source
 * reference。把类名放进共享契约会把一门语言的形状写进标准（ADR-0033 第 5
 * 条），所以它退回适配器，对外只以不透明的 `location` 出现。
 *
 * ## 两种源码根
 *
 * 反查栈帧源码时按顺序试两种布局（见 {@link JdiBackend.sourcePathForClass}）：
 * 构建工程标准布局 `<module>/src/main/java/...`，以及「源码目录就是模块目录」
 * 的单文件调试。要加第三种布局（Kotlin / 多源码集）只改这里。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { DebugFrame, DebugThread, DebugVariable } from '../contract.js'
import type {
  DebugBackend,
  DebugBackendEvent,
  DebugBreakpointResult,
  DebugClassDefinition,
  DebugCommandResult,
  DebugEvaluationResult,
  DebugFramesResult,
  DebugHotSwap,
  DebugRedefineResult,
  DebugSourcePosition,
  DebugThreadsResult,
  DebugVariablesResult,
} from '@zhangzhian/dsh-ide-shared/debug'
import { JdiSession, javacFor, type JdiEvent, type JdiFrame, type JdiResult } from './jdi-tool.js'

/** 打开一个 JDI 后端所需的参数（Java 的事实只在这一层出现）。 */
export interface JdiBackendOptions {
  readonly ctx: Context
  /** 工作区根（绝对路径）。 */
  readonly root: string
  /** JDWP 端口（由宿主或 dev loop 选好）。 */
  readonly port: number
  /** 用来起 JDI 桥的 `java` 可执行文件。 */
  readonly java: string
  /** 监听源码的模块目录（工作区相对；单文件调试时就是源码目录）。 */
  readonly modules: readonly string[]
  /** 宿主日志（暂停 / 继续 / 退出、桥失败）。 */
  readonly log?: ((message: string) => void) | undefined
}

/**
 * 由源码路径反推 Java 类名。
 *
 * 没有调试会话时也要能记录断点（用户先点行号、再点「调试」），所以它是独立
 * 函数而不是后端方法：核心只需要一个字符串存进断点记录。
 *
 * @param root - 工作区根。
 * @param relativePath - 工作区相对路径。
 * @returns 全限定类名。
 */
export async function classNameForSource(root: string, relativePath: string): Promise<string> {
  const absolute = absDir(root, relativePath)
  if (!insideWorkspace(root, absolute)) throw new Error('breakpoint path is outside the workspace')
  let text: string
  try {
    text = await fs.readFile(absolute, 'utf8')
  } catch (cause) {
    throw new Error(`cannot read source file: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  const packageName = /^\s*package\s+([\w.]+)\s*;/mu.exec(text)?.[1]
  const base = path.basename(relativePath).replace(/\.java$/u, '')
  return packageName === undefined ? base : `${packageName}.${base}`
}

/** 一个工作区的 JDI 调试后端。 */
export class JdiBackend implements DebugBackend {
  private readonly root: string
  private readonly modules: readonly string[]
  private readonly log: ((message: string) => void) | undefined
  private readonly classPaths = new Map<string, string>()
  private readonly listeners = new Set<(event: DebugBackendEvent) => void>()
  private readonly offJdi: () => void
  private jdi: JdiSession | undefined
  private disposed = false

  private constructor(
    jdi: JdiSession,
    root: string,
    modules: readonly string[],
    log: ((message: string) => void) | undefined,
  ) {
    this.jdi = jdi
    this.root = root
    this.modules = modules
    this.log = log
    this.offJdi = jdi.onEvent((event) => this.onJdiEvent(event))
  }

  /** 热替换：复用这条 JDWP 连接（JDWP 单连接，见 ADR-0033 第 9 条）。 */
  readonly hotSwap: DebugHotSwap = {
    available: () => this.jdi !== undefined && !this.disposed,
    redefine: async (definitions: readonly DebugClassDefinition[]): Promise<DebugRedefineResult> => {
      const jdi = this.jdi
      if (jdi === undefined) {
        return { ok: false, count: 0, skipped: [], disconnected: true, error: 'debugger is not attached' }
      }
      return await jdi.redefineClasses(definitions)
    },
  }

  /**
   * 连接一个 JDWP 端口。
   * @param options - 端口 / java / 模块。
   * @returns 已连接的后端。
   */
  static async connect(options: JdiBackendOptions): Promise<JdiBackend> {
    const jdi = await JdiSession.connect(options.ctx, options.java, javacFor(options.java), options.port, options.log)
    return new JdiBackend(jdi, options.root, options.modules, options.log)
  }

  onEvent(listener: (event: DebugBackendEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async setBreakpoint(at: DebugSourcePosition): Promise<DebugBreakpointResult> {
    const jdi = this.jdi
    if (jdi === undefined) return { ok: false, error: 'debugger is not attached' }
    let className: string
    try {
      className = await this.classNameFor(at.path)
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) }
    }
    const condition =
      typeof at.condition === 'string' && at.condition.trim() !== '' ? at.condition.trim() : undefined
    const logMessage =
      typeof at.logMessage === 'string' && at.logMessage.trim() !== '' ? at.logMessage : undefined
    const hitCondition =
      typeof at.hitCondition === 'string' && at.hitCondition.trim() !== '' ? at.hitCondition.trim() : undefined
    const result = await jdi.setBreakpoint(className, at.line, condition, logMessage, hitCondition)
    if (!result.ok) {
      return {
        ok: false,
        location: className,
        error: result.error ?? `could not set breakpoint at ${at.path}:${String(at.line)}`,
      }
    }
    return { ok: true, location: className }
  }

  async clearBreakpoint(at: DebugSourcePosition & { readonly location?: string | undefined }): Promise<void> {
    const jdi = this.jdi
    if (jdi === undefined) return
    const className = at.location ?? (await this.classNameFor(at.path))
    await jdi.clearBreakpoint(className, at.line)
  }

  async clearAllBreakpoints(): Promise<void> {
    await this.jdi?.clearAll()
  }

  async resume(): Promise<DebugCommandResult> {
    return commandOf(await this.jdi?.resume())
  }

  async pause(): Promise<DebugCommandResult> {
    return commandOf(await this.jdi?.pause())
  }

  async step(mode: 'over' | 'into' | 'out'): Promise<DebugCommandResult> {
    return commandOf(await this.jdi?.step(mode))
  }

  async threads(): Promise<DebugThreadsResult> {
    const jdi = this.jdi
    if (jdi === undefined) return { ok: false, threads: [], error: 'debugger is not attached' }
    const result = await jdi.threads()
    const threads: readonly DebugThread[] = result.threads ?? []
    return result.ok ? { ok: true, threads } : { ok: false, threads, error: result.error ?? 'debug bridge returned no threads' }
  }

  async frames(): Promise<DebugFramesResult> {
    const jdi = this.jdi
    if (jdi === undefined) return { ok: false, frames: [], error: 'debugger is not attached' }
    const result = await jdi.frames()
    const frames = await this.mapFrames(result.frames ?? [])
    return result.ok ? { ok: true, frames } : { ok: false, frames, error: result.error ?? 'debug bridge returned no frames' }
  }

  async variables(frameIndex: number): Promise<DebugVariablesResult> {
    const jdi = this.jdi
    if (jdi === undefined) return { ok: false, variables: [], error: 'debugger is not attached' }
    const result = await jdi.variables(frameIndex)
    const variables: readonly DebugVariable[] = result.variables ?? []
    return result.ok ? { ok: true, variables } : { ok: false, variables, error: result.error ?? 'debug bridge returned no variables' }
  }

  async evaluate(frameIndex: number, expression: string): Promise<DebugEvaluationResult> {
    const jdi = this.jdi
    if (jdi === undefined) return { ok: false, error: 'debugger is not attached' }
    const result = await jdi.evaluate(frameIndex, expression)
    if (!result.ok || result.evaluation === undefined) {
      return { ok: false, error: result.error ?? 'evaluation failed' }
    }
    return { ok: true, evaluation: result.evaluation }
  }

  async selectThread(threadId: string): Promise<void> {
    await this.jdi?.selectThread(threadId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.offJdi()
    this.listeners.clear()
    this.jdi?.dispose()
    this.jdi = undefined
  }

  /** JDI 事件 → 语言中立事件（`threadId` 是 JDI 私有，不往上带）。 */
  private onJdiEvent(event: JdiEvent): void {
    const mapped: DebugBackendEvent =
      event.kind === 'paused'
        ? { kind: 'paused', reason: event.paused.reason }
        : event.kind === 'resumed'
          ? { kind: 'resumed' }
          : event.kind === 'output'
            ? { kind: 'output', text: event.output.text, category: event.output.category }
            : { kind: 'exit', reason: event.reason }
    for (const listener of [...this.listeners]) listener(mapped)
  }

  private async mapFrames(frames: readonly JdiFrame[]): Promise<readonly DebugFrame[]> {
    const mapped: DebugFrame[] = []
    for (const frame of frames) {
      const sourcePath = await this.sourcePathForClass(frame.className)
      mapped.push({
        index: frame.index,
        className: frame.className,
        method: frame.method,
        line: frame.line,
        ...(sourcePath === undefined ? {} : { path: sourcePath }),
      })
    }
    return mapped
  }

  /** 类名 → 工作区相对的源码路径（找不到返回 undefined，不抛）。 */
  private async sourcePathForClass(className: string): Promise<string | undefined> {
    const known = this.classPaths.get(className)
    if (known !== undefined) return known
    // 框架/JDK 栈帧没必要求源码路径；不跳过会对每一帧扫 45 个模块。
    if (/^(java|javax|jdk|sun|com\.sun|org\.springframework|org\.apache|io\.)/u.test(className)) return undefined
    const base = className.split('$')[0] ?? className
    const relativeJava = `${base.split('.').join('/')}.java`
    for (const module of this.modules) {
      const moduleDir = absDir(this.root, module)
      /*
       * 两种源码根：
       * 1. 构建工程的标准布局 `<module>/src/main/java/...`；
       * 2. **源码目录直接就是模块目录**（单文件调试：`java java/demo.java`，
       *    模块是 `java/`，类 `demo` 的源码就是 `java/demo.java`）。
       * 第二种排在后面，标准布局优先（同名类不会抢到单文件路径上）。
       */
      for (const candidate of [
        path.join(moduleDir, 'src', 'main', 'java', relativeJava),
        path.join(moduleDir, relativeJava),
      ]) {
        try {
          await fs.access(candidate)
          const relative = path.relative(this.root, candidate).replaceAll('\\', '/')
          this.classPaths.set(className, relative)
          return relative
        } catch {
          // 继续找下一个候选
        }
      }
    }
    return undefined
  }

  private async classNameFor(relativePath: string): Promise<string> {
    const normalized = relativePath.replaceAll('\\', '/')
    const className = await classNameForSource(this.root, normalized)
    this.classPaths.set(className, normalized)
    return className
  }
}

/** 控制命令结果：`undefined`（没有连接）不算失败，与 `DebugSession` 的日志口径一致。 */
function commandOf(result: JdiResult | undefined): DebugCommandResult {
  return result === undefined ? { ok: true } : { ok: result.ok, ...(result.error === undefined ? {} : { error: result.error }) }
}

/** 工作区相对目录 → 绝对目录。 */
function absDir(root: string, rel: string): string {
  return rel === '' || rel === '.' ? root : path.resolve(root, rel)
}

/**
 * 判断路径是否在工作区内（防止 `../` 逃逸）。
 * @param root - 工作区根（绝对）。
 * @param candidate - 候选绝对路径。
 * @returns 在内时为 true。
 */
function insideWorkspace(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
