// 编辑器**滚动位置记忆**的回归（用户："滚到最下面，切到对话区再回来，滚动条回到最上面"）。
//
// 为什么测纯函数：记忆本身就是一个 Map + LRU（`scroll-memory.ts`），不依赖 DOM；
// 真正的滚动恢复在 `CodeEditor.wireEditorNavigation` 里，靠浏览器布局才能验
// （仓库客户端测试没有布局引擎）。这里守住"记哪把键、什么时候不该记、上限多少"
// 这三件容易静默写错的事。
import assert from 'node:assert/strict'
import test from 'node:test'

const { SCROLL_MEMORY_MAX, readScroll, rememberScroll, resetScrollMemory, scrollKey } = await import(
  '../../.scratch/client/client/editor/scroll-memory.js'
)

test('★ 按「会话 + 文件」分别记：同名文件在不同会话里互不串位', () => {
  resetScrollMemory()
  rememberScroll('sess-a', 'src/A.java', { line: 120 })
  rememberScroll('sess-b', 'src/A.java', { line: 7 })
  assert.deepEqual(readScroll('sess-a', 'src/A.java'), { line: 120 })
  assert.deepEqual(readScroll('sess-b', 'src/A.java'), { line: 7 })
  assert.equal(readScroll('sess-c', 'src/A.java'), undefined)
})

test('★ Windows 反斜杠与正斜杠是同一个文件（同一把键）', () => {
  resetScrollMemory()
  rememberScroll('sess-a', 'src\\main\\A.java', { line: 42 })
  assert.deepEqual(readScroll('sess-a', 'src/main/A.java'), { line: 42 })
  assert.equal(scrollKey('sess-a', 'src\\A.java'), scrollKey('sess-a', 'src/A.java'))
})

test('★ 读到不清除：切来切去多次都回到同一个位置', () => {
  resetScrollMemory()
  rememberScroll('sess-a', 'src/A.java', { line: 50 })
  assert.deepEqual(readScroll('sess-a', 'src/A.java'), { line: 50 })
  assert.deepEqual(readScroll('sess-a', 'src/A.java'), { line: 50 })
})

test('★ 坏行号（0 / 负数 / NaN）不写：宁可回顶部，也不跳到不存在的行', () => {
  resetScrollMemory()
  rememberScroll('sess-a', 'src/A.java', { line: 0 })
  rememberScroll('sess-a', 'src/A.java', { line: -3 })
  rememberScroll('sess-a', 'src/A.java', { line: Number.NaN })
  assert.equal(readScroll('sess-a', 'src/A.java'), undefined)
})

test(`★ 上限 ${SCROLL_MEMORY_MAX}：超出淘汰最久没碰的，最近的一定还在`, () => {
  resetScrollMemory()
  const total = SCROLL_MEMORY_MAX + 5
  for (let index = 1; index <= total; index += 1) {
    rememberScroll('sess-a', `src/F${String(index)}.java`, { line: index })
  }
  assert.equal(readScroll('sess-a', 'src/F1.java'), undefined, '最老的 5 个被淘汰')
  assert.deepEqual(readScroll('sess-a', `src/F${String(total)}.java`), { line: total })
  // 再碰一下最老的那个（F6）→ 它变成最新，下一轮淘汰不该淘汰它。
  rememberScroll('sess-a', 'src/F6.java', { line: 6 })
  rememberScroll('sess-a', 'src/F-new.java', { line: 999 })
  assert.deepEqual(readScroll('sess-a', 'src/F6.java'), { line: 6 }, '刚碰过的不能被淘汰')
})
