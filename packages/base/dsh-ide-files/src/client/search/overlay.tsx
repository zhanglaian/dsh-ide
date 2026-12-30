/**
 * **搜索窗**（IDEA 的 Search Everywhere）—— 第一条竖切。
 *
 * ## 结构
 *
 * - {@link SearchOverlay}：挂在 `shell.overlay` 上的入口，只订阅开关状态；
 * - {@link SearchOverlayOpen}：真正跑查询的壳（订阅会话 / 注册表 / 跑 contributor）；
 * - {@link SearchView}：**纯视图**（props 进、DOM 出），SSR 测试直接渲染它。
 *
 * 之所以拆出纯视图：查询是异步的（效果只在浏览器里跑），`renderToStaticMarkup`
 * 看不到 `useEffect` 的结果。测试要断言"页签 / 分组 / 组尾 / 空态 / 状态行"，
 * 就必须能把一份完整的结果模型直接喂给视图。
 *
 * ## 壳不认识任何具体数据源
 *
 * 页签 = `All` + 注册表里的 contributor；结果按 contributor 返回的批量渲染。
 * Files / Classes / Text 的差别只体现在 contributor 自己的 `titleKey` / `order`
 * / `inAll` 上。唯一"知道具体页签"的地方是**占位文案映射**（页签是内置的
 * all/classes/files/text，文案键按 id 取；将来新数据源退回 all 的占位文案）——
 * 这是本地化文案的需要，不是数据源逻辑。
 *
 * ## 请求生命周期
 *
 * query / 页签 / 会话 / 注册表 任一变化都会 **abort 上一个请求**再发新的；
 * 窗口关闭时组件卸载，同样 abort。单个数据源抛异常只把**它自己**变成空结果 +
 * 中性 note，绝不冒泡成白屏（设计文档 §4.3）。
 *
 * ## 渐进构建的自动重查
 *
 * 数据源用 `complete: false` 表示"我还在建索引，先给你眼前这些"。壳看到任何
 * 一个批次没完成，就过 150ms 重查一次 —— 用户不用再敲一个字才能看到全量结果。
 *
 * ## 状态行只说事实
 *
 * 正常「N 个结果」；加载中 spinner + 「正在搜索」；无会话 / 工作区根失败 /
 * 索引构建中 / 单个数据源异常都只给**中性说明**，不允许出现"功能不可用"这类
 * 红字（那是在告诉用户"你装错了"）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { FileTypeIcon, IconSearchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SearchBatch, SearchContext, SearchContributor, SearchHit } from '@zhangzhian/dsh-ide-shared/search'
import { classSourceOf } from '../editor/class-source.js'
import { t, type FilesLocaleKey } from '../locale/index.js'
import { Spinner } from '../view/ui.js'
import { searchKeyIntent } from './keyboard.js'
import { openSearchTarget } from './open.js'
import { useSearchContributors } from './registry.js'
import { useSearchSession } from './session.js'
import {
  closeSearch,
  SEARCH_ALL_TAB,
  setSearchQuery,
  setSearchTab,
  useSearchState,
  type SearchState,
} from './store.js'

/** All 视图里每个数据源最多渲染几条（组尾给「查看更多」）。 */
const ALL_GROUP_LIMIT = 5

/** All 里每个数据源请求多少条（渲染只取 5，多要一些是为了组尾的 N）。 */
const ALL_MAX_HITS = 20

/** 单页签请求 / 渲染上限（设计文档附录 B：单页签 100 条）。 */
const TAB_MAX_HITS = 100

/**
 * 数据源"还没建完"时的**退避**重查间隔：首屏 400ms，之后逐步拉长到 2s。
 *
 * 原来是固定 150ms。索引构建期会造成两个肉眼可见的问题：状态行 / spinner 每
 * 150ms 闪一次；每次重查还会把所有数据源（含语言服务请求）再跑一遍，打字明显发卡。
 */
export const REFRESH_BACKOFF_MS = [400, 800, 1500, 2000] as const

/**
 * 一次查询最多自动重查多久（30s）。
 *
 * 原来按**次数**封顶（6 次 ≈ 6s）：大仓建索引要十几秒，退避到 6 次就停了，
 * 之后必须再敲一个字才能看到剩下的结果。改成按**时间**预算：只要数据源还说
 * `retryable` 就继续退避，总时长够长（30s）又不至于永远重查下去。
 */
export const REFRESH_BUDGET_MS = 30_000

/**
 * 这一拍该退避多久（**纯函数**，单测直接喂次数与已用时长）。
 *
 * @param attempt - 本次查询已经自动重查了几次（0 = 第一次退避）。
 * @param elapsedMs - 本次退避循环已经跑了多久。
 * @returns 下一次重查前等多少毫秒；`undefined` = 预算用完，停在当前结果。
 */
export function refreshDelayMs(attempt: number, elapsedMs: number): number | undefined {
  if (elapsedMs >= REFRESH_BUDGET_MS) return undefined
  const index = Math.min(Math.max(0, Math.trunc(attempt)), REFRESH_BACKOFF_MS.length - 1)
  return REFRESH_BACKOFF_MS[index] ?? REFRESH_BACKOFF_MS[0]
}

/** 结果列表的 DOM id（combobox 的 aria-controls 指向它）。 */
const LIST_ID = 'dsh-files-search-results'

// ───────────────────── All 兜底：判定与接线（纯逻辑，可直接单测） ─────────────────────

/** All 兜底阈值：其它组命中合计少于这个数才跑（设计文档 §6.3：< 5）。 */
const ALL_FALLBACK_THRESHOLD = 5

/** All 兜底前的空闲等待：用户还在打字时别去扫全仓（设计文档 §6.3：300ms）。 */
const ALL_FALLBACK_IDLE_MS = 300

/** All 里的兜底组最多要几条（设计文档 §6.3：最多 3 条，不是第二个 Text 页签）。 */
const ALL_FALLBACK_MAX_HITS = 3

/** 一次 All 兜底的判定结果。 */
export interface FallbackPlan {
  /** 是否该跑兜底。 */
  readonly run: boolean
  /** 跑之前要空闲多久（可被 abort 打断）。 */
  readonly idleMs: number
  /** 兜底数据源要多少条。 */
  readonly limit: number
}

/**
 * `All` 要不要跑文本兜底（**纯函数**）。
 *
 * 三个条件缺一不可：查询非空（空查询给的是最近记录，不扫内容）、其它组命中
 * 合计 < {@link ALL_FALLBACK_THRESHOLD}、确实注册了 fallback 数据源。
 *
 * @param query - 用户输入（原样；空白也算空）。
 * @param alwaysTotal - 首轮（`inAll: 'always'`）数据源的命中合计。
 * @param fallbackCount - 注册的 `inAll: 'fallback'` 数据源数量。
 * @returns 判定结果；`run: false` 时 idleMs / limit 没有意义。
 */
export function planFallback(
  query: string,
  alwaysTotal: number,
  fallbackCount: number,
  alwaysBuilding = false,
): FallbackPlan {
  // 首轮数据源还在建索引时不跑兜底：壳每 150ms 重查一次，若每次重查都顺带
  // 扫一遍全仓文本（4s 时限），索引建几秒就要多扫十几次。等索引收敛后再兜底。
  const run = !alwaysBuilding && query.trim() !== '' && fallbackCount > 0 && alwaysTotal < ALL_FALLBACK_THRESHOLD
  return { run, idleMs: ALL_FALLBACK_IDLE_MS, limit: ALL_FALLBACK_MAX_HITS }
}

/**
 * 等 `ms` 毫秒；`signal` 中止时**清掉定时器**并立刻返回 `false`。
 *
 * 兜底块用它实现「空闲 300ms」：用户继续输入 / 关窗时 signal 会 abort，定时器
 * 必须清掉 —— 否则每敲一个字都留下一个 300ms 后去扫全仓的幽灵任务。
 *
 * @param ms - 等待时长。
 * @param signal - 取消信号。
 * @returns 正常到点 `true`；被中止 `false`。
 */
export function waitForIdle(ms: number, signal: AbortSignal): Promise<boolean> {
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
 * 本页签**首轮要 collect** 的数据源（**纯函数**）。
 *
 * - 单页签：就那一个；
 * - `All`：只跑 `inAll: 'always'` 的 —— fallback（文本查找）是**兜底**，等
 *   always 结果收敛后由 `planFallback` 判定、空闲 300ms 再单独跑。放进首轮
 *   会让每一次按键都扫一遍整个工作区。
 *
 * @param contributors - 注册表快照（按 order 排序）。
 * @param tab - 当前页签 id。
 * @returns 该收数据的数据源。
 */
export function collectContributorsFor(
  contributors: readonly SearchContributor[],
  tab: string,
): readonly SearchContributor[] {
  if (tab !== SEARCH_ALL_TAB) return contributors.filter((contributor) => contributor.id === tab)
  return contributors.filter((contributor) => contributor.inAll === 'always')
}

/**
 * 本页签**渲染时**参与的数据源（**纯函数**）。
 *
 * 与 `collectContributorsFor` 不同：`All` 里已经跑过的兜底组也要显示（而且永远
 * 排最后，顺序由 `order` 决定）。键盘导航 / 状态行计数都跟这一份走 —— 否则会
 * 出现「状态行说 N 条、列表里却没有文本行」。`inAll: 'never'` 不进 All。
 *
 * @param contributors - 注册表快照（按 order 排序）。
 * @param tab - 当前页签 id。
 * @returns 该显示的数据源。
 */
export function viewContributorsFor(
  contributors: readonly SearchContributor[],
  tab: string,
): readonly SearchContributor[] {
  if (tab !== SEARCH_ALL_TAB) return contributors.filter((contributor) => contributor.id === tab)
  return contributors.filter((contributor) => contributor.inAll !== 'never')
}

/** 一条渲染结果。 */
export interface SearchRowView {
  readonly id: string
  readonly hit: SearchHit
}

/** 一组渲染结果（All 视图的分组；单页签是一组无标题）。 */
export interface SearchGroupView {
  readonly id: string
  /** 组头文案；空串 = 不画组头（单页签视图）。 */
  readonly title: string
  readonly rows: readonly SearchRowView[]
  /** 有更多结果时：其数据源页签 id 与总数（点「查看更多 N 条」切过去）。 */
  readonly more: { readonly tab: string; readonly count: number } | undefined
  /**
   * 组尾的**占位行**（票 03）：数据源还在建索引时，把它的 `note`（已本地化，
   * 例如「正在建立声明索引 · 已扫描 12 个文件」）画成一行进度，而不是留一片空白。
   *
   * 不是可选项：没有 `id` / 不能打开、不参与 ↑↓ 导航，建完（不再 `retryable`）
   * 自动消失、换成真实结果。
   */
  readonly placeholder?: string | undefined
}

/** 纯视图的完整数据模型。 */
export interface SearchViewModel {
  /** 当前页签 id。 */
  readonly tab: string
  readonly tabs: readonly { readonly id: string; readonly title: string }[]
  readonly query: string
  readonly placeholder: string
  /** 输入框右侧的键位提示。 */
  readonly hint: string
  /** 对话框的 aria-label。 */
  readonly label: string
  readonly groups: readonly SearchGroupView[]
  /** 状态行主文案。 */
  readonly status: string
  /** 状态行附注（数据源自述 / 中性降级说明）。 */
  readonly notes: readonly string[]
  readonly loading: boolean
  /** 没有任何结果时的空态文案；`undefined` = 不画（比如无会话）。 */
  readonly emptyText: string | undefined
  /** 当前键盘高亮的行下标（-1 = 没有）。 */
  readonly active: number
}

/** 纯视图的回调（SSR 不传）。 */
export interface SearchViewHandlers {
  readonly onQueryChange?: ((query: string) => void) | undefined
  readonly onTabChange?: ((tab: string) => void) | undefined
  readonly onKeyDown?: ((event: KeyboardEvent<HTMLInputElement>) => void) | undefined
  readonly onRowHover?: ((index: number) => void) | undefined
  readonly onRowOpen?: ((index: number) => void) | undefined
  readonly onMore?: ((tab: string) => void) | undefined
  readonly onClose?: (() => void) | undefined
  readonly inputRef?: { current: HTMLInputElement | null } | undefined
}

/**
 * 把标题按高亮区间画成 `<mark>`。
 *
 * @param props - 标题与区间（相对标题）。
 * @returns 片段。
 */
function TitleMark({
  title,
  ranges,
}: {
  readonly title: string
  readonly ranges: SearchHit['ranges']
}): ReactNode {
  if (ranges.length === 0) return <>{title}</>
  const parts: ReactNode[] = []
  let cursor = 0
  for (const [position, range] of ranges.entries()) {
    const start = Math.max(0, Math.min(range.start, title.length))
    const end = Math.max(start, Math.min(range.end, title.length))
    if (start > cursor) parts.push(<span key={`text-${String(position)}`}>{title.slice(cursor, start)}</span>)
    parts.push(
      <mark className="dsh-files-search-hit" key={`mark-${String(position)}`}>
        {title.slice(start, end)}
      </mark>,
    )
    cursor = end
  }
  if (cursor < title.length) parts.push(<span key="tail">{title.slice(cursor)}</span>)
  return <>{parts}</>
}

/**
 * 纯视图：搜索行 + 页签栏 + 结果列表 + 底栏（键位提示 / 状态）。
 *
 * @param props - 模型与可选回调。
 * @returns 搜索结果面板。
 */
export function SearchView({ model, handlers = {} }: {
  readonly model: SearchViewModel
  readonly handlers?: SearchViewHandlers
}): ReactNode {
  /** 全部行（跨组连续编号：↑↓ 在 All 里跨组移动）。 */
  const rows = useMemo(() => model.groups.flatMap((group) => group.rows), [model.groups])
  /**
   * 有占位行（数据源还在建索引）：这时不画「没有匹配的结果」—— 结果在路上，
   * 说"没有"是错的。
   */
  const hasPlaceholder = useMemo(
    () => model.groups.some((group) => group.placeholder !== undefined),
    [model.groups],
  )
  /** 行 id → 连续下标（跨组）。 */
  const rowIndex = useMemo(() => new Map(rows.map((row, index) => [row.id, index])), [rows])
  const activeRow = model.active >= 0 && model.active < rows.length ? rows[model.active] : undefined
  /** 键位提示按 `·` 拆成独立片段，底部一行读起来才不糊。 */
  const keyHints = useMemo(() => model.hint.split(' · ').filter((part) => part !== ''), [model.hint])
  return (
    <div
      className="dsh-files-search-backdrop"
      data-files-search-overlay=""
      onMouseDown={() => {
        handlers.onClose?.()
      }}
    >
      <div
        className="dsh-files-search-overlay"
        role="dialog"
        aria-modal="true"
        aria-label={model.label}
        onMouseDown={(event) => {
          // 点面板内部不关：只有 backdrop 的 mousedown 关。
          event.stopPropagation()
        }}
      >
        <div className="dsh-files-search-field">
          <span className="dsh-files-search-glyph" aria-hidden="true">
            <IconSearchOutlineRegular size={16} />
          </span>
          <input
            ref={(element) => {
              if (handlers.inputRef !== undefined) handlers.inputRef.current = element
            }}
            className="dsh-files-search-input"
            data-files-search-input=""
            // 组合框语义：焦点永远留在输入框，高亮靠 aria-activedescendant 表达。
            role="combobox"
            aria-expanded="true"
            aria-controls={LIST_ID}
            aria-autocomplete="list"
            aria-label={model.placeholder}
            {...(activeRow === undefined ? {} : { 'aria-activedescendant': `dsh-files-search-option-${String(model.active)}` })}
            autoFocus
            value={model.query}
            placeholder={model.placeholder}
            onChange={(event) => {
              handlers.onQueryChange?.(event.target.value)
            }}
            onKeyDown={(event) => {
              handlers.onKeyDown?.(event)
            }}
          />
        </div>
        <div className="dsh-files-search-tabs" role="tablist" aria-label={model.label}>
          {model.tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={tab.id === model.tab}
              className={tab.id === model.tab ? 'dsh-files-search-tab is-active' : 'dsh-files-search-tab'}
              onClick={() => {
                handlers.onTabChange?.(tab.id)
              }}
            >
              <span className="dsh-files-search-tab-title">{tab.title}</span>
            </button>
          ))}
        </div>
        <div className="dsh-files-search-results" role="listbox" id={LIST_ID} aria-label={model.label}>
          {model.groups.map((group) => (
            <div className="dsh-files-search-group" key={group.id} role="presentation">
              {group.title === '' ? null : <div className="dsh-files-search-group-title">{group.title}</div>}
              {group.rows.map((row) => {
                // 跨组连续编号：All 视图里 ↑↓ 直接跨组走。
                const index = rowIndex.get(row.id) ?? 0
                const active = index === model.active
                const iconPath = fileIconPathOf(row.hit)
                return (
                  <button
                    key={row.id}
                    type="button"
                    role="option"
                    id={`dsh-files-search-option-${String(index)}`}
                    aria-selected={active}
                    data-index={index}
                    className={active ? 'dsh-files-search-result is-active' : 'dsh-files-search-result'}
                    onMouseEnter={() => {
                      handlers.onRowHover?.(index)
                    }}
                    onClick={() => {
                      handlers.onRowOpen?.(index)
                    }}
                  >
                    {iconPath === undefined ? null : (
                      <span className="dsh-files-search-type-icon" aria-hidden="true">
                        <FileTypeIcon path={iconPath} size={15} />
                      </span>
                    )}
                    <span className="dsh-files-search-title">
                      <TitleMark title={row.hit.title} ranges={row.hit.ranges} />
                    </span>
                    {row.hit.subtitle === undefined ? null : (
                      <span className="dsh-files-search-subtitle">{row.hit.subtitle}</span>
                    )}
                    {row.hit.detail === undefined ? null : (
                      <span className="dsh-files-search-detail">{row.hit.detail}</span>
                    )}
                  </button>
                )
              })}
              {group.more === undefined ? null : (
                <button
                  type="button"
                  tabIndex={-1}
                  className="dsh-files-search-more"
                  onClick={() => {
                    handlers.onMore?.(group.more?.tab ?? SEARCH_ALL_TAB)
                  }}
                >
                  {t('search.action.more', { count: group.more.count })}
                </button>
              )}
              {group.placeholder === undefined ? null : (
                // 占位行：不是按钮、不可选中 —— 它只是"还在建"的进度。
                <div className="dsh-files-search-building" role="presentation">
                  {group.placeholder}
                </div>
              )}
            </div>
          ))}
          {rows.length === 0 && model.emptyText !== undefined && !hasPlaceholder ? (
            <div className="dsh-files-search-blank">{model.emptyText}</div>
          ) : null}
        </div>
        <div className="dsh-files-search-footer">
          <span className="dsh-files-search-keys">
            {keyHints.map((part, index) => (
              <span className="dsh-files-search-key" key={`key-${String(index)}`}>
                {part}
              </span>
            ))}
          </span>
          <div className="dsh-files-search-statusline" aria-live="polite">
            {model.loading ? <Spinner /> : null}
            <span className="dsh-files-search-status-text">{model.status}</span>
            {model.notes.map((note, index) => (
              <span className="dsh-files-search-note" key={`note-${String(index)}`}>
                {note}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * 取一个页签的占位文案键。
 *
 * 内置页签（all/classes/files/text）各有一条；将来注册的第三方数据源没有专属
 * 占位文案，退回 All 的通用文案（"输入以搜索"），不会显示成键名。
 *
 * @param tab - 页签 id。
 * @returns locale 键。
 */
function placeholderKeyFor(tab: string): FilesLocaleKey {
  switch (tab) {
    case 'classes':
      return 'search.placeholder.classes'
    case 'files':
      return 'search.placeholder.files'
    case 'text':
      return 'search.placeholder.text'
    default:
      return 'search.placeholder.all'
  }
}

/** 查询结果集合。 */
interface SearchResults {
  /** 已返回的批次（按 contributor id）。 */
  readonly batches: Readonly<Record<string, SearchBatch>>
  readonly loading: boolean
  /** 还有数据源没建完（壳过一会儿自动重查）。 */
  readonly incomplete: boolean
  /** 单个数据源抛异常时的中性说明（不是错误红字）。 */
  readonly failed: boolean
}

/** 初始结果。 */
const NO_RESULTS: SearchResults = { batches: {}, loading: false, incomplete: false, failed: false }

/**
 * `All` 视图的分组（**纯函数**，SSR 测试直接喂批次）。
 *
 * - 每组最多 {@link ALL_GROUP_LIMIT} 条；
 * - 被截断的组给「查看更多 N 条」（切到那个数据源的页签、保留查询）；
 * - 组顺序固定：只由数据源注册时的 `order` 决定，**不按命中数重排**。
 *
 * @param contributors - 本次参与的数据源（已按 order 排序）。
 * @param batches - 各数据源的批次。
 * @returns 分组视图。
 */
export function allGroupViews(
  contributors: readonly SearchContributor[],
  batches: Readonly<Record<string, SearchBatch>>,
): readonly SearchGroupView[] {
  const groups: SearchGroupView[] = []
  for (const contributor of contributors) {
    const batch = batches[contributor.id]
    if (batch === undefined) continue
    // 构建中（数据源还在建索引）把它的自述画成占位行；**零结果也要留一组**，
    // 否则 All 里根本不出现这个页签，用户只能对着一片空白等。
    const placeholder = placeholderOf(batch)
    if (batch.hits.length === 0 && placeholder === undefined) continue
    groups.push({
      id: contributor.id,
      title: t(contributor.titleKey as FilesLocaleKey),
      rows: batch.hits.slice(0, ALL_GROUP_LIMIT).map((hit) => ({ id: hit.id, hit })),
      more:
        batch.hits.length > ALL_GROUP_LIMIT
          ? { tab: contributor.id, count: batch.hits.length }
          : undefined,
      placeholder,
    })
  }
  return groups
}

/**
 * 一个批次的**占位行**文案（`undefined` = 不画）。
 *
 * 只有"还在建"（`retryable`）且数据源给了自述（`note`）时才有：文案由数据源
 * 本地化（"正在建立声明索引 · 已扫描 N 个文件"），壳不认识任何具体数据源，
 * 只负责把它画在结果区、而不是重复一遍在状态行。
 *
 * @param batch - 一个数据源的结果批次。
 * @returns 占位行文案。
 */
export function placeholderOf(batch: SearchBatch): string | undefined {
  if (batch.retryable !== true) return undefined
  const note = batch.note
  return note === undefined || note === '' ? undefined : note
}

/**
 * 运行查询并收集结果（单个数据源失败只影响它自己）。
 *
 * @param contributors - 本次要跑的数据源。
 * @param query - 用户输入。
 * @param sessionId - 当前会话。
 * @param limit - 每个数据源的上限。
 * @param signal - 取消信号。
 * @returns 批次表 + 是否有数据源失败。
 */
async function collect(
  contributors: readonly SearchContributor[],
  query: string,
  sessionId: string,
  limit: number,
  signal: AbortSignal,
): Promise<{ batches: Record<string, SearchBatch>; failed: boolean; failedIds: readonly string[] }> {
  const context: SearchContext = { sessionId, limit, signal }
  const batches: Record<string, SearchBatch> = {}
  const failedIds: string[] = []
  await Promise.all(
    contributors.map(async (contributor) => {
      try {
        batches[contributor.id] = await contributor.search(query, context)
      } catch {
        // 数据源异常 = 它自己空结果 + 一句中性说明；绝不冒泡成白屏。
        failedIds.push(contributor.id)
        batches[contributor.id] = { hits: [], complete: true }
      }
    }),
  )
  return { batches, failed: failedIds.length > 0, failedIds }
}

/**
 * 结果集合的**稳定签名**：只含会影响画面的字段。
 *
 * 后台重查时用它判断"这次和上一批一模一样"——一样就跳过 `setState`。否则每次
 * 重查都会重渲染列表和状态行，看起来就是页面一直在闪。
 *
 * @param batches - 各数据源批次。
 * @returns 可直接比较的字符串。
 */
export function batchesSignature(batches: Readonly<Record<string, SearchBatch>>): string {
  return JSON.stringify(
    Object.keys(batches)
      .sort()
      .map((id) => {
        const batch = batches[id]
        if (batch === undefined) return [id]
        return [
          id,
          batch.hits.map((hit) => hit.id),
          batch.truncated === true,
          batch.complete === false,
          batch.retryable === true,
          batch.note ?? '',
        ]
      }),
  )
}

/**
 * 结果行该用哪个路径画文件类型图标（**纯函数**，单测直接喂命中）。
 *
 * - 文件 / 目录：目标路径（目录去掉尾斜杠，交给平台按目录名分类）；
 * - 类：有工作区路径就用它（`Foo.java` → Java 图标），不再拿"类名"去猜；
 * - 只有 `jdt://`（jar / JDK 里的类）：用类名 + `.java` —— 它打开的是只读源码页签，
 *   按 Java 源码给图标；解析失败退回 `undefined`（宁可不画，也不画一个"未知文件"）。
 *
 * @param hit - 搜索命中。
 * @returns 用于分类的路径；没有时为 `undefined`。
 */
export function fileIconPathOf(hit: SearchHit): string | undefined {
  // 只有「文件 / 类」结果画文件类型图标；文本命中是一行内容，画文件图标会误导。
  if (hit.kind !== 'file' && hit.kind !== 'class') return undefined
  if (hit.target.type === 'file') {
    const path = hit.target.path
    return path.endsWith('/') ? path.slice(0, -1) : path
  }
  if (hit.target.type !== 'class') return undefined
  if (hit.target.path !== undefined && hit.target.path !== '') return hit.target.path
  const uri = hit.target.uri
  if (uri === undefined) return undefined
  const identity = classSourceOf(uri)
  return identity === undefined ? undefined : `${identity.className}.java`
}

/**
 * 打开状态的壳：订阅会话 / 注册表 / 查询状态，跑 contributor。
 *
 * 导出是为了 SSR 冒烟（`react-dom/server` 不能渲染 portal，入口 `SearchOverlay`
 * 会 `createPortal`，所以测试直接渲染这一层，见 `test/client/search-overlay.test.mjs`）。
 *
 * @param props - 当前搜索窗状态（打开状态已在外面判过）。
 * @returns 视图；数据就绪前也会画骨架（loading）。
 */
export function SearchOverlayOpen({ state }: { readonly state: SearchState }): ReactNode {
  const sessionId = useSearchSession()
  const contributors = useSearchContributors()
  // 首帧就按「加载中」画：否则会先闪一下 0 个结果 / 空态，再进入搜索。
  const [results, setResults] = useState<SearchResults>({ ...NO_RESULTS, loading: true })
  const [active, setActive] = useState(0)
  const [refreshTick, setRefreshTick] = useState(0)
  /** 打开失败（比如 jdt 目标）的可读原因：留在状态行，窗口不关。 */
  const [actionNote, setActionNote] = useState<string | undefined>(undefined)
  const inputRef = useRef<HTMLInputElement | null>(null)
  /** 上一次查询的 key：区分"用户换了查询"和"后台重查"。 */
  const lastQueryKeyRef = useRef<string | undefined>(undefined)
  /** 上一次处理过的 `refreshTick`：只有刷新 tick 变了才算后台重查。 */
  const lastRefreshTickRef = useRef(0)
  /** 当前查询已经自动重查了几次（换查询清零；只用来选退避间隔）。 */
  const refreshTicksRef = useRef(0)
  /** 本次退避循环是从什么时候开始的（换查询清零）；预算按它算。 */
  const refreshStartedAtRef = useRef<number | undefined>(undefined)
  /** 上一次结果的签名（重查结果没变就不 setState，避免白渲染）。 */
  const lastSignatureRef = useRef<string>('')
  /** 最新一批结果：重查时用来只重跑"还在建"的数据源。 */
  const latestBatchesRef = useRef<Readonly<Record<string, SearchBatch>>>({})
  const latestFailedRef = useRef(false)
  useEffect(() => {
    latestBatchesRef.current = results.batches
    latestFailedRef.current = results.failed
  }, [results.batches, results.failed])

  /**
   * 页签 = All（永远在）+ 注册表里的数据源（按 order）。
   *
   * 当前页签如果已经不在集合里（数据源被注销），退回 All —— 不能对着一份
   * 不存在的页签发查询。
   */
  const tabs = useMemo(
    () => [
      { id: SEARCH_ALL_TAB, title: t('search.tab.all') },
      ...contributors.map((contributor) => ({
        id: contributor.id,
        title: t(contributor.titleKey as FilesLocaleKey),
      })),
    ],
    [contributors],
  )
  const tab = tabs.some((entry) => entry.id === state.tab) ? state.tab : SEARCH_ALL_TAB
  const query = state.query
  /** 空查询：各页签显示自己的「最近记录」分节（All = 每个数据源一组）。 */
  const emptyQuery = query.trim() === ''

  /**
   * 本次要跑的数据源。
   *
   * - 单页签：就那一个；
   * - `All`：只跑 `inAll: 'always'` 的 —— `fallback`（文本查找）是**兜底**，
   *   等 always 结果收敛后由下面那段按阈值再跑。放进第一轮会让它在每次
   *   按键都扫一遍整个工作区，还会在兜底阶段再跑第二次。
   */
  const targets = useMemo(() => collectContributorsFor(contributors, tab), [contributors, tab])

  /**
   * 渲染 / 键盘导航 / 状态行计数用的数据源：All = always + fallback（兜底组也
   * 显示、按 `order` 排最后），单页签 = 那一个。
   *
   * **收数据的 `targets` 不含 fallback**，这里只是让已经收进 `results.batches`
   * 的文本命中真的出现在列表里 —— 否则状态行计数会比列表行多。
   */
  const viewTargets = useMemo(() => viewContributorsFor(contributors, tab), [contributors, tab])

  /*
   * 换查询 / 页签 / 会话 / 注册表：中止旧请求，重新收集。
   *
   * 后台重查（数据源说"索引还在建"）走另一条路：**只重跑 retryable 的数据源**，
   * 已收敛的结果原样留着。原来的实现每 150ms 把全部数据源重跑一遍、每次都把
   * `loading` 打开 —— 列表和状态行一起闪，语言服务期间还明显发卡。
   */
  useEffect(() => {
    if (sessionId === undefined) {
      lastQueryKeyRef.current = undefined
      refreshTicksRef.current = 0
      refreshStartedAtRef.current = undefined
      lastSignatureRef.current = ''
      setResults(NO_RESULTS)
      return
    }
    const queryKey = `${sessionId}\u0000${tab}\u0000${query}`
    const isRefresh = lastQueryKeyRef.current === queryKey && lastRefreshTickRef.current !== refreshTick
    lastQueryKeyRef.current = queryKey
    lastRefreshTickRef.current = refreshTick
    if (!isRefresh) {
      refreshTicksRef.current = 0
      refreshStartedAtRef.current = undefined
    }
    const previousBatches = latestBatchesRef.current
    const retryIds = isRefresh
      ? Object.keys(previousBatches).filter(
          (id) => previousBatches[id]?.retryable === true && targets.some((item) => item.id === id),
        )
      : []
    if (isRefresh && retryIds.length === 0) {
      // 没有任何数据源还在建索引：结束自动重查（不再白跑一轮）。
      setResults((current) => (current.incomplete ? { ...current, incomplete: false } : current))
      return
    }
    const activeTargets = isRefresh ? targets.filter((item) => retryIds.includes(item.id)) : targets
    const controller = new AbortController()
    let cancelled = false
    if (!isRefresh) setResults((previous) => ({ ...previous, loading: true, incomplete: false }))
    void (async () => {
      const limit = tab === SEARCH_ALL_TAB ? ALL_MAX_HITS : TAB_MAX_HITS
      const primary = await collect(activeTargets, query, sessionId, limit, controller.signal)
      if (cancelled || controller.signal.aborted) return
      const batches: Record<string, SearchBatch> = isRefresh ? { ...previousBatches } : {}
      for (const [id, batch] of Object.entries(primary.batches)) {
        // 重查时某个数据源这次抛了：保留它上一批结果，不要用空列表覆盖。
        if (primary.failedIds.includes(id)) continue
        batches[id] = batch
      }
      let failed = primary.failed || (isRefresh && latestFailedRef.current)
      /*
       * All 的文本兜底：其它组命中合计 < 5 条时，**空闲 300ms** 后才跑
       * `inAll: 'fallback'` 的数据源，最多 3 条（设计文档 §6.3）。
       *
       * 只在**首轮**跑；后台重查不重复扫全仓文本 —— 上一轮的兜底组继续显示，
       * 只有当 always 结果已经多到不需要兜底时才把它撤掉。
       */
      const fallback = contributors.filter((contributor) => contributor.inAll === 'fallback')
      const alwaysTotal = targets.reduce(
        (sum, contributor) => sum + (batches[contributor.id]?.hits.length ?? 0),
        0,
      )
      if (tab === SEARCH_ALL_TAB) {
        if (!isRefresh) {
          const alwaysBuilding = Object.values(batches).some((batch) => batch.retryable === true)
          const plan = planFallback(query, alwaysTotal, fallback.length, alwaysBuilding)
          if (plan.run) {
            if (!(await waitForIdle(plan.idleMs, controller.signal))) return
            const extra = await collect(fallback, query, sessionId, plan.limit, controller.signal)
            if (cancelled || controller.signal.aborted) return
            for (const [id, batch] of Object.entries(extra.batches)) {
              if (extra.failedIds.includes(id)) continue
              batches[id] = batch
            }
            failed = failed || extra.failed
          }
        } else if (alwaysTotal >= ALL_FALLBACK_THRESHOLD) {
          for (const contributor of fallback) delete batches[contributor.id]
        }
      }
      // 只有「还在建索引」的数据源才值得自动重查；文本查找的一次性时限不算。
      const incomplete = Object.values(batches).some((batch) => batch.retryable === true)
      const signature = batchesSignature(batches)
      const unchanged = signature === lastSignatureRef.current
      lastSignatureRef.current = signature
      setResults((current) => {
        // 后台重查结果没变：只同步状态位，不替换结果对象（不触发列表重渲染）。
        if (unchanged && isRefresh) {
          if (current.incomplete === incomplete && current.failed === failed) return current
          return { ...current, incomplete, failed }
        }
        return { batches, loading: false, incomplete, failed }
      })
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
    // refreshTick：数据源说"还没建完"时由下面的退避 effect 推一版重查。
  }, [sessionId, tab, query, targets, contributors, refreshTick])

  // 数据源还在建索引：**退避**重查（400 → 800 → 1500 → 2000ms 循环，30s 预算）。
  useEffect(() => {
    if (!results.incomplete) return
    refreshStartedAtRef.current ??= Date.now()
    const delay = refreshDelayMs(refreshTicksRef.current, Date.now() - refreshStartedAtRef.current)
    if (delay === undefined) return
    const timer = setTimeout(() => {
      refreshTicksRef.current += 1
      setRefreshTick((current) => current + 1)
    }, delay)
    return () => {
      clearTimeout(timer)
    }
  }, [results.incomplete, refreshTick])

  // 换查询 / 页签：高亮回到第一条。
  useEffect(() => {
    setActive(0)
    setActionNote(undefined)
  }, [query, tab])

  /** 非空查询的行：All = 每个数据源前 5 条（含兜底组）；单页签 = 整个批次（≤100 条）。 */
  const queryRows = useMemo<readonly SearchHit[]>(() => {
    if (emptyQuery) return []
    const collected: SearchHit[] = []
    if (tab === SEARCH_ALL_TAB) {
      for (const contributor of viewTargets) {
        const batch = results.batches[contributor.id]
        if (batch === undefined) continue
        for (const hit of batch.hits.slice(0, ALL_GROUP_LIMIT)) collected.push(hit)
      }
      return collected
    }
    const batch = results.batches[tab]
    return batch === undefined ? [] : batch.hits.slice(0, TAB_MAX_HITS)
  }, [emptyQuery, results.batches, tab, viewTargets])

  /** 所有行（跨组连续编号：↑↓ 在 All 里跨组移动）。空查询没有行。 */
  const rows = queryRows

  const activeIndex = rows.length === 0 ? -1 : Math.max(0, Math.min(active, rows.length - 1))

  /**
   * 结果总数。
   *
   * All 视图每个数据源只渲染前 5 条，但状态行该说**总共有多少**（用户据此判断
   * 要不要「查看更多」）；单页签就是列表长度。
   */
  const resultCount = useMemo(() => {
    if (emptyQuery || tab !== SEARCH_ALL_TAB) return rows.length
    // 只统计**渲染集合**里的数据源（含兜底组）：文本命中现在真的会出现在列表里，
    // 计数与列表才对得上（空查询的最近记录仍只来自 always 组）。
    return viewTargets.reduce(
      (sum, contributor) => sum + (results.batches[contributor.id]?.hits.length ?? 0),
      0,
    )
  }, [emptyQuery, tab, rows.length, viewTargets, results.batches])

  /** 状态行文案。 */
  const status = useMemo(() => {
    if (sessionId === undefined) return t('search.status.noSession')
    if (results.loading) return t('search.status.loading')
    return t('search.status.count', { count: resultCount })
  }, [sessionId, results.loading, resultCount])

  /** 状态行附注：数据源自述 + 单个数据源异常 + 打开失败。 */
  const notes = useMemo(() => {
    const collected: string[] = []
    for (const batch of Object.values(results.batches)) {
      // "还在建"的自述已经画成结果区的占位行了，状态行不再重复同一句。
      if (placeholderOf(batch) !== undefined) continue
      if (batch.note !== undefined && batch.note !== '' && !collected.includes(batch.note)) collected.push(batch.note)
    }
    if (results.failed) collected.push(t('search.status.error'))
    if (actionNote !== undefined) collected.push(actionNote)
    return collected
  }, [results.batches, results.failed, actionNote])

  /** 打开某一行。 */
  const openRow = useCallback(
    (index: number) => {
      const hit = rows[index]
      if (hit === undefined || sessionId === undefined) return
      const outcome = openSearchTarget(sessionId, hit.target)
      if (!outcome.ok) {
        // 打不开（本期没有命令执行 / jdt 只读页签）：窗口不关，状态行说明原因。
        setActionNote(outcome.note)
        return
      }
      closeSearch()
    },
    [rows, sessionId],
  )

  /** 切页签：保留查询，光标留在输入框。 */
  const changeTab = useCallback((next: string) => {
    setSearchTab(next)
    // 点击页签按钮后焦点会跑到按钮上；IDEA 的行为是继续打字，所以拉回输入框。
    inputRef.current?.focus()
  }, [])

  /**
   * 键盘：意图判定在 `keyboard.ts`（纯函数，可直接单测），这里只做状态更新。
   */
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      const intent = searchKeyIntent(event.nativeEvent, { rowCount: rows.length, active: activeIndex })
      if (intent === undefined) return
      event.preventDefault()
      switch (intent.type) {
        case 'move':
          setActive(intent.index)
          return
        case 'first':
          setActive(0)
          return
        case 'last':
          setActive(rows.length - 1)
          return
        case 'tab': {
          const index = tabs.findIndex((entry) => entry.id === tab)
          const target = tabs[(index + intent.direction + tabs.length) % tabs.length]
          if (target !== undefined) changeTab(target.id)
          return
        }
        case 'open':
          openRow(activeIndex)
          return
        case 'close':
          closeSearch()
      }
    },
    [rows.length, tabs, tab, changeTab, openRow, activeIndex],
  )

  /**
   * 组：All = 按数据源分组（每组最多 5 + 组尾）；单页签一组无标题。空查询没有组。
   */
  const groups = useMemo<readonly SearchGroupView[]>(() => {
    if (emptyQuery) return []
    if (tab !== SEARCH_ALL_TAB) {
      const batch = results.batches[tab]
      const placeholder = batch === undefined ? undefined : placeholderOf(batch)
      // 零结果但有占位行时也要出一组 —— 这正是"索引在建、还什么都没有"的样子。
      if (queryRows.length === 0 && placeholder === undefined) return []
      return [
        {
          id: tab,
          title: '',
          rows: queryRows.map((hit) => ({ id: hit.id, hit })),
          more: undefined,
          placeholder,
        },
      ]
    }
    return allGroupViews(viewTargets, results.batches)
  }, [emptyQuery, queryRows, tab, viewTargets, results.batches])

  // 空查询不画任何提示：窗口该是紧凑的一条（输入框的 placeholder 已经说明了要做什么）。
  const emptyText =
    rows.length > 0 || emptyQuery || sessionId === undefined || results.loading
      ? undefined
      : t('search.empty.none')

  const model: SearchViewModel = {
    tab,
    tabs: tabs.map((entry) => ({ id: entry.id, title: entry.title })),
    query,
    placeholder: t(placeholderKeyFor(tab)),
    hint: t('search.shortcuts'),
    label: tabs.find((entry) => entry.id === tab)?.title ?? t('search.tab.all'),
    groups,
    status,
    notes,
    loading: results.loading,
    emptyText,
    active: activeIndex,
  }

  return (
    <SearchView
      model={model}
      handlers={{
        onQueryChange: setSearchQuery,
        onTabChange: changeTab,
        onKeyDown,
        onRowHover: (index) => {
          setActive(index)
        },
        onRowOpen: openRow,
        onMore: changeTab,
        onClose: closeSearch,
        inputRef,
      }}
    />
  )
}

/**
 * 覆盖层入口（挂在 `shell.overlay` 上）。
 *
 * ## 为什么要 portal 到 `document.body`
 *
 * `shell.overlay` 渲染在宿主的 `.overlayLayer` 里，那是 `z-index: 20` 的层叠
 * 上下文 —— 窗口背板的 `z-index: 1200` 只在自己那一格里比大小，整棵子树仍然
 * 低于底部工作台（`.dsh-wb-host`，25 / 面板 40）。症状就是用户实拍的那条：
 * 窗口只压暗了编辑器和侧栏，控制台那块原样亮着。
 *
 * portal 到 `document.body` 后层级拿到根上下文里比，和平台 `Modal` 同一档
 * （ADR-0009）。入口这一层做而不是 `SearchView`：纯视图要能被
 * `renderToStaticMarkup` 直接渲染，服务端渲染不支持 portal。
 *
 * @returns 关闭时 `null`，打开时是对话框。
 */
export function SearchOverlay(): ReactNode {
  const state = useSearchState()
  if (!state.open) return null
  return createPortal(<SearchOverlayOpen state={state} />, document.body)
}
