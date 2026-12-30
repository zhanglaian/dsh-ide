// ADR-0021 / 票 02：用户级全局设置的纯函数与文件回归。
//
// 这一层的失败方式都是**静默丢配置**：坏 JSON 白屏、未知键被写丢、补丁写一半、
// 旧 devJavaPath 看不见。这里钉住：归一化、补丁、原子写、损坏降级、旧字段提示。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  EMPTY_GLOBAL_SETTINGS,
  GLOBAL_SETTINGS_VERSION,
  applyGlobalSettingsPatch,
  globalSettingsViewOf,
  isGlobalSettingsKey,
  legacyGlobalSettingsOf,
  normalizeGlobalSettings,
  readGlobalSettings,
  writeGlobalSettings,
} from '../lib/settings/global.js'

test('全局设置：键规则只收 kind.field 形状，挡住路径/空白/大写开头', () => {
  assert.equal(isGlobalSettingsKey('jdk.path'), true)
  assert.equal(isGlobalSettingsKey('python.packageManager'), true)
  assert.equal(isGlobalSettingsKey('node.packageManager'), true)
  assert.equal(isGlobalSettingsKey(''), false)
  assert.equal(isGlobalSettingsKey('JDK.path'), false)
  assert.equal(isGlobalSettingsKey('jdk path'), false)
  assert.equal(isGlobalSettingsKey('jdk/../path'), false)
  assert.equal(isGlobalSettingsKey('a..b'), false)
})

test('全局设置：归一化保留未知键，丢弃非法键值并给诊断', () => {
  const normalized = normalizeGlobalSettings({
    version: GLOBAL_SETTINGS_VERSION,
    values: {
      'jdk.path': '/opt/jdk',
      'future.unknownKey': 'kept',
      'bad key': 'x',
      'node.path': 42,
      'maven.command': 'x'.repeat(5000),
    },
  })
  assert.deepEqual(normalized.file.values, { 'jdk.path': '/opt/jdk', 'future.unknownKey': 'kept' })
  assert.deepEqual(normalized.diagnostics, [
    'invalid-key:bad key',
    'invalid-value:node.path',
    'value-too-long:maven.command',
  ])
  assert.equal(normalized.file.version, GLOBAL_SETTINGS_VERSION)
})

test('全局设置：版本认不出按当前版本读并记 unknown-version；结构坏给空表', () => {
  const unknown = normalizeGlobalSettings({ version: 99, values: { 'jdk.path': '/j' } })
  assert.deepEqual(unknown.file.values, { 'jdk.path': '/j' })
  assert.deepEqual(unknown.diagnostics, ['unknown-version'])
  assert.deepEqual(normalizeGlobalSettings(null).diagnostics, ['invalid-structure'])
  assert.deepEqual(normalizeGlobalSettings({ values: [] }).diagnostics, ['invalid-values'])
})

test('全局设置：补丁 set/空串删除/remove，未知键与非法键不影响其它值', () => {
  const current = { version: 1, values: { 'jdk.path': '/a', 'node.path': '/n' } }
  const next = applyGlobalSettingsPatch(current, {
    set: { 'jdk.path': '/b', 'maven.command': '  ', 'Bad Key': 'x' },
    remove: ['node.path', 'not-there'],
  })
  assert.deepEqual(next.values, { 'jdk.path': '/b' })
  // 纯函数：入参不被修改
  assert.deepEqual(current.values, { 'jdk.path': '/a', 'node.path': '/n' })
})

test('全局设置：旧 devJavaPath 只在没有新键时提示，不自动写', () => {
  assert.deepEqual(legacyGlobalSettingsOf({}, { devJavaPath: '/legacy/jdk' }), { 'jdk.path': '/legacy/jdk' })
  assert.deepEqual(legacyGlobalSettingsOf({ 'jdk.path': '/new/jdk' }, { devJavaPath: '/legacy/jdk' }), {})
  assert.deepEqual(legacyGlobalSettingsOf({}, { devJavaPath: '  ' }), {})
})

test('全局设置：文件读写往返 + 原子写后读回 + 缺文件不算错', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-global-settings-'))
  const file = path.join(dir, 'settings.json')
  try {
    const missing = await readGlobalSettings(file)
    assert.equal(missing.exists, false)
    assert.deepEqual(missing.diagnostics, [])
    assert.deepEqual(missing.file.values, {})

    await writeGlobalSettings(file, {
      version: GLOBAL_SETTINGS_VERSION,
      values: { 'jdk.path': '/opt/jdk', 'node.packageManager': 'pnpm' },
    })
    const text = await readFile(file, 'utf8')
    assert.match(text, /"jdk\.path"/u)
    const read = await readGlobalSettings(file)
    assert.equal(read.exists, true)
    assert.deepEqual(read.file.values, { 'jdk.path': '/opt/jdk', 'node.packageManager': 'pnpm' })
    assert.deepEqual(read.diagnostics, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('全局设置：坏 JSON / 结构坏降级成空表并给诊断，不抛', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-global-settings-'))
  const file = path.join(dir, 'settings.json')
  try {
    await writeFile(file, '{ not json', 'utf8')
    const broken = await readGlobalSettings(file)
    assert.equal(broken.exists, true)
    assert.deepEqual(broken.diagnostics, ['invalid-json'])
    assert.deepEqual(broken.file.values, {})
    await writeFile(file, JSON.stringify({ values: 'nope' }), 'utf8')
    assert.deepEqual((await readGlobalSettings(file)).diagnostics, ['invalid-values'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('全局设置：视图带路径/存在性/旧字段提示', () => {
  const view = globalSettingsViewOf(
    { file: EMPTY_GLOBAL_SETTINGS, exists: false, diagnostics: [] },
    '/home/u/.dsh/dshIDE/settings.json',
    { devJavaPath: '/old/jdk' },
  )
  assert.equal(view.path, '/home/u/.dsh/dshIDE/settings.json')
  assert.equal(view.exists, false)
  assert.deepEqual(view.legacy, { 'jdk.path': '/old/jdk' })
  assert.deepEqual(view.values, {})
})
