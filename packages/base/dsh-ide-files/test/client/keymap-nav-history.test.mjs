// 票 08：导航历史的前进 / 后退（双栈，浏览器语义）。
//
// 全部用**纯函数**钉状态迁移（仓库零依赖测试风格）：给定快照 + 操作 → 新快照。
// 另外用假 view 验证命令处理器接线（吃键、同文件内真的移动光标、栈空也吃键）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { installDom } from './dom.mjs'

installDom()

const {
  EDITOR_NAV_KEYS,
  HISTORY_MAX,
  emptyNavigationHistory,
  enterEditor,
  enteredNavigationHistory,
  forwardHistoryDepth,
  goBack,
  goForward,
  historyDepth,
  navigationTargetOf,
  peekForwardNavigation,
  peekNavigation,
  pushedNavigationHistory,
  rememberPosition,
  resetNavigationHistory,
  steppedNavigationHistory,
} = await import('../../.scratch/client/client/editor/nav-history.js')
const { EDITOR_COMMANDS, IDEA_TEMPLATE, bindEditorKeymapContext, toCodeMirrorKey } = await import(
  '../../.scratch/client/client/keymap/index.js'
)
const { zh, en, ja, es, fr, de, ru, pt } = await import('../../.scratch/client/client/locale/index.js')

/** 一个导航点。 */
function point(line, character = 0, path = 'src/A.java', sessionId = 's-1') {
  return { sessionId, path, line, character }
}

/**
 * 依次「进入」若干位置（模拟打开文件 / 跳行），返回快照。
 *
 * @param points - 位置。
 * @param located - 是否带显式行号（同文件重新定位要 true 才会入栈）。
 * @returns 快照。
 */
function enterAll(points, located = true) {
  let state = emptyNavigationHistory()
  for (const entry of points) state = enteredNavigationHistory(state, entry, { located })
  return state
}

/** 快照的栈内容（行号；跨文件带路径）。 */
function linesOf(entries) {
  return entries.map((entry) => (entry.path === 'src/A.java' ? entry.line : `${entry.path}:${String(entry.line)}`))
}

/** 造一个产品不能用的「假编辑器」：命令只用到 state / dispatch / focus / dom。 */
function fakeView(doc = 'a\nb\nc\nd\ne\n', anchor = 0) {
  let state = EditorState.create({ doc, selection: { anchor } })
  return {
    get state() {
      return state
    },
    dispatch(spec) {
      state = state.update(spec).state
    },
    focus() {
      this.focused += 1
    },
    focused: 0,
    dom: { isConnected: false },
  }
}

/**
 * 造键位上下文。
 *
 * @param overrides - 覆盖。
 * @returns 上下文。
 */
function contextOf(overrides = {}) {
  return {
    sessionId: 's-1',
    path: 'src/A.java',
    javaPath: 'src/A.java',
    java: true,
    javaNavigation: true,
    moveMember: true,
    onSave: undefined,
    ...overrides,
  }
}

/** 取命令。 */
function commandOf(id) {
  const command = EDITOR_COMMANDS.find((entry) => entry.id === id)
  assert.ok(command !== undefined, `命令表里没有 ${id}`)
  return command
}

// ───────────────────── ① 双栈语义（纯函数） ─────────────────────

test('★ A→B→C：连退两次回 A，再前进两次回到 C', () => {
  // 打开 A（line 1）→ 同文件定位到 B（line 2）→ 同文件定位到 C（line 3）。
  let state = enterAll([point(1)])
  state = enteredNavigationHistory(state, point(2), { located: true })
  state = enteredNavigationHistory(state, point(3), { located: true })
  assert.deepEqual(linesOf(state.back), [1, 2])
  assert.deepEqual(linesOf(state.forward), [])
  assert.equal(state.current.line, 3)

  // 退两次
  const back1 = steppedNavigationHistory(state, 'back')
  assert.ok(back1 !== undefined)
  assert.equal(back1.entry.line, 2)
  assert.deepEqual(linesOf(back1.state.back), [1])
  assert.deepEqual(linesOf(back1.state.forward), [3], '离开的 C 进前进栈')
  assert.equal(back1.state.current.line, 2)

  const back2 = steppedNavigationHistory(back1.state, 'back')
  assert.ok(back2 !== undefined)
  assert.equal(back2.entry.line, 1)
  assert.deepEqual(linesOf(back2.state.back), [])
  assert.deepEqual(linesOf(back2.state.forward), [3, 2], '前进栈是后进先出')
  assert.equal(back2.state.current.line, 1)

  // 前进两次：A → B → C
  const forward1 = steppedNavigationHistory(back2.state, 'forward')
  assert.ok(forward1 !== undefined)
  assert.equal(forward1.entry.line, 2)
  assert.deepEqual(linesOf(forward1.state.back), [1])
  assert.deepEqual(linesOf(forward1.state.forward), [3])

  const forward2 = steppedNavigationHistory(forward1.state, 'forward')
  assert.ok(forward2 !== undefined)
  assert.equal(forward2.entry.line, 3)
  assert.deepEqual(linesOf(forward2.state.back), [1, 2])
  assert.deepEqual(linesOf(forward2.state.forward), [])

  // 栈空时再退 / 再进：undefined（调用方给提示并吃键）。
  assert.equal(steppedNavigationHistory(forward2.state, 'forward'), undefined)
  assert.equal(steppedNavigationHistory(emptyNavigationHistory(), 'back'), undefined)
})

test('★ 后退之后发生新导航：前进栈清空（浏览器语义）', () => {
  let state = enterAll([point(1)])
  state = enteredNavigationHistory(state, point(2), { located: true })
  state = enteredNavigationHistory(state, point(3), { located: true })
  const back = steppedNavigationHistory(state, 'back')
  assert.ok(back !== undefined)
  assert.equal(back.state.forward.length, 1)

  // 新导航：换文件 / 同文件重新定位 / 显式 pushPosition 都算。
  const newFile = enteredNavigationHistory(back.state, point(1, 0, 'src/B.java'))
  assert.equal(newFile.forward.length, 0, '换文件应清空前进栈')
  const relocated = enteredNavigationHistory(back.state, point(9), { located: true })
  assert.equal(relocated.forward.length, 0, '同文件重新定位应清空前进栈')
  const pushed = pushedNavigationHistory(back.state, point(7))
  assert.equal(pushed.forward.length, 0, '显式压栈应清空前进栈')
  // 只是把光标挪一下（rememberPosition 不入栈）不该清。
  let cursorOnly = back.state
  cursorOnly = { ...cursorOnly, current: point(8) }
  assert.equal(cursorOnly.forward.length, 1)
})

test('★ 连续重复的位置只压一次，也不清空前进栈', () => {
  // A→B→C 后退两次（back=[]、forward=[C,B]），再前进一次回到 B（back=[A]、forward=[C]）。
  let state = enterAll([point(1)])
  state = enteredNavigationHistory(state, point(2), { located: true })
  state = enteredNavigationHistory(state, point(3), { located: true })
  state = steppedNavigationHistory(state, 'back').state
  state = steppedNavigationHistory(state, 'back').state
  state = steppedNavigationHistory(state, 'forward').state
  assert.deepEqual(linesOf(state.back), [1])
  assert.deepEqual(linesOf(state.forward), [3])
  // 压一个与 back 栈顶相同的位置：不是真正的新导航，不重复压、不清前进栈。
  const same = pushedNavigationHistory(state, point(1))
  assert.deepEqual(linesOf(same.back), [1])
  assert.deepEqual(linesOf(same.forward), [3])
})

test('★ 两个栈都有上限（HISTORY_MAX）', () => {
  let state = emptyNavigationHistory()
  for (let line = 1; line <= HISTORY_MAX + 20; line += 1) {
    state = enteredNavigationHistory(state, point(line), { located: true })
  }
  assert.equal(state.back.length, HISTORY_MAX)
  // 进入 1..70：1 只当 current 不压栈，压的是 1..69；上限 50 → 最老的是 20。
  assert.equal(linesOf(state.back)[0], 20, '最老的 20 条被挤掉')
  // 一路退回：前进栈也受同一个上限约束。
  for (let index = 0; index < HISTORY_MAX + 20; index += 1) {
    const step = steppedNavigationHistory(state, 'back')
    if (step === undefined) break
    state = step.state
  }
  assert.equal(state.forward.length, HISTORY_MAX)
})

// ───────────────────── ② 目标分类（跨文件 / 类源码） ─────────────────────

test('★ 目标分类：同文件 / 外部只读文档页签 / 普通文件（跨文件）', () => {
  const origin = { sessionId: 's-1', path: 'src/A.java' }
  assert.deepEqual(navigationTargetOf(point(2), origin), { kind: 'same-file' })
  assert.deepEqual(navigationTargetOf(point(2, 0, 'src/B.java'), origin), { kind: 'file' })
  const documentTarget = navigationTargetOf(point(3, 0, 'file:///opt/x.pyi'), origin)
  assert.equal(documentTarget.kind, 'document', '提供者文档按 scheme 识别（ADR-0028）')
  if (documentTarget.kind === 'document') {
    assert.equal(documentTarget.uri, 'file:///opt/x.pyi')
  }
})

// ───────────────────── ③ 键位来自模板 ─────────────────────

test('★ 键位：Ctrl+Alt+←/→ 主键，Alt+←/→ 别名；旧常量 history 仍是 Alt+←', () => {
  assert.deepEqual(IDEA_TEMPLATE['editor.navBack'], { code: 'ArrowLeft', modifiers: ['primary', 'alt'] })
  assert.deepEqual(IDEA_TEMPLATE['editor.navBackAlias'], { code: 'ArrowLeft', modifiers: ['alt'] })
  assert.deepEqual(IDEA_TEMPLATE['editor.navForward'], { code: 'ArrowRight', modifiers: ['primary', 'alt'] })
  assert.deepEqual(IDEA_TEMPLATE['editor.navForwardAlias'], { code: 'ArrowRight', modifiers: ['alt'] })
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navBack']), 'Mod-Alt-ArrowLeft')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navBackAlias']), 'Alt-ArrowLeft')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navForward']), 'Mod-Alt-ArrowRight')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navForwardAlias']), 'Alt-ArrowRight')
  // 旧版 Alt+← 的常量值不许回归（既有测试与用户肌肉记忆都读它）。
  assert.equal(EDITOR_NAV_KEYS.history, 'Alt-ArrowLeft')
  assert.equal(EDITOR_NAV_KEYS.back, 'Mod-Alt-ArrowLeft')
  assert.equal(EDITOR_NAV_KEYS.forward, 'Mod-Alt-ArrowRight')
  assert.equal(EDITOR_NAV_KEYS.forwardAlias, 'Alt-ArrowRight')
  for (const id of ['editor.navBack', 'editor.navBackAlias', 'editor.navForward', 'editor.navForwardAlias']) {
    assert.ok(EDITOR_COMMANDS.some((command) => command.id === id), `命令表里没有 ${id}`)
  }
})

// ───────────────────── ④ 命令处理器（吃键 / 真的移动光标） ─────────────────────

test('★ 后退/前进处理器：同文件内真的移动光标，且永远吃键', () => {
  resetNavigationHistory()
  rememberPosition(point(1))
  // 模拟「同一文件重新定位到第 3 行」：把 1 压进 back。
  enterEditor(point(3), { located: true })
  assert.equal(historyDepth(), 1)
  assert.equal(peekNavigation()?.line, 1)

  const view = fakeView('a\nb\nc\nd\ne\n', 0)
  bindEditorKeymapContext(view, () => contextOf())

  // 后退：光标跳到第 1 行行首。
  assert.equal(commandOf('editor.navBack').run(view), true)
  assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number, 1)
  assert.equal(forwardHistoryDepth(), 1)
  assert.equal(peekForwardNavigation()?.line, 3)

  // 前进：回到第 3 行行首。
  assert.equal(commandOf('editor.navForward').run(view), true)
  assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number, 3)
  assert.equal(forwardHistoryDepth(), 0)

  // 栈空也吃键（放行会触发浏览器前进后退）。
  assert.equal(commandOf('editor.navForward').run(view), true)
  assert.equal(commandOf('editor.navBack').run(view), true)
  assert.equal(commandOf('editor.navBack').run(view), true)
})

test('★ 别名键位与主键走同一个处理器', () => {
  const back = commandOf('editor.navBack')
  const backAlias = commandOf('editor.navBackAlias')
  const forward = commandOf('editor.navForward')
  const forwardAlias = commandOf('editor.navForwardAlias')
  assert.deepEqual(backAlias.defaultBinding, IDEA_TEMPLATE['editor.navBackAlias'])
  assert.deepEqual(forwardAlias.defaultBinding, IDEA_TEMPLATE['editor.navForwardAlias'])
  resetNavigationHistory()
  const view = fakeView()
  bindEditorKeymapContext(view, () => contextOf())
  // 全空栈：四个入口都消费按键。
  assert.equal(back.run(view), true)
  assert.equal(backAlias.run(view), true)
  assert.equal(forward.run(view), true)
  assert.equal(forwardAlias.run(view), true)
})

test('★ 没有会话/路径上下文时不吃键（与迁移前不装 keymap 等价）', () => {
  const view = fakeView()
  bindEditorKeymapContext(view, () => contextOf({ sessionId: undefined, path: undefined }))
  assert.equal(commandOf('editor.navBack').run(view), false)
  assert.equal(commandOf('editor.navForward').run(view), false)
})

// ───────────────────── ⑤ 八套 locale ─────────────────────

test('★ 八套 locale 都有票 08 的新文案（前进 / 别名 / 前进空态）', () => {
  const keys = [
    'keymap.editor.navBackAlias',
    'keymap.editor.navForward',
    'keymap.editor.navForwardAlias',
    'symbol.navigationForwardEmpty',
  ]
  const dictionaries = { zh, en, ja, es, fr, de, ru, pt }
  for (const [language, dictionary] of Object.entries(dictionaries)) {
    for (const key of keys) {
      assert.ok(Object.hasOwn(dictionary, key), `${language} 缺少 ${key}`)
      assert.ok(String(dictionary[key]).length > 0, `${language} 的 ${key} 是空串`)
    }
  }
})
