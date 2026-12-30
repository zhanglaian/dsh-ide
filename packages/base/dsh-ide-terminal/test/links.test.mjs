// 终端链接识别的纯逻辑回归（host 半，`node --test`）。
//
// 这些函数在客户端分块里跑，但全是纯字符串/坐标运算；放进 host 编译 + 这里测，
// 就能把「折行、宽字符、中文标点、成对括号」这些**只有真终端里才暴露**的边界
// 钉死在单元测试里。浏览器里的真点击由 `scripts/smoke-terminal-links.mjs` 负责。
import assert from 'node:assert/strict'
import test from 'node:test'
import { findUrls, isHttpUrl, linksForRow, readLogicalLine, segmentsOf, trimTrailing } from '../lib/links.js'

/**
 * 造一条假 `IBufferLine`（只实现 links.js 用到的三个成员）。
 *
 * 宽字符按东亚宽度算 2 格，第二个单元格是 width 0 的占位符 —— 与 xterm 的真实
 * buffer 一致。
 * @param {string} text - 行文本。
 * @param {{ wrapped?: boolean }} [options] - `wrapped` 表示这是上一条逻辑行的续行。
 * @returns {object} 假行。
 */
function makeLine(text, options = {}) {
  /** @type {{ chars: string, width: number }[]} */
  const cells = []
  for (const character of text) {
    const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u.test(
      character,
    )
    cells.push({ chars: character, width: wide ? 2 : 1 })
    if (wide) cells.push({ chars: '', width: 0 })
  }
  return {
    isWrapped: options.wrapped ?? false,
    length: cells.length,
    getCell(index) {
      const cell = cells[index]
      if (cell === undefined) return undefined
      return { getWidth: () => cell.width, getChars: () => cell.chars }
    },
  }
}

/**
 * 用假行造 `getLine`。
 * @param {object[]} lines - 按 0 基行号排好的行。
 * @returns {(row: number) => object | undefined} 取行函数。
 */
function makeBuffer(lines) {
  return (row) => lines[row]
}

test('识别一行里的 http(s) URL，并给出文本下标', () => {
  assert.deepEqual(findUrls('see https://example.com/a?b=c now'), [
    { url: 'https://example.com/a?b=c', start: 4, end: 29 },
  ])
})

test('剥掉句读、全角标点与不成对的收尾括号', () => {
  assert.deepEqual(
    findUrls('https://example.com/x.').map((item) => item.url),
    ['https://example.com/x'],
  )
  assert.deepEqual(
    findUrls('（https://example.com/a）').map((item) => item.url),
    ['https://example.com/a'],
  )
  assert.deepEqual(
    findUrls('地址：https://example.com/a，然后').map((item) => item.url),
    ['https://example.com/a'],
  )
  assert.equal(trimTrailing('https://a/b)'), 'https://a/b')
})

test('成对括号保留（维基那种地址不该被截断）', () => {
  assert.deepEqual(
    findUrls('https://en.wikipedia.org/wiki/Foo_(bar)').map((item) => item.url),
    ['https://en.wikipedia.org/wiki/Foo_(bar)'],
  )
})

test('非 http(s) 一律不认', () => {
  assert.deepEqual(findUrls('file:///tmp/a javascript:alert(1) mailto:a@b.c'), [])
  assert.equal(isHttpUrl('file:///tmp/a'), false)
  assert.equal(isHttpUrl('https://a.com'), true)
})

test('折行的 URL 拼回一整行（续行的 isWrapped 为 true）', () => {
  const getLine = makeBuffer([makeLine('https://exa'), makeLine('mple.com/x', { wrapped: true })])
  const logical = readLogicalLine(getLine, 1)
  assert.equal(logical?.text, 'https://example.com/x')
  assert.deepEqual(logical?.cells[0], { row: 0, col: 0, width: 1 })
  assert.equal(logical?.cells.at(-1)?.row, 1)
})

test('宽字符占两格：它后面字符的列号要跟着偏', () => {
  const getLine = makeBuffer([makeLine('中 https://e.com')])
  const logical = readLogicalLine(getLine, 0)
  assert.equal(logical?.text.indexOf('https'), 2)
  // 「中」占 0/1 两格，空格在 2，「h」在 3。
  assert.deepEqual(logical?.cells[2], { row: 0, col: 3, width: 1 })
})

test('segmentsOf：按行切段，endCol 是最后一个被占的单元格', () => {
  const cells = [
    { row: 0, col: 0, width: 1 },
    { row: 0, col: 1, width: 1 },
    { row: 1, col: 0, width: 1 },
  ]
  assert.deepEqual(segmentsOf(cells, 0, 3), [
    { row: 0, startCol: 0, endCol: 1 },
    { row: 1, startCol: 0, endCol: 0 },
  ])
})

test('linksForRow：1 基、含首尾，且只回答被问的那一行', () => {
  const getLine = makeBuffer([makeLine('echo https://example.com')])
  const links = linksForRow(getLine, 0, (url, range) => ({ url, range }))
  assert.equal(links.length, 1)
  assert.equal(links[0].url, 'https://example.com')
  // 0 基列 5 的 'h' => 1 基 6；最后一个字符在 0 基列 23 => end.x 24（含）。
  assert.deepEqual(links[0].range, { start: { x: 6, y: 1 }, end: { x: 24, y: 1 } })
  assert.deepEqual(linksForRow(getLine, 1, () => ({})), [])
})

test('linksForRow：跨行 URL 每行一段、每段都带完整 URL', () => {
  const getLine = makeBuffer([makeLine('https://exa'), makeLine('mple.com/x', { wrapped: true })])
  const first = linksForRow(getLine, 0, (url, range) => ({ url, range }))
  const second = linksForRow(getLine, 1, (url, range) => ({ url, range }))
  assert.deepEqual(
    first.map((link) => link.url),
    ['https://example.com/x'],
  )
  assert.deepEqual(
    second.map((link) => link.url),
    ['https://example.com/x'],
  )
})

// ───────────────────── 票 18：文件链接（path:line[:col]） ─────────────────────
import { fileLinksForRow } from '../lib/links.js'

test('★ 文件链接：Foo.java:42 → 文本命中 + 单元格范围', () => {
  const buffer = makeBuffer([makeLine('at com.shop.Foo.main(Foo.java:42)')])
  const matches = fileLinksForRow(buffer, 0)
  assert.equal(matches.length, 1)
  assert.equal(matches[0].link.path, 'Foo.java')
  assert.equal(matches[0].link.line, 42)
  const { startCol, endCol, row } = matches[0].segment
  assert.equal(row, 0)
  assert.ok(startCol >= 0)
  assert.ok(endCol >= startCol)
})

test('★ 同一行的 URL 与文件链接都能识别（各归各的）', () => {
  const line = 'see https://example.com/a then src/Foo.java:42:7'
  const buffer = makeBuffer([makeLine(line)])
  const urlStart = line.indexOf('https')
  const fileStart = line.indexOf('src/Foo.java')
  const matches = fileLinksForRow(buffer, 0)
  assert.equal(matches.length, 1, 'fileLinksForRow 只回答文件链接；URL 由 linksForRow 负责')
  assert.equal(matches[0].link.line, 42)
  assert.equal(matches[0].link.column, 7)
  assert.equal(matches[0].link.start, fileStart)
  assert.ok(matches[0].link.start > urlStart)
})

test('没有文件链接的行返回空（不误认 URL/时间）', () => {
  for (const text of ['build finished in 12:34', 'https://example.com/a:1', 'ERROR: something failed']) {
    const matches = fileLinksForRow(makeBuffer([makeLine(text)]), 0)
    assert.deepEqual(matches, [], text)
  }
})

test('折行的逻辑行：链接分段只回答被问的那一行', () => {
  const first = makeLine('ERROR src/Foo.ja', { wrapped: false })
  const second = makeLine('va:42 failed', { wrapped: true })
  const buffer = makeBuffer([first, second])
  const matches = fileLinksForRow(buffer, 0)
  // 链接横跨两行：第 0 行只拿第 0 行的分段，且坐标在 1 基转换前是 0 基。
  assert.equal(matches.length, 1)
  assert.equal(matches[0].segment.row, 0)
  const secondRow = fileLinksForRow(buffer, 1)
  assert.equal(secondRow.length, 1)
  assert.equal(secondRow[0].segment.row, 1)
})
