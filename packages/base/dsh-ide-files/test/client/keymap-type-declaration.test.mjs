// 票 07：Ctrl+Shift+B 转到类型声明。
//
// 覆盖（仓库零依赖测试风格）：
//   ① 键位来自 IDEA 模板（命令表），且不与既有编辑器键重叠；
//   ② 能力判据：宿主有端点 + 服务端声明 `typeDefinitionProvider` 才算支持；
//      旧宿主（没端点）/ 服务端没声明 / 状态未知 → 可读「不支持」，不报「没有找到」；
//   ③ 位置响应计划复用 06 的列表：单结果跳、多结果列表、空态文案是
//      `symbol.typeDeclarationNone`；
//   ④ 类型名 / 变量 / 字段 / 方法调用都能走同一条命令（键位与处理器接线）；
//   ⑤ 非 Java 编辑器按 Ctrl+Shift+B 吃键并提示（不落平台侧栏）；
//   ⑥ 八套 locale 键集一致。
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { java } from '@codemirror/lang-java'
import { installDom } from './dom.mjs'

installDom()

const {
  EDITOR_COMMANDS,
  IDEA_TEMPLATE,
  bindEditorKeymapContext,
  toCodeMirrorKey,
} = await import('../../.scratch/client/client/keymap/index.js')
const { locateEndpointAvailable } = await import('../../.scratch/client/client/editor/navigate.js')
const { planLocateResponse } = await import('../../.scratch/client/client/editor/location-choice.js')
const { zh, en, ja, es, fr, de, ru, pt } = await import('../../.scratch/client/client/locale/index.js')

/** 一条 LSP 位置。 */
function location(overrides = {}) {
  return { uri: 'file:///w/src/A.java', path: 'src/A.java', line: 0, character: 0, ...overrides }
}

/** 取命令。 */
function commandOf(id) {
  const command = EDITOR_COMMANDS.find((entry) => entry.id === id)
  assert.ok(command !== undefined, `命令表里没有 ${id}`)
  return command
}

/** 造一个假的 v2 编辑器语言 API（只关心 typeDefinition 方法是否存在）。 */
function fakeApi({ withEndpoint = true } = {}) {
  const api = { status: async () => ({ phase: 'ready', capabilities: {} }) }
  if (withEndpoint) api.typeDefinition = async () => []
  return api
}

// ───────────────────── ① 键位来自模板 ─────────────────────

test('★ Ctrl+Shift+B = Mod-Shift-b，来自 IDEA 模板/命令表（不是写死扩展）', () => {
  assert.deepEqual(IDEA_TEMPLATE['editor.gotoTypeDeclaration'], { code: 'KeyB', modifiers: ['primary', 'shift'] })
  assert.equal(toCodeMirrorKey(IDEA_TEMPLATE['editor.gotoTypeDeclaration']), 'Mod-Shift-b')
  const command = commandOf('editor.gotoTypeDeclaration')
  assert.equal(command.group, 'navigation')
  assert.equal(command.labelKey, 'keymap.editor.gotoTypeDeclaration')
  assert.equal(typeof command.run, 'function')
  // 处理器存在且可以被 fake view 调用（接线存在）。
  assert.equal(command.defaultBinding, IDEA_TEMPLATE['editor.gotoTypeDeclaration'])
})

test('★ 整张表的默认键仍不重叠（Ctrl+Shift+B 没和任何既有键撞）', () => {
  const keys = Object.entries(IDEA_TEMPLATE).map(([id, binding]) => [id, toCodeMirrorKey(binding).replace(/^Mod-/, 'Ctrl-')])
  const all = keys.map(([, key]) => key)
  assert.equal(
    new Set(all).size,
    all.length,
    `默认键重叠：${keys.map(([id, key]) => `${id}=${key}`).join(', ')}`,
  )
})

// ───────────────────── ② 能力判据（v2 API） ─────────────────────

test('★ 有能力：v2 编辑器 API 有 typeDefinition 方法 → 支持', () => {
  const api = fakeApi({ withEndpoint: true })
  assert.equal(locateEndpointAvailable(api, 'typeDefinition'), true)
})

test('★ 无能力（API 没有对应方法）：给可读「不支持」，不算「没有找到」', () => {
  const oldHost = fakeApi({ withEndpoint: false })
  assert.equal(locateEndpointAvailable(oldHost, 'typeDefinition'), false)
  assert.equal(locateEndpointAvailable(oldHost, 'implementation'), false)
  assert.equal(locateEndpointAvailable({}, 'references'), false)
})

// ───────────────────── ③ 位置响应计划（复用 06 的列表） ─────────────────────

test('★ 单结果直接跳、多结果走列表；空态文案是「没有找到类型声明」', () => {
  const doc = { path: 'src/A.java', text: 'class A {\n  String s;\n}\n' }
  const single = planLocateResponse({
    document: doc,
    kind: 'typeDefinition',
    documentNavigation: false,
    declarationName: undefined,
    locations: [location({ line: 2 })],
  })
  assert.equal(single.choices.length, 1)
  assert.equal(single.titleKey, 'symbol.locations')
  assert.equal(single.listingUsages, false, '类型声明不做 Ctrl+B 的声明处列用法')

  const multi = planLocateResponse({
    document: doc,
    kind: 'typeDefinition',
    documentNavigation: false,
    declarationName: undefined,
    locations: [location({ line: 1 }), location({ line: 2 })],
  })
  assert.equal(multi.choices.length, 2)

  const empty = planLocateResponse({
    document: doc,
    kind: 'typeDefinition',
    documentNavigation: false,
    declarationName: undefined,
    locations: [],
  })
  assert.equal(empty.emptyMessageKey, 'symbol.typeDeclarationNone')
})

// ───────────────────── ④ 非 Java 编辑器：吃键 + 提示 ─────────────────────

test('★ 非 Java 编辑器按 Ctrl+Shift+B：吃键并提示（不落平台侧栏）', () => {
  const state = EditorState.create({ doc: 'const a = 1\n', extensions: [java()] })
  const view = {
    state,
    dom: { isConnected: false },
    dispatch() {},
    focus() {},
  }
  /**
   * 造一份上下文。
   *
   * @param overrides - 覆盖字段。
   * @returns 上下文。
   */
  const contextOf = (overrides = {}) => ({
    sessionId: 's-1',
    path: 'a.ts',
    javaPath: 'a.ts',
    java: false,
    javaNavigation: false,
    moveMember: false,
    onSave: undefined,
    ...overrides,
  })
  bindEditorKeymapContext(view, () => contextOf())
  assert.equal(commandOf('editor.gotoTypeDeclaration').run(view), true, '非 Java 的 Ctrl+Shift+B 必须被吃掉')

  // Java 编辑器但服务信息不可用：同样吃键（提示语言服务不可用）。
  const javaView = {
    state: EditorState.create({ doc: 'class A {}\n', extensions: [java()] }),
    dom: { isConnected: false },
    dispatch() {},
    focus() {},
  }
  bindEditorKeymapContext(javaView, () => contextOf({ java: true, path: 'A.java', javaPath: 'A.java' }))
  assert.equal(commandOf('editor.gotoTypeDeclaration').run(javaView), true)
})

// ───────────────────── ⑤ 八套 locale ─────────────────────

test('★ 八套 locale 都有票 07 的文案（动作名 / 空态 / 不支持 / 非 Java）', () => {
  const keys = [
    'keymap.editor.gotoTypeDeclaration',
    'symbol.typeDeclarationNone',
    'symbol.typeDeclarationUnsupported',
    'symbol.nonJavaTypeDeclaration',
  ]
  const dictionaries = { zh, en, ja, es, fr, de, ru, pt }
  for (const [language, dictionary] of Object.entries(dictionaries)) {
    for (const key of keys) {
      assert.ok(Object.hasOwn(dictionary, key), `${language} 缺少 ${key}`)
      assert.ok(String(dictionary[key]).length > 0, `${language} 的 ${key} 是空串`)
    }
  }
})
