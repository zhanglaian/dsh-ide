// 票 06：多结果位置列表 + Ctrl+B 双向 + Ctrl+Alt+B 多实现 + 非 Java Ctrl+B 提示。
//
// 覆盖三块（仓库零依赖测试风格：纯函数 + SSR 视图 + 假 view）：
//   ① 位置列表模型：单结果直接跳 / 多结果弹列表 / 空态文案 / 声明处列用法时滤掉
//      声明自身 / 类源码页签不做双向；
//   ② 声明处判定：Lezer 的 `Definition` 节点 = 声明名，使用处（调用 / import）不是；
//   ③ 列表交互模型（↑↓ Home End Enter Esc）+ 纯视图 SSR（标题/行号/上下文/路径/
//      选中态）+ 非 Java Ctrl+B 吃键提示 + 语言服务不支持「转到实现」的判定。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { java } from '@codemirror/lang-java'
import { EditorState } from '@codemirror/state'
import { register } from 'node:module'
import { installDom } from './dom.mjs'
import {
  clearLanguageWorld,
  descriptorOf,
  featureOk,
  installFeatureBridge,
  installLanguageWorld,
  providerOf,
} from './v2-language-world.mjs'

installDom()
// 提示条用 window.setTimeout 自动消失；dom.mjs 的 window 桩没有它。
globalThis.window.setTimeout = () => 0

/*
 * 平台 `dsh-client-ui-primitives` 在浏览器里是种子模块；本机 node_modules 那份
 * 不带传递依赖（clsx 等），裸 Node import 会 ERR_MODULE_NOT_FOUND。位置列表的
 * 关闭按钮用了它的 `IconCloseOutlineMedium`（票 06 复查要求用平台图标），所以
 * SSR / 宿主测试把**这一个**说明符桩掉：只需要导出名存在。
 */
register(
  'data:text/javascript,' +
    encodeURIComponent(
      'export async function resolve(specifier, context, nextResolve) {\n' +
        "  if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {\n" +
        "    return { url: 'data:text/javascript,' + encodeURIComponent('export const IconCloseOutlineMedium = () => null'), shortCircuit: true }\n" +
        '  }\n' +
        '  return nextResolve(specifier, context)\n' +
        '}\n',
    ),
)

const {
  MAX_LOCATION_CHOICES,
  chooserKeyAction,
  isDeclarationChoice,
  locationChoicesOf,
  locationChoiceKey,
  moveChooserIndex,
  planLocateResponse,
  shouldListUsages,
} = await import('../../.scratch/client/client/editor/location-choice.js')
const { declarationNameAt } = await import('../../.scratch/client/client/editor/declaration-site.js')
const { createLocationChooserHost } = await import('../../.scratch/client/client/editor/location-chooser.js')
const { locateAt, setLocationChooserOpener } = await import('../../.scratch/client/client/editor/navigate.js')
const { parseJava } = await import('../../.scratch/client/client/editor/java-structure.js')
const { LocationChooser } = await import('../../.scratch/client/client/editor/LocationChooser.js')
const { locateEndpointAvailable } = await import('../../.scratch/client/client/editor/navigate.js')
const { EDITOR_COMMANDS, IDEA_TEMPLATE, bindEditorKeymapContext } = await import(
  '../../.scratch/client/client/keymap/index.js'
)
const { zh, en, ja, es, fr, de, ru, pt } = await import('../../.scratch/client/client/locale/index.js')

/** 一条 LSP 位置。 */
function location(overrides = {}) {
  return { uri: 'file:///w/src/A.java', path: 'src/A.java', line: 0, character: 0, ...overrides }
}

/** 当前位置文档。 */
function documentOf(text = 'class A {\n  void a() {}\n}\n', path = 'src/A.java') {
  return { path, text }
}

/** 模板里某条命令的默认键位（CodeMirror key 字符串由 02 的测试覆盖）。 */
function commandOf(id) {
  const command = EDITOR_COMMANDS.find((entry) => entry.id === id)
  assert.ok(command !== undefined, `命令表里没有 ${id}`)
  return command
}

/** 全部能力位（Java 注册的形状；测试按需覆盖）。 */
const ALL_EDITOR_CAPABILITIES = {
  navigation: true,
  references: true,
  structure: true,
  diagnostics: true,
  runAnchors: false,
  hover: true,
  completion: false,
  declaration: true,
  typeDefinition: true,
  workspaceSymbols: true,
}

/** 握手能力矩阵（11 键）。 */
function handshakeCapabilities(supported = true) {
  return {
    definition: true,
    declaration: supported,
    typeDefinition: supported,
    references: true,
    implementation: supported,
    hover: true,
    completion: false,
    documentSymbols: true,
    workspaceSymbols: true,
    diagnostics: true,
    rename: false,
  }
}

/** 旧位置 fixture → v2 Location。 */
function v2LocationOf(item) {
  const line = item.line ?? 0
  const character = item.character ?? 0
  return {
    uri: item.path ?? item.uri,
    range: { start: { line, character }, end: { line, character } },
  }
}

/**
 * 造一个 v2 语言世界配置（`.java` + provider features）。
 * @param {{ implementation?: object[], supported?: boolean }} options - 覆盖。
 * @returns {{ features: string[], implementation: object[] }} 配置。
 */
function fakeLanguageApi({ implementation = [], supported = true } = {}) {
  const features = Object.entries(handshakeCapabilities(supported))
    .filter(([, enabled]) => enabled === true)
    .map(([id]) => id)
  return { features, implementation: implementation.map(v2LocationOf) }
}

/**
 * 装 v2 注册表 + provider 目录 + Feature 桥。
 * @param {object | undefined} api - fakeLanguageApi 配置；undefined = 清空。
 */
async function installLanguageApi(api) {
  await clearLanguageWorld()
  if (api === undefined) return undefined
  await installLanguageWorld({
    descriptors: [descriptorOf('java', ['.java'])],
    providers: [providerOf('java', api.features)],
  })
  installFeatureBridge(async (params) => {
    if (params.feature === 'implementation') return featureOk('implementation', api.implementation)
    return featureOk(params.feature, [])
  })
  return api
}

// ───────────────────── ① 位置列表模型 ─────────────────────

test('★ 位置列表行：行号 1-based、当前文件带行上下文、跨文件只给路径、去重、类目标不进列表', () => {
  const doc = documentOf('class A {\n  void a() {}\n}\n')
  const choices = locationChoicesOf(doc, [
    location({ line: 1, character: 2 }),
    location({ line: 0, character: 6 }),
    // 同一位置重复出现（引用结果偶尔重复）→ 只留一条。
    location({ line: 1, character: 2 }),
    location({ path: 'src/B.java', uri: 'file:///w/src/B.java', line: 4, character: 0 }),
    // 只有 jdt URI、没有工作区路径的类目标：由「打开类源码页签」那条路处理，不进列表。
    location({ path: undefined, uri: 'jdt://contents/java.base/java/lang/String.class', line: 0, character: 0 }),
  ])
  assert.equal(choices.length, 3)
  assert.deepEqual(
    choices.map((choice) => [
      choice.kind === 'file' ? choice.path : choice.uri,
      choice.line,
      choice.character,
    ]),
    [
      ['src/A.java', 2, 2],
      ['src/A.java', 1, 6],
      ['src/B.java', 5, 0],
    ],
  )
  assert.deepEqual(
    choices.map((choice) => choice.kind),
    ['file', 'file', 'file'],
    '区内目标都是 file 身份（path 不再兼职装 URI）',
  )
  // 当前文件取那一行原文当上下文；其它文件没有（不为一行上下文发 N 个文件读取）。
  assert.equal(choices[0].context, 'void a() {}')
  assert.equal(choices[2].context, undefined)
  assert.equal(choices[2].displayName, 'B.java')
  assert.equal(choices[2].displayPath, 'src/B.java')
  // 列表 key 稳定可用于 React。
  assert.equal(locationChoiceKey(choices[0]), 'src/A.java\u00002\u00002')
})

test('★ 结果上限：位置列表最多 MAX_LOCATION_CHOICES 条（防止一次请求撑爆浮层）', () => {
  const doc = documentOf('x')
  const many = Array.from({ length: MAX_LOCATION_CHOICES + 20 }, (_, index) => location({ line: index, character: 0 }))
  assert.equal(locationChoicesOf(doc, many).length, MAX_LOCATION_CHOICES)
})

test('★ 单结果直接跳、多结果给列表、空结果按种类给对的空态文案', () => {
  const doc = documentOf()
  const single = planLocateResponse({
    document: doc,
    kind: 'implementation',
    documentNavigation: false,
    declarationName: undefined,
    locations: [location({ line: 3 })],
  })
  assert.equal(single.choices.length, 1)
  assert.equal(single.listingUsages, false)
  assert.equal(single.titleKey, 'symbol.locations')

  const multi = planLocateResponse({
    document: doc,
    kind: 'implementation',
    documentNavigation: false,
    declarationName: undefined,
    locations: [location({ line: 1 }), location({ line: 2 })],
  })
  assert.equal(multi.choices.length, 2)

  const emptyOf = (kind) =>
    planLocateResponse({ document: doc, kind, documentNavigation: false, declarationName: undefined, locations: [] })
  assert.equal(emptyOf('implementation').emptyMessageKey, 'symbol.implementationNone')
  assert.equal(emptyOf('references').emptyMessageKey, 'symbol.referencesNone')
  assert.equal(emptyOf('declaration').emptyMessageKey, 'symbol.declarationNone')
})

test('★ 声明处 Ctrl+B：改成列用法（标题「用法」、滤掉声明自身、空态「没有找到用法」）', () => {
  const text = 'class A {\n  void m() { m(); }\n}\n'
  const doc = documentOf(text)
  const nameOffset = text.indexOf('m()')
  const declarationName = { from: nameOffset, to: nameOffset + 1 }
  const declarationLine = text.slice(0, nameOffset).split('\n').length - 1
  const declarationColumn = nameOffset - (text.lastIndexOf('\n', nameOffset - 1) + 1)
  const plan = planLocateResponse({
    document: doc,
    kind: 'declaration',
    documentNavigation: false,
    declarationName,
    // 引用结果默认 includeDeclaration: true —— 第一条是声明自身。
    locations: [location({ line: declarationLine, character: declarationColumn }), location({ line: declarationLine, character: 13 })],
  })
  assert.equal(plan.listingUsages, true)
  assert.equal(plan.titleKey, 'symbol.usages')
  assert.equal(plan.emptyMessageKey, 'symbol.usagesNone')
  assert.equal(plan.choices.length, 1, '声明自身应被滤掉，只留那一处用法')
  assert.equal(plan.choices[0].character, 13)

  const none = planLocateResponse({
    document: doc,
    kind: 'declaration',
    documentNavigation: false,
    declarationName,
    locations: [location({ line: declarationLine, character: declarationColumn })],
  })
  assert.equal(none.choices.length, 0, '只有声明自身时用法列表应为空')
})

test('★ 声明处判定只对非类源码文档生效（jdt:// 页签的声明/实现仍退化为定义，行为不变）', () => {
  assert.equal(shouldListUsages('declaration', { from: 0, to: 1 }, false), true)
  assert.equal(shouldListUsages('declaration', { from: 0, to: 1 }, true), false, '类源码页签不做双向')
  assert.equal(shouldListUsages('declaration', undefined, false), false, '使用处仍跳声明')
  assert.equal(shouldListUsages('implementation', { from: 0, to: 1 }, false), false, '只有 declaration 双向')
  assert.equal(shouldListUsages('references', { from: 0, to: 1 }, false), false)
})

test('★ 声明自身过滤：同文件同行 + 列落在声明名区间内才算', () => {
  const text = 'class A {\n  void m() {}\n}\n'
  const doc = documentOf(text)
  const from = text.indexOf('m()')
  const choiceAt = (line, character) => ({ kind: 'file', path: 'src/A.java', line, character, uri: 'u', displayName: 'A.java', displayPath: 'src/A.java' })
  assert.equal(isDeclarationChoice(choiceAt(2, from - text.lastIndexOf('\n', from - 1) - 1), doc, { from, to: from + 1 }), true)
  // 差一行 / 差一列都不算声明自身（那是真正的用法）。
  assert.equal(isDeclarationChoice(choiceAt(3, 2), doc, { from, to: from + 1 }), false)
  assert.equal(isDeclarationChoice(choiceAt(2, 6), doc, { from, to: from + 1 }), false)
  // 其它文件永远不是「这一个」声明。
  assert.equal(isDeclarationChoice({ ...choiceAt(2, 2), path: 'src/B.java' }, doc, { from, to: from + 1 }), false)
})

// ───────────────────── ② 声明处判定（Lezer Definition） ─────────────────────

test('★ 声明处判定：方法 / 字段 / 参数 / 类型声明名命中，调用与 import 不命中', () => {
  const text = [
    'package p;',
    'import java.util.List;',
    'class Demo {',
    '  int field;',
    '  void method(int param) {',
    '    int local = param;',
    '    method(local);',
    '    String s;',
    '  }',
    '}',
    '',
  ].join('\n')
  // 直接用语法树（编辑器里也是同一份 parseJava 结果）。
  const parsed = parseJava(text)
  const hitAt = (needle, offsetInNeedle) => {
    const index = text.indexOf(needle)
    assert.ok(index >= 0, `文本里没有 ${needle}`)
    return declarationNameAt(parsed, text, index + offsetInNeedle)
  }
  assert.equal(hitAt('class Demo', 'class '.length)?.name, 'Demo')
  assert.equal(hitAt('int field', 'int '.length)?.name, 'field')
  assert.equal(hitAt('void method', 'void '.length)?.name, 'method')
  assert.equal(hitAt('int param', 'int '.length)?.name, 'param')
  assert.equal(hitAt('int local', 'int '.length)?.name, 'local')
  // 使用处：方法调用 / 方法参数用法 / import 里的类名 —— 都不是声明名。
  const callIndex = text.lastIndexOf('method(')
  assert.equal(declarationNameAt(parsed, text, callIndex + 2), undefined)
  const importIndex = text.indexOf('List')
  assert.equal(declarationNameAt(parsed, text, importIndex), undefined)
  // 光标在名字之外（空白）也不命中。
  const methodIndex = text.indexOf('void method') + 'void '.length
  assert.equal(declarationNameAt(parsed, text, methodIndex + 'method'.length + 1), undefined)
})

// ───────────────────── ③ 列表交互模型 + SSR 视图 ─────────────────────

test('★ 列表键盘：↑↓ 循环、Home/End 首尾、Enter 选、Esc 取消、其它键放行', () => {
  assert.equal(chooserKeyAction('ArrowDown'), 'next')
  assert.equal(chooserKeyAction('ArrowUp'), 'previous')
  assert.equal(chooserKeyAction('Home'), 'first')
  assert.equal(chooserKeyAction('End'), 'last')
  assert.equal(chooserKeyAction('Enter'), 'select')
  assert.equal(chooserKeyAction('Escape'), 'cancel')
  assert.equal(chooserKeyAction('a'), 'none')
  assert.equal(chooserKeyAction('Tab'), 'none')
  assert.equal(moveChooserIndex(2, 3, 'next'), 0, '末项往下回到首项')
  assert.equal(moveChooserIndex(0, 3, 'previous'), 2, '首项往上到末项')
  assert.equal(moveChooserIndex(1, 3, 'first'), 0)
  assert.equal(moveChooserIndex(1, 3, 'last'), 2)
  assert.equal(moveChooserIndex(0, 0, 'next'), 0, '空列表不越界')
})

test('★ SSR：位置列表渲染标题 / 行号 / 上下文 / 路径 / 选中态 / 操作提示', () => {
  const choices = locationChoicesOf(documentOf(), [
    location({ line: 1, character: 2 }),
    location({ path: 'src/B.java', uri: 'file:///w/src/B.java', line: 4, character: 0 }),
  ])
  const html = renderToStaticMarkup(
    createElement(LocationChooser, {
      title: '选择要跳转的位置',
      hint: '↑↓ 选择 · Enter 跳转 · Esc 取消',
      choices,
      activeIndex: 1,
      left: 12,
      top: 34,
      onHover: () => undefined,
      onSelect: () => undefined,
      onCancel: () => undefined,
    }),
  )
  assert.match(html, /role="dialog"/u)
  assert.match(html, /aria-label="选择要跳转的位置"/u)
  assert.match(html, /role="listbox"/u)
  // 行号（1-based，`L2` / `L5`）+ 当前文件的上下文 + 跨文件的路径。
  assert.match(html, /L2/u)
  assert.match(html, /void a\(\) \{\}/u)
  assert.match(html, /L5/u)
  assert.match(html, /src\/B\.java/u)
  // 选中态：第 2 条 aria-selected=true 且带 is-active。
  assert.match(html, /aria-selected="false"/u)
  assert.match(html, /aria-selected="true"/u)
  assert.match(html, /class="dsh-files-symbol-item is-active"/u)
  assert.match(html, /↑↓ 选择 · Enter 跳转 · Esc 取消/u)
  assert.match(html, /2\/2/u, '提示里显示当前第几条 / 共几条')
  // 关闭按钮有可见 label。
  // 关闭按钮用平台图标 + 既有 locale 键（`common.close`；测试没装 locale → 兜底 zh）。
  assert.match(html, /aria-label="关闭"/u)
  assert.match(html, /left:12px/u)
  assert.match(html, /top:34px/u)
})

// ───────────────────── ④ 命令接线与降级文案 ─────────────────────

test('★ 语言服务端点判定：旧宿主没有 implementation 时判「不支持」，有端点时判支持', () => {
  const withEndpoint = { implementation: async () => [], definition: async () => [], references: async () => [] }
  assert.equal(locateEndpointAvailable(withEndpoint, 'implementation'), true)
  assert.equal(locateEndpointAvailable({ definition: async () => [] }, 'implementation'), false)
  assert.equal(locateEndpointAvailable({ definition: async () => [] }, 'references'), false)
})

test('★ 非 Java 编辑器 Ctrl+B：吃键并给提示（不再落到平台侧边栏）', () => {
  /** 造一个只够命令处理器用的假视图。 */
  const fakeView = () => {
    const state = EditorState.create({ doc: 'const a = 1\n', extensions: [java()] })
    return {
      state,
      focused: 0,
      dom: { isConnected: false },
      dispatch() {},
      focus() {
        this.focused += 1
      },
    }
  }
  const contextOf = (overrides) => ({
    sessionId: 's-1',
    path: 'a.ts',
    documentPath: 'a.ts',
    languageId: undefined,
    knownLanguage: false,
    navigation: false,
    outline: false,
    moveMember: false,
    onSave: undefined,
    ...overrides,
  })
  const view = fakeView()
  bindEditorKeymapContext(view, () => contextOf())
  assert.equal(commandOf('editor.gotoDeclaration').run(view), true, '非 Java 的 Ctrl+B 必须被吃掉')

  // Java 编辑器但服务/文档信息不可用：同样吃键，但提示的是「语言服务不可用」。
  const javaView = fakeView()
  bindEditorKeymapContext(javaView, () =>
    contextOf({ knownLanguage: true, path: 'A.java', documentPath: 'A.java', navigation: true }),
  )
  assert.equal(commandOf('editor.gotoDeclaration').run(javaView), true)
})

test('★ 键位没变、也不与既有键冲突（Ctrl+B / Ctrl+Alt+B 仍是模板里的那两条）', () => {
  assert.deepEqual(IDEA_TEMPLATE['editor.gotoDeclaration'], { code: 'KeyB', modifiers: ['primary'] })
  assert.deepEqual(IDEA_TEMPLATE['editor.gotoImplementation'], { code: 'KeyB', modifiers: ['primary', 'alt'] })
  const ids = EDITOR_COMMANDS.map((command) => command.id)
  for (const id of ['editor.gotoDeclaration', 'editor.gotoImplementation', 'editor.gotoReferences']) {
    assert.ok(ids.includes(id))
  }
})

test('★ 八套 locale 都有票 06 的新文案（列表标题/提示/用法/空态/非 Java/不支持）', () => {
  const keys = [
    'symbol.locations',
    'symbol.locationsHint',
    'symbol.usages',
    'symbol.usagesNone',
    'symbol.nonJavaDeclaration',
    'symbol.implementationUnsupported',
  ]
  const dictionaries = { zh, en, ja, es, fr, de, ru, pt }
  for (const [language, dictionary] of Object.entries(dictionaries)) {
    for (const key of keys) {
      assert.ok(Object.hasOwn(dictionary, key), `${language} 缺少 ${key}`)
      assert.ok(String(dictionary[key]).length > 0, `${language} 的 ${key} 是空串`)
    }
  }
})

// ───────────────────── ⑤ 宿主生命周期（注入渲染器） ─────────────────────

test('★ 位置列表宿主：关闭幂等、关闭后能再打开、打开新的会顶掉旧的', () => {
  /** 注入的假渲染器：记录 mount / update / unmount。 */
  const calls = { mounted: [], updated: 0, unmounted: 0 }
  const renderer = {
    mount(props) {
      calls.mounted.push(props)
      return {
        update(next) {
          calls.updated += 1
          calls.mounted[calls.mounted.length - 1] = next
        },
        unmount() {
          calls.unmounted += 1
        },
      }
    },
  }
  const host = createLocationChooserHost({
    renderer,
    measure: () => ({ left: 10, top: 20 }),
  })
  const view = {
    state: EditorState.create({ doc: 'x' }),
    dom: { isConnected: false, getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    focus() {},
  }
  /** 打开一次的参数。 */
  const open = () =>
    host.open({
      view,
      title: '选择要跳转的位置',
      hint: '↑↓ 选择',
      choices: [
        { path: 'src/A.java', line: 1, character: 0, uri: 'u', displayName: 'A.java', displayPath: 'src/A.java' },
        { path: 'src/B.java', line: 2, character: 0, uri: 'u', displayName: 'B.java', displayPath: 'src/B.java' },
      ],
      onSelect: () => undefined,
    })

  assert.equal(host.isOpen(), false)
  open()
  assert.equal(host.isOpen(), true)
  assert.equal(calls.mounted.length, 1)
  // 再打开：旧的先卸掉，新的挂上（同时只允许一个）。
  open()
  assert.equal(calls.unmounted, 1)
  assert.equal(calls.mounted.length, 2)
  // 关闭：幂等 —— 第二次 close 不应该再 unmount 一次。
  host.close()
  assert.equal(host.isOpen(), false)
  assert.equal(calls.unmounted, 2)
  host.close()
  assert.equal(calls.unmounted, 2, '关闭必须幂等')
  // 关闭后能正常再次打开。
  open()
  assert.equal(host.isOpen(), true)
  assert.equal(calls.mounted.length, 3)
  host.close()
})

// ───────────────────── ⑥ 多结果 → 真的打开列表（分派层） ─────────────────────

/** 造一个「够 locateAt 用」的假编辑器。 */
function fakeLocateView(doc = 'class A {\n  void a() {}\n}\n') {
  let state = EditorState.create({ doc })
  return {
    get state() {
      return state
    },
    dispatch(spec) {
      state = state.update(spec).state
    },
    focus() {},
    dom: {
      isConnected: true,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
      querySelector: () => null,
      append() {},
      isConnectedFlag: true,
    },
  }
}

/** 造一个假通用编辑器语言桥（别名，保持测试可读）。 */
function fakeLocateApi(options) {
  return fakeLanguageApi(options)
}

test('★ 多实现 → 调用位置列表；单结果不调用（分派层断言）', async () => {
  const view = fakeLocateView()
  const options = { sessionId: 's-1', path: 'src/A.java' }
  const position = { line: 0, character: 6 }
  const opened = []
  setLocationChooserOpener((chooserOptions) => {
    opened.push(chooserOptions)
    return () => undefined
  })
  try {
    // 多个实现：应当打开列表（choices > 1）。
    await installLanguageApi(fakeLocateApi({ implementation: [
      { uri: 'file:///w/src/A.java', path: 'src/A.java', line: 0, character: 0 },
      { uri: 'file:///w/src/B.java', path: 'src/B.java', line: 1, character: 0 },
    ] }))
    await locateAt(view, 'implementation', options, position)
    assert.equal(opened.length, 1, '多实现没有打开位置列表')
    assert.equal(opened[0].choices.length, 2)
    assert.equal(opened[0].title, '选择要跳转的位置')

    // 单个实现：直接跳，不弹列表。
    opened.length = 0
    await installLanguageApi(fakeLocateApi({ implementation: [
      { uri: 'file:///w/src/A.java', path: 'src/A.java', line: 0, character: 0 },
    ] }))
    await locateAt(view, 'implementation', options, position)
    assert.equal(opened.length, 0, '单结果不该弹列表')
  } finally {
    setLocationChooserOpener(undefined)
    await installLanguageApi(undefined)
  }
})

test('★ 服务端未声明 implementationProvider：不打开列表、不导航，给「不支持」分支', async () => {
  const view = fakeLocateView()
  const opened = []
  setLocationChooserOpener((chooserOptions) => {
    opened.push(chooserOptions)
    return () => undefined
  })
  try {
    await installLanguageApi(fakeLocateApi({
      supported: false,
      implementation: [
        { uri: 'file:///w/src/A.java', path: 'src/A.java', line: 0, character: 0 },
        { uri: 'file:///w/src/B.java', path: 'src/B.java', line: 1, character: 0 },
      ],
    }))
    await locateAt(view, 'implementation', { sessionId: 's-1', path: 'src/A.java' }, { line: 0, character: 6 })
    assert.equal(opened.length, 0, '不支持时不该弹列表（应走可读「不支持」提示）')
  } finally {
    setLocationChooserOpener(undefined)
    await installLanguageApi(undefined)
  }
})

// ───────────────────── ⑦ 「没有实现」vs「语言服务不支持」（能力链） ─────────────────────

test('★ 转到实现：能力位 + 握手矩阵都成立才走端点（否则「不支持」提示，不弹列表）', async () => {
  const view = fakeLocateView()
  const opened = []
  setLocationChooserOpener((chooserOptions) => {
    opened.push(chooserOptions)
    return () => undefined
  })
  try {
    // 握手没声明 implementationProvider → 「不支持」分支（不弹列表、不导航）。
    await installLanguageApi(fakeLanguageApi({ supported: false, implementation: [location(), location()] }))
    await locateAt(view, 'implementation', { sessionId: 's-1', path: 'src/A.java' }, { line: 0, character: 6 })
    assert.equal(opened.length, 0, '服务端没声明 → 不该弹列表')

    // 能力位与握手都支持 → 多结果弹列表。
    await installLanguageApi(fakeLanguageApi({ implementation: [location(), location({ path: 'src/B.java' })] }))
    await locateAt(view, 'implementation', { sessionId: 's-1', path: 'src/A.java' }, { line: 0, character: 6 })
    assert.equal(opened.length, 1, '支持时应弹列表')
  } finally {
    setLocationChooserOpener(undefined)
    await installLanguageApi(undefined)
  }
})
