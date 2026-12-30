/**
 * W2 编辑器语言注册表语言描述符/文件解析能力测试（`EditorLanguageRegistry`
 * 的加法 API：`registerLanguage` / `languageOf` / `resolveFile` 等）。
 *
 * 既有的贡献注册/懒加载/对账测试在 `client.test.mjs`；这里只钉新增面与回归。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { EditorLanguageRegistry } = await import('../lib/client/registry.js')
const { apply, name } = await import('../lib/client/index.js')

/** 最小合法编辑器贡献（只有 id/languageId 也必须能注册）。 */
function contribution(overrides = {}) {
  return {
    id: 'alpha-editor',
    languageId: 'alpha',
    editing: { lineComments: ['//'], tabSize: 2 },
    ...overrides,
  }
}

test('registerLanguage：登记、查询、文件→语言解析与 revision/订阅', () => {
  const registry = new EditorLanguageRegistry()
  assert.equal(registry.getRevision(), 0)
  assert.deepEqual(registry.languages(), [])
  assert.equal(registry.language('alpha'), undefined)
  assert.equal(registry.languageOf('a.alpha'), undefined)
  assert.deepEqual(registry.resolveFile('a.alpha'), {})

  const events = []
  const unsubscribe = registry.subscribe(() => events.push(registry.getRevision()))
  const descriptor = {
    id: 'alpha',
    name: 'Alpha',
    aliases: ['a'],
    fileMatch: {
      extensions: ['.alpha', '.a'],
      fileNames: ['AlphaFile', '.alpharc'],
      firstLine: '^#!.*alpha',
    },
  }
  const dispose = registry.registerLanguage(descriptor)
  assert.equal(typeof dispose, 'function')
  assert.equal(registry.getRevision(), 1)
  assert.deepEqual(events, [1])
  assert.equal(registry.language('alpha'), descriptor)
  assert.deepEqual(registry.languages(), [descriptor])

  // 精确文件名优先；兼容 `/` 与 `\`；不读盘、只看传入的 basename。
  assert.equal(registry.languageOf('dir/AlphaFile'), 'alpha')
  assert.equal(registry.languageOf('dir\\AlphaFile'), 'alpha')
  assert.equal(registry.languageOf('.alpharc'), 'alpha')
  // 扩展名大小写不敏感（文件扩展名转小写后匹配小写注册扩展名）。
  assert.equal(registry.languageOf('dir/x.alpha'), 'alpha')
  assert.equal(registry.languageOf('dir/X.ALPHA'), 'alpha')
  assert.equal(registry.languageOf('dir/x.a'), 'alpha')
  assert.equal(registry.languageOf('dir/x.beta'), undefined)
  assert.equal(registry.languageOf('dir/noext'), undefined)
  // firstLine 只有在调用方给出首行文本时才尝试；不读盘。
  assert.equal(registry.languageOf('dir/noext', '#!/usr/bin/env alpha'), 'alpha')
  assert.equal(registry.languageOf('dir/noext', '#!/usr/bin/env other'), undefined)

  // resolveFile：语言描述符 + 同语言编辑器贡献。
  const alpha = contribution()
  registry.register(alpha)
  const resolved = registry.resolveFile('dir/x.alpha')
  assert.equal(resolved.descriptor, descriptor)
  assert.equal(resolved.contribution, alpha)
  assert.deepEqual(registry.resolveFile('dir/AlphaFile'), { descriptor, contribution: alpha })
  assert.deepEqual(registry.resolveFile('dir/noext', '#!/usr/bin/env alpha'), {
    descriptor,
    contribution: alpha,
  })
  assert.deepEqual(registry.resolveFile('dir/x.beta'), {})

  // 注销闭包幂等且只删自己那份；version/通知只在真正删除时变化。
  dispose()
  assert.equal(registry.languageOf('dir/x.alpha'), undefined)
  assert.deepEqual(registry.resolveFile('dir/x.alpha'), {})
  assert.deepEqual(registry.languages(), [])
  assert.equal(registry.getRevision(), 3, '贡献注册 +1，语言注册 +1，语言注销 +1')
  assert.deepEqual(events, [1, 2, 3])
  dispose()
  assert.equal(registry.getRevision(), 3, '重复调用注销闭包不再变化')
  assert.deepEqual(events, [1, 2, 3])

  unsubscribe()
  registry.registerLanguage(descriptor)
  assert.equal(registry.getRevision(), 4)
  assert.deepEqual(events, [1, 2, 3], '退订后不再通知')
})

test('registerLanguage：只有描述符时 resolveFile 只返回 descriptor；没有贡献也可解析', () => {
  const registry = new EditorLanguageRegistry()
  const beta = { id: 'beta', name: 'Beta', fileMatch: { extensions: ['.b'] } }
  const dispose = registry.registerLanguage(beta)
  assert.deepEqual(registry.resolveFile('x.b'), { descriptor: beta })
  assert.equal(registry.languageOf('x.b'), 'beta')
  assert.equal(registry.languageOf('X.B'), 'beta')
  dispose()
  assert.deepEqual(registry.resolveFile('x.b'), {})
})

test('registerLanguage：文件名优先于扩展名（按类别而非语言注册顺序）', () => {
  const registry = new EditorLanguageRegistry()
  registry.registerLanguage({ id: 'alpha', name: 'Alpha', fileMatch: { extensions: ['.a'] } })
  registry.registerLanguage({
    id: 'special',
    name: 'Special',
    fileMatch: { extensions: ['.special'], fileNames: ['Special.a'] },
  })
  assert.equal(registry.languageOf('dir/Special.a'), 'special')
  assert.equal(registry.languageOf('dir/other.a'), 'alpha')
})

test('registerLanguage：非法描述符、重复 id/扩展名/文件名抛错且不改表', () => {
  const registry = new EditorLanguageRegistry()
  const events = []
  registry.subscribe(() => events.push(registry.getRevision()))
  const alpha = { id: 'alpha', name: 'Alpha', fileMatch: { extensions: ['.alpha'], fileNames: ['AlphaFile'] } }
  registry.registerLanguage(alpha)
  const before = registry.getRevision()

  assert.throws(
    () => registry.registerLanguage({ id: 'bad', name: 'Bad', fileMatch: { extensions: ['.BAD'] } }),
    /lowercase/,
  )
  assert.throws(
    () => registry.registerLanguage({ id: 'bad', name: 'Bad', fileMatch: { extensions: [] } }),
    /at least one extension/,
  )
  assert.throws(
    () => registry.registerLanguage({ id: 'alpha', name: 'Again', fileMatch: { extensions: ['.other'] } }),
    /language "alpha" is already registered/,
  )
  assert.throws(
    () => registry.registerLanguage({ id: 'beta', name: 'Beta', fileMatch: { extensions: ['.alpha'] } }),
    /extension "\.alpha" is already claimed by language "alpha"/,
  )
  assert.throws(
    () => registry.registerLanguage({ id: 'beta', name: 'Beta', fileMatch: { extensions: ['.beta'], fileNames: ['AlphaFile'] } }),
    /file name "AlphaFile" is already claimed by language "alpha"/,
  )
  assert.equal(registry.getRevision(), before)
  assert.deepEqual(registry.languages(), [alpha])
  assert.equal(registry.language('beta'), undefined)
  assert.equal(registry.languageOf('x.beta'), undefined)
  assert.deepEqual(events, [before], '失败的注册不通知订阅者')
})

test('registerLanguage：注销后同 id/扩展名/文件名可重新注册', () => {
  const registry = new EditorLanguageRegistry()
  const first = registry.registerLanguage({
    id: 'alpha',
    name: 'Alpha',
    fileMatch: { extensions: ['.alpha'], fileNames: ['AlphaFile'] },
  })
  first()
  assert.equal(registry.language('alpha'), undefined)
  const again = registry.registerLanguage({
    id: 'alpha',
    name: 'Alpha two',
    fileMatch: { extensions: ['.alpha'], fileNames: ['AlphaFile'] },
  })
  assert.equal(registry.languageOf('x.alpha'), 'alpha')
  assert.equal(registry.languageOf('AlphaFile'), 'alpha')
  again()
  assert.equal(registry.languageOf('x.alpha'), undefined)
})

test('既有贡献接口与 reconcileManifest 不受语言注册影响', () => {
  const registry = new EditorLanguageRegistry()
  const alpha = contribution()
  const disposeContribution = registry.register(alpha)
  const disposeLanguage = registry.registerLanguage({
    id: 'alpha',
    name: 'Alpha',
    fileMatch: { extensions: ['.alpha'] },
  })
  const manifest = {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'demo-pack',
    languages: [{ id: 'alpha', name: 'Alpha', extensions: ['.alpha'] }],
    editor: [{ id: alpha.id, languageId: alpha.languageId }],
  }
  assert.deepEqual(registry.reconcileManifest(manifest), { ok: true, issues: [] })
  assert.equal(registry.editingOf('alpha'), alpha.editing)
  assert.equal(registry.has('alpha'), true)
  disposeLanguage()
  assert.equal(registry.has('alpha'), true, '注销语言描述符不影响编辑器贡献')
  assert.equal(registry.get('alpha'), alpha)
  disposeContribution()
  assert.equal(registry.has('alpha'), false)
})

test('客户端入口仍导出 EditorLanguageRegistry 并暴露 apply/name', () => {
  assert.equal(name, 'dsh-ide-languages')
  assert.equal(typeof apply, 'function')
  assert.equal(typeof EditorLanguageRegistry, 'function')
  const registry = new EditorLanguageRegistry()
  registry.registerLanguage({ id: 'alpha', name: 'Alpha', fileMatch: { extensions: ['.alpha'] } })
  assert.equal(registry.languageOf('a.alpha'), 'alpha')
})
