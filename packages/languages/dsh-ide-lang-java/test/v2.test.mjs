/**
 * Java 包 v2（W5）：manifest 对账、语言/feature/角色解析、语言服务 / 调试 / 运行
 * 适配层的形状与解析结果。不要求真实 jdtls / JDK。
 *
 * 正常情况下导入 `../lib/v2/index.js` 与 `../dsh-pack.json`；本地临时编译验证时可用
 * `DSH_W5_LIB_ROOT` 指向临时编译输出（默认仍是 `../lib/`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'

const LIB_ROOT = new URL(process.env.DSH_W5_LIB_ROOT ?? '../lib/', import.meta.url)
const PACK_JSON = new URL(process.env.DSH_W5_PACK_JSON ?? '../dsh-pack.json', import.meta.url)

const { LanguagePlatform } = await import(
  '../../../base/dsh-ide-languages/lib/host/kernel.js'
)
const sharedV2 = await import('@zhangzhian/dsh-ide-shared/language-v2')
const { resolveDebugExecution } = await import(
  '../../../base/dsh-ide-languages/lib/host/debug-backend.js'
)
const javaV2 = await import(new URL('v2/index.js', LIB_ROOT))
const changeSignature = await import(new URL('v2/change-signature.js', LIB_ROOT))
const { apply } = await import(new URL('index.js', LIB_ROOT))
const {
  JAVA_LANGUAGE_DESCRIPTOR,
  JAVA_EDITOR_CONTRIBUTION,
  registerJavaEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import(
  '../../../base/dsh-ide-languages/lib/client/registry.js'
)

const SERVER_CAPABILITIES = [
  'definition',
  'declaration',
  'typeDefinition',
  'references',
  'implementation',
  'hover',
  'completion',
  'documentSymbols',
  'workspaceSymbols',
  'diagnostics',
  'rename',
  'codeActions',
  'callHierarchyPrepare',
  'callHierarchyIncomingCalls',
  'callHierarchyOutgoingCalls',
  'typeHierarchyPrepare',
  'typeHierarchySupertypes',
  'typeHierarchySubtypes',
]

const RUNTIME = {
  resolveServer: async () => undefined,
  inspect: async () => ({ available: false }),
  editor: {},
}

/** 假的语言服务定义（覆盖 v1 定义上本包 v2 适配层会读到的全部字段）。 */
function fakeService(overrides = {}) {
  return {
    id: 'java',
    label: 'Java',
    languageIds: ['java'],
    capabilities: SERVER_CAPABILITIES,
    async resolveServer() {
      return {
        command: '/fake/jdk/bin/java',
        args: ['-jar', '/fake/jdtls.jar'],
        env: { JAVA_HOME: '/fake/jdk' },
        initializationOptions: { extendedClientCapabilities: { classFileContentsSupport: true } },
        settings: { java: { enabled: true } },
        languageIdMap: { java: 'java' },
      }
    },
    async inspect() {
      return { available: true, version: '1.54.0', source: 'managed' }
    },
    async settingsFor() {
      return { java: { enabled: true } }
    },
    async recoverStartupFailure() {
      return false
    },
    async sourceRoots() {
      return [{ path: '/fake/jdk', kind: 'toolchain', label: 'JDK' }]
    },
    artifacts: [
      {
        id: 'server',
        role: 'server',
        label: 'jdtls',
        labelKey: 'languageService.java.artifact.server.label',
        auto: {
          kind: 'managed',
          install: { kind: 'artifact', verification: 'sha256', candidates: async () => [] },
        },
        async inspect() {
          return {
            available: true,
            path: '/fake/jdtls',
            version: '1.54.0',
            source: 'managed',
          }
        },
      },
      {
        id: 'jdk',
        role: 'runtime',
        label: 'JDK runtime',
        labelKey: 'languageService.java.artifact.jdk.label',
        auto: {
          kind: 'managed',
          install: { kind: 'artifact', verification: 'sha256', candidates: async () => [] },
        },
        async inspect() {
          return { available: false, reason: 'missing JDK runtime', source: 'missing' }
        },
      },
    ],
    ...overrides,
  }
}

/** 一个注册 Java v2 的临时平台。 */
function fresh(options = {}) {
  const platform = new LanguagePlatform()
  const dispose = javaV2.registerJavaV2(platform, {
    service: fakeService(),
    runtime: RUNTIME,
    ...options,
  })
  return { platform, dispose }
}

/** 调 provider 方法的最小调用上下文。 */
function callContext(providerId, logs = []) {
  return {
    root: '/w',
    languageId: 'java',
    providerId,
    signal: new AbortController().signal,
    log: (level, message) => logs.push(`${level}:${message}`),
  }
}

test('manifest：dsh-pack.json 与 TS 常量一致，validateManifest 通过', () => {
  const file = JSON.parse(readFileSync(PACK_JSON, 'utf8'))
  assert.deepEqual(file, javaV2.JAVA_V2_MANIFEST)
  const result = sharedV2.validateManifest(file)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues))
  assert.equal(file.id, 'java')
  assert.equal(file.schemaVersion, 1)
  assert.deepEqual(file.languages, [{ id: 'java', name: 'Java', extensions: ['.java'] }])
  assert.deepEqual(file.editor, [
    { id: 'java-editor', languageId: 'java', syntax: true, snippets: ['snippets/java.json'] },
  ])
  assert.deepEqual(
    file.providers.map((provider) => `${provider.role}:${provider.id}`),
    ['language-server:jdtls', 'debug-adapter:jdi', 'debug-locator:locator', 'run:run', 'test:test'],
  )
  const testProvider = file.providers.find((provider) => provider.id === 'test')
  assert.equal(testProvider.role, 'test')
  assert.equal(testProvider.name, 'Java tests')
  assert.equal(testProvider.scope, 'language')
  assert.deepEqual(testProvider.languages, ['java'])
  assert.deepEqual(testProvider.capabilities, ['discover', 'run', 'rerunFailed'])
  assert.equal(testProvider.availability, 'auto')
  assert.equal(testProvider.settingsSchema, 'settings/test.schema.json')
  const server = file.providers.find((provider) => provider.id === 'jdtls')
  assert.deepEqual(
    server.features.map((feature) => feature.id),
    SERVER_CAPABILITIES,
    'language-server features 逐项映射 v1 LanguageServiceDefinition 的 11 个能力位',
  )
  assert.ok(
    file.providers.every((provider) => provider.role !== 'toolchain' && provider.role !== 'build'),
    'Java 包没有自己的 ToolchainSpec / BuildToolContribution，不虚报',
  )
  const adapter = file.providers.find((provider) => provider.id === 'jdi')
  assert.deepEqual(adapter.targetKinds, ['process'])
  assert.deepEqual([...adapter.capabilities].sort(), ['attach', 'evaluate', 'hotSwap'])
})

test('manifest language/editor match W5 editor contribution and client registry reconciles', () => {
  const file = JSON.parse(readFileSync(PACK_JSON, 'utf8'))
  assert.deepEqual(sharedV2.languageDescriptorOf(file.languages[0]), JAVA_LANGUAGE_DESCRIPTOR)

  const editor = file.editor[0]
  assert.equal(editor.id, JAVA_EDITOR_CONTRIBUTION.id)
  assert.equal(editor.languageId, JAVA_EDITOR_CONTRIBUTION.languageId)
  assert.deepEqual(editor.snippets, [...(JAVA_EDITOR_CONTRIBUTION.snippets ?? [])])
  assert.equal(editor.syntax, JAVA_EDITOR_CONTRIBUTION.syntax !== undefined)

  const pure = sharedV2.reconcileEditorManifest(file, [
    { id: JAVA_EDITOR_CONTRIBUTION.id, languageId: JAVA_EDITOR_CONTRIBUTION.languageId },
  ])
  assert.equal(pure.ok, true, JSON.stringify(pure.issues))

  const registry = new EditorLanguageRegistry()
  const dispose = registerJavaEditorLanguage(registry)
  try {
    const reconciliation = registry.reconcileManifest(file)
    assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation.issues))
    assert.equal(registry.get('java')?.id, 'java-editor')
    assert.deepEqual(registry.snippetsOf('java'), ['snippets/java.json'])
  } finally {
    dispose()
  }
})

test('registerJavaV2：manifest 对账 ok，语言解析 Foo.java → java，注销干净', () => {
  const { platform, dispose } = fresh()
  const reconciliation = platform.reconcile('java')
  assert.equal(
    reconciliation.ok,
    true,
    reconciliation.issues.map((issue) => `${issue.path}:${issue.code}:${issue.message}`).join('; '),
  )
  assert.equal(platform.languageOf('src/main/java/Foo.java'), 'java')
  assert.equal(platform.languageOf('src/main/java/Foo.kt'), undefined)
  assert.equal(platform.providers().filter((entry) => entry.packId === 'java').length, 5)

  dispose()
  dispose()
  assert.equal(platform.languages().length, 0)
  assert.equal(platform.providers().filter((entry) => entry.packId === 'java').length, 0)
  assert.equal(platform.manifestOf('java'), undefined)
  assert.equal(platform.reconcile('java').ok, false)
})

test('feature 解析：11 个 feature 命中 java#jdtls，未声明 feature 无候选', () => {
  const { platform, dispose } = fresh()
  for (const feature of SERVER_CAPABILITIES) {
    assert.deepEqual(
      platform.resolveFeatureProviders(feature, 1, 'java'),
      ['java#jdtls'],
      `feature ${feature} 应解析到 java#jdtls`,
    )
  }
  assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, 'java'), [])
  dispose()
})

test('角色解析：run / debug-adapter / debug-locator 命中，默认适配器唯一选中', () => {
  const { platform, dispose } = fresh()
  assert.deepEqual(platform.resolveRoleProviders('run', { languageId: 'java' }), ['java#run'])
  assert.deepEqual(platform.resolveRoleProviders('run', { capability: 'templates' }), ['java#run'])
  assert.deepEqual(
    platform.resolveRoleProviders('debug-locator', { languageId: 'java' }),
    ['java#locator'],
  )
  assert.deepEqual(
    platform.resolveRoleProviders('debug-adapter', { languageId: 'java', targetKind: 'process' }),
    ['java#jdi'],
  )
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'java' }), ['java#test'])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'java', capability: 'discover' }), ['java#test'])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'java', capability: 'run' }), ['java#test'])
  assert.deepEqual(platform.resolveRoleProviders('test', { languageId: 'java', capability: 'rerunFailed' }), ['java#test'])
  assert.deepEqual(platform.resolveRoleProviders('build'), [])
  assert.deepEqual(platform.resolveRoleProviders('toolchain'), [])

  const selection = platform.selectDebugAdapter('java', 'process')
  assert.equal(selection.kind, 'selected')
  assert.equal(selection.provider.id, 'java#jdi')
  assert.equal(selection.reason, 'only')
  assert.equal(platform.selectDebugAdapter('java', 'browser').kind, 'none')
  dispose()
})

test('language-server：resolveServer / inspect / settingsFor / artifacts 包装 v1 定义', async () => {
  const { platform, dispose } = fresh()
  const provider = platform.provider('java#jdtls').implementation
  const ctx = {
    ...callContext('java#jdtls'),
    platform: 'linux',
    env: { HOME: '/home/u' },
    settings: {},
  }
  const spec = await provider.resolveServer(ctx)
  assert.equal(spec.command, '/fake/jdk/bin/java')
  assert.deepEqual(spec.args, ['-jar', '/fake/jdtls.jar'])
  assert.equal(spec.transport, 'stdio')
  assert.deepEqual(spec.env, { JAVA_HOME: '/fake/jdk' })
  assert.deepEqual(spec.initializationOptions, {
    extendedClientCapabilities: { classFileContentsSupport: true },
  })
  assert.deepEqual(spec.settings, { java: { enabled: true } })
  assert.deepEqual(spec.languageIdMap, { java: 'java' })
  assert.equal(spec.artifacts.length, 2)
  const serverArtifact = spec.artifacts.find((artifact) => artifact.id === 'server')
  assert.equal(serverArtifact.auto.kind, 'managed')
  assert.equal(serverArtifact.auto.install.kind, 'artifact')
  assert.equal(serverArtifact.auto.install.metadata.legacyInstallPlan.verification, 'sha256')
  assert.deepEqual(await serverArtifact.inspect(ctx), {
    present: true,
    version: '1.54.0',
    path: '/fake/jdtls',
  })
  const jdkArtifact = spec.artifacts.find((artifact) => artifact.id === 'jdk')
  assert.deepEqual(await jdkArtifact.inspect(ctx), { present: false, reason: 'missing JDK runtime' })

  assert.deepEqual(await provider.inspect(ctx), {
    available: true,
    version: '1.54.0',
    source: 'managed',
  })
  assert.deepEqual(await provider.settingsFor(ctx), { java: { enabled: true } })
  assert.deepEqual(await provider.sourceRoots(ctx), [
    { path: '/fake/jdk', kind: 'toolchain', label: 'JDK' },
  ])
  assert.equal(
    await provider.recoverStartupFailure({
      ...ctx,
      failure: { providerId: 'java#jdtls', domain: 'lsp', code: 'timeout', message: 'init timeout' },
    }),
    false,
  )
  dispose()
})

test('language-server：服务不可用时 resolveServer 返回 undefined，inspect 可读降级不抛', async () => {
  const provider = javaV2.createJavaLanguageServerProvider(
    fakeService({
      async resolveServer() {
        return undefined
      },
      async inspect() {
        return { available: false, reason: 'not-installed' }
      },
    }),
  )
  const ctx = {
    ...callContext(provider.id),
    platform: 'linux',
    env: {},
    settings: {},
  }
  assert.equal(await provider.resolveServer(ctx), undefined)
  assert.deepEqual(await provider.inspect(ctx), { available: false, reason: 'not-installed' })

  const missing = javaV2.createJavaLanguageServerProvider(undefined)
  assert.equal(await missing.resolveServer(ctx), undefined)
  assert.equal((await missing.inspect(ctx)).available, false)
})

test('debug-adapter：内置 JDI 同进程 createBackend；scenario 映射 v1 上下文、注入工厂被调用、缺工厂/缺 JDWP 端点不可用', async () => {
  const calls = []
  const backend = { dispose() {} }
  const adapter = javaV2.createJavaDebugAdapterProvider({
    createBackend: async (context) => {
      calls.push(context)
      return backend
    },
  })
  assert.deepEqual(adapter.targetKinds, ['process'])
  assert.deepEqual([...adapter.capabilities].sort(), ['attach', 'evaluate', 'hotSwap'])
  assert.equal(adapter.resolveAdapter, undefined, 'v1 JDI 只有同进程后端，不假装外部 DAP')
  const logs = []
  const ctx = callContext('java#jdi', logs)
  const scenario = {
    id: 's',
    label: 'S',
    languageId: 'java',
    targetKind: 'process',
    request: { kind: 'attach', args: ['--jdwp-port=5005'] },
    target: { kind: 'process', cwd: 'app' },
  }
  const created = await adapter.createBackend(scenario, ctx)
  assert.equal(created, backend)
  assert.equal(calls.length, 1)
  const mapped = calls[0]
  assert.equal(mapped.root, '/w')
  assert.equal(mapped.cwd, 'app')
  assert.equal(mapped.platform, process.platform)
  assert.equal(mapped.mode, 'attach')
  assert.deepEqual(mapped.endpoint, { transport: 'tcp', port: 5005 })
  assert.equal(typeof mapped.log, 'function')
  mapped.log('from injected jdi factory')
  assert.ok(logs.includes('debug:from injected jdi factory'), 'v1 log 回调转到 v2 ctx.log(debug, …)')

  const addressScenario = {
    ...scenario,
    request: {
      kind: 'attach',
      args: ['-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5006'],
    },
  }
  await adapter.createBackend(addressScenario, ctx)
  assert.deepEqual(calls.at(-1).endpoint, { transport: 'tcp', port: 5006 })

  await adapter.createBackend(
    {
      ...scenario,
      request: { kind: 'attach', args: [], env: { JAVA_TOOL_OPTIONS: '-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5007' } },
    },
    ctx,
  )
  assert.deepEqual(calls.at(-1).endpoint, { transport: 'tcp', port: 5007 })
  assert.deepEqual(javaV2.javaJdwpEndpointOf(scenario), { transport: 'tcp', port: 5005 })
  assert.equal(javaV2.javaJdwpEndpointOf({ ...scenario, request: { kind: 'attach', args: [] } }), undefined)

  // 缺端口 → undefined + 可读日志，工厂不被调用。
  const before = calls.length
  const skipped = await adapter.createBackend(
    { ...scenario, request: { kind: 'attach', args: [] } },
    { ...ctx, log: (level, message) => logs.push(`${level}:${message}`) },
  )
  assert.equal(skipped, undefined)
  assert.equal(calls.length, before)
  assert.ok(logs.some((line) => line.includes('JDWP endpoint')))
  // 语言 / 目标不匹配直接调用 → undefined。
  assert.equal(await adapter.createBackend({ ...scenario, targetKind: 'browser', target: { kind: 'browser' } }, ctx), undefined)

  // 缺工厂（真实入口在宿主没提供 devtoolsJvmDebugBackend 时）→ undefined + 可读日志。
  const unwired = javaV2.createJavaDebugAdapterProvider()
  const unwiredLogs = []
  assert.equal(
    await unwired.createBackend(scenario, { ...ctx, log: (level, message) => unwiredLogs.push(`${level}:${message}`) }),
    undefined,
  )
  assert.ok(unwiredLogs.some((line) => line.includes('debugBackend')), '缺工厂给出接线提示')
})

test('resolveDebugExecution：java + process 选中 java#jdi；注入工厂返回 backend；缺工厂 / 缺端口 / 无适配器给可读 failure', async () => {
  const backend = { dispose() {} }
  const seen = []
  const withFactory = fresh({
    debugBackend: async (context) => {
      seen.push(context)
      return backend
    },
  })
  const scenario = {
    id: 'java-main',
    label: 'Debug Main',
    languageId: 'java',
    targetKind: 'process',
    request: { kind: 'attach', args: ['--jdwp-port=5005'] },
    target: { kind: 'process' },
  }
  const selected = withFactory.platform.selectDebugAdapter('java', 'process')
  assert.equal(selected.kind, 'selected')
  assert.equal(selected.provider.id, 'java#jdi')
  const result = await resolveDebugExecution(withFactory.platform, { root: '/w', scenario })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.kind, 'backend')
  assert.equal(result.providerId, 'java#jdi')
  assert.equal(result.backend, backend)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].root, '/w')
  assert.deepEqual(seen[0].endpoint, { transport: 'tcp', port: 5005 })
  withFactory.dispose()

  // 有工厂但场景缺 JDWP 端点 → debug/unavailable（带日志尾）。
  const noEndpoint = fresh({ debugBackend: async () => backend })
  const unavailable = await resolveDebugExecution(noEndpoint.platform, {
    root: '/w',
    scenario: { ...scenario, request: { kind: 'attach', args: [] } },
  })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.failure.domain, 'debug')
  assert.equal(unavailable.failure.code, 'unavailable')
  assert.equal(unavailable.failure.providerId, 'java#jdi')
  assert.match(unavailable.failure.logTail ?? '', /JDWP endpoint/u)
  noEndpoint.dispose()

  // 入口没注入工厂（有效接线未完成 / 旧宿主）→ debug/unavailable，日志说明原因。
  const unwired = fresh()
  const noFactory = await resolveDebugExecution(unwired.platform, { root: '/w', scenario })
  assert.equal(noFactory.ok, false)
  assert.equal(noFactory.failure.domain, 'debug')
  assert.equal(noFactory.failure.code, 'unavailable')
  assert.equal(noFactory.failure.providerId, 'java#jdi')
  assert.match(noFactory.failure.logTail ?? '', /debugBackend/u)
  unwired.dispose()

  // 其它语言没有 Java 适配器 → resolution/not-found，不清候选。
  const other = fresh({ debugBackend: async () => backend })
  const absent = await resolveDebugExecution(other.platform, {
    root: '/w',
    scenario: { ...scenario, languageId: 'other' },
  })
  assert.equal(absent.ok, false)
  assert.equal(absent.failure.domain, 'resolution')
  assert.equal(absent.failure.code, 'not-found')
  other.dispose()
})

test('debug-locator：run-config / build-task / test-item 生成合法 launch 场景', async () => {
  const locator = javaV2.createJavaDebugLocatorProvider()
  const ctx = callContext('java#locator')
  const run = await locator.locate(
    { source: { kind: 'run-config', id: 'main', languageId: 'java' } },
    ctx,
  )
  assert.equal(run.length, 1)
  assert.equal(run[0].id, 'java:run-config:main')
  assert.equal(run[0].languageId, 'java')
  assert.equal(run[0].targetKind, 'process')
  assert.deepEqual(run[0].request, { kind: 'launch' })
  assert.deepEqual(run[0].prelaunch, { kind: 'run', id: 'main' })
  assert.deepEqual(run[0].target, { kind: 'process' })
  assert.equal('adapter' in run[0], false, '未显式指定适配器，由核心按选择规则解析')

  const build = await locator.locate(
    { source: { kind: 'build-task', id: 'compile', languageId: 'java' } },
    ctx,
  )
  assert.deepEqual(build[0].prelaunch, { kind: 'build', id: 'compile' })
  const testItem = await locator.locate(
    { source: { kind: 'test-item', id: 'Suite.test', languageId: 'java' } },
    ctx,
  )
  assert.deepEqual(testItem[0].prelaunch, { kind: 'test', id: 'Suite.test' })
  assert.deepEqual(
    await locator.locate(
      { source: { kind: 'run-config', id: 'main', languageId: 'python' } },
      ctx,
    ),
    [],
  )
})

test('run：模板映射 v1 runTypes；单文件 resolveArgv 复用 v1（含 JDWP）；spring-boot 给可读失败', async () => {
  const { platform, dispose } = fresh()
  const provider = platform.provider('java#run').implementation
  const ctx = callContext('java#run')
  const templates = await provider.templates({ root: '/w', languageId: 'java' }, ctx)
  assert.deepEqual(
    templates.map((template) => template.id).sort(),
    ['java-application', 'spring-boot'],
  )
  const application = templates.find((template) => template.id === 'java-application')
  const spring = templates.find((template) => template.id === 'spring-boot')
  assert.equal(application.via, 'java')
  assert.equal(application.debuggable, true)
  assert.equal(spring.via, 'java')
  assert.equal(spring.toolchainKind, 'jdk')
  assert.deepEqual(spring.configSchema, {
    version: 1,
    fields: [
      { id: 'programArgs', section: 'basic', order: 40 },
      { id: 'vmArgs' },
      { id: 'port' },
    ],
  })

  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
  const config = {
    anchor: { file: 'package.json' },
    programArgs: ['--arg'],
    vmArgs: ['-Xmx64m'],
    run: { via: 'source', argv: [], display: 'java package.json' },
  }
  const resolved = await provider.resolveArgv(
    {
      root,
      templateId: 'java-application',
      config,
      toolchain: { runtime: '/fake/bin/java' },
      platform: 'linux',
      mode: 'run',
    },
    ctx,
  )
  assert.equal(resolved.ok, true, resolved.ok ? '' : resolved.reason)
  assert.equal(resolved.argv[0], '/fake/bin/java')
  assert.ok(resolved.argv.includes(`${root}/package.json`))
  assert.ok(resolved.argv.includes('--arg'))
  assert.ok(resolved.argv.includes('-Xmx64m'))

  const debug = await provider.resolveArgv(
    {
      root,
      templateId: 'java-application',
      config,
      toolchain: { runtime: '/fake/bin/java' },
      platform: 'linux',
      mode: 'debug',
      debugPort: 5005,
    },
    ctx,
  )
  assert.equal(debug.ok, true, debug.ok ? '' : debug.reason)
  assert.ok(
    debug.argv.some((arg) => arg.startsWith('-agentlib:jdwp=') && arg.includes('5005')),
    'debug 模式复用 v1 resolveArgv 的 JDWP 参数',
  )

  const explicit = await provider.resolveArgv(
    {
      root,
      templateId: 'java-application',
      config: {
        run: { via: 'source', argv: ['/custom/java', 'Main.java'], display: 'custom java' },
      },
      toolchain: { runtime: '/fake/bin/java' },
      platform: 'linux',
    },
    ctx,
  )
  assert.deepEqual(explicit, {
    ok: true,
    argv: ['/custom/java', 'Main.java'],
    display: 'custom java',
  })

  const failure = await provider.resolveArgv(
    {
      root,
      templateId: 'spring-boot',
      config: {},
      toolchain: {},
      platform: 'linux',
    },
    ctx,
  )
  assert.equal(failure.ok, false)
  assert.equal(failure.kind, 'configuration')
  assert.match(failure.reason, /spring-boot/u)

  const missing = await provider.resolveArgv(
    { root, templateId: 'no-such-template', config: {}, platform: 'linux' },
    ctx,
  )
  assert.equal(missing.ok, false)
  assert.equal(missing.kind, 'configuration')
  dispose()
})

test('run：prepare 复用 v1 preparations（needed/run、initialLog/ms、失败映射）', async () => {
  const ctx = callContext('java#run')
  const okContributor = {
    id: 'java',
    runTypes: [],
    preparations: [
      {
        id: 'test-prep',
        label: 'Test prepare',
        runTypes: ['java-application'],
        needed: async () => true,
        run: async () => ({ ok: true, initialLog: 'prepared', ms: 7 }),
      },
    ],
  }
  const provider = javaV2.createJavaRunProvider(okContributor)
  assert.deepEqual(
    await provider.prepare(
      { root: '/w', templateId: 'java-application', config: { module: '' }, env: {} },
      ctx,
    ),
    { ok: true, initialLog: 'prepared', ms: 7 },
  )
  assert.deepEqual(
    await provider.prepare(
      { root: '/w', templateId: 'spring-boot', config: {}, env: {} },
      ctx,
    ),
    { ok: true },
    '没有匹配的 preparation 时安静成功',
  )

  const failing = javaV2.createJavaRunProvider({
    id: 'java',
    runTypes: [],
    preparations: [
      {
        id: 'test-prep',
        label: 'Test prepare',
        runTypes: ['java-application'],
        needed: async () => true,
        run: async () => ({
          ok: false,
          reason: 'compile failed',
          failure: {
            phase: 'before-launch',
            code: 'compile-failed',
            message: 'compile failed',
            logTail: ['line 1', 'line 2'],
          },
        }),
      },
    ],
  })
  const failed = await failing.prepare(
    { root: '/w', templateId: 'java-application', config: {}, env: {} },
    ctx,
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'compile failed')
  assert.equal(failed.failure.domain, 'run')
  assert.equal(failed.failure.code, 'compile-failed')
  assert.equal(failed.failure.logTail, 'line 1\nline 2')
})

test('入口接线（v2-only）：平台缺席不抛；run domain / anchors 注册；平台存在时注册 v2 且无 v1 服务', async () => {
  const makeLogger = () => {
    const logger = () => ({ info() {}, warn() {}, debug() {}, error() {} })
    logger.exporter = () => {}
    return logger
  }
  /** 模拟 Cordis ctx（v2-only：只有 run domain / anchors 两个注册面）。 */
  function mockCtx(platform) {
    const registered = { domain: [], anchors: [], provides: [] }
    const disposers = []
    const services = new Map()
    const ctx = {
      logger: makeLogger(),
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      },
      provide(key) {
        registered.provides.push(key)
        return () => {}
      },
      get() {
        return undefined
      },
      devtoolsRunDomain: {
        register(contribution) {
          registered.domain.push(contribution)
          return () => {}
        },
      },
      devtoolsRunAnchors: {
        register(registration) {
          registered.anchors.push(registration)
          return () => {}
        },
      },
      inject(deps, callback) {
        if (platform === undefined) return
        callback({
          get(name) {
            if (name === 'devtoolsLanguagePlatform') return platform
            return services.get(name)
          },
          effect(fn) {
            const dispose = fn()
            if (typeof dispose === 'function') disposers.push(dispose)
            return dispose
          },
        })
      },
    }
    return { ctx, registered, disposers, services }
  }

  const withoutPlatform = mockCtx(undefined)
  assert.doesNotThrow(() => apply(withoutPlatform.ctx))
  assert.equal(withoutPlatform.registered.domain.length, 1, 'run domain 注册一份')
  assert.deepEqual(
    withoutPlatform.registered.domain[0].runTypes.map((entry) => entry.id).sort(),
    ['java-application', 'spring-boot'],
  )
  assert.equal('preparations' in withoutPlatform.registered.domain[0], false)
  assert.equal(withoutPlatform.registered.domain[0].devLoops[0].id, 'jvm')
  assert.equal(withoutPlatform.registered.anchors.length, 1)
  assert.deepEqual(withoutPlatform.registered.provides, [], '不再 provide v1 服务（devtoolsJavaCompat 等）')

  const platform = new LanguagePlatform()
  const withPlatform = mockCtx(platform)
  assert.doesNotThrow(() => apply(withPlatform.ctx))
  assert.equal(withPlatform.registered.domain.length, 1)
  assert.equal(withPlatform.registered.anchors.length, 1)
  assert.deepEqual(withPlatform.registered.provides, [])
  assert.equal(platform.reconcile('java').ok, true)
  assert.equal(platform.providers().filter((entry) => entry.packId === 'java').length, 5)

  /*
   * debug 工厂必须是运行期动态查找：RunsService 可能晚于 Java provider 注册才提供
   * `devtoolsJvmDebugBackend`。不能只在注册回调里读一次，否则 reload 后 java#jdi
   * 永久报 "built-in JDI backend factory is not wired"。
   */
  const jdi = platform
    .providers()
    .find((entry) => entry.descriptor.role === 'debug-adapter' && entry.descriptor.id === 'java#jdi')
  assert.ok(jdi, 'java#jdi provider registered')
  const debugLogs = []
  const debugCtx = {
    root: '/w',
    languageId: 'java',
    providerId: 'java#jdi',
    signal: new AbortController().signal,
    log: (level, message) => debugLogs.push(`${level}:${message}`),
  }
  const scenario = {
    id: 'wiring-late-service',
    label: 'late debug backend service',
    languageId: 'java',
    targetKind: 'process',
    target: { kind: 'process' },
    request: { kind: 'attach', args: ['--jdwp-port=5005'], cwd: '/w' },
  }
  const before = await jdi.implementation.createBackend(scenario, debugCtx)
  assert.equal(before, undefined, '服务尚未提供时返回不可用，不假装可调试')
  assert.ok(
    debugLogs.some((line) => line.includes('devtoolsJvmDebugBackend')),
    '缺服务时给可读诊断',
  )
  let factoryCalls = 0
  withPlatform.services.set('devtoolsJvmDebugBackend', async (context) => {
    factoryCalls += 1
    assert.equal(context.root, '/w')
    return { fakeBackend: true }
  })
  const late = await jdi.implementation.createBackend(scenario, debugCtx)
  assert.deepEqual(late, { fakeBackend: true }, '服务晚到后应被动态查到并使用')
  assert.equal(factoryCalls, 1)
  for (const dispose of withPlatform.disposers) dispose()
})

test('language-server documentProtocols：声明虚拟文档 scheme + 有序内容请求 / 元数据（核心不写具体语言）', () => {
  const provider = javaV2.createJavaLanguageServerProvider(fakeService())
  const protocols = provider.documentProtocols
  assert.equal(Array.isArray(protocols), true)
  assert.equal(protocols.length, 1)
  const protocol = protocols[0]
  assert.equal(protocol.scheme, 'jdt')
  assert.deepEqual(
    protocol.content.map((step) => step.method),
    ['java/classFileContents', 'workspace/textDocumentContent'],
  )
  const uri = 'jdt://contents/java.base/java.lang/String.class'
  assert.deepEqual(protocol.content[0].params(uri), { uri })
  assert.deepEqual(protocol.content[1].params(uri), { uri })
  assert.equal(protocol.content[0].when, undefined, '私有方法总是先尝试')
  assert.equal(protocol.content[1].when({}), false, '服务端没声明 LSP 3.18 内容能力时不尝试降级')
  assert.equal(protocol.content[1].when({ workspace: { textDocumentContent: { schemes: ['file'] } } }), false)
  assert.equal(protocol.content[1].when({ workspace: { textDocumentContent: { schemes: ['jdt'] } } }), true)
  assert.equal(protocol.content[1].when({ workspace: { textDocumentContent: true } }), true)

  assert.equal(protocol.textOf('public final class String {}\n'), 'public final class String {}\n')
  assert.equal(protocol.textOf({ text: 'class S {}\n' }), 'class S {}\n')
  assert.equal(protocol.textOf(['class A {}\n']), 'class A {}\n')
  assert.equal(protocol.textOf(''), undefined)
  assert.equal(protocol.textOf(null), undefined)

  assert.deepEqual(protocol.metaOf(uri), {
    label: 'String',
    detail: 'JDK · java.base',
    origin: 'toolchain',
  })
  assert.deepEqual(protocol.metaOf('jdt://contents/demo-1.0.jar/com/example/A.class'), {
    label: 'A',
    detail: 'demo-1.0',
    origin: 'dependency',
  })
})

// ═══════════════════════════ Java 测试 provider（java#test） ═══════════════════════════

const TEST_PROVIDER_ID = 'java#test'
const { RoleGateway } = await import('../../../base/dsh-ide-languages/lib/host/role-gateway.js')

/** 内存工作区端口（list / readFile / exists / search；测试里可随时改 files）。 */
function makeMemoryWorkspace(initial) {
  const files = new Map(Object.entries(initial))
  const reads = []
  const clean = (uri) =>
    String(uri ?? '')
      .replaceAll('\\', '/')
      .replace(/^\.\//u, '')
      .replace(/^\/+|\/+$/gu, '')
  return {
    files,
    reads,
    port: {
      async list(uri) {
        const base = clean(uri)
        const prefix = base === '' ? '' : `${base}/`
        const seen = new Map()
        for (const path of files.keys()) {
          if (!path.startsWith(prefix)) continue
          const rest = path.slice(prefix.length)
          if (rest === '') continue
          const slash = rest.indexOf('/')
          const name = slash === -1 ? rest : rest.slice(0, slash)
          if (!seen.has(name)) seen.set(name, slash === -1 ? 'file' : 'directory')
        }
        return [...seen.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, kind]) => ({ uri: base === '' ? name : `${base}/${name}`, name, kind }))
      },
      async readFile(uri) {
        reads.push(clean(uri))
        return files.get(clean(uri))
      },
      async exists(uri) {
        const target = clean(uri)
        if (files.has(target)) return true
        return [...files.keys()].some((path) => path.startsWith(`${target}/`))
      },
      async search() {
        return []
      },
    },
  }
}

/** 假 ExecutionPort：记录请求；返回固定结果 / 由 handler 决定。 */
function makeFakeExecution(handler) {
  const requests = []
  return {
    requests,
    port: {
      async exec(request) {
        requests.push(request)
        return typeof handler === 'function' ? await handler(request, requests.length) : handler
      },
      async start() {
        throw new Error('java#test must not call ExecutionPort.start')
      },
    },
  }
}

/** 用真实 LanguagePlatform + registerJavaV2 + RoleGateway 搭一个最小测试环境。 */
function setupJavaTestPlatform({ files = {}, handler, settings, withExecution = true, withWorkspace = true } = {}) {
  const workspace = makeMemoryWorkspace(files)
  const execution = handler === undefined ? undefined : makeFakeExecution(handler)
  const ports = {}
  if (withWorkspace) ports.workspace = workspace.port
  if (withExecution && execution !== undefined) ports.execution = execution.port
  const platform = new LanguagePlatform({ ports })
  const dispose = javaV2.registerJavaV2(platform)
  if (settings !== undefined) platform.setSettings(TEST_PROVIDER_ID, 'global', settings)
  const gateway = new RoleGateway(platform)
  return { platform, gateway, workspace, execution, dispose }
}

const TEST_CALC_SOURCE = `package com.example;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;

class CalcTest {
    @Test
    void passes() {
    }

    @Test
    void fails() {
    }

    @Test
    @Disabled("later")
    void skipped() {
    }

    @ParameterizedTest
    void param(int n) {
    }
}
`

const TEST_SUITE_ID = 'src/test/java/com/example/CalcTest.java#com.example.CalcTest'
const TEST_METHOD_ID = (name) => `${TEST_SUITE_ID}#${name}`

test('test provider：schema / descriptor 与 manifest 一致（settings/test.schema.json）', () => {
  assert.deepEqual(
    JSON.parse(readFileSync(new URL('../settings/test.schema.json', import.meta.url), 'utf8')),
    javaV2.DEFAULT_TEST_SETTINGS_SCHEMA,
  )
  assert.deepEqual(sharedV2.validateSettingsSchema(javaV2.DEFAULT_TEST_SETTINGS_SCHEMA), [])
  assert.equal(javaV2.DEFAULT_TEST_SETTINGS_SCHEMA.additionalProperties, false)
  assert.deepEqual(Object.keys(javaV2.DEFAULT_TEST_SETTINGS_SCHEMA.properties), [
    'mavenCommand',
    'gradleCommand',
    'jdkPath',
    'buildTool',
    'extraArgs',
    'offline',
    'timeoutMs',
  ])
  const props = javaV2.DEFAULT_TEST_SETTINGS_SCHEMA.properties
  assert.deepEqual(props.buildTool.enum, ['auto', 'maven', 'gradle'])
  assert.equal(props.offline.default, false)
  assert.deepEqual(props.extraArgs.default, [])
  assert.equal(props.timeoutMs.default, 300_000)

  const provider = javaV2.createJavaTestProvider()
  assert.equal(provider.id, 'java#test')
  assert.equal(provider.role, 'test')
  assert.equal(provider.name, 'Java tests')
  assert.equal(provider.scope, 'language')
  assert.deepEqual(provider.languages, ['java'])
  assert.deepEqual(provider.capabilities, ['discover', 'run', 'rerunFailed'])
  assert.equal(provider.availability, 'auto')
  assert.equal(Object.hasOwn(provider, 'priority'), false)
  assert.equal(sharedV2.providerDescriptorProblem(provider), undefined)
  assert.equal(sharedV2.providerMatchesManifest(javaV2.JAVA_V2_MANIFEST, provider), undefined)
  assert.equal(javaV2.JAVA_V2_MANIFEST.providers.some((entry) => entry.id === 'test' && entry.role === 'test'), true)
  const custom = javaV2.createJavaTestProvider({ packId: 'custom' })
  assert.equal(custom.id, 'custom#test')
  assert.equal(typeof javaV2.buildJavaTestItems, 'function')
  assert.equal(typeof javaV2.parseJavaTestSource, 'function')
  assert.equal(typeof javaV2.parseJunitXml, 'function')
})

test('静态发现：JUnit 5 / JUnit 4 注解、import 证据、Nested、DisplayName、注释/字符串/字段/抽象类', () => {
  const SOURCE = `package com.example;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import static org.junit.jupiter.api.Assertions.assertEquals;

// @Test void commentedOut() {}
/* class Fake { @Test void fake() {} } */
class CalcTest {
    private final String s = "@Test void notATest() {}";
    private final int[] values = {1, 2, 3};
    private final Runnable r = () -> { int x = 1; };
    static { int y = 2; }

    @Test
    void adds() { assertEquals(4, 2 + 2); }

    @Test
    @DisplayName("named case")
    @Disabled("off")
    public void displayed() {}

    @ParameterizedTest
    @ValueSource(ints = {1, 2})
    void params(int n) {}

    @TestFactory
    java.util.stream.Stream<org.junit.jupiter.api.DynamicTest> dyn() { return null; }

    @Nested
    class Inner {
        @Test
        void inner() {}
    }

    static class NotATestContainer {
        @Test
        void hiddenBecauseNotNested() {}
    }
}

class HelperTest {
    @Test
    void helper() {}
}

abstract class BaseTest {
    @Test
    void inheritedButAbstract() {}
}
`
  const suites = javaV2.parseJavaTestSource({ uri: 'src/test/java/com/example/CalcTest.java', text: SOURCE })
  const byFqcn = new Map(suites.map((suite) => [suite.fqcn, suite]))
  assert.deepEqual([...byFqcn.keys()].sort(), [
    'com.example.CalcTest',
    'com.example.CalcTest$Inner',
    'com.example.HelperTest',
  ])
  const calc = byFqcn.get('com.example.CalcTest')
  assert.equal(calc.uri, 'src/test/java/com/example/CalcTest.java')
  assert.equal(calc.label, 'CalcTest')
  assert.deepEqual(
    calc.methods.map((method) => [method.name, method.kind, method.displayName ?? null]),
    [
      ['adds', 'plain', null],
      ['displayed', 'plain', 'named case'],
      ['params', 'parameterized', null],
      ['dyn', 'dynamic', null],
    ],
  )
  const lines = SOURCE.split('\n')
  const lineOf = (needle) => lines.findIndex((line) => line.includes(needle))
  assert.equal(calc.line, lineOf('class CalcTest {'))
  for (const method of calc.methods) {
    assert.equal(lines[method.line].includes(`${method.name}(`), true, `${method.name} 行号指向声明行`)
    assert.equal(method.column, lines[method.line].indexOf(method.name))
  }
  assert.equal(byFqcn.get('com.example.CalcTest$Inner').label, 'CalcTest.Inner')
  assert.deepEqual(byFqcn.get('com.example.CalcTest$Inner').methods.map((method) => method.name), ['inner'])
  assert.deepEqual(byFqcn.get('com.example.HelperTest').methods.map((method) => method.name), ['helper'])

  const items = javaV2.buildJavaTestItems(suites)
  assert.deepEqual(items.map((item) => item.id), [
    'src/test/java/com/example/CalcTest.java#com.example.CalcTest',
    'src/test/java/com/example/CalcTest.java#com.example.CalcTest$Inner',
    'src/test/java/com/example/CalcTest.java#com.example.HelperTest',
  ])
  assert.equal(items[0].kind, 'suite')
  assert.equal(items[0].uri, 'src/test/java/com/example/CalcTest.java')
  assert.equal(items[0].range.start.line, lineOf('class CalcTest {'))
  assert.deepEqual(items[0].children.map((child) => child.id), [
    'src/test/java/com/example/CalcTest.java#com.example.CalcTest#adds',
    'src/test/java/com/example/CalcTest.java#com.example.CalcTest#displayed',
    'src/test/java/com/example/CalcTest.java#com.example.CalcTest#params',
    'src/test/java/com/example/CalcTest.java#com.example.CalcTest#dyn',
  ])
  assert.equal(items[0].children[0].kind, 'test')
  assert.equal(items[0].children[0].uri, 'src/test/java/com/example/CalcTest.java')
  assert.equal(items[0].children[0].range.start.line, lineOf('void adds()'))
  assert.equal(items[0].children[0].range.start.character, lines[lineOf('void adds()')].indexOf('adds'))

  // 没有 JUnit import 证据的同名自定义注解不算测试。
  assert.deepEqual(
    javaV2.parseJavaTestSource({
      uri: 'A.java',
      text: 'import com.acme.Test;\nclass A { @Test void maybeNotJunit() {} }',
    }),
    [],
  )
  // 通配符 import 与全限定注解都能识别；JUnit 4 的 org.junit.Test 亦支持。
  const wildcard = javaV2.parseJavaTestSource({
    uri: 'L.java',
    text: 'package p;\nimport org.junit.jupiter.api.*;\nclass L {\n @Test void a() {}\n @org.junit.jupiter.params.ParameterizedTest void b() {}\n}\n',
  })
  assert.deepEqual(wildcard.map((suite) => [suite.fqcn, suite.methods.map((m) => [m.name, m.kind])]), [
    ['p.L', [['a', 'plain'], ['b', 'parameterized']]],
  ])
  const legacy = javaV2.parseJavaTestSource({
    uri: 'Legacy.java',
    text: 'import org.junit.*;\npublic class Legacy {\n @Test public void old() {}\n @org.junit.Test public void qualified() {}\n}\n',
  })
  assert.deepEqual(legacy[0].methods.map((method) => [method.name, method.kind]), [
    ['old', 'plain'],
    ['qualified', 'plain'],
  ])
  // 空文件 / 非 Java 测试无关结构不抛。
  assert.deepEqual(javaV2.parseJavaTestSource({ uri: 'Empty.java', text: '' }), [])
  assert.deepEqual(javaV2.parseJavaTestSource({ uri: 'X.java', text: 'interface X { @Test void nope(); }' }), [])
})

test('JUnit XML 解析：Surefire / Gradle 形状、CDATA、实体、多 suite、跳过与输出尾', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="com.example.CalcTest" tests="6" failures="1" errors="1" skipped="1" time="0.2">
    <properties><property name="java.version" value="21"/></properties>
    <testcase name="passes()" classname="com.example.CalcTest" time="0.012"/>
    <testcase name="fails()" classname="com.example.CalcTest" time="0.020">
      <failure message="expected: &lt;5&gt; but was: &lt;4&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected: <5> but was: <4>
	at com.example.CalcTest.fails(CalcTest.java:14)]]></failure>
      <system-out><![CDATA[failure stdout]]></system-out>
      <system-err>err &amp; more</system-err>
    </testcase>
    <testcase name="skipped()" classname="com.example.CalcTest" time="0"><skipped message="not now"/></testcase>
    <testcase name="[1] 1" classname="com.example.CalcTest" time="0.003"/>
    <testcase name="[2] 2" classname="com.example.CalcTest" time="0.004">
      <failure message="bad &quot;2&quot;" type="java.lang.AssertionError">stack</failure>
    </testcase>
    <testcase name="errorCase" classname="com.example.CalcTest" time="0.005">
      <error message="boom &lt;tag&gt;"/>
    </testcase>
  </testsuite>
  <testsuite name="com.example.OtherTest">
    <testcase name="selfClosingFailure" classname="com.example.OtherTest" time="1.5">
      <failure message="self-closing failure" type="X"/>
    </testcase>
    <testcase name="cdataFailure" classname="com.example.OtherTest">
      <failure><![CDATA[plain failure <not-a-tag>]]></failure>
    </testcase>
  </testsuite>
</testsuites>`
  const suites = javaV2.parseJunitXml(xml)
  assert.equal(suites.length, 2)
  assert.equal(suites[0].name, 'com.example.CalcTest')
  const cases = suites[0].cases
  assert.equal(cases.length, 6)
  assert.deepEqual(cases[0], {
    classname: 'com.example.CalcTest',
    name: 'passes()',
    status: 'passed',
    durationMs: 12,
  })
  assert.equal(cases[1].status, 'failed')
  assert.equal(cases[1].durationMs, 20)
  assert.match(cases[1].message, /expected: <5> but was: <4>/u)
  assert.match(cases[1].message, /at com\.example\.CalcTest\.fails/u)
  assert.equal(cases[1].outputTail, 'failure stdout\nerr & more')
  assert.equal(cases[2].status, 'skipped')
  assert.equal(cases[2].message, 'not now')
  assert.equal(cases[2].durationMs, 0)
  assert.equal(cases[4].status, 'failed')
  assert.match(cases[4].message, /bad "2"/u)
  assert.equal(cases[5].status, 'failed')
  assert.match(cases[5].message, /boom <tag>/u)
  assert.equal(suites[1].cases[0].status, 'failed')
  assert.match(suites[1].cases[0].message, /self-closing failure/u)
  assert.equal(suites[1].cases[0].durationMs, 1500)
  assert.equal(suites[1].cases[1].status, 'failed')
  assert.match(suites[1].cases[1].message, /plain failure <not-a-tag>/u)

  // 非 XML / 空文本 / 坏片段不抛。
  assert.deepEqual(javaV2.parseJunitXml(''), [])
  assert.deepEqual(javaV2.parseJunitXml('not xml at all'), [])
  assert.deepEqual(javaV2.junitCasesOf('<testsuite name="s"><testcase name="a" classname="c"/></testsuite>'), [
    { suiteName: 's', case: { classname: 'c', name: 'a', status: 'passed' } },
  ])
})

test('javaTestSelectionOf / javaTestPlanOf：id 解析、别名、未知 id 与 Maven/Gradle 参数拼法', () => {
  const suites = javaV2.parseJavaTestSource({ uri: 'src/test/java/com/example/CalcTest.java', text: TEST_CALC_SOURCE })
  const suite = suites[0]
  const suiteId = javaV2.javaSuiteId(suite.uri, suite.fqcn)
  const methodId = (name) => javaV2.javaMethodId(suiteId, name)

  const all = javaV2.javaTestSelectionOf(suites, [])
  assert.equal(all.ok, true)
  assert.equal(all.all, true)
  assert.equal(all.selections.length, 1)
  assert.equal(all.selections[0].selection.all, true)

  const mixed = javaV2.javaTestSelectionOf(suites, [
    suiteId,
    'src/test/java/com/example/CalcTest.java',
    methodId('passes'),
    `${methodId('param')}[2]`,
    `${suiteId}#report:[2] 2`,
  ])
  assert.equal(mixed.ok, true)
  assert.equal(mixed.all, false)
  assert.equal(mixed.selections.length, 1)
  const chosen = mixed.selections[0].selection
  assert.equal(chosen.all, true)
  assert.deepEqual([...chosen.methods.entries()], [
    ['passes', {}],
    ['param', { invocations: new Set([2]) }],
  ])
  assert.deepEqual([...chosen.reportIds], [`${suiteId}#report:[2] 2`])

  const methodOnly = javaV2.javaTestSelectionOf(suites, [methodId('param')])
  assert.equal(methodOnly.ok, true)
  assert.deepEqual(methodOnly.selections[0].selection.methods.get('param'), {})
  const invocationOnly = javaV2.javaTestSelectionOf(suites, [`${methodId('param')}[2]`])
  assert.deepEqual(invocationOnly.selections[0].selection.methods.get('param'), { invocations: new Set([2]) })
  const twoInvocations = javaV2.javaTestSelectionOf(suites, [
    `${methodId('param')}[1]`,
    `${methodId('param')}[3]`,
  ])
  assert.deepEqual(twoInvocations.selections[0].selection.methods.get('param'), { invocations: new Set([1, 3]) })
  const widenedToWholeMethod = javaV2.javaTestSelectionOf(suites, [
    `${methodId('param')}[1]`,
    methodId('param'),
  ])
  assert.deepEqual(widenedToWholeMethod.selections[0].selection.methods.get('param'), {})
  const reportOnly = javaV2.javaTestSelectionOf(suites, [`${suiteId}#report:[2] 2`])
  assert.equal(reportOnly.selections[0].selection.reportIds.has(`${suiteId}#report:[2] 2`), true)

  // 纯 @Test 方法不生成 [n] 调用 id；未知 / 空 / 非字符串一律可读错误。
  for (const bad of [['nope'], [methodId('passes') + '[1]'], [''], ['   '], [42]]) {
    const result = javaV2.javaTestSelectionOf(suites, bad)
    assert.equal(result.ok, false, JSON.stringify(bad))
    assert.equal(typeof result.message, 'string')
    assert.ok(result.message.length > 0)
  }
  const unknown = javaV2.javaTestSelectionOf(suites, ['nope#x'])
  assert.equal(unknown.ok, false)
  assert.match(unknown.message, /"nope#x"/u)
  assert.match(unknown.message, /does not recognise/u)

  const suiteSelection = { suite, selection: { all: true, methods: new Map(), reportIds: new Set() } }
  const methodSelection = {
    suite,
    selection: { all: false, methods: new Map([['param', {}]]), reportIds: new Set() },
  }
  const reportSelection = {
    suite,
    selection: { all: false, methods: new Map(), reportIds: new Set([`${suiteId}#report:[2] 2`]) },
  }
  assert.deepEqual(javaV2.javaTestPlanOf('maven', [suiteSelection], { extraArgs: ['-DskipITs'], offline: true }, true).args, [
    '-o',
    '-B',
    '-DskipITs',
    'test',
  ])
  assert.deepEqual(javaV2.javaTestPlanOf('maven', [suiteSelection], { extraArgs: ['-DskipITs'] }).args, [
    '-B',
    '-DskipITs',
    '-Dtest=com.example.CalcTest',
    '-DfailIfNoTests=false',
    '-Dsurefire.failIfNoSpecifiedTests=false',
    'test',
  ])
  assert.deepEqual(javaV2.javaTestPlanOf('maven', [methodSelection], { offline: false }).args, [
    '-B',
    '-Dtest=com.example.CalcTest#param',
    '-DfailIfNoTests=false',
    '-Dsurefire.failIfNoSpecifiedTests=false',
    'test',
  ])
  assert.deepEqual(javaV2.javaTestPlanOf('maven', [reportSelection], {}).args, [
    '-B',
    '-Dtest=com.example.CalcTest',
    '-DfailIfNoTests=false',
    '-Dsurefire.failIfNoSpecifiedTests=false',
    'test',
  ])
  assert.deepEqual(javaV2.javaTestPlanOf('gradle', [methodSelection], { extraArgs: ['--info'], offline: true }).args, [
    '--console=plain',
    '--offline',
    '--no-daemon',
    '--info',
    ':cleanTest',
    ':test',
    '--tests',
    'com.example.CalcTest.param',
  ])
  assert.deepEqual(javaV2.javaTestPlanOf('gradle', [suiteSelection], {}, true).args, [
    '--console=plain',
    '--no-daemon',
    'cleanTest',
    'test',
  ])
  assert.deepEqual(javaV2.javaTestPlanOf('gradle', [suiteSelection], { offline: false }, true).args, [
    '--console=plain',
    '--no-daemon',
    'cleanTest',
    'test',
  ])
  const moduleSuite = { ...suite, uri: 'app/src/test/java/com/example/CalcTest.java' }
  const moduleSelection = {
    suite: moduleSuite,
    selection: { all: false, methods: new Map([['passes', {}], ['param', {}]]), reportIds: new Set() },
  }
  assert.deepEqual(javaV2.javaTestPlanOf('gradle', [moduleSelection], {}).args, [
    '--console=plain',
    '--no-daemon',
    ':app:cleanTest',
    ':app:test',
    '--tests',
    'com.example.CalcTest.passes',
    '--tests',
    'com.example.CalcTest.param',
  ])
  assert.deepEqual(javaV2.javaTestPlanOf('gradle', [moduleSelection], {}, true).args, [
    '--console=plain',
    '--no-daemon',
    'cleanTest',
    'test',
  ])
})

test('discover：静态发现 Maven / Gradle 测试树、uri 过滤、不执行进程；缺端口给 permission-denied', async () => {
  const files = {
    'pom.xml': '<project/>',
    'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE,
    'src/main/java/com/example/Main.java': 'class Main {}',
    'src/test/java/com/example/NotTest.java': 'class NotTest {}',
    'target/generated-test-sources/src/test/java/GeneratedTest.java':
      'import org.junit.jupiter.api.Test;\nclass GeneratedTest { @Test void ignored() {} }',
    'node_modules/x/src/test/java/VendorTest.java':
      'import org.junit.jupiter.api.Test;\nclass VendorTest { @Test void ignored() {} }',
  }
  const env = setupJavaTestPlatform({ files })
  try {
    const { items, issues } = await env.gateway.testDiscover({ root: '/ws', languageId: 'java' })
    assert.deepEqual(issues, [])
    assert.equal(items.length, 1)
    assert.equal(items[0].providerId, TEST_PROVIDER_ID)
    assert.deepEqual(items[0].items.map((suite) => [suite.id, suite.label, suite.kind, suite.uri]), [
      [TEST_SUITE_ID, 'CalcTest', 'suite', 'src/test/java/com/example/CalcTest.java'],
    ])
    assert.deepEqual(items[0].items[0].children.map((child) => [child.id, child.label, child.kind]), [
      [TEST_METHOD_ID('passes'), 'passes', 'test'],
      [TEST_METHOD_ID('fails'), 'fails', 'test'],
      [TEST_METHOD_ID('skipped'), 'skipped', 'test'],
      [TEST_METHOD_ID('param'), 'param', 'test'],
    ])
    assert.equal(env.execution, undefined, 'discover 不需要 execution 端口')
    // 再挂一个会抛错的执行端口：discover 仍不得触发任何执行。
    let executed = 0
    const probe = setupJavaTestPlatform({
      files,
      handler: () => {
        executed += 1
        throw new Error('discover must not execute')
      },
    })
    try {
      const filtered = await probe.gateway.testDiscover({
        root: '/ws',
        languageId: 'java',
        uri: 'src/test/java/com/example/CalcTest.java',
      })
      assert.deepEqual(filtered.issues, [])
      assert.equal(filtered.items[0].items.length, 1)
      assert.equal(executed, 0)

      const dirFiltered = await probe.gateway.testDiscover({
        root: '/ws',
        languageId: 'java',
        uri: 'src/test/java/com/example',
      })
      assert.equal(dirFiltered.items[0].items.length, 1)

      const outside = await probe.gateway.testDiscover({
        root: '/ws',
        languageId: 'java',
        uri: '../outside/CalcTest.java',
      })
      assert.deepEqual(outside.items[0].items, [])
      assert.deepEqual(outside.issues, [])
      const missing = await probe.gateway.testDiscover({
        root: '/ws',
        languageId: 'java',
        uri: 'src/test/java/com/other/Missing.java',
      })
      assert.deepEqual(missing.items[0].items, [])
    } finally {
      probe.dispose()
    }
  } finally {
    env.dispose()
  }

  // Gradle 标记也识别；没有 Maven / Gradle 标记时发现返回空树（不虚报可运行的测试）。
  const gradle = setupJavaTestPlatform({
    files: {
      'settings.gradle': "rootProject.name = 'x'",
      'build.gradle': '',
      'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE,
    },
  })
  try {
    const { items, issues } = await gradle.gateway.testDiscover({ root: '/ws', languageId: 'java' })
    assert.deepEqual(issues, [])
    assert.equal(items[0].items.length, 1)
  } finally {
    gradle.dispose()
  }
  const plain = setupJavaTestPlatform({
    files: { 'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE },
  })
  try {
    const { items, issues } = await plain.gateway.testDiscover({ root: '/ws', languageId: 'java' })
    assert.deepEqual(issues, [])
    assert.deepEqual(items[0].items, [])
  } finally {
    plain.dispose()
  }

  // 没有 workspace 端口（project.read 未授权 / 宿主未注入）→ discovery 失败 issue permission-denied。
  const denied = setupJavaTestPlatform({ files, withWorkspace: false })
  try {
    const { items, issues } = await denied.gateway.testDiscover({ root: '/ws', languageId: 'java' })
    assert.deepEqual(items, [])
    assert.equal(issues.length, 1)
    assert.equal(issues[0].providerId, TEST_PROVIDER_ID)
    assert.equal(issues[0].code, 'permission-denied')
    assert.match(issues[0].message, /project\.read/u)
  } finally {
    denied.dispose()
  }
})

test('discover：叶子方法项都带 0-based range；非 src/test/java 文件请求快速返回 [] 且不读文件', async () => {
  const mainSource = `package com.example;
import org.junit.jupiter.api.Test;
class MainTest {
    @Test
    void looksLikeTestButLivesInMain() {
    }
}
`
  const env = setupJavaTestPlatform({
    files: {
      'pom.xml': '<project/>',
      'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE,
      'src/main/java/com/example/MainTest.java': mainSource,
      'src/main/java/com/example/Main.java': 'class Main {}',
    },
  })
  try {
    env.workspace.reads.length = 0
    const discovered = await env.gateway.testDiscover({ root: '/ws', languageId: 'java' })
    assert.deepEqual(discovered.issues, [])
    assert.deepEqual(env.workspace.reads, ['src/test/java/com/example/CalcTest.java'])
    const suite = discovered.items[0].items[0]
    assert.equal(suite.kind, 'suite')
    assert.ok(suite.range !== undefined)
    assert.equal(suite.children.length, 4)
    for (const method of suite.children) {
      assert.equal(method.kind, 'test')
      assert.ok(method.range !== undefined, `${method.id} should carry a range`)
      assert.ok(method.range.start.line >= 0, `${method.id} line must be 0-based`)
      assert.ok(method.range.start.character >= 0)
      assert.ok(method.range.end.line >= method.range.start.line)
      assert.equal(method.uri, 'src/test/java/com/example/CalcTest.java')
    }

    env.workspace.reads.length = 0
    const mainFile = await env.gateway.testDiscover({
      root: '/ws',
      languageId: 'java',
      uri: 'src/main/java/com/example/MainTest.java',
    })
    assert.deepEqual(mainFile.issues, [])
    assert.deepEqual(mainFile.items[0].items, [])
    assert.deepEqual(env.workspace.reads, [], 'main source file must not be read')

    const mainDir = await env.gateway.testDiscover({
      root: '/ws',
      languageId: 'java',
      uri: 'src/main/java',
    })
    assert.deepEqual(mainDir.issues, [])
    assert.deepEqual(mainDir.items[0].items, [])
    assert.deepEqual(env.workspace.reads, [], 'main source tree must not be read')

    const nonJava = await env.gateway.testDiscover({
      root: '/ws',
      languageId: 'java',
      uri: 'src/main/resources/application.yml',
    })
    assert.deepEqual(nonJava.issues, [])
    assert.deepEqual(nonJava.items[0].items, [])
    assert.deepEqual(env.workspace.reads, [])

    const filtered = await env.gateway.testDiscover({
      root: '/ws',
      languageId: 'java',
      uri: 'src/test/java/com/example/CalcTest.java',
    })
    assert.deepEqual(filtered.issues, [])
    assert.equal(filtered.items[0].items.length, 1)
    assert.deepEqual(
      env.workspace.reads,
      ['src/test/java/com/example/CalcTest.java'],
      'file-level request reads only that test file',
    )
  } finally {
    env.dispose()
  }
})

test('run（Maven 假执行）：Surefire 报告映射、子集 / 参数化重跑、未知 id、编译失败丢弃旧报告', async () => {
  const SUREFIRE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.example.CalcTest" tests="5" failures="1" skipped="1" time="0.2">
  <testcase name="passes" classname="com.example.CalcTest" time="0.010"/>
  <testcase name="fails" classname="com.example.CalcTest" time="0.020">
    <failure message="expected: &lt;5&gt; but was: &lt;4&gt;" type="org.opentest4j.AssertionFailedError"><![CDATA[org.opentest4j.AssertionFailedError: expected: <5> but was: <4>
	at com.example.CalcTest.fails(CalcTest.java:14)]]></failure>
    <system-out><![CDATA[failure stdout]]></system-out>
  </testcase>
  <testcase name="skipped" classname="com.example.CalcTest" time="0"><skipped message="later"/></testcase>
  <testcase name="param(int)[1]" classname="com.example.CalcTest" time="0.003"/>
  <testcase name="param(int)[2]" classname="com.example.CalcTest" time="0.004">
    <failure message="bad &quot;2&quot;" type="java.lang.AssertionError">stack</failure>
  </testcase>
</testsuite>`
  const lines = TEST_CALC_SOURCE.split('\n')
  const lineOf = (needle) => lines.findIndex((line) => line.includes(needle))

  const files = {
    'pom.xml': '<project/>',
    'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE,
  }
  let reportXml = SUREFIRE_XML
  let writeReport = true
  let exitCode = 1
  let stdout = 'Tests run: 5, Failures: 1, Errors: 0, Skipped: 1\n'
  let stderr = 'maven stderr note'
  const env = setupJavaTestPlatform({
    files,
    settings: { mavenCommand: '/opt/maven/bin/mvn', jdkPath: '/opt/jdk-21', timeoutMs: 5000 },
    handler: async () => {
      if (writeReport) {
        env.workspace.files.set('target/surefire-reports/TEST-com.example.CalcTest.xml', reportXml)
      }
      return { exitCode, stdout, stderr, durationMs: 456 }
    },
  })
  try {
    // 未知 id：不启动进程、可读失败。
    const before = env.execution.requests.length
    const unknown = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: ['nope#x'] })
    assert.equal(unknown.providerId, TEST_PROVIDER_ID)
    assert.equal(unknown.result.status, 'failed')
    assert.equal(unknown.result.failure.domain, 'test')
    assert.equal(unknown.result.failure.code, 'invalid-request')
    assert.match(unknown.result.failure.message, /"nope#x"/u)
    assert.equal(env.execution.requests.length, before)

    // 全部运行：空 items，不带 -Dtest，默认联网解析依赖（无 -o）+ -B，JAVA_HOME/PATH 注入，cwd=root。
    const all = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(all.providerId, TEST_PROVIDER_ID)
    assert.equal(env.execution.requests.length, 1)
    const request = env.execution.requests[0]
    assert.equal(request.providerId, TEST_PROVIDER_ID)
    assert.equal(request.command, '/opt/maven/bin/mvn')
    assert.deepEqual(request.args, ['-B', 'test'])
    assert.equal(request.cwd, '/ws')
    assert.equal(request.timeoutMs, 5000)
    assert.equal(request.signal instanceof AbortSignal, true)
    assert.equal(request.env.JAVA_HOME, '/opt/jdk-21')
    assert.equal(request.env.PATH.startsWith(`/opt/jdk-21/bin${path.delimiter}`), true)
    assert.match(request.purpose, /Maven/u)

    const result = all.result
    assert.equal(result.status, 'failed')
    assert.equal(result.failure, undefined, '单测失败不是工具级 failure')
    assert.equal(result.durationMs, 456)
    assert.match(result.outputTail, /Tests run: 5, Failures: 1/u)
    assert.match(result.outputTail, /maven stderr note/u)
    assert.deepEqual(result.results.map((entry) => [entry.id, entry.status]), [
      [TEST_METHOD_ID('passes'), 'passed'],
      [TEST_METHOD_ID('fails'), 'failed'],
      [TEST_METHOD_ID('skipped'), 'skipped'],
      [`${TEST_METHOD_ID('param')}[1]`, 'passed'],
      [`${TEST_METHOD_ID('param')}[2]`, 'failed'],
    ])
    const [passes, fails, skipped, param1, param2] = result.results
    assert.equal(passes.durationMs, 10)
    assert.deepEqual(passes.location, {
      uri: 'src/test/java/com/example/CalcTest.java',
      range: {
        start: { line: lineOf('void passes()'), character: lines[lineOf('void passes()')].indexOf('passes') },
        end: { line: lineOf('void passes()'), character: lines[lineOf('void passes()')].indexOf('passes') + 6 },
      },
    })
    assert.equal(fails.durationMs, 20)
    assert.match(fails.message, /expected: <5> but was: <4>/u)
    assert.match(fails.message, /CalcTest\.fails/u)
    assert.equal(fails.outputTail, 'failure stdout')
    assert.equal(fails.location.range.start.line, lineOf('void fails()'))
    assert.equal(skipped.message, 'later')
    assert.equal(skipped.location.range.start.line, lineOf('void skipped()'))
    assert.equal(param1.location.range.start.line, lineOf('void param(int n)'))
    assert.match(param2.message, /bad "2"/u)

    // 子集重跑：仅失败方法；报告只含该用例。
    reportXml = `<testsuite name="com.example.CalcTest" tests="1" failures="1">
  <testcase name="fails" classname="com.example.CalcTest" time="0.002">
    <failure message="still failing" type="AssertionError">trace</failure>
  </testcase>
</testsuite>`
    stdout = 'Tests run: 1, Failures: 1, Errors: 0, Skipped: 0\n'
    env.workspace.files.set('target/surefire-reports/other/TEST-Stale.xml', SUREFIRE_XML)
    const rerunFail = await env.gateway.testRun(TEST_PROVIDER_ID, {
      root: '/ws',
      items: [TEST_METHOD_ID('fails')],
    })
    assert.equal(env.execution.requests.length, 2)
    assert.deepEqual(env.execution.requests[1].args, [
      '-B',
      '-Dtest=com.example.CalcTest#fails',
      '-DfailIfNoTests=false',
      '-Dsurefire.failIfNoSpecifiedTests=false',
      'test',
    ])
    assert.equal(rerunFail.result.status, 'failed')
    assert.equal(rerunFail.result.failure, undefined)
    assert.deepEqual(rerunFail.result.results.map((entry) => [entry.id, entry.status, entry.message]), [
      [TEST_METHOD_ID('fails'), 'failed', 'AssertionError: still failing\ntrace'],
    ])

    // 单次参数化调用 id：运行父方法并按 [n] 过滤。
    reportXml = `<testsuite name="com.example.CalcTest" tests="2">
  <testcase name="param(int)[1]" classname="com.example.CalcTest" time="0.001"/>
  <testcase name="param(int)[2]" classname="com.example.CalcTest" time="0.002">
    <failure message="bad 2" type="AssertionError">trace2</failure>
  </testcase>
</testsuite>`
    stdout = 'Tests run: 2, Failures: 1, Errors: 0, Skipped: 0\n'
    const rerunInvocation = await env.gateway.testRun(TEST_PROVIDER_ID, {
      root: '/ws',
      items: [`${TEST_METHOD_ID('param')}[2]`],
    })
    assert.deepEqual(env.execution.requests[2].args, [
      '-B',
      '-Dtest=com.example.CalcTest#param',
      '-DfailIfNoTests=false',
      '-Dsurefire.failIfNoSpecifiedTests=false',
      'test',
    ])
    assert.equal(rerunInvocation.result.status, 'failed')
    assert.equal(rerunInvocation.result.failure, undefined)
    assert.deepEqual(rerunInvocation.result.results.map((entry) => [entry.id, entry.status, entry.message]), [
      [`${TEST_METHOD_ID('param')}[2]`, 'failed', 'AssertionError: bad 2\ntrace2'],
    ])

    // 同一个参数化方法选多次调用（如重跑多个失败 invocation id）：只返回选中的调用。
    reportXml = `<testsuite name="com.example.CalcTest" tests="3">
  <testcase name="param(int)[1]" classname="com.example.CalcTest" time="0.001"/>
  <testcase name="param(int)[2]" classname="com.example.CalcTest" time="0.001"/>
  <testcase name="param(int)[3]" classname="com.example.CalcTest" time="0.001">
    <failure message="bad 3" type="AssertionError">trace3</failure>
  </testcase>
</testsuite>`
    exitCode = 1
    stdout = 'Tests run: 3, Failures: 1, Errors: 0, Skipped: 0\n'
    const multiInvocation = await env.gateway.testRun(TEST_PROVIDER_ID, {
      root: '/ws',
      items: [`${TEST_METHOD_ID('param')}[1]`, `${TEST_METHOD_ID('param')}[3]`],
    })
    assert.equal(multiInvocation.result.status, 'failed')
    assert.equal(multiInvocation.result.failure, undefined)
    assert.deepEqual(multiInvocation.result.results.map((entry) => [entry.id, entry.status]), [
      [`${TEST_METHOD_ID('param')}[1]`, 'passed'],
      [`${TEST_METHOD_ID('param')}[3]`, 'failed'],
    ])

    // 编译失败：输出带 COMPILATION ERROR，即使目录里残留旧的失败报告也丢弃。
    reportXml = SUREFIRE_XML
    exitCode = 1
    stdout = '[ERROR] COMPILATION ERROR : failed to compile\n'
    stderr = ''
    const compileFailed = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(compileFailed.result.status, 'failed')
    assert.deepEqual(compileFailed.result.results, [])
    assert.equal(compileFailed.result.failure.code, 'test-command-failed')
    assert.match(compileFailed.result.failure.message, /failed before running tests/u)
    assert.match(compileFailed.result.failure.message, /COMPILATION ERROR/u)
    assert.match(compileFailed.result.failure.logTail, /COMPILATION ERROR/u)

    // 非零退出但没有任何测试证据：同样不信任残留报告。
    exitCode = 3
    stdout = 'something failed before tests'
    const noEvidence = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(noEvidence.result.status, 'failed')
    assert.deepEqual(noEvidence.result.results, [])
    assert.equal(noEvidence.result.failure.code, 'test-command-failed')

    // 退出码 0 但选中测试没有报告：tests-not-found（不假装通过）。
    exitCode = 0
    stdout = 'Tests run: 0, Failures: 0, Errors: 0, Skipped: 0\n'
    writeReport = false
    env.workspace.files.delete('target/surefire-reports/TEST-com.example.CalcTest.xml')
    const notFound = await env.gateway.testRun(TEST_PROVIDER_ID, {
      root: '/ws',
      items: [TEST_METHOD_ID('passes')],
    })
    assert.equal(notFound.result.status, 'failed')
    assert.equal(notFound.result.failure.code, 'tests-not-found')

    // 退出码 0、全部运行、无报告 → 通过且空 results（项目没有可运行测试）。
    const empty = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(empty.result.status, 'passed')
    assert.deepEqual(empty.result.results, [])
    assert.equal(empty.result.failure, undefined)
  } finally {
    env.dispose()
  }
})

test('run（Gradle 假执行）：wrapper / 设置归一、报告派生 id 与单方法归属、重跑整类过滤', async () => {
  const lines = TEST_CALC_SOURCE.split('\n')
  const lineOf = (needle) => lines.findIndex((line) => line.includes(needle))
  const GRADLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.example.CalcTest" tests="7" skipped="1" failures="1" errors="0" time="0.1">
  <testcase name="passes()" classname="com.example.CalcTest" time="0.002"/>
  <testcase name="fails()" classname="com.example.CalcTest" time="0.003">
    <failure message="expected: &lt;5&gt; but was: &lt;4&gt;" type="AssertionError">trace</failure>
  </testcase>
  <testcase name="skipped()" classname="com.example.CalcTest" time="0.0">
    <skipped/>
  </testcase>
  <testcase name="repetition 1 of 2" classname="com.example.CalcTest" time="0.001"/>
  <testcase name="repetition 2 of 2" classname="com.example.CalcTest" time="0.001"/>
  <testcase name="[1] 1" classname="com.example.CalcTest" time="0.004"/>
  <testcase name="[2] 2" classname="com.example.CalcTest" time="0.005">
    <failure message="bad 2" type="AssertionError">trace2</failure>
  </testcase>
</testsuite>`
  const files = {
    'settings.gradle': "rootProject.name = 'x'",
    'build.gradle': '',
    'gradlew': '#!/bin/sh\n',
    'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE,
  }
  let xml = GRADLE_XML
  let exitCode = 1
  let stdout = '7 tests completed, 1 failed, 1 skipped\n'
  const env = setupJavaTestPlatform({
    files,
    settings: { jdkPath: '/opt/jdk-21' },
    handler: async () => {
      env.workspace.files.set('build/test-results/test/TEST-com.example.CalcTest.xml', xml)
      return { exitCode, stdout, stderr: '', durationMs: 321 }
    },
  })
  try {
    // 全部运行：项目自带 gradlew 被探测为绝对命令；不带 --tests。
    const all = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(env.execution.requests.length, 1)
    const request = env.execution.requests[0]
    assert.equal(request.command, '/ws/gradlew')
    assert.deepEqual(request.args, ['--console=plain', '--no-daemon', 'cleanTest', 'test'])
    assert.equal(request.env.JAVA_HOME, '/opt/jdk-21')
    assert.equal(env.platform.provider(TEST_PROVIDER_ID).descriptor.name, 'Java tests')

    const result = all.result
    assert.equal(result.status, 'failed')
    assert.equal(result.failure, undefined)
    assert.equal(result.durationMs, 321)
    assert.equal(result.results.length, 7)
    const byId = new Map(result.results.map((entry) => [entry.id, entry]))
    assert.equal(byId.get(TEST_METHOD_ID('passes')).status, 'passed')
    assert.equal(byId.get(TEST_METHOD_ID('fails')).status, 'failed')
    assert.equal(byId.get(TEST_METHOD_ID('skipped')).status, 'skipped')
    assert.equal(byId.get(TEST_METHOD_ID('fails')).location.range.start.line, lineOf('void fails()'))
    // 整类运行时 Gradle 只给显示名：参数化 / 重复 / 同名冲突用例补成报告派生 id（不谎报归属）。
    assert.deepEqual([...byId.keys()].slice(3), [
      `${TEST_SUITE_ID}#report:repetition 1 of 2`,
      `${TEST_SUITE_ID}#report:repetition 2 of 2`,
      `${TEST_SUITE_ID}#report:[1] 1`,
      `${TEST_SUITE_ID}#report:[2] 2`,
    ])
    const failedReport = byId.get(`${TEST_SUITE_ID}#report:[2] 2`)
    assert.equal(failedReport.status, 'failed')
    assert.match(failedReport.message, /bad 2/u)
    assert.equal(failedReport.location.uri, 'src/test/java/com/example/CalcTest.java')
    assert.equal(failedReport.location.range.start.line, lineOf('class CalcTest {'))

    // 单方法运行：Gradle 显示名归到选中方法的 [n]；参数只含 --tests <Class.method>。
    xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.example.CalcTest" tests="2" failures="1">
  <testcase name="[1] 1" classname="com.example.CalcTest" time="0.001"/>
  <testcase name="[2] 2" classname="com.example.CalcTest" time="0.002"><failure message="bad 2"/></testcase>
</testsuite>`
    exitCode = 1
    stdout = '2 tests completed, 1 failed\n'
    const single = await env.gateway.testRun(TEST_PROVIDER_ID, {
      root: '/ws',
      items: [TEST_METHOD_ID('param')],
    })
    assert.deepEqual(env.execution.requests[1].args, [
      '--console=plain',
      '--no-daemon',
      ':cleanTest',
      ':test',
      '--tests',
      'com.example.CalcTest.param',
    ])
    assert.equal(single.result.status, 'failed')
    assert.equal(single.result.failure, undefined)
    assert.deepEqual(single.result.results.map((entry) => [entry.id, entry.status, entry.message ?? null]), [
      [`${TEST_METHOD_ID('param')}[1]`, 'passed', null],
      [`${TEST_METHOD_ID('param')}[2]`, 'failed', 'bad 2'],
    ])
    assert.equal(single.result.results[1].location.range.start.line, lineOf('void param(int n)'))

    // 用上一次失败的报告派生 id 重跑：构建过滤退回整类，但结果只返回选中的 id。
    xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.example.CalcTest" tests="3" failures="1">
  <testcase name="passes()" classname="com.example.CalcTest" time="0.001"/>
  <testcase name="fails()" classname="com.example.CalcTest" time="0.002"><failure message="still bad"/></testcase>
  <testcase name="[2] 2" classname="com.example.CalcTest" time="0.002"/>
</testsuite>`
    exitCode = 1
    stdout = '3 tests completed, 1 failed\n'
    const reportId = `${TEST_SUITE_ID}#report:[2] 2`
    const reportRerun = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [reportId] })
    assert.deepEqual(env.execution.requests[2].args, [
      '--console=plain',
      '--no-daemon',
      ':cleanTest',
      ':test',
      '--tests',
      'com.example.CalcTest',
    ])
    // 类里未选中的 fails() 仍在报告里失败，但选中的 [2] 2 通过 → 只对选中结果负责。
    assert.equal(reportRerun.result.status, 'passed')
    assert.equal(reportRerun.result.failure, undefined)
    assert.deepEqual(reportRerun.result.results.map((entry) => [entry.id, entry.status]), [[reportId, 'passed']])

    // 取消 / 超时 / 执行器抛错 / 执行端口缺失。
    env.dispose()
  } finally {
    try {
      env.dispose()
    } catch {
      // 已注销
    }
  }

  const withHandler = (handler, settings = {}) =>
    setupJavaTestPlatform({
      files,
      settings: { jdkPath: '/opt/jdk-21', ...settings },
      handler,
    })

  // 显式 gradleCommand（安装目录 → bin/gradle）优先于 wrapper。
  const explicit = withHandler(async () => {
    explicit.workspace.files.set('build/test-results/test/TEST-com.example.CalcTest.xml', GRADLE_XML)
    return { exitCode: 1, stdout: '7 tests completed, 1 failed\n', stderr: '', durationMs: 10 }
  }, { gradleCommand: '/opt/gradle-8.9', timeoutMs: 1234 })
  try {
    const outcome = await explicit.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [TEST_METHOD_ID('passes')] })
    assert.equal(explicit.execution.requests[0].command, '/opt/gradle-8.9/bin/gradle')
    assert.equal(explicit.execution.requests[0].timeoutMs, 1234)
    assert.equal(outcome.result.status, 'passed')
  } finally {
    explicit.dispose()
  }

  // 执行器超时 → 工具级 failure timeout（不是单测失败），带 outputTail 与 durationMs。
  const timedOut = withHandler({
    exitCode: null,
    stdout: '',
    stderr: 'killed by timeout',
    durationMs: 50,
    timedOut: true,
  })
  try {
    const outcome = await timedOut.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(outcome.result.status, 'failed')
    assert.deepEqual(outcome.result.results, [])
    assert.equal(outcome.result.failure.domain, 'test')
    assert.equal(outcome.result.failure.code, 'timeout')
    assert.match(outcome.result.failure.message, /1234ms|300000ms/u)
    assert.match(outcome.result.failure.logTail, /killed by timeout/u)
    assert.equal(outcome.result.durationMs, 50)
    assert.match(outcome.result.outputTail, /killed by timeout/u)
  } finally {
    timedOut.dispose()
  }

  // 执行器报告 cancelled → 正常结果形状（不抛）。
  const cancelled = withHandler({
    exitCode: null,
    stdout: '',
    stderr: '',
    durationMs: 5,
    cancelled: true,
  })
  try {
    const outcome = await cancelled.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(outcome.result.status, 'cancelled')
    assert.equal(outcome.result.cancelled, true)
    assert.equal(outcome.result.failure.code, 'cancelled')
    assert.deepEqual(outcome.result.results, [])
  } finally {
    cancelled.dispose()
  }

  // 执行器抛错 → 可读失败（不崩溃）。
  const broken = withHandler(async () => {
    throw new Error('spawn gradle ENOENT')
  })
  try {
    const outcome = await broken.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(outcome.result.status, 'failed')
    assert.deepEqual(outcome.result.results, [])
    assert.equal(outcome.result.failure.providerId, TEST_PROVIDER_ID)
    assert.equal(outcome.result.failure.code, 'execution-failed')
    assert.match(outcome.result.failure.message, /spawn gradle ENOENT/u)
  } finally {
    broken.dispose()
  }

  // 无 execution 端口 → gateway.testRun 抛 permission-denied；discover 仍可用（只读工作区）。
  const noExecution = setupJavaTestPlatform({ files, withExecution: false })
  try {
    const discovered = await noExecution.gateway.testDiscover({ root: '/ws', languageId: 'java' })
    assert.deepEqual(discovered.issues, [])
    assert.equal(discovered.items[0].items.length, 1)
    await assert.rejects(
      () => noExecution.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] }),
      (error) => error instanceof sharedV2.ProviderError && error.failure.code === 'permission-denied',
    )
  } finally {
    noExecution.dispose()
  }

  // 非法设置：运行时按字段回退默认，schema issues 可在 settingsOf 看到。
  const invalidSettings = withHandler(
    async () => {
      invalidSettings.workspace.files.set('build/test-results/test/TEST-com.example.CalcTest.xml', GRADLE_XML)
      return { exitCode: 1, stdout: '7 tests completed, 1 failed\n', stderr: '', durationMs: 10 }
    },
    { gradleCommand: '', extraArgs: 'bad', timeoutMs: 0, offline: 'yes', buildTool: 'nope' },
  )
  try {
    const outcome = await invalidSettings.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [TEST_METHOD_ID('passes')] })
    const request = invalidSettings.execution.requests[0]
    assert.equal(request.command, '/ws/gradlew')
    assert.equal(request.timeoutMs, 300_000)
    assert.equal(request.args.includes('--offline'), false, 'offline 非法 → 默认 false（正常解析依赖）')
    assert.equal(outcome.result.status, 'passed')
    assert.ok(invalidSettings.platform.settingsOf(TEST_PROVIDER_ID).issues.length >= 2)
  } finally {
    invalidSettings.dispose()
  }
})

test('run（多模块 Gradle / 宿主 toolchain resolver / 依赖 JDK 注入）：命令与报告路径按模块', async () => {
  const APP_SOURCE = `package com.example;
import org.junit.jupiter.api.Test;
class AppTest {
    @Test
    void ok() {}
}
`
  const APP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.example.AppTest" tests="1">
  <testcase name="ok()" classname="com.example.AppTest" time="0.001"/>
</testsuite>`
  const files = {
    'settings.gradle': "rootProject.name = 'multi'\ninclude 'app'\n",
    'app/build.gradle': "plugins { id 'java' }",
    'app/src/test/java/com/example/AppTest.java': APP_SOURCE,
  }
  const env = setupJavaTestPlatform({
    files,
    handler: async () => {
      env.workspace.files.set('app/build/test-results/test/TEST-com.example.AppTest.xml', APP_XML)
      return { exitCode: 0, stdout: '> Task :app:test\n1 test completed\nBUILD SUCCESSFUL\n', stderr: '', durationMs: 99 }
    },
  })
  try {
    const suiteId = 'app/src/test/java/com/example/AppTest.java#com.example.AppTest'
    const discovered = await env.gateway.testDiscover({ root: '/ws', languageId: 'java' })
    assert.deepEqual(discovered.items[0].items.map((suite) => suite.id), [suiteId])
    const outcome = await env.gateway.testRun(TEST_PROVIDER_ID, {
      root: '/ws',
      items: [`${suiteId}#ok`],
    })
    assert.deepEqual(env.execution.requests[0].args, [
      '--console=plain',
      '--no-daemon',
      ':app:cleanTest',
      ':app:test',
      '--tests',
      'com.example.AppTest.ok',
    ])
    assert.equal(outcome.result.status, 'passed')
    assert.deepEqual(outcome.result.results.map((entry) => [entry.id, entry.status, entry.location.uri]), [
      [`${suiteId}#ok`, 'passed', 'app/src/test/java/com/example/AppTest.java'],
    ])
  } finally {
    env.dispose()
  }

  // 宿主 toolchain resolver + resolveJdk 注入（真实接线复用 Maven/Gradle toolchain provider 与 Java 的 JDK 产物）。
  const workspace = makeMemoryWorkspace({
    'settings.gradle': "rootProject.name = 'x'",
    'build.gradle': '',
    'app/src/test/java/com/example/AppTest.java': APP_SOURCE,
  })
  const execution = makeFakeExecution(async () => {
    workspace.files.set('app/build/test-results/test/TEST-com.example.AppTest.xml', APP_XML)
    return { exitCode: 0, stdout: '1 test completed\n', stderr: '', durationMs: 12 }
  })
  const toolchainCalls = []
  const provider = javaV2.createJavaTestProvider({
    ports: async () => ({ workspace: workspace.port, execution: execution.port }),
    settings: () => ({ gradleCommand: '/configured/gradle', mavenCommand: '/configured/mvn' }),
    resolveToolchain: async (kind, request) => {
      toolchainCalls.push({ kind, request })
      if (kind === 'gradle') {
        return {
          kind: 'gradle',
          path: '/resolved/gradle',
          env: {
            GRADLE_HOME: '/resolved/gradle',
            PATH: `/resolved/gradle/bin${path.delimiter}${process.env.PATH ?? ''}`,
          },
        }
      }
      if (kind === 'maven') return { kind: 'maven', path: '/resolved/mvn', env: { MAVEN_HOME: '/resolved/mvn' } }
      return undefined
    },
    resolveJdk: async () => '/artifacts/jdk-21/bin/java',
  })
  const runCtx = {
    root: '/ws',
    providerId: TEST_PROVIDER_ID,
    signal: new AbortController().signal,
    log: () => {},
    execution: execution.port,
  }
  const suiteId = 'app/src/test/java/com/example/AppTest.java#com.example.AppTest'
  const result = await provider.run({ root: '/ws', items: [`${suiteId}#ok`] }, runCtx)
  assert.equal(result.status, 'passed')
  assert.equal(toolchainCalls.length, 1)
  assert.equal(toolchainCalls[0].kind, 'gradle')
  assert.deepEqual(toolchainCalls[0].request.project, { toolchain: { gradle: '/configured/gradle' } })
  assert.equal(execution.requests[0].command, '/resolved/gradle')
  assert.equal(execution.requests[0].env.GRADLE_HOME, '/resolved/gradle')
  assert.equal(execution.requests[0].env.JAVA_HOME, '/artifacts/jdk-21')
  assert.equal(
    execution.requests[0].env.PATH.startsWith(`/artifacts/jdk-21/bin${path.delimiter}`),
    true,
  )
  assert.equal(execution.requests[0].env.PATH.startsWith(`/artifacts/jdk-21/bin${path.delimiter}`), true)
  assert.equal(execution.requests[0].env.PATH.includes('/resolved/gradle/bin'), true)

  // 宿主 toolchain 返回 undefined 时回退到设置 / wrapper；Maven 同样走 resolver。
  const workspaceMaven = makeMemoryWorkspace({
    'pom.xml': '<project/>',
    'mvnw': '#!/bin/sh\n',
    'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE,
  })
  const executionMaven = makeFakeExecution(async () => {
    workspaceMaven.files.set(
      'target/surefire-reports/TEST-com.example.CalcTest.xml',
      '<testsuite name="com.example.CalcTest"><testcase name="passes" classname="com.example.CalcTest" time="0.001"/></testsuite>',
    )
    return { exitCode: 0, stdout: 'Tests run: 1, Failures: 0, Errors: 0, Skipped: 0\n', stderr: '', durationMs: 9 }
  })
  const mavenResolved = []
  const mavenProvider = javaV2.createJavaTestProvider({
    ports: async () => ({ workspace: workspaceMaven.port, execution: executionMaven.port }),
    settings: () => ({}),
    resolveToolchain: async (kind) => {
      mavenResolved.push(kind)
      return undefined
    },
  })
  const mavenResult = await mavenProvider.run(
    { root: '/ws', items: [TEST_METHOD_ID('passes')] },
    { ...runCtx, providerId: 'java#test', execution: executionMaven.port },
  )
  assert.equal(mavenResult.status, 'passed')
  assert.deepEqual(mavenResolved, ['maven'])
  assert.equal(executionMaven.requests[0].command, '/ws/mvnw')
  assert.equal(executionMaven.requests[0].env, undefined, '没有 JDK 时不伪造 env')
  assert.deepEqual(executionMaven.requests[0].args, [
    '-B',
    '-Dtest=com.example.CalcTest#passes',
    '-DfailIfNoTests=false',
    '-Dsurefire.failIfNoSpecifiedTests=false',
    'test',
  ])

  // 直接调用：ctx.signal 已中止 → run 返回 cancelled；discover 抛 execution/cancelled；无端口 → permission-denied。
  const aborted = new AbortController()
  aborted.abort()
  const directNoPorts = javaV2.createJavaTestProvider()
  const cancelled = await directNoPorts.run(
    { root: '/ws', items: [] },
    { root: '/ws', providerId: TEST_PROVIDER_ID, signal: aborted.signal, log: () => {}, execution: executionMaven.port },
  )
  assert.equal(cancelled.status, 'cancelled')
  await assert.rejects(
    () => directNoPorts.discover({ root: '/ws' }, { root: '/ws', providerId: TEST_PROVIDER_ID, signal: aborted.signal, log: () => {} }),
    (error) => error instanceof sharedV2.ProviderError && error.failure.code === 'cancelled',
  )
  await assert.rejects(
    () =>
      directNoPorts.run(
        { root: '/ws', items: [] },
        { root: '/ws', providerId: TEST_PROVIDER_ID, signal: new AbortController().signal, log: () => {} },
      ),
    (error) => error instanceof sharedV2.ProviderError && error.failure.code === 'permission-denied',
  )
  await assert.rejects(
    () =>
      directNoPorts.discover(
        { root: '/ws' },
        { root: '/ws', providerId: TEST_PROVIDER_ID, signal: new AbortController().signal, log: () => {} },
      ),
    (error) => error instanceof sharedV2.ProviderError && error.failure.code === 'permission-denied',
  )
})

test('registerJavaV2：真实平台复用宿主 maven#toolchain provider；无源码类的报告结果补成派生 id', async () => {
  const workspace = makeMemoryWorkspace({
    'pom.xml': '<project/>',
    'mvnw': '#!/bin/sh\n',
    'src/test/java/com/example/CalcTest.java': TEST_CALC_SOURCE,
  })
  const execution = makeFakeExecution(async () => {
    workspace.files.set(
      'target/surefire-reports/TEST-com.example.CalcTest.xml',
      '<testsuite name="com.example.CalcTest"><testcase name="passes" classname="com.example.CalcTest" time="0.002"/></testsuite>',
    )
    return { exitCode: 0, stdout: 'Tests run: 1, Failures: 0, Errors: 0, Skipped: 0\n', stderr: '', durationMs: 8 }
  })
  const platform = new LanguagePlatform({ ports: { workspace: workspace.port, execution: execution.port } })
  const dispose = javaV2.registerJavaV2(platform)
  try {
    platform.setSettings(TEST_PROVIDER_ID, 'global', { mavenCommand: '/configured/mvn' })
    const toolchainRequests = []
    const toolchainDescriptor = {
      id: 'maven#toolchain',
      role: 'toolchain',
      name: 'Fake Maven toolchain',
      scope: 'workspace',
      capabilities: ['resolve'],
    }
    platform.registerProvider({
      descriptor: toolchainDescriptor,
      implementation: {
        ...toolchainDescriptor,
        async resolve(request) {
          toolchainRequests.push(request)
          return { kind: 'maven', path: '/host/mvn', env: { MAVEN_HOME: '/host/mvn' } }
        },
      },
      packId: 'maven',
      permissions: ['project.read', 'process.exec'],
    })
    const gateway = new RoleGateway(platform)
    const { result } = await gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(toolchainRequests.length, 1, 'gateway 只应向 maven#toolchain 求解析')
    assert.equal(toolchainRequests[0].root, '/ws')
    assert.deepEqual(toolchainRequests[0].project, { toolchain: { maven: '/configured/mvn' } })
    assert.equal(execution.requests[0].command, '/host/mvn')
    assert.equal(execution.requests[0].env.MAVEN_HOME, '/host/mvn')
    assert.equal(result.status, 'passed')
    assert.deepEqual(result.results.map((entry) => [entry.id, entry.status]), [
      [TEST_METHOD_ID('passes'), 'passed'],
    ])
  } finally {
    dispose()
  }

  // 发现阶段没有静态测试类（例如非标准源码布局），但构建产物里有报告：运行全部时补出结果 id，
  // 不伪装成某个源码方法（location 省略）。
  const env = setupJavaTestPlatform({
    files: { 'settings.gradle': "rootProject.name = 'x'", 'build.gradle': '' },
    handler: async () => {
      env.workspace.files.set(
        'build/test-results/test/TEST-ghost.GhostTest.xml',
        `<testsuite name="ghost.GhostTest" tests="2" failures="1">
  <testcase name="plain" classname="ghost.GhostTest" time="0.002"/>
  <testcase name="[1] x" classname="ghost.GhostTest" time="0.001"><failure message="nope"/></testcase>
</testsuite>`,
      )
      return { exitCode: 1, stdout: '2 tests completed, 1 failed\n', stderr: '', durationMs: 15 }
    },
  })
  try {
    const outcome = await env.gateway.testRun(TEST_PROVIDER_ID, { root: '/ws', items: [] })
    assert.equal(outcome.result.status, 'failed')
    assert.equal(outcome.result.failure, undefined)
    assert.deepEqual(outcome.result.results.map((entry) => [entry.id, entry.status, entry.location ?? null]), [
      ['ghost.GhostTest#report:plain', 'passed', null],
      ['ghost.GhostTest#report:[1] x', 'failed', null],
    ])
  } finally {
    env.dispose()
  }
})

test('discover（真实 workspace 端口）：Maven 夹具源码静态成树，不触发任何进程', async () => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const { createWorkspaceReadPort } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-java-maven-discover-'))
  try {
    const fixtureDir = fileURLToPath(new URL('./fixtures/maven-junit5/', import.meta.url))
    const workspaceRoot = path.join(tempRoot, 'ws')
    await fs.cp(fixtureDir, workspaceRoot, { recursive: true })
    const execution = makeFakeExecution(() => {
      throw new Error('discover must never execute a process')
    })
    const platform = new LanguagePlatform({
      ports: { workspace: createWorkspaceReadPort({ root: workspaceRoot }), execution: execution.port },
    })
    const dispose = javaV2.registerJavaV2(platform)
    try {
      const gateway = new RoleGateway(platform)
      const { items, issues } = await gateway.testDiscover({ root: workspaceRoot, languageId: 'java' })
      assert.deepEqual(issues, [])
      assert.equal(execution.requests.length, 0)
      assert.equal(items.length, 1)
      assert.equal(items[0].providerId, TEST_PROVIDER_ID)
      assert.deepEqual(items[0].items.map((suite) => [suite.label, suite.kind, suite.uri]), [
        ['MavenCalcTest', 'suite', 'src/test/java/com/example/MavenCalcTest.java'],
      ])
      assert.deepEqual(items[0].items[0].children.map((child) => child.label), [
        'passes',
        'fails',
        'skipped',
        'paramPass',
        'paramFail',
        'displayNamed',
      ])
      const dots = await gateway.testDiscover({
        root: workspaceRoot,
        languageId: 'java',
        uri: 'src/test/java/com/example/MavenCalcTest.java',
      })
      assert.equal(dots.items[0].items.length, 1)
    } finally {
      dispose()
    }
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('真实 Gradle + JDK JUnit 5 闭环（DSH_REAL_JAVA_TESTS=1）：发现 / 全部 / 失败 / 子集 / 重跑 / 未知 id', { skip: process.env.DSH_REAL_JAVA_TESTS !== '1' ? 'set DSH_REAL_JAVA_TESTS=1 to run the real Gradle/JDK test' : false, timeout: 180_000 }, async (t) => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const { createWorkspaceReadPort } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
  const { createExecutionPort } = await import('../../../base/dsh-ide-runs/lib/execution/port.js')
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  const accessOk = async (candidate) => {
    try {
      await fs.access(candidate)
      return true
    } catch {
      return false
    }
  }
  let gradle = process.env.DSH_REAL_GRADLE_PATH || ''
  if (gradle === '' || !(await accessOk(gradle))) {
    const preferred = `${home}/.gradle/wrapper/dists/gradle-8.9-bin/90cnw93cvbtalezasaz0blq0a/gradle-8.9/bin/gradle`
    gradle = (await accessOk(preferred)) ? preferred : ''
  }
  let jdk = process.env.DSH_REAL_JAVA_HOME || ''
  if (jdk === '' || !(await accessOk(path.join(jdk, 'bin', 'java')))) {
    const candidates = [`${home}/.dsh/toolchains/jdk-21/Contents/Home`, `${home}/.dsh/toolchains/jdk-21`]
    jdk = ''
    for (const candidate of candidates) {
      if (await accessOk(path.join(candidate, 'bin', 'java'))) {
        jdk = candidate
        break
      }
    }
  }
  if (gradle === '' || jdk === '') {
    t.skip(`real Gradle/JDK toolchain not found (gradle=${gradle || 'missing'}, jdk=${jdk || 'missing'})`)
    return
  }
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-java-gradle-real-'))
  const fixtureDir = fileURLToPath(new URL('./fixtures/gradle-junit5/', import.meta.url))
  const workspaceRoot = path.join(tempRoot, 'ws')
  await fs.cp(fixtureDir, workspaceRoot, { recursive: true })
  const realExecution = createExecutionPort()
  const requests = []
  const execution = {
    async exec(request) {
      requests.push(request)
      return await realExecution.exec(request)
    },
    start: (request) => realExecution.start(request),
  }
  const platform = new LanguagePlatform({
    ports: { workspace: createWorkspaceReadPort({ root: workspaceRoot }), execution },
  })
  const dispose = javaV2.registerJavaV2(platform)
  try {
    platform.setSettings(TEST_PROVIDER_ID, 'global', {
      gradleCommand: gradle,
      jdkPath: jdk,
      offline: true,
      timeoutMs: 120_000,
    })
    const gateway = new RoleGateway(platform)

    // 1) discover（静态，不触发进程）。
    const beforeDiscover = requests.length
    const discovered = await gateway.testDiscover({ root: workspaceRoot, languageId: 'java' })
    assert.equal(requests.length, beforeDiscover)
    assert.deepEqual(discovered.issues, [])
    assert.equal(discovered.items.length, 1)
    assert.equal(discovered.items[0].providerId, TEST_PROVIDER_ID)
    const suites = discovered.items[0].items
    assert.deepEqual(suites.map((suite) => suite.label), ['CalcTest', 'CalcTest.InnerTests', 'DynTests'])
    const calc = suites.find((suite) => suite.label === 'CalcTest')
    const nested = suites.find((suite) => suite.label === 'CalcTest.InnerTests')
    const dyn = suites.find((suite) => suite.label === 'DynTests')
    assert.equal(calc.uri, 'src/test/java/com/example/CalcTest.java')
    assert.equal(nested.uri, 'src/test/java/com/example/CalcTest.java')
    assert.deepEqual(calc.children.map((child) => child.label), [
      'passes',
      'fails',
      'skipped',
      'param',
      'paramFail',
      'repeated',
      'displayNamed',
      'dynamicFactory',
    ])
    assert.deepEqual(dyn.children.map((child) => child.label), ['myFactory', 'namedParam'])
    const methodId = (suite, name) => `${suite.id}#${name}`
    const calcId = calc.id
    const failsId = methodId(calc, 'fails')
    const passesId = methodId(calc, 'passes')
    const paramId = methodId(calc, 'param')
    const paramFailId = methodId(calc, 'paramFail')
    const innerId = methodId(nested, 'innerPass')

    // 2) 全部运行：真实 Gradle 离线执行 JUnit 5；单测失败不进整体 failure。
    const all = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: [] }, { timeoutMs: 120_000 })
    assert.equal(requests.length, beforeDiscover + 1)
    const allReq = requests.at(-1)
    assert.equal(allReq.command, gradle)
    assert.deepEqual(allReq.args, ['--console=plain', '--offline', '--no-daemon', 'cleanTest', 'test'])
    assert.equal(allReq.env.JAVA_HOME, jdk)
    assert.equal(allReq.env.PATH.startsWith(`${jdk}/bin${path.delimiter}`), true)
    assert.equal(allReq.cwd, workspaceRoot)
    assert.equal(allReq.timeoutMs, 120_000)
    const allResult = all.result
    assert.equal(allResult.status, 'failed')
    assert.equal(allResult.failure, undefined)
    assert.equal(typeof allResult.durationMs, 'number')
    assert.match(allResult.outputTail, /tests completed/u)
    const results = allResult.results
    assert.equal(results.length, 17)
    const byId = new Map(results.map((entry) => [entry.id, entry]))
    assert.equal(byId.get(passesId).status, 'passed')
    assert.equal(byId.get(failsId).status, 'failed')
    assert.match(byId.get(failsId).message, /expected: <5> but was: <4>/u)
    assert.equal(byId.get(methodId(calc, 'skipped')).status, 'skipped')
    assert.equal(byId.get(methodId(calc, 'displayNamed')).status, 'passed')
    assert.equal(byId.get(methodId(calc, 'dynamicFactory')).status, 'passed')
    assert.equal(byId.get(innerId).status, 'passed')
    for (const entry of results) {
      assert.equal(entry.location.uri.startsWith('src/test/java/com/example/'), true, entry.id)
      assert.ok(entry.location.range.start.line >= 0)
    }
    assert.ok(byId.get(failsId).location.range.start.line > 0)
    const failedIds = results.filter((entry) => entry.status === 'failed').map((entry) => entry.id)
    assert.equal(failedIds.length, 3)
    assert.equal(failedIds.includes(failsId), true)
    const reportFailed = results.filter((entry) => entry.id.includes('#report:') && entry.status === 'failed')
    assert.equal(reportFailed.length, 2)
    assert.equal(reportFailed.every((entry) => entry.message?.includes('expected: <true> but was: <false>') === true), true)

    // 3) 单方法通过 / 失败 + 单次参数化调用重跑。
    const singlePass = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: [passesId] }, { timeoutMs: 120_000 })
    assert.deepEqual(requests.at(-1).args, [
      '--console=plain',
      '--offline',
      '--no-daemon',
      ':cleanTest',
      ':test',
      '--tests',
      'com.example.CalcTest.passes',
    ])
    assert.equal(singlePass.result.status, 'passed')
    assert.equal(singlePass.result.failure, undefined)
    assert.deepEqual(singlePass.result.results.map((entry) => [entry.id, entry.status]), [[passesId, 'passed']])
    assert.match(singlePass.result.outputTail, /BUILD SUCCESSFUL/u)

    const singleFail = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: [paramFailId] }, { timeoutMs: 120_000 })
    assert.equal(singleFail.result.status, 'failed')
    assert.equal(singleFail.result.failure, undefined)
    assert.deepEqual(singleFail.result.results.map((entry) => [entry.id, entry.status]), [
      [`${paramFailId}[1]`, 'passed'],
      [`${paramFailId}[2]`, 'failed'],
    ])

    const invocation = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: [`${paramFailId}[2]`] }, { timeoutMs: 120_000 })
    assert.equal(invocation.result.status, 'failed')
    assert.equal(invocation.result.failure, undefined)
    assert.deepEqual(invocation.result.results.map((entry) => [entry.id, entry.status]), [[`${paramFailId}[2]`, 'failed']])

    // 4) 重跑失败 ids（方法 id + 报告派生 id 混合）：只返回选中的失败项。
    const rerun = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: failedIds }, { timeoutMs: 120_000 })
    assert.equal(rerun.result.status, 'failed')
    assert.equal(rerun.result.failure, undefined)
    assert.deepEqual(
      rerun.result.results.map((entry) => [entry.id, entry.status]),
      failedIds.map((id) => [id, 'failed']),
    )

    // 5) 未知 id：可读失败且不触发新进程。
    const countBeforeUnknown = requests.length
    const unknown = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: ['not-a-test#nope'] }, { timeoutMs: 120_000 })
    assert.equal(requests.length, countBeforeUnknown)
    assert.equal(unknown.result.status, 'failed')
    assert.equal(unknown.result.failure.code, 'invalid-request')
    assert.match(unknown.result.failure.message, /not-a-test#nope/u)
  } finally {
    dispose()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('真实 Gradle + JDK JUnit 5 取消（DSH_REAL_JAVA_TESTS=1）：慢测试运行中 abort → 子进程组终止且 provider 可继续使用', { skip: process.env.DSH_REAL_JAVA_TESTS !== '1' ? 'set DSH_REAL_JAVA_TESTS=1 to run the real Gradle/JDK cancel test' : false, timeout: 180_000 }, async (t) => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const { createWorkspaceReadPort } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
  const { createExecutionPort } = await import('../../../base/dsh-ide-runs/lib/execution/port.js')
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  const accessOk = async (candidate) => {
    try {
      await fs.access(candidate)
      return true
    } catch {
      return false
    }
  }
  let gradle = process.env.DSH_REAL_GRADLE_PATH || ''
  if (gradle === '' || !(await accessOk(gradle))) {
    const preferred = `${home}/.gradle/wrapper/dists/gradle-8.9-bin/90cnw93cvbtalezasaz0blq0a/gradle-8.9/bin/gradle`
    gradle = (await accessOk(preferred)) ? preferred : ''
  }
  let jdk = process.env.DSH_REAL_JAVA_HOME || ''
  if (jdk === '' || !(await accessOk(path.join(jdk, 'bin', 'java')))) {
    const candidates = [`${home}/.dsh/toolchains/jdk-21/Contents/Home`, `${home}/.dsh/toolchains/jdk-21`]
    jdk = ''
    for (const candidate of candidates) {
      if (await accessOk(path.join(candidate, 'bin', 'java'))) {
        jdk = candidate
        break
      }
    }
  }
  if (gradle === '' || jdk === '') {
    t.skip(`real Gradle/JDK toolchain not found (gradle=${gradle || 'missing'}, jdk=${jdk || 'missing'})`)
    return
  }
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-java-gradle-cancel-'))
  const fixtureDir = fileURLToPath(new URL('./fixtures/gradle-junit5/', import.meta.url))
  const workspaceRoot = path.join(tempRoot, 'ws')
  await fs.cp(fixtureDir, workspaceRoot, { recursive: true })
  // 临时副本中加入慢测试：测试方法真正开始执行时写 marker（证明取消发生在测试运行中，
  // 而不是 Gradle 启动阶段）；不改仓库内跟踪的 fixture。
  const markerPath = path.join(workspaceRoot, 'slow-test-started.marker')
  await fs.writeFile(
    path.join(workspaceRoot, 'src', 'test', 'java', 'com', 'example', 'SlowTest.java'),
    `package com.example;

import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;

class SlowTest {
    @Test
    void sleeps() throws Exception {
        Files.writeString(Path.of("slow-test-started.marker"), "started");
        Thread.sleep(30000);
    }
}
`,
  )
  const realExecution = createExecutionPort()
  const requests = []
  const settled = []
  const execution = {
    async exec(request) {
      requests.push(request)
      // 用 start 以便观察输出；close() 对应 exec 关闭 stdin 的语义。
      const handle = await realExecution.start(request)
      let output = ''
      handle.onStdout((chunk) => {
        output += chunk
      })
      handle.onStderr((chunk) => {
        output += chunk
      })
      await handle.close()
      const result = await handle.result
      settled.push({ request, result, output })
      return result
    },
    start: (request) => {
      requests.push(request)
      return realExecution.start(request)
    },
  }
  const platform = new LanguagePlatform({
    ports: { workspace: createWorkspaceReadPort({ root: workspaceRoot }), execution },
  })
  const dispose = javaV2.registerJavaV2(platform)
  try {
    platform.setSettings(TEST_PROVIDER_ID, 'global', {
      gradleCommand: gradle,
      jdkPath: jdk,
      offline: true,
      timeoutMs: 120_000,
    })
    const gateway = new RoleGateway(platform)
    const discovered = await gateway.testDiscover({ root: workspaceRoot, languageId: 'java' })
    assert.deepEqual(discovered.issues, [])
    const suites = discovered.items[0].items
    const calc = suites.find((suite) => suite.label === 'CalcTest')
    const slow = suites.find((suite) => suite.label === 'SlowTest')
    assert.ok(calc !== undefined, 'CalcTest should be discovered')
    assert.ok(slow !== undefined, 'SlowTest should be discovered')
    const passesId = `${calc.id}#passes`

    // 1) 启动全部运行；等待 SlowTest 真正开始执行（marker 文件出现）。
    const controller = new AbortController()
    const pending = gateway.testRun(
      TEST_PROVIDER_ID,
      { root: workspaceRoot, items: [] },
      { signal: controller.signal, timeoutMs: 150_000 },
    )
    const markerDeadline = Date.now() + 90_000
    while (!(await accessOk(markerPath))) {
      if (Date.now() > markerDeadline) {
        controller.abort()
        await pending.catch(() => {})
        assert.fail('SlowTest did not start within 90s (Gradle run may not have reached the test task)')
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.equal(settled.length, 0, 'the run must still be in flight while SlowTest sleeps')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].signal.aborted, false)

    // 2) 取消：gateway 以 cancelled 拒绝；执行端口杀死 Gradle 进程组并以 cancelled 结算。
    const abortAt = Date.now()
    controller.abort()
    let rejected
    try {
      await pending
    } catch (error) {
      rejected = error
    }
    assert.equal(rejected?.name, 'ProviderError')
    assert.equal(
      rejected?.failure?.code,
      'cancelled',
      `gateway.testRun should reject with failure.code cancelled, got ${String(rejected)}`,
    )
    const settleDeadline = Date.now() + 40_000
    while (settled.length === 0) {
      if (Date.now() > settleDeadline) {
        assert.fail('the cancelled Gradle execution did not settle within 40s')
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const outcome = settled[0]
    assert.equal(outcome.request.signal.aborted, true)
    assert.deepEqual(outcome.request.args, ['--console=plain', '--offline', '--no-daemon', 'cleanTest', 'test'])
    assert.equal(outcome.result.cancelled, true)
    assert.equal(outcome.result.timedOut, undefined)
    const cancelMs = Date.now() - abortAt
    assert.ok(cancelMs < 15_000, `cancelled Gradle run should settle quickly, took ${cancelMs}ms`)
    t.diagnostic(`cancel: settled in ${cancelMs}ms; exitCode=${outcome.result.exitCode ?? '-'} signal=${outcome.result.signal ?? '-'}`)

    // 3) 取消后同一 provider 仍可运行（无残留锁 / 进程组问题）：单项通过。
    const single = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: [passesId] }, { timeoutMs: 120_000 })
    assert.equal(single.result.status, 'passed')
    assert.equal(single.result.failure, undefined)
    assert.deepEqual(single.result.results.map((entry) => [entry.id, entry.status]), [[passesId, 'passed']])
    assert.deepEqual(requests.at(-1).args, [
      '--console=plain',
      '--offline',
      '--no-daemon',
      ':cleanTest',
      ':test',
      '--tests',
      'com.example.CalcTest.passes',
    ])
  } finally {
    dispose()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('真实 Maven + JDK JUnit 5 闭环（DSH_REAL_JAVA_TESTS=1）：默认联网解析依赖 / 发现 / 全部 / 子集 / 重跑 / 未知 id', { skip: process.env.DSH_REAL_JAVA_TESTS !== '1' ? 'set DSH_REAL_JAVA_TESTS=1 to run the real Maven/JDK test' : false, timeout: 180_000 }, async (t) => {
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const { createWorkspaceReadPort } = await import('../../../base/dsh-ide-languages/lib/host/ports.js')
  const { createExecutionPort } = await import('../../../base/dsh-ide-runs/lib/execution/port.js')
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  const accessOk = async (candidate) => {
    try {
      await fs.access(candidate)
      return true
    } catch {
      return false
    }
  }
  let maven = process.env.DSH_REAL_MAVEN_PATH || ''
  if (maven === '' || !(await accessOk(maven))) {
    const preferred = `${home}/.dsh/toolchains/apache-maven-3.9.9/bin/mvn`
    maven = (await accessOk(preferred)) ? preferred : ''
  }
  let jdk = process.env.DSH_REAL_JAVA_HOME || ''
  if (jdk === '' || !(await accessOk(path.join(jdk, 'bin', 'java')))) {
    const candidates = [`${home}/.dsh/toolchains/jdk-21/Contents/Home`, `${home}/.dsh/toolchains/jdk-21`]
    jdk = ''
    for (const candidate of candidates) {
      if (await accessOk(path.join(candidate, 'bin', 'java'))) {
        jdk = candidate
        break
      }
    }
  }
  if (maven === '' || jdk === '') {
    t.skip(`real Maven/JDK toolchain not found (maven=${maven || 'missing'}, jdk=${jdk || 'missing'})`)
    return
  }
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-java-maven-real-'))
  const fixtureDir = fileURLToPath(new URL('./fixtures/maven-junit5/', import.meta.url))
  const workspaceRoot = path.join(tempRoot, 'ws')
  // 不复制 target：必须真的重新编译和运行，不能读夹具里的旧报告。
  await fs.cp(fixtureDir, workspaceRoot, {
    recursive: true,
    filter: (source) => !source.split(path.sep).includes('target'),
  })
  const realExecution = createExecutionPort()
  const requests = []
  const execution = {
    async exec(request) {
      requests.push(request)
      return await realExecution.exec(request)
    },
    start: (request) => realExecution.start(request),
  }
  const platform = new LanguagePlatform({
    ports: { workspace: createWorkspaceReadPort({ root: workspaceRoot }), execution },
  })
  const dispose = javaV2.registerJavaV2(platform)
  try {
    // 不设置 offline：验证默认会像普通 mvn test 一样解析 / 下载缺失依赖（不传 -o）。
    platform.setSettings(TEST_PROVIDER_ID, 'global', {
      mavenCommand: maven,
      jdkPath: jdk,
      timeoutMs: 120_000,
    })
    const gateway = new RoleGateway(platform)

    // 1) discover（静态，不触发进程）。
    const beforeDiscover = requests.length
    const discovered = await gateway.testDiscover({ root: workspaceRoot, languageId: 'java' })
    assert.equal(requests.length, beforeDiscover)
    assert.deepEqual(discovered.issues, [])
    assert.equal(discovered.items.length, 1)
    assert.equal(discovered.items[0].providerId, TEST_PROVIDER_ID)
    const suites = discovered.items[0].items
    assert.deepEqual(suites.map((suite) => [suite.label, suite.uri]), [
      ['MavenCalcTest', 'src/test/java/com/example/MavenCalcTest.java'],
    ])
    const suite = suites[0]
    assert.deepEqual(suite.children.map((child) => child.label), [
      'passes',
      'fails',
      'skipped',
      'paramPass',
      'paramFail',
      'displayNamed',
    ])
    const suiteId = suite.id
    const methodId = (name) => `${suiteId}#${name}`
    const passesId = methodId('passes')
    const failsId = methodId('fails')
    const skippedId = methodId('skipped')
    const paramPassId = methodId('paramPass')
    const paramFailId = methodId('paramFail')
    const displayNamedId = methodId('displayNamed')

    // 2) 全部运行：真实 Maven 在线解析并执行 JUnit 5；单测失败不进整体 failure。
    const all = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: [] }, { timeoutMs: 120_000 })
    assert.equal(requests.length, beforeDiscover + 1)
    const allReq = requests.at(-1)
    assert.equal(allReq.command, maven)
    assert.deepEqual(allReq.args, ['-B', 'test'], '默认必须允许 Maven 解析缺失依赖（不能带 -o）')
    assert.equal(allReq.env.JAVA_HOME, jdk)
    assert.equal(allReq.env.PATH.startsWith(`${jdk}/bin${path.delimiter}`), true)
    assert.equal(allReq.cwd, workspaceRoot)
    assert.equal(allReq.timeoutMs, 120_000)
    const allResult = all.result
    assert.equal(allResult.status, 'failed')
    assert.equal(allResult.failure, undefined)
    assert.equal(typeof allResult.durationMs, 'number')
    assert.match(allResult.outputTail, /Tests run: 8/u)
    const results = allResult.results
    assert.equal(results.length, 8)
    const byId = new Map(results.map((entry) => [entry.id, entry]))
    assert.equal(byId.get(passesId).status, 'passed')
    assert.equal(byId.get(failsId).status, 'failed')
    assert.match(byId.get(failsId).message, /expected: <5> but was: <4>/u)
    assert.equal(byId.get(skippedId).status, 'skipped')
    assert.equal(byId.get(skippedId).message, 'not now')
    assert.equal(byId.get(`${paramPassId}[1]`).status, 'passed')
    assert.equal(byId.get(`${paramPassId}[2]`).status, 'passed')
    assert.equal(byId.get(`${paramFailId}[1]`).status, 'passed')
    assert.equal(byId.get(`${paramFailId}[2]`).status, 'failed')
    assert.match(byId.get(`${paramFailId}[2]`).message, /expected: <true> but was: <false>/u)
    assert.equal(byId.get(displayNamedId).status, 'passed')
    for (const entry of results) {
      assert.equal(entry.location.uri.startsWith('src/test/java/com/example/'), true, entry.id)
      assert.ok(entry.location.range.start.line >= 0)
    }
    assert.ok(byId.get(failsId).location.range.start.line > 0)
    const failedIds = results.filter((entry) => entry.status === 'failed').map((entry) => entry.id)
    assert.deepEqual(failedIds.sort(), [failsId, `${paramFailId}[2]`].sort())

    // 3) 单方法通过 + 单次参数化调用失败（只返回选中项）。
    const singlePass = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: [passesId] }, { timeoutMs: 120_000 })
    assert.deepEqual(requests.at(-1).args, [
      '-B',
      '-Dtest=com.example.MavenCalcTest#passes',
      '-DfailIfNoTests=false',
      '-Dsurefire.failIfNoSpecifiedTests=false',
      'test',
    ])
    assert.equal(singlePass.result.status, 'passed')
    assert.equal(singlePass.result.failure, undefined)
    assert.deepEqual(singlePass.result.results.map((entry) => [entry.id, entry.status]), [[passesId, 'passed']])

    const invocation = await gateway.testRun(TEST_PROVIDER_ID, {
      root: workspaceRoot,
      items: [`${paramFailId}[2]`],
    }, { timeoutMs: 120_000 })
    assert.deepEqual(requests.at(-1).args, [
      '-B',
      '-Dtest=com.example.MavenCalcTest#paramFail',
      '-DfailIfNoTests=false',
      '-Dsurefire.failIfNoSpecifiedTests=false',
      'test',
    ])
    assert.equal(invocation.result.status, 'failed')
    assert.equal(invocation.result.failure, undefined)
    assert.deepEqual(invocation.result.results.map((entry) => [entry.id, entry.status]), [
      [`${paramFailId}[2]`, 'failed'],
    ])

    // 4) 重跑失败 ids（方法 id + 参数化调用 id）：只返回选中的失败项。
    const rerun = await gateway.testRun(TEST_PROVIDER_ID, { root: workspaceRoot, items: failedIds }, { timeoutMs: 120_000 })
    assert.deepEqual(requests.at(-1).args, [
      '-B',
      '-Dtest=com.example.MavenCalcTest#fails,com.example.MavenCalcTest#paramFail',
      '-DfailIfNoTests=false',
      '-Dsurefire.failIfNoSpecifiedTests=false',
      'test',
    ])
    assert.equal(rerun.result.status, 'failed')
    assert.equal(rerun.result.failure, undefined)
    assert.deepEqual(
      rerun.result.results.map((entry) => [entry.id, entry.status]),
      failedIds.map((id) => [id, 'failed']),
    )

    // 5) 未知 id：可读失败且不触发新进程。
    const countBeforeUnknown = requests.length
    const unknown = await gateway.testRun(TEST_PROVIDER_ID, {
      root: workspaceRoot,
      items: ['not-a-test#nope'],
    }, { timeoutMs: 120_000 })
    assert.equal(requests.length, countBeforeUnknown)
    assert.equal(unknown.result.status, 'failed')
    assert.equal(unknown.result.failure.code, 'invalid-request')
    assert.match(unknown.result.failure.message, /not-a-test#nope/u)
  } finally {
    dispose()
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('Change Signature：异常列表解析、旧项保留 typeHandle、新异常按类型提交、非法输入可读拒绝', () => {
  assert.deepEqual(changeSignature.parseExceptionLines('java.io.IOException\n\n java.sql.SQLException '), {
    ok: true,
    types: ['java.io.IOException', 'java.sql.SQLException'],
  })
  assert.deepEqual(changeSignature.parseExceptionLines('   '), { ok: true, types: [] })
  const invalid = changeSignature.parseExceptionLines('java.io.IOException\nnot a type')
  assert.equal(invalid.ok, false)
  assert.match(invalid.message, /Exception line 2/u)
  const duplicate = changeSignature.parseExceptionLines('IOException\nIOException')
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.message, /repeats/u)

  const prepare = changeSignature.JAVA_CHANGE_SIGNATURE_OPERATIONS.find(
    (operation) => operation.id === 'dsh.refactor.prepareForm',
  )
  const apply = changeSignature.JAVA_CHANGE_SIGNATURE_OPERATIONS.find(
    (operation) => operation.id === 'dsh.refactor.applyForm',
  )
  assert.ok(prepare !== undefined && apply !== undefined)
  const info = {
    methodIdentifier: 'demo.Main#run',
    modifier: 'public',
    returnType: 'void',
    methodName: 'run',
    parameters: [],
    exceptions: [
      { type: 'java.io.IOException', typeHandleIdentifier: 'handle:IOException' },
      { type: 'java.sql.SQLException' },
    ],
  }
  const prepared = prepare.result?.(info, {})
  assert.ok(prepared !== null && typeof prepared === 'object' && prepared.form !== undefined)
  assert.equal(
    prepared.form.fields.find((field) => field.id === 'exceptions').value,
    'java.io.IOException\njava.sql.SQLException',
  )
  const context = { root: '/ws', lspUri: (uri) => `file:///ws/${uri}` }
  const baseInput = {
    uri: 'src/Main.java',
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    action: { kind: 'refactor.change.signature' },
    state: { info },
  }
  const changed = apply.params?.(
    {
      ...baseInput,
      values: {
        methodName: 'run',
        returnType: 'void',
        modifier: 'public',
        parameters: '',
        exceptions: 'IOException\njava.sql.SQLException\njava.net.URISyntaxException',
      },
    },
    context,
  )
  assert.ok(changed !== null && typeof changed === 'object')
  assert.deepEqual(changed.commandArguments[6], [
    { type: 'java.io.IOException', typeHandleIdentifier: 'handle:IOException' },
    { type: 'java.sql.SQLException' },
    { type: 'java.net.URISyntaxException' },
  ])
  const removed = apply.params?.(
    {
      ...baseInput,
      values: { methodName: 'run', returnType: 'void', modifier: 'public', parameters: '', exceptions: '' },
    },
    context,
  )
  assert.ok(removed !== null && typeof removed === 'object')
  assert.deepEqual(removed.commandArguments[6], [])
  assert.throws(
    () =>
      apply.params?.(
        {
          ...baseInput,
          values: { methodName: 'run', returnType: 'void', modifier: 'public', parameters: '', exceptions: 'bad type' },
        },
        context,
      ),
    /Exception line 1/u,
  )
})
