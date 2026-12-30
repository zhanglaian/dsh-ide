// 票 18：Markdown 链接的行号与外部编辑器模板（纯函数回归）。
//
// 用户症状：
// - `[Foo.java#L24](../src/Foo.java#L24)` 点开只到文件头（`#L24` 被 `resolveDocPath` 剥掉就丢了）；
// - 外部编辑器菜单打开 IDEA/Cursor/Zed 永远落在第 1 行（模板有 `${line}`，但调用方没传）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const { lineFromLinkValue, resolveDocPath } = await import('../../.scratch/client/client/view/paths.js')
const { editorTargets } = await import('../../.scratch/client/client/view/open-with.js')

test('★ #L24 / #L24-L30 解析成行号；没有时不猜', () => {
  assert.equal(lineFromLinkValue('../src/Foo.java#L24'), 24)
  assert.equal(lineFromLinkValue('../src/Foo.java#L24-L30'), 24)
  assert.equal(lineFromLinkValue('../src/Foo.java'), undefined, '没有行号就不定位（不猜 1）')
  assert.equal(lineFromLinkValue('../src/Foo.java#readme'), undefined)
})

test('显式 options.line 优先于 fragment', () => {
  assert.equal(lineFromLinkValue('../src/Foo.java#L24', 7), 7)
  // 显式值非法时退回 fragment（平台偶尔给 0）
  assert.equal(lineFromLinkValue('../src/Foo.java#L24', 0), 24)
})

test('#L24 不影响路径解析（锚点先剥掉）', () => {
  assert.equal(resolveDocPath('docs', '../src/Foo.java#L24'), 'src/Foo.java')
  assert.equal(resolveDocPath('', 'src/Foo.java#L24-L30'), 'src/Foo.java')
})

test('★ 外部编辑器模板带行号（IDEA / Cursor / Zed）', () => {
  const targets = editorTargets('/work/shop/src/Foo.java', 42)
  const byId = new Map(targets.map((target) => [target.id, target.url]))
  assert.equal(byId.get('idea'), 'idea://open?file=%2Fwork%2Fshop%2Fsrc%2FFoo.java&line=42')
  assert.equal(byId.get('cursor'), 'cursor://file/work/shop/src/Foo.java:42')
  assert.equal(byId.get('zed'), 'zed://file/work/shop/src/Foo.java:42')
  const noLine = new Map(editorTargets('/work/shop/src/Foo.java').map((target) => [target.id, target.url]))
  assert.equal(noLine.get('idea'), 'idea://open?file=%2Fwork%2Fshop%2Fsrc%2FFoo.java')
  assert.equal(noLine.get('cursor'), 'cursor://file/work/shop/src/Foo.java')
})
