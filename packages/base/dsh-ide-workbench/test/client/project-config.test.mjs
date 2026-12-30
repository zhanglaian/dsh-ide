// **项目配置弹窗（票 07）** —— 纯逻辑 + SSR 结构。
//
// 仓库没有 jsdom/react-test-renderer，键盘/焦点的事件级测试没有通道（和开发面板
// 测试同一取舍），所以分三层取证：
//
//   1. **纯逻辑**：draft 恢复/保存、环境变量表格（增删/逐行校验/重复 key）、
//      端口与 cwd 校验、工具链字段汇总、关窗意图（dirty/busy/confirming）、
//      候选选中/解析高亮、焦点下标；
//   2. **SSR 结构**：`ProjectConfigDialogView` 直接摆中间态（分组切换 / 候选
//      加载中/空/错误 / 下载中/成功/失败 / 脏检查确认 / 环境变量行内错误），
//      断言 ARIA、分组、按钮禁用态；
//   3. **平台 Modal 契约**：视图通过 props 注入假 Modal（`react-dom/server` 不能
//      渲染 portal），断言视图确实以「open + title + closeLabel + className +
//      children」走平台 Modal 契约（真实 Modal 的 portal/Esc/Tab/回焦由平台保证）。
//
// 菜单注册 / 打开弹窗 / overlay 槽在 `bundle.test.mjs` 里用假 ctx 断言。
// 下载状态机（横幅与弹窗共享）的纯状态测试也在这里（直接 import `.scratch` 产物）。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

installDom()

const require_ = createRequire(import.meta.url)
const { createElement } = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 平台运行时提供的种子模块。 */
const SEED_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

test.before(() => {
  const bundle = statSync(fileURLToPath(bundlePath))
  let newest = { path: '', mtimeMs: 0 }
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const info = statSync(full)
      if (info.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: info.mtimeMs }
    }
  }
  walk(join(packageRoot, 'src'))
  assert.ok(bundle.mtimeMs >= newest.mtimeMs, `client/client.js 比源码旧（最新源码 ${newest.path}）—— 先构建`)
})

/**
 * 装载 bundle 的导出。
 *
 * @returns bundle 的 exports。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  let loaded
  globalThis.window = globalThis
  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry
    },
  }
  const stubRequire = (id) => {
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id}`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (id === '@deepseek-ai/dsh-client-ui-slots') {
      return { resolveSlotLabel: (label) => (typeof label === 'function' ? label() : label) }
    }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return new Proxy({}, { get: () => function Stub() { return null } })
    }
    return {}
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

const exports_ = loadBundle()

// 票 07 新增的纯逻辑 / 远端面没有从 bundle 入口再导出（index.tsx 不在本票写域），
// 直接 import `.scratch` 编译产物 —— 与其它客户端纯逻辑测试同一做法。
const modelModule = await import('../../.scratch/client/client/project-config/model.js')
const remoteModule = await import('../../.scratch/client/client/project-config/remote.js')
const downloadModule = await import('../../.scratch/client/client/project-config/toolchain-download.js')

// 绑定 locale（和真实 apply 一样）：SSR 里的 `{p1}` 要真的被替换，否则断言的是模板。
exports_.__installLocaleForTests({
  bind: () => (key, params) => {
    const text = exports_.__zhForTests[key] ?? key
    if (params === undefined) return text
    return text.replace(/\{(\w+)\}/gu, (_match, name) => String(params[name] ?? `{${name}}`))
  },
})

/** 一张 Java 分组（与 runs 客户端注册的一致）。 */
const JAVA_GROUP = { languageId: 'java', label: 'Java', toolchains: ['jdk', 'maven'], env: true, runDefaults: true }

/** 一份完整的已保存配置。 */
const SAVED = {
  toolchain: { jdk: '/jdks/21', maven: '/opt/maven' },
  env: { SPRING_PROFILES_ACTIVE: 'dev' },
  run: { cwd: 'order-service', jvmArgs: ['-Xmx1g'], programArgs: ['--x=1'], port: { mode: 'auto', expected: 8083 } },
}

/** 左侧分组 nav（与容器算出来的一致）。 */
const NAV = [
  { id: 'toolchain', label: '运行环境' },
  { id: 'env', label: '环境变量' },
]

/** 最后一次渲染时假 Modal 收到的 props（断言「确实走平台 Modal 契约」用）。 */
let lastModalProps

/**
 * 契约同形的假 Modal：平台 Modal 在 SSR 里不可渲染（portal），测试把它换成
 * 一个普通 div —— 断言点正是「视图怎么调 Modal」。
 * @param {object} props - ProjectConfigModalContract。
 * @returns {object} React 元素。
 */
function FakeModal(props) {
  lastModalProps = props
  return createElement(
    'div',
    {
      'data-modal-stub': '',
      role: 'dialog',
      'aria-modal': 'true',
      'data-modal-title': props.title,
      'data-modal-close-label': props.closeLabel,
      'data-modal-open': props.open ? '' : 'no',
      className: props.className,
    },
    props.children,
  )
}

/** SSR 一版弹窗视图。 */
function view(overrides = {}) {
  const draft = overrides.draft ?? exports_.draftOf(SAVED)
  lastModalProps = undefined
  return renderToStaticMarkup(
    createElement(exports_.ProjectConfigDialogView, {
      title: '项目配置',
      subtitle: '/work/shop',
      navItems: NAV,
      activeGroup: 'toolchain',
      onSelectGroup: () => undefined,
      onGroupKeyDown: () => undefined,
      groups: [JAVA_GROUP],
      toolchainFields: ['jdk', 'maven'],
      draft,
      onChange: () => undefined,
      diagnostics: [],
      busy: false,
      dirty: false,
      confirmingDiscard: false,
      loading: false,
      onRequestClose: () => undefined,
      onApply: () => undefined,
      onOk: () => undefined,
      onBrowse: () => undefined,
      onConfirmDiscard: () => undefined,
      onKeepEditing: () => undefined,
      modal: FakeModal,
      ...overrides,
    }),
  )
}

// ───────────────────────── 恢复层：配置 → 表单 ─────────────────────────

test('draftOf：工具链 / env / 运行默认都进表单；缺省字段是空', () => {
  const draft = exports_.draftOf(SAVED)
  assert.equal(draft.toolchain.jdk, '/jdks/21')
  assert.equal(draft.toolchain.maven, '/opt/maven')
  assert.equal(draft.toolchain.node, '')
  assert.equal(draft.env, 'SPRING_PROFILES_ACTIVE=dev')
  assert.equal(draft.cwd, 'order-service')
  assert.equal(draft.jvmArgs, '-Xmx1g')
  assert.equal(draft.programArgs, '--x=1')
  assert.equal(draft.portMode, 'auto')
  assert.equal(draft.portExpected, '8083')

  const empty = exports_.draftOf({})
  assert.deepEqual(empty.toolchain, { jdk: '', maven: '', node: '' })
  assert.equal(empty.env, '')
  assert.equal(exports_.draftSignature(empty), exports_.draftSignature(exports_.emptyDraft()))
})

test('★ 未知工具链键保留：打开弹窗保存不会洗掉其它语言写的 python/node', () => {
  const base = { toolchain: { jdk: '/jdks/21', python: '/usr/bin/python3', node: '/usr/bin/node' } }
  const built = exports_.draftToValues(exports_.draftOf(base), ['jdk'], base)
  assert.equal(built.ok, true)
  assert.deepEqual(built.values.toolchain, {
    jdk: '/jdks/21',
    python: '/usr/bin/python3',
    node: '/usr/bin/node',
  })

  const cleared = exports_.draftToValues({ ...exports_.draftOf(base), toolchain: { jdk: '' } }, ['jdk'], base)
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.values.toolchain, { python: '/usr/bin/python3', node: '/usr/bin/node' })
})

test('★ 保存往返：draftOf → draftToValues 字段不丢；空 toolchain/env/run 不写空值', () => {
  const built = exports_.draftToValues(exports_.draftOf(SAVED), ['jdk', 'maven'])
  assert.equal(built.ok, true)
  assert.deepEqual(built.values.toolchain, { jdk: '/jdks/21', maven: '/opt/maven' })
  assert.deepEqual(built.values.env, { SPRING_PROFILES_ACTIVE: 'dev' })
  assert.deepEqual(built.values.run, SAVED.run)

  const cleared = exports_.draftToValues(exports_.emptyDraft(), ['jdk', 'maven'])
  assert.equal(cleared.ok, true)
  assert.deepEqual(cleared.values, {})
})

// ───────────────────────── 校验层：可读错误 ─────────────────────────

test('★ 环境变量：坏行 / 空 key / 非法名字逐条报错（不静默丢）', () => {
  const parsed = exports_.parseEnvLines('FOO\nBAR=1\n=2\nBAD NAME=3')
  assert.deepEqual(parsed.env, { BAR: '1' })
  assert.equal(parsed.errors.length, 3)
  assert.match(parsed.errors[0], /expected KEY=value/)

  const built = exports_.draftToValues({ ...exports_.emptyDraft(), env: 'OOPS' }, [])
  assert.equal(built.ok, false)
  assert.match(built.error, /Invalid environment variables/)
})

test('★ 环境变量：重复 key 是可读错误（后一行不会静默覆盖前一行）', () => {
  const parsed = exports_.parseEnvLines('FOO=1\nFOO=2')
  assert.deepEqual(parsed.env, { FOO: '1' }, '第一行赢，和旧行为一致，但现在会报错')
  assert.equal(parsed.errors.length, 1)
  assert.match(parsed.errors[0], /duplicate environment variable "FOO"/)

  const built = exports_.draftToValues({ ...exports_.emptyDraft(), env: 'FOO=1\nFOO=2' }, [])
  assert.equal(built.ok, false, '有重复 key 时保存必须失败（否则用户以为写进去了）')
  assert.match(built.error, /duplicate environment variable/)
})

test('★ 环境变量表格：draft.env 文本 ↔ 行投影；增 / 改 / 删都保持其余行', () => {
  const table = modelModule.envRowsOf('A=1\nB=2')
  assert.deepEqual(
    table.rows.map((row) => [row.key, row.value]),
    [
      ['A', '1'],
      ['B', '2'],
    ],
  )
  assert.deepEqual(table.errors, [])

  const added = modelModule.addEnvRow('A=1')
  assert.equal(added, 'A=1\n=')

  const patched = modelModule.patchEnvRow('A=1\nB=2', 1, { key: 'C' })
  assert.equal(patched, 'A=1\nC=2')

  const patchedValue = modelModule.patchEnvRow('A=1', 0, { value: 'x=y' })
  assert.equal(patchedValue, 'A=x=y', '值里的 = 不能被当成新的键值分隔')

  const removed = modelModule.removeEnvRow('A=1\nB=2', 0)
  assert.equal(removed, 'B=2')
  assert.equal(modelModule.removeEnvRow('A=1', 9), 'A=1', '越界删除原样返回')

  // 行内错误：空 key / 非法名字 / 重复 / 缺 = —— 每行各自带可读原因。
  const bad = modelModule.envRowsOf('=1\nBAD NAME=2\nA=3\nA=4\nNOVALUE')
  assert.equal(bad.rows.length, 5)
  assert.match(bad.rows[0].error, /must not be empty/)
  assert.match(bad.rows[1].error, /not a valid environment variable name/)
  assert.match(bad.rows[3].error, /duplicate/)
  assert.match(bad.rows[4].error, /expected KEY=value/)
  assert.equal(bad.rows[2].error, undefined)
})

test('★ 端口：非数字 / 越界 → 可读错误；off + 留空 = 只写 mode', () => {
  const nonNumeric = exports_.draftToValues({ ...exports_.emptyDraft(), portExpected: '80a' }, [])
  assert.equal(nonNumeric.ok, false)
  assert.match(nonNumeric.error, /must be a number/)

  const tooBig = exports_.draftToValues({ ...exports_.emptyDraft(), portExpected: '70000' }, [])
  assert.equal(tooBig.ok, false)
  assert.match(tooBig.error, /between 1 and 65535/)

  const off = exports_.draftToValues({ ...exports_.emptyDraft(), portMode: 'off' }, [])
  assert.deepEqual(off.values, { run: { port: { mode: 'off' } } })
})

test('★ 运行默认 cwd：绝对路径 / .. 越界 → 可读错误', () => {
  const absolute = exports_.draftToValues({ ...exports_.emptyDraft(), cwd: '/etc' }, [])
  assert.equal(absolute.ok, false)
  assert.match(absolute.error, /absolute/)
  const escape = exports_.draftToValues({ ...exports_.emptyDraft(), cwd: '../other' }, [])
  assert.equal(escape.ok, false)
  assert.match(escape.error, /climb out/)
})

// ───────────────────────── 分组 schema ─────────────────────────

test('★ 工具链字段来自 provider：Java → JDK/Maven（顺序固定、去重）', () => {
  assert.deepEqual(exports_.toolchainFieldsOf([JAVA_GROUP]), ['jdk', 'maven'])
  assert.deepEqual(
    exports_.toolchainFieldsOf([
      { ...JAVA_GROUP, toolchains: ['maven', 'node'] },
      { ...JAVA_GROUP, languageId: 'kotlin', toolchains: ['jdk', 'maven'] },
    ]),
    ['jdk', 'maven', 'node'],
  )
  assert.deepEqual(exports_.toolchainFieldsOf([]), [], '没有 provider 时没有工具链字段（降级）')
})

test('★ 分组列表：只有运行环境与环境变量；没有工具字段时只剩环境变量', () => {
  assert.deepEqual(exports_.configGroupIds(true), ['toolchain', 'env'])
  assert.deepEqual(exports_.configGroupIds(false), ['env'])
})

// ───────────────────── 票 05：项目配置 × 全局设置（继承 / 设为全局默认） ─────────────────────

/** 一份全局设置目录（只含票 05 用到的 kinds → fields 结构）。 */
const GLOBAL_CATALOG = {
  kinds: [
    { kind: 'jdk', fields: [{ key: 'path', value: '/global/jdk21' }] },
    { kind: 'maven', fields: [{ key: 'command', value: '/global/mvn' }] },
    { kind: 'gradle', fields: [{ key: 'command', value: '' }] },
    { kind: 'python', fields: [{ key: 'path', value: '/usr/bin/python3' }] },
  ],
}

test('★ globalKeyOfField：由 catalog 的 kind/首字段决定，外壳不写死语言映射；未知 kind 退 <kind>.path', () => {
  assert.equal(modelModule.globalKeyOfField('jdk', GLOBAL_CATALOG), 'jdk.path')
  assert.equal(modelModule.globalKeyOfField('maven', GLOBAL_CATALOG), 'maven.command')
  assert.equal(modelModule.globalKeyOfField('gradle', GLOBAL_CATALOG), 'gradle.command')
  assert.equal(modelModule.globalKeyOfField('node', GLOBAL_CATALOG), 'node.path')
  assert.equal(modelModule.globalKeyOfField('python', GLOBAL_CATALOG), 'python.path')
  assert.equal(modelModule.globalKeyOfField('rust', GLOBAL_CATALOG), 'rust.path', '未知 kind 也有可写的键（宿主保留未知键）')
  assert.equal(modelModule.globalKeyOfField('maven'), 'maven.path', '没有 catalog 时退 <kind>.path')
})

test('★ 全局行：没有 catalog（旧宿主）→ 空数组，视图静默不显示', () => {
  assert.deepEqual(modelModule.projectConfigGlobalRowsOf(undefined, ['jdk', 'maven']), [])
  assert.deepEqual(modelModule.projectConfigGlobalRowsOf(undefined, []), [])
})

test('★ 全局行：项目为空 + 全局有值 → 继承；项目空 + 全局空 → globalValue 缺失', () => {
  const rows = modelModule.projectConfigGlobalRowsOf(GLOBAL_CATALOG, ['jdk', 'maven', 'gradle'])
  assert.deepEqual(
    rows.map((row) => row.globalKey),
    ['jdk.path', 'maven.command', 'gradle.command'],
  )
  assert.equal(rows[0].globalValue, '/global/jdk21')
  assert.equal(rows[0].inherited, true)
  assert.equal(rows[0].projectValue, '')
  assert.equal(rows[0].canSetGlobal, false, '项目没值就没什么可写成全局')

  assert.equal(rows[2].globalValue, undefined, 'catalog 里空串 = 未设置')
  assert.equal(rows[2].inherited, false)
})

test('★ 全局行：项目有值 → 不继承；与全局不同才可设为全局；与全局相同不可设', () => {
  const rows = modelModule.projectConfigGlobalRowsOf(GLOBAL_CATALOG, ['jdk', 'maven', 'gradle'], {
    jdk: '/jdks/21',
    maven: '/global/mvn',
    gradle: '/opt/gradle',
  })
  assert.equal(rows[0].inherited, false)
  assert.equal(rows[0].canSetGlobal, true, '项目值覆盖了全局值，可再写回全局')
  assert.equal(rows[1].canSetGlobal, false, '和全局值相同 = 已同步，不重复写')
  assert.equal(rows[2].globalValue, undefined)
  assert.equal(rows[2].canSetGlobal, true, '全局还没有值时，项目值可以一键设为全局')
})

test('★ 全局行：catalog 没有这个 kind → globalValue 缺失、globalKey 用固定映射', () => {
  const rows = modelModule.projectConfigGlobalRowsOf(GLOBAL_CATALOG, ['node', 'ruby'], { node: '/usr/bin/node' })
  assert.equal(rows[0].globalKey, 'node.path')
  assert.equal(rows[0].globalValue, undefined)
  assert.equal(rows[0].canSetGlobal, true)
  assert.equal(rows[1].globalKey, 'ruby.path')
  assert.equal(rows[1].canSetGlobal, false)
})

// ───────────────────────── 关窗意图（票 07 脏检查） ─────────────────────────

test('★ closeDecision：干净 → 关；有改动 → 确认；保存中 → 阻塞（不丢改动）', () => {
  assert.equal(modelModule.closeDecision({ dirty: false, busy: false }), 'close')
  assert.equal(modelModule.closeDecision({ dirty: true, busy: false }), 'confirm')
  assert.equal(modelModule.closeDecision({ dirty: true, busy: true }), 'blocked')
  assert.equal(modelModule.closeDecision({ dirty: false, busy: true }), 'blocked')
})

// ───────────────────────── workspace → session（D-B3-5） ─────────────────────────

test('★ resolveSessionForWorkspace：精确匹配优先，其次最长前缀，找不到 undefined', () => {
  const entries = [
    { sessionId: 's-sub-deep', cwd: '/work/shop/sub/deep' },
    { sessionId: 's-sub', cwd: '/work/shop/sub' },
    { sessionId: 's-root', cwd: '/work/shop' },
    { sessionId: 's-sibling', cwd: '/work/shop2' },
    { sessionId: 's-nocwd' },
  ]
  assert.equal(exports_.resolveSessionForWorkspace('/work/shop', entries), 's-root')
  const subOnly = entries.filter((entry) => entry.sessionId !== 's-root')
  assert.equal(exports_.resolveSessionForWorkspace('/work/shop', subOnly), 's-sub-deep')
  assert.equal(exports_.resolveSessionForWorkspace('/work/shop2', entries), 's-sibling')
  assert.equal(exports_.resolveSessionForWorkspace('/elsewhere', entries), undefined)
  assert.equal(exports_.resolveSessionForWorkspace('', entries), undefined)
})

// ───────────────────────── 焦点陷阱 / 分组键盘 ─────────────────────────

test('★ trapTabIndex：Tab 循环、Shift+Tab 反向、没有可聚焦元素时 undefined', () => {
  assert.equal(exports_.trapTabIndex(0, 3, false), 1)
  assert.equal(exports_.trapTabIndex(2, 3, false), 0, 'Tab 到最后一个要回到第一个（焦点不出弹窗）')
  assert.equal(exports_.trapTabIndex(0, 3, true), 2, 'Shift+Tab 从第一个回最后一个')
  assert.equal(exports_.trapTabIndex(-1, 3, false), 1, '当前焦点不在环里时按 0 处理')
  assert.equal(exports_.trapTabIndex(0, 0, false), undefined)
})

test('nextGroupIndex：↑/↓ 循环、Home/End 跳首尾', () => {
  assert.equal(exports_.nextGroupIndex('ArrowDown', 0, 4), 1)
  assert.equal(exports_.nextGroupIndex('ArrowUp', 0, 4), 3)
  assert.equal(exports_.nextGroupIndex('Home', 2, 4), 0)
  assert.equal(exports_.nextGroupIndex('End', 1, 4), 3)
  assert.equal(exports_.nextGroupIndex('Enter', 1, 4), undefined)
})

// ───────────────────────── 平台 Modal 契约（票 07 第 1 条） ─────────────────────────

test('★ 弹窗经过平台 Modal 契约：open / title / closeLabel / className / children；不再自带遮罩', () => {
  const html = view()
  assert.ok(lastModalProps, '视图必须通过 Modal（平台 primitive）渲染，而不是自己画遮罩')
  assert.equal(lastModalProps.open, true)
  assert.equal(lastModalProps.title, '项目配置')
  assert.equal(lastModalProps.closeLabel, '关闭')
  assert.equal(lastModalProps.className, 'dsh-project-config-modal')
  assert.equal(typeof lastModalProps.onClose, 'function', 'Esc / 遮罩关闭必须走 Modal 的 onClose')
  assert.match(html, /data-modal-stub/)
  assert.match(html, /aria-modal="true"/)
  // 旧的手写遮罩 / 手写 dialog 语义已删除（层级交给平台 portal）。
  assert.doesNotMatch(html, /dsh-project-config-mask/)
  assert.doesNotMatch(html, /<div class="dsh-project-config"[^>]*role="dialog"/)
})

test('★ 头部：标题 + 完整工作区路径；底栏图标数据钩子齐全', () => {
  const html = view()
  assert.match(html, /<h2[^>]*>项目配置<\/h2>/)
  assert.match(html, /\/work\/shop/, '头部要显示工作区路径（不只是 basename）')
  assert.match(html, /data-project-config-close/)
  for (const marker of ['data-project-config-cancel', 'data-project-config-apply', 'data-project-config-ok']) {
    assert.match(html, new RegExp(marker), `底栏缺 ${marker}`)
  }
})

// ───────────────────────── 脏检查 / 取消确认（票 07 第 2 条） ─────────────────────────

test('★ dirty：状态行提示未保存；「应用」可用、「确定」仍可用；不 dirty 时「应用」禁用', () => {
  const dirty = view({ dirty: true })
  assert.match(dirty, /data-project-config-status="info"/)
  assert.match(dirty, /有未保存的改动/)
  assert.doesNotMatch(dirty, /data-project-config-apply=""[^>]*disabled/, '有改动时「应用」应可用')

  const clean = view({ dirty: false })
  assert.match(clean, /data-project-config-apply=""[^>]*disabled/, '没有改动时「应用」应禁用')
  assert.match(clean, /data-project-config-ok=""/, '「确定」永远可点（干净时直接关）')
})

test('★ 未保存改动关窗：先显示「放弃改动？」确认，两个可读动作', () => {
  const html = view({ dirty: true, confirmingDiscard: true })
  assert.match(html, /data-project-config-confirm/)
  assert.match(html, /有未保存的改动/)
  assert.match(html, /data-project-config-keep/)
  assert.match(html, /继续编辑/)
  assert.match(html, /data-project-config-discard/)
  assert.match(html, /放弃改动/)
})

test('★ busy：保存中三个动作都禁用（不许在保存中途关窗丢掉结果）', () => {
  const html = view({ busy: true, dirty: true })
  assert.match(html, /data-project-config-cancel=""[^>]*disabled/)
  assert.match(html, /data-project-config-apply=""[^>]*disabled/)
  assert.match(html, /data-project-config-ok=""[^>]*disabled/)
})

test('★ 有错误时状态行是 error（可读），错误文案原样显示', () => {
  const html = view({ error: 'environment variable name "" is not valid', dirty: true })
  assert.match(html, /data-project-config-status="error"/)
  assert.match(html, /environment variable name/)
})

// ───────────────────────── 分组切换（票 07 第 2/5 条） ─────────────────────────

test('★ 左分组 tablist：只有「运行环境 / 环境变量」，aria-selected 与右侧 panel 跟随', () => {
  const toolchain = view({ activeGroup: 'toolchain' })
  assert.match(toolchain, /role="tablist"/)
  assert.match(toolchain, /aria-orientation="vertical"/)
  const groups = [...toolchain.matchAll(/data-group="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(groups, ['toolchain', 'env'])
  assert.match(toolchain, />运行环境<\/button>/)
  assert.doesNotMatch(toolchain, /工具链<\/button>|运行默认|语言服务|\/>语言<\/button>/)
  assert.match(toolchain, /data-project-config-panel="toolchain"/)
  assert.match(toolchain, /data-toolchain-field="jdk"/)

  const env = view({ activeGroup: 'env' })
  assert.match(env, /data-project-config-panel="env"/)
  assert.match(env, /data-env-table/)
  assert.doesNotMatch(env, /data-toolchain-field="jdk"/)
})

test('★ 右侧页头参照 IDE 配置：领域大标题 + 说明；运行环境按域分节并各用一张分组卡片', () => {
  const fields = ['jdk', 'maven', 'gradle', 'node', 'python']
  const html = view({ toolchainFields: fields, toolchainRows: rowsOf(fields, {}) })
  assert.match(html, /class="dsh-project-config-pane-title">运行环境<\/h3>/)
  assert.match(html, /class="dsh-project-config-pane-desc">为当前项目选择 JDK、构建工具和运行时/)
  const titles = [...html.matchAll(/class="dsh-project-config-section-title">([^<]+)</g)].map((match) => match[1])
  assert.deepEqual(titles, ['Java', 'TypeScript / JavaScript', 'Python'])
  assert.match(html, /编译、构建和运行 Java 项目/)
  assert.match(html, /并为项目选择 Node\.js 运行时/)
  const cards = html.match(/class="dsh-project-config-tool-list"/g) ?? []
  assert.equal(cards.length, 3, '每个 IDE 域一张细边分组卡片，不是每个工具一张重卡片')

  const env = view({ activeGroup: 'env' })
  assert.match(env, /class="dsh-project-config-pane-title">环境变量<\/h3>/)
  assert.match(env, /只作用于当前项目的 KEY=value 变量/)
})

// ───────────────────────── 工具链分组（票 07 第 3 条） ─────────────────────────

/** 项目页的真实来源测试夹具：目录带 IDE 域，解析视图分别给出项目/全局/wrapper。 */
const DOMAIN_CATALOG = {
  kinds: [
    { kind: 'jdk', domain: { id: 'java' }, fields: [{ key: 'path', value: '/global/jdk21' }] },
    { kind: 'maven', domain: { id: 'java' }, fields: [{ key: 'command', value: '/global/mvn' }] },
    { kind: 'gradle', domain: { id: 'java' }, fields: [{ key: 'command', value: '' }] },
    { kind: 'node', domain: { id: 'typescript' }, fields: [{ key: 'path', value: '/runtime/node' }] },
    { kind: 'python', domain: { id: 'python' }, fields: [{ key: 'path', value: '/usr/bin/python3' }] },
  ],
}
const EFFECTIVE = {
  resolved: { jdk: 'jdk_project17', maven: 'maven_global', node: 'node_runtime' },
  entries: [
    { id: 'jdk_project17', kind: 'jdk', path: '/jdks/17', source: 'manual', label: 'project config', version: '17.0.12' },
    { id: 'maven_global', kind: 'maven', path: '/global/mvn', source: 'manual', label: 'toolchain spec' },
    { id: 'gradle_wrapper', kind: 'gradle', path: '/work/shop/gradlew', source: 'detected', label: 'project wrapper', wrapper: true },
    { id: 'node_runtime', kind: 'node', path: '/Users/zhian/.dsh/runtime/node', source: 'manual', label: 'toolchain spec', version: '24.22.0' },
    { id: 'python_runtime', kind: 'python', path: '/usr/bin/python3', source: 'detected', label: 'toolchain spec', version: '3.12.4' },
  ],
  line: '',
  diagnostics: [],
}
function rowsOf(fields, draftToolchain, savedToolchain = draftToolchain, options = {}) {
  return modelModule.projectToolchainRowsOf(
    fields,
    draftToolchain,
    savedToolchain,
    options.catalog ?? DOMAIN_CATALOG,
    options.effective === undefined ? (options.oldHost === true ? undefined : EFFECTIVE) : options.effective,
    options.invalid ?? [],
  )
}

test('★ 工具链来源：项目覆盖 / 继承全局 / 项目 wrapper / 缺失，全由真实解析得出', () => {
  const rows = rowsOf(['jdk', 'maven', 'gradle', 'node', 'python'], {
    jdk: '/jdks/17',
    maven: '',
    gradle: '',
    node: '',
    python: '',
  })
  assert.deepEqual(rows.map((row) => row.origin), ['project', 'inherited', 'workspace', 'inherited', 'inherited'])
  assert.equal(rows[0].version, '17.0.12', '已保存的项目覆盖可使用解析出的版本')
  assert.equal(rows[0].dirty, false)
  assert.equal(rows[0].domainId, 'java')
  assert.equal(rows[1].effectivePath, '/global/mvn')
  assert.equal(rows[2].effectivePath, '/work/shop/gradlew', 'wrapper 是项目事实，不能写成继承全局')
  assert.equal(rows[3].version, '24.22.0')
  assert.equal(rows[4].version, '3.12.4', 'python 不在 resolved 传统字段里时按 kind 命中唯一条目')
  assert.equal(rows[4].domainId, 'python')
})

test('★ 状态边界：草稿未保存不算生效版本；坏覆盖标记 invalid；全局未设置不伪装继承', () => {
  const dirty = rowsOf(['jdk'], { jdk: '/jdks/17' }, { jdk: '/jdks/21' })
  assert.equal(dirty[0].origin, 'project')
  assert.equal(dirty[0].dirty, true)
  assert.equal(dirty[0].version, undefined, '草稿改了路径但工作区解析还是旧的，不能展示旧版本当新值')
  assert.equal(dirty[0].effectivePath, undefined)

  const invalid = rowsOf(['jdk'], { jdk: '/jdks/gone' }, { jdk: '/jdks/gone' }, { invalid: ['jdk'] })
  assert.equal(invalid[0].origin, 'project', '显式坏覆盖仍是项目覆盖，不回退全局')
  assert.equal(invalid[0].invalid, true)
  assert.equal(invalid[0].version, undefined, '无效覆盖不展示任何版本，避免看起来它还在正常工作')

  const noGradle = { ...EFFECTIVE, entries: EFFECTIVE.entries.filter((entry) => entry.kind !== 'gradle') }
  const missing = rowsOf(['gradle'], { gradle: '' }, { gradle: '' }, { effective: noGradle })
  assert.equal(missing[0].origin, 'missing')
  assert.equal(missing[0].globalValue, undefined)
  const globalBroken = rowsOf(['gradle'], { gradle: '' }, { gradle: '' }, {
    effective: noGradle,
    catalog: { kinds: [{ kind: 'gradle', fields: [{ key: 'command', value: 'gradle' }] }] },
  })
  assert.equal(globalBroken[0].origin, 'missing')
  assert.equal(globalBroken[0].globalValue, 'gradle', '全局有值但解析不出工具 → 仍未配置可用，可给不同提示')

  const oldHost = rowsOf(['maven'], { maven: '' }, { maven: '' }, { oldHost: true })
  assert.equal(oldHost[0].origin, 'inherited', '旧宿主没有解析视图时只能按全局目录作降级展示')
  assert.equal(oldHost[0].effectivePath, '/global/mvn')
})

test('★ 诊断映射：只有保留的项目覆盖 missing-path 标到对应行；被丢弃的坏字段仍走通用问题区', () => {
  assert.deepEqual(modelModule.invalidToolchainFieldsOf([
    { code: 'missing-path', message: '/x: toolchain.jdk path "/gone" does not exist; project override kept' },
    { code: 'missing-path', message: '/x: toolchain.python path "/gone" does not exist; project override kept' },
    { code: 'invalid-field', message: '/x: run.cwd is invalid' },
    { code: 'invalid-field', message: '/x: toolchain.node must be a string; ignoring it.' },
  ]), ['jdk', 'python'])
})

test('★ 运行环境行：所有行静止时都只显示一条摘要；项目覆盖点「更改」才进入编辑', () => {
  const html = view({
    toolchainFields: ['jdk', 'maven', 'gradle', 'node'],
    toolchainRows: rowsOf(['jdk', 'maven', 'gradle', 'node'], { jdk: '/jdks/17', maven: '', gradle: '', node: '' }),
  })
  assert.match(html, /data-toolchain-origin="project"/)
  assert.match(html, /data-toolchain-badge="project"><\/span>|data-toolchain-badge="project">[^<]*项目覆盖/)
  assert.match(html, /17\.0\.12/)
  assert.doesNotMatch(html, /data-toolchain-path="jdk"|data-toolchain-browse="jdk"/, '已保存项目覆盖不再常驻一个被裁切的重复输入框')
  assert.match(html, /data-toolchain-edit="jdk"/)
  assert.match(html, /data-toolchain-clear="jdk"/)
  assert.match(html, />更改</)
  assert.match(html, /清除覆盖/)
  assert.equal((html.match(/>\/jdks\/17</g) ?? []).length, 1, '项目覆盖的路径摘要只出现一次（title 属性不算可见文本）')

  assert.match(html, /data-toolchain-origin="inherited"/)
  assert.match(html, /data-project-config-inherit="maven"/)
  assert.match(html, /24\.22\.0/, '继承行显示真实版本，不只写一个 gradle 命令名')
  assert.equal((html.match(/>\/global\/mvn</g) ?? []).length, 1, '没有版本的继承工具只显示一次路径，不在下面重复同一串')
  assert.match(html, /data-toolchain-override="maven"/)
  assert.doesNotMatch(html, /data-toolchain-path="maven"/, '未覆盖不先铺一个让人误以为没配置的空输入框')
  assert.doesNotMatch(html, /data-toolchain-path="node"/)

  assert.match(html, /data-toolchain-origin="workspace"/)
  assert.match(html, /data-toolchain-badge="workspace"[^>]*>项目自带/)
  assert.match(html, /gradlew/)
  assert.doesNotMatch(html, /data-project-config-inherit="gradle"/, 'wrapper 不能被说成继承全局')
})

test('★ 缺失与无效：摘要行内给原因和修复入口；点编辑才展开输入，不再出现自动探测或项目页下载', () => {
  const noGradle = { ...EFFECTIVE, entries: EFFECTIVE.entries.filter((entry) => entry.kind !== 'gradle') }
  const missing = view({
    toolchainFields: ['jdk', 'gradle'],
    onOpenEnvironmentSettings: () => undefined,
    toolchainRows: rowsOf(['jdk', 'gradle'], { jdk: '', gradle: '' }, { jdk: '', gradle: '' }, { effective: noGradle }),
  })
  assert.match(missing, /data-toolchain-origin="missing"/)
  assert.match(missing, /data-toolchain-missing="gradle"/)
  assert.match(missing, /运行需要 Gradle 的任务前，请先完成配置/)
  assert.match(missing, /data-toolchain-override="gradle"/)
  assert.match(missing, /data-toolchain-organize-global="gradle"/)
  assert.match(missing, /去全局配置/)
  assert.doesNotMatch(missing, /自动探测|当前解析|下载 Maven|下载 Gradle|data-toolchain-download=|data-project-config-set-global=/)

  const globalBroken = view({
    toolchainFields: ['gradle'],
    toolchainRows: rowsOf(['gradle'], { gradle: '' }, { gradle: '' }, {
      effective: noGradle,
      catalog: { kinds: [{ kind: 'gradle', fields: [{ key: 'command', value: 'gradle' }] }] },
    }),
  })
  assert.match(globalBroken, /全局默认也无法解析为可用工具/, '全局有值但当前解析不出，和两边都未设置给不同提示')

  const invalid = view({
    toolchainFields: ['jdk'],
    toolchainRows: rowsOf(['jdk'], { jdk: '/jdks/gone' }, { jdk: '/jdks/gone' }, { invalid: ['jdk'] }),
  })
  assert.match(invalid, /data-toolchain-origin="invalid"/)
  assert.match(invalid, /data-toolchain-badge="invalid"/)
  assert.match(invalid, /data-toolchain-error="jdk"/)
  assert.match(invalid, /项目配置无效/)
  assert.match(invalid, /data-toolchain-edit="jdk"/)
  assert.match(invalid, /data-toolchain-clear="jdk"/)
  assert.doesNotMatch(invalid, /data-toolchain-badge="inherited"|data-project-config-inherit="jdk"/, '坏覆盖不降级成继承全局')
  assert.doesNotMatch(invalid, /data-toolchain-path="jdk"/, '静止摘要态不展开会溢出的输入框')

  const editing = view({
    toolchainFields: ['jdk'],
    toolchainRows: rowsOf(['jdk'], { jdk: '/jdks/gone' }, { jdk: '/jdks/gone' }, { invalid: ['jdk'] }),
    initialEditingFields: ['jdk'],
  })
  assert.match(editing, /data-toolchain-editing="true"/)
  assert.match(editing, /data-toolchain-path="jdk"/)
  assert.match(editing, /aria-invalid="true"/)
  assert.match(editing, /data-toolchain-browse="jdk"/)
  assert.match(editing, /data-toolchain-cancel-edit="jdk"/)
  assert.match(editing, /data-toolchain-edit-done="jdk"/)
  assert.match(editing, />取消编辑</)
  assert.match(editing, />完成</)
  assert.match(editing, /data-toolchain-error="jdk"/)
  assert.doesNotMatch(editing, /data-toolchain-effective="jdk"/, '编辑态不再同时渲染静态摘要，避免同一路径出现两遍')
})

test('★ 编辑态独占整行：摘要先隐藏，输入 + 浏览 + 完成/取消同属一个编辑器', () => {
  const fields = ['jdk', 'maven']
  const html = view({
    toolchainFields: fields,
    draft: exports_.draftOf({ toolchain: { jdk: '/jdks/17' } }),
    toolchainRows: rowsOf(fields, { jdk: '/jdks/17' }),
    initialEditingFields: ['jdk'],
  })
  assert.match(html, /class="[^"]*is-editing[^"]*"[^>]*data-toolchain-field="jdk"/)
  assert.match(html, /data-toolchain-path="jdk"/)
  assert.match(html, /value="\/jdks\/17"/)
  assert.match(html, /data-toolchain-edit-done="jdk"/)
  assert.doesNotMatch(html, /data-toolchain-field="jdk"[\s\S]*?data-toolchain-effective="jdk"/)
  assert.match(html, /data-toolchain-field="maven"[\s\S]*?data-toolchain-override="maven"/, '其它行仍是静止摘要态')
})

test('★ 待保存的项目覆盖：有明确标记，不冒充已生效', () => {
  const html = view({
    toolchainFields: ['jdk'],
    dirty: true,
    toolchainRows: rowsOf(['jdk'], { jdk: '/jdks/17' }, { jdk: '/jdks/21' }),
  })
  assert.match(html, /data-toolchain-dirty="true"/)
  assert.match(html, /data-toolchain-pending="jdk"/)
  assert.match(html, /待保存/)
})

test('★ 清除覆盖未保存：仍显示磁盘上在用的项目版本，只给「撤销清除」，不提前冒充继承', () => {
  const rows = rowsOf(['jdk'], { jdk: '' }, { jdk: '/jdks/17' })
  assert.equal(rows[0].origin, 'project')
  assert.equal(rows[0].dirty, true)
  assert.equal(rows[0].pendingRemoval, true)
  assert.equal(rows[0].savedProjectValue, '/jdks/17')
  assert.equal(rows[0].version, '17.0.12')
  const html = view({ toolchainFields: ['jdk'], dirty: true, toolchainRows: rows })
  assert.match(html, /data-toolchain-origin="project"/)
  assert.match(html, /data-toolchain-pending="jdk"/)
  assert.match(html, /待清除覆盖/)
  assert.match(html, /17\.0\.12/, '清除未保存时仍显示磁盘在用的版本')
  assert.match(html, /data-toolchain-undo-clear="jdk"/)
  assert.match(html, />撤销清除</, '清除尚未保存时可恢复原项目值')
  assert.doesNotMatch(html, /data-toolchain-clear="jdk"|data-toolchain-edit="jdk"|data-toolchain-path="jdk"/)
  assert.doesNotMatch(html, /data-toolchain-badge="inherited"/)
})

test('★ 客户端不再内置 Gradle 版本：请求不带版本、文案只写 Gradle；自动填目录只给 Gradle', () => {
  const gradle = downloadModule.toolchainDownloadTargetOf('gradle')
  assert.equal(gradle.version, undefined, 'Gradle 安装请求不带版本 —— 默认版本由宿主规格决定')
  assert.equal(gradle.displayVersion, undefined, '下载中文案不再展示客户端版本')
  assert.equal(gradle.autoFill, true, 'Gradle 下载成功后自动把安装目录填进字段')
  const maven = downloadModule.toolchainDownloadTargetOf('maven')
  assert.equal(maven.autoFill, false, 'Maven 保持票 06 前的行为：只显示结果行，路径用户自己填')
  assert.equal(maven.version, undefined, 'Maven 的版本原本就由宿主默认')
  for (const key of ['gradleDownload', 'gradleDownloading']) {
    assert.doesNotMatch(String(exports_.__zhForTests[`projectConfig.toolchain.${key}`]), /8\.9/)
  }
})

test('★ 下载成功 → 安装目录自动填进对应工具链字段（Maven / Gradle 同一纯函数）', () => {
  const base = exports_.emptyDraft()
  const gradle = modelModule.withToolchainPath(base, 'gradle', '/h/gradle/8.9')
  assert.equal(gradle.toolchain.gradle, '/h/gradle/8.9')
  const maven = modelModule.withToolchainPath(gradle, 'maven', ' /h/maven/3.9.9 ')
  assert.equal(maven.toolchain.maven, '/h/maven/3.9.9', 'root 去首尾空白后写入')
  assert.equal(modelModule.withToolchainPath(maven, 'gradle', '   '), maven, '空 root 不覆盖用户已有路径')
})

// ───────────────────── 作用域：项目页只写项目，不安装、不改全局 ─────────────────────

test('★ 项目页没有下载与「设为全局默认」：机器级动作只在全局 IDE 配置办理', () => {
  const html = view({
    toolchainFields: ['jdk', 'maven', 'gradle'],
    onOpenEnvironmentSettings: () => undefined,
    toolchainRows: rowsOf(['jdk', 'maven', 'gradle'], { jdk: '/jdks/17' }),
  })
  assert.match(html, /清除覆盖/)
  assert.doesNotMatch(html, /下载 Maven|下载 Gradle|正在下载|设为全局默认|正在写入全局设置/)
  assert.doesNotMatch(html, /data-toolchain-download=|data-project-config-set-global=|data-project-config-global=/)
  assert.doesNotMatch(html, /需要一个会话/, '缺工具时给去全局配置的入口，不再展示无会话的灰下载按钮')
  assert.match(html, /data-project-config-open-environment-settings/)
})

test('★ 非工具链诊断仍进入通用问题区，工具链路径问题留在对应行', () => {
  const generic = view({ diagnostics: ['{oops: project.json is not valid JSON'] })
  assert.match(generic, /data-project-config-diagnostics/)
  assert.match(generic, /还需要处理这些问题/)
  assert.match(generic, /not valid JSON/)

  const row = view({
    toolchainFields: ['jdk'],
    toolchainRows: rowsOf(['jdk'], { jdk: '/jdks/gone' }, { jdk: '/jdks/gone' }, { invalid: ['jdk'] }),
  })
  assert.match(row, /data-toolchain-error="jdk"/)
  assert.doesNotMatch(row, /data-project-config-diagnostics/)
})

// ───────────────────────── 环境变量分组（票 07 第 4 条） ─────────────────────────

test('★ 环境变量表格：键值输入 + 删除 + 新增；空表给可读空态', () => {
  const html = view({ activeGroup: 'env', draft: { ...exports_.draftOf(SAVED) } })
  assert.match(html, /data-env-row="0"/)
  assert.match(html, /data-env-key="0"/)
  assert.match(html, /data-env-value="0"/)
  assert.match(html, /value="SPRING_PROFILES_ACTIVE"/)
  assert.match(html, /value="dev"/)
  assert.match(html, /data-env-remove="0"/)
  assert.match(html, /data-env-add/)
  assert.match(html, /新增变量/)

  const empty = view({ activeGroup: 'env', draft: { ...exports_.emptyDraft() } })
  assert.match(empty, /还没有项目级环境变量/)
})

test('★ 环境变量行内校验：空 key / 非法名 / 重复 key 都在行下就地报错', () => {
  const html = view({ activeGroup: 'env', draft: { ...exports_.emptyDraft(), env: '=1\nBAD NAME=2\nA=3\nA=4' } })
  assert.match(html, /data-env-row-error="0"/)
  assert.match(html, /environment variable name must not be empty/)
  assert.match(html, /data-env-row-error="1"/)
  assert.match(html, /not a valid environment variable name/)
  assert.match(html, /data-env-row-error="3"/)
  assert.match(html, /duplicate environment variable &quot;A&quot;/)
  assert.match(html, /data-env-error/, '表下方也给一条汇总错误')
})

// ───────────────────────── 加载态 / 无 provider 降级 ─────────────────────────

test('★ 加载中：显示 loading，表单不渲染', () => {
  const html = view({ loading: true })
  assert.match(html, /data-project-config-loading/)
  assert.match(html, /正在读取项目配置/)
  assert.match(html, /data-project-config-apply=""[^>]*disabled/)
  assert.match(html, /data-project-config-ok=""[^>]*disabled/)
})

test('★ 没有 provider 时「运行环境」给可读降级（不是空表单）', () => {
  const toolchain = view({ activeGroup: 'toolchain', groups: [], toolchainFields: [] })
  assert.match(toolchain, /没有语言插件声明工具链字段/)
  assert.match(toolchain, /运行环境/)
})

// ───────────────────────── B7-04：workspace 模式（无会话） ─────────────────────────

/** 一份远端返回的项目配置视图。 */
function remoteView(path = '/work/shop/.dshremote/project.json') {
  return { path, exists: false, config: {}, diagnostics: [] }
}

/** 一个假的 runs 调用面（记录走了哪些端点）。 */
function fakeFace(overrides = {}) {
  const calls = []
  const face = {
    calls,
    projectConfig: async (sessionId) => {
      calls.push(`projectConfig:${sessionId}`)
      return { ok: true, value: remoteView() }
    },
    projectConfigSave: async (sessionId) => {
      calls.push(`projectConfigSave:${sessionId}`)
      return { ok: true, value: remoteView() }
    },
    launchToolchains: async (sessionId) => {
      calls.push(`launchToolchains:${sessionId}`)
      return { ok: false, error: { message: 'session endpoint must not be used' } }
    },
    projectConfigAt: async (root) => {
      calls.push(`projectConfigAt:${root}`)
      return { ok: true, value: remoteView(`${root}/.dshremote/project.json`) }
    },
    projectConfigSaveAt: async (root) => {
      calls.push(`projectConfigSaveAt:${root}`)
      return { ok: true, value: remoteView(`${root}/.dshremote/project.json`) }
    },
    launchToolchainsAt: async (root) => {
      calls.push(`launchToolchainsAt:${root}`)
      return { ok: true, value: { resolved: {}, entries: [], line: '', diagnostics: [] } }
    },
    ...overrides,
  }
  return face
}

test('★ workspace 模式：读走 projectConfigAt/launchToolchainsAt，不碰 session 端点', async () => {
  const face = fakeFace()
  exports_.installProjectConfigRemote(face)
  try {
    const result = await exports_.loadProjectConfig({ workspacePath: '/work/shop' })
    assert.equal(result.ok, true)
    assert.deepEqual(face.calls, ['projectConfigAt:/work/shop', 'launchToolchainsAt:/work/shop'])
    assert.equal(result.value.view.path, '/work/shop/.dshremote/project.json')
  } finally {
    exports_.installProjectConfigRemote(undefined)
  }
})

test('★ workspace 模式：保存走 projectConfigSaveAt（root 由宿主校验）', async () => {
  const face = fakeFace()
  exports_.installProjectConfigRemote(face)
  try {
    const result = await exports_.saveProjectConfig({ workspacePath: '/work/shop' }, { toolchain: { jdk: '/jdks/21' } })
    assert.equal(result.ok, true)
    assert.deepEqual(face.calls, ['projectConfigSaveAt:/work/shop'])
  } finally {
    exports_.installProjectConfigRemote(undefined)
  }
})

test('★ session 模式不变：有 sessionId 仍走 projectConfig/projectConfigSave（08 去配置）', async () => {
  const face = fakeFace({
    launchToolchains: async (sessionId) => {
      face.calls.push(`launchToolchains:${sessionId}`)
      return { ok: true, value: { resolved: {}, entries: [], line: 'JDK 21', diagnostics: [] } }
    },
  })
  exports_.installProjectConfigRemote(face)
  try {
    const loaded = await exports_.loadProjectConfig({ sessionId: 's-1', workspacePath: '/work/shop' })
    assert.equal(loaded.ok, true)
    assert.deepEqual(face.calls, ['projectConfig:s-1', 'launchToolchains:s-1'])
    const saved = await exports_.saveProjectConfig({ sessionId: 's-1', workspacePath: '/work/shop' }, {})
    assert.equal(saved.ok, true)
    assert.deepEqual(face.calls, ['projectConfig:s-1', 'launchToolchains:s-1', 'projectConfigSave:s-1'])
  } finally {
    exports_.installProjectConfigRemote(undefined)
  }
})

test('旧版 runs 客户端没有 workspace 端点 → 可读错误（不静默）', async () => {
  const face = fakeFace({
    projectConfigAt: undefined,
    projectConfigSaveAt: undefined,
    launchToolchainsAt: undefined,
  })
  exports_.installProjectConfigRemote(face)
  try {
    const loaded = await exports_.loadProjectConfig({ workspacePath: '/work/shop' })
    assert.equal(loaded.ok, false)
    assert.match(loaded.error, /workspace-scoped/u)
    const saved = await exports_.saveProjectConfig({ workspacePath: '/work/shop' }, {})
    assert.equal(saved.ok, false)
    assert.match(saved.error, /workspace-scoped/u)
  } finally {
    exports_.installProjectConfigRemote(undefined)
  }
})

// ───────────────────── 票 05：全局设置远端面（读目录 / 设为全局默认） ─────────────────────

test('★ 全局目录：端点缺失 / 调用失败 / 抛错 → 静默 undefined（继承提示不显示、不抛）', async () => {
  remoteModule.installProjectConfigRemote(undefined)
  assert.equal(await remoteModule.loadProjectConfigGlobals(), undefined)

  remoteModule.installProjectConfigRemote(fakeFace({ globalSettingsCatalog: async () => ({ ok: true, value: GLOBAL_CATALOG }) }))
  try {
    const catalog = await remoteModule.loadProjectConfigGlobals()
    assert.equal(catalog?.kinds.length, 4)
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }

  remoteModule.installProjectConfigRemote(
    fakeFace({ globalSettingsCatalog: async () => ({ ok: false, error: { message: 'rpc down' } }) }),
  )
  try {
    assert.equal(await remoteModule.loadProjectConfigGlobals(), undefined)
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }

  remoteModule.installProjectConfigRemote(
    fakeFace({
      globalSettingsCatalog: async () => {
        throw new Error('boom')
      },
    }),
  )
  try {
    assert.equal(await remoteModule.loadProjectConfigGlobals(), undefined)
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }
})

test('★ 设为全局默认：按理传的全局键写 patch（值去空白）；失败可读、不抛', async () => {
  const calls = []
  remoteModule.installProjectConfigRemote(
    fakeFace({
      globalSettingsApply: async (patch) => {
        calls.push(patch)
        return { ok: true, value: {} }
      },
    }),
  )
  try {
    assert.deepEqual(await remoteModule.saveGlobalToolchainDefault('jdk.path', '/jdks/21'), { ok: true })
    assert.deepEqual(await remoteModule.saveGlobalToolchainDefault('maven.command', ' /opt/maven '), { ok: true })
    assert.deepEqual(await remoteModule.saveGlobalToolchainDefault('gradle.command', '/opt/gradle/bin/gradle'), { ok: true })
    assert.deepEqual(await remoteModule.saveGlobalToolchainDefault('node.path', '/usr/bin/node'), { ok: true })
    assert.deepEqual(await remoteModule.saveGlobalToolchainDefault('python.path', '/usr/bin/python3'), { ok: true })
    assert.deepEqual(calls, [
      { set: { 'jdk.path': '/jdks/21' } },
      { set: { 'maven.command': '/opt/maven' } },
      { set: { 'gradle.command': '/opt/gradle/bin/gradle' } },
      { set: { 'node.path': '/usr/bin/node' } },
      { set: { 'python.path': '/usr/bin/python3' } },
    ])
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }

  remoteModule.installProjectConfigRemote(
    fakeFace({ globalSettingsApply: async () => ({ ok: false, error: { message: 'permission denied' } }) }),
  )
  try {
    assert.deepEqual(await remoteModule.saveGlobalToolchainDefault('jdk', '/jdks/21'), {
      ok: false,
      error: 'permission denied',
    })
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }

  const throwing = fakeFace()
  throwing.globalSettingsApply = async () => {
    throw new Error('disk full')
  }
  remoteModule.installProjectConfigRemote(throwing)
  try {
    assert.deepEqual(await remoteModule.saveGlobalToolchainDefault('jdk', '/jdks/21'), { ok: false, error: 'disk full' })
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }
})

test('★ 设为全局默认：旧宿主没有端点 / 空值 → 可读失败，不发请求', async () => {
  const calls = []
  remoteModule.installProjectConfigRemote(
    fakeFace({
      globalSettingsApply: async (patch) => {
        calls.push(patch)
        return { ok: true, value: {} }
      },
    }),
  )
  try {
    assert.equal((await remoteModule.saveGlobalToolchainDefault('jdk', '   ')).ok, false)
    assert.deepEqual(calls, [], '空值不写（不管有没有端点）')
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }

  remoteModule.installProjectConfigRemote(fakeFace())
  try {
    const result = await remoteModule.saveGlobalToolchainDefault('jdk', '/jdks/21')
    assert.equal(result.ok, false)
    assert.match(result.error, /does not expose global settings/)
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }
})

// ───────────────────────── 票 06：通用工具链下载 install 面 ─────────────────────────

test('★ 工具链 installer 面：session 模式 + 新端点优先（Maven / Gradle 同一路径）', async () => {
  const calls = []
  const face = fakeFace({
    toolchainInstall: async (sessionId, kind, options) => {
      calls.push({ sessionId, kind, options })
      return { ok: true, value: { ok: true, value: `/h/${kind}/1.0`, version: '1.0' } }
    },
    mavenInstall: async () => ({ ok: true, value: { ok: true, plan: 'download', version: '3.9.9', root: '/legacy/maven' } }),
  })
  remoteModule.installProjectConfigRemote(face)
  try {
    assert.equal(remoteModule.toolchainInstaller({ workspacePath: '/work/shop' }, 'maven'), undefined, 'workspace 模式没有 session，不提供 installer')
    const gradle = remoteModule.toolchainInstaller({ sessionId: 's-1', workspacePath: '/work/shop' }, 'gradle', { version: '8.9' })
    assert.equal(typeof gradle, 'function')
    const installed = await gradle(new AbortController().signal)
    assert.equal(installed.ok, true)
    assert.equal(installed.value.root, '/h/gradle/1.0', '新端点的 value 就是安装目录')
    assert.equal(installed.value.version, '1.0')
    assert.deepEqual(calls[0], { sessionId: 's-1', kind: 'gradle', options: { version: '8.9' } }, '版本选项传给宿主')

    const maven = remoteModule.toolchainInstaller({ sessionId: 's-1', workspacePath: '/work/shop' }, 'maven')
    const viaGeneric = await maven(new AbortController().signal)
    assert.equal(viaGeneric.value.root, '/h/maven/1.0', '有新端点时 Maven 也走通用端点（旧 mavenInstall 只在回退用）')
    assert.deepEqual(calls[1], { sessionId: 's-1', kind: 'maven', options: undefined })
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }
  assert.equal(remoteModule.toolchainInstaller({ sessionId: 's-1', workspacePath: '/work/shop' }, 'maven'), undefined, 'runs 面卸载后也没有 installer')
})

test('★ 旧宿主回退：只有 mavenInstall 时 Maven 仍可下载；Gradle 没有回退 → undefined', async () => {
  const face = fakeFace({
    mavenInstall: async (sessionId, options, signal) => {
      assert.equal(sessionId, 's-1')
      assert.equal(options, undefined)
      assert.equal(signal instanceof AbortSignal, true)
      return { ok: true, value: { ok: true, plan: 'download', version: '3.9.9', root: '/legacy/maven' } }
    },
  })
  remoteModule.installProjectConfigRemote(face)
  try {
    const maven = remoteModule.toolchainInstaller({ sessionId: 's-1', workspacePath: '/work/shop' }, 'maven')
    const result = await maven(new AbortController().signal)
    assert.equal(result.ok, true)
    assert.equal(result.value.root, '/legacy/maven', '旧端点的 root 归一成同一字段')
    assert.equal(remoteModule.toolchainInstaller({ sessionId: 's-1', workspacePath: '/work/shop' }, 'gradle'), undefined, 'Gradle 没有旧端点可回退')
  } finally {
    remoteModule.installProjectConfigRemote(undefined)
  }
})

// ───────────────────────── 票 06：通用下载状态机 ─────────────────────────
//
// 弹窗可能同时展示 Maven 与 Gradle 两行：状态按「作用域 + kind:field」分开，
// 同一份状态机、同一套取消/失败语义。直接 import `.scratch` 的纯模块。

const downloadState = await import('../../.scratch/client/client/project-config/toolchain-download.js')

/** 等一轮微任务（installer 的 then 链）。 */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test('★ 下载状态机：成功写 version/root，并回调 onSuccess（root 用于自动填字段）', async () => {
  downloadState.resetToolchainDownloads()
  const successes = []
  downloadState.startToolchainDownload({
    key: 'session:s-1:maven:maven',
    kind: 'maven',
    version: '3.9.x',
    installer: async () => ({ ok: true, value: { ok: true, version: '3.9.9', root: '/h/mvn/3.9.9' } }),
    onSuccess: (outcome) => {
      successes.push(outcome)
    },
  })
  assert.equal(downloadState.toolchainDownloadSnapshot('session:s-1:maven:maven').phase, 'downloading')
  assert.equal(downloadState.toolchainDownloadSnapshot('session:s-1:maven:maven').version, '3.9.x', '下载中先显示请求版本')
  await settle()
  const snapshot = downloadState.toolchainDownloadSnapshot('session:s-1:maven:maven')
  assert.equal(snapshot.phase, 'done')
  assert.equal(snapshot.version, '3.9.9', '完成态用宿主报告的版本')
  assert.equal(snapshot.root, '/h/mvn/3.9.9')
  assert.deepEqual(successes, [{ version: '3.9.9', root: '/h/mvn/3.9.9' }])
  downloadState.resetToolchainDownloads()
})

test('★ 下载状态机：远端错误 / 宿主报告失败 / 取消 三档都可读（Gradle 用自己的提示）', async () => {
  downloadState.resetToolchainDownloads()
  downloadState.startToolchainDownload({
    key: 'k1',
    kind: 'gradle',
    installer: async () => ({ ok: false, error: { message: 'network unreachable' } }),
  })
  await settle()
  assert.equal(downloadState.toolchainDownloadSnapshot('k1').phase, 'failed')
  assert.match(downloadState.toolchainDownloadSnapshot('k1').reason, /network unreachable/)
  assert.match(downloadState.toolchainDownloadSnapshot('k1').hint, /Gradle/)

  downloadState.startToolchainDownload({
    key: 'k2',
    kind: 'gradle',
    installer: async () => ({ ok: true, value: { ok: false, reason: 'self-check failed', hint: 'pick a JDK 17+' } }),
  })
  await settle()
  assert.equal(downloadState.toolchainDownloadSnapshot('k2').phase, 'failed')
  assert.match(downloadState.toolchainDownloadSnapshot('k2').reason, /self-check failed/)
  assert.equal(downloadState.toolchainDownloadSnapshot('k2').hint, 'pick a JDK 17+', '宿主给了 hint 就用宿主的')

  downloadState.startToolchainDownload({
    key: 'k3',
    kind: 'maven',
    installer: async () => ({ ok: true, value: { ok: false, cancelled: true } }),
  })
  await settle()
  assert.equal(downloadState.toolchainDownloadSnapshot('k3').phase, 'cancelled')
  downloadState.resetToolchainDownloads()
})

test('★ 下载状态机：取消进行中的下载（abort signal 传下去）→ cancelled', async () => {
  downloadState.resetToolchainDownloads()
  let aborted = false
  downloadState.startToolchainDownload({
    key: 'k-cancel',
    kind: 'maven',
    installer: (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      }),
  })
  downloadState.cancelToolchainDownload('k-cancel')
  await settle()
  assert.equal(aborted, true, '取消必须把 abort 传给宿主（宿主要清临时目录）')
  assert.equal(downloadState.toolchainDownloadSnapshot('k-cancel').phase, 'cancelled')
  downloadState.resetToolchainDownloads()
})

test('★ 下载状态机：key = 作用域 + kind:field（Maven / Gradle 互不覆盖）；并发点两次不会起两个下载', async () => {
  downloadState.resetToolchainDownloads()
  assert.equal(
    downloadState.toolchainDownloadKey({ sessionId: 's-1', workspacePath: '/w' }, 'maven', 'maven'),
    'session:s-1:maven:maven',
  )
  assert.equal(
    downloadState.toolchainDownloadKey({ sessionId: 's-1', workspacePath: '/w' }, 'gradle', 'gradle'),
    'session:s-1:gradle:gradle',
  )
  assert.equal(downloadState.toolchainDownloadKey({ workspacePath: '/w' }, 'maven'), 'workspace:/w:maven:maven')
  let started = 0
  const installer = async () => {
    started += 1
    await new Promise((resolve) => setTimeout(resolve, 5))
    return { ok: true, value: { ok: true, version: '1.0' } }
  }
  downloadState.startToolchainDownload({ key: 'k-idem', kind: 'gradle', installer })
  downloadState.startToolchainDownload({ key: 'k-idem', kind: 'gradle', installer })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(started, 1, '下载中点第二次不能并发第二个下载（幂等）')
  downloadState.resetToolchainDownloads()
})

test('★ 下载状态机：旧宿主没有端点 → failToolchainDownload 给可读失败（不永远转圈）', () => {
  downloadState.resetToolchainDownloads()
  downloadState.failToolchainDownload('k-old', { kind: 'gradle', reason: 'This host does not provide toolchainInstall' })
  assert.equal(downloadState.toolchainDownloadSnapshot('k-old').phase, 'failed')
  assert.match(downloadState.toolchainDownloadSnapshot('k-old').reason, /toolchainInstall/)
  downloadState.resetToolchainDownloads()
})

// ───────────────────────── 票 07：遮罩 / 尺寸的静态守卫 ─────────────────────────
//
// 层级问题（弹窗被底部工作台盖住）根因是**自绘 fixed 遮罩**。这条守卫把「改用
// 平台 Modal 的 portal」钉在样式与 bundle 两层上：样式里不许再有 fixed 遮罩，
// bundle 必须真的引用平台 primitives。

test('★ 样式守卫：平台 Modal 承载；920px 项目设置面板 + 高度封顶 + 表单独立滚动', () => {
  const styles = readFileSync(new URL('../../src/client/project-config/styles.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(styles, /dsh-project-config-mask/, '手写遮罩已删除（层级交给平台 Modal）')
  assert.doesNotMatch(styles, /position:\s*fixed/, '弹窗样式里不该再有 fixed 定位（portal 由平台负责）')
  assert.doesNotMatch(styles, /z-index:\s*1000/, 'z-index 不再由本包决定')
  assert.match(styles, /\.dsh-project-config-modal\[role="dialog"\]/)
  assert.match(styles, /width:\s*min\(920px/, '项目作用域的 IDE 配置面板要 920px 宽')
  assert.match(styles, /max-height:\s*100%/, '高度封顶，别顶出视口')
  assert.match(styles, /\.dsh-project-config-form\s*\{[^}]*overflow:\s*auto/s, '右侧表单自己滚')
  assert.match(styles, /\.dsh-project-config-tool-list\s*\{[^}]*border:\s*1px solid[^}]*border-radius:/s, '每个运行领域用一张与 IDE 配置一致的细边分组卡片')
  assert.match(styles, /\.dsh-project-config-tool-row\s*\{[^}]*border-top:/s, '工具行在分组卡片内用细线分隔，不再逐项套重卡片')
  assert.match(styles, /\.dsh-project-config-section-title\s*\{[^}]*font-size:\s*15px/s, '领域标题与 IDE 配置的节标题同级')
  assert.match(styles, /\.dsh-project-config-tool-row\.is-editing\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s, '编辑态独占整行，输入不被名称列挤压')
  assert.match(styles, /\.dsh-project-config-editor-actions\s*\{[^}]*justify-content:\s*flex-end/s, '完成 / 取消在输入下方右对齐')
  assert.match(styles, /@media \(max-width: 960px\)/, '中等宽度改为名称在上、值占整行的紧凑布局')
  assert.match(styles, /@media \(max-width: 680px\)/, '窄窗下导航与工具行要能收纳')
})

test('★ bundle 守卫：客户端 bundle 真的引用平台 primitives（Modal 从平台来）', () => {
  const source = readFileSync(bundlePath, 'utf8')
  assert.match(source, /@deepseek-ai\/dsh-client-ui-primitives/, 'bundle 没引用平台 primitives —— Modal 从哪来？')
  assert.doesNotMatch(source, /dsh-project-config-mask/, 'bundle 里残留手写遮罩')
})

// ───────────────────────── 环境设置入口（票 03 收窄） ─────────────────────────

test('★ 项目配置弹窗有「管理全局 IDE 配置」入口；宿主没有导航服务时不渲染', () => {
  const withEntry = view({ onOpenEnvironmentSettings: () => undefined })
  assert.match(withEntry, /data-project-config-open-environment-settings/)
  assert.match(withEntry, /管理全局 IDE 配置/)
  assert.match(withEntry, /仅此工作区/)
  assert.match(withEntry, /未覆盖项继承全局 IDE 配置/)

  const without = view()
  assert.doesNotMatch(without, /data-project-config-open-environment-settings/, '没有导航服务不制造死按钮')
})

test('★ 全局入口走新的 IDE 配置域导航；旧设置页事件与项目页跨作用域写操作已移除', () => {
  const source = readFileSync(new URL('../../src/client/project-config/ProjectConfigDialog.tsx', import.meta.url), 'utf8')
  assert.match(source, /ideConfigNavOf/)
  assert.match(source, /openDomain\(destination\)/, '跳到新 IDE 配置的对应域')
  assert.match(source, /pendingGlobalDomain/, '有未保存草稿时先确认再离开')
  assert.doesNotMatch(source, /OPEN_DEVTOOLS_SETTINGS_TAB_EVENT|devtools\.environment/, '旧设置页事件已无活跃监听方')
  assert.doesNotMatch(source, /saveGlobalToolchainDefault|startToolchainDownload|toolchainInstaller/, '项目页不再直接写全局或下载工具链')
})

// ───────────────── W7：语言服务项目字段与 v1 页签已删除 ─────────────────

test('★ W7：语言服务项目字段模型已删除；旧 base 里的 languageServices 不再被写回', () => {
  for (const name of [
    'languageServiceDeclarationsOf',
    'languageServiceGroupModelsOf',
    'LANGUAGE_SERVICE_PROJECT_FIELD_KEYS',
  ]) {
    assert.equal(Object.hasOwn(modelModule, name), false, `v1 模型导出 ${name} 仍在`)
  }
  const base = {
    toolchain: { jdk: '/jdks/17' },
    run: { jvmArgs: ['-Xmx2g'] },
    languageServices: { typescript: { path: '/project/tls', version: '6.1.0' } },
  }
  const draft = exports_.draftOf(base)
  draft.toolchain.jdk = '/jdks/21'
  const built = exports_.draftToValues(draft, ['jdk'], base)
  assert.equal(built.ok, true)
  assert.deepEqual(built.values.toolchain, { jdk: '/jdks/21' })
  assert.deepEqual(built.values.run, { jvmArgs: ['-Xmx2g'] })
  assert.equal(built.values.languageServices, undefined, 'v1 语言服务覆盖不再透传')
})

test('★ 项目弹窗不再有语言服务/旧运行默认入口与手写遮罩', () => {
  const draft = exports_.draftOf({ run: { jvmArgs: ['-Xmx2g'] } })
  const group = { languageId: 'typescript', label: 'TypeScript', toolchains: ['node'], env: true, runDefaults: true }
  for (const activeGroup of ['toolchain', 'env', 'language', 'run']) {
    const html = view({ activeGroup, groups: [group], toolchainFields: ['node', 'python'], draft })
    assert.doesNotMatch(html, /data-language=|data-language-service=|data-ls-input=|data-run-cwd=|data-run-jvm/)
    assert.doesNotMatch(html, /data-group="(language|run)"/)
  }
})
