/**
 * 统一搜索的**跨包契约** —— 纯类型，不依赖运行时，宿主与客户端都可以 import。
 *
 * 这里只描述「一次查询的输入输出」，不描述数据源怎么实现：页签由
 * {@link SearchContributor} 注册出来，搜索窗只认这些类型，不认识任何具体数据源。
 * 契约一旦发布，其它插件（将来的 endpoints / actions）也会实现它，所以改动要按
 * 兼容性对待。
 */

/** 结果类型。v1 只有 class / file / text 三种真正产出。 */
export type SearchKind = 'class' | 'file' | 'text' | 'symbol' | 'action'

/**
 * 打开目标。
 *
 * class 允许只有 `uri`（`jdt://` 这类语言服务目标，没有工作区路径），
 * 也允许 `path` 与 `uri` 同时存在（本地声明索引 + 语言服务都认识它）。
 */
export type SearchTarget =
  | { readonly type: 'file'; readonly path: string; readonly line?: number; readonly column?: number }
  | { readonly type: 'class'; readonly path?: string; readonly uri?: string; readonly line: number }
  | { readonly type: 'command'; readonly commandId: string }

/** 一条结果。 */
export interface SearchHit {
  /** 稳定 id：contributor + 目标，用于选中态（同一查询重跑时不能变）。 */
  readonly id: string
  readonly kind: SearchKind
  /** 主标题（文件名 / 类名 / 文本命中的那一行）。 */
  readonly title: string
  /** 包名 / 目录这类补充信息。 */
  readonly subtitle?: string
  /** 文本命中的预览行。 */
  readonly detail?: string
  /**
   * 分数：0..100，跨数据源可比较（内部 0..1000 用 `scoreToHundred` 归一）。
   */
  readonly score: number
  /** 相对 `title` 要高亮的字符区间；相邻/重叠的已经合并。 */
  readonly ranges: readonly { readonly start: number; readonly end: number }[]
  readonly target: SearchTarget
  /** 本地索引算出来的，还是语言服务给的。 */
  readonly origin: 'local' | 'language-service'
}

/** 一次查询的结果批次。 */
export interface SearchBatch {
  readonly hits: readonly SearchHit[]
  /** 结果被截断了（上限命中 / 扫描未完成）。 */
  readonly truncated?: boolean
  /** 数据源认为这次查询已经完整覆盖（没有「还在索引」之类的保留）。 */
  readonly complete?: boolean
  /**
   * 数据源还在建索引，过一会儿再查一次可能会有更多结果。
   *
   * 只给「会自己建索引」的数据源用（类索引 / 语言服务）：搜索窗看到它会自动重查一次。
   * 一次性扫描（文本查找的 4 秒时限）**不要**置 true —— 那不是「还没建完」，
   * 重查只会把整次扫描重跑一遍。
   */
  readonly retryable?: boolean
  /** 数据源自己的状态说明（已在数据源里本地化，UI 原样展示）。 */
  readonly note?: string
}

/** 查询上下文（由搜索窗提供，contributor 只读）。 */
export interface SearchContext {
  readonly sessionId: string | undefined
  /** 本页签最多要多少条。 */
  readonly limit: number
  /** 新查询到来 / 窗口关闭时 abort 上一个查询。 */
  readonly signal: AbortSignal
}

/** 一个页签 = 一个数据源。 */
export interface SearchContributor {
  /** 'classes' | 'files' | 'text' | 以后 'endpoints' —— 注册表内唯一。 */
  readonly id: string
  /** locale key（八套语言都要有）。 */
  readonly titleKey: string
  /** 页签与 All 分组里的展示顺序（只看它，不看注册顺序）。 */
  readonly order: number
  /** All 页签里的参与方式：always = 总是跑；fallback = 其它结果稀少时才跑。 */
  readonly inAll: 'always' | 'fallback' | 'never'
  search(query: string, ctx: SearchContext): Promise<SearchBatch>
}
