/**
 * 工作区**文件名扫描器** —— 把"每次按键扫一遍磁盘"变成"每次按键过滤内存".
 *
 * ## 谁在用
 *
 * 只有 Ctrl+N 搜索窗：`search/contributors/files.ts`（Files 页签 + Classes 的 L1
 * 复用它那份快照）。文件面板**不再**自己建索引 —— 面板里的搜索框已经删掉
 * （见 `tree/FilesPanel.tsx` 的文件头），找文件统一走搜索窗。
 *
 * ## 为什么要有它
 *
 * 边遍历边匹配的搜索，每敲一个字就把有界 BFS 重跑一遍：每个目录一次 Remote
 * 调用（网关 WebSocket → 宿主 → 沙箱校验 → `fs.readDir` → 回来），几百个目录
 * 就是几百个来回。VS Code 的 Ctrl+P 快，是因为它在打开工作区时就把文件名索引
 * 建好了，按键只是过滤内存。
 *
 * 所以这里把"遍历"单独做成一个**按批 yield 的异步生成器**：调一次走一遍，
 * 收 `{ path, name, kind, depth }`，调用方自己决定缓存策略（TTL / 写后失效）。
 * 过滤与排序在 `search-rank.ts` 的 `rankCandidates`，O(条目数)，毫秒级。
 *
 * ## 上限为什么必须有
 *
 * 索引是**全量**的（不像搜索那样命中了就停），所以必须防止超大仓库把内存和
 * IPC 打满：默认最多 1500 个目录 / 30000 个条目 / 深度 8。撞上限时
 * `truncated = true`，界面提示"结果可能不完整"，而不是假装完整。
 *
 * ⚠️ 口径要和文件树一致：跳过忽略目录（`node_modules` 等）、不跟随软链接。
 */
import type { FilesListing } from '../../contract.js'
import { listDirectory } from '../api.js'
import { treeEntries } from './model.js'
import { isIgnoredDirectory } from './search-rank.js'

/** 列目录的函数形状（单测注入假目录树用）。 */
export type DirectoryLister = (
  sessionId: string,
  path: string,
  root: string,
  signal?: AbortSignal,
) => Promise<FilesListing>

/** 索引里的一条名字。 */
export interface IndexedName {
  readonly path: string
  readonly name: string
  readonly kind: 'file' | 'directory'
  /** 深度：工作区根里的条目是 1。 */
  readonly depth: number
}

/** 扫描选项。 */
export interface IndexScanOptions {
  /** 最多访问多少个目录。 */
  readonly maxDirs: number
  /** 最多收多少个条目（文件和目录都算）。 */
  readonly maxEntries: number
  /** 最大深度。 */
  readonly maxDepth: number
  /** 同时在途的 `list` 请求数。 */
  readonly concurrency: number
  /** 取消。 */
  readonly signal: AbortSignal
  /** 列目录实现；默认走宿主，测试可注入假树。 */
  readonly list?: DirectoryLister
}

/** 默认扫描上限。 */
export const DEFAULT_INDEX_SCAN: Omit<IndexScanOptions, 'signal'> = {
  maxDirs: 1500,
  maxEntries: 30_000,
  maxDepth: 8,
  concurrency: 12,
}

/** 一批新扫出来的条目。 */
export interface IndexBatch {
  readonly entries: readonly IndexedName[]
  readonly scannedDirs: number
  readonly failedDirs: number
  /** 这是最后一批（之后不会再有了）。 */
  readonly done: boolean
  /** 撞了目录数 / 条目数上限，索引不完整。 */
  readonly truncated: boolean
}

/** 取一个抛出物的可读消息（不引 view/document，避免树模块依赖视图层）。 */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 并发遍历工作区，按批产出索引条目。
 *
 * 用**波次**而不是常驻并发池：一批最多 `concurrency` 个目录一起请求，等最慢的
 * 一个回来再发下一批。实现简单、顺序稳定（对单测友好），而 `list` 是本地小
 * 操作，波次的空转成本可以忽略。
 *
 * @param sessionId - 会话。
 * @param root - 工作区根绝对路径；根未知时传 `''`（宿主按相对工作区根解析）。
 * @param options - 上限与取消。
 * @yields 每一波的新条目与进度。
 * @throws {Error} 工作区根目录读不出来时（其余目录的失败只计入 `failedDirs`）。
 */
export async function* scanWorkspace(
  sessionId: string,
  root: string,
  options: IndexScanOptions,
): AsyncGenerator<IndexBatch, void, void> {
  const list = options.list ?? listDirectory
  const signal = options.signal
  /** 待访问目录：[相对路径, 深度]。 */
  const queue: { path: string; depth: number }[] = [{ path: '', depth: 0 }]
  let scannedDirs = 0
  let failedDirs = 0
  let collected = 0
  let truncated = false

  for (;;) {
    if (signal.aborted) return
    if (queue.length === 0) {
      yield { entries: [], scannedDirs, failedDirs, done: true, truncated }
      return
    }
    if (scannedDirs >= options.maxDirs) {
      truncated = true
      yield { entries: [], scannedDirs, failedDirs, done: true, truncated }
      return
    }

    const wave = queue.splice(0, Math.max(1, options.concurrency))
    const results = await Promise.all(
      wave.map(async (dir) => {
        try {
          const listing = await list(sessionId, dir.path, root, signal)
          return { dir, listing, error: undefined as string | undefined }
        } catch (cause) {
          return { dir, listing: undefined, error: messageOf(cause) }
        }
      }),
    )
    if (signal.aborted) return

    const entries: IndexedName[] = []
    for (const result of results) {
      scannedDirs += 1
      if (result.listing === undefined) {
        failedDirs += 1
        /*
         * 根目录都读不出来，整次索引没有意义 —— 抛给上层显示错误。
         * 其余目录失败只计数：权限 / 竞态删除不该让整个索引失败。
         */
        if (result.dir.path === '') {
          throw new Error(result.error === undefined ? '无法读取工作区根目录' : result.error)
        }
        continue
      }
      const depth = result.dir.depth + 1
      for (const entry of treeEntries(result.dir.path, result.listing.entries)) {
        if (collected >= options.maxEntries) {
          truncated = true
          break
        }
        /*
         * 忽略目录**既不下钻，也不进索引**（它们不是用户要找的源文件）。
         * 只在"下钻"处挡是不够的：这样 `node_modules` 自己会作为目录条目
         * 留在索引里，搜 "node" 时又冒出来 —— 和旧搜索踩的是同一个坑。
         */
        if (entry.kind === 'directory' && isIgnoredDirectory(entry.name)) continue
        entries.push({ path: entry.path, name: entry.name, kind: entry.kind, depth })
        collected += 1
        if (entry.kind !== 'directory') continue
        if (depth > options.maxDepth) continue
        queue.push({ path: entry.path, depth })
      }
      if (collected >= options.maxEntries) {
        truncated = true
        break
      }
    }
    if (collected >= options.maxEntries) queue.length = 0
    yield { entries, scannedDirs, failedDirs, done: false, truncated }
  }
}
