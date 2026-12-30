/**
 * 缩进单位推断（editor-idea-gutter 票 03）。
 *
 * 真机症状：4 空格缩进的 Java 文件里按回车，新行只前进 2 格 —— CodeMirror 的
 * `indentUnit` facet 默认就是 2 空格。用户每次都要手动补空格。
 *
 * 这里测两件事：
 *
 * 1. `indentUnitOf` 的判据（tab / 2 / 4 / 无证据 / 空文件 / 过宽的缩进）；
 * 2. **真的按一下回车**（`insertNewlineAndIndent`）时新行的缩进宽度 —— 只测纯函数
 *    会把"算对了但没接上"漏掉。编辑器命令不需要 DOM，给一份 `{state, dispatch}`
 *    就能跑。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { ensureSyntaxTree, indentUnit } from '@codemirror/language'
import { java } from '@codemirror/lang-java'
import { javascript } from '@codemirror/lang-javascript'
import { insertNewlineAndIndent } from '@codemirror/commands'

const { indentUnitOf } = await import('../../.scratch/client/client/editor/indent.js')

test('★ 4 空格缩进的 Java：单位是 4 个空格', () => {
  const doc = 'class A {\n    void f() {\n        int x = 1;\n    }\n}\n'
  assert.equal(indentUnitOf(doc), '    ')
})

test('★ 2 空格缩进的 TS：单位是 2 个空格（不被默认 4 覆盖）', () => {
  const doc = 'export function f() {\n  if (x) {\n    return 1\n  }\n}\n'
  assert.equal(indentUnitOf(doc), '  ')
})

test('★ 制表符缩进：单位是 tab（空格宽度的推断完全不参与）', () => {
  assert.equal(indentUnitOf('void f() {\n\tint x = 1;\n}\n'), '\t')
  // 混用（先见到 4 空格、再接 tab）也按 tab —— 制表符文件不混用空格。
  assert.equal(indentUnitOf('a\n    b\n\tc\n'), '\t')
})

test('★ 8 空格续行不会把单位顶成 8：取最小正缩进', () => {
  // 一条折行参数（8 空格续行）夹在一层 4 空格缩进里：单位仍是 4。
  assert.equal(indentUnitOf('foo(a,\n        b,\n    c)\n'), '    ')
  assert.equal(indentUnitOf('class A {\n    int x = 1;\n            int y = 2;\n}\n'), '    ')
})

test('★ 没有缩进证据 / 空文件：默认 4 空格（IDEA 的 Java 默认）', () => {
  assert.equal(indentUnitOf(''), '    ')
  assert.equal(indentUnitOf('class A {}\n'), '    ')
  // 全是空行 / 空白行的文件也没有证据。
  assert.equal(indentUnitOf('\n\n   \n \n'), '    ')
})

test('★ 过宽的对齐缩进（> 8）不当单位用，退回默认 4', () => {
  assert.equal(indentUnitOf('text\n            aligned\n'), '    ')
})

/**
 * 模拟一次回车：先确保语法树解析完成，再执行 `insertNewlineAndIndent`。
 *
 * 无头测试没有 EditorView 的后台 parseWorker；`LanguageState.init` 只给初始解析
 * 20ms 预算，机器一忙（并行跑全仓测试时）树可能还没覆盖到文末，`getIndentation`
 * 就会退回当前空行的 0 缩进 → 偶发只插入 '\n'。显式 ensure + 一个空事务把
 * 完整树装回 Language.state，再按键，测的就是缩进判定本身而不是 CPU 速度。
 * @param state - 初始编辑器状态。
 * @returns 回车后的新状态。
 */
function pressEnter(state) {
  ensureSyntaxTree(state, state.doc.length, 5000)
  const ready = state.update({}).state
  let next = ready
  insertNewlineAndIndent({ state: ready, dispatch: (transaction) => (next = transaction.state) })
  return next
}

test('★★ 接上编辑器：4 空格 Java 文件里回车前进 4 格（不是 2 格）', () => {
  const doc = 'class A {\n    void f() {\n'
  const state = EditorState.create({
    doc,
    selection: { anchor: doc.length },
    extensions: [java(), indentUnit.of(indentUnitOf(doc))],
  })
  const next = pressEnter(state)
  const inserted = next.doc.toString().slice(doc.length)
  // 方法体比声明深一层：4 空格 + 4 空格 = 8。
  assert.equal(inserted, '\n        ')
})

test('★★ 接上编辑器：2 空格 TS 文件里回车前进 2 格', () => {
  const doc = 'function f() {\n  if (x) {\n'
  const state = EditorState.create({
    doc,
    selection: { anchor: doc.length },
    extensions: [javascript(), indentUnit.of(indentUnitOf(doc))],
  })
  const next = pressEnter(state)
  assert.equal(next.doc.toString().slice(doc.length), '\n    ')
})
