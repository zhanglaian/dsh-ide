// **Gradle 客户端 bundle** 的贡献面冒烟测试（票 04）。
//
// clients 的失败方式全是静默的：
//   · Remote 命名空间没挂上 → 面板第一次读模型就是"客户端没连上宿主"；
//   · `devtools.panel.pane` 的 id/order/label 写错 → 开发面板没有 Gradle 图标；
//   · 项目配置的 Java 分组没注册 → 项目配置弹窗里没有 Gradle 工具链字段；
//   · bundle 漏出非种子 require → 浏览器里整块加载失败。
//
// 跑法：`pnpm --filter @zhangzhian/dsh-ide-build-gradle test`（先 build）。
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
    if (id === 'react-dom') return { createPortal: () => null }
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
 *
 * `probes` 按会话给 `gradleDetect` 的结果：面板页的注册/注销现在由
 * `sidebarRight.mounted` + 检测结果驱动（票 05 追加）。
 * @param options - `mounted` 初始会话；`probes` 会话 → 探针结果。
 * @returns `{ ctx, calls, setMounted }`。
 */
function fakeContext(options = {}) {
  const calls = {
    mount: [],
    slotsInjected: [],
    slotsRegistered: [],
    projectConfigGroups: [],
    effects: [],
    locale: [],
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
  const gradleNamespace = {
    async gradleDetect(sessionId) {
      calls.detect.push(sessionId)
      const result = options.probes?.[sessionId]
      return result ?? { ok: true, value: { gradle: true, source: 'wrapper' } }
    },
  }
  const scoped = {
    remote: { devtoolsGradle: gradleNamespace },
    slots,
    locale,
    sidebarRight: { mounted: mountedObservable },
    effect(disposer, label) {
      calls.effects.push(label)
      const teardown = disposer?.()
      calls.effects.push(teardown)
    },
    // 文件导航 / 项目配置在单测组合里缺席（getter 返回 undefined，入口应降级）。
    get: () => undefined,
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
 * 当前**仍然注册着**的 `devtools.panel.pane` 条目。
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
  assert.equal(id, '@zhangzhian/dsh-ide-build-gradle')
})

test('★ 挂载自己的 Remote 命名空间 devtoolsGradle（十个端点逐个对账）', async () => {
  const { calls } = await applied()
  assert.equal(calls.mount.length, 1)
  assert.equal(calls.mount[0].package, '@zhangzhian/dsh-ide-build-gradle')
  assert.deepEqual(
    calls.mount[0].descriptors.map((descriptor) => descriptor.method),
    [
      'gradleDetect',
      'gradleModel',
      'gradleDependencies',
      'gradleRun',
      'gradleInstall',
      'gradleReveal',
      'gradleResolve',
      'gradleOffline',
      'gradleOfflineSet',
      'gradleDaemon',
    ],
    '票 03 的端点描述符一个不能少（面板只读这个命名空间）',
  )
  for (const descriptor of calls.mount[0].descriptors) assert.equal(descriptor.namespace, 'devtoolsGradle')
})

test('★ 开发面板「Gradle」页：id=gradle、order=35、label=zh:tab.gradle', async () => {
  const { calls } = await applied()
  await settle()
  const pane = activePanes(calls)[0]
  assert.ok(pane, '没有注册 devtools.panel.pane —— 开发面板里不会有 Gradle 图标')
  assert.equal(pane.options.id, 'gradle')
  assert.equal(pane.options.order, 35, '顺序：文件 10 → Git 20 → Maven 30 → Gradle 35 → 运行 40')
  assert.equal(typeof pane.options.label, 'function')
  assert.equal(pane.options.label(), 'zh:tab.gradle', 'label 必须跟随语言（每次调用重新取）')
  assert.equal(typeof pane.component, 'function')
})

test('★★ 面板页按会话动态注册：Gradle 工程挂页、非 Gradle 工程卸页、切回来用缓存', async () => {
  const { calls, setMounted } = await applied({
    mounted: 's_gradle',
    probes: {
      s_gradle: { ok: true, value: { gradle: true, source: 'none' } },
      s_plain: { ok: true, value: { gradle: false, source: 'none' } },
    },
  })
  await settle()
  assert.equal(calls.detect.length, 1)
  assert.equal(calls.detect[0], 's_gradle', '只问屏幕上的会话')
  assert.equal(activePanes(calls).length, 1, 'Gradle 工程必须出现 Gradle 页（命令没配也一样：空态可自救）')

  // 切到非 Gradle 工程：页面必须消失（不能只剩一个只能显示空态的入口）。
  setMounted('s_plain')
  await settle()
  assert.equal(activePanes(calls).length, 0, '非 Gradle 工程不该出现 Gradle 页')
  assert.equal(calls.detect.at(-1), 's_plain')

  // 切回已检测过的会话：命中会话级缓存，不再问宿主。
  const detectsBefore = calls.detect.length
  setMounted('s_gradle')
  await settle()
  assert.equal(activePanes(calls).length, 1, '切回 Gradle 工程要重新挂页')
  assert.equal(calls.detect.length, detectsBefore, '同一会话的检测结果要缓存（切来切回不重复问）')
})

test('★ 探测失败（宿主没连上）保持当前页面：不能因为一次失败把入口藏掉', async () => {
  const { calls } = await applied({
    mounted: 's_gradle',
    probes: { s_gradle: { ok: false, error: { code: 'unavailable', message: 'gateway down' } } },
  })
  await settle()
  assert.equal(activePanes(calls).length, 1, '检测失败不是「不是 Gradle 工程」的证据')
})

test('★ 入口源码：会话级 gate 直接用共享 createPaneGate（默认可见）+ subscribe(apply)', () => {
  const index = readFileSync(new URL('../../src/client/index.tsx', import.meta.url), 'utf8')
  assert.match(index, /createPaneGate\(\)/, '入口直接用共享 createPaneGate（本包不再包一层同名 delegator）')
  assert.doesNotMatch(index, /createPaneVisibility/, 'pane-visibility 代理已删除，不要再绕一层')
  assert.match(index, /scoped\.inject\(\['sidebarRight'\]/u, '必须跟随屏幕上挂载的会话')
  assert.match(index, /gradleDetect\(sessionId\)/u, 'gate 的判据是 gradleDetect（不是猜）')
  assert.match(index, /paneVisible\.subscribe\(apply\)/u, '可见性变化要真的 register/dispose 槽条目')
  assert.doesNotMatch(index, /GradlePaneGate/u, '正文不再需要第二层 gate（注册与否已经由会话决定）')
})

test('★ 入口源码：工具动作走动态 inject(devtoolsWorkbench)，runId 记录读 runs 列表', () => {
  const index = readFileSync(new URL('../../src/client/index.tsx', import.meta.url), 'utf8')
  assert.match(index, /installGradleToolAction/u, '入口要注册 gradle.execute 工具动作')
  assert.match(index, /scoped\.inject\(\['devtoolsWorkbench'\]/u, '工作台是可选组件：必须动态 inject（缺席静默）')
  assert.match(index, /installGradleRunsList/u, '工具动作需要 runs 列表把 runId 还原成 project + tasks')
})

test('★★ 面板源码：空态看 source、依赖看选中项目、执行走工具动作同一条链', () => {
  const pane = readFileSync(new URL('../../src/client/gradle-pane.tsx', import.meta.url), 'utf8')
  assert.match(pane, /probe\.value\.source === 'none'/u, '空态判据是「命令来源」，不是「不是 Gradle 工程」')
  assert.doesNotMatch(pane, /!probe\.value\.gradle/u, 'gradle=false 的会话根本没有这一页')
  assert.match(
    pane,
    /gradleDependencies\(\s*sessionId,\s*project\.path,\s*configuration\.name/u,
    '依赖查询用**行所属的工程**（Dependencies 节点挂在每个工程下面）',
  )
  assert.doesNotMatch(pane, /gradleDependencies\(sessionId, '', name/u, '不能恒用根项目（多模块下差别很实际）')
  assert.match(pane, /setGradleSelection\(/u, '面板要把选择写进工具动作的选择 store')
  assert.match(pane, /executeGradleSelection\(sessionId, input\)/u, '双击执行与工具动作共用唯一启动链路')
  assert.doesNotMatch(pane, /'\.\/gradlew'/u, '命令标签只认宿主给的；客户端不猜 wrapper 路径')
})

test('★ 面板源码：Reveal 用模型里的实际构建文件；依赖行也能定位', () => {
  const pane = readFileSync(new URL('../../src/client/gradle-pane.tsx', import.meta.url), 'utf8')
  assert.match(pane, /buildFileOf\(model/u, '构建文件来自模型（init script 的 project.buildFile），不在客户端猜 DSL')
  assert.match(pane, /gradleReveal\(sessionId, project\?\.dir/u, '依赖行的声明行由宿主扫文件给出')
  assert.match(pane, /menu\.row\.dependency !== undefined/u, '依赖行要能打开定位菜单')
  assert.match(pane, /gradleInstall\(sessionId\)/u, '空态下载不再带客户端版本（宿主决定默认版本）')
  assert.doesNotMatch(pane, /version: '8\.9'/u, '面板也不许再写死 Gradle 版本')
})

test('★ Options 已整条删除：面板、宿主、契约里都不许再出现执行开关表', () => {
  const root = new URL('../../src/', import.meta.url)
  for (const file of ['service.ts', 'client/gradle-view.ts', 'client/gradle-pane.tsx', 'client/gradle-action.ts', 'contract.ts']) {
    const source = readFileSync(new URL(file, root), 'utf8')
    assert.doesNotMatch(source, /--refresh-dependencies/u, `${file} 不许再出现 Options 开关`)
    assert.doesNotMatch(source, /argvOfOptions|GRADLE_OPTION_SWITCHES/u, `${file} 不许再引用 Options 模块`)
  }
})

test('★ 8 种语言字典都走了逐语言 register（zh/en 一次 + EXTRA_LOCALES 循环）', async () => {
  const { calls } = await applied()
  const registers = calls.locale.filter((entry) => entry.namespace === 'devtools-build-gradle')
  assert.equal(registers.length, 7, 'zh/en 合并注册一次 + ja/es/fr/de/ru/pt 各一次')
})

test('★ 项目配置 Java 分组：jdk/gradle + env + runDefaults（票 06 的分组常量）', async () => {
  const { calls } = await applied()
  const java = calls.projectConfigGroups.find((group) => group.languageId === 'java')
  assert.ok(java, '没有注册 Java 项目配置分组 —— 项目配置弹窗里不会有 Gradle 字段')
  assert.deepEqual(java.toolchains, ['jdk', 'gradle'])
  assert.equal(java.env, true)
  assert.equal(java.runDefaults, true)
})

test('★ 面板源码不内联 svg：树图标走 icons.tsx 的 IDEA 官方字形，动作图标走平台 primitives', () => {
  const pane = readFileSync(new URL('../../src/client/gradle-pane.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(pane, /<svg/, 'pane 里不许内联 svg（真 svg 只在 icons.tsx 图标模块里）')
  assert.doesNotMatch(pane, /IconGradleRail24/, '不许新增自绘的 rail 字形')
  for (const icon of [
    'IconChevronRightOutlineRegular',
    'IconRefreshOutlineMedium',
    'IconPlayOutlineRegular',
    'IconCloseOutlineMedium',
  ]) {
    assert.match(pane, new RegExp(icon), `gradle-pane 缺少平台动作图标 ${icon}`)
  }
  for (const icon of [
    'IconGradleProject',
    'IconGradleTaskGroup',
    'IconGradleTask',
    'IconGradleLibraryFolder',
    'IconGradleLibrary',
  ]) {
    assert.match(pane, new RegExp(icon), `gradle-pane 缺少 IDEA 官方树图标 ${icon}`)
  }
  const icons = readFileSync(new URL('../../src/client/icons.tsx', import.meta.url), 'utf8')
  assert.match(icons, /JetBrains\/intellij-community/u, '签名要写明字形来源（Apache-2.0）')
  assert.match(icons, /viewBox="0 0 16 16"/u, 'IDEA 树图标是 16 网格')
  assert.match(icons, /light-dark\(/u, '固定色要按明/暗两套给')
})

test('bundle 只 require 平台种子模块（漏一个就是浏览器里 require is not a function）', async () => {
  const { required } = await applied()
  for (const id of required) assert.ok(SEED_MODULES.includes(id), id)
})
