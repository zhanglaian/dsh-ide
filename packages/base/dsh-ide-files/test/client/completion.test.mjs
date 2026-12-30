/**
 * 票 03 + 票 04 + 票 07 回归 / 0.8 A1：**编辑器补全**的纯逻辑与请求源
 * （`editor/completion.ts` + `editor/completion-extension.ts`）。
 *
 * 验收口径（票面）：
 * 1. 触发判定：显式（`Ctrl+Space`）总是触发 / `.`、`:` 空前缀 / 标识符前缀 ≥2；
 * 2. 结果规整：服务端顺序 + 前缀/包含过滤（`filterText` 优先）+ label 去重 +
 *    上限 500 + `detail`/`sortText`/kind→type 透传；
 * 3. 插入（03 简单插入 + 04 多编辑事务）：无 textEdit 时 `insertText ?? label` 在
 *    from..to 替换；有 textEdit 时按 LSP 精确区间替换，`additionalTextEdits`
 *    （自动 import）与主编辑放进**同一个事务**，光标落在主插入末尾；附加编辑
 *    非法/冲突逐条丢弃、保留主插入并写 console.warn（见「票 04」小节）；
 * 4. 请求源：能力位 / 语言服务 / 桥三道闸门**请求时现取**；`AbortSignal` 传进桥；
 *    失败 / 不支持 / 空结果 → `null`（安静）；语言表晚就绪 / 桥重装后仍能工作；
 *    **续写豁免**：弹窗打开后打第 1 个字符（前缀暂时 <2）仍要继续请求，否则
 *    CodeMirror 会把 null 当成没有候选而关掉弹窗（Lead 复查发现的核心缺陷）；
 * 5. 扩展装配：`autocompletion` + `Ctrl-Space`/`Tab` 显式绑定能塞进 `EditorState`，
 *    初始 `completionStatus` 为 null（不挂 EditorView —— 真实弹窗归票 08 GUI 验收）。
 *
 * 跑法：`npm test`（脚本先 build，再编译 client 到 `.scratch/client/`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { CompletionContext, completionStatus, pickedCompletion } from '@codemirror/autocomplete'
import { keymap } from '@codemirror/view'
import { installDom } from './dom.mjs'
import {
  clearLanguageWorld,
  descriptorOf,
  featureOk,
  installFeatureBridge,
  installLanguageWorld,
  providersOfDescriptor,
} from './v2-language-world.mjs'

installDom()

const completion = await import('../../.scratch/client/client/editor/completion.js')
const extension = await import('../../.scratch/client/client/editor/completion-extension.js')

/** 全能力位（假语言 `probe`；补全打开）。 */
const ALL_CAPABILITIES = {
  navigation: true,
  references: true,
  structure: true,
  diagnostics: true,
  runAnchors: false,
  hover: true,
  completion: true,
  declaration: true,
  typeDefinition: true,
  workspaceSymbols: true,
}

/** 一条语言描述（默认：`.probe` + 全能力位 + 有语言服务）。 */
function descriptor(overrides = {}) {
  return {
    languageId: 'probe',
    extensions: ['.probe'],
    capabilities: { ...ALL_CAPABILITIES },
    hasLanguageService: true,
    ...overrides,
  }
}

/** 一条候选（线形 DTO；与 shared `EditorCompletionItem` 同形）。 */
function item(overrides = {}) {
  return { label: 'abc', ...overrides }
}

/**
 * 造一个假 v2 Feature 桥：记录 `completion` 请求，返回 v2 CompletionList。
 *
 * @param options - `languages` 旧描述列表；`completion` 返回旧候选数组（null/undefined 容忍）。
 * @returns `{ bridge, calls }`；calls 里每条是 v2 Feature 请求参数。
 */
function fakeBridge({ languages = [descriptor()], completion: complete = async () => [] } = {}) {
  const calls = []
  const bridge = {
    languages,
    async requestFeature(params) {
      if (params.feature !== 'completion') return undefined
      calls.push(params)
      const items = await complete(params)
      if (items === undefined) return undefined
      return featureOk('completion', { isIncomplete: false, items: items ?? [] })
    },
  }
  return { bridge, calls, languages }
}

/** 装 v2 注册表 + provider 目录 + Feature 桥。 */
async function install(bridge, languages = bridge.languages ?? [descriptor()]) {
  await installLanguageWorld({
    descriptors: languages.map((item) =>
      descriptorOf(item.languageId, item.extensions),
    ),
    providers: languages.flatMap((item) => providersOfDescriptor(item)),
  })
  installFeatureBridge(bridge)
}

/** 每个用例后卸桥 / 注册表 / provider 快照。 */
test.afterEach(async () => {
  await clearLanguageWorld()
})

/**
 * 造一个 source 并驱动一次（不建 EditorView）。
 *
 * @param doc - 文档文本。
 * @param pos - 光标位置。
 * @param explicit - 是否显式唤出。
 * @param handle - 可复用的 source 句柄（省略时按 `src/main.probe` 新建）。
 * @returns `{ context, result }`。
 */
async function query(doc, pos, explicit, handle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })) {
  const context = new CompletionContext(EditorState.create({ doc }), pos, explicit)
  const result = await handle.source(context)
  return { context, result }
}

// ───────────────────────────── 触发判定 ─────────────────────────────

test('★ 触发判定：`.`/`:` 空前缀、标识符前缀 ≥2、显式总是触发、其余 null', () => {
  const state = (doc) => EditorState.create({ doc })
  const trigger = (doc, pos, explicit = false) => completion.completionTriggerAt(state(doc), pos, explicit)

  // 标识符前缀（含 `$` / 数字 / 大小写）。
  assert.deepEqual(trigger('foo.ba', 6), { from: 4, to: 6, prefix: 'ba' })
  assert.deepEqual(trigger('foo.b$r', 7), { from: 4, to: 7, prefix: 'b$r' })
  assert.deepEqual(trigger('a1', 2), { from: 0, to: 2, prefix: 'a1' })
  // 前缀太短：不自动触发。
  assert.equal(trigger('a', 1), undefined)
  assert.equal(trigger('  x', 3), undefined, '空白后的单字母不触发')
  assert.equal(trigger('', 0), undefined)

  // 成员访问字符：`.` / `:` 之后空前缀立即触发（替换区间就是光标处）。
  assert.deepEqual(trigger('foo.', 4), { from: 4, to: 4, prefix: '' })
  assert.deepEqual(trigger('const a:', 8), { from: 8, to: 8, prefix: '' })
  assert.deepEqual(trigger('foo.bar:', 8), { from: 8, to: 8, prefix: '' })

  // 显式（Ctrl-Space）总是触发：包括光标前没有前缀。
  assert.deepEqual(trigger('foo.', 4, true), { from: 4, to: 4, prefix: '' })
  assert.deepEqual(trigger('  ', 2, true), { from: 2, to: 2, prefix: '' })
  assert.deepEqual(trigger('foo.ba', 6, true), { from: 4, to: 6, prefix: 'ba' })
  assert.deepEqual(trigger('', 0, true), { from: 0, to: 0, prefix: '' })

  // 触发间隔常量：150ms（交给 activateOnTypingDelay）。
  assert.equal(completion.AUTO_TRIGGER_MIN_PREFIX, 2)
  assert.equal(completion.AUTO_TRIGGER_DELAY_MS, 150)
})

test('★ 续写判定（纯函数）：同一词、前缀严格变长才放行；冷启动/空格/换词都不放行', () => {
  const state = (doc) => EditorState.create({ doc })
  // completionPrefixAt：光标前的标识符前缀（文档位置 + 文本）。
  assert.deepEqual(completion.completionPrefixAt(state('foo.ba'), 6), { from: 4, prefix: 'ba' })
  assert.deepEqual(completion.completionPrefixAt(state('foo.'), 4), { from: 4, prefix: '' })
  assert.deepEqual(completion.completionPrefixAt(state('foo.b'), 5), { from: 4, prefix: 'b' })

  const last = (from, prefix) => ({ from, prefix })
  const current = (from, prefix) => ({ from, prefix })
  // 续写：上次成功（含空前缀）→ 同一个词多打了字符 → 放行。
  assert.equal(completion.isCompletionContinuation(undefined, current(4, 'b')), false, '冷启动 1 字符不算续写')
  assert.equal(completion.isCompletionContinuation(last(4, ''), current(4, 'b')), true, '. 触发后打第 1 个字符')
  assert.equal(completion.isCompletionContinuation(last(4, 'b'), current(4, 'ba')), true)
  // 不放行：没变长 / 前缀不延伸 / 跑到别的词（from 变了）/ 空格或标点后。
  assert.equal(completion.isCompletionContinuation(last(4, 'b'), current(4, 'b')), false)
  assert.equal(completion.isCompletionContinuation(last(4, 'ba'), current(4, 'bx')), false)
  assert.equal(completion.isCompletionContinuation(last(4, 'b'), current(5, 'ba')), false)
  assert.equal(completion.isCompletionContinuation(last(4, ''), current(6, 'b')), false, '空格/标点后 from 变了')
})

// ─────────────────────────── 结果规整 / 过滤 ───────────────────────────

test('★ 过滤：前缀或包含都算命中、大小写不敏感、filterText 优先、保持服务端顺序', () => {
  const items = [
    item({ label: 'bar' }),
    item({ label: 'Bazooka' }),
    item({ label: 'foobar' }), // 仅包含 ba → 命中
    item({ label: 'qux' }),
    item({ label: 'display', filterText: 'internal-bacon' }), // 用 filterText 匹配
    item({ label: 'nope', filterText: 'zzz' }),
  ]
  const selected = completion.selectCompletionItems(items, 'BA')
  assert.deepEqual(selected.map((entry) => entry.label), ['bar', 'Bazooka', 'foobar', 'display'])
  // 顺序 = 服务端顺序（不是按匹配质量/字母序）。
  assert.deepEqual(
    completion.selectCompletionItems([item({ label: 'z' }), item({ label: 'a' })], '').map((entry) => entry.label),
    ['z', 'a'],
  )
  // filterText 是空串 / 省略 → 用 label。
  assert.deepEqual(
    completion.selectCompletionItems([item({ label: 'abc', filterText: '' })], 'ab').map((entry) => entry.label),
    ['abc'],
  )
  // 空前缀 = 全部（上限内）。
  assert.equal(completion.selectCompletionItems(items, '').length, items.length)
})

test('★ 去重：同 label 只保留服务端顺序第一条；上限 500 条', () => {
  const duplicated = [
    item({ label: 'dup', detail: 'first' }),
    item({ label: 'dup', detail: 'second' }),
    item({ label: 'other' }),
  ]
  const selected = completion.selectCompletionItems(duplicated, '')
  assert.deepEqual(selected.map((entry) => entry.label), ['dup', 'other'])
  assert.equal(selected[0].detail, 'first')

  const many = Array.from({ length: 620 }, (_, index) => item({ label: `candidate-${String(index).padStart(3, '0')}` }))
  const capped = completion.selectCompletionItems(many, 'candidate-')
  assert.equal(capped.length, 500)
  assert.equal(capped[0].label, 'candidate-000')
  assert.equal(capped[499].label, 'candidate-499', '保留服务端顺序里的前 500 条')
  assert.equal(completion.COMPLETION_LIMIT, 500)
})

test('★ kind → CodeMirror type 映射（LSP CompletionItemKind）', () => {
  assert.equal(completion.completionTypeOfKind(1), 'text')
  assert.equal(completion.completionTypeOfKind(2), 'method')
  assert.equal(completion.completionTypeOfKind(3), 'function')
  assert.equal(completion.completionTypeOfKind(4), 'function')
  assert.equal(completion.completionTypeOfKind(5), 'property')
  assert.equal(completion.completionTypeOfKind(6), 'variable')
  assert.equal(completion.completionTypeOfKind(7), 'class')
  assert.equal(completion.completionTypeOfKind(8), 'interface')
  assert.equal(completion.completionTypeOfKind(9), 'namespace')
  assert.equal(completion.completionTypeOfKind(10), 'property')
  assert.equal(completion.completionTypeOfKind(13), 'enum')
  assert.equal(completion.completionTypeOfKind(14), 'keyword')
  assert.equal(completion.completionTypeOfKind(21), 'constant')
  assert.equal(completion.completionTypeOfKind(25), 'type')
  assert.equal(completion.completionTypeOfKind(undefined), undefined)
  assert.equal(completion.completionTypeOfKind(999), undefined, '未知 kind 不画图标')
})

// ─────────────────────────── 插入 / 结果映射 ───────────────────────────

test('★ 主插入：insertText 优先、缺省用 label；from..to 原样；04 的扩展缝形状稳定', () => {
  assert.deepEqual(completion.completionInsertionOf(item({ label: 'abc' }), 3, 5), {
    from: 3,
    to: 5,
    insertText: 'abc',
  })
  assert.deepEqual(
    completion.completionInsertionOf(item({ label: 'abc', insertText: 'abc()' }), 3, 5),
    { from: 3, to: 5, insertText: 'abc()' },
  )

  const option = completion.completionOptionOf(
    item({ label: 'abc', insertText: 'abc()', detail: '(method) abc(): void', kind: 2, sortText: '0001' }),
    4,
    7,
  )
  assert.equal(option.label, 'abc')
  assert.equal(typeof option.apply, 'function', '04 起 apply 是函数：主编辑 + 附加编辑走同一个事务')
  assert.equal(option.detail, '(method) abc(): void')
  assert.equal(option.type, 'method')
  assert.equal(option.sortText, '0001')
  assert.equal(option.info, undefined, '03 不造 info 弹层')
})

test('★ snippet 候选：展开 LSP 占位符，光标/选区落到首个占位符，纯文本 ${...} 不展开', () => {
  const soutState = EditorState.create({ doc: 'sout' })
  const soutItem = item({
    label: 'sout',
    kind: 15,
    insertTextFormat: 'snippet',
    textEdit: editAt({ line: 0, character: 0 }, { line: 0, character: 4 }, 'System.out.println(${0});'),
  })
  const soutEdits = completion.completionEditsOf(soutState, soutItem, 0, 4)
  assert.deepEqual(soutEdits.changes, [{ from: 0, to: 4, insert: 'System.out.println();' }])
  assert.equal(soutEdits.cursor, 19, '光标在括号内，而不是 ${0} 或分号后')
  assert.equal(soutEdits.selectionEnd, undefined)
  const soutApplied = applyOption(completion.completionOptionOf(soutItem, 0, 4), soutState, 0, 4).state
  assert.equal(soutApplied.doc.toString(), 'System.out.println();')
  assert.equal(soutApplied.selection.main.head, 19)

  const ifState = EditorState.create({ doc: 'if' })
  const ifItem = item({
    label: 'if',
    kind: 15,
    insertTextFormat: 'snippet',
    textEdit: editAt(
      { line: 0, character: 0 },
      { line: 0, character: 2 },
      'if (${1:condition}) {\n\t$TM_SELECTED_TEXT${0}\n}',
    ),
  })
  const ifApplied = applyOption(completion.completionOptionOf(ifItem, 0, 2), ifState, 0, 2).state
  assert.equal(ifApplied.doc.toString(), 'if (condition) {\n\t\n}')
  assert.equal(ifApplied.doc.toString().includes('${'), false, '占位符语法不再原样残留')
  assert.equal(ifApplied.doc.toString().includes('$TM_SELECTED_TEXT'), false)
  assert.equal(ifApplied.selection.main.from, 4)
  assert.equal(ifApplied.selection.main.to, 13)
  assert.equal(ifApplied.sliceDoc(ifApplied.selection.main.from, ifApplied.selection.main.to), 'condition')

  // 回退到 insertText（无 textEdit）时同样展开；没有插值的纯文本候选不得二次解释 `${...}`。
  const fallback = completion.completionEditsOf(
    soutState,
    item({ label: 'println', insertTextFormat: 'snippet', insertText: 'println(${1:value});' }),
    0,
    4,
  )
  assert.equal(fallback.changes[0].insert, 'println(value);')
  assert.equal(fallback.cursor, 8)
  assert.equal(fallback.selectionEnd, 13)
  const plain = completion.completionEditsOf(
    soutState,
    item({ label: 'literal', insertTextFormat: 'plainText', insertText: 'foo(${0})' }),
    0,
    4,
  )
  assert.equal(plain.changes[0].insert, 'foo(${0})')
  assert.equal(plain.cursor, 9)

  // 同事务的附加编辑在主插入之前时，光标与占位符选区一起平移。
  const shiftedState = EditorState.create({ doc: 'x\nsout' })
  const shifted = completion.completionEditsOf(
    shiftedState,
    item({
      label: 'sout',
      insertTextFormat: 'snippet',
      textEdit: editAt({ line: 1, character: 0 }, { line: 1, character: 4 }, 'System.out.println(${1:msg});'),
      additionalTextEdits: [editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, '// a\n')],
    }),
    0,
    4,
  )
  assert.equal(shifted.cursor, 2 + 5 + 19, '原主编辑起点 2 + 前置附加编辑长度 5 + 占位符偏移 19')
  assert.equal(shifted.selectionEnd, 2 + 5 + 22)
  const shiftedApplied = shiftedState.update({
    changes: shifted.changes,
    selection: { anchor: shifted.cursor, head: shifted.selectionEnd },
  }).state
  assert.equal(shiftedApplied.doc.toString(), '// a\nx\nSystem.out.println(msg);')
  assert.equal(shiftedApplied.sliceDoc(shiftedApplied.selection.main.from, shiftedApplied.selection.main.to), 'msg')
})

test('★ 无参方法/构造器补全：没有占位符时也把光标放进尾部空括号', () => {
  const state = EditorState.create({ doc: 'lab' })
  const methodItem = item({
    label: 'label() : String',
    kind: 2,
    insertTextFormat: 'snippet',
    textEdit: editAt({ line: 0, character: 0 }, { line: 0, character: 3 }, 'label()'),
  })
  const methodApplied = applyOption(completion.completionOptionOf(methodItem, 0, 3), state, 0, 3).state
  assert.equal(methodApplied.doc.toString(), 'label()')
  assert.equal(methodApplied.selection.main.head, 6, '光标在 label(|) 的括号内')
  assert.equal(methodApplied.selection.main.empty, true)

  const ctor = completion.completionEditsOf(
    EditorState.create({ doc: 'new Ap' }),
    item({
      label: 'App()',
      kind: 4,
      insertTextFormat: 'plainText',
      insertText: 'App()',
    }),
    4,
    6,
  )
  assert.equal(ctor.changes[0].insert, 'App()')
  assert.equal(ctor.cursor, 4 + 4, '构造器无占位符同样落在括号内')

  // 已经有占位符（带参数方法）时不覆盖占位符光标/选区。
  const withPlaceholder = completion.completionEditsOf(
    state,
    item({
      label: 'add(int a, int b) : int',
      kind: 2,
      insertTextFormat: 'snippet',
      textEdit: editAt({ line: 0, character: 0 }, { line: 0, character: 3 }, 'add(${1:a}, ${2:b})'),
    }),
    0,
    3,
  )
  assert.equal(withPlaceholder.changes[0].insert, 'add(a, b)')
  assert.equal(withPlaceholder.cursor, 4)
  assert.equal(withPlaceholder.selectionEnd, 5)

  // 非 callable kind（普通 snippet/文本）不套用这个兜底。
  const nonCallable = completion.completionEditsOf(
    state,
    item({ label: 'literal', kind: 15, insertTextFormat: 'plainText', insertText: 'foo()' }),
    0,
    3,
  )
  assert.equal(nonCallable.cursor, 5, '非方法候选保持原样落末尾')
})

test('★ 结果组装：from/to = 触发区间；空候选 → null；filter:false 保留自定义过滤/顺序', () => {
  const trigger = { from: 4, to: 6, prefix: 'ba' }
  const result = completion.completionResultOf(trigger, [
    item({ label: 'bar', kind: 6 }),
    item({ label: 'baz', insertText: 'baz()', kind: 3 }),
    item({ label: 'qux' }),
  ])
  assert.equal(result.from, 4)
  assert.equal(result.to, 6)
  assert.deepEqual(result.options.map((option) => option.label), ['bar', 'baz'])
  assert.equal(typeof result.options[1].apply, 'function')
  assert.equal(result.options[0].type, 'variable')
  /*
   * 必须显式关掉 CodeMirror 内置过滤：过滤/去重/上限/顺序都已由纯函数算好，
   * 再让内置匹配器跑一遍会按匹配分重排（破坏服务端顺序）、filterStrict 还会丢掉
   * 「仅包含」的候选。
   */
  assert.equal(result.filter, false)

  assert.equal(completion.completionResultOf(trigger, []), null)
  assert.equal(completion.completionResultOf(trigger, [item({ label: 'qux' })]), null, '过滤后为空 = 不弹窗')
})

// ─────────────────── 票 04：textEdit + additionalTextEdits 同一个事务 ───────────────────
//
// 验收口径（票面）：
// 1. `textEdit` 是**唯一主编辑**（LSP 0-based line/character → 文档偏移，精确替换区间）；
//    缺失/非法时回退 03 的简单插入（候选不丢）；
// 2. `additionalTextEdits`（自动 import）与主编辑放进**同一个事务**：一起 dispatch，
//    原始文档坐标（CodeMirror 按区间应用，不互相漂移），光标落在主插入末尾；
// 3. 附加编辑越界/非法/与主编辑重叠/彼此重叠/同一替换区间 → 逐条丢弃、保留主插入、
//    写 `console.warn('[dsh-ide-files] …')`，不抛、不弹窗；
// 4. `apply` 只负责 dispatch：这里用假 view 驱动（不挂载 `EditorView`，真实插入 UI
//    归票 08 GUI 人工验收）。
//
// 注：本组 fixture 与真实 `typescript-language-server` 6.1 `completionItem/resolve`
// 后的形状同形（`textEdit` 主编辑 + `additionalTextEdits` import）；真实 tsserver 的
// 供给证据/负结果见 `packages/languages/dsh-ide-lang-typescript/test/real-tsserver-smoke.test.mjs`。

/** 造一条 LSP `TextEdit`（0-based line/character，半开区间；与共享 DTO 同形）。 */
function editAt(start, end, newText) {
  return { range: { start, end }, newText }
}

/**
 * 用假 view 驱动一个候选的 `apply`（**不挂载 EditorView**：apply 只用
 * `view.state` / `view.dispatch`）。
 *
 * @param option - `completionOptionOf` 造的候选。
 * @param state - 应用前的编辑器状态。
 * @param from - CodeMirror 传给 apply 的当前替换区间起点。
 * @param to - 当前替换区间终点。
 * @returns `{ spec, transaction, state }`；spec 是 apply dispatch 的唯一事务描述。
 */
function applyOption(option, state, from, to) {
  const specs = []
  const view = {
    state,
    dispatch(spec) {
      specs.push(spec)
    },
  }
  option.apply(view, option, from, to)
  assert.equal(specs.length, 1, 'apply 必须只发一个事务（主编辑 + 附加编辑在同一个事务里）')
  const transaction = state.update(specs[0])
  return { spec: specs[0], transaction, state: transaction.state }
}

/**
 * 在 stub 掉 `console.warn` 的情况下跑 `fn`。
 * @param {() => unknown} fn - 待测动作。
 * @returns `{ value, warnings }`；warnings 是每条警告的实参数组。
 */
function withWarnings(fn) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => {
    warnings.push(args)
  }
  try {
    return { value: fn(), warnings }
  } finally {
    console.warn = original
  }
}

test('★ 票 04：无 textEdit → 回退简单插入；空/缺省 additionalTextEdits = 只有主编辑', () => {
  const doc = 'const value = ori\n'
  const state = EditorState.create({ doc })
  const from = doc.indexOf('ori')

  // 只有 label：在触发区间 [from, to) 上替换，光标在插入末尾。
  const plain = completion.completionEditsOf(state, item({ label: 'origin' }), from, from + 3)
  assert.deepEqual(plain.changes, [{ from, to: from + 3, insert: 'origin' }])
  assert.equal(plain.cursor, from + 'origin'.length)
  assert.equal(plain.mainEdit, 'insertion')
  assert.equal(plain.mainTextEditDropped, false)
  assert.deepEqual(plain.dropped, [])

  // insertText 优先于 label。
  const withInsertText = completion.completionEditsOf(
    state,
    item({ label: 'origin', insertText: 'origin()' }),
    from,
    from + 3,
  )
  assert.deepEqual(withInsertText.changes, [{ from, to: from + 3, insert: 'origin()' }])
  assert.equal(withInsertText.cursor, from + 'origin()'.length)

  // 空数组 / 缺省：只有主编辑，不产生丢弃记录；直接用 state.update 应用后光标正确。
  const empty = completion.completionEditsOf(state, item({ label: 'origin', additionalTextEdits: [] }), from, from + 3)
  assert.deepEqual(empty, completion.completionEditsOf(state, item({ label: 'origin' }), from, from + 3))
  const applied = state.update({ changes: empty.changes, selection: { anchor: empty.cursor } }).state
  assert.equal(applied.doc.toString(), 'const value = origin\n')
  assert.equal(applied.selection.main.head, empty.cursor)
})

test('★ 票 04：textEdit 精确区间是唯一主编辑（含光标在词中间、替换范围比前缀长）', () => {
  // 用户只输入了 `ori`（触发区间 14..17），服务端 textEdit 要替换整个 `originValue`（14..25）。
  const doc = 'const value = originValue\n'
  const state = EditorState.create({ doc })
  const prefixFrom = doc.indexOf('ori')
  assert.equal(doc.slice(14, 25), 'originValue')
  const payload = item({
    label: 'origin',
    textEdit: editAt({ line: 0, character: 14 }, { line: 0, character: 25 }, 'origin'),
  })
  const edits = completion.completionEditsOf(state, payload, prefixFrom, prefixFrom + 3)
  assert.deepEqual(edits.changes, [{ from: 14, to: 25, insert: 'origin' }])
  assert.equal(edits.mainEdit, 'textEdit')
  assert.equal(edits.mainTextEditDropped, false)
  assert.deepEqual(edits.dropped, [])
  assert.equal(edits.cursor, 14 + 'origin'.length)

  const applied = state.update({ changes: edits.changes, selection: { anchor: edits.cursor } }).state
  assert.equal(applied.doc.toString(), 'const value = origin\n', '精确替换整个词，而不只是用户已输入的前缀')
  assert.equal(applied.selection.main.head, edits.cursor, '光标落在主插入末尾')
  assert.equal(applied.doc.sliceString(edits.cursor - 'origin'.length, edits.cursor), 'origin')

  // 多行文档：line/character 换算按绝对文档偏移（行首 + 列），不是全文件字符下标。
  const multi = 'const head = 1\nconst tail = ori\n'
  const multiState = EditorState.create({ doc: multi })
  const line1 = multi.split('\n')[1]
  const column = line1.indexOf('ori')
  const multiPayload = item({
    label: 'origin',
    textEdit: editAt({ line: 1, character: column }, { line: 1, character: column + 3 }, 'origin'),
  })
  const multiEdits = completion.completionEditsOf(
    multiState,
    multiPayload,
    multi.indexOf('ori'),
    multi.indexOf('ori') + 3,
  )
  const multiApplied = multiState.update({ changes: multiEdits.changes, selection: { anchor: multiEdits.cursor } }).state
  assert.equal(multiApplied.doc.toString(), 'const head = 1\nconst tail = origin\n')
})

test('★ 票 04：textEdit + 1 条 import 附加编辑 → 同一个事务、最终文本含 import、光标在主插入末尾', () => {
  // 与真实 TLS `completionItem/resolve` 后的自动 import 形状同形。
  const doc = 'const x = ori\n'
  const state = EditorState.create({ doc })
  const from = doc.indexOf('ori')
  const importText = "import { origin } from './a'\n"
  const payload = item({
    label: 'origin',
    detail: './a',
    textEdit: editAt({ line: 0, character: from }, { line: 0, character: from + 3 }, 'origin'),
    additionalTextEdits: [editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, importText)],
  })
  const option = completion.completionOptionOf(payload, from, from + 3)
  const { value: applied, warnings } = withWarnings(() => applyOption(option, state, from, from + 3))

  // 合法路径不写日志。
  assert.deepEqual(warnings, [])
  // 单事务：主编辑 + import 一起 dispatch，并带 pickedCompletion 注解 / userEvent。
  const optionEdits = completion.completionEditsOf(state, payload, from, from + 3)
  assert.deepEqual(
    optionEdits.changes.map((change) => change.from),
    [from, 0],
    '原始文档坐标；倒序排列只为可读/确定性',
  )
  assert.equal(applied.transaction.annotation(pickedCompletion), option, '函数 apply 必须自己带 pickedCompletion 注解')
  assert.equal(applied.transaction.isUserEvent('input.complete'), true)
  assert.equal(applied.state.doc.toString(), `${importText}const x = origin\n`)

  // 光标在主插入末尾：import 插在它前面时，anchor 要算上前面附加编辑的长度。
  assert.equal(optionEdits.cursor, importText.length + from + 'origin'.length)
  assert.equal(applied.state.selection.main.head, optionEdits.cursor)
  assert.equal(
    applied.state.doc.sliceString(applied.state.selection.main.head - 'origin'.length, applied.state.selection.main.head),
    'origin',
    '光标紧跟插入的名字，不落在 import 行或文件头',
  )
})

test('★ 票 04：多条附加编辑全部进同一事务（原始文档坐标、倒序排列、光标只受主编辑之前编辑影响）', () => {
  const doc = 'const x = ori\nexport {}\n'
  const state = EditorState.create({ doc })
  const from = doc.indexOf('ori')
  const importText = "import { origin } from './a'\n"
  const tailText = '// tail\n'
  const payload = item({
    label: 'origin',
    textEdit: editAt({ line: 0, character: from }, { line: 0, character: from + 3 }, 'origin'),
    additionalTextEdits: [
      editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, importText),
      editAt({ line: 2, character: 0 }, { line: 2, character: 0 }, tailText),
    ],
  })
  const edits = completion.completionEditsOf(state, payload, from, from + 3)
  assert.deepEqual(edits.dropped, [])
  assert.deepEqual(
    edits.changes.map((change) => [change.from, change.to, change.insert]),
    [
      [doc.length, doc.length, tailText],
      [from, from + 3, 'origin'],
      [0, 0, importText],
    ],
    '倒序：尾部插入 → 主编辑 → 文件头 import',
  )
  const applied = state.update({ changes: edits.changes, selection: { anchor: edits.cursor } }).state
  assert.equal(applied.doc.toString(), `${importText}const x = origin\nexport {}\n${tailText}`)
  assert.equal(applied.selection.main.head, importText.length + from + 'origin'.length)
})

test('★ 票 07（票 04 回归）：零宽主编辑（`.` 触发 / 空前缀唤出）光标只 + 插入长度、dispatch 不抛', () => {
  /*
   * 真实路径：TS/JS（TLS 不给 textEdit）与 Python（pyright 不给 textEdit）的成员
   * 补全都靠 `.` 触发 —— 触发区间 from === to（零宽纯插入）。票 04 的公式
   * `mapPos(from, 1) + insert.length` 在零宽纯插入下会把插入长度算两遍：光标跑到
   * 两倍位置（行尾文本够长时粘错位置；不够长时 dispatch 直接抛
   * `RangeError: Selection points outside of document`，候选根本插不进去）。
   * 票 07 改成左关联 `mapPos(from, -1)`：纯插入映射到插入起点、替换区间仍映射到
   * 替换起点，两种主编辑形状都只算一遍。
   */
  // ① `.` 触发（行中间）：光标落在插入的名字末尾，而不是行尾。
  const mid = EditorState.create({ doc: 'foo.bar' })
  const midEdits = completion.completionEditsOf(mid, item({ label: 'baz' }), 4, 4)
  assert.deepEqual(midEdits.changes, [{ from: 4, to: 4, insert: 'baz' }])
  assert.equal(midEdits.cursor, 7, '光标 = 插入点 + 插入长度（只算一遍）')
  const midApplied = mid.update({ changes: midEdits.changes, selection: { anchor: midEdits.cursor } }).state
  assert.equal(midApplied.doc.toString(), 'foo.bazbar')
  assert.equal(midApplied.selection.main.head, 7)

  // ② 文档末尾 `.` 触发（Python `s.` 的典型场景）：旧公式光标越界 → dispatch 抛。
  const tail = EditorState.create({ doc: 's.' })
  const tailEdits = completion.completionEditsOf(tail, item({ label: 'upper' }), 2, 2)
  assert.equal(tailEdits.cursor, 7)
  const tailApplied = tail.update({ changes: tailEdits.changes, selection: { anchor: tailEdits.cursor } }).state
  assert.equal(tailApplied.doc.toString(), 's.upper')
  assert.equal(tailApplied.selection.main.head, 7)
  // 走 apply 的假 view（内部 state.update）：旧公式在这里就会抛 RangeError。
  const tailOption = completion.completionOptionOf(item({ label: 'upper' }), 2, 2)
  const tailApply = applyOption(tailOption, tail, 2, 2)
  assert.equal(tailApply.state.doc.toString(), 's.upper')
  assert.equal(tailApply.state.selection.main.head, 7)

  // ③ 纯插入 textEdit（服务端给零宽区间）同样只算一遍。
  const zero = EditorState.create({ doc: 'x = \n' })
  const zeroEdits = completion.completionEditsOf(
    zero,
    item({ label: 'origin', textEdit: editAt({ line: 0, character: 4 }, { line: 0, character: 4 }, 'origin') }),
    4,
    4,
  )
  assert.equal(zeroEdits.mainEdit, 'textEdit')
  assert.equal(zeroEdits.cursor, 10)
  const zeroApplied = zero.update({ changes: zeroEdits.changes, selection: { anchor: zeroEdits.cursor } }).state
  assert.equal(zeroApplied.doc.toString(), 'x = origin\n')
  assert.equal(zeroApplied.selection.main.head, 10)

  // ④ 零宽主编辑 + 主编辑之前的 import：附加编辑长度算进光标、主插入只算一遍。
  const head = EditorState.create({ doc: 's.' })
  const importText = 'import os\n'
  const imported = completion.completionEditsOf(
    head,
    item({
      label: 'upper',
      additionalTextEdits: [editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, importText)],
    }),
    2,
    2,
  )
  assert.deepEqual(imported.dropped, [])
  assert.equal(imported.cursor, importText.length + 2 + 'upper'.length)
  const importedApplied = head.update({ changes: imported.changes, selection: { anchor: imported.cursor } }).state
  assert.equal(importedApplied.doc.toString(), `${importText}s.upper`)
  assert.equal(importedApplied.selection.main.head, importedApplied.doc.length)

  // ⑤ 真实 jdtls 的 import 形状是**多行替换区间**（不是零宽插入）：零宽主编辑
  // 跨过它映射时仍只 + 一次主插入长度（票 06 的真实载荷 `\n\nimport …;\n\n`）。
  const java = EditorState.create({ doc: 'p\n\ns.' })
  const importEdit = editAt({ line: 0, character: 1 }, { line: 2, character: 0 }, '\n\nimport os;\n\n')
  const javaEdits = completion.completionEditsOf(
    java,
    item({ label: 'upper', additionalTextEdits: [importEdit] }),
    6,
    6,
  )
  assert.deepEqual(javaEdits.dropped, [])
  const javaApplied = java.update({ changes: javaEdits.changes, selection: { anchor: javaEdits.cursor } }).state
  assert.equal(javaApplied.doc.toString(), `p${importEdit.newText}s.upper`)
  assert.equal(javaApplied.selection.main.head, javaApplied.doc.length, '光标在插入的名字末尾（跨过前面的 import 替换区间）')
  assert.equal(javaEdits.cursor, javaApplied.doc.length)
})

test('★ 票 04：附加编辑越界/非法 → 逐条丢弃（主插入保留）；能留的照常应用', () => {
  const doc = 'const x = ori\nconst y = 1\n'
  const state = EditorState.create({ doc })
  const from = doc.indexOf('ori')
  const importText = "import { origin } from './a'\n"
  const payload = item({
    label: 'origin',
    textEdit: editAt({ line: 0, character: from }, { line: 0, character: from + 3 }, 'origin'),
    additionalTextEdits: [
      // 0：合法 import，保留。
      editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, importText),
      // 1：行号越界。
      editAt({ line: 99, character: 0 }, { line: 99, character: 0 }, 'x'),
      // 2：列超过该行长度。
      editAt({ line: 1, character: 99 }, { line: 1, character: 99 }, 'x'),
      // 3：end 早于 start（跨行倒序）。
      editAt({ line: 1, character: 5 }, { line: 0, character: 2 }, 'x'),
      // 4：非整数坐标。
      editAt({ line: 0, character: 0.5 }, { line: 0, character: 1 }, 'x'),
      // 5：负数坐标。
      editAt({ line: -1, character: 0 }, { line: 0, character: 0 }, 'x'),
      // 6：newText 非 string（不可信 payload）。
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 7 },
      // 7：真·第二处合法编辑（主编辑之后的行首插入），保留。
      editAt({ line: 1, character: 0 }, { line: 1, character: 0 }, 'const z = 0\n'),
    ],
  })
  const edits = completion.completionEditsOf(state, payload, from, from + 3)
  assert.deepEqual(edits.dropped, [
    { index: 1, reason: 'invalid-range' },
    { index: 2, reason: 'invalid-range' },
    { index: 3, reason: 'invalid-range' },
    { index: 4, reason: 'invalid-range' },
    { index: 5, reason: 'invalid-range' },
    { index: 6, reason: 'invalid-range' },
  ])
  assert.equal(edits.changes.length, 3, '主编辑 + 两条合法附加编辑')
  const applied = state.update({ changes: edits.changes, selection: { anchor: edits.cursor } }).state
  assert.equal(
    applied.doc.toString(),
    `${importText}const x = origin\nconst z = 0\nconst y = 1\n`,
    '坏附加编辑不产生半成品；主插入与合法附加编辑都生效',
  )
})

test('★ 票 04：附加编辑与主编辑重叠 → 丢弃该条、保留主插入；彼此重叠/同一区间 → 先到先得', () => {
  const doc = 'const x = ori\n'
  const state = EditorState.create({ doc })
  const from = doc.indexOf('ori')
  const importText = "import { origin } from './a'\n"
  const payload = item({
    label: 'origin',
    textEdit: editAt({ line: 0, character: from }, { line: 0, character: from + 3 }, 'origin'),
    additionalTextEdits: [
      // 0：合法 import。
      editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, importText),
      // 1：与主编辑区间相交（11..13 落在 10..13 上）。
      editAt({ line: 0, character: from + 1 }, { line: 0, character: from + 3 }, 'x'),
      // 2：零宽插入落在主编辑起点（保守：边界也算冲突，避免插进被替换的词中间）。
      editAt({ line: 0, character: from }, { line: 0, character: from }, 'x'),
      // 3：与已保留的附加编辑完全同一替换区间（同一文件头位置两条 import）。
      editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, 'import { other } from "./b"\n'),
      // 4：与已保留的附加编辑相交。
      editAt({ line: 0, character: 0 }, { line: 0, character: 8 }, 'use'),
    ],
  })
  const edits = completion.completionEditsOf(state, payload, from, from + 3)
  assert.deepEqual(edits.dropped, [
    { index: 1, reason: 'overlap-main' },
    { index: 2, reason: 'overlap-main' },
    { index: 3, reason: 'overlap-additional' },
    { index: 4, reason: 'overlap-additional' },
  ])
  assert.equal(edits.changes.length, 2, '主编辑 + 第一条合法 import')
  const applied = state.update({ changes: edits.changes, selection: { anchor: edits.cursor } }).state
  assert.equal(applied.doc.toString(), `${importText}const x = origin\n`, '冲突附加编辑不应用，主插入保留')
})

test('★ 票 04：主 textEdit 非法 → 回退简单插入（候选不丢）+ 宿主日志', () => {
  const doc = 'const x = ori\n'
  const state = EditorState.create({ doc })
  const from = doc.indexOf('ori')
  const mainRange = editAt({ line: 0, character: from }, { line: 0, character: from + 3 }, 'origin')
  const broken = [
    ['行号越界', editAt({ line: 9, character: 0 }, { line: 9, character: 1 }, 'origin')],
    ['列超过该行长度', editAt({ line: 0, character: from }, { line: 0, character: 99 }, 'origin')],
    ['end 早于 start', editAt({ line: 0, character: from + 3 }, { line: 0, character: from }, 'origin')],
    ['newText 非字符串', { range: mainRange.range, newText: 7 }],
    ['缺 end', { range: { start: { line: 0, character: from } }, newText: 'origin' }],
  ]
  for (const [reason, textEdit] of broken) {
    const edits = completion.completionEditsOf(state, item({ label: 'origin', textEdit }), from, from + 3)
    assert.equal(edits.mainEdit, 'insertion', reason)
    assert.equal(edits.mainTextEditDropped, true, reason)
    assert.deepEqual(edits.changes, [{ from, to: from + 3, insert: 'origin' }], `${reason}：回退触发区间简单插入`)
    assert.equal(edits.cursor, from + 'origin'.length, reason)
  }

  // apply 写宿主日志（口径：console.warn + `[dsh-ide-files]` 前缀），不抛。
  const option = completion.completionOptionOf(
    item({ label: 'origin', textEdit: editAt({ line: 9, character: 0 }, { line: 9, character: 1 }, 'origin') }),
    from,
    from + 3,
  )
  const { value: applied, warnings } = withWarnings(() => applyOption(option, state, from, from + 3))
  assert.equal(warnings.length, 1, '主 textEdit 非法写一条日志')
  assert.match(String(warnings[0][0]), /^\[dsh-ide-files\]/u)
  assert.match(String(warnings[0][0]), /textEdit/u)
  assert.equal(applied.state.doc.toString(), 'const x = origin\n', '候选仍然插入（不丢候选）')
})

test('★ 票 04：apply 冲突降级写宿主日志（stub console.warn），不抛、只发一个事务', () => {
  const doc = 'const x = ori\n'
  const state = EditorState.create({ doc })
  const from = doc.indexOf('ori')
  const importText = "import { origin } from './a'\n"
  const payload = item({
    label: 'origin',
    textEdit: editAt({ line: 0, character: from }, { line: 0, character: from + 3 }, 'origin'),
    additionalTextEdits: [
      // 与主编辑重叠 → 丢弃。
      editAt({ line: 0, character: from }, { line: 0, character: from + 3 }, 'dup'),
      // 合法 import → 保留。
      editAt({ line: 0, character: 0 }, { line: 0, character: 0 }, importText),
    ],
  })
  const option = completion.completionOptionOf(payload, from, from + 3)
  const { value: applied, warnings } = withWarnings(() => applyOption(option, state, from, from + 3))
  assert.equal(warnings.length, 1, '逐条丢弃后汇总写一条日志')
  const message = String(warnings[0][0])
  assert.match(message, /^\[dsh-ide-files\]/u)
  assert.match(message, /附加编辑/u)
  assert.match(message, /0:overlap-main/u, '日志带下标 + 丢弃原因，便于对照服务端 payload')
  assert.equal(applied.state.doc.toString(), `${importText}const x = origin\n`, '丢弃冲突项、保留主插入与合法 import')
  assert.equal(applied.state.selection.main.head, importText.length + from + 'origin'.length)
})

// ─────────────────────────── 请求源：闸门 / 取消 ───────────────────────────

test('★ 请求源：没装桥 / 能力位 false / 没有语言服务 / 未注册扩展名 → 不请求、返回 null', async () => {
  // 没装桥：语言表为空。
  const noBridge = await query('foo.ba', 6)
  assert.equal(noBridge.result, null)

  // 能力位 false：completion 未声明 → 不发请求。
  const disabled = fakeBridge({
    languages: [descriptor({ capabilities: { ...ALL_CAPABILITIES, completion: false } })],
    completion: async () => [item()],
  })
  await install(disabled.bridge)
  assert.equal((await query('foo.ba', 6)).result, null)
  assert.equal(disabled.calls.length, 0, '能力位 false 时一条请求都不该发')

  // 有注册但没有语言服务 → 不请求。
  const noService = fakeBridge({
    languages: [descriptor({ hasLanguageService: false })],
    completion: async () => [item()],
  })
  await install(noService.bridge)
  assert.equal((await query('foo.ba', 6)).result, null)
  assert.equal(noService.calls.length, 0)

  // 未注册的扩展名 → 不请求。
  const unknown = fakeBridge({ completion: async () => [item()] })
  await install(unknown.bridge)
  const handle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.unknown' })
  assert.equal((await query('foo.ba', 6, false, handle)).result, null)
  assert.equal(unknown.calls.length, 0)
})

test('★ 请求源：触发不成立（自动模式前缀 <2）不请求；显式唤出/`.``:` 才请求', async () => {
  const fake = fakeBridge({ completion: async () => [item({ label: 'abacus' })] })
  await install(fake.bridge)
  const handle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })

  assert.equal((await query('a', 1, false, handle)).result, null)
  assert.equal(fake.calls.length, 0, '单个字符的自动触发不该发请求')

  const dot = await query('foo.', 4, false, handle)
  assert.equal(dot.result.from, 4)
  assert.equal(dot.result.to, 4)
  assert.deepEqual(dot.result.options.map((option) => option.label), ['abacus'], '空前缀 = 不过滤（成员补全）')
  assert.equal(fake.calls.length, 1)
  // 请求位置：0-based 行 / 列（LSP 口径）。
  assert.deepEqual(fake.calls[0].request.position, { line: 0, character: 4 })
  assert.equal(fake.calls[0].sessionId, 's-1')
  assert.equal(fake.calls[0].feature, 'completion')
  assert.equal(fake.calls[0].languageId, 'probe')
  assert.ok(fake.calls[0].signal instanceof AbortSignal, '取消信号传进桥')
  assert.equal(fake.calls[0].signal.aborted, false)
  // overlay document 是**当前缓冲区快照**：宿主按它补全，位置不会跑到旧文档末尾之外。
  assert.deepEqual(fake.calls[0].document, { uri: 'src/main.probe', text: 'foo.' })

  const explicit = await query('  ', 2, true, handle)
  assert.equal(fake.calls.length, 2, '显式唤出总是问一次服务')
  assert.deepEqual(explicit.result.options.map((option) => option.label), ['abacus'], '显式 + 空前缀 = 不过滤')
})

test('★ 请求源：多行文档的位置换算 + 前缀过滤 + 失败/空/异常一律安静 null', async () => {
  const candidates = [
    item({ label: 'bar', kind: 6 }),
    item({ label: 'baz' }),
    item({ label: 'qux' }),
  ]
  const fake = fakeBridge({ completion: async () => candidates })
  await install(fake.bridge)
  const handle = completion.createCompletionSource({ sessionId: 's-7', path: 'src/main.probe' })

  const success = await query('const a = 1\nfoo.ba', 'const a = 1\nfoo.ba'.length, false, handle)
  assert.notEqual(success.result, null)
  assert.equal(success.result.from, 'const a = 1\nfoo.'.length)
  assert.equal(success.result.to, success.result.from + 2)
  assert.deepEqual(success.result.options.map((option) => option.label), ['bar', 'baz'])
  // 第 2 行（0-based line = 1）、列 6。
  assert.deepEqual(fake.calls.at(-1).request.position, { line: 1, character: 6 })
  assert.equal(fake.calls.at(-1).sessionId, 's-7')

  // 服务端失败 / 空 / 抛错：source 返回 null，不把异常抛给 CodeMirror。
  for (const broken of [
    { completion: async () => [] },
    { completion: async () => null },
    { completion: async () => { throw new Error('server crashed') } },
  ]) {
    const bridge = fakeBridge(broken)
    await install(bridge.bridge)
    const result = await query('foo.ba', 6, false, handle)
    assert.equal(result.result, null)
  }
})

test('★ 请求源：闸门请求时现取 —— 语言表晚就绪 / 桥重装后同一句柄仍能工作', async () => {
  const handle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })

  // 语言表还没就绪（桥已装但 languages() 未回 / 还没装桥）：安静 null。
  assert.equal((await query('foo.ba', 6, false, handle)).result, null)

  // 桥重装 + 语言表就绪后：同一个 handle 不需要重建扩展也能工作。
  const first = fakeBridge({ completion: async () => [item({ label: 'bar' })] })
  await install(first.bridge)
  const one = await query('foo.ba', 6, false, handle)
  assert.deepEqual(one.result.options.map((option) => option.label), ['bar'])

  // 再重装一个桥：新结果立刻生效（没有把桥缓存在 source 闭包里）。
  const second = fakeBridge({ completion: async () => [item({ label: 'bazooka' })] })
  await install(second.bridge)
  const two = await query('foo.ba', 6, false, handle)
  assert.deepEqual(two.result.options.map((option) => option.label), ['bazooka'])
})

test('★ 请求源续写：`.` / 显式唤出打开弹窗后打第 1 个字符仍要请求（否则弹窗闪一下消失）', async () => {
  const candidates = [item({ label: 'bar' }), item({ label: 'baz' }), item({ label: 'qux' })]
  const fake = fakeBridge({ completion: async () => candidates })
  await install(fake.bridge)

  // ① `foo.` → 空前缀弹窗；再打 `b`（前缀只有 1 个字符）→ 必须继续请求且结果非 null。
  const dotHandle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })
  const opened = await query('foo.', 4, false, dotHandle)
  assert.notEqual(opened.result, null, '. 触发应打开弹窗')
  assert.equal(fake.calls.length, 1)
  const continued = await query('foo.b', 5, false, dotHandle)
  assert.notEqual(continued.result, null, '续写 1 个字符不能返回 null（否则 CodeMirror 会关掉弹窗）')
  assert.equal(fake.calls.length, 2, '续写必须真的发请求')
  assert.equal(continued.result.from, 4)
  assert.equal(continued.result.to, 5)
  assert.deepEqual(continued.result.options.map((option) => option.label), ['bar', 'baz'], '按当前前缀 b 过滤')

  // ② 显式 Ctrl+Space（空前缀）打开后打 1 个字符 → 同样算续写。
  const explicitHandle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })
  const explicitOpened = await query('  ', 2, true, explicitHandle)
  assert.notEqual(explicitOpened.result, null, 'Ctrl+Space 应打开弹窗')
  const explicitTyped = await query('  b', 3, false, explicitHandle)
  assert.notEqual(explicitTyped.result, null, '显式唤出后打第 1 个字符 = 续写')
  assert.deepEqual(explicitTyped.result.options.map((option) => option.label), ['bar', 'baz'])
  assert.equal(fake.calls.length, 4)

  // ③ 续写之后打空格 / 标点：不再请求（弹窗该关就关，不能靠它续命）。
  assert.equal((await query('foo.b ', 6, false, explicitHandle)).result, null)
  assert.equal((await query('foo.b(', 6, false, explicitHandle)).result, null)
  assert.equal(fake.calls.length, 4, '空格 / 标点后的 1 字符不是续写，不得再发请求')

  // ④ 冷启动单字符（没有上一次成功结果）仍然不请求。
  const cold = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })
  assert.equal((await query('b', 1, false, cold)).result, null)
  assert.equal(fake.calls.length, 4)
})

test('★ 请求源续写：上一次结果是 null（空/失败）时必须清掉续写状态，不再为 1 字符发请求', async () => {
  const empty = fakeBridge({ completion: async () => [] })
  await install(empty.bridge)
  const handle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })

  // `foo.` 请求了但服务端没有候选 → null（弹窗不会出现）。
  assert.equal((await query('foo.', 4, false, handle)).result, null)
  assert.equal(empty.calls.length, 1)
  // 再打 1 个字符：没有「已打开的弹窗」可续写，不能请求。
  assert.equal((await query('foo.b', 5, false, handle)).result, null)
  assert.equal(empty.calls.length, 1, 'null 结果之后 lastPrefix 已清空，1 字符不得请求')
})

test('★ 请求源：AbortSignal 进桥 —— 文档变更 abort 旧查询、旧结果丢弃；handle.abort 取消全部未完成', async () => {
  // 用受控 Promise 模拟"服务端还没回"。
  let release
  let capturedSignal
  const pending = new Promise((resolve) => {
    release = resolve
  })
  const fake = fakeBridge({
    completion: async (params) => {
      capturedSignal = params.signal
      return await pending
    },
  })
  await install(fake.bridge)
  const handle = completion.createCompletionSource({ sessionId: 's-1', path: 'src/main.probe' })

  // ① CodeMirror 的 abort 监听器（onDocChange）→ 取消桥的 signal + 丢弃结果。
  const context = new CompletionContext(EditorState.create({ doc: 'foo.ba' }), 6, false)
  const promise = handle.source(context)
  // 请求解析（注册表 / 根 / 桥）是异步的：等桥确实收到请求再模拟 abort。
  for (let round = 0; round < 40 && capturedSignal === undefined; round += 1) await Promise.resolve()
  assert.ok(capturedSignal !== undefined, '请求应已进入桥')
  // source 的同步部分已注册 abort 监听器（与 autocomplete 插件内部的调用方式一致）。
  for (const listener of context.abortListeners) listener()
  context.abortListeners = null
  release([item({ label: 'stale' })])
  assert.equal(await promise, null, 'abort 之后到达的旧结果必须丢弃')
  assert.equal(capturedSignal.aborted, true, 'AbortSignal 已传进桥并置为 aborted')

  // ② 视图销毁路径：handle.abort() 取消在途请求。
  let release2
  const pending2 = new Promise((resolve) => {
    release2 = resolve
  })
  let signal2
  await install(
    fakeBridge({
      completion: async (params) => {
        signal2 = params.signal
        return await pending2
      },
    }).bridge,
  )
  const context2 = new CompletionContext(EditorState.create({ doc: 'foo.ba' }), 6, false)
  const promise2 = handle.source(context2)
  for (let round = 0; round < 40 && signal2 === undefined; round += 1) await Promise.resolve()
  assert.ok(signal2 !== undefined, '第二次请求应已进入桥')
  handle.abort()
  release2([item({ label: 'stale-2' })])
  assert.equal(await promise2, null)
  assert.equal(signal2.aborted, true)
})

// ─────────────────────────── 扩展装配 ───────────────────────────

test('★ 扩展装配：Ctrl-Space / Tab 显式绑定在、初始 completionStatus 为 null', () => {
  const extensionValue = extension.completionExtension({ sessionId: 's-1', path: 'src/main.probe' })
  const state = EditorState.create({ doc: 'const a = ', extensions: extensionValue })
  assert.equal(completionStatus(state), null, '没有视图 / 没有触发时不该有弹窗')

  // 键位绑定：Ctrl-Space → startCompletion，Tab → acceptCompletion（内置 keymap 没有 Tab）。
  const bindings = state.facet(keymap).flat()
  const byKey = new Map(bindings.filter((binding) => binding.key !== undefined).map((binding) => [binding.key, binding]))
  assert.equal(byKey.has('Ctrl-Space'), true)
  assert.equal(byKey.has('Tab'), true)
  assert.equal(typeof byKey.get('Ctrl-Space').run, 'function')
  assert.equal(typeof byKey.get('Tab').run, 'function')
  assert.equal(byKey.get('Tab').shift, undefined, 'Shift-Tab 不抢（保持原有缩进行为）')
})

test('★ 扩展装配：没有补全能力的语言不装（CodeEditor 的空数组路径由 editor-wiring 冒烟）', () => {
  // 能力位 false 时 `completionFor` 返回空数组（纯判据在 editor-wiring 测）；
  // 这里确认扩展本身可重复构造、无状态泄漏。
  const first = extension.completionExtension({ sessionId: 's-1', path: 'src/main.probe' })
  const second = extension.completionExtension({ sessionId: 's-1', path: 'src/main.probe' })
  assert.ok(Array.isArray(first) && first.length > 0)
  assert.ok(Array.isArray(second) && second.length > 0)
})
