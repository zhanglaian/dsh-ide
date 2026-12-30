// W9：语言域配置节（数据驱动分组 / 动态域 / 控制器幂等 / 语言节过滤与全局兜底）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const ide = await import('../../.scratch/client/client/ide-config.js')
const languageConfig = await import('../../.scratch/client/client/language-config.js')
const providerSettings = await import('../../.scratch/client/client/provider-settings.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

locale.installLocale({
  bind: () => (key, params) => {
    const template = locale.zh[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
  },
})

// ───────────────────────────── 夹具 ─────────────────────────────

const JAVA_DOMAIN = {
  id: 'java',
  order: 10,
  label: 'domain.java',
  description: 'domain.java.description',
}
const TS_DOMAIN = {
  id: 'typescript',
  order: 20,
  label: 'domain.typescript',
  description: 'domain.typescript.description',
}
const PYTHON_DOMAIN = {
  id: 'python',
  order: 30,
  label: 'domain.python',
  description: 'domain.python.description',
}

const LANGUAGES = [
  { id: 'java', name: 'Java' },
  { id: 'javascript', name: 'JavaScript' },
  { id: 'typescript', name: 'TypeScript' },
  { id: 'python', name: 'Python' },
  { id: 'vue', name: 'Vue SFC' },
  { id: 'rust', name: 'Rust Lang' },
]

const SCHEMA = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean', title: 'Enabled', default: true },
    strict: { type: 'boolean', title: 'Strict', default: false },
  },
}

function providerOf(providerId, role, languages, overrides = {}) {
  return providerSettings.normalizeProviderSettingsItem({
    providerId,
    role,
    name: providerId,
    scope: 'language',
    ...(languages === undefined ? {} : { languages }),
    status: { state: 'ready', healthy: true },
    settings: {
      value: {},
      issues: [],
      layers: { defaults: {}, global: {}, project: {} },
    },
    ...overrides,
  })
}

function schemaProvider(providerId, role, languages, overrides = {}) {
  return providerOf(providerId, role, languages, {
    settingsSchema: SCHEMA,
    settings: {
      value: { enabled: true },
      issues: [],
      layers: { defaults: { enabled: true }, global: {}, project: {} },
    },
    ...overrides,
  })
}

function providersOf() {
  return [
    schemaProvider('java#jdtls', 'language-server', ['java']),
    providerOf('java#jdi', 'debug-adapter', ['java']),
    schemaProvider('ts#server', 'language-server', ['javascript', 'typescript']),
    providerOf('ts#run', 'run', ['typescript']),
    schemaProvider('vue#server', 'language-server', ['vue']),
    providerOf('vue#run', 'run', ['vue']),
    providerOf('rust#server', 'language-server', ['rust'], {
      settingsSchema: SCHEMA,
      settings: {
        value: { enabled: true },
        issues: [],
        layers: { defaults: { enabled: true }, global: {}, project: {} },
      },
    }),
    providerOf('workspace#toolchain', 'toolchain', undefined),
    providerOf('workspace#run', 'run', undefined),
  ]
}

function catalogOf(kinds) {
  return {
    path: '/home/user/.dsh/dshIDE/settings.json',
    exists: true,
    diagnostics: [],
    kinds:
      kinds ??
      [
        { kind: 'jdk', label: 'JDK', domain: JAVA_DOMAIN, order: 10, owner: 'dsh-ide-runs' },
        { kind: 'maven', label: 'Maven', domain: JAVA_DOMAIN, order: 20, owner: 'dsh-ide-build-maven' },
        { kind: 'node', label: 'Node.js', domain: TS_DOMAIN, order: 10, owner: 'dsh-ide-runtime-node' },
        { kind: 'python', label: 'Python', domain: PYTHON_DOMAIN, order: 10, owner: 'dsh-ide-lang-python' },
      ],
  }
}

function fakeRegistry(initial = []) {
  const groups = [...initial]
  let registerCount = 0
  const listeners = new Set()
  return {
    registerCount: () => registerCount,
    groups: () => groups.slice(),
    register(group) {
      registerCount += 1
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

function fakePanels() {
  const entries = new Map()
  const registrations = []
  return {
    entries,
    registrations,
    register(id, component) {
      if (entries.has(id)) throw new Error(`duplicate panel ${id}`)
      entries.set(id, component)
      registrations.push(id)
      return () => entries.delete(id)
    },
  }
}

function install(options = {}) {
  const registry = fakeRegistry()
  const panels = fakePanels()
  const sections = ide.createWorkbenchIdeConfigSections(options)
  sections.attachRegistry(registry)
  sections.attachPanels((id, component) => panels.register(id, component))
  return { sections, registry, panels }
}

// ─────────────────────── 1. 纯模型：按语言域归并 ───────────────────────

test('★ 分组：JS + TS 合并为一个域；catalog 域原样复用；Vue / 未知语言按名称表动态成域', () => {
  const providers = providersOf()
  const groups = languageConfig.languageConfigGroupsOf(providers, LANGUAGES, [
    JAVA_DOMAIN,
    TS_DOMAIN,
  ])
  const byKey = new Map(groups.map((group) => [group.domainKey, group]))

  // JavaScript 与 TypeScript 合成的两个 provider 数组只产生一个域。
  assert.ok(byKey.has('typescript'))
  assert.equal(groups.filter((group) => group.domainKey.includes('typescript')).length, 1)
  const ts = byKey.get('typescript')
  assert.deepEqual(
    ts.providers.map((provider) => provider.providerId),
    ['ts#server', 'ts#run'],
    'javascript + typescript 两组合并，一个 provider 不重复',
  )
  assert.deepEqual(ts.languageIds, ['javascript', 'typescript'])
  assert.equal(ts.sectionId, 'language-service.typescript')
  assert.equal(ts.displayName, 'JavaScript / TypeScript')
  assert.equal(ts.panelTitle, 'JavaScript / TypeScript')
  assert.deepEqual(ts.domain, TS_DOMAIN, 'catalog 域声明逐字复用')

  const java = byKey.get('java')
  assert.deepEqual(java.domain, JAVA_DOMAIN)
  assert.equal(java.sectionId, 'language-service.java')
  assert.deepEqual(
    java.providers.map((provider) => provider.providerId),
    ['java#jdtls', 'java#jdi'],
  )

  // catalog 里没有 Python kind 时回退到第一方规范声明（与 catalog 同域逐字一致）。
  assert.ok(byKey.has('python') === false, 'fixture 没有 python provider')
  assert.deepEqual(
    languageConfig.languageConfigGroupsOf(
      [schemaProvider('py#pyright', 'language-server', ['python'])],
      LANGUAGES,
      [],
    )[0].domain,
    PYTHON_DOMAIN,
    '已知域缺 catalog 时回退到第一方规范声明',
  )

  // Vue 没有 catalog 工具链域：动态域，显示名来自 languages 名称表。
  const vue = byKey.get('vue')
  assert.equal(vue.domain.id, 'vue')
  assert.equal(vue.domain.label, 'Vue SFC', '动态域标题来自数据，不写死 Vue')
  assert.equal(vue.domain.description, 'languageService.domainDescription')
  assert.equal(vue.sectionId, 'language-service.vue')
  assert.ok(![10, 20, 30, 40, 50, 60, 70, 80, 90].includes(vue.domain.order), '动态域 order 不撞已有域')
  assert.ok(vue.domain.order >= 100)
  assert.equal(byKey.get('rust').domain.id, 'rust')
  assert.equal(byKey.get('rust').domain.label, 'Rust Lang')
  assert.notEqual(byKey.get('rust').domain.order, vue.domain.order)
  assert.notEqual(byKey.get('rust').domain.order, java.domain.order)

  // 没有语言的 provider（workspace run / toolchain）不产生语言域，留在全局兜底。
  const allGrouped = groups.flatMap((group) => group.providers.map((provider) => provider.providerId))
  for (const id of ['workspace#toolchain', 'workspace#run']) {
    assert.equal(allGrouped.includes(id), false)
  }
  // 每个有语言的 provider 恰出现一次。
  assert.equal(new Set(allGrouped).size, allGrouped.length)

  // 与 provider 输入顺序无关：域顺序 / 域描述 / order 都稳定。
  const reversed = languageConfig.languageConfigGroupsOf([...providers].reverse(), LANGUAGES, [
    JAVA_DOMAIN,
    TS_DOMAIN,
  ])
  assert.deepEqual(
    reversed.map((group) => [group.domainKey, group.domain.order, group.domain.label]),
    groups.map((group) => [group.domainKey, group.domain.order, group.domain.label]),
  )
})

test('★ 分组：只有 TypeScript provider 时也展开同域的 javascript 过滤语言；未知多语言 provider 只归一组', () => {
  const groups = languageConfig.languageConfigGroupsOf(
    [
      schemaProvider('ts#server', 'language-server', ['typescript']),
      schemaProvider('alpha#server', 'language-server', ['alpha', 'beta']),
    ],
    [
      { id: 'typescript', name: 'TypeScript' },
      { id: 'alpha', name: 'Alpha' },
      { id: 'beta', name: 'Beta' },
    ],
    [],
  )
  const ts = groups.find((group) => group.domainKey === 'typescript')
  assert.ok(ts !== undefined)
  assert.deepEqual(ts.languageIds, ['javascript', 'typescript'], '已知域包含别名来源语言')
  const combo = groups.find((group) => group.domainKey === 'alpha+beta')
  assert.ok(combo !== undefined, '多语言 provider 只生成一个组合域')
  assert.equal(combo.displayName, 'Alpha / Beta')
  assert.equal(combo.sectionId, 'language-service.alpha-beta', '节 id 清洗组合键')
})

// ─────────────────────── 2. 计划：按语言域生成节 ───────────────────────

test('★ 计划：各语言域生成 language-service.<key> 节 + 同名面板；与工具链同域；全局 fallback 仍在', () => {
  const catalog = catalogOf()
  const plan = ide.workbenchIdeConfigPlanOf(catalog, {
    providers: providersOf(),
    languages: LANGUAGES,
    includeProviderSettings: true,
  })
  const ids = plan.groups.map((group) => group.id)
  for (const id of [
    'toolchain.jdk',
    'toolchain.maven',
    'toolchain.node',
    'toolchain.python',
    'language-service.java',
    'language-service.typescript',
    'language-service.vue',
    'language-service.rust',
    'provider-settings',
  ]) {
    assert.ok(ids.includes(id), `缺少节 ${id}`)
  }
  assert.equal(new Set(ids).size, ids.length, '节 id 不重复')
  assert.deepEqual(
    plan.panels.map((panel) => panel.id),
    ids,
    '面板 id = 节 id（页面按节 id 取面板）',
  )
  for (const panel of plan.panels) assert.equal(typeof panel.component, 'function')

  const byId = new Map(plan.groups.map((group) => [group.id, group]))
  const javaService = byId.get('language-service.java')
  assert.equal(javaService.order, 40)
  assert.equal(javaService.label, 'languageService.sectionTitle')
  assert.equal(javaService.description, 'languageService.sectionDescription')
  assert.equal(javaService.translate(javaService.label), '语言服务')
  assert.deepEqual(javaService.domain, byId.get('toolchain.jdk').domain, '与同域工具链节逐字一致')
  assert.deepEqual(javaService.domain, byId.get('toolchain.maven').domain)
  assert.equal(javaService.fields.length, 0)
  assert.ok(javaService.keywords.includes('typescript') === false)
  const tsService = byId.get('language-service.typescript')
  assert.deepEqual(tsService.domain, byId.get('toolchain.node').domain)
  assert.ok(tsService.keywords.includes('javascript') && tsService.keywords.includes('typescript'))
  const vueService = byId.get('language-service.vue')
  assert.equal(vueService.domain.label, 'Vue SFC')
  assert.ok(byId.has('domain.vue.advanced'), '动态域也有只读高级节')
  assert.equal(byId.get('domain.vue.advanced').domain.id, vueService.domain.id)

  const fallback = byId.get('provider-settings')
  assert.equal(fallback.label, 'providerSettings.title')
  assert.equal(fallback.label === 'providerSettings.title' ? fallback.translate(fallback.label) : '', '其它提供者与工具')
  assert.equal(fallback.order, ide.PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER)
  assert.equal(languageConfig.LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT, fallback.order)
  assert.ok(
    plan.groups
      .filter((group) => group.id.startsWith('language-service.'))
      .every((group) => group.order === languageConfig.LANGUAGE_SERVICE_SECTION_ORDER),
  )
  for (const [domainKey, domain] of [
    ['java', byId.get('language-service.java').domain],
    ['typescript', byId.get('language-service.typescript').domain],
    ['vue', byId.get('language-service.vue').domain],
    ['rust', byId.get('language-service.rust').domain],
  ]) {
    assert.ok(
      domain.order < fallback.order,
      `${domainKey} 域（order ${String(domain.order)}）要排在全局兜底节之前`,
    )
  }
  assert.equal(fallback.domain, undefined, '全局兜底不声明新域')
  assert.ok(plan.panels.find((panel) => panel.id === 'provider-settings') !== undefined)

  // 未提供 provider 目录（/providers 失败或尚未到达）时：只有工具链节 + 全局兜底，不白屏。
  const fallbackOnly = ide.workbenchIdeConfigPlanOf(catalog, { includeProviderSettings: true })
  assert.equal(fallbackOnly.groups.some((group) => group.id.startsWith('language-service.')), false)
  assert.ok(fallbackOnly.groups.some((group) => group.id === 'provider-settings'))
  assert.ok(fallbackOnly.groups.some((group) => group.id === 'toolchain.jdk'))
})

test('★ 导航顺序：Java / TS-JS / Python / Vue 等语言域（含未来动态域）都在「其它提供者与工具」之前', async () => {
  const shared = await import('../../node_modules/@zhangzhian/dsh-ide-shared/lib/ide-config.js')
  const languages = [
    ...LANGUAGES,
    { id: 'kotlin', name: 'Kotlin' },
    { id: 'swift', name: 'Swift' },
  ]
  const providers = [
    ...providersOf(),
    schemaProvider('kotlin#server', 'language-server', ['kotlin']),
    schemaProvider('swift#server', 'language-server', ['swift']),
  ]
  const registry = new shared.IdeConfigRegistry()
  const sections = ide.createWorkbenchIdeConfigSections({ includeProviderSettings: true })
  sections.attachRegistry(registry)
  try {
    sections.update(catalogOf())
    sections.updateLanguageProviders(providers, languages)
    const snapshots = new Map()
    for (const group of registry.groups()) snapshots.set(group.id, await group.source.read())
    const view = shared.projectIdeConfig(registry.groups(), snapshots, (key) => locale.zh[key] ?? key)
    const domainIds = view.domains.map((domain) => domain.id)
    assert.equal(
      domainIds[domainIds.length - 1],
      'provider-settings',
      '全局「其它提供者与工具」兜底域必须排在导航最后',
    )
    for (const id of ['java', 'typescript', 'python', 'vue', 'rust', 'kotlin', 'swift']) {
      assert.ok(domainIds.includes(id), `缺少域 ${id}`)
      assert.ok(
        domainIds.indexOf(id) < domainIds.indexOf('provider-settings'),
        `${id} 域必须排在「其它提供者与工具」之前`,
      )
    }
    const dynamicOrders = ['vue', 'rust', 'kotlin', 'swift'].map(
      (id) => view.domains.find((domain) => domain.id === id).order,
    )
    assert.equal(new Set(dynamicOrders).size, dynamicOrders.length, '动态域 order 互不相同')
    for (const order of dynamicOrders) {
      assert.ok(order >= languageConfig.LANGUAGE_DOMAIN_DYNAMIC_ORDER_BASE)
      assert.ok(
        order < languageConfig.LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT,
        '动态域 order 位于预留区间 [base, limit) 内',
      )
      assert.ok(order < ide.PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER)
    }
    const fallbackDomain = view.domains[view.domains.length - 1]
    assert.deepEqual(
      fallbackDomain.sections.map((section) => section.id),
      ['provider-settings'],
      '兜底域仍只含一个全局节',
    )
    assert.equal(fallbackDomain.sections[0].order, ide.PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER)
  } finally {
    sections.dispose()
  }
})

test('★ 动态域 order 有确定上界：大量未来语言仍全部排在全局兜底节之前，且跳过已占用 order', () => {
  const languages = []
  const providers = []
  for (let index = 0; index < 64; index += 1) {
    const id = `future-${String(index)}`
    languages.push({ id, name: `Future ${String(index)}` })
    providers.push(schemaProvider(`${id}#server`, 'language-server', [id]))
  }
  const catalogDomains = [
    { id: 'vendor', order: 100, label: 'domain.vendor' },
    { id: 'vendor2', order: 110, label: 'domain.vendor2' },
  ]
  const groups = languageConfig.languageConfigGroupsOf(providers, languages, catalogDomains)
  assert.equal(groups.length, 64)
  const orders = groups.map((group) => group.domain.order)
  assert.equal(new Set(orders).size, orders.length, '未来语言之间的 order 不碰撞')
  assert.ok(orders.includes(120), '分配 order 时跳过 catalog / 已占用的 100、110')
  for (const group of groups) {
    assert.ok(group.domain.order >= languageConfig.LANGUAGE_DOMAIN_DYNAMIC_ORDER_BASE)
    assert.ok(group.domain.order < languageConfig.LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT)
    assert.ok(
      group.domain.order < ide.PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER,
      '未来动态域永远排在「其它提供者与工具」之前',
    )
  }
  assert.equal(
    ide.PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER,
    languageConfig.LANGUAGE_DOMAIN_DYNAMIC_ORDER_LIMIT,
    '兜底节 order 与动态域上界是同一份契约',
  )
})

// ─────────────────────── 3. 控制器：增量 / 幂等 / dispose ───────────────────────

test('★ 控制器：catalog 与 provider 目录任意顺序到达；重复更新不重注册；语言节随数据更新 / 清空', () => {
  const { sections, registry, panels } = install({ includeProviderSettings: true })
  sections.update(catalogOf())
  const baseIds = registry.groups().map((group) => group.id).sort()
  assert.ok(baseIds.includes('toolchain.jdk'))
  assert.ok(!baseIds.some((id) => id.startsWith('language-service.')))
  assert.ok(baseIds.includes('provider-settings'))

  sections.updateLanguageProviders(providersOf(), LANGUAGES)
  const idsAfterProviders = registry.groups().map((group) => group.id).sort()
  for (const id of [
    'language-service.java',
    'language-service.typescript',
    'language-service.vue',
    'language-service.rust',
    'domain.vue.advanced',
    'provider-settings',
  ]) {
    assert.ok(idsAfterProviders.includes(id), `provider 目录到达后缺 ${id}`)
  }
  assert.deepEqual(
    [...panels.entries.keys()].sort(),
    registry.groups().map((group) => group.id).sort(),
  )

  // 同一份数据再更新：不重复注册 / 不闪动。
  const groupsBefore = registry.registerCount()
  const panelsBefore = panels.registrations.length
  sections.updateLanguageProviders(providersOf(), LANGUAGES)
  sections.update(catalogOf())
  assert.equal(registry.registerCount(), groupsBefore, '同签名节不动')
  assert.equal(panels.registrations.length, panelsBefore, '同签名面板不动')

  // 新语言 provider 到达：只新增它的语言节 + 动态域高级节。
  const kotlin = schemaProvider('kotlin#server', 'language-server', ['kotlin'])
  sections.updateLanguageProviders([...providersOf(), kotlin], [
    ...LANGUAGES,
    { id: 'kotlin', name: 'Kotlin' },
  ])
  assert.ok(registry.groups().some((group) => group.id === 'language-service.kotlin'))
  const kotlinGroup = registry.groups().find((group) => group.id === 'language-service.kotlin')
  assert.equal(kotlinGroup.domain.label, 'Kotlin')
  assert.equal(kotlinGroup.domain.order >= 100, true)
  assert.ok(panels.entries.has('language-service.kotlin'))
  assert.ok(panels.entries.has('domain.kotlin.advanced'))

  // 动态域显示名变化：语言节与高级节的域描述一起更新，面板也换成闭包新数据的版本。
  const registrationsBeforeRename = panels.registrations.length
  sections.updateLanguageProviders([...providersOf(), kotlin], [
    ...LANGUAGES.filter((language) => language.id !== 'kotlin'),
    { id: 'kotlin', name: 'Kotlin JVM' },
  ])
  const renamed = registry.groups().find((group) => group.id === 'language-service.kotlin')
  assert.equal(renamed.domain.label, 'Kotlin JVM')
  assert.ok(
    panels.registrations.length > registrationsBeforeRename,
    '过滤 / 标题变化后语言节面板必须重新注册（闭包数据不能冻结）',
  )
  assert.ok(panels.registrations.slice(registrationsBeforeRename).includes('language-service.kotlin'))
  assert.deepEqual(
    [...panels.entries.keys()].sort(),
    registry.groups().map((group) => group.id).sort(),
    '重注册后节与面板仍一一对应',
  )

  // 清空 provider 目录：语言节 / 动态域高级节撤掉，工具链节与全局兜底保留。
  sections.updateLanguageProviders([], [])
  const afterClear = registry.groups().map((group) => group.id).sort()
  assert.equal(afterClear.some((id) => id.startsWith('language-service.')), false)
  assert.equal(afterClear.includes('domain.kotlin.advanced'), false)
  assert.ok(afterClear.includes('toolchain.jdk'))
  assert.ok(afterClear.includes('provider-settings'))
  assert.deepEqual(
    [...panels.entries.keys()].sort(),
    registry.groups().map((group) => group.id).sort(),
  )

  // dispose：全部撤回；重复调用幂等。
  sections.dispose()
  assert.deepEqual(registry.groups(), [])
  assert.deepEqual([...panels.entries.keys()], [])
  sections.dispose()
  assert.deepEqual(registry.groups(), [])
})

test('★ 控制器：provider 目录先到、catalog 后到时也正确合并（异步时序兜底）', () => {
  const registry = fakeRegistry()
  const panels = fakePanels()
  const sections = ide.createWorkbenchIdeConfigSections({ includeProviderSettings: true })
  sections.attachRegistry(registry)
  sections.attachPanels((id, component) => panels.register(id, component))

  sections.updateLanguageProviders(providersOf(), LANGUAGES)
  assert.ok(registry.groups().some((group) => group.id === 'language-service.java'))
  assert.equal(registry.groups().some((group) => group.id === 'toolchain.jdk'), false)

  sections.update(catalogOf())
  const ids = registry.groups().map((group) => group.id)
  assert.ok(ids.includes('toolchain.jdk'))
  assert.ok(ids.includes('language-service.java'))
  assert.ok(ids.includes('domain.java.advanced'))
  const javaSections = registry
    .groups()
    .filter((group) => group.domain?.id === 'java' && group.id !== 'domain.java.advanced')
  assert.deepEqual(
    [...new Set(javaSections.map((group) => JSON.stringify(group.domain)))].length,
    1,
    '同域所有节域引用逐字一致',
  )
  sections.dispose()
})

// ─────────────────────── 4. 语言节过滤 / 状态与产物对应 / 全局兜底 ───────────────────────

function artifactOf(overrides = {}) {
  return {
    providerId: 'ts#bundle',
    artifactId: 'a#bundle',
    role: 'runtime',
    label: 'Bundle',
    autoKind: 'managed',
    state: 'missing',
    installed: false,
    installable: true,
    ...overrides,
  }
}

function languageFixtures() {
  const providers = [
    schemaProvider('ts#server', 'language-server', ['javascript', 'typescript'], { name: 'TS Server' }),
    schemaProvider('ts#lint', 'linter', ['typescript'], { name: 'TS Lint' }),
    schemaProvider('ts#test', 'test', ['typescript'], { name: 'TS Tests' }),
    providerOf('ts#bundle', 'formatter', ['typescript'], { name: 'TS Bundle Tool' }),
    providerOf('ts#noop', 'formatter', ['typescript'], { name: 'TS Noop Formatter' }),
    providerOf('ts#debug', 'debug-adapter', ['typescript'], { name: 'TS Debugger' }),
    providerOf('ts#run', 'run', ['typescript'], { name: 'TS Run' }),
    schemaProvider('java#server', 'language-server', ['java'], { name: 'Java Server' }),
    providerOf('workspace#tool', 'toolchain', undefined, { name: 'Workspace Toolchain' }),
  ]
  const artifacts = [
    artifactOf(),
    artifactOf({ providerId: 'java#server', artifactId: 'j#bundle', label: 'Java Bundle' }),
    artifactOf({
      providerId: 'ts#debug',
      artifactId: 'd#bundle',
      role: 'server',
      label: 'Debug Bundle',
      installable: false,
      state: 'installed',
      installed: true,
    }),
  ]
  return { providers, artifacts }
}

function renderLanguageSection(overrides = {}) {
  const { providers, artifacts } = languageFixtures()
  return renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: overrides.providers ?? providers,
      initialLanguages: LANGUAGES,
      initialArtifacts: overrides.artifacts ?? artifacts,
      languageIds: overrides.languageIds ?? ['javascript', 'typescript'],
      groupMode: 'single',
      groupTitle: overrides.groupTitle ?? 'JavaScript / TypeScript',
      ...(overrides.extra ?? {}),
    }),
  )
}

function renderGlobalSection(overrides = {}) {
  const { providers, artifacts } = languageFixtures()
  return renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: overrides.providers ?? providers,
      initialLanguages: LANGUAGES,
      initialArtifacts: overrides.artifacts ?? artifacts,
    }),
  )
}

test('★ 过滤规则：language-server / 有 schema / 可操作产物可见；只读技术 provider 折叠且不丢全量入口', () => {
  const { providers, artifacts } = languageFixtures()
  const scoped = providerSettings.languageSectionProvidersOf(
    providers,
    ['javascript', 'typescript'],
    artifacts,
  )
  assert.deepEqual(
    scoped.visible.map((provider) => provider.providerId),
    ['ts#server', 'ts#lint', 'ts#test', 'ts#bundle'],
    'language-server / 有 schema / 有可安装产物的 provider 可见',
  )
  assert.equal(scoped.hiddenCount, 3, 'ts#noop / ts#debug / ts#run 被折叠')
  const pure = providerSettings.isLanguageSectionProviderVisible(
    providers.find((provider) => provider.providerId === 'ts#noop'),
    artifacts,
  )
  assert.equal(pure, false)
  // 未满足过滤、但未来有 schema 的 provider 在数据到达时立刻可见。
  const upgraded = providers.map((provider) =>
    provider.providerId === 'ts#noop' ? { ...provider, settingsSchema: SCHEMA } : provider,
  )
  assert.ok(
    providerSettings
      .languageSectionProvidersOf(upgraded, ['typescript'], artifacts)
      .visible.some((provider) => provider.providerId === 'ts#noop'),
  )
  // 无 schema 但出现可安装产物的 provider 也可见。
  const withInstallable = [
    ...providers,
    artifactOf({ providerId: 'ts#debug', artifactId: 'd#install', installable: true, state: 'missing' }),
  ]
  assert.ok(
    providerSettings
      .languageSectionProvidersOf(providers, ['typescript'], withInstallable)
      .visible.some((provider) => provider.providerId === 'ts#debug'),
  )
})

test('★ SSR 语言节：只画本域全局配置；合并为单组；不显示运行状态/工作区；产物只对应本域', () => {
  const html = renderLanguageSection()
  assert.match(html, /data-provider-settings=""/)
  assert.equal(html.includes('data-provider-settings-loading'), false)
  // 只保留一个组，标题由语言数据 / 域标题给出。
  assert.equal((html.match(/data-provider-settings-group="/g) ?? []).length, 1)
  assert.match(html, /data-provider-settings-group="language-section"/)
  assert.match(html, /data-language-group-title="JavaScript \/ TypeScript"/)
  // 页面标题已经写明语言，语言页不再重复渲染分组标题。
  assert.equal(html.includes('data-provider-settings-group-title='), false)
  assert.equal(html.includes('data-provider-settings-group-summary'), false)
  // 本域可见 provider。
  for (const id of ['ts#server', 'ts#lint', 'ts#test', 'ts#bundle']) {
    assert.match(html, new RegExp(`data-provider-settings-provider="${id}"`), `缺少 ${id}`)
  }
  // 折叠项 & 其它语言：不出现在本域节。
  for (const id of ['ts#noop', 'ts#debug', 'ts#run', 'java#server', 'workspace#tool']) {
    assert.equal(html.includes(`data-provider-settings-provider="${id}"`), false, `${id} 不该出现`)
  }
  assert.equal(html.includes('data-provider-settings-hidden-hint'), false)
  assert.equal(html.includes('其它提供者与工具'), false)
  // Schema 表单只包含本域可见 provider。
  assert.match(html, /data-provider-id="ts#server" data-layer="global"/)
  assert.match(html, /data-provider-id="ts#lint" data-layer="global"/)
  assert.equal(html.includes('data-provider-id="java#server" data-layer'), false)
  // IDE 配置只编辑全局设置：不显示范围切换、工作区地址或运行状态/启停按钮。
  assert.equal(html.includes('data-provider-settings-topbar'), false)
  assert.equal(html.includes('data-layer-switch='), false)
  assert.equal(html.includes('data-provider-settings-server'), false)
  assert.equal(html.includes('data-server-action='), false)
  assert.equal(html.includes('/Users/me/workspace/shop'), false)
  // 产物只显示本域可操作项（ts#bundle），其它域 / 已完成 discover 不显示。
  assert.match(html, /data-provider-settings-artifact-key="ts#bundle::a#bundle"/)
  assert.equal(html.includes('data-provider-settings-artifact-key="java#server::j#bundle"'), false)
  assert.equal(html.includes('data-provider-settings-artifact-key="ts#debug::d#bundle"'), false)
})

test('★ SSR 语言节：未来 schema / artifact 到达后可显示（不冻结计划期过滤）', () => {
  const { providers } = languageFixtures()
  const withSchema = providers.map((provider) =>
    provider.providerId === 'ts#noop' ? { ...provider, settingsSchema: SCHEMA } : provider,
  )
  const htmlSchema = renderLanguageSection({ providers: withSchema })
  assert.match(htmlSchema, /data-provider-settings-provider="ts#noop"/)

  const withArtifact = languageFixtures().artifacts.map((artifact) =>
    artifact.providerId === 'ts#debug'
      ? { ...artifact, installable: true, state: 'missing', installed: false }
      : artifact,
  )
  const htmlArtifact = renderLanguageSection({ artifacts: withArtifact })
  assert.match(htmlArtifact, /data-provider-settings-provider="ts#debug"/)
})

test('★ SSR 语言节：groupTitle 支持 locale 键（域标题本地化）与数据原名', () => {
  const keyTitle = renderLanguageSection({ groupTitle: 'domain.typescript' })
  assert.match(keyTitle, /data-language-group-title="TypeScript \/ JavaScript"/)
  const rawTitle = renderLanguageSection({
    groupTitle: 'Rust Lang',
    languageIds: ['rust'],
    providers: [schemaProvider('rust#server', 'language-server', ['rust'])],
    artifacts: [],
  })
  assert.match(rawTitle, /data-language-group-title="Rust Lang"/)
  assert.match(rawTitle, /data-provider-settings-provider="rust#server"/)
  // 没有任何可见 provider 时：不误报「还没有注册任何提供者」。
  const allHidden = renderLanguageSection({
    languageIds: ['typescript'],
    providers: [providerOf('ts#run', 'run', ['typescript'])],
    artifacts: [],
  })
  assert.equal(allHidden.includes('data-provider-settings-empty'), false)
  assert.equal(allHidden.includes('data-provider-settings-provider='), false)
})

test('★ SSR 全局兜底：只列未归入语言页的提供者，语言页内容不重复', () => {
  const html = renderGlobalSection()
  // 被语言页折叠的只读技术项、无语言归属的工作区工具由兜底节承接。
  for (const id of ['ts#noop', 'ts#debug', 'ts#run', 'workspace#tool']) {
    assert.match(html, new RegExp(`data-provider-settings-provider="${id}"`), `兜底节缺少 ${id}`)
  }
  // 语言页已经展示的语言服务器、可配置项和可操作产物不再重复出现。
  for (const id of ['ts#server', 'ts#lint', 'ts#test', 'ts#bundle', 'java#server']) {
    assert.equal(html.includes(`data-provider-settings-provider="${id}"`), false, `${id} 不应重复出现`)
  }
  assert.deepEqual(
    providerSettings
      .otherProviderSettingsProvidersOf(
        languageFixtures().providers,
        languageFixtures().artifacts,
      )
      .map((provider) => provider.providerId),
    ['ts#noop', 'ts#debug', 'ts#run', 'workspace#tool'],
  )
  assert.equal(html.includes('data-provider-settings-hidden-hint'), false)
  assert.equal(html.includes('data-provider-settings-server'), false)
  assert.equal(html.includes('data-server-action='), false)
  assert.equal(html.includes('data-provider-settings-artifact-key="java#server::j#bundle"'), false)
  // 兜底节按语言域归并（JavaScript / TypeScript 合并），分组默认收起。
  assert.match(html, /<details[^>]*data-provider-settings-group="language:javascript\+typescript"/)
  assert.match(html, /data-provider-settings-group="other-tools"/)
  assert.equal(
    (html.match(/<details[^>]*data-provider-settings-group="[^"]*"[^>]*>/g) ?? []).some((tag) =>
      tag.includes(' open'),
    ),
    false,
    '兜底分组默认收起',
  )
})

test('★ 计划里的语言节面板：零 prop 面板以单组模式挂载，SSR 先显示加载态不白屏', () => {
  const plan = ide.workbenchIdeConfigPlanOf(catalogOf(), {
    providers: providersOf(),
    languages: LANGUAGES,
    includeProviderSettings: true,
  })
  const panel = plan.panels.find((item) => item.id === 'language-service.typescript')
  assert.ok(panel !== undefined)
  const html = renderToStaticMarkup(createElement(panel.component))
  assert.match(html, /data-provider-settings=""/)
  assert.match(html, /data-provider-settings-loading=""/)
  assert.equal(html.includes('data-provider-settings-group='), false, 'SSR 未加载时先画加载态')
  assert.equal(
    plan.groups.find((group) => group.id === 'language-service.typescript').label,
    'languageService.sectionTitle',
  )
})

// ─────────────────────── 5. locale 键集 ───────────────────────

test('★ locale：languageService / languageStatus 新键 8 套字典齐全、非空且与 zh 键集一致', () => {
  const dicts = {
    zh: locale.zh,
    en: locale.en,
    ja: locale.ja,
    es: locale.es,
    fr: locale.fr,
    de: locale.de,
    ru: locale.ru,
    pt: locale.pt,
  }
  const prefixes = ['languageService.', 'languageStatus.']
  const reference = Object.keys(locale.zh)
    .filter((key) => prefixes.some((prefix) => key.startsWith(prefix)))
    .sort()
  for (const key of [
    'languageService.sectionTitle',
    'languageService.sectionDescription',
    'languageService.domainDescription',
    'languageService.hiddenHint',
    'languageStatus.title',
    'languageStatus.summary',
    'languageStatus.summaryFailed',
    'languageStatus.stale',
    'languageStatus.unavailable',
  ]) {
    assert.ok(reference.includes(key), `zh 缺少 ${key}`)
  }
  for (const [name, dict] of Object.entries(dicts)) {
    const keys = Object.keys(dict)
      .filter((key) => prefixes.some((prefix) => key.startsWith(prefix)))
      .sort()
    assert.deepEqual(keys, reference, `${name} 的 languageService / languageStatus 键集与 zh 不一致`)
    for (const key of keys) {
      assert.equal(typeof dict[key], 'string')
      assert.ok(dict[key].trim().length > 0, `${name}.${key} 是空串`)
    }
  }
  // 全局兜底节文案不再宣称自己是「语言服务」主入口。
  assert.equal(locale.zh['providerSettings.title'], '其它提供者与工具')
  assert.match(locale.en['providerSettings.description'], /read-only technical providers|fallback/i)
})
