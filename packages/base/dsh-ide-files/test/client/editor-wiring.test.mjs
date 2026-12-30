// 编辑器扩展的**装配冒烟**（票 02 迁移后）：一个键位分派器 + Java 鼠标手势。
//
// 这类错误的失败方式很隐蔽：扩展数组里放错一个 effect / keymap 对象，tsc 可能
// 过得去，浏览器里却在打开 Java 文件那一刻抛（整个编辑器白屏）。这里不建视图，
// 只让 CodeMirror 走一遍扩展的规范化，能挡住"形状不对"这一类。
//
// 迁移前这里分别装 moveExtensions / symbolNavExtensions / javaLocateExtensions；
// 票 02 起键盘归 `editorKeymapExtension()` 一个动态分派器，`symbolNavExtensions`
// 只剩鼠标手势（键盘在命令表里）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { java } from '@codemirror/lang-java'
import { javascript } from '@codemirror/lang-javascript'
import { EditorState } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { completionStatus } from '@codemirror/autocomplete'

const { moveGestureExtensions } = await import('../../.scratch/client/client/editor/move-gesture.js')
const { symbolNavExtensions } = await import('../../.scratch/client/client/editor/symbol-nav.js')
const { completionExtension } = await import('../../.scratch/client/client/editor/completion-extension.js')
const { createKeymapRegistry, editorKeymapExtension } = await import('../../.scratch/client/client/keymap/index.js')

/** 一个 Linux 语义的注册表（测试里不写用户 patch）。 */
function registry() {
  return createKeymapRegistry({ platform: 'linux' })
}

test('★ 分派器 / 手势 / 符号点击扩展都能塞进 Java EditorState', () => {
  const extensions = [
    java(),
    editorKeymapExtension(registry()),
    ...moveGestureExtensions(),
    ...symbolNavExtensions({ sessionId: 's1', path: 'src/A.java' }),
  ]
  const state = EditorState.create({ doc: 'class A {\n  void a() {}\n}\n', extensions })
  assert.equal(state.doc.lines, 4)
  // 只有一个动态分派器，且是第一个绑定。
  const bindings = state.facet(keymap).flat()
  assert.equal(bindings.filter((binding) => typeof binding.any === 'function').length, 1)
  assert.equal(typeof bindings[0].any, 'function')
})

test('★ 空文档上装这些扩展也安静（命令找不到目标时处理器返回 false，不抛）', () => {
  const state = EditorState.create({
    doc: '',
    extensions: [
      editorKeymapExtension(registry()),
      ...moveGestureExtensions(),
      ...symbolNavExtensions({ sessionId: 's1', path: 'src/A.java' }),
    ],
  })
  assert.equal(state.doc.length, 0)
})

test('★ 补全扩展（票 03）+ JS 语法 + 现有分派器能塞进 EditorState 且初始无弹窗', () => {
  /*
   * 装配冒烟：补全扩展里同时有 autocompletion（含内置弹窗/键盘）、我们补的
   * Ctrl-Space/Tab 绑定、销毁取消插件与令牌主题。任何一个形状不对，浏览器里
   * 打开 JS/TS 文件就会白屏；这里不建视图，只让 CodeMirror 走一遍扩展规范化。
   * 真实弹窗外观 / 键盘 / 插入归 0.8 票 08 GUI 人工验收。
   */
  const state = EditorState.create({
    doc: 'const value = ',
    extensions: [
      javascript({ typescript: true }),
      editorKeymapExtension(registry()),
      completionExtension({ sessionId: 's1', path: 'src/a.ts' }),
    ],
  })
  assert.equal(state.doc.length, 14)
  assert.equal(completionStatus(state), null, '没有视图 / 没有触发 = 初始不弹窗')
  // 分派器仍然是唯一一个 `any` 绑定（补全的键位都是具名绑定，不抢分派器）。
  const bindings = state.facet(keymap).flat()
  assert.equal(bindings.filter((binding) => typeof binding.any === 'function').length, 1)
  assert.equal(bindings.some((binding) => binding.key === 'Ctrl-Space'), true)
})

test('★ 手势扩展带一个插入线 StateField（视觉依赖它）', () => {
  const gesture = moveGestureExtensions()
  assert.equal(gesture.length, 2)
})
