// **Git 客户端 bundle** 的贡献面冒烟测试（票 04 / dev-panel spec Testing Decisions · Seam 3）。
//
// 为什么值得写：右栏入口从「独立 Git 页签」改成「开发面板里的一页」，而这两件事
// 的失败方式全是**静默**的：
//
//   · 新槽名写错 → 面板里没有 Git 图标，一句错都不报；
//   · 旧 `sidebarRightTabs` 注册没删 → 右栏**同时**出现「Git」和「开发」两个入口
//     （票 04 的验收就是"右栏不再有独立 Git 页签"）；
//   · 旧 `sidebar.right.pane.tab` 正文没删 → 老会话恢复出一个孤儿页签；
//   · 底部工作台又注册回 Git 页 → 底部控制台的「＋」菜单里多出用户明确要删掉的入口。
//
// 票 06 起还多两处：`ctx.ideConfig` 的 Git 组与 `ide.config.panel` 的自定义面板。
// 组 id 与面板 id 必须同名（页面按组 id 取面板），写错也是静默的 —— 行下面一片空白。
// 票 13 起旧 `devtools.settings.tab` 页签必须一条都不剩（旧页已删，只剩提示）。
//
// 所以这里模拟平台加载器，真的跑一遍 `apply()`，断言"平台收到了什么"。
//
// 跑法：`pnpm --filter @zhangzhian/dsh-ide-git test`（脚本先 build）
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require_ = createRequire(import.meta.url)
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 平台在运行时提供的种子模块（只有这 9 个能被 require）。 */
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
    // 平台图标 / 基础组件：只被 JSX 引用，测试不渲染。用 Proxy 给任何名字一个
    // 组件替身（漏一个名字就会在 apply 的模块初始化时炸，这本身也是检查）。
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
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
function fakeContext() {
  const calls = {
    mount: [],
    tabTypes: [],
    slotsInjected: [],
    slotsRegistered: [],
    workbenchPanes: [],
    effects: [],
    ideConfigGroups: [],
  }
  const t = (key) => `zh:${key}`
  const locale = {
    bind: () => t,
    register() {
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
  // 底部工作台的服务照样提供：这样"没有注册 Git 页"才是真断言（插件若注册，这里会收到）。
  const workbench = {
    registerPane(pane) {
      calls.workbenchPanes.push(pane)
      return () => undefined
    },
    icons: { git: () => null },
  }
  const git = new Proxy({}, { get: () => async () => ({ ok: true, value: {} }) })
  /**
   * `ctx.ideConfig` 的假登记面（票 06）。
   *
   * 返回值必须是可调用的注销闭包 —— 真 cordis 的 `ctx.effect` 会收下它，
   * 假上下文这里先记录下来，测试再断言"组真的交出去了"。
   */
  const ideConfig = {
    register(group) {
      calls.ideConfigGroups.push(group)
      return () => undefined
    },
  }
  const inner = {
    remote: { git },
    ideConfig,
    slots,
    sidebarRight: {
      openResource() {},
      mounted: { getSnapshot: () => 'session-fixture', subscribe: () => () => undefined },
    },
    sidebarRightTabs: {
      register(definition) {
        calls.tabTypes.push(definition)
        return () => undefined
      },
    },
    locale,
    effect(disposer, label) {
      calls.effects.push(label)
      disposer?.()
    },
    inject(dependencies, callback) {
      // 与真 cordis 同形：回调里拿到的仍是同一个作用域。票 06 起 Git 用动态
      // `inject(['ideConfig'], …)` 等外壳提供登记面；外壳不在时这段不执行。
      return callback(inner)
    },
    devtoolsWorkbench: workbench,
  }
  const ctx = {
    remote: { $mount: async (contribution) => calls.mount.push(contribution) },
    get: () => undefined,
    inject(dependencies, callback) {
      calls.injected = dependencies
      return callback(inner)
    },
  }
  return { ctx, calls }
}

/** 一次性装载 + apply。 */
async function applied() {
  const { exports, required, id } = loadBundle()
  const { ctx, calls } = fakeContext()
  await exports.apply(ctx)
  return { exports, required, id, calls }
}

test('bundle id = 发布包名（加载器按它找 factory）', async () => {
  const { id } = await applied()
  assert.equal(id, '@zhangzhian/dsh-ide-git')
})

test('★ 向开发面板注册「Git」页（id=git、order=20、label 跟随语言）', async () => {
  const { calls } = await applied()
  const pane = calls.slotsRegistered.find((entry) => entry.options.name === 'devtools.panel.pane')
  assert.ok(pane, '没有向 devtools.panel.pane 注册 —— 开发面板里不会有 Git 图标')
  assert.equal(pane.options.id, 'git')
  assert.equal(pane.options.order, 20, '顺序：文件 10 → Git 20 → Maven 30 → 运行 40')
  assert.equal(typeof pane.options.label, 'function', 'label 必须是 thunk（切语言要重新取词）')
  assert.equal(pane.options.label(), 'zh:tab.title')
  assert.equal(typeof pane.component, 'function')
})

test('★ 旧「Git」右栏页签不再注册（页签类型 + 正文都退役）', async () => {
  const { calls } = await applied()
  assert.deepEqual(calls.tabTypes, [], '旧 sidebarRightTabs 注册必须删除，否则右栏会同时出现 Git 和开发两个入口')
  const oldBodies = calls.slotsRegistered.filter(
    (entry) => entry.options.name === 'sidebar.right.pane.tab',
  )
  assert.deepEqual(oldBodies, [], '旧 sidebar.right.pane.tab 正文必须删除，否则老会话恢复出孤儿页签')
})

test('★ 底部工作台不再注册 Git 页（用户要求：底部控制台里没有 git 菜单）', async () => {
  const { calls } = await applied()
  assert.deepEqual(
    calls.workbenchPanes,
    [],
    '底部控制台「＋」菜单里不能有 Git 页 —— Git 只由右栏开发面板（devtools.panel.pane）提供',
  )
})

test('★ IDE 配置：apply() 注册 Git 域三节（提交信息 10 + Git 路径 20 + 只读配置 90，同域描述一致）', async () => {
  const { calls } = await applied()
  assert.equal(calls.ideConfigGroups.length, 3, 'apply() 必须注册 Git 域的三节')
  const [group, pathGroup, configGroup] = calls.ideConfigGroups
  assert.equal(group.id, 'git')
  assert.equal(group.order, 10, '提交信息是 Git 域第一节：节内 order 10')
  assert.deepEqual(
    [group.domain.id, group.domain.order, group.domain.label, group.domain.description],
    ['git', 70, 'domain.git', 'domain.git.description'],
    '提交信息节必须挂在 Git 域（id=git / order=70）下',
  )
  assert.deepEqual(
    group.fields.map((field) => [field.key, field.type]),
    [['enabled', 'boolean']],
    '行里只有 enabled；模型/推理等级/提示词由面板负责',
  )
  assert.equal(typeof group.translate, 'function', '节必须带自己的 translate（Git 的 locale 键）')

  assert.equal(pathGroup.id, 'git.path', 'Git 路径是独立节（面板 id = 节 id）')
  assert.equal(pathGroup.order, 20, 'Git 路径在提交信息之后、只读配置之前')
  assert.deepEqual(pathGroup.domain, group.domain, '同域的三节必须给逐字一致的域描述')
  assert.deepEqual(
    pathGroup.fields.map((field) => [field.key, field.type]),
    [['path', 'path']],
    'Git 路径节只有一个 path 行',
  )
  assert.equal(typeof pathGroup.translate, 'function', 'Git 路径节也要带自己的 translate')

  assert.equal(configGroup.id, 'git.config', '只读配置是独立节（面板 id = 节 id）')
  assert.equal(configGroup.order, 90, '只读配置在 Git 域内 order 90')
  assert.deepEqual(configGroup.domain, group.domain, '同域的两节必须给逐字一致的域描述')
  assert.deepEqual(configGroup.fields, [], '只读标量留给面板，不拆成行')
  assert.ok(calls.effects.includes('dsh-devtools-git: ide config group'), '节注册要挂进 effect（卸载时能撤掉）')
})

test('★ IDE 配置：三节面板 id 分别 = 节 id；提交信息 / Git 路径 / 只读配置面板各自独立 SSR', async () => {
  const { calls } = await applied()
  const panels = calls.slotsRegistered.filter((entry) => entry.options.name === 'ide.config.panel')
  assert.deepEqual(
    panels.map((entry) => entry.options.id),
    ['git', 'git.path', 'git.config'],
    '三节各注册一块面板，id = 节 id（页面按节 id 取面板）',
  )
  for (const panel of panels) assert.equal(typeof panel.component, 'function')

  assert.ok(calls.slotsInjected.includes('shell.overlay'), 'Git 路径的目录选择对话框要挂到 shell.overlay')
  const picker = calls.slotsRegistered.find(
    (entry) =>
      entry.options.name === 'shell.overlay' && entry.options.id === 'devtools.git.directory-picker',
  )
  assert.ok(picker, '没有注册 Git 目录选择的 shell.overlay 宿主')
  assert.equal(typeof picker.component, 'function')

  const commitPanel = panels.find((entry) => entry.options.id === 'git')
  const html = renderToStaticMarkup(
    createElement(commitPanel.component, {
      initial: {
        settings: {
          enabled: true,
          provider: 'deepseek',
          model: 'deepseek-chat',
          reasoningEffort: 'high',
          prompt: 'prompt-from-fixture',
          defaultPrompt: 'builtin',
          configured: { enabled: false, provider: '', model: '', reasoningEffort: '', prompt: 'deployment' },
          customized: true,
          customizedKeys: ['enabled', 'provider', 'model', 'reasoningEffort', 'prompt'],
          persistent: true,
          available: true,
        },
        catalog: { providers: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }] },
      },
    }),
  )
  assert.match(html, /data-git-ai-panel="ok"/, '提交信息面板没有渲染就绪外壳')
  assert.match(html, /data-ai-prompt/, '提交信息面板里没有提示词编辑器')
  assert.match(html, /data-ai-provider/, '提交信息面板里没有 provider 编辑器')
  assert.ok(html.includes('prompt-from-fixture'), '提示词原文没渲染')
  assert.doesNotMatch(html, /data-git-loader-config/, '只读 loader 配置是独立节，不能再塞进提交信息面板')

  // Git 路径节：路径输入是普通行，面板只负责「选择目录…」按钮。
  const pathPanel = panels.find((entry) => entry.options.id === 'git.path')
  const pathHtml = renderToStaticMarkup(createElement(pathPanel.component))
  assert.match(pathHtml, /data-git-path-panel/, 'Git 路径面板没有渲染就绪外壳')
  assert.match(pathHtml, /data-git-path-choose/, 'Git 路径面板缺少选择目录按钮')
  assert.match(pathHtml, /settings\.gitPathChooseDirectory/, '选择目录按钮没走 locale')
  assert.doesNotMatch(pathHtml, /data-git-ai-panel|data-git-loader-config/, 'Git 路径面板不能夹带别的节')

  // 只读配置节：它自己的面板（id = git.config）渲染 14 个只读项 + 「改哪里」。
  const configPanel = panels.find((entry) => entry.options.id === 'git.config')
  const configHtml = renderToStaticMarkup(
    createElement(configPanel.component, {
      initialConfig: {
        logLevel: 'info',
        enabled: true,
        panel: true,
        tools: true,
        maxStatusBytes: 1,
        maxDiffBytes: 1,
        debounceMs: 1,
        pollMs: 1,
        mutateTimeoutMs: 1,
        repositoryScanMaxDepth: 4,
        repositoryScanIgnoredFolders: ['node_modules'],
        pullMode: 'merge',
        untrackedChanges: 'mixed',
        credentialHelper: '',
        rebaseWhenSync: false,
        pushAutoSync: true,
        allowForcePush: false,
        confirmForcePush: true,
        useForcePushIfIncludes: true,
        alwaysSignOff: false,
        allowNoVerifyCommit: false,
        confirmEmptyCommits: true,
        commitMessageEnabled: false,
        commitMessageProvider: '',
        commitMessageModel: '',
        commitMessagePrompt: '',
      },
    }),
  )
  assert.match(configHtml, /data-git-loader-config="ok"/, '只读配置面板没有渲染就绪外壳')
  assert.match(configHtml, /repositoryScanMaxDepth/, '只读配置缺键名（旧页搬丢了）')
  assert.match(configHtml, /pushAutoSync/, '只读配置「同步与安全」段搬丢了')
  assert.match(configHtml, /cordis\.patch\.yml/, '只读配置缺「改哪里」的说明')
  assert.doesNotMatch(configHtml, /data-git-ai-panel/, '只读配置面板不该再带提交信息编辑器')
  assert.doesNotMatch(configHtml, /class="dsh-git-settings"/, '旧设置页的外壳还在（那一页应该已删）')
})

test('★ 旧「开发工具 → Git」页签不再注册（旧页已删，只剩一句迁移说明也不再需要）', async () => {
  const { calls } = await applied()
  assert.deepEqual(
    calls.slotsRegistered.filter((entry) => entry.options.name === 'devtools.settings.tab'),
    [],
    '旧 devtools.settings.tab 注册必须删除 —— 否则「开发工具」里同一页面还有第二个入口',
  )
  assert.equal(
    calls.slotsInjected.includes('devtools.settings.tab'),
    false,
    '旧槽名连 inject 都不该再有',
  )
})

test('bundle 只 require 平台种子模块（漏一个就是浏览器里 require is not a function）', async () => {
  const { required } = await applied()
  for (const id of required) assert.ok(SEED_MODULES.includes(id), id)
})
