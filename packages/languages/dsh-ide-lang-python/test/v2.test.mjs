/**
 * Python 语言包 Language Platform v2（W5）测试。
 *
 * 覆盖：
 * - `dsh-pack.json` 与 `PYTHON_V2_MANIFEST` 深度相等、manifest 校验通过、语言/编辑器
 *   声明与 W2 的 `PYTHON_LANGUAGE_DESCRIPTOR` / `PYTHON_EDITOR_CONTRIBUTION` 一致；
 * - `registerPythonV2(new LanguagePlatform())` 后宿主对账、语言解析、Feature / 角色 /
 *   调试适配器解析、权限透传；
 * - 各 provider 的成功 / 不可用路径（pyright 托管布局、run 模板与 argv、工具链、
 *   debugpy 端点映射、debug-locator、knowledge 的懒绑定 workspace 端口）；
 * - 纯映射函数（v1 artifacts / install plan / inspection / LSP spec / run input /
 *   debug location / debug scenario）；
 * - dispose 幂等、注册冲突回滚、非法 manifest 的可读错误。
 *
 * 依赖编译产物：
 * - 宿主侧：`../lib/`（lead 统一构建）；本地验证可用 `PYTHON_V2_LIB=../.scratch/lib`
 *   指向临时编译目录；
 * - 客户端：`../.scratch/client/client/editor-language.js`（package test 脚本先编译）；
 * - `dsh-ide-languages/lib/host/kernel.js` 与 `lib/client/registry.js`（lead 构建）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const LIB = process.env.PYTHON_V2_LIB ?? '../lib'

const {
  validateManifest,
  languageDescriptorOf,
  providerDescriptorProblem,
  providerMatchesManifest,
  reconcileEditorManifest,
  DEBUG_ADAPTER_CAPABILITIES,
} = await import('@zhangzhian/dsh-ide-shared/language-v2')

const { PYTHON_V2_MANIFEST, PYTHON_PACK_ID } = await import(`${LIB}/v2/manifest.js`)
const {
  PYTHON_V2_PROVIDER_IDS,
  PYTHON_DEBUG_ADAPTER_CAPABILITIES,
  createPythonLanguageServerProvider,
  createPythonRunProvider,
  createPythonToolchainProvider,
  createPythonDebugAdapterProvider,
  createPythonDebugLocatorProvider,
  runTemplateOf,
  runArgvInputOf,
  toolchainResolveContextOf,
  debugEndpointOfScenario,
  debugScenarioOfSource,
  mapDebugAdapterLocation,
  mapLanguageServiceArtifact,
  mapLanguageServiceArtifactFact,
  mapLanguageServiceInspection,
  mapLanguageServiceInstallPlan,
  mapLanguageServiceSourceRoots,
  mapLspServerSpec,
} = await import(`${LIB}/v2/providers.js`)
const { assertPythonV2Manifest, registerPythonV2 } = await import(`${LIB}/v2/register.js`)
const v2Index = await import(`${LIB}/v2/index.js`)
const { PythonLanguageServiceHost } = await import(`${LIB}/language-service/definition.js`)
const { createPythonKnowledgeProvider } = await import(`${LIB}/knowledge.js`)
const { createPythonDebugRuntime } = await import(`${LIB}/debugpy.js`)
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const {
  PYTHON_LANGUAGE_DESCRIPTOR,
  PYTHON_EDITOR_CONTRIBUTION,
  registerPythonEditorLanguage,
} = await import('../.scratch/client/client/editor-language.js')
const { EditorLanguageRegistry } = await import('../../../base/dsh-ide-languages/lib/client/registry.js')

const HOME = '/home/w5'
const SERVER_BIN = `${HOME}/.dsh/dshIDE/language-servers/python/1.1.414/node_modules/.bin/pyright-langserver`
const PYRIGHT_PACKAGE_ROOT = `${HOME}/.dsh/dshIDE/language-servers/python/1.1.414/node_modules/pyright`
const PYRIGHT_SHA256 = 'bf5f473f6167c0d14175492c3263d783b4489a6956e1c06c18e15228e3a3fa42'

// ─────────────────────────── 夹具 ───────────────────────────

function makeCtx(providerId, overrides = {}) {
  return {
    root: '/workspace',
    languageId: 'python',
    providerId,
    signal: new AbortController().signal,
    log: () => {},
    ...overrides,
  }
}

function lspCtx(providerId = 'python#pyright', overrides = {}) {
  return {
    ...makeCtx(providerId),
    platform: 'linux',
    env: {},
    settings: {},
    ...overrides,
  }
}

/** 只读 ProbeFs：按绝对路径树（文件 → 内容；父目录自动登记）。 */
function probeFsOf(files) {
  const fileMap = new Map(Object.entries(files))
  const dirs = new Set(['/'])
  const addParents = (path) => {
    const parts = path.split('/').filter((part) => part !== '')
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(`/${parts.slice(0, index).join('/')}`)
    }
  }
  for (const path of fileMap.keys()) addParents(path)
  return {
    exists: async (path) => fileMap.has(path) || dirs.has(path),
    readText: async (path) => fileMap.get(path),
    stat: async (path) =>
      fileMap.has(path)
        ? { type: 'file' }
        : dirs.has(path)
          ? { type: 'directory' }
          : undefined,
    readDir: async (path) => {
      if (path === `${HOME}/.dsh/dshIDE/language-servers/python`) return ['1.1.414']
      return []
    },
  }
}

/** 本机 pyright 1.1.414 托管布局的内存副本；`installed: false` = 空树。 */
function pyrightProbeFs({ installed = true } = {}) {
  if (!installed) {
    return probeFsOf({})
  }
  return probeFsOf({
    [SERVER_BIN]: '#!/usr/bin/env node\n',
    [`${PYRIGHT_PACKAGE_ROOT}/package.json`]: JSON.stringify({ name: 'pyright', version: '1.1.414' }),
  })
}

function pyrightProvider({ installed = true } = {}) {
  const host = new PythonLanguageServiceHost({
    fs: () => pyrightProbeFs({ installed }),
    home: () => HOME,
    platform: () => 'linux',
  })
  return createPythonLanguageServerProvider({ host })
}

/** debugpy 运行时夹具：installer.inspect 的结论可控，不 spawn / 不写盘。 */
function debugRuntimeOf(available) {
  const resolution = available
    ? { kind: 'interpreter', version: '1.8.1' }
    : {
        kind: 'missing',
        reason: 'debugpy is not installed for this interpreter',
        command: 'python -m pip install debugpy',
        attempted: false,
      }
  return createPythonDebugRuntime({
    probe: () => ({ available, ...(available ? { version: '1.8.1' } : { reason: 'missing' }) }),
    interpreterExists: () => false,
    installer: {
      inspect: () => resolution,
      ensure: async () => resolution,
    },
  })
}

function runCtx() {
  return makeCtx(PYTHON_V2_PROVIDER_IDS.run)
}

// ─────────────────────────── manifest / 对账 ───────────────────────────

test('dsh-pack.json equals PYTHON_V2_MANIFEST and passes shared validation', () => {
  const parsed = JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
  assert.deepEqual(parsed, PYTHON_V2_MANIFEST)
  assert.equal(parsed.schemaVersion, 1)
  assert.equal(parsed.minPlatformVersion, '2.0.0')
  assert.equal(parsed.id, 'python')
  assert.equal(parsed.name, 'Python')
  assert.equal(PYTHON_PACK_ID, 'python')
  assert.deepEqual(parsed.languages, [{ id: 'python', name: 'Python', extensions: ['.py', '.pyi'] }])
  assert.deepEqual(parsed.editor, [
    { id: 'python-editor', languageId: 'python', syntax: true, snippets: ['snippets/python.json'] },
  ])
  assert.deepEqual(parsed.permissions, ['project.read', 'process.exec', 'external.read'])
  const validation = validateManifest(parsed)
  assert.equal(validation.ok, true, validation.ok ? '' : JSON.stringify(validation.issues))
  assert.equal(assertPythonV2Manifest(parsed), undefined)
  assert.equal(v2Index.PYTHON_V2_MANIFEST, PYTHON_V2_MANIFEST)
  assert.equal(typeof v2Index.registerPythonV2, 'function')
  assert.equal(typeof v2Index.createPythonLanguageServerProvider, 'function')
})

test('manifest providers declare honest capabilities and match W6 knowledge descriptor', () => {
  const byId = new Map(PYTHON_V2_MANIFEST.providers.map((provider) => [provider.id, provider]))
  assert.deepEqual([...byId.keys()], [
    'pyright',
    'refactor',
    'type-hierarchy',
    'ruff-format',
    'ruff-lint',
    'test',
    'run',
    'toolchain',
    'debugpy',
    'debug-locator',
    'knowledge',
  ])

  const pyright = byId.get('pyright')
  assert.equal(pyright.role, 'language-server')
  assert.deepEqual(pyright.languages, ['python'])
  assert.deepEqual(pyright.features.map((ref) => ref.id), [
    'definition',
    'declaration',
    'typeDefinition',
    'implementation',
    'references',
    'hover',
    'completion',
    'documentSymbols',
    'workspaceSymbols',
    'signatureHelp',
    'rename',
    'codeActions',
    'diagnostics',
    'documentHighlight',
    'callHierarchyPrepare',
    'callHierarchyIncomingCalls',
    'callHierarchyOutgoingCalls',
  ])
  assert.ok(pyright.features.every((ref) => ref.version === 1))
  for (const unsupported of [
    'formatting',
    'rangeFormatting',
    'inlayHints',
    'semanticTokens',
    'foldingRange',
    'selectionRange',
    'typeHierarchyPrepare',
    'typeHierarchySupertypes',
    'typeHierarchySubtypes',
  ]) {
    assert.equal(pyright.features.some((ref) => ref.id === unsupported), false, unsupported)
  }

  // 真实 pyright 1.1.414 不提供 refactor 动作；本包内置 companion LSP 只声明
  // codeActions（Extract Variable），不冒充 pyright、不声明其它 feature。
  const refactor = byId.get('refactor')
  assert.equal(refactor.role, 'language-server')
  assert.equal(refactor.name, 'Python refactorings')
  assert.equal(refactor.scope, 'language')
  assert.deepEqual(refactor.languages, ['python'])
  assert.deepEqual(refactor.features, [{ id: 'codeActions', version: 1 }])

  // 真实 pyright 1.1.414 没有 typeHierarchyProvider；类型层次由本包 native-semantic
  // provider 提供，只声明真实实现的三个 typeHierarchy feature，不声明 callHierarchy。
  const typeHierarchy = byId.get('type-hierarchy')
  assert.equal(typeHierarchy.role, 'native-semantic')
  assert.equal(typeHierarchy.name, 'Python type hierarchy')
  assert.equal(typeHierarchy.scope, 'language')
  assert.deepEqual(typeHierarchy.languages, ['python'])
  assert.deepEqual(typeHierarchy.features, [
    { id: 'typeHierarchyPrepare', version: 1 },
    { id: 'typeHierarchySupertypes', version: 1 },
    { id: 'typeHierarchySubtypes', version: 1 },
  ])

  // W4 外部工具：ruff 只声明真实提供的 feature（整文件格式化 / 诊断），不声明
  // rangeFormatting / codeActions；availability 为 auto（唯一候选，失败按 provider 归因）。
  const ruffFormat = byId.get('ruff-format')
  assert.equal(ruffFormat.role, 'formatter')
  assert.equal(ruffFormat.name, 'Ruff formatter')
  assert.equal(ruffFormat.scope, 'language')
  assert.deepEqual(ruffFormat.languages, ['python'])
  assert.deepEqual(ruffFormat.features, [{ id: 'formatting', version: 1 }])
  assert.equal(ruffFormat.availability, 'auto')
  const ruffLint = byId.get('ruff-lint')
  assert.equal(ruffLint.role, 'linter')
  assert.equal(ruffLint.name, 'Ruff linter')
  assert.equal(ruffLint.scope, 'language')
  assert.deepEqual(ruffLint.languages, ['python'])
  assert.deepEqual(ruffLint.features, [{ id: 'diagnostics', version: 1 }])
  assert.equal(ruffLint.availability, 'auto')
  for (const ruff of [ruffFormat, ruffLint]) {
    assert.equal(ruff.features.some((ref) => ref.id === 'rangeFormatting'), false)
    assert.equal(ruff.features.some((ref) => ref.id === 'codeActions'), false)
  }

  // W4 测试提供者：pytest 经 ExecutionPort，能力与 shared 的 test 角色词表一致。
  assert.deepEqual(byId.get('test'), {
    id: 'test',
    role: 'test',
    name: 'Python tests',
    scope: 'language',
    languages: ['python'],
    capabilities: ['discover', 'run', 'rerunFailed'],
    availability: 'auto',
    settingsSchema: 'settings/test.schema.json',
  })

  const debugpy = byId.get('debugpy')
  assert.deepEqual(debugpy.capabilities, PYTHON_DEBUG_ADAPTER_CAPABILITIES)
  assert.deepEqual(debugpy.capabilities, [
    'attach',
    'launch',
    'conditionalBreakpoints',
    'hitCondition',
    'logPoints',
    'evaluate',
  ])
  assert.ok(debugpy.capabilities.every((capability) => DEBUG_ADAPTER_CAPABILITIES.includes(capability)))
  assert.deepEqual(debugpy.targetKinds, ['process'])

  assert.deepEqual(byId.get('run').capabilities, ['templates', 'prepare', 'resolveArgv'])
  assert.deepEqual(byId.get('toolchain').capabilities, ['resolve', 'inspect'])
  assert.deepEqual(byId.get('debug-locator').capabilities, ['locate'])

  // W6 的 knowledge provider 必须与 manifest 逐字一致（id/name/scope/languages/capabilities）。
  const knowledge = createPythonKnowledgeProvider()
  const declared = byId.get('knowledge')
  assert.equal(knowledge.id, 'python#knowledge')
  assert.equal(knowledge.name, declared.name)
  assert.equal(knowledge.scope, declared.scope)
  assert.deepEqual(knowledge.languages, declared.languages)
  assert.deepEqual(knowledge.capabilities, declared.capabilities)
  assert.equal(declared.role, 'knowledge')
})

test('manifest language/editor match W2 Python contribution and client registry reconciles', () => {
  assert.deepEqual(languageDescriptorOf(PYTHON_V2_MANIFEST.languages[0]), PYTHON_LANGUAGE_DESCRIPTOR)

  const editor = PYTHON_V2_MANIFEST.editor[0]
  assert.equal(editor.id, PYTHON_EDITOR_CONTRIBUTION.id)
  assert.equal(editor.languageId, PYTHON_EDITOR_CONTRIBUTION.languageId)
  assert.deepEqual(editor.snippets, [...(PYTHON_EDITOR_CONTRIBUTION.snippets ?? [])])
  assert.equal(editor.syntax, PYTHON_EDITOR_CONTRIBUTION.syntax !== undefined)

  const pure = reconcileEditorManifest(PYTHON_V2_MANIFEST, [
    { id: PYTHON_EDITOR_CONTRIBUTION.id, languageId: PYTHON_EDITOR_CONTRIBUTION.languageId },
  ])
  assert.equal(pure.ok, true, JSON.stringify(pure.issues))

  const registry = new EditorLanguageRegistry()
  const dispose = registerPythonEditorLanguage(registry)
  try {
    const reconciliation = registry.reconcileManifest(PYTHON_V2_MANIFEST)
    assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation.issues))
    assert.equal(registry.get('python')?.id, 'python-editor')
    assert.deepEqual(registry.snippetsOf('python'), ['snippets/python.json'])
  } finally {
    dispose()
  }
})

test('registerPythonV2 registers everything and host reconcile resolves all roles', () => {
  const platform = new LanguagePlatform()
  const registration = registerPythonV2(platform)
  try {
    assert.equal(registration.manifest, PYTHON_V2_MANIFEST)
    assert.deepEqual(registration.language, languageDescriptorOf(PYTHON_V2_MANIFEST.languages[0]))
    assert.deepEqual(registration.providers.map((provider) => provider.id), [
      'python#pyright',
      'python#refactor',
      'python#type-hierarchy',
      'python#ruff-format',
      'python#ruff-lint',
      'python#test',
      'python#run',
      'python#toolchain',
      'python#debugpy',
      'python#debug-locator',
      'python#knowledge',
    ])
    for (const provider of registration.providers) {
      assert.equal(providerDescriptorProblem(provider), undefined)
      assert.equal(providerMatchesManifest(PYTHON_V2_MANIFEST, provider), undefined)
      assert.equal(platform.provider(provider.id)?.implementation, provider)
    }

    const reconciliation = platform.reconcile('python')
    assert.equal(reconciliation.ok, true, JSON.stringify(reconciliation.issues))
    assert.equal(platform.manifestOf('python'), PYTHON_V2_MANIFEST)
    assert.equal(platform.languageOf('a.py'), 'python')
    assert.equal(platform.languageOf('dir/a.PY'), 'python')
    assert.equal(platform.languageOf('a.pyi'), 'python')
    assert.equal(platform.languageOf('a.txt'), undefined)

    assert.deepEqual(platform.resolveFeatureProviders('definition', 1, 'python'), ['python#pyright'])
    assert.deepEqual(platform.resolveFeatureProviders('signatureHelp', 1, 'python'), ['python#pyright'])
    assert.deepEqual(platform.resolveFeatureProviders('codeActions', 1, 'python'), [
      'python#pyright',
      'python#refactor',
    ])
    for (const callFeature of [
      'callHierarchyPrepare',
      'callHierarchyIncomingCalls',
      'callHierarchyOutgoingCalls',
    ]) {
      assert.deepEqual(platform.resolveFeatureProviders(callFeature, 1, 'python'), ['python#pyright'])
    }
    for (const typeFeature of [
      'typeHierarchyPrepare',
      'typeHierarchySupertypes',
      'typeHierarchySubtypes',
    ]) {
      assert.deepEqual(platform.resolveFeatureProviders(typeFeature, 1, 'python'), [
        'python#type-hierarchy',
      ])
    }
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'python'), [
      'python#pyright',
      'python#ruff-lint',
    ])
    assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, 'python'), [
      'python#ruff-format',
    ])

    for (const capability of ['discover', 'run', 'rerunFailed']) {
      assert.deepEqual(
        platform.resolveRoleProviders('test', { languageId: 'python', capability }),
        ['python#test'],
      )
    }
    assert.deepEqual(
      platform.resolveRoleProviders('run', { languageId: 'python', capability: 'templates' }),
      ['python#run'],
    )
    assert.deepEqual(
      platform.resolveRoleProviders('run', { languageId: 'python', capability: 'resolveArgv' }),
      ['python#run'],
    )
    assert.deepEqual(
      platform.resolveRoleProviders('toolchain', { languageId: 'python', capability: 'resolve' }),
      ['python#toolchain'],
    )
    assert.deepEqual(
      platform.resolveRoleProviders('debug-adapter', {
        languageId: 'python',
        capability: 'launch',
        targetKind: 'process',
      }),
      ['python#debugpy'],
    )
    // 条件断点 / 命中次数 / 日志点由 debugpy 1.8.21 的 initialize 声明并实测可用；
    // 九项词表里仍为 false 的能力（如 setVariable）不虚报。
    for (const capability of ['conditionalBreakpoints', 'hitCondition', 'logPoints']) {
      assert.deepEqual(
        platform.resolveRoleProviders('debug-adapter', {
          languageId: 'python',
          capability,
        }),
        ['python#debugpy'],
      )
    }
    assert.deepEqual(
      platform.resolveRoleProviders('debug-adapter', {
        languageId: 'python',
        capability: 'setVariable',
      }),
      [],
    )
    assert.deepEqual(
      platform.resolveRoleProviders('debug-locator', { languageId: 'python', capability: 'locate' }),
      ['python#debug-locator'],
    )
    assert.deepEqual(
      platform.resolveRoleProviders('knowledge', { languageId: 'python', capability: 'docs' }),
      ['python#knowledge'],
    )
    assert.deepEqual(
      platform.resolveRoleProviders('knowledge', { languageId: 'python', capability: 'context' }),
      ['python#knowledge'],
    )

    const selection = platform.selectDebugAdapter('python', 'process')
    assert.equal(selection.kind, 'selected')
    assert.equal(selection.kind === 'selected' ? selection.provider.id : undefined, 'python#debugpy')
    assert.equal(selection.kind === 'selected' ? selection.reason : undefined, 'only')
    assert.equal(platform.selectDebugAdapter('python', 'browser').kind, 'none')

    for (const provider of platform.providers()) {
      assert.deepEqual(provider.permissions, PYTHON_V2_MANIFEST.permissions)
    }
  } finally {
    registration.dispose()
  }
  // dispose 幂等且清理干净。
  registration.dispose()
  assert.equal(platform.manifestOf('python'), undefined)
  assert.equal(platform.language('python'), undefined)
  assert.equal(platform.providers().length, 0)
  assert.equal(platform.reconcile('python').ok, false)
})

test('registerPythonV2 rejects invalid manifests readably and rolls back partial registration', () => {
  const platform = new LanguagePlatform()
  const invalid = { ...PYTHON_V2_MANIFEST, schemaVersion: 2 }
  assert.throws(
    () => registerPythonV2(platform, { manifest: invalid }),
    /Python v2 manifest is invalid:.*schemaVersion/s,
  )
  assert.equal(platform.manifestOf('python'), undefined)
  assert.equal(platform.language('python'), undefined)
  assert.equal(platform.providers().length, 0)
  assert.throws(() => assertPythonV2Manifest(invalid), /manifest is invalid/)

  // provider 阶段冲突：已注册的 python#run 使注册中途失败；manifest / language / pyright 必须回滚。
  const conflictPlatform = new LanguagePlatform()
  const existingRun = createPythonRunProvider()
  conflictPlatform.registerProvider({
    descriptor: existingRun,
    implementation: existingRun,
    packId: 'python',
  })
  assert.throws(() => registerPythonV2(conflictPlatform), /python#run.*already registered/s)
  assert.equal(conflictPlatform.manifestOf('python'), undefined)
  assert.equal(conflictPlatform.language('python'), undefined)
  assert.deepEqual(
    conflictPlatform.providers().map((provider) => provider.descriptor.id),
    ['python#run'],
  )
})

// ─────────────────────────── pyright provider ───────────────────────────

test('pyright provider maps v1 host resolution into v2 launch spec and artifacts', async () => {
  const provider = pyrightProvider()
  assert.equal(provider.id, 'python#pyright')
  assert.equal(provider.role, 'language-server')
  assert.deepEqual(provider.languages, ['python'])
  assert.deepEqual(
    provider.features,
    PYTHON_V2_MANIFEST.providers.find((entry) => entry.id === 'pyright').features,
  )

  const ctx = lspCtx()
  const launch = await provider.resolveServer(ctx)
  assert.ok(launch, '托管 pyright 应解析出启动规格')
  assert.equal(launch.command, SERVER_BIN)
  assert.deepEqual(launch.args, ['--stdio'])
  assert.equal(launch.transport, 'stdio')
  assert.deepEqual(launch.initializationOptions, { disablePullDiagnostics: true })
  assert.deepEqual(launch.settings, { python: {} })
  assert.deepEqual(launch.env, {})
  assert.equal(launch.artifacts?.length, 2)

  const serverArtifact = launch.artifacts.find((artifact) => artifact.role === 'server')
  const runtimeArtifact = launch.artifacts.find((artifact) => artifact.role === 'runtime')
  assert.ok(serverArtifact)
  assert.ok(runtimeArtifact)
  assert.equal(serverArtifact.id, 'server')
  assert.equal(serverArtifact.auto.kind, 'managed')
  if (serverArtifact.auto.kind === 'managed') {
    assert.equal(serverArtifact.auto.install.kind, 'package')
    assert.equal(serverArtifact.auto.install.package, 'pyright')
    assert.equal(serverArtifact.auto.install.version, '1.1.414')
    assert.equal(serverArtifact.auto.install.sha256, PYRIGHT_SHA256)
    assert.equal(serverArtifact.auto.install.metadata.manager, 'npm')
    assert.equal(serverArtifact.auto.install.metadata.bin, 'pyright-langserver')
    assert.equal(serverArtifact.auto.install.metadata.verification, 'root-sha256')
  }
  assert.equal(runtimeArtifact.id, 'python')
  assert.equal(runtimeArtifact.auto.kind, 'discover')
  assert.equal(runtimeArtifact.requiredForStartup, false)
  assert.match(runtimeArtifact.auto.reason, /interpreter/u)

  const serverFact = await serverArtifact.inspect(ctx)
  assert.equal(serverFact.present, true)
  assert.equal(serverFact.version, '1.1.414')
  assert.equal(serverFact.path, SERVER_BIN)
  const runtimeFact = await runtimeArtifact.inspect(ctx)
  assert.equal(runtimeFact.present, false)
  assert.match(runtimeFact.reason, /interpreter/u)

  assert.deepEqual(await provider.settingsFor(ctx), { python: {} })
  const inspection = await provider.inspect(ctx)
  assert.equal(inspection.available, true)
  assert.equal(inspection.version, '1.1.414')
  assert.equal(inspection.source, 'global')
  assert.match(inspection.reason, /pyrightconfig|interpreter/u)
  const roots = await provider.sourceRoots(ctx)
  assert.ok(roots.some((root) => root.kind === 'server' && root.path === PYRIGHT_PACKAGE_ROOT))

  // 没有 pyright：resolveServer 返回 undefined（不抛），inspect 给出可读原因。
  const missing = pyrightProvider({ installed: false })
  assert.equal(await missing.resolveServer(ctx), undefined)
  const missingInspection = await missing.inspect(ctx)
  assert.equal(missingInspection.available, false)
  assert.match(missingInspection.reason, /pyright|not available|not installed/iu)
})

test('pure v1→v2 mapping helpers preserve facts', async () => {
  const rootShaPlan = {
    kind: 'package',
    manager: 'npm',
    package: 'pyright',
    version: '1.1.414',
    bin: 'pyright-langserver',
    verification: 'root-sha256',
    integrity: { url: 'https://example.test/pyright.tgz', sha256: 'abc123' },
    license: 'MIT',
  }
  assert.deepEqual(mapLanguageServiceInstallPlan(rootShaPlan, 'pyright language server'), {
    kind: 'package',
    label: 'pyright language server',
    version: '1.1.414',
    package: 'pyright',
    url: 'https://example.test/pyright.tgz',
    sha256: 'abc123',
    metadata: {
      manager: 'npm',
      bin: 'pyright-langserver',
      verification: 'root-sha256',
      license: 'MIT',
    },
  })

  const managerPlan = {
    kind: 'package',
    manager: 'npm',
    package: 'some-server',
    version: '1.0.0',
    bin: 'some-server',
    verification: 'manager',
    reason: 'no pinned root hash',
  }
  const mappedManager = mapLanguageServiceInstallPlan(managerPlan)
  assert.equal(mappedManager.sha256, undefined)
  assert.equal(mappedManager.metadata.reason, 'no pinned root hash')
  assert.equal(mappedManager.metadata.verification, 'manager')

  const artifactPlan = { kind: 'artifact', verification: 'sha256', candidates: async () => [] }
  const mappedArtifactPlan = mapLanguageServiceInstallPlan(artifactPlan, 'java')
  assert.equal(mappedArtifactPlan.kind, 'artifact')
  assert.equal(mappedArtifactPlan.label, 'java')
  assert.equal(mappedArtifactPlan.metadata.verification, 'sha256')
  assert.equal(typeof mappedArtifactPlan.metadata.candidates, 'function')

  // v1 的 options / clientCapabilities 在 v2 没有对应字段：不丢其它事实。
  const mappedSpec = mapLspServerSpec(
    {
      command: '/bin/pyright',
      args: ['--stdio'],
      env: { PATH: '/bin' },
      initializationOptions: { a: 1 },
      settings: { python: {} },
      languageIdMap: { python: 'python' },
      options: { private: true },
      clientCapabilities: { extra: true },
    },
    [],
  )
  assert.deepEqual(mappedSpec, {
    command: '/bin/pyright',
    args: ['--stdio'],
    env: { PATH: '/bin' },
    initializationOptions: { a: 1 },
    settings: { python: {} },
    languageIdMap: { python: 'python' },
    transport: 'stdio',
  })

  const v1Artifact = {
    id: 'server',
    role: 'server',
    label: 'pyright',
    labelKey: 'languageService.python.artifact.server.label',
    auto: { kind: 'managed', install: rootShaPlan },
    inspect: async () => ({ available: true, path: '/bin/pyright', version: '1.1.414', source: 'managed' }),
  }
  const mappedArtifact = mapLanguageServiceArtifact(v1Artifact)
  assert.equal(mappedArtifact.auto.kind, 'managed')
  assert.deepEqual(await mappedArtifact.inspect(lspCtx()), {
    present: true,
    path: '/bin/pyright',
    version: '1.1.414',
  })

  const discoverArtifact = mapLanguageServiceArtifact({
    id: 'python',
    role: 'runtime',
    label: 'Python interpreter',
    labelKey: 'k',
    auto: { kind: 'discover', reason: 'cannot manage' },
    requiredForStartup: false,
    inspect: async () => ({ available: false, source: 'missing', reason: 'not found' }),
  })
  assert.equal(discoverArtifact.auto.kind, 'discover')
  assert.equal(discoverArtifact.requiredForStartup, false)
  assert.deepEqual(await discoverArtifact.inspect(lspCtx()), { present: false, reason: 'not found' })

  assert.deepEqual(mapLanguageServiceArtifactFact({ available: false, source: 'missing', reason: 'nope' }), {
    present: false,
    reason: 'nope',
  })
  assert.deepEqual(
    mapLanguageServiceInspection({ available: true, version: '1.1.414', source: 'global', hint: 'facts' }),
    { available: true, version: '1.1.414', source: 'global', reason: 'facts' },
  )
  assert.deepEqual(mapLanguageServiceInspection({ available: false, reason: 'missing', hint: 'install it' }), {
    available: false,
    reason: 'missing; install it',
  })
  assert.deepEqual(mapLanguageServiceSourceRoots([{ path: '/p', kind: 'server', label: 'pyright' }]), [
    { path: '/p', kind: 'server', label: 'pyright' },
  ])
})

// ─────────────────────────── run provider ───────────────────────────

test('run provider maps templates/prepare/resolveArgv through v1 run types', async () => {
  const provider = createPythonRunProvider()
  assert.equal(provider.id, 'python#run')
  assert.equal(provider.role, 'run')
  assert.deepEqual(provider.capabilities, ['templates', 'prepare', 'resolveArgv'])
  const ctx = runCtx()

  const templates = await provider.templates({ root: '/workspace', languageId: 'python' }, ctx)
  assert.deepEqual(templates, [
    {
      id: 'python',
      label: 'Python',
      via: 'python',
      toolchainKind: 'python',
      debuggable: true,
      argvAtLaunch: true,
    },
  ])
  assert.deepEqual(await provider.templates({ root: '/workspace', languageId: 'java' }, ctx), [])

  assert.deepEqual(
    await provider.prepare({ root: '/workspace', templateId: 'python', config: {}, env: {} }, ctx),
    { ok: true },
  )
  const unknownPrepare = await provider.prepare(
    { root: '/workspace', templateId: 'nope', config: {}, env: {} },
    ctx,
  )
  assert.equal(unknownPrepare.ok, false)
  assert.match(unknownPrepare.reason, /unknown Python run template/u)
  assert.equal(unknownPrepare.failure.code, 'not-found')
  assert.equal(unknownPrepare.failure.providerId, 'python#run')

  const ok = await provider.resolveArgv(
    {
      root: '/workspace',
      templateId: 'python',
      platform: 'linux',
      config: {
        anchor: { file: 'main.py' },
        cwd: '',
        env: {},
        programArgs: ['--flag'],
        run: { via: 'python', argv: [] },
      },
    },
    ctx,
  )
  assert.deepEqual(ok, {
    ok: true,
    argv: ['python3', 'main.py', '--flag'],
    cwd: '',
    display: 'python3 main.py --flag',
  })

  const withToolchain = await provider.resolveArgv(
    {
      root: '/workspace',
      templateId: 'python',
      platform: 'linux',
      config: { file: 'pkg/app.py', module: 'pkg.app', args: ['--x'] },
      toolchain: { path: '/venv/bin/python' },
    },
    ctx,
  )
  assert.deepEqual(withToolchain, {
    ok: true,
    argv: ['/venv/bin/python', '-m', 'pkg.app', '--x'],
    cwd: '',
    display: '/venv/bin/python -m pkg.app --x',
  })

  const failure = await provider.resolveArgv(
    { root: '/workspace', templateId: 'python', platform: 'linux', config: {} },
    ctx,
  )
  assert.equal(failure.ok, false)
  assert.match(failure.reason, /no source file or module/u)

  const debugNoPort = await provider.resolveArgv(
    {
      root: '/workspace',
      templateId: 'python',
      platform: 'linux',
      config: { anchor: { file: 'main.py' } },
      mode: 'debug',
    },
    ctx,
  )
  assert.equal(debugNoPort.ok, false)
  assert.match(debugNoPort.reason, /debug port/u)

  const unknown = await provider.resolveArgv(
    { root: '/workspace', templateId: 'nope', platform: 'linux', config: {} },
    ctx,
  )
  assert.equal(unknown.ok, false)
  assert.equal(unknown.kind, 'configuration')
  assert.match(unknown.reason, /unknown Python run template/u)

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() =>
    provider.templates({ root: '/workspace' }, { ...ctx, signal: controller.signal }),
  )
})

test('runArgvInputOf maps v2 request to a LaunchConfig-compatible v1 input', () => {
  const input = runArgvInputOf({
    root: '/workspace',
    templateId: 'python',
    platform: 'linux',
    config: {
      anchor: { file: 'app/main.py', line: 3 },
      cwd: 'app',
      env: { A: '1', B: 2 },
      programArgs: ['--x'],
      vmArgs: ['-X'],
      run: { via: 'python', module: 'app.main', argv: [] },
      origin: 'gutter',
    },
    toolchain: { runtime: '/venv/bin/python', env: { B: '2', C: '3' } },
    mode: 'debug',
    debugPort: 9999,
  })
  assert.equal(input.root, '/workspace')
  assert.equal(input.config.kind, 'python')
  assert.equal(input.config.origin, 'gutter')
  assert.deepEqual(input.config.anchor, { file: 'app/main.py', line: 3 })
  assert.equal(input.config.cwd, 'app')
  assert.deepEqual(input.config.env, { A: '1' })
  assert.deepEqual(input.config.programArgs, ['--x'])
  assert.deepEqual(input.config.vmArgs, ['-X'])
  assert.equal(input.config.run.via, 'python')
  assert.equal(input.config.run.module, 'app.main')
  assert.deepEqual(input.toolchain, { runtime: '/venv/bin/python', env: { B: '2', C: '3' } })
  assert.equal(input.mode, 'debug')
  assert.equal(input.debugPort, 9999)

  // 顶层 file/module/args 别名 + 无 toolchain 时保留空对象（run.ts 回退裸 python3）。
  const aliased = runArgvInputOf({
    root: '/workspace',
    templateId: 'python',
    platform: 'darwin',
    config: { file: 'script.py', args: ['a', 'b'] },
  })
  assert.deepEqual(aliased.config.anchor, { file: 'script.py' })
  assert.deepEqual(aliased.config.programArgs, ['a', 'b'])
  assert.deepEqual(aliased.toolchain, {})
  assert.equal(aliased.mode, undefined)

  // runTemplateOf：via 的 argvAtLaunch 提升到模板。
  const template = runTemplateOf(
    {
      id: 'python',
      label: 'Python',
      via: 'python',
      toolchainKind: 'python',
      debuggable: true,
    },
    { id: 'python', label: 'Python', mode: 'spawn', argvAtLaunch: true },
  )
  assert.equal(template.argvAtLaunch, true)
  assert.equal(template.debuggable, true)
})

// ─────────────────────────── toolchain provider ───────────────────────────

test('toolchain provider maps explicit project/global settings and envOf', async () => {
  const files = new Set(['/workspace/.venv/bin/python'])
  const fs = {
    resolve: async (path, options) =>
      path.startsWith('/') ? path : `${options?.cwd ?? ''}/${path}`.replace(/\/{2,}/gu, '/'),
    stat: async (target) => (files.has(target) ? { type: 'file' } : undefined),
    readText: async () => '',
    listDir: async () => [],
  }
  const runs = []
  const provider = createPythonToolchainProvider({
    fs: () => fs,
    run: async (argv, options) => {
      runs.push({ argv, options })
      return { code: 0, out: 'Python 3.11.5', err: '' }
    },
  })
  assert.equal(provider.id, 'python#toolchain')
  assert.equal(provider.role, 'toolchain')
  assert.deepEqual(provider.capabilities, ['resolve', 'inspect'])
  const ctx = makeCtx(PYTHON_V2_PROVIDER_IDS.toolchain)

  const request = {
    root: '/workspace',
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    project: { python: '/workspace/.venv' },
    global: {},
  }
  const resolved = await provider.resolve(request, ctx)
  assert.ok(resolved)
  assert.equal(resolved.kind, 'python')
  assert.equal(resolved.path, '/workspace/.venv/bin/python')
  assert.equal(resolved.source, 'project')
  assert.equal(resolved.env.VIRTUAL_ENV, '/workspace/.venv')
  assert.match(resolved.env.PATH, /^\/workspace\/\.venv\/bin:/u)

  const inspection = await provider.inspect(request, ctx)
  assert.deepEqual(inspection, {
    available: true,
    path: '/workspace/.venv/bin/python',
    version: '3.11.5',
  })
  assert.deepEqual(runs[0].argv, ['/workspace/.venv/bin/python', '--version'])

  const fromGlobal = await provider.resolve(
    { root: '/workspace', platform: 'linux', env: {}, global: { path: '/workspace/.venv' } },
    ctx,
  )
  assert.equal(fromGlobal.path, '/workspace/.venv/bin/python')
  assert.equal(fromGlobal.source, 'global')

  assert.equal(
    await provider.resolve({ root: '/workspace', platform: 'linux', env: {} }, ctx),
    undefined,
  )
  const missing = await provider.inspect({ root: '/workspace', platform: 'linux', env: {} }, ctx)
  assert.equal(missing.available, false)
  assert.match(missing.reason, /no Python interpreter/u)

  assert.deepEqual(
    toolchainResolveContextOf({
      root: '/w',
      platform: 'win32',
      env: {},
      project: { python: 'C:\\venv', other: 1 },
      global: { path: 'C:\\py', venv: 'C:\\v', packageManager: 'uv' },
    }),
    {
      root: '/w',
      platform: 'win32',
      projectToolchain: { python: 'C:\\venv' },
      settings: { path: 'C:\\py', venv: 'C:\\v', packageManager: 'uv' },
    },
  )
  assert.deepEqual(
    toolchainResolveContextOf({
      root: '/w',
      platform: 'linux',
      env: {},
      project: { toolchain: { python: '/nested' }, python: '/top' },
      global: { python: { path: '/g', venv: '/v' } },
    }),
    {
      root: '/w',
      platform: 'linux',
      projectToolchain: { python: '/top' },
      settings: { path: '/g', venv: '/v' },
    },
  )
})

// ─────────────────────────── debug adapter / locator ───────────────────────────

test('debug-adapter maps debugpy TCP locations and reports missing runtime', async () => {
  const provider = createPythonDebugAdapterProvider({ debug: debugRuntimeOf(true) })
  assert.equal(provider.id, 'python#debugpy')
  assert.equal(provider.role, 'debug-adapter')
  assert.deepEqual(provider.targetKinds, ['process'])
  assert.deepEqual(provider.capabilities, [
    'attach',
    'launch',
    'conditionalBreakpoints',
    'hitCondition',
    'logPoints',
    'evaluate',
  ])
  assert.ok(provider.capabilities.every((capability) => DEBUG_ADAPTER_CAPABILITIES.includes(capability)))
  const ctx = makeCtx(PYTHON_V2_PROVIDER_IDS.debugAdapter)

  const attachScenario = {
    id: 's',
    label: 'S',
    languageId: 'python',
    targetKind: 'process',
    request: { kind: 'attach', env: { DEBUGPY_HOST: '127.0.0.1', DEBUGPY_PORT: '5678' } },
    target: { kind: 'process' },
  }
  assert.deepEqual(await provider.resolveAdapter(attachScenario, ctx), {
    transport: 'tcp',
    host: '127.0.0.1',
    port: 5678,
  })

  const launchScenario = {
    ...attachScenario,
    id: 'l',
    request: { kind: 'launch', env: { DEBUGPY_PORT: '6000' } },
  }
  assert.deepEqual(await provider.resolveAdapter(launchScenario, ctx), {
    transport: 'tcp',
    host: '127.0.0.1',
    port: 6000,
  })

  // debugpy 缺失：launch 不可用（undefined），attach 只看端点仍可连。
  const missing = createPythonDebugAdapterProvider({ debug: debugRuntimeOf(false) })
  assert.equal(await missing.resolveAdapter(launchScenario, ctx), undefined)
  assert.deepEqual(await missing.resolveAdapter(attachScenario, ctx), {
    transport: 'tcp',
    host: '127.0.0.1',
    port: 5678,
  })

  const noEndpoint = { ...attachScenario, request: { kind: 'attach' } }
  assert.equal(await provider.resolveAdapter(noEndpoint, ctx), undefined)
  assert.equal(
    await provider.resolveAdapter({ ...attachScenario, languageId: 'java' }, ctx),
    undefined,
  )
  assert.equal(
    await provider.resolveAdapter({ ...attachScenario, targetKind: 'browser' }, ctx),
    undefined,
  )

  // 冻结 DTO 没有 endpoint 字段：三种约定来源。
  assert.deepEqual(
    debugEndpointOfScenario({
      ...attachScenario,
      request: { kind: 'attach' },
      target: { kind: 'process', url: 'tcp://10.0.0.2:9000' },
    }),
    { transport: 'tcp', host: '10.0.0.2', port: 9000 },
  )
  assert.deepEqual(
    debugEndpointOfScenario({
      ...attachScenario,
      request: { kind: 'launch', args: ['--listen', '127.0.0.1:7000'] },
    }),
    { transport: 'tcp', host: '127.0.0.1', port: 7000 },
  )
  assert.deepEqual(
    debugEndpointOfScenario({
      ...attachScenario,
      request: { kind: 'launch', args: ['--listen=[::1]:7100'] },
    }),
    { transport: 'tcp', host: '::1', port: 7100 },
  )
  assert.equal(
    debugEndpointOfScenario({
      ...attachScenario,
      request: { kind: 'attach' },
      target: { kind: 'process', url: 'http://localhost:3000' },
    }),
    undefined,
  )
  assert.equal(
    debugEndpointOfScenario({ ...attachScenario, request: { kind: 'attach', env: { DEBUGPY_PORT: 'x' } } }),
    undefined,
  )

  assert.deepEqual(mapDebugAdapterLocation({ transport: 'tcp', host: 'h', port: 1 }), {
    transport: 'tcp',
    host: 'h',
    port: 1,
  })
})

test('debug-locator maps run-config/test-item sources to stable Python scenarios', async () => {
  const provider = createPythonDebugLocatorProvider()
  assert.equal(provider.id, 'python#debug-locator')
  assert.equal(provider.role, 'debug-locator')
  assert.deepEqual(provider.capabilities, ['locate'])
  const ctx = makeCtx(PYTHON_V2_PROVIDER_IDS.debugLocator)

  assert.deepEqual(
    await provider.locate({ source: { kind: 'run-config', id: 'cfg-1', languageId: 'python' } }, ctx),
    [
      {
        id: 'python:run-config:cfg-1',
        label: 'Python run: cfg-1',
        languageId: 'python',
        targetKind: 'process',
        request: { kind: 'launch' },
        target: { kind: 'process' },
      },
    ],
  )

  const testItems = await provider.locate(
    { source: { kind: 'test-item', id: 'tests/test_a.py::test_x' } },
    ctx,
  )
  assert.equal(testItems.length, 1)
  assert.equal(testItems[0].id, 'python:test-item:tests/test_a.py::test_x')
  assert.equal(testItems[0].label, 'Python test: tests/test_a.py::test_x')
  assert.equal(testItems[0].languageId, 'python')
  assert.deepEqual(testItems[0].request, { kind: 'launch' })
  assert.deepEqual(testItems[0].target, { kind: 'process' })

  assert.deepEqual(
    await provider.locate({ source: { kind: 'build-task', id: 'b', languageId: 'python' } }, ctx),
    [],
  )
  assert.deepEqual(
    await provider.locate({ source: { kind: 'run-config', id: 'j', languageId: 'java' } }, ctx),
    [],
  )
  assert.deepEqual(
    await provider.locate({ source: { kind: 'run-config', id: 'b', targetKind: 'browser' } }, ctx),
    [],
  )
  assert.deepEqual(await provider.locate({ source: { kind: 'run-config', id: '   ' } }, ctx), [])
  assert.equal(debugScenarioOfSource({ kind: 'run-config', id: 'x' }).id, 'python:run-config:x')
  assert.equal(debugScenarioOfSource({ kind: 'build-task', id: 'x' }), undefined)
})

// ─────────────────────────── knowledge / 懒端口 ───────────────────────────

test('knowledge provider is reused and its workspace port is lazily bound from platform permissions', async () => {
  const readCalls = []
  const filesByRoot = {
    '/workspace': '"""Module doc."""\n\ndef greet(name):\n    return name\n',
    '/other': '"""Other module."""\n\ndef other():\n    return 1\n',
  }
  const workspacePort = {
    async list() {
      return []
    },
    async readFile(uri, root) {
      readCalls.push([uri, root])
      return uri === 'pkg/mod.py' ? filesByRoot[root] : undefined
    },
    async exists(uri, root) {
      readCalls.push(['exists', uri, root])
      return uri === 'pkg/mod.py'
    },
    async search() {
      return []
    },
  }
  const platform = new LanguagePlatform({ ports: { workspace: workspacePort } })
  const registration = registerPythonV2(platform)
  try {
    assert.equal(platform.portsFor('python#knowledge').workspace, workspacePort)
    const knowledge = registration.providers.find((provider) => provider.id === 'python#knowledge')
    assert.ok(knowledge)
    assert.equal(knowledge.role, 'knowledge')
    const ctx = makeCtx('python#knowledge')

    const docs = await knowledge.docs(
      { root: '/workspace', languageId: 'python', query: 'typing', limit: 2 },
      ctx,
    )
    assert.ok(docs.length > 0)
    assert.ok(docs.length <= 2)
    assert.ok(
      docs.every(
        (entry) =>
          entry.providerId === 'python#knowledge' &&
          entry.source.kind === 'external' &&
          entry.languageId === 'python',
      ),
    )

    const context = await knowledge.context(
      { root: '/workspace', languageId: 'python', uri: 'pkg/mod.py' },
      ctx,
    )
    assert.ok(context.some((entry) => entry.title === 'module docstring'))
    assert.ok(context.some((entry) => entry.title === 'def greet'))
    assert.ok(
      context.every(
        (entry) =>
          entry.providerId === 'python#knowledge' &&
          entry.source.kind === 'file' &&
          entry.uri === 'pkg/mod.py',
        ),
    )
    assert.deepEqual(readCalls, [['pkg/mod.py', '/workspace']], 'lazy proxy forwards ctx.root to workspace.readFile')

    // 多根：同一 URI 按不同 root 读取各自内容，代理不丢弃 root。
    const otherCtx = makeCtx('python#knowledge', { root: '/other' })
    const otherContext = await knowledge.context(
      { root: '/other', languageId: 'python', uri: 'pkg/mod.py' },
      otherCtx,
    )
    assert.ok(otherContext.some((entry) => entry.title === 'def other'))
    assert.equal(otherContext.some((entry) => entry.title === 'def greet'), false)
    assert.equal(readCalls.at(-1)[0], 'pkg/mod.py')
    assert.equal(readCalls.at(-1)[1], '/other')
  } finally {
    registration.dispose()
  }
})
