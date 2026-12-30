// **空白会话里点文件**的行为守卫。
//
// 背景（用户实拍）：
//
//   "在右侧文件菜单，点击 md 文件，点击打开会覆盖文件，这是有问题的，
//    如果对话也没有打开，点击文件打开，你要用原来官方那套。"
//
// 我们原来的兜底是"把内容区那个视图**内联**画在侧边栏面板下半截" —— 截图里它把
// 文件树整个盖掉了。现在改成平台自带文件树的做法：`openResource(<文件地址>)`，
// 交给资源注册表在**右栏新开一个页签**。于是树在自己的页签里，文件在另一个
// 页签里，谁也不盖谁（实测：点完右栏是 `[文件, README.md]` 两个页签）。
//
// 这条链路跨三个文件（`panes.tsx` 拿注入面 → `FilesPanel.tsx` 决定走哪条路 →
// `tabs/resource.ts` 拼地址），任何一环断了都会**静默**退回"盖住文件树"那版，
// 所以逐环钉住。地址语法本身另有 `resource.test.mjs` 单测。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8')

const panes = read('../../src/client/panes.tsx')
const panel = read('../../src/client/tree/FilesPanel.tsx')
const resource = read('../../src/client/tabs/resource.ts')
const bundle = read('../../client/client.js')
const openTarget = read('../../src/client/tabs/open-target.ts')

test('★ 页签正文从注入面拿 `openResource`（平台官方的资源导航）', () => {
  // 注入面是 `inject: { hooks: { tabInfo } }` → 槽框架给的 prop 名是 `useTabInfo`。
  assert.ok(panes.includes('useTabInfo'), 'panes.tsx 没接平台的 useTabInfo 注入面')
  assert.ok(
    panes.includes('info.tab.actions.openResource('),
    'panes.tsx 没调平台的 openResource —— 空白会话里点文件会退回内联视图',
  )
  assert.ok(
    panes.includes('fileAddressFor(sessionId, cwd, path)'),
    'panes.tsx 没把工作区相对路径接上根拼成资源地址（DSH 0.4 要求绝对路径）',
  )
  assert.ok(
    panes.includes('open(root)') && panes.includes('workspaceRootOf(sessionId)'),
    '树还没拿到 root 时没有回退到缓存 / 异步解析根',
  )
})

test('★ 空白会话先长出内容区；长不出来才走官方资源页', () => {
  // B7 真机回归后：选路判据是 `tabs/open-target.ts` 的 `chooseOpenTarget`，
  // 不再以"页签条存不存在"为必要条件 —— 那正是"首次点文件跑到右栏"的根因。
  // 2026-12-07：空白会话（hero/settling）改成先 `ensureEditorArea()` 长出内容区，
  // 长出成功照常 `openFile`；只有长不出来（或右栏全屏）才退回资源页。
  assert.ok(panel.includes('probeStrip()'), 'openPath 没有在点击时重新探测（marker/内联兜底仍需要）')
  assert.ok(panel.includes('runOpenTarget('), 'openPath 没有走统一的打开目标判定')
  assert.ok(panel.includes('readContentPhase: () => phase'), '没有探测 `[data-conversation-content]` 的 phase')
  assert.ok(panel.includes('ensureEditorArea(sessionId)'), '空白会话没有尝试长出内容区')
  assert.ok(panel.includes('canGrow: () => canGrow'), '没有把"能否长出内容区"传给判定')
  assert.ok(panel.includes("isSidebarFullscreen: () => sidebarFullscreen"), '没把右栏全屏传给判定')
  assert.ok(
    !panel.includes('const conversationHidden = !fileTabsState().stripAvailable || sidebarFullscreen'),
    '旧的"没有页签条 → 资源页"判定还在（这就是 B7 的根因）',
  )
  // 内联视图只留给"该走资源页但注入面也缺失"的兜底（A3 热修：同一套
  // `chooseOpenTarget` 语义，不再拿 stripAvailable 当空白会话的替身）。
  assert.ok(panel.includes('shouldShowInline({ contentTarget'), '内联判据没有走统一兜底判定')
  assert.ok(
    panel.includes("inlineTarget === undefined ? (") && panel.includes("t('tree.hint.blankSession')"),
    '内联区缺 blank 会话提示',
  )
  assert.ok(
    !panel.includes('const inline = (!tabs.stripAvailable || sidebarFullscreen) && openResource === undefined'),
    '旧的内联判据还在（活跃会话会误显示 blank 提示）',
  )
})

test('★ 手机窄屏（右栏全屏盖住内容区）点文件也有反应', () => {
  // 背景（用户实拍）：「在手机上面，屏幕小的时候，文件插件里面我点击打开文件，
  // 因为没有了中间对话区域，预览文件打不开，我点击了就没反应了…… 我们那个预览
  // 打不开要退回到官方的那种。」
  //
  // 平台在视口 <768px 时把右栏自动切成全屏覆盖（RightbarSeat 的
  // `autoFullscreen = viewportWidth < 768`）。内容区页签条还在 DOM 里，所以
  // `stripAvailable` 是 true —— 只看它就会继续走 `openFile`，注册完的页签被
  // 全屏右栏盖住，用户看到的就是"点了没反应"。
  assert.ok(
    panes.includes('info.sidebar.fullscreen'),
    'panes.tsx 没把平台的 `sidebar.fullscreen` 传给面板 —— 手机窄屏还会走内容区页签',
  )
  assert.ok(
    panes.includes('sidebarFullscreen={sidebarFullscreen}'),
    'panes.tsx 读到了 fullscreen 却没传给 FilesPanel',
  )
  assert.ok(
    panel.includes('readonly sidebarFullscreen?: boolean | undefined'),
    'FilesPanel 没有 sidebarFullscreen 这个入参',
  )
  // 判定里右栏全屏必须优先 → 资源页（内容区被盖住，切了也看不见）。
  assert.ok(
    panel.includes('isSidebarFullscreen: () => sidebarFullscreen'),
    '判定没有接右栏全屏 —— 手机会静默无反应',
  )
  assert.ok(
    openTarget.includes("if (inputs.sidebarFullscreen) return 'resource'"),
    '选路函数没有"全屏 → 资源页"分支',
  )

  // 面板头现在**只有三个图标**（用户要求）：定位已打开的文件 / 全部展开 /
  // 全部折叠。原来那颗「打开预览」并入了单击 / 双击与右键菜单，这里守一道，
  // 免得它哪天又长回标题栏。
  assert.ok(panel.includes("t('tree.locateOpened')"), '面板头缺"定位到已打开的文件"')
  assert.ok(panel.includes("t('tree.expandAll')"), '面板头缺"全部展开"')
  assert.ok(panel.includes("t('tree.collapseAll')"), '面板头缺"全部折叠"')
  assert.ok(!panel.includes('<FileTabActions'), '面板头不该再挂 FileTabActions（只留三个图标）')

  // 产物里三个关键符号都要在（tsdown 不能把它们摇掉）。
  assert.ok(bundle.includes('sidebarFullscreen'), '产物里没有 sidebarFullscreen —— 构建产物过期或判定被摇掉')
})

test('★ 资源地址的语法和平台逐字一致', () => {
  // 平台（dsh-util-workspace-path）：encodeURIComponent 后把 %3A 还原成 `:`。
  assert.ok(resource.includes("'dsh-resource://file/'"), '地址前缀不是平台那个')
  assert.ok(resource.includes("replace(/%3A/gi, ':')"), '段编码少了"盘符冒号保持字面"这一步')
  assert.ok(resource.includes("path.split('/').map(encodeSegment).join('/')"), '路径没有逐段编码')
  // ⚠️ 反斜杠用 String.raw 写：普通字符串里的 `\\` 会变成**一个**反斜杠，
  //    而源码里是 `replace(/\\/g, '/')`（正则里的两个）。
  assert.ok(resource.includes(String.raw`replace(/\\/g, '/')`), '反斜杠没有归一化')
  // 产物里也要有（别被 tree-shaking 掉）。
  assert.ok(bundle.includes('dsh-resource://file/'), '产物里没有资源地址前缀')
  assert.ok(bundle.includes('openResource'), '产物里没有 openResource')
})
