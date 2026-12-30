/**
 * 文件名匹配与排序 —— **纯函数，不碰 IPC、不碰 DOM**。
 *
 * ## 这个文件还剩什么
 *
 * 打分内核（五档判定、驼峰边界、子序列、高亮区间合并、0..100 归一）已经提到
 * `@zhangzhian/dsh-ide-shared/search` —— 类搜索与合并视图要用同一把尺子，
 * 两份实现一定会漂。这里只留**文件名特有**的三件事：
 *
 * 1. 索引条目的惩罚项：目录 / 隐藏 / 深度 / 长度（见 `rankEntry`）；
 * 2. 内存过滤的排序与截断（`rankCandidates`，每次按键零 IPC 的关键）；
 * 3. 遍历时共用的忽略目录集合（`IGNORED_DIRECTORIES`，不是 `.gitignore`）。
 *
 * 五档的解释、哪些字符算词头、子序列为什么有 3 字符门槛，见 shared 的
 * `search/match.ts`。**本文件的导出面（含 `matchName`）保持提炼前原样**：
 * 文件搜索的行为必须冻结 —— 类搜索的驼峰首字母匹配在 `matchText` 里，这里不碰。
 */
import {
  matchName,
  WORKSPACE_SKIP_DIRS_DEFAULT,
  type MatchKind,
  type MatchRange,
  type NameMatch,
} from '@zhangzhian/dsh-ide-shared/search'

/** 文件名匹配内核在 shared；重新导出以保持本文件原来的导出面。 */
export { matchName }
export type { MatchKind, MatchRange, NameMatch }

/**
 * 客户端文件名索引在共享默认表之上**额外**跳过的目录名。
 *
 * `.turbo` / `.vscode-test` 是文件名搜索自己的取舍；两个 Python 缓存目录客户端
 * 一直就跳（宿主全文查找也跳），保留以冻结现有结果集。
 */
const CLIENT_EXTRA_IGNORED_DIRECTORIES: readonly string[] = [
  '.turbo',
  '.vscode-test',
  '.mypy_cache',
  '.pytest_cache',
]

/**
 * 搜索时**不进、也不作为结果**的目录名。
 *
 * 这不是 `.gitignore` 引擎（那要处理嵌套、`!` 取反、每层规则），只是一份
 * "这些目录里几乎不会有用户想找的源码，而它们恰好文件最多"的护栏。
 *
 * 主体来自 shared 的 {@link WORKSPACE_SKIP_DIRS_DEFAULT}（宿主遍历器用的是同一
 * 份），这里只叠加文件名搜索特有的条目 —— 两份各写一遍的结局一定是漂。
 */
export const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  ...WORKSPACE_SKIP_DIRS_DEFAULT,
  ...CLIENT_EXTRA_IGNORED_DIRECTORIES,
])

/** 这个目录名要不要忽略。 */
export function isIgnoredDirectory(name: string): boolean {
  return IGNORED_DIRECTORIES.has(name)
}

/** 统一关键词：去空白 + 小写。空串表示"没在搜"。 */
export function normalizeNeedle(query: string): string {
  return query.trim().toLowerCase()
}

/** `rankEntry` 的输入（只要这三样，方便单测）。 */
export interface RankInput {
  readonly name: string
  readonly kind: 'file' | 'directory'
  /** 深度：工作区根里的条目是 1。 */
  readonly depth: number
}

/** 排序后的命中。 */
export interface RankedName extends NameMatch {
  /** 综合分：基础分 - 类型/隐藏/深度/长度惩罚。只用于排序。 */
  readonly rank: number
}

/**
 * 计算一个条目的综合排序分。
 *
 * 基础分（五档）来自 shared 的 `matchName`；这里只叠加文件名搜索特有的惩罚项：
 *
 * - **目录**比文件低一点：搜文件名时，用户多数想要的是文件；
 * - **隐藏项**（`.` 开头）再低一点，但关键词以 `.` 开头时**不罚** —— 用户就是
 *   在找 dotfile；
 * - 越深、名字越长的稍微靠后：浅层短名字更可能是"那个文件"。
 *
 * 分数只用于**内部排序**，不是给用户看的精度，所以系数取整、允许并列。
 *
 * @param input - 名字、类型、深度。
 * @param needle - 已归一化的关键词。
 * @returns 命中信息；不命中返回 `undefined`。
 */
export function rankEntry(input: RankInput, needle: string): RankedName | undefined {
  const match = matchName(input.name, needle)
  if (match === undefined) return undefined
  let rank = match.score
  // 文件优先：同档位时目录排在文件后面。
  if (input.kind === 'directory') rank -= 120
  // 隐藏项靠后；但用户自己打了 "." 的时候不罚。
  if (input.name.startsWith('.') && !needle.startsWith('.')) rank -= 220
  // 浅层优先。
  rank -= Math.min(input.depth, 24) * 2
  // 短名字优先（封顶，避免长路径把分扣穿）。
  rank -= Math.min(input.name.length, 96) * 0.5
  return { ...match, rank }
}

/** 一条可参与搜索的条目（索引条目结构上就满足它）。 */
export interface RankCandidate extends RankInput {
  /** 相对工作区根的路径（结果列表要显示父目录、打开文件也要它）。 */
  readonly path: string
}

/** 排序后的候选。 */
export interface RankedCandidate extends RankCandidate {
  /** 综合分（只用于排序）。 */
  readonly rank: number
  /** 文件名里要高亮的区间。 */
  readonly ranges: readonly MatchRange[]
}

/** 搜索结果：命中 + 命中总数（总数用来判断要不要提示"只显示前 N 个"）。 */
export interface RankResult {
  readonly hits: readonly RankedCandidate[]
  /** 命中总数（可能大于 `hits.length`）。 */
  readonly total: number
}

/** 排序参数。 */
export interface RankLimits {
  /** 最多返回多少条。 */
  readonly maxHits: number
  /** 安全上限：候选条目超过这么多就不再收集（防止超大仓库把内存打满）。 */
  readonly maxCandidates?: number
}

/**
 * 从**内存里的名字列表**筛出命中并排序。
 *
 * 这是"为什么搜索能做到即时"的关键：索引建好之后，每次按键只是在这份数组上跑
 * 一遍 `matchName` + 排序，**没有一次 IPC**。旧的实现每次按键都要重新遍历
 * 工作区（每目录一次远程调用），所以慢。
 *
 * @param candidates - 内存索引条目。
 * @param query - 原始关键词。
 * @param limits - 返回上限与安全上限。
 * @returns 排好序的命中与命中总数。
 */
export function rankCandidates(
  candidates: readonly RankCandidate[],
  query: string,
  limits: RankLimits,
): RankResult {
  const needle = normalizeNeedle(query)
  if (needle === '') return { hits: [], total: 0 }
  const maxCandidates = Math.max(limits.maxHits, limits.maxCandidates ?? limits.maxHits * 100)
  const matches: RankedCandidate[] = []
  for (const candidate of candidates) {
    const match = rankEntry(candidate, needle)
    if (match === undefined) continue
    matches.push({
      path: candidate.path,
      name: candidate.name,
      kind: candidate.kind,
      depth: candidate.depth,
      rank: match.rank,
      ranges: match.ranges,
    })
    if (matches.length >= maxCandidates) break
  }
  matches.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank
    if (a.depth !== b.depth) return a.depth - b.depth
    return a.path.localeCompare(b.path)
  })
  return { hits: matches.slice(0, limits.maxHits), total: matches.length }
}
