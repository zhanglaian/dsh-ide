/**
 * **票 01：启动尝试（LaunchAttempt）** 的客户端回归（纯 store / 纯决策 + 控制台行）。
 *
 * 依据 `.scratch/run-failure-and-diagnostics/spec.md` §3 D1、§4.4、§4.9 与票面
 * `issues/01-launch-attempt-window.md`。取证分三层：
 *
 *   1. **纯决策**：开始 / 失败 / 成功的列表转换（同槽位只留最新一条、不同槽位互不
 *      影响、失败不改变 startedAt、成功移除、无变化时引用稳定）；
 *   2. **store 语义**：按 `sessionId + slotKey` 索引、会话隔离、会话内封顶、
 *      订阅通知、清理；
 *   3. **窗口归属**：`windowOfLaunchAttempt()` 走 `routing.ts` 的同一张路由表
 *      （服务成员 → 服务；构建来源 → 构建；debug → 调试；其余 → 运行）；
 *   4. **控制台行**：`appendLocalLineToSlot()` 用合成 owner id `attempt:<slotKey>`
 *      往槽位缓冲追加本地行（不需要真实实例，也不影响别的槽位）。
 *
 * 跑法：`npm test`（脚本先 build + tsc 到 `.scratch/client`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const attempts = await import('../../.scratch/client/client/launch-attempts.js')
const buffer = await import('../../.scratch/client/client/console/buffer.js')

// ───────────────────────── 夹具 ─────────────────────────

/** 缺省来源（运行配置）。 */
const ORIGIN = Object.freeze({ source: 'run-config' })

/**
 * 开始一次尝试的输入。
 * @param overrides - 覆盖字段。
 * @returns 输入。
 */
function beginInput(overrides = {}) {
  return {
    sessionId: 's1',
    configId: 'cfg_1',
    mode: 'run',
    origin: ORIGIN,
    startedAt: 100,
    ...overrides,
  }
}

/** 一条最小工具链缺口（宿主 `StartRunResult.issue` 的形状）。 */
const ISSUE = Object.freeze({
  kind: 'jdk',
  code: 'toolchain.missing',
  expected: '21',
  fix: { section: 'toolchain', messageKey: 'missing' },
})

/** 每个用例前清空 store（单例之间隔离）。 */
test.beforeEach(() => {
  attempts.resetLaunchAttemptsForTest()
  buffer.resetConsoleBuffersForTest()
})

// ───────────────────────── 纯决策 ─────────────────────────

test('★ 纯函数 beginAttempt：写入 preparing、同槽位只保留最新一条、不同槽位并存', () => {
  const first = attempts.beginAttempt([], beginInput({ startedAt: 100 }))
  assert.equal(first.length, 1)
  assert.equal(first[0].state, 'preparing')
  assert.equal(first[0].slotKey, 'config:cfg_1', '槽位键复用 config:<id> 规则（同一配置一个槽位）')
  assert.equal(first[0].sessionId, 's1')
  assert.equal(first[0].configId, 'cfg_1')
  assert.equal(first[0].mode, 'run')
  assert.equal(first[0].origin, ORIGIN)
  assert.equal(first[0].startedAt, 100)

  // 同一配置重试：替换，不新增。
  const second = attempts.beginAttempt(first, beginInput({ startedAt: 200 }))
  assert.equal(second.length, 1, '同一 slotKey 只保留最新一条尝试（spec §4.4 并发规则）')
  assert.equal(second[0].startedAt, 200, '重试是新的一条尝试（startedAt 是关闭记忆 / 身份的一部分）')
  assert.notEqual(second, first, '纯函数必须返回新数组（不可变）')
  assert.equal(first.length, 1, '不改输入')

  // 另一个槽位并存。
  const both = attempts.beginAttempt(second, beginInput({ configId: 'cfg_2', startedAt: 300 }))
  assert.deepEqual(
    both.map((attempt) => attempt.slotKey),
    ['config:cfg_2', 'config:cfg_1'],
    '任务列表按最近开始排序（新→旧）',
  )
})

test('★ 纯函数 failAttempt：只改状态与原因，不换 startedAt；没有尝试时引用稳定', () => {
  const started = attempts.beginAttempt([], beginInput({ startedAt: 100 }))
  const failed = attempts.failAttempt(started, 's1', 'config:cfg_1', { reason: 'compile failed', issue: ISSUE })
  assert.equal(failed.length, 1)
  assert.equal(failed[0].state, 'failed')
  assert.equal(failed[0].reason, 'compile failed')
  assert.equal(failed[0].issue, ISSUE, '工具链缺口照原样带着（界面给「打开环境设置」用）')
  assert.equal(failed[0].startedAt, 100, '失败不改变尝试身份（关闭记忆仍指向这一次尝试）')

  // 不存在的槽位 / 别的会话：原样返回（引用稳定，避免无谓重渲染）。
  assert.equal(attempts.failAttempt(failed, 's1', 'config:gone', { reason: 'x' }), failed)
  assert.equal(attempts.failAttempt(failed, 's2', 'config:cfg_1', { reason: 'x' }), failed)
})

test('★ 纯函数 succeedAttempt：移除该槽位尝试；没有时引用稳定', () => {
  const started = attempts.beginAttempt([], beginInput())
  const succeeded = attempts.succeedAttempt(started, 's1', 'config:cfg_1')
  assert.deepEqual(succeeded, [], '成功启动后尝试不落痕迹（随后 runs/live 交付真实实例）')
  assert.equal(attempts.succeedAttempt(succeeded, 's1', 'config:cfg_1'), succeeded, '重复成功是幂等的')
})

test('★ 纯函数 attemptsOfSession / attemptOfSlot：按会话与槽位取', () => {
  let list = attempts.beginAttempt(attempts.beginAttempt([], beginInput()), beginInput({ sessionId: 's2' }))
  assert.deepEqual(attempts.attemptsOfSession(list, 's1').map((item) => item.sessionId), ['s1'])
  assert.equal(attempts.attemptOfSlot(list, 's2', 'config:cfg_1').sessionId, 's2')
  assert.equal(attempts.attemptOfSlot(list, 's1', 'config:gone'), undefined)
})

// ───────────────────────── 窗口归属 ─────────────────────────

test('★★ windowOfLaunchAttempt：与运行实例同一张路由表（服务成员 > 构建来源 > debug > run）', () => {
  const plain = attempts.beginAttempt([], beginInput())[0]
  assert.equal(attempts.windowOfLaunchAttempt(plain, []), 'run', '普通启动落运行窗')

  const debug = attempts.beginAttempt([], beginInput({ mode: 'debug' }))[0]
  assert.equal(attempts.windowOfLaunchAttempt(debug, []), 'debug', 'debug 模式失败落调试窗')

  const dev = attempts.beginAttempt([], beginInput({ mode: 'dev' }))[0]
  assert.equal(attempts.windowOfLaunchAttempt(dev, []), 'run', 'legacy dev 请求归一成 run（记录层没有 dev 模式）')

  const maven = attempts.beginAttempt([], beginInput({ origin: { source: 'maven' } }))[0]
  assert.equal(attempts.windowOfLaunchAttempt(maven, []), 'build', '构建工具来源落构建窗')

  const configs = [{ id: 'cfg_1', serviceMember: true }]
  assert.equal(attempts.windowOfLaunchAttempt(plain, configs), 'services', '服务成员优先于模式 / 来源')
  assert.equal(attempts.windowOfLaunchAttempt(debug, configs), 'services', '服务成员的调试失败也落服务窗')
})

test('★★ windowOfLaunchAttempt：编译阶段失败（phase=prepare）改投构建窗（IDEA Build Output）', () => {
  const compileFailure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (1 error)',
  }
  const failedRun = attempts.beginAttempt([], beginInput())[0]
  const failed = {
    ...failedRun,
    state: 'failed',
    reason: 'compile failed',
    failure: compileFailure,
  }
  assert.equal(attempts.windowOfLaunchAttempt(failed, []), 'build', '普通 run 的编译失败落构建窗')

  const failedDebug = {
    ...failed,
    mode: 'debug',
  }
  assert.equal(attempts.windowOfLaunchAttempt(failedDebug, []), 'build', 'debug 的编译失败同样落构建窗')

  const failedMaven = {
    ...failed,
    origin: { source: 'maven' },
  }
  assert.equal(attempts.windowOfLaunchAttempt(failedMaven, []), 'build', '构建工具来源本来就在构建窗')

  const failedService = {
    ...failed,
  }
  assert.equal(
    attempts.windowOfLaunchAttempt(failedService, [{ id: 'cfg_1', serviceMember: true }]),
    'services',
    '服务成员保持自己的家（服务窗）——路由优先级不被编译阶段覆盖',
  )

  const spawnFailure = {
    ...failed,
    failure: { phase: 'spawn', code: 'spawn-failed', message: 'spawn failed' },
  }
  assert.equal(attempts.windowOfLaunchAttempt(spawnFailure, []), 'run', '非编译阶段的失败仍回运行窗')

  const preparing = {
    ...failedRun,
    failure: compileFailure,
  }
  assert.equal(attempts.windowOfLaunchAttempt(preparing, []), 'run', 'preparing 阶段还不知道会失败，仍按 run 记槽位')
})

// ───────────────────────── store ─────────────────────────

test('★★ store：begin → fail 的订阅与快照；按会话隔离；清空只清指定会话', () => {
  let notified = 0
  const unsubscribe = attempts.subscribeLaunchAttempts(() => {
    notified += 1
  })
  try {
    const created = attempts.beginLaunchAttempt(beginInput({ startedAt: 10 }))
    assert.equal(created.state, 'preparing')
    assert.equal(notified, 1, '写 store 要通知订阅者（useSyncExternalStore）')
    assert.equal(attempts.launchAttemptsSnapshot().length, 1)
    assert.equal(attempts.launchAttemptOfSlot('s1', 'config:cfg_1').state, 'preparing')
    assert.equal(attempts.launchAttemptOfSlot('s2', 'config:cfg_1'), undefined, '别的会话看不到')

    attempts.failLaunchAttempt('s1', 'config:cfg_1', { reason: 'boom' })
    assert.equal(notified, 2)
    assert.equal(attempts.launchAttemptOfSlot('s1', 'config:cfg_1').state, 'failed')
    assert.equal(attempts.launchAttemptOfSlot('s1', 'config:cfg_1').reason, 'boom')

    // 别的会话的清理不影响本会话。
    attempts.beginLaunchAttempt(beginInput({ sessionId: 's2', startedAt: 20 }))
    attempts.clearLaunchAttempts('s2')
    assert.equal(attempts.launchAttemptsOf('s1').length, 1)
    assert.equal(attempts.launchAttemptsOf('s2').length, 0)
    attempts.clearLaunchAttempts()
    assert.equal(attempts.launchAttemptsSnapshot().length, 0)
    assert.equal(notified, 5, '每次真实变化都通知（begin / fail / begin / clear / clear）')
  } finally {
    unsubscribe()
  }
})

test('★ store：成功移除尝试；会话内封顶（最旧的槽位先淘汰）', () => {
  attempts.beginLaunchAttempt(beginInput())
  assert.equal(attempts.succeedLaunchAttempt('s1', 'config:cfg_1'), true)
  assert.equal(attempts.succeedLaunchAttempt('s1', 'config:cfg_1'), false, '没有尝试时返回 false（不通知）')
  assert.equal(attempts.launchAttemptsSnapshot().length, 0)

  // 封顶：会话内最多保留 24 条（与 console/buffer 的槽位上限同一纪律）。
  for (let index = 0; index < 30; index += 1) {
    attempts.beginLaunchAttempt(beginInput({ configId: `cfg_${String(index)}`, startedAt: 100 + index }))
  }
  const kept = attempts.launchAttemptsOf('s1')
  assert.equal(kept.length, attempts.MAX_ATTEMPTS_PER_SESSION)
  assert.ok(
    kept.every((attempt) => attempt.configId !== 'cfg_0'),
    '最旧的尝试被淘汰（内存有界，不随点击次数增长）',
  )
  assert.equal(attempts.launchAttemptsOf('s1')[0].configId, 'cfg_29', '新的在最前')
})

// ───────────────────────── 控制台行 ─────────────────────────

test('★★ appendLocalLineToSlot：合成 owner id `attempt:<slotKey>`，追加不改别的槽位', () => {
  assert.equal(buffer.attemptOwnerIdOf('config:cfg_1'), 'attempt:config:cfg_1')

  buffer.appendLocalLineToSlot('s1', 'config:cfg_1', '> 正在准备…')
  const slot = buffer.consoleBufferOf('s1', 'config:cfg_1')
  assert.match(slot.text, /正在准备/u)
  assert.equal(slot.ownerRunId, 'attempt:config:cfg_1', '尝试行用合成 owner（真实实例首帧会触发 owner 变化清空）')

  buffer.appendLocalLineToSlot('s1', 'config:cfg_1', '编译失败')
  assert.match(buffer.consoleBufferOf('s1', 'config:cfg_1').text, /正在准备[\s\S]*编译失败/u, '追加不覆盖')
  assert.equal(buffer.peekConsoleBuffer('s1', 'config:cfg_2'), undefined, '不碰别的槽位')
})

test('★ 转换：preparing → failed → 重试（新的 preparing）不残留旧原因；成功清空', () => {
  const first = attempts.beginLaunchAttempt(beginInput({ startedAt: 10 }))
  attempts.failLaunchAttempt('s1', first.slotKey, { reason: '编译失败' })
  buffer.appendLocalLineToSlot('s1', first.slotKey, '编译失败：DemoApplication.java:13')
  assert.equal(attempts.launchAttemptOfSlot('s1', first.slotKey).state, 'failed')

  // 重试：清旧尝试行 → 新的 preparing（同一槽位只有一条）。
  buffer.clearConsoleSlot('s1', first.slotKey)
  const retry = attempts.beginLaunchAttempt(beginInput({ startedAt: 20 }))
  assert.equal(retry.state, 'preparing')
  assert.equal(retry.reason, undefined, '重试的尝试不能继承上一次的失败原因（T2 会换成 failure 字段）')
  assert.equal(attempts.launchAttemptOfSlot('s1', first.slotKey).startedAt, 20)
  assert.equal(buffer.consoleBufferOf('s1', first.slotKey).text, '', '重试前显式清空旧尝试行')

  // 成功：尝试移除（控制台由 runs/console 接管）。
  assert.equal(attempts.succeedLaunchAttempt('s1', first.slotKey), true)
  assert.equal(attempts.launchAttemptOfSlot('s1', first.slotKey), undefined)
})

// ───────────────── run-failure-and-diagnostics 票 02：结构化失败 ─────────────────

test('★ 纯函数 failAttempt：`failure` 原样进尝试（T1 的 reason / issue 继续保留）', () => {
  const structured = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed',
    command: { label: './gradlew :classes', argv: ['./gradlew', ':classes'], cwd: '', exitCode: 1 },
    diagnostics: [
      { path: 'src/main/java/demo/DemoApplication.java', line: 12, character: 8, severity: 'error', message: 'cannot find symbol' },
    ],
  }
  const started = attempts.beginAttempt([], beginInput({ startedAt: 100 }))
  const failed = attempts.failAttempt(started, 's1', 'config:cfg_1', {
    reason: 'compile failed',
    issue: ISSUE,
    failure: structured,
  })
  assert.deepEqual(failed[0].failure, structured, '结构化失败原样挂在尝试上（失败条 / 控制台的数据源）')
  assert.equal(failed[0].issue, ISSUE, '旧字段一个版本内继续保留')
})

test('★★ 客户端兜底 attemptFailureOf：旧宿主只给 reason / issue 时归一成不空 phase 的 failure', async () => {
  // 新宿主：failure 原样透传（含插件自定义码 / 诊断）。
  const structured = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed',
    diagnostics: [{ path: 'a/B.java', line: 0, character: 0, severity: 'error', message: 'bad' }],
  }
  assert.deepEqual(attempts.attemptFailureOf({ failure: structured }), structured)

  // 旧宿主只有 reason：不能出现「空 phase」——按 configuration 接缝兜底。
  const fromReason = attempts.attemptFailureOf({ reason: 'compile failed' })
  assert.equal(fromReason.phase, 'configuration')
  assert.equal(fromReason.code, 'configuration-invalid')
  assert.equal(fromReason.message, 'compile failed')

  // 旧宿主带工具链缺口：按 toolchain 接缝兜底，缺口进 failure.issue。
  const issue = { kind: 'jdk', code: 'toolchain.missing', fix: { kind: 'open-settings', section: 'toolchain' } }
  const fromIssue = attempts.attemptFailureOf({ reason: 'JDK 21 is required', issue })
  assert.equal(fromIssue.phase, 'toolchain')
  assert.equal(fromIssue.code, 'toolchain-missing')
  assert.deepEqual(fromIssue.issue, issue)
})
