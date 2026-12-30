/**
 * W5：Vue SFC 编辑器语言贡献（`src/client/editor-language.ts`）测试。
 *
 * 覆盖：语言描述符与编辑器贡献形状、snippet 数据与 `snippets/vue.json` 同源一致、
 * 无 LSP 时经 v2 客户端注册表独立查询编辑元数据/片段/结构兜底、SFC 块大纲/折叠
 * 纯函数、manifest 对账与客户端入口可选服务注入。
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
  VUE_LANGUAGE_DESCRIPTOR,
  VUE_EDITOR_CONTRIBUTION,
  VUE_SNIPPETS,
  vueOutline,
  vueFold,
  registerVueEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import(
  '../../../base/dsh-ide-languages/lib/client/registry.js'
)
const { parseSnippetFile, parseSnippets, expandSnippet, snippetCompletionItems } = await import(
  '../../../base/dsh-ide-languages/lib/client/snippets.js'
)

const MANIFEST = JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))

const VUE_EDITING = {
  lineComments: ['//'],
  blockComment: { start: '<!--', end: '-->' },
  brackets: [
    { open: '(', close: ')' },
    { open: '[', close: ']' },
    { open: '{', close: '}' },
    { open: '"', close: '"' },
    { open: "'", close: "'" },
    { open: '`', close: '`' },
  ],
  autoCloseBefore: ')]}:;,',
  wordCharacters: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$-',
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

const VUE_SOURCE = [
  '<script setup lang="ts">',
  'import { ref } from "vue"',
  'const count = ref(0)',
  '</script>',
  '',
  '<template>',
  '  <div>',
  '    <template v-if="count > 0">',
  '      <span>{{ count }}</span>',
  '    </template>',
  '  </div>',
  '</template>',
  '',
  '<style scoped>',
  '.count { color: red; }',
  '</style>',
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
  assert.equal(languageDescriptorProblem(VUE_LANGUAGE_DESCRIPTOR), undefined)
  assert.deepEqual(VUE_LANGUAGE_DESCRIPTOR, {
    id: 'vue',
    name: 'Vue SFC',
    fileMatch: { extensions: ['.vue'] },
  })
  assert.equal(editorContributionProblem(VUE_EDITOR_CONTRIBUTION), undefined)
  assert.equal(VUE_EDITOR_CONTRIBUTION.id, 'vue-editor')
  assert.equal(VUE_EDITOR_CONTRIBUTION.languageId, 'vue')
  assert.deepEqual(VUE_EDITOR_CONTRIBUTION.editing, VUE_EDITING)
  assert.deepEqual(VUE_EDITOR_CONTRIBUTION.snippets, ['snippets/vue.json'])
  assert.equal(typeof VUE_EDITOR_CONTRIBUTION.syntax?.load, 'function')
  assert.equal(typeof VUE_EDITOR_CONTRIBUTION.structure?.outline, 'function')
  assert.equal(typeof VUE_EDITOR_CONTRIBUTION.structure?.fold, 'function')
})

test('内联片段与 snippets/vue.json 同源，且可被 snippet 引擎解析/展开/生成补全', () => {
  const fileText = readFileSync(new URL('../snippets/vue.json', import.meta.url), 'utf8')
  const fileJson = JSON.parse(fileText)
  assert.deepEqual(VUE_SNIPPETS, fileJson, '客户端内联片段必须与 snippets/vue.json 完全一致')
  assert.deepEqual(parseSnippetFile(fileText), fileJson)
  assert.deepEqual(parseSnippets(fileJson), VUE_SNIPPETS)
  assert.deepEqual(Object.keys(VUE_SNIPPETS), [
    'template',
    'script',
    'style',
    'v-for',
    'v-if',
    'component',
  ])

  const items = snippetCompletionItems(VUE_SNIPPETS, 'vue')
  const labels = items.map((item) => item.label)
  for (const label of ['template', 'script', 'style', 'v-for', 'v-if', 'component']) {
    assert.ok(labels.includes(label), `缺补全项 ${label}`)
  }
  assert.ok(items.every((item) => item.insertTextFormat === 'snippet' && item.kind === 'snippet'))
  assert.deepEqual(snippetCompletionItems(VUE_SNIPPETS, 'other-language'), [])

  const vIf = items.find((item) => item.label === 'v-if')
  assert.equal(vIf?.detail, 'Vue v-if directive')
  assert.equal(
    expandSnippet(vIf?.insertText ?? '').text,
    '<div v-if="condition">\n  content\n</div>',
  )
  const component = items.find((item) => item.label === 'component')
  const expanded = expandSnippet(component?.insertText ?? '')
  assert.ok(expanded.text.startsWith('<script setup lang="ts">\n// component logic\n</script>'))
  assert.ok(expanded.text.includes('<template>\n  <div>content</div>\n</template>'))
})

test('注册到 v2 注册表后，无 LSP 也能独立查询元数据/片段/结构并懒加载语法', async () => {
  const registry = new EditorLanguageRegistry()
  const dispose = registerVueEditorLanguage(registry)
  assert.equal(registry.languageOf('src/App.vue'), 'vue')
  assert.equal(registry.languageOf('src/App.VUE'), 'vue', '扩展名匹配大小写不敏感')
  assert.equal(registry.languageOf('src/App.ts'), undefined)
  assert.equal(registry.languageOf('src/App.java'), undefined)

  const resolved = registry.resolveFile('src/components/App.vue')
  assert.equal(resolved.descriptor, VUE_LANGUAGE_DESCRIPTOR)
  assert.equal(resolved.contribution, VUE_EDITOR_CONTRIBUTION)
  assert.deepEqual(registry.resolveFile('src/notes.txt'), {})

  assert.equal(registry.has('vue'), true)
  assert.deepEqual(registry.editingOf('vue'), VUE_EDITOR_CONTRIBUTION.editing)
  assert.deepEqual(registry.snippetsOf('vue'), ['snippets/vue.json'])
  assert.deepEqual(registry.snippetCompletions('not-vue'), [])
  assert.equal(registry.structureOf('vue'), VUE_EDITOR_CONTRIBUTION.structure)
  assert.equal(registry.syntaxStateOf('vue'), 'idle', '注册不触发语法加载')

  const completions = registry.snippetCompletions('vue')
  assert.ok(completions.length >= 6)
  const expectedCompletions = []
  for (const [name, definition] of Object.entries(VUE_SNIPPETS)) {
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
    'registry 片段补全与 snippets/vue.json 的前缀/说明/展开文本一一对应',
  )
  assert.equal(completions.some((item) => item.insertText?.includes('${')), false)

  const structure = registry.structureOf('vue')
  const outline = await structure.outline({ languageId: 'vue', text: VUE_SOURCE })
  const fold = await structure.fold({ languageId: 'vue', text: VUE_SOURCE })
  assert.ok(outline.length > 0)
  assert.ok(fold.length > 0)

  const support = await registry.loadSyntax('vue')
  assert.ok(support !== undefined && support.extension !== undefined)
  assert.equal(support.languageId, 'vue')
  assert.equal(registry.syntaxStateOf('vue'), 'loaded')
  assert.equal(await registry.loadSyntax('vue'), support)

  assert.deepEqual(MANIFEST.editor, [
    { id: 'vue-editor', languageId: 'vue', syntax: true, snippets: ['snippets/vue.json'] },
  ])
  const validation = validateManifest(MANIFEST)
  assert.equal(validation.ok, true, JSON.stringify(validation.issues ?? []))
  assert.deepEqual(registry.reconcileManifest(MANIFEST), { ok: true, issues: [] })
  assert.equal(reconcileEditorManifest(MANIFEST, registry.list()).ok, true)

  dispose()
  dispose()
  assert.equal(registry.languageOf('src/App.vue'), undefined)
  assert.deepEqual(registry.resolveFile('src/App.vue'), {})
  assert.equal(registry.has('vue'), false)
  assert.equal(registry.get('vue'), undefined)
  assert.deepEqual(registry.snippetCompletions('vue'), [])
  assert.deepEqual(registry.languages(), [])
})

test('loadSyntax 只调用一次 load()（缓存命中与并发去重）', async () => {
  const registry = new EditorLanguageRegistry()
  let calls = 0
  registry.registerLanguage(VUE_LANGUAGE_DESCRIPTOR)
  registry.register({
    ...VUE_EDITOR_CONTRIBUTION,
    syntax: {
      load: async () => {
        calls += 1
        return VUE_EDITOR_CONTRIBUTION.syntax.load()
      },
    },
  })
  const [first, second] = await Promise.all([
    registry.loadSyntax('vue'),
    registry.loadSyntax('vue'),
  ])
  const third = await registry.loadSyntax('vue')
  assert.ok(first !== undefined && first.extension !== undefined)
  assert.equal(second, first)
  assert.equal(third, first)
  assert.equal(calls, 1)
})

test('registerVueEditorLanguage：注册失败时回滚已注册条目', () => {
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
  assert.throws(() => registerVueEditorLanguage(failingOnContribution), /contrib conflict/)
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
  assert.throws(() => registerVueEditorLanguage(failingOnSnippets), /snippets conflict/)
  assert.equal(contributionDisposed, true)
  assert.equal(languageDisposedOnSnippets, true)

  const withoutSnippets = []
  const dispose = registerVueEditorLanguage({
    registerLanguage(descriptor) {
      withoutSnippets.push(`language:${descriptor.id}`)
      return () => {}
    },
    register(contribution) {
      withoutSnippets.push(`contribution:${contribution.id}`)
      return () => {}
    },
  })
  assert.deepEqual(withoutSnippets, ['language:vue', 'contribution:vue-editor'])
  dispose()
})

test('vueOutline/vueFold：顶层 SFC 块大纲与折叠（含嵌套 template 与单行块）', () => {
  const outline = vueOutline({ languageId: 'vue', text: VUE_SOURCE })
  assertOutline(outline)
  assert.deepEqual(
    outline.map((item) => [item.name, item.kind, item.detail]),
    [
      ['script', 'script', 'setup lang="ts"'],
      ['template', 'template', undefined],
      ['style', 'style', 'scoped'],
    ],
  )
  assert.deepEqual(outline[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 3, character: 9 },
  })
  assert.deepEqual(outline[0].selectionRange, {
    start: { line: 0, character: 1 },
    end: { line: 0, character: 7 },
  })
  assert.deepEqual(outline[1].range, {
    start: { line: 5, character: 0 },
    end: { line: 11, character: 11 },
  })
  assert.deepEqual(outline[2].range, {
    start: { line: 13, character: 0 },
    end: { line: 15, character: 8 },
  })

  const fold = vueFold({ languageId: 'vue', text: VUE_SOURCE })
  assertFolding(fold, VUE_SOURCE.split('\n').length)
  assert.deepEqual(fold, [
    { startLine: 0, endLine: 3 },
    { startLine: 5, endLine: 11 },
    { startLine: 13, endLine: 15 },
  ])

  assert.deepEqual(vueOutline({ languageId: 'vue', text: '' }), [])
  assert.deepEqual(vueFold({ languageId: 'vue', text: '' }), [])
  assert.deepEqual(vueOutline({ languageId: 'vue', text: 'just text\nno sfc blocks' }), [])
  assert.deepEqual(vueFold({ languageId: 'vue', text: 'just text\nno sfc blocks' }), [])

  const singleLine = '<template><div /></template>'
  const singleOutline = vueOutline({ languageId: 'vue', text: singleLine })
  assert.deepEqual(
    singleOutline.map((item) => [item.name, item.range]),
    [
      [
        'template',
        {
          start: { line: 0, character: 0 },
          end: { line: 0, character: singleLine.length },
        },
      ],
    ],
  )
  assert.deepEqual(vueFold({ languageId: 'vue', text: singleLine }), [], '单行块不产生折叠')

  const crlf = '<template>\r\n  <div />\r\n</template>\r\n'
  assert.deepEqual(vueFold({ languageId: 'vue', text: crlf }), [{ startLine: 0, endLine: 2 }])
  assert.deepEqual(vueOutline({ languageId: 'vue', text: crlf })[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 2, character: 11 },
  })

  const unclosed = '<template>\n  <div />'
  assert.deepEqual(vueFold({ languageId: 'vue', text: unclosed }), [{ startLine: 0, endLine: 1 }])
  assert.deepEqual(vueOutline({ languageId: 'vue', text: unclosed })[0].range, {
    start: { line: 0, character: 0 },
    end: { line: 1, character: 9 },
  })
})

test('客户端入口：可选 devtoolsEditorLanguages 注入时注册 Vue，缺席时不抛', async () => {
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
  assert.equal(registry.languageOf('src/App.vue'), 'vue')
  assert.equal(registry.resolveFile('src/App.vue').contribution?.id, 'vue-editor')
  assert.ok(registry.snippetCompletions('vue').length > 0)
  assert.deepEqual(registry.reconcileManifest(MANIFEST), { ok: true, issues: [] })
  for (const dispose of [...disposers].reverse()) dispose()
  assert.equal(registry.has('vue'), false)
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
  assert.equal(viaGet.resolveFile('App.vue').contribution?.id, 'vue-editor')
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
