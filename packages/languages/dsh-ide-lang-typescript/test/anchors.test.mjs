/**
 * TypeScript 运行锚点：`.ts` 系源文件第 1 行；声明文件（`.d.ts` 等）不是可运行入口。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { isTypeScriptRunFile, isTypeScriptSourceFile, typescriptRunAnchors } = await import('../lib/anchors.js')
const { createTypeScriptRunAnchor, materializeTypeScriptAnchor } = await import('../lib/run.js')

test('typescriptRunAnchors：.ts/.tsx/.mts/.cts 各一条 line=1 的 typescript 锚点', () => {
  for (const file of ['src/main.ts', 'src/view.tsx', 'src/index.mts', 'src/index.cts', 'MAIN.TS']) {
    assert.deepEqual(
      typescriptRunAnchors(file, '').map((anchor) => [anchor.kind, anchor.line]),
      [['typescript', 1]],
      file,
    )
  }
  for (const file of ['src/index.js', 'src/main.py', 'src/A.java', 'src/README.md']) {
    assert.deepEqual(typescriptRunAnchors(file, ''), [], file)
  }
})

test('声明文件仍是 TypeScript 文件语言，但不能作为运行入口', () => {
  for (const file of ['src/types.d.ts', 'src/types.d.mts', 'src/types.d.cts']) {
    assert.equal(isTypeScriptSourceFile(file), true, `${file} 仍应是 TS 语言文件`)
    assert.equal(isTypeScriptRunFile(file), false, `${file} 不是可运行入口`)
    assert.deepEqual(typescriptRunAnchors(file, 'export interface A {}'), [], `${file} 不出 ▶`)
  }
})

test('宿主侧同样拒绝声明文件：provider.matches=false，materialize=可读失败', async () => {
  const provider = createTypeScriptRunAnchor({})
  assert.equal(provider.matches('src/types.d.ts'), false)
  assert.equal(provider.matches('src/main.ts'), true)
  const result = await materializeTypeScriptAnchor(
    { root: '/w', file: 'src/types.d.ts', want: 'typescript', text: '', platform: 'darwin', now: 0 },
    {},
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /does not name a TypeScript source file/u)
})
