// Markdown 预览的**排版口径**守卫。
//
// 这一轮用户的原话是两句：
//
//   1. "这个 2 个地方去掉，没必要显示。"      → 面板里的「已选 N 个」和底部「N 文件」
//   2. "现在这个 md 的展示，太丑了，为什么不是官方支持的 md 展示。"
//      "最好用官方的，我们只是复用，改布局。"
//
// 第 2 条**不是**"自己写个渲染器"，而是"复用官方的，把外壳的布局改对"。落地成四条：
//
//   a. 排版本体继续用平台 `MarkdownText`（不自己写），并且 `labels` 必须带
//      `toolbarLabels` —— 少了它代码块会从官方**卡片**退回裸 banner；
//   b. 外壳不再有自己的底色（切「源码 / 预览」不该换底色）；
//   c. 度量对齐官方 `MarkdownBody`；
//   d. 浮动目录默认收起，展开时**给正文让装订线**，不许压字。
//
// 这些全是"看不出错、但一眼就丑"的静默回归，所以逐条钉住。判据走**源码 / 产物
// 文本**：`MarkdownPreview` 依赖平台的 seed 模块（`dsh-client-ui-primitives`），
// 在 Node 里 import 不进来，没法渲染着测（和 `bundle.test.mjs` 同一个取舍）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')

const styles = read('../../src/client/styles.ts')
const panel = read('../../src/client/tree/FilesPanel.tsx')
const outline = read('../../src/client/view/OutlinePanel.tsx')
const locale = read('../../src/client/locale/index.ts')
const bundle = read('../../client/client.js')

/** 取 CSS 模板体（和 bundle.test.mjs 同一个定位法：收尾定界符独占一行）。 */
function cssBody(name, sentinel) {
  const open = `const ${name} = \``
  const from = styles.indexOf(open)
  assert.ok(from >= 0, `找不到 ${name} 的声明`)
  const bodyStart = from + open.length
  // ⚠️ 换行按 `\r?\n` 认：Windows 检出（`core.autocrlf=true`）时整份源码是 CRLF，
  //    写死 `'\n`\n'` 会永远找不到定界符 —— 这条测试在 Windows 上会必红。
  const tail = styles.slice(bodyStart).search(/\r?\n`\r?\n/)
  assert.ok(tail >= 0, `${name} 的收尾定界符不见了`)
  const body = styles.slice(bodyStart, bodyStart + tail)
  assert.ok(body.includes(sentinel), `${name} 里找不到收尾哨兵 ${sentinel}（被截断了）`)
  return body
}

const css = cssBody('CSS', '.dsh-files-viewer-foot')
const panelCss = cssBody('PANEL_CSS', '.dsh-files-status.is-active')

/**
 * 去掉 `/* … *\/` 注释后的 CSS。
 *
 * ⚠️ 判"死规则还在不在"必须用这个版本：这一轮的删改都**在注释里写了为什么删**
 * （注释里自然会提到类名），拿原文判会把"记录删除原因"误判成"规则还在"。
 * 反过来，判声明值（`width: max-content` / `background:`）也必须用它 ——
 * 否则注释里举反例的 `background: var(...)` 会自己把自己判红。
 *
 * @param source - CSS 模板体。
 * @returns 只剩规则与声明的文本。
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '')
}

const cssRules = stripComments(css)
const panelRules = stripComments(panelCss)

// ── ① 那两处多余显示：删掉，且**不许回来** ─────────────────────────
test('★ 面板里的「已选 N 个」提示行彻底消失（用户："没必要显示"）', () => {
  assert.ok(!panel.includes('data-files-selection'), 'FilesPanel 又在画选中提示行了')
  assert.ok(!panel.includes('dsh-files-selection'), 'FilesPanel 里还有选中提示行的类名')
  assert.ok(!panelRules.includes('dsh-files-selection'), 'PANEL_CSS 里还留着选中提示行的死规则')
  assert.ok(!panelRules.includes('dsh-files-selection-count'), 'PANEL_CSS 里还留着计数的死规则')
  // 文案也要一起删：留着就是"界面上永远看不到的一串字"。
  assert.ok(!locale.includes("'tree.selected'"), 'locale 里还留着 tree.selected')
  assert.ok(!bundle.includes('已选 {count} 个'), '产物里还带着「已选 {count} 个」')
})

test('★ 面板底部的「N 文件」状态行彻底消失（用户："没必要显示"）', () => {
  assert.ok(!panel.includes('dsh-files-panel-foot'), 'FilesPanel 又在画底部状态行')
  assert.ok(!panelRules.includes('dsh-files-panel-foot'), 'PANEL_CSS 里还留着底部状态行的死规则')
})

// ── ② 复用官方渲染器：代码块必须是卡片 ──────────────────────────────
test('★ `labels` 必须带 `toolbarLabels` —— 少了它代码块就不是官方卡片', () => {
  /*
   * 判据来自平台源码：primitives 的 `CodeBlock` 里
   * `toolbarLabels !== undefined` 才加 `card` 类、才渲染 `CodeToolbar`；
   * 否则走"裸 banner"分支（只有语言名 + 一个文字复制按钮）。
   * 官方 `MarkdownBody` 和对话区都传了它，我们**不传就长得不一样**。
   */
  assert.ok(
    bundle.includes('toolbarLabels'),
    'bundle 里没有 toolbarLabels —— 代码块会退回裸 banner，和对话区长得不一样',
  )
  for (const key of ['markdown.codeBlock.title', 'markdown.codeBlock.wrap', 'markdown.codeBlock.unwrap']) {
    assert.ok(locale.includes(`'${key}'`), `locale 里缺 ${key}`)
    assert.ok(bundle.includes(key), `产物里没引用 ${key}`)
  }
  // 文案逐字抄平台 zh-hans（`dsh-client-locale` 的 codeBlock.*）。
  assert.ok(locale.includes("'markdown.codeBlock.wrap': '自动换行'"), '自动换行的中文必须和平台一致')
})

// ── ③ 外壳度量对齐官方 `MarkdownBody` ───────────────────────────────
test('★ 预览外壳不再有自己的底色（切「源码 / 预览」不该换底色）', () => {
  const block = cssRules.slice(
    cssRules.indexOf('.dsh-files-markdown {'),
    cssRules.indexOf('.dsh-files-markdown-body {'),
  )
  assert.ok(block.length > 0, '找不到 .dsh-files-markdown 规则块')
  assert.ok(
    !/background:/.test(block),
    '.dsh-files-markdown 又写了 background —— 预览会和源码视图、和官方文档预览都不是一个底色',
  )
  assert.ok(!block.includes('bg-document-preview'), '.dsh-files-markdown 又用回了 bg-document-preview')
  // 度量照抄官方 MarkdownBody.module.css 里**有意义**的那两条。
  // （官方还有一条 font-family: var(--dsw-font, inherit)，但 `--dsw-font` 全平台
  //   都没定义过、恒定解析成兜底的 inherit，抄过来是空声明，故意不抄。）
  const body = cssRules.slice(cssRules.indexOf('.dsh-files-markdown-body {'))
  assert.ok(body.includes('min-width: 0'), '正文容器缺 min-width: 0（官方 MarkdownBody 有）')
  assert.ok(body.includes('white-space: normal'), '正文容器缺官方那行 white-space')
})

// ── ④ 目录：默认收起 + 展开让位 ─────────────────────────────────────
test('★ 浮动目录默认收起（默认状态就是官方那种干净正文）', () => {
  assert.ok(
    /const \[collapsed, setCollapsed\] = useState\(true\)/.test(outline),
    '目录默认又变成展开了 —— 右上角会摊开一张 240px 的卡片，正是用户说的"丑"',
  )
})

test('★ 目录展开时给正文让装订线，不许压在文字上', () => {
  assert.ok(
    cssRules.includes('.dsh-files-markdown:has(.dsh-files-toc-list) .dsh-files-markdown-body'),
    '缺"目录展开 → 正文让位"的规则；没有它目录会浮在正文上面',
  )
  // 收起态必须跟着内容收：写死宽度会在右上角留一个空的灰方块（实测过）。
  const toc = cssRules.slice(
    cssRules.indexOf('.dsh-files-toc {'),
    cssRules.indexOf('.dsh-files-toc-toggle'),
  )
  assert.ok(toc.includes('width: max-content'), '目录收起态必须 width: max-content，否则留一个空灰块')
  // 展开态才固定宽度。
  assert.ok(
    /\.dsh-files-toc:has\(\.dsh-files-toc-list\) \{ width: \d+px; \}/.test(cssRules),
    '缺"目录展开 → 固定宽度"的规则',
  )
})

test('★ 容器查询必须排在基础规则**之后**（同特异性按源码顺序决胜）', () => {
  /*
   * 踩过：`@container (max-width: 760px)` 写在 `.dsh-files-toc:has(...) { width: 240px }`
   * **前面**时，容器查询不加特异性 → 后面的 240px 反盖 176px，装订线收窄了、目录
   * 没收，正文照样被压。所以顺序是硬约束。
   */
  const at = cssRules.indexOf('@container (max-width: 760px)')
  assert.ok(at > 0, '缺窄栏的容器查询')
  const baseTocWidth = cssRules.indexOf('.dsh-files-toc:has(.dsh-files-toc-list) { width:')
  assert.ok(baseTocWidth > 0, '缺展开态的固定宽度规则')
  assert.ok(at > baseTocWidth, '@container 排到了基础规则前面 —— width 会被反盖，正文照样被压')
})
