/**
 * **跨进程安装锁**：同一个槽位 owner（服务 / 运行环境）在同一时刻只有一个写者。
 *
 * 锁文件放在槽位安装根的 `locks/<owner>.lock`：
 * - server：`<ideHome>/language-servers/locks/<serviceId>.lock`；
 * - runtime：`<ideHome>/runtimes/locks/<artifactId>.lock`。
 *
 * 同进程内的重复请求由安装器的 promise 表先一步去重，这里只兜跨进程。
 *
 * 过期接管：持锁进程被强杀会留下锁文件。超过 `staleMs`（默认 30 分钟）就视为残留，
 * 接管并记一条 `warn`（"谁在什么时候接管了谁"是排障唯一线索）。不做过期锁的后台
 * 清理 —— 只在有人等待时才碰它，避免安装器自己起定时器。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { safePathSegment } from './paths.js'
import type { ManagedArtifactLogPort } from './types.js'

/** 等锁超时（可读失败，不是无限等）。 */
export class ManagedArtifactLockTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ManagedArtifactLockTimeoutError'
  }
}

/** 锁文件内容（只够排障：谁、什么时候开始）。 */
interface LockHolder {
  readonly pid: number
  readonly startedAt: number
}

/** 加锁参数。 */
export interface ManagedArtifactLockOptions {
  /** 锁目录（槽位安装根下的 `locks/`；每个槽位根一份）。 */
  readonly locksRoot: string
  /** 槽位 owner id（= 锁文件名；服务 id 或运行环境产物 id）。 */
  readonly ownerId: string
  /** 人话主语（超时消息用：`the demo language service` / `the <artifactId> runtime`）。 */
  readonly subject: string
  /** 等锁上限（毫秒）。 */
  readonly timeoutMs: number
  /** 超过这个时长视为残留锁（毫秒）。 */
  readonly staleMs: number
  readonly now: () => number
  readonly log: ManagedArtifactLogPort
  /** 等锁期间也要能取消。 */
  readonly signal?: AbortSignal
  /** 轮询间隔（测试可缩短）。 */
  readonly pollMs?: number
}

/** `wx` 撞上已有文件 = 别人持锁；其它错误照抛。 */
function isAlreadyLocked(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'
}

/** 读锁文件；读不到/不是合法 JSON 时 undefined（当作"刚被创建，还没写完"）。 */
async function readHolder(path: string): Promise<LockHolder | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    const record = parsed as { readonly pid?: unknown; readonly startedAt?: unknown }
    return typeof record.pid === 'number' && typeof record.startedAt === 'number'
      ? { pid: record.pid, startedAt: record.startedAt }
      : undefined
  } catch {
    return undefined
  }
}

/** 睡一会儿（轮询）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 拿到锁 → 干活 → 必定释放。
 *
 * @param options - 锁目录、owner、超时、时钟、日志、取消。
 * @param work - 持锁期间的工作。
 * @returns `work` 的结果。
 * @throws {@link ManagedArtifactLockTimeoutError} 等不到锁（消息可直接给用户看）。
 * @throws 取消时抛出 AbortSignal 的 reason（默认 AbortError）。
 */
export async function withManagedArtifactLock<T>(
  options: ManagedArtifactLockOptions,
  work: () => Promise<T>,
): Promise<T> {
  const directory = options.locksRoot
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${safePathSegment(options.ownerId)}.lock`)
  const deadline = options.now() + options.timeoutMs
  const pollMs = options.pollMs ?? 50
  /*
   * 接管次数上限：若另一个进程（或时钟偏了的机器）不停重建"过期锁"，无限接管会变成
   * 活锁。三次之后按正常等待处理，最终给超时原因。
   */
  let takeovers = 0
  for (;;) {
    options.signal?.throwIfAborted()
    try {
      await writeFile(
        path,
        `${JSON.stringify({ pid: process.pid, startedAt: options.now() } satisfies LockHolder)}\n`,
        { flag: 'wx' },
      )
      break
    } catch (cause) {
      if (!isAlreadyLocked(cause)) throw cause
    }
    const holder = await readHolder(path)
    if (holder !== undefined && options.now() - holder.startedAt > options.staleMs && takeovers < 3) {
      takeovers += 1
      options.log.warn(
        `artifact install: taking over the stale ${options.ownerId} install lock ` +
          `(held by pid ${String(holder.pid)} since ${new Date(holder.startedAt).toISOString()})`,
      )
      await rm(path, { force: true }).catch(() => undefined)
      continue
    }
    if (options.now() >= deadline) {
      const who = holder === undefined ? 'another process' : `pid ${String(holder.pid)}`
      throw new ManagedArtifactLockTimeoutError(
        `timed out after ${String(Math.round(options.timeoutMs / 1000))}s waiting for ${who} to finish ` +
          `installing ${options.subject}`,
      )
    }
    await sleep(pollMs)
  }
  try {
    return await work()
  } finally {
    await rm(path, { force: true }).catch(() => undefined)
  }
}
