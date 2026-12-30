// **对话区文件编辑器组**的回归 —— 用户点名要的 VSCode 预览编辑器语义。
//
// 结构（第二版，用户否掉了第一版"一个文件一个平台页签"）：
//
//   ┌ [对话] [轨迹] [文件 ✕] ────────────┐  ← 平台页签条，本插件只注册**一个**
//   │ [a.ts ✕][b.ts ✕]                  │  ← 组内部的编辑器页签条
//   └────────────────────────────────────┘
//
// 规则（VSCode 的 "Preview Editor"）：
//   · 单击文件 → 用**预览页签**打开，标题斜体；
//   · 编辑器组里**只保留一个**预览页签，所以再单击别的文件就替换它；
//   · 双击 → 直接固定为新页签（固定页签可以有任意多个）；
//   · 在预览页签里一编辑 → 自动固定（否则下一次单击会把未保存的改动换掉）；
//   · 关掉组里最后一个文件 → `文件` 页签自己消失（注销）。
//
// 为什么这些规则要有测试：它们全是**状态机**行为，而且失败方式是"看起来没事"——
// 比如预览槽忘了清，组里就会同时出现两个预览页签，用户下次单击时不知道哪个会被替换。
//
// 被测代码是 `tsc` 编译到 `.scratch/client/` 的产物（见 package.json 的 test 脚本）——
// 这样测的是**真实源码**，不是另抄一份逻辑。
import assert from 'node:assert/strict'
import test from 'node:test'
import { installDom, fakeStrip } from './dom.mjs'

const { dom } = installDom()
const store = await import('../../.scratch/client/client/tabs/store.js')

/** 组页签的标题（和 `locale` 里 `view.files` 一致）。 */
const GROUP_LABEL = '文件'

/** 每个用例一份新的假平台。 */
let live
let register

/**
 * 造一个记录注册的假平台。
 *
 * ⚠️ `options.label` 是**函数**（thunk）：注册表每次投影都重跑它，这样语言切换
 * 和文件改名都能跟上。断言里要现调一次。
 */
function makeRegister() {
  live = new Map()
  return (options) => {
    live.set(options.id, typeof options.label === 'function' ? options.label() : options.label)
    return () => {
      live.delete(options.id)
    }
  }
}

/** 重置到干净状态（`unmountFileTabs` 会清掉所有会话的注册与记录）。 */
function reset() {
  store.unmountFileTabs()
  // 页签布局现在会落盘（刷新后恢复）；用例之间复用 `sess-a`，不清理会互相灌入。
  for (const key of [...dom.stored.keys()]) {
    if (key.startsWith('dsh-devtools:files:tabs:v1:')) dom.stored.delete(key)
  }
  register = makeRegister()
  store.mountFileTabs(register)
  store.provideGroupView({ label: GROUP_LABEL, component: () => null })
  dom.strip = undefined
}

/** 一个文件目标。 */
const file = (path, sessionId = 'sess-a') => ({ sessionId, path, root: '/w' })

test.beforeEach(() => {
  reset()
})

test('★ 平台那边只注册**一个**页签：文件是编辑器组里的页签，不是平台页签', () => {
  store.openFile(file('a.ts'), 'single')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('c.ts'), 'single')
  assert.deepEqual([...live.keys()], [store.FILES_VIEW_ID], '★ 平台页签永远只有一个（编辑器组）')
  assert.equal(live.get(store.FILES_VIEW_ID), GROUP_LABEL, '组页签的标题是「文件」，不是文件名')
})

test('★ 单击：只保留一个预览页签，第二次单击**替换**它', () => {
  store.openFile(file('a.ts'), 'single')
  assert.equal(store.fileTabsState().preview?.target.path, 'a.ts')
  assert.equal(store.fileTabsState().preview?.kind, 'preview')
  assert.equal(store.fileTabsState().activeId, 'preview', '刚打开的预览页签应该是激活的')

  store.openFile(file('b.ts'), 'single')
  const state = store.fileTabsState()
  assert.equal(state.preview?.target.path, 'b.ts', '★ 预览槽只能有一个 —— 单击第二个文件必须替换它')
  assert.equal(state.pinned.length, 0, '单击不该产生固定页签')
})

test('★ 双击：固定为新页签，且不占用预览槽', () => {
  store.openFile(file('a.ts'), 'single')
  store.openFile(file('b.ts'), 'pin')
  const state = store.fileTabsState()
  assert.equal(state.pinned.length, 1)
  assert.equal(state.pinned[0].target.path, 'b.ts')
  assert.equal(state.pinned[0].kind, 'pinned')
  assert.equal(state.preview?.target.path, 'a.ts', '双击不该动预览槽')

  store.openFile(file('c.ts'), 'single')
  const after = store.fileTabsState()
  assert.equal(after.pinned.length, 1)
  assert.equal(after.pinned[0].target.path, 'b.ts')
  assert.equal(after.preview?.target.path, 'c.ts')
})

test('★ 双击正在预览的那个文件 = 原地升级，不新开一个', () => {
  store.openFile(file('a.ts'), 'single')
  store.openFile(file('a.ts'), 'pin')
  const state = store.fileTabsState()
  assert.equal(state.pinned.length, 1, '应该只有一个固定页签（原地升级）')
  assert.equal(state.pinned[0].target.path, 'a.ts')
  assert.equal(state.preview, undefined, '升级之后预览槽必须空出来 —— 否则组里会有两个 a.ts')
  assert.equal(state.activeId, state.pinned[0].id, '升级后激活的应该是那个固定页签')
})

test('★ 在预览页签里编辑 → 自动固定（否则下一次单击会吞掉未保存的改动）', () => {
  store.openFile(file('draft.md'), 'single')
  assert.equal(store.fileTabsState().preview?.target.path, 'draft.md')
  assert.equal(store.pinPreview('sess-a', 'draft.md'), true)
  const state = store.fileTabsState()
  assert.equal(state.pinned.length, 1)
  assert.equal(state.pinned[0].target.path, 'draft.md')
  assert.equal(state.preview, undefined)
  // 已经固定了再 pin 一次：**没有预览槽可固定**，所以返回 false；
  // 而且不该凭空长出第二个页签。
  assert.equal(store.pinPreview('sess-a', 'draft.md'), false, '固定之后预览槽是空的，没什么可固定')
  assert.equal(store.fileTabsState().pinned.length, 1)
})

test('重复打开同一个固定页签只激活它，不会长出第二个', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('a.ts'), 'pin')
  const state = store.fileTabsState()
  assert.deepEqual(
    state.pinned.map((tab) => tab.target.path),
    // ★ 新开的排最前（用户："新打开的文件要放在前面"）。
    //   但**重复打开**只是激活已有页签，不重新排序 —— 那不是一个新页签，
    //   位置乱跳反而找不到（VSCode 也不重排）。
    ['b.ts', 'a.ts'],
    '新开的排最前；重复打开不新增也不重排',
  )
  assert.equal(
    state.activeId,
    state.pinned.find((tab) => tab.target.path === 'a.ts')?.id,
    '重复打开应该激活已有的那个（不重排，位置不变）',
  )
})

test('★ 关闭组里的页签；关掉最后一个 → `文件` 页签自己消失', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('c.ts'), 'single')
  assert.equal(live.size, 1, '不管组里几个文件，平台页签都只有一个')

  const bId = store.tabIdOf({ ...file('b.ts'), seq: 0 }, 'pinned')
  store.closeTab(bId)
  assert.deepEqual(
    store.fileTabsState().pinned.map((tab) => tab.target.path),
    ['a.ts'],
  )

  store.closeOthers(store.tabIdOf({ ...file('a.ts'), seq: 0 }, 'pinned'))
  const afterOthers = store.fileTabsState()
  assert.equal(afterOthers.pinned.length, 1)
  assert.equal(afterOthers.preview, undefined, 'closeOthers 应该连预览槽一起关掉')
  assert.equal(live.size, 1, '组里还有文件，`文件` 页签要在')

  store.closeAllTabs()
  const empty = store.fileTabsState()
  assert.equal(empty.pinned.length, 0)
  assert.equal(empty.preview, undefined)
  assert.equal(live.size, 0, '★ 组空了 —— `文件` 页签必须注销，否则会留一个空白的编辑器组')
})

test('★ 页签集按会话隔离：切走时组页签跟着消失，切回来时记录还在', () => {
  store.openFile(file('a.ts', 'sess-a'), 'pin')
  assert.equal(live.size, 1)

  store.setActiveSession('sess-b')
  assert.equal(live.size, 0, '★ sess-b 里没开过文件，`文件` 页签不该出现在它的内容区')

  store.openFile(file('b.ts', 'sess-b'), 'single')
  assert.equal(live.size, 1)
  assert.equal(store.fileTabsState().preview?.target.path, 'b.ts')

  // 切回来：a.ts 的固定页签还在（记录留着）。
  store.setActiveSession('sess-a')
  assert.deepEqual(
    store.fileTabsState().pinned.map((tab) => tab.target.path),
    ['a.ts'],
    '切回原会话时页签要恢复',
  )
  assert.equal(
    store.fileTabsState().activeId,
    store.fileTabsState().pinned[0].id,
    '★ 切回来还要恢复**这个会话自己的**激活页签（否则页签都在、一个都不选中、正文空白）',
  )
  assert.equal(live.size, 1)
})

test('★★ 从别的会话切回来：恢复该会话最后激活的页签（真机症状：文件页签没有选中）', () => {
  store.openFile(file('a.ts', 'sess-a'), 'pin')
  store.openFile(file('b.ts', 'sess-a'), 'pin')
  const activeA = store.fileTabsState().activeId

  // 切到另一个工作区（会话）并开一个文件。
  store.setActiveSession('sess-b')
  store.openFile(file('c.ts', 'sess-b'), 'pin')
  const activeB = store.fileTabsState().activeId

  // 切回 A：激活的必须还是 A 里最后看的那个，而不是“什么都没有”。
  store.setActiveSession('sess-a')
  assert.equal(store.fileTabsState().activeId, activeA, '切回来不能丢掉 A 的激活页签')
  assert.equal(store.fileTabsState().preview, undefined)
  assert.equal(store.fileTabsState().focus, 0)

  // 再切回 B：B 的激活项同样在。
  store.setActiveSession('sess-b')
  assert.equal(store.fileTabsState().activeId, activeB, '两边各记各的，不能互相串')
})

test('★ 激活的是预览页签时，切回来也要选中预览页签（不是固定页签）', () => {
  store.openFile(file('draft.md', 'sess-a'), 'single')
  store.openFile(file('A.java', 'sess-a'), 'pin')
  const aId = store.fileTabsState().pinned[0].id
  // 回到预览页签（用户点了一下它）。
  store.selectTab('preview')
  assert.equal(store.fileTabsState().activeId, 'preview')

  store.setActiveSession('sess-b')
  store.setActiveSession('sess-a')
  assert.equal(store.fileTabsState().activeId, 'preview', '预览页签也是“用户正在看的文件”')
  assert.notEqual(store.fileTabsState().activeId, aId)
})

test('★ 分栏与焦点也按会话恢复（A 右栏看 a.ts，切回来还是分栏）', () => {
  store.openFile(file('a.ts', 'sess-a'), 'pin')
  store.openFile(file('b.ts', 'sess-a'), 'pin')
  const aId = store.fileTabsState().pinned.find((tab) => tab.target.path === 'a.ts').id
  const bId = store.fileTabsState().pinned.find((tab) => tab.target.path === 'b.ts').id
  store.toggleSplit(aId)
  assert.equal(store.fileTabsState().secondaryId, aId)
  assert.equal(store.fileTabsState().focus, 1)
  assert.equal(store.fileTabsState().activeId, bId)

  store.setActiveSession('sess-b')
  store.openFile(file('c.ts', 'sess-b'), 'pin')
  store.setActiveSession('sess-a')

  const state = store.fileTabsState()
  assert.equal(state.activeId, bId, '左栏激活页签要恢复')
  assert.equal(state.secondaryId, aId, '右栏页签要恢复')
  assert.equal(state.focus, 1, '焦点在右栏 —— 下一个打开的文件该进右栏')
})

test('★ 切走再切回来之后刷新：落盘的 activeId 没被切换覆盖掉（刷新也能恢复）', () => {
  store.openFile(file('a.ts', 'sess-a'), 'pin')
  store.openFile(file('b.ts', 'sess-a'), 'pin')
  const active = store.fileTabsState().activeId

  store.setActiveSession('sess-b')
  store.openFile(file('c.ts', 'sess-b'), 'pin')
  store.setActiveSession('sess-a')

  // 模拟刷新：内存清空、重新挂载，只留 localStorage 里的布局。
  store.unmountFileTabs()
  register = makeRegister()
  store.mountFileTabs(register)
  store.provideGroupView({ label: GROUP_LABEL, component: () => null })
  store.setActiveSession('sess-a')

  assert.equal(store.fileTabsState().activeId, active, '切换过程不能把已落盘的 activeId 抹掉')
  assert.deepEqual(
    store.fileTabsState().pinned.map((tab) => tab.target.path),
    ['b.ts', 'a.ts'],
    '页签顺序也要原样回来',
  )
})

test('空白会话（没有页签条）→ stripAvailable=false，面板据此走内联视图', () => {
  store.setActiveSession('sess-blank')
  assert.equal(store.fileTabsState().stripAvailable, false)
  const { strip } = fakeStrip([])
  dom.strip = strip
  store.probeStrip()
  assert.equal(store.fileTabsState().stripAvailable, true)
})

test('★ 会话数有上限：内存 LRU 与持久化都封顶，被淘汰的旧会话回切是空的', () => {
  for (let index = 0; index < 40; index += 1) {
    store.openFile(file('x.ts', `sess-${String(index)}`), 'pin')
  }
  const keys = [...dom.stored.keys()].filter((key) => key.startsWith('dsh-devtools:files:tabs:v1:'))
  assert.ok(keys.length <= 32, `持久化布局超过上限（${String(keys.length)} > 32）—— 会把 localStorage 塞满`)
  // 最近那个会话必须还在（内存 + 磁盘）。
  store.setActiveSession('sess-39')
  assert.equal(store.fileTabsState().pinned.length, 1, '最近的会话必须还在')
  // 最早那个已被淘汰：内存没有、磁盘也没有（否则键会无限增长）。
  store.setActiveSession('sess-0')
  assert.equal(store.fileTabsState().pinned.length, 0, '最早那个会话应该已经被淘汰')
})

test('标签名用文件名（不是整条路径），固定页签的内部 id 里带会话', () => {
  const target = { ...file('src/deep/a.ts'), seq: 1 }
  assert.equal(store.labelOf(target), 'a.ts')
  const id = store.tabIdOf(target, 'pinned')
  assert.match(id, /^pin:/)
  assert.ok(id.includes(encodeURIComponent('sess-a')), '内部 id 必须带会话 —— 两个会话可以打开同一个文件')
  assert.ok(id.includes(encodeURIComponent('src/deep/a.ts')))
  assert.equal(store.tabIdOf(target, 'preview'), 'preview', '预览槽的内部 id 是固定的')
})

test('activateTab 点的是**组页签**（按标题匹配），已经选中时不重复点', () => {
  const { strip, clicked } = fakeStrip([{ label: GROUP_LABEL, selected: false }])
  dom.strip = strip

  store.openFile(file('b.ts'), 'single')
  assert.deepEqual(clicked, [GROUP_LABEL], 'openFile 应该激活「文件」组页签')

  clicked.length = 0
  assert.equal(store.activateTab(), true)
  assert.deepEqual(clicked, [], '已经选中时不该重复点击')
})

test('activateOpenTab 激活已有页签，并把内容区从对话等视图切回编辑器组', () => {
  store.openFile(file('a.ts'), 'pin')
  const id = store.fileTabsState().pinned[0].id
  // 模拟用户正在看「对话」：编辑器组页签存在但未选中。
  const { strip, clicked } = fakeStrip([
    { label: '对话', selected: true },
    { label: GROUP_LABEL, selected: false },
  ])
  dom.strip = strip

  assert.equal(store.activateOpenTab('sess-a', id), true)
  assert.equal(store.fileTabsState().activeId, id, '已有页签应成为激活页签')
  assert.deepEqual(clicked, [GROUP_LABEL], '必须切回编辑器组视图，不能只改 store 里的 activeId')
})

test('★ 组页签的标题跟着 locale 走（不是写死的字符串）', () => {
  store.provideGroupView({ label: 'Files', component: () => null })
  store.openFile(file('a.ts'), 'single')
  assert.equal(live.get(store.FILES_VIEW_ID), 'Files')
})

test('★ 关掉**当前激活**的页签时，有人接替（否则正文有文件、却没有任何页签高亮）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('c.ts'), 'single')
  // 屏幕上的顺序（新→旧）：[预览 c.ts][固定 b.ts][固定 a.ts]
  const state = store.fileTabsState()
  const preview = state.preview
  const idOf = (path) => store.tabIdOf({ ...file(path), seq: 0 }, 'pinned')
  assert.equal(state.activeId, preview.id, '刚打开的是预览页签')
  assert.deepEqual(
    state.pinned.map((tab) => tab.target.path),
    ['b.ts', 'a.ts'],
    '固定页签新→旧',
  )

  // 关掉激活中的预览页签（它排最前）→ 接替成**右边**那个（b.ts）。
  store.closeTab(preview.id)
  assert.equal(store.fileTabsState().activeId, idOf('b.ts'), '应该激活右边那个固定页签')

  // 再关掉激活中的 b.ts（右边还剩 a.ts）→ 接替成 a.ts。
  store.closeTab(idOf('b.ts'))
  assert.equal(store.fileTabsState().activeId, idOf('a.ts'))

  // 关掉最后一个 → 没有激活项，也没有页签了。
  store.closeTab(idOf('a.ts'))
  assert.equal(store.fileTabsState().activeId, undefined)
  assert.equal(live.size, 0, '组空了，平台页签也要摘掉')
})

test('关掉**不是激活**的页签时，激活项不动', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  const state = store.fileTabsState()
  const [a, b] = state.pinned
  store.selectTab(b.id)
  store.closeTab(a.id)
  assert.equal(store.fileTabsState().activeId, b.id, '关别人不该把当前看的文件换掉')
})

test('selectTab：组内切换只改 activeId，不动平台的选中态', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  // 新→旧：[b.ts][a.ts]
  const state = store.fileTabsState()
  const aTab = state.pinned[1]
  store.selectTab(aTab.id)
  assert.equal(store.fileTabsState().activeId, aTab.id)
  assert.equal(store.currentTarget()?.path, 'a.ts')
  assert.deepEqual([...live.keys()], [store.FILES_VIEW_ID], '平台那边始终只有一个页签')
})

test('★ 新打开的文件排在最前面（用户："新打开的文件要放在前面"）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('c.ts'), 'pin')
  assert.deepEqual(
    store.fileTabsState().pinned.map((tab) => tab.target.path),
    ['c.ts', 'b.ts', 'a.ts'],
  )
  // 预览页签也在最前：单击进预览 → 它排第 0，下一个单击**就地替换**它（位置不动）。
  const order = () => {
    const state = store.fileTabsState()
    return [state.preview, ...state.pinned].filter((tab) => tab !== undefined).map((tab) => tab.target.path)
  }
  store.openFile(file('d.ts'), 'single')
  assert.deepEqual(order(), ['d.ts', 'c.ts', 'b.ts', 'a.ts'])
  store.openFile(file('e.ts'), 'single')
  assert.deepEqual(order(), ['e.ts', 'c.ts', 'b.ts', 'a.ts'], '预览页签就地替换，位置固定在开头')
})

test('★ pinPreview **不动** seq —— 否则首次编辑会把编辑器整个重挂（焦点/光标/撤销全丢）', () => {
  /*
   * 这是用户报的"文件不能编辑"的真正原因：
   *   `onFirstChange`（用户敲下**第一个字符**）→ `pinPreview` → 以前这里 `seq++`
   *   → `FileViewer` 的 React `key` 变了 → CodeMirror 被销毁重建。
   *
   * 实测（headless Chrome 打标记）：`.cm-content` 节点在首改后从 SAME 变成 REPLACED。
   */
  store.openFile(file('draft.md'), 'single')
  const before = store.fileTabsState().preview.target
  assert.equal(store.pinPreview('sess-a', 'draft.md'), true)
  const after = store.fileTabsState().pinned[0].target
  assert.equal(after.seq, before.seq, '★ 固定不是"重新打开"，seq 必须保持不变')
  assert.equal(after, before, '最好是同一个对象 —— 视图 key 就完全不会变')
})

test('重新打开同一个文件**要**换 seq（那才是真的重挂）', () => {
  store.openFile(file('a.ts'), 'pin')
  const first = store.fileTabsState().pinned[0].target.seq
  store.openFile(file('a.ts'), 'pin')
  assert.notEqual(store.fileTabsState().pinned[0].target.seq, first, '重开要刷新内容')
})

// ─────────────────── 拖动排序 / 关闭右侧 / 分栏（§10.17） ───────────────────

/** 页签条上的顺序（内部 id → 文件名），和 UI 渲染的顺序一致。 */
function order() {
  const state = store.fileTabsState()
  return [state.preview, ...state.pinned].filter((tab) => tab !== undefined).map((tab) => tab.target.path)
}

test('★ 拖动排序：把页签挪到别的位置（顺序就是 UI 渲染的顺序）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('c.ts'), 'pin')
  // 新→旧：c, b, a
  assert.deepEqual(order(), ['c.ts', 'b.ts', 'a.ts'])

  const state = store.fileTabsState()
  const idOf = (path) => state.pinned.find((tab) => tab.target.path === path)?.id
  // 把 a.ts 拖到最前面
  store.reorderTabs([idOf('a.ts'), idOf('c.ts'), idOf('b.ts')])
  assert.deepEqual(order(), ['a.ts', 'c.ts', 'b.ts'])
  // 拖回中间
  store.reorderTabs([idOf('c.ts'), idOf('a.ts'), idOf('b.ts')])
  assert.deepEqual(order(), ['c.ts', 'a.ts', 'b.ts'])
})

test('★ 拖动**预览**页签 = 把它固定下来（VSCode 同款），而且不换 target（否则编辑器会重挂）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('draft.md'), 'single')
  assert.deepEqual(order(), ['draft.md', 'a.ts'])
  const seqBefore = store.fileTabsState().preview.target.seq

  const state = store.fileTabsState()
  const aId = state.pinned[0].id
  store.reorderTabs([aId, 'preview'])

  const after = store.fileTabsState()
  assert.equal(after.preview, undefined, '拖动之后不该再有预览槽')
  assert.deepEqual(order(), ['a.ts', 'draft.md'])
  const moved = after.pinned.find((tab) => tab.target.path === 'draft.md')
  assert.equal(moved?.kind, 'pinned')
  assert.equal(moved?.target.seq, seqBefore, '★ 拖动不能换 seq —— 换了会把编辑器整个重挂，焦点和撤销历史全丢')
})

test('reorderTabs 只认当前真实存在的 id（拿旧快照调用是 no-op，不能丢页签）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.reorderTabs(['pin:sess-a:a.ts']) // 长度对不上
  assert.deepEqual(order(), ['b.ts', 'a.ts'])
  store.reorderTabs(['pin:sess-a:nope.ts', 'pin:sess-a:a.ts'])
  assert.deepEqual(order(), ['b.ts', 'a.ts'])
})

test('★ 关闭右侧：只关分界线右边的页签', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('c.ts'), 'pin')
  // 顺序：c, b, a
  const state = store.fileTabsState()
  const bId = state.pinned.find((tab) => tab.target.path === 'b.ts')?.id
  store.closeToRight(bId)
  assert.deepEqual(order(), ['c.ts', 'b.ts'], 'b.ts 右边的 a.ts 应该被关掉')
})

test('★ 分栏：把当前文件放到右栏，焦点跟着过去', () => {
  store.openFile(file('a.ts'), 'pin')
  store.toggleSplit()
  const state = store.fileTabsState()
  assert.equal(state.secondaryId, state.activeId, '右栏先显示左栏那个文件（VSCode 的 Split Editor 也是复制当前编辑器）')
  assert.equal(state.focus, 1, '★ 分栏后焦点必须在右栏 —— 否则下一个打开的文件还是进左栏，凑不出两个文件')
  assert.equal(store.paneTarget(0)?.path, 'a.ts')
  assert.equal(store.paneTarget(1)?.path, 'a.ts')
})

test('★ 分栏后单击另一个文件 → 进**焦点栏**，于是两栏显示两个不同文件', () => {
  store.openFile(file('a.ts'), 'pin')
  store.toggleSplit()
  store.openFile(file('b.ts'), 'pin')
  assert.equal(store.paneTarget(0)?.path, 'a.ts', '左栏不该被顶掉')
  assert.equal(store.paneTarget(1)?.path, 'b.ts', '右栏显示新打开的那个')
  assert.equal(store.currentTarget()?.path, 'b.ts', '当前文件 = 焦点栏那个')
})

test('★ 分栏下点一个已经在某栏里的页签 = 把焦点给它，不搬家', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  const state0 = store.fileTabsState()
  const aId = state0.pinned.find((tab) => tab.target.path === 'a.ts')?.id
  const bId = state0.pinned.find((tab) => tab.target.path === 'b.ts')?.id
  store.toggleSplit(aId) // 右栏 = a.ts（左栏仍是 b.ts）
  assert.equal(store.paneTarget(0)?.path, 'b.ts')
  assert.equal(store.paneTarget(1)?.path, 'a.ts')
  assert.equal(store.fileTabsState().focus, 1)

  // 点左栏那个页签 → 焦点回左栏，两栏内容都不动。
  store.selectTab(bId)
  assert.equal(store.fileTabsState().focus, 0, 'b.ts 在左栏 → 焦点回左栏')
  assert.equal(store.paneTarget(0)?.path, 'b.ts', '不能被搬到右栏去')
  assert.equal(store.paneTarget(1)?.path, 'a.ts', '右栏保持不变')

  // 反过来点右栏那个 → 焦点回右栏。
  store.selectTab(aId)
  assert.equal(store.fileTabsState().focus, 1)
  assert.equal(store.paneTarget(0)?.path, 'b.ts')
  assert.equal(store.paneTarget(1)?.path, 'a.ts')
})

test('★ 分栏下关掉右栏那个页签 → 右栏接替；关光 → 分栏自动收起', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  const bId = store.fileTabsState().activeId
  store.toggleSplit(bId)
  assert.equal(store.paneTarget(1)?.path, 'b.ts')

  store.closeTab(bId)
  const after = store.fileTabsState()
  assert.equal(after.secondaryId, after.activeId, '右栏应该接替成左边那个')
  assert.equal(after.focus, 1, '焦点还在右栏')
  assert.equal(store.paneTarget(1)?.path, 'a.ts')

  store.closeTab(store.fileTabsState().activeId)
  const empty = store.fileTabsState()
  assert.equal(empty.secondaryId, undefined, '一个页签都不剩 → 分栏必须收起（否则右栏是个空壳）')
  assert.equal(empty.focus, 0)
})

test('★ moveTabToPane(右) 把页签放进右栏并建出分栏', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  const before = store.fileTabsState()
  const bId = before.pinned.find((tab) => tab.target.path === 'b.ts')?.id
  store.moveTabToPane(bId, 1)
  const state = store.fileTabsState()
  assert.equal(state.secondaryId, bId, '右栏 = 拖过去的那个')
  assert.equal(state.activeId, before.activeId, '左栏显示的东西不动（拖拽只影响目标栏）')
  assert.equal(state.focus, 1, '拖到哪一栏，焦点就跟到哪一栏')
  assert.equal(store.paneTarget(1)?.path, 'b.ts')
})

test('★ moveTabToPane(左) 把页签放回左栏并收焦点（和 selectTab 的"不搬家"区分开）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.toggleSplit()
  store.openFile(file('b.ts'), 'pin') // 焦点在右栏 → b.ts 进右栏
  const aId = store.fileTabsState().pinned.find((tab) => tab.target.path === 'a.ts')?.id
  // 点页签只会给焦点、不会搬家（selectTab 的规则）
  store.selectTab(aId)
  assert.equal(store.paneTarget(1)?.path, 'b.ts', 'selectTab 不搬')
  // 明确拖过去才会搬
  store.moveTabToPane(aId, 0)
  assert.equal(store.paneTarget(0)?.path, 'a.ts')
  assert.equal(store.fileTabsState().focus, 0, '焦点跟着回左栏')
  assert.equal(store.currentTarget()?.path, 'a.ts')
})

test('moveTabToPane 传一个不存在的 id = 什么都不做', () => {
  store.openFile(file('a.ts'), 'pin')
  const before = store.fileTabsState()
  store.moveTabToPane('nope', 1)
  assert.deepEqual(store.fileTabsState(), before, '状态必须一模一样')
})

test('closeSplit 只收右栏，左栏那个文件还在', () => {
  store.openFile(file('a.ts'), 'pin')
  store.toggleSplit()
  store.closeSplit()
  const state = store.fileTabsState()
  assert.equal(state.secondaryId, undefined)
  assert.equal(state.focus, 0)
  assert.equal(store.paneTarget(0)?.path, 'a.ts')
  assert.equal(store.paneTarget(1), undefined)
})

test('toggleSplit 传同一个 id 第二次 = 收起分栏（分栏按钮的开关语义）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.toggleSplit()
  assert.notEqual(store.fileTabsState().secondaryId, undefined)
  store.toggleSplit()
  assert.equal(store.fileTabsState().secondaryId, undefined)
})

test('focusPane：没有分栏时点右栏是 no-op（右栏根本不存在）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.focusPane(1)
  assert.equal(store.fileTabsState().focus, 0)
})

test('closeOthers 顺手收起分栏（只剩一个页签，两栏显示同一个文件没意义）', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  const bId = store.fileTabsState().activeId
  store.toggleSplit(bId)
  store.closeOthers(bId)
  const state = store.fileTabsState()
  assert.equal(state.secondaryId, undefined)
  assert.deepEqual(order(), ['b.ts'])
})

// ───────────────── 刷新 / 重新打开对话：页签布局恢复（用户报的体验问题） ─────────────────

/**
 * 模拟"刷新页面"：清掉内存、重新挂平台注册表 —— **但保留 localStorage**。
 *
 * 真实刷新时整个 bundle 重新加载，`unmountFileTabs` 会清内存；持久化那份
 * 布局要能把它灌回来，否则用户重新打开对话就只剩「对话」。
 */
function reloadPlugin() {
  store.unmountFileTabs()
  register = makeRegister()
  store.mountFileTabs(register)
  store.provideGroupView({ label: GROUP_LABEL, component: () => null })
  dom.strip = undefined
}

test('★ 刷新/重新打开对话：固定页签、预览槽、激活页签、分栏与焦点全部恢复', () => {
  store.openFile(file('a.ts'), 'pin')
  store.openFile(file('b.ts'), 'pin')
  store.openFile(file('draft.md'), 'single')
  const before = store.fileTabsState()
  const aId = before.pinned.find((tab) => tab.target.path === 'a.ts')?.id
  store.toggleSplit(aId)
  assert.equal(store.fileTabsState().secondaryId, aId)
  assert.equal(store.fileTabsState().focus, 1)

  reloadPlugin()
  assert.equal(live.size, 0, '刷新后先什么都没有（等会话切换再灌）')
  store.setActiveSession('sess-a')

  const after = store.fileTabsState()
  assert.deepEqual(
    after.pinned.map((tab) => tab.target.path),
    ['b.ts', 'a.ts'],
    '固定页签的顺序要原样回来（新→旧）',
  )
  assert.equal(after.preview?.target.path, 'draft.md', '预览槽也要回来')
  assert.equal(after.activeId, 'preview', '当前激活的是预览页签')
  assert.equal(after.secondaryId, aId, '分栏恢复到右栏那个页签')
  assert.equal(after.focus, 1, '焦点栏也要恢复')
  assert.deepEqual([...live.keys()], [store.FILES_VIEW_ID], '「编辑器」组页签重新注册 —— 平台的查看器偏好才落得回来')
})

test('★ 文档页签（外部只读源码）也能跨刷新恢复（只留 URI + 提供者）', () => {
  const uri = 'file:///opt/tools/node_modules/server/dist/typeshed/stdlib/builtins.pyi'
  store.openDocument({ sessionId: 'sess-a', uri })
  reloadPlugin()
  store.setActiveSession('sess-a')
  const restored = store.fileTabsState().pinned.find((tab) => tab.target.document !== undefined)
  assert.deepEqual(restored?.target.document, { uri, provider: 'file-external' }, '文档身份必须原样恢复')
  assert.equal(restored?.target.path, uri, '页签 key 仍是文档 URI')
  assert.equal(store.labelOf(restored.target), 'builtins.pyi')
})

test('★ 组里一个文件都不剩 → 持久化键也删掉（刷新后不会凭空空出「编辑器」页签）', () => {
  store.openFile(file('a.ts'), 'pin')
  assert.ok(dom.stored.has('dsh-devtools:files:tabs:v1:sess-a'), '打开文件应该落盘')
  store.closeAllTabs()
  assert.equal(dom.stored.has('dsh-devtools:files:tabs:v1:sess-a'), false, '关光后陈旧布局必须清掉')
  reloadPlugin()
  store.setActiveSession('sess-a')
  assert.equal(live.size, 0, '刷新后不该冒出空的编辑器组')
})

test('★ 坏掉的持久化数据不能让编辑器打不开（读失败当成没存过）', () => {
  dom.stored.set('dsh-devtools:files:tabs:v1:sess-a', '{not json')
  reloadPlugin()
  store.setActiveSession('sess-a')
  assert.equal(store.fileTabsState().pinned.length, 0)
  assert.equal(live.size, 0)
  // 还能正常打开新文件（不是被坏数据卡住）。
  store.openFile(file('ok.ts'), 'pin')
  assert.deepEqual(store.fileTabsState().pinned.map((tab) => tab.target.path), ['ok.ts'])
})

test('★ 每个会话各存一份：切回旧会话不会串到新会话的页签', () => {
  store.openFile(file('a.ts', 'sess-a'), 'pin')
  store.setActiveSession('sess-b')
  store.openFile(file('b.ts', 'sess-b'), 'pin')
  reloadPlugin()
  store.setActiveSession('sess-b')
  assert.deepEqual(store.fileTabsState().pinned.map((tab) => tab.target.path), ['b.ts'], 'sess-b 只该看到自己的文件')
  store.setActiveSession('sess-a')
  assert.deepEqual(store.fileTabsState().pinned.map((tab) => tab.target.path), ['a.ts'], '切回 sess-a 恢复它自己的')
})
