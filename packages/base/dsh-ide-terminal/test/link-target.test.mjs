// 终端链接**落点决策**的回归（host 半，`node --test`）。
//
// 「Ctrl/Cmd+点击优先在 DSH 右栏浏览器里打开、不可用才回退系统浏览器」这条规则
// 是本功能唯一的行为契约。真正的点击语义（普通点击不开、带修饰键才开）由
// `scripts/smoke-terminal-links.mjs` 在真浏览器 + 真 PTY 里验；这里只把「交给谁」
// 的每条分支钉死 —— 回退、面板抛错、非 http(s)。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createLinkOpener, linkDestination } from '../lib/link-target.js'

/**
 * 造一个记录调用的端口集合。
 *
 * @param {{ panelAvailable?: boolean | (() => boolean), panelThrows?: boolean }} [options] - 面板状态。
 * @returns {{ ports: object, calls: { panel: string[], external: string[] } }} 端口与调用记录。
 */
function makePorts(options = {}) {
  /** @type {{ panel: string[], external: string[] }} */
  const calls = { panel: [], external: [] }
  const available = options.panelAvailable ?? true
  const ports = {
    panelAvailable: () => (typeof available === 'function' ? available() : available),
    openInPanel: (url) => {
      if (options.panelThrows === true) throw new Error('panel unavailable')
      calls.panel.push(url)
    },
    openExternal: (url) => {
      calls.external.push(url)
    },
  }
  return { ports, calls }
}

test('面板可用：在右栏浏览器里打开，不碰系统浏览器', () => {
  const { ports, calls } = makePorts({ panelAvailable: true })
  createLinkOpener(ports)('https://example.com/path')
  assert.deepEqual(calls.panel, ['https://example.com/path'])
  assert.deepEqual(calls.external, [])
})

test('面板不可用（profile 关掉了 browser 页签）：回退系统浏览器', () => {
  const { ports, calls } = makePorts({ panelAvailable: false })
  createLinkOpener(ports)('http://127.0.0.1:5173/')
  assert.deepEqual(calls.panel, [])
  assert.deepEqual(calls.external, ['http://127.0.0.1:5173/'])
})

test('面板这次没打开成功：回退系统浏览器，点击不能变成没反应', () => {
  const { ports, calls } = makePorts({ panelAvailable: true, panelThrows: true })
  createLinkOpener(ports)('https://example.com/a')
  assert.deepEqual(calls.panel, [])
  assert.deepEqual(calls.external, ['https://example.com/a'])
})

test('探测面板可用性本身抛错：按不可用处理并回退', () => {
  const { ports, calls } = makePorts({
    panelAvailable: () => {
      throw new Error('service is being disposed')
    },
  })
  createLinkOpener(ports)('https://example.com/b')
  assert.deepEqual(calls.panel, [])
  assert.deepEqual(calls.external, ['https://example.com/b'])
})

test('非 http(s) 一律不打开（两个口都不调）', () => {
  const { ports, calls } = makePorts({ panelAvailable: true })
  const open = createLinkOpener(ports)
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com/x', 'not a url', '']) {
    open(url)
  }
  assert.deepEqual(calls.panel, [])
  assert.deepEqual(calls.external, [])
})

test('落点映射：面板可用 → panel，不可用 → external', () => {
  assert.equal(linkDestination(true), 'panel')
  assert.equal(linkDestination(false), 'external')
})

test('可用性每次点击现探：面板后来才注册/卸载也照常生效（不许缓存）', () => {
  let available = false
  const calls = { panel: [], external: [] }
  const open = createLinkOpener({
    panelAvailable: () => available,
    openInPanel: (url) => calls.panel.push(url),
    openExternal: (url) => calls.external.push(url),
  })

  // ① 面板还没注册（插件同批加载，顺序不保证）：回退。
  open('https://example.com/first')
  assert.deepEqual(calls, { panel: [], external: ['https://example.com/first'] })

  // ② 面板随后注册（用户在设置里打开 / profile 热重载）：下一次点击就进面板。
  available = true
  open('https://example.com/second')
  assert.deepEqual(calls, { panel: ['https://example.com/second'], external: ['https://example.com/first'] })

  // ③ 面板又被关掉：再下一次点击回到回退。
  available = false
  open('https://example.com/third')
  assert.deepEqual(calls, {
    panel: ['https://example.com/second'],
    external: ['https://example.com/first', 'https://example.com/third'],
  })
})
