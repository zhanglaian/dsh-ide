// 票 05：F2 / Shift+F2 诊断导航（spec §5 T5）。
//
// 验收口径（票面）：
// 1. **F2 / Shift+F2 在诊断间循环 / 反向循环**：按当前文件优先、跨文件按路径 + 位置
//    排序；到尾部回到第一个（反向对称）；
// 2. **无诊断时安静**（不弹提示、不吞键、不产生事务）；
// 3. 键位走 files 既有的 keymap 注册面（命令表 + IDEA 模板 + 分派器），
//    不新造全局快捷键系统；
// 4. 数据来自票 04 的会话级诊断 store（处理器通过可注入的读取面拿，测试直接灌）。
//
// 跑法：`npm test`（脚本先 build，再把 client 编译到 `.scratch/client/`）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { installDom } from './dom.mjs'

installDom()

const nav = await import('../../.scratch/client/client/editor/diagnostics-nav.js')
const keymap = await import('../../.scratch/client/client/keymap/index.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

/** 一条诊断（形状与 runs 契约一致；位置 0-based）。 */
function diagnostic(overrides = {}) {
  return { path: 'src/A.java', line: 0, character: 0, severity: 'error', message: 'boom', ...overrides }
}

/** 路由用的键位上下文（等同于 CodeEditor 给普通文件算出来的那一份）。 */
function contextOf(overrides = {}) {
  return {
    sessionId: 's-1',
    path: 'src/A.java',
    documentPath: 'src/A.java',
    languageId: 'java',
    knownLanguage: true,
    navigation: true,
    outline: true,
    moveMember: false,
    onSave: () => undefined,
    ...overrides,
  }
}

/**
 * 造一个「够处理器用」的假编辑器视图（仓库没有 jsdom；同 keymap-core.test.mjs）。
 *
 * @param doc - 文档文本。
 * @param cursor - 光标偏移。
 * @returns 假视图（含事务数组与 focus 记录）。
 */
function fakeView(doc = 'line0\nline1\nline2\nline3\n', cursor = 0) {
  const state = EditorState.create({ doc, selection: { anchor: cursor } })
  const view = {
    state,
    transactions: [],
    focused: false,
    dispatch(spec) {
      view.transactions.push(spec)
      view.state = view.state.update(spec).state
    },
    focus() {
      view.focused = true
    },
  }
  return view
}

/** 绑定键位上下文并返回解绑函数。 */
function withContext(view, context) {
  return keymap.bindEditorKeymapContext(view, () => context)
}

// ───────────────────── ① 纯排序 / 循环 ─────────────────────

test('★ 排序：当前文件优先，其余按路径 + 位置（line → character）', () => {
  const order = nav.navigationOrder(
    [
      diagnostic({ path: 'src/b.ts', line: 0, character: 0 }),
      diagnostic({ path: 'src/a.ts', line: 4, character: 0 }),
      diagnostic({ path: 'src/a.ts', line: 1, character: 0 }),
      diagnostic({ path: 'src/a.ts', line: 1, character: 3 }),
    ],
    'src/b.ts',
  )
  assert.deepEqual(
    order.map((target) => `${target.path}:${String(target.line)}:${String(target.character)}`),
    ['src/b.ts:0:0', 'src/a.ts:1:0', 'src/a.ts:1:3', 'src/a.ts:4:0'],
    '当前文件整体排在最前；跨文件按路径，文件内按行列升序',
  )
})

test('★ 路径归一：反斜杠 / ./ 前缀与当前文件视为同一文件（Windows 粘贴路径也要优先）', () => {
  const order = nav.navigationOrder(
    [diagnostic({ path: 'src\\b.ts' }), diagnostic({ path: './src/A.java', line: 2 })],
    'src/A.java',
  )
  assert.equal(order[0].path, 'src/A.java', '当前文件（归一后）必须排最前，且路径已归一成正斜杠')
})

test('★ 下一个 / 上一个：按位置推进，尾部回卷（循环），反向对称', () => {
  const diagnostics = [
    diagnostic({ path: 'src/A.java', line: 0 }),
    diagnostic({ path: 'src/A.java', line: 2 }),
    diagnostic({ path: 'src/B.java', line: 1 }),
  ]
  const at = (path, line, character = 0) => ({ path, line, character })
  const next = (current) => nav.nextDiagnosticTarget(diagnostics, current, 'next')
  const previous = (current) => nav.nextDiagnosticTarget(diagnostics, current, 'previous')

  // 光标在第一个诊断之前：下一个 = 第一个；反向 = 回卷到最后一个。
  assert.deepEqual(next(at('src/A.java', -1, 0)), { path: 'src/A.java', line: 0, character: 0, severity: 'error', message: 'boom' })
  assert.equal(previous(at('src/A.java', -1, 0)).path, 'src/B.java', '反向从"最前"回卷到"最后"')

  // 全文最后一个（跨文件 B 的第 1 行）之后：回卷到第一个。
  assert.deepEqual([next(at('src/B.java', 1)).path, next(at('src/B.java', 1)).line], ['src/A.java', 0])
  // 全文第一个之前反向：回卷到最后一个。
  assert.deepEqual([previous(at('src/A.java', 0)).path, previous(at('src/A.java', 0)).line], ['src/B.java', 1])
  // 中间推进。
  assert.equal(next(at('src/A.java', 0)).line, 2)
  assert.equal(previous(at('src/B.java', 1)).line, 2)
})

test('★ 没有诊断 → 没有任何目标（安静）', () => {
  assert.equal(nav.nextDiagnosticTarget([], { path: 'src/A.java', line: 0, character: 0 }, 'next'), undefined)
  assert.equal(nav.nextDiagnosticTarget([], { path: 'src/A.java', line: 0, character: 0 }, 'previous'), undefined)
})

// ───────────────────── ② 处理器：同文件光标 / 跨文件打开 ─────────────────────

test('★ 同文件：F2 把光标移到下一个诊断（1-based 行换算 + 行内 character 钳制）', () => {
  const view = fakeView('line0\nline1\nline2\n', 0)
  const context = contextOf()
  const unbind = withContext(view, context)
  const opened = []
  const handled = nav.navigateToDiagnostic(view, 'next', {
    diagnosticsOf: () => [diagnostic({ line: 1, character: 2 })],
    openAt: (...args) => opened.push(args),
  })
  unbind()

  assert.equal(handled, true, '命中诊断要消费按键')
  assert.equal(opened.length, 0, '同文件不该走"打开文件"')
  assert.equal(view.transactions.length, 1, '同文件用一次编辑器事务定位（不重挂编辑器）')
  assert.equal(view.state.selection.main.head, 'line0\n'.length + 2, 'line 1 / character 2 → 第 2 行第 2 列偏移')
  assert.equal(view.transactions[0].scrollIntoView, true, '跳过去要滚进视野')
  assert.equal(view.focused, true, '跳转后焦点留在编辑器')
})

test('★ 跨文件：目标在别的文件 → 用 openAt 打开并定位（1-based 行号）', () => {
  const view = fakeView()
  const unbind = withContext(view, contextOf())
  const opened = []
  const handled = nav.navigateToDiagnostic(view, 'next', {
    diagnosticsOf: () => [diagnostic({ path: 'src/B.java', line: 6, character: 1 })],
    openAt: (...args) => opened.push(args),
  })
  unbind()

  assert.equal(handled, true)
  assert.deepEqual(opened, [['s-1', 'src/B.java', 7]], 'openAt 收 1-based 行号（与断点 / Problems 点击同一口径）')
  assert.equal(view.transactions.length, 0, '光标在别的文件里，当前编辑器不该被改')
})

test('★ 无诊断时安静：不消费按键、不产生事务、不给提示', () => {
  const view = fakeView()
  const unbind = withContext(view, contextOf())
  const opened = []
  const handled = nav.navigateToDiagnostic(view, 'next', {
    diagnosticsOf: () => [],
    openAt: (...args) => opened.push(args),
  })
  unbind()
  assert.equal(handled, false, '没诊断要放行（不假装处理）')
  assert.equal(view.transactions.length, 0)
  assert.equal(opened.length, 0)
})

test('★ 没有会话 / 路径的编辑器（如外部文档）→ 放行', () => {
  const view = fakeView()
  const unbind = withContext(view, contextOf({ sessionId: undefined, path: undefined }))
  let read = 0
  const handled = nav.navigateToDiagnostic(view, 'next', {
    diagnosticsOf: () => {
      read += 1
      return [diagnostic()]
    },
  })
  unbind()
  assert.equal(handled, false)
  assert.equal(read, 0, '上下文不满足时连诊断都不该读')
})

// ───────────────────── ③ keymap 注册面 ─────────────────────

test('★ 命令表：F2 = 下一个诊断、Shift+F2 = 上一个（IDEA 原键，走既有模板）', () => {
  const ids = keymap.EDITOR_COMMANDS.map((command) => command.id)
  assert.ok(ids.includes('editor.nextProblem'), '命令表里没有 editor.nextProblem')
  assert.ok(ids.includes('editor.previousProblem'), '命令表里没有 editor.previousProblem')
  assert.deepEqual(keymap.IDEA_TEMPLATE['editor.nextProblem'], { code: 'F2', modifiers: [] })
  assert.deepEqual(keymap.IDEA_TEMPLATE['editor.previousProblem'], { code: 'F2', modifiers: ['shift'] })

  const model = {
    commands: keymap.EDITOR_COMMANDS,
    template: keymap.IDEA_TEMPLATE,
    patch: { schemaVersion: 1, template: keymap.IDEA_TEMPLATE_ID, bindings: {} },
    platform: 'linux',
  }
  const gestureOf = (code, modifiers) => ({
    code,
    ctrlKey: modifiers.includes('ctrl'),
    altKey: modifiers.includes('alt'),
    shiftKey: modifiers.includes('shift'),
    metaKey: modifiers.includes('meta'),
  })
  assert.equal(keymap.dispatchGesture(model, gestureOf('F2', [])).command.id, 'editor.nextProblem')
  assert.equal(keymap.dispatchGesture(model, gestureOf('F2', ['shift'])).command.id, 'editor.previousProblem')
})

test('★ 八套 locale 都有两条命令的文案键（键集一致由根闸门兜底）', () => {
  for (const code of ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    assert.equal(typeof locale[code]['keymap.editor.nextProblem'], 'string', `${code} 缺 keymap.editor.nextProblem`)
    assert.equal(typeof locale[code]['keymap.editor.previousProblem'], 'string', `${code} 缺 keymap.editor.previousProblem`)
  }
})
