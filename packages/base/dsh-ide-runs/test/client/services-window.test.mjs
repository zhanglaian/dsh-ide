/**
 * **pass3 票 03：服务窗右侧复用同一份会话视图** —— 源码审计 / 单一实现 / 文案清理
 * 部分的回归。
 *
 * 依据 `.scratch/devtools-ux-pass3/spec.md` §B/§C/§D 与「Testing Decisions」，以及
 * 票面「复用的判据是同一份组件/样式，不是长得像」。
 *
 * 真实窗口的 SSR（左树 + 会话页签 + 两个视图页签、树↔页签同一真相、旧布局探针
 * 缺席、与调试窗同一 class 前缀）在 `test/client/bundle.test.mjs`：那边用平台种子
 * 模块的替身装载 bundle，才能直接渲染 `pane.Component`（仓库没有 jsdom，也不在
 * Node 里加载平台 primitives）。
 *
 * 本文件负责：
 *   1. **单一实现**：`session-views.tsx` 是四个窗口唯一的视图拼装点；
 *      `services-pane` / `window-panes` 都只 import 它，不各自 import
 *      `ConsoleSlot` / `DebugView`；
 *   2. **旧布局真的删除**：服务窗源码里不再有自己那条页签条 / 详情行 / 工具栏壳，
 *      也没有自己的视图切换 state；
 *   3. **左树保留**：服务树的探针与交互（选中 / 双击看控制台）还在；
 *   4. **文案清理**：无引用后删掉的 `live.queue` 不在 8 份字典里，且键集仍一致。
 *
 * 跑法：`npm test`（脚本先 build + tsc 到 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

const model = await import('../../.scratch/client/client/session-view-model.js')
const servicesStore = await import('../../.scratch/client/client/services-store.js')
const runPaneStore = await import('../../.scratch/client/client/run-pane-store.js')
const intent = await import('../../.scratch/client/client/services-intent.js')
const attemptsStore = await import('../../.scratch/client/client/launch-attempts.js')
const routing = await import('../../.scratch/client/routing.js')
const locale = await import('../../.scratch/client/client/locale/index.js')
const dictionaries = {
  ja: (await import('../../.scratch/client/client/locale/ja.js')).ja,
  es: (await import('../../.scratch/client/client/locale/es.js')).es,
  fr: (await import('../../.scratch/client/client/locale/fr.js')).fr,
  de: (await import('../../.scratch/client/client/locale/de.js')).de,
  ru: (await import('../../.scratch/client/client/locale/ru.js')).ru,
  pt: (await import('../../.scratch/client/client/locale/pt.js')).pt,
}

/**
 * 读一个源码文件。
 * @param path - 相对 `src/client/` 的路径。
 * @returns 源码文本。
 */
function sourceOf(path) {
  return readFileSync(new URL(`../../src/client/${path}`, import.meta.url), 'utf8')
}

/**
 * 剥掉注释再扫：删除审计只看**活代码**，注释里提到旧探针不算残留（根级闸门同口径）。
 * @param source - 源码文本。
 * @returns 去掉块注释与整行注释的文本。
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
}

/** 两步检查（顺序执行，失败也把后面的跑完）。 */
const checks = []
/**
 * 注册一条检查。
 * @param name - 检查名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  checks.push({ name, fn })
}

// ───────────────── 夹具（服务成员槽位 / 运行实例） ─────────────────

/**
 * 造一条最小的 run 记录（只带服务窗会读的字段）。
 * @param overrides - 覆盖字段。
 * @returns run 记录。
 */
function run(overrides = {}) {
  return {
    id: 'run_1',
    label: 'Demo2',
    kind: 'custom',
    mode: 'run',
    module: '',
    argv: [],
    cwd: '/w',
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    ...overrides,
  }
}

/**
 * 造一条**服务成员**运行配置。
 * @param id - 配置 id。
 * @param name - 配置名（树行 / 会话页签标题）。
 * @returns 运行配置。
 */
function serviceConfig(id, name) {
  return {
    id,
    name,
    kind: 'java',
    origin: 'dialog',
    cwd: '',
    run: { via: 'java', argv: [], display: name },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '2026-11-18T00:00:00.000Z',
    updatedAt: '2026-11-18T00:00:00.000Z',
    serviceMember: true,
  }
}

/** 两个服务成员（cfg_demo 最新实例 run_demo 与 cfg_xxx 的 run_xxx）。 */
const SERVICES_RUNS = [
  run({ id: 'run_xxx', configId: 'cfg_xxx', label: 'XxxMain', startedAt: 2 }),
  run({ id: 'run_demo_old', configId: 'cfg_demo', label: 'Demo2', status: 'stopped', startedAt: 1 }),
  run({ id: 'run_demo', configId: 'cfg_demo', label: 'Demo2', startedAt: 3 }),
]
/** 两条服务配置（成员身份跟配置走）。 */
const SERVICES_CONFIGS = [serviceConfig('cfg_demo', 'Demo2'), serviceConfig('cfg_xxx', 'XxxMain')]

/**
 * 把 run 列表按服务窗的口径分组（成员 + 活着的 / 刚失败）。
 *
 * @param runs - run 列表。
 * @param configs - 运行配置列表。
 * @returns 槽位分组（最近活动顺序；与服务窗 `groups` 同一份纯函数）。
 */
function groupsOf(runs, configs = SERVICES_CONFIGS) {
  return routing.slotGroupsOf(runs, configs, 'services')
}

/**
 * 把 run 列表按服务窗的**窗口会话**口径分组（票 01：槽位分组 ∪ 启动尝试）。
 *
 * @param runs - run 列表。
 * @param configs - 运行配置列表。
 * @param attempts - 启动尝试（省略 = 没有）。
 * @returns 窗口会话（最近活动顺序；与服务窗 `windowSessions` 同一份纯函数）。
 */
function sessionsOf(runs, configs = SERVICES_CONFIGS, attempts = []) {
  return model.windowSessionsOf(runs, configs, 'services', attempts)
}

// ───────────────── 单一实现：视图列表只有一处拼装 ─────────────────

check('★★ 单一实现：`session-views.tsx` 是唯一的视图拼装点，四个窗口共用', () => {
  const shared = stripComments(sourceOf('session-views.tsx'))
  // 共用拼装点必须同时映射两个视图的正文。
  assert.match(shared, /from '\.\/console\/ConsoleSlot\.js'/u, '共用拼装点要用共享 ConsoleSlot')
  assert.match(shared, /from '\.\/debug-view\/threads-view\.js'/u, '共用拼装点要用共享 DebugView')
  assert.match(shared, /windowViewsOf\(/u, '视图顺序必须来自纯函数 windowViewsOf（spec §B 的表）')
  assert.match(shared, /services\.tab\.threads/u)
  assert.match(shared, /services\.tab\.console/u)

  // 两个消费者都只 import 共用拼装点，不各自拼视图。
  for (const path of ['services-pane.tsx', 'window-panes.tsx']) {
    const source = stripComments(sourceOf(path))
    assert.match(source, /from '\.\/session-views\.js'/u, `${path} 没有复用共用视图拼装点`)
    assert.doesNotMatch(source, /from '\.\/console\/ConsoleSlot\.js'/u, `${path} 自己 import 了控制台（第二套实现）`)
    assert.doesNotMatch(source, /from '\.\/debug-view\/threads-view\.js'/u, `${path} 自己 import 了线程与变量（第二套实现）`)
  }
})

check('★★ 服务窗右侧渲染的就是共用 `SessionView`（不是自己那套页签 + 内容切换）', () => {
  const services = stripComments(sourceOf('services-pane.tsx'))
  assert.match(services, /from '\.\/session-view\.js'/u, '服务窗必须渲染共用 SessionView')
  assert.match(services, /<SessionView/u, '服务窗右侧不再是自己画的 tablist + 内容')
  assert.match(services, /windowId="services"/u, '会话视图的 windowId 是 services（ARIA id / class / 探针都带它）')
  // 视图页签选中由 store 受控（openDebugPane / openDevConsole 要能切视图）。
  assert.match(services, /activeViewId=\{view\}/u)
  assert.match(services, /onViewSelect=/u)
})

check('★★ 单一选中：树行与会话页签读同一个 `activeKey`、写同一个 `selectSession`', () => {
  const services = stripComments(sourceOf('services-pane.tsx'))
  // 活动会话 = 共享纯函数的「记忆命中 → 最新存活」结果（兜底只渲染不回写）。
  assert.match(services, /activeSessionKeyOf\(sessions, selected/u, '活动会话必须来自共享页签模型')
  // 两侧高亮都读同一个值：树行 `group.slotKey === activeKey`、SessionView 的 `activeKey={activeKey}`。
  // 票 01：树行 / 页签都按窗口会话（槽位键）判选中。
  assert.match(services, /session\.slotKey === activeKey/u)
  assert.match(services, /activeKey=\{activeKey\}/u)
  // 两侧点选都走同一个函数；它只经共享意图层写选择（唯一写入口）。
  assert.match(services, /onSelect=\{selectSession\}/u, '点会话页签也要走 selectSession')
  assert.match(services, /selectSession\(session\.slotKey\)/u, '点树行走同一个 selectSession')
  assert.match(
    services,
    /selectServiceSession\(sessionId, windowSessions, slotKey\)/u,
    'selectSession 必须经 services-intent 的唯一选择写入口',
  )
  // 服务窗组件里不能再出现第二个选择写入点（旧实现曾在两段 effect 里直接写）。
  assert.doesNotMatch(
    services,
    /(?<![A-Za-z])selectService\(/u,
    '服务窗组件里不许再直接调 selectService（唯一写入口在 services-intent）',
  )
  // 没有第二份「页签选中」state：视图页签之外不再有 `useState` 的选中。
  assert.doesNotMatch(services, /useState<string>\(/u, '服务窗不再自己存选中的槽位（只有 store 一份）')
})

check('★★ 单一写入（行为）：选择只切活动会话，绝不改视图页签；不存在的槽位不写', () => {
  // 行为断言（不是数源码里的函数出现次数）：先停在「线程与变量」，再模拟一次
  // 树行 / 会话页签点选，观察 store 的**可观察状态**。
  servicesStore.setServicesSelectionForTest(undefined, 'threads')
  runPaneStore.selectRun(undefined)
  const groups = groupsOf(SERVICES_RUNS)
  const sessions = sessionsOf(SERVICES_RUNS)
  assert.deepEqual(model.sessionTabsOf(groups).map((tab) => tab.slotKey), ['config:cfg_demo', 'config:cfg_xxx'])

  // 点第二个树行 / 第二个会话页签（组件里两者都调 selectSession → 这里调同一个写入口）。
  assert.equal(intent.selectServiceSession('s_sel', sessions, 'config:cfg_xxx'), true, '存在的槽位要写进去')
  assert.equal(servicesStore.servicesSnapshot().selected, 'config:cfg_xxx', '选择写到唯一字段')
  assert.equal(
    servicesStore.servicesSnapshot().view,
    'threads',
    '选择**不改**视图页签（旧 bug：点树行 / 页签会把视图抢到控制台）',
  )
  assert.equal(runPaneStore.runPaneSnapshot().selectedRunId, 'run_xxx', '选择同时写共享开发上下文')

  // 再点同一个会话（树行 → 页签）也不应重置用户的视图。
  assert.equal(intent.selectServiceSession('s_sel', sessions, 'config:cfg_xxx'), true)
  assert.equal(servicesStore.servicesSnapshot().view, 'threads', '重复选择仍是「不改视图」')

  // 不存在的槽位：不写（不能把选择清掉 / 写成脏值）。
  assert.equal(intent.selectServiceSession('s_sel', sessions, 'config:gone'), false)
  assert.equal(servicesStore.servicesSnapshot().selected, 'config:cfg_xxx')

  // 清空（最后一张页签被关掉时用）：只清选择，不动视图。
  intent.clearServiceSession('s_sel')
  assert.equal(servicesStore.servicesSnapshot().selected, undefined)
  assert.equal(servicesStore.servicesSnapshot().view, 'threads')
  servicesStore.setServicesSelectionForTest(undefined, 'threads')
})

check('★★ 上下文同步（行为）：只在外部意图指向别的会话时写选择；后台 tick 不重放', () => {
  servicesStore.setServicesSelectionForTest('config:cfg_demo', 'console')
  const sessions = sessionsOf(SERVICES_RUNS)
  const active = model.activeSessionKeyOf(model.sessionTabsOfSessions(sessions), 'config:cfg_demo')
  assert.equal(active, 'config:cfg_demo')

  // 用户点树行 / 页签时会把**活动槽位的最新实例**写回共享上下文：这不能再触发
  // 一次选择（否则每次点选都会被当成 reveal 重放一遍）。
  assert.equal(
    intent.contextSelectionOf(sessions, active, 'config:cfg_demo'),
    undefined,
    '自己写回的上下文（同一槽位）不产生选择写入',
  )
  // 后台 tick：会话列表多了一条新实例，上下文没变 → 仍然不写（活动选择不被抢走）。
  const tickSessions = sessionsOf([
    ...SERVICES_RUNS,
    run({ id: 'run_xxx_2', configId: 'cfg_xxx', startedAt: 9 }),
  ])
  assert.equal(intent.contextSelectionOf(tickSessions, active, 'config:cfg_demo'), undefined, '后台 tick 不重放选择')
  // 外部揭示（reveal / 运行页 / Maven 工具窗）指向**另一个**槽位的实例 → 要切过去。
  assert.equal(intent.contextSelectionOf(tickSessions, active, 'config:cfg_xxx'), 'config:cfg_xxx')
  // 被 prune 掉的实例 / 别的窗口的实例 → 不写。
  assert.equal(intent.contextSelectionOf(tickSessions, active, 'config:cfg_gone'), undefined)

  // 上下文指向的实例晚一帧才进列表：列表到齐前不写（由 effect 重试），到齐后才给槽位。
  assert.equal(intent.contextSelectionOf(sessions, 'config:cfg_xxx', 'config:cfg_demo'), 'config:cfg_demo', '外部意图指向另一个槽位 → 切过去')
  const withNew = sessionsOf([
    ...SERVICES_RUNS,
    run({ id: 'run_new', configId: 'cfg_demo', startedAt: 10 }),
  ])
  // 实例晚一帧才进列表：列表里还没有这个槽位 → 不写（effect 随列表变化重试）。
  assert.equal(
    intent.contextSelectionOf(sessionsOf([]), 'config:cfg_xxx', 'config:cfg_demo'),
    undefined,
    '槽位还没进列表 → 不写',
  )
  assert.equal(intent.contextSelectionOf(withNew, 'config:cfg_xxx', 'config:cfg_demo'), 'config:cfg_demo')
  servicesStore.setServicesSelectionForTest(undefined, 'threads')
})

check('★★ 启动尝试意图（行为）：只认新的一次尝试，后台 tick 不重放、不抢回旧槽位', () => {
  /*
   * 票 01（spec §4.4 / §4.5）：服务窗的「启动事件」从 `launch-outcome.ts` 的单例
   * 结果换成 `launch-attempts.ts` 的尝试。服务成员失败没有实例，attempt 本身就是
   * 树行 / 页签 / 失败条的数据源；意图只负责「新事件 → 选中 + 切控制台」。
   */
  const sessions = sessionsOf(SERVICES_RUNS)
  const preparing = attemptsStore.beginAttempt([], {
    sessionId: 's_launch',
    configId: 'cfg_demo',
    mode: 'run',
    origin: { source: 'services' },
    startedAt: 10,
  })[0]
  const beforeList = sessionsOf([])
  assert.equal(
    intent.attemptIntentOf(preparing, undefined, beforeList),
    undefined,
    '尝试所属槽位还不在本窗口的会话里 → 不产生意图（别的窗口的尝试）',
  )
  const withAttempt = sessionsOf(SERVICES_RUNS, SERVICES_CONFIGS, [preparing])
  assert.deepEqual(intent.attemptIntentOf(preparing, undefined, withAttempt), {
    showConsole: true,
    slotKey: 'config:cfg_demo',
    identity: 'attempt:config:cfg_demo:10',
  })
  // 同一次尝试因会话列表重算再次被触发 = **不是新事件** → 什么都不做
  // （旧 bug：后台每帧刷新都重放上一次启动，把人抢回旧槽位）。
  const tickSessions = sessionsOf(
    [...SERVICES_RUNS, run({ id: 'run_xxx_2', configId: 'cfg_xxx', startedAt: 9 })],
    SERVICES_CONFIGS,
    [preparing],
  )
  assert.equal(
    intent.attemptIntentOf(preparing, 'attempt:config:cfg_demo:10', tickSessions),
    undefined,
    '后台 tick 不得重放上一次启动',
  )
  // preparing → failed 是**同一次尝试**（身份不变）：不重放选择。
  const failed = attemptsStore.failAttempt([preparing], 's_launch', 'config:cfg_demo', { reason: 'boom' })[0]
  assert.equal(
    intent.attemptIntentOf(failed, 'attempt:config:cfg_demo:10', tickSessions),
    undefined,
    '状态转换不是新事件（用户手选的页签不被抢走）',
  )
  // 重试 = 新的尝试（新的 startedAt）→ 又是一次新事件，页签 / 选中跟过去。
  const retry = attemptsStore.beginAttempt([failed], {
    sessionId: 's_launch',
    configId: 'cfg_demo',
    mode: 'run',
    origin: { source: 'services' },
    startedAt: 20,
  })[0]
  assert.deepEqual(intent.attemptIntentOf(retry, 'attempt:config:cfg_demo:10', tickSessions), {
    showConsole: true,
    slotKey: 'config:cfg_demo',
    identity: 'attempt:config:cfg_demo:20',
  })
})

check('★★ 关闭页签（行为）：与其他窗口同一套语义 —— 只移除视图，不停进程 / 不动成员，活动页签回落', () => {
  const groups = groupsOf(SERVICES_RUNS)
  assert.deepEqual(model.sessionTabsOf(groups).map((tab) => tab.slotKey), ['config:cfg_demo', 'config:cfg_xxx'])

  // 关掉**活动**页签（demo）：页签条里消失，活动回落到剩余页签里最新的那个。
  const closed = model.markSessionClosed(new Map(), 'config:cfg_demo', 'run_demo')
  const tabsAfter = model.sessionTabsOf(groups, closed)
  assert.deepEqual(tabsAfter.map((tab) => tab.slotKey), ['config:cfg_xxx'], '关掉的页签从条上消失')
  assert.equal(
    model.activeSessionKeyOf(tabsAfter, 'config:cfg_demo'),
    'config:cfg_xxx',
    '关掉的是活动页签 → 回落到最新剩余页签（与运行 / 调试 / 构建窗同一条规则）',
  )
  // 只收视图：槽位 / 进程 / 服务成员身份都不动（树行还在，服务窗可以重新选中）。
  assert.ok(
    groups.some((group) => group.slotKey === 'config:cfg_demo'),
    '关闭不能删成员 / 停进程（groups 原样保留）',
  )
  // 同一配置**重跑**（新的 run id）→ 页签自动回来。
  const rerunGroups = groupsOf([
    ...SERVICES_RUNS,
    run({ id: 'run_demo_next', configId: 'cfg_demo', startedAt: 9 }),
  ])
  assert.deepEqual(
    model.sessionTabsOf(rerunGroups, closed).map((tab) => tab.slotKey),
    ['config:cfg_demo', 'config:cfg_xxx'],
    '重跑拿到新 run id → 用户关掉的页签自动出现',
  )
  // 用户又从服务树点了它 → 关闭标记清除（页签回来；不是死操作）。
  assert.equal(model.markSessionOpen(closed, 'config:cfg_demo').has('config:cfg_demo'), false)
  // 没关过的槽位不受影响。
  assert.equal(model.markSessionOpen(new Map(), 'config:cfg_demo').size, 0)
})

check('★★ 关闭页签接线：四个窗口共用同一份 hook + 平台关闭图标（不另起机制）', () => {
  for (const path of ['services-pane.tsx', 'window-panes.tsx']) {
    const source = stripComments(sourceOf(path))
    assert.match(source, /from '\.\/session-tabs\.js'/u, `${path} 没有复用共享的页签关闭 hook`)
    // 票 01：hook 的输入改成窗口会话（槽位分组 ∪ 启动尝试），关闭语义仍是同一份。
    assert.match(source, /useSessionTabs\(windowSessions\)/u, `${path} 没有用共享 hook 生成页签`)
  }
  const services = stripComments(sourceOf('services-pane.tsx'))
  assert.match(services, /onClose=\{closeSession\}/u, '服务窗会话页签必须有关闭回调')
  assert.match(
    services,
    /closeIcon=\{<IconCloseOutlineMedium size=\{12\} \/>\}/u,
    '关闭图标由 bundle 侧传平台字形（session-view 不直接 import primitives）',
  )
  // 不自己再存一份关闭状态：唯一机制是共享 hook（按槽位键记关闭时最新 run id）。
  assert.doesNotMatch(services, /useState<ReadonlyMap<string, string>>/u, '服务窗不许再存一份 closed 状态')
})

check('★★ 页签顺序（行为）：与其他窗口同一条「最近活动」规则；只有左树按活着的在上', () => {
  const now = Date.now()
  const runs = [
    run({ id: 'run_live_old', configId: 'cfg_live', label: 'LiveOld', status: 'running', startedAt: 1 }),
    // 刚失败的实例：服务窗会显示（10 分钟窗口），且它是最近活动的。
    run({
      id: 'run_failed_new',
      configId: 'cfg_failed',
      label: 'FailedNew',
      status: 'failed',
      startedAt: now,
      endedAt: now,
    }),
  ]
  const configs = [serviceConfig('cfg_live', 'LiveOld'), serviceConfig('cfg_failed', 'FailedNew')]
  const sessions = sessionsOf(runs, configs)
  // 会话页签 = 最近活动顺序（不是「活着的排前面」）：新的失败实例在前。
  assert.deepEqual(
    model.sessionTabsOfSessions(sessions).map((tab) => tab.slotKey),
    ['config:cfg_failed', 'config:cfg_live'],
    '页签顺序必须是最近活动（与运行 / 调试 / 构建窗同一条规则，不按窗口重排）',
  )
  // 左树自己的渲染顺序才把活着的放前面（只影响树，不回灌页签模型）。
  assert.deepEqual(
    intent.treeSessionsOf(sessions).map((session) => session.slotKey),
    ['config:cfg_live', 'config:cfg_failed'],
    '左树按「活着的在上」排（树自己的渲染顺序）',
  )
  // 源码接线：页签直接吃 windowSessionsOf 的顺序；live-first 只出现在树渲染层。
  const services = stripComments(sourceOf('services-pane.tsx'))
  assert.match(services, /windowSessionsOf\(visibleRuns, launch\.state\.configs, 'services', attempts\)/u)
  assert.match(services, /treeSessionsOf\(windowSessions\)/u)
})


check('★★ 四个窗口的工具栏是同一个组件（服务窗用 services 变体 + 断点两颗，不自己画工具条）', () => {
  const toolbarModule = stripComments(readFileSync(new URL('../../src/client/debug-view/slot-toolbar.tsx', import.meta.url), 'utf8'))
  assert.match(toolbarModule, /export function SlotToolbar/u, '共享工具条的唯一定义点')

  for (const path of ['services-pane.tsx', 'window-panes.tsx']) {
    const source = stripComments(sourceOf(path))
    assert.match(
      source,
      /from '\.\/debug-view\/slot-toolbar\.js'/u,
      `${path} 没有复用共享 SlotToolbar（会变成第二套工具条）`,
    )
    assert.match(source, /<SlotToolbar/u, `${path} 没渲染共享工具条`)
  }
  // 服务窗用 services 变体（生命周期 + 调试控制 + 断点两颗）；运行 / 构建缺省是只有
  // 生命周期的 slot 变体，调试窗才用 debug 变体。
  const services = stripComments(sourceOf('services-pane.tsx'))
  assert.match(services, /breakpoints=\{\{ open: breakpointsOpen/u, '服务窗的断点两颗按钮仍由共享工具条渲染')
  assert.match(services, /variant="services"/u, '服务窗显式使用 services 变体（服务成员调试会话落在这里）')
  assert.doesNotMatch(services, /role="toolbar"|toolbarWrap|S\.toolbar/u, '服务窗不再自己画工具条壳')
})

check('★★ 控制台只在共用视图拼装点（右栏运行页不再内嵌控制台）', () => {
  /*
   * 用户 2026-12-11 反馈：运行配置面板下方那块输出区没必要（底部运行窗已经有），
   * 右栏运行页删掉内嵌控制台。控制台因此只剩一个消费者：四个窗口共用的
   * `session-views.tsx`。
   */
  const runPane = stripComments(sourceOf('run-pane.tsx'))
  assert.doesNotMatch(runPane, /from '\.\/console\/ConsoleSlot\.js'/u, '右栏运行页不再 import ConsoleSlot')
  assert.doesNotMatch(runPane, /<ConsoleSlot/u, '右栏运行页不再渲染 ConsoleSlot')

  // 全包只有一份 ConsoleSlot 定义；窗口侧只经 `session-views.tsx` 引用。
  const files = []
  /**
   * 递归收集 src/client 下的 tsx 文件。
   * @param dir - 绝对目录（URL）。
   */
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir))
      else if (entry.name.endsWith('.tsx')) files.push(new URL(entry.name, dir))
    }
  }
  walk(new URL('../../src/client/', import.meta.url))
  const definitions = files.filter((file) =>
    /export function ConsoleSlot/u.test(stripComments(readFileSync(file, 'utf8'))),
  )
  assert.equal(definitions.length, 1, `ConsoleSlot 只能有一份定义（实际 ${String(definitions.length)} 份）`)
  assert.match(
    definitions[0].pathname,
    /[\\/]console[\\/]ConsoleSlot\.tsx$/u,
    '唯一的 ConsoleSlot 必须仍在 console/ConsoleSlot.tsx',
  )
  const consumers = files.filter((file) => /<ConsoleSlot/u.test(stripComments(readFileSync(file, 'utf8'))))
  assert.deepEqual(
    consumers.map((file) => file.pathname.replace(/^.*[\\/]src[\\/]client[\\/]/u, '')).sort(),
    ['session-views.tsx'],
    '控制台只在共用视图拼装点（四个窗口都走它）',
  )
})

check('★★ 删除审计：服务窗旧右侧布局（页签条 / 详情行 / 工具栏壳）不在活代码里', () => {
  const services = stripComments(sourceOf('services-pane.tsx'))
  for (const probe of [
    'data-services-tab',
    'data-services-detail',
    'data-services-toolbar',
    'data-services-tab-error',
  ]) {
    assert.doesNotMatch(services, new RegExp(probe, 'u'), `${probe} 必须真的删除（spec §C：不许留成隐藏元素）`)
  }
  // 旧的「右侧自己的页签条 / 详情行」的样式与函数也一起删了。
  for (const legacy of ['tabBar', 'tabActive', 'headRow', 'detailBar', 'detailLabel', 'detailNote', 'consoleCol', 'noteOf']) {
    assert.doesNotMatch(services, new RegExp(`\\b${legacy}\\b`, 'u'), `旧的 ${legacy} 实现必须删除`)
  }
  // 服务窗自己不再画 role=tablist（会话页签 / 视图页签都归 SessionView）。
  assert.doesNotMatch(services, /role="tablist"/u, '服务窗不再自己画 tablist')
})

check('★ 左服务树保留：树的探针 / 状态点 / 选中 / 双击看控制台都还在', () => {
  const services = stripComments(sourceOf('services-pane.tsx'))
  for (const probe of [
    'data-services-tree',
    'data-services-row',
    'data-services-slot',
    'data-services-empty',
    'data-services-row-active',
    'data-services-slot-count',
    'data-services-origin-chip',
    'data-services-row-error-mark',
  ]) {
    assert.match(services, new RegExp(probe, 'u'), `服务树探针 ${probe} 丢了`)
  }
  assert.match(services, /dsh-runs-svc-dot/u, '服务树行仍按实例状态画状态点')
  assert.match(services, /onDoubleClick=\{\(\) => openConsole\(session\)\}/u, '双击服务行 = 看它的控制台')
  assert.match(services, /SplitHandle/u, '树 / 内容之间的分隔条保留')
})

// ───────────────── 纯函数：窗口 → 视图列表 ─────────────────

check('★★ windowViewsOf：服务窗与调试窗同一组视图（线程与变量 / 控制台），运行 / 构建单视图', () => {
  assert.deepEqual([...model.windowViewsOf('services')], ['threads', 'console'])
  assert.deepEqual([...model.windowViewsOf('debug')], [...model.windowViewsOf('services')])
  assert.deepEqual([...model.windowViewsOf('run')], ['console'])
  assert.deepEqual([...model.windowViewsOf('build')], ['console'])
})

// ───────────────── 文案清理：无引用键 + 8 语键集 ─────────────────

check('★★ 无引用的 `live.queue` 已从 8 份字典删除；8 语键集仍完全一致', () => {
  const reference = [...Object.keys(locale.zh)].sort()
  for (const [language, dictionary] of Object.entries(dictionaries)) {
    assert.deepEqual(
      [...Object.keys(dictionary)].sort(),
      reference,
      `${language} 字典键集与 zh 不一致（缺键 → 该条退回中文；多键 → 永远用不到）`,
    )
    assert.equal('live.queue' in dictionary, false, `${language} 里还有已无引用的 live.queue`)
  }
  assert.equal('live.queue' in locale.zh, false, 'zh 里还有 live.queue')
  assert.equal('live.queue' in locale.en, false, 'en 里还有 live.queue')
  // `live.queued`（不带排队序号）仍被运行配置面板使用，必须保留。
  assert.equal(typeof locale.zh['live.queued'], 'string')
  assert.equal(typeof locale.zh['svc.launchFailed'], 'string', '服务窗失败提示仍要可读')
})

// ───────────────── 执行 ─────────────────

let failed = 0
for (const { name, fn } of checks) {
  try {
    await fn()
    process.stdout.write(`  ✓ ${name}\n`)
  } catch (error) {
    failed += 1
    process.stdout.write(`  ✗ ${name}\n      ${error?.stack ?? String(error)}\n`)
  }
}
if (failed > 0) {
  process.stdout.write(`\n${String(failed)}/${String(checks.length)} failed\n`)
  process.exitCode = 1
} else {
  process.stdout.write(`\n${String(checks.length)} passed\n`)
}
