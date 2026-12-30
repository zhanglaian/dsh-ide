/**
 * Language Platform v2 —— 执行底座端口实现（W4，ADR-0035 §4.3 / §3.8）。
 *
 * `dsh-ide-runs` 是平台唯一允许直接 `spawn` 的包：其它包（语言包、provider、LSP 引擎）
 * 只能通过注入的 `ExecutionPort` 执行外部命令。本文件实现 shared 的
 * `ExecutionPort` 契约：
 *
 * - `exec(request)`：一次性执行。stdin 写入后关闭，stdout/stderr 分别按
 *   `maxOutputBytes` 截断；非零退出正常 resolve（由调用方判断）；超时/取消/输出截断
 *   通过结果标志（`timedOut` / `cancelled` / `truncated`）报告。
 * - `start(request)`：受管长驻进程（LSP server 等）。返回 `ExecutionHandle`：`pid`、
 *   `result`（进程 close 时按与 `exec` 相同的规则 resolve）、`cancel()`、`write()`、
 *   `close()`、`onStdout()` / `onStderr()`。
 *
 * 约定（调用方需要知道）：
 * 1. **spawn 失败不 reject**：命令不存在（ENOENT）、无权限（EACCES）、cwd 不存在等
 *    异步 spawn 错误与同步 `spawn()` 抛错都 resolve 为
 *    `{ exitCode: null, stdout: '', stderr: message, durationMs }`；`start()` 也返回
 *    句柄且 `result` resolve 为同样形状，不会 hang。只有参数传递前已经是中止状态的
 *    `signal` 会直接 resolve 为 `cancelled: true`（不启动进程）。
 * 2. **超时/取消**：POSIX 上子进程以 `detached: true` 启动（独立进程组），先向进程组
 *    发 `SIGTERM`，`graceMs` 后仍未退出再发 `SIGKILL`；Windows 用 `child.kill()`。
 *    结果在进程 `close` 后 resolve，带 `timedOut` 或 `cancelled` 标志。
 * 3. **输出截断**：`stdout` / `stderr` 各自最多保留 `maxOutputBytes` 字节（按 UTF-8
 *    解码）；任一超限则 `truncated: true`。`start()` 的 `onStdout` / `onStderr`
 *    监听器仍收到**全部**流式 chunk（LSP 协议不能被缓冲上限截断），只有 `handle.result`
 *    里的累积文本遵守上限。
 * 4. **stdin**：`write(data)` 在进程结束或 stdin 已关闭后 reject 可读 Error；`close()`
 *    结束时调用 `stdin.end()` 并立即 resolve（不等待子进程消费完缓冲数据）。
 * 5. **监听器**：`onStdout` / `onStderr` 只接收订阅之后的数据，按 UTF-8 解码边界
 *    分块；返回退订闭包。监听器抛错不会打断进程读取。
 * 6. **env**：`{ ...process.env, ...request.env }`（请求覆盖宿主环境）。
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type {
  ExecutionHandle,
  ExecutionPort,
  ExecutionRequest,
  ExecutionResult,
} from '@zhangzhian/dsh-ide-shared/language-v2'

/** `createExecutionPort` 的可选参数。 */
export interface ExecutionPortOptions {
  /** 请求未给 `timeoutMs` 时的默认超时（毫秒）；`0` / 未给表示不超时。 */
  readonly defaultTimeoutMs?: number
  /** stdout / stderr 各自保留的最大字节数；`<= 0` 或非有限值表示不限制（默认 2 MiB）。 */
  readonly maxOutputBytes?: number
  /** `SIGTERM` 到 `SIGKILL` 的宽限期（毫秒，默认 500）。 */
  readonly graceMs?: number
}

/** 默认单条流的最大保留字节数（2 MiB）。 */
export const DEFAULT_EXECUTION_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
/** 默认 `SIGTERM` → `SIGKILL` 宽限期（毫秒）。 */
export const DEFAULT_EXECUTION_GRACE_MS = 500

interface LaunchOptions {
  readonly timeoutMs: number | undefined
  readonly maxOutputBytes: number
  readonly graceMs: number
  /** `exec` 在启动后把 `request.stdin` 写入并关闭 stdin；`start` 留给调用方 `write`/`close`。 */
  readonly driveStdin: boolean
}

interface ManagedProcess {
  readonly pid: number | undefined
  readonly result: Promise<ExecutionResult>
  readonly cancel: () => void
  readonly write: (data: string) => Promise<void>
  readonly close: () => Promise<void>
  readonly onStdout: (listener: (chunk: string) => void) => () => void
  readonly onStderr: (listener: (chunk: string) => void) => () => void
}

/** 按字节上限累积输出（超限部分丢弃并标记）。 */
interface OutputCapture {
  append(chunk: Buffer): void
  text(): string
  readonly overflowed: boolean
}

function createCapture(limit: number): OutputCapture {
  const chunks: Buffer[] = []
  let bytes = 0
  let overflowed = false
  return {
    append(chunk: Buffer): void {
      if (chunk.length === 0) return
      if (limit === Number.POSITIVE_INFINITY) {
        chunks.push(chunk)
        bytes += chunk.length
        return
      }
      const remaining = limit - bytes
      if (remaining <= 0) {
        overflowed = true
        return
      }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining))
        bytes = limit
        overflowed = true
        return
      }
      chunks.push(chunk)
      bytes += chunk.length
    },
    text(): string {
      return Buffer.concat(chunks).toString('utf8')
    },
    get overflowed(): boolean {
      return overflowed
    },
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function normalizeMaxOutputBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_EXECUTION_MAX_OUTPUT_BYTES
  if (!Number.isFinite(value) || value <= 0) return Number.POSITIVE_INFINITY
  return Math.floor(value)
}

function normalizeGraceMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_EXECUTION_GRACE_MS
  return Math.floor(value)
}

function normalizeTimeoutMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return value
}

function inertManaged(result: ExecutionResult): ManagedProcess {
  const resolved = Promise.resolve(result)
  return {
    pid: undefined,
    result: resolved,
    cancel: () => {},
    write: () =>
      Promise.reject(new Error('execution stdin is not writable: the process was not started')),
    close: () => Promise.resolve(),
    onStdout: () => () => {},
    onStderr: () => () => {},
  }
}

function failureResult(error: unknown, startedAt: number, timedOut: boolean, cancelled: boolean): ExecutionResult {
  const durationMs = Math.max(0, Date.now() - startedAt)
  return {
    exitCode: null,
    stdout: '',
    stderr: errorMessage(error),
    durationMs,
    ...(timedOut ? { timedOut: true } : {}),
    ...(cancelled ? { cancelled: true } : {}),
  }
}

function emitListeners(listeners: ReadonlySet<(chunk: string) => void>, chunk: string): void {
  for (const listener of [...listeners]) {
    try {
      listener(chunk)
    } catch {
      // 监听器异常不能打断 stdout/stderr 的持续读取（否则子进程会因管道写满阻塞）。
    }
  }
}

/**
 * 启动受管进程并接好全部事件。同步返回控制句柄；spawn 失败走 `fail` 路径 resolve
 * 失败结果，不向调用方抛错（调用方拿到的是 handle / result）。
 */
function launch(request: ExecutionRequest, options: LaunchOptions): ManagedProcess {
  const startedAt = Date.now()
  const abortSignal = request.signal

  // 已中止的 signal：不启动进程，直接以 cancelled resolve。
  if (abortSignal !== undefined && abortSignal.aborted) {
    return inertManaged({
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      cancelled: true,
    })
  }

  const outputLimit = options.maxOutputBytes
  const outCapture = createCapture(outputLimit)
  const errCapture = createCapture(outputLimit)
  const outDecoder = new StringDecoder('utf8')
  const errDecoder = new StringDecoder('utf8')
  const outListeners = new Set<(chunk: string) => void>()
  const errListeners = new Set<(chunk: string) => void>()

  let child: ChildProcess
  try {
    child = spawn(request.command, [...(request.args ?? [])], {
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      env: { ...process.env, ...(request.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
  } catch (error) {
    return inertManaged(failureResult(error, startedAt, false, false))
  }

  const stdin = child.stdin
  const stdout = child.stdout
  const stderr = child.stderr

  let finished = false
  let exited = false
  let timedOut = false
  let cancelled = false
  let terminated = false
  let stdinClosed = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let resolveResult!: (result: ExecutionResult) => void
  const result = new Promise<ExecutionResult>((resolve) => {
    resolveResult = resolve
  })

  const clearTimers = (): void => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
  }

  // ───────────────────────────── 终止 ─────────────────────────────

  /** 向进程组发信号；POSIX 上失败（ESRCH/EPERM）退回直接杀子进程（尽力而为）。 */
  const signalTree = (signal: NodeJS.Signals): void => {
    const pid = child.pid
    try {
      if (process.platform !== 'win32' && pid !== undefined) {
        process.kill(-pid, signal)
        return
      }
      child.kill(signal)
      return
    } catch {
      // 进程组已经不存在（ESRCH）或无权发送信号（EPERM）。POSIX 下再用 child.kill 兜底一次。
      try {
        child.kill(signal)
      } catch {
        // 子进程也已退出：忽略，'close' 会结算结果。
      }
    }
  }

  const requestTermination = (): void => {
    if (terminated || finished || exited) return
    terminated = true
    signalTree('SIGTERM')
    if (options.graceMs <= 0) {
      signalTree('SIGKILL')
      return
    }
    killTimer = setTimeout(() => {
      killTimer = undefined
      if (exited || finished) return
      signalTree('SIGKILL')
    }, options.graceMs)
    killTimer.unref?.()
  }

  const cancel = (): void => {
    if (finished || exited || timedOut || cancelled) return
    cancelled = true
    requestTermination()
  }

  const onAbort = (): void => {
    cancel()
  }

  if (options.timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined
      if (finished || exited || timedOut || cancelled) return
      timedOut = true
      requestTermination()
    }, options.timeoutMs)
  }
  if (abortSignal !== undefined) abortSignal.addEventListener('abort', onAbort, { once: true })

  // ───────────────────────────── 收尾 ─────────────────────────────

  const cleanup = (): void => {
    clearTimers()
    if (abortSignal !== undefined) abortSignal.removeEventListener('abort', onAbort)
  }

  const finish = (exitCode: number | null, exitSignal: string | undefined): void => {
    if (finished) return
    finished = true
    cleanup()
    const outRest = outDecoder.end()
    if (outRest !== '') emitListeners(outListeners, outRest)
    const errRest = errDecoder.end()
    if (errRest !== '') emitListeners(errListeners, errRest)
    const durationMs = Math.max(0, Date.now() - startedAt)
    resolveResult({
      exitCode,
      ...(exitSignal === undefined ? {} : { signal: exitSignal }),
      stdout: outCapture.text(),
      stderr: errCapture.text(),
      durationMs,
      ...(timedOut ? { timedOut: true } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(outCapture.overflowed || errCapture.overflowed ? { truncated: true } : {}),
    })
  }

  const finishSpawnError = (error: unknown): void => {
    if (finished) return
    finished = true
    cleanup()
    resolveResult(failureResult(error, startedAt, timedOut, cancelled))
  }

  // ───────────────────────────── 流 ─────────────────────────────

  stdout?.on('data', (chunk: Buffer | string) => {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    outCapture.append(buffer)
    const text = outDecoder.write(buffer)
    if (text !== '') emitListeners(outListeners, text)
  })
  stderr?.on('data', (chunk: Buffer | string) => {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    errCapture.append(buffer)
    const text = errDecoder.write(buffer)
    if (text !== '') emitListeners(errListeners, text)
  })
  // 子进程提前关闭 stdin（EPIPE）不能变成未处理的 stream error；写调用方会从 write 回调拿到错误。
  stdin?.on('error', () => {})

  if (options.driveStdin) {
    try {
      if (request.stdin === undefined) stdin?.end()
      else stdin?.end(request.stdin, 'utf8')
    } catch {
      // 子进程可能瞬间退出；结果由 close / error 事件报告。
    }
  }

  child.on('error', (error: Error) => {
    // pid 为空 = 进程没起来（ENOENT/EACCES/cwd 不存在…）：按约定 resolve 失败结果。
    // 已有 pid 时的 error 通常是 kill 失败（EPERM），进程仍在运行，交给 close 结算。
    if (child.pid === undefined) finishSpawnError(error)
  })
  child.on('exit', () => {
    exited = true
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
  })
  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    exited = true
    finish(code, signal ?? undefined)
  })

  // ───────────────────────────── stdin ─────────────────────────────

  const write = (data: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (
        finished ||
        stdinClosed ||
        stdin === null ||
        stdin.destroyed ||
        !stdin.writable ||
        stdin.writableEnded
      ) {
        reject(
          new Error(
            `execution stdin is not writable for "${request.command}" (process already finished or stdin closed)`,
          ),
        )
        return
      }
      try {
        stdin.write(data, (error?: Error | null) => {
          if (error !== undefined && error !== null) reject(error)
          else resolve()
        })
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })

  const close = (): Promise<void> => {
    stdinClosed = true
    if (stdin === null || stdin.destroyed || stdin.writableEnded) return Promise.resolve()
    try {
      stdin.end()
    } catch {
      // 已经关闭 / 进程已退出：close 幂等。
    }
    return Promise.resolve()
  }

  return {
    pid: child.pid,
    result,
    cancel,
    write,
    close,
    onStdout: (listener) => {
      outListeners.add(listener)
      return () => {
        outListeners.delete(listener)
      }
    },
    onStderr: (listener) => {
      errListeners.add(listener)
      return () => {
        errListeners.delete(listener)
      }
    },
  }
}

/**
 * 创建执行端口（`dsh-ide-runs` 的执行底座）。
 *
 * 默认值：`maxOutputBytes = 2 MiB`、`graceMs = 500`、无默认超时。
 * `timeoutMs` 的来源优先级：`request.timeoutMs` → `options.defaultTimeoutMs`；
 * `0` / 非有限值 / 未给表示不超时。
 */
export function createExecutionPort(options: ExecutionPortOptions = {}): ExecutionPort {
  const maxOutputBytes = normalizeMaxOutputBytes(options.maxOutputBytes)
  const graceMs = normalizeGraceMs(options.graceMs)
  const defaultTimeoutMs = normalizeTimeoutMs(options.defaultTimeoutMs)

  const launchOptions = (request: ExecutionRequest, driveStdin: boolean): LaunchOptions => {
    const requested = request.timeoutMs === undefined ? defaultTimeoutMs : normalizeTimeoutMs(request.timeoutMs)
    return {
      timeoutMs: requested,
      maxOutputBytes,
      graceMs,
      driveStdin,
    }
  }

  return {
    exec(request: ExecutionRequest): Promise<ExecutionResult> {
      return launch(request, launchOptions(request, true)).result
    },

    async start(request: ExecutionRequest): Promise<ExecutionHandle> {
      const managed = launch(request, launchOptions(request, false))
      return {
        ...(managed.pid === undefined ? {} : { pid: managed.pid }),
        result: managed.result,
        cancel: managed.cancel,
        write: managed.write,
        close: managed.close,
        onStdout: managed.onStdout,
        onStderr: managed.onStderr,
      }
    },
  }
}
