/**
 * 左右对比（官方「变更视图」那种两栏）的行模型 —— **纯函数，没有 React / 平台依赖**。
 *
 * 拆出来的理由和 `diff.ts` 一样：行配对是这一块唯一"会错的地方"（错位一行，
 * 整段代码就对着错误的行号看），必须能脱离浏览器用单测钉死。
 *
 * ## 输入是什么
 *
 * 服务端 / 官方翻过来的 hunk（`DiffHunk`）已经带好了每行的类别和**两侧行号**：
 *
 * ```ts
 * context: oldNo + newNo | add: newNo | del: oldNo | meta: 都没有
 * ```
 *
 * 所以配对不需要再算行号，只要把 hunk 的线性行流切成「左右各一格」的棋盘：
 *
 * ```
 * 上下文         → 左上下文 | 右上下文
 * -删 -删 +增    → 左删|右增、左删|右空、左空|右增   （连续改动块**逐行配对**，和官方一致）
 * \ No newline   → 整行一条 meta
 * ```
 *
 * ## 高亮怎么对上
 *
 * 两栏的颜色是"整侧一次性高亮"出来的（`useCodeHighlighter` 一次吃整段文本，
 * 返回每行的 token），所以模型顺带给出两条**按侧顺序**的文本，以及每个侧行在
 * 那条文本里的下标（`tokenLine`）—— 组件拿它去取 token，不需要再二次切分。
 */
import type { DiffHunk, DiffLine } from '../../contract.js'

/** 一栏里的一行。 */
export interface SplitSideLine {
  /** 这一行在它那一侧的类别（上下文 / 新增 / 删除）。 */
  readonly kind: 'context' | 'add' | 'del'
  /** 这一行在**所在侧**的行号（1 起；改动块里另一侧没有这行时就是 `undefined` 的位置）。 */
  readonly no: number
  /** 不含行首标记符的正文。 */
  readonly text: string
  /** 在整侧高亮结果里的行下标（0 起）。 */
  readonly tokenLine: number
}

/** 棋盘上的一行。 */
export type SplitRow =
  | { readonly kind: 'hunk'; readonly header: string }
  | { readonly kind: 'meta'; readonly text: string }
  | { readonly kind: 'pair'; readonly left?: SplitSideLine; readonly right?: SplitSideLine }

/** 一份文件的左右对比模型。 */
export interface SplitModel {
  readonly rows: readonly SplitRow[]
  /** 整侧文本（按侧顺序），喂给高亮器。 */
  readonly oldText: string
  /** 整侧文本（按侧顺序），喂给高亮器。 */
  readonly newText: string
  /** 超过行数上限被截掉的**hunk 行数**；0 = 全部渲染。 */
  readonly hiddenLines: number
}

/** 默认最多画多少行：再大就该去官方变视图里滚（这里只是中间预览）。 */
export const SPLIT_MAX_ROWS = 2_000

/** 配对过程中累计的两侧文本。 */
interface Accumulator {
  readonly rows: SplitRow[]
  readonly oldLines: string[]
  readonly newLines: string[]
  hidden: number
}

/**
 * 把 hunk 列表切成左右对比模型。
 *
 * @param hunks - 服务端 / 官方解析好的 hunk。
 * @param maxRows - 行数上限（含 hunk 头），超出后停止并记 `hiddenLines`。
 * @returns 模型；没有 hunk 时为空的模型。
 */
export function buildSplitModel(hunks: readonly DiffHunk[], maxRows: number = SPLIT_MAX_ROWS): SplitModel {
  const acc: Accumulator = { rows: [], oldLines: [], newLines: [], hidden: 0 }
  for (const hunk of hunks) {
    if (reached(acc, maxRows)) {
      acc.hidden += hunk.lines.length + 1
      continue
    }
    acc.rows.push({ kind: 'hunk', header: hunk.headerLine })
    let block: DiffLine[] = []
    const flush = (): void => {
      if (block.length > 0) {
        emitBlock(acc, block)
        block = []
      }
    }
    for (const line of hunk.lines) {
      if (line.kind === 'meta') {
        flush()
        if (reached(acc, maxRows)) {
          acc.hidden += 1
          continue
        }
        acc.rows.push({ kind: 'meta', text: line.text.trim() })
        continue
      }
      if (line.kind === 'context') {
        flush()
        if (reached(acc, maxRows)) {
          acc.hidden += 1
          continue
        }
        const oldIndex = acc.oldLines.length
        const newIndex = acc.newLines.length
        acc.oldLines.push(line.text)
        acc.newLines.push(line.text)
        acc.rows.push({
          kind: 'pair',
          left: { kind: 'context', no: line.oldNo ?? 0, text: line.text, tokenLine: oldIndex },
          right: { kind: 'context', no: line.newNo ?? 0, text: line.text, tokenLine: newIndex },
        })
        continue
      }
      // 连续的增 / 删攒成一块，遇到上下文 / meta / 下一条 hunk 再统一配对。
      block.push(line)
    }
    flush()
  }
  return {
    rows: acc.rows,
    oldText: acc.oldLines.join('\n'),
    newText: acc.newLines.join('\n'),
    hiddenLines: acc.hidden,
  }
}

/**
 * 这份 diff 是不是**只有一侧**（纯新增 / 纯删除，上下文行不算）。
 *
 * 官方变更视图对这种文件固定用单栏：两栏一边永远空着，除了浪费一半宽度没有任何
 * 信息量，而且两栏的"配对"也不存在。用户 2026-11-07 明确要求"新文件应该都是单栏
 * 展示（切单栏 / 双栏对它也没用，官方就这样的）"。
 *
 * @param hunks - 解析好的 hunk。
 * @returns 纯新增或纯删除时为 `true`。
 */
export function isOneSidedDiff(hunks: readonly DiffHunk[]): boolean {
  let hasAdd = false
  let hasDel = false
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') hasAdd = true
      else if (line.kind === 'del') hasDel = true
      if (hasAdd && hasDel) return false
    }
  }
  return hasAdd || hasDel
}

/**
 * 是否已经画到上限。
 * @param acc - 累计状态。
 * @param maxRows - 行数上限。
 * @returns 到上限时为 `true`。
 */
function reached(acc: Accumulator, maxRows: number): boolean {
  return acc.rows.length >= maxRows
}

/**
 * 把一个改动块（连续的 `-` 与 `+`）逐行配成左右两栏。
 *
 * 标准 unified diff 里删除行总在新增行前面，所以「第 i 个删除 ↔ 第 i 个新增」
 * 就是官方变更视图的对齐方式；两边数量不等时，多出来的那一侧补空。
 *
 * @param acc - 累计状态。
 * @param block - 一个连续改动块。
 */
function emitBlock(acc: Accumulator, block: readonly DiffLine[]): void {
  const dels = block.filter((line) => line.kind === 'del')
  const adds = block.filter((line) => line.kind === 'add')
  const oldBase = acc.oldLines.length
  const newBase = acc.newLines.length
  for (const line of dels) acc.oldLines.push(line.text)
  for (const line of adds) acc.newLines.push(line.text)
  const height = Math.max(dels.length, adds.length)
  for (let index = 0; index < height; index += 1) {
    const del = dels[index]
    const add = adds[index]
    acc.rows.push({
      kind: 'pair',
      left:
        del === undefined
          ? undefined
          : { kind: 'del', no: del.oldNo ?? 0, text: del.text, tokenLine: oldBase + index },
      right:
        add === undefined
          ? undefined
          : { kind: 'add', no: add.newNo ?? 0, text: add.text, tokenLine: newBase + index },
    })
  }
}
