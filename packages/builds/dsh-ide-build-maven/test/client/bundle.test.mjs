// **lang-java 客户端 bundle** 的贡献面冒烟测试（票 14 / dev-panel spec Seam 3）。
//
// 票 14 把 Maven 工具窗搬进语言插件后，clients 的失败方式全是静默的：
//   · Remote 命名空间没挂上 → 面板第一次读 tree 就是"客户端没连上宿主"；
//   · `devtools.panel.pane` 的 id/order/label 写错 → 开发面板没有 Maven 图标；
//   · 项目配置的 Java 分组没注册 → 项目配置弹窗的工具链分组空着；
//   · bundle 漏出非种子 require → 浏览器里整块加载失败。
//
// 跑法：`pnpm --filter @zhangzhian/dsh-ide-build-maven test`（先 build）
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require_ = createRequire(import.meta.url)
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 平台运行时提供的种子模块。 */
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
      return new Proxy({}, { get: () => function Stub() { return null } })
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
 * @returns `{ ctx, calls }`。
 */
function fakeContext(options = {}) {
  const calls = {
    mount: [],
    slotsInjected: [],
    slotsRegistered: [],
    projectConfigGroups: [],
    toolActions: [],
    effects: [],
    locale: [],
    // devtools-ux-pass 票 02：Effective POM 只读页签（右栏类型 + 正文/标题 + openTab）。
    tabTypes: [],
    tabSeats: [],
    openedTabs: [],
    detect: [],
  }
  let mounted = options.mounted
  const mountedListeners = new Set()
  const mountedObservable = {
    getSnapshot: () => mounted,
    subscribe(listener) {
      mountedListeners.add(listener)
      return () => {
        mountedListeners.delete(listener)
      }
    },
  }
  /**
   * 模拟「屏幕上换了会话」。
   * @param next - 新会话 id。
   */
  const setMounted = (next) => {
    mounted = next
    for (const listener of [...mountedListeners]) listener()
  }
  const t = (key) => `zh:${key}`
  const locale = {
    bind: () => t,
    register(namespace, localeOrDictionaries, dictionary) {
      calls.locale.push({ namespace, localeOrDictionaries, dictionary })
      return () => undefined
    },
    getSnapshot: () => ({ revision: 0 }),
    subscribe: () => () => undefined,
  }
  const slots = {
    inject(name, callback) {
      calls.slotsInjected.push(name)
      return callback()
    },
    register(options, component) {
      const entry = { options, component, active: true }
      calls.slotsRegistered.push(entry)
      return () => {
        entry.active = false
      }
    },
  }
  const mavenNamespace = new Proxy(
    {
      async mavenDetect(sessionId) {
        calls.detect.push(sessionId)
        return options.probes?.[sessionId] ?? { ok: true, value: { maven: true } }
      },
    },
    { get: (target, property) => target[property] ?? (async () => ({ ok: true, value: {} })) },
  )
  const scoped = {
    remote: { devtoolsMaven: mavenNamespace },
    slots,
    locale,
    sidebarRight: { mounted: mountedObservable },
    effect(disposer, label) {
      calls.effects.push(label)
      const teardown = disposer?.()
      calls.effects.push(teardown)
    },
    inject(dependencies, callback) {
      if (dependencies.includes('devtoolsProjectConfigGroups')) {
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
        return callback({
          ...scoped,
          devtoolsWorkbench: {
            registerToolAction(action) {
              calls.toolActions.push(action)
              return () => {
                calls.toolActions = calls.toolActions.filter((item) => item !== action)
              }
            },
          },
        })
      }
      // devtools-ux-pass 票 02：右栏（页签类型注册表 + 打开面 + 正文/标题 seat）。
      if (dependencies.includes('sidebarRightTabs')) {
        return callback({
          ...scoped,
          sidebarRight: {
            openTab(kind, options) {
              calls.openedTabs.push({ kind, options })
            },
          },
          sidebarRightTabs: {
            register(definition) {
              calls.tabTypes.push(definition)
              return () => undefined
            },
            get: (kind) => calls.tabTypes.find((definition) => definition.kind === kind),
          },
        })
      }
      return callback(scoped)
    },
  }
  const ctx = {
    remote: { $mount: async (contribution) => calls.mount.push(contribution) },
    inject(dependencies, callback) {
      calls.injected = dependencies
      return callback(scoped)
    },
  }
  return { ctx, calls, setMounted }
}

/**
 * 一次性装载 + apply。
 * @param options - 透传 {@link fakeContext}。
 * @returns bundle 导出 + 调用记录 + 会话切换器。
 */
async function applied(options) {
  const { id, exports, required } = loadBundle()
  const { ctx, calls, setMounted } = fakeContext(options)
  await exports.apply(ctx)
  return { id, exports, required, calls, setMounted }
}

/** 等异步检测落地（检测是微任务 + Promise 链，一轮宏任务足够）。 */
function settle() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

/**
 * 当前仍然注册着的 `devtools.panel.pane` 条目。
 * @param calls - fakeContext 的调用记录。
 * @returns 条目列表。
 */
function activePanes(calls) {
  return calls.slotsRegistered.filter(
    (entry) => entry.options.name === 'devtools.panel.pane' && entry.active !== false,
  )
}

test('bundle id = 发布包名（加载器按它找 factory）', async () => {
  const { id } = await applied()
  assert.equal(id, '@zhangzhian/dsh-ide-build-maven')
})

test('★ 挂载自己的 Remote 命名空间 devtoolsMaven（不是复用 runs）', async () => {
  const { calls } = await applied()
  assert.equal(calls.mount.length, 1)
  assert.equal(calls.mount[0].package, '@zhangzhian/dsh-ide-build-maven')
  assert.deepEqual(
    calls.mount[0].descriptors.map((descriptor) => descriptor.method),
    ['mavenDetect', 'mavenTree', 'mavenDependencies', 'mavenRun', 'mavenExecutions', 'mavenCancel', 'mavenProfiles', 'mavenProfilesSave', 'mavenDependencyPom', 'mavenDownload', 'mavenEffectivePom'],
    '三个端点的描述符都要挂上；命名空间必须是 devtoolsMaven',
  )
  for (const descriptor of calls.mount[0].descriptors) assert.equal(descriptor.namespace, 'devtoolsMaven')
})

test('★ 开发面板「Maven」页：id=maven、order=30、label=zh:tab.maven', async () => {
  const { calls } = await applied()
  const pane = calls.slotsRegistered.find((entry) => entry.options.name === 'devtools.panel.pane')
  assert.ok(pane, '没有注册 devtools.panel.pane —— 开发面板里不会有 Maven 图标')
  assert.equal(pane.options.id, 'maven')
  assert.equal(pane.options.order, 30, '顺序：文件 10 → Git 20 → Maven 30 → 运行 40')
  assert.equal(typeof pane.options.label, 'function')
  assert.equal(pane.options.label(), 'zh:tab.maven')
  assert.equal(typeof pane.component, 'function')
})

test('★★ Maven 页按会话动态注册：Maven 工程挂页、非 Maven 工程卸页、切回来用缓存', async () => {
  const { calls, setMounted } = await applied({
    mounted: 's_maven',
    probes: {
      s_maven: { ok: true, value: { maven: true } },
      s_plain: { ok: true, value: { maven: false } },
    },
  })
  await settle()
  assert.equal(calls.detect.length, 1)
  assert.equal(calls.detect[0], 's_maven', '只问屏幕上的会话')
  assert.equal(activePanes(calls).length, 1, 'Maven 工程必须出现 Maven 页')

  setMounted('s_plain')
  await settle()
  assert.equal(activePanes(calls).length, 0, '非 Maven 工程不该出现 Maven 页')
  assert.equal(calls.detect.at(-1), 's_plain')

  const detectsBefore = calls.detect.length
  setMounted('s_maven')
  await settle()
  assert.equal(activePanes(calls).length, 1, '切回 Maven 工程要重新挂页')
  assert.equal(calls.detect.length, detectsBefore, '同一会话的检测结果要缓存（切来切回不重复问）')
})

test('★ Maven 探测失败（宿主没连上）保持当前页面：不能因为一次失败把入口藏掉', async () => {
  const { calls } = await applied({
    mounted: 's_maven',
    probes: { s_maven: { ok: false, error: { code: 'unavailable', message: 'gateway down' } } },
  })
  await settle()
  assert.equal(activePanes(calls).length, 1, '检测失败不是「不是 Maven 工程」的证据')
})

test('★ 入口源码：Maven 页 gate 走 sidebarRight.mounted + mavenDetect + register/dispose', () => {
  const index = readFileSync(new URL('../../src/client/index.tsx', import.meta.url), 'utf8')
  assert.match(index, /createPaneGate\(\)/u, '与 Gradle 页共用共享 gate')
  assert.match(index, /scoped\.inject\(\['sidebarRight'\]/u, '必须跟随屏幕上挂载的会话')
  assert.match(index, /mavenDetect\(sessionId\)/u, 'gate 的判据是 mavenDetect（不猜）')
  assert.match(index, /paneVisible\.subscribe\(apply\)/u, '可见性变化要真的 register/dispose 槽条目')
})

test('★ Maven 字形：官方能对上的用平台图标，自绘字形按 {size} 直出（16 网格 / 1.3 描边）', async () => {
  const { exports } = await applied()
  for (const name of ['IconMaven', 'IconSkipTests', 'IconDoc']) {
    const Icon = exports[name]
    assert.equal(typeof Icon, 'function', `自绘字形必须从 client 入口导出（${name}）`)
    const element = Icon({ size: 20 })
    assert.equal(element.props.width, 20, `${name} 的 width 必须跟随请求的 size`)
    assert.equal(element.props.height, 20)
    assert.equal(element.props.viewBox, '0 0 16 16', `${name} 必须画在平台 16 网格上`)
    // 字形可以由多个形状组成（Skip Tests = 圆圈 + 斜杠）：逐个形状查描边。
    const raw = element.props.children
    const shapes = Array.isArray(raw) ? raw.flat(Infinity) : [raw]
    assert.ok(shapes.length > 0, `${name} 至少要画一个形状`)
    for (const shape of shapes) {
      assert.equal(shape.props.stroke, 'currentColor', `${name} 的颜色必须来自 currentColor`)
      assert.equal(shape.props.strokeWidth, '1.3', `${name} 必须用平台 Medium 描边权重`)
    }
  }

  // 工具窗里不再有第二套图标路径表：刷新/下载/折叠/勾选/警告/齿轮都走平台。
  // 「停止执行」已收进任务中心（底部状态条），工具窗不再有行内停止按钮。
  const pane = readFileSync(new URL('../../src/client/maven-pane.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(pane, /<svg/, 'maven-pane 不许再内联 svg（平台没有的住 icons.tsx）')
  assert.doesNotMatch(pane, /ICON_PATHS/, '旧的图标路径表应已删除')
  for (const icon of ['IconRefreshOutlineMedium', 'IconDownloadOutlineMedium', 'IconChevronRightOutlineRegular', 'IconCheckOutlineMedium', 'IconWarningOutlineMedium', 'IconSettingsOutlineRegular', 'IconLoadingOutlineRegular']) {
    assert.match(pane, new RegExp(icon), `maven-pane 缺少平台图标 ${icon}`)
  }
  // 票 05：Execute 从工具栏移走（双击 / 右键菜单 / 工具动作承接），pane 不再需要 Play 图标。
  assert.doesNotMatch(pane, /IconPlayOutlineMedium/u, '工具栏收敛后不该再引用 Play 图标')
})

test('★ 项目配置 Java 分组：jdk/maven + env + runDefaults（D-B3-4 从 runs 搬到本包）', async () => {
  const { calls } = await applied()
  const java = calls.projectConfigGroups.find((group) => group.languageId === 'java')
  assert.ok(java, '没有注册 Java 项目配置分组 —— 项目配置弹窗工具链分组会空着')
  assert.deepEqual(java.toolchains, ['jdk', 'maven'])
  assert.equal(java.env, true)
  assert.equal(java.runDefaults, true)
})

test('★ 票 05：工作台在时注册 `maven.execute` 工具动作（mode=run / paneId=maven，图标是组件）', async () => {
  const { calls } = await applied()
  assert.equal(calls.toolActions.length, 1, '工作台在时必须注册且只注册一个 Maven 工具动作')
  const action = calls.toolActions[0]
  assert.equal(action.id, 'maven.execute', '动作 id 是跨 bundle 契约串（runs 客户端按它找）')
  assert.equal(action.paneId, 'maven')
  assert.equal(action.mode, 'run')
  assert.equal(typeof action.title, 'function')
  assert.equal(action.title(), 'zh:action.execute', '标题跟随语言（每次调用重新取）')
  assert.equal(typeof action.icon, 'function', '图标必须是组件（票 10 的契约），不是 emoji/渲染结果')
  assert.equal(typeof action.execute, 'function')
  // `effect` 卸载时注销：注册函数返回的退订函数被 effect 收着（fakeContext.effect 已调用）。
  const effectLabels = calls.effects.filter((entry) => typeof entry === 'string')
  assert.ok(
    effectLabels.includes('dsh-devtools-build-maven: maven tool action'),
    '注册/注销必须挂在 effect 上（工作台卸载时动作一起消失）',
  )
})

test('★ 票 02：Effective POM 注册成右栏只读页签（类型 + 正文/标题 seat）', async () => {
  const { calls } = await applied()
  const type = calls.tabTypes.find((definition) => definition.kind === 'maven-effective-pom')
  assert.ok(type, '没有注册 maven-effective-pom 右栏页签类型 —— 右键菜单会退化成一句提示')
  assert.equal(type.id, '@zhangzhian/dsh-ide-build-maven:effective-pom')
  assert.equal(type.multiple, true, '每个模块右键一次要开自己的页签，不能互相顶掉')
  assert.equal(typeof type.title, 'function')
  for (const seat of ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title']) {
    const entry = calls.slotsRegistered.find(
      (candidate) => candidate.options.name === seat && candidate.options.key === type.id,
    )
    assert.ok(entry, `页签 ${seat === 'sidebar.right.pane.tab' ? '正文' : '标题'}没挂到 ${seat}`)
    assert.equal(typeof entry.component, 'function')
  }
  // 正文/标题注册句柄必须挂在 effect 上（插件停用时一起撤销）。
  const labels = calls.effects.filter((entry) => typeof entry === 'string')
  assert.ok(labels.includes('dsh-devtools-build-maven: effective pom tab type'), '页签类型注册没走 effect')
  assert.ok(labels.includes('dsh-devtools-build-maven: effective pom tab body'), '页签正文注册没走 effect')
})

test('★ 面板：有 Repositories 分组（对齐 IDEA）、无组头计数、Effective POM 只走页签（源码审计）', () => {
  const pane = readFileSync(new URL('../../src/client/maven-pane.tsx', import.meta.url), 'utf8')
  assert.match(pane, /repositories/u, 'Repositories 分组要渲染（IDEA 的树里有）')
  assert.doesNotMatch(pane, /group\.count/u, '组头不再渲染计数')
  assert.doesNotMatch(pane, /maven\.section\.effectivePom|maven\.effectivePomHint|dsh-maven-pom\b/u, '面板内不再有 Effective POM 区块/过时文案')
  assert.doesNotMatch(pane, /maven\.noneInPom/u, 'Profiles 空时整段不渲染（不再有空态提示）')
  assert.match(pane, /profilesSectionVisible\(/u, 'Profiles 段渲染由纯函数判定')
  assert.match(pane, /showEffectivePom/u, 'Effective POM 入口仍存在（只改去向：打开只读页签）')
})

test('★ 票 02：被推翻的 locale key 不再被任何客户端代码引用', () => {
  const removed = [
    'maven.repo.noId',
    'maven.noneInPom',
    'maven.section.effectivePom',
    'maven.effectivePomHint',
    // 依赖树按 IDEA 口径收敛：scope 过滤行与 direct chip 删除。
    'maven.scopeFilter',
    'maven.scopeAll',
    'maven.deps.direct',
    'maven.deps.expandHint',
    'maven.chip.managed',
  ]
  const clientRoot = join(packageRoot, 'src', 'client')
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.tsx?$/u.test(entry.name)) continue
      const source = readFileSync(full, 'utf8')
      for (const key of removed) {
        assert.doesNotMatch(source, new RegExp(key.replaceAll('.', '\\.'), 'u'), `${full} 还在引用已删除的 key ${key}`)
      }
    }
  }
  walk(clientRoot)
})

test('bundle 只 require 平台种子模块（漏一个就是浏览器里 require is not a function）', async () => {
  const { required } = await applied()
  for (const id of required) assert.ok(SEED_MODULES.includes(id), id)
})
