/**
 * 移动成员的**纯函数**：类体内部 ↔ 块列表 ↔ 块重排。
 *
 * ## 为什么是「块重排」，不是两次 range 替换
 *
 * 两次替换（先删再从别处插）会破坏 undo 语义，也容易在中间态丢空白。把类体
 * 花括号之间切成 `prefix + blocks + tail`，整体重排后**一次**替换整个内部区间：
 *
 * - 一次 `view.dispatch({ changes })` → 一次 undo 就复原（附 A.2）；
 * - `gap` 挂在块上，空行 / 缩进原样跟着成员走，格式不会越移越散。
 *
 * ## `prefix` / `tail` 为什么不能省
 *
 * 类体里不一定只有「成员」：枚举体前面有 `RED, GREEN;`，类体里可能有静态初始化块
 * （那是成员）、也可能有语法错误留下的残片。如果把 `{` 后面的东西全算成第一个
 * 成员的 `gap`，移动第一个成员时会把枚举常量一起搬走。
 *
 * 所以第一个 gap 会被**拆成两半**：
 *
 * ```
 * prefix = `\n  RED, GREEN;`   ← 非空白头部，永不移动
 * gap    = `\n  `               ← 紧跟成员的空白，跟着成员走
 * ```
 *
 * 末尾 `}` 前的空白进 `tail`，同样不动。这个拆分不需要知道 Java 语义，
 * 只看「空白从哪开始」，所以这个文件是零依赖的纯函数。
 *
 * ## 五个边界由谁负责
 *
 * | 边界 | 负责 |
 * | --- | --- |
 * | javadoc / 行注释归属 | `java-structure.ts`（按行往上扫） |
 * | 一行多成员拒绝 | `java-structure.ts` 的 `JavaBody.singleLine` |
 * | 跨类体拒绝 | 手势/命令层（body 不同就不进入这里） |
 * | 移完语法校验回滚 | `move-commands.ts`（这里只返回新文本） |
 * | 首尾 no-op（不产生 undo） | {@link moveMemberBy} 返回 `undefined`，命令层不 dispatch |
 */

/** 一个成员块。 */
export interface Block {
  /** 这个成员**之前**的空白（空行 / 缩进），跟着它走。 */
  readonly gap: string
  /** 成员原文（含 javadoc / 注解，由调用方给出的 span 决定）。 */
  readonly text: string
}

/** 一个类体内部的完整切分。 */
export interface Blocks {
  /** 第一个成员之前的**非空白**头部（枚举常量、错误残片等），永不移动。 */
  readonly prefix: string
  /** 成员块。 */
  readonly items: readonly Block[]
  /** 最后一个成员之后到 `}` 之前的原文，永不移动。 */
  readonly tail: string
}

/** 一段区间。 */
export interface Span {
  readonly from: number
  readonly to: number
}

/**
 * 把类体内部切成块。
 *
 * @param text - 全文。
 * @param interior - 类体花括号**内部**区间（`{` 之后到 `}` 之前）。
 * @param spans - 成员区间（绝对偏移，按文档顺序；通常来自 `Member.range`）。
 * @returns 切分；区间非法 / span 乱序重叠时 `undefined`。
 */
export function splitBlocks(text: string, interior: Span, spans: readonly Span[]): Blocks | undefined {
  if (interior.from < 0 || interior.to > text.length || interior.from > interior.to) return undefined
  if (spans.length === 0) return { prefix: text.slice(interior.from, interior.to), items: [], tail: '' }
  const items: Block[] = []
  let prefix = ''
  let previous = interior.from
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans[index]
    if (span === undefined) return undefined
    if (span.from < previous || span.to < span.from || span.to > interior.to) return undefined
    const rawGap = text.slice(previous, span.from)
    if (index === 0) {
      // 第一个 gap 的**非空白头部**锚成 prefix；空白部分才跟着第一个成员。
      const split = splitTrailingWhitespace(rawGap)
      prefix = split.prefix
      items.push({ gap: split.gap, text: text.slice(span.from, span.to) })
    } else {
      items.push({ gap: rawGap, text: text.slice(span.from, span.to) })
    }
    previous = span.to
  }
  return { prefix, items, tail: text.slice(previous, interior.to) }
}

/**
 * 块列表 → 原文（= 类体内部文本）。
 *
 * @param blocks - 切分。
 * @returns 可直接替换内部区间的文本。
 */
export function blocksToText(blocks: Blocks): string {
  let out = blocks.prefix
  for (const item of blocks.items) out += item.gap + item.text
  return out + blocks.tail
}

/**
 * 把一个成员移到目标成员的**前面 / 后面**。
 *
 * @param blocks - 切分。
 * @param from - 被移动成员的下标。
 * @param to - 目标成员的下标（原始下标，不是移除后的下标）。
 * @param side - `before` = 移到目标前面，`after` = 目标后面。
 * @returns 新切分；下标非法或原地不动时原样返回（调用方可用引用相等判断 no-op）。
 */
export function moveMember(blocks: Blocks, from: number, to: number, side: 'before' | 'after'): Blocks {
  const count = blocks.items.length
  if (!Number.isInteger(from) || !Number.isInteger(to)) return blocks
  if (from < 0 || from >= count || to < 0 || to >= count || from === to) return blocks
  const items = [...blocks.items]
  const moving = items[from]
  if (moving === undefined) return blocks
  items.splice(from, 1)
  // 移除之后目标位置左移一位 —— 这一步算错 offset 就会「移过头」。
  const target = from < to ? to - 1 : to
  const at = side === 'before' ? target : target + 1
  items.splice(Math.max(0, Math.min(at, items.length)), 0, moving)
  return { prefix: blocks.prefix, items, tail: blocks.tail }
}

/**
 * 按方向移动一个成员（`Alt+Shift+↑/↓` 的语义）。
 *
 * 首尾返回 `undefined` —— 命令层据此**不 dispatch**，于是不会产生一条空的
 * undo 记录（附 A.2 的边界 ⑤）。
 *
 * @param blocks - 切分。
 * @param index - 当前成员下标。
 * @param direction - `-1` 上移，`1` 下移。
 * @returns 新切分；已经在首/尾时为 `undefined`。
 */
export function moveMemberBy(blocks: Blocks, index: number, direction: -1 | 1): Blocks | undefined {
  const target = index + direction
  if (index < 0 || index >= blocks.items.length) return undefined
  if (target < 0 || target >= blocks.items.length) return undefined
  return moveMember(blocks, index, target, direction < 0 ? 'before' : 'after')
}

/**
 * 把一段原文拆成「非空白头部 + 尾部空白」。
 *
 * @param raw - 原文。
 * @returns 头部与尾部空白。
 */
export function splitTrailingWhitespace(raw: string): { readonly prefix: string; readonly gap: string } {
  let index = raw.length
  while (index > 0) {
    const char = raw.charAt(index - 1)
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n') index -= 1
    else break
  }
  return { prefix: raw.slice(0, index), gap: raw.slice(index) }
}
