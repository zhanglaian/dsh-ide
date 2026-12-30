// 文件树的纯逻辑：Shift 区间选择、拖拽接管判定、拖拽捕获。
//
// 这三块的共同点是"错了会静默毁数据"：区间选错 → 用户按删除删掉看不见的东西；
// 拖拽接管判定错 → 面板内部拖拽被当成系统拖文件，然后什么都没发生。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const { expandStopReason, EXPAND_ALL_LIMITS, planInvalidate, rangeBetween } = await import(
  '../../.scratch/client/client/tree/model.js'
)
const { captureDrop, takesDrop } = await import('../../.scratch/client/client/tree/drop.js')

/**
 * 造一行。
 *
 * @param path - 路径。
 * @returns 行。
 */
function row(path) {
  return { path, name: path, kind: 'file', depth: 0, expanded: false, loading: false, error: undefined, git: undefined }
}

const ROWS = [row('a.ts'), row('b.ts'), row('c.ts'), row('d.ts')]

test('★ Shift 区间取的是**可见行**（含两端，正反方向都对）', () => {
  assert.deepEqual(rangeBetween(ROWS, 'a.ts', 'c.ts'), ['a.ts', 'b.ts', 'c.ts'])
  // 反向：从下往上拉。
  assert.deepEqual(rangeBetween(ROWS, 'c.ts', 'a.ts'), ['a.ts', 'b.ts', 'c.ts'])
  // 单点。
  assert.deepEqual(rangeBetween(ROWS, 'b.ts', 'b.ts'), ['b.ts'])
  // 到末尾。
  assert.deepEqual(rangeBetween(ROWS, 'c.ts', 'd.ts'), ['c.ts', 'd.ts'])
})

test('★ 锚点不在可见行里时（目录被折叠）只选终点 —— 不猜、不选看不见的', () => {
  // `hidden/x.ts` 已经不在 rows 里了（它的目录折叠了）。
  assert.deepEqual(rangeBetween(ROWS, 'hidden/x.ts', 'c.ts'), ['c.ts'])
  assert.deepEqual(rangeBetween([], 'a.ts', 'c.ts'), ['c.ts'])
})

test('★ 只接管带 `Files` 的拖拽（面板内部拖拽必须放行）', () => {
  assert.equal(takesDrop(['Files']), true)
  assert.equal(takesDrop(['text/plain', 'Files']), true)
  // 面板内部拖拽（自定义 MIME）不能被接管 —— 否则会被当成"拖了 0 个文件"。
  assert.equal(takesDrop(['application/x-dsh-files']), false)
  assert.equal(takesDrop([]), false)
})

test('captureDrop 只收 file 类型的条目，并**同步**留下 entry', () => {
  const entry = { isFile: true, isDirectory: false, name: 'a.ts' }
  const capture = captureDrop(
    [
      { kind: 'file', webkitGetAsEntry: () => entry },
      { kind: 'string', webkitGetAsEntry: () => entry },
    ],
    [],
  )
  assert.deepEqual(capture.roots, [entry])
  // 有 entry 时**不用**拍平列表（否则目录会被展开两次）。
  assert.deepEqual(capture.files, [])
})

test('没有 `webkitGetAsEntry` 时退到拍平的文件列表（老浏览器）', () => {
  const file = { name: 'a.ts' }
  const capture = captureDrop([{ kind: 'file' }], [file])
  assert.deepEqual(capture.roots, [])
  assert.deepEqual(capture.files, [file])
})

test('`webkitGetAsEntry` 返回 null 时也要退到拍平列表', () => {
  const file = { name: 'a.ts' }
  const capture = captureDrop([{ kind: 'file', webkitGetAsEntry: () => null }], [file])
  assert.deepEqual(capture.roots, [])
  assert.deepEqual(capture.files, [file])
})

test('★ 失效：屏幕上的目录保留旧清单重读，只有折叠着的才丢缓存（否则树会闪）', () => {
  const expanded = new Set(['src', 'src/app'])
  // 根目录永远在屏幕上；展开着的目录现在就在屏幕上。
  assert.deepEqual(planInvalidate(['', 'src', 'src/app'], expanded), {
    reload: ['', 'src', 'src/app'],
    drop: [],
  })
  // 折叠着的目录：留着旧清单会显示旧内容，必须丢。
  assert.deepEqual(planInvalidate(['src/lib', 'docs'], expanded), { reload: [], drop: ['src/lib', 'docs'] })
  // 混合：各走各的。
  assert.deepEqual(planInvalidate(['', 'docs'], expanded), { reload: [''], drop: ['docs'] })
})

test('★ 全部展开的三条预算：目录数 / 行数 / 时间，谁先到谁停', () => {
  // 正常范围内不停。
  assert.equal(expandStopReason({ dirs: 10, rows: 200, elapsed: 50 }), undefined)
  // 目录数：一个 node_modules 就有上万个目录，不能无限展开。
  assert.equal(expandStopReason({ dirs: EXPAND_ALL_LIMITS.dirs, rows: 0, elapsed: 0 }), 'dirs')
  // 行数：渲染量先到就停（别顶到 flatten 的硬上限上）。
  assert.equal(expandStopReason({ dirs: 0, rows: EXPAND_ALL_LIMITS.rows, elapsed: 0 }), 'rows')
  // 时间：宿主慢的时候不能让人干等十秒。
  assert.equal(expandStopReason({ dirs: 0, rows: 0, elapsed: EXPAND_ALL_LIMITS.ms }), 'time')
  // 三条同时撞：按 dirs → rows → time 的顺序报（稳定，测试不会随机红）。
  assert.equal(
    expandStopReason({ dirs: EXPAND_ALL_LIMITS.dirs, rows: EXPAND_ALL_LIMITS.rows, elapsed: EXPAND_ALL_LIMITS.ms }),
    'dirs',
  )
  // 预算可以注入（单测 / 未来的设置项）。
  assert.equal(expandStopReason({ dirs: 5, rows: 0, elapsed: 0 }, { dirs: 5, rows: 10, ms: 10 }), 'dirs')
})
