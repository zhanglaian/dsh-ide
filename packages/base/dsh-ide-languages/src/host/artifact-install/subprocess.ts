/**
 * 跑一次性安装子进程（npm / tar）：超时、取消、输出尾部、默认 Node 实现。
 *
 * 为什么不用 `exec` 或 shell：argv 是数组、cwd 是绝对路径、不经 shell —— 声明里的
 * 字符串永远进不了命令行解析（包名/版本已在拼 argv 前校验过一次）。
 *
 * 默认端口用 `child_process.spawn`（Windows 的 `.cmd` 经 shared 的 `windowsCommandArgv`
 * 适配）；环境以进程环境为底、叠加本次请求的 `env`（未定义值表示删除）。旧形状的
 * 注入端口（只认 argv/cwd/stdio/graceMs）仍然兼容 —— `env` 在 spawn 参数里是可选的。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import { redactText } from './redact.js'
import type {
  ManagedArtifactEnv,
  ManagedArtifactInstallProcessHandle,
  ManagedArtifactInstallSubprocessPort,
  ManagedArtifactInstallSpawnSpec,
} from './types.js'

/** 子进程超时（解包/包管理器同一上限）。 */
export const INSTALL_SUBPROCESS_TIMEOUT_MS = 5 * 60 * 1000

/** 输出最多收集多少字节（与旧安装执行器同口径）。 */
const MAX_OUTPUT_BYTES = 256 * 1024

/** 失败消息里带的输出尾部行数/字符数（够排障，不至于把对话框撑爆）。 */
const TAIL_LINES = 5
const TAIL_CHARS = 600

/** 子进程失败（可读原因）。 */
export class InstallProcessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InstallProcessError'
  }
}

/** 取消（`name` 与 fetch 的 AbortError 对齐，整条链路只有一个判据）。 */
export class InstallCancelledError extends Error {
  constructor() {
    super('the installation was cancelled')
    this.name = 'AbortError'
  }
}

/** 一次子进程调用的参数。 */
export interface InstallProcessOptions {
  readonly subprocess: ManagedArtifactInstallSubprocessPort
  readonly argv: readonly string[]
  readonly cwd: string
  /** 给人看的动作名（`npm install` / `unzip`）。 */
  readonly label: string
  /** 失败消息里脱敏用的环境，也是子进程环境。 */
  readonly env: ManagedArtifactEnv
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** 可读的异常文本。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** 尽力终止（进程可能已经退出，`terminate` 幂等）。 */
function terminateQuietly(handle: ManagedArtifactInstallProcessHandle): void {
  try {
    handle.terminate()
  } catch {
    // 已经退出：没有可终止的东西。
  }
}

/** 输出尾部（stdout + stderr；逐行脱敏）。 */
function outputTailOf(
  handle: ManagedArtifactInstallProcessHandle,
  env: ManagedArtifactEnv,
): string | undefined {
  const stdout = handle.collected?.stdout?.readFrom(0).text ?? ''
  const stderr = handle.collected?.stderr?.readFrom(0).text ?? ''
  const lines = `${stdout}\n${stderr}`.split(/\r?\n/u).filter((line) => line.trim() !== '')
  if (lines.length === 0) return undefined
  const tail = lines.slice(-TAIL_LINES).map((line) => redactText(line, env)).join('\n')
  return tail.length > TAIL_CHARS ? `${tail.slice(0, TAIL_CHARS)}…` : tail
}

/**
 * 跑一个安装子进程。
 *
 * @param options - argv、cwd、超时、取消、脱敏环境。
 * @returns 输出尾部（成功时也返回，调用方可记日志）。
 * @throws {@link InstallProcessError} 起不来 / 超时 / 非零退出。
 * @throws {@link InstallCancelledError} 被取消。
 */
export async function runInstallProcess(
  options: InstallProcessOptions,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  // 已经取消就别再起进程：否则 terminate 与退出会抢同一个 done。
  options.signal?.throwIfAborted()
  let handle: ManagedArtifactInstallProcessHandle
  try {
    handle = options.subprocess.spawn({
      argv: options.argv,
      cwd: options.cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: MAX_OUTPUT_BYTES },
        stderr: { maxBytes: MAX_OUTPUT_BYTES },
      },
      graceMs: 5000,
      env: options.env,
    })
  } catch (cause) {
    throw new InstallProcessError(
      `could not start ${options.label}: ${redactText(messageOf(cause), options.env)}`,
    )
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    terminateQuietly(handle)
  }, options.timeoutMs ?? INSTALL_SUBPROCESS_TIMEOUT_MS)
  const onAbort = (): void => terminateQuietly(handle)
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    let outcome: { readonly exitCode: number | null; readonly signal?: string | null }
    try {
      outcome = await handle.done
    } catch (cause) {
      if (options.signal?.aborted === true) throw new InstallCancelledError()
      const message = redactText(messageOf(cause), options.env)
      throw cause instanceof InstallProcessError
        ? new InstallProcessError(message)
        : new InstallProcessError(`${options.label} failed: ${message}`)
    }
    if (options.signal?.aborted === true) throw new InstallCancelledError()
    if (timedOut) throw new InstallProcessError(`${options.label} timed out`)
    if (outcome.exitCode !== 0) {
      const tail = outputTailOf(handle, options.env)
      const how = outcome.exitCode === null ? 'a signal' : `code ${String(outcome.exitCode)}`
      throw new InstallProcessError(
        `${options.label} exited with ${how}${tail === undefined ? '' : `: ${tail}`}`,
      )
    }
    return {
      stdout: handle.collected?.stdout?.readFrom(0).text ?? '',
      stderr: handle.collected?.stderr?.readFrom(0).text ?? '',
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}

/** 有界输出缓冲：只保留最后 `maxBytes` 字节（失败时的日志尾最有用）。 */
function boundedOutput(maxBytes: number): {
  append(chunk: Buffer): void
  readFrom(offset: number): { readonly text: string }
} {
  const cap = Math.max(1, Math.floor(maxBytes))
  let kept = Buffer.alloc(0)
  return {
    append(chunk: Buffer): void {
      if (chunk.length === 0) return
      if (chunk.length >= cap) {
        kept = Buffer.from(chunk.subarray(chunk.length - cap))
        return
      }
      if (kept.length + chunk.length <= cap) {
        kept = Buffer.concat([kept, chunk])
        return
      }
      const drop = kept.length + chunk.length - cap
      kept = Buffer.concat([kept.subarray(drop), chunk])
    },
    readFrom(offset: number): { readonly text: string } {
      return { text: kept.subarray(Math.max(0, offset)).toString('utf8') }
    },
  }
}

/** 进程环境 + 本次请求 env（未定义值删除变量）；过滤 undefined 以匹配 spawn 的类型。 */
function childEnvOf(env: ManagedArtifactEnv | undefined): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) merged[name] = value
  }
  for (const [name, value] of Object.entries(env ?? {})) {
    if (value === undefined) delete merged[name]
    else merged[name] = value
  }
  return merged
}

/**
 * 默认的一次性安装子进程端口：Node `child_process.spawn`（不经 shell）。
 *
 * @returns 可直接交给安装器的子进程端口。
 */
export function createNodeInstallSubprocess(): ManagedArtifactInstallSubprocessPort {
  return {
    spawn(spec: ManagedArtifactInstallSpawnSpec): ManagedArtifactInstallProcessHandle {
      const argv = windowsCommandArgv(spec.argv, process.platform)
      const command = argv[0]
      if (command === undefined) throw new Error('the install command is empty')
      const child = nodeSpawn(command, argv.slice(1), {
        cwd: spec.cwd,
        env: childEnvOf(spec.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      const stdout = boundedOutput(spec.stdio.stdout.maxBytes)
      const stderr = boundedOutput(spec.stdio.stderr.maxBytes)
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdout.append(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderr.append(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
      })
      // 子进程提前退出时的流错误不能变成宿主进程的未捕获异常。
      child.stdout?.on('error', () => {})
      child.stderr?.on('error', () => {})

      let settled = false
      let killTimer: NodeJS.Timeout | undefined
      const clearKillTimer = (): void => {
        if (killTimer !== undefined) clearTimeout(killTimer)
        killTimer = undefined
      }
      const done = new Promise<{ readonly exitCode: number | null; readonly signal?: string | null }>(
        (resolve, reject) => {
          child.once('close', (code, signal) => {
            if (settled) return
            settled = true
            clearKillTimer()
            resolve({ exitCode: code, signal: signal ?? null })
          })
          child.once('error', (cause) => {
            if (settled) return
            if (child.pid === undefined) {
              settled = true
              clearKillTimer()
              reject(new InstallProcessError(`could not start ${command}: ${cause.message}`))
              return
            }
            // 已经有 pid 时 error 通常是 kill 失败（EPERM），进程仍在运行：留给 close。
            stderr.append(Buffer.from(cause.message, 'utf8'))
          })
        },
      )

      return {
        done,
        collected: {
          stdout: { readFrom: (offset: number) => stdout.readFrom(offset) },
          stderr: { readFrom: (offset: number) => stderr.readFrom(offset) },
        },
        terminate(): void {
          if (settled || child.exitCode !== null || child.signalCode !== null) return
          try {
            child.kill('SIGTERM')
          } catch {
            // 已经退出：没有可终止的东西。
          }
          if (killTimer !== undefined) return
          killTimer = setTimeout(() => {
            killTimer = undefined
            if (!settled && child.exitCode === null && child.signalCode === null) {
              try {
                child.kill('SIGKILL')
              } catch {
                // 已经退出。
              }
            }
          }, Math.max(0, spec.graceMs))
          killTimer.unref?.()
        },
      }
    },
  }
}
