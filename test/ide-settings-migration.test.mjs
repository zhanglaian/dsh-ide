// v1 语言服务设置 → Language Platform v2 设置迁移（scripts/migrate-ide-settings.mjs）回归。
//
// 所有文件用例都在 mkdtemp 临时 home / ideHome / workspace 下工作，不读写真实 `~/.dsh`；
// CLI 子进程只注入临时 HOME / DSH_IDE_HOME 或显式 --from/--to，并清理可能影响默认
// 目标路径的环境变量。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  LEGACY_SERVICE_PROVIDERS,
  MIGRATION_REPORT_NAME,
  formatMigrationPlan,
  helpText,
  main,
  migrateIdeLanguageSettings,
  migrateLegacyLanguageSettings,
  parseArgs,
  resolveMigrationPaths,
} from '../scripts/migrate-ide-settings.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate-ide-settings.mjs')

// ────────────────────────────── 测试辅助 ──────────────────────────────

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function writeJson(path, value) {
  write(path, `${JSON.stringify(value, null, 2)}\n`)
}

function makeLegacy(values) {
  return { version: 1, values }
}

function emptyNew() {
  return { version: 1, global: {}, project: {} }
}

/** 调纯函数：默认给空的新设置对象，避免每个用例都写 version/global/project。 */
function migrate(options) {
  return migrateLegacyLanguageSettings({ existingNew: emptyNew(), ...options })
}

function changeOf(result, layer, providerId, root) {
  return result.changes.find(
    (change) =>
      change.layer === layer &&
      change.providerId === providerId &&
      (root === undefined || change.root === root),
  )
}

function fieldsOf(result, layer, providerId, root) {
  return changeOf(result, layer, providerId, root)?.fields
}

function warningText(result) {
  return result.warnings.join('\n')
}

/** 临时 home / work / ideHome 布局（不触碰真实 home）。 */
function layoutOf(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ide-settings-migrate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const work = join(root, 'work')
  const ideHome = join(home, '.dsh', 'dshIDE')
  mkdirSync(work, { recursive: true })
  return {
    root,
    home,
    work,
    ideHome,
    from: join(ideHome, 'settings.json'),
    to: join(ideHome, 'language-platform-settings.json'),
    report: join(ideHome, MIGRATION_REPORT_NAME),
    project: join(work, '.dshremote', 'project.json'),
  }
}

function runCli(args, { cwd, env = {}, input } = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    input,
    timeout: 20_000,
    env: { PATH: process.env.PATH ?? '', ...env },
  })
}

function capture() {
  let stdout = ''
  let stderr = ''
  return {
    stdout: {
      write(chunk) {
        stdout += String(chunk)
        return true
      },
    },
    stderr: {
      write(chunk) {
        stderr += String(chunk)
        return true
      },
    },
    read() {
      return { stdout, stderr }
    },
  }
}

async function runMain(argv, io = {}) {
  const out = capture()
  const code = await main(argv, {
    env: {},
    home: io.home,
    cwd: io.cwd,
    now: io.now,
    isTTY: io.isTTY ?? false,
    confirm: io.confirm,
    stdout: out.stdout,
    stderr: out.stderr,
    stdin: { isTTY: io.isTTY ?? false },
  })
  return { code, ...out.read() }
}

// ────────────────────────────── 路径与参数 ──────────────────────────────

test('resolver：默认 <home>/.dsh/dshIDE 下的旧/新文件；DSH_IDE_HOME / DSH_LANGUAGE_PLATFORM_SETTINGS 覆盖；--from/--to 优先', () => {
  assert.deepEqual(resolveMigrationPaths({ env: {}, home: '/home/u', cwd: '/work' }), {
    from: '/home/u/.dsh/dshIDE/settings.json',
    to: '/home/u/.dsh/dshIDE/language-platform-settings.json',
    ideHome: '/home/u/.dsh/dshIDE',
  })

  const ideOverride = resolveMigrationPaths({
    env: { DSH_IDE_HOME: '  /data/ide  ' },
    home: '/home/u',
    cwd: '/work',
  })
  assert.equal(ideOverride.ideHome, '/data/ide')
  assert.equal(ideOverride.from, '/data/ide/settings.json')
  assert.equal(ideOverride.to, '/data/ide/language-platform-settings.json')

  const blankIdeOverride = resolveMigrationPaths({ env: { DSH_IDE_HOME: '   ' }, home: '/home/u', cwd: '/work' })
  assert.equal(blankIdeOverride.ideHome, '/home/u/.dsh/dshIDE')

  const settingsOverride = resolveMigrationPaths({
    env: { DSH_LANGUAGE_PLATFORM_SETTINGS: '/custom/new.json' },
    home: '/home/u',
    cwd: '/work',
  })
  assert.equal(settingsOverride.from, '/home/u/.dsh/dshIDE/settings.json')
  assert.equal(settingsOverride.to, '/custom/new.json')

  const explicit = resolveMigrationPaths({
    from: 'rel/old.json',
    to: 'rel/new.json',
    env: { DSH_IDE_HOME: '/ignored', DSH_LANGUAGE_PLATFORM_SETTINGS: '/ignored.json' },
    home: '/home/u',
    cwd: '/work',
  })
  assert.equal(explicit.from, '/work/rel/old.json')
  assert.equal(explicit.to, '/work/rel/new.json')

  const relativeIdeOverride = resolveMigrationPaths({
    env: { DSH_IDE_HOME: 'relative/ide' },
    home: '/home/u',
    cwd: '/work',
  })
  assert.equal(relativeIdeOverride.ideHome, '/work/relative/ide')
})

test('参数：--project 可重复、--from= / --to= / --no-project / --dry-run / --yes / --help；冲突与未知参数报错', () => {
  assert.deepEqual(
    parseArgs([
      '--from=old.json',
      '--to',
      'new.json',
      '--project',
      '/w/a',
      '--project=/w/b',
      '--dry-run',
      '--yes',
    ]),
    {
      from: 'old.json',
      to: 'new.json',
      projects: ['/w/a', '/w/b'],
      noProject: false,
      dryRun: true,
      yes: true,
      help: false,
    },
  )
  assert.equal(parseArgs(['--help']).help, true)
  assert.equal(parseArgs(['--no-project']).noProject, true)
  assert.throws(() => parseArgs(['--no-project', '--project', '/w/a']), /不能与 --project 同时使用/)
  assert.throws(() => parseArgs(['--from']), /需要一个路径参数/)
  assert.throws(() => parseArgs(['--project=']), /需要一个路径参数/)
  assert.throws(() => parseArgs(['--mystery']), /未知参数/)
})

// ────────────────────────────── 纯函数：全局映射 ──────────────────────────────

test('global：四语言 enabled + manual server 路径；TS/Vue typescriptPath；Java jdkPath 一并迁移', () => {
  const result = migrate({
    legacyValues: {
      'java.enabled': 'false',
      'java.server.mode': 'manual',
      'java.server.path': '/opt/jdtls',
      'java.jdk.mode': 'manual',
      'java.jdk.path': '/jdk/21',
      'python.enabled': 'false',
      'python.server.mode': 'manual',
      'python.server.path': '/opt/pyright',
      'typescript.enabled': 'false',
      'typescript.server.mode': 'manual',
      'typescript.server.path': '/opt/tsserver',
      'typescript.typescript.mode': 'manual',
      'typescript.typescript.path': '/sdk/ts',
      'vue.server.mode': 'manual',
      'vue.server.path': '/opt/vue-server',
      'vue.typescript.mode': 'manual',
      'vue.typescript.path': '/sdk/vue-ts',
    },
  })
  assert.deepEqual(result.warnings, [])
  assert.equal(result.changes.length, 4)
  assert.deepEqual(result.nextNew, {
    version: 1,
    global: {
      'java#jdtls': { enabled: false, binary: { path: '/opt/jdtls' }, jdkPath: '/jdk/21' },
      'python#pyright': { enabled: false, binary: { path: '/opt/pyright' } },
      'typescript#language-server': {
        enabled: false,
        binary: { path: '/opt/tsserver' },
        typescriptPath: '/sdk/ts',
      },
      'vue#language-server': { binary: { path: '/opt/vue-server' }, typescriptPath: '/sdk/vue-ts' },
    },
    project: {},
  })
  assert.deepEqual(
    result.changes.map((change) => [change.layer, change.providerId]),
    [
      ['global', 'java#jdtls'],
      ['global', 'python#pyright'],
      ['global', 'typescript#language-server'],
      ['global', 'vue#language-server'],
    ],
  )
  assert.deepEqual(changeOf(result, 'global', 'java#jdtls').legacyKeys, [
    'java.enabled',
    'java.server.mode',
    'java.server.path',
    'java.jdk.mode',
    'java.jdk.path',
  ])
})

test('global：Java / TypeScript / Vue 的 server 路径回退服务级 path；server.path 存在时优先并告警未采用的回退', () => {
  const fallback = migrate({
    legacyValues: {
      'java.server.mode': 'manual',
      'java.path': '/opt/java-home',
      'typescript.server.mode': 'manual',
      'typescript.path': '/opt/ts-server',
      'vue.server.mode': 'manual',
      'vue.path': '/opt/vue-server',
    },
  })
  assert.deepEqual(fallback.nextNew.global['java#jdtls'], { binary: { path: '/opt/java-home' } })
  assert.deepEqual(fallback.nextNew.global['typescript#language-server'], {
    binary: { path: '/opt/ts-server' },
  })
  assert.deepEqual(fallback.nextNew.global['vue#language-server'], { binary: { path: '/opt/vue-server' } })
  assert.equal(fallback.warnings.length, 0)
  assert.deepEqual(changeOf(fallback, 'global', 'java#jdtls').legacyKeys, [
    'java.server.mode',
    'java.path',
  ])
  assert.deepEqual(changeOf(fallback, 'global', 'typescript#language-server').legacyKeys, [
    'typescript.server.mode',
    'typescript.path',
  ])
  assert.deepEqual(changeOf(fallback, 'global', 'vue#language-server').legacyKeys, [
    'vue.server.mode',
    'vue.path',
  ])

  const serverWins = migrate({
    legacyValues: {
      'typescript.server.mode': 'manual',
      'typescript.server.path': '/opt/server',
      'typescript.path': '/opt/fallback',
    },
  })
  assert.equal(serverWins.nextNew.global['typescript#language-server'].binary.path, '/opt/server')
  assert.match(warningText(serverWins), /typescript\.path="\/opt\/fallback".*未被采用/)
})

test('global python.path：单独的 python.path 视为工具链解释器键；manual 无 server.path 时只告警不迁；显式 server.path 优先', () => {
  const toolchainOnly = migrate({
    legacyValues: {
      'python.path': '/usr/bin/python3',
      'python.venv': '/venv',
      'python.packageManager': 'uv',
    },
  })
  assert.equal(toolchainOnly.changes.length, 0)
  assert.deepEqual(toolchainOnly.warnings, [])
  assert.deepEqual(toolchainOnly.nextNew, emptyNew())

  const ambiguous = migrate({
    legacyValues: {
      'python.server.mode': 'manual',
      'python.path': '/usr/bin/python3',
    },
  })
  assert.equal(ambiguous.changes.length, 0)
  assert.equal(ambiguous.nextNew.global['python#pyright'], undefined)
  assert.match(warningText(ambiguous), /python\.path="\/usr\/bin\/python3".*含义不明确/)
  assert.match(warningText(ambiguous), /binary\.path/)

  const explicit = migrate({
    legacyValues: {
      'python.server.mode': 'manual',
      'python.server.path': '/opt/pyright-langserver',
      'python.path': '/usr/bin/python3',
    },
  })
  assert.deepEqual(explicit.nextNew.global['python#pyright'], {
    binary: { path: '/opt/pyright-langserver' },
  })
  assert.deepEqual(explicit.warnings, [])

  const manualEmpty = migrate({
    legacyValues: {
      'python.server.mode': 'manual',
    },
  })
  assert.equal(manualEmpty.changes.length, 0)
  assert.match(warningText(manualEmpty), /python\.server\.mode=manual/)
  assert.match(warningText(manualEmpty), /binary\.path/)
})

test('global：manual 无路径警告；auto（或未设置）下的旧 path 不迁移并给 warning；jdk/typescript artifact 同理', () => {
  const result = migrate({
    legacyValues: {
      'java.server.mode': 'manual',
      'java.jdk.mode': 'manual',
      'typescript.server.mode': 'auto',
      'typescript.server.path': '/ignored/server',
      'typescript.path': '/ignored/service-path',
      'typescript.typescript.mode': 'auto',
      'typescript.typescript.path': '/ignored/sdk',
      'vue.typescript.mode': 'manual',
    },
  })
  assert.equal(result.changes.length, 0)
  assert.deepEqual(result.nextNew, emptyNew())
  const text = warningText(result)
  assert.match(text, /java\.server\.mode=manual.*binary\.path/)
  assert.match(text, /java\.jdk\.mode=manual.*jdkPath/)
  assert.match(text, /vue\.typescript\.mode=manual.*typescriptPath/)
  assert.match(text, /typescript\.server\.path="\/ignored\/server".*mode=auto.*binary\.path/)
  assert.match(text, /typescript\.path="\/ignored\/service-path".*mode=auto.*binary\.path/)
  assert.match(text, /typescript\.typescript\.path="\/ignored\/sdk".*mode=auto.*typescriptPath/)

  // 未写 mode 时默认 auto：有 path 也不迁成手动。
  const noMode = migrate({
    legacyValues: {
      'java.jdk.path': '/jdk/manual-without-mode',
      'java.server.path': '/jdtls-without-mode',
      'vue.typescript.path': '/sdk-without-mode',
    },
  })
  assert.equal(noMode.changes.length, 0)
  assert.match(warningText(noMode), /java\.server\.path.*mode=auto/)
  assert.match(warningText(noMode), /java\.jdk\.path.*jdk\.mode=auto/)
  assert.match(warningText(noMode), /vue\.typescript\.path.*typescript\.mode=auto/)
})

test('global：version / installPolicy / trace、Python 解释器 artifact、未知服务/字段/artifact、损坏值都汇总 warning；工具链键不误报', () => {
  const result = migrate({
    legacyValues: {
      'java.version': '1.2.3',
      'java.installPolicy': 'ask',
      'java.trace': 'verbose',
      'python.python.mode': 'manual',
      'python.python.path': '/usr/bin/python',
      'go.enabled': 'false',
      'go.server.mode': 'manual',
      'ruby.path': '/ruby',
      'java.weirdField': 'x',
      'java.other.mode': 'manual',
      'java.extra.path.deep': 'x',
      'java.enabled': true,
      'java.server.mode': 42,
      'python.server.path': ['/not', 'a', 'string'],
      // 工具链 / 非语言服务键：继续由旧/新工具链读取，迁移不碰也不应误报。
      'jdk.path': '/jdk-toolchain',
      'maven.command': 'mvn',
      'gradle.command': 'gradle',
      'node.path': '/node',
      'node.packageManager': 'pnpm',
      'python.venv': '/venv',
      'python.packageManager': 'uv',
    },
  })
  assert.equal(result.changes.length, 0)
  const text = warningText(result)
  assert.match(text, /java\.version="1\.2\.3".*version/)
  assert.match(text, /java\.installPolicy="ask".*installPolicy/)
  assert.match(text, /java\.trace="verbose".*trace/)
  assert.match(text, /python\.python\.mode=manual.*Python 解释器 artifact/)
  assert.match(text, /python\.python\.path="\/usr\/bin\/python".*不能映射到 pyright 的 binary\.path/)
  assert.match(text, /未知语言服务设置 go\.enabled="false"/)
  assert.match(text, /未知语言服务设置 go\.server\.mode="manual"/)
  assert.match(text, /未知语言服务设置 ruby\.path="\/ruby"/)
  assert.match(text, /未知字段：java\.weirdField="x"/)
  assert.match(text, /未知 artifact：java\.other\.mode="manual"/)
  assert.match(text, /未知字段：java\.extra\.path\.deep="x"/)
  assert.match(text, /java\.enabled.*不是字符串.*boolean/)
  assert.match(text, /java\.server\.mode.*不是字符串.*number/)
  assert.match(text, /python\.server\.path.*不是字符串.*array/)
  for (const key of [
    'jdk.path',
    'maven.command',
    'gradle.command',
    'node.path',
    'node.packageManager',
    'python.venv',
    'python.packageManager',
  ]) {
    assert.doesNotMatch(text, new RegExp(`${key.replaceAll('.', '\\.')}=`), `不应把工具链键 ${key} 当作语言服务设置报告`)
  }
})

test('global：非法 enabled / mode 值给 warning 并忽略（不猜测 true / manual）', () => {
  const result = migrate({
    legacyValues: {
      'java.enabled': 'yes',
      'java.server.mode': 'sometimes',
      'java.server.path': '/opt/jdtls',
      'python.server.mode': 'MANUAL',
      'vue.jdk.mode': 'manual', // vue 不使用 jdk artifact
      'typescript.typescript.mode': 'force',
    },
  })
  assert.equal(result.changes.length, 0)
  const text = warningText(result)
  assert.match(text, /java\.enabled="yes".*不是 "true"\/"false"/)
  assert.match(text, /java\.server\.mode="sometimes".*不是 "auto"\/"manual"/)
  assert.match(text, /python\.server\.mode="MANUAL".*不是 "auto"\/"manual"/)
  assert.match(text, /typescript\.typescript\.mode="force".*不是 "auto"\/"manual"/)
  assert.match(text, /未知 artifact：vue\.jdk\.mode="manual"/)
})

// ────────────────────────────── 纯函数：项目覆盖 ──────────────────────────────

test('project：manual 路径 / enabled / 全局 manual mode 下仅覆盖 path；多 root 互不串、不复制全局值到未覆盖项目', () => {
  const result = migrate({
    legacyValues: {
      'java.enabled': 'false',
      'java.server.mode': 'manual',
      'java.server.path': '/global/jdtls',
      'python.server.mode': 'manual',
      'python.server.path': '/global/pyright',
      'typescript.typescript.mode': 'manual',
      'typescript.typescript.path': '/global/ts-sdk',
    },
    legacyProjects: [
      {
        root: '/ws/a',
        languageServices: {
          java: { 'server.mode': 'manual', 'server.path': '/ws/a/jdtls', enabled: 'true' },
          python: { 'server.mode': 'manual', 'server.path': '/ws/a/pyright' },
          typescript: { 'typescript.path': '/ws/a/ts-sdk' }, // mode 继承全局 manual
        },
      },
      {
        root: '/ws/b',
        languageServices: {
          java: { 'server.mode': 'manual', 'server.path': '/ws/b/jdtls' },
        },
      },
      {
        root: '/ws/c',
        languageServices: {
          java: { enabled: 'true' }, // 只有 enabled；不得把全局 binary.path 复制进项目
        },
      },
    ],
  })
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(result.nextNew.global, {
    'java#jdtls': { enabled: false, binary: { path: '/global/jdtls' } },
    'python#pyright': { binary: { path: '/global/pyright' } },
    'typescript#language-server': { typescriptPath: '/global/ts-sdk' },
  })
  assert.deepEqual(result.nextNew.project, {
    '/ws/a': {
      'java#jdtls': { enabled: true, binary: { path: '/ws/a/jdtls' } },
      'python#pyright': { binary: { path: '/ws/a/pyright' } },
      'typescript#language-server': { typescriptPath: '/ws/a/ts-sdk' },
    },
    '/ws/b': {
      'java#jdtls': { binary: { path: '/ws/b/jdtls' } },
    },
    '/ws/c': {
      'java#jdtls': { enabled: true },
    },
  })
  assert.equal(changeOf(result, 'project', 'java#jdtls', '/ws/c').fields.binary, undefined)
  assert.equal(changeOf(result, 'project', 'python#pyright', '/ws/c'), undefined)
})

test('project：enabled 覆盖语义（true 可覆盖全局 false；与全局相同则不必写；false 可覆盖默认 true）', () => {
  const result = migrate({
    legacyValues: {
      'java.enabled': 'false',
      'typescript.enabled': 'false',
      'python.enabled': 'true',
    },
    legacyProjects: [
      {
        root: '/ws/a',
        languageServices: {
          java: { enabled: 'true' },
          python: { enabled: 'true' },
          typescript: { enabled: 'false' },
        },
      },
      {
        root: '/ws/b',
        languageServices: {
          java: { enabled: 'false' },
          python: { enabled: 'false' },
          vue: { enabled: 'true' },
        },
      },
    ],
  })
  assert.deepEqual(result.nextNew.global, {
    'java#jdtls': { enabled: false },
    'typescript#language-server': { enabled: false },
  })
  assert.deepEqual(result.nextNew.project, {
    '/ws/a': { 'java#jdtls': { enabled: true } },
    '/ws/b': { 'python#pyright': { enabled: false } },
  })
  assert.equal(result.warnings.length, 0)
})

test('project：旧 server 路径优先级沿用（项目 server.path → 全局 server.path → 项目 path → 全局 path）', () => {
  // 全局 server.path 优先于项目服务级 path：项目 path 未被采用，不得覆盖全局手动路径。
  const globalServerWins = migrate({
    legacyValues: {
      'java.server.mode': 'manual',
      'java.server.path': '/global/server',
    },
    legacyProjects: [{ root: '/ws/p', languageServices: { java: { path: '/project/service-path' } } }],
  })
  assert.equal(globalServerWins.nextNew.global['java#jdtls'].binary.path, '/global/server')
  assert.equal(globalServerWins.nextNew.project['/ws/p'], undefined)
  assert.match(warningText(globalServerWins), /languageServices\.java\.path="\/project\/service-path".*全局 server\.path 优先/)

  // 全局只有服务级 path 时，项目服务级 path 优先于全局兜底。
  const projectFallbackWins = migrate({
    legacyValues: {
      'java.server.mode': 'manual',
      'java.path': '/global/service-path',
    },
    legacyProjects: [{ root: '/ws/p', languageServices: { java: { path: '/project/service-path' } } }],
  })
  assert.equal(projectFallbackWins.nextNew.global['java#jdtls'].binary.path, '/global/service-path')
  assert.deepEqual(projectFallbackWins.nextNew.project['/ws/p'], {
    'java#jdtls': { binary: { path: '/project/service-path' } },
  })
  assert.equal(projectFallbackWins.warnings.length, 0)

  // 项目 server.path 优先于项目服务级 path；后者未采用并告警。
  const projectServerWins = migrate({
    legacyProjects: [
      {
        root: '/ws/p',
        languageServices: {
          java: { 'server.mode': 'manual', 'server.path': '/project/server', path: '/project/fallback' },
        },
      },
    ],
  })
  assert.deepEqual(projectServerWins.nextNew.project['/ws/p'], {
    'java#jdtls': { binary: { path: '/project/server' } },
  })
  assert.match(
    warningText(projectServerWins),
    /未被采用：更优先的 languageServices\.java\.server\.path 已生效/,
  )

  // 项目 manual 但没有项目级路径，全局 manual 路径已迁到 global：不复制到项目、不额外告警。
  const inherited = migrate({
    legacyValues: {
      'java.server.mode': 'manual',
      'java.server.path': '/global/server',
    },
    legacyProjects: [{ root: '/ws/i', languageServices: { java: { 'server.mode': 'manual' } } }],
  })
  assert.equal(inherited.nextNew.global['java#jdtls'].binary.path, '/global/server')
  assert.equal(inherited.nextNew.project['/ws/i'], undefined)
  assert.equal(inherited.warnings.length, 0)
})

test('project：mode=auto 覆盖全局 manual 路径 → 迁成项目层显式空串（回自动），不 warning；其它字段仍迁移', () => {
  const result = migrate({
    legacyValues: {
      'java.enabled': 'false',
      'java.server.mode': 'manual',
      'java.server.path': '/global/jdtls',
      'java.jdk.mode': 'manual',
      'java.jdk.path': '/global-jdk',
      'typescript.typescript.mode': 'manual',
      'typescript.typescript.path': '/global-sdk',
      'vue.typescript.mode': 'manual',
      'vue.typescript.path': '/global-vue-sdk',
    },
    legacyProjects: [
      {
        root: '/ws/a',
        languageServices: {
          java: { 'server.mode': 'auto', 'jdk.mode': 'auto', enabled: 'true' },
          typescript: { 'typescript.mode': 'auto' },
          vue: { 'typescript.mode': 'auto' },
        },
      },
    ],
  })
  assert.deepEqual(result.nextNew.global['java#jdtls'], {
    enabled: false,
    binary: { path: '/global/jdtls' },
    jdkPath: '/global-jdk',
  })
  assert.equal(result.nextNew.global['typescript#language-server'].typescriptPath, '/global-sdk')
  assert.equal(result.nextNew.global['vue#language-server'].typescriptPath, '/global-vue-sdk')
  // 项目层显式空串覆盖全局手动路径（空 = 自动）；字段真实存在，不是缺失继承全局。
  assert.deepEqual(result.nextNew.project['/ws/a'], {
    'java#jdtls': { enabled: true, binary: { path: '' }, jdkPath: '' },
    'typescript#language-server': { typescriptPath: '' },
    'vue#language-server': { typescriptPath: '' },
  })
  assert.equal(Object.hasOwn(result.nextNew.project['/ws/a']['java#jdtls'].binary, 'path'), true)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.skipped.length, 0)
})

test('project：mode=auto 但没有全局手动路径 → 不写多余的项目空串覆盖，也不 warning', () => {
  const result = migrate({
    legacyProjects: [
      {
        root: '/ws/a',
        languageServices: {
          java: { 'server.mode': 'auto', 'jdk.mode': 'auto' },
          typescript: { 'typescript.mode': 'auto' },
          vue: { 'typescript.mode': 'auto' },
        },
      },
    ],
  })
  assert.deepEqual(result.nextNew.project, {})
  assert.equal(result.changes.length, 0)
  assert.deepEqual(result.warnings, [])
})

test('project：显式 manual 无路径 / 全局 auto 有旧 path 等不可表达组合给 warning，不静默复制全局值或保留成手动', () => {
  // 项目显式 manual 但没有项目级路径，全局只有 auto 下的旧 path（未迁移）：不能无提示变成自动或复制旧值。
  const reliesOnAutoGlobalPath = migrate({
    legacyValues: {
      'java.server.mode': 'auto',
      'java.server.path': '/stale-global-server',
      'java.path': '/stale-global-fallback',
    },
    legacyProjects: [{ root: '/ws/m', languageServices: { java: { 'server.mode': 'manual' } } }],
  })
  assert.equal(reliesOnAutoGlobalPath.nextNew.global['java#jdtls'], undefined)
  assert.equal(reliesOnAutoGlobalPath.nextNew.project['/ws/m'], undefined)
  const text = warningText(reliesOnAutoGlobalPath)
  assert.match(text, /项目 "\/ws\/m".*languageServices\.java\.server\.mode.*手动路径|项目 "\/ws\/m".*languageServices\.java\.server\.mode.*manual/)
  assert.match(text, /\/stale-global-server/)
  assert.match(text, /binary\.path/)

  // 项目显式 manual、哪里都没有路径：manual 空路径明确告警。
  const emptyManual = migrate({
    legacyProjects: [{ root: '/ws/e', languageServices: { java: { 'server.mode': 'manual' } } }],
  })
  assert.equal(emptyManual.changes.length, 0)
  assert.match(warningText(emptyManual), /项目 "\/ws\/e".*languageServices\.java\.server\.mode=manual.*binary\.path/)

  // 项目 manual 只设 jdk.mode / typescript.mode 而没有 path：各自告警，也不写入空值。
  const emptyArtifacts = migrate({
    legacyProjects: [
      {
        root: '/ws/e',
        languageServices: {
          java: { 'jdk.mode': 'manual' },
          typescript: { 'typescript.mode': 'manual' },
        },
      },
    ],
  })
  assert.equal(emptyArtifacts.changes.length, 0)
  assert.match(warningText(emptyArtifacts), /languageServices\.java\.jdk\.mode=manual.*jdkPath/)
  assert.match(warningText(emptyArtifacts), /languageServices\.typescript\.typescript\.mode=manual.*typescriptPath/)

  // 全局 manual 空路径：全局告警覆盖继承的项目，不再无谓地给项目重复 warning。
  const globalEmpty = migrate({
    legacyValues: { 'java.server.mode': 'manual' },
    legacyProjects: [{ root: '/ws/i', languageServices: { java: {} } }],
  })
  assert.equal(globalEmpty.changes.length, 0)
  assert.match(warningText(globalEmpty), /旧设置 java\.server\.mode=manual/)
  assert.equal((warningText(globalEmpty).match(/java\.server\.mode/g) ?? []).length, 1)

  // 项目也显式写了 manual 但全局空路径：项目层再给一条 warning（明确项目覆盖本身无路径）。
  const globalAndProjectEmpty = migrate({
    legacyValues: { 'java.server.mode': 'manual' },
    legacyProjects: [{ root: '/ws/i', languageServices: { java: { 'server.mode': 'manual' } } }],
  })
  assert.match(warningText(globalAndProjectEmpty), /项目 "\/ws\/i".*languageServices\.java\.server\.mode=manual/)
})

test('project：Python 标准 path 是 languageServices 下的显式语言服务字段（可回退）；Python 解释器 artifact 不映射并告警', () => {
  const fallback = migrate({
    legacyProjects: [
      {
        root: '/ws/py',
        languageServices: {
          python: { 'server.mode': 'manual', path: '/ws/py/pyright-langserver' },
        },
      },
    ],
  })
  assert.deepEqual(fallback.nextNew.project['/ws/py'], {
    'python#pyright': { binary: { path: '/ws/py/pyright-langserver' } },
  })
  assert.equal(fallback.warnings.length, 0)

  const interpreterArtifact = migrate({
    legacyProjects: [
      {
        root: '/ws/py',
        languageServices: {
          python: {
            'python.mode': 'manual',
            'python.path': '/usr/bin/python3',
            enabled: 'false',
          },
        },
      },
    ],
  })
  // 解释器 artifact 忽略；enabled 仍可迁移。
  assert.deepEqual(interpreterArtifact.nextNew.project['/ws/py'], {
    'python#pyright': { enabled: false },
  })
  const text = warningText(interpreterArtifact)
  assert.match(text, /languageServices\.python\.python\.mode=manual.*Python 解释器 artifact/)
  assert.match(text, /languageServices\.python\.python\.path="\/usr\/bin\/python3".*binary\.path/)
  assert.doesNotMatch(warningText(interpreterArtifact), /"binary":\{"path":"\/usr\/bin\/python3"\}/)

  // 项目 manual 依赖全局 python.path（工具链歧义键）时只告警，不迁为 pyright 服务器。
  const ambiguousGlobalFallback = migrate({
    legacyValues: { 'python.path': '/usr/bin/python3' },
    legacyProjects: [
      {
        root: '/ws/py',
        languageServices: { python: { 'server.mode': 'manual' } },
      },
    ],
  })
  assert.equal(ambiguousGlobalFallback.changes.length, 0)
  assert.match(warningText(ambiguousGlobalFallback), /项目 "\/ws\/py".*languageServices\.python\.server\.mode=manual.*python\.path="\/usr\/bin\/python3"/)
})

test('project：不支持的旧键、未知服务/字段/artifact、非字符串值与非法 mode/enabled 都 warning；非法 mode 按旧逻辑回退全局', () => {
  const result = migrate({
    legacyValues: {
      'java.server.mode': 'manual',
      'java.server.path': '/global/jdtls',
    },
    legacyProjects: [
      {
        root: '/ws/x',
        languageServices: {
          java: {
            'server.mode': 'sometimes',
            'server.path': '/project/jdtls',
            enabled: 1,
            'trace': 'verbose',
            'installPolicy': 'ask',
            'version': '2.0.0',
            unknownField: 'v',
            'other.mode': 'manual',
          },
          go: { enabled: 'false', 'server.mode': 'manual' },
        },
      },
      { root: '/ws/bad', languageServices: [] },
    ],
  })
  // 非法 mode 忽略并回退到全局 manual；项目显式 server.path 仍迁移。
  assert.deepEqual(result.nextNew.project['/ws/x'], {
    'java#jdtls': { binary: { path: '/project/jdtls' } },
  })
  const text = warningText(result)
  assert.match(text, /项目 "\/ws\/x".*languageServices\.java\.server\.mode="sometimes".*不是 "auto"\/"manual"/)
  assert.match(text, /项目 "\/ws\/x".*languageServices\.java\.enabled.*不是字符串.*number/)
  assert.match(text, /项目 "\/ws\/x".*languageServices\.java\.trace="verbose".*trace/)
  assert.match(text, /项目 "\/ws\/x".*languageServices\.java\.installPolicy="ask".*installPolicy/)
  assert.match(text, /项目 "\/ws\/x".*languageServices\.java\.version="2\.0\.0".*version/)
  assert.match(text, /项目 "\/ws\/x".*未知字段：languageServices\.java\.unknownField="v"/)
  assert.match(text, /项目 "\/ws\/x".*未知 artifact：languageServices\.java\.other\.mode="manual"/)
  assert.match(text, /项目 "\/ws\/x".*未知语言服务 "go"/)
  assert.match(text, /项目 "\/ws\/bad".*languageServices 必须是对象/)
  assert.equal(result.changes.some((change) => change.root === '/ws/bad'), false)
})

test('纯函数：坏 existingNew 结构抛出可读错误；不修改入参，重复项目根只处理一次', () => {
  const base = { legacyValues: { 'java.server.mode': 'manual', 'java.server.path': '/j' } }
  for (const [existingNew, pattern] of [
    [{ version: 2, global: {}, project: {} }, /version 必须为 1/],
    [{ version: 1, global: [], project: {} }, /global 必须是对象/],
    [{ version: 1, global: { 'java#jdtls': [] }, project: {} }, /global\["java#jdtls"\] 必须是设置对象/],
    [{ version: 1, global: {}, project: [] }, /project 必须/],
    [{ version: 1, global: {}, project: { '/ws': { 'java#jdtls': [] } } }, /project\["\/ws"\]\["java#jdtls"\] 必须是设置对象/],
    [null, /根必须是 JSON 对象/],
  ]) {
    assert.throws(
      () => migrateLegacyLanguageSettings({ ...base, existingNew }),
      (error) => pattern.test(error.message) && error.code === 'invalid-existing-settings',
    )
  }

  const legacyValues = { 'java.server.mode': 'manual', 'java.server.path': '/j', 'java.enabled': 'false' }
  const legacyProjects = [
    { root: '/ws/a', languageServices: { java: { 'server.path': '/p' } } },
    { root: '/ws/a', languageServices: { java: { 'server.path': '/ignored' } } },
  ]
  const legacySnapshot = JSON.stringify({ legacyValues, legacyProjects })
  const result = migrate({ legacyValues, legacyProjects })
  assert.equal(JSON.stringify({ legacyValues, legacyProjects }), legacySnapshot, '纯函数不得修改入参')
  assert.deepEqual(result.nextNew.project['/ws/a'], { 'java#jdtls': { binary: { path: '/p' } } })
  assert.match(warningText(result), /项目根 "\/ws\/a" 重复/)
})

// ────────────────────────────── 纯函数：合并已有新设置 ──────────────────────────────

test('合并已有新设置：provider 级不覆盖并告警；保留其它 provider/未知字段/其它 root/未知顶层键；空 provider 可填', () => {
  const existingNew = {
    version: 1,
    extraTopLevel: { keep: true },
    global: {
      'other#provider': { foo: 'bar' },
      'java#jdtls': {
        enabled: false,
        binary: { path: '/existing', arguments: ['--keep'], env: ['A=B'] },
        customSetting: 7,
      },
    },
    project: {
      '/ws/other': {
        'python#pyright': { enabled: false },
        'x#y': { z: 1 },
      },
      '/ws/a': {
        'java#jdtls': { jdkPath: '/existing-jdk', custom: true },
      },
    },
  }
  const existingSnapshot = JSON.stringify(existingNew)
  const result = migrate({
    legacyValues: {
      'java.server.mode': 'manual',
      'java.server.path': '/legacy-java',
      'java.jdk.mode': 'manual',
      'java.jdk.path': '/legacy-jdk',
      'typescript.server.mode': 'manual',
      'typescript.server.path': '/legacy-ts',
      'python.server.mode': 'manual',
      'python.server.path': '/legacy-py',
    },
    legacyProjects: [
      {
        root: '/ws/a',
        languageServices: {
          java: { 'server.path': '/legacy-proj' },
          python: { 'server.mode': 'manual', 'server.path': '/legacy-proj-py' },
        },
      },
      {
        root: '/ws/b',
        languageServices: {
          java: { 'server.mode': 'manual', 'server.path': '/legacy-proj-b' },
        },
      },
    ],
    existingNew,
  })

  assert.equal(JSON.stringify(existingNew), existingSnapshot, '纯函数不得修改已有新设置')
  // java 的已有新设置整个 provider 保留（包括未知字段、binary.arguments/env、enabled=false）。
  assert.deepEqual(
    result.nextNew.global['java#jdtls'],
    existingNew.global['java#jdtls'],
  )
  assert.notEqual(result.nextNew.global['java#jdtls'], existingNew.global['java#jdtls'])
  assert.deepEqual(result.nextNew.global['other#provider'], { foo: 'bar' })
  assert.deepEqual(result.nextNew.global['python#pyright'], { binary: { path: '/legacy-py' } })
  assert.deepEqual(result.nextNew.global['typescript#language-server'], {
    binary: { path: '/legacy-ts' },
  })
  assert.equal(result.nextNew.extraTopLevel.keep, true)
  assert.deepEqual(result.nextNew.project['/ws/other'], existingNew.project['/ws/other'])
  assert.deepEqual(result.nextNew.project['/ws/a']['java#jdtls'], existingNew.project['/ws/a']['java#jdtls'])
  assert.deepEqual(result.nextNew.project['/ws/a']['python#pyright'], {
    binary: { path: '/legacy-proj-py' },
  })
  assert.deepEqual(result.nextNew.project['/ws/b'], {
    'java#jdtls': { binary: { path: '/legacy-proj-b' } },
  })

  const skippedGlobalJava = result.skipped.find(
    (item) => item.layer === 'global' && item.providerId === 'java#jdtls',
  )
  assert.equal(skippedGlobalJava.reason, 'existing-settings')
  assert.deepEqual(skippedGlobalJava.existing, existingNew.global['java#jdtls'])
  assert.deepEqual(skippedGlobalJava.proposed, {
    binary: { path: '/legacy-java' },
    jdkPath: '/legacy-jdk',
  })
  const skippedProjectJava = result.skipped.find(
    (item) => item.layer === 'project' && item.providerId === 'java#jdtls' && item.root === '/ws/a',
  )
  assert.equal(skippedProjectJava.reason, 'existing-settings')
  const text = warningText(result)
  assert.match(text, /目标 global 已存在 java#jdtls 的新设置.*保留现有配置/)
  assert.match(text, /"path":"\/existing"/)
  assert.match(text, /"\/legacy-java"/)
  assert.match(text, /目标 project\["\/ws\/a"\] 已存在 java#jdtls 的新设置/)

  // 即使目标 provider 只有不相关的新字段，也按 provider 级整体跳过（不往里加 binary.path）。
  const unrelated = migrate({
    legacyValues: { 'python.server.mode': 'manual', 'python.server.path': '/legacy-py' },
    existingNew: {
      version: 1,
      global: { 'python#pyright': { binary: { arguments: ['--x'] } } },
      project: {},
    },
  })
  assert.equal(unrelated.changes.length, 0)
  assert.deepEqual(unrelated.nextNew.global['python#pyright'], { binary: { arguments: ['--x'] } })
  assert.equal(unrelated.skipped[0].reason, 'existing-settings')
  assert.match(warningText(unrelated), /保留现有配置.*--x/)

  // 空 provider 对象（无任何值）可安全填入。
  const emptyProvider = migrate({
    legacyValues: { 'java.server.mode': 'manual', 'java.server.path': '/jdtls' },
    existingNew: { version: 1, global: { 'java#jdtls': {} }, project: { '/ws': {} } },
  })
  assert.deepEqual(emptyProvider.nextNew.global['java#jdtls'], { binary: { path: '/jdtls' } })
  assert.equal(emptyProvider.skipped.length, 0)
  assert.equal(emptyProvider.changes.length, 1)

  // existing 已包含本次要迁的全部字段（带其它用户字段）→ 视为已迁移：无变更、无 warning。
  const already = migrate({
    legacyValues: {
      'java.enabled': 'false',
      'java.server.mode': 'manual',
      'java.server.path': '/jdtls',
    },
    existingNew: {
      version: 1,
      global: {
        'java#jdtls': {
          enabled: false,
          binary: { path: '/jdtls', arguments: ['--x'] },
          custom: 1,
        },
      },
      project: {},
    },
  })
  assert.equal(already.changes.length, 0)
  assert.deepEqual(already.warnings, [])
  assert.equal(already.skipped.length, 1)
  assert.equal(already.skipped[0].reason, 'already-migrated')
})

test('已有新全局设置参与项目映射：enabled 覆盖按新全局实际值判断；项目 auto 覆盖已有新全局路径迁成显式空串', () => {
  const result = migrate({
    legacyValues: {
      // 旧全局 enabled=true 不会写字段；项目 enabled=true 相对新全局 enabled=false 仍必须写。
      'java.enabled': 'true',
    },
    legacyProjects: [
      {
        root: '/ws/a',
        languageServices: { java: { enabled: 'true', 'server.mode': 'auto' } },
      },
    ],
    existingNew: {
      version: 1,
      global: {
        'java#jdtls': { enabled: false, binary: { path: '/existing-jdtls' } },
      },
      project: {},
    },
  })
  assert.deepEqual(result.nextNew.global['java#jdtls'], {
    enabled: false,
    binary: { path: '/existing-jdtls' },
  })
  assert.deepEqual(result.nextNew.project['/ws/a'], {
    'java#jdtls': { enabled: true, binary: { path: '' } },
  })
  assert.deepEqual(result.warnings, [])
})

test('已有新项目设置与 auto 路径重置冲突：保留已有项目设置并 warning；已含显式空串则视为已迁移', () => {
  const legacyProjects = [
    { root: '/ws/a', languageServices: { java: { 'server.mode': 'auto', 'jdk.mode': 'auto' } } },
  ]
  const conflict = migrate({
    legacyValues: {},
    legacyProjects,
    existingNew: {
      version: 1,
      global: { 'java#jdtls': { binary: { path: '/existing-jdtls' }, jdkPath: '/existing-jdk' } },
      project: { '/ws/a': { 'java#jdtls': { binary: { path: '/project/custom' } } } },
    },
  })
  assert.deepEqual(conflict.nextNew.project['/ws/a'], {
    'java#jdtls': { binary: { path: '/project/custom' } },
  })
  assert.equal(conflict.changes.length, 0)
  assert.equal(conflict.skipped.length, 1)
  assert.equal(conflict.skipped[0].reason, 'existing-settings')
  assert.match(warningText(conflict), /目标 project\["\/ws\/a"\].*保留现有配置.*\/project\/custom/)

  const already = migrate({
    legacyValues: {},
    legacyProjects,
    existingNew: {
      version: 1,
      global: { 'java#jdtls': { binary: { path: '/existing-jdtls' }, jdkPath: '/existing-jdk' } },
      project: {
        '/ws/a': { 'java#jdtls': { binary: { path: '' }, jdkPath: '' } },
      },
    },
  })
  assert.equal(already.changes.length, 0)
  assert.deepEqual(already.warnings, [])
  assert.equal(already.skipped.length, 1)
  assert.equal(already.skipped[0].reason, 'already-migrated')
})

// ────────────────────────────── 文件执行 ──────────────────────────────

test('文件迁移：备份原新文件（保留权限）、0600 原子写、报告、项目根规范为真实路径；旧文件与项目文件不改写；重跑幂等', async (t) => {
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({
    'java.enabled': 'false',
    'java.server.mode': 'manual',
    'java.server.path': '/opt/jdtls',
  }))
  const originalNewText = `${JSON.stringify(
    {
      version: 1,
      global: { 'other#provider': { x: 1 } },
      extraTopLevel: 'keep-me',
      project: { '/other/root': { 'x#y': { z: 1 } } },
    },
    null,
    2,
  )}\n`
  write(layout.to, originalNewText)
  chmodSync(layout.to, 0o640)
  writeJson(layout.project, {
    version: 1,
    languageServices: {
      java: { 'server.mode': 'manual', 'server.path': '/project/jdtls' },
    },
    toolchain: { jdk: '/jdk' },
  })
  const projectBefore = readFileSync(layout.project)
  const legacyBefore = readFileSync(layout.from)

  const now = new Date('2026-01-02T03:04:05.000Z')
  const first = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    yes: true,
    now,
  })
  assert.equal(first.ok, true, first.error)
  assert.equal(first.status, 'migrated')
  assert.equal(first.wrote, true)
  assert.equal(first.targetExisted, true)
  assert.equal(first.backupPath, `${layout.to}.bak-${'20260102030405000'}`)
  assert.equal(existsSync(first.backupPath), true)
  assert.equal(readFileSync(first.backupPath, 'utf8'), originalNewText)
  assert.equal(statSync(first.backupPath).mode & 0o777, 0o640, '备份应保留原文件权限')
  assert.equal(statSync(layout.to).mode & 0o777, 0o600, '新设置文件应为 0600')
  assert.equal(first.reportPath, layout.report)
  assert.equal(existsSync(layout.report), true)
  assert.equal(statSync(layout.report).mode & 0o777, 0o600)

  const next = JSON.parse(readFileSync(layout.to, 'utf8'))
  assert.equal(next.version, 1)
  assert.equal(next.extraTopLevel, 'keep-me')
  assert.deepEqual(next.global['other#provider'], { x: 1 })
  assert.deepEqual(next.global['java#jdtls'], {
    enabled: false,
    binary: { path: '/opt/jdtls' },
  })
  assert.deepEqual(next.project['/other/root'], { 'x#y': { z: 1 } })
  const canonicalWork = realpathSync(layout.work)
  assert.deepEqual(next.project[canonicalWork], {
    'java#jdtls': { binary: { path: '/project/jdtls' } },
  })
  assert.equal(first.changes.length, 2)
  assert.equal(first.changes.every((change) => change.layer === 'global' || change.root === canonicalWork), true)

  const report = JSON.parse(readFileSync(layout.report, 'utf8'))
  assert.equal(report.version, 1)
  assert.equal(report.migratedAt, '2026-01-02T03:04:05.000Z')
  assert.equal(report.from, layout.from)
  assert.equal(report.to, layout.to)
  assert.equal(report.backupPath, first.backupPath)
  assert.equal(report.changes.length, 2)
  assert.deepEqual(report.warnings, [])
  assert.equal(report.skipped.length, 0)

  assert.deepEqual(readFileSync(layout.from), legacyBefore, '旧设置文件必须保持不变')
  assert.deepEqual(readFileSync(layout.project), projectBefore, '项目 .dshremote/project.json 绝不改写')
  assert.deepEqual(
    readdirSync(layout.ideHome).filter((name) => name.endsWith('.tmp')),
    [],
    '不留临时文件',
  )

  // 幂等：第二次无新迁移、不重写目标/报告、不再备份；不再有 warning。
  const reportBefore = readFileSync(layout.report)
  const targetBefore = readFileSync(layout.to)
  const second = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    yes: true,
    now: new Date('2026-02-03T04:05:06.000Z'),
  })
  assert.equal(second.ok, true, second.error)
  assert.equal(second.status, 'up-to-date')
  assert.equal(second.wrote, false)
  assert.equal(second.changes.length, 0)
  assert.deepEqual(second.warnings, [])
  assert.equal(second.skipped.length, 2)
  assert.equal(second.skipped.every((item) => item.reason === 'already-migrated'), true)
  assert.deepEqual(readFileSync(layout.to), targetBefore)
  assert.deepEqual(readFileSync(layout.report), reportBefore)
  assert.equal(readdirSync(layout.ideHome).filter((name) => name.includes('.bak-')).length, 1)
})

test('文件迁移：项目 auto 覆盖全局 manual 路径 → 落盘项目显式空串，旧项目文件不改写，重跑幂等', async (t) => {
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({
    'java.server.mode': 'manual',
    'java.server.path': '/global/jdtls',
    'java.jdk.mode': 'manual',
    'java.jdk.path': '/global-jdk',
    'typescript.typescript.mode': 'manual',
    'typescript.typescript.path': '/global-sdk',
  }))
  writeJson(layout.project, {
    version: 1,
    languageServices: {
      java: { 'server.mode': 'auto', 'jdk.mode': 'auto' },
      typescript: { 'typescript.mode': 'auto' },
    },
  })
  const projectBefore = readFileSync(layout.project)
  const first = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    yes: true,
    now: new Date('2026-03-04T05:06:07.000Z'),
  })
  assert.equal(first.ok, true, first.error)
  assert.equal(first.status, 'migrated')
  assert.deepEqual(first.warnings, [])
  const next = JSON.parse(readFileSync(layout.to, 'utf8'))
  assert.deepEqual(next.global['java#jdtls'], {
    binary: { path: '/global/jdtls' },
    jdkPath: '/global-jdk',
  })
  assert.deepEqual(next.global['typescript#language-server'], { typescriptPath: '/global-sdk' })
  const canonicalWork = realpathSync(layout.work)
  assert.deepEqual(next.project[canonicalWork], {
    'java#jdtls': { binary: { path: '' }, jdkPath: '' },
    'typescript#language-server': { typescriptPath: '' },
  })
  const report = JSON.parse(readFileSync(layout.report, 'utf8'))
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(readFileSync(layout.project), projectBefore, '项目配置只读')

  const targetBefore = readFileSync(layout.to)
  const second = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    yes: true,
    now: new Date('2026-03-05T05:06:07.000Z'),
  })
  assert.equal(second.ok, true, second.error)
  assert.equal(second.status, 'up-to-date')
  assert.equal(second.wrote, false)
  assert.equal(second.changes.length, 0)
  assert.deepEqual(second.warnings, [])
  assert.equal(second.skipped.length, 4)
  assert.equal(second.skipped.every((item) => item.reason === 'already-migrated'), true)
  assert.deepEqual(readFileSync(layout.to), targetBefore)
})

test('文件迁移：目标不存在时不备份、新文件 0600；缺省项目发现只处理 cwd 且存在 project.json 的情况；--no-project 关闭', async (t) => {
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({
    'python.server.mode': 'manual',
    'python.server.path': '/opt/pyright-langserver',
  }))
  writeJson(layout.project, {
    version: 1,
    languageServices: { python: { 'server.mode': 'manual', 'server.path': '/project/pyright' } },
  })
  const withProject = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    yes: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(withProject.ok, true, withProject.error)
  assert.equal(withProject.status, 'migrated')
  assert.equal(withProject.backupPath, null)
  assert.equal(readdirSync(layout.ideHome).filter((name) => name.includes('.bak-')).length, 0)
  assert.equal(statSync(layout.to).mode & 0o777, 0o600)
  const next = JSON.parse(readFileSync(layout.to, 'utf8'))
  assert.deepEqual(next.project[realpathSync(layout.work)], {
    'python#pyright': { binary: { path: '/project/pyright' } },
  })
  assert.equal(withProject.projectFiles.length, 1)
  assert.equal(withProject.projectFiles[0].exists, true)

  // 另一个干净 ideHome + 同一 cwd：--no-project 时不处理项目，只迁移全局。
  const layout2 = layoutOf(t)
  writeJson(layout2.from, makeLegacy({
    'python.server.mode': 'manual',
    'python.server.path': '/opt/pyright-langserver',
  }))
  writeJson(layout2.project, {
    version: 1,
    languageServices: { python: { 'server.mode': 'manual', 'server.path': '/project/pyright' } },
  })
  const withoutProject = await migrateIdeLanguageSettings({
    env: {},
    home: layout2.home,
    cwd: layout2.work,
    noProject: true,
    yes: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(withoutProject.status, 'migrated')
  assert.deepEqual(JSON.parse(readFileSync(layout2.to, 'utf8')).project, {})
  assert.equal(withoutProject.projectFiles.length, 0)

  // cwd 没有 .dshremote/project.json → 缺省不报项目 warning。
  const layout3 = layoutOf(t)
  writeJson(layout3.from, makeLegacy({
    'python.server.mode': 'manual',
    'python.server.path': '/opt/pyright-langserver',
  }))
  const noProjectFile = await migrateIdeLanguageSettings({
    env: {},
    home: layout3.home,
    cwd: layout3.work,
    dryRun: true,
  })
  assert.equal(noProjectFile.ok, true)
  assert.equal(noProjectFile.warnings.length, 0)
  assert.equal(noProjectFile.projectFiles.length, 1)
  assert.equal(noProjectFile.projectFiles[0].exists, false)
})

test('dry-run：返回计划与 nextNew，但不创建/改写目标、备份、报告或临时文件；坏目标文件仍拒绝', async (t) => {
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({
    'java.server.mode': 'manual',
    'java.server.path': '/opt/jdtls',
    'java.trace': 'verbose',
  }))
  const existing = '{"version":1,"global":{"other#provider":{"x":1}},"project":{}}\n'
  write(layout.to, existing)
  const entriesBefore = readdirSync(layout.ideHome).sort()

  const dry = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    dryRun: true,
  })
  assert.equal(dry.ok, true, dry.error)
  assert.equal(dry.status, 'dry-run')
  assert.equal(dry.wrote, false)
  assert.equal(dry.changes.length, 1)
  assert.deepEqual(dry.nextNew.global['java#jdtls'], { binary: { path: '/opt/jdtls' } })
  assert.match(warningText(dry), /trace 不再受支持/)
  assert.equal(readFileSync(layout.to, 'utf8'), existing, 'dry-run 不得改写现有目标')
  assert.deepEqual(readdirSync(layout.ideHome).sort(), entriesBefore, 'dry-run 不得新增任何文件（备份/报告/临时文件）')
  assert.equal(existsSync(layout.report), false)

  // 目标不存在时 dry-run 也不创建目录。
  const layout2 = layoutOf(t)
  writeJson(layout2.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/opt/jdtls' }))
  const dry2 = await migrateIdeLanguageSettings({
    env: {},
    home: layout2.home,
    cwd: layout2.work,
    dryRun: true,
  })
  assert.equal(dry2.status, 'dry-run')
  assert.equal(existsSync(layout2.to), false)
  assert.equal(existsSync(layout2.ideHome), true, '旧 settings.json 所在目录已存在')
  assert.deepEqual(readdirSync(layout2.ideHome), ['settings.json'])

  // dry-run 仍读取并拒绝坏的新设置 JSON。
  const layout3 = layoutOf(t)
  writeJson(layout3.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/opt/jdtls' }))
  write(layout3.to, '{ not json')
  const bad = await migrateIdeLanguageSettings({
    env: {},
    home: layout3.home,
    cwd: layout3.work,
    dryRun: true,
  })
  assert.equal(bad.ok, false)
  assert.equal(bad.status, 'refused')
  assert.match(bad.error, /不是合法 JSON/)
  assert.equal(readFileSync(layout3.to, 'utf8'), '{ not json')
})

test('坏现有新设置文件 / 坏旧设置文件：拒绝迁移，不改动任何文件；项目文件损坏只 warning 并继续全局迁移', async (t) => {
  // 1) 目标新设置是坏 JSON。
  const badJson = layoutOf(t)
  writeJson(badJson.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/j' }))
  write(badJson.to, '{broken')
  const refusedJson = await migrateIdeLanguageSettings({
    env: {},
    home: badJson.home,
    cwd: badJson.work,
    yes: true,
  })
  assert.equal(refusedJson.ok, false)
  assert.equal(refusedJson.status, 'refused')
  assert.match(refusedJson.error, /现有新设置文件不是合法 JSON/)
  assert.match(refusedJson.error, /未改动任何文件/)
  assert.equal(readFileSync(badJson.to, 'utf8'), '{broken')
  assert.equal(existsSync(badJson.report), false)
  assert.deepEqual(readdirSync(badJson.ideHome).filter((name) => name.includes('.bak-') || name.endsWith('.tmp')), [])

  // 2) 目标结构不合法（provider 值不是对象）。
  const badStructure = layoutOf(t)
  writeJson(badStructure.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/j' }))
  const invalidNew = '{"version":1,"global":{"java#jdtls":[]},"project":{}}\n'
  write(badStructure.to, invalidNew)
  const refusedStructure = await migrateIdeLanguageSettings({
    env: {},
    home: badStructure.home,
    cwd: badStructure.work,
    yes: true,
  })
  assert.equal(refusedStructure.ok, false)
  assert.equal(refusedStructure.status, 'refused')
  assert.match(refusedStructure.error, /现有新设置结构不合法/)
  assert.match(refusedStructure.error, /global\["java#jdtls"\]/)
  assert.equal(readFileSync(badStructure.to, 'utf8'), invalidNew)
  assert.equal(existsSync(badStructure.report), false)

  // 3) 旧设置文件坏 JSON：目标文件即使存在也保持原样。
  const badLegacy = layoutOf(t)
  write(badLegacy.from, '{bad legacy')
  write(badLegacy.to, '{"version":1,"global":{},"project":{}}\n')
  const refusedLegacy = await migrateIdeLanguageSettings({
    env: {},
    home: badLegacy.home,
    cwd: badLegacy.work,
    yes: true,
  })
  assert.equal(refusedLegacy.ok, false)
  assert.equal(refusedLegacy.status, 'refused')
  assert.match(refusedLegacy.error, /旧设置文件不是合法 JSON/)
  assert.equal(readFileSync(badLegacy.from, 'utf8'), '{bad legacy')
  assert.equal(readFileSync(badLegacy.to, 'utf8'), '{"version":1,"global":{},"project":{}}\n')

  // 4) 项目文件坏 JSON / languageServices 非对象：warning + 跳过项目，全局照常迁移，项目文件不改写。
  const badProject = layoutOf(t)
  writeJson(badProject.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/j' }))
  write(badProject.project, '{not a project')
  const projectBytes = readFileSync(badProject.project)
  const continued = await migrateIdeLanguageSettings({
    env: {},
    home: badProject.home,
    cwd: badProject.work,
    yes: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(continued.ok, true, continued.error)
  assert.equal(continued.status, 'migrated')
  assert.match(warningText(continued), /项目旧配置不是合法 JSON/)
  assert.deepEqual(readFileSync(badProject.project), projectBytes)
  assert.deepEqual(JSON.parse(readFileSync(badProject.to, 'utf8')).project, {})

  const nonObjectProject = layoutOf(t)
  writeJson(nonObjectProject.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/j' }))
  writeJson(nonObjectProject.project, { version: 1, languageServices: [] })
  const nonObjectBytes = readFileSync(nonObjectProject.project)
  const continued2 = await migrateIdeLanguageSettings({
    env: {},
    home: nonObjectProject.home,
    cwd: nonObjectProject.work,
    yes: true,
  })
  assert.equal(continued2.ok, true, continued2.error)
  assert.match(warningText(continued2), /languageServices 必须是对象/)
  assert.deepEqual(readFileSync(nonObjectProject.project), nonObjectBytes)
  assert.deepEqual(JSON.parse(readFileSync(nonObjectProject.to, 'utf8')).project, {})
})

test('原子写：rename 失败时原目标保持不变、清理临时文件、不写报告；备份仍保留', async (t) => {
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/j' }))
  const original = '{"version":1,"global":{"other#p":{"keep":true}},"project":{}}\n'
  write(layout.to, original)
  chmodSync(layout.to, 0o640)
  let injected = false
  const ops = {
    renameSync(source, destination) {
      if (!injected && source.includes('.tmp') && destination === layout.to) {
        injected = true
        throw new Error('simulated atomic rename failure')
      }
      return renameSync(source, destination)
    },
  }
  const result = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    yes: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
    ops,
  })
  assert.equal(injected, true)
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /simulated atomic rename failure/)
  assert.equal(readFileSync(layout.to, 'utf8'), original, 'rename 失败后原文件必须完好')
  assert.equal(statSync(layout.to).mode & 0o777, 0o640)
  assert.equal(existsSync(layout.report), false, '失败时不应写迁移报告')
  assert.deepEqual(readdirSync(layout.ideHome).filter((name) => name.endsWith('.tmp')), [])
  assert.equal(result.backupPath, `${layout.to}.bak-${'20260102030405000'}`)
  assert.equal(readFileSync(result.backupPath, 'utf8'), original)

  // 重试（不再注入失败）可以成功迁移。
  const retry = await migrateIdeLanguageSettings({
    env: {},
    home: layout.home,
    cwd: layout.work,
    yes: true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(retry.ok, true, retry.error)
  assert.equal(retry.status, 'migrated')
  assert.equal(JSON.parse(readFileSync(layout.to, 'utf8')).global['java#jdtls'].binary.path, '/j')
})

test('确认流程：无 --yes 且无确认函数 → confirmation-required；confirm=false → cancelled；confirm=true → 写入；dry-run 不需确认', async (t) => {
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/j' }))
  const base = { env: {}, home: layout.home, cwd: layout.work }

  const required = await migrateIdeLanguageSettings(base)
  assert.equal(required.ok, false)
  assert.equal(required.status, 'confirmation-required')
  assert.equal(existsSync(layout.to), false)
  assert.equal(required.warnings.length, 0)

  const dry = await migrateIdeLanguageSettings({ ...base, dryRun: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.status, 'dry-run')

  let planSeen
  const cancelled = await migrateIdeLanguageSettings({
    ...base,
    confirm: async (plan) => {
      planSeen = plan
      return false
    },
  })
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(planSeen.from, layout.from)
  assert.equal(planSeen.to, layout.to)
  assert.equal(planSeen.changes.length, 1)
  assert.equal(planSeen.nextNew, undefined)
  assert.equal(existsSync(layout.to), false)

  const approved = await migrateIdeLanguageSettings({
    ...base,
    confirm: async () => true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(approved.ok, true, approved.error)
  assert.equal(approved.status, 'migrated')
  assert.equal(approved.wrote, true)
  assert.equal(existsSync(layout.to), true)

  // 旧设置文件不存在：无变更、无需确认、不写任何文件。
  const noLegacy = layoutOf(t)
  const empty = await migrateIdeLanguageSettings({ env: {}, home: noLegacy.home, cwd: noLegacy.work })
  assert.equal(empty.ok, true)
  assert.equal(empty.status, 'up-to-date')
  assert.equal(empty.legacyFileExists, false)
  assert.match(empty.message, /未找到旧设置文件/)
  assert.equal(existsSync(noLegacy.ideHome), false)
})

// ────────────────────────────── CLI ──────────────────────────────

test('CLI：--help 退出 0；未知参数/缺值/冲突退出 2；--help 文本列全关键选项与映射', () => {
  const help = runCli(['--help'], { cwd: tmpdir(), env: { HOME: tmpdir() } })
  assert.equal(help.status, 0)
  for (const needle of [
    '--from',
    '--to',
    '--project',
    '--no-project',
    '--dry-run',
    '--yes',
    'DSH_IDE_HOME',
    'language-platform-settings.json',
    'binary.path',
    'jdkPath',
    'typescriptPath',
    '已有非空',
    '0600',
  ]) {
    assert.ok(help.stdout.includes(needle), `帮助缺少 ${needle}`)
  }
  assert.ok(helpText().includes('java#jdtls'))
  assert.equal(LEGACY_SERVICE_PROVIDERS.python, 'python#pyright')

  const unknown = runCli(['--mystery'], { cwd: tmpdir(), env: { HOME: tmpdir() } })
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /未知参数/)
  const missing = runCli(['--from'], { cwd: tmpdir(), env: { HOME: tmpdir() } })
  assert.equal(missing.status, 2)
  const conflict = runCli(['--no-project', '--project', '/tmp/x'], { cwd: tmpdir(), env: { HOME: tmpdir() } })
  assert.equal(conflict.status, 2)
  assert.match(conflict.stderr, /不能与 --project 同时使用/)
})

test('CLI：临时 HOME 默认路径 + dry-run 不写；非交互无 --yes 拒绝；--yes 写入并生成报告；再次运行幂等；DSH_IDE_HOME 覆盖默认根', (t) => {
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({
    'java.enabled': 'false',
    'java.server.mode': 'manual',
    'java.server.path': '/opt/jdtls',
  }))
  const env = { HOME: layout.home }

  const dry = runCli(['--dry-run'], { cwd: layout.work, env })
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /dry-run/)
  assert.match(dry.stdout, /java#jdtls/)
  assert.equal(existsSync(layout.to), false)
  assert.equal(existsSync(layout.report), false)

  const refused = runCli([], { cwd: layout.work, env })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /--yes/)
  assert.equal(existsSync(layout.to), false)
  assert.equal(existsSync(layout.report), false)

  const migrated = runCli(['--yes'], { cwd: layout.work, env })
  assert.equal(migrated.status, 0, migrated.stderr)
  assert.match(migrated.stdout, /迁移完成/)
  assert.equal(existsSync(layout.to), true)
  assert.equal(statSync(layout.to).mode & 0o777, 0o600)
  assert.equal(existsSync(layout.report), true)
  const parsed = JSON.parse(readFileSync(layout.to, 'utf8'))
  assert.deepEqual(parsed.global['java#jdtls'], {
    enabled: false,
    binary: { path: '/opt/jdtls' },
  })
  assert.equal(readdirSync(layout.ideHome).filter((name) => name.includes('.bak-')).length, 0)

  const reportBefore = readFileSync(layout.report)
  const targetBefore = readFileSync(layout.to)
  const again = runCli(['--yes'], { cwd: layout.work, env })
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /没有需要迁移/)
  assert.deepEqual(readFileSync(layout.report), reportBefore)
  assert.deepEqual(readFileSync(layout.to), targetBefore)
  assert.equal(readdirSync(layout.ideHome).filter((name) => name.includes('.bak-')).length, 0)

  // DSH_IDE_HOME 覆盖默认根：HOME 下不放旧设置，旧/新都在自定义根。
  const layout2 = layoutOf(t)
  const customIde = join(layout2.root, 'custom-ide')
  writeJson(join(customIde, 'settings.json'), makeLegacy({
    'java.server.mode': 'manual',
    'java.server.path': '/custom/jdtls',
  }))
  const custom = runCli(['--dry-run'], {
    cwd: layout2.work,
    env: { HOME: layout2.home, DSH_IDE_HOME: customIde },
  })
  assert.equal(custom.status, 0, custom.stderr)
  assert.match(custom.stdout, new RegExp(join(customIde, 'language-platform-settings.json').replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')))
  assert.equal(existsSync(join(customIde, 'language-platform-settings.json')), false)

  // DSH_LANGUAGE_PLATFORM_SETTINGS 覆盖默认新文件路径（与 settings-store 一致）。
  const layout3 = layoutOf(t)
  writeJson(layout3.from, makeLegacy({
    'java.server.mode': 'manual',
    'java.server.path': '/custom-new',
  }))
  const customNew = join(layout3.root, 'custom', 'new.json')
  const viaEnv = runCli(['--dry-run'], {
    cwd: layout3.work,
    env: { HOME: layout3.home, DSH_LANGUAGE_PLATFORM_SETTINGS: customNew },
  })
  assert.equal(viaEnv.status, 0, viaEnv.stderr)
  assert.match(viaEnv.stdout, /custom\/new\.json/)
  assert.equal(existsSync(customNew), false)
})

test('CLI：显式 --from / --to（临时路径）优先于默认根，目标不存在时不备份，报告写在目标旁边', (t) => {
  const layout = layoutOf(t)
  const customFrom = join(layout.root, 'legacy', 'old.json')
  const customTo = join(layout.root, 'new', 'new-settings.json')
  writeJson(customFrom, makeLegacy({
    'java.server.mode': 'manual',
    'java.server.path': '/opt/jdtls',
  }))
  const result = runCli(
    ['--from', customFrom, '--to', customTo, '--no-project', '--yes'],
    { cwd: layout.work, env: { HOME: layout.home, DSH_IDE_HOME: join(layout.root, 'ignored-ide-home') } },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(customTo), true)
  assert.equal(statSync(customTo).mode & 0o777, 0o600)
  assert.equal(existsSync(layout.to), false, '显式 --to 时不应写默认 IDE 根下的文件')
  assert.equal(existsSync(join(layout.root, 'ignored-ide-home')), false)
  assert.deepEqual(JSON.parse(readFileSync(customTo, 'utf8')).global['java#jdtls'], {
    binary: { path: '/opt/jdtls' },
  })
  const reportPath = join(dirname(customTo), MIGRATION_REPORT_NAME)
  assert.equal(existsSync(reportPath), true)
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  assert.equal(report.from, customFrom)
  assert.equal(report.to, customTo)
  assert.equal(report.backupPath, null)
  assert.deepEqual(readdirSync(dirname(customTo)).filter((name) => name.includes('.bak-')), [])
  assert.deepEqual(readdirSync(dirname(customTo)).filter((name) => name.endsWith('.tmp')), [])
})

test('CLI：--project 可重复、显式项目替代 cwd 缺省、缺省处理 cwd 项目、--no-project 关闭；项目文件不改写', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ide-settings-cli-projects-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const wsA = join(root, 'ws-a')
  const wsB = join(root, 'ws-b')
  const wsC = join(root, 'ws-c')
  for (const [ws, marker] of [
    [wsA, 'a'],
    [wsB, 'b'],
    [wsC, 'c'],
  ]) {
    mkdirSync(ws, { recursive: true })
    writeJson(join(ws, '.dshremote', 'project.json'), {
      version: 1,
      languageServices: {
        java: { 'server.mode': 'manual', 'server.path': `/project/${marker}` },
      },
      toolchain: { jdk: `/jdk/${marker}` },
    })
  }
  const projectBytesA = readFileSync(join(wsA, '.dshremote', 'project.json'))
  const projectBytesC = readFileSync(join(wsC, '.dshremote', 'project.json'))

  const runWith = (args, cwd) => runCli(args, { cwd, env: { HOME: home, DSH_IDE_HOME: join(root, 'ide') } })
  writeJson(join(root, 'ide', 'settings.json'), makeLegacy({
    'java.server.mode': 'manual',
    'java.server.path': '/global/jdtls',
  }))

  // 显式 --project 替代 cwd 缺省：只处理 a/b，不处理 cwd（ws-c）。
  const explicit = runWith(['--project', wsA, '--project', wsB, '--yes'], wsC)
  assert.equal(explicit.status, 0, explicit.stderr)
  const explicitNew = JSON.parse(readFileSync(join(root, 'ide', 'language-platform-settings.json'), 'utf8'))
  assert.deepEqual(Object.keys(explicitNew.project).sort(), [realpathSync(wsA), realpathSync(wsB)].sort())
  assert.deepEqual(explicitNew.project[realpathSync(wsA)], {
    'java#jdtls': { binary: { path: '/project/a' } },
  })
  assert.deepEqual(explicitNew.project[realpathSync(wsB)], {
    'java#jdtls': { binary: { path: '/project/b' } },
  })
  assert.deepEqual(readFileSync(join(wsA, '.dshremote', 'project.json')), projectBytesA)

  // 清掉目标后，不带 --project 在 ws-c 里运行：缺省处理 cwd 的 project.json。
  rmSync(join(root, 'ide', 'language-platform-settings.json'))
  rmSync(join(root, 'ide', 'language-settings-migration-report.json'), { force: true })
  const defaultCwd = runWith(['--yes'], wsC)
  assert.equal(defaultCwd.status, 0, defaultCwd.stderr)
  const defaultNew = JSON.parse(readFileSync(join(root, 'ide', 'language-platform-settings.json'), 'utf8'))
  assert.deepEqual(Object.keys(defaultNew.project), [realpathSync(wsC)])
  assert.deepEqual(defaultNew.project[realpathSync(wsC)], {
    'java#jdtls': { binary: { path: '/project/c' } },
  })
  assert.deepEqual(readFileSync(join(wsC, '.dshremote', 'project.json')), projectBytesC)

  // 清掉目标后，--no-project 在 ws-c 里运行：不处理项目覆盖，只迁移全局。
  rmSync(join(root, 'ide', 'language-platform-settings.json'))
  rmSync(join(root, 'ide', 'language-settings-migration-report.json'), { force: true })
  const noProject = runWith(['--no-project', '--yes'], wsC)
  assert.equal(noProject.status, 0, noProject.stderr)
  const noProjectNew = JSON.parse(readFileSync(join(root, 'ide', 'language-platform-settings.json'), 'utf8'))
  assert.deepEqual(noProjectNew.project, {})
  assert.deepEqual(noProjectNew.global['java#jdtls'], { binary: { path: '/global/jdtls' } })
  assert.deepEqual(readFileSync(join(wsC, '.dshremote', 'project.json')), projectBytesC)

  // 显式 --project 缺少 project.json：warning + 继续迁移全局，不创建该项目配置。
  const missingWs = join(root, 'ws-missing')
  mkdirSync(missingWs, { recursive: true })
  rmSync(join(root, 'ide', 'language-platform-settings.json'))
  rmSync(join(root, 'ide', 'language-settings-migration-report.json'), { force: true })
  const missing = runWith(['--project', missingWs, '--yes'], root)
  assert.equal(missing.status, 0, missing.stderr)
  assert.match(missing.stdout, /未找到项目旧配置/)
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'ide', 'language-platform-settings.json'), 'utf8')).project, {})
  assert.equal(existsSync(join(missingWs, '.dshremote')), false)
})

test('CLI：坏新设置文件拒绝写入（退出 1、目标不变）；交互取消不改文件、确认后写入', async (t) => {
  // 子进程：坏目标文件，--yes 也拒绝。
  const bad = layoutOf(t)
  writeJson(bad.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/j' }))
  write(bad.to, '{broken-target')
  const refused = runCli(['--dry-run', '--yes'], {
    cwd: bad.work,
    env: { HOME: bad.home },
  })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /不是合法 JSON/)
  assert.equal(readFileSync(bad.to, 'utf8'), '{broken-target')
  assert.equal(existsSync(bad.report), false)

  // 进程内注入 TTY + confirm：取消不写；确认后写（无 --yes）。
  const layout = layoutOf(t)
  writeJson(layout.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/opt/jdtls' }))
  const cancelled = await runMain([], {
    home: layout.home,
    cwd: layout.work,
    isTTY: true,
    confirm: async () => false,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(cancelled.code, 1)
  assert.match(cancelled.stdout, /确认迁移|将写入/)
  assert.match(cancelled.stdout, /已取消/)
  assert.equal(existsSync(layout.to), false)

  const accepted = await runMain([], {
    home: layout.home,
    cwd: layout.work,
    isTTY: true,
    confirm: async () => true,
    now: new Date('2026-01-02T03:04:05.000Z'),
  })
  assert.equal(accepted.code, 0, accepted.stderr)
  assert.match(accepted.stdout, /迁移完成/)
  assert.equal(existsSync(layout.to), true)
  assert.deepEqual(JSON.parse(readFileSync(layout.to, 'utf8')).global['java#jdtls'], {
    binary: { path: '/opt/jdtls' },
  })
  assert.equal(existsSync(layout.report), true)

  // 进程内非交互：无 --yes → 打印计划但拒绝，退出 1，不写。
  const layout2 = layoutOf(t)
  writeJson(layout2.from, makeLegacy({ 'java.server.mode': 'manual', 'java.server.path': '/opt/jdtls' }))
  const nonInteractive = await runMain([], { home: layout2.home, cwd: layout2.work, isTTY: false })
  assert.equal(nonInteractive.code, 1)
  assert.match(nonInteractive.stdout, /变更：1/)
  assert.match(nonInteractive.stderr, /--yes/)
  assert.equal(existsSync(layout2.to), false)
  assert.equal(existsSync(layout2.report), false)

  // formatMigrationPlan 可独立用于已算好的结果。
  assert.match(
    formatMigrationPlan({
      from: '/old.json',
      to: '/new.json',
      legacyFileExists: true,
      targetExisted: false,
      changes: [],
      warnings: [],
      skipped: [],
    }),
    /没有需要迁移的新字段/,
  )
})
