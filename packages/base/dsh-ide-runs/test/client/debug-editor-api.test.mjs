/**
 * W7：v1 editorLanguages 能力表删除后，编辑器断点闸门不再用本地语言表拦截；
 * 未知/未加载一律放行，由宿主按 v2 debug-adapter 解析并给可读错误。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { debugEditorApi } = await import('../../.scratch/client/client/debug-editor-api.js')

test('debuggable：同步放行（不依赖已删除的 editorLanguages 快照）', () => {
  assert.equal(debugEditorApi.debuggable('s1', 'src/main/java/com/shop/A.java'), true)
  assert.equal(debugEditorApi.debuggable('s1', 'app/main.py'), true)
  assert.equal(debugEditorApi.debuggable('s1', 'unknown.xyz'), true)
})
