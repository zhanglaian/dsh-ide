/**
 * Python 源文件的运行锚点（gutter ▶ 与宿主 materialize 共用的唯一判据）。
 *
 * Python 的“跑这个文件”入口：有 `if __name__ == '__main__':` 就落在那一行，否则
 * 落在第 1 行。**行号由本插件决定**，宿主保存的 `anchor.line` 也取自这里 ——
 * 以前基础包的 gutter 用第 N 行、Python 插件却写死 1，绿标永远对不上。
 */
import { lineAt } from '@zhangzhian/dsh-ide-shared/anchors'
import type { RunAnchorMark } from '@zhangzhian/dsh-ide-shared/run-anchor'

/**
 * Python 文件的锚点（一个“跑这个文件”的主锚点）。
 * @param file - 工作区相对文件路径。
 * @param text - 文件内容。
 * @returns 锚点（非 `.py` 为空）。
 */
export function pythonRunAnchors(file: string, text: string): RunAnchorMark[] {
  if (!file.toLowerCase().endsWith('.py')) return []
  // `[ \t]*` 而不是 `\s*`：`\s` 会跨行吃掉 guard 前面的空行，把锚点画到空行上。
  const main = /^[ \t]*if[ \t]+__name__[ \t]*==[ \t]*['"]__main__['"][ \t]*:/mu.exec(text)
  const base = file.replace(/^.*[/\\]/u, '')
  return [
    {
      kind: 'python',
      line: main === null ? 1 : lineAt(text, main.index),
      label: `Run ${base}`,
      primary: true,
    },
  ]
}
