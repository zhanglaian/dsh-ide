// 全局搜索键 + 「新建会话」让位：纯决策 / 事件匹配 / 监听安装 / 让位编排。
//
// 这一层是**插件自己接管平台默认键**的地方（平台注册层面抢不了 Mod+N），
// 所以每条不变量都要钉住：
//   ① 平台命令一旦被用户绑键 → 我们退让，让平台分发（不重复开窗）；
//   ② 默认键被别的命令占着 → 不抢（桌面首次由让位解决；用户改回后尊重）；
//   ③ 捕获阶段命中才 preventDefault + stopPropagation，且只开一次；
//   ④ 让位只对桌面外壳做一次，且能退化解绑，绝不在 Web 上动平台配置。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()

const { SEARCH_GLOBAL_COMMAND_ID, SEARCH_GLOBAL_DEFAULT_BINDING, eventMatchesSearchKey, installGlobalSearchKey, searchKeyDecisionOf } =
  await import('../../.scratch/client/client/search/global-key.js')
const { SESSION_NEW_FALLBACK_BINDING, enforceSessionNewYield, planSessionNewYield, runtimeKindOf } = await import(
  '../../.scratch/client/client/search/session-new-yield.js'
)

/** 造一条平台目录条目。 */
function entry(id, binding) {
  return { id, binding }
}

/** 造一个平台面（目录 + 可选 runtime / 配置状态）。 */
function faceOf(entries, runtime, status) {
  return {
    ...(runtime === undefined ? {} : { runtime }),
    platform: 'macos',
    catalog: { getSnapshot: () => entries },
    ...(status === undefined ? {} : { config: { getSnapshot: () => ({ status }) } }),
  }
}

/** 造一个键盘事件桩。 */
function eventOf({ code = 'KeyN', meta = false, ctrl = false, alt = false, shift = false, repeat = false, composing = false } = {}) {
  const calls = { preventDefault: 0, stopPropagation: 0 }
  return {
    code,
    metaKey: meta,
    ctrlKey: ctrl,
    altKey: alt,
    shiftKey: shift,
    repeat,
    isComposing: composing,
    getModifierState: () => false,
    preventDefault: () => {
      calls.preventDefault += 1
    },
    stopPropagation: () => {
      calls.stopPropagation += 1
    },
    calls,
  }
}

// ── 决策 ────────────────────────────────────────────────────────────

test('默认键空闲 → 插件捕获（mac 上是 Cmd+N）', () => {
  const decision = searchKeyDecisionOf(faceOf([], 'web'))
  assert.equal(decision.kind, 'capture')
  assert.deepEqual(decision.binding, { code: 'KeyN', modifiers: ['meta'] })
})

test('用户把 devtools-search.open 绑了键 → 让平台分发，我们不插手', () => {
  const decision = searchKeyDecisionOf(faceOf([entry(SEARCH_GLOBAL_COMMAND_ID, { code: 'KeyN', modifiers: ['meta'] })], 'web'))
  assert.equal(decision.kind, 'platform')
  assert.deepEqual(decision.binding, { code: 'KeyN', modifiers: ['meta'] })
})

test('默认键被别的命令占着 → 退让（桌面首次的 session.new 就是这种）', () => {
  const decision = searchKeyDecisionOf(faceOf([entry('session.new', { code: 'KeyN', modifiers: ['meta'] })], 'desktop'))
  assert.equal(decision.kind, 'yield')
  assert.equal(decision.ownerId, 'session.new')
})

test('平台配置还在加载 → 先不接管（避免桌面双触发）', () => {
  const decision = searchKeyDecisionOf(faceOf([], 'desktop', 'loading'))
  assert.equal(decision.kind, 'disabled')
})

test('没有平台面也能给出决策（降级为捕获默认键）', () => {
  const decision = searchKeyDecisionOf(undefined)
  assert.equal(decision.kind, 'capture')
  assert.equal(decision.binding.code, 'KeyN')
})

test('Windows 档位 primary 展开成 control', () => {
  const face = { platform: 'windows', catalog: { getSnapshot: () => [] } }
  const decision = searchKeyDecisionOf(face)
  assert.equal(decision.kind, 'capture')
  assert.deepEqual(decision.binding, { code: 'KeyN', modifiers: ['control'] })
})

// ── 事件匹配 ─────────────────────────────────────────────────────────

test('macos：Cmd+N 命中，Ctrl+N / 带 Shift 的组合不命中', () => {
  const decision = { kind: 'capture', binding: { code: 'KeyN', modifiers: ['meta'] } }
  assert.equal(eventMatchesSearchKey(eventOf({ meta: true }), decision), true)
  assert.equal(eventMatchesSearchKey(eventOf({ ctrl: true }), decision), false)
  assert.equal(eventMatchesSearchKey(eventOf({ meta: true, shift: true }), decision), false)
})

test('windows：Ctrl+N 命中，Meta+N 不命中', () => {
  const decision = { kind: 'capture', binding: { code: 'KeyN', modifiers: ['control'] } }
  assert.equal(eventMatchesSearchKey(eventOf({ ctrl: true }), decision), true)
  assert.equal(eventMatchesSearchKey(eventOf({ meta: true }), decision), false)
})

test('长按重复 / 输入法组词 / 非捕获决策都不命中', () => {
  const decision = { kind: 'capture', binding: { code: 'KeyN', modifiers: ['meta'] } }
  assert.equal(eventMatchesSearchKey(eventOf({ meta: true, repeat: true }), decision), false)
  assert.equal(eventMatchesSearchKey(eventOf({ meta: true, composing: true }), decision), false)
  assert.equal(eventMatchesSearchKey(eventOf({ meta: true }), { kind: 'platform', binding: decision.binding }), false)
})

// ── 监听安装 ─────────────────────────────────────────────────────────

test('捕获命中：preventDefault + stopPropagation，并打开搜索', () => {
  const listeners = []
  const target = {
    addEventListener: (type, listener, capture) => listeners.push({ type, listener, capture }),
    removeEventListener: () => undefined,
  }
  const opened = []
  const dispose = installGlobalSearchKey({
    face: () => faceOf([], 'web'),
    open: () => opened.push('search'),
    target,
  })
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].type, 'keydown')
  assert.equal(listeners[0].capture, true)
  const event = eventOf({ meta: true })
  listeners[0].listener(event)
  assert.equal(opened.length, 1)
  assert.equal(event.calls.preventDefault, 1)
  assert.equal(event.calls.stopPropagation, 1)
  dispose()
})

test('退让时不抢键：不开窗、也不 preventDefault', () => {
  const listeners = []
  const target = {
    addEventListener: (type, listener) => listeners.push({ type, listener }),
    removeEventListener: () => undefined,
  }
  const opened = []
  installGlobalSearchKey({
    face: () => faceOf([entry('session.new', { code: 'KeyN', modifiers: ['meta'] })], 'desktop'),
    open: () => opened.push('search'),
    target,
  })
  const event = eventOf({ meta: true })
  listeners[0].listener(event)
  assert.equal(opened.length, 0)
  assert.equal(event.calls.preventDefault, 0)
})

test('没有 window 时安装是空操作（SSR / 裸 Node）', () => {
  const dispose = installGlobalSearchKey({ face: () => undefined, open: () => undefined })
  dispose()
})

// ── 让位编排 ─────────────────────────────────────────────────────────

test('plan：Web 档位不动平台配置', () => {
  assert.equal(
    planSessionNewYield({ runtime: 'web', platform: 'macos', entries: [entry('session.new', { code: 'KeyN', modifiers: ['meta'] })] }),
    'none',
  )
})

test('plan：打过标记后不再抢（用户显式改回 Mod+N 时尊重）', () => {
  assert.equal(
    planSessionNewYield({
      runtime: 'desktop',
      platform: 'macos',
      entries: [entry('session.new', { code: 'KeyN', modifiers: ['meta'] })],
      markerPresent: true,
    }),
    'skip',
  )
})

test('plan：桌面档位 session.new 占着默认键 → 改到 Mod+Alt+N', () => {
  assert.equal(
    planSessionNewYield({ runtime: 'desktop', platform: 'macos', entries: [entry('session.new', { code: 'KeyN', modifiers: ['meta'] })] }),
    'rebind',
  )
})

test('plan：备份键被占用 / session.new 已被改走 / 已解绑 → 各自退化', () => {
  const occupied = [
    entry('session.new', { code: 'KeyN', modifiers: ['meta'] }),
    entry('someone.else', { code: 'KeyN', modifiers: ['meta', 'alt'] }),
  ]
  assert.equal(planSessionNewYield({ runtime: 'desktop', platform: 'macos', entries: occupied }), 'unbind')
  assert.equal(
    planSessionNewYield({
      runtime: 'desktop',
      platform: 'macos',
      entries: [entry('session.new', { code: 'KeyN', modifiers: ['meta', 'alt'] })],
    }),
    'none',
  )
  assert.equal(planSessionNewYield({ runtime: 'desktop', platform: 'macos', entries: [entry('session.new', null)] }), 'none')
  assert.equal(planSessionNewYield({ runtime: 'desktop', platform: 'macos', entries: [] }), 'none')
})

/** 造一个可注入的「让位」平台面。 */
function takeoverFace(entries, { saved = 'saved', runtime = 'desktop' } = {}) {
  const edits = []
  return {
    ...faceOf(entries, runtime),
    config: { getSnapshot: () => ({ revision: 'rev-1', status: 'ready' }) },
    edit: async (edit, revision) => {
      edits.push({ edit, revision })
      return { status: typeof saved === 'function' ? saved(edit) : saved }
    },
    edits,
  }
}

/** 内存存储桩。 */
function storageOf() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, value)
    },
    map,
  }
}

test('让位：桌面档位把 session.new 改到 Mod+Alt+N，并写标记', async () => {
  const face = takeoverFace([entry('session.new', { code: 'KeyN', modifiers: ['meta'] })])
  const storage = storageOf()
  const outcome = await enforceSessionNewYield(face, { storage })
  assert.equal(outcome, 'rebound')
  assert.equal(face.edits.length, 1)
  const edited = face.edits[0].edit
  assert.equal(edited.type, 'set')
  assert.equal(edited.id, 'session.new')
  assert.equal(edited.binding.code, 'KeyN')
  // 修饰键顺序由 resolveBinding 的平台顺序决定（mac 上为 alt→meta），只比集合。
  assert.deepEqual([...edited.binding.modifiers].sort(), ['alt', 'meta'])
  assert.deepEqual(JSON.parse(storage.getItem('dsh-devtools-files:search-takeover.v1')), {
    version: 1,
    at: JSON.parse(storage.getItem('dsh-devtools-files:search-takeover.v1')).at,
  })
})

test('让位：改键被拒 → 退化解绑；解绑成功也算完成', async () => {
  const face = takeoverFace([entry('session.new', { code: 'KeyN', modifiers: ['meta'] })], {
    saved: (edit) => (edit.binding === null ? 'saved' : 'conflict'),
  })
  const storage = storageOf()
  const outcome = await enforceSessionNewYield(face, { storage })
  assert.equal(outcome, 'unbound')
  const first = face.edits[0].edit.binding
  assert.equal(first.code, 'KeyN')
  assert.deepEqual([...first.modifiers].sort(), ['alt', 'meta'])
  assert.equal(face.edits[1].edit.binding, null)
  assert.notEqual(storage.getItem('dsh-devtools-files:search-takeover.v1'), null)
})

test('让位：两次都被拒 → failed，且不写标记（下次启动重试）', async () => {
  const face = takeoverFace([entry('session.new', { code: 'KeyN', modifiers: ['meta'] })], { saved: 'conflict' })
  const storage = storageOf()
  assert.equal(await enforceSessionNewYield(face, { storage }), 'failed')
  assert.equal(storage.getItem('dsh-devtools-files:search-takeover.v1'), null)
})

test('让位：Web 档位 / 已有标记 → 一次 edit 都不调', async () => {
  const web = takeoverFace([entry('session.new', { code: 'KeyN', modifiers: ['meta'] })], { runtime: 'web' })
  assert.equal(await enforceSessionNewYield(web, { storage: storageOf() }), 'none')
  assert.equal(web.edits.length, 0)

  const storage = storageOf()
  storage.setItem('dsh-devtools-files:search-takeover.v1', '{"version":1}')
  const desktop = takeoverFace([entry('session.new', { code: 'KeyN', modifiers: ['meta'] })])
  assert.equal(await enforceSessionNewYield(desktop, { storage }), 'skipped')
  assert.equal(desktop.edits.length, 0)
})

test('运行外壳：平台自报优先，其次看 <html data-platform>', () => {
  assert.equal(runtimeKindOf({ runtime: 'desktop', platform: 'macos', catalog: { getSnapshot: () => [] } }), 'desktop')
  const html = globalThis.document.documentElement
  html.dataset = { platform: 'desktop' }
  assert.equal(runtimeKindOf(undefined), 'desktop')
  html.dataset = {}
})
