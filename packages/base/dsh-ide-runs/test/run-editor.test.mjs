/**
 * 运行编辑器契约（宿主投影）：模板声明 → 纯数据视图。
 * 钉住三件事：工具链必须显式；公共字段由核心统一补；未知 / 坏声明安全降级。
 */
import assert from 'node:assert/strict'

const { runEditorViewOf, runTypeViewOf, OPTION_FIELD_CONTROLS } = await import('../lib/launch/editor.js')
const { CORE_RUN_TYPES } = await import('../lib/domain/run-domain.js')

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

const coreTypes = CORE_RUN_TYPES
const byId = (id) => coreTypes.find((entry) => entry.id === id)

check('npm-script：显式 node 工具链；声明 command / programArgs / port，核心自动补公共字段', () => {
  const view = runEditorViewOf(byId('npm-script'), { devCapable: false, toolchainLabel: 'Node.js' })
  assert.equal(view.version, 1)
  assert.deepEqual(view.fields.map((field) => field.id), ['name', 'command', 'cwd', 'toolchain', 'programArgs', 'env', 'port'])
  assert.deepEqual(view.toolchain, { kind: 'node', label: 'Node.js' })
  assert.equal(view.fields.find((field) => field.id === 'toolchain').label.zh, 'Node.js 运行时')
  assert.equal(view.fields.find((field) => field.id === 'programArgs').label.zh, '脚本参数')
  assert.equal(view.fields.some((field) => field.id === 'vmArgs' || field.id === 'devStrategy' || field.id === 'launchMode'), false)
})

check('command：没有 toolchainKind 就没有工具链字段，也不出现任何 JVM 专属字段', () => {
  const view = runEditorViewOf(byId('command'), { devCapable: false })
  assert.equal(view.toolchain, undefined)
  assert.deepEqual(view.fields.map((field) => field.id), ['name', 'command', 'cwd', 'programArgs', 'env', 'port'])
  assert.doesNotMatch(JSON.stringify(view), /jdk|jvm|JDK|JVM/u)
})

check('工具链显示名来自调用方传入的 ToolchainSpec label；缺省只回退 kind，绝不写 JDK', () => {
  const python = runEditorViewOf(
    { id: 'python', label: 'Python', via: 'python', toolchainKind: 'python', configEditor: { version: 1, fields: [{ id: 'programArgs' }] } },
    { devCapable: true, toolchainLabel: 'Python' },
  )
  assert.deepEqual(python.toolchain, { kind: 'python', label: 'Python' })
  assert.equal(python.fields.find((field) => field.id === 'toolchain').label.zh, 'Python 运行时')
  const unknown = runEditorViewOf({ id: 'mystery', label: 'Mystery', via: 'command', toolchainKind: 'zig' }, { devCapable: false })
  assert.deepEqual(unknown.toolchain, { kind: 'zig', label: 'zig' })
  assert.doesNotMatch(JSON.stringify(unknown), /JDK|jdk/u)
})

check('兜底 / 热更新策略由显式能力派生：Spring Boot 型模板两个都有，兜底时隐藏热更新策略', () => {
  const view = runEditorViewOf(
    {
      id: 'spring-like',
      label: 'Spring-like',
      via: 'java',
      toolchainKind: 'jdk',
      fallback: { via: 'maven' },
      configEditor: { version: 1, fields: [{ id: 'programArgs', section: 'basic', order: 40 }, { id: 'vmArgs' }, { id: 'port' }] },
    },
    { devCapable: true, toolchainLabel: 'JDK' },
  )
  assert.deepEqual(view.fields.map((field) => field.id), [
    'name',
    'cwd',
    'programArgs',
    'toolchain',
    'launchMode',
    'autoHotReload',
    'devStrategy',
    'vmArgs',
    'env',
    'port',
  ])
  const launch = view.fields.find((field) => field.id === 'launchMode')
  assert.deepEqual(launch.options.map((option) => option.value), ['default', 'fallback'])
  assert.equal(launch.binding.key, 'fallback')
  assert.deepEqual(view.fields.find((field) => field.id === 'autoHotReload').when, { fallbackSelected: false })
  assert.deepEqual(view.fields.find((field) => field.id === 'devStrategy').when, { fallbackSelected: false })
})

check('旧模板没写 editor：仍得到核心公共字段；只有显式 toolchainKind 才出现工具链', () => {
  const oldCommand = runEditorViewOf({ id: 'old-command', label: 'Old', via: 'command' }, { devCapable: false })
  assert.deepEqual(oldCommand.fields.map((field) => field.id), ['name', 'cwd', 'env'])
  const oldJdk = runEditorViewOf({ id: 'old-java', label: 'Old Java', via: 'java', toolchainKind: 'jdk' }, { devCapable: true, toolchainLabel: 'JDK' })
  assert.equal(oldJdk.toolchain.kind, 'jdk')
  assert.equal(oldJdk.fields.some((field) => field.id === 'vmArgs'), false, '未声明 vmArgs 不凭 kind 猜出来')
})

check('自定义字段：只接受词表内控件 + option 绑定；select 无选项、核心自有 id、重复选项都规范掉', () => {
  assert.equal(OPTION_FIELD_CONTROLS.has('react-component'), false)
  assert.equal(OPTION_FIELD_CONTROLS.has('tokens'), true)
  const view = runEditorViewOf(
    {
      id: 'plugin-x',
      label: 'X',
      via: 'command',
      configEditor: {
        version: 1,
        fields: [
          { id: 'command', control: 'text', binding: { source: 'option', key: 'cmd' }, label: 'hijack' },
          { id: 'name', control: 'text', binding: { source: 'option', key: 'name' }, label: 'hijack' },
          { id: 'free', control: 'textarea', label: 'no binding' },
          { id: 'bad-control', control: 'react-component', binding: { source: 'option', key: 'x' }, label: 'bad' },
          { id: 'empty-select', control: 'select', binding: { source: 'option', key: 'x' }, label: 'bad' },
          {
            id: 'mode',
            control: 'select',
            binding: { source: 'option', key: 'mode' },
            label: 'Mode',
            options: [
              { value: 'a', label: 'A' },
              { value: 'a', label: 'A again' },
              { value: '', label: 'Auto' },
            ],
          },
          { id: 'count', control: 'number', binding: { source: 'option', key: 'count' }, label: 'Count', section: 'basic', order: 25 },
        ],
      },
    },
    { devCapable: false },
  )
  const ids = view.fields.map((field) => field.id)
  const command = view.fields.find((field) => field.id === 'command')
  assert.deepEqual(command.binding, { source: 'config', key: 'argv' }, '标准字段 id 仍绑定核心字段，不能被自定义声明改成 option')
  assert.equal(command.control, 'tokens')
  assert.equal(ids.filter((id) => id === 'name').length, 1, '核心自有字段不可被模板重复声明')
  assert.deepEqual(view.fields.find((field) => field.id === 'name').binding, { source: 'config', key: 'name' })
  assert.equal(ids.includes('free'), false)
  assert.equal(ids.includes('bad-control'), false)
  assert.equal(ids.includes('empty-select'), false)
  const mode = view.fields.find((field) => field.id === 'mode')
  assert.deepEqual(mode.options.map((option) => option.value), ['a', ''])
  assert.deepEqual(mode.binding, { source: 'option', key: 'mode' })
  assert.equal(mode.section, 'advanced')
  const count = view.fields.find((field) => field.id === 'count')
  assert.equal(count.section, 'basic')
  assert.equal(count.binding.key, 'count')
  assert.equal(ids.indexOf('count') < ids.indexOf('cwd'), true, '自定义 basic 字段按 order 插到 cwd 前')
})

check('runTypeViewOf：保留旧字段并附带 editor，devCapable / fallbackVia 形状不变', () => {
  const view = runTypeViewOf(
    { id: 'x', label: 'X', via: 'java', toolchainKind: 'jdk', fallback: { via: 'maven' } },
    { devCapable: true, toolchainLabel: 'JDK' },
  )
  assert.equal(view.id, 'x')
  assert.equal(view.fallbackVia, 'maven')
  assert.equal(view.toolchainKind, 'jdk')
  assert.equal(view.devCapable, true)
  assert.equal(view.editor.version, 1)
  assert.equal(view.editor.toolchain.label, 'JDK')
})

process.stdout.write(`\n${String(passed)} passed, ${String(failed)} failed\n`)
if (failed > 0) process.exitCode = 1
