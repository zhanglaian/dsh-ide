/**
 * 从 Markdown 里切出 Mermaid 代码块。
 *
 * ## 为什么要自己切，而不是"给渲染器加个扩展"
 *
 * 平台把 `MarkdownText` 当**整块**导出（seed 模块），没有暴露"代码块渲染器"
 * 的扩展点 —— `MarkdownDelegateProvider` 只有 `openFile` / `openExternalLink` /
 * `fileImages` 三个回调，没有 `renderCode`。所以想在预览里画图，只能在**外面**
 * 把围栏块切出来，非图部分照旧交给 `MarkdownText`。
 *
 * 这样做的代价写在明处：被切走的那一段不再是"渲染器眼里的一个块"，所以
 * **图放在列表/引用块内部时，上下文会断**（图会顶到最左边）。Mermaid 图在实际
 * 文档里几乎总是顶层块，这个取舍是划算的 —— 换来的是排版和对话区**完全一致**。
 */

/** 一段切分结果。 */
export interface MermaidSegment {
  /** `'markdown'` = 原样交给 `MarkdownText`；`'mermaid'` = 我们自己画。 */
  readonly kind: 'markdown' | 'mermaid'
  /** 这一段的内容（`mermaid` 段是图源码，不含围栏）。 */
  readonly text: string
  /** 稳定键（切分序号）。 */
  readonly key: string
}

/** 围栏开头：``` 或 ~~~，后跟 mermaid（允许尾随空格）。 */
const OPEN = /^(\s*)(`{3,}|~{3,})\s*mermaid\s*$/i
/** 围栏结尾：同种字符、长度不短于开头。 */
const CLOSE = /^(\s*)(`{3,}|~{3,})\s*$/

/**
 * 按 ```mermaid 围栏切分。
 *
 * @param markdown - 原文。
 * @returns 段落数组；没有图时返回**一段** `markdown`（长度 1）。
 */
export function splitMermaid(markdown: string): readonly MermaidSegment[] {
  const lines = markdown.split('\n')
  const segments: MermaidSegment[] = []
  let buffer: string[] = []
  let index = 0

  /** 收一段普通 Markdown（空段丢掉，免得渲染器收到一堆空行）。 */
  const flush = (): void => {
    if (buffer.length === 0) return
    const text = buffer.join('\n')
    if (text.trim() !== '') segments.push({ kind: 'markdown', text, key: `m${String(index++)}` })
    buffer = []
  }

  for (let cursor = 0; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? ''
    const open = OPEN.exec(line)
    if (open === null) {
      buffer.push(line)
      continue
    }
    const fence = open[2] ?? '```'
    const closing = fence[0] === '`' ? /^(\s*)(`{3,})\s*$/ : /^(\s*)(~{3,})\s*$/
    // 往后找收尾围栏。找不到就**当成普通代码块**（宁可原样显示，也不要吞掉后面的正文）。
    let end = -1
    for (let probe = cursor + 1; probe < lines.length; probe += 1) {
      const candidate = CLOSE.exec(lines[probe] ?? '')
      if (candidate !== null && (candidate[2] ?? '').length >= fence.length) {
        if (closing.test(lines[probe] ?? '')) {
          end = probe
          break
        }
      }
    }
    if (end === -1) {
      buffer.push(line)
      continue
    }
    const code = lines.slice(cursor + 1, end).join('\n')
    if (code.trim() === '') {
      // 空图：跳过，别画一个空框。
      cursor = end
      continue
    }
    flush()
    segments.push({ kind: 'mermaid', text: code, key: `d${String(index++)}` })
    cursor = end
  }
  flush()
  return segments
}
