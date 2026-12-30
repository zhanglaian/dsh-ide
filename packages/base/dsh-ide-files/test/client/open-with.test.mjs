// 「在编辑器里打开」的纯函数回归。
//
// 这块逻辑全部是**字符串拼接**，所以最容易出的错也都是字符串层面的：
// 路径里的 `&` / `#` / 空格把 query 拼坏、Windows 反斜杠、行号没定位。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const { editorTargets, normalizePath } = await import('../../.scratch/client/client/view/open-with.js')

test('★ 路径里的 `&` / `#` / 空格不会改变 query 结构', () => {
  const [idea] = editorTargets('/tmp/a&b/c#d e.ts', 12).filter((target) => target.id === 'idea')
  assert.ok(idea !== undefined)
  // 整条路径必须落在 file= 的**一个**参数里。
  const query = new URLSearchParams(idea.url.slice(idea.url.indexOf('?') + 1))
  assert.equal(query.get('file'), '/tmp/a&b/c#d e.ts', '未编码的 & / # 会把路径截断')
  assert.equal(query.get('line'), '12')
})

test('vscode / cursor / zed 用 `:行号` 后缀，不定位时不带后缀', () => {
  const withLine = editorTargets('/tmp/a.ts', 42)
  assert.equal(withLine.find((t) => t.id === 'vscode')?.url, 'vscode://file/tmp/a.ts:42')
  assert.equal(withLine.find((t) => t.id === 'zed')?.url, 'zed://file/tmp/a.ts:42')
  const without = editorTargets('/tmp/a.ts')
  assert.equal(without.find((t) => t.id === 'vscode')?.url, 'vscode://file/tmp/a.ts')
})

test('Windows 反斜杠换成正斜杠', () => {
  assert.equal(normalizePath('C:\\Users\\a\\b.ts'), 'C:/Users/a/b.ts')
  const [vscode] = editorTargets('C:\\Users\\a\\b.ts', 3).filter((target) => target.id === 'vscode')
  assert.equal(vscode?.url, 'vscode://fileC:/Users/a/b.ts:3')
})

test('非法行号被丢掉（0 / 负数 / 小数 / 非数）', () => {
  for (const line of [0, -1, 1.5, Number.NaN]) {
    const [vscode] = editorTargets('/tmp/a.ts', line).filter((target) => target.id === 'vscode')
    assert.equal(vscode?.url, 'vscode://file/tmp/a.ts', `${String(line)} 不该被当成行号`)
  }
})

test('空路径没有打开方式（不生成一条会打开"根目录"的 URI）', () => {
  assert.deepEqual(editorTargets(''), [])
})

test('每个目标的 id / label / url 都不为空，且 id 唯一', () => {
  const targets = editorTargets('/tmp/a.ts')
  assert.ok(targets.length >= 5)
  const ids = new Set()
  for (const target of targets) {
    assert.ok(target.id !== '' && target.label !== '' && target.url !== '')
    assert.ok(!ids.has(target.id), `id 重复：${target.id}`)
    ids.add(target.id)
  }
})
