/**
 * 构建工具适配器的**子进程窄端口**（票 12）。
 *
 * ## 为什么不是直接 import 子进程服务
 *
 * Maven 适配器要跑 `mvn compile` / `mvn dependency:build-classpath`，但它住在
 * `build/maven/` 里、不拿 cordis 上下文（ADR-0018 第 6/7 条：构建工具逻辑只经注入
 * 的能力面）。插件入口把 `ctx.subprocess` 的结构化子集（`spawn` + 收集输出）交给
 * `createMavenBuildTool`；这里只按那个子集调用，不 import `@deepseek-ai/*` 的运行时常量。
 *
 * ## 为什么平台是显式参数
 *
 * 契约的 `BuildToolContext` 带 `platform` 且不读进程平台（ADR-0018 第 8 条）；
 * Windows 上 `mvn` 是 `mvn.cmd`，必须经 `cmd.exe /d /s /c` 才起得来
 * （`windowsCommandArgv` 的由来）。这里把平台从调用方传进来，而不是再读一次
 * `process.platform` 让两边可能不一致。
 *
 * ## 行为与 core 的 `runDevCommand` 对齐
 *
 * 不经过 shell；输出有内存上限；超时先 `terminate()` 再由 provider 按 grace 升级；
 * 环境变量在宿主 env 之上合并调用方给的覆盖值。这样同一个适配器在 dev host 与
 * 独立入口下跑出来的命令结果形状一致。
 */
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import type { DevCommandResult } from './contracts.js'

/** 命令输出在内存里保留的上限（编译错误一般远小于它）。 */
const OUTPUT_LIMIT = 4 * 1024 * 1024
/** 子进程退出宽限。 */
const GRACE_MS = 5_000

/** 一条已收集输出流的只读面（`SubprocessOutputReader` 的结构子集）。 */
export interface CollectedOutputLike {
  readFrom(offset: number): { readonly text: string }
}

/** 活进程句柄的结构化子集（`SubprocessHandle` 的结构子集）。 */
export interface SpawnHandleLike {
  /** 子进程退出事实；spawn / provider 失败会 reject。 */
  readonly done: Promise<{ readonly exitCode: number | null }>
  /** collect 模式的两条输出流（spawn 时应答存在）。 */
  readonly collected: {
    readonly stdout?: CollectedOutputLike | undefined
    readonly stderr?: CollectedOutputLike | undefined
  }
  /** 请求 provider 的终止流程（幂等）。 */
  terminate(): void
  /** 等进程范围真正清空。 */
  waitForExit(): Promise<boolean>
}

/** spawn 请求的结构化子集（字段全部显式，不吃 provider 默认值）。 */
export interface SpawnSpecLike {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdio: {
    readonly stdin: 'ignore'
    readonly stdout: { readonly maxBytes: number }
    readonly stderr: { readonly maxBytes: number }
  }
  readonly graceMs: number
}

/** 插件入口注入的子进程能力（`ctx.subprocess` 的结构子集）。 */
export interface BuildSubprocess {
  spawn(spec: SpawnSpecLike): SpawnHandleLike
}

/** 跑一条命令的选项（`platform` 显式传入）。 */
export interface RunCommandOptions {
  readonly cwd: string
  /** 追加 / 覆盖的环境变量（实现会先继承宿主 env）。 */
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  /** 目标平台标识（如 `win32`）；不读进程平台。 */
  readonly platform: string
  /**
   * 取消信号（工具窗 Reload / 面板关闭）：abort 时先 terminate，结果里 `cancelled`。
   *
   * 与超时分开：调用方要把「用户取消」显示成取消，而不是一条 exit code 错误。
   */
  readonly signal?: AbortSignal
}

/** 一条命令的结果（多一个取消位；`DevCommandResult` 的其他调用方不受影响）。 */
export interface BuildCommandResult extends DevCommandResult {
  /** 调用方取消（不是失败）。 */
  readonly cancelled: boolean
}

/** 宿主 env 里值为字符串的项（`process.env` 的 `string | undefined` 收窄）。 */
function inheritedEnv(): Record<string, string> {
  const entries = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  )
  return Object.fromEntries(entries)
}

/** 一段异常 → 可读文本（顺着 cause 链，provider 常把 ENOENT 包在里层）。 */
function causeText(cause: unknown): string {
  if (cause instanceof Error) {
    const nested = (cause as { cause?: unknown }).cause
    const base = cause.message === '' ? cause.name : cause.message
    return nested === undefined || nested === cause ? base : `${base}: ${causeText(nested)}`
  }
  return String(cause)
}

/** spawn 失败是不是"可执行文件不存在"（ENOENT）；`code` 与 message 两种写法都认。 */
function isMissingExecutable(cause: unknown): boolean {
  const seen = new Set<unknown>()
  let current: unknown = cause
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    if (typeof current === 'string') return /ENOENT|not found/iu.test(current)
    if (typeof current !== 'object') return false
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /ENOENT/iu.test(code)) return true
    const message = (current as { message?: unknown }).message
    if (typeof message === 'string' && /ENOENT|not found/iu.test(message)) return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/**
 * spawn 失败的人话。
 *
 * ENOENT 是最常见的失败（工具链没装 / 命令名不在 PATH），必须说"命令不存在"；
 * 只说 `exited with code null` 等于把原因藏起来。
 * @param argv0 - 想跑的命令。
 * @param cause - spawn / provider 的原始异常。
 * @returns 一行可读原因。
 */
function spawnFailureText(argv0: string | undefined, cause: unknown): string {
  const command = argv0 ?? 'the command'
  const detail = causeText(cause)
  if (isMissingExecutable(cause)) return `command not found: ${command} (${detail})`
  return `could not start ${command}: ${detail}`
}

/**
 * 跑一条命令并收集输出。
 *
 * 不经过 shell（`argv` 原样交给 provider，路径里的空格与 `&` 不会被当元字符）；
 * 超时先 terminate，等 provider 按 grace 升级到 KILL；无论成败都返回结果对象，
 * 失败原因写在 `err` / `timedOut` 里，不抛（调用方投影成可读告警）。
 * @param subprocess - 注入的子进程能力。
 * @param argv - 命令与参数。
 * @param options - 工作目录 / 追加 env / 超时 / 平台。
 * @returns 退出码、输出、是否超时。
 */
export async function runBuildCommand(
  subprocess: BuildSubprocess,
  argv: readonly string[],
  options: RunCommandOptions,
): Promise<BuildCommandResult> {
  // 已经取消：一个进程都不起（Reload 连点 / 面板刚开就关）。
  if (options.signal?.aborted === true) {
    return { code: null, out: '', err: '', timedOut: false, cancelled: true }
  }
  let timedOut = false
  let cancelled = false
  let handle: SpawnHandleLike
  try {
    handle = subprocess.spawn({
      argv: windowsCommandArgv(argv, options.platform),
      cwd: options.cwd,
      ...(options.env === undefined
        ? {}
        : {
            // 只传覆盖值会把 PATH 等基础环境替掉；显式继承宿主 env 再覆盖。
            env: { ...inheritedEnv(), ...options.env },
          }),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: OUTPUT_LIMIT },
        stderr: { maxBytes: OUTPUT_LIMIT },
      },
      graceMs: GRACE_MS,
    })
  } catch (cause) {
    return {
      code: null,
      out: '',
      err: spawnFailureText(argv[0], cause),
      timedOut: false,
      cancelled: false,
    }
  }

  const cancel = (): void => {
    cancelled = true
    try {
      handle.terminate()
    } catch {
      // provider 已清理：terminate 幂等。
    }
  }
  options.signal?.addEventListener('abort', cancel, { once: true })

  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true
          handle.terminate()
        }, options.timeoutMs)

  let code: number | null = null
  let failure: string | undefined
  try {
    const outcome = await handle.done
    code = outcome.exitCode
  } catch (cause) {
    code = null
    failure = spawnFailureText(argv[0], cause)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
  }
  await handle.waitForExit().catch(() => false)

  const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
  return {
    code,
    out: handle.collected.stdout?.readFrom(0).text ?? '',
    err: [failure, stderr].filter((part): part is string => part !== undefined && part.trim() !== '').join('\n'),
    timedOut,
    cancelled,
  }
}
