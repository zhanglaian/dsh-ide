// W4：IDE 配置页通用「提供者设置」节的数据模型 / HTTP 客户端 / SSR 视图 / 挂载回归。
//
// 仓库没有 jsdom，所以分四层取证：
//   1. 纯模型：宿主响应归一（坏数据降级）、Schema 表单输入映射、错误键映射、
//      保存后回填（不可变）；
//   2. HTTP 客户端：注入 fake fetch 验证 GET/POST 形状与失败降级；
//   3. SSR 视图：ProviderSettingsView（元数据列表 / 无 Schema 提示 / 通用表单 /
//      错误 / 加载 / 空态）与 ProviderSettingsSection（initialProviders 路径）；
//   4. IDE 配置挂载：workbenchIdeConfigPlanOf 的 includeProviderSettings 选项
//      默认关闭、开启后不依赖 catalog 也产出 `provider-settings` 节 + 同名面板，
//      且控制器在 catalog 到达/清空时保留该节、卸载时清干净。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const providerSettings = await import('../../.scratch/client/client/provider-settings.js')
const ide = await import('../../.scratch/client/client/ide-config.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

// 绑一份真字典（与既有 ide-config 测试同形），让 `{p1}` 模板插值真正发生。
locale.installLocale({
  bind: () => (key, params) => {
    const template = locale.zh[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
  },
})

// ───────────────────────────── 夹具 ─────────────────────────────

const KIT_SCHEMA = {
  type: 'object',
  required: ['command'],
  properties: {
    command: { type: 'string', title: 'Command', default: 'demo' },
    retries: { type: 'number', default: 3 },
    enabled: { type: 'boolean', default: true },
    mode: { type: 'string', enum: ['fast', 'full'], default: 'fast' },
    args: { type: 'array', items: { type: 'string' }, default: ['--quiet'] },
    nested: {
      type: 'object',
      properties: { depth: { type: 'number', default: 2 }, label: { type: 'string' } },
    },
  },
}

/** 宿主 `GET /devtools-languages/providers` 的单个带 Schema provider。 */
function kitProvider(overrides = {}) {
  return {
    providerId: 'kit#lint',
    role: 'linter',
    name: 'Kit Linter',
    scope: 'language',
    languages: ['fake'],
    availability: 'auto',
    priority: 10,
    features: [{ id: 'diagnostics', version: 1 }],
    status: { state: 'registered', healthy: true },
    settingsSchema: KIT_SCHEMA,
    settings: {
      value: { command: 'demo', retries: 5, enabled: true, mode: 'fast', args: ['--quiet'], nested: { depth: 2, label: 'p' } },
      issues: [],
      layers: {
        defaults: { command: 'demo', retries: 3, enabled: true, mode: 'fast', args: ['--quiet'], nested: { depth: 2 } },
        global: { retries: 5 },
        project: { nested: { label: 'p' } },
      },
    },
    ...overrides,
  }
}

/** 宿主列表里的无 Schema 角色 provider。 */
function plainProvider(overrides = {}) {
  return {
    providerId: 'kit#tool',
    role: 'toolchain',
    name: 'Plain Toolchain',
    scope: 'workspace',
    capabilities: ['resolve'],
    status: { state: 'ready', healthy: false, lastErrorCode: 'provider-failed' },
    settings: { value: { a: 1 }, issues: [], layers: { defaults: {}, global: { a: 1 }, project: {} } },
    ...overrides,
  }
}

function listPayload(extra = {}) {
  return { ok: true, providers: [kitProvider(), plainProvider()], ...extra }
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
  }
}

/** 记录调用的 fake fetch。 */
function fakeFetch(response) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    if (typeof response === 'function') return response(url, init)
    if (response instanceof Error) throw response
    return response
  }
  return { impl, calls }
}

function renderView(overrides = {}) {
  return renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsView, {
      providers: listPayload().providers.map(providerSettings.normalizeProviderSettingsItem),
      onChange() {},
      ...overrides,
    }),
  )
}

// ─────────────────────── 1. 纯模型 / 归一 ───────────────────────

test('★ 归一：列表响应 → provider 视图（元数据 / 状态 / 设置层），坏条目丢弃', () => {
  const providers = providerSettings.normalizeProviderSettingsList(listPayload())
  assert.equal(providers.length, 2)
  const kit = providers[0]
  assert.equal(kit.providerId, 'kit#lint')
  assert.equal(kit.name, 'Kit Linter')
  assert.equal(kit.role, 'linter')
  assert.equal(kit.scope, 'language')
  assert.deepEqual(kit.languages, ['fake'])
  assert.equal(kit.availability, 'auto')
  assert.equal(kit.priority, 10)
  assert.deepEqual(kit.features, [{ id: 'diagnostics', version: 1 }])
  assert.deepEqual(kit.status, { state: 'registered', healthy: true })
  assert.deepEqual(kit.settingsSchema, KIT_SCHEMA)
  assert.deepEqual(kit.settings.layers.global, { retries: 5 })
  assert.deepEqual(kit.settings.layers.project, { nested: { label: 'p' } })
  assert.deepEqual(kit.settings.layers.defaults.retries, 3)
  assert.equal(kit.settings.value.retries, 5)
  assert.deepEqual(kit.settings.issues, [])

  const plain = providers[1]
  assert.equal(plain.name, 'Plain Toolchain')
  assert.equal(plain.features, undefined)
  assert.deepEqual(plain.capabilities, ['resolve'])
  assert.equal(plain.settingsSchema, undefined)
  assert.equal(Object.hasOwn(plain, 'settingsSchema'), false)
  assert.deepEqual(plain.status, { state: 'ready', healthy: false, lastErrorCode: 'provider-failed' })
  assert.deepEqual(plain.settings.layers.global, { a: 1 })

  // 坏数据 / 缺 providerId / 非对象 → 丢弃；直接数组与坏外层降级为空
  const dirty = providerSettings.normalizeProviderSettingsList({
    providers: [null, 1, 'x', { name: 'no id' }, { providerId: '  ' }, kitProvider()],
  })
  assert.deepEqual(dirty.map((item) => item.providerId), ['kit#lint'])
  assert.deepEqual(providerSettings.normalizeProviderSettingsList('nope'), [])
  assert.deepEqual(providerSettings.normalizeProviderSettingsList({ ok: true }), [])

  // 缺字段的最小 provider 也得到可信默认值
  const minimal = providerSettings.normalizeProviderSettingsItem({ providerId: 'x#y' })
  assert.equal(minimal.name, 'x#y')
  assert.equal(minimal.role, 'unknown')
  assert.equal(minimal.scope, 'unknown')
  assert.deepEqual(minimal.status, { state: 'unknown', healthy: false })
  assert.deepEqual(minimal.settings, { value: {}, issues: [], layers: { defaults: {}, global: {}, project: {} } })
})

test('★ 映射：只有带 Schema 的 provider 进入通用表单；全局 / 项目层原样传入', () => {
  const providers = providerSettings
    .normalizeProviderSettingsList(listPayload())
    .map(providerSettings.normalizeProviderSettingsItem)
  const inputs = providerSettings.providerSettingsFormInputsOf(providers)
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0].providerId, 'kit#lint')
  assert.equal(inputs[0].name, 'Kit Linter')
  assert.deepEqual(inputs[0].schema, KIT_SCHEMA)
  assert.deepEqual(inputs[0].global, { retries: 5 })
  assert.deepEqual(inputs[0].project, { nested: { label: 'p' } })
  // 只有无 Schema provider 时表单输入为空（节里仍渲染只读列表 + 无可配置项）
  assert.deepEqual(
    providerSettings.providerSettingsFormInputsOf([providerSettings.normalizeProviderSettingsItem(plainProvider())]),
    [],
  )
})

test('★ 错误键：服务端 issue 路径映射到通用表单字段键（数组项归到数组字段）', () => {
  const errors = providerSettings.providerSettingsErrorsOf('kit#lint', [
    { path: '$.command', message: 'required property "command" is missing' },
    { path: '$.nested.depth', message: 'expected number' },
    { path: '$.args[1]', message: 'expected string' },
  ])
  assert.equal(errors['kit#lint:command'], 'required property "command" is missing')
  assert.equal(errors['kit#lint:nested.depth'], 'expected number')
  assert.equal(errors['kit#lint:args'], 'expected string')
  // provider 级汇总始终可见（字段映射不到时也不会静默吞掉）
  assert.match(errors['kit#lint'], /\$\.command/)
  assert.match(errors['kit#lint'], /\$\.nested\.depth/)
  assert.match(errors['kit#lint'], /\$\.args\[1\]/)

  const root = providerSettings.providerSettingsErrorsOf('kit#lint', [{ path: '$', message: 'bad root' }])
  assert.match(root['kit#lint'], /bad root/)

  const fallback = providerSettings.providerSettingsErrorsOf('kit#lint', [], 'provider "kit#lint" is not registered')
  assert.deepEqual(fallback, { 'kit#lint': 'provider "kit#lint" is not registered' })

  const fallbackZh = providerSettings.providerSettingsErrorsOf('kit#lint', [], '')
  assert.equal(fallbackZh['kit#lint'], '设置值未通过校验')
})

test('★ 回填：保存成功只替换目标 provider 的 settings（不可变、不动其它 provider）', () => {
  const providers = listPayload().providers.map(providerSettings.normalizeProviderSettingsItem)
  const saved = {
    value: { retries: 9 },
    issues: [],
    layers: { defaults: {}, global: { retries: 9 }, project: {} },
  }
  const next = providerSettings.applySavedProviderSettings(providers, 'kit#lint', saved)
  assert.notEqual(next, providers)
  assert.notEqual(next[0], providers[0])
  assert.equal(next[0].settings.value.retries, 9)
  assert.deepEqual(next[0].settings.layers.global, { retries: 9 })
  assert.equal(next[1], providers[1], '其它 provider 对象保持同一引用')
  assert.equal(providers[0].settings.value.retries, 5, '原数组不被修改')
  // 未命中的 providerId 不改变内容
  const unchanged = providerSettings.applySavedProviderSettings(providers, 'missing#id', saved)
  assert.deepEqual(unchanged, providers)
})

// ─────────────────────── 2. HTTP 客户端 ───────────────────────

test('★ 读取：GET providers 同源 / no-store；成功归一，失败降级为空 + 可读消息', async () => {
  const { impl, calls } = fakeFetch(jsonResponse(listPayload()))
  const loaded = await providerSettings.loadProviderSettings(impl)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.providers.length, 2)
  assert.deepEqual(loaded.providers.map((item) => item.providerId), ['kit#lint', 'kit#tool'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/devtools-languages/providers')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.equal(calls[0].init.method, undefined)

  // 宿主 ok:false → 可读 message
  const refused = await providerSettings.loadProviderSettings(
    fakeFetch(jsonResponse({ ok: false, message: 'language platform is not available in this host' })).impl,
  )
  assert.equal(refused.ok, false)
  assert.deepEqual(refused.providers, [])
  assert.equal(refused.message, 'language platform is not available in this host')

  // 非 2xx / 网络异常 / 坏 JSON 都降级（不抛）
  const http = await providerSettings.loadProviderSettings(fakeFetch(jsonResponse({}, 503)).impl)
  assert.equal(http.ok, false)
  assert.match(http.message, /HTTP 503/)
  const offline = await providerSettings.loadProviderSettings(fakeFetch(new Error('offline')).impl)
  assert.equal(offline.ok, false)
  assert.deepEqual(offline.providers, [])
  assert.equal(offline.message, 'offline')
  const badJson = await providerSettings.loadProviderSettings(
    fakeFetch({ ok: true, status: 200, async json() { throw new Error('bad json') } }).impl,
  )
  assert.equal(badJson.ok, false)
  assert.equal(badJson.message, 'bad json')
})

test('★ 保存：POST settings JSON 形状；成功回填 / 校验失败 issues / 网络失败降级', async () => {
  const settings = {
    value: { retries: 8 },
    issues: [],
    layers: { defaults: {}, global: { retries: 8 }, project: {} },
  }
  const { impl, calls } = fakeFetch(jsonResponse({ ok: true, settings }))
  const saved = await providerSettings.saveProviderSettings('kit#lint', 'global', { retries: 8 }, impl)
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.settings.layers.global, { retries: 8 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/devtools-languages/settings')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    providerId: 'kit#lint',
    layer: 'global',
    values: { retries: 8 },
  })

  // 校验失败：issues 原样返回、message 可为空，UI 自己映射错误键
  const invalid = await providerSettings.saveProviderSettings(
    'kit#lint',
    'project',
    { retries: 'x' },
    fakeFetch(
      jsonResponse({ ok: false, issues: [{ path: '$.retries', message: 'expected number' }] }),
    ).impl,
  )
  assert.equal(invalid.ok, false)
  assert.deepEqual(invalid.issues, [{ path: '$.retries', message: 'expected number' }])
  assert.equal(invalid.message, '')

  // 宿主可读失败
  const unknown = await providerSettings.saveProviderSettings(
    'missing#id',
    'global',
    {},
    fakeFetch(jsonResponse({ ok: false, message: 'provider "missing#id" is not registered' })).impl,
  )
  assert.equal(unknown.ok, false)
  assert.deepEqual(unknown.issues, [])
  assert.match(unknown.message, /not registered/)

  // 非 JSON 响应 / 网络异常
  const http = await providerSettings.saveProviderSettings(
    'kit#lint',
    'global',
    {},
    fakeFetch({ ok: false, status: 500, async json() { throw new Error('not json') } }).impl,
  )
  assert.equal(http.ok, false)
  assert.match(http.message, /HTTP 500/)
  const offline = await providerSettings.saveProviderSettings(
    'kit#lint',
    'global',
    {},
    fakeFetch(new Error('offline')).impl,
  )
  assert.equal(offline.ok, false)
  assert.equal(offline.message, 'offline')
})

test('★ 作用域：providers / settings / servers 客户端把 sessionId / root 带给宿主；projectDisabled 透传', async () => {
  const providerFetch = fakeFetch(jsonResponse(listPayload()))
  await providerSettings.loadProviderSettings(providerFetch.impl, { sessionId: 'session-a' })
  assert.equal(providerFetch.calls[0].url, '/devtools-languages/providers?sessionId=session-a')
  const bothFetch = fakeFetch(jsonResponse(listPayload()))
  await providerSettings.loadProviderSettings(bothFetch.impl, { root: '/ws/a', sessionId: 'session-a' })
  assert.equal(
    bothFetch.calls[0].url,
    '/devtools-languages/providers?root=%2Fws%2Fa&sessionId=session-a',
  )

  const settings = {
    value: { enabled: false },
    issues: [],
    layers: { defaults: {}, global: {}, project: { enabled: false } },
  }
  const saveFetch = fakeFetch(jsonResponse({ ok: true, settings }))
  await providerSettings.saveProviderSettings(
    'kit#lint',
    'project',
    { enabled: false },
    saveFetch.impl,
    { sessionId: 'session-a' },
  )
  assert.deepEqual(JSON.parse(saveFetch.calls[0].init.body), {
    providerId: 'kit#lint',
    layer: 'project',
    values: { enabled: false },
    sessionId: 'session-a',
  })

  const serverFetch = fakeFetch(
    jsonResponse({
      ok: true,
      servers: [
        {
          providerId: 'lang#server',
          root: '/ws/a',
          state: 'disabled',
          healthy: false,
          projectDisabled: true,
        },
      ],
    }),
  )
  const servers = await providerSettings.loadLanguageServerStatuses(serverFetch.impl, {
    sessionId: 'session-a',
  })
  assert.equal(serverFetch.calls[0].url, '/devtools-languages/servers?sessionId=session-a')
  assert.equal(servers.ok, true)
  assert.equal(servers.servers[0].projectDisabled, true)

  const actionFetch = fakeFetch(jsonResponse({ ok: true }))
  const toggled = await providerSettings.runLanguageServerAction(
    {
      action: 'disable-project',
      providerId: 'lang#server',
      root: '/ws/a',
      sessionId: 'session-a',
    },
    actionFetch.impl,
  )
  assert.deepEqual(toggled, { ok: true })
  assert.deepEqual(JSON.parse(actionFetch.calls[0].init.body), {
    action: 'disable-project',
    providerId: 'lang#server',
    root: '/ws/a',
    sessionId: 'session-a',
  })
})

test('★ 保存/回填（API 兼容）：项目层显式空串路径原样提交、解析结果回填', async () => {
  const resolvedOf = (projectPath) => ({
    value: { binary: { path: projectPath } },
    issues: [],
    layers: {
      defaults: { binary: { path: '' } },
      global: { binary: { path: '/global/server' } },
      project: { binary: { path: projectPath } },
    },
  })
  const resetFetch = fakeFetch(jsonResponse({ ok: true, settings: resolvedOf('') }))
  const saved = await providerSettings.saveProviderSettings(
    'lang#server',
    'project',
    { binary: { path: '' } },
    resetFetch.impl,
  )
  assert.equal(saved.ok, true)
  assert.deepEqual(JSON.parse(resetFetch.calls[0].init.body), {
    providerId: 'lang#server',
    layer: 'project',
    values: { binary: { path: '' } },
  })
  const before = [
    providerSettings.normalizeProviderSettingsItem({
      providerId: 'lang#server',
      role: 'language-server',
      name: 'Lang Server',
      scope: 'language',
      languages: ['alpha'],
      status: { state: 'ready', healthy: true },
      settingsSchema: {
        type: 'object',
        properties: { binary: { type: 'object', properties: { path: { type: 'string', default: '' } } } },
      },
      settings: {
        value: { binary: { path: '/global/server' } },
        issues: [],
        layers: {
          defaults: { binary: { path: '' } },
          global: { binary: { path: '/global/server' } },
          project: {},
        },
      },
    }),
  ]
  const afterReset = providerSettings.applySavedProviderSettings(before, 'lang#server', saved.settings)
  assert.deepEqual(afterReset[0].settings.layers.project, { binary: { path: '' } })
  assert.equal(afterReset[0].settings.value.binary.path, '')
})

// ─────────────────────── 3. SSR 视图 ───────────────────────

test('★ SSR：列出每个 provider 的 name / id / role / scope / status；无 Schema 显示紧凑只读行', () => {
  const html = renderView()
  assert.match(html, /data-provider-settings=""/)
  assert.match(html, /data-provider-settings-list=""/)
  // 带 Schema 的 provider 元数据
  assert.match(html, /data-provider-settings-provider="kit#lint"/)
  assert.match(html, /data-provider-has-schema="true"/)
  assert.match(html, /data-provider-name="">Kit Linter</)
  assert.match(html, /data-provider-id="">kit#lint</)
  assert.match(html, /data-provider-scope="language"/)
  assert.match(html, /data-provider-status="registered"/)
  assert.match(html, /data-provider-healthy="true"/)
  assert.match(html, /data-provider-languages="fake"/)
  assert.match(html, /data-provider-availability="auto"/)
  assert.match(html, /data-provider-configurable="true"/)
  assert.match(html, /data-provider-enabled-toggle=""/)
  assert.match(html, /aria-label="切换 Kit Linter 的启用状态"/)
  // 无 Schema 的 provider：紧凑只读行 + 状态 / 角色标签，不进入 Schema 表单，
  // 也不逐个刷「无可配置项」
  assert.match(html, /data-provider-settings-provider="kit#tool"/)
  assert.match(html, /data-provider-has-schema="false"/)
  assert.match(html, /data-provider-compact="true"/)
  assert.match(html, /data-provider-configurable="false"/)
  assert.equal((html.match(/data-provider-no-schema/g) ?? []).length, 0)
  assert.match(html, /data-provider-last-error="">provider-failed</)
  // 通用表单出现且只有带 Schema 的 provider 进表单
  assert.match(html, /data-schema-settings-panel=""/)
  assert.match(html, /data-provider-id="kit#lint" data-layer="global"/)
  assert.equal(html.includes('data-provider-id="kit#tool" data-layer'), false)
})

test('★ SSR：通用 Schema 表单字段由 Schema 驱动（string/number/boolean/enum/array/nested）', () => {
  const html = renderView()
  for (const path of ['command', 'retries', 'mode', 'args', 'nested.depth', 'nested.label']) {
    assert.ok(html.includes(`data-field-input="${path}"`), `缺少字段控件 ${path}`)
    assert.ok(html.includes(`data-field-path="${path}"`), `缺少字段容器 ${path}`)
  }
  // enabled 已提升为卡片头的开关，不再重复出现在高级设置表单里。
  assert.equal(html.includes('data-field-input="enabled"'), false)
  assert.match(html, /data-provider-enabled="true"/)
  assert.match(html, /aria-checked="true"[^>]*data-provider-enabled-toggle=""/)
  // IDE 配置只编辑全局设置：没有全局 / 项目范围切换，也没有运行状态/工作区地址。
  assert.equal(html.includes('data-provider-settings-topbar'), false)
  assert.equal(html.includes('data-layer-switch='), false)
  assert.equal(html.includes('data-provider-settings-server'), false)
  // IDE 配置只读全局层：retries = 5 来自 global；项目层 nested.label=p 不再出现在这里。
  assert.match(html, /data-field-input="retries"[^>]*value="5"/)
  assert.match(html, /data-field-input="nested.label"[^>]*value=""/)

  // 纯无 Schema 的列表：不渲染通用表单，但保留提示
  const plainOnly = renderView({
    providers: [providerSettings.normalizeProviderSettingsItem(plainProvider())],
    groupMode: 'single',
  })
  assert.match(plainOnly, /data-provider-settings-no-schema="">当前没有可配置的设置项。</)
  assert.equal(plainOnly.includes('data-schema-settings-panel'), false)
})

test('★ SSR：错误 / 保存态 / 加载 / 读取失败 + 重试 / 空态（不阻塞其它 provider）', () => {
  const html = renderView({
    errors: { 'kit#lint': '校验失败：retries', 'kit#lint:retries': 'expected number' },
    saving: true,
  })
  assert.match(html, /data-provider-error="kit#lint"/)
  assert.match(html, /校验失败：retries/)
  assert.match(html, /expected number/)
  assert.match(html, /data-saving=""/)
  assert.match(html, /aria-busy="true"/)

  const loading = renderView({ providers: [], loading: true })
  assert.match(loading, /data-provider-settings-loading=""/)
  assert.match(loading, /正在读取语言服务配置…/)
  assert.equal(loading.includes('data-provider-settings-empty'), false)

  const failed = renderView({ providers: [], loadError: 'offline', onRetry() {} })
  assert.match(failed, /data-provider-settings-load-error=""/)
  assert.match(failed, /读取语言服务配置失败：offline/)
  assert.match(failed, /data-provider-settings-retry=""/)
  assert.match(failed, />重试</)
  assert.equal(failed.includes('data-provider-settings-empty'), false)

  const empty = renderView({ providers: [] })
  assert.match(empty, /data-provider-settings-empty=""/)
  assert.match(empty, /没有其它提供者，所有已注册提供者都已归入对应语言页。/)
  assert.equal(empty.includes('data-schema-settings-panel'), false)
})

test('★ SSR：ProviderSettingsSection initialProviders 立即渲染；缺省走挂载后加载（SSR 只显示加载态）', () => {
  const providers = listPayload().providers.map(providerSettings.normalizeProviderSettingsItem)
  const ready = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: providers,
      initialLanguages: [{ id: 'fake', name: 'Fake' }],
      languageIds: ['fake'],
      groupMode: 'single',
      groupTitle: 'Fake',
    }),
  )
  assert.match(ready, /data-provider-settings=""/)
  assert.equal(ready.includes('data-provider-settings-loading'), false)
  assert.match(ready, /data-provider-settings-provider="kit#lint"/)
  assert.match(ready, /data-schema-settings-panel=""/)
  assert.equal(ready.includes('data-provider-settings-provider="kit#tool"'), false)

  const loading = renderToStaticMarkup(createElement(providerSettings.ProviderSettingsSection))
  assert.match(loading, /data-provider-settings-loading=""/)
  assert.equal(loading.includes('data-provider-settings-list'), false)
})

test('★ SSR 配置页收敛：只有全局配置；不显示范围切换/运行状态/工作区/启停按钮；兜底只列剩余提供者', () => {
  const servers = [{ providerId: 'lang#server', root: '/work/shop', state: 'ready', healthy: true }]
  const single = renderView({
    providers: [providerOf()],
    // 兼容调用方若仍传旧状态 props，也必须被忽略（运行态由底部状态条负责）。
    servers,
    serversError: 'HTTP 404',
    groupMode: 'single',
    groupTitle: 'Alpha',
  })
  // 单一语言页只有一张 provider 卡片；页面标题已经给了语言，不再重复分组标题。
  assert.equal(single.includes('data-provider-settings-group-title='), false)
  assert.equal(single.includes('data-provider-settings-group-summary'), false)
  assert.equal((single.match(/data-provider-settings-provider="lang#server"/g) ?? []).length, 1)
  // 配置页不显示全局/项目范围切换、工作区地址、运行状态或启停/日志按钮。
  assert.equal(single.includes('data-provider-settings-topbar'), false)
  assert.equal(single.includes('data-layer-switch='), false)
  assert.equal(single.includes('data-provider-settings-server'), false)
  assert.equal(single.includes('data-server-action='), false)
  assert.equal(single.includes('/work/shop'), false)
  assert.equal(single.includes('修改范围'), false)
  assert.equal(single.includes('全局设置对所有项目生效'), false)
  assert.equal(single.includes('当前项目'), false)
  // 每服务可单独设置自动 / 手动；其余字段收进每个服务自己的折叠高级设置。
  assert.match(single, /data-provider-settings-advanced="lang#server"/)
  assert.match(single, /data-provider-settings-settings-fold=""/)
  assert.match(single, /data-provider-install-policy="auto"/)
  assert.match(single, /data-install-policy-option="auto"[^>]*aria-pressed="true"/)
  assert.match(single, /data-install-policy-option="manual"[^>]*aria-pressed="false"/)
  const hintIndex = single.indexOf('data-provider-settings-restart-hint')
  const formIndex = single.indexOf('data-schema-settings-panel')
  assert.ok(hintIndex >= 0 && hintIndex < formIndex, '保存说明在可见的服务设置之前')
  assert.equal(single.includes('data-field-input="enabled"'), false, '启用开关在卡片头')
  assert.match(single, /data-provider-enabled-toggle=""/)
  assert.equal(single.includes('data-field-input="installPolicy"'), false, '安装方式只由卡片开关编辑，不在表单里重复')

  const providers = [kitProvider(), plainProvider()].map(
    providerSettings.normalizeProviderSettingsItem,
  )
  const fallback = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: providers,
      initialLanguages: [{ id: 'fake', name: 'Fake' }],
      initialArtifacts: [],
    }),
  )
  // 已有语言页入口的 provider 不再在这里重复；只留下其它工具。
  assert.equal(fallback.includes('data-provider-settings-provider="kit#lint"'), false)
  assert.match(fallback, /data-provider-settings-provider="kit#tool"/)
  assert.equal(fallback.includes('data-provider-settings-group="language:fake"'), false)
  assert.match(fallback, /data-provider-settings-group="other-tools"/)
  const groupTag =
    /<details[^>]*data-provider-settings-group="other-tools"[^>]*>/u.exec(fallback)?.[0] ?? ''
  assert.ok(groupTag.length > 0)
  assert.equal(groupTag.includes(' open'), false, '兜底分组默认收起')
  assert.match(fallback, /data-provider-settings-group-title="">其它工具</)
  assert.match(fallback, /data-provider-settings-group-count="">1</)

  const covered = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: [providerSettings.normalizeProviderSettingsItem(kitProvider())],
      initialLanguages: [{ id: 'fake', name: 'Fake' }],
      initialArtifacts: [],
    }),
  )
  assert.match(covered, /data-provider-settings-empty=""/)
  assert.ok(covered.includes('没有其它提供者'))
  assert.equal(covered.includes('data-provider-settings-provider='), false)
})

test('★ 安装方式：显式 auto/manual 与旧配置按路径推断；卡片开关显示当前模式', () => {
  const settingsOf = (value, global = value) => ({
    value,
    issues: [],
    layers: { defaults: {}, global, project: {} },
  })
  const defaultProvider = providerOf()
  const legacyManual = providerOf({
    settings: settingsOf({ enabled: true, binary: { path: '/opt/jdtls' } }),
  })
  const explicitAuto = providerOf({
    settings: settingsOf({
      enabled: true,
      installPolicy: 'auto',
      binary: { path: '/opt/leftover' },
    }),
  })
  const explicitManual = providerOf({
    settings: settingsOf({ enabled: true, installPolicy: 'manual' }),
  })

  assert.deepEqual(providerSettings.providerInstallPolicyOf(defaultProvider), {
    mode: 'auto',
    explicit: false,
    missingPathCount: 0,
  })
  assert.deepEqual(providerSettings.providerInstallPolicyOf(legacyManual), {
    mode: 'manual',
    explicit: false,
    missingPathCount: 0,
  })
  assert.deepEqual(providerSettings.providerInstallPolicyOf(explicitAuto), {
    mode: 'auto',
    explicit: true,
    missingPathCount: 0,
  })
  assert.deepEqual(providerSettings.providerInstallPolicyOf(explicitManual), {
    mode: 'manual',
    explicit: true,
    missingPathCount: 1,
  })
  assert.equal(providerSettings.providerInstallPolicyOf(formatterOf()), undefined)
  assert.equal(providerSettings.providerInstallPolicyOf(plainToolOf()), undefined)
  // 层感知：项目未显式覆盖时继承全局值，但按钮仍允许写入项目层覆盖。
  const layered = providerOf({
    settings: {
      value: { enabled: true, installPolicy: 'manual' },
      issues: [],
      layers: { defaults: {}, global: { installPolicy: 'manual' }, project: {} },
    },
  })
  assert.deepEqual(providerSettings.providerInstallPolicyOf(layered, 'global'), {
    mode: 'manual',
    explicit: true,
    missingPathCount: 1,
  })
  assert.deepEqual(providerSettings.providerInstallPolicyOf(layered, 'project'), {
    mode: 'manual',
    explicit: false,
    missingPathCount: 1,
  })

  // 安装方式由卡片开关编辑；通用表单的克隆 Schema 不再出现 installPolicy，也不会把它当成未知字段。
  const inputs = providerSettings.providerSettingsFormInputsOf([explicitAuto])
  assert.equal('installPolicy' in inputs[0].schema.properties, false)
  assert.equal(inputs[0].schema.additionalProperties, true)

  const manualHtml = renderView({
    providers: [explicitManual],
    groupMode: 'single',
    onInstallPolicyChange() {},
  })
  assert.match(manualHtml, /data-provider-install-policy="manual"/)
  assert.match(manualHtml, /data-provider-install-policy-explicit="true"/)
  assert.match(manualHtml, /data-install-policy-option="manual"[^>]*aria-pressed="true"/)
  assert.match(manualHtml, /data-install-policy-option="manual"[^>]*aria-pressed="true"[^>]*disabled=""/)
  assert.match(manualHtml, /data-install-policy-option="auto"[^>]*aria-pressed="false"/)
  assert.match(manualHtml, /仍有 1 个路径未填写/)
  // 手动模式：路径输入框紧跟安装方式出现（不再埋在下方 Schema 表单里）。
  assert.match(manualHtml, /data-provider-manual-paths=""/)
  assert.match(manualHtml, /data-manual-path-input="binary\.path"/)
  assert.match(manualHtml, /data-manual-path-pick="binary\.path"/)
  assert.equal(manualHtml.includes('data-field-input="binary.path"'), false)
  assert.equal(manualHtml.includes('data-field-input="installPolicy"'), false)

  const autoHtml = renderView({
    providers: [explicitAuto],
    groupMode: 'single',
    onInstallPolicyChange() {},
  })
  assert.match(autoHtml, /data-provider-install-policy="auto"/)
  assert.match(autoHtml, /data-install-policy-option="auto"[^>]*aria-pressed="true"[^>]*disabled=""/)
  assert.match(autoHtml, /自动模式下不生效/)
  assert.equal(autoHtml.includes('data-provider-manual-paths'), false, '自动模式不显示手动路径编辑器')

  const managedArtifact = {
    providerId: 'lang#server',
    artifactId: 'server',
    role: 'server',
    label: 'Managed Server',
    autoKind: 'managed',
    state: 'installed',
    installed: true,
    installable: true,
    fact: { present: true, version: '1.0.0', path: '/managed/server' },
  }
  const autoWithArtifact = renderView({
    providers: [explicitAuto],
    artifacts: [managedArtifact],
    groupMode: 'single',
    onInstallPolicyChange() {},
  })
  assert.ok(autoWithArtifact.includes('Managed Server'))
  const manualWithArtifact = renderView({
    providers: [explicitManual],
    artifacts: [managedArtifact],
    groupMode: 'single',
    onInstallPolicyChange() {},
  })
  assert.equal(
    manualWithArtifact.includes('Managed Server'),
    false,
    '手动模式隐藏已安装的受管产物，避免误导为当前正在使用',
  )

  // 保存中禁用两个切换按钮。
  const savingHtml = renderView({
    providers: [legacyManual],
    groupMode: 'single',
    saving: true,
    onInstallPolicyChange() {},
  })
  assert.match(savingHtml, /data-install-policy-option="auto"[^>]*aria-pressed="false"[^>]*disabled=""/)
  assert.match(savingHtml, /data-install-policy-option="manual"[^>]*aria-pressed="true"[^>]*disabled=""/)
})

// ─────────────────────── 4. IDE 配置挂载 ───────────────────────

/** 最小 catalog（与既有 workbench 测试同形）。 */
function catalogOf(overrides = {}) {
  const domain = { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' }
  return {
    path: '/home/user/.dsh/dshIDE/settings.json',
    exists: true,
    diagnostics: [],
    kinds: [{ kind: 'jdk', label: 'JDK', domain, order: 10 }],
    languageServices: [],
    ...overrides,
  }
}

function fakeRegistry(initial = []) {
  const groups = [...initial]
  return {
    groups: () => groups.slice(),
    register(group) {
      if (groups.some((existing) => existing.id === group.id)) throw new Error(`duplicate group ${group.id}`)
      groups.push(group)
      return () => {
        const index = groups.indexOf(group)
        if (index !== -1) groups.splice(index, 1)
      }
    },
  }
}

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

function install(options, catalog) {
  const registry = fakeRegistry()
  const panels = fakePanels()
  const sections = ide.createWorkbenchIdeConfigSections(options)
  sections.attachRegistry(registry)
  sections.attachPanels((id, component) => panels.register(id, component))
  if (catalog !== undefined) sections.update(catalog)
  return { sections, registry, panels }
}

test('★ 计划：includeProviderSettings 默认关闭（旧计划不变）；开启后不依赖 catalog，产出 provider-settings 节 + 同名面板', () => {
  assert.deepEqual(ide.workbenchIdeConfigPlanOf(undefined), { groups: [], panels: [] })
  const withCatalog = ide.workbenchIdeConfigPlanOf(catalogOf())
  assert.deepEqual(
    withCatalog.groups.map((group) => group.id).sort(),
    ['domain.java.advanced', 'toolchain.jdk'],
  )
  assert.equal(withCatalog.groups.some((group) => group.id === 'provider-settings'), false)

  const enabledWithoutCatalog = ide.workbenchIdeConfigPlanOf(undefined, { includeProviderSettings: true })
  assert.deepEqual(enabledWithoutCatalog.groups.map((group) => group.id), ['provider-settings'])
  assert.deepEqual(enabledWithoutCatalog.panels.map((panel) => panel.id), ['provider-settings'])

  const enabled = ide.workbenchIdeConfigPlanOf(catalogOf(), { includeProviderSettings: true })
  assert.deepEqual(
    enabled.groups.map((group) => group.id).sort(),
    ['domain.java.advanced', 'provider-settings', 'toolchain.jdk'],
  )
  const group = enabled.groups.find((item) => item.id === 'provider-settings')
  assert.equal(group.label, 'providerSettings.title')
  assert.equal(group.description, 'providerSettings.description')
  assert.equal(group.translate(group.label), '其它提供者与工具')
  assert.equal(group.order, ide.PROVIDER_SETTINGS_IDE_CONFIG_SECTION_ORDER)
  assert.ok(group.order > 100, '全局兜底节排在所有语言域（含动态域）之后')
  assert.equal(group.domain, undefined, '不带域 → 页面合成单节域（不引入新域声明）')
  assert.deepEqual(group.fields, [])
  assert.equal(group.fields.length, 0)

  const panel = enabled.panels.find((item) => item.id === 'provider-settings')
  assert.equal(typeof panel.component, 'function')
  const ssr = renderToStaticMarkup(createElement(panel.component))
  assert.match(ssr, /data-provider-settings=""/)
  assert.match(ssr, /data-provider-settings-loading=""/)
})

test('★ 控制器：开启后 catalog 未到也注册；catalog 到达 / 清空时保留该节；卸载全部撤回', () => {
  const { sections, registry, panels } = install({ includeProviderSettings: true })
  // 还没有 catalog：通用节已经挂上（不依赖 runs 的 catalog 端点）
  assert.deepEqual(registry.groups().map((group) => group.id), ['provider-settings'])
  assert.deepEqual([...panels.entries.keys()], ['provider-settings'])
  const group = registry.groups()[0]
  assert.equal(group.source !== undefined, true)
  assert.equal(typeof panels.entries.get('provider-settings'), 'function')

  // catalog 到达：追加 toolchain.* / language-service.* / advanced，通用节保持
  sections.update(catalogOf())
  assert.deepEqual(
    registry.groups().map((item) => item.id).sort(),
    ['domain.java.advanced', 'provider-settings', 'toolchain.jdk'],
  )
  assert.deepEqual(
    [...panels.entries.keys()].sort(),
    ['domain.java.advanced', 'provider-settings', 'toolchain.jdk'],
  )
  assert.equal(typeof panels.entries.get('provider-settings'), 'function')

  // catalog 清空：catalog 驱动的节撤掉，通用节仍在
  sections.update(undefined)
  assert.deepEqual(registry.groups().map((item) => item.id), ['provider-settings'])
  assert.deepEqual([...panels.entries.keys()], ['provider-settings'])

  // 卸载：全部撤回，重复 dispose 幂等
  sections.dispose()
  assert.deepEqual(registry.groups(), [])
  assert.deepEqual([...panels.entries.keys()], [])
  sections.dispose()
})

test('★ 控制器：默认选项（既有单测 / 旧调用）不新增 provider-settings 节', () => {
  const { sections, registry, panels } = install(undefined, catalogOf())
  assert.deepEqual(
    registry.groups().map((group) => group.id).sort(),
    ['domain.java.advanced', 'toolchain.jdk'],
  )
  assert.equal(panels.entries.has('provider-settings'), false)
  sections.update(undefined)
  assert.deepEqual(registry.groups(), [])
  assert.deepEqual([...panels.entries.keys()], [])
  sections.dispose()
})

// ─────────────────────── 5. W8：语言中心（分组 / 状态 / 日志） ───────────────────────

const LANGUAGE_NAMES = [
  { id: 'alpha', name: 'Alpha Lang' },
  { id: 'beta', name: 'Beta Lang' },
]

const SIMPLE_SCHEMA = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean', title: 'Enabled', default: true },
    tuning: { type: 'number', title: 'Tuning', default: 1 },
    installPolicy: {
      type: 'string',
      enum: ['auto', 'manual'],
      title: 'Installation mode',
    },
    binary: {
      type: 'object',
      properties: { path: { type: 'string', title: 'Binary path' } },
    },
  },
}

function providerOf(overrides = {}) {
  return providerSettings.normalizeProviderSettingsItem({
    providerId: 'lang#server',
    role: 'language-server',
    name: 'Alpha Server',
    scope: 'language',
    languages: ['alpha', 'beta'],
    status: { state: 'ready', healthy: true },
    settingsSchema: SIMPLE_SCHEMA,
    settings: {
      value: { enabled: true },
      issues: [],
      layers: { defaults: { enabled: true }, global: {}, project: {} },
    },
    ...overrides,
  })
}

function formatterOf(overrides = {}) {
  return providerOf({
    providerId: 'lang#formatter',
    role: 'formatter',
    name: 'Alpha Formatter',
    languages: ['beta', 'alpha'],
    settingsSchema: undefined,
    settings: { value: {}, issues: [], layers: { defaults: {}, global: {}, project: {} } },
    ...overrides,
  })
}

function betaLintOf(overrides = {}) {
  return providerOf({
    providerId: 'lang#lint',
    role: 'linter',
    name: 'Beta Linter',
    languages: ['beta'],
    settingsSchema: {
      type: 'object',
      properties: { strict: { type: 'boolean', title: 'Strict', default: true } },
    },
    settings: {
      value: { strict: true },
      issues: [],
      layers: { defaults: { strict: true }, global: {}, project: {} },
    },
    ...overrides,
  })
}

function plainToolOf(overrides = {}) {
  return providerSettings.normalizeProviderSettingsItem({
    providerId: 'tool#plain',
    role: 'toolchain',
    name: 'Plain Toolchain',
    scope: 'workspace',
    status: { state: 'ready', healthy: true },
    settings: { value: {}, issues: [], layers: { defaults: {}, global: {}, project: {} } },
    ...overrides,
  })
}

test('★ W8 分组：按语言显示名归并；同 provider 多语言只出现一次；无语言归中性组且最后', () => {
  const providers = [
    betaLintOf(),
    formatterOf(),
    providerOf(),
    plainToolOf(),
  ]
  const groups = providerSettings.groupProvidersByLanguage(providers, LANGUAGE_NAMES, '其它工具')

  assert.deepEqual(
    groups.map((group) => group.key),
    ['language:alpha+beta', 'language:beta', 'other-tools'],
    '含 language-server 的组优先，其后是 linter，最后是无语言的中性组',
  )
  const merged = groups[0]
  assert.deepEqual(merged.languageIds, ['alpha', 'beta'])
  assert.equal(merged.title, 'Alpha Lang / Beta Lang', '组标题用后端给的显示名连接')
  assert.equal(merged.isOther, false)
  assert.deepEqual(
    merged.providers.map((provider) => provider.providerId),
    ['lang#server', 'lang#formatter'],
    'language-server 置前；同 provider 的多个语言合并成一组，不重复出现',
  )
  assert.equal(
    [...merged.providers].filter((provider) => provider.providerId === 'lang#server').length,
    1,
    '多语言 provider 只出现一次',
  )
  assert.deepEqual(groups[1].providers.map((provider) => provider.providerId), ['lang#lint'])
  assert.equal(groups[1].title, 'Beta Lang')
  assert.equal(groups[2].isOther, true)
  assert.equal(groups[2].title, '其它工具')
  assert.deepEqual(groups[2].providers.map((provider) => provider.providerId), ['tool#plain'])

  // 未给语言名称表 / 名称为空时退回 language id（绝不硬编码语言名）
  const fallback = providerSettings.groupProvidersByLanguage(
    [providerOf(), plainToolOf()],
    [{ id: 'alpha', name: '' }, { id: 'beta', name: '   ' }],
    'Other tools',
  )
  assert.equal(fallback[0].title, 'alpha / beta')
  assert.equal(fallback[1].title, 'Other tools')

  // 同一组内按通用角色阶梯排序（格式化 → 检查 → 测试 → 运行 → 构建 → 工具链）
  const roleOrder = providerSettings.groupProvidersByLanguage(
    [
      providerOf({ providerId: 'r#tool', role: 'toolchain', languages: ['alpha'], settingsSchema: undefined }),
      providerOf({ providerId: 'r#build', role: 'build', languages: ['alpha'], settingsSchema: undefined }),
      providerOf({ providerId: 'r#test', role: 'test', languages: ['alpha'], settingsSchema: undefined }),
      providerOf({ providerId: 'r#lint', role: 'linter', languages: ['alpha'], settingsSchema: undefined }),
      providerOf({ providerId: 'r#fmt', role: 'formatter', languages: ['alpha'], settingsSchema: undefined }),
    ],
    [{ id: 'alpha', name: 'Alpha' }],
  )
  assert.deepEqual(
    roleOrder[0].providers.map((provider) => provider.providerId),
    ['r#fmt', 'r#lint', 'r#test', 'r#build', 'r#tool'],
  )

  // 没有语言的 language-server 仍归中性组，但因 language-server 身份排到最前；
  // 中性组内部 language-server 也排在其它角色之前。
  const noLangServer = providerOf({
    providerId: 'x#server',
    role: 'language-server',
    languages: undefined,
    settingsSchema: undefined,
  })
  const mixed = providerSettings.groupProvidersByLanguage(
    [betaLintOf(), noLangServer, plainToolOf()],
    LANGUAGE_NAMES,
    '其它工具',
  )
  assert.deepEqual(
    mixed.map((group) => group.key),
    ['other-tools', 'language:beta'],
    '含 language-server 的中性组优先于普通 linter 组',
  )
  assert.deepEqual(
    mixed[0].providers.map((provider) => provider.providerId),
    ['x#server', 'tool#plain'],
  )
})

test('★ W8 展示辅助：root 短写 / server key / 语言名称表归一', () => {
  assert.equal(providerSettings.shortRootOf(undefined), undefined)
  assert.equal(providerSettings.shortRootOf('   '), undefined)
  assert.equal(providerSettings.shortRootOf('/'), '/')
  assert.equal(providerSettings.shortRootOf('/work'), '/work')
  assert.equal(providerSettings.shortRootOf('/work/project'), '/work/project')
  assert.equal(providerSettings.shortRootOf('/Users/me/workspace/shop/'), '…/workspace/shop')
  assert.equal(providerSettings.shortRootOf('C:\\Users\\me\\proj'), '…/me/proj')

  const a = providerSettings.languageServerKeyOf({ providerId: 'p', root: '/a' })
  const b = providerSettings.languageServerKeyOf({ providerId: 'p', root: '/b' })
  const c = providerSettings.languageServerKeyOf({ providerId: 'p' })
  assert.notEqual(a, b, '同一 provider 的不同 root 是不同状态条目')
  assert.notEqual(a, c)
  assert.ok(a.includes('p'))

  assert.deepEqual(
    providerSettings.normalizeProviderLanguages([
      { id: 'alpha', name: 'Alpha Lang' },
      { id: 'beta' },
      { id: 'alpha', name: 'Dup' },
      { id: '   ' },
      null,
      'x',
    ]),
    [{ id: 'alpha', name: 'Alpha Lang' }, { id: 'beta', name: 'beta' }],
  )
  assert.deepEqual(providerSettings.normalizeProviderLanguages('nope'), [])
})

test('★ W8 读取：GET providers 同时归一顶层 languages；缺省时响应形状不变', async () => {
  const withLanguages = await providerSettings.loadProviderSettings(
    fakeFetch(jsonResponse(listPayload({ languages: [...LANGUAGE_NAMES, { id: 'bad' }] }))).impl,
  )
  assert.equal(withLanguages.ok, true)
  assert.deepEqual(withLanguages.languages, [...LANGUAGE_NAMES, { id: 'bad', name: 'bad' }])

  const withoutLanguages = await providerSettings.loadProviderSettings(
    fakeFetch(jsonResponse(listPayload())).impl,
  )
  assert.equal(withoutLanguages.ok, true)
  assert.equal(Object.hasOwn(withoutLanguages, 'languages'), false)
})

test('★ W8 读取：GET servers 同源 / no-store；成功归一；404/500/网络/坏 JSON 降级不抛', async () => {
  const { impl, calls } = fakeFetch(
    jsonResponse({
      ok: true,
      servers: [
        {
          providerId: 'lang#server',
          root: '/work/shop',
          languageId: 'alpha',
          state: 'failed',
          healthy: false,
          message: 'launch failed',
          code: 'spawn-failed',
          pid: 4321,
          logTail: 'stack line',
        },
        { providerId: 'lang#server', root: '/work/other', state: 'ready', healthy: true },
        { providerId: '   ', state: 'ready', healthy: true },
        null,
      ],
    }),
  )
  const loaded = await providerSettings.loadLanguageServerStatuses(impl)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.servers.length, 2)
  assert.deepEqual(loaded.servers[0], {
    providerId: 'lang#server',
    root: '/work/shop',
    languageId: 'alpha',
    state: 'failed',
    healthy: false,
    message: 'launch failed',
    code: 'spawn-failed',
    pid: 4321,
    logTail: 'stack line',
  })
  assert.deepEqual(loaded.servers[1], {
    providerId: 'lang#server',
    root: '/work/other',
    state: 'ready',
    healthy: true,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/devtools-languages/servers')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.equal(calls[0].init.method, undefined)

  const notFound = await providerSettings.loadLanguageServerStatuses(
    fakeFetch(jsonResponse({}, 404)).impl,
  )
  assert.deepEqual(notFound, { ok: false, servers: [], message: 'HTTP 404' })
  const serverError = await providerSettings.loadLanguageServerStatuses(
    fakeFetch(jsonResponse({}, 500)).impl,
  )
  assert.deepEqual(serverError, { ok: false, servers: [], message: 'HTTP 500' })
  const refused = await providerSettings.loadLanguageServerStatuses(
    fakeFetch(jsonResponse({ ok: false, message: 'endpoint unavailable' })).impl,
  )
  assert.deepEqual(refused, { ok: false, servers: [], message: 'endpoint unavailable' })
  const offline = await providerSettings.loadLanguageServerStatuses(
    fakeFetch(new Error('offline')).impl,
  )
  assert.deepEqual(offline, { ok: false, servers: [], message: 'offline' })
  const badJson = await providerSettings.loadLanguageServerStatuses(
    fakeFetch({ ok: true, status: 200, async json() { throw new Error('bad json') } }).impl,
  )
  assert.deepEqual(badJson, { ok: false, servers: [], message: 'bad json' })
})

test('★ W8 操作：POST server-action JSON 形状（含/不含 root）；失败 / 非 2xx / 网络降级', async () => {
  const { impl, calls } = fakeFetch(jsonResponse({ ok: true }))
  const restarted = await providerSettings.runLanguageServerAction(
    { action: 'restart', providerId: 'lang#server', root: '/work/shop' },
    impl,
  )
  assert.deepEqual(restarted, { ok: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/devtools-languages/server-action')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    action: 'restart',
    providerId: 'lang#server',
    root: '/work/shop',
  })

  const stoppedFetch = fakeFetch(jsonResponse({ ok: true }))
  const stopped = await providerSettings.runLanguageServerAction(
    { action: 'stop', providerId: 'lang#server' },
    stoppedFetch.impl,
  )
  assert.deepEqual(stopped, { ok: true })
  const stopBody = JSON.parse(stoppedFetch.calls[0].init.body)
  assert.deepEqual(stopBody, { action: 'stop', providerId: 'lang#server' })
  assert.equal(Object.hasOwn(stopBody, 'root'), false)

  const failed = await providerSettings.runLanguageServerAction(
    { action: 'restart', providerId: 'lang#server' },
    fakeFetch(jsonResponse({ ok: false, message: 'cannot restart' })).impl,
  )
  assert.deepEqual(failed, { ok: false, message: 'cannot restart' })

  const failedNoMessage = await providerSettings.runLanguageServerAction(
    { action: 'stop', providerId: 'lang#server' },
    fakeFetch(jsonResponse({ ok: false })).impl,
  )
  assert.equal(failedNoMessage.ok, false)
  assert.ok(failedNoMessage.message.length > 0)

  const http = await providerSettings.runLanguageServerAction(
    { action: 'restart', providerId: 'lang#server' },
    fakeFetch(jsonResponse({}, 500)).impl,
  )
  assert.deepEqual(http, { ok: false, message: 'HTTP 500' })
  const offline = await providerSettings.runLanguageServerAction(
    { action: 'stop', providerId: 'lang#server' },
    fakeFetch(new Error('offline')).impl,
  )
  assert.deepEqual(offline, { ok: false, message: 'offline' })
})

test('★ W8 日志：GET server-logs 查询参数与 root 省略；lines / tail 兜底；失败降级', async () => {
  const { impl, calls } = fakeFetch(
    jsonResponse({
      ok: true,
      providerId: 'lang#server',
      root: '/work/shop',
      lines: ['line 1', 'line 2'],
    }),
  )
  const loaded = await providerSettings.loadLanguageServerLogs(
    { providerId: 'lang#server', root: '/work/shop' },
    impl,
  )
  assert.equal(loaded.ok, true)
  assert.deepEqual(loaded, {
    ok: true,
    providerId: 'lang#server',
    root: '/work/shop',
    lines: ['line 1', 'line 2'],
  })
  const url = new URL(calls[0].url, 'http://localhost')
  assert.equal(url.pathname, '/devtools-languages/server-logs')
  assert.equal(url.searchParams.get('providerId'), 'lang#server')
  assert.equal(url.searchParams.get('root'), '/work/shop')
  assert.equal(calls[0].init.method, undefined)
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.cache, 'no-store')

  // root 省略 + 字符串形式的 providerId；返回没有 root
  const noRootFetch = fakeFetch(jsonResponse({ ok: true, providerId: 'lang#server', lines: [] }))
  const noRoot = await providerSettings.loadLanguageServerLogs('lang#server', noRootFetch.impl)
  assert.equal(noRoot.ok, true)
  assert.deepEqual(noRoot.lines, [])
  const noRootUrl = new URL(noRootFetch.calls[0].url, 'http://localhost')
  assert.equal(noRootUrl.searchParams.has('root'), false)

  // lines 缺失/为空时用 tail 文本按行兜底
  const tailFetch = fakeFetch(
    jsonResponse({
      ok: true,
      providerId: 'lang#server',
      lines: [],
      tail: 'tail one\ntail two\n',
    }),
  )
  const tailLoaded = await providerSettings.loadLanguageServerLogs('lang#server', tailFetch.impl)
  assert.equal(tailLoaded.ok, true)
  assert.deepEqual(tailLoaded.lines, ['tail one', 'tail two'])
  assert.equal(tailLoaded.tail, 'tail one\ntail two\n')

  // lines 优先于 tail
  const linesWin = await providerSettings.loadLanguageServerLogs(
    'lang#server',
    fakeFetch(jsonResponse({ ok: true, providerId: 'lang#server', lines: ['actual'], tail: 'fallback' })).impl,
  )
  assert.equal(linesWin.ok, true)
  assert.deepEqual(linesWin.lines, ['actual'])

  // 失败：404 / 500 / 宿主 ok:false / 网络 / 坏 JSON / 非 2xx 但带可读 message
  const notFound = await providerSettings.loadLanguageServerLogs(
    { providerId: 'lang#server', root: '/work/shop' },
    fakeFetch(jsonResponse({}, 404)).impl,
  )
  assert.equal(notFound.ok, false)
  assert.deepEqual(notFound.lines, [])
  assert.equal(notFound.message, 'HTTP 404')
  assert.equal(notFound.providerId, 'lang#server')

  const refused = await providerSettings.loadLanguageServerLogs(
    'lang#server',
    fakeFetch(jsonResponse({ ok: false, message: 'logs unavailable' })).impl,
  )
  assert.equal(refused.ok, false)
  assert.equal(refused.message, 'logs unavailable')

  const httpMessage = await providerSettings.loadLanguageServerLogs(
    'lang#server',
    fakeFetch(jsonResponse({ ok: false, message: 'server not running' }, 409)).impl,
  )
  assert.equal(httpMessage.ok, false)
  assert.equal(httpMessage.message, 'server not running')

  const offline = await providerSettings.loadLanguageServerLogs(
    'lang#server',
    fakeFetch(new Error('offline')).impl,
  )
  assert.equal(offline.ok, false)
  assert.equal(offline.message, 'offline')

  const badJson = await providerSettings.loadLanguageServerLogs(
    'lang#server',
    fakeFetch({ ok: true, status: 200, async json() { throw new Error('bad json') } }).impl,
  )
  assert.equal(badJson.ok, false)
  assert.equal(badJson.message, 'bad json')
})

test('★ W8 SSR 分组：按语言显示名渲染组标题；多语言合并一次；每组调用一次 SchemaSettingsPanel', () => {
  const providers = [formatterOf(), plainToolOf(), betaLintOf(), providerOf()]
  const html = renderView({ providers, languages: LANGUAGE_NAMES })

  // IDE 配置只编辑全局设置：不渲染范围切换 / 顶部横条 / 运行状态。
  assert.equal(html.includes('data-layer-switch='), false)
  assert.equal(html.includes('data-provider-settings-topbar'), false)
  assert.equal(html.includes('data-provider-settings-server'), false)
  assert.match(html, /data-provider-settings-restart-hint=""/)
  assert.match(html, /下次启动或重启语言服务时生效/)

  // 组顺序：含 language-server 的合并组 → 仅 linter 的组 → 无语言的中性组
  const firstGroup = html.indexOf('data-provider-settings-group="language:alpha+beta"')
  const secondGroup = html.indexOf('data-provider-settings-group="language:beta"')
  const otherGroup = html.indexOf('data-provider-settings-group="other-tools"')
  assert.ok(firstGroup !== -1 && secondGroup !== -1 && otherGroup !== -1, '三种组都应渲染')
  assert.ok(firstGroup < secondGroup && secondGroup < otherGroup, '组顺序按语言服务优先、中性组最后')

  const chunks = html.split('data-provider-settings-group="').slice(1)
  assert.equal(chunks.length, 3)
  const [mergedChunk, betaChunk, otherChunk] = chunks
  // 合并组标题用后端显示名连接（不是硬编码语言名），provider 只出现一次
  assert.ok(mergedChunk.startsWith('language:alpha+beta"'))
  assert.match(mergedChunk, /data-language-group-title="Alpha Lang \/ Beta Lang"/)
  assert.match(mergedChunk, />Alpha Lang \/ Beta Lang</)
  assert.equal((mergedChunk.match(/data-provider-settings-provider="lang#server"/g) ?? []).length, 1)
  assert.equal((mergedChunk.match(/data-provider-settings-provider="lang#formatter"/g) ?? []).length, 1)
  assert.equal(mergedChunk.includes('data-provider-settings-provider="lang#lint"'), false)
  assert.equal((mergedChunk.match(/data-schema-settings-panel=""/g) ?? []).length, 1)
  assert.match(mergedChunk, /data-provider-id="lang#server" data-layer="global"/)
  assert.equal(mergedChunk.includes('data-provider-id="lang#formatter" data-layer'), false)
  // 合并组里 language-server 卡片在前
  assert.ok(
    mergedChunk.indexOf('data-provider-settings-provider="lang#server"') <
      mergedChunk.indexOf('data-provider-settings-provider="lang#formatter"'),
  )

  assert.ok(betaChunk.startsWith('language:beta"'))
  assert.match(betaChunk, /data-language-group-title="Beta Lang"/)
  assert.equal((betaChunk.match(/data-schema-settings-panel=""/g) ?? []).length, 1)
  assert.match(betaChunk, /data-provider-id="lang#lint" data-layer="global"/)

  assert.ok(otherChunk.startsWith('other-tools"'))
  assert.match(otherChunk, /data-language-group-title="其它工具"/)
  assert.match(otherChunk, /data-provider-settings-provider="tool#plain"/)
  assert.equal(otherChunk.includes('data-schema-settings-panel'), false)

  // 没有 languages 名称表时组标题退回 language id
  const noNames = renderView({ providers: [providerOf(), betaLintOf()] })
  assert.match(noNames, /data-language-group-title="alpha \/ beta"/)
  assert.match(noNames, /data-language-group-title="beta"/)

  // 保存态只在顶部显示一次（不随分组数量重复）
  const saving = renderView({ providers, languages: LANGUAGE_NAMES, saving: true })
  assert.equal((saving.match(/data-saving=""/g) ?? []).length, 1)
  assert.match(saving, /data-provider-settings-saving=""/)
  assert.match(saving, /aria-busy="true"/)
})

test('★ W8 SSR 容器：initialProviders / initialLanguages / initialArtifacts 直接渲染；没有运行态依赖', () => {
  const providers = [providerOf(), plainToolOf()]
  const ready = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: providers,
      initialLanguages: LANGUAGE_NAMES,
      initialArtifacts: [],
      languageIds: ['alpha', 'beta'],
      groupMode: 'single',
      groupTitle: 'Alpha Lang / Beta Lang',
    }),
  )
  assert.equal(ready.includes('data-provider-settings-loading'), false)
  assert.match(ready, /data-provider-settings-provider="lang#server"/)
  assert.equal(ready.includes('data-provider-settings-provider="tool#plain"'), false)
  assert.ok(ready.includes('data-provider-settings-group="language-section"'))
  assert.equal(ready.includes('data-provider-settings-group="other-tools"'), false)
  assert.match(ready, /data-language-group-title="Alpha Lang \/ Beta Lang"/)
  // 配置页不注入、也不渲染语言服务运行状态：状态 / 地址 / 启停 / 日志全在底部状态条。
  assert.equal(ready.includes('data-provider-settings-server'), false)
  assert.equal(ready.includes('data-server-action='), false)
  assert.equal(ready.includes('data-provider-settings-topbar'), false)
  assert.equal(ready.includes('data-layer-switch='), false)
  assert.match(ready, /data-schema-settings-panel=""/)
  assert.match(ready, /data-provider-enabled-toggle=""/)
  assert.match(ready, /data-provider-install-policy="auto"/)
})

test('★ W8 locale：providerSettings 键在 8 套字典里齐全、非空且键集一致', () => {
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
  const referenceKeys = Object.keys(locale.zh)
    .filter((key) => key.startsWith('providerSettings.'))
    .sort()
  assert.ok(referenceKeys.length >= 53, `providerSettings 键太少：${String(referenceKeys.length)}`)
  for (const key of [
    'providerSettings.title',
    'providerSettings.statusTitle',
    'providerSettings.restart',
    'providerSettings.stop',
    'providerSettings.viewLogs',
    'providerSettings.logTail',
    'providerSettings.restartHint',
    'providerSettings.otherTools',
    'providerSettings.otherEmpty',
    'providerSettings.settingsFold',
    'providerSettings.providerState.registered',
    'providerSettings.installMode.label',
    'providerSettings.installMode.auto',
    'providerSettings.installMode.manual',
    'providerSettings.installMode.autoHint',
    'providerSettings.installMode.manualHint',
    'providerSettings.installMode.manualMissingHint',
    'providerSettings.artifactInstall',
    'providerSettings.artifactCancel',
    'providerSettings.artifactRetry',
    'providerSettings.artifactInstalled',
    'providerSettings.artifactFailed',
    'providerSettings.artifactProgress',
    'providerSettings.artifactState.missing',
    'providerSettings.artifactDiscover',
    'providerSettings.artifactActionFailed',
  ]) {
    assert.ok(referenceKeys.includes(key), `zh 缺少 ${key}`)
  }
  for (const [name, dict] of Object.entries(dicts)) {
    const keys = Object.keys(dict)
      .filter((key) => key.startsWith('providerSettings.'))
      .sort()
    assert.deepEqual(keys, referenceKeys, `${name} 的 providerSettings 键集与 zh 不一致`)
    for (const key of keys) {
      assert.equal(typeof dict[key], 'string', `${name}.${key} 不是字符串`)
      assert.ok(dict[key].trim().length > 0, `${name}.${key} 是空串`)
    }
  }
})

// ─────────────────────── 6. W8：受管产物安装 / 取消 ───────────────────────

function artifactFixture(overrides = {}) {
  return {
    providerId: 'lang#server',
    artifactId: 'a#bundle',
    role: 'server',
    label: 'Server Bundle',
    autoKind: 'managed',
    state: 'missing',
    installed: false,
    installable: true,
    ...overrides,
  }
}

function artifactJobFixture(overrides = {}) {
  return {
    id: 'job-1',
    providerId: 'lang#server',
    artifactId: 'a#bundle',
    root: '/work/shop',
    state: 'running',
    startedAt: 1000,
    updatedAt: 1500,
    ...overrides,
  }
}

function artifactChunksOf(html) {
  const chunks = html.split('<div class="dsh-wb-provider-settings-artifact"').slice(1)
  const byKey = new Map()
  for (const chunk of chunks) {
    const match = /data-provider-settings-artifact-key="([^"]+)"/u.exec(chunk)
    if (match !== null) byKey.set(match[1], chunk)
  }
  return { count: chunks.length, byKey }
}

test('★ W8 产物归一：ArtifactView / job / fact 字段与坏数据降级', () => {
  const full = {
    providerId: 'lang#server',
    artifactId: 'a#bundle',
    role: 'runtime',
    label: 'Runtime Bundle',
    requiredForStartup: true,
    autoKind: 'managed',
    autoReason: 'managed download',
    state: 'installing',
    installed: false,
    installable: true,
    fact: { present: false, version: '0.1.0', path: '/tmp/bundle', reason: 'not found' },
    job: {
      id: 'job-1',
      providerId: 'lang#server',
      artifactId: 'a#bundle',
      root: '/work/shop',
      state: 'running',
      percent: 42,
      phase: 'download',
      message: 'fetching',
      error: 'none',
      startedAt: 1000,
      updatedAt: 1500,
      finishedAt: 1600,
    },
  }
  const normalized = providerSettings.normalizeArtifactView(full)
  assert.deepEqual(normalized, full)
  assert.deepEqual(providerSettings.normalizeArtifactFact(full.fact), full.fact)
  assert.deepEqual(providerSettings.normalizeArtifactJob(full.job), full.job)

  // 坏数据 / 缺 identity 的条目丢弃；缺省字段给安全默认值
  const list = providerSettings.normalizeArtifactViewList([
    full,
    null,
    'x',
    { providerId: 'only' },
    { providerId: 'lang#server', artifactId: 'a#minimal' },
    {
      providerId: 'lang#server',
      artifactId: 'a#bad-job',
      state: 'bogus',
      job: { state: 'running' },
    },
  ])
  assert.equal(list.length, 3)
  assert.equal(list[0].artifactId, 'a#bundle')
  assert.deepEqual(list[1], {
    providerId: 'lang#server',
    artifactId: 'a#minimal',
    role: 'server',
    label: 'a#minimal',
    autoKind: 'managed',
    state: 'unknown',
    installed: false,
    installable: false,
  })
  assert.deepEqual(list[2], {
    providerId: 'lang#server',
    artifactId: 'a#bad-job',
    role: 'server',
    label: 'a#bad-job',
    autoKind: 'managed',
    state: 'unknown',
    installed: false,
    installable: false,
  })
  assert.deepEqual(providerSettings.normalizeArtifactViewList('nope'), [])
  assert.equal(providerSettings.normalizeArtifactJob({}), undefined)
  assert.equal(providerSettings.normalizeArtifactJob({ id: 'j' }).providerId, '')
  assert.equal(providerSettings.normalizeArtifactJob({ id: 'j', state: 'bogus' }).state, 'failed')
  assert.equal(providerSettings.artifactKeyOf({ providerId: 'p', artifactId: 'a' }), 'p::a')
})

test('★ W8 产物读取：GET artifacts 同源 / no-store；失败 404/500/网络/坏 JSON 降级不抛', async () => {
  const full = {
    providerId: 'lang#server',
    artifactId: 'a#bundle',
    role: 'server',
    label: 'Server Bundle',
    autoKind: 'managed',
    state: 'missing',
    installed: false,
    installable: true,
    fact: { present: false, reason: 'not found' },
  }
  const { impl, calls } = fakeFetch(
    jsonResponse({ ok: true, artifacts: [full, { providerId: 'only' }, null] }),
  )
  const loaded = await providerSettings.loadArtifacts(impl)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.artifacts.length, 1)
  assert.equal(loaded.artifacts[0].artifactId, 'a#bundle')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/devtools-languages/artifacts')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.equal(calls[0].init.method, undefined)

  const notFound = await providerSettings.loadArtifacts(fakeFetch(jsonResponse({}, 404)).impl)
  assert.deepEqual(notFound, { ok: false, artifacts: [], message: 'HTTP 404' })
  const serverError = await providerSettings.loadArtifacts(fakeFetch(jsonResponse({}, 500)).impl)
  assert.deepEqual(serverError, { ok: false, artifacts: [], message: 'HTTP 500' })
  const refused = await providerSettings.loadArtifacts(
    fakeFetch(jsonResponse({ ok: false, message: 'artifact endpoint unavailable' })).impl,
  )
  assert.deepEqual(refused, {
    ok: false,
    artifacts: [],
    message: 'artifact endpoint unavailable',
  })
  const httpMessage = await providerSettings.loadArtifacts(
    fakeFetch(jsonResponse({ ok: false, message: 'no artifact service' }, 503)).impl,
  )
  assert.equal(httpMessage.ok, false)
  assert.equal(httpMessage.message, 'no artifact service')
  const offline = await providerSettings.loadArtifacts(fakeFetch(new Error('offline')).impl)
  assert.deepEqual(offline, { ok: false, artifacts: [], message: 'offline' })
  const badJson = await providerSettings.loadArtifacts(
    fakeFetch({ ok: true, status: 200, async json() { throw new Error('bad json') } }).impl,
  )
  assert.deepEqual(badJson, { ok: false, artifacts: [], message: 'bad json' })
})

test('★ W8 产物操作：POST install / cancel JSON 形状（无 root）与失败降级', async () => {
  const job = artifactJobFixture({ id: 'job-9', percent: 10, message: 'starting' })
  const installFetch = fakeFetch(jsonResponse({ ok: true, job }))
  const installed = await providerSettings.installArtifact(
    { providerId: 'lang#server', artifactId: 'a#bundle' },
    installFetch.impl,
  )
  assert.equal(installed.ok, true)
  assert.deepEqual(installed.job, job)
  assert.equal(installFetch.calls.length, 1)
  assert.equal(installFetch.calls[0].url, '/devtools-languages/artifacts/install')
  assert.equal(installFetch.calls[0].init.method, 'POST')
  assert.equal(installFetch.calls[0].init.credentials, 'same-origin')
  assert.equal(installFetch.calls[0].init.cache, 'no-store')
  assert.equal(installFetch.calls[0].init.headers['content-type'], 'application/json')
  const installBody = JSON.parse(installFetch.calls[0].init.body)
  assert.deepEqual(installBody, { providerId: 'lang#server', artifactId: 'a#bundle' })
  assert.equal(Object.hasOwn(installBody, 'root'), false, 'UI 不传 root')

  const installRefused = await providerSettings.installArtifact(
    { providerId: 'lang#server', artifactId: 'a#bundle' },
    fakeFetch(jsonResponse({ ok: false, message: 'artifact is not installable' }, 409)).impl,
  )
  assert.deepEqual(installRefused, { ok: false, message: 'artifact is not installable' })
  const install500 = await providerSettings.installArtifact(
    { providerId: 'lang#server', artifactId: 'a#bundle' },
    fakeFetch(jsonResponse({}, 500)).impl,
  )
  assert.deepEqual(install500, { ok: false, message: 'HTTP 500' })
  const installOffline = await providerSettings.installArtifact(
    { providerId: 'lang#server', artifactId: 'a#bundle' },
    fakeFetch(new Error('offline')).impl,
  )
  assert.deepEqual(installOffline, { ok: false, message: 'offline' })
  const installBadJson = await providerSettings.installArtifact(
    { providerId: 'lang#server', artifactId: 'a#bundle' },
    fakeFetch({ ok: true, status: 200, async json() { throw new Error('bad json') } }).impl,
  )
  assert.deepEqual(installBadJson, { ok: false, message: 'bad json' })
  const installNoJob = await providerSettings.installArtifact(
    { providerId: 'lang#server', artifactId: 'a#bundle' },
    fakeFetch(jsonResponse({ ok: true })).impl,
  )
  assert.equal(installNoJob.ok, false)
  assert.ok(installNoJob.message.length > 0)

  const canceledJob = artifactJobFixture({ id: 'job-9', state: 'cancelled', finishedAt: 2000 })
  const cancelFetch = fakeFetch(jsonResponse({ ok: true, job: canceledJob }))
  const canceled = await providerSettings.cancelArtifact({ jobId: 'job-9' }, cancelFetch.impl)
  assert.equal(canceled.ok, true)
  assert.deepEqual(canceled.job, canceledJob)
  assert.equal(cancelFetch.calls[0].url, '/devtools-languages/artifacts/cancel')
  assert.equal(cancelFetch.calls[0].init.method, 'POST')
  assert.equal(cancelFetch.calls[0].init.credentials, 'same-origin')
  assert.equal(cancelFetch.calls[0].init.cache, 'no-store')
  assert.equal(cancelFetch.calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(cancelFetch.calls[0].init.body), { jobId: 'job-9' })

  // 取消也支持直接传 jobId 字符串
  const cancelStringFetch = fakeFetch(jsonResponse({ ok: true, job: canceledJob }))
  const canceledByString = await providerSettings.cancelArtifact('job-9', cancelStringFetch.impl)
  assert.equal(canceledByString.ok, true)
  assert.deepEqual(JSON.parse(cancelStringFetch.calls[0].init.body), { jobId: 'job-9' })

  const cancelRefused = await providerSettings.cancelArtifact(
    { jobId: 'missing' },
    fakeFetch(jsonResponse({ ok: false, message: 'artifact job not found' }, 404)).impl,
  )
  assert.deepEqual(cancelRefused, { ok: false, message: 'artifact job not found' })
  const cancelOffline = await providerSettings.cancelArtifact(
    { jobId: 'job-9' },
    fakeFetch(new Error('offline')).impl,
  )
  assert.deepEqual(cancelOffline, { ok: false, message: 'offline' })
  const cancelNoJob = await providerSettings.cancelArtifact(
    { jobId: 'job-9' },
    fakeFetch(jsonResponse({ ok: true })).impl,
  )
  assert.equal(cancelNoJob.ok, false)
  assert.ok(cancelNoJob.message.length > 0)
})

test('★ W8 SSR 产物：缺失安装 / 运行进度与取消 / 失败重试 / 已安装版本 / discover 只读 / 隐藏已完成 discover', () => {
  const missing = artifactFixture({
    artifactId: 'a#missing',
    label: 'Missing Bundle',
    state: 'missing',
    installed: false,
    installable: true,
    autoReason: 'managed download',
    fact: { present: false, reason: 'not found' },
  })
  const running = artifactFixture({
    artifactId: 'a#running',
    label: 'Running Bundle',
    state: 'installing',
    installed: false,
    installable: true,
    job: artifactJobFixture({
      id: 'job-run',
      artifactId: 'a#running',
      state: 'running',
      percent: 42,
      phase: 'extract',
      message: 'unpacking',
    }),
  })
  const failed = artifactFixture({
    artifactId: 'a#failed',
    label: 'Failed Bundle',
    state: 'failed',
    installed: false,
    installable: true,
    fact: { present: false, reason: 'not found' },
    job: artifactJobFixture({
      id: 'job-fail',
      artifactId: 'a#failed',
      state: 'failed',
      error: 'download failed',
      finishedAt: 2000,
    }),
  })
  const failedReason = artifactFixture({
    artifactId: 'a#failed-reason',
    label: 'Failed Reason Bundle',
    state: 'failed',
    installed: false,
    installable: true,
    fact: { present: false, reason: 'checksum mismatch' },
    job: artifactJobFixture({
      id: 'job-fail-reason',
      artifactId: 'a#failed-reason',
      state: 'failed',
      finishedAt: 2000,
    }),
  })
  const installed = artifactFixture({
    artifactId: 'a#installed',
    label: 'Installed Bundle',
    role: 'runtime',
    state: 'installed',
    installed: true,
    installable: true,
    fact: { present: true, version: '2.4.0', path: '/opt/bundle/bin' },
  })
  const discover = artifactFixture({
    artifactId: 'a#discover',
    label: 'Discovered Bundle',
    autoKind: 'discover',
    autoReason: 'found on PATH',
    state: 'missing',
    installed: false,
    installable: false,
    fact: { present: false, reason: 'not found' },
  })
  const hiddenDiscover = artifactFixture({
    artifactId: 'a#hidden-discover',
    label: 'Hidden Discovered Bundle',
    autoKind: 'discover',
    state: 'installed',
    installed: true,
    installable: false,
    fact: { present: true, version: '1.0.0' },
  })

  const html = renderView({
    providers: [providerOf()],
    artifacts: [missing, running, failed, failedReason, installed, discover, hiddenDiscover],
    onArtifactInstall() {},
    onArtifactCancel() {},
  })

  assert.match(html, /data-provider-settings-artifacts="lang#server"/)
  assert.equal((html.match(/data-provider-settings-artifact=""/g) ?? []).length, 6)
  const { count, byKey } = artifactChunksOf(html)
  assert.equal(count, 6)
  assert.equal(html.includes('Hidden Discovered Bundle'), false, '已完成且无 job 的 discover 产物按规则隐藏')

  const missingChunk = byKey.get('lang#server::a#missing')
  assert.ok(missingChunk !== undefined)
  assert.match(missingChunk, /data-artifact-label="">Missing Bundle</)
  assert.match(missingChunk, /data-artifact-state="missing"/)
  assert.match(missingChunk, /data-artifact-state-label="missing">缺失</)
  assert.match(missingChunk, /data-artifact-reason="">not found</)
  assert.match(missingChunk, /data-artifact-auto-reason="">managed download</)
  assert.match(missingChunk, /data-provider-settings-artifact-action="install"/)
  assert.ok(missingChunk.includes('>安装</button>'))
  assert.equal(missingChunk.includes('artifact-action="retry"'), false)
  assert.equal(missingChunk.includes('artifact-action="cancel"'), false)

  const runningChunk = byKey.get('lang#server::a#running')
  assert.ok(runningChunk !== undefined)
  assert.match(runningChunk, /data-artifact-state="installing"/)
  assert.match(runningChunk, /data-artifact-state-label="installing">安装中</)
  assert.match(runningChunk, /data-provider-settings-artifact-progress=""/)
  assert.match(runningChunk, /进度：42%/)
  assert.match(runningChunk, /data-artifact-percent="42"/)
  assert.match(runningChunk, /<progress[^>]*max="100"[^>]*value="42"/)
  assert.match(runningChunk, /data-artifact-phase="">extract</)
  assert.match(runningChunk, /data-artifact-job-message="">unpacking</)
  assert.match(runningChunk, /data-provider-settings-artifact-action="cancel"/)
  assert.match(runningChunk, /data-artifact-job-id="job-run"/)
  assert.ok(runningChunk.includes('>取消</button>'))
  assert.equal(runningChunk.includes('artifact-action="install"'), false)
  assert.equal(runningChunk.includes('artifact-action="retry"'), false)

  const failedChunk = byKey.get('lang#server::a#failed')
  assert.ok(failedChunk !== undefined)
  assert.match(failedChunk, /data-artifact-state="failed"/)
  assert.match(failedChunk, /data-artifact-state-label="failed">失败</)
  assert.match(failedChunk, /data-provider-settings-artifact-failure=""/)
  assert.ok(failedChunk.includes('download failed'))
  assert.match(failedChunk, /data-provider-settings-artifact-action="retry"/)
  assert.ok(failedChunk.includes('>重试</button>'))
  assert.equal(failedChunk.includes('artifact-action="install"'), false)
  assert.equal(failedChunk.includes('artifact-action="cancel"'), false)

  const failedReasonChunk = byKey.get('lang#server::a#failed-reason')
  assert.ok(failedReasonChunk !== undefined)
  assert.ok(failedReasonChunk.includes('checksum mismatch'))
  assert.match(failedReasonChunk, /data-provider-settings-artifact-action="retry"/)

  const installedChunk = byKey.get('lang#server::a#installed')
  assert.ok(installedChunk !== undefined)
  assert.match(installedChunk, /data-artifact-state="installed"/)
  assert.match(installedChunk, /data-artifact-state-label="installed">已安装</)
  assert.match(installedChunk, /data-artifact-installed="true"/)
  assert.match(installedChunk, /data-artifact-version="">2.4.0</)
  assert.match(installedChunk, /data-artifact-path="">\/opt\/bundle\/bin</)
  assert.equal(installedChunk.includes('data-provider-settings-artifact-action='), false)

  const discoverChunk = byKey.get('lang#server::a#discover')
  assert.ok(discoverChunk !== undefined)
  assert.match(discoverChunk, /data-artifact-auto-kind="discover"/)
  assert.match(discoverChunk, /data-artifact-state="missing"/)
  assert.match(discoverChunk, /data-artifact-auto-reason="">found on PATH</)
  assert.match(discoverChunk, /data-artifact-reason="">not found</)
  assert.match(discoverChunk, /data-artifact-installable="false"/)
  assert.equal(discoverChunk.includes('data-provider-settings-artifact-action='), false)
  assert.equal(discoverChunk.includes('安装</button>'), false)

  // 分组与设置表单照常渲染
  assert.ok(html.includes('data-provider-settings-group="language:alpha+beta"'))
  assert.match(html, /data-schema-settings-panel=""/)
  assert.match(html, /data-provider-enabled-toggle=""/)
})

test('★ W8 SSR 产物：错误与忙碌状态按 artifact 隔离，按钮禁用', () => {
  const missing = artifactFixture({ artifactId: 'a#missing', label: 'Missing Bundle' })
  const running = artifactFixture({
    artifactId: 'a#running',
    label: 'Running Bundle',
    state: 'installing',
    job: artifactJobFixture({ id: 'job-run', artifactId: 'a#running', state: 'running' }),
  })
  const missingKey = 'lang#server::a#missing'
  const html = renderView({
    providers: [providerOf()],
    artifacts: [missing, running],
    artifactBusy: { [missingKey]: 'install', 'lang#server::a#running': 'cancel' },
    artifactErrors: { [missingKey]: 'network down' },
    onArtifactInstall() {},
    onArtifactCancel() {},
  })
  const { byKey } = artifactChunksOf(html)
  const missingChunk = byKey.get(missingKey)
  const runningChunk = byKey.get('lang#server::a#running')
  assert.ok(missingChunk !== undefined && runningChunk !== undefined)
  assert.match(missingChunk, /data-provider-settings-artifact-action-error="lang#server::a#missing"/)
  assert.ok(missingChunk.includes('产物操作失败：network down'))
  assert.match(missingChunk, /data-provider-settings-artifact-action="install"[^>]*disabled=""/)
  assert.match(missingChunk, /data-provider-settings-artifact-busy=""/)
  assert.ok(missingChunk.includes('处理中…'))
  // 另一个产物的取消按钮也因忙碌禁用；错误不串到它身上
  assert.match(runningChunk, /data-provider-settings-artifact-action="cancel"[^>]*disabled=""/)
  assert.equal(runningChunk.includes('artifact-action-error'), false)
})

test('★ W8 SSR 产物降级：artifacts 缺失/为空时隐藏安装区，不阻断设置与分组', () => {
  const html = renderView({ providers: [providerOf()], artifacts: [] })
  assert.equal(html.includes('data-provider-settings-artifacts'), false)
  assert.equal(html.includes('data-provider-settings-artifact='), false)
  assert.equal(html.includes('data-provider-settings-artifact-action='), false)
  assert.ok(html.includes('data-provider-settings-group="language:alpha+beta"'))
  assert.match(html, /data-schema-settings-panel=""/)
  assert.match(html, /data-provider-enabled-toggle=""/)

  // 缺少 artifacts prop 同样不渲染
  const omitted = renderView({ providers: [providerOf()] })
  assert.equal(omitted.includes('data-provider-settings-artifacts'), false)
})

test('★ W8 SSR 容器：initialArtifacts 直接渲染产物行；注入 artifact 依赖在 SSR 不触发', () => {
  const missing = artifactFixture({ artifactId: 'a#missing', label: 'Missing Bundle' })
  let called = 0
  const ready = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: [providerOf()],
      initialLanguages: LANGUAGE_NAMES,
      initialArtifacts: [missing],
      languageIds: ['alpha', 'beta'],
      groupMode: 'single',
      groupTitle: 'Alpha Lang / Beta Lang',
      loader: async () => {
        called += 1
        return { ok: true, providers: [] }
      },
      saver: async () => {
        called += 1
        return { ok: false, issues: [], message: '' }
      },
      artifactLoader: async () => {
        called += 1
        return { ok: true, artifacts: [] }
      },
      artifactInstaller: async () => {
        called += 1
        return { ok: true, job: artifactJobFixture() }
      },
      artifactCanceller: async () => {
        called += 1
        return { ok: true, job: artifactJobFixture({ state: 'cancelled' }) }
      },
    }),
  )
  assert.equal(called, 0, 'SSR 不应触发 effect / 注入依赖')
  assert.match(ready, /data-provider-settings-artifacts="lang#server"/)
  assert.ok(ready.includes('Missing Bundle'))
  assert.match(ready, /data-provider-settings-artifact-action="install"/)
  assert.ok(ready.includes('data-provider-settings-group="language-section"'))

  const hidden = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: [providerOf()],
      initialLanguages: LANGUAGE_NAMES,
      initialArtifacts: [],
      languageIds: ['alpha', 'beta'],
      groupMode: 'single',
      groupTitle: 'Alpha Lang / Beta Lang',
    }),
  )
  assert.equal(hidden.includes('data-provider-settings-artifacts'), false)
  assert.match(hidden, /data-schema-settings-panel=""/)
})

test('★ 中文展示 + 全局配置：Schema i18n/手动路径直接展示；没有范围切换与运行状态区块', () => {
  const localizedSchema = {
    type: 'object',
    title: 'Java language server (jdtls)',
    description: 'English description',
    properties: {
      enabled: { type: 'boolean', title: 'Enable', default: true },
      installPolicy: { type: 'string', title: 'Installation mode', enum: ['auto', 'manual'] },
      binary: {
        type: 'object',
        title: 'Binary',
        properties: {
          path: { type: 'string', title: 'Path', default: '' },
          arguments: { type: 'array', title: 'Arguments', items: { type: 'string' }, default: [] },
        },
      },
      jdkPath: { type: 'string', title: 'JDK path', default: '' },
    },
    i18n: {
      zh: {
        title: 'Java 语言服务',
        description: '中文说明',
        properties: {
          enabled: { title: '启用 Java 语言服务', description: '启用说明' },
          installPolicy: { title: '安装方式', enumLabels: { auto: '自动', manual: '手动' } },
          binary: {
            title: '语言服务',
            properties: {
              path: { title: 'jdtls 路径或安装目录', description: '路径说明' },
              arguments: { title: '额外启动参数', description: '参数说明' },
            },
          },
          jdkPath: { title: 'jdtls 使用的 JDK', description: 'JDK 说明' },
        },
      },
    },
  }
  const defaults = { enabled: true, binary: { path: '', arguments: [] }, jdkPath: '' }
  const localizedOf = (globalLayer) =>
    providerSettings.normalizeProviderSettingsItem({
      providerId: 'java#jdtls',
      role: 'language-server',
      name: 'jdtls',
      scope: 'language',
      languages: ['java'],
      status: { state: 'registered', healthy: true },
      settingsSchema: localizedSchema,
      settings: {
        value: { ...defaults, ...globalLayer },
        issues: [],
        layers: { defaults, global: globalLayer, project: {} },
      },
    })
  const autoProvider = localizedOf({ installPolicy: 'auto' })
  const manualProvider = localizedOf({
    installPolicy: 'manual',
    binary: { path: '/opt/custom/jdtls' },
  })

  const autoHtml = renderView({
    providers: [autoProvider],
    locale: 'zh',
    groupMode: 'single',
    onInstallPolicyChange() {},
  })
  assert.match(autoHtml, />Java 语言服务</)
  assert.match(autoHtml, /中文说明/)
  assert.equal(autoHtml.includes('Java language server (jdtls)'), false)
  assert.equal(autoHtml.includes('English description'), false)
  assert.match(autoHtml, /data-field-input="binary\.arguments"/)
  assert.match(autoHtml, /额外启动参数/)
  assert.equal(autoHtml.includes('Arguments'), false)
  for (const hidden of ['enabled', 'installPolicy', 'binary.path', 'jdkPath']) {
    assert.equal(autoHtml.includes(`data-field-input="${hidden}"`), false, `${hidden} 不在高级表单重复`)
  }
  assert.match(autoHtml, /data-provider-settings-advanced="java#jdtls"/)
  // 全局配置页没有范围切换、工作区地址或运行状态/启停按钮。
  assert.equal(autoHtml.includes('data-provider-settings-topbar'), false)
  assert.equal(autoHtml.includes('data-layer-switch='), false)
  assert.equal(autoHtml.includes('data-provider-settings-server'), false)
  assert.equal(autoHtml.includes('data-server-action='), false)
  assert.equal(autoHtml.includes('修改范围'), false)
  assert.equal(autoHtml.includes('当前项目'), false)
  assert.match(autoHtml, /data-install-policy-option="auto"[^>]*aria-pressed="true"[^>]*disabled=""/)

  const manualHtml = renderView({
    providers: [manualProvider],
    locale: 'zh',
    groupMode: 'single',
    onInstallPolicyChange() {},
  })
  assert.match(manualHtml, /data-provider-install-policy="manual"/)
  assert.match(manualHtml, /data-provider-install-policy-explicit="true"/)
  assert.equal(manualHtml.includes('data-install-policy-reset'), false, '全局页不显示项目覆盖清除')
  assert.match(manualHtml, /data-provider-manual-paths=""/)
  assert.match(manualHtml, /data-manual-path-input="binary\.path"[^>]*value="\/opt\/custom\/jdtls"/)
  assert.match(manualHtml, /data-manual-path-clear="binary\.path"/)
  assert.match(manualHtml, /data-manual-path-input="jdkPath"[^>]*value=""/)
  assert.equal(manualHtml.includes('data-manual-path-save='), false, '未改动不出现保存按钮')
  assert.match(manualHtml, /仍有 1 个路径未填写/)
  assert.equal(manualHtml.includes('data-field-input="binary.path"'), false)
})

test('★ 帮助函数：手动路径按层解析继承/覆盖；高级表单只保留服务卡片未呈现的字段', () => {
  const provider = providerOf({
    settingsSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', default: true },
        installPolicy: { type: 'string', enum: ['auto', 'manual'] },
        binary: {
          type: 'object',
          properties: {
            path: { type: 'string', title: 'Server path', default: '' },
            arguments: { type: 'array', items: { type: 'string' }, default: [] },
          },
        },
        jdkPath: { type: 'string', title: 'JDK path', default: '' },
      },
    },
    settings: {
      value: {
        enabled: true,
        installPolicy: 'manual',
        binary: { path: '/project/server', arguments: [] },
        jdkPath: '/global/jdk',
      },
      issues: [],
      layers: {
        defaults: { enabled: true, binary: { path: '', arguments: [] }, jdkPath: '' },
        global: { jdkPath: '/global/jdk' },
        project: { installPolicy: 'manual', binary: { path: '/project/server' } },
      },
    },
  })
  const fields = providerSettings.providerManualPathFieldsOf(provider, 'project')
  assert.deepEqual(
    fields.map((field) => ({
      path: field.path,
      effectiveValue: field.effectiveValue,
      layerValue: field.layerValue,
      source: field.source,
    })),
    [
      { path: 'binary.path', effectiveValue: '/project/server', layerValue: '/project/server', source: 'project' },
      { path: 'jdkPath', effectiveValue: '/global/jdk', layerValue: undefined, source: 'global' },
    ],
  )
  const globalFields = providerSettings.providerManualPathFieldsOf(provider, 'global')
  assert.equal(globalFields.find((field) => field.path === 'binary.path').layerValue, undefined)
  assert.equal(globalFields.find((field) => field.path === 'binary.path').source, 'default')

  const advanced = providerSettings.providerAdvancedFormInputOf(provider, 'zh')
  assert.ok(advanced !== undefined)
  assert.deepEqual(Object.keys(advanced.schema.properties), ['binary'])
  assert.deepEqual(Object.keys(advanced.schema.properties.binary.properties), ['arguments'])
  assert.equal(advanced.schema.properties.binary.additionalProperties, true)
  assert.equal(providerSettings.providerAdvancedFieldCountOf(advanced.schema), 1)
  assert.equal(providerSettings.providerDisplayNameOf(provider, 'zh'), 'Alpha Server')
  assert.equal(providerSettings.providerEnabledForLayer(provider, 'project'), true)
  assert.equal(providerSettings.providerEnabledLayerValueOf(provider, 'project'), undefined)
})
