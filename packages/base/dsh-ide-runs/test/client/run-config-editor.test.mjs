import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RunConfigEditor } from '../../.scratch/client/client/run-config-editor.js'
import { emptyDraft, draftOf } from '../../.scratch/client/client/run-config-form.js'
const { runEditorViewOf } = await import('../../lib/launch/editor.js')
const { CORE_RUN_TYPES } = await import('../../lib/domain/run-domain.js')

const coreTypes = CORE_RUN_TYPES
const npmType = coreTypes.find((entry) => entry.id === 'npm-script')
const commandType = coreTypes.find((entry) => entry.id === 'command')
const npmView = runEditorViewOf(npmType, { devCapable: false, toolchainLabel: 'Node.js' })
const commandView = runEditorViewOf(commandType, { devCapable: false })

const noop = () => undefined
/** 最近一次传给注入 Modal 的 props（断言弹窗契约）。 */
let lastModalProps

/**
 * 与平台 Modal 同形的 SSR 测试壳：真实 Modal 用 portal，Node 服务端渲染不出；
 * 这里只验证纯视图把标题、关闭、内容、底栏按契约交给 Modal。
 */
function FakeModal(props) {
  lastModalProps = props
  return createElement(
    'div',
    {
      className: props.className,
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': props.title,
      'data-test-modal': props.open ? 'open' : 'closed',
    },
    createElement('h2', null, props.title),
    createElement('button', { type: 'button', 'aria-label': props.closeLabel, onClick: props.onClose }, '×'),
    props.children,
    props.footer === undefined ? null : createElement('div', { className: 'test-modal-footer' }, props.footer),
  )
}

/** 渲染通用编辑器（未安装 locale 时走 zh 字典）。 */
function renderEditor(props) {
  lastModalProps = undefined
  return renderToStaticMarkup(
    createElement(RunConfigEditor, {
      modal: FakeModal,
      onChange: noop,
      onCancel: noop,
      onSave: noop,
      busy: false,
      ...props,
    }),
  )
}

/** 一条 npm release 配置（真实工作区形态）。 */
function npmConfig(overrides = {}) {
  return {
    id: 'cfg_migrated_release',
    name: 'dsh-plugins · release',
    kind: 'npm-script',
    origin: 'migration',
    cwd: '',
    run: { via: 'command', argv: ['pnpm', 'run', 'release'], display: 'pnpm run release' },
    programArgs: [],
    vmArgs: [],
    env: {},
    port: { mode: 'auto' },
    anchor: { file: '', mainClass: 'release' },
    maxInstances: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

/** 工作区混合工具链：只有 Node 应出现在 npm 的表单提示里。 */
const toolchains = {
  resolved: { jdk: 'jdk_21', node: 'node_24', maven: 'maven_39', gradle: 'gradle_8' },
  entries: [
    { id: 'jdk_21', kind: 'jdk', path: '/opt/jdk-21', source: 'manual', label: 'JDK', version: '21.0.12' },
    { id: 'node_24', kind: 'node', path: '/opt/node-24/bin/node', source: 'manual', label: 'toolchain spec', version: '24.22.0' },
    { id: 'maven_39', kind: 'maven', path: '/opt/maven/bin/mvn', source: 'manual', label: 'Maven', version: '3.9.9' },
    { id: 'gradle_8', kind: 'gradle', path: '/opt/gradle/bin/gradle', source: 'manual', label: 'Gradle', version: '8.10' },
  ],
  line: 'JDK jdk-21 (JDK) · Maven 3.9.9 · Gradle 8.10 · Node node-24 (toolchain spec)',
  diagnostics: [],
}

test('★ npm release 编辑态：默认只显示名称 / 单行命令 / 工作目录 + 更多选项，没有任何 JDK / JVM / 端口噪音', () => {
  const base = npmConfig()
  const draft = draftOf(base, npmView)
  const html = renderEditor({ draft, view: npmView, templateLabel: 'npm script', base, toolchains })
  assert.match(html, /role="dialog"/)
  assert.match(html, /aria-modal="true"/)
  assert.match(html, /aria-label="编辑运行配置"/u)
  assert.equal(lastModalProps.open, true)
  assert.equal(lastModalProps.title, '编辑运行配置')
  assert.equal(lastModalProps.closeLabel, '关闭')
  assert.equal(lastModalProps.className, 'dsh-runs-config-modal')
  assert.equal(lastModalProps.contentClassName, 'dsh-runs-config-modal-content')
  assert.match(html, /data-runs-config-editor="npm-script"/)
  assert.match(html, /<form id="dsh-runs-field-cfg_migrated_release-form"/u, '表单在 Modal 内容区，底栏按钮通过 form 属性提交')
  assert.match(
    html,
    /<button type="submit" form="dsh-runs-field-cfg_migrated_release-form"[^>]*>保存<\/button>/u,
    '保存按钮在 Modal footer 内，仍能提交弹窗里的表单',
  )
  assert.match(html, /data-modal-autofocus="true"/u, '初始焦点按平台 Modal 约定落在名称输入框')
  assert.match(html, /value="pnpm run release"/, '命令是单行输入，不是三行 textarea')
  assert.match(html, /编辑运行配置/u)
  assert.match(html, /data-runs-config-field="name"/)
  assert.match(html, /data-runs-config-field="command"/)
  assert.match(html, /data-runs-config-field="cwd"/)
  for (const hidden of ['toolchain', 'programArgs', 'vmArgs', 'env', 'port', 'launchMode', 'autoHotReload', 'devStrategy']) {
    assert.doesNotMatch(html, new RegExp(`data-runs-config-field="${hidden}"`), `${hidden} 默认应收在更多选项里`)
  }
  assert.equal(html.includes('<textarea'), false)
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /更多选项/u)
  assert.doesNotMatch(html, /JDK|JVM|jdk|jvm|Gradle|Maven|端口策略/u)
  assert.match(html, /type="submit"[^>]*>保存</u)
  assert.match(html, /取消/u)
})

test('★ npm 有高级值时自动展开：只显示 Node.js 运行时及生效信息，不混入 JDK / Maven / Gradle', () => {
  const base = npmConfig({ programArgs: ['--watch'], env: { NODE_ENV: 'test' }, port: { mode: 'auto', expected: 5173 } })
  // toolchainId 为空时 getBy 继承；另测单独指定 id 的提示。
  const inherited = renderEditor({
    draft: draftOf(base, npmView),
    view: npmView,
    templateLabel: 'npm script',
    base,
    toolchains,
  })
  assert.match(inherited, /aria-expanded="true"/)
  assert.match(inherited, /data-runs-config-field="toolchain"/)
  assert.match(inherited, /Node\.js 运行时/u)
  assert.match(inherited, /实际使用：Node\.js 24\.22\.0 · 继承项目\/全局/u)
  assert.match(inherited, /data-runs-config-field="programArgs"/)
  assert.match(inherited, /data-runs-config-field="env"/)
  assert.match(inherited, /value="NODE_ENV"/)
  assert.match(inherited, /value="test"/)
  assert.match(inherited, /data-runs-config-field="port"/)
  assert.match(inherited, /value="5173"/)
  assert.doesNotMatch(inherited, /JDK|Maven|Gradle|JVM 参数/u, '全局工具链摘要不得出现在 Node 字段里')
  assert.doesNotMatch(inherited, /data-runs-config-field="vmArgs"/)

  const selected = npmConfig({ toolchain: { node: 'node_24' } })
  const overridden = renderEditor({
    draft: draftOf(selected, npmView),
    view: npmView,
    templateLabel: 'npm script',
    base: selected,
    toolchains,
  })
  assert.match(overridden, /实际使用：Node\.js 24\.22\.0 · 已单独指定/u)
  assert.match(overridden, /<option value="node_24"[^>]*selected="">/u)
})

test('新建纯 command：没有工具链、没有 JVM 字段；基础区只有名称 / 命令 / 工作目录', () => {
  const draft = emptyDraft(commandType)
  const html = renderEditor({ draft, view: commandView, templateLabel: 'Command' })
  assert.match(html, /新建运行配置/u)
  assert.match(html, /data-runs-config-field="name"/)
  assert.match(html, /data-runs-config-field="command"/)
  assert.match(html, /data-runs-config-field="cwd"/)
  assert.doesNotMatch(html, /data-runs-config-field="toolchain"|JDK|JVM|jvm|jdk/u)
})

test('Spring Boot：JDK / 启动方式 / 热更新 / JVM 参数由视图给出；选兜底时热更新字段消失', () => {
  const springType = {
    id: 'spring-boot',
    label: 'Spring Boot',
    via: 'java',
    toolchainKind: 'jdk',
    fallback: { via: 'maven' },
    configEditor: {
      version: 1,
      fields: [{ id: 'programArgs', section: 'basic', order: 40 }, { id: 'vmArgs' }, { id: 'port' }],
    },
  }
  const springView = runEditorViewOf(springType, { devCapable: true, toolchainLabel: 'JDK' })
  const base = {
    ...npmConfig(),
    id: 'cfg_boot',
    name: 'OrderServiceApplication',
    kind: 'spring-boot',
    anchor: { file: 'A.java', mainClass: 'com.shop.A', line: 1 },
    cwd: 'order-service',
    run: { via: 'java', argv: [], module: 'order-service', display: 'java -cp <classpath> com.shop.A' },
    programArgs: ['--spring.profiles.active=dev'],
    vmArgs: ['-Xmx1g'],
    env: { SPRING_PROFILES_ACTIVE: 'dev' },
    toolchain: { jdk: 'jdk_21' },
    port: { mode: 'auto', expected: 8083 },
  }
  const normal = renderEditor({ draft: draftOf(base, springView), view: springView, templateLabel: 'Spring Boot', base, toolchains })
  for (const id of ['name', 'cwd', 'programArgs', 'toolchain', 'launchMode', 'autoHotReload', 'devStrategy', 'vmArgs', 'env', 'port']) {
    assert.match(normal, new RegExp(`data-runs-config-field="${id}"`), `Spring Boot 应显示 ${id}`)
  }
  assert.equal(normal.includes('data-runs-config-field="command"'), false, 'Java 命令由宿主生成，不伪装成可编辑 argv')
  assert.match(normal, /当前命令/u)
  assert.match(normal, /java -cp &lt;classpath&gt; com\.shop\.A/u)
  assert.match(normal, /JDK 运行时/u)
  assert.match(normal, /value="-Xmx1g"/u)
  assert.match(normal, /实际使用：JDK 21\.0\.12 · 已单独指定/u)
  const autoOn = renderEditor({
    draft: { ...draftOf(base, springView), autoHotReload: true },
    view: springView,
    templateLabel: 'Spring Boot',
    base,
    toolchains,
  })
  assert.match(
    autoOn,
    /id="dsh-runs-field-cfg_boot-autoHotReload"[^>]*role="switch"[^>]*aria-checked="true"/u,
    '开启自动热更新时开关应为 checked',
  )
  assert.match(autoOn, /启动后自动开启热更新/u)

  const fallback = renderEditor({
    draft: { ...draftOf(base, springView), fallback: true },
    view: springView,
    templateLabel: 'Spring Boot',
    base,
    toolchains,
  })
  assert.match(fallback, /data-runs-config-field="launchMode"/)
  assert.equal(fallback.includes('data-runs-config-field="autoHotReload"'), false, '兜底模式下不渲染自动热更新')
  assert.equal(fallback.includes('data-runs-config-field="devStrategy"'), false, '兜底模式下不渲染热更新策略')
})

test('模板专属声明：自定义 option 字段由通用渲染器直接显示，不需要改编辑器代码', () => {
  const customType = {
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
            { value: 'dev', label: { zh: '开发', en: 'Development' } },
            { value: 'prod', label: { zh: '生产', en: 'Production' } },
          ],
        },
        { id: 'verbose', control: 'toggle', binding: { source: 'option', key: 'verbose' }, label: { zh: '详细日志', en: 'Verbose' } },
        { id: 'tags', control: 'tokens', binding: { source: 'option', key: 'tags' }, label: { zh: '标签', en: 'Tags' } },
        { id: 'attempts', control: 'number', binding: { source: 'option', key: 'attempts' }, label: { zh: '重试次数', en: 'Retries' } },
      ],
    },
  }
  const view = runEditorViewOf(customType, { devCapable: false })
  const base = npmConfig({
    id: 'cfg_fake',
    name: 'Fake app',
    kind: 'fake-language-app',
    run: { via: 'fake-via', argv: ['fake', 'serve'], display: 'fake serve' },
    options: { profile: 'dev', verbose: true, tags: ['web', 'api'], attempts: 3 },
  })
  const html = renderEditor({ draft: draftOf(base, view), view, templateLabel: 'Fake language app', base })
  assert.match(html, /data-runs-config-field="profile"/)
  assert.match(html, /配置档/u)
  assert.match(html, /<option value="dev" selected="">开发<\/option>/u)
  assert.match(html, /data-runs-config-field="verbose"/)
  assert.match(html, /role="switch" aria-checked="true"/u)
  assert.match(html, /value="web api"/u)
  assert.match(html, /data-runs-config-field="attempts"/)
  assert.match(html, /value="3"/u)
  assert.doesNotMatch(html, /JDK|JVM|toolchain/u)
})

test('弹窗关闭：Esc / 遮罩走 onClose；保存中忽略关闭，底栏按钮禁用', () => {
  let cancelled = 0
  renderEditor({
    draft: draftOf(npmConfig(), npmView),
    view: npmView,
    templateLabel: 'npm script',
    onCancel: () => {
      cancelled += 1
    },
  })
  assert.equal(typeof lastModalProps.onClose, 'function')
  lastModalProps.onClose()
  assert.equal(cancelled, 1)

  const busyHtml = renderEditor({
    draft: draftOf(npmConfig(), npmView),
    view: npmView,
    templateLabel: 'npm script',
    busy: true,
    onCancel: () => {
      cancelled += 1
    },
  })
  lastModalProps.onClose()
  assert.equal(cancelled, 1, '保存中关闭是 no-op')
  assert.match(busyHtml, /保存中…/u)
  assert.match(busyHtml, /<button type="button" class="dsh-runs-cfg-secondary" disabled="">取消<\/button>/u)
  assert.match(busyHtml, /<button type="submit"[^>]*disabled="">保存中…<\/button>/u)
})

test('★ 适配层使用平台 Modal；运行面板只挂一个弹窗，不再替换列表行（源码断言）', async () => {
  const { readFileSync } = await import('node:fs')
  const dialog = readFileSync(new URL('../../src/client/run-config-dialog.tsx', import.meta.url), 'utf8')
  const pane = readFileSync(new URL('../../src/client/run-configs-pane.tsx', import.meta.url), 'utf8')
  const editor = readFileSync(new URL('../../src/client/run-config-editor.tsx', import.meta.url), 'utf8')
  assert.match(dialog, /import \{ Modal \} from '@deepseek-ai\/dsh-client-ui-primitives'/u)
  assert.match(dialog, /<RunConfigEditor \{\.\.\.props\} modal=\{Modal\} \/>/u)
  assert.match(pane, /<RunConfigDialog/u)
  assert.doesNotMatch(pane, /<RunConfigEditor/u)
  assert.doesNotMatch(pane, /dsh-runs-cfg-editor-item/u, '列表行不再被内联编辑器替换')
  assert.doesNotMatch(editor, /@deepseek-ai\/dsh-client-ui-primitives/u, '纯编辑器视图不直接依赖平台组件，便于 SSR 测试')
  assert.doesNotMatch(editor, /role="dialog"/u, '遮罩和 dialog 角色由平台 Modal 提供')
})

test('★ 运行配置行：单击直接打开编辑弹窗，不再要求双击才响应', async () => {
  const { readFileSync } = await import('node:fs')
  const pane = readFileSync(new URL('../../src/client/run-configs-pane.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(pane, /onDoubleClick=/u, '配置行不再只响应双击（单击无反馈）')
  assert.match(pane, /const openConfigEditor = \(\): void => \{\s*selectThis\(\)\s*void openEditor\(config\)\s*\}/u)
  assert.equal((pane.match(/onClick=\{openConfigEditor\}/gu) ?? []).length, 2, '配置主行与命令副行单击都打开编辑')
  assert.match(pane, /title=\{localized\(OPEN_CONFIG\)\}/u, '提示写明点击即编辑')
})

test('★ 顶部运行条：工具链摘要按当前模板显式 kind 计算，npm 不再显示 JDK / Gradle', async () => {
  const { readFileSync } = await import('node:fs')
  const { runToolchainDisplayOf, runToolchainSelectionOf } = await import('../../.scratch/client/client/run-toolchain-display.js')
  const inherited = runToolchainDisplayOf(npmView, toolchains, '')
  assert.ok(inherited)
  assert.equal(inherited.compact, 'Node.js 24.22.0 · 继承项目/全局')
  assert.doesNotMatch(`${inherited.compact} ${inherited.text}`, /JDK|Maven|Gradle/u)

  const selectedConfig = npmConfig({ toolchain: { node: 'node_24' } })
  assert.equal(runToolchainSelectionOf(selectedConfig, npmView), 'node_24')
  const selected = runToolchainDisplayOf(npmView, toolchains, runToolchainSelectionOf(selectedConfig, npmView))
  assert.equal(selected.compact, 'Node.js 24.22.0 · 已单独指定')

  const missing = runToolchainDisplayOf(npmView, { ...toolchains, resolved: { jdk: 'jdk_21' }, entries: toolchains.entries.filter((entry) => entry.kind !== 'node') }, '')
  assert.equal(missing.compact, 'Node.js 未配置')
  const broken = runToolchainDisplayOf(npmView, toolchains, 'node_removed')
  assert.equal(broken.warning, true)
  assert.match(broken.compact, /工具链不可用/u)

  assert.equal(runToolchainDisplayOf(commandView, toolchains, ''), undefined, '纯命令没有工具链声明 → 顶部不显示工具链')
  assert.equal(runToolchainDisplayOf(undefined, toolchains, ''), undefined)
  const java = runToolchainDisplayOf({ version: 1, fields: [], toolchain: { kind: 'jdk', label: 'JDK' } }, toolchains, '')
  assert.equal(java.compact, 'JDK 21.0.12 · 继承项目/全局')

  const bar = readFileSync(new URL('../../src/client/run-bar.tsx', import.meta.url), 'utf8')
  assert.match(bar, /launchRunTypes\(\)/u)
  assert.match(bar, /runToolchainDisplayOf\(/u)
  assert.doesNotMatch(bar.replace(/\/\*[\s\S]*?\*\//gu, ''), /\.line\b/u, '运行条不再直接读取全局 toolchains.line')
})
