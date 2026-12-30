/**
 * 票 02「Run / Debug 双启动入口」的客户端回归。
 *
 * 覆盖的是**行为契约**（不是实现细节）：
 *   · 两个动作都真的走到 `remote.runs.launchRun`，且 mode = `run` / `debug`；
 *   · 不可调试的类型**禁用并给出可读原因**（运行仍然可用）；
 *   · 服务窗口的动作矩阵（Maven 执行只有停止，不出现假调试）；
 *   · 快捷键的注册元数据 + 固定键兜底的判定 + 没选中时的 blocked 结果。
 *
 * 跑法：先 `tsdowon` 打包 + `tsc -p tsconfig.client.json` 编译到 `.scratch/client`，
 * 再 `node --test test/client/*.test.mjs`（package.json 的 test 脚本已串好）。
 */
import assert from 'node:assert/strict'

// 编译产物：`src/client/x.ts` → `.scratch/client/client/x.js`
const debugSupport = await import('../../.scratch/client/client/debug-support.js')
const launch = await import('../../.scratch/client/client/run-launch.js')
const store = await import('../../.scratch/client/client/run-pane-store.js')
const remote = await import('../../.scratch/client/client/remote.js')
const shortcuts = await import('../../.scratch/client/client/run-shortcuts.js')
const services = await import('../../.scratch/client/client/services-actions.js')

// ───────────────────────── 共用夹具 ─────────────────────────

/** 记录所有 `launchRun` 调用；测试之间 reset。 */
const calls = []

/**
 * 造一条最小的运行记录。
 * @param overrides - 覆盖字段。
 * @returns 运行记录。
 */
function run(overrides = {}) {
  return {
    id: 'run_1',
    label: 'demo',
    kind: 'maven',
    module: '',
    argv: ['java'],
    cwd: '',
    status: 'running',
    ports: [],
    startedAt: 1,
    logBytes: 0,
    logLossy: false,
    ...overrides,
  }
}

/**
 * 造一条最小的运行配置（默认带宿主给的「三项都可用」能力）。
 *
 * ★ 票 02 / ADR-0014 起，调试可用性**只**读 `capability.debug`；`run.via` 只用于
 *   展示 / 复制。测试里故意允许 `run.via` 与能力"不一致"，用来钉住客户端不再
 *   按存储字段推导。
 * @param overrides - 覆盖字段。
 * @returns 运行配置。
 */
function config(overrides = {}) {
  return {
    id: 'cfg_1',
    name: 'demo',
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

/** 造一份配置能力（默认三项可用）。 */
function capability(overrides = {}) {
  return { run: { ok: true }, debug: { ok: true }, dev: { ok: true }, ...overrides }
}

/**
 * 造一份 `RunRecord.dev` 快照（默认 = 正常监听 = 热更新开着）。
 * @param overrides - 覆盖字段。
 * @returns dev 状态。
 */
function devState(overrides = {}) {
  return {
    runId: 'run_1',
    label: 'demo',
    bootModule: '',
    mainClass: 'com.example.App',
    phase: 'watching',
    strategy: 'jdi',
    debugEndpoint: { transport: 'tcp', host: '127.0.0.1', port: 5005 },
    watchedModules: [],
    warnings: [],
    ...overrides,
  }
}

/** 安装一个只实现 launchRun 的假运行面。 */
function installFakeClient() {
  remote.installRunsClient({
    runs: {
      // 真实客户端面一定有 `launchList`：启动尝试的路由会在配置未加载时拉一次
      // （`ensureLaunchConfigs`）。测试替身补齐这个端点，别让缺方法变成同步异常。
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
      async launchRun(sessionId, id, mode) {
        calls.push({ sessionId, id, mode })
        return { ok: true, value: { ok: true } }
      },
    },
  })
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

// ───────────────────────── 可调试能力（只读宿主能力） ─────────────────────────

check('Java 默认配置：宿主给 capability.debug ok → 可调试', () => {
  assert.deepEqual(debugSupport.debugSupportOf(config()), { supported: true })
})

check('★★ 存储 via 是旧默认值 maven、能力说可调试（迁移中的脏配置）→ 仍可调试（不再按 via 判）', () => {
  /*
   * 真机事故的形状：落盘 `run.via: "maven"`（ADR-0002 之前的默认值），宿主启动时
   * 归一化成 `via: 'java'` 真正执行 —— 客户端曾按 `via` 判死，工具栏调试按钮点不动。
   * 现在只读宿主给的能力：存储字段长什么样都不影响判断。
   */
  const support = debugSupport.debugSupportOf(
    config({ run: { via: 'maven', argv: ['mvn'], display: 'mvn spring-boot:run' }, capability: capability() }),
  )
  assert.deepEqual(support, { supported: true })
})

check('★ 能力说不可调试（non-dev-strategy）→ 禁用并给可读原因（不按 via 猜）', () => {
  const support = debugSupport.debugSupportOf(
    config({
      run: { via: 'command', argv: ['npm'], display: 'npm' },
      capability: capability({ debug: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.debugUnsupported' } }),
    }),
  )
  assert.equal(support.supported, false)
  assert.match(support.reason, /不支持调试/u)
})

check('★ 兜底模式（fallback-mode）→ 禁用并说明"切回默认 java"', () => {
  const support = debugSupport.debugSupportOf(
    config({
      fallback: true,
      capability: capability({
        debug: { ok: false, code: 'fallback-mode', reasonKey: 'rc.debugFallbackUnsupported' },
        dev: { ok: false, code: 'fallback-mode', reasonKey: 'rc.devFallbackUnsupported' },
      }),
    }),
  )
  assert.equal(support.supported, false)
  assert.match(support.reason, /兜底/u)
})

check('★ 旧宿主没有 capability 字段 → 不可用 + 「运行组件需要升级」，绝不回退推导', () => {
  const support = debugSupport.debugSupportOf(config({ capability: undefined }))
  assert.equal(support.supported, false)
  assert.match(support.reason, /升级/u, '缺字段必须提示升级运行组件')
  assert.match(support.reason, /运行组件/u)
})

check('★★ 每个不可用 code 的 reasonKey 都能渲染成一句话（缺 key 会露出原始 key）', () => {
  /*
   * 能力契约给的是稳定 code + reasonKey（普通字符串）；客户端用本包字典翻译。
   * 这里逐一覆盖 `src/launch/capability.ts` 会给出的全部 key —— 少一条就会在界面上
   * 露出 `rc.capabilityXxx` 这种原始 key（用户看到的是乱码，不是原因）。
   */
  const reasonKeys = [
    'rc.capabilityInvalidConfig',
    'rc.capabilityUnknownRunType',
    'rc.capabilityUnknownVia',
    'rc.capabilityFallbackUnsupported',
    'rc.capabilityFallbackMismatch',
    'rc.capabilityEmptyCommand',
    'rc.capabilityMissingMainClass',
    'rc.debugFallbackUnsupported',
    'rc.debugUnsupported',
    'rc.debugNoDevLoop',
  ]
  for (const reasonKey of reasonKeys) {
    const item = { ok: false, code: 'non-dev-strategy', reasonKey }
    const support = debugSupport.debugSupportOf(config({ capability: capability({ debug: item }) }))
    assert.equal(support.supported, false)
    assert.ok(typeof support.reason === 'string' && support.reason.length > 0, `${reasonKey}: 没有原因文案`)
    assert.notEqual(support.reason, reasonKey, `${reasonKey}: 字典缺这条 key（界面会露出原始 key）`)
  }
})

// ───────────────────────── 两个动作都到宿主 ─────────────────────────

check('★★ 快捷键启动：run 与 debug 都按选中的配置走到 remote.runs.launchRun', async () => {
  installFakeClient()
  calls.length = 0
  store.selectConfig('sess-1', 'cfg-42')
  const runOutcome = await launch.launchSelectedConfiguration('run')
  const debugOutcome = await launch.launchSelectedConfiguration('debug')
  assert.equal(runOutcome.ok, true)
  assert.equal(debugOutcome.ok, true)
  assert.deepEqual(calls, [
    { sessionId: 'sess-1', id: 'cfg-42', mode: 'run' },
    { sessionId: 'sess-1', id: 'cfg-42', mode: 'debug' },
  ])
})

check('没有选中配置时不启动，返回可读原因', async () => {
  installFakeClient()
  calls.length = 0
  store.selectConfig('sess-1', undefined)
  const outcome = await launch.launchSelectedConfiguration('run')
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /先在「运行」页选中/u)
  assert.deepEqual(calls, [])
})

check('宿主拒绝时把原因原样带回来（不吞错误）', async () => {
  remote.installRunsClient({
    runs: {
      // 真实客户端面一定有 `launchList`：启动尝试的路由会在配置未加载时拉一次
      // （`ensureLaunchConfigs`）。测试替身补齐这个端点，别让缺方法变成同步异常。
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
      async launchRun() {
        return { ok: true, value: { ok: false, reason: '只有 Java 应用能调试' } }
      },
    },
  })
  store.selectConfig('sess-1', 'cfg-9')
  const originalError = console.error
  console.error = () => undefined
  try {
    const outcome = await launch.launchSelectedConfiguration('debug')
    assert.equal(outcome.ok, false)
    assert.equal(outcome.reason, '只有 Java 应用能调试')
  } finally {
    console.error = originalError
  }
})

// ───────────────────────── 运行页选中态 ─────────────────────────

check('★ 选中配置记录 {sessionId, configId}，选实例不会把它清掉', () => {
  store.selectConfig('sess-2', 'cfg-7')
  assert.deepEqual(store.selectedLaunchTarget(), { sessionId: 'sess-2', configId: 'cfg-7' })
  store.selectRun('run_9')
  assert.equal(store.runPaneSnapshot().selectedRunId, 'run_9')
  assert.deepEqual(store.selectedLaunchTarget(), { sessionId: 'sess-2', configId: 'cfg-7' })
  store.selectRun(undefined)
  assert.equal(store.runPaneSnapshot().selectedRunId, undefined)
  assert.deepEqual(store.selectedLaunchTarget(), { sessionId: 'sess-2', configId: 'cfg-7' })
  store.selectConfig('sess-2', undefined)
  assert.equal(store.selectedLaunchTarget(), undefined)
})

// ───────────────────────── 服务窗口动作矩阵 ─────────────────────────

check('有配置的活实例：运行 / 调试 / 重跑 / 停止全可用', () => {
  const matrix = services.servicesActionsOf({ run: run(), config: config() })
  assert.equal(matrix.canRun, true)
  assert.equal(matrix.canDebug, true)
  assert.equal(matrix.canStop, true)
  assert.equal(matrix.canRerun, true)
  assert.equal(matrix.debugReason, undefined)
})

check('★★ 失败尝试没有实例（pendingLaunch）：▶ / 调试按配置能力当重试，停止 / 重跑不假装可用', () => {
  const matrix = services.servicesActionsOf({ run: undefined, config: config(), pendingLaunch: true })
  assert.equal(matrix.canRun, true, '运行按钮 = 重试（不新增自定义按钮）')
  assert.equal(matrix.canDebug, true, '调试按钮同样按能力可用')
  assert.equal(matrix.canStop, false, '没有进程可停')
  assert.equal(matrix.canRerun, false, '没有实例可重跑（重跑语义是"先停再起"）')
  assert.equal(matrix.canToggleDev, false)
  assert.match(matrix.devReason, /没有正在运行的实例/u)

  const unsupported = services.servicesActionsOf({
    run: undefined,
    config: config({ capability: capability({ run: { ok: false, code: 'empty-command', reasonKey: 'rc.capabilityEmptyCommand' } }) }),
    pendingLaunch: true,
  })
  assert.equal(unsupported.canRun, false, '能力说不可运行就不亮灯（重试也会必失败）')
  assert.match(unsupported.runReason, /命令是空的/u)

  const plain = services.servicesActionsOf({ run: undefined, config: config() })
  assert.equal(plain.canRun, false, '没有 pendingLaunch 标记时行为不变')
})

check('★ 有配置但能力说不可调试：调试禁用 + 原因，运行仍可用', () => {
  const matrix = services.servicesActionsOf({
    run: run(),
    config: config({
      capability: capability({ debug: { ok: false, code: 'non-dev-strategy', reasonKey: 'rc.debugUnsupported' } }),
    }),
  })
  assert.equal(matrix.canRun, true)
  assert.equal(matrix.canDebug, false)
  assert.match(matrix.debugReason, /不支持调试/u)
})

check('★ 契约缺 capability（旧宿主）：调试禁用 + 「运行组件需要升级」', () => {
  const matrix = services.servicesActionsOf({ run: run(), config: config({ capability: undefined }) })
  assert.equal(matrix.canDebug, false)
  assert.match(matrix.debugReason, /升级/u)
})

// ───────────────────────── 可运行能力（只读宿主能力；票 02 后续） ─────────────────────────

check('★★ 有配置但能力说不可运行（empty-command）：运行与重跑都禁用 + 同一句可读原因', () => {
  /*
   * `capability.run` 与 `capability.debug` / `capability.dev` 是同一份宿主判据
   * （ADR-0014）：命令为空 / 缺主类 / via 没注册的配置，普通运行同样点下去必失败。
   * 运行与重跑必须一起禁用，原因必须是能力映射给出的那一句 —— 不许在这里另写文案。
   */
  const matrix = services.servicesActionsOf({
    run: run(),
    config: config({
      capability: capability({ run: { ok: false, code: 'empty-command', reasonKey: 'rc.capabilityEmptyCommand' } }),
    }),
  })
  assert.equal(matrix.canRun, false)
  assert.equal(matrix.canRerun, false)
  assert.match(matrix.runReason, /命令是空的/u)
  assert.equal(matrix.rerunReason, matrix.runReason, '运行与重跑共用同一句原因')
  // 调试 / 热更新各读自己的能力字段：这里不改它们的结论。
  assert.equal(matrix.canDebug, true)
  assert.equal(matrix.canToggleDev, true)
})

check('★★ 能力说可运行 → 运行 / 重跑与今天一致（不误伤）', () => {
  const matrix = services.servicesActionsOf({ run: run(), config: config() })
  assert.equal(matrix.canRun, true)
  assert.equal(matrix.canRerun, true)
  assert.equal(matrix.runReason, undefined)
  assert.equal(matrix.rerunReason, undefined)
})

check('★ 契约缺 capability（旧宿主）：运行 / 重跑不可用 + 「运行组件需要升级」', () => {
  /*
   * 缺字段 = 升级中的旧运行组件（新客户端 + 旧宿主）：界面无法判断能否运行，
   * 只能显示「不可用 + 升级」，绝不回退成乐观的 true（ADR-0014 的兼容路径）。
   */
  const matrix = services.servicesActionsOf({ run: run(), config: config({ capability: undefined }) })
  assert.equal(matrix.canRun, false)
  assert.equal(matrix.canRerun, false)
  assert.match(matrix.runReason, /升级/u)
  assert.match(matrix.rerunReason, /升级/u)
})

check('★★ Maven 执行（没有 configId）：只能停止，绝不出现假调试', () => {
  const matrix = services.servicesActionsOf({ run: run({ configId: undefined }), config: undefined })
  assert.equal(matrix.canRun, false)
  assert.equal(matrix.canDebug, false)
  assert.equal(matrix.canRerun, false)
  assert.equal(matrix.canStop, true)
  assert.match(matrix.runReason, /Maven 执行只能停止/u)
  assert.equal(matrix.debugReason, matrix.runReason)
})

check('配置已被删除（有 configId 但找不到）：说明"配置不可用"，不是"Maven 只能停"', () => {
  const matrix = services.servicesActionsOf({ run: run({ configId: 'cfg_deleted' }), config: undefined })
  assert.equal(matrix.canStop, true)
  assert.equal(matrix.canRun, false)
  assert.match(matrix.runReason, /已被删除或不可用/u)
})

check('配置还在加载时：禁用原因说"正在读"，而不是"配置已被删除"', () => {
  const matrix = services.servicesActionsOf({ run: run({ configId: 'cfg_1' }), config: undefined, loading: true })
  assert.match(matrix.runReason, /正在读运行配置/u)
})

check('非 Maven 的"无配置"实例：同样只能停止，但原因不同', () => {
  const matrix = services.servicesActionsOf({ run: run({ kind: 'node' }), config: undefined })
  assert.equal(matrix.canStop, true)
  assert.match(matrix.runReason, /不是由运行配置启动/u)
})

check('已停止的实例：停止禁用，运行 / 重跑仍可用', () => {
  const matrix = services.servicesActionsOf({ run: run({ status: 'stopped' }), config: config() })
  assert.equal(matrix.canStop, false)
  assert.equal(matrix.canRun, true)
  assert.equal(matrix.canRerun, true)
})

check('没有实例：四个动作全禁用', () => {
  assert.deepEqual(services.servicesActionsOf({ run: undefined, config: undefined }), {
    canRun: false,
    canDebug: false,
    canStop: false,
    canRerun: false,
    canToggleDev: false,
    devVisible: false,
    devState: 'off',
    devReason: '没有正在运行的实例，热更新无处可挂',
  })
})

// ───────────────────────── 会话工具栏：热更新开关矩阵（票 03） ─────────────────────────

check('★★ 热更新开关：关（能力可用 + 实例活着）→ 可点，状态关', () => {
  const matrix = services.servicesActionsOf({ run: run(), config: config() })
  assert.equal(matrix.canToggleDev, true)
  assert.equal(matrix.devVisible, true, '运行中的实例才显示运行态热更新按钮')
  assert.equal(matrix.devState, 'off')
  assert.equal(matrix.devReason, undefined)
  assert.equal(matrix.devFailureReason, undefined)
})

check('★★ 热更新开关：开（运行记录带 dev 快照）→ 可点，状态开', () => {
  const matrix = services.servicesActionsOf({ run: run({ dev: devState() }), config: config() })
  assert.equal(matrix.canToggleDev, true)
  assert.equal(matrix.devState, 'on')
  assert.equal(matrix.devFailureReason, undefined)
})

check('★★ 热更新开关：失败（票 04 的 phase failed）→ 可点关闭，状态失败 + 原因', () => {
  const matrix = services.servicesActionsOf({
    run: run({ dev: devState({ phase: 'failed', message: '这条实例不是调试启动，结构变化需要重跑' }) }),
    config: config(),
  })
  assert.equal(matrix.canToggleDev, true)
  assert.equal(matrix.devState, 'failed')
  assert.equal(matrix.devFailureReason, '这条实例不是调试启动，结构变化需要重跑')
  assert.equal(matrix.devVisible, true, '失败态仍需显示按钮才能关闭')
})

check('★ 热更新开关：失败态没有 message → 原因退回 lastReload.reason（不能空着）', () => {
  const matrix = services.servicesActionsOf({
    run: run({
      dev: devState({
        phase: 'failed',
        lastReload: { at: 5, kind: 'failed', reason: 'vm-rejected: class format changed' },
      }),
    }),
    config: config(),
  })
  assert.equal(matrix.devState, 'failed')
  assert.equal(matrix.devFailureReason, 'vm-rejected: class format changed')
})

check('★ 热更新开关：编译错误 / 重启中仍算「开」（只有 phase failed 才是失败态）', () => {
  for (const phase of ['compile-error', 'restarting', 'compiling', 'running']) {
    const matrix = services.servicesActionsOf({ run: run({ dev: devState({ phase }) }), config: config() })
    assert.equal(matrix.devState, 'on', `${phase} 不该被当成失败态`)
    assert.equal(matrix.canToggleDev, true)
  }
})

check('★★ 开关可用性只读 config.capability.dev（存储 via 是旧默认值也照样可点）', () => {
  const matrix = services.servicesActionsOf({
    run: run(),
    config: config({ run: { via: 'maven', argv: ['mvn'], display: 'mvn spring-boot:run' } }),
  })
  assert.equal(matrix.canToggleDev, true, '热更新能力只能读宿主能力，不许按 via 判')
  assert.equal(matrix.devState, 'off')
})

check('★★ 能力说不可热更新 → 不可点 + 可读原因，运行 / 调试不受影响', () => {
  const matrix = services.servicesActionsOf({
    run: run(),
    config: config({
      capability: capability({
        dev: { ok: false, code: 'fallback-mode', reasonKey: 'rc.devFallbackUnsupported' },
      }),
    }),
  })
  assert.equal(matrix.canToggleDev, false)
  assert.equal(matrix.devState, 'off')
  assert.match(matrix.devReason, /兜底/u)
  assert.equal(matrix.canRun, true)
  assert.equal(matrix.canDebug, true)
  assert.equal(matrix.devVisible, true, '运行中的非热更新配置保留禁用态，title 说明原因')
})

check('★ 契约缺 capability（旧宿主）→ 热更新不可点 + 「运行组件需要升级」', () => {
  const matrix = services.servicesActionsOf({ run: run(), config: config({ capability: undefined }) })
  assert.equal(matrix.canToggleDev, false)
  assert.match(matrix.devReason, /升级/u)
})

check('★ 实例已停止（没有 dev 快照）→ 热更新不可点：没有进程可挂', () => {
  const matrix = services.servicesActionsOf({ run: run({ status: 'stopped' }), config: config() })
  assert.equal(matrix.canToggleDev, false)
  assert.equal(matrix.devState, 'off')
  assert.match(matrix.devReason, /运行/u)
  assert.equal(matrix.devVisible, false, '已停止的实例不渲染热更新按钮')
})

check('★ 排队中 / 正在退出的实例同样不能开热更新（还没有可挂的进程）', () => {
  for (const status of ['queued', 'stopping']) {
    const matrix = services.servicesActionsOf({ run: run({ status }), config: config() })
    assert.equal(matrix.canToggleDev, false, `${status} 不是可 attach 的状态`)
    assert.match(matrix.devReason, /运行/u)
    assert.equal(matrix.devVisible, false, `${status}（未启动/退出中）不渲染热更新按钮`)
  }
})

check('★ 热更新按钮显示条件：无实例 / 排队隐藏；starting / running 显示（不支持热更新的运行中实例显示禁用态）', () => {
  assert.equal(services.servicesActionsOf({ run: undefined, config: config(), pendingLaunch: true }).devVisible, false)
  assert.equal(services.servicesActionsOf({ run: run({ status: 'starting' }), config: config() }).devVisible, true)
  assert.equal(services.servicesActionsOf({ run: run({ status: 'running' }), config: config() }).devVisible, true)
  assert.equal(
    services.servicesActionsOf({
      run: run({ status: 'running' }),
      config: config({
        capability: capability({ dev: { ok: false, code: 'fallback-mode', reasonKey: 'rc.devFallbackUnsupported' } }),
      }),
    }).devVisible,
    true,
    '运行中但能力不支持：按钮保留禁用态，悬停能看原因',
  )
})

check('★★ Maven 执行（无配置）→ 热更新不可点，原因与运行 / 调试同一句', () => {
  const matrix = services.servicesActionsOf({ run: run({ configId: undefined }), config: undefined })
  assert.equal(matrix.canToggleDev, false)
  assert.equal(matrix.devReason, matrix.runReason)
})

check('★★ 已经挂着 dev 的实例即使配置没了也允许关闭（detach 只认 run，不依赖能力）', () => {
  const matrix = services.servicesActionsOf({
    run: run({ configId: 'cfg_deleted', dev: devState() }),
    config: undefined,
  })
  assert.equal(matrix.canToggleDev, true, '关闭热更新是对现有会话 detach，不该被能力判据挡住')
  assert.equal(matrix.devVisible, true)
  assert.equal(matrix.devState, 'on')
})

check('★ 热更新开关不影响调试窗专用的工具栏矩阵（八颗动作保持原样）', async () => {
  // `variant: 'debug'` 的矩阵是 `debugToolbarActionsOf`，这里只钉住它**没有**热更新项。
  const debugToolbar = await import('../../.scratch/client/client/debug-view/toolbar-model.js')
  const ids = debugToolbar
    .debugToolbarActionsOf({
      phase: 'detached',
      breakpointCount: 0,
      muted: false,
      busy: false,
      actions: services.servicesActionsOf({ run: run(), config: config() }),
    })
    .map((action) => action.id)
  assert.deepEqual(ids, ['rerun', 'stop', 'resume', 'pause', 'over', 'into', 'out', 'mute'])
  assert.ok(!ids.includes('dev'), '调试窗专用工具栏不出现热更新开关')
})

check('★★ 重跑模式：调试实例保持 debug（不能被 dev 状态降级）；其余一律 run', () => {
  assert.equal(launch.rerunModeOf(run()), 'run')
  assert.equal(launch.rerunModeOf(run({ mode: 'debug' })), 'debug', '调试实例重跑必须还是 debug')
  assert.equal(
    launch.rerunModeOf(run({ mode: 'debug', dev: { phase: 'watching' } })),
    'debug',
    '调试实例也带 record.dev —— 不能因此退化成 dev / run',
  )
  assert.equal(launch.rerunModeOf(run({ dev: { phase: 'watching' } })), 'run', '热更新不是启动模式（启动后再 attach 恢复）')
  assert.equal(launch.rerunModeOf(undefined), 'run')
})

// ───────────────────────── 快捷键元数据 ─────────────────────────

check('★★ 两条命令的 id / 文案 / 区域（page + editable）', () => {
  const commands = shortcuts.launchShortcutCommands()
  assert.deepEqual(
    commands.map((command) => command.id),
    ['devtools-runs.run', 'devtools-runs.debug'],
  )
  for (const command of commands) {
    assert.equal(typeof command.label, 'function')
    assert.ok(command.label().length > 0)
    assert.deepEqual([...command.regions].sort(), ['editable', 'page'])
    assert.deepEqual([...command.modals], [])
  }
})

check('★ IDEA 原键位在 desktop win/mac：Shift+F10 运行、Shift+F9 调试', () => {
  assert.deepEqual(shortcuts.RUN_SHORTCUT_DEFAULTS['desktop:windows'], { code: 'F10', modifiers: ['shift'] })
  assert.deepEqual(shortcuts.RUN_SHORTCUT_DEFAULTS['desktop:macos'], { code: 'F10', modifiers: ['shift'] })
  assert.deepEqual(shortcuts.DEBUG_SHORTCUT_DEFAULTS['desktop:windows'], { code: 'F9', modifiers: ['shift'] })
  assert.deepEqual(shortcuts.DEBUG_SHORTCUT_DEFAULTS['desktop:macos'], { code: 'F9', modifiers: ['shift'] })
})

check('★ 其余档位的默认组合必须平台合法：不是"全 Shift"，且 Web 只在 win/mac 声明', () => {
  for (const defaults of [shortcuts.RUN_SHORTCUT_DEFAULTS, shortcuts.DEBUG_SHORTCUT_DEFAULTS]) {
    for (const [profile, binding] of Object.entries(defaults)) {
      if (profile === 'desktop:windows' || profile === 'desktop:macos') continue
      // 平台在 Linux / Web 判 `modifier-required` 的条件就是"全是 shift"。
      assert.ok(binding.modifiers.includes('primary'), `${profile} 必须带 primary（否则平台判全 Shift 非法）`)
      // Web 白名单只接受 windows/macos 的 primary+shift/alt 两键组合。
      if (profile.startsWith('web:')) {
        assert.ok(['web:windows', 'web:macos'].includes(profile), `Web 上 F 键只在 win/mac 合法：${profile}`)
        assert.deepEqual([...binding.modifiers].sort(), ['primary', 'shift'])
      }
    }
  }
})

check('未选中的快捷键：resolve 返回 blocked + 通知一句可读原因', () => {
  store.selectConfig('sess-3', undefined)
  const notified = []
  const commands = shortcuts.launchShortcutCommands((message) => notified.push(message))
  const resolution = commands[0].resolve({ region: 'page', modal: null, target: null })
  assert.equal(resolution.status, 'blocked')
  assert.match(resolution.reason, /选中/u)
  assert.equal(notified.length, 1)
})

check('★ 快捷键启动失败已落控制台：不再弹通知（2026-12-09 用户要求）', async () => {
  remote.installRunsClient({
    runs: {
      async launchList() {
        return { ok: true, value: { configs: [] } }
      },
      async launchRun() {
        return {
          ok: true,
          value: {
            ok: false,
            reason: 'compile failed',
            failure: { phase: 'prepare', code: 'compile-failed', message: 'Compilation failed' },
          },
        }
      },
    },
  })
  store.selectConfig('sess-5', 'cfg-5')
  const notified = []
  const commands = shortcuts.launchShortcutCommands((message) => notified.push(message))
  const resolution = commands[0].resolve({ region: 'page', modal: null, target: null })
  assert.equal(resolution.status, 'handled')
  resolution.run()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(notified, [], '失败正文已在构建窗控制台，快捷键不再重复弹一句')
})

check('选中配置后：resolve 返回 handled，执行时走到宿主（mode 正确）', async () => {
  installFakeClient()
  calls.length = 0
  store.selectConfig('sess-4', 'cfg-4')
  const commands = shortcuts.launchShortcutCommands()
  const debugCommand = commands.find((command) => command.id === 'devtools-runs.debug')
  const resolution = debugCommand.resolve({ region: 'editable', modal: null, target: null })
  assert.equal(resolution.status, 'handled')
  resolution.run()
  // resolve().run() 里是 fire-and-forget（平台在 keydown 里立即返回），等它结算。
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(calls, [{ sessionId: 'sess-4', id: 'cfg-4', mode: 'debug' }])
})

check('★ 固定键兜底：只有 desktop win/mac 不需要（那里默认键位就是 Shift+F10/F9）', () => {
  assert.equal(shortcuts.fixedFallbackNeeded('desktop', 'windows'), false)
  assert.equal(shortcuts.fixedFallbackNeeded('desktop', 'macos'), false)
  assert.equal(shortcuts.fixedFallbackNeeded('desktop', 'linux'), true)
  assert.equal(shortcuts.fixedFallbackNeeded('web', 'windows'), true)
  assert.equal(shortcuts.fixedFallbackNeeded('web', 'linux'), true)
})

check('固定键输入 → 启动模式：裸 Shift+F10 / Shift+F9，弹窗/已消费/带 Ctrl 一律不认', () => {
  /**
   * 造一条固定键输入。
   * @param overrides - 覆盖手势 / 上下文。
   * @returns 输入。
   */
  const input = (overrides = {}) => {
    const { gesture = {}, context = {} } = overrides
    return {
      type: 'keydown',
      gesture: {
        code: 'F10',
        control: false,
        alt: false,
        shift: true,
        meta: false,
        repeat: false,
        composing: false,
        defaultPrevented: false,
        ...gesture,
      },
      context: { region: 'page', modal: null, target: null, ...context },
      consume() {},
    }
  }
  assert.equal(shortcuts.fixedLaunchModeOf(input({ gesture: { code: 'F10' } })), 'run')
  assert.equal(shortcuts.fixedLaunchModeOf(input({ gesture: { code: 'F9' } })), 'debug')
  assert.equal(shortcuts.fixedLaunchModeOf(input({ gesture: { code: 'F10', control: true } })), undefined)
  assert.equal(shortcuts.fixedLaunchModeOf(input({ gesture: { code: 'F10', shift: false } })), undefined)
  assert.equal(shortcuts.fixedLaunchModeOf(input({ gesture: { composing: true } })), undefined)
  assert.equal(shortcuts.fixedLaunchModeOf(input({ context: { modal: 'dialog' } })), undefined)
})

check('★★ 注册冲突只 warn、不打断：运行命令还在，调试命令失败被跳过', () => {
  const registered = []
  const fixed = []
  const warnings = []
  const fakeShortcuts = {
    runtime: 'web',
    platform: 'linux',
    register(command) {
      if (command.id === 'devtools-runs.debug') throw new Error('Conflicting shortcut defaults')
      registered.push(command.id)
      return () => undefined
    },
    registerFixed(command) {
      fixed.push(command.id)
      return () => undefined
    },
    observeFixedInput() {
      return () => undefined
    },
  }
  const dispose = shortcuts.installLaunchShortcuts(fakeShortcuts, {
    warn: (message) => warnings.push(message),
  })
  assert.deepEqual(registered, ['devtools-runs.run'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /debug/u)
  // web:linux 必须走固定键兜底（Shift+F10/F9 无法作为 editable 默认）
  assert.deepEqual(fixed, ['devtools-runs.run.fixed', 'devtools-runs.debug.fixed'])
  dispose()
})

check('桌面 win/mac 不需要注册固定键兜底（避免同一键触发两次）', () => {
  let fixedCalls = 0
  shortcuts.installLaunchShortcuts({
    runtime: 'desktop',
    platform: 'macos',
    register: () => () => undefined,
    registerFixed: () => {
      fixedCalls += 1
      return () => undefined
    },
    observeFixedInput: () => () => undefined,
  })
  assert.equal(fixedCalls, 0)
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
