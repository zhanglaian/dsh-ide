/**
 * 「运行」页选中状态（票 05 / D-B2-3）—— 模块级 store 的纯逻辑测试。
 *
 * 验收项「切换图标后…选中实例保留」的失败方式很安静：切页/切会话再回来，
 * 控制台默默回到"全部 run"，或者筛在一个已经被 prune 掉的 id 上变成空屏。
 * 所以这里钉住三件事：
 *   · 选中/清除/重复选中（引用稳定，不触发无谓重渲染）；
 *   · 快照与订阅（`useSyncExternalStore` 的契约）；
 *   · 选中的实例消失后 `selectionAlive` 能识别（调用方据此回退，不留空屏）。
 *
 * 跑法：`npm test`（脚本先编译 client 到 `.scratch/client/`；和浏览器 bundle 同一份代码）
 */
import assert from 'node:assert/strict'

const store = await import('../../.scratch/client/client/run-pane-store.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown} fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

check('初始：什么都不选（控制台显示全部 run，和今天一致）', () => {
  store.selectRun(undefined)
  assert.deepEqual(store.runPaneSnapshot(), {})
})

check('选中一条实例 → 快照里是它的 id', () => {
  store.selectRun('run_42')
  assert.equal(store.runPaneSnapshot().selectedRunId, 'run_42')
})

check('★ 重复选中同一条：快照引用不变、不通知订阅者（避免无谓重渲染）', () => {
  let notified = 0
  const off = store.subscribeRunPane(() => {
    notified += 1
  })
  const first = store.runPaneSnapshot()
  store.selectRun('run_42')
  assert.equal(store.runPaneSnapshot(), first, '内容没变必须返回同一个引用（useSyncExternalStore 要求）')
  assert.equal(notified, 0)
  off()
})

check('★ 切换到另一条：通知一次，快照更新', () => {
  let notified = 0
  const off = store.subscribeRunPane(() => {
    notified += 1
  })
  store.selectRun('run_7')
  assert.equal(notified, 1)
  assert.equal(store.runPaneSnapshot().selectedRunId, 'run_7')
  off()
})

check('★ 清除选择（显示全部）→ 快照回到空对象', () => {
  let notified = 0
  const off = store.subscribeRunPane(() => {
    notified += 1
  })
  store.selectRun(undefined)
  assert.deepEqual(store.runPaneSnapshot(), {})
  assert.equal(notified, 1)
  off()
})

check('★ 取消订阅之后不再收到通知（页签卸载不泄漏监听器）', () => {
  let notified = 0
  store.subscribeRunPane(() => {
    notified += 1
  })()
  store.selectRun('run_9')
  assert.equal(notified, 0, '取消订阅后仍被通知 = 内存泄漏 + 卸载后的 setState')
})

check('★ fallbackSelection：选中的实例被 prune 后回退到「全部 run」（不再空屏）', () => {
  const live = new Set(['run_1', 'run_2'])
  assert.equal(store.fallbackSelection('run_1', live), 'run_1', '还活着 → 保持选中')
  assert.equal(store.fallbackSelection('run_gone', live), undefined, '已被 prune → 回退到全部（否则控制台空屏）')
  assert.equal(store.fallbackSelection(undefined, live), undefined)
  assert.equal(store.fallbackSelection('run_1', new Set()), undefined, '一条实例都没有时也回退')
})

check('★ selectionAlive：被 prune 掉的实例能识别（调用方据此回退，不留空屏）', () => {
  const live = new Set(['run_1', 'run_2'])
  assert.equal(store.selectionAlive('run_1', live), true)
  assert.equal(store.selectionAlive('run_gone', live), false)
  assert.equal(store.selectionAlive(undefined, live), false)
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
