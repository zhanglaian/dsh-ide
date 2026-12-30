// 自绘滚动条的几何：滑块多宽、挪多远。
//
// 为什么单测这条纯函数：原生滚动条在这里**做不到**用户要的效果（完整实测表见
// `src/client/tabs/scrollbar.ts`），所以滚动条是自己画的 —— 画错了就是"滑块跑出轨道"
// 或者"拖到头还差一截"，这两种都只在页签很多、很窄的窗口里才出现，肉眼很难复现。
import assert from 'node:assert/strict'
import test from 'node:test'
import { MIN_THUMB, scrollbarMetrics } from '../../.scratch/client/client/tabs/scrollbar.js'

test('没溢出 → 不画（null）', () => {
  assert.equal(scrollbarMetrics({ clientWidth: 400, scrollWidth: 400, scrollLeft: 0, trackWidth: 400 }), null)
  // 1px 的亚像素误差也算没溢出 —— 画出来会是一条几乎占满的滑块，反而闪。
  assert.equal(scrollbarMetrics({ clientWidth: 400, scrollWidth: 401, scrollLeft: 0, trackWidth: 400 }), null)
  assert.equal(scrollbarMetrics({ clientWidth: 400, scrollWidth: 800, scrollLeft: 0, trackWidth: 0 }), null)
})

test('滑块宽度按"可见/总宽"成比例', () => {
  // 可见 300 / 总 900 → 占 1/3；轨道 300 → 滑块 100。
  assert.deepEqual(scrollbarMetrics({ clientWidth: 300, scrollWidth: 900, scrollLeft: 0, trackWidth: 300 }), {
    width: 100,
    x: 0,
  })
})

test('★ 页签特别多时滑块不小于 MIN_THUMB（否则细成一根线，抓不住）', () => {
  const metrics = scrollbarMetrics({ clientWidth: 200, scrollWidth: 20000, scrollLeft: 0, trackWidth: 200 })
  assert.equal(metrics?.width, MIN_THUMB)
})

test('偏移：最左 0、最右恰好等于"轨道 - 滑块"（滑块不会跑出轨道）', () => {
  const input = { clientWidth: 300, scrollWidth: 900, scrollLeft: 0, trackWidth: 300 }
  const max = 900 - 300
  assert.equal(scrollbarMetrics({ ...input, scrollLeft: 0 })?.x, 0)
  assert.equal(scrollbarMetrics({ ...input, scrollLeft: max })?.x, 300 - 100, '滚到底滑块右缘贴住轨道右缘')
  // 中途按比例。
  assert.equal(scrollbarMetrics({ ...input, scrollLeft: max / 2 })?.x, 100)
})

test('越界的 scrollLeft 夹住（橡皮筋/程序设值都可能越界）', () => {
  const input = { clientWidth: 300, scrollWidth: 900, scrollLeft: 0, trackWidth: 300 }
  assert.equal(scrollbarMetrics({ ...input, scrollLeft: -50 })?.x, 0)
  assert.equal(scrollbarMetrics({ ...input, scrollLeft: 99999 })?.x, 200)
})

test('滑块顶到 MIN_THUMB 时，travel 变小但依然不出轨', () => {
  // 轨道 100、滑块被抬到 24 → travel 76。
  const metrics = scrollbarMetrics({ clientWidth: 100, scrollWidth: 10000, scrollLeft: 9900, trackWidth: 100 })
  assert.equal(metrics?.width, MIN_THUMB)
  assert.equal(metrics?.x, 100 - MIN_THUMB)
})
