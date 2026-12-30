/**
 * 宿主常驻的声明索引 —— **按工作区缓存、后台构建、请求只读快照**。
 *
 * ## 为什么不能"每次请求现场扫一遍"
 *
 * 类搜索是"按下就要有"的交互：`Ctrl+N` 之后每敲一个字符都查一次。请求侧现场
 * BFS 一遍仓库，就意味着"有没有结果"取决于仓库大小、venv 有没有吃掉预算、
 * 用户等没等够 —— 这正是类搜索对 Python / TS / Go 退化成空白的原因。
 * 所以索引改成工程打开后就在后台建、建完留在内存，请求只拿**此刻的快照**。
 *
 * ## 快照与状态
 *
 * 一个 root 一个 {@link DeclarationIndexEntry}，对外暴露的是它的只读快照
 * （{@link DeclarationIndexSnapshot}）。`phase` 三态：
 *
 * - `cold`：还没有任何构建（`ensure` 一进来就会把它推进到 `building`）；
 * - `building`：后台任务在跑，快照里是**已经扫到的部分**，`scanned` 是进度；
 * - `warm`：这一轮构建走完了整棵树，之后查询是纯内存。
 *
 * `version` 是"内容身份"：每次内容推进就 +1（构建期间按节流推，见
 * `VERSION_TICK_FILES` / `VERSION_TICK_MS`）。客户端拿 `?since=<version>` 轮询，
 * 命中就说明"没有新东西"，连响应体都不用传 —— 这是"构建中的弹窗不闪烁"的
 * 全部机制。
 *
 * ## 为什么没有时限
 *
 * 原来的 4 秒预算是**为请求服务的**（不能让一次 HTTP 等太久）。请求不再等
 * 遍历之后，时限就没有存在的理由了：后台任务慢一点只是"晚点变 warm"，不会
 * 让谁卡住。所以这里传 `Infinity`，只保留三条**结果规模**上限（512KB /
 * 单文件 200 条 / 总量 20000 条）—— 它们挡的是磁盘和内存，不是延迟。
 *
 * ## 为什么实例归路由持有
 *
 * {@link createDeclarationIndex} 是工厂而不是模块级单例：插件挂载时建一个、
 * 卸载时 `dispose()` 掐掉在跑的构建。这样 reload 不会留下一个拿着已死 ctx
 * 继续读盘的孤儿任务，测试之间也不会互相看到对方的 root。
 */
import type { FsDirEntry, FsTarget } from '@deepseek-ai/dsh-fs'
import type { DeclarationHit } from '../contract.js'
import {
  DECLARATIONS_MAX_TOTAL,
  declarationHitsOf,
  isDeclarationSource,
} from './declarations.js'
import { walkWorkspace, type WalkWorkspaceOptions } from './walker.js'
import { WORKSPACE_SKIP_DIRS_AGGRESSIVE, extensionOfPath } from '@zhangzhian/dsh-ide-shared/search'

/** 索引最多保留多少个 root（客户端只缓存 2 个会话，宿主按 root 共享可以更宽）。 */
export const DECLARATION_INDEX_MAX_ROOTS = 4

/**
 * 每种语言的保底条数（方案决策 11）：大 TS 前端不该把一个小 Go 后端挤成 0 条。
 *
 * 2000 是**保底**而不是上限：总量没满时照收；满了之后这门语言仍可再收 2000 条。
 * 路由层的 {@link sliceDeclarationsWithQuota} 用同一个数 —— 索引里保住了 2000
 * 条 Go、切片却按另一个数分，等于白保。
 */
export const DECLARATIONS_LANGUAGE_QUOTA = 2000

/** 构建期间"每多少个文件"推进一次版本。 */
const VERSION_TICK_FILES = 200

/** 构建期间"最多隔多久"推进一次版本（到点也推，哪怕只扫了几个文件）。 */
const VERSION_TICK_MS = 500

/**
 * 没法订阅文件系统时，"读路径上的兜底校验"最短间隔。
 *
 * 工作区会被索引之外的东西改（git checkout、另一个编辑器、命令行里的 `mv`）。
 * 平台支持 `ctx.fs.watch` 时靠事件驱动就够了；不支持时退回到这个节流：**只在
 * 已经有请求进来**的时候顺带校验一轮，免得一个没人看的工作区在后台空转。
 *
 * 30 秒是"用户不会觉得旧"和"不会把磁盘读爆"之间的折中：一次校验只重读变了的
 * 文件，稳态下几乎零成本。
 */
const VERIFY_TTL_MS = 30_000

/** 外部变更回调的 debounce 间隔（一次保存往往连着好几个文件系统事件）。 */
const WATCH_DEBOUNCE_MS = 500

/** 索引构建阶段。 */
export type DeclarationIndexPhase = 'cold' | 'building' | 'warm'

/**
 * 一个文件的校验印记。
 *
 * 平台给的 `ctx.fs` **没有 mtime**：条目的身份是后端自己的不透明
 * {@link FsVersion}（高分辨率 stat 身份，比 mtime 强，远程后端也答得出来）。
 * 后续做"只重解析变了的文件"时，比对的就是它 + 尺寸。
 */
export interface DeclarationStamp {
  /** 后端报告的文件版本（报不出来时为 `undefined`）。 */
  readonly version: string | undefined
  /** 文件字节数（报不出来时按 0）。 */
  readonly size: number
}

/** 某个 root 的索引快照（不可变：每次读都是新对象，调用方改不到索引）。 */
export interface DeclarationIndexSnapshot {
  readonly rootKey: string
  readonly phase: DeclarationIndexPhase
  readonly version: number
  /** 已抽到的声明；`building` 时是"到目前为止"的部分结果。 */
  readonly items: readonly DeclarationHit[]
  /** 已经读过内容的文件数（构建期间实时推进）。 */
  readonly scanned: number
  /** 这一轮构建是否走完了整棵树。 */
  readonly complete: boolean
  /** 是否撞了总量上限（语义与 `/declarations` 的 `truncated` 一致）。 */
  readonly truncated: boolean
  /** 每种语言各多少条（`java` / `py` / `ts` …）。 */
  readonly byLanguage: Readonly<Record<string, number>>
  /** 每个读过内容的文件 → 校验印记。 */
  readonly stamps: ReadonlyMap<string, DeclarationStamp>
}

/**
 * 索引需要的宿主能力：**列目录 + 读正文**。
 *
 * 和 walker 一样写成结构类型，不直接收 `Context`：单测造一个内存假工作区就够，
 * 也把"索引不 stat、不 resolve、不写盘"写进了签名。
 */
export interface DeclarationIndexSource {
  readonly fs: {
    listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>
    readText(target: FsTarget): Promise<string>
    /**
     * 订阅一个目标的外部变更（宿主 `ctx.fs.watch` 的形状）。
     *
     * **可选**：平台/后端不实现时这个成员根本不存在，调用它则会抛。索引把它当
     * 能力探测来做，失败就降级到 TTL 校验 —— 所以这里不能写成必选，否则"不支持
     * watch 的宿主"在类型上就过不去。
     *
     * @param target - 要订阅的目标（这里是工作区根）。
     * @param changed - 变更回调；参数是错误（订阅期间出错）或空（有变化）。
     * @param signal - 取消订阅初始化。
     * @returns 订阅建立后给出关闭函数。
     */
    watch?(
      target: FsTarget,
      changed: (error?: Error) => void,
      signal: AbortSignal,
    ): Promise<() => Promise<void>>
  }
}

/**
 * 一次**写路径变更**。
 *
 * 写入口（保存 / 删除 / 改名 / 上传）比任何后台校验都更清楚"刚刚发生了什么"，
 * 所以它们直接把结果推给索引，索引不必等到下一轮校验才更新 —— 用户按下保存
 * 之后 `Ctrl+N` 立刻能搜到新类，靠的就是这条路径。
 *
 * 三个分支的共同约定：**调用方负责围栏与白名单判断**。索引只认相对路径，
 * 不打开展望工作区、不 `stat`、不 `resolve`。
 */
export type DeclarationIndexChange =
  | {
      readonly kind: 'write'
      /** 工作区相对路径（`/` 分隔）。 */
      readonly path: string
      /** 落盘后的完整正文 —— 调用方手上就有，索引不许再读一次盘。 */
      readonly text: string
      /** 落盘字节数（索引拿它当校验印记，省一轮"变了没有"的重读）。 */
      readonly size: number
      /** 落盘后的后端版本；拿不到就省略（下一轮校验会重读这一个文件）。 */
      readonly version?: string | undefined
    }
  | {
      readonly kind: 'remove'
      /** 被删掉的工作区相对路径；**按前缀**摘，目录删除要连子树一起。 */
      readonly path: string
    }
  | {
      readonly kind: 'rename'
      /** 原来的相对路径（按前缀摘）。 */
      readonly from: string
      /** 改名 / 移动后的相对路径（按前缀重新解析）。 */
      readonly to: string
      /** 改名后的目标（目录改名时是目录本身，索引会重新走一遍这棵子树）。 */
      readonly target: FsTarget
    }

/** 后台 TTL 校验定时器的句柄（Node 下是 `Timeout`；注入的假调度器可以是任意对象）。 */
type DeclarationIntervalHandle = ReturnType<typeof setInterval>

/** 索引的可注入项（只为测试节流用）。 */
export interface DeclarationIndexOptions {
  /**
   * 读时钟。
   *
   * 节流是时间相关的行为，用真实时间去测"500ms 到了没有"必然依赖机器快慢。
   * 注入之后，"每 200 个文件或 500ms，先到者"两条分支都能确定性地测。
   */
  readonly now?: () => number
  /**
   * 兜底校验的最短间隔（毫秒）。
   *
   * 只影响"没法订阅文件系统"时的读路径校验，以及订阅之后被降级的那些 root。
   * 测试要能确定性地触发它，所以留成注入项。
   */
  readonly verifyTtlMs?: number
  /**
   * 外部变更回调的 debounce 间隔（毫秒）。
   *
   * 一次保存往往连着好几个文件系统事件（写临时文件、rename、目录 mtime），
   * 不 debounce 就会把同一批变更校验好几轮。同样为了测试能确定性地等处，留成注入项。
   */
  readonly watchDebounceMs?: number
  /**
   * 周期定时器工厂（默认全局 `setInterval`）。
   *
   * `ctx.fs.watch` 不可用时，外部变更（git checkout / 另一个编辑器 / 命令行里的
   * `mv`）没有任何事件可听，只能靠后台按 TTL 校验。测试要能确定性地"推进 30
   * 秒"而不是真等，所以和 `now` 一样留成注入项。
   */
  readonly setInterval?: (handler: () => void, ms: number) => DeclarationIntervalHandle
  /**
   * 对应 {@link DeclarationIndexOptions.setInterval} 的清理函数。
   *
   * 必须成对注入：dispose 与 LRU 淘汰都要靠它掐掉定时器，否则被挤掉的 root
   * 会留下一只永远在跑的空转定时器。
   */
  readonly clearInterval?: (handle: DeclarationIntervalHandle) => void
}

/** 一个 root 的内部条目（可变；对外只给快照）。 */
interface DeclarationIndexEntry {
  readonly rootKey: string
  readonly root: FsTarget
  readonly source: DeclarationIndexSource
  readonly items: DeclarationHit[]
  readonly stamps: Map<string, DeclarationStamp>
  readonly counts: Map<string, number>
  phase: DeclarationIndexPhase
  version: number
  scanned: number
  complete: boolean
  truncated: boolean
  /** 构建中止用；不在构建中时为 `undefined`。 */
  controller: AbortController | undefined
  /** 上一次推进版本时已扫过的文件数（节流用）。 */
  tickedAtFiles: number
  /** 上一次推进版本时刻（节流用）。 */
  tickedAtMs: number
  /** 上一次与磁盘比对（校验）的时刻；`-Infinity` = 还没校验过。 */
  verifiedAtMs: number
  /** 正在跑的那一轮校验（防重入：TTL 与 watch 抖动不该叠成两轮）。 */
  verifying: Promise<void> | undefined
  /**
   * 外部变更订阅。
   *
   * `undefined` 有**两种**含义，但对行为是同一件事：还没订阅 / 订阅不上
   * （平台不支持、运行中被降级）。两种都只能走 TTL 兜底。
   */
  watch: DeclarationIndexWatchHandle | undefined
  /** 待触发的 debounce 计时器。 */
  watchTimer: ReturnType<typeof setTimeout> | undefined
  /** 后台 TTL 校验定时器（watch 不可用时才有）。 */
  verifyTimer: DeclarationIntervalHandle | undefined
}

/** 一个 root 的订阅句柄。 */
interface DeclarationIndexWatchHandle {
  readonly controller: AbortController
  /** 订阅建立后拿到的关闭函数；握手完成前是 `undefined`。 */
  close: (() => Promise<void>) | undefined
}

/** 宿主常驻声明索引。 */
export interface DeclarationIndex {
  /**
   * 拿某个 root 的当前快照；`cold` 时顺手启动后台构建。
   *
   * **同步、从不 await 遍历**：这是"请求永不阻塞"的全部保证。
   *
   * @param rootKey - 规范化绝对路径（用 `root.targetKey`，不要用会话里的原始写法）。
   * @param root - 工作区根目标。
   * @param source - 列目录 / 读正文的能力（通常是 `ctx`）。
   * @returns 此刻的快照。
   */
  ensure(
    rootKey: string,
    root: FsTarget,
    source: DeclarationIndexSource,
  ): DeclarationIndexSnapshot
  /**
   * 把一次**写路径变更**打进索引，让同一个 root 的快照立刻反映它。
   *
   * 只对**已经在索引里**的 root 生效：没建过索引的 root 什么都没得更新，
   * 下一次 `ensure` 会从磁盘重建一遍。
   *
   * 从不抛错 —— 变更本身已经在磁盘上成功了，让 `applyWrite` 的失败冒到
   * RPC 上等于对用户撒谎。失败的那一轮由后续校验兜底。
   *
   * @param rootKey - 规范化绝对路径（与 `ensure` 用的是同一个键）。
   * @param change - 变更内容。
   */
  applyWrite(rootKey: string, change: DeclarationIndexChange): Promise<void>
  /** 掐掉所有在跑的构建（插件卸载时调）。 */
  dispose(): void
}

/**
 * 造一个索引实例。
 *
 * @param options - 可注入的时钟（测试用）。
 * @returns 索引。
 */
export function createDeclarationIndex(options: DeclarationIndexOptions = {}): DeclarationIndex {
  const now = options.now ?? Date.now
  const verifyTtlMs = options.verifyTtlMs ?? VERIFY_TTL_MS
  const watchDebounceMs = options.watchDebounceMs ?? WATCH_DEBOUNCE_MS
  const setIntervalFn =
    options.setInterval ?? ((handler: () => void, ms: number) => setInterval(handler, ms))
  const clearIntervalFn =
    options.clearInterval ?? ((handle: DeclarationIntervalHandle) => clearInterval(handle))
  /** `Map` 保序 = LRU：命中就删了重插，队首是最久没用的。 */
  const entries = new Map<string, DeclarationIndexEntry>()
  let disposed = false

  const snapshotOf = (entry: DeclarationIndexEntry): DeclarationIndexSnapshot => ({
    rootKey: entry.rootKey,
    phase: entry.phase,
    version: entry.version,
    items: entry.items,
    scanned: entry.scanned,
    complete: entry.complete,
    truncated: entry.truncated,
    byLanguage: Object.fromEntries(entry.counts),
    stamps: entry.stamps,
  })

  /** 到节流点了就把版本 +1：客户端下一个 `since` 轮询就会拿到新快照。 */
  const tick = (entry: DeclarationIndexEntry): void => {
    const at = now()
    const scannedSinceTick = entry.scanned - entry.tickedAtFiles
    if (scannedSinceTick < VERSION_TICK_FILES && at - entry.tickedAtMs < VERSION_TICK_MS) return
    entry.version += 1
    entry.tickedAtFiles = entry.scanned
    entry.tickedAtMs = at
  }

  /**
   * 摘掉一个路径的条目与印记。
   *
   * 按**前缀**匹配而不是等值：删目录 / 改名目录要连整棵子树一起摘，否则子文件
   * 的声明会以旧路径留在快照里 —— 用户点进去是个已经不存在的位置。
   *
   * @param entry - 内部条目。
   * @param prefix - 相对路径（`''` 表示整个工作区）。
   */
  const drop = (entry: DeclarationIndexEntry, prefix: string): void => {
    const matches = (path: string): boolean => path === prefix || path.startsWith(`${prefix}/`)
    for (let at = entry.items.length - 1; at >= 0; at--) {
      const hit = entry.items[at]
      if (hit === undefined || !matches(hit.path)) continue
      entry.items.splice(at, 1)
      const left = (entry.counts.get(hit.language) ?? 0) - 1
      if (left > 0) entry.counts.set(hit.language, left)
      else entry.counts.delete(hit.language)
    }
    for (const rel of [...entry.stamps.keys()]) if (matches(rel)) entry.stamps.delete(rel)
    // `scanned` 的语义就是"读过内容的文件数"，它和印记表天然一一对应。
    entry.scanned = entry.stamps.size
  }

  /**
   * 这门语言在「总量已满」之后还有没有保底余额。
   *
   * @param entry - 内部条目。
   * @param language - 声明语言（`java` / `py` / `ts` …）。
   * @returns 还能再收时为 `true`。
   */
  const underQuota = (entry: DeclarationIndexEntry, language: string): boolean =>
    (entry.counts.get(language) ?? 0) < DECLARATIONS_LANGUAGE_QUOTA

  /**
   * 一个路径的声明语言（口径与 `declarationHitsOf` 写进 `language` 的完全一致）。
   *
   * 用来在**读盘之前**判断这门语言的保底还有没有余额：一个文件的全部声明都来自
   * 同一个扩展名，所以看路径就够了，不必先读正文再丢掉。
   *
   * @param path - 工作区相对路径。
   * @returns 语言标识；没有扩展名时为空串。
   */
  const languageOf = (path: string): string => extensionOfPath(path)?.slice(1) ?? ''

  /**
   * 把一批声明收进快照 —— **构建 / 校验 / 写路径唯一的收口**。
   *
   * 总量没满时按扫描顺序照收；满了之后只收还有语言保底余额的那部分（方案
   * 决策 11）。保底是总量**之外**的名额：它能让一个 30000 文件的 TS 前端不把
   * Go 后端挤成 0，但也不会把总量撑得更大 —— 每门语言最多各加 2000 条。
   *
   * 没收进来的命中不删旧条目：调用方（{@link replace}）在满额时会整文件跳过，
   * 让用户还能找到"上一份内容里的类"。
   *
   * @param entry - 内部条目。
   * @param hits - 一个文件里抽出来的声明（按行号升序）。
   */
  const collect = (entry: DeclarationIndexEntry, hits: readonly DeclarationHit[]): void => {
    for (const hit of hits) {
      if (entry.items.length >= DECLARATIONS_MAX_TOTAL) {
        entry.truncated = true
        if (!underQuota(entry, hit.language)) continue
      }
      entry.items.push(hit)
      entry.counts.set(hit.language, (entry.counts.get(hit.language) ?? 0) + 1)
    }
  }

  /**
   * 用一份**已经拿到的正文**替换某个文件的全部声明与印记。
   *
   * 这是写路径与校验路径唯一的落点：两条路都只重解析**一个文件**，不重扫整棵树。
   *
   * @param entry - 内部条目。
   * @param rel - 相对路径。
   * @param text - 文件正文。
   * @param stamp - 新的校验印记。
   */
  const replace = (
    entry: DeclarationIndexEntry,
    rel: string,
    text: string,
    stamp: DeclarationStamp,
  ): void => {
    /*
     * 已经收满、且这门语言的保底也满了，就不再动条目：先摘掉旧的又一条都装不
     * 进新的，等于把用户正在找的那批类直接从快照里抹掉。带着旧内容但印记更新，
     * 至少不会每个文件都重读。
     */
    if (entry.items.length >= DECLARATIONS_MAX_TOTAL && !underQuota(entry, languageOf(rel))) {
      entry.truncated = true
      entry.stamps.set(rel, stamp)
      entry.scanned = entry.stamps.size
      return
    }
    drop(entry, rel)
    collect(entry, declarationHitsOf(rel, text))
    entry.stamps.set(rel, stamp)
    entry.scanned = entry.stamps.size
  }

  /**
   * 声明索引的遍历选项 —— **构建 / 校验 / 改名重扫三处共用一份**。
   *
   * 三处各写一遍的下场是跳过表或白名单在其中一处悄悄分叉，表现成「构建搜得到、
   * 校验之后又搜不到」。时限一律 `Infinity`：遍历在后台跑，慢只意味着晚点变
   * warm，不该把没走完的树当成"完整"。
   *
   * @param onFile - 逐个文件做什么（构建抽声明、校验对齐磁盘、改名重扫子树）。
   * @returns `walkWorkspace` 的选项。
   */
  const walkOptionsOf = (onFile: WalkWorkspaceOptions['onFile']): WalkWorkspaceOptions => ({
    deadlineMs: Number.POSITIVE_INFINITY,
    skipDirs: WORKSPACE_SKIP_DIRS_AGGRESSIVE,
    shouldReadFile: isDeclarationSource,
    onFile,
  })

  /**
   * 把一个**刚刚搬过来**的目标重新解析进索引。
   *
   * 改名是唯一没有现成正文的写路径（保存有正文、删除只需要摘），所以这里得读盘。
   * 先当目录列一次：列得出来就说明是目录，整棵子树重新走一遍（跳过表与后台构建
   * 用的是同一份）；列不出来就是文件，读一次正文即可。
   *
   * 空目录和读不出来的文件都走"读一次、失败就算了"的同一分支 —— 两种情况都
   * 不该往索引里加条目。
   *
   * @param entry - 内部条目。
   * @param rel - 改名后的相对路径。
   * @param target - 改名后的目标。
   */
  const rescan = async (
    entry: DeclarationIndexEntry,
    rel: string,
    target: FsTarget,
  ): Promise<void> => {
    let direct: FsDirEntry[]
    try {
      direct = await entry.source.fs.listDir(target)
    } catch {
      direct = []
    }
    if (direct.length === 0) {
      try {
        const text = await entry.source.fs.readText(target)
        replace(entry, rel, text, {
          version: undefined,
          size: Buffer.byteLength(text, 'utf8'),
        })
      } catch {
        // 空目录 / 读不出来：没有条目可加，摘旧路径那一步已经做完了。
      }
      return
    }
    await walkWorkspace(
      entry.source,
      target,
      walkOptionsOf(async (dirEntry, fileRel) => {
        const path = rel === '' ? fileRel : `${rel}/${fileRel}`
        const text = await entry.source.fs.readText(dirEntry.target)
        replace(entry, path, text, { version: dirEntry.version, size: dirEntry.size ?? 0 })
      }),
    )
  }

  /**
   * 这个目录项相对印记"没变吗"。
   *
   * 比对的是**后端自己的身份**（`FsVersion`）与尺寸 —— 不比 mtime，因为平台
   * 的 `ctx.fs` 根本不报 mtime，而 `FsVersion` 本来就是比 mtime 强的 stat 身份。
   *
   * 后端报不出版本时一律当"变了"：只有尺寸可比的场景下，同尺寸改内容会被漏掉，
   * 而漏掉的代价是"改完搜不到新类"，比多读一个文件贵得多。
   *
   * @param stamp - 索引里的印记。
   * @param entry - 目录项（`listDir` 现报的）。
   * @returns 没变时为 `true`。
   */
  const unchanged = (stamp: DeclarationStamp | undefined, entry: FsDirEntry): boolean => {
    if (stamp === undefined) return false
    if (stamp.version === undefined || entry.version === undefined) return false
    return stamp.version === entry.version && stamp.size === (entry.size ?? 0)
  }

  /** 一轮校验：把快照对齐到磁盘。 */
  const runVerify = async (entry: DeclarationIndexEntry): Promise<void> => {
    const seen = new Set<string>()
    let touched = 0
    try {
      /*
       * 先单独列一次**根**。
       *
       * `walkWorkspace` 把"列不出的目录"当空目录静默跳过 —— 对一棵没权限的子树
       * 那是对的，但对根是致命的：整棵树都算"没见到"，下面的摘除逻辑会把索引
       * 一次清空。工作区暂时不可达（挂断、权限被收走）时快照必须原样留着，
       * 否则搜索会突然变成空白，而用户什么都没做。
       */
      try {
        await entry.source.fs.listDir(entry.root)
      } catch {
        return
      }
      const result = await walkWorkspace(
        entry.source,
        entry.root,
        walkOptionsOf(async (dirEntry, rel) => {
          // 先记"见过"：读失败的文件也算存在，不能因为读不出来就当成被删了。
          seen.add(rel)
          if (unchanged(entry.stamps.get(rel), dirEntry)) return
          const text = await entry.source.fs.readText(dirEntry.target)
          replace(entry, rel, text, { version: dirEntry.version, size: dirEntry.size ?? 0 })
          touched += 1
        }),
      )
      /*
       * 只有**走完整棵树**才敢断言"谁消失了"：没走完就把没见到的条目摘掉，
       * 等于把还在的文件当删除。遍历不设时限，但这条分支是这个不变量的一部分。
       */
      if (result.complete) {
        for (const rel of [...entry.stamps.keys()]) {
          if (seen.has(rel)) continue
          drop(entry, rel)
          touched += 1
        }
      }
    } finally {
      // 无论成败都记账：失败的那一轮也要被 TTL 节流，否则每次请求都会去撞一次坏盘。
      entry.verifiedAtMs = now()
      // 没变就不推版本：`since` 的全部价值在于"没变化时客户端一个字节都不用收"。
      if (touched > 0) entry.version += 1
    }
  }

  /**
   * 排一轮校验（不抛错、可重入）。
   *
   * @param entry - 内部条目。
   * @returns 这一轮的 Promise；已经有一轮在跑时直接复用。
   */
  const verify = (entry: DeclarationIndexEntry): Promise<void> => {
    const running = entry.verifying
    if (running !== undefined) return running
    const round = runVerify(entry)
      .catch(() => {
        // 校验失败只意味着"这一轮没对上磁盘"：快照继续可用，下一轮再试。
        // 后台任务绝不能把异常抛成未处理的 rejection。
      })
      .finally(() => {
        entry.verifying = undefined
      })
    entry.verifying = round
    return round
  }

  /**
   * 读路径上的兜底校验：`warm` 且距上次校验超过 TTL 时，在后台排一轮。
   *
   * **请求侧不 await 它** —— 这一次拿到的是旧快照，客户端下一轮 `since` 轮询
   * 就能看到新版本。把校验塞进请求路径等于把"外部刚改过"的延迟转嫁给用户。
   *
   * @param entry - 内部条目。
   */
  const maybeVerify = (entry: DeclarationIndexEntry): void => {
    if (disposed || entry.phase !== 'warm') return
    // 订阅可用时由事件驱动；再叠一层 TTL 只是白读磁盘。
    if (entry.watch !== undefined) return
    if (now() - entry.verifiedAtMs < verifyTtlMs) return
    void verify(entry)
  }

  /**
   * 排一次 debounce 后的校验。
   *
   * @param entry - 内部条目。
   */
  const scheduleVerify = (entry: DeclarationIndexEntry): void => {
    if (disposed || entry.watchTimer !== undefined) return
    const timer = setTimeout(() => {
      entry.watchTimer = undefined
      void verify(entry)
    }, watchDebounceMs)
    // 一个待触发的 debounce 不该把进程（或测试）吊着。
    timer.unref?.()
    entry.watchTimer = timer
  }

  /**
   * 挂上后台 TTL 校验定时器。
   *
   * `ctx.fs.watch` 不可用时，只靠"请求进来时顺带校验"等于"没人搜就永远不更新"：
   * 用户切到另一个编辑器改完代码回来按 `Ctrl+N`，看到的是几分钟前的旧快照。
   * 所以 warm 之后自己挂一个周期任务，跑的就是事件驱动那一套校验。
   *
   * 幂等：watch 握手失败降级、构建刚结束两条路都会走到这里，已经挂过 / 还
   * 有订阅 / 还没 warm 都直接返回。
   *
   * @param entry - 内部条目。
   */
  const armVerifyTimer = (entry: DeclarationIndexEntry): void => {
    if (disposed || entry.phase !== 'warm') return
    if (entry.verifyTimer !== undefined || entry.watch !== undefined) return
    const timer = setIntervalFn(() => {
      if (disposed) return
      void verify(entry)
    }, verifyTtlMs)
    // 后台校验不该把进程（或测试进程）吊着。
    timer.unref?.()
    entry.verifyTimer = timer
  }

  /**
   * 摘掉后台 TTL 校验定时器（dispose / LRU 淘汰时）。
   *
   * @param entry - 内部条目。
   */
  const disarmVerifyTimer = (entry: DeclarationIndexEntry): void => {
    if (entry.verifyTimer === undefined) return
    clearIntervalFn(entry.verifyTimer)
    entry.verifyTimer = undefined
  }

  /**
   * 摘掉订阅。
   *
   * @param entry - 内部条目。
   */
  const detachWatch = (entry: DeclarationIndexEntry): void => {
    const handle = entry.watch
    entry.watch = undefined
    if (entry.watchTimer !== undefined) {
      clearTimeout(entry.watchTimer)
      entry.watchTimer = undefined
    }
    if (handle === undefined) return
    // `abort` 管"握手还没完成"，`close` 管"已经订阅上了"。
    handle.controller.abort()
    if (handle.close !== undefined) void handle.close().catch(() => undefined)
  }

  /**
   * 订阅外部变更（能力探测 + 自动降级）。
   *
   * 三种结局：平台没这个成员 → 什么都不做；订阅成功 → 事件驱动校验；订阅抛错
   * → 把 `entry.watch` 摘回 `undefined`，读路径的 TTL 兜底接上。**只试一次**：
   * 每个 root 建条目时试一次，不支持就是每个 root 一次，不会到处重试。
   *
   * @param entry - 内部条目。
   */
  const attachWatch = (entry: DeclarationIndexEntry): void => {
    const watch = entry.source.fs.watch
    if (typeof watch !== 'function') return
    const handle: DeclarationIndexWatchHandle = {
      controller: new AbortController(),
      close: undefined,
    }
    entry.watch = handle
    void Promise.resolve(
      watch.call(
        entry.source.fs,
        entry.root,
        (error) => {
          if (entry.watch !== handle || disposed) return
          // 订阅期间报错：这条路已经不可信，降级到 TTL。
          if (error !== undefined) {
            detachWatch(entry)
            // 事件这条路断了，立刻补上后台 TTL 兜底（warm 之后才会真正挂上）。
            armVerifyTimer(entry)
            return
          }
          scheduleVerify(entry)
        },
        handle.controller.signal,
      ),
    )
      .then((close) => {
        handle.close = close
        // 握手期间就被 dispose / 摘掉了：立刻关掉，别留一个没人管的 watcher。
        if (disposed || entry.watch !== handle) void close().catch(() => undefined)
      })
      .catch(() => {
        // 平台不支持 watch 就是我们唯一能拿到的信号（`watch` 会抛）。
        if (entry.watch === handle) entry.watch = undefined
        // 已经 warm 的 root 立刻退回后台 TTL；还在建的由构建收尾时补挂。
        armVerifyTimer(entry)
      })
  }

  /**
   * 后台构建：走完整棵树，把声明抽进快照。
   *
   * 请求不再等遍历，所以这里**不设时限**：慢只是"晚点变 warm"，不会让谁卡住。
   * 结果规模仍有两条上限：总量 20000（挡内存）与每门语言的保底 2000（挡"大
   * 前端把小后端挤没"）。
   *
   * 撞上总量之后**不停走** —— 后面的子目录里可能还有别的语言，保底名额正是给
   * 它们的；已经满额的语言则连读都不读，免得为装不下的条目白烧 I/O。
   *
   * @param entry - 内部条目。
   * @param signal - 构建中止信号（插件卸载 / LRU 淘汰时 abort）。
   */
  const build = async (entry: DeclarationIndexEntry, signal: AbortSignal): Promise<void> => {
    try {
      const result = await walkWorkspace(
        entry.source,
        entry.root,
        walkOptionsOf(async (dirEntry, rel) => {
          if (signal.aborted) return false
          /*
           * 收满之后：保底也满了的语言不再读（读进来一条都装不下），但**继续走**
           * —— 小语言的文件可能就在后面。跳过任何一条都说明索引不完整。
           */
          if (entry.items.length >= DECLARATIONS_MAX_TOTAL) {
            if (!underQuota(entry, languageOf(rel))) {
              entry.truncated = true
              return
            }
          }
          const text = await entry.source.fs.readText(dirEntry.target)
          entry.stamps.set(rel, { version: dirEntry.version, size: dirEntry.size ?? 0 })
          entry.scanned += 1
          collect(entry, declarationHitsOf(rel, text))
          tick(entry)
        }),
      )
      entry.complete = result.complete
    } catch {
      // 后台任务不该把异常抛给谁：构建失败只意味着"这轮没扫完"。
      entry.complete = false
    } finally {
      entry.phase = 'warm'
      // 收尾必推一次版本：小工作区可能在第一个节流点之前就建完了，
      // 不推的话客户端会一直停在 `since === version` 的空体上，永远看不到 warm。
      entry.version += 1
      entry.controller = undefined
      // watch 订阅不上时，从这一刻起靠后台 TTL 拾起外部变更。
      armVerifyTimer(entry)
    }
  }

  /**
   * 启动一轮后台构建（`cold → building`）。
   *
   * 先把 `version` 自增：客户端第一次拿到的 `since` 就是"构建开始"这一版，
   * 之后按节流继续往前推，客户端才看得见"边建边出"。
   *
   * `verifiedAtMs` 也从此刻起算 —— 构建本身就是第一次与磁盘对齐，TTL 不该从
   * "上一个 root 被访问"之类的时刻算起。
   *
   * @param entry - 内部条目。
   */
  const start = (entry: DeclarationIndexEntry): void => {
    entry.phase = 'building'
    entry.version += 1
    entry.tickedAtFiles = 0
    entry.tickedAtMs = now()
    // 构建就是"第一次与磁盘对齐"：TTL 从这里起算。
    entry.verifiedAtMs = entry.tickedAtMs
    const controller = new AbortController()
    entry.controller = controller
    void build(entry, controller.signal)
  }

  return {
    ensure(rootKey, root, source) {
      const hit = entries.get(rootKey)
      if (hit !== undefined) {
        // 命中就把它挪到队尾（Map 保序 = LRU）。
        entries.delete(rootKey)
        entries.set(rootKey, hit)
        maybeVerify(hit)
        return snapshotOf(hit)
      }
      const entry: DeclarationIndexEntry = {
        rootKey,
        root,
        source,
        items: [],
        stamps: new Map(),
        counts: new Map(),
        phase: 'cold',
        version: 0,
        scanned: 0,
        complete: false,
        truncated: false,
        controller: undefined,
        tickedAtFiles: 0,
        tickedAtMs: 0,
        verifiedAtMs: Number.NEGATIVE_INFINITY,
        verifying: undefined,
        watch: undefined,
        watchTimer: undefined,
        verifyTimer: undefined,
      }
      entries.set(rootKey, entry)
      // 超了就淘汰最久没用的那个（`Map` 队首）—— 不是刚插进来的这个。
      while (entries.size > DECLARATION_INDEX_MAX_ROOTS) {
        const oldest = entries.keys().next()
        if (oldest.done === true || oldest.value === rootKey) break
        const evicted = entries.get(oldest.value)
        evicted?.controller?.abort()
        // 被淘汰的 root 也要退订、掐定时器，否则它会继续收事件、继续排校验，成一个孤儿。
        if (evicted !== undefined) {
          disarmVerifyTimer(evicted)
          detachWatch(evicted)
        }
        entries.delete(oldest.value)
      }
      // 订阅放在构建之前：构建期间发生的变更也该被 debounce 进一轮校验。
      if (!disposed) attachWatch(entry)
      if (!disposed) start(entry)
      return snapshotOf(entry)
    },
    async applyWrite(rootKey, change) {
      const entry = entries.get(rootKey)
      if (entry === undefined || disposed) return
      try {
        if (change.kind === 'write') {
          replace(entry, change.path, change.text, { version: change.version, size: change.size })
          return
        }
        if (change.kind === 'remove') {
          drop(entry, change.path)
          return
        }
        // rename：先按前缀摘掉旧位置（目标已存在是写入口那边拒掉的，所以不必先摘
        // 新前缀），再把新位置重新解析进来。
        drop(entry, change.from)
        await rescan(entry, change.to, change.target)
      } catch {
        // 磁盘上的变更已经成功了，patch 失败不该冒给调用方（那就等于骗人）。
        // 下一轮校验会把这块对齐回来。
      } finally {
        // 无论成败都推版本：宁可让客户端多取一次，也不要出现"改了但版本没动"
        // —— 那样客户端会一直停在 `since` 命中的空体上。
        entry.version += 1
      }
    },
    dispose() {
      disposed = true
      for (const entry of entries.values()) {
        entry.controller?.abort()
        disarmVerifyTimer(entry)
        detachWatch(entry)
      }
      entries.clear()
    },
  }
}
