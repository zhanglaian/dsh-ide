/**
 * **Files 数据源**：按文件名即时过滤（零 IPC）+ 空查询给最近文件。
 *
 * ## 查询用内存里的名字索引，不是每次按键重新遍历工作区
 *
 * 索引本体来自 `tree/name-index.ts` 的 `scanWorkspace`（全量扫一遍、30k 上限、
 * 跳过 `node_modules` 等目录）。这里**没有**复用 `useNameIndex` 这个 hook 的
 * 模块缓存 —— 数据源是普通对象（在 `apply()` 里注册，不是 React 组件），拿不到
 * hook。所以它自己按会话缓存一份快照，用**同一个遍历器**与同一组上限，行为和
 * 文件树搜索保持一致；区别只在于这是一次后台渐进构建，供搜索窗反复查询。
 *
 * > 为什么不在 `name-index.ts` 里再导出一个非 React 访问器：那个模块的缓存是
 * > hook 私有的，加一个"半公开"的第二入口会让两边的失效语义（TTL / 聚焦重建 /
 * > 写操作 invalidate）必须永远同步。这里独立的缓存只服务于搜索窗，读的是同
 * > 一个遍历器，漂移面反而更小。
 *
 * ## 渐进可用
 *
 * 索引分波产出；每次查询拿"当前已扫到的部分"立刻返回，并把
 * `complete: false` 一起交出去 —— 搜索窗看到它就会过一会儿重查，几秒内全量就位，
 * 用户第一秒打字时不会面对空白。
 *
 * ## 结果映射
 *
 * `RankedCandidate` → `SearchHit`：
 * - `score` 用 shared 的 `scoreToHundred` 归一到 0..100（`rank` 是内部排序量）；
 * - `title` = 文件名，`subtitle` = 父目录（根目录下的条目为空）；
 * - **目录也作为结果**，但目标路径以 `/` 结尾 —— `open.ts` 按这个约定把它交给
 *   文件树（见 `open.ts` 文件头）。文件路径不会以 `/` 结尾，所以不歧义。
 */
import type {
  SearchBatch,
  SearchContributor,
  SearchHit,
} from '@zhangzhian/dsh-ide-shared/search'
import { scoreToHundred } from '@zhangzhian/dsh-ide-shared/search'
import { t } from '../../locale/index.js'
import { DEFAULT_INDEX_SCAN, scanWorkspace, type IndexedName } from '../../tree/name-index.js'
import { parentOf } from '../../tree/model.js'
import { rankCandidates, type RankedCandidate } from '../../tree/search-rank.js'
import { cachedSearchRoot, resolveSearchRoot } from '../session.js'

/** 数据源 id（= Files 页签 id）。 */
export const FILES_CONTRIBUTOR_ID = 'files'

/** 页签在 All 合并视图里的顺序（设计文档 §3.3：All=0 / Classes=10 / Files=20 / Text=30）。 */
export const FILES_CONTRIBUTOR_ORDER = 20

/** 单页签最多渲染多少条（设计文档附录 B）。 */
export const FILES_MAX_HITS = 100

/** 索引缓存 TTL：过期后后台重建（和 `name-index.ts` 同一量级）。 */
const INDEX_TTL_MS = 30_000

/** 一个会话的文件名索引快照（渐进更新：`building` 期间也能查询部分结果）。 */
export interface FilesIndexSnapshot {
  entries: readonly IndexedName[]
  building: boolean
  /** 扫描结束（成功或失败都算结束）。 */
  complete: boolean
  /** 撞了目录数 / 条目数上限。 */
  truncated: boolean
  /** 根目录读失败时的可读原因。 */
  error: string | undefined
}

interface CachedFilesIndex {
  snapshot: FilesIndexSnapshot
  /** 开始构建的时刻（TTL 判定）。 */
  startedAt: number
  /** 正在跑的扫描（TTL 到期重建时先中止旧的，避免两份全量扫描并行）。 */
  controller: AbortController | undefined
}

/** 按会话缓存的索引（模块级：窗口反复开关不用重建）。 */
const indexes = new Map<string, CachedFilesIndex>()

/** 空快照（构建中）。 */
function emptySnapshot(): FilesIndexSnapshot {
  return { entries: [], building: true, complete: false, truncated: false, error: undefined }
}

/**
 * 渐进构建一个会话的文件名索引。
 *
 * @param sessionId - 会话 id。
 * @param target - 缓存条目（快照会被原地更新）。
 */
async function buildIndex(sessionId: string, target: CachedFilesIndex): Promise<void> {
  /** 本地数组：构建期间界面看的是 `target.snapshot.entries`（上一批的快照）。 */
  let entries: IndexedName[] = []
  let lastFlush = 0
  const controller = new AbortController()
  target.controller = controller
  try {
    for await (const batch of scanWorkspace(sessionId, '', {
      ...DEFAULT_INDEX_SCAN,
      signal: controller.signal,
    })) {
      if (batch.entries.length > 0) entries = entries.concat(batch.entries)
      const now = Date.now()
      // 批太密会掉帧：每 80ms 才向查询面刷新一次（和 `useNameIndex` 同一策略）。
      if (batch.done || now - lastFlush >= 80) {
        lastFlush = now
        target.snapshot = {
          entries,
          building: !batch.done,
          complete: batch.done,
          truncated: batch.truncated,
          error: undefined,
        }
      }
      if (batch.done) {
        target.controller = undefined
        return
      }
    }
    target.controller = undefined
    target.snapshot = { entries, building: false, complete: true, truncated: false, error: undefined }
  } catch (cause) {
    target.controller = undefined
    if (controller.signal.aborted) {
      // 被更新的一轮取代：不把"已取消"写成错误快照。
      return
    }
    target.snapshot = {
      entries,
      building: false,
      complete: true,
      truncated: false,
      error: cause instanceof Error ? cause.message : String(cause),
    }
  }
}

/**
 * 拿（必要时开始构建）一个会话的文件名索引。
 *
 * @param sessionId - 会话 id。
 * @returns 当前快照（可能还在构建中）。
 */
function ensureIndex(sessionId: string): FilesIndexSnapshot {
  const cached = indexes.get(sessionId)
  if (cached !== undefined && Date.now() - cached.startedAt < INDEX_TTL_MS) return cached.snapshot
  // TTL 过期重建：先中止上一轮扫描，不然大仓库会叠出两份全量遍历。
  cached?.controller?.abort()
  const target: CachedFilesIndex = {
    // 过期重建时先沿用旧条目（避免列表闪空），第一批新数据到了再整体替换。
    snapshot:
      cached === undefined
        ? emptySnapshot()
        : { ...cached.snapshot, building: true, complete: false, truncated: false, error: undefined },
    startedAt: Date.now(),
    controller: undefined,
  }
  indexes.set(sessionId, target)
  void buildIndex(sessionId, target)
  return target.snapshot
}

/**
 * 一条排序后的候选 → 契约结果。
 *
 * @param candidate - `rankCandidates` 的命中。
 * @returns 搜索结果。
 */
function candidateToHit(candidate: RankedCandidate): SearchHit {
  const directory = candidate.kind === 'directory'
  // 目录的约定：目标路径以 `/` 结尾（见文件头 / open.ts）。
  const targetPath = directory ? `${candidate.path}/` : candidate.path
  const subtitle = parentOf(candidate.path)
  return {
    id: `files:${targetPath}`,
    kind: 'file',
    title: candidate.name,
    ...(subtitle === '' ? {} : { subtitle }),
    score: scoreToHundred(candidate.rank),
    ranges: candidate.ranges,
    target: { type: 'file', path: targetPath },
    origin: 'local',
  }
}

/**
 * 从内存索引条目里筛出命中（**纯函数**，单测直接喂条目）。
 *
 * @param entries - 姓名索引条目。
 * @param query - 原始关键词。
 * @param limit - 最多返回多少条。
 * @returns 排好序的搜索结果。
 */
export function fileSearchHits(
  entries: readonly IndexedName[],
  query: string,
  limit: number,
): readonly SearchHit[] {
  const { hits } = rankCandidates(entries, query, { maxHits: limit })
  return hits.map(candidateToHit)
}

/**
 * 造 Files 数据源。
 *
 * `order: 20`、`inAll: 'always'` —— 文件名匹配是**零 IPC 的本地数据源**，All 里
 * 永远该有它；缺席反而说明索引坏了，状态行会通过 note 说明。
 *
 * @returns 可直接 `searchRegistry.register()` 的数据源。
 */
export function createFilesContributor(): SearchContributor {
  return {
    id: FILES_CONTRIBUTOR_ID,
    titleKey: 'search.tab.files',
    order: FILES_CONTRIBUTOR_ORDER,
    inAll: 'always',
    async search(query: string, ctx): Promise<SearchBatch> {
      const sessionId = ctx.sessionId
      if (sessionId === undefined) {
        // 壳通常会先拦掉无会话（状态行给中性说明）；这里再兜一次，保证单独调用也安全。
        return { hits: [], complete: true, note: t('search.status.noSession') }
      }
      /*
       * 工作区根不是搜文件名必需的（宿主按 sessionId 解析相对路径），但空查询的
       * 最近文件要按根分组、打开文件也要它。没缓存时补一次异步解析；失败只在
       * 状态行说明，不阻断搜索。
       */
      let root = cachedSearchRoot(sessionId)
      let rootFailed = false
      if (root === undefined) {
        root = await resolveSearchRoot(sessionId)
        rootFailed = root === undefined
      }
      const index = ensureIndex(sessionId)
      const note = index.error ?? (index.building ? t('search.status.buildingIndex') : undefined)
      const notes = [...(rootFailed ? [t('search.status.noRoot')] : []), ...(note === undefined ? [] : [note])]
      const joinedNote = notes.length === 0 ? undefined : notes.join(' · ')

      // 空查询不列"最近打开的文件"：搜索窗只回答"输入了什么"。
      if (query.trim() === '') {
        return {
          hits: [],
          complete: !index.building,
          ...(index.building ? { retryable: true } : {}),
          ...(joinedNote === undefined ? {} : { note: joinedNote }),
        }
      }

      const hits = fileSearchHits(index.entries, query, Math.min(ctx.limit, FILES_MAX_HITS))
      return {
        hits,
        complete: !index.building,
        // 索引还在建：壳看到 retryable 会过一会儿重查，构建完成后列表自动补全。
        retryable: index.building,
        truncated: index.truncated,
        ...(joinedNote === undefined ? {} : { note: joinedNote }),
      }
    },
  }
}

/**
 * 丢掉文件名索引缓存。
 *
 * 本插件的写操作（新建 / 重命名 / 删除 / 上传 / 刷新）之后必须调它，而且**只清
 * 本会话**：索引是按会话缓存的快照，不清就只能等 `INDEX_TTL_MS` 过期 ——
 * 新建完马上按 Ctrl+N 搜名字会搜不到（见 `FilesPanel` 的 `invalidateIndexes`）。
 *
 * @param sessionId - 要清哪个会话；不传清空全部（单测 / 换工作区）。
 */
export function resetFilesIndex(sessionId?: string): void {
  if (sessionId === undefined) {
    for (const entry of indexes.values()) entry.controller?.abort()
    indexes.clear()
    return
  }
  indexes.get(sessionId)?.controller?.abort()
  indexes.delete(sessionId)
}

/**
 * 拿一个会话的**文件名索引快照**（给同进程的其它数据源复用）。
 *
 * Classes 数据源（`contributors/classes.ts`）的 L1 就是「文件名即类名」——
 * 它要的正是这一份条目。让它复用同一个缓存，而不是自己再 `scanWorkspace` 一遍：
 * 一次全量遍历（最多 1500 目录 / 30000 条目，每层都是一次 Remote 调用）已经
 * 够贵了，两份索引还会各自过期、各自闪空。
 *
 * 快照是**渐进**的：`building === true` 时 `entries` 只是已扫到的部分，调用方
 * 应把 `complete: false` 交给壳（壳会过一会儿自动重查）。
 *
 * @param sessionId - 会话 id。
 * @returns 当前快照（必要时会后台开始构建）。
 */
export function ensureNameIndexSnapshot(sessionId: string): FilesIndexSnapshot {
  return ensureIndex(sessionId)
}
