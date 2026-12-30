/**
 * W8：TypeScript language-server 的 v2 设置 schema 与运行时接线。
 *
 * 覆盖：
 * - manifest 声明 `settingsSchema`，注册后 `settingsSchemaOf` / `settingsOf` 默认值与
 *   非法值校验；schema 不含旧 v1 字段；
 * - 设置适配器把 `binary.path` / `typescriptPath` 映射为现有 host 的 manual/auto artifact：
 *   自定义路径优先、默认仍走自动定位（托管 server + 项目 TypeScript）；
 * - `enabled: false` 使 `resolveServer` 返回 undefined、`inspect` 给可读原因，编辑器语言
 *   与其它 provider 不受影响；
 * - `binary.arguments` / `binary.env` 追加/覆盖启动规格且忽略坏项；
 * - root 传给 `platform.settingsOf(providerId, root)`（adapter 与 provider 回退都按根读）；
 * - 没有 `settingsOf` 的旧 fake 平台不抛，仍按内置默认/注入的宿主设置工作。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const LIB = process.env.TYPESCRIPT_V2_LIB ?? '../lib'
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PROVIDER_ID = 'typescript#language-server'
const ROOT = '/work/app'
const HOME = '/home/dev'
const TLS_INSTALL = `${HOME}/.dsh/dshIDE/language-servers/typescript/6.1.0`

const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const { validateSettingsSchema, validateSettingsValue } = await import(
  '@zhangzhian/dsh-ide-shared/language-v2'
)
const v2 = await import(`${LIB}/v2/index.js`)
const { TypeScriptLanguageServiceHost } = await import(`${LIB}/language-service/definition.js`)
const { createLanguageServiceSettingsPort, LANGUAGE_SERVER_DISABLED_REASON } = v2
const { TYPESCRIPT_INSTALL_PLAN, TYPESCRIPT_RUNTIME_INSTALL_PLAN } = await import(
  `${LIB}/language-service/locate.js`
)

function schemaFile() {
  return JSON.parse(readFileSync(new URL('../settings/language-server.schema.json', import.meta.url), 'utf8'))
}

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
    readDir: async (path) => {
      const prefix = `${String(path).replace(/\/+$/u, '')}/`
      const names = new Set()
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue
        const [entry] = key.slice(prefix.length).split('/')
        if (entry !== undefined && entry !== '') names.add(entry)
      }
      return [...names]
    },
  }
}

/** 显式宿主（内存 fs / 可选设置端口 getter）。 */
function hostOf(fs, settingsGetter) {
  return new TypeScriptLanguageServiceHost({
    fs: () => fs,
    ...(settingsGetter === undefined ? {} : { settings: settingsGetter }),
    home: () => HOME,
    platform: () => 'linux',
  })
}

/** 手动模式的设置端口（server / typescript 都走配置路径，不做磁盘校验）。 */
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

function fakeDebugRuntime() {
  return {
    async createBackend() {
      throw new Error('debug backend must not be used in settings tests')
    },
    inspect: () => ({ available: false }),
    rememberRuntime: () => {},
  }
}

function resolveCtx(root = ROOT, settings = {}, env = { PATH: '/usr/bin' }) {
  return {
    root,
    env,
    settings,
    platform: 'linux',
    providerId: PROVIDER_ID,
    signal: new AbortController().signal,
    log: () => {},
  }
}

function runDepsOf(fs = probeFsOf()) {
  return { fs: () => fs, platform: () => 'linux', home: () => HOME }
}

function registerWith(platform, options = {}) {
  const fs = options.fs ?? probeFsOf()
  const host = options.host ?? hostOf(fs, options.settings)
  return v2.registerTypeScriptV2(platform, {
    host,
    runDeps: runDepsOf(fs),
    debugRuntime: fakeDebugRuntime(),
    manifestRoot: PACKAGE_ROOT,
  })
}

test('★ W8 manifest/schema：settingsSchema 声明、注册后可读、默认值与非法值校验', () => {
  const schema = schemaFile()
  assert.deepEqual(validateSettingsSchema(schema), [])
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.properties.enabled.type, 'boolean')
  assert.equal(schema.properties.enabled.default, true)
  assert.equal(schema.properties.binary.type, 'object')
  assert.equal(schema.properties.binary.additionalProperties, false)
  assert.equal(schema.properties.binary.properties.path.default, '')
  assert.deepEqual(schema.properties.binary.properties.arguments.default, [])
  assert.deepEqual(schema.properties.binary.properties.env.default, [])
  assert.equal(schema.properties.typescriptPath.type, 'string')
  assert.equal(schema.properties.typescriptPath.default, '')
  assert.equal(schema.properties.installPolicy.type, 'string')
  assert.deepEqual(schema.properties.installPolicy.enum, ['auto', 'manual'])
  assert.equal(schema.properties.installPolicy.title, 'Installation mode')
  assert.equal(typeof schema.properties.installPolicy.description, 'string')
  assert.equal('default' in schema.properties.installPolicy, false)
  for (const forbidden of ['version', 'trace', 'mode']) {
    assert.equal(forbidden in schema.properties, false, `W8 schema must not restore v1 field ${forbidden}`)
  }
  assert.equal(typeof schema.title, 'string')
  assert.equal(typeof schema.description, 'string')

  const declared = packFile().providers.find((provider) => provider.id === 'language-server')
  assert.equal(declared.settingsSchema, 'settings/language-server.schema.json')
  assert.equal(
    v2.TYPESCRIPT_V2_MANIFEST.providers.find((provider) => provider.id === 'language-server').settingsSchema,
    'settings/language-server.schema.json',
  )

  const platform = new LanguagePlatform()
  const registration = registerWith(platform)
  assert.deepEqual(platform.manifestSchemaIssuesOf('typescript'), [])
  assert.deepEqual(platform.settingsSchemaOf(PROVIDER_ID), schema)
  const resolved = platform.settingsOf(PROVIDER_ID)
  assert.deepEqual(resolved.value, {
    enabled: true,
    binary: { path: '', arguments: [], env: [] },
    typescriptPath: '',
  })
  assert.deepEqual(resolved.issues, [])

  assert.ok(validateSettingsValue(schema, { enabled: 'yes' }).some((issue) => issue.path === '$.enabled'))
  assert.ok(validateSettingsValue(schema, { extra: true }).some((issue) => issue.path === '$.extra'))
  assert.ok(validateSettingsValue(schema, { binary: { path: 3 } }).some((issue) => issue.path === '$.binary.path'))
  assert.ok(
    validateSettingsValue(schema, { binary: { arguments: ['--ok', 3] } }).some(
      (issue) => issue.path === '$.binary.arguments[1]',
    ),
  )
  assert.ok(validateSettingsValue(schema, { binary: { env: [1] } }).some((issue) => issue.path === '$.binary.env[0]'))
  assert.ok(validateSettingsValue(schema, { typescriptPath: false }).some((issue) => issue.path === '$.typescriptPath'))
  for (const policy of ['auto', 'manual']) {
    assert.deepEqual(validateSettingsValue(schema, { installPolicy: policy }), [])
  }
  assert.ok(
    validateSettingsValue(schema, { installPolicy: 'sometimes' }).some(
      (issue) => issue.path === '$.installPolicy',
    ),
  )
  assert.ok(
    validateSettingsValue(schema, { installPolicy: true }).some(
      (issue) => issue.path === '$.installPolicy',
    ),
  )
  assert.ok(
    validateSettingsValue(schema, { binary: { mode: 'manual' } }).some((issue) => issue.path === '$.binary.mode'),
  )

  platform.setSettings(PROVIDER_ID, 'global', { enabled: false })
  assert.equal(platform.settingsOf(PROVIDER_ID).value.enabled, false)
  registration.dispose()
})

test('★ W8 adapter：binary.path/typescriptPath 自定义优先，空值回自动定位；按 root 读设置', async () => {
  const tlsPackage = JSON.stringify({ name: 'typescript-language-server', version: '6.1.0' })
  const tsPackage = JSON.stringify({ name: 'typescript', version: '5.9.3' })
  const fs = probeFsOf({
    [`${TLS_INSTALL}/node_modules/.bin/typescript-language-server`]: '',
    [`${TLS_INSTALL}/node_modules/typescript-language-server/package.json`]: tlsPackage,
    [`${ROOT}/node_modules/typescript/lib/tsserver.js`]: '',
    [`${ROOT}/node_modules/typescript/package.json`]: tsPackage,
  })

  const calls = []
  const platformWith = (value, layers) => ({
    settingsOf(providerId, root) {
      calls.push({ providerId, root })
      return { value, ...(layers === undefined ? {} : { layers }) }
    },
  })
  const defaults = {
    enabled: true,
    binary: { path: '', arguments: [], env: [] },
    typescriptPath: '',
  }

  const defaultPort = createLanguageServiceSettingsPort(platformWith(defaults), PROVIDER_ID)
  assert.notEqual(defaultPort, undefined)
  const defaultHost = hostOf(fs, () => defaultPort)
  const defaultSpec = await defaultHost.resolveServer({ root: ROOT, env: {} })
  assert.notEqual(defaultSpec, undefined)
  assert.equal(defaultSpec.command, `${TLS_INSTALL}/node_modules/.bin/typescript-language-server`)
  assert.equal(defaultSpec.initializationOptions.tsserver.path, `${ROOT}/node_modules/typescript/lib/tsserver.js`)
  assert.deepEqual(defaultSpec.args, ['--stdio', '--log-level', '2'])
  const defaultInspection = await defaultHost.inspect({ root: ROOT, env: {} })
  assert.equal(defaultInspection.available, true)
  assert.equal(defaultInspection.source, 'managed')
  assert.equal((await defaultPort.artifact('typescript', ROOT, 'server')).mode.value, 'auto')
  assert.equal((await defaultPort.artifact('typescript', ROOT, 'typescript')).mode.value, 'auto')
  assert.ok(calls.length > 0)
  assert.ok(calls.every((call) => call.providerId === PROVIDER_ID && call.root === ROOT))

  calls.length = 0
  const customValue = {
    enabled: true,
    binary: { path: '/custom/typescript-language-server', arguments: [], env: [] },
    typescriptPath: '/custom/typescript/lib',
  }
  const customLayers = {
    project: { binary: { path: '/custom/typescript-language-server' }, typescriptPath: '/custom/typescript/lib' },
  }
  const customPort = createLanguageServiceSettingsPort(
    platformWith(customValue, customLayers),
    PROVIDER_ID,
  )
  const customHost = hostOf(fs, () => customPort)
  const customSpec = await customHost.resolveServer({ root: ROOT, env: {} })
  assert.notEqual(customSpec, undefined)
  assert.equal(customSpec.command, '/custom/typescript-language-server')
  assert.equal(customSpec.initializationOptions.tsserver.path, '/custom/typescript/lib/tsserver.js')
  assert.equal(customSpec.settings.typescript.tsserverPath, '/custom/typescript/lib/tsserver.js')
  const customInspection = await customHost.inspect({ root: ROOT, env: {} })
  assert.equal(customInspection.available, true)
  assert.equal(customInspection.source, 'configured')
  const serverArtifact = await customPort.artifact('typescript', ROOT, 'server')
  assert.equal(serverArtifact.mode.value, 'manual')
  assert.equal(serverArtifact.mode.source, 'project')
  assert.equal(serverArtifact.path.value, '/custom/typescript-language-server')
  const tsArtifact = await customPort.artifact('typescript', ROOT, 'typescript')
  assert.equal(tsArtifact.mode.value, 'manual')
  assert.equal(tsArtifact.path.value, '/custom/typescript/lib')
  const effective = await customPort.effective('typescript', ROOT)
  assert.equal(effective.path.value, '/custom/typescript-language-server')
  assert.equal(effective.trace.value, 'off')
})

test('★ installPolicy：显式 auto 忽略 binary.path/typescriptPath，manual 用配置路径（含空路径），缺省/非法按路径推断', async () => {
  const policyValues = new Map([
    [
      '/auto',
      {
        value: {
          enabled: true,
          installPolicy: 'auto',
          binary: { path: '/custom/typescript-language-server', arguments: [], env: [] },
          typescriptPath: '/custom/typescript/lib',
        },
        layers: {
          defaults: {},
          global: { installPolicy: 'auto' },
          project: { installPolicy: 'auto' },
        },
      },
    ],
    [
      '/manual',
      {
        value: {
          enabled: true,
          installPolicy: 'manual',
          binary: { path: '/custom/typescript-language-server', arguments: [], env: [] },
          typescriptPath: '/custom/typescript/lib',
        },
        layers: {
          defaults: {},
          global: {},
          project: {
            installPolicy: 'manual',
            binary: { path: '/custom/typescript-language-server' },
            typescriptPath: '/custom/typescript/lib',
          },
        },
      },
    ],
    [
      '/manual-empty',
      {
        value: {
          enabled: true,
          installPolicy: 'manual',
          binary: { path: '', arguments: [], env: [] },
          typescriptPath: '',
        },
        layers: { defaults: {}, global: { installPolicy: 'manual' }, project: {} },
      },
    ],
    [
      '/absent-custom',
      {
        value: {
          enabled: true,
          binary: { path: '/legacy/typescript-language-server', arguments: [], env: [] },
          typescriptPath: '/legacy/typescript/lib',
        },
        layers: {
          defaults: {},
          global: {
            binary: { path: '/legacy/typescript-language-server' },
            typescriptPath: '/legacy/typescript/lib',
          },
          project: {},
        },
      },
    ],
    [
      '/absent-empty',
      {
        value: {
          enabled: true,
          binary: { path: '', arguments: [], env: [] },
          typescriptPath: '',
        },
        layers: { defaults: {}, global: {}, project: {} },
      },
    ],
    [
      '/invalid',
      {
        value: {
          enabled: true,
          installPolicy: 'sometimes',
          binary: { path: '/legacy/invalid-policy', arguments: [], env: [] },
          typescriptPath: '',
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
  const port = createLanguageServiceSettingsPort(
    {
      settingsOf(providerId, root) {
        assert.equal(providerId, PROVIDER_ID)
        return policyValues.get(root)
      },
    },
    PROVIDER_ID,
  )
  assert.notEqual(port, undefined)

  // 显式 auto：server 与 typescript 都忽略非空配置路径。
  const autoServer = await port.artifact('typescript', '/auto', 'server')
  assert.equal(autoServer.mode.value, 'auto')
  assert.equal(autoServer.path.value, '')
  const autoSdk = await port.artifact('typescript', '/auto', 'typescript')
  assert.equal(autoSdk.mode.value, 'auto')
  assert.equal(autoSdk.path.value, '')
  const autoEffective = await port.effective('typescript', '/auto')
  assert.equal(autoEffective.path.value, '')
  assert.equal(autoEffective.installPolicy.value, 'auto')
  assert.equal(autoEffective.trace.value, 'off')

  // 显式 manual + 非空路径：两个产物都原样 manual。
  const manualServer = await port.artifact('typescript', '/manual', 'server')
  assert.equal(manualServer.mode.value, 'manual')
  assert.equal(manualServer.mode.source, 'project')
  assert.equal(manualServer.path.value, '/custom/typescript-language-server')
  const manualSdk = await port.artifact('typescript', '/manual', 'typescript')
  assert.equal(manualSdk.mode.value, 'manual')
  assert.equal(manualSdk.path.value, '/custom/typescript/lib')
  const manualEffective = await port.effective('typescript', '/manual')
  assert.equal(manualEffective.path.value, '/custom/typescript-language-server')
  assert.equal(manualEffective.installPolicy.value, 'manual')
  assert.equal(manualEffective.trace.value, 'off')

  // 显式 manual + 空路径：都保持 manual 空路径，不回退 auto。
  const emptyServer = await port.artifact('typescript', '/manual-empty', 'server')
  assert.equal(emptyServer.mode.value, 'manual')
  assert.equal(emptyServer.mode.source, 'global')
  assert.equal(emptyServer.path.value, '')
  const emptySdk = await port.artifact('typescript', '/manual-empty', 'typescript')
  assert.equal(emptySdk.mode.value, 'manual')
  assert.equal(emptySdk.path.value, '')
  const emptyEffective = await port.effective('typescript', '/manual-empty')
  assert.equal(emptyEffective.path.value, '')
  assert.equal(emptyEffective.installPolicy.value, 'manual')

  // 缺省 / 非法：保持既有按路径推断行为，effective 也保持既有形状。
  const absentServer = await port.artifact('typescript', '/absent-custom', 'server')
  assert.equal(absentServer.mode.value, 'manual')
  assert.equal(absentServer.path.value, '/legacy/typescript-language-server')
  const absentSdk = await port.artifact('typescript', '/absent-custom', 'typescript')
  assert.equal(absentSdk.mode.value, 'manual')
  assert.equal(absentSdk.path.value, '/legacy/typescript/lib')
  assert.equal((await port.artifact('typescript', '/absent-empty', 'server')).mode.value, 'auto')
  assert.equal((await port.artifact('typescript', '/absent-empty', 'typescript')).mode.value, 'auto')
  const absentEffective = await port.effective('typescript', '/absent-custom')
  assert.equal(absentEffective.path.value, '/legacy/typescript-language-server')
  assert.equal(absentEffective.installPolicy.value, 'manual')
  const invalidServer = await port.artifact('typescript', '/invalid', 'server')
  assert.equal(invalidServer.mode.value, 'manual')
  assert.equal(invalidServer.path.value, '/legacy/invalid-policy')
  assert.equal((await port.artifact('typescript', '/invalid', 'typescript')).mode.value, 'auto')
})

test('★ W8 根感知：项目层显式空串覆盖全局手动 binary.path / typescriptPath 回到 auto，其它 root 继承全局', async () => {
  const platform = new LanguagePlatform()
  const registration = registerWith(platform, { fs: probeFsOf() })
  try {
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: { path: '/global/typescript-language-server', arguments: ['--global-arg'] },
      typescriptPath: '/global/typescript/lib',
    })
    platform.setSettings(
      PROVIDER_ID,
      'project',
      { binary: { path: '' }, typescriptPath: '' },
      '/root-a',
    )

    const resolved = platform.settingsOf(PROVIDER_ID, '/root-a')
    assert.deepEqual(resolved.issues, [])
    assert.equal(resolved.value.binary.path, '')
    assert.equal(resolved.value.typescriptPath, '')
    assert.deepEqual(resolved.value.binary.arguments, ['--global-arg'])
    assert.deepEqual(resolved.layers.project, {
      binary: { path: '' },
      typescriptPath: '',
    })
    assert.equal(resolved.layers.global.binary.path, '/global/typescript-language-server')
    assert.equal(resolved.layers.global.typescriptPath, '/global/typescript/lib')

    const port = createLanguageServiceSettingsPort(platform, PROVIDER_ID)
    assert.notEqual(port, undefined)
    const autoServer = await port.artifact('typescript', '/root-a', 'server')
    assert.equal(autoServer.mode.value, 'auto')
    assert.equal(autoServer.path.value, '')
    const autoSdk = await port.artifact('typescript', '/root-a', 'typescript')
    assert.equal(autoSdk.mode.value, 'auto')
    assert.equal(autoSdk.path.value, '')
    const autoEffective = await port.effective('typescript', '/root-a')
    assert.equal(autoEffective.path.value, '')

    // 未覆盖的项目 root 仍继承全局手动路径。
    const inheritedServer = await port.artifact('typescript', '/root-b', 'server')
    assert.equal(inheritedServer.mode.value, 'manual')
    assert.equal(inheritedServer.path.value, '/global/typescript-language-server')
    assert.equal(inheritedServer.path.source, 'global')
    const inheritedSdk = await port.artifact('typescript', '/root-b', 'typescript')
    assert.equal(inheritedSdk.mode.value, 'manual')
    assert.equal(inheritedSdk.path.value, '/global/typescript/lib')
  } finally {
    registration.dispose()
  }
})

test('★ W8 provider：enabled=false 不启动、arguments/env 安全叠加、平台设置按根回退', async () => {
  const platform = new LanguagePlatform()
  const fs = probeFsOf()
  const host = hostOf(fs, () => manualSettings('/fake/tls', '/fake/ts/lib'))
  const registration = registerWith(platform, { fs, host })
  const server = platform.provider(PROVIDER_ID)?.implementation
  assert.notEqual(server, undefined)

  const baseline = await server.resolveServer(resolveCtx())
  assert.notEqual(baseline, undefined)
  assert.equal(baseline.command, '/fake/tls')
  assert.deepEqual(baseline.args, ['--stdio', '--log-level', '2'])
  assert.equal(baseline.env, undefined)

  const withOverrides = await server.resolveServer(
    resolveCtx(ROOT, {
      enabled: true,
      binary: {
        arguments: ['--extra', 42, '', '   ', '--flag=value'],
        env: ['FOO=1=2', 'BAD', '=x', '  =y', 7, 'PATH=/custom/bin', 'EMPTY='],
      },
    }),
  )
  assert.notEqual(withOverrides, undefined)
  assert.deepEqual(withOverrides.args, ['--stdio', '--log-level', '2', '--extra', '--flag=value'])
  assert.deepEqual(withOverrides.env, { FOO: '1=2', PATH: '/custom/bin', EMPTY: '' })
  assert.equal(withOverrides.command, baseline.command)
  assert.deepEqual(withOverrides.initializationOptions, baseline.initializationOptions)
  assert.deepEqual(withOverrides.settings, baseline.settings)
  assert.deepEqual(await server.settingsFor(resolveCtx(ROOT, { enabled: true })), baseline.settings)

  assert.equal(await server.resolveServer(resolveCtx(ROOT, { enabled: false })), undefined)
  const inspection = await server.inspect(resolveCtx(ROOT, { enabled: false }))
  assert.equal(inspection.available, false)
  assert.equal(inspection.reason, LANGUAGE_SERVER_DISABLED_REASON)
  assert.match(inspection.reason, /disabled/u)
  // 编辑器语言与其它 provider 不受 enabled=false 影响。
  assert.equal(platform.languageOf('src/main.ts'), 'typescript')
  assert.equal(platform.languageOf('src/main.js'), 'javascript')
  assert.notEqual(platform.provider('typescript#run'), undefined)
  assert.notEqual(platform.provider('typescript#node-debugger'), undefined)

  // context.settings 为空（旧核心）时 provider 从 platform.settingsOf(id, root) 回退读取。
  platform.setSettings(PROVIDER_ID, 'global', {
    enabled: true,
    binary: { arguments: ['--from-platform'] },
  })
  const fromPlatform = await server.resolveServer(resolveCtx(ROOT, {}))
  assert.notEqual(fromPlatform, undefined)
  assert.deepEqual(fromPlatform.args, ['--stdio', '--log-level', '2', '--from-platform'])
  platform.setSettings(PROVIDER_ID, 'global', { enabled: false })
  assert.equal(await server.resolveServer(resolveCtx(ROOT, {})), undefined)
  assert.equal((await server.inspect(resolveCtx(ROOT, {}))).available, false)
  registration.dispose()
})

test('★ W8 根感知默认宿主：无显式 host 时按请求 root 读取 settingsOf，且只影响对应根', async () => {
  const registered = []
  const manifestCalls = []
  const calls = []
  const valueByRoot = {
    '/work/a': {
      enabled: true,
      binary: { path: '/servers/a/typescript-language-server', arguments: ['--a'], env: ['A=1'] },
      typescriptPath: '/sdks/a',
    },
    '/work/b': {
      enabled: true,
      binary: { path: '/servers/b/typescript-language-server', arguments: ['--b'], env: ['B=2'] },
      typescriptPath: '/sdks/b',
    },
  }
  const platform = {
    registerManifest(_manifest, options) {
      manifestCalls.push(options)
      return () => {}
    },
    registerLanguage() {
      return () => {}
    },
    registerProvider(registration) {
      registered.push(registration)
      return () => {}
    },
    settingsOf(providerId, root) {
      calls.push({ providerId, root })
      return { value: valueByRoot[root] }
    },
  }
  const fs = probeFsOf()
  const registration = v2.registerTypeScriptV2(platform, {
    runDeps: runDepsOf(fs),
    debugRuntime: fakeDebugRuntime(),
    manifestRoot: PACKAGE_ROOT,
  })
  assert.equal(manifestCalls.length, 1)
  assert.ok(manifestCalls[0].schemas instanceof Map)
  assert.notEqual(manifestCalls[0].schemas.get(PROVIDER_ID), undefined)
  const provider = registered.find((entry) => entry.descriptor.id === PROVIDER_ID)?.implementation
  assert.notEqual(provider, undefined)

  const specA = await provider.resolveServer(resolveCtx('/work/a', {}))
  assert.notEqual(specA, undefined)
  assert.equal(specA.command, '/servers/a/typescript-language-server')
  assert.deepEqual(specA.args, ['--stdio', '--log-level', '2', '--a'])
  assert.deepEqual(specA.env, { A: '1' })
  assert.equal(specA.initializationOptions.tsserver.path, '/sdks/a/lib/tsserver.js')
  const inspectionA = await provider.inspect(resolveCtx('/work/a', {}))
  assert.equal(inspectionA.available, true)
  assert.equal(inspectionA.source, 'configured')

  const specB = await provider.resolveServer(resolveCtx('/work/b', {}))
  assert.notEqual(specB, undefined)
  assert.equal(specB.command, '/servers/b/typescript-language-server')
  assert.deepEqual(specB.args, ['--stdio', '--log-level', '2', '--b'])
  assert.deepEqual(specB.env, { B: '2' })
  assert.equal(specB.initializationOptions.tsserver.path, '/sdks/b/lib/tsserver.js')

  assert.ok(calls.length > 0)
  assert.ok(calls.every((call) => call.providerId === PROVIDER_ID))
  assert.ok(calls.some((call) => call.root === '/work/a'))
  assert.ok(calls.some((call) => call.root === '/work/b'))
  assert.equal(calls.some((call) => call.root === undefined), false, '必须带请求 root 读取根感知设置')
  registration.dispose()
})

test('★ W8 兼容：没有 settingsOf 的旧 fake 平台不抛（显式宿主仍生效 / 默认宿主回退内置）', async () => {
  const makeFakePlatform = (registered) => ({
    registerManifest() {
      return () => {}
    },
    registerLanguage() {
      return () => {}
    },
    registerProvider(registration) {
      registered.push(registration)
      return () => {}
    },
  })
  const fs = probeFsOf()
  const host = hostOf(fs, () => manualSettings('/fake/tls', '/fake/ts/lib'))
  const registered = []
  const registration = v2.registerTypeScriptV2(makeFakePlatform(registered), {
    host,
    runDeps: runDepsOf(fs),
    debugRuntime: fakeDebugRuntime(),
    manifestRoot: PACKAGE_ROOT,
  })
  const provider = registered.find((entry) => entry.descriptor.id === PROVIDER_ID)?.implementation
  assert.notEqual(provider, undefined)
  const spec = await provider.resolveServer(resolveCtx())
  assert.notEqual(spec, undefined)
  assert.equal(spec.command, '/fake/tls')
  assert.deepEqual(spec.args, ['--stdio', '--log-level', '2'])
  assert.equal(spec.env, undefined)
  assert.equal((await provider.inspect(resolveCtx())).available, true)
  registration.dispose()

  const registered2 = []
  const registration2 = v2.registerTypeScriptV2(makeFakePlatform(registered2), {
    runDeps: runDepsOf(fs),
    debugRuntime: fakeDebugRuntime(),
    manifestRoot: PACKAGE_ROOT,
  })
  const provider2 = registered2.find((entry) => entry.descriptor.id === PROVIDER_ID)?.implementation
  assert.notEqual(provider2, undefined)
  // 旧平台没有 settingsOf：默认宿主按内置默认（auto/空路径）工作，不抛；显式禁用仍生效。
  assert.equal(await provider2.resolveServer(resolveCtx(ROOT, { enabled: false })), undefined)
  assert.doesNotThrow(() => createLanguageServiceSettingsPort({}, PROVIDER_ID))
  assert.equal(createLanguageServiceSettingsPort({}, PROVIDER_ID), undefined)
  registration2.dispose()
})

test('★ W8 artifacts：服务器缺失时仍返回 server/typescript 声明与可执行安装规格；缺 definition 返回 []', async () => {
  const platform = new LanguagePlatform()
  const fs = probeFsOf()
  const registration = registerWith(platform, { fs, host: hostOf(fs) })
  const server = platform.provider(PROVIDER_ID)?.implementation
  assert.notEqual(server, undefined)
  assert.equal(await server.resolveServer(resolveCtx()), undefined, '空 fs 下服务器缺失，resolveServer 不应可用')
  assert.equal(typeof server.artifacts, 'function')
  // disabled 也不影响产物声明（安装器/状态入口需要拿到安装规格）。
  const artifacts = await server.artifacts(resolveCtx(ROOT, { enabled: false }))
  assert.equal(artifacts.length, 2)
  const serverArtifact = artifacts.find((artifact) => artifact.id === 'server')
  const runtimeArtifact = artifacts.find((artifact) => artifact.id === 'typescript')
  assert.notEqual(serverArtifact, undefined)
  assert.notEqual(runtimeArtifact, undefined)
  assert.equal(serverArtifact.role, 'server')
  assert.equal(runtimeArtifact.role, 'runtime')
  assert.equal(serverArtifact.auto.kind, 'managed')
  if (serverArtifact.auto.kind === 'managed') {
    const install = serverArtifact.auto.install
    assert.equal(install.kind, 'package')
    assert.equal(install.label, serverArtifact.label)
    assert.equal(install.package, 'typescript-language-server')
    assert.equal(install.version, '6.1.0')
    assert.equal(install.url, TYPESCRIPT_INSTALL_PLAN.integrity.url)
    assert.equal(install.sha256, TYPESCRIPT_INSTALL_PLAN.integrity.sha256)
    assert.equal(install.metadata?.manager, 'npm')
    assert.equal(install.metadata?.bin, 'typescript-language-server')
    assert.equal(install.metadata?.verification, 'root-sha256')
    assert.equal(install.metadata?.license, 'Apache-2.0')
    assert.deepEqual(install.metadata?.legacyInstallPlan, TYPESCRIPT_INSTALL_PLAN)
  }
  assert.equal(runtimeArtifact.auto.kind, 'managed')
  if (runtimeArtifact.auto.kind === 'managed') {
    const install = runtimeArtifact.auto.install
    assert.equal(install.kind, 'package')
    assert.equal(install.package, 'typescript')
    assert.equal(install.version, '5.9.3')
    assert.equal(install.url, TYPESCRIPT_RUNTIME_INSTALL_PLAN.integrity.url)
    assert.equal(install.sha256, TYPESCRIPT_RUNTIME_INSTALL_PLAN.integrity.sha256)
    assert.equal(install.metadata?.manager, 'npm')
    assert.equal(install.metadata?.bin, 'tsc')
    assert.equal(install.metadata?.verification, 'root-sha256')
    assert.equal(install.metadata?.sizeBytes, 4377468)
    assert.equal(install.metadata?.license, 'Apache-2.0')
    assert.deepEqual(install.metadata?.legacyInstallPlan, TYPESCRIPT_RUNTIME_INSTALL_PLAN)
  }
  const serverFact = await serverArtifact.inspect(resolveCtx())
  assert.equal(serverFact.present, false)
  assert.equal(typeof serverFact.reason, 'string')
  const runtimeFact = await runtimeArtifact.inspect(resolveCtx())
  assert.equal(runtimeFact.present, false)
  assert.equal(typeof runtimeFact.reason, 'string')
  registration.dispose()

  // 能解析出启动规格时，launch spec 也携带同一份产物声明。
  const platform2 = new LanguagePlatform()
  const registration2 = registerWith(platform2, {
    host: hostOf(probeFsOf(), () => manualSettings('/fake/tls', '/fake/ts/lib')),
  })
  const server2 = platform2.provider(PROVIDER_ID)?.implementation
  const spec = await server2.resolveServer(resolveCtx())
  assert.notEqual(spec, undefined)
  assert.equal(spec.artifacts?.length, 2)
  assert.deepEqual(
    spec.artifacts?.map((artifact) => [artifact.id, artifact.role]),
    [['server', 'server'], ['typescript', 'runtime']],
  )
  registration2.dispose()

  // 缺 definition：artifacts() 返回 []，resolveServer 不可用，inspect 给可读原因。
  const bare = v2.createTypeScriptLanguageServerProvider(undefined)
  assert.equal(typeof bare.artifacts, 'function')
  assert.deepEqual(await bare.artifacts(resolveCtx()), [])
  assert.equal(await bare.resolveServer(resolveCtx()), undefined)
  const bareInspection = await bare.inspect(resolveCtx())
  assert.equal(bareInspection.available, false)
  assert.match(bareInspection.reason ?? '', /definition/u)

  // 归档安装计划：verification / candidates / legacyInstallPlan 均保留。
  const candidates = async () => []
  const archivePlan = { kind: 'artifact', verification: 'sha256', candidates }
  const mapped = v2.mapLanguageServiceInstallPlan(archivePlan, 'archive')
  assert.equal(mapped.kind, 'artifact')
  assert.equal(mapped.label, 'archive')
  assert.equal(mapped.metadata?.verification, 'sha256')
  assert.equal(mapped.metadata?.candidates, candidates)
  assert.equal(mapped.metadata?.legacyInstallPlan, archivePlan)
})
