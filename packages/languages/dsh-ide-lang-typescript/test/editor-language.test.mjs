/**
 * W5：TypeScript / JavaScript 编辑器语言贡献（`src/client/editor-language.ts`）测试。
 *
 * 覆盖：两门语言描述符与编辑器贡献形状、snippet 数据与
 * `snippets/javascript.json` / `snippets/typescript.json` 同源一致、无 LSP 时经
 * v2 客户端注册表独立查询编辑元数据/片段/结构兜底、大纲/折叠纯函数、manifest
 * 对账与客户端入口可选服务注入。
 *
 * 依赖编译产物：
 * - 本包客户端编译到 `.scratch/client`（package.json test 脚本先编译）；
 * - `dsh-ide-languages` 的 `lib/client/{registry,snippets}.js`（lead 统一构建）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const {
  languageDescriptorProblem,
  editorContributionProblem,
  isRange,
  isOutlineItem,
  isFoldingRange,
  reconcileEditorManifest,
  validateManifest,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')
const {
  JAVASCRIPT_LANGUAGE_DESCRIPTOR,
  TYPESCRIPT_LANGUAGE_DESCRIPTOR,
  JAVASCRIPT_EDITOR_CONTRIBUTION,
  TYPESCRIPT_EDITOR_CONTRIBUTION,
  JAVASCRIPT_SNIPPETS,
  TYPESCRIPT_SNIPPETS,
  javascriptOutline,
  javascriptFold,
  typescriptOutline,
  typescriptFold,
  registerTypeScriptEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import(
  '../../../base/dsh-ide-languages/lib/client/registry.js'
)
const { parseSnippetFile, parseSnippets, expandSnippet, snippetCompletionItems } = await import(
  '../../../base/dsh-ide-languages/lib/client/snippets.js'
)

const MANIFEST = JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))

const SCRIPT_EDITING = {
  lineComments: ['//'],
  blockComment: { start: '/*', end: '*/' },
  brackets: [
    { open: '(', close: ')' },
    { open: '[', close: ']' },
    { open: '{', close: '}' },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
    { open: '`', close: '`' },
  ],
  autoCloseBefore: ')]}:;,',
  wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$',
  tabSize: 2,
  hardTabs: false,
  indent: {
    unit: 2,
    useTabs: false,
    indentOnInput: ['{', '[', '('],
    dedentOnInput: ['}', ']', ')'],
    brackets: ['{', '[', '('],
  },
}

const JS_SOURCE = [
  '// utility',
  'function greet(name) {',
  '  if (!name) {',
  "    return 'hello'",
  '  }',
  '  return `hello ${name}`',
  '}',
  '',
  'class Greeter {',
  '  constructor(name) {',
  '    this.name = name',
  '  }',
  '',
  '  greet() {',
  '    return `hello ${this.name}`',
  '  }',
  '}',
  '',
  'const twice = (value) => {',
  '  return value * 2',
  '}',
].join('\n')

const TS_SOURCE = [
  "import type { User } from './types'",
  '',
  'interface Greeter {',
  '  name: string',
  '  greet(): string',
  '}',
  '',
  'type UserId = string',
  '',
  'class Person implements Greeter {',
  '  name: string',
  '',
  '  constructor(name: string) {',
  '    this.name = name',
  '  }',
  '',
  '  greet(): string {',
  '    return `hello ${this.name}`',
  '  }',
  '}',
  '',
  'function greetUser(user: User): string {',
  '  if (!user) {',
  "    return ''",
  '  }',
  '  return `hello ${user.name}`',
  '}',
].join('\n')

/** 校验大纲条目都带合法 0-based Range。 */
function assertOutline(items) {
  assert.ok(Array.isArray(items))
  for (const item of items) {
    assert.equal(isOutlineItem(item), true, JSON.stringify(item))
    assert.equal(isRange(item.range), true, JSON.stringify(item))
    assert.ok(item.selectionRange === undefined || isRange(item.selectionRange))
  }
}

/** 校验折叠范围都合法且跨行。 */
function assertFolding(ranges, lineCount) {
  assert.ok(Array.isArray(ranges))
  for (const range of ranges) {
    assert.equal(isFoldingRange(range), true, JSON.stringify(range))
    assert.ok(range.startLine >= 0 && range.endLine < lineCount)
    assert.ok(range.endLine > range.startLine)
  }
}

test('语言描述符与编辑器贡献通过 shared 契约校验', () => {
  assert.equal(languageDescriptorProblem(JAVASCRIPT_LANGUAGE_DESCRIPTOR), undefined)
  assert.equal(languageDescriptorProblem(TYPESCRIPT_LANGUAGE_DESCRIPTOR), undefined)
  assert.deepEqual(JAVASCRIPT_LANGUAGE_DESCRIPTOR, {
    id: 'javascript',
    name: 'JavaScript',
    fileMatch: { extensions: ['.js', '.jsx', '.mjs', '.cjs'] },
  })
  assert.deepEqual(TYPESCRIPT_LANGUAGE_DESCRIPTOR, {
    id: 'typescript',
    name: 'TypeScript',
    fileMatch: { extensions: ['.ts', '.tsx', '.mts', '.cts'] },
  })

  assert.equal(editorContributionProblem(JAVASCRIPT_EDITOR_CONTRIBUTION), undefined)
  assert.equal(editorContributionProblem(TYPESCRIPT_EDITOR_CONTRIBUTION), undefined)
  assert.equal(JAVASCRIPT_EDITOR_CONTRIBUTION.id, 'javascript-editor')
  assert.equal(JAVASCRIPT_EDITOR_CONTRIBUTION.languageId, 'javascript')
  assert.equal(TYPESCRIPT_EDITOR_CONTRIBUTION.id, 'typescript-editor')
  assert.equal(TYPESCRIPT_EDITOR_CONTRIBUTION.languageId, 'typescript')
  assert.deepEqual(JAVASCRIPT_EDITOR_CONTRIBUTION.editing, SCRIPT_EDITING)
  assert.deepEqual(TYPESCRIPT_EDITOR_CONTRIBUTION.editing, SCRIPT_EDITING)
  assert.deepEqual(JAVASCRIPT_EDITOR_CONTRIBUTION.snippets, ['snippets/javascript.json'])
  assert.deepEqual(TYPESCRIPT_EDITOR_CONTRIBUTION.snippets, ['snippets/typescript.json'])
  assert.equal(typeof JAVASCRIPT_EDITOR_CONTRIBUTION.syntax?.load, 'function')
  assert.equal(typeof TYPESCRIPT_EDITOR_CONTRIBUTION.syntax?.load, 'function')
  assert.equal(typeof JAVASCRIPT_EDITOR_CONTRIBUTION.structure?.outline, 'function')
  assert.equal(typeof JAVASCRIPT_EDITOR_CONTRIBUTION.structure?.fold, 'function')
  assert.equal(typeof TYPESCRIPT_EDITOR_CONTRIBUTION.structure?.outline, 'function')
  assert.equal(typeof TYPESCRIPT_EDITOR_CONTRIBUTION.structure?.fold, 'function')
})

test('内联片段与 snippets/*.json 同源，且可被 snippet 引擎解析/展开/生成补全', () => {
  for (const [file, inline, languageId, expectedKeys] of [
    ['javascript.json', JAVASCRIPT_SNIPPETS, 'javascript', ['function', 'const', 'if', 'for', 'class']],
    ['typescript.json', TYPESCRIPT_SNIPPETS, 'typescript', ['interface', 'type', 'function', 'class', 'import']],
  ]) {
    const fileText = readFileSync(new URL(`../snippets/${file}`, import.meta.url), 'utf8')
    const fileJson = JSON.parse(fileText)
    assert.deepEqual(inline, fileJson, `${file} 必须与内联片段完全一致`)
    assert.deepEqual(parseSnippetFile(fileText), fileJson)
    assert.deepEqual(parseSnippets(fileJson), inline)
    for (const key of expectedKeys) assert.ok(Object.hasOwn(inline, key), `${file} 缺少 ${key}`)

    const items = snippetCompletionItems(inline, languageId)
    const labels = items.map((item) => item.label)
    for (const key of expectedKeys) {
      const prefix = typeof inline[key].prefix === 'string' ? inline[key].prefix : inline[key].prefix[0]
      assert.ok(labels.includes(prefix), `${file} 缺补全项 ${prefix}`)
    }
    assert.ok(items.every((item) => item.insertTextFormat === 'snippet' && item.kind === 'snippet'))
    assert.ok(items.every((item) => item.detail === inline[Object.keys(inline).find((name) => {
      const prefix = inline[name].prefix
      return Array.isArray(prefix) ? prefix.includes(item.label) : prefix === item.label
    })].description))
    assert.deepEqual(snippetCompletionItems(inline, 'other-language'), [])
  }

  const jsFunction = snippetCompletionItems(JAVASCRIPT_SNIPPETS, 'javascript').find(
    (item) => item.label === 'function',
  )
  assert.equal(jsFunction?.detail, 'Function declaration')
  assert.equal(
    expandSnippet(jsFunction?.insertText ?? '').text,
    'function name(params) {\n  return\n}',
  )
  const tsType = snippetCompletionItems(TYPESCRIPT_SNIPPETS, 'typescript').find(
    (item) => item.label === 'type',
  )
  assert.equal(expandSnippet(tsType?.insertText ?? '').text, 'type Name = string')
})

test('注册到 v2 注册表后，两门语言可独立解析、查元数据/片段/结构并懒加载语法', async () => {
  const registry = new EditorLanguageRegistry()
  const dispose = registerTypeScriptEditorLanguage(registry)

  for (const extension of ['.js', '.jsx', '.mjs', '.cjs']) {
    assert.equal(registry.languageOf(`src/a${extension}`), 'javascript', extension)
  }
  for (const extension of ['.ts', '.tsx', '.mts', '.cts']) {
    assert.equal(registry.languageOf(`src/a${extension}`), 'typescript', extension)
  }
  assert.equal(registry.languageOf('src/App.vue'), undefined)
  assert.equal(registry.languageOf('src/Main.java'), undefined)

  const resolvedJs = registry.resolveFile('pkg/app.jsx')
  assert.equal(resolvedJs.descriptor, JAVASCRIPT_LANGUAGE_DESCRIPTOR)
  assert.equal(resolvedJs.contribution, JAVASCRIPT_EDITOR_CONTRIBUTION)
  const resolvedTs = registry.resolveFile('pkg/app.tsx')
  assert.equal(resolvedTs.descriptor, TYPESCRIPT_LANGUAGE_DESCRIPTOR)
  assert.equal(resolvedTs.contribution, TYPESCRIPT_EDITOR_CONTRIBUTION)
  assert.deepEqual(registry.resolveFile('pkg/notes.txt'), {})

  for (const [languageId, contribution, snippets] of [
    ['javascript', JAVASCRIPT_EDITOR_CONTRIBUTION, JAVASCRIPT_SNIPPETS],
    ['typescript', TYPESCRIPT_EDITOR_CONTRIBUTION, TYPESCRIPT_SNIPPETS],
  ]) {
    assert.equal(registry.has(languageId), true)
    assert.deepEqual(registry.editingOf(languageId), contribution.editing)
    assert.deepEqual(registry.snippetsOf(languageId), contribution.snippets)
    assert.equal(registry.structureOf(languageId), contribution.structure)
    assert.equal(registry.syntaxStateOf(languageId), 'idle', '注册不触发语法加载')
    assert.deepEqual(registry.snippetCompletions('not-a-language'), [])
    const sample = languageId === 'javascript' ? JS_SOURCE : TS_SOURCE
    const outline = await registry.structureOf(languageId).outline({ languageId, text: sample })
    const fold = await registry.structureOf(languageId).fold({ languageId, text: sample })
    assert.ok(outline.length > 0)
    assert.ok(fold.length > 0)

    const completions = registry.snippetCompletions(languageId)
    assert.ok(completions.length >= Object.keys(snippets).length)
    const expectedCompletions = []
    for (const [name, definition] of Object.entries(snippets)) {
      const prefixes = Array.isArray(definition.prefix) ? definition.prefix : [definition.prefix]
      const body = Array.isArray(definition.body) ? definition.body.join('\n') : definition.body
      const expanded = expandSnippet(body)
      for (const prefix of prefixes) {
        expectedCompletions.push({
          label: prefix,
          kind: 'snippet',
          detail: definition.description ?? name,
          insertText: expanded.text,
          insertTextFormat: 'plainText',
          cursorOffset: expanded.cursorOffset,
        })
      }
    }
    assert.deepEqual(
      completions.map((item) => ({
        label: item.label,
        kind: item.kind,
        detail: item.detail,
        insertText: item.insertText,
        insertTextFormat: item.insertTextFormat,
        cursorOffset: item.data?.cursorOffset,
      })),
      expectedCompletions,
      `${languageId} 片段补全与 JSON 定义的前缀/说明/展开文本一一对应`,
    )
    assert.equal(completions.some((item) => item.insertText?.includes('${')), false)

    const support = await registry.loadSyntax(languageId)
    assert.ok(support !== undefined && support.extension !== undefined)
    assert.equal(support.languageId, languageId)
    assert.equal(registry.syntaxStateOf(languageId), 'loaded')
    assert.equal(await registry.loadSyntax(languageId), support, '缓存命中返回同一对象')
  }

  assert.equal(registry.has('vue'), false)
  assert.equal(registry.has('java'), false)

  // manifest 的 editor 数组与贡献一一匹配，客户端对账通过。
  assert.deepEqual(MANIFEST.editor, [
    { id: 'javascript-editor', languageId: 'javascript', syntax: true, snippets: ['snippets/javascript.json'] },
    { id: 'typescript-editor', languageId: 'typescript', syntax: true, snippets: ['snippets/typescript.json'] },
  ])
  const validation = validateManifest(MANIFEST)
  assert.equal(validation.ok, true, JSON.stringify(validation.issues ?? []))
  assert.deepEqual(registry.reconcileManifest(MANIFEST), { ok: true, issues: [] })
  assert.equal(reconcileEditorManifest(MANIFEST, registry.list()).ok, true)

  // 注销闭包幂等：语言描述符、贡献与片段一并移除。
  dispose()
  dispose()
  for (const languageId of ['javascript', 'typescript']) {
    assert.equal(registry.language(languageId), undefined)
    assert.equal(registry.has(languageId), false)
    assert.equal(registry.get(languageId), undefined)
    assert.deepEqual(registry.snippetCompletions(languageId), [])
    assert.deepEqual(registry.snippetsOf(languageId), [])
  }
  assert.deepEqual(registry.resolveFile('pkg/app.ts'), {})
  assert.deepEqual(registry.languages(), [])
})

test('loadSyntax 对每门语言只调用一次 load()（缓存命中与并发去重）', async () => {
  for (const [languageId, descriptor, contribution] of [
    ['javascript', JAVASCRIPT_LANGUAGE_DESCRIPTOR, JAVASCRIPT_EDITOR_CONTRIBUTION],
    ['typescript', TYPESCRIPT_LANGUAGE_DESCRIPTOR, TYPESCRIPT_EDITOR_CONTRIBUTION],
  ]) {
    const registry = new EditorLanguageRegistry()
    let calls = 0
    registry.registerLanguage(descriptor)
    registry.register({
      ...contribution,
      syntax: {
        load: async () => {
          calls += 1
          return contribution.syntax.load()
        },
      },
    })
    const [first, second] = await Promise.all([
      registry.loadSyntax(languageId),
      registry.loadSyntax(languageId),
    ])
    const third = await registry.loadSyntax(languageId)
    assert.ok(first !== undefined && first.extension !== undefined)
    assert.equal(second, first)
    assert.equal(third, first)
    assert.equal(calls, 1)
  }
})

test('registerTypeScriptEditorLanguage：注册失败时回滚已注册条目', () => {
  const events = []
  let languageCalls = 0
  let contributionCalls = 0
  const failingOnContribution = {
    registerLanguage() {
      const id = languageCalls
      languageCalls += 1
      return () => events.push(`dispose-language:${id}`)
    },
    register() {
      const id = contributionCalls
      contributionCalls += 1
      // 第二份贡献注册失败：之前的两个语言与第一份贡献都要回滚。
      if (id === 1) throw new Error('contrib conflict')
      return () => events.push(`dispose-contribution:${id}`)
    },
  }
  assert.throws(
    () => registerTypeScriptEditorLanguage(failingOnContribution),
    /contrib conflict/,
  )
  assert.deepEqual(events, [
    'dispose-contribution:0',
    'dispose-language:1',
    'dispose-language:0',
  ])

  const disposedOnSnippets = []
  let languageCount = 0
  let contributionCount = 0
  let snippetCount = 0
  const failingOnSnippets = {
    registerLanguage() {
      const id = languageCount
      languageCount += 1
      return () => disposedOnSnippets.push(`language:${id}`)
    },
    register() {
      contributionCount += 1
      const id = contributionCount
      return () => disposedOnSnippets.push(`contribution:${id}`)
    },
    registerSnippetDefinitions() {
      snippetCount += 1
      if (snippetCount === 2) throw new Error('snippets conflict')
      const id = snippetCount
      return () => disposedOnSnippets.push(`snippets:${id}`)
    },
  }
  assert.throws(
    () => registerTypeScriptEditorLanguage(failingOnSnippets),
    /snippets conflict/,
  )
  assert.deepEqual(disposedOnSnippets.sort(), [
    'contribution:1',
    'contribution:2',
    'language:0',
    'language:1',
    'snippets:1',
  ])

  // 可选的 registerSnippetDefinitions 缺席时照常注册语言与贡献。
  const withoutSnippets = []
  const minimalRegistry = {
    registerLanguage(descriptor) {
      withoutSnippets.push(`language:${descriptor.id}`)
      return () => {}
    },
    register(contribution) {
      withoutSnippets.push(`contribution:${contribution.id}`)
      return () => {}
    },
  }
  const dispose = registerTypeScriptEditorLanguage(minimalRegistry)
  assert.deepEqual(withoutSnippets, [
    'language:javascript',
    'language:typescript',
    'contribution:javascript-editor',
    'contribution:typescript-editor',
  ])
  dispose()
})

test('javascriptOutline/javascriptFold 与 typescriptOutline/typescriptFold：正则版结构兜底', () => {
  const jsInput = { languageId: 'javascript', text: JS_SOURCE }
  const jsOutline = javascriptOutline(jsInput)
  assertOutline(jsOutline)
  assert.deepEqual(
    jsOutline.map((item) => [item.name, item.kind]),
    [
      ['greet', 'function'],
      ['Greeter', 'class'],
      ['constructor', 'constructor'],
      ['greet', 'method'],
      ['twice', 'function'],
    ],
  )
  assert.deepEqual(jsOutline[0].range, {
    start: { line: 1, character: 0 },
    end: { line: 6, character: 1 },
  })
  assert.deepEqual(jsOutline[0].selectionRange, {
    start: { line: 1, character: 9 },
    end: { line: 1, character: 14 },
  })
  const jsFold = javascriptFold(jsInput)
  assertFolding(jsFold, JS_SOURCE.split('\n').length)
  assert.deepEqual(jsFold, [
    { startLine: 1, endLine: 6 },
    { startLine: 2, endLine: 4 },
    { startLine: 8, endLine: 16 },
    { startLine: 9, endLine: 11 },
    { startLine: 13, endLine: 15 },
    { startLine: 18, endLine: 20 },
  ])

  const tsInput = { languageId: 'typescript', text: TS_SOURCE }
  const tsOutline = typescriptOutline(tsInput)
  assertOutline(tsOutline)
  assert.deepEqual(
    tsOutline.map((item) => [item.name, item.kind]),
    [
      ['Greeter', 'interface'],
      ['greet', 'method'],
      ['UserId', 'type'],
      ['Person', 'class'],
      ['constructor', 'constructor'],
      ['greet', 'method'],
      ['greetUser', 'function'],
    ],
  )
  assert.deepEqual(tsOutline[0].range, {
    start: { line: 2, character: 0 },
    end: { line: 5, character: 1 },
  })
  assert.deepEqual(tsOutline[0].selectionRange, {
    start: { line: 2, character: 10 },
    end: { line: 2, character: 17 },
  })
  assert.equal(tsOutline[1].range.start.line, 4, 'interface 成员省略分号也能识别')
  assert.equal(tsOutline[3].range.start.line, 9)
  assert.equal(tsOutline[6].range.start.line, 21)
  const tsFold = typescriptFold(tsInput)
  assertFolding(tsFold, TS_SOURCE.split('\n').length)
  assert.deepEqual(tsFold, [
    { startLine: 2, endLine: 5 },
    { startLine: 9, endLine: 19 },
    { startLine: 12, endLine: 14 },
    { startLine: 16, endLine: 18 },
    { startLine: 21, endLine: 26 },
    { startLine: 22, endLine: 24 },
  ])

  // JavaScript 模式不识别 TS 独有的 interface / type。
  assert.equal(
    javascriptOutline({ languageId: 'javascript', text: TS_SOURCE }).some(
      (item) => item.kind === 'interface' || item.kind === 'type',
    ),
    false,
  )

  // 空文本 / CRLF / 单行块 / 字符串和注释里的花括号。
  assert.deepEqual(javascriptOutline({ languageId: 'javascript', text: '' }), [])
  assert.deepEqual(javascriptFold({ languageId: 'javascript', text: '' }), [])
  assert.deepEqual(typescriptOutline({ languageId: 'typescript', text: '' }), [])
  assert.deepEqual(typescriptFold({ languageId: 'typescript', text: '' }), [])
  const single = 'function single() { return 1 }'
  assert.deepEqual(
    javascriptOutline({ languageId: 'javascript', text: single }).map((item) => item.name),
    ['single'],
  )
  assert.deepEqual(javascriptFold({ languageId: 'javascript', text: single }), [], '单行块不产生折叠')
  const crlf = 'function f() {\r\n  return 1\r\n}\r\n'
  assert.deepEqual(javascriptFold({ languageId: 'javascript', text: crlf }), [
    { startLine: 0, endLine: 2 },
  ])
  assert.deepEqual(javascriptOutline({ languageId: 'javascript', text: crlf })[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 2, character: 1 },
  })
  const bracesInStrings = [
    'const text = "}"',
    '// } 不是块',
    'function after() {',
    '  return "{ "',
    '}',
  ].join('\n')
  assert.deepEqual(javascriptFold({ languageId: 'javascript', text: bracesInStrings }), [
    { startLine: 2, endLine: 4 },
  ])
  assert.deepEqual(javascriptOutline({ languageId: 'javascript', text: 'just text\nno defs here' }), [])
})

test('客户端入口：可选 devtoolsEditorLanguages 注入时注册两门语言，缺席时不抛', async () => {
  const entry = await import('../.scratch/client/client/index.js')
  const registry = new EditorLanguageRegistry()
  const disposers = []
  const scope = {
    devtoolsEditorLanguages: registry,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
  }
  const ctx = {
    inject(names, callback) {
      if (names.includes('devtoolsEditorLanguages')) callback(scope)
      // locale / run anchors 等其它服务缺席时回调不执行。
    },
  }
  await entry.apply(ctx)
  assert.equal(registry.languageOf('a.ts'), 'typescript')
  assert.equal(registry.resolveFile('a.js').contribution?.id, 'javascript-editor')
  assert.equal(registry.resolveFile('a.ts').contribution?.id, 'typescript-editor')
  assert.ok(registry.snippetCompletions('javascript').length > 0)
  assert.ok(registry.snippetCompletions('typescript').length > 0)
  assert.deepEqual(registry.reconcileManifest(MANIFEST), { ok: true, issues: [] })
  for (const dispose of [...disposers].reverse()) dispose()
  assert.equal(registry.has('javascript'), false)
  assert.equal(registry.has('typescript'), false)
  assert.deepEqual(registry.languages(), [])

  // 通过 scope.get('devtoolsEditorLanguages') 取服务也工作。
  const viaGet = new EditorLanguageRegistry()
  const getDisposers = []
  await entry.apply({
    inject(names, callback) {
      if (names.includes('devtoolsEditorLanguages')) {
        callback({
          get(name) {
            return name === 'devtoolsEditorLanguages' ? viaGet : undefined
          },
          effect(fn) {
            const dispose = fn()
            if (typeof dispose === 'function') getDisposers.push(dispose)
            return dispose
          },
        })
      }
    },
  })
  assert.equal(viaGet.resolveFile('a.tsx').contribution?.id, 'typescript-editor')
  for (const dispose of [...getDisposers].reverse()) dispose()

  // 平台缺席：inject 回调不执行；或回调里拿不到服务，均不抛。
  await entry.apply({ inject() {} })
  await entry.apply({
    inject(names, callback) {
      if (names.includes('devtoolsEditorLanguages')) {
        callback({
          get: () => undefined,
          effect(fn) {
            return fn()
          },
        })
      }
    },
  })
})
