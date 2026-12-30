/**
 * TypeScript / JavaScript v2（W5）回归：manifest 与现有语言注册/服务能力一致、
 * validateManifest、注册后 reconcile、languageOf（8 扩展名）、feature/角色解析、
 * language-server 与 run provider 的成功/不可用路径，以及入口的可选 v2 接线。
 *
 * 不启动真实 tsserver / 子进程：fs 与设置端口注入内存假实现；内核用真实
 * `LanguagePlatform`（从仓库已构建产物相对导入）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const LIB = process.env.TYPESCRIPT_V2_LIB ?? '../lib'
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const {
  validateManifest,
  languageDescriptorOf,
  reconcileEditorManifest,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')
const { TypeScriptLanguageServiceHost } = await import(`${LIB}/language-service/definition.js`)
const { NODE_DEBUG_CAPABILITIES } = await import('@zhangzhian/dsh-ide-runtime-node')
const capabilities = await import(`${LIB}/capabilities.js`)
const v2 = await import(`${LIB}/v2/index.js`)
const {
  JAVASCRIPT_LANGUAGE_DESCRIPTOR,
  TYPESCRIPT_LANGUAGE_DESCRIPTOR,
  JAVASCRIPT_EDITOR_CONTRIBUTION,
  TYPESCRIPT_EDITOR_CONTRIBUTION,
  registerTypeScriptEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import(
  '../../../base/dsh-ide-languages/lib/client/registry.js'
)
const { resolveDebugExecution } = await import(
  '../../../base/dsh-ide-languages/lib/host/debug-backend.js'
)

const ROOT = '/work/app'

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

/** 造语言服务宿主（内存 fs / 注入设置端口）。 */
function hostOf(fs, settings) {
  return new TypeScriptLanguageServiceHost({
    fs: () => fs,
    ...(settings === undefined ? {} : { settings: () => settings }),
    home: () => '/home/dev',
    platform: () => 'linux',
  })
}

/** 固定的 `ProviderCallContext` 桩。 */
function callCtx(providerId, root = ROOT) {
  return {
    root,
    providerId,
    signal: new AbortController().signal,
    log: () => {},
  }
}

/** 固定的 `LanguageServerResolveContext` 桩。 */
function resolveCtx(root = ROOT, env = { PATH: '/usr/bin' }) {
  return {
    root,
    env,
    settings: {},
    platform: 'linux',
    providerId: 'typescript#language-server',
    signal: new AbortController().signal,
    log: () => {},
  }
}

/** 注册（可选注入 host / runDeps）。 */
function registerWith(platform, options = {}) {
  const fs = options.fs ?? probeFsOf()
  const host = options.host ?? hostOf(fs, options.settings)
  const runDeps = options.runDeps ?? { fs: () => fs, platform: () => 'linux', home: () => '/home/dev' }
  const debug = options.debug ?? fakeDebugRuntime()
  return {
    fs,
    host,
    debug,
    registration: v2.registerTypeScriptV2(platform, {
      host,
      runDeps,
      debugRuntime: debug.runtime,
      manifestRoot: PACKAGE_ROOT,
    }),
  }
}

/** 假 NodeDebugRuntime（记录 v1 上下文；不启动真实 CDP / 目标进程）。 */
function fakeDebugRuntime() {
  const calls = []
  const backend = { dispose() {} }
  return {
    calls,
    backend,
    runtime: {
      async createBackend(context) {
        calls.push(context)
        return backend
      },
      inspect: () => ({ available: true }),
      rememberRuntime: () => {},
    },
  }
}

/** 调试场景桩。 */
function debugScenario(extra = {}) {
  return {
    id: 'ts-node',
    label: 'Debug main.ts',
    languageId: 'typescript',
    targetKind: 'process',
    request: {
      kind: 'attach',
      args: ['/usr/bin/node', '--inspect-brk=127.0.0.1:9229', 'src/main.ts'],
    },
    target: { kind: 'process', file: 'src/main.ts', cwd: 'app' },
    ...extra,
  }
}

test('★ manifest：dsh-pack.json 与 TS 常量一致、validateManifest ok、与 v1 注册/能力对齐', () => {
  const manifest = packFile()
  assert.deepEqual(v2.TYPESCRIPT_V2_MANIFEST, manifest)
  const validation = validateManifest(manifest)
  assert.equal(validation.ok, true, JSON.stringify(validation.issues ?? []))
  assert.equal(manifest.id, 'typescript')
  assert.deepEqual(manifest.editor, [
    { id: 'javascript-editor', languageId: 'javascript', syntax: true, snippets: ['snippets/javascript.json'] },
    { id: 'typescript-editor', languageId: 'typescript', syntax: true, snippets: ['snippets/typescript.json'] },
  ])
  const debugAdapter = manifest.providers.find((provider) => provider.role === 'debug-adapter')
  assert.notEqual(debugAdapter, undefined)
  assert.equal(debugAdapter.id, 'node-debugger')
  assert.equal(debugAdapter.scope, 'language')
  assert.deepEqual(debugAdapter.languages, ['javascript', 'typescript'])
  assert.deepEqual(debugAdapter.targetKinds, ['process'])
  const v1TrueCapabilities = Object.entries(NODE_DEBUG_CAPABILITIES)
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

  const fs = probeFsOf()
  const host = hostOf(fs)
  const definition = host.definition()
  // 两个语言 + 扩展名逐字与包内常量一致。
  assert.deepEqual(
    manifest.languages.map((language) => [language.id, language.extensions]),
    [
      [capabilities.JAVASCRIPT_LANGUAGE_ID, [...capabilities.JAVASCRIPT_EXTENSIONS]],
      [capabilities.TYPESCRIPT_LANGUAGE_ID, [...capabilities.TYPESCRIPT_EXTENSIONS]],
    ],
  )
  // 服务语言与能力位逐项映射到 v2 features。
  const languageServer = manifest.providers.find((provider) => provider.id === 'language-server')
  assert.deepEqual(languageServer.languages, [...definition.languageIds])
  assert.deepEqual(
    languageServer.features.map((feature) => feature.id),
    [...definition.capabilities, 'codeActions'],
  )
  assert.deepEqual(languageServer.features, v2.TYPESCRIPT_LANGUAGE_SERVER_FEATURES)
  assert.deepEqual(
    languageServer.features.map((feature) => feature.id),
    ['definition', 'declaration', 'typeDefinition', 'references', 'implementation', 'hover', 'completion', 'documentSymbols', 'workspaceSymbols', 'diagnostics', 'rename', 'codeActions'],
  )
})

test('★ manifest language/editor match W5 editor contributions and client registry reconciles', () => {
  const manifest = packFile()
  assert.deepEqual(languageDescriptorOf(manifest.languages[0]), JAVASCRIPT_LANGUAGE_DESCRIPTOR)
  assert.deepEqual(languageDescriptorOf(manifest.languages[1]), TYPESCRIPT_LANGUAGE_DESCRIPTOR)

  const declaredById = new Map(manifest.editor.map((editor) => [editor.id, editor]))
  for (const contribution of [JAVASCRIPT_EDITOR_CONTRIBUTION, TYPESCRIPT_EDITOR_CONTRIBUTION]) {
    const declared = declaredById.get(contribution.id)
    assert.notEqual(declared, undefined, `manifest 缺少 ${contribution.id}`)
    assert.equal(declared.languageId, contribution.languageId)
    assert.equal(declared.syntax, contribution.syntax !== undefined)
    assert.deepEqual(declared.snippets, [...(contribution.snippets ?? [])])
  }

  const pure = reconcileEditorManifest(manifest, [
    { id: JAVASCRIPT_EDITOR_CONTRIBUTION.id, languageId: JAVASCRIPT_EDITOR_CONTRIBUTION.languageId },
    { id: TYPESCRIPT_EDITOR_CONTRIBUTION.id, languageId: TYPESCRIPT_EDITOR_CONTRIBUTION.languageId },
  ])
  assert.equal(pure.ok, true, JSON.stringify(pure.issues))

  const registry = new EditorLanguageRegistry()
  const dispose = registerTypeScriptEditorLanguage(registry)
  try {
    const reconciliation = registry.reconcileManifest(manifest)
    assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation.issues))
    assert.equal(registry.get('javascript')?.id, 'javascript-editor')
    assert.equal(registry.get('typescript')?.id, 'typescript-editor')
    assert.deepEqual(registry.snippetsOf('javascript'), ['snippets/javascript.json'])
    assert.deepEqual(registry.snippetsOf('typescript'), ['snippets/typescript.json'])
  } finally {
    dispose()
  }
})

test('★ 注册：reconcile ok、languageOf 8 扩展名、feature/角色解析、debug-adapter 唯一选中', () => {
  const platform = new LanguagePlatform()
  const { registration } = registerWith(platform)
  assert.equal(platform.manifestOf('typescript')?.id, 'typescript')
  assert.deepEqual(platform.reconcile('typescript'), { ok: true, issues: [] })
  assert.deepEqual(platform.languages().map((language) => language.id), ['javascript', 'typescript'])
  for (const extension of ['.js', '.jsx', '.mjs', '.cjs']) {
    assert.equal(platform.languageOf(`src/a${extension}`), 'javascript', extension)
  }
  for (const extension of ['.ts', '.tsx', '.mts', '.cts']) {
    assert.equal(platform.languageOf(`src/a${extension}`), 'typescript', extension)
  }
  assert.equal(platform.languageOf('src/a.vue'), undefined)
  assert.equal(platform.languageOf('src/a.py'), undefined)
  assert.deepEqual(
    platform.providers().map((entry) => entry.descriptor.id),
    [
      'typescript#language-server',
      'typescript#run',
      'typescript#node-debugger',
      'typescript#test',
      'typescript#hierarchy',
    ],
  )

  for (const feature of ['definition', 'hover', 'completion', 'diagnostics', 'rename', 'workspaceSymbols']) {
    assert.deepEqual(
      platform.resolveFeatureProviders(feature, 1, 'javascript'),
      ['typescript#language-server'],
      `${feature} @ javascript`,
    )
    assert.deepEqual(
      platform.resolveFeatureProviders(feature, 1, 'typescript'),
      ['typescript#language-server'],
      `${feature} @ typescript`,
    )
  }
  assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, 'typescript'), [])
  assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'typescript'), [
    'typescript#language-server',
  ])
  for (const feature of [
    'callHierarchyPrepare',
    'callHierarchyIncomingCalls',
    'callHierarchyOutgoingCalls',
    'typeHierarchyPrepare',
    'typeHierarchySupertypes',
    'typeHierarchySubtypes',
  ]) {
    assert.deepEqual(
      platform.resolveFeatureProviders(feature, 1, 'typescript'),
      ['typescript#hierarchy'],
      `${feature} @ typescript`,
    )
    assert.deepEqual(
      platform.resolveFeatureProviders(feature, 1, 'javascript'),
      ['typescript#hierarchy'],
      `${feature} @ javascript`,
    )
  }
  assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'vue'), [])
  assert.deepEqual(platform.resolveFeatureProviders('definition', 2, 'typescript'), [])

  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'typescript' }), ['typescript#run'])
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'javascript' }), [])
  assert.deepEqual(
    platform.resolveRoleProviders('run', { languageId: 'typescript', capability: 'templates' }),
    ['typescript#run'],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('run', { languageId: 'typescript', capability: 'resolveArgv' }),
    ['typescript#run'],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('run', { languageId: 'typescript', capability: 'prepare' }),
    [],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'typescript', capability: 'discover' }),
    ['typescript#test'],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('test', { languageId: 'javascript', capability: 'run' }),
    ['typescript#test'],
  )
  // language scope 的角色 provider 只在带 languageId 的角色解析里可见（v2 内核口径）。
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'templates' }), [])
  assert.deepEqual(platform.resolveRoleProviders('debug-adapter'), [])
  assert.deepEqual(platform.resolveRoleProviders('debug-locator'), [])
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: 'javascript', targetKind: 'process' }),
    ['typescript#node-debugger'],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: 'typescript', targetKind: 'process' }),
    ['typescript#node-debugger'],
  )
  const jsSelection = platform.selectDebugAdapter('javascript', 'process')
  assert.equal(jsSelection.kind, 'selected')
  assert.equal(jsSelection.provider.id, 'typescript#node-debugger')
  assert.equal(jsSelection.reason, 'only')
  const tsSelection = platform.selectDebugAdapter('typescript', 'process')
  assert.equal(tsSelection.kind, 'selected')
  assert.equal(tsSelection.provider.id, 'typescript#node-debugger')
  assert.equal(platform.selectDebugAdapter('typescript', 'browser').kind, 'none')

  registration.dispose()
  assert.equal(platform.manifestOf('typescript'), undefined)
  assert.deepEqual(platform.languages(), [])
  assert.deepEqual(platform.providers(), [])
  registration.dispose()
})

test('★ node-debugger provider：scenario → v1 context 映射（args / NODE_OPTIONS 端点推导），注入 fake runtime 不启动 CDP', async () => {
  const platform = new LanguagePlatform()
  const { registration, debug } = registerWith(platform)
  const provider = platform.provider('typescript#node-debugger')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'debug-adapter')
  assert.equal(provider.id, 'typescript#node-debugger')
  assert.deepEqual(provider.languages, ['javascript', 'typescript'])
  assert.deepEqual(provider.targetKinds, ['process'])
  assert.equal(provider.capabilities.includes('attach'), true)
  assert.equal(provider.capabilities.includes('evaluate'), true)
  assert.equal(provider.capabilities.includes('launch'), false)
  assert.equal(provider.resolveAdapter, undefined, 'v1 Node CDP 适配器只有同进程后端')

  const logs = []
  const ctx = callCtx('typescript#node-debugger')
  const scenario = debugScenario()
  const backend = await provider.createBackend(scenario, { ...ctx, log: (level, message) => logs.push(`${level}:${message}`) })
  assert.equal(backend, debug.backend)
  assert.equal(debug.calls.length, 1)
  const mapped = debug.calls[0]
  assert.equal(mapped.root, ROOT)
  assert.equal(mapped.cwd, 'app')
  assert.equal(mapped.platform, process.platform)
  assert.equal(mapped.mode, 'attach')
  assert.deepEqual(mapped.endpoint, { transport: 'tcp', host: '127.0.0.1', port: 9229 })
  assert.equal(typeof mapped.log, 'function')
  mapped.log('probe log')
  assert.ok(logs.includes('debug:probe log'), 'v1 log 回调转到 v2 ctx.log(debug, …)')

  assert.deepEqual(v2.nodeInspectorEndpointOf(debugScenario()), { transport: 'tcp', host: '127.0.0.1', port: 9229 })
  assert.deepEqual(
    v2.nodeInspectorEndpointOf(debugScenario({ request: { kind: 'attach', args: ['--inspect=0.0.0.0:9230'] } })),
    { transport: 'tcp', port: 9230 },
    '通配监听地址省略 host（回环默认）',
  )
  assert.deepEqual(
    v2.nodeInspectorEndpointOf(debugScenario({ request: { kind: 'attach', args: ['--inspect-brk'] } })),
    { transport: 'tcp', port: 9229 },
    '只带 --inspect-brk 时用 Node 默认端口',
  )
  assert.deepEqual(
    v2.nodeInspectorEndpointOf(debugScenario({ request: { kind: 'attach', args: [], env: { NODE_OPTIONS: '--inspect=127.0.0.1:9240' } } })),
    { transport: 'tcp', host: '127.0.0.1', port: 9240 },
  )
  assert.equal(
    v2.nodeInspectorEndpointOf(debugScenario({ request: { kind: 'attach', args: ['--inspect-port=0'] } })),
    undefined,
    '随机端口不可知，不猜',
  )

  // 缺 inspector 端点 → 不可用（undefined + 可读日志），不调用 runtime（不会去连 CDP）。
  const skipped = await provider.createBackend(
    debugScenario({ id: 'no-endpoint', request: { kind: 'attach', args: ['src/main.ts'] } }),
    { ...ctx, log: (level, message) => logs.push(`${level}:${message}`) },
  )
  assert.equal(skipped, undefined)
  assert.equal(debug.calls.length, 1)
  assert.ok(logs.some((line) => line.includes('inspector endpoint')))
  assert.equal(await provider.createBackend(debugScenario({ targetKind: 'browser', target: { kind: 'browser' } }), ctx), undefined)
  registration.dispose()
})

test('★ resolveDebugExecution：typescript / javascript + process 选中 typescript#node-debugger；返回注入后端的同一对象；缺端点给 debug/unavailable', async () => {
  const platform = new LanguagePlatform()
  const { registration, debug } = registerWith(platform)
  for (const languageId of ['javascript', 'typescript']) {
    const result = await resolveDebugExecution(platform, {
      root: ROOT,
      scenario: debugScenario({ languageId }),
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.kind, 'backend')
    assert.equal(result.providerId, 'typescript#node-debugger')
    assert.equal(result.backend, debug.backend)
  }
  assert.equal(debug.calls.length, 2)
  assert.equal(debug.calls[0].languageId, undefined, 'v1 DebugAdapterResolveContext 没有 languageId')
  assert.equal(debug.calls[0].root, ROOT)

  const unavailable = await resolveDebugExecution(platform, {
    root: ROOT,
    scenario: debugScenario({ id: 'no-endpoint', request: { kind: 'attach', args: ['src/main.ts'] } }),
  })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.failure.domain, 'debug')
  assert.equal(unavailable.failure.code, 'unavailable')
  assert.equal(unavailable.failure.providerId, 'typescript#node-debugger')
  assert.match(unavailable.failure.message, /no-endpoint/)
  assert.match(unavailable.failure.logTail ?? '', /inspector endpoint/)
  registration.dispose()
})

test('★ language-server provider：不可用返回 undefined、手动模式映射启动规格、inspect/settingsFor', async () => {
  const platform = new LanguagePlatform()
  const { registration } = registerWith(platform)
  const provider = platform.provider('typescript#language-server')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'language-server')
  assert.equal(provider.id, 'typescript#language-server')
  assert.deepEqual(provider.languages, ['javascript', 'typescript'])
  assert.deepEqual(provider.features, v2.TYPESCRIPT_LANGUAGE_SERVER_FEATURES)

  const unavailable = await provider.resolveServer(resolveCtx())
  assert.equal(unavailable, undefined)
  const inspection = await provider.inspect(resolveCtx())
  assert.equal(inspection.available, false)
  assert.equal(typeof inspection.reason, 'string')
  assert.equal(typeof (await provider.settingsFor(resolveCtx())), 'object')
  assert.deepEqual(await provider.sourceRoots(resolveCtx()), [])
  registration.dispose()

  const platform2 = new LanguagePlatform()
  const fs = probeFsOf()
  const host = hostOf(fs, manualSettings('/fake/tls', '/fake/ts/lib'))
  const registered = registerWith(platform2, { fs, host })
  const server = platform2.provider('typescript#language-server')?.implementation
  const spec = await server.resolveServer(resolveCtx())
  assert.notEqual(spec, undefined)
  assert.equal(spec.command, '/fake/tls')
  assert.deepEqual(spec.args, ['--stdio', '--log-level', '2'])
  assert.equal(spec.transport, 'stdio')
  assert.equal(spec.initializationOptions.tsserver.path, '/fake/ts/lib/tsserver.js')
  assert.equal(spec.initializationOptions.disableAutomaticTypingAcquisition, true)
  assert.equal(typeof spec.settings, 'object')
  assert.equal('options' in spec, false, 'v1 插件私有 options 不迁到 v2 启动规格')
  assert.equal('clientCapabilities' in spec, false, 'v1 客户端能力覆盖不迁到 v2 启动规格')

  const available = await server.inspect(resolveCtx())
  assert.equal(available.available, true)
  assert.equal(available.source, 'configured')
  const settings = await server.settingsFor(resolveCtx())
  assert.equal(typeof settings, 'object')
  registered.registration.dispose()
})

test('★ run provider：typescript 模板、tsx argv、失败路径不抛', async () => {
  const platform = new LanguagePlatform()
  const fs = probeFsOf({ [`${ROOT}/node_modules/.bin/tsx`]: '#!/usr/bin/env node\n' })
  const { registration } = registerWith(platform, { fs })
  const provider = platform.provider('typescript#run')?.implementation
  assert.notEqual(provider, undefined)
  assert.equal(provider.role, 'run')
  assert.deepEqual(provider.capabilities, ['templates', 'resolveArgv'])

  const templates = await provider.templates({ root: ROOT, languageId: 'typescript' }, callCtx('typescript#run'))
  assert.deepEqual(templates, [
    {
      id: 'typescript',
      label: 'TypeScript',
      via: 'typescript',
      toolchainKind: 'node',
      argvAtLaunch: true,
    },
  ])

  const resolved = await provider.resolveArgv(
    {
      root: ROOT,
      templateId: 'typescript',
      config: { anchor: { file: 'src/main.ts', line: 1 }, cwd: '', programArgs: ['--watch'] },
      toolchain: { path: '/usr/bin/node' },
      platform: 'linux',
    },
    callCtx('typescript#run'),
  )
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.argv, [`${ROOT}/node_modules/.bin/tsx`, 'src/main.ts', '--watch'])
  assert.equal(resolved.cwd, '')
  assert.match(resolved.display, /tsx src\/main\.ts --watch/u)

  const noFile = await provider.resolveArgv(
    {
      root: ROOT,
      templateId: 'typescript',
      config: { cwd: '' },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('typescript#run'),
  )
  assert.equal(noFile.ok, false)
  assert.match(noFile.reason, /no source file/u)

  const jsFile = await provider.resolveArgv(
    {
      root: ROOT,
      templateId: 'typescript',
      config: { anchor: { file: 'src/main.js' }, cwd: '' },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('typescript#run'),
  )
  assert.equal(jsFile.ok, false)
  assert.match(jsFile.reason, /not a TypeScript source file/u)

  const unknown = await provider.resolveArgv(
    {
      root: ROOT,
      templateId: 'node',
      config: { anchor: { file: 'src/main.ts' } },
      toolchain: {},
      platform: 'linux',
    },
    callCtx('typescript#run'),
  )
  assert.equal(unknown.ok, false)
  assert.equal(unknown.kind, 'configuration')
  assert.match(unknown.reason, /not provided by the TypeScript package/u)
  registration.dispose()
})

test('★ 入口接线：域注册 + 锚点注册 + 平台存在时注册 v2；卸载/缺席行为', async () => {
  const { RunAnchorRegistry } = await import('@zhangzhian/dsh-ide-shared/run-anchor')
  const entry = await import(`${LIB}/index.js`)
  assert.deepEqual(entry.inject, ['devtoolsRunAnchors', 'devtoolsRunDomain'])
  assert.equal(entry.name, 'dsh-ide-lang-typescript')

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
  assert.equal(platform.manifestOf('typescript')?.id, 'typescript')
  assert.deepEqual(platform.reconcile('typescript'), { ok: true, issues: [] })
  assert.deepEqual(platform.languages().map((language) => language.id), ['javascript', 'typescript'])
  // 运行领域注册：typescript 模板 + via；没有 v1 preparations。
  assert.equal(domainEntries.length, 1)
  assert.equal(domainEntries[0].id, 'lang-typescript')
  assert.deepEqual(domainEntries[0].runTypes.map((runType) => runType.id), ['typescript'])
  assert.deepEqual(domainEntries[0].vias.map((via) => via.id), ['typescript'])
  assert.equal(domainEntries[0].preparations, undefined)
  // 运行锚点仍登记在独立锚点面。
  assert.equal(anchors.anchorFor('src/main.ts', 'typescript')?.want, 'typescript')
  assert.equal(anchors.anchorFor('src/main.js', 'typescript'), undefined)

  for (const dispose of [...disposers].reverse()) dispose?.()
  assert.equal(platform.manifestOf('typescript'), undefined)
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
  assert.notEqual(quietAnchors.anchorFor('src/main.ts', 'typescript'), undefined)
})
