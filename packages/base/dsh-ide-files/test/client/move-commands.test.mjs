// `Alt+Shift+↑/↓` 命令的集成测试（不需要浏览器：用一个只有 state/dispatch 的假 view）。
//
// 守的点：
//   · 移动后文本正确（含 javadoc/注解）；
//   · **一次 undo 就复原**（一次 transaction 语义）；
//   · 首尾 / 同一行 / 光标不在成员里 → no-op（不产生 undo 记录）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { history, undo } from '@codemirror/commands'
import { java } from '@codemirror/lang-java'
import { EditorState } from '@codemirror/state'

const { moveCurrentMember } = await import('../../.scratch/client/client/editor/move-commands.js')

/**
 * 造一个假 EditorView：命令只用到 `state` / `dispatch` / `dom.isConnected`。
 *
 * @param doc - 文档。
 * @param anchor - 光标。
 * @returns 假 view。
 */
function fakeView(doc, anchor) {
  let state = EditorState.create({
    doc,
    selection: { anchor },
    extensions: [java(), history()],
  })
  return {
    get state() {
      return state
    },
    dispatch(spec) {
      state = state.update(spec).state
    },
    // 提示条只在失败分支用；isConnected=false 让它安静地不做 DOM 操作。
    dom: { isConnected: false, querySelector: () => null },
  }
}

/** 找第一次出现的位置。 */
function at(text, needle) {
  const index = text.indexOf(needle)
  assert.ok(index >= 0, `文本里没有 ${needle}`)
  return index
}

test('★ 下移一个位置：文本正确，且**一次 undo** 就复原', () => {
  const source = 'class A {\n  void a() {}\n  void b() {}\n  void c() {}\n}\n'
  const view = fakeView(source, at(source, 'void b'))
  assert.equal(moveCurrentMember(view, 1), true)
  assert.equal(view.state.doc.toString(), 'class A {\n  void a() {}\n  void c() {}\n  void b() {}\n}\n')
  // 一次 undo = 回到移动前（如果移动被拆成两次 change，这里会只剩一半）。
  assert.equal(undo(view), true)
  assert.equal(view.state.doc.toString(), source, '一次 undo 没有完整复原')
  assert.equal(undo(view), false, 'undo 栈里还有移动留下的第二条记录')
})

test('★ 上移一个位置：javadoc / 注解跟着走', () => {
  const source = 'class A {\n  /** a */\n  @Deprecated\n  void a() {}\n  /** b */\n  int b;\n}\n'
  const view = fakeView(source, at(source, 'int b'))
  assert.equal(moveCurrentMember(view, -1), true)
  assert.equal(
    view.state.doc.toString(),
    'class A {\n  /** b */\n  int b;\n  /** a */\n  @Deprecated\n  void a() {}\n}\n',
  )
})

test('★ 第一个往上 / 最后一个往下：no-op，不产生 undo 记录', () => {
  const source = 'class A {\n  void a() {}\n  void b() {}\n}\n'
  const first = fakeView(source, at(source, 'void a'))
  assert.equal(moveCurrentMember(first, -1), false)
  assert.equal(first.state.doc.toString(), source)
  assert.equal(undo(first), false, '首行 no-op 却写了 undo 记录')

  const last = fakeView(source, at(source, 'void b'))
  assert.equal(moveCurrentMember(last, 1), false)
  assert.equal(last.state.doc.toString(), source)
  assert.equal(undo(last), false, '末行 no-op 却写了 undo 记录')
})

test('★ 同一行两个成员：消费按键但不改文档（拒绝移动）', () => {
  const source = 'class A { void a() {} void b() {} }\n'
  const view = fakeView(source, at(source, 'void a'))
  assert.equal(moveCurrentMember(view, 1), true)
  assert.equal(view.state.doc.toString(), source)
  assert.equal(undo(view), false, '拒绝移动却写了 undo 记录')
})

test('★ 光标不在成员里（成员之间 / 类声明头部）：不处理', () => {
  const source = 'class A {\n  void a() {}\n\n  void b() {}\n}\n'
  const view = fakeView(source, at(source, 'class A'))
  assert.equal(moveCurrentMember(view, 1), false)
})

test('★ 非 Java 文档：找不到 ClassBody，安全返回 false（不抛）', () => {
  const source = 'function a() {}\nfunction b() {}\n'
  const view = fakeView(source, 2)
  assert.equal(moveCurrentMember(view, 1), false)
})

test('★ 选区跟着成员走：移动完仍然覆盖同一个方法名', () => {
  const source = 'class A {\n  void a() {}\n  void b() {}\n}\n'
  const start = at(source, 'void b')
  const view = fakeView(source, start)
  view.dispatch({ selection: { anchor: start, head: start + 'void b'.length } })
  assert.equal(moveCurrentMember(view, -1), true)
  const selection = view.state.selection.main
  assert.equal(view.state.sliceDoc(selection.from, selection.to), 'void b', '选区没有跟着成员走')
})
