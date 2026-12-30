// 预览标签**识别**的回归。
//
// 这一段代码的全部难点在"哪一个是我们的页签"。平台的 `conversation.view` 页签
// 条渲染出来只有 `{label}` 文本，没有任何承载 view id 的属性 —— 而**别的插件
// 也用文件名当标题**（本仓库的 git diff 页签就是）。所以这里守住三件事：
//   ① 能通过 React 的 fiber key 精确命中（首选路径）；
//   ② fiber 读不到时退到文本匹配，但**只在唯一时**命中；
//   ③ 有歧义时**一个都不标** —— 宁可不加斜体，也不能改别人的页签。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom, fakeElement } from './dom.mjs'

installDom()
// 判定住在 `buttons.ts`（激活页签和加斜体共用同一处），所以测的是它。
const { findTabButton, pickAmbiguousTab, viewIdOfNode } = await import('../../.scratch/client/client/tabs/buttons.js')

/**
 * 造一个页签按钮。
 *
 * @param text - 按钮文本。
 * @param options - `{key, keyName, wrapper}`。
 * @returns 按钮。
 */
function tab(text, options = {}) {
  const button = fakeElement()
  button.textContent = text
  if (options.key !== undefined) {
    // React 在宿主节点上挂的正是这个形状：`__reactFiber$<rand>` → fiber。
    const fiber = options.wrapper === true ? { key: null, return: { key: options.key, return: null } } : { key: options.key, return: null }
    button[options.keyName ?? '__reactFiber$abc123'] = fiber
  }
  return button
}

test('★ 首选路径：按 React fiber key 精确命中（别的插件标题相同也不受影响）', () => {
  // 两个按钮**标题完全一样** —— 一个是我们的预览页签，一个是 git 的 diff 页签。
  const ours = tab('a.ts', { key: 'devtools-file-preview' })
  const theirs = tab('a.ts', { key: 'devtools-diff:sess-1:src/a.ts' })
  assert.equal(findTabButton([theirs, ours], 'devtools-file-preview', 'a.ts'), ours)
  assert.equal(findTabButton([ours, theirs], 'devtools-diff:sess-1:src/a.ts', 'a.ts'), theirs)
})

test('★ 退路：fiber 读不到时按文本命中（唯一时）', () => {
  const ours = tab('a.ts')
  const other = tab('b.ts')
  assert.equal(findTabButton([other, ours], 'devtools-file-preview', 'a.ts'), ours)
})

test('★★ 有歧义时一个都不标（不能给别人的页签加斜体）', () => {
  // 两个同名、都没有 fiber 信息 —— 无法区分，所以放弃。
  const first = tab('a.ts')
  const second = tab('a.ts')
  assert.equal(findTabButton([first, second], 'devtools-file-preview', 'a.ts'), undefined)
})

test('文本匹配前会 trim（页签里有换行/缩进也不能漏）', () => {
  const ours = tab('  a.ts\n')
  assert.equal(findTabButton([ours], 'devtools-file-preview', 'a.ts'), ours)
})

test('fiber key 为空串 / null 时不算命中（不能误命中一个 key 为空的节点）', () => {
  const empty = tab('a.ts', { key: '' })
  assert.equal(viewIdOfNode(empty), '', '空 key 不能被当成 id')
  const nulled = tab('a.ts', { key: null })
  assert.equal(viewIdOfNode(nulled), '')
  assert.equal(findTabButton([empty], 'devtools-file-preview', 'a.ts'), empty, 'fiber 没读到 → 退到文本匹配')
})

test('fiber 指针落在子 fiber 上时，往上找两层也能拿到 key', () => {
  const wrapper = tab('a.ts', { key: 'devtools-file-preview', wrapper: true })
  assert.equal(viewIdOfNode(wrapper), 'devtools-file-preview')
})

test('节点上没有任何 React 字段时安静返回空串（不抛）', () => {
  assert.equal(viewIdOfNode(fakeElement()), '')
})

test('页签条里一个按钮都没有时返回 undefined（不抛）', () => {
  assert.equal(findTabButton([], 'devtools-file-preview', 'a.ts'), undefined)
})

test('★ 歧义时的"最不坏"选择：优先没被选中的同名页签（激活路径用）', () => {
  const first = fakeElement()
  first.textContent = 'a.ts'
  first.getAttribute = (name) => (name === 'aria-selected' ? 'true' : null)
  const second = fakeElement()
  second.textContent = 'a.ts'
  second.getAttribute = () => null
  // 精确判定放弃了（歧义），但激活不能什么都不做。
  assert.equal(findTabButton([first, second], 'devtools-file-preview', 'a.ts'), undefined)
  assert.equal(pickAmbiguousTab([first, second], 'a.ts'), second, '应该挑没选中的那个')
  // 两个都选中（异常状态）时退化成第一个，不能返回 undefined。
  assert.equal(pickAmbiguousTab([first, first], 'a.ts'), first)
  // 一个都不匹配时返回 undefined（不能瞎点别人的页签）。
  assert.equal(pickAmbiguousTab([first], 'b.ts'), undefined)
})
