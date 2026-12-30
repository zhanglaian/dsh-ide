/**
 * W2 假语法包端到端（files 消费层 + 真实 `EditorLanguageRegistry`）：
 * - 注册假语言 `.fake` + 假贡献（编辑元数据、syntax.load 返回 CodeMirror 扩展、
 *   结构兜底、片段定义）；
 * - `resolveFile` 命中 → `loadContributionExtension` 返回非空扩展且重复调用不重复 load；
 * - 无贡献/加载失败返回 `[]`；注销语言包后 `resolveFile` 无贡献，
 *   `loadedLanguageFor` 回退纯文本（静态语法表已删除）。
 *
 * 依赖 lead 统一构建后的 `dsh-ide-languages/lib/client/registry.js` 与 files 的
 * `.scratch/client` 编译产物（files 测试脚本生成）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { StreamLanguage, indentUnit } from '@codemirror/language'

const { EditorLanguageRegistry } = await import(
  '../../dsh-ide-languages/lib/client/registry.js'
)
const {
  loadContributionExtension,
  snippetAutocompleteSourceForFile,
} = await import('../.scratch/client/client/editor/editor-language-contributions.js')
const {
  setEditorLanguageRegistry,
  getEditorLanguageRegistry,
  loadedLanguageFor,
  rememberContributionLanguage,
} = await import('../.scratch/client/client/editor/languages.js')

/** 一个不绑定具体真实语言的假 CodeMirror 语法（StreamLanguage）。 */
function fakeLanguage() {
  return StreamLanguage.define({
    name: 'fake-language',
    startState: () => ({}),
    token(stream) {
      stream.next()
      return null
    },
  })
}

test('假语法包端到端：命中、懒加载缓存、编辑元数据、片段源与失败回退', async () => {
  const registry = new EditorLanguageRegistry()
  const descriptor = {
    id: 'fake',
    name: 'Fake Language',
    fileMatch: { extensions: ['.fake'], fileNames: ['Fakefile'] },
  }
  let loads = 0
  const support = { languageId: 'fake', extension: fakeLanguage() }
  const structure = {
    outline: () => [
      {
        name: 'FakeThing',
        kind: 'class',
        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } },
      },
    ],
    fold: () => [{ startLine: 0, endLine: 1 }],
  }
  const contribution = {
    id: 'fake-editor',
    languageId: 'fake',
    editing: {
      lineComments: ['//'],
      brackets: [{ open: '(', close: ')' }],
      autoCloseBefore: ')',
      tabSize: 2,
      indent: { unit: 2, useTabs: false, indentOnInput: [':'] },
    },
    syntax: {
      load: async () => {
        loads += 1
        return support
      },
    },
    snippets: ['snippets/fake.json'],
    structure,
  }
  const disposeLanguage = registry.registerLanguage(descriptor)
  const disposeContribution = registry.register(contribution)
  const disposeSnippets = registry.registerSnippetDefinitions('fake', {
    greet: {
      prefix: 'hi',
      body: ['Hello ${1:name}!', 'Bye $0end'],
      description: 'Fake greeting',
      scope: 'fake',
    },
  })
  setEditorLanguageRegistry(registry)
  try {
    assert.equal(getEditorLanguageRegistry(), registry)
    const resolved = registry.resolveFile('src/a.fake')
    assert.equal(resolved.descriptor, descriptor)
    assert.equal(resolved.contribution, contribution)
    assert.equal(registry.languageOf('src/Fakefile'), 'fake')

    // 有 v2 贡献但语法尚未加载：loadedLanguageFor 返回纯文本。
    assert.deepEqual(loadedLanguageFor('src/a.fake'), [])
    assert.equal(loads, 0, '注册/解析不触发语法加载')

    // 懒加载：返回非空扩展；第二次调用不重复 load。
    const extension = await loadContributionExtension(registry, 'fake', 'src/a.fake')
    assert.ok(Array.isArray(extension) && extension.length >= 2)
    assert.equal(loads, 1)
    const state = EditorState.create({ doc: 'class FakeThing:', extensions: extension })
    assert.equal(state.facet(indentUnit), '  ')
    assert.equal(state.tabSize, 2)
    assert.deepEqual(state.languageDataAt('commentTokens', 0)[0], { line: '//' })
    assert.deepEqual(state.languageDataAt('closeBrackets', 0)[0], {
      brackets: ['('],
      before: ')',
    })

    const again = await loadContributionExtension(registry, 'fake', 'src/a.fake')
    assert.ok(Array.isArray(again) && again.length >= 2)
    assert.equal(loads, 1, '同一贡献的语法加载命中缓存')

    // 编辑器缓存该贡献扩展后，同步语言查询命中已加载扩展。
    rememberContributionLanguage(contribution, extension)
    assert.equal(loadedLanguageFor('src/a.fake'), extension)
    assert.equal(loadedLanguageFor('src/Fakefile'), extension)

    // 片段注册表 → 文件解析 → 可应用补全源（无 LSP 路径）。
    const snippetSource = snippetAutocompleteSourceForFile(registry, 'src/a.fake')
    assert.equal(typeof snippetSource, 'function')
    const snippetItems = registry.snippetCompletions('fake')
    assert.deepEqual(
      snippetItems.map((item) => [item.label, item.insertText, item.data.cursorOffset, item.data.selectionEndOffset]),
      [['hi', 'Hello name!\nBye end', 6, 10]],
    )

    // 无贡献 / 认不出 / 缺注册表：loadContributionExtension 返回 []。
    assert.deepEqual(await loadContributionExtension(registry, undefined, 'src/a.unknown'), [])
    assert.deepEqual(await loadContributionExtension(registry, 'missing', 'src/a.fake'), [])
    assert.deepEqual(await loadContributionExtension(undefined, undefined, 'src/a.fake'), [])

    // 语法加载失败：loadContributionExtension 返回 []，loadedLanguageFor 保持纯文本。
    const brokenDescriptor = { id: 'broken', name: 'Broken', fileMatch: { extensions: ['.broken'] } }
    let brokenLoads = 0
    const brokenContribution = {
      id: 'broken-editor',
      languageId: 'broken',
      syntax: {
        load: async () => {
          brokenLoads += 1
          throw new Error('fake syntax unavailable')
        },
      },
    }
    const disposeBrokenLanguage = registry.registerLanguage(brokenDescriptor)
    const disposeBrokenContribution = registry.register(brokenContribution)
    try {
      assert.deepEqual(await loadContributionExtension(registry, 'broken', 'a.broken'), [])
      assert.deepEqual(await loadContributionExtension(registry, 'broken', 'a.broken'), [])
      assert.equal(brokenLoads, 1, '失败后不重试')
      assert.equal(registry.syntaxStateOf('broken'), 'failed')
      assert.deepEqual(loadedLanguageFor('a.broken'), [])
    } finally {
      disposeBrokenContribution()
      disposeBrokenLanguage()
    }
  } finally {
    // 关闭/注销语言包：贡献与片段清理，resolveFile 无贡献 -> []；再加载回退纯文本。
    disposeContribution()
    disposeSnippets()
    assert.deepEqual(registry.resolveFile('src/a.fake'), { descriptor })
    assert.equal(registry.get('fake'), undefined)
    assert.deepEqual(await loadContributionExtension(registry, 'fake', 'src/a.fake'), [])
    assert.deepEqual(loadedLanguageFor('src/a.fake'), [], '没有 v2 贡献：纯文本')
    assert.equal(
      snippetAutocompleteSourceForFile(registry, 'src/a.fake'),
      undefined,
      '片段已注销：不再产出补全源',
    )
    disposeLanguage()
    assert.deepEqual(registry.resolveFile('src/a.fake'), {})
    assert.deepEqual(registry.snippetCompletions('fake'), [])
    // 关闭 v2 接入：回到纯文本（没有任何静态语法表）。
    setEditorLanguageRegistry(undefined)
    assert.deepEqual(loadedLanguageFor('docs/readme.md'), [], '平台关闭后纯文本')
    assert.deepEqual(loadedLanguageFor('src/app.js'), [], '平台关闭后纯文本')
    assert.deepEqual(loadedLanguageFor('src/a.fake'), [])
    // 清理一次，避免测试顺序依赖。
    disposeContribution()
    disposeSnippets()
    disposeLanguage()
  }
})

test('假语法包端到端：关闭注册表服务后不读取旧注册表（纯文本回退）', () => {
  const registry = new EditorLanguageRegistry()
  const disposeLanguage = registry.registerLanguage({
    id: 'fake2',
    name: 'Fake Two',
    fileMatch: { extensions: ['.fake2'] },
  })
  const disposeContribution = registry.register({
    id: 'fake2-editor',
    languageId: 'fake2',
    syntax: { load: async () => ({ extension: fakeLanguage() }) },
  })
  setEditorLanguageRegistry(registry)
  try {
    assert.equal(registry.resolveFile('a.fake2').contribution?.id, 'fake2-editor')
    assert.deepEqual(loadedLanguageFor('a.fake2'), [])
    setEditorLanguageRegistry(undefined)
    assert.equal(getEditorLanguageRegistry(), undefined)
    assert.deepEqual(loadedLanguageFor('a.fake2'), [])
    assert.deepEqual(loadedLanguageFor('src/app.js'), [], '不再回退任何静态语法表')
  } finally {
    setEditorLanguageRegistry(undefined)
    disposeContribution()
    disposeLanguage()
  }
})

test('内置语法包形状的 v2 贡献：注册后 loadContributionExtension 返回语法扩展；无注册表/无贡献返回 []', async () => {
  const registry = new EditorLanguageRegistry()
  const descriptor = {
    id: 'json',
    name: 'JSON',
    fileMatch: { extensions: ['.json', '.jsonc', '.json5'] },
  }
  let loads = 0
  const contribution = {
    id: 'json-builtin',
    languageId: 'json',
    editing: { tabSize: 2, lineComments: ['//'] },
    syntax: {
      load: async () => {
        loads += 1
        return { languageId: 'json', extension: fakeLanguage() }
      },
    },
  }
  const disposeLanguage = registry.registerLanguage(descriptor)
  const disposeContribution = registry.register(contribution)
  try {
    const resolved = registry.resolveFile('data.json')
    assert.equal(resolved.descriptor, descriptor)
    assert.equal(resolved.contribution, contribution)
    assert.equal(registry.languageOf('data.jsonc'), 'json')

    const extension = await loadContributionExtension(registry, 'json', 'data.json')
    assert.ok(Array.isArray(extension) && extension.length >= 1, '注册语法贡献后应返回语法扩展')
    assert.equal(loads, 1)
    const state = EditorState.create({ doc: '{"a": 1}', extensions: extension })
    assert.equal(state.tabSize, 2)
    assert.deepEqual(state.languageDataAt('commentTokens', 0)[0], { line: '//' })

    await loadContributionExtension(registry, 'json', 'data.json')
    assert.equal(loads, 1, '同一贡献的语法只加载一次（注册表缓存）')

    // 没有贡献的注册表 / 没有注册表：返回 []（纯文本）。
    assert.deepEqual(await loadContributionExtension(new EditorLanguageRegistry(), 'json', 'data.json'), [])
    assert.deepEqual(await loadContributionExtension(undefined, 'json', 'data.json'), [])
    assert.deepEqual(await loadContributionExtension(null, 'json', 'data.json'), [])
    assert.deepEqual(await loadContributionExtension(registry, undefined, 'notes.txt'), [])

    // 只有语言描述符、没有编辑器贡献：解析只有 descriptor，加载返回 []。
    disposeContribution()
    assert.deepEqual(registry.resolveFile('data.json'), { descriptor })
    assert.deepEqual(await loadContributionExtension(registry, 'json', 'data.json'), [])
  } finally {
    disposeContribution()
    disposeLanguage()
  }
})
