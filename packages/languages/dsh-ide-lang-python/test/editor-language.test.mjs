/**
 * W2：Python 编辑器语言贡献（`src/client/editor-language.ts`）测试。
 *
 * 覆盖：贡献/语言描述符形状、snippet 数据与 `snippets/python.json` 同源一致、
 * 无 LSP 时经 v2 客户端注册表独立查询编辑元数据/片段/结构兜底、大纲/折叠纯函数。
 *
 * 依赖编译产物：
 * - python 客户端编译到 `.scratch/client`（与 package.json test 脚本一致）；
 * - `dsh-ide-languages` 的 `lib/client/{registry,snippets}.js`（lead 统一构建）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const {
  languageDescriptorProblem,
  editorContributionProblem,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')
const {
  PYTHON_LANGUAGE_DESCRIPTOR,
  PYTHON_EDITOR_CONTRIBUTION,
  PYTHON_SNIPPETS,
  pythonOutline,
  pythonFold,
  registerPythonEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import(
  '../../../base/dsh-ide-languages/lib/client/registry.js'
)
const { parseSnippetFile, parseSnippets, expandSnippet, snippetCompletionItems } = await import(
  '../../../base/dsh-ide-languages/lib/client/snippets.js'
)

const SAMPLE_SOURCE = [
  'import os',
  '',
  'class Greeter:',
  '    """doc"""',
  '    def __init__(self, name):',
  '        self.name = name',
  '',
  '    async def greet(self):',
  '        if self.name:',
  '            print(self.name)',
  '        return self.name',
  '',
  'def top_level(value):',
  '    return value + 1',
].join('\n')

test('语言描述符与编辑器贡献通过 shared 契约校验', () => {
  assert.equal(languageDescriptorProblem(PYTHON_LANGUAGE_DESCRIPTOR), undefined)
  assert.deepEqual(PYTHON_LANGUAGE_DESCRIPTOR, {
    id: 'python',
    name: 'Python',
    fileMatch: { extensions: ['.py', '.pyi'] },
  })
  assert.equal(editorContributionProblem(PYTHON_EDITOR_CONTRIBUTION), undefined)
  assert.equal(PYTHON_EDITOR_CONTRIBUTION.id, 'python-editor')
  assert.equal(PYTHON_EDITOR_CONTRIBUTION.languageId, 'python')
  assert.deepEqual(PYTHON_EDITOR_CONTRIBUTION.editing, {
    lineComments: ['#'],
    brackets: [
      { open: '(', close: ')' },
      { open: '[', close: ']' },
      { open: '{', close: '}' },
      { open: '"', close: '"' },
      { open: "'", close: "'" },
    ],
    autoCloseBefore: ')]}:;,',
    wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_',
    tabSize: 4,
    hardTabs: false,
    indent: { unit: 4, useTabs: false, indentOnInput: [':'] },
  })
  assert.deepEqual(PYTHON_EDITOR_CONTRIBUTION.snippets, ['snippets/python.json'])
  assert.equal(typeof PYTHON_EDITOR_CONTRIBUTION.syntax?.load, 'function')
  assert.equal(typeof PYTHON_EDITOR_CONTRIBUTION.structure?.outline, 'function')
  assert.equal(typeof PYTHON_EDITOR_CONTRIBUTION.structure?.fold, 'function')
})

test('内联片段与 snippets/python.json 同源，且可被 snippet 引擎解析/展开/生成补全', () => {
  const fileText = readFileSync(new URL('../snippets/python.json', import.meta.url), 'utf8')
  const fileJson = JSON.parse(fileText)
  assert.deepEqual(PYTHON_SNIPPETS, fileJson, '客户端内联片段必须与 snippets/python.json 完全一致')
  assert.deepEqual(parseSnippetFile(fileText), fileJson)
  assert.deepEqual(parseSnippets(fileJson), PYTHON_SNIPPETS)
  assert.ok(Object.keys(PYTHON_SNIPPETS).length >= 8)

  const items = snippetCompletionItems(PYTHON_SNIPPETS, 'python')
  const labels = items.map((item) => item.label)
  assert.ok(labels.includes('main'))
  assert.ok(labels.includes('def'))
  assert.ok(labels.includes('defn'), '多前缀片段每个前缀各生成一项')
  assert.ok(labels.includes('adef'))
  assert.ok(items.every((item) => item.insertTextFormat === 'snippet' && item.kind === 'snippet'))
  assert.deepEqual(snippetCompletionItems(PYTHON_SNIPPETS, 'other-language'), [])

  const defItem = items.find((item) => item.label === 'def')
  assert.equal(defItem?.detail, 'Function definition')
  const expanded = expandSnippet(defItem?.insertText ?? '')
  assert.equal(expanded.text, 'def name(args):\n    pass')
  assert.equal(expanded.cursorOffset, 4, '初始光标落在首个占位符 name 的起点')
  assert.equal(expanded.selectionEndOffset, 8, '默认占位文本 name 被选中')

  const mainItem = items.find((item) => item.label === 'main')
  assert.equal(mainItem?.insertText, 'if __name__ == "__main__":\n    ${1:main()}')
})

test('注册到 v2 注册表后，无 LSP 也能独立查询元数据/片段/结构并懒加载语法', async () => {
  const registry = new EditorLanguageRegistry()
  const dispose = registerPythonEditorLanguage(registry)
  assert.equal(registry.languageOf('app.py'), 'python')
  assert.equal(registry.languageOf('pkg/stubs/typed.pyi'), 'python')
  assert.equal(registry.languageOf('README.md'), undefined)

  const resolved = registry.resolveFile('pkg/app.py')
  assert.equal(resolved.descriptor, PYTHON_LANGUAGE_DESCRIPTOR)
  assert.equal(resolved.contribution, PYTHON_EDITOR_CONTRIBUTION)
  assert.deepEqual(registry.resolveFile('pkg/notes.txt'), {})

  assert.equal(registry.has('python'), true)
  assert.deepEqual(registry.editingOf('python'), PYTHON_EDITOR_CONTRIBUTION.editing)
  assert.deepEqual(registry.snippetsOf('python'), ['snippets/python.json'])
  assert.deepEqual(registry.snippetCompletions('not-python'), [])

  // 无 LSP 的片段补全：registry 直接给出可插入的展开文本 + 光标偏移，与 JSON 同源。
  const completions = registry.snippetCompletions('python')
  assert.ok(completions.length >= 9)
  const expectedCompletions = []
  for (const [name, definition] of Object.entries(PYTHON_SNIPPETS)) {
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
    'registry 片段补全与 snippets/python.json 的前缀/说明/展开文本一一对应',
  )
  const defCompletion = completions.find((item) => item.label === 'def')
  assert.equal(defCompletion?.insertText, 'def name(args):\n    pass')
  assert.equal(defCompletion?.data?.cursorOffset, 4)
  assert.equal(defCompletion?.data?.selectionEndOffset, 8)
  assert.equal(completions.some((item) => item.insertText?.includes('${')), false)
  assert.equal(registry.structureOf('python'), PYTHON_EDITOR_CONTRIBUTION.structure)
  assert.equal(registry.syntaxStateOf('python'), 'idle', '注册不触发语法加载')

  // 无 LSP 时的本地结构兜底可直接查询（贡献里的函数）。
  const structure = registry.structureOf('python')
  const outline = await structure.outline({ languageId: 'python', text: SAMPLE_SOURCE })
  const fold = await structure.fold({ languageId: 'python', text: SAMPLE_SOURCE })
  assert.ok(outline.some((item) => item.name === 'Greeter'))
  assert.ok(fold.length > 0)

  // 懒加载语法：返回合法 EditorSyntaxSupport，且可重复命中缓存。
  const support = await registry.loadSyntax('python')
  assert.ok(support !== undefined && support.extension !== undefined)
  assert.equal(registry.syntaxStateOf('python'), 'loaded')
  assert.equal(await registry.loadSyntax('python'), support)

  // 注销闭包幂等：描述符与贡献一并移除。
  dispose()
  dispose()
  assert.equal(registry.languageOf('app.py'), undefined)
  assert.deepEqual(registry.resolveFile('pkg/app.py'), {})
  assert.equal(registry.has('python'), false)
  assert.equal(registry.get('python'), undefined)
  assert.deepEqual(registry.snippetCompletions('python'), [])
})

test('registerPythonEditorLanguage：贡献注册失败时回滚已注册的语言描述符', () => {
  let languageDisposed = false
  const failingRegistry = {
    registerLanguage() {
      return () => {
        languageDisposed = true
      }
    },
    register() {
      throw new Error('contrib conflict')
    },
  }
  assert.throws(() => registerPythonEditorLanguage(failingRegistry), /contrib conflict/)
  assert.equal(languageDisposed, true)
})

test('registerPythonEditorLanguage：片段注册失败时回滚贡献与语言描述符', () => {
  let languageDisposed = false
  let contributionDisposed = false
  const failingRegistry = {
    registerLanguage() {
      return () => {
        languageDisposed = true
      }
    },
    register() {
      return () => {
        contributionDisposed = true
      }
    },
    registerSnippetDefinitions() {
      throw new Error('snippets conflict')
    },
  }
  assert.throws(() => registerPythonEditorLanguage(failingRegistry), /snippets conflict/)
  assert.equal(contributionDisposed, true)
  assert.equal(languageDisposed, true)
})

test('pythonOutline/pythonFold：正则版大纲与折叠兜底', () => {
  const input = { languageId: 'python', text: SAMPLE_SOURCE }
  const outline = pythonOutline(input)
  assert.deepEqual(
    outline.map((item) => [item.name, item.kind]),
    [
      ['Greeter', 'class'],
      ['__init__', 'function'],
      ['greet', 'function'],
      ['top_level', 'function'],
    ],
  )
  const greeter = outline[0]
  assert.deepEqual(greeter.range, {
    start: { line: 2, character: 0 },
    end: { line: 10, character: 24 },
  })
  assert.deepEqual(greeter.selectionRange, {
    start: { line: 2, character: 6 },
    end: { line: 2, character: 13 },
  })
  const greet = outline[2]
  assert.deepEqual(greet.range, {
    start: { line: 7, character: 4 },
    end: { line: 10, character: 24 },
  })
  assert.deepEqual(greet.selectionRange, {
    start: { line: 7, character: 14 },
    end: { line: 7, character: 19 },
  })
  const topLevel = outline[3]
  assert.deepEqual(topLevel.range, {
    start: { line: 12, character: 0 },
    end: { line: 13, character: 20 },
  })

  const fold = pythonFold(input)
  assert.deepEqual(fold, [
    { startLine: 2, endLine: 10 },
    { startLine: 4, endLine: 5 },
    { startLine: 7, endLine: 10 },
    { startLine: 12, endLine: 13 },
  ])

  // 空文本 / 单行 def / CRLF / 非 Python 文本的安全降级。
  assert.deepEqual(pythonOutline({ languageId: 'python', text: '' }), [])
  assert.deepEqual(pythonFold({ languageId: 'python', text: '' }), [])
  const single = 'def single(): return 1'
  assert.deepEqual(
    pythonOutline({ languageId: 'python', text: single }).map((item) => item.name),
    ['single'],
  )
  assert.deepEqual(pythonFold({ languageId: 'python', text: single }), [], '单行块不产生折叠')
  const crlf = 'def f():\r\n    return 1\r\n'
  assert.deepEqual(pythonFold({ languageId: 'python', text: crlf }), [{ startLine: 0, endLine: 1 }])
  assert.deepEqual(pythonOutline({ languageId: 'python', text: 'just text\nno defs here' }), [])
})
