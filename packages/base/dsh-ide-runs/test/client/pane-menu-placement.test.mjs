/**
 * 右键菜单的**落点**（纯函数）。
 *
 * 钉住的是用户口径与边界：
 *   1. 锚点默认就是这次手势的 `clientX/clientY`；
 *   2. **右下优先**：下方还有菜单高度的空间就向下展开（即使在视口下半部）；
 *      只有下方确实放不下才向上翻；
 *   3. 横向默认左缘贴指针，只有右侧放不下且左侧放得下才改成右缘贴指针；
 *   4. 边界刚好放得下时不翻；菜单实测高度变化会影响是否下翻；
 *   5. 两侧都放不下时选空间更大的一边，并把锚点平移进视口安全边；
 *   6. 未给视口宽（Node / 未知环境）时坐标原样返回。
 *
 * 跑法：`npm test`（脚本先把客户端编译到 `.scratch/client/`，和浏览器 bundle 同一份代码）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { paneMenuPlacementOf } = await import('../../.scratch/client/client/pane-menu-placement.js')

/** 视口：1600×1000；菜单：156×80（紧凑卡片三行）。 */
const VIEW = { viewportWidth: 1600, viewportHeight: 1000 }
const MENU = { menuWidth: 156, menuHeight: 80 }

test('★ 视口下半部但下方还有空间：保持向下、左缘贴指针（不按半屏误翻）', () => {
  assert.deepEqual(paneMenuPlacementOf({ x: 400, y: 800, ...VIEW, ...MENU }), {
    anchorPoint: { x: 400, y: 800 },
    side: 'bottom',
    align: 'start',
  })
  // 文件末尾的行也一样：只要放得下菜单，就留在光标右下方。
  const nearEnd = paneMenuPlacementOf({ x: 400, y: 900, ...VIEW, ...MENU })
  assert.equal(nearEnd.side, 'bottom', '下方剩 84px，足够容纳 80px 的菜单')
  assert.deepEqual(nearEnd.anchorPoint, { x: 400, y: 900 })
})

test('★ 下方放不下、上方放得下：才向上翻，坐标仍贴指针', () => {
  const placement = paneMenuPlacementOf({ x: 400, y: 940, ...VIEW, ...MENU })
  assert.equal(placement.side, 'top')
  assert.deepEqual(placement.anchorPoint, { x: 400, y: 940 })
  assert.equal(placement.align, 'start')
})

test('★ 边界：下方刚好放得下时保持向下，多 1px 才翻', () => {
  // 1000 - 12(边距) - 80(菜单高) - 4(间隙) = 904：下方正好 80px。
  assert.equal(paneMenuPlacementOf({ x: 400, y: 904, ...VIEW, ...MENU }).side, 'bottom')
  assert.equal(paneMenuPlacementOf({ x: 400, y: 905, ...VIEW, ...MENU }).side, 'top')
})

test('★ 菜单越高越容易上翻：按实测高度判断，而不是写死阈值', () => {
  const tall = paneMenuPlacementOf({ x: 400, y: 850, ...VIEW, menuWidth: 156, menuHeight: 200 })
  assert.equal(tall.side, 'top', '下方剩 134px，放不下 200px 的高菜单')
  const compact = paneMenuPlacementOf({ x: 400, y: 850, ...VIEW, menuWidth: 156, menuHeight: 80 })
  assert.equal(compact.side, 'bottom', '位置不变，矮菜单下方放得下就不翻')
})

test('★ 横向：默认左缘贴指针，右侧放不下且左侧放得下时才改成右缘贴指针', () => {
  // 右边安全区边界：1600 - 12 - 156 = 1432。
  assert.equal(paneMenuPlacementOf({ x: 1000, y: 200, ...VIEW, ...MENU }).align, 'start')
  assert.equal(paneMenuPlacementOf({ x: 1432, y: 200, ...VIEW, ...MENU }).align, 'start')
  const flipped = paneMenuPlacementOf({ x: 1433, y: 200, ...VIEW, ...MENU })
  assert.equal(flipped.align, 'end', '右侧只剩 155px，卡片必须向左长')
  assert.deepEqual(flipped.anchorPoint, { x: 1433, y: 200 })
})

test('★ 指针贴视口边缘：夹进 12px 安全区，同时仍选对展开方向', () => {
  assert.equal(paneMenuPlacementOf({ x: -5, y: 200, ...VIEW, ...MENU }).anchorPoint.x, 12)
  const rightEdge = paneMenuPlacementOf({ x: 5000, y: 200, ...VIEW, ...MENU })
  assert.equal(rightEdge.anchorPoint.x, 1588, '锚点不能跑到视口外')
  assert.equal(rightEdge.align, 'end', '贴右边缘必须向左长')
  assert.equal(rightEdge.side, 'bottom')
})

test('★ 横向两侧都放不下：选空间更大的一边，并把锚点平移进视口', () => {
  const narrow = { viewportWidth: 800, viewportHeight: 600 }
  const wideMenu = { menuWidth: 600, menuHeight: 80 }

  // x=300：右 488 > 左 288，但两侧都小于 600 → 仍向右长，锚点左移到 188，卡片落 [188, 788]。
  const preferRight = paneMenuPlacementOf({ x: 300, y: 100, ...narrow, ...wideMenu })
  assert.equal(preferRight.align, 'start')
  assert.equal(preferRight.anchorPoint.x, 188)
  assert.ok(preferRight.anchorPoint.x + 600 <= 800 - 12)

  // x=600：左 588 > 右 188，两侧都小于 600 → 向左长，锚点右移到 612，卡片落 [12, 612]。
  const preferLeft = paneMenuPlacementOf({ x: 600, y: 100, ...narrow, ...wideMenu })
  assert.equal(preferLeft.align, 'end')
  assert.equal(preferLeft.anchorPoint.x, 612)
  assert.ok(preferLeft.anchorPoint.x - 600 >= 12)
})

test('★ 纵向两侧都放不下：选空间更大的一边，并把锚点平移进视口', () => {
  const shortView = { viewportWidth: 800, viewportHeight: 300 }
  const tallMenu = { menuWidth: 156, menuHeight: 200 }

  // y=150：上下各 134px 都小于 200 → 向下；锚点上移到 84，卡片落 [88, 288]。
  const preferBelow = paneMenuPlacementOf({ x: 400, y: 150, ...shortView, ...tallMenu })
  assert.equal(preferBelow.side, 'bottom')
  assert.equal(preferBelow.anchorPoint.y, 84)
  assert.ok(preferBelow.anchorPoint.y + 4 + 200 <= 300 - 12)

  // y=200：下方 84 < 上方 184，但上方也不足 200 → 向上；锚点下移到 216，卡片落 [12, 212]。
  const preferAbove = paneMenuPlacementOf({ x: 400, y: 200, ...shortView, ...tallMenu })
  assert.equal(preferAbove.side, 'top')
  assert.equal(preferAbove.anchorPoint.y, 216)
  assert.ok(preferAbove.anchorPoint.y - 4 - 200 >= 12)
})

test('★ 视口宽未知（Node / 未知环境）：原样返回，不翻边不夹取', () => {
  const placement = paneMenuPlacementOf({ x: 5000, y: 200, viewportHeight: 1000 })
  assert.deepEqual(placement.anchorPoint, { x: 5000, y: 200 })
  assert.equal(placement.align, 'start')
  assert.equal(placement.side, 'bottom')
})

test('★ 未传菜单实测尺寸时用紧凑卡片兜底：仍然按可用空间判断', () => {
  assert.equal(paneMenuPlacementOf({ x: 400, y: 900, ...VIEW }).side, 'bottom')
  assert.equal(paneMenuPlacementOf({ x: 400, y: 950, ...VIEW }).side, 'top')
  assert.equal(paneMenuPlacementOf({ x: 1432, y: 200, ...VIEW }).align, 'start')
  assert.equal(paneMenuPlacementOf({ x: 1433, y: 200, ...VIEW }).align, 'end')
})
