/**
 * **Gradle 模型缓存**（票 03）：指纹命中 / 失效 / 坏文件不抛。
 *
 * 缓存只是加速项：读不到 / 坏 JSON / 写失败都必须**静默退化**成"重新跑一次"，
 * 不能让面板因为缓存而打不开。指纹覆盖构建文件**内容**（不是 mtime：git checkout
 * 会刷新 mtime 但内容没变），加上命令路径与影响模型的选项。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const {
  GRADLE_CACHE_FILE,
  buildFileInputsOf,
  createGradleModelCache,
  fingerprintOf,
  gradleCacheFile,
} = await import('../lib/build/gradle/cache.js')

/** 一个内存 fs（FsLike 的读侧 + 缓存写侧）。 */
function fakeFs(tree = {}, root = '/ws') {
  const files = new Map(Object.entries(tree).map(([key, value]) => [`${root}/${key}`.replace(/\/+/gu, '/'), value]))
  const dirs = new Set([root])
  for (const path of files.keys()) {
    const parts = path.split('/')
    for (let index = 2; index < parts.length; index += 1) dirs.add(parts.slice(0, index).join('/'))
  }
  return {
    files,
    dirs,
    async resolve(path) {
      return path.startsWith('/') ? path : `${root}/${path}`
    },
    async stat(target) {
      if (files.has(target)) return { type: 'file' }
      if (dirs.has(target)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      if (!files.has(target)) throw new Error(`FS_NOT_FOUND: ${target}`)
      return files.get(target)
    },
    async listDir(target) {
      if (!dirs.has(target)) throw new Error(`FS_NOT_FOUND: ${target}`)
      return [...files.keys(), ...dirs]
        .filter((path) => path.startsWith(`${target}/`) && path !== target)
        .map((path) => path.slice(target.length + 1).split('/')[0])
        .filter((name, index, all) => all.indexOf(name) === index)
        .map((name) => ({ name, type: files.has(`${target}/${name}`) ? 'file' : 'directory' }))
    },
  }
}

/** 一个可注入失败的缓存文件 fs。 */
function fakeCacheFs(initial = {}, options = {}) {
  const files = new Map(Object.entries(initial))
  const calls = { read: [], write: [], mkdir: [], rename: [] }
  return {
    files,
    calls,
    async readFile(file) {
      calls.read.push(file)
      if (options.failRead === true) throw new Error('EIO: read')
      if (!files.has(file)) throw new Error(`ENOENT: ${file}`)
      return files.get(file)
    },
    async writeFile(file, data) {
      calls.write.push({ file, data })
      if (options.failWrite === true) throw new Error('ENOSPC: write')
      files.set(file, data)
    },
    async mkdir(directory) {
      calls.mkdir.push(directory)
      if (options.failMkdir === true) throw new Error('EACCES: mkdir')
    },
    async rename(from, to) {
      calls.rename.push({ from, to })
      if (options.failRename === true) throw new Error('EPERM: rename')
      if (!files.has(from)) throw new Error(`ENOENT: ${from}`)
      files.set(to, files.get(from))
      files.delete(from)
    },
  }
}

/** 一份最小模型。 */
function model(fetchedAt = 1) {
  return {
    projects: [],
    configurations: [],
    commandSource: 'wrapper',
    commandLabel: './gradlew',
    warnings: [],
    fetchedAt,
  }
}

test('★ 指纹：内容相同 → 相同；文件顺序无关；内容 / 命令 / 选项变化 → 失效', () => {
  const files = [
    { path: 'build.gradle', text: 'plugins {}' },
    { path: 'settings.gradle', text: "include 'a'" },
  ]
  const base = fingerprintOf({ files, command: './gradlew' })
  assert.equal(fingerprintOf({ files: [...files].reverse(), command: './gradlew' }), base, '文件顺序不该影响指纹')
  assert.notEqual(fingerprintOf({ files, command: 'gradle' }), base, '命令变了要失效')
  assert.notEqual(
    fingerprintOf({ files: [{ path: 'build.gradle', text: 'plugins { id "java" }' }, files[1]], command: './gradlew' }),
    base,
    '构建文件内容变了要失效（哪怕 mtime 没变）',
  )
})

test('★ 缓存路径：<root>/.dshremote/gradle/model.json', () => {
  assert.equal(GRADLE_CACHE_FILE, 'model.json')
  assert.equal(gradleCacheFile('/ws'), '/ws/.dshremote/gradle/model.json')
  assert.equal(gradleCacheFile('/ws/'), '/ws/.dshremote/gradle/model.json')
})

test('★ 写入 → 同指纹命中；不同指纹 / 坏 JSON / 错版本 / 非对象 → 未命中', async () => {
  const fs = fakeCacheFs()
  const file = '/ws/.dshremote/gradle/model.json'
  const cache = createGradleModelCache({ file, fs })
  await cache.write('fp-1', model(7))

  assert.deepEqual(await cache.read('fp-1'), model(7), '同指纹命中')
  assert.equal(await cache.read('fp-2'), undefined, '指纹不同 → 未命中')
  assert.deepEqual(fs.calls.mkdir, ['/ws/.dshremote/gradle'], '先建目录')
  assert.equal(fs.calls.rename.length, 1, '原子写（.tmp → rename）')

  for (const content of ['{not json', 'null', '[]', '"text"', JSON.stringify({ version: 9, fingerprint: 'fp-1', model: model() })]) {
    const broken = createGradleModelCache({ file, fs: fakeCacheFs({ [file]: content }) })
    assert.equal(await broken.read('fp-1'), undefined, `坏内容 ${content} 必须当未命中`)
  }

  const noModel = createGradleModelCache({
    file,
    fs: fakeCacheFs({ [file]: JSON.stringify({ version: 1, fingerprint: 'fp-1' }) }),
  })
  assert.equal(await noModel.read('fp-1'), undefined, '缺 model 字段 → 未命中')
})

test('★ 文件不存在 / 读失败 / 写失败都不抛（缓存只是加速项）', async () => {
  const missing = createGradleModelCache({ file: '/ws/.dshremote/gradle/model.json', fs: fakeCacheFs() })
  assert.equal(await missing.read('fp'), undefined)

  const readFail = createGradleModelCache({
    file: '/ws/.dshremote/gradle/model.json',
    fs: fakeCacheFs({}, { failRead: true }),
  })
  assert.equal(await readFail.read('fp'), undefined)

  for (const failure of [{ failMkdir: true }, { failWrite: true }, { failRename: true }]) {
    const fs = fakeCacheFs({}, failure)
    const cache = createGradleModelCache({ file: '/ws/.dshremote/gradle/model.json', fs })
    await cache.write('fp', model())
  }
})

test('★ 构建文件清单：settings/build/properties/wrapper/catalog + include 出来的模块 build 文件', async () => {
  const fs = fakeFs({
    'settings.gradle': "include ':app', ':common'\n",
    'build.gradle': 'plugins {}\n',
    'gradle.properties': 'org.gradle.jvmargs=-Xmx1g\n',
    'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https://example/gradle-8.9-bin.zip\n',
    'gradle/libs.versions.toml': '[versions]\n',
    'app/build.gradle.kts': 'plugins {}\n',
    'common/build.gradle': 'plugins {}\n',
    'common/README.md': 'not a build file\n',
  })
  const inputs = await buildFileInputsOf('/ws', fs)
  assert.deepEqual(inputs.map((input) => input.path).sort(), [
    'app/build.gradle.kts',
    'build.gradle',
    'common/build.gradle',
    'gradle.properties',
    'gradle/libs.versions.toml',
    'gradle/wrapper/gradle-wrapper.properties',
    'settings.gradle',
  ])
  assert.equal(inputs.find((input) => input.path === 'app/build.gradle.kts').text, 'plugins {}\n')
})

test('★ 构建文件清单：没有 settings 也包含根口文件（单模块工程）', async () => {
  const fs = fakeFs({ 'build.gradle': 'plugins {}\n' })
  assert.deepEqual((await buildFileInputsOf('/ws', fs)).map((input) => input.path), ['build.gradle'])
})
