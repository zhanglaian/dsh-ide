// 落盘侧的行尾还原。
//
// 和客户端载入侧的 `normalizeEol` 是同一枚硬币的两面：**读进来归一成 LF、写出去
// 按磁盘原来的风格还原**。中间所有状态只有一种行尾，于是"载入算不算一次改动"
// 这件事才有一个确定的答案（用户在 Windows 上实拍的"单击不替换预览、反而多一个
// 页签"，根因就是这两头没对齐）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { applyEol } from '../lib/guard.js'
import { normalizeEol } from '../lib/contract.js'

test('applyEol：CRLF 文件写回 CRLF', () => {
  assert.equal(applyEol('a\nb\n', 'crlf'), 'a\r\nb\r\n')
  assert.equal(applyEol('a\r\nb\r\n', 'crlf'), 'a\r\nb\r\n', '已经带 CRLF 的不能再套一层')
})

test('★ applyEol 不会写出 \\r\\r\\n（历史上踩过的坑）', () => {
  const payload = applyEol('a\r\nb\r\n', 'crlf')
  assert.equal(payload, 'a\r\nb\r\n')
  assert.ok(!payload.includes('\r\r'), '重复的 \\r 会让文件多出空行')
})

test('applyEol：LF 文件写回 LF', () => {
  assert.equal(applyEol('a\nb\n', 'lf'), 'a\nb\n')
  assert.equal(applyEol('a\r\nb\r\n', 'lf'), 'a\nb\n')
})

test('applyEol：老式 CR 行尾和 CodeMirror 的模型一致（按 LF 处理）', () => {
  assert.equal(applyEol('a\rb\r', 'lf'), 'a\nb\n')
  assert.equal(applyEol('a\rb\r', 'crlf'), 'a\r\nb\r\n')
})

test('往返：LF → CRLF → 归一 → LF 不漂移', () => {
  const lf = 'package a;\n\nclass A {\n}\n'
  assert.equal(normalizeEol(applyEol(lf, 'crlf')), lf)
  assert.equal(normalizeEol(applyEol(lf, 'lf')), lf)
})
