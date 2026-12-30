/**
 * W2 本地结构兜底（`editor-structure.ts`）测试：
 * - registry → `structureOf` 解析、大纲条目转换与 `structure.outline` 调用；
 * - `structure.fold` → `foldService`（同步缓存 / 异步刷新 / 失败回退）；
 * - 按键上下文在大纲入口上认可 v2 结构贡献。
 *
 * 纯 Node + CodeMirror 状态层，不创建 EditorView / DOM。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { foldable } from '@codemirror/language'

const {
  structureOfFile,
  outlineEntriesFromStructure,
  structureOutlineEntries,
  foldRangeOnLine,
  structureFoldExtension,
  structureFoldRevisionField,
  structureFoldRevisionEffect,
} = await import('../.scratch/client/client/editor/editor-structure.js')
const { editorKeymapContextFor } = await import('../.scratch/client/client/editor/keymap-context.js')
const {
  setEditorLanguageRegistry,
} = await import('../.scratch/client/client/editor/languages.js')
const {
  EDITOR_COMMANDS,
  bindEditorKeymapContext,
} = await import('../.scratch/client/client/keymap/index.js')

const SAMPLE = ['class Greeter:', '    def greet(self):', '        return 1', '', 'def top():', '    pass'].join('\n')

const OUTLINE_ITEMS = [
  {
    name: 'Greeter',
    kind: 'class',
    range: { start: { line: 0, character: 0 }, end: { line: 2, character: 16 } },
    selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 13 } },
  },
  {
    name: 'greet',
    kind: 'function',
    range: { start: { line: 1, character: 4 }, end: { line: 2, character: 16 } },
  },
  { name: 'no-kind', range: { start: { line: 4, character: 0 }, end: { line: 5, character: 8 } } },
]

const FOLD_RANGES = [
  { startLine: 0, endLine: 2 },
  { startLine: 4, endLine: 5 },
]

test('structureOfFile：按文件解析语言，优先 registry.structureOf，缺失时回退贡献上的 structure', () => {
  const fromRegistry = { outline: () => [] }
  const fromContribution = { outline: () => [] }
  const descriptor = { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } }
  const contribution = { id: 'fake-editor', languageId: 'fake', structure: fromContribution }
  let resolveCalls = 0
  let structureCalls = 0
  const registry = {
    resolveFile(file) {
      resolveCalls += 1
      return file.endsWith('.fake') ? { descriptor, contribution } : {}
    },
    structureOf(languageId) {
      structureCalls += 1
      return languageId === 'fake' ? fromRegistry : undefined
    },
  }
  assert.deepEqual(structureOfFile(registry, 'src/a.fake'), {
    languageId: 'fake',
    structure: fromRegistry,
  })
  assert.equal(resolveCalls, 1)
  assert.equal(structureCalls, 1)
  assert.equal(structureOfFile(registry, 'src/a.other'), undefined)
  assert.equal(structureOfFile(undefined, 'src/a.fake'), undefined)
  assert.equal(structureOfFile(null, 'src/a.fake'), undefined)

  // 没有 structureOf（测试替身/旧实现）时回退 contribution.structure。
  const fallbackRegistry = {
    resolveFile: () => ({ descriptor, contribution }),
  }
  assert.deepEqual(structureOfFile(fallbackRegistry, 'a.fake'), {
    languageId: 'fake',
    structure: fromContribution,
  })

  // resolveFile 抛错 -> undefined；structureOf 抛错 -> 回退贡献上的 structure。
  assert.equal(
    structureOfFile({ resolveFile: () => { throw new Error('bad') } }, 'a.fake'),
    undefined,
  )
  assert.deepEqual(
    structureOfFile(
      {
        resolveFile: () => ({ descriptor, contribution }),
        structureOf: () => {
          throw new Error('bad structure')
        },
      },
      'a.fake',
    ),
    { languageId: 'fake', structure: fromContribution },
  )
  // 没有结构贡献 -> undefined。
  assert.equal(
    structureOfFile(
      {
        resolveFile: () => ({
          descriptor,
          contribution: { id: 'fake-editor', languageId: 'fake' },
        }),
      },
      'a.fake',
    ),
    undefined,
  )
})

test('outlineEntriesFromStructure：selectionRange 优先、1-based 行号、非法项跳过', () => {
  assert.deepEqual(outlineEntriesFromStructure(OUTLINE_ITEMS), [
    { kind: 'class', name: 'Greeter', where: '1', line: 1 },
    { kind: 'function', name: 'greet', where: '2', line: 2 },
    { kind: 'symbol', name: 'no-kind', where: '5', line: 5 },
  ])
  assert.deepEqual(outlineEntriesFromStructure([]), [])
  assert.deepEqual(outlineEntriesFromStructure(undefined), [])
  assert.deepEqual(outlineEntriesFromStructure(null), [])
  assert.deepEqual(
    outlineEntriesFromStructure([
      null,
      {},
      { name: '', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
      { name: 'bad-range', range: null },
      {
        name: 'ok',
        kind: 'function',
        range: { start: { line: 9.9, character: 0 }, end: { line: 10, character: 1 } },
      },
    ]),
    [{ kind: 'function', name: 'ok', where: '10', line: 10 }],
  )
})

test('structureOutlineEntries：调用 structure.outline（同步/异步），传 languageId/text/uri，失败返回 []', async () => {
  const descriptor = { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } }
  const calls = []
  const structure = {
    outline(input) {
      calls.push(input)
      return OUTLINE_ITEMS
    },
  }
  const registry = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake', structure } }),
    structureOf: () => structure,
  }
  const entries = await structureOutlineEntries(registry, 'src/a.fake', SAMPLE, 'src/a.fake')
  assert.deepEqual(entries.map((entry) => [entry.name, entry.line]), [
    ['Greeter', 1],
    ['greet', 2],
    ['no-kind', 5],
  ])
  assert.deepEqual(calls, [{ languageId: 'fake', text: SAMPLE, uri: 'src/a.fake' }])

  // 异步 outline 与不带 uri 的输入。
  const asyncStructure = {
    outline: async (input) => {
      calls.push(input)
      return [{ name: 'async', range: { start: { line: 1, character: 0 }, end: { line: 2, character: 1 } } }]
    },
  }
  const asyncEntries = await structureOutlineEntries(
    {
      resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake', structure: asyncStructure } }),
      structureOf: () => asyncStructure,
    },
    'a.fake',
    SAMPLE,
  )
  assert.deepEqual(asyncEntries, [{ kind: 'symbol', name: 'async', where: '2', line: 2 }])
  assert.deepEqual(calls.at(-1), { languageId: 'fake', text: SAMPLE })

  // 缺失 / 非函数 / 同步抛错 / reject / 非法返回都安静回退。
  const throwing = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake', structure: { outline: () => { throw new Error('sync') } } } }),
    structureOf: () => ({ outline: () => { throw new Error('sync') } }),
  }
  assert.deepEqual(await structureOutlineEntries(throwing, 'a.fake', SAMPLE), [])
  const rejecting = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake' } }),
    structureOf: () => ({ outline: async () => { throw new Error('async') } }),
  }
  assert.deepEqual(await structureOutlineEntries(rejecting, 'a.fake', SAMPLE), [])
  const invalid = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake' } }),
    structureOf: () => ({ outline: () => 'not-an-array' }),
  }
  assert.deepEqual(await structureOutlineEntries(invalid, 'a.fake', SAMPLE), [])
  assert.deepEqual(await structureOutlineEntries(undefined, 'a.fake', SAMPLE), [])
  assert.deepEqual(await structureOutlineEntries({}, 'a.fake', SAMPLE), [])
})

test('foldRangeOnLine：FoldingRange（0-based 闭区间）→ 起始行行尾到结束行行尾', () => {
  const state = EditorState.create({ doc: SAMPLE })
  assert.equal(state.doc.lines, 6)
  const line1 = state.doc.line(1)
  const line3 = state.doc.line(3)
  const line5 = state.doc.line(5)
  const line6 = state.doc.line(6)
  assert.deepEqual(foldRangeOnLine(FOLD_RANGES, state, line1.from), {
    from: line1.to,
    to: line3.to,
  })
  assert.deepEqual(foldRangeOnLine(FOLD_RANGES, state, line5.from), {
    from: line5.to,
    to: line6.to,
  })
  assert.equal(foldRangeOnLine(FOLD_RANGES, state, state.doc.line(2).from), null, '只匹配起始行')

  // 单行、越界、非整数、非数组都跳过/回退 null。
  const dirty = [
    null,
    { startLine: 0, endLine: 0 },
    { startLine: 5, endLine: 9 },
    { startLine: -1, endLine: 2 },
    { startLine: '0', endLine: 2 },
    { startLine: 0, endLine: 2.5 },
    { startLine: 0, endLine: 2, kind: 'region' },
  ]
  assert.deepEqual(foldRangeOnLine(dirty, state, line1.from), {
    from: line1.to,
    to: line3.to,
  })
  assert.equal(foldRangeOnLine([], state, line1.from), null)
  assert.equal(foldRangeOnLine(null, state, line1.from), null)
})

test('structureFoldExtension：同步 fold 接到 foldService，按文本缓存且不重复调用 fold', () => {
  const descriptor = { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } }
  const calls = []
  const structure = {
    fold(input) {
      calls.push(input)
      return FOLD_RANGES
    },
  }
  const registry = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake', structure } }),
    structureOf: () => structure,
  }
  const extension = structureFoldExtension(registry, 'a.fake')
  assert.ok(Array.isArray(extension) && extension.length > 0)
  let state = EditorState.create({ doc: SAMPLE, extensions: extension })
  const line1 = state.doc.line(1)
  const line3 = state.doc.line(3)
  const line5 = state.doc.line(5)
  const line6 = state.doc.line(6)
  assert.deepEqual(foldable(state, line1.from, line1.to), { from: line1.to, to: line3.to })
  assert.deepEqual(foldable(state, line5.from, line5.to), { from: line5.to, to: line6.to })
  assert.equal(foldable(state, state.doc.line(2).from, state.doc.line(2).to), null)
  assert.equal(calls.length, 1, '同一文本只调用一次 fold')
  assert.deepEqual(calls[0], { languageId: 'fake', text: SAMPLE })

  // 文本变化后重新计算。
  state = state.update({ changes: { from: state.doc.length, insert: '\n# tail' } }).state
  const nextLine1 = state.doc.line(1)
  const nextLine3 = state.doc.line(3)
  assert.deepEqual(foldable(state, nextLine1.from, nextLine1.to), {
    from: nextLine1.to,
    to: nextLine3.to,
  })
  assert.equal(calls.length, 2)

  // 没有结构/没有 fold/无注册表：空扩展，不影响原有 foldable。
  assert.deepEqual(structureFoldExtension(undefined, 'a.fake'), [])
  assert.deepEqual(structureFoldExtension({}, 'a.fake'), [])
  const noFoldRegistry = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake', structure: { outline: () => [] } } }),
    structureOf: () => ({ outline: () => [] }),
  }
  assert.deepEqual(structureFoldExtension(noFoldRegistry, 'a.fake'), [])

  // fold 同步抛错：foldable 返回 null 而不是抛出。
  const throwingRegistry = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake' } }),
    structureOf: () => ({ fold: () => { throw new Error('boom') } }),
  }
  const throwingState = EditorState.create({
    doc: SAMPLE,
    extensions: structureFoldExtension(throwingRegistry, 'a.fake'),
  })
  const line = throwingState.doc.line(1)
  assert.equal(foldable(throwingState, line.from, line.to), null)
})

test('structureFoldExtension：异步 fold 先返回 null，完成后命中缓存；在途期间不重复调用', async () => {
  const descriptor = { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } }
  let calls = 0
  let resolveFold
  const pending = new Promise((resolve) => {
    resolveFold = resolve
  })
  const structure = {
    fold() {
      calls += 1
      return pending
    },
  }
  const registry = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake', structure } }),
    structureOf: () => structure,
  }
  const state = EditorState.create({
    doc: SAMPLE,
    extensions: [structureFoldRevisionField, structureFoldExtension(registry, 'a.fake')],
  })
  const line1 = state.doc.line(1)
  const line3 = state.doc.line(3)
  assert.equal(foldable(state, line1.from, line1.to), null, '异步结果未就绪时不伪造折叠')
  assert.equal(foldable(state, line1.from, line1.to), null)
  assert.equal(calls, 1, '同一文本的在途 fold 不重复调用')
  resolveFold(FOLD_RANGES)
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(foldable(state, line1.from, line1.to), { from: line1.to, to: line3.to })
  assert.equal(calls, 1, '完成后使用缓存')

  // 异步拒绝：安静回退 null，不抛。
  const rejecting = {
    resolveFile: () => ({ descriptor, contribution: { id: 'fake-editor', languageId: 'fake' } }),
    structureOf: () => ({ fold: async () => { throw new Error('nope') } }),
  }
  const rejectedState = EditorState.create({
    doc: SAMPLE,
    extensions: structureFoldExtension(rejecting, 'a.fake'),
  })
  const line = rejectedState.doc.line(1)
  assert.equal(foldable(rejectedState, line.from, line.to), null)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(foldable(rejectedState, line.from, line.to), null)

  // 版本字段：结构折叠刷新 effect 递增版本号（CodeEditor 的 foldingChanged 依赖）。
  assert.equal(state.field(structureFoldRevisionField), 0)
  const bumped = state.update({ effects: structureFoldRevisionEffect.of(null) }).state
  assert.equal(bumped.field(structureFoldRevisionField), 1)
})

test('keymap-context：v2 结构贡献让大纲入口可用（无旧语言描述符时）', () => {
  const descriptor = { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } }
  const structure = { outline: () => OUTLINE_ITEMS }
  const contribution = { id: 'fake-editor', languageId: 'fake', structure }
  const registry = {
    resolveFile: (file) => (file.endsWith('.fake') ? { descriptor, contribution } : {}),
    structureOf: (languageId) => (languageId === 'fake' ? structure : undefined),
  }
  try {
    setEditorLanguageRegistry(registry)
    const context = editorKeymapContextFor({
      fileName: 'src/a.fake',
      readOnly: false,
      sessionId: 's-1',
      path: 'src/a.fake',
      onSave: () => undefined,
    })
    assert.equal(context.outline, true, 'v2 structure.outline 存在即可打开大纲')
    assert.equal(context.knownLanguage, true)
    assert.equal(context.languageId, 'fake')
    // 没有结构贡献的 v2 语言不给大纲入口。
    const plainRegistry = {
      resolveFile: () => ({ descriptor, contribution: { id: 'plain-editor', languageId: 'fake' } }),
      structureOf: () => undefined,
    }
    setEditorLanguageRegistry(plainRegistry)
    const plainContext = editorKeymapContextFor({
      fileName: 'src/a.fake',
      readOnly: false,
      sessionId: 's-1',
      path: 'src/a.fake',
      onSave: () => undefined,
    })
    assert.equal(plainContext.outline, false)
  } finally {
    setEditorLanguageRegistry(undefined)
  }
})

test('大纲命令可达性：v2-only 语言（无旧描述符）的 editor.fileStructure 处理器返回 true', async () => {
  const descriptor = { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } }
  const structure = { outline: () => OUTLINE_ITEMS }
  const contribution = { id: 'fake-editor', languageId: 'fake', structure }
  const registry = {
    resolveFile: (file) => (file.endsWith('.fake') ? { descriptor, contribution } : {}),
    structureOf: (languageId) => (languageId === 'fake' ? structure : undefined),
  }
  const command = EDITOR_COMMANDS.find((entry) => entry.id === 'editor.fileStructure')
  assert.ok(command !== undefined)

  const fakeView = () => ({
    state: EditorState.create({ doc: 'class Fake:\n    pass' }),
    dom: { isConnected: false },
    dispatched: 0,
    dispatch() {
      this.dispatched += 1
    },
    focus() {},
  })
  try {
    setEditorLanguageRegistry(registry)
    const view = fakeView()
    const context = editorKeymapContextFor({
      fileName: 'src/a.fake',
      readOnly: false,
      sessionId: 's-1',
      path: 'src/a.fake',
      onSave: () => undefined,
    })
    assert.equal(context.outline, true)
    assert.equal(context.navigation, true, '大纲命令复用 navigation 门禁取会话/路径')
    bindEditorKeymapContext(view, () => context)
    assert.equal(command.run(view), true, 'v2 结构贡献让 Ctrl+F12 大纲命令可达')
    // 等 openOutline 内的结构查询结束（假视图 isConnected=false，不进入 DOM 渲染）。
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(view.dispatched, 0)

    // 没有结构贡献时命令不可达（保持既有放行行为）。
    setEditorLanguageRegistry({
      resolveFile: () => ({ descriptor, contribution: { id: 'plain-editor', languageId: 'fake' } }),
      structureOf: () => undefined,
    })
    const noOutlineView = fakeView()
    const noOutlineContext = editorKeymapContextFor({
      fileName: 'src/a.fake',
      readOnly: false,
      sessionId: 's-1',
      path: 'src/a.fake',
      onSave: () => undefined,
    })
    bindEditorKeymapContext(noOutlineView, () => noOutlineContext)
    assert.equal(command.run(noOutlineView), false)
  } finally {
    setEditorLanguageRegistry(undefined)
  }
})
