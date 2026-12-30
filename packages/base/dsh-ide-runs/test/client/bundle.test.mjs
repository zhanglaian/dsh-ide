// **runs 客户端 bundle** 的贡献面冒烟测试（票 05 / dev-panel spec Seam 3）。
//
// 票 05 的要求是「运行页进开发面板 + 旧运行区从『开发』页签移出（单一实例）」。
// 这两件事的失败方式全是静默的：
//   · 面板槽注册的 id/order/label 写错 → 图标列里没有「运行」或顺序不对；
//   · 旧 DevShell 还渲染运行区 → B2 期间出现两个运行入口（用户最容易点错的那种）；
//   · 旧 devtools-dev 页签类型被顺手退役 → 票 05 越界（退役是票 06 的事）。
//
// 所以这里模拟平台加载器真跑一遍 `apply()`，断言平台收到了什么。
//
// 跑法：`npm test`（脚本先 build + 编译 client 到 `.scratch/client/`）
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require_ = createRequire(import.meta.url)
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 平台在运行时提供的种子模块。 */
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
 * 装载 bundle 的导出。
 *
 * @returns `{ id, exports, required }`。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  const required = []
  let loaded
  globalThis.window = globalThis
  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry
    },
  }
  const stubRequire = (id) => {
    required.push(id)
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id}`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      // 只被 JSX 引用；给任何名字一个组件替身（漏名字会在模块初始化时炸，这本身是检查）。
      return new Proxy(
        {},
        {
          get: () =>
            function Stub() {
              return null
            },
        },
      )
    }
    return {}
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return { id: loaded.id, exports: loaded.factory(stubRequire), required }
}

/**
 * 造一个记录调用的假客户端 ctx。
 *
 * @returns `{ ctx, calls }`。
 */
function fakeContext(options = {}) {
  const calls = {
    mount: [],
    provided: [],
    effects: [],
    slotsInjected: [],
    slotsRegistered: [],
    tabTypes: [],
    tabOpened: [],
    workbenchPanes: [],
    projectConfigGroups: [],
    ideConfigGroups: [],
    shortcutCommands: [],
    shortcutFixed: [],
    shortcutDisposed: [],
    shortcutObserved: 0,
  }
  const t = (key) => `zh:${key}`
  const locale = {
    bind: () => t,
    register: () => () => undefined,
  }
  const slots = {
    inject(name, callback) {
      calls.slotsInjected.push(name)
      return callback()
    },
    register(options, component) {
      calls.slotsRegistered.push({ options, component })
      return () => undefined
    },
  }
  const sidebarRight = {
    openTab: (kind) => calls.tabOpened.push(kind),
    openResource: () => undefined,
  }
  const sidebarRightTabs = {
    register(definition) {
      calls.tabTypes.push(definition)
      return () => undefined
    },
  }
  /**
   * 平台快捷键服务的最小面（票 02）：记录注册内容，默认不抛。
   *
   * `options.shortcuts` 不传 = 没装快捷键服务（动态 inject 不回调）。
   */
  const shortcuts =
    options.shortcuts === undefined
      ? undefined
      : {
          runtime: options.shortcuts.runtime ?? 'web',
          platform: options.shortcuts.platform ?? 'linux',
          register(command) {
            const id = String(command.id)
            if ((options.shortcuts.failFor ?? []).includes(id)) throw new Error(`Conflicting shortcut defaults: ${id}`)
            calls.shortcutCommands.push(command)
            return () => calls.shortcutDisposed.push(id)
          },
          registerFixed(command) {
            calls.shortcutFixed.push(command)
            return () => undefined
          },
          observeFixedInput(listener) {
            calls.shortcutObserved += 1
            calls.shortcutFixedInput = listener
            return () => undefined
          },
        }
  /**
   * 底部工作台的最小面（06 用它证明 Services 页没被顺手删掉；04 加上开发上下文）。
   *
   * 票 04：`WindowShell` / `icons.debug` / `icons.build` 是「运行/调试/构建」三个
   * 窗口的注册前提。`legacyWorkbench: true` 模拟**旧版工作台**（没有这些成员），
   * 用来证明本包会整体拒装、只剩服务窗（零行为变化）。
   */
  const workbench = {
    registerPane(pane) {
      calls.workbenchPanes.push(pane)
      return () => undefined
    },
    openPane: () => undefined,
    icons: {
      run: () => null,
      terminal: () => null,
      ...(options.legacyWorkbench === true ? {} : { debug: () => null, build: () => null }),
    },
    ...(options.legacyWorkbench === true
      ? {}
      : {
          // 和真实工作台一样：容器只渲染 children（pass3 票 01 之后只剩这一层）。
          WindowShell: (props) =>
            require_('react').createElement('div', { 'data-wb-test-window': '' }, props.children),
        }),
    // 票 03 的服务面（票 04 的桥用它；缺任何一个都会让桥整体降级 —— 所以这里给全）。
    snapshot: () => ({}),
    subscribe: () => () => undefined,
    selectRunConfig: () => undefined,
    selectRun: () => undefined,
    clearRun: () => undefined,
    reveal: (runId) => ({ ok: true, runId }),
  }
  // `remote.runs` 只有 apply 期把方法原样转发（不调用），Proxy 给每个名字一个替身即可。
  const runs = new Proxy({}, { get: () => async () => ({ ok: true, value: {} }) })
  /**
   * `ctx.ideConfig` 的假登记面（票 11）：记下「启动管理」组，注销闭包照真语义返回。
   */
  const ideConfig = {
    register(group) {
      calls.ideConfigGroups.push(group)
      return () => undefined
    },
  }
  const scoped = {
    remote: { runs },
    ideConfig,
    slots,
    sidebarRight,
    sidebarRightTabs,
    locale,
    effect(disposer, label) {
      calls.effects.push(label)
      disposer?.()
    },
    get: () => undefined,
    inject(dependencies, callback) {
      // 工作台是可选的：默认没装（动态 inject 永远不回调，和 cordis 语义一致）。
      if (dependencies.includes('devtoolsProjectConfigGroups')) {
        if (options.projectConfigGroups !== true) return undefined
        return callback({
          ...scoped,
          devtoolsProjectConfigGroups: {
            register(group) {
              calls.projectConfigGroups.push(group)
              return () => undefined
            },
          },
        })
      }
      if (dependencies.includes('devtoolsWorkbench')) {
        if (options.workbench !== true) return undefined
        return callback({ ...scoped, devtoolsWorkbench: options.workbench === true ? workbench : undefined })
      }
      if (dependencies.includes('shortcuts')) {
        if (shortcuts === undefined) return undefined
        return callback({ ...scoped, shortcuts })
      }
      // 「IDE 配置」外壳提供的组登记面（票 11）；外壳不在时这段不执行。
      if (dependencies.includes('ideConfig')) return callback(scoped)
      return callback(scoped)
    },
  }
  const ctx = {
    remote: { $mount: async (contribution) => calls.mount.push(contribution) },
    get: () => undefined,
    effect(disposer, label) {
      calls.effects.push(label)
      disposer?.()
    },
    provide(name, value) {
      calls.provided.push({ name, value })
      return () => undefined
    },
    inject(dependencies, callback) {
      calls.injected = dependencies
      return callback(scoped)
    },
  }
  return { ctx, calls }
}

/** 一次性装载 + apply。 */
async function applied(options = {}) {
  const { id, exports, required } = loadBundle()
  const { ctx, calls } = fakeContext(options)
  await exports.apply(ctx)
  return { id, exports, required, calls }
}

test('bundle id = 发布包名（加载器按它找 factory）', async () => {
  const { id } = await applied()
  assert.equal(id, '@zhangzhian/dsh-ide-runs')
})

test('★ 向开发面板注册「运行」页（id=run、order=40）；Maven 页归 lang-java（票 14）', async () => {
  const { calls } = await applied()
  const panes = calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.panel.pane')
  const run = panes.find((entry) => entry.options.id === 'run')
  assert.ok(run, '没有注册「运行」页 —— 开发面板里不会有运行图标')
  assert.equal(run.options.order, 40, '顺序：文件 10 → Git 20 → Maven 30 → 运行 40')
  assert.equal(typeof run.options.label, 'function', 'label 必须是 thunk（切语言重新取词）')
  assert.equal(run.options.label(), 'zh:shell.run')
  assert.equal(typeof run.component, 'function')
  // 票 14：Maven 工具窗搬进 lang-java，core 不再贡献 Maven 页 —— 没装 Java 插件就
  // 没有 Maven 图标（这正是验收项）；runs 这里必须**没有** maven 注册。
  assert.equal(panes.find((entry) => entry.options.id === 'maven'), undefined)
})

test('★ 旧「开发」页签彻底退役：不再注册页签类型 / 正文（右栏只剩开发 + 终端）', async () => {
  const { calls } = await applied()
  assert.deepEqual(calls.tabTypes, [], '本包不应再注册任何右栏页签类型（旧 devtools-dev 已退役）')
  assert.deepEqual(
    calls.slotsRegistered.filter((entry) => entry.options.name === 'sidebar.right.pane.tab'),
    [],
    '旧「开发」页签正文必须删除，否则老会话恢复出重复入口/孤儿页签',
  )
})

test('★ 能力不丢（spec US20）：Maven 由 lang-java 贡献，Services 留在底部工作台', async () => {
  const { calls } = await applied({ workbench: true })
  const panes = calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.panel.pane')
  assert.equal(panes.find((entry) => entry.options.id === 'maven'), undefined, 'Maven 页已搬进 lang-java（票 14）')
  const services = calls.workbenchPanes.find((pane) => pane.id === 'services')
  assert.ok(services, 'Services 页签必须留在底部工作台（旧页签退役不能把它一起带走）')
  assert.equal(services.order, 95)

  /*
   * 票 09：页签字形走**组件形态**（票 08 契约），不再传渲染函数。
   *
   * 判定和工作的 `isIconComponent` 同法：用 `{ size: 23 }`（平台/自绘都不会拿它当
   * 默认边长的探测值）渲染，宿主 svg 的 `width` 必须等于 23。旧渲染函数会把对象
   * 当 size 透传下去，宽度不会等于 23。
   */
  assert.equal(typeof services.icon, 'function', 'Services 页签必须有图标')
  const probe = services.icon({ size: 23 })
  assert.equal(probe?.props?.width, 23, 'Services 页签图标必须是组件形态（{ size } 直接渲染，不是 (size) 渲染函数）')
  assert.equal(probe?.props?.height, 23, '图标要按请求尺寸画出正方形')
})

test('★ 票 04：底部工具窗「运行/调试/构建」走 pane 注册表（91/92/93）+ 服务（95）；测试面板已移除', async () => {
  const { calls } = await applied({ workbench: true })
  const byId = new Map(calls.workbenchPanes.map((pane) => [pane.id, pane]))
  assert.deepEqual(
    [...byId.keys()].sort(),
    ['build', 'debug', 'run', 'services'],
    '四个底部工具窗（运行/调试/构建/服务）必须注册；旧测试面板入口已删除',
  )
  /** 每个窗口的注册 order（页签条固定顺序由工作台定，order 只用于「＋」菜单）。 */
  const expectedOrders = { run: 91, debug: 92, build: 93, services: 95 }
  for (const [id, order] of Object.entries(expectedOrders)) {
    const pane = byId.get(id)
    assert.ok(pane, `缺 ${id} pane`)
    assert.equal(pane.order, order, `${id} 的 order 必须是 ${order}`)
    assert.equal(typeof pane.title, 'function', `${id} 标题必须是 thunk（跟随语言）`)
    assert.equal(pane.title(), `zh:window.${id}`, `${id} 标题必须走 8 语字典`)
    assert.equal(typeof pane.icon, 'function', `${id} 必须有页签字形（由工作台服务面提供）`)
    assert.equal(typeof pane.Component, 'function')
  }
  // pass3 票 01：三个新窗都渲染会话视图（包在共用面板容器里），窗口 id 带到底。
  for (const id of ['run', 'debug', 'build']) {
    const element = byId.get(id).Component({ sessionId: 's1' })
    assert.equal(element?.props?.windowId, id, `${id} 窗必须渲染会话视图容器并带上 windowId`)
  }
})

test('★ 票 04：旧版工作台（没有共用骨架/新字形）时三个新窗整体不注册，只剩服务', async () => {
  const { calls } = await applied({ workbench: true, legacyWorkbench: true })
  assert.deepEqual(
    calls.workbenchPanes.map((pane) => pane.id),
    ['services'],
    '旧工作台没有 WindowShell 时必须整体拒装（不能注册点开就崩的窗口）',
  )
})

test('测试面板彻底移除：IDE 开发面板 / 底部工作台都不再注册 tests 入口；编辑器测试服务仍提供', async () => {
  const { calls } = await applied({ workbench: true })
  assert.equal(
    calls.slotsRegistered.find(
      (entry) => entry.options.name === 'devtools.panel.pane' && entry.options.id === 'tests',
    ),
    undefined,
    'IDE 面板里不能再有测试菜单（devtools.panel.pane id=tests）',
  )
  assert.equal(
    calls.workbenchPanes.find((pane) => pane.id === 'tests'),
    undefined,
    '底部工作台也不能再注册 Tests 窗',
  )
  const testService = calls.provided.find((entry) => entry.name === 'devtoolsTest')
  assert.ok(testService, '编辑器测试 gutter 依赖的 devtoolsTest 服务没有提供')
  for (const method of ['marks', 'refresh', 'run', 'cancel', 'subscribe']) {
    assert.equal(typeof testService.value[method], 'function', `devtoolsTest 缺 ${method}`)
  }
})

test('bundle 只 require 平台种子模块（漏一个就是浏览器里 require is not a function）', async () => {
  const { required } = await applied()
  for (const id of required) assert.ok(SEED_MODULES.includes(id), id)
})

test('★ 项目配置 Java 分组已随 Java 能力搬进 lang-java（票 14；core 不再注册）', async () => {
  const { calls } = await applied({ projectConfigGroups: true })
  assert.deepEqual(calls.projectConfigGroups, [], 'runs 客户端不再注册 Java 项目配置分组')
})


// ───────────────────── pass3 票 01：会话视图 ─────────────────────

test('★ pass3 票 01：bundle 导出会话视图零件与页签模型（SSR / 纯函数断言用）', async () => {
  const { exports } = await applied()
  assert.equal(typeof exports.SessionView, 'function', '会话视图组件必须可被 SSR 直接渲染')
  for (const name of [
    'sessionTabsOf',
    'sessionDotOf',
    'sessionDotPriority',
    'activeSessionKeyOf',
    'windowViewsOf',
    // run-failure-and-diagnostics 票 01：窗口会话（叠加启动尝试）与 attempt 界面零件。
    'windowSessionsOf',
    'sessionTabsOfSessions',
    'sessionIdentityOf',
    'setLaunchAttemptsForTest',
  ]) {
    assert.equal(typeof exports[name], 'function', `bundle 缺导出 ${name}（纯函数 / SSR seam 要能单测）`)
  }
  // spec pass3 §B：运行 / 构建 = 控制台单视图（不画视图页签条）；调试窗 / 服务窗
  // 两个视图（线程与变量 / 控制台，票 02 调试窗、票 03 服务窗复用同一组）。
  assert.deepEqual([...exports.windowViewsOf('run')], ['console'])
  assert.deepEqual([...exports.windowViewsOf('build')], ['console'])
  assert.deepEqual([...exports.windowViewsOf('debug')], ['threads', 'console'], '票 02：调试窗两个视图')
  assert.deepEqual(
    [...exports.windowViewsOf('services')],
    ['threads', 'console'],
    '票 03：服务窗与调试窗同一组视图',
  )
})

test('★★ pass3 票 01：三个窗口**真实 SSR** = 会话视图（空态可读 / 旧头与列表行缺席 / 单视图无视图页签）', async () => {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const { calls } = await applied({ workbench: true })
  for (const id of ['run', 'debug', 'build']) {
    const pane = calls.workbenchPanes.find((entry) => entry.id === id)
    assert.ok(pane, `缺 ${id} pane`)
    const html = renderToStaticMarkup(React.createElement(pane.Component, { sessionId: 's1' }))
    // 接入新骨架：窗口内容就是会话视图，没有会话时给可读空态。
    assert.match(html, new RegExp(`data-runs-session-view="${id}"`), `${id} 窗必须渲染会话视图`)
    assert.match(html, /data-runs-session-empty=""/, `${id} 窗的空态必须可读`)
    // 空态：没有会话时三个窗都不画视图页签条（视图页签条只在有会话 + ≥2 视图时才
    // 渲染；调试窗的两个视图由 test/client/debug-window.test.mjs 的真实 SSR 覆盖）。
    assert.doesNotMatch(html, /data-runs-session-views=""/, `${id} 窗的空态不能画视图页签条`)
    // 删除断言：旧窗口头 / 槽位列表行 / 底部分栏都不在真实窗口里。
    assert.doesNotMatch(html, /data-wb-window-head|data-wb-window-dot|data-wb-window-status/)
    assert.doesNotMatch(html, /data-wb-console-slot|dsh-wb-window-console/)
    assert.doesNotMatch(html, /data-runs-window-(rows|slot)/, '窗口内的槽位列表行必须删除（spec §C）')
  }
})

// ───────────────────── pass3 票 02：调试窗 IDEA 化 ─────────────────────

/**
 * 造一条能进调试窗的 run（mode=debug → 调试窗；configId 只用于槽位键）。
 * @param overrides - 覆盖字段。
 * @returns run 记录。
 */
function debugRun(overrides = {}) {
  return {
    id: 'run_demo',
    label: 'Demo2',
    kind: 'custom',
    mode: 'debug',
    module: '',
    argv: [],
    cwd: '/w',
    status: 'running',
    ports: [],
    startedAt: 2,
    logBytes: 0,
    logLossy: false,
    configId: 'cfg_demo',
    ...overrides,
  }
}

/**
 * 渲染一个真实窗口的 SSR（先注入一帧 run 列表，否则窗口只有空态）。
 * @param exports - bundle 的导出面（用它的 `setLiveRunsForTest` 注入）。
 * @param calls - fakeContext 的调用记录。
 * @param id - 窗口 id。
 * @param sessionId - 会话 id。
 * @param runs - 注入的 run 列表。
 * @returns HTML。
 */
function renderPaneWithRuns(exports, calls, id, sessionId, runs) {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const pane = calls.workbenchPanes.find((entry) => entry.id === id)
  assert.ok(pane, `缺 ${id} pane`)
  // 由 bundle 自己的 `live-store` 注入（和窗口组件同一份模块实例）。
  exports.setLiveRunsForTest(sessionId, runs)
  return renderToStaticMarkup(React.createElement(pane.Component, { sessionId }))
}

test('★★ pass3 票 02：调试窗 = 会话页签 + 工具栏 + 两个视图页签（默认线程与变量）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithRuns(exports, calls, 'debug', 's_debug', [debugRun()])

  // 会话页签 + 两个视图页签；文字复用服务窗同一套词。
  assert.match(html, /data-runs-session-view="debug"/)
  assert.match(html, /data-runs-session-tab="config:cfg_demo"/)
  assert.deepEqual(
    [...html.matchAll(/data-runs-session-view-tab="([^"]+)"/g)].map((match) => match[1]),
    ['threads', 'console'],
    'spec §B：调试窗两个视图，线程与变量在前',
  )
  assert.match(html, /aria-selected="true"[^>]*data-runs-session-view-tab="threads"/, '默认选中线程与变量')
  assert.match(html, /aria-selected="false"[^>]*data-runs-session-view-tab="console"/)
  assert.match(html, /线程与变量/u)
  assert.match(html, /控制台/u)
  // 内容区 tabpanel 标到活动视图页签；默认视图的正文在 DOM，控制台正文初始不在。
  assert.match(html, /id="dsh-runs-session-debug-view-panel"/)
  assert.match(html, /aria-labelledby="dsh-runs-session-debug-view-tab-threads"/)
  assert.match(html, /data-runs-debug-view/)
  assert.match(html, /data-runs-debug-frames/)
  assert.doesNotMatch(html, /data-console-slot/, '默认在「线程与变量」时控制台正文不该渲染')

  // 顺序：会话页签 → 工具栏 → 视图页签 → 内容（354）。
  const order = [
    html.indexOf('data-runs-session-tabs='),
    html.indexOf('data-runs-session-toolbar='),
    html.indexOf('data-runs-session-views='),
    html.indexOf('data-runs-session-body='),
  ]
  assert.ok(order.every((index) => index >= 0), '四段结构都要在')
  assert.deepEqual([...order].sort((left, right) => left - right), order, '页签 → 工具栏 → 视图页签 → 内容')

  // 密度（spec §E）：头部恰好 3 行（页签 / 工具栏 / 视图页签，各 22px），调试内容区
  // 不能再出现第 4 条标题行（线程 / 求值都收进各自面板，不是窗口级横条）。
  assert.equal(
    html.match(/class="dsh-runs-session-(?:tabs|toolbar|views)"/gu)?.length ?? 0,
    3,
    '调试窗头部只能是会话页签 + 工具栏 + 视图页签三行',
  )
  assert.doesNotMatch(html, /data-runs-debug-header|data-runs-debug-section-title/u, '内容区不许有第 4 行标题')

  // 删除断言（spec §C.3）：全宽求值横条 / 「变量」按钮的探针缺席；求值输入只在变量
  // 面板内部。增强后变量面板里有两个输入：一次求值框 + 持久化 Watch 添加框
  // （Watch 是新增功能，不是恢复旧的作用域 / 全宽求值条）。
  for (const probe of ['data-runs-debug-eval-bar', 'data-runs-debug-eval-button', 'data-services-evaluate-scope']) {
    assert.doesNotMatch(html, new RegExp(probe, 'u'), `${probe} 必须真的删除（不是藏起来）`)
  }
  assert.match(html, /data-runs-debug-variables/)
  const variablesAt = html.indexOf('data-runs-debug-variables')
  const evaluateAt = html.indexOf('data-services-evaluate')
  assert.ok(variablesAt >= 0 && evaluateAt > variablesAt, '求值输入必须渲染在变量面板内部（票面 Note）')
  assert.equal(html.match(/<input/gu)?.length, 2, '调试视图：一次求值框 + Watch 添加框')
  assert.equal(html.match(/data-services-evaluate/gu)?.length, 1)
  assert.equal(html.match(/data-watch-input/gu)?.length, 1)
})

test('★★ pass3 票 02：调试工具条 = IDEA 八颗动作，禁用态带原因（title / aria-label）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithRuns(exports, calls, 'debug', 's_debug', [debugRun()])

  assert.match(html, /data-runs-debug-toolbar=""/, '调试窗用 IDEA 的调试工具条变体')
  assert.deepEqual(
    [...html.matchAll(/data-services-act="([^"]+)"/g)].map((match) => match[1]),
    ['rerun', 'stop', 'resume', 'pause', 'over', 'into', 'out', 'mute'],
    '调试工具有八颗：有活实例时只画重启（不画启动）+ 停止 + 调试控制 + 静音断点',
  )

  /**
   * 抠出一颗工具条按钮的 HTML。
   * @param act - 动作 id。
   * @returns 按钮 HTML。
   */
  const buttonOf = (act) => {
    const match = new RegExp(`<button[^>]*data-services-act="${act}"[^>]*>`, 'u').exec(html)
    assert.ok(match !== null, `工具条上没有 data-services-act="${act}" 这颗按钮`)
    return match[0]
  }
  // 阶段是 detached：继续 / 步进 / 暂停 / 静音断点 / 重跑都该灰掉，并且灰的理由写在
  // title + aria-label 上（ToolButton 一处生效）。
  const resume = buttonOf('resume')
  assert.match(resume, /disabled=""/)
  assert.match(resume, /aria-label="[^"]*程序未暂停/)
  assert.match(resume, /title="[^"]*程序未暂停/)
  assert.match(buttonOf('pause'), /aria-label="[^"]*调试器还没连上/)
  for (const id of ['over', 'into', 'out']) {
    assert.match(buttonOf(id), /aria-label="[^"]*程序未暂停/, `${id} 的禁用原因要可读`)
  }
  assert.match(buttonOf('mute'), /aria-label="[^"]*还没有断点/)
  // 有活着的实例 → 停止可点（可用性来自 servicesActionsOf，不是另造一套）。
  assert.doesNotMatch(buttonOf('stop'), /disabled=""/)
  // 继续（放行）是独立图标：不是启动的播放三角，标签也点名"继续执行（放行）"。
  const resumeButton = toolbarButtonHtml(html, 'resume')
  assert.match(resumeButton, /data-runs-glyph="resume"/, '继续（放行）必须用独立的 IconResume（圆环播放）')
  assert.match(resumeButton, /aria-label="继续执行（放行）/, '继续按钮的名称必须能区分启动')
  assert.doesNotMatch(html, /data-services-act="run"/u, '调试窗不放启动按钮')
  assert.doesNotMatch(html, /data-services-act="start"/u, '有活实例时调试窗只画重启，不画启动')
})

test('★★ 调试窗：无活实例时出现「启动调试」，有活实例时互斥切换为「重启」', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const config = runWindowConfig('cfg_debug_toggle', 'DebugToggle')
  const stopped = renderPaneWithAttempts(
    exports,
    calls,
    'debug',
    's_debug_toggle_stopped',
    [debugRun({ id: 'run_debug_stopped', configId: 'cfg_debug_toggle', label: 'DebugToggle', status: 'stopped' })],
    [config],
    [],
  )
  assert.match(stopped, /data-runs-session-tab="config:cfg_debug_toggle"/, '停止的调试实例仍保留会话页签')
  const startButton = toolbarButtonHtml(stopped, 'start')
  assert.match(startButton, /aria-label="启动调试（以调试模式启动并附加）"/, '启动按钮的名称说明走调试模式')
  assert.match(startButton, /<ellipse[^>]*cx="8"[^>]*cy="9"[^>]*rx="3"/, '启动按钮用调试（bug）图标，不是普通运行的播放三角')
  assert.doesNotMatch(startButton, /disabled=""/, '停止的调试实例 + 可调试配置 → 启动可点')
  assert.doesNotMatch(stopped, /data-services-act="rerun"/, '无活实例时不能同时出现重启')
  assert.match(stopped, /data-services-act="resume"/, '调试控制（继续）仍在调试窗')

  const live = renderPaneWithAttempts(
    exports,
    calls,
    'debug',
    's_debug_toggle_live',
    [debugRun({ id: 'run_debug_live', configId: 'cfg_debug_toggle', label: 'DebugToggle', status: 'running' })],
    [config],
    [],
  )
  assert.match(live, /data-services-act="rerun"/, '有活实例：重启出现')
  assert.doesNotMatch(live, /data-services-act="start"/, '有活实例：启动消失')
  const devButton = toolbarButtonHtml(live, 'dev')
  assert.match(devButton, /aria-pressed="false"/, '热更新未挂载时为关态')
  assert.match(devButton, /热更新：关（点击为这条实例开启）/, '调试窗实例启动后就有热更新按钮')
})

test('★★ pass3 票 02：运行窗 / 构建窗仍是单视图控制台，没有视图页签条', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const runHtml = renderPaneWithRuns(exports, calls, 'run', 's_run', [
    debugRun({ id: 'run_app', configId: 'cfg_run', mode: 'run', startedAt: 3 }),
  ])
  const buildHtml = renderPaneWithRuns(exports, calls, 'build', 's_build', [
    debugRun({ id: 'run_mvn', configId: undefined, mode: 'run', origin: { source: 'maven' }, startedAt: 3 }),
  ])
  for (const [id, html] of [
    ['run', runHtml],
    ['build', buildHtml],
  ]) {
    assert.match(html, new RegExp(`data-runs-session-view="${id}"`), `${id} 窗要渲染会话视图`)
    assert.match(html, /data-runs-session-tab=/, `${id} 窗要有会话页签`)
    assert.doesNotMatch(html, /data-runs-session-views=""/, `${id} 窗是单视图，不能画视图页签条`)
    assert.doesNotMatch(html, /data-runs-session-view-tab=/, `${id} 窗不能有视图页签`)
    assert.match(html, /data-console-slot=/, `${id} 窗内容是控制台`)
    assert.doesNotMatch(html, /data-runs-debug-toolbar=""/, `${id} 窗不用调试窗工具条变体`)
    // 运行 / 构建窗只有生命周期动作：有活实例时只出现「重启」，不出现「启动」。
    assert.match(html, /data-services-act="rerun"/, `${id} 窗有活实例时保留重启按钮`)
    assert.doesNotMatch(html, /data-services-act="run"/, `${id} 窗有活实例时不能再出现启动`)
    // 调试控制只属于调试窗 / 服务窗：运行 / 构建窗不能出现继续 / 暂停 / 步进。
    for (const act of ['resume', 'pause', 'over', 'into', 'out', 'mute']) {
      assert.doesNotMatch(html, new RegExp(`data-services-act="${act}"`, 'u'), `${id} 窗不该出现调试按钮 ${act}`)
    }
  }
})

// ───────────────────── pass3 票 03：服务窗复用会话视图 ─────────────────────

/**
 * 造一条**服务成员**运行配置（服务窗只收 `serviceMember: true` 的配置实例）。
 *
 * @param id - 配置 id。
 * @param name - 配置名（= 会话页签 / 服务树行标题）。
 * @param capability - 宿主给的配置能力；`null` = 契约缺字段（旧宿主）。
 * @returns 完整的运行配置（SSR 只读其中几个字段，但按契约给全）。
 */
function serviceConfig(id, name, capability = { run: { ok: true }, debug: { ok: true }, dev: { ok: true } }) {
  return {
    id,
    name,
    kind: 'java',
    origin: 'dialog',
    cwd: '',
    run: { via: 'java', argv: [], display: name },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    serviceMember: true,
    ...(capability === null ? {} : { capability }),
  }
}

/**
 * 渲染服务窗的真实 SSR（先注入配置与 run 列表，否则只有空态）。
 *
 * @param exports - bundle 的导出面（`setLiveRunsForTest` / `setLaunchConfigsForTest`）。
 * @param calls - fakeContext 的调用记录。
 * @param sessionId - 会话 id。
 * @param runs - 注入的 run 列表。
 * @param configs - 注入的运行配置（决定谁是服务成员）。
 * @returns HTML。
 */
function renderServicesPane(exports, calls, sessionId, runs, configs) {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const pane = calls.workbenchPanes.find((entry) => entry.id === 'services')
  assert.ok(pane, '缺 services pane')
  exports.setLiveRunsForTest(sessionId, runs)
  exports.setLaunchConfigsForTest(sessionId, configs)
  return renderToStaticMarkup(React.createElement(pane.Component, { sessionId }))
}

/**
 * 拨左树里唯一高亮的那一行，返回它的槽位键。
 * @param html - 服务窗 HTML。
 * @returns 槽位键。
 */
function activeTreeSlotOf(html) {
  const activeAt = html.indexOf('data-services-row-active="true"')
  assert.ok(activeAt >= 0, '左服务树没有高亮行（树选中丢了）')
  assert.equal(html.match(/data-services-row-active="true"/g)?.length, 1, '左树同一时刻只能有一行高亮')
  const before = html.slice(0, activeAt)
  const slots = [...before.matchAll(/data-services-slot="([^"]+)"/g)]
  assert.ok(slots.length > 0, '高亮行不在任何服务树上')
  return slots.at(-1)[1]
}

/**
 * 拨右侧活动会话页签，返回它的槽位键。
 *
 * 会话页签的 `data-runs-session-tab` 在外层 `role=presentation` 的 div 上、
 * `aria-selected` 在内层 button 上，所以按「每个页签到下一个页签 / 面板前」的
 * 片段找 `aria-selected="true"`（与 `session-view.test.mjs` 的取证法一致）。
 *
 * @param html - 服务窗 HTML。
 * @returns 槽位键。
 */
function selectedSessionTabOf(html) {
  // 面板的下一段（工具栏 / 视图页签）都带 `data-runs-session-*` 探针，用它当边界；
  // 会话页签条本身在面板之前，所以最后一个页签的片段到工具栏为止。
  const panelAt = html.indexOf('data-runs-session-toolbar=')
  assert.ok(panelAt >= 0, '右侧会话视图没有面板（没有工具栏行）')
  const starts = [...html.matchAll(/data-runs-session-tab="([^"]+)"/g)]
  assert.ok(starts.length > 0, '右侧没有会话页签')
  const selected = starts.find((match, index) => {
    const end = index + 1 < starts.length ? starts[index + 1].index : panelAt
    return /aria-selected="true"/.test(html.slice(match.index, end))
  })
  assert.ok(selected !== undefined, '右侧没有选中的会话页签')
  return selected[1]
}

/** 两个服务成员 + 一条历史实例（重跑复用同一槽位）。 */
const SERVICES_RUNS = [
  debugRun({ id: 'run_xxx', configId: 'cfg_xxx', mode: 'run', label: 'XxxMain', startedAt: 2 }),
  debugRun({ id: 'run_demo_old', configId: 'cfg_demo', mode: 'run', label: 'Demo2', status: 'stopped', startedAt: 1 }),
  debugRun({ id: 'run_demo', configId: 'cfg_demo', mode: 'run', label: 'Demo2', startedAt: 3 }),
]
/** 两条服务配置（成员身份跟配置走）。 */
const SERVICES_CONFIGS = [serviceConfig('cfg_demo', 'Demo2'), serviceConfig('cfg_xxx', 'XxxMain')]

test('★★ pass3 票 03：服务窗 = 左服务树 + 右侧同一个会话视图（会话页签 + 工具栏 + 两个视图页签）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderServicesPane(exports, calls, 's_svc', SERVICES_RUNS, SERVICES_CONFIGS)

  // ① 左：服务树保留（槽位一行；同一配置只出现一次）。
  assert.match(html, /data-services-tree/)
  assert.deepEqual(
    [...html.matchAll(/data-services-slot="([^"]+)"/g)].map((match) => match[1]),
    ['config:cfg_demo', 'config:cfg_xxx'],
    '服务树仍按槽位一行（重跑同配置不新增行）',
  )

  // ② 右：同一个会话视图（`data-runs-session-view="services"` + 同一个 class）。
  assert.match(html, /data-runs-session-view="services"/)
  assert.match(html, /class="dsh-runs-session-view"/)
  assert.match(html, /data-runs-session-tabs=""/)
  assert.match(html, /data-runs-session-toolbar=""/)
  // 两个 labeled tablist（会话页签 + 视图页签）与四个 tab（2 会话 + 2 视图）。
  assert.equal(html.match(/role="tablist"/g)?.length, 2, '服务窗要有两个 role=tablist（会话页签 / 视图页签）')
  assert.equal(html.match(/role="tab"/g)?.length, 4, '两个会话页签 + 两个视图页签')
  assert.deepEqual(
    [...html.matchAll(/data-runs-session-tab="([^"]+)"/g)].map((match) => match[1]),
    ['config:cfg_demo', 'config:cfg_xxx'],
    '会话页签 = 服务成员槽位（一个配置一个页签，新→旧）',
  )
  /*
   * ★ pass3 评审（US5/US12：四个窗口的会话页签行为一致）：服务窗此前没有关闭
   *   按钮。现在每个会话页签都有关闭 ×，语义与运行 / 调试 / 构建窗同一份
   *   （只移除视图，不停进程、不动成员身份）。
   */
  assert.equal(
    html.match(/class="dsh-runs-session-tab-close"/g)?.length ?? 0,
    2,
    '服务窗每个会话页签都要有 ×（不能只有其它三个窗口有）',
  )
  assert.match(html, /aria-label="zh:session\.close: Demo2"/, '关闭按钮复用既有 8 语键 session.close，并带会话名')
  assert.deepEqual(
    [...html.matchAll(/data-runs-session-view-tab="([^"]+)"/g)].map((match) => match[1]),
    ['threads', 'console'],
    'spec §B：服务窗两个视图，线程与变量在前',
  )
  assert.match(
    html,
    /aria-selected="true"[^>]*data-runs-session-view-tab="threads"/,
    '默认视图与调试窗一样是「线程与变量」',
  )
  assert.match(html, /data-runs-debug-view/, '默认视图的正文是共享的 DebugView')
  assert.doesNotMatch(html, /data-console-slot/, '同一时刻只渲染当前视图的正文')
  assert.match(html, /aria-labelledby="dsh-runs-session-services-view-tab-threads"/)

  // ③ 工具栏：同一个 `SlotToolbar`（服务窗变体：生命周期动作 + 调试控制 + 断点两颗）。
  assert.match(html, /data-runs-slot-toolbar/)
  assert.doesNotMatch(html, /data-runs-debug-toolbar=""/, '服务窗不用调试窗的八颗动作变体')
  for (const act of ['rerun', 'debug', 'stop', 'resume', 'pause', 'over', 'into', 'out']) {
    assert.match(html, new RegExp(`data-services-act="${act}"`), `服务窗工具条缺 ${act}`)
  }
  assert.doesNotMatch(html, /data-services-act="run"/, '有活实例时服务窗也只画重启，不画启动')
  assert.match(html, /data-runs-glyph="resume"/, '服务窗的继续（放行）同样用独立图标')

  // ④ 顺序：左树在左、会话视图在右（DOM 顺序，不靠 CSS 摆）。
  assert.ok(html.indexOf('data-services-tree') < html.indexOf('data-runs-session-tabs='))

  // ⑤ 删除断言（票 03 删掉的旧右侧布局：自己的页签条 / 详情行 / 工具栏壳）。
  for (const probe of [
    'data-services-tab=',
    'data-services-tab-error',
    'data-services-detail',
    'data-services-toolbar',
  ]) {
    assert.doesNotMatch(html, new RegExp(probe, 'u'), `${probe} 必须真的删除（服务窗旧布局不许留成隐藏元素）`)
  }
  // 旧窗口头 / 槽位列表行也不在服务窗里。
  assert.doesNotMatch(html, /data-runs-window-(rows|slot)/)
})

test('★★ 票 02：会话工具栏的调试可用性读 config.capability.debug（缺字段 → 禁用 + 升级原因）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  /**
   * 抠出工具条上一颗动作按钮的 HTML。
   * @param html - 会话视图 SSR。
   * @param act - `data-services-act` 的动作名。
   * @returns 按钮 HTML。
   */
  const buttonOf = (html, act) => {
    const match = new RegExp(`<button[^>]*data-services-act="${act}"[^>]*>`, 'u').exec(html)
    assert.ok(match !== null, `工具条上没有 ${act} 按钮`)
    return match[0]
  }

  // ① 能力说可调试（哪怕落盘 via 是旧默认值 maven）→ 调试按钮可点。
  const migrated = serviceConfig('cfg_migrated', 'Migrated', {
    run: { ok: true },
    debug: { ok: true },
    dev: { ok: true },
  })
  migrated.run = { via: 'maven', argv: ['mvn'], display: 'mvn spring-boot:run' }
  let html = renderServicesPane(exports, calls, 's_cap_ok', [debugRun({ id: 'run_ok', configId: 'cfg_migrated' })], [migrated])
  assert.doesNotMatch(buttonOf(html, 'debug'), /disabled=""/u, '能力为真时调试按钮必须可点（真机事故回归）')

  // ② 能力说不可调试 → 禁用，title / aria-label 给同一句原因。
  const noDebug = serviceConfig('cfg_nodebug', 'NoDebug', {
    run: { ok: true },
    debug: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.debugUnsupported' },
    dev: { ok: true },
  })
  html = renderServicesPane(exports, calls, 's_cap_nodebug', [debugRun({ id: 'run_nd', configId: 'cfg_nodebug' })], [noDebug])
  const disabled = buttonOf(html, 'debug')
  assert.match(disabled, /disabled=""/u)
  assert.match(disabled, /title="zh:rc\.debugUnsupported"/u)
  assert.match(disabled, /aria-label="zh:rc\.debugUnsupported"/u)

  // ③ 旧宿主没有 capability 字段（升级中的混合版本）→ 禁用 + 「运行组件需要升级」。
  const oldHost = serviceConfig('cfg_old', 'OldHost', null)
  html = renderServicesPane(exports, calls, 's_cap_old', [debugRun({ id: 'run_old', configId: 'cfg_old' })], [oldHost])
  const upgrade = buttonOf(html, 'debug')
  assert.match(upgrade, /disabled=""/u)
  assert.match(upgrade, /title="zh:rc\.capabilityUnavailable"/u, '缺字段必须提示升级运行组件，不许回退推导')
})

test('★★ pass3 票 03：服务窗右侧与调试窗是同一份实现（同一 class 前缀 / 同一批共享零件探针）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const debugHtml = renderPaneWithRuns(exports, calls, 'debug', 's_dbg', [debugRun()])
  const servicesHtml = renderServicesPane(exports, calls, 's_svc2', SERVICES_RUNS, SERVICES_CONFIGS)

  // 同一 class 前缀：两个窗口的会话视图都是 `dsh-runs-session-view`（不是两套长的像的）。
  for (const [name, html] of [
    ['debug', debugHtml],
    ['services', servicesHtml],
  ]) {
    assert.match(html, /class="dsh-runs-session-view"/, `${name} 窗没有共用会话视图的 class`)
    // ★ pass3 评审：关闭按钮也是同一份实现 —— 两边每个会话页签都有一颗 ×。
    assert.equal(
      html.match(/class="dsh-runs-session-tab-close"/g)?.length ?? 0,
      html.match(/data-runs-session-tab="/g)?.length ?? 0,
      `${name} 窗的每个会话页签都要有 ×（US5/US12：四个窗口行为一致）`,
    )
    // 线程与变量 / 控制台 / 求值输入都是共享零件（同一批探针）。
    for (const probe of [
      'data-runs-debug-view',
      'data-runs-debug-frames',
      'data-runs-debug-variables',
      'data-services-evaluate',
    ]) {
      assert.match(html, new RegExp(probe, 'u'), `${name} 窗缺共享零件探针 ${probe}`)
    }
  }
  // 视图页签 id 与顺序完全一致 = 同一份 `windowViewsOf` / `sessionViewsOf`。
  const viewTabsOf = (html) => [...html.matchAll(/data-runs-session-view-tab="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(viewTabsOf(servicesHtml), viewTabsOf(debugHtml))
})

test('★★ pass3 票 03：树选中 ↔ 会话页签选中共用一个真相（模拟点选后两处一致；记忆失效一起回落）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const pane = calls.workbenchPanes.find((entry) => entry.id === 'services')
  assert.ok(pane, '缺 services pane')
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  exports.setLiveRunsForTest('s_sel', SERVICES_RUNS)
  exports.setLaunchConfigsForTest('s_sel', SERVICES_CONFIGS)
  /** 重新渲染一次（状态在 bundle 的模块 store 里，SSR 没有点击事件）。 */
  const render = () => renderToStaticMarkup(React.createElement(pane.Component, { sessionId: 's_sel' }))

  // ① 默认（没有记忆）：回落到最新的存活会话 → 左树与页签同时指向 Demo2。
  let html = render()
  assert.equal(activeTreeSlotOf(html), 'config:cfg_demo', '默认高亮最新存活会话（与右侧兜底同一条规则）')
  assert.equal(selectedSessionTabOf(html), 'config:cfg_demo')

  // ② 模拟用户选了第二个树行（票面的「树选中驱动右侧活动会话」）：两处一起切。
  exports.setServicesSelectionForTest('config:cfg_xxx')
  html = render()
  assert.equal(activeTreeSlotOf(html), 'config:cfg_xxx', '树选中驱动右侧活动会话')
  assert.equal(selectedSessionTabOf(html), 'config:cfg_xxx', '会话页签高亮跟着树走（同一字段）')

  // ③ 记忆失效（槽位已不在列表）：渲染期回落，两处仍然一致；兜底不回写记忆。
  exports.setServicesSelectionForTest('config:gone')
  html = render()
  assert.equal(activeTreeSlotOf(html), 'config:cfg_demo', '记忆失效 → 回落到最新存活会话')
  assert.equal(selectedSessionTabOf(html), 'config:cfg_demo', '回落对树和页签是同一个值')
})

test('★ pass3 票 03：右侧视图页签是受控的（openDebugPane / openDevConsole 切视图仍生效）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const pane = calls.workbenchPanes.find((entry) => entry.id === 'services')
  assert.ok(pane, '缺 services pane')
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  exports.setLiveRunsForTest('s_view', SERVICES_RUNS)
  exports.setLaunchConfigsForTest('s_view', SERVICES_CONFIGS)
  const render = () => renderToStaticMarkup(React.createElement(pane.Component, { sessionId: 's_view' }))

  // 外部把视图切成控制台（= `openDevConsole` 的动作）→ 会话视图跟着渲染控制台正文。
  exports.setServicesSelectionForTest(undefined, 'console')
  const consoleHtml = render()
  assert.match(consoleHtml, /aria-selected="true"[^>]*data-runs-session-view-tab="console"/)
  assert.match(consoleHtml, /data-console-slot="config:cfg_demo"/, '控制台按当前服务槽位复用日志缓冲')
  assert.doesNotMatch(consoleHtml, /data-runs-debug-view/)

  // 外部切回「线程与变量」（= `openDebugPane` 的动作）→ 正文切回共享 DebugView。
  exports.setServicesSelectionForTest(undefined, 'threads')
  const threadsHtml = render()
  assert.match(threadsHtml, /aria-selected="true"[^>]*data-runs-session-view-tab="threads"/)
  assert.match(threadsHtml, /data-runs-debug-view/)
  assert.doesNotMatch(threadsHtml, /data-console-slot/)
})

test('★ pass3 票 03：没有服务成员时 = 左树可读空态 + 右侧会话视图空态（不画空 tablist）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderServicesPane(exports, calls, 's_svc_empty', [], [])
  assert.match(html, /data-services-empty/, '左树要说下一步做什么')
  assert.match(html, /data-runs-session-empty=""/, '右侧会话视图也有可读空态')
  assert.match(html, /dsh-runs-session-empty-title/, '空态有标题（文案由 8 语字典给，测试环境是假 locale）')
  assert.doesNotMatch(html, /data-runs-session-tabs=""/, '空态不能画空 tablist')
  assert.doesNotMatch(html, /data-runs-session-views=""/)
})

test('★★ pass3 评审：服务窗页签顺序 = 最近活动（与其它窗口同一规则），只有左树按「活着的在上」', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const now = Date.now()
  const runs = [
    // 活着的旧实例（左树要把它排前面）。
    debugRun({ id: 'run_live_old', configId: 'cfg_live', label: 'LiveOld', status: 'running', startedAt: 1 }),
    // 刚失败的实例（最近活动；页签要把它排前面）。
    debugRun({ id: 'run_failed_new', configId: 'cfg_failed', label: 'FailedNew', status: 'failed', startedAt: now, endedAt: now }),
  ]
  const configs = [serviceConfig('cfg_live', 'LiveOld'), serviceConfig('cfg_failed', 'FailedNew')]
  const html = renderServicesPane(exports, calls, 's_order', runs, configs)

  // 左树：活着的槽位在上（树自己的渲染顺序）。
  assert.deepEqual(
    [...html.matchAll(/data-services-slot="([^"]+)"/g)].map((match) => match[1]),
    ['config:cfg_live', 'config:cfg_failed'],
    '左树按「活着的在上」排（树渲染层自己的规则）',
  )
  // 会话页签：最近活动在前 —— 与其他三个窗口同一条规则，服务窗不再 live-first 重排。
  assert.deepEqual(
    [...html.matchAll(/data-runs-session-tab="([^"]+)"/g)].map((match) => match[1]),
    ['config:cfg_failed', 'config:cfg_live'],
    '页签顺序 = 最近活动（旧实现按活着的排前面，与服务窗外的三个窗口不一致）',
  )
})

// ───────────────────── 票 04：共享上下文 + reveal ─────────────────────

test('★ 票 04：装了工作台就装上开发上下文桥（运行页/服务窗口共享选中的接线点）', async () => {
  const { calls } = await applied({ workbench: true })
  assert.ok(
    calls.effects.includes('dsh-devtools-runs: dev context bridge'),
    '没有安装开发上下文桥 —— 运行页会退回自己的 store，与服务窗口不再共享选中',
  )
})

test('★ 票 04：没装工作台时运行页照常注册（桥是可选依赖，不硬 require）', async () => {
  const { calls } = await applied()
  const panes = calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.panel.pane')
  assert.ok(panes.find((entry) => entry.options.id === 'run'), '没装工作台也必须有运行页')
  assert.equal(calls.workbenchPanes.length, 0)
})

// ───────────────────── 票 02：Run / Debug 入口 ─────────────────────

test('★ 票 02：注册 Shift+F10 运行 / Shift+F9 调试两条快捷键命令', async () => {
  const { calls } = await applied({ shortcuts: { runtime: 'web', platform: 'windows' } })
  const ids = calls.shortcutCommands.map((command) => String(command.id))
  assert.deepEqual(ids, ['devtools-runs.run', 'devtools-runs.debug'])
  const run = calls.shortcutCommands[0]
  assert.equal(typeof run.label, 'function')
  assert.ok(run.label().length > 0)
  assert.deepEqual(run.regions, ['page', 'editable'])
  // IDEA 原键位只在 desktop win/mac 声明（平台约束，见 run-shortcuts.ts 文件头）。
  assert.deepEqual(run.defaults['desktop:windows'], { code: 'F10', modifiers: ['shift'] })
  assert.deepEqual(calls.shortcutCommands[1].defaults['desktop:windows'], { code: 'F9', modifiers: ['shift'] })
  // web 上 F 键无法作为 editable 默认 → 固定键兜底必须注册（否则 shift+F10 完全没反应）。
  assert.deepEqual(
    calls.shortcutFixed.map((command) => String(command.id)),
    ['devtools-runs.run.fixed', 'devtools-runs.debug.fixed'],
  )
  assert.equal(calls.shortcutObserved, 1)
})

test('★ 票 02：桌面 win/mac 用原生键位，不再注册固定键（避免同键双触发）', async () => {
  const { calls } = await applied({ shortcuts: { runtime: 'desktop', platform: 'macos' } })
  assert.equal(calls.shortcutCommands.length, 2)
  assert.deepEqual(calls.shortcutFixed, [])
  assert.equal(calls.shortcutObserved, 0)
})

test('★★ 票 02：快捷键冲突只 warn，插件其余部分照常装配（不能整个起不来）', async () => {
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    const { calls } = await applied({
      workbench: true,
      shortcuts: { runtime: 'desktop', platform: 'windows', failFor: ['devtools-runs.debug'] },
    })
    // 运行命令注册成功；调试命令被跳过。
    assert.deepEqual(
      calls.shortcutCommands.map((command) => String(command.id)),
      ['devtools-runs.run'],
    )
    // 关键：面板 / 服务页 / IDE 配置面板注册都还在（apply 没被打断）。
    const panes = calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.panel.pane')
    assert.ok(panes.find((entry) => entry.options.id === 'run'))
    assert.ok(calls.workbenchPanes.find((pane) => pane.id === 'services'))
    assert.ok(
      calls.slotsRegistered.find((entry) => entry.options.name === 'ide.config.panel'),
    )
    assert.ok(warnings.some((line) => line.includes('快捷键注册失败')))
  } finally {
    console.warn = originalWarn
  }
})

test('★ 没装快捷键服务：动态 inject 不回调，插件其余部分照常（可选依赖）', async () => {
  const { calls } = await applied()
  assert.deepEqual(calls.shortcutCommands, [])
  const panes = calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.panel.pane')
  assert.ok(panes.find((entry) => entry.options.id === 'run'))
})

// ───────────────────── 票 06：控制台槽位（槽位复用 + 右键菜单）─────────────────────

test('★ 票 06：控制台区域 SSR 没有 input / 过滤条（只有输出）', async () => {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const { exports } = await applied()
  assert.equal(typeof exports.ConsoleSlot, 'function', 'bundle 要导出控制台槽位组件给 SSR 断言用')

  // 有槽位：渲染日志正文（缓冲为空时显示"还没有输出"，仍然是纯输出区）。
  const html = renderToStaticMarkup(
    React.createElement(exports.ConsoleSlot, { sessionId: 's-1', slotKey: 'config:cfg_1' }),
  )
  assert.match(html, /data-console-slot="config:cfg_1"/)
  assert.doesNotMatch(html, /<input/iu, '控制台区域内不能渲染任何 input')
  assert.doesNotMatch(html, /只显示选中实例的输出|显示全部/u, '过滤条必须删除')
  assert.doesNotMatch(html, /dsh-runs-console-filter/u, '过滤条的样式钩子必须删除')
  assert.match(html, /role="log"/u, '正文仍然是日志区域')

  // 没有当前槽位：空态（同样没有 input / 过滤条）。
  const empty = renderToStaticMarkup(React.createElement(exports.ConsoleSlot, { sessionId: 's-1' }))
  assert.match(empty, /data-console-empty/u)
  assert.doesNotMatch(empty, /<input/iu)
  assert.doesNotMatch(empty, /dsh-runs-console-filter/u)
})

test('★ 票 06：右键菜单项 = 清除日志 / 复制 / 全选（无日志时后两项禁用）', async () => {
  const { exports } = await applied()
  const items = exports.consoleMenuItems(true)
  assert.deepEqual(
    items.map((item) => item.id),
    ['clear', 'copy', 'selectAll'],
  )
  assert.deepEqual(
    items.map((item) => item.label),
    // 测试环境的假 locale 把 `t()` 换成了 `zh:<key>`（见 `fakeContext`）。
    ['zh:console.clearLog', 'zh:console.copy', 'zh:console.selectAll'],
  )
  assert.equal(items.every((item) => item.disabled !== true), true)
  const empty = exports.consoleMenuItems(false)
  assert.equal(empty[1].disabled, true)
  assert.equal(empty[2].disabled, true)
})

// ───────────────────── 票 03：热更新开关（位于停止之后，运行态才显示） ─────────────────────

/**
 * 造一条**不是服务成员**的运行配置（运行窗只收非成员）。
 *
 * `serviceConfig()` 默认 `serviceMember: true`（进服务窗）；运行窗的 SSR 要它落回
 * `run` 窗口才能看到工具条。
 *
 * @param id - 配置 id。
 * @param name - 配置名。
 * @param dev - `capability.dev`；缺省可热更新。
 * @returns 运行配置。
 */
function runWindowConfig(id, name, dev = { ok: true }) {
  return {
    ...serviceConfig(id, name),
    serviceMember: false,
    capability: { run: { ok: true }, debug: { ok: true }, dev },
  }
}

/**
 * 渲染运行窗的真实 SSR（注入 run 与配置：动作矩阵要配置才算得出来）。
 *
 * @param exports - bundle 导出面。
 * @param calls - fakeContext 的调用记录。
 * @param sessionId - 会话 id。
 * @param runs - run 列表。
 * @param configs - 运行配置列表。
 * @returns HTML。
 */
function renderRunWindow(exports, calls, sessionId, runs, configs) {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const pane = calls.workbenchPanes.find((entry) => entry.id === 'run')
  assert.ok(pane, '缺 run pane')
  exports.setLiveRunsForTest(sessionId, runs)
  exports.setLaunchConfigsForTest(sessionId, configs)
  return renderToStaticMarkup(React.createElement(pane.Component, { sessionId }))
}

/**
 * 造一份最小的 `RunRecord.dev` 快照。
 *
 * @param overrides - 覆盖字段。
 * @returns dev 快照。
 */
function devSnapshot(overrides = {}) {
  return {
    runId: 'run_dev',
    label: 'Shop',
    bootModule: '',
    mainClass: 'com.example.App',
    phase: 'watching',
    strategy: 'jdi',
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    watchedModules: [],
    warnings: [],
    ...overrides,
  }
}

/**
 * 抠出工具条上一颗按钮的**完整** HTML（含内容：失败态的 ! 标记要断）。
 *
 * @param html - 会话视图 SSR。
 * @param act - `data-services-act` 的动作名。
 * @returns 按钮 HTML。
 */
function toolbarButtonHtml(html, act) {
  const match = new RegExp(`<button[^>]*data-services-act="${act}"[^>]*>[\\s\\S]*?</button>`, 'u').exec(html)
  assert.ok(match !== null, `工具条上没有 data-services-act="${act}" 按钮`)
  return match[0]
}

test('★★ 票 03：会话工具栏按钮顺序（重启 / 调试 / 停止 / 热更新；运行中不出现启动）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderRunWindow(
    exports,
    calls,
    's_toolbar_order',
    [debugRun({ id: 'run_order', configId: 'cfg_order', mode: 'run', dev: devSnapshot() })],
    [runWindowConfig('cfg_order', 'Shop')],
  )
  assert.match(html, /data-runs-slot-toolbar/)
  assert.deepEqual(
    [...html.matchAll(/data-services-act="([^"]+)"/gu)].map((match) => match[1]),
    ['rerun', 'debug', 'stop', 'dev'],
    '有活实例：启动与重启互斥（只画重启），热更新是运行态动作放在最后',
  )
  for (const act of ['resume', 'pause', 'over', 'into', 'out']) {
    assert.doesNotMatch(html, new RegExp(`data-services-act="${act}"`, 'u'), `运行窗不该有调试按钮 ${act}`)
  }
})

test('★★ 运行窗：没有活实例只画启动，有活实例只画重启（同一时刻只有一颗）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const config = runWindowConfig('cfg_toggle', 'Toggle')

  // 已停止的历史实例：没有活进程 → 只画启动，不画重启 / 热更新。
  const stopped = renderRunWindow(
    exports,
    calls,
    's_toggle_stopped',
    [debugRun({ id: 'run_toggle_stop', configId: 'cfg_toggle', label: 'Toggle', status: 'stopped', mode: 'run' })],
    [config],
  )
  assert.match(stopped, /data-services-act="run"/, '已停止：启动按钮出现')
  assert.doesNotMatch(stopped, /data-services-act="rerun"/, '已停止：不能同时出现重启')
  assert.doesNotMatch(stopped, /data-services-act="dev"/, '已停止：热更新隐藏')
  for (const act of ['resume', 'pause', 'over', 'into', 'out']) {
    assert.doesNotMatch(stopped, new RegExp(`data-services-act="${act}"`, 'u'), `运行窗不该有调试按钮 ${act}`)
  }

  // 运行中：只画重启，不画启动；启动 / 重启两颗按钮不会同时出现。
  const running = renderRunWindow(
    exports,
    calls,
    's_toggle_running',
    [debugRun({ id: 'run_toggle_live', configId: 'cfg_toggle', label: 'Toggle', status: 'running', mode: 'run' })],
    [config],
  )
  assert.match(running, /data-services-act="rerun"/, '运行中：重启按钮出现')
  assert.doesNotMatch(running, /data-services-act="run"/, '运行中：不能同时出现启动')
  assert.doesNotMatch(running, /data-services-act="resume"/, '运行窗不出现继续（放行）')

  // 排队中也是活实例（可停止）：同样只画重启。
  const queued = renderRunWindow(
    exports,
    calls,
    's_toggle_queued',
    [debugRun({ id: 'run_toggle_queue', configId: 'cfg_toggle', label: 'Toggle', status: 'queued', mode: 'run' })],
    [config],
  )
  assert.match(queued, /data-services-act="rerun"/)
  assert.doesNotMatch(queued, /data-services-act="run"/)
})

test('★★ 启动 / 继续 / 暂停 / 步进图标可区分：启动是播放三角，继续（放行）是圆环播放', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const runHtml = renderRunWindow(
    exports,
    calls,
    's_icon_run',
    [debugRun({ id: 'run_icon', configId: 'cfg_icon', label: 'Icon', status: 'stopped', mode: 'run' })],
    [runWindowConfig('cfg_icon', 'Icon')],
  )
  const runButton = toolbarButtonHtml(runHtml, 'run')
  assert.doesNotMatch(runButton, /data-runs-glyph="resume"/, '启动按钮不复用继续图标')
  const debugHtml = renderPaneWithRuns(exports, calls, 'debug', 's_icon_debug', [debugRun()])
  const resumeButton = toolbarButtonHtml(debugHtml, 'resume')
  assert.match(resumeButton, /data-runs-glyph="resume"/, '调试窗的继续（放行）用圆环播放 IconResume，不是启动三角')
  assert.match(resumeButton, /<circle[^>]*cx="8"[^>]*cy="8"[^>]*r="5.7"/, 'IconResume 是圆环 + 播放三角')
  assert.doesNotMatch(resumeButton, /data-services-act="run"/, '继续按钮不是启动按钮')
  assert.match(resumeButton, /aria-label="继续执行（放行）/, '继续按钮的文案写明是放行当前暂停')
})

test('★★ 票 03：热更新「关」态 → 可点、aria-pressed=false、标题写明作用在这条实例', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderRunWindow(
    exports,
    calls,
    's_toolbar_off',
    [
      debugRun({
        id: 'run_off',
        configId: 'cfg_off',
        mode: 'run',
        label: 'Shop',
        argv: ['java', '-jar', 'shop.jar'],
        startedAt: 1,
      }),
    ],
    [runWindowConfig('cfg_off', 'Shop')],
  )
  const button = toolbarButtonHtml(html, 'dev')
  assert.match(button, /aria-pressed="false"/)
  assert.match(button, /aria-label="热更新：关（点击为这条实例开启）"/)
  assert.match(button, /title="热更新：关（点击为这条实例开启）"/)
  assert.doesNotMatch(button, /disabled=""/, '关态（能力可用 + 实例活着）必须可点')
  assert.doesNotMatch(button, />!<\/span>/u, '关态不画失败标记')
})

test('★★ 票 03：热更新「开」态 → 可点关闭、aria-pressed=true', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderRunWindow(
    exports,
    calls,
    's_toolbar_on',
    [debugRun({ id: 'run_on', configId: 'cfg_on', mode: 'run', dev: devSnapshot() })],
    [runWindowConfig('cfg_on', 'Shop')],
  )
  const button = toolbarButtonHtml(html, 'dev')
  assert.match(button, /aria-pressed="true"/)
  assert.match(button, /aria-label="热更新：开（点击关闭这条实例的热更新）"/)
  assert.doesNotMatch(button, /disabled=""/, '开态必须可点（点它是 detach）')
  assert.doesNotMatch(button, />!<\/span>/u)
})

test('★★ 票 03：热更新「失败」态 → 原因进名称、有 ! 标记、aria-pressed=true（不只靠颜色）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const reason = '这条实例不是调试启动，结构变化需要重跑'
  const html = renderRunWindow(
    exports,
    calls,
    's_toolbar_failed',
    [
      debugRun({
        id: 'run_failed',
        configId: 'cfg_failed',
        mode: 'run',
        dev: devSnapshot({
          phase: 'failed',
          message: reason,
          lastReload: { at: 9, kind: 'failed', count: 1, ms: 1200, reason },
          warnings: [{ code: 'hot-reload-not-hot-swappable', message: reason }],
        }),
      }),
    ],
    [runWindowConfig('cfg_failed', 'Shop')],
  )
  const button = toolbarButtonHtml(html, 'dev')
  assert.match(button, /aria-pressed="true"/)
  assert.ok(
    button.includes('热更新：失败 — 这条实例不是调试启动，结构变化需要重跑'),
    `失败态的可访问名称必须带原因（实际：${button}）`,
  )
  assert.ok(button.includes('title="热更新：失败 — 这条实例不是调试启动，结构变化需要重跑'),
    '失败原因也要进 title')
  assert.match(button, />!<\/span>/u, '失败态必须有文字/图标标记，不能只靠红色')
  assert.doesNotMatch(button, /disabled=""/, '失败态可点（点它是关闭热更新）')
})

test('★★ 票 03：能力说不可热更新 → 按钮禁用 + 可读原因（不在组件里按能力分支）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderRunWindow(
    exports,
    calls,
    's_toolbar_unsupported',
    [debugRun({ id: 'run_unsupported', configId: 'cfg_unsupported', mode: 'run' })],
    [
      runWindowConfig('cfg_unsupported', 'Shop', {
        ok: false,
        code: 'fallback-mode',
        reasonKey: 'rc.devFallbackUnsupported',
      }),
    ],
  )
  const button = toolbarButtonHtml(html, 'dev')
  assert.match(button, /disabled=""/)
  assert.match(button, /aria-pressed="false"/)
  assert.ok(button.includes('zh:rc.devFallbackUnsupported'), '禁用原因必须可读（不是灰按钮）')
})

test('★ 票 03：没有实例 / 排队 / 实例已停止时不显示热更新按钮', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const stopped = renderRunWindow(
    exports,
    calls,
    's_toolbar_stopped',
    [debugRun({ id: 'run_stopped', configId: 'cfg_stopped', mode: 'run', status: 'stopped' })],
    [runWindowConfig('cfg_stopped', 'Shop')],
  )
  assert.doesNotMatch(stopped, /data-services-act="dev"/u, '已停止的实例不渲染热更新按钮')
  const queued = renderRunWindow(
    exports,
    calls,
    's_toolbar_queued',
    [debugRun({ id: 'run_queued', configId: 'cfg_queued', mode: 'run', status: 'queued' })],
    [runWindowConfig('cfg_queued', 'Shop')],
  )
  assert.doesNotMatch(queued, /data-services-act="dev"/u, '排队（还没启动）不渲染热更新按钮')
  const starting = renderRunWindow(
    exports,
    calls,
    's_toolbar_starting',
    [debugRun({ id: 'run_starting', configId: 'cfg_starting', mode: 'run', status: 'starting' })],
    [runWindowConfig('cfg_starting', 'Shop')],
  )
  assert.match(starting, /data-services-act="dev"/u, '已启动（starting）后显示热更新按钮')
})

test('★★ 票 03：两条实例状态各自独立（A 开 / B 关，切会话后开关跟着切）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const pane = calls.workbenchPanes.find((entry) => entry.id === 'services')
  assert.ok(pane, '缺 services pane')
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const configs = [serviceConfig('cfg_multi_on', 'On'), serviceConfig('cfg_multi_off', 'Off')]
  const runs = [
    debugRun({ id: 'run_multi_on', configId: 'cfg_multi_on', mode: 'run', label: 'On', startedAt: 2, dev: devSnapshot() }),
    debugRun({ id: 'run_multi_off', configId: 'cfg_multi_off', mode: 'run', label: 'Off', startedAt: 1 }),
  ]
  exports.setLiveRunsForTest('s_multi', runs)
  exports.setLaunchConfigsForTest('s_multi', configs)
  const render = () => renderToStaticMarkup(React.createElement(pane.Component, { sessionId: 's_multi' }))

  // 默认选最新存活实例 On：它的开关是「开」。
  let button = toolbarButtonHtml(render(), 'dev')
  assert.match(button, /aria-pressed="true"/)

  // 切到 Off 实例：同一个工具条位置的状态跟着变成「关」，互不影响。
  exports.setServicesSelectionForTest('config:cfg_multi_off')
  button = toolbarButtonHtml(render(), 'dev')
  assert.match(button, /aria-pressed="false"/)
  assert.ok(button.includes('热更新：关'), '另一条实例保持关（状态挂在实例上，不是工作区级）')
})

test('★★ 调试窗同样带热更新开关：实例已挂热更新时显示在停止之后（与运行窗一致）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithRuns(exports, calls, 'debug', 's_debug_toolbar_dev', [
    debugRun({ dev: devSnapshot() }),
  ])
  assert.match(html, /data-runs-debug-toolbar=""/)
  const button = toolbarButtonHtml(html, 'dev')
  assert.match(button, /aria-pressed="true"/, '热更新开着 → 开关按下态')
  assert.match(button, /aria-label="热更新：开（点击关闭这条实例的热更新）"/)
  assert.deepEqual(
    [...html.matchAll(/data-services-act="([^"]+)"/gu)].map((match) => match[1]),
    ['rerun', 'stop', 'dev', 'resume', 'pause', 'over', 'into', 'out', 'mute'],
    '热更新跟在停止之后，调试控制与静音断点保留',
  )
})

// ───────────────────── run-failure-and-diagnostics 票 01：启动尝试 ─────────────────────

/**
 * 造一条启动尝试（与 `launch-attempts.ts` 的 DTO 同形；SSR 直接注入）。
 *
 * @param overrides - 覆盖字段。
 * @returns 启动尝试。
 */
function attemptFixture(overrides = {}) {
  return {
    sessionId: 's_attempt',
    slotKey: 'config:cfg_demo',
    configId: 'cfg_demo',
    mode: 'run',
    origin: { source: 'run-config' },
    startedAt: 10,
    state: 'preparing',
    ...overrides,
  }
}

/**
 * 渲染一个窗口的真实 SSR（注入 run / 配置 / 启动尝试）。
 *
 * @param exports - bundle 导出面。
 * @param calls - fakeContext 的调用记录。
 * @param id - 窗口 id。
 * @param sessionId - 会话 id。
 * @param runs - run 列表。
 * @param configs - 运行配置列表。
 * @param attempts - 启动尝试列表。
 * @returns HTML。
 */
function renderPaneWithAttempts(exports, calls, id, sessionId, runs, configs, attempts) {
  exports.setLiveRunsForTest(sessionId, runs)
  exports.setLaunchConfigsForTest(sessionId, configs)
  exports.setLaunchAttemptsForTest(sessionId, attempts)
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const pane = calls.workbenchPanes.find((entry) => entry.id === id)
  assert.ok(pane, `缺 ${id} pane`)
  return renderToStaticMarkup(React.createElement(pane.Component, { sessionId }))
}

test('★★ 票 01：运行窗 preparing 尝试 = 页签立即出现 + 正在启动… + 常规工具条 + 控制台挂槽位', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithAttempts(
    exports,
    calls,
    'run',
    's_attempt',
    [],
    [runWindowConfig('cfg_demo', 'Demo2')],
    [attemptFixture()],
  )
  // ① 页签在宿主返回前就出现（没有实例也能有会话）。
  assert.match(html, /data-runs-session-tab="config:cfg_demo"/)
  assert.match(html, /data-runs-session-preparing=""/, 'preparing 页签显示「正在启动…」')
  // 测试环境是假 locale（`t()` → `zh:<key>`）：断言词典键即可证明走的是 8 语文案。
  assert.match(html, /zh:launch\.preparing/u)
  // ② 不再有自定义尝试工具条 / 失败条：窗口只保留常规工具条 + 控制台。
  assert.match(html, /data-runs-slot-toolbar/, 'preparing 也用常规槽位工具条')
  assert.doesNotMatch(html, /data-runs-attempt-toolbar=""/, '自定义「重试 / 打开配置」按钮已删除')
  assert.doesNotMatch(html, /data-runs-attempt-banner=""/, '失败条已删除：错误只进控制台')
  assert.doesNotMatch(html, /data-runs-attempt-state="preparing"/)
  // ③ 控制台绑定同一个槽位。
  assert.match(html, /data-console-slot="config:cfg_demo"/)
})

test('★★ 票 01：运行窗 failed 尝试 = 失败点 + 常规工具条 + 控制台（不再有失败条 / 按钮）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithAttempts(
    exports,
    calls,
    'run',
    's_attempt',
    [],
    [runWindowConfig('cfg_demo', 'Demo2')],
    [attemptFixture({ state: 'failed', reason: 'javac 13: error: cannot find symbol' })],
  )
  assert.match(html, /data-runs-session-dot="failed"/, '失败后页签变失败点')
  assert.match(html, /data-runs-slot-toolbar/)
  assert.doesNotMatch(html, /data-runs-attempt-banner=""/, '失败原因不再走失败条')
  assert.doesNotMatch(html, /data-runs-attempt-act="retry"/, '不再自定义「重试」按钮')
  assert.doesNotMatch(html, /data-runs-attempt-title=""/)
  assert.match(html, /data-console-slot="config:cfg_demo"/, '失败内容只走该槽位的控制台正文')
  // 删除断言：服务窗专用的全局 launchError 红字不再出现（spec §4.5 / 票面）。
  assert.doesNotMatch(html, /data-services-launch-error/)
  assert.doesNotMatch(html, /svc\.launchFailed/u)
})

test('★★ 编译阶段失败（phase=prepare）落构建窗，不再出现在运行窗', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (1 error)',
  }
  const buildHtml = renderPaneWithAttempts(
    exports,
    calls,
    'build',
    's_attempt',
    [],
    [runWindowConfig('cfg_demo', 'Demo2')],
    [attemptFixture({ state: 'failed', reason: 'compile failed', failure })],
  )
  assert.match(buildHtml, /data-runs-session-tab="config:cfg_demo"/, '构建窗要有这次启动的会话页签')
  assert.match(buildHtml, /data-runs-session-dot="failed"/)
  assert.match(buildHtml, /data-console-slot="config:cfg_demo"/, '编译错误正文在构建窗控制台')

  const runHtml = renderPaneWithAttempts(
    exports,
    calls,
    'run',
    's_attempt',
    [],
    [runWindowConfig('cfg_demo', 'Demo2')],
    [attemptFixture({ state: 'failed', reason: 'compile failed', failure })],
  )
  assert.doesNotMatch(runHtml, /data-runs-session-tab="config:cfg_demo"/, '运行窗不该再出现编译失败页签')
  assert.doesNotMatch(runHtml, /data-console-slot="config:cfg_demo"/, '运行窗不该再出现编译失败控制台')
})

test('★ 服务成员优先：服务成员的 prepare 失败仍落服务窗（路由优先级不变）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithAttempts(
    exports,
    calls,
    'services',
    's_attempt',
    [],
    [serviceConfig('cfg_demo', 'Demo2')],
    [
      attemptFixture({
        state: 'failed',
        reason: 'compile failed',
        origin: { source: 'services' },
        failure: { phase: 'prepare', code: 'compile-failed', message: 'Compilation failed' },
      }),
    ],
  )
  assert.match(html, /data-runs-session-tab="config:cfg_demo"/)
  assert.match(html, /data-runs-session-dot="failed"/)
  // 服务窗默认视图是「线程与变量」；控制台切换由 `attemptIntentOf` 的 effect 负责
  // （SSR 不跑 effect），这里只断言会话确实落在服务窗。
})

test('★★ 票 01：服务窗 = 左树合并失败尝试行（无实例也有行 + `!`）+ 右侧失败页签', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const config = serviceConfig('cfg_demo', 'Demo2')
  const html = renderPaneWithAttempts(
    exports,
    calls,
    'services',
    's_attempt',
    [],
    [config],
    [attemptFixture({ state: 'failed', reason: 'compile failed', origin: { source: 'services' } })],
  )
  // 左树：没有实例的失败尝试也要有一行（票面验收：左侧行有 `!`）。
  assert.match(html, /data-services-slot="config:cfg_demo"/)
  assert.match(html, /data-services-row-error="true"/)
  assert.match(html, /data-services-row-error-mark/)
  assert.match(html, />!<\/span>/u, '`!` 标记不能只靠颜色')
  // 右侧：同一个会话页签 + 控制台（服务窗不再兜底全局 launchError）。
  assert.match(html, /data-runs-session-tab="config:cfg_demo"/)
  assert.match(html, /data-runs-session-dot="failed"/)
  assert.doesNotMatch(html, /data-runs-attempt-banner=""/)
  assert.doesNotMatch(html, /data-services-launch-error/)
  // 左树行数 = 会话数（尝试与历史实例同槽位只占一行）。
  assert.equal(html.match(/data-services-slot="/g)?.length, 1, '尝试与实例同槽位只占一行')
})

test('★ 票 01：debug 模式的非编译失败落调试窗（与运行实例同一张路由表）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithAttempts(
    exports,
    calls,
    'debug',
    's_attempt',
    [],
    [runWindowConfig('cfg_demo', 'Demo2')],
    [attemptFixture({ mode: 'debug', state: 'failed', reason: 'attach failed' })],
  )
  assert.match(html, /data-runs-session-tab="config:cfg_demo"/)
  assert.match(html, /data-runs-session-dot="failed"/)
})

test('★ 票 01：运行窗没有尝试时行为不变（常规工具条 + 无尝试条）', async () => {
  const { calls, exports } = await applied({ workbench: true })
  const html = renderPaneWithAttempts(
    exports,
    calls,
    'run',
    's_attempt_plain',
    [debugRun({ id: 'run_plain', configId: 'cfg_plain', mode: 'run', label: 'Plain', startedAt: 3 })],
    [runWindowConfig('cfg_plain', 'Plain')],
    [],
  )
  assert.match(html, /data-runs-slot-toolbar/)
  assert.doesNotMatch(html, /data-runs-attempt-toolbar=""/)
  assert.doesNotMatch(html, /data-runs-attempt-banner=""/)
  assert.match(html, /data-console-slot="config:cfg_plain"/)
})


// ───────────────────── 票 05：runs 拆成 runs.jdtls / runs.general ─────────────────────
//
// 旧的单个 `runs` 组退场：JDTLS 归 Java 域，通用只读运行配置归「运行」域。
// 失败方式静默：节 id 与面板 id 对不上 → 节下面一片空白；两个面板指到同一块 →
// 用户能在 Java 页看到通用配置（或反过来）；旧 `runs` 组还注册着 → 同一项两个入口。

/** `effectiveConfig()` 的完整线上形状（SSR 面板用）。 */
const RUNS_EFFECTIVE_CONFIG = {
  logLevel: 'info',
  enabled: true,
  panel: true,
  tools: true,
  maxConcurrentRuns: 3,
  middlewareReadyMs: 5000,
  logMaxBytes: 1048576,
  logSpillBytes: 524288,
  graceMs: 2000,
  logPollMs: 500,
  idlePollMs: 1500,
  launchMaxConfigs: 20,
  // JDTLS：只该出现在 runs.jdtls 面板里
  javaEnabled: true,
  jdtlsPath: '/opt/jdtls/bin/jdtls',
  jdtlsMaxHeapMb: 1024,
  jdtlsSha256: 'sha-from-fixture',
  jdtlsDownloadUrl: 'https://example.invalid/jdtls.tar.gz',
  devEnabled: false,
  devJavaPath: '',
  devJdwpPort: 5005,
  devJvmArgs: [],
  devExtraClasspath: [],
  devCompileTimeoutMs: 60000,
  devDebounceMs: 300,
  devJrebelJar: '',
  devUseJbr: false,
  devAllowOnline: false,
}

/** 只该出现在「运行」域面板里的通用配置键。 */
const GENERAL_CONFIG_KEYS = [
  'enabled',
  'panel',
  'tools',
  'maxConcurrentRuns',
  'middlewareReadyMs',
  'graceMs',
  'logLevel',
  'logMaxBytes',
  'logSpillBytes',
  'logPollMs',
  'idlePollMs',
]

/** 只该出现在 Java 域 JDTLS 面板里的键/动作。 */
const JDTLS_CONFIG_KEYS = ['javaEnabled', 'jdtlsPath', 'jdtlsMaxHeapMb']

/**
 * 取出 `ide.config.panel` 的两块面板。
 *
 * @param calls - apply() 的记录。
 * @returns 面板注册项。
 */
function ideConfigPanels(calls) {
  return calls.slotsRegistered.filter((entry) => entry.options.name === 'ide.config.panel')
}

test('★ apply() 只向 ctx.ideConfig 注册 runs.general；重复的 JDTLS 节不再出现', async () => {
  const { calls } = await applied()
  assert.deepEqual(
    calls.ideConfigGroups.map((section) => [section.id, section.domain.id, section.order]),
    [
      ['runs.general', 'run', 10],
    ],
    'Java 语言服务只由 workbench 的 language-service.java 提供；runs 只保留通用运行配置',
  )
  for (const section of calls.ideConfigGroups) {
    assert.deepEqual(section.fields, [], `${section.id} 的界面由节面板承载，节里不拆行`)
    assert.equal(typeof section.translate, 'function', `${section.id} 必须绑本包字典`)
  }
  assert.ok(
    calls.effects.includes('dsh-devtools-runs: ide config groups'),
    '节注册要挂进 effect（外壳卸载 / 本包卸载时能撤掉）',
  )
})

test('★ 只注册通用运行配置面板；JDTLS 面板不再出现在 IDE 配置里', async () => {
  const { calls } = await applied()
  const panels = ideConfigPanels(calls)
  assert.deepEqual(
    panels.map((entry) => [entry.options.id, entry.options.order]),
    [
      ['runs.general', 10],
    ],
    '面板集合只留 runs.general：id 与节 id 同名，order 跟节一致',
  )
  assert.deepEqual(
    panels.map((entry) => entry.options.label()),
    ['zh:settings.general.title'],
    '面板文案跟节标题同一套键（语言切换时 thunk 重新取词）',
  )
  for (const panel of panels) {
    assert.equal(typeof panel.component, 'function', `${panel.options.id} 没有组件`)
  }
})

test('★ 票 05：旧「开发工具」不再有启动管理页签；没有单块 runs 面板', async () => {
  const { calls } = await applied()
  assert.deepEqual(
    calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.settings.tab'),
    [],
    '旧「开发工具」不再有启动管理页',
  )
  assert.equal(
    calls.slotsInjected.includes('devtools.settings.tab'),
    false,
    '旧页签的 inject 也要删掉（注册已不存在，留着只是死代码）',
  )
  assert.equal(
    ideConfigPanels(calls).some((entry) => entry.options.id === 'runs'),
    false,
    '旧 runs 面板必须删除：留着就是同一项两个入口',
  )
})

test('★ 票 05：通用运行配置面板 SSR 只渲染通用只读配置', async () => {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const { calls } = await applied()
  const panel = ideConfigPanels(calls).find((entry) => entry.options.id === 'runs.general')
  assert.ok(panel, '没有注册 runs.general 面板')
  const html = renderToStaticMarkup(React.createElement(panel.component, { initial: RUNS_EFFECTIVE_CONFIG }))

  assert.match(html, /data-devtools-section="runs\.general"/, '通用面板要做 SSR 可分辨的边界标记')
  for (const key of GENERAL_CONFIG_KEYS) {
    assert.match(html, new RegExp(`>${key}<`), `通用面板缺少 ${key}（通用只读配置只该在这里）`)
  }
  for (const title of ['groupToggles', 'groupConcurrency', 'groupLogs', 'groupPolling']) {
    assert.match(html, new RegExp(`zh:settings\\.${title}`))
  }
  // 拆分边界：JDTLS 的键 / 动作 / 状态都不能出现在通用面板里。
  for (const key of [...JDTLS_CONFIG_KEYS, 'jdtlsDownloadUrl', 'jdtlsSha256']) {
    assert.doesNotMatch(html, new RegExp(`>${key}<`), `通用面板不该出现 JDTLS 配置 ${key}`)
  }
  assert.doesNotMatch(html, /data-devtools-jdtls/, '通用面板不该出现 JDTLS 区块')
  assert.doesNotMatch(html, /zh:settings\.jdtls\.urlLabel|zh:settings\.javaCheck|zh:settings\.jdtls\.install/)
})

test('★ 通用运行配置面板在没有数据时也能独立 SSR（加载态不白屏）', async () => {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const { calls } = await applied()
  for (const [id, section] of [
    ['runs.general', 'runs.general'],
  ]) {
    const panel = ideConfigPanels(calls).find((entry) => entry.options.id === id)
    assert.ok(panel, `没有注册 ${id} 面板`)
    const html = renderToStaticMarkup(React.createElement(panel.component))
    assert.match(html, /class="dsh-runs-settings"/, `${id} 面板没有渲染自己的外壳`)
    assert.match(html, new RegExp(`data-devtools-section="${section}"`), `${id} 面板缺少边界标记`)
    assert.match(html, /data-devtools-settings=/, `${id} 面板没有渲染状态标记`)
  }
})
