/**
 * W2 `files` 消费层测试：
 * - `editor-language-contributions.ts` 的编辑元数据 → CodeMirror 扩展构造与失败回退；
 * - `languages.ts` 的 v2 贡献优先 / 纯文本回退（静态语法表已迁出）/ 注册表切换。
 *
 * 导入 files 包客户端测试编译产物（`test` 脚本先 `tsc -p tsconfig.client.json
 * --outDir .scratch/client --rootDir src`）；纯 Node，无 DOM，不渲染 CodeEditor。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CompletionContext, completionStatus } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { indentUnit, StreamLanguage } from '@codemirror/language'
import { keymap } from '@codemirror/view'

const {
  editingExtensions,
  languageExtensionFor,
  loadContributionExtension,
  snippetApplySpec,
  snippetCompletionOption,
  snippetCompletionOptions,
  snippetAutocompleteSource,
  snippetAutocompleteSourceForFile,
} = await import('../.scratch/client/client/editor/editor-language-contributions.js')
const { completionExtension } = await import('../.scratch/client/client/editor/completion-extension.js')
const {
  setEditorLanguageRegistry,
  getEditorLanguageRegistry,
  loadedLanguageFor,
  rememberContributionLanguage,
  subscribeEditorLanguageRegistry,
  editorLanguageRegistryRevision,
} = await import('../.scratch/client/client/editor/languages.js')

/** 一个最小 StreamLanguage 扩展（验证真实 LanguageSupport/StreamLanguage 组合）。 */
function tinyLanguage() {
  return StreamLanguage.define({
    name: 'tiny',
    startState: () => ({}),
    token(stream) {
      stream.next()
      return null
    },
  })
}

const PYTHON_LIKE_EDITING = {
  lineComments: ['#'],
  blockComment: { start: '"""', end: '"""' },
  brackets: [
    { open: '(', close: ')' },
    { open: '[', close: ']' },
    { open: '{', close: '}' },
  ],
  autoCloseBefore: ')]}:;,',
  wordCharacters: 'abc_123',
  tabSize: 4,
  hardTabs: false,
  indent: { unit: 4, useTabs: false, indentOnInput: [':'] },
}

test('editingExtensions：注释/括号/自动闭合/缩进/tab/wordChars 转成可观察的 CodeMirror facet 与 languageData', () => {
  const extensions = editingExtensions(PYTHON_LIKE_EDITING)
  assert.ok(Array.isArray(extensions) && extensions.length > 0)
  const state = EditorState.create({ doc: 'if value:', extensions })
  assert.equal(state.facet(indentUnit), '    ')
  assert.equal(state.tabSize, 4)
  assert.deepEqual(state.languageDataAt('commentTokens', 0)[0], {
    line: '#',
    block: { open: '"""', close: '"""' },
  })
  assert.deepEqual(state.languageDataAt('closeBrackets', 0)[0], {
    brackets: ['(', '[', '{'],
    before: ')]}:;,',
  })
  assert.equal(state.languageDataAt('wordChars', 0)[0], 'abc_123')
  const rules = state.languageDataAt('indentOnInput', 0)
  assert.ok(rules.length >= 1)
  assert.ok(rules.every((rule) => rule instanceof RegExp), '每条 indentOnInput 必须是 RegExp')
  assert.ok(rules.some((rule) => rule.test('if value:')))
  assert.ok(rules.every((rule) => !rule.test('if value ')), '触发符应按行尾匹配')
})

test('editingExtensions：单字符对称引号规则进入 closeBrackets，多字符对称规则被忽略', () => {
  const state = EditorState.create({
    doc: 'x',
    extensions: editingExtensions({
      brackets: [
        { open: '"', close: '"' },
        { open: "'", close: "'" },
        { open: '`', close: '`' },
        { open: '``', close: '``' },
        { open: '(', close: ')' },
      ],
      autoCloseBefore: ')]},',
    }),
  })
  assert.deepEqual(state.languageDataAt('closeBrackets', 0)[0], {
    brackets: ['"', "'", '`', '('],
    before: ')]},',
  })
})

test('editingExtensions：空元数据与无效值安静降级，不抛', () => {
  assert.deepEqual(editingExtensions({}), [])
  // 缩进单位非法 / tabSize 越界 / 坏正则 / 自定义 close 与 CodeMirror 推导不一致 → 都跳过。
  assert.deepEqual(
    editingExtensions({
      indent: { unit: 'x', continueLine: ['['], indentOnInput: [''] },
      tabSize: 0,
      brackets: [{ open: '(', close: '}' }],
      lineComments: [],
    }),
    [],
  )
  // 只有注释：不声明 closeBrackets 配置，也不挂 closeBrackets 输入处理。
  const onlyComments = editingExtensions({ lineComments: ['//'] })
  const state = EditorState.create({ doc: '// hi', extensions: onlyComments })
  assert.deepEqual(state.languageDataAt('commentTokens', 0)[0], { line: '//' })
  assert.deepEqual(state.languageDataAt('closeBrackets', 0), [])
  assert.deepEqual(state.languageDataAt('wordChars', 0), [])
  // 只有 block 注释 / 只有 autoCloseBefore / useTabs / 字符串缩进 / 2 空格。
  const blockState = EditorState.create({
    doc: 'x',
    extensions: editingExtensions({ blockComment: { start: '/*', end: '*/' }, autoCloseBefore: ')' }),
  })
  assert.deepEqual(blockState.languageDataAt('commentTokens', 0)[0], {
    block: { open: '/*', close: '*/' },
  })
  assert.deepEqual(blockState.languageDataAt('closeBrackets', 0)[0], { before: ')' })
  assert.equal(EditorState.create({ extensions: editingExtensions({ indent: { useTabs: true } }) }).facet(indentUnit), '\t')
  assert.equal(EditorState.create({ extensions: editingExtensions({ indent: { unit: 2 } }) }).facet(indentUnit), '  ')
})

test('editingExtensions：dedentOnInput / continueLine 也编译成 indentOnInput 正则', () => {
  const state = EditorState.create({
    doc: 'x',
    extensions: editingExtensions({
      indent: { dedentOnInput: ['}', ']'], continueLine: ['^\\s*#'] },
    }),
  })
  const rules = state.languageDataAt('indentOnInput', 0)
  assert.equal(rules.length, 3)
  assert.ok(rules[0].test('    }'))
  assert.ok(rules[1].test('  ]'))
  assert.ok(rules[2].test('  # note'))
})

test('languageExtensionFor：组合语法与编辑元数据；无贡献/无语法/非法支持回退空数组', () => {
  assert.deepEqual(languageExtensionFor(undefined, { extension: [] }), [])
  assert.deepEqual(languageExtensionFor({ id: 'a', languageId: 'alpha' }, undefined), [])
  assert.deepEqual(languageExtensionFor({ id: 'a', languageId: 'alpha' }, { extension: undefined }), [])
  assert.deepEqual(languageExtensionFor({ id: 'a', languageId: 'alpha' }, { extension: null }), [])
  assert.deepEqual(languageExtensionFor({ id: 'a', languageId: 'alpha' }, { extension: 'bad' }), [])

  const contribution = { id: 'alpha-editor', languageId: 'alpha', editing: PYTHON_LIKE_EDITING }
  const combined = languageExtensionFor(contribution, { extension: tinyLanguage() })
  assert.ok(Array.isArray(combined) && combined.length >= 2)
  const state = EditorState.create({ doc: 'if value:', extensions: combined })
  assert.equal(state.facet(indentUnit), '    ')
  assert.equal(state.tabSize, 4)
  assert.equal(state.languageDataAt('wordChars', 0)[0], 'abc_123')
  assert.equal(state.languageDataAt('commentTokens', 0)[0].line, '#')

  // 语法扩展自带冲突的 language data 时，贡献声明的编辑元数据优先（CodeMirror 取首个值）。
  const conflictingSyntax = EditorState.languageData.of(() => [
    { closeBrackets: { brackets: ['<'], before: '>' }, commentTokens: { line: '//' } },
  ])
  const preferred = EditorState.create({
    doc: 'x',
    extensions: languageExtensionFor(
      { id: 'alpha-editor', languageId: 'alpha', editing: PYTHON_LIKE_EDITING },
      { extension: conflictingSyntax },
    ),
  })
  assert.deepEqual(preferred.languageDataAt('closeBrackets', 0)[0], {
    brackets: ['(', '[', '{'],
    before: ')]}:;,',
  })
  assert.equal(preferred.languageDataAt('commentTokens', 0)[0].line, '#')

  // 没有编辑元数据的贡献只返回语法扩展。
  const syntaxOnly = languageExtensionFor({ id: 'a', languageId: 'alpha' }, { extension: [] })
  assert.ok(Array.isArray(syntaxOnly))
  assert.equal(syntaxOnly.length, 1)
})

test('loadContributionExtension：解析文件 → 懒加载语法 → 组装扩展', async () => {
  const calls = []
  const contribution = {
    id: 'alpha-editor',
    languageId: 'alpha',
    editing: PYTHON_LIKE_EDITING,
  }
  const descriptor = { id: 'alpha', name: 'Alpha', fileMatch: { extensions: ['.alpha'] } }
  const registry = {
    resolveFile(file) {
      calls.push(['resolve', file])
      return file.endsWith('.alpha') ? { descriptor, contribution } : {}
    },
    get(languageId) {
      calls.push(['get', languageId])
      return languageId === 'alpha' ? contribution : undefined
    },
    loadSyntax(languageId) {
      calls.push(['load', languageId])
      return Promise.resolve(languageId === 'alpha' ? { extension: tinyLanguage() } : undefined)
    },
  }
  const extension = await loadContributionExtension(registry, 'alpha', 'src/x.alpha')
  assert.ok(Array.isArray(extension) && extension.length >= 2)
  const state = EditorState.create({ doc: 'if value:', extensions: extension })
  assert.equal(state.facet(indentUnit), '    ')
  assert.equal(state.tabSize, 4)
  assert.deepEqual(calls, [
    ['resolve', 'src/x.alpha'],
    ['load', 'alpha'],
  ])

  // 文件认不出但显式给了 languageId：按语言 get 兜底并加载。
  const fallbackCalls = []
  const fallbackRegistry = {
    resolveFile: () => ({}),
    get: (id) => {
      fallbackCalls.push(['get', id])
      return id === 'alpha' ? contribution : undefined
    },
    loadSyntax: async (id) => {
      fallbackCalls.push(['load', id])
      return { extension: tinyLanguage() }
    },
  }
  const fallback = await loadContributionExtension(fallbackRegistry, 'alpha', 'src/x.unknown')
  assert.ok(Array.isArray(fallback) && fallback.length >= 2)
  assert.deepEqual(fallbackCalls, [
    ['get', 'alpha'],
    ['load', 'alpha'],
  ])
})

test('loadContributionExtension：缺注册表/缺贡献/语言不匹配/加载失败都返回空数组且不抛', async () => {
  const contribution = { id: 'alpha-editor', languageId: 'alpha' }
  const descriptor = { id: 'alpha', name: 'Alpha', fileMatch: { extensions: ['.alpha'] } }
  const noop = { extension: tinyLanguage() }

  assert.deepEqual(await loadContributionExtension(undefined, 'alpha', 'x.alpha'), [])
  assert.deepEqual(await loadContributionExtension(null, 'alpha', 'x.alpha'), [])

  let loads = 0
  const unknownRegistry = {
    resolveFile: () => ({}),
    get: () => undefined,
    loadSyntax: async () => {
      loads += 1
      return noop
    },
  }
  assert.deepEqual(await loadContributionExtension(unknownRegistry, 'alpha', 'x.alpha'), [])
  assert.equal(loads, 0)

  // 文件名解析出的语言与显式 languageId 不一致：不加载错误语言。
  const mismatchRegistry = {
    resolveFile: () => ({
      descriptor: { id: 'beta', name: 'Beta', fileMatch: { extensions: ['.beta'] } },
      contribution: { id: 'beta-editor', languageId: 'beta' },
    }),
    get: () => contribution,
    loadSyntax: async () => {
      loads += 1
      return noop
    },
  }
  assert.deepEqual(await loadContributionExtension(mismatchRegistry, 'alpha', 'x.beta'), [])
  assert.equal(loads, 0)

  // resolveFile 抛错：无显式 languageId 时回退为空。
  const throwingResolve = {
    resolveFile: () => {
      throw new Error('boom resolve')
    },
    get: () => contribution,
    loadSyntax: async () => noop,
  }
  assert.deepEqual(await loadContributionExtension(throwingResolve, undefined, 'x.alpha'), [])

  // resolveFile 抛错但有显式 languageId → 按语言兜底（仍可用）。
  const fallbackAfterThrow = await loadContributionExtension(throwingResolve, 'alpha', 'x.alpha')
  assert.ok(Array.isArray(fallbackAfterThrow) && fallbackAfterThrow.length >= 1)

  // loadSyntax 返回 undefined / 抛同步错 / reject / 非法支持 / languageId 不一致 → []。
  const supportRegistry = (loadSyntax) => ({
    resolveFile: () => ({ descriptor, contribution }),
    get: () => contribution,
    loadSyntax,
  })
  assert.deepEqual(await loadContributionExtension(supportRegistry(async () => undefined), 'alpha', 'x.alpha'), [])
  assert.deepEqual(await loadContributionExtension(supportRegistry(async () => ({})), 'alpha', 'x.alpha'), [])
  assert.deepEqual(
    await loadContributionExtension(supportRegistry(() => {
      throw new Error('sync boom')
    }), 'alpha', 'x.alpha'),
    [],
  )
  assert.deepEqual(await loadContributionExtension(supportRegistry(async () => {
    throw new Error('async boom')
  }), 'alpha', 'x.alpha'), [])
  assert.deepEqual(
    await loadContributionExtension(
      supportRegistry(async () => ({ languageId: 'beta', extension: tinyLanguage() })),
      'alpha',
      'x.alpha',
    ),
    [],
  )

  // get 返回了语言不匹配的贡献 → []。
  const wrongContribution = {
    resolveFile: () => ({ descriptor }),
    get: () => ({ id: 'wrong', languageId: 'beta' }),
    loadSyntax: async () => {
      loads += 1
      return noop
    },
  }
  assert.deepEqual(await loadContributionExtension(wrongContribution, 'alpha', 'x.alpha'), [])
  assert.equal(loads, 0)
})

test('languages.ts：v2 贡献优先（未加载=纯文本），无注册表/无贡献回退纯文本（静态表已删除）', () => {
  assert.equal(getEditorLanguageRegistry(), undefined)
  try {
    setEditorLanguageRegistry(undefined)
    assert.deepEqual(loadedLanguageFor('src/notes.unknownext'), [])
    assert.deepEqual(loadedLanguageFor('src/readme.md'), [], '无 v2 注册表 → 纯文本（静态语法表已迁出）')
    assert.deepEqual(loadedLanguageFor('src/app.js'), [], '无 v2 注册表 → 纯文本（静态语法表已迁出）')
    assert.deepEqual(loadedLanguageFor('src/main.rs'), [], '无 v2 注册表 → 纯文本')
    assert.deepEqual(loadedLanguageFor('Dockerfile'), [], '无 v2 注册表 → 纯文本')

    const markdownContribution = { id: 'markdown-editor', languageId: 'markdown', editing: { tabSize: 2 } }
    const markdownDescriptor = { id: 'markdown', name: 'Markdown', fileMatch: { extensions: ['.md'] } }
    let currentMarkdownContribution = markdownContribution
    const fakeRegistry = {
      resolveFile(file) {
        if (file.toLowerCase().endsWith('.md')) {
          return { descriptor: markdownDescriptor, contribution: currentMarkdownContribution }
        }
        return {}
      },
      get(languageId) {
        return languageId === 'markdown' ? currentMarkdownContribution : undefined
      },
      loadSyntax: async () => ({ extension: [] }),
    }

    const revision = editorLanguageRegistryRevision()
    const events = []
    const unsubscribe = subscribeEditorLanguageRegistry(() => events.push(editorLanguageRegistryRevision()))
    setEditorLanguageRegistry(fakeRegistry)
    assert.equal(getEditorLanguageRegistry(), fakeRegistry)
    assert.equal(editorLanguageRegistryRevision(), revision + 1)
    assert.deepEqual(events, [revision + 1])
    setEditorLanguageRegistry(fakeRegistry)
    assert.equal(editorLanguageRegistryRevision(), revision + 1, '重复设置同一实例是空操作')
    assert.equal(events.length, 1)

    assert.deepEqual(loadedLanguageFor('src/readme.md'), [], '该语言有 v2 贡献但未加载：纯文本')
    assert.deepEqual(loadedLanguageFor('src/app.js'), [], '该文件没有 v2 贡献：纯文本')
    assert.deepEqual(loadedLanguageFor('src/notes.unknownext'), [])

    const v2Extension = indentUnit.of('  ')
    rememberContributionLanguage(markdownContribution, v2Extension)
    assert.equal(loadedLanguageFor('src/readme.md'), v2Extension)
    assert.equal(loadedLanguageFor('docs/GUIDE.MD'), v2Extension, '扩展名大小写不影响命中同一语言缓存')

    // 贡献被替换：旧缓存失效（身份不匹配），新贡献重新走异步加载（这里是纯文本）。
    currentMarkdownContribution = { id: 'markdown-editor-2', languageId: 'markdown', editing: { tabSize: 4 } }
    assert.deepEqual(loadedLanguageFor('src/readme.md'), [])
    // 旧贡献的缓存请求在替换后不生效。
    rememberContributionLanguage(markdownContribution, v2Extension)
    assert.deepEqual(loadedLanguageFor('src/readme.md'), [])
    // 新贡献可缓存。
    const replacementExtension = indentUnit.of('    ')
    rememberContributionLanguage(currentMarkdownContribution, replacementExtension)
    assert.equal(loadedLanguageFor('src/readme.md'), replacementExtension)

    // 清空注册表：回到纯文本（没有任何静态表回退）；退订后不再收到通知。
    unsubscribe()
    setEditorLanguageRegistry(undefined)
    assert.equal(getEditorLanguageRegistry(), undefined)
    assert.equal(editorLanguageRegistryRevision(), revision + 2)
    assert.equal(events.length, 1, '退订后不再收到通知')
    assert.deepEqual(loadedLanguageFor('src/readme.md'), [])
    assert.equal(editorLanguageRegistryRevision(), revision + 2)
    // 没有注册表时 remember 是空操作；不会抛。
    rememberContributionLanguage(markdownContribution, v2Extension)
    assert.deepEqual(loadedLanguageFor('src/readme.md'), [])
  } finally {
    setEditorLanguageRegistry(undefined)
  }
})

test('languages.ts：注册表内容 revision 变化转发；语法状态通知与旧注册表通知被过滤', () => {
  try {
    let revision = 0
    const listeners = new Set()
    const fakeRegistry = {
      resolveFile: () => ({}),
      get: () => undefined,
      loadSyntax: async () => undefined,
      getRevision: () => revision,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    setEditorLanguageRegistry(fakeRegistry)
    assert.equal(listeners.size, 1, '接入后订阅注册表内容')
    const start = editorLanguageRegistryRevision()

    // 语法加载状态变化：只通知订阅者但不改内容 revision → 不转发给编辑器。
    for (const listener of [...listeners]) listener()
    assert.equal(editorLanguageRegistryRevision(), start)

    // 内容变化（注册/注销语言或贡献）：revision +1 → 转发（服务版本号 +1）。
    revision += 1
    for (const listener of [...listeners]) listener()
    assert.equal(editorLanguageRegistryRevision(), start + 1)

    // 切走注册表：退订旧表；旧表之后的任何通知都不再生效。
    setEditorLanguageRegistry(undefined)
    assert.equal(listeners.size, 0)
    const afterClear = editorLanguageRegistryRevision()
    assert.equal(afterClear, start + 2)
    revision += 1
    for (const listener of [...listeners]) listener()
    assert.equal(editorLanguageRegistryRevision(), afterClear)
  } finally {
    setEditorLanguageRegistry(undefined)
  }
})

// ─────────────────────────── W2 片段补全消费层 ───────────────────────────

test('snippetApplySpec：多行文本替换当前词、$0 光标与边界 clamp', () => {
  const text = 'def name(args):\n    return name'
  const insertState = EditorState.create({ doc: 'prefix def' }).update(
    snippetApplySpec(text, 10, 7, 10),
  ).state
  assert.equal(insertState.doc.toString(), `prefix ${text}`)
  assert.deepEqual(insertState.selection.main.head, 7 + 10)
  assert.deepEqual(insertState.selection.main.anchor, 7 + 10)

  // `$0` 在文本中间：只移动光标，不丢 `$0` 之后的文本。
  const tail = EditorState.create({ doc: 'abc' }).update(snippetApplySpec('beforeAFTER', 6, 0, 3)).state
  assert.equal(tail.doc.toString(), 'beforeAFTER')
  assert.equal(tail.selection.main.head, 6)

  // 越界 / 非法偏移 clamp 到 [0, text.length]。
  assert.equal(
    EditorState.create({ doc: '' }).update(snippetApplySpec('abc', 99, 0, 0)).state.selection.main.head,
    3,
  )
  assert.equal(
    EditorState.create({ doc: '' }).update(snippetApplySpec('abc', -3, 0, 0)).state.selection.main.head,
    0,
  )
  assert.equal(
    EditorState.create({ doc: '' }).update(snippetApplySpec('abc', Number.NaN, 0, 0)).state.selection.main.head,
    3,
  )

  // 第一个占位符默认文本：选区从 cursorOffset 到 selectionEndOffset；越界结束偏移被 clamp。
  const selected = EditorState.create({ doc: 'for' }).update(
    snippetApplySpec('for (int i = 0; ...)', 9, 0, 3, 10),
  ).state
  assert.equal(selected.selection.main.anchor, 9)
  assert.equal(selected.selection.main.head, 10)
  const clampedSelection = EditorState.create({ doc: '' }).update(
    snippetApplySpec('abc', 0, 0, 0, 99),
  ).state
  assert.equal(clampedSelection.selection.main.anchor, 0)
  assert.equal(clampedSelection.selection.main.head, 3)
  const backwardsSelection = EditorState.create({ doc: '' }).update(
    snippetApplySpec('abc', 2, 0, 0, 1),
  ).state
  assert.equal(backwardsSelection.selection.main.anchor, 2)
  assert.equal(backwardsSelection.selection.main.head, 2, '结束偏移小于光标时不产生反向选区')
})

test('snippetCompletionOption(s)：映射为 type=snippet，apply 替换并设置光标（含多行）', () => {
  const item = {
    label: 'fakeSnippet',
    kind: 'snippet',
    detail: 'Fake detail',
    insertText: 'line1\nline2',
    insertTextFormat: 'plainText',
    data: { cursorOffset: 2 },
  }
  const option = snippetCompletionOption(item)
  assert.equal(option.label, 'fakeSnippet')
  assert.equal(option.type, 'snippet')
  assert.equal(option.detail, 'Fake detail')
  assert.equal(typeof option.apply, 'function')
  assert.ok(option.boost > 1_000_000_000, '内置片段必须高于 LSP filter:false 候选的排序分')

  // apply 是自定义函数：用假的 view 捕获 dispatch 的 TransactionSpec。
  const dispatches = []
  const fakeView = { dispatch: (spec) => dispatches.push(spec) }
  option.apply(fakeView, option, 2, 5)
  assert.equal(dispatches.length, 1)
  const spec = dispatches[0]
  assert.deepEqual(spec.changes, { from: 2, to: 5, insert: 'line1\nline2' })
  assert.deepEqual(spec.selection, { anchor: 4 })
  assert.equal(spec.userEvent, 'input.complete')
  assert.equal(spec.scrollIntoView, true)
  assert.notEqual(spec.annotations, undefined, '自定义 apply 带上 pickedCompletion 注解')
  // 在真实 EditorState 上执行同一规格，验证多行插入结果。
  const next = EditorState.create({ doc: 'xxOLD' }).update({
    changes: spec.changes,
    selection: spec.selection,
    userEvent: spec.userEvent,
    scrollIntoView: spec.scrollIntoView,
    annotations: spec.annotations,
  }).state
  assert.equal(next.doc.toString(), 'xxline1\nline2')
  assert.equal(next.selection.main.head, 4)

  // data.selectionEndOffset：选中首个占位符默认文本，输入可直接替换。
  const selecting = snippetCompletionOption({
    label: 'forItem',
    insertText: 'for (int i = 0; ...)',
    data: { cursorOffset: 9, selectionEndOffset: 10 },
  })
  const selectionDispatches = []
  selecting.apply({ dispatch: (spec) => selectionDispatches.push(spec) }, selecting, 0, 3)
  assert.deepEqual(selectionDispatches[0].changes, { from: 0, to: 3, insert: 'for (int i = 0; ...)' })
  assert.deepEqual(selectionDispatches[0].selection, { anchor: 9, head: 10 })
  const selectingState = EditorState.create({ doc: 'for' }).update(selectionDispatches[0]).state
  assert.equal(selectingState.sliceDoc(selectingState.selection.main.from, selectingState.selection.main.to), 'i')

  // 没有 data.cursorOffset：落末尾；没有 insertText：回退 label；sortText 透传。
  const noMeta = snippetCompletionOption({ label: 'fallback', sortText: 'z' })
  assert.equal(noMeta.sortText, 'z')
  const dispatches2 = []
  noMeta.apply({ dispatch: (s) => dispatches2.push(s) }, noMeta, 0, 0)
  assert.deepEqual(dispatches2[0].changes, { from: 0, to: 0, insert: 'fallback' })
  assert.deepEqual(dispatches2[0].selection, { anchor: 8 })

  // 非法项安静跳过。
  assert.equal(snippetCompletionOption(undefined), undefined)
  assert.equal(snippetCompletionOption(null), undefined)
  assert.equal(snippetCompletionOption({}), undefined)
  assert.equal(snippetCompletionOption({ label: '' }), undefined)
  assert.deepEqual(snippetCompletionOptions(null), [])
  assert.deepEqual(snippetCompletionOptions([]), [])
  assert.deepEqual(
    snippetCompletionOptions([null, {}, { label: '' }, { label: 'ok' }]).map((entry) => entry.label),
    ['ok'],
  )
})

test('snippetAutocompleteSource：按词触发、动态读取 registry、空/异常安静降级', () => {
  const calls = []
  let items = [
    { label: 'def', kind: 'snippet', detail: 'Function definition', insertText: 'def name():\n    pass', data: { cursorOffset: 4 } },
    { label: 'defn', kind: 'snippet', detail: 'Alias', insertText: 'def name():\n    pass', data: { cursorOffset: 4 } },
    { label: 'if', kind: 'snippet', detail: 'If', insertText: 'if True:\n    pass', data: { cursorOffset: 2 } },
  ]
  const registry = {
    snippetCompletions(languageId) {
      calls.push(languageId)
      return items
    },
  }
  const source = snippetAutocompleteSource(registry, 'fake')
  assert.equal(typeof source, 'function')

  const defState = EditorState.create({ doc: 'def' })
  const result = source(new CompletionContext(defState, 3, false))
  assert.ok(result !== null)
  assert.equal(result.from, 0, '从当前词开头替换')
  assert.equal(result.options.length, 3)
  assert.equal(result.options[0].type, 'snippet')
  assert.equal(result.options[0].detail, 'Function definition')
  assert.ok(result.validFor instanceof RegExp)
  assert.ok(result.validFor.test('defn'))
  assert.equal(result.validFor.test('def name'), false)
  assert.deepEqual(calls, ['fake'])

  // 空白处非显式不触发；显式 Ctrl-Space 触发（from=光标处）。
  const spaceState = EditorState.create({ doc: 'x ' })
  assert.equal(source(new CompletionContext(spaceState, 2, false)), null)
  const explicit = source(new CompletionContext(spaceState, 2, true))
  assert.ok(explicit !== null)
  assert.equal(explicit.from, 2)

  // 每次触发现取 registry：片段注册/注销后无需重建 source。
  items = [{ label: 'later', kind: 'snippet', detail: 'Later', insertText: 'later()' }]
  const later = source(new CompletionContext(EditorState.create({ doc: 'la' }), 2, false))
  assert.deepEqual(later.options.map((option) => option.label), ['later'])
  items = []
  assert.equal(source(new CompletionContext(EditorState.create({ doc: 'la' }), 2, false)), null)

  // 缺注册表 / 缺方法 / 非法 languageId → undefined；查询抛错 → null。
  assert.equal(snippetAutocompleteSource(undefined, 'fake'), undefined)
  assert.equal(snippetAutocompleteSource({}, 'fake'), undefined)
  assert.equal(snippetAutocompleteSource(registry, ''), undefined)
  assert.equal(snippetAutocompleteSource(registry, undefined), undefined)
  const throwingSource = snippetAutocompleteSource(
    {
      snippetCompletions() {
        throw new Error('boom')
      },
    },
    'fake',
  )
  assert.equal(throwingSource(new CompletionContext(EditorState.create({ doc: 'x' }), 1, true)), null)

  // 只有非法项：返回 null 而不是空 options 的 result。
  const invalidSource = snippetAutocompleteSource({ snippetCompletions: () => [{ label: '' }] }, 'fake')
  assert.equal(invalidSource(new CompletionContext(EditorState.create({ doc: 'x' }), 1, true)), null)
})

test('snippetAutocompleteSourceForFile：先按文件解析 v2 语言，再取该语言片段源', () => {
  const calls = []
  const descriptor = { id: 'fake', name: 'Fake', fileMatch: { extensions: ['.fake'] } }
  const contribution = { id: 'fake-editor', languageId: 'fake' }
  const registry = {
    resolveFile(file) {
      return file.endsWith('.fake') ? { descriptor, contribution } : {}
    },
    snippetCompletions(languageId) {
      calls.push(languageId)
      return languageId === 'fake'
        ? [{ label: 'hi', kind: 'snippet', detail: 'Hi', insertText: 'hello()' }]
        : []
    },
  }
  const source = snippetAutocompleteSourceForFile(registry, 'src/a.fake')
  assert.equal(typeof source, 'function')
  const result = source(new CompletionContext(EditorState.create({ doc: 'hi' }), 2, false))
  assert.deepEqual(result.options.map((option) => option.label), ['hi'])
  assert.deepEqual(calls, ['fake', 'fake'], '创建 source 时预检一次 + 触发时现取一次')

  assert.equal(snippetAutocompleteSourceForFile(registry, 'src/a.unknown'), undefined)
  assert.equal(snippetAutocompleteSourceForFile(undefined, 'src/a.fake'), undefined)
  assert.equal(
    snippetAutocompleteSourceForFile(
      {
        resolveFile() {
          throw new Error('bad resolve')
        },
        snippetCompletions: () => [{ label: 'x', insertText: 'x' }],
      },
      'a.fake',
    ),
    undefined,
  )
})

test('completionExtension：无 LSP host 也能只装片段源；与 host 共存时共用一个 autocompletion', () => {
  const registry = {
    snippetCompletions: () => [
      { label: 'fakeSnippet', kind: 'snippet', detail: 'Fake', insertText: 'one\ntwo', data: { cursorOffset: 3 } },
    ],
  }
  const source = snippetAutocompleteSource(registry, 'fake')
  const snippetOnly = completionExtension(undefined, [source])
  assert.ok(Array.isArray(snippetOnly) && snippetOnly.length > 0)
  const state = EditorState.create({ doc: 'fake', extensions: snippetOnly })
  assert.equal(completionStatus(state), null)
  const bindings = state.facet(keymap).flat()
  assert.equal(bindings.some((binding) => binding.key === 'Ctrl-Space'), true)
  assert.equal(bindings.some((binding) => binding.key === 'Tab'), true)

  // host 与片段源并存：一个 autocompletion（同一组键位，不重复挂两次）。
  const withHost = completionExtension({ sessionId: 's-1', path: 'src/a.fake' }, [source])
  const combined = EditorState.create({ doc: 'fake', extensions: withHost })
  assert.equal(combined.facet(keymap).flat().filter((binding) => binding.key === 'Tab').length, 1)
  // 两者都没有：空数组，保持原状。
  assert.deepEqual(completionExtension(undefined, []), [])
  assert.deepEqual(completionExtension(undefined, [undefined, null]), [])
})
