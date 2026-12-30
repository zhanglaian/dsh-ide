/**
 * **Mermaid 分块** —— 惰性加载的图表渲染器。
 *
 * ## 自注册
 *
 * 这个文件不是 DSH 插件：它打成 IIFE，执行时把自己挂到全局槽上
 * （见 `chunk-loader.ts` 的契约说明）。
 *
 * ## 两层净化
 *
 * Mermaid 渲染出来的 SVG 里**可以带脚本和外链**（`<script>`、`<foreignObject>`
 * 里的 HTML、`javascript:` 链接）。所以我们做两层：
 *
 * 1. **Mermaid 自己的 `securityLevel: 'strict'`** —— 它内部会走 DOMPurify，
 *    并且关掉 HTML 标签（`htmlLabels: false`）。
 * 2. **我们自己再过一遍 DOMPurify**，profile 限定在 SVG。
 *
 * 只做第一层的话，一次 Mermaid 的净化回归就会让我们直接吃 XSS；只做第二层的话，
 * Mermaid 在渲染阶段就可能已经执行了东西。两层都要。
 *
 * ## 主题
 *
 * Mermaid 的 `theme` 只认它自己的 `'default' | 'dark' | 'neutral' | 'forest'`，
 * 认不了 CSS 变量。所以这里**探测一次**当前是深色还是浅色（读
 * `--dsw-alias-bg-base` 的实际计算值算亮度），选 `dark` 或 `default`。
 * 这是唯一一处"猜主题"的地方，而且只影响图表的配色，不影响我们的皮肤契约。
 */
import mermaid from 'mermaid'
import DOMPurify from 'dompurify'

/** 初始化过没有（`mermaid.initialize` 是全局的，只能做一次）。 */
let ready = false

/** 已经用过的 id（Mermaid 要求 id 全局唯一，重复会抛）。 */
const used = new Set<string>()

/** id 使用记录上限。 */
const USED_MAX = 200

/**
 * 渲染一段 Mermaid 源码。
 *
 * @param code - Mermaid 源码。
 * @param id - 建议的 id（会被去重）。
 * @returns 净化后的 SVG 字符串。
 */
export async function renderMermaid(code: string, id: string): Promise<string> {
  if (!ready) {
    mermaid.initialize({
      startOnLoad: false,
      // 第一层净化：Mermaid 内部会关掉 HTML 标签并走它自己的 sanitizer。
      securityLevel: 'strict',
      // HTML 标签在 `strict` 下本来就被禁，这里显式再说一次（它影响 foreignObject）。
      htmlLabels: false,
      // ★ 语法错误时**不要**让 Mermaid 自己往 DOM 里插一张错误图：它会插到
      //   `document.body`（我们根本没给它容器），于是错误信息以一个浮层的形式
      //   出现在页面某个角落，看起来像"插件坏了"。我们自己在组件里显示错误。
      suppressErrorRendering: true,
      theme: detectTheme(),
      fontFamily: 'var(--dsw-font-family)',
    })
    ready = true
  }

  const unique = uniqueId(id)
  const { svg } = await mermaid.render(unique, code)

  // 第二层净化：只允许 SVG 及其滤镜，不允许脚本 / 外链 / 事件处理器。
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'use'],
    FORBID_ATTR: ['onload', 'onerror', 'onclick', 'href', 'xlink:href'],
  })
}

/**
 * 去重一个 id。
 *
 * Mermaid 会把 id 写进 SVG 的 `<defs>` 和 `url(#id)` 引用里，**同一个 id
 * 渲染两次会互相污染**（第二个图的箭头指向第一个图的 marker）。所以每次给
 * 一个新 id。
 *
 * @param base - 建议 id。
 * @returns 没用过的 id。
 */
function uniqueId(base: string): string {
  let candidate = base.replace(/[^A-Za-z0-9_-]/g, '_')
  let counter = 0
  while (used.has(candidate)) {
    counter += 1
    candidate = `${base.replace(/[^A-Za-z0-9_-]/g, '_')}_${String(counter)}`
  }
  if (used.size >= USED_MAX) {
    // 上限：清掉最早的那一批（它们对应的 SVG 早就不在 DOM 里了）。
    const first = used.values().next()
    if (!first.done) used.delete(first.value)
  }
  used.add(candidate)
  return candidate
}

/**
 * 探测当前主题。
 *
 * @returns Mermaid 主题名。
 */
function detectTheme(): 'default' | 'dark' {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--dsw-alias-bg-base').trim()
    const rgb = parseColor(raw)
    if (rgb === undefined) return 'default'
    // Rec. 601 亮度。
    const luminance = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255
    return luminance < 0.5 ? 'dark' : 'default'
  } catch {
    return 'default'
  }
}

/**
 * 解析一个 CSS 颜色成 `[r,g,b]`。
 *
 * 令牌可能是 `#rrggbb`、`rgb(...)` 或 `oklch(...)`。只处理前两种 ——
 * 认不出来就用默认主题（比猜错好）。
 *
 * @param raw - CSS 颜色值。
 * @returns 分量；认不出来时 `undefined`。
 */
function parseColor(raw: string): [number, number, number] | undefined {
  if (raw === '') return undefined
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw)
  if (hex !== null) {
    const body = hex[1] as string
    if (body.length === 3) {
      return [
        parseInt(`${body[0]}${body[0]}`, 16),
        parseInt(`${body[1]}${body[1]}`, 16),
        parseInt(`${body[2]}${body[2]}`, 16),
      ]
    }
    return [
      parseInt(body.slice(0, 2), 16),
      parseInt(body.slice(2, 4), 16),
      parseInt(body.slice(4, 6), 16),
    ]
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(raw)
  if (rgb !== null) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  }
  return undefined
}

// ── 自注册 ──────────────────────────────────────────────────────
;(globalThis as { __devtoolsFilesChunk__?: Record<string, unknown> }).__devtoolsFilesChunk__ ??= {}
;((globalThis as { __devtoolsFilesChunk__: Record<string, unknown> }).__devtoolsFilesChunk__).mermaid = renderMermaid
