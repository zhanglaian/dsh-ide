// 预览层的**纯函数**回归：Mermaid 围栏切分、标题抽取、JSONL 卡片。
//
// 这三块都是"从文本到结构"的转换，没有 DOM、没有网络 —— 正好适合直接测。
// 它们的失败方式也都是静默的：图没画出来、目录少了几项、日志卡片错位。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const split = await import('../../.scratch/client/client/view/mermaid-split.js')
const outline = await import('../../.scratch/client/client/view/outline.js')

test('★ 没有图时原样一段（等价于不切）', () => {
  const segments = split.splitMermaid('# 标题\n\n正文\n')
  assert.equal(segments.length, 1)
  assert.equal(segments[0].kind, 'markdown')
  assert.equal(segments[0].text, '# 标题\n\n正文\n')
})

test('★ ```mermaid 围栏被切出来，前后正文保留', () => {
  const source = ['前言', '', '```mermaid', 'graph TD', '  A-->B', '```', '', '后记'].join('\n')
  const segments = split.splitMermaid(source)
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ['markdown', 'mermaid', 'markdown'],
  )
  assert.equal(segments[1].text, 'graph TD\n  A-->B')
  assert.ok(segments[0].text.includes('前言'))
  assert.ok(segments[2].text.includes('后记'))
})

test('~~~ 围栏、大写 Mermaid、以及别的语言的围栏都认', () => {
  const source = ['~~~Mermaid', 'pie', '~~~', '', '```ts', 'const a = 1', '```'].join('\n')
  const segments = split.splitMermaid(source)
  assert.equal(segments.filter((segment) => segment.kind === 'mermaid').length, 1)
  // 普通代码块**不能**被当成图，否则 TS 片段会被送去画图然后报错。
  assert.ok(segments.some((segment) => segment.kind === 'markdown' && segment.text.includes('const a = 1')))
})

test('★ 没有收尾围栏时不当成图（宁可原样显示，也不要吞掉后面的正文）', () => {
  const source = ['```mermaid', 'graph TD', '', '这段其实是正文'].join('\n')
  const segments = split.splitMermaid(source)
  assert.deepEqual(
    segments.map((segment) => segment.kind),
    ['markdown'],
    '围栏没闭合时整段当 Markdown —— 否则后面的正文会凭空消失',
  )
})

test('空图块被跳过（不画一个空框）', () => {
  const source = ['```mermaid', '', '```', '正文'].join('\n')
  const segments = split.splitMermaid(source)
  assert.deepEqual(segments.map((segment) => segment.kind), ['markdown'])
})

test('切出来的段键唯一（React key 撞了会渲染错乱）', () => {
  const source = ['```mermaid', 'a', '```', '中间', '```mermaid', 'b', '```'].join('\n')
  const keys = split.splitMermaid(source).map((segment) => segment.key)
  assert.equal(new Set(keys).size, keys.length)
})

test('★ 标题抽取：层级、顺序、行内标记都处理对', () => {
  const headings = outline.parseHeadings(
    ['# 一级', '', '## 二级 **加粗**', '### `代码`', '', '#### 收尾 ##'].join('\n'),
  )
  assert.deepEqual(
    headings.map((heading) => [heading.level, heading.text]),
    [
      [1, '一级'],
      [2, '二级 加粗'],
      [3, '代码'],
      [4, '收尾'],
    ],
  )
})

test('★ 代码块里的 # 注释不是标题', () => {
  const headings = outline.parseHeadings(
    ['# 真标题', '', '```python', '# 这是注释，不是标题', '```', '', '## 另一个'].join('\n'),
  )
  assert.deepEqual(
    headings.map((heading) => heading.text),
    ['真标题', '另一个'],
  )
})

test('链接形式的标题取链接文字，不取 URL', () => {
  const headings = outline.parseHeadings('## [看文档](https://example.com/a_b_c)')
  assert.equal(headings[0].text, '看文档')
})

test('★ scrollToHeading 按**序号**找（同名标题不能全滚到第一个）', () => {
  const made = []
  const fake = {
    querySelectorAll: () => [
      { scrollIntoView: () => made.push('first') },
      { scrollIntoView: () => made.push('second') },
    ],
  }
  assert.equal(outline.scrollToHeading(fake, 1), true)
  assert.deepEqual(made, ['second'])
  assert.equal(outline.scrollToHeading(fake, 9), false, '越界返回 false，不抛')
  assert.equal(outline.scrollToHeading(null, 0), false)
})
