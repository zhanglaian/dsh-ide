/**
 * 运行配置（v3）的**纯逻辑**单测。
 *
 * 覆盖的都是"错了不会报错、只会跑错东西"的地方：
 * - ★ npm 脚本锚点行号（图标画错行 = 用户点了一个不属于它的 ▶）
 * - ★ `moduleOf` 取**最长**前缀（取短了 `-pl` 就丢了 → 整个聚合工程用根 pom 跑）
 * - ★ `-pl` 只在非根模块出现；Windows 必须 `mvnw.cmd`（v2 踩过的坑）
 * - ★ 迁移 id **幂等**（迁两次条数不变）
 * - ★ 工具链覆盖链与 PATH **前置**（替换掉 PATH 会让子进程找不到 git）
 */
import assert from 'node:assert/strict'

const lib = '../lib/launch/'
const { packageScriptAnchors, isPrimaryScript } = await import(`${lib}detect-anchors.js`)
const {
  materializeAnchor,
  dirOf,
  configFromDraft,
  uniqueName,
  stableHash,
  makeConfigId,
  anchorIdentity,
} = await import(`${lib}materialize.js`)
const { detectPackageManager, packageManagerFromField } = await import(`${lib}package-manager.js`)
const { configsFromPlan, configFromPlanEntry, kindOfEntry, viaOfEntry } = await import(`${lib}migrate.js`)
const { javaHost } = await import('./fixtures/java-language.mjs')

/** 已装 Java 插件时的旧列表映射器（票 12：Java 判定由插件提供）。 */
const JAVA_MAPPINGS = javaHost().legacyPlanMappings()
const { ToolchainRegistry, resolveToolchain, toolchainEnv, jdkHomeOf, toolchainId, describeToolchain } = await import(
  `${lib}toolchain.js`
)
const { formatCommand } = await import('../lib/view.js')

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param name - 断言名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  try {
    fn()
    passed += 1
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error.message}\n`)
  }
}

// ─────────────────────────── 锚点检测 ───────────────────────────

const PACKAGE_JSON = `{
  "name": "web",
  "scripts": {
    "dev": "vite",
    "build": "tsdown",
    "test": "node --test",
    "dev:mock": "vite --mode mock"
  }
}
`

check('package.json：每个 script 一个锚点，行号对得上', () => {
  const anchors = packageScriptAnchors('package.json', PACKAGE_JSON)
  assert.equal(anchors.length, 4)
  const dev = anchors.find((item) => item.script === 'dev')
  assert.equal(dev.line, 4)
  const build = anchors.find((item) => item.script === 'build')
  assert.equal(build.line, 5)
})

check('package.json：只有 dev/start/serve/watch/preview 及其前缀算主要脚本', () => {
  const anchors = packageScriptAnchors('package.json', PACKAGE_JSON)
  assert.equal(anchors.find((item) => item.script === 'dev').primary, true)
  assert.equal(anchors.find((item) => item.script === 'dev:mock').primary, true)
  assert.equal(anchors.find((item) => item.script === 'build').primary, false)
  assert.equal(anchors.find((item) => item.script === 'test').primary, false)
  assert.equal(isPrimaryScript('serve'), true)
  assert.equal(isPrimaryScript('release'), false)
})

check('package.json 没闭合（正在编辑）：静默没有锚点，不抛', () => {
  assert.deepEqual(packageScriptAnchors('package.json', '{ "scripts": { "dev": "vite" '), [])
})

// ─────────────────────────── 模块与路径 ───────────────────────────

check('dirOf：根目录文件是空串，反斜杠也归一', () => {
  assert.equal(dirOf('pom.xml'), '')
  assert.equal(dirOf('order-service/pom.xml'), 'order-service')
  assert.equal(dirOf('a\\b\\c.java'), 'a/b')
})

// ─────────────────────────── 锚点 → 配置 ───────────────────────────

/**
 * 造 materialize 需要的外部事实。
 * @param overrides - 覆盖项。
 * @returns 事实对象。
 */
function facts(overrides = {}) {
  return {
    text: PACKAGE_JSON,
    modules: ['', 'order-service'],
    mavenWrapper: true,
    platform: 'linux',
    packageManager: 'pnpm',
    packageName: 'web',
    now: 1_700_000_000_000,
    ...overrides,
  }
}

const FILE = 'order-service/src/main/java/com/shop/order/OrderServiceApplication.java'

check('package.json 脚本 → <包管理器> run <脚本>，cwd 是包目录', () => {
  const result = materializeAnchor(
    { file: 'web/package.json', want: 'npm-script', script: 'dev' },
    facts({ text: PACKAGE_JSON }),
  )
  assert.equal(result.ok, true)
  assert.equal(result.config.kind, 'npm-script')
  assert.equal(result.config.cwd, 'web')
  assert.equal(result.config.name, 'web: dev')
  assert.deepEqual(result.config.run.argv, ['pnpm', 'run', 'dev'])
})

check('package.json 里没有那个脚本：拒绝', () => {
  const result = materializeAnchor(
    { file: 'web/package.json', want: 'npm-script', script: 'nope' },
    facts({ text: PACKAGE_JSON }),
  )
  assert.equal(result.ok, false)
  assert.match(result.reason, /no script named "nope"/)
})

check('锚点身份：同文件同脚本才算同一条配置', () => {
  const npmFacts = facts({ text: PACKAGE_JSON })
  const a = materializeAnchor({ file: 'web/package.json', want: 'npm-script', script: 'dev' }, npmFacts).config
  const b = materializeAnchor({ file: 'web/package.json', want: 'npm-script', script: 'dev' }, npmFacts).config
  assert.equal(anchorIdentity(a), anchorIdentity(b))
  const other = materializeAnchor({ file: 'web/package.json', want: 'npm-script', script: 'build' }, npmFacts).config
  assert.notEqual(anchorIdentity(a), anchorIdentity(other))
})

// ─────────────────────────── 名字 / id ───────────────────────────

check('uniqueName：重名追加 (2)、(3)', () => {
  assert.equal(uniqueName('app', []), 'app')
  assert.equal(uniqueName('app', ['app']), 'app (2)')
  assert.equal(uniqueName('app', ['app', 'app (2)']), 'app (3)')
})

check('makeConfigId 符合 storageDomain 的 key 规则', () => {
  const id = makeConfigId(1_700_000_000_000, 7)
  assert.match(id, /^cfg_[a-z0-9]+_[a-z0-9]+$/)
  assert.match(id, /^[a-zA-Z0-9_-]+$/)
})

check('stableHash：同输入同输出，不同输入不同输出', () => {
  assert.equal(stableHash('target:1'), stableHash('target:1'))
  assert.notEqual(stableHash('target:1'), stableHash('target:2'))
})

check('configFromDraft：缺省字段补齐，argv 复制而不是共享引用', () => {
  const argv = ['node', 'server.js']
  const config = configFromDraft({ name: 'server', run: { via: 'command', argv, display: 'node server.js' } }, 0)
  assert.equal(config.kind, 'command')
  assert.equal(config.origin, 'dialog')
  assert.equal(config.maxInstances, 1)
  assert.deepEqual(config.env, {})
  assert.notEqual(config.run.argv, argv)
})

// ─────────────────────────── 包管理器 ───────────────────────────

check('packageManager 字段优先于锁文件', () => {
  assert.equal(packageManagerFromField('{"packageManager":"pnpm@9.1.0"}'), 'pnpm')
  assert.equal(detectPackageManager('{"packageManager":"yarn@4"}', ['pnpm-lock.yaml']), 'yarn')
})

check('pnpm 优先于 npm（pnpm 工程里残留的 package-lock 不该把布局搞坏）', () => {
  assert.equal(detectPackageManager('{}', ['pnpm-lock.yaml', 'package-lock.json']), 'pnpm')
  assert.equal(detectPackageManager('{}', ['package-lock.json']), 'npm')
  assert.equal(detectPackageManager('{}', []), 'npm')
})

check('全局设置的 node.packageManager 只作为无锁文件时的兜底（票 11）', () => {
  // 没有声明/锁文件 → 用全局设置
  assert.equal(detectPackageManager('{}', [], 'pnpm'), 'pnpm')
  // 项目自己的 packageManager 字段优先
  assert.equal(detectPackageManager('{"packageManager":"yarn@4"}', [], 'pnpm'), 'yarn')
  // 锁文件优先
  assert.equal(detectPackageManager('{}', ['package-lock.json'], 'pnpm'), 'npm')
})

check('坏 JSON 不影响推断（退回锁文件）', () => {
  assert.equal(detectPackageManager('{oops', ['yarn.lock']), 'yarn')
})

// ─────────────────────────── 迁移 ───────────────────────────

const LEGACY_MAVEN = {
  key: 'target:order-service#main:OrderServiceApplication',
  targetId: 'target:order-service#main:OrderServiceApplication',
  label: 'OrderServiceApplication',
  kind: 'main',
  module: 'order-service',
  entryPoint: 'com.shop.order.OrderServiceApplication',
  argv: ['./mvnw', '-pl', 'order-service', 'spring-boot:run', '-Dspring-boot.run.main-class=com.shop.order.OrderServiceApplication'],
  cwd: '',
  expectedPort: 8083,
  source: 'manual',
  addedAt: 1,
}

const LEGACY_NODE = {
  key: 'target:web#script:dev',
  label: 'web · dev',
  kind: 'script',
  module: 'web',
  argv: ['pnpm', 'run', 'dev'],
  cwd: 'web',
  source: 'agent',
  addedAt: 2,
}

const LEGACY_COMPOSE = {
  key: 'target:infra#service:redis',
  label: 'redis',
  kind: 'service',
  module: 'infra',
  argv: ['docker', 'compose', 'up', 'redis'],
  cwd: 'infra',
  role: 'middleware',
  source: 'manual',
  addedAt: 3,
}

check('迁移：种类按旧 kind + argv 推断', () => {
  assert.equal(kindOfEntry(LEGACY_MAVEN, JAVA_MAPPINGS), 'spring-boot')
  assert.equal(kindOfEntry(LEGACY_NODE, JAVA_MAPPINGS), 'npm-script')
  assert.equal(kindOfEntry(LEGACY_COMPOSE, JAVA_MAPPINGS), 'compose')
})

check('迁移：执行方式按 argv[0] 判断，compose 永远是 compose', () => {
  assert.equal(viaOfEntry(LEGACY_MAVEN, 'spring-boot', JAVA_MAPPINGS), 'maven')
  assert.equal(viaOfEntry(LEGACY_NODE, 'npm-script', JAVA_MAPPINGS), 'command')
  assert.equal(viaOfEntry(LEGACY_COMPOSE, 'compose', JAVA_MAPPINGS), 'compose')
})

check('迁移：id 只由旧身份决定（迁两次落到同一条）', () => {
  const first = configFromPlanEntry(LEGACY_MAVEN, 1, JAVA_MAPPINGS)
  const second = configFromPlanEntry(LEGACY_MAVEN, 999, JAVA_MAPPINGS)
  assert.equal(first.id, second.id)
  assert.match(first.id, /^cfg_migrated_[a-z0-9]+$/)
})

check('迁移：argv 原样保留，display 是一行能粘回 shell 的命令', () => {
  const config = configFromPlanEntry(LEGACY_MAVEN, 1, JAVA_MAPPINGS)
  assert.deepEqual(config.run.argv, LEGACY_MAVEN.argv)
  assert.equal(config.run.display, formatCommand(LEGACY_MAVEN.argv))
  assert.equal(config.port.expected, 8083)
  assert.equal(config.origin, 'migration')
})

check('迁移整个列表：名字去重（两条同名不同来源也能分开）', () => {
  const configs = configsFromPlan(
    {
      workspaceRoot: '/w',
      updatedAt: 0,
      entries: [LEGACY_MAVEN, { ...LEGACY_MAVEN, key: 'target:x#main:OrderServiceApplication', targetId: 'target:x#main:OrderServiceApplication' }],
    },
    1,
  )
  assert.equal(configs.length, 2)
  assert.deepEqual(
    configs.map((item) => item.name),
    ['OrderServiceApplication', 'OrderServiceApplication (2)'],
  )
  assert.notEqual(configs[0].id, configs[1].id)
})

check('迁移：stale 条目不丢（启动会失败，但用户看得见）', () => {
  const config = configFromPlanEntry({ ...LEGACY_NODE, stale: 'not-found' }, 1, JAVA_MAPPINGS)
  assert.deepEqual(config.run.argv, ['pnpm', 'run', 'dev'])
})

// ─────────────────────────── 工具链 ───────────────────────────

check('jdkHomeOf：目录 / bin / java 可执行文件三种写法都归一到 JAVA_HOME', () => {
  assert.equal(jdkHomeOf('/usr/lib/jvm/java-21', 'linux'), '/usr/lib/jvm/java-21')
  assert.equal(jdkHomeOf('/usr/lib/jvm/java-21/', 'linux'), '/usr/lib/jvm/java-21')
  assert.equal(jdkHomeOf('/usr/lib/jvm/java-21/bin', 'linux'), '/usr/lib/jvm/java-21')
  assert.equal(jdkHomeOf('/usr/lib/jvm/java-21/bin/java', 'linux'), '/usr/lib/jvm/java-21')
  assert.equal(jdkHomeOf('C:\\env\\jdk21\\bin\\java.exe', 'win32'), 'C:\\env\\jdk21')
})

check('工具链 id 稳定且带种类前缀', () => {
  assert.equal(toolchainId('jdk', '/jdk'), toolchainId('jdk', '/jdk'))
  assert.match(toolchainId('jdk', '/jdk'), /^jdk_[a-z0-9]+$/)
  assert.notEqual(toolchainId('jdk', '/jdk'), toolchainId('maven', '/jdk'))
})

/** 造一个登记表（全局设置里的路径）。★ 票 01（环境 v2）：不读环境变量。 */
function registry(jdk) {
  const table = new ToolchainRegistry()
  table.seed({ jdkPath: jdk })
  return table
}

check('覆盖链：配置的 ref 优先于工作区，工作区优先于全局默认', () => {
  const table = new ToolchainRegistry()
  const globalJdk = table.register({ id: 'jdk_global', kind: 'jdk', path: '/global-jdk', source: 'detected' })
  const workJdk = table.register({ id: 'jdk_work', kind: 'jdk', path: '/work-jdk', source: 'manual' })
  const configJdk = table.register({ id: 'jdk_cfg', kind: 'jdk', path: '/cfg-jdk', source: 'manual' })

  assert.equal(resolveToolchain(table, { jdk: configJdk.id }, { jdk: workJdk.id }).jdk.path, '/cfg-jdk')
  assert.equal(resolveToolchain(table, undefined, { jdk: workJdk.id }).jdk.path, '/work-jdk')
  assert.equal(resolveToolchain(table, undefined, undefined).jdk.path, '/global-jdk')
})

check('覆盖链：引用了本机不存在的 id（换机器了）也能落到可用的那个', () => {
  const table = registry('/jdk21')
  const resolved = resolveToolchain(table, { jdk: 'jdk_from_another_machine' })
  assert.ok(resolved.jdk !== undefined)
  assert.equal(resolved.jdk.path, '/jdk21')
})

check('★ 注入：JAVA_HOME 写对，PATH 是**前置**而不是替换', () => {
  const table = registry('/usr/lib/jvm/java-21')
  const resolved = resolveToolchain(table)
  const env = toolchainEnv(resolved, { PATH: '/usr/bin:/bin', HOME: '/home/me' }, 'linux')
  assert.equal(env.JAVA_HOME, '/usr/lib/jvm/java-21')
  assert.equal(env.HOME, '/home/me')
  assert.match(env.PATH, /^\/usr\/lib\/jvm\/java-21\/bin:/)
  assert.match(env.PATH, /:\/usr\/bin:\/bin$/)
  // ★ 票 14：核心不再认识 Maven 的环境键 —— 由 Maven 工具链规格的 envOf 产出。
  assert.equal(env.MAVEN_HOME, undefined)
})

check('注入：Windows 用分号分隔 PATH', () => {
  const table = new ToolchainRegistry()
  table.seed({ jdkPath: 'C:\\jdk21' })
  const env = toolchainEnv(resolveToolchain(table), { PATH: 'C:\\Windows' }, 'win32')
  assert.equal(env.JAVA_HOME, 'C:\\jdk21')
  assert.match(env.PATH, /^C:\\jdk21\\bin;C:\\Windows$/)
})

check('注入：核心的 toolchainEnv 不再注入任何 Maven 键（票 14：归规格 envOf）', () => {
  const table = new ToolchainRegistry()
  table.seed({})
  const env = toolchainEnv(resolveToolchain(table), { PATH: '/usr/bin' }, 'linux')
  assert.equal(env.MAVEN_HOME, undefined)
  assert.equal(env.PATH, '/usr/bin')
})

check('describeToolchain：日志头那一行用的是人看得懂的名字', () => {
  const table = new ToolchainRegistry()
  table.seed({ jdkPath: '/usr/lib/jvm/java-21' })
  const line = describeToolchain(resolveToolchain(table))
  assert.match(line, /JDK java-21/)
})

// ─────────────────────────── 结果 ───────────────────────────

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
