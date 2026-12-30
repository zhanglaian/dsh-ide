// W10：全局「缺失语言服务时自动安装」偏好 + installing 状态 / 进度。
//
// 覆盖：HTTP helper 形状与降级、纯偏好状态机（保存中 / 失败重试 / 不可用隐藏）、
// 全局节 SSR 开关与语言节不重复、locale 8 套。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const providerSettings = await import('../../.scratch/client/client/provider-settings.js')
const autoInstall = await import('../../.scratch/client/client/auto-install.js')
const statusModel = await import('../../.scratch/client/client/language-service-status/model.js')
const locale = await import('../../.scratch/client/client/locale/index.js')

locale.installLocale({
  bind: () => (key, params) => {
    const template = locale.zh[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? ''))
  },
})

// ───────────────────────────── 工具 / 夹具 ─────────────────────────────

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body
    },
  }
}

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

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function providerOf(overrides = {}) {
  return providerSettings.normalizeProviderSettingsItem({
    providerId: 'kit#lint',
    role: 'linter',
    name: 'Kit Linter',
    scope: 'language',
    languages: ['fake'],
    status: { state: 'registered', healthy: true },
    settings: { value: {}, issues: [], layers: { defaults: {}, global: {}, project: {} } },
    ...overrides,
  })
}

function renderSettingsView(overrides = {}) {
  return renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsView, {
      providers: [],
      onChange() {},
      ...overrides,
    }),
  )
}

// ─────────────────────── 1. HTTP helper：auto-install ───────────────────────

test('★ auto-install HTTP：GET / POST 形状、成功解析、404/405/501 视为不可用、其它失败可读', async () => {
  assert.equal(
    providerSettings.LANGUAGE_AUTO_INSTALL_ROUTE,
    '/devtools-languages/auto-install',
  )

  const get = fakeFetch(jsonResponse({ ok: true, enabled: true }))
  assert.deepEqual(await providerSettings.loadAutoInstallPreference(get.impl), {
    ok: true,
    enabled: true,
  })
  assert.equal(get.calls.length, 1)
  assert.equal(get.calls[0].url, '/devtools-languages/auto-install')
  assert.equal(get.calls[0].init.method, undefined)
  assert.equal(get.calls[0].init.credentials, 'same-origin')
  assert.equal(get.calls[0].init.cache, 'no-store')

  const off = await providerSettings.loadAutoInstallPreference(
    fakeFetch(jsonResponse({ ok: true, enabled: false })).impl,
  )
  assert.deepEqual(off, { ok: true, enabled: false })

  const post = fakeFetch(jsonResponse({ ok: true, enabled: false }))
  assert.deepEqual(await providerSettings.saveAutoInstallPreference(false, post.impl), {
    ok: true,
    enabled: false,
  })
  assert.equal(post.calls.length, 1)
  assert.equal(post.calls[0].url, '/devtools-languages/auto-install')
  assert.equal(post.calls[0].init.method, 'POST')
  assert.equal(post.calls[0].init.credentials, 'same-origin')
  assert.equal(post.calls[0].init.cache, 'no-store')
  assert.equal(post.calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(post.calls[0].init.body), { enabled: false })

  // 404 / 405 / 501（端点不存在 / 不允许）→ UI 安静隐藏开关。
  for (const status of [404, 405, 501]) {
    for (const loader of [
      (impl) => providerSettings.loadAutoInstallPreference(impl),
      (impl) => providerSettings.saveAutoInstallPreference(true, impl),
    ]) {
      const result = await loader(fakeFetch(jsonResponse({}, status)).impl)
      assert.deepEqual(result, {
        ok: false,
        message: `HTTP ${String(status)}`,
        unavailable: true,
      })
    }
  }

  // 其它失败：可读 message + unavailable=false（UI 展示错误 + 重试）。
  const serverError = await providerSettings.loadAutoInstallPreference(
    fakeFetch(jsonResponse({ ok: false, message: 'settings file is read-only' }, 500)).impl,
  )
  assert.deepEqual(serverError, {
    ok: false,
    message: 'settings file is read-only',
    unavailable: false,
  })
  const refused = await providerSettings.saveAutoInstallPreference(
    true,
    fakeFetch(jsonResponse({ ok: false, message: 'disabled by policy' })).impl,
  )
  assert.deepEqual(refused, {
    ok: false,
    message: 'disabled by policy',
    unavailable: false,
  })
  const invalid = await providerSettings.loadAutoInstallPreference(
    fakeFetch(jsonResponse({ ok: true })).impl,
  )
  assert.equal(invalid.ok, false)
  assert.equal(invalid.unavailable, false)
  assert.match(invalid.message, /invalid/)
  const offline = await providerSettings.loadAutoInstallPreference(
    fakeFetch(new Error('offline')).impl,
  )
  assert.deepEqual(offline, { ok: false, message: 'offline', unavailable: false })
  const badJson = await providerSettings.loadAutoInstallPreference(
    fakeFetch({
      ok: true,
      status: 200,
      async json() {
        throw new Error('bad json')
      },
    }).impl,
  )
  assert.equal(badJson.ok, false)
  assert.equal(badJson.unavailable, false)
})

// ─────────────────────── 2. 偏好状态机 ───────────────────────

test('★ 偏好状态机：初始 / 读取成功失败 / 不可用隐藏；保存中禁用、失败保留原值并可重试', async () => {
  assert.deepEqual(autoInstall.autoInstallInitialStateOf(undefined), {
    status: 'loading',
    enabled: true,
    saving: false,
    error: undefined,
    pendingEnabled: undefined,
  })
  assert.equal(autoInstall.autoInstallInitialStateOf({ enabled: false }).enabled, false)
  assert.equal(autoInstall.autoInstallInitialStateOf({ error: 'HTTP 500' }).status, 'error')
  assert.equal(autoInstall.autoInstallInitialStateOf({ unavailable: true }).status, 'hidden')

  const loaderDeferred = deferred()
  const saveDeferred = deferred()
  const saveCalls = []
  const controller = new autoInstall.AutoInstallPreferenceController({
    loader: () => loaderDeferred.promise,
    saver: (enabled) => {
      saveCalls.push(enabled)
      return saveDeferred.promise
    },
  })
  let notifications = 0
  const off = controller.subscribe(() => {
    notifications += 1
  })
  assert.equal(controller.getSnapshot().status, 'loading')
  const load1 = controller.load()
  const load2 = controller.load()
  assert.equal(load1, load2, '并发 load 复用同一在途 promise')
  assert.equal(controller.getSnapshot().status, 'loading')
  loaderDeferred.resolve({ ok: true, enabled: true })
  await load1
  assert.equal(controller.getSnapshot().status, 'ready')
  assert.equal(controller.getSnapshot().enabled, true)
  assert.ok(notifications >= 2)
  off()

  // 切换：保存中禁用；重复点击忽略；成功以宿主返回值为准。
  const pending = controller.toggle(false)
  assert.equal(controller.getSnapshot().saving, true)
  assert.equal(controller.getSnapshot().enabled, true, '保存中仍显示旧值')
  assert.equal(controller.getSnapshot().pendingEnabled, false)
  await controller.toggle(true)
  assert.deepEqual(saveCalls, [false], '保存中忽略第二次提交')
  saveDeferred.resolve({ ok: true, enabled: false })
  await pending
  assert.equal(controller.getSnapshot().saving, false)
  assert.equal(controller.getSnapshot().enabled, false)
  assert.equal(controller.getSnapshot().error, undefined)
  assert.equal(controller.getSnapshot().pendingEnabled, undefined)

  // 保存失败：可读错误 + 保留原值 + pending 目标；重试同一个目标值，成功后清错。
  const failSave = deferred()
  const retryCalls = []
  const retryController = new autoInstall.AutoInstallPreferenceController(
    {
      loader: async () => ({ ok: true, enabled: true }),
      saver: (enabled) => {
        retryCalls.push(enabled)
        return retryCalls.length === 1
          ? failSave.promise
          : Promise.resolve({ ok: true, enabled })
      },
    },
    { enabled: true },
  )
  const failingToggle = retryController.toggle(false)
  failSave.resolve({ ok: false, message: 'save failed', unavailable: false })
  await failingToggle
  assert.equal(retryController.getSnapshot().status, 'ready')
  assert.equal(retryController.getSnapshot().enabled, true, '失败保留旧值')
  assert.equal(retryController.getSnapshot().saving, false)
  assert.equal(retryController.getSnapshot().error, 'save failed')
  assert.equal(retryController.getSnapshot().pendingEnabled, false)
  // 失败后直接 toggle 仍允许（状态 ready）；用 retry 也提交同一目标。
  await retryController.retry()
  assert.deepEqual(retryCalls, [false, false], '重试提交同一个目标值')
  assert.equal(retryController.getSnapshot().enabled, false)
  assert.equal(retryController.getSnapshot().error, undefined)
  assert.equal(retryController.getSnapshot().pendingEnabled, undefined)

  // PUT/POST 返回不可用 → 安静隐藏。
  const hidden = new autoInstall.AutoInstallPreferenceController({
    loader: async () => ({ ok: true, enabled: true }),
    saver: async () => ({ ok: false, message: 'HTTP 404', unavailable: true }),
  })
  await hidden.load()
  const hiddenToggle = hidden.toggle(false)
  assert.equal(hidden.getSnapshot().saving, true)
  await hiddenToggle
  assert.equal(hidden.getSnapshot().status, 'hidden')

  // 读取不可用（404）→ hidden，不显示错误；读取其它失败 → error 可重试。
  const unavailable = new autoInstall.AutoInstallPreferenceController({
    loader: async () => ({ ok: false, message: 'HTTP 404', unavailable: true }),
  })
  await unavailable.load()
  assert.equal(unavailable.getSnapshot().status, 'hidden')
  assert.equal(unavailable.getSnapshot().error, undefined)

  let loadAttempts = 0
  const flaky = new autoInstall.AutoInstallPreferenceController({
    loader: async () => {
      loadAttempts += 1
      return loadAttempts === 1
        ? { ok: false, message: 'HTTP 500', unavailable: false }
        : { ok: true, enabled: false }
    },
  })
  await flaky.load()
  assert.equal(flaky.getSnapshot().status, 'error')
  assert.equal(flaky.getSnapshot().error, 'HTTP 500')
  await flaky.retry()
  assert.equal(flaky.getSnapshot().status, 'ready')
  assert.equal(flaky.getSnapshot().enabled, false)
  assert.equal(loadAttempts, 2)

  // saver 抛异常同样变成可读错误，不能写出未处理 rejection。
  const throwing = new autoInstall.AutoInstallPreferenceController({
    loader: async () => ({ ok: true, enabled: true }),
    saver: async () => {
      throw new Error('network boom')
    },
  })
  await throwing.load()
  await throwing.toggle(false)
  assert.equal(throwing.getSnapshot().error, 'network boom')
  assert.equal(throwing.getSnapshot().enabled, true)
  assert.equal(throwing.getSnapshot().pendingEnabled, false)
})

// ─────────────────────── 3. `installing` / progress 契约 ───────────────────────

test('★ language-center：servers 接受 installing 与 progress（百分比收敛、坏字段丢弃）', () => {
  assert.ok(providerSettings.LANGUAGE_SERVER_STATES.includes('installing'))
  const item = providerSettings.normalizeLanguageServerStatusItem({
    providerId: 'py#pyright',
    root: '/work/shop',
    languageId: 'python',
    state: 'installing',
    healthy: false,
    progress: { artifactId: 'pyright', percent: 150, message: 'downloading pyright' },
  })
  assert.equal(item.state, 'installing')
  assert.equal(item.healthy, false)
  assert.deepEqual(item.progress, {
    artifactId: 'pyright',
    percent: 100,
    message: 'downloading pyright',
  })
  const clamped = providerSettings.normalizeLanguageServerProgress({
    percent: -3.4,
  })
  assert.deepEqual(clamped, { percent: 0 })
  const fractional = providerSettings.normalizeLanguageServerProgress({ percent: 42.6 })
  assert.deepEqual(fractional, { percent: 43 })
  assert.equal(providerSettings.normalizeLanguageServerProgress(null), undefined)
  assert.equal(providerSettings.normalizeLanguageServerProgress('x'), undefined)
  assert.equal(
    providerSettings.normalizeLanguageServerProgress({ artifactId: '  ', percent: 'bad', message: '' }),
    undefined,
  )
  const onlyMessage = providerSettings.normalizeLanguageServerProgress({
    artifactId: 'a',
    message: 'extracting',
    percent: Number.NaN,
  })
  assert.deepEqual(onlyMessage, { artifactId: 'a', message: 'extracting' })

  // 完整 load `/servers` 响应的归一也保留 installing + progress。
  const { impl } = fakeFetch(
    jsonResponse({
      ok: true,
      servers: [
        {
          providerId: 'py#pyright',
          state: 'installing',
          healthy: false,
          progress: { artifactId: 'pyright', percent: 12, message: 'downloading' },
        },
      ],
    }),
  )
  return providerSettings.loadLanguageServerStatuses(impl).then((result) => {
    assert.equal(result.ok, true)
    assert.equal(result.servers[0].state, 'installing')
    assert.deepEqual(result.servers[0].progress, {
      artifactId: 'pyright',
      percent: 12,
      message: 'downloading',
    })
  })
})

test('★ 状态模型：installing 属忙碌 / spinner、不算异常或健康；入口进度字段随条目传递', () => {
  const model = statusModel
  assert.equal(model.languageServerStateTextOf('installing'), '安装中')
  assert.deepEqual(model.languageServerVisualOf('installing', false), {
    tone: 'busy',
    indicator: 'spinner',
  })
  const items = model.buildLanguageServiceStatusItems([
    {
      providerId: 'py#pyright',
      languageId: 'python',
      state: 'installing',
      healthy: false,
      progress: { artifactId: 'pyright', percent: 37, message: 'downloading pyright' },
    },
  ])
  assert.equal(items[0].isProblem, false)
  assert.equal(items[0].healthLabel, undefined)
  assert.deepEqual(items[0].progress, {
    artifactId: 'pyright',
    percent: 37,
    message: 'downloading pyright',
  })
  const entries = model.buildLanguageServiceEntries(
    [
      {
        providerId: 'py#pyright',
        languageId: 'python',
        state: 'installing',
        healthy: false,
        progress: { artifactId: 'pyright', percent: 37 },
      },
    ],
    {},
  )
  assert.equal(entries[0].stateLabel, '安装中')
  assert.deepEqual([entries[0].tone, entries[0].indicator], ['busy', 'spinner'])
  assert.equal(entries[0].failedCount, 0)
})

// ─────────────────────── 4. SSR：全局开关 / 状态卡 ───────────────────────

test('★ SSR 全局开关：默认开 / 关 / 保存中禁用 / 失败可读可重试 / 无配置不渲染', () => {
  const base = {
    autoInstall: {
      enabled: true,
      onToggle() {},
      onRetry() {},
    },
  }
  const onHtml = renderSettingsView(base)
  assert.match(onHtml, /data-auto-install=""/)
  assert.match(onHtml, /data-auto-install-enabled="true"/)
  assert.match(onHtml, /role="switch"/)
  assert.match(onHtml, /aria-checked="true"/)
  assert.match(onHtml, /data-auto-install-toggle=""/)
  assert.equal(onHtml.includes('disabled=""'), false)
  assert.ok(onHtml.includes('缺失语言服务时自动安装'))
  assert.ok(onHtml.includes('自动下载并安装固定版本（默认开启）'))
  assert.equal(onHtml.includes('data-auto-install-error'), false)

  const offHtml = renderSettingsView({
    autoInstall: { enabled: false, onToggle() {}, onRetry() {} },
  })
  assert.match(offHtml, /data-auto-install-enabled="false"/)
  assert.match(offHtml, /aria-checked="false"/)

  const savingHtml = renderSettingsView({
    autoInstall: { enabled: true, saving: true, onToggle() {}, onRetry() {} },
  })
  assert.match(savingHtml, /data-auto-install-saving="true"/)
  assert.match(savingHtml, /data-auto-install-saving=""/)
  assert.ok(savingHtml.includes('保存中…'))
  assert.match(savingHtml, /data-auto-install-toggle=""[^>]*disabled=""/)

  const errorHtml = renderSettingsView({
    autoInstall: { enabled: true, error: 'disk full', onToggle() {}, onRetry() {} },
  })
  assert.match(errorHtml, /data-auto-install-error=""/)
  assert.match(errorHtml, /data-auto-install-error-text=""/)
  assert.ok(errorHtml.includes('自动安装设置失败：disk full'))
  assert.match(errorHtml, /data-auto-install-retry=""/)
  assert.ok(errorHtml.includes('>重试</button>'))
  assert.match(errorHtml, /data-auto-install-toggle=""[^>]*disabled=""/)
  assert.equal(errorHtml.includes('data-auto-install-saving=""'), false)

  assert.equal(renderSettingsView().includes('data-auto-install'), false)
})

test('★ SSR Section：全局「其它提供者与工具」节挂开关；语言域节不重复；不可用隐藏；错误可重试', () => {
  const providers = [providerOf()]
  const global = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: providers,
      initialAutoInstallEnabled: true,
    }),
  )
  assert.match(global, /data-auto-install=""/)
  assert.match(global, /aria-checked="true"/)
  assert.match(global, /data-provider-settings-provider="kit#lint"/)

  // 语言域节不显示、也不请求全局自动安装偏好（即使误传了 initial）。
  const language = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: [providerOf({ role: 'language-server' })],
      initialLanguages: [{ id: 'fake', name: 'Fake' }],
      initialAutoInstallEnabled: true,
      languageIds: ['fake'],
      groupMode: 'single',
      groupTitle: 'Fake',
    }),
  )
  assert.equal(language.includes('data-auto-install'), false)
  assert.match(language, /data-provider-settings-provider="kit#lint"/)

  // 未提供初始值（SSR）：渲染期不冒充已读取（挂载后才 GET）。
  const loading = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, { initialProviders: providers }),
  )
  assert.equal(loading.includes('data-auto-install'), false)

  const unavailable = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: providers,
      initialAutoInstallUnavailable: true,
    }),
  )
  assert.equal(unavailable.includes('data-auto-install'), false)

  const errored = renderToStaticMarkup(
    createElement(providerSettings.ProviderSettingsSection, {
      initialProviders: providers,
      initialAutoInstallError: 'HTTP 500',
    }),
  )
  assert.match(errored, /data-auto-install-error=""/)
  assert.ok(errored.includes('自动安装设置失败：HTTP 500'))
  assert.match(errored, /data-auto-install-retry=""/)
  assert.match(errored, /data-auto-install-toggle=""[^>]*disabled=""/)
  assert.match(errored, /aria-checked="true"/)
})

// ─────────────────────── 5. locale 键集 ───────────────────────

test('★ locale：自动安装与 installing / 进度新键在 8 套字典齐全、非空、键集一致', () => {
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
  const keys = [
    'providerSettings.serverState.installing',
    'providerSettings.autoInstall.label',
    'providerSettings.autoInstall.description',
    'providerSettings.autoInstall.failed',
    'languageStatus.progress',
  ]
  for (const [name, dict] of Object.entries(dicts)) {
    for (const key of keys) {
      assert.equal(typeof dict[key], 'string', `${name} 缺少 ${key}`)
      assert.ok(dict[key].trim().length > 0, `${name}.${key} 为空`)
    }
    assert.match(
      dict['providerSettings.autoInstall.failed'],
      /\{p1\}/,
      `${name} 的自动安装失败文案缺少 {p1}`,
    )
    assert.match(dict['languageStatus.progress'], /\{p1\}/, `${name} 进度文案缺少 {p1}`)
  }
  // 8 套字典键集一致。
  const zhKeys = Object.keys(locale.zh).sort()
  for (const [name, dict] of Object.entries(dicts)) {
    assert.deepEqual(Object.keys(dict).sort(), zhKeys, `${name} 键集与 zh 不一致`)
  }
  assert.equal(locale.zh['languageStatus.progress'], '安装进度：{p1}%')
  assert.equal(locale.en['providerSettings.serverState.installing'], 'Installing')
  assert.equal(locale.en['languageStatus.progress'], 'Install progress: {p1}%')
})
