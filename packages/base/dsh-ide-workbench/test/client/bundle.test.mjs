// **客户端 bundle 的装载冒烟测试** —— 真的把 `client/client.js` 执行一遍。
//
// 客户端半的失败方式全是**静默**的：少注册一个槽 → 标题栏上根本没有那个按钮，
// 一句错都不报；body 层没挂上 → 面板永远不出现；`$mount` 写错 → 整个 inject
// 回调中断，后面的注册全部不执行。编译期挡不住这些，所以这里真的调一次 `apply()`。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

const { body } = installDom()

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

/**
 * ★ 先确认 bundle 不是**过期**的。
 *
 * 这个测试读的是 `client/client.js`（tsdown 产物）。改了源码没重新构建的话，
 * 测的就是旧 bundle —— 要么假绿（新注册的东西测不到），要么假红（删掉的还在）。
 */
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
  assert.ok(
    bundle.mtimeMs >= newest.mtimeMs,
    `client/client.js 比源码旧（最新源码 ${newest.path}）—— 先跑 pnpm build，否则测的是旧 bundle`,
  )
})

/**
 * 装载 bundle。
 *
 * @returns `{ id, exports, required }`。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  const required = []
  let loaded

  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry
    },
  }

  const stubRequire = (id) => {
    required.push(id)
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id} —— 浏览器里会 require 失败`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom/client') {
      // body 层用 createRoot 挂 React —— 桩掉，只记录"挂了没有"。
      return {
        createRoot: () => ({
          render() {},
          unmount() {},
        }),
      }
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
 * @returns `{ ctx, calls, locale }`。
 */
function fakeContext(services = {}) {
  const calls = { effects: [], slotsInjected: [], slotsRegistered: [], tabTypes: [], locale: [], gets: [], injected: [], provided: [], migration: [], menuContributions: [], notices: [], ideConfigGroups: [] }
  const locale = {
    active: 'zh',
    dictionaries: {},
    bind(namespace) {
      return (key) => (this.dictionaries[namespace]?.[this.active] ?? {})[key] ?? key
    },
    /** 语言 revision（开发面板运行期靠它重算 label）。 */
    getSnapshot: () => ({ revision: 0 }),
    subscribe: () => () => undefined,
    register(namespace, localeOrDictionaries, dictionary) {
      // 平台有两种注册形式：
      //  · `register(ns, { zh, en })` —— 内置 zh/en 一次注册；
      //  · `register(ns, locale, dict)` —— 宿主内置的另外六种语言逐语言注册。
      const dictionaries =
        typeof localeOrDictionaries === 'string' ? { [localeOrDictionaries]: dictionary } : localeOrDictionaries
      this.dictionaries[namespace] = { ...this.dictionaries[namespace], ...dictionaries }
      calls.locale.push({ namespace, dictionaries })
      return () => undefined
    },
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
  /** 右栏页签注册表（平台的 `ctx.sidebarRightTabs`）。 */
  const sidebarRightTabs = {
    register(definition) {
      calls.tabTypes.push(definition)
      return () => undefined
    },
  }
  /** 当前挂载会话的 openTabs 快照（迁移测试可覆盖）。 */
  const openTabs = services.openTabs ?? []
  const sidebarRight = {
    mounted: { getSnapshot: () => 'sess-1', subscribe: () => () => undefined },
    // 只读清单：planner 的输入（平台类型接口没有它，adapter 做结构性读取）。
    openTabs: { getSnapshot: () => openTabs, subscribe: () => () => undefined },
    // 公开导航面：executor 只用这三个（不碰 Controller 私有方法）。
    openTab: (kind) => calls.migration.push(`open:${kind}`),
    close: (tabId) => calls.migration.push(`close:${tabId}`),
    focus: (tabId) => calls.migration.push(`focus:${tabId}`),
  }
  /** 平台 contextMenus（票 07 菜单注册面）：记录贡献 + notify。 */
  const contextMenus = {
    register(contribution) {
      calls.menuContributions.push(contribution)
      return () => undefined
    },
    notify(text, success) {
      calls.notices.push({ text, success })
    },
    active: { getSnapshot: () => null, subscribe: () => () => undefined },
    close: () => undefined,
    open: () => undefined,
    resolve: () => ({ source: { getSnapshot: () => [], subscribe: () => () => undefined }, ready: Promise.resolve(), select: () => undefined, dispose: () => undefined }),
  }
  /** 客户端 sessions 服务（弹窗用它反查 workspace → session）；`services.sessionsItems` 可覆盖。 */
  const sessionItems = services.sessionsItems ?? []
  const sessions = { list: { getSnapshot: () => ({ items: sessionItems, state: 'idle' }), subscribe: () => () => undefined } }
  /**
   * 票 04：IDE 配置的 catalog。apply 期会读一次，按 kind / 语言服务注册节。
   * 默认给 Java 域的 JDK + Maven + 一个语言服务（和验收场景一致）。
   */
  const JAVA_DOMAIN = {
    id: 'java',
    order: 10,
    label: 'domain.java',
    description: 'domain.java.description',
  }
  const catalog = {
    path: '/home/user/.dsh/dshIDE/settings.json',
    exists: true,
    values: {},
    legacy: {},
    diagnostics: [],
    kinds: [
      { kind: 'jdk', label: 'JDK', domain: JAVA_DOMAIN, order: 10, fields: [] },
      { kind: 'maven', label: 'Maven', domain: JAVA_DOMAIN, order: 20, fields: [] },
    ],
    languageServices: [{ serviceId: 'java', label: 'Java Language Service', domain: JAVA_DOMAIN, order: 40 }],
    ...(services.catalog === undefined ? {} : services.catalog),
  }
  /** runs 远端命名空间（弹窗的 projectConfig 端点；apply 期只 install 不调用）。 */
  const runsRemote = {
    globalSettingsCatalog: async () => ({ ok: true, value: catalog }),
    globalSettings: async () => ({
      ok: true,
      value: { path: catalog.path, exists: catalog.exists, values: {}, legacy: {}, diagnostics: [] },
    }),
    projectConfig: async () => ({ ok: true, value: { path: '', exists: false, config: {}, diagnostics: [] } }),
    projectConfigSave: async () => ({ ok: true, value: { path: '', exists: false, config: {}, diagnostics: [] } }),
    launchToolchains: async () => ({ ok: true, value: { resolved: {}, entries: [], line: '', diagnostics: [] } }),
  }
  /**
   * `ctx.ideConfig` 的假登记面（票 12）：`register()` 必须返回可调用的注销闭包，
   * 真 cordis 的 `ctx.effect` 会收下它。
   */
  const ideConfig = {
    register(group) {
      calls.ideConfigGroups.push(group)
      return () => {
        const index = calls.ideConfigGroups.indexOf(group)
        if (index !== -1) calls.ideConfigGroups.splice(index, 1)
      }
    },
  }
  const registry = {
    slots,
    locale,
    ideConfig,
    sidebarRightTabs,
    sidebarRight,
    contextMenus,
    sessions,
    remote: { runs: runsRemote },
    ...services,
  }
  // ★ 用**同一个** `get`：`ctx.get` 和 scoped 上下文里的 `get` 必须是同一个函数，
  //   否则"覆盖某个服务"这种测试会假绿（scoped 里读到的还是老注册表）。
  const get = (name) => {
    calls.gets.push(name)
    return registry[name]
  }
  /**
   * 造一个作用域上下文。
   *
   * ★ `inject` 必须按 cordis 的真实语义来：**依赖齐了才回调，缺一个就一直等**。
   * 一次性 `get` 拿到 `undefined` 就当成"永远没有"，正是线上工作台静默失效的
   * 那个 bug（会话来源没装上 → 开关渲染 `null` → 面板没有入口），所以假 ctx
   * 也必须是"会等"的，否则测不出这个差别。
   */
  const makeScope = () => {
    const scope = {
      ...registry,
      get,
      effect: (disposer, label) => {
        calls.effects.push(label)
        const teardown = disposer()
        calls.effects.push(teardown)
      },
      inject(dependencies, callback) {
        calls.injected.push(dependencies)
        const resolveDependency = (name) => (name === 'remote.runs' ? registry.remote.runs : registry[name])
        const missing = dependencies.some((name) => resolveDependency(name) === undefined)
        if (missing) return Promise.resolve(undefined)
        return Promise.resolve(callback(scope))
      },
    }
    return scope
  }
  /**
   * 根上下文的 `effect` / `provide`。
   *
   * ★ `provide` 是工作台把 `devtoolsWorkbench` 交给兄弟插件的唯一入口；没有它
   *   `apply()` 会直接抛（"ctx.effect is not a function"），整个插件不加载。
   */
  const ctx = {
    get,
    inject: (dependencies, callback) => makeScope().inject(dependencies, callback),
    effect: (disposer, label) => {
      calls.effects.push(label)
      calls.effects.push(disposer())
    },
    provide: (name, value) => {
      calls.provided.push({ name, value })
      registry[name] = value
      return () => {
        delete registry[name]
      }
    },
  }
  return { ctx, calls, locale, registry }
}

test('bundle banner 的 id 是发布包名，factory 交出 name / inject / apply', () => {
  const { id, exports } = loadBundle()
  assert.equal(id, '@zhangzhian/dsh-ide-workbench', 'bundle id 必须等于包名')
  assert.equal(exports.name, 'dsh-ide-workbench')
  assert.deepEqual(exports.inject, ['remote'])
  assert.equal(typeof exports.apply, 'function')
})

test('★ 只 require 了种子模块（漏一个裸 require 就是浏览器里的白屏）', () => {
  const { required } = loadBundle()
  assert.deepEqual([...new Set(required)].sort(), [
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-slots',
    'react',
    'react-dom',
    'react-dom/client',
    'react/jsx-runtime',
  ])
})

test('★ apply() 挂上了 body 层、注册了标题栏开关和样式', async () => {
  const { exports } = loadBundle()
  const { ctx, calls, locale } = fakeContext()
  const before = body.children.length
  // DSH 0.3 的浏览器 Config 字段是 `{ get() }` 引用，不是裸数字。
  const ref = (value) => ({ get: () => value })
  await exports.apply(ctx, {
    defaultHeight: ref(300),
    minHeight: ref(140),
    conversationMinHeight: ref(300),
  })

  // ① body 层宿主真的插进去了（面板不在任何槽里，靠这一层）。
  assert.equal(body.children.length, before + 1, '没有 body 层宿主 —— 面板永远不会出现')
  const host = body.children.at(-1)
  assert.equal(host.className, 'dsh-wb-host')
  assert.equal(host.attr('data-dsh-workbench-host'), '')

  // ② 字典：宿主内置的 8 种语言都要有（中英 1 次 + 另外六种逐语言）。
  assert.equal(calls.locale.length, 7, '1 次 zh/en + 6 次单语言注册')
  for (const call of calls.locale) assert.equal(call.namespace, 'devtools-workbench')
  const dictionaries = Object.assign({}, ...calls.locale.map((call) => call.dictionaries))
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])

  // ③ 开关按钮注册进**会话标题栏的工具位**。
  const toggle = calls.slotsRegistered.find((entry) => entry.options.id === 'devtools-workbench.toggle')
  assert.ok(toggle !== undefined, '标题栏开关没注册 —— 底部工作台没有入口')
  assert.equal(typeof toggle.component, 'function')
  assert.ok(calls.slotsInjected.includes('conversation.session.header.utilities'))

  // ③b ★ 右栏「IDE」面板 —— 本包在右栏的**唯一引导入口**。
  //
  //   我们的 kind 是 `devtools-panel`，**不能**再接管平台的 `files`：
  //   那个 kind 是 DSH 自带的「文件」页签，接管它会把右栏里的文件入口一起顶掉。
  //   04 起多了一条 **compat alias**（kind=devtools-git，无 guide）——
  //   老会话的旧页签在迁移跑之前先渲染成同一个面板，不会闪孤儿文案（D-B2-1）。
  const panelType = calls.tabTypes.find((type) => type.kind === 'devtools-panel')
  assert.ok(panelType !== undefined, '没有注册「IDE」面板的页签类型')
  assert.equal(
    calls.tabTypes.some((type) => type.kind === 'files'),
    false,
    '不许再注册 kind=files —— 会把 DSH 自带的「文件」页签顶掉',
  )
  assert.equal(panelType.id, 'devtools-panel')
  assert.equal(panelType.priority, 'extension')
  assert.equal(panelType.keepMounted, true, '切到终端页签再切回来时面板正文不能卸载（状态保留）')
  assert.equal(panelType.title(''), 'IDE')
  assert.equal(panelType.guide.length, 1, '引导列表只留一张卡（alias 不许出现在引导里）')
  assert.equal(panelType.guide[0].id, 'devtools-panel')
  assert.equal(panelType.guide[0].title(), 'IDE')
  assert.equal(typeof panelType.guide[0].icon, 'function', '引导卡要用 DSH Remote 品牌标，而不是默认立方体占位')
  // 引导卡图标是**固定配色**的品牌美术图（平台自带的文件夹/地球也是彩色的）：
  // 不能再走 currentColor，否则它会跟着卡片文字变成黑色 —— 用户报过这个问题。
  const { createElement } = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const brandMarkup = renderToStaticMarkup(createElement(panelType.guide[0].icon, { size: 22 }))
  assert.match(brandMarkup, /#8b7bff/i, '品牌标少了站点 favicon 的浅靛紫渐变起点')
  assert.match(brandMarkup, /#6e56f8/i, '品牌标少了站点 favicon 的靛紫渐变终点')
  assert.doesNotMatch(brandMarkup, /currentColor/, '引导卡品牌标不能再用 currentColor（会渲染成黑色）')

  // ③b·2 compat alias：旧 `devtools-git` / `devtools-dev` kind 被接住，但**没有 guide 卡**
  //（06 起旧「开发」页签也退役，改成固定运行页的 alias）。
  const gitCompat = calls.tabTypes.find((type) => type.kind === 'devtools-git')
  assert.ok(gitCompat !== undefined, '旧 devtools-git 页签没有 alias 会显示「这类内容还没有可用的查看方式」')
  assert.equal(gitCompat.id, 'devtools-panel-git-compat')
  assert.deepEqual(gitCompat.guide, [], 'alias 绝不能出现在引导列表里 —— PASS 口径是"旧页签不再作为独立入口"')
  assert.equal(gitCompat.title(''), 'IDE')
  const devCompat = calls.tabTypes.find((type) => type.kind === 'devtools-dev')
  assert.ok(devCompat !== undefined, '06 退役旧「开发」页签后没有 alias → 老会话先闪孤儿文案')
  assert.equal(devCompat.id, 'devtools-panel-dev-compat')
  assert.deepEqual(devCompat.guide, [], '旧「开发」也不能作为独立引导入口出现')
  assert.equal(devCompat.title(''), 'IDE')

  // ③c 标题派发槽：页签条标题跟着语言实时算（打开时写进持久化布局的旧标题靠它刷新）。
  const titleSeat = calls.slotsRegistered.find(
    (entry) => entry.options.name === 'sidebar.right.pane.tab.title' && entry.options.key === 'devtools-panel',
  )
  assert.ok(titleSeat !== undefined, '没有标题派发槽 → 切语言后页签条标题不会更新')
  assert.equal(titleSeat.options.locale, 'devtools-workbench')
  // 页签条和引导卡是两条注册路径：标题组件也必须带品牌标（否则页签上只有文字，
  // 旁边的「文件」「浏览器」都有图标，看起来就是少了一块）。
  const titleMarkup = renderToStaticMarkup(createElement(titleSeat.component))
  assert.match(titleMarkup, /#6e56f8/i, '页签标题里的品牌标没有用品牌渐变')
  assert.doesNotMatch(titleMarkup, /currentColor/, '页签标题里的品牌标不能是 currentColor')
  assert.match(titleMarkup, /IDE/, '页签标题的文案丢了')
  // compat alias 也要有标题派发（旧「Git」标题同样要显示成「IDE」）。
  const compatTitle = calls.slotsRegistered.find(
    (entry) => entry.options.name === 'sidebar.right.pane.tab.title' && entry.options.key === 'devtools-panel-git-compat',
  )
  assert.ok(compatTitle !== undefined, 'compat alias 没有标题派发 —— 旧会话页签条会一直显示「Git」')

  // ③d 正文注册：主面板声明贡献方用的会话级子槽；alias 不声明（平台拒绝重复声明）。
  const bodyRegistration = calls.slotsRegistered.find(
    (entry) => entry.options.name === 'sidebar.right.pane.tab' && entry.options.key === 'devtools-panel',
  )
  assert.ok(bodyRegistration !== undefined, '没有注册开发面板正文 —— 点开页签是空的')
  assert.equal(bodyRegistration.options.locale, 'devtools-workbench')
  assert.deepEqual(
    bodyRegistration.options.children,
    {
      // 贡献方靠这个会话级子槽把内容页挂进来；scope 必须是 session（面板按会话）。
      'devtools.panel.pane': { kind: 'list', scope: 'session' },
      // 票 05：rail 页角标是第二个子槽（keyed by 页 id；inline 使锚点渲染成 span，
      // 因为角标画在 <button> 里）。旧贡献方不注册它 = 没有角标，旧行为不变。
      'devtools.panel.badge': { kind: 'keyed', scope: 'session', inline: true },
    },
    '两个子槽都由主面板声明：正文页 + rail 角标',
  )
  for (const aliasId of ['devtools-panel-git-compat', 'devtools-panel-dev-compat']) {
    const compatBody = calls.slotsRegistered.find(
      (entry) => entry.options.name === 'sidebar.right.pane.tab' && entry.options.key === aliasId,
    )
    assert.ok(compatBody !== undefined, `${aliasId} 没有正文 = 旧会话打开是空面板`)
    assert.equal(compatBody.options.children, undefined, '子槽只能由一个父条目声明（平台会抛 already declared）')
  }
  assert.ok(
    calls.slotsInjected.includes('sidebar.right.pane.tab'),
    '必须等右栏正文槽声明后再挂正文（inject 不是 register）',
  )
  assert.ok(calls.effects.some((entry) => entry === 'dsh-devtools-workbench: dev panel runtime'))

  // ④ 样式装了、会话来源接上了。
  assert.ok(calls.effects.some((entry) => entry === 'dsh-devtools-workbench: styles'))
  assert.ok(calls.effects.some((entry) => entry === 'dsh-devtools-workbench: session source'))

  // ⑤ 可选服务靠动态 inject 等，不是一次性 get。
  assert.ok(calls.gets.includes('webTerminals'))
  assert.ok(
    calls.injected.some((list) => list.includes('sidebarRight')),
    '会话来源必须用 inject(["sidebarRight"]) 等它出现 —— 一次性 get 在平台插件晚于我们加载时会拿到 undefined，开关就再也不渲染了',
  )
  assert.ok(
    !calls.gets.includes('sidebarRight'),
    '不能再用 ctx.get("sidebarRight")：那是一次性读取，晚到的服务会被当成"永远没有"',
  )

  // ⑥ 8 种语言的键集合一致（漏一条就是切语言时冒出中文/空白）。
  const { zh, en } = dictionaries
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const language of ['ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    assert.deepEqual(Object.keys(dictionaries[language]).sort(), Object.keys(zh).sort(), `${language} 的键集与 zh 对不上`)
  }
  const translate = locale.bind('devtools-workbench')
  for (const [key, value] of Object.entries(zh)) assert.equal(translate(key), value, `zh.${key} 取不到`)
  locale.active = 'de'
  for (const [key, value] of Object.entries(dictionaries.de)) assert.equal(translate(key), value, `de.${key} 取不到`)
})

test('★ 缺 `webTerminals` / `sidebarRight` 时 apply 不能抛（两个都是可选能力）', async () => {
  const { exports } = loadBundle()
  // 只留 `slots` / `locale`：终端服务和会话来源都拿不到。
  const { ctx, calls } = fakeContext({ webTerminals: undefined, sidebarRight: undefined })
  await assert.doesNotReject(async () => {
    await exports.apply(ctx, {})
  }, '没有终端服务时整个插件必须还能加载 —— 否则用户装了工作台却什么都得不到')
  // 降级路径也要把面板挂上（只是终端页签会显示提示）。
  assert.ok(calls.slotsRegistered.some((entry) => entry.options.id === 'devtools-workbench.toggle'))
  assert.ok(calls.effects.includes('dsh-devtools-workbench: body layer'))
  assert.ok(!calls.effects.includes('dsh-devtools-workbench: session source'), '没有 sidebarRight 时不该装会话来源')
})

test('★ 开关真的渲染得出来 —— 会话来源没接上时它是 `null`（线上"面板没入口"就是这么来的）', async () => {
  const { createElement } = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')

  // ① 依赖齐全：会话来源装上 → 开关渲染出一个按钮。
  const ok = loadBundle()
  const a = fakeContext()
  await ok.exports.apply(a.ctx, {})
  const toggleOf = (calls) => calls.slotsRegistered.find((entry) => entry.options.id === 'devtools-workbench.toggle').component
  const markup = renderToStaticMarkup(createElement(toggleOf(a.calls)))
  assert.match(markup, /dsh-wb-toggle/, '会话来源接上了，开关必须渲染出来')

  // ② 没有会话来源：开关是 `null`，标题栏上什么都没有 —— 这正是用户看到的
  //    "工作台没生效"。所以"来源接没接上"必须是测试守得住的事。
  const degraded = loadBundle()
  const b = fakeContext({ sidebarRight: undefined })
  await degraded.exports.apply(b.ctx, {})
  assert.equal(
    renderToStaticMarkup(createElement(toggleOf(b.calls))),
    '',
    '没有会话来源时开关是 null —— 面板因此没有任何入口',
  )
})

test('★ 旧「开发」页签（devtools-dev）：apply 时收进面板并激活运行页（票 06 退役）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext({
    openTabs: [{ tabId: 'tabDev', kind: 'devtools-dev', sessionId: 'sess-1', contentId: 'sidebar://devtools-dev' }],
  })
  await exports.apply(ctx, {})
  assert.deepEqual(calls.migration, ['close:tabDev', 'open:devtools-panel'], '先关旧页签再开面板（只走公开面）')
  assert.equal(
    localStorage.getItem('dsh.devtools.panel.active.sess-1'),
    'run',
    '旧「开发」→ 面板运行页（不是 Git/文件）',
  )
})

test('★ 旧 devtools-git 页签：apply 时用**公开导航面**收进开发面板（D-B2-1）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext({
    openTabs: [{ tabId: 'tabGit', kind: 'devtools-git', sessionId: 'sess-1', contentId: 'sidebar://devtools-git' }],
  })
  await exports.apply(ctx, {})

  assert.ok(
    calls.effects.includes('dsh-devtools-workbench: sidebar layout migration'),
    '没有装迁移执行器 —— 老会话的旧 Git 页签会永远留着',
  )
  assert.deepEqual(
    calls.migration,
    ['close:tabGit', 'open:devtools-panel'],
    '迁移动作只能是公开的 close/openTab（先关旧页签、再开面板，不留孤儿帧）',
  )
  assert.equal(
    localStorage.getItem('dsh.devtools.panel.active.sess-1'),
    'git',
    'active pane 写**我们自己的** key（dsh.devtools.panel.active.*），不碰平台私键',
  )
})

test('★ 迁移幂等：openTabs 里没有旧页签时一个动作都不发（订阅 inventory 不会打转）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext({ openTabs: [{ tabId: 'tabPanel', kind: 'devtools-panel', sessionId: 'sess-1', contentId: 'sidebar://devtools-panel' }] })
  await exports.apply(ctx, {})
  assert.deepEqual(calls.migration, [])
})

// ───────────────────── 票 07：项目配置弹窗 ─────────────────────

test('★ 工作区右键菜单「项目配置」：target=workspace、order=150、label 跟随语言', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx, {})
  const contribution = calls.menuContributions.find((entry) => entry.id === 'devtools-workbench.project-config')
  assert.ok(contribution, '没有注册项目配置菜单项 —— 用户找不到入口')
  assert.equal(contribution.target, 'workspace', '只对已注册工作区行出现；Ungrouped 行没有 workspace target')
  assert.equal(contribution.order, 150, 'order 必须落在「重命名」(100) 与「在文件夹显示」(200) 之间')
  const actions = contribution.resolve({ workspaceId: 'w1', path: '/work/shop', displayTitle: 'shop' }, new AbortController().signal)
  assert.deepEqual(actions.map((action) => action.id), ['open'])
  assert.equal(typeof actions[0].run, 'function')
  // B7-04：菜单项带图标 key（平台 `contextMenu.icon` keyed 槽据此渲染齿轮）。
  assert.deepEqual(actions[0].icon, { key: exports.PROJECT_CONFIG_ICON_KEY })
  assert.equal(exports.PROJECT_CONFIG_ICON_KEY, 'devtools-workbench.settings')
  // 图标槽真的注册了（keyed inline）：没有它菜单项只有文字、没有齿轮。
  const iconRegistration = calls.slotsRegistered.find(
    (entry) => entry.options.name === 'contextMenu.icon' && entry.options.key === exports.PROJECT_CONFIG_ICON_KEY,
  )
  assert.ok(iconRegistration, '没有注册 contextMenu.icon 槽 —— 菜单项不会有图标')
  assert.equal(typeof iconRegistration.component, 'function')
  // ★ B7 真机事故守卫：`contextMenu.icon` 是平台声明的 **子槽**，必须经
  //   `slots.inject(...)` 注册。直接 `slots.register` 在父槽尚未声明时会抛错，
  //   而 client apply 一旦抛错，后面所有注册（开发面板 tab、引导卡）全部消失。
  //   fake ctx 不校验槽是否声明，所以用「注入记录」把写法钉死。
  assert.ok(
    calls.slotsInjected.includes('contextMenu.icon'),
    'contextMenu.icon 必须经 slots.inject(...) 注册（直接 register 会打断 client apply）',
  )
})

test('★ 菜单点击：**无会话**工作区也能打开项目配置（B7-04 workspace 模式）', async () => {
  const { exports } = loadBundle()
  // 没有任何会话（sessionsItems 空）—— 旧实现会弹「这个工作区还没有会话」。
  const { ctx, calls } = fakeContext({ sessionsItems: [] })
  await exports.apply(ctx, {})
  const contribution = calls.menuContributions.find((entry) => entry.id === 'devtools-workbench.project-config')
  const [action] = contribution.resolve({ workspaceId: 'w1', path: '/work/shop', displayTitle: 'shop' }, new AbortController().signal)
  action.run()
  assert.deepEqual(
    exports.projectConfigSnapshot().target,
    { workspacePath: '/work/shop', workspaceTitle: 'shop' },
    'workspace 模式：不需要 sessionId，直接用工作区根',
  )
  assert.deepEqual(calls.notices, [], '无会话不该再报错（B7-04 删掉的路径）')
  exports.closeProjectConfig()
})

test('★ 菜单点击：有会话时同样走 workspace 模式（不再反解 session）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext({
    sessionsItems: [
      { sessionId: 's-other', cwd: '/work/other' },
      { sessionId: 's-shop', cwd: '/work/shop' },
    ],
  })
  await exports.apply(ctx, {})
  const contribution = calls.menuContributions.find((entry) => entry.id === 'devtools-workbench.project-config')
  const [action] = contribution.resolve({ workspaceId: 'w1', path: '/work/shop', displayTitle: 'shop' }, new AbortController().signal)
  action.run()
  assert.deepEqual(exports.projectConfigSnapshot().target, { workspacePath: '/work/shop', workspaceTitle: 'shop' })
  assert.equal(exports.projectConfigSnapshot().target.sessionId, undefined, '工作区菜单不走 session 作用域')
  exports.closeProjectConfig()
})

test('★ overlay 槽：项目配置弹窗常驻注册（关闭时返回 null，空挂载零成本）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx, {})
  const overlay = calls.slotsRegistered.find((entry) => entry.options.name === 'shell.overlay' && entry.options.id === 'devtools.project-config')
  assert.ok(overlay, '没有注册 `shell.overlay` 入口 —— 菜单点了也没地方画弹窗')
  assert.equal(typeof overlay.component, 'function')
})

test('★ 分组注册面：workbench 提供 devtoolsProjectConfigGroups（语言插件客户端半注册 Java 分组）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx, {})
  const provided = calls.provided.find((entry) => entry.name === 'devtoolsProjectConfigGroups')
  assert.ok(provided, '没有 provide 分组注册面 —— runs 客户端注册的 Java 分组会找不到落点')
  const registry = provided.value
  assert.equal(typeof registry.register, 'function')
  assert.equal(typeof registry.list, 'function')
  assert.equal(typeof registry.subscribe, 'function')
  const off = registry.register({ languageId: 'java', label: 'Java', toolchains: ['jdk', 'maven'], env: true, runDefaults: true })
  assert.deepEqual(registry.list().map((group) => group.languageId), ['java'])
  assert.deepEqual(registry.list()[0].toolchains, ['jdk', 'maven'])
  off()
  assert.deepEqual(registry.list(), [])
})

// ───────────────────── 票 03：开发上下文 / 工具动作 / reveal ─────────────────────

test('★ devtoolsWorkbench 服务带会话上下文、工具动作与 reveal（票 03 的公开面）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx, {})

  const provided = calls.provided.find((entry) => entry.name === 'devtoolsWorkbench')
  assert.ok(provided, '没有 provide devtoolsWorkbench —— 兄弟插件看不到任何契约')
  const service = provided.value

  // 页签注册表的老成员还在（04/05 之前就有的贡献方不能被打断）。
  for (const method of ['registerPane', 'openPane', 'listPanes', 'reveal']) {
    assert.equal(typeof service[method], 'function', `服务缺 ${method}`)
  }
  // 票 03 新增：上下文读写 + 工具动作注册表。
  for (const method of [
    'snapshot',
    'subscribe',
    'update',
    'selectWorkspace',
    'selectModule',
    'selectRunConfig',
    'selectRun',
    'setActiveFile',
    'clearRun',
    'registerToolAction',
    'listToolActions',
    'subscribeToolActions',
    'invokeToolAction',
  ]) {
    assert.equal(typeof service[method], 'function', `服务缺 ${method}（票 03 契约）`)
  }

  // 上下文按会话可读写（真实 apply 出来的服务对象，不是模块函数直调）。
  service.update('sess-1', { workspacePath: '/work/shop', runId: 'run-1' })
  assert.deepEqual(service.snapshot('sess-1'), { workspacePath: '/work/shop', runId: 'run-1' })
  assert.deepEqual(service.snapshot('sess-2'), {}, '会话之间不串')
})

// ───────────────── 票 04 / W7：IDE 配置的节由 catalog 按 kind 生成 ─────────────────

/**
 * 等 catalog 的异步读取落地（apply 不 await 它）。
 * @returns 一个宏任务之后的 promise。
 */
function flushCatalog() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test('★ IDE 配置：apply() 按 catalog 注册节（toolchain.<kind> / 域高级节）；不再注册兜底提供者页或 v1 语言服务节', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx, {})
  await flushCatalog()

  const ids = calls.ideConfigGroups.map((group) => group.id).sort()
  assert.deepEqual(
    ids,
    ['domain.java.advanced', 'toolchain.jdk', 'toolchain.maven'],
    'catalog 里的每个 kind 各一节 + 每个域一个高级节；语言服务只归各语言页',
  )
  assert.equal(ids.includes('environment'), false, '旧「环境与工具链」整页组必须退场')
  assert.equal(ids.includes('language-services'), false, '旧「语言服务」整页组必须退场')
  assert.equal(ids.includes('provider-settings'), false, '全局「其它提供者与工具」兜底页不再出现在导航')
  assert.equal(ids.some((id) => id.startsWith('language-service.')), false, 'v1 语言服务节不再注册')

  const byId = new Map(calls.ideConfigGroups.map((group) => [group.id, group]))
  assert.equal(byId.get('toolchain.jdk').order, 10)
  assert.equal(byId.get('toolchain.jdk').domain.id, 'java', '域从 catalog 来（不猜包名）')
  assert.equal(byId.get('toolchain.maven').order, 20)
  assert.equal(byId.get('domain.java.advanced').order, 90)
  for (const group of calls.ideConfigGroups) {
    assert.equal(typeof group.translate, 'function', `${group.id} 节没带 translate —— 页面会显示 locale 键名`)
  }
  assert.ok(
    calls.effects.includes('dsh-devtools-workbench: ide config sections'),
    '节注册要挂进 effect（外壳卸载时能撤掉）',
  )
})

test('★ IDE 配置：节与面板 id 一一对应，工具链 / 高级面板都能独立 SSR', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx, {})
  await flushCatalog()

  const sectionIds = calls.ideConfigGroups.map((group) => group.id).sort()
  const panels = calls.slotsRegistered.filter((entry) => entry.options.name === 'ide.config.panel')
  assert.deepEqual(
    panels.map((entry) => entry.options.id).sort(),
    sectionIds,
    '面板 id 必须等于节 id（页面按节 id 取面板）',
  )
  for (const panel of panels) assert.equal(typeof panel.component, 'function')

  const { createElement } = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const panelOf = (id) => panels.find((entry) => entry.options.id === id)

  const environment = renderToStaticMarkup(createElement(panelOf('toolchain.jdk').component))
  assert.match(environment, /data-wb-env-settings/, '工具链节面板没有独立渲染出来')

  const advanced = renderToStaticMarkup(createElement(panelOf('domain.java.advanced').component))
  assert.match(advanced, /data-wb-advanced-settings/, '域级高级节面板没有独立渲染出来')
  assert.match(advanced, /data-wb-advanced-file="/, '高级面板要显示全局设置文件')

  assert.equal(panelOf('provider-settings'), undefined, '兜底提供者设置页与面板不再注册')
})

test('★ 旧「开发工具」里的两页不再注册（同一页不能在两个入口各有一份）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx, {})

  const tabs = calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.settings.tab')
  assert.deepEqual(tabs, [], '旧 devtools.settings.tab 注册必须删除，否则「开发工具」里同一页出现两次')
  assert.equal(
    calls.slotsInjected.includes('devtools.settings.tab'),
    false,
    '连 inject 都不该再有 —— 槽名留着会让后来的人以为这一页还归本包',
  )
})
