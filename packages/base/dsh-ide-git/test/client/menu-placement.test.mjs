/**
 * 票 16：SCM 右键菜单的**落点**（纯函数）。
 *
 * 和 `dsh-ide-runs` 的 `pane-menu-placement.test.mjs` 同一口径（两个包各一份
 * 实现，测试也各一份 —— 谁改了都知道）。SCM 面板贴着窗口右边缘，所以「贴边
 * 左长」这条尤其关键。
 *
 * 跑法：`npm test`（脚本先把客户端编译到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { scmMenuPlacementOf } = await import('../../.scratch/client/client/scm/menu-placement.js')

/** 视口：1600×1000（"贴右边缘"的阈值是 1600 - 168 = 1432）。 */
const VIEW = { viewportWidth: 1600, viewportHeight: 1000 }

test('★ 上半屏：锚点就是手势坐标，向下展开、左缘贴指针', () => {
  assert.deepEqual(scmMenuPlacementOf({ x: 400, y: 200, ...VIEW }), {
    anchorPoint: { x: 400, y: 200 },
    side: 'bottom',
    align: 'start',
  })
})

test('★ 下半屏：往上翻', () => {
  const placement = scmMenuPlacementOf({ x: 400, y: 800, ...VIEW })
  assert.equal(placement.side, 'top')
  assert.deepEqual(placement.anchorPoint, { x: 400, y: 800 })
})

test('★ 贴右边缘：卡片右缘贴指针，向左长（SCM 面板就在窗口右边缘）', () => {
  const placement = scmMenuPlacementOf({ x: 1500, y: 200, ...VIEW })
  assert.equal(placement.align, 'end')
  assert.equal(placement.anchorPoint.x, 1500)
})

test('★ 右半屏但还有余量：仍是左缘贴指针', () => {
  assert.equal(scmMenuPlacementOf({ x: 1000, y: 200, ...VIEW }).align, 'start')
})

test('★ 坐标夹在视口内', () => {
  assert.equal(scmMenuPlacementOf({ x: -5, y: 200, ...VIEW }).anchorPoint.x, 12)
  assert.equal(scmMenuPlacementOf({ x: 5000, y: 200, ...VIEW }).anchorPoint.x, 1588)
})

test('★ 视口宽未知：原样返回，不翻边不夹取', () => {
  const placement = scmMenuPlacementOf({ x: 5000, y: 200, viewportHeight: 1000 })
  assert.deepEqual(placement.anchorPoint, { x: 5000, y: 200 })
  assert.equal(placement.align, 'start')
  assert.equal(placement.side, 'bottom')
})
