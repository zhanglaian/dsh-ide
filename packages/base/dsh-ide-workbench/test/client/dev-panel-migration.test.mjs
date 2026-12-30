// **开发面板 · 旧右栏页签迁移**（票 04 / D-B2-1）。
//
// 迁移分两层，都在这里取证：
//
//   1. **planner（纯函数）**：输入 = 当前会话运行时的 `openTabs` 只读清单
//      （`{ tabId, kind }`）+ `availablePanes`；输出 = 公开动作计划
//      `{ closeTabIds, openPanelTab, activePane }`。
//      —— 输入不再是平台私键里的 saved layout（B1 那个方案会逼我们写私键，D2 禁止）。
//   2. **executor（公开导航面）**：只调 `close` / `openTab` / `focus`，不知道
//      localStorage、不知道 Controller。这里用假 sidebar 记录动作顺序。
//
// 覆盖的等价语义（对照 B1 的 saved-layout planner）：
//   · 旧 kind 映射受 availablePanes 门控（没贡献的页原样保留，不吞入口）；
//   · 已退役的 devtools-* kind 关掉（否则是孤儿页签文案）；
//   · terminal / guide / browser 原样保留；
//   · 迁移后第二次跑是空计划（幂等）；
//   · 确定性 active page 映射（git→git、dev→run）。
//
// ★ 读的是 **bundle 产物**，与仓库里其它 bundle 测试同构。
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const require_ = createRequire(import.meta.url)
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
    return {}
  }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(loaded !== undefined, 'bundle 没有调用 __ModuleLoader__.load')
  return loaded.factory(stubRequire)
}

const exports_ = loadBundle()

/** 04 批次的可用页集合（只有文件 + Git —— 用来钉 availablePanes 门控语义）。 */
const PANES_04 = new Set(['files', 'git'])
/** 06 之后（文件 + Git + 运行都可迁；与 `PANEL_AVAILABLE_PANES` 一致）。 */
const PANES_ALL = new Set(['files', 'git', 'run'])

/**
 * 造一条打开中的页签。
 *
 * @param {string} tabId - 页签 id。
 * @param {string} kind - kind。
 * @returns 记录。
 */
function tab(tabId, kind, sessionId = 's1') {
  return { tabId, kind, sessionId, contentId: `sidebar://${kind}` }
}

/**
 * 跑 planner。
 *
 * @param {Array<object>} tabs - openTabs 快照。
 * @param {ReadonlySet<string>} [availablePanes] - 可用页集合。
 * @param {string} [panelKind] - 面板 kind。
 * @returns 计划。
 */
function plan(tabs, availablePanes = PANES_04, panelKind = 'devtools-panel', sessionId = 's1') {
  return exports_.planTabMigration(sessionId, tabs, { availablePanes, panelKind })
}

test('bundle 导出了 planner 与 executor（供本测试驱动）', () => {
  assert.equal(typeof exports_.planTabMigration, 'function')
  assert.equal(typeof exports_.applyPanelMigration, 'function')
})

test('★ 04 口径（{files,git}）：旧 Git 页签 → 关掉 + 打开面板 + 激活 Git 页', () => {
  const result = plan([tab('tabGit', 'devtools-git')])
  assert.deepEqual(result.closeTabIds, ['tabGit'])
  assert.equal(result.openPanelTab, true, '面板页签不存在时要 openTab(devtools-panel)')
  assert.equal(result.activePane, 'git', '确定性映射 git→git')
  assert.equal(result.focusTabId, undefined)
})

test('★ 04 口径：旧「开发/运行」页签原样保留（运行页 05 只搬 UI，不迁旧页签）', () => {
  const result = plan([tab('tabDev', 'devtools-dev')])
  assert.deepEqual(result.closeTabIds, [], 'availablePanes 没有 run → 一条都不能吞')
  assert.equal(result.openPanelTab, false)
  assert.equal(result.activePane, undefined, '不能把 activePane 指向还没迁移的页')
})

test('★ 06 口径：旧「开发」页签单独存在时也收敛（关旧页签 + 打开面板 + 激活运行页）', () => {
  const result = plan([tab('tabDev', 'devtools-dev')], PANES_ALL)
  assert.deepEqual(result.closeTabIds, ['tabDev'], '旧 devtools-dev 必须被收进面板（票 06 退役）')
  assert.equal(result.openPanelTab, true)
  assert.equal(result.activePane, 'run', '确定性映射 dev→run')
})

test('★ 06 口径：面板已存在时收掉旧「开发」页签并 focus 面板', () => {
  const result = plan([tab('tabPanel', 'devtools-panel'), tab('tabDev', 'devtools-dev')], PANES_ALL)
  assert.deepEqual(result.closeTabIds, ['tabDev'])
  assert.equal(result.openPanelTab, false)
  assert.equal(result.focusTabId, 'tabPanel')
  assert.equal(result.activePane, 'run')
})

test('★ 06 口径（{files,git,run}）：Git + 开发都收敛，active 映射 dev→run（优先级 run > git）', () => {
  const result = plan([tab('tabGit', 'devtools-git'), tab('tabDev', 'devtools-dev')], PANES_ALL)
  assert.deepEqual(result.closeTabIds, ['tabGit', 'tabDev'])
  assert.equal(result.openPanelTab, true)
  assert.equal(result.activePane, 'run', '确定性映射：旧「开发」= 运行页优先')
})

test('★ 面板页签已存在：不再 open，只关旧页签 + focus 已有面板（避免第二个面板页签）', () => {
  const result = plan([tab('tabPanel', 'devtools-panel'), tab('tabGit', 'devtools-git')])
  assert.deepEqual(result.closeTabIds, ['tabGit'])
  assert.equal(result.openPanelTab, false, '面板已开时再 openTab 会多一个页签')
  assert.equal(result.focusTabId, 'tabPanel')
  assert.equal(result.activePane, 'git')
})

test('★ 平台内置 files 页签：不是迁移对象，原样保留（它的 kind 不再归我们）', () => {
  // 平台「文件」页签和旧 Git 页签同时开着：只关 Git，文件入口必须留着。
  const result = plan([tab('tabFiles', 'files'), tab('tabGit', 'devtools-git')])
  assert.deepEqual(result.closeTabIds, ['tabGit'], '不能把 DSH 自带的「文件」页签关掉')
  assert.equal(result.openPanelTab, true)
  assert.equal(result.activePane, 'git')
})

test('★ 平台内置 files 页签单独存在：一个动作都没有', () => {
  const result = plan([tab('tabFiles', 'files')])
  assert.deepEqual(result.closeTabIds, [])
  assert.equal(result.openPanelTab, false)
  assert.equal(result.activePane, undefined)
})

test('★ 已退役的 devtools-* kind 关掉（否则就是「这类内容还没有可用的查看方式」）', () => {
  const result = plan([tab('tabScan', 'devtools-scan'), tab('tabRuns', 'devtools-runs')])
  assert.deepEqual(result.closeTabIds, ['tabScan', 'tabRuns'])
  assert.equal(result.activePane, undefined, '退役页签没有对应的新页')
})

test('★ terminal / guide / browser / 未知平台 kind 原样保留', () => {
  const tabs = [tab('t1', 'terminal'), tab('t2', 'guide'), tab('t3', 'browser'), tab('t4', 'some-plugin-kind')]
  const result = plan(tabs)
  assert.deepEqual(result.closeTabIds, [], '平台/第三方页签不属于我们，不能被迁移吞掉')
  assert.equal(result.openPanelTab, false)
})

test('★ 幂等：迁移后再跑一次是空计划（订阅 openTabs 不会自己打转）', () => {
  const first = plan([tab('tabGit', 'devtools-git')])
  assert.equal(first.closeTabIds.length, 1)
  // 执行后的状态：旧页签没了、面板页签在
  const after = plan([tab('tabPanel', 'devtools-panel')])
  assert.deepEqual(after, { closeTabIds: [], openPanelTab: false })
})

test('★ executor：动作顺序 = 请求 active pane → 关旧页签 → 开面板；只走公开面', () => {
  const actions = []
  const active = []
  const sidebar = {
    openTab: (kind) => actions.push(`open:${kind}`),
    close: (tabId) => actions.push(`close:${tabId}`),
    focus: (tabId) => actions.push(`focus:${tabId}`),
  }
  exports_.applyPanelMigration(sidebar, plan([tab('tabGit', 'devtools-git')]), {
    onActivePane: (paneId) => active.push(paneId),
  })
  assert.deepEqual(active, ['git'], 'active pane 写进我们自己的 store（不是平台私键）')
  assert.deepEqual(actions, ['close:tabGit', 'open:devtools-panel'], '先关旧页签再开面板（不留中间孤儿帧）')
})

test('executor：面板已存在时 focus 而不是再 open', () => {
  const actions = []
  exports_.applyPanelMigration(
    { openTab: (kind) => actions.push(`open:${kind}`), close: (id) => actions.push(`close:${id}`), focus: (id) => actions.push(`focus:${id}`) },
    plan([tab('tabPanel', 'devtools-panel'), tab('tabGit', 'devtools-git')]),
  )
  assert.deepEqual(actions, ['close:tabGit', 'focus:tabPanel'])
})

test('executor：空计划什么也不做（幂等、不闪）', () => {
  const actions = []
  exports_.applyPanelMigration(
    { openTab: (kind) => actions.push(kind), close: (id) => actions.push(id), focus: (id) => actions.push(id) },
    plan([tab('tabPanel', 'devtools-panel')]),
  )
  assert.deepEqual(actions, [])
})

test('★★ 多会话：只迁**当前挂载会话**的页签（别的会话的面板不能影响本会话决策）', () => {
  // 评审用例：tabs=[A.aGit, B.bGit, B.bPanel(devtools-panel)]，当前会话 A。
  const tabs = [
    tab('aGit', 'devtools-git', 'A'),
    tab('bGit', 'devtools-git', 'B'),
    tab('bPanel', 'devtools-panel', 'B'),
  ]
  const result = exports_.planTabMigration('A', tabs, { availablePanes: PANES_04 })
  assert.deepEqual(result.closeTabIds, ['aGit'], '只能关当前会话的旧页签（别的会话 tabId 传 close 是 no-op）')
  assert.equal(result.openPanelTab, true, 'B 有面板 ≠ A 有面板；A 必须 open 自己的面板')
  assert.equal(result.activePane, 'git')
  assert.equal(result.focusTabId, undefined, '不能 focus 别的会话的面板页签')
})

test('★ 多会话：当前会话已经有面板时只迁自己的旧页签、focus 自己的面板', () => {
  const tabs = [
    tab('aPanel', 'devtools-panel', 'A'),
    tab('aGit', 'devtools-git', 'A'),
    tab('bGit', 'devtools-git', 'B'),
  ]
  const result = exports_.planTabMigration('A', tabs, { availablePanes: PANES_04 })
  assert.deepEqual(result.closeTabIds, ['aGit'])
  assert.equal(result.openPanelTab, false)
  assert.equal(result.focusTabId, 'aPanel')
  assert.equal(result.activePane, 'git')
})

test('★ 多会话：别的会话的已退役 kind 不会被当前会话的迁移关掉', () => {
  const tabs = [tab('aTerm', 'terminal', 'A'), tab('bScan', 'devtools-scan', 'B')]
  const result = exports_.planTabMigration('A', tabs, { availablePanes: PANES_04 })
  assert.deepEqual(result.closeTabIds, [], '别的会话的退役页签由它自己激活时再收敛')
  assert.equal(result.openPanelTab, false)
})

test('★ 非法/空输入 → 空计划（不抛、不猜）', () => {
  const empty = { closeTabIds: [], openPanelTab: false }
  assert.deepEqual(exports_.planTabMigration('', [tab('aGit', 'devtools-git', 'A')], { availablePanes: PANES_04 }), empty)
  assert.deepEqual(exports_.planTabMigration('A', [], { availablePanes: PANES_04 }), empty)
  assert.deepEqual(exports_.planTabMigration('A', null, { availablePanes: PANES_04 }), empty)
  assert.deepEqual(exports_.planTabMigration('A', undefined, { availablePanes: PANES_04 }), empty)
  // 形状不认识（没有 sessionId 的旧记录）按"不属于当前会话"处理 —— 不误关。
  assert.deepEqual(exports_.planTabMigration('A', [{ tabId: 'x', kind: 'devtools-git' }], { availablePanes: PANES_04 }), empty)
})

test('06 的 availablePanes 常量 = {files, git, run}（三个页都可迁）', () => {
  const panes = exports_.PANEL_AVAILABLE_PANES
  assert.deepEqual([...panes].sort(), ['files', 'git', 'run'])
})
