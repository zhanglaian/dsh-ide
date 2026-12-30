// 「单击不替换预览、反而多一个页签」的回归 —— 只在 CRLF 文件上出（Windows 检出）。
//
// 用户实拍的现象：单击一个文件 → 预览页签出现，但**下一刻它就被固定了**；再单击
// 另一个文件不会替换它，而是**又开一个**；同时刚打开的文件显示"未保存"。
//
// 根因链（每一环都在这条测试里钉住）：
//   1. 宿主的 `read` 把 `\r` 留在行尾（`cutPage` 只按 `\n` 切行）；
//   2. CodeMirror 的文档模型只有 LF：`doc.toString()` 把 `\r` 吃掉；
//   3. 所以 `CodeEditor` 的"外部文本变更"同步按**裸字符串**比较时永远不相等 →
//      挂载即全量 dispatch；
//   4. 这次 dispatch 在 CodeMirror 眼里就是 `docChanged`（它只看 changes 是否为空）
//      → 被当成用户改动 → `onFirstChange` → `pinPreview` → 预览槽被清空；
//   5. 同时 `onChange(LF)` 让 `dirty = LF !== saved(CRLF)` → 假的"未保存"。
//
// 修法：载入侧归一（`document.ts` 用 `normalizeEol`）+ 编辑器比较时忽略行尾
// （`sameTextIgnoringEol`）+ 程序性 dispatch 不算用户改动。
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { normalizeEol, sameTextIgnoringEol } from '../../.scratch/client/contract.js'

/** 一段 CRLF 的 Java 源码（用户截图里那种文件）。 */
const CRLF = ['package org.dromara.machinery.controller;', '', 'public class A {', '  int x = 1;', '}', ''].join('\r\n')

/** 编辑器里存的那份文本（CodeMirror 的文档模型）。 */
const editorText = (value) => EditorState.create({ doc: value }).doc.toString()

test('★ CodeMirror 会吃掉 \\r —— 裸字符串比较必然误判', () => {
  const document = editorText(CRLF)
  assert.notEqual(document, CRLF, 'doc.toString() 一律 LF')
  assert.equal(document.length, CRLF.length - 5, '每条行尾吃掉一个 \\r')
  // 旧判断（`doc !== props.value`）→ true → 全文 dispatch → 被当成用户改动。
  assert.equal(document !== CRLF, true, '旧的比较方式必然命中')
})

test('★ 忽略行尾之后，CRLF 文件挂载**不需要**任何同步（这就是误固定的根源）', () => {
  const document = editorText(CRLF)
  assert.equal(sameTextIgnoringEol(document, CRLF), true)
  assert.equal(sameTextIgnoringEol(CRLF, document), true)
})

test('载入归一之后，文档状态和编辑器是同一份文本（dirty 不会被假触发）', () => {
  const state = normalizeEol(CRLF)
  assert.equal(editorText(state), state, 'value === doc，同步 effect 直接返回')
})

test('真的改了内容仍然要同步（别把修复做成"改了也不刷新"）', () => {
  const document = editorText(CRLF)
  const edited = CRLF.replace('int x = 1;', 'int x = 2;')
  assert.equal(sameTextIgnoringEol(document, edited), false)
  assert.equal(sameTextIgnoringEol(normalizeEol(document), normalizeEol(edited)), false)
})

test('只差行尾风格不算内容变化（Mac 编辑、Windows 打开）', () => {
  assert.equal(sameTextIgnoringEol('a\r\nb\r\n', 'a\nb\n'), true)
  assert.equal(sameTextIgnoringEol('a\nb\n', 'a\nb\n\n'), false)
})
