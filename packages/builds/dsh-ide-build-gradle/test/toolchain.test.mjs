/**
 * **Gradle 工具链闭环**（票 01）：版本线、四层解析、版本探测、环境变量映射。
 *
 * ⚠️ 全部用假 fs / 假子进程：单测不碰网络、不起真 Gradle（安装部分见文件后半）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const toolchainLib = '../lib/toolchain/'
const {
  DEFAULT_GRADLE_VERSION,
  GRADLE_VERSION_LINE,
  compareGradleVersions,
  gradleExecutableOfHome,
  gradleHomeOf,
  isSupportedGradleVersion,
  unsupportedGradleVersionReason,
} = await import(`${toolchainLib}versions.js`)
const { createGradleToolchainSpec, gradleExecutableFrom, isGradleWrapperPath } = await import(
  `${toolchainLib}spec.js`
)

/** 假 fs：工作区 `/w`（或给定根）下的内存树。 */
function fakeFs(tree, root = '/w') {
  const files = new Map(Object.entries(tree))
  const dirs = new Set([''])
  for (const path of files.keys()) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join('/'))
  }
  const key = (target) => {
    let raw = String(target).replaceAll('\\', '/')
    if (raw === root) return ''
    if (raw.startsWith(`${root}/`)) raw = raw.slice(root.length + 1)
    return raw.replace(/^\/+|\/+$/gu, '')
  }
  return {
    async resolve(path, opts = {}) {
      const raw = path.replaceAll('\\', '/')
      if (raw.startsWith('/')) return raw.replace(/^\/+|\/+$/gu, '/').replace(/\/$/u, '') || root
      const cwd = opts.cwd === undefined ? root : String(opts.cwd).replaceAll('\\', '/').replace(/\/+$/u, '')
      return `${cwd}/${raw}`
    },
    async stat(target) {
      const k = key(target)
      if (files.has(k)) return { type: 'file' }
      if (dirs.has(k)) return { type: 'directory' }
      return undefined
    },
    async readText(target) {
      const k = key(target)
      if (!files.has(k)) throw new Error(`FS_NOT_FOUND: ${k}`)
      return files.get(k)
    },
    async listDir(target) {
      const dir = key(target)
      const prefix = dir === '' ? '' : `${dir}/`
      const names = new Set()
      for (const path of [...files.keys(), ...dirs]) {
        if (!path.startsWith(prefix) || path === dir) continue
        const rest = path.slice(prefix.length)
        if (rest === '') continue
        names.add(rest.split('/')[0])
      }
      return [...names].sort().map((name) => ({
        name,
        type: files.has(dir === '' ? name : `${dir}/${name}`) ? 'file' : 'directory',
      }))
    },
  }
}

/** 假子进程：记录 argv，按 `respond` 返回输出。 */
function fakeSubprocess(respond = () => ({ code: 0, out: '', err: '' })) {
  const calls = []
  return {
    calls,
    spawn(spec) {
      calls.push(spec.argv)
      const result = respond(spec.argv)
      const stdout = { readFrom: () => ({ text: result.out }) }
      const stderr = { readFrom: () => ({ text: result.err }) }
      return {
        done: Promise.resolve({ exitCode: result.code }),
        collected: { stdout, stderr },
        terminate() {},
        async waitForExit() {
          return true
        },
      }
    },
  }
}

/** 造一个规格（注入内存 fs / 固定工具链目录 / 假子进程）。 */
function specFor(tree = {}, overrides = {}) {
  const fs = fakeFs(tree, '/w')
  return createGradleToolchainSpec({
    fs: () => fs,
    subprocess: () => overrides.subprocess,
    toolchainRoot: () => '/toolchains',
    home: () => '/home/me',
    ...(overrides.platform === undefined ? {} : { platform: overrides.platform }),
    now: () => 1,
  })
}

/** 解析上下文。 */
function resolveContext(overrides = {}) {
  return {
    root: '/w',
    platform: 'linux',
    projectToolchain: {},
    ...overrides,
  }
}

// ───────────────────────────── 版本线 ─────────────────────────────

test('★ 版本线：默认 8.9；8.x 接受，7.x / 9.x 拒绝（9.x 给可读原因）', () => {
  assert.equal(DEFAULT_GRADLE_VERSION, '8.9')
  assert.equal(GRADLE_VERSION_LINE, '8')
  assert.equal(isSupportedGradleVersion('8.9'), true)
  assert.equal(isSupportedGradleVersion('8.14.3'), true)
  assert.equal(isSupportedGradleVersion('8.12'), true)
  assert.equal(isSupportedGradleVersion('9.0'), false)
  assert.equal(isSupportedGradleVersion('7.6.4'), false)
  assert.equal(isSupportedGradleVersion(''), false)
  assert.equal(isSupportedGradleVersion('not-a-version'), false)
  assert.equal(unsupportedGradleVersionReason('8.9'), undefined)
  assert.match(unsupportedGradleVersionReason('9.0'), /9\.0/u)
  assert.match(unsupportedGradleVersionReason('9.0'), /8\.x/u)
})

test('版本目录：安装位 / 可执行文件 / 版本比较（数字段，不是字典序）', () => {
  assert.equal(gradleHomeOf('/toolchains', '8.9'), '/toolchains/gradle/8.9')
  assert.equal(gradleHomeOf('/toolchains/', '8.9'), '/toolchains/gradle/8.9')
  assert.equal(gradleExecutableOfHome('/toolchains/gradle/8.9', 'linux'), '/toolchains/gradle/8.9/bin/gradle')
  assert.equal(
    gradleExecutableOfHome('C:\\toolchains\\gradle\\8.9', 'win32'),
    'C:\\toolchains\\gradle\\8.9\\bin\\gradle.bat',
  )
  assert.equal(compareGradleVersions('8.10', '8.9') > 0, true)
  assert.equal(compareGradleVersions('8.9', '8.9'), 0)
})

// ───────────────────────────── 四层解析 ─────────────────────────────

test('★ 解析四层：项目配置 > gradlew > 全局 command > 产品自装目录', async () => {
  const tree = {
    gradlew: '#!/bin/sh\n',
    'toolchains/gradle/8.9/bin/gradle': '',
  }
  const spec = specFor(tree)
  const everything = {
    projectToolchain: { gradle: '/opt/project-gradle' },
    settings: { command: '/opt/global-gradle' },
  }
  assert.deepEqual(await spec.resolve(resolveContext(everything)), {
    path: '/opt/project-gradle/bin/gradle',
    source: 'project',
  })

  const wrapper = await spec.resolve(resolveContext({ settings: { command: '/opt/global-gradle' } }))
  assert.deepEqual(wrapper, { path: '/w/gradlew', source: 'project', wrapper: true })

  const global = await specFor({ 'toolchains/gradle/8.9/bin/gradle': '' }).resolve(
    resolveContext({ settings: { command: '/opt/global-gradle' } }),
  )
  assert.deepEqual(global, { path: '/opt/global-gradle/bin/gradle', source: 'global' })

  const installed = await specFor({ 'toolchains/gradle/8.9/bin/gradle': '' }).resolve(resolveContext())
  assert.deepEqual(installed, { path: '/toolchains/gradle/8.9/bin/gradle', source: 'global' })
})

test('★ 产品自装目录只认合法 8.x，按版本降序取最高（9.x / 临时目录 / 非版本名都忽略）', async () => {
  const spec = specFor({
    'toolchains/gradle/8.9/bin/gradle': '',
    'toolchains/gradle/8.14.3/bin/gradle': '',
    'toolchains/gradle/9.0/bin/gradle': '',
    'toolchains/gradle/.install-8.9-1700000000000/home/bin/gradle': '',
    'toolchains/gradle/not-a-version/bin/gradle': '',
  })
  assert.deepEqual(await spec.resolve(resolveContext()), {
    path: '/toolchains/gradle/8.14.3/bin/gradle',
    source: 'global',
  })
})

test('★ 没有任何显式配置 / wrapper / 自装目录时解析不出来（不读环境变量）', async () => {
  const spec = specFor({})
  assert.equal(
    await spec.resolve(
      resolveContext({ env: { GRADLE_HOME: '/opt/gradle', PATH: '/opt/gradle/bin', JAVA_HOME: '/opt/jdk' } }),
    ),
    undefined,
  )
})

test('★ Windows：wrapper 用 gradlew.bat，自装目录的可执行文件是 gradle.bat', async () => {
  const wrapper = specFor({ 'gradlew.bat': '' })
  assert.deepEqual(await wrapper.resolve(resolveContext({ platform: 'win32' })), {
    path: '/w\\gradlew.bat',
    source: 'project',
    wrapper: true,
  })
  const installed = specFor({ 'toolchains/gradle/8.9/bin/gradle.bat': '' })
  assert.deepEqual(await installed.resolve(resolveContext({ platform: 'win32' })), {
    path: '\\toolchains\\gradle\\8.9\\bin\\gradle.bat',
    source: 'global',
  })
})

test('规格：项目配置的四种写法（目录 / bin/gradle / wrapper / 命令名）与全局设置一致', () => {
  assert.equal(gradleExecutableFrom('/opt/gradle', 'linux'), '/opt/gradle/bin/gradle')
  assert.equal(gradleExecutableFrom('/opt/gradle/bin/gradle', 'linux'), '/opt/gradle/bin/gradle')
  assert.equal(gradleExecutableFrom('/w/gradlew', 'linux'), '/w/gradlew')
  assert.equal(gradleExecutableFrom('/w/gradlew.bat', 'win32'), '/w/gradlew.bat')
  assert.equal(gradleExecutableFrom('gradle', 'linux'), undefined, '裸命令名交给 PATH，不猜安装目录')
  assert.equal(isGradleWrapperPath('/w/gradlew'), true)
  assert.equal(isGradleWrapperPath('/w/gradlew.bat'), true)
  assert.equal(isGradleWrapperPath('/w/gradle'), false)
})

// ───────────────────────────── 版本探测 ─────────────────────────────

test('★ probeVersion：跑 <gradle> --version，从 "Gradle 8.9" 解析版本', async () => {
  const subprocess = fakeSubprocess(() => ({
    code: 0,
    out: '\n------------------------------------------------------------\nGradle 8.9\n------------------------------------------------------------\n',
    err: '',
  }))
  const spec = specFor({}, { subprocess })
  assert.equal(await spec.probeVersion('/opt/gradle'), '8.9')
  assert.deepEqual(subprocess.calls[0], ['/opt/gradle/bin/gradle', '--version'])
})

test('★ probeVersion 的平台来自规格依赖（不读进程平台）：win32 探测 gradle.bat', async () => {
  const subprocess = fakeSubprocess(() => ({ code: 0, out: 'Gradle 8.9', err: '' }))
  const spec = specFor({}, { subprocess, platform: () => 'win32' })
  assert.equal(await spec.probeVersion('/opt/gradle'), '8.9')
  assert.equal(subprocess.calls[0][4], '/opt/gradle\\bin\\gradle.bat', 'win32 上 .bat 要按平台拼出来')
  assert.equal(subprocess.calls[0][5], '--version')
})

test('probeVersion：没有子进程 / 命令失败 / 输出没有版本 → undefined（不让设置页保存失败）', async () => {
  assert.equal(await specFor({}).probeVersion('/opt/gradle'), undefined)
  const failing = fakeSubprocess(() => ({ code: 1, out: '', err: 'JAVA_HOME is not set' }))
  assert.equal(await specFor({}, { subprocess: failing }).probeVersion('/opt/gradle'), undefined)
  const silent = fakeSubprocess(() => ({ code: 0, out: 'nothing here', err: '' }))
  assert.equal(await specFor({}, { subprocess: silent }).probeVersion('/opt/gradle'), undefined)
})

// ───────────────────────────── 环境变量 ─────────────────────────────

test('★ envOf：安装目录 → GRADLE_HOME + PATH 前置；wrapper / 裸命令不改环境', () => {
  const spec = specFor({})
  const installed = spec.envOf(
    { path: '/toolchains/gradle/8.9/bin/gradle' },
    { PATH: '/usr/bin', HOME: '/home/me' },
    'linux',
  )
  assert.equal(installed.GRADLE_HOME, '/toolchains/gradle/8.9')
  assert.equal(installed.PATH, '/toolchains/gradle/8.9/bin:/usr/bin')
  assert.equal(installed.HOME, '/home/me')

  const directory = spec.envOf({ path: '/opt/gradle' }, { PATH: '/usr/bin' }, 'linux')
  assert.equal(directory.GRADLE_HOME, '/opt/gradle')
  assert.equal(directory.PATH, '/opt/gradle/bin:/usr/bin')

  const wrapper = spec.envOf({ path: '/w/gradlew' }, { PATH: '/usr/bin' }, 'linux')
  assert.equal(wrapper.GRADLE_HOME, undefined, 'wrapper 自己找 Gradle，不要替它设 GRADLE_HOME')
  assert.equal(wrapper.PATH, '/usr/bin')

  const bare = spec.envOf({ path: 'gradle' }, { PATH: '/usr/bin' }, 'linux')
  assert.equal(bare.GRADLE_HOME, undefined)
  assert.equal(bare.PATH, '/usr/bin')

  const win = spec.envOf({ path: 'C:\\gradle\\bin\\gradle.bat' }, { PATH: 'C:\\Windows' }, 'win32')
  assert.equal(win.GRADLE_HOME, 'C:\\gradle')
  assert.equal(win.PATH, 'C:\\gradle\\bin;C:\\Windows')
})

test('★ 规格形状：kind / label / settings / resolve / install / envOf 都在，没有候选发现面', () => {
  const spec = specFor({})
  assert.equal(spec.kind, 'gradle')
  assert.equal(spec.label, 'Gradle')
  assert.deepEqual(spec.settings, [{ key: 'command', label: 'toolchain.gradle.command', type: 'path' }])
  assert.equal(typeof spec.probeVersion, 'function')
  assert.equal(typeof spec.resolve, 'function')
  assert.equal(typeof spec.install, 'function')
  assert.equal(typeof spec.envOf, 'function')
  assert.equal('detect' in spec, false)
})

// ─────────────────────── 安装：计划 / 校验 / 解压 / 自检 ───────────────────────

const {
  describeGradleFailure,
  gradleArchiveName,
  gradleExtractArgv,
  gradleMirrors,
  gradleSelfCheckDetail,
  gradleVersionFromOutput,
  installGradle,
  locateInstalledGradles,
  parseSha256Checksum,
  planGradleInstall,
  sha256Of,
  verifySha256,
} = await import(`${toolchainLib}install.js`)

const TOOLCHAIN_ROOT = '/home/dev/.dsh/dshIDE/toolchains'

test('★ 安装计划：已装同版本 → 跳过；没指定版本时任意可用 8.x 都算已装；force 重下', () => {
  const installed = [
    { version: '8.9', home: '/x/gradle/8.9', executable: '/x/gradle/8.9/bin/gradle', usable: true },
  ]
  const exact = planGradleInstall({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', installed, force: false })
  assert.equal(exact.kind, 'installed')
  assert.equal(exact.version, '8.9')
  assert.match(exact.hint, /already installed/u)

  const forced = planGradleInstall({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', installed, force: true })
  assert.equal(forced.kind, 'download')

  const broken = planGradleInstall({
    toolchainRoot: TOOLCHAIN_ROOT,
    platform: 'linux',
    installed: [{ ...installed[0], usable: false }],
    force: false,
  })
  assert.equal(broken.kind, 'download')
})

test('★ 安装计划：9.x / 非版本号 → 可读错误（说明只支持 8.x），不会悄悄换成默认版本', () => {
  for (const version of ['9.0', '7.6.4', 'nope']) {
    const plan = planGradleInstall({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', installed: [], force: false, version })
    assert.equal(plan.kind, 'error')
    assert.match(plan.reason, /8\.x/u)
    assert.match(plan.hint, /8\.9/u)
  }
})

test('★ 下载源：官方 services.gradle.org 在前，CDN 候选在后；都带 .sha256', () => {
  const mirrors = gradleMirrors('8.9')
  assert.deepEqual(
    mirrors.map((mirror) => mirror.id),
    ['gradle-services', 'gradle-downloads'],
  )
  assert.equal(mirrors[0].archiveUrl, 'https://services.gradle.org/distributions/gradle-8.9-bin.zip')
  assert.equal(mirrors[1].archiveUrl, 'https://downloads.gradle.org/distributions/gradle-8.9-bin.zip')
  for (const mirror of mirrors) {
    assert.equal(mirror.checksumUrl, `${mirror.archiveUrl}.sha256`)
  }
  assert.equal(gradleArchiveName('8.9'), 'gradle-8.9-bin.zip')
})

test('★ SHA-256：裸 hash 与 "<hash>  <文件>" 都能解析；不匹配 / 缺失都算失败', () => {
  const hash = 'a'.repeat(64)
  assert.equal(parseSha256Checksum(hash), hash)
  assert.equal(parseSha256Checksum(`${hash}  gradle-8.9-bin.zip`), hash)
  assert.equal(parseSha256Checksum(`${hash.toUpperCase()} *gradle-8.9-bin.zip`), hash)
  assert.equal(parseSha256Checksum('not a checksum'), undefined)

  const bytes = new Uint8Array([1, 2, 3, 4])
  const actual = sha256Of(bytes)
  assert.equal(verifySha256(actual, actual), undefined)
  assert.match(verifySha256('b'.repeat(64), actual), /sha256 mismatch/u)
  assert.match(verifySha256('', actual), /did not publish a SHA-256/u)
})

test('解压参数：posix 用 unzip -q；Windows 用 powershell Expand-Archive（路径带空格也安全）', () => {
  assert.deepEqual(gradleExtractArgv('linux', '/tmp/gradle.zip', '/tmp/home'), [
    'unzip',
    '-q',
    '/tmp/gradle.zip',
    '-d',
    '/tmp/home',
  ])
  const win = gradleExtractArgv('win32', 'C:\\tmp\\gradle.zip', 'C:\\tmp\\home')
  assert.deepEqual(win.slice(0, 3), ['powershell', '-NoProfile', '-Command'])
  assert.match(win[3], /Expand-Archive/u)
  assert.match(win[3], /-LiteralPath 'C:\\tmp\\gradle\.zip'/u)
  assert.match(win[3], /-DestinationPath 'C:\\tmp\\home'/u)
})

test('自检输出解析：Gradle 8.9；失败细节里带 JDK 提示', () => {
  assert.equal(gradleVersionFromOutput('Gradle 8.9\n\nJVM: 21.0.4'), '8.9')
  assert.equal(gradleVersionFromOutput('no gradle here'), undefined)
  const detail = gradleSelfCheckDetail(1, 'ERROR: JAVA_HOME is not set and no java command could be found in your PATH')
  assert.match(detail, /exit 1/u)
  assert.match(detail, /JDK/u)
  assert.match(gradleSelfCheckDetail(null, 'spawn gradle ENOENT'), /exit \?/u)
})

test('失败文案：http / checksum / extract / write / self-check 各给原因 + 下一步', () => {
  const cases = [
    ['http', /Could not download the Gradle archive/u, /network\/proxy/u],
    ['checksum', /SHA-256 verification failed/u, /next mirror is tried automatically/u],
    ['extract', /Could not extract/u, /unzip/u],
    ['write', /Could not write the Gradle toolchain directory/u, /write permission/u],
    ['self-check', /failed its self-check/u, /JDK/u],
  ]
  for (const [stage, reasonPattern, hintPattern] of cases) {
    const failure = describeGradleFailure(stage, new Error('boom'))
    assert.match(failure.reason, reasonPattern)
    assert.match(failure.hint, hintPattern)
  }
})

// ─────────────────────── 安装编排（注入 IO，不碰网络） ───────────────────────

/**
 * 造一份内存版 IO 边界：下载表 / 解压 / 自检 / fs 全部可观察。
 * @param options - 文件树 / 下载表 / 解压与自检结果。
 * @returns `{ deps, log, fsState }`。
 */
function fakeInstallIo(options = {}) {
  const files = new Map()
  const dirs = new Set()
  const addParents = (absolutePath) => {
    const parts = absolutePath.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('/')
      if (parent !== '') dirs.add(parent)
    }
  }
  for (const path of options.files ?? []) {
    files.set(path, new Uint8Array())
    addParents(path)
  }
  const log = { fetches: [], extracts: [], selfChecks: [], removed: [], renamed: [], writes: [] }
  const bytesTable = options.archives ?? {}
  const checksumTable = options.checksums ?? {}

  const prefixMove = (from, to) => {
    for (const [path, value] of [...files]) {
      if (path === from || path.startsWith(`${from}/`)) {
        files.delete(path)
        files.set(`${to}${path.slice(from.length)}`, value)
      }
    }
    for (const dir of [...dirs]) {
      if (dir === from || dir.startsWith(`${from}/`)) {
        dirs.delete(dir)
        dirs.add(`${to}${dir.slice(from.length)}`)
      }
    }
  }

  const deps = {
    async fetchBytes(url, signal) {
      log.fetches.push(url)
      if (signal?.aborted === true) {
        const error = new Error('The operation was aborted')
        error.name = 'AbortError'
        throw error
      }
      const entry = bytesTable[url]
      if (entry === undefined) throw new Error('HTTP 404 Not Found')
      return entry
    },
    async fetchText(url, signal) {
      log.fetches.push(url)
      if (signal?.aborted === true) {
        const error = new Error('The operation was aborted')
        error.name = 'AbortError'
        throw error
      }
      const entry = checksumTable[url]
      if (entry === undefined) throw new Error('HTTP 404 Not Found')
      return entry
    },
    fs: {
      async exists(path) {
        return dirs.has(path) || files.has(path)
      },
      async listDir(path) {
        const prefix = `${path}/`
        const names = new Set()
        for (const candidate of [...dirs, ...files.keys()]) {
          if (!candidate.startsWith(prefix)) continue
          const first = candidate.slice(prefix.length).split('/')[0]
          if (first !== undefined && first !== '') names.add(first)
        }
        return [...names]
      },
      async mkdir(path) {
        dirs.add(path)
        addParents(path)
      },
      async writeFile(path, bytes) {
        log.writes.push(path)
        files.set(path, bytes)
        addParents(path)
      },
      async remove(path) {
        log.removed.push(path)
        for (const candidate of [...files.keys()]) {
          if (candidate === path || candidate.startsWith(`${path}/`)) files.delete(candidate)
        }
        for (const dir of [...dirs]) {
          if (dir === path || dir.startsWith(`${path}/`)) dirs.delete(dir)
        }
      },
      async rename(from, to) {
        log.renamed.push([from, to])
        prefixMove(from, to)
      },
    },
    async extract(input) {
      log.extracts.push({ archive: input.archive, destination: input.destination })
      if (options.extractFails === true) {
        return { ok: false, detail: 'unzip exited 2: cannot find zipfile directory' }
      }
      // 真实发行包带顶层 gradle-<version>/；两个平台都有 bin/gradle 与 bin/gradle.bat。
      const version = /gradle-(\d+(?:\.\d+)*)-bin\.zip$/u.exec(input.archive)?.[1] ?? '8.9'
      const home = `${input.destination}/gradle-${version}`
      dirs.add(`${home}/bin`)
      files.set(`${home}/bin/gradle`, new Uint8Array())
      files.set(`${home}/bin/gradle.bat`, new Uint8Array())
      return { ok: true }
    },
    async selfCheck(input) {
      log.selfChecks.push(input)
      if (options.selfCheck !== undefined) return options.selfCheck
      return { ok: true, version: options.selfCheckVersion ?? '8.9' }
    },
    now: () => 1_700_000_000_000,
  }
  return { deps, log, fsState: { files, dirs } }
}

/** 造一个「下载成功」的 deps（只用第一个镜像）。 */
function happyIo(options = {}) {
  const bytes = new Uint8Array([9, 8, 7])
  const mirror = gradleMirrors(DEFAULT_GRADLE_VERSION)[0]
  return fakeInstallIo({
    ...options,
    archives: { [mirror.archiveUrl]: bytes },
    checksums: { [mirror.checksumUrl]: sha256Of(bytes) },
  })
}

test('★ 下载成功：SHA-256 通过 → 解压 → 自检 → 原子换入；临时目录清掉', async () => {
  const { deps, log, fsState } = happyIo()
  const result = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: { JAVA_HOME: '/opt/jdk21' } },
    deps,
  )
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'download')
  assert.equal(result.skipped, undefined)
  assert.equal(result.version, '8.9')
  assert.equal(result.root, `${TOOLCHAIN_ROOT}/gradle/8.9`)
  assert.equal(result.executable, `${TOOLCHAIN_ROOT}/gradle/8.9/bin/gradle`)
  assert.equal(result.source, 'gradle-services')
  assert.match(result.sha256, /^[0-9a-f]{64}$/u)
  assert.equal(log.selfChecks.length, 1)
  assert.equal(log.selfChecks[0].env.JAVA_HOME, '/opt/jdk21', '自检必须用选定 JDK 的环境')
  assert.equal(
    log.extracts[0].destination,
    `${TOOLCHAIN_ROOT}/gradle/.install-8.9-1700000000000/home`,
  )
  assert.deepEqual(log.renamed[0], [
    `${TOOLCHAIN_ROOT}/gradle/.install-8.9-1700000000000/home/gradle-8.9`,
    `${TOOLCHAIN_ROOT}/gradle/8.9`,
  ])
  assert.equal(fsState.files.has(`${TOOLCHAIN_ROOT}/gradle/8.9/bin/gradle`), true)
  assert.ok(log.removed.some((path) => path.includes('/gradle/.install-8.9-')), '临时目录没有清理')
})

test('★ 幂等：已装 → 直接返回 skipped，一次网络请求都不发', async () => {
  const { deps, log } = fakeInstallIo({ files: [`${TOOLCHAIN_ROOT}/gradle/8.9/bin/gradle`] })
  const result = await installGradle({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, deps)
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'installed')
  assert.equal(result.skipped, true)
  assert.equal(log.fetches.length, 0)
  assert.equal(log.extracts.length, 0)
})

test('★ force：已装也重新下载覆盖（旧目录先改名到备份，成功后才删）', async () => {
  const home = `${TOOLCHAIN_ROOT}/gradle/8.9`
  const { deps, log } = happyIo({ files: [`${home}/bin/gradle`] })
  const result = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {}, options: { force: true } },
    deps,
  )
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'download')
  assert.ok(log.fetches.length > 0)
  assert.ok(
    log.renamed.some(([from, to]) => from === home && to.includes('.replace-')),
    '旧安装先改名到备份（不是先 remove）',
  )
  assert.ok(log.removed.some((path) => path.includes('.replace-')), '换入成功后备份要删掉')
  assert.equal(log.removed.includes(home), false, '覆盖过程中绝不能直接删正式目录')
})

test('★ 换入失败：旧安装原样保留（remove + rename 之间崩溃不会丢上一套）', async () => {
  const home = `${TOOLCHAIN_ROOT}/gradle/8.9`
  const io = happyIo({ files: [`${home}/bin/gradle`, `${home}/lib/gradle-launcher.jar`] })
  const originalRename = io.deps.fs.rename
  io.deps.fs.rename = async (from, to) => {
    if (from.includes('/gradle/.install-') && to === home) throw new Error('EXDEV: simulated rename failure')
    return originalRename(from, to)
  }
  const result = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {}, options: { force: true } },
    io.deps,
  )
  assert.equal(result.ok, false)
  assert.equal(result.stage, 'write')
  assert.equal(io.fsState.files.has(`${home}/bin/gradle`), true, '失败的换入不能把旧安装删掉')
  assert.equal(io.fsState.files.has(`${home}/lib/gradle-launcher.jar`), true)
  assert.ok(io.log.removed.some((path) => path.includes('/gradle/.install-8.9-')), '临时目录仍要清理')
})

test('★ 镜像回退：官方源 404 → 自动换 CDN；全部失败时列出试过的源', async () => {
  const bytes = new Uint8Array([1, 2, 3])
  const mirrors = gradleMirrors('8.9')
  const recovered = fakeInstallIo({
    archives: { [mirrors[1].archiveUrl]: bytes },
    checksums: { [mirrors[1].checksumUrl]: sha256Of(bytes) },
  })
  const result = await installGradle({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, recovered.deps)
  assert.equal(result.ok, true)
  assert.equal(result.source, 'gradle-downloads')
  assert.deepEqual(recovered.log.fetches.slice(0, 2), [mirrors[0].archiveUrl, mirrors[1].archiveUrl])

  const failed = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} },
    fakeInstallIo().deps,
  )
  assert.equal(failed.ok, false)
  assert.equal(failed.stage, 'http')
  assert.match(failed.reason, /Could not download the Gradle archive/u)
  assert.match(failed.reason, /Gradle \(services\.gradle\.org\) → Gradle CDN/u)
})

test('★ 校验失败：第一个源校验不过 → 换第二个；全部不过 → stage=checksum', async () => {
  const bytes = new Uint8Array([5, 5, 5])
  const mirrors = gradleMirrors('8.9')
  const recovered = fakeInstallIo({
    archives: { [mirrors[0].archiveUrl]: bytes, [mirrors[1].archiveUrl]: bytes },
    checksums: {
      [mirrors[0].checksumUrl]: 'c'.repeat(64),
      [mirrors[1].checksumUrl]: sha256Of(bytes),
    },
  })
  const result = await installGradle({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, recovered.deps)
  assert.equal(result.ok, true)
  assert.equal(result.source, 'gradle-downloads')

  const allBad = fakeInstallIo({
    archives: Object.fromEntries(mirrors.map((mirror) => [mirror.archiveUrl, bytes])),
    checksums: Object.fromEntries(mirrors.map((mirror) => [mirror.checksumUrl, 'd'.repeat(64)])),
  })
  const failed = await installGradle({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, allBad.deps)
  assert.equal(failed.ok, false)
  assert.equal(failed.stage, 'checksum')
  assert.match(failed.reason, /SHA-256 verification failed/u)
})

test('★ 解压失败 / 自检失败：不给出「已装」结论，临时目录清掉，正式目录不存在', async () => {
  const broken = happyIo({ extractFails: true })
  const extractFailed = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} },
    broken.deps,
  )
  assert.equal(extractFailed.ok, false)
  assert.equal(extractFailed.stage, 'extract')
  assert.ok(broken.log.removed.some((path) => path.includes('/gradle/.install-8.9-')))

  const unchecked = happyIo({ selfCheck: { ok: false, detail: 'exit 1: JAVA_HOME is not set' } })
  const selfCheckFailed = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} },
    unchecked.deps,
  )
  assert.equal(selfCheckFailed.ok, false)
  assert.equal(selfCheckFailed.stage, 'self-check')
  assert.match(selfCheckFailed.reason, /self-check/u)
  assert.ok(unchecked.log.removed.some((path) => path.includes('/gradle/.install-8.9-')))
  assert.equal(unchecked.fsState.files.has(`${TOOLCHAIN_ROOT}/gradle/8.9/bin/gradle`), false)
})

test('★ 取消：调用前已 abort / 下载中被 abort → cancelled，临时目录不残留', async () => {
  const before = new AbortController()
  before.abort()
  const early = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {}, signal: before.signal },
    fakeInstallIo().deps,
  )
  assert.equal(early.ok, false)
  assert.equal(early.cancelled, true)

  const controller = new AbortController()
  const { deps, log } = fakeInstallIo()
  const running = installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {}, signal: controller.signal },
    {
      ...deps,
      async fetchBytes(url, signal) {
        controller.abort()
        return deps.fetchBytes(url, signal)
      },
    },
  )
  const cancelled = await running
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.cancelled, true)
  assert.ok(log.removed.some((path) => path.includes('/gradle/.install-8.9-')))
})

test('★ 半成品清理：安装前清掉上次异常中断留下的 .install-* 临时目录', async () => {
  const stale = `${TOOLCHAIN_ROOT}/gradle/.install-8.0-1/home/bin/gradle`
  const io = happyIo({ files: [stale] })
  const result = await installGradle({ toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {} }, io.deps)
  assert.equal(result.ok, true)
  assert.ok(io.log.removed.includes(`${TOOLCHAIN_ROOT}/gradle/.install-8.0-1`), '陈旧的半成品目录没有被清理')
})

test('★ 9.x 走 installGradle：stage=plan，可读原因（不会静默降级到 8.9）', async () => {
  const result = await installGradle(
    { toolchainRoot: TOOLCHAIN_ROOT, platform: 'linux', env: {}, options: { version: '9.0' } },
    fakeInstallIo().deps,
  )
  assert.equal(result.ok, false)
  assert.equal(result.stage, 'plan')
  assert.match(result.reason, /8\.x/u)
})

// ───────────────────────────── 已装扫描 ─────────────────────────────

/** 假探测能力（路径集合）。 */
function fakeProbe(paths) {
  const set = new Set(paths)
  return {
    async exists(path) {
      if (set.has(path)) return true
      for (const candidate of set) if (candidate.startsWith(`${path}/`)) return true
      return false
    },
    async listDir(path) {
      const prefix = `${path}/`
      const names = new Set()
      for (const candidate of set) {
        if (!candidate.startsWith(prefix)) continue
        const first = candidate.slice(prefix.length).split('/')[0]
        if (first !== undefined && first !== '') names.add(first)
      }
      return [...names]
    },
  }
}

test('★ 已装扫描：只认 8.x 版本目录，按版本降序，.install 临时目录忽略', async () => {
  const installed = await locateInstalledGradles({
    toolchainRoot: TOOLCHAIN_ROOT,
    platform: 'linux',
    probe: fakeProbe([
      `${TOOLCHAIN_ROOT}/gradle/8.9/bin/gradle`,
      `${TOOLCHAIN_ROOT}/gradle/8.14.3/bin/gradle`,
      `${TOOLCHAIN_ROOT}/gradle/9.0/bin/gradle`,
      `${TOOLCHAIN_ROOT}/gradle/.install-8.9-1700000000000/home/bin/gradle`,
      `${TOOLCHAIN_ROOT}/gradle/not-a-version/bin/gradle`,
    ]),
  })
  assert.deepEqual(
    installed.map((entry) => entry.version),
    ['8.14.3', '8.9'],
  )
  assert.equal(installed[0].usable, true)
  assert.equal(installed[0].executable, `${TOOLCHAIN_ROOT}/gradle/8.14.3/bin/gradle`)
})

// ───────────────────────── IDE 域（IDE 配置票 03） ─────────────────────────

test('IDE 域：Gradle 工具链规格声明 Java 域（节内 order 30）', () => {
  const spec = specFor()
  assert.deepEqual(spec.domain, { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' })
  assert.equal(spec.sectionOrder, 30)
})
