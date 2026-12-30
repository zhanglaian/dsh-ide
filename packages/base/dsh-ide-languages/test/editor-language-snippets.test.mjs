/**
 * W2 编辑器语言注册表加法测试：
 * - `registerSnippetDefinitions` / `snippetCompletions`（片段定义注册、展开、注销与隔离）；
 * - 假语言包（`.fake`）的注册 → 文件解析 → 懒加载语法 → 注销/失败回退。
 *
 * 导入编译后的 `../lib/client/*`（lead 统一 build；本地验证用 `.scratch` 临时产物）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { EditorLanguageRegistry } = await import('../lib/client/registry.js')

const FAKE_DEFS = {
  greet: {
    prefix: ['hi', 'hello'],
    body: ['Hello ${1:name}!', 'Bye $0end'],
    description: 'Fake greeting',
    scope: 'fake',
  },
  plain: { prefix: 'pl', body: 'PLAIN' },
  other: { prefix: 'ot', body: 'OTHER', scope: 'other-language' },
}

test('registerSnippetDefinitions：按语言注册、scope 过滤、展开纯文本并给出光标偏移', () => {
  const registry = new EditorLanguageRegistry()
  assert.deepEqual(registry.snippetCompletions('fake'), [], '未注册片段时为空数组')

  const events = []
  registry.subscribe(() => events.push(registry.getRevision()))
  const dispose = registry.registerSnippetDefinitions('fake', FAKE_DEFS)
  assert.equal(typeof dispose, 'function')
  assert.equal(registry.getRevision(), 1)
  assert.deepEqual(events, [1])

  const items = registry.snippetCompletions('fake')
  assert.deepEqual(
    items.map((item) => item.label),
    ['hi', 'hello', 'pl'],
    '每个 prefix 各生成一项；scope 不匹配的片段被过滤',
  )
  for (const item of items) {
    assert.equal(item.kind, 'snippet')
    assert.equal(item.insertTextFormat, 'plainText', 'insertText 已展开，格式是纯文本')
    assert.equal(typeof item.insertText, 'string')
    assert.equal(item.insertText.includes('${'), false, '返回前不应残留 tabstop 语法')
  }
  const greet = items[0]
  assert.equal(greet.detail, 'Fake greeting')
  assert.equal(greet.insertText, 'Hello name!\nBye end', '$0 之后的文本保留')
  assert.deepEqual(
    greet.data,
    { cursorOffset: 6, selectionEndOffset: 10 },
    '首个占位符 name 的默认文本被选中（$0 不再抢初始光标）',
  )
  const plain = items[2]
  assert.equal(plain.detail, 'plain', '没有 description 时 detail 用 snippet 名')
  assert.equal(plain.insertText, 'PLAIN')
  assert.deepEqual(plain.data, { cursorOffset: 5 }, '没有占位符与 $0 时光标在末尾')

  // 每次调用返回新的数组/对象；外部改动影响不到注册表。
  items[0].label = 'mutated'
  items.pop()
  assert.deepEqual(
    registry.snippetCompletions('fake').map((item) => item.label),
    ['hi', 'hello', 'pl'],
  )
  // 注册时复制了定义，外部改输入不污染结果。
  FAKE_DEFS.plain.body = 'MUTATED'
  assert.equal(registry.snippetCompletions('fake')[2].insertText, 'PLAIN')
  FAKE_DEFS.plain.body = 'PLAIN'

  assert.deepEqual(registry.snippetCompletions('unknown-language'), [])

  dispose()
  dispose()
  assert.equal(registry.getRevision(), 2, '注销幂等，只递增一次')
  assert.deepEqual(events, [1, 2])
  assert.deepEqual(registry.snippetCompletions('fake'), [])
})

test('registerSnippetDefinitions：非法/重复注册抛可读错误且不改状态；注销只删自己那一份', () => {
  const registry = new EditorLanguageRegistry()
  assert.throws(() => registry.registerSnippetDefinitions('', { a: { prefix: 'a', body: 'A' } }), /non-empty/)
  assert.throws(
    () => registry.registerSnippetDefinitions('bad', { broken: { prefix: '', body: 'A' } }),
    /snippet "broken": prefix/,
  )
  assert.equal(registry.getRevision(), 0)
  assert.deepEqual(registry.snippetCompletions('bad'), [])

  const firstDispose = registry.registerSnippetDefinitions('fake', {
    one: { prefix: 'one', body: 'ONE' },
  })
  const before = registry.getRevision()
  assert.throws(
    () => registry.registerSnippetDefinitions('fake', { two: { prefix: 'two', body: 'TWO' } }),
    /snippets for language "fake" are already registered/,
  )
  assert.equal(registry.getRevision(), before)
  assert.deepEqual(registry.snippetCompletions('fake').map((item) => item.label), ['one'])

  firstDispose()
  const secondDispose = registry.registerSnippetDefinitions('fake', {
    two: { prefix: 'two', body: 'TWO' },
  })
  firstDispose()
  assert.deepEqual(
    registry.snippetCompletions('fake').map((item) => item.label),
    ['two'],
    '旧注销闭包不能删掉后来重新注册的那份',
  )
  secondDispose()
  assert.deepEqual(registry.snippetCompletions('fake'), [])
})

test('registerSnippetDefinitions：与编辑器贡献相互独立，可在贡献之前/之后注册', () => {
  const registry = new EditorLanguageRegistry()
  const disposeSnippets = registry.registerSnippetDefinitions('fake', {
    greet: { prefix: 'hi', body: 'Hello ${1:name}' },
  })
  // 还没有贡献/语言描述符时也可查询片段。
  assert.deepEqual(registry.snippetCompletions('fake').map((item) => item.insertText), ['Hello name'])
  const disposeLanguage = registry.registerLanguage({
    id: 'fake',
    name: 'Fake',
    fileMatch: { extensions: ['.fake'] },
  })
  const disposeContribution = registry.register({
    id: 'fake-editor',
    languageId: 'fake',
    editing: { lineComments: ['//'] },
  })
  assert.equal(registry.resolveFile('a.fake').contribution?.id, 'fake-editor')
  assert.deepEqual(registry.snippetCompletions('fake').map((item) => item.label), ['hi'])
  disposeContribution()
  assert.deepEqual(registry.snippetCompletions('fake').map((item) => item.label), ['hi'])
  disposeLanguage()
  disposeSnippets()
  assert.deepEqual(registry.snippetCompletions('fake'), [])
})

test('假语言包：resolveFile 命中 → loadSyntax 懒加载并缓存 → 失败/注销回退无贡献', async () => {
  const registry = new EditorLanguageRegistry()
  const descriptor = {
    id: 'fake',
    name: 'Fake',
    fileMatch: { extensions: ['.fake'], fileNames: ['Fakefile'] },
  }
  let loads = 0
  const support = { languageId: 'fake', extension: { fakeExtension: true } }
  const contribution = {
    id: 'fake-editor',
    languageId: 'fake',
    editing: { lineComments: ['//'], tabSize: 2 },
    syntax: {
      load: async () => {
        loads += 1
        return support
      },
    },
    snippets: ['snippets/fake.json'],
  }
  const disposeLanguage = registry.registerLanguage(descriptor)
  const disposeContribution = registry.register(contribution)
  const disposeSnippets = registry.registerSnippetDefinitions('fake', {
    greet: { prefix: 'hi', body: 'Hello ${1:name}' },
  })

  const resolved = registry.resolveFile('src/a.fake')
  assert.equal(resolved.descriptor, descriptor)
  assert.equal(resolved.contribution, contribution)
  assert.equal(registry.languageOf('src/Fakefile'), 'fake')
  assert.equal(registry.syntaxStateOf('fake'), 'idle', '注册不触发语法加载')
  assert.equal(loads, 0)

  const loaded = await registry.loadSyntax('fake')
  assert.equal(loaded, support)
  assert.equal(loads, 1)
  assert.equal(await registry.loadSyntax('fake'), support, '已加载时直接命中缓存')
  assert.equal(loads, 1)
  assert.equal(registry.syntaxStateOf('fake'), 'loaded')
  assert.deepEqual(registry.snippetsOf('fake'), ['snippets/fake.json'])
  assert.deepEqual(registry.snippetCompletions('fake').map((item) => item.insertText), ['Hello name'])

  // 关闭/注销语言包：贡献与片段都清理，resolveFile 不再返回贡献；再 loadSyntax 为 undefined。
  disposeContribution()
  disposeSnippets()
  disposeLanguage()
  assert.deepEqual(registry.resolveFile('src/a.fake'), {})
  assert.equal(registry.get('fake'), undefined)
  assert.equal(await registry.loadSyntax('fake'), undefined)
  assert.equal(loads, 1, '注销后不会调用旧加载器')
  assert.deepEqual(registry.snippetCompletions('fake'), [])
  assert.equal(registry.getRevision(), 6, '语言注册/贡献注册/片段注册/三者注销各 +1')
})

test('假语言包：语法加载失败（reject / 非法返回）回退 undefined 且不重试', async () => {
  const registry = new EditorLanguageRegistry()
  registry.registerLanguage({ id: 'broken', name: 'Broken', fileMatch: { extensions: ['.broken'] } })
  let loads = 0
  registry.register({
    id: 'broken-editor',
    languageId: 'broken',
    syntax: {
      load: async () => {
        loads += 1
        throw new Error('fake syntax unavailable')
      },
    },
  })
  assert.equal(await registry.loadSyntax('broken'), undefined)
  assert.equal(await registry.loadSyntax('broken'), undefined)
  assert.equal(loads, 1, '失败后不再重试')
  assert.equal(registry.syntaxStateOf('broken'), 'failed')
  assert.match(registry.syntaxErrorOf('broken') ?? '', /fake syntax unavailable/)
  assert.equal(registry.resolveFile('a.broken').contribution?.id, 'broken-editor', '语法失败不影响文件解析')

  registry.registerLanguage({ id: 'invalid', name: 'Invalid', fileMatch: { extensions: ['.invalid'] } })
  registry.register({
    id: 'invalid-editor',
    languageId: 'invalid',
    syntax: { load: async () => ({}) },
  })
  assert.equal(await registry.loadSyntax('invalid'), undefined)
  assert.equal(registry.syntaxStateOf('invalid'), 'failed')
  assert.match(registry.syntaxErrorOf('invalid') ?? '', /extension/)
})
