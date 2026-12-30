// **客户端 bundle 的装载冒烟测试** —— 真的把 `client/client.js` 执行一遍。
//
// ## 为什么值得写
//
// 客户端半的失败方式全是**静默**的：
//   · 少注册一个槽 → 界面上"这类内容还没有可用的查看方式"，一句错都不报；
//   · `$mount` 的贡献写错 → 整个 inject 回调中断，后面的注册全部不执行；
//   · bundle banner 的 id 和包名不一致 → 加载器永远等不到 factory。
//
// 编译期能挡住类型错误，挡不住这些。所以这里模拟 DSH 的模块加载器，
// 真的调一次 `apply()`，然后**断言平台收到了什么**。
//
// ## 模拟了什么
//
//   · `window.__ModuleLoader__.load({ id, factory })` —— 平台加载器的契约；
//   · `require` —— 只给平台种子表里的模块（bundle 里漏出别的裸 require 就是
//     浏览器里 `require is not a function`，那条由根仓库的 design-tokens 测试拦）；
//   · 一个记录调用的假 ctx（`remote.$mount` / `slots.register` / …）。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { bindingIssue, isWebBindingAllowed, normalizeBinding, overlappingBindings, resolveShortcutDefault } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import { installDom } from './dom.mjs'

const domHarness = installDom()

const require_ = createRequire(import.meta.url)
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * ★ 先确认 bundle 不是**过期**的。
 *
 * 这个测试读的是 `client/client.js`（`tsdown` 的产物），不是源码。改了源码没重新
 * 构建的话，测试会对着**旧 bundle** 断言 —— 要么假绿（新注册的东西测不到），
 * 要么假红（已经删掉的东西还在）。
 *
 * 不加这道闸，最典型的翻车是："加了新槽 → 测试说没注册 → 跑去改源码 → 其实是没构建"。
 */
test.before(() => {
  const bundle = statSync(fileURLToPath(bundlePath))
  const newest = newestSource()
  assert.ok(
    bundle.mtimeMs >= newest.mtimeMs,
    `client/client.js 比源码旧（${new Date(bundle.mtimeMs).toISOString()} < ${new Date(newest.mtimeMs).toISOString()}，` +
      `最新源码是 ${newest.path}）—— 先跑 pnpm build，否则测的是旧 bundle`,
  )
})

/**
 * 找出 `src/` 下最新的源文件。
 *
 * @returns `{ path, mtimeMs }`。
 */
function newestSource() {
  let best = { path: '', mtimeMs: 0 }
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const info = statSync(full)
      if (info.mtimeMs > best.mtimeMs) best = { path: full, mtimeMs: info.mtimeMs }
    }
  }
  walk(join(packageRoot, 'src'))
  return best
}

/** 平台在运行时提供的种子模块。只有这 9 个能被 `require` 到。 */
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
 * 装载 bundle，返回它的导出。
 *
 * @returns `{ id, exports, required }`。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  const required = []
  let loaded

  const loader = {
    load(entry) {
      loaded = entry
    },
  }
  // bundle 的第一行就是 `window.__ModuleLoader__.load({...})`，所以先把它挂上。
  globalThis.window.__ModuleLoader__ = loader

  const stubRequire = (id) => {
    required.push(id)
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id} —— 浏览器里会 require 失败`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      // 只桩掉我们真的用到的导出（Markdown 三件套 + 引导列表的文件插画 +
      // 「文件」设置页的只读标签）。
      return {
        MarkdownText: () => null,
        MarkdownDelegateProvider: ({ children }) => children,
        useMarkdownDelegate: () => ({}),
        GuideArtworkFiles: () => null,
        FileTypeIcon: () => null,
        Tag: ({ children }) => children,
        IconSearchOutlineRegular: () => null,
        IconCloseOutlineRegular: () => null,
        IconFollowsystemOutlineRegular: () => null,
        IconSparkleRegular: () => null,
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
 * 核心上下文成员：这些**永远**可读（它们不是服务）。
 *
 * 名字取自 cordis 的 `ReflectService.handler`：`isSpecialProperty` 放行的那些。
 */
const CORE_MEMBERS = new Set(['effect', 'get', 'set', 'inject', 'on', 'off', 'logger', 'plugin', 'scope', 'fiber', 'reflect', 'root', 'then'])

/**
 * 给假 `scoped` 装上**cordis 的 inject 门**。
 *
 * ## 为什么非要有这个门
 *
 * 普通的假对象读任何键都返回 `undefined`，于是 `scoped.remote.git`（**没写进
 * inject 列表**）在测试里安安静静地拿到 `undefined`，而线上 cordis 会抛：
 *
 * ```
 * cannot get property "git" without inject
 * ```
 *
 * 它抛在 **inject 回调里** —— 回调被整个中断，后面所有注册（样式、页签类型、
 * 页签正文、内容区页签能力…）全部不执行。界面上只表现为「这个插件没生效」，
 * 而且**一点错误信息都没有**（浏览器的 error / unhandledrejection 都收不到）。
 *
 * 这正是线上真实发生过的故障，所以测试必须把同一个门装上：让"读了没 inject
 * 的服务"在 `pnpm test` 里就炸，而不是等到用户重启 dsh 才发现。
 *
 * @param dependencies - `inject` 的依赖列表（允许读的服务键）。
 * @param inner - 门后面真正的对象。
 * @returns 带门的代理；`remote` 自己也是一个带门的代理（只放行被 inject 的命名空间）。
 */
function gate(dependencies, inner) {
  const allowed = new Set(dependencies.map((name) => name.split('.')[0]))
  const namespaces = new Set(dependencies.filter((name) => name.includes('.')).map((name) => name.split('.')[1]))
  const gatedRemote = new Proxy(inner.remote, {
    get(target, property) {
      if (typeof property === 'symbol' || property === '$mount') return Reflect.get(target, property)
      if (!namespaces.has(property)) throw new Error(`cannot get property "${String(property)}" without inject`)
      return Reflect.get(target, property)
    },
  })
  return new Proxy(inner, {
    get(target, property) {
      if (typeof property === 'symbol' || CORE_MEMBERS.has(property)) return Reflect.get(target, property)
      if (!allowed.has(property)) throw new Error(`cannot get property "${String(property)}" without inject`)
      if (property === 'remote') return gatedRemote
      return Reflect.get(target, property)
    },
  })
}

/**
 * 造一个记录调用的假客户端 ctx。
 *
 * @param options - `{ gate, shortcuts, remote }`。`gate` 打开 inject 门；`shortcuts`
 *   塞一份记录 `register()` 调用的替身，用来抓插件真正声明的默认键位；`remote`
 *   往假 Remote 上补命名空间（例如 0.3 的 `desktopFiles` / 旧 `session`）。
 * @returns `{ ctx, calls, locale }`。
 */
function fakeContext(options = {}) {
  const calls = {
    mount: [],
    locale: [],
    effects: [],
    provides: [],
    tabTypes: [],
    slotsInjected: [],
    slotsRegistered: [],
    injected: [],
    gets: [],
    workbenchPanes: [],
    ideConfigGroups: [],
    contextMenus: [],
    notifications: [],
    openResources: [],
    retained: [],
    released: [],
  }
  /** 平台 `contextMenus` 服务的假实现（记录注册贡献与通知）。 */
  const contextMenus = {
    register(contribution) {
      calls.contextMenus.push(contribution)
      return () => undefined
    },
    notify(text, success) {
      calls.notifications.push({ text, success })
    },
  }
  /** `ctx.sessions` 的假实现：记住 retain/release，eventSource 不推送事件。 */
  const sessions = {
    retain(target, options) {
      calls.retained.push({ target, options })
      const eventSource = {
        getSnapshot: () => ({ revision: 0, entries: [], hasMore: false }),
        subscribe: () => () => undefined,
      }
      const binding = { eventSource, session: {} }
      return {
        ready: Promise.resolve(binding),
        binding,
        release() {
          calls.released.push(target)
        },
      }
    },
  }
  const remote = {
    $mount: async (contribution) => {
      calls.mount.push(contribution)
    },
    // 宿主的读面（`dsh-api-workspace-files` 用 `$mount` 挂出来的命名空间）。
    // ★ 键在 `remote.` 下面 —— 写错成 `ctx.get('workspaceFiles')` 会永远拿到
    //   `undefined`，界面上一句"读面不可用"，看着像对方没加载。
    workspaceFiles: {
      list: async () => ({ ok: true, value: { entries: [], truncated: false } }),
      stat: async () => ({ ok: true, value: { absolutePath: '/ws', version: 'v1', size: 0 } }),
      readText: async () => ({ ok: true, value: { text: '', eof: true } }),
      readBytes: async () => ({ ok: true, value: { bytes: new Uint8Array(), eof: true } }),
      changes: async function* () {},
    },
    devtoolsFiles: {
      effectiveConfig: async () => ({ ok: true, value: {} }),
      writeText: async () => ({ ok: true, value: {} }),
      createEntry: async () => ({ ok: true, value: {} }),
      renameEntry: async () => ({ ok: true, value: {} }),
      removeEntries: async () => ({ ok: true, value: {} }),
      listHistory: async () => ({ ok: true, value: { path: '', entries: [] } }),
      readHistory: async () => ({ ok: true, value: {} }),
      restoreHistory: async () => ({ ok: true, value: {} }),
      inlineAssistStatus: async () => ({ ok: true, value: { enabled: true, available: true } }),
      inlineAssist: async () => ({ ok: true, value: { ok: false, code: 'no-model' } }),
    },
    ...(options.remote ?? {}),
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
  const sidebarRightTabs = {
    register(definition) {
      calls.tabTypes.push(definition)
      return () => undefined
    },
  }
  /**
   * 底部工作台的服务面（workbench 在根上下文上 `provide('devtoolsWorkbench', …)`）。
   *
   * 本包只用到 `registerPane`：把调用记进 `calls.workbenchPanes`，用来断言
   * `＋` 菜单真的收到了「问题」页（id / order / title thunk / 组件）。
   */
  const workbench = {
    registerPane(pane) {
      calls.workbenchPanes.push(pane)
      return () => undefined
    },
  }
  /**
   * `ctx.ideConfig` 的假登记面（票 10）。
   *
   * `installFilesIdeConfig` 会把两个组交到这里；返回值必须是可调用的注销闭包
   * —— 真 cordis 的 `ctx.effect` 会收下它。
   */
  const ideConfig = {
    register(group) {
      calls.ideConfigGroups.push(group)
      return () => undefined
    },
  }
  const locale = {
    /** 假装的当前语言。 */
    active: 'zh',
    /** 已注册的字典。 */
    dictionaries: {},
    /**
     * 平台的 `LocaleRuntime.bind(namespace)` 返回一个翻译函数 ——
     * `installLocale()` 就是靠它把 `t()` 绑上去的（见 locale/index.ts）。
     */
    bind(namespace) {
      return (key, params) => {
        const dictionary = this.dictionaries[namespace] ?? {}
        const template = (dictionary[this.active] ?? {})[key] ?? key
        if (params === undefined) return template
        return template.replace(/\{(\w+)\}/g, (_match, name) => String(params[name] ?? ''))
      }
    },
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
  /**
   * 按 cordis 的服务键解析依赖（`remote.workspaceFiles` 这类带点的键要走 remote）。
   *
   * @param name - 服务键。
   * @returns 服务；缺席时为 `undefined`。
   */
  const resolveDependency = (name) => {
    if (name === 'shortcuts') return options.shortcuts
    if (name === 'sessions') return sessions
    if (name === 'contextMenus') return contextMenus
    // 工作台服务（可选）：测试里永远在场，否则「问题」页的注册分支走不到。
    if (name === 'devtoolsWorkbench') return workbench
    // 「IDE 配置」外壳提供的组登记面（票 10）。
    if (name === 'ideConfig') return ideConfig
    const dot = name.indexOf('.')
    if (dot === -1) return name === 'remote' ? remote : undefined
    if (name.slice(0, dot) !== 'remote') return undefined
    return remote[name.slice(dot + 1)]
  }
  const ctx = {
    remote,
    get: (name) => {
      calls.gets.push(name)
      return undefined
    },
    // 根上下文上的 `effect` / `provide`：搜索数据源注册表要挂到根上下文
    // （兄弟插件用 `ctx.inject(['devtoolsSearch'])` 等它）。这里和真的 cordis 一样
    // 立刻跑一次 effect，并记录 provide 的键值（attach 返回卸载函数）。
    effect: (disposer, label) => {
      calls.effects.push(label)
      const teardown = disposer()
      calls.effects.push(teardown)
    },
    provide: (key, value) => {
      calls.provides.push({ key, value })
      return () => undefined
    },
    inject(dependencies, callback) {
      calls.injectedDependencies = dependencies
      const inner = {
        remote,
        shortcuts: options.shortcuts,
        sessions,
        contextMenus,
        slots,
        sidebarRightTabs,
        devtoolsWorkbench: workbench,
        ideConfig,
        sidebarRight: {
          openResource: (address) => {
            calls.openResources.push(address)
          },
          isFullscreen: () => false,
          /*
           * "屏幕上正在显示的会话"。真实服务上是一个 `ObservableSnapshot`；
           * apply() 里用它驱动**编辑器组**的会话（和右栏面板的挂载生命周期无关），
           * 所以这里必须给一个能 `getSnapshot` / `subscribe` 的替身。
           */
          mounted: {
            getSnapshot: () => 'session-fixture',
            subscribe: () => () => undefined,
          },
        },
        locale,
        effect: (disposer, label) => {
          calls.effects.push(label)
          // 真的跑一次：`installStyles` / `installTabMarker` 里的模块级副作用
          // 必须在这里就暴露出来（它们在浏览器里也是安装时跑的）。
          const teardown = disposer()
          calls.effects.push(teardown)
        },
        /**
         * 作用域里的动态 inject。
         *
         * ★ 语义要和 cordis 一致：**依赖齐了才回调，缺一个就一直等**。
         * 一次性 `get` 在服务还没就位时拿到 `undefined` 就当成"永远没有"，
         * 正是线上"读面不可用 / 开关不出现"那类静默失效的根。
         */
        inject(dependencies2, callback2) {
          calls.injected.push(dependencies2)
          const missing = dependencies2.some((name) => resolveDependency(name) === undefined)
          if (missing) return Promise.resolve(undefined)
          return Promise.resolve(callback2(inner))
        },
      }
      return Promise.resolve(callback(options.gate === true ? gate(dependencies, inner) : inner))
    },
  }
  return { ctx, calls, locale }
}

test('★ inject 门：回调里读一个没写进 inject 列表的服务必须在测试里就炸（线上是静默失效）', async () => {
  const { exports } = loadBundle()
  const { ctx } = fakeContext({ gate: true })

  // 只要回调里读了 `scoped.remote.git` 之类没 inject 的键，这里就会抛 ——
  // 而这个抛会**中断整个回调**，界面上静默缺一大块。
  await assert.doesNotReject(
    () => exports.apply(ctx),
    'inject 回调里不能读没写进 inject 列表的服务（可选服务一律走 ctx.get）',
  )
})

test('★ host desktop 接线：0.3 用 remote.desktopFiles，缺旧方法的 session 不安装', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext({
    remote: {
      desktopFiles: {
        canOpen: async () => ({ ok: true, value: true }),
        open: async () => ({ ok: true }),
      },
      // DSH 0.3 仍有 remote.session（其它方法还在），但没有旧的两个桌面打开方法。
      session: {},
    },
  })
  await assert.doesNotReject(() => exports.apply(ctx))
  assert.ok(
    calls.injected.some((list) => list.includes('remote.desktopFiles')),
    '没有动态 inject remote.desktopFiles —— DSH 0.3 的「在应用中打开」永远不会出现',
  )
  assert.ok(
    calls.effects.includes('dsh-devtools-files: host desktop (desktopFiles)'),
    '0.3 的 desktopFiles 能力面没有安装 —— 菜单项永远不出现',
  )
  assert.ok(
    !calls.effects.includes('dsh-devtools-files: host desktop (session)'),
    '0.3 的 session 缺旧方法 —— 不能把它当能力面安装（否则 FilesPane 渲染崩溃、文件图标消失）',
  )
})

test('★ host desktop 接线：0.2 只有 remote.session 时继续安装旧能力面', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext({
    remote: {
      session: {
        canOpenWorkspacePath: async () => ({ ok: true, value: true }),
        openWorkspacePath: async () => ({ ok: true }),
      },
    },
  })
  await exports.apply(ctx)
  assert.ok(
    calls.effects.includes('dsh-devtools-files: host desktop (session)'),
    '旧版 session 的两个方法都在时必须继续安装',
  )
  assert.ok(
    !calls.effects.includes('dsh-devtools-files: host desktop (desktopFiles)'),
    '0.2 没有 desktopFiles 时不该走新分支',
  )
})

test('bundle banner 的 id 是发布包名，factory 交出 name / inject / apply', () => {
  const { id, exports } = loadBundle()
  assert.equal(id, '@zhangzhian/dsh-ide-files', 'bundle id 必须等于包名，否则加载器等不到 factory')
  assert.equal(exports.name, 'dsh-ide-files')
  assert.deepEqual(exports.inject, ['remote'], '静态 inject 只有 remote —— devtoolsFiles 是 $mount 动态建的')
  assert.equal(typeof exports.apply, 'function')
})

test('★ apply() 把该注册的东西都注册了（少一个就是界面上静默缺一块）', async () => {
  const { exports, required } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx)

  // ① Remote 贡献：包名 + 9 个方法（`workspaceRoot` 是客户端拿绝对根的唯一途径）。
  assert.equal(calls.mount.length, 1, 'apply 应该挂且只挂一个 Remote 贡献')
  const contribution = calls.mount[0]
  assert.equal(contribution.package, 'dsh-ide-files')
  assert.deepEqual(
    contribution.descriptors.map((descriptor) => descriptor.method).sort(),
    [
      'createEntry',
      'effectiveConfig',
      'inlineAssist',
      'inlineAssistStatus',
      'listHistory',
      'readHistory',
      'removeEntries',
      'renameEntry',
      'restoreHistory',
      'workspaceRoot',
      'writeText',
    ],
  )

  // ② 字典：宿主内置的 8 种语言都要有，否则切语言时一半是空白。
  //    中英一次注册；另外六种语言逐语言注册（每种一个 effect）。
  assert.equal(calls.locale.length, 7, '1 次 zh/en + 6 次单语言注册')
  for (const call of calls.locale) assert.equal(call.namespace, 'devtools-files')
  const dictionary = Object.assign({}, ...calls.locale.map((call) => call.dictionaries))
  assert.deepEqual(Object.keys(dictionary).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])

  // ③ ★ 本包**不再注册任何右栏页签类型**（02-1）。
  //
  //    右栏唯一的开发入口由 `@zhangzhian/dsh-ide-workbench` 的面板壳以
  //    `priority:'extension'` 接管平台内置 `files` kind。文件包若也注册一条，注册表
  //    会在同 kind 同 band 上抛错（整个面板壳装不上），或者恢复成重复入口。
  assert.deepEqual(calls.tabTypes, [], '文件包不能再注册右栏页签 —— 入口收敛到开发面板壳')
  assert.ok(
    !calls.injectedDependencies.includes('sidebarRightTabs'),
    '不再用右栏页签注册表，inject 列表里就别留着它（少一个静态依赖）',
  )

  // ④ 槽：**开发面板的内容页** / 内容区页签能力 / **「IDE 配置」的组面板**。
  //
  //    开发面板子槽 `devtools.panel.pane` 由 workbench 的「开发」壳声明；壳不在的
  //    组合里 `slots.inject` 静默不执行 —— 文件包仍能独立加载。
  //    票 10：文件 / 键盘映射两页搬进「IDE 配置」，`ide.config.panel` 出现两次
  //    （id = 组 id）。旧 `devtools.settings.tab` 的注册与 inject 必须都没了 ——
  //    留着的话旧「开发工具」里会同时出现这两页（同一项两处可改）。
  assert.deepEqual(
    calls.slotsInjected.sort(),
    [
      'contextMenu.icon',
      'conversation.session.header.utilities',
      'conversation.view',
      'devtools.panel.pane',
      'ide.config.panel',
      'ide.config.panel',
      'shell.overlay',
    ],
    '槽的 inject 必须齐：少一条那一块就静默消失',
  )
  assert.deepEqual(
    calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.settings.tab'),
    [],
    '旧「开发工具」不再有文件 / 键盘映射页签',
  )
  const panels = calls.slotsRegistered.filter((entry) => entry.options.name === 'ide.config.panel')
  assert.deepEqual(
    panels.map((entry) => [entry.options.id, entry.options.order]),
    [
      ['files', 10],
      ['keymap', 20],
    ],
    '「文件」与「键盘映射」两个节面板都要注册：id 必须等于节 id，节内顺序 10 / 20',
  )
  for (const panel of panels) {
    assert.equal(typeof panel.component, 'function', `面板 ${String(panel.options.id)} 没交出组件`)
  }
  const panes = calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.panel.pane')
  const pane = panes.find((entry) => entry.options.id === 'files')
  assert.ok(pane !== undefined, '没有往开发面板注册文件页 —— 面板里没有文件树')
  assert.equal(pane.options.order, 10, '文件是默认页：order 10 排在 Git/Maven/运行之前')
  assert.equal(typeof pane.options.label, 'function', '页名由贡献方声明（aria-label/tooltip 用它）')
  assert.equal(pane.options.label(), '文件', '页名要走本包字典（跟随语言）')
  /*
   * ★ 用户要求 Problems 从右栏「开发」面板搬到**底部工作台**：右栏只留「文件」页，
   *   右侧 rail 的「问题」计数角标也一并删掉（底部页签不挂角标）。
   */
  assert.equal(
    panes.some((entry) => entry.options.id === 'problems'),
    false,
    'Problems 不该再注册进 devtools.panel.pane —— 它已经搬到底部工作台',
  )
  assert.equal(
    calls.slotsRegistered.some((entry) => entry.options.name === 'devtools.panel.badge'),
    false,
    '右栏 rail 的「问题」角标已删除，不该再有 devtools.panel.badge 注册',
  )
  assert.equal(
    calls.slotsInjected.includes('devtools.panel.badge'),
    false,
    '角标子槽的 inject 也要删掉（注册已不存在，留着只是死代码）',
  )

  // ④a ★ 底部工作台收到「问题」页：`＋` 菜单里的一个页签（对齐 IDEA 的 Problems 工具窗）。
  //     id / order / 标题 thunk / 组件 / 图标一个都不能少 —— 少一个页签看不见或点不开。
  const workbenchPanes = calls.workbenchPanes.filter((entry) => entry.id === 'problems')
  assert.equal(workbenchPanes.length, 1, '底部工作台没有收到「问题」页 —— 诊断没有 UI 入口')
  const workbenchPane = workbenchPanes[0]
  assert.equal(workbenchPane.order, 96, '问题页排在运行 / 调试 / 构建 / 服务（91–95）之后')
  assert.equal(typeof workbenchPane.title, 'function', '页名必须是 thunk（切语言时重新取词）')
  assert.equal(workbenchPane.title(), '问题', '页名要走本包字典（跟随语言）')
  assert.equal(typeof workbenchPane.icon, 'function', '页签字形是组件（工作台按固定尺寸渲染）')
  assert.equal(typeof workbenchPane.Component, 'function', '页签正文组件没交出去')

  // ④b 平台文件页签的动作槽**不再注册**：接管 `files` 之后平台那棵树不渲染了，
  //     注册进去等于死代码（文件动作搬到了我们自己的面板头，见 FilesPanel）。
  assert.equal(
    calls.slotsRegistered.some((entry) => entry.options.name === 'sidebar.right.tab.files.actions'),
    false,
  )

  // ⑤ ★ VSCode 语义：**没点文件时内容区不该有文件页签**。
  //    所以 `conversation.view` 只交注册能力，不注册任何 view。
  const views = calls.slotsRegistered.filter((entry) => entry.options.name === 'conversation.view')
  assert.deepEqual(views, [], 'apply 时不该预注册任何 conversation.view —— 那是"点文件时才出现"的')

  // ⑥ 样式和斜体标记的副作用真的跑过（返回了卸载函数）。
  assert.ok(calls.effects.some((entry) => entry === 'dsh-devtools-files: styles'))
  assert.ok(calls.effects.some((entry) => entry === 'dsh-devtools-files: preview tab marker'))

  // ⑥b 搜索数据源注册表挂在**根上下文**：兄弟插件 `ctx.inject(['devtoolsSearch'])`
  //     才能往同一份注册表里加页签（没装本插件时它们只是永远收不到回调）。
  const searchRegistry = calls.provides.find((entry) => entry.key === 'devtoolsSearch')
  assert.ok(searchRegistry !== undefined, '没有在根上下文 provide devtoolsSearch —— 其它插件加不了搜索页签')
  const filesContributor = searchRegistry.value.contributors().find((entry) => entry.id === 'files')
  assert.ok(filesContributor !== undefined, '内置的 Files 数据源没有注册（Files 页签会是空的）')
  assert.equal(filesContributor.order, 20)
  assert.equal(filesContributor.inAll, 'always')

  // ⑦ 只 require 了种子模块。
  assert.deepEqual([...new Set(required)].sort(), [
    '@deepseek-ai/dsh-client-ui-primitives',
    'react',
    // `react-dom` 是 `createPortal` 来的（编辑器页签条右端的动作按钮要 portal 过去）。
    // 它也在平台的 9 个种子模块里，所以浏览器里 require 得到。
    'react-dom',
    // 票 06：位置选择列表要在 CodeMirror 的按键处理器里命令式挂载（那一刻没有
    // React 渲染上下文），所以直接 `createRoot`。`react-dom/client` 同样是平台
    // 9 个种子模块之一 —— 这里列的是「apply() 静态启用清单」，不是禁止清单。
    'react-dom/client',
    'react/jsx-runtime',
  ])
})

test('中英词典的键集合完全一致（漏一条就是切语言时冒出中文/空白）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls, locale } = fakeContext()
  await exports.apply(ctx)
  const dictionaries = Object.assign({}, ...calls.locale.map((call) => call.dictionaries))
  const { zh, en } = dictionaries
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(enKeys, zhKeys, 'en 和 zh 的键对不上')
  assert.ok(zhKeys.length > 80, `词典太小了（${String(zhKeys.length)} 条），是不是忘了导出`)
  // 新增的六种语言必须键集与中英一致、值都不为空。
  for (const language of ['ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    assert.deepEqual(Object.keys(dictionaries[language]).sort(), zhKeys, `${language} 的键集与 zh 对不上`)
    for (const [key, value] of Object.entries(dictionaries[language])) {
      assert.notEqual(value, '', `${language}.${key} 是空串`)
    }
  }
  // 值都不许是空串（空串会让按钮变成一个没字的方块）。
  for (const [key, value] of Object.entries(zh)) assert.notEqual(value, '', `zh.${key} 是空串`)
  for (const [key, value] of Object.entries(en)) assert.notEqual(value, '', `en.${key} 是空串`)

  // ★ 而且 `bind()` 出来的翻译函数真的取得到词 —— 键名或命名空间写错的话
  //   `t()` 会原样返回键名（界面上一堆 `tree.newFile`），这里提前抓住。
  const translate = locale.bind('devtools-files')
  for (const [key, value] of Object.entries(zh)) {
    assert.equal(translate(key), value, `zh.${key} 取不到（命名空间或键名不对）`)
  }
  locale.active = 'en'
  for (const [key, value] of Object.entries(en)) {
    assert.equal(translate(key), value, `en.${key} 取不到`)
  }
  locale.active = 'ja'
  for (const [key, value] of Object.entries(dictionaries.ja)) {
    assert.equal(translate(key), value, `ja.${key} 取不到（新语言没注册上？）`)
  }
})

test('★ G1a/G1b 接线：文件右键菜单、菜单图标、Follow 开关与动态 sessions/contextMenus', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx)

  // 可选服务都不能进静态 inject（否则缺服务时整个插件不加载）。
  assert.deepEqual(exports.inject, ['remote'])
  assert.ok(
    calls.injected.some((list) => list.includes('contextMenus')),
    '没有动态 inject contextMenus —— 右键「在 IDE 打开」永远不出现',
  )
  assert.ok(
    calls.injected.some((list) => list.includes('sessions')),
    '没有动态 inject sessions —— Follow 开关永远不可用',
  )

  // G1a：file target 菜单贡献 + contextMenu.icon 图标槽。
  const menu = calls.contextMenus.find((entry) => entry.id === 'devtools-files.open-in-ide')
  assert.ok(menu !== undefined, '没有注册 file target 的「在 IDE 打开」菜单贡献')
  assert.equal(menu.target, 'file')
  assert.equal(menu.order, 150)
  assert.equal(typeof menu.resolve, 'function')
  // 远端主机不提供动作（resolve 是 async，返回空数组）。
  const remoteActions = await menu.resolve(
    { sessionId: 'session-fixture', path: '/ws/a.ts', hostId: 'remote-host' },
    new AbortController().signal,
  )
  assert.deepEqual(remoteActions, [], '远端执行主机的文件不该提供「在 IDE 打开」')

  const icon = calls.slotsRegistered.find((entry) => entry.options.name === 'contextMenu.icon')
  assert.ok(icon !== undefined, '菜单图标没注册到 contextMenu.icon 子槽')
  assert.equal(icon.options.key, 'devtools-files.open-in-ide')
  assert.equal(typeof icon.component, 'function')

  // G1b：会话标题栏的 Follow 开关（默认关闭，未启用时不 retain 会话）。
  const toggle = calls.slotsRegistered.find(
    (entry) =>
      entry.options.name === 'conversation.session.header.utilities' &&
      entry.options.id === 'devtools-files.follow',
  )
  assert.ok(toggle !== undefined, 'Follow 开关没注册到会话标题栏 utilities 槽')
  assert.equal(toggle.options.order, 60)
  assert.equal(typeof toggle.component, 'function')
  assert.deepEqual(calls.retained, [], 'Follow 默认关闭，apply 时不该 retain 会话')

  // 兄弟插件的导航面保留 openAt/openLink，并新增走可见落点的 openResolved。
  const nav = calls.provides.find((entry) => entry.key === 'devtoolsFilesNav')
  assert.ok(nav !== undefined, '没有 provide devtoolsFilesNav')
  assert.equal(typeof nav.value.openAt, 'function')
  assert.equal(typeof nav.value.openLink, 'function')
  assert.equal(typeof nav.value.openResolved, 'function', '没有补全 openResolved —— 兄弟插件仍只能走不可见的 openAt')
})

test('★ 读面必须 inject `remote.workspaceFiles` —— 键写错或一次性 get 都会静默变成"读面不可用"', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx)

  assert.ok(
    calls.injected.some((list) => list.includes('remote.workspaceFiles')),
    '读面要动态 inject `remote.workspaceFiles`（宿主是用 $mount 挂在 remote.* 下面的）',
  )
  assert.ok(
    !calls.gets.includes('workspaceFiles'),
    '不能读 `workspaceFiles`：那个键不存在，只会永远拿到 undefined',
  )
  assert.ok(
    !calls.gets.includes('remote.workspaceFiles'),
    '不能一次性 get `remote.workspaceFiles`：它可能比我们晚加载，晚到就被当成"永远没有"',
  )
})

test('inject 列表里有 remote（少了它 apply 会直接抛 "cannot get property"）', () => {
  const { exports } = loadBundle()
  assert.ok(exports.inject.includes('remote'))
  // ★ 而且**不能**把 remote.devtoolsFiles 写进静态 inject —— 它是 $mount 才创建的，
  //   静态注入会永远等不到（死锁），表现为插件整个不加载。
  assert.ok(
    !exports.inject.includes('remote.devtoolsFiles'),
    'remote.devtoolsFiles 是动态服务，写进静态 inject 会死锁',
  )
})

test('★ 编辑器组的页签条真的打进 bundle 了（"组里的文件页签 + 关闭图标"）', () => {
  const source = readFileSync(bundlePath, 'utf8')
  for (const cls of [
    'dsh-files-group',
    'dsh-files-group-tabs',
    'dsh-files-group-tab',
    'dsh-files-group-tab-close',
    // ★ VSCode 布局（用户对照图："左边是打开的文件列表，右边是一些按钮"）：
    //   页签条这一行 = 可滚动的 tablist + 不参与伸缩的 actions 落点。
    'dsh-files-group-tablist',
    'dsh-files-group-actions',
    // ★ 溢出提示：原生滚动条做不到"悬停才出现"（实测表见 §10.16），自绘的那条必须真的在。
    'dsh-files-group-tablist-wrap',
    'dsh-files-group-scrollbar',
    'dsh-files-group-scrollbar-thumb',
    // ★ §10.17：分栏（两栏并排）与页签拖动排序。
    'dsh-files-group-pane',
    'dsh-files-group-btn',
    'is-drop-before',
    'is-drop-after',
    'is-other-pane',
    'is-dragging',
  ]) {
    assert.ok(source.includes(cls), `bundle 里缺少 .${cls} —— 组里的页签条没画出来`)
  }
  // ★ 第一版是"一个文件一个平台页签"，那个 view id 必须彻底消失：
  //   它一旦回来，双击"预览升级为固定"就会换 view id，平台兜底把内容区弹回对话。
  assert.ok(
    !source.includes('devtools-file-preview'),
    '旧的"文件级 view id"不该还在 —— 平台页签现在只有一个编辑器组',
  )
  assert.ok(source.includes('devtools-files-view'), '编辑器组的 view id 必须在')
})

test('★ 平台 `文件` 页签的 ✕ 必须和标题同排（否则折到第二行、页签变两行高）', () => {
  /*
   * 平台页签里的标题是 `display: block` 的截断块（`max-width: 88px`），
   * 而 `marker.ts` 把关闭图标 append 在它**后面**。块级元素后面跟一个行内元素，
   * 浏览器只能把 ✕ 折到下一行 —— 页签变成两行高，✕ 居中吊在文件名下面。
   *
   * 修法是 `:has(> .关闭图标)` 把那**一个**页签改成 flex 行（对话 / 轨迹 不动）。
   * 这条规则只存在于注入的 `<style>` 里，删掉不会有任何编译错误，界面上却直接歪掉，
   * 所以在这里守一道。
   */
  const source = readFileSync(bundlePath, 'utf8')
  assert.ok(
    source.includes('button[role="tab"]:has(> .'),
    'bundle 里缺少"带关闭图标的页签改 flex 行"的规则 —— ✕ 会折到文件名下面',
  )
})

test('★ CSS 模板体里一个反引号都不许有（这个坑踩了 9 次，靠"截断哨兵"不够早）', () => {
  /*
   * 这个坑的样子：CSS 是**一个大模板字面量**，而我在里面的注释里写了反引号
   * （`sticky` / `height: 100%` / `FileViewer` 这种），模板就在那里**提前闭合**，
   * 后面的注释变成了代码。`tsc` 有时报有时不报，rolldown 一定报
   * `[PARSE_ERROR] Expected a semicolon...`。
   *
   * 判据很直接：**模板体里不许出现反引号**。收尾定界符在本文件里永远独占一行，
   * 所以用"换行 + 反引号 + 换行"精确定位每个模板的结尾 —— 不能用 `indexOf('`')`
   * 找第一个，注释里的反引号就在前面（我第一次批量修的时候就是这么把**收尾定界符**
   * 也删了，反而制造了同一个错误）。
   *
   * ⚠️ 换行按 `\r?\n` 认：仓库在 Windows 上检出（`core.autocrlf=true`）时整份源码
   *    是 CRLF，写死 `'\n`\n'` 会**永远找不到**定界符 —— 这条测试就变成必红
   *    （同一条坑见 `test/client/markdown-layout.test.mjs`）。
   */
  const source = readFileSync(new URL('../../src/client/styles.ts', import.meta.url), 'utf8')
  const blocks = {
    CSS: '.dsh-files-viewer-foot',
    PANEL_CSS: '.dsh-files-status.is-active',
    GROUP_CSS: '.dsh-files-group-body',
    VIEW_CSS: 'html.dsh-files-view-active',
  }
  for (const [name, sentinel] of Object.entries(blocks)) {
    const open = `const ${name} = \``
    const from = source.indexOf(open)
    assert.ok(from >= 0, `找不到 ${name} 的声明`)
    const bodyStart = from + open.length
    const tail = source.slice(bodyStart).search(/\r?\n`\r?\n/)
    assert.ok(tail >= 0, `${name} 的收尾定界符不见了（模板没闭合，或者被误删）`)
    const body = source.slice(bodyStart, bodyStart + tail)
    assert.ok(!body.includes('`'), `${name} 的模板体里出现了反引号 —— 模板会在这里提前闭合`)
    assert.ok(body.includes(sentinel), `${name} 的模板体里找不到收尾哨兵 ${sentinel}（被截断了）`)
  }
})

test('★ 快捷键与覆盖层：快捷键注册进 shortcuts，快速打开挂在 shell.overlay', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx)

  // 静态 inject 仍然只有 remote（shortcuts / remote.session / remote.desktopFiles 都是可选能力）。
  assert.deepEqual(exports.inject, ['remote'])

  // 两个精选服务必须走动态 inject：缺任何一个都不该让整个插件不加载。
  assert.ok(
    calls.injected.some((list) => list.includes('shortcuts')),
    '没有动态 inject shortcuts —— Mod+Shift+N / Mod+Shift+F 注册不上',
  )
  assert.ok(
    calls.injected.some((list) => list.includes('remote.session')),
    '没有动态 inject remote.session —— DSH 0.2 的「在应用中打开」回落失效',
  )
  assert.ok(
    calls.injected.some((list) => list.includes('remote.desktopFiles')),
    '没有动态 inject remote.desktopFiles —— DSH 0.3 的「在应用中打开」永远不出现',
  )

  // 覆盖层是应用根上的列表槽（不是右栏页签），快捷键在任意页签下都能用。
  const overlay = calls.slotsRegistered.find((entry) => entry.options.name === 'shell.overlay')
  assert.ok(overlay !== undefined, '搜索窗没有挂到 shell.overlay')
  assert.equal(overlay.options.id, 'devtools-files.search')

  // 产物里得有搜索窗的骨架类名（tsdown 摇掉就是"按了没反应"）。
  const source = readFileSync(bundlePath, 'utf8')
  for (const cls of [
    'dsh-files-search-overlay',
    'dsh-files-search-input',
    'dsh-files-search-result',
    'dsh-files-search-results',
    'dsh-files-search-statusline',
    'dsh-files-search-group',
    'dsh-files-search-more',
  ]) {
    assert.ok(source.includes(cls), `bundle 里缺少 .${cls} —— 搜索窗没打进产物`)
  }
  /*
   * 旧的快速打开面板已经被搜索窗取代：组件不再被任何入口引用，应该被摇掉。
   * 注意**不能**拿旧的 `dsh-files-quickopen-*` 当判据 —— 旧的 QuickOpen 组件与样式都已删除
   * （样式先留着，票 07 收尾时删），`styles.ts` 是静态导入，字符串必然在产物里。
   * 判据用只有组件 JSX 才会渲染的 data 属性。
   */
  assert.ok(!source.includes('data-files-quickopen-input'), '旧的 QuickOpen 组件还打进产物了（应被搜索窗取代）')
  assert.ok(source.includes('data-files-search-input'), '搜索窗的输入框没打进产物')
})

/**
 * 平台自己声明的默认键位 —— 镜像自 0.2.2-rc.3 的 `@deepseek-ai/dsh-client-ui-*`。
 *
 * 这不是"文档"，是**冲突校验的输入**：`ShortcutRegistry.register()` 会把新命令的
 * 每一档默认值和已注册命令逐档比对，撞上就抛 `Conflicting shortcut defaults`，
 * 而且抛在**后注册**的那一方。本插件比 `ui-workspace` 先加载 —— 所以抢键的代价
 * 不是"我们没有快捷键"，而是**平台整个工作区插件起不来**：`uiWorkspace` 服务
 * 缺席 → 二十多个插件全部 pending → 界面上只剩一张 "Failed to load plugins"。
 * 2026-11 就是这么坏的（`session.new` = Mod+N，被快速打开占了；`session.fork`
 * 的 Web 键 = Mod+Shift+F，被"在文件中查找"占了）。
 *
 * ⚠️ 表里少一行 = 给"插件抢了平台的键"留一个洞。升级 dsh 后手对一遍这张表
 * （在各个 `@deepseek-ai/dsh-client-ui-…` 包源码里搜 `defaults:`）。
 *
 * @type {readonly { id: string, code: string, desktop: readonly string[], web?: readonly string[] }[]}
 */
const PLATFORM_SHORTCUTS = [
  { id: 'sidebar.left.toggle', code: 'KeyB', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'sidebar.right.toggle', code: 'KeyB', desktop: ['primary', 'alt'], web: ['primary', 'shift'] },
  { id: 'workspace.files', code: 'KeyP', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'browser.new', code: 'KeyT', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'shortcuts.open', code: 'Slash', desktop: ['primary'], web: ['primary'] },
  { id: 'settings.open', code: 'Comma', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'terminal.new', code: 'Backquote', desktop: ['control'], web: ['control'] },
  { id: 'workspace.openLocal', code: 'KeyO', desktop: ['primary', 'alt'], web: ['primary', 'shift'] },
  { id: 'pane.split', code: 'Backslash', desktop: ['primary'], web: ['primary'] },
  { id: 'pane.fullscreen.toggle', code: 'Enter', desktop: ['primary', 'alt'], web: ['primary', 'alt'] },
  { id: 'page.close', code: 'KeyW', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'page.refresh', code: 'KeyR', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'session.new', code: 'KeyN', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'session.search', code: 'KeyK', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'workspace.add', code: 'KeyO', desktop: ['primary'], web: ['primary', 'alt'] },
  { id: 'session.rename', code: 'KeyG', desktop: ['primary', 'alt'], web: ['primary', 'alt'] },
  { id: 'session.fork', code: 'KeyF', desktop: ['primary', 'alt'], web: ['primary', 'shift'] },
  { id: 'session.archive', code: 'KeyA', desktop: ['primary', 'shift'], web: ['primary', 'alt'] },
]

/** 注册表逐档校验的六种组合（和 `ShortcutRegistry.register()` 的两个循环一致）。 */
const PROFILES = [
  ['desktop', 'macos'], ['desktop', 'windows'], ['desktop', 'linux'],
  ['web', 'macos'], ['web', 'windows'], ['web', 'linux'],
].map(([runtime, platform]) => ({ runtime, platform }))

/**
 * 把镜像表的每一条包成平台的 `ShortcutCommand` 形状（只有 `defaults` 会被校验用到）。
 *
 * Web 只声明 macos/windows：平台自己也只声明这两档，`web:linux` 会被白名单拒绝。
 *
 * @param entry - 镜像表的一行。
 * @returns 命令定义。
 */
function platformCommand(entry) {
  const defaults = {}
  for (const platform of ['macos', 'windows', 'linux']) {
    defaults[`desktop:${platform}`] = { code: entry.code, modifiers: entry.desktop }
  }
  for (const platform of ['macos', 'windows']) {
    if (entry.web !== undefined) defaults[`web:${platform}`] = { code: entry.code, modifiers: entry.web }
  }
  return { id: entry.id, defaults }
}

/**
 * 复刻 `ShortcutRegistry.register()` 的**逐档校验**，但用平台自己的
 * `protocol`（`resolveShortcutDefault` / `normalizeBinding` / `overlappingBindings` /
 * `isWebBindingAllowed` / `bindingIssue`）算。
 *
 * 为什么不直接 new 一个 Registry：`ShortcutRegistry` 不是 client bundle 的导出
 * （bundle 只导出 `ShortcutsService` 这个默认类），没法在 Node 里拿到。
 *
 * @param ours - 本插件声明过的命令。
 * @param theirs - 平台命令（镜像表）。
 * @returns 问题清单；空数组 = 六档组合全都不冲突。
 */
function shortcutDefaultProblems(ours, theirs) {
  const problems = []
  for (const { runtime, platform } of PROFILES) {
    const bindings = []
    for (const command of [...ours, ...theirs]) {
      const candidate = resolveShortcutDefault(command, runtime, platform)
      if (candidate === undefined) continue
      const binding = normalizeBinding(candidate, platform)
      if (runtime === 'web' && !isWebBindingAllowed(binding, platform)) {
        problems.push(`${command.id} 在 ${runtime}:${platform} 用了 Web 白名单不收的组合`)
        continue
      }
      if (bindingIssue(binding, runtime, platform) !== null) {
        problems.push(`${command.id} 在 ${runtime}:${platform} 用了保留组合`)
        continue
      }
      bindings.push({ id: command.id, binding })
    }
    for (let left = 0; left < bindings.length; left += 1) {
      for (let right = left + 1; right < bindings.length; right += 1) {
        if (!overlappingBindings(bindings[left].binding, bindings[right].binding)) continue
        problems.push(`${bindings[left].id} 和 ${bindings[right].id} 撞了（${runtime}:${platform}）`)
      }
    }
  }
  return problems
}

test('★ 默认键位不许抢平台的：六档组合里一处重叠都不许有', async () => {
  const { exports } = loadBundle()
  /** 插件真正传给 `shortcuts.register()` 的命令（不是我们在测试里另抄一份）。 */
  const registered = []
  const shortcuts = {
    runtime: 'web',
    platform: 'windows',
    register(command) {
      registered.push(command)
      return () => undefined
    },
  }
  const { ctx } = fakeContext({ shortcuts })
  await exports.apply(ctx)

  const ours = registered.filter(
    (command) => command.id.startsWith('devtools-files.') || command.id === 'devtools-search.open',
  )
  assert.deepEqual(
    ours.map((command) => command.id).sort(),
    ['devtools-files.findInFiles', 'devtools-files.quickOpen', 'devtools-search.open'],
    '插件的三条命令没有都走到 register —— 后面的键位校验就失去意义了',
  )
  /*
   * ★ 票 03：双击 Shift 是主入口（平台键位表表达不了"双击"），`devtools-search.open`
   *   只当**可绑定的备用入口** —— 必须**没有默认键**，否则就变成了"新增平台默认键"。
   */
  const searchOpen = ours.find((command) => command.id === 'devtools-search.open')
  assert.deepEqual(searchOpen.defaults, {}, 'devtools-search.open 不该有默认键（只出现在快捷键设置里）')
  assert.ok(
    (searchOpen.aliases ?? []).some((alias) => alias.toLowerCase().includes('search everywhere')),
    '备用入口没有 search everywhere 别名（快捷键设置里搜不到）',
  )

  /*
   * ★ 票 12：Ctrl+N 只在**编辑器内**由 CodeMirror keymap 接管，**不**注册成平台
   *   全局快捷键 —— 平台的 `session.new` 就是 Mod+N，抢了会让 ui-workspace 起不来。
   *   编辑器外按 Mod+N 必须还是"新建会话"。
   */
  for (const command of ours) {
    for (const [profile, binding] of Object.entries(command.defaults ?? {})) {
      const stealsModN =
        binding.code === 'KeyN' &&
        binding.modifiers.length === 1 &&
        binding.modifiers[0] === 'primary'
      assert.ok(!stealsModN, `${command.id} 在 ${profile} 抢了平台的 Mod+N（session.new）`)
    }
  }

  /*
   * 冲突是**对称**的：谁后注册谁抛。所以这里不模拟加载顺序，直接查重叠 ——
   * 只要有一处重叠，线上就必然有一侧起不来。
   */
  const problems = shortcutDefaultProblems(ours, PLATFORM_SHORTCUTS.map(platformCommand))
  assert.deepEqual(
    problems,
    [],
    '默认键位和平台撞了：线上表现为后注册的一方抛 Conflicting shortcut defaults' +
      '（本插件先加载，所以死的是 ui-workspace → 二十多个插件全部 pending）',
  )
})

test('镜像表自检：平台键位互不重叠，且 session.new / session.fork 还是那两个键', () => {
  /*
   * 这张表是上面那条测试的**对照物**。它自己要是错了（重复键、抄错修饰键），
   * 校验就会因为完全无关的原因红/绿 —— 那就不是回归测试了。
   *
   * ⚠️ 这里不读 `node_modules` 里的平台包：本仓库的 dev-link 把一部分
   *    `@deepseek-ai/dsh-client-*` 指到了旧安装（0.1.5，连 shortcuts 都还没有），
   *    读出来的"真相"比手抄的表更不可信。所以表就是事实来源，改 dsh 版本时手对。
   */
  const seen = new Map()
  for (const entry of PLATFORM_SHORTCUTS) {
    for (const [runtime, modifiers] of [['desktop', entry.desktop], ['web', entry.web]]) {
      if (modifiers === undefined) continue
      const key = `${runtime}:${entry.code}+${modifiers.join('+')}`
      assert.equal(seen.get(key), undefined, `镜像表里 ${key} 同时属于 ${seen.get(key)} 和 ${entry.id}`)
      seen.set(key, entry.id)
    }
  }
  const sessionNew = PLATFORM_SHORTCUTS.find((entry) => entry.id === 'session.new')
  assert.deepEqual(sessionNew.desktop, ['primary'])
  assert.deepEqual(sessionNew.web, ['primary', 'alt'])
  const sessionFork = PLATFORM_SHORTCUTS.find((entry) => entry.id === 'session.fork')
  assert.deepEqual(sessionFork.desktop, ['primary', 'alt'])
  // ★ Web 的 session.fork 就是 Mod+Shift+F —— "在文件中查找"以前抢的正是它。
  assert.deepEqual(sessionFork.web, ['primary', 'shift'])
})

test('★ 拖拽：先挡住平台在 document 上的投递，再按光标下的目录写', () => {
  const panel = readFileSync(new URL('../../src/client/tree/FilesPanel.tsx', import.meta.url), 'utf8')
  /*
   * 平台（dsh-client-ui-attachment）在 document 上挂了 dragenter/dragover/drop，
   * 效果是"拖文件进窗口 → 全页遮罩 → 松手进对话框"。React 的合成事件可能就挂在
   * document 上，`stopPropagation()` 拦不住同节点的其它监听器 —— 必须
   * `stopImmediatePropagation()`，否则文件会**同时**进目录和对话框。
   */
  assert.ok(panel.includes('stopImmediatePropagation'), '拖拽没有吞掉同节点的平台监听')
  assert.ok(panel.includes("closest('[data-path]')"), '拖拽没有按光标下的那一行算目标目录')
  assert.ok(panel.includes("dispatchEvent(new Event('dragend'))"), '截下 drop 后没有复位平台的全页遮罩')
  // 目录行直接当容器；文件行写进它的父目录（文件不能当容器）。
  assert.ok(panel.includes("if (node?.getAttribute('data-kind') !== 'directory') return { row: undefined, dir: parentOf(path) }"))
  /*
   * 空白处 = **工作区根**。以前落到"当前聚焦的目录"，用户实拍：
   *   "已经拖入文件面板区域了呀……我就是想上传根目录呀" —— 文件却进了 python/app。
   */
  assert.ok(panel.includes("if (path === null) return { row: undefined, dir: '' }"), '空白处没有落到工作区根')
  assert.ok(!panel.includes('dropPointOf(event)?.dir ?? fallbackDir()'), '空白处又退回"聚焦目录"了')
  // 落点必须有可见反馈（悬浮胶囊，不占布局）。
  assert.ok(panel.includes('dsh-files-drop-hint'), '拖拽时没有落点提示')
  assert.ok(panel.includes("t('tree.drop.root')"), '根目录落点没有专门的文案')
})

test('★ 全部展开有预算：撞上限要停并告知，不能真把整棵树放开', () => {
  const panel = readFileSync(new URL('../../src/client/tree/FilesPanel.tsx', import.meta.url), 'utf8')
  const tree = readFileSync(new URL('../../src/client/tree/use-tree.ts', import.meta.url), 'utf8')
  // 预算判定住在纯函数里（`expandStopReason`），不在 hook 里手搓三个 if。
  assert.ok(tree.includes('expandStopReason({ dirs, rows, elapsed'), '全部展开没有走预算判定')
  // 撞上限之后要告诉用户，而不是静默展开一半。
  assert.ok(panel.includes("t('tree.expandAll.limit'"), '撞上限后没有提示')
  // 折叠 / 刷新要能打断在途的展开（否则"点了折叠又自己展开"）。
  assert.ok(
    /collapseAll[\s\S]{0,120}expandRun\.current \+= 1/u.test(tree),
    '全部折叠没有打断在途的全部展开',
  )
})

// ───────────────────── 票 10：两页迁进「IDE 配置」（组 + 面板）─────────────────────

test('★ 票 10：apply() 向 ctx.ideConfig 注册偏好 / files / keymap 三组', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx)
  assert.deepEqual(
    calls.ideConfigGroups.map((group) => [group.id, group.order]),
    [
      ['editor.preferences', 5],
      ['files', 10],
      ['keymap', 20],
    ],
    '三个节都要交给 IDE 配置外壳：偏好 5 → 文件 10 → 键盘映射 20',
  )
  for (const group of calls.ideConfigGroups) {
    if (group.id === 'editor.preferences') {
      assert.deepEqual(
        group.fields.map((field) => [field.key, field.type]),
        [['wordWrap', 'boolean'], ['previewMode', 'enum']],
        '偏好节要带两条真实设置行',
      )
    } else {
      assert.deepEqual(group.fields, [], '页面自带表单，节里不拆行')
    }
    assert.equal(typeof group.translate, 'function', '节文案必须绑本包字典')
    // ★ 三个节必须声明同一个「编辑器」域：域描述逐字一致，否则登记簿注册时抛。
    assert.deepEqual(
      [group.domain.id, group.domain.order, group.domain.label, group.domain.description],
      ['editor', 50, 'domain.editor', 'domain.editor.description'],
      '文件 / 键盘映射必须挂到编辑器域（id=editor / order=50）',
    )
  }
  assert.ok(
    calls.effects.includes('dsh-devtools-files: ide config groups'),
    '组注册要挂进 effect（外壳卸载 / 本包卸载时能撤掉）',
  )
})

test('★ 票 10：两个面板能独立 SSR（不读设置弹层上下文，也不吃 props）', async () => {
  const { exports } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx)
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const panels = new Map(
    calls.slotsRegistered
      .filter((entry) => entry.options.name === 'ide.config.panel')
      .map((entry) => [entry.options.id, entry.component]),
  )

  const files = panels.get('files')
  assert.equal(typeof files, 'function')
  const filesHtml = renderToStaticMarkup(React.createElement(files))
  assert.match(filesHtml, /class="dsh-files-settings"/, '文件页没有渲染自己的外壳')
  assert.match(filesHtml, /data-devtools-settings="loading"/, '文件页没有先画加载态（SSR 不跑 effect）')

  const keymap = panels.get('keymap')
  assert.equal(typeof keymap, 'function')
  const keymapHtml = renderToStaticMarkup(React.createElement(keymap))
  assert.match(keymapHtml, /data-devtools-keymap="ready"/, '键盘映射页没有渲染')
  assert.match(keymapHtml, /data-command-id=/, '键盘映射页没有画出命令行')
})

test('★ G1b Follow 开关：真实 bundle 组件 SSR（默认关 / 持久化开启）与本地化文案', async () => {
  const React = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  const FOLLOW_KEY = 'dsh-devtools:files:follow:v1'
  domHarness.dom.stored.delete(FOLLOW_KEY)
  const toggleOf = (calls) =>
    calls.slotsRegistered.find(
      (entry) =>
        entry.options.name === 'conversation.session.header.utilities' &&
        entry.options.id === 'devtools-files.follow',
    )
  try {
    // 默认关闭：按钮可见但未激活，aria-pressed=false，文案走 zh 字典。
    const off = fakeContext()
    const offBundle = loadBundle()
    await offBundle.exports.apply(off.ctx)
    const offToggle = toggleOf(off.calls)
    assert.ok(offToggle !== undefined)
    const offHtml = renderToStaticMarkup(React.createElement(offToggle.component, {}))
    assert.match(offHtml, /class="dsh-files-follow-toggle"/)
    assert.match(offHtml, /aria-pressed="false"/)
    assert.match(offHtml, /跟随/)
    assert.match(offHtml, /跟随 Agent：已关闭，点击开启/)
    assert.ok(!offHtml.includes('is-active'), '默认关闭不该带 is-active')
    assert.ok(!offHtml.includes('disabled'), 'sessions 可用时开关应能点击')
    assert.equal(off.calls.retained.length, 0, '默认关闭不该 retain 会话')

    // 持久化开启：控制器创建后保留当前会话（fake mounted = session-fixture），
    // 按钮变成按压态，标题提示开启。
    domHarness.dom.stored.set(FOLLOW_KEY, '1')
    const on = fakeContext()
    const onBundle = loadBundle()
    await onBundle.exports.apply(on.ctx)
    const onToggle = toggleOf(on.calls)
    assert.ok(onToggle !== undefined)
    const onHtml = renderToStaticMarkup(React.createElement(onToggle.component, {}))
    assert.match(onHtml, /class="dsh-files-follow-toggle is-active"/)
    assert.match(onHtml, /aria-pressed="true"/)
    assert.match(onHtml, /跟随 Agent：已开启，点击关闭/)
    assert.deepEqual(
      on.calls.retained.map((entry) => entry.target),
      ['session-fixture'],
      '开启后必须 retain 当前查看会话',
    )
    assert.deepEqual(on.calls.retained[0].options, {
      source: 'ideAgentFollow',
      connection: true,
    })
  } finally {
    domHarness.dom.stored.delete(FOLLOW_KEY)
  }
})
