/**
 * **通用 fs 监听**（票 13b：语言无关，留在 core 作为 `DevRuntimeHost.watch` 的实现）。
 *
 * 核心只认"目录 + 防抖 + 变化路径"：哪些后缀算相关、变化属于哪个模块，由语言
 * 插件决定（源码目录/后缀/模块映射都在插件的 dev loop 里）。
 *
 * ## 为什么不用 `fs.watch(..., { recursive: true })`
 *
 * Node 的递归 watch 在 Windows 上可用，但 Linux 的 recursive 支持跟内核/版本
 * 有关；这个插件还要跑在远端 Linux 上，所以这里自己按目录挂 watch
 * （每个子目录一个 `fs.watch`），跨平台行为一致。
 *
 * ## 防抖
 *
 * 编辑器保存经常一次产生多个事件（rename + change、多个文件）。一个防抖窗口
 * 内的路径合并成一批，窗口结束回调一次。
 *
 * ## 为什么还要"识别 + 去重 + 泄洪"（D-B4 现场事故）
 *
 * 现场：运行中 + 热更新 ON，在编辑器里保存一个 `.java`，宿主几十秒内变成 4 核
 * 满载、内存每 5 秒涨 ~250MB，随后 WebSocket 被心跳掐死、页面永远"重新连接中"。
 *
 * 根因不在编译：CPU profile 全落在本文件的 watch 回调里，事件计数显示**同一个
 * 名字每秒被回报 1.5 万～7 万次**：
 *
 * ```
 * rename|\\?\D:\…\hotupdate\.HotUpdateTestController.java.50628.<uuid>.tmpdir
 * ```
 *
 * 那是 DSH 原子写留下的事务目录。Windows 的 `fs.watch` 会把它（连同 `\\?\` 前缀
 * 的**整条绝对路径**）当成"目录项名"反复回报；旧实现对每个事件都
 * `path.join` + `clearTimeout/setTimeout` + 一次注定 ENOENT 的 `fs.stat`，
 * 于是 libuv 线程池（4 线程）与主线程一起被打满 —— **编译还没开始，宿主先瘫了**。
 *
 * 所以回调入口先过三道闸：
 *
 * 1. **认名字**：带路径分隔符 / `\\?\` 前缀 / 临时产物后缀的一律不是"目录项"；
 * 2. **去重**：同一 `(目录, 名字)` 在 {@link DUPLICATE_WINDOW_MS} 内只算一次
 *    （Windows 本来就会重复回报同一条记录）；
 * 3. **泄洪**：每秒超过 {@link FLOOD_EVENTS_PER_SECOND} 条就丢掉多余事件并给
 *    一条 warning —— 目录监听可以漏，宿主不能死。
 *
 * 批次另有 {@link MAX_PENDING} 上限与 {@link MAX_WAIT_MS} 强制落地：旧实现每个
 * 事件都重置防抖计时器，事件洪水下批次**永远发不出去**。
 */
import { promises as fs, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'

/** 启动监听需要的参数。 */
export interface StartWatcherOptions {
  /** 要递归监听的绝对目录。 */
  readonly paths: readonly string[]
  readonly debounceMs: number
  /** 一批变化路径（绝对路径，已防抖去重）。 */
  readonly onChange: (paths: readonly string[]) => void
  /** 非致命问题（目录太多等）。 */
  readonly onWarning?: (message: string) => void
}

/** 监听句柄。 */
export interface WatcherHandle {
  /** 实际挂上监听的目录（绝对）。 */
  readonly watchedPaths: readonly string[]
  close(): void
}

/** 不挂监听的目录名（构建产物 / VCS / IDE 元数据）。 */
const SKIP = new Set(['target', 'build', 'out', 'node_modules', '.git', '.idea', '.vscode', '.gradle'])

/** watch 上限：超过就停手，避免把编辑器/系统句柄吃光。 */
const MAX_WATCHERS = 6_000

/** 同一个 `(目录, 名字)` 的重复回报在这个窗口内只算一次。 */
const DUPLICATE_WINDOW_MS = 500

/** 去重表的键上限（超过先清过期项，仍然超就直接清空 —— 它只是优化，不是账本）。 */
const MAX_DEDUPE_KEYS = 20_000

/** 一批待回调路径的上限：超过就丢，防事件洪水把内存吃掉。 */
const MAX_PENDING = 4_096

/** 批次最长等待：防抖窗口一直被事件重置时，到点强制落地。 */
const MAX_WAIT_MS = 2_000

/** 每秒最多接受多少条事件；超过就是洪水，丢。 */
const FLOOD_EVENTS_PER_SECOND = 2_000

/** 一次 watch 通知的处置结果。 */
export type WatchEventKind =
  /** 与本次监听无关（临时产物、绝对路径伪装成名字、重复回报）。 */
  | { readonly kind: 'ignore'; readonly reason: string }
  /** 目录级通知（`filename === ''`）：整目录变了，直接记这条目录。 */
  | { readonly kind: 'directory' }
  /** 一个真实的目录项变化。 */
  | { readonly kind: 'entry'; readonly name: string; readonly file: string }

/**
 * 是不是"临时/编辑器产物"的名字：这些永远不该触发编译。
 *
 * 一半是现场证据（`.tmpdir` 事务目录），一半是同类噪声（Office 锁文件、
 * Vim/Emacs 交换文件、`~RF*.TMP`）—— 它们出现在源码目录里同样是"保存"的副产物。
 * @param name - 目录项名（不含路径）。
 * @returns 临时产物为 true。
 */
export function isTempArtifact(name: string): boolean {
  return name.endsWith('.tmpdir')
    || name.endsWith('.tmp')
    || /~RF[0-9a-f]+\.TMP$/iu.test(name)
    || /\.sw[pxo]$/iu.test(name)
    || name.startsWith('.#')
    || (name.startsWith('#') && name.endsWith('#'))
}

/**
 * 把 `fs.watch` 交回来的 `filename` 窄成"目录项名"。
 *
 * Windows 会把**整条绝对路径**（常带 `\\?\` 长路径前缀）当名字报回来；旧实现直接
 * `path.join(dir, name)` 就拼出一条不存在的路径，每个事件都 `fs.stat` 一次并吃掉
 * 一个 ENOENT —— 这是现场死循环里最大的一笔开销。
 * @param filename - `fs.watch` 的第二个参数（`null` 表示拿不到）。
 * @returns 可用的目录项名；空串表示目录级通知；`undefined` 表示不是目录项。
 */
export function watchEntryName(filename: string | null): string | undefined {
  if (filename === null) return undefined
  if (filename === '') return ''
  if (filename === '.' || filename === '..') return undefined
  // 名字里不可能有分隔符；出现就是整条路径被当成了名字。
  if (filename.includes('/') || filename.includes('\\')) return undefined
  if (isTempArtifact(filename)) return undefined
  return filename
}

/**
 * 判定一次 watch 通知该不该处理，并算出要记的绝对路径。
 * @param dir - 产生通知的目录（绝对）。
 * @param event - `fs.watch` 的事件类型。
 * @param filename - `fs.watch` 的名字参数。
 * @returns 处置结果；`entry` 附带拼好的绝对路径。
 */
export function classifyWatchEvent(
  dir: string,
  event: 'rename' | 'change',
  filename: string | null,
): WatchEventKind {
  const name = watchEntryName(filename)
  if (name === undefined) {
    return {
      kind: 'ignore',
      reason: `${event}: ${filename === null ? 'no filename' : 'not a directory entry'}`,
    }
  }
  if (name === '') return { kind: 'directory' }
  // 只有 rename 才可能需要补挂新目录；change 不 stat。
  return { kind: 'entry', name, file: path.join(dir, name) }
}

/** 同一 `(目录, 名字)` 的重复回报闸门。 */
export interface EventDedupe {
  /**
   * @param dir - 目录。
   * @param name - 目录项名（目录级通知传空串）。
   * @returns 这次该处理时为 true。
   */
  accept(dir: string, name: string): boolean
  /** 丢掉全部历史（`close()` 用）。 */
  reset(): void
}

/**
 * 建一个重复回报闸门。
 * @param windowMs - 同一键的窗口；窗口内的重复回报返回 false。
 * @param maxKeys - 键上限。
 * @returns 闸门。
 */
export function createEventDedupe(windowMs: number, maxKeys = MAX_DEDUPE_KEYS): EventDedupe {
  const lastSeen = new Map<string, number>()
  return {
    accept(dir, name) {
      const key = `${dir}\u0000${name}`
      const now = Date.now()
      const previous = lastSeen.get(key)
      if (previous !== undefined && now - previous < windowMs) return false
      lastSeen.set(key, now)
      if (lastSeen.size > maxKeys) {
        for (const [candidate, at] of lastSeen) {
          if (now - at >= windowMs) lastSeen.delete(candidate)
        }
        if (lastSeen.size > maxKeys) lastSeen.clear()
      }
      return true
    },
    reset() {
      lastSeen.clear()
    },
  }
}

/**
 * 启动监听。
 * @param options - 见 {@link StartWatcherOptions}。
 * @returns 监听句柄。
 */
export async function startWatcher(options: StartWatcherOptions): Promise<WatcherHandle> {
  const watchers = new Map<string, FSWatcher>()
  const roots: string[] = []
  const pending = new Set<string>()
  const dedupe = createEventDedupe(DUPLICATE_WINDOW_MS)
  let timer: ReturnType<typeof setTimeout> | undefined
  let batchStartedAt = 0
  let closed = false
  let floodWindowStartedAt = 0
  let floodWindowCount = 0
  let floodWarned = false

  /** 把这一批交给调用方。 */
  const flush = (): void => {
    timer = undefined
    batchStartedAt = 0
    if (closed) {
      pending.clear()
      return
    }
    if (pending.size === 0) return
    const batch = [...pending]
    pending.clear()
    options.onChange(batch)
  }

  /** 记一条待回调路径；有上限，且窗口被不断重置时到点强制落地。 */
  const schedule = (file: string): void => {
    if (pending.size >= MAX_PENDING) {
      if (!floodWarned) {
        floodWarned = true
        options.onWarning?.(
          `More than ${String(MAX_PENDING)} changed paths are waiting for one debounce window; dropping the extras.`,
        )
      }
    } else {
      pending.add(file)
    }
    const now = Date.now()
    if (batchStartedAt === 0) batchStartedAt = now
    if (timer !== undefined) clearTimeout(timer)
    const remaining = Math.max(0, Math.min(options.debounceMs, batchStartedAt + MAX_WAIT_MS - now))
    timer = setTimeout(flush, remaining)
  }

  /** 每秒事件预算：洪水期丢掉多余事件，只记一次 warning。 */
  const withinFloodBudget = (): boolean => {
    const now = Date.now()
    if (floodWindowStartedAt === 0 || now - floodWindowStartedAt >= 1_000) {
      floodWindowStartedAt = now
      floodWindowCount = 0
    }
    floodWindowCount += 1
    if (floodWindowCount <= FLOOD_EVENTS_PER_SECOND) return true
    if (!floodWarned) {
      floodWarned = true
      options.onWarning?.(
        `Received more than ${String(FLOOD_EVENTS_PER_SECOND)} filesystem events in one second; ignoring the excess until it settles.`,
      )
    }
    return false
  }

  /** 挂一个目录（并递归子目录）。 */
  const addDir = async (dir: string, depth: number): Promise<void> => {
    if (closed || depth > 32) return
    if (watchers.size >= MAX_WATCHERS) {
      options.onWarning?.(`Watching more than ${String(MAX_WATCHERS)} directories; some changes may be missed.`)
      return
    }
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (!watchers.has(dir)) {
      try {
        const watcher = watch(dir, (event, filename) => {
          if (closed) return
          const outcome = classifyWatchEvent(dir, event === 'change' ? 'change' : 'rename', filename)
          if (outcome.kind === 'ignore') return
          if (outcome.kind === 'directory') {
            if (dedupe.accept(dir, '')) schedule(dir)
            return
          }
          if (!withinFloodBudget()) return
          if (!dedupe.accept(dir, outcome.name)) return
          schedule(outcome.file)
          // 新目录：补挂监听（编辑器/构建工具新建包目录）
          if (event === 'rename') {
            void fs
              .stat(outcome.file)
              .then((stat) => {
                if (stat.isDirectory() && !SKIP.has(path.basename(outcome.file))) void addDir(outcome.file, depth + 1)
              })
              .catch(() => undefined)
          }
        })
        watcher.on('error', () => undefined)
        watchers.set(dir, watcher)
      } catch {
        return
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (SKIP.has(entry.name)) continue
      await addDir(path.join(dir, entry.name), depth + 1)
    }
  }

  for (const root of options.paths) {
    try {
      const stat = await fs.stat(root)
      if (!stat.isDirectory()) continue
    } catch {
      continue
    }
    roots.push(root)
    await addDir(root, 0)
  }

  return {
    watchedPaths: roots,
    close: () => {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      batchStartedAt = 0
      pending.clear()
      dedupe.reset()
      for (const watcher of watchers.values()) {
        try {
          watcher.close()
        } catch {
          // 已经关掉了
        }
      }
      watchers.clear()
    },
  }
}
