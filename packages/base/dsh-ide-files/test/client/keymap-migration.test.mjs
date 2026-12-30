// 票 02：把 6 处分散的编辑器 keymap 迁进命令表的**等价性**回归。
//
// 迁移的验收不是「代码结构变了」，而是「用户按键的观察结果一条没变」。所以这里
// 从两个方向钉：
//   ① 映射表：旧键 → 命令 id，默认键与旧常量逐条相等（且值来自 IDEA 模板）；
//   ② 上下文条件：迁移前「按编辑器条件装 keymap」的三种条件，现在由处理器在
//      上下文不满足时返回 false 放行 —— 非 Java / 只读 / 缺会话路径都要落到和
//      以前一样的观察结果（键不归编辑器、事件继续冒泡）。唯一的例外是票 06 的
//      「非 Java Ctrl+B」：按产品决定改为提示并吃键，不再冒泡到平台侧栏。
//
// 命令处理器本身仍转发给既有模块（locateAt / moveCurrentMember / goBack /
// openOutline），行为测试在 editor-navigation / move-commands / keymap-core 里。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { java } from '@codemirror/lang-java'
import { EditorState } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { installDom } from './dom.mjs'

installDom()

const {
  EDITOR_COMMANDS,
  IDEA_TEMPLATE,
  bindEditorKeymapContext,
  createKeymapRegistry,
  editorKeymapExtension,
  toCodeMirrorKey,
} = await import('../../.scratch/client/client/keymap/index.js')
const { editorKeymapContextFor } = await import('../../.scratch/client/client/editor/keymap-context.js')
const { NAVIGATE_KEYS: JAVA_LOCATE_KEYS } = await import('../../.scratch/client/client/editor/navigate.js')
const { SYMBOL_NAV_KEYS } = await import('../../.scratch/client/client/editor/symbol-nav.js')
const { EDITOR_NAV_KEYS } = await import('../../.scratch/client/client/editor/nav-history.js')
const { SEARCH_EDITOR_KEYS } = await import('../../.scratch/client/client/keymap/search-keys.js')
const store = await import('../../.scratch/client/client/search/store.js')

/** 迁移映射表：命令 id → 迁移前的键 / 旧常量。 */
const MIGRATION = [
  ['editor.gotoSymbol', 'Mod-n', SEARCH_EDITOR_KEYS.classes, 'keymap/search-keys.ts'],
  ['editor.gotoDeclaration', 'Mod-b', JAVA_LOCATE_KEYS.declaration, 'editor/navigate.ts'],
  ['editor.gotoImplementation', 'Mod-Alt-b', JAVA_LOCATE_KEYS.implementation, 'editor/navigate.ts'],
  ['editor.gotoReferences', 'Shift-F12', JAVA_LOCATE_KEYS.references, 'editor/navigate.ts'],
  ['editor.fileStructure', 'Ctrl-F12', SYMBOL_NAV_KEYS.outline, 'editor/symbol-nav.ts'],
  // 票 08 把后退拆成「IDEA 原键 Ctrl+Alt+←」+「Alt+← 别名」；旧常量仍指别名。
  ['editor.navBack', 'Mod-Alt-ArrowLeft', null, 'editor/nav-history.ts'],
  ['editor.navBackAlias', 'Alt-ArrowLeft', EDITOR_NAV_KEYS.history, 'editor/nav-history.ts'],
  ['editor.moveMemberUp', 'Alt-Shift-ArrowUp', null, 'editor/move-commands.ts'],
  ['editor.moveMemberDown', 'Alt-Shift-ArrowDown', null, 'editor/move-commands.ts'],
  ['editor.save', 'Mod-s', null, 'CodeEditor.tsx'],
]

/**
 * 造一个「够命令处理器用」的假视图。
 *
 * @param text - 文档。
 * @param context - 键位上下文（不传则不绑，模拟"没有编辑器上下文"）。
 * @returns 假视图。
 */
function fakeView(text = 'class A {\n  void a() {}\n}\n', context = undefined) {
  const state = EditorState.create({ doc: text, extensions: [java()] })
  const view = {
    state,
    dispatched: 0,
    dom: { isConnected: false },
    dispatch(transaction) {
      this.dispatched += 1
      this.state = transaction.state
    },
    focus() {},
  }
  if (context !== undefined) bindEditorKeymapContext(view, () => context)
  return view
}

/**
 * 造一份编辑器上下文。
 *
 * @param overrides - 覆盖字段。
 * @returns 上下文。
 */
function contextOf(overrides = {}) {
  return {
    sessionId: 's-1',
    path: 'src/A.java',
    documentPath: 'src/A.java',
    languageId: 'java',
    knownLanguage: true,
    navigation: true,
    outline: true,
    moveMember: true,
    onSave: () => undefined,
    ...overrides,
  }
}

/**
 * 按 id 取命令。
 *
 * @param id - 命令 id。
 * @returns 命令。
 */
function commandOf(id) {
  const command = EDITOR_COMMANDS.find((entry) => entry.id === id)
  assert.ok(command !== undefined, `命令表里没有 ${id}`)
  return command
}

// ───────────────────── ① 迁移映射表 ─────────────────────

test('★ 迁移映射表：旧键 → 命令 id，默认键与旧常量逐条相等', () => {
  for (const [id, legacyKey, legacyConstant, legacyModule] of MIGRATION) {
    assert.ok(Object.hasOwn(IDEA_TEMPLATE, id), `${id} 不在 IDEA 模板里（来自 ${legacyModule}）`)
    assert.equal(toCodeMirrorKey(IDEA_TEMPLATE[id]), legacyKey, `${id} 的默认键和迁移前不一致`)
    if (legacyConstant !== null) {
      assert.equal(legacyConstant, legacyKey, `${legacyModule} 导出的键位常量没有从表派生`)
    }
    assert.ok(EDITOR_COMMANDS.some((command) => command.id === id), `${id} 不在命令表里`)
  }
  // 旧的键位常量本身仍能读（测试 / 帮助文案依赖它们）。
  assert.deepEqual(JAVA_LOCATE_KEYS, {
    references: 'Shift-F12',
    declaration: 'Mod-b',
    implementation: 'Mod-Alt-b',
  })
  assert.equal(SYMBOL_NAV_KEYS.outline, 'Ctrl-F12')
  assert.equal(EDITOR_NAV_KEYS.history, 'Alt-ArrowLeft')
  assert.equal(SEARCH_EDITOR_KEYS.classes, 'Mod-n')
})

test('★ 命令表里没有重复绑定（迁移后仍保持「键集合不重叠」）', () => {
  const keys = Object.entries(IDEA_TEMPLATE).map(([id, binding]) => [id, toCodeMirrorKey(binding).replace(/^Mod-/, 'Ctrl-')])
  const all = keys.map(([, key]) => key)
  assert.equal(new Set(all).size, all.length, `默认键重叠：${keys.map(([id, key]) => `${id}=${key}`).join(', ')}`)
  // 每条命令的默认键都在模板里（没有命令偷偷带一个不在表里的默认键）。
  for (const command of EDITOR_COMMANDS) {
    if (command.owner !== 'editor') continue
    if (command.defaultBinding === null) {
      // 显式不绑默认键（留给用户在键盘映射设置里自己绑）：模板里也不该有它。
      assert.equal(IDEA_TEMPLATE[command.id], undefined, `${command.id} 声明不绑默认键，但模板里有一个`)
      continue
    }
    assert.deepEqual(command.defaultBinding, IDEA_TEMPLATE[command.id], `${command.id} 的默认键不是来自模板`)
  }
})

// ───────────────────── ② 上下文条件（等价性） ─────────────────────

test('★ 上下文推导：只读类源码页签能跳不能移；不认识的语言全部不归编辑器', () => {
  const editable = editorKeymapContextFor({ fileName: 'A.java', readOnly: false, sessionId: 's', path: 'src/A.java', onSave: () => undefined })
  assert.equal(editable.navigation, true)
  assert.equal(editable.moveMember, true)
  assert.equal(editable.documentPath, 'src/A.java')
  assert.equal(editable.languageId, 'java')
  assert.equal(editable.knownLanguage, true)

  const classSource = editorKeymapContextFor({
    fileName: 'String.java',
    readOnly: true,
    sessionId: 's',
    path: 'jdt://contents/java.base/java/lang/String.class',
    documentNavigation: { uri: 'jdt://contents/java.base/java/lang/String.class' },
    onSave: () => undefined,
  })
  assert.equal(classSource.navigation, true, '提供者文档必须还能 Ctrl+点击 / 跳声明')
  assert.equal(classSource.moveMember, false, '只读页签不该允许移动成员')
  assert.equal(classSource.documentPath, 'jdt://contents/java.base/java/lang/String.class')

  const readOnlyNoClassEntry = editorKeymapContextFor({ fileName: 'A.java', readOnly: true, sessionId: 's', path: 'src/A.java', onSave: () => undefined })
  assert.equal(readOnlyNoClassEntry.navigation, false, '没有提供者导航身份的只读文档不该装跳转')
  assert.equal(readOnlyNoClassEntry.moveMember, false)

  const typescript = editorKeymapContextFor({ fileName: 'a.ts', readOnly: false, sessionId: 's', path: 'a.ts', onSave: () => undefined })
  assert.equal(typescript.navigation, false)
  assert.equal(typescript.moveMember, false)
  assert.equal(typescript.knownLanguage, false, '没有语言插件 / 本地语法时不认识 .ts')

  const noDocument = editorKeymapContextFor({ fileName: 'A.java', readOnly: false, onSave: () => undefined })
  assert.equal(noDocument.navigation, false, '缺会话/路径时和迁移前一样不装跳转')
  assert.equal(noDocument.moveMember, true, '可编辑 Java 即使缺会话路径也仍可移动成员（迁移前如此）')
})

test('★ 非 Java 编辑器：装饰性导航命令放行，Ctrl+B 由票 06 接管（提示并吃键）', () => {
  const context = contextOf({ knownLanguage: false, navigation: false, outline: false, moveMember: false, path: 'a.ts', documentPath: 'a.ts', languageId: undefined })
  const view = fakeView('const a = 1\n', context)
  for (const id of ['editor.gotoImplementation', 'editor.gotoReferences', 'editor.fileStructure']) {
    assert.equal(commandOf(id).run(view), false, `${id} 在非 Java 编辑器里不该消费按键`)
  }
  /*
   * 票 06 改变了这一条：非 Java 的 Ctrl+B 不再放行到平台「切换左侧栏」，而是
   * 给一句可读提示并吃掉按键（用户按了 IDEA 键位却切侧栏会以为功能坏了）。
   */
  assert.equal(commandOf('editor.gotoDeclaration').run(view), true, '非 Java 的 Ctrl+B 应被票 06 接管')
  // 移动成员同理（迁移前非 Java 不装 moveExtensions）。
  assert.equal(commandOf('editor.moveMemberUp').run(view), false)
  assert.equal(view.dispatched, 0)
})

test('★ Java 编辑器：导航命令消费按键；提供者文档走自己的 URI', () => {
  const view = fakeView('class A {\n  void a() {}\n}\n', contextOf())
  for (const id of ['editor.gotoDeclaration', 'editor.gotoImplementation', 'editor.gotoReferences']) {
    assert.equal(commandOf(id).run(view), true, `${id} 在 Java 编辑器里应该消费按键`)
  }
  const classView = fakeView('class A {}\n', contextOf({ path: 'jdt://contents/x.class', documentPath: 'jdt://contents/x.class' }))
  assert.equal(commandOf('editor.gotoDeclaration').run(classView), true)
})

test('★ 移动成员：只读 / 非 Java 不消费；可编辑 Java 消费（首尾 no-op 也吃掉，和迁移前 preventDefault 一致）', () => {
  const readonly = fakeView('class A {\n  void a() {}\n}\n', contextOf({ moveMember: false }))
  assert.equal(commandOf('editor.moveMemberUp').run(readonly), false)
  const editable = fakeView('class A {\n  void a() {}\n  void b() {}\n}\n', contextOf())
  assert.equal(commandOf('editor.moveMemberDown').run(editable), true)
})

test('★ 后退：有会话 + 路径才消费（栈空也给提示，和迁移前一样不让浏览器后退）', () => {
  const noPath = fakeView('', contextOf({ sessionId: undefined, path: undefined }))
  assert.equal(commandOf('editor.navBack').run(noPath), false)
  const withPath = fakeView('', contextOf())
  assert.equal(commandOf('editor.navBack').run(withPath), true)
})

test('★ 保存：调用当前编辑器的 onSave；没有回调就放行', () => {
  let saves = 0
  const view = fakeView('', contextOf({ onSave: () => (saves += 1) }))
  assert.equal(commandOf('editor.save').run(view), true)
  assert.equal(saves, 1, 'Ctrl+S 命令没有调用 onSave')
  const noCallback = fakeView('', contextOf({ onSave: undefined }))
  assert.equal(commandOf('editor.save').run(noCallback), false)
  assert.equal(saves, 1)
})

// ───────────────────── ③ 分派器端到端 ─────────────────────

test('★ 分派器 + 上下文：Ctrl+N / Ctrl+S 走命令表，非 Java 的 Ctrl+B 被吃掉（票 06）', () => {
  const registry = createKeymapRegistry({ platform: 'linux' })
  const state = EditorState.create({ doc: 'class A {}\n', extensions: [editorKeymapExtension(registry)] })
  const binding = state.facet(keymap).flat()[0]
  assert.equal(typeof binding.any, 'function')

  let saves = 0
  const javaView = fakeView('class A {}\n', contextOf({ onSave: () => (saves += 1) }))
  // Ctrl+S：分派器命中 editor.save → 调 onSave。
  assert.equal(binding.any(javaView, { code: 'KeyS', ctrlKey: true }), true)
  assert.equal(saves, 1)
  // Ctrl+N：命中 editor.gotoSymbol → 打开搜索窗并预选 Classes（票 04 迁移标签/动作，
  // 命令 id 与默认键不变）。
  store.closeSearch()
  assert.equal(binding.any(javaView, { code: 'KeyN', ctrlKey: true }), true)
  assert.equal(store.searchState().open, true)
  assert.equal(store.searchState().tab, 'classes')
  store.closeSearch()
  // 非 Java 的 Ctrl+B：票 06 起命令处理器给提示并返回 true → 分派器吃掉（不落平台侧栏）。
  const tsView = fakeView('const a = 1\n', contextOf({ java: false, javaNavigation: false, moveMember: false, path: 'a.ts', javaPath: 'a.ts' }))
  assert.equal(binding.any(tsView, { code: 'KeyB', ctrlKey: true }), true)
})

// ───────────────────── ④ 旧装配确实删掉了 ─────────────────────

test('★ CodeEditor 只装一个分派器：旧 keymap 装配与 Mod-s 绑定都删干净了', () => {
  const source = readFileSync(new URL('../../src/client/editor/CodeEditor.tsx', import.meta.url), 'utf8')
  assert.match(source, /editorKeymapExtension\(\)/u, 'CodeEditor 没装键位分派器')
  assert.match(source, /bindEditorKeymapContext\(/u, 'CodeEditor 没绑键位上下文（导航/保存会拿不到会话与回调）')
  for (const removed of [
    'quickOpenSymbolsKeymap()',
    'javaLocateExtensions(',
    'symbolNavKeyBindings(',
    'editorNavigationExtensions(',
    'moveExtensions()',
    'navigationHistoryFor(',
    "key: 'Mod-s'",
  ]) {
    assert.ok(!source.includes(removed), `CodeEditor 里还残留旧装配：${removed}`)
  }
})

test('★ Ctrl+S 不会写两次盘：CodeMirror 里不再绑 Mod-s，全局捕获是唯一入口（保留既有回归）', () => {
  const source = readFileSync(new URL('../../src/client/editor/CodeEditor.tsx', import.meta.url), 'utf8')
  assert.ok(!source.includes("key: 'Mod-s'"), 'CodeMirror 还绑着 Mod-s，会和全局保存重复写盘')
  const saveShortcut = readFileSync(new URL('../../src/client/view/save-shortcut.ts', import.meta.url), 'utf8')
  assert.match(saveShortcut, /stopPropagation\(\)/u, '全局保存必须 stopPropagation，避免编辑器再存一次')
})
