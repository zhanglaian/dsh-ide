/**
 * **Java 语言服务适配器 + 过渡兼容层**的单测（0.7 票 03）。
 *
 * 覆盖三类：
 *
 * 1. **jdtls 事实层**（从 core 迁来的纯函数）：定位、argv、initialize 设置、
 *    类文件 URI/应答、失败分类（jdk-too-old / OOM / stale-index）、pin 与安装候选；
 *    JDK 版本读取工具只服务产物 inspect / settings 事实（票 05 起没有门槛语义）；
 * 2. **适配器**（`LanguageServiceDefinition`）：`resolveServer` / `settingsFor` /
 *    `inspect` 的前置条件、产物事实与不可用形态（产物声明本身的验收见
 *    `test/java-artifacts.test.mjs`）；
 * 3. **兼容层**（旧 `java*` 端点的同源实现）：状态/位置/大纲/工作区符号/hover/
 *    诊断映射、类文件源码与结构兜底、坏索引隔离重建一次、安装跳过/参数错误。
 *
 * 测试缝：fs 探测与通用管理器门面都是注入的（纯对象），不起真实进程；真实 stdio
 * 的端到端与 `java*` ↔ `languageService*` 对照在 `dsh-ide-runs` 的
 * `test/language-service-compat.test.mjs`（同一个假 LSP server 缝）。
 */
import assert from 'node:assert/strict'
import { readdir, mkdir, mkdtemp, stat, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const lib = '../lib/language-service/'
const {
  JDT_EXTENDED_CLIENT_CAPABILITIES,
  JAVA_CLASS_FILE_CONTENTS_METHOD,
  LSP_TEXT_DOCUMENT_CONTENT_METHOD,
  classFileContentsMethodsOf,
  classFileSourceOf,
  classTargetFieldsOf,
  declaresClassFileContentsSupport,
  textOfClassFileResult,
} = await import(`${lib}class-file.js`)
const {
  classifyJdtlsExit,
  eclipseLogPathOf,
  hasBuildshipActivationDeadlock,
  indexBackupPath,
  parseEclipseLog,
} = await import(`${lib}failure.js`)
const {
  JDTLS_IMPORT_EXCLUSIONS,
  jdtlsImportExclusions,
  configDirNames,
  javaExecutableIn,
  javaMajorOf,
  jdtlsArgv,
  jdtlsCacheRoot,
  jdtlsDataDirOf,
  jdtlsLegacyRoot,
  jdtlsSettings,
  jdkHomeOf,
  languageServicesLegacyRoot,
  locateJdtls,
  pickLauncherJar,
} = await import(`${lib}locate.js`)
const { JAVA_SERVICE_DEFAULTS, JavaLanguageServiceHost } = await import(`${lib}host.js`)
const { JDTLS_PIN } = await import(`${lib}manifest.js`)
const { TEMURIN_JDK_PIN } = await import(`${lib}temurin.js`)

// ─────────────────────────── 夹具 ───────────────────────────

/**
 * 内存假 fs（`ProbeFs`）：目录集合 + 文件文本。
 *
 * @param {{dirs?: readonly string[], files?: Readonly<Record<string, string>>}} input - 初始内容。
 * @returns {object} 探测能力 + 可继续添加内容的入口。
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

/** 当前平台会让 `configDirNames()` 选中的第一个目录名（造 fixture 用）。 */
const PLATFORM_CONFIG = configDirNames(process.platform)[0]

/**
 * 造一套可用的 jdtls 安装 + JDK 的假 fs。
 *
 * @param {{jdkVersion?: string}} [options] - JDK `release` 里的版本（默认 21.0.12）。
 * @returns {object} 假 fs。
 */
function jdtlsFixture(options = {}) {
  const launcher = 'org.eclipse.equinox.launcher_1.7.901.v20250601.jar'
  return probeFsOf({
    dirs: ['/opt/jdtls', '/opt/jdtls/plugins', `/opt/jdtls/${PLATFORM_CONFIG}`, '/opt/jdk21'],
    files: {
      [`/opt/jdtls/plugins/${launcher}`]: '',
      '/opt/jdk21/release': `JAVA_VERSION="${options.jdkVersion ?? '21.0.12'}"\n`,
      '/opt/jdk21/bin/java': '',
    },
  })
}

/** Java 能力位矩阵（ready 状态用；0.8 票 06 起含 completion —— jdtls 握手有 completionProvider）。 */
const READY_CAPABILITIES = Object.freeze({
  definition: true,
  declaration: true,
  typeDefinition: true,
  references: true,
  implementation: true,
  hover: true,
  completion: true,
  documentSymbols: true,
  workspaceSymbols: true,
  diagnostics: true,
  rename: true,
})

/**
 * 造一个通用语言服务门面假实现（只实现兼容层用到的方法）。
 *
 * @param {{status?: object, overrides?: object}} [options] - 初始状态/方法覆盖。
 * @returns {object} 门面 + `calls` 记录。
 */
function fakeManager(options = {}) {
  const root = '/w'
  const calls = { request: [], restart: [], definition: 0, sync: 0, close: 0, workspaceSymbols: 0 }
  /** 默认 ready 状态。 */
  const readyStatus = options.status ?? {
    phase: 'ready',
    serviceId: 'java',
    languageIds: ['java'],
    root,
    version: '1.54.0',
    message: 'ready',
    capabilities: READY_CAPABILITIES,
    progress: { percent: 42 },
  }
  const manager = {
    calls,
    statuses: async () => ({ ok: true, value: [readyStatus] }),
    roots: () => [root],
    sync: async () => {
      calls.sync += 1
      return { ok: true, value: { ...readyStatus, phase: 'ready' } }
    },
    close: async () => ({ ok: true, value: true }),
    definition: async () => {
      calls.definition += 1
      return { ok: true, value: [{ uri: 'file:///w/src/A.java', path: 'src/A.java', line: 1, character: 2 }] }
    },
    declaration: async () => ({
      ok: true,
      value: [
        { uri: 'file:///w/src/B.java', path: 'src/B.java', line: 3, character: 4 },
        { uri: 'jdt://contents/java.base/java.lang/String.class', line: 0, character: 0 },
      ],
    }),
    typeDefinition: async () => ({ ok: true, value: [{ uri: 'file:///w/src/C.java', path: 'src/C.java', line: 5, character: 6 }] }),
    references: async () => ({ ok: true, value: [{ uri: 'file:///w/src/D.java', path: 'src/D.java', line: 7, character: 8 }] }),
    implementation: async () => ({ ok: true, value: [{ uri: 'file:///w/src/E.java', path: 'src/E.java', line: 9, character: 10 }] }),
    hover: async () => ({ ok: true, value: 'String java.lang.String' }),
    documentSymbols: async () => ({
      ok: true,
      value: [{ name: 'String', kind: 5, line: 0, character: 0, depth: 0 }],
    }),
    workspaceSymbols: async (rootArg, query, opts) => {
      calls.workspaceSymbols += 1
      const symbols = [
        { name: 'String', kind: 5, uri: 'file:///w/src/String.java', path: 'src/String.java', line: 0, character: 0 },
        { name: 'StringBuilder', kind: 5, uri: 'file:///w/src/StringBuilder.java', path: 'src/StringBuilder.java', line: 1, character: 0 },
      ]
      const limit = opts?.limit
      const sliced = limit === undefined ? symbols : symbols.slice(0, limit)
      return { ok: true, value: { symbols: sliced, truncated: sliced.length < symbols.length } }
    },
    diagnostics: async () => ({
      ok: true,
      value: [
        { path: 'src/A.java', line: 1, character: 2, severity: 'error', message: 'cannot find symbol', source: 'javac' },
      ],
    }),
    restart: async (rootArg, serviceId) => {
      calls.restart.push({ root: rootArg, serviceId })
      return { ok: true, value: [] }
    },
    inspect: async () => ({ ok: true, value: { available: true, version: '1.54.0', source: 'cache' } }),
    serverCapabilities: async () => ({ ok: true, value: {} }),
    request: async (rootArg, serviceId, method, params, opts) => {
      calls.request.push({ method, params })
      return { ok: true, value: { ok: true, result: 'class String {}' } }
    },
    pathOf: (rootArg, uri) =>
      uri.startsWith(`file://${rootArg}/`) ? uri.slice(`file://${rootArg}/`.length) : undefined,
  }
  Object.assign(manager, options.overrides ?? {})
  return { manager, calls, readyStatus }
}

/**
 * 造宿主（适配器 + 兼容层）。
 *
 * @param {{manager?: object, settings?: object, paths?: object, fs?: object, env?: object, buildSettings?: object}} [options] - 注入项。
 * @returns {object} 宿主。
 */
function makeHost(options = {}) {
  const settings = { ...JAVA_SERVICE_DEFAULTS, enabled: true, ...(options.settings ?? {}) }
  /*
   * 产物设置端口（票 05）：默认给「手动模式 + 标准夹具路径」，让本文件里大量
   * 「给一套 jdtls/JDK 夹具 → 解析」的老用例继续走适配器的真实解析路径；需要
   * 自动模式的用例显式传 `artifactModes: {}`。
   */
  const modes = options.artifactModes ?? { server: 'manual', jdk: 'manual' }
  const artifactPaths =
    options.artifactPaths ?? { server: '/opt/jdtls', jdk: '/opt/jdk21' }
  const artifactSettings =
    options.artifactSettings ??
    (() => ({
      effective: async () => ({
        path: { value: '', source: 'builtin' },
        version: { value: '', source: 'builtin' },
        installPolicy: { value: 'auto', source: 'builtin' },
        trace: { value: 'off', source: 'builtin' },
      }),
      artifact: async (serviceId, root, artifactId) => ({
        mode: { value: modes[artifactId] ?? 'auto', source: 'global' },
        path: { value: artifactPaths[artifactId] ?? '', source: 'global' },
      }),
    }))
  const host = new JavaLanguageServiceHost({
    fs: options.fs === undefined ? undefined : () => options.fs,
    settings,
    artifactSettings,
    buildSettingsFor: async () => options.buildSettings,
    ...(options.paths === undefined ? {} : { paths: options.paths }),
  })
  return host
}

// ─────────────────────────── jdtls 事实层 ───────────────────────────

test('launcher jar：取版本号最大的那个（升级残留不能挑错）', () => {
  const picked = pickLauncherJar([
    'org.eclipse.equinox.launcher_1.6.900.v20240614.jar',
    'org.eclipse.equinox.launcher_1.7.901.v20250601.jar',
    'org.eclipse.jdt.ls.core_1.2.0.jar',
  ])
  assert.equal(picked, 'org.eclipse.equinox.launcher_1.7.901.v20250601.jar')
  assert.equal(pickLauncherJar(['org.eclipse.jdt.ls.core.jar']), undefined)
})

test('config 目录名按平台给（macOS 新发行版分 arm64）', () => {
  assert.deepEqual(configDirNames('win32'), ['config_win'])
  assert.deepEqual(configDirNames('linux'), ['config_linux'])
  assert.equal(configDirNames('darwin')[0], 'config_mac_arm64')
})

test('★ 启动 argv：Equinox 必需参数一个都不能少，输出编码钉成 UTF-8', () => {
  const argv = jdtlsArgv({
    javaPath: '/opt/jdk21/bin/java',
    location: { root: '/opt/jdtls', launcherJar: '/opt/jdtls/plugins/l.jar', configDir: '/opt/jdtls/config_linux' },
    dataDir: '/home/me/.dsh/dshIDE/cache/jdtls/ws_1',
  })
  const text = argv.join(' ')
  for (const flag of [
    '-Declipse.application=org.eclipse.jdt.ls.core.id1',
    '-Declipse.product=org.eclipse.jdt.ls.core.product',
    '-Dosgi.bundles.defaultStartLevel=4',
    '--add-modules=ALL-SYSTEM',
    '--add-opens java.base/java.util=ALL-UNNAMED',
    '--add-opens java.base/java.lang=ALL-UNNAMED',
    '-Dstdout.encoding=UTF-8',
    '-Dstderr.encoding=UTF-8',
    '-Dsun.stdout.encoding=UTF-8',
    '-Dsun.stderr.encoding=UTF-8',
    '-Xmx1024m',
    '-data /home/me/.dsh/dshIDE/cache/jdtls/ws_1',
  ]) {
    assert.ok(text.includes(flag), `argv 里缺 ${flag}`)
  }
  // 故意不设 -Dfile.encoding：那会改 jdtls 读写源码的默认编码
  assert.ok(!text.includes('-Dfile.encoding'))
  assert.ok(text.includes('-Xmx2048m') === false)
  const custom = jdtlsArgv({
    javaPath: 'java',
    location: { root: '/opt/jdtls', launcherJar: '/l.jar', configDir: '/cfg' },
    dataDir: '/d',
    maxHeapMb: 4096,
  })
  assert.ok(custom.join(' ').includes('-Xmx4096m'))
  const withAgent = jdtlsArgv({
    javaPath: 'java',
    location: { root: '/opt/jdtls', launcherJar: '/l.jar', configDir: '/cfg' },
    dataDir: '/d',
    javaAgents: ['/m2/lombok-1.18.42.jar', ''],
  })
  const agentAt = withAgent.indexOf('-javaagent:/m2/lombok-1.18.42.jar')
  assert.ok(agentAt >= 0, 'javaagent 没进 jdtls argv')
  assert.ok(agentAt < withAgent.indexOf('-jar'), '-javaagent 必须在 -jar 之前（JVM 才认）')
  assert.equal(withAgent.filter((arg) => arg.startsWith('-javaagent:')).length, 1, '空 agent 路径不得生成参数')
})

test('settings：Maven 下载源码 / userSettings / 关 autobuild（不许写 target/classes）', () => {
  const settings = jdtlsSettings({ jdkHome: '/opt/jdk21', mavenUserSettings: '/home/me/.m2/settings.xml' })
  const java = settings.java
  assert.equal(java['jdt.ls.java.home'], '/opt/jdk21')
  assert.equal(java.import.maven.enabled, true)
  assert.equal(java.maven.downloadSources, true)
  assert.equal(java.configuration.maven.userSettings, '/home/me/.m2/settings.xml')
  assert.equal(java.maven.userSettings, undefined, '旧键 jdtls 不认，不能再发')
  assert.equal(java.autobuild.enabled, false)
  assert.equal(java.format.enabled, false)
  const bare = jdtlsSettings({})
  assert.equal(bare.java['jdt.ls.java.home'], undefined)
  assert.equal(bare.java.configuration, undefined)
  assert.equal(bare.java.configuration?.maven?.userSettings, undefined)
})

test('settings：导入排除表覆盖默认值，并排掉 .agents / 会卡住的夹具', () => {
  const java = jdtlsSettings({}).java
  assert.deepEqual(java.import.exclusions, [...JDTLS_IMPORT_EXCLUSIONS])
  // jdtls 的默认项必须保留（这个键是覆盖语义，漏掉 node_modules 就是退化）；
  // META-INF 由默认的「其中一份构建文件」放宽成整个目录（仓库守卫禁止语言插件
  // 源码出现具体构建工具词）。
  for (const pattern of [
    '**/node_modules/**',
    '**/.metadata/**',
    '**/archetype-resources/**',
    '**/META-INF/**',
  ]) {
    assert.ok(java.import.exclusions.includes(pattern), `default ${pattern} is gone`)
  }
  // agent worktree 不能导（整份仓库的第二份拷贝）；.tmp/ 是脚本临时产物。
  assert.ok(java.import.exclusions.includes('**/.agents/**'))
  assert.ok(java.import.exclusions.includes('**/.tmp/**'))
  // 只排掉真的会卡住导入的夹具；其它示例工程必须能被导入，否则它们的依赖 jar
  // 不在 classpath 上，搜索里就看不到 jar 里的类。
  assert.ok(java.import.exclusions.includes('**/.fixtures/android-real/**'))
  // 目录自己也要排：导入器按工程目录路径匹配，末尾带 `/**` 的规则匹配不到目录本身。
  assert.ok(java.import.exclusions.includes('**/.fixtures/android-real'))
  assert.ok(
    !java.import.exclusions.includes('**/.fixtures/**'),
    '整片排除 .fixtures 会让示例 Java 工程丢失依赖 classpath',
  )
  // 排除表与 jdk/maven 参数无关，带参数时仍然在。
  const configured = jdtlsSettings({ jdkHome: '/opt/jdk21', mavenUserSettings: '/m2/settings.xml' }).java
  assert.deepEqual(configured.import.exclusions, [...JDTLS_IMPORT_EXCLUSIONS])
})

test('settings：工作区根自己落在被排除目录里时，那条规则不生效（单独打开夹具/ worktree 仍能导入）', () => {
  assert.deepEqual(jdtlsImportExclusions('/repo'), [...JDTLS_IMPORT_EXCLUSIONS])
  assert.deepEqual(jdtlsImportExclusions(''), [...JDTLS_IMPORT_EXCLUSIONS])
  // 打开仓库根：两条都留着。
  assert.ok(jdtlsImportExclusions('/repo').includes('**/.agents/**'))
  // 单独打开一个 agent worktree：`**/.agents/**` 收走（它自己就是用户工程）。
  const worktree = jdtlsImportExclusions('/repo/.agents/fix-login')
  assert.ok(!worktree.includes('**/.agents/**'))
  assert.ok(worktree.includes('**/.fixtures/android-real/**'))
  // 单独打开那个移动端夹具：只收走它自己那条。
  const android = jdtlsImportExclusions('/repo/.fixtures/android-real')
  assert.ok(!android.includes('**/.fixtures/android-real/**'))
  assert.ok(!android.includes('**/.fixtures/android-real'))
  assert.ok(android.includes('**/.agents/**'))
  // Windows 分隔符同样识别。
  assert.ok(!jdtlsImportExclusions('C:\\repo\\.agents\\wt').includes('**/.agents/**'))
  // 设置里真的用上了这份裁剪后的表。
  const java = jdtlsSettings({ root: '/repo/.agents/fix-login' }).java
  assert.ok(!java.import.exclusions.includes('**/.agents/**'))
})

test('版本读取工具：8 / 17 / 21 与 `1.8.0_xxx` 老写法（只服务产物 inspect / settings 事实）', () => {
  // ★ 票 05：`jdkTooOld` 的门槛语义已退役（启动前不再检查版本）——这里只钉
  // 「读版本」这件事本身，它只用来展示与生成 java.configuration.runtimes。
  assert.equal(javaMajorOf('21.0.5'), 21)
  assert.equal(javaMajorOf('1.8.0_392'), 8)
  assert.equal(javaMajorOf('17'), 17)
  assert.equal(javaMajorOf('nope'), undefined)
})

test('JDK 路径归一：根 / bin / java 可执行文件三种写法', () => {
  assert.equal(jdkHomeOf('/opt/jdk21'), '/opt/jdk21')
  assert.equal(jdkHomeOf('/opt/jdk21/'), '/opt/jdk21')
  assert.equal(jdkHomeOf('/opt/jdk21/bin'), '/opt/jdk21')
  assert.equal(jdkHomeOf('/opt/jdk21/bin/java'), '/opt/jdk21')
  assert.equal(jdkHomeOf('C:\\Java\\jdk21\\bin\\java.exe'), 'C:/Java/jdk21')
  assert.equal(javaExecutableIn('/opt/jdk21', 'linux'), '/opt/jdk21/bin/java')
  assert.equal(javaExecutableIn('/opt/jdk21', 'win32'), '/opt/jdk21/bin/java.exe')
})

test('定位：显式配置的根目录可用；不像 jdtls 时明确说为什么 + hint', async () => {
  const found = await locateJdtls({ configuredPath: '/opt/jdtls', cacheRoot: '/cache', platform: process.platform, fs: jdtlsFixture() })
  assert.equal(found.ok, true)
  assert.equal(found.source, 'configured')
  assert.match(found.location.launcherJar, /org\.eclipse\.equinox\.launcher_/u)
  assert.equal(found.location.configDir, `/opt/jdtls/${PLATFORM_CONFIG}`)

  const bad = await locateJdtls({ configuredPath: '/nope', cacheRoot: '/cache', platform: process.platform, fs: jdtlsFixture() })
  assert.equal(bad.ok, false)
  // 手动模式的失败是**结构解析**（拼不出启动命令），带用户路径，不是版本 / 门槛校验。
  assert.match(bad.reason, /cannot construct a jdtls launch command from the configured path \/nope/u)
  assert.match(bad.reason, /structural resolution only/u)
  assert.doesNotMatch(bad.reason, /needs JDK|too old/iu)
  assert.match(bad.hint, /download\.eclipse\.org/u)

  // 直接指 launcher jar 也认
  const viaJar = await locateJdtls({
    configuredPath: `/opt/jdtls/plugins/org.eclipse.equinox.launcher_1.7.901.v20250601.jar`,
    cacheRoot: '/cache',
    platform: process.platform,
    fs: jdtlsFixture(),
  })
  assert.equal(viaJar.ok, true)
})

test('★ 定位：没配置时扫全局安装根，取版本号最大的可用那套', async () => {
  const fs = probeFsOf({
    dirs: [`/cache/2024-03`, `/cache/2024-03/plugins`, `/cache/2024-03/${PLATFORM_CONFIG}`, `/cache/2024-09`, `/cache/2024-09/plugins`, `/cache/2024-09/${PLATFORM_CONFIG}`],
    files: {
      '/cache/2024-03/plugins/org.eclipse.equinox.launcher_1.6.0.jar': '',
      '/cache/2024-09/plugins/org.eclipse.equinox.launcher_1.7.0.jar': '',
    },
  })
  const found = await locateJdtls({ configuredPath: '', cacheRoot: '/cache', platform: process.platform, fs })
  assert.equal(found.ok, true)
  assert.equal(found.source, 'global')
  assert.equal(found.location.root, '/cache/2024-09')
})

test('★ 定位：新全局根优先，旧根仍可只读定位（source 区分 global / legacy）', async () => {
  const launcher = 'org.eclipse.equinox.launcher_1.7.0.jar'
  const fs = probeFsOf({
    dirs: [
      `/new/1.54.0-202511200503/plugins`,
      `/new/1.54.0-202511200503/${PLATFORM_CONFIG}`,
      `/legacy/1.40.0-202506141234/plugins`,
      `/legacy/1.40.0-202506141234/${PLATFORM_CONFIG}`,
    ],
    files: {
      [`/new/1.54.0-202511200503/plugins/${launcher}`]: '',
      [`/legacy/1.40.0-202506141234/plugins/${launcher}`]: '',
    },
  })

  // 旧根的版本号字典序更大，也不能盖过新根：新根是唯一安装落位。
  const both = await locateJdtls({
    configuredPath: '',
    cacheRoot: '/new',
    legacyRoots: ['/legacy'],
    platform: process.platform,
    fs,
  })
  assert.equal(both.ok, true)
  assert.equal(both.source, 'global')
  assert.equal(both.location.root, '/new/1.54.0-202511200503')

  const legacyOnly = await locateJdtls({
    configuredPath: '',
    cacheRoot: '/elsewhere',
    legacyRoots: ['/legacy'],
    platform: process.platform,
    fs,
  })
  assert.equal(legacyOnly.ok, true)
  assert.equal(legacyOnly.source, 'legacy')
  assert.equal(legacyOnly.location.root, '/legacy/1.40.0-202506141234')
})

test('定位：都没有 → 不可用（**不下载**），hint 里说清放哪', async () => {
  const found = await locateJdtls({
    configuredPath: '',
    cacheRoot: '/cache',
    platform: process.platform,
    fs: probeFsOf({ dirs: ['/cache'], files: {} }),
  })
  assert.equal(found.ok, false)
  assert.match(found.reason, /not installed/u)
  assert.match(found.hint, /~\/\.dsh\/dshIDE\/language-servers\/java/u)
})

/**
 * 在真实临时目录里造一套 jdtls 安装（`plugins/` + 平台 config 目录 + launcher jar）。
 *
 * @param {string} root - 安装根（`.../<serviceId>/<version>`）。
 * @returns {Promise<void>}
 */
async function writeJdtlsInstall(root) {
  await mkdir(join(root, 'plugins'), { recursive: true })
  await mkdir(join(root, PLATFORM_CONFIG), { recursive: true })
  await writeFile(join(root, 'plugins', 'org.eclipse.equinox.launcher_1.7.0.jar'), '')
}

test('★ 安装根：托管新根 / 旧根（jdtls/、language-services/）都能被识别；自动模式只扫根', async (t) => {
  const originalHome = process.env.HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-jdtls-roots-'))
  t.after(async () => {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    await rm(home, { recursive: true, force: true })
  })
  process.env.HOME = home

  // 默认路径就是契约：新安装落在这里；两处旧根只读识别（不迁移、不删除）。
  const newRoot = join(home, '.dsh', 'dshIDE', 'language-servers', 'java')
  const legacyJdtls = join(home, '.dsh', 'dshIDE', 'jdtls')
  const legacyTools = join(home, '.dsh', 'dshIDE', 'language-services')
  await writeJdtlsInstall(join(newRoot, '1.54.0-202511200503'))
  await writeJdtlsInstall(join(legacyJdtls, '1.40.0-202506141234'))
  await writeJdtlsInstall(join(legacyTools, '1.39.0-202501010000'))
  // 托管 JDK（自动模式只认 `<runtimes>/jdk/<pin>/`）。
  const managedJdk = join(home, '.dsh', 'dshIDE', 'runtimes', 'jdk', TEMURIN_JDK_PIN.version)
  await mkdir(join(managedJdk, 'bin'), { recursive: true })
  await writeFile(join(managedJdk, 'release'), 'JAVA_VERSION="21.0.13.1"')
  await writeFile(join(managedJdk, 'bin', 'java'), '')

  // 自动模式（不传 fake 产物设置端口 = builtin auto）。
  const host = new JavaLanguageServiceHost({ settings: { enabled: true } })
  const server = host.definition().artifacts.find((artifact) => artifact.id === 'server')
  const fromNew = await server.inspect({ root: '', env: {} })
  assert.equal(fromNew.available, true)
  assert.equal(fromNew.version, '1.54.0-202511200503')
  assert.equal(fromNew.source, 'managed')
  assert.equal(fromNew.reason, undefined, '新根不是 legacy')

  // 只看旧根时也要识别（把新根指到空目录，模拟升级前的老用户）。
  const legacyHost = new JavaLanguageServiceHost({
    settings: { enabled: true },
    paths: { cacheRoot: () => join(home, 'no-new-root') },
  })
  const legacyServer = legacyHost.definition().artifacts.find((artifact) => artifact.id === 'server')
  // jdtls 旧根 / 更早的 npm 工具根：都按 managed 认（只读）。
  await rm(join(newRoot, '1.54.0-202511200503'), { recursive: true, force: true })
  await writeJdtlsInstall(join(legacyJdtls, '1.50.0-202510101010'))
  const legacyFact = await legacyServer.inspect({ root: '', env: {} })
  assert.equal(legacyFact.available, true)
  assert.equal(legacyFact.source, 'managed')
  assert.equal(legacyFact.reason, 'legacy install root')
  assert.equal(legacyFact.version, '1.50.0-202510101010')

  const inspection = await legacyHost.definition().inspect({ root: '', env: {} })
  assert.equal(inspection.available, true)
  assert.equal(inspection.source, 'legacy')
})

test('JDK 事实工具：读 release 拿版本；根常量与索引目录名不变', async () => {
  // 纯 fs 读版本（票 05：只服务产物 inspect，不参与选运行时）。
  const host = makeHost({ fs: jdtlsFixture({ jdkVersion: '17.0.11' }), artifactModes: { jdk: 'manual' } })
  const jdk = host.definition().artifacts.find((artifact) => artifact.id === 'jdk')
  const fact = await jdk.inspect({ root: '/w', env: {} })
  assert.equal(fact.version, '17.0.11')
  assert.equal(fact.source, 'configured')

  // 缓存目录名算法与 core 一致（改了会让老用户重新索引）
  assert.match(jdtlsDataDirOf('/w'), /\/\.dsh\/dshIDE\/cache\/jdtls\/ws_[a-z0-9]+$/u)
  assert.equal(jdtlsDataDirOf('/w'), jdtlsDataDirOf('/w'))
  assert.notEqual(jdtlsDataDirOf('/w'), jdtlsDataDirOf('/w2'))
  assert.ok(jdtlsCacheRoot().endsWith('/.dsh/dshIDE/language-servers/java'))
  assert.ok(jdtlsLegacyRoot().endsWith('/.dsh/dshIDE/jdtls'))
  assert.ok(languageServicesLegacyRoot().endsWith('/.dsh/dshIDE/language-services'))
})

test('IDE 数据根：默认 helper 支持 DSH_IDE_HOME 覆盖（jdtls 安装根与索引缓存同步切换）', () => {
  const previous = process.env.DSH_IDE_HOME
  process.env.DSH_IDE_HOME = ' /data/ide-home '
  try {
    assert.equal(jdtlsCacheRoot(), '/data/ide-home/language-servers/java')
    assert.equal(jdtlsLegacyRoot(), '/data/ide-home/jdtls')
    assert.equal(languageServicesLegacyRoot(), '/data/ide-home/language-services')
    assert.match(jdtlsDataDirOf('/w'), /^\/data\/ide-home\/cache\/jdtls\/ws_[a-z0-9]+$/u)
  } finally {
    if (previous === undefined) delete process.env.DSH_IDE_HOME
    else process.env.DSH_IDE_HOME = previous
  }
})

// ─────────────────────────── 失败分类 ───────────────────────────

/** 真机日志（2026-11-19）：坏索引 + 无害 stderr。 */
const STALE_INDEX_LOG = [
  '!SESSION 2026-11-19 17:29:16.000 -----------------------------------------------',
  '!ENTRY org.eclipse.core.resources 2 10035 2026-11-19 17:29:16.079',
  '!MESSAGE The workspace exited with unsaved changes in the previous session; refreshing workspace to recover changes.',
  '!ENTRY org.eclipse.osgi 4 0 2026-11-19 17:29:17.586',
  '!MESSAGE An error occurred while automatically activating bundle org.eclipse.core.resources (31).',
  'Caused by: org.eclipse.core.internal.dtree.ObjectNotFoundException: Tree element \'/ruoyi-module-infra/target/test-classes/sql/create_tables.sql\' not found.',
  '!ENTRY org.eclipse.jdt.core.javac 2 0 2026-11-19 17:29:17.614',
  '!MESSAGE Could not resolve module: org.eclipse.jdt.core.javac [52]',
  '  Unresolved requirement: Require-Capability: osgi.ee; filter:="(&(osgi.ee=JavaSE)(version=25))"',
].join('\n')

/** 真机 stderr：最后一行永远是无害的 SPI 日志。 */
const BENIGN_STDERR = `WARNING: Using incubator modules: jdk.incubator.vector
11月 20, 2026 9:19:59 上午 org.apache.aries.spifly.BaseActivator log
信息: Registered provider ch.qos.logback.classic.spi.LogbackServiceProvider of service org.slf4j.spi.SLF4JServiceProvider in bundle ch.qos.logback.classic
`

test('★ 真机案例：坏索引 → stale-index（可自动重建），不再叫用户装 JDK 25', () => {
  const report = classifyJdtlsExit({
    exitCode: 13,
    stderrTail: BENIGN_STDERR,
    stdoutTail: '',
    logText: STALE_INDEX_LOG,
    logPath: '/tmp/.metadata/.log',
    jdkMajor: 21,
  })
  assert.equal(report.kind, 'stale-index')
  assert.equal(report.resetIndex, true)
  assert.match(report.message, /workspace index is stale/u)
  assert.equal(report.logPath, '/tmp/.metadata/.log')
})

test('真正的 JDK 版本不够：错误级 osgi.ee 才判；警告级不算死因', () => {
  const errorLog = [
    '!ENTRY org.eclipse.osgi 4 0 2026-11-20 10:00:00.000',
    '!MESSAGE Could not resolve module: org.eclipse.jdt.ls.core [12]',
    '  Unresolved requirement: Require-Capability: osgi.ee; filter:="(&(osgi.ee=JavaSE)(version=25))"',
  ].join('\n')
  const report = classifyJdtlsExit({ exitCode: 13, stderrTail: BENIGN_STDERR, stdoutTail: '', logText: errorLog, jdkMajor: 21 })
  assert.equal(report.kind, 'jdk-too-old')
  assert.equal(report.resetIndex, false)
  assert.match(report.message, /needs Java 25 but Java 21/u)

  // STALE_INDEX_LOG 里同一条文案是 severity 2（警告）：JDK 21 上照样能跑，不能当死因。
  const warningOnly = classifyJdtlsExit({ exitCode: 1, stderrTail: BENIGN_STDERR, stdoutTail: '', logText: STALE_INDEX_LOG, jdkMajor: 21 })
  assert.notEqual(warningOnly.kind, 'jdk-too-old')
})

test('OOM：读日志里的 OutOfMemoryError，给"调大堆"的下一步', () => {
  const report = classifyJdtlsExit({
    exitCode: 1,
    stderrTail: '',
    stdoutTail: '',
    logText: '!ENTRY org.eclipse.osgi 4 0 x\njava.lang.OutOfMemoryError: Java heap space',
  })
  assert.equal(report.kind, 'out-of-memory')
  assert.match(report.message, /out of memory/u)
})

test('判不出来就直说（不编 JDK 25 的故事）；日志路径与隔离目录名可解析', () => {
  const report = classifyJdtlsExit({
    exitCode: 13,
    stderrTail: BENIGN_STDERR,
    stdoutTail: 'An error has occurred. See the log file /tmp/ws/.metadata/.log.',
  })
  assert.equal(report.kind, 'unknown')
  assert.equal(report.logPath, '/tmp/ws/.metadata/.log')
  assert.match(report.message, /jdtls exited \(code 13\)/u)
  assert.match(indexBackupPath('/data/ws', Date.parse('2026-11-22T10:20:30Z')), /\.metadata\.broken-20261122-102030$/u)
})

test('Eclipse 日志路径：带空格、行尾句号都要取对；!ENTRY 分块读 severity', () => {
  assert.equal(
    eclipseLogPathOf('An error has occurred. See the log file C:\\Program Files\\ws\\.metadata\\.log.'),
    'C:\\Program Files\\ws\\.metadata\\.log',
  )
  const blocks = parseEclipseLog('!ENTRY org.eclipse.osgi 4 0 2026-1-1\n!MESSAGE boom\n\n!ENTRY a.b 2 0 2026-1-1\n!MESSAGE warn')
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].severity, 4)
  assert.equal(blocks[1].bundle, 'a.b')
})

// ─────────────────────────── 类文件 ───────────────────────────

test('★ jdt:// URI → 类名 / 来源（JDK 模块 vs 依赖 jar；嵌套类）', () => {
  const jdk = classFileSourceOf('jdt://contents/java.base/java.lang/String.class')
  assert.equal(jdk.className, 'String')
  assert.equal(jdk.qualifiedName, 'java.lang.String')
  assert.equal(jdk.originKind, 'jdk')
  assert.match(jdk.origin, /JDK · java.base/u)

  const jar = classFileSourceOf('jdt://contents/commons-lang3-3.12.0.jar/org/apache/commons/lang3/StringUtils.class#L10')
  assert.equal(jar.className, 'StringUtils')
  assert.equal(jar.originKind, 'dependency')
  assert.equal(jar.origin, 'commons-lang3-3.12.0')

  const nested = classFileSourceOf('jdt://jarentry/foo.jar/java/util/Map$Entry.class')
  assert.equal(nested.className, 'Entry')
  assert.equal(nested.qualifiedName, 'java.util.Map.Entry')

  assert.equal(classFileSourceOf('file:///w/src/A.java'), undefined)
  assert.deepEqual(classTargetFieldsOf('file:///w/src/A.java'), { targetKind: 'file' })
  assert.equal(classTargetFieldsOf('jdt://contents/java.base/java.lang/String.class').targetKind, 'class')
})

test('类文件能力：方法选择 / 应答收窄 / 扩展客户端能力', () => {
  assert.deepEqual(classFileContentsMethodsOf({}), [JAVA_CLASS_FILE_CONTENTS_METHOD])
  assert.deepEqual(classFileContentsMethodsOf({ workspace: { textDocumentContent: { schemes: ['jdt'] } } }), [
    JAVA_CLASS_FILE_CONTENTS_METHOD,
    LSP_TEXT_DOCUMENT_CONTENT_METHOD,
  ])
  assert.deepEqual(classFileContentsMethodsOf({ workspace: { textDocumentContent: { schemes: ['file'] } } }), [
    JAVA_CLASS_FILE_CONTENTS_METHOD,
  ])
  assert.equal(declaresClassFileContentsSupport({}), false)
  assert.equal(declaresClassFileContentsSupport({ experimental: { classFileContents: true } }), true)
  assert.equal(declaresClassFileContentsSupport({ workspace: { textDocumentContent: {} } }), true)

  assert.equal(textOfClassFileResult('class A {}'), 'class A {}')
  assert.equal(textOfClassFileResult({ text: 'class A {}' }), 'class A {}')
  assert.equal(textOfClassFileResult(['class A {}']), 'class A {}')
  assert.equal(textOfClassFileResult(''), undefined)
  assert.equal(textOfClassFileResult(null), undefined)

  assert.deepEqual(JDT_EXTENDED_CLIENT_CAPABILITIES, { classFileContentsSupport: true })
})

// ─────────────────────────── 适配器 ───────────────────────────

test('定义形状：id java、只服务 java、声明全部 11 个能力位（含 rename）', () => {
  const { manager } = fakeManager()
  const host = makeHost({ manager })
  const definition = host.definition()
  assert.equal(definition.id, 'java')
  assert.equal(definition.label, 'Java')
  assert.deepEqual(definition.languageIds, ['java'])
  assert.equal(definition.statusLabelKey, 'languageService.java')
  assert.equal(definition.logLabel, 'jdtls')
  assert.deepEqual(
    [...definition.capabilities].sort(),
    ['completion', 'declaration', 'definition', 'diagnostics', 'documentSymbols', 'hover', 'implementation', 'references', 'rename', 'typeDefinition', 'workspaceSymbols'].sort(),
  )
  assert.equal(typeof definition.resolveServer, 'function')
  assert.equal(typeof definition.inspect, 'function')
  assert.equal(typeof definition.settingsFor, 'function')
  // 类源码走 jdtls 内容协议，不读磁盘：可信根恒为空（ADR-0028）。
  assert.equal(typeof definition.sourceRoots, 'function')
})

test('definition().sourceRoots 恒为空：类源码不经过磁盘读取', async () => {
  const { manager } = fakeManager()
  const definition = makeHost({ manager }).definition()
  assert.deepEqual(await definition.sourceRoots({ root: '/w', env: {} }), [])
})

test('★ 定义形状：两件产物（server + jdk runtime），旧 installPlan 不再声明', () => {
  const definition = makeHost({ manager: fakeManager().manager }).definition()
  assert.equal(Object.hasOwn(definition, 'install'), false)
  assert.equal(definition.installPlan, undefined, '票 05 起一个清单 = artifacts，不是两个')
  const artifacts = definition.artifacts ?? []
  assert.deepEqual(
    artifacts.map((artifact) => ({ id: artifact.id, role: artifact.role })),
    [
      { id: 'server', role: 'server' },
      { id: 'jdk', role: 'runtime' },
    ],
  )
  const server = artifacts[0]
  const jdk = artifacts[1]
  assert.equal(server.auto.kind, 'managed')
  assert.equal(server.auto.install.kind, 'artifact')
  assert.equal(jdk.auto.kind, 'managed')
  assert.equal(jdk.auto.install.kind, 'artifact')
  assert.equal(server.minVersion, '21')
  assert.equal(jdk.labelKey, 'languageService.java.artifact.jdk.label')
})

test('resolveServer：关掉开关 / 没装 jdtls → undefined（核心按 not-installed 降级）', async () => {
  const disabled = makeHost({ manager: fakeManager().manager, settings: { enabled: false } })
  assert.equal(await disabled.definition().resolveServer({ root: '/w', env: { JAVA_HOME: '/opt/jdk21' } }), undefined)

  const notInstalled = makeHost({ manager: fakeManager().manager, fs: probeFsOf({ dirs: [], files: {} }), paths: { cacheRoot: () => '/cache' } })
  assert.equal(await notInstalled.definition().resolveServer({ root: '/w', env: { JAVA_HOME: '/opt/jdk21' } }), undefined)
})

test('★ resolveServer：JDK 只来自 jdk 产物设置（投毒 JAVA_HOME / PATH 不参与），argv / initializationOptions / settings 与 0.6 同形', async () => {
  const { manager } = fakeManager()
  const dataDir = '/tmp/t03-data/ws_test'
  /*
   * 投毒 env 与夹具里的 JDK 路径**故意不同**：如果实现读 env，命令会变成
   * `/poison/jdk17/bin/java` / settings 变成 `/poison/jdk17`，断言就红；
   * 只有「env 完全不参与」才会得到夹具路径（spec §5.1 / §5.5）。
   */
  const poisonEnv = { JAVA_HOME: '/poison/jdk17', PATH: '/poison/bin' }
  const host = makeHost({
    manager,
    fs: jdtlsFixture(),
    env: poisonEnv,
    settings: { path: '/opt/jdtls' },
    paths: { cacheRoot: () => '/cache', dataDirOf: () => dataDir },
    buildSettings: { mavenUserSettings: '/home/me/.m2/settings.xml' },
  })
  const spec = await host.definition().resolveServer({ root: '/w', env: poisonEnv })
  assert.equal(spec.command, '/opt/jdk21/bin/java')
  assert.notEqual(spec.command, '/poison/jdk17/bin/java', 'JAVA_HOME 不得参与 JDK 选择')
  assert.equal(spec.env, undefined, 'JAVA_HOME 不写入子进程 env（启动只按绝对路径引用 JDK）')
  const argv = spec.args.join(' ')
  assert.ok(argv.includes(`-data ${dataDir}`), 'dataDir 没进 argv')
  assert.ok(argv.includes('org.eclipse.equinox.launcher_'))
  assert.ok(argv.includes(`-configuration /opt/jdtls/${PLATFORM_CONFIG}`))
  assert.deepEqual(spec.initializationOptions.extendedClientCapabilities, { classFileContentsSupport: true })
  const settings = spec.initializationOptions.settings
  assert.equal(settings.java['jdt.ls.java.home'], '/opt/jdk21')
  assert.notEqual(settings.java['jdt.ls.java.home'], '/poison/jdk17')
  assert.equal(settings.java.configuration.maven.userSettings, '/home/me/.m2/settings.xml')
  assert.equal(settings.java.autobuild.enabled, false)
  assert.deepEqual(spec.settings, settings, 'workspace/configuration 的兜底应答要与 initialize 一致')
})

test('★ resolveServer：构建工具解析到 lombokJar 时在 -jar 前注入 -javaagent；没给不注入', async () => {
  const withLombok = makeHost({
    manager: fakeManager().manager,
    fs: jdtlsFixture(),
    buildSettings: { lombokJar: '/home/me/.m2/repository/org/projectlombok/lombok/1.18.42/lombok-1.18.42.jar' },
  })
  const spec = await withLombok.definition().resolveServer({ root: '/w', env: {} })
  assert.ok(spec !== undefined)
  const agentArg = '-javaagent:/home/me/.m2/repository/org/projectlombok/lombok/1.18.42/lombok-1.18.42.jar'
  assert.ok(spec.args.includes(agentArg), 'lombokJar 没进 jdtls argv')
  assert.ok(spec.args.indexOf(agentArg) < spec.args.indexOf('-jar'))

  const withoutLombok = makeHost({ manager: fakeManager().manager, fs: jdtlsFixture(), buildSettings: {} })
  const plain = await withoutLombok.definition().resolveServer({ root: '/w', env: {} })
  assert.ok(plain !== undefined)
  assert.ok(!plain.args.join(' ').includes('-javaagent'), '没有 lombokJar 时不得注入 agent')
})

test('settingsFor：jdkHome 来自 jdk 产物设置（不读 env），mavenUserSettings 来自构建工具贡献；失败降级', async () => {
  const poisonEnv = { JAVA_HOME: '/poison/jdk17' }
  const host = makeHost({ manager: fakeManager().manager, fs: jdtlsFixture(), buildSettings: { mavenUserSettings: '/m2/settings.xml' } })
  const settings = await host.definition().settingsFor('/w', poisonEnv)
  assert.equal(settings.java['jdt.ls.java.home'], '/opt/jdk21')
  assert.notEqual(settings.java['jdt.ls.java.home'], '/poison/jdk17', 'jdkHome 不得来自 env')
  assert.equal(settings.java.configuration.maven.userSettings, '/m2/settings.xml')

  // 反向取值：env 里写一个「看起来可用」的 JDK（21），结果仍只用产物设置里的 JDK（17）。
  const launcher = 'org.eclipse.equinox.launcher_1.7.901.v20250601.jar'
  const custom = makeHost({
    manager: fakeManager().manager,
    fs: probeFsOf({
      dirs: ['/opt/jdtls', '/opt/jdtls/plugins', `/opt/jdtls/${PLATFORM_CONFIG}`, '/custom/jdk'],
      files: {
        [`/opt/jdtls/plugins/${launcher}`]: '',
        '/custom/jdk/release': 'JAVA_VERSION="17.0.1"\n',
        '/custom/jdk/bin/java': '',
      },
    }),
    artifactPaths: { server: '/opt/jdtls', jdk: '/custom/jdk' },
  })
  const customSettings = await custom.definition().settingsFor('/w', { JAVA_HOME: '/opt/jdk21' })
  assert.equal(customSettings.java['jdt.ls.java.home'], '/custom/jdk')
  assert.deepEqual(customSettings.java.configuration?.runtimes, [
    { name: 'JavaSE-17', path: '/custom/jdk', default: true },
  ])

  const broken = makeHost({
    manager: fakeManager().manager,
    fs: jdtlsFixture(),
    buildSettings: undefined,
  })
  const withoutBuild = await broken.definition().settingsFor('/w', {})
  assert.equal(withoutBuild.java.configuration?.maven?.userSettings, undefined)
})

test('inspect：关掉 / 没装 / 缺托管 JDK → 可读原因；可用时给版本与来源', async () => {
  const disabled = makeHost({ manager: fakeManager().manager, settings: { enabled: false } })
  assert.equal((await disabled.definition().inspect({ root: '', env: {} })).available, false)

  // 自动模式 + 空根：jdtls 没装（不读 env / 系统 JDK）。
  const missing = makeHost({
    manager: fakeManager().manager,
    fs: probeFsOf({ dirs: [], files: {} }),
    artifactModes: {},
    paths: { cacheRoot: () => '/cache', runtimesRoot: () => '/runtimes' },
  })
  const missingCheck = await missing.definition().inspect({ root: '', env: { JAVA_HOME: '/opt/jdk21' } })
  assert.equal(missingCheck.available, false)
  assert.match(missingCheck.reason, /jdtls is not installed/u)
  assert.match(missingCheck.hint, /download|install/iu)

  // 手动模式：服务本体路径来自产物设置（不是 env / 工具链）。
  const ok = makeHost({ manager: fakeManager().manager, fs: jdtlsFixture() })
  const okCheck = await ok.definition().inspect({ root: '', env: { JAVA_HOME: '/opt/jdk21' } })
  assert.equal(okCheck.available, true)
  assert.equal(okCheck.source, 'configured')

  // 自动模式：全局安装根里的版本号目录 → inspect 给出服务版本 + 来源 global。
  const cacheFs = probeFsOf({
    dirs: [
      `/cache`,
      `/cache/1.54.0-2025`,
      `/cache/1.54.0-2025/plugins`,
      `/cache/1.54.0-2025/${PLATFORM_CONFIG}`,
      `/runtimes/jdk/${TEMURIN_JDK_PIN.version}`,
      `/runtimes/jdk/${TEMURIN_JDK_PIN.version}/bin`,
    ],
    files: {
      '/cache/1.54.0-2025/plugins/org.eclipse.equinox.launcher_1.7.0.jar': '',
      [`/runtimes/jdk/${TEMURIN_JDK_PIN.version}/release`]: 'JAVA_VERSION="21.0.13.1"',
      [`/runtimes/jdk/${TEMURIN_JDK_PIN.version}/bin/java`]: '',
    },
  })
  const fromCache = makeHost({
    manager: fakeManager().manager,
    fs: cacheFs,
    artifactModes: {},
    paths: { cacheRoot: () => '/cache', runtimesRoot: () => '/runtimes' },
  })
  const cacheCheck = await fromCache.definition().inspect({ root: '', env: { JAVA_HOME: '/opt/jdk21' } })
  assert.equal(cacheCheck.available, true)
  assert.equal(cacheCheck.version, '1.54.0-2025')
  assert.equal(cacheCheck.source, 'global')

  // 低版本 JDK 不再产生 jdk-too-old 门槛（手动模式填什么用什么，责任自负）。
  const oldJdk = makeHost({
    manager: fakeManager().manager,
    fs: jdtlsFixture({ jdkVersion: '1.8.0_392' }),
    artifactModes: { server: 'manual', jdk: 'manual' },
    artifactPaths: { server: '/opt/jdtls', jdk: '/opt/jdk21' },
  })
  const lowJdk = await oldJdk.definition().inspect({ root: '', env: { JAVA_HOME: '/opt/jdk21' } })
  assert.equal(lowJdk.available, true, '手动模式不拦 JDK 版本（没有门槛检查）')
  assert.doesNotMatch(JSON.stringify(lowJdk), /needs JDK|too old/iu)
})

test('★ 手动模式零校验的窄例外：坏目录 = 结构解析失败（带路径、不是门槛），且不回退运行配置', async () => {
  /*
   * spec §5.2 的「原样使用」对**件**成立；服务本体是目录 / 归档形状，不能把目录当
   * 命令 spawn —— 必须先在目录里定位 launcher jar + config 才能构造 argv。这是
   * **结构解析**的窄例外：不是版本 / 门槛校验，也不能偷偷回退托管或运行配置。
   */
  const badPath = '/opt/not-a-jdtls-install'
  const broken = makeHost({
    manager: fakeManager().manager,
    fs: probeFsOf({ dirs: [badPath], files: {} }),
    artifactModes: { server: 'manual', jdk: 'manual' },
    artifactPaths: { server: badPath, jdk: '/opt/jdk21' },
  })
  const serverArtifact = broken.definition().artifacts.find((artifact) => artifact.id === 'server')
  const fact = await serverArtifact.inspect({ root: '', env: {} })
  assert.equal(fact.available, false, '目录里拼不出启动命令 = 不可用')
  assert.equal(fact.source, 'configured', '手动坏路径也要报 configured，不许换成托管')
  assert.match(fact.reason, /cannot construct a jdtls launch command/u)
  assert.ok(fact.reason.includes(badPath), `失败信息必须带用户填的路径：${fact.reason}`)
  assert.match(fact.reason, /structural resolution only/u, '说清这是结构解析')
  assert.doesNotMatch(fact.reason, /needs JDK|too old|minimum version/iu, '不许出现版本 / 门槛话术')
  assert.equal(await broken.definition().resolveServer({ root: '/w', env: {} }), undefined, '不回退托管 / 自动')
  const inspection = await broken.definition().inspect({ root: '', env: {} })
  assert.equal(inspection.available, false)
  assert.match(inspection.reason, /cannot construct a jdtls launch command/u)

  /*
   * spec §2：手动模式的 server 路径只有 `<serviceId>.server.path`（回退旧
   * `<serviceId>.path`）；运行配置的 `jdtlsPath`（JavaServiceSettings.path）不是第三个
   * 来源。把产物路径留空、运行配置指向一套**有效**夹具，仍必须判「未给出」。
   */
  const runsConfiguredOnly = makeHost({
    manager: fakeManager().manager,
    fs: jdtlsFixture(),
    settings: { path: '/opt/jdtls' },
    artifactModes: { server: 'manual', jdk: 'manual' },
    artifactPaths: { server: '', jdk: '/opt/jdk21' },
  })
  assert.equal(
    await runsConfiguredOnly.definition().resolveServer({ root: '/w', env: {} }),
    undefined,
    '运行配置 jdtlsPath 不得成为手动模式的第三个来源（spec §2）',
  )
  const notGiven = await runsConfiguredOnly.definition().artifacts
    .find((artifact) => artifact.id === 'server')
    .inspect({ root: '', env: {} })
  assert.match(notGiven.reason, /no jdtls path is configured/u)
})

// ───────────────────────── IDE 域（IDE 配置票 03） ─────────────────────────

test('IDE 域：Java 语言服务定义声明 Java 域（节内 order 40）', () => {
  const definition = new JavaLanguageServiceHost({}).definition()
  assert.deepEqual(definition.domain, { id: 'java', order: 10, label: 'domain.java', description: 'domain.java.description' })
  assert.equal(definition.sectionOrder, 40)
})


// ─────────────────────── 启动失败的 Buildship 死锁自愈 ───────────────────────

const BUILDSHIP_LOCK_LINE =
  '!MESSAGE Unable to acquire the state change lock for the module: osgi.identity; osgi.identity="org.eclipse.buildship.core"; singleton:="true" [id=22] STARTED [STARTED]'
const BUILDSHIP_START_TIMEOUT_LINE =
  '!MESSAGE While loading class "org.eclipse.buildship.core.internal.preferences.PersistentModelConverter", thread "Thread[#51,Worker-4: Load persistent model for all projects,5,main]" timed out waiting (30025ms) for thread "Thread[#35,Worker-0: Refreshing workspace,5,main]" to finish starting bundle "org.eclipse.buildship.core_3.1.10.v20250827-0209-s [22]".'

test('★ Buildship 死锁日志判据：两种签名都识别，只看最后一个会话', () => {
  assert.equal(hasBuildshipActivationDeadlock(`!SESSION 2026-12-17 09:50:17\n${BUILDSHIP_LOCK_LINE}\n`), true)
  assert.equal(hasBuildshipActivationDeadlock(`!SESSION 2026-12-17 09:50:17\n${BUILDSHIP_START_TIMEOUT_LINE}\n`), true)
  assert.equal(hasBuildshipActivationDeadlock('!SESSION 2026-12-17 10:03:18\n!MESSAGE Reconciled 1. Took 1 ms\n'), false)
  const oldDeadlockOnly = `!SESSION 2026-12-17 09:50:17\n${BUILDSHIP_LOCK_LINE}\n!SESSION 2026-12-17 10:03:18\n!MESSAGE Reconciled 1. Took 1 ms\n`
  assert.equal(hasBuildshipActivationDeadlock(oldDeadlockOnly), false, '旧会话的死锁不能误判新会话')
  const newDeadlock = `!SESSION 2026-12-16 17:17:57\n!MESSAGE healthy\n!SESSION 2026-12-17 09:50:17\n${BUILDSHIP_LOCK_LINE}\n`
  assert.equal(hasBuildshipActivationDeadlock(newDeadlock), true)
})

test('★ 启动自愈钩子：仅当握手超时且最后一个日志会话存在 Buildship 死锁证据时删除纯缓存', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-java-startup-recovery-'))
  const dataDir = join(dir, 'ws_test')
  const logPath = join(dataDir, '.metadata', '.log')
  await mkdir(join(dataDir, '.metadata'), { recursive: true })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const host = new JavaLanguageServiceHost({ paths: { dataDirOf: () => dataDir } })
  const recover = host.definition().recoverStartupFailure
  assert.equal(typeof recover, 'function', 'Java 适配器必须提供启动失败自愈钩子')
  const ctx = (code) => ({ root: '/w', env: {}, failure: { code, message: 'test failure' } })

  await writeFile(logPath, `!SESSION 2026-12-17 09:50:17\n${BUILDSHIP_LOCK_LINE}\n`)
  assert.equal(await recover(ctx('initialize-failed')), false, '非 timeout 失败不得删缓存')
  await stat(dataDir)

  await writeFile(logPath, '!SESSION 2026-12-17 10:03:18\n!MESSAGE Reconciled 1. Took 1 ms\n')
  assert.equal(await recover(ctx('timeout')), false, '没有死锁证据的普通超时不得删缓存')
  await stat(dataDir)

  await writeFile(logPath, `!SESSION 2026-12-16 17:17:57\n${BUILDSHIP_LOCK_LINE}\n!SESSION 2026-12-17 10:03:18\n!MESSAGE healthy\n`)
  assert.equal(await recover(ctx('timeout')), false, '旧会话的日志证据不算数')
  await stat(dataDir)

  await writeFile(
    logPath,
    `!SESSION 2026-12-16 17:17:57\n!MESSAGE healthy\n!SESSION 2026-12-17 09:50:17\n${BUILDSHIP_START_TIMEOUT_LINE}\n`,
  )
  assert.equal(await recover(ctx('timeout')), true, 'timeout + 最新会话死锁证据 → 删除并请求重试')
  await assert.rejects(stat(dataDir), /ENOENT/u)

  assert.equal(await recover(ctx('timeout')), false, '缓存已不存在 / 无日志时安全返回 false，不抛')
})
