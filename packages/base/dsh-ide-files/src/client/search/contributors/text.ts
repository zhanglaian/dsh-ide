/**
 * **Text 数据源**：在文件**内容**里查找（`Ctrl+Shift+F` / Web `Ctrl+Alt+F`，以及
 * `All` 的兜底组）。
 *
 * ## 为什么数据源自己防抖
 *
 * 全文查找要扫工作区、读文件内容，属于**重**操作（宿主侧 4s 时限 + 200 条上限）。
 * 搜索窗壳在每次按键 / 页签切换时都会重跑所有 contributor（`All` 还要先跑 always
 * 组再决定要不要跑 fallback），所以「200ms 级的防抖 + 换词中止」只能由数据源自己
 * 做 —— 壳不知道哪个数据源贵。这里沿用旧文本查找（`quick-open` 的 TextQuickOpen）
 * 的 250ms 防抖；`ctx.signal` 中止时**清掉定时器**，不会留下一个还在跑的查询。
 *
 * ## 中止的语义
 *
 * 被中止的查询不是错误：返回空批次（`complete: true`、不带 note），壳会丢弃这次
 * 结果。只有真正的请求失败才给一句中性说明（`search.status.error`），**绝不把异常
 * 抛给壳** —— 一个数据源坏掉不该让整个搜索窗白屏（设计文档 §4.3 / §14）。
 *
 * ## 结果映射
 *
 * `FilesSearchHit` → `SearchHit`：
 *
 * - `title` = 预览行（去首尾空白；宿主已经 trim 并截到 240 字符）；
 * - `subtitle` = `path:line`（用户不用打开文件就知道在哪一行）；
 * - `ranges` = 在 `title` 里按 **smart case** 找查询串：查询里有大写就精确匹配，
 *   否则忽略大小写。找不到就给空数组（比如命中落在预览截断之后）——高亮是锦上
 *   添花，不能因为它丢结果；
 * - `target` 带 `line`，`open.ts` 打开文件时按行定位；
 * - `score` 固定 60：服务端只给「遍历顺序」，没有相关性分数；60 对应 shared 打分
 *   里的 substring 档，`All` 里按数据源分组展示，不靠这个分跨源排序。
 *
 * ## 截断与未扫完
 *
 * 两者语义不同，分开说明（设计文档 §4.2 状态矩阵）：
 * - `truncated`（撞命中上限）= 只显示了前 N 条；
 * - `complete: false`（到时限没扫完）= 结果可能缺。
 *
 * 两者同时成立时两条都带上，用 ` · ` 连接。
 */
import type {
  SearchBatch,
  SearchContributor,
  SearchContext,
  SearchHit,
} from '@zhangzhian/dsh-ide-shared/search'
import type { FilesSearchHit } from '../../../contract.js'
import { searchText } from '../../api.js'
import { t } from '../../locale/index.js'

/** 数据源 id（= Text 页签 id）。 */
export const TEXT_CONTRIBUTOR_ID = 'text'

/** 页签在 All 合并视图里的顺序（设计文档 §3.3：All=0 / Classes=10 / Files=20 / Text=30）。 */
export const TEXT_CONTRIBUTOR_ORDER = 30

/** 宿主 `/devtools-files/search` 的单次命中上限（`SEARCH_MAX_HITS`）；请求再大也没用。 */
export const TEXT_MAX_HITS = 200

/** 防抖时长（设计文档附录 B：文本查询 250ms）。 */
export const TEXT_DEBOUNCE_MS = 250

/**
 * 文本命中的固定分数。
 *
 * 服务端只按遍历顺序给命中，没有相关性可比；60 = shared 打分体系的 substring
 * 档，仅用于满足契约的 0..100 字段。展示顺序由数据源返回顺序决定。
 */
const TEXT_HIT_SCORE = 60

/** 数据源依赖（可注入，单测用它替换真实请求）。 */
export interface TextContributorDeps {
  /** 发请求的实现；默认是 {@link searchText}（走 `/devtools-files/search`）。 */
  readonly searchText?: typeof searchText
  /** 防抖时长；默认 {@link TEXT_DEBOUNCE_MS}。**只为单测可调**，运行时不要传。 */
  readonly debounceMs?: number
}

/**
 * 等 `ms` 毫秒；`signal` 中止时**清掉定时器**并立刻返回 `false`。
 *
 * 不用 `Promise.race` + 永挂 promise：那会留下一个定时器（测试进程也不退出）。
 *
 * @param ms - 等待时长。
 * @param signal - 取消信号。
 * @returns 正常等到了 `true`；被中止 `false`。
 */
function debounceWait(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    /** 中止时清定时器并放行（`once` 让监听器自己摘掉）。 */
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 在标题里找要高亮的区间（**纯函数**）。
 *
 * smart case：查询里有大写字母 → 精确匹配；否则忽略大小写。一行里出现多次就
 * 全部高亮（相邻/重叠不合并 —— 每段都来自一次独立命中）。
 *
 * @param title - 预览行（已 trim）。
 * @param needle - 用户查询（已 trim、非空）。
 * @returns 相对 `title` 的 `[start, end)` 区间；找不到为空数组。
 */
function queryRanges(title: string, needle: string): readonly { readonly start: number; readonly end: number }[] {
  if (needle === '') return []
  const exact = /[A-Z]/u.test(needle)
  const haystack = exact ? title : title.toLowerCase()
  const query = exact ? needle : needle.toLowerCase()
  const ranges: { start: number; end: number }[] = []
  let from = 0
  for (;;) {
    const index = haystack.indexOf(query, from)
    if (index < 0) break
    ranges.push({ start: index, end: index + query.length })
    from = index + query.length
  }
  return ranges
}

/**
 * 一条宿主命中 → 契约结果。
 *
 * @param match - `/devtools-files/search` 的命中。
 * @param needle - 用户查询（已 trim，用来算高亮区间）。
 * @returns 搜索结果。
 */
function matchToHit(match: FilesSearchHit, needle: string): SearchHit {
  const title = match.preview.trim()
  return {
    // 同一行可能有多次命中（列号不同），列号进 id 才能保证选中态稳定且唯一。
    id: `text:${match.path}:${match.line}:${match.column}`,
    kind: 'text',
    title,
    subtitle: `${match.path}:${match.line}`,
    score: TEXT_HIT_SCORE,
    ranges: queryRanges(title, needle),
    target: { type: 'file', path: match.path, line: match.line },
    origin: 'local',
  }
}

/**
 * 造 Text 数据源。
 *
 * `order: 30`、`inAll: 'fallback'` —— 文本命中噪音大、扫得贵，`All` 里只在其它
 * 组合计很少时才出现，且永远排最后（设计文档 §6.3；由壳统一调度）。
 *
 * @param deps - 可注入依赖（单测替换请求实现 / 防抖时长）。
 * @returns 可直接 `searchRegistry.register()` 的数据源。
 */
export function createTextContributor(deps: TextContributorDeps = {}): SearchContributor {
  const request = deps.searchText ?? searchText
  const debounceMs = deps.debounceMs ?? TEXT_DEBOUNCE_MS

  return {
    id: TEXT_CONTRIBUTOR_ID,
    titleKey: 'search.tab.text',
    order: TEXT_CONTRIBUTOR_ORDER,
    inAll: 'fallback',
    async search(query: string, ctx: SearchContext): Promise<SearchBatch> {
      const sessionId = ctx.sessionId
      if (sessionId === undefined) {
        // 壳通常会在没有会话时直接空结果（状态行给中性说明）；这里再兜一次，
        // 保证数据源被单独调用时也不会发一个注定 404 的请求。
        return { hits: [], complete: true, note: t('search.status.noSession') }
      }
      // 空查询不扫：`All` 打开时也会调到这里（fallback 数据源同样被枚举），
      // 没输入就发请求等于白白扫一遍全仓。
      const needle = query.trim()
      if (needle === '') return { hits: [], complete: true }

      // 防抖：连续输入只让最后一次真的发请求；换词 / 关窗时定时器被清掉。
      if (!(await debounceWait(debounceMs, ctx.signal))) return { hits: [], complete: true }
      if (ctx.signal.aborted) return { hits: [], complete: true }

      let payload
      try {
        payload = await request(sessionId, needle, {
          signal: ctx.signal,
          // 尊重壳给的每页签上限（Text=100 / All 兜底=5），但不超过宿主硬上限。
          limit: Math.max(1, Math.min(ctx.limit, TEXT_MAX_HITS)),
        })
      } catch {
        // 中止不是失败；真失败给中性说明，绝不冒泡成白屏。
        if (ctx.signal.aborted) return { hits: [], complete: true }
        return { hits: [], complete: true, note: t('search.status.error') }
      }
      // 请求回来时窗口已经关了 / 换词了：结果作废（壳也会丢弃，这里保持一致）。
      if (ctx.signal.aborted) return { hits: [], complete: true }

      const hits = payload.matches.map((match) => matchToHit(match, needle))
      const notes: string[] = []
      if (payload.truncated) notes.push(t('search.text.truncated'))
      if (!payload.complete) notes.push(t('search.text.incomplete'))
      return {
        hits,
        complete: payload.complete,
        truncated: payload.truncated,
        ...(notes.length === 0 ? {} : { note: notes.join(' · ') }),
      }
    },
  }
}

/**
 * 运行时实例（`client/index.tsx` 直接 register）。
 *
 * 普通对象、没有 React 依赖，跨树复用安全；数据源无状态，单例即可。
 */
export const textContributor: SearchContributor = createTextContributor()

export default textContributor
