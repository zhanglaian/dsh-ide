// 任务中心：状态机 / SSR / CSS 契约。
//
// 数据源（remote.runs / Maven 下载）是异步 + 会话级的，本文件不碰它们；这里用
// 纯记录驱动视图与 store，证明：
//   · 同 id 更新保留开始时间，结束态不被迟到更新改回进行中；
//   · 状态条 / 弹层的结构、ARIA、IDEA 式「后台任务」分区与最小化按钮；
//   · 28px 底边、grid 两行、右下角 360px 浮层的 CSS 口径。
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

const { stored } = installDom()
void stored

const require_ = createRequire(import.meta.url)
const { createElement } = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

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

const ICONS = [
  'IconBranchOutlineMedium',
  'IconFolderOpenOutlineMedium',
  'IconPanelLeftOutlineMedium',
  'IconPlayOutlineMedium',
  'IconWarningOutlineMedium',
  'IconSettingsOutlineRegular',
  'IconCheckCircleFillMedium',
  'IconChecklistOutlineMedium',
  'IconChevronDownOutlineMedium',
  'IconChevronUpOutlineMedium',
  'IconCloseCircleFillMedium',
  'IconCloseOutlineMedium',
  'IconCodeOutlineMedium',
  'IconStopFillMedium',
  'IconGlobeOutlineMedium',
  'IconQueueOutlineMedium',
]

function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  let loaded
  globalThis.window.__ModuleLoader__ = { load(entry) { loaded = entry } }
  const stubRequire = (id) => {
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id}`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      const IconStub = (props) => createElement('svg', { 'data-platform-icon': 'true', width: props.size ?? 16, height: props.size ?? 16 })
      return Object.fromEntries(ICONS.map((name) => [name, IconStub]))
    }
    if (id === '@deepseek-ai/dsh-client-ui-slots') {
      return { resolveSlotLabel: (label) => (typeof label === 'function' ? label() : label) }
    }
    return {}
  }
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

const exports_ = loadBundle()
const ZH = exports_.__zhForTests

/** `{p1}` 插值（和 locale 服务缺席时的兜底同构）。 */
function t(key, params) {
  return String(ZH[key] ?? key).replace(/\{(\w+)\}/gu, (_match, name) => String(params?.[name] ?? `{${name}}`))
}

const NOW = 1_700_000_000_000
const TASKS = [
  {
    id: 'ls:session:java',
    sessionId: 'session',
    source: 'external',
    title: 'Java 语言服务',
    detail: '正在下载并安装 Java 语言服务…',
    state: 'running',
    progress: { percent: 42, bytes: { done: 39_583_744, total: 138_957_292 } },
    startedAt: NOW - 65_000,
    actions: [{ id: 'stop', label: '停止', kind: 'stop', run() {} }],
  },
  {
    id: 'run:session:maven',
    sessionId: 'session',
    source: 'run',
    title: '编译 cloud-shop',
    detail: '启动失败',
    hint: 'mvn compile exited with code 1',
    state: 'failed',
    startedAt: NOW - 120_000,
    endedAt: NOW - 60_000,
    actions: [{ id: 'open', label: '打开', kind: 'open', run() {} }],
  },
  {
    id: 'toolchain:session',
    sessionId: 'session',
    source: 'toolchain',
    title: '下载 Maven',
    detail: 'Maven 3.9.9 已安装',
    state: 'succeeded',
    startedAt: NOW - 200_000,
    endedAt: NOW - 150_000,
    progress: { percent: 100 },
    actions: [],
  },
]

test.before(() => {
  const bundle = statSync(fileURLToPath(bundlePath))
  assert.ok(bundle.mtimeMs > 0)
})

test('★ store：同 id 更新保留 startedAt；结束态不被迟到更新改回进行中', () => {
  exports_.resetTaskStore()
  const first = exports_.beginTask({
    id: 'a',
    sessionId: 's',
    source: 'run',
    title: '编译',
    startedAt: 100,
    progress: { percent: 10 },
  })
  assert.equal(first.startedAt, 100)
  const updated = exports_.beginTask({
    id: 'a',
    sessionId: 's',
    source: 'run',
    title: '编译',
    startedAt: 300,
    progress: { percent: 55 },
  })
  assert.equal(updated.startedAt, 100, '重复 begin 不能重置开始时间')
  assert.equal(updated.progress.percent, 55)
  const finished = exports_.finishTask('a', { state: 'succeeded', endedAt: 400 })
  assert.equal(finished.state, 'succeeded')
  assert.equal(exports_.updateTask('a', { progress: { percent: 99 } }), false, '结束态不能被 update 改回进行中')
  assert.equal(exports_.tasksSnapshot()[0].progress.percent, 55)
})

test('★ store：排序 = 进行中 → 失败 → 成功；clearFinished 保留进行中', () => {
  exports_.resetTaskStore()
  exports_.beginTask({ id: 'run', sessionId: 's', source: 'run', title: '运行', startedAt: 30 })
  exports_.beginTask({ id: 'ok', sessionId: 's', source: 'run', title: '完成', startedAt: 10 })
  exports_.finishTask('ok', { state: 'succeeded', endedAt: 20 })
  exports_.beginTask({ id: 'bad', sessionId: 's', source: 'run', title: '失败', startedAt: 40 })
  exports_.finishTask('bad', { state: 'failed', endedAt: 50 })
  assert.deepEqual(exports_.tasksSnapshot().map((task) => task.id), ['run', 'bad', 'ok'])
  exports_.clearFinished('s')
  assert.deepEqual(exports_.tasksSnapshot().map((task) => task.id), ['run'])
})

test('★ 纯函数：字节 / 时长 / 相对时间分档', () => {
  assert.equal(exports_.formatBytes(640), '640 B')
  assert.equal(exports_.formatBytes(39_583_744), '37.75 MB')
  assert.equal(exports_.formatDuration(65_000), '1m 05s')
  assert.equal(exports_.formatDuration(3_725_000), '1h 02m')
  assert.deepEqual(exports_.ageBucket(1_000), { unit: 'now', value: 0 })
  assert.deepEqual(exports_.ageBucket(12_000), { unit: 'seconds', value: 12 })
  assert.deepEqual(exports_.ageBucket(125_000), { unit: 'minutes', value: 2 })
  assert.deepEqual(exports_.ageBucket(7_300_000), { unit: 'hours', value: 2 })
})

test('★ SSR：收起态显示计数 / 主任务 / 百分比 / 字节（语言服务图标由独立状态仓库驱动）', () => {
  const html = renderToStaticMarkup(
    createElement(exports_.TaskStatusBarView, {
      tasks: TASKS,
      open: false,
      now: NOW,
      t,
      onToggle() {},
      onClearFinished() {},
      onDismiss() {},
      onAction() {},
    }),
  )
  assert.match(html, /data-task-bar=""/)
  assert.match(html, /aria-expanded="false"/)
  assert.match(html, /data-task-trigger=""/)
  assert.match(html, /Java 语言服务/)
  assert.match(html, /42%/)
  assert.doesNotMatch(
    html,
    /data-task-language=""/,
    '语言服务不再从任务列表推导一个汇总状态点，改由常驻图标条按服务展示',
  )
  assert.equal((html.match(/aria-haspopup="dialog"/gu) ?? []).length, 1, '只能有一个后台任务入口')
  assert.doesNotMatch(html, /data-task-overflow/, '不再用 +N 重复表达任务数')
  assert.match(html, /data-task-inline=""/, '有后台任务时左侧画 IDEA 式行内进度')
  assert.match(html, /dsh-task-inline-track/, '行内进度条')
  assert.match(html, /style="width:42%"/, '含量进度按百分比画线')
  assert.match(html, /data-task-inline-cancel=""/, '行内进度右侧要能直接取消')
  assert.doesNotMatch(html, /role="dialog"/, '收起时不能挂弹层')
})

test('★ SSR：展开态 = IDEA 式「后台任务」浮层（分区 / 进度 / 字节 / 最小化）', () => {
  const html = renderToStaticMarkup(
    createElement(exports_.TaskStatusBarView, {
      tasks: TASKS,
      open: true,
      now: NOW,
      t,
      onToggle() {},
      onClearFinished() {},
      onDismiss() {},
      onAction() {},
    }),
  )
  assert.match(html, /role="dialog"/)
  assert.match(html, /aria-label="后台任务"/)
  assert.match(html, />后台任务</)
  assert.match(html, /data-task-minimize=""/, 'IDEA 浮层头部的「—」最小化按钮')
  assert.match(html, /data-task-section="running"/)
  assert.match(html, /data-task-section="finished"/)
  assert.match(html, /role="progressbar"/)
  assert.match(html, /aria-valuenow="42"/)
  assert.match(html, /37\.75 MB \/ 132\.52 MB/)
  assert.match(html, /mvn compile exited with code 1/, '失败原始信息只放在 hint 里')
  assert.match(html, /data-task-action="stop"/)
  assert.match(html, /data-task-clear=""/)
  assert.match(html, /data-task-dismiss=""/)
  assert.match(html, /隐藏后台任务（1 个进行中）/, '展开时状态条变成“隐藏”语义')
})

test('★ SSR：没有任务时给空状态，不画空白弹层', () => {
  const html = renderToStaticMarkup(
    createElement(exports_.TaskStatusBarView, {
      tasks: [],
      open: true,
      now: NOW,
      t,
      onToggle() {},
      onClearFinished() {},
      onDismiss() {},
      onAction() {},
    }),
  )
  assert.match(html, /dsh-task-center-empty/)
  assert.match(html, /暂无后台任务/)
  assert.doesNotMatch(html, /data-task-section/)
  assert.doesNotMatch(html, /data-task-language/, '空闲时不要多画一颗语言服务图标')
})


test('★ 状态项注册表：order 排序、退订；视图能渲染非任务类型（分支 / 计数）', () => {
  exports_.resetStatusItems()
  const offA = exports_.registerStatusItem({
    id: 'branch',
    order: 20,
    icon: () => null,
    title: () => 'main',
  })
  const offB = exports_.registerStatusItem({
    id: 'problems',
    order: 10,
    icon: () => null,
    title: () => '问题',
    tone: () => 'error',
    badge: () => '3',
    run() {},
  })
  assert.deepEqual(exports_.statusItemsSnapshot().map((item) => item.id), ['problems', 'branch'])
  const html = renderToStaticMarkup(
    createElement(exports_.TaskStatusBarView, {
      tasks: [],
      statusItems: exports_.statusItemsSnapshot(),
      open: false,
      now: NOW,
      t,
      onToggle() {},
      onClearFinished() {},
      onDismiss() {},
      onAction() {},
    }),
  )
  assert.match(html, /data-status-item="problems"/)
  assert.match(html, /data-status-item="branch"/)
  assert.match(html, /class="dsh-task-status-item is-error"/)
  assert.match(html, />3</)
  offB()
  assert.deepEqual(exports_.statusItemsSnapshot().map((item) => item.id), ['branch'])
  offA()
  assert.deepEqual(exports_.statusItemsSnapshot(), [])
})

test('★ CSS：26px 底边横跨两栏、弹层右下角 360px、reduced-motion 退订', () => {
  const styles = readFileSync(join(packageRoot, 'src/client/styles.ts'), 'utf8')
  assert.match(styles, /\.dsh-dev-panel \{[\s\S]*?grid-template-rows: minmax\(0, 1fr\) auto;/, '面板要给状态条留第二行')
  assert.match(styles, /\.dsh-task-bar-host \{[\s\S]*?grid-column: 1 \/ -1;[\s\S]*?grid-row: 2;/, '状态条横跨内容 + 图标列')
  assert.match(styles, /\.dsh-task-bar \{[\s\S]*?height: 26px;/, '状态条固定 26px')
  assert.match(
    styles,
    /\.dsh-task-center \{[\s\S]*?right: 6px; bottom: calc\(100% \+ 6px\);[\s\S]*?width: min\(360px, calc\(100% - 12px\)\);/,
    '弹层贴在右下角，宽屏 360px、窄屏留边',
  )
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?dsh-task-spinner/, 'reduced-motion 要退订转圈')
  assert.doesNotMatch(styles, /\.dsh-task-bar \{[^}]*display: none/, '状态条不能被隐藏')
})
