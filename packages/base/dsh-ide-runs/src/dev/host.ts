/**
 * **通用 dev loop 适配层**（票 13b）—— core 提供给语言插件的 `DevRuntimeHost`
 * 实现里"与语言无关"的那一半。
 *
 * 只做四件事：
 * - 跑通用子进程（编译 / 构建 / 工具）；
 * - 把 `RunInstance` 包成插件可用的 `DevProcessHandle`（日志/停止/状态/dev patch）；
 * - 挑 JDWP 之类的回环端口；
 * - 目录监听（具体源码目录/后缀知识在语言插件）。
 *
 * ⚠️ 这里不出现任何语言专属概念（构建工具参数、源码目录、热替换策略）；
 * 那些在语言插件的 dev loop 实现里。
 */
import { createServer } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { DevCommandOptions, DevCommandResult, DevProcessHandle } from '../domain/contracts.js'
import { windowsCommandArgv } from '@zhangzhian/dsh-ide-shared/subprocess'
import type { RunInstance } from '../instance.js'
import type { RunRegistry } from '../registry.js'
import { startWatcher, type StartWatcherOptions, type WatcherHandle } from './watcher.js'

/** 命令输出在内存里保留的上限。 */
const OUTPUT_LIMIT = 4 * 1024 * 1024
/** 子进程退出宽限。 */
const GRACE_MS = 5_000

/**
 * 跑一个通用子进程并收集输出。
 *
 * 不经过 shell（`argv` 原样交给 provider），所以路径里的空格、`&` 都不会被
 * 当成 shell 元字符。超时就 terminate（provider 会按 grace 升级到 KILL）。
 * @param ctx - 带 subprocess 的上下文。
 * @param argv - 命令与参数。
 * @param options - 工作目录 / 追加环境变量 / 超时。
 * @returns 退出码与输出。
 */
export async function runDevCommand(
  ctx: Context,
  argv: readonly string[],
  options: DevCommandOptions,
): Promise<DevCommandResult> {
  let timedOut = false
  let handle: SubprocessHandle
  try {
    handle = ctx.subprocess.spawn({
      // Windows 上构建工具通常是 .cmd / 无扩展名，Node 的 CreateProcess
      // 直接跑不了；统一经 cmd.exe（shared 的 `windowsCommandArgv`）。
      argv: windowsCommandArgv(argv, process.platform),
      cwd: options.cwd,
      ...(options.env === undefined
        ? {}
        : {
            // 只传追加变量会把 PATH 等基础环境也替掉，工具可能直接找不到；
            // 这里显式继承当前进程环境再覆盖。
            env: {
              ...(Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
              ) as Record<string, string>),
              ...options.env,
            },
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
      err: cause instanceof Error ? cause.message : String(cause),
      timedOut: false,
    }
  }

  const timer =
    options.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true
      handle.terminate()
    }, options.timeoutMs)

  let code: number | null = null
  try {
    const outcome = await handle.done
    code = outcome.exitCode
  } catch {
    code = null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  await handle.waitForExit().catch(() => false)

  return {
    code,
    out: handle.collected.stdout?.readFrom(0).text ?? '',
    err: handle.collected.stderr?.readFrom(0).text ?? '',
    timedOut,
  }
}

/**
 * 把一条 `RunInstance` 包成插件用的 `DevProcessHandle`。
 *
 * 语言插件只看到"日志 / 状态 / 停止 / dev patch"这几件事；`RunRegistry`
 * 的排队、端口反查、日志落盘仍由 core 负责。
 * @param instance - run 实例。
 * @param ctx - 上下文（停止时要）。
 * @param registry - run 注册表。
 * @returns 句柄。
 */
export function devProcessHandle(instance: RunInstance, ctx: Context, registry: RunRegistry): DevProcessHandle {
  return {
    get runId() {
      return instance.record.id
    },
    /*
     * 票 08：把 run 的 pid 透传给语言插件。
     *
     * Java 的「按需开启预装 JDWP」是 `jcmd <pid> VM.start_java_debugging`，没有 pid
     * 就完全开不了 —— 插件据此返回 `missing-pid`，状态条把原因显示出来（不假装开启）。
     * 取值口径与 `RunRecord.pid` 相同：受管进程组的组长 pid；拿不到就是 undefined。
     */
    get pid() {
      return instance.record.pid
    },
    get live() {
      return instance.live
    },
    get logCursor() {
      return instance.logCursor
    },
    status() {
      const { status, failure } = instance.record
      return failure === undefined ? { status } : { status, failure }
    },
    readLogs(offset: number) {
      const chunk = instance.readLogs(offset)
      return { text: chunk.text, cursor: chunk.cursor, lossy: chunk.lossy }
    },
    patchDev(state) {
      instance.patchDev(state)
    },
    async stop() {
      try {
        const result = await registry.stop(ctx, instance.record.id)
        return { ok: result.ok, ...(result.reason === undefined ? {} : { reason: result.reason }) }
      } catch (cause) {
        return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
      }
    },
    onChange(listener) {
      return instance.onChange(listener)
    },
    onExit(listener) {
      return instance.onSettle(listener)
    },
  }
}

/**
 * 找一个可绑定的回环端口。
 *
 * 从首选端口往后试 50 个；被占用（上一次调试没关、别的服务占了）就顺延，
 * 而不是让 JVM 起不来。50 个都不行就明确报错。
 * @param preferred - 首选端口。
 * @returns 可用端口。
 */
export async function findFreePort(preferred: number): Promise<number> {
  for (let port = preferred; port < preferred + 50 && port <= 65_535; port += 1) {
    if (await canListen(port)) return port
  }
  throw new Error(`No free JDWP port near ${String(preferred)}.`)
}

/** 试绑一个回环端口。 */
export function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => {
      resolve(false)
    })
    server.listen({ port, host: '127.0.0.1' }, () => {
      server.close(() => resolve(true))
    })
  })
}

/**
 * 通用目录监听（转给 `startWatcher`）。
 * @param options - 路径 / 防抖 / 回调。
 * @returns 监听句柄。
 */
export async function watchDirectories(options: StartWatcherOptions): Promise<WatcherHandle> {
  return startWatcher(options)
}
