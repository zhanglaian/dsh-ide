/**
 * 票 04「运行页与服务窗口共享上下文 + 启动自动 reveal」的客户端回归。
 *
 * 覆盖的是**行为契约**（不是组件渲染）：
 *   · 来源：启动带 origin、缺省 run-config、八种来源都有可读标签（旧记录 unknown）；
 *   · 共享上下文：装了工作台时读写走工作台 Dev Context，且镜像到模块级 store；
 *     没装 / 旧版工作台时整体退回模块级 store（不硬依赖）；
 *   · reveal：失败（宿主拒绝且带实例）仍 reveal 那条实例；reveal 失败/抛错只降级、
 *     绝不打断启动（票 05：**成功的启动**不再 reveal 服务窗口，改为按路由表打开
 *     运行 / 调试 / 构建窗口 —— 见 `run-routing.test.mjs`）；
 *   · 失败路径：结果由启动尝试承载（票 01 起服务窗 / 运行页读 attempt；票 08 删除
 *     了零生产读者的 launch-outcome 模块）；
 *   · 运行条模型：当前配置 / 工具链行 / 运行 / 调试可用性。
 */
import assert from 'node:assert/strict'

const bridge = await import('../../.scratch/client/client/workbench-bridge.js')
const launch = await import('../../.scratch/client/client/run-launch.js')
const attemptsStore = await import('../../.scratch/client/client/launch-attempts.js')
const launchStore = await import('../../.scratch/client/client/launch-store.js')
const consoleBuffer = await import('../../.scratch/client/client/console/buffer.js')
const originLabel = await import('../../.scratch/client/client/origin-label.js')
const runBar = await import('../../.scratch/client/client/run-bar-model.js')
const store = await import('../../.scratch/client/client/run-pane-store.js')
const liveStore = await import('../../.scratch/client/client/live-store.js')
const remote = await import('../../.scratch/client/client/remote.js')

// ───────────────────────── 共用夹具 ─────────────────────────

/** 记录 `launchRun` 收到的参数（含第四参与 origin）。 */
const launchCalls = []

/** 记录 `debugAttach` 调用（调试启动后客户端必须自己开调试事件流）。 */
const debugAttachCalls = []

/**
 * 造一条最小运行配置（带宿主给的「三项都可用」能力）。
 * @param overrides - 覆盖字段。
 * @returns 运行配置。
 */
function config(overrides = {}) {
  return {
    id: 'cfg_1',
    name: 'demo-app',
    kind: 'java-application',
    origin: 'dialog',
    cwd: '',
    run: { via: 'java', argv: ['java'], display: 'java' },
    programArgs: [],
    vmArgs: [],
    env: {},
    maxInstances: 1,
    createdAt: '',
    updatedAt: '',
    capability: { run: { ok: true }, debug: { ok: true }, dev: { ok: true } },
    ...overrides,
  }
}

/**
 * 装一个假运行面：`launchRun` 的行为由 `respond` 决定。
 * @param respond - 返回 `RemoteResult<StartRunResult>` 的函数。
 */
function installFakeClient(respond) {
  remote.installRunsClient({
    runs: {
      async launchRun(sessionId, id, mode, origin) {
        launchCalls.push({ sessionId, id, mode, origin })
        return respond(sessionId, id, mode, origin)
      },
      // 票 01：启动前会 `ensureLaunchConfigs()`（配置到齐后重算窗口归属）——这里给
      // 一份空配置文档；路由在测试里按「非服务成员」算。
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
      // 调试启动后客户端会自己 attach（宿主侧已经 auto-attach，这里是开
      // `debugEvents` 流）；用空的暂停态 + 空事件流让调用链真实走完。
      async debugAttach(sessionId) {
        debugAttachCalls.push(sessionId)
        return {
          ok: true,
          value: { phase: 'paused', breakpoints: [], frames: [], variables: [], threads: [], frameIndex: 0 },
        }
      },
      debugEvents() {
        return {
          async *[Symbol.asyncIterator]() {},
          dispose() {},
        }
      },
    },
  })
}

/** 假工作台 Dev Context：一份内存快照 + 订阅者 + 调用记录。 */
function fakeWorkbench() {
  const calls = []
  let snapshot = Object.freeze({})
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    calls,
    snapshot: () => snapshot,
    subscribe: (sessionId, listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    selectRunConfig: (sessionId, runConfigId) => {
      calls.push({ kind: 'config', sessionId, value: runConfigId })
      snapshot = Object.freeze({
        ...snapshot,
        ...(runConfigId === undefined ? {} : { runConfigId }),
      })
      notify()
    },
    selectRun: (sessionId, runId) => {
      calls.push({ kind: 'run', sessionId, value: runId })
      snapshot = Object.freeze({ ...snapshot, ...(runId === undefined ? {} : { runId }) })
      notify()
    },
    clearRun: (sessionId) => {
      calls.push({ kind: 'clear', sessionId })
      const { runId: _drop, ...rest } = snapshot
      snapshot = Object.freeze(rest)
      notify()
    },
    reveal: (runId, sessionId) => {
      calls.push({ kind: 'reveal', runId, sessionId })
      return { ok: true, runId, sessionId }
    },
    openPane: (paneId) => {
      calls.push({ kind: 'openPane', paneId })
    },
    /*
     * 票 05 / 二轮票 03：启动成功后不再固定 reveal 服务窗口，而是按 `routing.ts`
     * 的表以 **user** 触发打开「运行 / 调试 / 构建 / 服务」窗口。
     * 后台刷新（`syncRouting`）永远不开窗 —— 这里只该看到 user。
     */
    openWindow: (sessionId, paneId, trigger) => {
      calls.push({ kind: 'openWindow', sessionId, paneId, trigger })
      return true
    },
    notifyPaneStatus: () => {
      calls.push({ kind: 'notifyPaneStatus' })
    },
    windowSlot: () => undefined,
    selectWindowSlot: (sessionId, paneId, slotKey) => {
      calls.push({ kind: 'selectSlot', sessionId, paneId, slotKey })
    },
  }
}

/** 每个检查前把模块状态归零。 */
function resetAll() {
  bridge.resetWorkbenchBridge()
  attemptsStore.resetLaunchAttemptsForTest()
  consoleBuffer.resetConsoleBuffersForTest()
  launchStore.setLaunchConfigsForTest('s1', [])
  launchStore.setLaunchConfigsForTest('s2', [])
  liveStore.setLiveRunsForTest('s1', [])
  liveStore.setLiveRunsForTest('s2', [])
  store.selectRun(undefined)
  store.selectConfig('s1', undefined)
  launchCalls.length = 0
  debugAttachCalls.length = 0
}

const checks = []
/**
 * 注册一条检查（顺序执行，便于看到全部失败）。
 * @param name - 检查名。
 * @param fn - 断言体。
 */
function check(name, fn) {
  checks.push({ name, fn })
}

// ───────────────────────── 来源标签 ─────────────────────────

check('★ 八种来源都有可读标签（旧记录 / 没有 origin → unknown）', () => {
  const expected = ['编辑器 gutter', '运行页', '服务窗口', 'Maven 工具窗', 'AI', '未知来源']
  const actual = ['gutter', 'run-config', 'services', 'maven', 'ai', 'unknown'].map((source) =>
    originLabel.originLabelOf({ source }),
  )
  assert.deepEqual(actual, expected)
  assert.equal(originLabel.originLabelOf(undefined), '未知来源', '旧记录没有 origin 必须显示 unknown，不能空')
})

check('★ 来源补充说明：label 只补充、不替换本地化名称', () => {
  assert.equal(originLabel.originDetailOf({ source: 'gutter', label: 'App.java' }), '编辑器 gutter · App.java')
  assert.equal(originLabel.originDetailOf({ source: 'maven' }), 'Maven 工具窗')
  assert.equal(originLabel.originChipOf({ source: 'services' }), '服务窗口')
})

// ───────────────────────── 共享上下文 ─────────────────────────

check('★★ 装了工作台：读写走 Dev Context，并镜像到模块级 store（快捷键同步读）', () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  assert.equal(bridge.workbenchBridge(), workbench)

  bridge.selectRunShared('s1', 'run_9')
  assert.deepEqual(workbench.calls.at(-1), { kind: 'run', sessionId: 's1', value: 'run_9' })
  assert.equal(bridge.sharedDevContext('s1').runId, 'run_9')
  // 镜像：无 React 的快捷键 `selectedLaunchTarget()` 仍能同步读到。
  assert.equal(store.runPaneSnapshot().selectedRunId, 'run_9')

  bridge.selectRunConfigShared('s1', 'cfg_9')
  assert.deepEqual(workbench.calls.at(-1), { kind: 'config', sessionId: 's1', value: 'cfg_9' })
  assert.equal(store.runPaneSnapshot().selectedConfigId, 'cfg_9')

  bridge.clearRunShared('s1')
  assert.deepEqual(workbench.calls.at(-1), { kind: 'clear', sessionId: 's1' })
  assert.equal(bridge.sharedDevContext('s1').runId, undefined)
  uninstall()
})

check('★ 上下文订阅：工作台的更新能通知到订阅者', () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  let notified = 0
  const dispose = bridge.subscribeSharedDevContext('s1', () => {
    notified += 1
  })
  bridge.selectRunShared('s1', 'run_1')
  assert.equal(notified, 1)
  dispose()
  uninstall()
})

check('★★ 没装 / 旧版工作台：整体退回模块级 store（不硬依赖、不半装）', () => {
  resetAll()
  const legacy = { registerPane: () => () => undefined }
  const uninstall = bridge.installWorkbenchBridge(legacy)
  assert.equal(bridge.workbenchBridge(), undefined, '旧工作台没有上下文 API 时必须整体拒装')

  bridge.selectRunShared('s1', 'run_2')
  assert.equal(store.runPaneSnapshot().selectedRunId, 'run_2', '没有工作台时选中仍要落在模块级 store')
  assert.equal(bridge.sharedDevContext('s1').runId, 'run_2')
  bridge.selectRunConfigShared('s1', 'cfg_2')
  assert.equal(store.runPaneSnapshot().selectedConfigId, 'cfg_2')
  uninstall()
})

check('★ 桥卸载后共享读回落到模块级 store（工作台卸载不丢当前选择）', () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  bridge.selectRunShared('s1', 'run_3')
  uninstall()
  assert.equal(bridge.sharedDevContext('s1').runId, 'run_3')
})

// ───────────────────────── reveal 降级 ─────────────────────────

check('★★ reveal 失败只降级（console.warn + ok:false），绝不抛', () => {
  resetAll()
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    assert.deepEqual(bridge.revealRunShared('run_1', 's1'), {
      ok: false,
      reason: 'workbench-unavailable',
    })
    assert.ok(warnings.some((line) => line.includes('reveal unavailable')))

    const failing = {
      ...fakeWorkbench(),
      reveal: () => ({ ok: false, reason: 'services-pane-unavailable' }),
    }
    const uninstall = bridge.installWorkbenchBridge(failing)
    assert.deepEqual(bridge.revealRunShared('run_1', 's1'), {
      ok: false,
      reason: 'services-pane-unavailable',
    })
    uninstall()

    const throwing = { ...fakeWorkbench(), reveal: () => { throw new Error('boom') } }
    const uninstall2 = bridge.installWorkbenchBridge(throwing)
    assert.deepEqual(bridge.revealRunShared('run_1', 's1'), { ok: false, reason: 'boom' })
    uninstall2()
  } finally {
    console.warn = originalWarn
  }
})

// ───────────────────────── 启动链路：来源 + reveal + 结果 ─────────────────────────

check('★★ 启动成功：带 origin 调宿主 → 成功清尝试 → 按路由自动开「调试」窗 + 槽位记忆 → 结果记 ok', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  installFakeClient(() => ({
    ok: true,
    value: { ok: true, run: { id: 'run_new', kind: 'custom', mode: 'debug', module: '', label: 'demo' } },
  }))

  const result = await launch.launchConfiguredRun('s1', 'cfg_1', 'debug', { source: 'services' })
  // 票 09 收口：启动结果要带回新实例 id（重跑要在启动后对新实例恢复热更新）。
  assert.deepEqual(result, { ok: true, runId: 'run_new' })
  // ★ 票 01：请求发出时先写 preparing 尝试（窗口/页签立即出现），成功后**不落痕迹**移除。
  assert.equal(
    attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1'),
    undefined,
    '成功启动后尝试必须移除（随后 runs/live 交付真实实例，同一槽位）',
  )
  assert.equal(
    consoleBuffer.consoleBufferOf('s1', 'config:cfg_1').text,
    '',
    '成功路径要清掉「正在启动…」本地行（控制台无残留）',
  )
  // ★ B7-10：调试启动必须把客户端的调试流接上，否则工具栏停在 detached（全禁用）。
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(debugAttachCalls, ['s1'], '调试启动后客户端要自己 attach')
  assert.deepEqual(launchCalls, [{ sessionId: 's1', id: 'cfg_1', mode: 'debug', origin: { source: 'services' } }])
  // 票 05 / 二轮票 03：调试启动落到「调试」窗（用户动作 → user 触发开窗并激活）。
  // 启动链路末尾还可能跟一条 `notifyPaneStatus`（状态点重算），所以按 kind 找。
  const openCall = workbench.calls.filter((call) => call.kind === 'openWindow').at(-1)
  assert.deepEqual(openCall, {
    kind: 'openWindow',
    sessionId: 's1',
    paneId: 'debug',
    trigger: 'user',
  })
  assert.ok(
    workbench.calls.some((call) => call.kind === 'selectSlot' && call.paneId === 'debug'),
    '启动后要把这个窗口的槽位记忆切到新实例',
  )
  uninstall()
})

check('★ 启动缺省来源是 run-config（老调用方不传也不会显示 unknown）', async () => {
  resetAll()
  installFakeClient(() => ({ ok: true, value: { ok: true } }))
  await launch.launchConfiguredRun('s1', 'cfg_1', 'run')
  assert.deepEqual(launchCalls.at(-1).origin, { source: 'run-config' })
})

check('★★ 启动失败（宿主拒绝且带实例）：reveal 那条实例、不建 attempt、记失败结果', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  installFakeClient(() => ({
    ok: true,
    value: { ok: false, reason: 'demo-app is already running (run_dup)', run: { id: 'run_dup' } },
  }))
  const result = await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'gutter' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(debugAttachCalls, [], '普通运行不碰调试器')
  assert.equal(result.ok, false)
  assert.match(result.reason, /already running/u)
  /*
   * ★ 票 01（spec §4.4）：失败**带 runId** = 同一配置已在跑被拒 —— 保持「reveal
   *   现有实例 + 行错误标记」的既有行为，**不建 attempt**（attempt 只承载根本没有
   *   实例的失败）。preparing 尝试同步写出后要收回去，控制台也不能留启动行。
   */
  assert.equal(
    attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1'),
    undefined,
    '重复启动被拒不建 attempt（attempt 只承载没有实例的失败）',
  )
  assert.equal(
    consoleBuffer.consoleBufferOf('s1', 'config:cfg_1').text,
    '',
    '重复启动被拒不能污染现有实例的控制台',
  )
  assert.deepEqual(workbench.calls.at(-1), { kind: 'reveal', runId: 'run_dup', sessionId: 's1' })
  uninstall()
})

check('★★ 启动失败（没有实例）：建 attempt(failed) + 按路由打开运行窗（不再弹服务窗）+ 控制台留失败行', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  installFakeClient(() => ({ ok: true, value: { ok: false, reason: 'no toolchain' } }))
  const first = await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'services' })
  // 票 01：失败结果带「被路由到的窗口」（跨 bundle 的 gutter 据此只弹短提示）。
  assert.deepEqual(first, { ok: false, reason: 'no toolchain', windowId: 'run' })

  /*
   * ★ 票 01（spec §4.4 / §4.5、D5）：没有实例可 reveal 的失败**不再打开服务窗**，
   *   而是按 `routeRunWindow()` 落到目标窗口（这里配置列表为空 → 非服务成员 → 运行窗），
   *   并在该槽位留一条 failed attempt（页签 / 失败条 / 控制台的数据源）。
   */
  const attempt = attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')
  assert.equal(attempt?.state, 'failed', '失败没有实例 → 页签以 failed attempt 呈现')
  assert.equal(attempt?.reason, 'no toolchain')
  const openWindows = workbench.calls.filter((call) => call.kind === 'openWindow')
  assert.ok(
    openWindows.some((call) => call.paneId === 'run' && call.trigger === 'user'),
    '失败也要按路由表以 user 触发打开运行窗（用户点了运行，窗口要出现）',
  )
  assert.equal(
    workbench.calls.filter((call) => call.kind === 'openPane').length,
    0,
    '服务窗不再兜底启动失败（openServicesPane 已删除）',
  )
  assert.match(
    consoleBuffer.consoleBufferOf('s1', 'config:cfg_1').text,
    /no toolchain/u,
    '失败原因写进该槽位的控制台缓冲（可滚动 / 复制）',
  )

  // 网关拒绝（没有宿主返回体）：同样进 failed attempt，原因可读。
  installFakeClient(() => ({ ok: false, error: { code: 'denied', message: 'not allowed' } }))
  const second = await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'services' })
  assert.deepEqual(second, { ok: false, reason: 'not allowed', windowId: 'run' })
  assert.equal(attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1').state, 'failed')
  assert.equal(attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1').reason, 'not allowed')
  uninstall()
})

check('★★ 服务成员的启动失败：按路由表落服务窗（不是运行窗），行错误标记的数据源是 attempt', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  // 配置已加载且是服务成员（真机上服务窗的启动就是这条路径）。
  launchStore.setLaunchConfigsForTest('s1', [
    {
      id: 'cfg_1',
      name: 'demo-app',
      kind: 'java',
      origin: 'dialog',
      cwd: '',
      run: { via: 'java', argv: [], display: 'java' },
      programArgs: [],
      vmArgs: [],
      env: {},
      maxInstances: 1,
      createdAt: '',
      updatedAt: '',
      serviceMember: true,
    },
  ])
  installFakeClient(() => ({ ok: true, value: { ok: false, reason: 'compile failed' } }))
  await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'services' })
  const openCall = workbench.calls.filter((call) => call.kind === 'openWindow').at(-1)
  assert.deepEqual(
    openCall,
    { kind: 'openWindow', sessionId: 's1', paneId: 'services', trigger: 'user' },
    '服务成员失败落服务窗（路由表决定，spec §4.5）',
  )
  assert.ok(
    workbench.calls.some((call) => call.kind === 'selectSlot' && call.paneId === 'services'),
    '服务窗也要写槽位记忆（打开后选中这条会话）',
  )
  assert.equal(attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')?.state, 'failed')
  uninstall()
})

check('★ 失败带工具链缺口：attempt.issue 带着（界面给「打开环境设置」），原因仍是宿主原文', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  const issue = {
    kind: 'jdk',
    code: 'toolchain.missing',
    expected: '21',
    fix: { section: 'toolchain', messageKey: 'missing' },
  }
  installFakeClient(() => ({
    ok: true,
    value: { ok: false, reason: 'JDK 21 is required', issue },
  }))
  await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'gutter' })
  const attempt = attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')
  assert.equal(attempt?.state, 'failed')
  assert.equal(attempt?.issue, issue, 'T1：工具链缺口原样挂在 attempt 上（T2 移入 failure.issue，旧字段留一个版本）')
  assert.match(consoleBuffer.consoleBufferOf('s1', 'config:cfg_1').text, /JDK 21 is required/u)
  uninstall()
})

check('★★ 票 02：宿主返回结构化 failure → attempt.failure + 控制台正文（阶段/命令/退出码/诊断）', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  const failure = {
    phase: 'prepare',
    code: 'compile-failed',
    message: 'Compilation failed (2 errors)',
    command: { label: './gradlew :classes', argv: ['./gradlew', ':classes'], cwd: '', exitCode: 1 },
    logTail: ['> Task :compileJava FAILED'],
    diagnostics: [
      {
        path: 'src/main/java/demo/DemoApplication.java',
        line: 12,
        character: 8,
        severity: 'error',
        message: 'cannot find symbol',
      },
    ],
  }
  installFakeClient(() => ({
    ok: true,
    value: { ok: false, reason: 'compile failed', failure },
  }))
  const result = await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'services' })
  assert.equal(result.ok, false)
  // 结果形状保持 T1（reason + 失败窗口），结构化事实在 attempt 上。
  // ★ 2026-12-09：phase=prepare 是编译阶段失败，按 IDEA 落**构建窗**，不再进运行窗。
  assert.deepEqual(result, { ok: false, reason: 'compile failed', windowId: 'build' })
  const attempt = attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')
  assert.deepEqual(attempt?.failure, failure)
  assert.equal(attempt?.reason, 'compile failed', '旧字段继续保留（日志 / 旧组件读它）')
  // 控制台正文：阶段标题 + 摘要 + 日志尾 + 命令块 + 诊断（可点击的 path:line:col）。
  const text = consoleBuffer.consoleBufferOf('s1', 'config:cfg_1').text
  assert.match(text, /\[启动前任务失败\]/u)
  assert.match(text, /Compilation failed \(2 errors\)/u)
  assert.match(text, /> Task :compileJava FAILED/u)
  assert.match(text, /命令: \.\/gradlew :classes/u)
  assert.match(text, /退出码: 1/u)
  assert.match(text, /src\/main\/java\/demo\/DemoApplication\.java:13:9 cannot find symbol/u)
  // ★ 编译阶段失败按 user 触发打开**构建窗**（IDEA 的 Build Output），不是运行窗。
  assert.ok(
    workbench.calls.some((call) => call.kind === 'openWindow' && call.paneId === 'build' && call.trigger === 'user'),
    'prepare 失败要打开构建窗（用户动作）',
  )
  assert.ok(
    !workbench.calls.some((call) => call.kind === 'openWindow' && call.paneId === 'run'),
    '运行窗不该被打开（编译阶段失败不属于运行控制台）',
  )
  uninstall()
})

check('★★ preparing 不开窗：结果出来才按阶段开窗（编译失败不留空运行窗）', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  let settle
  installFakeClient(() => new Promise((resolve) => {
    settle = resolve
  }))
  const pending = launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'gutter' })
  await Promise.resolve()
  assert.equal(
    workbench.calls.filter((call) => call.kind === 'openWindow').length,
    0,
    'preparing 阶段不开任何窗口（没有结果就先开运行窗 = 编译失败后留一个空窗）',
  )
  assert.equal(attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')?.state, 'preparing')
  settle({
    ok: true,
    value: {
      ok: false,
      reason: 'compile failed',
      failure: { phase: 'prepare', code: 'compile-failed', message: 'Compilation failed' },
    },
  })
  const result = await pending
  assert.deepEqual(result, { ok: false, reason: 'compile failed', windowId: 'build' })
  const opened = workbench.calls.filter((call) => call.kind === 'openWindow')
  assert.equal(opened.length, 1, '只开一次窗')
  assert.equal(opened[0].paneId, 'build', '编译阶段失败只开构建窗')
  uninstall()
})

check('★★ 票 02：旧宿主只有 reason → attempt.failure 按 configuration 兜底（不出现空 phase），行为同 T1', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  installFakeClient(() => ({ ok: true, value: { ok: false, reason: 'compile failed' } }))
  await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'services' })
  const attempt = attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')
  assert.equal(attempt?.state, 'failed')
  assert.equal(attempt?.failure.phase, 'configuration', '旧 reason-only 数据必须有 phase（不能是空）')
  assert.equal(attempt?.failure.code, 'configuration-invalid')
  assert.equal(attempt?.failure.message, 'compile failed')
  // 窗口路由同 T1：目标窗仍以 user 触发打开。
  assert.ok(
    workbench.calls.some((call) => call.kind === 'openWindow' && call.paneId === 'run' && call.trigger === 'user'),
  )
  assert.match(consoleBuffer.consoleBufferOf('s1', 'config:cfg_1').text, /compile failed/u)
  uninstall()
})

check('★★ 票 02：旧宿主带 issue → failure.phase=toolchain + failure.issue（「打开环境设置」数据源）', async () => {
  resetAll()
  const uninstall = bridge.installWorkbenchBridge(fakeWorkbench())
  const issue = {
    kind: 'jdk',
    code: 'toolchain.missing',
    expected: '21',
    fix: { kind: 'open-settings', section: 'toolchain' },
  }
  installFakeClient(() => ({ ok: true, value: { ok: false, reason: 'JDK 21 is required', issue } }))
  await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'gutter' })
  const attempt = attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')
  assert.equal(attempt?.failure.phase, 'toolchain')
  assert.equal(attempt?.failure.code, 'toolchain-missing')
  assert.deepEqual(attempt?.failure.issue, issue)
  assert.deepEqual(attempt?.issue, issue, '旧字段一个版本内继续保留')
  uninstall()
})

check('★ 启动成功后没有 runId（宿主返回体异常）：仅 warn，不当作失败', async () => {
  resetAll()
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    installFakeClient(() => ({ ok: true, value: { ok: true } }))
    const result = await launch.launchConfiguredRun('s1', 'cfg_1', 'run')
    assert.deepEqual(result, { ok: true })
    assert.ok(warnings.some((line) => line.includes('without a run')), '没实例可路由时要留痕（含 without a run）')
  } finally {
    console.warn = originalWarn
  }
})

// ───────────────── run-failure-and-diagnostics 票 08：成功/重复启动的时序收口 ─────────────────

/** 一条最小活实例（槽位由 configId 决定 = 与启动尝试同一个槽位键）。 */
function liveRun(overrides = {}) {
  return {
    id: 'run_live',
    kind: 'custom',
    mode: 'run',
    module: '',
    label: 'demo-app',
    configId: 'cfg_1',
    argv: [],
    cwd: '',
    status: 'running',
    startedAt: 10,
    ports: [],
    logBytes: 0,
    logLossy: false,
    ...overrides,
  }
}

check('★★ 票 08：成功路径只清本次尝试写入的本地行 —— 真实实例首帧先到时不抹日志', async () => {
  resetAll()
  const uninstall = bridge.installWorkbenchBridge(fakeWorkbench())
  const run = liveRun({ id: 'run_new' })
  installFakeClient(() => {
    /*
     * 模拟真实时序：宿主先推 `runs/console` 帧（实例已经建好并开始输出），启动响应
     * 随后才到。此刻槽位缓冲的 owner 已从「尝试合成值」变成真实 run id。
     */
    consoleBuffer.applyConsoleFrame(
      's1',
      {
        runs: [run],
        logs: [{ id: run.id, cursor: 12, text: 'app started\n', lossy: false }],
      },
      new Set(['config:cfg_1']),
    )
    return { ok: true, value: { ok: true, run } }
  })

  const result = await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'run-config' })
  assert.equal(result.ok, true)
  assert.equal(attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1'), undefined, '成功仍移除尝试')
  const slot = consoleBuffer.consoleBufferOf('s1', 'config:cfg_1')
  assert.equal(slot.ownerRunId, 'run_new')
  /*
   * ★ 票 08（spec §4.9）：只清「本地尝试行」。真实实例首帧先到 = 缓冲 owner 已是
   *   真实 run id；此时无条件 clear 会永久抹掉日志（游标去重不会重放）。
   */
  assert.match(slot.text, /app started/u, '真实实例首帧日志不得被成功路径清掉')
  uninstall()
})

check('★★ 票 08：同槽位已有活实例 → 不建可见 preparing 尝试（请求照发，拒绝后 reveal 现有实例）', async () => {
  resetAll()
  const workbench = fakeWorkbench()
  const uninstall = bridge.installWorkbenchBridge(workbench)
  const existing = liveRun()
  liveStore.setLiveRunsForTest('s1', [existing])

  let attemptAtRequest
  installFakeClient(() => {
    // 请求已经发出、宿主尚未返回：这一帧里**不该**有可见的 preparing 尝试。
    attemptAtRequest = attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1')
    return {
      ok: true,
      value: { ok: false, reason: 'demo-app is already running (run_live)', run: existing },
    }
  })
  const result = await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'run-config' })
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(attemptAtRequest, undefined, '重复启动不建可见尝试（避免已关闭页签短暂重现）')
  assert.equal(attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1'), undefined)
  assert.equal(result.ok, false)
  assert.match(result.reason, /already running/u)
  assert.equal(
    consoleBuffer.consoleBufferOf('s1', 'config:cfg_1').text,
    '',
    '不能往现有实例的控制台写「正在启动…」',
  )
  assert.deepEqual(workbench.calls.at(-1), { kind: 'reveal', runId: 'run_live', sessionId: 's1' })
  uninstall()
})

check('★ 票 08：同槽位已有活实例但宿主成功（startReplacing 先停旧再起新）→ 不建尝试、不碰旧控制台', async () => {
  resetAll()
  const uninstall = bridge.installWorkbenchBridge(fakeWorkbench())
  const existing = liveRun()
  liveStore.setLiveRunsForTest('s1', [existing])
  const next = liveRun({ id: 'run_next', startedAt: 20 })
  installFakeClient(() => ({ ok: true, value: { ok: true, run: next } }))

  const result = await launch.launchConfiguredRun('s1', 'cfg_1', 'run', { source: 'run-config' })
  assert.equal(result.ok, true)
  assert.equal(result.runId, 'run_next')
  assert.equal(attemptsStore.launchAttemptOfSlot('s1', 'config:cfg_1'), undefined, '成功路径也不留尝试')
  uninstall()
})

// ───────────────────────── 运行条模型 ─────────────────────────

check('★★ 运行条：没选中配置 → 提示 + 两个按钮都禁用', () => {
  const model = runBar.runBarModel(undefined, 'JDK java-21')
  assert.equal(model.configName, undefined)
  assert.equal(model.canRun, false)
  assert.equal(model.canDebug, false)
  assert.equal(model.emptyHint, '未选择运行配置')
  assert.equal(model.toolchainLine, 'JDK java-21', '工具链行与有没有选中配置无关')
})

check('★★ 运行条：java 配置 → 名称 + 可运行可调试 + 工具链行', () => {
  const model = runBar.runBarModel(config(), 'JDK java-21 · Maven maven-3.9.8')
  assert.equal(model.configName, 'demo-app')
  assert.equal(model.canRun, true)
  assert.equal(model.canDebug, true)
  assert.equal(model.debugReason, undefined)
  assert.equal(model.toolchainLine, 'JDK java-21 · Maven maven-3.9.8')
})

check('★ 运行条：能力说不可调试 → 调试禁用并给出原因（运行仍可用）', () => {
  const model = runBar.runBarModel(
    config({
      capability: { run: { ok: true }, debug: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.debugUnsupported' }, dev: { ok: true } },
    }),
    '',
  )
  assert.equal(model.canRun, true)
  assert.equal(model.canDebug, false)
  assert.match(model.debugReason, /不支持调试/u)
  assert.equal(model.toolchainLine, undefined, '工具链行为空时不显示空段')
})

check('★ 运行条：契约缺 capability（旧宿主）→ 调试禁用 + 升级原因', () => {
  const model = runBar.runBarModel(config({ capability: undefined }), '')
  assert.equal(model.canDebug, false)
  assert.match(model.debugReason, /升级/u)
})

check('★★ 运行条：能力说不可运行 → 运行禁用并给出原因（调试仍按 debug 能力）', () => {
  /*
   * 票 02 后续：`capability.run` 是宿主在归一化之后判的（ADR-0014），运行条与
   * 会话工具栏 / 配置行读同一份能力。点下去必失败的「运行」不许亮着。
   */
  const model = runBar.runBarModel(
    config({
      capability: {
        run: { ok: false, code: 'missing-main-class', reasonKey: 'rc.capabilityMissingMainClass' },
        debug: { ok: true },
        dev: { ok: true },
      },
    }),
    '',
  )
  assert.equal(model.canRun, false)
  assert.match(model.runReason, /主类/u)
  assert.equal(model.canDebug, true, '运行不可用不改调试自己的结论（各读各的能力）')
  assert.equal(model.debugReason, undefined)
})

check('★ 运行条：契约缺 capability（旧宿主）→ 运行 / 调试都不可用 + 升级原因', () => {
  const model = runBar.runBarModel(config({ capability: undefined }), '')
  assert.equal(model.canRun, false)
  assert.match(model.runReason, /升级/u)
  assert.match(model.debugReason, /升级/u)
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
