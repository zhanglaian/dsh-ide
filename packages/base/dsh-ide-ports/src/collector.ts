/**
 * POSIX 端口采集适配器：已知 pgid 走 `lsof -a -g`，未知 pgid 走全量监听表 + `ps` 进程树。
 *
 * 所有外部命令带超时；命令缺失 / 超时 / 非零退出 / 输出不认识一律返回 `ok: false`，
 * 调用方据此保留上一份快照（D3/D14/D15）。`ok: true` 且 `ports` 为空 = 确实没有端口。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import {
  attributeListeningPorts,
  parseLsofListeners,
  parseProcessTable,
  type CollectedPort,
  type KnownRoot,
  type ListenerRow,
  type ProcessRow,
} from './attribution.js'

/** 单条命令超时（D14：lsof 常规 20–40ms，留足余量）。 */
export const COLLECT_TIMEOUT_MS = 1500

/** POSIX 启动窗口的建议轮询间隔（D6：前 60 秒 500ms，稳态降频由调用方决定）。 */
export const POSIX_COLLECT_INTERVAL_MS = 500

/** 输出上限：lsof 全量在千级进程机器上仍远小于它。 */
const OUTPUT_LIMIT_BYTES = 256 * 1024

/** `ctx.subprocess` 的窄结构子集（测试喂假的）。 */
export interface CollectedOutputLike {
  readFrom(offset: number): { readonly text: string }
}

export interface CollectionSpawnHandle {
  readonly done: Promise<{ readonly exitCode: number | null }>
  readonly collected: {
    readonly stdout?: CollectedOutputLike | undefined
    readonly stderr?: CollectedOutputLike | undefined
  }
  terminate(): void
}

export interface CollectionSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdio: {
    readonly stdin: 'ignore'
    readonly stdout: { readonly maxBytes: number }
    readonly stderr: { readonly maxBytes: number }
  }
  readonly graceMs: number
}

export interface CollectionSubprocess {
  spawn(spec: CollectionSpawnSpec): CollectionSpawnHandle
}

export interface PortCollectorOptions {
  readonly log?: { debug(message: string): void }
  readonly timeoutMs?: number
}

/** 一轮采集结果；`ok: false` 时调用方必须保留上一份快照。 */
export interface PortCollectionResult {
  readonly ok: boolean
  readonly ports: readonly CollectedPort[]
}

export interface RunCollectionOptions extends PortCollectorOptions {
  /** 每次 spawn 后回调（宿主用它在 stop 时终止在途命令）。 */
  readonly onSpawn?: (handle: CollectionSpawnHandle) => void
}

export interface PortCollector {
  collect(roots: readonly KnownRoot[]): Promise<PortCollectionResult>
  stop(): void
  /**
   * 建议轮询间隔：Windows 固定 2s（D11，CIM 100–300ms）；POSIX 取启动窗口的
   * 500ms（D6），稳态降频由调用方按实例年龄决定。
   */
  readonly pollIntervalMs: number
}

const LSOF_BASE = ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'] as const
const PS_ARGV = ['ps', '-Ao', 'pid=,ppid='] as const

const failed: PortCollectionResult = { ok: false, ports: [] }

/** 跑一条命令，返回 stdout；失败/超时/非零退出返回 undefined。Windows 适配也用它。 */
export async function runCommand(
  runtime: CollectionSubprocess,
  argv: readonly string[],
  timeoutMs: number,
  onSpawn: ((handle: CollectionSpawnHandle) => void) | undefined,
): Promise<string | undefined> {
  let handle: CollectionSpawnHandle
  try {
    handle = runtime.spawn({
      argv,
      cwd: '/',
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: OUTPUT_LIMIT_BYTES },
        stderr: { maxBytes: OUTPUT_LIMIT_BYTES },
      },
      graceMs: 2000,
    })
  } catch {
    return undefined
  }
  onSpawn?.(handle)

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      handle.terminate()
    } catch {
      // 终止失败也按失败处理。
    }
  }, timeoutMs)

  let exitCode: number | null = null
  try {
    exitCode = (await handle.done).exitCode
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
  if (timedOut) return undefined

  const text = handle.collected.stdout?.readFrom(0).text ?? ''
  // lsof 无匹配时退出码是 1 且 stdout 为空（实测）：这是"没有"，不是失败。
  if (exitCode !== 0) return exitCode === 1 && text.trim() === '' ? '' : undefined
  return text
}

/** 采集一轮：输入已知根，输出归属成功的端口；任何失败都返回 `ok: false`。 */
export async function collectListeningPorts(
  runtime: CollectionSubprocess | undefined,
  roots: readonly KnownRoot[],
  options: RunCollectionOptions = {},
): Promise<PortCollectionResult> {
  const groups = new Set<number>()
  let needsTree = false
  for (const root of roots) {
    if (root.id === '') continue
    if (root.pgid !== undefined && Number.isInteger(root.pgid) && root.pgid > 0) groups.add(root.pgid)
    else if (root.pid !== undefined && Number.isInteger(root.pid) && root.pid > 0) needsTree = true
  }
  if (groups.size === 0 && !needsTree) return { ok: true, ports: [] }
  if (runtime === undefined) return failed

  const timeoutMs = options.timeoutMs ?? COLLECT_TIMEOUT_MS
  const listeners: ListenerRow[] = []
  const processes: ProcessRow[] = []

  for (const pgid of [...groups].sort((a, b) => a - b)) {
    const argv = ['lsof', '-nP', '-a', '-g', String(pgid), '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']
    const text = await runCommand(runtime, argv, timeoutMs, options.onSpawn)
    if (text === undefined) {
      options.log?.debug(`ports: collector failed: lsof -g ${String(pgid)}`)
      return failed
    }
    const parsed = parseLsofListeners(text)
    if (!parsed.recognized) {
      options.log?.debug(`ports: collector failed: unrecognized lsof -g output for ${String(pgid)}`)
      return failed
    }
    for (const listener of parsed.listeners) {
      listeners.push(listener)
      // 这个 pid 一定在该组里 —— 这正是 `lsof -g` 的语义，直接补成进程表事实。
      processes.push({ pid: listener.pid, ppid: 0, pgid })
    }
  }

  if (needsTree) {
    const lsofText = await runCommand(runtime, LSOF_BASE, timeoutMs, options.onSpawn)
    if (lsofText === undefined) {
      options.log?.debug('ports: collector failed: full lsof')
      return failed
    }
    const parsedLsof = parseLsofListeners(lsofText)
    if (!parsedLsof.recognized) {
      options.log?.debug('ports: collector failed: unrecognized full lsof output')
      return failed
    }

    const psText = await runCommand(runtime, PS_ARGV, timeoutMs, options.onSpawn)
    if (psText === undefined) {
      options.log?.debug('ports: collector failed: ps')
      return failed
    }
    const parsedPs = parseProcessTable(psText)
    if (!parsedPs.recognized) {
      options.log?.debug('ports: collector failed: unrecognized ps output')
      return failed
    }

    listeners.push(...parsedLsof.listeners)
    processes.push(...parsedPs.processes)
  }

  return { ok: true, ports: attributeListeningPorts({ processes, listeners, roots }) }
}

/** 宿主装配：动态等 `subprocess`；拿不到时 collect 返回 `ok: false`。 */
export function createPosixPortCollector(ctx: Context, options: PortCollectorOptions = {}): PortCollector {
  let runtime: CollectionSubprocess | undefined
  let stopped = false
  const inflight = new Set<CollectionSpawnHandle>()

  ctx.inject(['subprocess'], (scope) => {
    runtime = scope.subprocess as unknown as CollectionSubprocess
    return () => {
      runtime = undefined
    }
  })

  return {
    pollIntervalMs: POSIX_COLLECT_INTERVAL_MS,
    collect: (roots) =>
      stopped
        ? Promise.resolve(failed)
        : collectListeningPorts(runtime, roots, {
            ...options,
            onSpawn: (handle) => {
              inflight.add(handle)
              const forget = (): void => {
                inflight.delete(handle)
              }
              handle.done.then(forget, forget)
            },
          }),
    stop: () => {
      stopped = true
      for (const handle of inflight) {
        try {
          handle.terminate()
        } catch {
          // 停不下来也只能这样：采集失败不影响调用方。
        }
      }
      inflight.clear()
    },
  }
}
