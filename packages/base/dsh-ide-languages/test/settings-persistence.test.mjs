/**
 * W4 Provider 设置持久化测试。
 *
 * 覆盖：
 * - 文件后备 store：缺文件为空、保存才创建文件、原子写（无 .tmp 残留 / 0600）、
 *   空对象清除层、坏 JSON / 不支持版本 / 部分坏条目优雅降级 + issue、超大拒绝、
 *   并发写串行化（最终包含全部写且按调用顺序）、写失败向上抛不吞；
 * - 端点：`saveSettings` 等待写盘、写失败回滚内存层并返回可读错误；同步 `setSettings`
 *   写盘异步排队、失败只记 issue；`restore()` 单飞幂等、provider 未注册也能先 seed；
 *   project 层只装当前活动根（请求 root 必须一致，文件按根分组）；重启（新 platform +
 *   新 endpoint + 同一文件）恢复；`persistenceIssues` / `disposeAndFlush`；
 * - 路径解析：`defaultSettingsFilePath`（HOME / 覆盖 / 缺省 undefined）；
 * - 入口接线：env 覆盖 store 文件 + project root，apply 后异步恢复对后来注册的 provider
 *   生效；最小 mock ctx（无 get）不创建 store、不写盘。
 *
 * 默认导入 lead 构建的 `../lib/`；本地临时编译可用
 * `DSH_IDE_LANGUAGES_LIB=file:///.../src/ node --test test/settings-persistence.test.mjs`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { makeFeatureDescriptor, makeImplementation, makeRoleDescriptor } from './host-helpers.mjs'

const libBase = (() => {
  const raw = process.env.DSH_IDE_LANGUAGES_LIB
  if (raw === undefined || raw === '') return new URL('../lib/', import.meta.url).href
  if (raw.startsWith('file:')) return raw.endsWith('/') ? raw : `${raw}/`
  return `${pathToFileURL(raw.endsWith('/') ? raw : `${raw}/`).href}`
})()

const { LanguagePlatform } = await import(`${libBase}host/kernel.js`)
const { SettingsEndpoint } = await import(`${libBase}host/settings-endpoint.js`)
const {
  createFileSettingsStore,
  defaultSettingsFilePath,
  PROJECT_ROOT_ENV,
  SETTINGS_FILE_ENV,
} = await import(`${libBase}host/settings-store.js`)
const pluginEntry = await import(`${libBase}index.js`)

// ─────────────────────────────── 夹具 ───────────────────────────────

function richSchema() {
  return {
    type: 'object',
    required: ['target'],
    additionalProperties: false,
    properties: {
      target: { type: 'string' },
      retries: { type: 'number', default: 3 },
      enabled: { type: 'boolean', default: true },
      nested: {
        type: 'object',
        properties: { depth: { type: 'number', default: 2 }, label: { type: 'string' } },
      },
    },
  }
}

/** 含 schema 的 formatter + 无 schema 的 toolchain。 */
function makePlatform() {
  const platform = new LanguagePlatform()
  const kit = makeFeatureDescriptor({
    id: 'pack#kit',
    role: 'formatter',
    features: ['formatting'],
    name: 'Kit Formatter',
  })
  platform.registerProvider({
    descriptor: kit,
    packId: 'pack',
    implementation: makeImplementation(kit, {
      async format() {
        return []
      },
    }),
    settingsSchema: richSchema(),
  })
  const plain = makeRoleDescriptor({
    id: 'pack#tool',
    role: 'toolchain',
    capabilities: ['resolve'],
    name: 'Plain Toolchain',
    scope: 'workspace',
  })
  platform.registerProvider({
    descriptor: plain,
    implementation: makeImplementation(plain, { async resolve() { return {} } }),
    packId: 'pack',
  })
  return { platform, kit, plain }
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-settings-persistence-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function listFiles(dir) {
  return (await readdir(dir, { recursive: true })).map(String)
}

/** 内存 SettingsStore 替身（可注入 load / save 行为）。 */
function memoryStore(initial = {}) {
  const state = {
    global: { ...(initial.global ?? {}) },
    project: { ...(initial.project ?? {}) },
    saves: [],
    loads: 0,
    failSave: false,
  }
  return {
    state,
    async load() {
      state.loads += 1
      return { global: { ...state.global }, project: { ...state.project }, issues: [] }
    },
    async save(providerId, layer, values, root) {
      state.saves.push({ providerId, layer, values, root })
      if (state.failSave) throw new Error('disk full')
      if (layer === 'global') {
        if (Object.keys(values).length === 0) delete state.global[providerId]
        else state.global[providerId] = { ...values }
      } else {
        if (root === undefined) throw new Error('missing root')
        const providers = { ...(state.project[root] ?? {}) }
        if (Object.keys(values).length === 0) delete providers[providerId]
        else providers[providerId] = { ...values }
        if (Object.keys(providers).length === 0) delete state.project[root]
        else state.project[root] = providers
      }
    },
  }
}

// ───────────────────────────── 文件 store ─────────────────────────────

test('store：缺文件为空且不创建文件；save 原子写（0600 / 无 .tmp）；空对象清除层；load 读回', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'nested', 'devtools', 'language-platform-settings.json')
  const store = createFileSettingsStore(file)
  assert.equal(store.filePath, file)

  const empty = await store.load()
  assert.deepEqual(empty, { global: {}, project: {}, issues: [] })
  await assert.rejects(readFile(file), /ENOENT/)

  await store.save('pack#kit', 'global', { target: 'workspace', retries: 5 })
  const info = await stat(file)
  assert.equal(info.mode & 0o777, 0o600, '设置文件应为 0600')
  const onDisk = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(onDisk, { version: 1, global: { 'pack#kit': { target: 'workspace', retries: 5 } }, project: {} })
  assert.deepEqual((await listFiles(join(dir, 'nested', 'devtools'))).filter((name) => name.endsWith('.tmp')), [])

  await store.save('pack#kit', 'project', { retries: 7 }, '/ws/a')
  await store.save('pack#kit', 'project', { retries: 8 }, '/ws/b')
  await store.save('pack#tool', 'global', { cache: true })
  let loaded = await store.load()
  assert.deepEqual(loaded.issues, [])
  assert.deepEqual(loaded.global, {
    'pack#kit': { target: 'workspace', retries: 5 },
    'pack#tool': { cache: true },
  })
  assert.deepEqual(loaded.project, {
    '/ws/a': { 'pack#kit': { retries: 7 } },
    '/ws/b': { 'pack#kit': { retries: 8 } },
  })

  // 空对象 = 清除覆盖；清掉根的最后一个 provider 后根键也删除。
  await store.save('pack#kit', 'global', {})
  await store.save('pack#kit', 'project', {}, '/ws/a')
  await store.save('pack#kit', 'project', {}, '/ws/b')
  loaded = await store.load()
  assert.deepEqual(loaded.global, { 'pack#tool': { cache: true } })
  assert.deepEqual(loaded.project, {})

  // 入参在排队后被外部修改不影响落盘（调用时浅拷贝）。
  const values = { target: 'copied', retries: 1 }
  const pending = store.save('pack#kit', 'global', values)
  values.target = 'mutated'
  values.added = true
  await pending
  loaded = await store.load()
  assert.deepEqual(loaded.global['pack#kit'], { target: 'copied', retries: 1 })

  // project 层缺 root / 非法 layer / 非法 providerId / 非对象 values 拒绝。
  await assert.rejects(store.save('pack#kit', 'project', { retries: 1 }), /non-empty workspace root/)
  await assert.rejects(store.save('', 'global', {}), /non-empty provider id/)
  await assert.rejects(store.save('pack#kit', 'workspace', {}), /unknown settings layer/)
  await assert.rejects(store.save('pack#kit', 'global', []), /plain object/)
})

test('端点/文件 store：项目层显式空串路径落盘并保留，重启恢复后仍覆盖全局手动值', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'settings.json')
  const store = createFileSettingsStore(file)
  const providerId = 'pack#pathkit'
  const registerPathKit = (platform) => {
    const descriptor = makeFeatureDescriptor({
      id: providerId,
      role: 'formatter',
      features: ['formatting'],
      name: 'Path Kit',
      availability: 'auto',
      priority: 10,
    })
    platform.registerProvider({
      descriptor,
      packId: 'pack',
      implementation: makeImplementation(descriptor, {
        async format() {
          return []
        },
      }),
      settingsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          binary: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', default: '' },
              arguments: { type: 'array', items: { type: 'string' }, default: [] },
            },
          },
          jdkPath: { type: 'string', default: '' },
          typescriptPath: { type: 'string', default: '' },
        },
      },
    })
  }

  const platform = new LanguagePlatform()
  registerPathKit(platform)
  const endpoint = new SettingsEndpoint({ platform, store, projectRoot: '/ws/a' })
  try {
    assert.equal((await endpoint.restore()).ok, true)
    let saved = await endpoint.saveSettings({
      providerId,
      layer: 'global',
      values: {
        binary: { path: '/global/server', arguments: ['--global'] },
        jdkPath: '/global/jdk',
        typescriptPath: '/global/sdk',
      },
    })
    assert.equal(saved.ok, true, saved.message)
    saved = await endpoint.saveSettings({
      providerId,
      layer: 'project',
      values: { binary: { path: '' }, jdkPath: '', typescriptPath: '' },
    })
    assert.equal(saved.ok, true, saved.message)
    assert.equal(saved.settings.value.binary.path, '')
    assert.equal(saved.settings.value.jdkPath, '')
    assert.equal(saved.settings.value.typescriptPath, '')

    // 文件里项目层显式空串原样保留（不是被过滤成空对象 / 继承全局）。
    const raw = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(raw.global[providerId].binary.path, '/global/server')
    assert.deepEqual(raw.project['/ws/a'][providerId], {
      binary: { path: '' },
      jdkPath: '',
      typescriptPath: '',
    })
  } finally {
    endpoint.dispose()
  }

  // 重启：新 platform + 新 endpoint + 同一文件恢复，生效路径仍为显式空串（自动）。
  const restartedPlatform = new LanguagePlatform()
  registerPathKit(restartedPlatform)
  const restarted = new SettingsEndpoint({
    platform: restartedPlatform,
    store: createFileSettingsStore(file),
    projectRoot: '/ws/a',
  })
  try {
    const restored = await restarted.restore()
    assert.equal(restored.ok, true)
    assert.deepEqual(restored.restored.project, [providerId])
    const resolved = restartedPlatform.settingsOf(providerId, '/ws/a')
    assert.deepEqual(resolved.issues, [])
    assert.equal(resolved.value.binary.path, '')
    assert.deepEqual(resolved.value.binary.arguments, ['--global'])
    assert.equal(resolved.value.jdkPath, '')
    assert.equal(resolved.value.typescriptPath, '')
    assert.deepEqual(resolved.layers.project, {
      binary: { path: '' },
      jdkPath: '',
      typescriptPath: '',
    })
  } finally {
    restarted.dispose()
    restartedPlatform.dispose()
  }
})

test('store：坏 JSON / 不支持版本 / 部分坏条目优雅降级并报告 issue；下一次保存覆盖坏文件', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'settings.json')
  const store = createFileSettingsStore(file)

  await writeFile(file, '{ "version": 1, "global": {')
  let loaded = await store.load()
  assert.deepEqual([...Object.keys(loaded.global), ...Object.keys(loaded.project)], [])
  assert.equal(loaded.issues.length, 1)
  assert.equal(loaded.issues[0].code, 'invalid-json')
  assert.match(loaded.issues[0].message, /not valid JSON/)
  assert.equal(Object.hasOwn(loaded.issues[0], 'stack'), false)

  // 坏文件之后仍可保存：新快照覆盖坏文件，后续读取正常。
  await store.save('pack#kit', 'global', { target: 'recovered' })
  loaded = await store.load()
  assert.deepEqual(loaded.issues, [])
  assert.deepEqual(loaded.global, { 'pack#kit': { target: 'recovered' } })

  // 不支持的版本 → 空 + issue。
  await writeFile(file, JSON.stringify({ version: 99, global: { 'pack#kit': { target: 'x' } } }))
  loaded = await store.load()
  assert.deepEqual(loaded.global, {})
  assert.equal(loaded.issues[0].code, 'unsupported-version')

  // 部分坏条目：好条目保留，坏条目丢弃并报告。
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      global: {
        'pack#good': { target: 'ok' },
        'pack#bad': 'not-an-object',
        '': { x: 1 },
      },
      project: {
        '/ws/good': { 'pack#good': { retries: 2 } },
        '/ws/bad': [],
        '/ws/empty': {},
      },
    }),
  )
  loaded = await store.load()
  assert.deepEqual(loaded.global, { 'pack#good': { target: 'ok' } })
  assert.deepEqual(loaded.project, { '/ws/good': { 'pack#good': { retries: 2 } } })
  const codes = loaded.issues.map((issue) => issue.code).sort()
  assert.deepEqual(codes, ['invalid-entry', 'invalid-entry', 'invalid-structure'])
  assert.ok(loaded.issues.some((issue) => issue.providerId === 'pack#bad'))

  // 非对象 JSON → invalid-structure。
  await writeFile(file, '[]')
  loaded = await store.load()
  assert.equal(loaded.issues[0].code, 'invalid-structure')

  // 大小上限（自定义 maxBytes）→ too-large，不解析。
  const small = createFileSettingsStore(file, { maxBytes: 32 })
  await writeFile(file, JSON.stringify({ version: 1, global: { 'pack#a': { x: 'y'.repeat(100) } }, project: {} }))
  loaded = await small.load()
  assert.deepEqual(loaded.global, {})
  assert.equal(loaded.issues[0].code, 'too-large')
})

test('store：并发写串行化（不丢写、按调用顺序、最终值正确、无临时文件残留）', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'settings.json')
  const store = createFileSettingsStore(file)
  const writes = []
  for (let i = 0; i < 24; i += 1) {
    writes.push(store.save(`pack#p${String(i)}`, 'global', { index: i }))
  }
  // 同一 provider 的并发覆盖：最终应为最后一次调用的值。
  for (let i = 0; i < 16; i += 1) {
    writes.push(store.save('pack#same', 'global', { index: i }))
  }
  await Promise.all(writes)
  await store.flush()

  const loaded = await store.load()
  assert.deepEqual(loaded.issues, [])
  for (let i = 0; i < 24; i += 1) {
    assert.deepEqual(loaded.global[`pack#p${String(i)}`], { index: i })
  }
  assert.deepEqual(loaded.global['pack#same'], { index: 15 })
  assert.deepEqual((await listFiles(dir)).filter((name) => name.endsWith('.tmp')), [])

  // 并发保存读回的文件始终是合法 JSON（原子 rename，不会看到半截文件）。
  const reader = createFileSettingsStore(file)
  const reads = await Promise.all(
    Array.from({ length: 8 }, async () => JSON.parse(await readFile(file, 'utf8'))),
  )
  for (const value of reads) assert.equal(value.version, 1)
  assert.deepEqual((await reader.load()).global['pack#same'], { index: 15 })
})

test('store：写失败向上抛（不吞），错误带文件路径；不会留下临时文件', async (t) => {
  const dir = await tempDir(t)
  const blocker = join(dir, 'blocker')
  await writeFile(blocker, 'i am a file')
  const store = createFileSettingsStore(join(blocker, 'settings.json'))
  await assert.rejects(
    store.save('pack#kit', 'global', { target: 'x' }),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /cannot persist language platform settings/)
      assert.ok(error.message.includes(join(blocker, 'settings.json')))
      return true
    },
  )
  // blocker 仍是文件；父目录里没有留下 .tmp。
  assert.equal((await stat(blocker)).isFile(), true)
  assert.deepEqual((await listFiles(dir)).filter((name) => name.endsWith('.tmp')), [])

  // 只读目录 → 写失败（非 root 环境；root 运行时跳过该断言）。
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const locked = join(dir, 'locked')
    await mkdir(locked, { recursive: true })
    const lockedStore = createFileSettingsStore(join(locked, 'settings.json'))
    const first = lockedStore.save('pack#kit', 'global', { target: 'ok' })
    await first
    const { chmod } = await import('node:fs/promises')
    await chmod(locked, 0o500)
    try {
      await assert.rejects(lockedStore.save('pack#kit', 'global', { target: 'denied' }), /cannot persist/)
    } finally {
      await chmod(locked, 0o700)
    }
    // 失败后队列不卡死：恢复可写后继续保存成功（之前失败的值不落盘）。
    await lockedStore.save('pack#kit', 'global', { target: 'after-failure' })
    assert.deepEqual((await lockedStore.load()).global['pack#kit'], { target: 'after-failure' })
  }
})

// ───────────────────────────── 端点 + store ─────────────────────────────

test('路径解析：DSH_LANGUAGE_PLATFORM_SETTINGS 覆盖 > HOME/.dsh/dshIDE；HOME 缺失返回 undefined', () => {
  assert.equal(
    defaultSettingsFilePath({ HOME: '/home/u' }),
    join('/home/u', '.dsh', 'dshIDE', 'language-platform-settings.json'),
  )
  assert.equal(
    defaultSettingsFilePath({ HOME: '/home/u', [SETTINGS_FILE_ENV]: '/tmp/custom.json' }),
    '/tmp/custom.json',
  )
  assert.equal(defaultSettingsFilePath({ HOME: '/home/u', [SETTINGS_FILE_ENV]: '  ' }), join('/home/u', '.dsh', 'dshIDE', 'language-platform-settings.json'))
  assert.equal(
    defaultSettingsFilePath({ HOME: '/home/u', DSH_IDE_HOME: ' /data/ide ' }),
    join('/data/ide', 'language-platform-settings.json'),
    'DSH_IDE_HOME 覆盖 IDE 数据根（trim 后按给定值使用）',
  )
  assert.equal(
    defaultSettingsFilePath({ HOME: '/home/u', DSH_IDE_HOME: '   ' }),
    join('/home/u', '.dsh', 'dshIDE', 'language-platform-settings.json'),
    'DSH_IDE_HOME 空白 = 默认',
  )
  assert.equal(defaultSettingsFilePath({}), undefined)
  assert.equal(defaultSettingsFilePath({ [SETTINGS_FILE_ENV]: '/tmp/only-override.json' }), '/tmp/only-override.json')
  assert.equal(defaultSettingsFilePath({ USERPROFILE: 'C:\\Users\\u' }).endsWith('language-platform-settings.json'), true)
})

test('端点：saveSettings 持久化（global + project root），重启后新 platform + 新 endpoint 从同一文件恢复', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'settings.json')
  const store = createFileSettingsStore(file)
  const { platform, kit } = makePlatform()
  const endpoint = new SettingsEndpoint({ platform, store, projectRoot: '/ws/one' })
  try {
    assert.equal((await endpoint.restore()).ok, true)
    assert.equal(endpoint.listProviders().ok, true)

    let saved = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'workspace', retries: 5 },
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.value.retries, 5)

    saved = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { retries: 9, nested: { label: 'project' } },
      root: '/ws/one',
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.value.retries, 9)
    assert.deepEqual(saved.settings.layers.project, { retries: 9, nested: { label: 'project' } })

    // 写盘后的文件形状：project 按活动根分组。
    const onDisk = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(onDisk.global[kit.id], { target: 'workspace', retries: 5 })
    assert.deepEqual(onDisk.project['/ws/one'][kit.id], { retries: 9, nested: { label: 'project' } })

    // 请求 root 与活动根不一致 / 非绝对 → 可读拒绝，不写入。
    for (const [root, pattern] of [
      ['/ws/other', /does not match the active workspace root/],
      ['relative/ws', /absolute workspace path/],
      ['', /absolute workspace path/],
    ]) {
      const rejected = await endpoint.saveSettings({
        providerId: kit.id,
        layer: 'project',
        values: { retries: 1 },
        root,
      })
      assert.equal(rejected.ok, false)
      assert.match(rejected.message, pattern)
    }
    assert.equal(platform.settingsOf(kit.id).value.retries, 9)
    assert.equal((await store.load()).project['/ws/other'], undefined)

    // 另一个工作区根（独立 endpoint / 独立 platform）写自己的 project 层。
    const other = makePlatform()
    const otherEndpoint = new SettingsEndpoint({ platform: other.platform, store, projectRoot: '/ws/other' })
    try {
      const r = await otherEndpoint.saveSettings({
        providerId: other.kit.id,
        layer: 'project',
        values: { target: 'other-ws', retries: 4 },
      })
      assert.equal(r.ok, true)
    } finally {
      await otherEndpoint.disposeAndFlush()
      other.platform.dispose()
    }

    // ── 模拟重启：新 platform（重新注册 provider）+ 新 endpoint + 同一个文件 ──
    const restarted = makePlatform()
    const reader = createFileSettingsStore(file)
    const endpoint2 = new SettingsEndpoint({ platform: restarted.platform, store: reader, projectRoot: '/ws/one' })
    try {
      const restored = await endpoint2.restore()
      assert.equal(restored.ok, true)
      assert.equal(restored.projectRoot, '/ws/one')
      assert.deepEqual(restored.restored.global, [kit.id])
      assert.deepEqual(restored.restored.project, [kit.id])
      assert.deepEqual(restored.issues, [])

      const settings = restarted.platform.settingsOf(restarted.kit.id)
      assert.deepEqual(settings.issues, [])
      assert.equal(settings.value.target, 'workspace')
      assert.equal(settings.value.retries, 9)
      assert.equal(settings.value.enabled, true)
      assert.deepEqual(settings.layers.global, { target: 'workspace', retries: 5 })
      assert.deepEqual(settings.layers.project, { retries: 9, nested: { label: 'project' } })
      assert.deepEqual(settings.layers.defaults, { enabled: true, nested: { depth: 2 }, retries: 3 })
      assert.equal(settings.value.nested.label, 'project')
      assert.equal(settings.value.nested.depth, 2)

      const listed = endpoint2.listProviders()
      assert.equal(listed.ok, true)
      assert.equal(listed.providers.find((item) => item.providerId === kit.id).settings.value.retries, 9)

      // 单飞：重复 restore 返回同一 Promise / 同一结果，不重复 seed。
      assert.equal(endpoint2.restore(), endpoint2.restore())
    } finally {
      await endpoint2.disposeAndFlush()
      restarted.platform.dispose()
    }

    // 另一工作区根恢复只装自己的 project 层（global 共用）。
    const third = makePlatform()
    const endpoint3 = new SettingsEndpoint({ platform: third.platform, store: createFileSettingsStore(file), projectRoot: '/ws/other' })
    try {
      const restored = await endpoint3.restore()
      assert.equal(restored.ok, true)
      assert.deepEqual(restored.restored.project, [kit.id])
      const settings = third.platform.settingsOf(third.kit.id)
      assert.equal(settings.layers.project.target, 'other-ws')
      assert.equal(settings.layers.project.retries, 4)
      assert.equal(settings.layers.global.target, 'workspace')
      assert.equal(settings.value.retries, 4) // project 覆盖 global
      assert.equal(settings.value.target, 'other-ws')
    } finally {
      await endpoint3.disposeAndFlush()
      third.platform.dispose()
    }

    // 清理覆盖：空对象持久化后重启回落到 global。
    const cleared = await endpoint.saveSettings({ providerId: kit.id, layer: 'project', values: {} })
    assert.equal(cleared.ok, true)
    const afterClear = createFileSettingsStore(file)
    assert.equal((await afterClear.load()).project['/ws/one'], undefined)
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }
})

test('端点：provider 尚未注册时 restore 先 seed，注册后 settingsOf 立即生效；project 根不匹配时不应用别家的 project', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'settings.json')
  const store = createFileSettingsStore(file)
  const before = makePlatform()
  const writer = new SettingsEndpoint({ platform: before.platform, store, projectRoot: '/ws/early' })
  try {
    await writer.saveSettings({ providerId: before.kit.id, layer: 'global', values: { target: 'early', retries: 2 } })
    await writer.saveSettings({ providerId: before.kit.id, layer: 'project', values: { retries: 6 } })
  } finally {
    await writer.disposeAndFlush()
    before.platform.dispose()
  }

  // 新 platform 此时一个 provider 都没有（真实宿主：本插件先于语言包注册）。
  const fresh = new LanguagePlatform()
  const endpoint = new SettingsEndpoint({
    platform: fresh,
    store: createFileSettingsStore(file),
    projectRoot: '/ws/early',
  })
  try {
    const restored = await endpoint.restore()
    assert.equal(restored.ok, true)
    assert.deepEqual(restored.restored.global, ['pack#kit'])
    assert.deepEqual(restored.restored.project, ['pack#kit'])
    // 未注册时也能查到 seed 的层（settingsOf 对未知 provider 不抛）。
    assert.deepEqual(fresh.settingsOf('pack#kit').layers.global, { target: 'early', retries: 2 })

    // 之后 provider 注册 → schema 默认 + 层合并立即生效。
    const kit = makeFeatureDescriptor({ id: 'pack#kit', role: 'formatter', features: ['formatting'] })
    fresh.registerProvider({
      descriptor: kit,
      implementation: makeImplementation(kit, { async format() { return [] } }),
      packId: 'pack',
      settingsSchema: richSchema(),
    })
    const settings = fresh.settingsOf('pack#kit')
    assert.deepEqual(settings.issues, [])
    assert.equal(settings.value.target, 'early')
    assert.equal(settings.value.retries, 6)
    assert.equal(settings.value.enabled, true)

    // 不同活动根：不把 /ws/early 的 project 层装进来（global 仍恢复）。
    const other = new LanguagePlatform()
    const otherEndpoint = new SettingsEndpoint({
      platform: other,
      store: createFileSettingsStore(file),
      projectRoot: '/ws/elsewhere',
    })
    try {
      const result = await otherEndpoint.restore()
      assert.equal(result.ok, true)
      assert.deepEqual(result.restored.global, ['pack#kit'])
      assert.deepEqual(result.restored.project, [])
      assert.deepEqual(other.settingsOf('pack#kit').layers.project, {})
    } finally {
      await otherEndpoint.disposeAndFlush()
      other.dispose()
    }
  } finally {
    await endpoint.disposeAndFlush()
    fresh.dispose()
  }
})

test('端点：allowedRoots 白名单下 project 层按请求 root 切换，各根隔离持久化并拒绝未授权根', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'settings.json')
  const rawA = join(dir, 'ws-a')
  const rawB = join(dir, 'ws-b')
  const rawC = join(dir, 'ws-c')
  await mkdir(rawA, { recursive: true })
  await mkdir(rawB, { recursive: true })
  await mkdir(rawC, { recursive: true })
  const rootA = await realpath(rawA)
  const rootB = await realpath(rawB)
  const rootC = await realpath(rawC)
  const rootBLink = join(dir, 'ws-b-link')
  await symlink(rootB, rootBLink)
  const allowed = [rootA, rootB]
  const seen = []
  const { platform, kit } = makePlatform()
  const endpoint = new SettingsEndpoint({
    platform,
    store: createFileSettingsStore(file),
    projectRoot: rootA,
    allowedRoots: (input) => {
      seen.push(input)
      return allowed
    },
  })
  try {
    const initial = await endpoint.restore()
    assert.equal(initial.projectRoot, rootA)

    // global 层共享，不随 root 切换。
    const globalSaved = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'global-value', retries: 5 },
    })
    assert.equal(globalSaved.ok, true)

    // 两个根各自写自己的 project 覆盖：同一 provider 互不串值。
    const savedA = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { target: 'one', retries: 1 },
      root: rootA,
    })
    assert.equal(savedA.ok, true)
    assert.deepEqual(savedA.settings.layers.project, { target: 'one', retries: 1 })
    const savedB = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { target: 'two', retries: 2 },
      root: rootB,
      sessionId: 'session-b',
    })
    assert.equal(savedB.ok, true)
    assert.equal(savedB.settings.value.target, 'two')
    assert.deepEqual(seen.at(-1), { root: rootB, sessionId: 'session-b' })

    // 列表 / 读回按 root 切换：不串值，global 仍是共享基底。
    const listA = endpoint.listProviders({ root: rootA })
    assert.equal(listA.ok, true)
    const viewA = listA.providers.find((item) => item.providerId === kit.id)
    assert.deepEqual(viewA.settings.layers.project, { target: 'one', retries: 1 })
    assert.deepEqual(viewA.settings.layers.global, { target: 'global-value', retries: 5 })
    const listB = endpoint.listProviders({ root: rootBLink, sessionId: 'session-b' })
    assert.equal(listB.ok, true)
    const viewB = listB.providers.find((item) => item.providerId === kit.id)
    assert.deepEqual(viewB.settings.layers.project, { target: 'two', retries: 2 })
    assert.deepEqual(viewB.settings.value, {
      target: 'two',
      retries: 2,
      enabled: true,
      nested: { depth: 2 },
    })
    assert.deepEqual(seen.at(-1), { root: resolve(rootBLink), sessionId: 'session-b' })

    // 软链根按 realpath 规范化后命中同一 project 槽：写 B 的软链等价于写 B 真实根。
    const savedViaLink = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { target: 'two', retries: 7 },
      root: rootBLink,
    })
    assert.equal(savedViaLink.ok, true)
    const listAAfter = endpoint.listProviders({ root: rootA })
    assert.deepEqual(
      listAAfter.providers.find((item) => item.providerId === kit.id).settings.layers.project,
      { target: 'one', retries: 1 },
    )
    const listBAfter = endpoint.listProviders({ root: rootB })
    assert.deepEqual(
      listBAfter.providers.find((item) => item.providerId === kit.id).settings.layers.project,
      { target: 'two', retries: 7 },
    )

    // 未在白名单的现有目录 / 非绝对路径 / 空串均拒绝，且不改写任何根。
    for (const [root, pattern] of [
      [rootC, /not an allowed workspace/],
      ['relative/ws', /absolute workspace path/],
      ['', /absolute workspace path/],
    ]) {
      const rejected = await endpoint.saveSettings({
        providerId: kit.id,
        layer: 'project',
        values: { target: 'hacked', retries: 99 },
        root,
      })
      assert.equal(rejected.ok, false)
      assert.match(rejected.message, pattern)
    }
    const rejectedList = endpoint.listProviders({ root: rootC })
    assert.equal(rejectedList.ok, false)
    assert.match(rejectedList.message, /not an allowed workspace/)

    // 写盘文件按根分组保留，不互相覆盖。
    const onDisk = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(onDisk.project[rootA][kit.id], { target: 'one', retries: 1 })
    assert.deepEqual(onDisk.project[rootB][kit.id], { target: 'two', retries: 7 })
    assert.equal(onDisk.project[rootC], undefined)
    assert.deepEqual(onDisk.global[kit.id], { target: 'global-value', retries: 5 })

    // 重启：restore(root) 指定加载 / 切换到某根的 project 覆盖；global 共享。
    const restarted = makePlatform()
    const endpoint2 = new SettingsEndpoint({
      platform: restarted.platform,
      store: createFileSettingsStore(file),
      projectRoot: rootA,
      allowedRoots: () => allowed,
    })
    try {
      const restoredB = await endpoint2.restore(rootB)
      assert.equal(restoredB.ok, true)
      assert.equal(restoredB.projectRoot, rootB)
      assert.deepEqual(restoredB.restored.project, [kit.id])
      let settings = restarted.platform.settingsOf(restarted.kit.id)
      assert.deepEqual(settings.layers.project, { target: 'two', retries: 7 })
      assert.deepEqual(settings.layers.global, { target: 'global-value', retries: 5 })
      assert.equal(settings.value.target, 'two')

      const restoredA = await endpoint2.restore(rootA)
      assert.equal(restoredA.projectRoot, rootA)
      settings = restarted.platform.settingsOf(restarted.kit.id)
      assert.deepEqual(settings.layers.project, { target: 'one', retries: 1 })
      assert.equal(settings.value.target, 'one')

      // 已恢复过（缓存的）根再次 restore(root) 仍切换到该根的内核层。
      const restoredBAgain = await endpoint2.restore(rootB)
      assert.equal(restoredBAgain.projectRoot, rootB)
      settings = restarted.platform.settingsOf(restarted.kit.id)
      assert.deepEqual(settings.layers.project, { target: 'two', retries: 7 })
      assert.equal(settings.value.target, 'two')

      const restoredBad = await endpoint2.restore(rootC)
      assert.equal(restoredBad.ok, false)
      assert.equal(restoredBad.issues[0].code, 'invalid-root')
      assert.match(restoredBad.issues[0].message, /not an allowed workspace/)
    } finally {
      await endpoint2.disposeAndFlush()
      restarted.platform.dispose()
    }
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }
})

test('端点：store.load issue → restore 返回 / 记录 issue 不阻塞；坏文件后照常保存；平台缺席不抛', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'settings.json')
  await writeFile(file, 'not json at all')
  const { platform, kit } = makePlatform()
  const endpoint = new SettingsEndpoint({ platform, store: createFileSettingsStore(file), projectRoot: '/ws/x' })
  try {
    const restored = await endpoint.restore()
    assert.equal(restored.ok, false)
    assert.equal(restored.issues[0].code, 'invalid-json')
    assert.ok(endpoint.persistenceIssues().some((issue) => issue.code === 'invalid-json'))
    // 平台仍可用；保存成功会覆盖坏文件。
    const saved = await endpoint.saveSettings({ providerId: kit.id, layer: 'global', values: { target: 'fixed' } })
    assert.equal(saved.ok, true)
    const reread = await createFileSettingsStore(file).load()
    assert.deepEqual(reread.issues, [])
    assert.deepEqual(reread.global[kit.id], { target: 'fixed' })
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }

  // 平台缺席：restore 记录 platform-unavailable，不抛。
  const dir2 = await tempDir(t)
  const endpoint2 = new SettingsEndpoint({ store: createFileSettingsStore(join(dir2, 's.json')) })
  const missing = await endpoint2.restore()
  assert.equal(missing.ok, false)
  assert.equal(missing.issues[0].code, 'platform-unavailable')
  await endpoint2.disposeAndFlush()
  assert.equal(endpoint2.setSettings({ providerId: 'pack#kit', layer: 'global', values: {} }).ok, false)
})

test('端点写盘失败：saveSettings 返回可读错误并回滚内存层；同步 setSettings 排队后只记 issue', async () => {
  const { platform, kit } = makePlatform()
  platform.setSettings(kit.id, 'global', { target: 'before', retries: 1 })
  const store = memoryStore()
  store.state.failSave = true
  const endpoint = new SettingsEndpoint({ platform, store, projectRoot: '/ws/x' })
  try {
    const failed = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'after', retries: 8 },
    })
    assert.equal(failed.ok, false)
    assert.match(failed.message, /cannot persist settings for "pack#kit" \(global\): disk full/)
    assert.match(failed.message, /in-memory layer restored/)
    // 内存层回滚到写前值；文件（store）没有新值。
    assert.deepEqual(platform.settingsOf(kit.id).layers.global, { target: 'before', retries: 1 })
    assert.equal(platform.settingsOf(kit.id).value.retries, 1)
    assert.equal(store.state.saves.length, 1)
    assert.ok(endpoint.persistenceIssues().some((issue) => issue.code === 'persist-failed'))
    assert.equal(Object.hasOwn(failed, 'stack'), false)

    // project 层同样回滚（并带 root 进 issue）。
    platform.setSettings(kit.id, 'project', { retries: 2 })
    const projectFailed = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'project',
      values: { retries: 12 },
    })
    assert.equal(projectFailed.ok, false)
    assert.deepEqual(platform.settingsOf(kit.id).layers.project, { retries: 2 })

    // 同步 setSettings（旧嵌入路径）：内存生效，写盘异步排队；失败只记录 issue。
    store.state.failSave = true
    const syncResult = endpoint.setSettings({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'sync', retries: 4 },
    })
    assert.equal(syncResult.ok, true)
    // project 层仍是 {retries:2}，覆盖 global 的 retries:4；同步层值以 layers 为准。
    assert.equal(platform.settingsOf(kit.id).layers.global.retries, 4)
    assert.equal(platform.settingsOf(kit.id).value.retries, 2)
    await endpoint.flush()
    assert.ok(endpoint.persistenceIssues().filter((issue) => issue.code === 'persist-failed').length >= 3)
    assert.equal(platform.settingsOf(kit.id).layers.global.retries, 4, '同步路径不回滚内存')

    // 恢复可写后 saveSettings 成功并写盘。
    store.state.failSave = false
    const ok = await endpoint.saveSettings({
      providerId: kit.id,
      layer: 'global',
      values: { target: 'ok', retries: 6 },
    })
    assert.equal(ok.ok, true)
    assert.deepEqual(store.state.global[kit.id], { target: 'ok', retries: 6 })
  } finally {
    await endpoint.disposeAndFlush()
    platform.dispose()
  }
})

test('端点：disposeAndFlush 等待在途写；dispose 后拒绝新写', async () => {
  const { platform, kit } = makePlatform()
  let resolveSave
  const store = {
    async load() {
      return { global: {}, project: {}, issues: [] }
    },
    save(providerId, layer, values) {
      return new Promise((resolve) => {
        resolveSave = () => resolve()
      })
    },
  }
  const endpoint = new SettingsEndpoint({ platform, store, projectRoot: '/ws/x' })
  const pending = endpoint.setSettings({ providerId: kit.id, layer: 'global', values: { target: 'slow' } })
  assert.equal(pending.ok, true)
  let disposed = false
  const flushing = endpoint.disposeAndFlush().then(() => {
    disposed = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(disposed, false, '在途写未完成时 disposeAndFlush 不应完成')
  resolveSave()
  await flushing
  assert.equal(disposed, true)
  assert.equal(endpoint.setSettings({ providerId: kit.id, layer: 'global', values: {} }).ok, false)
  assert.match((await endpoint.saveSettings({ providerId: kit.id, layer: 'global', values: {} })).message, /disposed/)
  platform.dispose()
})

// ───────────────────────────── 入口接线 ─────────────────────────────

test('入口：env 覆盖 store 文件与 project root；apply 后异步恢复对后来注册的 provider 生效', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'entry-settings.json')
  const root = '/ws/entry'
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      global: { 'pack#wired': { level: 7 } },
      project: { [root]: { 'pack#wired': { level: 9 } } },
    }),
  )
  const previousFile = process.env[SETTINGS_FILE_ENV]
  const previousRoot = process.env[PROJECT_ROOT_ENV]
  process.env[SETTINGS_FILE_ENV] = file
  process.env[PROJECT_ROOT_ENV] = root
  t.after(() => {
    if (previousFile === undefined) delete process.env[SETTINGS_FILE_ENV]
    else process.env[SETTINGS_FILE_ENV] = previousFile
    if (previousRoot === undefined) delete process.env[PROJECT_ROOT_ENV]
    else process.env[PROJECT_ROOT_ENV] = previousRoot
  })

  const routes = new Map()
  const teardowns = []
  const provided = new Map()
  const webServer = {
    host: '127.0.0.1',
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'devtoolsLanguagePlatform') return provided.get('devtoolsLanguagePlatform')
      return undefined
    },
    effect(fn) {
      const teardown = fn()
      if (typeof teardown === 'function') teardowns.push(teardown)
      return teardown
    },
    provide(key, value) {
      provided.set(key, value)
      return () => provided.delete(key)
    },
  }
  pluginEntry.apply(ctx)
  const platform = provided.get('devtoolsLanguagePlatform')
  assert.ok(platform instanceof LanguagePlatform)

  // 入口 apply 时还没有 provider（真实宿主里语言包稍后注册）。
  const wired = makeRoleDescriptor({
    id: 'pack#wired',
    role: 'toolchain',
    capabilities: ['resolve'],
    name: 'Wired Toolchain',
    scope: 'workspace',
  })
  platform.registerProvider({
    descriptor: wired,
    implementation: makeImplementation(wired, { async resolve() { return {} } }),
    settingsSchema: { type: 'object', properties: { level: { type: 'number', default: 3 } } },
  })

  // 等入口的异步 restore 完成（seedSettings 即使 provider 后注册也应生效）。
  let settings = platform.settingsOf('pack#wired')
  for (let attempt = 0; attempt < 100; attempt += 1) {
    settings = platform.settingsOf('pack#wired')
    if (settings.value.level === 9) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(settings.value.level, 9, JSON.stringify(settings))
  assert.deepEqual(settings.layers.global, { level: 7 })
  assert.deepEqual(settings.layers.project, { level: 9 })

  for (const teardown of teardowns.reverse()) await teardown()
  assert.deepEqual([...routes.keys()], [])
})

test('入口：最小 mock ctx（无 get）不创建 store、不读盘、不抛；无 HOME 也不创建 store', async (t) => {
  const dir = await tempDir(t)
  const file = join(dir, 'should-not-exist.json')
  const previousFile = process.env[SETTINGS_FILE_ENV]
  process.env[SETTINGS_FILE_ENV] = file
  t.after(() => {
    if (previousFile === undefined) delete process.env[SETTINGS_FILE_ENV]
    else process.env[SETTINGS_FILE_ENV] = previousFile
  })
  const minimalCtx = {
    effect(fn) {
      return fn()
    },
    provide() {
      return () => undefined
    },
  }
  pluginEntry.apply(minimalCtx)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await assert.rejects(readFile(file), /ENOENT/)
})
