/**
 * **票 01：窗口会话模型（WindowSession / windowSessionsOf）** 的客户端回归。
 *
 * 依据 `.scratch/run-failure-and-diagnostics/spec.md` §4.5 与票面
 * `issues/01-launch-attempt-window.md`：
 *
 *   - `windowSessionsOf()` 在既有 `slotGroupsOf()` **之上**叠加「启动尝试」：
 *     尝试页签立即出现（preparing）、失败后变 failed 点；有实例时取实例标题；
 *     尝试与历史实例同槽位时只占**一个**会话（尝试覆盖历史状态）；
 *   - 排序沿用「最近活动」一条规则；关闭记忆与活动页签回落语义不变
 *     （关闭尝试页签后后台刷新不顶回来，重试生成新的尝试才回来）；
 *   - 窗口归属走同一张路由表（服务成员 → 服务；debug → 调试；其余 → 运行）。
 *
 * 跑法：`npm test`（脚本先 build + tsc 到 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const routing = await import('../../.scratch/client/routing.js')
const model = await import('../../.scratch/client/client/session-view-model.js')
const attemptsStore = await import('../../.scratch/client/client/launch-attempts.js')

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
 * 造一条运行配置（`windowSessionsOf` 读 `id` / `name` / `serviceMember`）。
 * @param id - 配置 id。
 * @param name - 配置显示名。
 * @param overrides - 覆盖字段。
 * @returns 运行配置。
 */
function config(id, name, overrides = {}) {
  return { id, name, serviceMember: false, ...overrides }
}

/** 缺省来源。 */
const ORIGIN = Object.freeze({ source: 'run-config' })

/**
 * 造一条尝试（走纯决策函数，保持与 store 同一份形状）。
 * @param overrides - 覆盖字段。
 * @returns 尝试。
 */
function attempt(overrides = {}) {
  const input = {
    sessionId: 's1',
    configId: 'cfg_1',
    mode: 'run',
    origin: ORIGIN,
    startedAt: 10,
    ...overrides,
  }
  return attemptsStore.beginAttempt([], input)[0]
}

// ───────────────────────── windowSessionsOf ─────────────────────────

test('★★ 尝试页签立即出现：没有实例也能成会话，标题用配置名（拿不到配置时用槽位键）', () => {
  const preparing = attempt({ startedAt: 5 })
  let sessions = model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'run', [preparing])
  assert.equal(sessions.length, 1, '点击启动的同步时刻就要有会话页签（宿主还没返回）')
  assert.equal(sessions[0].slotKey, 'config:cfg_1')
  assert.equal(sessions[0].title, 'Demo2', '标题用配置名（不是槽位键）')
  assert.equal(sessions[0].dot, 'running', 'preparing 显示运行中点（正在启动…）')
  assert.equal(sessions[0].latest, undefined, '没有实例可挂')
  assert.equal(sessions[0].attempt, preparing)

  // 配置列表尚未加载（拿不到 name）：用槽位键兜底，不空白、不崩。
  sessions = model.windowSessionsOf([], [], 'run', [preparing])
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].title, 'config:cfg_1', '拿不到配置时用槽位键兜底（spec §4.5）')
})

test('★★ 失败后：attempt 变 failed 点；未登录的失败会话不出现在构建窗 / 服务窗', () => {
  const failed = attemptsStore.failAttempt(
    [attempt()],
    's1',
    'config:cfg_1',
    { reason: 'compile failed' },
  )[0]
  assert.equal(
    model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'run', [failed])[0].dot,
    'failed',
    '失败尝试 = failed 点（页签不再转圈）',
  )
  assert.equal(model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'debug', [failed]).length, 0, '普通启动失败不进调试窗')
  assert.equal(model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'services', [failed]).length, 0, '非服务成员不进服务窗')

  // 服务成员：同一份尝试出现在服务窗（路由表决定）。
  const serviceSessions = model.windowSessionsOf(
    [],
    [config('cfg_1', 'Demo2', { serviceMember: true })],
    'services',
    [failed],
  )
  assert.equal(serviceSessions.length, 1, '服务成员启动失败落服务窗（不是运行窗）')
  assert.equal(serviceSessions[0].dot, 'failed')
})

test('★★ debug / 构建来源的尝试落各自窗口（与运行实例同一张路由表）', () => {
  const debugAttempt = attempt({ mode: 'debug' })
  assert.equal(model.windowSessionsOf([], [], 'debug', [debugAttempt]).length, 1)
  assert.equal(model.windowSessionsOf([], [], 'run', [debugAttempt]).length, 0)

  const buildAttempt = attempt({ origin: { source: 'maven' } })
  assert.equal(model.windowSessionsOf([], [], 'build', [buildAttempt]).length, 1, '构建工具来源进构建窗')
  assert.equal(model.windowSessionsOf([], [], 'run', [buildAttempt]).length, 0)
})

test('★★ 尝试与同槽位历史实例只占一个会话：尝试覆盖状态 / 身份，历史实例仍可取', () => {
  const history = run({ id: 'run_old', configId: 'cfg_1', label: 'Demo2', status: 'stopped', startedAt: 1 })
  const failed = attemptsStore.failAttempt([attempt({ startedAt: 9 })], 's1', 'config:cfg_1', {
    reason: 'compile failed',
  })[0]
  const sessions = model.windowSessionsOf(
    [history],
    [config('cfg_1', 'Demo2')],
    'run',
    [failed],
  )
  assert.equal(sessions.length, 1, '同一配置一个页签（页签不随运行次数增长）')
  assert.equal(sessions[0].latest.id, 'run_old', '历史实例仍挂在会话上（控制台槽位 / 关闭记忆用）')
  assert.equal(sessions[0].attempt, failed)
  assert.equal(sessions[0].dot, 'failed', '最新一次尝试失败 → 页签红（历史已停止不覆盖它）')
  assert.equal(model.sessionIdentityOf(sessions[0]), 'attempt:config:cfg_1:9', '会话身份 = 最新一次尝试（关闭记忆 / 重试回来都靠它）')
})

test('★ 排序：实例与尝试一起按「最近活动」倒序（同一规则，不按窗口重排）', () => {
  const oldRun = run({ id: 'run_old', configId: 'cfg_old', label: 'Old', startedAt: 1 })
  const newAttempt = attempt({ configId: 'cfg_new', startedAt: 9 })
  const sessions = model.windowSessionsOf(
    [oldRun],
    [config('cfg_old', 'Old'), config('cfg_new', 'New')],
    'run',
    [newAttempt],
  )
  assert.deepEqual(
    sessions.map((session) => session.slotKey),
    ['config:cfg_new', 'config:cfg_old'],
    '最近启动（尝试或实例）在前',
  )
  // 同槽位：尝试比历史实例新 → 该会话整体按尝试时间排。
  const both = model.windowSessionsOf(
    [run({ id: 'run_a', configId: 'cfg_a', label: 'A', startedAt: 5 }), oldRun],
    [config('cfg_a', 'A'), config('cfg_old', 'Old')],
    'run',
    [attempt({ configId: 'cfg_old', startedAt: 9 })],
  )
  assert.deepEqual(
    both.map((session) => session.slotKey),
    ['config:cfg_old', 'config:cfg_a'],
    '同槽位的尝试时间参与排序（尝试是最近活动）',
  )
})

// ───────────────────────── 页签 / 关闭记忆 / 回落 ─────────────────────────

test('★★ 尝试页签：preparing 标记 + 关闭记忆用尝试身份（重试才回来）', () => {
  const preparing = attempt({ startedAt: 10 })
  const sessions = model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'run', [preparing])
  const tabs = model.sessionTabsOfSessions(sessions)
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].slotKey, 'config:cfg_1')
  assert.equal(tabs[0].title, 'Demo2')
  assert.equal(tabs[0].preparing, true, '页签立即显示「正在启动…」状态（SSR / 单测可断言）')
  assert.equal(tabs[0].live, true, 'preparing 算存活（活动页签回落优先选它）')
  assert.equal(tabs[0].latestRunId, undefined, '还没有实例')
  assert.equal(tabs[0].identity, 'attempt:config:cfg_1:10')

  // 用户关掉尝试页签：沿用关闭记忆（同一尝试后台刷新不顶回来）。
  const closed = model.markSessionClosed(new Map(), 'config:cfg_1', tabs[0].identity)
  assert.equal(model.sessionTabsOfSessions(sessions, closed).length, 0, '关掉的尝试页签不能后台刷新顶回来')

  // 重试 = 新的尝试（新的 startedAt）→ 身份变了 → 页签自动回来。
  const retry = attempt({ startedAt: 20 })
  const retrySessions = model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'run', [retry])
  assert.deepEqual(
    model.sessionTabsOfSessions(retrySessions, closed).map((tab) => tab.slotKey),
    ['config:cfg_1'],
    '重试生成新的尝试 → 用户关掉的页签自动出现（关闭身份按尝试次数）',
  )
})

test('★ failed 尝试不算存活：活动页签回落时优先最新的存活会话', () => {
  const failed = attemptsStore.failAttempt([attempt({ startedAt: 9 })], 's1', 'config:cfg_1', {
    reason: 'boom',
  })[0]
  const sessions = model.windowSessionsOf(
    [run({ id: 'run_live', configId: 'cfg_live', label: 'Live', status: 'running', startedAt: 5 })],
    [config('cfg_1', 'Demo2'), config('cfg_live', 'Live')],
    'run',
    [failed],
  )
  const tabs = model.sessionTabsOfSessions(sessions)
  assert.deepEqual(
    tabs.map((tab) => tab.slotKey),
    ['config:cfg_1', 'config:cfg_live'],
    '失败尝试是最近活动，排最前',
  )
  assert.equal(
    model.activeSessionKeyOf(tabs, 'config:gone'),
    'config:cfg_live',
    '记忆失效 → 回落到最新**存活**会话（失败尝试不算活）',
  )
  // 只有尝试（preparing）时它自己就是存活会话。
  const preparingTabs = model.sessionTabsOfSessions(
    model.windowSessionsOf([], [], 'run', [attempt({ startedAt: 3 })]),
  )
  assert.equal(model.activeSessionKeyOf(preparingTabs, undefined), 'config:cfg_1', 'preparing 会话可被选为活动页签')
})

test('★★ 成功过渡：preparing 尝试 → 同槽位实例到达 = 同一个页签（不闪断）、尝试不留痕', () => {
  const preparing = attempt({ startedAt: 5 })
  const before = model.sessionTabsOfSessions(
    model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'run', [preparing]),
  )
  assert.equal(before.length, 1)
  const tabKey = before[0].slotKey

  /*
   * 成功：宿主返回后 attempt 被移除，`runs/live` 交付同 `slotKey` 的真实实例
   * （spec §4.9「成功」时序）。页签身份是槽位 —— 前后必须是同一个页签（不闪断）。
   */
  const running = run({ id: 'run_new', configId: 'cfg_1', label: 'Demo2', status: 'running', startedAt: 6 })
  const after = model.sessionTabsOfSessions(
    model.windowSessionsOf([running], [config('cfg_1', 'Demo2')], 'run', []),
  )
  assert.equal(after.length, 1)
  assert.equal(after[0].slotKey, tabKey, '同槽位页签不闪断（spec §4.9 成功时序）')
  assert.equal(after[0].title, 'Demo2')
  assert.equal(after[0].dot, 'running')
  assert.equal(after[0].preparing, undefined, 'preparing 提示随尝试一起消失')
  assert.equal(after[0].latestRunId, 'run_new', '实例页签接管同一个槽位')
})

test('★ 失败 → 重试 → 成功：尝试身份换代，页签不回退成旧失败状态', () => {
  const failed = attemptsStore.failAttempt([attempt({ startedAt: 5 })], 's1', 'config:cfg_1', {
    reason: 'compile failed',
  })[0]
  const failedTabs = model.sessionTabsOfSessions(
    model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'run', [failed]),
  )
  assert.equal(failedTabs[0].dot, 'failed')

  // 重试 = 新的 preparing 尝试（新 startedAt）→ 页签回到运行中，旧失败不留痕。
  const retry = attempt({ startedAt: 7 })
  const retryTabs = model.sessionTabsOfSessions(
    model.windowSessionsOf([], [config('cfg_1', 'Demo2')], 'run', [retry]),
  )
  assert.equal(retryTabs.length, 1)
  assert.equal(retryTabs[0].dot, 'running')
  assert.notEqual(retryTabs[0].dot, 'failed', '重试后不能还红着')
})

test('★ 兼容：旧 `sessionTabsOf(groups)` 语义不变（槽位分组 → 页签，实例身份做关闭记忆）', () => {
  const groups = routing.slotGroupsOf(
    [
      run({ id: 'run_a', configId: 'cfg_a', label: 'A', startedAt: 2 }),
      run({ id: 'run_b', configId: 'cfg_b', label: 'B', status: 'stopped', startedAt: 1 }),
    ],
    [{ id: 'cfg_a' }, { id: 'cfg_b' }],
    'run',
  )
  const tabs = model.sessionTabsOf(groups)
  assert.deepEqual(
    tabs.map((tab) => tab.slotKey),
    ['config:cfg_a', 'config:cfg_b'],
  )
  assert.equal(tabs[0].latestRunId, 'run_a')
  assert.equal(tabs[0].identity, 'run_a', '有实例时关闭记忆仍按最新 run id（旧语义）')
  const closed = model.markSessionClosed(new Map(), 'config:cfg_a', 'run_a')
  assert.deepEqual(
    model.sessionTabsOf(groups, closed).map((tab) => tab.slotKey),
    ['config:cfg_b'],
  )
})
