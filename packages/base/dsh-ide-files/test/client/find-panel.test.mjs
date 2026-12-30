// 查找 / 替换面板的**逻辑层**回归。
//
// 面板 DOM 只能在真实浏览器里验（脚本 `shot-find` 那一类），但有两件容易悄悄坏、
// 且不需要 DOM 就能钉住的事：
//
//   1. 匹配计数：总数 / 当前第几个 / 超大文件截断 —— 决定「2/17」还是「无结果」；
//   2. 扩展装配：自定义面板必须能塞进 EditorState，且**不能**在初始状态就打开。
//
// 计数用的是 `SearchQuery.getCursor` 这条公开 API；如果哪天换实现，这里会先红。
import assert from 'node:assert/strict'
import test from 'node:test'
import { SearchQuery, searchPanelOpen } from '@codemirror/search'
import { EditorState } from '@codemirror/state'

const { matchSummary, findPhrasesExtension, findPhrasesSignature, findPanelExtension } = await import(
  '../../.scratch/client/client/editor/search-panel.js'
)

/**
 * 造一个文档状态。
 *
 * @param doc - 文档内容。
 * @param selection - 光标位置（省略放开头）。
 * @returns 编辑器状态。
 */
function stateOf(doc, selection) {
  return EditorState.create(selection === undefined ? { doc } : { doc, selection })
}

test('★ 匹配计数：总数、当前序号（选区正好压在一个匹配上）', () => {
  const state = stateOf('Order a\nOrder b\norder c\n', { anchor: 8, head: 13 })
  const summary = matchSummary(state, new SearchQuery({ search: 'Order' }))
  assert.deepEqual(summary, { total: 3, index: 1, truncated: false })

  const first = matchSummary(stateOf('Order a\nOrder b\n', { anchor: 0, head: 5 }), new SearchQuery({ search: 'Order' }))
  assert.equal(first.index, 0)
  assert.equal(first.total, 2)
})

test('★ 选区不是匹配时只报总数（index = -1），不猜一个"当前"', () => {
  const state = stateOf('Order a\nOrder b\n', { anchor: 7, head: 7 })
  assert.deepEqual(matchSummary(state, new SearchQuery({ search: 'Order' })), {
    total: 2,
    index: -1,
    truncated: false,
  })
})

test('★ 大小写 / 全字 / 正则开关参与计数', () => {
  const doc = 'order Order orderly\n'
  // 默认不区分大小写：`order`、`Order`、`orderly` 前缀 = 3。
  assert.equal(matchSummary(stateOf(doc), new SearchQuery({ search: 'Order' })).total, 3)
  assert.equal(matchSummary(stateOf(doc), new SearchQuery({ search: 'Order', caseSensitive: true })).total, 1)
  assert.equal(matchSummary(stateOf(doc), new SearchQuery({ search: 'Order', wholeWord: true })).total, 2)
  assert.equal(matchSummary(stateOf(doc), new SearchQuery({ search: 'Order', regexp: true })).total, 3)
  // 不开正则时 `.` `*` 是普通字符。
  assert.equal(matchSummary(stateOf(doc), new SearchQuery({ search: 'Order.*y' })).total, 0)
  assert.equal(matchSummary(stateOf(doc), new SearchQuery({ search: 'Order.*y', regexp: true })).total, 1)
})

test('★ 空查询 / 非法正则不出计数（也不抛）', () => {
  const state = stateOf('Order\n')
  assert.deepEqual(matchSummary(state, new SearchQuery({ search: '' })), { total: 0, index: -1, truncated: false })
  const invalid = new SearchQuery({ search: '(', regexp: true })
  assert.equal(invalid.valid, false)
  assert.deepEqual(matchSummary(state, invalid), { total: 0, index: -1, truncated: false })
})

test('★ 超过上限显示截断（总数 = 上限，truncated = true）', () => {
  const state = stateOf('x x x x x\n')
  const summary = matchSummary(state, new SearchQuery({ search: 'x' }), 3)
  assert.deepEqual(summary, { total: 3, index: -1, truncated: true })
})

test('★ 自定义面板扩展能塞进 EditorState，初始不打开面板', () => {
  const state = EditorState.create({ doc: 'const a = 1\n', extensions: [findPanelExtension()] })
  assert.equal(searchPanelOpen(state), false)
  assert.equal(state.doc.length, 12)
})

test('★ 内置命令的短语走中文兜底，且签名随短语值变化', () => {
  const state = EditorState.create({ doc: 'a\n', extensions: [findPhrasesExtension()] })
  assert.equal(state.phrase('Go to line'), '转到行')
  assert.equal(state.phrase('go'), '转到')
  assert.equal(state.phrase('current match'), '当前匹配')
  assert.equal(typeof findPhrasesSignature(), 'string')
  assert.ok(findPhrasesSignature().includes('转到行'))
})
