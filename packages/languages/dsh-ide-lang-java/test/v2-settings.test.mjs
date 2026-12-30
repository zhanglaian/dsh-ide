/**
 * **Java v2 设置模型与运行时接线**（ADR-0038）的验收测试。
 *
 * 覆盖：
 * 1. manifest 声明 `settings/jdtls.schema.json`，经真实 `LanguagePlatform` 注册后
 *    `settingsSchemaOf('java#jdtls')` 存在、默认值正确、非法值被 schema 校验；
 * 2. 默认（空 binary.path / jdkPath）自动发现托管 jdtls + 托管 JDK；
 *    v2 设置里的 binary.path / jdkPath / maxHeapMb / binary.arguments / binary.env
 *    实际进入 resolveServer 的启动规格；清空后回到自动；
 * 3. enabled=false 时 resolveServer 返回 undefined、inspect 给出可读原因，且不调用
 *    语言服务实现（不会 spawn）；
 * 4. 根感知：适配器与注册后的 provider 都把工作区根传给 `settingsOf`，两个 root
 *    各自取自己的设置；适配器的 Config 回退只在 v2 未显式设置时生效。
 *
 * 不要求真实 jdtls/JDK：fs 探测用内存假 fs，平台用真实 LanguagePlatform 或最小
 * 结构 stub。默认从 `../lib/` 导入编译产物；临时编译到 `.scratch/lib` 时可用
 * `DSH_W5_LIB_ROOT=../.scratch/lib/`。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const LIB_ROOT = new URL(process.env.DSH_W5_LIB_ROOT ?? '../lib/', import.meta.url)
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PACK_JSON = new URL('../dsh-pack.json', import.meta.url)
const SCHEMA_URL = new URL('../settings/jdtls.schema.json', import.meta.url)

const { LanguagePlatform } = await import('../../../base/dsh-ide-languages/lib/host/kernel.js')
const sharedV2 = await import('@zhangzhian/dsh-ide-shared/language-v2')
const javaV2 = await import(new URL('v2/index.js', LIB_ROOT))
const { JavaLanguageServiceHost } = await import(new URL('language-service/host.js', LIB_ROOT))
const { configDirNames } = await import(new URL('language-service/locate.js', LIB_ROOT))
const { JDTLS_PIN } = await import(new URL('language-service/manifest.js', LIB_ROOT))
const { temurinRuntimeRootOf } = await import(new URL('language-service/temurin.js', LIB_ROOT))

const PROVIDER_ID = 'java#jdtls'
const SERVER_LAUNCHER = 'org.eclipse.equinox.launcher_1.7.901.v20250601.jar'
const PLATFORM_CONFIG = configDirNames(process.platform)[0]
const MANAGED_JDTLS_ROOT = `/cache/${JDTLS_PIN.version}`
const MANAGED_JDK_ROOT = temurinRuntimeRootOf('/runtimes')
const CUSTOM_JDTLS_ROOT = '/opt/jdtls'
const CUSTOM_JDK_HOME = '/opt/jdk21'

const DEFAULT_SETTINGS = {
  enabled: true,
  binary: { path: '', arguments: [], env: [] },
  jdkPath: '',
  maxHeapMb: 1024,
}

/** 内存假 fs（`ProbeFs`）。 */
function probeFsOf(input = {}) {
  const dirs = new Set(input.dirs ?? [])
  const files = new Map(Object.entries(input.files ?? {}))
  const parentOf = (path) => path.replace(/\/[^/]+$/u, '') || '/'
  const ensureParents = (path) => {
    let current = parentOf(path)
    while (current !== '/' && current !== '') {
      dirs.add(current)
      current = parentOf(current)
    }
  }
  for (const path of dirs) ensureParents(path)
  for (const path of files.keys()) ensureParents(path)
  return {
    exists: async (path) => dirs.has(path) || files.has(path),
    listDir: async (path) => {
      const out = new Set()
      for (const dir of dirs) if (parentOf(dir) === path) out.add(dir.slice(path.length + 1))
      for (const file of files.keys()) if (parentOf(file) === path) out.add(file.slice(path.length + 1))
      return [...out]
    },
    readText: async (path) => files.get(path),
  }
}

/** 托管（自动）可用的 jdtls + JDK 夹具，同时放一套自定义路径夹具。 */
function fixture() {
  return probeFsOf({
    dirs: [
      '/cache',
      MANAGED_JDTLS_ROOT,
      `${MANAGED_JDTLS_ROOT}/plugins`,
      `${MANAGED_JDTLS_ROOT}/${PLATFORM_CONFIG}`,
      '/runtimes',
      MANAGED_JDK_ROOT,
      `${MANAGED_JDK_ROOT}/bin`,
      CUSTOM_JDTLS_ROOT,
      `${CUSTOM_JDTLS_ROOT}/plugins`,
      `${CUSTOM_JDTLS_ROOT}/${PLATFORM_CONFIG}`,
      CUSTOM_JDK_HOME,
      `${CUSTOM_JDK_HOME}/bin`,
    ],
    files: {
      [`${MANAGED_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`]: '',
      [`${MANAGED_JDK_ROOT}/release`]: 'JAVA_VERSION="21.0.13.1"\n',
      [`${MANAGED_JDK_ROOT}/bin/java`]: '',
      [`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`]: '',
      [`${CUSTOM_JDK_HOME}/release`]: 'JAVA_VERSION="17.0.9"\n',
      [`${CUSTOM_JDK_HOME}/bin/java`]: '',
    },
  })
}

/** 造宿主（真实 v2 设置适配器接到 host 的 runtimeSettings / artifactSettings）。 */
function makeHost(platform, options = {}) {
  const adapter = javaV2.createJavaV2SettingsAdapter({
    platform,
    ...(options.fallback === undefined ? {} : { fallback: options.fallback }),
  })
  const host = new JavaLanguageServiceHost({
    fs: () => options.fs ?? fixture(),
    settings: options.settings ?? {},
    runtimeSettings: (root) => adapter.settingsOf(root),
    artifactSettings: adapter.artifactSettings,
    paths: {
      cacheRoot: () => '/cache',
      runtimesRoot: () => '/runtimes',
      dataDirOf: () => '/data',
    },
  })
  return { host, adapter }
}

/** 最小 provider 调用上下文（故意把 context.settings 留空：验证根感知 fallback getter）。 */
function providerContext(root, extra = {}) {
  return {
    root,
    languageId: 'java',
    providerId: PROVIDER_ID,
    platform: process.platform,
    env: {},
    settings: {},
    signal: new AbortController().signal,
    log: () => {},
    ...extra,
  }
}

/** 记录调用的最小语言服务定义 fake（不会 spawn 任何进程）。 */
function spyService() {
  const calls = { resolveServer: 0, inspect: 0 }
  return {
    calls,
    service: {
      id: 'java',
      label: 'Java',
      languageIds: ['java'],
      capabilities: [],
      async resolveServer() {
        calls.resolveServer += 1
        return {
          command: '/fake/java',
          args: ['-jar', '/fake/jdtls.jar'],
          env: { EXISTING: 'keep' },
        }
      },
      async inspect() {
        calls.inspect += 1
        return { available: true }
      },
    },
  }
}

test('manifest 声明 settingsSchema；注册后 schema 可查，默认值正确，非法值被 schema 校验', () => {
  const manifest = JSON.parse(readFileSync(PACK_JSON, 'utf8'))
  const schema = JSON.parse(readFileSync(SCHEMA_URL, 'utf8'))
  assert.deepEqual(manifest, javaV2.JAVA_V2_MANIFEST)
  const declared = manifest.providers.find((provider) => provider.id === 'jdtls')
  assert.equal(declared.settingsSchema, 'settings/jdtls.schema.json')
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.properties.binary.additionalProperties, false)
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    'binary',
    'enabled',
    'installPolicy',
    'jdkPath',
    'maxHeapMb',
  ])
  assert.equal(schema.properties.installPolicy.type, 'string')
  assert.deepEqual(schema.properties.installPolicy.enum, ['auto', 'manual'])
  assert.equal(schema.properties.installPolicy.title, 'Installation mode')
  assert.equal(typeof schema.properties.installPolicy.description, 'string')
  assert.equal('default' in schema.properties.installPolicy, false)
  assert.deepEqual(
    Object.keys(schema.properties.binary.properties).sort(),
    ['arguments', 'env', 'path'],
  )
  for (const field of ['enabled', 'installPolicy', 'binary', 'jdkPath', 'maxHeapMb']) {
    assert.equal(typeof schema.properties[field].title, 'string', `${field} 需要展示 title`)
    assert.equal(typeof schema.properties[field].description, 'string', `${field} 需要展示 description`)
  }
  for (const policy of ['auto', 'manual']) {
    assert.deepEqual(sharedV2.validateSettingsValue(schema, { installPolicy: policy }), [])
  }
  assert.deepEqual(sharedV2.validateSettingsValue(schema, { installPolicy: 'sometimes' }), [
    { path: '$.installPolicy', message: 'expected one of auto, manual' },
  ])

  const platform = new LanguagePlatform()
  const dispose = javaV2.registerJavaV2(platform, { manifestRoot: PACKAGE_ROOT })
  try {
    assert.deepEqual(platform.settingsSchemaOf(PROVIDER_ID), schema)
    const resolved = platform.settingsOf(PROVIDER_ID)
    assert.deepEqual(resolved.value, DEFAULT_SETTINGS)
    assert.deepEqual(resolved.issues, [])

    const issues = sharedV2.validateSettingsValue(schema, {
      enabled: 'not-a-boolean',
      binary: { path: 42, arguments: ['ok', 7], env: ['A=1', 9], unknown: true },
      installPolicy: 'sometimes',
      jdkPath: 5,
      maxHeapMb: 'large',
    })
    assert.ok(issues.some((issue) => issue.path.includes('enabled')))
    assert.ok(issues.some((issue) => issue.path.includes('binary.path')))
    assert.ok(issues.some((issue) => issue.path.includes('binary.arguments')))
    assert.ok(issues.some((issue) => issue.path.includes('binary.env')))
    assert.ok(issues.some((issue) => issue.path.includes('installPolicy')))
    assert.ok(issues.some((issue) => issue.path.includes('jdkPath')))
    assert.ok(issues.some((issue) => issue.path.includes('maxHeapMb')))
    assert.ok(issues.some((issue) => issue.path.includes('binary.unknown')))
    assert.ok(sharedV2.validateSettingsValue(schema, { unknown: true }).length > 0)

    // 平台 settingsOf 对非法已存值也给出 schema issues（供设置端点展示/拒绝）。
    platform.setSettings(PROVIDER_ID, 'global', { enabled: 'not-a-boolean' })
    const invalid = platform.settingsOf(PROVIDER_ID)
    assert.ok(invalid.issues.some((issue) => issue.path.includes('enabled')))
  } finally {
    dispose()
    platform.dispose()
  }
})

test('installPolicy：显式 auto 忽略非空 binary.path/jdkPath，显式 manual 用配置路径（空路径仍 manual），缺省/非法按路径推断', async () => {
  const platformWith = (value, global, project = {}) => ({
    settingsOf: () => ({ value, layers: { defaults: { ...DEFAULT_SETTINGS }, global, project } }),
  })
  const base = {
    enabled: true,
    maxHeapMb: 1024,
    binary: { path: '', arguments: [], env: [] },
    jdkPath: '',
  }

  // 显式 auto：server / jdk 都走 auto 空路径，非空配置路径被忽略；settingsOf.path 也为空。
  const auto = javaV2.createJavaV2SettingsAdapter({
    platform: platformWith(
      {
        ...base,
        installPolicy: 'auto',
        binary: { path: '/custom/jdtls', arguments: [], env: [] },
        jdkPath: '/custom/jdk',
      },
      { installPolicy: 'auto' },
      { installPolicy: 'auto' },
    ),
  })
  assert.equal(auto.settingsOf('/w').path, '')
  const autoServer = await auto.settingsPort.artifact('java', '/w', 'server')
  assert.equal(autoServer.mode.value, 'auto')
  assert.equal(autoServer.mode.source, 'project')
  assert.equal(autoServer.path.value, '')
  const autoJdk = await auto.settingsPort.artifact('java', '/w', 'jdk')
  assert.equal(autoJdk.mode.value, 'auto')
  assert.equal(autoJdk.mode.source, 'project')
  assert.equal(autoJdk.path.value, '')
  const autoEffective = await auto.settingsPort.effective('java', '/w')
  assert.equal(autoEffective.installPolicy.value, 'auto')
  assert.equal(autoEffective.installPolicy.source, 'project')

  // 显式 manual + 非空路径：两个产物原样 manual。
  const manual = javaV2.createJavaV2SettingsAdapter({
    platform: platformWith(
      {
        ...base,
        installPolicy: 'manual',
        binary: { path: '/custom/jdtls', arguments: [], env: [] },
        jdkPath: '/custom/jdk',
      },
      { installPolicy: 'manual' },
      { installPolicy: 'manual', binary: { path: '/custom/jdtls' }, jdkPath: '/custom/jdk' },
    ),
  })
  assert.equal(manual.settingsOf('/w').path, '/custom/jdtls')
  const manualServer = await manual.settingsPort.artifact('java', '/w', 'server')
  assert.equal(manualServer.mode.value, 'manual')
  assert.equal(manualServer.mode.source, 'project')
  assert.equal(manualServer.path.value, '/custom/jdtls')
  assert.equal(manualServer.path.source, 'project')
  const manualJdk = await manual.settingsPort.artifact('java', '/w', 'jdk')
  assert.equal(manualJdk.mode.value, 'manual')
  assert.equal(manualJdk.mode.source, 'project')
  assert.equal(manualJdk.path.value, '/custom/jdk')
  assert.equal((await manual.settingsPort.effective('java', '/w')).installPolicy.value, 'manual')

  // 显式 manual + 空路径：mode 仍为 manual，path 为空；不回退 auto。
  const manualEmpty = javaV2.createJavaV2SettingsAdapter({
    platform: platformWith({ ...base, installPolicy: 'manual' }, { installPolicy: 'manual' }),
  })
  assert.equal(manualEmpty.settingsOf('/w').path, '')
  const emptyServer = await manualEmpty.settingsPort.artifact('java', '/w', 'server')
  assert.equal(emptyServer.mode.value, 'manual')
  assert.equal(emptyServer.mode.source, 'global')
  assert.equal(emptyServer.path.value, '')
  const emptyJdk = await manualEmpty.settingsPort.artifact('java', '/w', 'jdk')
  assert.equal(emptyJdk.mode.value, 'manual')
  assert.equal(emptyJdk.path.value, '')
  assert.equal((await manualEmpty.settingsPort.effective('java', '/w')).installPolicy.value, 'manual')

  // 缺省 installPolicy：保持既有按路径推断行为（非空 → manual，空 → auto）。
  const absent = javaV2.createJavaV2SettingsAdapter({
    platform: platformWith(
      {
        ...base,
        binary: { path: '/legacy/jdtls', arguments: [], env: [] },
        jdkPath: '/legacy/jdk',
      },
      { binary: { path: '/legacy/jdtls' }, jdkPath: '/legacy/jdk' },
    ),
  })
  const absentServer = await absent.settingsPort.artifact('java', '/w', 'server')
  assert.equal(absentServer.mode.value, 'manual')
  assert.equal(absentServer.path.value, '/legacy/jdtls')
  const absentJdk = await absent.settingsPort.artifact('java', '/w', 'jdk')
  assert.equal(absentJdk.mode.value, 'manual')
  assert.equal(absentJdk.path.value, '/legacy/jdk')
  const absentEffective = await absent.settingsPort.effective('java', '/w')
  assert.equal(absentEffective.installPolicy.value, 'auto')
  assert.equal(absentEffective.installPolicy.source, 'builtin')

  // 非法 installPolicy 等同缺省：仍按路径推断。
  const invalid = javaV2.createJavaV2SettingsAdapter({
    platform: platformWith(
      {
        ...base,
        installPolicy: 'sometimes',
        binary: { path: '/legacy/jdtls', arguments: [], env: [] },
      },
      { installPolicy: 'sometimes', binary: { path: '/legacy/jdtls' } },
    ),
  })
  const invalidServer = await invalid.settingsPort.artifact('java', '/w', 'server')
  assert.equal(invalidServer.mode.value, 'manual')
  assert.equal(invalidServer.path.value, '/legacy/jdtls')
  const invalidJdk = await invalid.settingsPort.artifact('java', '/w', 'jdk')
  assert.equal(invalidJdk.mode.value, 'auto')
  assert.equal(invalidJdk.path.value, '')
})

test('resolveServer：显式 auto 忽略自定义 jdtls/JDK 路径，显式 manual 空路径不回退自动', async () => {
  const platform = new LanguagePlatform()
  const { host } = makeHost(platform, { fs: fixture() })
  const dispose = javaV2.registerJavaV2(platform, {
    service: host.definition(),
    manifestRoot: PACKAGE_ROOT,
  })
  try {
    const provider = platform.provider(PROVIDER_ID).implementation
    const ctx = providerContext('/w')

    platform.setSettings(PROVIDER_ID, 'global', {
      installPolicy: 'auto',
      binary: { path: CUSTOM_JDTLS_ROOT },
      jdkPath: CUSTOM_JDK_HOME,
    })
    const auto = await provider.resolveServer(ctx)
    assert.ok(auto)
    assert.equal(auto.command, `${MANAGED_JDK_ROOT}/bin/java`)
    assert.ok(auto.args.includes(`${MANAGED_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.ok(!auto.args.includes(`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))

    platform.setSettings(PROVIDER_ID, 'global', {
      installPolicy: 'manual',
      binary: { path: CUSTOM_JDTLS_ROOT },
      jdkPath: CUSTOM_JDK_HOME,
    })
    const manual = await provider.resolveServer(ctx)
    assert.ok(manual)
    assert.equal(manual.command, `${CUSTOM_JDK_HOME}/bin/java`)
    assert.ok(manual.args.includes(`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))

    platform.setSettings(PROVIDER_ID, 'global', {
      installPolicy: 'manual',
      binary: { path: '' },
      jdkPath: '',
    })
    assert.equal(await provider.resolveServer(ctx), undefined)
  } finally {
    dispose()
    platform.dispose()
  }
})

test('resolveServer：默认走 auto 托管；自定义 binary.path / jdkPath / maxHeapMb / arguments / env 生效，清空回 auto', async () => {
  const platform = new LanguagePlatform()
  const { host } = makeHost(platform, { fs: fixture() })
  const dispose = javaV2.registerJavaV2(platform, {
    service: host.definition(),
    manifestRoot: PACKAGE_ROOT,
  })
  try {
    const provider = platform.provider(PROVIDER_ID).implementation
    const ctx = providerContext('/w')

    // 默认：自动发现托管安装（即使自定义 /opt 夹具存在也不能误选）。
    const auto = await provider.resolveServer(ctx)
    assert.ok(auto !== undefined, '默认设置应能自动定位托管 jdtls + 托管 JDK')
    assert.equal(auto.command, `${MANAGED_JDK_ROOT}/bin/java`)
    assert.ok(auto.args.includes('-Xmx1024m'))
    assert.ok(auto.args.includes(`${MANAGED_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.ok(!auto.args.includes(`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.equal(auto.env, undefined, '没有 binary.env 时保持 host 的 env 形态（undefined）')

    // v2 global 显式值：binary.path/jdkPath/maxHeapMb/arguments/env 全部进入启动规格。
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: {
        path: CUSTOM_JDTLS_ROOT,
        arguments: ['--extra-one', '--extra-two=2'],
        env: ['FOO=bar=baz', 'EMPTY_OK=', 'BAD', '', '=ignored'],
      },
      jdkPath: CUSTOM_JDK_HOME,
      maxHeapMb: 2048,
    })
    const custom = await provider.resolveServer(ctx)
    assert.ok(custom !== undefined)
    assert.equal(custom.command, `${CUSTOM_JDK_HOME}/bin/java`)
    assert.ok(custom.args.includes('-Xmx2048m'))
    assert.ok(!custom.args.includes('-Xmx1024m'))
    assert.ok(custom.args.includes(`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.ok(!custom.args.includes(`${MANAGED_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.deepEqual(custom.args.slice(-2), ['--extra-one', '--extra-two=2'], '额外参数追加在 host 参数之后')
    assert.equal(custom.args[custom.args.length - 3], '/data', 'host 原有参数顺序不变')
    assert.deepEqual(custom.env, { FOO: 'bar=baz', EMPTY_OK: '' }, 'value 可含 =；坏项忽略')
    assert.equal(custom.initializationOptions.settings.java['jdt.ls.java.home'], CUSTOM_JDK_HOME)
    assert.deepEqual(custom.settings, custom.initializationOptions.settings)
    assert.equal(custom.transport, 'stdio')
    assert.equal(custom.artifacts.length, 2)

    // 手动 JDK 路径原样使用、不校验/不回退到托管 JDK。
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: { path: CUSTOM_JDTLS_ROOT },
      jdkPath: '/missing/custom-jdk',
    })
    const missingJdk = await provider.resolveServer(ctx)
    assert.ok(missingJdk !== undefined)
    assert.equal(missingJdk.command, '/missing/custom-jdk/bin/java')
    assert.ok(missingJdk.args.includes('-Xmx1024m'), '未设置的 heap 回到默认 1024')
    assert.equal(missingJdk.env, undefined)

    // 清空 global 后回到 auto，不残留自定义路径 / 参数 / env。
    platform.setSettings(PROVIDER_ID, 'global', {})
    const again = await provider.resolveServer(ctx)
    assert.ok(again !== undefined)
    assert.equal(again.command, `${MANAGED_JDK_ROOT}/bin/java`)
    assert.ok(again.args.includes('-Xmx1024m'))
    assert.ok(again.args.includes(`${MANAGED_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.ok(!again.args.includes(`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.ok(!again.args.includes('--extra-one'))
    assert.equal(again.env, undefined)
  } finally {
    dispose()
    platform.dispose()
  }
})

test('根感知：项目层显式空串覆盖全局手动 binary.path / jdkPath 回到 auto，其它 root 仍继承全局', async () => {
  const platform = new LanguagePlatform()
  const { host } = makeHost(platform, { fs: fixture() })
  const dispose = javaV2.registerJavaV2(platform, {
    service: host.definition(),
    manifestRoot: PACKAGE_ROOT,
  })
  try {
    const provider = platform.provider(PROVIDER_ID).implementation
    platform.setSettings(PROVIDER_ID, 'global', {
      binary: { path: CUSTOM_JDTLS_ROOT, arguments: ['--global-arg'] },
      jdkPath: CUSTOM_JDK_HOME,
      maxHeapMb: 2048,
    })
    platform.setSettings(
      PROVIDER_ID,
      'project',
      { binary: { path: '' }, jdkPath: '' },
      '/ws/auto',
    )

    const resolved = platform.settingsOf(PROVIDER_ID, '/ws/auto')
    assert.deepEqual(resolved.issues, [])
    assert.equal(resolved.value.binary.path, '')
    assert.equal(resolved.value.jdkPath, '')
    assert.deepEqual(resolved.value.binary.arguments, ['--global-arg'])
    assert.deepEqual(resolved.layers.project, { binary: { path: '' }, jdkPath: '' })
    assert.equal(resolved.layers.global.binary.path, CUSTOM_JDTLS_ROOT)
    assert.equal(resolved.layers.global.jdkPath, CUSTOM_JDK_HOME)

    // 项目层显式空串 = 自动：使用受管 jdtls + JDK，仍保留继承的额外参数 / heap。
    const auto = await provider.resolveServer(providerContext('/ws/auto'))
    assert.ok(auto)
    assert.equal(auto.command, `${MANAGED_JDK_ROOT}/bin/java`)
    assert.ok(auto.args.includes(`${MANAGED_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.ok(!auto.args.includes(`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
    assert.ok(auto.args.includes('-Xmx2048m'))
    assert.deepEqual(auto.args.slice(-1), ['--global-arg'])

    // 未覆盖的项目 root 仍继承全局手动路径。
    const inherited = await provider.resolveServer(providerContext('/ws/global'))
    assert.ok(inherited)
    assert.equal(inherited.command, `${CUSTOM_JDK_HOME}/bin/java`)
    assert.ok(inherited.args.includes(`${CUSTOM_JDTLS_ROOT}/plugins/${SERVER_LAUNCHER}`))
  } finally {
    dispose()
    platform.dispose()
  }
})

test('enabled=false：resolveServer 返回 undefined、inspect 给出可读原因，且不调用服务实现', async () => {
  const { service, calls } = spyService()
  const platform = new LanguagePlatform()
  const dispose = javaV2.registerJavaV2(platform, {
    service,
    manifestRoot: PACKAGE_ROOT,
  })
  try {
    const provider = platform.provider(PROVIDER_ID).implementation
    const ctx = providerContext('/w')

    platform.setSettings(PROVIDER_ID, 'global', { enabled: false })
    assert.equal(await provider.resolveServer(ctx), undefined)
    assert.deepEqual(await provider.inspect(ctx), {
      available: false,
      reason: 'Java language service is disabled in settings',
    })
    assert.equal(calls.resolveServer, 0, '禁用时不得调用服务实现（不得 spawn）')
    assert.equal(calls.inspect, 0)

    platform.setSettings(PROVIDER_ID, 'global', { enabled: true })
    const spec = await provider.resolveServer(ctx)
    assert.ok(spec !== undefined)
    assert.equal(spec.command, '/fake/java')
    assert.equal(calls.resolveServer, 1)
    assert.deepEqual(await provider.inspect(ctx), { available: true })
    assert.equal(calls.inspect, 1)
  } finally {
    dispose()
    platform.dispose()
  }
})

test('artifacts()：服务器/JDK 缺失或禁用时仍返回 server/jdk 声明（含 auto.install），无 service 返回 []', async () => {
  const emptyFs = probeFsOf({ dirs: [], files: {} })
  const platform = new LanguagePlatform()
  const { host } = makeHost(platform, { fs: emptyFs })
  const dispose = javaV2.registerJavaV2(platform, {
    service: host.definition(),
    manifestRoot: PACKAGE_ROOT,
  })
  const assertDeclarations = (declared) => {
    assert.equal(declared.length, 2)
    assert.deepEqual(declared.map((artifact) => artifact.id), ['server', 'jdk'])
    assert.deepEqual(declared.map((artifact) => artifact.role), ['server', 'runtime'])
    for (const artifact of declared) {
      assert.equal(artifact.auto.kind, 'managed')
      assert.equal(artifact.auto.install.kind, 'artifact')
      assert.equal(artifact.auto.install.metadata.verification, 'sha256')
      assert.equal(artifact.auto.install.metadata.legacyInstallPlan.kind, 'artifact')
      assert.equal(typeof artifact.inspect, 'function')
    }
  }
  try {
    const provider = platform.provider(PROVIDER_ID).implementation
    const ctx = providerContext('/w')
    assert.equal(typeof provider.artifacts, 'function')

    // 服务器与 JDK 都缺失：resolveServer 失败，但产物声明仍可读。
    assert.equal(await provider.resolveServer(ctx), undefined)
    assertDeclarations(await provider.artifacts(ctx))

    // enabled=false：resolveServer 禁用，但产物声明不依赖启动/启用状态。
    platform.setSettings(PROVIDER_ID, 'global', { enabled: false })
    assert.equal(await provider.resolveServer(ctx), undefined)
    const disabled = await provider.artifacts(ctx)
    assertDeclarations(disabled)
    const fact = await disabled[0].inspect(ctx)
    assert.equal(fact.present, false)
    assert.equal(typeof fact.reason, 'string')
  } finally {
    dispose()
    platform.dispose()
  }

  // service 未定义时返回空数组，不抛。
  const missing = javaV2.createJavaLanguageServerProvider(undefined)
  assert.equal(typeof missing.artifacts, 'function')
  assert.deepEqual(await missing.artifacts(providerContext('/w')), [])
})

test('binary.arguments / binary.env 叠加到已有 LaunchSpec.args/env（不改 host 参数解析）', async () => {
  const { service, calls } = spyService()
  const provider = javaV2.createJavaLanguageServerProvider(service)
  const ctx = providerContext('/w', {
    settings: {
      enabled: true,
      binary: {
        arguments: ['--after-host', '--second'],
        env: ['EXISTING=overridden', 'NEW=value=with=equals', 'NO_EQUALS', '', '=skip', 123],
      },
    },
  })
  const spec = await provider.resolveServer(ctx)
  assert.ok(spec !== undefined)
  assert.equal(calls.resolveServer, 1)
  assert.deepEqual(spec.args, ['-jar', '/fake/jdtls.jar', '--after-host', '--second'])
  assert.deepEqual(spec.env, {
    EXISTING: 'overridden',
    NEW: 'value=with=equals',
  })
})

test('根感知：settingsOf(providerId, root) 按 root 取设置；项目清空 path 回 auto；Config 仅作未显式字段回退', async () => {
  const calls = []
  const layersOf = (overrides) => ({
    defaults: { ...DEFAULT_SETTINGS },
    global: {},
    project: {},
    ...overrides,
  })
  const rootSettings = {
    '/root-a': {
      value: {
        enabled: false,
        binary: { path: '/root-a/jdtls', arguments: ['--a'], env: ['ROOT=a'] },
        jdkPath: '/root-a/jdk',
        maxHeapMb: 4096,
      },
      layers: layersOf({
        global: { binary: { path: '/global/jdtls' } },
        project: {
          enabled: false,
          binary: { path: '/root-a/jdtls', arguments: ['--a'], env: ['ROOT=a'] },
          jdkPath: '/root-a/jdk',
          maxHeapMb: 4096,
        },
      }),
    },
    '/root-b': {
      value: {
        enabled: true,
        binary: { path: '', arguments: [], env: [] },
        jdkPath: '',
        maxHeapMb: 1024,
      },
      layers: layersOf({
        global: { binary: { path: '/global/jdtls' } },
        project: { binary: { path: '' } },
      }),
    },
  }
  const platform = {
    settingsOf(providerId, root) {
      calls.push([providerId, root])
      return rootSettings[root]
    },
  }
  const adapter = javaV2.createJavaV2SettingsAdapter({
    platform,
    fallback: { enabled: false, path: '/fallback/jdtls', maxHeapMb: 3072 },
  })

  const a = adapter.settingsOf('/root-a')
  assert.deepEqual(a, {
    enabled: false,
    path: '/root-a/jdtls',
    maxHeapMb: 4096,
    downloadUrl: '',
    sha256: '',
  })
  const aServer = await adapter.settingsPort.artifact('java', '/root-a', 'server')
  assert.deepEqual(aServer.mode.value, 'manual')
  assert.deepEqual(aServer.path.value, '/root-a/jdtls')
  const aJdk = await adapter.settingsPort.artifact('java', '/root-a', 'jdk')
  assert.deepEqual(aJdk.mode.value, 'manual')
  assert.deepEqual(aJdk.path.value, '/root-a/jdk')

  // root-b：项目层把 path 显式清空 → 覆盖 global 的 manual 路径，回到 auto；
  // enabled/maxHeapMb 没有被 v2 显式设置 → 回退插件 Config 兜底（不是合并后的 schema 默认）。
  const b = adapter.settingsOf('/root-b')
  assert.equal(b.enabled, false)
  assert.equal(b.maxHeapMb, 3072)
  const bServer = await adapter.settingsPort.artifact('java', '/root-b', 'server')
  assert.equal(bServer.mode.value, 'auto')
  assert.equal(bServer.path.value, '')
  const bJdk = await adapter.settingsPort.artifact('java', '/root-b', 'jdk')
  assert.equal(bJdk.mode.value, 'auto')
  assert.equal(bJdk.path.value, '')

  assert.ok(calls.length >= 2)
  for (const [providerId, root] of calls) {
    assert.equal(providerId, PROVIDER_ID)
    assert.ok(root === '/root-a' || root === '/root-b')
  }
  assert.deepEqual(
    [...new Set(calls.map(([, root]) => root))].sort(),
    ['/root-a', '/root-b'],
    '两个 root 都确实传给了 platform.settingsOf',
  )

  // 只有 Config 兜底（v2 没有任何显式层）：回退插件 Config 的路径 / enabled / heap。
  const fallbackOnly = {
    settingsOf: () => ({
      value: { ...DEFAULT_SETTINGS, binary: { ...DEFAULT_SETTINGS.binary } },
      layers: {
        defaults: DEFAULT_SETTINGS,
        global: {},
        project: {},
      },
    }),
  }
  const fallbackAdapter = javaV2.createJavaV2SettingsAdapter({
    platform: fallbackOnly,
    fallback: { enabled: false, path: '/fallback/jdtls', maxHeapMb: 3072 },
  })
  const fallbackSettings = fallbackAdapter.settingsOf('/root-x')
  assert.equal(fallbackSettings.enabled, false)
  assert.equal(fallbackSettings.maxHeapMb, 3072)
  assert.equal(fallbackSettings.path, '/fallback/jdtls')
  const fallbackServer = await fallbackAdapter.settingsPort.artifact('java', '/root-x', 'server')
  assert.equal(fallbackServer.mode.value, 'manual')
  assert.equal(fallbackServer.path.value, '/fallback/jdtls')
  const fallbackJdk = await fallbackAdapter.settingsPort.artifact('java', '/root-x', 'jdk')
  assert.equal(fallbackJdk.mode.value, 'auto')
  assert.equal(fallbackJdk.path.value, '')

  // v2 显式 enabled=true 覆盖插件 Config 的 javaEnabled=false。
  const explicitEnabled = javaV2.createJavaV2SettingsAdapter({
    platform: {
      settingsOf: () => ({
        value: { ...DEFAULT_SETTINGS, enabled: true },
        layers: { defaults: DEFAULT_SETTINGS, global: { enabled: true }, project: {} },
      }),
    },
    fallback: { enabled: false },
  })
  assert.equal(explicitEnabled.settingsOf('/w').enabled, true)

  // 负数 / 非有限 maxHeapMb 运行时回退配置 / 默认值。
  const invalidHeap = (value) => ({
    settingsOf: () => ({
      value: {
        enabled: true,
        binary: { path: '', arguments: [], env: [] },
        jdkPath: '',
        maxHeapMb: value,
      },
      layers: layersOf({ project: { maxHeapMb: value } }),
    }),
  })
  for (const bad of [0, -8, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      javaV2.createJavaV2SettingsAdapter({
        platform: invalidHeap(bad),
        fallback: { maxHeapMb: 1536 },
      }).settingsOf('/w').maxHeapMb,
      1536,
      `非法 maxHeapMb=${String(bad)} 应回退配置值`,
    )
    assert.equal(
      javaV2.createJavaV2SettingsAdapter({ platform: invalidHeap(bad) }).settingsOf('/w').maxHeapMb,
      1024,
      `非法 maxHeapMb=${String(bad)} 无配置时回退默认值`,
    )
  }
})

test('registerJavaV2：平台默认值不会覆盖 context.settings 显式传入的 binary 设置', async () => {
  const { service, calls } = spyService()
  const platform = new LanguagePlatform()
  const dispose = javaV2.registerJavaV2(platform, {
    service,
    manifestRoot: PACKAGE_ROOT,
  })
  try {
    const provider = platform.provider(PROVIDER_ID).implementation
    const ctx = providerContext('/w', {
      settings: {
        enabled: true,
        binary: { arguments: ['--from-context'], env: ['CTX=1'] },
      },
    })
    const spec = await provider.resolveServer(ctx)
    assert.ok(spec !== undefined)
    assert.equal(calls.resolveServer, 1)
    assert.deepEqual(spec.args.slice(-1), ['--from-context'])
    assert.deepEqual(spec.env, { EXISTING: 'keep', CTX: '1' })
  } finally {
    dispose()
    platform.dispose()
  }
})

test('根感知：registerJavaV2 把 root 传给 platform.settingsOf，两个 root 的 args/env 各自生效', async () => {
  const providerImpls = new Map()
  const calls = []
  const rootValues = {
    '/root-a': {
      value: {
        enabled: true,
        binary: { path: '', arguments: ['--root-a'], env: ['ROOT=a'] },
        jdkPath: '',
        maxHeapMb: 1024,
      },
      layers: { defaults: DEFAULT_SETTINGS, global: {}, project: { binary: { arguments: ['--root-a'], env: ['ROOT=a'] } } },
    },
    '/root-b': {
      value: {
        enabled: true,
        binary: { path: '', arguments: ['--root-b'], env: ['ROOT=b'] },
        jdkPath: '',
        maxHeapMb: 1024,
      },
      layers: { defaults: DEFAULT_SETTINGS, global: {}, project: { binary: { arguments: ['--root-b'], env: ['ROOT=b'] } } },
    },
  }
  const stubPlatform = {
    registerManifest(_manifest, options) {
      assert.ok(options?.schemas instanceof Map)
      assert.ok(options.schemas.has(PROVIDER_ID), 'manifest schema 应由加载链路传入 registerManifest')
      return () => {}
    },
    registerLanguage() {
      return () => {}
    },
    registerProvider(registration) {
      providerImpls.set(registration.descriptor.id, registration.implementation)
      return () => {}
    },
    settingsOf(providerId, root) {
      calls.push([providerId, root])
      return rootValues[root]
    },
  }
  const { service } = spyService()
  const dispose = javaV2.registerJavaV2(stubPlatform, {
    service,
    manifestRoot: PACKAGE_ROOT,
  })
  try {
    const provider = providerImpls.get(PROVIDER_ID)
    assert.ok(provider !== undefined)
    const a = await provider.resolveServer(providerContext('/root-a'))
    assert.ok(a !== undefined)
    assert.deepEqual(a.args.slice(-1), ['--root-a'])
    assert.deepEqual(a.env, { EXISTING: 'keep', ROOT: 'a' })
    const b = await provider.resolveServer(providerContext('/root-b'))
    assert.ok(b !== undefined)
    assert.deepEqual(b.args.slice(-1), ['--root-b'])
    assert.deepEqual(b.env, { EXISTING: 'keep', ROOT: 'b' })
    assert.ok(calls.some(([providerId, root]) => providerId === PROVIDER_ID && root === '/root-a'))
    assert.ok(calls.some(([providerId, root]) => providerId === PROVIDER_ID && root === '/root-b'))
  } finally {
    dispose()
  }
})
