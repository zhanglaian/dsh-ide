/**
 * Vue SFC v2（W5）回归：manifest 与现有语言注册/服务能力一致、validateManifest、
 * 注册后 reconcile、languageOf、feature/角色解析、language-server 与 run provider 的
 * 成功/不可用路径，以及入口的可选 v2 接线。
 *
 * 不启动真实 Volar / Chrome / 子进程：fs 与设置端口注入内存假实现；内核用真实
 * `LanguagePlatform`（从仓库已构建产物相对导入）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const LIB = process.env.VUE_V2_LIB ?? '../lib'
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const {
  validateManifest,
  languageDescriptorOf,
  reconcileEditorManifest,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')
const { VueLanguageServiceHost, VUE_LANGUAGE_SERVICE_CAPABILITIES } = await import(
  `${LIB}/language-service/definition.js`
)
const { VUE_EXTENSIONS, VUE_LANGUAGE_ID } = await import(`${LIB}/language-service/locate.js`)
const { VUE_DEBUG_CAPABILITIES } = await import(`${LIB}/debug/browser.js`)
const v2 = await import(`${LIB}/v2/index.js`)
const {
  VUE_LANGUAGE_DESCRIPTOR,
  VUE_EDITOR_CONTRIBUTION,
  registerVueEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import(
  '../../../base/dsh-ide-languages/lib/client/registry.js'
)
const { resolveDebugExecution } = await import(
  '../../../base/dsh-ide-languages/lib/host/debug-backend.js'
)

/** 读包根 dsh-pack.json。 */
function packFile() {
  return JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
}

/** 内存 ProbeFs（exists / readText / stat / readDir）。 */
function probeFsOf(tree = {}) {
  const files = new Map(Object.entries(tree))
  const isDir = (path) => [...files.keys()].some((item) => item.startsWith(`${path.replace(/\/+$/u, '')}/`))
  return {
    exists: async (path) => files.has(path) || isDir(path),
    readText: async (path) => files.get(path),
    stat: async (path) => (files.has(path) ? { type: 'file' } : isDir(path) ? { type: 'directory' } : undefined),
    readDir: async () => [],
  }
}

/** 手动模式设置端口（server / typescript 都走配置路径，不做磁盘校验）。 */
function manualSettings(serverPath, tsPath) {
  return {
    effective: async () => ({
      path: { value: '', source: 'builtin' },
      version: { value: '', source: 'builtin' },
      installPolicy: { value: 'manual', source: 'builtin' },
      trace: { value: 'off', source: 'builtin' },
    }),
    artifact: async (_serviceId, _root, artifactId) =>
      artifactId === 'server'
        ? { mode: { value: 'manual', source: 'global' }, path: { value: serverPath, source: 'global' } }
        : { mode: { value: 'manual', source: 'global' }, path: { value: tsPath, source: 'global' } },
  }
}

/** 造 Vue 语言服务宿主（内存 fs / 注入设置端口）。 */
function hostOf(fs, settings) {
  return new VueLanguageServiceHost({
    fs: () => fs,
    ...(settings === undefined ? {} : { settings: () => settings }),
    home: () => '/home/dev',
    platform: () => 'linux',
  })
}

/** 固定的 `ProviderCallContext` 桩。 */
function callCtx(providerId, root = '/work/app') {
  return {
    root,
    providerId,
    signal: new AbortController().signal,
    log: () => {},
  }
}

/** 固定的 `LanguageServerResolveContext` 桩。 */
function resolveCtx(root = '/work/app', env = { PATH: '/usr/bin' }) {
  return {
    root,
    env,
    settings: {},
    platform: 'linux',
    providerId: 'vue#language-server',
    signal: new AbortController().signal,
    log: () => {},
  }
}

/** 注册（可选注入 host / 浏览器调试依赖）。 */
function registerWith(platform, host = hostOf(probeFsOf()), debugDeps = undefined) {
  return v2.registerVueV2(platform, {
    host,
    manifestRoot: PACKAGE_ROOT,
    ...(debugDeps === undefined ? {} : { debugDeps }),
  })
}

/** 假 Vue 浏览器调试依赖（记录连接参数；不启动真实 Chrome / dev server）。 */
function fakeVueDebugDeps() {
  const waits = []
  const connects = []
  const backend = { dispose() {} }
  return {
    waits,
    connects,
    backend,
    deps: {
      async connectBrowser(options) {
        connects.push(options)
        return backend
      },
      findBrowser: () => '/fake/chrome',
      findBrowserPort: async () => 9333,
      async waitForDevServer(url) {
        waits.push(url)
      },
    },
  }
}

/** 浏览器调试场景桩。 */
function browserScenario(extra = {}) {
  return {
    id: 'vue-browser',
    label: 'Debug App.vue',
    languageId: 'vue',
    targetKind: 'browser',
    request: { kind: 'attach' },
    target: { kind: 'browser', url: 'http://localhost:5173/src/App.vue', cwd: 'web' },
    ...extra,
  }
}

test('★ manifest：dsh-pack.json 与 TS 常量一致、validateManifest ok、与 v1 注册/能力对齐', () => {
  const manifest = packFile()
  assert.deepEqual(v2.VUE_V2_MANIFEST, manifest)
  const validation = validateManifest(manifest)
  assert.equal(validation.ok, true, JSON.stringify(validation.issues ?? []))
  assert.equal(manifest.id, 'vue')
  assert.deepEqual(manifest.editor, [
    { id: 'vue-editor', languageId: 'vue', syntax: true, snippets: ['snippets/vue.json'] },
  ])
  const debugAdapter = manifest.providers.find((provider) => provider.role === 'debug-adapter')
  assert.notEqual(debugAdapter, undefined)
  assert.equal(debugAdapter.id, 'vue-debugger')
  assert.equal(debugAdapter.scope, 'language')
  assert.deepEqual(debugAdapter.languages, ['vue'])
  assert.deepEqual(debugAdapter.targetKinds, ['browser'])
  const v1TrueCapabilities = Object.entries(VUE_DEBUG_CAPABILITIES)
    .filter(([, enabled]) => enabled === true)
    .map(([name]) => name)
  assert.deepEqual(debugAdapter.capabilities, v1TrueCapabilities, 'v2 能力只声明 v1 实际为 true 的项')
  assert.deepEqual(debugAdapter.capabilities, [
    'attach',
    'conditionalBreakpoints',
    'hitCondition',
    'logPoints',
    'evaluate',
  ])

  const host = hostOf(probeFsOf())
  const definition = host.definition()
  assert.deepEqual(
    manifest.languages.map((language) => [language.id, language.extensions]),
    [[VUE_LANGUAGE_ID, [...VUE_EXTENSIONS]]],
  )
  const languageServer = manifest.providers.find((provider) => provider.id === 'language-server')
  assert.deepEqual(languageServer.languages, [...definition.languageIds])
  // v1 的 11 位 + 真实 Volar 2.2.12 握手确认的 codeActions（refactor /
  // source.organizeImports 有真实输出，见 real-v2-vue-refactor.test.mjs）。
  assert.deepEqual(
    languageServer.features.map((feature) => feature.id),
    [...VUE_LANGUAGE_SERVICE_CAPABILITIES, 'codeActions'],
  )
  assert.deepEqual(
    languageServer.features.map((feature) => feature.id).slice(0, VUE_LANGUAGE_SERVICE_CAPABILITIES.length),
    [...definition.capabilities],
  )
  assert.equal(languageServer.features.at(-1).id, 'codeActions')
  assert.equal(languageServer.features.at(-1).version, 1)
  assert.deepEqual(languageServer.features, v2.VUE_LANGUAGE_SERVER_FEATURES)

  // test provider（Vitest）：manifest 与设置 schema 文件随包发布。
  const testProvider = manifest.providers.find((provider) => provider.id === 'test')
  assert.deepEqual(testProvider, {
    id: 'test',
    name: 'Vue tests (Vitest)',
    role: 'test',
    scope: 'language',
    languages: ['vue'],
    capabilities: ['discover', 'run', 'rerunFailed'],
    availability: 'auto',
    settingsSchema: 'settings/test.schema.json',
  })
  const testSchema = JSON.parse(
    readFileSync(new URL('../settings/test.schema.json', import.meta.url), 'utf8'),
  )
  assert.deepEqual(testSchema, v2.DEFAULT_TEST_SETTINGS_SCHEMA)

  // native-semantic 层级回退（Volar 2.2.12 不声明 call/typeHierarchy）：显式声明 6 个
  // 层级 feature，priority 低于语言服务（将来 Volar 声明时优先语言服务）。
  const hierarchy = manifest.providers.find((provider) => provider.id === 'hierarchy')
  assert.deepEqual(hierarchy, {
    id: 'hierarchy',
    name: 'Vue hierarchy (native TypeScript)',
    role: 'native-semantic',
    scope: 'language',
    languages: ['vue'],
    features: [
      { id: 'callHierarchyPrepare', version: 1 },
      { id: 'callHierarchyIncomingCalls', version: 1 },
      { id: 'callHierarchyOutgoingCalls', version: 1 },
      { id: 'typeHierarchyPrepare', version: 1 },
      { id: 'typeHierarchySupertypes', version: 1 },
      { id: 'typeHierarchySubtypes', version: 1 },
    ],
    availability: 'auto',
    priority: -10,
  })
  assert.deepEqual(hierarchy.features, v2.VUE_HIERARCHY_FEATURES)
  // 这 6 个 feature 不在 language-server 的 feature 列表里（Volar 不支持，不虚报）。
  assert.deepEqual(
    languageServer.features.some((feature) => String(feature.id).toLowerCase().includes('hierarchy')),
    false,
  )
})

test('★ manifest language/editor match W5 editor contribution and client registry reconciles', () => {
  const manifest = packFile()
  assert.deepEqual(languageDescriptorOf(manifest.languages[0]), VUE_LANGUAGE_DESCRIPTOR)

  const editor = manifest.editor[0]
  assert.equal(editor.id, VUE_EDITOR_CONTRIBUTION.id)
  assert.equal(editor.languageId, VUE_EDITOR_CONTRIBUTION.languageId)
  assert.deepEqual(editor.snippets, [...(VUE_EDITOR_CONTRIBUTION.snippets ?? [])])
  assert.equal(editor.syntax, VUE_EDITOR_CONTRIBUTION.syntax !== undefined)

  const pure = reconcileEditorManifest(manifest, [
    { id: VUE_EDITOR_CONTRIBUTION.id, languageId: VUE_EDITOR_CONTRIBUTION.languageId },
  ])
  assert.equal(pure.ok, true, JSON.stringify(pure.issues))

  const registry = new EditorLanguageRegistry()
  const dispose = registerVueEditorLanguage(registry)
  try {
    const reconciliation = registry.reconcileManifest(manifest)
    assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation.issues))
    assert.equal(registry.get('vue')?.id, 'vue-editor')
    assert.deepEqual(registry.snippetsOf('vue'), ['snippets/vue.json'])
  } finally {
    dispose()
  }
})

test('★ 注册：reconcile ok、languageOf、feature/角色解析、debug-adapter 唯一选中', () => {
  const platform = new LanguagePlatform()
  const registration = registerWith(platform)
  assert.equal(platform.manifestOf('vue')?.id, 'vue')
  assert.deepEqual(platform.reconcile('vue'), { ok: true, issues: [] })
  assert.deepEqual(platform.languages().map((language) => language.id), ['vue'])
  assert.equal(platform.languageOf('src/App.vue'), 'vue')
  assert.equal(platform.languageOf('src/App.VUE'), 'vue', '扩展名匹配大小写不敏感')
  assert.equal(platform.languageOf('src/App.ts'), undefined)
  assert.equal(platform.languageOf('src/App.js'), undefined)
  assert.deepEqual(
    platform.providers().map((entry) => entry.descriptor.id),
    ['vue#language-server', 'vue#hierarchy', 'vue#test', 'vue#run', 'vue#vue-debugger'],
  )

  for (const feature of ['definition', 'hover', 'completion', 'diagnostics', 'rename', 'workspaceSymbols']) {
    assert.deepEqual(
      platform.resolveFeatureProviders(feature, 1, 'vue'),
      ['vue#language-server'],
      feature,
    )
  }
  assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'typescript'), [])
  assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, 'vue'), [])
  // 6 个层级 feature 由 native-semantic 回退提供（language-server 未声明）。
  for (const hierarchyFeature of [
    'callHierarchyPrepare',
    'callHierarchyIncomingCalls',
    'callHierarchyOutgoingCalls',
    'typeHierarchyPrepare',
    'typeHierarchySupertypes',
    'typeHierarchySubtypes',
  ]) {
    assert.deepEqual(
      platform.resolveFeatureProviders(hierarchyFeature, 1, 'vue'),
      ['vue#hierarchy'],
      hierarchyFeature,
    )
    assert.deepEqual(platform.resolveFeatureProviders(hierarchyFeature, 1, 'typescript'), [])
  }

  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'vue' }), ['vue#test'])
  for (const capability of ['discover', 'run', 'rerunFailed']) {
    assert.deepEqual(
      platform.resolveRoleProviders('test', { languageId: 'vue', capability }),
      ['vue#test'],
      capability,
    )
  }
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'typescript' }), [])
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'vue', capability: 'locate' }),
    [],
  )
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'vue' }), ['vue#run'])
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'typescript' }), [])
  assert.deepEqual(
    platform.resolveRoleProviders('run', { languageId: 'vue', capability: 'templates' }),
    ['vue#run'],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('run', { languageId: 'vue', capability: 'resolveArgv' }),
    ['vue#run'],
  )
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'vue', capability: 'prepare' }), [])
  // language scope 的角色 provider 只在带 languageId 的角色解析里可见（v2 内核口径）。
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'templates' }), [])
  assert.deepEqual(platform.resolveRoleProviders('debug-adapter'), [])
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: 'vue', targetKind: 'browser' }),
    ['vue#vue-debugger'],
  )
  const selection = platform.selectDebugAdapter('vue', 'browser')
  assert.equal(selection.kind, 'selected')
  assert.equal(selection.provider.id, 'vue#vue-debugger')
  assert.equal(selection.reason, 'only')
  assert.equal(platform.selectDebugAdapter('vue', 'process').kind, 'none')

  registration.dispose()
  assert.equal(platform.manifestOf('vue'), undefined)
  assert.deepEqual(platform.languages(), [])
  assert.deepEqual(platform.providers(), [])
  registration.dispose()
})

test('★ vue-debugger provider：scenario → v1 context（url / cwd / log），复用 v1 createBackend 的浏览器连接（fake deps）', async () => {
  const platform = new LanguagePlatform()
  const fake = fakeVueDebugDeps()
  const registration = registerWith(platform, hostOf(probeFsOf()), fake.deps)
  const provider = platform.provider('vue#vue-debugger')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'debug-adapter')
  assert.equal(provider.id, 'vue#vue-debugger')
  assert.deepEqual(provider.languages, ['vue'])
  assert.deepEqual(provider.targetKinds, ['browser'])
  assert.equal(provider.resolveAdapter, undefined, 'v1 Vue 适配器只有同进程浏览器后端')

  const logs = []
  const ctx = { ...callCtx('vue#vue-debugger'), log: (level, message) => logs.push(`${level}:${message}`) }
  const backend = await provider.createBackend(browserScenario(), ctx)
  assert.equal(backend, fake.backend)
  assert.deepEqual(fake.waits, ['http://localhost:5173/src/App.vue'])
  assert.equal(fake.connects.length, 1)
  const connect = fake.connects[0]
  assert.equal(connect.root, '/work/app')
  assert.equal(connect.origin, 'http://localhost:5173')
  assert.equal(connect.url, 'http://localhost:5173/src/App.vue')
  assert.equal(connect.port, 9333)
  assert.equal(connect.headless, false)
  assert.equal(connect.basePath, 'web')
  assert.equal(typeof connect.log, 'function')
  connect.log('from browser backend')
  assert.ok(logs.includes('debug:from browser backend'))

  // 语言 / 目标不匹配直接调用 → 不可用（undefined + 日志），不调用浏览器连接。
  const skipped = await provider.createBackend(
    browserScenario({ targetKind: 'process', target: { kind: 'process' } }),
    { ...ctx, log: (level, message) => logs.push(`${level}:${message}`) },
  )
  assert.equal(skipped, undefined)
  assert.equal(fake.connects.length, 1)
  assert.ok(logs.some((line) => line.includes('only debugs browser targets')))

  // 缺页面 URL：v1 适配器的可读错误原样抛出，不猜端口。
  await assert.rejects(
    () => provider.createBackend(browserScenario({ target: { kind: 'browser', cwd: 'web' } }), ctx),
    /page URL/u,
  )
  assert.equal(fake.connects.length, 1)
  registration.dispose()
})

test('★ resolveDebugExecution：vue + browser 选中 vue#vue-debugger 并返回后端对象；缺 URL 给可读 provider-failed', async () => {
  const platform = new LanguagePlatform()
  const fake = fakeVueDebugDeps()
  const registration = registerWith(platform, hostOf(probeFsOf()), fake.deps)
  const result = await resolveDebugExecution(platform, { root: '/work/app', scenario: browserScenario() })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.kind, 'backend')
  assert.equal(result.providerId, 'vue#vue-debugger')
  assert.equal(result.backend, fake.backend)
  assert.equal(fake.connects.length, 1)
  assert.equal(fake.connects[0].root, '/work/app')

  const missingUrl = await resolveDebugExecution(platform, {
    root: '/work/app',
    scenario: browserScenario({ target: { kind: 'browser', cwd: 'web' } }),
  })
  assert.equal(missingUrl.ok, false)
  assert.equal(missingUrl.failure.domain, 'debug')
  assert.equal(missingUrl.failure.code, 'provider-failed')
  assert.equal(missingUrl.failure.providerId, 'vue#vue-debugger')
  assert.match(missingUrl.failure.message, /page URL/u)
  registration.dispose()
})

test('★ language-server provider：不可用返回 undefined、手动模式映射启动规格、inspect/settingsFor', async () => {
  const platform = new LanguagePlatform()
  const registration = registerWith(platform)
  const provider = platform.provider('vue#language-server')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'language-server')
  assert.equal(provider.id, 'vue#language-server')
  assert.deepEqual(provider.languages, ['vue'])
  assert.deepEqual(provider.features, v2.VUE_LANGUAGE_SERVER_FEATURES)

  assert.equal(await provider.resolveServer(resolveCtx()), undefined)
  const unavailable = await provider.inspect(resolveCtx())
  assert.equal(unavailable.available, false)
  assert.equal(typeof unavailable.reason, 'string')
  assert.equal(typeof (await provider.settingsFor(resolveCtx())), 'object')
  registration.dispose()

  const platform2 = new LanguagePlatform()
  const fs = probeFsOf()
  const host = hostOf(fs, manualSettings('/fake/vue-language-server', '/fake/ts/lib'))
  const disposeRegistered = registerWith(platform2, host)
  const server = platform2.provider('vue#language-server')?.implementation
  const spec = await server.resolveServer(resolveCtx())
  assert.notEqual(spec, undefined)
  assert.equal(spec.command, '/fake/vue-language-server')
  assert.deepEqual(spec.args, ['--stdio'])
  assert.equal(spec.transport, 'stdio')
  assert.deepEqual(spec.env, { PATH: '/usr/bin' })
  assert.deepEqual(spec.initializationOptions, {
    typescript: { tsdk: '/fake/ts/lib' },
    vue: { hybridMode: false },
  })
  assert.equal(typeof spec.settings, 'object')

  const available = await server.inspect(resolveCtx())
  assert.equal(available.available, true)
  assert.equal(available.source, 'configured')
  const settings = await server.settingsFor(resolveCtx())
  assert.equal(typeof settings, 'object')
  disposeRegistered.dispose()
})

test('★ run provider：vue-dev 模板、浏览器调试目标、命令原样使用/缺命令失败', async () => {
  const platform = new LanguagePlatform()
  const registration = registerWith(platform)
  const provider = platform.provider('vue#run')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'run')
  assert.deepEqual(provider.capabilities, ['templates', 'resolveArgv'])

  const templates = await provider.templates({ root: '/work/app', languageId: 'vue' }, callCtx('vue#run'))
  assert.deepEqual(templates, [
    {
      id: 'vue-dev',
      label: 'Vue dev server',
      via: 'command',
      toolchainKind: 'node',
      debugTarget: 'browser',
      debuggable: true,
      argvAtLaunch: true,
    },
  ])

  const resolved = await provider.resolveArgv(
    {
      root: '/work/app',
      templateId: 'vue-dev',
      config: {
        anchor: { file: 'package.json', script: 'dev', line: 3 },
        cwd: '',
        run: { via: 'command', argv: ['npm', 'run', 'dev'], display: 'npm run dev' },
        port: { mode: 'auto', expected: 5173 },
      },
      toolchain: { path: '/usr/bin/node' },
      platform: 'linux',
    },
    callCtx('vue#run'),
  )
  assert.deepEqual(resolved, { ok: true, argv: ['npm', 'run', 'dev'], display: 'npm run dev' })

  const topLevel = await provider.resolveArgv(
    {
      root: '/work/app',
      templateId: 'vue-dev',
      config: { argv: ['pnpm', 'dev'], display: 'pnpm dev' },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('vue#run'),
  )
  assert.deepEqual(topLevel, { ok: true, argv: ['pnpm', 'dev'], display: 'pnpm dev' })

  const missing = await provider.resolveArgv(
    {
      root: '/work/app',
      templateId: 'vue-dev',
      config: { run: { argv: [], display: '' } },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('vue#run'),
  )
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /no command/u)

  const unknown = await provider.resolveArgv(
    {
      root: '/work/app',
      templateId: 'not-vue',
      config: { argv: ['npm', 'run', 'dev'] },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('vue#run'),
  )
  assert.equal(unknown.ok, false)
  assert.equal(unknown.kind, 'configuration')
  assert.match(unknown.reason, /not provided by the Vue package/u)
  registration.dispose()
})

test('★ 入口接线：域注册 + 锚点注册 + 平台存在时注册 v2；卸载/缺席行为', async () => {
  const { RunAnchorRegistry } = await import('@zhangzhian/dsh-ide-shared/run-anchor')
  const entry = await import(`${LIB}/index.js`)
  assert.deepEqual(entry.inject, ['devtoolsRunAnchors', 'devtoolsRunDomain'])
  assert.equal(entry.name, 'dsh-ide-lang-vue')

  const platform = new LanguagePlatform()
  const disposers = []
  const domainEntries = []
  const domain = {
    register(contribution) {
      domainEntries.push(contribution)
      return () => {
        const index = domainEntries.indexOf(contribution)
        if (index !== -1) domainEntries.splice(index, 1)
      }
    },
  }
  const anchors = new RunAnchorRegistry()
  const scope = {
    get(name) {
      return name === 'devtoolsLanguagePlatform' ? platform : undefined
    },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
  }
  const ctx = {
    devtoolsRunAnchors: anchors,
    devtoolsRunDomain: domain,
    get() {
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    inject(names, callback) {
      if (names.includes('devtoolsLanguagePlatform')) callback(scope)
    },
  }
  entry.apply(ctx)
  assert.equal(platform.manifestOf('vue')?.id, 'vue')
  assert.deepEqual(platform.reconcile('vue'), { ok: true, issues: [] })
  assert.deepEqual(platform.languages().map((language) => language.id), ['vue'])
  // 运行领域注册：vue-dev 模板；执行策略复用 core 的 command（不注册 via）。
  assert.equal(domainEntries.length, 1)
  assert.equal(domainEntries[0].id, 'lang-vue')
  assert.deepEqual(domainEntries[0].runTypes.map((runType) => runType.id), ['vue-dev'])
  assert.equal(domainEntries[0].vias, undefined)
  assert.equal(domainEntries[0].preparations, undefined)
  // 运行锚点仍登记在独立锚点面。
  assert.equal(anchors.anchorFor('package.json', 'vue')?.want, 'vue')
  assert.equal(anchors.anchorFor('src/App.vue', 'vue')?.want, 'vue')

  for (const dispose of [...disposers].reverse()) dispose?.()
  assert.equal(platform.manifestOf('vue'), undefined)
  assert.deepEqual(platform.providers(), [])
  assert.equal(domainEntries.length, 0)
  assert.equal(anchors.isEmpty(), true)

  // 平台缺席：安静跳过 v2，但锚点 + 领域注册仍然生效。
  const quietDomains = []
  const quietAnchors = new RunAnchorRegistry()
  const quietCtx = {
    devtoolsRunAnchors: quietAnchors,
    devtoolsRunDomain: {
      register(contribution) {
        quietDomains.push(contribution)
        return () => undefined
      },
    },
    get() {
      return undefined
    },
    effect(fn) {
      return fn()
    },
    inject(names, callback) {
      if (names.includes('devtoolsLanguagePlatform')) {
        callback({ get: () => undefined, effect: (fn) => fn() })
      }
    },
  }
  assert.doesNotThrow(() => entry.apply(quietCtx))
  assert.equal(quietDomains.length, 1)
  assert.notEqual(quietAnchors.anchorFor('src/App.vue', 'vue'), undefined)
})
