// ADR-0021 / 票 03：全局设置目录（值 + 已注册工具链的 settings 描述符）的纯函数回归。
//
// 失败方式：设置页只认识 JDK、插件声明的字段被丢掉、旧 devJavaPath 不提示。
// 这里用假规格钉住「JDK 先、字段来自规格、值/legacy 正确、空声明不产生空组」。
import assert from 'node:assert/strict'
import test from 'node:test'
import { globalSettingsCatalogOf, JDK_GLOBAL_SETTINGS, validateGlobalSettingsPatch } from '../lib/settings/catalog.js'

/**
 * 最小工具链规格。
 * @param {object} overrides - 覆盖字段。
 * @returns {object} 规格。
 */
function spec(overrides) {
  return {
    kind: 'maven',
    label: 'Maven',
    normalizePath: (raw) => raw,
    probeVersion: async () => undefined,
    resolve: async () => undefined,
    detect: async () => [],
    envOf: (_resolved, base) => ({ ...base }),
    ...overrides,
  }
}

/**
 * 视图。
 * @param {object} [overrides] - 覆盖字段。
 * @returns {object} 视图。
 */
function view(overrides = {}) {
  return {
    path: '/home/u/.dsh/dshIDE/settings.json',
    exists: true,
    values: {},
    legacy: {},
    diagnostics: [],
    ...overrides,
  }
}

/** Java 域声明（与 catalog 的 JDK 内置描述符逐字一致）。 */
const JAVA_DOMAIN = { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' }

test('全局设置目录：JDK 内置字段排第一，规格字段按注册顺序追加', () => {
  const catalog = globalSettingsCatalogOf(view(), [
    spec({ kind: 'maven', label: 'Maven', domain: JAVA_DOMAIN, settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }] }),
    spec({ kind: 'gradle', label: 'Gradle', settings: [{ key: 'command', label: 'toolchain.gradle.command', type: 'path' }] }),
    spec({ kind: 'empty', label: 'Empty', settings: [] }),
  ])
  assert.deepEqual(catalog.kinds.map((kind) => kind.kind), ['jdk', 'maven', 'gradle'])
  assert.deepEqual(catalog.kinds[0].fields.map((field) => field.key), ['path'])
  assert.equal(catalog.kinds[0].fields[0].label, JDK_GLOBAL_SETTINGS[0].label)
  assert.equal(catalog.kinds[1].fields[0].label, 'toolchain.maven.command')
})

test('全局设置目录：字段带当前全局值与 legacy 值（只对 JDK）', () => {
  const catalog = globalSettingsCatalogOf(
    view({
      values: { 'jdk.path': '/opt/jdk21', 'maven.command': '/opt/mvn' },
      legacy: { 'jdk.path': '/legacy/jdk' },
    }),
    [spec({ kind: 'maven', label: 'Maven', domain: JAVA_DOMAIN, settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }] })],
  )
  assert.equal(catalog.kinds[0].fields[0].value, '/opt/jdk21')
  assert.equal(catalog.kinds[0].fields[0].legacyValue, '/legacy/jdk')
  assert.equal(catalog.kinds[1].fields[0].value, '/opt/mvn')
  assert.equal(catalog.kinds[1].fields[0].legacyValue, undefined)
})

test('全局设置目录：enum/placeholder/secret 原样透传，未设置值为空串', () => {
  const catalog = globalSettingsCatalogOf(view(), [
    spec({
      kind: 'python',
      label: 'Python',
      settings: [
        {
          key: 'packageManager',
          label: 'toolchain.python.packageManager',
          type: 'enum',
          options: [
            { value: 'uv', label: 'uv' },
            { value: 'poetry', label: 'Poetry' },
          ],
          placeholder: 'toolchain.python.packageManager.placeholder',
          secret: true,
        },
      ],
    }),
  ])
  const field = catalog.kinds[0].fields[0]
  assert.equal(field.type, 'enum')
  assert.deepEqual(field.options, [
    { value: 'uv', label: 'uv' },
    { value: 'poetry', label: 'Poetry' },
  ])
  assert.equal(field.placeholder, 'toolchain.python.packageManager.placeholder')
  assert.equal(field.secret, true)
  assert.equal(field.value, '')
})

test('全局设置目录：同 kind 重复注册只保留第一组；没有字段的规格不产生空组', () => {
  const field = { key: 'command', label: 'toolchain.maven.command', type: 'path' }
  const catalog = globalSettingsCatalogOf(view(), [
    spec({ kind: 'maven', label: 'Maven', domain: JAVA_DOMAIN, settings: [field] }),
    spec({ kind: 'maven', label: 'Maven again', settings: [field, field] }),
    spec({ kind: 'node', label: 'Node' }),
  ])
  assert.deepEqual(catalog.kinds.map((kind) => kind.kind), ['jdk', 'maven'])
  assert.equal(catalog.kinds[1].fields.length, 1)
})

test('全局设置补丁校验：类型/枚举/secret/键形状；未知键保留', () => {
  const catalog = globalSettingsCatalogOf(view(), [
    spec({
      kind: 'python',
      label: 'Python',
      settings: [
        { key: 'path', label: 'toolchain.python.path', type: 'path' },
        {
          key: 'packageManager',
          label: 'toolchain.python.packageManager',
          type: 'enum',
          options: [
            { value: 'uv', label: 'uv' },
            { value: 'pip', label: 'pip' },
          ],
        },
        { key: 'token', label: 'toolchain.python.token', type: 'string', secret: true },
      ],
    }),
  ])
  assert.equal(validateGlobalSettingsPatch(catalog, { set: { 'python.path': '/usr/bin/python3' } }), undefined)
  assert.equal(validateGlobalSettingsPatch(catalog, { set: { 'python.packageManager': 'uv' } }), undefined)
  assert.equal(validateGlobalSettingsPatch(catalog, { set: { 'python.packageManager': 'poetry' } })?.includes('one of'), true)
  assert.equal(validateGlobalSettingsPatch(catalog, { set: { 'python.token': 'secret' } })?.includes('secret setting'), true)
  assert.equal(validateGlobalSettingsPatch(catalog, { set: { 'bad key': 'x' } })?.includes('invalid global settings key'), true)
  assert.equal(validateGlobalSettingsPatch(catalog, { set: { 'future.key': 'kept' } }), undefined)
  assert.equal(validateGlobalSettingsPatch(catalog, { remove: ['python.path'] }), undefined)
})

// ───────────────────────── IDE 域（IDE 配置票 03） ─────────────────────────
//
// 失败方式：设置页/workbench 拿不到「这个 kind 属于哪个域、在域内排第几」，
// 只能按旧的三页组织或猜包名；旧规格缺域字段时整份目录炸掉。

test('IDE 域：JDK 内置条目声明 Java 域与节内 order', () => {
  const catalog = globalSettingsCatalogOf(view(), [
    spec({
      kind: 'maven',
      label: 'Maven',
      settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }],
      domain: JAVA_DOMAIN,
      sectionOrder: 20,
    }),
  ])
  assert.deepEqual(catalog.kinds[0].domain, { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' })
  assert.equal(catalog.kinds[0].order, 10)
})

test('IDE 域：没有 Java 域贡献时不输出内置 JDK（裸装 / 只装别的语言都不出现 Java 页）', () => {
  assert.deepEqual(globalSettingsCatalogOf(view(), [], []).kinds, [], '一个语言/构建插件都没有时不该有 JDK 节')
  const nodeDomain = { id: 'typescript', order: 20, label: 'domain.typescript', description: 'domain.typescript.description' }
  const catalog = globalSettingsCatalogOf(view(), [
    spec({
      kind: 'node',
      label: 'Node.js',
      domain: nodeDomain,
      sectionOrder: 10,
      settings: [{ key: 'path', label: 'toolchain.node.path', type: 'path' }],
    }),
  ])
  assert.deepEqual(catalog.kinds.map((kind) => kind.kind), ['node'], '只装 Node 运行时不该带出 JDK')
})

test('W7：语言服务目录已移除；无构建/语言贡献时 JDK 也不出现', () => {
  const catalog = globalSettingsCatalogOf(view({ values: { 'jdk.path': '/jdks/21' } }), [])
  assert.deepEqual(catalog.kinds, [])
  assert.equal('languageServices' in catalog, false, 'v1 languageServices 目录字段应移除')
})

test('IDE 域：工具链规格的 domain / sectionOrder 原样透传到 kind 条目', () => {
  const domain = { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' }
  const catalog = globalSettingsCatalogOf(view(), [
    spec({
      kind: 'maven',
      label: 'Maven',
      settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }],
      domain,
      sectionOrder: 20,
    }),
  ])
  assert.deepEqual(catalog.kinds[1].domain, domain)
  assert.equal(catalog.kinds[1].order, 20)
})

test('IDE 域：旧规格没有 domain 时 kind 条目省略 domain/order，不抛', () => {
  const catalog = globalSettingsCatalogOf(view(), [
    spec({
      kind: 'maven',
      label: 'Maven',
      settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }],
    }),
  ])
  assert.equal(catalog.kinds.length, 1, '旧规格不属于任何域，也不触发 JDK 内置条目')
  assert.equal(catalog.kinds[0].domain, undefined)
  assert.equal(catalog.kinds[0].order, undefined)
})

test('IDE 来源 owner：JDK 内置描述符归 runs；工具链规格的 owner 原样透传；旧规格省略', () => {
  const catalog = globalSettingsCatalogOf(view(), [
    spec({
      kind: 'maven',
      label: 'Maven',
      owner: 'dsh-ide-build-maven',
      domain: JAVA_DOMAIN,
      settings: [{ key: 'command', label: 'toolchain.maven.command', type: 'path' }],
    }),
    spec({ kind: 'bare', label: 'Bare', settings: [{ key: 'path', label: 'xb', type: 'path' }] }),
  ])
  assert.equal(catalog.kinds[0].owner, 'dsh-ide-runs', 'JDK 描述符的贡献方是核心 / runs，不是生成节的 workbench')
  assert.equal(catalog.kinds[1].owner, 'dsh-ide-build-maven', '规格声明的 owner 要原样带到 catalog')
  assert.equal('owner' in catalog.kinds[2], false, '旧规格没有 owner 时省略（客户端回退生成者）')
})
