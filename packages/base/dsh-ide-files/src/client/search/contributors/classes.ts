/**
 * **Classes 数据源（L1 文件名 + L2 声明索引）**—— 没有任何语言服务也能搜到项目里的类。
 *
 * ## L1 是什么（零成本、即时）
 *
 * 对约定「一个文件一个主类型」的语言，**文件名就是类名**：`OrderService.java`
 * 就是 `OrderService`。这一级零 IPC、即时可用，是 `Ctrl+N` 打开后第一秒就能看到
 * 结果的那一层；L2 声明索引还没就绪时它必须先站住。
 *
 * 语言知识**只允许出现在本文件**（设计文档 §4.6 不变量 1）：扩展名白名单、
 * 特殊文件名、标识符规则都集中在这里，壳与匹配逻辑不认识任何语言。
 *
 * ## L2 是什么（宿主扫描、按会话缓存）
 *
 * 宿主扫一遍工作区、按 shared 的语言规则表抽出类型声明（Python 的 `class`、
 * TypeScript 的 `interface` / `type` / `enum` …），客户端在
 * `search/declarations.ts` 里按会话缓存。每次 `search()`（**含空查询**）都会
 * 触发 `ensureDeclarations`：有缓存同步命中，没有就后台拉一单、先返回 `loading`。
 * 空查询只给最近类（不把整份索引倒出来），但照样预取 —— 弹窗一打开索引就开始建。
 *
 * ## 三级合并
 *
 * - 合并键 `name + '\0' + (path ?? uri)`；同名不同路径都保留（不同包下的同名类
 *   很常见）；
 * - **优先级 L3 > L2 > L1**：L3（语言服务）的行号 / 容器最准，L2（声明索引）次之，
 *   L1（文件名）只知道类型在这个文件里；同键留高优先级；
 * - 查询用共享的 **`matchText`**（不是 `matchName`）：它多一档驼峰首字母，
 *   `OS` → `OrderService`；分数用 `scoreToHundred` 归一，和其它数据源同一把尺子；
 * - 排序：分数降序 → 名字 → 路径 → 行号 → id（同一查询两次结果顺序必须一致）。
 *
 * ## L3 语言服务（可选增强，票 08 / 09）
 *
 * v2 编辑器语言 API 可用时，Classes 对非空查询**并行**问工作区符号
 * （`workspaceSymbols`，带查询的 abort signal）。这一层只收**类型类**结果
 * （LSP `SymbolKind` 5 / 10 / 11 / 19 / 23，见 {@link CLASS_SYMBOL_KINDS}）：
 * Classes 页签不搜方法 / 字段。
 *
 * **混合仓按语言 fan-out（票 09）**：一个工作区里可能同时有 Java + TS / Python
 * 服务声明了 `workspaceSymbols`，宿主端点一次只答一个服务。所以这里用语言表的
 * `languageId` / `extensions` / `capabilities.workspaceSymbols` 加上文件名索引里
 * **实际出现的扩展名**，决定要问哪几门语言（装着的服务不算数：纯 Java 仓不会去
 * 起 TS 服务），每门语言带 `languageId` 并发查询、合并去重（{@link mergeClassHitLevels}）。
 * 某一路失败只丢自己；单语言工作区 / 索引还没就绪时仍然只发一次请求，行为与旧版
 * 一致。计划逻辑见 {@link workspaceSymbolLanguagePlan}。
 *
 * 没有工作区路径、只有 `jdt://` 这类 URI 的库类**不再过滤**：标题用
 * `classSourceOf` 解析出的类名（解析失败退回符号名），副标题是来源标签
 * （`JDK · java.base` / jar 文件名），点开走只读类源码页签（`open.ts`）。
 *
 * ## 降级（一律中性，设计文档 §8 降级矩阵）
 *
 * - 索引在途（首次请求 / 宿主还在建 / 写后兜底重取）：给 L1 + `retryable: true`
 *   + 「正在建立声明索引 · 已扫描 N 个文件」；壳把这句话画成结果区的**占位行**，
 *   并按 `retryable` 退避重查（400ms 起，30s 预算），就绪后无缝换成合并结果；
 * - 404（旧宿主 / 未知会话）：只搜文件名，状态行提示**一次**「宿主不支持声明索引」，
 *   之后不再提示；
 * - 网络失败：说明一句、不抛，L1 照常；
 * - 索引截断 / 未扫完：结果照用，状态行分别说明；
 * - **没装语言服务**（没 runs / 没有语言声明 workspaceSymbols 能力）：整层安静
 *   缺席，结果与「只有本地索引」完全一致，**不额外给 note**；
 * - **语言服务未就绪**（启动 / 索引中）：只给一句「正在索引」的中性说明；
 * - **语言服务报错 / 超时**：空增强结果 + 一句中性说明；异常永不抛给壳。
 *
 * ## 结果
 *
 * - 主标题 = 类名（文件 stem / 声明名 / 库类类名），副标题 = 限定名或库来源；
 *   限定名按语言算（`qualifierOf`：Java 包名 / Python 模块路径 / Go 目录末段 /
 *   TS 相对目录），同名不同限定名靠它区分；
 * - **目录不进 Classes**（文件名不是类名）；`module-info` / `package-info` /
 *   非法标识符由共享的 `isIgnoredDeclarationFile` + 本地标识符判定挡掉；
 * - 空查询 → 最近打开的类（按工作区根分组、上限 30、localStorage 持久化）。
 *
 * 目标：有工作区路径时为 `{ type: 'class', path, line }`（L2 用声明行，L1 只知道
 * 类型在这个文件里、用第 1 行）；只有 `jdt://` 的库类为
 * `{ type: 'class', uri, line }`，打开动作与其它类目标在 `open.ts` 里分派。
 */
import type { SearchBatch, SearchContributor, SearchHit } from '@zhangzhian/dsh-ide-shared/search'
import {
  extensionOfPath,
  isIgnoredDeclarationFile,
  matchText,
  qualifierOf,
  scoreToHundred,
} from '@zhangzhian/dsh-ide-shared/search'
import type { DeclarationHit } from '../../../contract.js'
import { classSourceOf, isClassSourceUri } from '../../editor/class-source.js'
import type {
  EditorLanguageApi,
  EditorLanguageDescriptor,
  EditorLanguageWorkspaceSymbol,
  EditorLanguageWorkspaceSymbols,
} from '../../editor/editor-language.js'
import { getEditorLanguageApi, getEditorLanguages } from '../../editor/editor-language.js'
import { t } from '../../locale/index.js'
import type { IndexedName } from '../../tree/name-index.js'
import { ensureDeclarations as ensureDeclarationIndex } from '../declarations.js'
import type { DeclarationsSnapshot, DeclarationsSource } from '../declarations.js'
import { cachedSearchRoot, resolveSearchRoot } from '../session.js'
import { ensureNameIndexSnapshot } from './files.js'

/** 数据源 id（= Classes 页签 id）。 */
export const CLASSES_CONTRIBUTOR_ID = 'classes'

/** 页签 / All 分组顺序（All=0 / Classes=10 / Files=20 / Text=30）。 */
export const CLASSES_CONTRIBUTOR_ORDER = 10

/** 单页签最多渲染多少条（设计文档附录 B：单页签 100 条）。 */
export const CLASSES_MAX_HITS = 100

/**
 * L1 认的扩展名：这些语言约定「一个文件一个主类型」。
 *
 * 这是本文件之外**不允许**出现的语言知识；扩展名的语言含义见设计文档 §5.2。
 */
const CLASS_EXTENSIONS: ReadonlySet<string> = new Set(['.java', '.kt', '.scala', '.cs'])

/** 合法类名：字母 / `_` / `$` 开头，后面是字母数字下划线美元符。 */
const CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/u

/**
 * LSP `SymbolKind` 里属于「类型」的五个值：**5 Class / 10 Enum / 11 Interface /
 * 19 Object / 23 Struct**。
 *
 * `record` / `annotation` 没有独立的 `SymbolKind`：jdtls 实测把 record 报成
 * Class（少数实现报 Object）、annotation 报成 Interface。所以这里**不猜测**，
 * 以服务返回的 kind 为准 —— 落在五个值里就进 Classes，Method / Field 等一律丢。
 *
 * 用 `ReadonlySet` 而不是数组：每次查询都要对符号列表做 `has()`，这是热路径。
 */
export const CLASS_SYMBOL_KINDS: ReadonlySet<number> = new Set([5, 10, 11, 19, 23])

/**
 * 这个 LSP `SymbolKind` 是不是「类型」。
 *
 * @param kind - 服务返回的 `SymbolKind` 数字。
 * @returns 属于 {@link CLASS_SYMBOL_KINDS} 时 `true`。
 */
export function isTypeSymbolKind(kind: number): boolean {
  return CLASS_SYMBOL_KINDS.has(kind)
}

/**
 * LSP 的 0-based 行 → 打开目标用的 1-based 行。
 *
 * @param line - 服务返回的 0-based 行。
 * @returns 至少为 1 的整数行号。
 */
function editorLineOf(line: number): number {
  return Math.max(1, Math.trunc(Number.isFinite(line) ? line : 0) + 1)
}

/** 一个类候选（从文件名推导，还没有分数）。 */
export interface ClassCandidate {
  /** 类名 = 文件名 stem。 */
  readonly name: string
  /** 工作区相对路径。 */
  readonly path: string
  /** 限定名（由共享的 `qualifierOf` 推导；根目录下的类是空串）。 */
  readonly qualifier: string
}

/**
 * 文件名 → 名字主体（去掉最后一个扩展名）。
 *
 * @param name - 文件名（含扩展名）。
 * @returns stem；`Name.java` → `Name`。
 */
function stemOfName(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? name : name.slice(0, dot)
}

/**
 * 从文件名索引条目里挑出**类候选**（**纯函数**，单测直接喂条目）。
 *
 * 排除：目录、非白名单扩展名、`module-info` / `package-info`、非法标识符
 * （`my-class`、`123`、空格…）。
 *
 * @param entries - 会话文件名索引条目。
 * @returns 类候选（保持输入顺序；不匹配的条目直接跳过）。
 */
export function classCandidatesOf(entries: readonly IndexedName[]): readonly ClassCandidate[] {
  const candidates: ClassCandidate[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file') continue
    const extension = extensionOfPath(entry.path)
    if (extension === undefined || !CLASS_EXTENSIONS.has(extension)) continue
    // `module-info` / `package-info` 即便正则命中也不能出现在类搜索里。
    if (isIgnoredDeclarationFile(entry.path)) continue
    const name = stemOfName(entry.name)
    if (!CLASS_NAME.test(name)) continue
    candidates.push({ name, path: entry.path, qualifier: qualifierOf(entry.path, extension) })
  }
  return candidates
}

/**
 * 一条结果需要的排序键比较（分数降序 → 名字 → 路径 → 行号 → id）。
 *
 * 用 `<` 而不是 `localeCompare`：排序结果必须与运行环境的语言无关（测试 / 不同
 * 系统上同分条目的顺序要一致）。
 *
 * @param left - 一条结果。
 * @param right - 一条结果。
 * @returns 比较结果。
 */
function compareHits(left: SearchHit, right: SearchHit): number {
  if (left.score !== right.score) return right.score - left.score
  if (left.title !== right.title) return left.title < right.title ? -1 : 1
  const leftPath = left.target.type === 'class' ? (left.target.path ?? '') : ''
  const rightPath = right.target.type === 'class' ? (right.target.path ?? '') : ''
  if (leftPath !== rightPath) return leftPath < rightPath ? -1 : 1
  // 同一文件里可能有多条声明（一个文件多个类型）——行号兜底保证顺序确定。
  const leftLine = left.target.type === 'class' ? left.target.line : 0
  const rightLine = right.target.type === 'class' ? right.target.line : 0
  if (leftLine !== rightLine) return leftLine - rightLine
  if (left.id !== right.id) return left.id < right.id ? -1 : 1
  return 0
}

/** 一次限定名查询的拆分结果（拆法见 {@link splitQualifiedQuery}）。 */
interface QualifiedQuery {
  readonly qualifier: string
  readonly name: string
}

/**
 * 按**最后一个** `.` 把查询拆成「限定名 + 类名」。
 *
 * 为什么是最后一个：限定名自己可以含 `.`（Java 包名、Python 模块路径），类名是
 * 标识符、不可能含 `.`。从右往左拆，整段限定名才算数。查询里没有 `.` 时
 * `qualifier` 为空 —— 下半段的过滤整体不生效，行为与拆分逻辑引入前逐字一致。
 *
 * @param key - 已 trim 的查询串。
 * @returns 限定名（可能没有）与类名（可能为空：用户只输了个结尾的 `.`）。
 */
function splitQualifiedQuery(key: string): QualifiedQuery {
  const dot = key.lastIndexOf('.')
  if (dot === -1) return { qualifier: '', name: key }
  return { qualifier: key.slice(0, dot), name: key.slice(dot + 1) }
}

/**
 * 已算出的限定名与用户输入的限定名匹配到哪一档。
 *
 * 段后缀而不是裸 `endsWith`：`ders` 不该命中 `orders`、`app` 不该命中
 * `src/myapp`。分隔符两种都要认 —— 点分（Java / Python）与 `/`（TS 相对目录）。
 *
 * @param actual - `qualifierOf` 算出来的限定名。
 * @param wanted - 用户输入的限定名；空串表示没输。
 * @returns `2` 精确命中 / `1` 段后缀命中 / `0` 不命中。
 */
function qualifierRankOf(actual: string, wanted: string): 0 | 1 | 2 {
  if (wanted === '') return 0
  const value = actual.toLowerCase()
  const needle = wanted.toLowerCase()
  if (value === needle) return 2
  if (!value.endsWith(needle)) return 0
  const boundary = value[value.length - needle.length - 1]
  return boundary === '.' || boundary === '/' ? 1 : 0
}

/**
 * 已算出的限定名是否满足用户输入的限定名（大小写不敏感，按**段后缀**比较）。
 *
 * @param actual - `qualifierOf` 算出来的限定名。
 * @param wanted - 用户输入的限定名；空串表示没输（不做过滤）。
 * @returns 是否通过过滤。
 */
function qualifierMatches(actual: string, wanted: string): boolean {
  return wanted === '' || qualifierRankOf(actual, wanted) > 0
}

/**
 * 限定名加权从名字分里**预留**多少分：名字匹配先压到 0..92，再把 8 分按档位
 * 补回去。不直接相加再 clamp 到 100 —— 同名精确命中本来就在 100 分，那样精确
 * 与后缀会被一起截成 100，加权等于没加。
 */
const QUALIFIER_SCORE_HEADROOM = 8

/** 精确限定名拿到全部预留分；段后缀命中拿一半。 */
const QUALIFIER_EXACT_BONUS = QUALIFIER_SCORE_HEADROOM
const QUALIFIER_SUFFIX_BONUS = QUALIFIER_SCORE_HEADROOM / 2

/**
 * 一条命中最终的分数（0..100）：`matchText` 的名字分 + 限定名档位。
 *
 * 用户**没输限定名**时原样返回 `scoreToHundred`，与拆分逻辑引入前逐字一致；
 * 输了限定名才让「精确限定名 > 段后缀命中 > 仅类名命中」体现在排序上。
 *
 * @param nameScore - `matchText` 的内部原始分（0..1000）。
 * @param actual - 这条结果自己的限定名。
 * @param wanted - 用户输入的限定名。
 * @returns 0..100 的最终分数。
 */
function qualifiedScoreOf(nameScore: number, actual: string, wanted: string): number {
  const base = scoreToHundred(nameScore)
  if (wanted === '') return base
  const rank = qualifierRankOf(actual, wanted)
  if (rank === 0) return base
  const scaled = Math.round((base * (100 - QUALIFIER_SCORE_HEADROOM)) / 100)
  return Math.min(100, scaled + (rank === 2 ? QUALIFIER_EXACT_BONUS : QUALIFIER_SUFFIX_BONUS))
}

/** 一次限定名查询里的命中：高亮区间原样来自 `matchText`，分数叠了限定名档位。 */
interface QualifiedMatch {
  /** 要高亮的字符区间（不随加权变化）。 */
  readonly ranges: NonNullable<ReturnType<typeof matchText>>['ranges']
  /** 最终分数。 */
  readonly score: number
}

/**
 * 一条候选 / 声明是否该出现在这次查询里：先按类名走 `matchText`，再用限定名过滤。
 *
 * @param qualifier - 这条结果自己的限定名。
 * @param parsed - 拆好的查询。
 * @param name - 类名。
 * @returns 命中信息；类名不命中或限定名不符返回 `undefined`。
 */
function matchWithQualifier(
  qualifier: string,
  parsed: QualifiedQuery,
  name: string,
): QualifiedMatch | undefined {
  const match = matchText(name, parsed.name)
  if (match === undefined) return undefined
  if (!qualifierMatches(qualifier, parsed.qualifier)) return undefined
  return { ranges: match.ranges, score: qualifiedScoreOf(match.score, qualifier, parsed.qualifier) }
}

/**
 * 从内存索引条目里筛出类命中（**纯函数**，单测直接喂条目）。
 *
 * @param entries - 会话文件名索引条目。
 * @param query - 原始关键词（用共享 `matchText`：支持驼峰首字母）。
 * @param limit - 最多返回多少条。
 * @returns 排好序的类结果。
 */
export function classSearchHits(
  entries: readonly IndexedName[],
  query: string,
  limit: number,
): readonly SearchHit[] {
  const key = query.trim()
  if (key === '') return []
  const parsed = splitQualifiedQuery(key)
  const hits: SearchHit[] = []
  for (const candidate of classCandidatesOf(entries)) {
    const match = matchWithQualifier(candidate.qualifier, parsed, candidate.name)
    if (match === undefined) continue
    hits.push({
      id: `class:${candidate.path}`,
      kind: 'class',
      title: candidate.name,
      ...(candidate.qualifier === '' ? {} : { subtitle: candidate.qualifier }),
      score: match.score,
      ranges: match.ranges,
      target: { type: 'class', path: candidate.path, line: 1 },
      origin: 'local',
    })
  }
  hits.sort(compareHits)
  return hits.slice(0, Math.max(0, limit))
}

/**
 * 从宿主声明索引里筛出类命中（**纯函数**，单测直接喂声明）。
 *
 * L2 的精度来自声明行号：目标定位到声明所在行，而不是文件第 1 行。副标题是
 * `qualifierOf` 给的限定名（Python 模块路径 / Go 目录末段 / TS 相对目录 / Java
 * 包名），和 L1 的展示完全一致，合并后看不出两级的差别。
 *
 * 同一文件里的多个类型都会出现（id 带行号才唯一）；同名 + 同路径的重复声明只留
 * 第一条（宿主遍历是浅层优先，第一条通常就是外层声明）。
 *
 * @param declarations - 宿主声明索引条目。
 * @param query - 原始关键词（用共享 `matchText`：支持驼峰首字母）。
 * @param limit - 最多返回多少条。
 * @returns 排好序的类结果。
 */
export function declarationSearchHits(
  declarations: readonly DeclarationHit[],
  query: string,
  limit: number,
): readonly SearchHit[] {
  const key = query.trim()
  if (key === '') return []
  const parsed = splitQualifiedQuery(key)
  const unique = new Map<string, SearchHit>()
  for (const declaration of declarations) {
    const qualifier = qualifierOf(declaration.path)
    const match = matchWithQualifier(qualifier, parsed, declaration.name)
    if (match === undefined) continue
    // 合并键：同名 + 同路径（不同路径的同名类都要保留）。
    const dedupeKey = `${declaration.name}\u0000${declaration.path}`
    if (unique.has(dedupeKey)) continue
    unique.set(dedupeKey, {
      // 同一文件多个类型 → 行号进 id，选中态才唯一且稳定。
      id: `class:${declaration.path}:${String(declaration.line)}`,
      kind: 'class',
      title: declaration.name,
      ...(qualifier === '' ? {} : { subtitle: qualifier }),
      score: match.score,
      ranges: match.ranges,
      target: { type: 'class', path: declaration.path, line: declaration.line },
      origin: 'local',
    })
  }
  const hits = [...unique.values()]
  hits.sort(compareHits)
  return hits.slice(0, Math.max(0, limit))
}

/**
 * 语言服务的工作区符号 → 类命中（**纯函数**，单测直接喂符号）。
 *
 * - **只收类型**：`kind` 不在 {@link CLASS_SYMBOL_KINDS} 里的（方法、字段、构造器、
 *   变量…）直接丢弃 —— 这是 Classes 页签，不是旧的「符号」模式；
 * - 有工作区路径：普通类结果，行号用语言服务的（比正则声明索引准），副标题是
 *   限定名（`qualifierOf`）；
 * - 只有 `jdt://`：库类结果**保留**，标题用 `classSourceOf` 的类名（解析失败退回
 *   符号名），副标题是来源标签（`JDK · java.base` / jar 文件名）；打开走只读类
 *   源码页签；
 * - 既没有路径、URI 也不是 `jdt://`：打不开，丢弃（不制造「点了没反应」的行）。
 *
 * 分数仍用本地共享的 `matchText`：语言服务自己的排序不能跨数据源比较，且同一
 * 查询两次结果的顺序必须一致（设计文档 §6.4）。
 *
 * @param symbols - `workspaceSymbols` 返回的原始符号。
 * @param query - 原始关键词（用共享 `matchText`：支持驼峰首字母）。
 * @param limit - 最多返回多少条。
 * @returns 排好序的类结果。
 */
export function languageClassSearchHits(
  symbols: readonly EditorLanguageWorkspaceSymbol[],
  query: string,
  limit: number,
): readonly SearchHit[] {
  const key = query.trim()
  if (key === '') return []
  const parsed = splitQualifiedQuery(key)
  const hits: SearchHit[] = []
  /** 同一批语言服务结果里按「类名 + 路径 / URI」去重（服务端偶尔会给重复行）。 */
  const seen = new Set<string>()
  for (const symbol of symbols) {
    if (!isTypeSymbolKind(symbol.kind)) continue
    const line = editorLineOf(symbol.line)
    if (symbol.path !== undefined && symbol.path !== '') {
      const qualifier = qualifierOf(symbol.path)
      const match = matchWithQualifier(qualifier, parsed, symbol.name)
      if (match === undefined) continue
      const dedupeKey = `${symbol.name}\u0000${symbol.path}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      hits.push({
        id: `class:${symbol.path}:${String(line)}`,
        kind: 'class',
        title: symbol.name,
        ...(qualifier === '' ? {} : { subtitle: qualifier }),
        score: match.score,
        ranges: match.ranges,
        target: { type: 'class', path: symbol.path, line },
        origin: 'language-service',
      })
      continue
    }
    // 只有 jdt:// 这种「语言服务自己就是源码来源」的目标能打开；其它无路径行丢弃。
    // 判据复用 class-source 的 URI 判定，别在搜索模块里写 scheme 字面量（ADR-0028）。
    if (!isClassSourceUri(symbol.uri)) continue
    /*
     * 库类没有路径 → 没有限定名。用户输了限定名时它按「匹配不上」处理（不然
     * `orders.Order` 里混进 JDK 的 Order 就没法收敛范围）；没输限定名时照旧保留。
     */
    if (parsed.qualifier !== '') continue
    const match = matchText(symbol.name, parsed.name)
    if (match === undefined) continue
    const identity = classSourceOf(symbol.uri)
    const title = identity?.className ?? symbol.name
    const dedupeKey = `${title}\u0000${symbol.uri}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const subtitle = identity?.origin ?? symbol.container
    hits.push({
      id: `class:${symbol.uri}:${String(line)}`,
      kind: 'class',
      title,
      ...(subtitle === undefined || subtitle === '' ? {} : { subtitle }),
      score: scoreToHundred(match.score),
      // 标题可能被 `classSourceOf` 改写过（`Map$Entry` → `Entry`），区间对不上就不画。
      ranges: title === symbol.name ? match.ranges : [],
      target: { type: 'class', uri: symbol.uri, line },
      origin: 'language-service',
    })
  }
  hits.sort(compareHits)
  return hits.slice(0, Math.max(0, limit))
}

/**
 * 一条类命中在合并里的键（名称 + 路径 / URI）。
 *
 * @param hit - 类命中。
 * @returns 合并键。
 */
function hitKey(hit: SearchHit): string {
  const path = hit.target.type === 'class' ? (hit.target.path ?? hit.target.uri ?? '') : ''
  return `${hit.title}\u0000${path}`
}

/** 一级类结果（按优先级从高到低）。 */
export interface ClassHitLevels {
  /** L3：语言服务（行号 / 容器最准）。 */
  readonly language?: readonly SearchHit[]
  /** L2：宿主声明索引（正则，行号通常准）。 */
  readonly declaration?: readonly SearchHit[]
  /** L1：文件名（只知道类型在这个文件里）。 */
  readonly local?: readonly SearchHit[]
}

/**
 * L1 / L2 / L3 三级结果合并去重（**纯函数**，合并策略的唯一实现）。
 *
 * - 合并键 `name + '\0' + (path ?? uri)`；
 * - **优先级 L3 > L2 > L1**：同键留高优先级（语言服务的行号 / 容器最准）；
 * - 同名不同路径都保留；
 * - 先合并再排序截断（三级各自给的是候选，不是最终顺序）。
 *
 * @param levels - 三级结果（缺哪级都不影响，顺序与字段名无关）。
 * @param limit - 最多返回多少条。
 * @returns 合并、排序、截断后的结果。
 */
export function mergeClassHitLevels(
  levels: ClassHitLevels,
  limit: number,
): readonly SearchHit[] {
  const merged = new Map<string, SearchHit>()
  for (const group of [levels.language, levels.declaration, levels.local]) {
    if (group === undefined) continue
    for (const hit of group) {
      const key = hitKey(hit)
      if (!merged.has(key)) merged.set(key, hit)
    }
  }
  const hits = [...merged.values()]
  hits.sort(compareHits)
  return hits.slice(0, Math.max(0, limit))
}

/**
 * L1 文件名结果 + L2 声明结果合并去重（**纯函数**，L3 缺席时的兼容入口）。
 *
 * 等价于 `mergeClassHitLevels({ declaration, local })`：声明结果优先（行号更准），
 * 同名不同路径都保留。票 08 起三级合并统一走 {@link mergeClassHitLevels}，保留这个
 * 名字只是为了不改既有调用点与测试。
 *
 * @param localHits - L1（文件名级）结果。
 * @param declarationHits - L2（声明索引）结果。
 * @param limit - 最多返回多少条。
 * @returns 合并、排序、截断后的结果。
 */
export function mergeClassHits(
  localHits: readonly SearchHit[],
  declarationHits: readonly SearchHit[],
  limit: number,
): readonly SearchHit[] {
  return mergeClassHitLevels({ declaration: declarationHits, local: localHits }, limit)
}

/** 一次语言服务增强的结果（**永不 reject**）。 */
interface LanguageClassBatch {
  /** L3 类结果（只含类型类）。 */
  readonly hits: readonly SearchHit[]
  /** 需要放到状态行的中性说明（未就绪 / 报错 / 超时）。 */
  readonly note?: string
}

/** 单门语言查询的归一结果（内部；各语言互不影响）。 */
type LanguageQueryOutcome =
  | { readonly kind: 'hits'; readonly hits: readonly SearchHit[] }
  | { readonly kind: 'indexing' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'silent' }

/**
 * 要按语言分别查询的计划（{@link workspaceSymbolLanguagePlan} 的纯函数结果）。
 */
export interface WorkspaceSymbolLanguagePlan {
  /** 要按 `languageId` 分别查询的语言（按语言表注册顺序）。 */
  readonly languages: readonly EditorLanguageDescriptor[]
  /**
   * 工作区里还没观察到任何文件扩展名（文件名索引未就绪 / 空工作区）：
   * 调用方退化为旧的一次查询（不带 `languageId`），保持启动期与单语言工作区
   * 的行为不变。
   */
  readonly fallbackToSingle: boolean
}

/**
 * 装的这套语言服务里，有没有任何一路声明了 `workspaceSymbols` 能力。
 *
 * 用来区分「没装语言服务」（安静降级、不加 note）与「服务该答却没答 / 答失败」
 * （中性 note）：`workspaceSymbols` 的 `supported: false` 两种情况共用，单看返回值
 * 分不出来。
 *
 * @param languages - runs 拉到的语言表快照。
 * @returns 至少一路有语言服务且声明了工作区符号能力时 `true`。
 */
function hasWorkspaceSymbolService(languages: readonly EditorLanguageDescriptor[]): boolean {
  return languages.some(
    // 旧 runs 的缺省能力位可能是 undefined：只有明确 true 才算「有服务」。
    (descriptor) =>
      descriptor.hasLanguageService === true && descriptor.capabilities?.workspaceSymbols === true,
  )
}

/**
 * 工作区文件名索引里出现过的扩展名集合（小写、带点）。
 *
 * @param entries - 会话文件名索引条目。
 * @returns 文件扩展名集合（目录 / 无扩展名条目跳过）。
 */
function workspaceExtensionsOf(entries: readonly IndexedName[]): ReadonlySet<string> {
  const extensions = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'file') continue
    const extension = extensionOfPath(entry.path)
    if (extension !== undefined) extensions.add(extension)
  }
  return extensions
}

/**
 * 从语言表 + 工作区实际出现的扩展名，决定要按语言分别查哪些服务（**纯函数**）。
 *
 * 为什么不能凭「装了服务」就查：混合仓里 Java + TS + Python 三个服务都装着，但
 * 纯 Java 仓库里没有任何 `.ts` / `.py` 文件 —— 对它们发请求会平白把 TS / Python
 * 服务拉起来（几百 MB 的进程，纯属浪费），而且结果还必然是空的。
 *
 * 规则：
 * - 只考虑 `hasLanguageService === true` 且声明了 `workspaceSymbols` 能力的描述；
 * - 描述里的 `extensions` 与「索引里出现过的扩展名」有交集才算这门语言存在；
 * - 索引还一条文件都没有（刚打开 / 构建中）：返回 `fallbackToSingle: true`，
 *   调用方走旧的一次查询（这时无法判断工作区语言，保持旧行为最稳）。
 *
 * @param languages - runs 拉到的语言表快照。
 * @param entries - 会话文件名索引条目（可能还在渐进构建中）。
 * @returns 查询计划。
 */
export function workspaceSymbolLanguagePlan(
  languages: readonly EditorLanguageDescriptor[],
  entries: readonly IndexedName[],
): WorkspaceSymbolLanguagePlan {
  const capable = languages.filter(
    (descriptor) =>
      descriptor.hasLanguageService === true && descriptor.capabilities?.workspaceSymbols === true,
  )
  if (capable.length === 0) return { languages: [], fallbackToSingle: false }
  const extensions = workspaceExtensionsOf(entries)
  if (extensions.size === 0) return { languages: [], fallbackToSingle: true }
  const present = capable.filter((descriptor) =>
    descriptor.extensions.some((extension) => extensions.has(extension.trim().toLowerCase())),
  )
  return { languages: present, fallbackToSingle: false }
}

/**
 * 向**一门语言**的语言服务要一批类型类结果（**不抛**）。
 *
 * 降级规则（设计文档 §8）：
 * - 未就绪（启动 / 索引中）：`indexing`；
 * - 报错 / 超时 / 返回形状漂移：`failed`；
 * - 旧宿主缺端点 / 没装语言服务（能力未知）：`silent`（等同「没有增强」）；
 * - 关窗 / 换查询导致的 abort：`silent`（那不是失败）。
 *
 * @param api - 语言服务面。
 * @param sessionId - 会话 id。
 * @param query - 原始查询串。
 * @param limit - 请求上限。
 * @param signal - 查询的取消信号（各语言共用同一个）。
 * @param languageId - 要查的语言（`undefined` = 旧宿主的一次探测）。
 * @param capableKnown - 语言表里是否明确有服务声明该能力（区分「没装」与「答失败」）。
 * @returns 归一结果。
 */
async function workspaceSymbolsOfLanguage(
  api: EditorLanguageApi,
  sessionId: string,
  query: string,
  limit: number,
  signal: AbortSignal,
  languageId: string | undefined,
  capableKnown: boolean,
): Promise<LanguageQueryOutcome> {
  let result: EditorLanguageWorkspaceSymbols
  try {
    result = await api.workspaceSymbols(sessionId, query, limit, signal, languageId)
  } catch {
    return signal.aborted ? { kind: 'silent' } : { kind: 'failed' }
  }
  if (result.supported === true) {
    try {
      return { kind: 'hits', hits: languageClassSearchHits(result.symbols, query, limit) }
    } catch {
      // 服务返回的字段形状漂移（不是数组、uri 缺失…）也只影响增强这一层。
      return { kind: 'failed' }
    }
  }
  if (result.phase === 'starting' || result.phase === 'indexing') return { kind: 'indexing' }
  if (result.endpointMissing === true || !capableKnown) return { kind: 'silent' }
  // 有服务却答了 supported:false（超时、服务崩溃、能力声明漂移）：记一次失败。
  return { kind: 'failed' }
}

/**
 * 向语言服务要一批**类型类**结果：混合仓按工作区实际语言并发 fan-out（**不抛**）。
 *
 * - 没装 runs / 语言表明确没有任何一路声明该能力：一个请求都不发，`hits: []`、
 *   **没有 note**（行为与「只有本地索引」完全一致）；
 * - 工作区里没有某门语言的文件：不对该语言发请求（不拉起用不上的服务）；
 * - 多门语言：各自带 `languageId` 并发查询，**某一路失败只丢自己**；
 * - 单门语言 / 索引还没就绪：只发一次（旧口径）；
 * - 未就绪：空增强 + 一句「正在索引」；失败：一句中性说明；abort：没有 note。
 *
 * @param api - 语言服务面；`undefined` = 没装 runs。
 * @param languages - 语言表快照（判断有没有能力 / 工作区里有哪些语言）。
 * @param entries - 文件名索引条目（判断工作区实际出现的扩展名）。
 * @param sessionId - 会话 id。
 * @param query - 原始查询串。
 * @param limit - 每路请求上限（合并后由调用方统一截断）。
 * @param signal - 查询的取消信号（换查询 / 关窗时中止在途请求）。
 * @returns 增强结果 + 可选的中性说明。
 */
async function languageClassBatchOf(
  api: EditorLanguageApi | undefined,
  languages: readonly EditorLanguageDescriptor[],
  entries: readonly IndexedName[],
  sessionId: string,
  query: string,
  limit: number,
  signal: AbortSignal,
): Promise<LanguageClassBatch> {
  // 旧 runs 客户端可能没有这个能力方法：按「没有语言服务」安静降级。
  if (api === undefined || typeof api.workspaceSymbols !== 'function') return { hits: [] }
  if (signal.aborted) return { hits: [] }
  const capableKnown = hasWorkspaceSymbolService(languages)
  /*
   * 语言表还没拉到手（旧 runs 客户端 / 第一次加载中）时无法按语言路由：
   * 退化为旧的一次探测查询。旧宿主的 `supported:false` 会被当成安静降级。
   */
  const plan: WorkspaceSymbolLanguagePlan =
    languages.length === 0
      ? { languages: [], fallbackToSingle: true }
      : workspaceSymbolLanguagePlan(languages, entries)
  const languageIds: readonly (string | undefined)[] = plan.fallbackToSingle
    ? [undefined]
    : plan.languages.map((descriptor) => descriptor.languageId)
  // 语言表明确没有能力 / 工作区里没有这些语言的文件：一个请求都不发。
  if (languageIds.length === 0) return { hits: [] }
  const outcomes = await Promise.all(
    languageIds.map((languageId) =>
      workspaceSymbolsOfLanguage(api, sessionId, query, limit, signal, languageId, capableKnown),
    ),
  )
  const hits = outcomes.flatMap((outcome) => (outcome.kind === 'hits' ? [...outcome.hits] : []))
  // 有一路失败就给中性说明（其它语言的结果照常合并）；否则有索引中给「正在索引」。
  if (outcomes.some((outcome) => outcome.kind === 'failed')) {
    return { hits, note: t('search.status.error') }
  }
  if (outcomes.some((outcome) => outcome.kind === 'indexing')) {
    return { hits, note: t('search.status.languageIndexing') }
  }
  return { hits }
}

/** 造 Classes 数据源时可注入的依赖。 */
export interface ClassesContributorDeps {
  /**
   * 声明索引缓存；默认是运行时单例 {@link ensureDeclarationIndex}。
   *
   * **只为单测可注入**（测试用它塞假 `fetch` / 独立缓存，互不干扰）；运行时不传。
   */
  readonly declarations?: DeclarationsSource
  /**
   * 语言服务面（v2 编辑器语言 API）；默认运行时单例 {@link getEditorLanguageApi}。
   *
   * **只为单测可注入**；运行时不要传（无 provider 时能力全 false、安静降级）。
   */
  readonly getEditorLanguageApi?: () => EditorLanguageApi | undefined
  /**
   * 语言表快照；默认运行时单例 {@link getEditorLanguages}。
   *
   * 用来判断「有没有语言声明了 workspaceSymbols 能力」——区分「没装」与「答失败」。
   *
   * **只为单测可注入**。
   */
  readonly getEditorLanguages?: () => readonly EditorLanguageDescriptor[]
}

/**
 * 造 Classes 数据源。
 *
 * `order: 10`、`inAll: 'always'` —— L1 是零 IPC 的本地数据源，再加上两层可降级的
 * 增强：L2 声明索引（通用、按会话缓存）与 L3 语言服务（有就有，没有就算了）。
 * 没有语言服务也照常工作，All 里永远该有它。缺哪一层都不是错误，只是少一点精度，
 * 状态行说清楚就行。
 *
 * @param deps - 可注入依赖（单测替换声明索引缓存 / 语言服务）。
 * @returns 可直接 `searchRegistry.register()` 的数据源。
 */
export function createClassesContributor(
  deps: ClassesContributorDeps = {},
): SearchContributor {
  const declarations = deps.declarations
  const languageApi = deps.getEditorLanguageApi ?? getEditorLanguageApi
  const languages = deps.getEditorLanguages ?? getEditorLanguages
  /** 已经提示过「宿主不支持声明索引」的会话：这种降级只提示一次。 */
  const unavailableNotified = new Set<string>()

  /**
   * 拿声明索引快照；没有注入时走运行时单例。
   *
   * @param sessionId - 会话 id。
   * @returns 状态快照。
   */
  const declarationSnapshot = (sessionId: string): DeclarationsSnapshot =>
    declarations === undefined
      ? ensureDeclarationIndex(sessionId)
      : declarations.ensureDeclarations(sessionId)

  return {
    id: CLASSES_CONTRIBUTOR_ID,
    titleKey: 'search.tab.classes',
    order: CLASSES_CONTRIBUTOR_ORDER,
    inAll: 'always',
    async search(query: string, ctx): Promise<SearchBatch> {
      const sessionId = ctx.sessionId
      if (sessionId === undefined) {
        // 壳通常会先拦掉无会话（状态行给中性说明）；这里再兜一次，保证单独调用也安全。
        return { hits: [], complete: true, note: t('search.status.noSession') }
      }
      /*
       * 任何 search（**含空查询**）都先触发预取：弹窗打开 / 切到 Classes / 每次
       * 按键都会走到这里，索引在后台慢慢建，不阻塞本次查询。
       */
      const declaration = declarationSnapshot(sessionId)
      const key = query.trim()

      /*
       * 文件名索引要早拿一步：L3 fan-out 按「工作区里实际出现的扩展名」决定要问
       * 哪几门语言（不能凭「装了服务」就查，否则纯 Java 仓会去起 TS 服务）。
       * `ensureNameIndexSnapshot` 是同步的（必要时后台开构建），拿到的是当前进度。
       */
      const index = ensureNameIndexSnapshot(sessionId)

      /*
       * L3 语言服务增强：**有查询**就立刻发（混合仓按语言并发），和下面的根解析 /
       * 本地索引并行；空查询只给最近类，不需要符号请求。这一层永不 reject（见
       * `languageClassBatchOf`），合并前再收结果，失败只影响增强。
       */
      const languagePromise =
        key === ''
          ? undefined
          : languageClassBatchOf(
              languageApi(),
              languages(),
              index.entries,
              sessionId,
              query,
              Math.max(1, Math.min(ctx.limit, CLASSES_MAX_HITS)),
              ctx.signal,
            )

      /*
       * 工作区根不是搜类名必需的（限定名来自路径），但空查询的最近类要按根分组。
       * 没缓存时补一次异步解析；失败只在状态行说明，不阻断搜索。
       */
      let root = cachedSearchRoot(sessionId)
      let rootFailed = false
      if (root === undefined) {
        root = await resolveSearchRoot(sessionId)
        rootFailed = root === undefined
      }

      // 空查询不列"最近打开的类"：搜索窗只回答"输入了什么"。
      if (key === '') {
        return {
          hits: [],
          complete: true,
          ...(rootFailed ? { note: t('search.status.noRoot') } : {}),
        }
      }

      const notes = [
        ...(rootFailed ? [t('search.status.noRoot')] : []),
        ...(index.error !== undefined
          ? [index.error]
          : index.building
            ? [t('search.status.buildingIndex')]
            : []),
      ]

      // 声明索引这一层的状态（loading / unavailable / failed / ready 的说明）。
      let declarationLoading = false
      switch (declaration.status) {
        case 'loading': {
          declarationLoading = true
          // 名字索引也在建时只说一次「正在建立索引」，免得状态行重复两遍。
          if (!index.building && declaration.note !== undefined) notes.push(declaration.note)
          break
        }
        case 'unavailable': {
          // 旧宿主 / 未知会话：只提示一次「不支持声明索引」，之后安静地用 L1。
          if (!unavailableNotified.has(sessionId)) {
            unavailableNotified.add(sessionId)
            if (declaration.note !== undefined) notes.push(declaration.note)
          }
          break
        }
        case 'failed': {
          // 增强层失败不影响 L1；每次说明一句即可（缓存会在 TTL 后重试）。
          if (declaration.note !== undefined) notes.push(declaration.note)
          break
        }
        case 'ready': {
          if (declaration.note !== undefined) notes.push(declaration.note)
          break
        }
      }

      const maxHits = Math.min(ctx.limit, CLASSES_MAX_HITS)
      const localHits = classSearchHits(index.entries, query, maxHits)
      // 只有就绪时才有声明结果；loading / unavailable / failed 一律只用 L1。
      const declarationHits =
        declaration.status === 'ready'
          ? declarationSearchHits(declaration.items, query, maxHits)
          : []
      // L3：和本地结果一起合并（语言服务优先）；它没装 / 没答就是空数组。
      const language: LanguageClassBatch =
        languagePromise === undefined ? { hits: [] } : await languagePromise
      if (language.note !== undefined && !notes.includes(language.note)) notes.push(language.note)
      const hits = mergeClassHitLevels(
        { language: language.hits, declaration: declarationHits, local: localHits },
        maxHits,
      )
      // 声明索引还在路上 / 宿主还在建 / 写后兜底在途 → 让壳退避重查一次，
      // 拿到新结果再自动换（票 03：`phase === 'warm'` 之后不再 retryable）。
      const retryable = index.building || declaration.building || declaration.refreshing
      // `complete` 只在「没有任何索引还在建」时为 true（声明索引失败/缺席不算「在建」）。
      const complete =
        !index.building && (declaration.status === 'ready' ? declaration.complete : !declarationLoading)
      const truncated =
        index.truncated || (declaration.status === 'ready' && declaration.truncated)
      return {
        hits,
        complete,
        truncated,
        ...(retryable ? { retryable: true } : {}),
        ...(notes.length === 0 ? {} : { note: notes.join(' · ') }),
      }
    },
  }
}
