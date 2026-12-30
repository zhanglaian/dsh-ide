// 编辑器导航（票 11）：IDEA 键位 / 鼠标手势 / 声明降级 / Alt+← 历史栈。
//
// 用户症状：Ctrl+B 没有；Ctrl+Alt+点击 无效；「转到实现」绑在 Ctrl+F12 上和大纲
// 撞键（Windows/Linux 上 Mod-F12 就是 Ctrl+F12，排在前面的符号导航先吃掉）；
// Alt+← 只有 Java 符号跳转能回。
//
// 为什么这里测**纯函数 + 键绑定表**而不是真的造 EditorView：仓库测试零依赖，
// 没有 jsdom 布局，`posAtCoords` / 真实按键派发在 Node 里拿不到坐标。所以把
// 「一次手势走哪条导航」「键绑定集合」「声明请求怎么降级」做成可直接断言的
// 纯函数（代码里也是这么拆的），再让 CodeMirror 走一遍扩展规范化。
import assert from 'node:assert/strict'
import test from 'node:test'
import { java } from '@codemirror/lang-java'
import { EditorState } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { installDom } from './dom.mjs'

installDom()

const { clickNavigationOf, SYMBOL_NAV_KEYS, symbolNavExtensions, symbolNavigationEnabled } = await import(
  '../../.scratch/client/client/editor/symbol-nav.js'
)
const { NAVIGATE_KEYS, declarationLocations, locateAt } = await import(
  '../../.scratch/client/client/editor/navigate.js'
)
const {
  EDITOR_NAV_KEYS,
  HISTORY_MAX,
  enterEditor,
  historyDepth,
  peekNavigation,
  popNavigation,
  pushPosition,
  rememberPosition,
  resetNavigationHistory,
} = await import('../../.scratch/client/client/editor/nav-history.js')
// 票 02：键位的事实来源是命令表；旧模块的常量从表派生。
const { IDEA_TEMPLATE, createKeymapRegistry, dispatchGesture, editorKeymapExtension, toCodeMirrorKey } = await import(
  '../../.scratch/client/client/keymap/index.js'
)

/** 一个默认没有修饰键的鼠标事件形状。 */
function mouse(overrides = {}) {
  return { button: 0, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...overrides }
}

/** 键名归一：Windows/Linux 上 `Mod` 就是 `Ctrl`（撞键判定要按这个来）。 */
function normalizeKey(key) {
  return key.replace(/^Mod-/, 'Ctrl-')
}

/** 造一次按键手势（Windows/Linux 语义：`primary` = Ctrl）。 */
function gestureOf(code, modifiers = []) {
  return {
    code,
    ctrlKey: modifiers.includes('ctrl'),
    altKey: modifiers.includes('alt'),
    shiftKey: modifiers.includes('shift'),
    metaKey: modifiers.includes('meta'),
  }
}

// ───────────────────────────── 键位 ─────────────────────────────

test('★ IDEA 键位（从命令表派生）：Ctrl+B 声明、Ctrl+Alt+B 实现、Shift+F12 引用、Ctrl+F12 大纲、Alt+← 后退', () => {
  // 旧常量仍然导出，值来自表（迁移不能偷偷改键）。
  assert.equal(NAVIGATE_KEYS.declaration, 'Mod-b')
  assert.equal(NAVIGATE_KEYS.implementation, 'Mod-Alt-b')
  assert.equal(NAVIGATE_KEYS.references, 'Shift-F12')
  assert.equal(SYMBOL_NAV_KEYS.outline, 'Ctrl-F12')
  assert.equal(EDITOR_NAV_KEYS.history, 'Alt-ArrowLeft')
  // 表里就是这 5 条默认键（加上 02 新增的保存 / 移动成员等）。
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.gotoDeclaration']), 'Mod-b')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.gotoImplementation']), 'Mod-Alt-b')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.gotoReferences']), 'Shift-F12')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.fileStructure']), 'Ctrl-F12')
  // 票 08：后退主键是 IDEA 原键 Ctrl+Alt+←，Alt+← 是别名（旧常量仍指别名）。
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navBack']), 'Mod-Alt-ArrowLeft')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navBackAlias']), 'Alt-ArrowLeft')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navForward']), 'Mod-Alt-ArrowRight')
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.navForwardAlias']), 'Alt-ArrowRight')
})

test('★ 回归：实现不再抢大纲的 Mod-F12；整张表的默认键归一后不重叠', () => {
  const keys = Object.entries(IDEA_TEMPLATE).map(([id, binding]) => [id, normalizeKey(toCodeMirrorKey(binding))])
  // 第一版实现跳转是 Mod-F12 —— 归一后在 Windows/Linux 就是 Ctrl+F12（大纲的键）。
  assert.deepEqual(keys.filter(([, key]) => key === 'Mod-F12'), [], '还有命令绑在 Mod-F12 上')
  // Ctrl+F12 只归大纲（fileStructure），实现不许抢它。
  const ctrlF12Owner = keys.find(([, key]) => key === 'Ctrl-F12')
  assert.equal(ctrlF12Owner?.[0], 'editor.fileStructure', 'Ctrl+F12 的所有者是 fileStructure')
  assert.ok(!keys.some(([id, key]) => id === 'editor.gotoImplementation' && key === 'Ctrl-F12'), '实现绑回了大纲键')
  const all = keys.map(([, key]) => key)
  assert.equal(new Set(all).size, all.length, `命令表默认键重叠：${all.join(', ')}`)
})

test('★ 分派器统一路由这些键（不再各装 keymap；命中即执行、由 CodeMirror preventDefault）', () => {
  const registry = createKeymapRegistry({ platform: 'linux' })
  const matched = (code, modifiers) => dispatchGesture(registry.model(), gestureOf(code, modifiers))
  assert.equal(matched('KeyB', ['ctrl']).command.id, 'editor.gotoDeclaration')
  assert.equal(matched('KeyB', ['ctrl', 'alt']).command.id, 'editor.gotoImplementation')
  assert.equal(matched('F12', ['shift']).command.id, 'editor.gotoReferences')
  assert.equal(matched('F12', ['ctrl']).command.id, 'editor.fileStructure')
  assert.equal(matched('ArrowLeft', ['ctrl', 'alt']).command.id, 'editor.navBack')
  assert.equal(matched('ArrowLeft', ['alt']).command.id, 'editor.navBackAlias')
  assert.equal(matched('ArrowRight', ['ctrl', 'alt']).command.id, 'editor.navForward')
  assert.equal(matched('ArrowRight', ['alt']).command.id, 'editor.navForwardAlias')
  assert.equal(matched('KeyN', ['ctrl']).command.id, 'editor.gotoSymbol')
  assert.equal(matched('KeyS', ['ctrl']).command.id, 'editor.save')
  assert.equal(matched('ArrowUp', ['alt', 'shift']).command.id, 'editor.moveMemberUp')
  assert.equal(matched('ArrowDown', ['alt', 'shift']).command.id, 'editor.moveMemberDown')
  // 非 Java 编辑器里的 Ctrl+B：分派器仍命中命令表，处理器按票 06 的语义给提示并
  // 返回 true（吃掉按键），不再落到平台的「切换左侧栏」（见 keymap-migration 的条件断言）。
})

test('★ 扩展装配：一个分派器 + Java 鼠标手势能装进 EditorState', () => {
  const registry = createKeymapRegistry({ platform: 'linux' })
  const state = EditorState.create({
    doc: 'class A {\n  void a() {}\n}\n',
    extensions: [
      java(),
      editorKeymapExtension(registry),
      keymap.of([{ key: 'Mod-d', run: () => true }]),
      ...symbolNavExtensions({ sessionId: 's-1', path: 'src/A.java' }),
    ],
  })
  assert.equal(state.doc.lines, 4)
  // 只有一个动态分派器（any），且排在命名绑定之前（票 01 的装配不变）。
  const bindings = state.facet(keymap).flat()
  assert.equal(bindings.filter((binding) => typeof binding.any === 'function').length, 1)
  assert.equal(typeof bindings[0].any, 'function')
  // symbol-nav 现在只剩鼠标手势（键盘在命令表里）。
  assert.equal(symbolNavExtensions({ sessionId: 's-1', path: 'src/A.java' }).length, 1)
})

// ───────────────────────── 鼠标手势分派 ─────────────────────────

test('★ Ctrl+点击 = 定义；Ctrl+Alt+点击 = 实现（mac 用 Cmd 同样成立）', () => {
  assert.equal(clickNavigationOf(mouse({ ctrlKey: true })), 'definition')
  assert.equal(clickNavigationOf(mouse({ ctrlKey: true, altKey: true })), 'implementation')
  // macOS：Mod = Cmd
  assert.equal(clickNavigationOf(mouse({ metaKey: true })), 'definition')
  assert.equal(clickNavigationOf(mouse({ metaKey: true, altKey: true })), 'implementation')
})

test('其他组合不接管（Alt 单独 = 多光标 / 选区；Shift = 扩展选区；非左键）', () => {
  assert.equal(clickNavigationOf(mouse()), undefined)
  assert.equal(clickNavigationOf(mouse({ altKey: true })), undefined)
  assert.equal(clickNavigationOf(mouse({ ctrlKey: true, shiftKey: true })), undefined)
  assert.equal(clickNavigationOf(mouse({ ctrlKey: true, altKey: true, shiftKey: true })), undefined)
  assert.equal(clickNavigationOf(mouse({ button: 1, ctrlKey: true })), undefined)
  assert.equal(clickNavigationOf(mouse({ button: 2, ctrlKey: true, altKey: true })), undefined)
})

// ───────────────────── 声明请求与定义降级 ─────────────────────

/** 造一个记录调用的假语言服务。 */
function fakeJavaApi({ declaration, definition }) {
  const calls = []
  const api = {
    definition: async (...args) => {
      calls.push(['definition', ...args])
      return typeof definition === 'function' ? definition(...args) : definition
    },
  }
  if (declaration !== undefined) {
    api.declaration = async (...args) => {
      calls.push(['declaration', ...args])
      return declaration(...args)
    }
  }
  return { api, calls }
}

const LOCATION = { uri: 'file:///w/A.java', path: 'A.java', line: 3, character: 0 }

test('★ Ctrl+B：服务端支持声明 → 只发 declaration，不碰 definition', async () => {
  const { api, calls } = fakeJavaApi({ declaration: async () => [LOCATION], definition: async () => [] })
  const lookup = await declarationLocations(api, true, { sessionId: 's', path: 'src/A.java', line: 1, character: 2 })
  assert.equal(lookup.via, 'declaration')
  assert.deepEqual(lookup.locations, [LOCATION])
  assert.deepEqual(calls.map((call) => call[0]), ['declaration'])
  // 位置参数原样映射（0-based 行/列）
  assert.deepEqual(calls[0].slice(1), ['s', 'src/A.java', 1, 2])
})

test('★ Ctrl+B：服务端声明结果为空 → 降级 definition（可读提示的判据 via=definition）', async () => {
  const { api, calls } = fakeJavaApi({ declaration: async () => [], definition: async () => [LOCATION] })
  const lookup = await declarationLocations(api, true, { sessionId: 's', path: 'src/A.java', line: 1, character: 2 })
  assert.equal(lookup.via, 'definition')
  assert.deepEqual(lookup.locations, [LOCATION])
  assert.deepEqual(calls.map((call) => call[0]), ['declaration', 'definition'])
})

test('★ Ctrl+B：注册没声明 declaration 能力位 → 直接用 definition（不发声明请求）', async () => {
  const { api, calls } = fakeJavaApi({ definition: async () => [LOCATION] })
  const lookup = await declarationLocations(api, false, { sessionId: 's', path: 'src/A.java', line: 1, character: 2 })
  assert.equal(lookup.via, 'definition')
  assert.deepEqual(calls.map((call) => call[0]), ['definition'])
})

test('★ Ctrl+B：声明和定义都没有结果 → via=none（编辑器给「没有找到声明或定义」）', async () => {
  const { api } = fakeJavaApi({ declaration: async () => [], definition: async () => [] })
  const lookup = await declarationLocations(api, true, { sessionId: 's', path: 'src/A.java', line: 1, character: 2 })
  assert.equal(lookup.via, 'none')
  assert.deepEqual(lookup.locations, [])
})

// ───────────────────── Alt+← 导航历史（所有编辑） ─────────────────────

test('★ 换文件自动入栈：快速打开 / 点文件树也能 Alt+← 返回', () => {
  resetNavigationHistory()
  rememberPosition({ sessionId: 's', path: 'src/A.java', line: 12, character: 4 })
  enterEditor({ sessionId: 's', path: 'src/B.java', line: 1, character: 0 })
  assert.equal(historyDepth(), 1)
  assert.deepEqual(peekNavigation(), { sessionId: 's', path: 'src/A.java', line: 12, character: 4 })
})

test('★ 同一文件「重新打开并定位到某一行」也要入栈；普通切页签不重复入栈', () => {
  resetNavigationHistory()
  rememberPosition({ sessionId: 's', path: 'src/A.java', line: 10, character: 0 })
  enterEditor({ sessionId: 's', path: 'src/A.java', line: 3, character: 0 }, { located: true })
  assert.equal(historyDepth(), 1)
  assert.equal(peekNavigation().line, 10)

  // 不带 located（只是切回来）→ 不入栈
  resetNavigationHistory()
  rememberPosition({ sessionId: 's', path: 'src/A.java', line: 10, character: 0 })
  enterEditor({ sessionId: 's', path: 'src/A.java', line: 1, character: 0 })
  assert.equal(historyDepth(), 0)
})

test('★ 连续重复的位置只压一次；出栈顺序 = 后进先出', () => {
  resetNavigationHistory()
  const a = { sessionId: 's', path: 'src/A.java', line: 1, character: 0 }
  const b = { sessionId: 's', path: 'src/B.java', line: 2, character: 0 }
  pushPosition(a)
  pushPosition(a)
  pushPosition(b)
  assert.equal(historyDepth(), 2)
  assert.deepEqual(popNavigation(), b)
  assert.deepEqual(popNavigation(), a)
  assert.equal(popNavigation(), undefined)
})

test(`★ 历史栈有上限（${HISTORY_MAX} 条），长期使用不会无限增长`, () => {
  resetNavigationHistory()
  for (let index = 1; index <= HISTORY_MAX + 10; index += 1) {
    pushPosition({ sessionId: 's', path: 'src/A.java', line: index, character: 0 })
  }
  assert.equal(historyDepth(), HISTORY_MAX)
  // 最老的 10 条被挤掉了：栈顶是最后一条，栈底是第 11 条
  assert.equal(peekNavigation().line, HISTORY_MAX + 10)
  assert.equal(popNavigation().line, HISTORY_MAX + 10)
})

test('★ 路径分隔符差异不产生重复历史（Windows 反斜杠）', () => {
  resetNavigationHistory()
  pushPosition({ sessionId: 's', path: 'src/A.java', line: 3, character: 0 })
  pushPosition({ sessionId: 's', path: 'src\\A.java', line: 3, character: 0 })
  assert.equal(historyDepth(), 1)
})
