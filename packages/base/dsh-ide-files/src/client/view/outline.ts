/**
 * 从 Markdown 里抽标题，做浮动目录（TOC）。
 *
 * ## 为什么从**原文**抽，而不是从渲染结果里读 DOM
 *
 * 渲染结果里读 DOM 更准（一定和屏幕上一致），但它有两个毛病：
 *
 * 1. `MarkdownText` 是 memo 组件、还带流式缓存 —— DOM 什么时候更新完不好观测，
 *    要额外挂 `MutationObserver` 才稳，而"预览里挂一个观察者"是稳态开销；
 * 2. 源码模式下（编辑器里）也要能显示目录，那时根本没有渲染结果。
 *
 * 从原文抽就只依赖文本本身，纯函数、可单测。点击时再回 DOM 找第 N 个标题元素
 * 滚过去 —— 顺序天然一致（同一个渲染器、同一个顺序）。
 */

/** 一个标题。 */
export interface Heading {
  /** 层级：1..6。 */
  readonly level: number
  /** 纯文本（已去掉行内标记）。 */
  readonly text: string
}

/** ATX 标题：`## 标题`。 */
const ATX = /^(#{1,6})\s+(.*)$/
/** 围栏开关。 */
const FENCE = /^\s*(`{3,}|~{3,})/

/**
 * 抽出全部标题。
 *
 * @param markdown - 原文。
 * @returns 标题数组（保持文档顺序）。
 */
export function parseHeadings(markdown: string): readonly Heading[] {
  const headings: Heading[] = []
  let fence: string | undefined
  for (const raw of markdown.split('\n')) {
    const fenced = FENCE.exec(raw)
    if (fenced !== null) {
      const marker = fenced[1] ?? '```'
      if (fence === undefined) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined
      continue
    }
    // 代码块里的 `# 注释` 不是标题 —— 漏了这一条，Python 文件的目录会全是注释。
    if (fence !== undefined) continue
    const hit = ATX.exec(raw)
    if (hit === null) continue
    const text = plain(hit[2] ?? '')
    if (text === '') continue
    headings.push({ level: (hit[1] ?? '#').length, text })
  }
  return headings
}

/**
 * 去掉行内标记，留下可读文本。
 *
 * @param value - 原始标题文本。
 * @returns 纯文本。
 */
function plain(value: string): string {
  return value
    // 结尾的闭合 #（`## 标题 ##`）是装饰，不是标题的一部分。
    .replace(/\s+#+\s*$/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/\*([^*]*)\*/g, '$1')
    .replace(/__([^_]*)__/g, '$1')
    .replace(/_([^_]*)_/g, '$1')
    .replace(/~~([^~]*)~~/g, '$1')
    .trim()
}

/**
 * 把第 `index` 个标题滚进视野。
 *
 * ⚠️ 按**序号**匹配而不是按文本：同名标题（"配置"出现三次）用文本会全滚到第一个。
 *
 * @param container - 渲染容器。
 * @param index - 标题序号（与 {@link parseHeadings} 的顺序一致）。
 * @returns 找到了并滚动了时为 `true`。
 */
export function scrollToHeading(container: HTMLElement | null, index: number): boolean {
  if (container === null) return false
  const headings = container.querySelectorAll('h1, h2, h3, h4, h5, h6')
  const target = headings[index]
  if (target === undefined) return false
  target.scrollIntoView({ block: 'start' })
  return true
}
