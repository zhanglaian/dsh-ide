// 工作台几何配置的回归（DSH 0.3 真机缺陷）。
//
// 现场症状：底部控制台打开后高度变成 `NaNpx`，面板 `height` 退化为 auto，
// 一屏 Maven 日志把面板撑到视口之外，页签条和关闭按钮都看不见。
//
// 根因有两层：
//   1. 浏览器半收到的是 SyncedConfig 代理，每个字段是 `{ get() }` 引用，
//      直接当数字用就会得到 NaN；
//   2. Host 的字段名是 `defaultHeight`，浏览器半读的却是 `height`，而且
//      Host schema 没声明 volatile，值根本不会同步。
//
// 这里从 Host schema 到客户端读取、再到 CSS 变量写入口，各钉一条。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

const dom = installDom()

const clientConfig = await import('../../.scratch/client/client/config.js')
const geometry = await import('../../.scratch/client/client/layout/geometry.js')
const hostConfig = await import('../../lib/config.js')

/** 造一个 DSH 配置引用。 */
const ref = (value) => ({ get: () => value })

/**
 * 造一个和 DSH 0.3 `SyncedConfig` 行为一致的代理：任意字段都返回引用，
 * 缺省字段的 `get()` 返回 undefined。
 */
function syncedConfig(values) {
  return new Proxy({}, {
    get: (_target, property) => typeof property === 'string' ? ref(values[property]) : undefined,
  })
}

test('★ Host 三个几何字段默认值变成配置引用（声明了 volatile 才会同步）', () => {
  const config = hostConfig.Config({})
  for (const key of ['defaultHeight', 'minHeight', 'conversationMinHeight']) {
    assert.equal(typeof config[key]?.get, 'function', `${key} 没有变成配置引用 —— 浏览器半收不到值`)
  }
  assert.equal(config.defaultHeight.get(), 260)
  assert.equal(config.minHeight.get(), 120)
  assert.equal(config.conversationMinHeight.get(), 280)
})

test('★ 按 DSH 0.3 的 SyncedConfig 代理读取，拿到有限数字', () => {
  const config = syncedConfig({ defaultHeight: 320, minHeight: 140, conversationMinHeight: 300 })
  assert.deepEqual(clientConfig.readWorkbenchDefaults(config), {
    height: 320,
    minHeight: 140,
    conversationMinHeight: 300,
  })
})

test('★ 缺字段 / 非法引用一律回退到有限默认值，绝不把 NaN 传下去', () => {
  const cases = [
    undefined,
    {},
    syncedConfig({}),
    syncedConfig({ defaultHeight: Number.NaN, minHeight: '140', conversationMinHeight: Infinity }),
    { defaultHeight: ref(undefined), minHeight: ref(Number.NaN), conversationMinHeight: null },
  ]
  for (const config of cases) {
    const result = clientConfig.readWorkbenchDefaults(config)
    assert.ok(Number.isFinite(result.height), `height 不是有限数字：${String(result.height)}`)
    assert.ok(Number.isFinite(result.minHeight), `minHeight 不是有限数字：${String(result.minHeight)}`)
    assert.ok(Number.isFinite(result.conversationMinHeight), `conversationMinHeight 不是有限数字：${String(result.conversationMinHeight)}`)
  }
})

test('★ 旧裸数字 / height 别名仍可读（回滚到旧 Host 时不至于归零）', () => {
  assert.deepEqual(
    clientConfig.readWorkbenchDefaults({ height: 300, minHeight: 130, conversationMinHeight: 290 }),
    { height: 300, minHeight: 130, conversationMinHeight: 290 },
  )
})

test('★ 高度直接写面板与中心列的内联样式（不写根 CSS 变量）；NaN / Infinity 清空回退', () => {
  const panel = globalThis.document.createElement('div')
  const center = globalThis.document.createElement('div')
  assert.equal(geometry.setWorkbenchHeight(333, panel, center), true)
  assert.equal(panel.style.height, '333px')
  assert.equal(center.style.marginBottom, '333px')
  assert.equal(
    dom.documentElement.style.getPropertyValue('--devtools-workbench-height'),
    '',
    '绝不能写 <html> 的 CSS 变量 —— 改根上的自定义属性会重算整棵树的样式（拖动卡顿的根因）',
  )

  assert.equal(geometry.setWorkbenchHeight(Number.NaN, panel, center), false)
  assert.equal(panel.style.height, '', 'NaN 必须清掉高度，不能留下 NaNpx')
  assert.equal(center.style.marginBottom, '', '中心列也不能留 NaNpx')

  geometry.setWorkbenchHeight(300, panel, center)
  assert.equal(geometry.setWorkbenchHeight(Number.POSITIVE_INFINITY, panel, center), false)
  assert.equal(panel.style.height, '', 'Infinity 同样不能写进样式')
  assert.equal(center.style.marginBottom, '')

  geometry.setWorkbenchHeight(200, panel, center)
  geometry.clearWorkbenchHeight(panel, center)
  assert.equal(panel.style.height, '')
  assert.equal(center.style.marginBottom, '')
})
