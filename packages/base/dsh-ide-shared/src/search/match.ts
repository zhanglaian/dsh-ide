/**
 * 统一文本匹配 —— **纯函数，不碰 IPC、不碰 DOM / React**，文件名、类名、包名、
 * 路径都能用。
 *
 * ## 为什么单独一层
 *
 * 文件名搜索的打分规则（精确 / 前缀 / 驼峰边界 / 子串 / 子序列，含高亮区间合并）
 * 原来只服务于 `tree/search-rank.ts`；接下来的类搜索与 `All` 合并视图要用同一把
 * 尺子，复制一份必然漂。所以内核提到这里，`search-rank.ts` 只留文件名特有的
 * 惩罚项与排序。
 *
 * ## 命中的五档（从强到弱）
 *
 * | 档位 | 例子（关键词 `read`） | 为什么这么排 |
 * |---|---|---|
 * | exact | `read` | 文本和关键词一模一样，几乎没有第二种可能 |
 * | prefix | `README.md` | 前缀命中，VSCode / fzf 都优先这一档 |
 * | boundary | `some-read.ts`、`someRead.ts` | 在分隔符或驼峰边界上命中，仍是"词头" |
 * | substring | `thread.ts` | 普通子串命中 |
 * | subsequence | `r-e-a-d` 散落在名字里 | 兜底：用户少打几个字也能找到 |
 *
 * 子序列只对 **3 个字符以上**的关键词开放。1、2 个字符做模糊匹配会把整个仓库
 * 都算成命中，反而稀释了真正的前缀结果。
 *
 * `boundary` 这一档有**两种形态**（`kind` 都是 `'boundary'`）：
 *
 * 1. **连续边界命中**：从词头开始的连续子串（`some-read`、`someRead` 里的 `read`）；
 * 2. **驼峰首字母缩写**：`OS` → `OrderService`、`fb` → `foo-bar`，高亮是多段的。
 *    这一形态只在 {@link matchText} 里启用，由 {@link matchHumpInitials} 显式实现；
 *    {@link matchName} 与提炼前逐字一致，**没有**它。
 *
 * {@link matchName} 是文件名侧一直用的入口（导出面不能动，行为必须逐字不变）；
 * {@link matchText} 是通用入口：同样的连续命中之外，再给驼峰首字母缩写一次兜底。
 * **matchText 比 matchName 多驼峰首字母形态，供类搜索使用；文件搜索仍走
 * matchName 以保持行为不变。**
 *
 * ## 分数
 *
 * 内部分数 0..1000，只保证同一数据源内部的「谁前谁后」；跨数据源展示前用
 * {@link scoreToHundred} 归一到契约要求的 0..100。系数取整、允许并列，不是给
 * 用户看的精度。
 */

/** 一段命中区间：`[start, end)`，相对被匹配文本。 */
export interface MatchRange {
  readonly start: number
  readonly end: number
}

/** 命中的档位。 */
export type MatchKind = 'exact' | 'prefix' | 'boundary' | 'substring' | 'subsequence'

/** 一次命中（历史上叫 NameMatch —— 文件名时代取的名字；语义是通用的）。 */
export interface NameMatch {
  readonly kind: MatchKind
  /** 基础分（还没减惩罚项）。 */
  readonly score: number
  /** 要高亮的字符区间；子序列 / 首字母命中会有多段。 */
  readonly ranges: readonly MatchRange[]
}

/** 五档基础分（内部 0..1000）。 */
export const KIND_SCORE: Readonly<Record<MatchKind, number>> = {
  exact: 1000,
  prefix: 820,
  boundary: 660,
  substring: 500,
  subsequence: 300,
}

/**
 * 把内部 0..1000 的原始分归一到契约要求的 0..100。
 *
 * 按设计文档：内部系数只保证「谁前谁后」，除以 10 只是让不同数据源的分数能放在
 * 同一把尺子上（`exact 100 / prefix 82 / boundary 66 / substring 50 /
 * subsequence 30` 是归一后的量级）。**不取整**：这是排序用的连续量，调用方要
 * 展示时自己 `Math.round`。子序列的断档惩罚可能把分扣成负数，这里 clamp 到 0。
 *
 * @param score - 内部原始分。
 * @returns 0..100 的分数。
 */
export function scoreToHundred(score: number): number {
  return Math.min(100, Math.max(0, score / 10))
}

/**
 * 这个位置算不算"词头"。
 *
 * 两种边界：前面是分隔符（`_` `-` `.` 空格…），或者驼峰
 * （`someRead` 里的 `R`）。首字符永远算。
 *
 * ★ 必须拿**原串**判断：小写后再看 `someRead` 和 `someread` 是一样的，
 *   驼峰边界就丢了。
 *
 * @param text - 原串（保留大小写）。
 * @param index - 候选位置。
 * @returns 是否词头。
 */
export function isBoundaryAt(text: string, index: number): boolean {
  if (index === 0) return true
  const previous = text[index - 1]
  const current = text[index]
  if (previous === undefined || current === undefined) return false
  if (!/[A-Za-z0-9]/u.test(previous)) return true
  return /[A-Z]/u.test(current) && /[a-z]/u.test(previous)
}

/**
 * 子序列命中：关键词的字符按顺序出现。
 *
 * @param lowerText - 小写文本。
 * @param needle - 小写关键词。
 * @returns 每个字符的位置；不命中返回 `undefined`。
 */
export function subsequencePositions(lowerText: string, needle: string): number[] | undefined {
  const positions: number[] = []
  let from = 0
  for (const character of needle) {
    const found = lowerText.indexOf(character, from)
    if (found === -1) return undefined
    positions.push(found)
    from = found + 1
  }
  return positions
}

/**
 * 把位置数组合成区间（相邻的合并成一个，高亮时少几个 `<mark>`）。
 *
 * @param positions - 递增的位置。
 * @returns 合并后的区间。
 */
export function mergePositions(positions: readonly number[]): MatchRange[] {
  const ranges: MatchRange[] = []
  for (const position of positions) {
    const last = ranges[ranges.length - 1]
    if (last !== undefined && position === last.end) {
      ranges[ranges.length - 1] = { start: last.start, end: position + 1 }
    } else {
      ranges.push({ start: position, end: position + 1 })
    }
  }
  return ranges
}

/**
 * 计算一个文件名的命中档位与高亮区间。
 *
 * **行为必须与提炼前逐字一致**：`tree/search-rank.ts` 的导出面已经把这个函数
 * 暴露给测试与调用方，改了它就是用户可见的搜索排序变化。
 *
 * @param name - 文件名（原样，保留大小写给驼峰判断）。
 * @param needle - 关键词（内部会再小写一次，传原串也安全）。
 * @returns 命中信息；不命中返回 `undefined`。
 */
export function matchName(name: string, needle: string): NameMatch | undefined {
  const key = needle.toLowerCase()
  if (key === '' || name === '') return undefined
  const lowerName = name.toLowerCase()
  const index = lowerName.indexOf(key)
  if (index !== -1) {
    let kind: MatchKind
    if (lowerName === key) kind = 'exact'
    else if (index === 0) kind = 'prefix'
    else if (isBoundaryAt(name, index)) kind = 'boundary'
    else kind = 'substring'
    return { kind, score: KIND_SCORE[kind], ranges: [{ start: index, end: index + key.length }] }
  }
  /*
   * 模糊兜底：1、2 个字符不做。原因写在文件头 —— "d" 这种关键词一旦模糊，
   * 半个仓库都算命中，前缀结果会被稀释到看不见。
   */
  if (key.length < 3) return undefined
  const positions = subsequencePositions(lowerName, key)
  if (positions === undefined) return undefined
  const ranges = mergePositions(positions)
  const first = ranges[0]
  const last = ranges[ranges.length - 1]
  const span = first === undefined || last === undefined ? key.length : last.end - first.start
  /*
   * 断档惩罚：`rdme` 命中 `README.md`（跨度 4）几乎不掉分；
   * 命中 `r...d...m...e` 这种散落名字要掉几十分，排在真正的前缀命中后面。
   */
  const gaps = Math.max(0, span - key.length)
  return { kind: 'subsequence', score: KIND_SCORE.subsequence - gaps * 6, ranges }
}

/**
 * `boundary` 的第二形态：**驼峰首字母缩写** —— `OS` → `OrderService`、
 * `fb` → `foo-bar`。
 *
 * 这是显式的一档，不与连续边界命中混在一起：只在连续命中（exact / prefix /
 * boundary / substring）拿不到时才轮到它，并且优先于普通子序列 —— 首字母命中
 * 比散落的子序列更像"用户要的那个词"。至少两个字符才启用：单字符的连续命中
 * 已经覆盖了字符存在的情况，做首字母只会制造噪音。
 *
 * **文件搜索不走这里**（`matchName` 没有它，见文件头）；类搜索通过
 * {@link matchText} 拿到它。
 *
 * @param text - 原串（保留大小写）。
 * @param needle - 关键词。
 * @returns 命中信息（`kind: 'boundary'`，多段 `ranges`）；不命中返回 `undefined`。
 */
export function matchHumpInitials(text: string, needle: string): NameMatch | undefined {
  const key = needle.toLowerCase()
  if (key.length < 2 || text === '') return undefined
  /** 原串里所有词头的位置（驼峰首字母 + 分隔符后的第一个字符）。 */
  const humps: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    if (isBoundaryAt(text, index)) humps.push(index)
  }
  const positions: number[] = []
  let from = 0
  for (const character of key) {
    let matched = -1
    for (let cursor = from; cursor < humps.length; cursor += 1) {
      const position = humps[cursor]
      if (position === undefined) continue
      if (text[position]?.toLowerCase() === character) {
        matched = position
        from = cursor + 1
        break
      }
    }
    if (matched === -1) return undefined
    positions.push(matched)
  }
  const first = positions[0]
  const last = positions[positions.length - 1]
  if (first === undefined || last === undefined) return undefined
  const span = last - first + 1
  const gaps = Math.max(0, span - key.length)
  return { kind: 'boundary', score: KIND_SCORE.boundary - gaps * 6, ranges: mergePositions(positions) }
}

/**
 * 通用文本匹配：类名 / 包名 / 路径都能用。
 *
 * 与 {@link matchName} 的连续命中规则完全一致；不同点只有一个兜底顺序：
 * 连续命中拿不到时，先试 `boundary` 的第二形态「驼峰首字母缩写」（`OS` →
 * `OrderService`），再退回普通子序列。文件名搜索不用这个入口，所以现有文件排序
 * 不受影响。
 *
 * @param text - 被匹配文本（原样，保留大小写）。
 * @param query - 用户输入的关键词。
 * @returns 命中信息；不命中返回 `undefined`。
 */
export function matchText(text: string, query: string): NameMatch | undefined {
  const direct = matchName(text, query)
  if (direct !== undefined && direct.kind !== 'subsequence') return direct
  const initials = matchHumpInitials(text, query)
  if (initials !== undefined) return initials
  return direct
}
