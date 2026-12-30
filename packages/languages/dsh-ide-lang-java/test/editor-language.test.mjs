/**
 * W5：Java 编辑器语言贡献（`src/client/editor-language.ts`）测试。
 *
 * 覆盖：语言描述符与编辑器贡献形状、snippet 数据与 `snippets/java.json` 同源一致、
 * 无 LSP 时经 v2 客户端注册表独立查询编辑元数据/片段/结构兜底、Java 类型/成员
 * 大纲与 `{}` 块折叠纯函数、manifest 对账与客户端入口可选服务注入。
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
  JAVA_LANGUAGE_DESCRIPTOR,
  JAVA_EDITOR_CONTRIBUTION,
  JAVA_SNIPPETS,
  javaOutline,
  javaFold,
  registerJavaEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import(
  '../../../base/dsh-ide-languages/lib/client/registry.js'
)
const { parseSnippetFile, parseSnippets, expandSnippet, snippetCompletionItems } = await import(
  '../../../base/dsh-ide-languages/lib/client/snippets.js'
)

const MANIFEST = JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))

const JAVA_EDITING = {
  lineComments: ['//'],
  blockComment: { start: '/*', end: '*/' },
  brackets: [
    { open: '(', close: ')' },
    { open: '[', close: ']' },
    { open: '{', close: '}' },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
  ],
  autoCloseBefore: ')]}:;,',
  wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$',
  tabSize: 4,
  hardTabs: false,
  indent: {
    unit: 4,
    useTabs: false,
    indentOnInput: ['{', '[', '('],
    dedentOnInput: ['}', ']', ')'],
    brackets: ['{', '[', '('],
  },
}

const JAVA_SOURCE = [
  'package demo;',
  '',
  'import java.util.List;',
  '',
  '/** Greeter. */',
  'public class Greeter implements Runnable {',
  '    private final String name;',
  '    public static final int MAX_COUNT = 10;',
  '',
  '    public Greeter(String name) {',
  '        this.name = name;',
  '    }',
  '',
  '    @Override',
  '    public void run() {',
  '        if (name != null) {',
  '            System.out.println(name);',
  '        }',
  '    }',
  '',
  '    private String greet(String prefix) {',
  '        return prefix + name;',
  '    }',
  '}',
  '',
  'interface Named {',
  '    String name();',
  '    default boolean hasName() {',
  '        return true;',
  '    }',
  '}',
  '',
  'record Point(int x, int y) {',
  '}',
  '',
  'enum Color {',
  '    RED, GREEN;',
  '}',
  '',
  '@interface Marker {',
  '    String value();',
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
  assert.equal(languageDescriptorProblem(JAVA_LANGUAGE_DESCRIPTOR), undefined)
  assert.deepEqual(JAVA_LANGUAGE_DESCRIPTOR, {
    id: 'java',
    name: 'Java',
    fileMatch: { extensions: ['.java'] },
  })
  assert.equal(editorContributionProblem(JAVA_EDITOR_CONTRIBUTION), undefined)
  assert.equal(JAVA_EDITOR_CONTRIBUTION.id, 'java-editor')
  assert.equal(JAVA_EDITOR_CONTRIBUTION.languageId, 'java')
  assert.deepEqual(JAVA_EDITOR_CONTRIBUTION.editing, JAVA_EDITING)
  assert.deepEqual(JAVA_EDITOR_CONTRIBUTION.snippets, ['snippets/java.json'])
  assert.equal(typeof JAVA_EDITOR_CONTRIBUTION.syntax?.load, 'function')
  assert.equal(typeof JAVA_EDITOR_CONTRIBUTION.structure?.outline, 'function')
  assert.equal(typeof JAVA_EDITOR_CONTRIBUTION.structure?.fold, 'function')
})

test('内联片段与 snippets/java.json 同源，且可被 snippet 引擎解析/展开/生成补全', () => {
  const fileText = readFileSync(new URL('../snippets/java.json', import.meta.url), 'utf8')
  const fileJson = JSON.parse(fileText)
  assert.deepEqual(JAVA_SNIPPETS, fileJson, '客户端内联片段必须与 snippets/java.json 完全一致')
  assert.deepEqual(parseSnippetFile(fileText), fileJson)
  assert.deepEqual(parseSnippets(fileJson), JAVA_SNIPPETS)
  assert.deepEqual(Object.keys(JAVA_SNIPPETS), ['class', 'interface', 'main', 'sout', 'for', 'if'])

  const items = snippetCompletionItems(JAVA_SNIPPETS, 'java')
  const labels = items.map((item) => item.label)
  for (const label of ['class', 'interface', 'main', 'sout', 'for', 'if']) {
    assert.ok(labels.includes(label), `缺补全项 ${label}`)
  }
  assert.ok(items.every((item) => item.insertTextFormat === 'snippet' && item.kind === 'snippet'))
  assert.deepEqual(snippetCompletionItems(JAVA_SNIPPETS, 'other-language'), [])

  const main = items.find((item) => item.label === 'main')
  assert.equal(main?.detail, 'Java main method')
  assert.equal(
    expandSnippet(main?.insertText ?? '').text,
    'public static void main(String[] args) {\n    \n}',
  )
  const sout = items.find((item) => item.label === 'sout')
  assert.equal(sout?.detail, 'Print to standard output')
  assert.equal(expandSnippet(sout?.insertText ?? '').text, 'System.out.println();')
  assert.equal(expandSnippet(sout?.insertText ?? '').cursorOffset, 19, 'sout 光标在括号内')
  const forItem = items.find((item) => item.label === 'for')
  assert.equal(expandSnippet(forItem?.insertText ?? '').cursorOffset, 9, 'for 光标在循环变量占位符')
})

test('注册到 v2 注册表后，无 LSP 也能独立查询元数据/片段/结构并懒加载语法', async () => {
  const registry = new EditorLanguageRegistry()
  const dispose = registerJavaEditorLanguage(registry)
  assert.equal(registry.languageOf('src/main/java/Foo.java'), 'java')
  assert.equal(registry.languageOf('src/Main.JAVA'), 'java', '扩展名匹配大小写不敏感')
  assert.equal(registry.languageOf('src/Main.kt'), undefined)
  assert.equal(registry.languageOf('src/Main.ts'), undefined)
  assert.equal(registry.languageOf('src/App.vue'), undefined)

  const resolved = registry.resolveFile('src/main/java/Foo.java')
  assert.equal(resolved.descriptor, JAVA_LANGUAGE_DESCRIPTOR)
  assert.equal(resolved.contribution, JAVA_EDITOR_CONTRIBUTION)
  assert.deepEqual(registry.resolveFile('src/notes.txt'), {})

  assert.equal(registry.has('java'), true)
  assert.deepEqual(registry.editingOf('java'), JAVA_EDITOR_CONTRIBUTION.editing)
  assert.deepEqual(registry.snippetsOf('java'), ['snippets/java.json'])
  assert.deepEqual(registry.snippetCompletions('not-java'), [])
  assert.equal(registry.structureOf('java'), JAVA_EDITOR_CONTRIBUTION.structure)
  assert.equal(registry.syntaxStateOf('java'), 'idle', '注册不触发语法加载')

  const completions = registry.snippetCompletions('java')
  assert.ok(completions.length >= 6)
  const expectedCompletions = []
  for (const [name, definition] of Object.entries(JAVA_SNIPPETS)) {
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
    'registry 片段补全与 snippets/java.json 的前缀/说明/展开文本一一对应',
  )
  assert.equal(completions.some((item) => item.insertText?.includes('${')), false)
  const soutCompletion = completions.find((item) => item.label === 'sout')
  assert.equal(soutCompletion?.insertText, 'System.out.println();')
  assert.equal(soutCompletion?.data?.cursorOffset, 19, 'sout 的落点必须在括号内而不是分号后')
  assert.equal(soutCompletion?.data?.selectionEndOffset, undefined)

  const structure = registry.structureOf('java')
  const outline = await structure.outline({ languageId: 'java', text: JAVA_SOURCE })
  const fold = await structure.fold({ languageId: 'java', text: JAVA_SOURCE })
  assert.ok(outline.length > 0)
  assert.ok(fold.length > 0)

  const support = await registry.loadSyntax('java')
  assert.ok(support !== undefined && support.extension !== undefined)
  assert.equal(support.languageId, 'java')
  assert.equal(registry.syntaxStateOf('java'), 'loaded')
  assert.equal(await registry.loadSyntax('java'), support)

  assert.deepEqual(MANIFEST.editor, [
    { id: 'java-editor', languageId: 'java', syntax: true, snippets: ['snippets/java.json'] },
  ])
  const validation = validateManifest(MANIFEST)
  assert.equal(validation.ok, true, JSON.stringify(validation.issues ?? []))
  assert.deepEqual(registry.reconcileManifest(MANIFEST), { ok: true, issues: [] })
  assert.equal(reconcileEditorManifest(MANIFEST, registry.list()).ok, true)

  dispose()
  dispose()
  assert.equal(registry.languageOf('src/main/java/Foo.java'), undefined)
  assert.deepEqual(registry.resolveFile('src/main/java/Foo.java'), {})
  assert.equal(registry.has('java'), false)
  assert.equal(registry.get('java'), undefined)
  assert.deepEqual(registry.snippetCompletions('java'), [])
  assert.deepEqual(registry.languages(), [])
})

test('loadSyntax 只调用一次 load()（缓存命中与并发去重）', async () => {
  const registry = new EditorLanguageRegistry()
  let calls = 0
  registry.registerLanguage(JAVA_LANGUAGE_DESCRIPTOR)
  registry.register({
    ...JAVA_EDITOR_CONTRIBUTION,
    syntax: {
      load: async () => {
        calls += 1
        return JAVA_EDITOR_CONTRIBUTION.syntax.load()
      },
    },
  })
  const [first, second] = await Promise.all([
    registry.loadSyntax('java'),
    registry.loadSyntax('java'),
  ])
  const third = await registry.loadSyntax('java')
  assert.ok(first !== undefined && first.extension !== undefined)
  assert.equal(second, first)
  assert.equal(third, first)
  assert.equal(calls, 1)
})

test('registerJavaEditorLanguage：注册失败时回滚已注册条目', () => {
  let languageDisposed = false
  const failingOnContribution = {
    registerLanguage() {
      return () => {
        languageDisposed = true
      }
    },
    register() {
      throw new Error('contrib conflict')
    },
  }
  assert.throws(() => registerJavaEditorLanguage(failingOnContribution), /contrib conflict/)
  assert.equal(languageDisposed, true)

  let languageDisposedOnSnippets = false
  let contributionDisposed = false
  const failingOnSnippets = {
    registerLanguage() {
      return () => {
        languageDisposedOnSnippets = true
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
  assert.throws(() => registerJavaEditorLanguage(failingOnSnippets), /snippets conflict/)
  assert.equal(contributionDisposed, true)
  assert.equal(languageDisposedOnSnippets, true)

  const withoutSnippets = []
  const dispose = registerJavaEditorLanguage({
    registerLanguage(descriptor) {
      withoutSnippets.push(`language:${descriptor.id}`)
      return () => {}
    },
    register(contribution) {
      withoutSnippets.push(`contribution:${contribution.id}`)
      return () => {}
    },
  })
  assert.deepEqual(withoutSnippets, ['language:java', 'contribution:java-editor'])
  dispose()
})

test('javaOutline/javaFold：类型/成员大纲与 {} 块折叠（忽略注释、字符串、字符、文本块）', () => {
  const outline = javaOutline({ languageId: 'java', text: JAVA_SOURCE })
  assertOutline(outline)
  assert.deepEqual(
    outline.map((item) => [item.name, item.kind]),
    [
      ['Greeter', 'class'],
      ['name', 'field'],
      ['MAX_COUNT', 'field'],
      ['Greeter', 'constructor'],
      ['run', 'method'],
      ['greet', 'method'],
      ['Named', 'interface'],
      ['name', 'method'],
      ['hasName', 'method'],
      ['Point', 'record'],
      ['Color', 'enum'],
      ['Marker', 'annotation'],
      ['value', 'method'],
    ],
  )
  assert.deepEqual(outline[0].range, {
    start: { line: 5, character: 0 },
    end: { line: 23, character: 1 },
  })
  assert.deepEqual(outline[0].selectionRange, {
    start: { line: 5, character: 13 },
    end: { line: 5, character: 20 },
  })
  assert.deepEqual(outline[1].selectionRange, {
    start: { line: 6, character: 25 },
    end: { line: 6, character: 29 },
  })
  assert.deepEqual(outline[3].range, {
    start: { line: 9, character: 4 },
    end: { line: 11, character: 5 },
  })
  assert.deepEqual(outline[3].selectionRange, {
    start: { line: 9, character: 11 },
    end: { line: 9, character: 18 },
  })
  assert.deepEqual(outline[8].range, {
    start: { line: 27, character: 4 },
    end: { line: 29, character: 5 },
  })
  assert.equal(outline[10].kind, 'enum')
  assert.equal(outline[11].kind, 'annotation')

  const fold = javaFold({ languageId: 'java', text: JAVA_SOURCE })
  assertFolding(fold, JAVA_SOURCE.split('\n').length)
  assert.deepEqual(fold, [
    { startLine: 5, endLine: 23 },
    { startLine: 9, endLine: 11 },
    { startLine: 14, endLine: 18 },
    { startLine: 15, endLine: 17 },
    { startLine: 20, endLine: 22 },
    { startLine: 25, endLine: 30 },
    { startLine: 27, endLine: 29 },
    { startLine: 32, endLine: 33 },
    { startLine: 35, endLine: 37 },
    { startLine: 39, endLine: 41 },
  ])

  // 空文本 / 单行块 / CRLF。
  assert.deepEqual(javaOutline({ languageId: 'java', text: '' }), [])
  assert.deepEqual(javaFold({ languageId: 'java', text: '' }), [])
  const single = 'class One { int x; }'
  assert.deepEqual(
    javaOutline({ languageId: 'java', text: single }).map((item) => [item.name, item.kind]),
    [['One', 'class']],
  )
  assert.deepEqual(javaFold({ languageId: 'java', text: single }), [], '单行块不产生折叠')
  const crlf = 'class A {\r\n    void run() {\r\n    }\r\n}\r\n'
  assert.deepEqual(javaFold({ languageId: 'java', text: crlf }), [
    { startLine: 0, endLine: 3 },
    { startLine: 1, endLine: 2 },
  ])
  assert.deepEqual(javaOutline({ languageId: 'java', text: crlf })[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 3, character: 1 },
  })
  assert.deepEqual(javaOutline({ languageId: 'java', text: 'just text\nno declarations' }), [])

  // 注释、字符串、字符与文本块里的花括号不算块。
  const tricky = [
    'class Sample {',
    '    // } 不是块',
    '    String text = "}{";',
    "    char brace = '}';",
    '    void run() {',
    '        String block = """',
    '        { not a block }',
    '        """;',
    '    }',
    '}',
  ].join('\n')
  assert.deepEqual(
    javaOutline({ languageId: 'java', text: tricky }).map((item) => [item.name, item.kind]),
    [
      ['Sample', 'class'],
      ['text', 'field'],
      ['brace', 'field'],
      ['run', 'method'],
    ],
  )
  assert.deepEqual(javaFold({ languageId: 'java', text: tricky }), [
    { startLine: 0, endLine: 9 },
    { startLine: 4, endLine: 8 },
  ])
})

test('客户端入口：可选 devtoolsEditorLanguages 注入时注册 Java，缺席时不抛', async () => {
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
    },
  }
  await entry.apply(ctx)
  assert.equal(registry.languageOf('src/Main.java'), 'java')
  assert.equal(registry.resolveFile('src/Main.java').contribution?.id, 'java-editor')
  assert.ok(registry.snippetCompletions('java').length > 0)
  assert.deepEqual(registry.reconcileManifest(MANIFEST), { ok: true, issues: [] })
  for (const dispose of [...disposers].reverse()) dispose()
  assert.equal(registry.has('java'), false)
  assert.deepEqual(registry.languages(), [])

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
  assert.equal(viaGet.resolveFile('Main.java').contribution?.id, 'java-editor')
  for (const dispose of [...getDisposers].reverse()) dispose()

  await entry.apply({ inject() {} })
  await entry.apply({
    inject(names, callback) {
      if (names.includes('devtoolsEditorLanguages')) {
        callback({ get: () => undefined, effect: (fn) => fn() })
      }
    },
  })
})
