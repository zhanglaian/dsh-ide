/**
 * **Java 产物声明与两种模式**（票 05；ADR-0032 / spec §5.1、§5.2、§5.4、§5.5）的单测。
 *
 * 这张文件专门钉「票 05 的验收」：
 *
 * 1. 声明：`server`（jdtls pin）+ `jdk`（Temurin 21 runtime）两件产物，旧
 *    `installPlan` 不再并存；每件的 `auto.install` 候选只来自 pin 清单。
 * 2. 自动模式：**投毒 env**（`JAVA_HOME=/bogus/17`、PATH 放个假 JDK）也不影响解析 ——
 *    启动的 java 只会是托管 JDK 的绝对路径；`java.configuration.runtimes` 只含
 *    托管 JDK；缺托管 JDK 时 `resolveServer` undefined + `inspect` 可读原因（带体积），
 *    装好后解析成功。
 * 3. 手动模式：JDK 17 路径解析成功且**没有**门槛文案；路径不存在也照旧解析（把
 *    `<路径>/bin/java` 交给子进程，失败消息里带这个路径）；`java.configuration.runtimes`
 *    只含用户 JDK。
 * 4. 旧安装根（`~/.dsh/dshIDE/jdtls/`、更早的 `language-services/`）继续被识别为
 *    `managed`（只读，不迁移）。
 *
 * 测试缝：fs 探测、产物设置端口都是注入的纯对象；不起真实进程、不读真实 `~/.dsh`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const lib = '../lib/language-service/'
const { JavaLanguageServiceHost } = await import(`${lib}host.js`)
const { configDirNames } = await import(`${lib}locate.js`)
const { JDTLS_PIN } = await import(`${lib}manifest.js`)
const { TEMURIN_JDK_PIN, temurinRuntimeRootOf } = await import(`${lib}temurin.js`)

/** 当前平台会让 `configDirNames()` 选中的第一个目录名（造 jdtls 夹具用）。 */
const PLATFORM_CONFIG = configDirNames(process.platform)[0]

/** 托管 JDK 的版本目录（与 pin 同源）。 */
const MANAGED_JDK_ROOT = temurinRuntimeRootOf('/runtimes')

/** 投毒环境：机器上有「另一个 JDK」且 PATH 里放着假 JDK —— 自动模式必须完全忽略它。 */
const POISONED_ENV = Object.freeze({
  JAVA_HOME: '/bogus/jdk17',
  PATH: '/bogus/jdk17/bin:/usr/bin:/bin',
  JDK_HOME: '/bogus/jdk17',
})

/**
 * 内存假 fs（`ProbeFs`）：目录集合 + 文件文本。
 *
 * @param {{dirs?: readonly string[], files?: Readonly<Record<string, string>>}} [input] - 初始内容。
 * @returns {object} 探测能力。
 */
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
    dirs,
    files,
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

/**
 * 造一套「托管 jdtls + 托管 JDK」的假 fs。
 *
 * @param {{jdtls?: boolean, jdk?: boolean, extraDirs?: readonly string[], extraFiles?: object}} [options] -
 *   `false` = 那一件没装；`extra*` 追加（模拟用户手工装的东西）。
 * @returns {object} 假 fs。
 */
function managedFixture(options = {}) {
  const dirs = []
  const files = {}
  if (options.jdtls !== false) {
    const root = `/cache/${JDTLS_PIN.version}`
    dirs.push(root, `${root}/plugins`, `${root}/${PLATFORM_CONFIG}`)
    files[`${root}/plugins/org.eclipse.equinox.launcher_1.7.901.v20250601.jar`] = ''
  }
  if (options.jdk !== false) {
    dirs.push(MANAGED_JDK_ROOT, `${MANAGED_JDK_ROOT}/bin`)
    files[`${MANAGED_JDK_ROOT}/release`] = 'JAVA_VERSION="21.0.13.1"\n'
    files[`${MANAGED_JDK_ROOT}/bin/java`] = ''
  }
  return probeFsOf({
    dirs: [...dirs, ...(options.extraDirs ?? [])],
    files: { ...files, ...(options.extraFiles ?? {}) },
  })
}

/**
 * 假的产物设置端口（结构与 runs 的 `LanguageServiceSettingsPort` 一致）。
 *
 * @param {Readonly<Record<string, 'auto' | 'manual'>>} [modes] - 每件产物的模式。
 * @param {Readonly<Record<string, string>>} [paths] - 每件产物的手动路径。
 * @returns {object} 端口。
 */
function artifactPort(modes = {}, paths = {}) {
  return {
    effective: async () => ({
      path: { value: '', source: 'builtin' },
      version: { value: '', source: 'builtin' },
      installPolicy: { value: 'auto', source: 'builtin' },
      trace: { value: 'off', source: 'builtin' },
    }),
    artifact: async (serviceId, root, artifactId) => ({
      mode: { value: modes[artifactId] ?? 'auto', source: modes[artifactId] === undefined ? 'builtin' : 'global' },
      path: { value: paths[artifactId] ?? '', source: paths[artifactId] === undefined ? 'builtin' : 'global' },
    }),
  }
}

/**
 * 造宿主（适配器 + 注入的 fs / 产物设置端口）。
 *
 * @param {{fs?: object, modes?: object, paths?: object, settings?: object}} [options] - 注入项。
 * @returns {object} 宿主。
 */
function makeHost(options = {}) {
  const settings = { enabled: true, path: '', maxHeapMb: 1024, downloadUrl: '', sha256: '', ...(options.settings ?? {}) }
  const host = new JavaLanguageServiceHost({
    fs: () => options.fs ?? managedFixture(),
    settings,
    artifactSettings: () => artifactPort(options.modes ?? {}, options.paths ?? {}),
    // 投毒环境：自动模式如果还读 env 就会选到 /bogus/jdk17（v2 适配器不读 env）。
    buildSettingsFor: async () =>
      options.buildSettings ?? { mavenUserSettings: '/home/me/.m2/settings.xml' },
    paths: { cacheRoot: () => '/cache', runtimesRoot: () => '/runtimes', dataDirOf: () => '/data' },
  })
  return host
}

/** 从 initialize 载荷里取 jdtls settings 树。 */
function jdtlsSettingsOf(spec) {
  return spec.initializationOptions.settings.java
}

// ─────────────────────────── 声明 ───────────────────────────

test('★ 声明：server(jdtls) + jdk(Temurin) 两件产物；旧 installPlan 不再并存', () => {
  const definition = makeHost().definition()
  assert.equal(definition.installPlan, undefined, '票 05 起不得再写旧 installPlan')
  assert.ok(Array.isArray(definition.artifacts))
  assert.equal(definition.artifacts.length, 2, 'Java 恰好两件产物：服务本体 + JDK 运行时')

  const server = definition.artifacts.find((artifact) => artifact.id === 'server')
  const jdk = definition.artifacts.find((artifact) => artifact.id === 'jdk')
  assert.ok(server !== undefined, '缺 server 产物')
  assert.ok(jdk !== undefined, '缺 jdk 运行时产物')
  assert.equal(server.role, 'server')
  assert.equal(server.auto.kind, 'managed')
  assert.equal(server.labelKey, 'languageService.java.artifact.server.label')
  assert.equal(server.minVersion, '21', 'minVersion 只做文档/提示（出处：jdtls osgi.ee）')
  assert.equal(jdk.role, 'runtime')
  assert.equal(jdk.auto.kind, 'managed')
  assert.equal(jdk.labelKey, 'languageService.java.artifact.jdk.label')
  assert.equal(jdk.minVersion, undefined, 'JDK 产物本身没有门槛文案')
})

test('★ 候选：server 固定用 jdtls pin；jdk 由 probe 平台/架构选 Temurin', async () => {
  const definition = makeHost().definition()
  const server = definition.artifacts.find((artifact) => artifact.id === 'server')
  const jdk = definition.artifacts.find((artifact) => artifact.id === 'jdk')
  assert.ok(server !== undefined && server.auto.kind === 'managed' && server.auto.install.kind === 'artifact')
  assert.ok(jdk !== undefined && jdk.auto.kind === 'managed' && jdk.auto.install.kind === 'artifact')

  const serverCandidates = await server.auto.install.candidates({
    root: '/w',
    env: POISONED_ENV,
    platform: 'linux',
    arch: 'x64',
  })
  assert.equal(serverCandidates.length, 1)
  assert.equal(serverCandidates[0].version, JDTLS_PIN.version)
  assert.equal(serverCandidates[0].url, JDTLS_PIN.url)
  assert.equal(serverCandidates[0].sha256, JDTLS_PIN.sha256)
  assert.equal(serverCandidates[0].requires, undefined, 'JDK 门槛语义已退役')
  assert.ok(!('stripComponents' in serverCandidates[0]), 'jdtls 归档没有打头目录')

  const jdkCandidates = await jdk.auto.install.candidates({ root: '/w', env: POISONED_ENV, platform: 'win32', arch: 'x64' })
  assert.equal(jdkCandidates.length, 1)
  assert.equal(jdkCandidates[0].version, TEMURIN_JDK_PIN.version)
  assert.equal(jdkCandidates[0].archive, 'zip')
  assert.equal(jdkCandidates[0].stripComponents, 1)
  // 许可 = pin 元数据（Adoptium 的 Temurin 21 构建）；安装器把它写进 runtime.json。
  assert.equal(jdkCandidates[0].license, 'GPL-2.0 WITH Classpath-exception-2.0')

  // 关掉服务时两件都不该被自动安装（核心只认 requires）。
  const disabled = makeHost({ settings: { enabled: false } }).definition()
  const disabledServer = disabled.artifacts.find((artifact) => artifact.id === 'server')
  const disabledJdk = disabled.artifacts.find((artifact) => artifact.id === 'jdk')
  const offServer = await disabledServer.auto.install.candidates({ root: '', env: {}, platform: 'linux', arch: 'x64' })
  const offJdk = await disabledJdk.auto.install.candidates({ root: '', env: {}, platform: 'linux', arch: 'x64' })
  assert.match(offServer[0].requires, /disabled/u)
  assert.match(offJdk[0].requires, /disabled/u)
})

// ─────────────────────────── 自动模式 ───────────────────────────

test('★ 自动模式投毒 env：JAVA_HOME/PATH 指向 17 也不影响，仍只用托管 JDK', async () => {
  const host = makeHost({ fs: managedFixture() })
  const spec = await host.definition().resolveServer({ root: '/w', env: POISONED_ENV })
  assert.ok(spec !== undefined, '自动模式应能用托管 jdtls + 托管 JDK 解析成功')
  assert.equal(spec.command, `${MANAGED_JDK_ROOT}/bin/java`, '启动的 java 必须来自托管 JDK')
  assert.equal(spec.env, undefined, 'JAVA_HOME 不写入子进程 env')

  const java = jdtlsSettingsOf(spec)
  assert.equal(java['jdt.ls.java.home'], MANAGED_JDK_ROOT, 'jdtls 的 JDK home 也只来自托管产物')
  assert.deepEqual(
    java.configuration.runtimes,
    [{ name: 'JavaSE-21', path: MANAGED_JDK_ROOT, default: true }],
    '自动模式 java.configuration.runtimes 只含托管 JDK',
  )

  // 服务级 inspect 同样只看产物。
  const inspection = await host.definition().inspect({ root: '/w', env: POISONED_ENV })
  assert.equal(inspection.available, true)
  assert.equal(inspection.source, 'global')

  // settingsFor（workspace/configuration 应答）也不读 env。
  const settings = await host.definition().settingsFor('/w', POISONED_ENV)
  assert.equal(settings.java['jdt.ls.java.home'], MANAGED_JDK_ROOT)
  assert.deepEqual(settings.java.configuration.runtimes, [
    { name: 'JavaSE-21', path: MANAGED_JDK_ROOT, default: true },
  ])

})

test('★ 自动模式：只有托管 jdtls、缺 JDK → resolveServer undefined + inspect 可读原因；装好 JDK 后解析成功', async () => {
  const withoutJdk = managedFixture({ jdk: false })
  const host = makeHost({ fs: withoutJdk })
  const context = { root: '/w', env: POISONED_ENV }

  assert.equal(await host.definition().resolveServer(context), undefined, '缺 JDK 时不该解析出启动规格（核心会装它）')
  const inspection = await host.definition().inspect(context)
  assert.equal(inspection.available, false)
  assert.match(inspection.reason, /JDK/u)
  assert.match(
    inspection.reason,
    /\bMB\b/u,
    'reason 要带下载体积（只有 pin 知道体积时才写；不知道的不编数字）',
  )
  // 体积口径 = shared 的唯一格式化实现（十进制 SI，与生成文档表一致）。
  assert.ok(
    inspection.reason.includes('207.9 MB') || inspection.reason.includes('206.0 MB') ||
      inspection.reason.includes('205.4 MB') || inspection.reason.includes('194.0 MB') ||
      inspection.reason.includes('199.8 MB'),
    `体积要按 pin 的真实 sizeBytes 显示（十进制 MB），实际：${inspection.reason}`,
  )
  assert.doesNotMatch(inspection.reason, /about 190 MB/u, '不得回退到编出来的「约 190 MB」')
  assert.match(inspection.hint, /JDK artifact|manual/u)

  // 服务本体产物本身可用、JDK 产物不可用：自动执行器缺哪件装哪件。
  const definition = host.definition()
  const server = definition.artifacts.find((artifact) => artifact.id === 'server')
  const jdk = definition.artifacts.find((artifact) => artifact.id === 'jdk')
  const serverFact = await server.inspect(context)
  const jdkFact = await jdk.inspect(context)
  assert.equal(serverFact.available, true)
  assert.equal(serverFact.source, 'managed')
  assert.equal(jdkFact.available, false)
  assert.equal(jdkFact.source, 'missing')

  // 「装好 JDK」= 托管版本目录出现 bin/java + release。
  withoutJdk.dirs.add(MANAGED_JDK_ROOT)
  withoutJdk.dirs.add(`${MANAGED_JDK_ROOT}/bin`)
  withoutJdk.files.set(`${MANAGED_JDK_ROOT}/release`, 'JAVA_VERSION="21.0.13.1"\n')
  withoutJdk.files.set(`${MANAGED_JDK_ROOT}/bin/java`, '')
  const spec = await host.definition().resolveServer(context)
  assert.ok(spec !== undefined, '装好托管 JDK 后应解析成功')
  assert.equal(spec.command, `${MANAGED_JDK_ROOT}/bin/java`)
})

test('★ 自动模式：macOS bundle 布局（<version>/Contents/Home/bin/java）也认作托管 JDK', async () => {
  // 真实网络 E2E（2026-12-09）在 macOS 上抓到：Temurin 归档剥掉顶层目录后是
  // `<version>/Contents/Home/…`，只按 `<version>/bin/java` 判定会把装好的 JDK 判成没装。
  const fixture = managedFixture({ jdk: false })
  const bundle = `${MANAGED_JDK_ROOT}/Contents/Home`
  fixture.dirs.add(MANAGED_JDK_ROOT)
  fixture.dirs.add(`${MANAGED_JDK_ROOT}/Contents`)
  fixture.dirs.add(bundle)
  fixture.dirs.add(`${bundle}/bin`)
  fixture.files.set(`${bundle}/release`, 'JAVA_VERSION="21.0.13.1"\n')
  fixture.files.set(`${bundle}/bin/java`, '')
  const host = makeHost({ fs: fixture })
  const context = { root: '/w', env: POISONED_ENV }

  const definition = host.definition()
  const jdk = definition.artifacts.find((artifact) => artifact.id === 'jdk')
  const fact = await jdk.inspect(context)
  assert.equal(fact.available, true, 'macOS bundle 布局必须被认作可用')
  assert.equal(fact.source, 'managed')
  assert.equal(fact.path, bundle, 'JDK home 应是 <version>/Contents/Home')
  assert.equal(fact.version, '21.0.13.1')

  const spec = await definition.resolveServer(context)
  assert.ok(spec !== undefined, 'macOS 托管 JDK 应解析出启动规格')
  assert.equal(spec.command, `${bundle}/bin/java`)
})

// ─────────────────────────── 手动模式 ───────────────────────────

test('★ 手动 JDK 17：解析成功、没有门槛文案；runtimes 只含用户 JDK（托管那份不出现）', async () => {
  const manualJdk = '/home/me/jdks/temurin-17'
  const host = makeHost({
    fs: managedFixture({
      extraDirs: [manualJdk, `${manualJdk}/bin`],
      extraFiles: {
        [`${manualJdk}/release`]: 'JAVA_VERSION="17.0.11"\n',
        [`${manualJdk}/bin/java`]: '',
      },
    }),
    modes: { jdk: 'manual' },
    paths: { jdk: manualJdk },
  })
  const context = { root: '/w', env: POISONED_ENV }
  const spec = await host.definition().resolveServer(context)
  assert.ok(spec !== undefined, '手动模式不拦低版本 JDK（责任自负，服务自己失败）')
  assert.equal(spec.command, `${manualJdk}/bin/java`)
  const java = jdtlsSettingsOf(spec)
  assert.equal(java['jdt.ls.java.home'], manualJdk)
  assert.deepEqual(java.configuration.runtimes, [{ name: 'JavaSE-17', path: manualJdk, default: true }], '手动模式只含用户 JDK')

  // 「没有门槛文案」：解析结果与检测结果里都不许出现「需要 JDK 21 / too old」。
  const inspection = await host.definition().inspect(context)
  assert.equal(inspection.available, true)
  // 服务级 source 描述的是**服务本体**的来源（自动 = 托管新根），不是 JDK 行的来源。
  assert.equal(inspection.source, 'global')
  const text = JSON.stringify({ spec, inspection })
  assert.doesNotMatch(text, /needs JDK|JDK 21\+|too old|jdk-too-old/iu, '手动模式不得出现门槛话术')
  // jdk 产物事实：configured + 读得到版本（只是信息，不参与判断）。
  const jdk = host.definition().artifacts.find((artifact) => artifact.id === 'jdk')
  const fact = await jdk.inspect(context)
  assert.equal(fact.available, true)
  assert.equal(fact.source, 'configured')
  assert.equal(fact.path, manualJdk)
  assert.equal(fact.version, '17.0.11')
})

test('★ 手动 JDK 路径不存在：照旧解析（零校验），命令就是 <路径>/bin/java —— 失败消息会带这个路径', async () => {
  const missingJdk = '/home/me/jdks/does-not-exist'
  const host = makeHost({
    fs: managedFixture(),
    modes: { jdk: 'manual' },
    paths: { jdk: missingJdk },
  })
  const context = { root: '/w', env: POISONED_ENV }
  const spec = await host.definition().resolveServer(context)
  assert.ok(spec !== undefined, '手动模式不检查 bin/java 是否存在（坏路径交给子进程失败）')
  assert.equal(spec.command, `${missingJdk}/bin/java`, '子进程会报 spawn <这个路径> ENOENT —— 失败消息因此带路径')
  // 空路径 = 未给出 = 该件不可用（不是「去装托管」）。
  const empty = makeHost({ fs: managedFixture(), modes: { jdk: 'manual' } })
  const jdk = empty.definition().artifacts.find((artifact) => artifact.id === 'jdk')
  const fact = await jdk.inspect({ root: '/w', env: POISONED_ENV })
  assert.equal(fact.available, false)
  assert.equal(fact.source, 'missing')
  assert.match(fact.reason, /no JDK path is configured/u)
})

test('★ 手动服务本体：只认配置路径；坏路径的可读原因带路径', async () => {
  const manualJdtls = '/home/me/tools/jdtls'
  const host = makeHost({
    fs: managedFixture({
      extraDirs: [
        manualJdtls,
        `${manualJdtls}/plugins`,
        `${manualJdtls}/${PLATFORM_CONFIG}`,
      ],
      extraFiles: { [`${manualJdtls}/plugins/org.eclipse.equinox.launcher_1.7.0.jar`]: '' },
    }),
    modes: { server: 'manual' },
    paths: { server: manualJdtls },
  })
  const context = { root: '/w', env: POISONED_ENV }
  const spec = await host.definition().resolveServer(context)
  assert.ok(spec !== undefined)
  assert.ok(spec.args.includes('-jar'))
  assert.ok(spec.args.join(' ').includes(manualJdtls), '启动的是配置路径里的 jdtls')

  const broken = makeHost({
    fs: managedFixture(),
    modes: { server: 'manual' },
    paths: { server: '/home/me/tools/not-jdtls' },
  })
  const server = broken.definition().artifacts.find((artifact) => artifact.id === 'server')
  const fact = await server.inspect(context)
  assert.equal(fact.available, false)
  assert.equal(fact.source, 'configured')
  assert.match(fact.reason, /\/home\/me\/tools\/not-jdtls/u, '失败原因要带用户填的路径')
  assert.equal(await broken.definition().resolveServer(context), undefined)
})

// ─────────────────────────── 旧安装根 ───────────────────────────

test('★ 旧安装根：jdtls/ 与 language-services/ 都继续被识别为 managed（只读）', async () => {
  const originalHome = process.env.HOME
  const home = '/home/legacy-user'
  process.env.HOME = home
  try {
    const legacyJdtls = `${home}/.dsh/dshIDE/jdtls/1.40.0-202506141234`
    const legacyTools = `${home}/.dsh/dshIDE/language-services/1.39.0-202501010000`
    for (const root of [legacyJdtls, legacyTools]) {
      const fs = managedFixture({
        jdtls: false,
        extraDirs: [root, `${root}/plugins`, `${root}/${PLATFORM_CONFIG}`],
        extraFiles: { [`${root}/plugins/org.eclipse.equinox.launcher_1.7.0.jar`]: '' },
      })
      const host = makeHost({ fs, settings: { path: '' } })
      // cacheRoot 注入成 /cache（没有托管安装），所以命中只能来自旧根。
      const definition = host.definition()
      const server = definition.artifacts.find((artifact) => artifact.id === 'server')
      const fact = await server.inspect({ root: '', env: POISONED_ENV })
      assert.equal(fact.available, true, `${root} 应被识别为可用`)
      assert.equal(fact.source, 'managed', '旧安装根也是 managed（不迁移、不删除）')
      assert.equal(fact.reason, 'legacy install root')
    }
  } finally {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
  }
})

// ─────────────────────────── 设置事实与安装候选 ───────────────────────────

test('★ 构建工具设置只带 mavenUserSettings；jdkHome 不再来自 env / 全局 JDK 配置', async () => {
  const host = makeHost({
    fs: managedFixture(),
    buildSettings: { mavenUserSettings: '/home/me/.m2/settings.xml', javaTarget: { major: 8 } },
  })
  const spec = await host.definition().resolveServer({ root: '/w', env: POISONED_ENV })
  assert.ok(spec !== undefined)
  assert.equal(spec.command, `${MANAGED_JDK_ROOT}/bin/java`, '旧宿主推来的 jdkPath 不得参与选择')
  const java = jdtlsSettingsOf(spec)
  assert.equal(java.configuration.maven.userSettings, '/home/me/.m2/settings.xml')
  assert.deepEqual(java.configuration.runtimes, [{ name: 'JavaSE-21', path: MANAGED_JDK_ROOT, default: true }])
})

test('★ 服务本体安装候选：固定 pin；内网镜像覆盖只换 URL/哈希；版本不变', async () => {
  const host = makeHost({
    fs: managedFixture(),
    settings: { downloadUrl: 'https://mirror.example.invalid/jdtls.tar.gz', sha256: 'f'.repeat(64) },
  })
  const server = host.definition().artifacts.find((artifact) => artifact.id === 'server')
  const candidates = await server.auto.install.candidates({
    root: '/w',
    env: POISONED_ENV,
    platform: process.platform,
    arch: process.arch,
  })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].version, JDTLS_PIN.version, '覆盖来源不改版本')
  assert.equal(candidates[0].url, 'https://mirror.example.invalid/jdtls.tar.gz')
  assert.equal(candidates[0].sha256, 'f'.repeat(64))
})
