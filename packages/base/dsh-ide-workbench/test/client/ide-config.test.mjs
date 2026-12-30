// **票 04：workbench 在「IDE 配置」里按 catalog 生成节 / 面板** 的回归。
//
// 失败方式全是静默的：
//
//   · catalog 里的 kind 少注册一节 → Java 页里就没有 JDK / Maven；
//   · 节 id 与面板 id 对不上 → 页面按节 id 取不到面板，一节下面一片空白；
//   · 域 / order 没从 catalog 带过来 → JDK 掉到别的语言域、或排在语言服务后面；
//   · catalog 变化时没增删 → 卸载的插件留下点开是空的一节；
//   · 卸载时没全撤 → 外壳重载后重复 id 直接抛（或旧节永远留着）；
//   · 面板没按 kind / serviceId 过滤 → 单节里画了整张表，同一项出现两个可改入口。
//
// 断言只落在**登记面 / 面板槽的产物**与面板 SSR 上，不碰 React 内部状态。
//
// 跑法：`pnpm --filter @zhangzhian/dsh-ide-workbench test`
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const ide = await import('../../.scratch/client/client/ide-config.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

// 给模块级的 `t()` 绑一份真字典（与线上 `installLocale` 同形）。
locale.installLocale({
  bind: () => (key, params) => {
    const template = locale.zh[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
  },
})

/** Java 域声明（与票 03 的第一方声明逐字一致）。 */
const JAVA_DOMAIN = {
  id: 'java',
  order: 10,
  label: 'domain.java',
  description: 'domain.java.description',
}

/** 一个工具链 kind（catalog 视图的最小子集）。 */
function kindOf(kind, label, overrides = {}) {
  return { kind, label, domain: JAVA_DOMAIN, ...overrides }
}

/** 一个语言服务条目（catalog 视图的最小子集）。 */
function serviceOf(serviceId, label, overrides = {}) {
  return { serviceId, label, domain: JAVA_DOMAIN, ...overrides }
}

/** 一份 catalog 视图。 */
function catalogOf(overrides = {}) {
  return {
    path: '/home/user/.dsh/dshIDE/settings.json',
    exists: true,
    diagnostics: [],
    kinds: [
      kindOf('jdk', 'JDK', { order: 10, owner: 'dsh-ide-runs' }),
      kindOf('maven', 'Maven', { order: 20, owner: 'dsh-ide-build-maven' }),
    ],
    languageServices: [serviceOf('java', 'Java Language Service', { order: 40, owner: 'dsh-ide-lang-java' })],
    ...overrides,
  }
}

/**
 * 假登记面：记录节、支持注销、暴露 `groups()` / `subscribe()`。
 * @param [initial] - 预先放进去的节（模拟别的包先注册，例如 runs.jdtls）。
 * @returns 登记面。
 */
function fakeRegistry(initial = []) {
  const groups = [...initial]
  const listeners = new Set()
  return {
    groups: () => groups.slice(),
    register(group) {
      if (groups.some((existing) => existing.id === group.id)) {
        throw new Error(`duplicate group ${group.id}`)
      }
      groups.push(group)
      for (const listener of listeners) listener()
      return () => {
        const index = groups.indexOf(group)
        if (index !== -1) groups.splice(index, 1)
        for (const listener of listeners) listener()
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** 假面板槽：记录 id → 组件，注销从表里删。 */
function fakePanels() {
  const entries = new Map()
  return {
    entries,
    register(id, component) {
      if (entries.has(id)) throw new Error(`duplicate panel ${id}`)
      entries.set(id, component)
      return () => entries.delete(id)
    },
  }
}

/**
 * 造一个已接好登记面 / 面板槽的控制器。
 * @param [catalog] - 初始 catalog。
 * @param [initialGroups] - 预置给登记面的节。
 * @returns `{ sections, registry, panels }`。
 */
function install(catalog = catalogOf(), initialGroups = []) {
  const registry = fakeRegistry(initialGroups)
  const panels = fakePanels()
  const sections = ide.createWorkbenchIdeConfigSections()
  sections.attachRegistry(registry)
  sections.attachPanels((id, component) => panels.register(id, component))
  sections.update(catalog)
  return { sections, registry, panels }
}

/** 按 id 找节。 */
function groupOf(registry, id) {
  return registry.groups().find((group) => group.id === id)
}

test('★ 假 catalog（JDK + Maven）→ 节 id / domain / order / label / source 全对（语言服务节已退场）', async () => {
  const { registry, panels } = install()

  assert.deepEqual(
    registry.groups().map((group) => group.id).sort(),
    ['domain.java.advanced', 'toolchain.jdk', 'toolchain.maven'],
    'catalog 的每个 kind 各一节，每个域一个高级节（语言服务节不再由 workbench 生成）',
  )

  const jdk = groupOf(registry, 'toolchain.jdk')
  assert.equal(jdk.order, 10, 'JDK 在 Java 域内 order 10（来自 catalog kind.order）')
  assert.equal(jdk.label, 'environmentSettings.kind.jdk', '已知 kind 走本地化标题键，切语言才不冻结')
  assert.equal(jdk.translate(jdk.label), 'JDK', 'JDK 的标题键解析为本地化文案')
  assert.deepEqual(jdk.domain, JAVA_DOMAIN, '域描述从 catalog 条目原样带过来')
  assert.equal(jdk.owner, 'dsh-ide-runs', 'JDK 的来源是核心 / runs，不是生成节的 workbench')
  assert.deepEqual(jdk.fields, [], '内容由面板承担，节里不重复拆行')
  assert.equal(typeof jdk.translate, 'function', '节要带 translate —— 否则域标题显示成 domain.java')

  const maven = groupOf(registry, 'toolchain.maven')
  assert.equal(maven.order, 20)
  assert.equal(maven.domain.id, 'java')

  assert.equal(maven.owner, 'dsh-ide-build-maven', 'Maven 节的来源是 build-maven')

  assert.equal(
    groupOf(registry, 'language-service.java'),
    undefined,
    'v1 语言服务节不再由 workbench 生成（设置统一走 v2「提供者设置」节）',
  )

  const advanced = groupOf(registry, 'domain.java.advanced')
  assert.equal(advanced.order, 90, '域级高级节固定 order 90')
  assert.equal(advanced.domain.id, 'java', '高级节属于同一个域（域描述必须逐字一致）')
  assert.equal(advanced.translate(advanced.label), '高级', '高级节标题走本包字典')
  assert.match(advanced.translate(advanced.description), /全局设置文件/)

  // source：ready 空快照（字段留空的节不能读成 unavailable / error，否则面板不渲染）。
  for (const group of [jdk, maven, advanced]) {
    const snapshot = await group.source.read()
    assert.equal(snapshot.status, 'ready', `${group.id} 的 source 必须是 ready 空快照`)
    assert.deepEqual(snapshot.values, {})
    assert.deepEqual([...snapshot.overrides], [])
  }

  // 面板 id = 节 id，一块都不少。
  assert.deepEqual(
    [...panels.entries.keys()].sort(),
    registry.groups().map((group) => group.id).sort(),
    '每个节都要有一块同 id 的面板（页面按节 id 取）',
  )
  for (const component of panels.entries.values()) assert.equal(typeof component, 'function')
})

test('★ 旧 catalog 没带 owner：节来源回退到生成者 workbench（不显示空来源）', () => {
  const { registry } = install(
    catalogOf({
      kinds: [kindOf('jdk', 'JDK', { order: 10 })],
      languageServices: [serviceOf('java', 'Java Language Service', { order: 20 })],
    }),
  )
  assert.equal(groupOf(registry, 'toolchain.jdk').owner, ide.WORKBENCH_IDE_CONFIG_OWNER)
  assert.equal(groupOf(registry, 'language-service.java'), undefined)
})

test('★ 只给部分 kind → 只注册对应节（不假装有未安装的组件）', () => {
  const { registry } = install(
    catalogOf({ kinds: [kindOf('jdk', 'JDK', { order: 10 })], languageServices: [] }),
  )
  assert.deepEqual(
    registry.groups().map((group) => group.id).sort(),
    ['domain.java.advanced', 'toolchain.jdk'],
    '只有 JDK 时不该出现 Maven / 语言服务节',
  )
})

test('★ catalog 变化：新增的补上、消失的撤掉（节与面板一起）', () => {
  const { sections, registry, panels } = install()
  assert.ok(groupOf(registry, 'toolchain.maven') !== undefined)

  sections.update(
    catalogOf({
      kinds: [kindOf('jdk', 'JDK', { order: 10 }), kindOf('gradle', 'Gradle', { order: 30 })],
      languageServices: [],
    }),
  )
  assert.deepEqual(
    registry.groups().map((group) => group.id).sort(),
    ['domain.java.advanced', 'toolchain.gradle', 'toolchain.jdk'],
    'Maven 消失、Gradle 出现、JDK 不动',
  )
  assert.equal(groupOf(registry, 'toolchain.gradle').order, 30)
  assert.equal(panels.entries.has('toolchain.maven'), false, '消失的节的面板也要撤')
  assert.equal(panels.entries.has('toolchain.gradle'), true)

  sections.update(undefined)
  assert.deepEqual(registry.groups(), [], 'catalog 没了 = 全部节撤掉')
  assert.deepEqual([...panels.entries.keys()], [], 'catalog 没了 = 全部面板撤掉')
})

test('★ 同一份 catalog 再 update 一次不重复注册（增量，不是全量重建）', () => {
  const { sections, registry, panels } = install()
  const before = registry.groups().map((group) => group.id)
  sections.update(catalogOf())
  assert.deepEqual(registry.groups().map((group) => group.id), before, '内容没变时不动登记面')
  assert.equal(panels.entries.size, before.length)
})

test('★ dispose：节与面板全部撤掉（幂等）', () => {
  const { sections, registry, panels } = install()
  assert.ok(registry.groups().length > 0)
  sections.dispose()
  assert.deepEqual(registry.groups(), [], '卸载后不能留下点不动的空节')
  assert.deepEqual([...panels.entries.keys()], [], '卸载后不能留下孤儿面板')
  sections.dispose()
  assert.deepEqual(registry.groups(), [])
})

test('★ 旧 environment / language-services 整页组不再注册（同一项不能两个入口）', () => {
  const { registry } = install()
  const ids = registry.groups().map((group) => group.id)
  assert.equal(ids.includes('environment'), false, '旧「环境与工具链」整页组必须退场')
  assert.equal(ids.includes('language-services'), false, '旧「语言服务」整页组必须退场')

  assert.equal(ide.WORKBENCH_IDE_CONFIG_PANELS, undefined, '旧的面板映射导出必须删掉（新映射由 catalog 计划生成）')
  assert.equal(ide.installWorkbenchIdeConfig, undefined, '旧的固定两组注册入口必须删掉（现在由 catalog 驱动）')
})

test('★ 旧宿主（条目缺 domain）→ 不强行造域：页面按单节域回退，且不出高级节', () => {
  const { registry } = install(
    catalogOf({
      kinds: [{ kind: 'jdk', label: 'JDK' }, { kind: 'maven', label: 'Maven', order: 20 }],
      languageServices: [],
    }),
  )
  assert.deepEqual(
    registry.groups().map((group) => group.id).sort(),
    ['toolchain.jdk', 'toolchain.maven'],
    '缺 domain 时不注册域级高级节（域由页面合成）',
  )
  for (const group of registry.groups()) {
    assert.equal(group.domain, undefined, '没有 domain 的条目不能凭空编一个')
  }
  assert.equal(groupOf(registry, 'toolchain.jdk').order, 10, '缺 order 时按 catalog 顺序兜底（唯一值）')
  assert.equal(groupOf(registry, 'toolchain.maven').order, 20)
})

test('★ 高级面板：设置文件 / 诊断 / 节来源，只读；别的包贡献的节也列出来', async () => {
  const runsJdtls = {
    id: 'runs.jdtls',
    order: 50,
    domain: JAVA_DOMAIN,
    owner: 'dsh-ide-runs',
    label: 'settings.jdtls.title',
    fields: [],
    source: { read: async () => ({ status: 'ready', values: {}, overrides: new Set() }) },
  }
  const { sections, registry, panels } = install(
    catalogOf({
      diagnostics: ['invalid-json', 'invalid-key:Bad Key'],
    }),
    [runsJdtls],
  )

  const advanced = panels.entries.get('domain.java.advanced')
  assert.equal(typeof advanced, 'function', 'Java 域必须有高级面板')
  const html = renderToStaticMarkup(createElement(advanced))

  assert.match(html, /data-wb-advanced-settings=""/)
  assert.match(html, /data-wb-advanced-file="\/home\/user\/\.dsh\/dshIDE\/settings\.json"/, '全局设置文件路径')
  assert.match(html, /设置文件不是有效的 JSON/, '诊断串要翻译成可读文案')
  assert.match(html, /data-wb-advanced-diagnostic="invalid-key:Bad Key"/)
  // 节来源：本包生成的 JDK / Maven + runs 贡献的 JDTLS 都在（语言服务节已退场）。
  for (const id of ['toolchain.jdk', 'toolchain.maven', 'runs.jdtls']) {
    assert.match(html, new RegExp(`data-wb-advanced-source="${id.replaceAll('.', '\\.')}"`), `来源列表缺 ${id}`)
  }
  assert.doesNotMatch(html, /data-wb-advanced-source="language-service\.java"/, 'v1 语言服务节不得再出现在来源里')
  assert.match(html, /dsh-ide-runs/, '来源要显示贡献方包名')
  assert.doesNotMatch(html, /data-wb-advanced-source="domain\.java\.advanced"/, '高级节不该把自己列进来源')
  // 只读：没有输入控件 / 按钮。
  assert.doesNotMatch(html, /<input|<button|<select/)

  // 别的包后注册的节，订阅通知后重新渲染能看到（这里直接验 getSections 实时读登记簿）。
  registry.register({
    id: 'runs.general',
    order: 10,
    domain: { id: 'run', order: 60, label: 'domain.run' },
    owner: 'dsh-ide-runs',
    label: 'settings.general.title',
    fields: [],
    source: runsJdtls.source,
  })
  assert.ok(
    sections.sectionsOfDomain('run').some((source) => source.id === 'runs.general'),
    'sectionsOfDomain 要读登记簿全量（不只本包生成的节）',
  )
})

test('★ 面板按 kind 过滤：单节只画这一种工具链（不再有整表表头 / 全局文件行）', async () => {
  const settings = await import('../../.scratch/client/client/environment-settings.js')
  const { panels } = install()

  // 模型层：kind 过滤后只剩这一行。
  const catalog = {
    path: '/home/user/.dsh/dshIDE/settings.json',
    exists: true,
    values: {},
    legacy: {},
    diagnostics: [],
    kinds: [
      { kind: 'jdk', label: 'JDK', fields: [{ key: 'path', label: 'toolchain.jdk.path', type: 'path', value: '/jdks/21' }] },
      { kind: 'maven', label: 'Maven', fields: [{ key: 'command', label: 'toolchain.maven.command', type: 'path', value: '' }] },
    ],
  }
  const jdkModel = settings.toolchainSettingsModelOf(catalog, {}, {}, 'jdk')
  assert.deepEqual(jdkModel.rows.map((row) => row.kind), ['jdk'], 'kind 过滤后只留这一行')

  const html = renderToStaticMarkup(
    createElement(settings.EnvironmentSettingsView, {
      available: true,
      model: jdkModel,
      compact: true,
      onDraftChange() {},
      onSave() {},
      onClear() {},
    }),
  )
  assert.match(html, /data-wb-env-settings-row="jdk"/)
  assert.doesNotMatch(html, /data-wb-env-settings-row="maven"/, '单节面板不能画别的工具链')
  assert.doesNotMatch(html, /<thead/, '单节面板不再有整表表头')
  assert.doesNotMatch(html, /data-wb-env-settings-path/, '全局设置文件行归高级节，不再按 kind 重复')
  assert.doesNotMatch(html, /data-wb-env-settings-diagnostics/, '诊断归高级节')
  assert.doesNotMatch(html, /data-wb-env-settings-hint/, '页脚提示只属于整页形态')

  // 面板组件确实接上了 kind（不是复用一个整页组件）。
  assert.equal(typeof panels.entries.get('toolchain.jdk'), 'function')
  assert.equal(typeof panels.entries.get('toolchain.maven'), 'function')
})

test('★ 计划：v1 语言服务节不再生成；域级高级节声明只读呈现面，工具链留在主路径', () => {
  const plan = ide.workbenchIdeConfigPlanOf(catalogOf(), {})
  assert.equal(plan.groups.some((group) => group.id.startsWith('language-service.')), false)
  assert.equal(
    plan.groups.find((group) => group.id === 'domain.java.advanced')?.surface,
    'diagnostics',
    '域级「高级」只读节应声明 diagnostics 呈现面',
  )
  assert.equal(
    plan.groups.find((group) => group.id === 'toolchain.jdk')?.surface,
    undefined,
    '工具链设置仍应留在主路径',
  )
})

test('★ 端到端投影：真实登记簿里 Java 域顺序 JDK → Maven → JDTLS → 高级，域文案走本包字典', async () => {
  const shared = await import('../../node_modules/@zhangzhian/dsh-ide-shared/lib/ide-config.js')
  const registry = new shared.IdeConfigRegistry()
  const sections = ide.createWorkbenchIdeConfigSections()
  sections.attachRegistry(registry)

  // 模拟 runs 包先注册的 JDTLS 节（域描述与票 03/05 的 Java 域字面量逐字一致）。
  registry.register({
    id: 'runs.jdtls',
    order: 50,
    domain: JAVA_DOMAIN,
    owner: 'dsh-ide-runs',
    label: 'settings.jdtls.title',
    fields: [],
    source: { read: async () => ({ status: 'ready', values: {}, overrides: new Set() }) },
  })

  try {
    sections.update(catalogOf())
    const snapshots = new Map()
    for (const group of registry.groups()) snapshots.set(group.id, await group.source.read())
    const view = shared.projectIdeConfig(registry.groups(), snapshots, (key) => locale.zh[key] ?? key)

    assert.equal(view.domains.length, 1, '只有 Java 域')
    const java = view.domains[0]
    assert.equal(java.id, 'java')
    assert.equal(java.order, 10)
    assert.equal(java.label, 'Java', '域标题走 workbench 字典的 domain.java')
    assert.match(java.description, /JDK、Maven \/ Gradle/, '域说明走 domain.java.description')
    assert.deepEqual(
      java.sections.map((section) => section.id),
      ['toolchain.jdk', 'toolchain.maven', 'runs.jdtls', 'domain.java.advanced'],
      'Java 域内按 order：JDK 10 / Maven 20 / JDTLS 50 / 高级 90（v1 语言服务节 40 已撤）',
    )
    assert.deepEqual(
      java.sections.map((section) => section.label),
      ['JDK', 'Maven', 'settings.jdtls.title', '高级'],
    )
    assert.equal(java.sections.find((section) => section.id === 'toolchain.jdk').panelOwnsHeading, true, '工具链面板自己画可见标题，页面不重复渲染 JDK')
    assert.equal(java.overriddenCount, 0)
  } finally {
    sections.dispose()
  }
})

test('★ 接线顺序无关：catalog 先到、登记面 / 面板槽后到，也照样注册（异步时序兜底）', () => {
  const registry = fakeRegistry()
  const panels = fakePanels()
  const sections = ide.createWorkbenchIdeConfigSections()

  sections.update(catalogOf())
  assert.deepEqual(registry.groups(), [], '登记面还没接上：先攒着计划，不抛')

  sections.attachRegistry(registry)
  sections.attachPanels((id, component) => panels.register(id, component))
  assert.deepEqual(
    registry.groups().map((group) => group.id).sort(),
    ['domain.java.advanced', 'toolchain.jdk', 'toolchain.maven'],
    '登记面后到时要把攒下的计划补上',
  )
  assert.equal(panels.entries.size, 3, '面板槽后到时同理')
  sections.dispose()
})
