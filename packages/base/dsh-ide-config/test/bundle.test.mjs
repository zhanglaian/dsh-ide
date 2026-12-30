// **客户端 bundle 的装载冒烟测试** —— 真的把 `client/client.js` 执行一遍。
//
// ## 为什么值得写
//
// 这个包和平台的约定全是**字符串**（槽名、id、order、locale 命名空间），而它们的
// 失败方式全是**静默**的：
//
//   · 槽名写错 → 左侧栏没有「IDE 配置」这一条，或者点了没反应，一句错都不报；
//   · `main` 的 key 与侧栏 id 不一致 → 栏里有入口，点开却是空白主面板；
//   · `label` 写成字符串 → 切语言后左栏不跟着变；
//   · 少一套字典 → 那种语言下界面退回中文/键名；
//   · bundle banner 的 id 和包名不一致 → 加载器永远等不到 factory。
//
// 编译期能挡住一部分，挡不住"注册了但注册错了"。所以这里模拟 DSH 的模块加载器，
// 真的调一次 `apply()`，然后**断言平台收到了什么**；再把页面与侧栏图标 SSR 渲染
// 一遍，断言用户看到的文字来自 locale 字典。
//
// ## 这一版断言什么（票 02：页面按域导航）
//
// 页面从「组」改成「域」：左侧只渲染**域**（`IdeConfigView.domains`），右侧是域头
// （h2）+ 域内**节**（h3）列表。没有 `domain` 的旧节由共享投影合成单节域，页面
// 行为与旧版一致。断言只落在用户看得到的东西上：渲染出来的文字、控件、aria 标记、
// 结构（SSR 没有 DOM 事件，切域由 bundle 导出的 `openIdeConfigDomain` 驱动）。
//
// 跑法：`pnpm --filter @zhangzhian/dsh-ide-config test`（会先 build）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

const require_ = createRequire(import.meta.url)
const bundlePath = new URL('../client/client.js', import.meta.url)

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

/** 宿主内置的 8 种语言（顺序 = 设置页语言列表）。 */
const LANGUAGES = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']

/**
 * 平台图标组件的桩。
 *
 * ⚠️ **不能**返回 `{}`：组件渲染时把这些属性当组件用，`undefined` 会让 React 抛
 * `Element type is invalid`。每个属性名一个稳定的函数，渲染结果带着
 * `data-icon-stub="<图标名>"`，测试就能断言"这条入口用的是哪颗图标"。
 *
 * @returns 图标的 Proxy 桩。
 */
function iconStub() {
  const cache = new Map()
  return new Proxy(
    {},
    {
      get(target, property) {
        if (typeof property === 'symbol') return Reflect.get(target, property)
        if (!cache.has(property)) {
          // 图标 → 真的 svg（侧栏用例断言"用的是哪颗图标"）；
          // 其它原语（Button / Tag / Switch…）→ 带 data-primitive 的 span，
          // **保留 children** —— 否则首页卡片上的按钮文字全被吞掉。
          const Stub = String(property).startsWith('Icon')
            ? ({ size, className }) =>
                require_('react').createElement('svg', {
                  'data-icon-stub': String(property),
                  width: size,
                  height: size,
                  className,
                })
            : (props) =>
                require_('react').createElement(
                  'span',
                  { 'data-primitive': String(property) },
                  props?.children,
                )
          cache.set(property, Stub)
        }
        return cache.get(property)
      },
      has: () => true,
    },
  )
}

/**
 * 装载 bundle，返回它的导出。
 *
 * @returns `{ id, exports, required, primitives }`。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  const required = []
  const primitives = iconStub()
  let loaded

  const loader = {
    load(entry) {
      loaded = entry
    },
  }
  // bundle 的第一行就是 `window.__ModuleLoader__.load({...})`，所以先把它挂上。
  // Node 里没有 window，测试自己造一个（这个包不碰 DOM，所以不需要 jsdom）。
  globalThis.window = { __ModuleLoader__: loader }

  const stubRequire = (id) => {
    required.push(id)
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id} —— 浏览器里会 require 失败`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === '@deepseek-ai/dsh-client-ui-slots') return require_('@deepseek-ai/dsh-client-ui-slots')
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    return {}
  }

  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return { id: loaded.id, exports: loaded.factory(stubRequire), required, primitives }
}

/** 核心上下文成员：这些**永远**可读（它们不是服务）。 */
const CORE_MEMBERS = new Set(['effect', 'get', 'set', 'inject', 'on', 'off', 'logger', 'plugin', 'scope', 'fiber', 'reflect', 'root', 'then', 'provide'])

/**
 * 给假 ctx 装上 **cordis 的 inject 门**。
 *
 * 普通的假对象读任何键都返回 `undefined`，于是"读了没 inject 的服务"在测试里
 * 安安静静地过去，而线上 cordis 会抛 `cannot get property "…" without inject`。
 * 这个门让同一类错误在 `pnpm test` 里就炸。
 *
 * @param dependencies - `inject` 的依赖列表（允许读的服务键）。
 * @param inner - 门后面真正的对象。
 * @returns 带门的代理。
 */
function gate(dependencies, inner) {
  const allowed = new Set(dependencies)
  return new Proxy(inner, {
    get(target, property) {
      if (typeof property === 'symbol' || CORE_MEMBERS.has(property)) return Reflect.get(target, property)
      if (allowed.has(property)) return Reflect.get(target, property)
      // `ctx.provide(...)` 挂上来的服务就是 ctx 自己的属性 —— 与 cordis 同形：
      // 提供方看得到，没提供的键才报 "without inject"。
      if (Reflect.has(target, property)) return Reflect.get(target, property)
      throw new Error(`cannot get property "${String(property)}" without inject`)
    },
  })
}

/**
 * 造一个记录调用、并**真的查字典**的假客户端 ctx。
 *
 * 为什么 locale 不是纯桩：`label` 必须是 thunk（切语言跟着变）这件事只有一个
 * 能真查字典的 locale 才能断言 —— 返回「命名空间:键」的桩证明不了"切语言会变"。
 *
 * @returns `{ ctx, calls, switchLocale }`。
 */
function fakeContext() {
  const calls = { locale: [], effects: [], effectDisposers: [], slotsInjected: [], slotsRegistered: [] }
  /** 命名空间 → 语言 → 字典。 */
  const dictionaries = new Map()
  let active = 'zh'

  const slots = {
    inject(name, callback) {
      calls.slotsInjected.push(name)
      return callback()
    },
    register(options, component) {
      calls.slotsRegistered.push({ options, component })
      return () => undefined
    },
    getVersion: () => 0,
    entries: () => [],
    subscribe: () => () => undefined,
  }

  const locale = {
    bind: (ns) => (key, params) => {
      const byLanguage = dictionaries.get(ns) ?? {}
      const template = byLanguage[active]?.[key] ?? byLanguage.zh?.[key] ?? `${ns}:${key}`
      return typeof params === 'object' && params !== null
        ? template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
        : template
    },
    register: (ns, localeOrDictionaries, dictionary) => {
      // 平台有两种注册形式：
      //  · `register(ns, { zh, en })` —— 内置 zh/en 一次注册；
      //  · `register(ns, locale, dict)` —— 宿主内置的另外六种语言逐语言注册。
      const registered =
        typeof localeOrDictionaries === 'string' ? { [localeOrDictionaries]: dictionary } : localeOrDictionaries
      calls.locale.push({ namespace: ns, dictionaries: registered })
      const byLanguage = dictionaries.get(ns) ?? {}
      for (const [language, entries] of Object.entries(registered)) byLanguage[language] = entries
      dictionaries.set(ns, byLanguage)
      return () => undefined
    },
    getSnapshot: () => ({ revision: 0 }),
    subscribe: () => () => undefined,
  }

  const inner = {
    slots,
    locale,
    effect: (callback, label) => {
      calls.effects.push(label)
      const dispose = callback()
      // 记下 dispose：页面渲染的用例只关心自己注册的假节，而外壳在 apply() 里会先
      // 注册自己的「首页」节（order -10，永远排第一）。
      calls.effectDisposers.push({ label, dispose })
      return dispose
    },
    provide(name, value) {
      inner[name] = value
      return () => {
        if (inner[name] === value) delete inner[name]
      }
    },
  }

  return {
    ctx: gate(['slots', 'locale'], inner),
    calls,
    /**
     * 切当前语言（假的 locale 服务只换查表键）。
     * @param language - 语言 id。
     */
    switchLocale: (language) => {
      active = language
    },
  }
}

/**
 * 按槽名取回注册项。
 *
 * @param calls - 假 ctx 记下的调用。
 * @param name - 槽名。
 * @returns 那一条注册。
 */
function registrationOf(calls, name) {
  const registration = calls.slotsRegistered.find((entry) => entry.options.name === name)
  assert.ok(registration !== undefined, `没有注册 ${name}`)
  return registration
}

/**
 * 一份"跑过 apply()"的 bundle + 假 ctx。
 *
 * @returns `{ exports, ctx, calls, switchLocale }`。
 */
function applied(options = {}) {
  const { exports } = loadBundle()
  assert.equal(typeof exports.apply, 'function', 'bundle 没有导出 apply')
  const { ctx, calls, switchLocale } = fakeContext()
  exports.apply(ctx)
  // 外壳自己注册的「首页」节排在最前（order -10），会把"当前域"从用例的假节那里
  // 抢走。默认撤掉它，让这些用例还能断言自己注册的节；要看首页的用例传 keepHome。
  if (options.keepHome !== true) {
    const home = calls.effectDisposers.find((entry) => entry.label === 'dsh-ide-config: home section')
    assert.ok(home !== undefined, 'apply() 没有注册首页节')
    if (typeof home.dispose === 'function') home.dispose()
  }
  return { exports, ctx, calls, switchLocale }
}

/**
 * 用 SSR 把组件渲染成 HTML。
 *
 * @param component - 组件。
 * @param props - `t` 等 props。
 * @returns HTML 文本。
 */
function render(component, props) {
  const { createElement } = require_('react')
  const { renderToStaticMarkup } = require_('react-dom/server')
  return renderToStaticMarkup(createElement(component, props))
}

/**
 * 从记录下来的字典里取中文那份。
 *
 * @param calls - 假 ctx 记下的调用。
 * @returns zh 字典。
 */
function zhDictionary(calls) {
  const dictionaries = Object.assign({}, ...calls.locale.map((call) => call.dictionaries))
  return dictionaries.zh
}

test('bundle 装载后 apply() 注册的是侧栏的 ide-config 一条与同名 main 面板', () => {
  const { id, exports } = loadBundle()
  assert.equal(id, '@zhangzhian/dsh-ide-config', 'banner 里的 id 必须是包名')
  assert.equal(typeof exports.apply, 'function', 'bundle 没有导出 apply')

  const { ctx, calls } = fakeContext()
  exports.apply(ctx)

  // ① inject 四处：main 面板、节面板列表（首页挂在上面）、侧栏图标列表、侧栏底部下载入口。
  assert.deepEqual(
    [...calls.slotsInjected].sort(),
    ['ide.config.panel', 'main', 'sidebar.footer.action', 'sidebar.panellist'],
    'inject 的槽名不对',
  )
  assert.equal(calls.slotsRegistered.length, 4, '这个包只该有 main、首页面板、侧栏、底部下载入口四处注册')

  // ② 侧栏：id 与 main 的 key 同为 ide-config，order 5（插件 0 与自动化任务 10 之间）。
  const sidebar = registrationOf(calls, 'sidebar.panellist')
  assert.equal(sidebar.options.id, 'ide-config', '侧栏那一行的 id 必须叫 ide-config（其它包/测试靠它对齐）')
  assert.equal(sidebar.options.order, 5, '侧栏顺序应排在「插件」（0）与「自动化任务」（10）之间')
  assert.equal(sidebar.options.locale, 'ideConfig')
  assert.equal(typeof sidebar.component, 'function', '侧栏注册的必须是一个组件（图标）')
  assert.equal(typeof sidebar.options.label, 'function', 'label 写成字符串会锁死注册那一刻的语言')
  assert.equal(sidebar.options.label(), 'IDE 配置', '侧栏文字来自字典的 nav 键')

  // ③ main：keyed 槽，key 与侧栏 id 相同 —— 平台靠这个把入口和面板接起来。
  const main = registrationOf(calls, 'main')
  assert.equal(main.options.key, 'ide-config', 'main 的 key 必须与侧栏 id 相同，否则点开是空白主面板')
  assert.equal(main.options.locale, 'ideConfig', '页面要拿到绑定过命名空间的 t')
  assert.equal(typeof main.component, 'function', '注册的必须是一个页面组件')

  // ④ 字典、样式都挂进了 effect（卸载时能一起收掉）。
  assert.ok(calls.effects.includes('dsh-ide-config: dictionaries'), '字典没有挂进 effect')
  assert.ok(calls.effects.includes('dsh-ide-config: styles'), '样式没有挂进 effect')
})

test('★ label 是 thunk：切语言后侧栏文字跟着变（不是写死的字符串）', () => {
  const { calls, switchLocale } = applied()
  const label = registrationOf(calls, 'sidebar.panellist').options.label
  assert.equal(typeof label, 'function', 'label 必须是函数')

  // 默认 zh。
  assert.equal(label(), 'IDE 配置')
  // 切到 en：同一个 thunk 读出英文 —— 字符串常量在这里会当场变红。
  switchLocale('en')
  assert.equal(label(), 'IDE Config', '切语言后侧栏文字没有跟着变（label 被写死了）')
  switchLocale('ja')
  assert.equal(label(), 'IDE 設定', '第三种语言也对得上（8 套字典都要接进来）')
})

test('★ 8 套字典键集一致：切哪种语言都不会退回中文或键名', () => {
  const { calls } = applied()
  assert.equal(calls.locale.length, 7, '1 次 zh/en + 6 次单语言注册')
  for (const call of calls.locale) assert.equal(call.namespace, 'ideConfig')

  const dictionaries = Object.assign({}, ...calls.locale.map((call) => call.dictionaries))
  assert.deepEqual(Object.keys(dictionaries).sort(), LANGUAGES, '字典语言集合与宿主内置的 8 种对不上')

  /** 必须存在的键（少一条都会让页面上出现键名或空行）。 */
  const REQUIRED = [
    'nav',
    'title',
    'empty',
    'emptyHint',
    'domains',
    'tutorial.label',
    'tutorial.open',
    'modified',
    'sectionLoading',
    'sectionUnavailable',
    'sectionError',
    'sectionEmpty',
    'retry',
    'reload',
    'reset',
    'resetSection',
    'secretSet',
    'secretUnset',
    'writeFailed',
    'valueEmpty',
    'search.openSection',
  ]
  const zhKeys = Object.keys(dictionaries.zh).sort()
  for (const key of REQUIRED) {
    for (const language of LANGUAGES) {
      assert.equal(typeof dictionaries[language][key], 'string', `${language} 字典缺键 ${key}`)
      assert.ok(dictionaries[language][key].length > 0, `${language} 字典的 ${key} 是空串`)
    }
  }
  for (const language of LANGUAGES) {
    assert.deepEqual(Object.keys(dictionaries[language]).sort(), zhKeys, `${language} 的键集与 zh 对不上`)
  }
  // 旧「组」词汇的键必须退场，否则页面上还会出现「组」的说法。
  for (const legacy of ['groups', 'groupLoading', 'groupUnavailable', 'groupError', 'groupEmpty', 'resetGroup']) {
    assert.equal(dictionaries.zh[legacy], undefined, `字典里还留着旧「组」键 ${legacy}`)
  }
})

test('★ 页面 SSR：h1 标题 + 空态，文字全部走 locale 键（不再有说明句）', () => {
  const { calls } = applied()
  const page = registrationOf(calls, 'main').component

  // 假 t（返回「命名空间:键」）钉住"页面读的是哪几个键"，中文原文单独断言。
  const html = render(page, {
    t: (key) => `ideConfig:${key}`,
    renderSlot: () => null,
    usePanels: (selector) => selector([]),
  })
  assert.match(html, /<h1 class="dsh-ide-config-title">ideConfig:title<\/h1>/, '页面没有 h1 标题（或没有走 title 键）')
  assert.match(html, /class="dsh-ide-config-empty-title">ideConfig:empty</, '空态没有走 empty 键')
  assert.match(html, /class="dsh-ide-config-empty-hint">ideConfig:emptyHint</, '空态第二句没有走 emptyHint 键')

  // 标题行必须是窗口拖拽区（main 面板的顶部约定，否则 macOS 上顶到红绿灯下面）。
  assert.match(
    html,
    /<header[^>]*class="dsh-ide-config-titlebar"[^>]*data-window-drag/,
    '标题行没有标 data-window-drag（平台按这个属性把顶部变成可拖拽区）',
  )

  // 中文原文：从跑过 apply() 的字典里取（用户真正看到的字）。
  const zh = zhDictionary(calls)
  const localised = render(page, {
    t: (key) => zh[key],
    renderSlot: () => null,
    usePanels: (selector) => selector([]),
  })
  assert.match(localised, /<h1 class="dsh-ide-config-title">IDE 配置<\/h1>/, '中文标题没渲染出来')
  for (const key of ['empty', 'emptyHint']) {
    assert.ok(localised.includes(zh[key]), `${key} 的中文原文没渲染出来：「${zh[key]}」`)
  }
})

test('★ 侧栏图标来自平台 primitives（ADR-0009：不自绘 SVG）', () => {
  const { calls } = applied()
  const icon = registrationOf(calls, 'sidebar.panellist').component
  const html = render(icon, { size: 16, active: false })
  assert.match(html, /data-icon-stub="[A-Za-z0-9]+"/, '侧栏图标没有用 @deepseek-ai/dsh-client-ui-primitives 的现成图标')
})

// ── 票 02 / 03 / 09：页面渲染 / 域切换 / 写入行为 ─────────────────────────
//
// SSR 里没有 DOM 事件（点不了域、切不了开关），所以：
//    · 页面状态（当前域）由 bundle 导出的 `openIdeConfigDomain` 驱动 —— 与
//      devtools-settings 导出 `openTab` 给测试是同一先例；
//    · 写入与恢复默认由导出的 `writeIdeConfig` / `resetIdeConfig*` 驱动，
//      页面只是这些动作的界面。
// 断言仍然只落在"用户看得到什么"上：渲染出来的文字、控件、aria 标记、结构。

/** 覆盖 7 种字段类型的一组配置行。 */
const PAGE_FIELDS = [
  { key: 'enabled', type: 'boolean', label: 'field.enabled', hint: 'field.enabled.hint', requiresReload: true },
  {
    key: 'mode',
    type: 'enum',
    label: 'field.mode',
    options: [
      { value: 'fast', label: 'option.fast' },
      { value: 'safe', label: 'option.safe' },
    ],
  },
  { key: 'port', type: 'number', label: 'field.port', hint: 'field.port.hint' },
  { key: 'message', type: 'string', label: 'field.message' },
  { key: 'binaryPath', type: 'path', label: 'field.binaryPath' },
  { key: 'token', type: 'secret', label: 'field.token' },
  { key: 'version', type: 'readonly', label: 'field.version', hint: 'field.version.hint' },
]

/** 页面文案（测试用 zh 字典的最小替身）。 */
const PAGE_TEXT = {
  title: 'IDE 配置',
  empty: '还没有可配置项',
  emptyHint: '装好一个开发工具插件后，它的配置会自动出现在这里。',
  writeFailed: '保存失败：{reason}',
  domains: '设置分类',
  sections: '配置节',
  'group.base': '基础',
  'group.extensions': '扩展',
  'tutorial.label': '扩展安装教程',
  'tutorial.open': '打开扩展安装教程（在新标签页打开）',
  expand: '展开 {label}',
  collapse: '折叠 {label}',
  'search.label': '搜索设置',
  'search.placeholder': '搜索设置、说明或当前值',
  'search.clear': '清除搜索',
  'search.count': '找到 {count} 项设置',
  'search.resultsLabel': '“{query}”的搜索结果',
  'search.emptyTitle': '没有找到匹配的设置',
  'search.emptyHint': '换一个关键词，或直接浏览左侧分类。',
  'search.openSection': '查看这一节的设置',
  'domain.java': 'Java',
  'domain.java.description': '只显示已安装的组件',
  'domain.git': 'Git',
  'domain.editor': '编辑器',
  'section.alpha': '甲节',
  'section.alpha.description': '甲节说明',
  'section.beta': '乙节',
  'section.beta.description': '乙节说明',
  'section.jdk': 'JDK',
  'section.maven': 'Maven',
  'section.gradle': 'Gradle',
  'section.java-ls': 'Java 语言服务',
  'section.jdtls': 'JDTLS',
  'section.advanced': '高级',
  'section.relay': '中继连接',
  'section.files': '文件',
  'section.keymap': '键盘映射',
  'field.enabled': '启用',
  'field.enabled.hint': '打开后生效',
  'field.mode': '模式',
  'option.fast': '快速',
  'option.safe': '安全',
  'field.port': '端口',
  'field.port.hint': '0 表示自动',
  'field.message': '提交信息',
  'field.binaryPath': '可执行文件路径',
  'field.token': '访问令牌',
  'field.version': '版本',
  'field.version.hint': '来自 profile 的 loader 配置',
  reload: '需重启',
  modified: '已修改',
  reset: '恢复默认',
  resetSection: '整节恢复默认',
  secretSet: '已设置',
  secretUnset: '未设置',
  sectionLoading: '正在读取……',
  sectionUnavailable: '这一节不可用',
  sectionError: '这一节读取失败',
  sectionEmpty: '这一节没有可配置项',
  retry: '重试',
}

/**
 * 和页面一样查字典的 `t`（缺键回落键名）。
 *
 * @param key - locale 键。
 * @param params - `{count}` 等模板参数。
 * @returns 文案。
 */
function fakeT(key, params) {
  const template = PAGE_TEXT[key] ?? key
  if (params === undefined || params === null) return template
  return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
}

/**
 * 造一个可读写的假来源。
 *
 * @param initial - 初始快照。
 * @returns `{ source, calls, snapshot }`；`calls` 记下 write / reset 收到的参数。
 */
function fakeSource(initial) {
  const calls = { reads: 0, writes: [], resets: [] }
  let snapshot = initial
  return {
    calls,
    get snapshot() {
      return snapshot
    },
    setSnapshot(next) {
      snapshot = next
    },
    source: {
      read: async () => {
        calls.reads += 1
        return snapshot
      },
      write: async (patch) => {
        calls.writes.push(patch)
        const values = { ...snapshot.values }
        const overrides = new Set(snapshot.overrides)
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) {
            delete values[key]
            overrides.delete(key)
          } else {
            values[key] = value
            overrides.add(key)
          }
        }
        snapshot = { ...snapshot, values, overrides, status: 'ready' }
        return snapshot
      },
      reset: async (keys) => {
        calls.resets.push([...keys])
        const values = { ...snapshot.values }
        const overrides = new Set(snapshot.overrides)
        for (const key of keys) {
          delete values[key]
          overrides.delete(key)
        }
        snapshot = { ...snapshot, values, overrides, status: 'ready' }
        return snapshot
      },
    },
  }
}

/**
 * 组一份快照。
 *
 * @param values - 当前值。
 * @param overrides - 有用户层覆盖的键。
 * @param status - 节状态。
 * @param error - 失败原因。
 * @returns 快照。
 */
function readySnapshot(values = {}, overrides = [], status = 'ready', error) {
  return {
    status,
    values,
    overrides: new Set(overrides),
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * 造一个域声明（节声明里的值对象）。
 *
 * @param id - 域 id。
 * @param order - 域的全局顺序。
 * @param extra - description 等补充。
 * @returns 域声明。
 */
function fakeDomain(id, order, extra = {}) {
  return { id, order, label: `domain.${id}`, ...extra }
}

/**
 * 造一个假节声明（shared 契约里仍叫「配置组」`IdeConfigGroup`）。
 *
 * @param id - 节 id。
 * @param order - 域内顺序。
 * @param fields - 行声明。
 * @param source - 值来源。
 * @param extra - domain / description 等补充。
 * @returns 节声明。
 */
function fakeSection(id, order, fields, source, extra = {}) {
  return {
    id,
    order,
    label: `section.${id}`,
    description: `section.${id}.description`,
    fields,
    source,
    ...extra,
  }
}

/**
 * 用 SSR 渲染页面。
 *
 * @param calls - `apply()` 记下的槽注册。
 * @param props - 覆盖默认 props（如自定义 `renderSlot`）。
 * @returns HTML。
 */
function renderPage(calls, props = {}) {
  const page = registrationOf(calls, 'main').component
  return render(page, {
    t: fakeT,
    renderSlot: () => null,
    // 默认没有任何节注册自定义面板；具体用例可以传自己的投影。
    usePanels: (selector) => selector([]),
    ...props,
  })
}

/**
 * 从整页 HTML 里切出左侧导航那一段（断言"左侧只有域、没有节"用）。
 *
 * @param html - 整页 HTML。
 * @returns 导航片段（到内容区之前）。
 */
function navOf(html) {
  const start = html.indexOf('class="dsh-ide-config-nav"')
  assert.ok(start >= 0, '页面没有左侧导航')
  const end = html.indexOf('class="dsh-ide-config-content"')
  assert.ok(end > start, '页面没有右侧内容区')
  return html.slice(start, end)
}

/**
 * 从整页 HTML 里切出某个域的内容（断言域内节用）。
 *
 * @param html - 整页 HTML。
 * @param domainId - 域 id。
 * @returns 该域片段（到下一个域之前）。
 */
function domainOf(html, domainId) {
  const marker = `data-ide-config-domain="${domainId}"`
  const start = html.indexOf(marker)
  assert.ok(start >= 0, `页面没有渲染域 ${domainId}`)
  const next = html.indexOf('data-ide-config-domain="', start + marker.length)
  return next === -1 ? html.slice(start) : html.slice(start, next)
}

test('★ ctx.ideConfig：apply() 提供登记簿；main 声明 panel 子槽；页面读到注册的节', async () => {
  const { exports, ctx, calls } = applied()

  // ① 注册面存在（cordis 的 ctx.provide），贡献方可以用 ctx.inject(['ideConfig']) 等它。
  assert.equal(typeof ctx.ideConfig?.register, 'function', 'apply() 没有把 ideConfig 登记簿挂到 ctx 上')
  assert.equal(typeof ctx.ideConfig.groups, 'function')
  assert.equal(typeof ctx.ideConfig.subscribe, 'function')

  // ② main 只声明节面板槽：页头的登录位已撤掉（登录是「首页」那一节的内容）。
  assert.deepEqual(
    registrationOf(calls, 'main').options.children,
    { 'ide.config.panel': { kind: 'list', scope: 'root' } },
    'main 没有声明 ide.config.panel 子槽',
  )

  // ③ 通过注册面注册一个假节 + 假 source，页面就渲染出它。
  const fake = fakeSource(readySnapshot({ enabled: true }, ['enabled']))
  ctx.ideConfig.register(fakeSection('alpha', 10, PAGE_FIELDS, fake.source))
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  assert.match(html, /data-ide-config-section="alpha"/, '页面没有渲染通过 ctx.ideConfig 注册的节')
  assert.ok(html.includes(PAGE_TEXT['field.enabled']), '节的字段没有渲染出来')
})

test('★ ctx.ideConfigNav：提供的域导航服务能切当前域（面板里「去主域配置」的跨 bundle 入口）', async () => {
  const { exports, ctx, calls } = applied()
  // ① apply() 把域导航入口 provide 到根上下文；面板（别的 bundle）inject 后调用。
  assert.equal(typeof ctx.ideConfigNav?.openDomain, 'function', 'apply() 没有 provide ideConfigNav 服务')

  const TYPE_DOMAIN = {
    id: 'typescript',
    order: 20,
    label: 'domain.typescript',
    description: 'domain.typescript.description',
  }
  ctx.ideConfig.register(fakeSection('toolchain.node', 10, [], fakeSource(readySnapshot({})).source, { domain: TYPE_DOMAIN }))
  ctx.ideConfig.register(fakeSection('language-service.typescript', 20, [], fakeSource(readySnapshot({})).source, { domain: TYPE_DOMAIN }))
  await exports.loadIdeConfig()

  // ② 默认选中第一个域（Node 所在域，就是 typescript）；从服务切走再切回来。
  ctx.ideConfigNav.openDomain('typescript')
  let html = renderPage(calls)
  assert.match(html, /aria-current="true"[^>]*data-ide-config-nav="typescript"/, '服务没有把当前域切到 typescript')

  // ③ 服务切到另一个域时 aria-current 跟着走（不是写死第一个）。
  const OTHER_DOMAIN = { id: 'python', order: 30, label: 'domain.python', description: 'domain.python.description' }
  ctx.ideConfig.register(fakeSection('toolchain.python', 10, [], fakeSource(readySnapshot({})).source, { domain: OTHER_DOMAIN }))
  await exports.loadIdeConfig()
  ctx.ideConfigNav.openDomain('python')
  html = renderPage(calls)
  assert.match(html, /aria-current="true"[^>]*data-ide-config-nav="python"/, '服务切域没有生效')
  assert.doesNotMatch(html, /aria-current="true"[^>]*data-ide-config-nav="typescript"/, '旧域仍然标着 aria-current')
})

test('★ 顶栏只留标题（登录移到首页）：固定不滚，没有说明句与推广条', async () => {
  const { exports, ctx, calls } = applied()
  ctx.ideConfig.register(
    fakeSection('alpha', 10, [{ key: 'port', type: 'number', label: 'field.port' }], fakeSource(readySnapshot({ port: 3000 })).source),
  )
  await exports.loadIdeConfig()
  const rendered = []
  const renderSlot = (key) => {
    rendered.push(key)
    return null
  }

  const html = renderPage(calls, { renderSlot })
  const topbarAt = html.indexOf('class="dsh-ide-config-topbar"')
  const titleAt = html.indexOf('class="dsh-ide-config-title"')
  const bodyAt = html.indexOf('class="dsh-ide-config-body"')

  assert.ok(topbarAt >= 0, '页面没有顶栏容器')
  assert.ok(titleAt > topbarAt, '标题不在顶栏容器里')
  assert.ok(titleAt < bodyAt, '标题应在内容区之前')
  assert.equal(html.includes('dsh-ide-config-header'), false, '页头还挂着登录位（登录已经移到首页）')
  assert.ok(!rendered.includes('ide.config.header'), '页面还在渲染页头登录位')
  // 用户要求删掉的两块：说明句与配套软件推广条都不该再出现在页头里。
  assert.doesNotMatch(html, /dsh-ide-config-intro/, '说明句还在（用户要求删除）')
  assert.doesNotMatch(html, /dsh-ide-config-promo/, '推广条还在（用户要求删除）')

  // 标题行仍是桌面端拖拽区（macOS 顶到红绿灯下面的回归）。
  assert.match(html, /<header[^>]*class="dsh-ide-config-titlebar"[^>]*data-window-drag/, '标题行没有标 data-window-drag')

  // 登录位整块都不在了：DOM 里不该再出现它的容器。
  assert.equal(html.includes('data-ide-config-header'), false, '页头还有登录位容器')
  /*
   * 页头"固定"的实现：**页面定高 + 页头在滚动口外，左侧分类与每个域的内容各自滚**。
   * 分类菜单是竖排，只用当前项浅底表达位置，不加整块灰底或右边框。
   *
   * 两种实现互斥：留着 sticky 但没有滚动容器，它不会生效；有 sticky 又有滚动容器，
   * 页头下面会透出内容。所以这里两个方向都钉住。
   */
  const styles = readFileSync(new URL('../src/client/styles.ts', import.meta.url), 'utf8')
  assert.match(styles, /\.dsh-ide-config-page\{[^}]*overflow:hidden/, '页面不是定高容器（页头会跟着内容滚走）')
  assert.match(styles, /\.dsh-ide-config-topbar\{[^}]*flex:none/, '页头不是固定的一段（flex:1 会把它拉长）')
  assert.match(styles, /\.dsh-ide-config-topbar\{[^}]*max-width:var\(--dsh-ide-column\)/, '页头没有和内容收在同一条文档列里')
  assert.doesNotMatch(
    styles,
    /\.dsh-ide-config-topbar\{[^}]*position:sticky/,
    '页头又用回了 sticky —— 现在它在滚动口外面，sticky 不生效，还会让人以为内容从它下面过',
  )
  assert.match(styles, /\.dsh-ide-config-nav\{[^}]*overflow-y:auto/, '左侧域菜单不是自己的滚动容器')
  assert.match(styles, /\.dsh-ide-config-nav\{[^}]*flex-direction:column/, '设置分类菜单不是竖排')
  assert.doesNotMatch(
    styles,
    /\.dsh-ide-config-nav\{[^}]*background:var\(--dsw-alias-bg-module-platform\)/,
    '域菜单又加回了灰色底板（和平台侧栏抢层级）',
  )
  assert.doesNotMatch(styles, /\.dsh-ide-config-tabs\{/, '节页签不应继续存在：分层目录才是域内切换入口')
  assert.match(styles, /\.dsh-ide-config-nav-sections\{/, '缺少域下节列表样式（三层目录要恢复）')
  assert.match(styles, /\.dsh-ide-config-nav-section-current\{/, '当前节缺少明确的选中态')
  assert.match(styles, /\.dsh-ide-config-nav-chevron\[data-expanded=true\]\{[^}]*transform:rotate\(90deg\)/, '目录箭头缺少展开态')
  assert.match(styles, /\.dsh-ide-config-nav-toggle\{/, '域行缺少折叠 / 展开按钮样式')
  assert.doesNotMatch(styles, /\.dsh-ide-config-(?:diagnostics|drawer)/, '只读信息入口或抽屉的样式还在')
  assert.match(styles, /\.dsh-ide-config-domain\{[^}]*overflow-y:auto/, '每个域的内容不是自己的滚动容器（切域会带着滚动位置）')
  assert.doesNotMatch(styles, /\.dsh-ide-config-header\{/, '页头登录位的样式还在')
  assert.doesNotMatch(styles, /\.dsh-ide-config-promo\{/, '推广位的样式还在（页面已经不再渲染它）')

  /*
   * 窄窗（≤840px）：域导航折成横向可滚的一行、节头与设置行改上下排。SSR 量不到
   * 断点，这里钉**结构**（类名 + 规则方向）；实际视觉由人工闸门验收（两套主题 ×
   * 三种宽度）。
   */
  const narrow = /@media \(max-width:840px\)\{([\s\S]*?)\n\}/.exec(styles)
  assert.notEqual(narrow, null, '没有窄窗断点（≤840px）')
  assert.match(narrow[1], /\.dsh-ide-config-nav\{[^}]*flex-direction:row/, '窄窗下域导航没有折成横向')
  assert.match(narrow[1], /\.dsh-ide-config-nav\{[^}]*overflow-x:auto/, '窄窗下域导航不能横向滚动')
  assert.match(narrow[1], /\.dsh-ide-config-section-head\{[^}]*flex-direction:column/, '窄窗下节头没有改成上下排')
  assert.match(narrow[1], /\.dsh-ide-config-nav-sections\{display:none\}/, '窄窗下横向分类只保留域，避免把两组子目录挤成一行')
  assert.match(
    narrow[1],
    /\.dsh-ide-config-row\{[^}]*grid-template-columns:minmax\(0,1fr\)/,
    '窄窗下设置行没有改成上下排（右栏控件会挤扁标题）',
  )

  // 深色主题靠语义令牌，而不是第二套颜色：新布局不许写死颜色。
  assert.doesNotMatch(styles, /#[0-9a-fA-F]{3,8}\b/, '样式里写死了十六进制颜色（深色主题不会跟着变）')
  assert.doesNotMatch(styles, /\brgba?\(|\bhsla?\(/, '样式里写死了 rgb / hsl 颜色（深色主题不会跟着变）')
})

test('★ 没有「只看已修改」：开关、过滤状态与文案全部删除（用户要求删掉那一行）', async () => {
  const { exports, ctx, calls } = applied()
  ctx.ideConfig.register(
    fakeSection(
      'alpha',
      10,
      [
        { key: 'port', type: 'number', label: 'field.port' },
        { key: 'message', type: 'string', label: 'field.message' },
      ],
      fakeSource(readySnapshot({ port: 3000, message: 'x' }, ['message'])).source,
    ),
  )
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  assert.doesNotMatch(html, /只看已修改/, '页面还有「只看已修改」筛选')
  assert.doesNotMatch(html, /data-ide-config-modified-only/, '页面还有修改筛选的结构标记')
  assert.equal(exports.setIdeConfigModifiedOnly, undefined, '筛选状态出口还在（开关没删干净）')
  // 筛选没了，行不能被筛掉：没改过的 port 和已改的 message 都要在。
  assert.match(html, /data-ide-config-row="port"/, '未修改的行被筛掉了')
  assert.match(html, /data-ide-config-row="message"/, '已修改的行不见了')
  // 字典里也不该再留着那条键（留着就会在别处被引用回来）。
  const locale = readFileSync(new URL('../src/client/locale/index.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(locale, /modifiedOnly/, '字典里还留着 modifiedOnly 键')
})

test('★ 跨域搜索：命中行按域/节分组并高亮，空结果有说明，点结果跳转并标亮', async () => {
  const { exports, ctx, calls } = applied()
  const JAVA = fakeDomain('java', 10, { description: 'domain.java.description' })
  const GIT = fakeDomain('git', 70)
  ctx.ideConfig.register(
    fakeSection('jdk', 10, PAGE_FIELDS, fakeSource(readySnapshot({ port: 3000 }, ['port'])).source, { domain: JAVA }),
  )
  ctx.ideConfig.register(
    fakeSection(
      'commit',
      20,
      [{ key: 'message', type: 'string', label: 'field.message' }],
      fakeSource(readySnapshot({ message: 'fix: demo' })).source,
      { domain: GIT },
    ),
  )
  await exports.loadIdeConfig()

  // ① 搜索框常驻顶栏；没输入时不显示结果区。
  const initial = renderPage(calls)
  assert.match(initial, /type="search"[^>]*placeholder="搜索设置、说明或当前值"/, '顶栏没有搜索框')
  assert.doesNotMatch(initial, /data-ide-config-results/, '空查询不该显示结果区')

  // ② 跨域命中：按「域 / 节」分组，行标题里的命中词包成 mark。
  exports.setIdeConfigQuery('端口')
  const found = renderPage(calls)
  assert.match(found, /data-ide-config-results/, '输入查询后没有结果区')
  assert.match(found, /data-ide-config-result-group="java\/jdk"/, '没有列出 Java / JDK 的命中')
  assert.match(found, /data-ide-config-result-row="port"/, '没有命中标题含「端口」的行')
  assert.match(found, /<mark>端口<\/mark>/, '命中词没有高亮')
  assert.match(found, /找到 1 项设置/, '没有报命中条数')
  assert.doesNotMatch(found, /data-ide-config-result-group="git\/commit"/, '不该命中不相关的 Git 节')

  exports.setIdeConfigQuery('提交信息')
  const foundOther = renderPage(calls)
  assert.match(foundOther, /data-ide-config-result-group="git\/commit"/, '跨域搜索没有命中 Git')

  // ③ 空结果：有标题 + 下一步提示，不是一块白屏。
  exports.setIdeConfigQuery('不存在的设置')
  const empty = renderPage(calls)
  assert.match(empty, /没有找到匹配的设置/, '空结果没有标题')
  assert.match(empty, /换一个关键词，或直接浏览左侧分类/, '空结果没有提示')
  assert.doesNotMatch(empty, /data-ide-config-result-group=/, '空结果不该有分组')

  // ④ 点结果：清搜索、切到目标域、选中目标节、标亮目标行。
  exports.jumpToIdeConfigRow('java', 'jdk', 'port')
  const jumped = renderPage(calls)
  assert.match(jumped, /type="search"[^>]*value=""/, '跳转后没有清空搜索框')
  assert.doesNotMatch(jumped, /data-ide-config-results/, '跳转后还停留搜索结果')
  assert.match(
    jumped,
    /data-ide-config-row="port" data-ide-config-highlighted="true"/,
    '跳转后目标行没有高亮',
  )
  assert.match(
    jumped,
    /aria-current="true"[^>]*data-ide-config-section-nav="jdk"/,
    '跳转后左侧目录没有高亮目标节',
  )
  assert.match(
    jumped,
    /aria-expanded="true"[^>]*data-ide-config-nav-toggle="java"/,
    '跳转后目标域没有在目录里自动展开',
  )
})

test('★ 页面空态：没有任何域时显示说明，不白屏', () => {
  const { calls } = applied()
  const html = renderPage(calls)
  assert.match(html, /class="dsh-ide-config-empty-title">还没有可配置项</, '没有域时没有空态')
  assert.match(html, /class="dsh-ide-config-empty-hint">装好一个开发工具插件后/, '空态没有第二句说明')
  assert.doesNotMatch(html, /class="dsh-ide-config-nav"/, '空态不该渲染空的域导航')
  assert.doesNotMatch(html, /data-ide-config-tutorial/, '空态没有导航，不该单独渲染教程入口')
})

// ── 票 02：域导航 + 域内节 ───────────────────────────────────────────────

/** 一个 Java 假域（用于"域导航 / 域内节"用例）。 */
const JAVA_DOMAIN = fakeDomain('java', 10, { description: 'domain.java.description' })

/** 一个 Git 假域（用于多域排序 / 计数用例）。 */
const GIT_DOMAIN = fakeDomain('git', 70)

test('★ 左侧是域→节分层树：默认折叠，点域展开，可折叠 / 再展开并高亮当前节', async () => {
  const { exports, ctx, calls } = applied()
  const BASE_GIT = fakeDomain('git', 70, { group: 'base' })
  // Java 域：JDK 1 条已修改 + Maven 1 条已修改 → 计数 2；Git 域：1 条。
  ctx.ideConfig.register(
    fakeSection(
      'jdk',
      10,
      [
        { key: 'home', type: 'path', label: 'field.binaryPath' },
        { key: 'enabled', type: 'boolean', label: 'field.enabled' },
      ],
      fakeSource(readySnapshot({ home: '/opt/jdk', enabled: true }, ['home'])).source,
      { domain: JAVA_DOMAIN },
    ),
  )
  ctx.ideConfig.register(
    fakeSection('maven', 20, [{ key: 'command', type: 'string', label: 'field.message' }], fakeSource(readySnapshot({ command: 'mvn' }, ['command'])).source, {
      domain: JAVA_DOMAIN,
    }),
  )
  ctx.ideConfig.register(fakeSection('git', 10, [{ key: 'message', type: 'string', label: 'field.message' }], fakeSource(readySnapshot({ message: 'x' }, ['message'])).source, { domain: BASE_GIT }))
  await exports.loadIdeConfig()

  const initial = renderPage(calls)
  const nav = navOf(initial)
  assert.match(nav, /data-ide-config-nav="git"/, '左侧没有 Git 域入口')
  assert.match(nav, /data-ide-config-nav="java"/, '左侧没有 Java 域入口')
  // 默认只列域，节目录收在域下面；点域的箭头或选中域才展开。
  assert.doesNotMatch(nav, /data-ide-config-section-nav=/, '默认不该把所有域的子目录都摊开')
  assert.match(nav, /aria-expanded="true"[^>]*data-ide-config-nav-group-toggle="base"/, '基础分组没有展开态')
  assert.match(nav, /aria-expanded="true"[^>]*data-ide-config-nav-group-toggle="extensions"/, '扩展分组没有展开态')
  assert.match(nav, /aria-expanded="false"[^>]*data-ide-config-nav-toggle="java"/, '折叠的 Java 域没有 aria-expanded=false 的展开按钮')
  assert.match(nav, /aria-label="展开 Java"/, '域展开按钮没有可读名称')
  // 基础分组整体先于扩展分组：Git（基础，70）显示在 Java（扩展，10）前面。
  assert.ok(nav.indexOf('data-ide-config-nav="git"') < nav.indexOf('data-ide-config-nav="java"'), '左侧导航没有按基础 / 扩展分组排序')
  // 默认当前域取导航中的第一项（基础分组里的 Git），不是全局 order 最小的 Java。
  assert.match(nav, /aria-current="true"[^>]*data-ide-config-nav="git"/, '默认当前域不是导航中的第一项')
  assert.match(initial, /<h2 class="dsh-ide-config-domain-title">Git<\/h2>/, '默认展示的域不是左侧第一项')

  // 导航不再显示域级已修改计数，也不再用 aria-label 把计数读出来。
  assert.doesNotMatch(nav, /dsh-ide-config-nav-count/, '域导航不该再渲染已修改数量')
  assert.doesNotMatch(nav, /已修改 [0-9]+/, '域导航不该再把已修改数量读给读屏')
  assert.match(nav, /class="dsh-ide-config-nav" aria-label="设置分类"/, '设置分类导航没有可读名字')
  for (const id of ['java', 'git']) {
    assert.match(nav, new RegExp(`<button type="button"[^>]*data-ide-config-nav="${id}"`), `域入口 ${id} 不是原生 button`)
  }
  assert.doesNotMatch(nav, /<div[^>]*data-ide-config-nav=/, '域入口又变回了 div（键盘不可达）')

  // 选中域：当前域展开自己的节目录；节按域内 order 排列，当前域仍带 aria-current。
  exports.openIdeConfigDomain('java', 'extensions')
  const switched = renderPage(calls)
  const expandedNav = navOf(switched)
  assert.match(expandedNav, /<button[^>]*aria-current="true"[^>]*data-ide-config-nav="java"/, '切域后 Java 没有 aria-current')
  assert.doesNotMatch(expandedNav, /<button[^>]*aria-current="true"[^>]*data-ide-config-nav="git"/, '切域后旧域还带 aria-current')
  assert.match(expandedNav, /data-ide-config-section-nav="jdk"/, 'Java 域展开后没有 JDK 节')
  assert.match(expandedNav, /data-ide-config-section-nav="maven"/, 'Java 域展开后没有 Maven 节')
  assert.ok(expandedNav.includes(PAGE_TEXT['section.jdk']) && expandedNav.includes(PAGE_TEXT['section.maven']), '节目录没有节标题')
  assert.ok(
    expandedNav.indexOf('data-ide-config-section-nav="jdk"') < expandedNav.indexOf('data-ide-config-section-nav="maven"'),
    '节目录没有按节 order 排列',
  )
  assert.match(expandedNav, /aria-expanded="true"[^>]*data-ide-config-nav-toggle="java"/, '选中后的 Java 域没有展开态')
  // 左侧目录已是唯一的分层入口，不再叠加一套重复的节页签。
  assert.doesNotMatch(switched, /data-ide-config-tabs=|role="tab"[^>]*data-ide-config-tab=/, '目录之外还在画重复的节页签')

  // 点箭头折叠当前域：节目录收起，但当前域与右侧内容保留；再点一次恢复。
  exports.toggleIdeConfigDomain('java')
  const folded = renderPage(calls)
  const foldedNav = navOf(folded)
  assert.doesNotMatch(foldedNav, /data-ide-config-section-nav="jdk"/, '折叠后 JDK 节目录还在')
  assert.match(foldedNav, /aria-expanded="false"[^>]*data-ide-config-nav-toggle="java"/, '折叠后箭头没有变回 aria-expanded=false')
  assert.match(foldedNav, /class="dsh-ide-config-nav-row dsh-ide-config-nav-row-current"[\s\S]*?data-ide-config-nav="java"/, '折叠当前域后域行没有恢复当前态')
  assert.match(folded, /<h2 class="dsh-ide-config-domain-title">Java<\/h2>/, '折叠只影响目录，不该换掉右侧当前域')
  exports.toggleIdeConfigDomain('java')
  assert.match(navOf(renderPage(calls)), /data-ide-config-section-nav="jdk"/, '再次展开后节目录没有回来')

  // 点节目录：当前节高亮跟着走；当前域仍是 Java。
  exports.openIdeConfigSection('java', 'maven', 'extensions')
  const atSection = navOf(renderPage(calls))
  assert.match(atSection, /<button[^>]*aria-current="true"[^>]*data-ide-config-section-nav="maven"/, '点节目录后 Maven 没有变成当前节')
  assert.doesNotMatch(atSection, /aria-current="true"[^>]*data-ide-config-section-nav="jdk"/, '旧节还带着当前态')
  assert.match(atSection, /<button[^>]*aria-current="true"[^>]*data-ide-config-nav="java"/, '切节后当前域丢了 aria-current')

  // Scroll spy：内容滚动同步当前节；回到域头后域行重新成为当前项，且不误改滚动请求。
  exports.syncIdeConfigActiveSection('java', 'jdk')
  const spied = renderPage(calls)
  const spiedNav = navOf(spied)
  assert.match(spiedNav, /aria-current="true"[^>]*data-ide-config-section-nav="jdk"/, 'scroll spy 同步当前节后，JDK 没有变成当前项')
  assert.doesNotMatch(spiedNav, /aria-current="true"[^>]*data-ide-config-section-nav="maven"/, 'scroll spy 后旧节还带着当前态')
  exports.syncIdeConfigActiveSection('java', undefined)
  const atHeader = renderPage(calls)
  assert.doesNotMatch(navOf(atHeader), /aria-current="true"[^>]*data-ide-config-section-nav=/, '回到域头后还有节带着当前态')
  assert.match(atHeader, /class="dsh-ide-config-nav-row dsh-ide-config-nav-row-current"[\s\S]*?data-ide-config-nav="java"/, '回到域头后域行没有恢复当前态')
})

test('★ 左侧导航按基础 / 扩展分组：基础域在前，未声明 group 的域默认归扩展', async () => {
  const { exports, ctx, calls } = applied()
  const baseGit = fakeDomain('git', 70, { group: 'base' })
  ctx.ideConfig.register(
    fakeSection('commit', 10, [{ key: 'message', type: 'string', label: 'field.message' }], fakeSource(readySnapshot({})).source, {
      domain: baseGit,
      translate: (key) => PAGE_TEXT[key] ?? key,
    }),
  )
  ctx.ideConfig.register(
    fakeSection('jdk', 10, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({})).source, {
      domain: JAVA_DOMAIN,
      translate: (key) => PAGE_TEXT[key] ?? key,
    }),
  )
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  const nav = navOf(html)
  const baseAt = nav.indexOf('data-ide-config-nav-group="base"')
  const extensionsAt = nav.indexOf('data-ide-config-nav-group="extensions"')
  assert.ok(baseAt >= 0, '左侧没有「基础」分组')
  assert.ok(extensionsAt >= 0, '左侧没有「扩展」分组')
  assert.ok(baseAt < extensionsAt, '基础分组应排在扩展分组之前')
  assert.ok(nav.indexOf('>基础<') >= 0 && nav.indexOf('>扩展<') >= 0, '分组标题没有走字典')
  const basePart = nav.slice(baseAt, extensionsAt)
  const extensionPart = nav.slice(extensionsAt)
  assert.match(basePart, /data-ide-config-nav="git"/, 'group=base 的 Git 域不在基础分组')
  assert.doesNotMatch(basePart, /data-ide-config-nav="java"/, 'Java 扩展域混进了基础分组')
  assert.match(extensionPart, /data-ide-config-nav="java"/, '未声明 group 的 Java 域没有默认归到扩展分组')
  assert.ok(
    nav.indexOf('data-ide-config-nav="git"') < nav.indexOf('data-ide-config-nav="java"'),
    '基础分组应整体先于扩展分组显示（不按全局 order 把扩展插到基础前面）',
  )
})

test('★ 「扩展」上方有教程入口：外链 dsh-site 教程，位于基础域之后、扩展分组之前', async () => {
  const { exports, ctx, calls } = applied()
  const baseGit = fakeDomain('git', 70, { group: 'base' })
  ctx.ideConfig.register(
    fakeSection('commit', 10, [{ key: 'message', type: 'string', label: 'field.message' }], fakeSource(readySnapshot({})).source, {
      domain: baseGit,
      translate: (key) => PAGE_TEXT[key] ?? key,
    }),
  )
  ctx.ideConfig.register(
    fakeSection('jdk', 10, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({})).source, {
      domain: JAVA_DOMAIN,
      translate: (key) => PAGE_TEXT[key] ?? key,
    }),
  )
  await exports.loadIdeConfig()

  const nav = navOf(renderPage(calls))
  const anchor = /<a[^>]*data-ide-config-tutorial=""[^>]*>/.exec(nav)?.[0]
  assert.notEqual(anchor, undefined, '左侧导航没有教程入口（或入口不是 <a> 外链）')
  assert.match(anchor, /class="dsh-ide-config-tutorial"/, '教程入口缺少专用样式类')
  assert.match(anchor, /href="https:\/\/dshremote\.cn\/docs\/guides\/ide-extensions"/, '教程入口没有指向 dsh-site 的教程地址')
  assert.match(anchor, /target="_blank"/, '教程入口没有在新标签页打开')
  assert.match(anchor, /rel="noopener noreferrer"/, '外链缺少 noopener noreferrer')
  assert.match(anchor, /aria-label="打开扩展安装教程（在新标签页打开）"/, '教程入口没有可读说明')
  assert.match(anchor, /title="打开扩展安装教程（在新标签页打开）"/, '教程入口没有悬停提示')
  assert.match(nav, /data-icon-stub="IconDeliverDocRegular"/, '教程入口没有用文档图标')
  assert.match(nav, /data-icon-stub="IconRightUpOutlineRegular"/, '教程入口没有外链角标')
  assert.ok(nav.includes('>扩展安装教程<'), '教程入口没有显示中文标题')

  const gitAt = nav.indexOf('data-ide-config-nav="git"')
  const tutorialAt = nav.indexOf('data-ide-config-tutorial')
  const extensionsAt = nav.indexOf('data-ide-config-nav-group="extensions"')
  assert.ok(gitAt >= 0 && tutorialAt > gitAt, '教程入口应在基础域之后')
  assert.ok(tutorialAt < extensionsAt, '教程入口应在「扩展」分组上方（不是分组里面或下方）')
  assert.ok(nav.indexOf('data-ide-config-nav="java"') > extensionsAt, 'Java 域仍应在扩展分组里')
})

test('★ 没有扩展域时（裸装基础 IDE）教程入口仍然显示，且不渲染空的「扩展」分组', async () => {
  const { exports, ctx, calls } = applied()
  const baseGit = fakeDomain('git', 70, { group: 'base' })
  ctx.ideConfig.register(
    fakeSection('commit', 10, [{ key: 'message', type: 'string', label: 'field.message' }], fakeSource(readySnapshot({})).source, {
      domain: baseGit,
      translate: (key) => PAGE_TEXT[key] ?? key,
    }),
  )
  await exports.loadIdeConfig()

  const nav = navOf(renderPage(calls))
  assert.doesNotMatch(nav, /data-ide-config-nav-group="extensions"/, '没有扩展域时不该出现空的「扩展」分组')
  const gitAt = nav.indexOf('data-ide-config-nav="git"')
  const tutorialAt = nav.indexOf('data-ide-config-tutorial')
  assert.ok(gitAt >= 0 && tutorialAt > gitAt, '裸装时教程入口应接在「基础」分组之后')
  assert.ok(tutorialAt > nav.lastIndexOf('</ul>'), '教程入口不该塞进域列表里')
})

test('★ 域头 + 域内节：可配置节按 order 纵向展示，目录展开后能直接定位；只读节不进主内容', async () => {
  const { exports, ctx, calls } = applied()
  const JAVA = fakeDomain('java', 10, { description: 'domain.java.description' })
  const sections = [
    ['jdk', 10, {}],
    ['maven', 20, {}],
    ['gradle', 30, {}],
    ['advanced', 90, { surface: 'diagnostics', description: 'section.advanced.description' }],
  ]
  for (const [id, order, extra] of sections) {
    const snapshot = id === 'jdk' ? readySnapshot({ enabled: true }, ['enabled']) : readySnapshot({ enabled: false })
    ctx.ideConfig.register(
      fakeSection(id, order, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(snapshot).source, {
        domain: JAVA,
        ...extra,
      }),
    )
  }
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  const java = domainOf(html, 'java')

  // ① 域头：h2 标题 + 域说明。
  assert.match(java, /<h2 class="dsh-ide-config-domain-title">Java<\/h2>/, '域头没有 h2 域标题')
  assert.match(java, /<p class="dsh-ide-config-domain-desc">只显示已安装的组件<\/p>/, '域头没有域说明')

  // ② 所有可配置节按 order 纵向展示；不再用节页签一次藏起其它节。
  const ids = [...java.matchAll(/data-ide-config-section="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(ids, ['jdk', 'maven', 'gradle'], '域内节顺序不对，或只读节混进了主内容')
  assert.doesNotMatch(java, /hidden=""/, '可配置节不该再被 hidden 藏起来（目录负责跳转，内容按节纵向铺开）')
  assert.doesNotMatch(java, /data-ide-config-tabs=|role="tab"[^>]*data-ide-config-tab=/, '左侧已有分层目录，不再叠加节页签')
  assert.ok(!java.includes('data-ide-config-section="advanced"'), '只读节不应出现在主内容区')
  assert.doesNotMatch(html, /data-ide-config-diagnostics/, '存在只读节时仍渲染了只读信息入口')

  // ③ 节头可见（h3 标题），每个节仍是带名字的 region。
  for (const [id, label] of [['jdk', 'JDK'], ['maven', 'Maven'], ['gradle', 'Gradle']]) {
    assert.match(java, new RegExp(`<h3 class="dsh-ide-config-section-title" data-ide-config-section-title="page">${label}</h3>`), `节 ${id} 没有可见 h3 标题`)
    assert.match(java, new RegExp(`<section[^>]*role="region"[^>]*aria-label="${label}"[^>]*data-ide-config-section="${id}"`), `节 ${id} 丢了 region 名字`)
  }

  // ④ 已修改的节头有「整节恢复默认」；没改过的没有。
  assert.match(java, /<button[^>]*data-ide-config-reset-section="jdk"[^>]*>整节恢复默认<\/button>/, '已修改的节没有整节恢复默认按钮')
  assert.doesNotMatch(java, /data-ide-config-reset-section="maven"/, '没修改的节不该有恢复默认按钮')

  // ⑤ 点目录里的 Maven：目录高亮当前节，域内三节仍都展示。
  exports.openIdeConfigSection('java', 'maven', 'extensions')
  const switched = renderPage(calls)
  const switchedNav = navOf(switched)
  assert.match(switchedNav, /aria-current="true"[^>]*data-ide-config-section-nav="maven"/, '点 Maven 后目录没有高亮当前节')
  assert.doesNotMatch(switchedNav, /aria-current="true"[^>]*data-ide-config-section-nav="jdk"/, '旧节还带着当前态')
  const switchedJava = domainOf(switched, 'java')
  assert.match(switchedJava, /data-ide-config-section="jdk"/, '点 Maven 后 JDK 节不该从内容里消失')
  assert.match(switchedJava, /data-ide-config-section="maven"/, 'Maven 节没有渲染')
  assert.match(switchedJava, /data-ide-config-section="gradle"/, '点 Maven 后 Gradle 节不该从内容里消失')
})

test('★ 面板按节 id 取：有面板的节渲染 ide.config.panel，没面板的节不渲染空盒子', async () => {
  const { exports, ctx, calls } = applied()
  const JAVA = fakeDomain('java', 10)
  ctx.ideConfig.register(
    fakeSection('jdk', 10, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({})).source, { domain: JAVA }),
  )
  ctx.ideConfig.register(
    fakeSection('java-ls', 20, [], fakeSource(readySnapshot({})).source, {
      domain: JAVA,
      // 语言服务卡片这类复杂面板自己承担可见标题（票 02 的可选开关，实现留给 04/07）。
      panelOwnsHeading: true,
    }),
  )
  await exports.loadIdeConfig()

  const panels = []
  const html = renderPage(calls, {
    usePanels: (selector) => selector(['java-ls']),
    renderSlot: (key, _owner, opts) => {
      panels.push({ key, only: opts?.only })
      return key === 'ide.config.panel' && opts?.only === 'java-ls'
        ? require_('react').createElement('div', { 'data-fake-panel': 'java-ls' }, '语言服务卡片')
        : null
    },
  })

  // 面板子槽只按节 id 取一次，id 就是节 id。
  assert.ok(
    panels.some((entry) => entry.key === 'ide.config.panel' && entry.only === 'java-ls'),
    '页面没有按节 id 渲染 ide.config.panel',
  )
  assert.ok(!panels.some((entry) => entry.only === 'jdk'), '没有面板的节也去取了面板（会渲染出空盒子）')
  assert.match(html, /data-fake-panel="java-ls"/, '有面板的节没有渲染面板')
  // 有面板、没有字段的节不算空节：不显示「这一节没有可配置项」。
  assert.ok(!html.includes(PAGE_TEXT.sectionEmpty), '有面板的空节不该显示空态')
})

test('★ 面板标题规则：单节可编辑节保留标题；声明 panelOwnsHeading 时只留无障碍标题', async () => {
  const one = applied()
  const SINGLE = fakeDomain('single', 10)
  one.ctx.ideConfig.register(
    fakeSection('beta', 10, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({})).source, { domain: SINGLE }),
  )
  await one.exports.loadIdeConfig()
  const single = renderPage(one.calls)
  assert.match(single, /<h3 class="dsh-ide-config-section-title" data-ide-config-section-title="page">乙节<\/h3>/, '单节域默认没有可见标题')

  const two = applied()
  const PANELLED = fakeDomain('panelled', 20)
  two.ctx.ideConfig.register(
    fakeSection('beta', 10, [], fakeSource(readySnapshot({})).source, { domain: PANELLED, panelOwnsHeading: true }),
  )
  await two.exports.loadIdeConfig()
  const html = renderPage(two.calls, { usePanels: (selector) => selector(['beta']) })
  assert.match(
    html,
    /<h3 class="dsh-ide-config-section-title dsh-ide-config-visually-hidden" data-ide-config-section-title="panel">乙节<\/h3>/,
    '面板承担标题时页面没有只留无障碍标题',
  )
  assert.match(html, /<section[^>]*role="region"[^>]*aria-label="乙节"[^>]*data-ide-config-section="beta"/, '面板承担标题的节丢了 region 名字')
  const styles = readFileSync(new URL('../src/client/styles.ts', import.meta.url), 'utf8')
  assert.match(styles, /\.dsh-ide-config-visually-hidden\{[^}]*clip:rect\(0,0,0,0\)/, '没有 visually-hidden 样式')
})

test('★ 旧节没有 domain：合成单节域，渲染为一个域入口 + 一个节，行为与旧页面一致', async () => {
  const { exports, ctx, calls } = applied()
  ctx.ideConfig.register(fakeSection('relay', 10, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({})).source))
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  const nav = navOf(html)
  // 合成域 id / label 直接来自节。
  assert.match(nav, /data-ide-config-nav="relay"/, '旧节没有被合成成单节域入口')
  assert.ok(nav.includes(PAGE_TEXT['section.relay']), '合成域入口文字不是节标题')
  assert.match(nav, /<button[^>]*aria-current="true"[^>]*data-ide-config-nav="relay"/, '单节域入口不是当前域')
  // 右侧：域头 + 节（结构仍是域 → 节）；域名 = 节名时标题只出现一次。
  assert.match(html, /<h2 class="dsh-ide-config-domain-title">中继连接<\/h2>/, '合成域没有域头')
  assert.match(
    html,
    /<h3 class="dsh-ide-config-section-title dsh-ide-config-visually-hidden" data-ide-config-section-title="domain">中继连接<\/h3>/,
    '合成域的节头没有保留无障碍标题',
  )
  assert.doesNotMatch(html, /class="dsh-ide-config-section-title" data-ide-config-section-title="page"/, '合成域把同一个标题渲染了两遍')
  assert.match(html, /data-ide-config-section="relay"/, '旧节的字段/面板没有渲染')
})

test('★ 半截域：只装了部分节时只显示已安装的节，域说明写明只显示已安装组件', async () => {
  const { exports, ctx, calls } = applied()
  const JAVA = fakeDomain('java', 10, { description: 'domain.java.description' })
  ctx.ideConfig.register(fakeSection('jdk', 10, [], fakeSource(readySnapshot({})).source, { domain: JAVA }))
  ctx.ideConfig.register(fakeSection('maven', 20, [], fakeSource(readySnapshot({})).source, { domain: JAVA }))
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  const java = domainOf(html, 'java')
  assert.ok(java.includes('只显示已安装的组件'), '缺省域没有写明只显示已安装组件')
  assert.ok(java.includes('data-ide-config-section="jdk"') && java.includes('data-ide-config-section="maven"'), '已安装的节没有渲染')
  for (const id of ['gradle', 'java-ls', 'jdtls', 'advanced']) {
    assert.ok(!java.includes(`data-ide-config-section="${id}"`), `没安装的节 ${id} 也渲染了（假装有组件）`)
  }
})

test('★ 既无字段又无面板的节显示空态；有面板的空节不显示', async () => {
  const { exports, ctx, calls } = applied()
  ctx.ideConfig.register(fakeSection('files', 10, [], fakeSource(readySnapshot({})).source))
  ctx.ideConfig.register(fakeSection('empty', 20, [], fakeSource(readySnapshot({})).source))
  await exports.loadIdeConfig()

  const html = renderPage(calls, {
    usePanels: (selector) => selector(['files']),
    renderSlot: (key, _owner, opts) =>
      key === 'ide.config.panel' && opts?.only === 'files'
        ? require_('react').createElement('div', { 'data-fake-panel': 'files' }, '文件设置面板')
        : null,
  })

  const filesStart = html.indexOf('data-ide-config-section="files"')
  const emptyStart = html.indexOf('data-ide-config-section="empty"')
  assert.ok(filesStart >= 0 && emptyStart > filesStart, '两个节没有渲染出来')
  const filesSection = html.slice(filesStart, emptyStart)
  const emptySection = html.slice(emptyStart)

  assert.match(filesSection, /data-fake-panel="files"/, '有面板的节没有渲染面板')
  assert.ok(!filesSection.includes(PAGE_TEXT.sectionEmpty), '有面板的空节不该显示空态')
  assert.ok(emptySection.includes(PAGE_TEXT.sectionEmpty), '既无字段又无面板的节要显示空态')
  assert.doesNotMatch(emptySection, /data-fake-panel/, '没有面板的节不该渲染面板')
})

test('★ 页面渲染：7 种字段类型、需重启/已修改徽标', async () => {
  const { exports, ctx, calls } = applied()
  const alpha = fakeSource(
    readySnapshot(
      {
        enabled: true,
        mode: 'safe',
        port: 3000,
        message: 'chore: update',
        binaryPath: '/usr/bin/tool',
        token: true,
        version: '1.2.3',
      },
      ['enabled', 'port'],
    ),
  )
  ctx.ideConfig.register(fakeSection('alpha', 10, PAGE_FIELDS, alpha.source))
  await exports.loadIdeConfig()

  const html = renderPage(calls)

  // 7 种字段类型各自的控件。
  assert.match(html, /data-ide-config-row="enabled"[\s\S]*?type="checkbox"[^>]*checked/, 'boolean 没有渲染成勾选状态的开关')
  assert.match(html, /data-ide-config-row="mode"[\s\S]*?<select/, 'enum 没有渲染成下拉')
  assert.match(html, /data-ide-config-row="mode"[\s\S]*?<option value="safe"[^>]*selected/, 'enum 没有选中当前候选')
  assert.match(html, /data-ide-config-row="port"[\s\S]*?type="number"[^>]*value="3000"/, 'number 没有渲染成数字框')
  assert.match(html, /data-ide-config-row="message"[\s\S]*?type="text"[^>]*value="chore: update"/, 'string 没有渲染成文本框')
  assert.match(html, /data-ide-config-row="binaryPath"[\s\S]*?type="text"[^>]*value="\/usr\/bin\/tool"/, 'path 没有渲染成文本框')
  assert.match(html, /data-ide-config-row="token"[\s\S]*?type="password"/, 'secret 没有渲染成密码框')
  assert.match(html, /data-ide-config-row="token"[\s\S]*?已设置/, 'secret 没有显示是否已设置')
  assert.match(html, /data-ide-config-row="version"[\s\S]*?1\.2\.3/, 'readonly 没有显示当前值')

  // 徽标：需重启 / 已修改；已修改的行有恢复默认按钮。
  assert.match(html, /data-ide-config-badge="reload"[^>]*>需重启/, 'requiresReload 行没有「需重启」徽标')
  assert.match(html, /data-ide-config-badge="modified"[^>]*>已修改/, 'overridden 行没有「已修改」标记')
  assert.match(html, /data-ide-config-reset-row="enabled"/, '已修改的行没有恢复默认按钮')
})

test('★ 失败隔离：一节出错只影响本节；unavailable / loading 各有文案', async () => {
  const { exports, ctx, calls } = applied()
  const broken = {
    read: async () => {
      throw new Error('network down')
    },
    write: async () => readySnapshot(),
    reset: async () => readySnapshot(),
  }
  const JAVA = fakeDomain('java', 10)
  ctx.ideConfig.register(fakeSection('alpha', 10, PAGE_FIELDS, broken, { domain: JAVA }))
  ctx.ideConfig.register(
    fakeSection('beta', 20, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({ enabled: true })).source, { domain: JAVA }),
  )
  ctx.ideConfig.register(
    fakeSection('gamma', 30, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({}, [], 'unavailable')).source, {
      domain: JAVA,
    }),
  )
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  // 坏节：可读原因（role="alert"）+ 重试按钮。
  assert.ok(html.includes('network down'), '失败节没有显示可读原因')
  assert.match(html, /role="alert"[^>]*>network down/, '失败原因没有用 role="alert" 读出来')
  assert.match(html, /data-ide-config-retry="alpha"/, '失败节没有重试按钮')
  // 好节照常渲染（同一域里另一节的值与控件都在）。
  assert.match(html, /data-ide-config-section="beta"[\s\S]*?type="checkbox"[^>]*checked/, '好节被坏节带崩了')
  // 不可用节：一句「这一节不可用」，不是错误。
  assert.match(html, /data-ide-config-section="gamma"[\s\S]*?这一节不可用/, 'unavailable 节没有文案')
  // 还没读的节：loading 占位（不是白屏、不是错误）。
  ctx.ideConfig.register(
    fakeSection('delta', 40, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], fakeSource(readySnapshot({})).source, { domain: JAVA }),
  )
  const later = renderPage(calls)
  assert.match(later, /data-ide-config-section="delta"[\s\S]*?正在读取/, 'loading 节没有占位文案')
})

test('★ 切域：openIdeConfigDomain 移动 aria-current 与 hidden，各域保留自己的滚动容器', async () => {
  const { exports, ctx, calls } = applied()
  const JAVA = fakeDomain('java', 10)
  const EDITOR = fakeDomain('editor', 50)
  ctx.ideConfig.register(fakeSection('jdk', 10, [], fakeSource(readySnapshot({})).source, { domain: JAVA }))
  ctx.ideConfig.register(fakeSection('files', 10, [], fakeSource(readySnapshot({})).source, { domain: EDITOR }))
  await exports.loadIdeConfig()

  // 默认第一个域当前。
  const initial = renderPage(calls)
  assert.match(initial, /<button[^>]*aria-current="true"[^>]*data-ide-config-nav="java"/, '默认当前域不是第一个域')
  assert.match(initial, /<section[^>]*class="dsh-ide-config-domain"[^>]*data-ide-config-domain="editor"[^>]*hidden/, '非当前域没有 hidden')

  // 切到编辑器域：aria-current 与 hidden 一起换。
  exports.openIdeConfigDomain('editor')
  const switched = renderPage(calls)
  assert.match(switched, /<button[^>]*aria-current="true"[^>]*data-ide-config-nav="editor"/, '切域后当前域没有跟着换')
  assert.doesNotMatch(switched, /<button[^>]*aria-current="true"[^>]*data-ide-config-nav="java"/, '切域后旧域还带着 aria-current')
  assert.match(switched, /<section[^>]*class="dsh-ide-config-domain"[^>]*data-ide-config-domain="java"[^>]*hidden/, '切域后旧域没有 hidden')
  assert.doesNotMatch(switched, /<section[^>]*class="dsh-ide-config-domain"[^>]*data-ide-config-domain="editor"[^>]*hidden/, '当前域被 hidden 了')
  // 每个域是独立的滚动容器（切域不会带着上一域的滚动位置）——结构断言在样式串里钉住。
  const styles = readFileSync(new URL('../src/client/styles.ts', import.meta.url), 'utf8')
  assert.match(styles, /\.dsh-ide-config-domain\[hidden\]\{display:none\}/, '非当前域没有用 hidden 藏起来')
})

test('★ 写入：boolean 立即写 + 乐观更新；失败回滚并显示行内错误', async () => {
  const { exports, ctx, calls } = applied()
  const writes = []
  let resolveWrite
  let rejectWrite
  const source = {
    read: async () => readySnapshot({ enabled: false }),
    write: (patch) => {
      writes.push(patch)
      return new Promise((resolve, reject) => {
        resolveWrite = resolve
        rejectWrite = reject
      })
    },
    reset: async () => readySnapshot(),
  }
  ctx.ideConfig.register(fakeSection('alpha', 10, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], source))
  await exports.loadIdeConfig()

  const pending = exports.writeIdeConfig('alpha', { enabled: true })
  // 请求还没回来，界面已经显示新值（乐观更新）。
  const optimistic = renderPage(calls)
  assert.match(optimistic, /type="checkbox"[^>]*\schecked/, '写入没有乐观更新（请求回来前界面还是旧值）')
  // 来源调用在串行队列里启动（一个微任务），仍然算"没有保存按钮的立即写"。
  await Promise.resolve()
  assert.deepEqual(writes, [{ enabled: true }], 'boolean 没有立即写')

  rejectWrite(new Error('保存被拒绝'))
  assert.equal(await pending, false, '失败的写入应返回 false')
  const rolledBack = renderPage(calls)
  assert.doesNotMatch(rolledBack, /type="checkbox"[^>]*\schecked/, '写入失败后没有回滚到旧值')
  assert.ok(rolledBack.includes('保存被拒绝'), '写入失败后没有显示行内错误原因')

  // 成功路径：返回来源的快照，界面停在服务器值上。
  const retry = exports.writeIdeConfig('alpha', { enabled: true })
  // 队列启动来源调用后再 resolve（否则 resolveWrite 还是上一次的）。
  await Promise.resolve()
  resolveWrite(readySnapshot({ enabled: true }, ['enabled']))
  await retry
  const saved = renderPage(calls)
  assert.match(saved, /type="checkbox"[^>]*\schecked/, '写入成功后没有显示来源返回的值')
})

test('★ 恢复默认：行级 reset([key])、节级 reset(所有 overridden 键)；失败保留现状', async () => {
  const { exports, ctx, calls } = applied()
  const alpha = fakeSource(readySnapshot({ enabled: true, port: 9 }, ['enabled', 'port']))
  ctx.ideConfig.register(
    fakeSection(
      'alpha',
      10,
      [
        { key: 'enabled', type: 'boolean', label: 'field.enabled' },
        { key: 'port', type: 'number', label: 'field.port' },
      ],
      alpha.source,
    ),
  )
  await exports.loadIdeConfig()

  await exports.resetIdeConfigRow('alpha', 'port')
  assert.deepEqual(alpha.calls.resets, [['port']], '行级恢复默认没有调 source.reset([key])')

  // 节级：剩下的 overridden 键（enabled）按字段顺序交给 source.reset。
  await exports.resetIdeConfigGroup('alpha')
  assert.deepEqual(alpha.calls.resets, [['port'], ['enabled']], '节级恢复默认没有把该节所有 overridden 键交给 source.reset')

  // 失败：保留现状 + 行内可读原因。
  alpha.setSnapshot(readySnapshot({ enabled: true }, ['enabled']))
  const failing = {
    read: alpha.source.read,
    write: alpha.source.write,
    reset: async () => {
      throw new Error('重置失败')
    },
  }
  ctx.ideConfig.register(fakeSection('beta', 20, [{ key: 'enabled', type: 'boolean', label: 'field.enabled' }], failing))
  await exports.loadIdeConfig()
  const failed = await exports.resetIdeConfigRow('beta', 'enabled')
  assert.equal(failed, false)
  const html = renderPage(calls)
  assert.match(html, /data-ide-config-section="beta"[\s\S]*?type="checkbox"[^>]*checked/, '恢复默认失败后不该清掉现状')
  assert.ok(html.includes('重置失败'), '恢复默认失败后没有显示可读原因')
})

test('★ 来源订阅：有 subscribe 的 source 在页面打开时被订阅，外部变化会刷新行', async () => {
  const { exports, ctx, calls } = applied()
  let snapshot = readySnapshot({ port: 1 })
  let emit
  let unsubscribed = false
  const source = {
    read: async () => snapshot,
    write: async () => snapshot,
    reset: async () => snapshot,
    subscribe: (listener) => {
      emit = listener
      return () => {
        unsubscribed = true
        emit = undefined
      }
    },
  }
  ctx.ideConfig.register(fakeSection('alpha', 10, [{ key: 'port', type: 'number', label: 'field.port' }], source))

  // 页面挂载才会订阅来源（SSR 不跑 effect，这里直接调页面用的 start）。
  const stop = exports.startIdeConfig()
  assert.equal(typeof emit, 'function', '有 subscribe 的 source 没有被订阅')
  await Promise.resolve()
  await Promise.resolve()

  snapshot = readySnapshot({ port: 2 })
  emit()
  await new Promise((resolve) => setTimeout(resolve, 0))

  const html = renderPage(calls)
  assert.match(html, /data-ide-config-row="port"[\s\S]*?value="2"/, '来源变化后页面没有刷新')

  stop()
  assert.equal(unsubscribed, true, '面板卸载时没有退订来源')
})

// ── 票 10（code review 修复）：滚动位置、键盘导航、未知域文案 ─────────────

test('★ 键盘导航 helper：方向键上下/左右移动（环绕）、Home/End 到首尾，其它键不处理（spec US25）', () => {
  const { exports } = applied()
  const { nextDomainIndex } = exports
  // 下一项：向下 / 向右等价，最后一项环绕回第一项。
  assert.equal(nextDomainIndex(0, 3, 'ArrowDown'), 1)
  assert.equal(nextDomainIndex(0, 3, 'ArrowRight'), 1)
  assert.equal(nextDomainIndex(2, 3, 'ArrowDown'), 0, '最后一项按「下一项」应环绕回第一项')
  // 上一项同理。
  assert.equal(nextDomainIndex(2, 3, 'ArrowUp'), 1)
  assert.equal(nextDomainIndex(0, 3, 'ArrowUp'), 2, '第一项按「上一项」应环绕到最后一项')
  // Home / End。
  assert.equal(nextDomainIndex(1, 4, 'Home'), 0)
  assert.equal(nextDomainIndex(1, 4, 'End'), 3)
  // Tab / Enter / Space 等交给浏览器原生行为（按钮本身可达可激活）。
  for (const key of ['Tab', 'Enter', ' ', 'Escape', 'a']) {
    assert.equal(nextDomainIndex(1, 3, key), undefined, `${key} 不该被域导航拦下`)
  }
  // 空列表 / 越界下标：没有目标。
  assert.equal(nextDomainIndex(0, 0, 'ArrowDown'), undefined)
  assert.equal(nextDomainIndex(-1, 3, 'ArrowDown'), undefined)
  assert.equal(nextDomainIndex(3, 3, 'ArrowDown'), undefined)
  // 只有一个域：方向键留在原地（不是 undefined —— 页面照常 preventDefault 并激活自己）。
  assert.equal(nextDomainIndex(0, 1, 'ArrowDown'), 0)
})

test('★ 域导航是列表：nav > ul > li，域入口是带 aria-current 的原生 button', async () => {
  const { exports, ctx, calls } = applied()
  const JAVA = fakeDomain('java', 10)
  const GIT = fakeDomain('git', 70, { group: 'base' })
  ctx.ideConfig.register(fakeSection('jdk', 10, [], fakeSource(readySnapshot({})).source, { domain: JAVA }))
  ctx.ideConfig.register(fakeSection('git', 10, [], fakeSource(readySnapshot({})).source, { domain: GIT }))
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  const nav = navOf(html)
  assert.match(nav, /class="dsh-ide-config-nav" aria-label="设置分类"/, '设置分类导航没有可读名字')
  assert.match(nav, /class="dsh-ide-config-nav-list" role="list"/, '分类导航不是列表（读屏听不出层级）')
  assert.equal((nav.match(/class="dsh-ide-config-nav-entry"/g) ?? []).length, 2, '每个域应是一个树节点')
  for (const id of ['git', 'java']) {
    assert.match(
      nav,
      new RegExp(`class="dsh-ide-config-nav-entry"[\\s\\S]{0,500}?<button[^>]*data-ide-config-nav="${id}"`),
      `域 ${id} 不是「树节点 + 原生按钮」`,
    )
  }
  assert.match(nav, /aria-current="true"[^>]*data-ide-config-nav="git"/, '当前域应带 aria-current（基础分组优先）')
  assert.match(nav, /data-ide-config-nav-group-toggle="base"/, '基础分组缺少折叠按钮')
  assert.match(nav, /class="dsh-ide-config-nav-group-title">基础</, '基础分组标题缺失')

  // 方向键 / Home / End 的接线在页面里（SSR 没有 DOM 事件，helper 由上面单测覆盖）。
  const pageSource = readFileSync(new URL('../src/client/page.tsx', import.meta.url), 'utf8')
  assert.match(pageSource, /nextDomainIndex\(visibleIndex, visibleDomains\.length, event\.key\)/, '页面没有接方向键 helper')
  assert.match(pageSource, /navButtonRefs\.current\.get\(nextDomain\.id\)\?\.focus\(\)/, '键盘移动后没有把焦点移到目标域')
  assert.match(pageSource, /openIdeConfigDomain\(nextDomain\.id, nextDomain\.group\)/, '键盘移动后没有激活目标域')
  assert.doesNotMatch(pageSource, /key === 'Tab'/, '页面不该自己拦 Tab（原生逐个可达）')
})

test('★ 只读节不进主导航 / 搜索，也不再渲染只读信息入口或抽屉', async () => {
  const { exports, ctx, calls } = applied()
  const EDITOR = fakeDomain('editor', 50, { group: 'base' })
  const RUN = { id: 'run', order: 60, group: 'base', label: '运行', description: '运行与启动的只读生效配置。' }
  ctx.ideConfig.register(
    fakeSection('alpha', 10, [{ key: 'port', type: 'number', label: 'field.port' }], fakeSource(readySnapshot({ port: 3000 })).source, {
      domain: EDITOR,
    }),
  )
  ctx.ideConfig.register(
    fakeSection('files', 20, [], fakeSource(readySnapshot({})).source, {
      domain: EDITOR,
      surface: 'diagnostics',
    }),
  )
  ctx.ideConfig.register(
    fakeSection('runs.general', 10, [], fakeSource(readySnapshot({})).source, {
      domain: RUN,
      surface: 'diagnostics',
    }),
  )
  await exports.loadIdeConfig()

  const panelIds = ['files', 'runs.general']
  const renderSlot = (key, _owner, opts) => {
    if (key !== 'ide.config.panel') return null
    if (opts?.only === 'files') return require_('react').createElement('div', { 'data-fake-panel': 'files' }, '文件只读面板')
    if (opts?.only === 'runs.general') return require_('react').createElement('div', { 'data-fake-panel': 'runs.general' }, '运行只读面板')
    return null
  }
  const initial = renderPage(calls, { renderSlot, usePanels: (selector) => selector(panelIds) })
  const initialNav = navOf(initial)

  // ① 主导航只有可配置域；纯只读域「运行」不占分类；只读节不占主内容区。
  assert.match(initialNav, /data-ide-config-nav="editor"/, '可配置的编辑器域没有入口')
  assert.doesNotMatch(initialNav, /data-ide-config-nav="run"/, '纯只读域「运行」仍占主导航')
  assert.doesNotMatch(initial, /data-ide-config-section="files"/, '只读节仍出现在主内容区')
  assert.doesNotMatch(initial, /data-ide-config-tabs=/, '单节域不该画页签条')
  assert.doesNotMatch(initial, /data-ide-config-diagnostics/, '顶栏仍渲染只读信息入口或抽屉')
  assert.doesNotMatch(initial, /data-fake-panel="files"|data-fake-panel="runs\.general"/, '只读节的面板仍被渲染')
  assert.equal(exports.openIdeConfigDiagnostics, undefined, '只读抽屉的打开出口还在')
  assert.equal(exports.closeIdeConfigDiagnostics, undefined, '只读抽屉的关闭出口还在')

  // ② 搜索只覆盖可配置节：命中设置行（端口），不命中只读节标题（文件）。
  exports.setIdeConfigQuery('端口')
  const searched = renderPage(calls, { renderSlot, usePanels: (selector) => selector(panelIds) })
  assert.match(searched, /data-ide-config-result-row="port"/, '搜索没有命中可配置行')
  exports.setIdeConfigQuery('文件')
  const diagnosticSearch = renderPage(calls, { renderSlot, usePanels: (selector) => selector(panelIds) })
  assert.match(diagnosticSearch, /没有找到匹配的设置/, '搜索仍把只读节当成普通设置结果')
  assert.doesNotMatch(diagnosticSearch, /data-ide-config-result-group=/, '只读节不该出现在搜索结果里')
})

test('★ 固定域头 + 分层定位：切域回到顶部，点节 / 行级结果滚到固定域头下方，滚动同步当前节', () => {
  const styles = readFileSync(new URL('../src/client/styles.ts', import.meta.url), 'utf8')
  assert.match(styles, /\.dsh-ide-config-domain-top\{[^}]*position:sticky;top:0/, '域头不是 sticky（滚动后会跟着内容走掉）')
  assert.match(styles, /\.dsh-ide-config-domain-top\{[^}]*background:var\(--dsw-alias-bg-base\)/, 'sticky 域头没有不透明背景，滚动内容会透出来')
  const pageSource = readFileSync(new URL('../src/client/page.tsx', import.meta.url), 'utf8')
  assert.match(pageSource, /container\.querySelector<HTMLElement>\('\.dsh-ide-config-domain-top'\)/, '行级定位没有读取固定域头高度')
  assert.match(pageSource, /container\.scrollTop = 0/, '切域 / 切节没有回到顶部')
  assert.match(pageSource, /const row = \[\.\.\.section\.querySelectorAll<HTMLElement>\('\[data-ide-config-row\]'\)\]/, '行级定位没有寻找目标行')
  assert.match(pageSource, /target\.getBoundingClientRect\(\)\.top - containerRect\.top/, '定位没有基于容器与目标行 / 节的相对位置')
  // 分层目录的接线：点击节滚动定位；内容滚动用 scroll spy 同步当前节。
  assert.match(pageSource, /openIdeConfigSection\(domain\.id, section\.id, domain\.group\)/, '点击节目录没有带域分组定位')
  assert.match(pageSource, /toggleIdeConfigDomain\(domain\.id\)/, '域箭头没有接折叠开关')
  assert.match(pageSource, /toggleIdeConfigGroup\(navGroup\.group\)/, '基础 / 扩展箭头没有接分组折叠开关')
  assert.match(pageSource, /container\.addEventListener\('scroll', schedule, \{ passive: true \}\)/, '内容容器没有监听 scroll')
  assert.match(pageSource, /syncIdeConfigActiveSection\(activeDomainId, currentSection\)/, '滚动时没有同步当前节')
  assert.match(pageSource, /target\?\.scrollIntoView\(\{ block: 'nearest', inline: 'nearest' \}\)/, '当前项不在导航视区时没有把它滚进可见区域')
})

test('★ 未知域文案：目录里出现本包字典没有的域（domain.kotlin）时导航显示 id，不露 locale 键', async () => {
  const { exports, ctx, calls } = applied()
  // 第三方插件声明的域：label / description 是它自己的 locale 键，本包字典没有。
  const KOTLIN = { id: 'kotlin', order: 25, label: 'domain.kotlin', description: 'domain.kotlin.description' }
  ctx.ideConfig.register(fakeSection('kotlin.settings', 10, [], fakeSource(readySnapshot({})).source, { domain: KOTLIN }))
  await exports.loadIdeConfig()

  const html = renderPage(calls)
  assert.match(html, /data-ide-config-nav="kotlin"/, '未知域没有入口（id 是稳定名字）')
  assert.doesNotMatch(html, /domain\.kotlin/, '导航露出了 locale 键名（用户看不懂）')
  assert.match(html, /class="dsh-ide-config-nav-label">kotlin</, '未知域文案没有回退到域 id')
  const kotlin = domainOf(html, 'kotlin')
  assert.doesNotMatch(kotlin, /domain\.kotlin\.description/, '未知域的说明露出了 locale 键名')
  assert.match(kotlin, /<h2 class="dsh-ide-config-domain-title">kotlin<\/h2>/, '未知域头也没有回退到 id')
})

// ── 首页：外壳自己的节 + 贡献方注入的分段 ──────────────────────────

test('★ 账号与远程节：归基础目录并排在最前、没有配置行、来源恒就绪', () => {
  const { ctx, calls } = applied({ keepHome: true })
  assert.ok(calls.effects.includes('dsh-ide-config: home section'), 'apply() 没有注册首页节')
  const home = ctx.ideConfig.groups().find((group) => group.id === 'home')
  assert.ok(home !== undefined, '登记簿里没有首页节')
  assert.equal(home.order, -10, '账号与远程应排在基础目录第一位')
  assert.equal(home.domain?.id, 'home', '账号与远程应有自己的域')
  assert.equal(home.domain?.group, 'base', '账号与远程归基础目录')
  assert.equal(home.domain?.description, 'home.description', '账号与远程的域说明要走字典')
  assert.deepEqual(home.fields, [], '首页不该有配置行（版本/登录都在面板里）')
  assert.equal(home.label, 'home.group', '节标题要走字典键')
  assert.notEqual(home.panelOwnsHeading, true, '账号与远程不再自己画品牌头')
})

test('★ 首页节面板：id 等于节 id，并声明 ide.config.home.section 子槽', () => {
  const { calls } = applied({ keepHome: true })
  const panel = registrationOf(calls, 'ide.config.panel')
  assert.equal(panel.options.id, 'home', '面板 id 必须就是节 id（页面按节 id 取面板）')
  assert.deepEqual(
    panel.options.children,
    { 'ide.config.home.section': { kind: 'list', scope: 'root' } },
    '首页面板没有声明分段槽',
  )
})

test('★ 账号与远程 SSR：贡献方分段 + 开源与客户端，不再带版本与更新', () => {
  const { exports } = applied({ keepHome: true })
  const html = render(exports.IdeConfigHome, {
    renderSlot: (name) => require_('react').createElement('div', { 'data-section': name }, '登录'),
  })
  assert.match(html, /data-ide-config-home=""/, '账号与远程根节点没有标记')
  assert.match(html, /data-ide-config-community=""/, '账号与远程底部没有「开源与客户端」区')
  assert.match(html, /data-ide-config-github=""/, '没有 GitHub 开源卡')
  assert.ok(!html.includes('DSH 开发工具'), '降级后的账号页不该再渲染品牌头')
  assert.ok(!html.includes('把 IDE 搬进 DSH'), '降级后的账号页不该再渲染宣传句')
  assert.ok(html.includes('data-section="ide.config.home.section"'), '没有渲染分段子槽')
  assert.ok(!html.includes('版本与更新'), '版本与更新属于插件自身，不该在账号与远程页')
  assert.ok(!html.includes('检查更新'), '检查更新不该在账号与远程页')
  assert.ok(!html.includes('IDE 工具集'), 'IDE 工具集版本行不该在账号与远程页')
  assert.ok(!html.includes('npmjs.com'), 'npm 链接不该在账号与远程页')
})

test('★ 检查更新：只查 npm 的 latest，失败只说一句失败', async () => {
  const { exports } = applied({ keepHome: true })
  assert.equal(exports.isNewer('0.9.0', '0.8.0'), true)
  assert.equal(exports.isNewer('0.7.9', '0.8.0'), false)
  assert.equal(exports.isNewer('0.8.0-rc.1', '0.8.0'), false, '预发布版比正式版旧')
  assert.equal(exports.compareVersions('1.10.0', '1.9.0'), 1, '按数字比，不是按字符串比')

  const fakeFetch = async (url) => {
    assert.equal(url, 'https://registry.npmjs.org/@zhangzhian/dsh-ide/latest')
    return { ok: true, json: async () => ({ version: '0.9.0' }) }
  }
  assert.equal(await exports.fetchLatestVersion(fakeFetch), '0.9.0')
  await assert.rejects(
    () => exports.fetchLatestVersion(async () => ({ ok: false, status: 503, json: async () => ({}) })),
    /HTTP 503/,
  )
})

// ── 基础包自带的 DSH Remote 下载入口（不依赖 dsh-remote 安装） ─────────────

test('★ 侧栏下载入口：展开态是下载卡 + 一个更多按钮；折叠态只留图标链接', () => {
  const { exports } = loadBundle()
  exports.resetDownloadPromoForTests()
  const wide = render(exports.SidebarPromo, { wide: true })
  assert.ok(wide.includes('data-dsh-ide-sidebar-promo'), '没有展开态入口')
  assert.ok(wide.includes('DSH Remote'))
  assert.ok(wide.includes('下载客户端'))
  assert.ok(wide.includes('href="https://dshremote.cn/download"'))
  assert.ok(wide.includes('target="_blank"'))
  assert.ok(wide.includes('rel="noopener noreferrer"'))
  assert.ok(wide.includes('aria-label="DSH Remote 下载入口"'))
  assert.ok(wide.includes('data-dsh-ide-sidebar-promo-settings=""'))
  assert.ok(wide.includes('aria-label="DSH Remote 下载入口设置"'))
  assert.ok(wide.includes('aria-haspopup="dialog"'))
  assert.equal((wide.match(/<button/g) ?? []).length, 1, '展开态卡片只保留一个更多按钮')
  assert.ok(!wide.includes('隐藏 1 天'), '暂停入口不该再挤在卡片上')
  assert.ok(!wide.includes('role="dialog"'), '没点设置就渲染了弹层')

  const rail = render(exports.SidebarPromo, { wide: false })
  assert.match(rail, /class="dsh-ide-config-sidebar-promo-rail"/)
  assert.ok(rail.includes('aria-label="下载 DSH Remote 客户端"'))
  assert.ok(!rail.includes('DSH Remote 下载入口设置'), '折叠态不该显示设置按钮')
  assert.ok(!rail.includes('关闭 DSH Remote 下载入口 1 天'), '折叠态不该显示暂停按钮')
})

test('★ 侧栏下载入口：暂停 24 小时 / 永久关闭时隐藏，重新打开恢复', () => {
  const { exports } = loadBundle()
  exports.resetDownloadPromoForTests()

  exports.snoozeDownloadPromo()
  const snoozed = exports.getDownloadPromoSnapshot()
  assert.equal(exports.isDownloadPromoShown(snoozed), false, '暂停期内还在显示')
  assert.equal(snoozed.enabled, true, '暂停不等于永久关闭')
  assert.equal(exports.isDownloadPromoShown(snoozed, (snoozed.dismissedUntil ?? 0) + 1), true, '到期后应恢复')
  assert.equal(render(exports.SidebarPromo, { wide: true }), '', '暂停期内仍渲染展开态')
  assert.equal(render(exports.SidebarPromo, { wide: false }), '', '暂停期内仍渲染折叠态')

  exports.setDownloadPromoEnabled(false)
  assert.equal(exports.isDownloadPromoShown(exports.getDownloadPromoSnapshot()), false)
  assert.equal(render(exports.SidebarPromo, { wide: true }), '', '永久关闭后仍渲染展开态')

  // 重新打开：清掉暂停，入口立即回来。
  exports.setDownloadPromoEnabled(true)
  const reopened = exports.getDownloadPromoSnapshot()
  assert.deepEqual(
    { enabled: reopened.enabled, dismissedUntil: reopened.dismissedUntil },
    { enabled: true, dismissedUntil: null },
  )
  assert.ok(render(exports.SidebarPromo, { wide: true }).includes('data-dsh-ide-sidebar-promo'))
  exports.resetDownloadPromoForTests()
})

test('★ 开源与客户端：GitHub 卡提供 Star 与源码入口，打开新标签页', () => {
  const { exports } = loadBundle()
  const html = render(exports.CommunitySection, {})
  assert.match(html, /data-ide-config-community=""/)
  assert.match(html, /data-ide-config-github=""/)
  assert.ok(html.includes('开源与客户端'))
  assert.ok(html.includes('zhanglaian/dsh-ide'))
  assert.ok(html.includes('https://github.com/zhanglaian/dsh-ide'))
  assert.ok(html.includes('在 GitHub 上 Star'))
  assert.ok(html.includes('查看源码'))
  assert.ok(html.includes('aria-label="在 GitHub 上 Star（在新标签页打开）"'), 'Star 的可访问名称要包含可见文字')
  assert.ok(html.includes('aria-label="查看源码（在新标签页打开）"'), '查看源码的可访问名称要包含可见文字')
  assert.ok(html.includes('MIT'))
  assert.ok(html.includes('target="_blank"'))
  assert.ok(html.includes('rel="noopener noreferrer"'))
  assert.ok(html.includes('data-ide-config-promo-section=""'), '同一节里还要有 DSH Remote 客户端卡')
})

test('★ 开源与客户端：DSH Remote 卡区分已显示 / 已隐藏 / 已暂停', () => {
  const { exports } = loadBundle()
  exports.resetDownloadPromoForTests()
  let html = render(exports.DownloadEntrySection, {})
  assert.match(html, /data-ide-config-promo-section=""/)
  assert.match(html, /data-state="shown"/)
  assert.ok(html.includes('DSH Remote 客户端'))
  assert.ok(html.includes('下载 DSH Remote'))
  assert.ok(html.includes('href="https://dshremote.cn/download"'))
  assert.ok(html.includes('aria-label="下载 DSH Remote（在新标签页打开）"'), '下载链接的可访问名称要包含可见文字')
  assert.ok(html.includes('已显示'))
  assert.ok(html.includes('在侧栏和「远程接入」下方显示下载入口'))
  assert.ok(html.includes('永久隐藏'))
  assert.ok(html.includes('「隐藏 1 天」只会暂停显示'))
  assert.match(html, /data-primitive="Switch"/)

  exports.setDownloadPromoEnabled(false)
  html = render(exports.DownloadEntrySection, {})
  assert.match(html, /data-state="hidden"/)
  assert.ok(html.includes('已隐藏'))
  assert.ok(!html.includes('>已显示<'))

  exports.setDownloadPromoEnabled(true)
  exports.snoozeDownloadPromo()
  html = render(exports.DownloadEntrySection, {})
  assert.match(html, /data-state="snoozed"/)
  assert.ok(html.includes('已暂停 1 天'))
  exports.resetDownloadPromoForTests()
})
