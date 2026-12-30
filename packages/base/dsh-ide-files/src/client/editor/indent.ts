/**
 * 缩进单位：从**文件现有内容**推断，而不是用 CodeMirror 的默认值。
 *
 * ## 为什么要有这个文件
 *
 * `@codemirror/language` 的 `indentUnit` facet 默认是 **2 个空格**。按 Enter 时
 * `insertNewlineAndIndent` 用这个单位往上递进一层，所以 4 空格缩进的 Java 文件里
 * 回车只前进 2 格 —— 用户看到的是"换行和我们原有的对不准，每次都要手动按几次
 * 空格调整"。Tab 键（`indentWithTab`）也吃同一个单位，一起修好。
 *
 * ## 判据（对齐 IDEA 的「Detect and use existing file indents」）
 *
 * 只扫前 {@link SCAN_LINES} 行里**真的带缩进**的行：
 *
 * - 有行以制表符开头 → `\t`（制表符文件不混用空格，直接采纳）；
 * - 否则取**最小正缩进宽度**：4 空格 Java（4/8/12）→ 4，2 空格 TS（2/4）→ 2，
 *   8 空格续行不会把单位顶成 8；
 * - 宽度不在 1..{@link MAX_UNIT_WIDTH} 之间（例如整段都是 20 空格对齐的文本）
 *   → 默认 4；
 * - 没有缩进行 / 空文件 → 默认 4（IDEA 的 Java 默认，也是这个仓库的主力语言）。
 *
 * 只扫前几百行而不是全文：推断缩进不值得为一个大文件做一次全量扫描，而且
 * 文件头部的缩进风格最有代表性。
 */

/** 最多扫多少行（含空行）。 */
const SCAN_LINES = 400

/** 能当缩进单位的最大宽度：再宽就不像"一层缩进"了。 */
const MAX_UNIT_WIDTH = 8

/** 推断不出来时的默认单位（IDEA 的 Java 默认）。 */
const DEFAULT_UNIT = '    '

/**
 * 从文件内容推断缩进单位。
 *
 * @param text - 文件文本（编辑器刚挂载时的那一份）。
 * @returns `'\t'` / 若干空格；没有证据时是 4 空格。
 */
export function indentUnitOf(text: string): string {
  const space = ' '
  if (text.length === 0) return DEFAULT_UNIT
  /** 见过的最小正缩进宽度（0 = 还没见过）。 */
  let smallest = 0
  for (const line of text.split('\n', SCAN_LINES)) {
    const first = line.charAt(0)
    if (first === '\t') return '\t'
    if (first !== space) continue
    let width = 0
    while (width < line.length && line.charAt(width) === space) width += 1
    // 整行只有空格的：它的宽度不代表"一层缩进"，跳过。
    if (width === line.length) continue
    if (smallest === 0 || width < smallest) smallest = width
  }
  if (smallest === 0 || smallest > MAX_UNIT_WIDTH) return DEFAULT_UNIT
  return space.repeat(smallest)
}
