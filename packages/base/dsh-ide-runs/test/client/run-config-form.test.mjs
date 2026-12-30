/**
 * 运行配置表单模型测试：声明驱动的恢复 / 保存往返、参数 token 解析、环境变量
 * 键值行、工具链按视图 kind 读写、模板 options、兜底与热更新条件。
 *
 * 表单模型与通用渲染器都从 `.scratch/client/client/` 导入编译产物，保证测的
 * 是浏览器 bundle 同一份代码；视图由宿主的 `runEditorViewOf` 生成。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const {
  draftOf,
  emptyDraft,
  parseEnvLines,
  parseEnvRows,
  parseArgvLine,
  formatArgv,
  configFromDraft,
  hasAdvancedValues,
  isFieldVisible,
} = await import('../../.scratch/client/client/run-config-form.js')
const { runEditorViewOf, OPTION_FIELD_CONTROLS } = await import('../../lib/launch/editor.js')
const { CORE_RUN_TYPES } = await import('../../lib/domain/run-domain.js')

const coreTypes = CORE_RUN_TYPES
const npmTemplate = coreTypes.find((entry) => entry.id === 'npm-script')
const commandTemplate = coreTypes.find((entry) => entry.id === 'command')
const npmView = runEditorViewOf(npmTemplate, { devCapable: false, toolchainLabel: 'Node.js' })
const commandView = runEditorViewOf(commandTemplate, { devCapable: false })

const javaTemplate = {
  id: 'java-application',
  label: 'Java application',
  via: 'java',
  toolchainKind: 'jdk',
  debuggable: true,
  configEditor: { version: 1, fields: [{ id: 'programArgs', section: 'basic', order: 40 }, { id: 'vmArgs' }, { id: 'port' }] },
}
const springTemplate = {
  id: 'spring-boot',
  label: 'Spring Boot',
  via: 'java',
  toolchainKind: 'jdk',
  fallback: { via: 'maven' },
  configEditor: { version: 1, fields: [{ id: 'programArgs', section: 'basic', order: 40 }, { id: 'vmArgs' }, { id: 'port' }] },
}
const javaView = runEditorViewOf(javaTemplate, { devCapable: true, toolchainLabel: 'JDK' })
const springView = runEditorViewOf(springTemplate, { devCapable: true, toolchainLabel: 'JDK' })

let passed = 0
let failed = 0
/**
 * 跑一条断言。
 * @param {string} name - 断言名。
 * @param {() => unknown} fn - 断言体。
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

/** 一条字段齐全的 Java 配置。 */
function fullConfig(overrides = {}) {
  return {
    id: 'cfg_1',
    name: 'OrderServiceApplication',
    kind: 'java-application',
    origin: 'dialog',
    anchor: { file: 'A.java', mainClass: 'com.shop.A' },
    cwd: 'order-service',
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <x> com.shop.A' },
    programArgs: ['--spring.profiles.active=dev'],
    vmArgs: ['-Xmx1g'],
    env: { SPRING_PROFILES_ACTIVE: 'dev' },
    toolchain: { jdk: 'jdk_21', packageManager: 'pnpm' },
    port: { mode: 'auto', expected: 8083 },
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/** 一条通用命令配置。 */
function commandConfig(overrides = {}) {
  return {
    id: 'cfg_old',
    name: 'Build',
    kind: 'command',
    origin: 'dialog',
    cwd: '',
    run: { via: 'command', argv: ['pnpm', 'build'], display: 'pnpm build' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/** 一条迁移来的 npm 脚本配置（与截图里的 release 同形）。 */
function npmConfig(overrides = {}) {
  return commandConfig({
    id: 'cfg_migrated_release',
    name: 'dsh-plugins · release',
    kind: 'npm-script',
    origin: 'migration',
    run: { via: 'command', argv: ['pnpm', 'run', 'release'], display: 'pnpm run release' },
    port: { mode: 'auto' },
    anchor: { file: '', mainClass: 'release' },
    ...overrides,
  })
}

// ───────────────────────── 恢复层：配置 → 表单 ─────────────────────────

check('draftOf：JDK 工具链 / VM / 程序参数 / env 行 / 端口都恢复', () => {
  const draft = draftOf(fullConfig(), javaView)
  assert.equal(draft.name, 'OrderServiceApplication')
  assert.equal(draft.cwd, 'order-service')
  assert.equal(draft.vmArgs, '-Xmx1g')
  assert.equal(draft.programArgs, '--spring.profiles.active=dev')
  assert.deepEqual(draft.env, [{ key: 'SPRING_PROFILES_ACTIVE', value: 'dev' }])
  assert.equal(draft.toolchainId, 'jdk_21')
  assert.equal(draft.portMode, 'auto')
  assert.equal(draft.portExpected, '8083')
})

check('draftOf：旧 command 配置 → 空值，不凭空造工具链 / 端口字段', () => {
  const draft = draftOf(commandConfig(), commandView)
  assert.equal(draft.vmArgs, '')
  assert.equal(draft.programArgs, '')
  assert.deepEqual(draft.env, [])
  assert.equal(draft.toolchainId, '')
  assert.equal(draft.portMode, 'auto')
  assert.equal(draft.portExpected, '')
  assert.deepEqual(draft.options, {})
})

check('draftOf：npm 配置恢复单行命令，Node 工具链 id 来自显式视图', () => {
  const draft = draftOf(npmConfig({ toolchain: { node: 'node_22' } }), npmView)
  assert.equal(draft.kind, 'npm-script')
  assert.equal(draft.argv, 'pnpm run release')
  assert.equal(draft.toolchainId, 'node_22')
  assert.equal(draft.vmArgs, '')
})

check('emptyDraft：默认纯 command，不携带 jdk 工具链假设', () => {
  const draft = emptyDraft()
  assert.equal(draft.id, '')
  assert.equal(draft.kind, 'command')
  assert.equal(draft.via, 'command')
  assert.equal(draft.toolchainId, '')
  assert.equal(draft.argv, '')
  assert.equal(draft.portMode, 'auto')
  const nodeDraft = emptyDraft({ id: 'npm-script', via: 'command' })
  assert.equal(nodeDraft.kind, 'npm-script')
  assert.equal(nodeDraft.toolchainId, '')
})

// ───────────────────────── 声明的字段与条件 ─────────────────────────

check('npm-script 视图：没有 JVM 参数、启动方式、热更新策略；Node 工具链是显式的', () => {
  const ids = npmView.fields.map((field) => field.id)
  assert.deepEqual(ids, ['name', 'command', 'cwd', 'toolchain', 'programArgs', 'env', 'port'])
  assert.equal(npmView.toolchain.kind, 'node')
  assert.equal(npmView.toolchain.label, 'Node.js')
  assert.equal(ids.includes('vmArgs'), false)
  assert.equal(ids.includes('launchMode'), false)
  assert.equal(ids.includes('autoHotReload'), false)
  assert.equal(ids.includes('devStrategy'), false)
  assert.equal(npmView.fields.find((field) => field.id === 'toolchain').label.zh, 'Node.js 运行时')
})

check('command 视图：完全没有工具链字段；JVM / Java 文案不出现', () => {
  const ids = commandView.fields.map((field) => field.id)
  assert.deepEqual(ids, ['name', 'command', 'cwd', 'programArgs', 'env', 'port'])
  assert.equal(commandView.toolchain, undefined)
  const serialized = JSON.stringify(commandView)
  assert.doesNotMatch(serialized, /JDK|JVM|jdk|jvm/u)
})

check('Spring Boot 视图：JDK / JVM / 兜底 / 热更新都来自显式声明与能力', () => {
  const ids = springView.fields.map((field) => field.id)
  assert.deepEqual(ids, ['name', 'cwd', 'programArgs', 'toolchain', 'launchMode', 'autoHotReload', 'devStrategy', 'vmArgs', 'env', 'port'])
  assert.equal(springView.toolchain.kind, 'jdk')
  const autoDev = springView.fields.find((field) => field.id === 'autoHotReload')
  assert.equal(autoDev.control, 'toggle')
  assert.equal(isFieldVisible(autoDev, { ...emptyDraft(), fallback: false }), true)
  assert.equal(isFieldVisible(autoDev, { ...emptyDraft(), fallback: true }), false, '兜底启动时不显示自动热更新')
  const dev = springView.fields.find((field) => field.id === 'devStrategy')
  assert.equal(isFieldVisible(dev, { ...emptyDraft(), fallback: false }), true)
  assert.equal(isFieldVisible(dev, { ...emptyDraft(), fallback: true }), false, '兜底启动时不显示热更新策略')
})

// ───────────────────────── 保存层：表单 → 配置 ─────────────────────────

check('★ 往返：Java 配置打开再保存，字段与旧外壳一个不丢', () => {
  const base = fullConfig()
  const built = configFromDraft(draftOf(base, javaView), base, javaView)
  assert.equal(built.ok, true)
  assert.deepEqual(built.config.vmArgs, ['-Xmx1g'])
  assert.deepEqual(built.config.programArgs, ['--spring.profiles.active=dev'])
  assert.deepEqual(built.config.env, { SPRING_PROFILES_ACTIVE: 'dev' })
  assert.deepEqual(built.config.toolchain, { jdk: 'jdk_21', packageManager: 'pnpm' })
  assert.deepEqual(built.config.port, { mode: 'auto', expected: 8083 })
  assert.equal(built.config.kind, 'java-application')
  assert.deepEqual(built.config.anchor, base.anchor)
  assert.equal(built.config.run.via, 'java')
  assert.equal(built.config.id, 'cfg_1')
})

check('★ 往返：npm release 打开再保存不改命令、不写工具链、不冒出 vmArgs', () => {
  const base = npmConfig()
  const built = configFromDraft(draftOf(base, npmView), base, npmView)
  assert.equal(built.ok, true)
  assert.deepEqual(built.config.run.argv, ['pnpm', 'run', 'release'])
  assert.equal(built.config.run.display, 'pnpm run release')
  assert.equal(built.config.toolchain, undefined)
  assert.deepEqual(built.config.vmArgs, [])
  assert.deepEqual(built.config.options, undefined)
  assert.equal(built.config.kind, 'npm-script')
})

check('★ 旧 command：打开再保存不会多出 vmArgs/env/port/toolchain/options', () => {
  const base = commandConfig()
  const built = configFromDraft(draftOf(base, commandView), base, commandView)
  assert.equal(built.ok, true)
  assert.deepEqual(built.config.vmArgs, [])
  assert.deepEqual(built.config.env, {})
  assert.equal(built.config.toolchain, undefined)
  assert.equal(built.config.port, undefined)
  assert.equal(built.config.options, undefined)
})

check('工具链：JDK 写 toolchain.jdk 且保留 packageManager；Node 写 toolchain.node', () => {
  const base = fullConfig()
  const chosen = configFromDraft({ ...draftOf(base, javaView), toolchainId: 'jdk_17' }, base, javaView)
  assert.equal(chosen.ok, true)
  assert.equal(chosen.config.toolchain.jdk, 'jdk_17')
  assert.equal(chosen.config.toolchain.packageManager, 'pnpm')
  const inherited = configFromDraft({ ...draftOf(base, javaView), toolchainId: '' }, base, javaView)
  assert.deepEqual(inherited.config.toolchain, { packageManager: 'pnpm' })

  const nodeBase = npmConfig({ toolchain: { node: 'node_20' } })
  const nodeDraft = draftOf(nodeBase, npmView)
  const nodeChosen = configFromDraft({ ...nodeDraft, toolchainId: 'node_22' }, nodeBase, npmView)
  assert.deepEqual(nodeChosen.config.toolchain, { node: 'node_22' })
  const nodeInherited = configFromDraft({ ...nodeDraft, toolchainId: '' }, nodeBase, npmView)
  assert.equal(nodeInherited.config.toolchain, undefined)
})

check('工具链：没有声明工具链的模板不写 toolchain（即使草稿里塞了 id）', () => {
  const base = commandConfig()
  const built = configFromDraft({ ...draftOf(base, commandView), toolchainId: 'jdk_21' }, base, commandView)
  assert.equal(built.ok, true)
  assert.equal(built.config.toolchain, undefined)
})

check('端口：留空 + auto = 不写；off = 只写 mode；数字 = mode + expected', () => {
  const base = commandConfig()
  const draft = draftOf(base, commandView)
  assert.equal(configFromDraft({ ...draft, portExpected: '' }, base, commandView).config.port, undefined)
  assert.deepEqual(configFromDraft({ ...draft, portMode: 'off', portExpected: '' }, base, commandView).config.port, { mode: 'off' })
  assert.deepEqual(configFromDraft({ ...draft, portExpected: '8083' }, base, commandView).config.port, { mode: 'auto', expected: 8083 })
})

check('★ 命令单行 token：引号保留参数边界、可往返；未闭合引号报可读错误', () => {
  assert.deepEqual(formatArgv(['pnpm', 'run', 'release']), 'pnpm run release')
  assert.deepEqual(parseArgvLine('pnpm run release'), { ok: true, argv: ['pnpm', 'run', 'release'] })
  const original = ['node', 'app.js', '--name', 'hello world', '--empty', '', '--quote', 'say "hi"', 'C:\\tmp\\x']
  const encoded = formatArgv(original)
  const reparsed = parseArgvLine(encoded)
  assert.equal(reparsed.ok, true)
  assert.deepEqual(reparsed.argv, original)
  assert.match(parseArgvLine('node "oops').error, /unclosed quote/u)
  assert.match(parseArgvLine('node oops\\').error, /unfinished escape/u)

  const base = commandConfig()
  const built = configFromDraft({ ...draftOf(base, commandView), argv: 'node server.js --title "hello world" --port 3000' }, base, commandView)
  assert.equal(built.ok, true)
  assert.deepEqual(built.config.run.argv, ['node', 'server.js', '--title', 'hello world', '--port', '3000'])
})

// ───────────────────────── 环境变量：键值行 ─────────────────────────

check('env 行：空值合法、空行忽略、坏名 / 空名 / 重复键逐条报错', () => {
  const ok = parseEnvRows([{ key: 'A', value: '' }, { key: 'B', value: 'hello=world' }, { key: '', value: '' }])
  assert.deepEqual(ok.env, { A: '', B: 'hello=world' })
  assert.deepEqual(ok.errors, [])
  const bad = parseEnvRows([{ key: 'BAD NAME', value: '1' }, { key: '', value: 'x' }, { key: 'A', value: '1' }, { key: 'A', value: '2' }])
  assert.match(bad.errors[0], /not a valid environment variable name/u)
  assert.match(bad.errors[1], /variable name is empty/u)
  assert.match(bad.errors[2], /duplicate variable "A"/u)
  // 兼容的粘贴解析仍在
  const pasted = parseEnvLines('FOO\nBAR=1')
  assert.deepEqual(pasted.env, { BAR: '1' })
  assert.match(pasted.errors[0], /line 1: expected KEY=value/u)
})

check('★ env 行进入保存：坏行不静默丢；合法行写回对象', () => {
  const base = commandConfig()
  const draft = draftOf(base, commandView)
  const bad = configFromDraft({ ...draft, env: [{ key: '', value: 'OOPS' }] }, base, commandView)
  assert.equal(bad.ok, false)
  assert.match(bad.error, /Invalid environment variables/u)
  const good = configFromDraft({ ...draft, env: [{ key: 'NODE_ENV', value: 'development' }, { key: 'EMPTY', value: '' }] }, base, commandView)
  assert.equal(good.ok, true)
  assert.deepEqual(good.config.env, { NODE_ENV: 'development', EMPTY: '' })
})

// ───────────────────────── 基础校验与高级条件 ─────────────────────────

check('★ 基础校验与宿主同源：坏端口 / 坏 cwd / 空命令', () => {
  const base = commandConfig()
  const draft = draftOf(base, commandView)
  assert.match(configFromDraft({ ...draft, portExpected: '80a' }, base, commandView).error, /must be a number/u)
  assert.match(configFromDraft({ ...draft, portExpected: '70000' }, base, commandView).error, /between 1 and 65535/u)
  assert.match(configFromDraft({ ...draft, cwd: '/etc' }, base, commandView).error, /absolute/u)
  const empty = configFromDraft({ ...draft, name: '   ', argv: '' }, { ...base, name: 'X' }, commandView)
  assert.equal(empty.ok, false)
  assert.match(empty.error, /empty/u)
  const unnamed = configFromDraft({ ...draft, name: '   ' }, base, commandView)
  assert.equal(unnamed.ok, true)
  assert.equal(unnamed.config.name, 'pnpm')
})

check('★ 启动方式（fallback）往返；选兜底时清掉 devStrategy', () => {
  const base = fullConfig({ fallback: true })
  assert.equal(draftOf(base, springView).fallback, true)
  const built = configFromDraft(draftOf(base, springView), base, springView)
  assert.equal(built.ok, true)
  assert.equal(built.config.fallback, true)

  const normal = fullConfig()
  const builtNormal = configFromDraft(draftOf(normal, springView), normal, springView)
  assert.equal(builtNormal.ok, true)
  assert.equal('fallback' in builtNormal.config, false)

  const jbr = fullConfig({ devStrategy: 'jbr' })
  assert.equal(draftOf(jbr, springView).devStrategy, 'jbr')
  const builtJbr = configFromDraft(draftOf(jbr, springView), jbr, springView)
  assert.equal(builtJbr.ok, true)
  assert.equal(builtJbr.config.devStrategy, 'jbr')
  const cleared = configFromDraft({ ...draftOf(jbr, springView), fallback: true }, jbr, springView)
  assert.equal(cleared.ok, true)
  assert.equal('devStrategy' in cleared.config, false, '兜底 + 热更新策略必须归一为无 devStrategy')
})

check('★ 自动热更新偏好往返；关闭 / 兜底 / 非热更新配置不写 autoHotReload', () => {
  const base = fullConfig({ autoHotReload: true })
  const draft = draftOf(base, springView)
  assert.equal(draft.autoHotReload, true)
  assert.equal(hasAdvancedValues(springView, { ...emptyDraft(), autoHotReload: true }), true)
  const built = configFromDraft(draft, base, springView)
  assert.equal(built.ok, true)
  assert.equal(built.config.autoHotReload, true)

  const disabled = configFromDraft({ ...draft, autoHotReload: false }, base, springView)
  assert.equal(disabled.ok, true)
  assert.equal('autoHotReload' in disabled.config, false, '关闭时不留字段（缺省 = false）')

  const fallback = configFromDraft({ ...draft, fallback: true }, base, springView)
  assert.equal(fallback.ok, true)
  assert.equal('autoHotReload' in fallback.config, false, '兜底启动不能保留自动热更新')

  const nonDev = configFromDraft({ ...draftOf(commandConfig({ autoHotReload: true }), commandView), autoHotReload: true }, commandConfig({ autoHotReload: true }), commandView)
  assert.equal(nonDev.ok, true)
  assert.equal('autoHotReload' in nonDev.config, false, '视图没有自动热更新字段时不保留旧值')
})

check('高级区：默认收起；已有参数 / 环境变量 / 工具链覆盖 / 端口配置时自动展开', () => {
  const base = npmConfig()
  const draft = draftOf(base, npmView)
  assert.equal(hasAdvancedValues(npmView, draft), false)
  assert.equal(hasAdvancedValues(npmView, { ...draft, programArgs: '--watch' }), true)
  assert.equal(hasAdvancedValues(npmView, { ...draft, toolchainId: 'node_22' }), true)
  assert.equal(hasAdvancedValues(npmView, { ...draft, env: [{ key: 'NODE_ENV', value: 'test' }] }), true)
  assert.equal(hasAdvancedValues(npmView, { ...draft, portExpected: '5173' }), true)
  assert.equal(hasAdvancedValues(javaView, draftOf(fullConfig(), javaView)), true)
})

// ───────────────────────── 模板专属 options：新语言无需改核心 ─────────────────────────

check('★ 自定义声明字段：option 绑定按控件还原为 string / boolean / number / string[]，未知键保留', () => {
  const customTemplate = {
    id: 'fake-language-app',
    label: 'Fake language app',
    via: 'fake-via',
    configEditor: {
      version: 1,
      fields: [
        {
          id: 'profile',
          control: 'select',
          binding: { source: 'option', key: 'profile' },
          label: { zh: '配置档', en: 'Profile' },
          options: [
            { value: 'dev', label: 'dev' },
            { value: 'prod', label: 'prod' },
          ],
        },
        { id: 'verbose', control: 'toggle', binding: { source: 'option', key: 'verbose' }, label: 'Verbose' },
        { id: 'tags', control: 'tokens', binding: { source: 'option', key: 'tags' }, label: 'Tags' },
        { id: 'retries', control: 'number', binding: { source: 'option', key: 'retries' }, label: 'Retries' },
        { id: 'note', control: 'text', binding: { source: 'option', key: 'note' }, label: 'Note' },
        { id: 'broken', control: 'text', label: 'No binding' },
      ],
    },
  }
  assert.equal(OPTION_FIELD_CONTROLS.has('text'), true)
  const view = runEditorViewOf(customTemplate, { devCapable: false })
  const ids = view.fields.map((field) => field.id)
  assert.equal(ids.includes('broken'), false, '缺少 option binding 的自定义字段不进入视图')
  assert.equal(ids.includes('toolchain'), false)

  const base = commandConfig({
    id: 'cfg_fake',
    kind: 'fake-language-app',
    run: { via: 'fake-via', argv: ['fake', 'serve'], display: 'fake serve' },
    options: { profile: 'dev', legacyFlag: true },
  })
  const draft = draftOf(base, view)
  assert.equal(draft.toolchainId, '')
  assert.equal(draft.options.profile, 'dev')
  const built = configFromDraft(
    {
      ...draft,
      name: 'Fake serve',
      options: { profile: 'prod', verbose: 'true', tags: 'web "high priority"', retries: '3', note: 'hello' },
    },
    base,
    view,
  )
  assert.equal(built.ok, true, built.error)
  assert.deepEqual(built.config.options, {
    legacyFlag: true,
    profile: 'prod',
    verbose: true,
    tags: ['web', 'high priority'],
    retries: 3,
    note: 'hello',
  })
  const roundtrip = draftOf(built.config, view)
  assert.equal(roundtrip.options.tags, 'web "high priority"')
  assert.equal(roundtrip.options.verbose, 'true')
  const badNumber = configFromDraft({ ...draft, options: { retries: 'many' } }, base, view)
  assert.equal(badNumber.ok, false)
  assert.match(badNumber.error, /expected a number/u)
})

check('★ 通用渲染器不认识具体模板 id、不按 jdk 猜字段（源码断言）', () => {
  const editor = readFileSync(new URL('../../src/client/run-config-editor.tsx', import.meta.url), 'utf8')
  const form = readFileSync(new URL('../../src/client/run-config-form.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(editor, /npm-script|spring-boot|java-application|'jdk'|"jdk"/u)
  assert.doesNotMatch(form, /=== 'jdk'|\?\? 'jdk'/u)
  assert.match(editor, /view\.fields/u, '通用渲染器必须按宿主投影的字段渲染')
  assert.match(editor, /binding\.source === 'option'/u)
})

check('★ 运行页配置行不再有「热更新启动」入口（源码断言）', () => {
  const pane = readFileSync(new URL('../../src/client/run-configs-pane.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(pane, /actions\.run\(config\.id, 'dev'\)/u)
  assert.doesNotMatch(pane, /rc\.hotReload/u)
  assert.doesNotMatch(pane, /devCapabilityOf/u)
  assert.match(pane, /actions\.run\(config\.id, 'run'\)/u)
  assert.match(pane, /actions\.run\(config\.id, 'debug'\)/u)
  const mapper = readFileSync(new URL('../../src/client/dev-capability.ts', import.meta.url), 'utf8')
  assert.match(mapper, /export function devCapabilityOf/u)
  assert.match(mapper, /config\.capability\?\.dev/u)
  assert.doesNotMatch(mapper.replace(/\/\*[\s\S]*?\*\//g, ''), /\.run\.via/u)
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
