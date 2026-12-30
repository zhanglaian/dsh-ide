// **底部工具窗（票 04；二轮票 03 收紧）**：页签固定顺序 / 空窗隐藏 / 触发感知的
// 开窗 / 页签状态点 / 槽位记忆。
//
// 取证分三层：
//
//   1. **纯函数**：`WINDOW_TAB_IDS` 固定顺序、`orderedPaneIds` 排序、
//      `windowOpenDecision`（用户动作 vs 后台 × 关闭抑制）矩阵、槽位记忆；
//   2. **SSR**（`renderToStaticMarkup`）：直接渲染生产用的 `buildWorkbenchViews`
//      + `WorkbenchTabsView` —— 默认只有「终端 + 输出」、用户动作后出现且顺序正确、
//      终端页签没有 ×、未聚焦窗口的后台活动状态点；
//   3. **源码守卫**（仓库既有惯例）：手动关窗必须记抑制标记；壳状态不写 localStorage。
//
// 二轮票 03（spec §D/§E）把旧口径「首次有内容就自动开」改写为：
//   · 用户动作 → 开窗并激活（用户关过也照开）；
//   · 后台刷新 → 永远不开、不激活（只配页签状态点）。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

const { stored } = installDom()

const require_ = createRequire(import.meta.url)
const { createElement } = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')
const bundlePath = new URL('../../client/client.js', import.meta.url)
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (file) => readFileSync(join(packageRoot, file), 'utf8')

/** 平台运行时提供的种子模块（只有这些能被 `require` 到）。 */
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
  // 和其它 client 测试一样：bundle 比源码旧就说明测的是旧产物。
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
 * 装载 bundle。
 *
 * @returns bundle 的 exports。
 */
function loadBundle() {
  const source = readFileSync(bundlePath, 'utf8')
  let loaded
  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      loaded = entry
    },
  }
  const IconStub = ({ size }) => createElement('svg', { 'data-platform-icon': '', width: size, height: size })
  const stubRequire = (id) => {
    assert.ok(SEED_MODULES.includes(id), `bundle 里漏出了非种子模块 ${id}`)
    if (id === 'react') return require_('react')
    if (id === 'react/jsx-runtime') return require_('react/jsx-runtime')
    if (id === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }) }
    if (id === '@deepseek-ai/dsh-client-ui-slots') {
      return { resolveSlotLabel: (label) => (typeof label === 'function' ? label() : label) }
    }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        IconBranchOutlineMedium: IconStub,
        IconPlayOutlineMedium: IconStub,
        IconFolderOpenOutlineMedium: IconStub,
        IconPanelLeftOutlineMedium: IconStub,
        IconWarningOutlineMedium: IconStub,
        IconCheckCircleFillMedium: IconStub,
        IconChecklistOutlineMedium: IconStub,
        IconChevronDownOutlineMedium: IconStub,
        IconChevronUpOutlineMedium: IconStub,
        IconCloseCircleFillMedium: IconStub,
        IconCloseOutlineMedium: IconStub,
        IconCodeOutlineMedium: IconStub,
        IconStopFillMedium: IconStub,
        IconGlobeOutlineMedium: IconStub,
        IconQueueOutlineMedium: IconStub,
        IconSettingsOutlineRegular: IconStub,
      }
    }
    return {}
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

const exports_ = loadBundle()

/**
 * 把一段节点渲染成静态 HTML（包一层 div，便于断言外层结构）。
 *
 * @param node - React 节点。
 * @returns HTML。
 */
function render(node) {
  return renderToStaticMarkup(createElement('div', null, node))
}

/** 页签字形桩（组件形态，和平台 primitives 同形）。 */
function PaneIconStub({ size }) {
  return createElement('svg', { 'data-icon-form': 'component', width: size, height: size })
}

/**
 * 注册六个底部页签的假数据（id/order/标题和真实注册表一致）。
 *
 * @param statusOf - 可选：`id → status provider`（页签状态点用）。
 * @returns 注册后的 pane 列表。
 */
function registerAllPanes(statusOf = {}) {
  for (const [id, label, order] of [
    ['output', '输出', 900],
    ['run', '运行', 91],
    ['debug', '调试', 92],
    ['build', '构建', 93],
    ['services', '服务', 95],
  ]) {
    const status = statusOf[id]
    exports_.registerPane({
      id,
      title: () => label,
      icon: PaneIconStub,
      order,
      Component: () => null,
      ...(status === undefined ? {} : { status }),
    })
  }
  return exports_.listPanes()
}

/**
 * 渲染一次页签条（生产组件 + 生产视图构建）。
 *
 * @param props - 覆盖项。
 * @returns HTML。
 */
function renderTabs(props = {}) {
  const views =
    props.views ?? exports_.buildWorkbenchViews(['output'], exports_.listPanes(), 's1')
  return render(
    createElement(exports_.WorkbenchTabsView, {
      views,
      current: 'terminal',
      menu: 'none',
      paneAnchor: { current: null },
      shellAnchor: { current: null },
      terminalAvailable: true,
      termListOpen: false,
      maximized: false,
      selectView: () => undefined,
      closePane: () => undefined,
      setMenu: () => undefined,
      togglePaneMenu: () => undefined,
      toggleShellMenu: () => undefined,
      newTerminal: () => undefined,
      toggleTermList: () => undefined,
      toggleMaximize: () => undefined,
      toggle: () => undefined,
      ...props,
    }),
  )
}

/**
 * 从渲染结果里切出某个页签的 HTML 片段（到下一个页签 / 「＋」为止）。
 *
 * @param html - 渲染结果。
 * @param tabId - 页签 id（`terminal` / `pane:run`…）。
 * @returns 该页签的片段。
 */
function tabSegment(html, tabId) {
  const starts = [...html.matchAll(/data-wb-tab="([^"]+)"/g)].map((match) => ({ id: match[1], start: match.index }))
  const index = starts.findIndex((entry) => entry.id === tabId)
  assert.ok(index >= 0, `渲染结果里没有 ${tabId} 页签`)
  const end = index + 1 < starts.length ? starts[index + 1].start : html.indexOf('dsh-wb-tab-add')
  return html.slice(starts[index].start, end)
}

test.beforeEach(() => {
  exports_.resetPanes()
  exports_.resetWindowStates()
  exports_.resetPaneStatus()
  stored.clear()
})

test('★ 固定六窗顺序：终端 → 输出 → 运行 → 调试 → 构建 → 服务（顺序表本身就是契约）', () => {
  assert.deepEqual(
    [...exports_.WINDOW_TAB_IDS],
    ['terminal', 'output', 'run', 'debug', 'build', 'services'],
    '页签条的固定顺序由壳定死，不能随插件加载顺序漂',
  )
})

test('★ orderedPaneIds：按固定名次排序，不按打开先后；未知贡献页签排在六窗之后', () => {
  registerAllPanes()
  exports_.registerPane({ id: 'git', title: () => 'Git', icon: PaneIconStub, order: 20, Component: () => null })
  const panes = exports_.listPanes()
  assert.deepEqual(
    [...exports_.orderedPaneIds(['services', 'build', 'run', 'git', 'output', 'debug'], panes)],
    ['output', 'run', 'debug', 'build', 'services', 'git'],
    '固定六窗按名次；未知页签（order 20）也必须排在服务之后',
  )
  // 注册项没了（插件卸载）的 id 直接跳过：不能留一个点开是空白的页签。
  assert.deepEqual([...exports_.orderedPaneIds(['nope', 'run'], panes)], ['run'])
})

test('★★ 空窗隐藏：默认只打开「输出」，页签条 = 终端 + 输出（spec §E）', () => {
  registerAllPanes()
  const views = exports_.buildWorkbenchViews(['output'], exports_.listPanes(), 's1')
  assert.deepEqual(
    views.map((view) => view.id),
    ['terminal', 'pane:output'],
    '运行/调试/构建/服务默认不出现 —— 没有动作就不占页签条',
  )
  assert.deepEqual(views.map((view) => view.label), ['终端', '输出'])
})

test('★ buildWorkbenchViews：终端永远第一颗；出现多个窗口时仍按固定顺序，与打开先后无关', () => {
  registerAllPanes()
  // 故意用「倒着」的打开顺序：输出 → 服务 → 构建 → 运行 → 调试。
  const views = exports_.buildWorkbenchViews(
    ['services', 'build', 'run', 'output', 'debug'],
    exports_.listPanes(),
    's1',
  )
  assert.deepEqual(
    views.map((view) => view.id),
    ['terminal', 'pane:output', 'pane:run', 'pane:debug', 'pane:build', 'pane:services'],
  )
  assert.deepEqual(views.map((view) => view.label), ['终端', '输出', '运行', '调试', '构建', '服务'])
})

test('★ SSR：默认页签集合只有终端 + 输出；终端没有 ×，输出有 ×', () => {
  registerAllPanes()
  const html = renderTabs()
  assert.equal(html.match(/role="tab"/g)?.length, 2, '默认只有两个页签（空窗不占位）')
  assert.deepEqual(
    [...html.matchAll(/data-wb-tab="([^"]+)"/g)].map((match) => match[1]),
    ['terminal', 'pane:output'],
  )
  assert.doesNotMatch(html, /data-wb-tab="pane:run"/, '没有用户动作时不该出现运行页签')
  assert.doesNotMatch(tabSegment(html, 'terminal'), /dsh-wb-tab-close/, '终端页签没有关闭按钮（关不掉）')
  assert.match(tabSegment(html, 'pane:output'), /dsh-wb-tab-close/, '输出是可关的面板页签')
})

test('★ SSR：用户动作后 owning 窗口出现，且顺序落在固定名次上', () => {
  registerAllPanes()
  // 用户动作 = runs 的 routeLaunchedRun → workbench.openWindow(user)。打开后面板把
  // `run` 加进 openPanes；页签顺序仍由固定表决定（输出在运行前面）。
  const html = renderTabs({
    views: exports_.buildWorkbenchViews(['run', 'output'], exports_.listPanes(), 's1'),
    current: 'pane:run',
  })
  assert.deepEqual(
    [...html.matchAll(/data-wb-tab="([^"]+)"/g)].map((match) => match[1]),
    ['terminal', 'pane:output', 'pane:run'],
  )
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1, '只能有一个选中的页签')
  assert.match(tabSegment(html, 'pane:run'), /aria-selected="true"/, '用户动作打开的窗口要激活（切过去）')
})

test('★ SSR：关掉的窗口从页签条消失（只剩终端 + 输出）', () => {
  registerAllPanes()
  // closePane 会把 id 从 openPanes 里删掉 —— 视图构建拿到的就是缩小后的集合。
  const html = renderTabs({ views: exports_.buildWorkbenchViews(['output'], exports_.listPanes(), 's1') })
  assert.doesNotMatch(html, /data-wb-tab="pane:run"/)
  assert.equal(html.match(/role="tab"/g)?.length, 2)
})

test('★ SSR：tablist/tab 语义、aria-selected 只在当前页、终端页签没有关闭按钮', () => {
  registerAllPanes()
  const html = renderTabs({
    views: exports_.buildWorkbenchViews(
      ['services', 'build', 'run', 'output', 'debug'],
      exports_.listPanes(),
      's1',
    ),
    current: 'pane:run',
  })

  // ① 语义：一个横向 tablist + 六个 tab。
  assert.match(html, /role="tablist"/)
  assert.match(html, /aria-label="工作台页签"/)
  assert.equal(html.match(/role="tab"/g)?.length, 6, '六个页签都是 role=tab')

  // ② 顺序（终端 → 输出 → 运行 → 调试 → 构建 → 服务）。
  assert.deepEqual(
    [...html.matchAll(/data-wb-tab="([^"]+)"/g)].map((match) => match[1]),
    ['terminal', 'pane:output', 'pane:run', 'pane:debug', 'pane:build', 'pane:services'],
  )
  assert.deepEqual(
    [...html.matchAll(/class="dsh-wb-tab-label">([^<]*)</g)].map((match) => match[1]),
    ['终端', '输出', '运行', '调试', '构建', '服务'],
  )

  // ③ aria-selected 只有当前页（pane:run）是 true。
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1, '只能有一个选中的页签')
  assert.match(tabSegment(html, 'pane:run'), /aria-selected="true"/, '当前页签必须是运行窗')

  // ④ 终端是底部终端的本体：**没有 ×**；五个面板各有一颗 ×。
  assert.doesNotMatch(tabSegment(html, 'terminal'), /dsh-wb-tab-close/, '终端页签没有关闭按钮（关不掉）')
  for (const id of ['pane:output', 'pane:run', 'pane:debug', 'pane:build', 'pane:services']) {
    assert.match(tabSegment(html, id), /dsh-wb-tab-close/, `${id} 是可关的面板页签`)
  }
})

test('★★ 开窗决策矩阵（spec §D）：用户动作 × 关闭抑制 × 后台', () => {
  const expectations = [
    // [trigger, 用户关过?, open, activate]
    ['user', false, true, true],
    ['user', true, true, true],
    ['background', false, false, false],
    ['background', true, false, false],
  ]
  for (const [trigger, closed, open, activate] of expectations) {
    exports_.resetWindowStates()
    if (closed) exports_.markWindowClosed('s1', 'debug')
    const decision = exports_.windowOpenDecision('s1', 'debug', trigger)
    assert.deepEqual(
      { open: decision.open, activate: decision.activate },
      { open, activate },
      `trigger=${trigger} closed=${String(closed)}`,
    )
    // 关闭抑制只拦后台；用户动作会把它清掉（下一次用户动作仍然打开）。
    assert.equal(
      exports_.windowStateOf('s1').closed.has('debug'),
      trigger === 'background' ? closed : false,
      `trigger=${trigger} closed=${String(closed)} 之后抑制标记的状态`,
    )
  }
})

test('★ openWindow 服务：user 开窗并激活；background 永远不开、不抢焦点', () => {
  const opened = []
  const off = exports_.subscribeOpenPane((paneId) => {
    opened.push(paneId)
  })
  const service = exports_.workbenchService()
  assert.equal(service.openWindow('s1', 'run', 'background'), false, '后台刷新永远不开窗')
  assert.deepEqual(opened, [], '后台刷新不能触发 openPane（不抢焦点）')
  assert.equal(service.openWindow('s1', 'run', 'user'), true, '用户动作开窗并激活')
  assert.deepEqual(opened, ['run'])
  assert.equal(service.openWindow('s2', 'run', 'user'), true, '不同会话各自独立')
  assert.equal(service.openWindow(undefined, 'run', 'background'), false)
  off()
})

test('★★ 用户动作覆盖关闭抑制：手动关窗 → 后台不开 → 下一次用户动作照开（spec §D）', () => {
  const opened = []
  const off = exports_.subscribeOpenPane((paneId) => {
    opened.push(paneId)
  })
  const service = exports_.workbenchService()
  exports_.markWindowClosed('s1', 'run')
  assert.equal(service.openWindow('s1', 'run', 'background'), false, '被抑制的窗口：后台不能弹出来抢焦点')
  assert.deepEqual(opened, [])
  assert.equal(service.openWindow('s1', 'run', 'user'), true, '下一次用户动作仍会打开（抑制不是永久的）')
  assert.deepEqual(opened, ['run'])
  off()
})

test('★ 自动开窗降级：没有会话时不动作（工作台按会话隔离，不能写不知道谁的上下文）', () => {
  const service = exports_.workbenchService()
  assert.equal(service.openWindow(undefined, 'run', 'user'), false)
})

test('★ 槽位记忆：每个窗口记住最后选中的槽位（会话内），会话之间不串', () => {
  const service = exports_.workbenchService()
  assert.equal(service.windowSlot('s1', 'run'), undefined)
  service.selectWindowSlot('s1', 'run', 'config:cfg-1')
  service.selectWindowSlot('s1', 'debug', 'kind:maven:build')
  assert.equal(service.windowSlot('s1', 'run'), 'config:cfg-1')
  assert.equal(service.windowSlot('s1', 'debug'), 'kind:maven:build')
  assert.equal(service.windowSlot('s2', 'run'), undefined, '别的会话读不到这个会话的槽位')
  // 清掉记忆。
  service.selectWindowSlot('s1', 'run', undefined)
  assert.equal(service.windowSlot('s1', 'run'), undefined)
})

test('★ 不落盘：窗口状态只在本会话内存里（刷新即遗忘）', () => {
  const service = exports_.workbenchService()
  exports_.markWindowClosed('s1', 'run')
  service.openWindow('s1', 'debug', 'background')
  service.selectWindowSlot('s1', 'run', 'config:cfg-1')
  assert.deepEqual([...stored.keys()], [], '窗口状态（抑制标记/槽位记忆）不能写 localStorage')
  const windowsSource = read('src/client/windows.ts')
  assert.doesNotMatch(windowsSource, /localStorage\.(getItem|setItem)/, 'windows.ts 里不许真的读写持久化')
})

// ───────────────────── 二轮票 03：页签状态点（spec §E）─────────────────────

test('★★ 状态点：未聚焦窗口有后台活动时渲染 running / failed 点；当前页签不渲染', () => {
  registerAllPanes({
    run: (sessionId) => (sessionId === 's1' ? 'running' : undefined),
    build: (sessionId) => (sessionId === 's1' ? 'failed' : undefined),
  })
  const views = exports_.buildWorkbenchViews(['output', 'run', 'build'], exports_.listPanes(), 's1')
  const runView = views.find((view) => view.id === 'pane:run')
  const buildView = views.find((view) => view.id === 'pane:build')
  assert.equal(runView.status, 'running', '视图构建必须求值注册项的 status provider')
  assert.equal(buildView.status, 'failed')

  // 未聚焦：状态点出现（运行中 / 失败两种语义都在 data 属性上）。
  const unfocused = renderTabs({ views, current: 'terminal' })
  assert.match(tabSegment(unfocused, 'pane:run'), /data-wb-tab-status="running"/)
  assert.match(tabSegment(unfocused, 'pane:build'), /data-wb-tab-status="failed"/)
  assert.match(tabSegment(unfocused, 'pane:output'), /class="dsh-wb-tab-main"/, '没有活动的窗口没有点')
  assert.doesNotMatch(tabSegment(unfocused, 'pane:output'), /data-wb-tab-status/)

  // 聚焦：清掉「未聚焦」的强调（当前页签不画点）。
  const focused = renderTabs({ views, current: 'pane:run' })
  assert.doesNotMatch(tabSegment(focused, 'pane:run'), /data-wb-tab-status/, '聚焦即清掉状态点')
  assert.match(tabSegment(focused, 'pane:build'), /data-wb-tab-status="failed"/, '别的窗口的点还在')
})

test('★ 状态点：没有 provider / 没有会话 / provider 返回 undefined 时都不画', () => {
  registerAllPanes()
  const views = exports_.buildWorkbenchViews(['output', 'run'], exports_.listPanes(), 's1')
  assert.equal(views.find((view) => view.id === 'pane:run').status, undefined)
  const html = renderTabs({ views, current: 'terminal' })
  assert.doesNotMatch(html, /data-wb-tab-status/)

  // 不传 sessionId 时不去求值 provider（provider 的入参就是会话）。
  let calls = 0
  exports_.registerPane({
    id: 'run',
    title: () => '运行',
    icon: PaneIconStub,
    order: 91,
    Component: () => null,
    status: () => {
      calls += 1
      return 'running'
    },
  })
  exports_.buildWorkbenchViews(['run'], exports_.listPanes())
  assert.equal(calls, 0, '没有会话时不该求值状态 provider')

  // 跨 bundle 的 provider 抛错：只该少一颗点，不能让页签条白屏。
  exports_.registerPane({
    id: 'build',
    title: () => '构建',
    icon: PaneIconStub,
    order: 93,
    Component: () => null,
    status: () => {
      throw new Error('boom')
    },
  })
  const guarded = exports_.buildWorkbenchViews(['build'], exports_.listPanes(), 's1')
  assert.equal(guarded.find((view) => view.id === 'pane:build').status, undefined)
})

test('★ notifyPaneStatus：内容方推一次，页签条就重算一次状态点', () => {
  let notified = 0
  const off = exports_.subscribePaneStatus(() => {
    notified += 1
  })
  const before = exports_.paneStatusRevisionOf()
  exports_.notifyPaneStatus()
  exports_.notifyPaneStatus()
  assert.equal(notified, 2)
  assert.equal(exports_.paneStatusRevisionOf(), before + 2)
  off()
  exports_.notifyPaneStatus()
  assert.equal(notified, 2, '退订后不再收到')
})

// ───────────────────── 共用窗口容器（pass3 票 01 收窄）─────────────────────

test('★★ SSR：共用窗口容器只剩容器 + 内容（不再画槽位名/状态头，spec pass3 §C）', () => {
  const html = render(
    createElement(
      exports_.WindowShell,
      { windowId: 'run' },
      createElement('div', { 'data-wb-body': '' }, '会话页签 + 工具栏 + 视图内容'),
    ),
  )
  // 容器语义：稳定的窗口标记 + 高度链。
  assert.match(html, /data-wb-window="run"/)
  assert.match(html, /class="dsh-wb-window"/)
  assert.match(html, /class="dsh-wb-window-body"/)
  assert.match(html, /data-wb-body=""/, '内容方塞进来的会话视图原样渲染')
  // 旧骨架的「当前槽位名 + 状态点」头与底部分栏必须**真的删除**（不是隐藏）。
  for (const probe of [
    'dsh-wb-window-head',
    'dsh-wb-window-slot',
    'data-wb-window-dot',
    'data-wb-window-status',
    'dsh-wb-window-empty',
    'dsh-wb-window-console',
    'data-wb-console-slot',
  ]) {
    assert.doesNotMatch(html, new RegExp(probe), `${probe} 必须从窗口容器里删除（spec pass3 §C）`)
  }
  assert.doesNotMatch(html, /未选择槽位/, '占位槽位名的文案不再出现')
  assert.doesNotMatch(html, /控制台槽位/, '底部分栏的占位文案不再出现')
})

test('★ SSR：没有内容时空容器就是空的（空态归会话视图，容器不再自带兜底）', () => {
  const html = render(createElement(exports_.WindowShell, { windowId: 'debug' }))
  assert.match(html, /data-wb-window="debug"/)
  assert.doesNotMatch(html, /role="status"/, '容器不再画自己的空态')
  assert.doesNotMatch(html, /这个窗口还没有内容/)
})

// ───────────────────── 接线守卫 ─────────────────────

test('★ 接线守卫：关窗必须记抑制标记；页签顺序/状态点必须走壳的纯函数', () => {
  const workbench = read('src/client/Workbench.tsx')
  assert.match(workbench, /markWindowClosed\(sessionId, paneId\)/, 'closePane 必须记抑制标记，否则关掉还会被后台弹回来')
  assert.match(workbench, /orderedPaneIds\(openPanes, paneList\)/, '页签条顺序必须走 windows.ts 的固定顺序')
  assert.match(
    workbench,
    /buildWorkbenchViews\(openPanes, paneList, sessionId\)/,
    '视图构建必须带着会话求值状态点 provider',
  )
  assert.match(workbench, /view\.status !== undefined && view\.id !== current/, '状态点只在未聚焦窗口上渲染')
  assert.match(workbench, /data-wb-tab-status=/, '状态点必须带稳定的 data 标记（SSR/真机可查）')
  assert.match(workbench, /export function WorkbenchTabsView/, '页签条必须是可以 SSR 的纯展示组件')
  assert.doesNotMatch(workbench, /shouldAutoOpenWindow/, '旧的「首次有内容就开」判定必须删除（spec §D）')

  const panes = read('src/client/panes.tsx')
  assert.match(panes, /windowOpenDecision\(session, paneId, trigger\)/, '开窗必须走触发感知的决策函数')
  assert.doesNotMatch(panes, /shouldAutoOpenWindow/, '不允许在服务面里特殊-case 关闭抑制')
})

// ───────────────────── pass3 票 01：删掉重复层 ─────────────────────

test('★★ 删除断言（pass3 票 01）：旧窗口头/底栏的样式与 locale 键一并删除，不留成隐藏元素', () => {
  // 样式表：旧骨架的窗口头、状态点、空态、底部分栏全部删除（spec pass3 §C）。
  const styles = read('src/client/styles.ts')
  for (const probe of [
    'dsh-wb-window-head',
    'dsh-wb-window-slot',
    'dsh-wb-window-dot',
    'dsh-wb-window-empty',
    'dsh-wb-window-console',
  ]) {
    assert.doesNotMatch(styles, new RegExp(probe), `${probe} 的样式必须删除（不许留成隐藏元素）`)
  }
  // 组件：容器不再接收 slotName / status / console，也不再渲染窗口头。
  // ★ 先剥注释：文件头的「删除了什么」说明里会提到这些名字，那是文档不是输入。
  const shell = read('src/client/window-shell.tsx').replace(/\/\*[\s\S]*?\*\//gu, '')
  for (const probe of ['slotName', 'data-wb-window-status', 'window-head', 'window-console']) {
    assert.doesNotMatch(shell, new RegExp(probe), `窗口容器不许再接收/渲染 ${probe}`)
  }
  // locale：只在旧窗口头上用过的键随组件一起删（8 语键集仍一致，见 bundle 测试）。
  const locale = read('src/client/locale/index.ts')
  for (const key of ['window.empty', 'window.console', 'window.slot.empty']) {
    assert.doesNotMatch(locale, new RegExp(key.replaceAll('.', '\\.'), 'u'), `${key} 已无引用，必须删除`)
  }
})
