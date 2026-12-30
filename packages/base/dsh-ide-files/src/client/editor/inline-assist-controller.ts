/**
 * Inline Assistant 的状态机（无 DOM / 无 React，可用假端口单测）。
 *
 * 状态流转：prompt → generating → preview → applying → done / save-failed；
 * 任何请求/校验失败进入 error（保留指令，可重新生成）；取消/卸载走 dispose。
 *
 * 规则：
 * - 同一控制器同时只允许一个在途生成（busy 时 start/apply 直接忽略）；
 * - 请求回来时文档快照/选区原文已变 → 直接报 stale，不进入预览；
 * - 应用前再次校验文档 + 所有已挂载分栏 + 磁盘版本，任一处变化都拒绝应用；
 * - 应用只调用 buffer.applyReplacement（由 UI 转成 `view.dispatch` 单事务，
 *   保留 CodeMirror 撤销栈），等待一帧后走现有保存入口；保存失败如实报错；
 * - 取消/卸载 abort 在途请求并递增 requestId，迟到结果一律丢弃。
 */
import type {
  FilesInlineAssistRequest,
  FilesInlineAssistResult,
} from '../../contract.js'
import type { LineDiff } from '../view/local-history.js'
import {
  buildInlineAssistRequest,
  captureInlineTarget,
  inlineDiffOf,
  inlineTargetValid,
  type InlineAssistCaptureFailure,
  type InlineAssistClientFailureCode,
  type InlineAssistFailure,
  type InlineAssistTarget,
  type InlineAssistViewSnapshot,
} from './inline-assist-core.js'

/** 浮层阶段。 */
export type InlineAssistPhase =
  | 'prompt'
  | 'generating'
  | 'preview'
  | 'applying'
  | 'error'
  | 'done'
  | 'save-failed'

/** 对外可观察的状态。 */
export interface InlineAssistState {
  readonly phase: InlineAssistPhase
  readonly instruction: string
  readonly replacement?: string | undefined
  readonly diff?: LineDiff | undefined
  readonly failure?: InlineAssistFailure | undefined
}

/** 一个已挂载编辑器缓冲区的端口（真实实现包着 EditorView）。 */
export interface InlineAssistBuffer {
  readonly isConnected: boolean
  readonly snapshot: () => InlineAssistViewSnapshot
  readonly applyReplacement: (from: number, to: number, replacement: string) => void
}

/** 控制器端口。 */
export interface InlineAssistControllerOptions {
  readonly sessionId: string
  readonly path: string
  readonly languageId?: string | undefined
  readonly capture: () => InlineAssistViewSnapshot | undefined
  readonly buffers: () => readonly InlineAssistBuffer[]
  readonly request: (
    sessionId: string,
    path: string,
    request: FilesInlineAssistRequest,
    signal: AbortSignal,
  ) => Promise<FilesInlineAssistResult>
  readonly statFile?:
    | ((sessionId: string, path: string) => Promise<{ readonly version?: string } | undefined>)
    | undefined
  readonly save?: (() => Promise<boolean>) | undefined
  readonly wait?: ((ms: number) => Promise<void>) | undefined
  readonly saveDelayMs?: number | undefined
  readonly onChange?: ((state: InlineAssistState) => void) | undefined
  readonly onApplied?: (() => void) | undefined
  readonly onClose?: (() => void) | undefined
}

/** 应用后等待一帧再保存（与 v2-refactor 的既有做法一致）。 */
export const INLINE_ASSIST_SAVE_DELAY_MS = 50

/** 错误详情最多保留的字符数。 */
const DETAIL_MAX = 500

/**
 * 把任意抛出物压成可读详情。
 *
 * @param error - 抛出物。
 * @returns 消息串。
 */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message || error.name : String(error)
  return message.length > DETAIL_MAX ? message.slice(0, DETAIL_MAX) : message
}

/**
 * 选区改写控制器。
 */
export class InlineAssistController {
  private currentState: InlineAssistState = { phase: 'prompt', instruction: '' }
  private target: InlineAssistTarget | undefined
  private replacement: string | undefined
  private baselinePromise: Promise<{ readonly version?: string } | undefined> = Promise.resolve(undefined)
  private requestId = 0
  private abort: AbortController | undefined
  private disposed = false
  private readonly listeners = new Set<(state: InlineAssistState) => void>()

  /**
   * @param options - 端口与回调。
   */
  constructor(private readonly options: InlineAssistControllerOptions) {}

  /** 当前状态。 */
  get state(): InlineAssistState {
    return this.currentState
  }

  /** 是否已释放（取消/卸载）。 */
  get isDisposed(): boolean {
    return this.disposed
  }

  /**
   * 订阅状态变化。
   *
   * @param listener - 回调。
   * @returns 取消订阅函数。
   */
  subscribe(listener: (state: InlineAssistState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 更新状态并通知订阅者/onChange。
   *
   * @param next - 新状态。
   */
  private publish(next: InlineAssistState): void {
    this.currentState = next
    for (const listener of [...this.listeners]) listener(next)
    this.options.onChange?.(next)
  }

  /**
   * 进入错误态（丢弃预览与目标，保留指令以便重新生成）。
   *
   * @param code - 失败码。
   * @param id - 发起这次操作时的 requestId（迟到响应会被忽略）。
   * @param detail - 可选详情。
   */
  private fail(code: InlineAssistClientFailureCode, id: number, detail?: string): void {
    if (this.disposed || id !== this.requestId) return
    this.target = undefined
    this.replacement = undefined
    this.publish({
      phase: 'error',
      instruction: this.currentState.instruction,
      failure: { code, ...(detail === undefined || detail === '' ? {} : { detail }) },
    })
  }

  /**
   * 读取当前磁盘版本（不存在/读面缺席都返回 undefined）。
   *
   * @returns 版本快照。
   */
  private readVersion(): Promise<{ readonly version?: string } | undefined> {
    if (this.options.statFile === undefined) return Promise.resolve(undefined)
    return Promise.resolve()
      .then(() => this.options.statFile?.(this.options.sessionId, this.options.path))
      .catch(() => undefined)
  }

  /**
   * 提交一次生成。busy 或已结束时忽略。
   *
   * @param instruction - 用户指令。
   */
  async start(instruction: string): Promise<void> {
    if (this.disposed) return
    const phase = this.currentState.phase
    if (phase === 'generating' || phase === 'applying' || phase === 'done' || phase === 'save-failed') return
    const trimmed = typeof instruction === 'string' ? instruction.trim() : ''
    const id = ++this.requestId
    this.abort?.abort()
    const controller = new AbortController()
    this.abort = controller
    this.target = undefined
    this.replacement = undefined
    this.publish({ phase: 'prompt', instruction: trimmed })
    const snapshot = this.options.capture()
    if (snapshot === undefined) {
      this.fail('closed', id)
      return
    }
    const captured = captureInlineTarget({
      snapshot,
      sessionId: this.options.sessionId,
      path: this.options.path,
      languageId: this.options.languageId,
    })
    if (!captured.ok) {
      this.fail(captured.code, id)
      return
    }
    const built = buildInlineAssistRequest(captured.target, trimmed)
    if (!built.ok) {
      this.fail('invalid-input', id, built.message)
      return
    }
    this.target = captured.target
    this.baselinePromise = this.readVersion()
    this.publish({ phase: 'generating', instruction: trimmed })
    const { sessionId, path } = this.options
    try {
      const result = await this.options.request(sessionId, path, built.request, controller.signal)
      if (this.disposed || id !== this.requestId || controller.signal.aborted) return
      if (result.ok !== true) {
        const code = (result.code ?? 'unknown') as InlineAssistClientFailureCode
        const detail = result.detail ?? result.message
        this.fail(code, id, detail)
        return
      }
      if (typeof result.replacement !== 'string' || result.replacement === '') {
        this.fail('empty-output', id)
        return
      }
      const current = this.options.capture()
      if (current === undefined) {
        this.fail('closed', id)
        return
      }
      if (!inlineTargetValid(current, captured.target)) {
        this.fail('stale', id)
        return
      }
      this.replacement = result.replacement
      this.publish({
        phase: 'preview',
        instruction: trimmed,
        replacement: result.replacement,
        diff: inlineDiffOf(captured.target.text, result.replacement),
      })
    } catch (error) {
      if (this.disposed || id !== this.requestId || controller.signal.aborted) return
      this.fail('transport', id, describeError(error))
    } finally {
      if (this.abort === controller) this.abort = undefined
    }
  }

  /**
   * 应用预览结果（用户确认后调用）。
   */
  async apply(): Promise<void> {
    if (this.disposed || this.currentState.phase !== 'preview') return
    const target = this.target
    const replacement = this.replacement
    if (target === undefined || replacement === undefined) return
    const diff = this.currentState.diff
    if (diff !== undefined && diff.added === 0 && diff.removed === 0) {
      this.fail('no-change', this.requestId)
      return
    }
    const id = this.requestId
    const snapshot = this.options.capture()
    if (snapshot === undefined) {
      this.fail('closed', id)
      return
    }
    if (!inlineTargetValid(snapshot, target)) {
      this.fail('stale', id)
      return
    }
    const buffers = this.options.buffers().filter((buffer) => buffer.isConnected)
    if (buffers.length === 0) {
      this.fail('closed', id)
      return
    }
    for (const buffer of buffers) {
      if (!inlineTargetValid(buffer.snapshot(), target)) {
        this.fail('conflict', id)
        return
      }
    }
    this.publish({
      phase: 'applying',
      instruction: this.currentState.instruction,
      replacement,
      diff,
    })

    // 磁盘版本守卫：触发时与应用前都读到版本时才比对；读面缺席/文件不存在不拦。
    try {
      const baseline = await this.baselinePromise
      const currentDisk = await this.options.statFile?.(this.options.sessionId, this.options.path)
      if (
        baseline?.version !== undefined &&
        currentDisk?.version !== undefined &&
        baseline.version !== currentDisk.version
      ) {
        this.fail('external-change', id)
        return
      }
    } catch {
      // 读不到版本不阻塞应用；编辑器快照校验仍在下面复跑。
    }
    if (this.disposed || id !== this.requestId) return

    // await 之后再复核一次编辑器状态，避免校验期间用户/外部又改了文档。
    const currentSnapshot = this.options.capture()
    if (currentSnapshot === undefined) {
      this.fail('closed', id)
      return
    }
    if (!inlineTargetValid(currentSnapshot, target)) {
      this.fail('stale', id)
      return
    }
    const connected = this.options.buffers().filter((buffer) => buffer.isConnected)
    if (connected.length === 0) {
      this.fail('closed', id)
      return
    }
    for (const buffer of connected) {
      if (!inlineTargetValid(buffer.snapshot(), target)) {
        this.fail('conflict', id)
        return
      }
    }
    try {
      for (const buffer of connected) buffer.applyReplacement(target.from, target.to, replacement)
    } catch (error) {
      this.fail('unknown', id, describeError(error))
      return
    }

    const wait =
      this.options.wait ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    await wait(this.options.saveDelayMs ?? INLINE_ASSIST_SAVE_DELAY_MS)
    if (this.disposed || id !== this.requestId) return
    if (this.options.save === undefined) {
      this.publish({
        phase: 'save-failed',
        instruction: this.currentState.instruction,
        replacement,
        diff,
        failure: { code: 'no-save' },
      })
      return
    }
    try {
      const saved = await this.options.save()
      if (this.disposed || id !== this.requestId) return
      if (!saved) {
        this.publish({
          phase: 'save-failed',
          instruction: this.currentState.instruction,
          replacement,
          diff,
          failure: { code: 'save-failed' },
        })
        return
      }
      this.publish({ phase: 'done', instruction: this.currentState.instruction })
      this.options.onApplied?.()
    } catch (error) {
      if (this.disposed || id !== this.requestId) return
      this.publish({
        phase: 'save-failed',
        instruction: this.currentState.instruction,
        replacement,
        diff,
        failure: { code: 'save-failed', detail: describeError(error) },
      })
    }
  }

  /**
   * 取消并关闭（生成中会 abort 在途请求；applying 期间忽略）。
   *
   * @returns 已触发取消/关闭时为 `true`。
   */
  cancel(): boolean {
    if (this.disposed) return false
    if (this.currentState.phase === 'applying') return false
    this.dispose()
    this.options.onClose?.()
    return true
  }

  /**
   * 释放控制器（卸载/关闭；abort 在途请求，丢弃迟到结果，不再通知 UI）。
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.requestId += 1
    this.abort?.abort()
    this.abort = undefined
    this.listeners.clear()
  }
}

export type { InlineAssistCaptureFailure }
