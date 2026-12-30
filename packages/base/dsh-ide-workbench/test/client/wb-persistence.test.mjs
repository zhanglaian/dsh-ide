// **底部工作台的状态持久化** + **终端内容身份**（真实缺陷回归）。
//
// 用户实拍两条：
//   1. 「终端老是打不开：missingTerminal」—— 平台按 localStorage 里的
//      contentId→宿主终端绑定去"恢复"，宿主重启后终端没了，它就不新建了，
//      重试也永远好不了。修法：`missingTerminal` → 换内容身份重建（代次 +1）。
//   2. 「刷新重新进入，终端和整个底部不保留状态」—— 实例列表 / 打开的视图 /
//      终端代次都落盘。以前它们只是界面 state：刷新退回 [1] / ['output']，
//      用户开出来的终端 2/3 直接消失。
//
// 这里测的是**纯模块**（`layout/state.ts` + `terminal/identity.ts`），
// 不起 React、不起浏览器 —— 和 `term-list-toggle.test.mjs` 同一套 DOM 桩。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom } from './dom.mjs'

const dom = installDom()

const state = await import('../../.scratch/client/client/layout/state.js')
const identity = await import('../../.scratch/client/client/terminal/identity.js')

const DEFAULTS = { height: 260 }
const KEY = (sessionId) => `dsh-devtools:wb:v1:${sessionId}`

test('★ 默认状态：一个「终端 1」+「输出」+ 没有代次', () => {
  const panel = state.panelStateOf('wb-default', DEFAULTS)
  assert.deepEqual(panel.terminals, [1])
  assert.deepEqual(panel.panes, ['output'])
  assert.deepEqual(panel.terminalEpochs, {})
})

test('★ 终端实例列表 / 打开的面板 / 代次都落盘并能读回（刷新后原样回来）', () => {
  state.panelStateOf('wb-persist', DEFAULTS)
  state.updatePanelState('wb-persist', {
    terminals: [1, 2, 3],
    panes: ['output', 'run', 'services'],
    terminalEpochs: { '1': 2, '2': 1 },
    terminal: 2,
    tab: 'pane:run',
  })
  state.flushPanelState('wb-persist')
  const written = JSON.parse(dom.stored.get(KEY('wb-persist')))
  assert.deepEqual(written.terminals, [1, 2, 3], '实例列表没写进去 —— 刷新后终端 2/3 会消失')
  assert.deepEqual(written.panes, ['output', 'run', 'services'], '打开的视图没写进去')
  assert.deepEqual(written.terminalEpochs, { '1': 2, '2': 1 }, '代次没写进去 —— 刷新后又撞 missingTerminal')
})

test('★ 老数据（没有新字段）升级：保留旧字段，新字段落到默认', () => {
  dom.stored.set(
    KEY('wb-legacy'),
    JSON.stringify({
      open: true,
      height: 300,
      tab: 'terminal',
      terminal: 2,
      termWidth: 200,
      maximized: false,
      termList: true,
    }),
  )
  const panel = state.panelStateOf('wb-legacy', DEFAULTS)
  assert.equal(panel.height, 300)
  assert.equal(panel.terminal, 2)
  assert.equal(panel.termList, true)
  assert.deepEqual(panel.terminals, [1], '缺字段 → 只有终端 1（terminal=2 由 currentTerminal 兜底）')
  assert.deepEqual(panel.panes, ['output'])
  assert.deepEqual(panel.terminalEpochs, {})
})

test('★ 脏数据要收干净（实例序号去重升序、视图去重、代次只认正数键）', () => {
  dom.stored.set(
    KEY('wb-dirty'),
    JSON.stringify({
      terminals: [3, 1, 3, 0, -2, 'x', 2.5, 2],
      panes: ['run', '', 'run', 42, 'output'],
      terminalEpochs: { '1': 2, '2': -1, x: 3, '3': 1.5, '4': 7 },
    }),
  )
  const panel = state.panelStateOf('wb-dirty', DEFAULTS)
  assert.deepEqual(panel.terminals, [1, 2, 3], '只留正整数、去重、升序')
  assert.deepEqual(panel.panes, ['run', 'output'], '只留非空字符串并去重')
  assert.deepEqual(panel.terminalEpochs, { '1': 2, '4': 7 }, '丢掉非法键/负值/小数')
})

test('★ 空数组/空对象字段退回默认（不能把页签条和面板变成空的）', () => {
  dom.stored.set(KEY('wb-empty'), JSON.stringify({ terminals: [], panes: [], terminalEpochs: {} }))
  const panel = state.panelStateOf('wb-empty', DEFAULTS)
  assert.deepEqual(panel.terminals, [1])
  assert.deepEqual(panel.panes, ['output'])
})

test('★ 内容身份：代次 0 沿用历史拼写，代次变了才换身份', () => {
  assert.equal(identity.terminalContentId(1, {}), 'devtools-workbench:terminal:1')
  assert.equal(identity.terminalContentId(2, { '1': 3 }), 'devtools-workbench:terminal:2')
  assert.equal(identity.terminalContentId(1, { '1': 3 }), 'devtools-workbench:terminal:1#3')
  // 同一个代次多次求值必须稳定（否则每次渲染都会重挂终端）。
  assert.equal(identity.terminalContentId(1, { '1': 3 }), identity.terminalContentId(1, { '1': 3 }))
  // 代次变了就一定是**另一条**身份（平台据此新建终端，而不是恢复旧绑定）。
  assert.notEqual(identity.terminalContentId(1, { '1': 3 }), identity.terminalContentId(1, { '1': 4 }))
})

test('★ 代次持久化：重建之后刷新，内容身份仍是新的（否则又退回 missingTerminal）', () => {
  state.panelStateOf('wb-rebuild', DEFAULTS)
  state.updatePanelState('wb-rebuild', { terminalEpochs: { '1': 1 } })
  state.flushPanelState('wb-rebuild')
  // 新页面 = 新一次读盘（换一个 key 绕开内存缓存不够真实，这里直接看落盘内容）。
  const written = JSON.parse(dom.stored.get(KEY('wb-rebuild')))
  assert.equal(written.terminalEpochs['1'], 1)
  assert.equal(identity.terminalContentId(1, written.terminalEpochs), 'devtools-workbench:terminal:1#1')
})
