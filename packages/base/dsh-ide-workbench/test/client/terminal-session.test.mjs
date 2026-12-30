// TerminalSession 的尺寸防抖回归。
//
// 拖分隔条时容器每帧都在变 → ResizeObserver 每帧都会响。原先每次回调都直接
// fit()：xterm.resize 会把整屏 DOM 的样式重算一遍（真机 trace 里约占拖动时
// RecalcStyle 的 3/4）。现在 80ms 内的连续回调合并成一次 trailing fit。
//
// 这里钉两条：① 连续回调只排一次 trailing fit ② hide() 取消排着的 fit，
// show() 立刻补一次（否则隐藏期间那次 trailing 会把隐藏的终端当成可见的去量）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom, fakeElement } from './dom.mjs'

installDom()

/** 假的 ResizeObserver：只把回调记下来，由测试手动触发。 */
const observers = []
globalThis.ResizeObserver = class {
  constructor(callback) {
    this.callback = callback
    this.disconnected = false
    observers.push(this)
  }
  observe(element) {
    this.element = element
  }
  unobserve() {}
  disconnect() {
    this.disconnected = true
  }
}

let fitCalls = 0
let resizeCalls = 0

globalThis.__devtoolsWorkbenchChunk__ = {
  terminal: () => ({
    write() {},
    fit() {
      fitCalls += 1
      return { cols: 80, rows: 24 }
    },
    resize() {
      resizeCalls += 1
    },
    reset() {},
    setReadOnly() {},
    dispose() {},
    applyTheme() {},
  }),
}

/** 一个够 TerminalSession 用的终端视图桩。 */
function fakeView() {
  const snapshot = {
    phase: 'connected',
    writable: true,
    render: undefined,
    environment: { maxCols: 200, maxRows: 100, scrollback: 1000 },
  }
  return {
    id: 'terminal:1',
    state: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    },
    mount: () => () => {},
    refresh: async () => {},
    connect() {},
    acknowledge() {},
    write() {},
    resize() {
      resizeCalls += 1
    },
    close: async () => {},
  }
}

const { TerminalSession } = await import('../../.scratch/client/client/terminal/session.js')

test('★ 拖尺寸时 ResizeObserver 连续回调不逐帧 fit，停手后才补一次 trailing fit', async () => {
  fitCalls = 0
  resizeCalls = 0
  const host = fakeElement()
  const session = await TerminalSession.start(host, fakeView(), { readOnly: false, fontSize: 13 })
  assert.equal(fitCalls, 1, '构造时先 fit 一次拿初始行列')

  const observer = observers.at(-1)
  // 一帧一个回调地连续来 10 次（模拟拖分隔条）。
  for (let i = 0; i < 10; i += 1) observer.callback([])
  assert.equal(fitCalls, 1, '拖动过程中一次都不能 fit（每帧 fit 会让 xterm 重排整屏）')

  await new Promise((resolve) => setTimeout(resolve, 170))
  assert.equal(fitCalls, 2, 'trailing fit 必须落下去（松手后终端要补到最终尺寸）')
  assert.ok(resizeCalls >= 1, '最终要把行列告诉宿主')

  // 防抖：还在连续变化时，后一次回调必须把定时器往后推。
  observer.callback([])
  await new Promise((resolve) => setTimeout(resolve, 60))
  observer.callback([])
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(fitCalls, 2, '回调还在继续 → 定时器被重置，不能提前 fit')
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(fitCalls, 3, '安静满 FIT_SETTLE_MS 之后要补一次 fit')

  session.destroy()
})

test('★ hide() 取消排着的 trailing fit；show() 立刻 fit', async () => {
  fitCalls = 0
  const host = fakeElement()
  const session = await TerminalSession.start(host, fakeView(), { readOnly: false, fontSize: 13 })
  assert.equal(fitCalls, 1)
  const observer = observers.at(-1)

  observer.callback([])
  session.hide()
  await new Promise((resolve) => setTimeout(resolve, 170))
  assert.equal(fitCalls, 1, '隐藏后不能再 fit（隐藏的容器会量出 0 尺寸）')

  session.show(host)
  assert.equal(fitCalls, 2, 'show() 要立刻 fit 一次')
  session.destroy()
})
