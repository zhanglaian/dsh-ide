/**
 * Python 语言包 v2 `python#pyright` 设置模型与运行时接线（W8）测试。
 *
 * 覆盖：
 * - manifest / dsh-pack 声明 `settings/pyright.schema.json`，schema 可被 shared 校验；
 * - `LanguagePlatform.settingsOf('python#pyright')` 默认值、层级合并与非法值 issues；
 * - 纯归一化（enabled / binary.path / arguments / env）与 `KEY=VALUE` 首等号切分；
 * - 设置适配器：server artifact manual/auto、python artifact 保持 auto、来源推断、失败回退；
 * - 默认宿主接线：`binary.path` 走现有 locateServer manual（原目录/可执行文件、不回退自动、
 *   清空回自动、不把 binary.path 当解释器），`arguments`/`env` overlay 到启动规格；
 * - `enabled=false` 只禁用 pyright（resolveServer undefined、inspect 可读原因、多根互不串）；
 * - 根感知：平台 `settingsOf` 收到 `context.root`；显式 host 保持原样；
 * - 无 `settingsOf` 的旧 fake platform / settings 读取失败回退内置默认不抛。
 *
 * 依赖编译产物：`PYTHON_V2_LIB` 同 `test/v2.test.mjs`（默认 `../lib`，本地验证可指向
 * `.scratch/lib`；schema 由 register 默认 `manifestRoot` 从包根加载，使用 scratch 时需把
 * `settings/` 同步到对应 scratch 根）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const LIB = process.env.PYTHON_V2_LIB ?? '../lib'
const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url))
const PROVIDER_ID = 'python#pyright'

const { validateSettingsSchema, validateSettingsValue } = await import(
  '@zhangzhian/dsh-ide-shared/language-v2'
)
const { PYTHON_V2_MANIFEST } = await import(`${LIB}/v2/manifest.js`)
const { registerPythonV2 } = await import(`${LIB}/v2/register.js`)
const { createPythonLanguageServerProvider } = await import(`${LIB}/v2/providers.js`)
const {
  normalizePyrightSettings,
  parsePyrightEnvOf,
} = await import(`${LIB}/v2/pyright-settings.js`)
const {
  createPyrightSettingsPort,
  readProviderSettingsValue,
} = await import(`${LIB}/v2/settings-adapter.js`)
const {
  BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  BUILTIN_LANGUAGE_SERVICE_SETTINGS,
} = await import(`${LIB}/language-service/ports.js`)
const { PythonLanguageServiceHost } = await import(`${LIB}/language-service/definition.js`)
const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')

const PYRIGHT_SCHEMA = JSON.parse(
  readFileSync(new URL('../settings/pyright.schema.json', import.meta.url), 'utf8'),
)

// ─────────────────────────── 夹具 ───────────────────────────

const HOME = '/home/w8'
const SERVER_BIN = `${HOME}/.dsh/dshIDE/language-servers/python/1.1.414/node_modules/.bin/pyright-langserver`
const PYRIGHT_PACKAGE_ROOT = `${HOME}/.dsh/dshIDE/language-servers/python/1.1.414/node_modules/pyright`

function lspCtx(overrides = {}) {
  return {
    root: '/workspace',
    languageId: 'python',
    providerId: PROVIDER_ID,
    signal: new AbortController().signal,
    log: () => {},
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
      fileMap.has(path) ? { type: 'file' } : dirs.has(path) ? { type: 'directory' } : undefined,
    readDir: async (path) => {
      if (path === `${HOME}/.dsh/dshIDE/language-servers/python`) return ['1.1.414']
      return []
    },
  }
}

/** 托管 pyright 1.1.414 布局的内存副本；extraFiles 可追加自定义安装 / 可执行文件。 */
function pyrightProbeFs({ installed = true, extraFiles = {} } = {}) {
  if (!installed) return probeFsOf(extraFiles)
  return probeFsOf({
    [SERVER_BIN]: '#!/usr/bin/env node\n',
    [`${PYRIGHT_PACKAGE_ROOT}/package.json`]: JSON.stringify({
      name: 'pyright',
      version: '1.1.414',
    }),
    ...extraFiles,
  })
}

/** 最小平台替身：只实现 register* 与可选 settingsOf；记录 settingsOf 调用。 */
function stubPlatform(options = {}) {
  const registered = new Map()
  const calls = []
  const platform = {
    registered,
    calls,
    registerManifest() {
      return () => {}
    },
    registerLanguage() {
      return () => {}
    },
    registerProvider(registration) {
      registered.set(registration.descriptor.id, registration)
      return () => {
        registered.delete(registration.descriptor.id)
      }
    },
  }
  if (options.settingsOf !== undefined) {
    platform.settingsOf = (providerId, root) => {
      calls.push({ providerId, root })
      return options.settingsOf(providerId, root)
    }
  }
  return platform
}

function pyrightOf(registration) {
  const provider = registration.providers.find((entry) => entry.id === PROVIDER_ID)
  assert.ok(provider, 'registered python#pyright provider')
  return provider
}

/** 真实 LanguagePlatform + 默认宿主（可选 fake fs）；manifest 根固定为包根（scratch 兼容）。 */
function setup(options = {}) {
  const platform = new LanguagePlatform()
  const registration = registerPythonV2(platform, {
    manifestRoot: PACKAGE_ROOT,
    probeFs: () => options.fs ?? pyrightProbeFs(),
    home: () => HOME,
    hostPlatform: () => 'linux',
    ...(options.registration ?? {}),
  })
  return { platform, registration, provider: pyrightOf(registration) }
}

// ─────────────────────────── schema / manifest / 默认值 ───────────────────────────

test('manifest and dsh-pack declare the pyright settings schema; schema is valid and strict', () => {
  const parsedPack = JSON.parse(readFileSync(new URL('../dsh-pack.json', import.meta.url), 'utf8'))
  const manifestPyright = PYTHON_V2_MANIFEST.providers.find((provider) => provider.id === 'pyright')
  const packPyright = parsedPack.providers.find((provider) => provider.id === 'pyright')
  assert.equal(manifestPyright.settingsSchema, 'settings/pyright.schema.json')
  assert.equal(packPyright.settingsSchema, manifestPyright.settingsSchema)
  assert.equal(manifestPyright.settingsSchema, packPyright.settingsSchema)
  // 既有 test schema 保持不动；ruff 仍由注册内联 schema（manifest 不新增声明）。
  assert.equal(
    PYTHON_V2_MANIFEST.providers.find((provider) => provider.id === 'test').settingsSchema,
    'settings/test.schema.json',
  )
  assert.equal(
    PYTHON_V2_MANIFEST.providers.find((provider) => provider.id === 'ruff-format').settingsSchema,
    undefined,
  )

  assert.deepEqual(validateSettingsSchema(PYRIGHT_SCHEMA), [])
  assert.equal(PYRIGHT_SCHEMA.type, 'object')
  assert.equal(PYRIGHT_SCHEMA.additionalProperties, false)
  assert.deepEqual(Object.keys(PYRIGHT_SCHEMA.properties).sort(), [
    'binary',
    'enabled',
    'installPolicy',
  ])
  assert.equal(PYRIGHT_SCHEMA.properties.installPolicy.type, 'string')
  assert.deepEqual(PYRIGHT_SCHEMA.properties.installPolicy.enum, ['auto', 'manual'])
  assert.equal(PYRIGHT_SCHEMA.properties.installPolicy.title, 'Installation mode')
  assert.equal(typeof PYRIGHT_SCHEMA.properties.installPolicy.description, 'string')
  assert.equal('default' in PYRIGHT_SCHEMA.properties.installPolicy, false)
  for (const policy of ['auto', 'manual']) {
    assert.deepEqual(validateSettingsValue(PYRIGHT_SCHEMA, { installPolicy: policy }), [])
  }
  const invalidPolicyIssues = validateSettingsValue(PYRIGHT_SCHEMA, { installPolicy: 'sometimes' })
  assert.equal(
    invalidPolicyIssues.some((issue) => issue.path === '$.installPolicy'),
    true,
  )
  assert.equal(PYRIGHT_SCHEMA.properties.binary.additionalProperties, false)
  assert.deepEqual(Object.keys(PYRIGHT_SCHEMA.properties.binary.properties).sort(), [
    'arguments',
    'env',
    'path',
  ])
  // 不重复暴露 Python 解释器配置：Python 解释器继续由自动探测 / 工具链处理。
  assert.equal('pythonPath' in PYRIGHT_SCHEMA.properties, false)
  assert.equal('python' in PYRIGHT_SCHEMA.properties, false)

  const invalid = validateSettingsValue(PYRIGHT_SCHEMA, {
    enabled: 'yes',
    installPolicy: 'sometimes',
    binary: { path: 7, arguments: 'nope', env: [1], extra: true },
    pythonPath: '/usr/bin/python',
  })
  const issuePaths = new Set(invalid.map((issue) => issue.path))
  for (const expected of [
    '$.enabled',
    '$.installPolicy',
    '$.binary.path',
    '$.binary.arguments',
    '$.binary.env[0]',
    '$.binary.extra',
    '$.pythonPath',
  ]) {
    assert.equal(issuePaths.has(expected), true, `expected schema issue at ${expected}`)
  }
})

test('registerPythonV2 loads python#pyright schema from the package root with schema defaults', () => {
  // 默认 manifestRoot（真实注册链路）：lib 位于包内时自动解析到包根。
  const platform = new LanguagePlatform()
  const registration = registerPythonV2(platform)
  try {
    assert.deepEqual(platform.manifestSchemaIssuesOf('python'), [])
    assert.deepEqual(platform.settingsSchemaOf(PROVIDER_ID), PYRIGHT_SCHEMA)
    const defaults = platform.settingsOf(PROVIDER_ID)
    assert.deepEqual(defaults.issues, [])
    assert.deepEqual(defaults.value, {
      enabled: true,
      binary: { path: '', arguments: [], env: [] },
    })

    // 既有 ruff / test schema 仍可用。
    assert.equal(platform.settingsSchemaOf('python#test').type, 'object')
    assert.equal(platform.settingsSchemaOf('python#ruff-format').type, 'object')

    platform.setSettings(PROVIDER_ID, 'global', {
      enabled: false,
      binary: { path: '/global/server', arguments: ['--global'] },
    })
    platform.setSettings(PROVIDER_ID, 'project', {
      binary: { path: '/project/server', env: ['A=1'] },
    })
    const merged = platform.settingsOf(PROVIDER_ID)
    assert.deepEqual(merged.issues, [])
    assert.deepEqual(merged.value, {
      enabled: false,
      binary: { path: '/project/server', arguments: ['--global'], env: ['A=1'] },
    })

    platform.setSettings(PROVIDER_ID, 'global', {})
    platform.setSettings(PROVIDER_ID, 'project', {
      enabled: 'yes',
      binary: { path: 5, arguments: 'x', env: [1], unknownBinaryKey: true },
      pythonPath: '/usr/bin/python',
    })
    const invalid = platform.settingsOf(PROVIDER_ID)
    const byPath = new Map(invalid.issues.map((issue) => [issue.path, issue.message]))
    for (const expected of [
      '$.enabled',
      '$.binary.path',
      '$.binary.arguments',
      '$.binary.env[0]',
      '$.binary.unknownBinaryKey',
      '$.pythonPath',
    ]) {
      assert.equal(byPath.has(expected), true, `missing settings issue at ${expected}`)
      assert.ok(byPath.get(expected).length > 0)
    }
  } finally {
    registration.dispose()
  }
})

// ─────────────────────────── 纯归一化 / 适配器 ───────────────────────────

test('normalizePyrightSettings fills defaults defensively and parses env at the first =', () => {
  assert.deepEqual(normalizePyrightSettings(undefined), {
    enabled: true,
    binaryPath: '',
    extraArgs: [],
    env: {},
  })
  assert.deepEqual(normalizePyrightSettings({ enabled: 'false', binary: null }), {
    enabled: true,
    binaryPath: '',
    extraArgs: [],
    env: {},
  })
  assert.deepEqual(
    normalizePyrightSettings({
      enabled: false,
      binary: {
        path: '/custom/pyright-langserver',
        arguments: ['--a', 1, null, '--b'],
        env: ['KEY=a=b', '', 'NO_EQUALS', '=bad', 'A=1', 'A=2'],
      },
    }),
    {
      enabled: false,
      binaryPath: '/custom/pyright-langserver',
      extraArgs: ['--a', '--b'],
      env: { KEY: 'a=b', A: '2' },
    },
  )
  assert.deepEqual(parsePyrightEnvOf(['KEY=', 'B=x=y', ' SPACED =ok']), {
    KEY: '',
    B: 'x=y',
    SPACED: 'ok',
  })
  assert.deepEqual(parsePyrightEnvOf('not-an-array'), {})

  // 显式 installPolicy 原样保留；缺省 / 非法时不出现（保持缺省形状）。
  assert.deepEqual(
    normalizePyrightSettings({
      installPolicy: 'auto',
      binary: { path: '/custom/pyright-langserver' },
    }),
    {
      enabled: true,
      binaryPath: '/custom/pyright-langserver',
      installPolicy: 'auto',
      extraArgs: [],
      env: {},
    },
  )
  assert.deepEqual(normalizePyrightSettings({ installPolicy: 'manual' }), {
    enabled: true,
    binaryPath: '',
    installPolicy: 'manual',
    extraArgs: [],
    env: {},
  })
  assert.deepEqual(normalizePyrightSettings({ installPolicy: 'sometimes' }), {
    enabled: true,
    binaryPath: '',
    extraArgs: [],
    env: {},
  })
})

test('settings adapter maps binary.path to manual server artifact, keeps python artifact auto, falls back on errors', async () => {
  const seen = []
  const platform = {
    settingsOf(providerId, root) {
      seen.push([providerId, root])
      if (root === '/err') throw new Error('settings backend down')
      if (root === '/empty') {
        return {
          value: { enabled: true, binary: { path: '   ', arguments: [], env: [] } },
          layers: { defaults: {}, global: {}, project: { binary: { path: '   ' } } },
        }
      }
      return {
        value: { enabled: true, binary: { path: '  /x/pyright  ', arguments: [], env: [] } },
        layers:
          root === '/project'
            ? { defaults: {}, global: {}, project: { binary: { path: '/x/pyright' } } }
            : { defaults: {}, global: { binary: { path: '/x/pyright' } }, project: {} },
      }
    },
  }
  const port = createPyrightSettingsPort(platform, PROVIDER_ID)

  const projectServer = await port.artifact('python', '/project', 'server')
  assert.deepEqual(projectServer, {
    mode: { value: 'manual', source: 'project' },
    path: { value: '  /x/pyright  ', source: 'project' },
  })
  const globalServer = await port.artifact('python', '/global', 'server')
  assert.deepEqual(globalServer.mode, { value: 'manual', source: 'global' })
  assert.equal(globalServer.path.value, '  /x/pyright  ')

  // 解释器产物永远内置 auto：binary.path 不映射为 python 产物，也不影响 python 探测。
  assert.equal(
    await port.artifact('python', '/project', 'python'),
    BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  )
  assert.equal(
    await port.artifact('python', '/empty', 'server'),
    BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  )
  assert.equal(
    await port.artifact('python', '/err', 'server'),
    BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  )
  assert.equal(await port.effective('python', '/project'), BUILTIN_LANGUAGE_SERVICE_SETTINGS)
  assert.deepEqual(seen[0], [PROVIDER_ID, '/project'])
  assert.ok(seen.some(([providerId, root]) => providerId === PROVIDER_ID && root === '/global'))

  // readProviderSettingsValue 同样根感知、失败返回 undefined、缺 settingsOf 不抛。
  const calls = []
  const readerPlatform = {
    settingsOf(providerId, root) {
      calls.push([providerId, root])
      return { value: { enabled: true } }
    },
  }
  assert.deepEqual(readProviderSettingsValue(readerPlatform, PROVIDER_ID, '/ws'), { enabled: true })
  assert.deepEqual(calls, [[PROVIDER_ID, '/ws']])
  assert.equal(readProviderSettingsValue({}, PROVIDER_ID, '/ws'), undefined)
  assert.equal(
    readProviderSettingsValue(
      {
        settingsOf() {
          throw new Error('boom')
        },
      },
      PROVIDER_ID,
      '/ws',
    ),
    undefined,
  )
})

test('settings adapter honors explicit installPolicy for the server artifact; interpreter stays auto', async () => {
  const values = new Map([
    [
      '/auto',
      {
        value: {
          installPolicy: 'auto',
          binary: { path: '/custom/pyright-langserver', arguments: [], env: [] },
        },
        layers: { defaults: {}, global: { installPolicy: 'auto' }, project: { installPolicy: 'auto' } },
      },
    ],
    [
      '/manual',
      {
        value: {
          installPolicy: 'manual',
          binary: { path: '/custom/pyright-langserver', arguments: [], env: [] },
        },
        layers: {
          defaults: {},
          global: {},
          project: {
            installPolicy: 'manual',
            binary: { path: '/custom/pyright-langserver' },
          },
        },
      },
    ],
    [
      '/manual-empty',
      {
        value: { installPolicy: 'manual', binary: { path: '', arguments: [], env: [] } },
        layers: { defaults: {}, global: { installPolicy: 'manual' }, project: {} },
      },
    ],
    [
      '/absent-custom',
      {
        value: { binary: { path: '/legacy/pyright-langserver', arguments: [], env: [] } },
        layers: {
          defaults: {},
          global: { binary: { path: '/legacy/pyright-langserver' } },
          project: {},
        },
      },
    ],
    [
      '/absent-empty',
      {
        value: { binary: { path: '', arguments: [], env: [] } },
        layers: { defaults: {}, global: {}, project: {} },
      },
    ],
    [
      '/invalid',
      {
        value: {
          installPolicy: 'sometimes',
          binary: { path: '/legacy/invalid-policy', arguments: [], env: [] },
        },
        layers: {
          defaults: {},
          global: {
            installPolicy: 'sometimes',
            binary: { path: '/legacy/invalid-policy' },
          },
          project: {},
        },
      },
    ],
  ])
  const port = createPyrightSettingsPort(
    {
      settingsOf(providerId, root) {
        assert.equal(providerId, PROVIDER_ID)
        return values.get(root)
      },
    },
    PROVIDER_ID,
  )

  // 显式 auto：忽略非空 binary.path，返回内置 auto 设置。
  assert.equal(
    await port.artifact('python', '/auto', 'server'),
    BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  )
  const autoEffective = await port.effective('python', '/auto')
  assert.equal(autoEffective.installPolicy.value, 'auto')
  assert.equal(autoEffective.installPolicy.source, 'project')
  assert.equal(autoEffective.path.value, '')

  // 显式 manual + 非空路径：manual 且原样路径。
  const manual = await port.artifact('python', '/manual', 'server')
  assert.deepEqual(manual, {
    mode: { value: 'manual', source: 'project' },
    path: { value: '/custom/pyright-langserver', source: 'project' },
  })

  // 显式 manual + 空路径：保持 manual 空路径，不回退 auto。
  const manualEmpty = await port.artifact('python', '/manual-empty', 'server')
  assert.equal(manualEmpty.mode.value, 'manual')
  assert.equal(manualEmpty.mode.source, 'global')
  assert.equal(manualEmpty.path.value, '')
  const manualEmptyEffective = await port.effective('python', '/manual-empty')
  assert.equal(manualEmptyEffective.installPolicy.value, 'manual')
  assert.equal(manualEmptyEffective.installPolicy.source, 'global')

  // 缺省 / 非法：保持按路径推断的既有行为。
  const absentCustom = await port.artifact('python', '/absent-custom', 'server')
  assert.equal(absentCustom.mode.value, 'manual')
  assert.equal(absentCustom.mode.source, 'global')
  assert.equal(absentCustom.path.value, '/legacy/pyright-langserver')
  assert.equal(
    await port.artifact('python', '/absent-empty', 'server'),
    BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
  )
  assert.equal(await port.effective('python', '/absent-empty'), BUILTIN_LANGUAGE_SERVICE_SETTINGS)
  const invalid = await port.artifact('python', '/invalid', 'server')
  assert.equal(invalid.mode.value, 'manual')
  assert.equal(invalid.path.value, '/legacy/invalid-policy')

  // 解释器产物在所有策略下始终内置 auto。
  for (const root of values.keys()) {
    assert.equal(
      await port.artifact('python', root, 'python'),
      BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS,
      `python artifact should stay auto for ${root}`,
    )
  }
})

test('installPolicy at runtime: auto ignores binary.path and manual empty does not fall back to managed pyright', async () => {
  const fs = pyrightProbeFs({
    extraFiles: { '/custom/pyright-langserver': '#!/usr/bin/env node\n' },
  })
  const { platform, registration, provider } = setup({ fs })
  try {
    platform.setSettings(PROVIDER_ID, 'global', {
      installPolicy: 'auto',
      binary: { path: '/custom/pyright-langserver' },
    })
    let launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, SERVER_BIN)

    platform.setSettings(PROVIDER_ID, 'global', {
      installPolicy: 'manual',
      binary: { path: '/custom/pyright-langserver' },
    })
    launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, '/custom/pyright-langserver')

    platform.setSettings(PROVIDER_ID, 'global', {
      installPolicy: 'manual',
      binary: { path: '' },
    })
    assert.equal(await provider.resolveServer(lspCtx()), undefined)
    const inspection = await provider.inspect(lspCtx())
    assert.equal(inspection.available, false)
    assert.match(inspection.reason, /manual/u)
  } finally {
    registration.dispose()
  }
})

// ─────────────────────────── provider / 宿主接线 ───────────────────────────

test('default settings resolve the managed pyright; arguments/env overlay the launch spec', async () => {
  const { platform, registration, provider } = setup()
  try {
    const env = { PATH: '/usr/bin', VIRTUAL_ENV: '/venv' }
    const launch = await provider.resolveServer(lspCtx({ env }))
    assert.ok(launch)
    assert.equal(launch.command, SERVER_BIN)
    assert.deepEqual(launch.args, ['--stdio'])
    assert.deepEqual(launch.env, { PATH: '/usr/bin', VIRTUAL_ENV: '/venv' })
    assert.deepEqual(launch.initializationOptions, { disablePullDiagnostics: true })
    assert.deepEqual(launch.settings, { python: {} })
    const inspection = await provider.inspect(lspCtx({ env }))
    assert.equal(inspection.available, true)

    platform.setSettings(PROVIDER_ID, 'global', {
      binary: {
        arguments: ['--logLevel', 'info', 42, null],
        env: [
          'PYRIGHT_TEST=a=b=c',
          'PATH=/custom/bin',
          'VIRTUAL_ENV=/custom-venv',
          'NO_EQUALS',
          '=bad',
          '',
          ' SPACED =ok',
          7,
        ],
      },
    })
    const overridden = await provider.resolveServer(lspCtx({ env }))
    assert.ok(overridden)
    assert.equal(overridden.command, SERVER_BIN)
    assert.deepEqual(overridden.args, ['--stdio', '--logLevel', 'info'])
    assert.deepEqual(overridden.env, {
      PATH: '/custom/bin',
      VIRTUAL_ENV: '/custom-venv',
      PYRIGHT_TEST: 'a=b=c',
      SPACED: 'ok',
    })
    // provider 设置不污染 workspace/configuration 的 python 段。
    assert.deepEqual(await provider.settingsFor(lspCtx({ env })), { python: {} })

    // 非法设置值（schema 报 issues）运行时回退默认：路径非字符串 = auto、参数非数组 = []。
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: { path: 123, arguments: 'bad', env: 'bad' },
    })
    assert.ok(platform.settingsOf(PROVIDER_ID).issues.length >= 3)
    const fallback = await provider.resolveServer(lspCtx({ env }))
    assert.ok(fallback)
    assert.equal(fallback.command, SERVER_BIN)
    assert.deepEqual(fallback.args, ['--stdio'])
    assert.deepEqual(fallback.env, { PATH: '/usr/bin', VIRTUAL_ENV: '/venv' })
  } finally {
    registration.dispose()
  }
})

test('binary.path uses manual server locate (never falls back to auto) and clears back to auto', async () => {
  const fs = pyrightProbeFs({
    extraFiles: {
      '/custom/pyright-langserver': '#!/usr/bin/env node\n',
      '/custom/install/node_modules/.bin/pyright-langserver': '#!/usr/bin/env node\n',
    },
  })
  const { platform, registration, provider } = setup({ fs })
  try {
    // 仅空白路径 = 空 = 自动。
    platform.setSettings(PROVIDER_ID, 'global', { binary: { path: '   ' } })
    let launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, SERVER_BIN)

    // 显式可执行文件（带首尾空白，locateServer trim 后原样使用）。
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: { path: ' /custom/pyright-langserver ' },
    })
    launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, '/custom/pyright-langserver')
    assert.deepEqual(launch.settings, { python: {} }, 'binary.path must not become pythonPath')
    assert.deepEqual(await provider.settingsFor(lspCtx()), { python: {} })
    let inspection = await provider.inspect(lspCtx())
    assert.equal(inspection.available, true)
    assert.equal(inspection.source, 'configured')

    // 安装目录展开成候选可执行文件。
    platform.setSettings(PROVIDER_ID, 'global', { binary: { path: '/custom/install' } })
    launch = await provider.resolveServer(lspCtx())
    assert.equal(launch.command, '/custom/install/node_modules/.bin/pyright-langserver')

    // 手动路径不存在也原样使用，不偷偷回退到托管自动安装。
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: { path: '/missing/pyright-langserver' },
    })
    launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, '/missing/pyright-langserver')
    inspection = await provider.inspect(lspCtx())
    assert.equal(inspection.available, true, 'manual mode does not validate existence')
    assert.equal(inspection.source, 'configured')
    const serverArtifact = launch.artifacts.find((artifact) => artifact.role === 'server')
    assert.ok(serverArtifact)
    const serverFact = await serverArtifact.inspect(lspCtx())
    assert.equal(serverFact.present, true)
    assert.equal(serverFact.path, '/missing/pyright-langserver')

    // 清空路径回到自动 / 受管。
    platform.setSettings(PROVIDER_ID, 'global', { binary: { path: '' } })
    launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, SERVER_BIN)

    // 解释器产物仍是 discover：binary.path 不被当作 Python 解释器。
    const runtimeArtifact = launch.artifacts.find((artifact) => artifact.role === 'runtime')
    assert.ok(runtimeArtifact)
    const runtimeFact = await runtimeArtifact.inspect(lspCtx())
    assert.equal(runtimeFact.present, false)
    assert.match(runtimeFact.reason, /interpreter/u)
  } finally {
    registration.dispose()
  }
})

test('项目层显式空串 binary.path 覆盖全局手动路径回到 auto，其它 root 仍继承全局', async () => {
  const customPath = '/custom/global-pyright-langserver'
  const { platform, registration, provider } = setup({
    fs: pyrightProbeFs({
      extraFiles: { [customPath]: '#!/usr/bin/env node\n' },
    }),
  })
  try {
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: { path: customPath, arguments: ['--global-arg'] },
    })
    platform.setSettings(PROVIDER_ID, 'project', { binary: { path: '' } }, '/ws/auto')

    const resolved = platform.settingsOf(PROVIDER_ID, '/ws/auto')
    assert.deepEqual(resolved.issues, [])
    assert.equal(resolved.value.binary.path, '')
    assert.deepEqual(resolved.value.binary.arguments, ['--global-arg'])
    assert.deepEqual(resolved.layers.project, { binary: { path: '' } })
    assert.equal(resolved.layers.global.binary.path, customPath)

    // 显式空串 = 自动：使用受管 pyright，而不是全局手动路径；继承的参数仍生效。
    const autoLaunch = await provider.resolveServer(lspCtx({ root: '/ws/auto' }))
    assert.ok(autoLaunch)
    assert.equal(autoLaunch.command, SERVER_BIN)
    assert.deepEqual(autoLaunch.args, ['--stdio', '--global-arg'])

    // 未覆盖的 root 仍继承全局手动路径。
    const inherited = await provider.resolveServer(lspCtx({ root: '/ws/global' }))
    assert.ok(inherited)
    assert.equal(inherited.command, customPath)
  } finally {
    registration.dispose()
  }
})

test('enabled=false stops pyright only; inspect gives a readable disabled reason', async () => {
  const { platform, registration, provider } = setup()
  try {
    platform.setSettings(PROVIDER_ID, 'global', { enabled: false })
    assert.equal(await provider.resolveServer(lspCtx()), undefined)
    const inspection = await provider.inspect(lspCtx())
    assert.equal(inspection.available, false)
    assert.match(inspection.reason, /disabled/u)
    assert.deepEqual(await provider.sourceRoots(lspCtx()), [])

    // 其它 provider / 编辑器能力不受影响：provider 仍注册，ruff 仍可解析 feature。
    assert.ok(platform.provider(PROVIDER_ID))
    assert.deepEqual(platform.resolveFeatureProviders('formatting', 1, 'python'), [
      'python#ruff-format',
    ])
    assert.deepEqual(platform.resolveFeatureProviders('diagnostics', 1, 'python'), [
      'python#pyright',
      'python#ruff-lint',
    ])

    // 重新启用后恢复默认行为。
    platform.setSettings(PROVIDER_ID, 'global', { enabled: true })
    const launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, SERVER_BIN)
    const reenabled = await provider.inspect(lspCtx())
    assert.equal(reenabled.available, true)
  } finally {
    registration.dispose()
  }
})

test('artifacts() exposes server/python declarations even when pyright is missing or disabled', async () => {
  const missing = setup({ fs: pyrightProbeFs({ installed: false }) })
  try {
    assert.equal(await missing.provider.resolveServer(lspCtx()), undefined)
    assert.equal(typeof missing.provider.artifacts, 'function')
    const artifacts = await missing.provider.artifacts(lspCtx())
    assert.equal(artifacts.length, 2)
    const server = artifacts.find((artifact) => artifact.role === 'server')
    const runtime = artifacts.find((artifact) => artifact.role === 'runtime')
    assert.ok(server)
    assert.ok(runtime)
    assert.equal(server.id, 'server')
    assert.equal(server.auto.kind, 'managed')
    if (server.auto.kind === 'managed') {
      const install = server.auto.install
      assert.equal(install.kind, 'package')
      assert.equal(install.label, 'pyright language server')
      assert.equal(install.package, 'pyright')
      assert.equal(install.version, '1.1.414')
      assert.equal(install.url, 'https://registry.npmjs.org/pyright/-/pyright-1.1.414.tgz')
      assert.equal(install.sha256, 'bf5f473f6167c0d14175492c3263d783b4489a6956e1c06c18e15228e3a3fa42')
      assert.equal(install.metadata.manager, 'npm')
      assert.equal(install.metadata.bin, 'pyright-langserver')
      assert.equal(install.metadata.verification, 'root-sha256')
    }
    // 缺失时产物 inspect 仍如实报告不可用（不依赖 resolveServer 成功）。
    assert.equal((await server.inspect(lspCtx())).present, false)
    assert.equal(runtime.id, 'python')
    assert.equal(runtime.role, 'runtime')
    assert.equal(runtime.auto.kind, 'discover')
    assert.equal(runtime.requiredForStartup, false)

    // disabled 时同样能取到产物声明（安装器端点不依赖启动状态）。
    missing.platform.setSettings(PROVIDER_ID, 'global', { enabled: false })
    assert.equal(await missing.provider.resolveServer(lspCtx()), undefined)
    assert.match((await missing.provider.inspect(lspCtx())).reason, /disabled/u)
    const disabledArtifacts = await missing.provider.artifacts(lspCtx())
    assert.deepEqual(
      disabledArtifacts.map((artifact) => [artifact.id, artifact.role]),
      [
        ['server', 'server'],
        ['python', 'runtime'],
      ],
    )
    const disabledServer = disabledArtifacts.find((artifact) => artifact.role === 'server')
    assert.ok(disabledServer)
    assert.equal(disabledServer.auto.kind, 'managed')
    if (disabledServer.auto.kind === 'managed') {
      assert.equal(disabledServer.auto.install.version, '1.1.414')
      assert.equal(disabledServer.auto.install.package, 'pyright')
      assert.equal(disabledServer.auto.install.metadata.bin, 'pyright-langserver')
    }
  } finally {
    missing.registration.dispose()
  }

  // 常规启动规格也保留 artifacts（既有行为不变），声明与 artifacts() 同源。
  const installed = setup()
  try {
    const launch = await installed.provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.artifacts?.length, 2)
    const declared = await installed.provider.artifacts(lspCtx())
    assert.deepEqual(
      declared.map((artifact) => artifact.id),
      launch.artifacts?.map((artifact) => artifact.id),
    )
  } finally {
    installed.registration.dispose()
  }

  // definition.artifacts / definition 缺失时 artifacts() 返回 []。
  const withoutArtifacts = createPythonLanguageServerProvider({
    host: { definition: () => ({}) },
  })
  assert.deepEqual(await withoutArtifacts.artifacts(lspCtx()), [])
  const withoutDefinition = createPythonLanguageServerProvider({
    host: { definition: () => undefined },
  })
  assert.deepEqual(await withoutDefinition.artifacts(lspCtx()), [])
})

test('root-aware settings: settingsOf receives context.root and disabled state is per root', async () => {
  const values = new Map([
    [
      '/ws/a',
      {
        enabled: true,
        binary: { path: '/custom/a/pyright-langserver', arguments: ['--a'], env: ['ROOT=a'] },
      },
    ],
    [
      '/ws/b',
      {
        enabled: false,
        binary: { path: '/custom/b/pyright-langserver', arguments: ['--b'], env: ['ROOT=b'] },
      },
    ],
  ])
  const settingsOf = (providerId, root) => {
    assert.equal(providerId, PROVIDER_ID)
    const value = values.get(root) ?? {
      enabled: true,
      binary: { path: '', arguments: [], env: [] },
    }
    return {
      value,
      layers: {
        defaults: { enabled: true, binary: { path: '', arguments: [], env: [] } },
        global: {},
        project: values.has(root) ? { binary: { path: value.binary.path } } : {},
      },
    }
  }
  const platform = stubPlatform({ settingsOf })
  const registration = registerPythonV2(platform, {
    manifestRoot: PACKAGE_ROOT,
    probeFs: () =>
      pyrightProbeFs({
        extraFiles: { '/custom/a/pyright-langserver': '#!/usr/bin/env node\n' },
      }),
    home: () => HOME,
    hostPlatform: () => 'linux',
  })
  try {
    const provider = pyrightOf(registration)

    const launchA = await provider.resolveServer(lspCtx({ root: '/ws/a' }))
    assert.ok(launchA)
    assert.equal(launchA.command, '/custom/a/pyright-langserver')
    assert.deepEqual(launchA.args, ['--stdio', '--a'])
    assert.deepEqual(launchA.env, { ROOT: 'a' })

    assert.equal(await provider.resolveServer(lspCtx({ root: '/ws/b' })), undefined)
    const inspectB = await provider.inspect(lspCtx({ root: '/ws/b' }))
    assert.equal(inspectB.available, false)
    assert.match(inspectB.reason, /disabled/u)
    assert.deepEqual(await provider.sourceRoots(lspCtx({ root: '/ws/b' })), [])

    // 多根互不串：禁用的 /ws/b 不影响 /ws/a 继续用自定义路径启动。
    const launchAgainA = await provider.resolveServer(lspCtx({ root: '/ws/a' }))
    assert.ok(launchAgainA)
    assert.equal(launchAgainA.command, '/custom/a/pyright-langserver')

    // 未覆盖的根回退默认（托管自动定位）。
    const launchC = await provider.resolveServer(lspCtx({ root: '/ws/c' }))
    assert.ok(launchC)
    assert.equal(launchC.command, SERVER_BIN)

    // 宿主设置解析与 provider 读取都带上了 context.root（不能丢掉 root）。
    for (const root of ['/ws/a', '/ws/b', '/ws/c']) {
      assert.ok(
        platform.calls.some((call) => call.providerId === PROVIDER_ID && call.root === root),
        `settingsOf should be called with root ${root}`,
      )
    }
  } finally {
    registration.dispose()
  }
})

test('legacy fake platform without settingsOf keeps defaults, and context.settings is still honored', async () => {
  const platform = stubPlatform()
  const registration = registerPythonV2(platform, {
    manifestRoot: PACKAGE_ROOT,
    probeFs: () => pyrightProbeFs(),
    home: () => HOME,
    hostPlatform: () => 'linux',
  })
  try {
    const provider = pyrightOf(registration)
    const launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, SERVER_BIN)
    assert.deepEqual(launch.args, ['--stdio'])
    assert.equal(platform.calls.length, 0)
    const inspection = await provider.inspect(lspCtx())
    assert.equal(inspection.available, true)

    // 没有平台 settingsOf 时，provider 仍消费 resolveServer 上下文的 settings（旧引擎/单测注入）。
    assert.equal(await provider.resolveServer(lspCtx({ settings: { enabled: false } })), undefined)
    const contextInspect = await provider.inspect(lspCtx({ settings: { enabled: false } }))
    assert.equal(contextInspect.available, false)
    assert.match(contextInspect.reason, /disabled/u)
    const withContext = await provider.resolveServer(
      lspCtx({
        settings: { binary: { arguments: ['--from-context'], env: ['CTX=1'] } },
      }),
    )
    assert.ok(withContext)
    assert.deepEqual(withContext.args, ['--stdio', '--from-context'])
    assert.deepEqual(withContext.env, { CTX: '1' })
  } finally {
    registration.dispose()
  }
})

test('settings read failure falls back to builtin defaults; explicit host/settings stays authoritative', async () => {
  // settingsOf 每次抛错：主机适配器与 provider 读取都回退默认，托管 pyright 仍可用。
  const throwingPlatform = stubPlatform({
    settingsOf() {
      throw new Error('settings backend down')
    },
  })
  const fallbackRegistration = registerPythonV2(throwingPlatform, {
    manifestRoot: PACKAGE_ROOT,
    probeFs: () => pyrightProbeFs(),
    home: () => HOME,
    hostPlatform: () => 'linux',
  })
  try {
    const provider = pyrightOf(fallbackRegistration)
    const launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, SERVER_BIN)
    assert.deepEqual(launch.args, ['--stdio'])
    const inspection = await provider.inspect(lspCtx())
    assert.equal(inspection.available, true)
  } finally {
    fallbackRegistration.dispose()
  }

  // 显式 options.host / options.settings 保持原样：不被平台适配器覆盖；provider 级设置仍生效。
  const explicitPort = {
    async effective() {
      return BUILTIN_LANGUAGE_SERVICE_SETTINGS
    },
    async artifact(_serviceId, _root, artifactId) {
      return artifactId === 'server'
        ? {
            mode: { value: 'manual', source: 'global' },
            path: { value: '/explicit/host-server', source: 'global' },
          }
        : BUILTIN_LANGUAGE_SERVICE_ARTIFACT_SETTINGS
    },
  }
  const host = new PythonLanguageServiceHost({
    fs: () => pyrightProbeFs({ extraFiles: { '/explicit/host-server': '#!/usr/bin/env node\n' } }),
    home: () => HOME,
    platform: () => 'linux',
    settings: () => explicitPort,
  })
  const platform = stubPlatform({
    settingsOf: () => ({
      value: {
        enabled: true,
        binary: { path: '/platform/server', arguments: ['--platform'], env: [] },
      },
      layers: {},
    }),
  })
  const explicitRegistration = registerPythonV2(platform, {
    manifestRoot: PACKAGE_ROOT,
    host,
  })
  try {
    const provider = pyrightOf(explicitRegistration)
    const launch = await provider.resolveServer(lspCtx())
    assert.ok(launch)
    assert.equal(launch.command, '/explicit/host-server')
    assert.deepEqual(launch.args, ['--stdio', '--platform'])
  } finally {
    explicitRegistration.dispose()
  }
})
