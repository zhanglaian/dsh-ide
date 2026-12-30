// 拖动条状态机的回归。
//
// 这块逻辑的价值全在**边界**上：拖动中途取消、一帧内来很多个 move、拖到超出上下限。
// 它的失败方式还特别像"插件坏了"——分隔条跑飞、松手后弹回去一点、面板被拖到负高度。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom, fakeElement } from './dom.mjs'

installDom()
const { attachResizer, clamp } = await import('../../.scratch/client/client/layout/resizer.js')

/**
 * 装一条拖动条。
 *
 * @returns `{ handle, heights, ends, detach }`。
 */
function harness(start = 300) {
  const handle = fakeElement()
  const heights = [start]
  let ends = 0
  let current = start
  const detach = attachResizer({
    handle,
    currentHeight: () => current,
    minHeight: () => 120,
    maxHeight: () => 600,
    apply: (height) => {
      current = height
      heights.push(height)
    },
    end: () => {
      ends += 1
    },
  })
  return { handle, heights, ends: () => ends, detach }
}

test('clamp 夹在区间里（上限小于下限时退化成下限）', () => {
  assert.equal(clamp(50, 120, 600), 120)
  assert.equal(clamp(900, 120, 600), 600)
  assert.equal(clamp(300, 120, 600), 300)
  assert.equal(clamp(300, 400, 200), 400, '上限小于下限时不能返回一个非法值')
})

test('★ 向上拖 = 变高，而且用的是**增量**（累计写法会跑飞）', async () => {
  const { handle, heights } = harness(300)
  handle.emit('pointerdown', { button: 0, pointerId: 1, clientY: 500, preventDefault() {} })
  // 连续三次 move，每次往上 10px。累计写法会在第二次把已经应用过的位移又加一遍。
  handle.emit('pointermove', { pointerId: 1, clientY: 490 })
  handle.emit('pointermove', { pointerId: 1, clientY: 480 })
  handle.emit('pointermove', { pointerId: 1, clientY: 470 })
  handle.emit('pointerup', { pointerId: 1 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(heights.at(-1), 330, '一共往上 30px → 300 + 30；累计写法会得到 300+10+20+30')
})

test('★ pointerup 会把队列里那一帧立刻落下去（否则松手会弹回去）', () => {
  const { handle, heights } = harness(300)
  handle.emit('pointerdown', { button: 0, pointerId: 1, clientY: 500, preventDefault() {} })
  handle.emit('pointermove', { pointerId: 1, clientY: 450 })
  // 不等 rAF，直接松手。
  handle.emit('pointerup', { pointerId: 1 })
  assert.equal(heights.at(-1), 350, 'pointerup 必须 flushNow —— 否则最后一帧被 rAF 丢掉')
})

test('拖过头会被上限夹住（会话列保命线）', () => {
  const { handle, heights } = harness(300)
  handle.emit('pointerdown', { button: 0, pointerId: 1, clientY: 900, preventDefault() {} })
  handle.emit('pointermove', { pointerId: 1, clientY: 100 })
  handle.emit('pointerup', { pointerId: 1 })
  assert.equal(heights.at(-1), 600, '再往上也只能到 maxHeight')
})

test('往下拖到负数会被下限夹住', () => {
  const { handle, heights } = harness(200)
  handle.emit('pointerdown', { button: 0, pointerId: 1, clientY: 100, preventDefault() {} })
  handle.emit('pointermove', { pointerId: 1, clientY: 900 })
  handle.emit('pointerup', { pointerId: 1 })
  assert.equal(heights.at(-1), 120, '面板不能变成负高度')
})

test('★ pointercancel / lostpointercapture 也要收尾（否则指针走了还会改一次高度）', () => {
  const { handle, heights } = harness(300)
  handle.emit('pointerdown', { button: 0, pointerId: 1, clientY: 500, preventDefault() {} })
  handle.emit('pointermove', { pointerId: 1, clientY: 460 })
  handle.emit('pointercancel', { pointerId: 1 })
  const settled = heights.length
  handle.emit('pointermove', { pointerId: 1, clientY: 400 })
  assert.equal(heights.length, settled, '取消之后 move 不该再改高度')
})

test('别的指针 id 被忽略（多点触控不会打架）', () => {
  const { handle, heights } = harness(300)
  handle.emit('pointerdown', { button: 0, pointerId: 1, clientY: 500, preventDefault() {} })
  handle.emit('pointermove', { pointerId: 2, clientY: 100 })
  handle.emit('pointerup', { pointerId: 2 })
  assert.equal(heights.length, 1, '非本会话的指针不该产生任何应用')
})

test('右键不开始拖动', () => {
  const { handle, heights } = harness(300)
  handle.emit('pointerdown', { button: 2, pointerId: 1, clientY: 500, preventDefault() {} })
  handle.emit('pointermove', { pointerId: 1, clientY: 400 })
  assert.equal(heights.length, 1)
})

test('解绑会把所有监听器摘干净（卸载不留钩子）', () => {
  const { handle, detach } = harness(300)
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'dblclick']) {
    assert.equal(handle.count(type), 1, `${type} 应该挂了一个`)
  }
  detach()
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'dblclick']) {
    assert.equal(handle.count(type), 0, `${type} 应该被摘掉`)
  }
})
