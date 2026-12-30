/**
 * **声明索引（L2）客户端缓存** —— 类搜索的通用数据源。
 *
 * ## 为什么要有这一层
 *
 * `Classes` 的 L1 只看文件名，只覆盖「一个文件一个主类型」的语言。Python 的
 * `class OrderService`、TypeScript 的 `interface Order` / `type OrderId` 文件名里
 * 根本没有类型名，光靠 L1 搜不到。宿主因此提供了只读的
 * `GET /devtools-files/declarations?session=<id>`（方案 §5.2），按工作区**常驻**
 * 一份声明索引、请求只读快照，按 shared 的语言规则表抽出 `{ name, kind, path, line }`。
 *
 * ## 客户端只做三件事：预取、跟着版本走、把"正在建"说清楚
 *
 * 索引什么时候建、什么时候重扫，都是**宿主的事**（票 01 / 02）。客户端这一层：
 *
 * 1. **按会话缓存**：`Map<sessionId, CacheEntry>`，超过上限只留最近两个会话
 *    （方案 §5.2 的内存预算）。
 * 2. **预取**：会话就绪（{@link prefetchDeclarations}，文件面板挂载时调）就把索引
 *    建起来，用户按 `Ctrl+N` 时才有内存里的东西可查。
 * 3. **版本跟随**：有缓存之后的每次 `ensureDeclarations` 都带
 *    `since=<上次 version>` 轮询一次（按 {@link DECLARATIONS_POLL_INTERVAL_MS}
 *    节流，连续按键不会一键一请求）；宿主版本没变时响应体里**没有 `declarations`**
 *    （≤200 bytes），这里直接复用缓存条目、只更新版本 / 阶段 —— 结果不变就不换
 *    `items` 引用，壳据此不重渲染。
 *
 * 版本命中时"不重渲染"是**引用**语义：`items` 数组原样传下去，React 侧的
 * `batchesSignature` 也就不会变。所以任何"重建条目"的写法（`map`、`slice`、
 * 展开成新数组）在这里都是 bug，不是风格问题。
 *
 * ## TTL 只剩兜底
 *
 * 新鲜度不再靠 {@link DECLARATIONS_CACHE_TTL_MS}（那会带来"5 分钟内的写操作看不见"
 * 和"5 分钟一次的全量重扫"）。现在它只管**宿主不回话**：
 *
 * - 旧宿主响应里没有 `version`（发不了 `since`）→ 只能按 TTL 重拉；
 * - 请求失败 / 404 → 按 TTL 再试，免得每次按键都把失败重放一遍（请求风暴）；
 * - 在途请求超过 TTL 还没回 → 放弃它（序号会让迟到的响应作废）重发一单。
 *
 * ## 并发合并与"旧响应作废"
 *
 * 同一会话同一时刻只有一单在途：后续 `ensureDeclarations` 直接拿缓存回答，不排队、
 * 不重复发。响应回来时对两道闸：**失效代次**（{@link invalidateDeclarations} 之后
 * 才回来的旧响应丢掉）与**请求序号**（被超时重发取代的旧响应丢掉）。
 *
 * ## 降级一律中性
 *
 * - 404（旧宿主没有这条路由 / 未知会话）：`unavailable` —— 数据源只搜文件名，
 *   状态行一次中性说明，之后不再提示；
 * - 网络失败 / 非 2xx / 响应不是 JSON：`failed` —— 说明一句、不抛，L1 照常；
 *   但**已经有可用条目**时保留条目（一次轮询失败不该把列表清空），按 TTL 再试；
 * - 没有会话：`unavailable`，不发请求（数据源通常会先拦掉这种调用）。
 *
 * 不把 `fetch` 的异常抛给数据源：一个增强层坏掉不该让整个搜索窗白屏
 * （设计文档 §4.3 / §14）。
 */
import type {
  DeclarationHit,
  DeclarationsPayload,
  DeclarationsPhase,
  DeclarationsResponse,
  DeclarationsUnchangedPayload,
} from '../../contract.js'
import { DECLARATIONS_ROUTE } from '../../contract.js'
import { t } from '../locale/index.js'

/**
 * 缓存兜底 TTL：5 分钟。
 *
 * **不是新鲜度**（新鲜度由宿主版本决定），只用于"宿主不回话"的三种情况：
 * 旧宿主没有版本号、请求失败、在途请求超时。见文件头。
 */
export const DECLARATIONS_CACHE_TTL_MS = 5 * 60_000

/**
 * 同一会话 `since` 轮询的最小间隔：400ms。
 *
 * `ensureDeclarations` 被 `classes.search()` **每次按键**调用；warm 之后每次都发一
 * 单版本轮询，对远程会话就是「一键一请求」的白噪声。400ms 让连续输入最多 2.5 单/秒，
 * 而版本推进本来也只会晚一拍被看见。
 *
 * **只管版本轮询**：写后兜底 / TTL 的 `stale` 全量必须立即发（"保存后立刻可见"），
 * 不走这个间隔。
 */
export const DECLARATIONS_POLL_INTERVAL_MS = 400

/** 最多同时缓存几个会话的索引；超过就淘汰最旧的那个（方案 §5.2）。 */
const MAX_CACHED_SESSIONS = 2

/**
 * 宿主 `byLanguage` 的语言 id → 展示名。
 *
 * 宿主给的是「扩展名去掉点」（`ts` / `tsx` / `pyi` …），同一种语言会分裂成好几个
 * 键；截断说明要按**语言**讲（`ts` + `tsx` 合成一个 `TypeScript 9 条`），所以先
 * 合成展示名再计数。未知 id 原样大写（至少不会显示成空白）。
 */
const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  java: 'Java',
  kt: 'Kotlin',
  scala: 'Scala',
  cs: 'C#',
  py: 'Python',
  pyi: 'Python',
  ts: 'TypeScript',
  tsx: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  go: 'Go',
  rs: 'Rust',
  php: 'PHP',
  rb: 'Ruby',
}

/** 声明索引的四种状态。 */
export type DeclarationsStatus = 'ready' | 'loading' | 'unavailable' | 'failed'

/**
 * `ensureDeclarations` 返回的状态快照。
 *
 * `items` 在非 `ready` 时恒为空数组（调用方不用再做空值判断）；`ready` 时**可能
 * 是空索引**（仓库里没有可识别的类型声明），两者不一样。
 */
export interface DeclarationsSnapshot {
  readonly status: DeclarationsStatus
  /** 索引条目；`status !== 'ready'` 时为空。 */
  readonly items: readonly DeclarationHit[]
  /** 条数到上限被截断（仍是可用结果，只在状态行说明）。 */
  readonly truncated: boolean
  /** 这一轮构建走完了整棵树；`false` 表示结果可能缺（还在建）。 */
  readonly complete: boolean
  /** 快照版本；旧宿主（没有 `version`）时为 `undefined`。 */
  readonly version: number | undefined
  /** 宿主构建阶段；旧宿主（没有 `phase`）时为 `undefined`。 */
  readonly phase: DeclarationsPhase | undefined
  /**
   * 索引**还没就绪**：首次请求在途，或宿主还在建（`phase === 'building'`）。
   *
   * 数据源据此给 L1 结果 + `retryable`：壳会退避重查，建完自动换成合并结果。
   */
  readonly building: boolean
  /** 已扫描的文件数（构建进度；旧宿主没有这个字段时为 0）。 */
  readonly scanned: number
  /**
   * 有可用条目，但**有一次在途重取可能改变结果**（写操作后的兜底 / TTL 到期）。
   *
   * 和 `building` 分开：`refreshing` 是"马上会变"，`building` 是"还会变多"。
   * 数据源把两者都算成 `retryable`，界面上先显示旧结果，不闪成空列表。
   */
  readonly refreshing: boolean
  /** 已本地化的中性状态说明（UI 原样展示）。 */
  readonly note?: string
}

/** 请求失败的两种性质。 */
export type DeclarationsFailureKind = 'unsupported' | 'failed'

/**
 * 声明索引请求失败。
 *
 * `unsupported` = 404：旧宿主没有这条路由（或会话已失效）——这是**降级**，不是
 * 错误；`failed` = 网络 / 非 2xx / 响应不是 JSON。
 */
export class DeclarationsFetchError extends Error {
  readonly kind: DeclarationsFailureKind
  /** HTTP 状态码；网络层失败时为 0。 */
  readonly status: number

  /**
   * @param kind - 失败性质。
   * @param status - HTTP 状态码（网络层失败传 0）。
   * @param message - 可读原因（只进日志/错误信息，不复用为 UI 文案）。
   */
  constructor(kind: DeclarationsFailureKind, status: number, message: string) {
    super(message)
    this.name = 'DeclarationsFetchError'
    this.kind = kind
    this.status = status
  }
}

/** 造声明索引缓存时要注入的依赖。 */
export interface DeclarationsSourceDeps {
  /** 底层 `fetch` 实现；默认 `globalThis.fetch`。**只为单测可注入**，运行时不要传。 */
  readonly fetch?: typeof fetch
  /** 当前时刻（毫秒）；默认 `Date.now`。**只为单测可调**。 */
  readonly now?: () => number
  /** 兜底 TTL；默认 {@link DECLARATIONS_CACHE_TTL_MS}。**只为单测可调**。 */
  readonly ttlMs?: number
  /** `since` 轮询最小间隔；默认 {@link DECLARATIONS_POLL_INTERVAL_MS}。**只为单测可调**。 */
  readonly pollIntervalMs?: number
}

/** 一个会话的声明索引缓存接口。 */
export interface DeclarationsSource {
  /**
   * 拿一个会话的声明索引（同步；必要时启动后台请求，**不 await**）。
   *
   * 有缓存时顺手带 `since` 轮询一次版本（两次轮询至少隔
   * {@link DECLARATIONS_POLL_INTERVAL_MS}）—— 调用方拿到的永远是**当前**快照，
   * 不用等这一单。
   *
   * @param sessionId - 会话 id；`undefined` 时返回 `unavailable`、不发请求。
   * @returns 状态快照。
   */
  ensureDeclarations(sessionId: string | undefined): DeclarationsSnapshot
  /**
   * 标记缓存过期（写操作后的**兜底**）。
   *
   * 正常路径由宿主 patch 驱动版本自增，下一次 `since` 轮询自然发现；这里只处理
   * "宿主版本没动"（旧宿主 / patch 失败）。**不丢条目**：下一次 ensure 先给旧结果
   * （不闪），同时强制一次全量重取，回来再换。
   *
   * @param sessionId - 只标记这个会话；省略 = 全部。
   */
  invalidateDeclarations(sessionId?: string): void
}

/** 空条目（非 ready 状态的 `items`）。 */
const EMPTY_ITEMS: readonly DeclarationHit[] = Object.freeze([])

/**
 * 响应体是不是**全量**载荷：契约用「有没有 `declarations`」区分两种响应。
 *
 * 空索引也是 `declarations: []`（不是省略字段）—— 所以这里只认字段存在且是数组。
 *
 * @param value - 已确认是对象的 JSON 响应体。
 * @returns 是全量载荷时收窄类型。
 */
function isDeclarationsPayload(value: object): value is DeclarationsPayload {
  return 'declarations' in value && Array.isArray(value.declarations)
}

/**
 * 响应体是不是**版本未变**载荷：宿主省略 `declarations`，用 `version` 表示
 * "你手里那份还是最新的"。
 *
 * @param value - 已确认是对象的 JSON 响应体。
 * @returns 是版本未变载荷时收窄类型。
 */
function isDeclarationsUnchangedPayload(value: object): value is DeclarationsUnchangedPayload {
  return !('declarations' in value) && 'version' in value
}

/**
 * JSON 响应体 → 契约里的两种响应之一。
 *
 * 形状对不上（不是对象 / 既没有 `declarations` 也没有 `version` / `declarations`
 * 不是数组）时抛 `failed`：缓存把它落成中性失败说明，而不是靠猜字段把它当成
 * 「版本未变」或「空索引」。
 *
 * @param value - `response.json()` 的结果（线上数据，未验证）。
 * @param status - HTTP 状态码（进错误信息用）。
 * @returns 契约响应。
 * @throws {DeclarationsFetchError} 形状漂移 → `failed`。
 */
function declarationsResponseOf(value: unknown, status: number): DeclarationsResponse {
  if (value !== null && typeof value === 'object') {
    if (isDeclarationsPayload(value)) return value
    if (isDeclarationsUnchangedPayload(value)) return value
  }
  throw new DeclarationsFetchError(
    'failed',
    status,
    '声明索引响应形状不对（既不是全量也不是版本未变）',
  )
}

/**
 * 发一个声明索引请求。
 *
 * @param performFetch - 实际 `fetch`（单测注入假实现）。
 * @param sessionId - 会话 id。
 * @param since - 上一轮的快照版本；命中时宿主**不返回 `declarations`**。
 *   `undefined` = 要一份全量（首单 / 写后兜底 / 旧宿主）。
 * @param signal - 取消信号（可选）。
 * @returns 宿主响应（全量或版本未变，由 {@link declarationsResponseOf} 判别）。
 * @throws {DeclarationsFetchError} 404 → `unsupported`；其它失败 / 形状漂移 → `failed`。
 */
async function requestDeclarations(
  performFetch: typeof fetch,
  sessionId: string,
  since: number | undefined,
  signal?: AbortSignal,
): Promise<DeclarationsResponse> {
  const query = new URLSearchParams({ session: sessionId })
  if (since !== undefined) query.set('since', String(since))
  let response: Response
  try {
    response = await performFetch(`${DECLARATIONS_ROUTE}?${query.toString()}`, {
      // `exactOptionalPropertyTypes` 下不能把 `undefined` 塞进 `RequestInit.signal`。
      ...(signal === undefined ? {} : { signal }),
      headers: { accept: 'application/json' },
    })
  } catch (cause) {
    // 调用方主动中止：原样抛出，让调用方按「取消」处理（不是失败）。
    if (signal?.aborted === true) throw cause
    throw new DeclarationsFetchError(
      'failed',
      0,
      `声明索引请求失败：${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  if (response.status === 404) {
    throw new DeclarationsFetchError(
      'unsupported',
      404,
      '当前宿主没有声明索引路由（旧宿主或会话已失效）',
    )
  }
  if (!response.ok) {
    // 错误体只取一小段进错误信息，避免把整页 HTML 拷进日志。
    const text = await response.text().catch(() => '')
    throw new DeclarationsFetchError(
      'failed',
      response.status,
      `声明索引请求失败：${String(response.status)} ${text.slice(0, 200)}`,
    )
  }
  let body: unknown
  try {
    body = await response.json()
  } catch (cause) {
    throw new DeclarationsFetchError(
      'failed',
      response.status,
      `声明索引响应不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
  return declarationsResponseOf(body, response.status)
}

/**
 * 拉取一个会话的声明索引（公开入口；数据源一般不直接用它，走
 * {@link ensureDeclarations} 拿缓存）。
 *
 * @param sessionId - 会话 id。
 * @param signal - 取消信号（换查询 / 关窗时可中止；本缓存的后台请求不传）。
 * @returns 宿主响应（不带 `since` 时宿主回全量；类型仍是契约的两种响应之一）。
 * @throws {DeclarationsFetchError} 见 {@link requestDeclarations}。
 */
export async function fetchDeclarations(
  sessionId: string,
  signal?: AbortSignal,
): Promise<DeclarationsResponse> {
  return requestDeclarations((input, init) => globalThis.fetch(input, init), sessionId, undefined, signal)
}

/** 缓存条目。 */
interface CacheEntry {
  /** `ready` / `unavailable` / `failed`（`loading` 不进缓存）。 */
  readonly status: 'ready' | 'unavailable' | 'failed'
  readonly items: readonly DeclarationHit[]
  readonly truncated: boolean
  readonly complete: boolean
  /** 宿主快照版本；旧宿主为 `undefined`（这时退回 TTL 语义）。 */
  readonly version: number | undefined
  readonly phase: DeclarationsPhase | undefined
  readonly scanned: number
  /**
   * 每种语言各多少条（宿主**切片之后**的计数）；旧宿主没有这个字段。
   *
   * 只用于截断说明：大语言把小的挤到只剩几条时，用户要知道"其中 TypeScript
   * 19999 条 / Go 1 条"，而不是一句笼统的"只覆盖了前 N 条"。
   */
  readonly byLanguage: Readonly<Record<string, number>> | undefined
  /** 写入 / 最后一次确认的时刻（TTL 兜底与淘汰依据）。 */
  readonly builtAt: number
  /**
   * 条目可用但已不可信：下一次 ensure 要**强制一次全量**（不发 `since`）。
   *
   * 两个来源：写操作后的 {@link DeclarationsSource.invalidateDeclarations}，
   * 以及 TTL 到期（宿主长时间没被确认过）。
   */
  readonly stale: boolean
}

/** 响应里的 `phase` 只认三个字面量（宿主字段漂移时不猜）。 */
function phaseOf(value: unknown): DeclarationsPhase | undefined {
  return value === 'cold' || value === 'building' || value === 'warm' ? value : undefined
}

/**
 * 响应里的 `byLanguage` → 干净的计数表。
 *
 * 旧宿主没有这个字段（`undefined`）；形状漂移（不是对象、计数不是非负数）时按
 * "没有"处理 —— 截断说明退回旧的笼统文案，而不是显示一堆 `NaN`。
 *
 * @param value - 响应里的原始值。
 * @returns 语言 id → 条数；一个合法条目都没有时 `undefined`。
 */
function byLanguageOf(value: unknown): Readonly<Record<string, number>> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const counts: Record<string, number> = {}
  let any = false
  for (const [language, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) continue
    counts[language] = count
    any = true
  }
  return any ? counts : undefined
}

/**
 * 把宿主的 `byLanguage` 拼成「语言展示名 + 条数」的一句话（`TypeScript 9 条 / Go 1 条`）。
 *
 * 为什么在客户端拼：宿主只报语言 id 与计数（契约里不掺文案）；展示名要跟随
 * 当前语言，而且 `ts` / `tsx` 这种同语言多 id 要合起来算。
 *
 * @param byLanguage - 宿主切片之后的每语言计数。
 * @returns 说明片段；没有可用计数时返回空串（调用方退回旧文案）。
 */
function languageBreakdownOf(byLanguage: Readonly<Record<string, number>> | undefined): string {
  if (byLanguage === undefined) return ''
  const totals = new Map<string, number>()
  for (const [language, count] of Object.entries(byLanguage)) {
    if (!Number.isFinite(count) || count <= 0) continue
    const label = LANGUAGE_LABELS[language.toLowerCase()] ?? language.toUpperCase()
    totals.set(label, (totals.get(label) ?? 0) + count)
  }
  // 条数多的在前（用户最先想知道"占满名单的是谁"）；同分按名字，保证顺序稳定。
  const rows = [...totals.entries()].sort(
    (left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1),
  )
  return rows
    .map(([language, count]) => t('search.status.declarationQuotaEntry', { language, count }))
    .join(' / ')
}

/**
 * 响应 → 缓存条目。
 *
 * 版本命中时响应体里没有 `declarations`（{@link DeclarationsUnchangedPayload}）：
 * 那是"你手里那份还是最新的"，**复用上一份 `items` 引用**、只更新版本与阶段。
 *
 * @param payload - 宿主响应（全量或版本命中）。
 * @param previous - 上一份条目（可能没有：旧响应 / 首单）。
 * @param at - 写入时刻。
 * @returns 新条目。
 */
function entryOf(
  payload: DeclarationsResponse,
  previous: CacheEntry | undefined,
  at: number,
): CacheEntry {
  const version = typeof payload.version === 'number' ? payload.version : undefined
  const phase = phaseOf(payload.phase)
  const full = 'declarations' in payload
  return {
    status: 'ready',
    // 版本命中：沿用旧数组（引用不变 → 壳不重渲染）。没有旧条目时只能是空索引。
    items: full
      ? payload.declarations
      : previous?.status === 'ready'
        ? previous.items
        : EMPTY_ITEMS,
    truncated: payload.truncated === true,
    complete: payload.complete !== false,
    version,
    phase,
    scanned: typeof payload.scanned === 'number' ? payload.scanned : 0,
    // 版本命中时沿用上一份计数（同一份 items 对应同一份 byLanguage）。
    byLanguage: byLanguageOf(payload.byLanguage) ?? (full ? undefined : previous?.byLanguage),
    builtAt: at,
    stale: false,
  }
}

/**
 * 失败 → 缓存条目。
 *
 * 已经有可用条目时**保留它**：一次轮询失败不该把列表清空（用户正在打字），
 * 浏览器本来就把"这一下没通"当成常态。`stale` 清掉，下一次尝试按 TTL 兜底。
 *
 * @param error - 请求失败原因。
 * @param previous - 上一份条目（可能没有）。
 * @param at - 写入时刻。
 * @returns 新条目。
 */
function failureEntry(error: unknown, previous: CacheEntry | undefined, at: number): CacheEntry {
  if (previous !== undefined && previous.status === 'ready') {
    return { ...previous, builtAt: at, stale: false }
  }
  const unsupported = error instanceof DeclarationsFetchError && error.kind === 'unsupported'
  return {
    status: unsupported ? 'unavailable' : 'failed',
    items: EMPTY_ITEMS,
    truncated: false,
    complete: false,
    version: undefined,
    phase: undefined,
    scanned: 0,
    byLanguage: undefined,
    builtAt: at,
    stale: false,
  }
}

/**
 * 缓存条目 → 状态快照（含已本地化的中性说明）。
 *
 * @param entry - 缓存条目。
 * @param refreshing - 是否有一次在途重取可能改变结果。
 * @returns 状态快照。
 */
function snapshotOf(entry: CacheEntry, refreshing: boolean): DeclarationsSnapshot {
  if (entry.status === 'ready') {
    const building = entry.phase === 'building'
    const notes: string[] = []
    if (building) {
      // 构建中：这一句同时是结果区的占位行（数据源把它塞进 note）。
      notes.push(
        `${t('search.building.declarationTitle')} · ${t('search.building.declarationProgress', {
          count: entry.scanned,
        })}`,
      )
    } else if (entry.truncated) {
      /*
       * 截断结果仍然可用，只说「只覆盖了前 N 条」，不是错误。有 `byLanguage`
       * 时把语言分布也讲出来：多语言仓里用户最需要知道的是「小语言有没有被
       * 挤掉」，一句笼统的条数回答不了。
       */
      const languages = languageBreakdownOf(entry.byLanguage)
      notes.push(
        languages === ''
          ? t('search.status.declarationTruncated', { count: entry.items.length })
          : t('search.status.declarationQuota', { count: entry.items.length, languages }),
      )
    } else if (!entry.complete) {
      // 走完了但没扫全（旧宿主的时限）：和截断语义不同（结果可能缺后面的文件）。
      notes.push(t('search.text.incomplete'))
    }
    return {
      status: 'ready',
      items: entry.items,
      truncated: entry.truncated,
      complete: entry.complete,
      version: entry.version,
      phase: entry.phase,
      building,
      scanned: entry.scanned,
      refreshing,
      ...(notes.length === 0 ? {} : { note: notes.join(' · ') }),
    }
  }
  if (entry.status === 'unavailable') {
    return emptySnapshot('unavailable', t('search.status.declarationUnavailable'))
  }
  return emptySnapshot('failed', t('search.status.error'))
}

/**
 * 非就绪状态的快照骨架。
 *
 * `items` / 版本 / 扫描进度这些字段在 loading / unavailable / failed / 没有会话时
 * 取值完全一样，只有 `status` 与那句中性 `note` 不同 —— 加字段只改这里。
 *
 * @param status - 状态（不含 `ready`）。
 * @param note - 已本地化的中性说明。
 * @returns 空快照（`building: false`）。
 */
function emptySnapshot(
  status: Exclude<DeclarationsStatus, 'ready'>,
  note: string,
): DeclarationsSnapshot {
  return {
    status,
    items: EMPTY_ITEMS,
    truncated: false,
    complete: false,
    version: undefined,
    phase: undefined,
    building: false,
    scanned: 0,
    refreshing: false,
    note,
  }
}

/** 加载中快照（首单在途 / 刚刚启动）。 */
function loadingSnapshot(): DeclarationsSnapshot {
  return { ...emptySnapshot('loading', t('search.status.declarationLoading')), building: true }
}

/** 无会话快照（不发一个注定 404 的请求）。 */
function noSessionSnapshot(): DeclarationsSnapshot {
  return emptySnapshot('unavailable', t('search.status.noSession'))
}

/** "这一单要带什么 `since`" 的三种答案。 */
const NO_POLL = Symbol('no-poll')

/**
 * 下一次请求带什么版本。
 *
 * - 条目已过期（{@link CacheEntry.stale}）：`undefined` = 全量兜底；
 * - 失败 / 不支持：`NO_POLL` —— 等 TTL 兜底，不要让每次按键都重放一次失败；
 * - 旧宿主没有版本号：`NO_POLL` —— 发不了 `since`，只能等 TTL；
 * - 其余：`version` —— 版本命中就只回进度字段。
 *
 * @param entry - 缓存条目。
 * @returns `since` 值 / 不发请求。
 */
function pollSinceOf(entry: CacheEntry): number | undefined | typeof NO_POLL {
  if (entry.stale) return undefined
  if (entry.status !== 'ready') return NO_POLL
  if (entry.version === undefined) return NO_POLL
  return entry.version
}

/**
 * 造一个声明索引缓存。
 *
 * 导出工厂而不只导出单例：单测需要互相隔离的缓存（也才能注入假 `fetch` /
 * 假时钟），运行时用 {@link declarationSource}。
 *
 * @param deps - 可注入依赖。
 * @returns 缓存接口。
 */
export function createDeclarationsSource(deps: DeclarationsSourceDeps = {}): DeclarationsSource {
  const performFetch: typeof fetch =
    deps.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const now = deps.now ?? Date.now
  const ttlMs = deps.ttlMs ?? DECLARATIONS_CACHE_TTL_MS
  const pollIntervalMs = deps.pollIntervalMs ?? DECLARATIONS_POLL_INTERVAL_MS

  /** 按会话缓存（模块级单例才有意义；工厂实例各有一份，测试互不干扰）。 */
  const cache = new Map<string, CacheEntry>()
  /**
   * 失效代次：请求发出时记下当时的值，回来时再对一次 —— 中途被 invalidate 的
   * 旧响应就作废，不会把刚标记过期的索引又写回去。
   */
  const generations = new Map<string, number>()
  /**
   * 请求序号：在途请求超时被重发时 +1。迟到的旧响应序号对不上，直接丢 ——
   * 否则"超时重发"会让更旧的快照覆盖更新的。
   */
  const sequences = new Map<string, number>()
  /** 在途请求（按会话）：`ensure` 看到它就直接用缓存回答，不重复发。 */
  const inflight = new Map<string, { readonly token: object; readonly startedAt: number }>()
  /**
   * 每会话最后一次 `since` 轮询的时刻（节流依据）。
   *
   * 只记轮询，不记全量：首单之后第一次版本轮询应当立刻发（数据刚到，马上对一次
   * 版本不浪费），写后兜底 / TTL 的全量也从不经过这里。
   */
  const lastPollAt = new Map<string, number>()

  /** 距上一次 `since` 轮询是否已经够久。 */
  const pollDue = (sessionId: string): boolean => {
    const last = lastPollAt.get(sessionId)
    return last === undefined || now() - last >= pollIntervalMs
  }

  /** 缓存超上限时淘汰最旧的会话（保留 `keep`）。 */
  const pruneCache = (keep: string): void => {
    if (cache.size <= MAX_CACHED_SESSIONS) return
    const oldestFirst = [...cache.entries()].sort((left, right) => left[1].builtAt - right[1].builtAt)
    for (const [sessionId] of oldestFirst) {
      if (cache.size <= MAX_CACHED_SESSIONS) break
      if (sessionId !== keep) cache.delete(sessionId)
    }
  }

  /** 后台拉一单并写缓存；失败也写（否则壳会一直重试、把失败重放成请求风暴）。 */
  const startFetch = (sessionId: string, since: number | undefined): void => {
    const generation = generations.get(sessionId) ?? 0
    const sequence = (sequences.get(sessionId) ?? 0) + 1
    sequences.set(sessionId, sequence)
    const previous = cache.get(sessionId)
    const token = {}
    inflight.set(sessionId, { token, startedAt: now() })
    void (async () => {
      let entry: CacheEntry
      try {
        const payload = await requestDeclarations(performFetch, sessionId, since)
        entry = entryOf(payload, previous, now())
      } catch (error) {
        entry = failureEntry(error, previous, now())
      }
      // 中途被失效 / 被超时重发取代：这份响应已经过时，丢弃。
      if ((generations.get(sessionId) ?? 0) !== generation) return
      if ((sequences.get(sessionId) ?? 0) !== sequence) return
      cache.set(sessionId, entry)
      pruneCache(sessionId)
    })()
      .finally(() => {
        // 只清自己的令牌：失效后新一轮请求可能已经占位。
        if (inflight.get(sessionId)?.token === token) inflight.delete(sessionId)
      })
      // 理论上走不到（try/catch 已兜住），但绝不能让后台任务变成未处理的 rejection。
      .catch(() => undefined)
  }

  const ensureDeclarations = (sessionId: string | undefined): DeclarationsSnapshot => {
    if (sessionId === undefined) return noSessionSnapshot()

    let cached = cache.get(sessionId)
    /*
     * TTL 兜底：宿主长时间没被确认过（旧宿主没有版本号 / 刚失败过 / 上一单一直
     * 没回来）就把条目标成过期，下面会强制一次全量。常规路径永远走不到这里 ——
     * 每次按键的 `since` 轮询会不断刷新 `builtAt`。
     */
    if (cached !== undefined && !cached.stale && now() - cached.builtAt >= ttlMs) {
      cached = { ...cached, stale: true }
      cache.set(sessionId, cached)
    }
    if (cached === undefined) {
      if (!inflight.has(sessionId)) startFetch(sessionId, undefined)
      return loadingSnapshot()
    }

    const pending = inflight.get(sessionId)
    if (pending !== undefined) {
      // 在途请求超过 TTL 还没回：宿主不回话，放弃它（序号会让迟到的响应作废）。
      if (now() - pending.startedAt >= ttlMs) {
        const since = pollSinceOf(cached)
        startFetch(sessionId, since === NO_POLL ? undefined : since)
      }
    } else {
      const since = pollSinceOf(cached)
      if (since === undefined) {
        // 写后兜底 / TTL 到期：**全量立即发**，不节流（"保存后立刻可见"）。
        startFetch(sessionId, undefined)
      } else if (since !== NO_POLL && pollDue(sessionId)) {
        lastPollAt.set(sessionId, now())
        startFetch(sessionId, since)
      }
    }
    // `refreshing` 只报"马上会变"的兜底重取：常规版本轮询不改结果，不该让壳再查一遍。
    return snapshotOf(cached, cached.stale && inflight.has(sessionId))
  }

  const invalidateDeclarations = (sessionId?: string): void => {
    const markStale = (id: string): void => {
      // 代次 +1：在途的那一单回来时会对不上，被丢弃；顺手松开在途位，
      // 让下一次 ensure 立刻发兜底全量（而不是等一个已经作废的响应回来）。
      generations.set(id, (generations.get(id) ?? 0) + 1)
      inflight.delete(id)
      const entry = cache.get(id)
      if (entry !== undefined) cache.set(id, { ...entry, stale: true })
    }
    if (sessionId === undefined) {
      for (const id of new Set([...cache.keys(), ...inflight.keys()])) markStale(id)
      return
    }
    markStale(sessionId)
  }

  return { ensureDeclarations, invalidateDeclarations }
}

/**
 * 运行时唯一的声明索引缓存。
 *
 * 数据源（`contributors/classes.ts`）与 FilesPanel 的预取 / 失效都落在同一个实例上，
 * 所以写操作之后的兜底重取一定能命中搜索窗下次查询要读的那份缓存 —— 这是
 * "新建的类马上能搜到"的关键。
 */
export const declarationSource: DeclarationsSource = createDeclarationsSource()

/**
 * 拿当前会话的声明索引（同步；必要时启动后台请求 / 版本轮询）。
 *
 * @param sessionId - 会话 id。
 * @returns 状态快照。
 */
export function ensureDeclarations(sessionId: string | undefined): DeclarationsSnapshot {
  return declarationSource.ensureDeclarations(sessionId)
}

/**
 * 提示声明索引**该开始建了**（会话就绪 / 文件面板挂载时调一次）。
 *
 * 只是 `ensureDeclarations` 的意图化别名：同会话重复调用是幂等的（有缓存就只
 * 轮询一次版本，在途就合并），所以挂在 mount effect 上不会重复建索引。
 *
 * @param sessionId - 会话 id；没有会话时什么都不做。
 */
export function prefetchDeclarations(sessionId: string | undefined): void {
  if (sessionId === undefined) return
  declarationSource.ensureDeclarations(sessionId)
}

/**
 * 标记声明索引过期（写操作之后的**兜底**，正常路径由宿主 patch 驱动版本变化）。
 *
 * @param sessionId - 只标记这个会话；省略 = 全部。
 */
export function invalidateDeclarations(sessionId?: string): void {
  declarationSource.invalidateDeclarations(sessionId)
}
