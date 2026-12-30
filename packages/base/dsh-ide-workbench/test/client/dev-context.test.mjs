// **票 03：开发上下文 + 工具动作 + reveal 契约**（expand 半）。
//
// 这一批只加能力、没有消费方，所以测试全部走 bundle 的**测试出口**：把
// `client/client.js` 真的装起来（模拟平台模块加载器），拿 `workbenchService()`
// 这个兄弟插件唯一看得见的面去取证。三个契约：
//
//   1. **会话级开发上下文**：按 sessionId 隔离、快照引用稳定、订阅/退订、
//      setter 更新快照、缺失会话时安全 no-op；
//   2. **工具动作注册表**：注册/注销、同 id 替换语义、列表可订阅、执行时拿到
//      **调用那一刻**的上下文；
//   3. **reveal(runId)**：打开服务窗口 + 选中实例；面板/会话缺席时返回失败结果、
//      **绝不抛**；
//   4. **工作台没装**（bundle 不 apply）时契约整体降级为 no-op —— 贡献方的动态
//      inject 回调不会执行。
//
// 这里不断言源码文本：契约是可观察行为（ADR-0006 的验收口径是"注册表暴露什么、
// reveal 打开/选中什么"），不是某一行实现。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

installDom()

const require_ = createRequire(import.meta.url)
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 平台运行时提供的种子模块（只有这些能被 `require` 到）。 */
const SEED_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

test.before(() => {
  // 和其它 client 测试一样：bundle 比源码旧就说明测的是旧产物。
  const bundle = statSync(fileURLToPath(bundlePath))
  let newest = { path: '', mtimeMs: 0 }
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const info = statSync(full)
      if (info.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: info.mtimeMs }
    }
  }
  walk(join(packageRoot, 'src'))
  assert.ok(bundle.mtimeMs >= newest.mtimeMs, `client/client.js 比源码旧（最新源码 ${newest.path}）—— 先构建`)
})

/**
 * 装载 bundle（每次调用都是**新的模块实例**，模块级注册表互不影响）。
 *
 * @returns bundle 的 exports。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  let loaded
  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry
    },
  }
  const stubRequire = (id) => {
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id}`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (id === '@deepseek-ai/dsh-client-ui-slots') {
      return { resolveSlotLabel: (label) => (typeof label === 'function' ? label() : label) }
    }
    return {}
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

/** 本文件共用的 bundle 实例。 */
const exports_ = loadBundle()

/** 一个合法的假图标（旧渲染函数形态；契约两种形态都收，这里只关心"有个图标"）。 */
const icon = () => null

/**
 * 造一个工具动作。
 *
 * @param overrides - 覆盖字段。
 * @returns 动作定义。
 */
function action(overrides) {
  return {
    id: 'action',
    title: () => '动作',
    icon,
    mode: 'run',
    execute: () => undefined,
    ...overrides,
  }
}

test.beforeEach(() => {
  // 三个注册表都是 bundle 内单例，测试之间必须清干净（否则顺序影响结果）。
  exports_.resetPanes()
  exports_.resetDevContexts()
  exports_.resetToolActions()
})

// ───────────────────── 开发上下文 ─────────────────────

test('★ 上下文按会话隔离：一个会话的选中不会串到另一个会话', () => {
  const workbench = exports_.workbenchService()

  workbench.update('sess-1', { workspacePath: '/work/shop', module: 'shop-web', runConfigId: 'cfg-a' })
  workbench.selectRun('sess-1', 'run-1')
  workbench.setActiveFile('sess-1', 'shop-web/src/main/java/App.java')

  // 另一个会话完全没被影响。
  assert.deepEqual(workbench.snapshot('sess-2'), {}, 'sess-2 不该看到 sess-1 的选中')

  workbench.selectModule('sess-2', 'shop-api')
  assert.deepEqual(workbench.snapshot('sess-2'), { module: 'shop-api' })
  assert.deepEqual(workbench.snapshot('sess-1'), {
    workspacePath: '/work/shop',
    module: 'shop-web',
    runConfigId: 'cfg-a',
    runId: 'run-1',
    activeFile: 'shop-web/src/main/java/App.java',
  })

  // 没变过时快照**引用稳定**（消费方用 useSyncExternalStore，引用抖动会一直重渲染）。
  assert.equal(workbench.snapshot('sess-1'), workbench.snapshot('sess-1'))
  // 从没写过的会话拿到同一个空快照对象。
  assert.equal(workbench.snapshot('sess-never'), exports_.EMPTY_DEV_CONTEXT)
})

test('★ 订阅/退订：只收到自己会话的更新，值没变不通知', () => {
  const workbench = exports_.workbenchService()
  const seen = []
  const otherSeen = []
  const off = workbench.subscribe('sess-1', (snapshot) => {
    seen.push(snapshot)
  })
  const offOther = workbench.subscribe('sess-2', (snapshot) => {
    otherSeen.push(snapshot)
  })

  workbench.selectRun('sess-1', 'run-1')
  assert.equal(seen.length, 1, '订阅者要收到新快照')
  assert.equal(seen[0].runId, 'run-1')
  assert.deepEqual(otherSeen, [], 'sess-2 的订阅者不该被 sess-1 的更新惊动')

  // 同一个值重复写：快照没变，不通知（否则 React 每次点击都重渲染）。
  workbench.selectRun('sess-1', 'run-1')
  assert.equal(seen.length, 1, '值没变不该通知')

  // 退订之后不再收到。
  off()
  workbench.selectRun('sess-1', 'run-2')
  assert.equal(seen.length, 1, '退订后不该再收到')
  // 另一个会话还在订阅着，且确实能收到自己的更新。
  workbench.selectRun('sess-2', 'run-9')
  assert.equal(otherSeen.length, 1)
  assert.equal(otherSeen[0].runId, 'run-9')
  offOther()
})

test('★ setter 语义：单字段选中、批量更新、清字段、clearRun 只清实例不清配置', () => {
  const workbench = exports_.workbenchService()

  workbench.selectWorkspace('sess-1', '/work/shop')
  workbench.selectModule('sess-1', 'shop-web')
  workbench.selectRunConfig('sess-1', 'cfg-a')
  workbench.selectRun('sess-1', 'run-1')
  workbench.setActiveFile('sess-1', 'pom.xml')
  assert.deepEqual(workbench.snapshot('sess-1'), {
    workspacePath: '/work/shop',
    module: 'shop-web',
    runConfigId: 'cfg-a',
    runId: 'run-1',
    activeFile: 'pom.xml',
  })

  // 显式 undefined = 清掉该字段（不是写成 undefined 占位）。
  workbench.selectModule('sess-1', undefined)
  assert.equal('module' in workbench.snapshot('sess-1'), false, '清掉的字段不该留一个 undefined 键')

  // clearRun：实例停了 → 只清 runId，运行配置（下次启动的目标）保留。
  workbench.clearRun('sess-1')
  assert.deepEqual(workbench.snapshot('sess-1'), {
    workspacePath: '/work/shop',
    runConfigId: 'cfg-a',
    activeFile: 'pom.xml',
  })

  // 批量更新：一次写多个字段、一次通知。
  const seen = []
  workbench.subscribe('sess-1', (snapshot) => {
    seen.push(snapshot)
  })
  workbench.update('sess-1', { module: 'shop-api', runId: 'run-2' })
  assert.equal(seen.length, 1, '批量更新只通知一次')
  assert.equal(seen[0].module, 'shop-api')
  assert.equal(seen[0].runId, 'run-2')
})

test('★ 缺失会话：快照为空、setter 是 no-op、订阅返回空退订（异步回调里不炸）', () => {
  const workbench = exports_.workbenchService()

  for (const missing of [undefined, '', '   ']) {
    assert.deepEqual(workbench.snapshot(missing), {}, `会话 ${String(missing)} 应该是空快照`)
    assert.deepEqual(workbench.selectRun(missing, 'run-x'), {}, '缺失会话时 setter 是 no-op')
    assert.deepEqual(workbench.setActiveFile(missing, '/a'), {})
    assert.deepEqual(workbench.update(missing, { runConfigId: 'cfg' }), {})
    const off = workbench.subscribe(missing, () => {
      throw new Error('缺失会话的订阅者不该被注册')
    })
    assert.equal(typeof off, 'function')
    off()
  }
  // 空快照可以安全地当对象用。
  assert.equal(workbench.snapshot(undefined), exports_.EMPTY_DEV_CONTEXT)
})

// ───────────────────── 工具动作 ─────────────────────

test('★ 注册/注销/列表：按模式与 id 稳定排序，订阅可观察，注册表引用稳定', () => {
  const workbench = exports_.workbenchService()
  const changes = []
  const offSub = workbench.subscribeToolActions(() => {
    changes.push(workbench.listToolActions().map((entry) => entry.id))
  })

  const offRun = workbench.registerToolAction(action({ id: 'maven.goal', paneId: 'maven', mode: 'run' }))
  workbench.registerToolAction(action({ id: 'alpha.run', mode: 'run' }))
  workbench.registerToolAction(action({ id: 'services.stop', paneId: 'services', mode: 'stop' }))

  // 排序：先按模式（run < debug < reveal < stop），同模式按 id。
  assert.deepEqual(
    workbench.listToolActions().map((entry) => entry.id),
    ['alpha.run', 'maven.goal', 'services.stop'],
  )
  assert.deepEqual(changes.at(-1), ['alpha.run', 'maven.goal', 'services.stop'])

  // 没变过 → 同一个数组（useSyncExternalStore 要求引用稳定）。
  assert.equal(workbench.listToolActions(), workbench.listToolActions())

  offRun()
  assert.deepEqual(
    workbench.listToolActions().map((entry) => entry.id),
    ['alpha.run', 'services.stop'],
  )
  assert.equal(changes.length, 4, '每次注册/注销都要通知一次')
  offSub()
})

test('★ 同 id 后注册的替换先注册的（旧注销函数不能误删新动作）', () => {
  const workbench = exports_.workbenchService()

  const first = action({ id: 'maven.goal', title: () => '旧标题' })
  const offFirst = workbench.registerToolAction(first)
  const second = action({ id: 'maven.goal', title: () => '新标题' })
  const offSecond = workbench.registerToolAction(second)

  assert.equal(workbench.listToolActions().length, 1, '同 id 只留一条')
  assert.equal(workbench.listToolActions()[0].title(), '新标题', '后注册的覆盖先注册的')

  // 旧注册的注销函数调用后，新动作必须还在（否则热更新一卸载就丢了）。
  offFirst()
  assert.equal(workbench.listToolActions().length, 1, '旧 disposer 不该删掉替换后的动作')
  offSecond()
  assert.equal(workbench.listToolActions().length, 0)
})

test('★ 执行动作时拿到**调用那一刻**的上下文（不是注册/渲染时的快照）', async () => {
  const workbench = exports_.workbenchService()
  const calls = []
  workbench.registerToolAction(
    action({
      id: 'maven.goal',
      mode: 'run',
      execute: (context) => {
        calls.push(context)
      },
    }),
  )
  workbench.update('sess-1', { workspacePath: '/work/shop', runConfigId: 'cfg-a', runId: 'run-1' })

  assert.equal(await workbench.invokeToolAction('maven.goal', 'sess-1'), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'sess-1')
  assert.deepEqual(calls[0].context, { workspacePath: '/work/shop', runConfigId: 'cfg-a', runId: 'run-1' })

  // 切换选中之后再执行：拿到的是新上下文（消费方不需要自己再读一次）。
  workbench.selectRun('sess-1', 'run-2')
  assert.equal(await workbench.invokeToolAction('maven.goal', 'sess-1'), true)
  assert.equal(calls.at(-1).context.runId, 'run-2')

  // 异步 execute 也支持。
  workbench.registerToolAction(
    action({
      id: 'async.goal',
      execute: async (context) => {
        await Promise.resolve()
        calls.push(context)
      },
    }),
  )
  assert.equal(await workbench.invokeToolAction('async.goal', 'sess-1'), true)
  assert.equal(calls.at(-1).sessionId, 'sess-1')
})

test('★ 动作不存在 / 没有会话：返回 false 且**不**用空上下文去调 execute', async () => {
  const workbench = exports_.workbenchService()
  let called = 0
  workbench.registerToolAction(
    action({
      id: 'maven.goal',
      execute: () => {
        called += 1
      },
    }),
  )

  assert.equal(await workbench.invokeToolAction('nope', 'sess-1'), false)
  assert.equal(await workbench.invokeToolAction('maven.goal', undefined), false)
  assert.equal(await workbench.invokeToolAction('maven.goal', ''), false)
  assert.equal(called, 0, '没有会话时不能拿空上下文骗调用方')

  // 真的执行了才返回 true。
  assert.equal(await workbench.invokeToolAction('maven.goal', 'sess-1'), true)
  assert.equal(called, 1)
})

// ───────────────────── reveal ─────────────────────

/**
 * 注册一个假的服务窗口（runs 客户端在真机上的样子：id = 'services'）。
 */
function registerServicesPane() {
  return exports_.registerPane({
    id: exports_.SERVICES_PANE_ID,
    title: () => '服务',
    icon,
    order: 95,
    Component: () => null,
  })
}

test('★ reveal：服务窗口存在时打开它，并在会话上下文里选中实例', () => {
  const workbench = exports_.workbenchService()
  const opened = []
  const offOpen = exports_.subscribeOpenPane((paneId) => {
    opened.push(paneId)
  })
  const offPane = registerServicesPane()

  const result = workbench.reveal('run-7', 'sess-1')
  assert.deepEqual(
    result,
    { ok: true, runId: 'run-7', sessionId: 'sess-1', paneId: exports_.SERVICES_PANE_ID },
    'reveal 成功时返回打开的面板与写入的会话',
  )
  assert.deepEqual(opened, ['services'], '必须通过工作台的 openPane 通道打开服务窗口')
  assert.equal(workbench.snapshot('sess-1').runId, 'run-7', '实例必须写进会话上下文')

  offOpen()
  offPane()
})

test('★ reveal：服务窗口缺席 → 返回失败结果（选中照写），绝不抛', () => {
  const workbench = exports_.workbenchService()
  // 没有注册 'services' 页签（runs 客户端没装/还没加载完）。
  const result = workbench.reveal('run-8', 'sess-2')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'services-pane-unavailable')
  assert.equal(result.runId, 'run-8')
  assert.equal(result.sessionId, 'sess-2')
  // 面板晚到时应该直接显示这个实例：选中状态本身仍然有意义。
  assert.equal(workbench.snapshot('sess-2').runId, 'run-8')
})

test('★ reveal：没有会话 → 失败结果且不写任何上下文', () => {
  const workbench = exports_.workbenchService()
  registerServicesPane()
  // 不传 sessionId、也没有挂载会话（这个测试文件没 apply bundle）。
  const result = workbench.reveal('run-9')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'no-session')
  assert.equal(result.sessionId, undefined)
  // 空串也按"没给"处理。
  assert.equal(workbench.reveal('run-9', '   ').reason, 'no-session')
})

test('★ reveal 契约：页签订阅者抛错也要收成结果对象（启动链路不能被它打断）', () => {
  const workbench = exports_.workbenchService()
  const offPane = registerServicesPane()
  const offOpen = exports_.subscribeOpenPane(() => {
    throw new Error('boom')
  })

  let result
  assert.doesNotThrow(() => {
    result = workbench.reveal('run-10', 'sess-1')
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'error')
  assert.match(result.detail, /boom/)

  offOpen()
  offPane()
})

// ───────────────────── 工作台缺席 ─────────────────────

/**
 * 最小假 cordis 上下文：只实现动态 `inject` 的"依赖齐了才回调"语义。
 *
 * 这是贡献方（04/05、Maven 工具窗）的真接入姿势：**不是**一次性 `get`。
 *
 * @returns `{ ctx, provided }`。
 */
function minimalContext() {
  const provided = new Map()
  const ctx = {
    provide(name, value) {
      provided.set(name, value)
      return () => provided.delete(name)
    },
    get(name) {
      return provided.get(name)
    },
    inject(dependencies, callback) {
      const missing = dependencies.some((name) => ctx.get(name) === undefined)
      if (missing) return Promise.resolve(undefined)
      return Promise.resolve(callback(ctx))
    },
  }
  return { ctx, provided }
}

test('★ 没装工作台（bundle 不 apply）：契约为空、不进 globalThis、贡献方动态 inject 静默跳过', async () => {
  // 新模块实例：模块级注册表一定是空的；bundle **只被加载、没 apply**。
  const fresh = loadBundle()
  const { ctx, provided } = minimalContext()

  // ① 没有 apply 就没有服务 —— 贡献方动态 inject 的回调永远不会执行。
  let contributed = false
  await ctx.inject(['devtoolsWorkbench'], (scope) => {
    contributed = true
    scope.devtoolsWorkbench.registerToolAction(action({ id: 'should-not-register' }))
  })
  assert.equal(contributed, false, '工作台缺席时贡献方回调必须不执行（否则就是硬依赖）')
  assert.equal(ctx.get('devtoolsWorkbench'), undefined)
  assert.equal(provided.size, 0)

  // ② 加载 bundle 本身不产生任何契约状态，也不往 globalThis 挂服务。
  assert.deepEqual(fresh.listToolActions(), [])
  assert.deepEqual(fresh.devContextSnapshot('sess-1'), {})
  assert.deepEqual(fresh.listPanes(), [])
  assert.equal(globalThis.devtoolsWorkbench, undefined)

  // ③ 没有工作台时 reveal / invoke 走不到（服务都拿不到），但直接调模块函数也安全。
  assert.equal(fresh.revealRun('run-1', 'sess-1').reason, 'services-pane-unavailable')
  assert.equal(await fresh.invokeToolAction('nope', 'sess-1'), false)
})

test('★ 跨 bundle 后台任务：workbench.tasks.begin/update/finish 写进任务 store（source=external）', () => {
  exports_.resetTaskStore()
  const workbench = exports_.workbenchService()
  workbench.tasks.begin({
    id: 'gradle:reload:sess-1',
    sessionId: 'sess-1',
    title: 'Reload Gradle Project',
    detail: 'Resolving dependencies…',
  })
  let [task] = exports_.tasksSnapshot()
  assert.equal(task.title, 'Reload Gradle Project')
  assert.equal(task.source, 'external')
  assert.equal(task.state, 'running')

  workbench.tasks.update('gradle:reload:sess-1', { detail: 'Downloading' })
  assert.equal(exports_.tasksSnapshot()[0].detail, 'Downloading')

  workbench.tasks.finish('gradle:reload:sess-1', 'succeeded')
  assert.equal(exports_.tasksSnapshot()[0].state, 'succeeded')
  exports_.resetTaskStore()
})
