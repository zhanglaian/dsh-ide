// 票 18：运行/构建控制台里的 `path:line[:col]` 链接（纯渲染 + 落点回归）。
//
// 控制台是**只读日志**：链接必须
// - **单击**就跳转（IDEA Build Output 的行为；拖选复制时由点击处理里的选区判定放行）；
// - 不改变文本内容（复制出来仍是原文）；
// - 非工作区路径由文件插件判定后给可读提示（不是静默吞掉）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LogTail } from '../../.scratch/client/client/logs.js'
import { openSourceAt, openSourceLink, setOpenSource, setOpenSourceLink } from '../../.scratch/client/client/nav-action.js'

test('★ 日志里的 `src/Foo.java:42` 渲染成可点链接（单击打开），文本内容不变', () => {
  const html = renderToStaticMarkup(
    createElement(LogTail, {
      text: 'ERROR src/Foo.java:42 boom\nok',
      bytes: 30,
      lossy: false,
      highlightErrors: true,
      onOpenLink: () => undefined,
    }),
  )
  assert.match(html, /data-log-link="src\/Foo.java:42"/)
  assert.match(html, /src\/Foo\.java:42/)
  assert.match(html, /点击在编辑器中打开/u, 'tooltip 不再要求 Ctrl/Cmd')
  // 行内容完整（链接外面的文字没被吃掉）
  assert.match(html, /ERROR /)
  assert.match(html, / boom/)
})

test('没有 onOpenLink 时保持老行为（纯文本，不渲染链接）', () => {
  const html = renderToStaticMarkup(
    createElement(LogTail, { text: 'src/Foo.java:42', bytes: 15, lossy: false, highlightErrors: true }),
  )
  assert.doesNotMatch(html, /data-log-link/)
})

test('没有文件链接的日志不产生链接节点', () => {
  const html = renderToStaticMarkup(
    createElement(LogTail, {
      text: 'BUILD SUCCESS in 12:34',
      bytes: 20,
      lossy: false,
      onOpenLink: () => undefined,
    }),
  )
  assert.doesNotMatch(html, /data-log-link/)
})

test('★ 落点：文件插件返回"非工作区"原因时给可读提示', () => {
  const notices = []
  setOpenSourceLink(() => '"/etc/passwd" is outside the workspace', (text) => notices.push(text))
  openSourceLink('s-1', '/etc/passwd', { line: 3 })
  assert.deepEqual(notices, ['"/etc/passwd" is outside the workspace'])
})

test('落点：工作区内成功打开时**不**提示', () => {
  const calls = []
  const notices = []
  setOpenSourceLink(
    (sessionId, candidate, options) => {
      calls.push([sessionId, candidate, options])
      return undefined
    },
    (text) => notices.push(text),
  )
  openSourceLink('s-1', 'src/Foo.java', { line: 42, column: 7 })
  assert.deepEqual(calls, [['s-1', 'src/Foo.java', { line: 42, column: 7 }]])
  assert.deepEqual(notices, [])
})

test('老版本文件插件（没有 openLink）：相对路径退回 openAt，绝对路径给提示', () => {
  const calls = []
  const notices = []
  setOpenSource(undefined)
  setOpenSourceLink(undefined, (text) => notices.push(text))
  setOpenSource((sessionId, path, line) => calls.push([sessionId, path, line]))
  openSourceLink('s-1', 'src/Foo.java', { line: 9 })
  assert.deepEqual(calls, [['s-1', 'src/Foo.java', 9]])
  openSourceLink('s-1', '/etc/passwd', { line: 1 })
  assert.deepEqual(calls.length, 1, '绝对路径不能盲交给 openAt')
})
