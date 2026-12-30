// **终端列表默认收起 + 页签条上那颗开关** —— 行为守卫 + 源码守卫。
//
// 用户实拍要求（红框圈的是工作台右侧那块「终端 1」列表）：
//
// > 红框区域要新增一个按钮，默认隐藏。
// > 我说的是新增一个图标，默认隐藏红框区域。
// > （选定）红框那块默认不占地方，页签条右边加一个小图标，点一下才把它展开。
//
// 所以这里要钉住四件事：
//   ① 默认**收起**（老数据升级上来也是收起）；
//   ② 收起时那**整块不渲染** —— 不是 `display:none`；
//   ③ 页签条右侧动作组里有一颗图标，**只在终端视图**出现，切换后**持久化**；
//   ④ 新建终端会自动展开（不然新终端看不见，用户会以为"点了没反应"）。
//
// ①②④ 是行为断言（`layout/state.ts` 是纯模块，DOM 桩里就能跑真结论）；
// ③ 的可观测面在浏览器，按仓库惯例钉在源码上。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { installDom } from './dom.mjs'

const dom = installDom()

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (relative) => readFileSync(join(packageRoot, relative), 'utf8')

const state = read('src/client/layout/state.ts')
const workbench = read('src/client/Workbench.tsx')
const styles = read('src/client/styles.ts')
const locale = read('src/client/locale/index.ts')

const {
  panelStateOf,
  updatePanelState,
  flushPanelState,
  setPanelSession,
  panelSnapshot,
} = await import('../../.scratch/client/client/layout/state.js')

test('★ 终端列表默认收起，且老数据升级上来也是收起', () => {
  // 没有存量 → 默认。
  const fresh = panelStateOf('s-fresh', { height: 260 })
  assert.equal(fresh.termList, false, '默认必须是收起')
  assert.equal(fresh.termWidth, 168, '宽度默认值不能被顺手改掉')

  // 存量里**没有** `termList` 字段（升级前写下的）→ 也是收起。
  dom.stored.set(
    'dsh-devtools:wb:v1:s-legacy',
    JSON.stringify({ open: true, height: 300, tab: 'terminal', terminal: 1, termWidth: 200, maximized: false }),
  )
  const legacy = panelStateOf('s-legacy', { height: 260 })
  assert.equal(legacy.termList, false, '老数据缺字段时必须落到新默认（收起）')
  assert.equal(legacy.termWidth, 200, '老数据的其他字段要照旧读出来')

  // 存过 `true` 的会话要恢复成展开。
  dom.stored.set(
    'dsh-devtools:wb:v1:s-open',
    JSON.stringify({ open: true, height: 300, tab: 'terminal', terminal: 1, termWidth: 200, maximized: false, termList: true }),
  )
  assert.equal(panelStateOf('s-open', { height: 260 }).termList, true, '展开态没恢复')
})

test('★ 切换会落盘（收起/展开都是用户意图，跟着会话走）', () => {
  panelStateOf('s-persist', { height: 260 })
  updatePanelState('s-persist', { termList: true })
  flushPanelState('s-persist')
  const written = JSON.parse(dom.stored.get('dsh-devtools:wb:v1:s-persist'))
  assert.equal(written.termList, true, '切换没写进 localStorage')
  assert.equal(panelSnapshot().panel.termList, true, '快照没跟着换（React 不会重渲染）')

  updatePanelState('s-persist', { termList: false })
  flushPanelState('s-persist')
  assert.equal(JSON.parse(dom.stored.get('dsh-devtools:wb:v1:s-persist')).termList, false, '收起没落盘')
})

test('★ 没有会话时也是收起（别让 undefined 那条分支漏掉字段）', () => {
  setPanelSession(undefined, { height: 260 })
  assert.equal(panelSnapshot().panel.termList, false)
  assert.ok(Number.isFinite(panelSnapshot().panel.termWidth), '宽度也得有值 —— 漏了会写进 DOM 变成 NaNpx')
})

test('★ 收起时整块**不渲染**（不是 display:none）', () => {
  assert.match(workbench, /\{termListOpen \? \(/, '拖动条 + 列表没有按需渲染')
  assert.match(
    workbench,
    /if \(!open \|\| current !== VIEW_TERMINAL \|\| !termListOpen\) return undefined/,
    '拖动条的 effect 没有跟着收起一起关掉 —— 收起后"看不见但能拖"',
  )
  // `display:none` 会让 `termList.current` 指着一个零尺寸盒子，拖动条照样挂得上。
  assert.doesNotMatch(
    workbench,
    /className="dsh-wb-term-list"[^>]*style=\{\{ display/,
    '列表用了 display:none —— 收起必须整块不渲染',
  )
})

test('★ 开关图标：页签条右侧动作组里、只在终端视图出现、有按下态', () => {
  const actions = workbench.slice(workbench.indexOf('dsh-wb-actions'))
  assert.ok(actions.includes('data-wb-term-list-toggle'), '开关不在页签条右侧动作组里')
  // 只在终端视图 —— 列表只属于终端视图，别的视图里给一个点不动的开关是骗人。
  assert.match(actions, /\{current === VIEW_TERMINAL \? \(\s*<button[\s\S]*?data-wb-term-list-toggle/u, '开关没有限制在终端视图里')
  assert.match(actions, /aria-pressed=\{termListOpen\}/, '开关没有可访问的按下态')
  assert.match(workbench, /title=\{termListOpen \? t\('panel\.termList\.hide'\) : t\('panel\.termList\.show'\)\}/, '提示文案没跟着状态变')
  assert.match(styles, /\[data-wb-term-list-toggle\]\[aria-pressed="true"\]/, 'CSS 里没有"开着"的样子')
})

test('★ 新建终端自动展开列表（否则新终端看不见）', () => {
  const start = workbench.indexOf('const newTerminal = useCallback')
  assert.ok(start > 0, '找不到 newTerminal')
  const body = workbench.slice(start, start + 700)
  assert.match(body, /termList: true/, '新建终端没有顺手展开列表 —— 用户会以为"点了没反应"')
})

test('★ 两个语言的文案都在', () => {
  for (const key of ['panel.termList.show', 'panel.termList.hide']) {
    assert.equal(locale.split(`'${key}'`).length - 1, 2, `${key} 不是中英各一条`)
  }
  assert.ok(locale.includes("'panel.termList.show': '展开终端列表'"))
  assert.ok(locale.includes("'panel.termList.hide': '收起终端列表'"))
  assert.ok(locale.includes("'panel.termList.show': 'Show terminal list'"))
  assert.ok(locale.includes("'panel.termList.hide': 'Hide terminal list'"))
})
