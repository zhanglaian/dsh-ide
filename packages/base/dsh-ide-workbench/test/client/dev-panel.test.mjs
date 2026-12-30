// **开发面板壳** —— 结构 / ARIA / 键盘 / keep-alive / 300px 契约。
//
// 仓库没有 jsdom/react-test-renderer，事件级测试没有通道（见 review R-02-8），
// 所以这里分两层取证：
//
//   1. **纯 reducer**（`orderPaneEntries` / `resolveActivePaneId` / `nextPaneIndex` /
//      `nextVisited`）：图标顺序、默认页、方向键焦点、keep-alive 访问集合；
//   2. **SSR 渲染**（`renderToStaticMarkup` + 假 `renderSlot`）：tablist 的 ARIA、
//      roving tabindex、默认页、**假 pane keep-alive**（已访问两页时两页都在 DOM、
//      非激活页只 `aria-hidden`）、空状态。
//
// 容器 `DevPanel` 再单独 SSR 一次，证明它把 `useTabInfo`（openResource/fullscreen
// 的注入面）原样交给内容页，并带上页签实时信息快照。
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
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      // 平台原语在测试环境不可 require（它依赖 clsx，工作区没装）；图标只要"能渲染"，
      // 具体 artwork 由真机/prod 提供。桩上带 `data-platform-icon`，用来区分"官方
      // 图标组件"和"自绘字形"（票 08：rail 里只允许 Maven 一个自绘）。
      const IconStub = (props) => createElement('svg', { 'data-platform-icon': 'true', width: props.size ?? 16, height: props.size ?? 16 })
      return {
        IconBranchOutlineMedium: IconStub,
        IconFolderOpenOutlineMedium: IconStub,
        IconPanelLeftOutlineMedium: IconStub,
        IconPlayOutlineMedium: IconStub,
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
    if (id === '@deepseek-ai/dsh-client-ui-slots') {
      // 壳的运行期用 `resolveSlotLabel` 求值 label thunk；本文件的 fake 直接给字符串。
      return { resolveSlotLabel: (label) => (typeof label === 'function' ? label() : label) }
    }
    return {}
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

const exports_ = loadBundle()

/** 字典（壳只用到这两把键）。 */
const T = {
  'panel.tab': 'IDE',
  'panel.rail': '开发面板工具',
  'panel.empty': '还没有可用的开发工具',
}

/**
 * 假的 t 函数。
 *
 * @param {string} key - 字典键。
 * @returns 文案。
 */
function t(key) {
  return T[key] ?? key
}

/** 一页的假投影。 */
const PANES = [
  { id: 'run', order: 40, label: '运行' },
  { id: 'files', order: 10, label: '文件' },
  { id: 'git', order: 20, label: 'Git' },
  { id: 'maven', order: 30, label: 'Maven' },
]

/**
 * 从一串文本里按出现顺序取出所有匹配。
 *
 * @param {string} text - 全文。
 * @param {RegExp} pattern - 带全局标志的正则。
 * @returns 匹配到的捕获组数组。
 */
function findAll(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => match[1])
}

/**
 * 读一个标签里的属性（React 的属性顺序不保证，逐个标签解析最稳）。
 *
 * @param {string} tag - 单个标签的 HTML。
 * @param {string} name - 属性名。
 * @returns 属性值；没有时为 null。
 */
function attrOf(tag, name) {
  const match = new RegExp(`${name}="([^"]*)"`).exec(tag)
  return match === null ? null : match[1]
}

/**
 * 取全部图标按钮标签。
 *
 * @param {string} html - 渲染结果。
 * @returns 标签数组（顺序即 DOM 顺序）。
 */
function tabButtons(html) {
  return [...html.matchAll(/<button\b[^>]*>/g)].map((match) => match[0])
}

/**
 * 取全部 tabpanel 标签。
 *
 * @param {string} html - 渲染结果。
 * @returns 标签数组。
 */
function tabPanels(html) {
  return [...html.matchAll(/<div id="dsh-dev-pane-[^"]*"[^>]*>/g)].map((match) => match[0])
}

test('★ orderPaneEntries：按 order 升序，同序按 id 稳定排序', () => {
  const sorted = exports_.orderPaneEntries([
    { id: 'b', order: 20, label: 'B' },
    { id: 'z', order: 10, label: 'Z' },
    { id: 'a', order: 20, label: 'A' },
  ])
  assert.deepEqual(sorted.map((pane) => pane.id), ['z', 'a', 'b'])
})

test('★ resolveActivePaneId：记住的页优先；失效退第一页；一页都没有给 undefined', () => {
  const resolve = exports_.resolveActivePaneId
  assert.equal(resolve(PANES, 'git'), 'git')
  assert.equal(resolve(PANES, 'nope'), 'run', '记住的页不在（插件没装/还没贡献）→ 退第一页，不能白屏')
  assert.equal(resolve(PANES, undefined), 'run')
  assert.equal(resolve([], 'files'), undefined)
})

test('★ nextPaneIndex：↑/↓ 循环、Home/End、不认识的键不处理', () => {
  const next = exports_.nextPaneIndex
  assert.equal(next('ArrowDown', 0, 3), 1)
  assert.equal(next('ArrowDown', 2, 3), 0, '末页 ↓ 回首页')
  assert.equal(next('ArrowUp', 0, 3), 2, '首页 ↑ 到末页')
  assert.equal(next('ArrowRight', 1, 3), 2, '横向键同义（容错）')
  assert.equal(next('ArrowLeft', 1, 3), 0)
  assert.equal(next('Home', 2, 3), 0)
  assert.equal(next('End', 0, 3), 2)
  assert.equal(next('Enter', 1, 3), undefined, 'Enter 不移动焦点（激活是另一个动作）')
  assert.equal(next('a', 0, 3), undefined)
  assert.equal(next('ArrowDown', 0, 0), undefined)
})

test('★ nextVisited：keep-alive 访问集合只增不减', () => {
  const next = exports_.nextVisited
  const empty = new Set()
  const once = next(empty, 'files')
  assert.deepEqual([...once], ['files'])
  const twice = next(once, 'git')
  assert.deepEqual([...twice], ['files', 'git'], '切走的页必须留在集合里（否则会被卸载）')
  assert.equal(next(twice, 'git'), twice, '已在集合里时返回原引用（避免无谓重渲染）')
  assert.equal(next(twice, undefined), twice)
})

test('★ 面板壳用的是自己的 devtools-panel kind（不接管平台内置 files）', () => {
  assert.equal(exports_.PANEL_TAB_KIND, 'devtools-panel')
  assert.notEqual(exports_.PANEL_TAB_KIND, 'files', '接管 files 会顶掉 DSH 自带的「文件」页签')
})

test('★ SSR：竖向 tablist、ARIA 选中态、roving tabindex、图标顺序与通用图标', () => {
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes: exports_.orderPaneEntries(PANES),
      activeId: 'files',
      visited: new Set(['files']),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: (paneId) => createElement('div', { 'data-rendered-pane': paneId }),
    }),
  )

  // ① tablist 语义。
  assert.match(html, /role="tablist"/)
  assert.match(html, /aria-orientation="vertical"/)
  assert.match(html, /aria-label="开发面板工具"/)

  // ② 图标顺序 = 先 files(10)、git(20)、maven(30)、run(40)。
  assert.deepEqual(findAll(html, /data-pane-id="([^"]+)"/g), ['files', 'git', 'maven', 'run'])
  // ③ 每颗图标都是 tab，label 来自贡献方的 label。
  assert.deepEqual(findAll(html, /role="tab"[^>]*/g).length, 4)
  assert.match(html, /aria-label="文件"/)
  assert.match(html, /aria-label="Git"/)

  // ④ aria-selected 只有 active 那颗为 true。
  const buttons = new Map(tabButtons(html).map((tag) => [attrOf(tag, 'data-pane-id'), attrOf(tag, 'aria-selected')]))
  assert.equal(buttons.get('files'), 'true')
  for (const id of ['git', 'maven', 'run']) assert.equal(buttons.get(id), 'false', `${id} 不该被选中`)

  // ⑤ roving tabindex：active=0，其余 -1。
  const focusable = new Map(tabButtons(html).map((tag) => [attrOf(tag, 'data-pane-id'), attrOf(tag, 'tabindex')]))
  assert.equal(focusable.get('files'), '0')
  for (const id of ['git', 'maven', 'run']) assert.equal(focusable.get(id), '-1', `${id} 不能进 tab 序列`)

  // ⑥ 字形：files/git/run 有专名，不认识的页（maven）落 generic。
  const icons = new Map(tabButtons(html).map((tag) => [attrOf(tag, 'data-pane-id'), attrOf(tag, 'data-pane-icon')]))
  assert.equal(icons.get('files'), 'files')
  assert.equal(icons.get('git'), 'git')
  assert.equal(icons.get('run'), 'run')
  assert.equal(icons.get('maven'), 'maven', 'maven 有专名（B7-06：M 字形）')

  // ⑦ 默认只挂载 active 页（懒挂载）。
  assert.deepEqual(findAll(html, /data-rendered-pane="([^"]+)"/g), ['files'])
})

test('★ B7-06 SSR：icon rail 选中态/aria-label/title/未知 id 通用图标', () => {
  const panes = exports_.orderPaneEntries([
    { id: 'files', order: 10, label: '文件' },
    { id: 'git', order: 20, label: 'Git' },
    { id: 'maven', order: 30, label: 'Maven' },
    { id: 'run', order: 40, label: '运行' },
    { id: 'problems', order: 50, label: '问题' },
    { id: 'custom-tool', order: 60, label: '自定义工具' },
  ])
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes,
      activeId: 'maven',
      visited: new Set(['maven']),
      focusIndex: 2,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: (paneId) => createElement('div', { 'data-rendered-pane': paneId }),
    }),
  )
  const tabs = tabButtons(html)
  assert.equal(tabs.length, 6)

  // ① 每个 tab 都有 aria-label + title（label 来自贡献方，不猜 id）。
  for (const tag of tabs) {
    const id = attrOf(tag, 'data-pane-id')
    const label = attrOf(tag, 'aria-label')
    assert.ok(label !== null && label !== '', `${id} 缺 aria-label`)
    assert.equal(attrOf(tag, 'title'), label, `${id} 的 title 与 aria-label 必须一致`)
  }

  // ② aria-selected 仅 active；active 按钮同时带 is-active 类（视觉竖条靠它）。
  const active = tabs.find((tag) => attrOf(tag, 'data-pane-id') === 'maven')
  assert.equal(attrOf(active, 'aria-selected'), 'true')
  assert.match(attrOf(active, 'class') ?? '', /(?:^|\s)is-active(?:\s|$)/u)
  for (const tag of tabs.filter((entry) => entry !== active)) {
    assert.equal(attrOf(tag, 'aria-selected'), 'false')
  }

  // ③ 图标映射：已知页有专名；未知 id 落 generic（通用工具窗字形）。
  const icons = new Map(tabs.map((tag) => [attrOf(tag, 'data-pane-id'), attrOf(tag, 'data-pane-icon')]))
  assert.equal(icons.get('git'), 'git')
  assert.equal(icons.get('maven'), 'maven')
  assert.equal(icons.get('run'), 'run')
  assert.equal(icons.get('problems'), 'problems')
  assert.equal(icons.get('custom-tool'), 'generic', '未知 pane id 必须有通用图标')
})

test('★ B7-06 SSR：rail 里 18px 图标 + tablist 语义（无 emoji、无 raw hex 由根不变量兜）', () => {
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes: exports_.orderPaneEntries(PANES),
      activeId: 'files',
      visited: new Set(['files']),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: () => null,
    }),
  )
  // 平台图标桩 / 自绘图标都会渲染 svg；rail 里 4 颗页签 = 4 个 svg（页面正文为 null）。
  assert.equal(findAll(html, /<svg[^>]*width="18"/g).length, 4, 'rail 图标必须是 18px')
  assert.match(html, /aria-orientation="vertical"/)
})

test('★ 票 08 SSR：rail 官方图标（files/git/run/problems/未知兜底）+ 唯一自绘 Maven', () => {
  // 官方图标由 bundle 里 `@deepseek-ai/dsh-client-ui-primitives` 提供，测试里的桩带
  // `data-platform-icon`；自绘字形没有这个标记。这样能直接断言"rail 里谁是官方、
  // 谁自绘"，而不是只看一个 data-pane-icon 名字。
  const panes = exports_.orderPaneEntries([
    { id: 'files', order: 10, label: '文件' },
    { id: 'git', order: 20, label: 'Git' },
    { id: 'maven', order: 30, label: 'Maven' },
    { id: 'run', order: 40, label: '运行' },
    { id: 'problems', order: 50, label: '问题' },
    { id: 'custom-tool', order: 60, label: '自定义工具' },
  ])
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes,
      activeId: 'files',
      visited: new Set(['files']),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: () => null,
    }),
  )
  // rail 按钮里没有嵌套 button，按 `<button>…</button>` 切块最稳。
  const blocks = [...html.matchAll(/<button\b[\s\S]*?<\/button>/g)].map((match) => match[0])
  const byPane = new Map(blocks.map((block) => [attrOf(block, 'data-pane-id'), block]))
  assert.equal(byPane.size, 6, 'rail 应该有 6 颗图标按钮')

  // ① 官方字形：files（打开的文件夹）/ git（分支）/ run（播放）/ problems（警告）
  //    与未知 id 的通用兜底（工具窗）全部走平台图标组件。
  for (const id of ['files', 'git', 'run', 'problems', 'custom-tool']) {
    const block = byPane.get(id)
    assert.ok(block !== undefined, `rail 缺 ${id}`)
    assert.match(block, /data-platform-icon="true"/, `${id} 必须走平台图标组件`)
    assert.match(block, /width="18"/, `${id} 的 rail 图标必须 18px`)
  }

  // ② 未知 pane id 仍有通用字形（不是空白，也不是方块描边）。
  assert.equal(attrOf(byPane.get('custom-tool'), 'data-pane-icon'), 'generic')
  assert.equal(attrOf(byPane.get('custom-tool'), 'aria-label'), '自定义工具')

  // ③ 唯一自绘字形 = Maven：24 网格 / stroke 2 / 18px，视觉重量对齐平台 Medium。
  const maven = byPane.get('maven')
  assert.ok(maven !== undefined)
  assert.doesNotMatch(maven, /data-platform-icon/, 'Maven 官方没有字形，只能自绘')
  assert.match(maven, /viewBox="0 0 24 24"/, 'Maven 自绘字形必须在 24 网格上')
  assert.match(maven, /stroke-width="2"/, 'Maven 自绘字形统一 stroke=2（18px 下 ≈1.5px）')
  assert.match(maven, /width="18"/, 'Maven 自绘字形同样按 18px 渲染')

  // ④ rail 里自绘字形只允许 Maven 一个（其他五个都必须来自平台）。
  const selfDrawn = [...byPane.entries()]
    .filter(([, block]) => !block.includes('data-platform-icon'))
    .map(([id]) => id)
  assert.deepEqual(selfDrawn, ['maven'], '除 Maven 外不许再出现自绘的 rail 字形')

  // ⑤ 图标-only 按钮的可访问名没变。
  for (const [id, block] of byPane) {
    const label = attrOf(block, 'aria-label')
    assert.ok(label !== null && label !== '', `${id} 缺 aria-label`)
    assert.equal(attrOf(block, 'title'), label, `${id} 的 title 必须与 aria-label 一致`)
  }

  // ⑥ 桩都是同一个组件，光看 `data-platform-icon` 分不出用的是**哪个**官方图标 ——
  //    这里对源码补一刀，钉住"页 id → 官方字形"的具体映射不会串。
  const devPanelSource = readFileSync(join(packageRoot, 'src/client/dev-panel/DevPanel.tsx'), 'utf8')
  assert.match(devPanelSource, /files: IconFolderOpenOutlineMedium/, 'files 用官方「打开的文件夹」')
  assert.match(devPanelSource, /git: IconBranchOutlineMedium/, 'git 用官方「分支」')
  assert.match(devPanelSource, /run: IconPlayOutlineMedium/, 'run 用官方「播放」')
  assert.match(devPanelSource, /problems: IconWarningOutlineMedium/, 'problems 用官方「警告」')
  assert.match(devPanelSource, /maven: IconMavenRail24/, 'maven 用唯一的自绘字形')
  assert.match(devPanelSource, /generic: IconPanelLeftOutlineMedium/, '未知 id 用官方「工具窗」兜底')
  assert.doesNotMatch(devPanelSource, /IconFilesRail24|IconToolWindowRail24/, '旧的自绘 rail 字形必须删干净')
})

test('★ 票 08 SSR：rail 选中态 = 整块填充底色，没有 inset 竖条（口径已按用户决定反向）', () => {
  // 这是本票唯一的行为验收点：选中块只有「填充底色 + 品牌色图标」两层信号。
  // 上一批 B7-06 的「2px 左竖条」被用户口径**有意推翻** —— 断言跟着反过来，
  // 竖条/描边一旦回归，这里会红。
  const panes = exports_.orderPaneEntries([
    { id: 'files', order: 10, label: '文件' },
    { id: 'git', order: 20, label: 'Git' },
  ])
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes,
      activeId: 'git',
      visited: new Set(['files', 'git']),
      focusIndex: 1,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: () => null,
    }),
  )
  const tabs = tabButtons(html)
  const active = tabs.find((tag) => attrOf(tag, 'data-pane-id') === 'git')
  const inactive = tabs.find((tag) => attrOf(tag, 'data-pane-id') === 'files')
  assert.ok(active !== undefined, 'rail 缺选中的 git')
  assert.ok(inactive !== undefined, 'rail 缺未选中的 files')

  // ① 选中按钮带填充态类 `is-active`；没有第二个与之并存的视觉类。
  assert.match(attrOf(active, 'class') ?? '', /(?:^|\s)is-active(?:\s|$)/u, '选中态靠 is-active 类')
  assert.doesNotMatch(attrOf(active, 'class') ?? '', /is-bar|is-outline/u, '选中态不再有竖条/描边类')

  // ② roving tabindex 与 ARIA 选中态不被视觉改动带偏。
  assert.equal(attrOf(active, 'aria-selected'), 'true')
  assert.equal(attrOf(active, 'tabindex'), '0')
  assert.equal(attrOf(inactive, 'aria-selected'), 'false')
  assert.equal(attrOf(inactive, 'tabindex'), '-1')

  // ③ 样式源码审计（仓库既有惯例：CSS 用源码断言，不引 jsdom）。
  const styles = readFileSync(join(packageRoot, 'src/client/styles.ts'), 'utf8')
  const rule = /\.dsh-dev-rail-btn\.is-active \{([^}]*)\}/.exec(styles)
  assert.ok(rule !== null, 'styles.ts 缺 .dsh-dev-rail-btn.is-active 规则')
  const body = rule[1]
  assert.match(body, /background: var\(--dsw-specific-sidebar-nav-item-active\)/u, '选中态必须是整块填充底色（sidebar-nav-item-active，两套主题都可见）')
  assert.doesNotMatch(body, /box-shadow/u, '选中态不许任何投影（2px 竖条就是靠 inset box-shadow 实现的）')
  assert.doesNotMatch(body, /inset/u, '选中态不许 inset（竖条已按用户口径移除）')
  assert.doesNotMatch(body, /border/u, '选中态不许方块描边')

  // ④ 看整段 rail：任何选择器里都不许再出现品牌色 inset 竖条（防漏删 / 写到别处）。
  const railStart = styles.indexOf('.dsh-dev-rail {')
  const railEnd = styles.indexOf('.dsh-dev-rail-icon {')
  assert.ok(railStart >= 0 && railEnd > railStart, 'styles.ts 里找不到完整 rail 样式段')
  const railSection = styles.slice(railStart, railEnd)
  assert.doesNotMatch(railSection, /box-shadow:\s*inset/u, 'rail 里不许再出现 inset 投影')
  assert.doesNotMatch(
    railSection,
    /inset 2px 0 0 var\(--dsw-alias-brand-primary\)/u,
    'rail 里不许再出现品牌色 2px inset 竖条',
  )

  // ⑤ hover 仍比选中浅一档（interactive-bg-hover），选中项 hover 有独立规则。
  assert.match(
    styles,
    /\.dsh-dev-rail-btn:hover \{[^}]*background: var\(--dsw-alias-interactive-bg-hover\)/u,
    '未选中项 hover 必须仍是浅一档的 hover 令牌',
  )
  assert.match(
    styles,
    /\.dsh-dev-rail-btn\.is-active:hover \{[^}]*background: var\(--dsw-alias-interactive-bg-hover\)/u,
    '选中项 hover 不能和选中态同色（否则 hover 不可区分）',
  )

  // ⑥ 键盘可达性没被顺手改掉：2px focus ring + reduced-motion 退订仍在。
  assert.match(
    styles,
    /\.dsh-dev-rail-btn:focus-visible \{[^}]*outline: 2px solid var\(--dsw-focus-ring-color\)/u,
    ':focus-visible 2px ring 不能丢（键盘用户）',
  )
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.dsh-dev-rail-btn \{ transition: none; \}/u,
    'prefers-reduced-motion 的退订不能丢',
  )
})

test('★ SSR keep-alive（假 pane）：切过一次之后两页都在 DOM，非激活页只 aria-hidden', () => {
  const rendered = []
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes: exports_.orderPaneEntries(PANES),
      activeId: 'git',
      visited: new Set(['files', 'git']),
      focusIndex: 1,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: (paneId) => {
        rendered.push(paneId)
        return createElement('div', { 'data-rendered-pane': paneId })
      },
    }),
  )

  assert.deepEqual(rendered.sort(), ['files', 'git'], '切页后旧页仍在树上（unmount 的话这里只有 git）')
  // 两个 tabpanel 都在。
  const panels = new Map(tabPanels(html).map((tag) => [attrOf(tag, 'id'), tag]))
  assert.ok(panels.has('dsh-dev-pane-files'))
  assert.ok(panels.has('dsh-dev-pane-git'))
  // 非激活页：aria-hidden="true" + 不是 is-active；激活页反过来。
  assert.equal(attrOf(panels.get('dsh-dev-pane-files'), 'aria-hidden'), 'true')
  assert.equal(attrOf(panels.get('dsh-dev-pane-files'), 'class'), 'dsh-dev-pane')
  assert.equal(attrOf(panels.get('dsh-dev-pane-git'), 'aria-hidden'), null, '激活页不能带 aria-hidden')
  assert.equal(attrOf(panels.get('dsh-dev-pane-git'), 'class'), 'dsh-dev-pane is-active')
  // 没访问过的页不挂载。
  assert.doesNotMatch(html, /data-rendered-pane="run"/)
  // 图标列 aria-selected 跟着走。
  const selected = tabButtons(html).filter((tag) => attrOf(tag, 'aria-selected') === 'true')
  assert.deepEqual(selected.map((tag) => attrOf(tag, 'data-pane-id')), ['git'])
})

test('★ 「运行」页切换后仍挂载：日志滚动位置在 DOM 里，卸载就丢', () => {
  // 运行页的日志滚动位置是 DOM 状态（`LogTail` 的滚动容器），选中实例在 runs
  // 包的模块级 store；两者都依赖"切图标不卸载"。这条断言钉住壳这一侧。
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes: exports_.orderPaneEntries(PANES),
      activeId: 'files',
      visited: new Set(['files', 'run']),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: (paneId) => createElement('div', { 'data-rendered-pane': paneId }),
    }),
  )
  const panels = new Map(tabPanels(html).map((tag) => [attrOf(tag, 'id'), tag]))
  assert.ok(panels.has('dsh-dev-pane-run'), '运行页被切走后从树上消失 = 控制台滚动位置丢失')
  assert.equal(attrOf(panels.get('dsh-dev-pane-run'), 'aria-hidden'), 'true')
  assert.match(html, /data-rendered-pane="run"/)
})

test('★ Git 选择状态在切换后保留的机制：切走 Git 页后它仍挂在树上（只隐藏）', () => {
  // Git 面板的当前仓库 / 选中文件在模块级 store（`scm/state.ts`）里，**只有组件
  // 被卸载才会跟着丢**。壳的 keep-alive 保证访问过的页只隐藏不卸载 —— 这条断言
  // 就是"切到文件再切回来，Git 还停在原来那个仓库/文件"的 DOM 证据。
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes: exports_.orderPaneEntries(PANES),
      activeId: 'files',
      visited: new Set(['files', 'git']),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: (paneId) => createElement('div', { 'data-rendered-pane': paneId }),
    }),
  )
  const panels = new Map(tabPanels(html).map((tag) => [attrOf(tag, 'id'), tag]))
  assert.ok(panels.has('dsh-dev-pane-git'), 'Git 页被切走后从树上消失 = 选中仓库/文件状态丢失')
  assert.equal(attrOf(panels.get('dsh-dev-pane-git'), 'aria-hidden'), 'true', '非激活页只隐藏')
  assert.match(html, /data-rendered-pane="git"/, 'Git 正文还在渲染结果里（没被 unmount）')
  assert.doesNotMatch(html, /data-rendered-pane="run"/, '没访问过的页仍然懒挂载')
})

test('★ SSR 空状态：一页都没有时给可读提示，不是白屏', () => {
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes: [],
      activeId: undefined,
      visited: new Set(),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: () => null,
    }),
  )
  assert.match(html, /role="status"/)
  assert.match(html, /还没有可用的开发工具/)
})

test('★ 容器：把 useTabInfo（openResource/fullscreen 的注入面）与实时快照交给内容页', () => {
  const info = {
    sidebar: { expanded: true, fullscreen: true },
    tab: { actions: { openResource: () => undefined } },
  }
  let hookCalls = 0
  const useTabInfo = () => {
    hookCalls += 1
    return info
  }
  const paneCalls = []
  const renderSlot = (slot, owner, options) => {
    // 票 05：rail 会为每个页试一次角标子槽；本测试只关心正文页，角标给空。
    if (slot !== 'devtools.panel.pane') return null
    paneCalls.push({ slot, owner, options })
    return createElement('div', { 'data-rendered-pane': options.only })
  }
  exports_.configurePanelRuntime({
    getSnapshot: () => exports_.orderPaneEntries(PANES),
    subscribe: () => () => undefined,
  })
  stored.clear()
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanel, { sessionId: 's1', useTabInfo, renderSlot, t }),
  )

  assert.equal(hookCalls, 1, '壳必须自己调一次 useTabInfo（不能把 hook 传给子组件去猜）')
  assert.equal(paneCalls.length, 1, '默认只渲染激活页（懒挂载）')
  const [call] = paneCalls
  assert.equal(call.slot, 'devtools.panel.pane')
  assert.deepEqual(call.options, { only: 'files' }, '默认页是文件')
  assert.equal(call.owner.useTabInfo, useTabInfo, 'slot 注入面必须原样传给内容页（文件页靠它拿 openResource）')
  assert.equal(call.owner.tabInfo, info, '页签实时信息快照（fullscreen/openResource）要给到内容页')
  assert.match(html, /data-rendered-pane="files"/)
})

test('★ 容器：按会话记住「上次用到哪一页」（300px 之外的另一条会话态）', () => {
  const renderSlot = (slot, owner, options) => createElement('div', { 'data-rendered-pane': options.only })
  exports_.configurePanelRuntime({
    getSnapshot: () => exports_.orderPaneEntries(PANES),
    subscribe: () => () => undefined,
  })
  const useTabInfo = () => undefined
  stored.set(exports_.activePaneKey('s1'), 'git')
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanel, { sessionId: 's1', useTabInfo, renderSlot, t }),
  )
  assert.match(html, /data-rendered-pane="git"/, '会话记住的是 Git 页，重开面板要回到 Git')
  const selected = tabButtons(html).filter((tag) => attrOf(tag, 'aria-selected') === 'true')
  assert.deepEqual(selected.map((tag) => attrOf(tag, 'data-pane-id')), ['git'])
  stored.delete(exports_.activePaneKey('s1'))
})

test('★ 300px 契约（CSS 源码断言，仓库既有惯例）：rail 固定宽、内容 min-width:0、只隐藏不 display:none、没有第二个 resizer', () => {
  const styles = readFileSync(join(packageRoot, 'src/client/styles.ts'), 'utf8')
  const section = styles.slice(styles.indexOf('.dsh-dev-panel'), styles.length)
  assert.ok(section.length > 0, 'styles.ts 里没有开发面板的样式段')
  assert.match(section, /\.dsh-dev-rail \{[\s\S]*?flex: none;[\s\S]*?width: 40px;/, '图标列必须固定 40px 且不参与伸缩')
  assert.match(section, /\.dsh-dev-rail-btn \{[\s\S]*?width: 32px; height: 32px;/, '触摸目标至少 32px')
  assert.match(section, /\.dsh-dev-content \{[\s\S]*?min-width: 0;[\s\S]*?min-height: 0;/, '内容列必须能收缩（否则 300px 横向溢出）')
  assert.match(section, /\.dsh-dev-panes \{[\s\S]*?overflow: hidden;/, '溢出只能发生在内容自己内部')
  assert.match(
    section,
    /\.dsh-dev-pane \{[\s\S]*?visibility: hidden;/,
    'keep-alive 的隐藏必须用 visibility（display:none 会清掉滚动位置）',
  )
  assert.doesNotMatch(section, /display: none/, '面板正文不能用 display:none 隐藏')
  assert.doesNotMatch(section, /\.dsh-dev-resizer/, '面板里不能有第二个 resizer（平台右栏那个是唯一一个）')
  // 票 08（用户口径变更）：选中态 = 整块填充底色，**没有** inset 竖条。
  //   上一批 B7-06 的「2px 左竖条」在本批被有意推翻；两条断言跟着反过来（不是
  //   删断言）：竖条一旦回来，下面第一条就会红。
  const railActive = /\.dsh-dev-rail-btn\.is-active \{([^}]*)\}/.exec(section)
  assert.ok(railActive !== null, 'styles.ts 缺 .dsh-dev-rail-btn.is-active 规则')
  assert.doesNotMatch(
    railActive[1],
    /box-shadow: inset 2px 0 0 var\(--dsw-alias-brand-primary\)/u,
    '选中态必须没有左侧 2px 品牌竖条（票 08 按用户口径反向，B7-06 的竖条作废）',
  )
  assert.match(
    railActive[1],
    /background: var\(--dsw-specific-sidebar-nav-item-active\)/u,
    '选中态是整块填充底色（用平台侧边导航选中填充：light #ebeef2 / dark #43454a 两套主题都可见）',
  )
  assert.doesNotMatch(
    section,
    /\.dsh-dev-rail-btn\.is-active \{[^}]*border:/u,
    '选中态不许用方块描边（票 08 明确不要）',
  )
  const widths = findAll(section, /width: (\d+)px/g).map(Number)
  assert.ok(widths.every((width) => width <= 300), `开发面板里出现了 ${String(Math.max(...widths))}px 的固定宽度 —— 300px 下会横向溢出`)
})

// ───────────────────── 票 05：rail 页角标（badge） ─────────────────────
//
// 口径（票 05 + spec §5 T5）：**可选能力**，旧壳 / 旧调用方行为完全不变。
// 平台 `slots.register` 只保留 key/id/order/label/priority（自定义字段会被丢掉），
// 所以角标不是注册选项里的数值 thunk，而是一个**keyed 子槽**：贡献方注册一个
// 小组件（自己订阅数据），壳只负责把它塞进对应的 rail 按钮。

test('★ 票 05 SSR：badgeFor 给哪页返回内容就画在哪颗 rail 按钮里；不传 = 一个角标都不画', () => {
  const panes = exports_.orderPaneEntries([
    { id: 'files', order: 10, label: '文件' },
    { id: 'problems', order: 50, label: '问题' },
  ])
  /** 只给 problems 页画角标的假注册。 */
  const badgeFor = (paneId) =>
    paneId === 'problems' ? createElement('span', { 'data-probe-badge': '2' }, '2') : null
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes,
      activeId: 'files',
      visited: new Set(['files']),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: () => null,
      badgeFor,
    }),
  )
  const blocks = [...html.matchAll(/<button\b[\s\S]*?<\/button>/g)].map((match) => match[0])
  const byPane = new Map(blocks.map((block) => [attrOf(block, 'data-pane-id'), block]))
  assert.match(byPane.get('problems'), /data-probe-badge="2"/, '贡献了角标的页必须在自己的按钮里画出来')
  assert.doesNotMatch(byPane.get('files'), /data-probe-badge/, '没贡献角标的页不能凭空出现角标')

  // 旧壳 / 旧调用方：不传 badgeFor —— 渲染结果与票前一致（没有角标节点）。
  const legacy = renderToStaticMarkup(
    createElement(exports_.DevPanelView, {
      panes,
      activeId: 'files',
      visited: new Set(['files']),
      focusIndex: 0,
      t,
      onActivate: () => undefined,
      onKeyDown: () => undefined,
      renderPane: () => null,
    }),
  )
  assert.doesNotMatch(legacy, /data-probe-badge/)
  assert.deepEqual(findAll(legacy, /data-pane-id="([^"]+)"/g), ['files', 'problems'], '旧调用方的 rail 结构不变')
})

test('★ 票 05 容器：rail 逐页向 keyed 角标子槽要内容（entryKey = 页 id，owner 带 paneId）', () => {
  const panes = exports_.orderPaneEntries([
    { id: 'files', order: 10, label: '文件' },
    { id: 'problems', order: 50, label: '问题' },
  ])
  const badgeCalls = []
  const renderSlot = (slot, owner, options) => {
    if (slot !== 'devtools.panel.badge') return createElement('div', { 'data-rendered-pane': options.only })
    badgeCalls.push({ slot, owner, options })
    return options.entryKey === 'problems' ? createElement('span', { 'data-probe-badge': '2' }, '2') : null
  }
  exports_.configurePanelRuntime({
    getSnapshot: () => panes,
    subscribe: () => () => undefined,
  })
  stored.clear()
  const html = renderToStaticMarkup(
    createElement(exports_.DevPanel, { sessionId: 's1', useTabInfo: () => undefined, renderSlot, t }),
  )
  stored.clear()

  // ① 每个页都试一次 keyed 角标（同一个子槽、按页 id 取注册项）——没有注册的页自然为空。
  assert.deepEqual(
    badgeCalls.map((call) => call.options.entryKey),
    ['files', 'problems'],
    '角标子槽按 rail 顺序逐页求值（keyed 的 entryKey 必须是页 id）',
  )
  for (const call of badgeCalls) {
    assert.equal(call.slot, 'devtools.panel.badge')
    assert.equal(call.owner.paneId, call.options.entryKey, 'owner.paneId 与 entryKey 必须同源，组件才知道自己服务哪一页')
  }

  // ② 内容落在对应按钮里，别的页不受影响。
  const blocks = [...html.matchAll(/<button\b[\s\S]*?<\/button>/g)].map((match) => match[0])
  const byPane = new Map(blocks.map((block) => [attrOf(block, 'data-pane-id'), block]))
  assert.match(byPane.get('problems'), /data-probe-badge="2"/)
  assert.doesNotMatch(byPane.get('files'), /data-probe-badge/)
})

test('★ 票 05 契约：角标是独立 keyed 子槽（inline，避免 <button> 里塞 div）', () => {
  assert.equal(exports_.PANE_BADGE_SLOT, 'devtools.panel.badge')
  // SSR 看不见槽声明（那是 sidebar.right.pane.tab 注册的 children 表），按仓库惯例
  // 对源码补一刀：声明必须是 keyed + session + inline。
  const indexSource = readFileSync(join(packageRoot, 'src/client/index.tsx'), 'utf8')
  assert.match(
    indexSource,
    /\[PANE_BADGE_SLOT\]: \{ kind: 'keyed', scope: 'session', inline: true \}/u,
    '主面板注册必须把角标声明成 keyed/session/inline 子槽（inline 才渲染 span，button 里不能放 div）',
  )
})

test('★ 服务面 selectDevPanelPane：跨 bundle 可让开发面板切换内部页（gutter 打开运行配置前先切到 run）', () => {
  const service = exports_.workbenchService()
  assert.equal(typeof service.selectDevPanelPane, 'function', 'workbenchService 必须暴露切页入口（runs 等兄弟包调用）')
  // 清掉可能残留的同会话请求，再验证请求被登记给开发面板（挂载前消费 / 挂载后订阅生效）。
  exports_.takePendingActivePane('s_service_switch')
  service.selectDevPanelPane('s_service_switch', 'run')
  assert.equal(exports_.takePendingActivePane('s_service_switch'), 'run')
  assert.equal(exports_.readActivePane('s_service_switch'), 'run', '同时写入会话的活动页记忆（面板随后挂载也能读到）')
  stored.delete(exports_.activePaneKey('s_service_switch'))
})
