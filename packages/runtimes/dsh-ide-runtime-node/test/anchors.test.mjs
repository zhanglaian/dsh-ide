/**
 * Node 运行锚点：`.js/.mjs/.cjs` 的“运行这个文件”在第 1 行；`.ts` 归 TS 插件。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { nodeRunAnchors } = await import('../lib/anchors.js')
const { materializeNodeAnchor } = await import('../lib/run.js')

test('nodeRunAnchors：.js/.mjs/.cjs 各一条 line=1 的 node 锚点', () => {
  for (const file of ['src/app.js', 'src/app.mjs', 'src/app.cjs']) {
    assert.deepEqual(nodeRunAnchors(file, ''), [
      { kind: 'node', line: 1, label: `Run ${file.split('/').pop()}`, primary: true },
    ])
  }
  for (const file of ['src/main.ts', 'src/app.jsx', 'src/main.py', 'SRC/APP.JS']) {
    assert.deepEqual(nodeRunAnchors(file, ''), [], file)
  }
})

test('materializeNodeAnchor：保存 anchor.line 与扫描同源', async () => {
  const result = await materializeNodeAnchor({
    root: '/w',
    file: 'src/app.js',
    want: 'node',
    text: '',
    platform: 'darwin',
    now: 0,
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.anchor?.line, 1)
})
