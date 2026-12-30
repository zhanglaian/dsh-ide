/**
 * Maven 模块树的 **APG tree 键盘导航纯函数**（B10 非阻塞遗留 #1/#2 收口）。
 *
 * 这里只测 `maven-tree-nav.ts`：给定一份「视觉顺序的可见行」列表，
 * ↑/↓/Home/End 落到哪行、→/← 是展开、折叠、进子级还是回父级。
 * DOM 侧（把渲染出来的树读成这份列表、真移动焦点）由
 * `maven-tree-aria.test.mjs` 的 SSR 结构断言覆盖；真实浏览器里的键盘行为
 * 属于人工验收项（见任务交付说明）。
 *
 * 跑法：`npm test`（脚本先把客户端编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { treeBranchTarget, treeRovingKey, treeRowKey, treeRowKeyParts, treeStepKey } = await import(
  '../../.scratch/client/client/maven-tree-nav.js'
)

/**
 * 造一行导航项。
 * @param key - 行 key。
 * @param level - 1-based 层级。
 * @param children - `{ hasChildren, expanded }`（默认叶子）。
 * @returns 导航项。
 */
function item(key, level, children = {}) {
  return { key, level, hasChildren: false, expanded: false, ...children }
}

// 一棵典型可见树（深度优先前序）：
// module:a（展开）
//   group:a:lifecycle（展开）
//     goal:a:package（叶子）
//   group:a:dependencies（折叠）
// module:b（折叠）
const A = treeRowKey('module', 'a')
const GA = treeRowKey('group', 'a', 'lifecycle')
const GOAL = treeRowKey('goal', 'a', 'package')
const GD = treeRowKey('group', 'a', 'dependencies')
const B = treeRowKey('module', 'b')
const ITEMS = [
  item(A, 1, { hasChildren: true, expanded: true }),
  item(GA, 2, { hasChildren: true, expanded: true }),
  item(GOAL, 3),
  item(GD, 2, { hasChildren: true }),
  item(B, 1, { hasChildren: true }),
]

test('行 key：kind + 分段的编码/解码（用 NUL 分隔，目录里的冒号不会串味）', () => {
  assert.equal(treeRowKey('module', 'order-service'), 'module\u0000order-service')
  assert.equal(treeRowKey('module', ''), 'module\u0000', '根模块目录是空串也要有稳定 key')
  assert.equal(treeRowKey('group', 'a', 'lifecycle'), 'group\u0000a\u0000lifecycle')
  assert.equal(treeRowKey('dep', 'a', 'g:lib:1.2'), 'dep\u0000a\u0000g:lib:1.2', '依赖 key 里的冒号原样保留')
  assert.deepEqual(treeRowKeyParts(treeRowKey('group', 'a', 'plugins')), {
    kind: 'group',
    parts: ['a', 'plugins'],
  })
  assert.deepEqual(treeRowKeyParts(treeRowKey('module', '')), { kind: 'module', parts: [''] })
  assert.equal(treeRowKeyParts('not-a-tree-key'), undefined, '不是树行 key 的不猜')
})

test('ArrowUp/Down 只在前/后一行之间移动，越界不循环', () => {
  assert.equal(treeStepKey(ITEMS, A, 'down'), GA)
  assert.equal(treeStepKey(ITEMS, GOAL, 'down'), GD, '深度优先：子行后面是下一个兄弟分组')
  assert.equal(treeStepKey(ITEMS, GD, 'up'), GOAL)
  assert.equal(treeStepKey(ITEMS, B, 'down'), undefined, '最后一行再往下不动（APG 不循环）')
  assert.equal(treeStepKey(ITEMS, A, 'up'), undefined, '第一行再往上也不动')
  assert.equal(treeStepKey(ITEMS, 'missing', 'down'), undefined, '当前行不在列表里时不动')
})

test('Home/End 落在当前渲染集合的首尾行', () => {
  assert.equal(treeStepKey(ITEMS, GOAL, 'home'), A)
  assert.equal(treeStepKey(ITEMS, GA, 'end'), B)
  assert.deepEqual([...ITEMS].reverse()[0].key, B, 'End 不依赖当前行位置')
})

test('ArrowRight：折叠父行 → 展开；已展开父行 → 焦点进第一个子行；叶子 → 不动', () => {
  assert.deepEqual(treeBranchTarget(ITEMS, B, 'right'), { action: 'expand' }, '折叠的模块行先展开')
  assert.deepEqual(treeBranchTarget(ITEMS, GD, 'right'), { action: 'expand' }, '折叠的依赖分组先展开')
  assert.deepEqual(treeBranchTarget(ITEMS, A, 'right'), { action: 'focus', key: GA }, '已展开 → 进第一个子行')
  assert.deepEqual(treeBranchTarget(ITEMS, GA, 'right'), { action: 'focus', key: GOAL }, '进子级不要求子行相邻层级')
  assert.equal(treeBranchTarget(ITEMS, GOAL, 'right'), undefined, '叶子 Right 不动（不凭空展开假节点）')
})

test('ArrowLeft：展开父行 → 折叠；折叠/叶子 → 焦点回父级；没有父级 → 不动', () => {
  assert.deepEqual(treeBranchTarget(ITEMS, A, 'left'), { action: 'collapse' }, '展开的模块先折叠')
  assert.deepEqual(treeBranchTarget(ITEMS, GA, 'left'), { action: 'collapse' })
  assert.deepEqual(treeBranchTarget(ITEMS, GOAL, 'left'), { action: 'focus', key: GA }, '叶子回父级')
  assert.deepEqual(treeBranchTarget(ITEMS, GD, 'left'), { action: 'focus', key: A }, '折叠的分组回模块行')
  assert.deepEqual(treeBranchTarget(ITEMS, B, 'left'), undefined, '顶层模块没有父级，Left 不动')
  assert.equal(treeBranchTarget(ITEMS, 'missing', 'right'), undefined)
})

test('roving tabindex：焦点行还在就用它，否则归位到第一行；空树没有 tabIndex=0', () => {
  assert.equal(treeRovingKey(ITEMS, GOAL), GOAL, '焦点行仍可见 → 保持')
  assert.equal(treeRovingKey(ITEMS, 'hidden-key'), A, '焦点行被折叠藏掉 → 归位到第一行（Tab 还能进树）')
  assert.equal(treeRovingKey(ITEMS, undefined), A, '第一次渲染 → 第一行')
  assert.equal(treeRovingKey([], undefined), undefined, '空树不产出 tabIndex=0')
  assert.equal(treeRovingKey([], 'x'), undefined)
})
