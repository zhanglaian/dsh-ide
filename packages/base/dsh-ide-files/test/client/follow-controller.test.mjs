// **G1b Follow Agent 控制器**（`follow/follow.ts`）的生命周期 / 去抖 / dirty 保护测。
//
// 不碰真实浏览器与宿主：fake session 事件窗口 + fake sessions retain/release +
// 手动去抖调度器 + fake 打开路由。覆盖：
//   · 默认关闭、localStorage 持久化、可用性跟随 ctx.sessions；
//   · retain(source: 'ideAgentFollow', connection: true) / 切会话 / 关开关 / 卸载 / reset
//     时释放订阅与引用（不泄漏、不幽灵跟随）；
//   · 只在成功结果后动作（tool/call 早于审批也不跟随）；PTC 子调用同样处理；
//   · 只处理 live append（忽略初始窗口的旧 change、replace、prepend、settle-assistant、transient）；
//   · 去抖只跟最后一个有效活动；非本地主机跳过；dirty 通知但不重载。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

installDom()
const {
  createFollowController,
  readPathContext,
  FOLLOW_DEBOUNCE_MS,
  FOLLOW_SOURCE,
  FOLLOW_STORAGE_KEY,
} = await import('../../.scratch/client/client/follow/follow.js')

// ─────────────────────────── 夹具 ───────────────────────────

/** 等所有微任务（`ready.then`、async open）跑完。 */
async function settle() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

/** 内存 storage（默认不落全局 localStorage）。 */
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      data.set(key, String(value))
    },
    removeItem: (key) => {
      data.delete(key)
    },
  }
}

/** 假 `SessionEventSource`：手动 push 事件、可造历史窗口。 */
function createEventSource() {
  const listeners = new Set()
  let snapshot = {
    revision: 0,
    entries: [],
    hasMore: false,
    change: { kind: 'replace', entries: [] },
  }
  const publish = (next) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    listenerCount: () => listeners.size,
    /** 安装一段历史窗口（替换式，不触发 append 语义）。 */
    installHistory: (entries) => {
      snapshot = {
        revision: snapshot.revision + 1,
        entries: [...entries],
        hasMore: true,
        change: { kind: 'replace', entries: [...entries] },
      }
    },
    /** live append 一条 durable 事件。 */
    push: (event) => {
      const entry = { type: 'event', event }
      publish({
        revision: snapshot.revision + 1,
        entries: [...snapshot.entries, entry],
        hasMore: true,
        change: { kind: 'append', entries: [entry] },
      })
    },
    /** 推一个自定义 change（replace / prepend / settle-assistant / transient）。 */
    pushChange: (change, entries = []) => {
      publish({
        revision: snapshot.revision + 1,
        entries: [...snapshot.entries, ...entries],
        hasMore: true,
        change,
      })
    },
  }
}

/** 假 session：projections 读 workingDirectory / workingDirectoryHost。 */
function fakeSession({ cwd = '/ws', host = null, snapshotCwd, methodCwd } = {}) {
  return {
    projections: {
      faceOf: (key) => ({
        getSnapshot: () => {
          if (key === 'workingDirectory') return cwd
          if (key === 'workingDirectoryHost') return host
          return undefined
        },
      }),
    },
    getSnapshot: () => (snapshotCwd === undefined ? {} : { cwd: snapshotCwd }),
    workingDirectory: () => methodCwd,
  }
}

/** 手动去抖调度器。 */
function createScheduler() {
  const jobs = []
  return {
    jobs,
    scheduler: {
      schedule: (run, delayMs) => {
        const job = { run, delayMs, cancelled: false }
        jobs.push(job)
        return () => {
          job.cancelled = true
        }
      },
    },
    pending: () => jobs.filter((job) => !job.cancelled),
    flush: () => {
      const pending = jobs.splice(0)
      for (const job of pending) {
        if (!job.cancelled) job.run()
      }
    },
  }
}

/** 构建控制器 + fake sessions。 */
function setup(options = {}) {
  const sources = new Map()
  /** 测试想在 attach 之前往某个会话的窗口里塞历史时用：预建一个 source。 */
  const pendingSources = new Map()
  const sourceFor = (target) => {
    let source = pendingSources.get(target)
    if (source === undefined) {
      source = createEventSource()
      pendingSources.set(target, source)
    }
    return source
  }
  const retained = []
  const released = []
  const sessions = {
    retain(target, retainOptions) {
      retained.push({ target, options: retainOptions })
      // 同一个会话每 retain 一次都视为一个全新 generation（新事件源）：
      // resetConnection / 开关重开时旧 source 不该再触达控制器。
      const source = pendingSources.get(target) ?? createEventSource()
      pendingSources.delete(target)
      sources.set(target, source)
      const binding = { eventSource: source, session: options.sessionOf?.(target) ?? fakeSession(options) }
      const ref = {
        ready: options.readyOf?.(target, binding) ?? Promise.resolve(binding),
        binding,
        release() {
          released.push({ target, options: retainOptions })
        },
      }
      return ref
    },
  }
  const opened = []
  const notifications = []
  const scheduler = createScheduler()
  const storage = options.storage ?? memoryStorage()
  let outcome = options.outcome ?? {
    ok: true,
    target: 'content',
    relativePath: 'src/a.ts',
    dirty: false,
  }
  const controller = createFollowController({
    open: async (request) => {
      opened.push(request)
      return typeof outcome === 'function' ? outcome(request) : outcome
    },
    notify: (message) => {
      notifications.push(message)
    },
    storage,
    scheduler: scheduler.scheduler,
    debounceMs: options.debounceMs ?? FOLLOW_DEBOUNCE_MS,
    ...(options.mounted === undefined ? {} : { mounted: options.mounted }),
  })
  return {
    controller,
    sessions,
    sources,
    sourceFor,
    retained,
    released,
    opened,
    notifications,
    scheduler,
    storage,
    setOutcome: (next) => {
      outcome = next
    },
  }
}

/** 启用并连上 s1。 */
async function attach(env, sessionId = 's1') {
  env.controller.setSessions(env.sessions)
  env.controller.setActiveSession(sessionId)
  env.controller.setEnabled(true)
  await settle()
}

// ─────────────────────────── 事件构造 ───────────────────────────

const events = {
  call: (callId, name, args) => ({
    type: 'tool/call',
    seq: 1,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      callId,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    },
  }),
  result: (callId, opts = {}) => ({
    type: 'tool/result',
    seq: 2,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId },
        isError: opts.isError === true,
      },
      ...(opts.meta === undefined ? {} : { meta: opts.meta }),
    },
  }),
  ptcStart: (subCallId, name, args) => ({
    type: 'tool/ptc-dispatch-start',
    seq: 3,
    time: 0,
    data: { rootCallId: 'root', parentCallId: 'root', subCallId, name, arguments: args },
  }),
  ptcDispatch: (subCallId, name, args, opts = {}) => ({
    type: 'tool/ptc-dispatch',
    seq: 4,
    time: 0,
    data: {
      rootCallId: 'root',
      parentCallId: 'root',
      subCallId,
      name,
      arguments: args,
      isError: opts.isError === true,
      content: [],
      ...(opts.meta === undefined ? {} : { meta: opts.meta }),
    },
  }),
}

// ─────────────────────────── 开关 / 持久化 / 可用性 ───────────────────────────

test('默认关闭：未启用不 retain；开启后 persist 到浏览器存储；关闭立即释放', async () => {
  const env = setup()
  const states = []
  env.controller.subscribe(() => states.push(env.controller.state()))
  assert.deepEqual(env.controller.state(), { enabled: false, available: false })

  env.controller.setActiveSession('s1')
  env.controller.setSessions(env.sessions)
  assert.deepEqual(env.controller.state(), { enabled: false, available: true })
  assert.deepEqual(env.retained, [], '默认关闭时不该 retain 会话')

  env.controller.setEnabled(true)
  assert.equal(env.storage.data.get(FOLLOW_STORAGE_KEY), '1')
  assert.equal(env.retained.length, 1)
  assert.equal(env.retained[0].target, 's1')
  assert.deepEqual(env.retained[0].options, {
    source: FOLLOW_SOURCE,
    connection: true,
  })
  await settle()
  assert.equal(env.sources.get('s1').listenerCount(), 1, 'ready 之后要挂上 live append 订阅')

  // toggle 等价于 setEnabled(!enabled)，关闭立刻退订 + release。
  env.controller.toggle()
  assert.equal(env.controller.state().enabled, false)
  assert.equal(env.storage.data.get(FOLLOW_STORAGE_KEY), '0')
  assert.equal(env.released.length, 1)
  assert.equal(env.sources.get('s1').listenerCount(), 0)
  assert.ok(states.some((state) => state.enabled === true))
})

test('持久化：storage 里是 1 时创建即开启；没有存储时默认关且不抛错', () => {
  const enabled = setup({ storage: memoryStorage({ [FOLLOW_STORAGE_KEY]: '1' }) })
  assert.equal(enabled.controller.state().enabled, true)
  const disabled = setup({ storage: memoryStorage({ [FOLLOW_STORAGE_KEY]: '0' }) })
  assert.equal(disabled.controller.state().enabled, false)
  // storage=null（明确禁用存储）也不崩。
  const controller = createFollowController({
    open: async () => ({ ok: true, target: 'content', relativePath: 'a.ts', dirty: false }),
    storage: null,
    scheduler: createScheduler().scheduler,
  })
  assert.equal(controller.state().enabled, false)
  controller.setEnabled(true)
  controller.dispose()
})

test('availability 跟随 ctx.sessions；晚到的 sessions 会补绑定', async () => {
  const env = setup()
  env.controller.setActiveSession('s1')
  env.controller.setEnabled(true)
  assert.deepEqual(env.controller.state(), { enabled: true, available: false })
  assert.deepEqual(env.retained, [], 'sessions 未就绪时不 retain')
  env.controller.setSessions(env.sessions)
  assert.deepEqual(env.controller.state(), { enabled: true, available: true })
  assert.equal(env.retained.length, 1, 'sessions 到位后要立刻绑定')
  await settle()
  env.controller.setSessions(undefined)
  assert.equal(env.released.length, 1, 'sessions 服务消失要释放引用')
  assert.deepEqual(env.controller.state(), { enabled: true, available: false })
})

test('mounted 可观察量驱动当前会话：切换即释放旧引用并绑定新会话', async () => {
  let mountedSession = 's1'
  const listeners = new Set()
  const mounted = {
    getSnapshot: () => mountedSession,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const env = setup({ mounted })
  env.controller.setSessions(env.sessions)
  env.controller.setEnabled(true)
  await settle()
  assert.deepEqual(env.retained.map((entry) => entry.target), ['s1'])
  assert.equal(env.sources.get('s1').listenerCount(), 1)

  // 切到 s2：s1 退订 + release；s2 retain。
  mountedSession = 's2'
  for (const listener of [...listeners]) listener()
  await settle()
  assert.deepEqual(env.retained.map((entry) => entry.target), ['s1', 's2'])
  assert.deepEqual(env.released.map((entry) => entry.target), ['s1'])
  assert.equal(env.sources.get('s1').listenerCount(), 0, '切换会话必须退订旧事件源')
  assert.equal(env.sources.get('s2').listenerCount(), 1)

  // 卸载：mounted 订阅也摘掉，后续会话变化不再 retain。
  env.controller.dispose()
  assert.equal(listeners.size, 0)
  assert.equal(env.released.length, 2)
})

test('resetConnection：释放旧引用并重新 retain（换新 generation）', async () => {
  const env = setup()
  await attach(env)
  const oldSource = env.sources.get('s1')
  assert.equal(env.retained.length, 1)
  env.controller.resetConnection()
  await settle()
  assert.equal(env.released.length, 1)
  assert.equal(env.retained.length, 2)
  assert.equal(env.retained[1].target, 's1')
  assert.deepEqual(env.retained[1].options, { source: FOLLOW_SOURCE, connection: true })
  assert.equal(oldSource.listenerCount(), 0, '旧 generation 的订阅必须退掉')
  const newSource = env.sources.get('s1')
  assert.notEqual(newSource, oldSource)
  assert.equal(newSource.listenerCount(), 1)
  // 旧 source 已退订：推事件不触发打开。
  oldSource.push(events.call('old', 'read', { file_path: 'old.ts' }))
  oldSource.push(events.result('old'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0)
})

// ─────────────────────────── 成功结果才动作 ───────────────────────────

test('读：只有成功结果后才打开（tool/call 本身不切文件），meta.path 纠正 + 行号/基准', async () => {
  const env = setup({ cwd: '/ws/sub' })
  await attach(env)
  const source = env.sources.get('s1')

  source.push(events.call('c1', 'read', { file_path: 'a.ts', offset: 5 }))
  assert.equal(env.scheduler.pending().length, 0, 'tool/call 早于审批，不能立刻跟随')
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0)

  source.push(
    events.result('c1', {
      meta: { path: '/ws/src/a.ts', offset: 5, lines: ['huge line'], totalLines: 99999 },
    }),
  )
  assert.equal(env.scheduler.pending().length, 1)
  assert.equal(env.scheduler.pending()[0].delayMs, FOLLOW_DEBOUNCE_MS)
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  const request = env.opened[0]
  assert.equal(request.sessionId, 's1')
  assert.equal(request.path, '/ws/src/a.ts', '优先用结果 meta 的 canonical 路径')
  assert.equal(request.base, '/ws/sub', '相对路径基准取 workingDirectory projection')
  assert.equal(request.line, 5)
  assert.equal(request.mode, 'single')
  assert.equal(typeof request.isActive, 'function')
  assert.equal(request.isActive(), true)
  assert.equal(JSON.stringify(request).includes('huge line'), false, 'meta.lines 不该被保留进请求')
})

test('isError 的 result（审批拒绝 / 执行失败）不打开、不切文件', async () => {
  const env = setup()
  await attach(env)
  const source = env.sources.get('s1')

  source.push(events.call('w1', 'write', { file_path: 'src/a.ts' }))
  source.push(events.result('w1', { isError: true }))
  env.scheduler.flush()
  await settle()
  assert.equal(env.scheduler.pending().length, 0, '失败的结果不该安排跟随')
  assert.equal(env.opened.length, 0)

  source.push(events.call('w2', 'edit', { file_path: 'src/a.ts' }))
  source.push(events.result('w2')) // 成功
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  assert.equal(env.opened[0].path, 'src/a.ts')
})

test('PTC 子调用：start + dispatch 配对；成功才跟随，失败丢弃', async () => {
  const env = setup()
  await attach(env)
  const source = env.sources.get('s1')

  // 成功的 edit 子调用。
  source.push(events.ptcStart('sub-1', 'edit', { file_path: 'src/p.ts' }))
  assert.equal(env.scheduler.pending().length, 0)
  source.push(
    events.ptcDispatch('sub-1', 'edit', { file_path: 'src/p.ts' }, {
      meta: { path: '/ws/src/p.ts', diffs: [{ path: '/ws/src/p.ts', oldText: 'a', newText: 'b' }] },
    }),
  )
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  assert.equal(env.opened[0].path, '/ws/src/p.ts')
  assert.equal(env.opened[0].mode, 'single')

  // 失败的 read 子调用（isError）→ 不跟随。
  source.push(events.ptcStart('sub-2', 'read', { file_path: 'bad.ts' }))
  source.push(events.ptcDispatch('sub-2', 'read', { file_path: 'bad.ts' }, { isError: true }))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)

  // 没看到 start（错过了）但 dispatch 本身带 name/arguments → 也能跟随成功结果。
  source.push(
    events.ptcDispatch('sub-3', 'write', { file_path: 'fresh.ts' }, {
      meta: { path: '/ws/fresh.ts', diffs: [{ path: '/ws/fresh.ts' }] },
    }),
  )
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 2)
  assert.equal(env.opened[1].path, '/ws/fresh.ts')
})

test('未知工具 / shell 调用不跟随；apply_patch 多文件跟最后一个有效目标', async () => {
  const env = setup()
  await attach(env)
  const source = env.sources.get('s1')

  source.push(events.call('b1', 'bash', { command: 'cat src/a.ts' }))
  source.push(events.result('b1'))
  source.push(events.call('g1', 'glob', { path: '**/*.ts' }))
  source.push(events.result('g1'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0, 'shell / 非白名单工具不该跟随')

  const patch = [
    '*** Begin Patch',
    '*** Update File: src/a.ts',
    '@@',
    '*** Add File: src/b.ts',
    '+x',
    '*** End Patch',
  ].join('\n')
  source.push(events.call('p1', 'apply_patch', { input: patch }))
  source.push(
    events.result('p1', {
      meta: {
        diffs: [
          { path: '/ws/src/a.ts', oldText: '', newText: '' },
          { path: '/ws/src/b.ts', oldText: '', newText: 'x' },
        ],
      },
    }),
  )
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  assert.equal(env.opened[0].path, '/ws/src/b.ts', '同一批多文件取最后一个有效活动')
})

test('str_replace_editor：view 跟读、str_replace 跟写（无 meta 时用参数路径）', async () => {
  const env = setup({ cwd: '/ws' })
  await attach(env)
  const source = env.sources.get('s1')
  source.push(events.call('s1', 'str_replace_editor', { command: 'view', path: '/ws/a.ts', view_range: [1, 20] }))
  source.push(events.result('s1'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  assert.equal(env.opened[0].path, '/ws/a.ts')

  source.push(events.call('s2', 'str_replace_editor', { command: 'str_replace', path: '/ws/b.ts' }))
  source.push(events.result('s2'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 2)
  assert.equal(env.opened[1].path, '/ws/b.ts')
})

// ─────────────────────────── 只处理 live append ───────────────────────────

test('不重放历史：初始窗口里的旧 append / replace / prepend / settle-assistant / transient 都忽略', async () => {
  const env = setup()
  const source = env.sourceFor('s1')
  // 绑定前窗口里已有一段"刚 append 过"的调用+结果（挂载时不能把它重新打开）。
  source.installHistory([
    { type: 'event', event: events.call('old', 'read', { file_path: 'old.ts' }) },
    { type: 'event', event: events.result('old') },
  ])
  await attach(env)
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0, '挂上订阅时不能重放已有历史 / 初始 change')

  // 非 append 的变更：replace / prepend / settle-assistant 全部忽略。
  source.pushChange(
    { kind: 'replace', entries: [] },
    [{ type: 'event', event: events.call('r', 'read', { file_path: 'r.ts' }) }],
  )
  source.pushChange({ kind: 'prepend', entries: [] }, [
    { type: 'event', event: events.call('p', 'read', { file_path: 'p.ts' }) },
  ])
  source.pushChange({ kind: 'settle-assistant' })
  // transient（assistant/live-chunk）即使混进 append 也忽略。
  source.pushChange({ kind: 'append', entries: [{ type: 'transient', event: { type: 'assistant/live-chunk', data: {} } }] }, [
    { type: 'transient', event: { type: 'assistant/live-chunk', data: {} } },
  ])
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0)

  // 真的 live append 才跟随。
  source.push(events.call('new', 'read', { file_path: 'new.ts' }))
  source.push(events.result('new'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  assert.equal(env.opened[0].path, 'new.ts')
})

// ─────────────────────────── 去抖 / 会话切换 / 卸载 ───────────────────────────

test('去抖：同一批并行调用只跟最后一个有效活动（前面排队的取消）', async () => {
  const env = setup()
  await attach(env)
  const source = env.sources.get('s1')
  source.push(events.call('a', 'read', { file_path: 'first.ts' }))
  source.push(events.result('a'))
  source.push(events.call('b', 'edit', { file_path: 'second.ts' }))
  source.push(events.result('b'))
  source.push(events.call('c', 'write', { file_path: 'third.ts' }))
  source.push(events.result('c'))
  assert.equal(env.scheduler.pending().length, 1, '只保留最后一个去抖任务')
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  assert.equal(env.opened[0].path, 'third.ts')
})

test('切会话：取消待执行去抖、清空待配对、旧 source 不再触发；新会话独立跟随', async () => {
  const env = setup({ sessionOf: (target) => fakeSession({ cwd: target === 's2' ? '/ws2' : '/ws' }) })
  await attach(env, 's1')
  const source1 = env.sources.get('s1')

  source1.push(events.call('c1', 'write', { file_path: 'src/a.ts' }))
  source1.push(events.result('c1'))
  assert.equal(env.scheduler.pending().length, 1)

  env.controller.setActiveSession('s2')
  await settle()
  assert.equal(env.released.length, 1, '切会话必须释放旧 retain')
  assert.equal(source1.listenerCount(), 0, '切会话必须退订旧事件源')
  assert.equal(env.scheduler.pending().length, 0, '切会话要取消旧会话的待执行跟随')
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0, '旧会话排队的打开不能落到新会话')

  // 旧 source 上推事件（即使还有人持有）也不该触发打开。
  source1.push(events.call('late', 'read', { file_path: 'late.ts' }))
  source1.push(events.result('late'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0)

  // 新会话的 live 事件正常跟随（base 用新会话的 workingDirectory）。
  const source2 = env.sources.get('s2')
  source2.push(events.call('n1', 'read', { file_path: 'x.ts' }))
  source2.push(events.result('n1'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 1)
  assert.equal(env.opened[0].sessionId, 's2')
  assert.equal(env.opened[0].base, '/ws2')
})

test('关闭开关 / 卸载：释放订阅与 retain、取消 pending、之后事件不再动作', async () => {
  const env = setup()
  await attach(env)
  const source = env.sources.get('s1')
  source.push(events.call('c1', 'write', { file_path: 'src/a.ts' }))
  source.push(events.result('c1'))
  assert.equal(env.scheduler.pending().length, 1)

  env.controller.setEnabled(false)
  assert.equal(env.released.length, 1)
  assert.equal(source.listenerCount(), 0)
  assert.equal(env.scheduler.pending().length, 0)
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0)

  // 重新开启 → 新 retain；随后 dispose 卸载 → 释放一次且状态不可用。
  env.controller.setEnabled(true)
  await settle()
  assert.equal(env.retained.length, 2)
  const reopenedSource = env.sources.get('s1')
  assert.equal(reopenedSource.listenerCount(), 1)
  env.controller.dispose()
  assert.equal(env.released.length, 2)
  assert.equal(reopenedSource.listenerCount(), 0)
  assert.deepEqual(env.controller.state(), { enabled: true, available: false })
  source.push(events.call('x', 'read', { file_path: 'x.ts' }))
  source.push(events.result('x'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0)
  // dispose 幂等。
  env.controller.dispose()
  assert.equal(env.released.length, 2)
})

test('异步打开期间切换会话 / 关闭开关 → 完成时 isActive 为 false，不通知也不产生幽灵打开', async () => {
  let releaseOpen
  const env = setup({
    outcome: (request) =>
      new Promise((resolve) => {
        releaseOpen = () => resolve({ ok: true, target: 'content', relativePath: 'a.ts', dirty: true })
        request.isActive() // 触发一次（仍为 true）
      }),
  })
  await attach(env)
  const source = env.sources.get('s1')
  source.push(events.call('c1', 'read', { file_path: 'a.ts' }))
  source.push(events.result('c1'))
  env.scheduler.flush()
  await settle()
  const request = env.opened[0]
  assert.equal(request.isActive(), true)
  assert.equal(typeof releaseOpen, 'function')

  env.controller.setActiveSession('s2')
  await settle()
  assert.equal(request.isActive(), false, '切会话后旧打开的 isActive 必须为 false')
  releaseOpen()
  await settle()
  assert.deepEqual(env.notifications, [], '过期打开的 dirty 通知不能弹给用户')
})

// ─────────────────────────── 路径上下文 / dirty 保护 ───────────────────────────

test('readPathContext：workingDirectory 优先；回车 cwd / workingDirectory()；非本地主机跳过', async () => {
  assert.deepEqual(readPathContext(undefined), { cwd: undefined, local: true })
  assert.deepEqual(
    readPathContext({
      session: fakeSession({ cwd: '/proj/sub', snapshotCwd: '/snapshot', methodCwd: '/method' }),
    }),
    { cwd: '/proj/sub', local: true },
  )
  assert.deepEqual(
    readPathContext({ session: fakeSession({ cwd: '', snapshotCwd: '/snapshot', methodCwd: '/method' }) }),
    { cwd: '/snapshot', local: true },
  )
  assert.deepEqual(
    readPathContext({ session: fakeSession({ cwd: '', snapshotCwd: undefined, methodCwd: '/method' }) }),
    { cwd: '/method', local: true },
  )
  assert.deepEqual(
    readPathContext({ session: fakeSession({ cwd: '/proj', host: { id: 'ssh', cwd: '/remote' } }) }),
    { cwd: '/proj', local: false },
  )
  // 投影缺失 / 抛错时不阻塞本地跟随。
  assert.deepEqual(readPathContext({ session: { projections: { faceOf: () => ({ getSnapshot: () => null }) } } }), {
    cwd: undefined,
    local: true,
  })
})

test('非本地执行主机（workingDirectoryHost 非空）→ 不打开任何文件', async () => {
  const env = setup({ host: { id: 'ssh', cwd: '/remote' } })
  await attach(env)
  const source = env.sources.get('s1')
  source.push(events.call('c1', 'read', { file_path: '/remote/a.ts' }))
  source.push(events.result('c1', { meta: { path: '/remote/a.ts' } }))
  env.scheduler.flush()
  await settle()
  assert.equal(env.opened.length, 0, '远端执行主机的文件不能在本机 IDE 打开')
})

test('dirty 文档：打开路由返回 dirty → 通知用户未重载；干净时不打扰', async () => {
  const env = setup({
    outcome: { ok: true, target: 'content', relativePath: 'src/dirty.ts', dirty: true },
  })
  await attach(env)
  const source = env.sources.get('s1')
  source.push(events.call('c1', 'edit', { file_path: 'src/dirty.ts' }))
  source.push(events.result('c1'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.notifications.length, 1)
  assert.ok(env.notifications[0].includes('src/dirty.ts'))
  assert.ok(env.notifications[0].includes('未自动重新载入'))

  env.setOutcome({ ok: true, target: 'content', relativePath: 'src/clean.ts', dirty: false })
  source.push(events.call('c2', 'edit', { file_path: 'src/clean.ts' }))
  source.push(events.result('c2'))
  env.scheduler.flush()
  await settle()
  assert.equal(env.notifications.length, 1, '干净文档重载不需要提示')
})
