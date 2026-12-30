/**
 * **工作区级设置**（`<root>/.dshremote/gradle/settings.json`）。
 *
 * 目前只有离线开关：它是工具窗工具栏上的 Toggle Offline Mode，跟工作区走。
 * 这里钉住三件事：读容错（缺文件 / 坏 JSON / 类型不对 → 默认在线）、写原子
 * （tmp → rename）、未知字段不落盘。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  GRADLE_SETTINGS_FILE,
  gradleSettingsFile,
  normalizeGradleWorkspaceSettings,
  readGradleWorkspaceSettings,
  writeGradleWorkspaceSettings,
} = await import('../lib/build/gradle/settings-store.js')

/**
 * 内存文件系统（与 profile-store 的测试桩同形）。
 * @param initial - 初始文件。
 * @returns 带 files 的 fs。
 */
function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial))
  return {
    files,
    async readFile(file, encoding) {
      if (!files.has(file)) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })
      assert.equal(encoding, 'utf8')
      return files.get(file)
    },
    async writeFile(file, data, encoding) {
      assert.equal(encoding, 'utf8')
      files.set(file, data)
    },
    async mkdir() {
      return undefined
    },
    async rename(from, to) {
      if (!files.has(from)) throw new Error(`ENOENT: ${from}`)
      files.set(to, files.get(from))
      files.delete(from)
    },
  }
}

test('设置文件路径固定在工作区的 .dshremote/gradle 下', () => {
  assert.equal(GRADLE_SETTINGS_FILE, 'settings.json')
  assert.equal(gradleSettingsFile('/ws'), '/ws/.dshremote/gradle/settings.json')
})

test('★ 读容错：缺文件 / 坏 JSON / 类型不对 → 在线（默认值），不抛', async () => {
  const missing = memoryFs()
  assert.deepEqual(await readGradleWorkspaceSettings({ root: '/ws', fs: missing }), { offline: false })

  const broken = memoryFs({ '/ws/.dshremote/gradle/settings.json': '{oops' })
  assert.deepEqual(await readGradleWorkspaceSettings({ root: '/ws', fs: broken }), { offline: false })

  const wrongType = memoryFs({ '/ws/.dshremote/gradle/settings.json': '{"offline":"yes"}' })
  assert.deepEqual(await readGradleWorkspaceSettings({ root: '/ws', fs: wrongType }), { offline: false })

  const array = memoryFs({ '/ws/.dshremote/gradle/settings.json': '[]' })
  assert.deepEqual(await readGradleWorkspaceSettings({ root: '/ws', fs: array }), { offline: false })
})

test('★ 写：原子写（tmp → rename）、只落已知字段、读回来一致', async () => {
  const fs = memoryFs()
  const saved = await writeGradleWorkspaceSettings({
    root: '/ws',
    settings: { offline: true, unknown: 'x' },
    fs,
  })
  assert.deepEqual(saved, { offline: true })
  assert.equal(fs.files.has('/ws/.dshremote/gradle/settings.json.tmp'), false, '临时文件必须被 rename 掉')
  const text = fs.files.get('/ws/.dshremote/gradle/settings.json')
  assert.deepEqual(JSON.parse(text), { offline: true })
  assert.deepEqual(await readGradleWorkspaceSettings({ root: '/ws', fs }), { offline: true })
})

test('normalize：非对象 → 默认；只有 offline === true 才算开', () => {
  assert.deepEqual(normalizeGradleWorkspaceSettings(undefined), { offline: false })
  assert.deepEqual(normalizeGradleWorkspaceSettings({ offline: 1 }), { offline: false })
  assert.deepEqual(normalizeGradleWorkspaceSettings({ offline: true }), { offline: true })
  assert.deepEqual(normalizeGradleWorkspaceSettings({ offline: false, other: 1 }), { offline: false })
})
