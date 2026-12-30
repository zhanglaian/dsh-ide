// 搜索窗的**核心逻辑** —— store / 注册表 / 双击 Shift / 最近文件 / 打开目标。
//
// 这条竖切里"会不会点坏"的部分全在纯逻辑层：开合状态机、页签集合、手势判定、
// MRU 的排序与持久化。都写成不依赖 React 的模块，这里直接喂输入断言输出。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test 脚本）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

const { dom } = installDom()

const store = await import('../../.scratch/client/client/search/store.js')
const registryModule = await import('../../.scratch/client/client/search/registry.js')
const doubleShift = await import('../../.scratch/client/client/search/double-shift.js')
const open = await import('../../.scratch/client/client/search/open.js')
const files = await import('../../.scratch/client/client/search/contributors/files.js')
const treeReveal = await import('../../.scratch/client/client/search/tree-reveal.js')

// ───────────────────────── ① store：开合 / 页签 / 查询 / 焦点 ─────────────────────────

test('★ 打开默认停在 All，页签是字符串 id（新数据源不用改核心枚举）', () => {
  store.closeSearch()
  store.openSearch()
  const state = store.searchState()
  assert.equal(state.open, true)
  assert.equal(state.tab, 'all')
  assert.equal(state.tab, store.SEARCH_ALL_TAB)
  assert.equal(state.query, '')
  store.closeSearch()
})

test('★ 打开时清空查询；已打开时切页签**保留查询**（IDEA 的 Tab 行为）', () => {
  store.closeSearch()
  store.openSearch()
  store.setSearchQuery('OrderService')
  assert.equal(store.searchState().query, 'OrderService')
  store.setSearchTab('files')
  assert.equal(store.searchState().query, 'OrderService', '切页签把查询清掉了')
  // 直接带页签再"打开"一次：等价于预选页签，查询同样保留。
  store.openSearch('text')
  assert.equal(store.searchState().tab, 'text')
  assert.equal(store.searchState().query, 'OrderService')
  store.closeSearch()
  // 关掉再开：新的一次搜索，查询清空。
  store.openSearch()
  assert.equal(store.searchState().query, '')
  store.closeSearch()
})

test('★ 打开时记住焦点、关闭时还回去（Esc 后光标回到打开前的位置）', () => {
  /** 假编辑器元素：只实现 focus / isConnected。 */
  const editor = {
    isConnected: true,
    focused: 0,
    focusCalls: 0,
    focus() {
      this.focusCalls += 1
    },
  }
  dom.editor = editor
  globalThis.document.activeElement = editor
  store.closeSearch()
  store.openSearch('files')
  assert.equal(store.searchState().open, true)
  store.closeSearch()
  assert.equal(editor.focusCalls, 1, '关闭时没有把焦点还回去')
  // 已被卸载的元素不硬点（否则部分浏览器会抛）。
  editor.isConnected = false
  globalThis.document.activeElement = editor
  store.openSearch()
  assert.doesNotThrow(() => store.closeSearch())
  delete globalThis.document.activeElement
})

test('订阅者收到开关通知；同一状态重复写不通知', () => {
  let calls = 0
  const unsubscribe = store.subscribeSearch(() => {
    calls += 1
  })
  store.closeSearch()
  store.openSearch('files')
  assert.equal(calls, 1)
  store.openSearch('files') // 已打开且页签没变：不通知
  assert.equal(calls, 1)
  store.closeSearch()
  assert.equal(calls, 2)
  unsubscribe()
  store.openSearch()
  store.closeSearch()
  assert.equal(calls, 2, '退订后还在通知')
})

// ───────────────────────── ② 注册表：去重 / 排序 / 稳定快照 ─────────────────────────

/** 造一个最小数据源。 */
function contributor(id, order, extra = {}) {
  return {
    id,
    titleKey: `search.tab.${id}`,
    order,
    inAll: 'always',
    async search() {
      return { hits: [], complete: true }
    },
    ...extra,
  }
}

test('★ 注册表按 order 排序，不看注册顺序；快照只在该变的时候换引用', () => {
  const registry = registryModule.createSearchRegistry()
  const disposeFiles = registry.register(contributor('files', 20))
  const disposeClasses = registry.register(contributor('classes', 10))
  assert.deepEqual(
    registry.contributors().map((entry) => entry.id),
    ['classes', 'files'],
  )
  const snapshot = registry.contributors()
  assert.equal(registry.contributors(), snapshot, '没有变化却换了快照引用（useSyncExternalStore 会死循环）')
  disposeClasses()
  assert.deepEqual(
    registry.contributors().map((entry) => entry.id),
    ['files'],
  )
  assert.notEqual(registry.contributors(), snapshot)
  // 注销幂等：手动再调一次不会把后来的注册也删掉。
  disposeClasses()
  disposeFiles()
  assert.deepEqual(registry.contributors(), [])
})

test('★ 重复 id 直接抛（两个数据源抢一个页签是开发期错误，不能静默覆盖）', () => {
  const registry = registryModule.createSearchRegistry()
  registry.register(contributor('files', 20))
  assert.throws(() => registry.register(contributor('files', 30)), /重复/u)
})

test('注册表变化会通知订阅者，注销后不再通知', () => {
  const registry = registryModule.createSearchRegistry()
  let calls = 0
  const unsubscribe = registry.subscribe(() => {
    calls += 1
  })
  const dispose = registry.register(contributor('files', 20))
  assert.equal(calls, 1)
  dispose()
  assert.equal(calls, 2)
  unsubscribe()
  registry.register(contributor('text', 30))
  assert.equal(calls, 2)
})

test('模块级 searchRegistry 是唯一实例（provide 出去的和覆盖层读的是同一份）', () => {
  assert.equal(registryModule.searchRegistry, registryModule.searchRegistry)
  const before = registryModule.searchRegistry.contributors().length
  const dispose = registryModule.searchRegistry.register(contributor('scratch', 99))
  assert.equal(registryModule.searchRegistry.contributors().length, before + 1)
  dispose()
  assert.equal(registryModule.searchRegistry.contributors().length, before)
})

// ───────────────────────── ③ 双击 Shift 状态机 ─────────────────────────

/** 一次 Shift keydown。 */
const SHIFT = { key: 'Shift' }

test('★ 两次 Shift 间隔 ≤400ms 才触发；超时不触发', () => {
  const first = doubleShift.reduceDoubleShift(doubleShift.INITIAL_DOUBLE_SHIFT, SHIFT, 1000)
  assert.equal(first.trigger, false)
  const second = doubleShift.reduceDoubleShift(first.state, SHIFT, 1400)
  assert.equal(second.trigger, true, '400ms 内的第二次 Shift 没有触发')
  // 触发后状态清空：三次连按只触发一次。
  const third = doubleShift.reduceDoubleShift(second.state, SHIFT, 1450)
  assert.equal(third.trigger, false)
  const late = doubleShift.reduceDoubleShift(first.state, SHIFT, 1401)
  assert.equal(late.trigger, false, '超过 400ms 还触发')
})

test('★ 中间夹任何其它按键 / repeat / 输入法组合都重置', () => {
  const first = doubleShift.reduceDoubleShift(doubleShift.INITIAL_DOUBLE_SHIFT, SHIFT, 0)
  const interrupted = doubleShift.reduceDoubleShift(first.state, { key: 'A' }, 100)
  assert.deepEqual(interrupted.state, { lastShiftAt: undefined })
  assert.equal(interrupted.trigger, false)
  const shiftAgain = doubleShift.reduceDoubleShift(interrupted.state, SHIFT, 150)
  assert.equal(shiftAgain.trigger, false, '中间夹了其它键还算双击')

  const repeat = doubleShift.reduceDoubleShift(first.state, { key: 'Shift', repeat: true }, 100)
  assert.deepEqual(repeat.state, { lastShiftAt: undefined })
  assert.equal(repeat.trigger, false)

  const composing = doubleShift.reduceDoubleShift(first.state, { key: 'Shift', isComposing: true }, 100)
  assert.deepEqual(composing.state, { lastShiftAt: undefined })
  assert.equal(composing.trigger, false)

  // 鼠标按下：外部 reset（install 里的 mousedown 监听走同一条路）。
  assert.deepEqual(doubleShift.resetDoubleShift(first.state), { lastShiftAt: undefined })
  assert.deepEqual(doubleShift.resetDoubleShift(doubleShift.INITIAL_DOUBLE_SHIFT), { lastShiftAt: undefined })
})

test('★ installDoubleShift：真装监听、双击触发、窗口已打开不重复触发、卸载干净', () => {
  /** 假 window：记录监听器，能手动派发。 */
  const listeners = { keydown: new Set(), mousedown: new Set() }
  const originalWindow = globalThis.window
  globalThis.window = {
    addEventListener(type, listener) {
      listeners[type].add(listener)
    },
    removeEventListener(type, listener) {
      listeners[type].delete(listener)
    },
  }
  try {
    let opened = 0
    const dispose = doubleShift.installDoubleShift(() => {
      opened += 1
    })
    const keydown = (event) => {
      for (const listener of listeners.keydown) listener(event)
    }
    keydown({ key: 'Shift', repeat: false, isComposing: false })
    assert.equal(opened, 0)
    keydown({ key: 'Shift', repeat: false, isComposing: false })
    assert.equal(opened, 1, '双击 Shift 没有打开搜索窗')
    // 窗口已打开：再双击不重复触发（否则看起来像闪了一下）。
    store.openSearch()
    keydown({ key: 'Shift', repeat: false, isComposing: false })
    keydown({ key: 'Shift', repeat: false, isComposing: false })
    assert.equal(opened, 1)
    store.closeSearch()
    // 中间夹鼠标按下：本次手势作废。
    keydown({ key: 'Shift', repeat: false, isComposing: false })
    for (const listener of listeners.mousedown) listener({})
    keydown({ key: 'Shift', repeat: false, isComposing: false })
    assert.equal(opened, 1)
    dispose()
    assert.equal(listeners.keydown.size, 0)
    assert.equal(listeners.mousedown.size, 0)
    // 没有 window 的环境（SSR）：no-op + 可调用的 disposer。
    globalThis.window = undefined
    assert.doesNotThrow(() => doubleShift.installDoubleShift(() => {})())
  } finally {
    globalThis.window = originalWindow
  }
})

// ───────────────────────── ⑤ 打开目标（SearchTarget → 打开） ─────────────────────────

test('★ 打开目标：命令本期打不开（false）；无路径的 jdt:// 类目标打开只读类源码页', () => {
  const command = open.openSearchTarget('s1', { type: 'command', commandId: 'x.y' })
  assert.equal(command.ok, false)
  const jdt = open.openSearchTarget('s1', { type: 'class', uri: 'jdt://contents/a.jar/x/Order.class', line: 3 })
  assert.equal(jdt.ok, true, '可识别的 jdt:// 类目标应打开只读类源码页')
  // 形状不对的 jdt 目标仍然不静默。
  const badJdt = open.openSearchTarget('s1', { type: 'class', uri: 'jdt://contents/a.jar/x/Order.java', line: 3 })
  assert.equal(badJdt.ok, false)
  assert.ok((badJdt.note ?? '').length > 0, '打不开的类目标没有给可读原因（点下去会没反应）')
})

// ───────────────────────── ⑥ Files 数据源的结果映射 ─────────────────────────

/** 一条名字索引条目。 */
function entry(name, path, kind = 'file', depth = 1) {
  return { name, path, kind, depth }
}

test('★ 文件名结果：标题是文件名、副标题是父目录、分数归一到 0..100', () => {
  const entries = [
    entry('OrderService.java', 'src/order/OrderService.java'),
    entry('OrderServiceTest.java', 'src/order/OrderServiceTest.java'),
    entry('docs', 'docs', 'directory'),
    entry('readme.md', 'readme.md'),
  ]
  const hits = files.fileSearchHits(entries, 'OrderService', 10)
  assert.equal(hits.length, 2)
  assert.equal(hits[0]?.title, 'OrderService.java')
  assert.equal(hits[0]?.subtitle, 'src/order')
  assert.equal(hits[0]?.target.type, 'file')
  assert.equal(hits[0]?.target.path, 'src/order/OrderService.java')
  for (const hit of hits) {
    assert.ok(hit.score >= 0 && hit.score <= 100, `score 越界：${String(hit.score)}`)
    assert.equal(hit.origin, 'local')
    assert.equal(hit.kind, 'file')
  }
  // 高亮区间落在标题上。
  assert.ok(hits[0]?.ranges.length >= 1)
})

test('★ 目录也作为结果：target 路径以 / 结尾（open.ts 靠它把目录交给文件树）', () => {
  const hits = files.fileSearchHits([entry('src', 'src', 'directory')], 'src', 10)
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.title, 'src')
  assert.equal(hits[0]?.target.type, 'file')
  assert.equal(hits[0]?.target.path, 'src/')
})

test('★ Files 数据源的身份：id=files、order=20、inAll=always（All 里永远有文件结果）', () => {
  const contributor_ = files.createFilesContributor()
  assert.equal(contributor_.id, 'files')
  assert.equal(contributor_.titleKey, 'search.tab.files')
  assert.equal(contributor_.order, 20)
  assert.equal(contributor_.inAll, 'always')
})

test('★ 目录定位通道：请求只留最新一条、订阅能收到、settle 只清自己', () => {
  treeReveal.resetTreeReveals()
  const received = []
  const unsubscribe = treeReveal.subscribeTreeReveal((request) => received.push(request))
  const first = treeReveal.requestTreeReveal('s1', 'docs/sub/')
  const second = treeReveal.requestTreeReveal('s1', 'src')
  assert.equal(first.path, 'docs/sub', '尾部斜杠没有去掉（树里按相对路径定位）')
  assert.equal(received.length, 2)
  assert.equal(treeReveal.pendingTreeReveal('s1')?.id, second.id, '后到的请求没有覆盖先到的')
  treeReveal.settleTreeReveal(first.id)
  assert.equal(treeReveal.pendingTreeReveal('s1')?.id, second.id, '旧请求的 settle 误删了新请求')
  treeReveal.settleTreeReveal(second.id)
  assert.equal(treeReveal.pendingTreeReveal('s1'), undefined)
  unsubscribe()
  treeReveal.resetTreeReveals()
})

// 用例之间互相隔离：别把一个测试的开关状态带进下一个。
test.after(() => {
  store.closeSearch()
  treeReveal.resetTreeReveals()
})
