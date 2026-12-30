/**
 * **pass3 票 01：会话视图（会话页签 + 工具栏 + 视图页签）**的客户端回归。
 *
 * 取证分两层（spec pass3「Testing Decisions」）：
 *
 *   1. **纯函数**：槽位分组 → 会话页签（标题 / 顺序 / 一配置一页签）、状态点
 *      优先级（失败 > 运行中 > 已停止）、活动页签回落（记忆 → 最新存活 → 空态）、
 *      关页签只移除视图（重跑自动回来）、窗口 → 视图列表；
 *   2. **SSR**（`renderToStaticMarkup`）：页签集合与顺序、`role=tablist/tab/tabpanel`
 *      与 `aria-selected` / `aria-controls`、单视图窗口**没有**视图页签条、
 *      旧窗口头 / 槽位列表行的探针**缺席**、空态可读。
 *
 * ⚠️ 不写 DOM 事件测试（仓库没有 jsdom）：键盘（←/→/Home/End、Enter/Space）
 * 用「roving tabindex + 原生 button」实现，SSR 里断言 `tabindex` 的走位即可；
 * 真正的焦点移动进真机清单。
 *
 * 跑法：`npm test`（脚本先 build + tsc 到 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const routing = await import('../../.scratch/client/routing.js')
const model = await import('../../.scratch/client/client/session-view-model.js')
const { SessionView } = await import('../../.scratch/client/client/session-view.js')

const require_ = createRequire(import.meta.url)
const { createElement } = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')

// ───────────────────────── 夹具 ─────────────────────────

/**
 * 造一条最小的 run 记录（只带模型会读的字段）。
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
 * 造一个槽位分组（runs 已按 startedAt 倒序、latest = 第一条）。
 * @param slotKey - 槽位键。
 * @param runs - 该槽位的实例（任意顺序）。
 * @returns 槽位分组。
 */
function group(slotKey, runs) {
  const sorted = [...runs].sort((left, right) => right.startedAt - left.startedAt)
  return { slotKey, runs: sorted, latest: sorted[0] }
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

// ───────────────────────── 会话页签模型 ─────────────────────────

check('★ 槽位分组 → 会话页签：一个配置一个页签，标题取最新一条、按最近活动排序', () => {
  const runs = [
    run({ id: 'run_a_old', configId: 'cfg_a', label: 'Demo2', status: 'stopped', startedAt: 1 }),
    run({ id: 'run_a_new', configId: 'cfg_a', label: 'Demo2', status: 'running', startedAt: 3 }),
    run({ id: 'run_b', configId: 'cfg_b', label: 'XxxMain', status: 'stopped', startedAt: 2 }),
  ]
  const groups = routing.slotGroupsOf(runs, [{ id: 'cfg_a' }, { id: 'cfg_b' }], 'run')
  const tabs = model.sessionTabsOf(groups)
  assert.deepEqual(
    tabs.map((tab) => tab.slotKey),
    ['config:cfg_a', 'config:cfg_b'],
    '最新启动的会话排前面（分组的最近活动顺序即页签顺序）',
  )
  assert.deepEqual(
    tabs.map((tab) => tab.title),
    ['Demo2', 'XxxMain'],
    '标题 = 该槽位最新一条 run 的 label（不是槽位键、不是计数）',
  )
  assert.equal(tabs[0].latestRunId, 'run_a_new')
  assert.equal(tabs[0].live, true)
  assert.equal(tabs[1].live, false)
})

check('★ 重跑同一配置复用同一个页签：再启动只多一条历史实例，不多一个页签', () => {
  const before = model.sessionTabsOf(
    routing.slotGroupsOf(
      [run({ id: 'run_a_1', configId: 'cfg_a', startedAt: 1 })],
      [{ id: 'cfg_a' }],
      'run',
    ),
  )
  const after = model.sessionTabsOf(
    routing.slotGroupsOf(
      [
        run({ id: 'run_a_1', configId: 'cfg_a', startedAt: 1 }),
        run({ id: 'run_a_2', configId: 'cfg_a', status: 'running', startedAt: 5 }),
      ],
      [{ id: 'cfg_a' }],
      'run',
    ),
  )
  assert.equal(before.length, 1)
  assert.equal(after.length, 1, '同槽位再启动不能新增页签（spec §D：页签不随运行次数增长）')
  assert.equal(after[0].latestRunId, 'run_a_2')
})

check('★ 状态点：running / failed / stopped 三态映射', () => {
  assert.equal(model.dotOfRun(run({ status: 'running' })), 'running')
  assert.equal(model.dotOfRun(run({ status: 'starting' })), 'running', '启动中也算活着')
  assert.equal(model.dotOfRun(run({ status: 'queued' })), 'running', '排队中也算活着')
  assert.equal(model.dotOfRun(run({ status: 'stopping' })), 'running', '停止中仍算活着')
  assert.equal(model.dotOfRun(run({ status: 'failed' })), 'failed')
  assert.equal(model.dotOfRun(run({ status: 'stopped' })), 'stopped')
})

check('★ 状态点优先级：失败 > 运行中 > 已停止（混合取失败）', () => {
  assert.equal(model.sessionDotPriority(['stopped', 'running']), 'running')
  assert.equal(model.sessionDotPriority(['running', 'failed']), 'failed')
  assert.equal(model.sessionDotPriority(['stopped']), 'stopped')
  assert.equal(model.sessionDotPriority([]), 'stopped', '没有候选时保持「已停止」而不是瞎亮')
  // 同一槽位：最新的失败了、旧实例还在跑（重跑先停的过渡帧）→ 失败优先。
  assert.equal(
    model.sessionDotOf(
      group('config:a', [
        run({ id: 'new_failed', status: 'failed', startedAt: 2 }),
        run({ id: 'old_running', status: 'running', startedAt: 1 }),
      ]),
    ),
    'failed',
  )
  // 历史失败不参与：失败后再跑成功，页签必须回到运行中（否则永远红着）。
  assert.equal(
    model.sessionDotOf(
      group('config:a', [
        run({ id: 'new_running', status: 'running', startedAt: 2 }),
        run({ id: 'old_failed', status: 'failed', startedAt: 1 }),
      ]),
    ),
    'running',
  )
  // 历史失败 + 最新已停止 → 已停止（失败标记属于那一次实例，不是槽位的永久标签）。
  assert.equal(
    model.sessionDotOf(
      group('config:a', [
        run({ id: 'new_stopped', status: 'stopped', startedAt: 2 }),
        run({ id: 'old_failed', status: 'failed', startedAt: 1 }),
      ]),
    ),
    'stopped',
  )
})

check('★ 活动页签回落：记忆命中 → 最新存活 → 最新页签 → 空', () => {
  const tabs = model.sessionTabsOf([
    group('config:new_stopped', [run({ id: 'r1', status: 'stopped', startedAt: 3 })]),
    group('config:older_live', [run({ id: 'r2', status: 'running', startedAt: 2 })]),
    group('config:oldest', [run({ id: 'r3', status: 'stopped', startedAt: 1 })]),
  ])
  assert.equal(model.activeSessionKeyOf(tabs, 'config:oldest'), 'config:oldest', '记忆命中就用记忆')
  assert.equal(
    model.activeSessionKeyOf(tabs, 'config:gone'),
    'config:older_live',
    '记忆失效 → 回落到最新的**存活**会话（不是最新的已停止会话）',
  )
  assert.equal(model.activeSessionKeyOf(tabs, undefined), 'config:older_live')
  const allStopped = model.sessionTabsOf([
    group('config:b', [run({ id: 'r4', status: 'stopped', startedAt: 2 })]),
    group('config:a', [run({ id: 'r5', status: 'stopped', startedAt: 1 })]),
  ])
  assert.equal(model.activeSessionKeyOf(allStopped, 'config:gone'), 'config:b', '没有存活会话 → 最新页签')
  assert.equal(model.activeSessionKeyOf([], 'config:a'), undefined, '没有页签 → 空态，不硬选')
})

check('★ 关页签只移除视图：同一实例不再出现；重跑（新 run id）自动回来', () => {
  const groups = routing.slotGroupsOf(
    [
      run({ id: 'run_a', configId: 'cfg_a', status: 'running', startedAt: 2 }),
      run({ id: 'run_b', configId: 'cfg_b', status: 'stopped', startedAt: 1 }),
    ],
    [{ id: 'cfg_a' }, { id: 'cfg_b' }],
    'run',
  )
  const closed = new Map([['config:cfg_a', 'run_a']])
  const afterClose = model.sessionTabsOf(groups, closed)
  assert.deepEqual(afterClose.map((tab) => tab.slotKey), ['config:cfg_b'], '关掉的页签从条上消失')
  assert.equal(
    model.activeSessionKeyOf(afterClose, 'config:cfg_a'),
    'config:cfg_b',
    '关掉的正是活动页签时，回落到最新剩余会话（不写记忆，spec §D）',
  )

  // 同一配置重跑：新 run id；旧关闭记录不该把新会话挡在门外。
  const rerunGroups = routing.slotGroupsOf(
    [
      run({ id: 'run_a', configId: 'cfg_a', status: 'running', startedAt: 2 }),
      run({ id: 'run_a_next', configId: 'cfg_a', status: 'running', startedAt: 5 }),
      run({ id: 'run_b', configId: 'cfg_b', status: 'stopped', startedAt: 1 }),
    ],
    [{ id: 'cfg_a' }, { id: 'cfg_b' }],
    'run',
  )
  assert.deepEqual(
    model.sessionTabsOf(rerunGroups, closed).map((tab) => tab.slotKey),
    ['config:cfg_a', 'config:cfg_b'],
    '重跑拿到新的 run id → 用户关掉的页签自动重新出现（页签身份是槽位，不是实例）',
  )
})

check('★ 视图 id 守卫：受控视图回调把 string 收窄成 SessionViewId（不写 as 断言）', () => {
  assert.equal(model.isSessionViewId('threads'), true)
  assert.equal(model.isSessionViewId('console'), true)
  assert.equal(model.isSessionViewId('output'), false)
})

check('★ 窗口 → 视图列表：调试窗 / 服务窗 = 线程与变量 + 控制台；运行 / 构建 = 控制台单视图（spec pass3 §B）', () => {
  assert.deepEqual([...model.windowViewsOf('run')], ['console'])
  assert.deepEqual([...model.windowViewsOf('build')], ['console'])
  assert.deepEqual(
    [...model.windowViewsOf('debug')],
    ['threads', 'console'],
    '票 02：线程与变量在前（第一个默认选中），控制台第二',
  )
  assert.deepEqual(
    [...model.windowViewsOf('services')],
    ['threads', 'console'],
    '票 03：服务窗与调试窗是同一组视图（左侧服务树保留，右侧复用同一个会话视图）',
  )
})

// ───────────────────────── SSR：会话视图 ─────────────────────────

/** 两个会话（一个运行中、一个失败），活动页签 = 第一个。 */
const TWO_SESSIONS = [
  { slotKey: 'config:demo2', title: 'Demo2', dot: 'running', latestRunId: 'run_a', live: true },
  { slotKey: 'config:xxx', title: 'XxxMain', dot: 'failed', latestRunId: 'run_b', live: false },
]

/**
 * 渲染一次会话视图。
 * @param overrides - 覆盖 props。
 * @returns HTML。
 */
function renderView(overrides = {}) {
  const views = overrides.views ?? [
    { id: 'console', label: '控制台', content: createElement('div', { 'data-test-content': '' }, 'out') },
  ]
  return renderToStaticMarkup(
    createElement(SessionView, {
      windowId: 'run',
      sessions: TWO_SESSIONS,
      activeKey: 'config:demo2',
      onSelect: () => undefined,
      onClose: () => undefined,
      // 关闭图标由调用方给（生产是平台 IconCloseOutline*）；这里给个占位节点。
      closeIcon: createElement('span', { 'data-test-close-icon': '' }),
      onContextMenu: () => undefined,
      actions: createElement('div', { 'data-test-toolbar': '' }, 'toolbar'),
      views,
      ...overrides,
    }),
  )
}

/**
 * 切出一个页签的 HTML 片段（到下一个页签 / 页签条结束为止）。
 * @param html - 渲染结果。
 * @param slotKey - 槽位键。
 * @returns 片段。
 */
function sessionSegment(html, slotKey) {
  const starts = [...html.matchAll(/data-runs-session-tab="([^"]+)"/g)].map((match) => ({
    id: match[1],
    start: match.index,
  }))
  const index = starts.findIndex((entry) => entry.id === slotKey)
  assert.ok(index >= 0, `渲染结果里没有 ${slotKey} 页签`)
  const end = index + 1 < starts.length ? starts[index + 1].start : html.indexOf('</div></div>', starts[index].start)
  return html.slice(starts[index].start, end)
}

check('★★ SSR：会话页签集合 / 顺序 / 选中态 / 状态点（一个运行配置一个页签）', () => {
  const html = renderView()
  // 页签条 + 两个会话页签（单视图窗口没有视图页签 → role=tab 只有两个）。
  assert.match(html, /data-runs-session-tabs=""/)
  assert.equal(html.match(/role="tab"/g)?.length, 2, '单视图窗口只有两个会话页签')
  assert.deepEqual(
    [...html.matchAll(/data-runs-session-tab="([^"]+)"/g)].map((match) => match[1]),
    ['config:demo2', 'config:xxx'],
    '页签顺序 = 模型给的最近活动顺序',
  )
  assert.deepEqual(
    [...html.matchAll(/class="dsh-runs-session-tab-label">([^<]*)</g)].map((match) => match[1]),
    ['Demo2', 'XxxMain'],
  )
  // aria-selected 只有活动页签是 true；另一个是 roving tabindex -1。
  assert.equal(html.match(/aria-selected="true"/g)?.length, 1)
  assert.match(sessionSegment(html, 'config:demo2'), /aria-selected="true"/)
  assert.match(sessionSegment(html, 'config:xxx'), /aria-selected="false"/)
  assert.match(sessionSegment(html, 'config:demo2'), /tabindex="0"/)
  assert.match(sessionSegment(html, 'config:xxx'), /tabindex="-1"/)
  // 状态点：运行中 / 失败都在 DOM 上（SSR 探针）。
  assert.match(sessionSegment(html, 'config:demo2'), /data-runs-session-dot="running"/)
  assert.match(sessionSegment(html, 'config:xxx'), /data-runs-session-dot="failed"/)
  // aria-controls 指向会话面板，面板是 tabpanel。
  for (const key of ['config:demo2', 'config:xxx']) {
    assert.match(sessionSegment(html, key), /aria-controls="dsh-runs-session-run-panel"/)
  }
  assert.match(html, /role="tabpanel"/)
  assert.match(html, /id="dsh-runs-session-run-panel"/)
  assert.match(html, /aria-labelledby="dsh-runs-session-run-tab-config-demo2"/, '面板标到活动页签')
})

check('★★ SSR：工具栏紧跟在会话页签下、内容仍在（运行 / 构建窗的骨架）', () => {
  const html = renderView()
  assert.match(html, /data-runs-session-toolbar=""/, '第二行是工具栏')
  assert.match(html, /data-test-toolbar=""/, '工具栏内容由调用方塞进来（SlotToolbar）')
  assert.match(html, /data-runs-session-body=""/, '内容区存在')
  assert.match(html, /data-test-content=""/, '当前视图的正文渲染出来')
  // 顺序：会话页签条 → 面板（工具栏）→ 内容。
  const order = [
    html.indexOf('data-runs-session-tabs='),
    html.indexOf('data-runs-session-toolbar='),
    html.indexOf('data-runs-session-body='),
  ]
  assert.ok(order[0] < order[1] && order[1] < order[2], '页签 → 工具栏 → 内容的顺序不能乱')
})

check('★★ SSR：单视图窗口**没有**视图页签条（运行 / 构建 / 票 01 的调试窗）', () => {
  const html = renderView()
  assert.doesNotMatch(html, /data-runs-session-views=""/, '单视图不能画空的视图页签条')
  assert.doesNotMatch(html, /data-runs-session-view-tab=/)
  assert.doesNotMatch(html, /role="tablist"[^>]*aria-label="视图页签"/u)
})

check('★ SSR：≥2 个视图时才画视图页签条，默认选中第一个（票 02 的调试窗走这里）', () => {
  const html = renderView({
    windowId: 'debug',
    views: [
      { id: 'threads', label: '线程与变量', content: createElement('div', { 'data-test-threads': '' }, 'frames') },
      { id: 'console', label: '控制台', content: createElement('div', { 'data-test-console': '' }, 'log') },
    ],
  })
  assert.match(html, /data-runs-session-views=""/, '两个视图才出现第三条页签行')
  assert.deepEqual(
    [...html.matchAll(/data-runs-session-view-tab="([^"]+)"/g)].map((match) => match[1]),
    ['threads', 'console'],
    '视图页签顺序 = 窗口声明的顺序',
  )
  assert.match(html, /data-test-threads=""/, '默认选中第一个视图（线程与变量）')
  assert.doesNotMatch(html, /data-test-console=""/, '同一时刻只渲染当前视图的正文')
  assert.match(html, /aria-controls="dsh-runs-session-debug-view-panel"/)
  assert.match(html, /aria-labelledby="dsh-runs-session-debug-view-tab-threads"/)
})

check('★ SSR：没有会话时是可读空态（说明下一步做什么），不画空 tablist', () => {
  const html = renderView({ sessions: [], activeKey: undefined })
  assert.match(html, /data-runs-session-empty=""/)
  assert.match(html, /role="status"/)
  assert.match(html, /这个窗口还没有会话/, '空态标题（无 locale 服务时回退 zh）')
  assert.match(html, /在「运行」页启动一个运行配置后/u, '空态要说明下一步做什么')
  assert.doesNotMatch(html, /role="tablist"/, '空态不画空的 tablist')
  assert.doesNotMatch(html, /data-runs-session-toolbar=""/)
})

check('★ 工具栏下方不再画启动尝试条：错误只进控制台（2026-12-09 用户要求）', () => {
  const html = renderView()
  assert.doesNotMatch(html, /data-runs-session-banner=""|dsh-runs-session-banner/u, '会话视图不再有失败条 / 尝试条的位置')
  const order = [
    html.indexOf('data-runs-session-tabs='),
    html.indexOf('data-runs-session-toolbar='),
    html.indexOf('data-runs-session-body='),
  ]
  assert.ok(order.every((index) => index >= 0), '页签 → 工具栏 → 内容三段都要在')
  assert.deepEqual([...order].sort((left, right) => left - right), order, '页签 → 工具栏 → 内容')
})

check('★★ 票 01：preparing 尝试的页签立即显示「正在启动…」（点 + 文字 + 可访问名称）', () => {
  const sessions = [
    {
      slotKey: 'config:demo2',
      title: 'Demo2',
      dot: 'running',
      identity: 'attempt:config:demo2:10',
      live: true,
      preparing: true,
    },
  ]
  const html = renderView({ sessions, activeKey: 'config:demo2' })
  const segment = sessionSegment(html, 'config:demo2')
  assert.match(segment, /data-runs-session-preparing=""/, 'preparing 尝试的页签要有独立探针（SSR 断言）')
  assert.match(segment, /正在启动…/u, '页签上直接显示「正在启动…」（不是泛泛的「运行中」）')
  assert.match(segment, /data-runs-session-dot="running"/, 'preparing 显示运行中点')
  assert.match(segment, /title="Demo2 · 正在启动…"/u, '读屏名称也要说明正在启动')
})

check('★ 票 01：failed 尝试的页签用失败点（没有 preparing 提示）', () => {
  const sessions = [
    {
      slotKey: 'config:demo2',
      title: 'Demo2',
      dot: 'failed',
      identity: 'attempt:config:demo2:10',
      live: false,
    },
  ]
  const html = renderView({ sessions, activeKey: 'config:demo2' })
  const segment = sessionSegment(html, 'config:demo2')
  assert.match(segment, /data-runs-session-dot="failed"/)
  assert.doesNotMatch(segment, /data-runs-session-preparing=""|正在启动…/u)
  assert.match(segment, /title="Demo2 · 已失败"/u)
})

check('★★ 删除断言：旧窗口头 / 槽位列表行 / 控制台底栏的探针都不在会话视图里', () => {
  const html = renderView()
  // 旧骨架（窗口头：槽位名 + 状态点）。
  for (const probe of ['dsh-wb-window-head', 'dsh-wb-window-slot', 'data-wb-window-dot', 'data-wb-window-status']) {
    assert.doesNotMatch(html, new RegExp(probe), `${probe} 必须真的删除（spec §C，不许留成隐藏元素）`)
  }
  // 旧槽位列表行（含计数 chip）。
  for (const probe of [
    'data-runs-window-rows',
    'data-runs-window-slot',
    'data-runs-window-slot-count',
    'data-runs-window-slot-member',
  ]) {
    assert.doesNotMatch(html, new RegExp(probe), `${probe} 必须真的删除（spec §C，不许留成隐藏元素）`)
  }
  // 旧骨架的底部分栏（控制台槽位）。
  for (const probe of ['dsh-wb-window-console', 'data-wb-console-slot']) {
    assert.doesNotMatch(html, new RegExp(probe), '底部分栏必须删除：控制台已是会话视图里的一个视图')
  }
})

// ───────────────────────── 执行 ─────────────────────────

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
