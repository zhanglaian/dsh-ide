/**
 * W4 manifest.settingsSchema 相对路径加载测试。
 *
 * 覆盖：
 * - 合法 schema → Map<canonical ProviderId, SettingsSchema>；同步 / 异步结果一致；
 * - 单个 provider 坏 JSON / 非法 schema / 缺文件只影响该 provider（issue 携带
 *   providerId / localId / path，不抛栈），其余 provider 正常；
 * - 路径安全：绝对路径、`..`、反斜杠、非绝对 pack 根、根不存在、符号链接文件 /
 *   目录逃逸；
 * - 大小上限：默认 256 KiB + options.maxBytes；
 * - 内核集成：`registerManifestFromDirectory` → manifest schema 生效（provider 未内联
 *   schema 时 `settingsSchemaOf` / `settingsOf` 回退）；优先级
 *   `registerSettingsSchema` > `registerProvider.settingsSchema` > manifest；
 *   `registerManifest(manifest, { schemas })` 的 key / schema 防御校验；注销 manifest
 *   清掉 schema；无 schema manifest 不受影响。
 *
 * 默认导入 lead 构建的 `../lib/`；本地临时编译可用
 * `DSH_IDE_LANGUAGES_LIB=file:///.../src/ node --test test/manifest-schemas.test.mjs`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { makeFeatureDescriptor, makeImplementation } from './host-helpers.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const { validateManifest } = await import('@zhangzhian/dsh-ide-shared/language-v2')
const {
  loadManifestSettingsSchemas,
  loadManifestSettingsSchemasSync,
  MAX_SETTINGS_SCHEMA_BYTES,
} = await import(`${libBase}host/manifest-schemas.js`)
const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)

// ─────────────────────────────── 夹具 ───────────────────────────────

const GOOD_SCHEMA = {
  type: 'object',
  properties: {
    level: { type: 'number', default: 3 },
    label: { type: 'string', default: 'manifest' },
  },
}

/** 一个 manifest：good / bad-schema / broken-json / missing / plain（无 schema）。 */
function manifestOf(overrides = {}) {
  return {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'demo',
    languages: [{ id: 'fake', name: 'Fake', extensions: ['.fake'] }],
    providers: [
      {
        id: 'good',
        role: 'formatter',
        scope: 'language',
        languages: ['fake'],
        features: [{ id: 'formatting', version: 1 }],
        settingsSchema: 'settings/good.schema.json',
      },
      {
        id: 'bad-schema',
        role: 'linter',
        scope: 'language',
        languages: ['fake'],
        features: [{ id: 'diagnostics', version: 1 }],
        settingsSchema: 'settings/invalid.schema.json',
      },
      {
        id: 'broken-json',
        role: 'test',
        scope: 'language',
        languages: ['fake'],
        capabilities: ['discover', 'run', 'rerunFailed'],
        settingsSchema: 'settings/broken.json',
      },
      {
        id: 'missing',
        role: 'toolchain',
        scope: 'workspace',
        capabilities: ['resolve', 'inspect'],
        settingsSchema: 'settings/missing.json',
      },
      { id: 'plain', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'] },
    ],
    ...overrides,
  }
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-manifest-schemas-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** 写 manifest 夹具里用到的文件（不含 missing.json）。 */
async function writeFixture(dir) {
  await mkdir(join(dir, 'settings'), { recursive: true })
  await writeFile(join(dir, 'settings', 'good.schema.json'), JSON.stringify(GOOD_SCHEMA))
  await writeFile(
    join(dir, 'settings', 'invalid.schema.json'),
    JSON.stringify({ type: 'object', patternProperties: { '^x': { type: 'string' } } }),
  )
  await writeFile(join(dir, 'settings', 'broken.json'), '{ "type": "object", ')
}

function assertIssueShape(issue, code, providerId, path) {
  assert.equal(issue.code, code)
  assert.equal(issue.providerId, providerId)
  assert.equal(issue.path, path)
  assert.equal(typeof issue.localId, 'string')
  assert.equal(typeof issue.message, 'string')
  assert.ok(issue.message.includes(providerId), `message 应包含 providerId: ${issue.message}`)
  assert.ok(issue.message.includes(path), `message 应包含 path: ${issue.message}`)
  assert.equal(Object.hasOwn(issue, 'stack'), false)
}

// ───────────────────────────── 加载 ─────────────────────────────

test('加载：合法 schema 进 Map（canonical ProviderId）；坏 JSON / 非法 schema / 缺文件各自 issue 且不互相影响；同步 = 异步', async (t) => {
  assert.equal(MAX_SETTINGS_SCHEMA_BYTES, 256 * 1024)
  const dir = await tempDir(t)
  await writeFixture(dir)
  const manifest = manifestOf()
  assert.equal(validateManifest(manifest).ok, true)

  const loaded = await loadManifestSettingsSchemas(manifest, dir)
  assert.deepEqual([...loaded.schemas.keys()], ['demo#good'])
  assert.deepEqual(loaded.schemas.get('demo#good'), GOOD_SCHEMA)

  // 顺序 = manifest.providers 顺序（bad-schema / broken-json / missing）
  assert.deepEqual(
    loaded.issues.map((issue) => [issue.providerId, issue.code, issue.path]),
    [
      ['demo#bad-schema', 'schema-invalid', 'settings/invalid.schema.json'],
      ['demo#broken-json', 'schema-invalid-json', 'settings/broken.json'],
      ['demo#missing', 'schema-not-found', 'settings/missing.json'],
    ],
  )
  for (const issue of loaded.issues) {
    assert.equal(typeof issue.localId, 'string')
    assert.equal(typeof issue.message, 'string')
    assert.ok(issue.message.includes(issue.providerId))
    assert.ok(issue.message.includes(issue.path))
    assert.equal(Object.hasOwn(issue, 'stack'), false)
  }
  const invalid = loaded.issues.find((issue) => issue.code === 'schema-invalid')
  assert.ok(invalid.validationIssues.some((issuePath) => issuePath.path.includes('patternProperties')))

  const sync = loadManifestSettingsSchemasSync(manifest, dir)
  assert.deepEqual([...sync.schemas.entries()], [...loaded.schemas.entries()])
  assert.deepEqual(sync.issues, loaded.issues)

  // 无 settingsSchema 的 provider 不在 Map 中；未声明的 provider 不会被加载。
  assert.equal(loaded.schemas.has('demo#plain'), false)
  assert.equal(loaded.schemas.has('demo#missing'), false)
})

test('加载：manifest 无 schema（或 providers 为空）不读盘、不报 issue；非法 manifest id 由内核校验', async (t) => {
  const dir = await tempDir(t)
  const manifest = {
    schemaVersion: 1,
    minPlatformVersion: '2.0.0',
    id: 'plainpack',
    providers: [{ id: 'plain', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'] }],
  }
  const missingRoot = join(dir, 'does-not-exist')
  const loaded = await loadManifestSettingsSchemas(manifest, missingRoot)
  assert.deepEqual([...loaded.schemas.keys()], [])
  assert.deepEqual(loaded.issues, [])
  const sync = loadManifestSettingsSchemasSync(manifest, missingRoot)
  assert.deepEqual([...sync.schemas.keys()], [])
  assert.deepEqual(sync.issues, [])
})

// ───────────────────────────── 路径安全 ─────────────────────────────

test('路径安全：非法路径 / 非绝对或不存在根 / 符号链接文件与目录逃逸都给出 issue 且不加载', async (t) => {
  const parent = await tempDir(t)
  const root = join(parent, 'pack')
  const outside = join(parent, 'outside')
  await mkdir(join(root, 'settings'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'secret.schema.json'), JSON.stringify(GOOD_SCHEMA))
  await writeFile(join(outside, 'dir.schema.json'), JSON.stringify(GOOD_SCHEMA))
  await writeFile(join(parent, 'escape.json'), JSON.stringify(GOOD_SCHEMA))
  await symlink(join(outside, 'secret.schema.json'), join(root, 'settings', 'link-file.json'))
  await symlink(outside, join(root, 'settings', 'link-dir'))

  const bad = manifestOf({
    providers: [
      { id: 'dotdot', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'], settingsSchema: '../escape.json' },
      { id: 'absolute', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'], settingsSchema: '/etc/passwd' },
      { id: 'backslash', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'], settingsSchema: 'settings\\good.json' },
      { id: 'inner-dotdot', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'], settingsSchema: 'settings/../../escape.json' },
      { id: 'symlink-file', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'], settingsSchema: 'settings/link-file.json' },
      { id: 'symlink-dir', role: 'toolchain', scope: 'workspace', capabilities: ['resolve'], settingsSchema: 'settings/link-dir/dir.schema.json' },
    ],
  })
  const loaded = await loadManifestSettingsSchemas(bad, root)
  assert.deepEqual([...loaded.schemas.keys()], [])
  const byId = new Map(loaded.issues.map((issue) => [issue.localId, issue]))
  for (const id of ['dotdot', 'absolute', 'backslash', 'inner-dotdot']) {
    assert.equal(byId.get(id)?.code, 'invalid-path', `${id} 应为 invalid-path`)
  }
  for (const id of ['symlink-file', 'symlink-dir']) {
    assert.equal(byId.get(id)?.code, 'path-escape', `${id} 应为 path-escape（符号链接逃逸）`)
  }
  for (const issue of loaded.issues) {
    assert.ok(issue.message.includes(issue.providerId))
    assert.ok(issue.message.length > 0)
  }
  // 同步版本同样拒绝（realpathSync 检查）。
  const sync = loadManifestSettingsSchemasSync(bad, root)
  assert.deepEqual([...sync.schemas.keys()], [])
  assert.deepEqual(sync.issues.map((issue) => [issue.localId, issue.code]), loaded.issues.map((issue) => [issue.localId, issue.code]))

  // 非绝对 pack 根 / 不存在的根 → invalid-root（每个声明 schema 的 provider 一条）。
  const onlyGood = manifestOf({
    providers: [
      {
        id: 'good',
        role: 'formatter',
        scope: 'language',
        languages: ['fake'],
        features: [{ id: 'formatting', version: 1 }],
        settingsSchema: 'settings/good.schema.json',
      },
    ],
  })
  for (const badRoot of ['relative/root', join(parent, 'no-such-root')]) {
    const result = await loadManifestSettingsSchemas(onlyGood, badRoot)
    assert.deepEqual([...result.schemas.keys()], [])
    assert.equal(result.issues.length, 1)
    assert.equal(result.issues[0].code, 'invalid-root')
    assert.equal(result.issues[0].providerId, 'demo#good')
  }
})

test('大小限制：默认 256 KiB / options.maxBytes 超限 → schema-too-large，不读成 schema', async (t) => {
  const dir = await tempDir(t)
  await mkdir(join(dir, 'settings'), { recursive: true })
  const big = JSON.stringify({ type: 'object', description: 'x'.repeat(MAX_SETTINGS_SCHEMA_BYTES + 64) })
  await writeFile(join(dir, 'settings', 'good.schema.json'), big)
  const manifest = manifestOf({
    providers: [
      {
        id: 'good',
        role: 'formatter',
        scope: 'language',
        languages: ['fake'],
        features: [{ id: 'formatting', version: 1 }],
        settingsSchema: 'settings/good.schema.json',
      },
    ],
  })
  const loaded = await loadManifestSettingsSchemas(manifest, dir)
  assert.deepEqual([...loaded.schemas.keys()], [])
  assert.equal(loaded.issues.length, 1)
  assert.equal(loaded.issues[0].code, 'schema-too-large')
  assert.ok(loaded.issues[0].message.includes(String(MAX_SETTINGS_SCHEMA_BYTES)))

  // 合法的小 schema，但自定义上限更小 → 同样拒绝；提高上限则通过。
  await writeFile(join(dir, 'settings', 'good.schema.json'), JSON.stringify(GOOD_SCHEMA))
  const tiny = await loadManifestSettingsSchemas(manifest, dir, { maxBytes: 16 })
  assert.deepEqual([...tiny.schemas.keys()], [])
  assert.equal(tiny.issues[0].code, 'schema-too-large')
  const syncTiny = loadManifestSettingsSchemasSync(manifest, dir, { maxBytes: 16 })
  assert.equal(syncTiny.issues[0].code, 'schema-too-large')
  const ok = await loadManifestSettingsSchemas(manifest, dir, { maxBytes: 4096 })
  assert.deepEqual([...ok.schemas.keys()], ['demo#good'])
  assert.deepEqual(ok.issues, [])
})

// ───────────────────────────── 内核集成 ─────────────────────────────

function registerGood(platform, extra = {}) {
  const descriptor = makeFeatureDescriptor({ id: 'demo#good', role: 'formatter', features: ['formatting'] })
  return platform.registerProvider({
    descriptor,
    packId: 'demo',
    implementation: makeImplementation(descriptor, {
      async format() {
        return []
      },
    }),
    ...extra,
  })
}

test('内核：registerManifestFromDirectory 加载 schema → 未内联 schema 的 provider 生效；坏 schema 只影响自己', async (t) => {
  const dir = await tempDir(t)
  await writeFixture(dir)
  const platform = new LanguagePlatform()
  const registration = await platform.registerManifestFromDirectory(manifestOf(), dir)
  try {
    assert.equal(platform.manifestOf('demo')?.id, 'demo')
    assert.deepEqual([...registration.schemas.keys()], ['demo#good'])
    assert.equal(registration.issues.length, 3)
    assert.deepEqual(
      platform.manifestSchemaIssuesOf('demo').map((issue) => [issue.providerId, issue.code]),
      [
        ['demo#bad-schema', 'schema-invalid'],
        ['demo#broken-json', 'schema-invalid-json'],
        ['demo#missing', 'schema-not-found'],
      ],
    )
    assert.deepEqual(platform.manifestSchemaIssuesOf('absent'), [])

    // provider 注册时没有传 settingsSchema → 自动采用 manifest 加载的 schema。
    registerGood(platform)
    assert.deepEqual(platform.settingsSchemaOf('demo#good'), GOOD_SCHEMA)
    assert.deepEqual(platform.settingsOf('demo#good').value, { level: 3, label: 'manifest' })
    assert.deepEqual(platform.settingsOf('demo#good').issues, [])
    platform.setSettings('demo#good', 'global', { level: 7 })
    assert.equal(platform.settingsOf('demo#good').value.level, 7)

    // 坏 schema 的 provider 没有注册 schema：settingsOf 只合并层、不产生校验 issue。
    const broken = makeFeatureDescriptor({ id: 'demo#bad-schema', role: 'linter', features: ['diagnostics'] })
    platform.registerProvider({
      descriptor: broken,
      packId: 'demo',
      implementation: makeImplementation(broken, { async lint() { return [] } }),
    })
    assert.equal(platform.settingsSchemaOf('demo#bad-schema'), undefined)
    assert.deepEqual(platform.settingsOf('demo#bad-schema').issues, [])

    registration.dispose()
    assert.equal(platform.manifestOf('demo'), undefined)
    assert.equal(platform.settingsSchemaOf('demo#good'), undefined)
    assert.equal(platform.settingsOf('demo#good').value.level, 7, '已写入的层值仍在（manifest 只影响 schema）')
    assert.deepEqual(platform.manifestSchemaIssuesOf('demo'), [])
  } finally {
    platform.dispose()
  }
})

test('内核优先级：registerSettingsSchema > registerProvider.settingsSchema > manifest；schemas key/schema 防御校验；注销后回退', async (t) => {
  const dir = await tempDir(t)
  await writeFixture(dir)
  const platform = new LanguagePlatform()
  const loaded = await loadManifestSettingsSchemas(manifestOf(), dir)
  const manifestDispose = platform.registerManifest(manifestOf(), { schemas: loaded.schemas })
  try {
    // 1) 仅 manifest：默认值来自 manifest schema。
    registerGood(platform)
    assert.deepEqual(platform.settingsSchemaOf('demo#good'), GOOD_SCHEMA)
    assert.equal(platform.settingsOf('demo#good').value.level, 3)

    // 2) 显式 registerSettingsSchema 覆盖 manifest。
    const explicit = { type: 'object', properties: { flag: { type: 'boolean', default: true } } }
    platform.registerSettingsSchema('demo#good', explicit)
    assert.deepEqual(platform.settingsSchemaOf('demo#good'), explicit)
    assert.deepEqual(platform.settingsOf('demo#good').value, { flag: true })

    // 3) 另一个 pack 的 provider：inline settingsSchema 优先于 manifest。
    const inline = { type: 'object', properties: { inline: { type: 'string', default: 'yes' } } }
    const platform2 = new LanguagePlatform()
    const dispose2 = platform2.registerManifest(manifestOf(), { schemas: loaded.schemas })
    try {
      registerGood(platform2, { settingsSchema: inline })
      assert.deepEqual(platform2.settingsSchemaOf('demo#good'), inline)
      assert.deepEqual(platform2.settingsOf('demo#good').value, { inline: 'yes' })
      // 没有 inline 的普通 provider 不继承别家的 schema。
      assert.equal(platform2.settingsSchemaOf('demo#plain'), undefined)
    } finally {
      dispose2()
      platform2.dispose()
    }

    manifestDispose()
    assert.equal(platform.settingsSchemaOf('demo#good'), explicit, 'manifest 注销后显式 schema 仍在')
  } finally {
    platform.dispose()
  }

  // registerManifest 的防御：未声明的 provider key / 非法 schema 抛可读错误且不注册 manifest。
  const guarded = new LanguagePlatform()
  try {
    const manifest = manifestOf()
    assert.throws(
      () => guarded.registerManifest(manifest, { schemas: new Map([['demo#nope', GOOD_SCHEMA]]) }),
      /undeclared provider "demo#nope"/,
    )
    assert.equal(guarded.manifestOf('demo'), undefined)
    assert.throws(
      () => guarded.registerManifest(manifest, { schemas: new Map([['demo#good', { type: 'object', bogus: 1 }]]) }),
      /is invalid/,
    )
    assert.equal(guarded.manifestOf('demo'), undefined)
    // manifest 注册本身不传 schemas：与旧行为一致（无 schema 回退）。
    const dispose = guarded.registerManifest(manifest)
    registerGood(guarded)
    assert.equal(guarded.settingsSchemaOf('demo#good'), undefined)
    assert.deepEqual(guarded.settingsOf('demo#good').value, {})
    dispose()
  } finally {
    guarded.dispose()
  }
})
