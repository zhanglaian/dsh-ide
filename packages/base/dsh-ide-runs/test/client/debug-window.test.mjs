/**
 * **pass3 票 02：调试窗按 IDEA 重排（线程与变量 / 控制台两个视图）** 的客户端回归
 * —— 纯函数与删除审计部分。
 *
 * 依据 `.scratch/devtools-ux-pass3/spec.md` §B/§C/§D/§E 与「Testing Decisions」。
 * 真实窗口的 SSR（两个视图页签、默认选中、工具条八颗、运行/构建无视图页签条）在
 * `test/client/bundle.test.mjs`：那边用平台种子模块的替身装载 bundle，才能直接
 * 渲染 `pane.Component`（本仓库没有 jsdom，也不在 Node 里加载平台 primitives）。
 *
 * 本文件负责：
 *   1. `windowViewsOf()`：debug = 2 个视图且顺序固定，run/build = 1 个；
 *   2. 调试工具条可用性矩阵 `debugToolbarActionsOf()`：IDEA 八颗动作的启用/禁用
 *      与禁用原因（每个禁用态都要能解释）；
 *   3. 视图切换的 tabpanel 结构（`SessionView.defaultViewId` seam）；
 *   4. 源码审计：旧全宽求值横条 / 「变量」按钮的文案与样式真的删了（spec §C.3/§C.4）。
 *
 * 跑法：`npm test`（脚本先 build + tsc 到 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const model = await import('../../.scratch/client/client/session-view-model.js')
const toolbarModel = await import('../../.scratch/client/client/debug-view/toolbar-model.js')
const debugStore = await import('../../.scratch/client/client/debug-store.js')
const debugWindow = await import('../../.scratch/client/client/debug-window-target.js')
const idleText = await import('../../.scratch/client/client/debug-view/idle-text.js')
const { SessionView } = await import('../../.scratch/client/client/session-view.js')
const { devT } = await import('../../.scratch/client/client/dev-text.js')
const { ToolButton } = await import('../../.scratch/client/client/debug-view/tool-button.js')

const require_ = createRequire(import.meta.url)
const React = require_('react')
const { renderToStaticMarkup } = require_('react-dom/server')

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

// ───────────────────────── 纯函数：窗口 → 视图列表 ─────────────────────────

check('★★ windowViewsOf：调试窗 / 服务窗 = 线程与变量 + 控制台（顺序固定，第一个默认选中）', () => {
  assert.deepEqual([...model.windowViewsOf('debug')], ['threads', 'console'], 'spec §B：调试窗两个视图，线程与变量在前')
  assert.deepEqual([...model.windowViewsOf('run')], ['console'], '运行窗单视图（不画视图页签条）')
  assert.deepEqual([...model.windowViewsOf('build')], ['console'], '构建窗单视图（不画视图页签条）')
  assert.deepEqual(
    [...model.windowViewsOf('services')],
    ['threads', 'console'],
    'pass3 票 03：服务窗与调试窗是同一组视图（右侧复用同一个 SessionView）',
  )
})

// ───────────────────────── 纯函数：调试工具条动作矩阵 ─────────────────────────

/** 全部可用的槽位动作矩阵（各用例按需覆盖）。 */
const ALL_ACTIONS = { canRun: true, canDebug: true, canStop: true, canRerun: true }

/**
 * 把矩阵折成 `id → matrix item` 的查询器。
 * @param phase - 调试阶段。
 * @param extra - 覆盖其余输入。
 * @returns 按 id 取矩阵项的 Map。
 */
function matrixOf(phase, extra = {}) {
  const list = toolbarModel.debugToolbarActionsOf({
    phase,
    breakpointCount: 0,
    muted: false,
    busy: false,
    actions: ALL_ACTIONS,
    ...extra,
  })
  return new Map(list.map((action) => [action.id, action]))
}

check('★★ 调试工具条动作集合 = 八颗，顺序固定（重启/停止/继续/暂停/步过/步入/步出/静音断点）', () => {
  const list = toolbarModel.debugToolbarActionsOf({
    phase: 'paused',
    breakpointCount: 1,
    muted: false,
    busy: false,
    actions: ALL_ACTIONS,
  })
  assert.deepEqual(
    list.map((action) => action.id),
    ['rerun', 'stop', 'resume', 'pause', 'over', 'into', 'out', 'mute'],
  )
})

check('★★ 调试窗启动 / 重启互斥交替：无活实例只给启动（调试模式），有活实例只给重启', () => {
  const stopped = toolbarModel.debugToolbarActionsOf({
    phase: 'detached',
    breakpointCount: 0,
    muted: false,
    busy: false,
    actions: { ...ALL_ACTIONS, canStop: false },
  })
  assert.deepEqual(
    stopped.map((action) => action.id),
    ['start', 'stop', 'resume', 'pause', 'over', 'into', 'out', 'mute'],
    '没有活实例：启动出现，重启不出现',
  )
  assert.equal(stopped.find((action) => action.id === 'start').enabled, true, '可调试配置 → 启动可点')
  assert.equal(stopped.find((action) => action.id === 'stop').enabled, false)
  assert.equal(stopped.some((action) => action.id === 'rerun'), false)

  const live = toolbarModel.debugToolbarActionsOf({
    phase: 'paused',
    breakpointCount: 0,
    muted: false,
    busy: false,
    actions: ALL_ACTIONS,
  })
  assert.deepEqual(
    live.map((action) => action.id),
    ['rerun', 'stop', 'resume', 'pause', 'over', 'into', 'out', 'mute'],
    '有活实例：重启出现，启动不出现',
  )
  assert.equal(live.some((action) => action.id === 'start'), false)

  const noDebug = toolbarModel.debugToolbarActionsOf({
    phase: 'detached',
    breakpointCount: 0,
    muted: false,
    busy: false,
    actions: { ...ALL_ACTIONS, canStop: false, canDebug: false },
  })
  const start = noDebug.find((action) => action.id === 'start')
  assert.equal(start.enabled, false, '配置不可调试时启动禁用')
  assert.equal(start.reason, 'noStart')
})

check('★★ 调试窗「启动调试」接到调试模式，热更新开关接到同一 toggleDev', () => {
  const source = readFileSync(new URL('../../src/client/debug-view/slot-toolbar.tsx', import.meta.url), 'utf8')
  assert.match(source, /<DebugToolbar[\s\S]*?onStart=\{onDebug\}/u, '调试窗启动必须走 onDebug（mode=debug）')
  assert.match(
    source,
    /<DebugToolbar[\s\S]*?onToggleDev=\{onToggleDev\}/u,
    '调试窗热更新开关必须接 onToggleDev（与运行 / 服务窗同一开关）',
  )
})

check('★ 暂停态：继续 / 步进三颗可用；暂停不可用（原因：已经暂停）', () => {
  const matrix = matrixOf('paused', { breakpointCount: 1 })
  for (const id of ['resume', 'over', 'into', 'out']) {
    assert.equal(matrix.get(id).enabled, true, `暂停时 ${id} 必须可点`)
    assert.equal(matrix.get(id).reason, undefined)
  }
  assert.equal(matrix.get('pause').enabled, false)
  assert.equal(matrix.get('pause').reason, 'alreadyPaused')
  assert.equal(matrix.get('stop').enabled, true, '有活实例时停止可点（可停性来自 servicesActionsOf）')
  assert.equal(matrix.get('rerun').enabled, true)
})

check('★ 运行态：暂停可点；继续 / 步进不可用（原因：程序未暂停）', () => {
  const matrix = matrixOf('running')
  assert.equal(matrix.get('pause').enabled, true)
  for (const id of ['resume', 'over', 'into', 'out']) {
    assert.equal(matrix.get(id).enabled, false, `运行中 ${id} 不该可点`)
    assert.equal(matrix.get(id).reason, 'notPaused')
  }
})

check('★ 未连接调试器：暂停不可用（原因：调试器还没连上）', () => {
  const matrix = matrixOf('detached')
  assert.equal(matrix.get('pause').enabled, false)
  assert.equal(matrix.get('pause').reason, 'notAttached')
  assert.equal(matrix.get('resume').reason, 'notPaused')
})

check('★ 静音断点：没有断点 → 禁用并说明；有断点 → 开关态跟着 muted 走', () => {
  const none = matrixOf('paused')
  assert.equal(none.get('mute').enabled, false)
  assert.equal(none.get('mute').reason, 'noBreakpoints')

  const muted = matrixOf('paused', { breakpointCount: 3, muted: true })
  assert.equal(muted.get('mute').enabled, true)
  assert.equal(muted.get('mute').active, true, '静音中 = 按下态（aria-pressed）')

  const unmuted = matrixOf('paused', { breakpointCount: 3, muted: false })
  assert.equal(unmuted.get('mute').enabled, true)
  assert.equal(unmuted.get('mute').active, false)
})

check('★ 槽位动作不可用：停止 / 重启 / 启动禁用，原因种类可解释（notRunning / noRerun / noStart）', () => {
  const liveNoRerun = matrixOf('paused', { actions: { ...ALL_ACTIONS, canRerun: false } })
  assert.equal(liveNoRerun.get('stop').enabled, true)
  assert.equal(liveNoRerun.get('rerun').enabled, false)
  assert.equal(liveNoRerun.get('rerun').reason, 'noRerun')

  const matrix = matrixOf('paused', { actions: { ...ALL_ACTIONS, canStop: false, canDebug: false } })
  assert.equal(matrix.get('stop').enabled, false)
  assert.equal(matrix.get('stop').reason, 'notRunning')
  assert.equal(matrix.get('start').enabled, false)
  assert.equal(matrix.get('start').reason, 'noStart')
  assert.equal(matrix.get('rerun'), undefined)
})

check('★★ busy：上一动作没结算时八颗全灭，原因统一是 busy（防连点优先于其它原因）', () => {
  const list = toolbarModel.debugToolbarActionsOf({
    phase: 'paused',
    breakpointCount: 3,
    muted: false,
    busy: true,
    actions: ALL_ACTIONS,
  })
  for (const action of list) {
    assert.equal(action.enabled, false, `${action.id} 在 busy 时不能可点`)
    assert.equal(action.reason, 'busy', `${action.id} 的禁用原因必须是 busy 优先`)
  }
})

check('★ 每个禁用原因都有 zh/en 文案（不会在按钮上露出空 reason）', () => {
  // `REASON_KEYS` 的类型是 `Record<DebugToolbarReason, DevLocaleKey>`（编译期保证
  // 每个原因都有键）；这里再确认这些键在 `dev-text.ts` 里真的取得到文案。
  for (const key of [
    'services.why.busy',
    'services.why.notPaused',
    'services.why.notAttached',
    'services.why.paused',
    'services.why.noBreakpoints',
    'services.why.notRunning',
    'services.why.noStart',
    'services.why.noRerun',
  ]) {
    const text = devT(key)
    assert.equal(typeof text, 'string', `${key} 缺文案`)
    assert.ok(text.length > 0, `${key} 不能是空字符串`)
    assert.ok(!text.startsWith('services.'), `${key} 不能把键名当文案（说明字典里没有它）`)
  }
})

check('★★ 开关型按钮选中态明显：平台 active 底色 + 描边 + 品牌色（忽略断点选中时一眼可见）', () => {
  const render = (active) =>
    renderToStaticMarkup(
      React.createElement(
        ToolButton,
        { label: active ? '取消静音断点' : '静音断点（不让程序停）', disabled: false, active, name: 'mute', onClick: () => undefined },
        React.createElement('span', null, 'x'),
      ),
    )
  const on = render(true)
  assert.match(on, /aria-pressed="true"/, '选中态写进 aria-pressed')
  assert.match(on, /--dsw-alias-button-ghost-active-fill/u, '选中态有平台 active 底色')
  assert.match(on, /--dsw-alias-button-ghost-active-border/u, '选中态有可见描边')
  assert.match(on, /--dsw-alias-brand-primary/u, '选中态图标用品牌色，不能只有很淡的底色')
  const off = render(false)
  assert.match(off, /aria-pressed="false"/)
  assert.doesNotMatch(off, /ghost-active-fill|ghost-active-border/u, '未选中态不画选中样式')
})

// ───────────────────────── SSR：视图切换的 tabpanel（无 jsdom）─────────────────────────

check('★★ SSR：切到「控制台」视图后控制台正文在 tabpanel 里（defaultViewId seam）', () => {
  // 仓库没有 jsdom：用 `SessionView` 的 `defaultViewId` 把「用户点了控制台页签」的
  // 最终状态直接渲染出来（与票 01 同一取证法），断言另一个 tabpanel 的内容与选中态。
  const theme = [
    {
      id: 'threads',
      label: devT('services.tab.threads'),
      content: React.createElement('div', { 'data-test-threads': '' }),
    },
    {
      id: 'console',
      label: devT('services.tab.console'),
      content: React.createElement('div', { 'data-test-console': '' }),
    },
  ]
  const render = (extra) =>
    renderToStaticMarkup(
      React.createElement(SessionView, {
        windowId: 'debug',
        sessions: [
          { slotKey: 'config:cfg_demo', title: 'Demo2', dot: 'running', latestRunId: 'run_demo', live: true },
        ],
        activeKey: 'config:cfg_demo',
        onSelect: () => undefined,
        actions: React.createElement('div', { 'data-test-toolbar': '' }),
        views: theme,
        ...extra,
      }),
    )

  // 缺省 = 第一个视图（线程与变量）。
  const initial = render({})
  assert.match(initial, /aria-selected="true"[^>]*data-runs-session-view-tab="threads"/)
  assert.match(initial, /data-test-threads=""/)
  assert.doesNotMatch(initial, /data-test-console=""/)

  // 默认视图覆盖成 console = 切换到控制台后的样子：控制台正文在 tabpanel 里。
  const switched = render({ defaultViewId: 'console' })
  assert.match(switched, /aria-selected="true"[^>]*data-runs-session-view-tab="console"/)
  assert.match(switched, /aria-labelledby="dsh-runs-session-debug-view-tab-console"/)
  assert.match(switched, /data-test-console=""/, '切到控制台后它的正文在 tabpanel 里')
  assert.doesNotMatch(switched, /data-test-threads=""/, '同一时刻只渲染当前视图的正文')
})

// ───────────────────── 自动打开调试窗的时机（焦点不被自己抢走） ─────────────────────

check('★★ 自动开窗：只在**进入**暂停时；选栈帧 / 选线程再推 paused 不抢焦点', () => {
  const base = {
    breakpoints: [],
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
  }
  const running = { ...base, phase: 'running' }
  const paused = { ...base, phase: 'paused' }
  const pausedAgain = { ...base, phase: 'paused', frameIndex: 1 }
  assert.equal(debugStore.opensDebugPaneOn(undefined, paused), true, '第一次收到 paused（新 attach）要打开窗口')
  assert.equal(debugStore.opensDebugPaneOn(running, paused), true, 'running → paused（断点 / 暂停）要打开窗口')
  assert.equal(debugStore.opensDebugPaneOn(paused, pausedAgain), false, '选栈帧 / 选线程的 paused 帧不能再次抢焦点')
  assert.equal(debugStore.opensDebugPaneOn(paused, paused), false)
  assert.equal(debugStore.opensDebugPaneOn(paused, running), false)
})

check('★★ debugWindowOf：普通 debug 实例 → 调试窗；服务成员 → 服务窗；没有活 debug 实例 → 不抢窗', () => {
  /**
   * 造一条路由判定需要的最小 run。
   * @param over - 覆盖字段。
   * @returns RunRecord 片段。
   */
  const run = (over = {}) => ({
    id: 'run_demo',
    kind: 'maven',
    module: '',
    label: 'demo',
    status: 'running',
    startedAt: 1,
    mode: 'debug',
    configId: 'cfg_demo',
    ...over,
  })
  /** 最小配置。 */
  const config = (over = {}) => ({ id: 'cfg_demo', ...over })

  assert.equal(debugWindow.debugWindowOf([run()], [config()]), 'debug', '普通调试进调试窗')
  assert.equal(
    debugWindow.debugWindowOf([run()], [config({ serviceMember: true })]),
    'services',
    '服务成员的调试实例只在服务窗（routing.ts 的优先级）',
  )
  assert.equal(debugWindow.debugWindowOf([run({ status: 'stopped' })], [config()]), undefined, '已停止的实例不抢窗')
  assert.equal(debugWindow.debugWindowOf([run({ mode: 'run' })], [config()]), undefined, '普通运行不是调试会话')
  assert.equal(
    debugWindow.debugWindowOf([run({ origin: { source: 'maven' } })], [config()]),
    undefined,
    'Maven 来源的实例归构建窗（只有控制台），不抢它的焦点',
  )
  assert.equal(debugWindow.debugWindowOf([], []), undefined, '没有活实例时什么都不开（启动路径已经路由过）')
  assert.equal(
    debugWindow.debugWindowOf(
      [run({ id: 'run_old', startedAt: 1 }), run({ id: 'run_new', startedAt: 9, configId: 'cfg_svc' })],
      [config(), config({ id: 'cfg_svc', serviceMember: true })],
    ),
    'services',
    '多条活实例时按最近启动的那条决定窗口',
  )
})

check('★ 调试动作按实例路由选窗口（不再写死服务窗，也不写死调试窗）', () => {
  const source = readFileSync(new URL('../../src/client/index.tsx', import.meta.url), 'utf8')
  const block = /setOpenDebugPane\(\(sessionId\) => \{([\s\S]*?)\n\s*\}\)/u.exec(source)?.[1] ?? ''
  assert.match(block, /debugWindowOf\(liveRunsOf\(sessionId\), launchConfigsOf\(sessionId\)\)/u, '必须按活实例 + 配置算窗口')
  assert.match(block, /openPane\?\.\(target\)/u, '打开算出来的窗口')
  assert.doesNotMatch(block, /openPane\?\.\('services'\)/u, '不能无条件把暂停带到服务窗')
  assert.doesNotMatch(block, /openPane\?\.\('debug'\)/u, '也不能无条件打开调试窗（服务成员会得到空窗）')
  assert.match(block, /if \(target === 'services'\) setServicesView\('threads'\)/u, '服务窗落到线程与变量')
})

check('★ 非暂停态说明按阶段区分：已退出 / 未连接 / 连接中，不再一律说「未暂停」', () => {
  assert.match(idleText.debugIdleTextOf('exited'), /结束/u, 'exited 要说会话已结束')
  assert.match(idleText.debugIdleTextOf('detached'), /未连接/u, 'detached 要说调试器没连上')
  assert.match(idleText.debugIdleTextOf('attaching'), /连接/u, 'attaching 要说正在连接')
  assert.equal(idleText.debugIdleTextOf('running'), devT('services.notPaused'), 'running 才是「未暂停」')
})

check('★★ 会话结束后旧 pause 不再算数：exited / detached 不能继续画编辑器暂停行', () => {
  const stale = {
    phase: 'detached',
    pause: { reason: 'breakpoint', path: 'test/demo.java', line: 6 },
    breakpoints: [],
    frames: [],
    variables: [],
    threads: [],
    frameIndex: 0,
  }
  assert.equal(debugStore.pausedOf(stale), undefined, 'detached 即使带着旧 pause 也要忽略')
  assert.equal(debugStore.pausedOf({ ...stale, phase: 'exited' }), undefined, 'exited 同理')
  assert.equal(debugStore.pausedOf({ ...stale, phase: 'paused' })?.line, 6, '只有 paused 才返回暂停位置')
})

check('★★ 步进 / 继续 / 暂停不把远程快照写回 store（否则会盖掉流里的新行号）', () => {
  const source = readFileSync(new URL('../../src/client/debug-store.ts', import.meta.url), 'utf8')
  for (const name of ['continueDebug', 'pauseDebug', 'stepDebug']) {
    const body = new RegExp(`export async function ${name}[\\s\\S]*?\\n\\}`, 'u').exec(source)?.[0] ?? ''
    assert.ok(body.length > 0, `${name} 没找到`)
    assert.doesNotMatch(body, /setState\(/u, `${name} 不能拿远程返回值写状态：它可能是 StepEvent 之前的旧快照`)
  }
})

// ───────────────────────── 源码审计：旧结构不是藏起来 ─────────────────────────

check('★★ 源码审计：全宽求值横条 / 「变量」按钮的文案与样式真的删了（spec §C.3/§C.4）', () => {
  /**
   * 剥掉注释再扫：删除审计只看**活代码**，注释里提到旧键名不算残留
   * （根级闸门也是这个口径）。
   * @param source - 源码文本。
   * @returns 去掉块注释与整行注释的文本。
   */
  const stripComments = (source) =>
    source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')

  const devText = stripComments(readFileSync(new URL('../../src/client/dev-text.ts', import.meta.url), 'utf8'))
  assert.doesNotMatch(devText, /services\.evaluateScope/u, '「变量」按钮的文案键必须删除（无引用者一并删）')

  const variables = stripComments(
    readFileSync(new URL('../../src/client/debug-view/variables-view.tsx', import.meta.url), 'utf8'),
  )
  assert.doesNotMatch(variables, /evalScope/u, '「变量」按钮的样式 / 元素必须从变量面板删除')
  assert.doesNotMatch(variables, /services\.evaluateScope/u)
  assert.match(variables, /services\.evaluateHint/u, '求值输入的占位文案要保留（票面）')
  assert.match(variables, /data-runs-debug-variables/u, '变量面板要有可断言的探针（求值行在它内部）')
  assert.match(variables, /data-services-evaluate/u, '求值输入仍是调试会话的求值框（保留唯一输入）')

  const threads = stripComments(
    readFileSync(new URL('../../src/client/debug-view/threads-view.tsx', import.meta.url), 'utf8'),
  )
  assert.match(threads, /data-runs-debug-frames/u, '左栏要有可断言的滚动区探针（线程节点收进滚动区）')
  assert.doesNotMatch(threads, /data-runs-debug-eval-bar/u, '全宽求值横条的探针不该出现在实现里')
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
