/**
 * 左右对比的行模型（`split-model.ts`）。
 *
 * 这一块唯一"会错得很难看"的东西是**配对**：改动块里删除行和新增行要按
 * `第 i 删 ↔ 第 i 增` 对齐（官方变更视图就是这样），错一行整段代码就对着错误的
 * 行号看。另外 `tokenLine` 必须和整侧高亮文本的行序严格一致，错一个下标就是
 * "行号对、颜色串行"。
 *
 * 纯函数，不跑浏览器（被测代码是 `tsc` 编译到 `.scratch/client/` 的产物）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { buildSplitModel, isOneSidedDiff, SPLIT_MAX_ROWS } = await import('../../.scratch/client/client/scm/split-model.js')

/**
 * 造一条 hunk 行。
 *
 * @param kind - 行类别。
 * @param text - 正文。
 * @param numbers - 旧侧 / 新侧行号。
 * @returns DiffLine。
 */
function line(kind, text, numbers = {}) {
  return { kind, text, ...numbers }
}

/**
 * 造一个 hunk。
 *
 * @param lines - hunk 正文行。
 * @param header - hunk 头（`@@ … @@` 整行）。
 * @returns DiffHunk。
 */
function hunk(lines, header = '@@ -1,3 +1,3 @@') {
  return {
    oldStart: 1,
    oldLines: 3,
    newStart: 1,
    newLines: 3,
    header: '',
    headerLine: header,
    lines,
    raw: lines.map((item) => `${item.kind === 'context' ? ' ' : item.kind === 'add' ? '+' : item.kind === 'del' ? '-' : '\\'}${item.text}`),
  }
}

test('上下文行左右各一格，两侧行号都在', () => {
  const model = buildSplitModel([
    hunk([line('context', 'const a = 1', { oldNo: 7, newNo: 7 })]),
  ])
  assert.equal(model.rows.length, 2, 'hunk 头 + 1 行')
  assert.deepEqual(model.rows[0], { kind: 'hunk', header: '@@ -1,3 +1,3 @@' })
  assert.deepEqual(model.rows[1], {
    kind: 'pair',
    left: { kind: 'context', no: 7, text: 'const a = 1', tokenLine: 0 },
    right: { kind: 'context', no: 7, text: 'const a = 1', tokenLine: 0 },
  })
  assert.equal(model.oldText, 'const a = 1')
  assert.equal(model.newText, 'const a = 1')
})

test('改动块逐行配对：第 i 删 ↔ 第 i 增，多出来的一侧补空', () => {
  const model = buildSplitModel([
    hunk([
      line('del', 'old one', { oldNo: 10 }),
      line('del', 'old two', { oldNo: 11 }),
      line('add', 'new one', { newNo: 10 }),
    ]),
  ])
  const pairs = model.rows.filter((row) => row.kind === 'pair')
  assert.equal(pairs.length, 2)
  assert.deepEqual(pairs[0], {
    kind: 'pair',
    left: { kind: 'del', no: 10, text: 'old one', tokenLine: 0 },
    right: { kind: 'add', no: 10, text: 'new one', tokenLine: 0 },
  })
  assert.deepEqual(pairs[1], {
    kind: 'pair',
    left: { kind: 'del', no: 11, text: 'old two', tokenLine: 1 },
    right: undefined,
  })
  assert.equal(model.oldText, 'old one\nold two')
  assert.equal(model.newText, 'new one')
})

test('增删数量不等时另一侧补空（左空 / 右空都要有）', () => {
  const model = buildSplitModel([
    hunk([line('add', 'a', { newNo: 1 }), line('add', 'b', { newNo: 2 })]),
    hunk([line('del', 'c', { oldNo: 3 })]),
  ])
  const pairs = model.rows.filter((row) => row.kind === 'pair')
  assert.equal(pairs.length, 3)
  assert.equal(pairs[0].left, undefined, '纯新增：左边空')
  assert.equal(pairs[2].right, undefined, '纯删除：右边空')
})

test('meta 行单独一行，不占行号、不进高亮文本', () => {
  const model = buildSplitModel([
    hunk([
      line('del', 'old', { oldNo: 1 }),
      line('meta', ' No newline at end of file'),
      line('add', 'new', { newNo: 1 }),
    ]),
  ])
  const meta = model.rows.find((row) => row.kind === 'meta')
  assert.deepEqual(meta, { kind: 'meta', text: 'No newline at end of file' })
  assert.equal(model.oldText, 'old')
  assert.equal(model.newText, 'new')
})

test('tokenLine 与整侧文本的行序严格一致（高亮不会串行）', () => {
  const model = buildSplitModel([
    hunk(
      [
        line('context', 'keep 1', { oldNo: 1, newNo: 1 }),
        line('del', 'gone 1', { oldNo: 2 }),
        line('del', 'gone 2', { oldNo: 3 }),
        line('add', 'added 1', { newNo: 2 }),
        line('context', 'keep 2', { oldNo: 4, newNo: 3 }),
        line('add', 'added 2', { newNo: 4 }),
      ],
      '@@ -1,4 +1,4 @@',
    ),
  ])
  const oldLines = model.oldText.split('\n')
  const newLines = model.newText.split('\n')
  for (const row of model.rows) {
    if (row.kind !== 'pair') continue
    if (row.left !== undefined) assert.equal(oldLines[row.left.tokenLine], row.left.text, `左 ${row.left.text}`)
    if (row.right !== undefined) assert.equal(newLines[row.right.tokenLine], row.right.text, `右 ${row.right.text}`)
  }
  // 删 / 增在各自一侧按出现顺序排列
  assert.equal(model.oldText, 'keep 1\ngone 1\ngone 2\nkeep 2')
  assert.equal(model.newText, 'keep 1\nadded 1\nkeep 2\nadded 2')
})

test('多个 hunk 之间各有一个 hunk 头', () => {
  const model = buildSplitModel([
    hunk([line('context', 'a', { oldNo: 1, newNo: 1 })], '@@ -1,1 +1,1 @@'),
    hunk([line('context', 'z', { oldNo: 50, newNo: 50 })], '@@ -50,1 +50,1 @@'),
  ])
  assert.deepEqual(
    model.rows.filter((row) => row.kind === 'hunk').map((row) => row.header),
    ['@@ -1,1 +1,1 @@', '@@ -50,1 +50,1 @@'],
  )
  assert.equal(model.hiddenLines, 0)
})

test('超过行数上限时截断，并记下被隐藏的行数', () => {
  const lines = Array.from({ length: 20 }, (_, index) => line('context', `line ${index}`, { oldNo: index + 1, newNo: index + 1 }))
  const model = buildSplitModel([hunk(lines)], 10)
  assert.equal(model.rows.length, 10, '正好停在上限')
  assert.ok(model.hiddenLines > 0, `hiddenLines=${model.hiddenLines}`)
  // 剩下的 hunk 行不再进文本（高亮也不需要）
  assert.equal(model.oldText.split('\n').length, 9)
})

test('空 hunk 列表返回空模型', () => {
  const model = buildSplitModel([])
  assert.deepEqual(model, { rows: [], oldText: '', newText: '', hiddenLines: 0 })
  assert.ok(SPLIT_MAX_ROWS >= 500, '默认上限要能装下正常的大改动')
})

test('只有一侧的改动：纯新增 / 纯删除要固定单栏（官方同款规则）', () => {
  // 用户："新文件应该都是单栏展示（切换单栏和双栏对它也没用，官方就这样的）"
  assert.equal(isOneSidedDiff([hunk([line('add', 'a', { newNo: 1 }), line('add', 'b', { newNo: 2 })])]), true)
  assert.equal(isOneSidedDiff([hunk([line('del', 'a', { oldNo: 1 })])]), true)
  // 上下文行不算"另一侧有改动"：新文件带 3 行上下文也还是纯新增
  assert.equal(
    isOneSidedDiff([hunk([line('context', 'keep', { oldNo: 1, newNo: 1 }), line('add', 'new', { newNo: 2 })])]),
    true,
  )
  // 有增有删 → 两栏
  assert.equal(isOneSidedDiff([hunk([line('del', 'old', { oldNo: 1 }), line('add', 'new', { newNo: 1 })])]), false)
  // 只有上下文（理论上不会出现）→ 不强制单栏
  assert.equal(isOneSidedDiff([hunk([line('context', 'keep', { oldNo: 1, newNo: 1 })])]), false)
  assert.equal(isOneSidedDiff([]), false)
})
