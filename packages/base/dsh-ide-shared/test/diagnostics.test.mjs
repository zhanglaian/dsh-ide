/** 领域诊断 DTO/归一的回归（W7 后从 v1 language.ts 迁出）。 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { normalizeDiagnosticPath, normalizeEditorDiagnostic } = await import('../lib/diagnostics.js')

test('normalizeDiagnosticPath：反斜杠统一为 / 并去掉 ./ 前缀', () => {
  assert.equal(normalizeDiagnosticPath('src\\a\\b.ts'), 'src/a/b.ts')
  assert.equal(normalizeDiagnosticPath('./src/a.ts'), 'src/a.ts')
  assert.equal(normalizeDiagnosticPath('src//a.ts'), 'src//a.ts')
})

test('normalizeEditorDiagnostic：保留合法起止范围/来源，非法条目丢弃', () => {
  const ok = normalizeEditorDiagnostic({ path: './src\\A.java', line: 2, character: 4, endLine: 2, endCharacter: 8, severity: 'error', message: 'bad', source: 'javac' })
  assert.deepEqual(ok, { path: 'src/A.java', line: 2, character: 4, endLine: 2, endCharacter: 8, severity: 'error', message: 'bad', source: 'javac' })
  assert.equal(normalizeEditorDiagnostic({ path: 'a', line: -1, character: 0, severity: 'error', message: 'x' }), undefined)
  assert.equal(normalizeEditorDiagnostic({ path: 'a', line: 0, character: 0, severity: 'fatal', message: 'x' }), undefined)
  assert.equal(normalizeEditorDiagnostic({ path: 'a', line: 0, character: 0, severity: 'warning', message: 'x', endLine: -2, endCharacter: 1 })?.endLine, undefined)
})
