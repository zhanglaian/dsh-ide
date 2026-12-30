/**
 * W1 客户端编辑器语言注册表行为测试（API 约定 `.scratch/language-platform/w1-api.md` §2/§4）。
 *
 * 导入 lead 统一编译后的 `../lib/client/registry.js` 与 `../lib/client/index.js`；
 * 本文件本身不依赖 DOM / React / CodeMirror，可直接在 Node 下运行。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const { EditorLanguageRegistry } = await import('../lib/client/registry.js')
const { apply, name } = await import('../lib/client/index.js')

/** 构造一份最小合法贡献（含全部可选字段）；overrides 覆盖顶层字段。 */
function contribution(overrides = {}) {
  return {
    id: 'alpha-editor',
    languageId: 'alpha',
    editing: {
      lineComments: ['//'],
      brackets: [{ open: '(', close: ')' }],
      tabSize: 2,
    },
    syntax: { load: async () => ({ extension: { id: 'alpha-syntax' } }) },
    snippets: ['snippets/alpha.json'],
    structure: { outline: () => [], fold: () => [] },
    embedded: { languageIds: ['alpha'] },
    ...overrides,
  }
}

/** 手动控制 resolve/reject 的 Promise。 */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('register：登记、查询、revision 与幂等注销闭包', () => {
  const registry = new EditorLanguageRegistry()
  assert.equal(registry.getRevision(), 0)
  assert.deepEqual(registry.list(), [])
  assert.equal(registry.get('alpha'), undefined)
  assert.equal(registry.getById('alpha-editor'), undefined)
  assert.equal(registry.has('alpha'), false)

  const events = []
  const unsubscribe = registry.subscribe(() => events.push(registry.getRevision()))
  assert.equal(registry.getRevision(), 0, '订阅本身不改变 revision')

  const alpha = contribution()
  const disposeAlpha = registry.register(alpha)
  assert.equal(typeof disposeAlpha, 'function')
  assert.equal(registry.getRevision(), 1)
  assert.deepEqual(events, [1])
  assert.equal(registry.get('alpha'), alpha)
  assert.equal(registry.getById(alpha.id), alpha)
  assert.equal(registry.has('alpha'), true)
  assert.deepEqual(registry.list(), [alpha])

  const beta = contribution({ id: 'beta-editor', languageId: 'beta' })
  registry.register(beta)
  assert.equal(registry.getRevision(), 2)
  assert.deepEqual(events, [1, 2])
  assert.deepEqual(registry.list(), [alpha, beta], 'list 按注册顺序返回')

  // list() 返回新数组：外部改动不影响注册表。
  registry.list().length = 0
  assert.equal(registry.list().length, 2)

  // 注销闭包幂等：第二次调用不再删除/通知/改 revision。
  disposeAlpha()
  assert.equal(registry.get('alpha'), undefined)
  assert.equal(registry.getById(alpha.id), undefined)
  assert.equal(registry.has('alpha'), false)
  assert.equal(registry.getRevision(), 3)
  assert.deepEqual(events, [1, 2, 3])
  assert.deepEqual(registry.list(), [beta])
  disposeAlpha()
  assert.equal(registry.getRevision(), 3)
  assert.deepEqual(events, [1, 2, 3])

  // 按 id 注销另一个；重复按 id 注销返回 false 且不改 revision / 不通知。
  assert.equal(registry.unregister('beta-editor'), true)
  assert.equal(registry.getRevision(), 4)
  assert.deepEqual(registry.list(), [])
  assert.equal(registry.unregister('beta-editor'), false)
  assert.equal(registry.unregister('never-registered'), false)
  assert.equal(registry.getRevision(), 4)
  assert.deepEqual(events, [1, 2, 3, 4])

  unsubscribe()
  registry.register(contribution({ id: 'gamma-editor', languageId: 'gamma' }))
  assert.equal(registry.getRevision(), 5)
  assert.deepEqual(events, [1, 2, 3, 4], '退订后不再收到通知')
})

test('注销闭包只删自己那一份：旧闭包不会删掉同 id 的重新注册', () => {
  const registry = new EditorLanguageRegistry()
  const first = contribution()
  const disposeFirst = registry.register(first) // rev 1
  disposeFirst() // rev 2
  const replacement = contribution()
  const disposeReplacement = registry.register(replacement) // rev 3
  assert.equal(registry.getById('alpha-editor'), replacement)
  assert.equal(registry.get('alpha'), replacement)

  // 已消费的旧闭包完全无效果。
  disposeFirst()
  assert.equal(registry.getById('alpha-editor'), replacement)
  assert.equal(registry.get('alpha'), replacement)
  assert.equal(registry.getRevision(), 3)

  // 外部按 id 注销后，同一个 id 又被第三个贡献占用；旧闭包此时才首次调用，
  // 身份检查（getById(id) === 注册时的贡献）必须阻止它误删新贡献。
  registry.unregister('alpha-editor') // rev 4
  const third = contribution()
  registry.register(third) // rev 5
  disposeReplacement()
  assert.equal(registry.getById('alpha-editor'), third)
  assert.equal(registry.get('alpha'), third)
  assert.equal(registry.getRevision(), 5)

  // 再次调用已消费的旧闭包仍无效果。
  disposeReplacement()
  assert.equal(registry.getById('alpha-editor'), third)
  assert.equal(registry.getRevision(), 5)
})

test('register 校验顺序与冲突：形状 → 重复 id → 重复 languageId，失败不改变状态', () => {
  const registry = new EditorLanguageRegistry()
  const first = contribution()
  registry.register(first)
  const revision = registry.getRevision()
  let notifications = 0
  registry.subscribe(() => {
    notifications += 1
  })

  // 1) 形状不合法优先于重复 id：languageId 为空 → 报形状问题，而非重复 id。
  assert.throws(
    () => registry.register({ id: first.id, languageId: '  ' }),
    (error) =>
      error instanceof Error &&
      /needs a non-empty languageId/.test(error.message) &&
      !/already registered/.test(error.message),
  )
  // 2) 形状合法但 id 与 languageId 都重复：先报重复 id。
  assert.throws(
    () => registry.register({ id: first.id, languageId: first.languageId }),
    (error) =>
      error instanceof Error &&
      /editor contribution "alpha-editor" is already registered/.test(error.message),
  )
  // 3) 仅 languageId 重复（id 不同）：报该语言已有贡献，并指明占用者。
  assert.throws(
    () => registry.register({ id: 'other-editor', languageId: first.languageId }),
    (error) =>
      error instanceof Error &&
      /language "alpha" already has editor contribution "alpha-editor"/.test(error.message),
  )
  // 4) id 重复但换 languageId：报重复 id。
  assert.throws(
    () => registry.register({ id: first.id, languageId: 'gamma' }),
    (error) => error instanceof Error && /already registered/.test(error.message),
  )

  assert.equal(registry.getRevision(), revision)
  assert.equal(notifications, 0)
  assert.deepEqual(registry.list(), [first])
  assert.equal(registry.get('gamma'), undefined)
  assert.equal(registry.getById('other-editor'), undefined)
})

test('register 拒绝非法 contribution（共享校验消息透传），不改变状态与通知', () => {
  const registry = new EditorLanguageRegistry()
  const invalid = [
    ['null', null, /editor contribution must be an object/],
    ['undefined', undefined, /editor contribution must be an object/],
    ['非对象', 'alpha', /editor contribution must be an object/],
    ['缺 id', { languageId: 'alpha' }, /needs a non-empty id/],
    ['空白 id', { id: '   ', languageId: 'alpha' }, /needs a non-empty id/],
    ['缺 languageId', { id: 'x' }, /needs a non-empty languageId/],
    ['空白 languageId', { id: 'x', languageId: '   ' }, /needs a non-empty languageId/],
    [
      'editing.tabSize 越界',
      { id: 'x', languageId: 'alpha', editing: { tabSize: 0 } },
      /editing\.tabSize/,
    ],
    [
      'editing.brackets 形状错',
      { id: 'x', languageId: 'alpha', editing: { brackets: [{ open: '(', close: 1 }] } },
      /editing\.brackets/,
    ],
    [
      'syntax.load 非函数',
      { id: 'x', languageId: 'alpha', syntax: { load: 'nope' } },
      /syntax must provide load\(\)/,
    ],
    [
      'snippets 不安全路径（绝对）',
      { id: 'x', languageId: 'alpha', snippets: ['/abs.json'] },
      /snippets must be safe relative paths/,
    ],
    [
      'snippets 不安全路径（越界）',
      { id: 'x', languageId: 'alpha', snippets: ['../escape.json'] },
      /snippets must be safe relative paths/,
    ],
    [
      'structure.outline 非函数',
      { id: 'x', languageId: 'alpha', structure: { outline: 'nope' } },
      /structure\.outline must be a function/,
    ],
    [
      'embedded.languageIds 非法',
      { id: 'x', languageId: 'alpha', embedded: { languageIds: [1] } },
      /embedded\.languageIds/,
    ],
  ]
  let notifications = 0
  registry.subscribe(() => {
    notifications += 1
  })
  for (const [label, value, pattern] of invalid) {
    assert.throws(
      () => registry.register(value),
      (error) => error instanceof Error && pattern.test(error.message),
      label,
    )
  }
  assert.equal(registry.getRevision(), 0)
  assert.equal(notifications, 0)
  assert.deepEqual(registry.list(), [])
  assert.equal(registry.syntaxStateOf('alpha'), 'missing')
})

test('editingOf / snippetsOf / structureOf / embeddedOf 按 languageId 查询，缺失回退 undefined / []', () => {
  const registry = new EditorLanguageRegistry()
  const editing = {
    lineComments: ['//'],
    blockComment: { start: '/*', end: '*/' },
    brackets: [{ open: '{', close: '}' }],
    tabSize: 4,
  }
  const structure = { outline: () => [], fold: () => [] }
  const embedded = { languageIds: ['alpha', 'beta'] }
  const full = contribution({
    id: 'full-editor',
    languageId: 'full',
    editing,
    structure,
    embedded,
    snippets: ['snippets/a.json', 'snippets/b.json'],
  })
  const bare = { id: 'bare-editor', languageId: 'bare' }
  registry.register(full)
  registry.register(bare)

  assert.equal(registry.editingOf('full'), editing)
  assert.deepEqual(registry.snippetsOf('full'), ['snippets/a.json', 'snippets/b.json'])
  assert.equal(registry.structureOf('full'), structure)
  assert.equal(registry.embeddedOf('full'), embedded)

  // 只在 bare 上声明了最少字段：其余均回退。
  assert.equal(registry.editingOf('bare'), undefined)
  assert.deepEqual(registry.snippetsOf('bare'), [])
  assert.equal(registry.structureOf('bare'), undefined)
  assert.equal(registry.embeddedOf('bare'), undefined)

  // 未注册的语言一律安全回退。
  for (const languageId of ['unknown', '']) {
    assert.equal(registry.get(languageId), undefined)
    assert.equal(registry.getById(languageId), undefined)
    assert.equal(registry.has(languageId), false)
    assert.equal(registry.editingOf(languageId), undefined)
    assert.deepEqual(registry.snippetsOf(languageId), [])
    assert.equal(registry.structureOf(languageId), undefined)
    assert.equal(registry.embeddedOf(languageId), undefined)
    assert.equal(registry.syntaxStateOf(languageId), 'missing')
    assert.equal(registry.syntaxErrorOf(languageId), undefined)
  }
})

test('语法懒加载：register 不触发 load；首次 loadSyntax 才加载、缓存结果、通知状态但不改 revision', async () => {
  const registry = new EditorLanguageRegistry()
  let loads = 0
  const support = { languageId: 'alpha', extension: { kind: 'alpha-syntax' } }
  const alpha = contribution({
    syntax: {
      load: async () => {
        loads += 1
        return support
      },
    },
  })
  const dispose = registry.register(alpha)
  assert.equal(loads, 0, '注册不调用语法加载器')
  assert.equal(registry.syntaxStateOf('alpha'), 'idle')
  assert.equal(registry.syntaxErrorOf('alpha'), undefined)
  assert.equal(registry.getRevision(), 1)

  const states = []
  const unsubscribe = registry.subscribe(() => {
    states.push(registry.syntaxStateOf('alpha'))
  })

  const pending = registry.loadSyntax('alpha')
  assert.equal(loads, 1, 'load() 在 loadSyntax 调用时同步触发')
  assert.equal(registry.syntaxStateOf('alpha'), 'loading')
  const first = await pending
  assert.equal(first, support)
  assert.equal(loads, 1)
  assert.equal(registry.syntaxStateOf('alpha'), 'loaded')
  assert.equal(registry.syntaxErrorOf('alpha'), undefined)
  assert.deepEqual(states, ['loading', 'loaded'])
  assert.equal(registry.getRevision(), 1, '语法状态变化不改变 revision')

  // 已加载：后续调用直接返回缓存，不再调用 load()。
  const second = await registry.loadSyntax('alpha')
  assert.equal(second, support)
  assert.equal(loads, 1)
  assert.deepEqual(states, ['loading', 'loaded'], '命中缓存不重复通知')

  // 注销后语法缓存清空；重新注册同语言的贡献从 idle 开始，不复用旧缓存。
  dispose()
  assert.equal(registry.syntaxStateOf('alpha'), 'missing')
  assert.equal(registry.syntaxErrorOf('alpha'), undefined)
  assert.equal(registry.getRevision(), 2)
  assert.equal(await registry.loadSyntax('alpha'), undefined)

  let freshLoads = 0
  const freshSupport = { extension: { kind: 'fresh' } }
  registry.register(
    contribution({
      id: 'fresh-editor',
      languageId: 'alpha',
      syntax: {
        load: async () => {
          freshLoads += 1
          return freshSupport
        },
      },
    }),
  )
  assert.equal(registry.syntaxStateOf('alpha'), 'idle')
  assert.equal(freshLoads, 0)
  assert.equal(await registry.loadSyntax('alpha'), freshSupport)
  assert.equal(freshLoads, 1)
  assert.equal(loads, 1, '旧贡献的 loader 不会被再次调用')
  assert.equal(registry.getRevision(), 3)
  unsubscribe()
})

test('无贡献或无 syntax：状态 missing，loadSyntax 返回 undefined，syntaxErrorOf 为 undefined', async () => {
  const registry = new EditorLanguageRegistry()
  assert.equal(registry.syntaxStateOf('ghost'), 'missing')
  assert.equal(registry.syntaxErrorOf('ghost'), undefined)
  assert.equal(await registry.loadSyntax('ghost'), undefined)

  registry.register({ id: 'plain-editor', languageId: 'plain' })
  assert.equal(registry.syntaxStateOf('plain'), 'missing')
  assert.equal(registry.syntaxErrorOf('plain'), undefined)
  assert.equal(await registry.loadSyntax('plain'), undefined)

  registry.unregister('plain-editor')
  assert.equal(registry.syntaxStateOf('plain'), 'missing')
  assert.equal(registry.syntaxErrorOf('plain'), undefined)
})

test('并发 loadSyntax 共享同一个 in-flight Promise 且只调用一次 load()', async () => {
  const registry = new EditorLanguageRegistry()
  const gate = deferred()
  let loads = 0
  const support = { extension: { kind: 'gated' } }
  registry.register(
    contribution({
      syntax: {
        load: () => {
          loads += 1
          return gate.promise
        },
      },
    }),
  )
  const states = []
  registry.subscribe(() => states.push(registry.syntaxStateOf('alpha')))

  const p1 = registry.loadSyntax('alpha')
  const p2 = registry.loadSyntax('alpha')
  const p3 = registry.loadSyntax('alpha')
  assert.equal(loads, 1)
  assert.equal(p1, p2, '并发调用共享同一个 Promise 引用')
  assert.equal(p2, p3)
  assert.equal(registry.syntaxStateOf('alpha'), 'loading')
  assert.deepEqual(states, ['loading'])

  gate.resolve(support)
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1, support)
  assert.equal(r2, support)
  assert.equal(r3, support)
  assert.equal(loads, 1)
  assert.equal(registry.syntaxStateOf('alpha'), 'loaded')
  assert.deepEqual(states, ['loading', 'loaded'])

  // 加载完成后的调用不再是同一个 Promise，但返回同一缓存对象且不重新加载。
  const p4 = registry.loadSyntax('alpha')
  assert.notEqual(p4, p1)
  assert.equal(await p4, support)
  assert.equal(loads, 1)
})

test('语法加载失败回退：异步拒绝 / 同步抛错 / 非 Error 原因 → failed、记录消息、不重试、不抛', async () => {
  const cases = [
    ['异步拒绝 Error', async () => { throw new Error('async-boom') }, 'async-boom'],
    ['同步抛错 Error', () => { throw new Error('sync-boom') }, 'sync-boom'],
    ['同步抛字符串', () => { throw 'plain-failure' }, 'plain-failure'],
    ['异步拒绝非 Error', () => Promise.reject({ code: 7 }), '[object Object]'],
    ['异步拒绝 undefined', () => Promise.reject(undefined), 'undefined'],
  ]
  for (const [label, load, expectedMessage] of cases) {
    const registry = new EditorLanguageRegistry()
    let loads = 0
    registry.register(
      contribution({
        syntax: {
          load: () => {
            loads += 1
            return load()
          },
        },
      }),
    )
    const states = []
    registry.subscribe(() => states.push(registry.syntaxStateOf('alpha')))

    let result
    await assert.doesNotReject(async () => {
      result = await registry.loadSyntax('alpha')
    }, `${label} 不应 reject`)
    assert.equal(result, undefined, label)
    assert.equal(loads, 1, label)
    assert.equal(registry.syntaxStateOf('alpha'), 'failed', label)
    assert.equal(registry.syntaxErrorOf('alpha'), expectedMessage, label)
    assert.deepEqual(states, ['loading', 'failed'], label)
    assert.equal(registry.getRevision(), 1, label)

    // 失败后不重试：直接 undefined，不再加载、不再通知、状态保持 failed。
    assert.equal(await registry.loadSyntax('alpha'), undefined, label)
    assert.equal(loads, 1, label)
    assert.deepEqual(states, ['loading', 'failed'], label)
    assert.equal(registry.syntaxStateOf('alpha'), 'failed', label)
    assert.equal(registry.syntaxErrorOf('alpha'), expectedMessage, label)
    assert.equal(registry.getRevision(), 1, label)
  }
})

test('语法加载非法返回：状态 failed、记录说明、返回 undefined、不重试', async () => {
  const cases = [
    ['null', null],
    ['undefined', undefined],
    ['数字', 42],
    ['字符串', 'not-a-support'],
    ['函数', () => {}],
    ['缺 extension', {}],
    ['extension 为 undefined', { extension: undefined }],
  ]
  for (const [label, value] of cases) {
    const registry = new EditorLanguageRegistry()
    let loads = 0
    registry.register(
      contribution({
        syntax: {
          load: async () => {
            loads += 1
            return value
          },
        },
      }),
    )
    const states = []
    registry.subscribe(() => states.push(registry.syntaxStateOf('alpha')))
    const result = await registry.loadSyntax('alpha')
    assert.equal(result, undefined, label)
    assert.equal(loads, 1, label)
    assert.equal(registry.syntaxStateOf('alpha'), 'failed', label)
    const error = registry.syntaxErrorOf('alpha')
    assert.equal(typeof error, 'string', label)
    assert.match(error, /extension/, label)
    assert.deepEqual(states, ['loading', 'failed'], label)
    assert.equal(await registry.loadSyntax('alpha'), undefined, label)
    assert.equal(loads, 1, label)
    assert.equal(registry.getRevision(), 1, label)
  }

  // 边界：extension 只要 !== undefined 就是合法支持（null / false / 0 / '' 也算已定义）。
  for (const extension of [null, false, 0, '']) {
    const registry = new EditorLanguageRegistry()
    const support = { extension }
    registry.register(contribution({ syntax: { load: async () => support } }))
    assert.equal(await registry.loadSyntax('alpha'), support)
    assert.equal(registry.syntaxStateOf('alpha'), 'loaded')
    assert.equal(registry.syntaxErrorOf('alpha'), undefined)
  }
})

test('加载期间卸载贡献：迟到结果被丢弃，状态保持 missing，不通知、不改 revision', async () => {
  const registry = new EditorLanguageRegistry()
  let release
  let loads = 0
  registry.register(
    contribution({
      id: 'old-editor',
      languageId: 'shared',
      syntax: {
        load: () => {
          loads += 1
          return new Promise((resolve) => {
            release = resolve
          })
        },
      },
    }),
  )
  const pending = registry.loadSyntax('shared')
  assert.equal(loads, 1)
  assert.equal(registry.syntaxStateOf('shared'), 'loading')

  const events = []
  registry.subscribe(() => events.push(registry.syntaxStateOf('shared')))
  assert.equal(registry.unregister('old-editor'), true)
  assert.equal(registry.syntaxStateOf('shared'), 'missing')
  assert.equal(registry.syntaxErrorOf('shared'), undefined)
  assert.deepEqual(events, ['missing'])
  const revisionAfterUnregister = registry.getRevision()

  // 旧加载迟到：调用方得到 undefined，状态仍 missing、无新通知、revision 不变。
  release({ extension: { stale: true } })
  assert.equal(await pending, undefined)
  assert.equal(registry.syntaxStateOf('shared'), 'missing')
  assert.equal(registry.syntaxErrorOf('shared'), undefined)
  assert.equal(registry.getRevision(), revisionAfterUnregister)
  assert.deepEqual(events, ['missing'])
})

test('旧加载不污染新贡献：卸载后重新注册并加载新语法，旧加载迟到被丢弃', async () => {
  const registry = new EditorLanguageRegistry()
  let releaseOld
  let oldLoads = 0
  registry.register(
    contribution({
      id: 'old-editor',
      languageId: 'shared',
      syntax: {
        load: () => {
          oldLoads += 1
          return new Promise((resolve) => {
            releaseOld = resolve
          })
        },
      },
    }),
  )
  const oldPromise = registry.loadSyntax('shared')
  assert.equal(oldLoads, 1)
  const oldRevision = registry.getRevision()

  const notifications = []
  registry.subscribe(() => notifications.push(registry.syntaxStateOf('shared')))

  assert.equal(registry.unregister('old-editor'), true)
  assert.equal(registry.getRevision(), oldRevision + 1)

  let releaseNew
  let newLoads = 0
  const newContribution = contribution({
    id: 'new-editor',
    languageId: 'shared',
    syntax: {
      load: () => {
        newLoads += 1
        return new Promise((resolve) => {
          releaseNew = resolve
        })
      },
    },
  })
  registry.register(newContribution)
  const newPromise = registry.loadSyntax('shared')
  assert.equal(newLoads, 1)
  assert.equal(registry.syntaxStateOf('shared'), 'loading')
  const notificationsBeforeOldSettles = [...notifications]
  const revisionBeforeOldSettles = registry.getRevision()

  // 旧加载先返回（带一份看似合法的支持）：必须被丢弃，不得覆盖新贡献的状态。
  releaseOld({ extension: { stale: true } })
  assert.equal(await oldPromise, undefined)
  assert.equal(registry.syntaxStateOf('shared'), 'loading', '新贡献仍在加载，旧结果不得落地')
  assert.equal(registry.syntaxErrorOf('shared'), undefined)
  assert.equal(registry.getRevision(), revisionBeforeOldSettles)
  assert.deepEqual(notifications, notificationsBeforeOldSettles, '旧贡献的迟到结果不通知订阅者')

  const freshSupport = { extension: { fresh: true } }
  releaseNew(freshSupport)
  assert.equal(await newPromise, freshSupport)
  assert.equal(registry.syntaxStateOf('shared'), 'loaded')
  assert.equal(await registry.loadSyntax('shared'), freshSupport)
  assert.equal(newLoads, 1)
  assert.equal(oldLoads, 1)
  assert.equal(registry.getRevision(), revisionBeforeOldSettles)

  // 新贡献注销后状态回到 missing，没有残留旧缓存。
  assert.equal(registry.unregister('new-editor'), true)
  assert.equal(registry.syntaxStateOf('shared'), 'missing')
  assert.equal(registry.syntaxErrorOf('shared'), undefined)
})

test('订阅者抛错不影响注册表状态，也不让 loadSyntax 抛出', async () => {
  const registry = new EditorLanguageRegistry()
  registry.subscribe(() => {
    throw new Error('observer-boom')
  })
  const alpha = contribution()
  assert.doesNotThrow(() => registry.register(alpha))
  assert.equal(registry.get('alpha'), alpha)
  assert.equal(registry.getRevision(), 1)

  let support
  await assert.doesNotReject(async () => {
    support = await registry.loadSyntax('alpha')
  })
  assert.deepEqual(support, { extension: { id: 'alpha-syntax' } })
  assert.equal(registry.syntaxStateOf('alpha'), 'loaded')
})

test('reconcileManifest：ok / missing / unknown / mismatch / duplicate', () => {
  const registry = new EditorLanguageRegistry()
  const alpha = contribution()
  registry.register(alpha)

  const manifest = (editor) => ({
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'demo-pack',
    languages: [{ id: 'alpha', name: 'Alpha', extensions: ['.alpha'] }],
    editor,
  })
  const matchedEditor = { id: alpha.id, languageId: alpha.languageId }

  // ok：manifest 的 editor 声明与运行时注册完全一致。
  assert.deepEqual(registry.reconcileManifest(manifest([matchedEditor])), { ok: true, issues: [] })

  // missing：manifest 声明了未注册的贡献。
  const missing = registry.reconcileManifest(
    manifest([matchedEditor, { id: 'ghost-editor', languageId: 'alpha' }]),
  )
  assert.equal(missing.ok, false)
  assert.deepEqual(
    missing.issues.map((issue) => [issue.path, issue.code]),
    [['editor', 'missing-runtime-editor']],
  )
  assert.match(missing.issues[0].message, /ghost-editor/)

  // unknown：运行时注册了 manifest 未声明的贡献。
  const unknown = registry.reconcileManifest(manifest([]))
  assert.equal(unknown.ok, false)
  assert.deepEqual(
    unknown.issues.map((issue) => [issue.path, issue.code]),
    [['editor', 'unknown-runtime-editor']],
  )
  assert.match(unknown.issues[0].message, /alpha-editor/)

  // mismatch：同 id 但 languageId 不一致。
  const mismatch = registry.reconcileManifest(manifest([{ id: alpha.id, languageId: 'beta' }]))
  assert.equal(mismatch.ok, false)
  assert.deepEqual(
    mismatch.issues.map((issue) => [issue.path, issue.code]),
    [['editor', 'editor-language-mismatch']],
  )
  assert.match(mismatch.issues[0].message, /alpha-editor/)

  // duplicate：公开 register 按设计拒绝重复 id，所以运行时不会产生重复条目；
  // 这里按同一方法的 `this` 契约（只读 list()）向 shared 对账传入重复条目，确认重复分支被报出。
  const duplicate = EditorLanguageRegistry.prototype.reconcileManifest.call(
    { list: () => [alpha, { ...alpha }] },
    manifest([matchedEditor]),
  )
  assert.equal(duplicate.ok, false)
  assert.deepEqual(
    duplicate.issues.map((issue) => [issue.path, issue.code]),
    [['editor', 'duplicate-runtime-editor']],
  )

  // manifest 未声明 editor 且运行时为空 → ok。
  assert.deepEqual(new EditorLanguageRegistry().reconcileManifest(manifest([])), {
    ok: true,
    issues: [],
  })
})

test('客户端入口：name、导出与 apply 通过 ctx.provide 提供 devtoolsEditorLanguages', () => {
  assert.equal(name, 'dsh-ide-languages')
  assert.equal(typeof apply, 'function')
  assert.equal(typeof EditorLanguageRegistry, 'function')

  const provided = new Map()
  const effects = []
  const ctx = {
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    provide(key, value) {
      provided.set(key, value)
      return () => {
        if (provided.get(key) === value) provided.delete(key)
      }
    },
  }
  apply(ctx)
  assert.equal(provided.has('devtoolsEditorLanguages'), true)
  const registry = provided.get('devtoolsEditorLanguages')
  assert.ok(registry instanceof EditorLanguageRegistry)
  assert.equal(registry.getRevision(), 0)
  assert.equal(effects.length, 1)
  assert.equal(effects[0].label, 'dsh-ide-languages: editor languages')
  assert.equal(typeof effects[0].dispose, 'function')

  // 通过 ctx 提供的实例可正常注册/查询。
  const dispose = registry.register({
    id: 'entry-editor',
    languageId: 'entry',
    snippets: ['snippets/entry.json'],
  })
  assert.equal(registry.has('entry'), true)
  dispose()
  assert.equal(registry.has('entry'), false)

  // effect 回收：provide 的 disposer 被调用后服务撤销。
  effects[0].dispose()
  assert.equal(provided.has('devtoolsEditorLanguages'), false)
})
