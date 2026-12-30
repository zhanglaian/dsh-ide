// 运行锚点注册面（`ctx.devtoolsRunAnchors` 背后的纯登记簿）的语义测试。
//
// 决策见 ADR-0024 第 8 条：运行锚点不属于文件语言身份，0.8 从
// `LanguageRegistration.anchors` 拆到独立注册面。登记簿是插件与宿主唯一的运行时
// 实现，所以这里不碰 cordis，只钉语义：
//
// - 注册/查找/注销：按 `want` + `matches(file)`，注册顺序优先（与旧
//   `LanguageRegistry.anchorFor` 逐字一致）；
// - 注册键（`id ?? want`）重复在落表前响亮抛；空 `want` / 空 `id` 同样抛；
// - 注销闭包幂等，且迟到调用不能误删同键重注册的新 provider；
// - revision 只统计内容变化，订阅/退订不计；`listAnchorProviders()` 返回副本。
import assert from 'node:assert/strict'
import test from 'node:test'

const { RunAnchorDetectorRegistry, RunAnchorRegistry } = await import('../lib/run-anchor.js')

/**
 * 造一条运行锚点 provider。
 *
 * @param want - 客户端请求里的种类。
 * @param options - id / 匹配规则 / materialize 返回值。
 * @returns 形状完整的注册对象。
 */
function anchor(want, options = {}) {
  const { id, match = () => true, materialize } = options
  return {
    ...(id === undefined ? {} : { id }),
    want,
    matches: match,
    materialize:
      materialize ??
      (async (input) => ({ ok: false, reason: `not materialized in this test (${input.file})` })),
  }
}

// ─────────────────────────── 空表与注册 ───────────────────────────

test('空表：查找全部失败、revision 为 0、isEmpty 为 true', () => {
  const registry = new RunAnchorRegistry()
  assert.equal(registry.isEmpty(), true)
  assert.equal(registry.getRevision(), 0)
  assert.deepEqual(registry.listAnchorProviders(), [])
  assert.equal(registry.anchorFor('src/Main.java', 'java'), undefined)
  assert.equal(registry.get('java'), undefined)
  assert.equal(registry.has('java'), false)
})

test('注册后可查：按 want + matches 找 provider（与文件内容无关，只看 provider 的 matches）', () => {
  const registry = new RunAnchorRegistry()
  const java = anchor('java', { id: 'lang-java.anchor', match: (file) => file.endsWith('.java') })
  const dispose = registry.register(java)
  assert.equal(registry.isEmpty(), false)
  assert.equal(registry.get('lang-java.anchor'), java)
  assert.equal(registry.has('lang-java.anchor'), true)
  assert.equal(registry.anchorFor('src/Main.java', 'java'), java)
  assert.equal(registry.anchorFor('src/Main.kt', 'java'), undefined, 'matches 不命中时 undefined')
  assert.equal(registry.anchorFor('src/Main.java', 'python'), undefined, 'want 不同时 undefined')
  assert.deepEqual(registry.listAnchorProviders(), [java])
  dispose()
})

test('注册顺序决定同 want 多 provider 的优先级（旧 anchorFor 语义）', () => {
  const registry = new RunAnchorRegistry()
  const first = anchor('node', { id: 'node.first', match: (file) => file.endsWith('.js') })
  const second = anchor('node', { id: 'node.second', match: (file) => file.endsWith('.js') })
  registry.register(first)
  registry.register(second)
  assert.equal(registry.anchorFor('a.js', 'node'), first, '先注册的先命中')
  assert.equal(registry.listAnchorProviders().length, 2, '同一个 want 允许两个注册键（按文件分工）')
  // 注销第一个后由第二个接手。
  registry.unregister('node.first')
  assert.equal(registry.anchorFor('a.js', 'node'), second)
})

test('查找顺序跟随注册顺序（不是 id 字典序）', () => {
  const registry = new RunAnchorRegistry()
  const z = anchor('lang', { id: 'z-provider', match: (file) => file.endsWith('.a') })
  const a = anchor('lang', { id: 'a-provider', match: (file) => file.endsWith('.b') })
  registry.register(z)
  registry.register(a)
  assert.deepEqual(registry.listAnchorProviders(), [z, a])
  assert.equal(registry.anchorFor('x.a', 'lang'), z)
  assert.equal(registry.anchorFor('x.b', 'lang'), a)
})

// ─────────────────────────── 校验（接线错误要响亮） ───────────────────────────

test('重复注册键在落表前抛：同一个 id 两次 → 响亮错误，表里仍只有第一份', () => {
  const registry = new RunAnchorRegistry()
  const first = anchor('java', { id: 'java' })
  registry.register(first)
  assert.throws(() => registry.register(anchor('java', { id: 'java' })), /run anchor "java" is already registered/u)
  assert.deepEqual(registry.listAnchorProviders(), [first], '失败注册不能留下半条')
})

test('省略 id 时注册键退回 want：同 want 两次注册（都省略 id）→ 响亮错误', () => {
  const registry = new RunAnchorRegistry()
  registry.register(anchor('python'))
  assert.throws(
    () => registry.register(anchor('python')),
    /run anchor "python" is already registered/u,
    '省略 id 时不能靠同 want 悄悄双注册',
  )
  assert.equal(registry.listAnchorProviders().length, 1)
})

test('空 want / 空 id 在注册那刻抛（不造幽灵条目）', () => {
  const registry = new RunAnchorRegistry()
  assert.throws(() => registry.register(anchor('')), /non-empty "want"/u)
  assert.throws(() => registry.register(anchor('  ')), /non-empty "want"/u)
  assert.throws(() => registry.register(anchor('java', { id: '' })), /non-empty "id"/u)
  assert.throws(() => registry.register(anchor('java', { id: '   ' })), /non-empty "id"/u)
  assert.equal(registry.isEmpty(), true)
  assert.equal(registry.getRevision(), 0)
})

// ─────────────────────────── 注销 ───────────────────────────

test('注销闭包幂等，且只撤自己注册的那一份', () => {
  const registry = new RunAnchorRegistry()
  const registration = anchor('java', { id: 'java' })
  const dispose = registry.register(registration)
  dispose()
  assert.equal(registry.isEmpty(), true)
  assert.equal(registry.anchorFor('a.java', 'java'), undefined)
  assert.equal(registry.getRevision(), 2, '注册 + 注销 = 两次内容变化')
  dispose()
  assert.equal(registry.getRevision(), 2, '幂等注销不再改变 revision')
})

test('迟到注销闭包不误删重新注册的同一注册键', () => {
  const registry = new RunAnchorRegistry()
  const staleDispose = registry.register(anchor('java', { id: 'java' }))
  assert.equal(registry.unregister('java'), true)
  const replacement = anchor('java', { id: 'java', match: (file) => file.endsWith('.java') })
  registry.register(replacement)
  staleDispose()
  assert.equal(registry.get('java'), replacement, '旧闭包不能误删新 provider')
  assert.equal(registry.anchorFor('a.java', 'java'), replacement)
})

test('宿主注册表：注销后重新注册同一个 provider 对象，旧闭包同样失效（token 身份）', () => {
  const registry = new RunAnchorRegistry()
  const same = anchor('java', { id: 'java' })
  const staleDispose = registry.register(same)
  assert.equal(registry.unregister('java'), true)
  const freshDispose = registry.register(same)
  staleDispose()
  assert.equal(registry.get('java'), same, '旧闭包不能误删同对象的新登记')
  assert.equal(registry.anchorFor('A.java', 'java'), same)
  freshDispose()
  assert.equal(registry.get('java'), undefined)
})

test('按注册键注销：存在返回 true、不存在返回 false（不改变 revision）', () => {
  const registry = new RunAnchorRegistry()
  registry.register(anchor('node', { id: 'node.anchor' }))
  const before = registry.getRevision()
  assert.equal(registry.unregister('node.anchor'), true)
  assert.equal(registry.unregister('node.anchor'), false)
  assert.equal(registry.getRevision(), before + 1)
})

// ─────────────────────────── 订阅与 revision ───────────────────────────

test('subscribe 在注册 / 注销时通知；退订后不再通知，且订阅本身不动 revision', () => {
  const registry = new RunAnchorRegistry()
  const seen = []
  const unsubscribe = registry.subscribe(() => seen.push(registry.getRevision()))
  assert.equal(registry.getRevision(), 0, '订阅不算内容变化')
  registry.register(anchor('java', { id: 'java' }))
  registry.unregister('java')
  assert.deepEqual(seen, [1, 2], '回调里读到的 revision 已包含本次变化')
  unsubscribe()
  registry.register(anchor('node', { id: 'node' }))
  assert.deepEqual(seen, [1, 2], '退订后不再通知')
  assert.equal(registry.getRevision(), 3)
})

test('listAnchorProviders 返回副本：调用方改数组影响不到登记簿', () => {
  const registry = new RunAnchorRegistry()
  registry.register(anchor('java', { id: 'java' }))
  const list = registry.listAnchorProviders()
  list.length = 0
  assert.equal(registry.listAnchorProviders().length, 1)
})

// ─────────────────────────── materialize 透传 ───────────────────────────

test('anchorFor 返回的就是注册的那份 provider：materialize 原样透传宿主事实', async () => {
  const registry = new RunAnchorRegistry()
  const input = { root: '/w', file: 'src/Main.java', want: 'java', text: 'class Main {}', platform: 'darwin', now: 0 }
  const provider = anchor('java', {
    id: 'java',
    materialize: async (received) => ({ ok: false, reason: `got ${received.file}` }),
  })
  registry.register(provider)
  const found = registry.anchorFor(input.file, input.want)
  assert.equal(found, provider)
  const result = await found.materialize(input)
  assert.deepEqual(result, { ok: false, reason: 'got src/Main.java' })
})

// ─────────────────────────── 客户端 detector 注册表 ───────────────────────────

/** 一条最小锚点（默认第 1 行、primary）。 */
function mark(over = {}) {
  return { line: 1, kind: 'fake', label: 'Run fake', primary: true, ...over }
}

/** 一个只返回固定锚点的 detector。 */
function detector(id, marks) {
  return { id, detect: () => marks }
}

test('detector 注册表：空表返回空；注册后可查、detect 合并所有 detector 的结果', () => {
  const registry = new RunAnchorDetectorRegistry()
  assert.equal(registry.isEmpty(), true)
  assert.equal(registry.getRevision(), 0)
  assert.deepEqual(registry.detect({ file: 'a.fake', text: '' }), [])

  const one = detector('one', [mark({ line: 3, label: 'third' })])
  const dispose = registry.register(one)
  assert.equal(registry.isEmpty(), false)
  assert.equal(registry.get('one'), one)
  assert.equal(registry.has('one'), true)
  assert.deepEqual(registry.list(), [one])
  assert.deepEqual(registry.detect({ file: 'a.fake', text: '' }), [
    { line: 3, kind: 'fake', label: 'third', primary: true },
  ])
  dispose()
  assert.equal(registry.isEmpty(), true)
})

test('detector 合并：按行排序；同一 detector 同 line 只留第一条', () => {
  const registry = new RunAnchorDetectorRegistry()
  registry.register(
    detector('two', [
      mark({ line: 9, label: 'second' }),
      mark({ line: 2, label: 'first' }),
      mark({ line: 2, label: 'duplicate-in-one-detector' }),
    ]),
  )
  const result = registry.detect({ file: 'x', text: '' })
  assert.deepEqual(
    result.map((item) => [item.line, item.label]),
    [
      [2, 'first'],
      [9, 'second'],
    ],
  )
})

test('detector 合并：后注册的 detector 在同 line 覆盖先注册的（核心 npm 先、插件后）', () => {
  const registry = new RunAnchorDetectorRegistry()
  registry.register(detector('core-npm', [mark({ line: 7, kind: 'npm-script', label: "Run 'dev'" })]))
  registry.register(detector('vue', [mark({ line: 7, kind: 'vue', label: "Vue 'dev'" })]))
  const result = registry.detect({ file: 'package.json', text: '' })
  assert.equal(result.length, 1)
  assert.deepEqual(result[0], { line: 7, kind: 'vue', label: "Vue 'dev'", primary: true })

  // 只覆盖同一行，别的脚本行仍保留核心的 npm-script 锚点。
  registry.register(detector('other', [mark({ line: 11, kind: 'other', label: 'Other' })]))
  assert.deepEqual(
    registry.detect({ file: 'package.json', text: '' }).map((item) => [item.line, item.kind]),
    [
      [7, 'vue'],
      [11, 'other'],
    ],
  )
})

test('detector 合并：无效行号丢弃；一个 detector 抛错只跳过它，不影响其它 detector', () => {
  const registry = new RunAnchorDetectorRegistry()
  registry.register(detector('valid', [mark({ line: 5 })]))
  registry.register({ id: 'bad-lines', detect: () => [mark({ line: 0 }), mark({ line: -2 }), mark({ line: 1.5 })] })
  registry.register({
    id: 'throws',
    detect: () => {
      throw new Error('plugin bug')
    },
  })
  registry.register(detector('after', [mark({ line: 2 })]))
  assert.deepEqual(
    registry.detect({ file: 'x', text: '' }).map((item) => item.line),
    [2, 5],
  )
})

test('detector 注册：空 id / 重复 id 响亮抛，失败注册不留半条', () => {
  const registry = new RunAnchorDetectorRegistry()
  assert.throws(() => registry.register(detector('', [])), /non-empty "id"/u)
  assert.throws(() => registry.register(detector('   ', [])), /non-empty "id"/u)
  registry.register(detector('one', []))
  assert.throws(() => registry.register(detector('one', [])), /already registered/u)
  assert.equal(registry.list().length, 1)
  assert.equal(registry.getRevision(), 1)
})

test('detector 注销：闭包幂等、不误删同名重注册；订阅在注册/注销时通知且不计 revision', () => {
  const registry = new RunAnchorDetectorRegistry()
  const seen = []
  const off = registry.subscribe(() => seen.push(registry.getRevision()))
  const first = detector('one', [])
  const dispose = registry.register(first)
  assert.equal(registry.getRevision(), 1)
  assert.equal(registry.unregister('one'), true)
  assert.equal(registry.unregister('one'), false)
  assert.deepEqual(seen, [1, 2], '回调里读到的 revision 已含本次变化')
  const replacement = detector('one', [mark({ line: 4 })])
  registry.register(replacement)
  dispose()
  assert.equal(registry.get('one'), replacement, '旧闭包不能误删新 detector')
  off()
  registry.register(detector('two', []))
  assert.deepEqual(seen, [1, 2, 3], '退订后不再通知')
  assert.equal(registry.getRevision(), 4, '订阅本身不改变 revision')
})

test('detector 防御：异步 / 非数组 / 迭代抛错只跳过该 detector，不丢其它 detector 的锚点', () => {
  const registry = new RunAnchorDetectorRegistry()
  registry.register(detector('good', [mark({ line: 5 })]))
  registry.register({ id: 'async-detector', detect: async () => [mark({ line: 1 })] })
  registry.register({ id: 'non-array', detect: () => ({ length: 1 }) })
  registry.register({ id: 'trailing-throw', detect: () => [null, undefined, 7, mark({ line: 2 })] })
  registry.register({
    id: 'throwing-iterable',
    detect: () => ({
      [Symbol.iterator]() {
        throw new Error('iterator blew up')
      },
    }),
  })
  registry.register({
    id: 'partial-throw',
    detect: () => {
      const marks = [mark({ line: 7 })]
      marks[Symbol.iterator] = function* () {
        yield marks[0]
        throw new Error('mid-iteration')
      }
      return marks
    },
  })
  registry.register({
    id: 'malformed',
    detect: () => [
      { line: 3, kind: 1, label: 'bad kind', primary: true },
      { line: 4, kind: 'fake', label: 'missing primary' },
      { line: 0, kind: 'fake', label: 'invalid line', primary: true },
      mark({ line: 6 }),
    ],
  })
  assert.deepEqual(
    registry.detect({ file: 'x', text: '' }).map((item) => item.line),
    [2, 5, 6],
    '坏条目/坏 detector 被跳过；半途抛错的 detector 不能留下半批锚点',
  )
})

test('detector 同 id 注销后用同一个对象重注册：旧闭包不能误删新登记', () => {
  const registry = new RunAnchorDetectorRegistry()
  const same = detector('same', [])
  const staleDispose = registry.register(same)
  assert.equal(registry.unregister('same'), true)
  const freshDispose = registry.register(same)
  staleDispose()
  assert.equal(registry.has('same'), true, 'token 不同的旧闭包必须失效')
  assert.equal(registry.get('same'), same)
  freshDispose()
  assert.equal(registry.has('same'), false)
})
